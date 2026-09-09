#!/usr/bin/env node
/**
 * DeepSeek-driven ingest runner v0.1.
 *
 * Two-stage pipeline (per schema/workflows/ingest.md §1+§2):
 *   Stage 1 (tier:light)    — classify raw → category/type
 *   Stage 2 (tier:standard) — generate wiki page from per-type template
 *
 * Supported types (driven by TYPE_CONFIGS below):
 * - event/market-digest    — 第三方报告解读
 * - entity/product-spec    — 内部产品方案 / 季度规划 / 接入指南 (since 2026-04-27)
 * - event/meeting-notes    — 会议纪要 / 跨公司交流 / 客户访谈 (since 2026-04-27)
 *
 * Scope:
 * - new pages only; no entity merge, no entity-map updates
 * - refuses sources already referenced by an existing wiki page
 * - related: [] enforced (no cross-page resolution in v0)
 *
 * Default behavior calls the DeepSeek API and writes a draft bundle under
 * dist/ingest-drafts/{date}-{sha8}/. With --yes, also writes wiki/ and
 * appends wiki/log.md (after validation gates).
 *
 * Flags:
 *   --source raw/path/to/source.md   required
 *   --yes                            write wiki/ and append wiki/log.md
 *   --mock                           skip API; use canned response (offline)
 *   --show-prompt                    print stage 1+2 prompts and exit
 *   --out <dir>                      output root (default dist/ingest-drafts)
 *
 * Env:
 *   DEEPSEEK_API_KEY                 required (unless --mock)
 *   DEEPSEEK_BASE_URL                default https://api.deepseek.com
 *   DEEPSEEK_MODEL_LIGHT             override stage 1 model
 *   DEEPSEEK_MODEL_STANDARD          override stage 2 model
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import {
  tenantAbs,
  tenantDirRel,
  tenantWikiDirAbs,
  tenantWikiLogAbs,
  tenantPersonaPromptZh,
  tenantSeedKeywords,
} from '../lib/tenant-paths.mjs'
import { checkPromptBudget, BudgetExceededError } from '../lib/token-gate.mjs'
import { runStageA } from '../lib/stage-a.mjs'
import { splitMarkdown } from '../lib/chunker.mjs'
import { upsertPageManifest } from '../lib/chunk-manifest.mjs'

// =================== type registry ===================
// Per-type configs drive Stage 2 prompt + validation + wiki path. Add a new
// type here only after schema/types.md + page-template + type-proposals.jsonl
// are landed (P3).
const TYPE_CONFIGS = {
  'market-digest': {
    category: 'event',
    templateName: 'market-digest.md',
    wikiSubdir: 'market-digests',
    needsPublishedAt: true,
    titleRule: '{YYYY-Qx}-{发布机构}-{一句话主题}',
    titleHint: '机构与主题之间用 `-` 连接，主题去空格、控制 30 字以内',
    sections: [
      { num: 1, label: '来源报告' },
      { num: 2, label: '核心发现' },
      { num: 3, label: '与我相关的点' },
      { num: 4, label: '数据速查' },
      { num: 5, label: '后续跟进事项' },
      { num: 6, label: '原文位置' },
    ],
    extraRules: [
      '章节 2「核心发现」：3-7 条要点，**忠实摘录原文**，每条一句话，不做二次编辑或添油加醋',
      '章节 3「与我相关的点」：从"<PERSONA>"视角写 2-4 条建议；如原文无明确启示，写 `- TBD：需要内容管家结合当前业务问题补齐。`',
      '章节 4「数据速查」：抽 2-5 个关键数字 + 对比基线（百分比、亿元、销量、品类增速等）',
      '章节 6「原文位置」：必须再次出现完整 raw 路径 `<RAW_PATH>`',
    ],
    visibilityHint: '默认 `team`；若 raw 标注付费/机密/签约信息则改 `confidential`',
    depth: 3,
  },
  'product-spec': {
    category: 'entity',
    templateName: 'product-spec.md',
    wikiSubdir: 'product-specs',
    needsPublishedAt: false,
    titleRule: '{YYYY-Qx}-{产品名}-{方案主题}',
    titleHint: '产品名取自原文（如"示例助手"、"Claude API"），方案主题如"产品规划/接入指南/体验优化"',
    sections: [
      { num: 1, label: '一句话定位' },
      { num: 2, label: '背景与目标' },
      { num: 3, label: '核心方案' },
      { num: 4, label: '范围与不做的事' },
      { num: 5, label: '关键决策与权衡' },
      { num: 6, label: '里程碑与状态' },
      { num: 7, label: '变更记录' },
    ],
    extraRules: [
      '章节 1「一句话定位」：方案做什么 / 给谁用 / 解决什么问题，限 1-2 句',
      '章节 3「核心方案」：关键设计 / 用户故事 / 功能列表 / 技术路径，按原文结构忠实摘录',
      '章节 4「范围与不做的事」：必须显式列出 not in scope；原文未提及时写"- 原文未明确，需作者补充"（P11 不替作者补全）',
      '章节 5「关键决策与权衡」：记录重大 trade-off；原文无则写"- 原文未涉及重大权衡决策"',
      '章节 7「变更记录」：原文为首版时写"- v1（{YYYY-MM-DD}）首版立档"',
    ],
    visibilityHint: '默认 `team`；含敏感财务/人事/未公开 SKU 改 `confidential`',
    depth: 2,
  },
  'meeting-notes': {
    category: 'event',
    templateName: 'meeting-notes.md',
    wikiSubdir: 'meeting-notes',
    needsPublishedAt: true,
    titleRule: '{YYYY-MM-DD}-{会议主题}',
    titleHint: '日期必须等于 published_at；主题去空格、控制 25 字以内（如"高通移动端侧AI交流"）',
    sections: [
      { num: 1, label: '会议信息' },
      { num: 2, label: '议题与背景' },
      { num: 3, label: '关键讨论点' },
      { num: 4, label: '决议 / 行动项' },
      { num: 5, label: '待跟进 / 待验证项' },
      { num: 6, label: '原始记录' },
    ],
    extraRules: [
      '章节 1「会议信息」：时间 / 地点（含线上链接形式）/ 形式（线下/视频/电话）/ 与会方（按公司或部门列）',
      '章节 3「关键讨论点」：3-7 条要点，每条一句话；**忠实记录，不替双方"润色"**',
      '章节 4「决议 / 行动项」：使用 task-list 语法 `- [ ] {action} (owner: {人}, due: {YYYY-MM-DD})`；**没有决议就明写"- 无决议"**，禁止替作者补全（P11）',
      '章节 6「原始记录」：必须再次出现完整 raw 路径 `<RAW_PATH>`',
    ],
    visibilityHint: '默认 `team`；跨公司含 NDA / 客户隐私 / 商务敏感 → `confidential`',
    depth: 2,
  },
};

const repoRoot = findRepoRoot(process.cwd())
const source = readArg('--source')
const outRel = readArg('--out') || `${tenantDirRel(repoRoot)}/dist/ingest-drafts`
const yes = process.argv.includes('--yes')
const mock = process.argv.includes('--mock')
const showPrompt = process.argv.includes('--show-prompt')

if (!source) {
  console.error('Usage: node tools/ingest/deepseek-run.mjs --source raw/path/to/source.md [--yes] [--mock] [--show-prompt]')
  process.exit(2)
}

const { abs: sourceAbs, logicalRel: relSource } = resolveSource(toPosix(source))

const existing = findExistingIngest(relSource)
if (existing) {
  console.log(`already ingested: ${relSource} -> ${existing}`)
  process.exit(0)
}

const rawText = fs.readFileSync(sourceAbs, 'utf8')
const rawParsed = parseFrontmatter(rawText)
const rawBody = rawParsed.body.trim()

const today = new Date().toISOString().slice(0, 10)
const sourceHash = createHash('sha256').update(relSource).digest('hex').slice(0, 8)
const outDir = path.join(repoRoot, outRel, `${today}-${sourceHash}`)
fs.rmSync(outDir, { recursive: true, force: true })
fs.mkdirSync(outDir, { recursive: true })

// --- Stage 1: classify (tier:light) ---
const stage1Prompt = buildStage1Prompt({ relSource, rawData: rawParsed.data, rawBody })
fs.writeFileSync(path.join(outDir, 'stage1-prompt.txt'), stage1Prompt)

if (showPrompt) {
  console.log('=== Stage 1 prompt (tier:light) ===\n')
  console.log(stage1Prompt)
}

const stage1 = await callDeepseek({
  tier: 'light',
  prompt: stage1Prompt,
  systemMessage: 'You are an LLM Wiki ingest classifier. Reply with strict JSON only, no fences, no commentary.',
  // reasoning model 自身就要 100-200 token 思考；P15 v0.1+ 截断事故修复后下沉到 1500（v2.19 同款）
  maxTokens: 1500,
  temperature: 0,
  mock,
  mockResponse: '{"category":"event","type":"market-digest","confidence":"medium","reasoning":"mock classification"}',
})
fs.writeFileSync(path.join(outDir, 'stage1-response.json'), JSON.stringify({
  model: stage1.modelId,
  usage: stage1.usage,
  content: stage1.content,
}, null, 2) + '\n')

const classification = parseClassificationOrThrow(stage1.content)
const typeConfig = TYPE_CONFIGS[classification.type]
if (!typeConfig) {
  throw new Error(`unsupported type ${classification.category}/${classification.type}; v0.1 supports: ${Object.keys(TYPE_CONFIGS).join(', ')}`)
}
if (classification.category !== typeConfig.category) {
  throw new Error(`category mismatch: classifier returned ${classification.category}, but type ${classification.type} is registered as ${typeConfig.category}`)
}

const templatePath = path.join(repoRoot, 'schema', 'page-templates', typeConfig.templateName)
const templateText = fs.readFileSync(templatePath, 'utf8')

// --- Stage 2: generate (tier:standard) ---
const stage2Prompt = buildStage2Prompt({ relSource, rawData: rawParsed.data, rawBody, templateText, today, typeConfig, classification })
fs.writeFileSync(path.join(outDir, 'stage2-prompt.txt'), stage2Prompt)

if (showPrompt) {
  console.log('\n=== Stage 2 prompt (tier:standard) ===\n')
  console.log(stage2Prompt)
  console.log('\n[show-prompt] skip API call. Exit.')
  process.exit(0)
}

const stage2 = await callDeepseek({
  tier: 'standard',
  prompt: stage2Prompt,
  systemMessage: `You are an LLM Wiki ingest agent. Output ONLY the markdown wiki page (frontmatter + ${typeConfig.sections.length} H2 sections). No code fences, no preamble, no trailing commentary.`,
  maxTokens: 4000,
  temperature: 0.2,
  mock,
  mockResponse: buildMockDraft({ relSource, rawData: rawParsed.data, today, typeConfig }),
})
fs.writeFileSync(path.join(outDir, 'stage2-response.md'), stage2.content)

// --- Validate output ---
const cleaned = stripFences(stage2.content).trim()
const draftParsed = parseFrontmatter(cleaned)
const validation = validateDraft({ draftParsed, draftText: cleaned, relSource, typeConfig })
const titleForFile = draftParsed.data.title || fallbackTitle(relSource)
const wikiRel = `wiki/${typeConfig.wikiSubdir}/${filenameSafe(titleForFile)}`

const draftWithNewline = cleaned.endsWith('\n') ? cleaned : cleaned + '\n'
fs.writeFileSync(path.join(outDir, 'draft.md'), draftWithNewline)
fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify({
  source: relSource,
  draft_path: wikiRel,
  classification,
  models: { stage1: stage1.modelId, stage2: stage2.modelId },
  usage: { stage1: stage1.usage, stage2: stage2.usage },
  validation,
  generated_at: new Date().toISOString(),
  files: ['stage1-prompt.txt', 'stage1-response.json', 'stage2-prompt.txt', 'stage2-response.md', 'draft.md', 'manifest.json'],
}, null, 2) + '\n')

console.log(`draft written: ${path.relative(repoRoot, outDir)}`)
console.log(`suggested wiki path: ${wikiRel}`)
console.log(`stage1 model: ${stage1.modelId}`)
console.log(`stage2 model: ${stage2.modelId}`)
if (validation.issues.length) {
  console.log(`validation issues (${validation.issues.length}):`)
  validation.issues.forEach((x) => console.log(`  - ${x}`))
} else {
  console.log('validation: ok')
}

if (!yes) {
  console.log('\n[dry-run] would write:')
  console.log(`  ${wikiRel}`)
  console.log('Run with --yes to write to wiki/ and append wiki/log.md.')
  process.exit(0)
}

// --- Gate before writing ---
if (validation.issues.length) {
  console.error('\nrefusing to write wiki/ — validation failed.')
  process.exit(1)
}

const wikiAbs = path.join(tenantWikiDirAbs(repoRoot), typeConfig.wikiSubdir, filenameSafe(titleForFile))
if (fs.existsSync(wikiAbs)) {
  console.error(`target wiki page already exists: ${wikiRel}`)
  process.exit(1)
}

fs.mkdirSync(path.dirname(wikiAbs), { recursive: true })
fs.writeFileSync(wikiAbs, draftWithNewline)

const eventLabel = typeConfig.category === 'event' ? 'event-new' : 'entity-new'
const logLine = `${nowStamp()} | ingest | ${relSource} → ${wikiRel} | tier:light+standard | model:${stage2.modelId} | ${eventLabel} | deepseek ${classification.type} ingest v0.1; source_raw:${relSource}`
prependLogLine(logLine)
console.log(`\nwrote: ${wikiRel}`)
console.log(`appended log: ${logLine}`)

// chunk-manifest 同步落盘（lint.md §2.i SSOT 契约 — ingest 期切分作 ground truth）
try {
  const { chunks, warnings } = splitMarkdown(draftWithNewline)
  upsertPageManifest(repoRoot, wikiRel, chunks, { indexedAt: new Date().toISOString() })
  console.log(`chunk-manifest: ${chunks.length} chunks for ${wikiRel}`)
  for (const w of warnings) console.warn(`[chunker] ${w}`)
} catch (e) {
  console.warn(`[chunker] split failed for ${wikiRel}: ${e.message} (manifest 该页留空，retrieve 走 fallback)`)
}

// Stage A — 资产处理（P14a / ADR-024 / ingest §2.A）
// 与 tools/ingest/run.mjs 共享 lib，无重复
await runStageA({
  rawMarkdown: rawText,
  rawSourceLogical: relSource,
  wikiPageLogical: wikiRel,
  tenantAbs: tenantAbs(repoRoot),
  repoRoot,
})


// =================== prompt builders ===================

function buildStage1Prompt({ relSource, rawData, rawBody }) {
  const head = rawBody.slice(0, 2000)
  return [
    `# 任务：判断 raw 文件的 category 与 type`,
    ``,
    `你是 LLM Wiki ingest 阶段 1 分类器（tier:light）。读完下面的 raw 文件后，**严格输出 JSON**，不要包代码栅栏，不要解释。`,
    ``,
    `## 输出格式`,
    ``,
    `{"category":"<entity|event>","type":"<schema/types.md 中的 type>","confidence":"<low|medium|high>","reasoning":"<不超过 80 字>"}`,
    ``,
    `## v0.1 支持的 type（必须从这 3 个里选一个，否则归类失败）`,
    ``,
    `- **entity/product-spec** — 内部产品方案 / 季度规划 / 功能设计 / 团队接入指南 / 技术方案评审稿（"我们要做什么/怎么做"的方案文档）`,
    `- **event/market-digest** — 第三方市场报告 / 行业研报 / 年报解读 / 同行业产品体验报告 / 竞品定价规则解读`,
    `- **event/meeting-notes** — 内部会议纪要 / 跨团队跨公司交流 / 客户访谈 / 项目复盘会`,
    ``,
    `## 判定提示（边界）`,
    ``,
    `- 自家或同行 LLM 产品的体验/竞品分析报告 → **event/market-digest**（视为"对外/对友商产品的解读"）`,
    `- 同行产品的计费/定价规则解读 → **event/market-digest**`,
    `- 自家产品的方案/规划/接入指南 → **entity/product-spec**`,
    `- 任何"会议"字样、有与会方与议题、含决议/行动项 → **event/meeting-notes**`,
    `- 客户访谈记录（即使产出像 voc）→ **event/meeting-notes**（不是 market-digest）`,
    ``,
    `## raw 文件元信息`,
    ``,
    `- 路径：${relSource}`,
    `- frontmatter title：${rawData.title || '(none)'}`,
    `- 来源链接：${rawData.source_url || '(none)'}`,
    `- 发布机构：${rawData.publisher || '(none)'}`,
    `- 发布时间：${rawData.published_at || '(none)'}`,
    ``,
    `## raw 正文（前 2000 字）`,
    ``,
    head,
  ].join('\n')
}

function buildStage2Prompt({ relSource, rawData, rawBody, templateText, today, typeConfig, classification }) {
  const persona = tenantPersonaPromptZh(repoRoot) || '当前 tenant 业务团队'
  const sectionCount = typeConfig.sections.length
  const sectionList = typeConfig.sections.map((s) => `## ${s.num}. ${s.label}`).join('\n')
  const extraRules = (typeConfig.extraRules || [])
    .map((rule) => rule.replace('<PERSONA>', persona).replace('<RAW_PATH>', relSource))
  const fixedFields = [
    `\`category: ${typeConfig.category}\``,
    `\`type: ${classification.type}\``,
    `\`type_proposal: false\``,
    `\`heat: 0\``,
    `\`depth: ${typeConfig.depth}\``,
    `\`last_accessed: ${today}\``,
    `\`vocab_normalized: false\``,
    `\`last_model_tier: standard\``,
  ].join('、')
  const publishedAtRule = typeConfig.needsPublishedAt
    ? `\n   **published_at 必填**：从原文/frontmatter 抽出真实日期（YYYY-MM-DD 格式）`
    : ''

  const rules = [
    `1. **输出必须以 \`---\` 开头**，含完整 YAML frontmatter，紧接 ${sectionCount} 个 H2 章节，严格按模板顺序：`,
    sectionList.split('\n').map((l) => `   ${l}`).join('\n'),
    `2. **\`title\` 格式**：\`${typeConfig.titleRule}\` —— ${typeConfig.titleHint}`,
    `3. **\`source_raw\` 必须仅包含一行**，逐字 copy-paste 路径：`,
    `   \`\`\``,
    `   source_raw:`,
    `     - ${relSource}`,
    `   \`\`\``,
    `   不得简写、概括、截短或替换分隔符（schema/workflows/ingest.md §2 强制；P5 / lint §2.h 死链门）`,
    `4. **\`related: []\`** 必须为空数组（v0.1 不做实体连接）`,
    `5. 其它字段固定值：${fixedFields}${publishedAtRule}`,
    `6. **\`visibility\`** ${typeConfig.visibilityHint}`,
    `7. **\`review_required_reasons: []\`** 空数组（如检测到 P11 敏感字段触发，写明 reasons —— 但 v0.1 仍不会写入 wiki，会被 gate 拦下）`,
    `8. **\`tags\`** 2-6 个，必须含本类型的关键词（产品名 / 议题 / 发布方等）`,
    ...extraRules.map((rule, idx) => `${9 + idx}. ${rule}`),
  ].join('\n')

  return [
    `# 任务：按 ${classification.type} 模板生成 wiki 页`,
    ``,
    `你是 LLM Wiki ingest 阶段 2 提炼器（tier:standard）。基于下面的 raw 文件，按 **${classification.type}** 模板生成完整 wiki markdown 页。**只输出 markdown 页本体，不要包代码栅栏，不要任何前后缀解释。**`,
    ``,
    `## 必须遵守的规则`,
    ``,
    rules,
    ``,
    `## ${classification.type} 模板（参考章节顺序与字段；frontmatter 是骨架，按上述规则填实际值）`,
    ``,
    templateText,
    ``,
    `## raw 文件元信息`,
    ``,
    `- 路径：${relSource}`,
    `- frontmatter title：${rawData.title || '(none)'}`,
    `- 来源链接：${rawData.source_url || '(none)'}`,
    `- 发布机构：${rawData.publisher || '(none)'}`,
    `- 发布时间：${rawData.published_at || '(none)'}`,
    `- 采集时间：${rawData.captured_at || '(none)'}`,
    ``,
    `## raw 正文`,
    ``,
    rawBody,
  ].join('\n')
}

function buildMockDraft({ relSource, rawData, today, typeConfig }) {
  const typeName = Object.entries(TYPE_CONFIGS).find(([, cfg]) => cfg === typeConfig)?.[0] || 'mock-type'
  const publishedAt = (String(rawData.published_at || rawData.captured_at || today).match(/\d{4}-\d{2}-\d{2}/) || [today])[0]
  const mockTags = ['mock', ...tenantSeedKeywords(repoRoot).slice(0, 1)].filter(Boolean)
  let title
  if (typeName === 'meeting-notes') title = `${publishedAt}-mock会议主题`
  else if (typeName === 'product-spec') title = '2026-Q2-mock产品-mock方案'
  else title = '2026-Q2-mock机构-mock主题'

  const fm = [
    `---`,
    `title: "${title}"`,
    `category: ${typeConfig.category}`,
    `type: ${typeName}`,
    `type_proposal: false`,
    `tags: [${mockTags.join(', ')}]`,
    `depth: ${typeConfig.depth}`,
    `heat: 0`,
    `last_accessed: ${today}`,
  ]
  if (typeConfig.needsPublishedAt) fm.push(`published_at: ${publishedAt}`)
  fm.push(
    `visibility: team`,
    `review_required_reasons: []`,
    `related: []`,
    `source_raw:`,
    `  - ${relSource}`,
    `vocab_normalized: false`,
    `last_model_tier: standard`,
    `---`,
    ``,
    `# ${title}`,
    ``,
  )

  const sectionLines = []
  for (const sec of typeConfig.sections) {
    sectionLines.push(`## ${sec.num}. ${sec.label}`)
    sectionLines.push(``)
    if (sec.label === '原文位置' || sec.label === '原始记录') {
      sectionLines.push(`- \`${relSource}\``)
    } else if (sec.label === '决议 / 行动项') {
      sectionLines.push(`- [ ] mock-action (owner: TBD, due: TBD)`)
    } else {
      sectionLines.push(`- mock-${sec.label}：本条由 --mock 模式生成，不代表真实内容`)
    }
    sectionLines.push(``)
  }

  return fm.join('\n') + sectionLines.join('\n')
}


// =================== api client ===================

async function callDeepseek({ tier, prompt, systemMessage, maxTokens, temperature, mock, mockResponse }) {
  const baseUrl = (process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').replace(/\/$/, '')
  const modelByTier = {
    light: process.env.DEEPSEEK_MODEL_LIGHT || 'deepseek-v4-flash',
    standard: process.env.DEEPSEEK_MODEL_STANDARD || 'deepseek-v4-flash',
    heavy: process.env.DEEPSEEK_MODEL_HEAVY || 'deepseek-v4-pro',
  }
  const model = modelByTier[tier]

  if (mock) {
    return { modelId: `mock:${model}`, content: mockResponse, usage: null }
  }

  const apiKey = process.env.DEEPSEEK_API_KEY
  if (!apiKey) {
    console.error('Missing DEEPSEEK_API_KEY. Set it in your shell environment; do not write it into git files.')
    process.exit(2)
  }

  try {
    checkPromptBudget({
      systemPrompt: systemMessage || '',
      userPrompt: prompt || '',
      modelId: model,
      maxTokens: maxTokens || 2500,
    })
  } catch (err) {
    if (err instanceof BudgetExceededError) {
      console.error(`[token-gate] Stage ${tier} prompt over budget (P4 / ADR-023):`)
      console.error(`  estimated_input: ${err.actualTokens} tokens`)
      console.error(`  max_tokens: ${err.maxTokens}`)
      console.error(`  context_window: ${err.contextWindow}`)
      console.error(`  budget: ${err.budgetTokens} tokens (= context_window × 0.85 − max_tokens)`)
      console.error(`  尝试: 拆 raw 文件 / 下调 max_tokens / 切 heavy tier (deepseek-v4-pro, ctx=1048576)`)
      process.exit(3)
    }
    throw err
  }

  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: systemMessage },
        { role: 'user', content: prompt },
      ],
      temperature,
      max_tokens: maxTokens,
    }),
  })

  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch {}

  if (!res.ok) {
    console.error(`DeepSeek call failed (tier:${tier}): HTTP ${res.status}`)
    console.error(json ? JSON.stringify(redact(json), null, 2) : text.slice(0, 800))
    process.exit(1)
  }

  return {
    modelId: json?.model || model,
    content: json?.choices?.[0]?.message?.content || '',
    usage: json?.usage || null,
  }
}


// =================== validation ===================

function parseClassificationOrThrow(text) {
  const cleaned = stripFences(text).trim()
  const m = cleaned.match(/\{[\s\S]*\}/)
  if (!m) throw new Error(`stage1 response not parseable as JSON: ${cleaned.slice(0, 200)}`)
  let parsed
  try {
    parsed = JSON.parse(m[0])
  } catch (e) {
    throw new Error(`stage1 JSON parse error: ${m[0].slice(0, 200)}`)
  }
  // Normalize: model sometimes returns "type":"event/market-digest" instead of just "market-digest"
  if (typeof parsed.type === 'string' && parsed.type.includes('/')) {
    const parts = parsed.type.split('/')
    if (parts.length === 2 && parts[0] === parsed.category) {
      parsed.type = parts[1]
    }
  }
  return parsed
}

function validateDraft({ draftParsed, draftText, relSource, typeConfig }) {
  const issues = []
  const data = draftParsed.data
  if (!draftText.startsWith('---')) issues.push('output 不以 frontmatter 开头')
  if (data.category !== typeConfig.category) issues.push(`category 必须为 ${typeConfig.category}，实为 ${data.category || '(missing)'}`)
  const expectedType = Object.entries(TYPE_CONFIGS).find(([, cfg]) => cfg === typeConfig)?.[0]
  if (data.type !== expectedType) issues.push(`type 必须为 ${expectedType}，实为 ${data.type || '(missing)'}`)
  if (!data.title) issues.push('title 缺失')
  if (typeConfig.needsPublishedAt && !data.published_at) issues.push('published_at 缺失（本 type 必填）')
  if (!draftText.includes(relSource)) {
    issues.push(`source_raw 未逐字包含 raw 路径：${relSource}（P5 / ingest.md §2 强制）`)
  }
  if (!/^related:\s*\[\s*\]/m.test(draftText)) {
    issues.push('related 必须为空数组 `[]`（v0.1 不做实体连接）')
  }
  for (const sec of typeConfig.sections) {
    const labelEsc = escapeRegex(sec.label)
    const re = new RegExp(`^##\\s+${sec.num}\\.\\s+${labelEsc}\\s*$`, 'm')
    if (!re.test(draftText)) {
      issues.push(`缺章节 \`## ${sec.num}. ${sec.label}\``)
    }
  }
  return { ok: issues.length === 0, issues }
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function stripFences(text) {
  const m = text.match(/^\s*```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/i)
  return m ? m[1] : text
}


// =================== shared utils (mirrors run.mjs / draft.mjs) ===================

function findExistingIngest(relSource) {
  const wikiRoot = tenantWikiDirAbs(repoRoot)
  const logPhysical = tenantWikiLogAbs(repoRoot)
  const tenantPrefix = `${tenantDirRel(repoRoot)}/`
  for (const abs of walk(wikiRoot).filter((p) => p.endsWith('.md'))) {
    if (abs === logPhysical) continue
    const text = fs.readFileSync(abs, 'utf8')
    if (text.includes(relSource)) {
      const physicalRel = toPosix(path.relative(repoRoot, abs))
      return physicalRel.startsWith(tenantPrefix) ? physicalRel.slice(tenantPrefix.length) : physicalRel
    }
  }
  return null
}

function prependLogLine(line) {
  const logPath = tenantWikiLogAbs(repoRoot)
  const raw = fs.readFileSync(logPath, 'utf8')
  const lines = raw.split('\n')
  let insertAt = lines.length
  for (let i = 0; i < lines.length; i++) {
    if (/^\d{4}-\d{2}-\d{2}/.test(lines[i])) { insertAt = i; break }
  }
  lines.splice(insertAt, 0, line)
  fs.writeFileSync(logPath, lines.join('\n'))
}

function resolveSource(rel) {
  if (rel.includes('..')) throw new Error('source path must not contain ..')
  const tenantPrefix = `${tenantDirRel(repoRoot)}/`
  if (rel.startsWith(`${tenantPrefix}raw/`)) {
    const abs = path.join(repoRoot, rel)
    if (!fs.existsSync(abs)) throw new Error(`source not found: ${rel}`)
    return { abs, logicalRel: rel.slice(tenantPrefix.length) }
  }
  if (!rel.startsWith('raw/')) {
    throw new Error(`source must start with raw/ or ${tenantPrefix}raw/`)
  }
  const baseAbs = path.join(repoRoot, rel)
  if (fs.existsSync(baseAbs)) return { abs: baseAbs, logicalRel: rel }
  const tenantPhys = path.join(tenantAbs(repoRoot), rel)
  if (fs.existsSync(tenantPhys)) return { abs: tenantPhys, logicalRel: rel }
  throw new Error(`source not found in base or tenant: ${rel}`)
}

function parseFrontmatter(text) {
  if (!text.startsWith('---')) return { data: {}, body: text }
  const end = text.indexOf('\n---', 3)
  if (end < 0) return { data: {}, body: text }
  const yaml = text.slice(3, end).trim()
  const body = text.slice(end + 4).replace(/^\r?\n/, '')
  const data = {}
  for (const line of yaml.split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
    if (!m) continue
    data[m[1]] = unquote(m[2].trim())
  }
  return { data, body }
}

function unquote(value) {
  if (!value) return ''
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) return value.slice(1, -1)
  return value
}

function compactTitle(value) {
  return String(value || 'untitled')
    .normalize('NFKC')
    .replace(/\.md$/i, '')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, '')
    .slice(0, 48) || 'untitled'
}

function filenameSafe(value) {
  return compactTitle(value).replace(/\.md/gi, '') + '.md'
}

function fallbackTitle(rel) {
  return rel.split('/').pop().replace(/\.md$/, '')
}

function nowStamp() {
  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function walk(dir) {
  if (!fs.existsSync(dir)) return []
  const out = []
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, ent.name)
    if (ent.isDirectory()) out.push(...walk(abs))
    else if (ent.isFile()) out.push(abs)
  }
  return out
}

function readArg(name) {
  const idx = process.argv.indexOf(name)
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1]
  return null
}

function findRepoRoot(start) {
  let cur = start
  while (cur && cur !== path.dirname(cur)) {
    if (fs.existsSync(path.join(cur, 'tenant.md')) && fs.existsSync(path.join(cur, 'raw'))) return cur
    cur = path.dirname(cur)
  }
  throw new Error('Cannot find llm-wiki repo root')
}

function toPosix(value) {
  return value.replace(/\\/g, '/')
}

function redact(value) {
  const text = JSON.stringify(value)
  return JSON.parse(text.replace(/sk-[A-Za-z0-9_-]+/g, 'sk-***redacted***'))
}

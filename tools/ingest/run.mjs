#!/usr/bin/env node
/**
 * Formal ingest runner v0.1.
 *
 * Scope:
 * - supports raw/* markdown that infers to market-digest (keyword-based) or
 *   meeting-notes (capture_mode: agent-relay — IM agent like 蓝皮 dropped it,
 *   already structured by the upstream LLM, passthrough rather than re-template)
 * - writes one new wiki page and appends wiki/log.md only with --yes
 * - refuses to ingest a source already referenced by an existing wiki page
 * - does not call models, does not merge entities, does not update entity-map
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  tenantAbs,
  tenantDirRel,
  tenantWikiDirAbs,
  tenantWikiLogAbs,
  tenantSeedKeywords,
} from '../lib/tenant-paths.mjs'
import { runStageA } from '../lib/stage-a.mjs'
import { splitMarkdown } from '../lib/chunker.mjs'
import { upsertPageManifest } from '../lib/chunk-manifest.mjs'

const repoRoot = findRepoRoot(process.cwd())
const source = readArg('--source')
const yes = process.argv.includes('--yes')
if (!source) {
  console.error('Usage: node tools/ingest/run.mjs --source raw/path/to/source.md [--yes]')
  process.exit(2)
}

const { abs: sourceAbs, logicalRel: relSource } = resolveSource(toPosix(source))

const existing = findExistingIngest(relSource)
if (existing) {
  console.log(`already ingested: ${relSource} -> ${existing}`)
  process.exit(0)
}

const raw = fs.readFileSync(sourceAbs, 'utf8')
const parsed = parseFrontmatter(raw)
const body = parsed.body.trim()
const inferred = inferType(relSource, parsed.data, body)
const SUPPORTED_TYPES = new Set(['market-digest', 'meeting-notes', 'product-spec'])
if (!SUPPORTED_TYPES.has(inferred.type)) {
  // 友好错误：前端 inbox UI 会展示，提示用户该 raw 当前 deterministic 推断不出 type
  console.error(`[ingest] cannot infer supported type for ${relSource}`)
  console.error(`[ingest] inferred: ${inferred.category}/${inferred.type}`)
  console.error(`[ingest] hint: deterministic v0.1 supports market-digest (关键词: 报告/年报/digest 等)、meeting-notes (capture_mode: agent-relay)、product-spec (capture_mode: kdocs-pull)。其他来源请联系管理员手工分类，或等 deepseek mode 接通后走 LLM 分类。`)
  process.exit(3)
}

const now = new Date().toISOString().slice(0, 10)
const TYPE_CONFIG = {
  'market-digest': { subdir: 'market-digests', title: draftTitle, render: renderMarketDigest, logNote: 'deterministic market-digest ingest v0 (no LLM, tools/ingest/run.mjs)' },
  'meeting-notes': { subdir: 'meeting-notes', title: meetingNotesTitle, render: renderMeetingNotesPassthrough, logNote: 'deterministic meeting-notes passthrough v0.1 (agent-relay, no LLM, tools/ingest/run.mjs)' },
  'product-spec': { subdir: 'product-specs', title: productSpecTitle, render: renderProductSpecPassthrough, logNote: 'deterministic product-spec passthrough v0.2 (kdocs-pull, no LLM, tools/ingest/run.mjs)' },
}
const cfg = TYPE_CONFIG[inferred.type]
const title = cfg.title === draftTitle ? cfg.title(relSource, parsed.data) : cfg.title(parsed.data, relSource, now)
const wikiRel = `wiki/${cfg.subdir}/${filenameSafe(title)}`
const wikiAbs = path.join(tenantWikiDirAbs(repoRoot), cfg.subdir, filenameSafe(title))
if (fs.existsSync(wikiAbs)) throw new Error(`target wiki page already exists: ${wikiRel}`)

const page = cfg.render({ title, relSource, data: parsed.data, body, now })
const logEvent = inferred.category === 'event' ? 'event-new' : 'entity-new'
const logLine = `${nowStamp()} | ingest | ${relSource} → ${wikiRel} | tier:light | model:none | ${logEvent} | ${cfg.logNote}; source_raw:${relSource}`

if (!yes) {
  console.log('[dry-run] would write:')
  console.log(`  ${wikiRel}`)
  console.log('[dry-run] would append log:')
  console.log(`  ${logLine}`)
  console.log('Run with --yes to write.')
  process.exit(0)
}

fs.mkdirSync(path.dirname(wikiAbs), { recursive: true })
fs.writeFileSync(wikiAbs, page)
prependLogLine(logLine)
console.log(`wrote: ${wikiRel}`)

// chunk-manifest 同步落盘（lint.md §2.i SSOT 契约 — ingest 期切分作 ground truth）
try {
  const { chunks, warnings } = splitMarkdown(page)
  upsertPageManifest(repoRoot, wikiRel, chunks, { indexedAt: new Date().toISOString() })
  console.log(`chunk-manifest: ${chunks.length} chunks for ${wikiRel}`)
  for (const w of warnings) console.warn(`[chunker] ${w}`)
} catch (e) {
  console.warn(`[chunker] split failed for ${wikiRel}: ${e.message} (manifest 该页留空，retrieve 走 fallback)`)
}

// Stage A — 资产处理（P14a / ADR-024 / ingest §2.A）
// fail-soft：单图失败不阻断 ingest；vision tier 缺失整段跳过；尊重 SKIP_STAGE_A 环境变量
await runStageA({
  rawMarkdown: raw,
  rawSourceLogical: relSource,
  wikiPageLogical: wikiRel,
  tenantAbs: tenantAbs(repoRoot),
  repoRoot,
})

function renderMarketDigest(ctx) {
  const tags = inferTags(ctx)
  const publishedAt = normalizeDate(ctx.data.published_at || ctx.data.captured_at || ctx.now)
  const findings = pickSentences(ctx.body, 6)
  const numbers = extractNumbers(ctx.body)
  return `---\ntitle: ${yamlQuote(ctx.title)}\ncategory: event\ntype: market-digest\ntype_proposal: false\ntags: [${tags.map(yamlQuote).join(', ')}]\ndepth: 3\nheat: 0\nlast_accessed: ${ctx.now}\npublished_at: ${publishedAt}\nvisibility: team\nreview_required_reasons: []\nrelated: []\nsource_raw:\n  - ${ctx.relSource}\nvocab_normalized: false\nlast_model_tier: light\n---\n\n# ${ctx.title}\n\n## 1. 来源报告\n\n- 原始路径：\`${ctx.relSource}\`\n- 原文链接：${ctx.data.source_url || 'TBD'}\n- 发布方：${ctx.data.publisher || publisherFrom(ctx.data, ctx.relSource)}\n- 发布时间：${publishedAt}\n\n## 2. 核心发现\n\n${findings.length ? findings.map((s) => `- ${s}`).join('\n') : '- TBD：需要 standard tier 通读原文后补齐。'}\n\n## 3. 与我相关的点\n\n- TBD：需要内容管家或 host agent 结合当前业务问题补齐。\n\n## 4. 数据速查\n\n${numbers.length ? numbers.map((s) => `- ${s}`).join('\n') : '- TBD：未在 v0 机械抽取阶段抽到稳定数字。'}\n\n## 5. 后续跟进事项\n\n- 内容管家确认本页标题、tags、related 是否准确。\n- 若本材料含关键图片/PDF 附件，按 \`schema/assets.md\` 规则处理。\n\n## 6. 原文位置\n\n- \`${ctx.relSource}\`\n`
}

function meetingNotesTitle(data, rel, now) {
  // meeting-notes 命名规则（page-template）：{YYYY-MM-DD}-{会议主题}
  // 蓝皮 frontmatter 里的 title 通常已经是「{主题}+纪要/讨论」，前面拼上日期即可
  const rawTitle = (data.title || fallbackTitle(rel)).trim()
  const dateRaw = String(data.captured_at || data.published_at || now)
  const m = dateRaw.match(/(\d{4})-(\d{2})-(\d{2})/)
  const date = m ? `${m[1]}-${m[2]}-${m[3]}` : now
  // 如果 title 里已经带日期前缀就不重复
  if (/^\d{4}-\d{2}-\d{2}/.test(rawTitle)) return compactTitle(rawTitle)
  return compactTitle(`${date}-${rawTitle}`)
}

function renderMeetingNotesPassthrough(ctx) {
  const tags = inferTags(ctx)
  const publishedAt = normalizeDate(ctx.data.published_at || ctx.data.captured_at || ctx.now)
  // passthrough：保留蓝皮已整理好的 markdown 正文，不强行套 6 章节模板（meeting-notes 模板说"忠实记录，不替双方润色"）。
  // 末尾追加一个固定的「## 来源记录」段，确保 source_raw 在正文也能被读到。
  const bodyTrimmed = stripLeadingH1(ctx.body, ctx.title).trim()
  const sourceUrl = ctx.data.source_url || ''
  const captureMode = ctx.data.capture_mode || 'agent-relay'
  const agentId = ctx.data.agent_id || 'unknown'
  return `---\ntitle: ${yamlQuote(ctx.title)}\ncategory: event\ntype: meeting-notes\ntype_proposal: false\ntags: [${tags.map(yamlQuote).join(', ')}]\ndepth: 2\nheat: 0\nlast_accessed: ${ctx.now}\npublished_at: ${publishedAt}\nvisibility: team\nreview_required_reasons: []\nrelated: []\nsource_raw:\n  - ${ctx.relSource}\nvocab_normalized: false\nlast_model_tier: light\n---\n\n# ${ctx.title}\n\n${bodyTrimmed}\n\n## 来源记录\n\n- 原始路径：\`${ctx.relSource}\`\n- 采集方式：\`${captureMode}\`（${agentId}）\n${sourceUrl ? `- 原文链接：${sourceUrl}\n` : ''}- 采集时间：${ctx.data.captured_at || publishedAt}\n`
}

function stripLeadingH1(body, title) {
  // 如果 raw body 的第一行就是 H1（不论是否与 wiki page title 完全一致），剥掉它避免 wiki page 出现两个 H1
  // 比 strict equality 宽松：raw 里常有 "# 原标题" 而 wiki title 加了日期前缀
  const lines = body.split('\n')
  let i = 0
  while (i < lines.length && lines[i].trim() === '') i += 1
  if (i < lines.length && /^#\s+/.test(lines[i])) {
    return lines.slice(i + 1).join('\n')
  }
  return body
}

function productSpecTitle(data, rel, _now) {
  // product-spec 命名规则（page-template）较宽松，直接用 frontmatter title；fallback 用文件名
  // kdocs-cli 拉的文件名通常是 `2026-04-28-kdocs-xxx.md`，frontmatter title 是文档原标题（如「【AIServer】示例助手365 API 协议接口支撑」），更可读
  return compactTitle((data.title || fallbackTitle(rel)).trim())
}

function renderProductSpecPassthrough(ctx) {
  const tags = inferTags(ctx)
  const publishedAt = normalizeDate(ctx.data.published_at || ctx.data.captured_at || ctx.now)
  // passthrough：kdocs 导出的 markdown 已经结构化好，直接保留正文 + 加 frontmatter + 末尾「来源记录」段。
  // 不强行套 product-spec 模板的 7 章节（背景/目标/方案/边界/里程碑/变更记录/原文位置）；后续 deepseek mode 接通或人工编辑时再补。
  const bodyTrimmed = stripLeadingH1(ctx.body, ctx.title).trim()
  const sourceUrl = ctx.data.source_url || ''
  const captureMode = ctx.data.capture_mode || 'kdocs-pull'
  const publisher = ctx.data.publisher || 'unknown'
  return `---\ntitle: ${yamlQuote(ctx.title)}\ncategory: entity\ntype: product-spec\ntype_proposal: false\ntags: [${tags.map(yamlQuote).join(', ')}]\ndepth: 3\nheat: 0\nlast_accessed: ${ctx.now}\npublished_at: ${publishedAt}\nvisibility: team\nreview_required_reasons: ["passthrough-no-section-split"]\nrelated: []\nsource_raw:\n  - ${ctx.relSource}\nvocab_normalized: false\nlast_model_tier: light\n---\n\n# ${ctx.title}\n\n${bodyTrimmed}\n\n## 来源记录\n\n- 原始路径：\`${ctx.relSource}\`\n- 采集方式：\`${captureMode}\`（${ctx.data.clipper || 'unknown'}）\n- 文档作者：${publisher}\n${sourceUrl ? `- 原文链接：${sourceUrl}\n` : ''}- 采集时间：${ctx.data.captured_at || publishedAt}\n\n> **注**：本页由 deterministic passthrough 入库，未按 \`product-spec\` 模板的 7 章节切分。等内容管家或 deepseek mode 重整后移除 \`review_required_reasons: passthrough-no-section-split\` 标记。\n`
}

function findExistingIngest(relSource) {
  const wikiRoot = tenantWikiDirAbs(repoRoot)
  const logPhysical = tenantWikiLogAbs(repoRoot)
  for (const abs of walk(wikiRoot).filter((p) => p.endsWith('.md'))) {
    if (abs === logPhysical) continue
    const text = fs.readFileSync(abs, 'utf8')
    if (text.includes(relSource)) {
      const physicalRel = toPosix(path.relative(repoRoot, abs))
      // Translate physical (tenant/<id>/wiki/...) → logical (wiki/...) for output
      const tenantPrefix = `${tenantDirRel(repoRoot)}/`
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
    if (/^\d{4}-\d{2}-\d{2}/.test(lines[i])) {
      insertAt = i
      break
    }
  }
  lines.splice(insertAt, 0, line)
  fs.writeFileSync(logPath, lines.join('\n'))
}

/**
 * resolveSource: accept logical 'raw/...' path, try base then tenant_dir/raw/.
 * Also accept tenant physical path 'tenant/<id>/raw/...' (caller convenience).
 * Returns {abs: physical absolute, logicalRel: 'raw/...'} for recording.
 */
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

function inferType(rel, data, text) {
  // agent-relay (蓝皮 / 其他 IM agent 通过 POST /__api/raw/from-agent 落档) → meeting-notes passthrough
  // 这类 raw 已被上游 LLM 结构化整理，passthrough 比 keyword 推断更尊重原意
  if (data.capture_mode === 'agent-relay' || data.clipper === 'demo-bridge-agent') {
    return { category: 'event', type: 'meeting-notes' }
  }
  const haystack = `${rel}\n${data.title || ''}\n${text.slice(0, 1000)}`.toLowerCase()
  // 关键字命中行业报告 → market-digest（即使来源是 kdocs-pull，行业评论类优先归 market-digest）
  if (rel.includes('/media/') || /(报告|年报|市场|行业|财经|图鉴|盘点|digest|report|三分天下)/i.test(haystack)) {
    return { category: 'event', type: 'market-digest' }
  }
  // 已知结构化采集来源 → product-spec passthrough 兜底
  // - kdocs-cli (kdocs-pull): 内部 kdocs 文档批量拉
  // - llm-wiki-clipper (selection / fullpage): 浏览器扩展采集任意网页
  // 这些都是结构化 markdown，passthrough 不切章节，等 deepseek mode 接通后人工/LLM 后期校正
  if (
    data.capture_mode === 'kdocs-pull'
    || data.capture_mode === 'selection'
    || data.capture_mode === 'fullpage'
    || (data.clipper && data.clipper.startsWith('kdocs-cli'))
    || (data.clipper && data.clipper.startsWith('llm-wiki-clipper'))
  ) {
    return { category: 'entity', type: 'product-spec' }
  }
  return { category: 'unknown', type: 'unknown' }
}

function draftTitle(rel, data) {
  const base = data.title || fallbackTitle(rel)
  return `${yearQuarter(data.published_at || data.captured_at)}-${publisherFrom(data, rel)}-${compactTitle(base)}`
}

function inferTags(ctx) {
  const text = `${ctx.title} ${ctx.body}`
  const tags = []
  for (const t of tenantSeedKeywords(repoRoot)) {
    if (text.includes(t)) tags.push(t)
  }
  if (ctx.data.publisher) tags.push(String(ctx.data.publisher))
  return [...new Set(tags)].slice(0, 8)
}

function pickSentences(text, max) {
  return text
    .replace(/\r/g, '')
    .split(/[。！？\n]/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 12 && s.length <= 140)
    .slice(0, max)
}

function extractNumbers(text) {
  const matches = text.match(/[^。！？\n]*\d+(?:\.\d+)?\s*(?:%|元|亿|万|年|月|吨|ml|ML|瓶|罐)[^。！？\n]*/g) || []
  return [...new Set(matches.map((s) => s.trim()))].slice(0, 6)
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

function yamlQuote(value) {
  return JSON.stringify(String(value || ''))
}

function yearQuarter(value) {
  const d = String(value || '')
  const m = d.match(/^(\d{4})-(\d{2})/)
  if (!m) {
    const now = new Date()
    return `${now.getFullYear()}-Q${Math.floor(now.getMonth() / 3) + 1}`
  }
  return `${m[1]}-Q${Math.floor((Number(m[2]) - 1) / 3) + 1}`
}

function publisherFrom(data, rel) {
  if (data.publisher) return compactTitle(data.publisher)
  const parts = fallbackTitle(rel).split('-')
  return compactTitle(parts[1] || parts[0] || 'unknown')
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

function normalizeDate(value) {
  const m = String(value || '').match(/\d{4}-\d{2}-\d{2}/)
  return m ? m[0] : new Date().toISOString().slice(0, 10)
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

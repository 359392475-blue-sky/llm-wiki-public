#!/usr/bin/env node
/**
 * Draft a candidate wiki page from one raw markdown source.
 *
 * This is a deterministic dev helper. It does not call models and does not
 * write to wiki/. Drafts are exported under dist/ingest-drafts/ for review.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { tenantDirRel, resolveRawLogical, tenantAbs, tenantSeedKeywords } from '../lib/tenant-paths.mjs'

const repoRoot = findRepoRoot(process.cwd())
const source = readArg('--source')
if (!source) {
  console.error('Usage: node tools/ingest/draft.mjs --source raw/path/to/source.md [--out dist/ingest-drafts]')
  process.exit(2)
}

const outRoot = path.resolve(repoRoot, readArg('--out') || `${tenantDirRel(repoRoot)}/dist/ingest-drafts`)
const relInput = toPosix(source)
if (relInput.includes('..')) throw new Error('source path must not contain ..')
const tenantPrefix = `${tenantDirRel(repoRoot)}/`
let relSource
let sourceAbs
if (relInput.startsWith(`${tenantPrefix}raw/`)) {
  sourceAbs = path.join(repoRoot, relInput)
  if (!fs.existsSync(sourceAbs)) throw new Error(`source not found: ${relInput}`)
  relSource = relInput.slice(tenantPrefix.length)
} else if (relInput.startsWith('raw/')) {
  sourceAbs = resolveRawLogical(repoRoot, relInput)
  if (!sourceAbs) throw new Error(`source not found in base or tenant: ${relInput}`)
  relSource = relInput
} else {
  throw new Error(`source must start with raw/ or ${tenantPrefix}raw/`)
}

const raw = fs.readFileSync(sourceAbs, 'utf8')
const parsed = parseFrontmatter(raw)
const body = parsed.body.trim()
const sourceKind = relSource.split('/')[1] || 'raw'
const now = new Date().toISOString().slice(0, 10)
const inferred = inferType(relSource, parsed.data, body)
const title = draftTitle(relSource, parsed.data, inferred)
const draftPath = `wiki/${inferred.directory}/${filenameSafe(title)}`
const draft = renderDraft({ title, inferred, relSource, sourceKind, data: parsed.data, body, now })
const report = renderReport({ title, inferred, relSource, sourceKind, data: parsed.data, body, draftPath })

const id = createHash('sha256').update(relSource).digest('hex').slice(0, 8)
const destDir = path.join(outRoot, `${now}-${id}`)
fs.rmSync(destDir, { recursive: true, force: true })
fs.mkdirSync(destDir, { recursive: true })
fs.writeFileSync(path.join(destDir, 'draft.md'), draft)
fs.writeFileSync(path.join(destDir, 'gate-report.md'), report)
fs.writeFileSync(path.join(destDir, 'manifest.json'), JSON.stringify({
  source: relSource,
  draft_path: draftPath,
  inferred,
  generated_at: new Date().toISOString(),
  files: ['draft.md', 'gate-report.md', 'manifest.json'],
}, null, 2) + '\n')

console.log(`draft written: ${destDir}`)
console.log(`suggested path: ${draftPath}`)
console.log(`inferred: ${inferred.category}/${inferred.type}`)

function inferType(rel, data, text) {
  const haystack = `${rel}\n${data.title || ''}\n${text.slice(0, 1000)}`.toLowerCase()
  if (rel.includes('/media/') || /(报告|年报|市场|行业|财经|图鉴|盘点|digest|report)/i.test(haystack)) {
    return { category: 'event', type: 'market-digest', directory: 'market-digests', confidence: 'medium' }
  }
  if (/(产品|sku|规格|product|spec)/i.test(haystack)) {
    return { category: 'entity', type: 'product', directory: 'products', confidence: 'low' }
  }
  return { category: 'event', type: 'market-digest', directory: 'market-digests', confidence: 'low' }
}

function draftTitle(rel, data, inferred) {
  if (inferred.type === 'market-digest') {
    const base = data.title || fallbackTitle(rel)
    return `${yearQuarter(data.published_at || data.captured_at)}-${publisherFrom(data, rel)}-${compactTitle(base)}`
  }
  return compactTitle(data.title || fallbackTitle(rel))
}

function renderDraft(ctx) {
  const tags = inferTags(ctx)
  const publishedAt = normalizeDate(ctx.data.published_at || ctx.data.captured_at || ctx.now)
  const findings = pickSentences(ctx.body, 6)
  return `---\ntitle: ${yamlQuote(ctx.title)}\ncategory: ${ctx.inferred.category}\ntype: ${ctx.inferred.type}\ntype_proposal: false\ntags: [${tags.map(yamlQuote).join(', ')}]\ndepth: 3\nheat: 0\nlast_accessed: ${ctx.now}\npublished_at: ${publishedAt}\nvisibility: team\nreview_required_reasons: []\nrelated: []\nsource_raw:\n  - ${ctx.relSource}\nvocab_normalized: false\nlast_model_tier: light\n---\n\n# ${ctx.title}\n\n## 1. 来源报告\n\n- 原始路径：\`${ctx.relSource}\`\n- 原文链接：${ctx.data.source_url || 'TBD'}\n- 发布方：${ctx.data.publisher || publisherFrom(ctx.data, ctx.relSource)}\n- 发布时间：${publishedAt}\n\n## 2. 核心发现\n\n${findings.map((s) => `- ${s}`).join('\n') || '- TBD：需要 standard tier 通读原文后补齐。'}\n\n## 3. 与我相关的点\n\n- TBD：需要 standard tier 结合当前业务问题补齐。\n\n## 4. 数据速查\n\n${extractNumbers(ctx.body).map((s) => `- ${s}`).join('\n') || '- TBD：未在草稿阶段抽到稳定数字。'}\n\n## 5. 后续跟进事项\n\n- 内容管家确认本页标题、tags、related 是否准确。\n- 若本材料含关键图片/PDF 附件，等待 TBD-9 定义后补 raw/assets/ 规则。\n\n## 6. 原文位置\n\n- \`${ctx.relSource}\`\n`
}

function renderReport(ctx) {
  const issues = []
  if (!ctx.data.title) issues.push('raw frontmatter 缺 title，已用文件名兜底')
  if (!ctx.data.source_url && ctx.sourceKind === 'media') issues.push('media raw 缺 source_url')
  if (ctx.inferred.confidence !== 'medium') issues.push(`分类置信度 ${ctx.inferred.confidence}，建议人工复核 category/type`)
  return `# Ingest Draft Gate Report\n\n- source: \`${ctx.relSource}\`\n- suggested draft path: \`${ctx.draftPath}\`\n- inferred: \`${ctx.inferred.category}/${ctx.inferred.type}\` (${ctx.inferred.confidence})\n- body chars: ${ctx.body.length}\n\n## Gate\n\n${issues.length ? issues.map((x) => `- ${x}`).join('\n') : '- 无阻塞问题；可交给 standard tier 继续完善。'}\n\n## Next\n\n1. 人工查看 \`draft.md\`。\n2. 若认可方向，由 host agent / runtime agent 按 \`schema/workflows/ingest.md\` 正式重写并落入 wiki。\n3. 本 helper 不直接写 \`wiki/\`，避免 deterministic 草稿污染正式知识库。\n`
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
  const q = Math.floor((Number(m[2]) - 1) / 3) + 1
  return `${m[1]}-Q${q}`
}

function publisherFrom(data, rel) {
  if (data.publisher) return compactTitle(data.publisher)
  const name = fallbackTitle(rel)
  const parts = name.split('-')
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

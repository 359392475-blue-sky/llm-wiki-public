/**
 * 开发态：从本机仓库根读取 wiki/ 与 schema/runtime-params.md。
 * 路径由 LLM_WIKI_REPO_ROOT 或「本文件所在目录的上一级」解析，禁止写死机器路径（ADR-002）。
 */
import path from 'node:path'
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import matter from 'gray-matter'
import {
  tenantAbs,
  tenantDirRel,
  tenantId,
  tenantWikiDirAbs,
  tenantWikiLogAbs,
  tenantEntityMapAbs,
  tenantBusinessDomain,
  tenantSearchPlaceholder,
  tenantChunkManifestAbs,
  rawRoots,
  physicalToLogical,
  resolveProposalLogical,
  createTenantContext,
} from '../tools/lib/tenant-paths.mjs'
import { splitMarkdown } from '../tools/lib/chunker.mjs'
import { loadManifest } from '../tools/lib/chunk-manifest.mjs'

function repoRootFromEnv(configRoot) {
  const env = process.env.LLM_WIKI_REPO_ROOT
  if (env && env.trim()) return path.resolve(env.trim())
  return path.resolve(configRoot, '..')
}

function walkMarkdownFiles(absDir, relPosix) {
  const acc = []
  if (!fs.existsSync(absDir)) return acc
  for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
    const abs = path.join(absDir, ent.name)
    const nextRel = relPosix ? `${relPosix}/${ent.name}` : ent.name
    if (ent.isDirectory()) acc.push(...walkMarkdownFiles(abs, nextRel))
    else if (ent.isFile() && ent.name.endsWith('.md')) acc.push(nextRel.replace(/\\/g, '/'))
  }
  return acc
}

function pickRuntimeParam(mdText, param) {
  const esc = param.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(
    '\\|\\s*\\d+\\s*\\|\\s*`' + esc + '`\\s*\\|\\s*`([^`]+)`'
  )
  const m = mdText.match(re)
  return m ? m[1].trim() : null
}

function parseRuntimeParamsCold(mdText) {
  const heat = pickRuntimeParam(mdText, 'cold_migration_heat_threshold')
  const days = pickRuntimeParam(mdText, 'cold_migration_inactive_days')
  return {
    cold_migration_heat_threshold: heat != null ? Number(heat) : 0,
    cold_migration_inactive_days: days != null ? Number(days) : 90,
  }
}

function readRetrieveParams(repoRoot) {
  const paramsPath = path.join(repoRoot, 'schema', 'runtime-params.md')
  const fallback = { depthCeiling: 2, minResults: 3, recentWindowDays: 180 }
  let txt
  try { txt = fs.readFileSync(paramsPath, 'utf8') } catch { return fallback }
  const ceiling = Number(pickRuntimeParam(txt, 'main_search_depth_ceiling'))
  const minN = Number(pickRuntimeParam(txt, 'main_search_min_results'))
  const recent = Number(pickRuntimeParam(txt, 'main_search_recent_window_days'))
  return {
    depthCeiling: Number.isFinite(ceiling) && ceiling > 0 ? ceiling : 2,
    minResults: Number.isFinite(minN) && minN > 0 ? minN : 3,
    recentWindowDays: Number.isFinite(recent) && recent > 0 ? recent : 180,
  }
}

function readHeatDedupWindow(repoRoot) {
  const paramsPath = path.join(repoRoot, 'schema', 'runtime-params.md')
  try {
    const v = pickRuntimeParam(fs.readFileSync(paramsPath, 'utf8'), 'heat_dedup_window_days')
    const n = Number(v)
    if (Number.isFinite(n) && n > 0) return n
  } catch {
    /* fall through */
  }
  return 7
}

function daysSince(isoDateStr) {
  const t = new Date(isoDateStr + 'T12:00:00')
  if (Number.isNaN(t.getTime())) return null
  const now = new Date()
  return Math.floor((now - t) / (86400 * 1000))
}

function isColdEligible(fm, thresholds) {
  const depth = Number(fm.depth)
  const heat = Number(fm.heat)
  const last = fm.last_accessed
  if (!Number.isFinite(depth) || !Number.isFinite(heat) || typeof last !== 'string') return false
  if (depth < 3) return false
  if (heat > thresholds.cold_migration_heat_threshold) return false
  const inactive = daysSince(last)
  if (inactive == null) return false
  return inactive >= thresholds.cold_migration_inactive_days
}

/** 抽 H2/H3（跳围栏），锚点 id 与前端 injectAnchorsAndToc 对齐 */
function extractHeadings(content) {
  if (!content) return []
  const out = []
  const used = new Map()
  const lines = content.split('\n')
  let inFence = false
  for (const line of lines) {
    if (/^```/.test(line)) { inFence = !inFence; continue }
    if (inFence) continue
    const m = line.match(/^(#{2,3})\s+(.+?)\s*$/)
    if (!m) continue
    const level = m[1].length
    // 去掉标题里常见的 inline markdown（**粗** `代码` _斜_ [链](url)），与 marked 渲染后的 textContent 近似
    const text = m[2]
      .replace(/`([^`]*)`/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/\*([^*]+)\*/g, '$1')
      .replace(/_([^_]+)_/g, '$1')
      .replace(/~~([^~]+)~~/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .trim()
    if (!text) continue
    let anchor = text
    const seen = used.get(text) || 0
    if (seen > 0) anchor = `${text}-${seen + 1}`
    used.set(text, seen + 1)
    out.push({ level, text, anchor })
  }
  return out
}

// ===== Chunk manifest cache (lint.md §2.i SSOT 契约消费侧) =====
// 缓存 60s 或 jsonl mtime 变化即重读；retrieve 走 buildPagePool 时调用，避免每次请求重读 jsonl。
const CHUNK_MANIFEST_CACHE_TTL_MS = 60_000
let chunkManifestCache = { tenantKey: null, mtime: 0, loadedAt: 0, byPage: new Map() }

function loadChunkManifestCached(repoRoot) {
  const tenantKey = tenantWikiDirAbs(repoRoot)
  const manifestAbs = tenantChunkManifestAbs(repoRoot)
  let mtime = 0
  try { mtime = fs.statSync(manifestAbs).mtimeMs } catch { /* missing file ok */ }
  const now = Date.now()
  if (
    chunkManifestCache.tenantKey === tenantKey
    && chunkManifestCache.mtime === mtime
    && now - chunkManifestCache.loadedAt < CHUNK_MANIFEST_CACHE_TTL_MS
  ) {
    return chunkManifestCache.byPage
  }
  let byPage = new Map()
  try {
    const m = loadManifest(repoRoot)
    byPage = m.byPage
  } catch (e) {
    console.warn(`[chunk-manifest] load failed: ${e.message}; retrieve will run chunks without sanity check`)
  }
  chunkManifestCache = { tenantKey, mtime, loadedAt: now, byPage }
  return byPage
}

/**
 * chunker 输出 anchor `#text` / `#text-dup-2` / `#text-part-1`；
 * 前端 injectAnchorsAndToc 用 `text` / `text-2` 作为 element id。
 * 转换：去 `#` 前缀，`-dup-N` → `-N`（dup 形态对齐前端 dedup 命名）。
 * `-part-N` 不变（secondary chunk 无对应 DOM heading id，跳转落在父段位置）。
 */
function chunkAnchorToUrlAnchor(anchor) {
  const s = typeof anchor === 'string' && anchor.startsWith('#') ? anchor.slice(1) : (anchor || '')
  return s.replace(/-dup-(\d+)$/, '-$1')
}

/** YAML 里 `- [[xxx]]` 被 js-yaml 解析为 item = `[["xxx"]]`（外 flow seq 含内 flow seq）；递归取第一个字符串 */
function extractRelatedTitles(related) {
  if (!Array.isArray(related)) return []
  const out = []
  const firstString = (v) => {
    if (typeof v === 'string') return v
    if (Array.isArray(v)) {
      for (const x of v) {
        const r = firstString(x)
        if (r != null) return r
      }
    }
    return null
  }
  for (const item of related) {
    if (typeof item === 'string') {
      const m = item.match(/^\s*\[\[(.+?)\]\]\s*$/)
      out.push((m ? m[1] : item).trim())
      continue
    }
    const s = firstString(item)
    if (s) out.push(s.trim())
  }
  return out
}

function safeWikiFile(repoRoot, relQuery) {
  const decoded = decodeURIComponent(relQuery || '').replace(/\\/g, '/')
  if (!decoded.startsWith('wiki/') || !decoded.endsWith('.md')) return null
  if (decoded.includes('..')) return null
  const sub = decoded.slice('wiki/'.length)
  const wikiRoot = path.resolve(tenantWikiDirAbs(repoRoot))
  const abs = path.resolve(wikiRoot, sub)
  const wikiRootNorm = wikiRoot + path.sep
  if (abs !== wikiRoot && !abs.startsWith(wikiRootNorm)) return null
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null
  return abs
}

function safeProposalFile(repoRoot, relQuery) {
  const decoded = decodeURIComponent(relQuery || '').replace(/\\/g, '/')
  if (!decoded.startsWith('raw/inbox/proposals/') || !decoded.endsWith('.md')) return null
  if (decoded.includes('..')) return null
  const abs = resolveProposalLogical(repoRoot, decoded)
  if (!abs) return null
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null
  return abs
}

function rawDocTitle(relPosix, fm) {
  if (fm && fm.title) return String(fm.title)
  return relPosix.split('/').pop().replace(/\.md$/, '')
}

function rawDocKind(relPosix) {
  const parts = relPosix.split('/')
  return parts[1] || 'raw'
}

function readRawDocs(repoRoot) {
  // Walk both base raw/ (active inbox) and tenant raw/ (historical media); merge by logical path.
  const seen = new Map() // logicalRel -> physicalAbs
  for (const root of rawRoots(repoRoot)) {
    if (!fs.existsSync(root)) continue
    for (const r of walkMarkdownFiles(root, '')) {
      const physical = path.join(root, r)
      const logical = physicalToLogical(repoRoot, physical)
      if (logical.startsWith('raw/inbox/proposals/')) continue
      if (seen.has(logical)) continue
      seen.set(logical, physical)
    }
  }
  const rels = [...seen.keys()].sort()

  const docs = []
  for (const relPosix of rels) {
    const abs = seen.get(relPosix)
    let fm = {}
    let content = ''
    try {
      const raw = fs.readFileSync(abs, 'utf8')
      const parsed = matter(raw)
      fm = parsed.data || {}
      content = parsed.content || raw
    } catch {
      /* skip body */
    }
    docs.push({
      path: relPosix,
      title: rawDocTitle(relPosix, fm),
      kind: rawDocKind(relPosix),
      published_at: fm.published_at ?? null,
      source_url: fm.source_url ?? null,
      captured_at: fm.captured_at ?? null,
      clipper: fm.clipper ?? null,
      excerpt: content.trim().slice(0, 360),
      ready: Boolean(fm.title && (rawDocKind(relPosix) !== 'media' || fm.source_url)),
    })
  }
  return docs
}

function countBy(items, keyFn) {
  const out = {}
  for (const item of items) {
    const k = keyFn(item) || 'unknown'
    out[k] = (out[k] || 0) + 1
  }
  return out
}

function parseLogDate(line) {
  const m = line.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})/)
  if (!m) return null
  const [, y, mo, d, h, mi] = m
  const date = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi))
  return Number.isFinite(date.getTime()) ? date : null
}

function emptyQueryStats() {
  return {
    total_7d: 0,
    main_count: 0,
    deep_count: 0,
    no_coverage_count: 0,
    gated_count: 0,
    recent_no_coverage: [],
    top_miss_keywords: [],
  }
}

const KEYWORD_STOPWORDS = new Set([
  '怎么', '什么', '如何', '为什么', '哪些', '哪个', '可以', '没有', '需要',
  '请问', '帮我', '给我', '一下', '一个', '一些', '现在', '今天', '明天', '昨天',
  '我们', '他们', '大家', '关于', '请', '给', '我', '你', '他', '她', '是', '了',
  '的', '吗', '啊', '吧', '呢', '哦', '嗯', '有', '没', '不', '在', '上', '下',
  'the', 'and', 'for', 'with', 'this', 'that', 'are', 'was', 'were', 'have',
  'has', 'how', 'what', 'why', 'when', 'who', 'pls', 'please', 'help',
])

/** miss keyword 排行专用切词：基础 token only（不做 n-gram 展开），过滤短/纯数字/常见停用词。
 *  与 tokenizeQuery 不同：retrieve 召回需要 n-gram 提高匹配率，但 keyword 排行需要"干净计数"。 */
function tokenizeForKeywords(q) {
  if (typeof q !== 'string') return []
  const base = q.toLowerCase().split(/[\s,，。.！!？?；;：:、""''""''\(\)（）\[\]【】《》〈〉｜|\/\-_]+/u).map((s) => s.trim()).filter(Boolean)
  const out = []
  for (const tok of base) {
    if (tok.length < 2) continue
    if (/^\d+$/.test(tok)) continue
    if (KEYWORD_STOPWORDS.has(tok)) continue
    out.push(tok)
  }
  return out
}

function readLogStats(repoRoot) {
  const logPath = tenantWikiLogAbs(repoRoot)
  if (!fs.existsSync(logPath)) {
    return { total: 0, page_views: 0, reviews: 0, ingests: 0, latest: [], query: emptyQueryStats() }
  }
  const lines = fs.readFileSync(logPath, 'utf8').split('\n').filter((line) => /^\d{4}-\d{2}-\d{2}/.test(line))
  const cutoff = Date.now() - 7 * 24 * 3600 * 1000
  const query = emptyQueryStats()
  const missTokenCounts = new Map() // token -> count（聚合全部 7 天 0 召回行，不限 reservoir）
  // 仅纳入 op=query 行（排除 query-page-view，page-view 不是 retrieve 信号源）
  const isQueryOp = (line) => / \| query \| /.test(line)
  for (const line of lines) {
    if (!isQueryOp(line)) continue
    if (line.includes(' | query-page-view')) continue
    const ts = parseLogDate(line)
    if (!ts || ts.getTime() < cutoff) continue
    query.total_7d += 1
    if (line.includes(' | query-main')) query.main_count += 1
    else if (line.includes(' | query-deep')) query.deep_count += 1
    else if (line.includes(' | query-no-coverage')) {
      query.no_coverage_count += 1
      // 解析字段：拆 ` | ` → ts | op | query_id | query_text | tier | model | counts | change_type
      const parts = line.split(' | ')
      const queryText = parts[3] || ''
      const queryIdField = (parts[2] || '').replace(/^query_id:/, '')
      if (query.recent_no_coverage.length < 10) {
        query.recent_no_coverage.push({
          ts: line.slice(0, 16),
          query_text: queryText,
          query_id: queryIdField,
        })
      }
      // miss keyword 聚合：对全部 7 天 0 召回行 tokenize（不限 10 条），同 query 内 token 去重避免一次刷分
      const tokSet = new Set(tokenizeForKeywords(queryText))
      for (const tok of tokSet) {
        missTokenCounts.set(tok, (missTokenCounts.get(tok) || 0) + 1)
      }
    } else if (line.includes(' | query-gated')) query.gated_count += 1
  }
  query.top_miss_keywords = Array.from(missTokenCounts.entries())
    .map(([token, count]) => ({ token, count }))
    .sort((a, b) => b.count - a.count || a.token.localeCompare(b.token))
    .slice(0, 10)
  return {
    total: lines.length,
    page_views: lines.filter((line) => line.includes('query-page-view')).length,
    reviews: lines.filter((line) => line.includes(' | review | ')).length,
    ingests: lines.filter((line) => line.includes(' | ingest | ')).length,
    latest: lines.slice(0, 5),
    query,
  }
}

const REJECTION_REASONS = new Set([
  'evidence-insufficient',
  'conflicts-existing',
  'out-of-scope',
  'duplicate',
  'other',
])

const REVIEWER_ROLES = new Set(['admin', 'content-steward'])

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw) return resolve({})
      try { resolve(JSON.parse(raw)) } catch (e) { reject(e) }
    })
    req.on('error', reject)
  })
}

function sendJson(res, code, body) {
  res.statusCode = code
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(body))
}

function resolveRequestTenant(repoRoot, url) {
  const u = new URL(url, 'http://localhost')
  const requested = u.searchParams.get('tenant')
  if (!requested || requested === tenantId(repoRoot)) return null
  return createTenantContext(repoRoot, requested)
}

function yearMonthFromFilename(filename) {
  const m = filename.match(/^(\d{4})-(\d{2})-\d{2}/)
  if (m) return `${m[1]}-${m[2]}`
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
}

function nowStamp() {
  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 在 tenant 的 wiki/log.md 顶部数据行区插入一条（追加到第一条日期行之前，header 不动） */
function prependLogLine(repoRoot, line) {
  const logPath = tenantWikiLogAbs(repoRoot)
  const raw = fs.readFileSync(logPath, 'utf8')
  const lines = raw.split('\n')
  let insertAt = lines.length
  for (let i = 0; i < lines.length; i++) {
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} \|/.test(lines[i])) {
      insertAt = i
      break
    }
  }
  lines.splice(insertAt, 0, line)
  fs.writeFileSync(logPath, lines.join('\n'))
}

/**
 * v2.36 / task #73 minimum：retrieve 命中 wiki 页时累积 +1 retrieval_count。
 * dedup 走 module-level Map（in-memory，进程重启清零，POC 单进程接受）；
 * key 为 page_path，30s 内同 page 任何 retrieve 命中只算一次（防管理员手动测多 query 反复刷分）。
 * lazy upsert：缺字段视为 0，写入即补 0+1，老页不强制 backfill。
 * fail-soft：写失败仅 console.warn，绝不阻塞 retrieve（与 buildRetrieveLogLine 同款风格）。
 */
const retrievalDedupMap = new Map()
const RETRIEVAL_DEDUP_WINDOW_MS = 30 * 1000

function incrementRetrievalCount(repoRoot, pagePath) {
  // log.md 不计 retrieval_count（审计文件，不是知识页；retrieve 偶尔会 token 命中它）
  if (pagePath === 'wiki/log.md') return { incremented: false, skipped: 'log.md' }
  const now = Date.now()
  const last = retrievalDedupMap.get(pagePath) || 0
  if (now - last < RETRIEVAL_DEDUP_WINDOW_MS) return { incremented: false, dedup: true }
  retrievalDedupMap.set(pagePath, now)

  const abs = safeWikiFile(repoRoot, pagePath)
  if (!abs) return { incremented: false, error: 'not found' }
  const raw = fs.readFileSync(abs, 'utf8')
  const parsed = matter(raw)
  const data = parsed.data || {}
  const prev = Number(data.retrieval_count)
  const base = Number.isFinite(prev) ? prev : 0
  data.retrieval_count = base + 1
  fs.writeFileSync(abs, matter.stringify(parsed.content || '', data))
  return { incremented: true, retrieval_count: data.retrieval_count }
}

/**
 * 构造 query.md §6 v1.2.3 格式的 query 行（9 字段，` | ` 分隔）。
 * retrieve API 无 LLM 调用，固定 tier:light / model:none（v2.23 deterministic 脚本 bucket）；
 * 无用户身份，proposer_id 中段固定 anon-（user-level 留 ADR-027 / task #75）。
 */
function buildRetrieveLogLine({ query, modeUsed, recalled, used, citationsAttempted, citationsInvalid }) {
  const ts = nowStamp()
  const unixSec = Math.floor(Date.now() / 1000)
  const sha = createHash('sha256').update(`${unixSec}-${query}`).digest('hex').slice(0, 6)
  const queryId = `${unixSec}-anon-${sha}`
  // 全角 ｜ 替换 ASCII | 防字段冲突；NFKC 归一化 emoji / 0 宽字符；超 200 字截断
  let safeQuery = String(query || '').normalize('NFKC').replace(/\|/g, '｜').replace(/\r?\n/g, ' ').trim()
  if (safeQuery.length > 200) safeQuery = safeQuery.slice(0, 200) + '…'
  const filtered = Math.max(0, recalled - used)
  let changeType
  if (used === 0) changeType = 'query-no-coverage'
  else if (modeUsed === 'deep') changeType = 'query-deep'
  else changeType = 'query-main'
  return `${ts} | query | query_id:${queryId} | ${safeQuery} | tier:light | model:none | recalled:${recalled} used:${used} filtered:${filtered} citations_attempted:${citationsAttempted} citations_invalid:${citationsInvalid} | ${changeType}`
}

/** 审批写入：共用 approve/reject 流程，差异仅在 status + reason + note + 目标目录 */
function processReview(repoRoot, body, action) {
  const { path: relPath, mtime_ms, reviewer_role, reviewer_id, reason, note } = body || {}
  if (!relPath) return { code: 400, body: { error: 'missing path' } }
  if (!REVIEWER_ROLES.has(reviewer_role)) return { code: 403, body: { error: 'role not allowed' } }
  if (!reviewer_id || typeof reviewer_id !== 'string') return { code: 400, body: { error: 'missing reviewer_id' } }
  if (action === 'reject') {
    if (!REJECTION_REASONS.has(reason)) return { code: 400, body: { error: 'invalid rejection reason' } }
  }
  const abs = safeProposalFile(repoRoot, relPath)
  if (!abs) return { code: 404, body: { error: 'proposal not found' } }
  if (abs.includes(`${path.sep}archived${path.sep}`) || abs.includes(`${path.sep}rejected${path.sep}`)) {
    return { code: 409, body: { error: 'proposal already archived' } }
  }
  const currentMtime = fs.statSync(abs).mtimeMs
  if (typeof mtime_ms !== 'number' || Math.abs(currentMtime - mtime_ms) > 1) {
    return { code: 409, body: { error: 'stale mtime, refresh and retry', current_mtime_ms: currentMtime } }
  }
  const raw = fs.readFileSync(abs, 'utf8')
  const parsed = matter(raw)
  const data = parsed.data || {}
  if (data.status !== 'pending') {
    return { code: 409, body: { error: `proposal status is ${data.status}, not pending` } }
  }

  const filename = path.basename(abs)
  const tenantProposalsRoot = path.join(tenantAbs(repoRoot), 'raw', 'inbox', 'proposals')
  let targetAbs
  if (action === 'approve') {
    data.status = 'approved'
    const ym = yearMonthFromFilename(filename)
    const destDir = path.join(tenantProposalsRoot, 'archived', ym)
    fs.mkdirSync(destDir, { recursive: true })
    targetAbs = path.join(destDir, filename)
  } else {
    data.status = 'rejected'
    data.rejected_reason = reason
    if (note) data.rejected_note = note
    const destDir = path.join(tenantProposalsRoot, 'rejected')
    fs.mkdirSync(destDir, { recursive: true })
    targetAbs = path.join(destDir, filename)
  }
  if (fs.existsSync(targetAbs)) {
    return { code: 409, body: { error: 'target path already exists', target: targetAbs } }
  }

  const newContent = matter.stringify(parsed.content || '', data)
  fs.writeFileSync(abs, newContent)
  fs.renameSync(abs, targetAbs)

  const targetRel = physicalToLogical(repoRoot, targetAbs)
  const srcRel = physicalToLogical(repoRoot, abs)
  const reasonField = action === 'reject' ? reason : '—'
  const noteField = note ? note.replace(/\|/g, '¦').replace(/\n/g, ' ') : '—'
  const logLine = `${nowStamp()} | review | ${srcRel} | action:${action} | reviewer:${reviewer_role}:${reviewer_id} | reason:${reasonField} | note:${noteField} | archived:${targetRel}`
  prependLogLine(repoRoot, logLine)

  return { code: 200, body: { ok: true, archived_path: targetRel } }
}

function proposerPrefix(proposerId) {
  if (!proposerId || proposerId === 'anonymous') return 'anon--'
  const s = String(proposerId)
  return s.length >= 6 ? s.slice(0, 6) : s.padEnd(6, '-')
}

/**
 * v2.38：把 #/health 看板里的 0 召回 query 或 miss keyword 一键转成 new-ingest pending proposal。
 * 反馈环闭合：管理员看到 wiki 缺什么 → 一点击 → 进入 review queue → 走正常审批入库。
 *
 * - role gate：仅 admin / content-steward 可创建（与 review/approve 同权）
 * - dedup：扫所有 pending proposals 的 related_query_log，命中即 409，避免重复转
 * - 写入：tenant/<id>/raw/inbox/proposals/{YYYY-MM-DD}-new-from-miss-{slug}.md
 * - 模板：v0.3 README new-ingest 4 H2 结构（主张 / 证据 / 建议入库形态 / 提案人备注）
 *   字段值多为 TBD 占位，等审核人正式入库前补全（minimum：不调 LLM 自动生成内容）
 * - log 审计：复用 review op 行 + action:from-miss-query 区分
 */
function processFromMissQuery(repoRoot, body) {
  const { source_type, query_id, query_text, token, reviewer_role, reviewer_id } = body || {}
  if (!REVIEWER_ROLES.has(reviewer_role)) return { code: 403, body: { error: 'role not allowed' } }
  if (!reviewer_id || typeof reviewer_id !== 'string') return { code: 400, body: { error: 'missing reviewer_id' } }
  if (source_type !== 'no-coverage' && source_type !== 'miss-keyword') {
    return { code: 400, body: { error: 'source_type must be no-coverage or miss-keyword' } }
  }

  let displayText
  let relatedQueryLog
  if (source_type === 'no-coverage') {
    if (!query_text || typeof query_text !== 'string' || !query_text.trim()) {
      return { code: 400, body: { error: 'missing query_text for no-coverage' } }
    }
    displayText = query_text.trim().normalize('NFKC')
    if (displayText.length > 200) displayText = displayText.slice(0, 200)
    relatedQueryLog = (query_id && typeof query_id === 'string' && query_id.trim())
      ? query_id.trim()
      : `query:${displayText.slice(0, 40)}`
  } else {
    if (!token || typeof token !== 'string' || !token.trim()) {
      return { code: 400, body: { error: 'missing token for miss-keyword' } }
    }
    displayText = token.trim().normalize('NFKC').slice(0, 60)
    relatedQueryLog = `keyword:${displayText}`
  }

  // dedup：扫 base + tenant proposals 全部 pending，命中 related_query_log 即拒
  const baseProposalsRoot = path.join(repoRoot, 'raw', 'inbox', 'proposals')
  const tenantProposalsRoot = path.join(tenantAbs(repoRoot), 'raw', 'inbox', 'proposals')
  const collected = new Map()
  for (const root of [baseProposalsRoot, tenantProposalsRoot]) {
    if (!fs.existsSync(root)) continue
    for (const ent of walkMarkdownFiles(root, '')) {
      if (ent === 'README.md') continue
      if (ent.startsWith('archived/') || ent.startsWith('rejected/')) continue
      if (!collected.has(ent)) collected.set(ent, path.join(root, ent))
    }
  }
  for (const abs of collected.values()) {
    try {
      const fm = matter(fs.readFileSync(abs, 'utf8')).data || {}
      if ((fm.status || 'pending') === 'pending' && fm.related_query_log === relatedQueryLog) {
        return {
          code: 409,
          body: {
            error: 'duplicate pending proposal',
            existing: physicalToLogical(repoRoot, abs),
          },
        }
      }
    } catch { /* skip parse errors */ }
  }

  const today = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const ymd = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`
  const slug = displayText
    .replace(/[\\\/:\*\?"<>|]+/g, '')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24) || 'untitled'
  let filename = `${ymd}-new-from-miss-${slug}.md`
  fs.mkdirSync(tenantProposalsRoot, { recursive: true })
  let counter = 2
  while (fs.existsSync(path.join(tenantProposalsRoot, filename)) && counter <= 50) {
    filename = `${ymd}-new-from-miss-${slug}-${counter}.md`
    counter++
  }
  if (counter > 50) return { code: 409, body: { error: 'cannot uniquify filename' } }

  const submittedAt = `${ymd}T${pad(today.getHours())}:${pad(today.getMinutes())}`
  const targetAbs = path.join(tenantProposalsRoot, filename)
  const fm = {
    proposal_kind: 'new-ingest',
    proposer_id: reviewer_id,
    proposer_role: reviewer_role,
    owner_scope: 'all',
    submitted_at: submittedAt,
    related_query_log: relatedQueryLog,
    status: 'pending',
  }

  const sourceSummary = source_type === 'no-coverage'
    ? `用户查询「${displayText}」命中 0 段 wiki 内容（来自 #/health 0 召回面板）`
    : `「${displayText}」是近 7 天 0 召回查询切词聚合后的高频词（来自 #/health miss keyword 面板）`
  const evidenceLine = source_type === 'no-coverage'
    ? `wiki/log.md 的 query-no-coverage 行（query_id: ${relatedQueryLog}）`
    : `近 7 天 0 召回查询切词聚合，token = ${displayText}`

  const bodyMd = `# 新知识提案：补「${displayText}」相关内容

## 1. 主张

${sourceSummary}。建议补充对应主题的 wiki 页，让下次相同/相近查询能命中。

## 2. 证据

- 来源：${evidenceLine}
- TBD：审核人正式入库前请补可核查证据（raw 文件路径、外部链接、相关现有 wiki 页等）

## 3. 建议入库形态

- category: TBD
- candidate_type: TBD
- suggested_page: TBD
- related_pages:
  - TBD

## 4. 提案人备注

由 #/health 看板「→ 待补」按钮自动生成（${reviewer_role}:${reviewer_id} 于 ${submittedAt} 触发）。本提案 fields 多为 TBD 占位，审核人正式入库前请：(a) 评估主张是否反映真实需求；(b) 补充证据；(c) 填实「建议入库形态」各字段；(d) 若判定为非真实需求或重复，可走正常 reject 流程。
`

  fs.writeFileSync(targetAbs, matter.stringify(bodyMd, fm))

  const logRel = physicalToLogical(repoRoot, targetAbs)
  const safeNote = `source=${source_type};related=${relatedQueryLog}`.replace(/\|/g, '¦').replace(/\n/g, ' ')
  const logLine = `${nowStamp()} | review | ${logRel} | action:from-miss-query | reviewer:${reviewer_role}:${reviewer_id} | reason:— | note:${safeNote} | created:pending`
  prependLogLine(repoRoot, logLine)

  return {
    code: 200,
    body: {
      ok: true,
      path: logRel,
      filename,
      related_query_log: relatedQueryLog,
    },
  }
}

// ===== v2.39 proposal 审核时一键生成草稿（task #100/C1.1 + C1.2）=====
// 关键约束（维护者 2026-05-01 强决策）：所有入库文档必须经 raw inbox。
// LLM 草稿不直接进 wiki/，先落 raw/inbox/{date}-from-proposal-{slug}.md，
// 标 capture_mode: proposal-draft + source_proposal: <path>，再走正常 ingest。
const PROPOSAL_DRAFT_TEMPLATES = new Set(['product-spec', 'market-digest', 'meeting-notes', 'product', 'competitor'])
const PROPOSAL_DRAFT_MAX_TOKENS = 4000

function stripLlmThinkBlocks(text) {
  return String(text || '').replace(/<think>[\s\S]*?<\/think>\s*/gi, '')
}

/** body 关键词推断 page-template；不调 LLM 省一次调用。 */
function inferProposalDraftTemplate(bodyText) {
  if (typeof bodyText !== 'string' || !bodyText.trim()) return 'product-spec'
  if (/报告|年报|营收|股价|财报|digest|市场分析|行情/i.test(bodyText)) return 'market-digest'
  if (/会议|纪要|参会|讨论|达成共识|交流|对齐/.test(bodyText)) return 'meeting-notes'
  return 'product-spec'
}

/** raw 关键词命中专用切词：基础 token，长度 ≥ 2，过滤纯数字。 */
function tokenizeForRawMatch(text) {
  if (typeof text !== 'string') return []
  const base = text.toLowerCase().split(/[\s,，。.！!？?；;：:、""''""''\(\)（）\[\]【】《》〈〉｜|\/\-_]+/u).map((s) => s.trim()).filter(Boolean)
  const out = []
  for (const tok of base) {
    if (tok.length < 2) continue
    if (/^\d+$/.test(tok)) continue
    out.push(tok)
  }
  return out
}

function rawMatchTopK(rawDocs, queryText, k) {
  const tokens = tokenizeForRawMatch(queryText)
  if (tokens.length === 0) return []
  const scored = []
  for (const doc of rawDocs) {
    const hay = `${doc.title || ''} ${doc.excerpt || ''}`.toLowerCase()
    let hits = 0
    for (const tok of tokens) if (hay.includes(tok)) hits += 1
    if (hits > 0) scored.push({ doc, hits })
  }
  scored.sort((a, b) => b.hits - a.hits)
  return scored.slice(0, k).map((s) => ({ path: s.doc.path, title: s.doc.title, excerpt: s.doc.excerpt, hits: s.hits }))
}

/** 从 proposal frontmatter / body 推一个 query 给 wiki retrieve + raw match 用。 */
function deriveQueryFromProposal(fm, body) {
  if (typeof fm.related_query_log === 'string') {
    const v = fm.related_query_log.trim()
    if (v.startsWith('keyword:')) return v.slice('keyword:'.length).trim()
  }
  // 抽 "## 1. 主张" 段（v0.3 模板）
  const m = String(body || '').match(/##\s*1\.\s*主张[^\n]*\n+([\s\S]+?)(?=\n##\s|\n*$)/u)
  if (m) {
    const claim = m[1].replace(/[#*>`-]+/g, ' ').replace(/\s+/g, ' ').trim()
    if (claim) return claim.slice(0, 80)
  }
  return String(body || '').slice(0, 80)
}

/**
 * POST /__api/proposals/draft
 * body: { proposal_path, template?, reviewer_role, reviewer_id }
 * → { draft_md, template, used_wiki_citations, used_raw_matches, model, finish_reason, draft_path, query_text_used }
 */
async function processProposalDraft(repoRoot, body) {
  const { proposal_path, template, reviewer_role, reviewer_id } = body || {}
  if (!REVIEWER_ROLES.has(reviewer_role)) {
    return { code: 403, body: { error: 'role not allowed', allowed: Array.from(REVIEWER_ROLES) } }
  }
  if (typeof reviewer_id !== 'string' || !reviewer_id.trim()) {
    return { code: 400, body: { error: 'missing reviewer_id' } }
  }
  if (typeof proposal_path !== 'string' || !proposal_path) {
    return { code: 400, body: { error: 'missing proposal_path' } }
  }
  const proposalAbs = safeProposalFile(repoRoot, proposal_path)
  if (!proposalAbs) {
    return { code: 404, body: { error: 'proposal not found', path: proposal_path } }
  }

  const raw = fs.readFileSync(proposalAbs, 'utf8')
  const parsed = matter(raw)
  const fm = parsed.data || {}
  const proposalBody = (parsed.content || '').trim()

  let templateName = (typeof template === 'string' && template.trim()) ? template.trim() : null
  if (templateName && !PROPOSAL_DRAFT_TEMPLATES.has(templateName)) {
    return { code: 400, body: { error: 'template not allowed', allowed: Array.from(PROPOSAL_DRAFT_TEMPLATES) } }
  }
  if (!templateName) templateName = inferProposalDraftTemplate(proposalBody)

  const queryText = deriveQueryFromProposal(fm, proposalBody)

  let wikiCitations = []
  try {
    const ret = processWikiRetrieve(repoRoot, { query: queryText, limit: 3 })
    if (ret.code === 200 && Array.isArray(ret.body.citations)) wikiCitations = ret.body.citations.slice(0, 3)
  } catch (e) {
    console.warn(`[proposal-draft] wiki retrieve failed: ${e.message}`)
  }

  const rawDocs = readRawDocs(repoRoot)
  const rawMatches = rawMatchTopK(rawDocs, queryText, 3)

  const tmplAbs = path.join(repoRoot, 'schema', 'page-templates', `${templateName}.md`)
  let templateText = ''
  try { templateText = fs.readFileSync(tmplAbs, 'utf8') } catch (e) {
    return { code: 500, body: { error: 'page-template read failed', detail: e.message, template: templateName } }
  }

  const apiKey = process.env.DEEPSEEK_API_KEY
  if (!apiKey) {
    return { code: 503, body: { error: 'DEEPSEEK_API_KEY missing', hint: '请在环境变量里设置 DEEPSEEK_API_KEY 后重启 dev server' } }
  }
  const baseUrl = (process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').replace(/\/$/, '')
  const model = process.env.DEEPSEEK_MODEL_HEAVY || 'deepseek-v4-pro'

  const SYSTEM_PROMPT = [
    '你是企业 wiki 编辑助手。基于"提案人主张 + 证据"、"现有 wiki 召回"、"原始 raw 命中"三类素材，按给定 page-template 的章节顺序输出一份 markdown 草稿。',
    '硬约束：',
    '1. 必须严格按 page-template 的 H2 章节顺序输出，章节内容缺则在该章节下注明"（待补）"。',
    '2. 凡是来自 wiki citations 的事实，必须在引用块内注明 `> 来源：wiki/<page_path>`。',
    '3. 凡是来自 raw 命中的事实，必须在引用块内注明 `> 来源：raw/<path>`。',
    '4. 凡是来自提案人主张但无外部佐证的事实，必须在引用块内注明 `> 来源：提案人主张（待复核）`。',
    '5. 不要输出 ```围栏```，不要输出 <think> 段；直接输出 markdown 正文（含 H1/H2/H3 + 引用块）。',
  ].join('\n')

  const lines = []
  lines.push('## 1. 提案人主张 + 证据（来自原 proposal）')
  lines.push('')
  lines.push(proposalBody.slice(0, 4000))
  lines.push('')
  lines.push('## 2. 现有 wiki 召回（top-3）')
  lines.push('')
  if (wikiCitations.length === 0) lines.push('（0 命中）')
  else {
    for (const c of wikiCitations) {
      lines.push(`### ${c.title || c.page_path}`)
      lines.push(`- path: ${c.page_path}`)
      if (c.section_heading) lines.push(`- section: ${c.section_heading}`)
      const ex = c.section_excerpt || c.excerpt || ''
      lines.push(`- excerpt: ${ex.slice(0, 1500)}`)
      lines.push('')
    }
  }
  lines.push('## 3. raw 关键词命中（top-3）')
  lines.push('')
  if (rawMatches.length === 0) lines.push('（0 命中）')
  else {
    for (const r of rawMatches) {
      lines.push(`### ${r.title || r.path}`)
      lines.push(`- path: ${r.path}`)
      lines.push(`- excerpt: ${(r.excerpt || '').slice(0, 360)}`)
      lines.push('')
    }
  }
  lines.push('## 4. page-template 骨架（**严格按此章节顺序输出**）')
  lines.push('')
  lines.push(templateText)
  const userPrompt = lines.join('\n')

  let httpStatus = 0
  let rawTextResp = ''
  let llmJson = null
  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: userPrompt },
        ],
        temperature: 0.3,
        max_tokens: PROPOSAL_DRAFT_MAX_TOKENS,
      }),
    })
    httpStatus = res.status
    rawTextResp = await res.text()
    try { llmJson = JSON.parse(rawTextResp) } catch { /* keep null */ }
  } catch (e) {
    return { code: 502, body: { error: 'LLM call failed', detail: e.message, hint: '请检查 DEEPSEEK_API_KEY 与网络' } }
  }
  if (!httpStatus || httpStatus >= 400 || !llmJson) {
    return {
      code: 502,
      body: {
        error: 'LLM HTTP error',
        http_status: httpStatus,
        detail: (rawTextResp || '').slice(0, 1000),
        hint: '请检查 DEEPSEEK_API_KEY 与网络',
      },
    }
  }
  const choice = llmJson.choices && llmJson.choices[0]
  if (!choice) {
    return { code: 502, body: { error: 'LLM empty response', detail: JSON.stringify(llmJson).slice(0, 500) } }
  }
  const finishReason = choice.finish_reason || 'stop'
  let draftMd = (choice.message && choice.message.content) || ''
  draftMd = stripLlmThinkBlocks(draftMd).trim()
  if (!draftMd) {
    return { code: 502, body: { error: 'LLM produced empty draft', finish_reason: finishReason } }
  }
  if (finishReason === 'length') {
    draftMd += '\n\n> ⚠️ 草稿因 token 上限被截断，请人工补全。'
  }

  // 留档 dist/ingest-drafts/{slug}-{date}/
  const proposalSlug = path.basename(proposal_path).replace(/\.md$/, '')
  const ymd = new Date().toISOString().slice(0, 10)
  const draftDirRel = path.posix.join('dist', 'ingest-drafts', `${proposalSlug}-${ymd}`)
  const draftDirAbs = path.join(repoRoot, 'dist', 'ingest-drafts', `${proposalSlug}-${ymd}`)
  let draftPathRel = null
  try {
    fs.mkdirSync(draftDirAbs, { recursive: true })
    fs.writeFileSync(path.join(draftDirAbs, 'draft.md'), draftMd, 'utf8')
    fs.writeFileSync(path.join(draftDirAbs, 'meta.json'), JSON.stringify({
      generated_at: new Date().toISOString(),
      proposal_path,
      template: templateName,
      model,
      finish_reason: finishReason,
      usage: llmJson.usage || null,
      query_text_used: queryText,
      used_wiki_citations: wikiCitations.map((c) => ({ path: c.page_path, title: c.title, section_heading: c.section_heading || null })),
      used_raw_matches: rawMatches.map((r) => ({ path: r.path, title: r.title, hits: r.hits })),
      reviewer_role,
      reviewer_id,
    }, null, 2))
    draftPathRel = path.posix.join(draftDirRel, 'draft.md')
  } catch (e) {
    console.warn(`[proposal-draft] artifact save failed: ${e.message}`)
  }

  return {
    code: 200,
    body: {
      draft_md: draftMd,
      template: templateName,
      used_wiki_citations: wikiCitations.map((c) => ({ path: c.page_path, title: c.title, section_heading: c.section_heading || null })),
      used_raw_matches: rawMatches.map((r) => ({ path: r.path, title: r.title, hits: r.hits })),
      model,
      finish_reason: finishReason,
      draft_path: draftPathRel,
      query_text_used: queryText,
    },
  }
}

/** 把 markdown 标题里的非法文件名字符清掉（保留中文 / 数字 / 字母 / dash / underscore） */
function safeFilenameSlug(text, maxLen = 40) {
  if (typeof text !== 'string') return ''
  let s = text.trim()
    .replace(/[\\\/:\*\?"<>|]+/g, '')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (s.length > maxLen) s = s.slice(0, maxLen)
  return s
}

/**
 * POST /__api/proposals/draft-to-raw
 * body: { proposal_path, draft_md, template, reviewer_role, reviewer_id }
 * → { ok, raw_path, next_hint }
 */
function processProposalDraftToRaw(repoRoot, body) {
  const { proposal_path, draft_md, template, reviewer_role, reviewer_id } = body || {}
  if (!REVIEWER_ROLES.has(reviewer_role)) {
    return { code: 403, body: { error: 'role not allowed', allowed: Array.from(REVIEWER_ROLES) } }
  }
  if (typeof reviewer_id !== 'string' || !reviewer_id.trim()) {
    return { code: 400, body: { error: 'missing reviewer_id' } }
  }
  if (typeof proposal_path !== 'string' || !proposal_path) {
    return { code: 400, body: { error: 'missing proposal_path' } }
  }
  const proposalAbs = safeProposalFile(repoRoot, proposal_path)
  if (!proposalAbs) {
    return { code: 404, body: { error: 'proposal not found', path: proposal_path } }
  }
  if (typeof draft_md !== 'string' || !draft_md.trim()) {
    return { code: 400, body: { error: 'missing or empty draft_md' } }
  }
  const h1Match = draft_md.match(/^#\s+(.+?)\s*$/m)
  if (!h1Match) {
    return { code: 400, body: { error: 'draft_md must contain at least one H1 (# Title) for slug derivation' } }
  }
  const tplName = (typeof template === 'string' && PROPOSAL_DRAFT_TEMPLATES.has(template.trim())) ? template.trim() : null
  if (!tplName) {
    return { code: 400, body: { error: 'invalid or missing template', allowed: Array.from(PROPOSAL_DRAFT_TEMPLATES) } }
  }

  const today = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const ymd = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`
  const slug = safeFilenameSlug(h1Match[1], 40) || 'untitled'
  let filename = `${ymd}-from-proposal-${slug}.md`
  const inboxRoot = path.join(tenantAbs(repoRoot), 'raw', 'inbox')
  fs.mkdirSync(inboxRoot, { recursive: true })
  let counter = 2
  while (fs.existsSync(path.join(inboxRoot, filename)) && counter <= 50) {
    filename = `${ymd}-from-proposal-${slug}-${counter}.md`
    counter++
  }
  if (counter > 50) return { code: 409, body: { error: 'cannot uniquify filename' } }

  const safe = safeRawInboxFile(repoRoot, filename)
  if (!safe) return { code: 400, body: { error: 'invalid filename', filename } }

  const capturedAt = `${ymd} ${pad(today.getHours())}:${pad(today.getMinutes())}:${pad(today.getSeconds())}`
  const fm = {
    title: h1Match[1].trim(),
    source_url: '',
    captured_at: capturedAt,
    publisher: 'draft',
    clipper: 'proposal-draft',
    capture_mode: 'proposal-draft',
    source_proposal: proposal_path,
    suggested_template: tplName,
  }
  fs.writeFileSync(safe.abs, matter.stringify(draft_md, fm))

  const logRel = physicalToLogical(repoRoot, safe.abs)
  const logLine = `${nowStamp()} | proposal-draft → raw | ${proposal_path} → ${logRel} | tier:none | model:none | by:${reviewer_role}:${reviewer_id} | suggested_template:${tplName}`
  prependLogLine(repoRoot, logLine)

  return {
    code: 200,
    body: {
      ok: true,
      raw_path: logRel,
      filename,
      next_hint: '已写入 raw/inbox。下一步：到 #/inbox 触发 ingest。',
    },
  }
}

/**
 * M2.4.c / ADR-016：处理 wiki 页访问的 heat 回写。
 * - dedup 数据源：扫 wiki/log.md 最近 heat_dedup_window_days 天（ADR-016 §e）
 * - 无 mtime 锁（ADR-016 §d）；并发偏差率 >5% 时另起 ADR-017
 * - log.md 使用专属 change_type `query-page-view`，不与 LLM-driven 的 query-main 等混用
 */
function processPageView(repoRoot, body) {
  const { path: relPath } = body || {}
  if (!relPath) return { code: 400, body: { error: 'missing path' } }
  const abs = safeWikiFile(repoRoot, relPath)
  if (!abs) return { code: 404, body: { error: 'wiki page not found' } }

  const proposerId = (body && body.proposer_id) || 'anonymous'
  const prefix = proposerPrefix(proposerId)
  const windowDays = readHeatDedupWindow(repoRoot)
  const cutoffMs = Date.now() - windowDays * 86400 * 1000

  const todayIso = new Date().toISOString().slice(0, 10)
  const raw = fs.readFileSync(abs, 'utf8')
  const parsed = matter(raw)
  const data = parsed.data || {}
  const prevHeat = Number(data.heat)
  const heatBase = Number.isFinite(prevHeat) ? prevHeat : 0

  const dedupHit = scanHeatDedupHit(repoRoot, relPath, prefix, cutoffMs)
  let newHeat = heatBase
  if (!dedupHit) newHeat = heatBase + 1
  data.heat = newHeat
  data.last_accessed = todayIso

  const newContent = matter.stringify(parsed.content || '', data)
  fs.writeFileSync(abs, newContent)

  const pathHash = createHash('sha256').update(relPath).digest('hex').slice(0, 8)
  const incomingQid = typeof body.query_id === 'string' && body.query_id ? body.query_id : null
  const queryId = incomingQid || `${Math.floor(Date.now() / 1000)}-${prefix}-${pathHash}`

  const logLine = `${nowStamp()} | query | query_id:${queryId} | page-view:${relPath} | tier:light | model:frontend | recalled:0 used:1 filtered:0 citations_attempted:0 citations_invalid:0 | query-page-view`
  prependLogLine(repoRoot, logLine)

  return {
    code: 200,
    body: {
      ok: true,
      path: relPath,
      heat: newHeat,
      last_accessed: todayIso,
      incremented: !dedupHit,
      query_id: queryId,
      dedup_window_days: windowDays,
    },
  }
}

function safeRawInboxFile(repoRoot, filename) {
  if (typeof filename !== 'string' || !filename) return null
  if (filename.length > 200) return null
  if (filename !== path.basename(filename)) return null
  if (!filename.endsWith('.md')) return null
  if (filename.includes('..') || filename.startsWith('.')) return null
  if (/[\x00-\x1f]/.test(filename)) return null
  const inboxRoot = path.join(tenantAbs(repoRoot), 'raw', 'inbox')
  const abs = path.resolve(inboxRoot, filename)
  const rootNorm = inboxRoot + path.sep
  if (!abs.startsWith(rootNorm)) return null
  return { abs, inboxRoot }
}

/**
 * 浏览器采集器 push 入口：把 markdown 直接落到 tenant/<id>/raw/inbox/。
 * 不触发 ingest（按 §0.x 入口判定，正常 raw/* 仍由 agent / CLI 显式触发入库）。
 * 写入只新增不覆盖；存在同名文件返回 409，由 caller 改名重试或人工处理。
 */
function processRawClip(repoRoot, body) {
  const { filename, markdown } = body || {}
  if (typeof markdown !== 'string' || !markdown.trim()) {
    return { code: 400, body: { error: 'missing or empty markdown' } }
  }
  if (markdown.length > 5_000_000) {
    return { code: 413, body: { error: 'markdown too large (max 5MB)' } }
  }
  const safe = safeRawInboxFile(repoRoot, filename)
  if (!safe) return { code: 400, body: { error: 'invalid filename', filename } }
  fs.mkdirSync(safe.inboxRoot, { recursive: true })
  // 同名 uniquify：mirror chrome downloads conflictAction:'uniquify'，避免采同一页两次直接 409
  let finalAbs = safe.abs
  if (fs.existsSync(finalAbs)) {
    const ext = path.extname(safe.abs)
    const base = safe.abs.slice(0, -ext.length)
    let n = 2
    while (fs.existsSync(`${base}-${n}${ext}`)) {
      n++
      if (n > 50) return { code: 409, body: { error: 'too many duplicates', tried: n } }
    }
    finalAbs = `${base}-${n}${ext}`
  }
  const content = markdown.endsWith('\n') ? markdown : markdown + '\n'
  fs.writeFileSync(finalAbs, content, 'utf8')
  const logicalRel = physicalToLogical(repoRoot, finalAbs)
  return {
    code: 200,
    body: {
      ok: true,
      path: logicalRel,
      tenant_id: tenantId(repoRoot),
      bytes: Buffer.byteLength(content, 'utf8'),
    },
  }
}

/**
 * IM agent（蓝皮等）relay 入口：用户在群里说"入库到 wiki"，agent 把内容打包推过来。
 * 落到 tenant/<id>/raw/inbox/，frontmatter 标 publisher=agent / clipper=demo-bridge-agent，
 * 与浏览器采集器（clipper=llm-wiki-clipper）区分。审批走 #/inbox UI（M3 已接通）。
 * 注意：tenant_id 必须与 plugin 当前绑定的 tenant 一致；chat_id 不写入 frontmatter（IM 内部 ID 不应进 raw 资产）。
 */
function processRawFromAgent(repoRoot, body) {
  const { tenant_id, title, content, source_url, captured_at, agent_id } = body || {}
  if (typeof title !== 'string' || !title.trim()) {
    return { code: 400, body: { error: 'missing or empty title' } }
  }
  if (typeof content !== 'string' || !content.trim()) {
    return { code: 400, body: { error: 'missing or empty content' } }
  }
  if (content.length > 5_000_000) {
    return { code: 413, body: { error: 'content too large (max 5MB)' } }
  }
  const currentTenant = tenantId(repoRoot)
  const targetTenant = tenant_id ? String(tenant_id) : currentTenant
  const tenantCtx = targetTenant !== currentTenant ? createTenantContext(repoRoot, targetTenant) : null
  if (targetTenant !== currentTenant && !tenantCtx) {
    return { code: 400, body: { error: 'unknown tenant', got: targetTenant } }
  }
  const safeAgent = typeof agent_id === 'string' && agent_id.trim() ? agent_id.trim().slice(0, 60) : 'demo-bridge'
  const safeUrl = typeof source_url === 'string' ? source_url.trim().slice(0, 500) : ''
  const today = new Date().toISOString().slice(0, 10)
  const capturedAtStr = typeof captured_at === 'string' && captured_at.trim() ? captured_at.trim().slice(0, 30) : new Date().toISOString().slice(0, 19).replace('T', ' ')
  const slug = String(title)
    .trim()
    .toLowerCase()
    .replace(/[\s\\/:*?"<>|]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80) || 'untitled'
  const filename = `from-agent-${today}-${slug}.md`
  const inboxRoot = tenantCtx
    ? path.join(tenantCtx.rawDirAbs, 'inbox')
    : path.join(tenantAbs(repoRoot), 'raw', 'inbox')
  const safe = tenantCtx ? { inboxRoot, abs: path.resolve(inboxRoot, filename) } : safeRawInboxFile(repoRoot, filename)
  if (!safe) return { code: 400, body: { error: 'invalid generated filename', filename } }
  fs.mkdirSync(safe.inboxRoot, { recursive: true })
  // 同名 uniquify（同日同 slug 多次入库）
  let finalAbs = safe.abs
  if (fs.existsSync(finalAbs)) {
    const ext = path.extname(safe.abs)
    const base = safe.abs.slice(0, -ext.length)
    let n = 2
    while (fs.existsSync(`${base}-${n}${ext}`)) {
      n++
      if (n > 50) return { code: 409, body: { error: 'too many duplicates', tried: n } }
    }
    finalAbs = `${base}-${n}${ext}`
  }
  const fmLines = [
    '---',
    `title: ${JSON.stringify(title.trim().slice(0, 200))}`,
    `source_url: ${JSON.stringify(safeUrl)}`,
    `captured_at: ${JSON.stringify(capturedAtStr)}`,
    `published_at: ""`,
    `publisher: "agent"`,
    `clipper: "demo-bridge-agent"`,
    `capture_mode: "agent-relay"`,
    `agent_id: ${JSON.stringify(safeAgent)}`,
    '---',
    '',
  ].join('\n')
  const bodyText = content.endsWith('\n') ? content : content + '\n'
  fs.writeFileSync(finalAbs, fmLines + bodyText, 'utf8')
  const logicalRel = physicalToLogical(repoRoot, finalAbs)
  return {
    code: 200,
    body: {
      ok: true,
      path: logicalRel,
      tenant_id: targetTenant,
      filename: path.basename(finalAbs),
      review_url: '/#/inbox',
      bytes: Buffer.byteLength(fmLines + bodyText, 'utf8'),
    },
  }
}

/**
 * 列 tenant/<id>/raw/inbox/ 下的顶层 markdown（不递归 proposals/ 子目录）。
 * 标记 ingested：扫所有 wiki 页 frontmatter source_raw 数组，命中即入库过。
 */
function readInboxDocs(repoRoot) {
  const inboxRoot = path.join(tenantAbs(repoRoot), 'raw', 'inbox')
  if (!fs.existsSync(inboxRoot)) return []
  const ingestedSet = collectIngestedSourceRaw(repoRoot)
  const out = []
  for (const ent of fs.readdirSync(inboxRoot, { withFileTypes: true })) {
    if (!ent.isFile()) continue
    if (!ent.name.endsWith('.md')) continue
    if (ent.name.startsWith('.')) continue
    const abs = path.join(inboxRoot, ent.name)
    let fm = {}
    let body = ''
    try {
      const raw = fs.readFileSync(abs, 'utf8')
      const parsed = matter(raw)
      fm = parsed.data || {}
      body = (parsed.content || '').trim()
    } catch {
      /* skip body */
    }
    const stat = fs.statSync(abs)
    const logicalRel = `raw/inbox/${ent.name}`
    out.push({
      path: logicalRel,
      filename: ent.name,
      title: (fm.title && String(fm.title)) || ent.name.replace(/\.md$/, ''),
      source_url: fm.source_url ?? null,
      captured_at: fm.captured_at ?? null,
      published_at: fm.published_at ?? null,
      publisher: fm.publisher ?? null,
      clipper: fm.clipper ?? null,
      capture_mode: fm.capture_mode ?? null,
      bytes: stat.size,
      mtime_ms: stat.mtimeMs,
      excerpt: body.slice(0, 240),
      has_image_inventory: /^##\s+Image inventory\b/m.test(body),
      ready: Boolean(fm.title),
      ingested: ingestedSet.has(logicalRel),
    })
  }
  out.sort((a, b) => b.mtime_ms - a.mtime_ms)
  return out
}

// ===== Retrieval helpers (ported from frontend/src/main.js for agent-side calls) =====

/**
 * 共用 page pool 构造：与 /__api/wiki/pages 同口径，返回同结构的 page 对象数组。
 * agent retrieve 走和浏览器 search 一样的字段权重，避免两套逻辑漂移。
 */
function buildPagePool(repoRoot, wikiRootOverride) {
  const wikiRoot = wikiRootOverride || tenantWikiDirAbs(repoRoot)
  const paramsPath = path.join(repoRoot, 'schema', 'runtime-params.md')
  let thresholds = { cold_migration_heat_threshold: 0, cold_migration_inactive_days: 90 }
  try { thresholds = parseRuntimeParamsCold(fs.readFileSync(paramsPath, 'utf8')) } catch { /* keep defaults */ }
  const manifestByPage = loadChunkManifestCached(repoRoot)
  const rels = walkMarkdownFiles(wikiRoot, '').map((r) => `wiki/${r}`).sort()
  const pages = []
  for (const relPosix of rels) {
    const abs = path.join(wikiRoot, relPosix.slice('wiki/'.length))
    let fm = {}
    let content = ''
    let excerpt = ''
    let headings = []
    let chunks = []
    try {
      const parsed = matter(fs.readFileSync(abs, 'utf8'))
      fm = parsed.data || {}
      content = parsed.content || ''
      excerpt = content.trim().slice(0, 240)
      headings = extractHeadings(content)
      // chunker 内部会剥 frontmatter（无害幂等），这里直接喂正文体现"已剥"语义
      const result = splitMarkdown(content)
      chunks = result.chunks || []
      // sanity check vs manifest（lint.md §2.i 输出契约 #1.f content_hash 漂移检测）
      const manifestRows = manifestByPage.get(relPosix) || []
      if (manifestRows.length > 0) {
        if (manifestRows.length !== chunks.length) {
          console.warn(`[chunk-manifest] ${relPosix}: manifest has ${manifestRows.length} chunks, re-split produced ${chunks.length}; rebuild needed`)
        } else {
          for (let i = 0; i < chunks.length; i += 1) {
            if (chunks[i].content_hash !== manifestRows[i].content_hash) {
              console.warn(`[chunk-manifest] ${relPosix}: chunk ${i} content_hash drift; rebuild needed`)
              break
            }
          }
        }
      }
    } catch (e) {
      // chunker 整页失败：不阻断 retrieve；page.chunks=[] 会回退到 heading-based 段落定位
      if (content) console.warn(`[chunker] ${relPosix} split failed: ${e.message} (page falls back to heading-based)`)
    }
    const coldStorage = relPosix.includes('/cold/')
    pages.push({
      path: relPosix,
      title: fm.title || relPosix.split('/').pop().replace(/\.md$/, ''),
      category: fm.category ?? null,
      type: fm.type ?? null,
      depth: fm.depth ?? null,
      heat: fm.heat ?? null,
      last_accessed: fm.last_accessed ?? null,
      published_at: fm.published_at ?? null,
      visibility: fm.visibility ?? null,
      tags: Array.isArray(fm.tags) ? fm.tags : [],
      related_titles: extractRelatedTitles(fm.related),
      cold_storage: coldStorage,
      cold_eligible: !coldStorage && isColdEligible(fm, thresholds),
      excerpt,
      headings,
      chunks, // P5+P13 段落级召回：每条 {anchor, title, level, body, tokens, content_hash}
      content, // retrieve 路径需要正文做 snippet
    })
  }
  return pages
}

/**
 * 字面匹配评分。
 * 页级：title +3 / tag +2 / heading +1 / excerpt +1（与浏览器 main.js 兼容；含 chunks 时 heading 桶让位给 chunk 桶避免重复计分）
 * 段级（chunks 非空）：每个 chunk 内 title 命中 +2 / body 命中 +1，附加到总分；
 *   选 score 最高的 chunk 作为 sectionAnchor / sectionHeading（lint.md §2.i SSOT）。
 * 无 chunks 兜底：保留 heading-based section pick（cold 归档或 chunker 失败的页）。
 */
function pageMatchesLiteral(p, tokens) {
  if (!tokens.length) return { hit: false, score: 0, reasons: [], sectionAnchor: null, sectionHeading: null, tagsHit: [] }
  const title = (p.title || '').toLowerCase()
  const excerpt = (p.excerpt || '').toLowerCase()
  const tagList = (p.tags || []).map((t) => t.toLowerCase())
  const headings = Array.isArray(p.headings) ? p.headings : []
  const chunks = Array.isArray(p.chunks) ? p.chunks : []
  const useChunks = chunks.length > 0
  let score = 0
  let hit = false
  let titleN = 0
  let tagN = 0
  const tagHit = new Set()
  let excerptN = 0
  let headingN = 0
  for (const t of tokens) {
    if (!t) continue
    if (title.includes(t)) { score += 3; hit = true; titleN += 1; continue }
    const matchedTag = tagList.find((tg) => tg.includes(t))
    if (matchedTag) { score += 2; hit = true; tagN += 1; tagHit.add(matchedTag); continue }
    if (!useChunks) {
      // 老路：headings/excerpt 桶
      const matchedHeading = headings.find((h) => h.text.toLowerCase().includes(t))
      if (matchedHeading) { score += 1; hit = true; headingN += 1; continue }
      if (excerpt.includes(t)) { score += 1; hit = true; excerptN += 1 }
    } else if (excerpt.includes(t)) {
      // useChunks 时 excerpt 仍计（首段往往是导语 = 第一个 chunk 命中的近邻信号；不计 heading 桶以避免 chunk.title 双计）
      score += 1; hit = true; excerptN += 1
    }
  }
  let sectionAnchor = null
  let sectionHeading = null
  let chunkHits = 0
  if (useChunks) {
    let bestChunkScore = 0
    for (const c of chunks) {
      const titleLower = (c.title || '').toLowerCase()
      const bodyLower = (c.body || '').toLowerCase()
      let chunkScore = 0
      for (const t of tokens) {
        if (!t) continue
        if (titleLower.includes(t)) chunkScore += 2
        else if (bodyLower.includes(t)) chunkScore += 1
      }
      if (chunkScore > 0) chunkHits += 1
      if (chunkScore > bestChunkScore) {
        bestChunkScore = chunkScore
        sectionAnchor = chunkAnchorToUrlAnchor(c.anchor)
        sectionHeading = c.title
      }
    }
    if (bestChunkScore > 0) { score += bestChunkScore; hit = true }
  } else {
    let bestSectionTokens = 0
    for (const h of headings) {
      const lower = h.text.toLowerCase()
      let n = 0
      for (const t of tokens) if (t && lower.includes(t)) n += 1
      if (n > bestSectionTokens) { bestSectionTokens = n; sectionAnchor = h.anchor; sectionHeading = h.text }
    }
  }
  const reasons = []
  if (titleN) reasons.push(`标题命中 ${titleN} 词`)
  if (tagN) reasons.push(`标签命中 ${tagN} 词`)
  if (headingN) reasons.push(`小标题命中 ${headingN} 词`)
  if (excerptN) reasons.push(`正文出现 ${excerptN} 词`)
  if (chunkHits > 0) reasons.push(`段落命中 ${chunkHits} 段`)
  return { hit, score, reasons, sectionAnchor, sectionHeading, tagsHit: Array.from(tagHit) }
}

/**
 * 路 A 字面 + 路 B 标签共现 + 路 C 反向引用（query.md §2 三路）
 * @param pool 候选页（已按 mode 在 caller 端做 visibility/cold/depth 过滤）
 * @param tokens query tokens
 * @param opts {recentWindowDays?: number} 近度加分窗口；命中给 +0.5
 *   排序键：score desc → depth asc → title asc（兑现 P2 浅页优先）
 */
function runRetrieval(pool, tokens, opts = {}) {
  const recentWindowDays = Number(opts.recentWindowDays) > 0 ? Number(opts.recentWindowDays) : 0
  const recentBoosted = new Set()
  const applyRecentBoost = (item) => {
    if (recentWindowDays === 0) return
    const la = item.page.last_accessed
    if (typeof la !== 'string') return
    const days = daysSince(la)
    if (days != null && days >= 0 && days <= recentWindowDays) {
      item.score = Math.round((item.score + 0.5) * 100) / 100
      item.reasons = [...item.reasons, `近 ${days} 天有人访问`]
      recentBoosted.add(item.page.path)
    }
  }
  const cmp = (a, b) => {
    if (b.score !== a.score) return b.score - a.score
    const da = Number.isFinite(Number(a.page.depth)) ? Number(a.page.depth) : 99
    const db = Number.isFinite(Number(b.page.depth)) ? Number(b.page.depth) : 99
    if (da !== db) return da - db
    return String(a.page.title || '').localeCompare(String(b.page.title || ''))
  }

  const literalScored = []
  for (const p of pool) {
    const r = pageMatchesLiteral(p, tokens)
    if (r.hit) literalScored.push({ page: p, score: r.score, reasons: r.reasons, path: 'A', sectionAnchor: r.sectionAnchor, sectionHeading: r.sectionHeading, tagsHit: r.tagsHit })
  }
  literalScored.forEach(applyRecentBoost)
  literalScored.sort(cmp)
  const literal = literalScored
  const literalPaths = new Set(literal.map((x) => x.page.path))
  const literalTitles = new Set(literal.map((x) => x.page.title))

  const sharedTags = new Set()
  for (const x of literal) for (const t of x.page.tags || []) sharedTags.add(t)
  const tagCoScored = []
  for (const p of pool) {
    if (literalPaths.has(p.path)) continue
    const overlap = (p.tags || []).filter((t) => sharedTags.has(t))
    if (overlap.length > 0) {
      const sample = overlap.slice(0, 3).join(' / ')
      const extra = overlap.length > 3 ? ` 等 ${overlap.length} 个` : ''
      tagCoScored.push({ page: p, score: overlap.length, reasons: [`共享标签 ${sample}${extra}`], path: 'B', tagsHit: overlap })
    }
  }
  tagCoScored.forEach(applyRecentBoost)
  tagCoScored.sort(cmp)
  const tagCo = tagCoScored
  const tagCoPaths = new Set(tagCo.map((x) => x.page.path))

  const backlinkScored = []
  for (const p of pool) {
    if (literalPaths.has(p.path) || tagCoPaths.has(p.path)) continue
    const hits = (p.related_titles || []).filter((t) => literalTitles.has(t))
    if (hits.length > 0) {
      const sample = hits.slice(0, 2).join('、')
      const extra = hits.length > 2 ? ` 等 ${hits.length} 页` : `（${hits.length} 页）`
      backlinkScored.push({ page: p, score: hits.length, reasons: [`正文引用了「${sample}」${extra}`], path: 'C' })
    }
  }
  backlinkScored.forEach(applyRecentBoost)
  backlinkScored.sort(cmp)
  return { literal, tagCo, backlink: backlinkScored, recentBoostedCount: recentBoosted.size }
}

/**
 * 优先从 page.chunks（lint.md §2.i SSOT 切分）取该 anchor 对应 chunk 的 body；
 * 无 chunks 命中时回退到 heading-based extractSectionBody。
 * sectionAnchor 是 URL 形态（已 chunkAnchorToUrlAnchor 转过），chunk.anchor 是 `#xxx`，比对前转一次。
 */
function extractSectionExcerpt(page, sectionAnchor) {
  if (!sectionAnchor) return ''
  const chunks = Array.isArray(page.chunks) ? page.chunks : []
  for (const c of chunks) {
    if (chunkAnchorToUrlAnchor(c.anchor) === sectionAnchor) {
      const body = c.body || ''
      return body.length > 1500 ? body.slice(0, 1500) + '…' : body
    }
  }
  return extractSectionBody(page.content, sectionAnchor, page.headings)
}

/** 从 content 里抠出指定 anchor 段的正文（heading 行到下个 same-or-higher level heading），上限 1500 字 */
function extractSectionBody(content, anchor, headings) {
  if (!content || !anchor || !Array.isArray(headings) || headings.length === 0) return ''
  const target = headings.find((h) => h.anchor === anchor)
  if (!target) return ''
  const targetLevel = target.level
  const lines = content.split('\n')
  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // 简化：第一处文本匹配（H2/H3 + heading 原文）。anchor 的 -N 后缀已在 extractHeadings 里 dedupe，这里若 anchor 等于 text 即首次出现
  const headerRe = new RegExp(`^#{${targetLevel}}\\s+${escapeRe(target.text)}\\s*$`)
  let start = -1
  for (let i = 0; i < lines.length; i += 1) {
    if (headerRe.test(lines[i])) { start = i; break }
  }
  if (start < 0) return ''
  let end = lines.length
  for (let i = start + 1; i < lines.length; i += 1) {
    const m = lines[i].match(/^(#{2,3})\s+/)
    if (m && m[1].length <= targetLevel) { end = i; break }
  }
  const body = lines.slice(start, end).join('\n').trim()
  return body.length > 1500 ? body.slice(0, 1500) + '…' : body
}

/** 围绕 query token 切 ±48 字 snippet（无命中返回前 160 字） */
function snippetAround(text, tokens) {
  if (!text) return ''
  const lower = text.toLowerCase()
  let bestIdx = -1
  let bestTok = ''
  for (const tok of tokens) {
    if (!tok) continue
    const i = lower.indexOf(tok)
    if (i >= 0 && (bestIdx < 0 || i < bestIdx)) { bestIdx = i; bestTok = tok }
  }
  if (bestIdx < 0) return text.slice(0, 160)
  const start = Math.max(0, bestIdx - 48)
  const end = Math.min(text.length, bestIdx + bestTok.length + 96)
  return (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '')
}

/** 简单 tokenize：与前端 main.js 同款（空格切 + lowercase + filter empty） */
function tokenizeQuery(q) {
  if (typeof q !== 'string') return []
  const base = q.toLowerCase().split(/\s+/).map((s) => s.trim()).filter(Boolean)
  // 中文长串切 2-gram/3-gram：用户输入"商业化方案怎么定价的"这类 4+ 字连续中文 token，
  // 不切分会无法 substring 命中 wiki 里的"商业化方案"段。
  const out = new Set(base)
  const cjkRe = /^[\u4e00-\u9fff]+$/
  for (const tok of base) {
    if (tok.length < 4 || !cjkRe.test(tok)) continue
    for (let n = 2; n <= 3; n += 1) {
      for (let i = 0; i + n <= tok.length; i += 1) {
        out.add(tok.slice(i, i + n))
      }
    }
  }
  return Array.from(out)
}

/**
 * GET /__api/wiki/index
 * 返回 tenant 目录速查：tags 列表（带 page_count + sample_title） + categories 列表 + 总页数。
 * 蓝皮 / 其他 IM agent 启动时拉一次，注入到 system prompt 让 LLM 判断"用户问题是否与库内话题重叠"。
 */
function processWikiIndex(repoRoot, tenantCtx) {
  const wikiRoot = tenantCtx ? tenantCtx.wikiDirAbs : null
  const pool = buildPagePool(repoRoot, wikiRoot)
  const tagMap = new Map() // name -> { count, sample_title (heat-sorted), heat_sum }
  const catMap = new Map()
  for (const p of pool) {
    if (p.cold_storage) continue
    if (p.visibility === 'confidential') continue
    const heat = Number(p.heat) || 0
    for (const t of p.tags || []) {
      const tag = String(t).trim()
      if (!tag) continue
      const prev = tagMap.get(tag) || { count: 0, sample_title: p.title, sample_heat: -1, heat_sum: 0 }
      prev.count += 1
      prev.heat_sum += heat
      if (heat > prev.sample_heat) { prev.sample_title = p.title; prev.sample_heat = heat }
      tagMap.set(tag, prev)
    }
    if (p.category) {
      const c = String(p.category).trim()
      if (c) catMap.set(c, (catMap.get(c) || 0) + 1)
    }
  }
  const tags = Array.from(tagMap.entries())
    .map(([name, v]) => ({ name, page_count: v.count, sample_title: v.sample_title }))
    .sort((a, b) => b.page_count - a.page_count || a.name.localeCompare(b.name))
  const categories = Array.from(catMap.entries())
    .map(([name, page_count]) => ({ name, page_count }))
    .sort((a, b) => b.page_count - a.page_count || a.name.localeCompare(b.name))
  const resolvedTenantId = tenantCtx ? tenantCtx.activeTenant : tenantId(repoRoot)
  const resolvedDomain = tenantCtx ? tenantCtx.businessDomain : tenantBusinessDomain(repoRoot)
  return {
    code: 200,
    body: {
      tenant_id: resolvedTenantId,
      business_domain: resolvedDomain,
      total_pages: pool.length,
      total_pages_excl_cold: pool.filter((p) => !p.cold_storage).length,
      tags,
      categories,
      updated_at: new Date().toISOString(),
    },
  }
}

/**
 * POST /__api/wiki/retrieve
 * body: { query: string, tags?: string[], chat_id?: string, limit?: number, mode?: 'main'|'deep' }
 * - mode='main' (default): 兑现 P13 主搜，过滤 depth ≤ main_search_depth_ceiling（默认 2）；
 *   命中总数 < main_search_min_results（默认 3）时自动 fallback 到 deep，transparent_panel 标记
 * - mode='deep': 不过滤 depth（仍排除 confidential / cold_storage），用于 P13 深搜或调用方显式查报告/纪要
 * - 排序：score desc → depth asc → title（兑现 P2 浅页优先）
 * - recent boost: last_accessed 在 main_search_recent_window_days 内 +0.5 score
 * - tags hint 加权：路 A/B 命中页若 tag 与 hint 重叠，score *= 1.5
 *
 * v0 不做：visibility 过滤（默认 team 视角，confidential 不召回）；retrieval_count 回写（task #75）；rerank LLM。
 */
function processWikiRetrieve(repoRoot, body, tenantCtx) {
  const { query, tags: tagHint, chat_id, limit, mode: rawMode } = body || {}
  if (typeof query !== 'string' || !query.trim()) {
    return { code: 400, body: { error: 'missing or empty query' } }
  }
  if (query.length > 2000) {
    return { code: 413, body: { error: 'query too long (max 2000 chars)' } }
  }
  const tokens = tokenizeQuery(query)
  if (tokens.length === 0) {
    return { code: 400, body: { error: 'query yielded no tokens after tokenize' } }
  }
  const topN = Math.min(Math.max(Number(limit) || 5, 1), 20)
  const requestedMode = rawMode === 'deep' ? 'deep' : 'main'
  const params = readRetrieveParams(repoRoot)
  const hintSet = new Set(Array.isArray(tagHint) ? tagHint.map((t) => String(t).trim().toLowerCase()).filter(Boolean) : [])

  const wikiRoot = tenantCtx ? tenantCtx.wikiDirAbs : null
  const fullPool = buildPagePool(repoRoot, wikiRoot).filter((p) => p.visibility !== 'confidential' && !p.cold_storage)
  const filterByDepth = (pool, ceiling) => pool.filter((p) => {
    const d = Number(p.depth)
    return Number.isFinite(d) ? d <= ceiling : true // depth 缺失页保守保留（避免 frontmatter 不全的页消失）
  })

  // 路 A/B 命中页若 tag 与 hint 重叠，score *= 1.5（hint 由调用方传，蓝皮 bridge 走标签速扫拿到）
  let tagHintBoosted = 0
  const applyTagHintBoost = (ret) => {
    const apply = (items) => {
      for (const it of items) {
        const tags = (it.page.tags || []).map((t) => String(t).toLowerCase())
        const overlap = tags.filter((t) => hintSet.has(t))
        if (overlap.length > 0) { it.score = Math.round(it.score * 1.5 * 100) / 100; tagHintBoosted += 1 }
      }
    }
    if (hintSet.size === 0) return
    apply(ret.literal)
    apply(ret.tagCo)
    // 重排，但保持 cmp 二级键（depth asc）
    const reCmp = (a, b) => {
      if (b.score !== a.score) return b.score - a.score
      const da = Number.isFinite(Number(a.page.depth)) ? Number(a.page.depth) : 99
      const db = Number.isFinite(Number(b.page.depth)) ? Number(b.page.depth) : 99
      if (da !== db) return da - db
      return String(a.page.title || '').localeCompare(String(b.page.title || ''))
    }
    ret.literal.sort(reCmp)
    ret.tagCo.sort(reCmp)
  }

  const runOnce = (pool) => {
    const r = runRetrieval(pool, tokens, { recentWindowDays: params.recentWindowDays })
    applyTagHintBoost(r)
    return r
  }

  // 主搜跑一轮；不足则 fallback 深搜
  const mainPool = requestedMode === 'main' ? filterByDepth(fullPool, params.depthCeiling) : fullPool
  let ret = runOnce(mainPool)
  let modeUsed = requestedMode
  let fallbackTriggered = false
  const mainHitCount = ret.literal.length + ret.tagCo.length + ret.backlink.length
  if (requestedMode === 'main' && mainHitCount < params.minResults) {
    fallbackTriggered = true
    modeUsed = 'deep'
    ret = runOnce(fullPool)
  }

  // 合并三路 → 取 topN（路 A 优先 → 路 B → 路 C，同路按 cmp 二级键）
  const merged = [...ret.literal, ...ret.tagCo, ...ret.backlink]
  const top = merged.slice(0, topN)

  const citations = top.map((it) => ({
    page_path: it.page.path,
    title: it.page.title,
    category: it.page.category,
    type: it.page.type,
    visibility: it.page.visibility,
    anchor: it.sectionAnchor || null,
    section_heading: it.sectionHeading || null,
    section_excerpt: it.sectionAnchor ? extractSectionExcerpt(it.page, it.sectionAnchor) : '',
    excerpt: snippetAround(it.page.content || it.page.excerpt || '', tokens),
    path_letter: it.path,
    score: it.score,
    reasons: it.reasons,
    tags: it.page.tags || [],
    heat: it.page.heat ?? null,
    last_accessed: it.page.last_accessed ?? null,
  }))

  // query.md §6 反馈环：每次 retrieve 写一行 wiki/log.md，作为 #/health 0 召回看板数据基底。
  // fail-soft：log 写入失败不影响 retrieve 返回（IM 链路优先）。
  try {
    const logLine = buildRetrieveLogLine({
      query,
      modeUsed,
      recalled: mainHitCount,
      used: citations.length,
      citationsAttempted: citations.length, // retrieve 无 P5 gate，attempted=used
      citationsInvalid: 0,
    })
    prependLogLine(repoRoot, logLine)
  } catch (e) {
    console.warn(`[retrieve-log] write failed: ${e.message}`)
  }

  // v2.36 / task #73 minimum：累积 retrieval_count 到每个命中页 frontmatter（30s dedup）。
  // fail-soft：写失败不阻塞 retrieve 返回。
  try {
    for (const cit of citations) {
      if (cit.page_path) incrementRetrievalCount(repoRoot, cit.page_path)
    }
  } catch (e) {
    console.warn(`[retrieval-count] write failed: ${e.message}`)
  }

  const resolvedTenantId = tenantCtx ? tenantCtx.activeTenant : tenantId(repoRoot)
  return {
    code: 200,
    body: {
      tenant_id: resolvedTenantId,
      query,
      tokens,
      citations,
      transparent_panel: {
        mode_requested: requestedMode,
        mode_used: modeUsed,
        fallback_to_deep: fallbackTriggered,
        depth_ceiling: requestedMode === 'main' ? params.depthCeiling : null,
        depth_filtered_count: requestedMode === 'main' && !fallbackTriggered
          ? fullPool.length - mainPool.length
          : 0,
        recent_window_days: params.recentWindowDays,
        recent_boosted_pages: ret.recentBoostedCount || 0,
        path_a_count: ret.literal.length,
        path_b_count: ret.tagCo.length,
        path_c_count: ret.backlink.length,
        tag_hint_used: Array.from(hintSet),
        tag_hint_boosted_pages: tagHintBoosted,
        total_pool: fullPool.length,
        top_n_returned: citations.length,
      },
      chat_id: chat_id || null,
    },
  }
}

function collectIngestedSourceRaw(repoRoot) {
  const set = new Set()
  const wikiRoot = tenantWikiDirAbs(repoRoot)
  if (!fs.existsSync(wikiRoot)) return set
  for (const rel of walkMarkdownFiles(wikiRoot, '')) {
    const abs = path.join(wikiRoot, rel)
    let fm = {}
    try { fm = matter(fs.readFileSync(abs, 'utf8')).data || {} } catch { continue }
    const sr = fm.source_raw
    if (!sr) continue
    if (Array.isArray(sr)) {
      for (const v of sr) if (typeof v === 'string') set.add(v.trim())
    } else if (typeof sr === 'string') {
      set.add(sr.trim())
    }
  }
  return set
}

/**
 * POST /__api/raw/ingest
 * body: { path: 'raw/inbox/<file>.md', mode?: 'deterministic' | 'deepseek' }
 * 现仅支持 deterministic（tools/ingest/run.mjs）；deepseek 走 tools/ingest/deepseek-run.mjs（未来扩）。
 */
function processIngestRun(repoRoot, body) {
  return new Promise((resolve) => {
    const relPath = body && body.path
    const mode = (body && body.mode) || 'deterministic'
    if (typeof relPath !== 'string' || !relPath) {
      return resolve({ code: 400, body: { error: 'missing path' } })
    }
    if (!/^raw\/inbox\/[^/]+\.md$/.test(relPath)) {
      return resolve({ code: 400, body: { error: 'path must match raw/inbox/<file>.md (no nested)' } })
    }
    const filename = relPath.slice('raw/inbox/'.length)
    const safe = safeRawInboxFile(repoRoot, filename)
    if (!safe || !fs.existsSync(safe.abs)) {
      return resolve({ code: 404, body: { error: 'inbox file not found', path: relPath } })
    }
    const ingested = collectIngestedSourceRaw(repoRoot)
    if (ingested.has(relPath)) {
      return resolve({ code: 409, body: { error: 'already ingested', path: relPath } })
    }
    const script = mode === 'deepseek'
      ? path.join('tools', 'ingest', 'deepseek-run.mjs')
      : path.join('tools', 'ingest', 'run.mjs')
    if (mode === 'deepseek') {
      return resolve({ code: 501, body: { error: 'deepseek mode not wired in inbox UI v0; use deterministic' } })
    }
    const args = [script, '--source', relPath, '--yes']
    const child = spawn('node', args, { cwd: repoRoot, env: process.env })
    const stdoutChunks = []
    const stderrChunks = []
    let killed = false
    const timeout = setTimeout(() => {
      killed = true
      try { child.kill('SIGKILL') } catch { /* noop */ }
    }, 60_000)
    child.stdout.on('data', (c) => stdoutChunks.push(c))
    child.stderr.on('data', (c) => stderrChunks.push(c))
    child.on('error', (err) => {
      clearTimeout(timeout)
      resolve({ code: 500, body: { error: 'spawn failed', detail: err.message } })
    })
    child.on('close', (exitCode) => {
      clearTimeout(timeout)
      const stdout = Buffer.concat(stdoutChunks).toString('utf8')
      const stderr = Buffer.concat(stderrChunks).toString('utf8')
      if (killed) {
        return resolve({ code: 504, body: { error: 'ingest timed out (60s)', stdout: stdout.slice(-2000), stderr: stderr.slice(-2000) } })
      }
      const wikiMatch = stdout.match(/wrote: (wiki\/[^\s]+\.md)/)
      const wikiPath = wikiMatch ? wikiMatch[1] : null
      if (exitCode === 0) {
        return resolve({ code: 200, body: { ok: true, wiki_path: wikiPath, stdout: stdout.slice(-4000), stderr: stderr.slice(-2000) } })
      }
      resolve({
        code: 422,
        body: { error: 'ingest failed', exit_code: exitCode, stdout: stdout.slice(-4000), stderr: stderr.slice(-4000) },
      })
    })
  })
}

function scanHeatDedupHit(repoRoot, wikiPath, prefix, cutoffMs) {
  const logPath = tenantWikiLogAbs(repoRoot)
  if (!fs.existsSync(logPath)) return false
  const raw = fs.readFileSync(logPath, 'utf8')
  for (const line of raw.split('\n')) {
    if (!line.startsWith('20')) continue
    const segs = line.split(' | ')
    if (segs.length < 8) continue
    const dateMatch = segs[0].match(/^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2})$/)
    if (!dateMatch) continue
    const ts = new Date(`${dateMatch[1]}T${dateMatch[2]}:${dateMatch[3]}:00`).getTime()
    if (Number.isNaN(ts) || ts < cutoffMs) continue
    if (segs[1] !== 'query') continue
    if (segs[7] !== 'query-page-view') continue
    if (segs[3] !== `page-view:${wikiPath}`) continue
    const qidMatch = segs[2].match(/^query_id:(\d+)-(.{6})-([0-9a-f]{8})$/)
    if (!qidMatch) continue
    if (qidMatch[2] === prefix) return true
  }
  return false
}

export function llmWikiRepoApi(configRoot) {
  return {
    name: 'llm-wiki-repo-api',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const repoRoot = repoRootFromEnv(configRoot)
        const url = new URL(req.url || '/', 'http://local')
        const pathname = url.pathname

        if (pathname === '/__api/health') {
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ ok: true, repoRoot: path.basename(repoRoot) }))
          return
        }

        if (pathname === '/__api/tenants') {
          const tenantDir = path.join(repoRoot, 'tenant')
          const tenants = []
          if (fs.existsSync(tenantDir)) {
            for (const ent of fs.readdirSync(tenantDir, { withFileTypes: true })) {
              if (!ent.isDirectory()) continue
              const tmd = path.join(tenantDir, ent.name, 'tenant.md')
              let label = ent.name
              if (fs.existsSync(tmd)) {
                const txt = fs.readFileSync(tmd, 'utf8')
                const m = txt.match(/^scenario:\s*(.+)$/m)
                if (m) label = m[1].trim()
              }
              tenants.push({ id: ent.name, label })
            }
          }
          tenants.sort((a, b) => a.id.localeCompare(b.id))
          sendJson(res, 200, { tenants, active: tenantId(repoRoot) })
          return
        }

        if (pathname === '/__api/tenant-config') {
          const tenantCtx = resolveRequestTenant(repoRoot, req.url)
          res.setHeader('Content-Type', 'application/json; charset=utf-8')
          res.end(JSON.stringify({
            tenant_id: tenantCtx ? tenantCtx.activeTenant : tenantId(repoRoot),
            business_domain: tenantCtx ? tenantCtx.businessDomain : tenantBusinessDomain(repoRoot),
            search_placeholder: tenantCtx ? tenantCtx.searchPlaceholder : tenantSearchPlaceholder(repoRoot),
          }))
          return
        }

        if (pathname === '/__api/wiki/pages') {
          const tenantCtx = resolveRequestTenant(repoRoot, req.url)
          const wikiRoot = tenantCtx ? tenantCtx.wikiDirAbs : tenantWikiDirAbs(repoRoot)
          const paramsPath = path.join(repoRoot, 'schema', 'runtime-params.md')
          let thresholds = {
            cold_migration_heat_threshold: 0,
            cold_migration_inactive_days: 90,
          }
          try {
            const pt = fs.readFileSync(paramsPath, 'utf8')
            thresholds = parseRuntimeParamsCold(pt)
          } catch {
            /* 种子缺省已在 thresholds */
          }

          const rels = walkMarkdownFiles(wikiRoot, '')
            .map((r) => `wiki/${r}`)
            .sort()

          const pages = []
          for (const relPosix of rels) {
            const abs = path.join(wikiRoot, relPosix.slice('wiki/'.length))
            let fm = {}
            let excerpt = ''
            let headings = []
            try {
              const raw = fs.readFileSync(abs, 'utf8')
              const parsed = matter(raw)
              fm = parsed.data || {}
              const content = parsed.content || ''
              excerpt = content.trim().slice(0, 240)
              headings = extractHeadings(content)
            } catch {
              /* skip body */
            }
            const coldStorage = relPosix.includes('/cold/')
            const coldEligible = !coldStorage && isColdEligible(fm, thresholds)
            pages.push({
              path: relPosix,
              title: fm.title || relPosix.split('/').pop().replace(/\.md$/, ''),
              category: fm.category ?? null,
              type: fm.type ?? null,
              depth: fm.depth ?? null,
              heat: fm.heat ?? null,
              last_accessed: fm.last_accessed ?? null,
              published_at: fm.published_at ?? null,
              visibility: fm.visibility ?? null,
              tags: Array.isArray(fm.tags) ? fm.tags : [],
              related_titles: extractRelatedTitles(fm.related),
              cold_storage: coldStorage,
              cold_eligible: coldEligible,
              excerpt,
              headings,
            })
          }

          res.setHeader('Content-Type', 'application/json; charset=utf-8')
          res.end(JSON.stringify({ pages, thresholds }))
          return
        }

        if (pathname === '/__api/wiki/raw') {
          const rel = url.searchParams.get('path')
          if (!rel) {
            res.statusCode = 400
            res.end('missing path')
            return
          }
          const abs = safeWikiFile(repoRoot, rel)
          if (!abs) {
            res.statusCode = 404
            res.end('not found')
            return
          }
          res.setHeader('Content-Type', 'text/markdown; charset=utf-8')
          res.end(fs.readFileSync(abs, 'utf8'))
          return
        }

        if (pathname === '/__api/raw/docs') {
          const docs = readRawDocs(repoRoot)

          res.setHeader('Content-Type', 'application/json; charset=utf-8')
          res.end(JSON.stringify({ docs }))
          return
        }

        if (pathname === '/__api/raw/inbox') {
          const tenantCtx = resolveRequestTenant(repoRoot, req.url)
          let docs, resolvedTid
          if (tenantCtx) {
            const inboxRoot = path.join(tenantCtx.tenantAbs, 'raw', 'inbox')
            docs = []
            if (fs.existsSync(inboxRoot)) {
              for (const ent of fs.readdirSync(inboxRoot, { withFileTypes: true })) {
                if (!ent.isFile() || !ent.name.endsWith('.md')) continue
                const abs = path.join(inboxRoot, ent.name)
                let fm = {}
                try { fm = matter(fs.readFileSync(abs, 'utf8')).data || {} } catch {}
                docs.push({ filename: ent.name, title: fm.title || ent.name.replace(/\.md$/, ''), captured_at: fm.captured_at || '', agent_id: fm.agent_id || '' })
              }
            }
            resolvedTid = tenantCtx.activeTenant
          } else {
            docs = readInboxDocs(repoRoot)
            resolvedTid = tenantId(repoRoot)
          }
          res.setHeader('Content-Type', 'application/json; charset=utf-8')
          res.end(JSON.stringify({ docs, tenant_id: resolvedTid }))
          return
        }

        if (req.method === 'POST' && pathname === '/__api/raw/ingest') {
          readJsonBody(req)
            .then((body) => processIngestRun(repoRoot, body))
            .then((result) => sendJson(res, result.code, result.body))
            .catch((err) => sendJson(res, 400, { error: 'bad json', detail: err.message }))
          return
        }

        if (pathname === '/__api/entity-map') {
          const tenantCtx = resolveRequestTenant(repoRoot, req.url)
          const abs = tenantCtx ? tenantCtx.entityMapAbs : tenantEntityMapAbs(repoRoot)
          const events = []
          if (fs.existsSync(abs)) {
            const raw = fs.readFileSync(abs, 'utf8')
            for (const line of raw.split('\n')) {
              const trimmed = line.trim()
              if (!trimmed) continue
              if (trimmed.startsWith('#')) continue
              let obj
              try { obj = JSON.parse(trimmed) } catch { continue }
              if (obj && typeof obj === 'object' && obj._comment) continue
              if (obj && obj.from && obj.to && obj.rel_type) events.push(obj)
            }
          }
          res.setHeader('Content-Type', 'application/json; charset=utf-8')
          res.end(JSON.stringify({ events }))
          return
        }

        if (pathname === '/__api/wiki/assets') {
          const abs = path.join(tenantWikiDirAbs(repoRoot), 'assets', 'index.jsonl')
          const assets = []
          if (fs.existsSync(abs)) {
            const raw = fs.readFileSync(abs, 'utf8')
            for (const line of raw.split('\n')) {
              const trimmed = line.trim()
              if (!trimmed) continue
              if (trimmed.startsWith('#')) continue
              let obj
              try { obj = JSON.parse(trimmed) } catch { continue }
              if (obj && typeof obj === 'object' && !obj._comment && obj.id) assets.push(obj)
            }
          }
          res.setHeader('Content-Type', 'application/json; charset=utf-8')
          res.end(JSON.stringify({ assets }))
          return
        }

        if (pathname === '/__api/wiki/proposals') {
          const baseProposalsRoot = path.join(repoRoot, 'raw', 'inbox', 'proposals')
          const tenantProposalsRoot = path.join(tenantAbs(repoRoot), 'raw', 'inbox', 'proposals')
          const collected = new Map() // logicalRel -> abs
          for (const ent of walkMarkdownFiles(baseProposalsRoot, '')) {
            if (ent === 'README.md') continue
            if (ent.startsWith('archived/') || ent.startsWith('rejected/')) continue
            collected.set(ent, path.join(baseProposalsRoot, ent))
          }
          for (const ent of walkMarkdownFiles(tenantProposalsRoot, '')) {
            if (ent === 'README.md') continue
            if (!collected.has(ent)) collected.set(ent, path.join(tenantProposalsRoot, ent))
          }
          const rels = [...collected.keys()].sort()

          const proposals = []
          for (const relPosix of rels) {
            const abs = collected.get(relPosix)
            const fullRel = `raw/inbox/proposals/${relPosix}`
            let fm = {}
            let body = ''
            try {
              const raw = fs.readFileSync(abs, 'utf8')
              const parsed = matter(raw)
              fm = parsed.data || {}
              body = (parsed.content || '').trim()
            } catch {
              /* skip */
            }
            const archived = relPosix.startsWith('archived/')
            const rejected = relPosix.startsWith('rejected/')
            const mtimeMs = fs.statSync(abs).mtimeMs
            proposals.push({
              path: fullRel,
              archived,
              rejected,
              mtime_ms: mtimeMs,
              filename: relPosix.split('/').pop(),
              proposal_kind: fm.proposal_kind ?? null,
              proposer_id: fm.proposer_id ?? null,
              proposer_role: fm.proposer_role ?? null,
              submitted_at: fm.submitted_at ?? null,
              target_page: fm.target_page ?? null,
              related_query_log: fm.related_query_log ?? null,
              owner_scope: fm.owner_scope ?? null,
              status: fm.status ?? 'pending',
              rejected_reason: fm.rejected_reason ?? null,
              rejected_note: fm.rejected_note ?? null,
              body_excerpt: body.slice(0, 320),
              body_length: body.length,
            })
          }
          res.setHeader('Content-Type', 'application/json; charset=utf-8')
          res.end(JSON.stringify({ proposals }))
          return
        }

        if (pathname === '/__api/metrics') {
          const wikiRoot = tenantWikiDirAbs(repoRoot)
          const wikiRels = walkMarkdownFiles(wikiRoot, '').map((r) => `wiki/${r}`)
          const pages = []
          for (const relPosix of wikiRels) {
            const abs = path.join(wikiRoot, relPosix.slice('wiki/'.length))
            let fm = {}
            try { fm = matter(fs.readFileSync(abs, 'utf8')).data || {} } catch {}
            pages.push({ path: relPosix, ...fm })
          }

          const rawDocs = readRawDocs(repoRoot)
          const baseProposalsRoot = path.join(repoRoot, 'raw', 'inbox', 'proposals')
          const tenantProposalsRoot = path.join(tenantAbs(repoRoot), 'raw', 'inbox', 'proposals')
          const proposalMap = new Map()
          for (const ent of walkMarkdownFiles(baseProposalsRoot, '')) {
            if (ent === 'README.md') continue
            if (ent.startsWith('archived/') || ent.startsWith('rejected/')) continue
            proposalMap.set(ent, path.join(baseProposalsRoot, ent))
          }
          for (const ent of walkMarkdownFiles(tenantProposalsRoot, '')) {
            if (ent === 'README.md') continue
            if (!proposalMap.has(ent)) proposalMap.set(ent, path.join(tenantProposalsRoot, ent))
          }
          const proposals = [...proposalMap.entries()].map(([rel, abs]) => {
            let fm = {}
            try { fm = matter(fs.readFileSync(abs, 'utf8')).data || {} } catch {}
            return { path: `raw/inbox/proposals/${rel}`, archived: rel.startsWith('archived/'), rejected: rel.startsWith('rejected/'), status: fm.status || 'pending' }
          })

          const entityPath = tenantEntityMapAbs(repoRoot)
          let entityEvents = 0
          if (fs.existsSync(entityPath)) {
            for (const line of fs.readFileSync(entityPath, 'utf8').split('\n')) {
              const trimmed = line.trim()
              if (!trimmed || trimmed.startsWith('#')) continue
              try {
                const obj = JSON.parse(trimmed)
                if (obj && typeof obj === 'object' && obj._comment) continue
                entityEvents++
              } catch {
                /* skip malformed */
              }
            }
          }
          const log = readLogStats(repoRoot)
          const metrics = {
            generated_at: new Date().toISOString(),
            wiki: {
              total: pages.length,
              by_type: countBy(pages, (p) => p.type || (p.path === 'wiki/log.md' ? 'log' : 'unknown')),
              cold: pages.filter((p) => p.path.includes('/cold/')).length,
              review_required: pages.filter((p) => Array.isArray(p.review_required_reasons) && p.review_required_reasons.length).length,
              total_heat: pages.reduce((sum, p) => sum + (Number(p.heat) || 0), 0),
              top_retrieval: pages
                .filter((p) => p.path !== 'wiki/log.md' && Number(p.retrieval_count) > 0)
                .sort((a, b) => (Number(b.retrieval_count) || 0) - (Number(a.retrieval_count) || 0))
                .slice(0, 10)
                .map((p) => ({
                  path: p.path,
                  title: p.title || p.path.split('/').pop().replace(/\.md$/, ''),
                  retrieval_count: Number(p.retrieval_count) || 0,
                })),
            },
            raw: {
              total: rawDocs.length,
              ready: rawDocs.filter((d) => d.ready).length,
              by_kind: countBy(rawDocs, (d) => d.kind),
              clipped: rawDocs.filter((d) => d.clipper).length,
            },
            proposals: {
              total: proposals.length,
              pending: proposals.filter((p) => p.status === 'pending' && !p.archived && !p.rejected).length,
              archived: proposals.filter((p) => p.archived).length,
              rejected: proposals.filter((p) => p.rejected || p.status === 'rejected').length,
            },
            graph: { entity_events: entityEvents },
            log,
          }
          res.setHeader('Content-Type', 'application/json; charset=utf-8')
          res.end(JSON.stringify(metrics))
          return
        }

        if (pathname === '/__api/proposals/raw') {
          const rel = url.searchParams.get('path')
          if (!rel) {
            res.statusCode = 400
            res.end('missing path')
            return
          }
          const abs = safeProposalFile(repoRoot, rel)
          if (!abs) {
            res.statusCode = 404
            res.end('not found')
            return
          }
          res.setHeader('Content-Type', 'text/markdown; charset=utf-8')
          res.end(fs.readFileSync(abs, 'utf8'))
          return
        }

        if (req.method === 'POST' && (pathname === '/__api/proposals/approve' || pathname === '/__api/proposals/reject')) {
          const action = pathname.endsWith('approve') ? 'approve' : 'reject'
          readJsonBody(req)
            .then((body) => {
              const result = processReview(repoRoot, body, action)
              sendJson(res, result.code, result.body)
            })
            .catch((err) => {
              sendJson(res, 400, { error: 'bad json', detail: err.message })
            })
          return
        }

        if (req.method === 'POST' && pathname === '/__api/proposals/from-miss-query') {
          readJsonBody(req)
            .then((body) => {
              const result = processFromMissQuery(repoRoot, body)
              sendJson(res, result.code, result.body)
            })
            .catch((err) => {
              sendJson(res, 400, { error: 'bad json', detail: err.message })
            })
          return
        }

        if (req.method === 'POST' && pathname === '/__api/proposals/draft') {
          readJsonBody(req)
            .then((body) => processProposalDraft(repoRoot, body))
            .then((result) => sendJson(res, result.code, result.body))
            .catch((err) => {
              sendJson(res, 400, { error: 'bad json', detail: err.message })
            })
          return
        }

        if (req.method === 'POST' && pathname === '/__api/proposals/draft-to-raw') {
          readJsonBody(req)
            .then((body) => {
              const result = processProposalDraftToRaw(repoRoot, body)
              sendJson(res, result.code, result.body)
            })
            .catch((err) => {
              sendJson(res, 400, { error: 'bad json', detail: err.message })
            })
          return
        }

        if (pathname === '/__api/raw/clip') {
          // 浏览器扩展从 chrome-extension://<id> origin 调，需要 CORS
          res.setHeader('Access-Control-Allow-Origin', '*')
          res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
          res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
          if (req.method === 'OPTIONS') {
            res.statusCode = 204
            res.end()
            return
          }
          if (req.method !== 'POST') {
            sendJson(res, 405, { error: 'method not allowed' })
            return
          }
          readJsonBody(req)
            .then((body) => {
              const result = processRawClip(repoRoot, body)
              sendJson(res, result.code, result.body)
            })
            .catch((err) => {
              sendJson(res, 400, { error: 'bad json', detail: err.message })
            })
          return
        }

        if (pathname === '/__api/raw/from-agent') {
          // IM agent（蓝皮 / 飞书 / 企微 …）relay 入口
          res.setHeader('Access-Control-Allow-Origin', '*')
          res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
          res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
          if (req.method === 'OPTIONS') {
            res.statusCode = 204
            res.end()
            return
          }
          if (req.method !== 'POST') {
            sendJson(res, 405, { error: 'method not allowed' })
            return
          }
          readJsonBody(req)
            .then((body) => {
              const result = processRawFromAgent(repoRoot, body)
              sendJson(res, result.code, result.body)
            })
            .catch((err) => {
              sendJson(res, 400, { error: 'bad json', detail: err.message })
            })
          return
        }

        if (req.method === 'POST' && pathname === '/__api/wiki/heat') {
          readJsonBody(req)
            .then((body) => {
              const result = processPageView(repoRoot, body)
              sendJson(res, result.code, result.body)
            })
            .catch((err) => {
              sendJson(res, 400, { error: 'bad json', detail: err.message })
            })
          return
        }

        // C0: agent-side 目录速查（蓝皮 / IM agent 启动时拉一次注入 system prompt）
        if (pathname === '/__api/wiki/index') {
          const tenantCtx = resolveRequestTenant(repoRoot, req.url)
          const result = processWikiIndex(repoRoot, tenantCtx)
          sendJson(res, result.code, result.body)
          return
        }

        // C0: agent-side 三路召回（蓝皮收到群消息 → 用户问题命中目录速查 → 调此端点拿引用）
        if (req.method === 'POST' && pathname === '/__api/wiki/retrieve') {
          const tenantCtx = resolveRequestTenant(repoRoot, req.url)
          readJsonBody(req)
            .then((body) => {
              const result = processWikiRetrieve(repoRoot, body, tenantCtx)
              sendJson(res, result.code, result.body)
            })
            .catch((err) => {
              sendJson(res, 400, { error: 'bad json', detail: err.message })
            })
          return
        }

        next()
      })
    },
  }
}

import yaml from 'js-yaml'
import { marked } from 'marked'
import { wikiPagesUrl, wikiRawUrl, proposalsUrl, proposalRawUrl, entityMapUrl, rawDocsUrl, metricsUrl, tenantConfigUrl, wikiAssetsUrl, inboxUrl, ingestRunUrl, fromMissQueryUrl, proposalDraftUrl, proposalDraftToRawUrl, tenantsUrl, getSelectedTenant, setSelectedTenant } from './paths.js'
import { renderGraph } from './graph.js'
import { renderIntro, bindIntro } from './intro.js'

// gray-matter 依赖 Node 的 Buffer，浏览器端走最小 split + js-yaml
function parseFrontmatter(raw) {
  if (!raw.startsWith('---')) return { data: {}, content: raw }
  const end = raw.indexOf('\n---', 3)
  if (end === -1) return { data: {}, content: raw }
  const yamlText = raw.slice(3, end).replace(/^\r?\n/, '')
  const rest = raw.slice(end + 4).replace(/^\r?\n/, '')
  let data = {}
  try {
    data = yaml.load(yamlText) || {}
  } catch {
    data = {}
  }
  return { data, content: rest }
}

const app = document.getElementById('app')

// ===== Role (POC 浏览器本地存储；M4 切演示账号 SSO，见 ADR-015) =====

const ROLE_KEY = 'llm-wiki-role'
const ROLE_ID_MAP = {
  admin: 'admin-poc',
  'content-steward': 'cs-poc',
  member: 'member-poc',
}

function getCurrentRole() {
  const v = localStorage.getItem(ROLE_KEY)
  if (v === 'admin' || v === 'content-steward' || v === 'member') return v
  return 'member'
}

function setCurrentRole(role) {
  localStorage.setItem(ROLE_KEY, role)
}

function canReview(role) {
  return role === 'admin' || role === 'content-steward'
}

function bindRolePicker() {
  const sel = document.getElementById('roleSelect')
  if (!sel) return
  sel.value = getCurrentRole()
  sel.addEventListener('change', () => {
    setCurrentRole(sel.value)
    if (parseHash().name === 'review') route()
  })
}

async function bindTenantPicker() {
  const sel = document.getElementById('tenantSelect')
  if (!sel) return
  try {
    const r = await fetch(tenantsUrl())
    if (!r.ok) return
    const data = await r.json()
    const tenants = data.tenants || []
    sel.innerHTML = tenants.map((t) =>
      `<option value="${t.id}">${t.label || t.id}</option>`
    ).join('')
    const saved = getSelectedTenant()
    if (saved && tenants.some((t) => t.id === saved)) {
      sel.value = saved
    } else if (tenants.length > 0) {
      sel.value = tenants[0].id
      setSelectedTenant(tenants[0].id)
    }
    sel.addEventListener('change', () => {
      setSelectedTenant(sel.value)
      _tenantConfigCache = null
      route()
    })
  } catch { /* no tenants endpoint = single tenant mode */ }
}

/** 双击 index.html 会用 file:// 打开；index.html 里另有兜底，此处防边缘情况 */
function renderFileProtocolHelp() {
  return `<div class="panel file-protocol-help">
    <h1>不能直接双击打开这个文件</h1>
    <p>浏览器地址栏若是 <code>file:///...</code>，本页无法加载脚本与数据，中间区域会一直是空的。</p>
    <p><strong>请任选一种正确方式：</strong></p>
    <ol>
      <li>终端执行：<code class="mono">cd frontend && npm install && npm run dev</code>，再打开终端里显示的 <code>http://127.0.0.1:5173/</code></li>
      <li>或执行：<code class="mono">npm run build:standalone</code>，再双击打开生成的 <code class="mono">dist/llm-wiki-standalone.html</code>（单文件快照）</li>
    </ol>
  </div>`
}

function parseHash() {
  const raw = (location.hash || '#/').slice(1)
  const [pathPart, qsPart] = raw.split('?')
  const params = new URLSearchParams(qsPart || '')
  if (pathPart === '' || pathPart === '/') return { name: 'home' }
  if (pathPart === '/intro') return { name: 'intro', params }
  if (pathPart === '/log') return { name: 'log' }
  if (pathPart === '/graph') return { name: 'graph', params }
  if (pathPart === '/health') return { name: 'health' }
  if (pathPart === '/search') return { name: 'search', params }
  if (pathPart === '/review') return { name: 'review', params }
  if (pathPart === '/inbox') return { name: 'inbox', params }
  if (pathPart.startsWith('/page/')) {
    const path = decodeURIComponent(pathPart.slice('/page/'.length))
    return { name: 'page', path, params }
  }
  return { name: 'home' }
}

function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

async function fetchPages() {
  const r = await fetch(wikiPagesUrl())
  if (!r.ok) throw new Error(`pages ${r.status}`)
  return r.json()
}

async function fetchRaw(relPath) {
  const r = await fetch(wikiRawUrl(relPath))
  if (!r.ok) throw new Error(`raw ${r.status}`)
  return r.text()
}

async function fetchProposals() {
  const r = await fetch(proposalsUrl())
  if (!r.ok) throw new Error(`proposals ${r.status}`)
  return r.json()
}

async function fetchEntityMap() {
  const r = await fetch(entityMapUrl())
  if (!r.ok) throw new Error(`entity-map ${r.status}`)
  return r.json()
}

async function fetchRawDocs() {
  const r = await fetch(rawDocsUrl())
  if (!r.ok) throw new Error(`raw-docs ${r.status}`)
  return r.json()
}

async function fetchAssets() {
  try {
    const r = await fetch(wikiAssetsUrl())
    if (!r.ok) return { assets: [] }
    return r.json()
  } catch {
    return { assets: [] }
  }
}

async function fetchMetrics() {
  const r = await fetch(metricsUrl())
  if (!r.ok) throw new Error(`metrics ${r.status}`)
  return r.json()
}

async function fetchInbox() {
  const r = await fetch(inboxUrl())
  if (!r.ok) throw new Error(`inbox ${r.status}`)
  return r.json()
}

let _tenantConfigCache = null
async function fetchTenantConfig() {
  if (_tenantConfigCache) return _tenantConfigCache
  try {
    const r = await fetch(tenantConfigUrl())
    if (!r.ok) throw new Error(`tenant-config ${r.status}`)
    _tenantConfigCache = await r.json()
  } catch {
    _tenantConfigCache = { tenant_id: '', business_domain: '', search_placeholder: '' }
  }
  return _tenantConfigCache
}

/**
 * M2.4.c / ADR-016：翻页即回写 heat + last_accessed（best-effort，失败不阻塞渲染）。
 * 服务端走 §4.c 去重窗扫 log.md；前端不关心结果，错误打 console 不弹 UI。
 */
function notifyHeat(relPath) {
  const role = getCurrentRole()
  const proposerId = ROLE_ID_MAP[role] || 'anonymous'
  fetch('/__api/wiki/heat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: relPath, proposer_id: proposerId }),
  }).catch((err) => console.warn('[heat] notify failed:', err))
}

function renderHome(data) {
  const { pages, thresholds } = data
  const rows = pages
    .map((p) => {
      const badges = []
      if (p.path === 'wiki/log.md') badges.push('<span class="badge log">日志</span>')
      if (p.cold_storage) badges.push('<span class="badge cold">冷归档</span>')
      if (p.cold_eligible) badges.push('<span class="badge eligible">符合冷迁条件</span>')
      const href = `#/page/${encodeURIComponent(p.path)}`
      return `<tr>
        <td><a href="${href}">${esc(p.title)}</a></td>
        <td class="mono">${esc(p.path)}</td>
        <td>${esc(p.type ?? '—')}</td>
        <td>${p.depth ?? '—'}</td>
        <td>${p.heat ?? '—'}</td>
        <td>${badges.join(' ')}</td>
      </tr>`
    })
    .join('')

  return `<div class="panel">
    <h1>馆藏索引</h1>
    <p class="muted">阈值来自 schema/runtime-params.md（冷迁 heat≤${thresholds.cold_migration_heat_threshold}、未访问≥${thresholds.cold_migration_inactive_days} 天且 depth≥3 为「符合冷迁条件」）。</p>
    <table class="catalog">
      <thead><tr><th>标题</th><th>路径</th><th>type</th><th>depth</th><th>heat</th><th>状态</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>`
}

function renderLog(raw) {
  return `<div class="panel">
    <h1>操作日志</h1>
    <p class="muted"><code>wiki/log.md</code> · append-only</p>
    <pre class="log-pre">${esc(raw)}</pre>
  </div>`
}

function renderHealth(data) {
  const queryStats = data.log.query || { total_7d: 0, no_coverage_count: 0, recent_no_coverage: [] }
  const cards = [
    ['Wiki 页', data.wiki.total, `${data.wiki.review_required} 页需人工关注`],
    ['Raw 源', data.raw.total, `${data.raw.ready} 份 frontmatter ready`],
    ['提案', data.proposals.total, `${data.proposals.pending} pending / ${data.proposals.rejected} rejected`],
    ['关系事件', data.graph.entity_events, 'entity-map live view 输入'],
    ['访问热度', data.wiki.total_heat, `${data.log.page_views} 次 page-view`],
    ['7 天查询', queryStats.total_7d, 'retrieve API 调用计数'],
    ['7 天 0 召回', queryStats.no_coverage_count, '命中 0 段，反映 wiki 缺什么'],
    ['日志事件', data.log.total, `${data.log.ingests} ingest / ${data.log.reviews} review`],
  ]
  const rawReadyRate = data.raw.total ? Math.round((data.raw.ready / data.raw.total) * 100) : 0
  const risks = []
  if (rawReadyRate < 80) risks.push(`Raw frontmatter ready 率 ${rawReadyRate}%：历史 raw 需要补 title/source_url，clipper 新采集会更完整。`)
  if (data.proposals.pending > 0) risks.push(`还有 ${data.proposals.pending} 条 pending proposal，可能堵塞成员提报。`)
  if (data.wiki.review_required > 0) risks.push(`${data.wiki.review_required} 个 wiki 页带 review_required_reasons，需要内容管家确认。`)
  if (data.raw.total > 0 && data.wiki.total <= 6) risks.push('Raw 已有积累，但 wiki 页数仍少，下一步应推进正式 ingest 自动化。')
  if (queryStats.no_coverage_count > 0) risks.push(`近 7 天 ${queryStats.no_coverage_count} 次 0 召回查询，看下方面板决定补什么内容。`)
  const riskHtml = risks.length ? risks.map((r) => `<li>${esc(r)}</li>`).join('') : '<li>暂无明显阻塞，适合继续扩充采集与 ingest。</li>'
  const latest = (data.log.latest || []).map((line) => `<li class="mono">${esc(line)}</li>`).join('')
  const role = getCurrentRole()
  const showFromMissBtn = canReview(role)
  const noCoverageItems = (queryStats.recent_no_coverage || []).slice(0, 10)
  const noCoverageHtml = noCoverageItems.length
    ? noCoverageItems.map((it) => {
        const btn = showFromMissBtn
          ? `<button class="rq-btn rq-btn-mini" data-from-miss="no-coverage" data-query-id="${esc(it.query_id || '')}" data-query-text="${esc(it.query_text || '')}">→ 待补</button>`
          : ''
        return `<li class="mono"><span>${esc(it.ts.slice(11))} ${esc(it.query_text)}</span> ${btn}</li>`
      }).join('')
    : ''
  const topRetrieval = (data.wiki.top_retrieval || []).slice(0, 10)
  const topRetrievalHtml = topRetrieval.length
    ? topRetrieval.map((it) => `<li class="mono">${esc(it.retrieval_count)}× ${esc(it.title)} <span class="muted">${esc(it.path)}</span></li>`).join('')
    : ''
  const topMissKeywords = (queryStats.top_miss_keywords || []).slice(0, 10)
  const topMissKeywordsHtml = topMissKeywords.length
    ? topMissKeywords.map((it) => {
        const btn = showFromMissBtn
          ? `<button class="rq-btn rq-btn-mini" data-from-miss="miss-keyword" data-token="${esc(it.token || '')}">→ 待补</button>`
          : ''
        return `<li class="mono"><span>${esc(it.count)}× ${esc(it.token)}</span> ${btn}</li>`
      }).join('')
    : ''
  return `<div class="health-layout">
    <section class="page-head">
      <div class="search-kicker"><span class="cat">Health · 项目健康</span></div>
      <h1 class="page-title">LLM Wiki POC 看板</h1>
      <p class="page-subtitle">只读聚合 raw / wiki / proposals / log / entity-map，用于判断下一步优先级。</p>
      <div class="health-grid">
        ${cards.map(([label, value, hint]) => `<div class="health-card"><div class="h-label">${esc(label)}</div><div class="h-value">${esc(value)}</div><div class="h-hint">${esc(hint)}</div></div>`).join('')}
      </div>
    </section>
    <section class="health-columns">
      <div class="panel"><h2>当前风险</h2><ul class="health-list">${riskHtml}</ul></div>
      <div class="panel"><h2>类型分布</h2><pre class="health-pre">${esc(JSON.stringify({ wiki: data.wiki.by_type, raw: data.raw.by_kind }, null, 2))}</pre></div>
    </section>
    <section class="panel">
      <h2>最近日志</h2>
      <ul class="health-list">${latest || '<li class="muted">暂无日志事件</li>'}</ul>
      <p class="muted">生成时间：${esc(data.generated_at)}</p>
    </section>
    <section class="panel">
      <h2>最近 7 天的 0 召回查询</h2>
      ${noCoverageHtml
        ? `<ul class="health-list">${noCoverageHtml}</ul>`
        : '<p class="muted">暂无 0 召回查询。系统刚跑或所有查询都有命中段落。</p>'}
      <p class="muted">命中 0 段的查询会在此暴露。管理员可据此决定补什么 wiki 内容。</p>
    </section>
    <section class="panel">
      <h2>最常被引用的 wiki 页（累积）</h2>
      ${topRetrievalHtml
        ? `<ul class="health-list">${topRetrievalHtml}</ul>`
        : '<p class="muted">暂无 retrieve 引用记录。retrieve API 命中后会自动累积。</p>'}
      <p class="muted">retrieval_count 字段累积值，每次 retrieve 命中 +1（30s dedup）。能看出哪些内容最被需要；老页霸榜问题留 7 天窗版解。</p>
    </section>
    <section class="panel">
      <h2>用户问得多但 wiki 没的关键词（近 7 天）</h2>
      ${topMissKeywordsHtml
        ? `<ul class="health-list">${topMissKeywordsHtml}</ul>`
        : '<p class="muted">暂无 0 召回查询关键词。所有近 7 天查询都有命中。</p>'}
      <p class="muted">从 7 天内全部 0 召回查询切词聚合（同 query 内 token 去重防刷）。比上面"原文 query 列表"更可操作：直接告诉管理员该补什么主题。</p>
    </section>
  </div>`
}

function injectAnchorsAndToc(html) {
  const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html')
  const root = doc.body.firstElementChild
  const toc = []
  const used = new Map()
  for (const h of root.querySelectorAll('h2, h3')) {
    const text = h.textContent.trim()
    if (!text) continue
    // 锚点 id 逐字保留中文/空格/标点/编号前缀（lint.md §2.i SSOT）
    let id = text
    const seen = used.get(id) || 0
    if (seen > 0) id = `${text}-${seen + 1}`
    used.set(text, seen + 1)
    h.id = id
    toc.push({ level: h.tagName === 'H2' ? 2 : 3, text, id })
  }
  return { html: root.innerHTML, toc }
}

function renderPage(relPath, raw) {
  const { data, content } = parseFrontmatter(raw)
  const parsed = marked.parse(content || '')
  const { html, toc } = injectAnchorsAndToc(parsed)
  const metaRows = Object.entries(data)
    .map(([k, v]) => {
      let disp = v
      if (v && typeof v === 'object') disp = JSON.stringify(v)
      return `<tr><td class="mono">${esc(k)}</td><td>${esc(String(disp))}</td></tr>`
    })
    .join('')

  const tocHtml = toc.length === 0
    ? ''
    : `<nav class="page-toc" aria-label="本页目录">
        <div class="toc-title">本页目录</div>
        <ul>
          ${toc.map((t) => `<li class="toc-lvl-${t.level}"><a href="#/page/${encodeURIComponent(relPath)}?a=${encodeURIComponent(t.id)}">${esc(t.text)}</a></li>`).join('')}
        </ul>
      </nav>`

  return `<div class="page-layout${toc.length === 0 ? ' no-toc' : ''}">
    ${tocHtml}
    <div class="panel">
      <p class="breadcrumbs mono muted">${esc(relPath)}</p>
      <h1>${esc(data.title || relPath)}</h1>
      <table class="meta"><tbody>${metaRows}</tbody></table>
      <article class="md-body">${html}</article>
    </div>
  </div>`
}

function renderError(err) {
  return `<div class="panel error"><h1>加载失败</h1><pre>${esc(err.message)}</pre>
    <p class="muted">请在本目录执行 <code>npm install && npm run dev</code>；若仓库不在上级目录，设置环境变量 <code>LLM_WIKI_REPO_ROOT</code> 指向 llm-wiki 根目录。</p></div>`
}

// ===== Search =====

function daysSinceIso(iso) {
  if (typeof iso !== 'string' || !iso) return null
  const t = new Date(iso + 'T12:00:00')
  if (Number.isNaN(t.getTime())) return null
  return Math.floor((new Date() - t) / 86400000)
}

/** 返回以 keyword 为中心、上下 48 字的一小段 excerpt；无命中返回原 excerpt 前 160 字 */
function snippetAround(text, tokens) {
  if (!text) return ''
  const lower = text.toLowerCase()
  let bestIdx = -1
  let bestTok = ''
  for (const tok of tokens) {
    if (!tok) continue
    const i = lower.indexOf(tok)
    if (i >= 0 && (bestIdx < 0 || i < bestIdx)) {
      bestIdx = i
      bestTok = tok
    }
  }
  let snippet
  if (bestIdx < 0) snippet = text.slice(0, 160)
  else {
    const start = Math.max(0, bestIdx - 48)
    const end = Math.min(text.length, bestIdx + bestTok.length + 96)
    snippet = (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '')
  }
  return snippet
}

function highlight(text, tokens) {
  const safe = esc(text)
  if (!tokens.length) return safe
  // 在已 escape 的文本上按 token 打 mark（token 也 escape 后转为正则安全）
  const pattern = tokens
    .map((t) => esc(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .filter(Boolean)
    .join('|')
  if (!pattern) return safe
  return safe.replace(new RegExp(pattern, 'gi'), (m) => `<mark>${m}</mark>`)
}

function pageMatchesLiteral(p, tokens) {
  if (!tokens.length) return { hit: false, score: 0, reasons: [], sectionAnchor: null, sectionHeading: null }
  const title = (p.title || '').toLowerCase()
  const excerpt = (p.excerpt || '').toLowerCase()
  const tagList = (p.tags || []).map((t) => t.toLowerCase())
  const headings = Array.isArray(p.headings) ? p.headings : []
  let score = 0
  let hit = false
  let titleN = 0
  let tagN = 0
  const tagHit = new Set()
  let excerptN = 0
  let headingN = 0
  // 段落级命中：挑命中 token 数最多的那个 H2/H3；并列取最先出现的
  let bestSectionTokens = 0
  let sectionAnchor = null
  let sectionHeading = null
  for (const t of tokens) {
    if (!t) continue
    if (title.includes(t)) {
      score += 3
      hit = true
      titleN += 1
      continue
    }
    const matchedTag = tagList.find((tg) => tg.includes(t))
    if (matchedTag) {
      score += 2
      hit = true
      tagN += 1
      tagHit.add(matchedTag)
      continue
    }
    // heading 命中与 excerpt 等权（都是正文信号），但 heading 给出段锚点
    const matchedHeading = headings.find((h) => h.text.toLowerCase().includes(t))
    if (matchedHeading) {
      score += 1
      hit = true
      headingN += 1
      continue
    }
    if (excerpt.includes(t)) {
      score += 1
      hit = true
      excerptN += 1
    }
  }
  // 二次扫描定最佳段落（按命中 token 数）
  for (const h of headings) {
    const lower = h.text.toLowerCase()
    let n = 0
    for (const t of tokens) if (t && lower.includes(t)) n += 1
    if (n > bestSectionTokens) {
      bestSectionTokens = n
      sectionAnchor = h.anchor
      sectionHeading = h.text
    }
  }
  const reasons = []
  if (titleN) reasons.push(`标题命中 ${titleN} 词`)
  if (tagN) reasons.push(`标签命中 ${tagN} 词`)
  if (headingN) reasons.push(`小标题命中 ${headingN} 词`)
  if (excerptN) reasons.push(`正文出现 ${excerptN} 词`)
  return { hit, score, reasons, sectionAnchor, sectionHeading }
}

function rawMatchesLiteral(doc, tokens) {
  if (!tokens.length) return { hit: false, score: 0, reasons: [] }
  const title = (doc.title || '').toLowerCase()
  const pathText = (doc.path || '').toLowerCase()
  const excerpt = (doc.excerpt || '').toLowerCase()
  let score = 0
  let titleN = 0
  let pathN = 0
  let excerptN = 0
  for (const t of tokens) {
    if (!t) continue
    if (title.includes(t)) {
      score += 3
      titleN += 1
      continue
    }
    if (pathText.includes(t)) {
      score += 2
      pathN += 1
      continue
    }
    if (excerpt.includes(t)) {
      score += 1
      excerptN += 1
    }
  }
  const reasons = []
  if (titleN) reasons.push(`原始标题命中 ${titleN} 词`)
  if (pathN) reasons.push(`路径命中 ${pathN} 词`)
  if (excerptN) reasons.push(`原文摘录出现 ${excerptN} 词`)
  return { hit: score > 0, score, reasons }
}

function runRetrieval(pool, tokens) {
  const literalScored = []
  for (const p of pool) {
    const { hit, score, reasons, sectionAnchor, sectionHeading } = pageMatchesLiteral(p, tokens)
    if (hit) literalScored.push({ page: p, score, reasons, path: 'A', sectionAnchor, sectionHeading })
  }
  literalScored.sort((a, b) => b.score - a.score)
  const literal = literalScored
  const literalPaths = new Set(literal.map((x) => x.page.path))
  const literalTitles = new Set(literal.map((x) => x.page.title))

  // B: 标签共现（literal 命中页的 tags union → 其他页共享任一 tag）
  const sharedTags = new Set()
  for (const x of literal) for (const t of x.page.tags || []) sharedTags.add(t)
  const tagCoScored = []
  for (const p of pool) {
    if (literalPaths.has(p.path)) continue
    const overlap = (p.tags || []).filter((t) => sharedTags.has(t))
    if (overlap.length > 0) {
      const sample = overlap.slice(0, 3).join(' / ')
      const extra = overlap.length > 3 ? ` 等 ${overlap.length} 个` : ''
      tagCoScored.push({
        page: p,
        score: overlap.length,
        reasons: [`共享标签 ${sample}${extra}`],
        path: 'B',
      })
    }
  }
  tagCoScored.sort((a, b) => b.score - a.score)
  const tagCo = tagCoScored
  const tagCoPaths = new Set(tagCo.map((x) => x.page.path))

  // C: 反向引用（其他页 related_titles 指向 literal 命中的 title）
  const backlinkScored = []
  for (const p of pool) {
    if (literalPaths.has(p.path) || tagCoPaths.has(p.path)) continue
    const hits = (p.related_titles || []).filter((t) => literalTitles.has(t))
    if (hits.length > 0) {
      const sample = hits.slice(0, 2).join('、')
      const extra = hits.length > 2 ? ` 等 ${hits.length} 页` : `（${hits.length} 页）`
      backlinkScored.push({
        page: p,
        score: hits.length,
        reasons: [`正文引用了「${sample}」${extra}`],
        path: 'C',
      })
    }
  }
  backlinkScored.sort((a, b) => b.score - a.score)
  const backlink = backlinkScored

  return { literal, tagCo, backlink }
}

function runRawRetrieval(rawDocs, tokens) {
  const items = []
  for (const doc of rawDocs || []) {
    const { hit, score, reasons } = rawMatchesLiteral(doc, tokens)
    if (hit) items.push({ doc, score, reasons, path: 'D' })
  }
  items.sort((a, b) => b.score - a.score)
  return items
}

/**
 * D-asset 路：扫 wiki/assets/index.jsonl 的 ocr_text + context_before + context_after + alt
 * 命中条件按 schema/assets.md §7（v0.1 落地于 P14a / ADR-022）。
 */
function assetMatchesLiteral(asset, tokens) {
  if (!tokens.length) return { hit: false, score: 0, reasons: [] }
  const alt = (asset.alt || '').toLowerCase()
  const ocr = (asset.ocr_text || '').toLowerCase()
  const before = (asset.context_before || '').toLowerCase()
  const after = (asset.context_after || '').toLowerCase()
  let score = 0
  let altN = 0
  let ocrN = 0
  let ctxN = 0
  for (const t of tokens) {
    if (!t) continue
    if (alt.includes(t)) { score += 3; altN += 1; continue }
    if (ocr.includes(t)) { score += 2; ocrN += 1; continue }
    if (before.includes(t) || after.includes(t)) { score += 1; ctxN += 1 }
  }
  const reasons = []
  if (altN) reasons.push(`图说命中 ${altN} 词`)
  if (ocrN) reasons.push(`图里 OCR 文字命中 ${ocrN} 词`)
  if (ctxN) reasons.push(`图前后正文命中 ${ctxN} 词`)
  return { hit: score > 0, score, reasons }
}

function runAssetRetrieval(assets, tokens) {
  const items = []
  for (const a of assets || []) {
    if (a.status && a.status !== 'ready') continue // 只露 ready；其它 status 留给 lint
    const { hit, score, reasons } = assetMatchesLiteral(a, tokens)
    if (hit) items.push({ asset: a, score, reasons, path: 'D-asset' })
  }
  items.sort((a, b) => b.score - a.score)
  return items
}

/** 按单一维度算过滤淘汰量（从并集口径算，不依赖路径） */
function computeFilterDrops(rawRet, filters) {
  const unionMap = new Map()
  for (const arr of [rawRet.literal, rawRet.tagCo, rawRet.backlink]) {
    for (const x of arr) if (!unionMap.has(x.page.path)) unionMap.set(x.page.path, x.page)
  }
  const pages = [...unionMap.values()]
  const passType = (p) => filters.type === 'all' || p.type === filters.type
  const passVis = (p) => filters.vis === 'all' || p.visibility === filters.vis
  const passTime = (p) => {
    if (filters.time === 'all') return true
    const d = daysSinceIso(p.last_accessed || p.published_at)
    if (d == null) return false
    if (filters.time === '30') return d <= 30
    if (filters.time === '90') return d <= 90
    if (filters.time === 'old') return d > 90
    return true
  }
  return {
    total: pages.length,
    type: filters.type === 'all' ? 0 : pages.filter((p) => !passType(p)).length,
    time: filters.time === 'all' ? 0 : pages.filter((p) => !passTime(p)).length,
    vis: filters.vis === 'all' ? 0 : pages.filter((p) => !passVis(p)).length,
  }
}

/** 对 item 数组做 page 级 filter + sort，保持原有 reason/path 字段 */
function filterSortItems(items, filters, sort) {
  const kept = applySort(applyFilters(items.map((x) => x.page), filters), sort)
  const order = new Map(kept.map((p, i) => [p.path, i]))
  return items.filter((x) => order.has(x.page.path)).sort((a, b) => order.get(a.page.path) - order.get(b.page.path))
}

function applyFilters(pages, filters) {
  return pages.filter((p) => {
    if (filters.type !== 'all' && p.type !== filters.type) return false
    if (filters.vis !== 'all' && p.visibility !== filters.vis) return false
    if (filters.time !== 'all') {
      const ref = p.last_accessed || p.published_at
      const d = daysSinceIso(ref)
      if (d == null) return false
      if (filters.time === '30' && d > 30) return false
      if (filters.time === '90' && d > 90) return false
      if (filters.time === 'old' && d <= 90) return false
    }
    return true
  })
}

function applySort(pages, sort) {
  if (sort === 'heat') {
    return [...pages].sort((a, b) => (b.heat || 0) - (a.heat || 0))
  }
  if (sort === 'time') {
    return [...pages].sort((a, b) => {
      const da = a.last_accessed || a.published_at || ''
      const db = b.last_accessed || b.published_at || ''
      return db.localeCompare(da)
    })
  }
  return pages
}

function buildSearchUrl(patch) {
  const current = parseHash()
  const params = current.name === 'search' ? new URLSearchParams(current.params) : new URLSearchParams()
  for (const [k, v] of Object.entries(patch)) {
    if (v == null || v === '' || v === 'all') params.delete(k)
    else params.set(k, v)
  }
  const qs = params.toString()
  return `#/search${qs ? '?' + qs : ''}`
}

function visibilityLabel(v) {
  if (v === 'team') return '全团队'
  if (v === 'internal-only') return '只限内部'
  if (v === 'role-restricted') return '按角色限定'
  return v || '—'
}

function typeLabel(t) {
  const m = { product: '产品', competitor: '竞品', 'market-digest': '市场情报', event: '事件', 'internal-decision': '内部决策', 'lint-report': '巡检报告' }
  return m[t] || t || '—'
}

function renderFilterGroup(title, items, activeKey, paramKey) {
  const itemsHtml = items
    .map((it) => {
      const on = it.value === activeKey
      const href = buildSearchUrl({ [paramKey]: it.value })
      return `<a class="filter-item${on ? ' on' : ''}" href="${href}">
        <span class="fi-dot"></span>
        <span class="fi-label">${esc(it.label)}</span>
        <span class="fi-count">${it.count}</span>
      </a>`
    })
    .join('')
  return `<div class="filter-group">
    <h4>${esc(title)}</h4>
    ${itemsHtml}
  </div>`
}

function pathLabel(p) {
  if (p === 'A') return '路 A · 字面'
  if (p === 'B') return '路 B · 话题'
  if (p === 'C') return '路 C · 引用'
  if (p === 'D') return '路 D · 原始材料'
  if (p === 'D-asset') return '路 D · 图里找到的'
  return ''
}

function renderResultCard(item, tokens, rank) {
  const page = item.page
  const anchorQS = item.sectionAnchor ? `?a=${encodeURIComponent(item.sectionAnchor)}` : ''
  const href = `#/page/${encodeURIComponent(page.path)}${anchorQS}`
  const snippet = snippetAround(page.excerpt || '', tokens)
  const visLabel = visibilityLabel(page.visibility)
  const dateStr = page.last_accessed || page.published_at || ''
  const visEl =
    page.visibility === 'team'
      ? `<span>${esc(visLabel)}</span>`
      : `<span class="private">${esc(visLabel)}</span>`
  const pathChip = item.path
    ? `<span class="res-path-chip path-${item.path}">${esc(pathLabel(item.path))}</span>`
    : ''
  const sectionLine = item.sectionHeading
    ? `<div class="res-section-hit">↘ 命中段落 <a href="${href}">「${esc(item.sectionHeading)}」</a></div>`
    : ''
  const reasonLine = (item.reasons && item.reasons.length)
    ? `<div class="res-reasons">${item.reasons.map((r) => esc(r)).join(' · ')}</div>`
    : ''
  const openLabel = item.sectionAnchor ? '跳到该段 ↗' : '打开整页 ↗'
  return `<div class="res-card">
    <div class="res-rank">${rank}</div>
    <div>
      <div class="res-head-row">
        <div class="res-title"><a href="${href}">${highlight(page.title, tokens)}</a></div>
        ${pathChip}
      </div>
      <div class="res-meta">
        <span class="type">${esc(typeLabel(page.type))}</span>
        ${visEl ? '<span class="dot">·</span>' + visEl : ''}
        ${dateStr ? '<span class="dot">·</span>' + esc(dateStr) : ''}
      </div>
      ${sectionLine}
      ${reasonLine}
      ${snippet ? `<p class="res-excerpt">${highlight(snippet, tokens)}</p>` : ''}
      <div class="res-actions">
        <a href="${href}">${openLabel}</a>
      </div>
    </div>
  </div>`
}

function renderSearchSection(name, count, hint, items, tokens, startRank) {
  if (items.length === 0) {
    return `<div class="res-section">
      <div class="res-section-head">
        <span class="res-section-name">${esc(name)}</span>
        <span class="res-section-count">0 条</span>
        <span class="res-section-hint">${esc(hint)}</span>
      </div>
      <p class="muted res-section-empty">（本段无命中）</p>
    </div>`
  }
  const cards = items.map((x, i) => renderResultCard(x, tokens, startRank + i)).join('')
  return `<div class="res-section">
    <div class="res-section-head">
      <span class="res-section-name">${esc(name)}</span>
      <span class="res-section-count">${count} 条</span>
      <span class="res-section-hint">${esc(hint)}</span>
    </div>
    ${cards}
  </div>`
}

function renderRawDocCard(item, tokens, rank) {
  const doc = item.doc
  const snippet = snippetAround(doc.excerpt || '', tokens)
  const reasonLine = (item.reasons && item.reasons.length)
    ? `<div class="res-reasons">${item.reasons.map((r) => esc(r)).join(' · ')}</div>`
    : ''
  return `<div class="res-card raw-card">
    <div class="res-rank">${rank}</div>
    <div>
      <div class="res-head-row">
        <div class="res-title">${highlight(doc.title, tokens)}</div>
        <span class="res-path-chip path-D">路 D · 原始材料</span>
      </div>
      <div class="res-meta">
        <span class="type">${esc(doc.kind || 'raw')}</span>
        ${doc.published_at ? '<span class="dot">·</span>' + esc(doc.published_at) : ''}
      </div>
      ${reasonLine}
      ${snippet ? `<p class="res-excerpt">${highlight(snippet, tokens)}</p>` : ''}
      <div class="res-actions">
        <span class="mono">${esc(doc.path)}</span>
      </div>
    </div>
  </div>`
}

function renderRawSearchSection(items, tokens, startRank) {
  if (items.length === 0) {
    return `<div class="res-section">
      <div class="res-section-head">
        <span class="res-section-name">原始材料线索</span>
        <span class="res-section-count">0 条</span>
        <span class="res-section-hint">细查会额外扫 raw/ 的标题、路径和摘录</span>
      </div>
      <p class="muted res-section-empty">（未找到可提示入库的原始材料）</p>
    </div>`
  }
  const cards = items.map((x, i) => renderRawDocCard(x, tokens, startRank + i)).join('')
  return `<div class="res-section">
    <div class="res-section-head">
      <span class="res-section-name">原始材料线索</span>
      <span class="res-section-count">${items.length} 条</span>
      <span class="res-section-hint">仅作线索，不直接暴露 raw 全文</span>
    </div>
    ${cards}
  </div>`
}

function renderAssetCard(item, tokens, rank) {
  const a = item.asset
  // wiki_page 跳目标页（cloud_url 为 mock 时是 local://, 真接口接通后是企业云链接）
  const wikiHref = a.wiki_page ? `#/page/${encodeURIComponent(a.wiki_page)}` : ''
  const wikiTitle = a.wiki_page ? a.wiki_page.split('/').pop().replace(/\.md$/, '') : '—'
  const cloudHref = a.cloud_url || ''
  const cloudIsLocal = cloudHref.startsWith('local://')
  const altSafe = a.alt || '（无图说）'
  const reasonLine = (item.reasons && item.reasons.length)
    ? `<div class="res-reasons">${item.reasons.map((r) => esc(r)).join(' · ')}</div>`
    : ''
  // OCR 摘录：取命中片段，不展开全文（schema/assets.md §7）
  const snippet = snippetAround(a.ocr_text || a.context_before || '', tokens)
  const cloudLabel = cloudIsLocal ? '本地占位 ↗' : '打开图片 ↗'
  return `<div class="res-card asset-card">
    <div class="res-rank">${rank}</div>
    <div>
      <div class="res-head-row">
        <div class="res-title">${highlight(altSafe, tokens)}</div>
        <span class="res-path-chip path-D-asset">${esc(pathLabel('D-asset'))}</span>
      </div>
      <div class="res-meta">
        ${a.wiki_page ? `<span>↘ 在 <a href="${wikiHref}">「${esc(wikiTitle)}」</a></span>` : ''}
        ${a.captured_at ? '<span class="dot">·</span>' + esc(String(a.captured_at).slice(0, 10)) : ''}
      </div>
      ${reasonLine}
      ${snippet ? `<p class="res-excerpt">${highlight(snippet, tokens)}</p>` : ''}
      <div class="res-actions">
        ${cloudHref ? `<a href="${esc(cloudHref)}" target="_blank" rel="noreferrer">${cloudLabel}</a>` : '<span class="muted">未上传</span>'}
      </div>
    </div>
  </div>`
}

function renderAssetSearchSection(items, tokens, startRank) {
  if (items.length === 0) {
    return `<div class="res-section">
      <div class="res-section-head">
        <span class="res-section-name">图里找到的</span>
        <span class="res-section-count">0 条</span>
        <span class="res-section-hint">细查会扫图前后正文 + 图里 OCR 文字</span>
      </div>
      <p class="muted res-section-empty">（未在图片索引里命中关键词）</p>
    </div>`
  }
  const cards = items.map((x, i) => renderAssetCard(x, tokens, startRank + i)).join('')
  return `<div class="res-section">
    <div class="res-section-head">
      <span class="res-section-name">图里找到的</span>
      <span class="res-section-count">${items.length} 条</span>
      <span class="res-section-hint">命中图前后 150 字邻近文本或图里 OCR 文字</span>
    </div>
    ${cards}
  </div>`
}

function renderTracePath(name, pathKey, items) {
  const n = items.length
  const top = items.slice(0, 3)
  const top3Html = top.length === 0
    ? '<p class="muted trace-empty">无命中</p>'
    : `<ul class="trace-list">${top.map((x) => {
        const anchorQS = x.sectionAnchor ? `?a=${encodeURIComponent(x.sectionAnchor)}` : ''
        const href = `#/page/${encodeURIComponent(x.page.path)}${anchorQS}`
        return `
        <li>
          <a class="trace-title" href="${href}">${esc(x.page.title)}${x.sectionHeading ? ` <span class="trace-sec">›「${esc(x.sectionHeading)}」</span>` : ''}</a>
          <span class="trace-reason">${esc((x.reasons && x.reasons[0]) || '')}</span>
        </li>`
      }).join('')}</ul>`
  const more = n > 3 ? `<p class="muted trace-more">… 还有 ${n - 3} 条（见左侧结果列表）</p>` : ''
  return `<div class="trace-block">
    <div class="trace-head">
      <span class="trace-badge path-${pathKey}">${esc(name)}</span>
      <span class="trace-count">${n} 条</span>
    </div>
    ${top3Html}
    ${more}
  </div>`
}

function renderTraceRaw(items) {
  const n = items.length
  const top = items.slice(0, 3)
  const top3Html = top.length === 0
    ? '<p class="muted trace-empty">无命中</p>'
    : `<ul class="trace-list">${top.map((x) => `
        <li>
          <span class="trace-title">${esc(x.doc.title)}</span>
          <span class="trace-reason">${esc((x.reasons && x.reasons[0]) || x.doc.path)}</span>
        </li>`).join('')}</ul>`
  const more = n > 3 ? `<p class="muted trace-more">… 还有 ${n - 3} 条 raw 线索</p>` : ''
  return `<div class="trace-block">
    <div class="trace-head">
      <span class="trace-badge path-D">路 D · 原始材料</span>
      <span class="trace-count">${n} 条</span>
    </div>
    ${top3Html}
    ${more}
  </div>`
}

function renderTraceAssets(items) {
  const n = items.length
  const top = items.slice(0, 3)
  const top3Html = top.length === 0
    ? '<p class="muted trace-empty">无命中</p>'
    : `<ul class="trace-list">${top.map((x) => `
        <li>
          <span class="trace-title">${esc(x.asset.alt || '（无图说）')}</span>
          <span class="trace-reason">${esc((x.reasons && x.reasons[0]) || (x.asset.wiki_page || ''))}</span>
        </li>`).join('')}</ul>`
  const more = n > 3 ? `<p class="muted trace-more">… 还有 ${n - 3} 条图片线索</p>` : ''
  return `<div class="trace-block">
    <div class="trace-head">
      <span class="trace-badge path-D-asset">路 D · 图里找到的</span>
      <span class="trace-count">${n} 条</span>
    </div>
    ${top3Html}
    ${more}
  </div>`
}

function renderTraceDrops(drops) {
  const chips = []
  if (drops.type) chips.push(`<span class="drop-chip drop-type">类别筛掉 ${drops.type}</span>`)
  if (drops.time) chips.push(`<span class="drop-chip drop-time">时间筛掉 ${drops.time}</span>`)
  if (drops.vis) chips.push(`<span class="drop-chip drop-vis">可见性筛掉 ${drops.vis}</span>`)
  if (chips.length === 0) {
    return `<div class="trace-drops">
      <span class="trace-badge muted">过滤</span>
      <p class="muted trace-drops-empty">当前筛选未排除任何命中。</p>
    </div>`
  }
  return `<div class="trace-drops">
    <span class="trace-badge muted">过滤（${drops.total} 条里去掉）</span>
    <div class="drop-chips">${chips.join('')}</div>
    <p class="muted trace-note">可见性相关的条目不泄露标题；如需查阅请联系管理员。</p>
  </div>`
}

function renderSearch(data, params) {
  const { pages: allPages } = data
  const rawDocs = data.rawDocs || []
  const assets = data.assets || []
  const tenantConfig = data.tenantConfig || {}
  const q = (params.get('q') || '').trim()
  const mode = params.get('mode') || 'quick'
  const filters = {
    type: params.get('type') || 'all',
    vis: params.get('vis') || 'all',
    time: params.get('time') || 'all',
  }
  const sort = params.get('sort') || 'relevance'

  const pool = allPages.filter((p) => p.path !== 'wiki/log.md')
  const searchPool = mode === 'deep'
    ? pool
    : pool.filter((p) => !p.cold_storage && Number(p.depth || 99) <= 3)
  const tokens = q.toLowerCase().split(/\s+/).map((s) => s.trim()).filter(Boolean)

  const count = (pages, pred) => pages.filter(pred).length
  const typeOpts = [
    { value: 'all', label: '全部', count: pool.length },
  ]
  const typeSeen = new Set()
  for (const p of pool) {
    if (!p.type || typeSeen.has(p.type)) continue
    typeSeen.add(p.type)
    typeOpts.push({ value: p.type, label: typeLabel(p.type), count: count(pool, (q) => q.type === p.type) })
  }

  const timeOpts = [
    { value: 'all', label: '全部', count: pool.length },
    { value: '30', label: '近 30 天', count: count(pool, (q) => { const d = daysSinceIso(q.last_accessed || q.published_at); return d != null && d <= 30 }) },
    { value: '90', label: '近 90 天', count: count(pool, (q) => { const d = daysSinceIso(q.last_accessed || q.published_at); return d != null && d <= 90 }) },
    { value: 'old', label: '更早', count: count(pool, (q) => { const d = daysSinceIso(q.last_accessed || q.published_at); return d != null && d > 90 }) },
  ]

  const visValues = new Set()
  for (const p of pool) if (p.visibility) visValues.add(p.visibility)
  const visOpts = [{ value: 'all', label: '全部', count: pool.length }]
  for (const v of visValues) {
    visOpts.push({ value: v, label: visibilityLabel(v), count: count(pool, (q) => q.visibility === v) })
  }

  // 三路召回先跑（每条带 reasons），再用筛选裁。这样右栏"这是怎么找到的"能区分"召回口径"与"过滤掉"
  const rawRet = tokens.length === 0 ? { literal: [], tagCo: [], backlink: [] } : runRetrieval(searchPool, tokens)
  const rawDocRet = mode === 'deep' && tokens.length > 0 ? runRawRetrieval(rawDocs, tokens) : []
  const assetRet = mode === 'deep' && tokens.length > 0 ? runAssetRetrieval(assets, tokens) : []
  const drops = computeFilterDrops(rawRet, filters)
  const retrieval = {
    literal: filterSortItems(rawRet.literal, filters, sort),
    tagCo: filterSortItems(rawRet.tagCo, filters, sort),
    backlink: filterSortItems(rawRet.backlink, filters, sort),
  }
  const total = retrieval.literal.length + retrieval.tagCo.length + retrieval.backlink.length + rawDocRet.length + assetRet.length

  const deepStub = mode === 'deep'
    ? `<div class="deep-stub">
        <strong>细查</strong> 已接通 POC：除 wiki 三路召回外，会额外扫 <code>raw/</code> 的原始材料线索，并扫
        wiki 资产索引里图前后正文 + 图里 OCR 文字（P14a / ADR-022）。
        当前不直接展开 raw 全文；需要正式入库时走 proposal / ingest。
      </div>`
    : ''

  const placeholderHint = (() => {
    const raw = String(tenantConfig.search_placeholder || '').trim()
    if (!raw) return '<code>关键词 1</code>、<code>关键词 2</code>'
    return raw.split(/\s*·\s*|\s*,\s*/).filter(Boolean).map((s) => `<code>${esc(s)}</code>`).join('、')
  })()
  const emptyPrompt = q
    ? ''
    : `<div class="search-empty-prompt">
        <p class="muted">输入关键词后按 Enter（例：${placeholderHint}）。</p>
        <p class="muted">检索范围：馆内 ${searchPool.length} 页（不含 log.md）${mode === 'deep' ? ` + raw 线索 ${rawDocs.length} 份 + 图片索引 ${assets.length} 张` : ''}。左栏筛选可先行收窄。</p>
      </div>`

  const noHitPrompt = q && total === 0
    ? `<div class="search-empty-prompt">
        <p class="muted">没命中任何页。可尝试改短关键词 / 清空左栏筛选。</p>
      </div>`
    : ''

  const sortChip = (value, label) =>
    `<a class="sort-chip${sort === value ? ' active' : ''}" href="${buildSearchUrl({ sort: value })}">${esc(label)}</a>`

  const modeTab = (value, label) =>
    `<a class="mode-tab${mode === value ? ' active' : ''}" href="${buildSearchUrl({ mode: value })}">${esc(label)}</a>`

  return `<div class="layout-search">
    <section class="search-hero">
      <div class="search-kicker"><span class="cat">Search · 查询</span></div>
      <form class="search-row" id="searchForm">
        <div class="search-box">
          <input id="searchInput" type="text" value="${esc(q)}" placeholder="写下你想问的…" autocomplete="off" />
          <span class="sk">⏎</span>
        </div>
        <div class="mode-switch" role="tablist">
          ${modeTab('quick', '快答')}
          ${modeTab('deep', '细查')}
        </div>
      </form>
      <div class="mode-hint">
        <strong>快答</strong>一下给答案
        <span class="divider">·</span>
        <strong>细查</strong>慢一点，会多扫 raw/ 原始材料线索
      </div>
    </section>

    ${deepStub}

    <section class="results">
      <aside class="filter-panel">
        ${renderFilterGroup('类别', typeOpts, filters.type, 'type')}
        ${renderFilterGroup('时间', timeOpts, filters.time, 'time')}
        ${renderFilterGroup('谁能看', visOpts, filters.vis, 'vis')}
        <a class="filter-clear" href="${buildSearchUrl({ type: 'all', vis: 'all', time: 'all' })}">清空筛选</a>
      </aside>

      <div>
        <div class="results-head">
          <div class="results-count"><span class="num">${total}</span> 条结果${q ? ' · ' + esc(q) : ''}</div>
          <div class="results-sort">
            ${sortChip('relevance', '按相关度')}
            ${sortChip('heat', '常被看的先')}
            ${sortChip('time', '按时间 ↓')}
          </div>
        </div>
        ${emptyPrompt}
        ${noHitPrompt}
        ${tokens.length > 0 ? renderSearchSection('按字面找到的', retrieval.literal.length, '标题或正文里直接出现了关键词', retrieval.literal, tokens, 1) : ''}
        ${tokens.length > 0 ? renderSearchSection('话题相关的', retrieval.tagCo.length, '没直接出现关键词，但共享相同的话题标签', retrieval.tagCo, tokens, retrieval.literal.length + 1) : ''}
        ${tokens.length > 0 ? renderSearchSection('被引用到的', retrieval.backlink.length, '其他相关页在正文里明确引用了这一页', retrieval.backlink, tokens, retrieval.literal.length + retrieval.tagCo.length + 1) : ''}
        ${mode === 'deep' && tokens.length > 0 ? renderRawSearchSection(rawDocRet, tokens, retrieval.literal.length + retrieval.tagCo.length + retrieval.backlink.length + 1) : ''}
        ${mode === 'deep' && tokens.length > 0 ? renderAssetSearchSection(assetRet, tokens, retrieval.literal.length + retrieval.tagCo.length + retrieval.backlink.length + rawDocRet.length + 1) : ''}
      </div>

      <aside class="trace-side">
        <div class="trace-panel">
          <span class="tag">这是怎么找到的</span>
          ${renderTracePath('路 A · 按字面', 'A', retrieval.literal)}
          ${renderTracePath('路 B · 话题相关', 'B', retrieval.tagCo)}
          ${renderTracePath('路 C · 被引用', 'C', retrieval.backlink)}
          ${mode === 'deep' ? renderTraceRaw(rawDocRet) : ''}
          ${mode === 'deep' ? renderTraceAssets(assetRet) : ''}
          ${renderTraceDrops(drops)}
          <p class="muted trace-footnote">${mode === 'deep' ? '细查会把 raw 作为线索 + 扫图前后正文 / OCR；正式回答仍需 wiki 化与段落级引用 gate。' : '快答只扫 wiki 热/浅候选；需要翻 raw 线索 + 图片索引请切到细查。'}</p>
        </div>
      </aside>
    </section>
  </div>`
}

function bindSearchForm() {
  const form = document.getElementById('searchForm')
  const input = document.getElementById('searchInput')
  if (!form || !input) return
  form.addEventListener('submit', (e) => {
    e.preventDefault()
    const v = input.value.trim()
    location.hash = buildSearchUrl({ q: v })
  })
  // 首次进入搜索页自动 focus
  if (!input.value) input.focus()
}

// ===== Review queue =====

const PROPOSAL_KIND_LABEL = {
  'new-ingest': '新知识',
  correction: '纠错',
}

const PROPOSAL_STATUS_LABEL = {
  pending: '待审',
  approved: '已并入',
  rejected: '已驳回',
}

const PROPOSER_ROLE_LABEL = {
  member: '成员',
  'content-steward': '内容管家',
  admin: '管理员',
}

function buildReviewUrl(patch) {
  const current = parseHash()
  const params = current.name === 'review' ? new URLSearchParams(current.params) : new URLSearchParams()
  for (const [k, v] of Object.entries(patch)) {
    if (v == null || v === '' || v === 'all') params.delete(k)
    else params.set(k, v)
  }
  const qs = params.toString()
  return `#/review${qs ? '?' + qs : ''}`
}

function renderReviewFilterGroup(title, items, activeKey, paramKey) {
  const itemsHtml = items
    .map((it) => {
      const on = it.value === activeKey
      const href = buildReviewUrl({ [paramKey]: it.value })
      return `<a class="filter-item${on ? ' on' : ''}" href="${href}">
        <span class="fi-dot"></span>
        <span class="fi-label">${esc(it.label)}</span>
        <span class="fi-count">${it.count}</span>
      </a>`
    })
    .join('')
  return `<div class="filter-group">
    <h4>${esc(title)}</h4>
    ${itemsHtml}
  </div>`
}

const REJECTION_REASONS = [
  { value: 'evidence-insufficient', label: '证据不足' },
  { value: 'conflicts-existing', label: '与既有知识冲突' },
  { value: 'out-of-scope', label: '范围外' },
  { value: 'duplicate', label: '重复提案' },
  { value: 'other', label: '其他（写 note 说明）' },
]

function renderProposalCard(p) {
  const kindLabel = PROPOSAL_KIND_LABEL[p.proposal_kind] || p.proposal_kind || '—'
  const statusLabel = PROPOSAL_STATUS_LABEL[p.status] || p.status || '—'
  const roleLabel = PROPOSER_ROLE_LABEL[p.proposer_role] || p.proposer_role || '—'
  const targetLink = p.target_page
    ? `<a href="#/page/${encodeURIComponent(p.target_page)}">${esc(p.target_page)}</a>`
    : `<span class="muted">（新增页，暂无 target）</span>`
  const archivedTag = p.archived ? '<span class="rq-tag moss">已归档</span>' : ''
  const rail = p.status === 'pending' ? 'wine' : p.status === 'approved' ? 'moss' : p.status === 'rejected' ? 'amber' : ''
  const excerpt = p.body_excerpt ? `<pre class="rq-body-excerpt">${esc(p.body_excerpt)}${p.body_length > p.body_excerpt.length ? '…' : ''}</pre>` : ''
  const rawHref = proposalRawUrl(p.path)
  const rejectedInfo = p.status === 'rejected' && p.rejected_reason
    ? `<div class="rq-rejected-info"><span class="rq-rejected-label">驳回理由</span> <code>${esc(p.rejected_reason)}</code>${p.rejected_note ? ` · ${esc(p.rejected_note)}` : ''}</div>`
    : ''
  const currentRole = getCurrentRole()
  const reviewUi = p.status === 'pending' && canReview(currentRole)
    ? `<div class="rq-review-ui" data-path="${esc(p.path)}" data-mtime="${p.mtime_ms}">
        <button class="rq-btn rq-btn-approve" data-action="approve">通过</button>
        <button class="rq-btn rq-btn-reject-open" data-action="reject-open">驳回…</button>
        <button class="rq-btn rq-btn-draft" data-action="draft-open" title="LLM 用 wiki 召回 + raw 命中作上下文按 page-template 出草稿；写入 raw/inbox 走正常 ingest">生成草稿</button>
        <form class="rq-reject-form" hidden>
          <label>原因
            <select name="reason" required>
              <option value="">—</option>
              ${REJECTION_REASONS.map((r) => `<option value="${r.value}">${esc(r.label)}</option>`).join('')}
            </select>
          </label>
          <label>备注（可选）
            <input type="text" name="note" maxlength="140" placeholder="给提案人的反馈" />
          </label>
          <button type="submit" class="rq-btn">确认驳回</button>
          <button type="button" class="rq-btn rq-btn-cancel" data-action="reject-cancel">取消</button>
        </form>
        <div class="rq-draft-pane" hidden>
          <div class="rq-draft-controls">
            <label>模板
              <select data-action="draft-template">
                <option value="">自动推断</option>
                <option value="product-spec">product-spec</option>
                <option value="market-digest">market-digest</option>
                <option value="meeting-notes">meeting-notes</option>
                <option value="product">product</option>
                <option value="competitor">competitor</option>
              </select>
            </label>
            <button type="button" class="rq-btn" data-action="draft-regenerate">重新生成</button>
            <button type="button" class="rq-btn rq-btn-cancel" data-action="draft-cancel">关闭</button>
          </div>
          <p class="rq-draft-status muted">点击「重新生成」开始（LLM 调用约 10-30 秒）。</p>
          <pre class="rq-draft-md" hidden></pre>
          <div class="rq-draft-cites mono muted" hidden></div>
          <button type="button" class="rq-btn rq-btn-write-raw" data-action="draft-write-raw" hidden>✓ 写入 raw inbox</button>
          <p class="rq-draft-err" hidden></p>
          <p class="rq-draft-done" hidden></p>
        </div>
        <p class="rq-review-err" hidden></p>
      </div>`
    : p.status === 'pending'
      ? `<p class="rq-review-note muted">切身份为「管理员」或「内容管家」后可审批</p>`
      : ''
  return `<div class="rq-card ${rail}">
    <div class="rq-rail"></div>
    <div class="rq-body">
      <div class="rq-head">
        <span class="rq-kind rq-tag ${p.proposal_kind || ''}">${esc(kindLabel)}</span>
        <span class="rq-status rq-tag ${p.status || ''}">${esc(statusLabel)}</span>
        ${archivedTag}
        <span class="rq-dead soft">${esc(p.submitted_at || '—')}</span>
      </div>
      <div class="rq-target-row">
        <span class="rq-target-label">目标页</span>
        <span class="rq-target">${targetLink}</span>
      </div>
      ${excerpt}
      ${rejectedInfo}
      <div class="rq-foot">
        <span class="rq-submitter">提案人 <code>${esc(p.proposer_id || '—')}</code> · ${esc(roleLabel)}${p.owner_scope ? ' · 归属 ' + esc(p.owner_scope) : ''} · <code>${esc(p.path)}</code></span>
        <div class="rq-actions">
          <a class="rq-btn" href="${rawHref}" target="_blank" rel="noreferrer">打开原文 ↗</a>
        </div>
      </div>
      ${reviewUi}
    </div>
  </div>`
}

function renderReview(data, params) {
  const proposals = data.proposals || []
  const filters = {
    kind: params.get('kind') || 'all',
    status: params.get('status') || 'all',
    role: params.get('role') || 'all',
  }

  const matches = (p) =>
    (filters.kind === 'all' || p.proposal_kind === filters.kind) &&
    (filters.status === 'all' || p.status === filters.status) &&
    (filters.role === 'all' || p.proposer_role === filters.role)

  const pool = proposals.filter(matches)
  const count = (pred) => proposals.filter(pred).length

  const kindOpts = [
    { value: 'all', label: '全部', count: proposals.length },
    { value: 'correction', label: '纠错', count: count((p) => p.proposal_kind === 'correction') },
    { value: 'new-ingest', label: '新知识', count: count((p) => p.proposal_kind === 'new-ingest') },
  ]
  const statusOpts = [
    { value: 'all', label: '全部', count: proposals.length },
    { value: 'pending', label: '待审', count: count((p) => p.status === 'pending') },
    { value: 'approved', label: '已并入', count: count((p) => p.status === 'approved') },
    { value: 'rejected', label: '已驳回', count: count((p) => p.status === 'rejected') },
  ]
  const rolesSeen = new Set()
  for (const p of proposals) if (p.proposer_role) rolesSeen.add(p.proposer_role)
  const roleOpts = [{ value: 'all', label: '全部', count: proposals.length }]
  for (const r of rolesSeen) {
    roleOpts.push({ value: r, label: PROPOSER_ROLE_LABEL[r] || r, count: count((p) => p.proposer_role === r) })
  }

  // 分段：pending / approved / rejected
  const byStatus = {
    pending: pool.filter((p) => p.status === 'pending'),
    approved: pool.filter((p) => p.status === 'approved'),
    rejected: pool.filter((p) => p.status === 'rejected'),
  }

  const renderSection = (label, hint, items) => {
    if (items.length === 0) {
      return `<div class="res-section">
        <div class="res-section-head">
          <span class="res-section-name">${esc(label)}</span>
          <span class="res-section-count">0 条</span>
          <span class="res-section-hint">${esc(hint)}</span>
        </div>
        <p class="muted res-section-empty">（本段无）</p>
      </div>`
    }
    const cards = items.map((p) => renderProposalCard(p)).join('')
    return `<div class="res-section">
      <div class="res-section-head">
        <span class="res-section-name">${esc(label)}</span>
        <span class="res-section-count">${items.length} 条</span>
        <span class="res-section-hint">${esc(hint)}</span>
      </div>
      ${cards}
    </div>`
  }

  const pendingCount = proposals.filter((p) => p.status === 'pending').length
  const approvedCount = proposals.filter((p) => p.status === 'approved').length
  const rejectedCount = proposals.filter((p) => p.status === 'rejected').length

  return `<div class="layout-search">
    <section class="page-head">
      <div class="search-kicker"><span class="cat">Review · 审核台</span></div>
      <h1 class="page-title">待你过目的修订</h1>
      <p class="page-subtitle">成员提交的改动先停在这里，由你决定要不要并进正文。写入走 ADR-015（异步 + mtime 乐观锁）；身份鉴权 M4 切演示账号后启用。</p>

      <div class="stats-strip">
        <div class="stat-cell">
          <span class="s-label">待审</span>
          <span class="s-value wine">${pendingCount}</span>
          <span class="s-hint">待 admin / content-steward 处理</span>
        </div>
        <div class="stat-cell">
          <span class="s-label">今日到期</span>
          <span class="s-value amber">—</span>
          <span class="s-hint">SLA 规则待定义（runtime-params §1.5）</span>
        </div>
        <div class="stat-cell">
          <span class="s-label">已驳回</span>
          <span class="s-value">${rejectedCount}</span>
          <span class="s-hint">说明理由会返回给提案人</span>
        </div>
        <div class="stat-cell">
          <span class="s-label">已并入</span>
          <span class="s-value moss">${approvedCount}</span>
          <span class="s-hint">走正常 ingest 管道入库</span>
        </div>
      </div>
    </section>

    <section class="results">
      <aside class="filter-panel">
        ${renderReviewFilterGroup('类别', kindOpts, filters.kind, 'kind')}
        ${renderReviewFilterGroup('状态', statusOpts, filters.status, 'status')}
        ${renderReviewFilterGroup('提案人角色', roleOpts, filters.role, 'role')}
        <a class="filter-clear" href="${buildReviewUrl({ kind: 'all', status: 'all', role: 'all' })}">清空筛选</a>
      </aside>

      <div>
        <div class="results-head">
          <div class="results-count"><span class="num">${pool.length}</span> 条提案（筛选后）</div>
        </div>
        ${proposals.length === 0 ? '<div class="search-empty-prompt"><p class="muted">目前没有任何提案。成员通过 query 过程中的「标好答案」入口会落在这里。</p></div>' : ''}
        ${renderSection('待审', '等待 admin / content-steward 决定是否并入', byStatus.pending)}
        ${renderSection('已并入', '走正常 ingest 管道生成 wiki 页', byStatus.approved)}
        ${renderSection('已驳回', '驳回的提案会归档到 rejected/ 保留审计', byStatus.rejected)}
      </div>

      <aside class="trace-side">
        <div class="side-placeholder">
          <span class="tag">相关规范</span>
          <ul>
            <li>接收方矩阵 <code>lint.md §4</code></li>
            <li>Pending SLA 三档 <code>lint.md §2.k</code></li>
            <li>升级阈值 <code>runtime-params §1.5</code></li>
            <li>提案契约 <code>raw/inbox/proposals/README.md</code></li>
          </ul>
          <p class="muted" style="margin-top:10px;font-size:0.7rem;">超 7 天 → 升给管理员；超 14 天 → 自动退回提案人补证据后重提。</p>
        </div>
      </aside>
    </section>
  </div>`
}

async function postReview(action, payload) {
  const url = `/__api/proposals/${action}`
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const body = await r.json().catch(() => ({}))
  return { ok: r.ok, status: r.status, body }
}

function bindReviewActions() {
  const container = document.querySelector('.layout-search')
  if (!container) return
  container.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-action]')
    if (!btn) return
    const ui = btn.closest('.rq-review-ui')
    if (!ui) return
    const action = btn.dataset.action
    const path = ui.dataset.path
    const mtimeMs = Number(ui.dataset.mtime)
    const errEl = ui.querySelector('.rq-review-err')
    const form = ui.querySelector('.rq-reject-form')

    if (action === 'approve') {
      const role = getCurrentRole()
      if (!canReview(role)) {
        showErr(errEl, '当前身份无审批权限')
        return
      }
      btn.disabled = true
      const { ok, status, body } = await postReview('approve', {
        path,
        mtime_ms: mtimeMs,
        reviewer_role: role,
        reviewer_id: ROLE_ID_MAP[role],
      })
      if (ok) {
        route()
      } else {
        btn.disabled = false
        showErr(errEl, `通过失败（${status}）：${body.error || '未知错误'}`)
      }
      return
    }

    if (action === 'reject-open') {
      form.hidden = false
      btn.hidden = true
      return
    }

    if (action === 'reject-cancel') {
      form.hidden = true
      ui.querySelector('[data-action="reject-open"]').hidden = false
      errEl.hidden = true
      return
    }

    if (action === 'draft-open') {
      const pane = ui.querySelector('.rq-draft-pane')
      const openBtn = ui.querySelector('[data-action="draft-open"]')
      if (pane) pane.hidden = false
      if (openBtn) openBtn.hidden = true
      await runDraft(ui)
      return
    }

    if (action === 'draft-regenerate') {
      await runDraft(ui)
      return
    }

    if (action === 'draft-cancel') {
      const pane = ui.querySelector('.rq-draft-pane')
      const openBtn = ui.querySelector('[data-action="draft-open"]')
      if (pane) pane.hidden = true
      if (openBtn) openBtn.hidden = false
      return
    }

    if (action === 'draft-write-raw') {
      await writeDraftToRaw(ui)
      return
    }
  })

  container.addEventListener('submit', async (e) => {
    const form = e.target.closest('.rq-reject-form')
    if (!form) return
    e.preventDefault()
    const ui = form.closest('.rq-review-ui')
    const path = ui.dataset.path
    const mtimeMs = Number(ui.dataset.mtime)
    const errEl = ui.querySelector('.rq-review-err')
    const role = getCurrentRole()
    if (!canReview(role)) {
      showErr(errEl, '当前身份无审批权限')
      return
    }
    const reason = form.reason.value
    const note = form.note.value.trim()
    if (!reason) {
      showErr(errEl, '请选择驳回理由')
      return
    }
    const submitBtn = form.querySelector('button[type="submit"]')
    submitBtn.disabled = true
    const { ok, status, body } = await postReview('reject', {
      path,
      mtime_ms: mtimeMs,
      reviewer_role: role,
      reviewer_id: ROLE_ID_MAP[role],
      reason,
      note: note || undefined,
    })
    if (ok) {
      route()
    } else {
      submitBtn.disabled = false
      showErr(errEl, `驳回失败（${status}）：${body.error || '未知错误'}`)
    }
  })
}

function showErr(el, msg) {
  if (!el) return
  el.textContent = msg
  el.hidden = false
}

/**
 * v2.39 — proposal 审核 一键生成草稿
 * runDraft：POST /__api/proposals/draft → 填充 .rq-draft-md / .rq-draft-cites / 显示「写入 raw inbox」按钮
 * writeDraftToRaw：POST /__api/proposals/draft-to-raw → 显示 next_hint + #/inbox 链接
 */
async function runDraft(ui) {
  const path = ui.dataset.path
  const pane = ui.querySelector('.rq-draft-pane')
  if (!pane) return
  const role = getCurrentRole()
  const errEl = pane.querySelector('.rq-draft-err')
  const doneEl = pane.querySelector('.rq-draft-done')
  const statusEl = pane.querySelector('.rq-draft-status')
  const mdEl = pane.querySelector('.rq-draft-md')
  const citesEl = pane.querySelector('.rq-draft-cites')
  const writeBtn = pane.querySelector('[data-action="draft-write-raw"]')
  const tplSelect = pane.querySelector('[data-action="draft-template"]')
  const regenBtn = pane.querySelector('[data-action="draft-regenerate"]')
  if (errEl) errEl.hidden = true
  if (doneEl) doneEl.hidden = true
  if (writeBtn) writeBtn.hidden = true
  if (!canReview(role)) {
    if (errEl) showErr(errEl, '当前身份无审批权限')
    return
  }
  if (regenBtn) regenBtn.disabled = true
  if (statusEl) {
    statusEl.textContent = 'LLM 正在生成草稿…'
    statusEl.hidden = false
  }
  try {
    const r = await fetch(proposalDraftUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        proposal_path: path,
        template: tplSelect && tplSelect.value ? tplSelect.value : undefined,
        reviewer_role: role,
        reviewer_id: ROLE_ID_MAP[role],
      }),
    })
    const body = await r.json().catch(() => ({}))
    if (!r.ok) {
      if (errEl) showErr(errEl, `生成失败（${r.status}）：${body.error || '未知错误'}${body.hint ? ' — ' + body.hint : ''}`)
      if (statusEl) statusEl.hidden = true
      return
    }
    pane.dataset.draftMd = body.draft_md || ''
    pane.dataset.template = body.template || ''
    if (mdEl) {
      mdEl.textContent = body.draft_md || ''
      mdEl.hidden = false
    }
    if (citesEl) {
      const wikiBlock = (body.used_wiki_citations || []).map((c) => `wiki: ${c.path}${c.title ? ' · ' + c.title : ''}`).join('\n')
      const rawBlock = (body.used_raw_matches || []).map((r) => `raw: ${r.path}${r.title ? ' · ' + r.title : ''}`).join('\n')
      const lines = []
      if (wikiBlock) lines.push(wikiBlock)
      if (rawBlock) lines.push(rawBlock)
      citesEl.textContent = lines.length ? lines.join('\n') : '（无 wiki / raw 命中，全文走提案人主张）'
      citesEl.hidden = false
    }
    if (statusEl) {
      const noteParts = [`模板：${body.template}`, `模型：${body.model}`, `finish: ${body.finish_reason}`]
      if (body.draft_path) noteParts.push(`留档：${body.draft_path}`)
      statusEl.textContent = noteParts.join(' · ')
    }
    if (tplSelect && body.template && tplSelect.value !== body.template) tplSelect.value = body.template
    if (writeBtn) writeBtn.hidden = false
  } catch (e) {
    if (errEl) showErr(errEl, `生成失败：${e.message}`)
    if (statusEl) statusEl.hidden = true
  } finally {
    if (regenBtn) regenBtn.disabled = false
  }
}

async function writeDraftToRaw(ui) {
  const path = ui.dataset.path
  const pane = ui.querySelector('.rq-draft-pane')
  if (!pane) return
  const role = getCurrentRole()
  const errEl = pane.querySelector('.rq-draft-err')
  const doneEl = pane.querySelector('.rq-draft-done')
  const writeBtn = pane.querySelector('[data-action="draft-write-raw"]')
  if (errEl) errEl.hidden = true
  if (doneEl) doneEl.hidden = true
  if (!canReview(role)) {
    if (errEl) showErr(errEl, '当前身份无审批权限')
    return
  }
  const draftMd = pane.dataset.draftMd
  const template = pane.dataset.template
  if (!draftMd || !template) {
    if (errEl) showErr(errEl, '尚未生成草稿，先点「重新生成」')
    return
  }
  if (writeBtn) writeBtn.disabled = true
  try {
    const r = await fetch(proposalDraftToRawUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        proposal_path: path,
        draft_md: draftMd,
        template,
        reviewer_role: role,
        reviewer_id: ROLE_ID_MAP[role],
      }),
    })
    const body = await r.json().catch(() => ({}))
    if (!r.ok) {
      if (errEl) showErr(errEl, `写入失败（${r.status}）：${body.error || '未知错误'}`)
      if (writeBtn) writeBtn.disabled = false
      return
    }
    if (doneEl) {
      doneEl.innerHTML = `${esc(body.next_hint || '已写入 raw/inbox。')} <code>${esc(body.raw_path || '')}</code> · <a href="#/inbox">去 #/inbox 触发 ingest ↗</a>`
      doneEl.hidden = false
    }
    if (writeBtn) writeBtn.hidden = true
  } catch (e) {
    if (errEl) showErr(errEl, `写入失败：${e.message}`)
    if (writeBtn) writeBtn.disabled = false
  }
}

/**
 * #/inbox 采集→入库面板：列 tenant raw inbox 顶层 markdown，每条带"入库"按钮。
 * 入库后端走 tools/ingest/run.mjs（deterministic v0），仅支持 market-digest。
 * 复杂类型需走 deepseek-run.mjs 或人工，本面板暂只挂 deterministic 通道。
 */
function renderInbox(data) {
  const docs = data.docs || []
  const tenantId = data.tenant_id || ''
  const total = docs.length
  const ingested = docs.filter((d) => d.ingested).length
  const pending = total - ingested

  const cards = docs.map((d) => {
    const cls = d.ingested ? 'rq-card moss' : (d.ready ? 'rq-card amber' : 'rq-card')
    const tag = d.ingested
      ? '<span class="rq-tag approved">已入库</span>'
      : d.ready
        ? '<span class="rq-tag new-ingest">待入库</span>'
        : '<span class="rq-tag pending">缺 frontmatter</span>'
    const meta = []
    if (d.captured_at) meta.push(`采集 ${esc(String(d.captured_at).slice(0, 16).replace('T', ' '))}`)
    if (d.published_at) meta.push(`原文 ${esc(String(d.published_at).slice(0, 10))}`)
    if (d.publisher) meta.push(esc(d.publisher))
    if (d.clipper) meta.push(`<code>${esc(d.clipper)}</code>`)
    if (typeof d.bytes === 'number') meta.push(`${(d.bytes / 1024).toFixed(1)} KB`)
    if (d.has_image_inventory) meta.push('🖼 含图清单')
    const sourceLink = d.source_url
      ? `<a href="${esc(d.source_url)}" target="_blank" rel="noopener">原文 ↗</a>`
      : '<span class="muted">原文链接缺</span>'
    const excerpt = d.excerpt
      ? `<div class="rq-body-excerpt">${esc(d.excerpt)}${d.excerpt.length >= 240 ? '…' : ''}</div>`
      : ''
    const actionBtn = d.ingested
      ? '<span class="rq-dead">已入库</span>'
      : d.ready
        ? `<button class="rq-btn rq-btn-approve" data-inbox-ingest data-path="${esc(d.path)}">入库 →</button>`
        : '<span class="rq-dead">需手工补 title 才能入库</span>'

    return `<div class="rq-card ${d.ingested ? 'moss' : (d.ready ? 'amber' : '')}">
      <div class="rq-rail"></div>
      <div class="rq-body" data-path="${esc(d.path)}">
        <div class="rq-head">
          ${tag}
          <span class="rq-target-label">原料</span>
          <code class="mono">${esc(d.path)}</code>
        </div>
        <div class="rq-target-row"><strong>${esc(d.title)}</strong></div>
        <div class="rq-foot" style="margin-top:0; padding-top:6px; border-top:none;">
          ${meta.map((m) => `<span>${m}</span>`).join('<span class="muted"> · </span>')}
        </div>
        ${excerpt}
        <div class="rq-foot">
          <div class="rq-submitter">${sourceLink}</div>
          <div class="rq-actions">
            <a class="rq-btn" href="#" data-inbox-preview data-path="${esc(d.path)}" hidden>查看 raw（待接通）</a>
            ${actionBtn}
          </div>
        </div>
        <div class="rq-review-err" hidden></div>
        <div class="rq-review-note" hidden></div>
      </div>
    </div>`
  }).join('')

  const empty = total === 0
    ? `<div class="search-empty-prompt">
        <p class="muted">${esc(tenantId)} 的 <code>raw/inbox/</code> 还是空的。先用浏览器扩展（<code>clipper/</code>）采一篇网页，或把 markdown 文件直接放进 <code>tenant/${esc(tenantId)}/raw/inbox/</code>。</p>
      </div>`
    : ''

  return `<div class="layout-search">
    <header class="page-head">
      <div class="search-kicker"><span class="cat">采集 → 入库</span> · ${esc(tenantId)}</div>
      <h1 class="page-title">采集 → 入库</h1>
      <p class="page-subtitle">浏览器扩展采来的素材落到这里，等管理员或内容管家点"入库"，写成 wiki 页 + log 记录。</p>
      <div class="stats-strip">
        <div class="stat-cell"><div class="s-label">总数</div><div class="s-value">${total}</div><div class="s-hint">tenant raw/inbox 顶层</div></div>
        <div class="stat-cell"><div class="s-label">待入库</div><div class="s-value amber">${pending}</div><div class="s-hint">点「入库」一键写 wiki</div></div>
        <div class="stat-cell"><div class="s-label">已入库</div><div class="s-value moss">${ingested}</div><div class="s-hint">wiki 页里 source_raw 命中</div></div>
        <div class="stat-cell"><div class="s-label">入库 runner</div><div class="s-value" style="font-size:1rem;font-family:var(--ff-mono)">tools/ingest/run.mjs</div><div class="s-hint">deterministic v0；market-digest only</div></div>
      </div>
    </header>
    ${empty}
    ${cards}
  </div>`
}

/**
 * v2.38：#/health 看板「→ 待补」按钮 → POST /__api/proposals/from-miss-query。
 * 成功后置灰按钮，sessionStorage 标记防同会话重复点（跨会话靠服务端 dedup 拦）。
 * role gate 已在 renderHealth 决定按钮是否渲染；此处再校验一次防 DOM 伪造。
 */
function bindHealthActions() {
  const container = document.querySelector('.health-layout')
  if (!container) return
  // 重启会话清零，但只要 server 端 dedup 在工作，反复点同一条最多触发一次 409
  const SS_KEY = 'llm-wiki-from-miss-converted'
  const converted = new Set(JSON.parse(sessionStorage.getItem(SS_KEY) || '[]'))
  for (const btn of container.querySelectorAll('[data-from-miss]')) {
    const key = btn.dataset.fromMiss === 'no-coverage'
      ? `q:${btn.dataset.queryId || btn.dataset.queryText}`
      : `k:${btn.dataset.token}`
    if (converted.has(key)) {
      btn.disabled = true
      btn.textContent = '已转 →'
    }
  }
  container.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-from-miss]')
    if (!btn) return
    e.preventDefault()
    const role = getCurrentRole()
    if (!canReview(role)) return  // 按钮本应不渲染；防御兜底
    const sourceType = btn.dataset.fromMiss
    const payload = {
      source_type: sourceType,
      reviewer_role: role,
      reviewer_id: ROLE_ID_MAP[role] || 'anonymous',
    }
    if (sourceType === 'no-coverage') {
      payload.query_id = btn.dataset.queryId || ''
      payload.query_text = btn.dataset.queryText || ''
    } else {
      payload.token = btn.dataset.token || ''
    }
    btn.disabled = true
    const original = btn.textContent
    btn.textContent = '提交中…'
    try {
      const r = await fetch(fromMissQueryUrl(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const body = await r.json().catch(() => ({}))
      if (r.ok && body.ok) {
        btn.textContent = '已转 →'
        const key = sourceType === 'no-coverage'
          ? `q:${btn.dataset.queryId || btn.dataset.queryText}`
          : `k:${btn.dataset.token}`
        converted.add(key)
        sessionStorage.setItem(SS_KEY, JSON.stringify([...converted]))
      } else if (r.status === 409) {
        btn.textContent = '已存在'
        btn.title = body.existing ? `已有 pending: ${body.existing}` : '重复提案'
      } else {
        btn.disabled = false
        btn.textContent = original
        alert(`提交失败：${body.error || `HTTP ${r.status}`}`)
      }
    } catch (err) {
      btn.disabled = false
      btn.textContent = original
      alert(`请求异常：${err.message}`)
    }
  })
}

function bindInboxActions() {
  const container = document.querySelector('.layout-search')
  if (!container) return
  container.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-inbox-ingest]')
    if (!btn) return
    e.preventDefault()
    const role = getCurrentRole()
    if (!canReview(role)) {
      const errEl = btn.closest('.rq-body').querySelector('.rq-review-err')
      showErr(errEl, '当前身份无入库权限（需 admin / content-steward）')
      return
    }
    const relPath = btn.dataset.path
    const errEl = btn.closest('.rq-body').querySelector('.rq-review-err')
    const noteEl = btn.closest('.rq-body').querySelector('.rq-review-note')
    btn.disabled = true
    btn.textContent = '入库中…'
    try {
      const r = await fetch(ingestRunUrl(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: relPath, mode: 'deterministic' }),
      })
      const body = await r.json().catch(() => ({}))
      if (r.ok && body.ok) {
        if (noteEl) {
          noteEl.hidden = false
          noteEl.innerHTML = body.wiki_path
            ? `已入库 → <a href="#/page/${encodeURIComponent(body.wiki_path)}">${esc(body.wiki_path)}</a>。3 秒后刷新列表。`
            : '已入库（未捕获 wiki 路径），3 秒后刷新列表。'
        }
        setTimeout(() => route(), 3000)
      } else {
        btn.disabled = false
        btn.textContent = '入库 →'
        const detail = body.error || `HTTP ${r.status}`
        const tail = body.stderr ? `\n${String(body.stderr).slice(-300)}` : (body.stdout ? `\n${String(body.stdout).slice(-300)}` : '')
        showErr(errEl, `入库失败：${detail}${tail}`)
      }
    } catch (err) {
      btn.disabled = false
      btn.textContent = '入库 →'
      showErr(errEl, `入库请求异常：${err.message}`)
    }
  })
}

function scrollToAnchor(params) {
  const a = params && params.get ? params.get('a') : null
  if (!a) return
  requestAnimationFrame(() => {
    const el = document.getElementById(a)
    if (!el) return
    el.scrollIntoView({ behavior: 'smooth', block: 'start' })
    el.classList.add('anchor-flash')
    setTimeout(() => el.classList.remove('anchor-flash'), 2200)
  })
}

function bindPageAnchors() {
  const toc = document.querySelector('.page-toc')
  if (!toc) return
  toc.addEventListener('click', (e) => {
    const link = e.target.closest('a')
    if (!link) return
    const href = link.getAttribute('href') || ''
    const qIdx = href.indexOf('?a=')
    if (qIdx === -1) return
    const anchor = decodeURIComponent(href.slice(qIdx + 3))
    const el = document.getElementById(anchor)
    if (!el) return
    e.preventDefault()
    el.scrollIntoView({ behavior: 'smooth', block: 'start' })
    el.classList.add('anchor-flash')
    setTimeout(() => el.classList.remove('anchor-flash'), 2200)
    history.replaceState(null, '', href)
  })
}

let graphCy = null

async function route() {
  const r = parseHash()
  // 离开图谱路由前销毁 cy，防内存泄漏
  if (graphCy && r.name !== 'graph') {
    graphCy.destroy()
    graphCy = null
  }
  document.body.classList.toggle('intro-mode', r.name === 'intro')
  app.innerHTML = '<p class="muted pad">加载中…</p>'
  try {
    if (r.name === 'home') {
      const data = await fetchPages()
      app.innerHTML = renderHome(data)
      return
    }
    if (r.name === 'intro') {
      app.innerHTML = renderIntro()
      bindIntro()
      return
    }
    if (r.name === 'log') {
      const raw = await fetchRaw('wiki/log.md')
      app.innerHTML = renderLog(raw)
      return
    }
    if (r.name === 'page') {
      notifyHeat(r.path)
      const raw = await fetchRaw(r.path)
      app.innerHTML = renderPage(r.path, raw)
      bindPageAnchors()
      scrollToAnchor(r.params)
      return
    }
    if (r.name === 'search') {
      const pagesData = await fetchPages()
      const mode = r.params.get('mode') || 'quick'
      const rawData = mode === 'deep' ? await fetchRawDocs() : { docs: [] }
      const assetData = mode === 'deep' ? await fetchAssets() : { assets: [] }
      const tenantCfg = await fetchTenantConfig()
      app.innerHTML = renderSearch({
        ...pagesData,
        rawDocs: rawData.docs || [],
        assets: assetData.assets || [],
        tenantConfig: tenantCfg,
      }, r.params)
      bindSearchForm()
      return
    }
    if (r.name === 'review') {
      const data = await fetchProposals()
      app.innerHTML = renderReview(data, r.params)
      bindReviewActions()
      return
    }
    if (r.name === 'inbox') {
      const data = await fetchInbox()
      app.innerHTML = renderInbox(data)
      bindInboxActions()
      return
    }
    if (r.name === 'health') {
      const data = await fetchMetrics()
      app.innerHTML = renderHealth(data)
      bindHealthActions()
      return
    }
    if (r.name === 'graph') {
      const [pagesData, emData] = await Promise.all([fetchPages(), fetchEntityMap()])
      app.innerHTML = '<div id="graphRoot" class="graph-root"></div>'
      const host = document.getElementById('graphRoot')
      if (graphCy) { graphCy.destroy(); graphCy = null }
      const realOnly = r.params.get('real') === '1'
      const demoTarget = Number(r.params.get('demo') || 160)
      graphCy = renderGraph(host, {
        pages: pagesData.pages || [],
        events: emData.events || [],
        demo: !realOnly,
        demoTarget: Number.isFinite(demoTarget) ? demoTarget : 160,
      })
      return
    }
  } catch (e) {
    app.innerHTML = renderError(e)
  }
}

if (!app) {
  /* index.html 在 file 模式下可能被整页替换，此处无 #app */
} else if (location.protocol === 'file:') {
  app.innerHTML = renderFileProtocolHelp()
} else {
  bindRolePicker()
  bindTenantPicker()
  window.addEventListener('hashchange', route)
  route()
}

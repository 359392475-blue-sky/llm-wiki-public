/**
 * M2.5 知识图谱 · 3d-force-graph（THREE.js 核）
 *
 * 引擎：3d-force-graph / d3-force-3d（WebGL 渲染 + 真 3D 力布局）
 * - 节点 = /__api/wiki/pages 全量；按 type 着色、按连接数 degree 决定 nodeVal（球体半径 ∝ cbrt(nodeVal)）
 * - 边 = entity-map.jsonl 按 {from,to,rel_type} 最新 ts 聚合；removed 不出
 * - 虚影占位节点 = 被关系引用但已不在 wiki/（透明度低 + 虚线）
 * - 自转：OrbitControls.autoRotate 慢速（~55 秒一圈），暗示用户可操作并带出背面节点
 * - 标签：three-spritetext 的文字精灵挂在每个节点上方，恒向相机
 * - 自适应：onEngineStop 调 zoomToFit(padding) 使整球恰入屏；resize 仍生效
 * - hover tooltip / click 高亮关系 / double click 跳 #/page/<path> / pan-zoom 相机由 OrbitControls 内置
 */
import ForceGraph3D from '3d-force-graph'
import SpriteText from 'three-spritetext'

const TYPE_COLOR = {
  product: '#6f8b4e',
  competitor: '#8a3a3a',
  'market-digest': '#c69026',
  event: '#3f5e8a',
  'internal-decision': '#7a4f93',
  note: '#8a7a5a',
  'lint-report': '#7a6b8a',
}
const TYPE_COLOR_FALLBACK = '#b56f2c'
const ORPHAN_COLOR = '#4f8a8b'
const UNSELECTED_COLOR = '#b9b9b9'
const DEMO_TARGET_NODES = 160

const REL_COLOR = {
  mentions: '#7e9bc2',
  competes_with: '#8a3a3a',
  affects: '#c69026',
  derives_from: '#6f8b4e',
  references: '#5a5f66',
}
const REL_COLOR_FALLBACK = '#b5aea3'

const TYPE_LABEL = {
  product: '产品',
  competitor: '竞品',
  'market-digest': '市场情报',
  event: '事件',
  'internal-decision': '内部决策',
  note: '笔记',
  'lint-report': '巡检报告',
}

function labelType(t) { return TYPE_LABEL[t] || t || '—' }

function nodeVal(degree) {
  // 3d-force-graph 以 nodeVal 的立方根作半径；大规模图要克制，避免节点糊成一团。
  const r = nodeRadius(degree)
  return r * r * r
}
function nodeRadius(degree) {
  return Math.min(8.5, 2.2 + Math.sqrt(Math.max(0, Number(degree) || 0)) * 1.35)
}

function seededRandom(seed) {
  let x = seed >>> 0
  return () => {
    x = (x * 1664525 + 1013904223) >>> 0
    return x / 4294967296
  }
}

function pick(arr, rand) {
  return arr[Math.floor(rand() * arr.length)]
}

function demoTitle(type, i) {
  return `${type}-${String(i).padStart(3, '0')}`
}

function withDemoData(pages, events, target = DEMO_TARGET_NODES) {
  if (pages.length >= target) return { pages, events, demoAdded: 0 }

  const rand = seededRandom(20260425)
  const nextPages = pages.slice()
  const nextEvents = events.slice()
  const types = ['product', 'competitor', 'market-digest', 'event', 'note']
  const relTypes = ['mentions', 'competes_with', 'affects', 'derives_from', 'references']
  const realPaths = pages.map((p) => p.path)
  const hubs = realPaths.length > 0 ? realPaths.slice(0, Math.min(realPaths.length, 4)) : []
  const demoPaths = []

  for (let i = pages.length; i < target; i++) {
    const type = pick(types, rand)
    const n = i - pages.length + 1
    const path = `wiki/demo/${type}-${String(n).padStart(3, '0')}.md`
    demoPaths.push(path)
    nextPages.push({
      path,
      title: demoTitle(type, n),
      type,
      heat: Math.floor(Math.pow(rand(), 2) * 24),
      visibility: rand() > 0.84 ? 'confidential' : (rand() > 0.62 ? 'team' : 'public'),
      last_accessed: `2026-04-${String(1 + Math.floor(rand() * 22)).padStart(2, '0')}`,
      demo: true,
    })
  }

  const allKnownPaths = nextPages.map((p) => p.path)
  demoPaths.forEach((from, idx) => {
    const clusterHub = hubs[idx % Math.max(1, hubs.length)] || demoPaths[idx % Math.max(1, demoPaths.length)]
    const prev = demoPaths[Math.max(0, idx - 1)]
    const targetA = idx % 5 === 0 ? clusterHub : prev
    const targetB = pick(allKnownPaths, rand)
    for (const to of [targetA, targetB]) {
      if (!to || to === from) continue
      nextEvents.push({
        ts: `2026-04-25T${String(10 + (idx % 8)).padStart(2, '0')}:${String(idx % 60).padStart(2, '0')}:00`,
        event_type: 'added',
        from,
        to,
        rel_type: pick(relTypes, rand),
        demo: true,
      })
    }
  })

  return { pages: nextPages, events: nextEvents, demoAdded: demoPaths.length }
}

function aggregateEdges(events) {
  const latest = new Map()
  for (const ev of events) {
    if (!ev || !ev.from || !ev.to || !ev.rel_type) continue
    const key = `${ev.from}||${ev.to}||${ev.rel_type}`
    const prev = latest.get(key)
    if (!prev || String(ev.ts) > String(prev.ts)) latest.set(key, ev)
  }
  const alive = []
  for (const ev of latest.values()) {
    if (ev.event_type === 'removed') continue
    alive.push(ev)
  }
  return alive
}

function buildGraphData(pages, events) {
  const pageByPath = new Map(pages.map((p) => [p.path, p]))
  const nodes = pages.map((p) => ({
    id: p.path,
    label: p.title || p.path,
    type: p.type || null,
    heat: Number(p.heat) || 0,
    visibility: p.visibility || null,
    last_accessed: p.last_accessed || null,
    color: TYPE_COLOR[p.type] || TYPE_COLOR_FALLBACK,
    orphan: false,
    demo: Boolean(p.demo),
  }))
  const links = []
  const orphanSet = new Set()
  for (const ev of aggregateEdges(events)) {
    const orphanSource = !pageByPath.has(ev.from)
    const orphanTarget = !pageByPath.has(ev.to)
    if (orphanSource) orphanSet.add(ev.from)
    if (orphanTarget) orphanSet.add(ev.to)
    links.push({
      source: ev.from,
      target: ev.to,
      rel_type: ev.rel_type,
      color: REL_COLOR[ev.rel_type] || REL_COLOR_FALLBACK,
      orphan: orphanSource || orphanTarget,
    })
  }
  for (const p of orphanSet) {
    nodes.push({
      id: p,
      label: p.split('/').pop().replace(/\.md$/, '') + '（已移除）',
      type: 'orphan',
      heat: 0,
      visibility: null,
      last_accessed: null,
      color: ORPHAN_COLOR,
      orphan: true,
    })
  }
  const degree = new Map()
  for (const link of links) {
    degree.set(link.source, (degree.get(link.source) || 0) + 1)
    degree.set(link.target, (degree.get(link.target) || 0) + 1)
  }
  for (const node of nodes) {
    node.degree = degree.get(node.id) || 0
    node.labelVisible = !node.demo || node.degree >= 5
  }
  return { nodes, links }
}

function nodeId(v) {
  return typeof v === 'object' && v ? v.id : v
}

function buildAdjacency(links) {
  const adjacency = new Map()
  const add = (a, b) => {
    if (!a || !b) return
    if (!adjacency.has(a)) adjacency.set(a, new Set())
    adjacency.get(a).add(b)
  }
  for (const link of links) {
    const s = nodeId(link.source)
    const t = nodeId(link.target)
    add(s, t)
    add(t, s)
  }
  return adjacency
}

function distancesFrom(startId, adjacency, maxDepth = 3) {
  if (!startId) return new Map()
  const dist = new Map([[startId, 0]])
  const queue = [startId]
  for (let i = 0; i < queue.length; i++) {
    const cur = queue[i]
    const d = dist.get(cur)
    if (d >= maxDepth) continue
    for (const next of adjacency.get(cur) || []) {
      if (dist.has(next)) continue
      dist.set(next, d + 1)
      queue.push(next)
    }
  }
  return dist
}

function renderLegend(nodes, selectedTypes) {
  const seen = new Set()
  const items = []
  for (const node of nodes) {
    const key = node.orphan ? 'orphan' : (node.type || 'unknown')
    if (seen.has(key)) continue
    seen.add(key)
    const label = node.orphan ? '已移除引用' : labelType(node.type)
    items.push({ key, label, color: node.color, selected: selectedTypes.has(key) })
  }
  return `
    <div class="graph-legend-title">颜色筛选 · 只给选中分类上色</div>
    <div class="graph-legend-items">
      ${items.map((it) => `
        <button class="graph-legend-item ${it.selected ? 'selected' : ''}" type="button" data-type="${escapeHtml(it.key)}">
          <span class="graph-legend-dot" style="background:${escapeHtml(it.color)}"></span>
          ${escapeHtml(it.label)}
        </button>
      `).join('')}
    </div>
  `
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function tooltipHtml(d) {
  if (d.orphan) {
    return `
      <div class="gt-title">${escapeHtml(d.label)}</div>
      <div class="gt-row muted">被关系引用但已不在 wiki/ —— 可能已归档或移除</div>
      <div class="gt-row mono muted">${escapeHtml(d.id)}</div>
    `
  }
  const typeLine = `<span class="gt-chip" style="background:${d.color}">${escapeHtml(labelType(d.type))}</span>`
  const vis = d.visibility ? `<span class="gt-chip gt-chip-soft">${escapeHtml(d.visibility)}</span>` : ''
  const heat = `<span class="gt-chip gt-chip-soft">heat ${d.heat ?? 0}</span>`
  const degree = `<span class="gt-chip gt-chip-soft">连接 ${d.degree ?? 0}</span>`
  const demo = d.demo ? '<span class="gt-chip gt-chip-soft">demo</span>' : ''
  const last = d.last_accessed ? `<div class="gt-row muted">最近访问 ${escapeHtml(d.last_accessed)}</div>` : ''
  return `
    <div class="gt-title">${escapeHtml(d.label)}</div>
    <div class="gt-chips">${typeLine}${degree}${heat}${vis}${demo}</div>
    ${last}
    <div class="gt-row mono muted">${escapeHtml(d.id)}</div>
    <div class="gt-row gt-hint">单击高亮关系${d.demo ? '' : '，双击打开整页'}</div>
  `
}

function truncate(s, max) {
  const str = String(s || '')
  if (str.length <= max) return str
  return str.slice(0, max - 1) + '…'
}

/** 为节点构造"球 + 文字"的 THREE 对象；球保留 3d-force-graph 默认，只加 sprite */
function makeNodeLabelSprite(node) {
  const sprite = new SpriteText(truncate(node.label, 16))
  sprite.color = node.orphan ? '#8c8680' : '#3b3a36'
  sprite.backgroundColor = 'rgba(250, 246, 236, 0.85)'
  sprite.borderRadius = 2
  sprite.padding = 1.4
  sprite.textHeight = 2.4
  sprite.fontFace = '-apple-system, "Source Han Sans SC", sans-serif'
  sprite.position.y = nodeRadius(node.degree) + 3
  return sprite
}

export function renderGraph(container, { pages, events, demo = false, demoTarget = DEMO_TARGET_NODES }) {
  container.innerHTML = ''
  container.classList.add('graph-view')
  const host = document.createElement('div')
  host.className = 'graph-cy'
  const badge = document.createElement('div')
  badge.className = 'graph-demo-badge'
  const legend = document.createElement('div')
  legend.className = 'graph-legend'
  const pinnedCard = document.createElement('div')
  pinnedCard.className = 'graph-pinned-card'
  pinnedCard.hidden = true
  const hint = document.createElement('div')
  hint.className = 'graph-hint'
  hint.textContent = '图谱会慢速自转 · 拖拽旋转 · 滚轮缩放 · 单击节点高亮关系 · 双击真实节点进页'
  container.appendChild(host)
  container.appendChild(badge)
  container.appendChild(legend)
  container.appendChild(pinnedCard)
  container.appendChild(hint)

  const source = demo ? withDemoData(pages, events, demoTarget) : { pages, events, demoAdded: 0 }
  const data = buildGraphData(source.pages, source.events)
  const adjacency = buildAdjacency(data.links)
  const allTypes = new Set(data.nodes.map((n) => n.orphan ? 'orphan' : (n.type || 'unknown')))
  const selectedTypes = new Set(allTypes)
  let selectedId = null
  let selectedDistances = new Map()
  badge.innerHTML = demo
    ? `DEMO · ${data.nodes.length} nodes / ${data.links.length} links · added ${source.demoAdded} fake nodes · <a href="#/graph?real=1">看真实图</a>`
    : `REAL · ${data.nodes.length} nodes / ${data.links.length} links · <a href="#/graph">看大图 demo</a>`
  legend.innerHTML = renderLegend(data.nodes, selectedTypes)

  let pauseUntil = 0
  function bumpPause(ms = 2500) { pauseUntil = performance.now() + ms }

  function nodeColor(n) {
    const typeKey = n.orphan ? 'orphan' : (n.type || 'unknown')
    const typeSelected = selectedTypes.has(typeKey)
    if (!selectedId) return typeSelected ? n.color : UNSELECTED_COLOR
    const d = selectedDistances.get(n.id)
    if (d === 0) return '#0b5ed7'
    if (d === 1) return '#2f80ed'
    if (d === 2) return '#8ec2ff'
    if (d === 3) return '#d3e8ff'
    return typeSelected ? n.color : UNSELECTED_COLOR
  }

  function linkDistance(link) {
    if (!selectedId) return null
    const s = selectedDistances.get(nodeId(link.source))
    const t = selectedDistances.get(nodeId(link.target))
    if (s == null || t == null) return null
    return Math.min(s, t)
  }

  function linkColor(link) {
    const d = linkDistance(link)
    if (d == null) return link.color
    if (d === 0) return '#006dff'
    if (d === 1) return '#4ea1ff'
    if (d === 2) return '#9fcfff'
    return '#d7ebff'
  }

  function linkWidth(link) {
    const d = linkDistance(link)
    if (d == null) return link.orphan ? 0.25 : 0.45
    if (d === 0) return 2.6
    if (d === 1) return 1.7
    if (d === 2) return 1.0
    return 0.6
  }

  function refreshHighlight() {
    graph
      .nodeColor(nodeColor)
      .linkColor(linkColor)
      .linkDirectionalArrowColor(linkColor)
      .linkWidth(linkWidth)
  }

  function showPinnedCard(node) {
    pinnedCard.hidden = false
    pinnedCard.innerHTML = tooltipHtml(node)
  }

  function clearSelection() {
    selectedId = null
    selectedDistances = new Map()
    pinnedCard.hidden = true
    refreshHighlight()
  }

  function toggleType(type) {
    if (!allTypes.has(type)) return
    if (selectedTypes.has(type)) selectedTypes.delete(type)
    else selectedTypes.add(type)
    legend.innerHTML = renderLegend(data.nodes, selectedTypes)
    refreshHighlight()
  }

  const graph = ForceGraph3D()(host)
    .graphData(data)
    .backgroundColor('#faf6ec')
    .showNavInfo(false)
    .nodeRelSize(1.8)
    .nodeVal((n) => nodeVal(n.degree))
    .nodeColor(nodeColor)
    .nodeOpacity(0.92)
    .nodeResolution(14)
    .nodeLabel((n) => tooltipHtml(n))
    .nodeThreeObject((n) => n.labelVisible ? makeNodeLabelSprite(n) : null)
    .nodeThreeObjectExtend(true)
    .linkColor(linkColor)
    .linkWidth(linkWidth)
    .linkOpacity(0.55)
    .linkDirectionalArrowLength(3.2)
    .linkDirectionalArrowRelPos(0.94)
    .linkDirectionalArrowColor(linkColor)
    .linkCurvature(0.08)
    .onNodeHover((node) => {
      host.style.cursor = node ? 'pointer' : ''
      if (node) bumpPause(3000)
    })
    .onNodeDrag(() => bumpPause(3000))
    .onNodeDragEnd(() => bumpPause(1500))
    .onNodeClick((node, event) => {
      if (!node) return
      selectedId = node.id
      selectedDistances = distancesFrom(node.id, adjacency, 3)
      showPinnedCard(node)
      refreshHighlight()
      bumpPause(1400)
      if (event?.detail >= 2 && !node.orphan && !node.demo) {
        location.hash = `#/page/${encodeURIComponent(node.id)}`
      }
    })
    .onBackgroundClick(clearSelection)
    .cooldownTicks(200)
    .warmupTicks(40)

  // 力场微调：推得更开 + 边长适中，利于视觉呼吸
  try {
    const charge = graph.d3Force('charge')
    if (charge && charge.strength) charge.strength(-75)
    const linkForce = graph.d3Force('link')
    if (linkForce && linkForce.distance) linkForce.distance(34)
  } catch {}

  // 自转：慢速提示图谱可操作；用户交互时短暂停住，方便点选。
  const controls = graph.controls()
  controls.autoRotate = true
  controls.autoRotateSpeed = 0.28

  host.addEventListener('mousedown', () => bumpPause(2500))
  host.addEventListener('wheel', () => bumpPause(2500), { passive: true })
  legend.addEventListener('click', (event) => {
    const button = event.target.closest('[data-type]')
    if (!button) return
    event.stopPropagation()
    toggleType(button.dataset.type)
  })

  function tickPause() {
    controls.autoRotate = performance.now() > pauseUntil
    if (rafAlive) rafId = requestAnimationFrame(tickPause)
  }
  let rafAlive = true
  let rafId = requestAnimationFrame(tickPause)

  // 稳定后一把 fit-to-screen；再启动自转后不再强制回摆
  let fitDone = false
  graph.onEngineStop(() => {
    if (fitDone) return
    fitDone = true
    try { graph.zoomToFit(500, 60) } catch {}
  })

  const resize = () => {
    graph.width(host.clientWidth)
    graph.height(host.clientHeight)
  }
  resize()
  const ro = new ResizeObserver(resize)
  ro.observe(host)

  return {
    destroy() {
      rafAlive = false
      try { cancelAnimationFrame(rafId) } catch {}
      try { ro.disconnect() } catch {}
      try { graph._destructor() } catch {}
      container.innerHTML = ''
    },
  }
}

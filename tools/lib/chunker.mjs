/**
 * tools/lib/chunker.mjs — 段落级 chunk 切分（lint.md §2.i 实现）
 *
 * SSOT 契约见 schema/workflows/lint.md §2.i lines 138-184。
 * 本文件是 ingest 流水线 + retrieve API + rebuild CLI 共用的 chunk 切分实现。
 * ADR-009 P1 波次起 Python 落地时，本实现作为 ground truth 双跑对拍。
 *
 * Public API:
 *   splitMarkdown(markdown, opts?) → { chunks, warnings }
 *
 * 切分规则要点（详见 lint.md §2.i）：
 *   1. 一级边界 = H3 优先；H2 下若无 H3 则 H2 自身为 chunk
 *   2. H2 导语合并：H2 + 导语段 + 第一个 H3 + H3 正文 拼成一个 chunk，anchor 取第一个 H3
 *   3. 二级切分：chunk tokens > maxTokens 时按段落顺序切，子 chunk anchor = `{原 anchor}-part-N`
 *   4. anchor 逐字保留中文/空格/标点/编号前缀（不做 slugify）
 *   5. 同页重名 H3：后者 anchor 加 `-dup-N`（N 从 2 起），warning 'page-dup-heading'
 *   6. 标题缺失：起首正文 → `#intro`，已有 ## intro 则退让 `#preface`
 *   7. content_hash = sha256(`body\n---\n前1段\n---\n后1段`)；slidingWindow=0 时仅 hash body
 */

import crypto from 'node:crypto'
import { estimateTokens } from './token-gate.mjs'

const DEFAULT_MAX_TOKENS = 600
const DEFAULT_SLIDING_WINDOW = 1

/**
 * 切分一篇 markdown（含 frontmatter 自动剥离）为段落级 chunk。
 *
 * @param {string} markdown 完整页面 markdown 文本
 * @param {{maxTokens?: number, slidingWindowParagraphs?: number}} [opts]
 * @returns {{chunks: Array<{anchor: string, title: string, level: 'primary'|'secondary', body: string, tokens: number, content_hash: string}>, warnings: string[]}}
 */
export function splitMarkdown(markdown, opts = {}) {
  const maxTokens = opts.maxTokens ?? DEFAULT_MAX_TOKENS
  const slidingWindow = opts.slidingWindowParagraphs ?? DEFAULT_SLIDING_WINDOW
  const warnings = []

  const body = stripFrontmatter(markdown)
  const lines = body.split('\n')
  const headings = scanHeadings(lines)

  if (headings.length === 0) {
    if (body.trim()) {
      return finalizeChunks([{ anchor: '#intro', title: 'intro', level: 'primary', body: body.trim() }], { maxTokens, slidingWindow, warnings })
    }
    return { chunks: [], warnings }
  }

  const hasIntroH2 = headings.some((h) => h.level === 2 && /^intro\s*$/i.test(h.text))
  const primaryGroups = buildPrimaryGroups(lines, headings, hasIntroH2, warnings)

  return finalizeChunks(primaryGroups, { maxTokens, slidingWindow, warnings })
}

function stripFrontmatter(markdown) {
  if (!markdown.startsWith('---\n') && !markdown.startsWith('---\r\n')) return markdown
  const end = markdown.indexOf('\n---', 3)
  if (end < 0) return markdown
  let cursor = end + '\n---'.length
  if (markdown[cursor] === '\r') cursor += 1
  if (markdown[cursor] === '\n') cursor += 1
  return markdown.slice(cursor)
}

/**
 * 扫所有 H2/H3 行，跳代码围栏内的 #。
 */
function scanHeadings(lines) {
  const heads = []
  let inFence = false
  let fenceMarker = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const fenceMatch = line.match(/^([`~]{3,})/)
    if (fenceMatch) {
      const marker = fenceMatch[1][0]
      if (!inFence) {
        inFence = true
        fenceMarker = marker
      } else if (marker === fenceMarker) {
        inFence = false
        fenceMarker = null
      }
      continue
    }
    if (inFence) continue
    const m = line.match(/^(#{2,3})\s+(.+?)\s*$/)
    if (m) heads.push({ level: m[1].length, text: m[2], lineIdx: i })
  }
  return heads
}

/**
 * 把 markdown 拆成一级 chunk 组（H2/H3 边界 + H2 导语合并）。
 * 返回 [{anchor, title, level, body}]，body 是该 primary chunk 的完整正文。
 */
function buildPrimaryGroups(lines, headings, hasIntroH2, warnings) {
  const groups = []
  const dupCounts = new Map() // text → 已出现次数

  // 起首正文（第一个 H2/H3 之前）
  const firstHeadIdx = headings[0].lineIdx
  if (firstHeadIdx > 0) {
    const intro = lines.slice(0, firstHeadIdx).join('\n').trim()
    if (intro) {
      groups.push({ anchor: hasIntroH2 ? '#preface' : '#intro', title: hasIntroH2 ? 'preface' : 'intro', level: 'primary', body: intro })
    }
  }

  // 把 headings 按 H2 段聚合，每个 H2 段决定其内部是否走"导语合并到第一个 H3"
  for (let i = 0; i < headings.length; i++) {
    const head = headings[i]
    if (head.level === 2) {
      // 计算本 H2 段的结束行（下一个 H2 的 lineIdx 或文末）
      const nextH2 = findNextH2(headings, i)
      const segEndLine = nextH2 ? headings[nextH2].lineIdx : lines.length
      // 找本 H2 段内所有 H3
      const innerH3s = []
      for (let j = i + 1; j < (nextH2 ?? headings.length); j++) {
        if (headings[j].level === 3) innerH3s.push(j)
      }
      if (innerH3s.length === 0) {
        // 整个 H2 段做一个 chunk
        const startLine = head.lineIdx
        const sectionBody = lines.slice(startLine, segEndLine).join('\n').trim()
        const { anchor, title } = resolveAnchorTitle(head.text, dupCounts, warnings)
        groups.push({ anchor, title, level: 'primary', body: sectionBody })
        i = (nextH2 ?? headings.length) - 1 // 跳过段内
      } else {
        // H2 导语合并：H2 标题 + H2 导语 + 第一个 H3 标题 + 第一个 H3 正文 → 一个 chunk，anchor 取第一个 H3
        const firstH3Idx = innerH3s[0]
        const firstH3 = headings[firstH3Idx]
        const firstH3EndLine = innerH3s.length > 1 ? headings[innerH3s[1]].lineIdx : (nextH2 ? headings[nextH2].lineIdx : lines.length)
        const mergedBody = lines.slice(head.lineIdx, firstH3EndLine).join('\n').trim()
        const { anchor: firstAnchor, title: firstTitle } = resolveAnchorTitle(firstH3.text, dupCounts, warnings)
        groups.push({ anchor: firstAnchor, title: firstTitle, level: 'primary', body: mergedBody })
        // 其余 H3 各自做一个 chunk
        for (let k = 1; k < innerH3s.length; k++) {
          const h3Idx = innerH3s[k]
          const h3 = headings[h3Idx]
          const h3EndLine = k + 1 < innerH3s.length ? headings[innerH3s[k + 1]].lineIdx : (nextH2 ? headings[nextH2].lineIdx : lines.length)
          const h3Body = lines.slice(h3.lineIdx, h3EndLine).join('\n').trim()
          const { anchor, title } = resolveAnchorTitle(h3.text, dupCounts, warnings)
          groups.push({ anchor, title, level: 'primary', body: h3Body })
        }
        i = (nextH2 ?? headings.length) - 1
      }
    } else if (head.level === 3) {
      // 没有父 H2 包裹的 H3（极少见）：作为独立 chunk
      const nextHead = i + 1 < headings.length ? headings[i + 1] : null
      const endLine = nextHead ? nextHead.lineIdx : lines.length
      const h3Body = lines.slice(head.lineIdx, endLine).join('\n').trim()
      const { anchor, title } = resolveAnchorTitle(head.text, dupCounts, warnings)
      groups.push({ anchor, title, level: 'primary', body: h3Body })
    }
  }

  return groups
}

function findNextH2(headings, fromIdx) {
  for (let j = fromIdx + 1; j < headings.length; j++) {
    if (headings[j].level === 2) return j
  }
  return null
}

function resolveAnchorTitle(rawText, dupCounts, warnings) {
  const seen = dupCounts.get(rawText) || 0
  dupCounts.set(rawText, seen + 1)
  if (seen === 0) {
    return { anchor: `#${rawText}`, title: rawText }
  }
  warnings.push(`page-dup-heading: "${rawText}" 出现第 ${seen + 1} 次`)
  return { anchor: `#${rawText}-dup-${seen + 1}`, title: rawText }
}

/**
 * 二级切分（超 maxTokens 的 primary chunk 拆成 part-N）+ token 估算 + content_hash。
 */
function finalizeChunks(primaryGroups, { maxTokens, slidingWindow, warnings }) {
  // 先做 token 估 + 二切
  const expanded = []
  for (const group of primaryGroups) {
    const tokens = estimateTokens(group.body)
    if (tokens <= maxTokens) {
      expanded.push({ ...group, tokens })
      continue
    }
    // 按段落（连续两个换行）顺序切
    const paras = group.body.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean)
    if (paras.length <= 1) {
      // 单段超 maxTokens：作为一个 secondary chunk 接受（不再硬切到亚段）
      expanded.push({ ...group, tokens, level: 'secondary', anchor: `${group.anchor}-part-1`, title: `${group.title}-part-1` })
      continue
    }
    // 贪心装填：把段落顺序往一个桶里塞，token 超限就开新桶
    const buckets = []
    let curr = []
    let currTokens = 0
    for (const para of paras) {
      const t = estimateTokens(para)
      if (currTokens > 0 && currTokens + t > maxTokens) {
        buckets.push({ paras: curr, tokens: currTokens })
        curr = [para]
        currTokens = t
      } else {
        curr.push(para)
        currTokens += t
      }
    }
    if (curr.length) buckets.push({ paras: curr, tokens: currTokens })
    buckets.forEach((b, idx) => {
      expanded.push({
        anchor: `${group.anchor}-part-${idx + 1}`,
        title: `${group.title}-part-${idx + 1}`,
        level: 'secondary',
        body: b.paras.join('\n\n'),
        tokens: b.tokens,
      })
    })
  }

  // content_hash 需要前后段（slidingWindow=1 拿邻居 chunk 的 body 作为窗口）
  const chunks = expanded.map((c, idx) => {
    const prev = slidingWindow > 0 && idx > 0 ? expanded[idx - 1].body : ''
    const next = slidingWindow > 0 && idx + 1 < expanded.length ? expanded[idx + 1].body : ''
    const hashSrc = slidingWindow > 0 ? `${c.body}\n---\n${prev}\n---\n${next}` : c.body
    const content_hash = crypto.createHash('sha256').update(hashSrc).digest('hex')
    return {
      anchor: c.anchor,
      title: c.title,
      level: c.level,
      body: c.body,
      tokens: c.tokens,
      content_hash,
    }
  })

  return { chunks, warnings }
}

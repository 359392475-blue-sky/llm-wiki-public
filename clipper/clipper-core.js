const CLIPPER_VERSION = 'llm-wiki-clipper-mv3-v0.5'

// 团队场景：用户在 popup「服务器配置」里填一个 dev server URL，落 chrome.storage.sync。
// owner 自己用：不配置时走下面 localhost / 127.0.0.1 fallback。
const FALLBACK_ENDPOINTS = [
  'http://localhost:5173/__api/raw/clip',
  'http://127.0.0.1:5173/__api/raw/clip',
]
const CLIP_PATH = '/__api/raw/clip'

async function getServerEndpoints() {
  try {
    const stored = await chrome.storage.sync.get('serverUrl')
    const raw = stored && stored.serverUrl
    if (typeof raw !== 'string' || !raw.trim()) return FALLBACK_ENDPOINTS.slice()
    const trimmed = raw.trim().replace(/\/+$/, '')
    if (!/^https?:\/\//i.test(trimmed)) return FALLBACK_ENDPOINTS.slice()
    const endpoint = trimmed.endsWith(CLIP_PATH) ? trimmed : `${trimmed}${CLIP_PATH}`
    const rest = FALLBACK_ENDPOINTS.filter((u) => u !== endpoint)
    return [endpoint, ...rest]
  } catch {
    return FALLBACK_ENDPOINTS.slice()
  }
}

function buildRawDocument(page) {
  const capturedAt = new Date().toISOString()
  const lines = [
    '---',
    `title: ${yamlQuote(page.title || 'Untitled')}`,
    `source_url: ${yamlQuote(page.url || '')}`,
    `captured_at: ${yamlQuote(capturedAt)}`,
    `published_at: ${yamlQuote(page.publishedAt || '')}`,
    `publisher: ${yamlQuote(page.publisher || '')}`,
    `clipper: ${CLIPPER_VERSION}`,
    `capture_mode: ${yamlQuote(page.captureMode || 'page')}`,
    '---',
    '',
    `# ${page.title || 'Untitled'}`,
    '',
    `> Source: ${page.url || ''}`,
    `> Captured: ${capturedAt}`,
  ]
  if (page.description) lines.push(`> Description: ${page.description}`)
  lines.push('', page.markdown.trim(), '')
  if (Array.isArray(page.images) && page.images.length) {
    lines.push('## Image inventory', '')
    lines.push('> M3 POC only records remote image URLs. See `schema/assets.md` before localizing images.', '')
    page.images.forEach((img, idx) => {
      lines.push(`${idx + 1}. ${img.alt || 'image'} — ${img.src}`)
    })
    lines.push('')
  }
  return lines.join('\n')
}

function yamlQuote(value) {
  return JSON.stringify(String(value || ''))
}

function today() {
  return new Date().toISOString().slice(0, 10)
}

function slugify(value) {
  const text = String(value || '')
    .normalize('NFKC')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
  return text || 'untitled'
}

async function pushToServer(filename, markdown) {
  const endpoints = await getServerEndpoints()
  for (const url of endpoints) {
    let res
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename, markdown }),
      })
    } catch (err) {
      // 网络层错误（dev server 没起 / 拒连）→ 试下一个 endpoint
      continue
    }
    const data = await res.json().catch(() => ({}))
    if (res.ok) return { ok: true, status: res.status, endpoint: url, ...data }
    // 服务器可达但拒了（路径非法 / 体积超限 / 重名超 50 等），不再 fallback，原样抛回
    return { ok: false, status: res.status, endpoint: url, error: data.error || res.statusText, detail: data }
  }
  return null
}

async function saveMarkdown(page, options = {}) {
  const markdown = buildRawDocument(page)
  const baseFilename = `${today()}-${slugify(page.title || 'untitled')}.md`

  if (!options.forceDownload) {
    const pushResult = await pushToServer(baseFilename, markdown)
    if (pushResult && pushResult.ok) {
      return { target: 'server', filename: baseFilename, markdown, server: pushResult }
    }
    if (pushResult && !pushResult.ok) {
      // 服务器明确拒收 → 直接抛错，让 popup 显示原因；不静默回退覆盖问题
      const err = new Error(`服务器拒收 (${pushResult.status})：${pushResult.error}`)
      err.serverResult = pushResult
      throw err
    }
    // pushResult === null：所有 endpoint 都连不上 → 走下载回退
  }

  const dlFilename = `llm-wiki-raw/${baseFilename}`
  const url = `data:text/markdown;charset=utf-8,${encodeURIComponent(markdown)}`
  await chrome.downloads.download({
    url,
    filename: dlFilename,
    saveAs: Boolean(options.saveAs),
    conflictAction: 'uniquify',
  })
  return { target: 'download', filename: dlFilename, markdown }
}

function extractPageAsMarkdown() {
  const skipTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'CANVAS', 'IFRAME', 'FORM', 'NAV', 'HEADER', 'FOOTER', 'ASIDE', 'BUTTON'])

  const title = clean(document.title || meta('og:title') || meta('twitter:title') || 'Untitled')
  const url = location.href
  const description = clean(meta('description') || meta('og:description') || '')
  const publishedAt = clean(
    meta('article:published_time') ||
    document.querySelector('time[datetime]')?.getAttribute('datetime') ||
    ''
  )
  const publisher = clean(meta('og:site_name') || location.hostname)
  const selection = clean(window.getSelection ? window.getSelection().toString() : '')
  const root = pickRoot()
  const markdown = selection
    ? selectionToMarkdown(selection)
    : normalizeMarkdown(blocks(root).join('\n\n'))
  const images = selection ? [] : collectImages(root)

  return { title, url, description, publishedAt, publisher, markdown, images, captureMode: selection ? 'selection' : 'page' }

  function meta(name) {
    return document.querySelector(`meta[name="${cssEscape(name)}"]`)?.content ||
      document.querySelector(`meta[property="${cssEscape(name)}"]`)?.content ||
      ''
  }

  function pickRoot() {
    return document.querySelector('article') ||
      document.querySelector('main') ||
      document.querySelector('[role="main"]') ||
      document.body
  }

  function blocks(node) {
    const out = []
    for (const child of node.childNodes) {
      const md = toMarkdown(child).trim()
      if (md) out.push(md)
    }
    return out
  }

  function toMarkdown(node) {
    if (node.nodeType === Node.TEXT_NODE) return clean(node.textContent)
    if (node.nodeType !== Node.ELEMENT_NODE) return ''

    const el = node
    if (skipTags.has(el.tagName) || isHidden(el)) return ''

    const tag = el.tagName
    if (/^H[1-6]$/.test(tag)) {
      const level = Number(tag.slice(1))
      return `${'#'.repeat(level)} ${inlineText(el)}`
    }
    if (tag === 'P') return inlineChildren(el)
    if (tag === 'BR') return '\n'
    if (tag === 'HR') return '---'
    if (tag === 'BLOCKQUOTE') return prefixLines(blocks(el).join('\n\n') || inlineText(el), '> ')
    if (tag === 'PRE') return fencedCode(el)
    if (tag === 'UL') return listItems(el, false)
    if (tag === 'OL') return listItems(el, true)
    if (tag === 'TABLE') return tableMarkdown(el)
    if (tag === 'IMG') return imageMarkdown(el)

    if (['ARTICLE', 'SECTION', 'MAIN', 'DIV', 'BODY'].includes(tag)) {
      return blocks(el).join('\n\n')
    }
    return inlineChildren(el)
  }

  function inlineChildren(el) {
    let text = ''
    for (const child of el.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        text += clean(child.textContent)
        continue
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue
      const c = child
      if (skipTags.has(c.tagName) || isHidden(c)) continue
      if (c.tagName === 'A') {
        const label = inlineText(c)
        const href = c.href || c.getAttribute('href') || ''
        text += href && label ? `[${label}](${href})` : label
      } else if (c.tagName === 'STRONG' || c.tagName === 'B') {
        const label = inlineText(c)
        text += label ? `**${label}**` : ''
      } else if (c.tagName === 'EM' || c.tagName === 'I') {
        const label = inlineText(c)
        text += label ? `*${label}*` : ''
      } else if (c.tagName === 'CODE') {
        const label = clean(c.textContent)
        text += label ? `\`${label}\`` : ''
      } else if (c.tagName === 'IMG') {
        text += imageMarkdown(c)
      } else if (c.tagName === 'BR') {
        text += '\n'
      } else {
        text += inlineChildren(c)
      }
    }
    return text.replace(/[ \t]+/g, ' ').trim()
  }

  function inlineText(el) {
    return clean(el.textContent)
  }

  function listItems(el, ordered) {
    const items = [...el.children].filter((x) => x.tagName === 'LI')
    return items.map((li, idx) => {
      const marker = ordered ? `${idx + 1}.` : '-'
      const content = blocks(li).join('\n\n') || inlineChildren(li)
      return `${marker} ${content.replace(/\n/g, '\n  ')}`
    }).join('\n')
  }

  function fencedCode(el) {
    const code = el.textContent.replace(/\n+$/g, '')
    return `\`\`\`\n${code}\n\`\`\``
  }

  function tableMarkdown(el) {
    const rows = [...el.querySelectorAll('tr')]
      .map((tr) => [...tr.children].map((cell) => inlineText(cell)))
      .filter((row) => row.length)
    if (!rows.length) return ''
    const head = rows[0]
    const sep = head.map(() => '---')
    const body = rows.slice(1)
    return [head, sep, ...body]
      .map((row) => `| ${row.map((x) => x.replace(/\|/g, '\\|')).join(' | ')} |`)
      .join('\n')
  }

  function imageMarkdown(el) {
    const src = el.currentSrc || el.src || el.getAttribute('src') || ''
    if (!src) return ''
    const alt = clean(el.alt || el.getAttribute('aria-label') || 'image')
    return `![${alt}](${src})`
  }

  function collectImages(rootEl) {
    const seen = new Set()
    const out = []
    for (const img of rootEl.querySelectorAll('img')) {
      if (isHidden(img)) continue
      const src = img.currentSrc || img.src || img.getAttribute('src') || ''
      if (!src || seen.has(src)) continue
      seen.add(src)
      out.push({
        src,
        alt: clean(img.alt || img.getAttribute('aria-label') || 'image'),
      })
    }
    return out.slice(0, 50)
  }

  function prefixLines(text, prefix) {
    return text.split('\n').map((line) => `${prefix}${line}`).join('\n')
  }

  function normalizeMarkdown(text) {
    return text
      .replace(/\u00a0/g, ' ')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  }

  function selectionToMarkdown(text) {
    return text
      .split(/\n{2,}/)
      .map((part) => clean(part))
      .filter(Boolean)
      .join('\n\n')
  }

  function clean(value) {
    return String(value || '').replace(/\s+/g, ' ').trim()
  }

  function isHidden(el) {
    const style = getComputedStyle(el)
    return style.display === 'none' || style.visibility === 'hidden' || el.getAttribute('aria-hidden') === 'true'
  }

  function cssEscape(value) {
    if (window.CSS && CSS.escape) return CSS.escape(value)
    return String(value).replace(/"/g, '\\"')
  }
}

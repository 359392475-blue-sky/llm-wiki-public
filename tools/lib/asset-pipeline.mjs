/**
 * tools/lib/asset-pipeline.mjs — 资产处理流水线 v0（ADR-024 / P14a）
 *
 * 把 raw markdown 中的图片：下载 + sha256 → KDocs 团队空间上传 → 抽图前后邻近文本 →
 * vision LLM OCR → append 一条到 tenant/<id>/wiki/assets/index.jsonl。
 * 流程见 schema/assets.md §6；4 条 opt-in gate 见 §4 + ingest.md §2.A。
 *
 * 单图任一步失败：写 status:"*-failed" + error_reason，**不阻断 ingest**（fail-soft）。
 *
 * Public API:
 *   downloadAndHash(url, { maxBytes? })
 *   uploadAsset({ buffer, sha256, filename, contentType, uploader })
 *   extractContextWindow(rawMarkdown, imageUrl, { charsBefore?, charsAfter?, alt? })
 *   ocrViaVisionLLM({ imageUrl, modelId, apiKey, endpoint?, maxTokens?, repoRoot? })
 *   appendAssetIndex(tenantAbs, record)
 *   processAssets({ rawMarkdownPath, rawMarkdown?, wikiPagePath, tenantAbs, uploaderMode?, vision?, options? })
 *
 * 默认值来自 schema/runtime-params.md §1.8（caller 可 override）。
 */

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { checkPromptBudget } from './token-gate.mjs'
import { KdocsTeamUploader } from './kdocs-uploader.mjs'

// ---------- Defaults (mirror schema/runtime-params.md §1.8) ----------

export const DEFAULTS = Object.freeze({
  asset_max_bytes: 5 * 1024 * 1024,
  asset_context_window_chars: 150,
  asset_dedup_window_days: 90,
  asset_ocr_max_tokens: 1500,
  asset_per_page_max_count: 50,
})

// ---------- downloadAndHash ----------

/**
 * 拉取远程图片 → 校验大小 → 算 sha256。
 * 不带 referer 头规避公众号 mmbiz.qpic.cn 的 referer 防护。
 * @param {string} url
 * @param {{maxBytes?: number, timeoutMs?: number}} [opts]
 * @returns {Promise<{buffer: Buffer, sha256: string, contentType: string, byteLength: number, oversize: boolean}>}
 */
export async function downloadAndHash(url, opts = {}) {
  const maxBytes = opts.maxBytes ?? DEFAULTS.asset_max_bytes
  const timeoutMs = opts.timeoutMs ?? 15000

  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  let res
  try {
    res = await fetch(url, {
      signal: ac.signal,
      headers: {
        // 不带 referer，规避公众号 referer 防护
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) llm-wiki-asset-pipeline/0.1',
      },
      redirect: 'follow',
    })
  } finally {
    clearTimeout(timer)
  }

  if (!res.ok) {
    const e = new Error(`download failed: HTTP ${res.status} ${res.statusText}`)
    e.status = res.status
    throw e
  }

  const contentType = (res.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim()
  const arrayBuf = await res.arrayBuffer()
  const buffer = Buffer.from(arrayBuf)
  const byteLength = buffer.length

  if (byteLength > maxBytes) {
    return { buffer, sha256: '', contentType, byteLength, oversize: true }
  }

  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex')
  return { buffer, sha256, contentType, byteLength, oversize: false }
}

// ---------- uploadAsset ----------

/**
 * 透传 buffer 到 uploader.upload()。封装一层是为了未来加上 retry / metric。
 * @param {{buffer: Buffer, sha256: string, filename: string, contentType: string, uploader: KdocsTeamUploader}}
 * @returns {Promise<{ok: boolean, url: string, mode: string, ...}>}
 */
export async function uploadAsset({ buffer, sha256, filename, contentType, uploader }) {
  if (!uploader) throw new Error('uploadAsset: uploader is required')
  return uploader.upload({ buffer, filename, contentType, sha256 })
}

// ---------- extractContextWindow ----------

/**
 * 在 raw markdown 中定位图片 URL → 抽前 charsBefore + 后 charsAfter 字符。
 * - 优先按 imageUrl 子串定位
 * - fallback 用 alt 文本子串定位（150 字窗口允许 ±50 char 偏移）
 * - 抽窗口前先 strip markdown 语法（保留 alt 文本，去掉 ![]() / []() / # / * / `）
 * - 段落断到段落边界，避免半句话
 *
 * @param {string} rawMarkdown
 * @param {string} imageUrl
 * @param {{charsBefore?: number, charsAfter?: number, alt?: string}} [opts]
 * @returns {{context_before: string, context_after: string, located: 'url' | 'alt' | 'none'}}
 */
export function extractContextWindow(rawMarkdown, imageUrl, opts = {}) {
  const charsBefore = opts.charsBefore ?? DEFAULTS.asset_context_window_chars
  const charsAfter = opts.charsAfter ?? DEFAULTS.asset_context_window_chars
  const alt = opts.alt || ''

  if (!rawMarkdown || !imageUrl) {
    return { context_before: '', context_after: '', located: 'none' }
  }

  // 先 strip markdown 语法到 plain text，但保留偏移可还原（用同长占位简化版：仅替换图片 markdown 不破坏其他语法位置）
  const stripped = stripMarkdown(rawMarkdown)

  let idx = stripped.indexOf(imageUrl)
  let located = idx >= 0 ? 'url' : 'none'
  let anchorLen = imageUrl.length

  if (idx < 0 && alt) {
    // fallback 用 alt 反查（首个出现位置）
    const altClean = alt.trim()
    if (altClean) {
      const altIdx = stripped.indexOf(altClean)
      if (altIdx >= 0) {
        idx = altIdx
        located = 'alt'
        anchorLen = altClean.length
      }
    }
  }

  if (idx < 0) {
    return { context_before: '', context_after: '', located: 'none' }
  }

  const beforeStart = Math.max(0, idx - charsBefore)
  const afterEnd = Math.min(stripped.length, idx + anchorLen + charsAfter)
  let context_before = stripped.slice(beforeStart, idx)
  let context_after = stripped.slice(idx + anchorLen, afterEnd)

  // 段落边界裁剪：context_before 从最近一个段落断开始；context_after 截到下一个段落断
  const lastParaBreak = context_before.lastIndexOf('\n\n')
  if (lastParaBreak >= 0 && lastParaBreak > context_before.length - charsBefore - 20) {
    context_before = context_before.slice(lastParaBreak + 2)
  }
  const nextParaBreak = context_after.indexOf('\n\n')
  if (nextParaBreak >= 0 && nextParaBreak < charsAfter + 20) {
    context_after = context_after.slice(0, nextParaBreak)
  }

  return {
    context_before: collapseWhitespace(context_before),
    context_after: collapseWhitespace(context_after),
    located,
  }
}

function stripMarkdown(text) {
  return text
    // ![alt](url) → alt url（保留两段以便 imageUrl/alt 两路定位都能命中）
    .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, '$1 $2')
    // [text](url) → text
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
    // 三反引号代码块整段保留（OCR 上下文里如果有代码就让它进来）
    // 行首 # 标题前缀去掉
    .replace(/^#{1,6}\s+/gm, '')
    // 单行内强调符号去掉，但不破坏内容
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    // 反引号 code span 去掉
    .replace(/`([^`]+)`/g, '$1')
}

function collapseWhitespace(s) {
  return s.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
}

// ---------- ocrViaVisionLLM ----------

/**
 * 调 vision LLM 做 OCR，返回纯文本。
 * 走 model-routing 的 vision-* tier，先过 token-gate.checkPromptBudget。
 * 失败抛错，由 caller 做 fail-soft。
 *
 * @param {{imageUrl: string, modelId: string, apiKey: string, endpoint?: string, maxTokens?: number, repoRoot?: string, prompt?: string}}
 * @returns {Promise<{text: string, model: string, usage?: object}>}
 */
export async function ocrViaVisionLLM(opts) {
  const {
    imageUrl,
    modelId,
    apiKey,
    endpoint = 'https://ark.cn-beijing.volces.com/api/v3/chat/completions',
    maxTokens = DEFAULTS.asset_ocr_max_tokens,
    repoRoot,
  } = opts
  if (!imageUrl) throw new Error('ocrViaVisionLLM: imageUrl is required')
  if (!modelId) throw new Error('ocrViaVisionLLM: modelId is required')
  if (!apiKey) throw new Error('ocrViaVisionLLM: apiKey is required')

  const systemPrompt =
    '你是 OCR 助手。把图中所有可见的文字（中英文、数字、标点）逐字提取并按阅读顺序输出。' +
    '不解读、不补全、不翻译。如果图里没有任何文字，回复"NO_TEXT"。'
  const userPromptText = opts.prompt || '请提取这张图里的所有文字。'

  // P4 token-gate：image_url 本身一般不计 input token（vision 模型 base64 图单算），
  // 这里只校验 system + user prompt 文本部分。
  checkPromptBudget({
    systemPrompt,
    userPrompt: userPromptText,
    modelId,
    maxTokens,
    repoRoot,
  })

  const body = {
    model: modelId,
    max_tokens: maxTokens,
    messages: [
      { role: 'system', content: systemPrompt },
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: imageUrl } },
          { type: 'text', text: userPromptText },
        ],
      },
    ],
  }

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  })

  if (!res.ok) {
    const errText = await res.text().catch(() => '')
    const e = new Error(`vision LLM HTTP ${res.status}: ${errText.slice(0, 200)}`)
    e.status = res.status
    throw e
  }

  const data = await res.json()
  const text = data?.choices?.[0]?.message?.content || ''
  return {
    text: typeof text === 'string' ? text.trim() : '',
    model: data?.model || modelId,
    usage: data?.usage,
  }
}

// ---------- appendAssetIndex ----------

/**
 * append 一行 JSON 到 tenant/<id>/wiki/assets/index.jsonl。
 * 父目录不存在则创建。POC 单进程不加文件锁。
 *
 * @param {string} tenantAbs - tenant_dir 绝对路径
 * @param {object} record
 * @returns {Promise<string>} - index.jsonl 绝对路径
 */
export async function appendAssetIndex(tenantAbs, record) {
  if (!tenantAbs) throw new Error('appendAssetIndex: tenantAbs is required')
  if (!record || typeof record !== 'object') throw new Error('appendAssetIndex: record must be an object')
  const dir = path.join(tenantAbs, 'wiki', 'assets')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'index.jsonl')
  fs.appendFileSync(file, JSON.stringify(record) + '\n', 'utf8')
  return file
}

// ---------- processAssets (主入口) ----------

/**
 * 主入口：读 raw → 解析 Image inventory → 逐图 download/upload/ocr/context/append。
 * 单图独立 try/catch；fail-soft；返回统计。
 *
 * @param {{
 *   rawMarkdownPath: string,    // raw markdown 物理绝对路径（仅用于 raw_source 字段）
 *   rawSourceLogical: string,   // raw_source 写入索引的逻辑路径（相对 tenant/<id>/）
 *   rawMarkdown?: string,       // 可选：直接传 raw 内容，否则从 path 读
 *   wikiPageLogical: string,    // 草稿 wiki 逻辑路径（相对 tenant/<id>/）
 *   tenantAbs: string,
 *   uploader?: KdocsTeamUploader,
 *   uploaderMode?: 'mock' | 'real' | 'dry',
 *   vision?: { modelId, apiKey, endpoint?, enabled? },
 *   options?: object             // override DEFAULTS
 * }} args
 * @returns {Promise<{processed:number, success:number, failed:number, skipped:number, records:Array, model:string|null}>}
 */
export async function processAssets(args) {
  const {
    rawMarkdownPath,
    rawSourceLogical,
    rawMarkdown,
    wikiPageLogical,
    tenantAbs,
    uploader: providedUploader,
    uploaderMode = 'mock',
    vision = null,
    options = {},
  } = args
  if (!tenantAbs) throw new Error('processAssets: tenantAbs is required')
  if (!rawSourceLogical) throw new Error('processAssets: rawSourceLogical is required')

  const maxCount = options.asset_per_page_max_count ?? DEFAULTS.asset_per_page_max_count
  const charsBefore = options.asset_context_window_chars ?? DEFAULTS.asset_context_window_chars
  const charsAfter = options.asset_context_window_chars ?? DEFAULTS.asset_context_window_chars
  const maxBytes = options.asset_max_bytes ?? DEFAULTS.asset_max_bytes

  const text = rawMarkdown ?? (rawMarkdownPath ? fs.readFileSync(rawMarkdownPath, 'utf8') : '')
  const inventory = parseImageInventory(text)
  if (inventory.length === 0) {
    return { processed: 0, success: 0, failed: 0, skipped: 0, records: [], model: null }
  }

  // 截尾保护
  const items = inventory.slice(0, maxCount)
  const skipped = inventory.length - items.length

  const uploader = providedUploader || new KdocsTeamUploader({ mode: uploaderMode, tenantAbs })

  // dedup：先把现有 index.jsonl 在窗口内的 sha256 → cloud_url 表读进来
  const dedupMap = loadAssetDedupMap(tenantAbs, options.asset_dedup_window_days ?? DEFAULTS.asset_dedup_window_days)

  const records = []
  let success = 0
  let failed = 0
  let modelUsed = null

  for (const item of items) {
    const record = baseRecord({ rawSourceLogical, wikiPageLogical, original_url: item.url, alt: item.alt })
    try {
      // (a) download + hash
      const dl = await downloadAndHash(item.url, { maxBytes })
      if (dl.oversize) {
        record.status = 'oversize'
        record.error_reason = `byteLength=${dl.byteLength} > maxBytes=${maxBytes}`
        records.push(record)
        failed += 1
        continue
      }
      record.sha256 = dl.sha256
      record.id = `img-${dl.sha256.slice(0, 12)}`

      // (b) dedup → 复用 cloud_url 跳上传
      let cloud_url
      if (dedupMap.has(dl.sha256)) {
        cloud_url = dedupMap.get(dl.sha256)
      } else {
        const upRes = await uploadAsset({
          buffer: dl.buffer,
          sha256: dl.sha256,
          filename: deriveFilename(item.url, dl.contentType),
          contentType: dl.contentType,
          uploader,
        })
        if (!upRes.ok) throw new Error(`upload failed: ${upRes.error || 'unknown'}`)
        cloud_url = upRes.url
        dedupMap.set(dl.sha256, cloud_url)
      }
      record.cloud_url = cloud_url
      record.uploaded_at = nowIso()

      // (c) extract context
      const ctx = extractContextWindow(text, item.url, { charsBefore, charsAfter, alt: item.alt })
      record.context_before = ctx.context_before
      record.context_after = ctx.context_after

      // (d) OCR
      if (vision && vision.enabled !== false && vision.modelId && vision.apiKey) {
        try {
          const ocr = await ocrViaVisionLLM({
            imageUrl: item.url,
            modelId: vision.modelId,
            apiKey: vision.apiKey,
            endpoint: vision.endpoint,
            maxTokens: options.asset_ocr_max_tokens ?? DEFAULTS.asset_ocr_max_tokens,
            repoRoot: vision.repoRoot,
          })
          record.ocr_text = ocr.text === 'NO_TEXT' ? '' : ocr.text
          record.model = ocr.model
          modelUsed = modelUsed || ocr.model
          record.status = 'ready'
        } catch (ocrErr) {
          record.status = 'ocr-failed'
          record.error_reason = `ocr: ${ocrErr.message || String(ocrErr)}`.slice(0, 240)
        }
      } else {
        // 无 vision tier 配置 → ocr 跳过但仍标 ready（已有 cloud_url + 邻近文本）
        record.status = 'ready'
        record.ocr_text = ''
      }

      // (e) append
      await appendAssetIndex(tenantAbs, record)
      records.push(record)
      if (record.status === 'ready') success += 1
      else failed += 1
    } catch (err) {
      record.status = inferStatus(err) || 'upload-failed'
      record.error_reason = (err && err.message ? err.message : String(err)).slice(0, 240)
      try {
        await appendAssetIndex(tenantAbs, record)
      } catch {
        // index 都写不进去就算了，stderr 一下
        process.stderr.write(`[asset-pipeline] failed to append failed-record: ${err.message}\n`)
      }
      records.push(record)
      failed += 1
    }
  }

  return {
    processed: items.length,
    success,
    failed,
    skipped,
    records,
    model: modelUsed,
  }
}

// ---------- internal helpers ----------

function baseRecord({ rawSourceLogical, wikiPageLogical, original_url, alt }) {
  return {
    id: '',
    raw_source: rawSourceLogical,
    wiki_page: wikiPageLogical || '',
    original_url,
    cloud_url: '',
    local_path: null,
    sha256: '',
    alt: alt || '',
    context_before: '',
    context_after: '',
    ocr_text: '',
    captured_at: nowIso(),
    uploaded_at: '',
    status: 'pending',
    model: '',
  }
}

function nowIso() {
  return new Date().toISOString()
}

function inferStatus(err) {
  const msg = (err && err.message) || ''
  if (/oversize|maxBytes/i.test(msg)) return 'oversize'
  if (/ocr/i.test(msg)) return 'ocr-failed'
  if (/download|HTTP|fetch/i.test(msg)) return 'upload-failed'
  return null
}

/**
 * 解析 raw markdown 末尾的 `## Image inventory` 段（clipper v0.5 输出格式）：
 *   1. alt — https://example.com/a.jpg
 * 同时兼容正文中的 ![alt](url) 直接出现。
 * 返回唯一 url 列表（顺序保留首次出现）。
 */
export function parseImageInventory(text) {
  if (!text) return []
  const seen = new Set()
  const out = []

  // 正文 ![alt](url) 直接扫一遍
  const inlineRe = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g
  let m
  while ((m = inlineRe.exec(text)) !== null) {
    const url = m[2].trim()
    if (!url || seen.has(url)) continue
    seen.add(url)
    out.push({ alt: m[1].trim() || 'image', url })
  }

  // ## Image inventory 段
  const idx = text.indexOf('## Image inventory')
  if (idx >= 0) {
    const tail = text.slice(idx)
    const lineRe = /^\s*(\d+)\.\s+(.*?)\s+—\s+(\S+)\s*$/gm
    let lm
    while ((lm = lineRe.exec(tail)) !== null) {
      const url = lm[3].trim()
      const alt = lm[2].trim()
      if (!url || seen.has(url)) continue
      seen.add(url)
      out.push({ alt: alt && alt !== 'image' ? alt : 'image', url })
    }
  }

  return out
}

function deriveFilename(url, contentType) {
  try {
    const u = new URL(url)
    const last = u.pathname.split('/').pop() || ''
    if (last && /\.[A-Za-z0-9]{2,5}$/.test(last)) return last
  } catch {
    // fallthrough
  }
  const ext = extFromContentType(contentType)
  return `image${ext}`
}

function extFromContentType(ct) {
  if (!ct) return '.bin'
  const map = {
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/png': '.png',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'image/svg+xml': '.svg',
    'image/bmp': '.bmp',
  }
  return map[ct.toLowerCase()] || '.bin'
}

function loadAssetDedupMap(tenantAbs, windowDays) {
  const file = path.join(tenantAbs, 'wiki', 'assets', 'index.jsonl')
  if (!fs.existsSync(file)) return new Map()
  const cutoff = Date.now() - windowDays * 24 * 60 * 60 * 1000
  const text = fs.readFileSync(file, 'utf8')
  const map = new Map()
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim()
    if (!t) continue
    let row
    try {
      row = JSON.parse(t)
    } catch {
      continue
    }
    if (!row.sha256 || !row.cloud_url) continue
    if (row.uploaded_at) {
      const ts = Date.parse(row.uploaded_at)
      if (Number.isFinite(ts) && ts < cutoff) continue
    }
    if (!map.has(row.sha256)) map.set(row.sha256, row.cloud_url)
  }
  return map
}

// ---------- self-test ----------

if (process.argv[1] && process.argv[1].endsWith('asset-pipeline.mjs') && process.argv.includes('--self-test')) {
  await runSelfTest()
}

async function runSelfTest() {
  console.log('[asset-pipeline] self-test starting...')

  // 1. parseImageInventory
  const sampleRaw = [
    '# 文章',
    '正文段落 1。看下图：',
    '![组织架构图](https://example.com/img1.png)',
    '后续段落，介绍产品线。',
    '',
    '## Image inventory',
    '',
    '1. 组织架构图 — https://example.com/img1.png',
    '2. 渠道分布 — https://example.com/img2.jpg',
  ].join('\n')
  const inv = parseImageInventory(sampleRaw)
  console.log('  parseImageInventory:', inv.length, 'images')
  if (inv.length !== 2) throw new Error('expected 2 images')

  // 2. extractContextWindow
  const ctx = extractContextWindow(sampleRaw, 'https://example.com/img1.png', { charsBefore: 80, charsAfter: 80 })
  console.log('  extractContextWindow:', ctx)
  if (ctx.located !== 'url') throw new Error('expected url match')

  // 3. mock uploader + appendAssetIndex
  const tmpTenant = fs.mkdtempSync(path.join(process.cwd(), '.asset-pipeline-test-'))
  try {
    const uploader = new KdocsTeamUploader({ mode: 'mock', tenantAbs: tmpTenant })
    const sha256 = crypto.createHash('sha256').update('hello').digest('hex')
    const upRes = await uploadAsset({
      buffer: Buffer.from('hello'),
      sha256,
      filename: 'test.png',
      contentType: 'image/png',
      uploader,
    })
    console.log('  uploadAsset (mock):', upRes.url)
    if (!upRes.ok || !upRes.url.startsWith('local://')) throw new Error('mock upload failed')

    const record = {
      id: `img-${sha256.slice(0, 12)}`,
      raw_source: 'raw/test.md',
      wiki_page: 'wiki/test.md',
      original_url: 'https://example.com/img1.png',
      cloud_url: upRes.url,
      sha256,
      alt: '组织架构图',
      context_before: '看下图：',
      context_after: '后续段落，介绍产品线。',
      ocr_text: '',
      captured_at: nowIso(),
      uploaded_at: nowIso(),
      status: 'ready',
      model: '',
    }
    const indexFile = await appendAssetIndex(tmpTenant, record)
    console.log('  appendAssetIndex:', indexFile)
    const written = fs.readFileSync(indexFile, 'utf8')
    if (!written.includes(sha256)) throw new Error('append failed')

    // 4. processAssets end-to-end (vision disabled, mock uploader)
    const rawPath = path.join(tmpTenant, 'sample.md')
    fs.writeFileSync(rawPath, sampleRaw, 'utf8')

    // mock fetch globally for download (only example.com)
    const origFetch = globalThis.fetch
    globalThis.fetch = async (url) => {
      if (typeof url === 'string' && url.startsWith('https://example.com/')) {
        return new Response(Buffer.from('FAKE_IMAGE_BYTES'), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        })
      }
      return origFetch(url)
    }
    try {
      const res = await processAssets({
        rawMarkdownPath: rawPath,
        rawSourceLogical: 'raw/sample.md',
        wikiPageLogical: 'wiki/sample.md',
        tenantAbs: tmpTenant,
        uploaderMode: 'mock',
        vision: { enabled: false },
      })
      console.log('  processAssets:', res)
      if (res.processed !== 2 || res.success !== 2) {
        throw new Error(`expected 2/2 success, got ${res.success}/${res.processed}`)
      }
    } finally {
      globalThis.fetch = origFetch
    }

    console.log('[asset-pipeline] self-test OK')
  } finally {
    fs.rmSync(tmpTenant, { recursive: true, force: true })
  }
}

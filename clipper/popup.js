const captureBtn = document.getElementById('captureBtn')
const saveAsBtn = document.getElementById('saveAsBtn')
const copyBtn = document.getElementById('copyBtn')
const statusEl = document.getElementById('status')
const previewEl = document.getElementById('preview')
const serverUrlInput = document.getElementById('serverUrlInput')
const saveServerBtn = document.getElementById('saveServerBtn')

captureBtn.addEventListener('click', () => captureCurrentPage({ action: 'download', saveAs: false }))
saveAsBtn.addEventListener('click', () => captureCurrentPage({ action: 'download', saveAs: true }))
copyBtn.addEventListener('click', () => captureCurrentPage({ action: 'copy' }))
saveServerBtn.addEventListener('click', () => saveServerUrl())

loadServerUrl()

async function loadServerUrl() {
  try {
    const stored = await chrome.storage.sync.get('serverUrl')
    if (stored && typeof stored.serverUrl === 'string') serverUrlInput.value = stored.serverUrl
  } catch {
    /* storage 不可用就让 input 空着，fallback 仍走 localhost */
  }
}

async function saveServerUrl() {
  const value = (serverUrlInput.value || '').trim().replace(/\/+$/, '')
  if (!value) {
    try { await chrome.storage.sync.remove('serverUrl') } catch { /* noop */ }
    setStatus('已清空：将使用 localhost fallback。')
    return
  }
  if (!/^https?:\/\//i.test(value)) {
    setStatus('URL 需以 http:// 或 https:// 开头。', true)
    return
  }
  try {
    await chrome.storage.sync.set({ serverUrl: value })
    setStatus(`已保存：${value}`)
  } catch (err) {
    setStatus(`保存失败：${err.message || err}`, true)
  }
}

async function captureCurrentPage(options) {
  setStatus('正在读取当前页面...')
  setButtonsDisabled(true)
  previewEl.hidden = true
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
    if (!tab?.id) throw new Error('找不到当前标签页')

    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: extractPageAsMarkdown,
    })
    if (!result?.markdown) throw new Error('页面没有可采集正文')

    const markdown = buildRawDocument(result)

    if (options.action === 'copy') {
      await navigator.clipboard.writeText(markdown)
      previewEl.textContent = markdown.slice(0, 1200)
      previewEl.hidden = false
      setStatus('Markdown 已复制。可粘贴到 raw/media/ 或 raw/inbox/ 下的新 .md 文件。')
      return
    }

    const saveOptions = { saveAs: options.saveAs, forceDownload: Boolean(options.saveAs) }
    const saveResult = await saveMarkdown(result, saveOptions)

    previewEl.textContent = markdown.slice(0, 1200)
    previewEl.hidden = false

    if (saveResult.target === 'server') {
      setStatus(`已直接落到仓库 ${saveResult.server.path}（tenant ${saveResult.server.tenant_id}，${saveResult.server.bytes} bytes）`)
    } else if (options.saveAs) {
      setStatus(`已生成 ${saveResult.filename}。请选择保存到 raw/media/ 或 raw/inbox/`)
    } else {
      setStatus(`未连上 dev server (5173)，已下载到浏览器默认下载目录的 llm-wiki-raw/ 子目录：${saveResult.filename}`)
    }
  } catch (err) {
    setStatus(err.message || String(err), true)
  } finally {
    setButtonsDisabled(false)
  }
}

function setButtonsDisabled(disabled) {
  captureBtn.disabled = disabled
  saveAsBtn.disabled = disabled
  copyBtn.disabled = disabled
}

function setStatus(message, isError = false) {
  statusEl.textContent = message
  statusEl.classList.toggle('error', isError)
}

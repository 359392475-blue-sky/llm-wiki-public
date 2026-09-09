importScripts('clipper-core.js')

const MENU_ID = 'llm-wiki-clip-current-page'

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: MENU_ID,
    title: '采集到 LLM Wiki raw（快速下载）',
    contexts: ['page', 'selection', 'link'],
  })
})

function setBadge(text, color, durationMs = 6000) {
  chrome.action.setBadgeText({ text })
  if (color) chrome.action.setBadgeBackgroundColor({ color })
  if (text && durationMs > 0) {
    setTimeout(() => chrome.action.setBadgeText({ text: '' }), durationMs)
  }
}

const NOTIFICATION_ID = 'llm-wiki-clipper-status'

function showSystemNotification(level, message) {
  const titles = {
    ok: '✓ 已采集到 LLM Wiki',
    warn: '⚠ 已下载到本地（仓库未连）',
    error: '✕ 采集失败',
    info: 'LLM Wiki Clipper',
  }
  chrome.notifications.clear(NOTIFICATION_ID, () => {
    chrome.notifications.create(NOTIFICATION_ID, {
      type: 'basic',
      iconUrl: 'icon-128.png',
      title: titles[level] || titles.info,
      message,
      priority: level === 'error' ? 2 : 0,
    }, () => {
      // ignore lastError; notification 在某些 OS（macOS Do-not-disturb）会被吞但不致命
      void chrome.runtime.lastError
    })
  })
}

async function showInPageToast(tabId, message, level) {
  if (!tabId) return
  const colors = { ok: '#16a34a', warn: '#d97706', error: '#dc2626', info: '#475569' }
  const bg = colors[level] || colors.info
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (msg, color) => {
        const id = '__llm_wiki_clipper_toast'
        document.getElementById(id)?.remove()
        const el = document.createElement('div')
        el.id = id
        el.textContent = msg
        Object.assign(el.style, {
          position: 'fixed',
          right: '20px',
          bottom: '20px',
          zIndex: '2147483647',
          padding: '12px 16px',
          borderRadius: '8px',
          background: color,
          color: '#fff',
          fontSize: '14px',
          lineHeight: '1.4',
          fontFamily: 'system-ui, -apple-system, sans-serif',
          boxShadow: '0 4px 14px rgba(0,0,0,.25)',
          maxWidth: '360px',
          wordBreak: 'break-word',
          opacity: '0',
          transition: 'opacity .2s ease',
        })
        document.body.appendChild(el)
        requestAnimationFrame(() => { el.style.opacity = '1' })
        setTimeout(() => {
          el.style.opacity = '0'
          setTimeout(() => el.remove(), 250)
        }, 4500)
      },
      args: [message, bg],
    })
  } catch {
    // chrome:// / 受限页面 inject 失败，忽略，badge 仍生效
  }
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== MENU_ID || !tab?.id) return
  setBadge('…', '#475569', 0)
  try {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: extractPageAsMarkdown,
    })
    if (!result?.markdown) throw new Error('页面没有可采集正文')
    const saveResult = await saveMarkdown(result, { saveAs: false })
    if (saveResult.target === 'server') {
      setBadge('✓', '#16a34a')
      const msg = `${saveResult.server.path}（tenant ${saveResult.server.tenant_id}）`
      showSystemNotification('ok', msg)
      await showInPageToast(tab.id, `✓ 已落到仓库 ${msg}`, 'ok')
    } else {
      setBadge('DL', '#d97706')
      const msg = `dev server 未运行，已下载到 Downloads/${saveResult.filename}`
      showSystemNotification('warn', msg)
      await showInPageToast(tab.id, msg, 'warn')
    }
  } catch (err) {
    setBadge('!', '#dc2626', 8000)
    const msg = err.message || String(err)
    showSystemNotification('error', msg)
    showInPageToast(tab.id, `采集失败：${msg}`, 'error').catch(() => {})
  }
})

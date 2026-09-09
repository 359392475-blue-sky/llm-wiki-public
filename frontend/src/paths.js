/**
 * 路径与 API 抽象（ADR-002）：运行时代码不出现仓库绝对路径。
 * 开发态由 Vite 插件提供 /__api/wiki/*；日后可改为远端 origin + fetch。
 */
export function apiBase() {
  return ''
}

export function getSelectedTenant() {
  return localStorage.getItem('llm_wiki_tenant') || ''
}

export function setSelectedTenant(id) {
  if (id) localStorage.setItem('llm_wiki_tenant', id)
  else localStorage.removeItem('llm_wiki_tenant')
}

function appendTenant(url) {
  const t = getSelectedTenant()
  if (!t) return url
  const sep = url.includes('?') ? '&' : '?'
  return `${url}${sep}tenant=${encodeURIComponent(t)}`
}

export function tenantsUrl() {
  return `${apiBase()}/__api/tenants`
}

export function wikiPagesUrl() {
  return appendTenant(`${apiBase()}/__api/wiki/pages`)
}

export function wikiRawUrl(relPath) {
  const q = encodeURIComponent(relPath)
  return appendTenant(`${apiBase()}/__api/wiki/raw?path=${q}`)
}

export function proposalsUrl() {
  return appendTenant(`${apiBase()}/__api/wiki/proposals`)
}

export function proposalRawUrl(relPath) {
  const q = encodeURIComponent(relPath)
  return appendTenant(`${apiBase()}/__api/proposals/raw?path=${q}`)
}

export function entityMapUrl() {
  return appendTenant(`${apiBase()}/__api/entity-map`)
}

export function rawDocsUrl() {
  return appendTenant(`${apiBase()}/__api/raw/docs`)
}

export function metricsUrl() {
  return appendTenant(`${apiBase()}/__api/metrics`)
}

export function tenantConfigUrl() {
  return appendTenant(`${apiBase()}/__api/tenant-config`)
}

export function wikiAssetsUrl() {
  return appendTenant(`${apiBase()}/__api/wiki/assets`)
}

export function inboxUrl() {
  return appendTenant(`${apiBase()}/__api/raw/inbox`)
}

export function ingestRunUrl() {
  return appendTenant(`${apiBase()}/__api/raw/ingest`)
}

export function fromMissQueryUrl() {
  return appendTenant(`${apiBase()}/__api/proposals/from-miss-query`)
}

export function proposalDraftUrl() {
  return appendTenant(`${apiBase()}/__api/proposals/draft`)
}

export function proposalDraftToRawUrl() {
  return appendTenant(`${apiBase()}/__api/proposals/draft-to-raw`)
}

/**
 * tools/lib/tenant-paths.mjs — ADR-019 多租户 overlay 路径解析
 *
 * 基座（schema/page-templates/, schema/workflows/, tools/, frontend/, raw/inbox/proposals/README.md
 * 等）保持 tenant-agnostic。所有 tenant 私有内容（wiki/, raw/media/, raw/inbox/proposals/{archived,rejected}/,
 * schema/entity-map.jsonl, schema/chunk-manifest.jsonl, research/ 实跑分析, docs/archive/, dist/, HANDOFF.md）
 * 落到 `tenant/<id>/` 子树下。
 *
 * 工具与前端通过本模块统一解析路径，禁止再硬编码 'wiki/...' / 'schema/entity-map.jsonl' / ...
 * 切换 tenant 只需修改根 tenant.md 的 active_tenant + tenant_dir 两字段。
 */
import fs from 'node:fs'
import path from 'node:path'

let _cache = null

function parseFrontmatterYaml(text) {
  if (!text || !text.startsWith('---')) return {}
  const end = text.indexOf('\n---', 3)
  if (end < 0) return {}
  const yaml = text.slice(3, end).trim()
  const data = {}
  for (const line of yaml.split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
    if (!m) continue
    let v = m[2].trim()
    const arr = parseInlineArray(v)
    if (arr) {
      data[m[1]] = arr
      continue
    }
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1)
    }
    data[m[1]] = v
  }
  return data
}

function parseInlineArray(value) {
  if (!value) return null
  const m = value.match(/^\[(.*)\]$/)
  if (!m) return null
  const inner = m[1].trim()
  if (!inner) return []
  return inner
    .split(',')
    .map((s) => s.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean)
}

export function loadTenantConfig(repoRoot) {
  if (_cache && _cache.repoRoot === repoRoot) return _cache.config
  const tenantMd = path.join(repoRoot, 'tenant.md')
  if (!fs.existsSync(tenantMd)) {
    throw new Error(
      `tenant.md not found at ${tenantMd}; required by ADR-019. ` +
        `创建一个 frontmatter 含 active_tenant + tenant_dir 的 tenant.md，或 ` +
        `复制基座时把 tenant/<your-id>/ 子树备好。`,
    )
  }
  const fm = parseFrontmatterYaml(fs.readFileSync(tenantMd, 'utf8'))
  if (!fm.active_tenant || !fm.tenant_dir) {
    throw new Error('tenant.md frontmatter missing active_tenant or tenant_dir')
  }
  const tenantDirRel = fm.tenant_dir.replace(/\/+$/, '')
  const tenantAbs = path.join(repoRoot, tenantDirRel)
  if (!fs.existsSync(tenantAbs)) {
    throw new Error(`tenant_dir does not exist: ${tenantAbs}`)
  }
  const config = {
    activeTenant: fm.active_tenant,
    tenantDirRel,
    tenantAbs,
  }
  // 二次读 tenant 自身的 tenant.md，解析 seed_keywords / search_placeholder / persona_prompt_zh
  const innerTenantMd = path.join(tenantAbs, 'tenant.md')
  if (fs.existsSync(innerTenantMd)) {
    const inner = parseFrontmatterYaml(fs.readFileSync(innerTenantMd, 'utf8'))
    config.businessDomain = inner.business_domain || ''
    config.persona = inner.persona || ''
    config.personaPromptZh = inner.persona_prompt_zh || ''
    config.seedKeywords = Array.isArray(inner.seed_keywords) ? inner.seed_keywords : []
    config.searchPlaceholder = inner.search_placeholder || ''
  }
  _cache = { repoRoot, config }
  return config
}

export function clearTenantCache() {
  _cache = null
}

export function tenantAbs(repoRoot) {
  return loadTenantConfig(repoRoot).tenantAbs
}

export function tenantDirRel(repoRoot) {
  return loadTenantConfig(repoRoot).tenantDirRel
}

export function tenantId(repoRoot) {
  return loadTenantConfig(repoRoot).activeTenant
}

export function tenantBusinessDomain(repoRoot) {
  return loadTenantConfig(repoRoot).businessDomain || ''
}

export function tenantPersonaPromptZh(repoRoot) {
  const cfg = loadTenantConfig(repoRoot)
  return cfg.personaPromptZh || cfg.persona || ''
}

export function tenantSeedKeywords(repoRoot) {
  return loadTenantConfig(repoRoot).seedKeywords || []
}

export function tenantSearchPlaceholder(repoRoot) {
  return loadTenantConfig(repoRoot).searchPlaceholder || ''
}

export function tenantWikiDirAbs(repoRoot) {
  return path.join(tenantAbs(repoRoot), 'wiki')
}

export function tenantWikiLogAbs(repoRoot) {
  return path.join(tenantAbs(repoRoot), 'wiki', 'log.md')
}

export function tenantWikiLogRel(repoRoot) {
  return `${tenantDirRel(repoRoot)}/wiki/log.md`
}

export function tenantEntityMapAbs(repoRoot) {
  return path.join(tenantAbs(repoRoot), 'schema', 'entity-map.jsonl')
}

export function tenantChunkManifestAbs(repoRoot) {
  return path.join(tenantAbs(repoRoot), 'schema', 'chunk-manifest.jsonl')
}

export function tenantRawDirAbs(repoRoot) {
  return path.join(tenantAbs(repoRoot), 'raw')
}

export function tenantProposalsArchivedAbs(repoRoot) {
  return path.join(tenantAbs(repoRoot), 'raw', 'inbox', 'proposals', 'archived')
}

export function tenantProposalsRejectedAbs(repoRoot) {
  return path.join(tenantAbs(repoRoot), 'raw', 'inbox', 'proposals', 'rejected')
}

/**
 * 按 tenantId 创建独立路径上下文（不影响全局 _cache）。
 * 用于 API 按请求 ?tenant= 切换场景。
 */
export function createTenantContext(repoRoot, requestedTenantId) {
  if (!requestedTenantId || !/^[a-zA-Z0-9_-]+$/.test(requestedTenantId)) return null
  const tenantDir = `tenant/${requestedTenantId}`
  const abs = path.join(repoRoot, tenantDir)
  if (!fs.existsSync(abs)) return null
  const innerTenantMd = path.join(abs, 'tenant.md')
  let businessDomain = ''
  let searchPlaceholder = ''
  let seedKeywords = []
  let personaPromptZh = ''
  if (fs.existsSync(innerTenantMd)) {
    const inner = parseFrontmatterYaml(fs.readFileSync(innerTenantMd, 'utf8'))
    businessDomain = inner.business_domain || ''
    searchPlaceholder = inner.search_placeholder || ''
    seedKeywords = Array.isArray(inner.seed_keywords) ? inner.seed_keywords : []
    personaPromptZh = inner.persona_prompt_zh || ''
  }
  return {
    activeTenant: requestedTenantId,
    tenantDirRel: tenantDir,
    tenantAbs: abs,
    wikiDirAbs: path.join(abs, 'wiki'),
    wikiLogAbs: path.join(abs, 'wiki', 'log.md'),
    entityMapAbs: path.join(abs, 'schema', 'entity-map.jsonl'),
    chunkManifestAbs: path.join(abs, 'schema', 'chunk-manifest.jsonl'),
    rawDirAbs: path.join(abs, 'raw'),
    businessDomain,
    searchPlaceholder,
    seedKeywords,
    personaPromptZh,
  }
}

/**
 * 逻辑 wiki 路径（'wiki/foo/bar.md'）→ 物理绝对路径（在当前 tenant 下）。
 * 前端 URL / API 参数仍用逻辑路径，避免暴露 tenant_dir。
 */
export function resolveWikiLogical(repoRoot, logicalRel) {
  if (typeof logicalRel !== 'string' || !logicalRel.startsWith('wiki/')) return null
  if (logicalRel.includes('..')) return null
  const sub = logicalRel.slice('wiki/'.length)
  return path.join(tenantWikiDirAbs(repoRoot), sub)
}

/**
 * 逻辑 proposal 路径 → 物理绝对路径。
 * - 顶层（active pending）：base `raw/inbox/proposals/<file>.md`
 * - archived/<ym>/<file>.md：tenant `tenant/<id>/raw/inbox/proposals/archived/<ym>/<file>.md`
 * - rejected/<file>.md：tenant `tenant/<id>/raw/inbox/proposals/rejected/<file>.md`
 */
export function resolveProposalLogical(repoRoot, logicalRel) {
  if (typeof logicalRel !== 'string' || !logicalRel.startsWith('raw/inbox/proposals/')) return null
  if (logicalRel.includes('..')) return null
  const sub = logicalRel.slice('raw/inbox/proposals/'.length)
  if (sub.startsWith('archived/') || sub.startsWith('rejected/')) {
    return path.join(tenantAbs(repoRoot), 'raw', 'inbox', 'proposals', sub)
  }
  const baseAbs = path.join(repoRoot, 'raw', 'inbox', 'proposals', sub)
  if (fs.existsSync(baseAbs)) return baseAbs
  const tenantAbsPath = path.join(tenantAbs(repoRoot), 'raw', 'inbox', 'proposals', sub)
  if (fs.existsSync(tenantAbsPath)) return tenantAbsPath
  return baseAbs
}

/**
 * 走全部 raw 来源（base raw/ + tenant_dir/raw/）的并集，便于 raw-scan / readRawDocs 等。
 */
export function rawRoots(repoRoot) {
  return [path.join(repoRoot, 'raw'), tenantRawDirAbs(repoRoot)]
}

/**
 * 给定一个绝对路径，返回它对应的"逻辑相对路径"（base 视角）。
 * 用于把 tenant 物理路径反映射回前端使用的 wiki/foo.md / raw/media/foo.md 形式。
 */
export function physicalToLogical(repoRoot, abs) {
  const rel = path.relative(repoRoot, abs).replace(/\\/g, '/')
  const tenantPrefix = `${tenantDirRel(repoRoot)}/`
  if (rel.startsWith(tenantPrefix)) {
    return rel.slice(tenantPrefix.length)
  }
  return rel
}

/**
 * 逻辑 raw 路径（'raw/...'）→ 物理绝对路径。
 * 先看 base raw/，找不到就看 tenant_dir/raw/。proposals 路径走专用 helper。
 */
export function resolveRawLogical(repoRoot, logicalRel) {
  if (typeof logicalRel !== 'string' || !logicalRel.startsWith('raw/')) return null
  if (logicalRel.includes('..')) return null
  if (logicalRel.startsWith('raw/inbox/proposals/')) {
    return resolveProposalLogical(repoRoot, logicalRel)
  }
  const baseAbs = path.join(repoRoot, logicalRel)
  if (fs.existsSync(baseAbs)) return baseAbs
  const tenantPhys = path.join(tenantAbs(repoRoot), logicalRel)
  if (fs.existsSync(tenantPhys)) return tenantPhys
  return null
}

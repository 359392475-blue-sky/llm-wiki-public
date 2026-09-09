#!/usr/bin/env node
/**
 * tools/lint/rebuild-chunk-manifest.mjs — 一次性历史补齐 chunk-manifest.jsonl
 *
 * 用法：
 *   node tools/lint/rebuild-chunk-manifest.mjs              # dry-run 当前 active tenant
 *   node tools/lint/rebuild-chunk-manifest.mjs --write      # 实写当前 active tenant
 *   node tools/lint/rebuild-chunk-manifest.mjs --tenant example-enterprise --write
 *   node tools/lint/rebuild-chunk-manifest.mjs --all --write
 *
 * 性质上属 lint.md §2.i 的"首跑全量重建"分支。当前 100% deterministic Node，
 * 不构成 ADR-009 提前实施。未来 Python 落地时本实现是 ground truth 双跑对拍。
 *
 * 实现：扫 tenant/<id>/wiki/**.md（跳 log.md），逐页跑 splitMarkdown → 全量
 * truncate manifest → 批量 upsert（保证幂等）。
 *
 * 不扫 wiki/cold/**（v0 不覆盖；冷归档实施后扩 --include-cold flag）。
 * 不扫 raw/**（ADR-014 路径 D 走标题/路径/摘录扫描，不需要 raw 段级 manifest）。
 */

import fs from 'node:fs'
import path from 'node:path'
import { splitMarkdown } from '../lib/chunker.mjs'
import { upsertPageManifest, truncateManifest } from '../lib/chunk-manifest.mjs'
import { clearTenantCache, tenantWikiDirAbs, tenantWikiLogAbs, tenantId } from '../lib/tenant-paths.mjs'

const repoRoot = findRepoRoot(process.cwd())
const args = parseArgs(process.argv.slice(2))

if (args.help) {
  printHelp()
  process.exit(0)
}

const targets = resolveTargets(repoRoot, args)
if (targets.length === 0) {
  console.error('no tenant resolved; pass --tenant <id> or --all, or set tenant.md active_tenant')
  process.exit(2)
}

let totalPages = 0
let totalChunks = 0
let totalWarnings = 0
let totalErrors = 0

for (const t of targets) {
  console.log(`\n=== tenant: ${t.id} (${t.dirRel}) ===`)
  const wikiAbs = path.join(repoRoot, t.dirRel, 'wiki')
  if (!fs.existsSync(wikiAbs)) {
    console.warn(`  no wiki/ dir, skip`)
    continue
  }
  const logAbs = path.join(wikiAbs, 'log.md')
  const pages = walk(wikiAbs).filter((p) => {
    if (!p.endsWith('.md')) return false
    if (p === logAbs) return false
    const rel = path.relative(wikiAbs, p)
    if (rel.startsWith('cold/') || rel.startsWith('cold' + path.sep)) return false
    return true
  })
  console.log(`  found ${pages.length} wiki pages`)

  // tenant 切换：clear cache 让 chunk-manifest 模块用新 tenant
  clearTenantCache()
  process.env.LLM_WIKI_TENANT_DIR_OVERRIDE = t.dirRel  // 不影响 loadTenantConfig 但便于诊断

  if (args.write) {
    truncateManifestForTenant(repoRoot, t)
    console.log(`  truncated existing manifest`)
  }

  let pageCount = 0
  let chunkCount = 0
  let warnCount = 0
  const indexedAt = new Date().toISOString()

  for (const abs of pages) {
    const wikiRel = 'wiki/' + path.relative(wikiAbs, abs).split(path.sep).join('/')
    try {
      const md = fs.readFileSync(abs, 'utf8')
      const { chunks, warnings } = splitMarkdown(md)
      pageCount += 1
      chunkCount += chunks.length
      warnCount += warnings.length
      if (args.verbose || warnings.length > 0) {
        console.log(`    ${wikiRel} → ${chunks.length} chunks${warnings.length ? ` (${warnings.length} warning${warnings.length > 1 ? 's' : ''})` : ''}`)
        for (const w of warnings) console.warn(`      [chunker] ${w}`)
      }
      if (args.write) {
        upsertPageManifestForTenant(repoRoot, t, wikiRel, chunks, indexedAt)
      }
    } catch (e) {
      totalErrors += 1
      console.error(`    [error] ${wikiRel}: ${e.message}`)
    }
  }

  console.log(`  ${args.write ? 'wrote' : 'would write'}: ${pageCount} pages, ${chunkCount} chunks, ${warnCount} warnings`)
  totalPages += pageCount
  totalChunks += chunkCount
  totalWarnings += warnCount
}

console.log(`\n=== totals ===`)
console.log(`pages: ${totalPages}, chunks: ${totalChunks}, warnings: ${totalWarnings}, errors: ${totalErrors}`)
if (!args.write) {
  console.log(`\n[dry-run] no manifest changes. Re-run with --write to commit.`)
}

// ============== helpers ==============

/**
 * tenantChunkManifestAbs / upsertPageManifest 当前由 loadTenantConfig 决定 tenant，
 * 而 loadTenantConfig 读 tenant.md。多 tenant 模式下需要直接拼路径绕开 tenant.md。
 */
function manifestPathFor(repoRoot, t) {
  return path.join(repoRoot, t.dirRel, 'schema', 'chunk-manifest.jsonl')
}

function truncateManifestForTenant(repoRoot, t) {
  const abs = manifestPathFor(repoRoot, t)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, '')
}

function upsertPageManifestForTenant(repoRoot, t, pagePath, chunks, indexedAt) {
  const abs = manifestPathFor(repoRoot, t)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  if (!fs.existsSync(abs)) fs.writeFileSync(abs, '')
  const existing = fs.readFileSync(abs, 'utf8').split('\n')
  const kept = existing.filter((line) => {
    if (!line.trim()) return false
    try {
      return JSON.parse(line).page_path !== pagePath
    } catch {
      return true
    }
  })
  const newLines = chunks.map((c) => JSON.stringify({
    page_path: pagePath,
    anchor: c.anchor,
    title: c.title,
    level: c.level,
    tokens: c.tokens,
    content_hash: c.content_hash,
    indexed_at: indexedAt,
  }))
  const out = [...kept, ...newLines].join('\n')
  fs.writeFileSync(abs, out + (out ? '\n' : ''))
}

function resolveTargets(repoRoot, args) {
  if (args.all) {
    const tenantsDir = path.join(repoRoot, 'tenant')
    if (!fs.existsSync(tenantsDir)) return []
    return fs.readdirSync(tenantsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => ({ id: d.name, dirRel: `tenant/${d.name}` }))
  }
  if (args.tenant) {
    return [{ id: args.tenant, dirRel: `tenant/${args.tenant}` }]
  }
  // default: read tenant.md active
  try {
    const id = tenantId(repoRoot)
    return [{ id, dirRel: `tenant/${id}` }]
  } catch {
    return []
  }
}

function parseArgs(argv) {
  const out = { write: false, all: false, tenant: null, verbose: false, help: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--write') out.write = true
    else if (a === '--all') out.all = true
    else if (a === '--verbose' || a === '-v') out.verbose = true
    else if (a === '--help' || a === '-h') out.help = true
    else if (a === '--tenant') out.tenant = argv[++i]
    else if (a.startsWith('--tenant=')) out.tenant = a.slice('--tenant='.length)
  }
  return out
}

function printHelp() {
  console.log(`Usage: node tools/lint/rebuild-chunk-manifest.mjs [options]

Options:
  --tenant <id>   rebuild specific tenant (default: active tenant from tenant.md)
  --all           rebuild every tenant under tenant/*/
  --write         actually write manifest (default: dry-run)
  --verbose, -v   print every page (default: only pages with warnings)
  --help, -h      show this help

Examples:
  node tools/lint/rebuild-chunk-manifest.mjs                  # dry-run active tenant
  node tools/lint/rebuild-chunk-manifest.mjs --tenant example-enterprise --write
  node tools/lint/rebuild-chunk-manifest.mjs --all --write
`)
}

function walk(dir) {
  if (!fs.existsSync(dir)) return []
  const out = []
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, ent.name)
    if (ent.isDirectory()) out.push(...walk(abs))
    else if (ent.isFile()) out.push(abs)
  }
  return out
}

function findRepoRoot(start) {
  let cur = start
  while (cur && cur !== path.dirname(cur)) {
    if (fs.existsSync(path.join(cur, 'tenant.md')) && fs.existsSync(path.join(cur, 'tenant.md'))) return cur
    cur = path.dirname(cur)
  }
  throw new Error('Cannot find llm-wiki repo root (need tenant.md + tenant.md)')
}

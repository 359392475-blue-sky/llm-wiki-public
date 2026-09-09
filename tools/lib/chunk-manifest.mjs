/**
 * tools/lib/chunk-manifest.mjs — chunk-manifest.jsonl 读写（lint.md §2.i 输出契约）
 *
 * SSOT 契约见 schema/workflows/lint.md §2.i 输出契约段（lines 159-172）。
 * 文件格式：每行一条 chunk，字段 {page_path, anchor, title, level, tokens, content_hash, indexed_at}。
 *
 * Public API:
 *   upsertPageManifest(repoRoot, pagePath, chunks, {indexedAt}) — 删除该 page_path 现有行 + 追加新行
 *   loadManifest(repoRoot) → {byPage: Map<pagePath, chunkRow[]>, all: chunkRow[]}
 *   truncateManifest(repoRoot) — 清空 manifest（rebuild CLI 用）
 *
 * 不做 mtime 锁（POC 单机单进程；并发场景留 ADR-018 触发再加）。
 * corrupt 行 stderr 警告但跳过，不抛错。
 */

import fs from 'node:fs'
import path from 'node:path'
import { tenantChunkManifestAbs } from './tenant-paths.mjs'

const MANIFEST_FIELDS = ['page_path', 'anchor', 'title', 'level', 'tokens', 'content_hash', 'indexed_at']

/**
 * 把单页的 chunks upsert 到 manifest（先删旧行，再追加新行）。
 * @param {string} repoRoot
 * @param {string} pagePath 逻辑路径，如 'wiki/products/foo.md'
 * @param {Array<{anchor, title, level, tokens, content_hash}>} chunks
 * @param {{indexedAt?: string}} [opts]
 */
export function upsertPageManifest(repoRoot, pagePath, chunks, opts = {}) {
  const manifestAbs = tenantChunkManifestAbs(repoRoot)
  const indexedAt = opts.indexedAt || new Date().toISOString()
  ensureManifestFile(manifestAbs)

  const existing = readAllLines(manifestAbs)
  const kept = existing.filter((line) => {
    if (!line.trim()) return false
    try {
      const row = JSON.parse(line)
      return row.page_path !== pagePath
    } catch {
      // corrupt 行：保留以免静默丢数据（loadManifest 会跳过 + 警告）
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
  fs.writeFileSync(manifestAbs, out + (out ? '\n' : ''))
}

/**
 * 读全表，按 page_path 索引。
 */
export function loadManifest(repoRoot) {
  const manifestAbs = tenantChunkManifestAbs(repoRoot)
  if (!fs.existsSync(manifestAbs)) return { byPage: new Map(), all: [] }
  const lines = readAllLines(manifestAbs)
  const all = []
  const byPage = new Map()
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.trim()) continue
    try {
      const row = JSON.parse(line)
      if (!validateRow(row)) {
        console.warn(`[chunk-manifest] skip invalid row at line ${i + 1}: missing required field`)
        continue
      }
      all.push(row)
      const list = byPage.get(row.page_path) || []
      list.push(row)
      byPage.set(row.page_path, list)
    } catch (e) {
      console.warn(`[chunk-manifest] skip corrupt line ${i + 1}: ${e.message}`)
    }
  }
  return { byPage, all }
}

/**
 * 清空 manifest（rebuild CLI --write 时用，保证幂等）。
 */
export function truncateManifest(repoRoot) {
  const manifestAbs = tenantChunkManifestAbs(repoRoot)
  ensureManifestFile(manifestAbs)
  fs.writeFileSync(manifestAbs, '')
}

function ensureManifestFile(abs) {
  const dir = path.dirname(abs)
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  if (!fs.existsSync(abs)) fs.writeFileSync(abs, '')
}

function readAllLines(abs) {
  const raw = fs.readFileSync(abs, 'utf8')
  return raw.split('\n')
}

function validateRow(row) {
  for (const f of MANIFEST_FIELDS) {
    if (!(f in row)) return false
  }
  if (row.level !== 'primary' && row.level !== 'secondary') return false
  return true
}

#!/usr/bin/env node
/**
 * Dev helper: scan raw/ sources before running the ingest workflow.
 *
 * Read-only by design. It does not call models and does not modify files.
 */
import fs from 'node:fs'
import path from 'node:path'
import { rawRoots, physicalToLogical, resolveRawLogical } from '../lib/tenant-paths.mjs'

const repoRoot = findRepoRoot(process.cwd())
const args = new Set(process.argv.slice(2))
const asJson = args.has('--json')
const includeProposals = args.has('--include-proposals')

const seen = new Set()
const files = []
for (const root of rawRoots(repoRoot)) {
  if (!fs.existsSync(root)) continue
  for (const abs of walk(root).filter((a) => a.endsWith('.md'))) {
    const logical = physicalToLogical(repoRoot, abs)
    if (!includeProposals && logical.startsWith('raw/inbox/proposals/')) continue
    if (seen.has(logical)) continue
    seen.add(logical)
    files.push(logical)
  }
}
files.sort()

const rows = files.map((rel) => inspectRaw(rel))
const summary = summarize(rows)

if (asJson) {
  console.log(JSON.stringify({ summary, rows }, null, 2))
} else {
  printHuman(summary, rows)
}

function inspectRaw(rel) {
  const abs = resolveRawLogical(repoRoot, rel) || path.join(repoRoot, rel)
  const raw = fs.readFileSync(abs, 'utf8')
  const { data, body } = parseFrontmatter(raw)
  const kind = rel.split('/')[1] || 'raw'
  const isProposal = rel.startsWith('raw/inbox/proposals/')
  const missing = []
  if (!data.title) missing.push('title')
  if (!data.source_url && kind === 'media') missing.push('source_url')
  if (!data.captured_at && data.clipper) missing.push('captured_at')
  const route = isProposal
    ? 'proposal-branch'
    : kind === 'inbox'
      ? 'normal-ingest / category-ambiguous possible'
      : 'normal-ingest'
  const status = missing.length ? 'needs-frontmatter-review' : 'ready'
  return {
    path: rel,
    kind,
    route,
    status,
    title: data.title || fallbackTitle(rel),
    source_url: data.source_url || '',
    clipper: data.clipper || '',
    body_chars: body.trim().length,
    missing,
  }
}

function summarize(rows) {
  const byKind = {}
  for (const row of rows) byKind[row.kind] = (byKind[row.kind] || 0) + 1
  return {
    total: rows.length,
    ready: rows.filter((r) => r.status === 'ready').length,
    needs_frontmatter_review: rows.filter((r) => r.status !== 'ready').length,
    by_kind: byKind,
  }
}

function printHuman(summary, rows) {
  console.log('LLM Wiki raw scan')
  console.log('=================')
  console.log(`total: ${summary.total}`)
  console.log(`ready: ${summary.ready}`)
  console.log(`needs frontmatter review: ${summary.needs_frontmatter_review}`)
  console.log('')
  for (const row of rows) {
    const missing = row.missing.length ? ` missing:${row.missing.join(',')}` : ''
    console.log(`- [${row.status}] ${row.path}`)
    console.log(`  title: ${row.title}`)
    console.log(`  route: ${row.route}; chars:${row.body_chars}${missing}`)
  }
}

function parseFrontmatter(text) {
  if (!text.startsWith('---')) return { data: {}, body: text }
  const end = text.indexOf('\n---', 3)
  if (end < 0) return { data: {}, body: text }
  const yaml = text.slice(3, end).trim()
  const body = text.slice(end + 4).replace(/^\r?\n/, '')
  const data = {}
  for (const line of yaml.split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
    if (!m) continue
    data[m[1]] = unquote(m[2].trim())
  }
  return { data, body }
}

function unquote(value) {
  if (!value) return ''
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1)
  }
  return value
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
    if (fs.existsSync(path.join(cur, 'tenant.md')) && fs.existsSync(path.join(cur, 'raw'))) return cur
    cur = path.dirname(cur)
  }
  throw new Error('Cannot find llm-wiki repo root')
}

function toPosix(value) {
  return value.replace(/\\/g, '/')
}

function fallbackTitle(rel) {
  return rel.split('/').pop().replace(/\.md$/, '')
}

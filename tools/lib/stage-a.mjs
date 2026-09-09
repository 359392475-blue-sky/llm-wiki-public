/**
 * tools/lib/stage-a.mjs — ingest 流水线 §2.A 资产处理 wrapper（P14a / ADR-024）
 *
 * 共享给 tools/ingest/run.mjs（确定性 v0）+ tools/ingest/deepseek-run.mjs（LLM v0.1）。
 *
 * 4 条 opt-in gate（schema/assets.md §4 + workflows/ingest.md §2.A）：
 *   gate-1: schema/model-routing.md 是否登记 vision-* tier（无 → 跳）
 *   gate-2: visibility 风险 — v0 默认放行（review 入口 v0.1 接）
 *   gate-3: runtime-params 启用开关（环境变量 ENABLE_STAGE_A=0 / SKIP_STAGE_A=1 可关）
 *   gate-4: 写一条 stage-a-asset 审计行到 tenant/<id>/wiki/log.md
 *
 * fail-soft：
 *   - 单图失败已在 processAssets 内吃掉（status:*-failed）
 *   - 入口级 catastrophic（云接口全 5xx 或 model-routing 解析炸）→ 写 catastrophic= 行，不抛
 */

import fs from 'node:fs'
import path from 'node:path'
import { processAssets, parseImageInventory } from './asset-pipeline.mjs'
import { tenantWikiLogAbs } from './tenant-paths.mjs'

export async function runStageA({ rawMarkdown, rawSourceLogical, wikiPageLogical, tenantAbs, repoRoot }) {
  if (process.env.SKIP_STAGE_A === '1') {
    console.log('[stage-a] skipped via SKIP_STAGE_A=1')
    return
  }

  // 早退：raw 中无图直接跳，连 vision tier 都不查
  const inventory = parseImageInventory(rawMarkdown)
  if (inventory.length === 0) return

  // gate-1
  const visionTier = readVisionTierFromRouting(repoRoot)
  if (!visionTier) {
    console.log('[stage-a] skipped (gate-1: no vision tier in schema/model-routing.md)')
    return
  }

  // gate-3
  if (process.env.ENABLE_STAGE_A === '0') {
    console.log('[stage-a] skipped via ENABLE_STAGE_A=0')
    return
  }

  const apiKey = process.env[visionTier.apiKeyEnv] || ''
  const vision = apiKey
    ? {
        enabled: true,
        modelId: visionTier.modelId,
        apiKey,
        endpoint: completionEndpoint(visionTier.endpoint),
        repoRoot,
      }
    : { enabled: false }

  if (!apiKey) {
    console.log(`[stage-a] ${visionTier.apiKeyEnv} not set; OCR disabled, will still upload + extract context`)
  }

  let stats
  try {
    stats = await processAssets({
      rawMarkdown,
      rawSourceLogical,
      wikiPageLogical,
      tenantAbs,
      uploaderMode: process.env.KDOCS_MODE || 'mock',
      vision,
    })
  } catch (e) {
    console.warn(`[stage-a] catastrophic failure (fail-soft, ingest still succeeded): ${e.message}`)
    prependStageALog(
      repoRoot,
      `${nowStamp()} | ingest | ${rawSourceLogical} → ${wikiPageLogical} | tier:vision-light | model:${visionTier.modelId} | stage-a-asset | processed=0 success=0 failed=0 catastrophic=${escapeForLog(e.message)}`,
    )
    return
  }

  // gate-4：审计行
  const modelStr = stats.model || (vision.enabled ? visionTier.modelId : 'none')
  prependStageALog(
    repoRoot,
    `${nowStamp()} | ingest | ${rawSourceLogical} → ${wikiPageLogical} | tier:vision-light | model:${modelStr} | stage-a-asset | processed=${stats.processed} success=${stats.success} failed=${stats.failed} skipped=${stats.skipped}`,
  )
  console.log(`[stage-a] processed=${stats.processed} success=${stats.success} failed=${stats.failed} skipped=${stats.skipped}`)
}

function readVisionTierFromRouting(root) {
  const file = path.join(root, 'schema', 'model-routing.md')
  if (!fs.existsSync(file)) return null
  const text = fs.readFileSync(file, 'utf8')
  const line = text.split(/\r?\n/).find((row) => /^\|\s*vision-[A-Za-z0-9_-]+\s*\|/.test(row))
  if (!line) return null
  const cells = line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim())
  const endpoint = cells[3]?.match(/https:\/\/[^`\s（)]+/)?.[0]
  const apiKeyEnv = cells[4]?.match(/env:([A-Z0-9_]+)/)?.[1]
  const modelId = cells[1]?.replace(/`/g, '')
  if (!modelId || !endpoint || !apiKeyEnv) return null
  return { tier: cells[0], modelId, endpoint, apiKeyEnv }
}

function completionEndpoint(baseUrl) {
  return `${String(baseUrl).replace(/\/$/, '')}/chat/completions`
}

function prependStageALog(repoRoot, line) {
  const logPath = tenantWikiLogAbs(repoRoot)
  const raw = fs.readFileSync(logPath, 'utf8')
  const lines = raw.split('\n')
  let insertAt = lines.length
  for (let i = 0; i < lines.length; i++) {
    if (/^\d{4}-\d{2}-\d{2}/.test(lines[i])) {
      insertAt = i
      break
    }
  }
  lines.splice(insertAt, 0, line)
  fs.writeFileSync(logPath, lines.join('\n'))
}

function nowStamp() {
  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function escapeForLog(s) {
  return String(s || '').replace(/[|\n\r]/g, ' ').slice(0, 200)
}

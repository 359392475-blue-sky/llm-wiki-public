/**
 * tools/lib/token-gate.mjs — P4 token 闸门 v0（ADR-023）
 *
 * 启发式 token 估算 + fail-fast 预算校验。给 LLM caller 在 fetch 前用，
 * 防止 prompt 超模型 context_window，同时承载 P4 软上限（4000 tokens）的可调用落点。
 *
 * 不引 tiktoken：v0 用 CJK 1:1 + 拉丁 3.5:1 启发式，留 15% safety margin 吸收偏差。
 * 升级触发：实测偏差 >15% / 4 个以上 LLM caller 共用 / 多 provider 路由（见 ADR-023）。
 *
 * 默认值来自 schema/runtime-params.md §1.7（caller 可 override）。
 *
 * Public API:
 *   estimateTokens(text)
 *   getModelContext(modelId, { repoRoot? })
 *   selectWithinBudget(candidates, { budgetTokens, sortKey?, scoreKey? })
 *   truncateToBudget(text, budgetTokens)
 *   checkPromptBudget({ systemPrompt, userPrompt, modelId, maxTokens, repoRoot? })
 *   class BudgetExceededError
 */

import fs from 'node:fs'
import path from 'node:path'

// ---------- Defaults (mirror schema/runtime-params.md §1.7) ----------

export const DEFAULTS = Object.freeze({
  llm_total_budget_tokens: 4000,
  llm_per_page_soft_cap_tokens: 800,
  llm_estimate_cjk_per_token: 1.0,
  llm_estimate_latin_per_token: 3.5,
  llm_budget_safety_margin: 0.85,
})

const CJK_RE = /[\u4E00-\u9FFF\u3040-\u309F\u30A0-\u30FF\uAC00-\uD7AF]/

// ---------- Error class ----------

export class BudgetExceededError extends Error {
  constructor(message, { actualTokens, budgetTokens, contextWindow, modelId, maxTokens } = {}) {
    super(message)
    this.name = 'BudgetExceededError'
    this.actualTokens = actualTokens
    this.budgetTokens = budgetTokens
    this.contextWindow = contextWindow
    this.modelId = modelId
    this.maxTokens = maxTokens
  }
}

// ---------- estimateTokens ----------

/**
 * 启发式估算文本的 token 数。
 * CJK 字符按 1 char = 1 token；非 CJK 字符按累计 char 数 / 3.5。
 * @param {string} text
 * @returns {number} 四舍五入的整数 token 估算
 */
export function estimateTokens(text) {
  if (!text) return 0
  if (typeof text !== 'string') text = String(text)
  let cjk = 0
  let latin = 0
  for (let i = 0; i < text.length; i++) {
    if (CJK_RE.test(text[i])) cjk++
    else latin++
  }
  const tokens = cjk / DEFAULTS.llm_estimate_cjk_per_token + latin / DEFAULTS.llm_estimate_latin_per_token
  return Math.round(tokens)
}

// ---------- getModelContext ----------

let _modelTableCache = null

/**
 * 解析 schema/model-routing.md §1 表格反查指定 modelId 的 context_window 与 tier。
 * @param {string} modelId
 * @param {{repoRoot?: string}} [opts]
 * @returns {{context_window: number, tier: string} | null} 未找到时返回 null
 */
export function getModelContext(modelId, opts = {}) {
  if (!modelId) return null
  const repoRoot = opts.repoRoot || findRepoRoot(process.cwd())
  const table = loadModelRoutingTable(repoRoot)
  for (const row of table) {
    if (row.modelId === modelId) {
      return { context_window: row.contextWindow, tier: row.tier }
    }
  }
  return null
}

function loadModelRoutingTable(repoRoot) {
  if (_modelTableCache && _modelTableCache.repoRoot === repoRoot) return _modelTableCache.rows
  const file = path.join(repoRoot, 'schema', 'model-routing.md')
  if (!fs.existsSync(file)) {
    process.stderr.write(`[token-gate] model-routing.md not found at ${file}; getModelContext will return null\n`)
    _modelTableCache = { repoRoot, rows: [] }
    return []
  }
  const text = fs.readFileSync(file, 'utf8')
  const rows = parseModelRoutingTable(text)
  _modelTableCache = { repoRoot, rows }
  return rows
}

/**
 * 宽松解析 markdown 表格：取第一段 `| Tier | Model ID | ... | context_window | ... |` 表。
 * 列定位按 header cell 名（大小写不敏感）找 tier / model id / context_window 三列；
 * 解析失败的行 stderr 报具体行号，但不抛错（caller 自行决定）。
 */
function parseModelRoutingTable(text) {
  const lines = text.split(/\r?\n/)
  let headerIdx = -1
  let cols = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line.startsWith('|') || !line.endsWith('|')) continue
    const cells = splitTableRow(line)
    const lower = cells.map((c) => c.toLowerCase())
    const tierCol = lower.findIndex((c) => c === 'tier')
    const modelCol = lower.findIndex((c) => c === 'model id' || c === 'modelid' || c === 'model')
    const ctxCol = lower.findIndex((c) => c === 'context_window' || c === 'context window')
    if (tierCol >= 0 && modelCol >= 0 && ctxCol >= 0) {
      headerIdx = i
      cols = { tierCol, modelCol, ctxCol, total: cells.length }
      break
    }
  }
  if (headerIdx < 0) {
    process.stderr.write(`[token-gate] no model-routing table header with tier/Model ID/context_window columns found\n`)
    return []
  }
  const rows = []
  for (let i = headerIdx + 2; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line.startsWith('|')) break
    if (/^\|[\s|:-]+\|$/.test(line)) continue
    const cells = splitTableRow(line)
    if (cells.length < cols.total) {
      process.stderr.write(`[token-gate] model-routing.md line ${i + 1}: column count mismatch, skipped\n`)
      continue
    }
    const tier = cells[cols.tierCol].trim()
    const modelId = stripBackticks(cells[cols.modelCol]).trim()
    const ctxRaw = cells[cols.ctxCol].replace(/[`,_\s]/g, '')
    const ctxNum = Number.parseInt(ctxRaw, 10)
    if (!tier || !modelId || !Number.isFinite(ctxNum) || ctxNum <= 0) {
      process.stderr.write(`[token-gate] model-routing.md line ${i + 1}: failed to parse, skipped\n`)
      continue
    }
    rows.push({ tier, modelId, contextWindow: ctxNum })
  }
  return rows
}

function splitTableRow(line) {
  return line
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim())
}

function stripBackticks(s) {
  return s.replace(/^`+|`+$/g, '')
}

// ---------- selectWithinBudget ----------

/**
 * 按 sortKey 升序 + scoreKey 降序贪心选取候选，截断超出预算的尾部。
 * 主要给 query.md §7 P4 gate 用（按 depth 升序选页）。
 * @param {Array<{tokens?: number, [k:string]: any}>} candidates
 * @param {{budgetTokens: number, sortKey?: string, scoreKey?: string, tokensKey?: string}} opts
 * @returns {{selected: Array, dropped: Array, totalTokens: number, exceeded: boolean}}
 */
export function selectWithinBudget(candidates, opts) {
  const { budgetTokens } = opts
  if (!Number.isFinite(budgetTokens) || budgetTokens <= 0) {
    throw new Error('selectWithinBudget: budgetTokens must be a positive number')
  }
  const sortKey = opts.sortKey || 'depth'
  const scoreKey = opts.scoreKey || 'score'
  const tokensKey = opts.tokensKey || 'tokens'

  const list = (candidates || []).slice().sort((a, b) => {
    const av = a[sortKey] ?? 0
    const bv = b[sortKey] ?? 0
    if (av !== bv) return av - bv
    const as = a[scoreKey] ?? 0
    const bs = b[scoreKey] ?? 0
    return bs - as
  })

  const selected = []
  const dropped = []
  let total = 0
  let exceeded = false
  for (const item of list) {
    const t = item[tokensKey] ?? estimateTokens(item.text || item.body || '')
    if (total + t <= budgetTokens) {
      selected.push(item)
      total += t
    } else {
      dropped.push(item)
      exceeded = true
    }
  }
  return { selected, dropped, totalTokens: total, exceeded }
}

// ---------- truncateToBudget ----------

/**
 * 字符级二分硬截断到指定 token 预算。v0 仅供 caller 显式调用，gate 不自动用。
 * 保留首部，丢尾部。
 * @param {string} text
 * @param {number} budgetTokens
 * @returns {{text: string, truncated: boolean, originalTokens: number}}
 */
export function truncateToBudget(text, budgetTokens) {
  if (!Number.isFinite(budgetTokens) || budgetTokens <= 0) {
    throw new Error('truncateToBudget: budgetTokens must be a positive number')
  }
  const original = estimateTokens(text)
  if (original <= budgetTokens) {
    return { text, truncated: false, originalTokens: original }
  }
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (estimateTokens(text.slice(0, mid)) <= budgetTokens) lo = mid
    else hi = mid - 1
  }
  return { text: text.slice(0, lo), truncated: true, originalTokens: original }
}

// ---------- checkPromptBudget ----------

/**
 * 高阶 helper：在 LLM fetch 前校验 system+user prompt 是否超 model 的输入预算。
 *   输入预算 = context_window × safety_margin − maxTokens
 * 超限抛 BudgetExceededError；通过则返回估算明细。
 * 找不到 modelId 时退化为 DEFAULTS.llm_total_budget_tokens 作为兜底。
 * @param {{systemPrompt: string, userPrompt: string, modelId: string, maxTokens: number, repoRoot?: string}} opts
 * @returns {{estimatedInput: number, contextWindow: number|null, headroom: number, budgetUsed: number}}
 */
export function checkPromptBudget(opts) {
  const { systemPrompt = '', userPrompt = '', modelId, maxTokens } = opts
  if (!modelId) {
    throw new Error('checkPromptBudget: modelId is required')
  }
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) {
    throw new Error('checkPromptBudget: maxTokens must be a positive number')
  }
  const inputTokens = estimateTokens(systemPrompt) + estimateTokens(userPrompt)
  const ctx = getModelContext(modelId, { repoRoot: opts.repoRoot })

  let inputBudget
  let contextWindow
  if (ctx && ctx.context_window) {
    contextWindow = ctx.context_window
    inputBudget = Math.floor(contextWindow * DEFAULTS.llm_budget_safety_margin) - maxTokens
  } else {
    contextWindow = null
    inputBudget = DEFAULTS.llm_total_budget_tokens - maxTokens
  }

  if (inputBudget <= 0) {
    throw new BudgetExceededError(
      `max_tokens (${maxTokens}) leaves no room for input under context_window=${contextWindow ?? 'unknown'} × ${DEFAULTS.llm_budget_safety_margin}`,
      { actualTokens: inputTokens, budgetTokens: inputBudget, contextWindow, modelId, maxTokens },
    )
  }
  if (inputTokens > inputBudget) {
    throw new BudgetExceededError(
      `prompt input ~${inputTokens} tokens exceeds budget ${inputBudget} (context_window=${contextWindow ?? 'unknown'} × ${DEFAULTS.llm_budget_safety_margin} − max_tokens=${maxTokens})`,
      { actualTokens: inputTokens, budgetTokens: inputBudget, contextWindow, modelId, maxTokens },
    )
  }

  return {
    estimatedInput: inputTokens,
    contextWindow,
    headroom: inputBudget - inputTokens,
    budgetUsed: inputBudget,
  }
}

// ---------- internal helpers ----------

function findRepoRoot(start) {
  let cur = start
  while (cur && cur !== path.dirname(cur)) {
    if (
      fs.existsSync(path.join(cur, 'tenant.md')) &&
      fs.existsSync(path.join(cur, 'schema', 'model-routing.md'))
    ) {
      return cur
    }
    cur = path.dirname(cur)
  }
  throw new Error('token-gate: cannot find llm-wiki repo root (looking for tenant.md + schema/model-routing.md)')
}

export function _resetCache() {
  _modelTableCache = null
}

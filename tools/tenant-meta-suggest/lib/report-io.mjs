// tools/tenant-meta-suggest/lib/report-io.mjs — P15 §2.n 报告读写
//
// 报告 md 是 LLM Wiki 与管理员之间唯一的契约面：
//   - 写：run.mjs 把统计 + LLM 建议渲染成结构化 md，落到 tenant/<id>/reports/tenant-meta-suggest/{YYYYMMDD}.md
//   - 读：apply.mjs 解析 frontmatter + 每条 checkbox 的勾选状态 + 提案值
//
// 解析采用"区段感知 + 行级 regex"策略：
//   - 顶层块：`### N. <fieldname>` 决定当前字段
//   - 子块：`**建议补充**` / `**建议移除**` / `**建议替换**` 决定操作类别
//   - 行：`- [x] | - [ ]` 后跟反引号包裹的 word/value 主体；可选 ` — ` 后接说明文本
//
// apply.mjs 只看 frontmatter 与每条勾选 [x] 的 `payload` 字段，渲染细节（评论、表情、emoji）
// 改动不破坏解析。

import path from 'node:path';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';

import { tenantAbs } from '../../lib/tenant-paths.mjs';
import {
  parseFrontmatter,
  serializeFrontmatter,
} from '../../lib/yaml-frontmatter.mjs';

const FIELDS = ['seed_keywords', 'search_placeholder', 'business_domain', 'persona_prompt_zh'];

export function reportsDirAbs(repoRoot) {
  return path.join(tenantAbs(repoRoot), 'reports', 'tenant-meta-suggest');
}

export function reportPathFor(repoRoot, dateStr) {
  return path.join(reportsDirAbs(repoRoot), `${dateStr}.md`);
}

export async function listReports(repoRoot) {
  const dir = reportsDirAbs(repoRoot);
  if (!existsSync(dir)) return [];
  const entries = await readdir(dir, { withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && /^\d{8}\.md$/.test(e.name))
    .map((e) => path.join(dir, e.name))
    .sort();
}

export async function findLatestReport(repoRoot) {
  const all = await listReports(repoRoot);
  return all.length ? all[all.length - 1] : null;
}

export async function writeReport(repoRoot, dateStr, content) {
  const p = reportPathFor(repoRoot, dateStr);
  await mkdir(path.dirname(p), { recursive: true });
  await writeFile(p, content, 'utf8');
  return p;
}

export async function readReport(reportPath) {
  const text = await readFile(reportPath, 'utf8');
  return parseReportText(text);
}

// === 渲染 ===

export function renderReport({
  tenantId,
  generatedAt,
  generatorVersion,
  sourceCount,
  diff,
  llm,
  currentMeta,
  minEvidence,
  llmTier,
}) {
  const dateLabel = generatedAt.slice(0, 10);
  const fm = serializeFrontmatter({
    type: 'tenant-meta-suggest',
    tenant_id: tenantId,
    generated_at: generatedAt,
    generator_version: generatorVersion || 'v0',
    llm_tier: llmTier || 'light',
    sources_scanned: {
      raw_pages: sourceCount?.raw_pages ?? 0,
      wiki_pages: sourceCount?.wiki_pages ?? 0,
      entity_events: sourceCount?.entity_events ?? 0,
    },
    status: 'pending',
    applied_at: null,
  });

  const lines = [];
  lines.push(fm.trimEnd());
  lines.push('');
  lines.push(`# Tenant 元数据修订建议 — ${tenantId} (${dateLabel})`);
  lines.push('');
  lines.push(
    `> 本报告由 tenant-meta-suggest ${generatorVersion || 'v0'} 生成，依据已入库 ${sourceCount?.raw_pages ?? 0} 篇 raw / ${sourceCount?.wiki_pages ?? 0} 篇 wiki / ${sourceCount?.entity_events ?? 0} 条 entity-map 事件。勾选 \`[x]\` 表示接受，保持 \`[ ]\` 表示驳回；跑 \`tools/tenant-meta-suggest/apply.mjs --report <this-file>\` 落地（P15 / runtime-params §2.9）。`,
  );
  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push('## 轻量字段（统计驱动，可批量勾选）');
  lines.push('');

  // 1. seed_keywords
  lines.push('### 1. seed_keywords');
  lines.push('');
  lines.push(`**当前值**：${jsonInline(currentMeta.seed_keywords || [])}`);
  lines.push('');

  const adds = diff?.seed_keywords?.add || [];
  if (adds.length) {
    lines.push('**建议补充**（按出现频次降序）：');
    for (const a of adds) {
      const srcs = (a.sources || []).slice(0, 3).map(shortenSource).join('、') || '(无来源)';
      lines.push(`- [ ] \`${a.word}\` — 出现 ${a.count} 次（来源：${srcs}${a.sources && a.sources.length > 3 ? ` 等 ${a.sources.length} 处` : ''}）`);
    }
    lines.push('');
  } else {
    lines.push('**建议补充**：无（候选词均未达到 min_evidence 阈值）');
    lines.push('');
  }

  const removes = diff?.seed_keywords?.remove || [];
  if (removes.length) {
    lines.push('**建议移除**（语料证据不足）：');
    for (const r of removes) {
      if (r.level === 'zero') {
        lines.push(`- [ ] \`${r.word}\` — 当前语料 0 命中`);
      } else {
        const sample = r.sample ? `（仅 \`${r.sample.token}\` × ${r.sample.count}）` : '';
        lines.push(`- [ ] \`${r.word}\` — 弱命中 ${r.hits} 次${sample}`);
      }
    }
    lines.push('');
  } else {
    lines.push('**建议移除**：无（当前 seed_keywords 在语料中均有证据）');
    lines.push('');
  }

  // 2. search_placeholder
  lines.push('### 2. search_placeholder');
  lines.push('');
  lines.push(`**当前值**：${quoteString(currentMeta.search_placeholder ?? '')}`);
  lines.push('');
  renderSemanticBlock(lines, 'search_placeholder', llm?.search_placeholder, minEvidence);

  lines.push('---');
  lines.push('');
  lines.push('## 重量字段（语义驱动，建议人工通读全文再决定）');
  lines.push('');

  // 3. business_domain
  lines.push('### 3. business_domain');
  lines.push('');
  lines.push(`**当前值**：${quoteString(currentMeta.business_domain ?? '')}`);
  lines.push('');
  renderSemanticBlock(lines, 'business_domain', llm?.business_domain, minEvidence, true);

  // 4. persona_prompt_zh
  lines.push('### 4. persona_prompt_zh');
  lines.push('');
  lines.push(`**当前值**：${quoteString(currentMeta.persona_prompt_zh ?? '')}`);
  lines.push('');
  renderSemanticBlock(lines, 'persona_prompt_zh', llm?.persona_prompt_zh, minEvidence, true);

  lines.push('---');
  lines.push('');
  lines.push('## 操作');
  lines.push('');
  lines.push('```bash');
  lines.push('# 1. 在编辑器里勾选 [x] 接受、保持 [ ] 驳回');
  lines.push('# 2. 干跑 apply（看 diff 不写入）');
  lines.push(`node tools/tenant-meta-suggest/apply.mjs --report <this-file> --dry-run`);
  lines.push('# 3. 真跑 apply（写回 tenant.md，更新本报告 status）');
  lines.push(`node tools/tenant-meta-suggest/apply.mjs --report <this-file>`);
  lines.push('```');
  lines.push('');

  return lines.join('\n') + '\n';
}

function renderSemanticBlock(lines, fieldName, suggestion, minEvidence, heavyWarn = false) {
  if (!suggestion) {
    lines.push('**建议替换**：（LLM 未给出修订建议，可能因 tier=none 或证据不足）');
    lines.push('');
    return;
  }
  const evidence = (suggestion.evidence_words || []).filter(Boolean);
  const evidenceOk = evidence.length >= (minEvidence || 3);
  lines.push('**建议替换**：');
  if (!evidenceOk) {
    lines.push(`- [ ] ~~\`${suggestion.suggest}\`~~ — ⚠️ 证据词数（${evidence.length}）< min_evidence（${minEvidence}），已自动降级为不可勾选；如需采纳请人工通读语料后手改 tenant.md`);
    if (suggestion.why) lines.push(`  - Why: ${suggestion.why}`);
    if (evidence.length) lines.push(`  - Evidence words: \`${evidence.join('`, `')}\``);
    lines.push('');
    return;
  }
  lines.push(`- [ ] \`${suggestion.suggest}\``);
  if (suggestion.why) lines.push(`  - Why: ${suggestion.why}`);
  lines.push(`  - Evidence words: \`${evidence.join('`, `')}\``);
  if (heavyWarn) {
    lines.push(`  - ⚠️ 重量字段：影响 LLM 全局语境，建议管理员通读 \`tenant/${tenantSafe(suggestion)}/raw/\` 全部语料后再决定`);
  }
  lines.push('');
}

function tenantSafe() {
  // 仅占位 —— renderSemanticBlock 没有 tenantId，提示文案保留 <id> 占位即可。
  return '<id>';
}

function shortenSource(rel) {
  return rel.replace(/^tenant\/[^/]+\/raw\/kdocs\//, 'kdocs/').replace(/\.md$/, '');
}

function jsonInline(arr) {
  return '`' + JSON.stringify(arr) + '`';
}

function quoteString(value) {
  if (value === '' || value == null) return '`(empty)`';
  return '`' + String(value).replace(/`/g, '\\`') + '`';
}

// === 解析 ===

const HEADING_FIELD_RE = /^###\s+\d+\.\s+([A-Za-z_][A-Za-z0-9_]*)\s*$/;
const SUBHEAD_RE = /^\*\*建议(补充|移除|替换)\*\*/;
const CHECKBOX_RE = /^\s*-\s*\[([ xX])\]\s*(.*)$/;
const STRIKE_BACKTICK_RE = /^~~`([^`]+)`~~/;
const BACKTICK_RE = /^`([^`]+)`/;

export function parseReportText(text) {
  const { data, body } = parseFrontmatter(text);
  const items = [];

  const lines = body.split(/\r?\n/);
  let currentField = null;
  let currentOp = null; // 'add' | 'remove' | 'replace'

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fieldM = line.match(HEADING_FIELD_RE);
    if (fieldM) {
      currentField = FIELDS.includes(fieldM[1]) ? fieldM[1] : null;
      currentOp = null;
      continue;
    }
    const subM = line.match(SUBHEAD_RE);
    if (subM) {
      currentOp = subM[1] === '补充' ? 'add' : subM[1] === '移除' ? 'remove' : 'replace';
      continue;
    }
    if (!currentField || !currentOp) continue;

    const cbM = line.match(CHECKBOX_RE);
    if (!cbM) continue;
    const checked = cbM[1].toLowerCase() === 'x';
    const rest = cbM[2];

    // 跳过自降级条目（~~`xxx`~~ 已由 renderer 标记不可采纳）
    if (STRIKE_BACKTICK_RE.test(rest)) continue;

    const valM = rest.match(BACKTICK_RE);
    if (!valM) continue;
    items.push({
      field: currentField,
      op: currentOp,
      value: valM[1],
      checked,
      lineNumber: i + 1,
    });
  }

  return { data, body, items };
}

// 写回报告 frontmatter（仅 status / applied_at）；body 不动。
export async function updateReportStatus(reportPath, statusUpdate) {
  const text = await readFile(reportPath, 'utf8');
  const { data, body } = parseFrontmatter(text);
  const merged = { ...data, ...statusUpdate };
  const fm = serializeFrontmatter(merged);
  await writeFile(reportPath, fm.trimEnd() + '\n' + body, 'utf8');
}

#!/usr/bin/env node
/**
 * tools/tenant-meta-suggest/run.mjs — P15 §2.n CLI
 *
 * 生成 tenant 元数据修订建议报告：
 *   tenant/<id>/reports/tenant-meta-suggest/{YYYYMMDD}.md
 *
 * Flags:
 *   --dry-run       渲染后打印到 stdout，不写文件
 *   --force         忽略频率节流（默认 168h / 周一次）
 *   --mock          跳过真实 LLM 调用，用 mock 建议（不消耗 API key）
 *   --tier <t>      覆盖 LLM tier（light / standard / heavy / none），默认 light
 *   --min-evidence  覆盖 min_evidence（默认 3，runtime-params §1.6）
 *   --freq-hours    覆盖频率节流阈值（默认 168，runtime-params §1.6）
 *
 * Env:
 *   DEEPSEEK_API_KEY            真跑 LLM 时必需（--mock 跳过）
 *   DEEPSEEK_BASE_URL           默认 https://api.deepseek.com
 *   DEEPSEEK_MODEL_LIGHT|STANDARD|HEAVY  覆盖各 tier 模型
 *
 * AI 不直改 tenant.md（P11 / P15）—— 跑 apply.mjs 由管理员勾选 [x] 后落地。
 */

import path from 'node:path';
import fs from 'node:fs';
import { existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';

import { parseFrontmatter } from '../lib/yaml-frontmatter.mjs';
import { tenantAbs, tenantId as tenantIdOf } from '../lib/tenant-paths.mjs';

import { aggregateTenantSignals } from './lib/aggregator.mjs';
import { computeSeedKeywordsDiff, buildLlmContext } from './lib/diff-engine.mjs';
import { suggestSemanticFields } from './lib/llm-suggest.mjs';
import {
  renderReport,
  reportPathFor,
  reportsDirAbs,
  findLatestReport,
  writeReport,
} from './lib/report-io.mjs';

const args = parseArgs(process.argv.slice(2));
const repoRoot = findRepoRoot(process.cwd());

const dryRun = args.has('--dry-run');
const force = args.has('--force');
const mock = args.has('--mock');
const tier = args.value('--tier') || 'light';
const minEvidence = parseInt(args.value('--min-evidence') || '3', 10);
const freqHours = parseFloat(args.value('--freq-hours') || '168');

main().catch((err) => {
  console.error(`tenant-meta-suggest failed: ${err.message}`);
  if (process.env.DEBUG) console.error(err.stack);
  process.exit(1);
});

async function main() {
  const tenantId = tenantIdOf(repoRoot);
  const tenantMdPath = path.join(tenantAbs(repoRoot), 'tenant.md');
  if (!existsSync(tenantMdPath)) {
    throw new Error(`tenant.md not found at ${tenantMdPath}`);
  }
  const tenantMdRaw = await readFile(tenantMdPath, 'utf8');
  const { data: currentMeta } = parseFrontmatter(tenantMdRaw);

  // === 频率节流（除非 --force / --dry-run） ===
  if (!force && !dryRun) {
    const latest = await findLatestReport(repoRoot);
    if (latest) {
      const mtime = statSync(latest).mtimeMs;
      const ageHours = (Date.now() - mtime) / 3600000;
      if (ageHours < freqHours) {
        console.log(
          `skip: 上次报告生成于 ${ageHours.toFixed(1)}h 前 < freq_hours ${freqHours}h（${path.relative(repoRoot, latest)}）`,
        );
        console.log('如需强制重跑，加 --force；只看一眼可加 --dry-run。');
        process.exit(0);
      }
    }
  }

  console.error(`[1/4] 扫 tenant ${tenantId} 语料 …`);
  const signals = await aggregateTenantSignals(repoRoot, {
    logger: (m) => console.error(`  ${m}`),
  });
  const sc = signals.sourceCount;
  console.error(`      raw=${sc.raw_pages} wiki=${sc.wiki_pages} entity-events=${sc.entity_events} 唯一词=${signals.words.size}`);

  console.error('[2/4] 跑 diff-engine（seed_keywords add/remove）…');
  const diff = computeSeedKeywordsDiff(signals, currentMeta.seed_keywords, { minEvidence });
  console.error(
    `      add=${diff.seed_keywords.add.length} remove=${diff.seed_keywords.remove.length}`,
  );

  console.error(`[3/4] 调 LLM (tier=${tier}${mock ? ', mock' : ''}) 出语义字段建议 …`);
  const ctx = buildLlmContext(signals, currentMeta, { minEvidence });
  const llm = await suggestSemanticFields(ctx, { tier, mock });
  if (llm.skipped) {
    console.error(`      ${llm.reason}`);
  } else {
    console.error(`      model=${llm.modelId}`);
    if (llm.usage) console.error(`      tokens=${JSON.stringify(llm.usage)}`);
  }

  console.error('[4/4] 渲染报告 …');
  const generatedAt = new Date().toISOString();
  const report = renderReport({
    tenantId,
    generatedAt,
    generatorVersion: 'v0',
    sourceCount: sc,
    diff,
    llm,
    currentMeta,
    minEvidence,
    llmTier: tier,
  });

  if (dryRun) {
    console.error('--- dry run, report 内容 ↓ ---');
    process.stdout.write(report);
    console.error('--- 未写入文件（dry-run）---');
    return;
  }

  const dateStr = generatedAt.slice(0, 10).replace(/-/g, '');
  const reportPath = await writeReport(repoRoot, dateStr, report);
  console.error(`written: ${path.relative(repoRoot, reportPath)}`);
  console.error(`reports dir: ${path.relative(repoRoot, reportsDirAbs(repoRoot))}/`);
  console.error('');
  console.error('下一步：在编辑器里勾选 [x]，然后跑 apply.mjs：');
  console.error(`  node tools/tenant-meta-suggest/apply.mjs --report ${path.relative(repoRoot, reportPath)} --dry-run`);
}

function parseArgs(argv) {
  const set = new Set(argv);
  return {
    has: (name) => set.has(name),
    value: (name) => {
      const idx = argv.indexOf(name);
      if (idx >= 0 && argv[idx + 1] && !argv[idx + 1].startsWith('--')) return argv[idx + 1];
      return null;
    },
  };
}

function findRepoRoot(start) {
  let cur = start;
  while (cur && cur !== path.dirname(cur)) {
    if (existsSync(path.join(cur, 'PRINCIPLES.md')) && existsSync(path.join(cur, 'tenant.md'))) {
      return cur;
    }
    cur = path.dirname(cur);
  }
  throw new Error('Cannot find repo root (looking for PRINCIPLES.md + tenant.md)');
}

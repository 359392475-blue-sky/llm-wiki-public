#!/usr/bin/env node
/**
 * tools/tenant-meta-suggest/apply.mjs — P15 §2.n 报告采纳器
 *
 * 解析报告内的 [x] 勾选项 → 写回 tenant.md → 更新报告 frontmatter status。
 *
 * 与 ingest run.mjs 一致：默认 dry-run（只 print diff），--yes 才真写。
 *
 * Flags:
 *   --report <path>   报告 md 路径（必需）
 *   --yes             真写 tenant.md + 更新报告 status（默认 dry-run）
 *   --dry-run         显式 dry-run（与默认行为相同）
 *
 * 写入语义：
 *   - seed_keywords.add：append 到当前 seeds 末尾，跳过已存在
 *   - seed_keywords.remove：从当前 seeds 删除，找不到时 warn 但不失败
 *   - {search_placeholder|business_domain|persona_prompt_zh}.replace：值替换
 *   - 多条 replace 同字段勾选 → 拒绝（管理员需自己删一个）
 *   - 报告 status 已经是 applied → 拒绝（防双跑）
 *
 * 报告 status 转移：
 *   - 全部 checkbox 都被勾选 → applied
 *   - 部分勾选 → partially_applied（再次勾选 + 跑可继续推进）
 *   - applied_at: 当次写入的 ISO 时间
 */

import path from 'node:path';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';

import {
  parseFrontmatter,
  serializeFrontmatter,
} from '../lib/yaml-frontmatter.mjs';
import { tenantAbs } from '../lib/tenant-paths.mjs';

import { readReport, updateReportStatus } from './lib/report-io.mjs';

const args = parseArgs(process.argv.slice(2));
const reportArg = args.value('--report');
const yes = args.has('--yes');
const dryRun = !yes;

if (!reportArg) {
  console.error('Usage: node tools/tenant-meta-suggest/apply.mjs --report <path> [--yes]');
  console.error('Default is dry-run (print diff). Pass --yes to actually write tenant.md.');
  process.exit(2);
}

const repoRoot = findRepoRoot(process.cwd());
const reportPath = path.isAbsolute(reportArg) ? reportArg : path.resolve(repoRoot, reportArg);

main().catch((err) => {
  console.error(`apply failed: ${err.message}`);
  if (process.env.DEBUG) console.error(err.stack);
  process.exit(1);
});

async function main() {
  if (!existsSync(reportPath)) {
    throw new Error(`report not found: ${reportPath}`);
  }
  const report = await readReport(reportPath);

  if (report.data.status === 'applied') {
    throw new Error(
      `report status is already 'applied' (applied_at=${report.data.applied_at || 'unknown'}); refusing to re-apply. ` +
        `If you need to apply additional checkboxes, generate a fresh report.`,
    );
  }

  const accepted = report.items.filter((it) => it.checked);
  const totalItems = report.items.length;
  console.log(`report: ${path.relative(repoRoot, reportPath)}`);
  console.log(`status: ${report.data.status || '(none)'}`);
  console.log(`accepted: ${accepted.length} / ${totalItems} checkbox 项`);

  if (!accepted.length) {
    console.log('未勾选任何 [x]，无需 apply。');
    process.exit(0);
  }

  // === 校验：同字段不可多次 replace ===
  const replacePerField = new Map();
  for (const it of accepted) {
    if (it.op !== 'replace') continue;
    if (!replacePerField.has(it.field)) replacePerField.set(it.field, []);
    replacePerField.get(it.field).push(it);
  }
  for (const [field, list] of replacePerField) {
    if (list.length > 1) {
      throw new Error(
        `字段 ${field} 有 ${list.length} 条 replace 同时勾选；管理员需保留至多 1 条 [x]，其它复原 [ ]。`,
      );
    }
  }

  // === 读 tenant.md ===
  const tenantMdPath = path.join(tenantAbs(repoRoot), 'tenant.md');
  if (!existsSync(tenantMdPath)) throw new Error(`tenant.md not found: ${tenantMdPath}`);
  const tenantMdRaw = await readFile(tenantMdPath, 'utf8');
  const { data: oldData, body: tenantBody } = parseFrontmatter(tenantMdRaw);

  // === 计算新 4 字段 ===
  const newData = { ...oldData };
  const seeds = Array.isArray(newData.seed_keywords) ? [...newData.seed_keywords] : [];
  const diffLog = [];

  for (const it of accepted) {
    if (it.field === 'seed_keywords' && it.op === 'add') {
      if (seeds.includes(it.value)) {
        diffLog.push(`  · seed_keywords += ${it.value}（跳过：已存在）`);
      } else {
        seeds.push(it.value);
        diffLog.push(`  + seed_keywords += ${it.value}`);
      }
    } else if (it.field === 'seed_keywords' && it.op === 'remove') {
      const idx = seeds.indexOf(it.value);
      if (idx < 0) {
        diffLog.push(`  · seed_keywords -= ${it.value}（跳过：当前 seeds 不含）`);
      } else {
        seeds.splice(idx, 1);
        diffLog.push(`  - seed_keywords -= ${it.value}`);
      }
    } else if (it.op === 'replace' && (it.field === 'search_placeholder' || it.field === 'business_domain' || it.field === 'persona_prompt_zh')) {
      const old = newData[it.field] ?? '(empty)';
      newData[it.field] = it.value;
      diffLog.push(`  ~ ${it.field}:`);
      diffLog.push(`      旧: ${old}`);
      diffLog.push(`      新: ${it.value}`);
    } else {
      console.warn(`warn: 跳过未识别项 ${it.field}.${it.op} = ${it.value}`);
    }
  }
  newData.seed_keywords = seeds;

  // === 渲染 diff ===
  console.log('');
  console.log('=== 改动预览 ===');
  for (const line of diffLog) console.log(line);
  console.log('');
  console.log(`seed_keywords: ${oldData.seed_keywords?.length || 0} → ${seeds.length} 个`);
  console.log('');

  if (dryRun) {
    console.log('[dry-run] tenant.md 未写。如确认无误，加 --yes 重跑：');
    console.log(`  node tools/tenant-meta-suggest/apply.mjs --report ${path.relative(repoRoot, reportPath)} --yes`);
    process.exit(0);
  }

  // === 写回 tenant.md（保持 YAML key 顺序：用 oldData 的 key 顺序作为骨架） ===
  const orderedNew = {};
  for (const k of Object.keys(oldData)) {
    if (k in newData) orderedNew[k] = newData[k];
  }
  for (const k of Object.keys(newData)) {
    if (!(k in orderedNew)) orderedNew[k] = newData[k];
  }

  const newFm = serializeFrontmatter(orderedNew);
  // newFm 末尾是 `---\n`；extractBody 返回的 body 开头若有 `\n` 即原文中
  // frontmatter 与正文之间的空行。直接拼接保留这一空行格式。
  const bodyToKeep = tenantBody.startsWith('\n') ? tenantBody : '\n' + tenantBody;
  await writeFile(tenantMdPath, newFm + bodyToKeep, 'utf8');
  console.log(`written: ${path.relative(repoRoot, tenantMdPath)}`);

  // === 更新报告 status ===
  const allChecked = accepted.length === totalItems;
  const newStatus = allChecked ? 'applied' : 'partially_applied';
  await updateReportStatus(reportPath, {
    status: newStatus,
    applied_at: new Date().toISOString(),
  });
  console.log(`updated report status: ${newStatus} (applied ${accepted.length}/${totalItems})`);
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

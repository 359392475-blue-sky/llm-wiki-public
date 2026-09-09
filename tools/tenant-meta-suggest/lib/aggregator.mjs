// tools/tenant-meta-suggest/lib/aggregator.mjs — P15 §2.n 输入聚合层
//
// 扫 tenant/<id>/raw/ + tenant/<id>/wiki/ + tenant/<id>/schema/entity-map.jsonl，
// 输出统一的 { words, types, tags, sourceCount } 信号包，供 diff-engine 决策。
//
// 取词策略（v0，无 jieba）：
//   - 英文 / 字母数字混合：[A-Za-z][A-Za-z0-9+#.-]{1,30}（覆盖 OpenClaw / AI / agent / Claude）
//   - 中文：连续 CJK 段（[\u4e00-\u9fff]+）长度 2-6 当作整词候选（覆盖"示例助手"/"提示词"等）
//   - 长 CJK 段（> 6 字）不切词，留给 commit D 的 LLM 阶段语义聚合
//
// 信号源权重：标题 / kdocs_filename / heading / frontmatter.tags >>> 正文段落。
// v0 不读正文段落（信噪比差且文件量大），仅取标题与 heading；后续按需扩展。
//
// raw vs wiki heading 策略（v0.2，2026-04-27 实测纠偏）：
//   - raw/*：扫 H1-H3（KDocs 用户自写章节标题往往是真信号）
//
// entity-map.jsonl 策略（v0.4，2026-04-27 纠偏）：
//   只计事件数，不切 from/to 路径词。理由：路径 token（"wiki" / "product-specs"）
//   会污染 add 候选；wiki 页正文 + frontmatter 已在前面循环扫过，path 信号冗余。
//   - wiki/*：仅扫 H1（H2/H3 是 page-template 固定模板词；ingest 后期会污染 P15 信号源）

import { readdir, readFile, stat } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';

import { parseFrontmatter } from '../../lib/yaml-frontmatter.mjs';
import {
  tenantRawDirAbs,
  tenantWikiDirAbs,
  tenantEntityMapAbs,
} from '../../lib/tenant-paths.mjs';

const TOKEN_EN_RE = /[A-Za-z][A-Za-z0-9+#.-]{1,30}/g;
const TOKEN_CJK_RE = /[\u4e00-\u9fff]+/g;
const HEADING_RE = /^(#{1,3})\s+(.+?)\s*$/;
const FENCE_RE = /^```/;
const SKIP_DIRS = new Set(['_state', 'node_modules', '.git']);

// 中文最常见高频空话；count 阈值会再筛一道，但加这里让 top N 更干净。
const STOPWORDS_ZH = new Set([
  '的', '了', '和', '与', '是', '在', '有', '及', '或', '等', '为', '上', '下',
  '中', '内', '外', '一些', '一个', '一种', '我们', '你们', '他们', '这个', '那个',
  '这些', '那些', '以下', '以上', '可以', '可能', '需要', '应该', '主要', '相关',
  '通过', '基于', '关于', '对于', '由于', '因为', '所以', '但是', '虽然', '同时',
  '另外', '其他', '其中', '此外', '比如', '例如', '即可', '只要', '只需', '内容',
  '部分', '方面', '问题', '情况', '结果', '过程', '方式', '方法', '介绍', '说明',
  '描述', '展示', '处理', '操作', '一是', '二是', '三是', '一下', '一定', '一直',
  '一样', '一般', '一切', '一段',
]);

const STOPWORDS_EN = new Set([
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'and', 'or', 'but', 'if', 'for', 'in', 'on', 'at', 'to', 'of', 'by',
  'this', 'that', 'these', 'those', 'with', 'from', 'as', 'it', 'its',
  'will', 'would', 'should', 'could', 'may', 'might', 'can', 'do', 'does',
  'has', 'have', 'had', 'not', 'no', 'yes', 'we', 'you', 'they', 'he', 'she',
  // P15 v0.1 噪音扩充：实测语料里高频但语义不显著的单词碎片
  // 缩写 / 通用技术词（独立成词时无信息量；多字概念由 LLM 阶段聚合）
  'api', 'system', 'prompt', 'design', 'preview', 'demo', 'beta', 'alpha',
  // 季度 / 时间标签（应作 frontmatter，不作话题词）
  'q1', 'q2', 'q3', 'q4', 'h1', 'h2',
  // 文件后缀残留（kdocs_filename 去后缀已处理，此为兜底）
  'md', 'txt', 'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx',
]);

// P15 v0.1 实测噪音扩充（保守，只列维护者 v2.17 changelog 明确点出的噪音）
const STOPWORDS_ZH_NOISE = [
  '团队接入指南', '废弃', '附录', '备注', '草稿', '随记',
];
for (const w of STOPWORDS_ZH_NOISE) STOPWORDS_ZH.add(w);

export function isStopword(word) {
  if (!word) return true;
  const lower = word.toLowerCase();
  if (STOPWORDS_EN.has(lower)) return true;
  if (STOPWORDS_ZH.has(word)) return true;
  // 纯数字 / 纯短符号
  if (/^[0-9]+$/.test(word)) return true;
  return false;
}

function tokenize(text) {
  if (!text || typeof text !== 'string') return [];
  const tokens = [];
  for (const m of text.matchAll(TOKEN_EN_RE)) {
    // 剥末尾标点：char class 含 .+#- 让 trailing 标点黏进 token（如 "hy3-preview-"），
    // 这里 trim 还字面给报告。
    let tok = m[0].replace(/[.+#-]+$/, '');
    if (tok.length >= 2) tokens.push(tok);
  }
  for (const m of text.matchAll(TOKEN_CJK_RE)) {
    const seg = m[0];
    if (seg.length >= 2 && seg.length <= 6) tokens.push(seg);
  }
  return tokens;
}

function extractHeadings(body, { maxLevel = 3 } = {}) {
  if (!body) return [];
  const lines = body.split(/\r?\n/);
  const out = [];
  let inFence = false;
  for (const line of lines) {
    if (FENCE_RE.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const m = line.match(HEADING_RE);
    if (m && m[1].length <= maxLevel) out.push(m[2]);
  }
  return out;
}

async function walkMarkdown(rootAbs) {
  const out = [];
  if (!existsSync(rootAbs)) return out;
  async function visit(dir) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      if (SKIP_DIRS.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        await visit(full);
      } else if (ent.isFile() && ent.name.endsWith('.md')) {
        out.push(full);
      }
    }
  }
  await visit(rootAbs);
  return out;
}

// Case-fold English-leading tokens so "claw" / "Claw" / "CLAW" 合并；
// CJK tokens 用原文本作 key（中文无大小写）。display 字段保留出现次数最多的 casing 给报告渲染。
function recordToken(words, token, sourcePath) {
  if (isStopword(token)) return;
  const isEnglishLed = /^[A-Za-z]/.test(token);
  const key = isEnglishLed ? token.toLowerCase() : token;
  let info = words.get(key);
  if (!info) {
    info = { count: 0, sources: new Set(), display: token, casings: new Map() };
    words.set(key, info);
  }
  info.count += 1;
  info.sources.add(sourcePath);
  if (isEnglishLed) {
    info.casings.set(token, (info.casings.get(token) || 0) + 1);
    let bestCasing = info.display;
    let bestCount = -1;
    for (const [casing, c] of info.casings) {
      // 首选出现最多的 casing；并列时偏好含大写的（OpenClaw > openclaw）
      const score = c * 10 + (/[A-Z]/.test(casing) ? 1 : 0);
      const bestScore = bestCount * 10 + (/[A-Z]/.test(bestCasing) ? 1 : 0);
      if (score > bestScore) {
        bestCasing = casing;
        bestCount = c;
      }
    }
    info.display = bestCasing;
  }
}

function ingestText(words, text, sourcePath) {
  for (const tok of tokenize(text)) {
    recordToken(words, tok, sourcePath);
  }
}

function recordTag(tags, tag, sourcePath) {
  let info = tags.get(tag);
  if (!info) {
    info = { count: 0, sources: new Set() };
    tags.set(tag, info);
  }
  info.count += 1;
  info.sources.add(sourcePath);
}

export async function aggregateTenantSignals(repoRoot, opts = {}) {
  const { logger = () => {} } = opts;

  const words = new Map();
  const types = new Map();
  const tags = new Map();
  const counts = { raw_pages: 0, wiki_pages: 0, entity_events: 0 };

  const rawAbs = tenantRawDirAbs(repoRoot);
  const wikiAbs = tenantWikiDirAbs(repoRoot);
  const entityMapAbs = tenantEntityMapAbs(repoRoot);

  // === raw: kdocs_filename + frontmatter.title + body H1/H2/H3 ===
  const rawFiles = await walkMarkdown(rawAbs);
  for (const file of rawFiles) {
    const rel = path.relative(repoRoot, file);
    let raw;
    try {
      raw = await readFile(file, 'utf8');
    } catch (e) {
      logger(`raw read failed: ${rel} — ${e.message}`);
      continue;
    }
    counts.raw_pages += 1;
    const { data, body } = parseFrontmatter(raw);

    if (typeof data.title === 'string' && data.title) {
      ingestText(words, data.title, rel);
    }
    if (typeof data.kdocs_filename === 'string' && data.kdocs_filename) {
      ingestText(words, data.kdocs_filename.replace(/\.[a-z0-9]+$/i, ''), rel);
    }
    if (Array.isArray(data.tags)) {
      for (const t of data.tags) {
        if (typeof t === 'string' && t) recordTag(tags, t, rel);
      }
    }
    for (const h of extractHeadings(body)) {
      ingestText(words, h, rel);
    }
  }

  // === wiki: frontmatter.title + tags + type + H1/H2/H3 ===
  const wikiFiles = (await walkMarkdown(wikiAbs)).filter((p) => path.basename(p) !== 'log.md');
  for (const file of wikiFiles) {
    const rel = path.relative(repoRoot, file);
    let raw;
    try {
      raw = await readFile(file, 'utf8');
    } catch (e) {
      logger(`wiki read failed: ${rel} — ${e.message}`);
      continue;
    }
    counts.wiki_pages += 1;
    const { data, body } = parseFrontmatter(raw);

    if (typeof data.title === 'string' && data.title) {
      ingestText(words, data.title, rel);
    }
    if (Array.isArray(data.tags)) {
      for (const t of data.tags) {
        if (typeof t === 'string' && t) recordTag(tags, t, rel);
      }
    }
    if (typeof data.type === 'string' && data.type) {
      types.set(data.type, (types.get(data.type) || 0) + 1);
    }
    // wiki H2/H3 是 page-template 模板词（"核心方案" / "背景与目标" / "数据速查" 等），不是 tenant 信号；
    // 只取 H1（少数模板会把页面主题写在 H1，但实测多数模板留空给 frontmatter title 兜底）。
    for (const h of extractHeadings(body, { maxLevel: 1 })) {
      ingestText(words, h, rel);
    }
  }

  // === entity-map: 只计事件数；不把 from/to 路径切词（v0.4 修复：路径 token
  // "wiki" / "product-specs" 污染 add 候选；wiki 正文已被前面循环扫过，
  // path 信号冗余且无 tenant 主题价值）。
  if (existsSync(entityMapAbs)) {
    let lines;
    try {
      lines = (await readFile(entityMapAbs, 'utf8')).split(/\r?\n/);
    } catch (e) {
      logger(`entity-map read failed: ${e.message}`);
      lines = [];
    }
    for (const ln of lines) {
      if (!ln.trim()) continue;
      let row;
      try {
        row = JSON.parse(ln);
      } catch {
        continue;
      }
      if (row && row._comment) continue;
      counts.entity_events += 1;
    }
  }

  return { words, types, tags, sourceCount: counts };
}

// 把 Map<string, {count, sources:Set, display}> 转成普通对象数组，按 count 降序，便于报告与测试。
// word 用 info.display（合并大小写后的最佳 casing），不是 Map key（key 是 lowercase 归一化键）。
export function rankedWords(words, { topN = 50 } = {}) {
  return [...words.entries()]
    .map(([key, info]) => ({
      word: info.display || key,
      count: info.count,
      sources: [...info.sources],
    }))
    .sort((a, b) => b.count - a.count || a.word.localeCompare(b.word))
    .slice(0, topN);
}

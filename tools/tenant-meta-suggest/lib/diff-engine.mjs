// tools/tenant-meta-suggest/lib/diff-engine.mjs — P15 §2.n diff 决策层
//
// 输入：aggregator.aggregateTenantSignals 的 { words, types, tags } 信号包 + 当前 tenant.md 4 字段。
// 输出：seed_keywords 的 add/remove 候选（这是 v0 唯一不靠 LLM 的字段）。
//
// search_placeholder / business_domain / persona_prompt_zh 由 commit D 的 LLM 阶段处理；
// 这里仅生成"语料 hit/miss" + "高频未覆盖词"的纯统计输入，给 LLM prompt 用。

const DEFAULTS = {
  minEvidence: 3,
  topAdd: 30,
  sampleSources: 5,
};

// 把 seed 数组归一成小写 set，便于 add 候选去重对比。
function normalizeSeeds(seeds) {
  const set = new Set();
  for (const s of seeds || []) {
    if (typeof s === 'string' && s) set.add(s.toLowerCase());
  }
  return set;
}

// 给定一个 seed，看它在 words map 里有多少证据。
// - 完全相等（小写匹配）算命中
// - seed 是 token 子串（覆盖"云文档" ⊂ "示例公司云文档"）也算命中
// 返回 { hits, sample: { token, count } | null }，hits 是命中 token 的 count 之和。
// aggregator v0.1 后 Map key 已 case-fold，display 字段保留原 casing；这里 sample.token 用 display。
function probeSeed(seed, words) {
  const seedLow = seed.toLowerCase();
  let hits = 0;
  let sample = null;
  for (const [key, info] of words) {
    const keyLow = key.toLowerCase();
    if (keyLow === seedLow || keyLow.includes(seedLow)) {
      hits += info.count;
      if (!sample || info.count > sample.count) {
        sample = { token: info.display || key, count: info.count };
      }
    }
  }
  return { hits, sample };
}

export function computeSeedKeywordsDiff(signals, currentSeeds, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const words = signals?.words || new Map();

  const seedLowSet = normalizeSeeds(currentSeeds);

  // === 候选补充：候选词 count ≥ minEvidence + 当前 seed_keywords 不含 ===
  // Map key 已 case-fold（aggregator v0.1）；display 字段是出现最多的原 casing。
  const adds = [];
  for (const [key, info] of words) {
    if (info.count < o.minEvidence) continue;
    if (seedLowSet.has(key.toLowerCase())) continue;
    adds.push({
      word: info.display || key,
      count: info.count,
      sources: [...info.sources].slice(0, o.sampleSources),
    });
  }
  adds.sort((a, b) => b.count - a.count || a.word.localeCompare(b.word));

  // === 候选移除：当前 seed 在语料中 0 命中（hits === 0）或低于阈值（弱证据）===
  const removes = [];
  for (const seed of currentSeeds || []) {
    if (typeof seed !== 'string' || !seed) continue;
    const { hits, sample } = probeSeed(seed, words);
    if (hits === 0) {
      removes.push({ word: seed, hits: 0, level: 'zero' });
    } else if (hits < o.minEvidence) {
      removes.push({ word: seed, hits, level: 'weak', sample });
    }
  }

  return {
    seed_keywords: {
      add: adds.slice(0, o.topAdd),
      remove: removes,
    },
  };
}

// 给 commit D 的 LLM prompt 准备的"高频信号摘要"。
// 不调 LLM；只把统计结果整理成可塞进 prompt 的轻量结构。
export function buildLlmContext(signals, currentMeta, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const top = [];
  for (const [key, info] of signals?.words || new Map()) {
    top.push({ word: info.display || key, count: info.count });
  }
  top.sort((a, b) => b.count - a.count || a.word.localeCompare(b.word));

  const tagsTop = [];
  for (const [tag, info] of signals?.tags || new Map()) {
    tagsTop.push({ tag, count: info.count });
  }
  tagsTop.sort((a, b) => b.count - a.count);

  const typesArr = [];
  for (const [type, count] of signals?.types || new Map()) {
    typesArr.push({ type, count });
  }
  typesArr.sort((a, b) => b.count - a.count);

  return {
    sourceCount: signals?.sourceCount || {},
    topWords: top.slice(0, 40),
    topTags: tagsTop.slice(0, 20),
    types: typesArr,
    tenantId: currentMeta.tenant_id ?? null,
    currentMeta: {
      business_domain: currentMeta.business_domain ?? null,
      persona_prompt_zh: currentMeta.persona_prompt_zh ?? null,
      seed_keywords: Array.isArray(currentMeta.seed_keywords) ? currentMeta.seed_keywords : [],
      search_placeholder: currentMeta.search_placeholder ?? null,
    },
    minEvidence: o.minEvidence,
  };
}

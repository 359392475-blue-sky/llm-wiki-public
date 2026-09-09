// tools/tenant-meta-suggest/lib/llm-suggest.mjs — P15 §2.n LLM 语义聚合
//
// 调 DeepSeek（默认 light tier）出 search_placeholder / business_domain /
// persona_prompt_zh 三个语义字段的修订建议。light 够用 —— 任务是基于统计摘要
// 做结构化文案生成，不是开放推理。
//
// 防幻觉硬门（runtime-params §2.9）：
//   - LLM 必须从给定 topWords 里挑 evidence_words；不能瞎编
//   - evidence_words 数 < tenant_meta_suggest_min_evidence 时该字段建议丢弃（call site 判定）
//   - tier=none 时跳过 LLM，3 个字段都返回 null（runtime-params §1.6 #25）
//
// 不耦合 report-io —— 只返回结构化 JSON，渲染留给 report-io.mjs。

import { checkPromptBudget, BudgetExceededError } from '../../lib/token-gate.mjs';

const TIER_DEFAULTS = {
  light: 'deepseek-v4-flash',
  standard: 'deepseek-v4-flash',
  heavy: 'deepseek-v4-pro',
};

export async function suggestSemanticFields(ctx, opts = {}) {
  const tier = opts.tier || 'light';
  const mock = opts.mock === true;

  if (tier === 'none') {
    return {
      skipped: true,
      reason: 'tier=none (runtime-params §1.6 #25)',
      modelId: null,
      search_placeholder: null,
      business_domain: null,
      persona_prompt_zh: null,
    };
  }

  const baseUrl = (process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').replace(/\/$/, '');
  const envKey = `DEEPSEEK_MODEL_${tier.toUpperCase()}`;
  const model = process.env[envKey] || TIER_DEFAULTS[tier] || TIER_DEFAULTS.light;

  const prompt = buildPrompt(ctx);

  if (mock) {
    return mockSuggest(ctx, `mock:${model}`);
  }

  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) {
    throw new Error(
      'Missing DEEPSEEK_API_KEY. Set in your shell env (do not commit). ' +
        'Re-run with --mock to skip LLM and emit only seed_keywords add/remove.',
    );
  }

  const SYSTEM_PROMPT =
    'You are an LLM Wiki tenant metadata suggester. Based on actual ingested-corpus statistics and current tenant.md fields, propose revisions. Reply with strict JSON only — no code fences, no commentary, no <think> blocks. Each suggestion MUST list evidence_words taken from the provided topWords list; do not invent. If a field has insufficient evidence, return null for that field.';
  const MAX_TOKENS = 2500;

  try {
    checkPromptBudget({
      systemPrompt: SYSTEM_PROMPT,
      userPrompt: prompt,
      modelId: model,
      maxTokens: MAX_TOKENS,
    });
  } catch (err) {
    if (err instanceof BudgetExceededError) {
      console.error(`[token-gate] tenant-meta-suggest prompt over budget (P4 / ADR-023):`);
      console.error(`  estimated_input: ${err.actualTokens} tokens`);
      console.error(`  max_tokens: ${err.maxTokens}`);
      console.error(`  context_window: ${err.contextWindow}`);
      console.error(`  budget: ${err.budgetTokens} tokens (= context_window × 0.85 − max_tokens)`);
      console.error(`  尝试: 缩 topWords 列表 / 限制 evidence 段长度 / 切 heavy tier`);
      throw err;
    }
    throw err;
  }

  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: prompt },
      ],
      response_format: { type: 'json_object' },
      temperature: 0.2,
      max_tokens: MAX_TOKENS,
    }),
  });

  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}

  if (!res.ok) {
    const detail = json ? JSON.stringify(redact(json), null, 2) : text.slice(0, 500);
    throw new Error(`DeepSeek call failed (tier:${tier}): HTTP ${res.status}\n${detail}`);
  }

  const choice = json?.choices?.[0];
  const finishReason = choice?.finish_reason;
  const content = choice?.message?.content || '';
  if (finishReason === 'length' || (!content.trim() && json?.usage?.completion_tokens > 0)) {
    throw new Error(
      `LLM truncated by max_tokens (finish_reason=${finishReason}, completion_tokens=${json?.usage?.completion_tokens}, reasoning_tokens=${json?.usage?.completion_tokens_details?.reasoning_tokens}). ` +
        `Increase max_tokens in llm-suggest.mjs or use a non-reasoning model.`,
    );
  }
  const parsed = parseLlmJson(content);

  return {
    skipped: false,
    modelId: json?.model || model,
    usage: json?.usage || null,
    rawContent: content,
    search_placeholder: normalizeSuggestion(parsed.search_placeholder),
    business_domain: normalizeSuggestion(parsed.business_domain),
    persona_prompt_zh: normalizeSuggestion(parsed.persona_prompt_zh),
  };
}

function buildPrompt(ctx) {
  const cm = ctx.currentMeta || {};
  const tenantId = ctx.tenantId || '(unknown)';
  const lines = [];
  lines.push('# 任务：基于实测语料给当前 tenant.md 4 字段出修订建议');
  lines.push('');
  lines.push(`## Tenant 身份（v0.3 anchor）`);
  lines.push('');
  lines.push(`- tenant_id: ${tenantId}`);
  lines.push(`- 这个 tenant 是某真实组织的 wiki 实例，不是从零开始的虚拟实体。`);
  lines.push(`- 当前 business_domain / persona_prompt_zh 标识的是该 tenant 的**母组织身份**（公司 / 团队），不是话题领域。`);
  lines.push('');
  lines.push('## 当前 tenant.md 4 字段（部署期种子值）');
  lines.push('');
  lines.push(`- business_domain: ${cm.business_domain ?? '(none)'}`);
  lines.push(`- persona_prompt_zh: ${cm.persona_prompt_zh ?? '(none)'}`);
  lines.push(`- seed_keywords: ${JSON.stringify(cm.seed_keywords || [])}`);
  lines.push(`- search_placeholder: ${cm.search_placeholder ?? '(none)'}`);
  lines.push('');
  lines.push('## 实测语料统计');
  lines.push('');
  const sc = ctx.sourceCount || {};
  lines.push(
    `- 来源页数：raw ${sc.raw_pages ?? 0} / wiki ${sc.wiki_pages ?? 0} / entity-events ${sc.entity_events ?? 0}`,
  );
  lines.push('- topWords（按出现频次降序，仅这些词可作 evidence_words）：');
  for (const w of ctx.topWords || []) {
    lines.push(`  - ${w.word}（${w.count}）`);
  }
  if ((ctx.topTags || []).length) {
    lines.push('- 高频 frontmatter.tags：');
    for (const t of ctx.topTags) {
      lines.push(`  - ${t.tag}（${t.count}）`);
    }
  }
  if ((ctx.types || []).length) {
    lines.push('- type 分布：');
    for (const t of ctx.types) {
      lines.push(`  - ${t.type}（${t.count}）`);
    }
  }
  lines.push('');
  lines.push('## 防幻觉硬门');
  lines.push('');
  lines.push(`- 每条 suggest 必须列出 evidence_words 数组，至少 ${ctx.minEvidence ?? 3} 项`);
  lines.push('- evidence_words 必须**全部**取自上面的 topWords 列表（按字面）');
  lines.push('- 若没有足够证据支持某字段的修订，把该字段置 null');
  lines.push('- why 字段一句话说明为什么改（不超过 60 字）');
  lines.push('');
  lines.push('## 输出格式（严格 JSON，不要 ```）');
  lines.push('');
  lines.push(
    '{"search_placeholder": {"suggest":"...", "why":"...", "evidence_words":["..."]} | null, "business_domain": {"suggest":"...", "why":"...", "evidence_words":["..."]} | null, "persona_prompt_zh": {"suggest":"...", "why":"...", "evidence_words":["..."]} | null}',
  );
  lines.push('');
  lines.push('## 字段写作要求');
  lines.push('');
  lines.push('- search_placeholder：1 行，列举该 tenant 实测主题里典型的 2-3 个查询，用 ` · ` 分隔；中文为主');
  lines.push('- business_domain：≤ 30 字中文短语；**必须保留母组织身份 anchor**（如当前值含"示例团队"，建议必须仍含"示例团队"），把实测高频主题作为子方向附加');
  lines.push('- persona_prompt_zh：≤ 50 字中文短语；**必须保留母组织 + 团队角色 anchor**（如当前是"示例团队产品经理团队"，建议必须仍含"示例团队…产品经理团队"），把实测专题方向作为括注或后缀');
  lines.push('');
  lines.push('### 母组织 anchor 保留示例');
  lines.push('');
  lines.push('当前 persona = "示例团队产品经理团队"，实测高频 = AI agent / 示例助手 / 模型体验：');
  lines.push('- ✅ "示例团队示例助手 AI 产品经理团队（专攻模型体验与个人知识工具方向）"');
  lines.push('- ❌ "AI 产品经理团队"  （擦除"示例团队"母身份）');
  lines.push('- ❌ "示例助手团队"           （擦除"示例团队"母身份）');
  lines.push('');
  lines.push('当前 business_domain = "办公软件 / SaaS"，实测高频 = AI agent / 示例助手：');
  lines.push('- ✅ "示例团队 AI 产品 / 智能助手 (办公场景)"');
  lines.push('- ❌ "AI agent 平台"     （擦除"示例团队"母身份）');
  lines.push('');
  lines.push('**例外**：若当前值是 (none) 或明显占位，可从实测内容自由生成；上述硬约束只在当前值已含母组织名时生效。');
  return lines.join('\n');
}

function parseLlmJson(text) {
  const original = String(text || '');
  const cleaned = stripThinkBlocks(stripFences(original)).trim();
  const m = cleaned.match(/\{[\s\S]*\}/);
  if (!m) {
    throw new Error(
      `LLM response not JSON-parseable.\n--- cleaned (first 500) ---\n${cleaned.slice(0, 500)}\n--- original (first 500) ---\n${original.slice(0, 500)}`,
    );
  }
  try {
    return JSON.parse(m[0]);
  } catch (e) {
    throw new Error(`LLM JSON parse error: ${e.message}\n--- raw ---\n${m[0].slice(0, 500)}`);
  }
}

function stripFences(text) {
  const m = text.match(/^\s*```(?:json|md)?\s*\n?([\s\S]*?)\n?```\s*$/i);
  return m ? m[1] : text;
}

function stripThinkBlocks(text) {
  return text.replace(/<think>[\s\S]*?<\/think>\s*/gi, '');
}

function normalizeSuggestion(s) {
  if (!s || typeof s !== 'object') return null;
  if (typeof s.suggest !== 'string' || !s.suggest.trim()) return null;
  const evidence = Array.isArray(s.evidence_words)
    ? s.evidence_words.filter((w) => typeof w === 'string' && w.trim()).map((w) => w.trim())
    : [];
  return {
    suggest: s.suggest.trim(),
    why: typeof s.why === 'string' ? s.why.trim() : '',
    evidence_words: evidence,
  };
}

function redact(value) {
  const text = JSON.stringify(value);
  return JSON.parse(text.replace(/sk-[A-Za-z0-9_-]+/g, 'sk-***redacted***'));
}

// 离线 mock：直接挑 topWords 头部生成"看起来像样"的建议，方便端到端跑通流程。
function mockSuggest(ctx, modelId) {
  const top = (ctx.topWords || []).slice(0, 6).map((w) => w.word);
  const evidence = top.slice(0, Math.max(3, ctx.minEvidence || 3));
  const head = top.slice(0, 3).join(' · ') || '示例查询';
  const domain = top.slice(0, 2).join(' / ') || '(mock 领域)';
  const persona = `${top[0] || 'mock'} 团队（专攻 ${top.slice(1, 3).join('、') || 'mock 主题'}）`;
  return {
    skipped: false,
    modelId,
    usage: null,
    rawContent: '(mock)',
    search_placeholder: {
      suggest: head,
      why: 'mock：取 topWords 前 3 个拼成查询占位',
      evidence_words: evidence,
    },
    business_domain: {
      suggest: domain,
      why: 'mock：取 topWords 前 2 个拼成业务领域',
      evidence_words: evidence,
    },
    persona_prompt_zh: {
      suggest: persona,
      why: 'mock：取 topWords 前 3 个拼成 persona',
      evidence_words: evidence,
    },
  };
}

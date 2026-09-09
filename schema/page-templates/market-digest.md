# Template: market-digest（第三方市场报告解读）

> **category**: event
> **type**: market-digest
> **推荐 depth**: 3
> **适用**：一份外部市场报告 → 一个 digest 页（忠实解读 + 与我相关的点）。
> **冷归档策略**：`published_at` 发布 90 天后自动迁入 `wiki/cold/`；被 query 命中时回暖（P1、P13）。
> **原则追溯**：P5 (透明引用)、P7 (改名)、P10 (付费报告 confidential)、P12 (双链)、P13 (冷归档)
> **权威关系**（2026-04-20 lint dry-run P2 #11 结案）：本文仅作**示例骨架**；frontmatter 字段规范的 single source of truth 是 `AGENTS.md §4`，冲突以 §4 为准。模板漂移由 `lint.md §2.a` 检测。

---

## Frontmatter 骨架

```yaml
---
title: {YYYY-Qx}-{发布机构}-{一句话主题}      # 例：2026-Q1-尼尔森-中国啤酒零售结构变化
category: event
type: market-digest
type_proposal: false
tags: [{品类}, {地区}, {机构}, ...]
depth: 3
heat: 0
last_accessed: YYYY-MM-DD
published_at: YYYY-MM-DD                   # 原报告发布日期（event 类专属字段）
visibility: team                           # 付费报告或含签约信息时改 confidential
review_required_reasons: []
related:
  - [[产品-{相关 SKU}]]
  - [[竞品-{相关品牌}]]
source_raw:
  - raw/reports/{原报告路径}                # 只应包含 1 份主报告
vocab_normalized: false
last_model_tier: standard                  # 报告通读用 standard；只做摘要可 light
---
```

## 页面结构（建议章节，严格次序）

1. **来源报告** — 机构 / 发布日期 / 报告标题 / 原文链接（如有） / raw 完整路径
2. **核心发现** — 3-7 条要点，每条一句话；**忠实摘录，禁止二次编辑**
3. **与我相关的点** — 对我方业务的具体启发（本页价值核心；可持续追加，属于 append-only comment 区）
4. **数据速查** — 2-5 个关键数字 + 对比基线（便于日后 query 命中）
5. **后续跟进事项** — 决策建议 / 追访计划 / 待验证项（双链到 decision-log 等）
6. **原文位置** — raw 完整路径 + 阅读建议（哪几页是核心）

## Lint 规则

- `published_at` 必填（本 type 特有）；缺失 → lint 标 `broken`
- `source_raw` 只应包含 1 份主报告路径（P5，避免来源混淆）
- "核心发现"章节一旦创建后，不应被二次编辑；检测到改动 → lint 报警
- 超过 90 天 → 自动迁入 `wiki/cold/`，但 `related` 双链保留活跃（P1、P13）

## 使用提示

- ingest 时推荐流程：light tier 读原文 → 提炼"核心发现" → standard tier 写"与我相关的点" → 必要时 heavy tier 做"跨报告冲突判定"（参考 P14b tier 路由）
- 一份报告信息量很大时，拆成：
    - 主 digest 页（本 template）保留"核心发现 + 与我相关"
    - 若干专题子页（如 `..-价格带分析.md` 走子 type 提案）
- 禁止用 market-digest 装内部报告（内部报告走独立 type 提案，应由 `internal-report` 或 `decision-log` 承接）

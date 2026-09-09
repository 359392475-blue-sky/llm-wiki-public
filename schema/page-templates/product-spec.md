# Template: product-spec（产品方案 / 产品规划 / 团队接入指南）

> **category**: entity
> **type**: product-spec
> **推荐 depth**: 2（概览方案）/ 3（详细设计）
> **适用**：内部产品方案、季度规划、功能设计、团队接入指南、技术方案评审稿。**不是**对应"实体 SKU"（那走 product type）；是"我们要做什么/怎么做"的方案文档。
> **冷归档策略**：方案落地或废弃后 6 个月无更新 → lint 标 `stale_product_spec` 提示决定迁冷或归档（不自动冷迁，避免误伤长生命周期方案）。
> **可见性默认**：`team`（内部方案默认对团队可见，不默认对外）。
> **原则追溯**：P1 (heat)、P5 (source_raw)、P6 (命名)、P10 (visibility)、P12 (related)、P13 (冷归档)
> **权威关系**：本文仅作**示例骨架**；frontmatter 字段规范的 single source of truth 是 `AGENTS.md §4`，冲突以 §4 为准。模板漂移由 `lint.md §2.a` 检测。

---

## Frontmatter 骨架

```yaml
---
title: {YYYY-Qx}-{产品名}-{方案主题}            # 例：2026-Q2-示例助手-产品规划 / 2026-Q2-Claude-API团队接入指南
category: entity
type: product-spec
type_proposal: false
tags: [{产品名}, {方案类别}, {负责团队}, ...]    # 例：[示例助手, 产品规划, AI Agent]
depth: 2
heat: 0
last_accessed: YYYY-MM-DD
visibility: team                              # 默认 team；含敏感财务/人事改 confidential
review_required_reasons: []
related:
  - [[{关联产品页或上一版方案}]]
  - [[{相关市场报告或决策}]]
source_raw:
  - raw/{path}
vocab_normalized: false
last_model_tier: light                        # 方案文档结构清晰，light tier 摘要够用
---
```

## 页面结构（建议章节，按需增减）

- **一句话定位** — 这个方案要做什么 / 给谁用 / 解决什么问题
- **背景与目标** — 为什么做这件事（业务驱动 / 用户痛点 / 战略契机）
- **核心方案** — 关键设计 / 用户故事 / 功能列表 / 技术路径
- **范围与不做的事** — 显式列出"本方案 not in scope" 的事项，避免膨胀（P11 重要约束）
- **关键决策与权衡** — 重大 trade-off 记录（如"为什么选 A 不选 B"）+ 决策时间
- **里程碑与状态** — 时间表 / 当前进度 / 下一步阻塞
- **变更记录** — 重大版本（v1 / v1.1 / v2）+ 触发原因（时间倒序）

## Lint 规则（针对本 type）

- `title` 命名格式 `{YYYY-Qx}-{产品名}-{方案主题}`（P6）
- 至少 1 条 `related` 双链（P12，关联到 product / market-digest / decision-log）
- `source_raw` 至少含 1 个稳定路径（P5）
- 6 个月无更新 + heat < 冷归档阈值 → lint 标 `stale_product_spec` 但**不自动迁冷**（产品方案生命周期长，需作者确认）
- "范围与不做的事"段落变更 → lint 标 `product-spec-scope-changed`，提示作者写变更记录条目（P11）

## 使用提示

- 与 product type 边界：**product** 写"产品 SKU 实体本身"（卖点、规格、销售）；**product-spec** 写"我们要做这个产品的方案"。同一产品可有多份 product-spec（季度规划 / 功能设计 / 接入指南），但只有一个 product 实体页
- 与 decision-log 边界：product-spec 写完整方案，decision-log 写单点决策记录；方案中的 trade-off 段可双链到对应 decision-log
- ingest 时：light tier 摘要"一句话定位 / 背景 / 核心方案"足够；不要让 LLM 替作者"扩写"，方案细节失真比缺失更糟（P11）
- 方案废弃时**不删页**，frontmatter 加 `tags: [废弃]` + 写变更记录条目"v3 决定废弃，原因..."；保留历史决策可追溯

# Template: competitor（竞品品牌实体页）

> **category**: entity
> **type**: competitor
> **推荐 depth**: 2
> **适用**：一个竞品品牌一页。品牌下多 SKU 时，SKU 单独建 product 页（`products/竞品-...`）并通过 `related` 双链关联。
> **原则追溯**：P5 (交叉验证)、P6 (命名)、P9 (主动扫情报)、P10 (visibility)、P12 (related)
> **权威关系**（2026-04-20 lint dry-run P2 #11 结案）：本文仅作**示例骨架**；frontmatter 字段规范的 single source of truth 是 `AGENTS.md §4`，冲突以 §4 为准。模板漂移由 `lint.md §2.a` 检测。

---

## Frontmatter 骨架

```yaml
---
title: 竞品-{品牌名}                        # 例：竞品-百威
category: entity
type: competitor
type_proposal: false
tags: [{品类}, {定位}, {国别或区域}, ...]    # 例：[啤酒, 国际高端, 全球]
depth: 2
heat: 0
last_accessed: YYYY-MM-DD
visibility: team                          # 竞品情报默认 team
review_required_reasons: []
related:
  - [[产品-{我方对标 SKU}]]
  - [[渠道-{竞品主战渠道}]]
source_raw:
  - raw/competitors/{path}
vocab_normalized: false
last_model_tier: standard
---
```

## 页面结构（建议章节）

- **品牌定位** — 一句话概括 + 近 2 年定位变化
- **产品矩阵** — 主力 SKU 速览（单 SKU 复杂时双链到独立 product 页）
- **近期动作** — 时间倒序列表：营销、渠道、产品发布、价格变化
- **市场份额** — 份额变化 + 数据来源（引用 market-digest）
- **渠道与定价** — 主渠道、均价带、与我方对比
- **我方应对** — 决策日志双链（`related: [[决策-...]]`）
- **情报来源** — 订阅的媒体、定期扫的站点、raw 路径

## Lint 规则

- `title` 必须以 `竞品-` 开头（P6）
- 至少 1 个 `tags` 值必须命中 `schema/glossary.md` 的品类词表（P8）
- 至少 1 条 `related: [[产品-...]]` 指向我方对标 SKU（P12）
- `source_raw` 至少 2 条独立来源（P5 交叉验证；单一来源触发人工 gate）
- "近期动作"章节超过 30 天未更新 → lint 报提醒

## 使用提示

- 情报来源特别丰富的竞品，拆子页：
    - `竞品-百威-2026Q1 营销动作.md`（event，type 建议 `campaign-digest`，走提案流）
    - `竞品-百威-财报解读.md`（event，market-digest 复用）
- 用 `schema/entity-map.jsonl` 追加"竞品 X 发起 Y 战役"的实体关系事件，供后续回溯

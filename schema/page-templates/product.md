# Template: product（产品 SKU 实体页）

> **category**: entity
> **type**: product
> **推荐 depth**: 2（概览） / 3（规格详解）
> **适用**：每一个独立 SKU 一页。品牌下的子系列一律拆页。
> **原则追溯**：P1 (heat)、P2 (depth)、P5 (source_raw)、P6 (命名)、P10 (visibility)、P12 (related)
> **权威关系**（2026-04-20 lint dry-run P2 #11 结案）：本文仅作**示例骨架**；frontmatter 字段规范的 single source of truth 是 `AGENTS.md §4`，冲突以 §4 为准。模板漂移由 `lint.md §2.a` 检测。

---

## Frontmatter 骨架

```yaml
---
title: {品牌}-{SKU 名}                      # 例：示例产品-SuperX
category: entity
type: product
type_proposal: false
tags: [{品类}, {价格段}, {主销区域}, ...]     # 例：[啤酒, 高端, 华东]
depth: 2
heat: 0
last_accessed: YYYY-MM-DD
visibility: team                           # product 页默认 team；完全公开可改 public
review_required_reasons: []
related:
  - [[竞品-{对标品牌}]]
  - [[渠道-{主销渠道类型}]]
source_raw:
  - raw/{path}
vocab_normalized: false                    # lint 归一后置 true
last_model_tier: standard                  # 典型是 standard 或 light；不记品牌
---
```

## 页面结构（建议章节，按需增减）

- **一句话定位** — 产品定义 / 目标人群 / 核心卖点
- **SKU 规格** — 容量 / 包装 / 酒精度 / 原料 / 建议零售价
- **销售表现** — 销量、增长、市占（引用 market-digest 或内部数据源）
- **渠道覆盖** — 主销渠道类型、区域分布（通过 `related` 双链到渠道页）
- **用户画像** — 典型消费场景 / 购买动机
- **竞品对照** — 直接竞品速查（双链到竞品页）
- **相关决策与战役** — 指向 decision-log / campaign 等事件页
- **变更记录** — 重大版本 / 改版 / 下架 事件（时间倒序）

## Lint 规则（针对本 type）

- `title` 必须以 `{品牌}-` 开头（P6）
- 至少 1 条 `related: [[竞品-...]]`（P12）
- `source_raw` 至少含 1 个非 `inbox/` 的稳定路径（P5）
- 超过 90 天 `heat < 冷归档阈值` → 迁入 `wiki/cold/`（P1、P13）

## 使用提示

- 新 SKU 发布时，ingest 完 raw 发布稿即创建本页
- 规格细节特别长时，拆出子页（`products/示例产品-SuperX-规格.md`，depth=3），主页保持 depth=2 的概览
- SKU 下架**不删页**，标注下架时间进"变更记录"，让历史决策仍可追溯

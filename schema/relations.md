# relations.md — Wiki 关系类型注册表（软 enum）

> **地位**：`schema/entity-map.jsonl` 每行的 `rel_type` 字段必须能在本表找到（`rel_proposal: false` 时）。
> **修改规则**：新增 rel_type 走提案流（`schema/relation-proposals.jsonl`），lint 批次由人类批准后更新本表。**不要直接手改，除非你正在审批某条 proposal**。
> **原则追溯**：落地 PRINCIPLES.md P12（树 + 网）+ ADR-007。
> **与 frontmatter 的关系**：frontmatter `related: [[...]]` 只记"关联了谁"（live view，无 rel_type）；本表登记的 rel_type 只在 `schema/entity-map.jsonl` 事件流里出现。

---

## 方向性说明

- 所有关系默认**有向**：jsonl 的 `from` 指向 `to`
- 语义对称的关系（如 `competes_with`）由 agent 在生成时**对称 append 两行**（A → B 和 B → A），不依赖阅读方反推
- 若两端都是 wiki page：`from` 用发起端（如 market-digest 指向 product，`from` 是 market-digest）

---

## 种子 rel_type（6 个，2026-04-19 立档）

### mentions

- **语义**：from 页面在其内容中提到 to 页面的实体（轻关联，不含评价/影响判定）
- **典型场景**：market-digest 报告提及某产品；会议纪要提到某竞品
- **方向性**：有向，不对称
- **Since**：2026-04-19

### competes_with

- **语义**：from 与 to 是直接或潜在竞品
- **典型场景**：product ↔ 竞品 product；或同品类内 SKU 之间
- **方向性**：语义对称，生成时**双向 append 两行**
- **Since**：2026-04-19

### affects

- **语义**：from 的内容/事件**实质影响** to 的策略、定位、定价或销量判断（比 mentions 更重）
- **典型场景**：market-digest 的结论直接影响某 product 的调整；行业政策 event 影响一类 entity
- **方向性**：有向，不对称
- **Since**：2026-04-19

### derives_from

- **语义**：from 脱胎/派生/升级自 to
- **典型场景**：新 SKU derives_from 旧 SKU；子品牌 derives_from 母品牌
- **方向性**：有向，不对称
- **Since**：2026-04-19

### part_of

- **语义**：from 是 to 的组成部分
- **典型场景**：SKU part_of 产品线；产品线 part_of 品牌
- **方向性**：有向，不对称
- **Since**：2026-04-19

### supersedes

- **语义**：from 替代/迭代 to（to 通常随后进入冷归档或 deprecated）
- **典型场景**：新版产品 supersedes 旧版；新策略 supersedes 旧策略
- **方向性**：有向，不对称
- **Since**：2026-04-19

---

## 未在种子的常见关系（等真实数据触发提案流）

以下候选**不预设**，等 ingest 里真实出现时走提案流长出来：
`reports_to`（组织关系）/ `sponsors` / `owns` / `operates_in`（区域覆盖）/ `collaborates_with` / `replaces_supplier` / `targets_segment` / `priced_relative_to`…

---

## Changelog

- **2026-04-19 v0**：立档，6 个种子 rel_type（mentions / competes_with / affects / derives_from / part_of / supersedes）。对应 ADR-007。

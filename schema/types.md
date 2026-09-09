# types.md — Wiki Type 注册表（软 enum）

> **地位**：wiki 系统的 type 登记表。任何 `wiki/*.md` 的 frontmatter `type` 字段必须能在本表找到（`type_proposal: false` 时）。
> **修改规则**：新增 type 走提案流（`schema/type-proposals.jsonl`），lint 批次由人类批准后更新本表。**不要直接手改，除非你正在审批某条 proposal**。
> **地位映射**：落地 PRINCIPLES.md P3（可扩展性）。
> **配套模板**：每个已注册 type 在 `schema/page-templates/{type}.md` 有对应骨架（种子 type 已就位，其他 type 在批准时同步创建）。
> **Current pages 口径**：**全库聚合**（跨所有 `tenant/<id>/wiki/`），含冷归档；不区分 tenant。本字段服务 lint §2.e B 的 type 治理（高频 type 是否考虑硬化、0 页 type 是否应废），不作 per-tenant 统计。per-tenant 视角的 type 分布如未来需要，单起 `tenant/<id>/schema/types-counter.md`。

---

## category: entity（实体页）

长期存在、反复更新的页。lint 按 heat 阈值迁冷；双链维护活跃度。

### product

- **Template**：`schema/page-templates/product.md`
- **用途**：产品 SKU 实体，每个 SKU 一页（如"示例产品-SuperX"）
- **典型生命周期**：SKU 发布时建页，反复更新规格/销量/渠道；下架后降级冷归档但不删除
- **推荐 depth**：2（概览）；规格深度可到 3
- **Since**：2026-04-18
- **Current pages**：1（example-enterprise 1 + example-company 0）

### competitor

- **Template**：`schema/page-templates/competitor.md`
- **用途**：竞品品牌实体页（如"百威"、"青岛啤酒"）
- **典型生命周期**：长期存在、按月度巡检"近期动作"
- **推荐 depth**：2
- **Since**：2026-04-18
- **Current pages**：0

### product-spec

- **Template**：`schema/page-templates/product-spec.md`
- **用途**：内部产品方案 / 季度规划 / 功能设计 / 团队接入指南 / 技术方案评审稿。**与 product 互补**：product 写"SKU 实体本身"，product-spec 写"我们要做这个的方案"。
- **典型生命周期**：方案制定时建页，迭代演进；落地或废弃后 6 个月无更新 → lint 提示决定迁冷或归档（不自动冷迁）
- **推荐 depth**：2（概览方案）/ 3（详细设计）
- **Since**：2026-04-27
- **Current pages**：4（example-enterprise 0 + example-company 4）

---

## category: event（事件页）

一次写成、不二次编辑、按年龄冷归档的页。

### market-digest

- **Template**：`schema/page-templates/market-digest.md`
- **用途**：第三方市场报告解读（尼尔森、凯度、艾瑞、行业白皮书、咨询公司洞察）
- **典型生命周期**：发布 90 天后自动冷归档，被 query 命中时回暖
- **推荐 depth**：3
- **Since**：2026-04-18
- **Current pages**：6（example-enterprise 3 + example-company 3）

### lint-report

- **Template**：无（精简 frontmatter 由 `schema/workflows/lint.md §5` 定义，不走标准 page-template）
- **用途**：lint 批次产出的审计报告页（路径 `wiki/notes/YYYY-MM-DD-lint-report.md`）
- **典型生命周期**：每次 lint 一份，按日期命名；`heat: 0` 常驻 `wiki/notes/`，不迁冷（供审计回溯）
- **推荐 depth**：1
- **Since**：2026-04-19
- **Current pages**：1（example-enterprise 1 + example-company 0）

### meeting-notes

- **Template**：`schema/page-templates/meeting-notes.md`
- **用途**：内部会议纪要 / 跨团队跨公司交流 / 客户访谈 / 项目复盘会。每场会议一页。**与 market-digest 边界**：第三方报告解读走 market-digest，会议本身（含客户访谈）走 meeting-notes。
- **典型生命周期**：会议召开时建页（一次写成不二次编辑）；`published_at` 90 天后自动迁入 `wiki/cold/`，但 action_items 未关闭时强制保留活跃
- **推荐 depth**：2
- **Since**：2026-04-27
- **Current pages**：1（example-enterprise 0 + example-company 1）

---

## Changelog

- **2026-04-27 v0.4**（lint dry-run finding #3 结案：Current pages 口径明文化）：types.md 是 schema/ 下全局软 enum 注册表，Current pages 此前混合了 example-enterprise 视角（product=1）与 example-company 视角（market-digest=3），口径不清。本次明确 **全库聚合（跨所有 tenant，含冷归档）** 口径 + 头部加说明段；各 type 数字按实测全库重算（market-digest 3→6 / product-spec 4 维持 / product 1 维持 / lint-report 1 维持 / meeting-notes 1 维持 / competitor 0 维持）+ 备注 example-enterprise/example-company 拆分便于人工审。per-tenant 视角统计未来需要时单起 `tenant/<id>/schema/types-counter.md`，本表不承担。lint.md §2.e B 同步明文"遍历所有 tenant"。
- **2026-04-27 v0.3**（example-company 实跑批量 ingest 触发 P3 提案流）：新增 2 个 type —— `product-spec`（entity，内部产品方案 / 季度规划 / 接入指南）+ `meeting-notes`（event，会议纪要）。两者均通过 `schema/type-proposals.jsonl` append 提案 + 人工批准（维护者 2026-04-27 拍板）+ 创建对应 page-templates。`product-spec` 与现有 `product` 互补（product = SKU 实体，product-spec = 方案文档）；`meeting-notes` 与 `market-digest` 边界明确（前者是会议本身，后者是第三方报告解读）。
- **2026-04-20 v0.2**（lint dry-run P3 #12 结案）：`product` / `market-digest` `Current pages` 由 0 → 1（与实际 wiki 状态对齐）。后续维护由 `lint.md §2.e` 职责 B（pull 模型，自动改写）承接，无需 ingest 副作用。
- **2026-04-19 v0.1**（lint dry-run P1 #3 结案）：预置 `lint-report` type（event 类），避免首次 lint 写 `type: lint-report` 时触发提案流。不走 page-template（精简 frontmatter 由 `lint.md §5` 定义）。
- **2026-04-18 v0**：立档，3 个种子 type（product / competitor / market-digest）落位。
    其他 type（channel / campaign / knowhow / decision-log / weekly-note / interview / meeting-note / voc / …）
    不预设，由后续真实 ingest 触发提案流长出来。

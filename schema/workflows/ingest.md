# Workflow: ingest — raw → wiki 单次提炼流程

> **适用**：一份新 `raw/` source 落地后，把它提炼成 wiki 页（或合并到现有页）的标准流程。
> **读者**：运行时 wiki agent（任何模型，模型无关）。
> **原则追溯**：P3（硬 category 软 type）、P5（source_raw + 交叉验证）、P6（命名）、P7（不改 raw）、P8（glossary）、P10（权限双轴）、P11（人工审 + raw 同源）、P12（双链）、P13（heat/depth）、P14b（tier 路由）。
> **前置**：agent 已读 `AGENTS.md` 与 `PRINCIPLES.md`，已加载相关 `schema/page-templates/{type}.md`。

---

## 0. 输入 / 输出

**输入**
- 一份 `raw/` 下的新 source（格式、语言不限；文件名保留原样，P7）
- 可选上下文：同一实体的已有 wiki 页、最近若干条 `log.md`、`schema/glossary.md`

**raw/ 子目录归位规则**（与 ARCHITECTURE.md §1 目录图一致）
- `raw/reports/` — 第三方报告（尼尔森 / 凯度 / 咨询）
- `raw/media/` — 媒体文章、行业资讯、**我方主体的公开物料**（官网 SKU 页、公开发布稿）
- `raw/competitors/` — 竞品直接物料（竞品官网、竞品发布稿）
- `raw/internal/` — 公司内部文档（会议纪要、内部数据表等，默认 confidential）
- `raw/interviews/` — 访谈、焦点小组逐字稿
- `raw/assets/` — 图 / PDF / 视频（大资源，opt-in，默认只存储不做视觉处理）
- `raw/inbox/` — 未分类入口；阶段 1 判不定 category 时落此处等人工处理
- `raw/inbox/proposals/` — **成员提案管道**（ADR-008）：成员产生的"新知识提报 / 旧知识纠错"统一落此目录，管理员 / 内容管家审核（不直接入 wiki）。入口判定见 §0.x

**输出（按实际产生）**
- `wiki/` 下新建或更新的 markdown 页
- `wiki/log.md` 追加 1 行
- `schema/type-proposals.jsonl` 追加 1 行（触发提案流时）
- `schema/entity-map.jsonl` 追加关系事件（新增双链时）
- 页 frontmatter append reason 到 `review_required_reasons`（触发人工 gate 时；枚举见 §7）

**大资源说明**：图片 / PDF / 视频的详细规则见 `schema/assets.md`。M3 POC 阶段 raw 中的 `## Image inventory` 只作为线索；未本地化 / 未 OCR / 未 caption 的图片不得作为唯一事实来源。

---

## 0.x 入口判定（扫 source 路径分流）

每次 ingest 启动时，**先按 source 路径判分支**，再进阶段 1：

| source 路径 | 分支 | 处理章节 |
|------------|------|---------|
| `raw/inbox/proposals/**/*.md` | **用户提案分支** | §4.5 |
| `raw/` 其他所有子目录（reports / media / internal / competitors / interviews / assets / inbox 根） | **正常入库分支** | §1 → §4 |

**设计意图（ADR-008 + raw 同源原则）**：
- 所有新知识流入 wiki 必须先落 `raw/`；成员不能直接写 wiki，只能经由 `raw/inbox/proposals/` 向管理员提交
- 入口判定把两类 source 在流程最顶层分叉，保证**单源**（同一知识只有一条流转路径）、**审核前置**（人工把关发生在 raw 层而非 wiki 层）
- 用户提案分支的 new-ingest 类提案，审批通过后**复用正常流阶段 1-4**（把 proposal md 当作一份新 raw 处理），避免双轨

**前置门槛（用户提案分支）**：
- 仅处理 proposal frontmatter `status: approved` 的文件
- `status: pending` → agent 不得触碰（由 lint 批次汇总给管理员，见 D1 路径）
- `status: rejected` → 已由管理员归档到 `raw/inbox/proposals/rejected/`，agent 忽略

**提案管道 frontmatter 契约**（与 `raw/inbox/proposals/README.md` 对齐）：

```yaml
proposal_kind: new-ingest | correction     # 必填
proposer_id: {企业身份 ID，缺失记 "anonymous"}
proposer_role: member | content-steward | admin
submitted_at: YYYY-MM-DDThh:mm
related_query_log: {log.md 对应行的 ts}   # new-ingest 类必填
target_page: wiki/path/to/page.md          # correction 类必填
status: pending | approved | rejected      # agent 仅读 approved
```

---

## 1. 阶段 1 — 扫描归类（tier: light）

**目的**：最便宜地判 `category` + `type`，不做内容抽取。

**步骤**
1. 读 raw 全文（大文件读首 N 段 + TOC 即可）
2. 判 `category`（硬 enum：`entity | event`）
   - 判不了 → **终止流程**：source 留在 `raw/inbox/`，`log.md` 记 `change_type: inbox-gated` + `reason: category-ambiguous`
3. 查 `schema/types.md`，在该 category 下查找匹配 `type`：
   - 命中 → 进阶段 2 正常流
   - 未命中 → 进阶段 2，同时标记走**提案流**（§5）

**不做**：事实抽取、章节生成、heavy tier 调用。

---

## 2.0 token 预算闸门（P4，ADR-023）

**触发时机**：阶段 2 / 阶段 3 任何 LLM caller 在调 API 前必跑。当前 v0 落点 = `tools/ingest/deepseek-run.mjs::callDeepseek`（Stage 2 草稿生成）。

**步骤**：
1. 构造完 `system + user prompt` 后、`fetch` 前调 `tools/lib/token-gate.mjs::checkPromptBudget({ systemPrompt, userPrompt, modelId, maxTokens })`
2. 内部估算输入 token 数（启发式：CJK 1:1，拉丁 1:3.5，详见 `runtime-params §2.10`）
3. 校验 `estimatedInput + maxTokens ≤ context_window × runtime-params §1.7 llm_budget_safety_margin`（`schema/model-routing.md §1` 查 `context_window`，DeepSeek POC：light/standard 64000，heavy 128000；safety_margin 种子 0.85）
4. 超限则抛 `BudgetExceededError`(exit code 3)，stderr 输出 `estimated_input` / `max_tokens` / `context_window` / 建议（拆 raw 文件 / 下调 max_tokens / 改 heavy tier）

**v0 不做**：自动截断、自动拆 raw、自动降级 max_tokens；fail-fast 由 caller 决定 compact / 拆子 / rewind。**caller 修后重跑**。

**不在本 v0 范围**：query LLM caller（query 路径目前是前端纯搜索）/ chunk-manifest.jsonl 落盘（ADR-009 P1 波次）/ 段落级 token 估算 + 重组（query.md §7 P4 gate 完整实现需 chunk-manifest）。

---

## 2. 阶段 2 — 提炼（tier: standard）

**目的**：按 page-template 的骨架产出结构化 frontmatter + 章节主体。

**步骤**
1. 加载对应 `schema/page-templates/{type}.md`（提案流时选最近邻 type 的 template 作起点）
2. 生成 frontmatter，必含：
   - `title`（P6：entity 带实体名前缀、event 带时间/机构前缀）
   - `category`、`type`、`tags`、`depth`、`heat: 0`、`last_accessed: {今日}`
   - `source_raw`：**逐字 copy-paste** 本次 raw 文件的完整路径（含所有子目录段与完整文件名），**不得简写 / 概括 / 截短 / 替换分隔符**。**路径基准相对 `tenant/<id>/`**，写 `raw/media/...` 或 `raw/inbox/proposals/...`，**不带 `tenant/<id>/` 前缀**（详见 `AGENTS.md §4` source_raw 字段说明）。例：`raw/media/{本租户业务领域}-年报-来源机构-摘要词.md` 不能简写为 `raw/media/摘要词.md`。多源时列出全部，每条独立一行。此字段是 lint §2.h 死链校验与 P5 审计追溯的权威输入，路径漂移会直接导致 `broken: raw-missing`（首跑 Kimi prompt 超长触发概括性改写，2026-04-20 v1.6.1 P3 #7 结案）
   - `visibility`：按 `schema/roles-visibility.md` 默认映射
   - `last_model_tier: standard`
   - 若提案流：`type_proposal: true`
3. 生成章节：严格按 template 章节顺序与约束，不自创、不省略必填章节
4. glossary 归一（P8）：tag 与正文术语查 `schema/glossary.md`；归一完成置 `vocab_normalized: true`

**不做**：不猜字段（缺数据写 `TBD`）、不超 template 章节、不在本阶段做冲突判定。

---

## 2.A 阶段 A — 资产处理（P14a，ADR-024，opt-in，tier: vision-light）

**触发**：阶段 2 草稿生成完毕、§3 冲突合并前。Stage A 与 Stage 3 顺序无强依赖，但放 §3 前可让冲突阶段已知本次草稿的 asset 集合。

**目的**：把 raw 中的图通过 KDocs 团队空间永久落到企业云上 + vision LLM OCR + 抽图前后邻近文本，写入 `tenant/<id>/wiki/assets/index.jsonl` 供 §7 召回与未来 wiki 引用。

**输入**：raw markdown（含 clipper v0.5 输出的 `## Image inventory` 段） + 草稿 wiki 文档路径 + tenantId
**输出**：`tenant/<id>/wiki/assets/index.jsonl` 追加 N 行 + 一条 `stage-a-asset` log 审计行；v0 草稿 wiki 中图片 src **保留 original_url**（v0.1 起再做 `![](url)` → `![](cloud_url)` 改写）

**4 条 opt-in gate**（详见 `schema/assets.md §4` + `§6`）：
- **gate-1**：`schema/model-routing.md` 有 `vision-*` tier？无 → **整段跳过 Stage A**，所有图保持 `original_url`（fail-soft，不阻断 ingest）
- **gate-2**：visibility 风险（私有图带签名 token URL）→ 内容管家审过再处理；v0 不接 review，默认放行 + 标记 `needs_review: true`
- **gate-3**：`runtime-params §1.8` 是否启用 asset 处理（caller 可 override，默认 true）
- **gate-4**：log 必须写一行 `stage-a-asset` 审计行（含 `processed` / `success` / `failed` / `model` 字段）

**流程**：见 `schema/assets.md §6` 的 6 步骤（download+hash / dedup / upload / extract context / OCR / append jsonl）。单图任一步失败 → `status: "*-failed"` + `error_reason` 摘要，**不阻断 ingest**。

**v0 工程**：`tools/ingest/run.mjs`（deterministic path）与 `tools/ingest/deepseek-run.mjs`（LLM path）共享 `tools/lib/asset-pipeline.mjs::processAssets` 入口；vision LLM OCR 走 `tools/lib/token-gate.mjs::checkPromptBudget`（同 P4 ADR-023）。KDocs 上传走 `tools/lib/kdocs-uploader.mjs`，v0 mock 模式写本地 `tenant/<id>/raw/assets/{date}-mock/`，真接口接通后切 `mode: 'real'`（待维护者技术答复，见 `docs/asks/kdocs-team-upload.md`）。

---

## 3. 阶段 3 — 冲突与合并（tier: standard；异常升 heavy）

### 3.a 同名实体检查
1. 按 `title` 在 `wiki/` 搜索
2. 无 → 新建，跳阶段 4
3. 有 → 按 category 分流

### 3.b 合并策略（按 category 分流）

**event 类**（如 `market-digest`）：**永远新建，绝不合并**。
- 一份报告 = 一页；机构/主题撞名时用 `published_at` 区分
- `related` 双链到同主题历史 event 页即可

**entity 类**（如 `product` / `competitor`）：**有限合并**。
- **可覆盖字段**（由 template 的 lint 规则显式白名单定义）。示例：
  - product: `SKU 规格` / `建议零售价` / `tags` 追加
  - competitor: `市场份额` / `渠道与定价` / `最新定位`
- **不可覆盖**：`一句话定位`、"变更记录"章节（永远只追加）、已有决策双链
- **每次覆盖必须**：
  1. 旧值连同来源搬入"变更记录"章节，带时间戳
  2. `log.md` 记 `change_type: entity-field-overwrite` + 字段名 + 旧→新摘要

#### 3.b.1 "变更记录"章节条目格式（**共享范式**，所有 entity template 复用）

"变更记录"章节的每个条目按以下两种形式之一落盘，**禁止自创结构**：

**形式 A — 单行式（适用于"事件型"变更，如上市、下架、重大改版）**

```markdown
- **YYYY-MM-DD**：一句话事件描述。来源：`raw/path/to/source.md`
```

**形式 B — 嵌套式（适用于"字段覆盖"变更，含常规 entity-merge 与 review-gated 并列存档）**

```markdown
- **YYYY-MM-DD [change_type] 字段：{字段名}**（{可选限定，如"硬锁字段，standard 代行 heavy 判定"}）
  - 旧值（当前生效 | 已被覆盖）：{值}；来源：`raw/path`
  - 新值（已覆盖 | 候选，待人工审核）：{值}；覆盖依据：{一句话}
  - 证据：{列表或一句话}
  - 提案人：`{proposer_id}`（{proposer_role}）；提案路径：`raw/inbox/proposals/xxx.md`  ← 仅 correction 类需要
  - 处理状态：`review_required_reasons: [{reason枚举}] | []` — {一句话说明 heavy 代行情况或直接覆盖情况}
```

**形式 B 字段规则**：
- `[change_type]` 取值与 §6 log change_type 对齐：`entity-field-overwrite` / `proposal-correction` / `proposal-correction / review-gated`（并列存档时用后者）
- 旧值括号里的状态标签：白名单内覆盖用"已被覆盖"；review-gated 保留原值时用"当前生效"
- 新值括号里的状态标签：白名单内覆盖用"已覆盖"；review-gated 时用"候选，待人工审核"
- 证据字段在非 correction 场景可省略；提案人/提案路径字段仅 correction 类必填
- 处理状态字段必填，用于 lint 扫 `review_required_reasons` 非空时反查

### 3.c 多源冲突检测
同一字段不同 source 给出不同值时：
1. **并列呈现**：在对应章节（典型为"数据速查"/"市场份额"）列出每个来源 + 数值，禁止 agent 自行合并成单一值
2. **计算差异**：若数值相对差 > 20%（各 template 可在 lint 里自定阈值），触发 §3.d
3. **来源多样性校验（P5）**：若所有 source 均来自同一机构族，视作单一来源，P5 的交叉验证未满足 → 触发 §3.d

### 3.d 冲突升级（tier: heavy）
触发条件之一即升级：
- §3.c 差异超阈值 / 单一来源
- §3.b entity 字段覆盖的语义判定不明
- source 内部自我冲突（同一文件前后不一致）

升级动作：
1. 升 **heavy tier** 重新判定，但 **heavy 的结论也不自动消除分歧**
2. 页 frontmatter append `conflict-unresolved` 到 `review_required_reasons`
3. 把候选值、heavy 的判定理由，都写进"变更记录"章节
4. `log.md` 记 `change_type: review-gated`

---

## 4. 阶段 4 — 落地与记录

**步骤**
1. 写入 wiki/ 对应目录：
   - entity → `wiki/products/`、`wiki/competitors/` 等（参考目录图）
   - event → 对应事件目录（如 `wiki/notes/YYYY-MM-DD-xxx.md`）
2. 追加 `wiki/log.md` 1 行（见 §6 格式）
3. 提案流触发 → append `schema/type-proposals.jsonl`（见 §5）
4. 新增双链 → append `schema/entity-map.jsonl`（P12，schema 见 ADR-007）：
   - **`frontmatter.related` 生成硬门**（反臆造，2026-04-20 v1.6.1，query 实跑 P2 #6 结案）：`related:` 列表中的每个 `[[target]]` 只能是以下两类之一：
     1. **已存在**：`wiki/` 下当前**真实存在**的 md 文件（agent 在写入前须 `Glob` 或 `Read` 验证存在性；批量 ingest 时在内存维护"本批将创建"清单以避开未 flush）
     2. **同批新建**：本次 ingest **同一事务内**即将创建的兄弟页（典型场景：一次提交两份对立视角的 market-digest 时双向互链）
   - **不允许**指向 TBD 的、规划中的、假想的页（典型反例：agent 在本租户某实体页草稿里写 `[[竞品-A]] / [[竞品-B]] / [[竞品-C]]`，这些页都不存在 → 导致整个实体页被驳回不予落盘）
   - **替代方案**：想表达"应该有但当前还没有的关系"时，在正文"后续跟进事项"章节（event 类）或"TBD 标注"（entity 类）以**纯文本**提及，不要写进 frontmatter.related；待目标页真正创建后再走一次 correction proposal 回填 related
   - 违反此硬门 → 页 frontmatter 写入**阻塞**，进 `raw/inbox/gate-log.md` 记 `related-references-missing-page`，log.md 记 `inbox-gated`；同页其他可写部分也一并 hold（避免半成品污染）
   - 对 frontmatter `related:` 每新增 1 条通过硬门的 `[[target]]` 双链，构造 1 行 JSON 并 append：
     ```json
     {"ts":"YYYY-MM-DDThh:mm","from":"{本页 wiki path}","to":"{target wiki path}","rel_type":"{查 schema/relations.md}","source":"{本次 raw 路径}","event_type":"created"}
     ```
   - `rel_type` 查 `schema/relations.md` 注册表（种子 6 个：`mentions` / `competes_with` / `affects` / `derives_from` / `part_of` / `supersedes`）；未命中走**关系提案流**：行内加 `"rel_proposal": true`，同时 append 1 行到 `schema/relation-proposals.jsonl`
   - `competes_with` 等**语义对称**的 rel_type，对称 append 两行（A→B 与 B→A）
   - entity 字段覆盖、双链移除时分别用 `event_type: "updated"` / `"removed"`（ingest 阶段 3.b 覆盖动作触发）
5. **raw/ 不动**（P7：不改名、不移动、不增删）

---

## 4.5 用户提案分支（source = `raw/inbox/proposals/**`）

**前提**：§0.x 已判定本次 source 为用户提案分支，且 proposal frontmatter `status: approved`。

### 4.5.a 公共准备

1. 读 proposal md 全文与 frontmatter
   - 正文结构必须符合 `raw/inbox/proposals/README.md §正文结构（v0.3）`
   - 2026-04-25 之前已 archived / rejected 的旧 proposal 可 best-effort 读取；后续 pending proposal 缺必需 H2/H3 结构时，不落地，append `raw/inbox/gate-log.md` 记 `proposal-body-invalid`，log.md 记 `inbox-gated`
   - `new-ingest` 必读 H2：`1. 主张` / `2. 证据` / `3. 建议入库形态` / `4. 提案人备注`
   - `correction` 必读 H2：`1. 提案背景` / `2. 待改字段` / `3. 影响范围` / `4. 提案人备注`；`待改字段` 下每个 H3 必须含 `现值` / `建议新值` / `理由` / `证据`
2. 构造"扩展 source_raw"：本次入 wiki 页 frontmatter 的 `source_raw` 须包含：
   - proposal 自身路径（`raw/inbox/proposals/xxx.md`）
   - proposal frontmatter 中 `proposer_id` / `proposer_role` / `submitted_at` 作为 **顶层 `source_meta` mapping**（与 `source_raw` 并列，不嵌套进 `source_raw` 列表项，也不覆盖已有顶层字段）。YAML 结构如下：
     ```yaml
     source_raw:
       - raw/media/xxx.md                        # 原有 source
       - raw/inbox/proposals/2026-04-19-xxx.md   # 本次 proposal 路径
     source_meta:
       proposal_path: raw/inbox/proposals/2026-04-19-xxx.md
       proposer_id: member-lw-042
       proposer_role: member
       submitted_at: 2026-04-19T14:20
     ```
   - `source_meta` 仅记本次 proposal 的元信息；若同一页后续再经历 correction，后续提案的元信息**追加到变更记录的嵌套条目**（§3.b.1 形式 B），**不覆盖顶层 source_meta**（顶层 source_meta 仅追溯"最近一次触发本页写入的 proposal"，历史 proposer 靠变更记录溯源）
   - new-ingest 类：若 proposal 正文引用了其他 `raw/` 源（访谈录音、外部报告等），一并列入 `source_raw`
3. 按 `proposal_kind` 分流：
   - `new-ingest` → §4.5.b
   - `correction` → §4.5.c

### 4.5.b new-ingest 子分支（复用正常流）

**原则**：把 proposal md 视作一份新 raw，**复用阶段 1-4**，不引入第二套流程。

1. 以 proposal md 的 `主张` + `证据` + `建议入库形态` 为输入进阶段 1（扫描归类）→ 阶段 2（提炼）→ 阶段 3（冲突与合并）→ 阶段 4（落地）
2. 阶段 2 frontmatter 额外置：
   - `source_raw` 按 §4.5.a step 2 扩展填写
   - `proposal_origin: new-ingest`（留痕，便于后续审计与 lint 采样）
3. 阶段 3 若触发 entity-merge / 多源冲突，按原 §3 规则处理；`review_required_reasons` 仍可被 append
4. 阶段 4 log.md 的 `change_type` 取 `proposal-new-ingest`（而非 `new-page` / `entity-merge`，便于区分来源）

### 4.5.c correction 子分支（走 §3.b entity-merge）

**原则**：纠错不是新建页，而是对既有 wiki 页做字段级修订；强制走 §3.b 白名单覆盖 + 变更记录。

1. 根据 proposal frontmatter `target_page` 定位既有 wiki 页
   - 目标页不存在 → 不落地，append `raw/inbox/gate-log.md` 记 `proposal-target-missing`，log.md 记 `inbox-gated`
2. 读 proposal 正文 `## 2. 待改字段` 中每个 H3 的"现值 × 建议新值 × 理由 × 证据"（proposal md 内部结构由 `raw/inbox/proposals/README.md §正文结构（v0.3）` 约束）
   - 正文 `## 3. 影响范围` 的 `target_page` 必须与 frontmatter `target_page` 一致；不一致 → `proposal-contract-invalid`
   - `visibility_risk: may-cross-visibility` 时，不直接落地，先按 P10 进入人工 gate
3. 对每一个待改字段：
   - **字段在 template 覆盖白名单内** → 执行 §3.b 常规覆盖（旧值搬入"变更记录"章节 + log 记 `entity-field-overwrite`）
   - **字段不在白名单（含"一句话定位"等硬锁字段）** → **不直接覆盖**：
     1. 升 heavy tier 重新判定（是否确有充分证据推翻原值）
     2. 页 frontmatter append `hard-lock-field` 到 `review_required_reasons`
     3. 新值与旧值并列写入"变更记录"章节，标注 proposal 来源
     4. log.md 记 `change_type: proposal-correction` + `review-gated`
4. 所有覆盖动作的"变更记录"条目必须带上 `proposer_id` 与 proposal 路径，便于反查；条目结构按 §3.b.1 形式 B 填写
5. 阶段 4 log.md 的 `change_type` 取 `proposal-correction`；若字段 2 触发 heavy 升级并 review-gated，按 §6 "两行并列写法"再追加一条 `review-gated` 行
6. **证据文件未入 `raw/` 时的处理**：proposal 正文引用的内部文件（如销售样本、内部会议纪要）若尚未入 `raw/`，**不列入 `source_raw`**；在变更记录条目的"证据"字段里文字说明即可。如需完整溯源，应先走一次独立 ingest 把证据文件纳入 `raw/`，再基于已入库证据提 correction

### 4.5.d 提案归档（阶段 4 之后）

**仅在 ingest 成功写入 wiki 页（含 review-gated）后执行**：

1. 将 proposal md 移动到 `raw/inbox/proposals/archived/YYYY-MM/`（按 proposal `submitted_at` 的年月分桶）
2. **注意**：此处"移动"是 proposal 管道的内部归档，不违反 P7（P7 约束的是 `raw/` 其他子目录的 source，proposals 管道的生命周期管理由 ADR-008 独立定义）
3. log.md 追加行内补 `archived:{新路径}`，便于审计

**失败回退**：若 ingest 在阶段 2/3 中止（如 category 判不定、entity 必填字段抽不出），proposal md 留在原位置不归档；人工复核后决定重跑或驳回。

---

## 5. 提案流（阶段 1 未命中 type 时）

**触发**：category 判定成功，type 不在 `schema/types.md` 注册表内。

**动作**
1. Agent 选一个最近邻已注册 type 的 template 作为起点
2. 页面 frontmatter：
   - `type: {agent 提议的新 type 名}`
   - `type_proposal: true`
3. Append 1 行 JSON 到 `schema/type-proposals.jsonl`：
   ```json
   {"ts":"YYYY-MM-DDThh:mm","category":"entity|event","proposed_type":"xxx","example_page":"wiki/path/to.md","rationale":"一句话理由","nearest_type":"product"}
   ```
4. **不中断 ingest**，页面正常写入并继续阶段 3/4

**一次 ingest 最多提 1 个新 type**。遇到多个未知 type 时：第二个之后的 page 走 `inbox-gated`。

**后续**：lint 批次汇总 pending 提案 → 人工批/驳；批准后由人工在 `schema/types.md` 追加条目、创建 `page-templates/{type}.md`，并在 jsonl 行尾补 `"status":"approved"`。

---

## 6. log.md 追加格式

每次 ingest 在 `wiki/log.md` **顶部**追加 1 行（时间倒序）：

```
YYYY-MM-DD hh:mm | ingest | {source_raw_path} → {wiki_page_path} | tier:{light+standard[+heavy]} | model:{实际调用的最高级 model id} | {change_type} | {一句话摘要}[ | archived:{归档路径}]
```

- `tier:` 记本次实际走过的所有 tier，如 `light+standard` 或 `light+standard+heavy`
- `model:` 记**最高一级 tier 实际调用的 model id**（与 `schema/model-routing.md` 登记一致，审计用；品牌替换时此处会变，宪法不动）
  - **权威来源**：运行时模型 API 返回的 `id` 字段（或 agent 在 ingest 启动时记录的实际调用 id），**不得**受 prompt 中任何 agent 角色扮演 / 人格设定 / "你是 X" 指令影响
  - **典型反例**（2026-04-20 首跑 Kimi 实跑发现）：prompt 含 `dev-simulation:claude-opus-4-7` 字样时，Kimi 把自身 model 错写为 `claude-opus-4-7`；正确写法是 `kimi-k2.5`
  - 开发态模拟（本地无真实 API 回写）用 `dev-simulation:{实际模型 id}` 前缀标注（见 `schema/model-routing.md` 开发态条目），但 `{实际模型 id}` 仍须**严格**是当次调用的模型，不写其他
- `change_type` 取值：`new-page` / `entity-merge` / `entity-field-overwrite` / `event-new` / `type-proposal` / `review-gated` / `inbox-gated` / `proposal-new-ingest` / `proposal-correction`
- `archived:` 可选末尾字段，**仅在 source 来自 `raw/inbox/proposals/**` 且已按 §4.5.d 归档时填写**，值为归档后的完整路径。若本次产生两行 log（见下），archived 只挂在第一行

**两行并列写法（correction 触发 heavy 升级 / review-gated 时）**

同一 proposal 触发两条 log 行时，按以下约定分工：

```
2026-04-19 15:10 | ingest | raw/inbox/proposals/xxx.md → wiki/products/yyy.md | tier:standard | model:xxx | proposal-correction | 字段1「...」覆盖 ...；proposer:xxx | archived:raw/inbox/proposals/archived/2026-04/xxx.md
2026-04-19 15:10 | ingest | (同上) | tier:standard[本应 heavy，standard 代行] | model:xxx | review-gated | 字段2「...」硬锁字段，新旧并列写入变更记录，review_required_reasons:[hard-lock-field]；proposer:xxx
```

- 两行 `ts` 必须相同（同一次 ingest）
- 第二行的 `src → dst` 用 `(同上)` 缩写，避免重复
- 第二行的 `tier:` 若存在代行情况（运行时 agent 能力未达升级要求），追加 `[本应 {目标 tier}，{实际 tier} 代行]` 的方括号注
- `archived:` 字段只挂第一行；第二行不再写（避免双写引起路径歧义）
- 第一行的 `change_type` 记"主改动类型"（`proposal-correction` 或 `entity-merge`），第二行专用于 `review-gated`

**review 事件格式**（ADR-015，M2.3 前端审核台接通时启用）

前端 approve / reject proposal 时**不**走 ingest 管道，但共用 `wiki/log.md` 作为审计流。事件 op 为 `review`（与 `ingest` / `query` / `lint` 并列），列语义如下：

```
YYYY-MM-DD hh:mm | review | {proposal 原路径} | action:approve|reject | reviewer:{role}:{id} | reason:{枚举值 or —} | note:{自由文本 or —} | archived:{归档后路径}
```

- `action`: `approve` 或 `reject`
- `reviewer`: `{role}:{id}`，role ∈ `{admin, content-steward}`（其他 role POST 被服务端 403 拦截）
- `reason`: `action:approve` 时固定为 `—`；`action:reject` 时必为 `raw/inbox/proposals/README.md` 中「驳回理由枚举」5 值之一
- `note`: 审批人自由文本（<=140 字），无则 `—`；**规范化**：`|` → `¦`、换行 → 空格（保证单行解析不歧义）
- `archived`: approve → `raw/inbox/proposals/archived/YYYY-MM/...`；reject → `raw/inbox/proposals/rejected/...`
- **这是前端对 `wiki/` 唯一的写入例外**（ADR-012 禁区松动），仅限 `wiki/log.md` 单文件 append；前端禁止写任何其他 `wiki/**` 路径
- 审批本身不触发 ingest；后续 ingest agent 扫到 `archived/YYYY-MM/` 下 `status: approved` 的 proposal 时，按 §4.5 走正常入库（会单独追加 `ingest | ...proposal-correction / proposal-new-ingest...` 事件行）。即：一条被通过的 proposal 在 log.md 留下**两条**事件行 —— 先 `review action:approve`，后 `ingest proposal-*`

---

## 7. Gate 与失败处理

**强制 gate**（不继续落地，或页写入并 append reason 到 `review_required_reasons`）：

| 触发条件 | 动作 | reason append 值 |
|---------|------|----------------|
| category 判不定 | 留 `raw/inbox/`，log 记 `inbox-gated` | — |
| §3.d 冲突升级 | 页写入，append reason | `conflict-unresolved` |
| source 单一且 template 要求≥2（如 competitor P5） | 页写入，append reason | `single-source-insufficient` |
| entity 必填字段抽不出（如无 title 候选） | 不写入，append `raw/inbox/gate-log.md` | — |
| template lint 硬字段缺失（如 product 必填 `related: [[竞品-...]]` 无法生成） | 页写入，append reason | `missing-required-relations`（`related`）/ `missing-required-frontmatter`（其他必填） |
| 本次 ingest 已提一个 type 提案，又遇第二个未知 type | 第二个 page 走 `inbox-gated` | — |
| `deployment-config.md` 引用的必填 slot 缺失（如 `model-routing.md` 不存在或 tier 未填全） | 流程不启动，lint 报 `deployment-config-missing` | — |
| proposal frontmatter `status` ≠ `approved`（pending / rejected / 缺失） | agent 不处理（pending 由 lint 批次汇总给管理员；rejected 归档后忽略） | — |
| proposal frontmatter 契约违反（new-ingest 缺 `related_query_log`、correction 缺 `target_page`、`proposal_kind` 非法） | 不落地，append `raw/inbox/gate-log.md` 记 `proposal-contract-invalid` | — |
| proposal 正文结构违反 v0.3（缺必需 H2/H3、correction 字段块缺 `现值/建议新值/理由/证据`） | 不落地，append `raw/inbox/gate-log.md` 记 `proposal-body-invalid`，log.md 记 `inbox-gated` | — |
| correction 的 `target_page` 在 wiki 中不存在 | 不落地，append `raw/inbox/gate-log.md` 记 `proposal-target-missing`，log.md 记 `inbox-gated` | — |
| correction 试图修改 template 覆盖白名单**外**的字段（含"一句话定位"等硬锁字段） | 升 heavy 重判 → 页写入，append reason，log 记 `proposal-correction` + `review-gated` | `hard-lock-field` |
| §3.b entity 字段覆盖的语义判定不明（heavy 判定后仍留疑问） | 页写入，append reason，走 review-gated | `entity-field-ambiguous` |
| visibility 判定为 `confidential`（由 `roles-visibility.md §4.b` 自动映射） | 页写入，append reason | `confidential-sensitive` |
| query §7 P5：模型生成引用的锚点在 chunk-manifest 不存在 | 该引用降级页级 `[[path]]`，append reason | `citation-invalid`（**注**：当前落在 query 回填/提案的 user-proposal 页上，而非直接入 wiki；语义保留为未来 query→wiki 回填路径就绪时启用） |

**Reason 枚举登记表（M1 权威来源，封闭枚举）**：`schema/workflows/ingest.md §7` 上方 Gate 表的"reason append 值"列即为全集；**agent 只能从下表取值**，**严禁自造新值**（典型反例：首跑 Kimi 写入 `"type-proposal"` —— 这不是 reason，是 change_type，应在 log 行的 change_type 字段；或遇到类似"新 type 需审核"的语义应写 `missing-required-frontmatter` 或留空，不自造 reason）。新增 reason 须走 ADR 评审，同步更新 AGENTS.md §5 gate 第 1 条、PRINCIPLES.md P11 说明、本表与 `schema/page-templates/*.md` frontmatter 示例。lint.md §2.a frontmatter 齐全性校验会以此枚举做 enum check，非枚举值标 `broken: review-reason-not-in-enum` 入 §4 人工 gate。

| Reason | 语义 |
|--------|------|
| `hard-lock-field` | correction 试图改白名单外字段（典型：一句话定位） |
| `missing-required-relations` | template 硬字段 `related` 不满足（如 product 必填竞品链） |
| `missing-required-frontmatter` | template 其他必填 frontmatter 缺失 |
| `single-source-insufficient` | P5 交叉验证未满足，单一来源或单一机构族 |
| `conflict-unresolved` | §3.d 多源冲突升 heavy 后仍未消除分歧 |
| `entity-field-ambiguous` | §3.b entity 字段覆盖语义判定不明 |
| `confidential-sensitive` | visibility=confidential 自动附加 |
| `citation-invalid` | query §7 P5 模型 hallucinate 锚点（预留，暂不直接 append wiki 页） |

**ingest 与 lint 的边界**：ingest 阶段**预检 template 的 lint "硬字段"**（frontmatter 必填、必填 `related`、必填 `tags` 命中等），缺失时走 Gate 表 append 对应 reason 到 `review_required_reasons`。**软字段**（章节间距、更新频率、冷归档阈值等）由独立 `lint.md` workflow 定期批跑，不在 ingest 阶段触发。各 template 的"硬字段"清单在 template 文件顶部显式声明。

**幂等性**：同一份 raw 重跑应产生同一个 wiki page path 与相同 frontmatter（正文允许因 tier 抽样差异而微调）；tier 升级决策每次重新评估，不缓存。

---

## 8. 原则追溯矩阵

| 阶段 | 对应原则 |
|------|---------|
| 0.x 入口判定 | P11（人工审 + raw 同源）、P10（权限双轴） |
| 1 扫描归类 | P3（硬 category 软 type）、P14b（tier 路由） |
| 2 提炼 | P6（命名）、P8（glossary）、P10（visibility）、P5（source_raw） |
| 3 冲突与合并 | P5（交叉验证）、P7（raw 不动）、P12（双链）、P13（heat） |
| 4 落地记录 | P5（可审计）、P14b（tier + model 留痕） |
| 4.5 用户提案分支 | P11（raw 同源 + 源头审核）、P7（raw 不改，含 proposal 归档只移动）、P5（扩展 source_raw + source_meta 全留痕）、P10（proposer_role 与 visibility 对齐） |
| 5 提案流（type） | P3（type 软 enum） |
| 7 Gate | P5（可审计 gate）、P10（visibility 兜底） |

---

## 9. POC 首跑发现（2026-04-19）

首次真实 ingest（示例产品-演示产品，product template）暴露的规范 gap。**M1 阶段必修**用于解除阻塞，**可选**进入后续迭代。

> 已闭环项（M1 必修 #1-#4 全部、可选 #6、二跑 #10/#13、三跑 #14-#18 全部）归档至 `docs/archive/tbd-and-gaps-closed/schema-workflow-ingest-md-section-9-closed-items.md`（2026-04-23，波 1）。以下仅列仍开放项。

### 可选（先记录，后续迭代）

5. **raw 文件 header 格式无规范** — 采集器 / 分身 / 人工 drop 给的 header 格式各异。**Fix**：定义推荐 header（source_url / fetched_at / published_at / publisher），允许缺省。
7. **小 source 跳 tier 分层** — source < X KB 时 light→standard 两步 LLM 调用开销可能 > 合并收益。考虑"体积阈值"跳阶段。
8. **title 中/英品牌规则** — product template 示例 `示例产品-SuperX`（中英混合），本次 `示例产品-演示产品`（全中）。需在 P6 或 template 明确。
9. **entity 类时间锚点字段** — product 无 `published_at`，本次"上市时间 2019-04-09"落在"变更记录"章节。未来可评估加 `first_seen_at` 可选字段。

### 二跑补充（event 链路 / 2026-04-19，仍开放项）

> Source: `raw/media/中国啤酒业2025年图鉴-示例企业失速-燕京狂飙.md` → `wiki/market-digests/2026-Q2-蓝鲨消费-2025中国啤酒业盘点.md`；market-digest template 首跑。

11. **原文位置的"阅读建议"不适配网页文章**（可选）— market-digest template §"原文位置"原文要求"页码"，但网页文章无页码。本次变通为"核心章节名"。**Fix**：template 措辞改为"页码 / 章节锚点 / 时间段（视频）三选一"。
12. **event 类 related 硬字段未定**（可选）— product 硬要求 ≥1 `related: [[竞品-...]]`；market-digest template 未设硬要求，本次关联 1 条 `[[示例产品-演示产品]]` 算软满足。**Fix**：market-digest template 可补"至少 1 条 related（指向受本报告影响的 entity）"；或明确 soft hint。

---

### 三跑 standard 代行 heavy 的观察（留存观察，不立 gap）

- 三跑硬锁字段"一句话定位"的新值带两条**内部证据**（未入 raw 的 POS 样本、内部会议纪要）+ 一条公开证据（小红书话题页）。sonnet standard 代行时选择**保留旧值 + 并列存档候选值**，自评可信度 55%，判断若 heavy 重跑可能得出"接受新值 + 附条件（先把 POS 入 raw）"的不同结论。
- **启示**：标准 standard 层面对"证据充分度"的判断**偏保守**是合规属性而非能力缺陷；未来国产合规模型同等条件下大概率走同路径。保守决策把不确定性外推给人工审核，是 §4.5.c "硬锁字段必升 heavy + append `hard-lock-field` 到 `review_required_reasons`" 设计意图的实现。
- **不立 gap**：本次没有发现需要固化到 spec 的新规则，只是对 P14b tier 路由意图的一次经验验证。

---

## Changelog

- **2026-04-25 v1.6.3**（proposal 正文结构对齐）：§4.5.a 增加 proposal 正文结构前置校验，引用 `raw/inbox/proposals/README.md §正文结构（v0.3）`；new-ingest 明确读取 `主张/证据/建议入库形态`，correction 明确读取 `待改字段` 下每个 H3 的 `现值/建议新值/理由/证据`；§7 gate 表新增 `proposal-body-invalid`。

- **2026-04-22 v1.6.2**（ADR-015 落地涟漪）：§6 末尾新增"review 事件格式"段落 —— `review` 作为与 `ingest` / `query` / `lint` 并列的第四种 `op`；列语义（action / reviewer / reason / note / archived）+ `|` `\n` 规范化规则 + approve 后 ingest 会追加第二行的约定。reason 枚举权威定义在 `raw/inbox/proposals/README.md` 「驳回理由枚举」段（5 值），本文仅引用。ingest 主流程本身不变。

- **2026-04-20 v1.6.1**（Kimi 首跑 ingest 实跑涟漪，closing 3 条 P2/P3 缺陷）：
  - **P2 model 字段不受角色扮演影响**：§6 `model:` 行改写，明确"权威来源是运行时模型 API 返回的 `id`，不受 prompt 中 agent 角色扮演 / 人格设定影响"；附首跑反例（Kimi 在 `dev-simulation:claude-opus-4-7` framing 下错写自身为 claude-opus-4-7）。query.md §6 同步修订。
  - **P2 review_required_reasons 封闭枚举**：§7 Reason 枚举登记表段补"封闭枚举 + 严禁自造 + 首跑反例（Kimi 写 `type-proposal` 非本枚举值）"；明确 lint.md §2.a 的 enum check 做兜底。
  - **P2 related 反臆造硬门**：§4 step 4 重写 —— `frontmatter.related` 只能指向"当前真实存在的 md 页"或"本次 ingest 同批新建的兄弟页"，**不得**指向 TBD / 规划中的页；违反阻塞页写入进 `inbox-gated`。首跑 Kimi 在示例企业啤酒实体页草稿写 `[[竞品-百威]] / [[竞品-青岛啤酒]] / [[竞品-燕京啤酒]]` 三不存在页 → 整页被驳回，即为此硬门的手工执行。
  - **P3 source_raw 路径原样**：§2 step 2 `source_raw` 要求"逐字 copy-paste 完整路径，不得简写 / 概括 / 截短"；附首跑反例（Kimi 把 `示例企业啤酒2025年报-新浪财经-韧性高端化驱动增长.md` 简写为 `韧性论.md`）。
- **2026-04-20 v1.6**（lint dry-run P1 #5 结案）：`review_required: bool` → `review_required_reasons: list` 全文迁移 —— §0 输出清单、§3.b.1 处理状态字段、§3.d 冲突升级、§4.5.b new-ingest / §4.5.c correction / §6 log 两行并列示例同步；**§7 Gate 表加"reason append 值"列** + 新增 3 条触发（entity-field-ambiguous / confidential-sensitive / citation-invalid）+ Reason 枚举登记小表（M1 权威来源，新增 reason 走 ADR）。涟漪到 AGENTS.md / PRINCIPLES.md / 3 模板 / roles-visibility.md / query.md / lint.md / 现有 wiki 页。
- **2026-04-19 v1.5**：三跑（correction proposal 首跑，sonnet 代行 standard）完成。消化 5 条 gap（3 必修 + 2 可选）：新增 §3.b.1 变更记录条目共享范式（形式 A 单行 / 形式 B 嵌套）；§4.5.a 补 `source_meta` 顶层 mapping YAML 示例与"仅记最近 proposer"规则；§4.5.c 补"证据未入 raw"处理规则；§6 log 格式扩展（`archived:` 可选尾字段 + 两行并列写法含 `(同上)` 缩写 / `[本应 X，Y 代行]` 方括号注）；§8 追溯矩阵补 §0.x 与 §4.5 两行。§9 增三跑清单 #14-#18 全部闭环标记 + standard 代行 heavy 的经验观察。
- **2026-04-19 v1.4**：依据 ADR-007 细化 §4 步骤 4 —— entity-map.jsonl 写入时需构造完整行（ts / from / to / rel_type / source / event_type），未命中 rel_type 走关系提案流（`schema/relation-proposals.jsonl`）；语义对称的 rel_type 对称 append 两行。§9 #6 / #13 关闭。
> 更早条目（v1 → v1.3）归档至 [`../../docs/archive/changelogs-rolled-off/schema-workflow-ingest-md-changelog-v1-to-v1.3.md`](../../docs/archive/changelogs-rolled-off/schema-workflow-ingest-md-changelog-v1-to-v1.3.md)（2026-04-23，波 2）。

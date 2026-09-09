# Workflow: lint — 全库定期巡检 + 软字段修复 + 提案汇总

> **适用**：批量扫 `wiki/` + `schema/` 的定期/手动巡检。与 `ingest` / `query` 的**单次 pipeline**不同，lint 是**批处理**。
> **读者**：运行时 wiki agent（任何模型，模型无关）。
> **原则追溯**：P1（heat 冷归档）、P2（depth）、P5（审计）、P8（glossary 归一）、P10（visibility）、P11（人工 gate）、P12（双链对称/有效/必要 + entity-map 事件流）、P13（主搜 + 深搜分档）、P14b（tier 路由）。
> **前置**：agent 已读 `AGENTS.md` 与 `PRINCIPLES.md`，加载 `schema/deployment-config.md` + 各 slot 文件。

---

## 0. 输入 / 输出

**输入**
- `wiki/`（全扫）
- `schema/`（types / relations / type-proposals / relation-proposals / glossary / roles-visibility / model-routing / deployment-config / entity-map）
- 上次 lint 报告页（用于增量对比；首跑无）

**输出**
- `wiki/log.md` append 1 行（本次 lint 摘要）
- **lint 报告页**：`wiki/notes/YYYY-MM-DD-lint-report.md`（一次 lint 一份）
- 自动修复：按 §3 白名单**直接改页**，每笔改动在报告页记录
- 人工 gate：按 §4 清单**不自动改**，只列入报告页"待人工"章节
- 可能触发的新页：`schema/type-proposals` / `relation-proposals` 中新批准项落地（由人类另起 commit，lint 不自动落）

**不做**
- 不改 `raw/`
- 不改 `PRINCIPLES.md` / `AGENTS.md` / `CLAUDE.md`
- 不自动批准任何提案（type / relation / visibility 降级等）

---

## 1. 执行模式

| 模式 | 触发 | 子检查频率来源 | tier 默认 |
|------|------|---------------|-----------|
| **scheduled** | cron 定时 | **按子检查独立**：调度器读 `schema/runtime-params.md §1.3` 每个 `lint_freq_*_hours`，当前时间 − 上次运行 ts ≥ 参数值则触发 | standard |
| **post-ingest** | ingest 完成后追一次**轻量 lint**（仅对本次新/改页） | 每次 ingest 后 | light |
| **manual** | 人工触发 | 按需（忽略 `lint_freq_*` 调度，强制跑指定子检查） | standard（涉及语义判定升 heavy） |

> 三模式共用本文所有子检查，但 **post-ingest 轻量 lint** 只跑 §2.a / §2.b / §2.g（frontmatter 齐全 / 本次新增双链对称 / deployment-config 健康）。
> **硬约束**：本文**禁止硬编码数值阈值 / 时间窗**（`runtime-params.md §4`）。所有数值引用参数名，实际值由企业按行业调优。

---

## 2. 子检查清单

### 2.a frontmatter 齐全性（P3、P10、P14b）

- 扫每页 frontmatter，对照 **`AGENTS.md` §4 必填清单（single source of truth，2026-04-20 lint dry-run P2 #11 结案）**；`schema/page-templates/{type}.md` 仅是**示例骨架**，与 §4 冲突时以 §4 为准
- **缺字段** → 标 `broken: frontmatter-incomplete`，进 §4 人工 gate（不自动补，因为语义不可猜）
- **值非法**（如 `category` 不是 `entity|event`、`depth` 不在 1-5）→ 同上
- **枚举字段校验**（封闭 enum，值必须来自登记表；2026-04-20 v1.1.12 新增，query 实跑 P2 #5 结案）：
  - `review_required_reasons: [...]` 每项必须来自 `ingest.md §7` Reason 枚举登记表（当前 8 值：`hard-lock-field` / `missing-required-relations` / `missing-required-frontmatter` / `single-source-insufficient` / `conflict-unresolved` / `entity-field-ambiguous` / `confidential-sensitive` / `citation-invalid`）；非枚举值（如 Kimi 首跑写入的 `type-proposal`）标 `broken: review-reason-not-in-enum`，进 §4 人工 gate（接收方 admin，让管理员决定是否修正为正确枚举值或升枚举扩展 ADR）
  - `category` / `type` / `visibility` / `last_model_tier` 等已在"值非法"段覆盖；本条专补 list-of-enum 类字段
  - 失败不自动改（语义不可猜），仅标记 + 路由人工
- **page-template 漂移检测**：page-template 示例 frontmatter 与 AGENTS.md §4 不一致时，标 `broken: page-template-drift` 进 §4 人工 gate（接收方 admin），由人决定是否更新 template 示例；lint 不自动改 template，因 template 示例可能故意演示某种合法子集

### 2.b 双链对称 / 有效 / 必要（P12）

**对称性**：
- 对 `schema/relations.md` 中声明为**语义对称**的 rel_type（如 `competes_with`），扫 `entity-map.jsonl` —— A→B 必须有配对的 B→A
- 缺配对 → **自动补 append** 一行（§3 白名单）
- `frontmatter.related` 的 live view 与 jsonl 最新 `event_type` 不一致（有 `removed` 但仍在 related） → **自动修** frontmatter

**有效性**：
- `frontmatter.related: [[X]]` 指向的页**不存在** → 标 `broken: dangling-related`
- 区分两种：被 supersedes 冷归档的 / 真失踪；前者自动修改链接为冷页路径（§3），后者入 §4

**必要性**：
- 页 A 与页 B 有双链，但 `entity-map.jsonl` 最近 `relation_staleness_months` 月（参数见 `schema/runtime-params.md §1.2`）无 `updated` 事件 → **候选过期**，进报告页 "关系老化" 章节（不自动删）

**一致性**（frontmatter live view ↔ jsonl 事件流，ADR-007 对齐）：
- 对每页 `frontmatter.related: [[X]]` 每一条，扫 `entity-map.jsonl` 查源页 → X 的事件链
- **jsonl 无任何对应事件** → 标 `broken: related-not-in-entity-map`，进 §4 人工 gate（典型场景：ingest 遗漏 append jsonl 导致对称性/必要性校验失效的兜底）
- **最新事件为 `removed`** 但 frontmatter 仍有此 related → 已在"对称性"段覆盖，走自动修
- 反向（jsonl 有 `created`/`updated` 但 frontmatter 无对应 related）**不校验**：作者可能主观精简显式双链，不强制回填

### 2.c glossary 归一（P8）

- 扫 wiki 正文与 tags，对照 `schema/glossary.md` 的正式名/俗称映射
- 发现未归一的 → **自动替换**（§3 白名单）+ 页置 `vocab_normalized: true`
- glossary 本身未覆盖的新词 → 进报告页 "术语新词" 章节（人类决定是否入表）

### 2.d 冷热迁移判定（P1、P13）

- 计算每页"当前 heat 分位" × "depth"
- 迁冷判定（阈值参数见 `schema/runtime-params.md §1.2`）：
  - `heat ≤ cold_migration_heat_threshold` 且 `last_accessed < today − cold_migration_inactive_days` 且 `depth ≥ 3` → **迁入 `wiki/cold/`**
  - 迁移前：frontmatter 记 `cold_since: {今日}`；`wiki/index.md` 剔除该页
  - 冷页被 query 深搜命中（heat +1 累计到阈值后）→ 回迁（本动作由 query.md 标记，lint 在下轮执行回迁）
- **entity 类默认不迁冷**（长期主体）；只迁 event 类 + notes + 被 supersedes 的旧 entity
- 迁移在 §3 白名单内，但**每笔**写报告页 "冷热迁移" 章节（P5 审计）

### 2.e type 提案汇总 + 实例数维护（P3）

**两职责合并**（职责 B 由 2026-04-20 lint dry-run P3 #12 结案新增，pull 模型；不推给 ingest 以免跨文件副作用污染单页落盘纯度）：

**职责 A：type 提案汇总**
- 扫 `schema/type-proposals.jsonl` 所有 `status: "pending"`（或缺 `status`）行
- 汇总到报告页 "Type 提案" 章节，每条：`proposed_type` / 提案时间 / 示例页 / 最近邻 type / 提案理由 / 同 proposed_type 累积提案次数
- **高频提案**（同一 `proposed_type` ≥ 3 次）在报告页置顶标红
- **不自动批准**：只汇总，进 §4

**职责 B：`schema/types.md` `Current pages: N` 维护**
- **遍历范围**：**全库聚合 = 所有 `tenant/<id>/wiki/`**（含 `tenant/<id>/wiki/cold/`），不区分 tenant；types.md 是全局软 enum 注册表（详见 `schema/types.md` 头部 "Current pages 口径" 段，2026-04-27 v0.4 明文化）
- 扫各 tenant `wiki/` 全部页面 frontmatter，按 `type` 字段计数
- **计数口径**：
  - 计入：`type_proposal: false` 或字段缺省、且 `type` 在 `types.md` 已登记的页（含冷归档页）
  - 排除：`type_proposal: true`（未登记 type，走提案流）、无 frontmatter、`type` 字段缺失（这些进 §2.a frontmatter 齐全性）
  - 排除：`raw/inbox/proposals/` 下的提案文件（非 wiki 页）
- 与 `schema/types.md` 各 type 条目下的 `Current pages: N` 对比
- 不一致 → §3 白名单**自动改写** `types.md` 对应行
- 统计到但 `types.md` 无对应条目（ingest 遗漏提案流的兜底）→ 进 §4 人工 gate，标 `type-not-registered`
- 改写后在报告页 §5 Summary 记"types.md 页数同步：{type}: old → new"一行

**工程化路线**：两职责均 100% 机械（jsonl / frontmatter 解析 + 字典聚合 + 模板行替换），无 LLM 依赖，可归 `tools/lint/`（ADR-009 规划）。

### 2.f relation 提案汇总（P12 / ADR-007）

- 同 §2.e，扫 `schema/relation-proposals.jsonl`
- 汇总到报告页 "Relation 提案" 章节；高频同 `rel_type` 置顶

### 2.g deployment-config 健康（ADR-006）

- 按 `schema/deployment-config.md` §1 表遍历：每个**必填 slot 文件存在且非空**
- `model-routing.md` 三 tier 齐（`light / standard / heavy`）
- `roles-visibility.md` 每 role 的 access 非空
- `glossary.md` 非空
- 任一失败 → lint 本身不阻塞，但在报告页顶部**红头告警** `deployment-config-unhealthy`；**下次 ingest/query 启动时会被预检阻塞**（见 ingest.md §7 / query.md §7）

### 2.h 死链 / broken 页

- 正文 markdown 链接与 `source_raw:` 指向路径存在性校验
- **路径基准**：`source_raw` 每条相对 `tenant/<id>/`（见 `AGENTS.md §4` source_raw 字段说明 + `ingest.md §2`），lint 解析时拼回 `<repo_root>/tenant/<id>/<source_raw>` 校验存在性；不得按 cwd=repo root 直读 `source_raw` 报死链
- raw/ 侧指向不存在 → 标 `broken: raw-missing`（agent 不能自己重获取，进 §4）
- **例外**：`source_raw:` 指向 `raw/inbox/proposals/archived/**` 下的路径视为**合法归档状态**（`ingest.md §4.5.d` 规定 proposal 处理后移入此目录），不标 raw-missing；真正的 raw-missing 仅限该路径自身也不存在的情形
- wiki/ 侧指向不存在 → 同 §2.b 失效双链流程

### 2.i 向量库增量（P13 深搜的支撑设施）

- 扫 `raw/` 与 `wiki/cold/`，对比上次 lint 时的清单
- 新增 / 变更 → 分块 + manifest 写入 + embedding 生成（tier 与失败处理分别见下）

**分块策略**（消费 `schema/runtime-params.md §1.4`，禁止硬编码数值）：

1. **一级边界**：按 `chunk_primary_boundary` 切。默认值 `h3-then-h2` —— 先以 H3 为 chunk 边界；若一段 H2 下没有任何 H3，则退回以 H2 为边界。
   - **H2 导语段处理**（2026-04-20 lint dry-run P2 #8 结案）：H2 下存在子 H3 且 H2 标题后有段落正文（导语段）时，导语段**并入第一个 H3 chunk**（拼接顺序 = H2 标题 + H2 导语 + 第一个 H3 标题 + H3 正文）。chunk 的 `anchor` 与 `title` 取第一个 H3（导语段搭车，不独立命名 anchor）；H2 标题自身不作为 anchor 出现。H2 下无任何 H3 时，走本条默认规则（H2 为边界），不触发导语合并。
2. **二级切分**：若一级 chunk 的 token 数超过 `chunk_max_tokens`，按 markdown paragraph 顺序二次切，产出多个子 chunk（命名见 2.i-2）。
3. **sliding window**：写入向量库前，每个 chunk 的 embedding 文本 = 本 chunk 正文 + 前后各 `chunk_sliding_window_paragraphs` 段做重叠；参数为 `0` 时完全关闭。重叠仅用于召回匹配，**不纳入 chunk 正文展示**（query 阶段回放时原样使用 chunk 本体文本）。

**锚点命名**（`[[path#anchor]]` 跨页引用的合法 anchor 集合由本步产生，是 §2.l 漂移检测、`query.md §4.a 段落级引用` 与 `query.md §7 P5 引用合法性 gate` 的**唯一数据源 / Single Source of Truth**；其他流程文件只能引用本规则、不得重述或变体）：

1. **一级 chunk**：anchor = `#{markdown 标题原文}`，**逐字保留**中文、空格、标点、数字编号前缀原样（例：H3 `### 2026 Q1 销售分析` → `#2026 Q1 销售分析`；H2 `## 2. 核心发现` → `#2. 核心发现`）。人类可读优先，**不做任何 slug 化 / 空格转连字符 / 编号剥离**。
2. **二级子 chunk**（二次切分产生）：anchor = `#{一级标题原文}-part-N`，N 从 `1` 起顺序编号（例：`#2026 Q1 销售分析-part-1`）。
3. **同页重名标题**：若一页内出现两个同文 H3，后者 anchor 追加 `-dup-N`（N 从 `2` 起）；同时进 §4 人工 gate 报"页内重名标题"，建议作者改写（重名会污染引用）。
4. **标题缺失**（正文首段在任何 H2/H3 之前）：若存在内容，生成 anchor `#intro`；页内若已有 `## intro` H2，前置段落退让用 `#preface`。
5. **稳定性约定**：anchor 仅在**作者改写标题**时变化；chunk 内容增删不影响 anchor。标题改写后的历史引用由 §2.l 检测漂移并修复。
6. **编号 H2/H3 的作者建议**（非强制）：模板里的 `## 1. 来源报告 / ## 2. 核心发现` 等**前置数字编号会完整纳入 anchor**（规则 1），一旦后续调序（如新增 `## 0.5 前言`）所有编号全部变化 → 触发 §2.l 全页 anchor 漂移。若页改序频繁，建议作者改用无编号 H2（参考 `schema/page-templates/product.md`）。本条为设计建议，不阻塞 ingest。

**输出契约**（lint 的职责**产出什么**；**存哪个后端**由 PRD TBD-6 定，不在本文决）：

1. **chunk manifest**（权威数据源，lint 必产）：每次 §2.i 跑完写一份 `schema/chunk-manifest.jsonl`，一行一个 chunk。字段：
   - `page_path`：**相对 repo root** 的页面路径（如 `wiki/products/{品牌}-{SKU}.md` 或 `raw/media/xxx.md`）；wiki 与 raw 两种源以路径前缀区分，保证 §2.l 锚点漂移检测与 `query.md §7 P5` 的路径比对基准一致
   - `anchor`：按"锚点命名"规则生成的字符串
   - `title`：anchor 对应的 markdown 标题原文（二级子 chunk 填一级标题 + `-part-N`）
   - `level`：`primary | secondary`（一级/二级切分产物）
   - `tokens`：chunk 正文 token 数
   - `content_hash`：chunk 正文 + 上下文窗口的 sha256（变更检测用）；`chunk_sliding_window_paragraphs = 0` 时 hash 仅对 chunk 正文取值，不拼接分隔符
   - `indexed_at`：本次 lint 写入 ts
2. **向量侧写入**（可选，由 ADR-014 v2 / ADR-010 后续选型决定）：M2 POC 暂不建 embedding 后端；未来若启用向量库，embedding 本身写入具体后端（FAISS / sqlite-vec / Chroma / 云服务），外键回 `chunk-manifest.jsonl` 的 `(page_path, anchor)`；后端切换不影响 manifest 结构
3. **增量判定**：`content_hash` 未变 → 跳过重建；变化 → 删旧 chunk + 重建。首跑视同全新
4. **合法 anchor 集合**：`§2.l` 锚点漂移检测与 `query.md §7 P5 引用合法性 gate` 均**只认** chunk manifest 里出现过的 `(page_path, anchor)` 对，不扫实时 markdown（避免各子检查重复解析 + 保证一致快照）
5. **幂等性**：同一份 wiki 状态连跑两次 §2.i 应产生完全相同的 manifest（不含 `indexed_at`）

**tier 与失败处理**：

1. **chunk 切分 / 锚点命名 / manifest 写入**：tier `light`。依据：规则 100% 机械（H2/H3 边界 + 字符串拼接 + 字段填充），无语义判断；未来可由 `tools/` 脚本完全替代 LLM（工程化路线见 ARCHITECTURE 后续 ADR）。
2. **embedding 生成**：不走 `light/standard/heavy` 三档（embedding 模型与生成式模型独立）；模型由 `schema/model-routing.md` 的 embedding 槽指定，本文不写死。
3. **失败分类**：
   - **页 markdown 解析失败**（结构损坏 / 编码异常）：标该页 `broken: chunk-failed`，进 §4 人工 gate；本页跳过，不影响其他页
   - **token 计数器异常**：按 `字符数 / 4` 兜底估算，报告页 §13（向量库 / chunk manifest 状态）备注
   - **manifest 写入失败**（FS 满 / 权限）：lint 中止本子检查，红头告警写入报告页 §9
   - **embedding 后端未启用 / 不可达**：manifest 照常写入；向量侧标 `embedding_pending`，下次 lint 或 ADR-014 v2 后补；不阻塞主流程
4. **与 runtime-params 对齐**：本步 tier 结论与 `runtime-params.md §2.6 #4` "heavy tier" 表述不一致 —— 后者是 v0.1 草稿基于 LLM 做语义边界的假设；本文 2.i-1 改为 H2/H3 + paragraph 机械切分后应改 `light`。同步修订 runtime-params 的 todo 记入 §9。
- 失败不阻塞主流程，只在报告页记（细分见上"tier 与失败处理"）

### 2.j 主搜阈值维护（P1、P13，占位）

- query.md §9 TBD-1 指到这里：主搜"强相关分数"公式、`heat` 阈值动态性（随库体膨胀而调整）
- **M1 先不自动调**：阈值静态放在本文 §2.d；lint 只**监测分位变化**写进报告（"过去 30 天 heat 中位 12 → 本周 18，建议评估阈值"）

### 2.k Pending proposals 汇总（query v1.2 §4.d 统一提案管道 + ADR-008 Step 6 接收方落实）

**目标**：把三类 pending 提案统一聚合 + SLA 分级 + anonymous proposer 标红，每次跑生成一份"待人工"清单路由给 admin / content-steward（接收方角色定义见 `roles-visibility.md` §2）。

**频率**：`lint_freq_proposals_aggregate_hours`（参数见 `runtime-params.md §1.3`，默认 12h —— pending 堵塞成员工作，频率要高）

**三类提案源**：

| 类型 | 源文件 | 提案者 | 路由接收方 |
|------|-------|--------|----------|
| `type-proposal` | `schema/type-proposals.jsonl`（`status: pending`） | ingest 流自动产生 | admin |
| `relation-proposal` | `schema/relation-proposals.jsonl`（`status: pending`） | ingest 流自动产生 | admin |
| `user-proposal` | `raw/inbox/proposals/*.md`（frontmatter `status: pending`） | query 流（用户标"好答案"或纠错）/ ingest 流的用户旁路 | content-steward 优先，admin 兜底 |

**步骤**：

1. 扫三个源，按 `status: pending` 过滤
2. 对每条提案算 `age_days = today − proposed_at`
3. 按 `runtime-params.md §1.5` 三档分级：
   - `age_days ≥ proposal_sla_overdue_days`（默认 14） → `overdue`，报告页置顶标红
   - `age_days ≥ proposal_sla_escalate_days`（默认 7） → `escalate`，**升级告警给上一级**（content-steward 接收的提案超期升 admin；admin 接收的提案在报告页加 `@all-admins` 备注）
   - `age_days ≥ proposal_sla_warn_days`（默认 3） → `warn`，常规提醒
   - 否则 `fresh`，仅入"全部 pending"折叠区，不在告警区显示
4. **anonymous proposer 单独标红**：`proposer_id: anonymous` 的提案无论 SLA 档位都加红色标记，提示管理员人工确认身份（配套 query v1.2 §4.d ID 缺失兜底）
5. **高频同类置顶**：同 `proposed_type` / `rel_type` ≥ 3 次 pending，或同 `target_page` 的 user-proposal ≥ 3 次，置顶催办（不自动批准——P11 人工 gate 不可绕）
6. **输出**：报告页 §5 第 2 节"Pending Proposals SLA 看板"，按接收方分两个子表（admin / content-steward），各表内 `overdue / escalate / warn` 三栏分组
7. **失败处理**：源文件解析失败（jsonl 行损坏 / md frontmatter 缺失）单笔标 `parse-failed`，进 §4 人工 gate；不阻塞其他提案聚合

**与 §2.e / §2.f 的分工**：

- §2.e / §2.f 仍负责 jsonl 源的**高频同类提案识别**（schema 治理视角，关注是否补入正式 types/relations）
- §2.k 负责**全提案 SLA + 接收方路由**（运营视角，关注是否被处理）
- 报告页 §2.e/f 章节保持高频统计；§2.k 章节做 SLA 看板。两套视角互不重复，但 §2.k 引用 §2.e/f 的高频结论作交叉提示

**工程化路线**：100% 可脚本化（jsonl + frontmatter 解析 + 日期算术 + 模板渲染），不需 LLM。

### 2.l 锚点漂移检测（P5、P12；query v1.2 §9 TBD #4 承接）

**目标**：页面 H2/H3 标题改名后，历史 `[[path#anchor]]` 跨页引用会失效。本子检查扫全库引用，比对 `chunk-manifest.jsonl` 的合法 `(page_path, anchor)` 集合，捕获漂移并按置信度分流处理。

**频率**：`lint_freq_anchor_drift_hours`（参数见 `runtime-params.md §1.3`，默认 24h，每日跑——防引用失效累积）

**步骤**：

1. **扫描**：遍历 `wiki/` 全部 markdown，正则提取 `[[path#anchor]]` 形式的跨页引用（同页内引用 `[[#anchor]]` 同样处理，`path` 缺省为本页路径）
2. **比对**：对每个引用，查 `chunk-manifest.jsonl` 中目标页的 `(page_path, anchor)` 集合
   - **命中** → 合法，跳过
   - **page_path 不存在** → 走 §2.b 失效双链流程，本子检查不重复处理
   - **page_path 存在但 anchor 不在合法集合内** → 进入步骤 3 漂移修复
3. **漂移修复**（语义匹配，tier `light`，但若 light 模型置信度普遍低可临时升 `standard`）：
   - 输入：失效的 `old_anchor` + 目标页所有合法 anchor 列表（从 manifest 取）+ 原引用所在的上下文段
   - 输出：候选新 anchor + 置信度（0-1 浮点）。判定基于（a）原标题与候选标题的语义相似度（b）位置相似度（页内顺序接近）（c）上下文段对候选 chunk 内容的指向性
   - **置信度 ≥ `chunk_anchor_drift_confidence_threshold`**（参数见 `runtime-params.md §1.4`，默认 0.8）→ §3 白名单**自动改写**为新 anchor，原引用所在页 frontmatter 加 `anchor_repaired_at: {今日}`
   - **置信度 < 阈值** → §3 白名单**降级为页级引用** `[[path]]`（去掉 anchor 段）+ §4 人工 gate 报"漂移降级"，由 admin/content-steward 决定是否手工指定正确 anchor
4. **报告**：每笔漂移（无论自动改写或降级）写入报告页对应章节 —— 自动改写进 §5 第 5 节"锚点漂移自动改写"，降级进 §5 第 6 节"锚点漂移降级"（同时进 §4 路由表），记录 `引用源页 / old_anchor → new_anchor 或 [[path]] / 置信度 / 处理方式`

**与 query §7 P5 gate 的关系**：本子检查负责**存量修复**（已写入 wiki 的引用）；query §7 P5 负责**增量拦截**（模型新生成时 hallucinate 的锚点）。两者数据源同 `chunk-manifest.jsonl`，保证一致快照。

**工程化路线**（与 §2.i 同步）：步骤 1（扫描）和步骤 2（比对）是纯字符串集合操作，可由 `tools/` 脚本完全替代 LLM；步骤 3（漂移修复）的语义匹配仍需 LLM 或 embedding 相似度，是本子检查唯一的 LLM 必需点。

### 2.m 模型引用准确率（query v1.2 §7 P5 + §9 TBD #10 承接）

**目标**：query 阶段 P5 引用合法性 gate 拦截的"模型 hallucinate 锚点"事件按模型 id 汇总，监测各模型在本企业 wiki 上的引用准确率，为模型选型 / 升 tier / 替换提供数据。

**频率**：`lint_freq_citation_accuracy_hours`（参数见 `runtime-params.md §1.3`，默认 168h，每周；新接入模型临时缩到每日观察）

**数据源契约**（`query.md §6` v1.2.2 钉死，2026-04-20）：`wiki/log.md` 中 query 行须包含：
- `query_id: {id}`：格式 `{unix_ts_sec}-{proposer_id 前 6 位}-{问题正文 sha256 前 8 位}`，人工溯源用
- `model: {id}`：本次 query 使用的合成模型 id（与 `model-routing.md` 登记一致）；deterministic 脚本路径（如 `tools/ingest/run.mjs` 这类不调 LLM 的工具）写 `none`，本子检查按 model 分组时单独成 bucket（`accuracy` 字段 N/A，但调用次数与 attempts 仍参与 §5 第 7 节表格展示）
- `citations_attempted: {N}`：本次 query 答案中 inline 引用 `[[...]]` 的总出现次数（合法 + 非法，按语法串计数不去重）
- `citations_invalid: {M}`：其中被 §7 P5 citation-invalid gate 降级为页级的数量；非 gate 行也记 0（保证分母稳定）
- `change_type: query-gated` 行额外含 `gate_reason: P4-token-budget | P5-source-single | P5-citation-invalid | P11-review-required`，多 gate 用 `+` 分隔；本子检查只筛 `P5-citation-invalid`

**步骤**：

1. **扫描窗口**：默认取最近 30 天 `wiki/log.md`（窗口大小可参数化，见 §9 TBD），按模型 id 分组
2. **指标计算**（每模型）：
   - `total_attempts = sum(citations_attempted)`
   - `invalid_total = sum(citations_invalid)`（已包含 P5-citation-invalid 的逐条计数，见 query.md §6 字段说明）
   - `accuracy = 1 − invalid_total / total_attempts`（`total_attempts == 0` → 显示 `N/A`，不报错）
   - 交叉核对：`invalid_total` 应 ≈ `count(query-gated 行 where gate_reason 包含 P5-citation-invalid)` × 每行平均 hallucinate 数；差异 > 5% 标 `citation-field-drift` 进 §4 人工 gate（防字段写入遗漏）
3. **报告**：写入报告页 §5 第 7 节"模型引用准确率"，表格列 `模型 id / 调用次数 / 引用尝试数 / P5-citation-invalid 数 / 准确率 / 较上周趋势`
4. **告警**（M1 仅汇总不自动告警）：未来若设 `citation_accuracy_alarm_threshold` 参数，准确率低于阈值的模型在报告页置顶标红，建议路径：升 tier / 更换模型 / 补段落级 RAG 上下文。该参数与告警逻辑留 §9 TBD。

**工程化路线**：100% 可脚本化（regex 扫 log + 字典聚合 + 模板渲染），不需 LLM。

### 2.n tenant 元数据建议（P15 元数据自适应）

**目标**：观察 `tenant/<id>/raw/`、`tenant/<id>/wiki/`、`tenant/<id>/schema/entity-map.jsonl` 的实测语料分布，与 `tenant/<id>/tenant.md` 当前 4 字段（`business_domain` / `persona_prompt_zh` / `seed_keywords` / `search_placeholder`）做 gap 分析，给管理员喂"该改什么、为什么改、证据在哪"的修订建议。**AI 不直接改 tenant.md**（与 P11 一致），由管理员勾选 checkbox 后跑 `apply.mjs` 写回。

**频率**：`tenant_meta_suggest_freq_hours`（参数见 `runtime-params.md §1.6`，默认 168h / 周；高频接入新材料的租户可降到 24h）。带 `--force` 跳过节流。

**输入**：
- `tenant/<id>/raw/**/*.md` frontmatter（`title` / `kdocs_filename` / `tags`）+ 正文 H1/H2
- `tenant/<id>/wiki/**/*.md` frontmatter（`title` / `tags` / `type`）
- `tenant/<id>/schema/entity-map.jsonl` 实体名（`from` / `to`）

**步骤**：

1. **聚合**：扫输入源，统计高频词、tag 分布、type 分布（v0 用文件名/标题简单切词，足够 KDocs 场景；中文 jieba 留 v1）
2. **diff**：候选词与 tenant.md 当前值对比，识别三类
   - **补充**：候选词出现 ≥ `tenant_meta_suggest_min_evidence`（默认 3）次 + 当前 `seed_keywords` 不含 → 列入"建议补充"
   - **移除**：当前 `seed_keywords` 中、语料里 0 命中 → 列入"建议移除"
   - **替换**：`search_placeholder` / `business_domain` / `persona_prompt_zh` 三字段由 LLM 出建议，须引用 ≥ `tenant_meta_suggest_min_evidence` 篇 source 文件作为 evidence
3. **LLM 聚合**：调 `tenant_meta_suggest_llm_tier`（参数见 `runtime-params.md §1.6`，默认 light）做语义聚合；prompt 强约束"必须引用具体 source 文件名作 evidence，否则不出建议"（防幻觉，见 §9 TBD）
4. **报告渲染**：写到 `tenant/<id>/reports/tenant-meta-suggest/{YYYYMMDD}.md`
   - frontmatter：`type: tenant-meta-suggest` / `tenant_id` / `generated_at` / `generator_version` / `sources_scanned` / `status: pending` / `applied_at: null`
   - 正文按"轻量字段"（`seed_keywords` / `search_placeholder`，统计驱动可批量勾选）vs "重量字段"（`business_domain` / `persona_prompt_zh`，语义驱动建议人工通读）分块
   - 每条建议格式：`- [ ] {建议值/词}` + `Why: {理由}` + `Evidence: {≥3 篇 source 文件路径}`，重量字段额外标"⚠️ 建议管理员通读全文再决定"
5. **采纳**：管理员在编辑器里勾 `[x]` → 跑 `tools/tenant-meta-suggest/apply.mjs --report ...` 写回 tenant.md
   - 报告 frontmatter `status` 同步 `pending` → `partially_applied`（部分勾选）/ `applied`（全勾选）/ `rejected`（全留空跑 apply 时）
   - `applied_at` 写入 ISO 时间戳

**与其他子检查的关系**：
- §2.c（glossary 新词浮出）—— §2.c 关心"wiki 内部用词归一"，§2.n 关心"tenant 元数据是否对得上语料"。两者输入有重叠（高频词），但产出与受体不同
- §2.k（pending proposals SLA）—— 报告 `status: pending` 超 `tenant_meta_suggest_keep_history_days`（参数见 `runtime-params.md §1.6`，默认 90 天）未处理进 §4 人工 gate 兜底
- P3（type 软枚举提案流）—— P3 是 agent 撞墙时**被动**上报，§2.n 是系统**主动**观察喂建议，方向相反

**工程化路线**：步骤 1-2 纯统计可脚本化（无需 LLM）；步骤 3 必须 LLM（语义聚合）；步骤 4-5 模板渲染 + frontmatter 改写可脚本化。`tools/tenant-meta-suggest/lib/{aggregator,diff-engine,llm-suggest,report-io}.mjs` 已规划（ADR-021）。

---

## 3. 自动修复白名单（不问人类直接改）

| 动作 | 条件 | 触发的子检查 |
|------|------|-------------|
| `entity-map.jsonl` 补对称 append | §2.b 对称 rel_type 缺配对 | §2.b |
| `frontmatter.related` 清理被 `removed` 的链接 | §2.b jsonl 有 `event_type: removed` 但 live view 未跟进 | §2.b |
| 正文/tags 术语归一 + 置 `vocab_normalized: true` | §2.c 明确归一映射 | §2.c |
| 冷归档迁移（仅 event / notes / superseded entity） | §2.d 阈值命中 | §2.d |
| `dangling-related` 指向已冷归档页 → 改写为冷页路径 | §2.b 有效性 | §2.b |
| `types.md` 各 type `Current pages: N` 计数改写 | §2.e B 实测 N ≠ 登记 N（含冷归档页） | §2.e |
| `wiki/index.md` 重建（剔除冷页、加入新页） | 每次 lint 兜底 | 跨子检查 |

**白名单外的一切改动都要进 §4 人工 gate**。

---

## 4. 人工 gate（不自动改，进报告页"待人工"章节）

**接收方角色定义见 `schema/roles-visibility.md` §2**。`member` 角色**不接 gate 通知**（ADR-008 Step 1 双轴模型）；所有 gate 路由到 `admin` / `content-steward` 二者之一。

| Gate 项 | 触发子检查 | 接收方 | 备注 |
|--------|----------|-------|------|
| frontmatter 缺字段 / 值非法 | §2.a | content-steward 优先，admin 兜底 | 涉及 `visibility` / `depth` 等敏感字段时升 admin |
| `broken: review-reason-not-in-enum`（reasons 含非枚举值） | §2.a 枚举字段校验 | admin | 首跑 Kimi 写 `type-proposal` 触发；决定修正或走 ADR 扩枚举 |
| `broken: page-template-drift`（template 示例与 AGENTS.md §4 不一致） | §2.a | admin | 决定是否更新 template 示例；AGENTS.md §4 为权威 |
| raw 侧死链 | §2.h | content-steward | agent 不能自己重获取，需人工补 raw |
| 活跃 entity 类页双链断裂（真失踪） | §2.b 有效性 | content-steward | 区别于自动跳冷归档分支 |
| `broken: related-not-in-entity-map` | §2.b 一致性 | content-steward | ingest 遗漏 append jsonl 的兜底；人工补 entity-map 对应事件或从 related 移除 |
| 关系老化候选 | §2.b 必要性 | content-steward | 不自动删，由人决定续签或断开 |
| 页 markdown 解析失败 `broken: chunk-failed` | §2.i | admin | 影响向量库构建，需排查页结构 / 编码 |
| 锚点漂移降级（置信度 < 阈值） | §2.l | content-steward 优先，admin 兜底 | 决定是否手工指定正确 anchor |
| 同页重名标题 | §2.i 锚点命名 #3 | content-steward | 建议作者改写以免污染引用 |
| visibility 降级候选 | §2.b 访问模式 | **admin only** | 权限边界变更不可委托 content-steward |
| type / relation 高频提案 | §2.e / §2.f | admin | schema 治理决策 |
| `type-not-registered`（wiki 出现未登记 type） | §2.e B 职责 | admin | ingest 遗漏提案流的兜底；实际不应发生 |
| Pending proposals SLA 看板 | §2.k | 按 §2.k 表分流（admin / content-steward） | 见 §2.k 步骤 6 |
| anonymous proposer 标红 | §2.k 步骤 4 | admin | 身份认证缺失需管理员核实 |
| `review_required_reasons` 非空长期未审 | 跨子检查兜底 | content-steward 优先，admin 升级 | 阈值待参数化（见 §9 TBD） |
| 提案 / 报告 解析失败 `parse-failed` | §2.k 步骤 7 | admin | jsonl / md 文件结构损坏 |
| `tenant-meta-suggest-overdue`（报告 status:pending 超 keep_history_days） | §2.n | admin | tenant 元数据建议堆积；管理员决策处理或归档 |

**升级路径**（SLA 配合）：content-steward 接收的 gate 若超 `proposal_sla_escalate_days`（默认 7 天）仍未处理 → 自动升 admin（见 §2.k 步骤 3）；超 `proposal_sla_overdue_days`（默认 14 天） → 报告页置顶标红。

**通知形态**（M1 仅报告页内呈现）：M2+ 前端上线后接 IM 推送（见 PRD TBD-2/4 配套）；当前 admin / content-steward 通过浏览最新 lint 报告页获取 gate 列表。

---

## 5. lint 报告页格式

路径：`wiki/notes/YYYY-MM-DD-lint-report.md`

frontmatter（精简版，不走标准 page-template）：

```yaml
---
title: Lint 报告 YYYY-MM-DD
category: event
type: lint-report            # 如未登记，按 ingest.md §5 提案流补（首跑触发一次即可）
depth: 1
heat: 0
last_accessed: YYYY-MM-DD
visibility: team
review_required_reasons: []
source_raw: []                # lint 产物，无 raw 源
vocab_normalized: true
last_model_tier: standard
---
```

正文章节（固定顺序，从最紧急到最观察性 —— admin/steward 打开报告页就能先看到 overdue gate）：

1. **Summary** — 模式 / 耗时 / 模型 tier / 扫描页数 / 自动修复数 / 人工 gate 数（按接收方分） / deployment-config 健康标志
2. **Pending Proposals SLA 看板**（§2.k） — 按接收方两子表（admin / content-steward），各表内 `overdue / escalate / warn` 三栏；anonymous proposer 红色置顶
3. **待人工 路由表**（§4） — 按接收方分 admin / content-steward 两区，每区列 `path | gate 类型 | 建议处理`
4. **自动修复批次**（§3 白名单） — 每笔 `path | 动作 | 依据子检查`
5. **锚点漂移自动改写**（§2.l 高置信度分支） — `引用源页 | old_anchor → new_anchor | 置信度`
6. **锚点漂移降级**（§2.l 低置信度分支，已并入 §4 路由表第 3 节，本节列明细） — `引用源页 | old_anchor → [[path]] | 置信度`
7. **模型引用准确率**（§2.m） — 按模型 id 表，含较上周趋势
8. **Type 提案高频统计**（§2.e） — schema 治理视角，区别于 §2.k 的 SLA 视角
9. **Relation 提案高频统计**（§2.f） — 同上
10. **冷热迁移**（§2.d） — `page | heat | last_accessed | depth | → cold/`
11. **术语新词**（§2.c） — glossary 未覆盖的候选
12. **关系老化候选**（§2.b 必要性） — `entity-map.jsonl` 长期无 `updated` 的双链
13. **向量库 / chunk manifest 状态**（§2.i） — 本次新增 / 变更 / 失败 chunk 数；token 估算器兜底次数；embedding 后端状态
14. **deployment-config 健康**（§2.g） — slot 文件状态
15. **主搜阈值监测**（§2.j） — 分位变化提示

---

## 6. log.md 追加格式

```
YYYY-MM-DD hh:mm | lint | mode:{scheduled|post-ingest|manual} | tier:{light|standard|heavy} | model:{最高级 model id} | pages:{N} fixed:{A} gated:{B} proposals:{type=P1, rel=P2} | report:{报告页 wiki path}
```

- `fixed` = 自动修复笔数；`gated` = 进人工队列笔数
- `proposals` 里分别记 type / relation 的新增汇总条数（非累计 pending 总量）
- `report` 指向 §5 报告页

---

## 7. Gate 与失败处理

| 触发条件 | 动作 |
|---------|------|
| §2.g deployment-config 必填 slot 缺失 | lint 照跑，但报告页红头告警；ingest/query 下次启动会被阻塞 |
| 本次 lint 自身崩溃（脚本异常） | `wiki/log.md` 记 `change_type: lint-failed` + 异常摘要；上次报告页保留 |
| 自动修复笔数异常（> 全库 10%） | 暂停后续自动修复动作，剩余全部转人工 gate；报告页红头告警 |
| 同一 type / relation 提案连续 3 次 lint 仍 pending | 报告页置顶催办；不升级为自动批准 |

**幂等性**：同一天内重跑 lint 应产生同名报告页（覆盖最新），自动修复不重复触发已修部分（以 frontmatter 状态为准，不靠内存去重）。

---

## 8. 原则追溯矩阵

| 子检查 | 对应原则 |
|-------|---------|
| §2.a frontmatter 齐全 | P3、P10、P14b |
| §2.b 双链三性 | P12（含 ADR-007 事件流） |
| §2.c glossary 归一 | P8 |
| §2.d 冷热迁移 | P1、P13 |
| §2.e type 提案 | P3、P11 |
| §2.f relation 提案 | P12、P11 |
| §2.g deployment-config | ADR-006 |
| §2.h 死链 | P5、P7 |
| §2.i 向量库 / chunk manifest | P13、P14b |
| §2.j 主搜阈值 | P1、P13 |
| §2.k Pending proposals 汇总 | P11、ADR-008（角色权限） |
| §2.l 锚点漂移检测 | P5、P12 |
| §2.m 模型引用准确率 | P5、P14b |
| §2.n tenant 元数据建议 | P15、P11、ADR-021 |

---

## 9. TBD（M1 起草时已知 gap，留给首跑后迭代）

> 已闭环项（M1 必修 #1-#5 全部 + 可选 #9）归档至 `docs/archive/tbd-and-gaps-closed/schema-workflow-lint-md-section-9-closed-items.md`（2026-04-23，波 1）。以下仅列仍开放项。

**可选（先记录，后续迭代）**

6. **post-ingest 轻量 lint 触发方式** —— §1 声明了，但 ingest.md 当前未显式 hook 到 lint；可在 `schema/workflows/ingest.md` §4 落地后加一步。
7. **自动修复的回滚机制** —— §3 白名单内的改动若事后发现错误，无单笔回滚能力；只能靠 git。目前可接受，量大后要设计"lint undo"。
8. **visibility 降级候选的"访问模式"定义** —— §4 提到"原 confidential 访问模式显示可放宽"，但"访问模式"数据源未定（需 query log 累积）。M2+ 前端与日志成熟后再做。
10. **lint 自身成本监控** —— 大库时全扫成本高，是否按 `last_accessed` 做增量？**Fix**：库超过 ~200 页前必须加。
11. **`review_required_reasons` 非空长期未审阈值** —— §4 当前字面 30 天。**Fix**：参数化到 `runtime-params.md`（建议 `review_overdue_days`）。
12. **`citation_accuracy_alarm_threshold`** —— §2.m 自动告警的准确率门槛参数缺失，M1 仅汇总；新接入模型基线建立后由 admin 拍板。
13. **§2.m log 扫描窗口参数化** —— "默认最近 30 天"应从 `runtime-params.md` 取（建议 `citation_accuracy_window_days`），与 §2.m 其他参数同槽。
14. **工程化路线 ADR** — **ADR-009 立档完成，M1 不实施**（2026-04-20 回调）：规划本身完整保留（Python / 三波滚动 / 脚本为主+LLM兜底 / `tools/lint/` 目录布局 / 测试机制），但 M1 内 lint 继续由 LLM 直接跑完全程。**触发条件**：某子检查在实际运行中暴露**确定性问题**（两次跑产出不可对齐的规范矛盾、切分边界漂移、anchor 命名漂移）→ 按 ADR-009 对应波次起对应脚本。详见 `ARCHITECTURE.md` ADR-009 "M1 范围" + "回调理由" 两段。

---

## Changelog

- **2026-04-27 v1.1.15**（lint dry-run 3 finding 闭环：spec 三处明文化）：(a) §2.h 死链补"路径基准 = `tenant/<id>/`"段，避免 lint 按 cwd=repo root 直读 `source_raw` 误报死链（与 `AGENTS.md §4` source_raw 字段说明 + `ingest.md §2` 同步） (b) §2.m 数据源契约段补 `model:none` 处理（deterministic 脚本路径如 `tools/ingest/run.mjs` 不调 LLM，分组聚合时单独 bucket、accuracy N/A） (c) §2.e B 计数遍历范围明文 "全库聚合 = 所有 `tenant/<id>/wiki/`"（types.md v0.4 同步）。`tools/ingest/run.mjs` 同步把 `model:script:tools-ingest-run-v0` 改为 `model:none`；example-company `wiki/log.md:19` 历史行同步修齐。

- **2026-04-26 v1.1.14**（P15 元数据自适应落地 / ADR-021）：新增 §2.n tenant 元数据建议子检查 —— 输入 raw + wiki + entity-map，diff 出 tenant.md 4 字段（`business_domain` / `persona_prompt_zh` / `seed_keywords` / `search_placeholder`）的"补充 / 移除 / 替换"建议，输出 `tenant/<id>/reports/tenant-meta-suggest/{YYYYMMDD}.md`；轻量字段统计驱动可批量勾选，重量字段 LLM 出建议且强证据约束（≥ `tenant_meta_suggest_min_evidence`）。AI 不直改 tenant.md，由管理员 `[x]` checkbox + `apply.mjs` 写回。`status` 字段记 `pending / partially_applied / applied / rejected`。涟漪：§4 gate 新增 `tenant-meta-suggest-overdue` 一行 / §8 原则追溯加 `§2.n → P15、P11、ADR-021` 一行；参数槽 §1.6 见 `runtime-params.md`。

- **2026-04-25 v1.1.13**（ADR-014 搜索方案 POC 对齐）：§2.i 输出契约中向量侧写入从 "TBD-6 后端决定" 改为 "ADR-014 v2 / ADR-010 后续选型决定"；M2 POC 暂不建 embedding 后端，缺失时仅标 `embedding_pending`。

- **2026-04-20 v1.1.12**（Kimi 首跑 query 实跑涟漪 a）：
  - **P0 锚点规范 SSOT 钉死**：§2.i "锚点命名"段**自命为 Single Source of Truth** —— 规则 1 明确"逐字保留中文、空格、标点、数字编号前缀原样"；新增 `## 2. 核心发现 → #2. 核心发现` 示例以覆盖 market-digest 模板的编号 H2；新增规则 #6 编号 H2 作者建议（改序会触发全页 anchor 漂移，建议用无编号 H2 如 product template）。query.md §4.a 同步改为引用本段，不再重述。
  - **P2 review_required_reasons 封闭枚举校验**：§2.a 新增"枚举字段校验"段 —— `reasons: [...]` 每项必须来自 `ingest.md §7` 登记表 8 值；非枚举值标 `broken: review-reason-not-in-enum` 进 §4 admin gate。ingest.md §7 Reason 枚举登记表段同步加"封闭枚举 + 严禁自造 + 首跑 Kimi 反例（写 `"type-proposal"`）"。§4 人工 gate 表对应新增一行。
- **2026-04-20 v1.1.11**（ADR-009 M1 范围回调涟漪）：§9 TBD #14 从 ✅ 结案改回"立档完成、M1 不实施"；明确触发条件 = 某子检查在实际运行中暴露确定性问题（两次跑产出不可对齐的规范矛盾、切分边界 / anchor 命名漂移）。ADR-009 规划本身完整保留在 ARCHITECTURE.md 供 M2+ 复用；M1 内 lint 继续 LLM 跑。
- **2026-04-20 v1.1.10**（ADR-009 立档涟漪）：§9 TBD #14 "工程化路线 ADR" 结案 —— ADR-009 已立（ARCHITECTURE.md）：Python / 三波滚动 / 脚本为主+LLM兜底 / `tools/lint/` 目录落地。M1 先实现 P0 三件（§2.a / §2.g / §2.h），每波收尾后本文对应子检查段首加"**实现入口**"指针。
- **2026-04-20 v1.1.9**（lint dry-run P2 #8 + #11 结案，两条一起）：
  - **P2 #8**：§2.i 分块策略 #1 补"H2 导语段处理"子条款 —— H2 下存在子 H3 且 H2 标题后有段落正文时，导语段**并入第一个 H3 chunk**（拼接顺序 = H2 标题 + 导语 + 第一个 H3 标题 + H3 正文）；anchor / title 取第一个 H3（导语搭车不独立命名）。
  - **P2 #11**：§2.a 明确 **`AGENTS.md §4` 为 frontmatter 字段 single source of truth**，`page-templates/` 仅作示例骨架；新增 `broken: page-template-drift` 检测（template 示例与 §4 不一致进 §4 人工 gate，接收方 admin，lint 不自动改 template）。3 份 template（product/competitor/market-digest）头部各加"权威关系"声明行。§4 gate 表同步新增一行。
- **2026-04-20 v1.1.8**（lint dry-run P3 #12 结案）：§2.e 扩展为"type 提案汇总 + 实例数维护"双职责 —— 新增职责 B：扫全库 frontmatter 按 `type` 计数，与 `types.md` 各条目 `Current pages: N` 比对不一致则自动改写（pull 模型，不推给 ingest 避免跨文件副作用）；计数口径明确（含冷归档、排除 type_proposal 与 raw/inbox）。§3 白名单加一行；§4 gate 新增 `type-not-registered` 兜底。
> 更早条目（v1 → v1.1.7）归档至 [`../../docs/archive/changelogs-rolled-off/schema-workflow-lint-md-changelog-v1-to-v1.1.7.md`](../../docs/archive/changelogs-rolled-off/schema-workflow-lint-md-changelog-v1-to-v1.1.7.md)（2026-04-23，波 2）。

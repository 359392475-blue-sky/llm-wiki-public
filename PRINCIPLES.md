# LLM Wiki — 设计原则（图书管理学底座）

> 来源：维护者 2026-04-18 原始思考
> 地位：**系统宪法**。所有目录结构、frontmatter 字段、schema 条款、agent workflow 都必须可追溯到这些原则。违反原则的设计要在 ADR 里显式申明例外。
> 根本假设：**wiki 的本质是图书管理问题，不是 RAG 问题。**

---

## P1 — 死链分析（热度与冷归档）

**原则**：用过的知识越用越热；不用的知识深度归档，只留 RAG 激活路径。

**系统含义**：
- 每页 frontmatter 必有 `heat`（计数）、`last_accessed`（日期）
- 低热度页迁移到 `wiki/cold/`，主搜不扫，仅深搜可达（联动 P13）
- 被激活的冷页回到热池

## P2 — 知识的深度

**原则**：浅知识高优召回，深知识滞后加载。

**系统含义**：
- 每页 frontmatter 必有 `depth: 1|2|3|4|5`（1=索引/摘要层，5=原理细节）
- 召回管线按 depth 升序：先拿浅的进 context，深的按需追加

## P3 — 可扩展性

**原则**：新知识必须有归档空间，目录不能焊死；**type 系统同样不焊死**，随实际数据演化。

**系统含义**：
- `raw/inbox/` 未分类入口，所有新料先落这里
- `wiki/` 各实体类目录允许"未归类"子目录
- `category` 是硬 enum（`entity | event`），不可动态新增
- `type` 是软 enum，住在 `schema/types.md` 注册表；agent 遇到不匹配的情况必须走**提案流**（`schema/type-proposals.jsonl` + 页面 frontmatter `type_proposal: true`），由 lint 批次暴露、人工批/驳
- 新增 type 或合并 type 不破坏已有结构

## P4 — 4000 token 软上限

**原则**：一次路由 context 压在 ~4000 token 内，90% 准确率的舒适区；超出必须卸载（子 agent / compact / rewind / 重启会话）。

**系统含义**：
- 单页建议 < 800 token，便于多页共召回
- 超长内容拆"主页 + 子页"，主页给摘要与索引
- agent 调度内建 token 监控与卸载策略
- **落点**：`tools/lib/token-gate.mjs`（estimateTokens / getModelContext / selectWithinBudget / truncateToBudget / checkPromptBudget）+ `schema/runtime-params.md §1.7`
- **集成点**（v0）：`tools/ingest/deepseek-run.mjs::callDeepseek` Stage 2 prompt 构造前 + `tools/tenant-meta-suggest/lib/llm-suggest.mjs` prompt 构造前；query LLM caller 待 M2.6 意图门激活后接
- **超限策略**：fail-fast 抛 `BudgetExceededError`（exit code 3）给 caller，由 caller 决定 compact / 拆子 agent / rewind；v0 不做自动截断

## P5 — 知识可视（召回透明）

**原则**：模型幻觉不可完全避免，准确率再高也会出错。召回路径必须透明，给用户干预空间。

**系统含义**：
- Agent 回答必须显式列引用页 path + raw 溯源
- 前端要有"本次召回了哪些页 / 为什么"面板
- 用户可踢掉误召回的页，影响本轮生成

## P6 — 路径自然语言友好

**原则**：路径像收货地址，让"快递员"寻址可得。禁过度缩写。

**系统含义**：
- 目录/文件名用完整中文或清晰英文
- 禁 `p1/c2/sku3` 这类无语义编码
- 示例：`products/{品牌}-{SKU}.md` ✅，不是 `products/sku-code.md`

## P7 — 文件名 ≠ wiki 路径名

**原则**：raw 里的原始文件名往往不规范，AI 要读摘要后在 wiki 里重命名。

**系统含义**：
- raw/ 保留原始文件名（溯源）
- wiki/ 的文件名由 LLM 按"主题-日期-关键词"生成
- ingest workflow 内建"读 → 摘要 → 改名"步骤

## P8 — 用词规范（企业行话词表）

**原则**：同一企业里一个意思往往有多种说法，必须归一。

**系统含义**：
- `schema/glossary.md` 维护词表（正式名 ↔ 俗称/缩写）
- lint 扫 wiki 里同义词使用一致性
- 示例：KA / 关键客户 / Key Account → 统一"KA（关键客户）"

## P9 — 增量知识流转（AI 主动）

**原则**：必须打通 IM 收集企业增量知识；AI 主动收集，不被动等人塞。

**系统含义**：
- IM 适配层：示例办公套件 协作 / 飞书 / 企业微信 / OpenClaw 复用
- agent 定时主动扫描：新文件、群聊 @、评论、日历等
- 命中关注主题的内容自动入 `raw/inbox/`

## P10 — 入库信息分层（权限双轴）

**原则**：多层信息权限结构，与**企业已有身份系统**（SSO / LDAP / OAuth / 企业 IM 等）的每个人 ID 绑定。权限分两个维度：
- **可见级别**（维度 A）：这页"谁能看到"
- **管理权限**（维度 B）：这个角色"能不能入库 / 改配置 / 分配他人权限"

**系统含义**：
- 维度 A：每页 frontmatter 有 `visibility: public | team | confidential | restricted`
- 维度 B：三级角色 **管理员 / 内容管家 / 成员**（见 ADR-008）；角色能力表在 `schema/roles-visibility.md`（双轴同表维护）
- **身份认证外置**：wiki 不实现身份验证层，只消费企业身份系统提供的"已认证 ID"，做 `ID → 角色 → 权限集` 映射（ADR-008）
- 云端部署后，按登录人角色同时做两件事：过滤可见集（A）+ 判定能否入库/改配置（B）
- ID 缺失 → 降级为成员权限；**内容安全由管理员设置的"知识使用范围"作为硬兜底**

## P11 — 高权重信息人工干预

**原则**：高级别信息（组织架构、战略方针）必须人工审核，不能 AI 自写自改。**审核主体明确为"管理员 / 内容管家"**（ADR-008 三级角色中的前两级）；成员无直接入库权限。

**系统含义**：
- frontmatter 有 `review_required_reasons` 非空列表（reason 枚举见 `schema/workflows/ingest.md §7`）
- ingest / lint 遇此类页走**管理员 / 内容管家 gate**（pending 状态，等待审核）
- 成员产生的"好答案回填 / 旧知识纠错"统一走 `raw/inbox/proposals/` 提案管道，由管理员 / 内容管家审批决定是否入库（ADR-008）
- 通过敏感主题词表自动判定是否触发

## P12 — 树 + 网

**原则**：
- 文档存储只能是树（目录单亲）
- 知识关系是网（双链）
- 双链必须参与巡检更新（关系会过期）
- 随文档入库还要建一份带时间戳的实体关系地图（备用，供回溯）

**系统含义**：
- 目录结构保持单亲，不一页挂多处
- frontmatter 有 `related: [[实体A]] [[实体B]]` 双链
- lint 巡检双链有效性、对称性、必要性
- `schema/entity-map.jsonl` append-only，每次 ingest 追加带时间戳的实体关系事件

## P13 — 主搜 + 深搜

**原则**：RAG、深搜是备用形态；冷门知识走深搜，配合 depth 字段。

**系统含义**：
- 主搜：扫 `wiki/` 热+浅（heat ≥ 阈值 && depth ≤ 2），走 index.md
- 深搜：主搜召回不足或用户显式触发时，扫 `wiki/cold/` + `raw/` 向量库
- 检索路由内建两档判定

## P14 — 成本优化

**原则 a（重资源可选）**：图、视频、PDF 附件、大型设计图纸等**处理贵、体验又必不可少**。图的归档与使用是**可选的高级功能**，不默认开启。

**原则 b（模型分层）**：系统结构稳定后，**低价值任务**（总结、摘要、改名、简单分类）交给 **light tier**（弱而便宜的模型）；**重度依赖模型智力的任务**（实体关系绘制、跨页冲突判定、战略级推理、敏感主题判定）才用 **heavy tier**（强而贵的模型）；两者之间的常规 ingest/query/lint 用 **standard tier**。错或不合理代价高的环节，不省。

**语义为准、品牌不写死**：本文只定义 tier 语义（light / standard / heavy），**不固化任何模型品牌或版本号**。tier → 当前实际模型 的映射维护在 `schema/model-routing.md`，该文件随模型市场与合规要求（如企业部署时切换到国产合规模型）自由替换。

**系统含义**：
- `raw/assets/` 默认只存储不做视觉分析；开启视觉处理后再按 opt-in 生成图字幕、OCR、描述摘要
- `schema/model-routing.md` 显式登记每个 workflow 步骤使用的 tier（light / standard / heavy），以及该 tier 当前的实际模型、endpoint、成本等元信息
- 模型路由要可审计：
    - **页面 frontmatter** 只记 `last_model_tier`（宪法级稳定字段，品牌换代也不过期）
    - **wiki/log.md** 每条记 `tier:` 与 `model:`（实际模型标识，用于短期诊断）
- 成本控制与 P4（4000 token 上限）是一对：token 省 + tier 分级省，双轮驱动
- **P14a 落点**（v0，ADR-024）：`tools/lib/asset-pipeline.mjs`（downloadAndHash / uploadAsset / extractContextWindow / ocrViaVisionLLM / appendAssetIndex / processAssets）+ `tools/lib/kdocs-uploader.mjs`（mock + real placeholder）+ `schema/runtime-params.md §1.8` + `schema/assets.md §5/§6/§7`
- **P14a 集成点**（v0）：`tools/ingest/run.mjs` 与 `tools/ingest/deepseek-run.mjs` 的 Stage A（Stage 2 草稿生成后、§3 写 wiki 前）；触发 4 条 opt-in gate（`schema/assets.md §4`）；vision LLM OCR 同样走 P4 token-gate（`tools/lib/token-gate.mjs::checkPromptBudget`）
- **P14a 失败策略**：fail-soft —— 单图失败不阻断 ingest，`status` 字段标记 `ocr-failed` / `upload-failed` / `oversize`；严重失败（云接口全 5xx 或 model-routing 缺 vision tier）才走 gate-1 整段跳过

> 📌 **TBD-9 v0 已落地（2026-04-27，ADR-024）**：图片处理 v0 走 KDocs 团队空间上传（mock placeholder，真接口待维护者问技术）+ vision LLM OCR + 图前后各 150 字邻近文本 + `tenant/<id>/wiki/assets/index.jsonl` 索引 + 搜索 D-asset 路召回。PDF / 视频 / caption / 图表理解留 v0.1+。

## P15 — 元数据自适应（种子→实测纠偏）

**原则**：tenant 元数据（`business_domain` / `persona_prompt_zh` / `seed_keywords` / `search_placeholder`）以"种子值"形式部署，不是终态。系统应随入库材料持续观察"种子默认 vs 实测内容"之间的 gap，主动给管理员喂修订建议，由管理员拍板入库。**AI 永远不直接改写 `tenant.md`**（与 P11 一致：高权重信息人工干预）。

**与 P3 / P11 的关系**：
- P3 是"未识别 type 入提案池"的**被动**提案流（agent 撞墙时上报）
- P15 是"AI 主动观察实测语料 → 喂建议给管理员"的**主动**提案流，方向相反
- P11 钉死人工 gate；P15 不绕过，只是降低人工的"思考量"，把"该改什么、为什么改、证据在哪"提前算好

**系统含义**：
- 落点：`schema/workflows/lint.md §2.n`（tenant 元数据建议子检查）
- 工具：`tools/tenant-meta-suggest/{run,apply}.mjs`
- 产出：`tenant/<id>/reports/tenant-meta-suggest/{YYYYMMDD}.md`（独立报告 md，不污染 raw/inbox/proposals/）
- 频率：`runtime-params.md §1.6 tenant_meta_suggest_freq_hours`（默认 168h / 周）
- 审批：报告内 `[x]` checkbox + `apply.mjs` 写回 tenant.md；报告 frontmatter `status` 字段记录采纳进度（`pending / partially_applied / applied / rejected`）
- 证据强约束：每条建议必须引用 ≥ `tenant_meta_suggest_min_evidence` 篇（默认 3）实际语料文件，缺证据不出建议（防 LLM 幻觉）

---

## 对 frontmatter 的强制字段

每个 wiki 页面必含：

```yaml
---
title: 人话标题                       # P6
category: entity | event             # 硬 enum（P3），不可动态新增
type: {查 schema/types.md 注册表}     # 软 enum（P3），随数据演化
type_proposal: false                 # true = 本次是新 type 提案，lint 批次人工审
tags: [..., ...]                     # 开放词表（P8）
depth: 1-5                           # P2
heat: 0                              # P1，LLM 自动累加
last_accessed: YYYY-MM-DD            # P1
visibility: public|team|confidential # P10
review_required_reasons: []          # P11，非空 = 需审；枚举见 schema/workflows/ingest.md §7
related: [[实体A]] [[实体B]]          # P12
source_raw:                          # P5, P7
  - raw/reports/2026-03-尼尔森Q1啤酒零售数据.pdf
vocab_normalized: true               # P8，lint 打标
last_model_tier: light | standard | heavy   # P14b，只记 tier，不记品牌版本
---
```

> **为什么不写模型品牌/版本**：系统未来可能部署在仅允许国产合规模型的环境；模型本身的品牌和版本也演化极快。frontmatter 是宪法级长期字段，只携带 tier 语义；具体某次改动用了哪款模型，记在 `wiki/log.md` 的短期审计日志里。

Asset-heavy 页面（含图/PDF 视觉处理结果）在 `schema/model-routing.md` 定义额外字段，不强制普通页面。

---

## Changelog

- **2026-04-20**（lint dry-run P1 #5 涟漪）：frontmatter 字段 `review_required: bool` → `review_required_reasons: list`（非空 = 需审，多因可分列）；P11 系统含义段同步。reason 枚举在 `schema/workflows/ingest.md §7`。
- **2026-04-19**：P10 从单轴升级为**双轴**（可见级别 + 管理权限），引入三级角色与企业身份外置；P11 明确审核主体为"管理员 / 内容管家"。依据 ADR-008。frontmatter 字段不变。
- **2026-04-18**：P1-P14 立档，源自维护者原始思考。P14 补入成本优化（重资源 opt-in、模型分层）。frontmatter 强制字段同步。

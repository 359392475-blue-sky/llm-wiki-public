# Runtime Params — 运行时数值参数

> **领域**：deployment-config #9（见 `schema/deployment-config.md` §1）
> **地位**：集中存放 workflow 里"**种子数值**"类参数（heat 衰减窗、阈值、时间窗等），与 tier 路由 / 权限 / 词表等"语义类"配置分离。
> **读者**：运行时 workflow（ingest / query / lint）按需消费。
> **必填**：⭕ 有种子可用；企业落地按行业调优。
> **原则追溯**：P1（heat）、P14b（tier 路由）、ADR-008（企业冷启动配置边界）。

---

## 1. 参数清单（M1 种子）

### 1.1 query / heat 相关

| # | 参数 | 种子值 | 单位 | 消费点 | 调优方向 |
|---|------|-------|------|-------|---------|
| 1 | `heat_dedup_window_days` | `7` | 天 | `query.md §4.c` | 金融/风控（时效性强）→ 2-3 天；研发/长周期主题 → 30 天 |
| 2 | `main_search_recent_window_days` | `180` | 天 | `query.md §2` 近度排序分 | 快消/零售行业可缩到 60-90 天 |
| 2a | `main_search_depth_ceiling` | `2` | depth 等级 | `query.md §2` 主搜过滤 | 库浅（多 depth=1/2）保持 2；深页占比高的库可放宽到 3 |
| 2b | `main_search_min_results` | `3` | 条 | `query.md §2 → §3` 主搜不足 fallback | 库小可降到 1（避免常态 fallback）；库大保持 3 |

### 1.2 lint 冷热迁移 / 关系老化

| # | 参数 | 种子值 | 单位 | 消费点 | 调优方向 |
|---|------|-------|------|-------|---------|
| 3 | `cold_migration_heat_threshold` | `0` | 次 | `lint.md §2.d` | 大库可设 `≤ 1`（清理仅被一次访问的冷页） |
| 4 | `cold_migration_inactive_days` | `90` | 天 | `lint.md §2.d` | 信息密度高/变化快的行业可缩到 30 天 |
| 5 | `relation_staleness_months` | `6` | 月 | `lint.md §2.b 必要性` | 关系稳定的行业（如制造业工艺）可放宽到 12 月 |

### 1.3 lint 执行频率（按子检查参数化，M1 全局频率；M2+ 扩展按 `usage_scope` 分部门）

| # | 参数 | 种子值 | 单位 | 消费点 | 调优方向 |
|---|------|-------|------|-------|---------|
| 6 | `lint_freq_frontmatter_hours` | `24` | 小时 | `lint.md §2.a` | 保持每日 |
| 7 | `lint_freq_dual_link_hours` | `24` | 小时 | `lint.md §2.b` | 库规模大可拉长到 72h |
| 8 | `lint_freq_glossary_hours` | `168` | 小时（每周） | `lint.md §2.c` | 术语快速变化行业（互联网/金融）可缩到 72h |
| 9 | `lint_freq_cold_migration_hours` | `168` | 小时（每周） | `lint.md §2.d` | 快消可缩到 72h；制造业可放宽到每月 720h |
| 10 | `lint_freq_proposals_aggregate_hours` | `12` | 小时 | `lint.md §2.e/f/k` | **频率要高**（pending 堵塞成员工作）；活跃企业可缩到 6h |
| 11 | `lint_freq_deployment_config_hours` | `24` | 小时 | `lint.md §2.g` | 保持每日；部署变更期可临时缩到 1h |
| 12 | `lint_freq_dead_link_hours` | `168` | 小时（每周） | `lint.md §2.h` | 数据源稳定的企业可放宽到 720h |
| 13 | `lint_freq_vector_index_hours` | `168` | 小时（每周） | `lint.md §2.i` | heavy tier，成本高；小库可缩到 72h |
| 14 | `lint_freq_anchor_drift_hours` | `24` | 小时 | `lint.md §2.l` | 保持每日（防引用失效累积） |
| 15 | `lint_freq_citation_accuracy_hours` | `168` | 小时（每周） | `lint.md §2.m` | 新接入模型时临时缩到每日观察 |

**原则**：种子值面向**中等信息更新节律**的企业（如消费品、常规产研）。信息高频变化（如新闻、金融、电商运营）的部门应把 §2.a/b/c/d/h 缩短；信息低频（制造工艺、医疗协议、法务模板）可放宽。

**M2+ 扩展预留**：每个 `lint_freq_*_hours` 参数支持按 `usage_scope` 映射子值（如 `lint_freq_dual_link_hours.channels: 24`, `lint_freq_dual_link_hours.products: 168`），M1 仅消费顶层值。

### 1.4 段落级分块（query.md v1.2 埋点，段落召回的基础设施）

| # | 参数 | 种子值 | 单位 | 消费点 | 调优方向 |
|---|------|-------|------|-------|---------|
| 16 | `chunk_primary_boundary` | `h3-then-h2` | 枚举 | `lint.md §2.i` | 值域：`h3-then-h2`（默认）/ `h2-only` / `fixed-token`；文档结构扁平的企业可选 `h2-only` |
| 17 | `chunk_max_tokens` | `600` | token | `lint.md §2.i` | 超长时二次切（按 markdown paragraph）；tier 限制严的可缩到 400 |
| 18 | `chunk_sliding_window_paragraphs` | `1` | 段落 | `lint.md §2.i` | chunk 前后各带 N 段作上下文，仅用于向量召回匹配；可设 `0` 完全关闭 |
| 19 | `chunk_anchor_drift_confidence_threshold` | `0.8` | 浮点（0-1） | `lint.md §2.l` | 漂移修复置信度门槛；低于此值降级为页级引用 + 人工 gate；高置信行业可提到 0.9 |

### 1.5 提案 SLA（分级告警）

| # | 参数 | 种子值 | 单位 | 消费点 | 调优方向 |
|---|------|-------|------|-------|---------|
| 20 | `proposal_sla_warn_days` | `3` | 天 | `lint.md §2.e/f/k` | 快节奏部门（如运营）可缩到 1 天 |
| 21 | `proposal_sla_escalate_days` | `7` | 天 | `lint.md §2.e/f/k` | 升级告警给**上一级管理员**（即使是 content-steward 提案，也升 admin） |
| 22 | `proposal_sla_overdue_days` | `14` | 天 | `lint.md §2.e/f/k` | 超期强制标红 + 报告页置顶；可配合 IM 推送（M3+） |

### 1.6 tenant 元数据建议（P15 元数据自适应）

| # | 参数 | 种子值 | 单位 | 消费点 | 调优方向 |
|---|------|-------|------|-------|---------|
| 23 | `tenant_meta_suggest_freq_hours` | `168` | 小时（每周） | `lint.md §2.n` | 高频接入新材料的租户可降到 24h；稳定语料可放宽到 720h（每月） |
| 24 | `tenant_meta_suggest_min_evidence` | `3` | 篇 | `lint.md §2.n` | 每条建议必须引用 ≥ 此数量的实际语料文件作 evidence；防 LLM 幻觉的硬门 |
| 25 | `tenant_meta_suggest_llm_tier` | `light` | 枚举 | `lint.md §2.n` | 值域 `light / standard / heavy`；仅做 seed_keywords / search_placeholder 时可设 `none` 关闭 LLM（纯统计） |
| 26 | `tenant_meta_suggest_keep_history_days` | `90` | 天 | `lint.md §2.n` | 旧报告归档周期；超期 `status: pending` 报告进 §4 人工 gate `tenant-meta-suggest-overdue` |

### 1.7 LLM token 闸门（P4）

| # | 参数 | 种子值 | 单位 | 消费点 | 调优方向 |
|---|------|-------|------|-------|---------|
| 27 | `llm_total_budget_tokens` | `4000` | tokens | `tools/lib/token-gate.mjs` | P4 软上限；caller 可 override（具体 LLM caller 未来要根据任务难度上调到 8000-32000） |
| 28 | `llm_per_page_soft_cap_tokens` | `800` | tokens | `tools/lib/token-gate.mjs` | 单页摘要建议上限；警告级,不硬截断（信息密度高的页面可放宽到 1200） |
| 29 | `llm_estimate_cjk_per_token` | `1.0` | chars/token | `tools/lib/token-gate.mjs` | CJK 字符（中/日/韩）每 token 字符数；启发式 v0 默认 1:1（实测偏差 >15% 时调） |
| 30 | `llm_estimate_latin_per_token` | `3.5` | chars/token | `tools/lib/token-gate.mjs` | 拉丁字符每 token 字符数；技术英文标识符长会高估,实测调 |
| 31 | `llm_budget_safety_margin` | `0.85` | 浮点（0-1） | `tools/lib/token-gate.mjs` | 估算偏差缓冲；`输入预算 = context_window × ratio − max_tokens`,留 15% 给估算误差 |

### 1.8 资产处理（P14a，ADR-024）

| # | 参数 | 种子值 | 单位 | 消费点 | 调优方向 |
|---|------|-------|------|-------|---------|
| 32 | `asset_max_bytes` | `5242880` | bytes | `tools/lib/asset-pipeline.mjs` | 单图上限 5MB；超则 `status: oversize` 跳过；与 raw clip §1 上限对齐 |
| 33 | `asset_context_window_chars` | `150` | chars | `tools/lib/asset-pipeline.mjs` | 图前 / 图后各取多少字（CJK 1 字符算 1）；窗口太小邻近文本不足，太大召回噪音 |
| 34 | `asset_dedup_window_days` | `90` | days | `tools/lib/asset-pipeline.mjs` | sha256 命中窗口；老于此值的不复用 cloud_url（避免 KDocs 链接自动失效） |
| 35 | `asset_ocr_max_tokens` | `1500` | tokens | `tools/lib/asset-pipeline.mjs` | OCR vision LLM `max_tokens`；走 `token-gate.mjs::checkPromptBudget` 校验后下发 |
| 36 | `asset_per_page_max_count` | `50` | items | `tools/lib/asset-pipeline.mjs` | 单 raw 最多处理多少图，超则截尾；与 `clipper-core.js::collectImages` 50 上限对齐 |

---

## 2. 参数详述

### 2.1 `heat_dedup_window_days`（heat 反放大）

**语义**：同一 `proposer_id` 在 N 天内对**同一页**的重复访问，heat 只 +1；超过窗口后重置。

**动机**：wiki heat 的业务语义是"这个知识值得被关注的程度"。若允许同人短期内反复累积，"个人工作习惯"会被误读为"集体关注度"（卡神原版单人场景无此风险；企业场景必须防）。

**作用域**：`query.md §4.c` 每次 heat +1 前先查最近一次 `{page, proposer_id, ts}` 三元组是否在窗口内。

**ID 缺失兜底**：`proposer_id: anonymous` 时，改用 `query_id 前 8 位` 做去重键，避免匿名访问被无限放大。

**数据源**：`wiki/log.md` 的 query 行包含 `proposer_id`（M2 前端上线后实际注入）；M1 开发态用 `dev-admin` 单一 id，去重机制会固有触发，可接受。

### 2.2 `cold_migration_*`（冷热迁移）

**语义**：`heat ≤ threshold` **且** `last_accessed < today − inactive_days` **且** `depth ≥ 3` 的页进 `wiki/cold/`（见 `lint.md §2.d`）。

**动机**：卡神原版建议定期把冷页归档；企业场景需参数化，不同行业冷热节律差异大。**静默归档不真消失**：冷页仍可被 `query.md §3` 深搜召回；未来配合"深挖老知识"前端入口 + 传统 RAG 方案使用。

### 2.3 `main_search_*`（主搜分层与 fallback）

**`main_search_recent_window_days`（近度加分）**：`query.md §2` 候选排序里 "近度" 加分的时间窗上限；`last_accessed` 在窗口内的页 score +0.5（v0 实现，retrieve API consume），超出窗口归零。

**`main_search_depth_ceiling`（主搜深度上限）**：兑现 P2/P13 主搜契约 —— 主搜阶段只召回 `depth ≤ ceiling` 的页（默认 2，索引/概览/常用知识层），`depth=3` 的报告/会议纪要/设计细节归深搜。前端 retrieve API `mode='main'`（默认）走此过滤，`mode='deep'` 不过滤。

**`main_search_min_results`（fallback 触发阈值）**：主搜（mode='main'）三路合并后的总命中数若 `< 阈值`，自动二跑深搜（mode='deep'），结果合并并在 `transparent_panel.fallback_to_deep=true` 标记。避免库小/查询冷门时 0 召回的劣体验，同时保留透明性（用户/调用方知道答案来自深页而非主搜）。

### 2.4 `relation_staleness_months`（关系老化）

**语义**：`lint.md §2.b 必要性` 判定双链是否"候选过期"的阈值；`entity-map.jsonl` 最近 N 月无 `updated` 事件视为疑似老化（不自动删，进报告页人工 gate）。

### 2.5 `lint_freq_*`（子检查频率，§1.3）

**语义**：每个 lint 子检查独立定参其最小触发间隔。lint 调度器按当前时间 - 上次运行 ts ≥ 参数值时触发；同一次 lint run 可批量触发多个到期子检查。

**动机**：企业 wiki 规模扩到几千页后，全量每日跑成本爆炸；不同子检查的价值密度也不同（§2.a frontmatter 校验便宜且高频必要；§2.i 向量库构建昂贵且可周频）。按需配置是规模化前提。

**M2+ 扩展**：按 `usage_scope` 分部门频率——信息高频变化部门（如销售 channels）缩短、稳定部门（如制造 products）放宽。

### 2.6 `chunk_*`（段落级分块，§1.4）

**策略**（混合方案，lint.md §2.i）：

1. **一级边界**：按 `chunk_primary_boundary` 切（默认 H3 first, H2 fallback）；chunk 锚点 = `#{markdown 标题实际文本}`
2. **二级切分**：若一级 chunk 的 token 数 > `chunk_max_tokens`，按 markdown paragraph 二次切；子 chunk 锚点形如 `#{一级标题}-part-N`（N 从 1 起）
3. **sliding window**：每个 chunk 存入向量库时，**上下文重叠** = 前后各 `chunk_sliding_window_paragraphs` 段（仅用于 embedding 匹配，不纳入 chunk 正文展示；展示时原样回放 chunk 文本）
4. **light tier**：段落边界识别与锚点命名由 `lint.md §2.i` 在 light tier 下完成（H2/H3 + paragraph 机械切分 + 字符串拼接，无语义判断；未来可由 `tools/` 脚本完全替代 LLM）

**设计目标**：查证场景下优先返回"语义完整的小节"；大节二次切分避免单 chunk 超 token；人类可读锚点（`#2026-Q1销售分析`）优于自增 id（`#chunk-0047`）；sliding window 仅兜底跨 chunk 语义关联。

### 2.7 `chunk_anchor_drift_confidence_threshold`（锚点漂移自动修复门槛）

**语义**：页面 H2/H3 改名后，历史引用的 `#old-header` 失效。`lint.md §2.l` 用 heavy tier 判定最接近的新 header（基于语义相似度 + 位置相似度）；置信度 ≥ 阈值 → §3 白名单自动改写；< 阈值 → 降级为页级引用 `[[path]]` + 进 §4 人工 gate。

### 2.8 `proposal_sla_*`（提案分级告警）

**三档**：`warn`（友好提醒）/ `escalate`（升级上级）/ `overdue`（强制标红）。对三类提案（`type` / `relation` / `user-proposal`）统一适用。

**动机**：卡神原版 lint 是"提醒自己"；企业 pending 堆积 = 成员工作被堵塞，需分级告警 + 主题路由。

### 2.9 `tenant_meta_suggest_*`（tenant 元数据建议，§1.6）

**语义**：`lint.md §2.n` 周期性观察 tenant 实测语料分布与 `tenant.md` 4 字段（`business_domain` / `persona_prompt_zh` / `seed_keywords` / `search_placeholder`）的 gap，输出 `tenant/<id>/reports/tenant-meta-suggest/{YYYYMMDD}.md` 建议报告。

**动机**：P15 元数据自适应 —— 部署期种子值由人工拍脑袋配，运行起来后实测语料才是真相。系统应主动给管理员喂"该改什么、为什么改、证据在哪"的决策建议，把人工的"思考量"提前算好；但**采纳决策仍由管理员手动确认**（与 P11 一致，AI 不直改 tenant.md）。

**`tenant_meta_suggest_min_evidence`（防幻觉硬门）**：每条 LLM 出的建议（尤其 `business_domain` / `persona_prompt_zh` 重量字段）必须引用 ≥ 此数量的实际语料文件路径作 evidence；不足则不出建议。统计驱动的轻量字段（`seed_keywords` / `search_placeholder`）同样适用：候选词出现次数低于此值不进"建议补充"列。

**`tenant_meta_suggest_llm_tier`（LLM 开关）**：值域 `light / standard / heavy / none`。`none` 模式下纯统计跑 `seed_keywords` / `search_placeholder`，不调用 LLM、`business_domain` / `persona_prompt_zh` 不出建议（适合极度成本敏感的部署）。默认 `light` 满足语义聚合需求。

**`tenant_meta_suggest_keep_history_days`（报告归档）**：报告 frontmatter `status: pending` 超此天数仍未处理 → 进 `lint.md §4` 人工 gate `tenant-meta-suggest-overdue`，admin 决策处理或归档。已 `applied` / `rejected` 的报告不受影响。

### 2.10 `llm_*`（LLM token 闸门，§1.7）

**语义**：所有 LLM caller 调 API 前用 `tools/lib/token-gate.mjs::checkPromptBudget` 做硬门：估算 `system + user prompt` 体积 + `max_tokens` 预留是否超 `model.context_window × llm_budget_safety_margin`；超则 fail-fast 抛 `BudgetExceededError`(exit code 3)。

**动机**：P4(4000 token 软上限)是宪法级原则，但 M2 前 0 行实现代码；P15 v0.1 LLM JSON 截断事故(`max_tokens: 800` 把 reasoning 一起截了，CLAUDE.md v2.19)是估算缺失的实战证据。先做 v0 启发式 + fail-fast，把预算可视化；caller 自己决定 compact / 拆子 agent / 上下调 max_tokens。

**`llm_total_budget_tokens` vs `context_window`**：两层独立 —— P4 软预算(4000)是召回 / 上下文组装的目标值(query.md §7 P4-token-budget gate 用)；context_window 是模型硬上限(64000-128000)，token-gate 用来防 prompt 超模型容量。两者同时校验，就近报错。

**估算策略(启发式 v0)**：CJK regex `[\u4E00-\u9FFF\u3040-\u309F\u30A0-\u30FF\uAC00-\uD7AF]` 直接计字符数(1 字符 = 1 token)；非 CJK 累计字符数 ÷ `llm_estimate_latin_per_token`(默认 3.5)；最后四舍五入。**v0 不引 tiktoken**(22MB wasm + 启动慢)；触发升级条件：实测偏差 >15% / caller >4 个 / 多 provider 路由(见 ARCHITECTURE ADR-023)。

**`llm_budget_safety_margin`(0.85)的算法位置**：`输入预算 = context_window × 0.85 − max_tokens`。例：`deepseek-v4-flash` ctx=64000，max_tokens=2500 → 输入预算 = 64000×0.85 − 2500 = 51900。15% 缓冲吸收启发式估算误差(技术英文标识符长会高估，自然中文成语少标点会低估)。

---

## 3. 与 workflow 的锚点

| 运行时消费点 | 参数 |
|-------------|------|
| `query.md §4.c` heat 去重 | `heat_dedup_window_days` |
| `query.md §2` 候选排序 | `main_search_recent_window_days` |
| `lint.md §1` 子检查频率调度 | `lint_freq_*` 全系列（§1.3） |
| `lint.md §2.d` 冷热迁移 | `cold_migration_heat_threshold` / `cold_migration_inactive_days` |
| `lint.md §2.b` 关系老化 | `relation_staleness_months` |
| `lint.md §2.i` 段落级分块 | `chunk_primary_boundary` / `chunk_max_tokens` / `chunk_sliding_window_paragraphs` |
| `lint.md §2.l` 锚点漂移修复 | `chunk_anchor_drift_confidence_threshold` |
| `lint.md §2.e/f/k` 提案 SLA | `proposal_sla_warn_days` / `escalate_days` / `overdue_days` |
| `lint.md §2.n` tenant 元数据建议 | `tenant_meta_suggest_freq_hours` / `tenant_meta_suggest_min_evidence` / `tenant_meta_suggest_llm_tier` / `tenant_meta_suggest_keep_history_days` |
| `tools/lib/token-gate.mjs` LLM 预算闸门（P4） | `llm_total_budget_tokens` / `llm_per_page_soft_cap_tokens` / `llm_estimate_cjk_per_token` / `llm_estimate_latin_per_token` / `llm_budget_safety_margin` |
| `tools/ingest/deepseek-run.mjs::callDeepseek` Stage 2 prompt 预校验 | `llm_*`（§1.7 全系列） |
| `tools/tenant-meta-suggest/lib/llm-suggest.mjs` prompt 预校验 | `llm_*`（§1.7 全系列） |
| `query.md §7` P4-token-budget gate（v0 spec only，待 M2.6 意图门激活后接） | `llm_total_budget_tokens` |

---

## 4. 硬约束

- 所有参数必须在本表登记；workflow 里**禁止硬编码数值**（查阅不透明、企业难调优）
- 单位必须显式（天/小时/月/次/token/段落/浮点），避免歧义
- 企业修改参数值须在本文 Changelog 留痕；下次 lint 会用新值
- 参数增减属于 deployment-config #9 领域变更，lint `§2.g deployment-config 健康` 检查本文是否非空
- `lint_freq_*` 调小（更频繁）需评估成本上限；`lint_freq_vector_index_hours` 因 heavy tier 建库贵，设阈值下限 24h（再频繁成本失控）

---

## Changelog

- **2026-04-27 v0.4**（P4 token 闸门落地 / ADR-023）：新增 §1.7 LLM token 闸门 5 个参数（`llm_total_budget_tokens: 4000` / `_per_page_soft_cap_tokens: 800` / `_estimate_cjk_per_token: 1.0` / `_estimate_latin_per_token: 3.5` / `_budget_safety_margin: 0.85`）；§2.10 详述（双层预算 / 启发式策略 / safety_margin 公式）；§3 锚点表追加 `tools/lib/token-gate.mjs` + 两个 LLM caller 集成行 + `query.md §7` P4 gate 行。

- **2026-04-26 v0.3**（P15 元数据自适应落地 / ADR-021）：新增 §1.6 tenant 元数据建议 4 个参数（`tenant_meta_suggest_freq_hours: 168` / `_min_evidence: 3` / `_llm_tier: light` / `_keep_history_days: 90`）；§2.9 详述（防幻觉硬门 / LLM 开关 / 报告归档）；§3 锚点表追加 `lint.md §2.n` 一行。

- **2026-04-19 v0.2**（lint dry-run P0 #1 结案）：§2.6 #4 `heavy tier` → `light tier`，与 `lint.md §2.i` v1.1 机械切分结论对齐（lint.md §9 TBD #4 / lint-report §★ P0 #1）。
- **2026-04-19 v0.1**（lint.md v1.2 驱动）：在 §1 原有 5 个参数基础上大扩到 22 个，分 5 组：§1.1 query/heat（2 个）/ §1.2 冷热迁移 + 关系老化（3 个）/ §1.3 **lint 子检查频率**（10 个，按子检查独立参数化，预留 M2+ 按 `usage_scope` 分部门）/ §1.4 **段落级分块**（4 个，混合策略 H3+token 二切+sliding window）/ §1.5 **提案 SLA**（3 个，warn/escalate/overdue 分级）。§2 详述扩到 8 小节；§3 锚点扩展；§4 硬约束补 `lint_freq_vector_index_hours` 下限。由 `lint.md` v1.2 企业-个人差异第 6/7 点决议驱动。
- **2026-04-19 v0**：立档。种子 5 个参数（heat_dedup / cold_migration × 2 / main_search_recent / relation_staleness），由 `query.md` v1.2 第 6 点决议（heat 反放大需参数化到 deployment-config）驱动，顺带把 `lint.md` 里已有的几个散落阈值也一并收编（避免未来散落）。

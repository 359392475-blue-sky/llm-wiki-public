# Deployment Config Manifest — 企业部署配置清单

> **地位**：本文是**企业落地前必须由人类配置的一切**的**单一入口**。
> **读者**：交付工程师、企业 IT、项目 owner。
> **背景**：AI 无法凭空知道企业专属信息 —— 可用模型、组织架构、行业词表、权限映射、身份系统对接等，都必须由人类提前配置。本清单把这些"人工配置边界"收敛在一处，避免散落在各文件里导致漏配、难复核。
> **原则追溯**：P3（type）、P8（glossary）、P10（权限双轴）、P11（审核主体）、P14b（tier 路由）、ADR-008（三级角色 + 身份外置）。
> **自身不存配置**：本文只是**领域清单 + pointer**，真实配置在各自 slot 文件里。

---

## 0. 使用方式

1. **每次面向新企业交付前**，交付工程师按本清单逐项过
2. **未填项**：系统启动时 lint 报 `deployment-config-missing`，阻塞 ingest/query
3. **升级/换模型/换组织**：只改本清单指向的 slot 文件，**宪法层（PRINCIPLES / AGENTS）永远不动**

---

## 1. 配置项总览

| # | 领域 | Slot 文件 | 必填 | 提供方 | 里程碑 |
|---|------|----------|------|-------|-------|
| 1 | 模型路由 | `schema/model-routing.md` | ✅ | 企业 IT / 合规 | M1 起 |
| 2 | 行业词表 | `schema/glossary.md`（含 §4 歧义消歧表） | ✅ | 项目 owner + 业务专家 | M1 起 |
| 3 | **角色 × 权限双轴**（可见级别 × 管理权限 + 身份 ID 清单） | `schema/roles-visibility.md` | ✅ | HR / 管理员 | M1 起 |
| 4 | Type 注册表 | `schema/types.md` | ⭕ | 项目 owner | M1 起（种子可用） |
| 5 | 存储 & 迁移 | （M4 文件待定） | ❌ | 企业 IT | M4 前 |
| 6 | IM 适配 | （M3+ 文件待定） | ❌ | 企业 IT | M3+ |
| 7 | 网络合规 | （TBD） | ❌ | 企业安全 | 部署前 |
| **8** | **企业身份系统对接**（SSO / LDAP / OAuth / IM 身份；wiki 只消费认证结果） | N/A（集成工作，非文件） | ✅ 投产前 | 企业 IT + 安全 | M4 前（投产必做） |
| **9** | **运行时数值参数**（heat 衰减窗、冷热阈值、关系老化等，按行业节律调优） | `schema/runtime-params.md` | ⭕ | 项目 owner + 业务专家 | M1 起（种子可用） |
| **10** | **宿主 agent 接入契约**（何时调用 wiki query / ingest / lint / review / GUI surface，何时 no-wiki） | `schema/host-agent-integration.md` | ✅ 接入前 | 宿主 agent 维护者 + 项目 owner | M2.6 起 |

- ✅ **必填**：不配置 → 系统无法启动
- ⭕ **可选**：有种子可用，但强烈建议行业定制
- ❌ **阶段性**：对应里程碑未到时跳过

---

## 2. 当前阶段（M1 本地开发）默认值

| 领域 | 当前值 | 用于验证 |
|------|-------|---------|
| 模型路由 | DeepSeek POC：light/standard=`deepseek-v4-flash`，heavy=`deepseek-v4-pro`；key 从 `DEEPSEEK_API_KEY` 注入 | 本地/POC 可触网，密钥不入 git |
| 行业词表 | {TENANT_DOMAIN}行业种子（本租户业务领域核心术语）+ §4 歧义消歧种子（同一行话在销售/战略/产研下的语义差异） | POC：当前 tenant 场景 |
| 角色 × 权限双轴 | 可见级别三级（public/team/confidential）；三级角色（admin/content-steward/member）；开发态 `dev-admin` 单角色占位（仅模拟管理员） | |
| Type 注册表 | `product` / `competitor` / `market-digest` 三种子 | 其余走提案流 |
| 运行时数值参数 | `heat_dedup_window_days: 7` / `cold_migration_heat_threshold: 0` / `cold_migration_inactive_days: 90` / `main_search_recent_window_days: 180` / `relation_staleness_months: 6`（详见 `schema/runtime-params.md`） | POC：当前 tenant 业务节律；其他行业按业务节律调优 |
| 企业身份系统对接 | **未对接**（M1 不涉及真实身份验证，`dev-admin` 全权） | 投产前必补 |
| 宿主 agent 接入契约 | `schema/host-agent-integration.md` v0（M2.6） | 当前仅定义 wiki 侧契约；宿主 agent 宪法后续另行协商修改 |

---

## 3. 交付 Checklist（企业落地前逐项过）

- [ ] `model-routing.md` 填企业授权 model 映射（endpoint、密钥不入本仓，外挂环境）
- [ ] `glossary.md` 换成本行业/企业行话表（tenant overlay 的种子条目可删或替换）；**§4 歧义消歧表按部门视角补充**（同一行话在销售/战略/产研下语义差异）
- [ ] `roles-visibility.md` 按三级角色（admin / content-steward / member）填充真实身份 ID + 可见级别 + 使用范围（双轴）
- [ ] `types.md` 按行业调整（如制造业加 `process-spec`、医疗业加 `protocol`）
- [ ] **对接企业身份系统**（SSO / LDAP / OAuth / 企业 IM 身份）；wiki 只消费认证 ID，**不实现认证层**（ADR-008）
- [ ] 管理员 / 内容管家身份 ID 清单已由企业 IT + 项目 owner 提供并录入 `roles-visibility.md`
- [ ] `runtime-params.md` 按行业节律调优（金融/快消可缩窗口；研发/制造可放宽；种子参数值可直接沿用做 POC 起点）
- [ ] （M4）存储位置、迁移策略、备份
- [ ] （M3+）IM 通道凭据与群配置
- [ ] （安全侧）数据出境、模型调用边界、审计日志留存策略
- [ ] （M2.6+）宿主 agent 宪法 / system prompt 已引用 `schema/host-agent-integration.md`，并把需要企业知识能力的子任务路由到 wiki

---

## 4. 与运行时流程的锚点

| 运行时消费点 | 读取自 |
|-------------|-------|
| `AGENTS.md` 的 tier 路由决策 | § 1 #1 → `model-routing.md` |
| `schema/workflows/ingest.md` §2.4 vocab 归一 | § 1 #2 → `glossary.md §1-§3` |
| `schema/workflows/query.md` §1 意图理解（消歧） | § 1 #2 → `glossary.md §4` |
| `schema/workflows/ingest.md` frontmatter `visibility` 默认 | § 1 #3 → `roles-visibility.md` §4.b |
| `schema/workflows/ingest.md` 用户提案分支审批方 | § 1 #3 → `roles-visibility.md` §2（admin / content-steward） |
| `schema/workflows/query.md` 召回过滤（access + usage_scope） | § 1 #3 → `roles-visibility.md` §2 + §4.c |
| `schema/workflows/query.md` §4.c heat 去重 | § 1 #9 → `runtime-params.md` `heat_dedup_window_days` |
| `schema/workflows/query.md` §2 主搜近度排序 | § 1 #9 → `runtime-params.md` `main_search_recent_window_days` |
| `schema/workflows/lint.md` 冷热迁移阈值 | § 1 #9 → `runtime-params.md` `cold_migration_*` |
| `schema/workflows/lint.md` 人工 gate 接收方 | § 1 #3 → `roles-visibility.md` §2 |
| `schema/workflows/lint.md` 关系老化阈值 | § 1 #9 → `runtime-params.md` `relation_staleness_months` |
| 登录态 ID → tier 解析 | § 1 #3（数据） + § 1 #8（**认证来源**） |
| 页面 `type` / 提案流 | § 1 #4 → `types.md` |
| log.md `model:` 字段解析 | § 1 #1 → `model-routing.md` |
| 宿主 agent 判断是否调用 wiki | § 1 #10 → `host-agent-integration.md` |

---

## 5. 硬性约束

- 本清单引用的 slot 文件都**必须存在**（哪怕只有种子），缺一个 lint 就 raise `deployment-config-missing`
- slot 文件**必须在 frontmatter 或顶部声明所属领域**（供 lint 反向索引）
- **密钥、endpoint、SSO client secret 等敏感值不入 git**；slot 文件里只放**结构与占位**，真实值通过环境变量 / 外部 secret 注入
- **身份认证不由本系统实现**（ADR-008）：认证协议选型、token 校验、会话管理均由企业身份系统负责；wiki 只消费"已认证 ID"。违反此约束的实现（如在 wiki 后端自建用户表）视为架构级错误
- **宿主 agent 不由本系统实现**（M2.6）：本仓只定义 wiki 能力包的接入契约；宿主 agent 的完整宪法、工具权限、外部 API 策略由宿主系统维护
- M1 阶段允许 #8（身份系统对接）缺失；M4 投产前**必须**闭合，否则 lint raise `auth-integration-missing`

---

## Changelog

- **2026-04-25 v0.4**：当前阶段模型路由从 `dev-simulation:*` 更新为 DeepSeek POC；实际 API key 通过 `DEEPSEEK_API_KEY` 注入，不写入仓库。
- **2026-04-25 v0.3**：新增领域 #10 "宿主 agent 接入契约" 指向 `schema/host-agent-integration.md`；§2 M1/M2 默认值补 host contract；§3 checklist 增加宿主 agent 宪法引用检查；§4 锚点增加 host-side routing；§5 硬约束明确宿主 agent 不由本系统实现。
- **2026-04-19 v0.2**：新增领域 #9 "运行时数值参数" 指向 `schema/runtime-params.md`（⭕ 必填有种子）；§2 M1 默认值补 runtime-params 行；§3 checklist 加两条（glossary §4 消歧按部门补充 / runtime-params 按行业调优）；§4 锚点扩展（query.md §1 消歧、§4.c heat 去重、§2 近度排序 / lint.md 冷热与关系老化 均指向对应参数）。由 `query.md` v1.2 第 1 点（消歧）与第 6 点（heat 反放大参数化）驱动。
- **2026-04-19 v0.1**：依据 ADR-008 —— #3 扩展为"角色 × 权限双轴（含身份 ID 清单）"；新增领域 #8 "企业身份系统对接"（投产前必做）；§2 M1 默认值补双轴 + 身份对接"未对接"；§3 checklist 补 SSO 对接与身份 ID 清单；§4 锚点扩展到 ingest/query/lint 三 workflow + 登录态 ID→tier 解析；§5 硬约束补"认证外置"与 `auth-integration-missing`。
- **2026-04-19 v0**：立档。7 个领域 + M1 默认值 + 交付 checklist + 运行时锚点。由 ADR-006 驱动。

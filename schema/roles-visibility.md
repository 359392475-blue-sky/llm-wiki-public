# Roles × Visibility — 角色 × 权限双轴

> **领域**：deployment-config #3（见 `schema/deployment-config.md` § 1）
> **地位**：P10（权限双轴）的落地。承载两个维度 ——
>   - **维度 A：可见级别** —— 页面 frontmatter `visibility` 字段的语义与默认
>   - **维度 B：管理权限** —— 三级角色"管理员 / 内容管家 / 成员"（ADR-008）
> **必填**：✅ 企业部署前必须定制。
> **原则追溯**：P10（权限双轴）、P11（审核主体 = 管理员 / 内容管家）、ADR-008（三级角色 + 身份外置）。

---

## 1. 维度 A：可见级别（三级种子）

| 级别 | 语义 | 默认场景 |
|------|-----|---------|
| `public` | 全员可见；可外发 | 已对外发布物料 / 官网公开内容 |
| `team` | **默认**；团队/项目组内部 | 产品 SKU / 竞品情报 / 一般业务决策 |
| `confidential` | 高敏；限定人查阅 | 付费报告原文 / 签约信息 / 战略决策 / 财务细项 |

> 三级够不够？企业可扩（如加 `restricted` 高管限阅），但改动需本文 + `AGENTS.md` § 4 frontmatter 字段同步。

---

## 2. 维度 B：管理权限（三级角色，ADR-008）

| 角色 `tier` | 知识使用 | 知识入库 | 指定使用范围 | 分配内容管家 |
|------|:------:|:------:|:------:|:------:|
| `admin`（管理员） | ✅ | ✅ | ✅ | ✅ |
| `content-steward`（内容管家，管理员分配） | ✅ | ✅ | ✅ | ❌ |
| `member`（成员） | ✅（范围内） | ❌（仅提报） | ❌ | ❌ |

**身份 ID 来源**：企业已有身份系统（SSO / LDAP / OAuth / IM 身份等），wiki 不实现身份验证，只消费"已认证 ID"。

**ID 缺失兜底**：降级为 `member`；内容安全靠管理员事先圈定的公共使用范围（usage_scope）兜底。

**前端展示文案**：中文三词 "管理员 / 内容管家 / 成员" 同时作为 UI 展示文案；后端 `tier` 字段走英文 enum。

---

## 3. 合成视图：角色 × 可见级别 × 管理能力

### 3.a M1 开发态占位

| 角色 ID | tier | access | 入库 | 分配内容管家 | 说明 |
|--------|------|--------|:----:|:----:|------|
| `dev-admin` | admin | [public, team, confidential] | ✅ | ✅ | 开发态主 agent 模拟管理员全权；不模拟"内容管家"和"成员"两级（留给 M2 前端联调时引入） |

> M1 单角色占位。`dev-admin` 替代 v0 的 `dev-agent`（更明确它代表管理员身份）。

### 3.b 企业落地示例（非投产，YAML 模板）

```yaml
roles:
  - id: admin-bob              # 真实身份 ID 由企业身份系统提供
    tier: admin
    access: [public, team, confidential]
  - id: steward-alice
    tier: content-steward
    access: [public, team, confidential]
  - id: pm-charlie
    tier: member
    access: [public, team]
    usage_scope: [products, market-digests]      # 管理员圈定的主题/目录范围
  - id: sales-dan
    tier: member
    access: [public, team]
    usage_scope: [products, channels]
  - id: intern-erin
    tier: member
    access: [public]
    usage_scope: [products]
  - id: ext-consultant-frank
    tier: member                                 # 外部顾问走成员 + 窄范围（ADR-008 排除项：后续 IM 适配时可扩）
    access: [public]
    usage_scope: [campaigns]
```

---

## 4. 与 workflow 的锚点

| 运行时消费点 | 读取自 | 规则 |
|-------------|-------|------|
| `ingest` 阶段 2 frontmatter `visibility` 默认 | §1 + §4.b 规则表 | source 子目录 → 默认级别 |
| `ingest` 的**用户提案分支** | `raw/inbox/proposals/` | 只接受 `tier: member` 提交；审批方 = `admin` / `content-steward`（P11） |
| `query` 召回过滤 | §2 的 `access` + `usage_scope` | 命中 `confidential` 或超 `usage_scope` → §4.c 柔和措辞 |
| `lint` 人工 gate 接收方 | §2 | `admin` / `content-steward`；成员不接 gate 通知 |

### 4.b source → visibility 默认映射

- `raw/reports/` 付费目录 / 内含"绝密/机密"等标识 → `confidential` + `review_required_reasons: [confidential-sensitive]`
- `raw/internal/` → 默认 `team`（敏感项升 `confidential`）
- `raw/media/` 公开物料 → 默认 `team`（完全公开可改 `public`）
- `raw/inbox/proposals/` → **成员提报暂存**，不直接转 wiki；审批入库时由管理员 / 内容管家按目标主题重判 visibility

### 4.c query 过滤的柔和措辞（ADR-008）

检索结果里含超权限页时，成员看到的提示文案示例：

> 检索到 N 条相关内容，其中 X 条因敏感原因未使用，如需查阅请联系管理员。

不用"权限过滤"等技术词；透明面板里被过滤页**不暴露 title / 摘要**，只报数。

---

## 5. 硬约束

- 每条角色的 `access` 列表不能为空
- 每条角色必须声明 `tier`（`admin | content-steward | member`），缺失 → lint raise `role-tier-missing`
- `confidential` 级别页面的 ingest 强制 append `confidential-sensitive` 进 `review_required_reasons`，走管理员 / 内容管家 gate
- visibility 降级（如 `confidential` → `team`）必须人工 gate + `wiki/log.md` 留痕
- 管理员 / 内容管家的身份 ID 清单通过 `schema/deployment-config.md` 领域 #8 维护（ADR-008）
- 成员 `usage_scope` 留空 ≡ "仅 public"（与 ID 缺失兜底等价）
- **身份认证不由本系统实现**；任何把 `tier` 写进 wiki 页 frontmatter 的做法都是错误（角色挂人，不挂页）

---

## Changelog

- **2026-04-20 v1.1**（lint dry-run P1 #5 涟漪）：§4.b / §5 里两处 `review_required: true` 改为 `review_required_reasons` append `confidential-sensitive`（字段类型 bool → list 迁移）。
- **2026-04-19 v1**：按 ADR-008 **双轴化** —— 维度 A（可见级别）保留；维度 B 新增三级角色（管理员 / 内容管家 / 成员）+ 英文 tier enum；开发态 `dev-agent` → `dev-admin`（仅模拟管理员）；企业落地示例重写为三级角色 + `usage_scope`；§4 锚点扩展到 ingest/query/lint 三个 workflow + 柔和措辞文案；§5 硬约束补 `tier` 必填、`usage_scope` 兜底、"tier 不挂页"。
- **2026-04-19 v0**：三级种子 + 开发态 `dev-agent` 占位 + 企业落地示例。

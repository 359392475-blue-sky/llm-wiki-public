# Model Routing — Tier 到具体模型的映射

> **领域**：deployment-config #1（见 `schema/deployment-config.md` § 1）
> **地位**：**唯一的"品牌替换点"** —— PRINCIPLES / AGENTS / workflows 都只写 tier 语义（`light / standard / heavy`），通过本文完成到具体 model 的解析。
> **必填**：✅ 企业部署前必须配置。
> **敏感值不入库**：endpoint、api key 不写进本文，通过环境变量/外部 secret 注入。

---

## 1. 当前映射（DeepSeek V4 文本 + 豆包视觉，2026-08-16）

| Tier | Model ID | Provider | Endpoint | API key | context_window | 用途 |
|------|----------|----------|----------|---------|----------------|------|
| light | `deepseek-v4-flash` | DeepSeek | `https://api.deepseek.com`（OpenAI-compatible） | `env:DEEPSEEK_API_KEY` | 1048576 | 阶段 1 扫描归类 / vocab 归一 / 低价值粗分类 |
| standard | `deepseek-v4-flash` | DeepSeek | `https://api.deepseek.com`（OpenAI-compatible） | `env:DEEPSEEK_API_KEY` | 1048576 | 阶段 2 正常 ingest 提炼 / query / lint |
| heavy | `deepseek-v4-pro` | DeepSeek | `https://api.deepseek.com`（OpenAI-compatible） | `env:DEEPSEEK_API_KEY` | 1048576 | 阶段 3.d 多源冲突判定 / 跨报告语义比对 |
| vision-light | `doubao-seed-1-6-vision-250815` | Volcengine Ark | `https://ark.cn-beijing.volces.com/api/v3`（OpenAI-compatible） | `env:ARK_API_KEY` | 200000 | 资产 OCR / vision tier（P14a, ADR-024） |

> **密钥注入**：文本 key 使用 `DEEPSEEK_API_KEY`，视觉 key 使用 `ARK_API_KEY`；真实值严禁写入本文或任何 git 文件。
> **兼容端点**：DeepSeek 同时提供 Anthropic-compatible endpoint `https://api.deepseek.com/anthropic`；当前工具脚本优先使用 OpenAI-compatible endpoint。
> **弃用提醒**：`deepseek-chat` / `deepseek-reasoner` 将于 2026-07-24 弃用，本项目不再把它们作为默认映射。
> **context_window 语义**：模型硬上限（一次 prompt + completion 的总 token 数）；P4 软预算（4000）通过 `runtime-params §1.7 llm_total_budget_tokens` 单独控制，两层独立。`tools/lib/token-gate.mjs::getModelContext` 解析本表此列。

---

## 2. 企业落地模板（占位，非投产）

### 示例 A：国产合规栈

```yaml
light:
  provider: wenxin        # 或 qwen / deepseek / zhipu 等
  model: ernie-lite-xx
  endpoint: env:WENXIN_LITE_ENDPOINT
standard:
  provider: qwen
  model: qwen-plus-xx
  endpoint: env:QWEN_ENDPOINT
heavy:
  provider: wenxin
  model: ernie-4.5-pro-xx
  endpoint: env:WENXIN_HEAVY_ENDPOINT
```

### 示例 B：国际栈

```yaml
light:
  provider: anthropic
  model: claude-haiku-N.M
standard:
  provider: anthropic
  model: claude-sonnet-N.M
heavy:
  provider: anthropic
  model: claude-opus-N.M
```

> 具体版本号不写死在宪法；本文是唯一可以"带版本号"的地方。

---

## 3. 切换流程

1. 企业 IT / 合规给出授权 model 清单 + endpoint 环境变量名
2. 填入 §1 表（版本号可带）
3. log.md 后续的 `model:` 字段自动从本表解析 + 记录
4. **PRINCIPLES / AGENTS / workflows 完全不动**

---

## 4. 硬约束

- 三个 tier 必须全部有条目（即使指向同一 model，也要显式写三行）
- Model ID 空字符串 → lint raise `model-routing-incomplete`
- 版本号可省略（`qwen-plus` 不带 `-xx`），但必须可解析为一个具体 deployment
- API key 只能写 `env:*` 引用，不得把实际密钥写入 git
- `context_window` 必须填正整数（模型公开值或合理估值）；`tools/lib/token-gate.mjs` 解析失败时 caller 抛 `BudgetExceededError` 或退化为 `runtime-params §1.7 llm_total_budget_tokens` 兜底

---

## Changelog

- **2026-08-16 v0.4**：文本 tier 保持 DeepSeek V4 Flash/Pro，并按官方能力把 context_window 校准为 1M；删除不可用的 `deepseek-vl-flash` 当前占位，`vision-light` 改走已验证接入形态的豆包视觉模型与 Ark endpoint。
- **2026-04-27 v0.3**（P14a 资产处理 / ADR-024）：§1 表新增 `vision-light` 行（占位 `deepseek-vl-flash`，64000 context_window），用于 `tools/lib/asset-pipeline.mjs::ocrViaVisionLLM`；与 light/standard/heavy 平行的第四 tier，仅资产 OCR 走此 tier，未来示例公司 AI 入库客户端容器化后改本地 endpoint。
- **2026-04-27 v0.2**（P4 token 闸门 / ADR-023）：§1 表新增 `context_window` 列，DeepSeek POC 三 tier 填 64000 / 64000 / 128000；§4 硬约束补 context_window 必填；新增 §1 注释段说明 context_window 语义与 P4 软预算的两层关系。

- **2026-04-25 v0.1**：当前映射从 dev-simulation 切到 DeepSeek POC：light/standard=`deepseek-v4-flash`，heavy=`deepseek-v4-pro`；endpoint 使用 OpenAI-compatible `https://api.deepseek.com`；密钥统一 `env:DEEPSEEK_API_KEY`。
- **2026-04-19 v0**：种子版。全 tier dev-simulation 占位；附国产/国际两套企业落地模板。

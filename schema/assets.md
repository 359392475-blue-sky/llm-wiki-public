# Assets — 大资源与图片处理规则（TBD-9 v0.1）

> **领域**：PRD TBD-9 / PRINCIPLES P14a。
> **地位**：定义图、PDF、视频等大资源从 `raw/assets/` 到 `wiki/` 的最小规则。v0.1 起接通 ingest Stage A（KDocs 团队空间上传 mock + Vision LLM OCR + 邻近文本索引 + 搜索 D-asset 路召回，详见 §5/§6/§7）。
> **原则**：大资源处理是 opt-in 高级能力，不默认开启；敏感值、远端 token、签名 URL 不入 git。

---

## 1. 当前阶段口径

M3 POC 阶段：

- clipper 采集网页时保留正文中的 `![alt](url)`。
- clipper 在 raw markdown 末尾追加 `## Image inventory`，列出图片序号、alt、url。
- 不自动下载图片到本地。
- 不做 OCR、图像 caption、视觉摘要。
- ingest 可引用图片清单作为线索，但不得把图片内容当成已验证事实。

---

## 2. 未来本地化目录

未来启用图片本地化时，文件落到：

```text
raw/assets/{YYYY-MM-DD}-{source-slug}/
```

建议结构：

```text
raw/assets/2026-04-25-example-article/
├── asset-manifest.json
├── image-001.jpg
├── image-002.png
└── original-url.txt
```

`asset-manifest.json` 字段：

```json
{
  "source_raw": "raw/media/2026-04-25-example.md",
  "captured_at": "2026-04-25T00:00:00.000Z",
  "assets": [
    {
      "id": "image-001",
      "original_url": "https://example.com/a.jpg",
      "local_path": "raw/assets/2026-04-25-example-article/image-001.jpg",
      "alt": "original alt",
      "sha256": "...",
      "status": "downloaded"
    }
  ]
}
```

---

## 3. wiki 引用规则

wiki 页正文可以引用本地化后的图片：

```markdown
![图 1：渠道陈列样本](raw/assets/2026-04-25-example-article/image-001.jpg)
```

但事实判断仍需文本证据支撑：

- 图片可以作为辅助证据。
- OCR / caption 未启用前，不得仅凭图片生成事实结论。
- 若图片是唯一证据，页面应触发 `review_required_reasons: [single-source-insufficient]` 或人工说明。

---

## 4. 视觉处理 opt-in

只有满足以下条件才启用 OCR / caption / 视觉摘要：

1. 该部署在 `schema/model-routing.md` 中配置了视觉能力对应的 tier / endpoint。
2. 内容管家确认该 source 需要视觉处理。
3. 图片不含超出当前 visibility 的敏感信息。
4. 处理结果写入 wiki 时必须记录 `tier` / `model` 到 `wiki/log.md`。

推荐 tier：

| 任务 | tier |
|------|------|
| 下载 / hash / manifest | light 或脚本 |
| OCR | standard |
| 图表理解 / 商业含义判断 | heavy |

---

## 5. 数据模型 — `tenant/<id>/wiki/assets/index.jsonl`（v0.1）

每行一条 JSON object（同 `entity-map.jsonl` 风格，append-only）。字段：

```json
{
  "id": "img-<sha256:0..12>",
  "raw_source": "raw/inbox/2026-04-27-xxx.md",
  "wiki_page": "wiki/market-digests/2026-Q2-xxx.md",
  "original_url": "https://mmbiz.qpic.cn/...",
  "cloud_url": "https://example.com/document>/files/<asset_id>",
  "local_path": null,
  "sha256": "abc123...",
  "alt": "组织架构图",
  "context_before": "...团队结构如下，从 CEO 到一线...",
  "context_after": "...其中产品线分为三个事业部...",
  "ocr_text": "AI 中台 / 产品线 / 销售支持 / ...",
  "captured_at": "2026-04-27T12:00:00Z",
  "uploaded_at": "2026-04-27T12:00:05Z",
  "status": "ready",
  "model": "deepseek-vl-flash"
}
```

**`status` 枚举**：`ready` / `ocr-failed` / `upload-failed` / `oversize` / `pending`。失败时附 `error_reason` 字段写错误摘要。

**路径基准**：`raw_source` / `wiki_page` 相对 `tenant/<id>/`，不带 `tenant/<id>/` 前缀（同 ingest.md `source_raw` 规约）。

---

## 6. 处理流程（Stage A · 接通 §6 后取代 §2 占位描述）

**触发**：ingest 流水线 Stage 2 草稿生成完毕、§3 写 wiki 前（详见 `schema/workflows/ingest.md §2.A`）。

**步骤**：

1. 读 raw markdown 的 `## Image inventory` 段（clipper v0.5 已输出，列图片序号 / alt / url）
2. 每张图依次：
   - (a) **下载 + hash**：`tools/lib/asset-pipeline.mjs::downloadAndHash` 拉原图（5MB 上限走 `runtime-params §1.8 asset_max_bytes`），算 sha256
   - (b) **dedup**：sha256 命中 `assets/index.jsonl` 已有 asset 且在 `asset_dedup_window_days` 内 → 复用 `cloud_url`，跳 (c)
   - (c) **上传**：`KdocsTeamUploader.upload` → 拿 `cloud_url`（v0 mock 写本地 `tenant/<id>/raw/assets/{date}-mock/`，返回 `local://...`；真接口接通后切 `mode: 'real'`）
   - (d) **抽邻近文本**：`extractContextWindow(rawMarkdown, original_url, 150, 150)` 在 raw 正文按 url 子串定位 → 前 150 字 + 后 150 字（窗口走 `runtime-params §1.8 asset_context_window_chars`）；定位失败 fallback 用 alt 反查
   - (e) **OCR**：`ocrViaVisionLLM({ imageUrl, modelId, apiKey })` 调 `model-routing.md §1` `vision-light` tier；先过 `tools/lib/token-gate.mjs::checkPromptBudget`
   - (f) **append jsonl**：`appendAssetIndex(tenantId, record)` 追加一行
3. 单图任一步失败 → `status: "*-failed"` + `error_reason` 摘要，**不阻断 ingest**
4. 整段处理完毕：`prependLogLine` 一条 `stage-a-asset` 审计行（含 `processed` / `success` / `failed` / `model` 字段）

**4 条 opt-in gate**（`§4` 闸门具体化）：

- **gate-1**：`model-routing.md` 有 vision tier？无 → 跳过 Stage A，所有图保持 `original_url`（fail-soft）
- **gate-2**：visibility 风险（私有图带 token URL）→ 内容管家审过再处理；v0 不接 review，默认放行 + 标记 `needs_review: true`
- **gate-3**：`runtime-params §1.8` 是否启用 asset 处理（caller 可 override，默认 true）
- **gate-4**：log 必须写一行 stage-a-asset 审计行（`tier` / `model` / `processed` / `success` / `failed`）

---

## 7. 召回行为（搜索 D-asset 路）

- 前端 `#/search?mode=deep` 在 ADR-014 三路（A 字面 / B 话题 / C 引用）+ raw 线索路 D 之外，新增 **D-asset** 二级路 "图里找到的"
- 后端 `/__api/wiki/assets`（`vite-plugin-repo-api.js`）读 `tenant/<id>/wiki/assets/index.jsonl` 全部条目；前端按 `context_before + context_after + ocr_text` 三段并集做字面匹配
- 命中后结果卡片只露：缩略 alt + cloud_url + 来自哪个 wiki page；**不展开 ocr_text 全文**（避免污染搜索结果，长 OCR 文本用展开按钮才显示）
- 命中 vs 未命中均不写 heat（资产命中不算 query-page-view）

---

## 8. Changelog

- **2026-04-27 v0.1**（ADR-024 落地）：v0 占位 spec → v0.1 落地 spec。新增 §5 数据模型（`tenant/<id>/wiki/assets/index.jsonl` 14 字段 + 5 status 枚举）、§6 Stage A 处理流程（6 步骤 + 4 条 opt-in gate 具体化）、§7 召回行为（D-asset 二级路 + 不展开 ocr_text）。涟漪：`PRINCIPLES.md` P14a 落点段补 3 子 bullet（落点 / 集成点 / 失败策略）+ TBD-9 quote 升级；`schema/runtime-params.md §1.8` 新增 5 参数（#32-36）；`schema/model-routing.md` §1 新增 `vision-light` 行（占位 `deepseek-vl-flash`，64000 context_window）；`schema/workflows/ingest.md §2.A` 新增 Stage A 触发段；`ARCHITECTURE.md` ADR-024 立档 + 模块状态表追加 `asset-pipeline.mjs` / `kdocs-uploader.mjs` 2 行。
- **2026-04-25 v0**：立档。定义 M3 POC 图片清单、未来 `raw/assets/` 目录结构、wiki 引用规则与视觉处理 opt-in 门槛。

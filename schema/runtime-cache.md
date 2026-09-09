# Runtime Cache — 运行时索引缓存层（占位 slot，M1 不实施）

> **地位**：未来 wiki 规模扩大后，为 query / lint / 关系图遍历提供"不每次扫全库"的索引缓存层。
> **当前状态**：**占位 slot，M1 不实施**。规格先钉住命名 / 位置 / 字段契约，真建时按图施工避免盲目抄外部方案。
> **读者**：未来实施者（自己或接手的工程师）。
> **原则追溯**：P1（heat 需要低成本读取）、P13（主搜 / 深搜分层依赖索引）、ADR-001（不一口气复制外部方案）、ADR-002（预留可迁移性，缓存位置不绑死）。
> **触发动作**：满足 §2 任一条件时，起 ADR-010 把本文从"占位"升"正式 schema"，并起脚本落地。

---

## 1. 设计意图

### 1.1 为什么需要

当前（M1 POC 2 页）每次 query / lint 都 `Glob + Read` 全库跑，耗时毫秒级。但以下三种场景会撞性能墙：

| 场景 | 扫描成本 | 撞墙点 |
|------|---------|-------|
| `query.md §2` 三路召回：A 关键词 / B 标签共现 / C 双链一跳 | O(pages) 全扫 + per-page tokenize | 页数 > 100 时单次 query 秒级 |
| `lint.md §2.a/b/h` frontmatter / 双链三性 / 死链 全库扫 | O(pages × fields) | 页数 > 500 时单次 lint > 30s |
| `schema/entity-map.jsonl` 反向查询（"谁引用了 X"） | O(events) append-only 线性扫 | 关系事件 > 10000 时反查秒级 |

### 1.2 不在 workflow 层做缓存的理由

workflow（ingest / query / lint）只负责**语义逻辑**；缓存是**物理优化**。两层分离保证：
- workflow 规范不随缓存方案变化而改写（今天 JSON，明天 SQLite，workflow 描述不动）
- 小规模时可完全不建缓存，workflow 直接读 md 正确运行

---

## 2. 触发条件（满足任一则起 ADR-010 落地）

| # | 条件 | 监测点 | 当前状态 |
|---|------|-------|---------|
| 1 | wiki 页数 ≥ 100 | `lint.md §2.a` 扫描页数统计（已有） | M1 仅 2 页 |
| 2 | 单次 lint 全量运行 > 30 秒 | `wiki/log.md` lint 行的耗时字段（TBD 加） | 当前毫秒级 |
| 3 | 单次 query 端到端 > 3 秒（不含 LLM 推理） | `query.md §6` log 行新增 `latency_ms` 字段（TBD 加） | 当前毫秒级 |
| 4 | `entity-map.jsonl` 行数 ≥ 10000 | `lint.md §2.b` 事件流大小统计 | 当前 < 20 行 |
| 5 | M3 采集器上线**前一个月** | 里程碑驱动（IM 增量 + clipper 会快速推高页数） | M3 未启动 |

**原则**：宁可稍晚也不提前。提前建 cache 的代价是**规格盲定**（不知道真实瓶颈在哪）+ 多一层同步负担。

---

## 3. 候选技术栈（真建时对比决策）

| 方案 | 优势 | 劣势 | 适用规模 |
|------|-----|------|---------|
| **A. JSON 多文件**（老板版路线：`files.json` / `build_status.json` / `last_visit.json` / `links.json`） | 零依赖；人类可读；git 友好 | 大文件加载慢；无索引；并发写易冲突 | 100-1000 页 |
| **B. SQLite 单库 + FTS5 + sqlite-vec** | 成熟；原生索引；支持全文 / 向量 / 关系图 JOIN；OpenClaw 已用 | 二进制文件 git diff 困难；需要 schema 迁移管理 | 1000+ 页 |
| **C. 专业向量 DB**（Qdrant / Weaviate） | 向量召回极快；规模化 | 部署复杂；M1-M3 过重 | M5 企业级 |
| **D. 现成工具组合**（ripgrep + yq + grep-pagerank） | 极简；Unix 哲学 | 关系图遍历弱；自定义逻辑要 bash/awk | 50-200 页临时方案 |

**初步倾向**：
- 触发条件 #1/#2（中等规模）→ **方案 B（SQLite）**，与 OpenClaw 内存栈一致，经验可迁移
- 跳过方案 A（老板版）原因：4 文件 JSON 是历史包袱（2022 年之前的选型），**我们不应该重走这条路**
- 方案 C 留给 M5 企业级

**最终选型时机**：触发条件命中后，先起 ADR-010 讨论，不在本文预先定死。

---

## 4. 规格预埋（真建时按图施工）

### 4.1 命名与位置

```
~/projects/llm-wiki/
├── wiki/
├── schema/
├── cache/                     # ← 新增根级目录，与 raw/ / wiki/ / schema/ 同级
│   ├── README.md              # 缓存说明 + 再生命令
│   ├── .gitignore             # cache/ 内容按方案 A 全 commit / 方案 B 仅 commit schema
│   └── {实施方案决定具体文件}
```

**不放在 `schema/`**：`schema/` 是**人 + LLM 共定的规则**，`cache/` 是**派生产物**（可从 raw+wiki 重建），性质不同。

**不放在 `wiki/`**：`wiki/` 归 LLM 写的**知识内容**，cache 是**索引**。

### 4.2 核心字段契约（无论哪种技术栈都要有）

| 逻辑表 | 用途 | 必需字段 | 消费点 |
|-------|------|---------|-------|
| `pages` | 页注册表 | `path` / `title` / `category` / `type` / `heat` / `depth` / `last_accessed` / `content_hash` / `updated_at` | query §2 召回 / lint §2.a 校验 |
| `chunks` | 段落级分块缓存 | `page_path` / `chunk_id` / `anchor` / `tokens` / `embedding`（可选）| query §4.a 段落引用 / lint §2.i chunk-manifest |
| `links` | 双链图（live view） | `from_path` / `to_path` / `rel_type` / `latest_event_ts` | query §2 C 路双链一跳 |
| `access_log` | 访问时间戳流 | `page_path` / `ts` / `proposer_id` / `query_id` | heat 重算 / st_atime 追踪 |
| `lint_status` | 每页 lint 缓存 | `page_path` / `last_lint_ts` / `issues_jsonl` | lint 增量跑（只查 hash 变了的页） |

**POC 数据源（ADR-016 / M2.4.c）**：`access_log` 在 cache 层未建起之前，**数据源即 `wiki/log.md` 的 `query-page-view` 行**（`change_type: query-page-view`，由 `vite-plugin-repo-api.js` 的 `POST /__api/wiki/heat` 端点每次写入）。字段映射：`ts` ← 行首时间戳 / `page_path` ← `page-view:{path}` 段 / `proposer_id + query_id` ← `query_id:{ts}-{prefix 6}-{hash 8}`（中段 6 位 prefix 可反查原始 `proposer_id`）。ADR-010 落地时从 log.md 历史行重建首份 `access_log`，切换后 log.md 仍保留作为审计源，cache 为派生。

### 4.3 再生契约（crucial）

**cache 必须是纯派生产物**：任何时刻删除 `cache/` 整个目录，重跑 `tools/cache/rebuild.py` 能 100% 重建出一致状态。否则 cache 就变成了 raw 之外的第四层真相来源（违反 ADR-002 的可迁移性）。

**实现硬约束**：
- 所有 write 必须同时更新 cache 与 source of truth（raw/wiki/schema）
- source of truth 永远是权威；cache 冲突时以 SoT 为准并报警
- 迁移到云端时（ADR-002 M4）只迁 SoT，云端重建 cache

### 4.4 与老板版 json_data/ 的对应映射（⚠️ 实测发现两个垃圾陷阱，**降级为反面教材**）

**2026-04-20 补充实测分析**（Explore subagent 读完老板版 4000+ 页实际运行状态后发现）：

| 老板 `json_data/` | 我方逻辑表 | 实际状态 | 结论 |
|------------------|-----------|---------|------|
| `files.json` | `pages` | ✅ 正常运行 | 结构可参考（KDocs 元数据部分剥除） |
| `build_status.json` | `lint_status` + `pages.confidence`（可选） | ⚠️ **`linked=True` 数量 = 0 / 总 3633**，`compile.py --link` 从未跑通 | **confidence 算法的建联输入项全缺**，公式虽漂亮但实际跑不起来；不要抄 |
| `last_visit.json` | `access_log` | ⚠️ **被 cron 批扫污染**：15322 条访问里单分钟峰值 2632 全是 `sync_visit_from_fs.py` 自己扫 `st_atime` 造的，不是真人浏览 | 数据结构 `{page_path: [{ts, seq}]}` 表面可借鉴，但**输入源必须改**：不能用 `st_atime`，改用 query workflow 显式写入（带 `proposer_id` + `query_id`） |
| `links.json` | `links` | ⚠️ 建联未跑通 → 实际大部分是空连接 | 我们用 `entity-map.jsonl` event stream + materialized view 双份，设计更健壮，不抄他 |

**关键教训 → 我们的设计自带免疫**：
- `access_log` schema 强制 `query_id` + `proposer_id` 字段 → cron 批扫没有 query_id，**无法污染**。老板版没定这个字段所以任何 `st_atime` 变化都会被计入。
- `lint_status` 与 `pages.confidence` 拆开 → confidence 不以 access 热度为唯一输入，lint 垮了不影响 heat 计算。老板版把 "extracted / linked / confidence" 耦合在同一个 pipeline，一环断链全盘废。
- Heat / confidence 的输入源硬挂 query.md §4.c（去重窗 + 显式 `proposer_id`）→ 无"OS 旁路采集"陷阱。

**反面教材价值**：保留本节不是为了抄，是为了**避开两个已证实的坑**。ADR-010 落地脚本时，checklist 第一条就是"access_log 拒收无 query_id 的写入；confidence 拒绝单一热度输入"。

---

## 5. 不实施理由（M1 封印）

1. **规模未到**：M1 仅 2 页，建了也测不出意义；规格易盲定
2. **瓶颈未显现**：不知道真实 query 慢在召回还是慢在 parse，老板版结构是针对他的瓶颈
3. **技术栈可能跳代**：我们自家 OpenClaw 已用 SQLite FTS5+sqlite-vec，M3+ 到量后直接上 SQLite 比 JSON 更合理
4. **违反 ADR-001**：一口气复制老板 json_data 四件套就是"一口气复制现成框架"
5. **ADR-009 平行教训**：lint 脚本化也是先立规划后实施，等触发条件

---

## 6. 待补（实施时必填）

- [ ] 选定技术栈（方案 A/B/C/D），起 ADR-010
- [ ] 定 `cache/` 目录具体文件清单
- [ ] 定再生脚本入口（如 `tools/cache/rebuild.py`）
- [ ] 定增量更新策略（ingest/query/lint 各自的 hook 点）
- [ ] 定迁移路径（与 ADR-002 M4 云端迁移对齐）
- [ ] deployment-config.md 新增领域 #10 "运行时索引缓存"指向本文（触发后再加）

---

## 7. 关联

- **ADR-001**：不一口气复制现成框架（老板 json_data 四件套）
- **ADR-002**：路径抽象，cache 位置不绑死本地
- **ADR-009**：lint 脚本化（同"立档不实施"格式，本文遵循）
- **PRINCIPLES P1 / P13**：heat / 主搜深搜分层
- **schema/entity-map.jsonl**：事件流真相来源，cache 派生其 live view
- **schema/workflows/lint.md §2.i**：chunk-manifest.jsonl 是 chunks 表的前身

---

## Changelog

- **2026-04-22 v0.2**（ADR-016 / M2.4.c 落地涟漪）：§4.2 `access_log` 行下方追加"POC 数据源"段 —— 正式 cache 层未建前，`access_log` 的事实来源即 `wiki/log.md` 的 `query-page-view` 行（由 `vite-plugin-repo-api.js` `POST /__api/wiki/heat` 产出），字段映射 `ts` / `page_path` / `proposer_id+query_id` 从 log 行直解。ADR-010 落地时从 log.md 历史行重建首份 `access_log`；log.md 仍保留作为审计源，cache 为派生。**未改字段契约与反面教材段**。
- **2026-04-20 v0.1**（实测分析修订）：§4.4 从"参考映射"降级为"**反面教材**"。基于老板版 4000+ 页实际运行状态扫描发现两个垃圾陷阱：(a) `build_status.json` 里 `linked=True / 3633` = 0 —— `compile.py --link` 从未跑通，confidence 公式的建联输入项全缺；(b) `last_visit.json` 被 `sync_visit_from_fs.py` cron 批扫 `st_atime` 污染，15322 条访问单分钟峰值 2632 全是自己的假数据。关键教训落为本节"自带免疫"清单：我方 `access_log` 强制 `query_id` + `proposer_id` 字段（cron 写不进）；`lint_status` 与 `confidence` 拆开（pipeline 一环断不影响全盘）；Heat 输入源硬挂 `query.md §4.c`（无 OS 旁路陷阱）。ADR-010 落地 checklist 第一条："access_log 拒收无 query_id 的写入；confidence 拒绝单一热度输入"。
- **2026-04-20 v0**：立档，占位 slot。由老板版 `llm-wiki_副本4/json_data/` 分析驱动 —— 该设计在 4105 页规模下确有意义，但 M1 POC 阶段（2 页）不实施，规格先钉住避免未来盲抄。

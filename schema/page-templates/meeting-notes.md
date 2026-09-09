# Template: meeting-notes（会议纪要事件页）

> **category**: event
> **type**: meeting-notes
> **推荐 depth**: 2
> **适用**：内部会议纪要、跨团队 / 跨公司交流会议、客户访谈、项目复盘会。每场会议一页。
> **冷归档策略**：会议日期（`published_at`）90 天后自动迁入 `wiki/cold/`，被 query 命中或 action_items 未关闭时回暖（P1、P13）。
> **可见性默认**：`team`（内部会议默认团队可见）；**跨公司会议含 NDA / 敏感商务** → `confidential`；**客户访谈含个人信息** → `confidential`。
> **原则追溯**：P1 (heat)、P5 (source_raw)、P6 (命名)、P10 (visibility 多档)、P12 (related)、P13 (冷归档)
> **权威关系**：本文仅作**示例骨架**；frontmatter 字段规范的 single source of truth 是 `AGENTS.md §4`，冲突以 §4 为准。模板漂移由 `lint.md §2.a` 检测。

---

## Frontmatter 骨架

```yaml
---
title: {YYYY-MM-DD}-{会议主题}                  # 例：2026-04-01-高通移动端侧AI交流
category: event
type: meeting-notes
type_proposal: false
tags: [{议题关键词}, {对方公司或部门}, ...]      # 例：[移动端AI, 高通, 跨公司交流]
depth: 2
heat: 0
last_accessed: YYYY-MM-DD
published_at: YYYY-MM-DD                      # 会议召开日期（event 类专属）
visibility: team                              # 跨公司含 NDA / 客户隐私 → confidential
review_required_reasons: []
related:
  - [[{相关产品或方案页}]]
  - [[{后续 decision-log 或 action 跟进页}]]
source_raw:
  - raw/{path}
vocab_normalized: false
last_model_tier: light                        # 纪要结构清晰，light tier 摘要够用
---
```

## 页面结构（建议章节，严格次序）

1. **会议信息** — 时间 / 地点（含线上）/ 形式（线下 / 视频 / 电话）/ 与会方（按公司或部门列）
2. **议题与背景** — 这场会议为什么开 + 上下文（关联前序方案或决策）
3. **关键讨论点** — 3-7 条要点，每条一句话；**忠实记录，不替双方"润色"**
4. **决议 / 行动项** — `[ ] {action} (owner: {人}, due: {YYYY-MM-DD})` 格式；**没有决议就明写"无决议"**
5. **待跟进 / 待验证项** — 当场未决但需要后续跟进的事
6. **原始记录** — raw 完整路径（录音链接、原始纪要稿）

## Lint 规则（针对本 type）

- `title` 命名格式 `{YYYY-MM-DD}-{会议主题}`（P6）；日期必须能在正文"会议信息"段对上
- `published_at` 必填（本 type 特有，与会议日期一致）；缺失或与 title 日期不符 → lint 标 `broken`
- "决议 / 行动项"段落使用 markdown task-list 语法（`- [ ]` / `- [x]`），便于后续工具扫描未关闭项
- 行动项 `due` 日期到期前 7 天 → lint 标 `action-item-due-soon`（参考 `runtime-params.md`）
- 跨公司会议（tags 含外部公司名）默认 `visibility: confidential`，写成 `team` 时 lint 强提示作者复核 NDA（P10）
- 90 天后未被双链/查询命中 → 自动迁入 `wiki/cold/`（P13），但 action_items 未关闭时**强制回暖保留**

## 使用提示

- 与 decision-log 边界：**meeting-notes** 是会议过程的事实记录（谁说了什么、决议是什么）；**decision-log** 是单点决策的来龙去脉。会议中的关键决议双链到对应 decision-log，让两者互为补充
- 与 market-digest 边界：market-digest 是**第三方报告解读**，meeting-notes 是**会议本身**；客户访谈走 meeting-notes（即使产出可能很像 voc），不要套 market-digest
- ingest 时：light tier 抽"会议信息 / 关键讨论点 / 决议"足够；**不要让 LLM 替作者补全决议**（会议没决议就是没决议，强写决议会扭曲事实，P11）
- 跨公司会议附件（PPT / 录音）按 `schema/assets.md` 处理，不直接嵌入页内
- 周期性例会（如周会）建议**不**用 meeting-notes 单独建页，改用周报（weekly-note 走另一个 type 提案）汇总，避免 wiki 被例会条目淹没

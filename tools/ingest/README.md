# 入库工具

raw-scan.mjs 只读扫描原始材料，报告字段是否齐全。
run.mjs 是确定性入库器，支持 market-digest、meeting-notes 与 product-spec；默认预演，加 --yes 才写知识页和日志，不调用模型。
deepseek-run.mjs 使用自备 DEEPSEEK_API_KEY 调用模型；先阅读该脚本参数与仓库配置。
draft.mjs 用于提案草稿流程。

公开仓库默认只有 tenant/demo 的虚构资料，运行代码前请检查目标与配置。

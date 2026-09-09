# LLM Wiki

通用知识能力包的公开源码快照，提供本地浏览、搜索、关系图、资料入库、提案审核与规则维护。

此版本使用新建的“星港工作室”虚构演示数据。原项目的企业知识、原始资料、租户数据、研究记录和 Git 历史均不在本仓库。

## 本地运行

需要 Node.js 20+。

~~~sh
cd frontend
npm install
npm run dev
~~~

打开终端给出的本地地址。默认仅监听 127.0.0.1。前端角色切换用于演示，不是账号认证，请勿直接作为公网企业服务部署。

npm run build 检查前端能否打包；完整读盘接口由开发服务提供，静态产物不包含后端 API。

## 使用自己的资料

从 tenant/demo 的虚构数据了解结构。根 tenant.md 指定默认租户，通用工作流程位于 schema/workflows。真实模型入库需自行配置 DEEPSEEK_API_KEY；本次公开验证不使用任何私人模型凭据。

普通浏览、搜索、关系图不需要模型 Key。工具入口：
- tools/ingest/raw-scan.mjs：检查新资料
- tools/ingest/run.mjs：资料入库
- tools/lint/rebuild-chunk-manifest.mjs：重建索引

请保留资料来源和人工审核步骤。MIT 许可证；依赖遵循各自许可。

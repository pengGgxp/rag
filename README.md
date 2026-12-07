# RAG Knowledge Workspace

一个以知识库为中心、支持用户管理 MCP 和 Skill 的 Agent 平台：

```text
Docker Compose → 创建知识库 → 上传文档 → 异步解析 → 1024 维向量化 → 混合检索
```

## 本地运行

要求：

- Docker Desktop
- Docker Compose

启动：

```bash
docker compose up --build
```

打开：

- Web：<http://localhost:3000>
- API 文档：<http://localhost:8000/docs>
- RustFS 控制台：<http://localhost:9001>

停止：

```bash
docker compose down
```

## 当前实现

- Next.js + TypeScript Web 工作台
- FastAPI 模块化单体 API
- PostgreSQL + pgvector 镜像
- Redis + Celery 异步任务
- RustFS S3 兼容对象存储
- Alembic 数据库迁移
- PDF、DOCX、Markdown、TXT、HTML、CSV、XLSX 文本解析
- 文件 hash 去重
- 文档上传、对象存储、解析和 Job 状态
- 确定性文本分块，保留字符偏移和标题路径
- 可查看文档 chunks
- 带 `trace_id` 的知识库混合检索（PostgreSQL 全文检索 + BM25 + pgvector cosine + RRF）
- 持久化检索 Trace，可按 `trace_id` 复盘查询、召回方式和排序结果
- 基于证据阈值的问答接口，返回拒答状态、原因和可定位引用
- OpenAI-compatible 云端 Embedding 适配器，当前默认维度为 1024
- OpenAI-compatible LLM 适配器（配置 `LLM_BASE_URL`、`LLM_API_KEY`、`LLM_MODEL` 后启用问答生成）
- LangGraph 受控 ReAct Agent，可按需调用知识库检索工具并继续检索
- 用户管理的 MCP 连接、逐工具授权和会话级扩展选择
- 多文件 Skill 文件夹/ZIP 导入、文件管理、完整 ZIP 导出及 Agent 渐进加载
- 文档向量化任务、失败状态、重试和手动重建索引
- 健康检查、结构化错误状态和基础 CORS
- 支付 FM 积分充值、本人订单、验签通知和幂等到账（默认关闭，待配置商户及售价）

## Agent 扩展配置

认证 MCP 的请求头使用独立密钥加密保存。首次使用前生成并持久化到本地 `.env`：

```powershell
docker compose run --rm --no-deps -v "${PWD}:/workspace" api python /workspace/tools/configure_mcp.py
docker compose up -d api
```

安全备份 `.env` 中的 `MCP_CREDENTIAL_KEY`；不要提交或随意替换，丢失后已有 MCP 凭据无法恢复。
未配置认证头的连接不依赖加密密钥。

MCP 默认禁止连接内网和回环地址。管理员需要接入可信内网服务时，可在
`MCP_ALLOWED_PRIVATE_HOSTS` 中设置逗号分隔的精确主机名，并重新创建 API 容器。
不要对普通用户开放该配置。连接和工具授权只属于当前工作区中的本人。

## 当前边界

- 尚未引入 Rerank；Agent 可以自主多步检索。
- MCP 支持远程 Streamable HTTP 和 SSE 工具，不支持任意 stdio、MCP OAuth、resources/prompts。
- Skill 支持 SKILL.md 和 references/scripts/assets 等附属文件，Agent 可按需读取 UTF-8 文本。
  平台及个人包中的 Linux Python、Node.js、Shell 脚本可由 Agent 在现有云电脑中按只读挂载执行；
  Windows 脚本和程序仅随包保留，不声明可在 Linux 云电脑执行。图片、二进制和 ZIP/TAR 不自动解析或解压。
- MCP 授权可能允许外部写入，当前不提供逐次操作审批，也不自动重试外部操作。
- 充值只处理入账；平台管理员可在账号设置中维护内部计量规则，用户端只看到余额和使用量。
  当前模型按输入/输出 Token 计量，Embedding 按输入 Token 计量，阿里云 DocMind 按解析页数计量；
  MCP 和 Skill 不单独收费。尚不支持主动查单、退款、订阅和发票。

## 积分充值配置

参考 `.env.example` 的 `ZHIFUX_*` 和 `RECHARGE_PACKAGES_JSON`，填写真实商户信息、
已开通的支付方式及确认后的充值档位。不能使用商户登录页作为 API 根地址。
生产接入还需配置 `API_PUBLIC_URL` 和 `FRONTEND_URL` 为公网 HTTPS 地址。
回调为 `/payments/zhifux/notify`，仅服务端验签成功后到账。
未配置时界面显示“暂未开放充值”，不提供模拟付款；所有客户的直接加积分接口已关闭。
本地 Docker 代码可验证订单和签名逻辑，真实支付还必须完成公网回调联调。

## 相关文档

- [产品功能基线](./RAG_PLATFORM_FEATURE_BASELINE.md)
- [UI/UX 规范](./docs/ui-ux-spec.md)
- [设计系统规范](./docs/design-system.md)
- [产品信息架构](./docs/information-architecture.md)
- [后端目录与模块归属](./docs/backend-architecture.md)
- [项目执行规则](./AGENTS.md)
- [技术决策记录](./docs/adr/0001-technology-baseline.md)
- [CI/CD 与生产发布唯一流程](./docs/ci-cd.md)
- [Agent 扩展边界与验收](./docs/agent-extensions-acceptance.md)
- [多文件 Skill 设计与验收](./docs/skill-bundles-acceptance.md)
- [支付 FM 积分充值与验收](./docs/recharge-acceptance.md)

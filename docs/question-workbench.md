# Question workbench: independent plugin and retired legacy bridge

> 2026-12-08 架构更新：题库已拆为独立插件（Skill + CLI）运行，不再属于知库
> 内置业务。知库后端的旧站桥接（登录回跳、一次性登录码、服务端会话校验和
> 引用来源查询）已经删除，不再保留任何运行时兼容端点。插件自身的部署、权限
> 和题目数据由独立插件环境负责。

## 当前契约（2026-12-08）

- 知库不再提供 `/question-workbench/*` 端点：`authorize`、`exchange`、
  `introspect` 和 `source` 都已随旧站桥接删除。站点管理中不再有题目工作台
  登录开关，账号也不再持有 `question_workbench_version`、
  `question_workbench_enabled` 或 `legacy_resource_prefix` 字段。
- 题库已改为独立插件（Skill + CLI），插件源码在
  [`plugins/question-workbench/`](../plugins/question-workbench/README.md)。
  插件不通过知库后端桥接登录、读取会话或查询来源；知库也不再为插件签发
  登录码或工具授权。
- 发布配置不再生成、迁移或挂载 `.env.question-workbench`，也不向 API、
  Worker、Preview 或其他服务下发 `QUESTION_WORKBENCH_URL`、
  `QUESTION_WORKBENCH_SECRET`、`QUESTION_WORKBENCH_API_URL`。历史服务器
  `app.env` 中残留的这三个键会在生成 release 配置时被剥离，原服务器文件
  保持不动；compose 校验和健康检查不再接受重新引入桥接配置。
- 发布健康检查不再探测旧站桥接，也不再输出 `question_workbench` 字段；
  `/opt/zhiku/bin/health --require-question-workbench` 已移除。其他健康检查
  （API、Web、资源库、结算、Preview、Redis、对象存储、Worker）不变。
- 仓库内的旧站专用 Compose 覆盖模板
  `scripts/question-workbench.compose.yml` 已删除。服务器上的原始文件、
  release 内的 `legacy-config/`、`legacy-running/` 以及
  `/data1/rag-releases/` 历史归档只作为只读证据保留，发布流程不复制到
  活跃配置、不删除既有归档。
- 旧站是否继续在线、何时下线不属于本契约；旧站可用性不能被当作知库核心
  发布完成的证据。

### 破坏性迁移与部署后果

后端迁移 `0084_remove_question_workbench` 会删除
`authentication_flows` 中 `purpose='question_workbench'` 的记录、
`question_workbench_grants` 表、`conversations.question_workbench` 列，以及
用户的 `question_workbench_version`、`question_workbench_enabled`、
`legacy_resource_prefix` 列。该迁移带
`RESTORE_BACKUP_REQUIRED = True` 标记，且没有可执行 downgrade；回滚必须恢复
迁移前的数据库备份，不能只回滚应用镜像。

- 首次包含该迁移的发布按实际数据库 `current -> head` 判定为
  `restore-backup-required`：即使发布清单默认是自动回滚，部署器也不会自动
  把应用切回旧 release。
- 该迁移已经应用后，后续普通增量迁移的回滚目标仍包含该迁移时，迁移标记
  本身不再阻止应用回滚；实际是否自动回滚仍由部署时的数据库状态和回滚后
  健康检查决定，不会把所有未来发布永久变成恢复备份要求。
- 显式指定的 `restore-backup-required` 永不被放宽；部署证据记录本次实际
  策略及其来源（manifest 或迁移标记）。
- 部署后旧站的新登录会失败（`authorize`/`exchange` 端点已不存在），旧站
  既有会话无法再通过 `introspect` 校验，历史来源链接也无法再通过 `source`
  解析知库来源。旧站自己的题目、答卷和业务数据不在知库数据库中，该迁移
  不删除旧站数据；本次变更也没有启停或修改旧站。

### #171 本地验收与交付边界

- 独立插件源码在 [`plugins/question-workbench/`](../plugins/question-workbench/README.md)。
  ZIP 和同版本验证报告分别由插件打包、验收脚本生成至 `output/`。最终包包含 21 个源码、测试及文档条目，
  不含运行数据；两次构建的 SHA-256 一致，与报告记录一致。
- ZIP 解包后通过 CLI 和测试烟测；知库的单包与批量 ZIP 解析得到同一个 Skill。最终报告 8 项通过、
  0 项失败、1 项跳过（Word COM）。插件在本地隔离 Linux 容器中 69 项测试通过；Windows 默认解释器中
  68 项通过、1 项可选交叉校验跳过，另以带 `python-docx` 的解释器解析导出文件成功。
- 部署脚本与后端桥接删除的最终隔离测试结果以本次任务报告为准；未执行的
  真实服务器部署和旧站操作不在本地验收范围内。
- 知库网页上传导入、真实云电脑和 ALB 预览链路、OSS 写入与跨重启持久化、WPS/LibreOffice
  打开导出文件尚未验收。本次未提交、推送、部署或切换流量，未修改旧独立站及其数据。

## 历史记录（内置接入时期）

Task 2026-11-03: make workbench access opt-in per user through site administration.
Add a versioned, audited user entitlement (default disabled); enforce it for login,
session introspection, consent, conversation selection and each model tool call.
Move the launch link from the account menu to product navigation for eligible
users. Preserve private question data and existing billing; retain user consent
for model writes. Verify admin-only changes, conflicts, revocation/re-enable,
session expiry, tool exclusion, backend regressions and responsive UI/build.
No independent model pricing, workbench business pages or new role system.

Access implementation: `PUT /site/admin/users/{id}/question-workbench` with
`enabled` and current `version`; edits are site-admin-only, versioned and audited.
Migration `0046_workbench_access` defaults all accounts to disabled. Enabling does
not bypass the user's model-write consent. Disabling clears consent in all their
workspaces and invalidates existing workbench identities/delegations; re-enabling
does not revive old sessions or consent. Questions, papers and billing are retained.

Validation: 11 connector/site administration checks and 75 conversation/Agent/
stream/context checks passed. A fresh pgvector PostgreSQL database migrated from
zero to head, and concurrent changes produced one success and one 409. Frontend
production build passed. Local browser verified the administrator switch and
eligible sidebar entry, with no account menu item; screenshots are in ignored output.

Administrator-access release deployed on 2026-11-03 at commit `f04e48c`.
API/Web images built successfully; the image-isolated connector and administrator
suite passed all 11 checks. Migration `0046_workbench_access` completed, and
pre/post-migration model prices, existing user fields, balances, ledger and consent
rows matched. Other service container IDs and both deployment environment files
remained unchanged. Backups and rollback images are recorded under
`/data1/rag-releases/qw-access-20261103`; the original request pause was restored.

Live synthetic-account acceptance verified default denial, no self-assignment,
administrator assignment, stale-version 409, real tool injection and Skill loading,
public HTTPS single sign-on, revocation of existing sessions/tools, and continued
invalidation after re-enabling. Test entitlements, sessions and temporary site-admin
access were removed afterward. No paid model or OCR call was made for this release.
Local browser layouts were inspected at 1440/700/390px. Existing accounts, including
administrators, start disabled; a site administrator explicitly enables each intended
user under Users -> User details -> Feature permissions -> Question workbench.

The approved app lives in E:/project/question-workbench. RAG retains document
permissions, model orchestration and billing; question/paper data stays in the new
app's separate database. No old education project is imported or deployed.

Implement a fixed first-party app bridge: one-use login codes, server-side session
introspection, explicit user/workspace grants and per-conversation selection. Tools
never accept owner IDs, secrets or arbitrary endpoints. No deletion tools. Login
codes expire in 60 seconds; tool delegations expire in 60 seconds. Existing account,
workspace, CSRF and model billing semantics remain in force.

Acceptance: private questions -> paper snapshots -> real DOCX/PDF; safe login and
revocation; visible ordered activities; refresh and slash/picker selection; isolated
tests, PostgreSQL migrations, responsive screenshots and real-model verification.
Keep the task open until unverified evidence is explicitly resolved.

Deployment authorized on 2026-11-03 at `https://q.str1ct.top`, superseding the
local-only delivery boundary. Inspect active container Compose labels, back up the
live database/source/configuration/images, deploy the standalone workbench and
update only RAG API/Web plus the connector migration. The bridge override uses a
dedicated connection secret. Preserve prices, balances, existing grants and RAG
data services; record actual online acceptance before declaring completion.

UI follow-up (2026-11-03): remove browser-default link underlines inside the
conversation extension picker. Keep link color, keyboard focus and selection
behavior. Verify the computed link style in the running local chat; do not change
document citations or the workbench authorization flow.

Local verification on 2026-11-02: full backend regression 694 passed / 49 skipped;
final connector and Agent checks 30 passed. A real model loaded the authoring Skill,
retrieved a synthetic source, saved two sourced questions, assembled a paper and
completed a downloadable DOCX. Lost creation responses are reconciled by querying
the original operation result, without repeating a write. Detailed evidence and
remaining desktop Word/WPS and interruption limits are recorded in the independent
app's docs/verification-QW1.md. That verification was local.

Online release on 2026-11-03: `https://q.str1ct.top` is live with a dedicated
database, file volume and export Worker. RAG migrated to
`0045_question_workbench`; only API/Web were recreated. Existing Worker, database,
Redis, MinIO and executor container IDs and the original `.env` stayed unchanged.
Pre/post-migration snapshots of prices, workspaces, balances, ledger and chat
content matched. Backups and rollback images are recorded under
`/data1/rag-releases/qw1-20261103`. The original request pause state was restored.

Image-isolated regression: 66 RAG checks passed; 14 workbench checks passed with
2 skipped; independent local PostgreSQL migration/concurrency checks: 2 passed.
Both production Web images built successfully. A dedicated synthetic account used
normal signup credit and normal billing with `deepseek-flash`, actually loading
the Skill, saving a question, creating a paper and exporting Word. Public HTTPS
SSO, secure cookies, authenticated Word/PDF downloads and anonymous 401 passed.
Browser navigation in both directions and 1440/700/390px list layouts were checked;
the downloaded Chinese PDF was rendered and inspected. No OCR or private user
content was used. Full evidence and desktop Word/WPS and online scenario limits
remain in the independent app's verification document.

# 题库工作台插件

面向教师的独立题库工作台：**题目 CRUD + 关键词检索 + 不可变试卷快照 + DOCX 导出**。
源码、CLI、Web 页面、`SKILL.md` 和运行数据都在同一个插件目录内，可作为 Skill ZIP
导入知库，也可在任意有 Python 的机器上直接运行。

- **零第三方运行时依赖**：只用 Python 标准库（HTTP、JSON、ZIP/OOXML、文件锁）；
- **两种入口**：浏览器页面给用户操作；CLI/HTTP JSON API 给 Agent 与脚本；
- **版本控制**：更新/删除题目必须带预期版本，过期写入返回 409；
- **幂等**：创建/更新/删除/组卷支持幂等键，重试不会重复写入；
- **不可变试卷**：组卷时复制题目快照，之后改题、删题不影响已生成试卷；
- **DOCX 导出**：标准库直接生成 OOXML，**不需要 `python-docx`**；缺少该依赖时导出
  也不受影响（本插件不采用依赖 python-docx 的模板方案）；
- **简单存储**：`commits/` 下的不可变提交链 + `papers/*.json` 快照，无外部数据库；
  每条提交带校验和与父提交引用，失败不会静默覆盖。

## 目录结构

```text
question-workbench/
├── SKILL.md                 # 模型入口：云电脑启动流程、CLI 示例、限制、错误处理
├── README.md
├── app/
│   ├── core.py              # 领域逻辑、检索引擎、幂等、试卷快照、存储编排
│   ├── journal.py           # 不可变提交链：写入新文件、校验父链、拒绝分叉
│   ├── docx_export.py       # 标准库 OOXML DOCX 生成
│   ├── cli.py               # CLI JSON 接口
│   ├── server.py            # HTTP 页面与 JSON API
│   └── web/                 # 原生 HTML/CSS/JS 单页
├── scripts/
│   ├── package.ps1          # 可复现打包到 output/question-workbench-plugin.zip
│   ├── verify_package.py    # 按平台 Skill ZIP 规则校验包结构
│   └── build_verification.py# 本地验证脚本，生成 verification JSON
├── docs/
│   └── verification.md      # 本地验证记录（仅本地证据）
├── tests/                   # unittest：CRUD/冲突/幂等/快照/HTTP/CLI/导出/存储加固/提交链
└── data/                    # 运行时生成（不打包）
```

## 本地快速开始

要求 Python 3.10+（已在 3.11 验证；不需要安装任何包）。

```powershell
# 在本仓库根目录下从插件目录启动（Linux/macOS 用 python3，命令其余部分相同）
cd plugins/question-workbench

# 1. 启动 Web 服务（本地缺省只监听 127.0.0.1:8765）
python app/server.py --host 127.0.0.1 --port 8765

# 或者用 CLI 启动（绑定成功后输出一条 JSON 再阻塞）
python app/cli.py serve --host 127.0.0.1 --port 8765

# 2. 浏览器打开 http://127.0.0.1:8765/
```

云电脑预览场景必须监听 `0.0.0.0`（见 `SKILL.md`）；本地自用建议只监听
`127.0.0.1`，避免同一网络内其他人访问。

也可以只使用 CLI：

```powershell
python app/cli.py question create --stem "勾股定理的适用条件？" --tags 数学,几何
python app/cli.py question list --query 勾股
python app/cli.py paper create --title "期中测试" --questions q_xxx
python app/cli.py paper export p_xxx --out "期中测试.docx"
```

## CLI

所有命令输出 JSON（成功 `{"ok": true, "data": ...}`，失败
`{"ok": false, "error": {...}}`），诊断日志写 stderr。

| 命令 | 说明 |
| --- | --- |
| `health` | 状态、题目/试卷数量、存储锁模式与可写性、提交链长度、快照与索引一致性计数 |
| `serve --host --port` | 启动 HTTP 服务（前台） |
| `question create` | 新建题目；字段参数或 `--payload`（JSON / `@文件`） |
| `question list -q --tag --difficulty --limit --offset` | 关键词/标签/难度检索 |
| `question get <id>` | 查看完整题目 |
| `question update <id> --expected-version N ...` | 更新，版本不一致退出码 4 |
| `question delete <id> --expected-version N` | 删除，已生成试卷不受影响 |
| `paper create --title --questions --instructions` | 按选题顺序生成快照 |
| `paper list` / `paper get <id>` | 试卷列表 / 完整快照 |
| `paper export <id> --out --no-answers` | 导出 DOCX；`--no-answers` 导出学生版 |

退出码：`0` 成功，`2` 输入/参数错误，`3` 不存在，`4` 版本或幂等冲突，
`5` 存储/导出失败。

## HTTP API

监听地址与端口都由参数指定：本地缺省 `127.0.0.1`，云电脑预览需显式传
`--host 0.0.0.0`。页面为同源单页，未引入任何 CDN 资源。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/` | 单页工作台 |
| GET | `/api` | 接口清单 |
| GET | `/api/health` | 运行状态（同上，含 `status`/`degraded` 说明） |
| GET | `/api/questions?q=&tag=&difficulty=&limit=&offset=` | 检索 |
| POST | `/api/questions` | 新建，可带 `Idempotency-Key` 请求头 |
| GET | `/api/questions/{id}` | 完整题目 |
| PUT | `/api/questions/{id}` | 更新，body 必含 `expected_version` |
| DELETE | `/api/questions/{id}?expected_version=N` | 删除 |
| GET | `/api/papers` | 试卷列表 |
| POST | `/api/papers` | 生成快照 |
| GET | `/api/papers/{id}` | 快照正文 |
| GET | `/api/papers/{id}/docx?answers=1\|0` | 下载 DOCX |

错误统一为 `{"ok": false, "error": {"code", "message", "details"}}`；
`version_conflict` / `idempotency_conflict` 返回 409，`not_found` 返回 404。

写入校验按知库预览代理的真实转发约定设计（见插件 `app/server.py` 顶部的说明）：
浏览器写请求必须是 `application/json`，带可疑 `Origin`/`Referer` 的跨站页面会被
拒绝；不带来源头的 CLI/Agent 调用放行。页面每次写操作生成稳定 `Idempotency-Key`，
失败自动重试一次也不会重复写入。

## 数据模型

题目记录：

```json
{
  "id": "q_0123456789abcdef",
  "version": 3,
  "created_at": "2026-12-08T02:00:00Z",
  "updated_at": "2026-12-08T02:05:00Z",
  "title": "勾股定理的适用条件",
  "stem": "……",
  "answer": "……",
  "analysis": "……",
  "tags": ["数学", "几何"],
  "difficulty": 3,
  "source": "八年级数学讲义 第 12 页"
}
```

试卷快照包含生成时刻的完整题目副本、`source.question_ids`、`sha256` 与
`question_count`。读取时会重新计算哈希，文件被改动会返回 `storage_error`，
不会返回被篡改的内容。

存储策略：

- 每次写入落一条**不可变提交** `commits/<随机 ID>.json`：内容是该时刻的完整状态、
  父提交引用与内容校验和；文件以“禁止覆盖”方式创建，读取时校验整条父链并拒绝分叉，
  因此不会出现“一半新一半旧”的静默覆盖；
- 提交前先确认链头没被别人改过；链头已变就放弃本次写入并提示重新读取，不做隐式合并；
- 旧版本的 `state.json` 只作为首次启动的迁移来源：内容被抄成第一条提交后原文件
  **原样保留**，不会被改写或删除；
- 跨进程写锁位于沙箱本机临时目录，Windows `msvcrt.locking`、POSIX `fcntl.flock`；**锁不可用时
  拒绝写入**（不在无互斥的情况下覆盖他人数据），`/api/health` 会报告
  `storage_lock`、`storage_writable` 与锁不可用的原因；
- 完整试卷快照、索引与幂等收据同一 `commits/` 提交；`papers/` 仅保留兼容旧版副本；
  `/api/health` 会把快照与索引不一致的情况（孤儿快照、待回放、缺失快照）以计数和
  文件列表如实暴露，此时 `status` 为 `degraded`，不会谎报成功；
- 提交链只增不减：每条提交都保存完整状态，`commits/` 会随写入次数变大，当前没有
  自动压缩。不要手工删除里面的文件（会破坏父链校验）；要压缩就先整目录备份，再把
  题目导出到新数据目录重建。

## 数据备份与删除

- **备份**：把整个 `data/` 目录复制走即可（服务无写入时操作最稳妥）；恢复时复制回来；
- **换位置/迁移**：`--data-dir <新目录>` 或环境变量 `QW_DATA_DIR`，把 `data/` 拷过去即可；
- **删除**：删除 Skill 目录会连同 `data/` 一起删除，题目与试卷不可恢复；只想卸载
  插件请先把 `data/` 复制到工作区其他位置；
- 重新导入 ZIP 不会覆盖已有 `data/`（包内不含数据）；
- 不要手工编辑 `commits/`、`papers/` 下的文件，改题一律走 CLI/API。

## 测试

```powershell
cd plugins/question-workbench
python -m unittest discover -s tests -v
```

覆盖：创建/读取/更新版本冲突、删除、幂等重放与冲突、关键词/标签/难度检索、
试卷快照不可变与哈希、DOCX 结构与内容/可复现导出、HTTP 页面与 API、
CLI JSON 与退出码、提交链校验（父链、分叉、校验和）、旧版数据迁移、
快照与索引不一致时的报告与拒绝写入。

若本机装有 `python-docx`，会额外执行一次第三方解析交叉校验；没有则自动跳过，
不影响导出本身（导出只依赖标准库）。

## 打包

```powershell
cd plugins/question-workbench
powershell -ExecutionPolicy Bypass -File scripts\package.ps1
```

产物：`output/question-workbench-plugin.zip`（相对仓库根目录；ZIP 内根目录为
`question-workbench/`，不含 `data/`、`__pycache__` 等运行产物）。脚本使用固定时间戳
与排序后的文件列表，结果可复现；随后调用 `scripts/verify_package.py` 按知库
Skill 导入规则检查路径、大小、`SKILL.md` 前言和源码可编译性。

`scripts/build_verification.py` 可重新生成本地验证报告（测试、CLI、HTTP、前端渲染、
DOCX、包校验与解压后冒烟；Windows 上可用 Word COM 打开校验）：

```powershell
python scripts/build_verification.py `
  --zip ../../output/question-workbench-plugin.zip `
  --out ../../output/question-workbench-plugin-verification.json
```

所有可选项（`--docx-python`、`--backend-python`/`--backend-root`、`--chrome`）缺省时
对应检查记为跳过，不会伪造通过。

## 设计取舍与限制

- 面向单教师、数百到数千题，采用单文件状态整体写入；不是高并发服务；
- 检索是字面匹配，不是语义检索；需要语义时先走知识库检索；
- 仅 DOCX；排版为标题/题干/答案/解析，不支持图片、表格、公式对象；
- 无内置登录，依赖云电脑预览链接和工作区隔离；不要把链接公开分享；
- 题目内容明文保存在工作区文件中，不要写入密码/密钥/个人敏感信息；
- 幂等记录最多保留 500 条，单份试卷最多 200 题；
- 云电脑停止后服务不自动重启，数据保留，下次重新启动即可。

## 未验证事项

本仓库只提供**本地测试证据**（见 [`docs/verification.md`](docs/verification.md) 与
`output/question-workbench-plugin-verification.json`）。以下没有在真实环境验证，
不要当成已验证能力对外承诺：

- 知库页面上的真实 Skill ZIP 上传与导入（本地只在后端解析函数层面验证兼容）；
- 云电脑 `create_cloud_computer` / `run_command` / `start_preview` 的真实链路与预览域名；
- 对象存储（OSS）挂载盘上的写入、回读与跨重启持久化；
- 真实 Linux 云电脑运行时（仅在隔离 Linux 容器和 Windows 本地测试过）；
- 浏览器中的交互式点击流程（本地只做了无头渲染与 API 级验证）；
- WPS / LibreOffice 打开 DOCX、多人并发写入、跨机文件锁。

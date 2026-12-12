---
name: 题库工作台
description: 在云电脑中启动的独立题库工作台：题目增删改查、关键词检索、生成不可变试卷快照并导出 DOCX；提供 Web 页面与 JSON CLI/API，数据保存在 Skill 目录内，仅依赖 Python 标准库。
---

# 题库工作台

面向教师的轻量题库插件：把知识库中整理出的题目保存到私有题库，编辑后按选题
生成不可变试卷快照，并导出可直接打开的 DOCX。Web 页面给用户操作，JSON CLI/API
方便你在对话中批量录入和导出。

本 Skill 自带全部源码，**零第三方运行时依赖**，不需要 `pip install`。数据默认写在
插件目录的 `data/` 下（随工作区文件持久保存），不使用外部数据库，也不包含任何凭据。

## 何时使用

- 用户要把知识库中的候选题保存、整理、改答案/解析、打标签；
- 用户要按主题或标签检索题库；
- 用户要挑题组卷、生成固定版本的试卷并导出 Word；
- 用户要查看/修改已有题目（必须带版本号，避免覆盖别人的修改）。

不适用：语义检索（请先用知识库检索，再把结果保存为题目）、PDF/OCR、在线考试、
多用户权限管理。

## 启动流程（按顺序执行）

### 1. 先确认需要云电脑，并复用或创建一台

文件、命令和预览工具都要显式传 `computer_id`（只有 `get_workspace_file_link`
不需要），所以任何实际操作前必须先有一台云电脑。但云电脑按存续时间计费，
**只有用户确实要做题库任务时才启动**，普通问答不要为了“看一眼”而开机器。

1. 先调用 `list_cloud_computers`（`active_only: true`）查看当前工作区是否已有活跃
   实例；用户之前开过的实例可以按名称和 ID 找回；
2. 有活跃实例就沿用它的 `computer_id`，不要为同一个任务再建一台；
3. 确认没有可用实例时才调用 `create_cloud_computer`，`name` 用简短任务名（例如
   `"题库工作台"`），从返回中取 `computer_id`；新调用一定会新建另一台，所以不要
   在超时或结果不明时盲目重试——用 `get_cloud_computer` 查询原 ID；
4. 之后每次 `list_files`、`read_file`、`write_file`、`delete_file`、`run_command`、
   `start_preview` 都传同一个 `computer_id`；
5. `stop_preview` 只停网页，不结束计费；任务结束或用户要求停止时调用
   `end_cloud_computer`。工作区文件（含 Skill 和题库数据）不受影响。

### 2. 找到并读取本 Skill 的真实目录

Skill 就是工作区里的普通文件，不是需要安装的服务。平台在目录摘要里给出
`manifest_path`（形如 `.skills/<技能目录>/SKILL.md`）和 `directory`，用 `read_file`
（带 `computer_id`）读取当前完整说明并核对；需要搜索时用 `list_files`
（`query: "SKILL.md"`）。不要凭记忆猜目录名：导入时平台按 frontmatter 的 `name`
建目录，重名会追加后缀（例如 `题库工作台 (2)`）。

确认后的真实路径形如：

```text
/home/user/workspace/.skills/<技能目录>/
```

后面所有命令都用**这个绝对路径**，不要依赖当前工作目录。修改/删除本 Skill 用普通
文件工具（`write_file`、`apply_patch`、`delete_file`，同样要 `computer_id`），
不要用 shell 去动 `.skills/` 之外的区域。

**重复导入注意**：同名再导入会得到 `题库工作台 (2)` 这样的新目录，新目录里**没有**
原来的 `data/`，看起来就是空题库。用户想继续用已有题库时，先 `list_files` 找到带
数据的旧目录并复用；确认要迁移时，把旧目录的 `data/` 整目录复制到新目录，再说一次
数据位置。

### 3. 用 run_command 做启动前检查

不要用 `run_command` 启动网页服务（会和下一步的 `start_preview` 抢端口）。
`run_command` 只做预检、CLI 操作或生成文件：

```bash
python3 --version
python3 "/home/user/workspace/.skills/<技能目录>/app/cli.py" health
```

- 需要 Python 3.10+（云电脑通常已预装 3.11/3.12）；`python3` 不存在时报错通常是
  环境里只有 `python`，用 `python --version` 确认版本，再把后续命令的解释器换成
  `python`；仍是 2.x 说明环境不满足要求，如实告知用户；
- 预检会在本地建好数据目录；之后同一目录直接复用已有题目；
- 端口默认 `8765`，必须在 `1024-49151` 之间，且避开平台保留端口
  （2049/2375/2376/3306/5432/5900/6379/8001/8082/11211）；被占用时依次换
  `8766`、`8767`，不要结束别人的进程；
- 数据默认写在 Skill 目录的 `data/` 下。该目录是工作区文件，随工作区持久保存；
  它不是数据库，也不适合多人同时写。写入报错或用户希望换位置时，用
  `--data-dir /home/user/workspace/question-workbench-data`（或环境变量
  `QW_DATA_DIR`），并把实际路径告诉用户。

### 4. 用 start_preview 启动并托管网页服务

`start_preview` 会自己启动并托管命令，命令必须保持前台运行，不要加 `&`、`nohup`
或 `start /b`。调用参数示例：

```json
{"computer_id": "<上一步的 ID>", "command": "python3 \"/home/user/workspace/.skills/<技能目录>/app/server.py\" --host 0.0.0.0 --port 8765", "port": 8765, "name": "题库工作台"}
```

- 省略 `--data-dir` 时，服务按脚本位置把数据写到插件目录的 `data/`，不依赖当前
  工作目录；如需自定义，追加绝对路径 `--data-dir /home/user/workspace/qw-data`；
- 同一实例只允许一个预览服务；要换服务先用 `stop_preview`；
- 只把工具返回的真实预览 URL 交给用户，**不要编造 localhost 或域名**；
- 预览状态不是 `ready` 时先读错误信息再处理，不要反复盲目重试。
- 服务绑定后立即可以访问根页（远快于 25 秒），不需要等待“预热”。

### 5. 交付与收尾

- 告诉用户预览入口已打开，并说明数据保存在当前工作区（默认在 Skill 目录的 `data/`）；
- `stop_preview` 只停网页，不结束计费；会话结束、用户要求停止时再结束云电脑；
- 生成的 DOCX 如果写到 `/home/user/workspace/`，可用 `get_workspace_file_link`
  取得真实文件链接交给用户。
- 报告结果只用真实工具返回：预览地址、文件链接、`health` 数字。没有实际打开页面、
  没有实际执行过的命令，不要说“已验证”“应该没问题”。

## CLI（JSON）常用命令

所有命令输出 JSON；成功为 `{"ok": true, "data": ...}`，失败为
`{"ok": false, "error": {"code", "message", "details"}}`。退出码：0 成功、
2 输入错误、3 不存在、4 版本/幂等冲突、5 存储/导出失败。

```bash
# 下面的 <技能目录> 用第 2 步确认到的真实目录名；命令在 /home/user/workspace 下
# 通过 run_command 执行，用绝对路径不依赖当前目录。
QW="/home/user/workspace/.skills/<技能目录>/app/cli.py"

# 查看状态
python3 "$QW" health

# 新建题目（幂等键用于“保存请求丢失后重试不重复创建”）
python3 "$QW" question create \
  --title "勾股定理的适用条件" \
  --stem "勾股定理适用于哪类三角形？" \
  --answer "直角三角形" \
  --analysis "两直角边平方和等于斜边平方，a²+b²=c²。" \
  --tags 数学,几何 --difficulty 3 \
  --idempotency-key "save-20261208-001"

# 来源只写用户明确给出的出处；用户没提供就留空，不要自己编页码/书名：
python3 "$QW" question update q_0123456789abcdef --expected-version 1 \
  --source "八年级数学讲义 第 12 页"

# 检索、查看
python3 "$QW" question list --query 勾股 --limit 20
python3 "$QW" question get q_0123456789abcdef

# 更新必须带读取时的版本号；版本不一致返回 version_conflict
python3 "$QW" question update q_0123456789abcdef --expected-version 1 \
  --answer "直角三角形（斜边为最长边）"

# 删除同样带版本号；已生成的试卷快照不受影响
python3 "$QW" question delete q_0123456789abcdef --expected-version 2

# 组卷：选题按传入顺序写入快照，生成后不可修改
python3 "$QW" paper create --title "八年级数学期中测试" \
  --questions q_0123456789abcdef,q_fedcba9876543210 \
  --instructions "闭卷，60 分钟。" --idempotency-key "paper-20261208-001"

python3 "$QW" paper list
python3 "$QW" paper get p_0123456789abcdef

# 导出 DOCX（标准库生成，不依赖 python-docx）
python3 "$QW" paper export p_0123456789abcdef \
  --out "/home/user/workspace/八年级数学期中测试.docx"
# 只要试卷、不要答案：
python3 "$QW" paper export p_0123456789abcdef --no-answers \
  --out "/home/user/workspace/八年级数学期中测试-学生版.docx"
```

将长文本写入临时 JSON 再传 `--payload` 更稳妥（`@` 表示读文件）：

```bash
python3 "$QW" question create --payload @/tmp/question.json --idempotency-key q-001
python3 "$QW" paper create --payload '{"title":"小测","question_ids":["q_..."]}'
```

## Web 页面与 HTTP API

页面根路径 `/` 提供题库列表、检索、编辑、勾选组卷、下载 DOCX。API 前缀 `/api`：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 状态、题目/试卷数量、存储可写性与一致性计数 |
| GET | `/api/questions?q=&tag=&difficulty=&limit=&offset=` | 检索题目 |
| POST | `/api/questions` | 新建题目 |
| GET | `/api/questions/{id}` | 查看完整题目 |
| PUT | `/api/questions/{id}` | 更新，body 必含 `expected_version` |
| DELETE | `/api/questions/{id}?expected_version=N` | 删除 |
| GET | `/api/papers` | 试卷列表 |
| POST | `/api/papers` | 生成快照，body：`title`、`instructions`、`question_ids` |
| GET | `/api/papers/{id}` | 查看完整快照 |
| GET | `/api/papers/{id}/docx?answers=1` | 下载 DOCX；`answers=0` 不含答案 |

幂等：请求头 `Idempotency-Key`（或请求体 `idempotency_key`）与 CLI 语义一致；
相同键 + 相同内容返回第一次结果，相同键 + 不同内容返回 409。

## 数据与备份

```text
data/
├── commits/*.json  # 每次写入一条不可变提交：完整状态 + 父提交引用 + 校验和
├── papers/         # 仅兼容旧版快照；新试卷随 commits 提交
├── state.json      # 旧版本遗留文件：只在首次启动时被只读迁移，不会被改写
└── exports/        # CLI 未指定 --out 时的默认导出目录
```

- 恢复用的辅助文件也在同一目录内（可能含隐藏文件），所以备份/迁移一律**整目录
  复制**，不要只挑某一个文件；
- `commits/` 只增不减，每条提交都保存完整状态，写入次数多时目录会变大；**不要手工
  删除里面的文件**（父链会断，插件会拒绝读取）；
- **备份**：把整个 `data/` 目录复制到工作区其他位置即可（`cp -a data data-backup-20261208`，
  或让用户下载）；恢复就是把它复制回来。备份最好在服务停止或没有写入时做；
- **迁移**：连同 `data/` 一起复制到新目录，再用 `--data-dir` 指向新位置；
- **删除**：删除 Skill 目录会连同 `data/`（题目与试卷）一起删除，且不可恢复；
  只想卸载插件、保留题库时，先把 `data/` 备份到工作区其他位置；
- **不要手工编辑** `commits/`、`papers/` 下的文件；需要改题走 CLI/API；
- 试卷快照生成后固定不变；题目后来被修改/删除不影响已有试卷；
- 插件包内不包含 `data/`，重新导入 ZIP 不会覆盖已有数据（数据在 `.skills` 工作区文件中）；
- CLI 与 Web 使用沙箱本机的同一把锁，不在挂载数据目录里加锁。真实 OSS 的写入和
  回读尚未验证。提交结果不明确时保留数据，先用原幂等键核对；遇到断链、分叉或
  不完整文件时停止写入，备份整个目录后排查，不要切换空题库冒充恢复。

## 限制

- 单教师、单沙箱使用；CLI 和 Web 可在同一沙箱使用，不要用多个沙箱同时写同一
  `data/` 目录；
- 检索是字面匹配（中文子串 + 英文分词，多词为“与”关系），不是向量语义检索；
- 只支持 DOCX 导出；不生成 PDF、不支持图片/表格/页眉页脚等复杂排版；
- 无内置登录鉴权，访问控制依赖工作区隔离与预览链接，不要把预览地址公开分享给无关人员；
- 题目正文、答案、解析、标签、来源均以明文保存在工作区文件中，不要写入密码、密钥等凭据；
- 幂等记录上限 500 条，旧记录可能被裁剪；单份试卷最多 200 题；
- 云电脑停止后服务不会自动重启，下次会话重新执行启动流程即可，数据仍在。

## 尚未实证的部分（不要对外宣称已验证）

- 云电脑预览链路（`create_cloud_computer` / `run_command` / `start_preview`）与真实
  预览域名：本地只用同样的命令在 Windows 上跑通 HTTP 服务，**没有在真实云电脑上执行**；
- 对象存储（OSS）挂载盘上的写入、回读和跨重启持久化，**未验证**；
- 知库页面上的真实 ZIP 上传导入：本地只调用了后端解析函数验证兼容性；
- Linux 运行时、WPS/LibreOffice 打开 DOCX、多人并发写入。

这些项目失败时如实告诉用户“当前环境未验证/失败原因”，不要用“应该可以”“大概能行”
冒充结论。

## 错误处理

| 现象 | 处理 |
| --- | --- |
| `version_conflict`（HTTP 409 / 退出码 4） | 重新 `question get` 读取最新版本，把差异告诉用户后再更新；不要盲目重试旧版本，更不要删除重建 |
| `idempotency_conflict`（409） | 幂等键被用于不同内容；换新键，或读取第一次结果向用户确认 |
| `not_found`（404 / 退出码 3） | ID 错误或题目已删除；重新 list/search 取 ID |
| `invalid_request`（400 / 退出码 2） | 题干必填、字段超长、标签过多或 JSON 不合法；按 message 修正 |
| `storage_error`（退出码 5） | 先备份整个 `data/`，按 `health` 报告检查目录、提交链、旧版快照或本机锁；不要删除或改写提交文件 |
| `export_error` | 检查错误消息和输出路径；先尝试读取原试卷，避免重复组卷 |
| 启动日志 `Address already in use` | 换端口（8766-8799 中未占用的），不要杀别人进程 |
| `python3: command not found` | 改用 `python --version` 检查；若显示 2.x 或仍无 Python，说明环境不满足 3.10+，如实告知用户 |
| `storage_lock` 为 `unsupported` / 写操作返回 `storage_error` | 本机临时目录锁不可用，插件按设计拒绝写入。检查沙箱本机锁，不要改用空目录或绕过锁 |
| 预览失败/打不开 | 确认命令前台运行、监听 `0.0.0.0:<port>`、端口在允许范围；先 `stop_preview` 再重试；只使用返回的真实 URL |
| 根页 404 或缺少静态资源 | 确认命令里的 `server.py` 路径存在，且同目录保留 `app/web/`；重新导入 Skill ZIP |

## 安全边界与禁止事项

- 不执行 `pip install`、`npm install` 或任何联网安装；本 Skill 不需要第三方包；
- 不把用户凭据、Cookie、密钥写进题目或 `data/`；
- 不修改 `app/` 源码来迁就数据；数据结构变化应作为新版本插件处理；
- 不手工删除/覆盖 `papers/*.json`，不伪造“导出成功”；
- 不把题库数据提交到 Git 或公开位置；不虚构用户未要求的在线发布。

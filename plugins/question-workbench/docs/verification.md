# 本地验证记录

日期：2026-12-08
范围：**仅本地测试证据**。本文件不声明知库线上导入、云电脑预览链路、对象存储（OSS）
挂载盘或 Linux 运行时已经验证。

本仓库中的插件是**独立可运行的工作台**：源码、CLI、Web 页面、测试与 `SKILL.md` 都在
同一目录内，只依赖 Python 标准库。下面的结果都在一台 Windows + CPython 3.11 的开发机
上、针对当前源码树得到。

## 已执行的本地检查

命令在插件根目录执行（下文用 `<插件根>` 表示实际目录，不写死本机路径）。

| 项目 | 命令/方式 | 结果 |
| --- | --- | --- |
| 单元测试（系统 Python） | `python -m unittest discover -s tests -v` | 全部通过；仅有 python-docx 交叉校验在未安装该库时跳过 |
| 单元测试（含 python-docx 的解释器） | 用装有 `python-docx` 的解释器执行同一命令 | 全部通过，额外执行 DOCX 第三方解析校验 |
| CLI 流程 | `question create` / `list` / `update` / `paper create` / `paper export` | JSON 结构、退出码符合约定；过期版本更新退出码 4；相同幂等键重试返回 `replayed: true` 且不重复创建 |
| HTTP 页面与 API | `python app/server.py --host 127.0.0.1 --port <port>` 后请求 `/` 与 JSON API | 根页 0.5 秒左右可访问（限制 25 秒）；`/api/health` 正常；写请求 201，重复幂等键重试为 201 且 `replayed: true` |
| 前端渲染 | 无头 Chromium `--headless=new --dump-dom` 打开根页 | DOM 中出现连接状态、题目区域与组卷区域（说明前端脚本真实跑通，非静态空壳） |
| DOCX 结构 | `zipfile` + `ElementTree` 检查 OOXML 部件与正文文本 | 含答案 / 不含答案两个版本结构正确，正文含题目与答案文本 |
| DOCX 打开（python-docx） | `docx.Document(<导出文件>)` | 可解析，段落数与导出一致 |
| DOCX 打开（Microsoft Word） | Word COM 只读打开（Windows 本地） | 打开成功，段落数与导出一致 |
| Web 写入边界 | 预览形态与同源形态的写请求、恶意 `Origin`/`Referer`、DNS 重绑定主机名、非 JSON 表单 | 合法写入通过；伪造来源被拒绝；CLI/Agent 无来源头调用可写入并按幂等键重放 |
| 存储加固 | 不支持文件锁时拒绝写入、并发提交不覆盖、崩溃遗留快照与索引不一致的计数 | 均按设计返回结构化错误或 `degraded` 状态，无静默覆盖 |
| Skill ZIP 校验 | `python scripts/verify_package.py --zip <zip>` | 单根目录、路径字符、大小、`SKILL.md` 前言与源码可编译性全部通过 |
| Skill 导入兼容性 | 调用知库后端的 Skill ZIP 解析/元数据解析函数 | 解析出 1 个 Skill，`name`/`description` 正常，无 manifest 错误 |
| 打包可复现 | `scripts/package.ps1` 连续构建两次并比较 SHA-256 | 两次一致（固定时间戳 + 排序后的文件列表） |

机读报告由 `scripts/build_verification.py` 生成到插件包之外（默认
`output/question-workbench-plugin-verification.json`），其中 `scope` 固定为
`local-test-evidence-only`，可选项缺失时对应检查记为 `skipped` 而不是伪造通过。

最近一次本地实测（Windows 10 + CPython 3.11.14，源码树 69 个测试）：

- `unit-tests`：69 项共执行，未安装 python-docx 的解释器跳过 1 项；本包的复测以同版本 JSON 报告为准；
- `http-page-and-api`：根页就绪 0.52 秒；
- `docx-python-docx`：python-docx 解析出 9 个段落；
- `docx-word-com`：Microsoft Word 16.0 打开成功，9 个段落 / 130 字符；
- `platform-skill-import`：知库后端解析出 1 个 Skill，`name`/`description` 正常，无 manifest 错误。

> 报告与交付 ZIP 必须来自同一次构建。**只要 `app/`、`tests/`、`SKILL.md` 有改动，
> 就要重新打包并重新生成本地验证报告**，旧报告不能用来证明新包。
> 一个简单的自检信号：`extracted-package-smoke` 报告的测试数应当与源码树的
> `unit-tests` 数一致；不一致就说明 ZIP 是旧构建。

## 未验证（不要对外宣称已验证）

- 知库页面上的真实 Skill ZIP 上传与导入流程（本地只验证了解析函数层面的兼容性）；
- 云电脑 `create_cloud_computer` / `run_command` / `start_preview` 的真实链路，以及
  `start_preview` 返回的预览域名能否访问；
- 对象存储（OSS）挂载盘上的写入、新提交回读和跨重启持久化；锁使用本机临时目录，不使用挂载盘文件锁；
- Linux 云电脑运行时（本地为 Windows + CPython 3.11）；
- 浏览器中的交互式操作（勾选、编辑、下载按钮的真实点击）；
- WPS / LibreOffice 打开 DOCX（本地仅 Word COM 与 python-docx）；
- 多人并发写入、跨机/网络文件系统上的文件锁行为。

## 复现方式

在插件根目录执行（PowerShell 示例；Linux/macOS 把 `python` 换成 `python3`、
路径分隔符换成 `/`）：

```powershell
# 1. 单元测试
python -m unittest discover -s tests -v

# 2. 启动并人工验证页面（本地建议只监听回环地址）
python app/server.py --host 127.0.0.1 --port 8765
# 浏览器打开 http://127.0.0.1:8765/

# 3. 打包（先确认 app/ 与 tests/ 已定稿）；相对路径按仓库根目录解析
powershell -ExecutionPolicy Bypass -File scripts\package.ps1

# 4. 生成本地验证报告（可选项缺省即跳过，不会伪造通过）
python scripts/build_verification.py `
  --zip ../../output/question-workbench-plugin.zip `
  --out ../../output/question-workbench-plugin-verification.json

# 5. 只校验已有的包
python scripts/verify_package.py --zip ../../output/question-workbench-plugin.zip
```

可选交叉校验参数（按本机实际情况传入，缺省跳过对应检查）：

```powershell
  --docx-python <装有 python-docx 的解释器>
  --backend-python <能 import 知库 backend 的解释器> --backend-root <知库 backend 目录>
  --chrome <无头 Chromium/Chrome 可执行文件>
  --no-word    # 跳过 Word COM
```

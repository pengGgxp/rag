# 制作插件

在用户的工作区创建独立的插件草稿目录，例如 `plugin-drafts/meeting-notes`。不要写进 `.plugins/` 或 `.skills/` 来绕过确认；不修改已有原件。需要新制作 Skill 时先调用 `load_skill`，传 `builtin:skill-authoring`。打包已有 Skill 时先确认所选内容及用途，保留包内相对资源，不复制真实凭据或无关文件。

第一层文件名必须是 `plugins.json`。示例（没有 MCP 时省略 `mcp`）：

```json
{"schema_version":1,"id":"meeting-notes","name":"会议纪要","description":"提取会议待办","skills":[{"path":"skills/action-items"}]}
```

每个已声明目录须有一个 UTF-8 `SKILL.md`，不要嵌套 Skill 或在包中留下未声明的 `SKILL.md`。ID 只能用小写字母、数字、连字符，首字符为字母或数字。第一版最多 20 个 Skill、10 个 MCP 模板、200 个文件，总文件内容不超过 16 MiB。文件路径均为包内相对路径，不用符号链接。

只有用户确实需要 MCP 时才写模板，例如 `{"id":"tasks","name":"任务服务","url":"https://example.com/mcp","transport":"streamable_http","header_names":["Authorization"]}`。示例地址仅用于说明格式；没有实际地址时询问，不捏造。仅支持 `streamable_http` 或 `sse`。不要写实际认证值、含认证信息或查询参数的 URL、个人连接 ID、启用或授权项。安装后，用户可在插件详情配置或关联个人 MCP；连接仍需按原流程测试与授权。

写完回读检查，然后用 `prepare_plugin_install` 传草稿目录；此工具只生成确认卡片。告诉用户草稿已就绪，请用户查看并决定是否安装，不能说插件已安装。文件能力不可用时交代哪些文件未生成，给出可复制的内容，不伪造预览。

// 前端以 NEXT_PUBLIC_API_URL=http://127.0.0.1:8127 构建，启动于 3127；测试 API 由 Playwright 拦截。
// 不连接生产服务，不读写真实用户插件或个人 MCP 凭据。
async (page, base = "http://127.0.0.1:3127", api = "http://127.0.0.1:8127") => {
  const assert = (condition, message) => { if (!condition) throw new Error(message); };
  const previewId = "2a0369b1-2714-4e65-b813-5684d11a50d1";
  const pluginId = "cb8779f4-3a2d-45e1-9c15-6cf05b62008f";
  const manifest = { schema_version: 1, id: "team-tools", name: "团队工具", description: "插件验收样例",
    skills: [{ path: "skills/search" }], mcp: [{ id: "search", name: "团队资料", url: "https://example.invalid/mcp",
      transport: "streamable_http", header_names: ["Authorization"] }] };
  let previewStatus = "pending", bound = null, exported = 0, installed = false;
  const plugin = () => ({ id: pluginId, manifest, directory: ".plugins/team-tools", status: "installed",
    bindings: { search: { connection_id: bound, status: bound ? "pending" : "missing" } } });
  const connections = [{ id: "e611bdef-bb84-4d6d-b9ae-25fbb69a941d", name: "现有资料", url: "https://example.invalid/existing",
    transport: "sse", enabled: true, has_credentials: true, header_names: ["Authorization"], version: 1,
    authorization_version: 1, last_checked_at: null, tools: [], allowed_tools: [] }];
  const conversation = { id: "fixture", title: "制作插件", title_source: "manual", revision: 1,
    updated_at: "2026-12-09T10:00:00Z", active_request_id: null, knowledge_bases: [], compactions: [], skill_ids: [], mcp_server_ids: [],
    messages: [{ id: "answer", request_id: "request", role: "assistant", sequence: 1, status: "completed",
      content: "草稿已就绪。", citations: [], traces: [], refused: false, tool_events: [{ call_id: "call",
        name: "prepare_plugin_install", label: "检查插件草稿", kind: "tool", status: "completed", plugin_install_preview_id: previewId }],
      display_blocks: [{ id: "activity", type: "activity", call_id: "call" }, { id: "text", type: "text", text: "草稿已就绪。" }] }] };
  const headers = { "access-control-allow-origin": base, "access-control-allow-credentials": "true",
    "access-control-allow-headers": "content-type,x-rag-request,x-csrf-token,x-request-id", "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS" };
  const send = (route, body, status = 200) => route.fulfill({ status, json: body, headers });
  await page.route(`${api}/**`, async route => {
    const url = new URL(route.request().url()), path = url.pathname, method = route.request().method();
    if (method === "OPTIONS") return route.fulfill({ status: 204, headers });
    if (path === "/auth/options") return send(route, { oauth_name: null, first_run: false, setup_available: false, password_reset: false });
    if (path === "/auth/me") return send(route, { user: { id: "fixture-user", name: "插件验收", email: "fixture@example.invalid" }, csrf_token: "fixture" });
    if (path === "/knowledge-bases") return send(route, []);
    if (path === "/health") return send(route, { status: "ok", database: "ok", redis: "ok" });
    if (path === "/site/announcement") return send(route, { announcement: null });
    if (path === "/site/contact") return send(route, { administrator_contact: "" });
    if (path === "/search/availability") return send(route, { available: false });
    if (path === "/conversations") return send(route, { items: [conversation], next_cursor: null });
    if (path === "/conversations/fixture") return send(route, conversation);
    if (path === "/models/available") return send(route, { providers: [], default_provider_id: null });
    if (path === "/agent/plugins" && method === "GET") return send(route, { items: installed ? [plugin()] : [] });
    if (path === "/agent/plugins/preview-workspace" && method === "POST") return send(route,
      { preview_id: previewId, manifest, files: ["plugins.json", "skills/search/SKILL.md"], status: "pending" });
    if (path === `/agent/plugins/previews/${previewId}` && method === "GET") return send(route,
      { preview_id: previewId, manifest, files: ["plugins.json", "skills/search/SKILL.md"], status: previewStatus,
        ...(previewStatus === "installed" ? { plugin_id: pluginId } : {}) });
    if (path === `/agent/plugins/previews/${previewId}/export` && method === "GET") { exported++; return route.fulfill({ status: 200, body: "zip", contentType: "application/zip", headers }); }
    if (path === "/agent/plugins/install" && method === "POST") { installed = true; previewStatus = "installed"; return send(route, plugin()); }
    if (path === `/agent/plugins/${pluginId}` && method === "GET") return installed ? send(route, plugin()) : send(route, {}, 404);
    if (path === `/agent/plugins/${pluginId}/mcp/search` && method === "PUT") { bound = route.request().postDataJSON().connection_id; return send(route, plugin()); }
    if (path === `/agent/plugins/${pluginId}/mcp/search/confirm-connection` && method === "POST") { bound = "e611bdef-bb84-4d6d-b9ae-25fbb69a941d"; return send(route, plugin()); }
    if (path === `/agent/plugins/${pluginId}/export` && method === "GET") return route.fulfill({ status: 200, body: "zip", contentType: "application/zip", headers });
    if (path === `/agent/plugins/${pluginId}/uninstall-preview` && method === "GET") return send(route,
      { confirmation: "a".repeat(64), files: ["plugins.json", "skills/search/SKILL.md"], modified: false });
    if (path === `/agent/plugins/${pluginId}` && method === "DELETE") { installed = false; previewStatus = "removed"; return send(route, { removed: true }); }
    if (path === "/agent/mcp") return send(route, connections);
    if (path === "/cloud-computer/catalog") return send(route, { available: false, credits_per_minute: 0, idle_seconds: 600 });
    return send(route, { detail: `unmocked fixture: ${method} ${path}` }, 404);
  });
  await page.goto(`${base}/extensions?tab=plugins`);
  await page.getByRole("heading", { name: "扩展" }).waitFor();
  await page.getByRole("button", { name: "添加插件" }).first().click();
  const dialog = page.getByRole("dialog", { name: "添加插件" });
  await dialog.getByLabel("工作区插件目录").fill("drafts/team-tools");
  await dialog.getByRole("button", { name: "预览工作区目录" }).click();
  await dialog.getByRole("heading", { name: "团队工具" }).waitFor();
  await Promise.all([page.waitForEvent("download"), dialog.getByRole("button", { name: "导出 ZIP" }).click()]);
  assert(!installed && exported === 1, "预览和导出不得安装插件");
  await page.goto(`${base}/?conversation=fixture`);
  const install = page.getByRole("button", { name: "确认安装", exact: true });
  await install.waitFor();
  assert(await page.getByRole("button", { name: "展开处理过程" }).getAttribute("aria-expanded") === "false", "卡片不依赖展开处理过程");
  await install.click();
  const detail = page.getByRole("link", { name: "查看插件" });
  await detail.waitFor();
  await page.reload();
  await detail.waitFor();
  assert(installed && await detail.getAttribute("href") === `/extensions?tab=plugins&plugin=${pluginId}`, "安装状态及详情深链应保留");
  await detail.click();
  await page.getByRole("heading", { name: "团队工具" }).waitFor();
  await page.getByRole("button", { name: "从模板新增连接" }).click();
  const confirm = page.getByRole("dialog", { name: "确认新增 MCP 连接" });
  await confirm.getByLabel("Authorization").fill("fixture-secret");
  await confirm.getByRole("button", { name: "保存并绑定" }).click();
  await confirm.waitFor({ state: "hidden" });
  assert(Boolean(bound), "新连接应被绑定");
  await page.getByRole("button", { name: "卸载插件" }).click();
  const uninstall = page.getByRole("dialog", { name: "卸载插件" });
  await uninstall.getByRole("button", { name: "确认卸载" }).click();
  await uninstall.waitFor({ state: "hidden" });

  await page.goto(`${base}/?conversation=fixture`);
  await page.getByText("此插件已卸载", { exact: true }).waitFor();
  assert(!await install.count(), "历史安装卡不能重新确认已卸载的预览");
};

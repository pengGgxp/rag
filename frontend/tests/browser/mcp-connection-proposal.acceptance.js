// 使用 NEXT_PUBLIC_API_URL=http://localhost:8127 构建前端后运行；仅拦截测试 API，不访问外部 MCP 服务。
async (page) => {
  const assert = (condition, message) => { if (!condition) throw new Error(message); };
  const base = "http://localhost:3127", api = "http://localhost:8127";
  const config = { name: "资料查询", url: "https://mcp.example.invalid/mcp", transport: "sse", header_names: ["Authorization", "X-API-Key"] };
  const id = "15c12b3e-35ad-4b45-a992-03a349affe33";
  const turn = { id: "answer", request_id: "request", role: "assistant", sequence: 1, status: "completed",
    content: "请确认保存。", citations: [], traces: [], refused: false,
    tool_events: [{ call_id: "call", execution_id: "execution", name: "propose_mcp_connection", label: "准备 MCP 连接",
      kind: "tool", status: "completed", mcp_connection_proposal: true }], display_blocks: [
        { id: "activity", type: "activity", call_id: "call" }, { id: "text", type: "text", text: "请确认保存。" },
      ] };
  const conversation = { id: "fixture", title: "MCP 连接", title_source: "manual", revision: 1,
    updated_at: "2026-11-14T10:00:00Z", active_request_id: null, knowledge_bases: [], compactions: [], skill_ids: [], mcp_server_ids: [],
    messages: [turn] };
  const post = [], errors = [];
  page.on("pageerror", error => errors.push(error.message));
  let status = "pending", loseResponse = true;
  await page.route(`${base}/**`, route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/") return route.fulfill({ path: "frontend/.next/server/app/index.html", contentType: "text/html" });
    if (path.startsWith("/_next/static/") && !path.includes("..")) return route.fulfill({
      path: `frontend/.next/${path.slice(7)}`, contentType: path.endsWith(".js") ? "application/javascript" : undefined });
    return route.fulfill({ status: 404, body: "fixture route" });
  });
  await page.route(`${api}/**`, route => {
    const req = route.request(), method = req.method(), path = new URL(req.url()).pathname;
    const headers = { "access-control-allow-origin": base, "access-control-allow-credentials": "true",
      "access-control-allow-headers": "content-type,x-rag-request,x-csrf-token", "access-control-allow-methods": "GET,POST,OPTIONS" };
    const send = json => route.fulfill({ json, headers });
    if (method === "OPTIONS") return route.fulfill({ status: 204, headers });
    if (path === "/auth/me") return send({ user: { id: "fixture-user", name: "本地验收", email: "fixture@example.invalid" }, csrf_token: "fixture" });
    if (path === "/auth/options") return send({ oauth_name: null, first_run: false });
    if (path === "/conversations") return send({ items: [conversation], next_cursor: null });
    if (path === "/conversations/fixture") return send(conversation);
    if (path === "/models/available") return send({ providers: [], default_provider_id: null });
    if (path === "/search/availability") return send({ available: false });
    if (path === "/conversations/fixture/requests/request/tools/execution/mcp-connection") {
      if (method === "POST") {
        const body = req.postDataJSON();
        post.push(body);
        assert(req.headers()["x-csrf-token"] === "fixture", "确认必须带 CSRF");
        status = body.decision === "confirm" ? "confirmed" : "cancelled";
        if (loseResponse) { loseResponse = false; return route.fulfill({ status: 502, headers }); }
      }
      return send({ ...config, status, ...(status === "confirmed" ? { connection_id: id } : {}) });
    }
    return send([]);
  });
  await page.setViewportSize({ width: 390, height: 850 });
  await page.goto(`${base}/?conversation=fixture`);
  const confirm = page.getByRole("button", { name: "确认保存", exact: true });
  await confirm.waitFor();
  assert(await page.getByRole("button", { name: "展开处理过程" }).getAttribute("aria-expanded") === "false", "卡片不依赖展开过程");
  assert((await confirm.boundingBox()).height >= 44, "手机触控目标至少 44px");
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "页面不能横向溢出");
  const credential = page.getByLabel("Authorization", { exact: true });
  assert(await credential.getAttribute("type") === "password", "认证字段应遮挡");
  await credential.fill("Bearer test-only");
  await confirm.click();
  await page.getByRole("alert").filter({ hasText: "完整填写" }).waitFor();
  assert(!post.length, "不能提交部分凭据");
  await page.getByLabel("X-API-Key", { exact: true }).fill("test-only-key");
  await confirm.click();
  await page.getByRole("button", { name: "重新检查状态" }).click();
  const link = page.getByRole("link", { name: "打开连接详情" });
  await link.waitFor();
  assert(await link.getAttribute("href") === `/extensions/mcp/${id}`, "详情链接指向真实连接 ID");
  assert(post.length === 1 && post[0].headers.Authorization === "Bearer test-only", "丢响应时只读状态，不重发凭据");
  assert(!await credential.count(), "已保存后不再保留密码框");
  await page.reload();
  await link.waitFor();
  status = "removed";
  await page.reload();
  await page.getByText("MCP 连接已删除", { exact: true }).waitFor();
  assert(!await confirm.count() && !await link.count(), "删除后历史不可再确认");
  status = "pending";
  await page.reload();
  await confirm.waitFor();
  await page.getByLabel("Authorization", { exact: true }).fill("not-submitted");
  await page.getByRole("group", { name: "保存 MCP 连接" }).getByRole("button", { name: "取消", exact: true }).click();
  await page.getByText("已取消保存 MCP 连接", { exact: true }).waitFor();
  assert(JSON.stringify(post[1]) === '{"decision":"cancel"}', "取消不能发送凭据");
  status = "pending";
  await page.reload();
  await confirm.click();
  await link.waitFor();
  assert(JSON.stringify(post[2]) === '{"decision":"confirm"}', "留空保存不能发送凭据");
  assert(!errors.length, errors.join("；"));
  return "MCP 确认卡片：折叠可见、移动端、凭据校验、断线查询、恢复、移除与取消通过";
}

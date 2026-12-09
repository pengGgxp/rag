// 对话扩展与普通问答验收：旧独立题目工作台已从知库彻底移除。
// 覆盖旧页面（登录回跳页与来源页）由真实 next start 返回 404、不请求旧接口、
// 侧栏不再出现工作台入口、扩展选择与斜杠菜单只保留 Skill/MCP、
// 选择只提交 skill_ids/mcp_server_ids，以及普通问答仍可发送并完成。
// 运行（先本地生产构建并启动真实产物服务，应用页面不再由路由 mock 提供）：
//   NEXT_PUBLIC_API_URL=http://127.0.0.1:8127 npm run build
//   npm run start -- --hostname 127.0.0.1 --port 3127
//   npx --yes --package @playwright/cli playwright-cli -s=<session> run-code --filename frontend/tests/browser/extensions-chat.acceptance.js
// 本脚本只拦截 API 流量，不访问真实服务、模型或生产数据。
async (page) => {
  const assert = (condition, text) => { if (!condition) throw new Error(text); };
  const base = "http://127.0.0.1:3127";
  const api = "http://127.0.0.1:8127";
  const stamp = "2026-12-08T10:00:00Z";
  const errors = [], unexpected = [], workbenchRequests = [], submissions = [], extensionUpdates = [];
  page.on("pageerror", error => errors.push(error.message));
  const user = { id: "user-message", role: "user", sequence: 0, status: "completed",
    content: "整理一段普通问答。", citations: [], traces: [], refused: false };
  const assistant = { id: "answer", role: "assistant", sequence: 1, status: "completed",
    request_id: "request", content: "上一轮回答已完成。", citations: [], traces: [], refused: false };
  const initial = { id: "fixture", title: "扩展与普通对话", title_source: "manual", revision: 1,
    updated_at: stamp, active_request_id: null, knowledge_bases: [], compactions: [],
    skill_ids: [], mcp_server_ids: [], messages: [user, assistant] };
  let current = structuredClone(initial);
  const skill = { path: ".skills/summarize/SKILL.md", manifest_path: ".skills/summarize/SKILL.md",
    name: "资料归纳", description: "整理资料并保留依据" };
  const server = { id: "fixture-mcp", name: "资料工具", url: "https://mcp.example.invalid",
    transport: "streamable_http", enabled: true, has_credentials: false, header_names: [],
    version: 1, authorization_version: 1, last_checked_at: stamp,
    tools: [{ name: "lookup", inputSchema: {} }], allowed_tools: ["lookup"] };
  await page.route(`${api}/**`, async route => {
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();
    const headers = { "access-control-allow-origin": base, "access-control-allow-credentials": "true",
      "access-control-allow-headers": "*", "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS" };
    const send = body => route.fulfill({ json: body, headers });
    if (method === "OPTIONS") return route.fulfill({ status: 204, headers });
    if (path.startsWith("/question-workbench")) workbenchRequests.push(`${method} ${path}`);
    if (path === "/auth/options") return send({ oauth_name: null, first_run: false, setup_available: false, password_reset: false });
    if (path === "/auth/me") return send({ user: { id: "fixture-user", name: "本地验收", email: "fixture@example.invalid" },
      csrf_token: "fixture" });
    if (path === "/knowledge-bases") return send([]);
    if (path === "/health") return send({ status: "ok", database: "ok", redis: "ok" });
    if (path === "/site/announcement") return send({ announcement: null });
    if (path === "/site/contact") return send({ administrator_contact: "" });
    if (path === "/search/availability") return send({ available: false });
    if (path === "/agent/skills") return send([skill]);
    if (path === "/agent/mcp") return send([server]);
    if (path === "/models/available") return send({ default_provider_id: "fixture-model",
      providers: [{ id: "fixture-model", name: "验收模型", model: "fixture", available: true,
        supports_images: false, supports_tools: true, context_capacity: 128000, max_output_tokens: 4000 }] });
    if (path === "/conversations") return send({ items: [current], next_cursor: null });
    if (path === "/conversations/fixture") return send(current);
    if (path === "/conversations/fixture/extensions" && method === "PUT") {
      const input = route.request().postDataJSON();
      extensionUpdates.push(input);
      current = { ...current, skill_ids: input.skill_ids ?? [], mcp_server_ids: input.mcp_server_ids ?? [] };
      return send(current);
    }
    if (path === "/conversations/fixture/context") return send({ estimated_input_tokens: 1200,
      capacity: 128000, output_reserve: 4000, eligible: true, status: "idle" });
    if (path === "/conversations/knowledge-catalog") return send({ knowledge_bases: [], documents: [], resources: [] });
    if (path.endsWith("/messages") && method === "POST") {
      const input = route.request().postDataJSON();
      submissions.push(input);
      const sequence = current.messages.length;
      current.messages.push({ ...user, id: `user-${sequence}`, sequence, content: input.query },
        { ...assistant, sequence: sequence + 1, id: `reply-${sequence}`, request_id: input.request_id,
          status: "completed", content: "普通问答已完成" });
      return send({ request_id: input.request_id, status: "queued" });
    }
    if (path.endsWith("/events")) {
      const turn = path.split("/").at(-2);
      const answer = current.messages.find(item => item.request_id === turn);
      return route.fulfill({ contentType: "text/event-stream", headers,
        body: answer ? `event: done\ndata: ${JSON.stringify(answer)}\n\n` : "event: heartbeat\ndata: {}\n\n" });
    }
    if (path === "/cloud-computer/catalog") return send({ available: false, credits_per_minute: 0, idle_seconds: 600 });
    unexpected.push(`${method} ${path}`);
    return route.fulfill({ status: 404, headers, json: { detail: "unmocked fixture route" } });
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  // 旧页面已删除：真实 next start 必须返回 HTTP 404，页面路由不能是脚本里写死的 mock。
  const oldLaunch = await page.goto(`${base}/question-workbench`);
  assert(oldLaunch?.status() === 404, `旧登录回跳页应返回 404，实际 ${oldLaunch?.status() ?? "无响应"}`);
  const oldSource = await page.goto(`${base}/question-workbench/source?resource_id=fixture`);
  assert(oldSource?.status() === 404, `旧来源页应返回 404，实际 ${oldSource?.status() ?? "无响应"}`);
  assert(workbenchRequests.length === 0, "访问旧页面不应请求题目工作台接口");
  await page.goto(`${base}/?conversation=fixture`);
  const composer = page.getByRole("textbox", { name: "发送消息" });
  await composer.waitFor();
  assert(await page.locator('a[href="/question-workbench"]').count() === 0, "侧栏不应再出现题目工作台入口");
  assert(await page.getByRole("link", { name: "题目工作台", exact: true }).count() === 0, "侧栏不应再出现题目工作台链接");

  await page.getByRole("button", { name: "对话扩展", exact: true }).click();
  const extensionDialog = page.getByRole("dialog", { name: "对话扩展", exact: true });
  await extensionDialog.getByRole("heading", { name: "我的 Skill", exact: true }).waitFor();
  assert(await extensionDialog.getByText("资料归纳", { exact: true }).isVisible(), "对话扩展应保留 Skill");
  await extensionDialog.getByRole("heading", { name: "我的 MCP", exact: true }).waitFor();
  assert(await extensionDialog.getByText("资料工具", { exact: true }).isVisible(), "对话扩展应保留 MCP 选择");
  assert(await extensionDialog.getByText("题目工作台", { exact: true }).count() === 0, "对话扩展不应再内置题目工作台");
  const extensionSave = page.waitForResponse(response => response.url().endsWith("/conversations/fixture/extensions")
    && response.request().method() === "PUT");
  await extensionDialog.getByRole("checkbox").click();
  await extensionSave;
  await extensionDialog.waitFor({ state: "hidden" });
  assert(extensionUpdates.length === 1 && extensionUpdates[0].mcp_server_ids.includes("fixture-mcp")
    && !("question_workbench" in extensionUpdates[0]), "扩展选择只提交 Skill 与 MCP");
  await page.getByRole("button", { name: "对话扩展", exact: true }).click();
  await extensionDialog.getByRole("checkbox").waitFor();
  assert(await extensionDialog.getByRole("checkbox").isChecked(), "MCP 选择应立即保留");
  await page.keyboard.press("Escape");
  await extensionDialog.waitFor({ state: "hidden" });

  await composer.fill("/");
  const slash = page.getByRole("listbox", { name: "命令与扩展", exact: true });
  await slash.getByRole("option", { name: /资料归纳/ }).waitFor();
  assert(await slash.getByRole("option", { name: /资料工具/ }).count() === 1, "斜杠菜单应保留 MCP");
  assert(await slash.getByRole("option", { name: /压缩上下文/ }).count() === 1, "斜杠菜单应保留命令");
  assert(await slash.getByRole("option", { name: /题目工作台/ }).count() === 0, "斜杠菜单不应再内置题目工作台");
  await composer.fill("");

  await composer.fill("普通问答");
  const submitted = page.waitForResponse(response => response.url().endsWith("/conversations/fixture/messages"));
  await composer.press("Enter");
  await submitted;
  await page.getByText("普通问答已完成", { exact: true }).waitFor();
  assert(submissions.length === 1 && submissions[0].query === "普通问答", "普通问答应正常发送");
  assert(workbenchRequests.length === 0, `不应再请求题目工作台接口：${workbenchRequests.join(", ")}`);
  assert(errors.length === 0, `浏览器异常：${errors.join("; ")}`);
  assert(unexpected.length === 0, `缺失夹具：${[...new Set(unexpected)].join(", ")}`);
  return "PASS: removed workbench pages 404, sidebar, extension picker, slash menu, Skill/MCP selection, ordinary chat and no workbench requests.";
}

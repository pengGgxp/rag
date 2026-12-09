import assert from "node:assert/strict";
import test from "node:test";
import {
  extensionListHref, extensionListRedirectHref, extensionLoadFailed, extensionResultsState, extensionReturnTo, filterMcp, hasExtensionFilters, mcpHref,
  mcpStatus, readExtensionLocation, readWorkspaceSkillSearch, skillAction, skillBackLabel, skillDetailHref, switchExtensionTab,
} from "../../features/extensions/extension-list/list-state.ts";

const skills = { tab: "skills", q: "报告", status: "" };
const initialMcp = { tab: "mcp", q: "", status: "" };
const filteredMcp = { tab: "mcp", q: " 搜索 空格 + & % # ", status: "disabled" };
const workspaceDetail = {
  path: "/extensions/skills/workspace",
  pathParam: ".skills/报告 副本/SKILL.md",
  returnTo: "/extensions?q=报告&tab=skills",
};

test("每个页签只接受自己的状态值，Skill 没有安装状态", () => {
  assert.deepEqual(readExtensionLocation(""), { tab: "skills", q: "", status: "" });
  assert.deepEqual(readExtensionLocation("tab=unknown&status=installed&q=%E6%8A%A5%E5%91%8A"), skills);
  assert.deepEqual(readExtensionLocation("status=installed&status=available"), { tab: "skills", q: "", status: "" });
  assert.deepEqual(readExtensionLocation("tab=mcp&status=available"), initialMcp);
  assert.deepEqual(readExtensionLocation("tab=mcp&status=disabled"), { tab: "mcp", q: "", status: "disabled" });
  assert.deepEqual(readExtensionLocation("status=enabled"), { tab: "skills", q: "", status: "" });
  assert.equal(extensionListHref({ tab: "skills", q: "", status: "installed" }), "/extensions");
});

test("文档化直达地址重定向到统一列表，只保留目标页签支持的筛选", () => {
  assert.equal(extensionListRedirectHref("skills", ""), "/extensions");
  assert.equal(extensionListRedirectHref("skills", "?q=%E6%8A%A5%E5%91%8A"), "/extensions?q=%E6%8A%A5%E5%91%8A");
  assert.equal(extensionListRedirectHref("skills", "?q=%E6%8A%A5%E5%91%8A&status=enabled"),
    "/extensions?q=%E6%8A%A5%E5%91%8A");
  assert.equal(extensionListRedirectHref("mcp", "?q=%E6%90%9C%E7%B4%A2&status=pending"),
    "/extensions?tab=mcp&q=%E6%90%9C%E7%B4%A2&status=pending");
  assert.equal(extensionListRedirectHref("mcp", "?status=unknown"), "/extensions?tab=mcp");
});

test("切到另一页签后恢复它自己的筛选，清除不会影响另一页签", () => {
  const first = switchExtensionTab(skills, "mcp", {});
  assert.deepEqual(first.location, initialMcp);
  const toSkills = switchExtensionTab(filteredMcp, "skills", first.memory);
  assert.deepEqual(toSkills.location, skills);
  const backToMcp = switchExtensionTab({ tab: "skills", q: "", status: "" }, "mcp", toSkills.memory);
  assert.deepEqual(backToMcp.location, filteredMcp);
  assert.deepEqual(switchExtensionTab(filteredMcp, "skills", backToMcp.memory).location,
    { tab: "skills", q: "", status: "" });
  // Skill 页签只记住搜索词，不把旧安装状态带回来。
  assert.deepEqual(switchExtensionTab(initialMcp, "skills", { skills: { q: "方法", status: "installed" } }).location,
    { tab: "skills", q: "方法", status: "" });
});

test("URL 保留原始查询而不允许分隔符变成参数，新增与详情都携带同一 returnTo", () => {
  const href = extensionListHref(filteredMcp);
  const list = new URL(href, "https://example.test");
  assert.equal(list.pathname, "/extensions");
  assert.deepEqual([...list.searchParams.keys()], ["tab", "q", "status"]);
  assert.deepEqual(readExtensionLocation(list.search), filteredMcp);
  for (const id of ["new", "abc/def?#"]) {
    const detail = new URL(mcpHref(id, href), list.origin);
    assert.equal(detail.pathname, `/extensions/mcp/${encodeURIComponent(id)}`);
    assert.deepEqual([...detail.searchParams.entries()], [["returnTo", href]]);
  }
  assert.equal(extensionListHref({ tab: "skills", q: "", status: "" }), "/extensions");
});

test("Skill 详情以真实清单路径定位，读回 UUID 后使用现有接口", () => {
  for (const action of [undefined, "edit", "delete"]) {
    const href = skillDetailHref(workspaceDetail.pathParam, workspaceDetail.returnTo, action);
    const url = new URL(href, "https://example.test");
    assert.equal(url.pathname, workspaceDetail.path);
    assert.equal(url.searchParams.get("path"), workspaceDetail.pathParam);
    assert.equal(url.searchParams.get("returnTo"), workspaceDetail.returnTo);
    assert.equal(url.searchParams.get("action"), action ?? null);
    assert.deepEqual(readWorkspaceSkillSearch(url.search), {
      path: workspaceDetail.pathParam,
      action: action ?? null,
      returnTo: workspaceDetail.returnTo,
    });
  }
  assert.equal(skillDetailHref(".skills/.隐藏/SKILL.md", "/extensions"), "/extensions/skills/workspace?path=.skills%2F.%E9%9A%90%E8%97%8F%2FSKILL.md&returnTo=%2Fextensions");
});

test("详情 action 兼容旧 UUID 卸载链接，危险返回地址回到列表", () => {
  assert.equal(skillAction("edit"), "edit");
  assert.equal(skillAction("delete"), "delete");
  assert.equal(skillAction("uninstall"), "delete");
  assert.equal(skillAction("view"), "view");
  assert.equal(skillAction(null), null);
  assert.equal(skillAction("unknown"), null);
  assert.equal(extensionReturnTo("/extensions?q=a"), "/extensions?q=a");
  assert.equal(extensionReturnTo("/extensions"), "/extensions");
  assert.equal(extensionReturnTo(null), "/extensions");
  assert.equal(extensionReturnTo("https://example.test/extensions"), "/extensions");
  assert.equal(extensionReturnTo("/extensions/../resources"), "/extensions/../resources".startsWith("/extensions?") ? "/extensions/../resources" : "/extensions");
  assert.deepEqual(readWorkspaceSkillSearch("path=.skills%2F%E6%8A%A5%E5%91%8A%2FSKILL.md&action=uninstall"), {
    path: ".skills/报告/SKILL.md", action: "delete", returnTo: "/extensions",
  });
  assert.deepEqual(readWorkspaceSkillSearch(""), { path: "", action: null, returnTo: "/extensions" });
});

test("MCP 仍可按原始地址或名称搜索，并使用真实启停值", () => {
  const connections = [
    { name: "工具一", url: "https://example.test/api", enabled: true },
    { name: "工具二", url: "https://other.test/Example", enabled: false },
  ];
  assert.deepEqual(filterMcp(connections, { q: " EXAMPLE ", status: "" }), connections);
  assert.deepEqual(filterMcp(connections, { q: "Example", status: "disabled" }), [connections[1]]);
  assert.deepEqual(filterMcp(connections, { q: "工具一", status: "enabled" }), [connections[0]]);
  assert.deepEqual(filterMcp(connections, { q: "工具一", status: "disabled" }), []);
});

test("从未测试的 MCP 显示待配置且可独立筛选，不改变启停语义", () => {
  const connections = [
    { name: "已启用", url: "https://example.test/a", enabled: true, last_checked_at: null },
    { name: "待配置", url: "https://example.test/b", enabled: false, last_checked_at: null },
    { name: "已停用", url: "https://example.test/c", enabled: false, last_checked_at: "2026-12-01T00:00:00Z" },
  ];
  assert.deepEqual(connections.map(mcpStatus), ["enabled", "pending", "disabled"]);
  assert.deepEqual(filterMcp(connections, { q: "", status: "pending" }), [connections[1]]);
  assert.deepEqual(filterMcp(connections, { q: "", status: "disabled" }), [connections[2]]);
  assert.deepEqual(filterMcp(connections, { q: "", status: "" }), connections);
  assert.equal(mcpStatus({ enabled: false }), "disabled");
});

test("详情返回入口按真实来源命名，不再指向已下线的 Skill 仓库", () => {
  assert.equal(skillBackLabel("/extensions"), "返回我的 Skills");
  assert.equal(skillBackLabel("/extensions?tab=skills&q=x"), "返回我的 Skills");
  assert.equal(skillBackLabel("/extensions/skills/market"), "返回 Skill 市场");
});

test("加载和错误优先于空结果，区分无数据和筛选无匹配", () => {
  assert.equal(extensionResultsState(true, null, 0, 0), "loading");
  assert.equal(extensionResultsState(false, "other", 3, 2), "error");
  assert.equal(extensionResultsState(false, null, 0, 0), "empty");
  assert.equal(extensionResultsState(false, null, 3, 0), "no-results");
  assert.equal(extensionResultsState(false, null, 3, 2), "results");
  assert.equal(hasExtensionFilters(initialMcp), false);
  assert.equal(hasExtensionFilters(skills), true);
});

test("临时刷新失败保留完整快照，失权或非临时失败清掉旧数据", () => {
  const snapshot = ["installed"];
  const refreshing = { data: snapshot, loading: true, error: null };
  assert.deepEqual(extensionLoadFailed(refreshing, "temporary"), {
    data: snapshot, loading: false, error: "temporary",
  });
  for (const error of ["access", "other"]) {
    assert.deepEqual(extensionLoadFailed(refreshing, error), { data: null, loading: false, error });
  }
  assert.deepEqual(extensionLoadFailed({ ...refreshing, data: [] }, "temporary"), {
    data: [], loading: false, error: "temporary",
  });
});

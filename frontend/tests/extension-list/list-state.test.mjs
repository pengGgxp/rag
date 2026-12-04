import assert from "node:assert/strict";
import test from "node:test";
import {
  extensionListHref, extensionLoadFailed, extensionResultsState, filterMcp, hasExtensionFilters, mcpHref,
  readExtensionLocation, switchExtensionTab,
} from "../../features/extensions/extension-list/list-state.ts";

const skills = { tab: "skills", q: "报告", status: "installed" };
const initialMcp = { tab: "mcp", q: "", status: "" };
const filteredMcp = { tab: "mcp", q: " 搜索 空格 + & % # ", status: "disabled" };

test("每个页签只接受自己的状态值，默认页签是 Skills", () => {
  assert.deepEqual(readExtensionLocation(""), { tab: "skills", q: "", status: "" });
  assert.deepEqual(readExtensionLocation("tab=unknown&status=installed&q=%E6%8A%A5%E5%91%8A"), skills);
  assert.deepEqual(readExtensionLocation("tab=mcp&status=available"), initialMcp);
  assert.deepEqual(readExtensionLocation("status=enabled"), { tab: "skills", q: "", status: "" });
  assert.equal(extensionListHref({ ...initialMcp, status: "installed" }), "/extensions?tab=mcp");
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
  const snapshot = { own: ["installed"], packages: ["available"] };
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

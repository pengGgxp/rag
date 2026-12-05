import assert from "node:assert/strict";
import test from "node:test";
import { mcpDetailHref, normalizeMcpReturnTo } from "../../features/extensions/mcp-detail/navigation.ts";

const base = "/extensions?tab=mcp";
const readListLink = (target) => new URLSearchParams(`returnTo=${encodeURIComponent(target)}`).get("returnTo");

test("列表的编码链接保留中文、空格和字面百分号，不重复解码", () => {
  const q = " 工具+ #&=%2F ";
  const expected = `/extensions?${new URLSearchParams({ tab: "mcp", q, status: "disabled" })}`;
  assert.equal(normalizeMcpReturnTo(readListLink(expected)), expected);
  assert.equal(new URLSearchParams(expected.split("?")[1]).get("q"), q);
});

test("只写回 MCP 列表的筛选字段，清除片段、额外项和无效状态", () => {
  assert.equal(normalizeMcpReturnTo("/extensions?status=enabled&q=a&q=b&tab=mcp&source=recent&redirect=%2Fother#fragment"), `${base}&q=a&status=enabled`);
  assert.equal(normalizeMcpReturnTo("/extensions?tab=mcp&q=a&status=installed"), `${base}&q=a`);
  assert.equal(normalizeMcpReturnTo("/extensions?tab=mcp&q=&status="), base);
});

test("非 MCP 列表目标统一回到无筛选的 MCP 列表", () => {
  for (const target of [null, "", "/extensions?q=a", "/extensions?tab=skills&q=a",
    "/extensions?tab=mcp&tab=skills&q=a", "/extensions/mcp/x?tab=mcp&q=a",
    "/other/../extensions?tab=mcp&q=a", "/extensions/?tab=mcp&q=a",
    "//example.invalid/extensions?tab=mcp&q=a", "https://example.invalid/extensions?tab=mcp&q=a",
    "javascript:void(0)", "%2Fextensions%3Ftab%3Dmcp%26q%3Da"]) {
    assert.equal(normalizeMcpReturnTo(target), base, String(target));
  }
});

test("新建后继续编辑；仅失败恢复追加 discovery 标记，且两条路径都保留筛选", () => {
  const returnTo = `${base}&q=%E5%B7%A5%E5%85%B7%2B&status=enabled`;
  for (const failed of [false, true]) {
    const [path, search] = mcpDetailHref("saved-id", returnTo, failed).split("?");
    const params = new URLSearchParams(search);
    assert.equal(path, "/extensions/mcp/saved-id");
    assert.equal(params.get("discovery"), failed ? "failed" : null);
    assert.equal(normalizeMcpReturnTo(params.get("returnTo")), returnTo);
  }
  assert.equal(mcpDetailHref("saved-id", base), "/extensions/mcp/saved-id");
  assert.equal(mcpDetailHref("saved-id", base, true), "/extensions/mcp/saved-id?discovery=failed");
});

import assert from "node:assert/strict";
import test from "node:test";
import { extensionDetailError } from "../../features/extensions/extension-list/detail-errors.ts";

test("详情错误统一说明对象和可执行下一步，不直接暴露状态码", () => {
  assert.equal(extensionDetailError(401, "skill"), "当前无权打开此 Skill。");
  assert.equal(extensionDetailError(403, "mcp"), "当前无权打开此 MCP 连接。");
  assert.equal(extensionDetailError(404, "skill"), "Skill 不存在或已被移动，请返回列表重新打开。");
  assert.equal(extensionDetailError(404, "mcp"), "MCP 连接不存在或已被移动，请返回列表重新打开。");
  assert.equal(extensionDetailError(409, "mcp"), "MCP 连接已被其他入口修改，请重新加载后再操作。");
  assert.equal(extensionDetailError(413, "skill"), "Skill 内容超过可打开的大小限制。");
  assert.equal(extensionDetailError(413, "mcp"), "MCP 连接内容超过可打开的大小限制。");
  assert.equal(extensionDetailError(422, "skill"), "链接中的 Skill 信息无效，请返回列表重新打开。");
  assert.equal(extensionDetailError(422, "mcp"), "链接中的 MCP 连接信息无效，请返回列表重新打开。");
  assert.equal(extensionDetailError(undefined, "mcp"), "暂时无法打开此 MCP 连接，请重试。");
  assert.equal(extensionDetailError(500, "skill"), "暂时无法打开此 Skill，请重试。");
});

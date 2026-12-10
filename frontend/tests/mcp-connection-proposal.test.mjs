import assert from "node:assert/strict";
import test from "node:test";
import { activityItem } from "../app/conversation-display.ts";
import { mcpProposalCredentials, mcpProposalDecisionBody, mcpProposalDetails, mcpProposalHref }
  from "../features/chat/mcp-connection-proposal-state.ts";

test("只有本地提案事件可以显示确认表单", () => {
  const event = { call_id: "call", execution_id: "receipt", status: "completed", kind: "tool",
    label: "准备 MCP 连接", mcp_connection_proposal: true };
  assert.equal(activityItem({ ...event, name: "propose_mcp_connection" }).mcp_connection_proposal, true);
  assert.equal(activityItem({ ...event, name: "mcp_external_test" }).mcp_connection_proposal, undefined);
});

test("空凭据和取消不发送请求头，部分填写不能提交", () => {
  const names = ["Authorization", "X-API-Key"];
  assert.deepEqual(mcpProposalCredentials(names, ["", "  "]), {});
  assert.ok(mcpProposalCredentials(names, ["test-only", ""]).error);
  const { headers } = mcpProposalCredentials(names, ["Bearer test-only", "alternate"]);
  assert.deepEqual(mcpProposalDecisionBody("confirm", headers), { decision: "confirm", headers: {
    Authorization: "Bearer test-only", "X-API-Key": "alternate",
  } });
  assert.deepEqual(mcpProposalDecisionBody("confirm"), { decision: "confirm" });
  assert.deepEqual(mcpProposalDecisionBody("cancel", headers), { decision: "cancel" });
});

test("确认状态必须包含有效连接 ID，单独解析公开配置字段", () => {
  const config = { name: "资料", url: "https://example.invalid/mcp", transport: "sse", header_names: ["Authorization"] };
  assert.deepEqual(mcpProposalDetails({ ...config, status: "pending", headers: { Authorization: "test-only" } }),
    { ...config, status: "pending" });
  assert.equal(mcpProposalDetails({ ...config, status: "confirmed", connection_id: "../" }), null);
  const connectionId = "15c12b3e-35ad-4b45-a992-03a349affe33";
  assert.equal(mcpProposalDetails({ ...config, status: "confirmed", connection_id: connectionId }).connection_id, connectionId);
  assert.equal(mcpProposalHref(connectionId), `/extensions/mcp/${connectionId}`);
});

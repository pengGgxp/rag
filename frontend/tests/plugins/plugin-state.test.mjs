import assert from "node:assert/strict";
import test from "node:test";
import { activityItem } from "../../app/conversation-display.ts";
import { pluginHref, pluginUploadBody, readPluginLocation, readPluginPreview, readPluginUninstall } from "../../features/extensions/plugins/plugin-state.ts";

const previewId = "2a0369b1-2714-4e65-b813-5684d11a50d1";
const pluginId = "cb8779f4-3a2d-45e1-9c15-6cf05b62008f";
const template = { id: "search", name: "团队资料", url: "https://example.invalid/mcp", transport: "streamable_http", header_names: ["Authorization"] };
const manifest = { schema_version: 1, id: "team-tools", name: "团队工具", description: "工作区插件", skills: [{ path: "skills/search" }], mcp: [template] };

test("插件地址只接受插件标签下的 UUID，详情深链可回到扩展列表", () => {
  assert.equal(readPluginLocation(`?tab=plugins&plugin=${pluginId}`), pluginId);
  assert.equal(readPluginLocation(`?tab=mcp&plugin=${pluginId}`), undefined);
  assert.equal(readPluginLocation("?tab=plugins&plugin=../../mcp"), undefined);
  assert.equal(pluginHref("../../mcp"), "/extensions?tab=plugins");
  assert.equal(pluginHref(pluginId), `/extensions?tab=plugins&plugin=${pluginId}`);
});

test("仅准确 prepare_plugin_install 完成事件携带 UUID 引用", () => {
  const event = { call_id: "call", execution_id: "run", status: "completed", kind: "tool", label: "生成插件预览",
    plugin_install_preview_id: previewId };
  assert.equal(activityItem({ ...event, name: "prepare_plugin_install" }).plugin_install_preview_id, previewId);
  assert.equal(activityItem({ ...event, name: "prepare_plugin_install_extra" }).plugin_install_preview_id, undefined);
  assert.equal(activityItem({ ...event, name: "prepare_plugin_install", status: "failed" }).plugin_install_preview_id, undefined);
  assert.equal(activityItem({ ...event, name: "prepare_plugin_install", plugin_install_preview_id: "../" }).plugin_install_preview_id, undefined);
});

test("预览校验 UUID、状态、清单形状并拒绝与对话事件不匹配的 ID", () => {
  const value = { preview_id: previewId, manifest, files: ["plugins.json", "skills/search/SKILL.md"], status: "pending" };
  assert.deepEqual(readPluginPreview(value, previewId), { ...value, plugin_id: undefined });
  assert.equal(readPluginPreview(value, pluginId), null);
  assert.equal(readPluginPreview({ ...value, preview_id: "invalid" }), null);
  assert.equal(readPluginPreview({ ...value, status: "expired" }), null);
  assert.equal(readPluginPreview({ ...value, manifest: { ...manifest, mcp: [{ ...template, transport: "ftp" }] } }), null);
  assert.equal(readPluginPreview({ ...value, status: "installed" }), null);
  assert.equal(readPluginPreview({ ...value, status: "installed", plugin_id: pluginId })?.status, "installed");
});

test("ZIP 与目录上传 FormData 保留相对包路径并拒绝混合目录", () => {
  const zip = new File(["zip"], "package.zip");
  assert.ok(pluginUploadBody([zip], false)?.get("file") instanceof File);
  const one = Object.assign(new File(["a"], "plugins.json"), { webkitRelativePath: "Plugin/plugins.json" });
  const two = Object.assign(new File(["b"], "SKILL.md"), { webkitRelativePath: "Plugin/skills/SKILL.md" });
  const form = pluginUploadBody([one, two], true);
  assert.deepEqual(form?.getAll("paths"), ["plugins.json", "skills/SKILL.md"]);
  assert.equal(pluginUploadBody([one, Object.assign(two, { webkitRelativePath: "Other/file" })], true), null);
});

test("卸载预览校验确认摘要、文件清单和改动状态", () => {
  const valid = { confirmation: "a".repeat(64), files: [".plugins/team-tools/plugins.json"], modified: true };
  assert.deepEqual(readPluginUninstall(valid), valid);
  assert.equal(readPluginUninstall({ ...valid, confirmation: "bad" }), null);
  assert.equal(readPluginUninstall({ ...valid, files: ["../secret"] }), null);
  assert.equal(readPluginUninstall({ ...valid, modified: 1 }), null);
});

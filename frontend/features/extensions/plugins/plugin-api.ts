import { ApiError, request } from "../../../app/api";
import { pluginUuid, readPluginPreview, readPluginUninstall, type Plugin, type PluginPreview, type PluginUninstall } from "./plugin-state";

export const PLUGINS_API = "/agent/plugins";
export const pluginPath = (id: string) => `${PLUGINS_API}/${encodeURIComponent(id)}`;
export const pluginPreviewPath = (id: string) => `${PLUGINS_API}/previews/${encodeURIComponent(id)}`;
export const pluginMcpPath = (id: string, key: string) => `${pluginPath(id)}/mcp/${encodeURIComponent(key)}`;

export function pluginJson(method: string, body: unknown) {
  return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

export async function installPlugin(preview: PluginPreview) {
  if (preview.status !== "pending" || !pluginUuid(preview.preview_id)) throw new Error("预览无法安装");
  return request<Plugin>(`${PLUGINS_API}/install`, pluginJson("POST", { preview_id: preview.preview_id }));
}

export async function fetchPluginPreview(path: string, options?: RequestInit, expectedId?: string) {
  const data = await request<unknown>(path, { ...options, cache: "no-store" });
  const preview = readPluginPreview(data, expectedId);
  if (!preview) throw new Error("插件预览信息不完整，请重新预览。");
  return preview;
}

export async function fetchPluginUninstall(path: string, options?: RequestInit): Promise<PluginUninstall> {
  const value = readPluginUninstall(await request<unknown>(path, { ...options, cache: "no-store" }));
  if (!value) throw new Error("卸载范围信息不完整，请重新检查。");
  return value;
}

export function pluginFailure(cause: unknown, fallback: string) {
  if (cause instanceof ApiError) {
    if (cause.status === 401) return "请重新登录后再试。";
    if (cause.status === 403) return "当前无权执行此操作。";
    if ([404, 409, 413, 422].includes(cause.status) && typeof cause.detail === "string" && /[\u3400-\u9FFF]/.test(cause.detail))
      return cause.detail;
  }
  return fallback;
}

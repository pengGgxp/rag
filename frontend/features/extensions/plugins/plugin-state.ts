export type PluginMcp = {
  id: string; name: string; url: string; transport: "streamable_http" | "sse"; header_names: string[];
};

export type PluginManifest = {
  schema_version: 1; id: string; name: string; description: string;
  skills: { path: string }[]; mcp: PluginMcp[];
};

export type Plugin = {
  id: string; manifest: PluginManifest; directory: string; status: "installed" | "modified" | "missing";
  bindings: Record<string, { connection_id: string | null; status: "ready" | "pending" | "missing" }>;
};

export type PluginPreview = {
  preview_id: string; manifest: PluginManifest; files: string[];
  status: "pending" | "installed" | "removed"; plugin_id?: string | null;
};

export type PluginUninstall = { confirmation: string; files: string[]; modified: boolean };

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function pluginUuid(value: unknown): string | undefined {
  return typeof value === "string" && value.length === 36 && uuid.test(value) ? value : undefined;
}

export const PLUGINS_HREF = "/extensions?tab=plugins";

export function pluginHref(id: string) {
  return pluginUuid(id) ? `${PLUGINS_HREF}&plugin=${encodeURIComponent(id)}` : PLUGINS_HREF;
}

export function readPluginLocation(search: string) {
  const params = new URLSearchParams(search);
  const id = params.get("plugin");
  return params.get("tab") === "plugins" ? pluginUuid(id) : undefined;
}

/** 只有对应工具的完成事件能携带可操作的插件预览引用。 */
export function pluginActivityPreviewId(event: { name: string; status: string; plugin_install_preview_id?: unknown }) {
  return event.name === "prepare_plugin_install" && event.status === "completed"
    ? pluginUuid(event.plugin_install_preview_id) : undefined;
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === "string");
}

/** 对话事件只携带引用，所有待确认内容取自同一预览接口。 */
export function readPluginPreview(value: unknown, expectedId?: string): PluginPreview | null {
  if (!record(value) || !pluginUuid(value.preview_id) || !strings(value.files)) return null;
  if (expectedId && value.preview_id !== expectedId) return null;
  const status = value.status;
  if (status !== "pending" && status !== "installed" && status !== "removed") return null;
  if (status === "installed" && !pluginUuid(value.plugin_id)) return null;
  const manifest = value.manifest;
  if (!record(manifest) || manifest.schema_version !== 1 || typeof manifest.id !== "string"
      || typeof manifest.name !== "string" || typeof manifest.description !== "string"
      || !Array.isArray(manifest.skills) || !manifest.skills.every(entry => record(entry) && typeof entry.path === "string")
      || !Array.isArray(manifest.mcp) || !manifest.mcp.every(entry => record(entry) && typeof entry.id === "string"
        && typeof entry.name === "string" && typeof entry.url === "string" && strings(entry.header_names)
        && (entry.transport === "streamable_http" || entry.transport === "sse"))) return null;
  return { preview_id: value.preview_id as string, files: value.files, status,
    manifest: manifest as PluginManifest, plugin_id: pluginUuid(value.plugin_id) };
}

export function readPluginUninstall(value: unknown): PluginUninstall | null {
  if (!record(value) || typeof value.confirmation !== "string" || !/^[a-f0-9]{64}$/.test(value.confirmation)
      || !strings(value.files) || value.files.some(path => !path || path.startsWith("/")
        || path.split(/[\\/]/).some(part => part === ".." || part === "."))
      || typeof value.modified !== "boolean") return null;
  return { confirmation: value.confirmation, files: value.files, modified: value.modified };
}

export const pluginStatus = { installed: "已安装", modified: "文件已修改", missing: "目录缺失" } as const;

/** 目录选择返回的路径含所选目录名；只移除这一层，保留包内路径及顺序。 */
export function pluginUploadBody(files: File[], folder: boolean) {
  if (!files.length) return null;
  const body = new FormData();
  if (!folder) {
    body.append("file", files[0]);
    return body;
  }
  const root = files[0].webkitRelativePath?.split("/", 1)[0];
  if (!root || files.some(file => !file.webkitRelativePath?.startsWith(`${root}/`)
      || file.webkitRelativePath.length === root.length + 1)) return null;
  for (const file of files) {
    body.append("files", file);
    body.append("paths", file.webkitRelativePath.slice(root.length + 1));
  }
  return body;
}

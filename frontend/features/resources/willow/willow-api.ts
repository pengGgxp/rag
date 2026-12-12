// SVAR Willow 独立预览使用的资源库数据通道。
// 这里只调用既有真实接口，不引入离线队列、伪进度或第二套删除语义。
import { ApiError, downloadFile as downloadFileAction, request } from "../../../app/api";

/** 直列浏览条目：目录与文件共用一个 kind 判别字段。 */
export type DirectItem = {
  kind: "file" | "directory";
  name: string;
  path: string;
  content_type?: string;
  size_bytes?: number;
  updated_at?: string;
  source?: string;
  revision?: string | null;
};

/** `view=oss` 的直列响应只给游标，不给 total/offset。 */
export type DirectListing = {
  mode?: string;
  path: string;
  parent_path: string | null;
  breadcrumbs: { name: string; path: string }[];
  items: DirectItem[];
  has_more: boolean;
  next_cursor?: string | null;
};

/** 台账文件行，登记身份（link）后才有稳定 id 与 revision。 */
export type ResourceFile = {
  id: string;
  path: string;
  content_type: string;
  size_bytes: number;
  revision: string;
  availability?: string;
  updated_at?: string;
};

export type DeletePreview = {
  paths: string[];
  files: number;
  directories: number;
  confirmation: string;
  shared: boolean;
};

/** 后端冲突项：与 `mutations.transfer` 抛出的 409 detail 同构。 */
export type TransferConflict = {
  path: string;
  kind: "file" | "directory" | "type_mismatch";
  revision?: string;
  replaceable: boolean;
};

export type TransferConflictDetail = {
  message: string;
  conflicts: TransferConflict[];
};

/** 冲突结果有两种处理：保留两份，或按后端确认的替换范围替换。 */
export type ConflictChoice = "keep_both" | "replace" | "merge";

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const detail = error.detail;
    if (detail && typeof detail === "object" && "message" in detail
      && typeof (detail as { message?: unknown }).message === "string")
      return (detail as { message: string }).message;
    return error.message;
  }
  if (error instanceof Error) return error.message;
  return "操作失败，请稍后重试";
}

export function conflictDetail(error: unknown): TransferConflictDetail | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  const detail = error.detail;
  if (!detail || typeof detail !== "object") return null;
  const conflicts = (detail as { conflicts?: unknown }).conflicts;
  if (!Array.isArray(conflicts)) return null;
  return detail as TransferConflictDetail;
}

/** 浏览一层目录；有游标时只用游标翻页，避免与快照偏移错位。 */
export function browseDirectory(path: string, cursor: string | null, limit: number, signal?: AbortSignal) {
  const query = new URLSearchParams({ path, view: "oss", sort: "name", direction: "asc", limit: String(limit) });
  if (cursor) query.set("cursor", cursor);
  return request<DirectListing>(`/resources/browse?${query.toString()}`, { signal });
}

export function createDirectory(path: string, requestId: string) {
  return request<{ kind: string; name: string; path: string }>("/resources/directories", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path, request_id: requestId }),
  });
}

/** 直列文件没有稳定 ID，改名/编辑前必须按路径登记身份。 */
export function linkByPath(path: string) {
  return request<ResourceFile>("/resources/by-path/file/link", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path }),
  });
}

/**
 * 按台账 ID 取回文件。
 *
 * 深链接 `?file=<uuid>` 只带 ID 不带路径，而本页的查看器按路径工作；
 * 先取回台账条目，用它的 `path` 打开查看器，避免为深链接另造一套按 ID 的通道。
 */
export function resourceById(id: string) {
  return request<ResourceFile>(`/resources/${encodeURIComponent(id)}`);
}

export function renameFile(id: string, newPath: string, revision: string | null, requestId: string) {
  return request<ResourceFile>(`/resources/files/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ new_path: newPath, revision, request_id: requestId }),
  });
}

/** 目录改名必须带 tree_revision；目录直列不返回 revision，调用方先按需核对。 */
export function renameDirectory(path: string, newPath: string, requestId: string, revision?: string) {
  return request<{ path: string }>("/resources/directories", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path, new_path: newPath, request_id: requestId, ...(revision ? { revision } : {}) }),
  });
}

/** 移动与复制共用批量接口；冲突时后端返回 409 + conflicts 列表。 */
export function transferPaths(
  kind: "move" | "copy",
  paths: string[],
  destination: string,
  options?: {
    conflict?: "error" | "keep_both" | "replace" | "merge";
    expected?: Record<string, string>;
    requestId?: string;
  },
) {
  return request<{ moved?: string[]; copied?: string[] }>(`/resources/operations/${kind}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      paths,
      destination,
      conflict: options?.conflict ?? "error",
      expected: options?.expected ?? {},
      request_id: options?.requestId,
    }),
  });
}

export function deletePreview(paths: string[]) {
  return request<DeletePreview>("/resources/operations/delete-preview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ paths }),
  });
}

export function deletePaths(paths: string[], confirmation: string, requestId: string) {
  return request<{ deleted: string[]; files: number; directories: number }>("/resources/operations/delete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ paths, confirmation, request_id: requestId }),
  });
}

/** 上传直接走既有上传接口，冲突策略由调用方决定。 */
export function uploadFile(file: File, directory: string, conflict: "error" | "keep_both" | "replace") {
  const body = new FormData();
  body.append("file", file, file.name);
  body.append("directory", directory);
  body.append("conflict", conflict);
  body.append("request_id", requestId());
  return request<ResourceFile>("/resources", { method: "POST", body });
}

/** 新建文本文档：与正式页一致，走 `/files` PUT 空正文创建。 */
export function createTextFile(path: string, requestId: string) {
  return request<{ id?: string }>("/files", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path, content: "", content_type: "text/plain", request_id: requestId }),
  });
}

/** 目录树修订：目录直列不返回 revision，改名/移动前按需向删除预览核对一次。 */
export async function directoryRevision(path: string) {
  const value = await deletePreview([path]);
  return value.confirmation;
}

/**
 * 全工作区搜索。
 *
 * 与正式页一致走 `/resources/browse?q=`：非空 q 由服务端跨目录匹配，单页最多 500 项；
 * 不按已加载的当前层过滤，避免分页未加载的内容搜不到。
 */
export function searchResources(keyword: string, limit = 200) {
  const query = new URLSearchParams({ q: keyword, limit: String(limit) });
  return request<DirectListing>(`/resources/browse?${query.toString()}`);
}

/**
 * 存储用量。
 *
 * 后端返回的允许项远不止这两个字段（下载额度、保留天数、套餐等），本页只用
 * 已用/上限展示容量；缺失时界面保持静默，不编造容量。
 */
export function storageAllowances() {
  return request<{ used_bytes: number; limit_bytes: number } & Record<string, unknown>>("/storage/allowances");
}

/** 下载走按路径直链，避免为直列文件抢建台账身份。 */
export function downloadUrl(path: string) {
  return `/resources/by-path/file/download?path=${encodeURIComponent(path)}`;
}

/**
 * 下载按路径条目。
 *
 * 与正式页一致：先带会话请求，失败时给出可执行的下一步，不用裸链接冒充下载。
 */
export async function downloadFile(path: string, name: string) {
  await downloadFileAction(downloadUrl(path), name);
}

export function requestId() {
  const random = globalThis.crypto?.randomUUID?.();
  return random ? random.slice(0, 32) : `${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

export function joinPath(parent: string, name: string) {
  return parent === "/" || !parent ? name : `${parent}/${name}`;
}

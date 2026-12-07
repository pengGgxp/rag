"use client";

import { API_URL, ApiError, request } from "./api";
import { cachedPreview, clearPreviewCache } from "./resource-preview-cache";

/**
 * 预览引用。台账内文件用 ID 定位；OSS 目录直列的文件没有台账 ID，
 * 因此单独用路径引用，绝不借用 ID 语义冒充已有文件。
 */
export type FileReference =
  | { type: "resource" | "attachment" | "document"; id: string; name: string }
  | { type: "resource-path"; path: string; name: string };
export type FileAccess = {
  id: string; filename: string; content_type: string; size_bytes: number; revision: string;
  kind: "image" | "pdf" | "docx" | "pptx" | "text" | "unsupported";
  etag: string; headers: Record<string, string>; url: string; expires_at: number;
};
export function fileEndpoint(file: FileReference) {
  // 按路径的预览授权与下载走独立入口，服务端从路径重新核对权限与对象状态。
  if (file.type === "resource-path") return "/resources/by-path/file";
  return `${file.type === "resource" ? "/resources" : file.type === "document" ? "/documents" : "/chat/attachments"}/${encodeURIComponent(file.id)}`;
}
export function fileDownload(file: FileReference) {
  if (file.type === "resource-path") return `${fileEndpoint(file)}/download?path=${encodeURIComponent(file.path)}`;
  return `${fileEndpoint(file)}/${file.type === "attachment" ? "content" : "download"}`;
}
/** 预览缓存的隔离键：同一路径与同一台账文件不能共用缓存条目。 */
export function fileIdentity(file: FileReference) {
  return file.type === "resource-path" ? `path:${file.path}` : `${file.type}:${file.id}`;
}

export class FileReaderSession {
  access!: FileAccess;
  private renewing?: Promise<void>;
  constructor(readonly file: FileReference, readonly scope: string, readonly signal: AbortSignal) {}
  async validate() {
    this.signal.throwIfAborted();
    try {
      // 首次按路径授权只提交路径；服务端签发它自己的 revision，后续核验沿用该值，
      // 避免把目录列表推导的旧 revision 当成预览修订而误判冲突。
      const payload = this.file.type === "resource-path"
        ? { path: this.file.path, ...(this.access?.revision ? { revision: this.access.revision } : {}) }
        : { revision: this.access?.revision };
      const next = await request<FileAccess>(`${fileEndpoint(this.file)}/preview-access`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload), signal: this.signal,
      });
      this.signal.throwIfAborted();
      this.access = next;
    } catch (error) {
      if (error instanceof ApiError && [401, 403, 404, 409, 410].includes(error.status)) {
        await clearPreviewCache(this.scope.split(":")[0]);
        throw new Error(error.status === 409 ? "文件已更新，请重新打开预览" : "文件已删除或无权查看，请重新选择");
      }
      this.signal.throwIfAborted();
      throw new Error("文件暂时无法打开，请重试或下载查看");
    }
  }
  private async renew() {
    if (!this.renewing) this.renewing = this.validate().finally(() => { this.renewing = undefined; });
    await this.renewing;
  }
  async read(range?: [number, number]): Promise<Blob> {
    this.signal.throwIfAborted();
    if (!this.access || this.access.expires_at * 1000 <= Date.now() + 10_000) await this.renew();
    const access = this.access;
    if (range && (range[0] < 0 || range[1] > access.size_bytes || range[0] >= range[1]))
      throw new Error("文件读取范围无效，请重新打开");
    if (!range && access.size_bytes > (access.kind === "docx" || access.kind === "pptx" ? 50 : 200) * 1024 * 1024)
      throw new Error("文件较大，请下载后查看");
    const blob = await cachedPreview(this.scope, access.revision, fileIdentity(this.file), async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const headers = new Headers(this.access.headers);
        if (range) headers.set("Range", `bytes=${range[0]}-${range[1] - 1}`);
        let response: Response;
        try {
          const document = this.file.type === "document";
          const url = document ? `${API_URL.replace(/\/$/, "")}${this.access.url}` : this.access.url;
          response = await fetch(url, { credentials: document ? "include" : "omit", referrerPolicy: "no-referrer",
            headers, signal: this.signal, cache: "no-store" });
        } catch (error) {
          this.signal.throwIfAborted();
          throw new Error("文件未能加载，请重试或下载查看");
        }
        if ([401, 403].includes(response.status) && !attempt) { await this.renew(); continue; }
        if ([404, 409, 412].includes(response.status)) {
          await clearPreviewCache(this.scope.split(":")[0]);
          throw new Error("文件已更新或删除，请重新打开");
        }
        if (!response.ok) throw new Error("文件未能加载，请重试或下载查看");
        const actualEtag = response.headers.get("ETag");
        if (!actualEtag || actualEtag.replaceAll('"', "") !== access.etag.replaceAll('"', "")) {
          await clearPreviewCache(this.scope.split(":")[0]);
          throw new Error("文件已更新，请重新打开预览");
        }
        if (range && (response.status !== 206 || response.headers.get("Content-Range") !== `bytes ${range[0]}-${range[1]-1}/${access.size_bytes}`))
          throw new Error("文件未完整接收，请重试");
        const result = await response.blob();
        if (result.size !== (range ? range[1] - range[0] : access.size_bytes)) throw new Error("文件未完整接收，请重试");
        return result;
      }
      throw new Error("文件链接已失效，请重试");
    }, range);
    this.signal.throwIfAborted();
    return blob;
  }
}

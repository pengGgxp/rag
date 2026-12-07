"use client";

import { API_URL, ApiError, sessionHeaders } from "../../app/api";

export const RESOURCE_ARCHIVE_ENDPOINT = "/resources/by-path/archive";
const DEFAULT_ARCHIVE_NAME = "资源库.zip";

/** 从下载响应头取文件名；服务端按 RFC 5987 编码中文名称。 */
export function resourceArchiveFilename(header: string | null, fallback = DEFAULT_ARCHIVE_NAME): string {
  if (!header) return fallback;
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header);
  const plain = encoded
    ? encoded[1]
    : /filename="?([^";]+)"?/i.exec(header)?.[1];
  if (!plain) return fallback;
  let decoded = plain;
  try {
    decoded = decodeURIComponent(plain);
  } catch {
    // 编码异常时继续使用原始值，最终仍会经过下面的路径与控制字符清理。
  }
  const cleaned = decoded
    .split(/[\\/]/)
    .pop()
    ?.replace(/[\u0000-\u001f\u007f]/g, "")
    .trim();
  return cleaned || fallback;
}

/**
 * 把选中的文件与整个目录打包下载为 ZIP。
 *
 * 打包、路径校验与导出计量都由服务端完成；这里只负责携带会话 CSRF 头、
 * 传递取消信号，并在完整响应到达后触发浏览器保存，不读取半成品内容。
 *
 * Args:
 *     paths: 资源库内的相对路径列表，可同时包含文件和目录。
 *     signal: 可选的取消信号，切换范围或关闭入口时中止请求。
 *
 * Returns:
 *     下载触发后完成；文件名优先使用服务端下发的名称。
 *
 * Raises:
 *     ApiError: 未选择内容、路径非法、超出限制、额度不足、服务不可用或
 *         响应异常时抛出，调用方负责展示其中的可执行提示。
 */
export async function downloadResourceArchive(paths: string[], signal?: AbortSignal): Promise<void> {
  if (!paths.length) throw new ApiError(422, "请选择要下载的文件或文件夹");
  let response: Response;
  try {
    response = await fetch(`${API_URL}${RESOURCE_ARCHIVE_ENDPOINT}`, {
      method: "POST",
      credentials: "include",
      headers: sessionHeaders({ headers: { "Content-Type": "application/json" } }),
      body: JSON.stringify({ paths }),
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiError(0, "无法连接服务，请检查网络后重试");
  }
  if (response.status === 401) window.dispatchEvent(new Event("rag-session-expired"));
  if (!response.ok) {
    const data: unknown = await response.json().catch(() => ({}));
    const detail = data && typeof data === "object" && "detail" in data ? data.detail : undefined;
    throw new ApiError(
      response.status,
      typeof detail === "string" ? detail : `打包下载失败 (${response.status})`,
      detail,
    );
  }
  let blob: Blob;
  try {
    blob = await response.blob();
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiError(0, "下载中断，请重试");
  }
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = resourceArchiveFilename(response.headers.get("content-disposition"));
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

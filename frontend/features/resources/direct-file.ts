"use client";

import { request } from "../../app/api";
import type { ResourceFile } from "../../app/resource-library";

/**
 * 直列浏览的文件条目没有台账 ID，只在需要显式编辑或改名时按路径登记。
 *
 * Args:
 *     path: 资源库内的完整相对路径，必须是当前账号前缀下的真实对象。
 *     signal: 可选的取消信号，入口关闭或切换目标时中止请求。
 *
 * Returns:
 *     该路径当前对应的 ResourceFile；后续的文本读取和改名继续使用它的 ID 与 revision。
 *
 * Raises:
 *     ApiError: 路径不存在、无权访问或对象已变化时由传输层原样抛出，调用方负责展示。
 */
export async function linkResourceByPath(path: string, signal?: AbortSignal): Promise<ResourceFile> {
  return request<ResourceFile>("/resources/by-path/file/link", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path }),
    signal,
  });
}

/** 直列条目按路径下载原文件，仍由服务端做鉴权和出口计量。 */
export function directDownload(path: string) {
  return `/resources/by-path/file/download?path=${encodeURIComponent(path)}`;
}

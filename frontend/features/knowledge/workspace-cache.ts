import type { KnowledgeBase, SourceDocument } from "../../app/workspace-types";

/**
 * 知识工作台的模块级 stale-while-revalidate 缓存。
 *
 * 切换知识库时路由参数变化会让页面重新挂载，组件内的 `useRef` 缓存会丢失，
 * 因此把最近一次的知识库列表和文档列表放在模块内存中：新挂载可以先渲染缓存，
 * 再静默核对服务端数据。缓存只存在当前页面会话的内存里，不写入
 * localStorage/sessionStorage，也不跨账号复用；键包含当前用户 ID，重新挂载或
 * 切换账号后只能读取本账号自己的条目。
 */
const librariesByUser = new Map<string, KnowledgeBase[]>();
const documentsByUser = new Map<string, Map<string, SourceDocument[]>>();

const USER_CACHE_LIMIT = 8;
const DOCUMENT_CACHE_LIMIT = 12;

export function readCachedLibraries(userId: string): KnowledgeBase[] | undefined {
  return librariesByUser.get(userId);
}

export function cacheLibraries(userId: string, libraries: KnowledgeBase[]) {
  librariesByUser.delete(userId);
  librariesByUser.set(userId, libraries);
  while (librariesByUser.size > USER_CACHE_LIMIT) {
    const oldest = librariesByUser.keys().next().value;
    if (oldest === undefined) return;
    librariesByUser.delete(oldest);
  }
}

export function readCachedDocuments(userId: string, libraryId: string): SourceDocument[] | undefined {
  return documentsByUser.get(userId)?.get(libraryId);
}

export function cacheDocuments(userId: string, libraryId: string, documents: SourceDocument[]) {
  let byLibrary = documentsByUser.get(userId);
  if (!byLibrary) {
    byLibrary = new Map();
    documentsByUser.set(userId, byLibrary);
  }
  byLibrary.delete(libraryId);
  byLibrary.set(libraryId, documents);
  while (byLibrary.size > DOCUMENT_CACHE_LIMIT) {
    const oldest = byLibrary.keys().next().value;
    if (oldest === undefined) return;
    byLibrary.delete(oldest);
  }
}

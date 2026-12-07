/**
 * 资源库默认目录的「类型 + 名称」排序与 OSS 整层加载。
 *
 * 默认目录视图按类型分组展示，但 OSS 单层直列只支持按名称升序翻页，
 * 因此这里先收齐当前层的全部页，再在客户端做一次全局排序；台账回退由
 * 服务端按 ``sort=type`` 返回第一批结果，不在本模块内抓完。
 */
import {
  advanceCursor,
  browseEndpoint,
  browseGroup,
  collectBrowseRows,
  pageMode,
  trackCursors,
  type BrowseTarget,
  type PageMode,
} from "./direct-browse";

/** 可参与默认目录排序的最小行结构；排序不改变行本身。 */
export type SortableResource = {
  kind: "file" | "directory";
  name: string;
  path: string;
  content_type?: string;
};

/** 整层收集的单页上限；浏览接口允许的最大 limit 为 500，取满以减少整层请求轮次。 */
export const FULL_LAYER_PAGE_SIZE = 500;

/** 面包屑，沿用浏览接口返回的形状。 */
export type DirectoryBreadcrumb = { name: string; path: string };

/** 一次浏览响应中本模块关心的字段。 */
export type DirectoryListingPage<T> = {
  items: T[];
  mode?: PageMode;
  has_more: boolean;
  next_cursor?: string | null;
  total?: number;
  breadcrumbs?: DirectoryBreadcrumb[];
};

/** 发起一页浏览请求；由调用方注入，组件与测试共用同一收口。 */
export type DirectoryPageFetcher<T> = (endpoint: string, signal: AbortSignal) => Promise<DirectoryListingPage<T>>;

/**
 * 默认目录整层加载的结果。
 *
 * ``oss`` 表示已收齐当前层并在客户端全局排序；``legacy`` 表示服务端实际回退到
 * 台账，调用方使用已返回的首页并继续按 offset 分页，而不是把整层抓完。
 */
export type DirectoryListingOutcome<T> =
  | { mode: "oss"; rows: T[]; breadcrumbs: DirectoryBreadcrumb[] }
  | { mode: "legacy"; page: DirectoryListingPage<T> };

/** 是否为 ASCII 数字。 */
function isDigit(code: number) {
  return code >= 48 && code <= 57;
}

/** 去掉数字段前导零；全零按 ``"0"`` 处理，保证数值相同的数字段长度可比。 */
function digitsValue(digits: string) {
  return digits.replace(/^0+/, "") || "0";
}

/**
 * 名称自然排序比较器。
 *
 * 数字段按数值大小比较（``file2`` 在 ``file10`` 前），其余字符按小写后的编码值
 * 比较；小写后完全相同时再用原始字符串兜底。这样不依赖 ``Intl.Collator`` 的
 * 区域设置，浏览器与 Node 会得到同一顺序。
 *
 * Args:
 *     left: 左侧文本。
 *     right: 右侧文本。
 *
 * Returns:
 *     负数、0 或正数，语义与 ``Array.prototype.sort`` 的比较函数一致。
 */
function naturalCompare(left: string, right: string) {
  const a = left.toLowerCase(), b = right.toLowerCase();
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    const charA = a.charCodeAt(i), charB = b.charCodeAt(j);
    if (isDigit(charA) && isDigit(charB)) {
      const startA = i, startB = j;
      while (i < a.length && isDigit(a.charCodeAt(i))) i++;
      while (j < b.length && isDigit(b.charCodeAt(j))) j++;
      const numberA = digitsValue(a.slice(startA, i)), numberB = digitsValue(b.slice(startB, j));
      if (numberA.length !== numberB.length) return numberA.length - numberB.length;
      if (numberA !== numberB) return numberA < numberB ? -1 : 1;
      // 数值相同（含前导零差异）时继续比较后续字符，由末尾的原始字符串兜底。
      continue;
    }
    if (charA !== charB) return charA - charB;
    i++; j++;
  }
  if (i < a.length) return 1;
  if (j < b.length) return -1;
  return left === right ? 0 : left < right ? -1 : 1;
}

/**
 * 文件的分组键：优先扩展名（大小写不敏感），没有扩展名时回落 MIME；
 * 两者都没有的文件归入最后。
 *
 * Args:
 *     row: 文件行。
 *
 * Returns:
 *     ``key`` 为分组标识，``unknown`` 表示无法归类、应排在已知类型之后。
 */
function fileGroup(row: SortableResource) {
  const dot = row.name.lastIndexOf(".");
  if (dot >= 0) {
    const extension = row.name.slice(dot + 1).trim().toLowerCase();
    if (extension) return { key: extension, unknown: false };
  }
  // MIME 可能带 charset 等参数，只取主类型参与分组。
  const mime = (row.content_type ?? "").split(";")[0].trim().toLowerCase();
  if (mime && mime !== "application/octet-stream") return { key: mime, unknown: false };
  return { key: "", unknown: true };
}

/** 名称自然升序；同名时用路径兜底，保证不同页合并后的顺序稳定。 */
function compareNameAndPath(left: SortableResource, right: SortableResource) {
  const byName = naturalCompare(left.name, right.name);
  return byName || naturalCompare(left.path, right.path);
}

/**
 * 默认目录行比较：文件夹在前；文件先按分组键、再按名称、最后按路径。
 */
function compareRows(left: SortableResource, right: SortableResource) {
  if (left.kind !== right.kind) return left.kind === "directory" ? -1 : 1;
  if (left.kind === "directory") return compareNameAndPath(left, right);
  const leftGroup = fileGroup(left), rightGroup = fileGroup(right);
  if (leftGroup.unknown !== rightGroup.unknown) return leftGroup.unknown ? 1 : -1;
  const byGroup = naturalCompare(leftGroup.key, rightGroup.key);
  return byGroup || compareNameAndPath(left, right);
}

/**
 * 按默认目录规则排序：文件夹在前，文件按类型分组，组内名称自然升序。
 *
 * Args:
 *     rows: 当前目录的条目；顺序任意，函数不会修改它。
 *
 * Returns:
 *     排好序的新数组，元素仍是原来的行对象。
 */
export function sortResourcesByTypeAndName<T extends SortableResource>(rows: readonly T[]): T[] {
  return [...rows].sort(compareRows);
}

/** 把端点里的单页上限提到整层收集使用的最大页大小。 */
function fullLayerEndpoint(endpoint: string) {
  if (/([?&])limit=\d+/.test(endpoint)) return endpoint.replace(/([?&])limit=\d+/, `$1limit=${FULL_LAYER_PAGE_SIZE}`);
  return `${endpoint}${endpoint.includes("?") ? "&" : "?"}limit=${FULL_LAYER_PAGE_SIZE}`;
}

/**
 * 该浏览目标是否适用默认目录的整层加载。
 *
 * 只接管「显式直列、未搜索、未按来源筛选、非选择器、类型排序」的当前目录；
 * 其余组合沿用原有加载路径。
 */
function defaultTypeBrowse(target: BrowseTarget) {
  return target.direct && !target.select && !target.query.trim() && !target.source && target.sort === "type";
}

/**
 * 默认目录视图的整层加载与全局排序。
 *
 * 只在首屏或刷新（非续页）时调用：一次收齐当前层的全部页后返回完整列表，
 * 调用方不应再用返回结果去续页。OSS 保持键序翻页；台账按 ``sort=type``
 * 分页。每页取服务端允许的最大页大小，不递归子目录。
 *
 * Args:
 *     target: 浏览目标；``direct`` 必须为 ``true`` 且 ``sort`` 为 ``type``。
 *     fetchPage: 发起一页浏览请求，通常包一层 ``request``。
 *     signal: 取消信号；切换目录或刷新时中止，整层收集不产生部分结果。
 *
 * Returns:
 *     ``null`` 表示该目标不适用，调用方沿用原有加载路径；``oss`` 表示已收齐并
 *     全局排序，含首响应的面包屑；``legacy`` 表示服务端实际回退到台账，调用方
 *     应从返回的首页继续走 offset 分页。
 *
 * Raises:
 *     AbortError: 取消时由 ``signal`` 抛出，且不会发出后续请求。
 *     Error: 服务端游标缺失、重复或页间分页方式变化时，提示刷新后重试，
 *         绝不把截断结果当成完整列表。
 */
export async function sortDirectoryListing<T extends SortableResource>(
  target: BrowseTarget,
  fetchPage: DirectoryPageFetcher<T>,
  signal: AbortSignal,
): Promise<DirectoryListingOutcome<T> | null> {
  if (!defaultTypeBrowse(target)) return null;
  signal.throwIfAborted();
  const layerTarget = target;
  const fetchFullPage: DirectoryPageFetcher<T> = (endpoint, nextSignal) => fetchPage(fullLayerEndpoint(endpoint), nextSignal);
  const first = await fetchFullPage(browseEndpoint(layerTarget, {}), signal);
  signal.throwIfAborted();
  // 首响应没有 mode: "oss" 说明服务端回退到台账：交给调用方按 sort=type 正常分页，
  // 这里不继续抓完，否则会把台账整层拉进客户端、丢掉它自己的分页与总数语义。
  if (pageMode(first) !== "oss") return { mode: "legacy", page: first };
  // 首屏已到手，续页从它的游标与历史开始，与全选共用同一套严格游标判断。
  const seeded = advanceCursor(
    trackCursors(null, browseGroup(layerTarget)),
    null,
    first.has_more,
    first.next_cursor ?? null,
  );
  if (!seeded.ok) throw new Error(seeded.reason);
  const collected = await collectBrowseRows<T>(layerTarget, {
    rows: first.items,
    mode: "oss",
    hasMore: first.has_more,
    cursor: seeded.cursor,
    track: seeded.track,
  }, fetchFullPage, signal);
  return { mode: "oss", rows: sortResourcesByTypeAndName(collected.rows), breadcrumbs: first.breadcrumbs ?? [] };
}

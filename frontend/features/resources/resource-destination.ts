/**
 * 资源移动/复制目的地弹窗的纯规则。
 *
 * 目的地按层浏览 OSS 单层目录，只把文件夹作为可进入的目标。组件负责渲染与请求，
 * 这里集中维护「路径比较」「目录页推进」「不可选自身或后代」这类可独立验证的判断，
 * 避免把分页语义和路径边界散落在 JSX 里。
 *
 * 所有路径都直接使用服务端返回或当前浏览状态里的原值：后端已经解码并校验过 OSS
 * 路径（含 Unicode、字面 `%2F`、空格等），前端再做 trim、NFC 或 percent 解码只会
 * 得到另一个目录，因此比较与提交都不做二次加工。
 */

import {
  advanceCursor,
  browseEndpoint,
  BROWSE_REFRESH_NEEDED,
  continuation,
  mergeByPath,
  pageMode,
  trackCursors,
  browseGroup,
  type BrowseTarget,
  type CursorTrack,
  type PageMode,
} from "./direct-browse";

/** 移动与复制共用的操作类型。 */
export type DestinationMode = "copy" | "cut";

/** 服务端返回的浏览条目；文件条目会被忽略，只保留文件夹。 */
export type DestinationItem = {
  kind?: string | null;
  name?: string | null;
  path?: string | null;
};

/** 一个目录层级的文件夹列表。 */
export type DestinationEntry = { name: string; path: string };

/** 目的地面包屑，根目录固定为「我的资源」。 */
export type DestinationCrumb = { name: string; path: string };

/** 一页目录浏览响应；`mode` 缺省表示服务端回退到台账分页。 */
export type DestinationPage = {
  mode?: string | null;
  items?: readonly DestinationItem[];
  has_more: boolean;
  next_cursor?: string | null;
};

/** 续页参数：只有服务端实际声明 `mode: "oss"` 时才带游标。 */
export type DestinationPageRequest = {
  mode?: PageMode | null;
  cursor?: string | null;
  offset?: number;
};

/** 当前层已加载的文件夹与续页位置。 */
export type DestinationLevel = {
  path: string;
  rows: DestinationEntry[];
  /** 台账分页已消费的原始条目数，作为下一页 offset；OSS 分页不使用。 */
  loaded: number;
  /** 服务端实际使用的分页方式；尚未请求第一页时为 null。 */
  mode: PageMode | null;
  hasMore: boolean;
  /** 下一次续页要带上的游标；OSS 首屏后才有值。 */
  cursor: string | null;
  track: CursorTrack;
};

/** 目的地被禁止的原因；`null` 表示可以作为目标。 */
export type DestinationBlocker = "root-selected" | "selected" | "inside-selected";

/** 一次自动跟随的默认页数上限，超出后由界面提供显式续页。 */
export const DESTINATION_AUTO_PAGES = 3;

/**
 * 判断目标位置是否被所选路径禁止。
 *
 * 复制或移动文件夹时，目标不能是它本身，也不能位于它内部；根目录永远允许，
 * 除非选择里本身就包含根目录（正常界面不会出现，保守拦截）。路径按原值做
 * **路径段前缀**比较：``a`` 是 ``a/b`` 的上级，但不是 ``ab`` 的上级；不 trim、
 * 不合并斜杠、不做 Unicode 或 percent 归一化。
 *
 * Args:
 *     destination: 当前准备作为目的地的文件夹路径。
 *     selectedPaths: 本次复制或移动所选的路径。
 *
 * Returns:
 *     禁止原因；可以作为目的地时返回 ``null``。
 */
export function destinationBlocker(
  destination: string,
  selectedPaths: readonly string[],
): DestinationBlocker | null {
  if (selectedPaths.includes("")) return "root-selected";
  if (!destination) return null;
  for (const selected of selectedPaths) {
    if (destination === selected) return "selected";
    if (destination.startsWith(`${selected}/`)) return "inside-selected";
  }
  return null;
}

/**
 * 把禁止原因写成面向用户的一句话。
 *
 * Args:
 *     blocker: ``destinationBlocker`` 的结果。
 *     mode: 当前是复制还是移动。
 *
 * Returns:
 *     说明为什么当前位置不能作为目的地，并指出返回上级。
 */
export function destinationBlockerText(blocker: DestinationBlocker, mode: DestinationMode): string {
  const verb = mode === "copy" ? "复制" : "移动";
  if (blocker === "root-selected") return "不能将整个资源库作为操作对象";
  if (blocker === "selected") return `这是正在${verb}的文件夹，不能选择它本身`;
  return `当前位置在正在${verb}的文件夹内，请返回上级选择其他位置`;
}

/**
 * 生成目的地面包屑。
 *
 * Args:
 *     path: 当前浏览到的目录路径。
 *
 * Returns:
 *     从「我的资源」到当前目录的层级；根目录只有一项。
 */
export function destinationCrumbs(path: string): DestinationCrumb[] {
  const parts = path ? path.split("/") : [];
  return [
    { name: "我的资源", path: "" },
    ...parts.map((part, index) => ({ name: part, path: parts.slice(0, index + 1).join("/") })),
  ];
}

/**
 * 当前目录的上一级。
 *
 * Args:
 *     path: 当前目录路径。
 *
 * Returns:
 *     上级路径；已经在根目录时仍返回空字符串。
 */
export function destinationParent(path: string): string {
  const index = path.lastIndexOf("/");
  return index < 0 ? "" : path.slice(0, index);
}

/**
 * 目的地浏览的请求目标。
 *
 * 目的地只关心文件夹，固定 OSS 单层直列与名称升序；搜索和来源筛选不参与，
 * 否则服务端会回退到台账语义并混入与当前层级无关的结果。
 *
 * Args:
 *     path: 要列出的目录路径。
 *
 * Returns:
 *     可交给 ``browseEndpoint`` 的浏览目标。
 */
export function destinationTarget(path: string): BrowseTarget {
  return {
    direct: true,
    path,
    query: "",
    source: "",
    sort: "name",
    select: false,
  };
}

/**
 * 初始化一个尚未加载任何页的目录层级。
 *
 * Args:
 *     path: 目标目录路径。
 *
 * Returns:
 *     空的层级状态；``hasMore`` 为 false，避免首屏请求前误显示续页按钮。
 */
export function initialDestinationLevel(path: string): DestinationLevel {
  const target = destinationTarget(path);
  return {
    path,
    rows: [],
    loaded: 0,
    mode: null,
    hasMore: false,
    cursor: null,
    track: trackCursors(null, browseGroup(target, "destination")),
  };
}

/**
 * 从一页原始条目中挑出文件夹。
 *
 * 服务端同一页会混合文件和子目录；文件不能作为目的地。路径为空或不是合法目录的
 * 条目直接丢弃，名称缺失时用路径最后一段兜底。
 *
 * Args:
 *     items: 一页浏览结果。
 *
 * Returns:
 *     保留服务端顺序的文件夹列表。
 */
export function destinationRows(items: readonly DestinationItem[] = []): DestinationEntry[] {
  const rows: DestinationEntry[] = [];
  for (const item of items) {
    if (item?.kind !== "directory") continue;
    const path = typeof item.path === "string" ? item.path : "";
    if (!path) continue;
    const name = typeof item.name === "string" && item.name
      ? item.name
      : path.split("/").pop() || path;
    rows.push({ name, path });
  }
  return rows;
}

/**
 * 计算下一页请求。
 *
 * 续页必须按服务端**上一次实际返回**的分页方式发参数：OSS 用已签发的游标，
 * 台账回退用已消费的原始条目数作为 offset；首屏两者都不带。
 *
 * Args:
 *     level: 当前层级状态。
 *
 * Returns:
 *     ``ok`` 时带回请求参数；游标缺失或已用过时返回需要刷新重试的原因。
 */
export function nextDestinationPage(
  level: DestinationLevel,
): { ok: true; page: DestinationPageRequest } | { ok: false; reason: string } {
  if (level.mode === "oss") {
    const step = continuation(true, level.cursor, level.track.used);
    return step.ok
      ? { ok: true, page: { mode: "oss", cursor: step.cursor } }
      : { ok: false, reason: step.reason };
  }
  if (level.mode === "legacy") return { ok: true, page: { mode: "legacy", offset: level.loaded } };
  return { ok: true, page: {} };
}

/**
 * 合并一页响应并推进续页位置。
 *
 * 第一页由服务端决定实际模式，后续页不允许中途切换；OSS 页可以在过滤隐藏标记后
 * 没有可见目录，推进只看游标，不能因为本页没有文件夹就停在中间。台账分页若声称
 * 还有下一页却返回空页，offset 无法前进，必须提示刷新而不是无限续页。
 *
 * Args:
 *     level: 已加载的层级状态。
 *     page: 本次返回的一页。
 *
 * Returns:
 *     ``ok`` 时返回新的状态（不修改旧对象）；否则给出面向用户的原因。
 */
export function acceptDestinationLevel(
  level: DestinationLevel,
  page: DestinationPage,
): { ok: true; level: DestinationLevel } | { ok: false; reason: string } {
  // 服务端的 mode 允许为 null；pageMode 只把明确的 "oss" 当作游标分页。
  const actual = pageMode({ mode: page.mode ?? undefined });
  if (level.mode !== null && actual !== level.mode) return { ok: false, reason: BROWSE_REFRESH_NEEDED };
  const rows = destinationRows(page.items);
  if (actual === "oss") {
    const step = advanceCursor(
      level.track,
      level.mode === null ? null : level.cursor,
      Boolean(page.has_more),
      page.next_cursor ?? null,
    );
    if (!step.ok) return step;
    return {
      ok: true,
      level: {
        ...level,
        rows: mergeByPath(level.rows, rows),
        mode: actual,
        hasMore: Boolean(page.has_more),
        cursor: step.cursor,
        track: step.track,
      },
    };
  }
  if (page.has_more && !(page.items?.length ?? 0)) return { ok: false, reason: BROWSE_REFRESH_NEEDED };
  return {
    ok: true,
    level: {
      ...level,
      rows: mergeByPath(level.rows, rows),
      mode: actual,
      hasMore: Boolean(page.has_more),
      cursor: null,
      loaded: level.loaded + (page.items?.length ?? 0),
    },
  };
}

/**
 * 加载一个目录层级的文件夹。
 *
 * 默认最多连续请求若干页：很多目录里文件远多于文件夹，第一页可能完全没有子目录，
 * 这时自动再跟一页再交给用户，避免只看到「没有文件夹」的假空状态；达到上限或已经
 * 出现文件夹后停止，由界面提供显式续页。每成功合并一页都会回调，让调用方在后续页
 * 失败时仍可保留已加载内容。
 *
 * Args:
 *     level: 起始层级状态。
 *     fetchPage: 请求实现，接收 ``browseEndpoint`` 生成的路径与取消信号。
 *     signal: 关闭弹窗或切换目录时中止请求。
 *     options.maxPages: 本次最多跟进的页数，默认 ``DESTINATION_AUTO_PAGES``。
 *     options.onPage: 每成功合并一页后的回调。
 *
 * Returns:
 *     加载后的层级；仍有下一页时由调用方决定是否继续。
 *
 * Raises:
 *     Error: 续页位置无效、服务端中途切换分页方式或请求失败时原样抛出；
 *         调用方应保留 ``onPage`` 已交付的内容并提示重试。
 *     DOMException: ``signal`` 中止时抛出 ``AbortError``。
 */
export async function loadDestinationLevel(
  level: DestinationLevel,
  fetchPage: (endpoint: string, signal: AbortSignal) => Promise<DestinationPage>,
  signal: AbortSignal,
  options: { maxPages?: number; onPage?: (level: DestinationLevel) => void } = {},
): Promise<DestinationLevel> {
  const maxPages = Math.max(1, Math.floor(options.maxPages ?? DESTINATION_AUTO_PAGES));
  let current = level;
  let pages = 0;
  while (pages < maxPages && (current.mode === null || current.hasMore)) {
    signal.throwIfAborted();
    const next = nextDestinationPage(current);
    if (!next.ok) throw new Error(next.reason);
    const page = await fetchPage(browseEndpoint(destinationTarget(current.path), next.page), signal);
    signal.throwIfAborted();
    const accepted = acceptDestinationLevel(current, page);
    if (!accepted.ok) throw new Error(accepted.reason);
    current = accepted.level;
    pages += 1;
    options.onPage?.(current);
    if (current.rows.length || !current.hasMore) break;
  }
  return current;
}

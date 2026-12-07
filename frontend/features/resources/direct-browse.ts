/**
 * 资源目录浏览的请求与合并规则。
 *
 * 普通目录浏览走 OSS 单层直列：服务端按对象存储的续传标记签发游标，
 * 不返回总数，也不给文件台账 ID。这些纯函数把「怎么请求」「怎么合并」
 * 「怎么报数」从组件里分离出来，便于单独验证，避免把分页语义散落在 JSX 中。
 */

/** 一次浏览请求的目标；续页与过期判定都以它为准。 */
export type BrowseTarget = {
  /** 是否走 OSS 单层直列。 */
  direct: boolean;
  path: string;
  query: string;
  source: string;
  sort: "name" | "type" | "updated_at";
  /** 是否为聊天附件等入口复用的平面文件选择器。 */
  select: boolean;
};

/**
 * 服务端实际使用的分页方式。
 *
 * 客户端只能表达「希望直列」（``view=oss``）；服务端在未配置签名密钥、存储不支持
 * 单层列举等情况下有权回退到台账分页，并在响应里省略 ``mode``。续页参数必须以
 * 这个**实际结果**为准：把回退后的响应当成 OSS 去要游标，只会得到空游标。
 */
export type PageMode = "oss" | "legacy";
type BrowsePage = { mode?: PageMode | null; cursor?: string | null; offset?: number };
export const BROWSE_REFRESH_NEEDED = "目录内容正在变化，请刷新后重试";

/**
 * 从一次浏览响应判定真实分页方式。
 *
 * Args:
 *     response: 浏览响应；只有明确声明 ``mode: "oss"`` 才算游标分页。
 *
 * Returns:
 *     ``oss`` 表示按 ``next_cursor`` 翻页，``legacy`` 表示按 offset 翻页。
 */
export function pageMode(response: { mode?: string }): PageMode {
  return response.mode === "oss" ? "oss" : "legacy";
}

/**
 * 拼出浏览请求。
 *
 * 第一页只带浏览目标；续页按调用方给出的**上一次实际返回的分页方式**决定
 * 用游标还是 offset，而不是按本次请求意图猜测。
 *
 * Args:
 *     target: 发起请求时的浏览目标。
 *     next: 续页参数。``mode`` 缺省表示第一页；``oss`` 用 ``cursor``；
 *         ``legacy`` 用 ``offset``。
 *
 * Returns:
 *     可直接交给 ``request`` 的相对路径。
 */
export function browseEndpoint(target: BrowseTarget, next: BrowsePage = {}) {
  if (target.select) {
    return `/resources?q=${encodeURIComponent(target.query)}&source=${encodeURIComponent(target.source)}`
      + `&limit=100&offset=${next.offset ?? 0}`;
  }
  const base = `/resources/browse?path=${encodeURIComponent(target.path)}&q=${encodeURIComponent(target.query)}`
    + `&source=${encodeURIComponent(target.source)}&sort=${target.sort}&limit=100${target.direct ? "&view=oss" : ""}`;
  // OSS 续页只带游标；同时带 offset 会让服务端按两套语义各截一次。
  // 调用方应先经 continuation 确认游标存在；这里缺游标时退化为第一页，绝不发空游标。
  if (next.mode === "oss") {
    return next.cursor ? `${base}&cursor=${encodeURIComponent(next.cursor)}` : `${base}&offset=0`;
  }
  // 台账分页（含 view=oss 被服务端回退的情况）按 offset 推进。
  return `${base}&offset=${next.offset ?? 0}`;
}

/**
 * 一份结果集合的身份：账号、目录、搜索、来源、排序（选择器另算）。
 *
 * 续页只能拼进**同一份结果集合**：切换目录、搜索词、来源或排序后，旧的分页位置
 * 对新集合没有意义，用同一个身份延续会把两份列表的行混在一起。
 */
export function browseGroup(target: BrowseTarget, scope = "") {
  if (target.select) return `picker\u0000${scope}\u0000${target.query}\u0000${target.source}`;
  return `browse\u0000${scope}\u0000${target.path}\u0000${target.query}\u0000${target.source}\u0000${target.sort}`;
}

/**
 * 续页合并。
 *
 * 游标分页期间对象可能变动（新增、删除、重命名），同一路径可能被重复返回；
 * 只保留首次出现的那一行，避免重复行和重复选中。
 *
 * Args:
 *     previous: 已加载的条目。
 *     rows: 本次新到的一页。
 *
 * Returns:
 *     合并后的列表，顺序为「已加载在前、新页在后」。
 */
export function mergeByPath<T extends { path: string }>(previous: T[], rows: T[]): T[] {
  const seen = new Set(previous.map(item => item.path));
  return [...previous, ...rows.filter(item => !seen.has(item.path))];
}

/**
 * 一个目录范围的游标历史。
 *
 * 游标循环检测必须跨页累计：每一页都新建集合会让重复游标永远检测不到，
 * 翻到重复页时表现为「继续加载」反复回到同一批内容。
 */
export type CursorTrack = { group: string; used: ReadonlySet<string> };

/**
 * 开始（或延续）某个目录范围的游标历史。
 *
 * 切换目录、回到第一页或重新加载时调用，历史随之清空；
 * 同一目录内连续续页时沿用它，才能识别重复签发的游标。
 *
 * Args:
 *     previous: 上一次的游标历史。
 *     group: 当前目录范围。
 *
 * Returns:
 *     属于该目录的历史；范围不同则从空集合开始。
 */
export function trackCursors(previous: CursorTrack | null, group: string): CursorTrack {
  return previous && previous.group === group ? previous : { group, used: new Set<string>() };
}

/**
 * 推进一页游标并记录历史。
 *
 * Args:
 *     track: 当前目录的游标历史。
 *     cursor: 本次请求要使用的游标。
 *     hasMore: 服务端是否声明还有下一页。
 *     next: 服务端返回的下一页游标。
 *
 * Returns:
 *     ``ok`` 时带回新的历史与下一页游标；否则给出面向用户的原因，
 *     调用方应保留已加载内容并提示刷新，而不是把列表清空。
 */
export function advanceCursor(track: CursorTrack, cursor: string | null, hasMore: boolean, next: string | null) {
  if (usedCursor(track, cursor)) return { ok: false, reason: BROWSE_REFRESH_NEEDED } as const;
  const used = new Set(track.used);
  if (cursor) used.add(cursor);
  const step = continuation(hasMore, next, used);
  return step.ok ? { ...step, track: { group: track.group, used } } : step;
}

/** 该游标是否已经在本目录范围内用过。 */
export function usedCursor(track: CursorTrack, cursor: string | null) {
  return Boolean(cursor) && track.used.has(cursor as string);
}

/**
 * 直列续页是否可用。
 *
 * 只有 ``has_more`` 却没有游标说明服务端状态不一致；此时不能退化成按 offset
 * 猜下一页，否则会重复或漏读，应提示用户刷新。
 *
 * Args:
 *     hasMore: 服务端是否声明还有下一页。
 *     cursor: 服务端签发的下一页游标。
 *
 * Returns:
 *     ``ok`` 表示可以继续；否则给出面向用户的失败原因。
 */
export function continuation(hasMore: boolean, cursor: string | null, used: ReadonlySet<string>) {
  if (!hasMore) return { ok: true, cursor: null } as const;
  if (typeof cursor !== "string" || !cursor.trim() || used.has(cursor)) return { ok: false, reason: BROWSE_REFRESH_NEEDED } as const;
  return { ok: true, cursor } as const;
}

/** 翻完同一结果集合后再提交全选；取消或分页异常时不返回任何部分结果。 */
export async function collectBrowseRows<T extends { path: string }>(
  target: BrowseTarget,
  current: { rows: T[]; mode: PageMode | null; hasMore: boolean; cursor: string | null; track: CursorTrack },
  fetchPage: (endpoint: string, signal: AbortSignal) => Promise<{
    items: T[]; mode?: PageMode; has_more: boolean; next_cursor?: string | null;
  }>,
  signal: AbortSignal,
) {
  let { rows, mode, hasMore, cursor, track } = current;
  let offset = rows.length;
  signal.throwIfAborted();
  while (mode === null || hasMore) {
    let next: BrowsePage = {};
    if (mode === "oss") {
      const step = continuation(hasMore, cursor, track.used);
      if (!step.ok) throw new Error(step.reason);
      next = { mode, cursor: step.cursor };
    } else if (mode === "legacy") next = { mode, offset };
    const page = await fetchPage(browseEndpoint(target, next), signal);
    signal.throwIfAborted();
    const actual = pageMode(page);
    if (mode !== null && mode !== actual) throw new Error(BROWSE_REFRESH_NEEDED);
    const loaded = mode === null ? 0 : rows.length;
    rows = mode === null ? page.items : mergeByPath(rows, page.items);
    mode = actual;
    hasMore = page.has_more;
    if (mode === "oss") {
      // 隐藏标记过滤后这一页可以没有可见行；是否前进只由游标决定。
      const step = advanceCursor(track, next.cursor ?? null, hasMore, page.next_cursor ?? null);
      if (!step.ok) throw new Error(step.reason);
      track = step.track;
      cursor = step.cursor;
    } else {
      // 台账依靠 offset 前进；空末页（包括空搜索结果）是有效结果。
      if (hasMore && rows.length === loaded) throw new Error(BROWSE_REFRESH_NEEDED);
      offset += page.items.length;
    }
  }
  return { rows, mode, track };
}

/**
 * 底部状态文案。
 *
 * 直列浏览没有服务端总数（total 为 null），此时只报告真实已加载数量，
 * 不把已加载数伪装成总数。
 *
 * Args:
 *     loading: 是否正在首次加载。
 *     total: 服务端总数；``null`` 表示该浏览方式不提供总数。
 *     loaded: 当前已加载条目数。
 *     hasMore: 是否还有未加载页面。
 *
 * Returns:
 *     面向用户的一行中文状态。
 */
export function statusText(loading: boolean, total: number | null, loaded: number, hasMore: boolean) {
  if (loading) return "正在加载…";
  if (total !== null) return `${total} 个项目${hasMore ? ` · 已加载 ${loaded}` : ""}`;
  return hasMore ? `已加载 ${loaded} 个项目` : `${loaded} 个项目`;
}

/**
 * 筛选摘要里的计数。
 *
 * Args:
 *     total: 服务端总数；``null`` 表示不提供总数。
 *     loaded: 当前已加载条目数。
 *
 * Returns:
 *     带单位的计数文案；没有总数时退化为真实已加载数。
 */
export function countText(total: number | null, loaded: number) {
  return `${total ?? loaded} 项`;
}

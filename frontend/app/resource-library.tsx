"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowUp, Check, ChevronRight, Clipboard, Copy, Download, Edit3, Folder, FolderOpen, FolderInput, LayoutGrid, Link2, List, MoreVertical, Pencil, Plus, RefreshCw, Scissors, Trash2, Upload, X } from "lucide-react";
import { ApiError, downloadFile, request } from "./api";
import { useAuth } from "./auth";
import { Modal } from "./modal";
import { useAdminChanges } from "./admin/admin-changes";
import { bytes, type StorageAllowances } from "./storage-types";
import { SearchInput } from "../components/ui/search-input";
import { Tooltip } from "../components/ui/tooltip";
import { ResourceNotice } from "./resource-notice";
import { ResourcePreview, ResourceThumbnail } from "./resource-preview";
import { useResourceFilePreview } from "./resource-file-link";
import { FilterMenu } from "../components/ui/filter-menu";
import { Motion, springChoice } from "../components/ui/motion";
import { workspaceFileId } from "./workspace-file-link";
import { ResourceGridSkeleton, ResourceListSkeleton } from "../features/resources/resource-skeletons";
import { directDownload, linkResourceByPath } from "../features/resources/direct-file";
import { advanceCursor, browseEndpoint, browseGroup, BROWSE_REFRESH_NEEDED, collectBrowseRows, continuation, countText, mergeByPath, pageMode, statusText, trackCursors, type BrowseTarget, type CursorTrack, type PageMode } from "../features/resources/direct-browse";
import { resourceLocationHref, useResourceNavigation } from "../features/resources/resource-navigation";
import { ResourceDestinationDialog } from "../features/resources/resource-destination-dialog";
import { sortDirectoryListing } from "../features/resources/resource-default-sort";
import { downloadResourceArchive } from "../features/resources/resource-archive";
import "./resource-library.css";

export type ResourceFile = { id: string; path: string; content_type: string; size_bytes: number; source: string; updated_at: string; revision?: string; availability?: "pending" | "missing" | "available" };
/**
 * 目录直列返回的文件条目没有台账 ID：预览和下载直接按路径走，
 * 只有显式编辑或改名才先按路径登记，绝不伪造 UUID。
 */
export type DirectResourceFile = Omit<ResourceFile, "id"> & { id?: string };
type FileItem = DirectResourceFile & { kind: "file"; name: string };
type Item = FileItem | { kind: "directory"; name: string; path: string; revision?: string; updated_at?: string; size_bytes?: number; content_type?: string };
type DeletePreview = { paths: string[]; files: number; directories: number; confirmation: string };
type BrowseResponse = {
  mode?: PageMode; items: (Item | ResourceFile)[]; has_more: boolean; total?: number;
  next_cursor?: string | null; breadcrumbs?: { name: string; path: string }[];
};
type FileConflict = { path: string; kind: string; revision?: string; replaceable?: boolean };
type ConflictChoice = "keep_both" | "replace";
const sources: Record<string, string> = { chat_upload: "对话上传", resource_upload: "文件上传", model_output: "模型生成", platform: "平台 Skill" };
function normalizePickerRows(items: (Item | ResourceFile)[]): Item[] {
  return items.map(item => ({ ...item, kind: "file" as const, name: item.path.split("/").pop() || item.path } as Item));
}
function itemType(item: Item) {
  if (item.kind === "directory") return "文件夹";
  const extension = item.name.includes(".") ? item.name.split(".").pop()?.toLowerCase() : "";
  return ({ md: "Markdown", txt: "文本文档", pdf: "PDF 文档", doc: "Word 文档", docx: "Word 文档", xlsx: "Excel 表格", csv: "CSV 表格", py: "Python 脚本", js: "JavaScript", ts: "TypeScript", zip: "压缩包" } as Record<string, string>)[extension || ""] || (extension ? `${extension.toUpperCase()} 文件` : "文件");
}

export function ResourceLibrary({ select }: { select?: (item: ResourceFile) => Promise<void> }) {
  const { session } = useAuth();
  const [items, setItems] = useState<Item[]>([]), [path, setPath] = useState(""), [query, setQuery] = useState(""), [source, setSource] = useState(""), [sort, setSort] = useState<"name" | "type" | "updated_at">("type");
  const [crumbs, setCrumbs] = useState<{ name: string; path: string }[]>([]), [loading, setLoading] = useState(true), [error, setError] = useState("");
  const [view, setView] = useState<"grid" | "list">("grid"), [selected, setSelected] = useState<Set<string>>(new Set()), [menu, setMenu] = useState<{ x: number; y: number; item: Item } | null>(null);
  const [dialog, setDialog] = useState<"delete" | "edit" | null>(null), [busy, setBusyState] = useState(false);
  const busyRef = useRef(false);
  function setBusy(value: boolean) { busyRef.current = value; setBusyState(value); }
  // 预览统一按路径打开：台账文件在 ResourcePreview 内用 ID，直列文件用路径，两者共用同一查看器。
  const [editor, setEditor] = useState<{ item: ResourceFile; content: string; initialContent: string; revision: string } | null>(null), [clipboard, setClipboard] = useState<{ mode: "copy" | "cut"; paths: string[]; expected: Record<string, string> } | null>(null), [preview, setPreview] = useState<{ path: string; name: string; item?: ResourceFile } | null>(null);
  const [inlineEdit, setInlineEdit] = useState<{ path: string; value: string; creating?: "directory" | "file" } | null>(null);
  // stale-while-revalidate：按浏览目标缓存最近一次内容，切换回来时先显示缓存再静默核对。
  // total 为 null 表示服务端未给总数（OSS 直列），缓存与界面都不得编造。
  // mode 是服务端上次实际返回的分页方式，必须随缓存一起保存：命中缓存后继续加载
  // 若丢掉它，就只能按请求意图猜，回退到台账的目录会被当成 OSS 去要游标。
  const browseCache = useRef(new Map<string, { items: Item[]; total: number | null; hasMore: boolean; cursor: string | null; mode: PageMode | null; track: CursorTrack | null; paginationError: string; crumbs: { name: string; path: string }[] }>());
  const itemsRef = useRef<Item[]>([]);
  itemsRef.current = items;
  const loadedGroup = useRef("");
  const [revalidating, setRevalidating] = useState(false);
  const lastScope = useRef<string | null>(null);
  const resultsRef = useRef<HTMLElement>(null);
  const lastPath = useRef<string | null>(null);
  const lastSelect = useRef<boolean | null>(null);
  const inlineInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!inlineEdit || loading) return;
    const frame = requestAnimationFrame(() => { inlineInput.current?.focus(); inlineInput.current?.select(); });
    return () => cancelAnimationFrame(frame);
  }, [inlineEdit?.path, loading]);
  const [hasMore, setHasMore] = useState(false), [total, setTotal] = useState<number | null>(0), [loadingMore, setLoadingMore] = useState(false);
  const [paginationError, setPaginationError] = useState("");
  // 下一页游标只由服务端签发；缺失时是否可结束由 hasMore 和分页错误共同判定。
  const [cursor, setCursor] = useState<string | null>(null);
  const cursorRef = useRef<string | null>(null);
  cursorRef.current = cursor;
  // 游标历史必须跨页累计并按目录隔离：每页新建集合会让重复游标永远检测不到。
  const cursorTrack = useRef<CursorTrack | null>(null);
  // 当前结果集合的实际分页方式；null 表示还没拿到第一页响应。
  const pageModeRef = useRef<PageMode | null>(null);
  const [newMenu, setNewMenu] = useState<HTMLElement | null>(null), [deletePreview, setDeletePreview] = useState<DeletePreview | null>(null);
  const [conflict, setConflict] = useState<{ items: FileConflict[]; choices?: Record<string, ConflictChoice>; retry: (choice: ConflictChoice, resolutions?: Record<string, ConflictChoice>) => Promise<void> } | null>(null);
  const [discard, setDiscard] = useState<false | "close" | "reload">(false), [editorError, setEditorError] = useState("");
  const [notice, setNotice] = useState<{ text: string; destination?: string } | null>(null);
  const [destinationPicker, setDestinationPicker] = useState<{ mode: "copy" | "cut"; paths: string[]; expected: Record<string, string>; group: string } | null>(null);
  const [selectionMode, setSelectionMode] = useState(false);
  const activeArchive = useRef<AbortController | null>(null);
  const activeLoad = useRef<AbortController | null>(null);
  const [editingAddress, setEditingAddress] = useState(false), [addressDraft, setAddressDraft] = useState("");
  const addressInput = useRef<HTMLInputElement>(null), addressDisplay = useRef<HTMLDivElement>(null), selectAddress = useRef(true);
  const [quota, setQuota] = useState<StorageAllowances | null>(null);
  const input = useRef<HTMLInputElement>(null), menuRef = useRef<HTMLDivElement>(null), anchorRef = useRef<string | null>(null), longPress = useRef<number | null>(null);
  const loadGeneration = useRef(0);
  const [loadedGeneration, setLoadedGeneration] = useState(-1);
  const activeBrowse = useRef("");
  const activeSelectAll = useRef<AbortController | null>(null);
  const touchPress = useRef<{ x: number; y: number; opened: boolean } | null>(null);
  function cancelLongPress() {
    if (longPress.current) window.clearTimeout(longPress.current);
    longPress.current = null;
  }
  function itemPointerDown(item: Item, event: React.PointerEvent) {
    if (event.pointerType !== "touch") return;
    cancelLongPress();
    touchPress.current = { x: event.clientX, y: event.clientY, opened: false };
    longPress.current = window.setTimeout(() => {
      if (!touchPress.current) return;
      touchPress.current.opened = true;
      setSelected(previous => previous.has(item.path) ? previous : new Set([item.path]));
      anchorRef.current = item.path;
      setMenu({ x: 16, y: 96, item });
    }, 550);
  }
  function itemPointerMove(event: React.PointerEvent) {
    const start = touchPress.current;
    if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10) cancelLongPress();
  }
  function itemClick(item: Item, event: React.MouseEvent) {
    if (touchPress.current?.opened) {
      touchPress.current = null;
      event.preventDefault(); event.stopPropagation();
      return;
    }
    touchPress.current = null;
    selectItem(item, selectionMode ? { ctrlKey: true, metaKey: false, shiftKey: event.shiftKey } : event);
  }
  useEffect(() => () => cancelLongPress(), []);
  const canWrite = true, scope = session?.user.id ?? "";
  const linkedFile = useResourceFilePreview(scope);
  const openLinkedFile = linkedFile.open;
  useEffect(() => {
    if (select || !session) return;
    const id = workspaceFileId(window.location.href, window.location.origin);
    if (id) void openLinkedFile(id);
  }, [select, session?.user.id, openLinkedFile]);
  // 默认排序读取 OSS 当前层完整列表；按名称浏览仍支持按原游标逐页加载。
  const direct = !select && !query.trim() && !source && sort !== "updated_at";
  const browseTarget = (): BrowseTarget => ({ direct, path, query, source, sort, select: Boolean(select) });
  const browseKey = browseGroup(browseTarget(), scope);
  useLayoutEffect(() => {
    activeBrowse.current = browseKey;
    return () => {
      activeBrowse.current = "";
      ++loadGeneration.current;
      activeLoad.current?.abort();
      activeSelectAll.current?.abort();
      activeArchive.current?.abort();
    };
  }, [browseKey]);
  useAdminChanges(Boolean(editor && editor.content !== editor.initialContent), busy);
  const pushResourceLocation = useResourceNavigation(!select, next => {
    setPath(next.path); setQuery(next.query); setNotice(null); setMenu(null); setDestinationPicker(null); setConflict(null);
  });

  async function load(signal?: AbortSignal, append = false, showSkeleton = false) {
    if (activeBrowse.current !== browseKey || (append && (loadedGeneration !== loadGeneration.current || busyRef.current || !hasMore || paginationError))) return;
    activeSelectAll.current?.abort();
    activeLoad.current?.abort();
    const controller = new AbortController();
    activeLoad.current = controller;
    const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const generation = ++loadGeneration.current;
    const isCurrent = () => !requestSignal.aborted && generation === loadGeneration.current && activeBrowse.current === browseKey;
    if (append) setLoadingMore(true);
    else if (showSkeleton) setLoading(true);
    else setRevalidating(true);
    // 续页只对发起时的目标有效：请求返回时若浏览目标已切换，结果整体丢弃。
    const target = browseTarget();
    // 结果集合身份包含目录、搜索、来源与排序：任一变化都不再是同一份列表。
    const group = browseKey;
    // 只有「同一份结果集合 + 已知实际分页方式」才允许续页。首屏刷新、切换搜索/
    // 目录/排序后仍按续页处理，会把旧分页位置拼进新结果，因此一律降级为第一页。
    const resuming = append && loadedGroup.current === group && pageModeRef.current !== null;
    // 分页方式一律按服务端上次实际返回的那个来：请求带 view=oss 只表达意图，
    // 服务端可以回退到台账分页，那时必须用 offset 而不是空游标。
    const expected = resuming ? pageModeRef.current : null;
    // 新的第一页从空历史开始；刷新失败时不破坏现有结果的分页位置。
    const track = trackCursors(resuming ? cursorTrack.current : null, group);
    let page: { mode?: PageMode | null; cursor?: string | null; offset?: number } = {};
    if (resuming && expected === "oss") {
      // OSS 续页必须有游标，且不能是本结果集合已经用过的；这里只校验「能否继续」，
      // 把本次游标记进历史留到响应成功之后。
      const step = continuation(true, cursorRef.current, track.used);
      if (!step.ok) {
        browseCache.current.delete(browseKey);
        activeLoad.current = null;
        setLoadedGeneration(generation);
        setLoadingMore(false); setPaginationError(step.reason);
        return;
      }
      page = { mode: "oss", cursor: step.cursor };
    } else if (resuming) {
      // 台账分页按已加载数量推进 offset。
      page = { mode: "legacy", offset: itemsRef.current.length };
    }
    try {
      // 类型排序不能逐页执行，否则下一页的文件夹或类型可能出现在错误的位置。
      const sorted = !resuming && direct && sort === "type" ? await sortDirectoryListing<Item>(target,
        (endpoint, signal) => request<Omit<BrowseResponse, "items"> & { items: Item[] }>(endpoint, { signal }),
        requestSignal) : null;
      if (!isCurrent()) return;
      const value: BrowseResponse = sorted?.mode === "oss"
        ? { mode: "oss", items: sorted.rows, has_more: false, breadcrumbs: sorted.breadcrumbs }
        : sorted?.mode === "legacy" ? sorted.page
        : await request<BrowseResponse>(browseEndpoint(sort === "type" ? { ...target, direct: false } : target, page), { signal: requestSignal });
      if (isCurrent()) {
        const actual = pageMode(value);
        // 服务端在两页之间换了分页方式：旧位置对新方式无效，保留已加载内容并提示刷新。
        if (resuming && actual !== expected) {
          browseCache.current.delete(browseKey);
          setPaginationError(BROWSE_REFRESH_NEEDED);
          return;
        }
        const rows = select ? normalizePickerRows(value.items) : value.items as Item[];
        const previousItems = resuming ? itemsRef.current : [];
        // 游标分页可能因对象变动重复返回同一条路径，按路径去重避免重复行与重复选中。
        // 直列直接沿用服务端顺序：客户端按名称重排会破坏 OSS 键序翻页的单调性，
        // 反而让后续页插入到已显示内容中间；跟随键序则追加位置始终在末尾。
        const nextItems = resuming ? mergeByPath(previousItems, rows) : rows;
        // OSS 直列响应没有 total：保持 null，界面只报真实已加载数，不编造总数。
        const nextTotal = actual === "oss" ? null : value.total ?? previousItems.length + rows.length;
        const nextCrumbs = value.breadcrumbs ?? [];
        setItems(nextItems);
        setTotal(nextTotal);
        // 续页推进：OSS 用游标并累计历史；台账用 offset，服务端已给出 has_more。
        // 游标被判为不可继续时保留已加载结果，只提示刷新，不清空列表。
        let nextCursor: string | null = null, nextTrack = track, blocked = "";
        if (actual === "oss") {
          const step = advanceCursor(track, page.cursor ?? null, value.has_more, value.next_cursor ?? null);
          if (step.ok) {
            nextTrack = step.track;
            nextCursor = step.cursor;
          } else blocked = step.reason;
        }
        cursorTrack.current = nextTrack;
        pageModeRef.current = actual;
        // 坏游标时仍保留未完的事实，不能把截断结果当成末页全选。
        setHasMore(value.has_more);
        setPaginationError(blocked);
        setCursor(nextCursor);
        setCrumbs(nextCrumbs);
        loadedGroup.current = group;
        browseCache.current.set(browseKey, { items: nextItems, total: nextTotal, hasMore: value.has_more,
          cursor: nextCursor, mode: actual, track: cursorTrack.current, paginationError: blocked, crumbs: nextCrumbs });
        if (!resuming) {
          const available = new Set(nextItems.map(row => row.path));
          setSelected(previous => new Set([...previous].filter(itemPath => available.has(itemPath))));
        }
        setError("");
      }
    } catch (cause) { if (isCurrent()) setError(cause instanceof Error ? cause.message : "资源加载失败，请重试"); }
    finally {
      if (activeLoad.current === controller) activeLoad.current = null;
      if (isCurrent()) {
        setLoadedGeneration(generation);
        setLoading(false); setLoadingMore(false); setRevalidating(false);
      }
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    const cached = browseCache.current.get(browseKey);
    const picker = Boolean(select);
    const accountChanged = lastScope.current !== scope;
    const targetChanged = accountChanged || lastPath.current !== path || lastSelect.current !== picker;
    lastScope.current = scope;
    lastPath.current = path;
    lastSelect.current = picker;
    const hadContent = !accountChanged && itemsRef.current.length > 0;
    setLoadingMore(false);
    setPaginationError(cached?.paginationError ?? "");
    setError("");
    const showSkeleton = !cached && (targetChanged || !hadContent);
    // 切换目录、筛选或重新加载都从第一页开始：清空该目录的游标历史，
    // 否则上一轮用过的游标会让新的第一页被误判成循环。
    cursorTrack.current = null;
    pageModeRef.current = null;
    if (targetChanged) {
      setSelected(new Set());
      setSelectionMode(false);
      anchorRef.current = null;
      if (!cached) {
        // 目标没有缓存：先清空旧目录内容，再让骨架和结果只对应当前目标。
        setItems([]);
        setHasMore(false);
        setTotal(0);
        setCursor(null);
        loadedGroup.current = "";
        setCrumbs([]);
      }
    }
    if (cached) {
      setItems(cached.items);
      setHasMore(cached.hasMore);
      setTotal(cached.total);
      setCursor(cached.cursor);
      // 恢复缓存时的实际分页方式与对应游标历史，续页才不会用错参数。
      pageModeRef.current = cached.mode;
      cursorTrack.current = cached.track;
      loadedGroup.current = browseKey;
      setCrumbs(cached.crumbs);
      setLoading(false);
      setRevalidating(true);
    } else {
      setLoading(showSkeleton);
      setRevalidating(!showSkeleton && hadContent);
    }
    const timer = setTimeout(
      () => void load(controller.signal, false, showSkeleton),
      query ? 180 : 0,
    );
    return () => { clearTimeout(timer); controller.abort(); };
  }, [session?.user.id, path, query, source, sort, select]);
  useEffect(() => { try { setView(localStorage.getItem(`resource-view:${session?.user.id}`) === "list" ? "list" : "grid"); } catch {} }, [session?.user.id]);
  useEffect(() => { if (select || !session) return; const controller = new AbortController(); void request<StorageAllowances>("/storage/allowances", { signal: controller.signal }).then(value => !controller.signal.aborted && setQuota(value)).catch(() => {}); return () => controller.abort(); }, [session?.user.id, select]);
  useEffect(() => { if (editingAddress) { addressInput.current?.focus(); if (selectAddress.current) addressInput.current?.select(); } }, [editingAddress]);

  function editAddress() {
    selectAddress.current = true;
    setAddressDraft(path ? `我的资源/${path}` : "我的资源");
    setEditingAddress(true);
  }
  function closeAddress() {
    setEditingAddress(false);
    requestAnimationFrame(() => addressDisplay.current?.focus());
  }
  // 切换目录会替换整个列表：焦点还在行内时先移到仍然存在的列表容器，避免掉到 body。
  function navigateTo(nextPath: string, nextQuery = "") {
    if (resultsRef.current && document.activeElement instanceof HTMLElement
      && resultsRef.current.contains(document.activeElement)) {
      resultsRef.current.focus({ preventScroll: true });
    }
    pushResourceLocation({ path: nextPath, query: nextQuery });
    setPath(nextPath);
    setQuery(nextQuery);
    setNotice(null); setMenu(null);
  }
  function updateQuery(nextQuery: string) {
    pushResourceLocation({ path, query: nextQuery }, { replace: true });
    setQuery(nextQuery); setNotice(null);
  }
  async function copyFolderAddress() {
    try {
      const url = new URL(resourceLocationHref(window.location.href, { path, query: "" }), window.location.origin);
      url.searchParams.delete("file");
      await navigator.clipboard.writeText(url.href);
      setNotice({ text: "已复制文件夹地址" });
    } catch {
      setError("无法复制文件夹地址，请从浏览器地址栏复制");
    }
  }
  function navigateAddress() {
    const destination = addressDraft.trim().replace(/\\/g, "/").replace(/^我的资源(?:\/|$)/, "").replace(/^\/+|\/+$/g, "");
    if (destination.split("/").some(part => part === ".." || part === ".")) {
      setError("请输入有效的资源路径，不要包含 . 或 ..");
      return;
    }
    navigateTo(destination);
    closeAddress();
  }

  function selectItem(item: Item, event: Pick<React.MouseEvent, "ctrlKey" | "metaKey" | "shiftKey">) {
    setMenu(null);
    setSelected(previous => {
      const next = new Set(event.ctrlKey || event.metaKey || event.shiftKey ? previous : []);
      if (event.shiftKey && anchorRef.current) {
        const paths = items.map(value => value.path), first = paths.indexOf([...previous][0]), last = paths.indexOf(item.path);
        const anchor = paths.indexOf(anchorRef.current);
        paths.slice(Math.min(anchor < 0 ? first : anchor, last), Math.max(anchor < 0 ? first : anchor, last) + 1).forEach(value => next.add(value));
      } else if (event.ctrlKey || event.metaKey) {
        if (next.has(item.path)) next.delete(item.path); else next.add(item.path);
      } else next.add(item.path);
      anchorRef.current = item.path;
      return next;
    });
  }
  async function open(item: Item) {
    if (busyRef.current || loading) return;
    if (item.kind === "directory") { navigateTo(item.path); return; }
    setMenu(null);
    // 直列文件没有台账 ID：选择器里按路径登记后再交给调用方，其他地方直接按路径预览。
    if (select) {
      setBusy(true);
      try { await select(await ensureLinked(item)); }
      catch (cause) { setError(cause instanceof Error ? cause.message : "选择失败，请重试"); }
      finally { setBusy(false); }
      return;
    }
    setPreview({ path: item.path, name: item.name });
  }
  /** 只有需要台账 ID 的显式操作（编辑、改名、选择器）才按路径登记。 */
  async function ensureLinked(item: Item): Promise<ResourceFile> {
    if (item.kind !== "file") throw new Error("文件夹不支持该操作");
    if (item.id) return item as ResourceFile;
    const value = await linkResourceByPath(item.path);
    // 登记结果只补进当前行，不改变路径身份，避免列表因为 ID 变化而重排。
    setItems(previous => previous.map(row => row.path === item.path ? { ...row, ...value, kind: "file" as const, name: row.name } : row));
    return value;
  }
  async function edit(item: Item) {
    if (busyRef.current || loading) return;
    if (!item.content_type) { setPreview({ path: item.path, name: item.name }); return; }
    if (item.content_type.startsWith("text/") || /\.(md|txt|csv|json|py|js|ts|tsx|jsx|html|css|sh|yaml|yml)$/i.test(item.path)) {
      setBusy(true);
      try {
        const linked = await ensureLinked(item);
        const value = await request<{ content: string; revision: string }>(`/files/${linked.id}/text`);
        setEditor({ item: linked, content: value.content, initialContent: value.content, revision: value.revision });
        setEditorError(""); setDiscard(false); setDialog("edit");
      } catch (cause) { setError(cause instanceof Error ? cause.message : "文件无法打开"); }
      finally { setBusy(false); }
    } else setPreview({ path: item.path, name: item.name });
  }
  /** 下载：有台账 ID 走原下载入口，直列文件按路径下载，两者都由服务端计量。 */
  async function downloadFrom(item: Item) {
    if (item.kind !== "file") return;
    const name = item.name || item.path.split("/").pop() || "文件";
    const url = item.id ? `/resources/${item.id}/download` : directDownload(item.path);
    await downloadFile(url, name);
  }
  async function downloadSelection() {
    if (!selected.size || busyRef.current || loadedGeneration !== loadGeneration.current || loadedGroup.current !== browseKey) return;
    const rows = items.filter(item => selected.has(item.path));
    if (rows.length !== selected.size) return;
    setMenu(null); setError(""); setNotice(null);
    const controller = new AbortController();
    activeArchive.current = controller;
    setBusy(true);
    const single = rows.length === 1 && rows[0].kind === "file";
    try {
      if (single) await downloadFrom(rows[0]);
      else {
        setNotice({ text: "正在准备 ZIP 下载…" });
        await downloadResourceArchive(rows.map(item => item.path), controller.signal);
      }
      if (!controller.signal.aborted) setNotice({ text: "已发起下载" });
    } catch (cause) {
      if (!controller.signal.aborted) {
        setNotice(null);
        setError(cause instanceof Error ? cause.message : "下载失败，请重试");
      }
    } finally {
      if (activeArchive.current === controller) {
        activeArchive.current = null;
        setBusy(false);
      }
    }
  }
  /**
   * 取单个目录的树修订号。
   *
   * 目录直列不返回目录修订，而移动、复制和改名都要按 tree_revision 比对；
   * 删除预览返回的 confirmation 正是该路径的 tree_revision，因此只在真正需要时
   * 按需核对一次，既不降低冲突校验，也不让普通浏览多付代价。
   *
   * Args:
   *     path: 目录的完整相对路径。
   *
   * Returns:
   *     服务端按当前文件与目录台账算出的树修订号。
   *
   * Raises:
   *     ApiError: 目录已不存在或无权访问时原样抛出，由调用方提示重新加载。
   */
  async function directoryRevision(path: string): Promise<string> {
    const value = await request<DeletePreview>("/resources/operations/delete-preview", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ paths: [path] }),
    });
    return value.confirmation;
  }
  /** 为选中路径补齐期望修订：列表已有 revision 时直接使用，目录缺修订时按需核对。 */
  async function expectedRevisions(paths: string[]) {
    const entries = await Promise.all(paths.map(async path => {
      const item = itemsRef.current.find(row => row.path === path);
      if (!item) return null;
      if (item.revision) return [path, item.revision] as const;
      if (item.kind !== "directory") return null;
      return [path, await directoryRevision(path)] as const;
    }));
    return Object.fromEntries(entries.filter((entry): entry is readonly [string, string] => entry !== null));
  }
  function showConflict(cause: unknown, retry: (choice: ConflictChoice, expected: Record<string, string>, resolutions?: Record<string, ConflictChoice>) => Promise<void>) {
    const detail = cause instanceof ApiError ? cause.detail as { conflicts?: FileConflict[] } | undefined : undefined;
    if (!detail?.conflicts?.length) return false;
    const conflicts = detail.conflicts;
    setConflict({ items: conflicts, retry: (choice, resolutions) => retry(choice, Object.fromEntries(conflicts.filter(item => item.revision).map(item => [item.path, item.revision!])), resolutions) });
    return true;
  }
  async function upload(files: File[], choice = "error", expected: Record<string, string> = {}) {
    if (!files.length || busyRef.current || !canWrite) return; setBusy(true); setError("");
    for (let index = 0; index < files.length; index++) {
      const file = files[index], target = path ? `${path}/${file.name}` : file.name;
      try { const body = new FormData(); body.set("file", file); body.set("directory", path); body.set("conflict", choice); body.set("request_id", crypto.randomUUID()); if (expected[target]) body.set("revision", expected[target]); await request("/resources", { method: "POST", body }); }
      catch (cause) {
        showConflict(cause, (next, versions) => upload(files.slice(index), next, versions)) || setError(cause instanceof Error ? cause.message : "上传失败，请重新选择文件重试");
        setBusy(false); await load(undefined, false, false); return;
      }
    }
    setBusy(false); await load(undefined, false, false);
  }
  function createNew(kind: "directory" | "file") {
    if (busy || !canWrite) return;
    setNewMenu(null); updateQuery("");
    const base = kind === "directory" ? "新建文件夹" : "新建文本文档.txt";
    let name = base, count = 2;
    while (items.some(item => item.name === name)) { name = kind === "file" ? `新建文本文档 (${count++}).txt` : `${base} (${count++})`; }
    // 待命名项只是当前界面的编辑草稿，不伪装成后端数据行，也不占用多选/删除集合。
    const pendingPath = path ? `${path}/${name}` : name;
    setSelected(new Set());
    setInlineEdit({ path: pendingPath, value: name, creating: kind });
  }
  async function saveInlineEdit() {
    if (!inlineEdit || busy) return;
    const value = inlineEdit.value.trim();
    if (!value) { setError("名称不能为空，请输入文件或文件夹名称"); return; }
    const renameTarget = inlineEdit.creating ? null : items.find(value => value.path === inlineEdit.path);
    if (!inlineEdit.creating && !renameTarget) { setInlineEdit(null); return; }
    const basePath = inlineEdit.creating ? inlineEdit.path : renameTarget!.path;
    const parent = basePath.includes("/") ? basePath.slice(0, basePath.lastIndexOf("/")) : "";
    const newPath = parent ? `${parent}/${value}` : value;
    setBusy(true); setError("");
    try {
      if (inlineEdit.creating === "directory") await request("/resources/directories", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path: newPath, request_id: crypto.randomUUID() }) });
      else if (inlineEdit.creating === "file") await request("/files", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path: newPath, content: "", content_type: "text/plain", request_id: crypto.randomUUID() }) });
      else if (renameTarget!.kind === "directory") {
        // 目录改名沿用原接口：直列不返回目录修订，先按需核对 tree_revision 再提交，
        // 保持服务端的同名冲突与并发校验强度不下降。
        const revision = renameTarget!.revision ?? await directoryRevision(renameTarget!.path);
        await request("/resources/directories", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path: renameTarget!.path, new_path: newPath, revision, request_id: crypto.randomUUID() }) });
      } else {
        // 直列文件没有台账 ID：改名是显式操作，先按路径登记再改名，避免猜 UUID。
        const linked = await ensureLinked(renameTarget!);
        await request(`/resources/files/${linked.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path: linked.path, new_path: newPath, revision: linked.revision, request_id: crypto.randomUUID() }) });
      }
      setInlineEdit(null); await load(undefined, false, false); setSelected(new Set([newPath])); anchorRef.current = newPath;
    } catch (cause) { setError(cause instanceof Error ? cause.message : "名称无效或已存在，请修改名称后重试"); }
    finally { setBusy(false); }
  }
  function cancelInlineEdit() {
    setInlineEdit(null);
  }
  function startRename(item: Item) {
    if (!canWrite || busy) return;
    setMenu(null); setSelected(new Set([item.path])); anchorRef.current = item.path; setInlineEdit({ path: item.path, value: item.name });
  }
  function copySelection(mode: "copy" | "cut") {
    // 列表里已有的修订先作期望值；目录缺修订时在真正复制/移动前按需核对。
    const known = Object.fromEntries(items.filter(item => selected.has(item.path) && item.revision).map(item => [item.path, item.revision!]));
    setClipboard({ mode, paths: [...selected], expected: known }); setMenu(null);
  }
  async function beginDelete() {
    if (!canWrite || busy) return;
    setMenu(null); setBusy(true); setError("");
    try { const value = await request<DeletePreview>("/resources/operations/delete-preview", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ paths: [...selected] }) }); setDeletePreview(value); setDialog("delete"); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "无法确认删除范围，请刷新后重新选择"); }
    finally { setBusy(false); }
  }
  async function removeSelected() {
    if (!deletePreview) return;
    setBusy(true);
    try { await request("/resources/operations/delete", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ paths: deletePreview.paths, confirmation: deletePreview.confirmation, request_id: crypto.randomUUID() }) }); setDialog(null); setDeletePreview(null); await load(undefined, false, false); }
    catch (cause) { const detail = cause instanceof ApiError ? cause.detail as { preview?: DeletePreview } | undefined : undefined; if (detail?.preview) setDeletePreview(detail.preview); setError(cause instanceof Error ? cause.message : "删除失败，请重试"); }
    finally { setBusy(false); }
  }
  function chooseDestination(mode: "copy" | "cut") {
    if (!selected.size || !canWrite || busyRef.current || loadedGeneration !== loadGeneration.current || loadedGroup.current !== browseKey) return;
    setMenu(null); setError(""); setNotice(null);
    const expected = Object.fromEntries(items.filter(item => selected.has(item.path) && item.revision).map(item => [item.path, item.revision!]));
    setDestinationPicker({ mode, paths: [...selected], expected, group: browseKey });
  }
  async function transfer(paths: string[], destination: string, mode: "copy" | "cut", expected: Record<string, string> = {}, choice = "error", resolutions: Record<string, ConflictChoice> = {}, retryCount = 0, report = false) {
    if (!canWrite || busyRef.current) return; setBusy(true); setError("");
    let versions = expected;
    try {
      // 首次尝试补齐缺失的目录修订；冲突重试时已带服务端最新修订，不再重复核对。
      if (!retryCount) versions = { ...(await expectedRevisions(paths)), ...expected };
      const result = await request<{ targets: string[] }>(`/resources/operations/${mode === "copy" ? "copy" : "move"}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ paths, destination, expected: versions, conflict: choice, resolutions, request_id: crypto.randomUUID() }) });
      if (activeBrowse.current !== browseKey) return;
      if (mode === "cut" && !report) setClipboard(null);
      if (report) {
        const count = result.targets.length;
        setNotice({ text: count ? `已${mode === "copy" ? "复制" : "移动"} ${count} 项` : "所选项目已在目标文件夹", destination });
      }
      await load(undefined, false, false);
    }
    catch (cause) { if (activeBrowse.current === browseKey) showConflict(cause, (next, conflicts, choices) => transfer(paths, destination, mode, { ...versions, ...conflicts }, next, { ...resolutions, ...choices }, retryCount + 1, report)) || setError(cause instanceof Error ? cause.message : "操作失败，请刷新后重试"); }
    finally { setBusy(false); }
  }
  async function paste() { if (clipboard) await transfer(clipboard.paths, path, clipboard.mode, clipboard.expected); }
  async function selectAll() {
    if (busyRef.current || loadedGeneration !== loadGeneration.current || activeBrowse.current !== browseKey) return;
    if (loadedGroup.current !== browseKey || paginationError) return;
    const controller = new AbortController();
    activeSelectAll.current = controller;
    const { signal } = controller;
    setBusy(true);
    setError("");
    try {
      const target = browseTarget();
      const mode = pageModeRef.current;
      const result = await collectBrowseRows(target, {
        rows: mode === null ? [] : items, mode, hasMore, cursor: cursorRef.current,
        track: trackCursors(cursorTrack.current, browseKey),
      }, async (endpoint, signal) => {
        const page = await request<BrowseResponse>(endpoint, { signal });
        return { ...page, items: target.select ? normalizePickerRows(page.items) : page.items as Item[] };
      }, signal);
      // 刷新、切换结果集合或卸载后，不得写回旧目录的列表、缓存或选择。
      if (signal.aborted) return;
      const { rows, mode: actual, track } = result;
      cursorTrack.current = track;
      pageModeRef.current = actual;
      setItems(rows); setHasMore(false); setCursor(null);
      const count = actual === "oss" ? null : rows.length;
      setTotal(count);
      browseCache.current.set(browseKey, { items: rows, total: count,
        hasMore: false, cursor: null, mode: actual, track, paginationError: "", crumbs });
      // 选中集合按路径取值，不受展示顺序影响。
      setSelected(new Set(rows.map(item => item.path)));
    } catch (cause) {
      if (!signal.aborted) setError(cause instanceof Error ? cause.message : "无法选择全部项目，请重试");
    } finally {
      if (activeSelectAll.current === controller) {
        activeSelectAll.current = null;
        setBusy(false);
      }
    }
  }
  function closeEditor() { if (editor && editor.content !== editor.initialContent) { setDiscard("close"); return; } setDialog(null); setEditor(null); }
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (dialog || select || menu || destinationPicker?.group === browseKey || conflict || preview || busyRef.current || event.defaultPrevented) return;
      if (event.target instanceof HTMLElement && event.target.closest('input, textarea, select, [contenteditable="true"]')) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") { event.preventDefault(); void selectAll(); }
      else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "c") { event.preventDefault(); copySelection("copy"); }
      else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "x" && canWrite) { event.preventDefault(); copySelection("cut"); }
      else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "v") { event.preventDefault(); void paste(); }
      else if (event.key === "Delete" && selected.size && canWrite) { event.preventDefault(); void beginDelete(); }
      else if (event.key === "F2" && selected.size === 1 && canWrite) { const item = items.find(value => selected.has(value.path)); if (item) startRename(item); }
      else if ((event.key === "Backspace" || (event.altKey && event.key === "ArrowUp")) && path) { event.preventDefault(); navigateTo(path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ""); }
      else if (event.key === "Enter" && !selectionMode && selected.size === 1 && !(event.target instanceof HTMLElement && event.target.closest('button, a'))) { const item = items.find(value => selected.has(value.path)); if (item) void open(item); }
    }
    window.addEventListener("keydown", onKey); return () => window.removeEventListener("keydown", onKey);
  }, [items, selected, path, clipboard, dialog, select, canWrite, menu, destinationPicker, conflict, preview, selectionMode, browseKey, loading, loadedGeneration, hasMore, paginationError, crumbs]);

  useLayoutEffect(() => {
    if (!menu) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const element = menuRef.current;
    if (element) {
      const bounds = element.getBoundingClientRect();
      element.style.left = `${Math.max(12, Math.min(menu.x, window.innerWidth - bounds.width - 12))}px`;
      element.style.top = `${Math.max(12, Math.min(menu.y, window.innerHeight - bounds.height - 12))}px`;
    }
    const onMenuKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); setMenu(null); requestAnimationFrame(() => opener?.focus()); return; }
      const buttons = menuRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)');
      if (!buttons?.length) return;
      const currentIndex = Array.from(buttons).indexOf(document.activeElement as HTMLButtonElement);
      if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); buttons[(currentIndex + (event.key === "ArrowDown" ? 1 : buttons.length - 1)) % buttons.length]?.focus(); }
      if (event.key === "Enter" && document.activeElement instanceof HTMLButtonElement) { event.preventDefault(); document.activeElement.click(); }
    };
    window.addEventListener("keydown", onMenuKey); requestAnimationFrame(() => menuRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus());
    return () => window.removeEventListener("keydown", onMenuKey);
  }, [menu]);

  const grid = !select && view === "grid";
  const selectionReady = selected.size > 0 && !busy && loadedGeneration === loadGeneration.current && loadedGroup.current === browseKey;
  const search = <SearchInput className="resource-search" label="搜索资源" placeholder="搜索资源" value={query} onChange={event => updateQuery(event.target.value)} onClear={() => updateQuery("")} />;
  const sourceFilter = <FilterMenu label="来源" value={source} onChange={setSource} width={180}
    options={[{ value: "", label: "全部来源" }, ...Object.entries(sources).map(([value, label]) => ({ value, label }))]} />;
  // 新建时的待命名行是界面草稿而不是后端数据：不进入 items、不参与多选/删除/骨架。
  const draft = inlineEdit?.creating ? inlineEdit : null;
  const creatingDraft = draft ? <div className={`resource-item resource-draft ${grid ? "resource-card" : "resource-row"} resource-item-selected`} aria-label="新建项目">
    <div className="resource-item-open">
      <span className="workspace-file-icon" aria-hidden="true">{draft.creating === "directory" ? <Folder size={grid ? 44 : 20} strokeWidth={1.4} /> : <Edit3 size={grid ? 44 : 20} strokeWidth={1.4} />}</span>
      <div className="resource-item-copy">
        <span className="resource-item-name">
          <input ref={inlineInput} className="resource-inline-input" aria-label="输入新项目名称" autoFocus value={draft.value} onChange={event => setInlineEdit({ ...draft, value: event.target.value })} onClick={event => event.stopPropagation()} onKeyDown={event => {
            event.stopPropagation();
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Enter") { event.preventDefault(); void saveInlineEdit(); }
            if (event.key === "Escape") { event.preventDefault(); cancelInlineEdit(); }
          }} />
        </span>
        <span className="resource-item-meta">{draft.creating === "directory" ? "文件夹" : "文本文档"} · 按 Enter 创建</span>
      </div>
    </div>
    {!grid && !select && <><span className="resource-list-type">—</span><span className="resource-list-path">—</span><span className="resource-list-size">—</span><span className="resource-list-date">—</span></>}
    <div className="resource-item-bottom">
      <div className="resource-item-actions">
        <button type="button" className="icon-button" aria-label="创建" onClick={event => { event.stopPropagation(); void saveInlineEdit(); }}><Check size={16} /></button>
        <button type="button" className="icon-button" aria-label="取消新建" onClick={event => { event.stopPropagation(); cancelInlineEdit(); }}><X size={16} /></button>
      </div>
    </div>
  </div> : null;
  return <div className={`resource-library ${select ? "resource-picker-v2" : "workspace-explorer"}`} onClick={() => setMenu(null)}>
    {!select && <div className="workspace-address-bar">
      <Tooltip content="返回上级（Alt + ↑）"><button type="button" className="icon-button" aria-label="返回上级" disabled={!path || busy} onClick={() => navigateTo(path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "")}><ArrowUp size={18} /></button></Tooltip>
      <div className={`workspace-address ${editingAddress ? "workspace-address-editing" : ""}`}>
        {editingAddress ? <input ref={addressInput} aria-label="地址栏" value={addressDraft} spellCheck={false} autoComplete="off" onChange={event => setAddressDraft(event.target.value)} onBlur={() => setEditingAddress(false)} onKeyDown={event => {
          event.stopPropagation();
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter") { event.preventDefault(); navigateAddress(); }
          if (event.key === "Escape") { event.preventDefault(); closeAddress(); }
        }} /> : <div ref={addressDisplay} className="workspace-breadcrumbs" role="group" aria-label="当前路径，双击或按 Enter 编辑" tabIndex={0} onDoubleClick={event => { event.preventDefault(); editAddress(); }} onKeyDown={event => {
          if (event.target !== event.currentTarget) return;
          if (event.key === "Enter" || event.key === "F2") { event.preventDefault(); event.stopPropagation(); editAddress(); }
          else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) { event.preventDefault(); event.stopPropagation(); selectAddress.current = false; setAddressDraft(event.key); setEditingAddress(true); }
        }}>{(crumbs.length ? crumbs : [{ name: "资源库", path: "" }]).map((crumb, index, entries) => <span key={crumb.path}><button type="button" aria-current={crumb.path === path ? "location" : undefined} onClick={event => { if (event.detail > 1 || crumb.path === path) return; navigateTo(crumb.path); }}>{crumb.name}</button>{index < entries.length - 1 && <ChevronRight size={14} />}</span>)}</div>}
      </div>
      <Tooltip content="复制文件夹地址"><button type="button" className="icon-button" aria-label="复制文件夹地址" onClick={() => void copyFolderAddress()}><Link2 size={17} /></button></Tooltip>
      {search}
    </div>}
    <div className="resource-browser-toolbar" role="group" aria-label={select ? "筛选文件" : "文件操作"}>
      {select ? <>{search}{sourceFilter}</> : <>
        <div className="workspace-file-commands">
          <button type="button" className="workspace-command" disabled={!canWrite || busy} aria-expanded={!!newMenu} onClick={event => setNewMenu(event.currentTarget)}><Plus size={17} />新建</button>
          <input ref={input} type="file" multiple hidden onChange={event => { void upload(Array.from(event.target.files ?? [])); event.target.value = ""; }} />
          <button type="button" className="primary" disabled={!canWrite || busy} onClick={() => input.current?.click()}><Upload size={16} />上传</button>
          <span className="workspace-command-divider" aria-hidden="true" />
          <Tooltip content="复制（Ctrl + C）"><button type="button" className="icon-button" disabled={!selected.size || busy} aria-label="复制" onClick={() => copySelection("copy")}><Copy size={17} /></button></Tooltip>
          <Tooltip content="剪切（Ctrl + X）"><button type="button" className="icon-button" disabled={!canWrite || !selected.size || busy} aria-label="剪切" onClick={() => copySelection("cut")}><Scissors size={17} /></button></Tooltip>
          <Tooltip content="粘贴（Ctrl + V）"><button type="button" className="icon-button" disabled={!canWrite || !clipboard?.paths.length || busy} aria-label="粘贴" onClick={() => void paste()}><Clipboard size={17} /></button></Tooltip>
          <Tooltip content="删除（Delete）"><button type="button" className="icon-button" disabled={!canWrite || !selected.size || busy} aria-label="删除" onClick={() => void beginDelete()}><Trash2 size={17} /></button></Tooltip>
        </div>
      </>}
      <div className="resource-toolbar-tail">
        {!select && <>{sourceFilter}<FilterMenu label="排序" value={sort} onChange={value => setSort(value as typeof sort)} width={160}
          options={[{ value: "type", label: "按类型和名称" }, { value: "name", label: "按名称" }, { value: "updated_at", label: "按修改时间" }]} />
          <div className="resource-view-switch" role="group" aria-label="浏览方式">{(["grid", "list"] as const).map(mode => <Tooltip content={mode === "grid" ? "卡片" : "列表"} key={mode}><button type="button" aria-label={mode === "grid" ? "卡片" : "列表"} aria-pressed={view === mode} onClick={() => { setView(mode); try { localStorage.setItem(`resource-view:${session.user.id}`, mode); } catch {} }}>{mode === "grid" ? <LayoutGrid size={17} /> : <List size={18} />}</button></Tooltip>)}</div>
        </>}
        <Tooltip content="刷新"><button type="button" className="icon-button" aria-label="刷新资源" aria-disabled={loading || revalidating || busy} onClick={() => { if (loading || revalidating || busy) return; void load(undefined, false, false); }}><RefreshCw size={17} className={loading || revalidating ? "spin" : undefined} /></button></Tooltip>
      </div>
    </div>
    {!select && <ResourceNotice />}
    {(select || query || source) && <div className="resource-browser-summary"><span>{select ? "选择文件" : query ? "搜索结果" : sources[source]}<small>{loading ? "正在加载" : `${countText(total, items.length)}${query ? " · 全部资源" : ""}`}</small></span>{!select && <button type="button" className="workspace-command" onClick={() => { updateQuery(""); setSource(""); }}>清除筛选</button>}</div>}
    {!select && notice && <div className="resource-operation-notice"><span role="status">{notice.text}</span>{notice.destination !== undefined && <button type="button" className="workspace-command" onClick={() => navigateTo(notice.destination!)}>前往目标目录</button>}<button type="button" className="icon-button" aria-label="关闭提示" onClick={() => setNotice(null)}><X size={16} /></button></div>}
    {!select && (selectionMode || selected.size > 0) && <div className="resource-selection-bar" role="group" aria-label="所选项目操作">
      <span role="status">已选中 {selected.size} 项</span>
      {!selectionMode && <button type="button" className="workspace-command" disabled={busy} onClick={() => setSelectionMode(true)}>继续多选</button>}
      <button type="button" className="workspace-command" disabled={!selectionReady || !canWrite} onClick={() => chooseDestination("cut")}><FolderInput size={16} />移动到…</button>
      <button type="button" className="workspace-command" disabled={!selectionReady || !canWrite} onClick={() => chooseDestination("copy")}><Copy size={16} />复制到…</button>
      <button type="button" className="workspace-command" disabled={!selectionReady} onClick={() => void downloadSelection()}><Download size={16} />下载</button>
      <button type="button" className="workspace-command" disabled={busy} onClick={() => { setSelected(new Set()); setSelectionMode(false); anchorRef.current = null; }}>取消选择</button>
    </div>}
    {(error || paginationError) && <div className="resource-browser-alert" role="alert"><span>{error || paginationError}</span><button type="button" className="secondary" disabled={busy || loading || revalidating} onClick={() => void load(undefined, false, itemsRef.current.length === 0)}>{paginationError ? "刷新" : "重试"}</button></div>}
    <section ref={resultsRef} className={`resource-browser-results ${grid ? "resource-masonry" : "resource-rows"}`} aria-label="资源内容" role="listbox" aria-multiselectable="true" aria-busy={loading || revalidating || loadingMore} tabIndex={0}>
      {!grid && !select && <div className="workspace-list-heading" aria-hidden="true"><span>名称</span><span>类型</span><span>完整路径</span><span>大小</span><span>修改时间</span><span /></div>}
      {loading ? (grid ? <ResourceGridSkeleton /> : <ResourceListSkeleton />) : !items.length && !inlineEdit?.creating && !hasMore && !paginationError ? <div className="resource-browser-empty"><FolderOpen size={36} strokeWidth={1.3} /><h2>{query || source ? "没有找到内容" : "此文件夹为空"}</h2><p>{query || source ? "试试其他关键词或清除筛选" : canWrite ? "新建文件夹或上传文件开始整理" : "此文件夹还没有内容"}</p></div> : <>{creatingDraft}{items.map(item => {
        const active = selected.has(item.path), editing = inlineEdit?.path === item.path;
        const updated = item.updated_at ? new Date(item.updated_at).toLocaleDateString("zh-CN", { month: "short", day: "numeric" }) : "—";
        const rowClass = `resource-item ${grid ? "resource-card" : "resource-row"} ${active ? "resource-item-selected" : ""} ${item.kind === "directory" ? "resource-directory" : ""}`;
        const rowHandlers = {
          onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => {
            if (event.target !== event.currentTarget) return;
            if (event.key === " ") { event.preventDefault(); selectItem(item, selectionMode ? { ctrlKey: true, metaKey: false, shiftKey: event.shiftKey } : event); }
            if (event.key === "Enter" && !selectionMode) { event.preventDefault(); void open(item); }
          },
          onClick: (event: React.MouseEvent<HTMLElement>) => itemClick(item, event),
          onDoubleClick: () => { if (!selectionMode) void open(item); },
        };
        const content = <>
          {grid && active && <span className="resource-selection-check" aria-label="已选中"><Check size={14} /></span>}
          <div className="resource-item-open"><span className="workspace-file-icon" aria-hidden="true">{item.kind === "directory" ? <Folder size={grid ? 44 : 20} strokeWidth={1.4} /> : <ResourceThumbnail item={item} scope={scope} compact={!grid} />}</span>
            <div className="resource-item-copy"><span className="resource-item-name" title={item.path}>{editing ? <input ref={inlineInput} className="resource-inline-input" aria-label={inlineEdit.creating ? "输入新项目名称" : `重命名 ${item.name}`} autoFocus value={inlineEdit.value} onChange={event => setInlineEdit({ ...inlineEdit, value: event.target.value })} onClick={event => event.stopPropagation()} onKeyDown={event => { event.stopPropagation(); if (event.nativeEvent.isComposing) return; if (event.key === "Enter") { event.preventDefault(); void saveInlineEdit(); } if (event.key === "Escape") { event.preventDefault(); void cancelInlineEdit(); } }} /> : item.name}</span>
              <span className="resource-item-meta">{itemType(item)}{item.kind === "file" && ` · ${bytes(item.size_bytes)}`}</span>
              {(select || query || !grid) && <span className="resource-item-path" title={item.path}>{item.path}</span>}
            </div>
          </div>
          {!grid && !select && <><span className="resource-list-type">{itemType(item)}</span><span className="resource-list-path" title={item.path}>{item.path}</span><span className="resource-list-size">{item.kind === "directory" ? "—" : bytes(item.size_bytes)}</span><time className="resource-list-date" dateTime={item.updated_at}>{updated}</time></>}
          {!select && <div className="resource-item-bottom">{grid && <time dateTime={item.updated_at}>{updated}</time>}<div className="resource-item-actions"><Tooltip content="更多操作"><button type="button" className="icon-button" aria-label={`更多操作 ${item.name}`} onClick={event => { event.stopPropagation(); if (!active) setSelected(new Set([item.path])); setMenu({ x: event.clientX, y: event.clientY, item }); }}><MoreVertical size={16} /></button></Tooltip></div></div>}
        </>;
        return select
          ? <Motion.div key={item.path} role="option" aria-selected={active} tabIndex={0} aria-label={item.name}
              className={rowClass} {...rowHandlers} {...springChoice}>{content}</Motion.div>
          : <article key={item.path} role="option" aria-selected={active} tabIndex={0} aria-label={item.name} draggable={canWrite && !editing}
              className={rowClass} {...rowHandlers}
              onContextMenu={event => { event.preventDefault(); if (!active) setSelected(new Set([item.path])); anchorRef.current = item.path; setMenu({ x: event.clientX, y: event.clientY, item }); }}
              onPointerDown={event => itemPointerDown(item, event)} onPointerMove={itemPointerMove} onPointerUp={cancelLongPress} onPointerCancel={cancelLongPress}
              onDragStart={event => { event.dataTransfer.setData("application/x-rag-paths", JSON.stringify(active ? [...selected] : [item.path])); event.dataTransfer.effectAllowed = "move"; }}
              onDragOver={event => item.kind === "directory" && event.preventDefault()}
              onDrop={event => { if (item.kind === "directory") { event.preventDefault(); try { const paths: string[] = JSON.parse(event.dataTransfer.getData("application/x-rag-paths") || "[]"); if (paths.length) void transfer(paths, item.path, "cut", Object.fromEntries(items.filter(value => paths.includes(value.path) && value.revision).map(value => [value.path, value.revision!]))); } catch { setError("请选择资源后拖动"); } } }}>{content}</article>;
        })}</>}
    </section>
    {!select && <div className="workspace-file-status"><span role="status" aria-live="polite" aria-atomic="true">{statusText(loading, total, items.length, hasMore)}</span>{!canWrite && <span>只读</span>}{quota && <span className="workspace-file-capacity">已用 {bytes(quota.used_bytes)} / {bytes(quota.limit_bytes)}</span>}</div>}
    {hasMore && !paginationError && <div className="workspace-load-more"><button className="secondary" disabled={loading || loadingMore || revalidating || busy} onClick={() => void load(undefined, true)}>{loadingMore ? "正在加载…" : `继续加载（已显示 ${items.length} 项）`}</button></div>}
    {newMenu && <Modal title="新建" anchor={newMenu} restoreFocusSelector=".resource-inline-input" onClose={() => setNewMenu(null)}><div className="workspace-new-options"><button className="workspace-command" onClick={() => createNew("directory")}><Folder size={17} />文件夹</button><button className="workspace-command" onClick={() => createNew("file")}><Edit3 size={17} />文本文档</button></div></Modal>}
    {menu && <div ref={menuRef} data-workspace-menu className="workspace-context-menu" style={{ left: menu.x, top: menu.y }} role="menu" onClick={event => event.stopPropagation()}>
      <button role="menuitem" onClick={() => { setMenu(null); void open(menu.item); }}><FolderOpen size={15} />打开</button>
      {query && <button role="menuitem" onClick={() => navigateTo(menu.item.path.split("/").slice(0, -1).join("/"))}><FolderOpen size={15} />打开所在文件夹</button>}
      {menu.item.kind === "file" && selected.size === 1 && <button role="menuitem" disabled={!canWrite} onClick={() => { setMenu(null); void edit(menu.item); }}><Edit3 size={15} />编辑</button>}
      <button role="menuitem" disabled={!selectionReady} onClick={() => void downloadSelection()}><Download size={15} />{selected.size > 1 || menu.item.kind === "directory" ? "打包下载" : "下载"}</button>
      <button role="menuitem" disabled={!selectionReady || !canWrite} onClick={() => chooseDestination("cut")}><FolderInput size={15} />移动到…</button>
      <button role="menuitem" disabled={!selectionReady || !canWrite} onClick={() => chooseDestination("copy")}><Copy size={15} />复制到…</button>
      <button role="menuitem" disabled={!canWrite || selected.size !== 1} onClick={() => startRename(menu.item)}><Pencil size={15} />重命名（F2）</button>
      <button role="menuitem" onClick={() => copySelection("copy")}><Copy size={15} />复制{selected.size > 1 ? ` ${selected.size} 项` : ""}</button>
      <button role="menuitem" disabled={!canWrite} onClick={() => copySelection("cut")}><Clipboard size={15} />剪切</button>
      <button role="menuitem" disabled={!canWrite} onClick={() => void beginDelete()}><Trash2 size={15} />删除{selected.size > 1 ? ` ${selected.size} 项` : ""}</button>
      <button role="menuitem" disabled={!canWrite || !!query} onClick={() => { setMenu(null); createNew("directory"); }}><Plus size={15} />新建文件夹</button>
    </div>}
    {destinationPicker?.group === browseKey && <ResourceDestinationDialog mode={destinationPicker.mode} paths={destinationPicker.paths} initialPath={path}
      onClose={() => setDestinationPicker(null)} onConfirm={destination => {
        const pending = destinationPicker;
        setDestinationPicker(null);
        if (activeBrowse.current === pending.group) void transfer(pending.paths, destination, pending.mode, pending.expected, "error", undefined, 0, true);
      }} />}
    {conflict && <Modal title="目标位置有同名项目" busy={busy} onClose={() => setConflict(null)}><ul className="workspace-conflict-list">{conflict.items.map(item => <li key={item.path}><span>{item.path}{item.kind === "type_mismatch" && "（文件与文件夹不能互相替换）"}</span>{conflict.items.length > 1 && <select aria-label={`处理 ${item.path}`} value={conflict.choices?.[item.path] || ""} onChange={event => setConflict({ ...conflict, choices: { ...conflict.choices, [item.path]: event.target.value as ConflictChoice } })}><option value="" disabled>选择处理方式</option><option value="keep_both">保留两份</option><option value="replace" disabled={item.replaceable === false}>{item.kind === "directory" ? "合并文件夹" : "替换"}</option></select>}</li>)}</ul><div className="modal-footer"><button autoFocus className="secondary" onClick={() => setConflict(null)}>取消</button><button className="secondary" disabled={busy} onClick={() => { const pending = conflict; setConflict(null); void pending.retry("keep_both"); }}>保留两份</button><button className="danger" disabled={busy || conflict.items.some(item => item.replaceable === false)} onClick={() => { const pending = conflict; setConflict(null); void pending.retry("replace"); }}>{conflict.items.every(item => item.kind === "directory") ? "合并文件夹" : "替换"}</button>{conflict.items.length > 1 && <button className="primary" disabled={busy || conflict.items.some(item => !conflict.choices?.[item.path])} onClick={() => { const pending = conflict; setConflict(null); void pending.retry("replace", pending.choices); }}>应用所选操作</button>}</div></Modal>}
    {dialog === "delete" && deletePreview && <Modal title="删除确认" busy={busy} onClose={() => setDialog(null)}><p>将删除 {deletePreview.files} 个文件和 {deletePreview.directories} 个文件夹，云电脑也将无法再访问这些内容。</p>{error && <p role="alert" className="extension-error">{error}</p>}<div className="modal-footer"><button autoFocus className="secondary" onClick={() => setDialog(null)}>取消</button><button className="danger" disabled={busy} onClick={() => void removeSelected()}>确认删除</button></div></Modal>}
    {dialog === "edit" && editor && <Modal title={`${canWrite ? "编辑" : "预览"} · ${editor.item.path.split("/").pop() || "文件"}`} wide busy={busy} onClose={closeEditor}><div className="workspace-editor"><p className="workspace-editor-path">{editor.item.path}</p><textarea aria-label="文件内容" autoFocus readOnly={!canWrite} disabled={busy} value={editor.content} onChange={event => setEditor({ ...editor, content: event.target.value })} />
      {editorError && <div role="alert" className="resource-browser-alert"><span>{editorError}</span><button className="secondary" onClick={() => setDiscard("reload")}>重新加载</button></div>}
      {discard && <div className="admin-inline-confirm" role="alert"><span>放弃尚未保存的修改？</span><button className="secondary" onClick={() => setDiscard(false)}>继续编辑</button><button className="danger" onClick={() => { const reload = discard === "reload"; setDiscard(false); setDialog(null); setEditor(null); if (reload) void open({ ...editor.item, kind: "file", name: editor.item.path.split("/").pop() || "文件" }); }}>放弃修改</button></div>}
      <div className="modal-footer"><button className="secondary" onClick={closeEditor}>{canWrite ? "取消" : "关闭"}</button>{canWrite && <button className="primary" disabled={busy} onClick={async () => { setBusy(true); setEditorError(""); try { await request("/files", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path: editor.item.path, content: editor.content, revision: editor.revision, request_id: crypto.randomUUID(), content_type: editor.item.content_type }) }); setDialog(null); setEditor(null); await load(undefined, false, false); } catch (cause) { setEditorError(cause instanceof Error ? cause.message : "保存失败，内容已保留，请重试"); } finally { setBusy(false); } }}>保存</button>}</div></div></Modal>}
    {linkedFile.error && <p role="alert" className="resource-error">{linkedFile.error}</p>}
    {linkedFile.preview}
    {preview && <ResourcePreview key={`${scope}:${preview.path}`} item={preview.item} path={preview.path} name={preview.name} scope={scope} onClose={() => setPreview(null)}
      restoreFocusSelector={`.resource-item[aria-label="${CSS.escape(preview.path)}"]`} />}
  </div>;
}

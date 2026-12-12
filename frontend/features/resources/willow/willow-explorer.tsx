"use client";

// Willow 资源预览：用 SVAR 原生文件管理器承载既有资源库接口。
//
// 与正式资源页对齐的部分：
// - 外观沿用工作区 Token、SearchInput、Dialog、Tooltip 和 Lucide 图标；
// - 创建从工具栏的「新建」和空白区右键菜单进入，选中项操作只落在详情区与右键菜单；
// - 详情面板展示真实类型、大小、路径、来源和修改时间，并只保留该对象的主操作
//   （文件预览、目录打开）；
// - 双击文件与「Enter」同样打开项目共用的 ResourcePreview，属于惯用的打开方式，
//   不再在工具栏或右键菜单里另设预览入口；
// - 上传、下载、重命名、删除与移动/复制仍落在真实接口上，冲突时给出确认。
//
// 这里不引入离线队列；每个写入动作都直接落到真实 API，失败时保留用户输入并给出
// 重试/下一步。
//
// 两种使用方式共用同一份实现，避免「资源页」与「资源选择器」分叉出两套语义：
// - 页面：不传 `select`，地址栏同步目录与搜索词，深链接 `?path=`/`?q=`/`?file=`
//   直接落到对应目录、搜索结果或文件预览；
// - 选择器：传 `select`（聊天附件「从我的资源选择」），双击文件即选择并回调，
//   双击目录进入；不写地址、不打开预览、不提供新建/上传/重命名/删除等写入入口。

import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { Filemanager, Willow } from "@svar-ui/react-filemanager";
import type { IApi, IEntity, IFileMenuOption, IParsedEntity, TContextMenuType } from "@svar-ui/react-filemanager";
import { Locale } from "@svar-ui/react-core";
import {
  Check, Download, Edit3, Eye, File as FileIcon, Folder, FolderOpen,
  Loader2, Pencil, Plus, RefreshCw, Trash2, Upload,
} from "lucide-react";
import { Dialog } from "../../../components/ui/dialog";
import { SearchInput } from "../../../components/ui/search-input";
import { Tooltip } from "../../../components/ui/tooltip";
import { ResourcePreview } from "../../../app/resource-preview";
import { useAuth } from "../../../app/auth";
import { workspaceFileId } from "../../../app/workspace-file-link";
import { useResourceNavigation } from "../resource-navigation";
import * as api from "./willow-api";
import { normalizeDeepPath } from "./willow-location";
import {
  defaultName, entryType, formatBytes, formatDate, isEditableText, joinPath, parentPath,
  sourceLabel, type ResourceEntry,
} from "./willow-entries";

/** 每次向一层的取多少条；继续加载时按游标取下一页。 */
const PAGE_SIZE = 100;

/**
 * 界面文案统一用中文。
 *
 * SVAR 自带 `cn` 包是机翻（“添新”“伯爵”“成立”），这里按官方 `en` 包的键逐条覆盖；
 * 键必须与 `@svar-ui/filemanager-locales/locales/en.js` 和 grid / uploader 包一致，
 * 漏键会直接回落到英文原文，因此宁可写全，不按“当前用到”裁剪。
 */
const words = {
  filemanager: {
    "My files": "我的资源",
    "Add New": "新建",
    Ok: "确定",
    Cancel: "取消",
    "Delete files": "删除文件",
    Files: "文件",
    Folder: "文件夹",
    "Back to parent folder": "返回上一级",
    Information: "信息",
    Found: "找到",
    "Are you sure you want to delete these items:": "确认删除以下项目：",
    "Enter file name": "输入文件名",
    "Enter folder name": "输入文件夹名",
    Result: "结果",
    Search: "搜索",
    "Search results in": "搜索范围",
    "Add new file": "新建文件",
    "Add new folder": "新建文件夹",
    "Upload file": "上传文件",
    Size: "大小",
    Name: "名称",
    Type: "类型",
    Date: "修改时间",
    Rename: "重命名",
    Cut: "剪切",
    Delete: "删除",
    Copy: "复制",
    Paste: "粘贴",
    Download: "下载",
    Count: "数量",
    folder: "文件夹",
    folders: "文件夹",
    file: "文件",
    files: "文件",
    "Multiple files": "多个文件",
    multiple: "多个",
    Preview: "预览",
    of: "共",
    used: "已用",
    "Select file or folder to view details": "选择一个文件或文件夹查看详情",
    "Looks like nothing is here": "这里还没有内容",
    "Unknown file": "未知文件",
    "A miniature file preview": "文件预览",
    "New folder": "新建文件夹",
    "New file": "新建文件",
  },
  grid: { selected: "已选中" },
  uploader: {
    "Drop files here or": "把文件拖到这里，或",
    "select files": "选择文件",
  },
};

/**
 * 右键菜单只保留真实接口支持、且其它入口没有承载的动作。
 *
 * - 「add」是 SVAR 给侧栏「新建」按钮用的菜单模式。本页把创建统一收敛到工具栏的
 *   「新建」下拉和空白区右键菜单，这里返回空数组（必须是数组，lib 会对它调用
 *   `.map`），不重复露出创建入口。
 * - 「body」（在文件列表空白处右键）除了粘贴，还提供新建文件夹与新建文件：这是用户
 *   在空白区最直接的下一个动作，点击后走本页的新建对话框（`handler`），不使用 SVAR
 *   自带的命名弹窗。空白区没有选中项，所以复制/剪切/重命名/下载/删除都不会出现。
 * - 其余动作（复制/剪切/粘贴/重命名/下载/删除）仍然可用，快捷键沿用正式资源页口径：
 *   Ctrl+C、Ctrl+X、Ctrl+V、F2、Delete；下载不占快捷键。
 * - SVAR 会在窄容器下自动往菜单里塞一个「预览」项（切换它自带的预览面板），
 *   而本页的显式预览入口只有详情区主操作，那一项由 willow-menu.css 隐藏。
 *
 * 图标只用 `wxi-*`：官方 `wx-icons.css` 是唯一引入的图标字体，默认菜单里的
 * `mdi mdi-*` 会因为没加载 Material Design Icons 而显示成空块。
 */
export const menuOptions = (mode: TContextMenuType): IFileMenuOption[] => {
  if (mode === "add") return [];
  if (mode === "body") {
    return [
      { icon: "wxi-folder", text: "新建文件夹", id: "new-folder" },
      { icon: "wxi-file", text: "新建文件", id: "new-file" },
      { comp: "separator" },
      { icon: "wxi-content-paste", text: "粘贴", hotkey: "Ctrl+V", id: "paste" },
    ];
  }
  if (mode === "multiselect") {
    return [
      { icon: "wxi-content-copy", text: "复制", hotkey: "Ctrl+C", id: "copy" },
      { icon: "wxi-content-cut", text: "剪切", hotkey: "Ctrl+X", id: "move" },
      { comp: "separator" },
      { icon: "wxi-download", text: "下载", id: "download" },
      { comp: "separator" },
      { icon: "wxi-close", text: "删除", hotkey: "Delete", id: "delete" },
    ];
  }
  return [
    ...(mode === "folder" ? [] : [{ icon: "wxi-download", text: "下载", id: "download" }]),
    { icon: "wxi-edit", text: "重命名", hotkey: "F2", id: "rename" },
    { icon: "wxi-content-copy", text: "复制", hotkey: "Ctrl+C", id: "copy" },
    { icon: "wxi-content-cut", text: "剪切", hotkey: "Ctrl+X", id: "move" },
    { icon: "wxi-content-paste", text: "粘贴", hotkey: "Ctrl+V", id: "paste" },
    { comp: "separator" },
    { icon: "wxi-close", text: "删除", hotkey: "Delete", id: "delete" },
  ];
};

/** 菜单项 handler 收到的上下文：快捷键分发给实体，菜单点击给的是 id。 */
type MenuActionContext = { context?: IParsedEntity | string | number | null };

/**
 * 给菜单项补上实际执行函数。
 *
 * SVAR 的 `hotkeys()` 只对内置按键（Ctrl+C / Ctrl+X / Ctrl+V / Delete，以及它自己
 * 写死的 Ctrl+R / Ctrl+D）走内部 switch，其余自定义快捷键一律转交菜单项的
 * `handler`。F2 重命名要沿用正式资源页的习惯，就必须在这里显式实现；同一份
 * handler 也让右键菜单的「重命名」点击走本页的对话框，而不是 SVAR 的命名弹窗。
 *
 * Args:
 *   rename: 打开本页重命名对话框；传 null 表示上下文已失效，什么都不做。
 *   resolve: 按 id 取实体，用于菜单点击回调只给 id 的情况。
 *   create: 打开本页新建对话框；kind 明确是文件夹还是文件。
 *
 * Returns:
 *   可直接交给 `<Filemanager menuOptions={...}>` 的函数。
 */
export function createMenuOptions(
  rename: (entry: ResourceEntry | null) => void,
  resolve: (id: string) => IParsedEntity | null,
  create: (kind: "directory" | "file") => void,
) {
  return (mode: TContextMenuType): IFileMenuOption[] => {
    const options = menuOptions(mode);
    // 空白区的两个创建项继续走本页对话框：SVAR 内建的命名弹窗不落真实接口，
    // 也没有失败保留输入，这里用 handler 直接接过去。
    if (mode === "body") {
      return options.map((option) => {
        if (option.id !== "new-folder" && option.id !== "new-file") return option;
        const kind = option.id === "new-folder" ? "directory" : "file";
        return { ...option, handler: () => create(kind) };
      });
    }
    if (mode !== "file" && mode !== "folder") return options;
    return options.map((option) => {
      if (option.id !== "rename") return option;
      return {
        ...option,
        handler: ({ context }: MenuActionContext) => {
          const entity = typeof context === "string" || typeof context === "number"
            ? resolve(String(context))
            : context ?? null;
          rename(entity ? entryOf(entity, entity.type === "folder" ? "directory" : "file") : null);
        },
      };
    });
  };
}

/**
 * 选择器模式的右键菜单：只留下载。
 *
 * 聊天附件选文件只需要「找到并选中它」；新建、上传、重命名、删除、移动/复制
 * 都是资源页的整理动作，在选择器里出现只会让人误以为会改动资源库。下载不改变
 * 任何数据，保留它是为了在选择前能把文件取到本地看。
 *
 * Args:
 *   mode: SVAR 给出的菜单场景（add/body/file/folder/multiselect）。
 *
 * Returns:
 *   仅文件可用的下载项；其余场景返回空数组（lib 会对返回值调用 `.map`）。
 */
export const pickerMenuOptions = (mode: TContextMenuType): IFileMenuOption[] => {
  if (mode === "file") return [{ icon: "wxi-download", text: "下载", id: "download" }];
  return [];
};

/** SVAR 用带前导斜杠的路径当 id，资源库接口用不带斜杠的相对路径。 */
function toPath(id: string) {
  return id === "/" ? "" : id.replace(/^\//, "");
}

function toId(path: string) {
  return path ? `/${path}` : "/";
}

/** 从 SVAR 实体还原一个用于详情与操作的条目。 */
function entryOf(entity: IParsedEntity | null | undefined, kind: "file" | "directory"): ResourceEntry | null {
  if (!entity) return null;
  const path = toPath(String(entity.id));
  const name = entity.name || path.split("/").pop() || "我的资源";
  return {
    kind,
    name,
    path,
    size_bytes: typeof entity.size === "number" ? entity.size : undefined,
    updated_at: entity.date instanceof Date && !Number.isNaN(entity.date.getTime()) ? entity.date.toISOString() : undefined,
    content_type: typeof entity.contentType === "string" ? entity.contentType : undefined,
    source: typeof entity.source === "string" ? entity.source : undefined,
    revision: typeof entity.revision === "string" ? entity.revision : null,
  };
}

/** 列表中当前选中的项目；多选时返回多个，空选中返回空数组。 */
function readSelection(directory: IApi) {
  const state = directory.getState();
  const panel = state.panels?.[state.activePanel ?? 0];
  const ids = (panel?.selected ?? []).filter(Boolean);
  return {
    path: toPath(String(panel?.path ?? "/")),
    entries: ids
      .map((id) => directory.getFile(String(id)))
      .filter((entity): entity is IParsedEntity => Boolean(entity))
      .map((entity) => entryOf(entity, entity.type === "folder" ? "directory" : "file")!),
  };
}

type TransferRequest = {
  kind: "move" | "copy";
  paths: string[];
  destination: string;
  detail: api.TransferConflictDetail;
};

type NewMenuState = { anchor: HTMLElement; path: string; left: number; top: number } | null;
type CreateState =
  | { mode: "create"; kind: "directory" | "file"; parent: string; value: string }
  | { mode: "rename"; kind: "directory" | "file"; path: string; value: string }
  | null;

/**
 * 深链接辅助：把地址拆成本页需要的样子。
 *
 * 目录与搜索词沿用 `useResourceNavigation` 的口径（它同时负责写回地址），
 * 目录再多做一次规范化；`?file=` 沿用 `workspaceFileId` 的同源 + UUID 校验，
 * 不在这里另立一套规则。
 *
 * Args:
 *     href: 完整地址；省略时读当前窗口地址。
 *     origin: 用于校验 `?file=` 是否指向本站点。
 *
 * Returns:
 *     规范化后的目录、搜索词与深链接文件 ID。
 */
function readDeepLink(
  href = typeof window === "undefined" ? "" : window.location.href,
  origin = typeof window === "undefined" ? undefined : window.location.origin,
) {
  const params = new URL(href || "/", origin || "https://workspace.invalid").searchParams;
  return {
    path: normalizeDeepPath(params.get("path")),
    query: params.get("q") ?? "",
    file: workspaceFileId(href, origin),
  };
}

/**
 * 资源库主体：既可当页面用，也可当选择器用。
 *
 * Args:
 *   select: 传入即进入选择器模式。双击文件时先按路径登记成台账条目，再把完整的
 *       `ResourceFile` 交给调用方；调用方抛出的错误会显示在同一条状态行里，
 *       不写入任何资源。目录双击仍是进入目录。省略时是页面模式：双击打开预览、
 *       地址栏同步目录与搜索词。
 *
 * Returns:
 *   资源库界面；两种模式的视觉与交互保持一致，差别只在上面这些语义。
 */
export function WillowExplorer({ select }: { select?: (item: api.ResourceFile) => Promise<void> } = {}) {
  const picking = Boolean(select);
  // data 只在这里创建一次：换了新数组会让 SVAR 重建整棵树并丢掉已加载的分页。
  const [tree] = useState<IEntity[]>([]);
  const svar = useRef<IApi | null>(null);
  const cursors = useRef(new Map<string, { cursor: string | null; more: boolean; loaded: number }>());
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pager, setPager] = useState<{ path: string; more: boolean; loaded: number }>({ path: "", more: false, loaded: 0 });
  const [transfer, setTransfer] = useState<TransferRequest | null>(null);
  const [transferBusy, setTransferBusy] = useState(false);
  const [selection, setSelection] = useState<ResourceEntry[]>([]);
  const [currentPath, setCurrentPath] = useState("");
  const [filter, setFilter] = useState("");
  const [searching, setSearching] = useState(false);
  const [newMenu, setNewMenu] = useState<NewMenuState>(null);
  const [create, setCreate] = useState<CreateState>(null);
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState("");
  // 预览与编辑都用项目共用的文件查看器：直列文件按路径引用，不伪造台账 ID。
  const [preview, setPreview] = useState<{ path: string; name: string } | null>(null);
  const [deleting, setDeleting] = useState<{ preview: api.DeletePreview; paths: string[] } | null>(null);
  const [quota, setQuota] = useState<{ used_bytes: number; limit_bytes: number } | null>(null);
  const uploadInput = useRef<HTMLInputElement>(null);
  const newMenuRef = useRef<HTMLDivElement>(null);
  const createInput = useRef<HTMLInputElement>(null);
  const { session } = useAuth();
  const scope = session?.user.id ?? "";
  // 回调放在 ref 里：选择器的 select 由调用方每次渲染重新创建，直接进 useCallback
  // 依赖会让 init 与菜单工厂跟着重建，而 SVAR 的 init 只会被执行一次。
  const selectRef = useRef(select);
  selectRef.current = select;
  // 文件管理器就绪前读不到目录 API：地址同步与 `?file=` 都等这一位变真再落。
  const [ready, setReady] = useState(false);
  // 正在按地址应用目录/搜索时，不回写地址，避免把 `?path=a&q=b` 回写成 `?q=b`
  // 或 `?path=a`，让一次深链接变成两条历史记录。
  const applying = useRef(false);
  const pendingLocation = useRef<{ path: string; query: string } | null>(null);
  const applyLocationRef = useRef<(next: { path: string; query: string }) => void>(() => {});
  // 切目录时是否跳过该层的列表加载：搜索深链接会先用 set-path 定位目录，
  // 紧接着由搜索接口填结果，让目录列表也去加载只会白跑一次请求并抢写同一份数据。
  const skipLoad = useRef(false);

  /*
   * 地址同步只在页面模式启用：选择器挂在聊天弹窗里，改写地址会把「打开附件选择器」
   * 写成一条可分享的资源库链接，也会让弹窗关闭后浏览器后退落回一个奇怪的位置。
   *
   * 首帧读到的地址就是深链接本身，此时文件管理器还没 init，先存进 pending，
   * 等 `ready` 再统一按同一套逻辑应用——深链接和浏览器前进/后退因此共用一条路径。
   */
  const pushLocation = useResourceNavigation(!picking, (next) => {
    if (!ready) {
      pendingLocation.current = next;
      return;
    }
    applyLocationRef.current(next);
  });

  useEffect(() => {
    const controller = new AbortController();
    void api.storageAllowances().then((value) => { if (!controller.signal.aborted) setQuota(value); }).catch(() => {});
    return () => controller.abort();
  }, []);

  const refreshPager = useCallback((path: string) => {
    const state = cursors.current.get(path);
    setPager({ path, more: Boolean(state?.more), loaded: state?.loaded ?? 0 });
  }, []);

  /** 读取一层目录：append 走游标续页，其它情况整层刷新。 */
  const loadFolder = useCallback(
    async (path: string, append = false) => {
      const directory = svar.current;
      if (!directory) return;
      const cached = cursors.current.get(path);
      if (append && (!cached || !cached.more)) return;
      setBusy(append ? `正在读取「${path.split("/").pop() || "我的资源"}」的后续内容…` : "正在读取资源…");
      setError(null);
      try {
        const listing = await api.browseDirectory(path, append ? cached!.cursor : null, PAGE_SIZE);
        const target = directory.getFile(toId(path));
        if (target) {
          // append 时置 lazy 让 store 保留已加载条目；刷新时清空重填。
          target.lazy = append;
          await directory.exec("provide-data", {
            id: toId(path),
            data: listing.items.map((item) => ({
              id: toId(item.path),
              type: item.kind === "directory" ? "folder" : "file",
              lazy: item.kind === "directory",
              size: item.size_bytes,
              date: item.updated_at ? new Date(item.updated_at) : undefined,
              revision: item.revision ?? null,
              contentType: item.content_type,
              source: item.source,
            } satisfies IEntity)),
          });
        }
        const loaded = (append ? cached?.loaded ?? 0 : 0) + listing.items.length;
        cursors.current.set(path, {
          cursor: listing.next_cursor ?? null,
          more: Boolean(listing.has_more && listing.next_cursor),
          loaded,
        });
        if (path === readSelection(directory).path) refreshPager(path);
      } catch (cause) {
        setError(api.errorMessage(cause));
      } finally {
        setBusy(null);
      }
    },
    [refreshPager],
  );

  /** 读取指定的若干层；已不在树里的路径跳过。 */
  const refreshPaths = useCallback(
    async (paths: string[]) => {
      const unique = [...new Set(paths)].filter((path) => {
        const entity = svar.current?.getFile(toId(path));
        return Boolean(entity);
      });
      for (const path of unique) await loadFolder(path, false);
    },
    [loadFolder],
  );

  const activate = useCallback(async (text: string, action: () => Promise<void>) => {
    setBusy(text);
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch (cause) {
      setError(api.errorMessage(cause));
    } finally {
      setBusy(null);
    }
  }, []);

  /** 打开项目共用的文件查看器；目录由调用方决定是进入还是展开。 */
  const openPreview = useCallback((entry: ResourceEntry | null) => {
    if (!entry || entry.kind !== "file") return;
    setPreview({ path: entry.path, name: entry.name });
  }, []);

  /**
   * 选择器模式下选中一个文件。
   *
   * 直列浏览的条目只有路径、没有台账 ID，而聊天附件要按资源 ID 建立引用：
   * 选择前先按路径登记（`/resources/by-path/file/link`），把带 `id` 与 `revision`
   * 的完整条目交给调用方。登记失败时把原因显示在状态行，不关闭选择器，
   * 用户可以换一个文件继续——选不中不等于要重新打开弹窗。
   */
  const chooseFile = useCallback(async (entry: ResourceEntry) => {
    const callback = selectRef.current;
    if (!callback || entry.kind !== "file") return;
    await activate(`正在准备「${entry.name}」…`, async () => {
      // 列表里的文件一律来自直列浏览（`view=oss`），没有台账 ID，必须按路径登记。
      const linked = await api.linkByPath(entry.path);
      await callback(linked);
    });
  }, [activate]);

  /**
   * 深链接/前进后退共用的地址应用逻辑。
   *
   * 目录存在时直接进入；目录不存在（已删除或链接过期）时退回根目录并说明原因，
   * 不让界面停在一个空列表上。`?q=` 有值时进入搜索结果，与工具栏搜索同一套接口。
   *
   * Args:
   *   next: 地址里的规范化目录与搜索词。
   */
  const applyLocation = useCallback(async (next: { path: string; query: string }) => {
    const directory = svar.current;
    if (!directory || picking) return;
    applying.current = true;
    try {
      const target = next.path;
      /*
       * 目录树是懒加载的：子目录实体只有在父层加载完成后才会进树，而 `set-path`
       * 对不在树里的 id 是空操作（列表会静默停在上一层的旧数据上）。深链接因此
       * 必须自顶向下逐级加载，顺带就完成了「这一级是否存在」的校验。
       */
      if (!cursors.current.has("")) await loadFolder("");
      let walked = "";
      let missing = "";
      for (const segment of target ? target.split("/") : []) {
        const parent = walked;
        if (!cursors.current.has(parent)) await loadFolder(parent);
        walked = joinPath(walked, segment);
        if (!directory.getFile(toId(walked))) { missing = walked; break; }
        // 目标层自身留给后面显式加载；中间层要加载出来，下一级才有实体可挂。
        if (walked !== target && !cursors.current.has(walked)) await loadFolder(walked);
      }
      if (missing) {
        setError(`链接里的位置「${missing}」已不存在，已回到我的资源。`);
        setFilter("");
        setSearching(false);
        setCurrentPath("");
        directory.exec("set-path", { id: "/", panel: 0 });
        if (!cursors.current.has("")) await loadFolder("");
        return;
      }
      setFilter(next.query);
      setSearching(Boolean(next.query.trim()));
      /*
       * 切目录本身不负责取数据：set-path 对 lazy 目录会自己触发 request-data，
       * 对已加载过的目录则不会，两条分支混在一起会出现「有时不加载、有时加载两次」。
       * 这里统一屏蔽掉它自己的加载，再按下面的分支各取一次。
       */
      skipLoad.current = true;
      directory.exec("set-path", { id: toId(target), panel: 0 });
      skipLoad.current = false;
      // 有搜索词时由搜索结果填表，不再加载目录列表，避免两份数据互相覆盖。
      if (!next.query.trim()) await loadFolder(target);
      if (next.query.trim()) {
        setBusy("正在搜索资源…");
        try {
          const listing = await api.searchResources(next.query);
          directory.getStores().data.setState({ mode: "search", search: next.query });
          await directory.exec("provide-data", {
            id: "/",
            data: listing.items.map((item) => ({
              id: toId(item.path),
              type: item.kind === "directory" ? "folder" : "file",
              lazy: false,
              size: item.size_bytes,
              date: item.updated_at ? new Date(item.updated_at) : undefined,
              revision: item.revision ?? null,
              contentType: item.content_type,
              source: item.source,
            } satisfies IEntity)),
          });
          setSelection([]);
        } catch (cause) {
          setError(api.errorMessage(cause));
        } finally {
          setBusy(null);
        }
      }
    } finally {
      // 应用完再放开：set-path 触发的 request-data 已经走完，不会被回写成裸路径。
      applying.current = false;
    }
  }, [loadFolder, picking]);
  applyLocationRef.current = (next) => { void applyLocation(next); };

  /**
   * 打开详情对话框的新建表单，默认名已避开当前层重名。
   *
   * Args:
   *   kind: 新建文件夹还是文件，决定默认名与提交走的接口。
   *   path: 保存到的目录；省略时取文件管理器当前所在目录（空白区右键走这条）。
   */
  const openCreate = useCallback((kind: "directory" | "file", path?: string) => {
    const directory = svar.current;
    const panel = directory ? readSelection(directory) : null;
    const parent = path ?? panel?.path ?? "";
    const siblings = parent === panel?.path ? panel.entries.map((entry) => entry.name) : [];
    setNewMenu(null);
    setCreateError("");
    setCreate({ mode: "create", kind, parent, value: defaultName(kind, siblings) });
  }, []);

  const openRename = useCallback((entry: ResourceEntry | null) => {
    if (!entry) return;
    setNewMenu(null);
    setCreateError("");
    setCreate({ mode: "rename", kind: entry.kind, path: entry.path, value: entry.name });
  }, []);

  // 菜单定义要保持稳定：SVAR 会把它作为重建快捷键监听器的依赖，每次渲染换新函数
  // 都会重新注册 keydown。
  const contextMenu = useMemo(
    () => (picking
      ? pickerMenuOptions
      : createMenuOptions(openRename, (id) => svar.current?.getFile(id) ?? null, openCreate)),
    [openCreate, openRename, picking],
  );

  const runTransfer = useCallback(
    async (
      kind: "move" | "copy",
      paths: string[],
      destination: string,
      choice?: "keep_both" | "replace",
      expected?: Record<string, string>,
    ) => {
      const sources = [...new Set(paths.map(parentPath))];
      await activate(kind === "move" ? `正在移动 ${paths.length} 项…` : `正在复制 ${paths.length} 项…`, async () => {
        try {
          await api.transferPaths(kind, paths, destination, { conflict: choice ?? "error", expected, requestId: api.requestId() });
        } catch (cause) {
          const detail = api.conflictDetail(cause);
          if (detail && !choice) {
            setTransfer({ kind, paths, destination, detail });
            return;
          }
          throw cause;
        }
        await refreshPaths([...sources, destination]);
        setNotice(kind === "move" ? `已移动 ${paths.length} 项` : `已复制 ${paths.length} 项`);
      });
    },
    [activate, refreshPaths],
  );

  const init = useCallback(
    (directory: IApi) => {
      svar.current = directory;
      const root = directory.getFile("/");
      if (root) {
        root.name = "我的资源";
        directory.exec("open-tree-folder", { id: "/", mode: true });
      }

      directory.on("request-data", (params) => loadFolder(toPath(String(params.id))));

      directory.on("set-path", (params) => {
        const path = toPath(String(params.id));
        setCurrentPath(path);
        // 应用深链接时搜索词由 applyLocation 统一设置，这里清空会把 `?path=a&q=b`
        // 拆成两条互不相干的记录。
        if (!applying.current) {
          // 进入目录说明用户已经离开搜索结果，清掉搜索态，避免提示与实际列表不符。
          setFilter("");
          setSearching(false);
        }
        refreshPager(path);
        const state = cursors.current.get(path);
        if (!state && !skipLoad.current) void loadFolder(path);
      });

      directory.on("select-file", () => {
        setSelection(readSelection(directory).entries);
      });

      // 以下拦截：先落真实接口，成功后再由服务端结果刷新，避免本地乐观状态先行。
      directory.intercept("rename-file", ({ id, name }) => {
        const item = directory.getFile(String(id));
        const current = toPath(String(id));
        const next = joinPath(parentPath(current), String(name).trim());
        if (!item || next === current) return false;
        void activate(`正在重命名为「${String(name).trim()}」…`, async () => {
          if (item.type === "folder") {
            // 目录直列（view=oss）不返回 tree_revision，实体上的 revision 来自对象元数据，
            // 不能当目录树修订提交。这里一律按需向删除预览核对当前真实 tree_revision，
            // 与正式页「目录缺修订时按需核对」的语义一致。
            await api.renameDirectory(current, next, api.requestId(), await api.directoryRevision(current));
          } else {
            const linked = await api.linkByPath(current);
            await api.renameFile(linked.id, next, linked.revision, api.requestId());
          }
          await refreshPaths([parentPath(current)]);
          setNotice(`已重命名为「${String(name).trim()}」`);
        });
        return false;
      });

      directory.intercept("create-file", () => {
        // 新建动作改由本页的对话框承接，保证命名、失败保留输入和真实接口一致。
        openCreate("file");
        return false;
      });

      directory.intercept("delete-files", ({ ids }) => {
        const paths = (ids as string[]).map(toPath).filter(Boolean);
        if (!paths.length) return false;
        void activate("正在确认删除范围…", async () => {
          const preview = await api.deletePreview(paths);
          setDeleting({ preview, paths });
        });
        return false;
      });

      directory.intercept("move-files", ({ ids, target }) => {
        const paths = (ids as string[]).map(toPath);
        const destination = target ? toPath(String(target)) : readSelection(directory).path;
        if (!paths.length) return false;
        void runTransfer("move", paths, destination);
        return false;
      });

      directory.intercept("copy-files", ({ ids, target }) => {
        const paths = (ids as string[]).map(toPath);
        const destination = target ? toPath(String(target)) : readSelection(directory).path;
        if (!paths.length) return false;
        void runTransfer("copy", paths, destination);
        return false;
      });

      directory.intercept("download-file", ({ id }) => {
        const path = toPath(String(id));
        const name = path.split("/").pop() || "文件";
        void api.downloadFile(path, name).catch((cause) => setError(api.errorMessage(cause)));
        return false;
      });

      // 双击文件：页面模式打开项目共用查看器；选择器模式按路径登记后交给调用方。
      // 两种模式都不让 SVAR 走它自带的预览面板。
      directory.intercept("open-file", ({ id }) => {
        const entry = entryOf(directory.getFile(String(id)), "file");
        if (picking) { if (entry) void chooseFile(entry); }
        else openPreview(entry);
        return false;
      });

  // 本地搜索会假装过滤已加载数据，这里直接禁用输入，避免误导。
      directory.intercept("filter-files", () => false);

      // 首层的加载与深链接应用由下面单独的 effect 负责：它们要按地址决定进哪个目录，
      // 而地址同步要等 init 之后才有目录 API 可用。
      setReady(true);
    },
    [activate, chooseFile, loadFolder, openCreate, openPreview, picking, refreshPager, refreshPaths, runTransfer],
  );

  /**
   * 搜索接真实接口。
   *
   * SVAR 自带的搜索只在已加载数据里本地过滤：目录按游标分页时未加载的部分永远搜不到，
   * 等于给出不完整结果。这里改成搜索时向 `/resources/browse?q=` 取真实匹配集，
   * 再切到它的 search 模式展示；清空搜索时回到原目录并重新加载。
   */
  const runSearch = useCallback(
    async (text: string) => {
      const directory = svar.current;
      if (!directory) return;
      const keyword = text.trim();
      setError(null);
      if (!keyword) {
        setSearching(false);
        await loadFolder(currentPath, false);
        return;
      }
      setSearching(true);
      setBusy("正在搜索资源…");
      try {
        const listing = await api.searchResources(keyword);
        // 先切到 search 模式，再送入结果；provide-data 会按当前模式决定挂载位置。
        directory.getStores().data.setState({ mode: "search", search: keyword });
        await directory.exec("provide-data", {
          id: "/",
          data: listing.items.map((item) => ({
            id: toId(item.path),
            type: item.kind === "directory" ? "folder" : "file",
            lazy: false,
            size: item.size_bytes,
            date: item.updated_at ? new Date(item.updated_at) : undefined,
            revision: item.revision ?? null,
            contentType: item.content_type,
            source: item.source,
          } satisfies IEntity)),
        });
        setSelection([]);
      } catch (cause) {
        setError(api.errorMessage(cause));
      } finally {
        setBusy(null);
      }
    },
    [currentPath, loadFolder],
  );

  // 写入成功后清掉旧的成功提示，避免用户把上一条结果误当成新结果。
  useEffect(() => {
    const onVisible = () => setNotice(null);
    window.addEventListener("pointerdown", onVisible, { once: true });
    return () => window.removeEventListener("pointerdown", onVisible);
  }, []);

  // 新建/重命名对话框打开后把焦点放进名称输入框。
  useEffect(() => {
    if (!create) return;
    const frame = requestAnimationFrame(() => {
      createInput.current?.focus();
      createInput.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [create]);

  // 菜单：Escape 关闭并把焦点还给触发按钮，方向键在条目间移动。
  useEffect(() => {
    if (!newMenu) return;
    const opener = newMenu.anchor;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setNewMenu(null);
        opener.focus();
        return;
      }
      const buttons = newMenuRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)");
      if (!buttons?.length) return;
      const index = Array.prototype.indexOf.call(buttons, document.activeElement);
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        buttons[(index + (event.key === "ArrowDown" ? 1 : buttons.length - 1)) % buttons.length]?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    const frame = requestAnimationFrame(() => newMenuRef.current?.querySelector<HTMLButtonElement>("button")?.focus());
    return () => {
      window.removeEventListener("keydown", onKey);
      cancelAnimationFrame(frame);
    };
  }, [newMenu]);

  const moreLabel = useMemo(
    () => (pager.more ? `已加载 ${pager.loaded} 项，下面还有内容` : null),
    [pager],
  );

  /*
   * 首层与深链接。
   *
   * 只在文件管理器 init 之后跑一次：无 `?path=` 时就是普通的根目录首屏；有 `?path=`
   * 时先加载目标目录（失败退回根目录并说明），再按 `?q=` 进搜索结果。
   *
   * `?file=<uuid>` 与目录参数相互独立：先按 ID 取回台账条目，再用它的路径打开查看器。
   * 取不到（已删除、无权访问、ID 非法）时不阻塞列表，只在状态行说明链接已失效，
   * 这样从会话文件、图片结果点进来的旧链接仍然能落到资源库。
   */
  useEffect(() => {
    if (!ready) return;
    const directory = svar.current;
    if (!directory) return;
    const location = readDeepLink();
    const pending = pendingLocation.current;
    pendingLocation.current = null;
    /*
     * 目录/搜索要先落定再开文件：目录加载自己会清空错误提示，两件事并发跑会把
     * 「链接里的文件打不开」这条提示直接冲掉，用户只看到列表正常、链接没反应。
     */
    void (async () => {
      if (picking) {
        // 选择器不读地址，但要保证根目录有内容。
        await loadFolder("");
        return;
      }
      await applyLocation(pending ?? { path: location.path, query: location.query });
      if (!location.file) return;
      setBusy("正在打开链接里的文件…");
      try {
        const file = await api.resourceById(location.file);
        setPreview({ path: file.path, name: file.path.split("/").pop() || file.path });
      } catch (cause) {
        setError(`链接里的文件无法打开：${api.errorMessage(cause)}`);
      } finally {
        setBusy(null);
      }
    })();
    // 目录与搜索由地址驱动一次即可，ready 之后不再重跑。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);

  /*
   * 目录/搜索回写地址。
   *
   * 页面模式把当前目录与搜索词写回 `?path=`/`?q=`：这样列表可以分享、刷新不丢位置、
   * 浏览器后退能回到上一个目录——旧资源页已有这条约定，全库也有多处链接依赖
   * `?path=`（技能详情、资源市场）。写入用 `replace`：每进一层目录都堆一条历史记录
   * 会让后退变成逐层退出，而真正需要的是退回上一个有意义的页面。
   *
   * 搜索时仍保留 `?path=`：搜索结果是全库范围，但目录是用户「搜索前所在的位置」，
   * 清空搜索要能回到这里；旧资源页也是同一口径。
   *
   * 选择器模式不写地址：它挂在聊天弹窗里，改写地址会让「打开选择器」变成一条可
   * 分享的资源库链接。`applying` 期间也不写，否则深链接会被拆成两条记录。
   */
  useEffect(() => {
    if (picking || !ready || applying.current) return;
    pushLocation({ path: currentPath, query: filter.trim() }, { replace: true });
  }, [currentPath, filter, picking, pushLocation, ready]);

  const retry = useCallback(() => {
    const directory = svar.current;
    void loadFolder(directory ? readSelection(directory).path : currentPath);
  }, [currentPath, loadFolder]);

  async function submitCreate() {
    if (!create || createBusy) return;
    const value = create.value.trim();
    if (!value) {
      setCreateError(create.mode === "create" ? "名称不能为空，请输入文件或文件夹名称" : "名称不能为空，请输入新名称");
      return;
    }
    if (/[/\\]/.test(value) || value === "." || value === "..") {
      setCreateError("名称不能包含 / 或 \\，也不能是 . 或 ..");
      return;
    }
    setCreateBusy(true);
    setCreateError("");
    try {
      if (create.mode === "create") {
        const target = joinPath(create.parent, value);
        if (create.kind === "directory") await api.createDirectory(target, api.requestId());
        else await api.createTextFile(target, api.requestId());
        setCreate(null);
        await refreshPaths([create.parent]);
        setNotice(create.kind === "directory" ? `已新建文件夹「${value}」` : `已新建文件「${value}」`);
      } else {
        const next = joinPath(parentPath(create.path), value);
        if (next !== create.path) {
          if (create.kind === "directory") {
            // 同上：目录改名必须用真实 tree_revision，不能沿用直列条目上的对象修订。
            await api.renameDirectory(create.path, next, api.requestId(), await api.directoryRevision(create.path));
          } else {
            const linked = await api.linkByPath(create.path);
            await api.renameFile(linked.id, next, linked.revision, api.requestId());
          }
        }
        setCreate(null);
        await refreshPaths([parentPath(create.path)]);
        setNotice(`已重命名为「${value}」`);
      }
    } catch (cause) {
      setCreateError(api.errorMessage(cause));
    } finally {
      setCreateBusy(false);
    }
  }

  async function confirmDelete() {
    if (!deleting || busy) return;
    await activate("正在删除…", async () => {
      try {
        await api.deletePaths(deleting.paths, deleting.preview.confirmation, api.requestId());
        setDeleting(null);
        await refreshPaths(deleting.paths.map(parentPath));
        setNotice(`已删除 ${deleting.paths.length} 项`);
      } catch (cause) {
        // 范围在确认期间变化时后端返回新的 preview，界面按新范围重新确认。
        const fresh = cause instanceof Error && "detail" in cause
          ? (cause as { detail?: { preview?: api.DeletePreview } }).detail?.preview : undefined;
        if (fresh) setDeleting({ preview: fresh, paths: deleting.paths });
        throw cause;
      }
    });
  }

  async function uploadFiles(files: File[]) {
    const directory = svar.current;
    if (!files.length || !directory) return;
    const path = readSelection(directory).path;
    await activate(files.length > 1 ? `正在上传 ${files.length} 个文件…` : `正在上传「${files[0].name}」…`, async () => {
      for (let index = 0; index < files.length; index++) {
        try {
          await api.uploadFile(files[index], path, "error");
        } catch (cause) {
          const detail = cause instanceof Error && "detail" in cause
            ? (cause as { detail?: { conflicts?: api.TransferConflict[] } }).detail : undefined;
          const conflicts = detail?.conflicts;
          if (conflicts?.length) {
            setTransfer({ kind: "copy", paths: files.slice(index).map((file) => joinPath(path, file.name)), destination: path, detail: { message: "", conflicts } });
            throw new Error("目标位置已有同名文件，请选择处理方式后重新上传");
          }
          throw cause;
        }
      }
      await refreshPaths([path]);
      setNotice(files.length > 1 ? `已上传 ${files.length} 个文件` : `已上传「${files[0].name}」`);
    });
  }

  /** 详情面板里操作的对象：单个选中项，或目录面板里正在查看的目录。 */
  const detail = selection.length === 1 ? selection[0] : null;
  const detailName = detail ? detail.name : currentPath.split("/").pop() || "我的资源";
  const detailKind = detail ? detail.kind : "directory";
  const detailSize = detail?.kind === "file" ? formatBytes(detail.size_bytes) : "";

  return (
    /*
     * `willow-picker` 是选择器模式的布局修饰类：弹窗里没有「工作区可用高度」这条
     * 高度链，页面那套撑满视口的规则会把文件区挤成 58vh 并顶出弹窗，因此样式表里
     * 按这个类给出一套自洽的固定高度。
     */
    <div className={picking ? "willow-explorer willow-picker" : "willow-explorer"}>
      <div className="willow-explorer-toolbar" role="group" aria-label="文件操作">
        <div className="willow-explorer-actions">
          {/*
            选择器模式不提供任何写入入口：新建、上传、重命名、删除都会改动资源库，
            而「从我的资源选择」的用户意图只是挑一个已有文件。留下的是下载（取到本地
            看）与刷新（同步别人刚上传的文件）。
          */}
          {picking ? null : <>
            <button
              type="button"
              className="workspace-command willow-new-trigger"
              aria-haspopup="menu"
              aria-expanded={newMenu !== null}
              disabled={Boolean(busy) || Boolean(createBusy)}
              onClick={(event: ReactMouseEvent<HTMLButtonElement>) => {
                const anchor = event.currentTarget;
                const path = currentPath;
                // 渲染前量一次触发按钮位置，菜单直接贴住它展开；不能进延迟回调，
                // 否则 React 事件对象已经失效。
                const rect = anchor.getBoundingClientRect();
                setNewMenu({ anchor, path, left: rect.left, top: rect.bottom + 6 });
              }}
            >
              <Plus size={17} aria-hidden="true" />新建
            </button>
            <input
              ref={uploadInput}
              type="file"
              multiple
              hidden
              onChange={(event) => {
                void uploadFiles(Array.from(event.target.files ?? []));
                event.target.value = "";
              }}
            />
            <button type="button" className="primary" disabled={Boolean(busy)} onClick={() => uploadInput.current?.click()}>
              <Upload size={16} aria-hidden="true" />上传
            </button>
          </>}
          <span className="workspace-command-divider" aria-hidden="true" />
          {/*
            工具栏只保留批量动作：预览是单个文件的详情区主操作（另有双击和 Enter 的
            惯用打开方式），放在这里的图标会与详情区重复。
          */}
          <Tooltip content="下载">
            <button
              type="button"
              className="icon-button"
              aria-label="下载所选"
              disabled={!selection.length}
              onClick={() => {
                for (const entry of selection) {
                  if (entry.kind !== "file") continue;
                  void api.downloadFile(entry.path, entry.name).catch((cause) => setError(api.errorMessage(cause)));
                }
              }}
            >
              <Download size={17} aria-hidden="true" />
            </button>
          </Tooltip>
          {picking ? null : <>
            <Tooltip content="重命名（F2）">
              <button type="button" className="icon-button" aria-label="重命名所选" disabled={!detail} onClick={() => openRename(detail)}>
                <Pencil size={17} aria-hidden="true" />
              </button>
            </Tooltip>
            <Tooltip content="删除（Delete）">
              <button
                type="button"
                className="icon-button"
                aria-label="删除所选"
                disabled={!selection.length || Boolean(busy)}
                onClick={() => {
                  if (!selection.length) return;
                  void activate("正在确认删除范围…", async () => {
                    const paths = selection.map((entry) => entry.path);
                    setDeleting({ preview: await api.deletePreview(paths), paths });
                  });
                }}
              >
                <Trash2 size={17} aria-hidden="true" />
              </button>
            </Tooltip>
          </>}
          <Tooltip content="刷新">
            <button type="button" className="icon-button" aria-label="刷新资源" disabled={Boolean(busy)} onClick={retry}>
              <RefreshCw size={17} className={busy ? "spin" : undefined} aria-hidden="true" />
            </button>
          </Tooltip>
        </div>
        <SearchInput
          className="resource-search"
          label="搜索资源"
          placeholder="搜索全部资源"
          value={filter}
          onChange={(event) => {
            const value = event.target.value;
            setFilter(value);
            void runSearch(value);
          }}
          onClear={() => {
            setFilter("");
            void runSearch("");
          }}
        />
      </div>

      {/*
        状态行与文件区共用一个可伸缩容器：没有状态时状态行高度为 0，工具栏到文件区
        只有一份 12px 间距；有忙碌、结果或分页提示时它按内容撑开同一行距。
      */}
      <div className="willow-explorer-body">
        <div className="willow-explorer-status" role="status" aria-live="polite">
          {busy ? <span className="willow-explorer-busy"><Loader2 size={15} className="spin" aria-hidden="true" />{busy}</span> : null}
          {!busy && notice ? <span className="willow-explorer-ok"><Check size={15} aria-hidden="true" />{notice}</span> : null}
          {moreLabel ? (
            <span className="willow-explorer-more">
              {moreLabel}
              <button type="button" className="workspace-command" onClick={() => void loadFolder(pager.path, true)}>继续加载</button>
            </span>
          ) : null}
          {searching && filter.trim() ? (
            <span className="willow-explorer-more">
              搜索结果 · 全部资源
              <button type="button" className="workspace-command" onClick={() => { setFilter(""); void runSearch(""); }}>清除搜索</button>
            </span>
          ) : null}
        </div>

        {error ? (
          <div className="willow-explorer-error" role="alert">
            <span>{error}</span>
            <button type="button" className="secondary" onClick={retry}>重试</button>
          </div>
        ) : null}

        <div className="willow-explorer-main">
          {/*
            Willow 主题层是 SVAR 的官方入口：它提供 `.wx-theme.wx-willow-theme` 的
            `--wx-*` 变量和 `wx-icons.css` 图标字体。缺少这一层时，文件管理器的所有
            `var(--wx-*)` 都取不到值，图标也会退化成方框。
          */}
          <Locale words={words}>
            <div className="willow-explorer-canvas">
              <Willow fonts>
                <Filemanager data={tree} mode="table" preview={false} menuOptions={contextMenu} init={init} />
              </Willow>
            </div>
          </Locale>

          {/*
            桌面竖分隔/窄屏横分隔画在这个列容器上，随内容列一起长高；
            详情自身保持内容自然高度，不靠把它拉满整列来画线。
          */}
          <div className="willow-explorer-detail-column">
            <aside className="willow-detail" aria-label="详情">
              <div className="willow-detail-heading">
                <span className="workspace-file-icon" aria-hidden="true">
                  {detailKind === "directory" ? <Folder size={20} strokeWidth={1.5} /> : <FileIcon size={20} strokeWidth={1.5} />}
                </span>
                <div className="willow-detail-title">
                  <h2 title={detail ? detail.path : currentPath}>{detailName}</h2>
                  <span>{detail ? entryType(detail) : "文件夹"}{detailSize ? ` · ${detailSize}` : ""}</span>
                </div>
              </div>
              <dl className="willow-detail-list">
                <div><dt>位置</dt><dd title={detail ? detail.path : "我的资源"}>{detail ? detail.path : "我的资源"}</dd></div>
                {detail?.updated_at ? <div><dt>修改时间</dt><dd>{formatDate(detail.updated_at)}</dd></div> : null}
                {detail && detail.kind === "file" && sourceLabel(detail.source) ? <div><dt>来源</dt><dd>{sourceLabel(detail.source)}</dd></div> : null}
                {detail ? null : (
                  <div><dt>已加载</dt><dd>{pager.loaded} 项{pager.more ? "（还有更多）" : ""}</dd></div>
                )}
              </dl>
              <div className="willow-detail-actions">
                {detail?.kind === "file" ? (
                  picking ? (
                    // 选择器的主操作就是「用这个文件」：点它等价于双击，同样先登记再回调。
                    <button type="button" className="primary" disabled={busy !== null} onClick={() => void chooseFile(detail)}>
                      <Check size={16} aria-hidden="true" />选择此文件
                    </button>
                  ) : (
                    <button type="button" className="primary" onClick={() => openPreview(detail)}>
                      <Eye size={16} aria-hidden="true" />预览
                    </button>
                  )
                ) : detail?.kind === "directory" ? (
                  <button type="button" className="primary" onClick={() => {
                    const directory = svar.current;
                    directory?.exec("set-path", { id: toId(detail.path), panel: 0 });
                  }}>
                    <FolderOpen size={16} aria-hidden="true" />打开
                  </button>
                ) : null}
              </div>
              {picking
                ? <p className="willow-detail-hint">
                    {detail?.kind === "file" ? "点「选择此文件」或双击文件，把它附加到这条消息。" : "先进入文件夹，双击文件即可把它附加到这条消息。"}
                  </p>
                : detail ? <p className="willow-detail-hint">重命名、下载与删除在工具栏或右键菜单中执行；双击文件可直接打开。</p>
                  : <p className="willow-detail-hint">
                      单击选择文件或文件夹查看详情，双击文件打开预览；新建在工具栏，也可在空白处右键。
                    </p>}
            </aside>
          </div>
        </div>
      </div>

      <div className="willow-explorer-footer">
        <span>共 {pager.loaded} 项{pager.more ? "（还有更多）" : ""}</span>
        {quota ? <span>已用 {formatBytes(quota.used_bytes) || "0 B"} / {formatBytes(quota.limit_bytes) || "—"}</span> : null}
      </div>

      {newMenu ? (
        <div className="willow-new-menu-layer" onClick={() => setNewMenu(null)}>
          <div
            ref={newMenuRef}
            className="willow-new-menu"
            role="menu"
            aria-label="新建"
            style={{ left: Math.max(12, Math.min(newMenu.left, window.innerWidth - 200)), top: Math.min(newMenu.top, window.innerHeight - 120) }}
            onClick={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              role="menuitem"
              // 与空白区右键共用同一个入口：默认名会避开当前层重名。
              onClick={() => openCreate("directory", newMenu.path)}
            >
              <Folder size={16} aria-hidden="true" />新建文件夹
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => openCreate("file", newMenu.path)}
            >
              <Edit3 size={16} aria-hidden="true" />新建文本文档
            </button>
          </div>
        </div>
      ) : null}

      {create ? (
        <Dialog
          title={create.mode === "create"
            ? (create.kind === "directory" ? "新建文件夹" : "新建文本文档")
            : `重命名${create.kind === "directory" ? "文件夹" : "文件"}`}
          busy={createBusy}
          onClose={() => { setCreate(null); setCreateError(""); }}
        >
          <form
            className="workspace-dialog-form"
            onSubmit={(event) => {
              event.preventDefault();
              void submitCreate();
            }}
          >
            <label>
              {create.mode === "create" ? "名称" : "新名称"}
              <input
                ref={createInput}
                value={create.value}
                aria-label="名称"
                spellCheck={false}
                autoComplete="off"
                disabled={createBusy}
                onChange={(event) => setCreate({ ...create, value: event.target.value })}
              />
            </label>
            {/*
              保存位置是名称输入的辅助说明，不是下一个字段：与输入框贴得比字段之间更近，
              路径值单独提为正文色，避免「保存到.x」连成一串读不出落点。
            */}
            <p className="willow-dialog-path">
              {"保存到 "}
              <span className="willow-dialog-path-value">
                {create.mode === "create" ? joinPath(create.parent, "") || "我的资源" : parentPath(create.path) || "我的资源"}
              </span>
            </p>
            {createError ? <p className="willow-dialog-error" role="alert">{createError}</p> : null}
            <div className="modal-footer">
              <button type="button" className="secondary" disabled={createBusy} onClick={() => { setCreate(null); setCreateError(""); }}>取消</button>
              <button type="submit" className="primary" disabled={createBusy}>
                {createBusy ? <><Loader2 size={16} className="spin" aria-hidden="true" />正在保存</> : create.mode === "create" ? "创建" : "保存"}
              </button>
            </div>
          </form>
        </Dialog>
      ) : null}

      {deleting ? (
        <Dialog title="删除确认" busy={busy !== null} onClose={() => setDeleting(null)}>
          <p>
            将删除 {deleting.preview.files} 个文件和 {deleting.preview.directories} 个文件夹，云电脑也将无法再访问这些内容。
          </p>
          <div className="modal-footer">
            <button type="button" className="secondary" onClick={() => setDeleting(null)}>取消</button>
            <button type="button" className="danger" disabled={busy !== null} onClick={() => void confirmDelete()}>确认删除</button>
          </div>
        </Dialog>
      ) : null}

      <Dialog open={transfer !== null} title="目标位置有同名项目" busy={transferBusy} onClose={() => setTransfer(null)}>
        {transfer ? (
          <div className="willow-explorer-conflict">
            <p>以下项目在目标位置已经存在，请选择处理方式。</p>
            <ul>
              {transfer.detail.conflicts.map((item) => (
                <li key={`${item.kind}:${item.path}`}>
                  <span>{item.path}</span>
                  <em>{item.kind === "file" ? "文件" : item.kind === "directory" ? "文件夹" : "类型冲突"}</em>
                </li>
              ))}
            </ul>
            <div className="willow-explorer-conflict-actions">
              <button
                type="button"
                disabled={transferBusy}
                onClick={() => {
                  const request = transfer;
                  setTransferBusy(true);
                  setTransfer(null);
                  void runTransfer(request.kind, request.paths, request.destination, "keep_both").finally(() => setTransferBusy(false));
                }}
              >
                保留两份
              </button>
              {transfer.detail.conflicts.every((item) => item.kind !== "type_mismatch") ? (
                <button
                  type="button"
                  disabled={transferBusy}
                  onClick={() => {
                    const request = transfer;
                    const expected: Record<string, string> = {};
                    request.detail.conflicts.forEach((item) => { if (item.revision) expected[item.path] = item.revision; });
                    setTransferBusy(true);
                    setTransfer(null);
                    void runTransfer(request.kind, request.paths, request.destination, "replace", expected).finally(() => setTransferBusy(false));
                  }}
                >
                  {transfer.detail.conflicts.some((item) => item.kind === "directory") ? "合并并替换" : "替换"}
                </button>
              ) : null}
              <button type="button" disabled={transferBusy} onClick={() => setTransfer(null)}>取消</button>
            </div>
          </div>
        ) : null}
      </Dialog>

      {preview ? (
        <ResourcePreview
          key={`${scope}:${preview.path}`}
          path={preview.path}
          name={preview.name}
          scope={scope}
          onClose={() => setPreview(null)}
          restoreFocusSelector=".willow-detail-actions .primary, .willow-explorer-canvas .wx-list"
        />
      ) : null}
    </div>
  );
}

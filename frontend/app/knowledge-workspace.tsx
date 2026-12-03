"use client";

import { ChatWorkspace } from "./chat-workspace";
import { Modal } from "./modal";
import { FilePreview } from "./resource-preview";
import { request } from "./api";
import { useAuth } from "./auth";
import { RetrievalPanel } from "./retrieval-panel";
import { useUiStore } from "./ui-store";
import { WorkspaceNavigation, WorkspaceShell } from "./workspace-shell";
import { KnowledgeNavigation } from "./knowledge-navigation";
import { WorkspaceHeader, WorkspaceSkeleton } from "./workspace-header";
import { useDocumentUploads } from "./document-uploads";
import { documentIssue, documentRetryLabel, viewFromParams, workspaceScreen } from "./workspace-types";
import { bytes as formatBytes } from "./storage-types";
import { DocumentTableSkeleton } from "../features/knowledge/document-table-skeleton";
import { cacheDocuments, cacheLibraries, readCachedDocuments, readCachedLibraries } from "../features/knowledge/workspace-cache";
import type {
  Health,
  KnowledgeBase,
  KnowledgeView,
  Preview,
  SourceDocument,
  WorkspaceScreen,
} from "./workspace-types";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { AnimatePresence } from "motion/react";
import { Motion, springPress, springToast } from "../components/ui/motion";
import { transition as motionTransition } from "@animate-ui/react/utils/motion";
import { FilterMenu } from "../components/ui/filter-menu";
import { SelectionHighlight, SelectionHighlightItem, moveSelectionFocus } from "../components/ui/selection-list";
import { Tooltip } from "../components/ui/tooltip";
import { spring } from "@animate-ui/react/utils/motion";
import { FormEvent, ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowRight,
  Archive,
  BookOpen,
  Check,
  ChevronRight,
  CircleAlert,
  FileText,
  FolderClosed,
  Layers3,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings2,
  Trash2,
  Upload,
  XCircle,
  X,
} from "lucide-react";

const STATUS: Record<string, string> = {
  ready: "已就绪",
  queued: "排队中",
  processing: "处理中",
  failed: "处理失败",
  deleted: "已删除",
};
const LIBRARY_STATUS: Record<string, string> = {
  draft: "草稿",
  processing: "处理中",
  ready: "可用",
  error: "处理失败",
  archived: "已归档",
};

function extension(filename: string) {
  return filename.split(".").pop()?.toUpperCase() ?? "FILE";
}

/**
 * 把时间格式化为元数据带里的短日期。
 *
 * 当年内的日期省略年份，避免「最近检索 2026-12-01」占用过宽；
 * 跨年时保留年份，防止读者误判时间。
 *
 * Args:
 *   value: ISO 时间字符串。
 *
 * Returns:
 *   形如「12-01」或「2025-12-01」的短日期。
 */
function formatDate(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return date.getFullYear() === new Date().getFullYear()
    ? `${month}-${day}`
    : `${date.getFullYear()}-${month}-${day}`;
}

/**
 * 知识库目录的标签筛选。
 *
 * 标签是多选、可叠加、可清空的筛选条件，按面板条目的判定标准属于「筛选」而非
 * 「位置」，因此放在主区工具栏而不是左侧导航面板。选中项用 aria-pressed 暴露，
 * 计数表示拥有该标签的知识库数量；没有标签时不占位。
 */
function TagFilter({
  tags,
  selected,
  loading,
  onToggle,
  onClear,
}: {
  tags: { name: string; count: number }[];
  selected: string[];
  loading: boolean;
  onToggle: (tag: string) => void;
  onClear: () => void;
}) {
  if (loading && !tags.length) return null;
  if (!tags.length) return null;
  return (
    <div className="tag-filter" role="group" aria-label="按标签筛选">
      {tags.map(({ name, count }) => {
        const active = selected.includes(name);
        return (
          <button
            key={name}
            type="button"
            className={active ? "tag-filter-chip selected" : "tag-filter-chip"}
            aria-pressed={active}
            title={`${name}（${count}）`}
            onClick={() => onToggle(name)}
          >
            <span>{name}</span>
            <span className="tag-filter-count">{count}</span>
          </button>
        );
      })}
      {selected.length > 0 && (
        <button type="button" className="tag-filter-clear" onClick={onClear}>清除筛选</button>
      )}
    </div>
  );
}

type DocumentAction = {
  key: string;
  label: string;
  icon: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  run: () => void;
};

/**
 * 文档行操作菜单。
 *
 * 把过去常驻在行尾的多个图标收成一个「更多」入口，避免每行出现 3–5 个
 * 同等权重的按钮。菜单沿用现有 Modal 锚定模式：定位、外部点击、Escape
 * 与焦点返回都由 Dialog 承担，条目使用 SelectionHighlight 的滑动高亮与
 * 方向键导航。危险操作始终排在最后。
 *
 * Args:
 *   doc: 当前行文档，用于生成无障碍名称。
 *   trash: 当前是否在回收站视图，决定「恢复」还是「移至回收站」。
 *   busy: 是否正在执行其它操作，用于禁用条目。
 *   canEdit: 当前账号是否可编辑，只读时隐藏写操作。
 *   onPreview/onDelete/onRetry/onCancel/onReplace: 各动作回调。
 */
function DocumentRowMenu({
  doc,
  trash,
  busy,
  canEdit,
  onPreview,
  onDelete,
  onRetry,
  onCancel,
  onReplace,
}: {
  doc: SourceDocument;
  trash: boolean;
  busy: boolean;
  canEdit: boolean;
  onPreview: () => void;
  onDelete: () => void;
  onRetry: () => void;
  onCancel: () => void;
  onReplace: () => void;
}) {
  const triggerId = `document-actions-${doc.id}`;
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const jobState = doc.job?.state;
  const retryable = !!doc.job && ["failed", "cancelled"].includes(jobState ?? "")
    && doc.job.failure?.code !== "needs_reconciliation"
    && (jobState === "cancelled" || doc.job.failure?.retryable !== false);
  const running = !!doc.job && ["queued", "running"].includes(jobState ?? "");

  const actions: DocumentAction[] = [
    { key: "preview", label: "查看原文", icon: <BookOpen size={15} />, run: onPreview },
  ];
  if (!trash && canEdit) {
    if (retryable) actions.push({ key: "retry", label: "重试处理", icon: <RotateCcw size={15} />, disabled: busy, run: onRetry });
    if (running) actions.push({ key: "cancel", label: "取消处理", icon: <XCircle size={15} />, disabled: busy, run: onCancel });
    actions.push({
      key: "replace",
      label: "替换原件",
      icon: <Upload size={15} />,
      disabled: busy || !doc.content_hash,
      run: onReplace,
    });
  }
  if (canEdit) {
    actions.push({
      key: "delete",
      label: trash ? "恢复文档" : "移至回收站",
      icon: trash ? <RotateCcw size={15} /> : <Trash2 size={15} />,
      danger: !trash,
      disabled: busy,
      run: onDelete,
    });
  }
  const firstAction = actions[0]?.key ?? "preview";

  return <>
    <Tooltip content="更多操作">
      <button
        type="button"
        id={triggerId}
        className="icon-button document-row-menu-trigger"
        aria-label={`${doc.filename} 的更多操作`}
        aria-haspopup="dialog"
        aria-expanded={!!anchor}
        onClick={(event) => {
          setHovered(null);
          const target = event.currentTarget;
          setAnchor((open) => (open ? null : target));
        }}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown" || anchor) return;
          event.preventDefault();
          setAnchor(event.currentTarget);
        }}
      >
        <MoreHorizontal size={16} />
      </button>
    </Tooltip>
    {anchor && (
      <Modal
        title={`${doc.filename} 的操作`}
        anchor={anchor}
        anchorWidth={176}
        anchorAlign="end"
        anchorMotion="menu"
        initialFocusSelector='[role="menuitem"]:not(:disabled)'
        restoreFocusSelector={`[id="${triggerId}"]`}
        onClose={() => setAnchor(null)}
      >
        <SelectionHighlight value={hovered ?? firstAction} onValueChange={setHovered}>
          <div
            className="document-row-menu"
            role="menu"
            aria-label={`${doc.filename} 的操作`}
            onKeyDown={(event) => { if (moveSelectionFocus(event, '[role="menuitem"]:not(:disabled)')) setHovered(null); }}
          >
            {actions.map((action) => (
              <SelectionHighlightItem key={action.key} value={action.key}>
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={action.key === firstAction ? 0 : -1}
                  className={action.danger ? "document-row-menu-item danger" : "document-row-menu-item"}
                  disabled={action.disabled}
                  onFocus={() => setHovered(action.key)}
                  onClick={() => { setAnchor(null); action.run(); }}
                >
                  {action.icon}
                  <span>{action.label}</span>
                </button>
              </SelectionHighlightItem>
            ))}
          </div>
        </SelectionHighlight>
      </Modal>
    )}
  </>;
}

export default function KnowledgeWorkspace({ libraryId: libraryIdProp, view: viewProp, screen: screenProp }: {
  /** 路径段给出的知识库 ID；未提供时兼容旧的 `?library=` 参数。 */
  libraryId?: string;
  /** 路径段给出的分区；未提供时兼容旧的 `?view=` 参数。 */
  view?: KnowledgeView;
  /** 页面明确定位的区域；未提供时按查询参数推断（兼容首页入口）。 */
  screen?: WorkspaceScreen;
} = {}) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const workspaceParams = useRef(searchParams);
  // Intercepted settings routes keep the workspace mounted beneath the dialog.
  if (pathname === "/") workspaceParams.current = searchParams;
  const params = workspaceParams.current;
  const { session } = useAuth();
  const cacheScope = session.user.id;
  const uploads = useDocumentUploads();
  const canEdit = true;
  const [libraries, setLibraries] = useState<KnowledgeBase[]>(() => readCachedLibraries(cacheScope) ?? []);
  const selectedId = libraryIdProp ?? params.get("library") ?? "";
  const cachedDocuments = selectedId ? readCachedDocuments(cacheScope, selectedId) : undefined;
  const [documents, setDocuments] = useState<SourceDocument[]>(() => cachedDocuments ?? []);
  const [health, setHealth] = useState<Health | null>(null);
  const [healthLoading, setHealthLoading] = useState(true);
  const screen: WorkspaceScreen = screenProp ?? workspaceScreen(params);
  useEffect(() => {
    if (pathname === "/" && params.has("extensions")) router.replace("/extensions", { scroll: false });
  }, [pathname, params, router]);
  // 旧入口（/?library=…&view=…、/?catalog=1）重定向到路径式地址，保留深链参数。
  useEffect(() => {
    if (screenProp || pathname !== "/") return;
    const library = params.get("library");
    if (!library && !params.has("catalog")) return;
    const next = new URLSearchParams(params.toString());
    ["library", "view", "catalog", "chat", "extensions"].forEach(key => next.delete(key));
    const query = next.toString();
    const target = library
      ? `/knowledge/${library}/${viewFromParams(params.get("view"))}`
      : "/knowledge";
    router.replace(`${target}${query ? `?${query}` : ""}`, { scroll: false });
  }, [screenProp, pathname, params, router]);
  const requestedView = params.get("view");
  const view: KnowledgeView = viewProp ?? viewFromParams(requestedView);
  useEffect(() => {
    if (viewProp || screenProp) return;
    if (pathname !== "/" || screen !== "knowledge" || !requestedView ||
        ["documents", "retrieval", "settings"].includes(requestedView)) return;
    const corrected = new URLSearchParams(params.toString());
    corrected.set("view", "documents");
    router.replace(`/?${corrected.toString()}`, { scroll: false });
  }, [viewProp, screenProp, pathname, screen, requestedView, params, router]);
  const [librarySearch, setLibrarySearch] = useState("");
  // 目录页的标签筛选与搜索叠加生效；切换路由后随目录页重新挂载而复位。
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  /** 目录页状态筛选：与搜索、标签并列叠加。 */
  const [statusFilter, setStatusFilter] = useState<"all" | "ready" | "archived">("all");
  const toggleTag = useCallback((tag: string) => {
    const normalized = tag.trim();
    if (!normalized) return;
    setSelectedTags((current) => current.includes(normalized)
      ? current.filter((item) => item !== normalized)
      : [...current, normalized]);
  }, []);
  /** 标签聚合：按知识库数量降序，计数表示拥有该标签的库数。 */
  const libraryTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const library of libraries) {
      for (const rawTag of library.tags) {
        const tag = rawTag.trim();
        if (tag) counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
    return Array.from(counts, ([name, count]) => ({ name, count }))
      .sort((left, right) => right.count - left.count || left.name.localeCompare(right.name, "zh-Hans-CN"));
  }, [libraries]);
  const [documentSearch, setDocumentSearch] = useState("");
  const [trash, setTrash] = useState(false);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [docFilter, setDocFilter] = useState<"all" | "ready" | "processing" | "failed">("all");
  const [loading, setLoading] = useState(() => !cachedDocuments);
  // 缓存命中时保留旧表格，只用局部 aria-busy 表达正在核对；只有目标没有缓存才出骨架。
  const [documentsRevalidating, setDocumentsRevalidating] = useState(false);
  const documentTableRef = useRef<HTMLDivElement>(null);
  const libraryDestination = `${screen}:${selectedId}`;
  const libraryDestinationRef = useRef(libraryDestination);
  libraryDestinationRef.current = libraryDestination;
  const libraryRequest = useRef(0);
  const [libraryLoadedFor, setLibraryLoadedFor] = useState<string | null>(null);
  const [librariesLoading, setLibraryLoading] = useState(() => readCachedLibraries(cacheScope) === undefined);
  const libraryLoading = librariesLoading || libraryLoadedFor !== libraryDestination;
  const [libraryError, setLibraryError] = useState("");
  const [documentError, setDocumentError] = useState("");
  const setSidebarOpen = useUiStore((state) => state.setSidebarOpen);
  const [modal, setModal] = useState<
    "create" | "edit" | null
  >(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [tagsInput, setTagsInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [modalError, setModalError] = useState("");
  const [notice, setNotice] = useState<{
    text: string;
    error?: boolean;
  } | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [sourcePreview, setSourcePreview] = useState<SourceDocument | null>(null);
  const selectedRef = useRef(selectedId);
  const documentRequest = useRef(0);
  selectedRef.current = selectedId;

  const notifyError = useCallback((error: unknown) => {
    setNotice({
      text: error instanceof Error ? error.message : "请求失败，请稍后重试",
      error: true,
    });
  }, []);
  const refreshHealth = useCallback(async () => {
    setHealthLoading(true);
    try {
      setHealth(await request<Health>("/health"));
    } catch {
      setHealth(null);
    } finally {
      setHealthLoading(false);
    }
  }, []);
  const loadLibraries = useCallback(async () => {
    const sequence = ++libraryRequest.current;
    const isCurrent = () => sequence === libraryRequest.current &&
      libraryDestinationRef.current === libraryDestination;
    setLibraryLoading(true);
    try {
      const data = await request<KnowledgeBase[]>("/knowledge-bases");
      if (isCurrent()) {
        setLibraries(data);
        cacheLibraries(cacheScope, data);
        setLibraryError("");
      }
    } catch (error) {
      if (isCurrent()) {
        setLibraryError(error instanceof Error ? error.message : "知识库加载失败");
        throw error;
      }
    } finally {
      if (isCurrent()) {
        setLibraryLoadedFor(libraryDestination);
        setLibraryLoading(false);
      }
    }
  }, [libraryDestination, cacheScope]);
  const loadDocuments = useCallback(async (id: string, quiet = false) => {
    const sequence = ++documentRequest.current;
    if (!quiet) {
      // 骨架即将替换数据行时，如果焦点还在表格内，先移到仍然存在的表格容器，避免掉到 body。
      if (documentTableRef.current?.contains(document.activeElement)) {
        documentTableRef.current.focus({ preventScroll: true });
      }
      setLoading(true);
    }
    try {
      const data = await request<SourceDocument[]>(
        `/knowledge-bases/${id}/documents`,
      );
      if (sequence === documentRequest.current && selectedRef.current === id) {
        cacheDocuments(cacheScope, id, data);
        setDocuments(data);
        setDocumentError("");
      }
    } catch (error) {
      if (sequence === documentRequest.current && selectedRef.current === id)
        setDocumentError(error instanceof Error ? error.message : "文档加载失败");
      throw error;
    } finally {
      if (sequence === documentRequest.current && selectedRef.current === id)
        setLoading(false);
    }
  }, [cacheScope]);
  useEffect(() => {
    // SPA navigation keeps this workspace mounted, including after Agent writes.
    // Re-read authorized metadata before treating a cached miss as inaccessible.
    setLibraryLoadedFor(null);
    void loadLibraries().catch(notifyError);
  }, [loadLibraries, notifyError]);
  useEffect(() => {
    void refreshHealth();
  }, [refreshHealth]);
  useEffect(() => {
    const admitted = (event: Event) => {
      const id = (event as CustomEvent<{ library: string }>).detail.library;
      if (id === selectedRef.current) void loadDocuments(id, true).catch(notifyError);
      void loadLibraries().catch(notifyError);
    };
    window.addEventListener("rag-upload-admitted", admitted);
    return () => window.removeEventListener("rag-upload-admitted", admitted);
  }, [loadDocuments, loadLibraries, notifyError]);
  useEffect(() => {
    setDocumentError("");
    setPreview(null);
    setSourcePreview(null);
    setDocumentSearch("");
    setTrash(false);
    if (!selectedId) {
      setDocuments([]);
      setDocumentsRevalidating(false);
      setLoading(false);
      return;
    }
    const cached = readCachedDocuments(cacheScope, selectedId);
    if (cached) {
      // stale-while-revalidate：先显示上次的文档，再静默核对；表格保持可读，仅局部 aria-busy。
      setDocuments(cached);
      setLoading(false);
      setDocumentsRevalidating(true);
      void loadDocuments(selectedId, true)
        .catch(notifyError)
        .finally(() => {
          if (selectedRef.current === selectedId) setDocumentsRevalidating(false);
        });
      return;
    }
    setDocuments([]);
    setDocumentsRevalidating(false);
    void loadDocuments(selectedId).catch(notifyError);
  }, [selectedId, loadDocuments, notifyError, cacheScope]);
  useEffect(() => {
    if (
      !selectedId ||
      !documents.some((doc) => ["queued", "processing"].includes(doc.status))
    )
      return;
    const timer = setInterval(() => {
      loadDocuments(selectedId, true).catch(notifyError);
      loadLibraries().catch(notifyError);
    }, 3000);
    return () => clearInterval(timer);
  }, [documents, selectedId, loadDocuments, loadLibraries, notifyError]);
  useEffect(() => {
    if (!notice || notice.error) return;
    const timer = setTimeout(() => setNotice(null), 5000);
    return () => clearTimeout(timer);
  }, [notice]);

  function openModal(next: "create" | "edit" | "upload") {
    if (next === "upload") {
      if (selected) uploads.open({ id: selected.id, name: selected.name });
      return;
    }
    setModalError("");
    setTagsInput("");
    setModal(next);
  }
  function openEditLibrary() {
    if (!selected) return;
    setName(selected.name);
    setDescription(selected.description || "");
    setTagsInput(selected.tags.join(", "));
    setModalError("");
    setModal("edit");
  }
  async function updateLibrary(event: FormEvent) {
    event.preventDefault();
    if (!selectedId) return;
    setBusy(true);
    setModalError("");
    try {
      await request(`/knowledge-bases/${selectedId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: name.trim(),
          description: description.trim() || null,
          tags: tagsInput.split(",").map((tag) => tag.trim()).filter(Boolean),
        }),
      });
      setModal(null);
      setNotice({ text: "知识库信息已更新" });
      await loadLibraries();
    } catch (error) {
      setModalError(error instanceof Error ? error.message : "保存失败");
    } finally {
      setBusy(false);
    }
  }
  async function changeLibraryArchive(action: "archive" | "restore") {
    if (!selectedId) return;
    setBusy(true);
    try {
      await request(`/knowledge-bases/${selectedId}/${action}`, {
        method: "POST",
      });
      setNotice({ text: action === "archive" ? "知识库已归档" : "知识库已恢复" });
      await loadLibraries();
    } catch (error) {
      notifyError(error);
    } finally {
      setBusy(false);
    }
  }
  function openReplacement(doc: SourceDocument) {
    setModal(null);
    if (selected && doc.content_hash) uploads.open({ id: selected.id, name: selected.name, replacement: { id: doc.id, hash: doc.content_hash }, filename: doc.filename });
  }
  async function refresh(id: string) {
    if (selectedRef.current === id) setDocumentsRevalidating(true);
    try {
      await Promise.all([
        selectedRef.current === id ? loadDocuments(id, true) : Promise.resolve(),
        loadLibraries(),
      ]);
    } finally {
      if (selectedRef.current === id) setDocumentsRevalidating(false);
    }
  }
  async function refreshDocuments() {
    if (!selectedId || loading || documentsRevalidating) return;
    setDocumentsRevalidating(true);
    try {
      await loadDocuments(selectedId, true);
    } catch (error) {
      notifyError(error);
    } finally {
      if (selectedRef.current === selectedId) setDocumentsRevalidating(false);
    }
  }
  async function createLibrary(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setModalError("");
    try {
      const created = await request<KnowledgeBase>("/knowledge-bases", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: name.trim(),
          description: description.trim() || null,
          tags: tagsInput.split(",").map((tag) => tag.trim()).filter(Boolean),
        }),
      });
      setLibraries((items) => {
        const next = [created, ...items];
        cacheLibraries(cacheScope, next);
        return next;
      });
      openLibrary(created.id);
      setName("");
      setDescription("");
      setTagsInput("");
      setModal(null);
      setNotice({ text: "知识库已创建" });
    } catch (error) {
      setModalError(error instanceof Error ? error.message : "创建失败");
    } finally {
      setBusy(false);
    }
  }
  async function updateDocument(
    doc: SourceDocument,
    action: "delete" | "restore",
  ) {
    const id = selectedId;
    setBusy(true);
    try {
      await request(
        `/documents/${doc.id}${action === "restore" ? "/restore" : ""}`,
        { method: action === "delete" ? "DELETE" : "POST" },
      );
      setNotice({
        text: action === "delete" ? "文档已移至回收站" : "文档已恢复",
      });
      await refresh(id);
    } catch (error) {
      notifyError(error);
    } finally {
      setBusy(false);
    }
  }
  async function updateJob(doc: SourceDocument, action: "retry" | "cancel") {
    if (!doc.job) return;
    setBusy(true);
    try {
      await request(`/jobs/${doc.job.id}/${action}`, { method: "POST" });
      setNotice({ text: action === "retry" ? "任务已重新排队" : "任务已取消" });
      await refresh(selectedId);
    } catch (error) {
      notifyError(error);
    } finally {
      setBusy(false);
    }
  }
  async function showDocument(doc: SourceDocument) {
    setSourcePreview(doc);
  }
  async function showParsedDocument(doc: SourceDocument) {
    setPreview({
      id: doc.id,
      filename: doc.filename,
      text: "正在加载解析内容…",
      detail: `${extension(doc.filename)} · ${formatBytes(doc.size_bytes)}${doc.parser_name ? ` · ${doc.parser_name}` : ""}`,
      error: documentIssue(doc),
    });
    try {
      const preview = await request<{
        id: string;
        filename: string;
        parser_name?: string | null;
        content_origin?: string;
        parsed_text?: string | null;
        error_detail?: string | null;
        failure?: { message: string } | null;
      }>(`/documents/${doc.id}/preview`);
      setPreview((current) =>
        current?.id === doc.id
          ? {
              ...current,
              text: preview.parsed_text || "暂无解析内容",
              detail: `${extension(preview.filename)} · ${formatBytes(doc.size_bytes)}${preview.content_origin === "ai_assisted" ? " · AI 辅助生成" : ""}`,
              error: preview.failure?.message || preview.error_detail || current.error,
            }
          : current,
      );
    } catch (error) {
      setPreview((current) =>
        current?.id === doc.id
          ? {
              ...current,
              text: "无法加载解析内容",
              error: error instanceof Error ? error.message : "预览加载失败",
            }
          : current,
      );
    }
  }
  const linkedDocument = params.get("document");
  const openedLinkedDocument = useRef("");
  useEffect(() => {
    if (screen !== "knowledge" || !linkedDocument || openedLinkedDocument.current === linkedDocument) return;
    const doc = documents.find(item => item.id === linkedDocument && item.knowledge_base_id === selectedId);
    if (doc) {
      openedLinkedDocument.current = linkedDocument;
      void showDocument(doc);
    }
  }, [linkedDocument, documents, selectedId, screen]);
  function openLibrary(
    id: string,
    destination: "knowledge" | "chat" = "knowledge",
  ) {
    setSidebarOpen(false);
    if (destination === "chat") {
      router.push(`/?chat=1&library=${id}`, { scroll: false });
      return;
    }
    router.push(`/knowledge/${id}/documents`, { scroll: false });
  }
  // 已加载过的知识库元数据可以直接复用：SPA 切换目标时保留旧内容，等刷新后再判断不可访问。
  const selected = !libraryError
    ? libraries.find((item) => item.id === selectedId)
    : undefined;
  const activeDocuments = documents.filter((doc) => doc.status !== "deleted");
  const visibleDocuments = documents.filter(
    (doc) =>
      (doc.status === "deleted") === trash &&
      (docFilter === "all" || (docFilter === "processing"
        ? doc.status === "processing" || doc.status === "queued"
        : doc.status === docFilter)) &&
      doc.filename.toLowerCase().includes(documentSearch.toLowerCase()),
  );
  const filteredLibraries = libraries.filter((item) => {
    const matchesSearch = [item.name, item.description || "", ...item.tags]
      .join(" ")
      .toLowerCase()
      .includes(librarySearch.toLowerCase());
    // 状态筛选与搜索、标签并列叠加：全部 / 可用 / 已归档。
    const matchesStatus = statusFilter === "all" || item.status === statusFilter;
    // 同一分面内的多个标签按「任一命中」处理：多选扩大而不是收窄目录结果。
    const matchesTags = !selectedTags.length ||
      item.tags.some((tag) => selectedTags.includes(tag.trim()));
    return matchesSearch && matchesTags && matchesStatus;
  });

  return (
    <>
      <WorkspaceShell screen={screen}>
      {screen === "chat" ? (
        <ChatWorkspace libraries={libraries} conversationId={params.get("conversation")} />
      ) : <>
      <WorkspaceNavigation>
        {screen !== "catalog" && (
          <KnowledgeNavigation
            screen={screen}
            selected={selected}
            filteredLibraries={filteredLibraries}
            librarySearch={librarySearch}
            libraryLoading={libraryLoading}
            canEdit={canEdit}
            onCatalog={() => {
              router.push("/knowledge", { scroll: false });
              setSidebarOpen(false);
            }}
            onLibrarySearchChange={setLibrarySearch}
            onOpenLibrary={openLibrary}
            onCreateLibrary={() => openModal("create")}
          />
        )}
      </WorkspaceNavigation>
        <WorkspaceHeader title={screen === "catalog" ? "知识库" : selected?.name || "知识库"}
          context={screen === "knowledge" && selected && selected.status !== "ready"
            ? <span className={`library-status ${selected.status}`}>
                {LIBRARY_STATUS[selected.status] || selected.status}
              </span>
            : undefined}
          actions={screen === "catalog" ? <button className="primary" disabled={!canEdit} onClick={() => openModal("create")}>
            <Plus size={16} />新建知识库
          </button> : selected && (
            <button
              className="secondary"
              onClick={() => openLibrary(selectedId, "chat")}
            >
              <MessageSquare size={15} />
              前往问答
            </button>
          )} />
        <div className="workspace-body">
        {libraryError && screen === "catalog" && <div className="workspace-request-error" role="alert">
          <CircleAlert size={16} /><span>{libraryError}</span>
          <button className="secondary" onClick={() => void loadLibraries().catch(notifyError)}><RefreshCw size={15} />重试</button>
        </div>}
        {screen === "catalog" ? (
          <Motion.section
            className="catalog"
            aria-label="知识库列表"
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={motionTransition.reveal}
          >
            <div className="catalog-toolbar">
              <span className="catalog-toolbar-summary">
                全部知识库 <span className="count">{libraryLoading ? <span className="count-placeholder" aria-hidden="true" /> : filteredLibraries.length}</span>
              </span>
              <div className="catalog-toolbar-actions">
                {libraries.some((item) => item.status !== "ready") || statusFilter !== "all" ? (
                  <FilterMenu label="状态" value={statusFilter} width={160}
                    onChange={(value) => setStatusFilter(value as typeof statusFilter)}
                    options={[
                      { value: "all", label: "全部状态" },
                      { value: "ready", label: "可用" },
                      { value: "archived", label: "已归档" },
                    ]} />
                ) : null}
                <TagFilter tags={libraryTags} selected={selectedTags} loading={libraryLoading}
                  onToggle={toggleTag} onClear={() => setSelectedTags([])} />
                <label className="search-field">
                  <Search size={15} />
                  <input
                    aria-label="搜索知识库"
                    placeholder="搜索知识库"
                    value={librarySearch}
                    onChange={(event) => setLibrarySearch(event.target.value)}
                  />
                </label>
              </div>
            </div>
            {libraryLoading && !libraries.length && <WorkspaceSkeleton variant="cards" />}
            <Motion.div layout className="library-grid" aria-busy={libraryLoading}>
              {filteredLibraries.map((library, index) => (
                <Motion.button
                  className="library-card"
                  key={library.id}
                  onClick={() => openLibrary(library.id)}
                  layout
                  initial={{ opacity: 0, y: 16, scale: 0.98 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  whileTap={springPress.whileTap}
                  transition={{ ...motionTransition.reveal, delay: Math.min(index, 5) * 0.045 }}
                >
                  <div className="library-card-head">
                    <span className="catalog-library-icon">
                      <BookOpen size={18} strokeWidth={1.8} />
                    </span>
                    <div className="library-card-title">
                      <h2>{library.name}</h2>
                      {library.status !== "ready" && (
                        <span className={`library-status ${library.status}`}>
                          {LIBRARY_STATUS[library.status] || library.status}
                        </span>
                      )}
                    </div>
                    <span className="library-card-count">
                      {library.document_count} 份
                    </span>
                  </div>
                  {library.description && <p className="library-card-description">{library.description}</p>}
                  {library.tags.length > 0 && (
                    <div className="library-card-tags">
                      {library.tags.map((tag) => (
                        <span key={tag}>{tag}</span>
                      ))}
                    </div>
                  )}
                </Motion.button>
              ))}
            </Motion.div>
            {!libraryLoading && !libraryError && !filteredLibraries.length && (
              <Motion.div
                className="empty-state"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
              >
                <BookOpen size={30} />
                <h2>
                  {librarySearch || selectedTags.length || statusFilter !== "all"
                      ? "没有匹配的知识库"
                      : "还没有知识库"}
                </h2>
                {librarySearch || selectedTags.length || statusFilter !== "all" ? (
                  <button type="button" className="text-button"
                    onClick={() => { setLibrarySearch(""); setSelectedTags([]); setStatusFilter("all"); }}>
                    清除筛选
                  </button>
                ) : (
                  <button type="button" className="primary" disabled={!canEdit}
                    onClick={() => openModal("create")}>
                    <Plus size={16} />新建知识库
                  </button>
                )}
              </Motion.div>
            )}
          </Motion.section>
        ) : selected ? (
          <>
            {/* 知识库身份只在壳体标题栏出现一次；主区这里只放一行元数据，
                与工具栏、表格共用同一条左轴，不再用图标块冒充标题。 */}
            <Motion.div
              className="library-meta"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              transition={motionTransition.fade}
            >
              <p className="library-meta-description" title={selected.description || undefined}>
                {selected.description || "暂无描述"}
              </p>
              <p className="library-meta-stats">
                <span>{selected.document_count} 份文档</span>
                <span aria-hidden="true">·</span>
                <span>
                  {selected.last_retrieval_at
                    ? `最近检索 ${formatDate(selected.last_retrieval_at)}`
                    : "尚未检索"}
                </span>
              </p>
            </Motion.div>
            {/* 分区是同一知识库的三个视角，属于页内切换；放在主区页签里，
                左面板只保留「我在哪个库、还能去哪」，不再承担页内切换。 */}
            {screen === "knowledge" && (
              <nav className="library-tabs" aria-label="知识库分区">
                {([
                  ["documents", "文档"],
                  ["retrieval", "检索测试"],
                  ["settings", "配置"],
                ] as const).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={view === key}
                    className={view === key ? "library-tab selected" : "library-tab"}
                    disabled={key === "retrieval" && selected?.status === "archived"}
                    onClick={() => {
                      if (view === key) return;
                      router.push(`/knowledge/${selectedId}/${key}`, { scroll: false });
                      if (key === "settings") void refreshHealth();
                    }}
                  >
                    {label}
                  </button>
                ))}
              </nav>
            )}
            {screen === "knowledge" && view === "settings" ? (
              <section className="configuration" aria-label="知识库配置">
                <h2>基本信息</h2>
                <dl className="configuration-fields">
                  <div>
                    <dt>名称</dt>
                    <dd>{selected.name}</dd>
                  </div>
                  <div>
                    <dt>描述</dt>
                    <dd>{selected.description || "暂无描述"}</dd>
                  </div>
                  <div>
                    <dt>标签</dt>
                    <dd>
                      {selected.tags.length ? (
                        <span className="configuration-tags">
                          {selected.tags.map((tag) => (
                            <span key={tag}>{tag}</span>
                          ))}
                        </span>
                      ) : (
                        "暂无标签"
                      )}
                    </dd>
                  </div>
                </dl>
                {canEdit && (
                  <div className="configuration-actions">
                    <button className="secondary" onClick={openEditLibrary}>
                      <Settings2 size={15} />
                      编辑知识库
                    </button>
                    {selected.status === "archived" ? (
                      <button
                        className="secondary"
                        disabled={busy}
                        onClick={() => void changeLibraryArchive("restore")}
                      >
                        <RotateCcw size={15} />
                        恢复知识库
                      </button>
                    ) : (
                      <button
                        className="secondary danger-action"
                        disabled={busy}
                        onClick={() => setConfirmArchive(true)}
                      >
                        <Archive size={15} />
                        归档知识库
                      </button>
                    )}
                  </div>
                )}
                <h2>当前服务配置</h2>
                <dl className="configuration-fields">
                  <div>
                    <dt>检索方式</dt>
                    <dd>混合检索</dd>
                  </div>
                  <div>
                    <dt>向量模型</dt>
                    <dd>
                      {healthLoading
                        ? "加载中…"
                        : !health
                          ? "无法获取配置"
                          : health.embedding.model || "未配置"}
                    </dd>
                  </div>
                  <div>
                    <dt>回答模型</dt>
                    <dd>
                      {healthLoading
                        ? "加载中…"
                        : !health
                          ? "无法获取配置"
                          : health.llm.model || "未配置"}
                    </dd>
                  </div>
                </dl>
              </section>
            ) : screen === "knowledge" && view === "retrieval" ? (
              <RetrievalPanel
                key={selectedId}
                knowledgeBaseId={selectedId}
                onPreview={setPreview}
              />
            ) : (
              <Motion.section
                className="documents-view"
                id="documents-view"
                aria-label="文档"
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                transition={motionTransition.reveal}
              >
                {documentError && <div className="workspace-request-error" role="alert">
                  <CircleAlert size={16} /><span>{documentError}</span>
                  <button className="secondary" onClick={() => void loadDocuments(selectedId, documents.length > 0).catch(notifyError)}><RefreshCw size={15} />重试</button>
                </div>}
                <div className="document-toolbar">
                  {/* 左侧只表达「在看什么」（文档 / 回收站），右侧是筛选与操作；
                      两类语义用一条竖线分开，避免视图切换与属性筛选混为一排。 */}
                  <div className="document-filters">
                    <button
                      className={!trash ? "active" : ""}
                      onClick={() => setTrash(false)}
                    >
                      全部文档
                      <span>{loading ? <span className="count-placeholder" aria-hidden="true" /> : activeDocuments.length}</span>
                    </button>
                    <button
                      className={trash ? "active" : ""}
                      onClick={() => setTrash(true)}
                    >
                      <Trash2 size={14} />
                      回收站
                      {!loading && documents.some((doc) => doc.status === "deleted") && (
                        <span>
                          {
                            documents.filter((doc) => doc.status === "deleted")
                              .length
                          }
                        </span>
                      )}
                    </button>
                  </div>
                  <div className="toolbar-actions">
                    {!trash && <FilterMenu label="状态" value={docFilter} width={160}
                      onChange={(value) => setDocFilter(value as typeof docFilter)}
                      options={[
                        { value: "all", label: "全部状态" },
                        { value: "ready", label: "已就绪" },
                        { value: "processing", label: "处理中" },
                        { value: "failed", label: "处理失败" },
                      ]} />}
                    <span className="toolbar-separator" aria-hidden="true" />
                    <label className="search-field document-search">
                      <Search size={15} />
                      <input
                        aria-label="搜索文档"
                        placeholder="搜索文档…"
                        value={documentSearch}
                        onChange={(event) =>
                          setDocumentSearch(event.target.value)
                        }
                      />
                    </label>
                    <button
                      className="icon-button bordered"
                      title="刷新文档"
                      aria-label="刷新文档"
                      aria-disabled={loading || documentsRevalidating}
                      onClick={() => void refreshDocuments()}
                    >
                      <RefreshCw
                        size={16}
                        className={loading || documentsRevalidating ? "spin" : ""}
                      />
                    </button>
                    <button
                      className="primary"
                      disabled={!canEdit || selected.status === "archived"}
                      data-upload-trigger
                      onClick={() => openModal("upload")}
                    >
                      <Plus size={16} />
                      上传文档
                    </button>
                  </div>
                </div>
                <div
                  className="table-wrap document-table"
                  ref={documentTableRef}
                  tabIndex={-1}
                  aria-busy={loading || documentsRevalidating}
                >
                  <table>
                    <thead>
                      <tr>
                        <th>文档名称</th>
                        <th>状态</th>
                        <th className="date-column">更新时间</th>
                        <th className="actions-column">
                          <span className="sr-only">操作</span>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {loading
                        ? <DocumentTableSkeleton rows={4} />
                        : visibleDocuments.map((doc) => {
                          const issue = documentIssue(doc);
                          return (
                            <tr key={doc.id} data-document-row={doc.id}>
                              <td>
                                <button
                                  className="document-name"
                                  onClick={() => showDocument(doc)}
                                  title={doc.filename}
                                >
                                  <span
                                    className={`file-symbol file-${extension(doc.filename).toLowerCase()}`}
                                  >
                                    <FileText size={20} strokeWidth={1.5} />
                                  </span>
                                  <span className="filename">
                                    <strong>{doc.filename}</strong>
                                    <small>
                                      {extension(doc.filename)} · {formatBytes(doc.size_bytes)}
                                    </small>
                                  </span>
                                </button>
                              </td>
                              <td>
                                <span
                                  className={`document-status ${doc.status}`}
                                  title={issue}
                                >
                                  <span className="status-dot" />
                                  {documentRetryLabel(doc.status, doc.job?.state, doc.job?.retry_after, doc.job?.retry_progress)
                                    || STATUS[doc.status] || doc.status}
                                </span>
                                {issue && <small className="document-error">{issue}</small>}
                              </td>
                              <td className="date-column metadata">
                                {formatDate(doc.updated_at ?? doc.created_at)}
                              </td>
                              <td>
                                <DocumentRowMenu
                                  doc={doc}
                                  trash={trash}
                                  busy={busy}
                                  canEdit={canEdit}
                                  onPreview={() => showDocument(doc)}
                                  onDelete={() => updateDocument(doc, trash ? "restore" : "delete")}
                                  onRetry={() => updateJob(doc, "retry")}
                                  onCancel={() => updateJob(doc, "cancel")}
                                  onReplace={() => openReplacement(doc)}
                                />
                              </td>
                            </tr>
                          );
                        })}
                    </tbody>
                  </table>
                  {!loading && !documentError && !visibleDocuments.length && (
                    trash || documentSearch ? (
                      <div className="empty-state">
                        <span className="empty-icon">
                          {trash
                            ? <Trash2 size={28} strokeWidth={1.4} />
                            : <Search size={28} strokeWidth={1.4} />}
                        </span>
                        <h2>{trash ? "回收站为空" : "没有匹配的文档"}</h2>
                        {documentSearch && <button
                          type="button"
                          className="text-button"
                          onClick={() => setDocumentSearch("")}
                        >
                          清除搜索
                        </button>}
                      </div>
                    ) : (
                      <section className="empty-state document-empty-guide" aria-label="开始使用这个知识库">
                        <h2>这个知识库还没有文档</h2>
                        <p className="document-empty-hint">
                          导入资料后，系统会解析并建立索引，完成后才能在检索与问答中找到它。
                        </p>
                        <ol className="document-empty-steps">
                          <li>
                            <span className="document-empty-index" aria-hidden="true">1</span>
                            <div>
                              <strong>上传文档</strong>
                              <small>支持 PDF、Word、Markdown、TXT 等格式</small>
                            </div>
                            <button
                              type="button"
                              className="primary"
                              disabled={!canEdit || selected.status === "archived"}
                              data-upload-trigger
                              onClick={() => openModal("upload")}
                            >
                              <Upload size={15} />上传文档
                            </button>
                          </li>
                          <li>
                            <span className="document-empty-index" aria-hidden="true">2</span>
                            <div>
                              <strong>等待处理完成</strong>
                              <small>状态变为「已就绪」后才会进入检索</small>
                            </div>
                            <span className="document-empty-note">上传后在此查看进度</span>
                          </li>
                          <li>
                            <span className="document-empty-index" aria-hidden="true">3</span>
                            <div>
                              <strong>验证检索效果</strong>
                              <small>用真实问题确认召回与引用位置</small>
                            </div>
                            <button
                              type="button"
                              className="secondary"
                              disabled={selected.status === "archived"}
                              onClick={() => router.push(`/knowledge/${selectedId}/retrieval`, { scroll: false })}
                            >
                              去检索测试
                            </button>
                          </li>
                        </ol>
                      </section>
                    )
                  )}
                </div>
                {!documentError && <footer className="table-footer">
                  <span role="status" aria-live="polite" aria-atomic="true">
                    {loading
                      ? "正在加载文档…"
                      : `共 ${visibleDocuments.length} 份${trash ? "已删除" : ""}文档`}
                  </span>
                </footer>}
              </Motion.section>
            )}
          </>
        ) : libraryLoading ? (
          <WorkspaceSkeleton />
        ) : libraryError ? (
          <div className="workspace-empty">
            <CircleAlert size={34} strokeWidth={1.4} />
            <h2>知识库内容暂时无法加载</h2>
            <p>{libraryError}</p>
            <button className="secondary" onClick={() => void loadLibraries().catch(notifyError)}>
              <RefreshCw size={15} />重试
            </button>
          </div>
        ) : (
          <div className="workspace-empty">
            <Layers3 size={36} strokeWidth={1.4} />
            <h2>无法访问这个知识库</h2>
            <p>知识库可能已删除，或你没有访问权限。</p>
              <button
                className="secondary"
                onClick={() => router.replace("/knowledge", { scroll: false })}
              >
                查看全部知识库
              </button>
          </div>
        )}
        </div>
      </>}
      </WorkspaceShell>
      <AnimatePresence initial={false}>
        {notice && (
          <Motion.div
            className={`toast ${notice.error ? "error" : ""}`}
            role={notice.error ? "alert" : "status"}
            initial={{ opacity: 0, y: 18, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 10, scale: 0.98 }}
            transition={springToast}
          >
            {notice.error ? <CircleAlert size={17} /> : <Check size={17} />}
            <span>{notice.text}</span>
            <button
              className="icon-button"
              aria-label="关闭通知"
              onClick={() => setNotice(null)}
            >
              <X size={15} />
            </button>
          </Motion.div>
        )}
      </AnimatePresence>
      {confirmArchive && (
        <Modal title="归档知识库" onClose={() => setConfirmArchive(false)} busy={busy}
          initialFocusSelector=".modal-footer .secondary">
          <div className="modal-form">
            <p className="confirm-copy">归档后将无法上传、检索或开始新问答，可随时恢复。</p>
            <p className="confirm-target" title={selected?.name}>{selected?.name}</p>
            <div className="modal-footer">
              <button type="button" className="secondary" onClick={() => setConfirmArchive(false)}>取消</button>
              <button type="button" className="button-danger" disabled={busy}
                onClick={() => { setConfirmArchive(false); void changeLibraryArchive("archive"); }}>
                <Archive size={15} />归档知识库
              </button>
            </div>
          </div>
        </Modal>
      )}
      {modal === "create" && (
        <Modal title="新建知识库" onClose={() => setModal(null)} busy={busy}>
          <form className="modal-form" onSubmit={createLibrary}>
            <label>
              名称
              <input
                autoFocus
                required
                maxLength={200}
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="例如：产品文档"
              />
            </label>
            <label>
              描述<span className="optional">选填</span>
              <textarea
                rows={3}
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                placeholder="知识库描述"
              />
            </label>
            <label>
              标签<span className="optional">选填，用逗号分隔</span>
              <input
                maxLength={500}
                value={tagsInput}
                onChange={(event) => setTagsInput(event.target.value)}
                placeholder="例如：产品、技术、内部"
              />
            </label>
            {modalError && (
              <p className="form-error" role="alert">
                {modalError}
              </p>
            )}
            <div className="modal-footer">
              <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() => setModal(null)}
              >
                取消
              </button>
              <button
                className="primary"
                type="submit"
                disabled={busy || !name.trim()}
              >
                {busy && <Loader2 size={15} className="spin" />}创建知识库
              </button>
            </div>
          </form>
        </Modal>
      )}
      {modal === "edit" && (
        <Modal title="编辑知识库" onClose={() => setModal(null)} busy={busy}>
          <form className="modal-form" onSubmit={updateLibrary}>
            <label>
              名称
              <input
                autoFocus
                required
                maxLength={200}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <label>
              描述<span className="optional">选填</span>
              <textarea
                rows={3}
                maxLength={2000}
                value={description}
                onChange={(event) => setDescription(event.target.value)}
              />
            </label>
            <label>
              标签<span className="optional">选填，用逗号分隔</span>
              <input
                maxLength={500}
                value={tagsInput}
                onChange={(event) => setTagsInput(event.target.value)}
                placeholder="例如：产品、技术、内部"
              />
            </label>
            {modalError && (
              <p className="form-error" role="alert">
                {modalError}
              </p>
            )}
            <div className="modal-footer">
              <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() => setModal(null)}
              >
                取消
              </button>
              <button
                className="primary"
                type="submit"
                disabled={busy || !name.trim()}
              >
                {busy && <Loader2 size={15} className="spin" />}保存修改
              </button>
            </div>
          </form>
        </Modal>
      )}
      {sourcePreview && <FilePreview key={`${session.user.id}:${sourcePreview.id}`} file={{ type: "document", id: sourcePreview.id, name: sourcePreview.filename }}
        initialPage={sourcePreview.id === linkedDocument ? Math.max(1, Number(params.get("page")) || 1) : 1}
        restoreFocusSelector={`[data-document-preview="${sourcePreview.id}"]`}
        scope={session.user.id} onClose={() => setSourcePreview(null)}
        alternate={<div className="file-viewer-info"><button type="button" className="secondary" onClick={() => { const doc = sourcePreview; setSourcePreview(null); void showParsedDocument(doc); }}>查看解析文本</button></div>} />}
      {preview && (
        <Modal title="原文详情" onClose={() => setPreview(null)} wide>
          <div className="preview-heading">
            <span className="file-symbol">
              <FileText size={22} />
            </span>
            <div>
              <h3>{preview.filename}</h3>
              <p>{preview.detail}</p>
            </div>
          </div>
          {preview.error && <p className="form-error">{preview.error}</p>}
          <div className="preview-text">{preview.text}</div>
        </Modal>
      )}
    </>
  );
}

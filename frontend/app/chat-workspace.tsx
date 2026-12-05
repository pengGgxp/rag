"use client";

import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Fragment, FormEvent, useCallback, useEffect, useLayoutEffect, useId, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  ArrowDown,
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Copy,
  ExternalLink,
  FileText,
  Globe,
  Loader2,
  Monitor,
  Minimize2,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  Puzzle,
  RefreshCw,
  Search,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { CopyButton, CopyButtonIcon } from "@animate-ui/react/primitives/buttons/copy";
import { ShimmeringText } from "@animate-ui/react/primitives/texts/shimmering";
import { transition as motionTransition } from "@animate-ui/react/utils/motion";
import { ApiError, request, streamRequest } from "./api";
import { ConversationHistory, InlineConversationTitle, type HistoryItem } from "./conversation-history";
import { useAuth } from "./auth";
import type { ThinkingCapability } from "./model-types";
import { Modal } from "./modal";
import { WorkspaceInspector, WorkspaceNavigation, useWorkspaceInspector } from "./workspace-shell";
import * as Tabs from "../components/ui/tabs";
import { WorkspaceHeader, WorkspaceSkeleton } from "./workspace-header";
import { useUiStore } from "./ui-store";
import { AnswerFeedback, type Feedback } from "./answer-feedback";
import { RETRIEVAL_MODES, TraceInspector } from "./retrieval-panel";
import { AnimatePresence, Motion, springChoice, springPress, springToast } from "../components/ui/motion";
import "./chat.css";
import { useRouter, useSearchParams } from "next/navigation";
import { RequestModelPicker } from "./request-model-picker";
import { ExtensionPicker } from "./extensions/extension-picker";
import { ExtensionSlashMenu, type SlashMenuHandle } from "./extensions/extension-slash-menu";
import type { ExtensionSelection } from "./extensions/extension-data";
import { DocumentMentionMenu, type MentionDocument, type MentionKnowledgeBase, type MentionResource, type MentionMenuHandle, type MentionReference } from "./document-mention-menu";
import { ConversationActivity } from "./conversation-activity";
import { MessageFileProvider, MessageFiles, useMessageFiles } from "./conversation-files";
import { workspaceFileId } from "./workspace-file-link";
import { plainLinkClick } from "./resource-file-link";
import { PreviewSurface, type Preview as CloudPreview } from "./cloud-preview";
import { CloudComputerProvider } from "./cloud-computer-context";
import { ConversationThinking } from "./conversation-thinking";
import { citationMarkers } from "./citation-markers";
import { Tooltip } from "../components/ui/tooltip";
import { ConversationContextControl, type ConversationContextState } from "./conversation-context-control";
import { acceptContextState } from "./conversation-context-state";
import { activityItem, appendActivity, appendText, processBlocks, updateThinking, type DisplayBlock, type ToolEvent } from "./conversation-display";
import "./conversation-experience.css";
import { AttachmentButton, DraftAttachments, MessageAttachments, useChatAttachments, type ChatAttachment } from "./chat-attachments";

type Library = {
  id: string;
  name: string;
  description?: string | null;
  document_count: number;
  status: string;
};
type Citation = {
  content_origin?: string;
  chunk_id: string;
  filename: string;
  text: string;
  char_start: number;
  char_end: number;
  heading_path?: string | null;
  page_number?: number | null;
  version_number?: number | null;
  knowledge_base_name: string;
  knowledge_base_id: string;
};
type Trace = {
  id: string;
  knowledge_base_name: string;
  knowledge_base_id: string;
};
type WebSource = { source_id: string; type: "web"; title: string; url: string; fetched_at: string; site_name?: string | null; call_ids?: string[] };
type Message = {
  id: string;
  sequence: number;
  role: "user" | "assistant";
  content: string;
  created_at?: string;
  attachments?: ChatAttachment[];
  document_mentions?: MentionDocument[];
  knowledge_base_mentions?: MentionKnowledgeBase[];
  resource_mentions?: MentionResource[];
  status: string;
  request_id?: string | null;
  citations: Citation[];
  web_sources?: WebSource[];
  traces: Trace[];
  tool_events?: ToolEvent[];
  display_blocks?: DisplayBlock[];
  refused: boolean;
  error_detail?: string | null;
  feedback?: Feedback | null;
  provider_name?: string | null;
  site_provider_id?: string | null;
  model?: string | null;
  thinking?: { label: string; option_id: string | null; config_version: number; kind: string } | null;
};
type ModelChoice = {
  id: string;
  name: string;
  model: string;
  available: boolean;
  supports_images?: boolean;
  supports_tools?: boolean;
  unavailable_reason?: "model_disabled" | "connection_disabled" | "pricing_unconfigured" | "service_not_ready" | null;
  thinking?: ThinkingCapability;
  context_capacity: number | null;
  max_output_tokens: number | null;
};
type ModelOptions = { default_provider_id: string | null; providers: ModelChoice[] };
type ContextResponse = {
  estimated_input_tokens: number; capacity: number | null; output_reserve: number | null;
  eligible: boolean; status: ConversationContextState["status"];
  window_id?: string | null; context_revision?: number;
};
const emptyContext: ConversationContextState = {
  estimatedInputTokens: null, capacity: null, outputReserve: null, eligible: false, status: "idle",
};
function contextState(value: ContextResponse): ConversationContextState {
  return { estimatedInputTokens: value.estimated_input_tokens, capacity: value.capacity,
    outputReserve: value.output_reserve, eligible: value.eligible, status: value.status,
    windowId: value.window_id, contextRevision: value.context_revision };
}
type Conversation = {
  id: string;
  title: string;
  revision: number;
  title_source?: string;
  title_task_status?: string | null;
  pinned_at?: string | null;
  knowledge_bases: { id: string; name: string }[];
  active_request_id: string | null;
  updated_at: string;
  messages: Message[];
  compactions?: { id: string; after_sequence: number; created_at: string }[];
  skill_ids: string[];
  mcp_server_ids: string[];
  question_workbench: boolean;
};
type Generation = {
  controller: AbortController;
  conversationId: string;
  requestId: string;
  epoch: number;
};
type HeldInput = { id: string; text: string; turn?: string; immediate?: boolean;
  attachments?: ChatAttachment[]; mentions?: DraftMention[]; error?: string };

function recoveryStatus(data: unknown) {
  const recovery = data as { category: string; attempt: number; max_attempts: number };
  if (recovery.category === "network_wait") return "正在等待网络恢复";
  if (recovery.category === "http_fallback") return "已切换连接方式，正在继续";
  return `${recovery.category === "busy" ? "服务繁忙，" : ""}正在重新连接… ${recovery.attempt}/${recovery.max_attempts}`;
}

function upsert(messages: Message[], message: Message) {
  const previous = messages.find(item => item.id === message.id && item.request_id === message.request_id);
  if (previous?.display_blocks && message.display_blocks) {
    message = { ...message, display_blocks: message.display_blocks.map(block => {
      const live = previous.display_blocks?.find(item => item.id === block.id);
      return block.type === "thinking" && live?.type === "thinking" && live.text !== undefined
        ? { ...block, text: live.text } : block;
    }) };
  }
  return [...messages.filter((item) => item.id !== message.id), message].sort(
    (a, b) => a.sequence - b.sequence,
  );
}
type DraftMention = MentionReference & { start: number; end: number };
type PositionedMention = MentionReference & { start?: number; end?: number };
function storedMentions(message: Pick<Message, "document_mentions" | "knowledge_base_mentions" | "resource_mentions">): PositionedMention[] {
  return [
    ...(message.knowledge_base_mentions ?? []).map(item => ({ ...item, kind: "knowledge_base" as const })),
    ...(message.document_mentions ?? []).map(item => ({ ...item, kind: "document" as const })),
    ...(message.resource_mentions ?? []).map(item => ({ ...item, kind: "resource" as const })),
  ];
}
function mentionToken(item: MentionReference) {
  return item.kind === "knowledge_base" ? `@知识库/${item.name}`
    : item.kind === "resource" ? `@资源/${item.path}`
    : `@${item.filename}（${item.knowledge_base_name ?? "知识库"}）`;
}
function mentionTokens(item: MentionReference) {
  return item.kind !== "document" ? [mentionToken(item)]
    : [...new Set([mentionToken(item), `@${item.filename}`])];
}
function mentionRanges(text: string, mentions: PositionedMention[]) {
  if (mentions.length && mentions.every(item => item.start !== undefined && item.end !== undefined)) {
    const parts: { text: string; mention?: MentionReference }[] = [];
    let cursor = 0;
    for (const mention of [...mentions].sort((a, b) => a.start! - b.start!)) {
      if (mention.start! > cursor) parts.push({ text: text.slice(cursor, mention.start) });
      parts.push({ text: text.slice(mention.start, mention.end), mention });
      cursor = mention.end!;
    }
    parts.push({ text: text.slice(cursor) });
    return parts;
  }
  const remaining = [...mentions];
  const parts: { text: string; mention?: MentionReference }[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    let found: { index: number; mention: MentionReference; marker: string } | undefined;
    for (const mention of remaining) {
      for (const marker of mentionTokens(mention)) {
        const index = text.indexOf(marker, cursor);
        if (index >= 0 && (!found || index < found.index
            || (index === found.index && marker.length > found.marker.length))) {
          found = { index, mention, marker };
        }
      }
    }
    if (!found) break;
    if (found.index > cursor) parts.push({ text: text.slice(cursor, found.index) });
    parts.push({ text: found.marker, mention: found.mention });
    cursor = found.index + found.marker.length;
    remaining.splice(remaining.indexOf(found.mention), 1);
  }
  if (cursor < text.length || !parts.length) parts.push({ text: text.slice(cursor) });
  return parts;
}
function questionText(text: string, mentions: PositionedMention[]) {
  if (!text) return null;
  return <p className="chat-question">{mentionRanges(text, mentions).map((part, index) => part.mention
    ? <span key={index} className="chat-document-mention"
      title={part.mention.kind === "knowledge_base" ? part.mention.name
        : part.mention.kind === "resource" ? `资源文件 · ${part.mention.path}`
        : `${part.mention.filename} · ${part.mention.knowledge_base_name ?? "知识库"}`}>{part.text}</span>
    : <Fragment key={index}>{part.text}</Fragment>)}</p>;
}
function pruneMentions(previous: string, text: string, caret: number, mentions: DraftMention[]) {
  if (previous === text) return mentions;
  let start = 0;
  while (start < Math.min(previous.length, text.length, caret) && previous[start] === text[start]) start++;
  let suffix = 0;
  while (suffix < Math.min(previous.length - start, text.length - start)
    && previous[previous.length - suffix - 1] === text[text.length - suffix - 1]) suffix++;
  const oldEnd = previous.length - suffix;
  const shift = text.length - previous.length;
  return mentions.flatMap(mention => {
    if (mention.end <= start) return [mention];
    if (mention.start >= oldEnd) return [{ ...mention, start: mention.start + shift, end: mention.end + shift }];
    return [];
  }).filter(mention => mentionTokens(mention).some(token =>
    text.slice(mention.start, mention.end) === token));
}
function AnswerMarkdown({
  message,
  onCitation,
  text,
}: {
  message: Message;
  onCitation: (item: Citation) => void;
  text?: string;
}) {
  const footnotePrefix = `footnote-${useId()}-`;
  const files = useMessageFiles();
  return (
    <div className="answer-text">
      <ReactMarkdown
        skipHtml
        remarkRehypeOptions={{ clobberPrefix: footnotePrefix, footnoteLabel: "注释", footnoteBackLabel: "返回正文" }}
        remarkPlugins={[remarkGfm, citationMarkers([...message.citations, ...(message.web_sources ?? [])])]}
        components={{
          table: ({ children }) => <div className="answer-table-scroll" role="region" aria-label="回答表格" tabIndex={0}><table>{children}</table></div>,
          img: ({ alt }) => <span>{alt}</span>,
          a: ({ href, children, node: _node, ...props }) => {
            const fileId = workspaceFileId(href, typeof window !== "undefined" ? window.location.origin : undefined);
            if (fileId && files) return <a {...props} href={href} aria-busy={files.busyId === fileId}
              data-file-preview-trigger={`${footnotePrefix}file-${_node?.position?.start.offset ?? fileId}`}
              onClick={event => { if (plainLinkClick(event)) { event.preventDefault(); void files.open(fileId, event.currentTarget); } }}>{children}</a>;
            const web = message.web_sources?.find(item => href === `#source-${item.source_id}`);
            if (web) return <a className="inline-citation" href={web.url} target="_blank" rel="noopener noreferrer" title={`查看网页：${web.title}`}>{children}</a>;
            const citation = message.citations.find(
              (item) => href === `#source-${item.chunk_id}`,
            );
            if (!citation && href?.startsWith("#")) return <a {...props} href={href}>{children}</a>;
            return citation ? (
              <button
                className="inline-citation"
                title={`查看来源：${citation.filename}`}
                aria-label={`查看来源：${citation.filename}`}
                onClick={() => onCitation(citation)}
              >
                {children}
              </button>
            ) : (
              <a href={href} target="_blank" rel="noreferrer">
                {children}
              </a>
            );
          },
        }}
      >
        {text ?? message.content}
      </ReactMarkdown>
    </div>
  );
}

export function ChatWorkspace({
  libraries,
  conversationId,
  libraryId,
  libraryLoading,
  libraryError,
}: {
  libraries: Library[];
  conversationId: string | null;
  libraryId: string | null;
  libraryLoading: boolean;
  libraryError: boolean;
}) {
  const router = useRouter();
  const { session } = useAuth();
  const inspector = useWorkspaceInspector();
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [conversation, setConversation] = useState<Conversation | null>(null);
  const [draftExtensions, setDraftExtensions] = useState<ExtensionSelection | null>(null);
  const [question, setQuestion] = useState("");
  const [documentMentions, setDocumentMentions] = useState<DraftMention[]>([]);
  const [caret, setCaret] = useState(0);
  const [extensionBusy, setExtensionBusy] = useState(false);
  const [slashState, setSlashState] = useState<{ open: boolean; option?: string }>({ open: false });
  const [mentionState, setMentionState] = useState<{ open: boolean; option?: string }>({ open: false });
  const composerInput = useRef<HTMLTextAreaElement>(null);
  const slashMenu = useRef<SlashMenuHandle>(null);
  const mentionMenu = useRef<MentionMenuHandle>(null);
  const updateSlashState = useCallback((open: boolean, option?: string) => setSlashState(current =>
    current.open === open && current.option === option ? current : { open, option }), []);
  const updateMentionState = useCallback((open: boolean, option?: string) => setMentionState(current =>
    current.open === open && current.option === option ? current : { open, option }), []);
  const attachments = useChatAttachments();
  const [dragging, setDragging] = useState(false);
  const [modelOptions, setModelOptions] = useState<ModelOptions | null>(null);
  const [modelId, setModelId] = useState("");
  const [thinkingId, setThinkingId] = useState("");
  const [thinkingVersion, setThinkingVersion] = useState(0);
  const [thinkingStale, setThinkingStale] = useState(false);
  const [modelError, setModelError] = useState("");
  const [modelLoading, setModelLoading] = useState(true);
  const [modelAttempt, setModelAttempt] = useState(0);
  const [webEnabled, setWebEnabled] = useState(true);
  const [webAvailable, setWebAvailable] = useState(false);
  const [webFailed, setWebFailed] = useState(false);
  const [webAttempt, setWebAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setWebFailed(false);
    request<{ available: boolean }>("/search/availability", { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) setWebAvailable(value.available); })
      .catch(() => { if (!controller.signal.aborted) { setWebAvailable(false); setWebFailed(true); } });
    return () => controller.abort();
  }, [webAttempt, session.user.id]);
  useEffect(() => { setWebEnabled(true); }, [session.user.id]);
  const [historyCursor, setHistoryCursor] = useState<string | null>(null);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyError, setHistoryError] = useState("");
  const [loading, setLoading] = useState(false);
  const [conversationError, setConversationError] = useState("");
  const [reloadAttempt, setReloadAttempt] = useState(0);
  const [asking, setAsking] = useState(false);
  const [phase, setPhase] = useState("");
  const [browserReconnecting, setBrowserReconnecting] = useState(false);
  const [drainAttempt, setDrainAttempt] = useState(0);
  const [clock, setClock] = useState(Date.now);
  const [contextInfo, setContextInfo] = useState<ConversationContextState>(emptyContext);
  const [contextLoading, setContextLoading] = useState(false);
  const [contextError, setContextError] = useState("");
  const [contextAttempt, setContextAttempt] = useState(0);
  const [compactRequest, setCompactRequest] = useState(0);
  const [latest, setLatest] = useState(false);
  const setSidebar = useUiStore((state) => state.setSidebarOpen);
  const [notice, setNotice] = useState<{
    text: string;
    error?: boolean;
  } | null>(null);
  const [preview, setPreview] = useState<{ citation: Citation; messageId: string } | null>(null);
  const [cloudPreviewId, setCloudPreviewId] = useState<string | null>(null);
  const cloudPreviewTrigger = useRef<HTMLElement | null>(null);
  const [selectedCitationKey, setSelectedCitationKey] = useState<string | null>(null);
  const [citationState, setCitationState] = useState<{ state: string; url?: string } | null>(null);
  const [citationAttempt, setCitationAttempt] = useState(0);
  const [inspectorTab, setInspectorTab] = useState<"preview" | "citations" | "traces">("citations");
  const citedConversationId = conversationId;
  useEffect(() => {
    setCitationState(null);
    if (!preview || !citedConversationId) return;
    const controller = new AbortController();
    void request<{ state: string; url?: string }>(
      `/conversations/${citedConversationId}/messages/${preview.messageId}/citations/${preview.citation.chunk_id}`,
      { signal: controller.signal },
    ).then((result) => {
      if (!controller.signal.aborted) setCitationState(result);
    }).catch(() => {
      if (!controller.signal.aborted) setCitationState({ state: "unknown" });
    });
    return () => controller.abort();
  }, [preview, citedConversationId, citationAttempt]);
  const [trace, setTrace] = useState<Trace | null>(null);
  const citationRows = useMemo(() => (conversation?.messages ?? []).flatMap(message =>
    message.role === "assistant" ? message.citations.map(citation => ({ message, citation })) : []),
  [conversation?.messages]);
  const webSourceRows = useMemo(() => (conversation?.messages ?? []).flatMap(message =>
    message.role === "assistant" ? (message.web_sources ?? []).map(source => ({ message, source })) : []),
  [conversation?.messages]);
  const traceRows = useMemo(() => (conversation?.messages ?? []).flatMap(message =>
    message.role === "assistant" ? message.traces.map(item => ({ message, item })) : []),
  [conversation?.messages]);
  const [traceSummaries, setTraceSummaries] = useState<Record<string, {
    query: string;
    retrieval_mode: string;
    result_count: number;
  }>>({});
  useEffect(() => {
    if (!inspector.open) return;
    const missing = traceRows
      .map(row => row.item.id)
      .filter(id => !(id in traceSummaries));
    if (!missing.length) return;
    const controller = new AbortController();
    for (const id of new Set(missing)) {
      void request<{
        id: string;
        query: string;
        retrieval_mode: string;
        result_count: number;
      }>(`/traces/${id}`, { signal: controller.signal })
        .then(data => {
          if (controller.signal.aborted) return;
          setTraceSummaries(current => current[id] ? current : {
            ...current,
            [id]: {
              query: data.query,
              retrieval_mode: data.retrieval_mode,
              result_count: data.result_count,
            },
          });
        })
        .catch(() => {});
    }
    return () => controller.abort();
  }, [inspector.open, traceRows, traceSummaries]);
  const cloudPreviewRows = useMemo(() => {
    const rows = (conversation?.messages ?? []).flatMap(message => message.role === "assistant"
      ? (message.tool_events ?? []).flatMap(item => item.preview ? [{ message, preview: item.preview }] : []) : []);
    return [...new Map(rows.map(row => [row.preview.id, row])).values()];
  }, [conversation?.messages]);
  const hasCloudPreview = cloudPreviewRows.length > 0 || !!cloudPreviewId;
  useEffect(() => {
    if (!hasCloudPreview && inspectorTab === "preview") {
      setInspectorTab("citations");
      inspector.setMode("text");
    }
  }, [hasCloudPreview, inspectorTab, inspector.setMode]);
  const activeCitationIndex = useMemo(() => preview
    ? citationRows.findIndex(row => row.message.id === preview.messageId && row.citation.chunk_id === preview.citation.chunk_id)
    : -1, [citationRows, preview]);
  const activeTraceIndex = useMemo(() => trace
    ? traceRows.findIndex(row => row.item.id === trace.id)
    : -1, [traceRows, trace]);
  const [editing, setEditing] = useState(false);
  const [renameTarget, setRenameTarget] = useState<HistoryItem | null>(null);
  const [title, setTitle] = useState("");
  const [deleting, setDeleting] = useState<Conversation | null>(null);
  const [modalBusy, setModalBusy] = useState(false);
  const [modalError, setModalError] = useState("");
  const generation = useRef<Generation | null>(null);
  const epoch = useRef(0);
  const viewRef = useRef<Conversation | null>(null);
  const sending = useRef(false);
  const stopping = useRef(false);
  const scrollArea = useRef<HTMLDivElement>(null);
  const pendingScroll = useRef<{ id: string; top: number } | null>(null);
  const follow = useRef(true);
  const restoredModelFor = useRef<string | null>(null);
  const cache = useRef(new Map<string, Conversation>());
  const draftPrefix = `rag-chat-draft:${session.user.id}:`;
  const draftRouteKey = draftPrefix + (conversationId ?? (libraryId ? `new-library:${libraryId}` : "new"));
  const draftLibrary = libraryId ? libraries.find(item => item.id === libraryId && item.status !== "archived") : undefined;
  const libraryEntryBlocked = !!libraryId && (libraryLoading || libraryError || !draftLibrary);
  const [heldScope, setHeldScope] = useState("");
  const [held, setHeld] = useState<HeldInput[]>([]);
  const inputScope = conversation ? `${draftPrefix}${conversation.id}:pending` : `${draftRouteKey}:pending`;
  const heldInputs = heldScope === inputScope ? held : [];
  useEffect(() => {
    let items: HeldInput[] = [];
    try { items = JSON.parse(sessionStorage.getItem(inputScope) ?? "[]"); } catch { /* Recover the empty list. */ }
    setHeld(Array.isArray(items) ? items : []);
    setHeldScope(inputScope);
  }, [inputScope]);
  useEffect(() => {
    if (heldScope !== inputScope) return;
    try {
      if (held.length) sessionStorage.setItem(inputScope, JSON.stringify(held));
      else sessionStorage.removeItem(inputScope);
    } catch { /* Storage is optional. */ }
  }, [held, heldScope, inputScope]);
  const draftKey = useRef(draftRouteKey);
  const librarySeed = useRef<string | null>(null);
  const draftReady = useRef(false);
  const draftSending = useRef(false);
  const cacheScope = useRef(draftPrefix);
  const historyScope = useRef(draftPrefix);
  historyScope.current = draftPrefix;
  const historyEpoch = useRef(0);
  const liveDraft = useRef({ text: question, mentions: documentMentions, attachments: attachments.ready, scroll: 0, follow: true });
  liveDraft.current = { text: question, mentions: documentMentions,
    attachments: attachments.ready.filter(item => !!item.resource_id), scroll: scrollArea.current?.scrollTop ?? 0, follow: follow.current };
  function restoreHeld(entries: HeldInput[], prepend = false) {
    const draft = liveDraft.current;
    const ordered = prepend ? [...entries, draft] : [draft, ...entries];
    let text = "";
    const mentions: DraftMention[] = [];
    for (const input of ordered) {
      if (!input.text) continue;
      if (text) text += "\n\n";
      const offset = text.length;
      text += input.text;
      mentions.push(...(input.mentions ?? []).map(item => ({ ...item, start: item.start + offset, end: item.end + offset })));
    }
    liveDraft.current = { ...draft, text, mentions };
    setQuestion(text);
    setDocumentMentions(mentions);
    attachments.merge(entries.flatMap(item => item.attachments ?? []));
  }
  function updateHeldFromEvent(name: string, data: unknown) {
    if (name === "steered") setHeld(items => items.filter(item => item.id !== (data as { id: string }).id));
    if (name === "steering_rejected") {
      const rejection = data as { id: string; error: string };
      setHeld(items => items.map(item => item.id === rejection.id ? { ...item, error: rejection.error } : item));
      report(new Error(rejection.error));
    }
  }
  const searchParams = useSearchParams();
  const targetMessage = searchParams.get("message");
  const [highlightedMessage, setHighlightedMessage] = useState<string | null>(null);
  function saveDraft() {
    if (!draftReady.current || librarySeed.current === draftKey.current) return;
    liveDraft.current = { ...liveDraft.current, scroll: scrollArea.current?.scrollTop ?? liveDraft.current.scroll,
      follow: follow.current };
    if (!draftSending.current) try { sessionStorage.setItem(draftKey.current, JSON.stringify(liveDraft.current)); } catch { /* Full storage must not block chatting. */ }
    if (viewRef.current) cache.current.set(viewRef.current.id, viewRef.current);
    if (cache.current.size > 20) cache.current.delete(cache.current.keys().next().value!);
  }
  const persistDraft = useRef(saveDraft);
  persistDraft.current = saveDraft;
  useEffect(() => {
    if (draftKey.current === draftRouteKey) saveDraft();
  }, [question, documentMentions, attachments.ready.map(item => item.id).join(",")]);
  useEffect(() => {
    const save = () => persistDraft.current();
    window.addEventListener("pagehide", save);
    const clear = () => {
      draftReady.current = false;
      cache.current.clear();
      for (let index = sessionStorage.length - 1; index >= 0; index--) {
        const key = sessionStorage.key(index); if (key?.startsWith("rag-chat-draft:")) sessionStorage.removeItem(key);
      }
    };
    window.addEventListener("rag-session-expired", clear);
    window.addEventListener("rag-session-ended", clear);
    return () => { save(); window.removeEventListener("pagehide", save); window.removeEventListener("rag-session-expired", clear); window.removeEventListener("rag-session-ended", clear); };
  }, []);
  viewRef.current = conversation;
  const selectedModel = modelOptions?.providers.find(item => item.id === modelId);
  const thinking = selectedModel?.thinking;
  const activeComposerMenu = mentionState.open ? mentionState : slashState;
  useEffect(() => {
    const input = composerInput.current;
    const overlay = input?.parentElement?.querySelector<HTMLElement>(".composer-mention-overlay");
    if (!input || !overlay) return;
    const sync = () => {
      overlay.style.width = `${input.clientWidth}px`;
      overlay.style.height = `${input.clientHeight}px`;
      overlay.scrollTop = input.scrollTop;
    };
    const observer = new ResizeObserver(sync);
    observer.observe(input);
    sync();
    return () => observer.disconnect();
  }, [documentMentions.length]);
  useEffect(() => {
    const controller = new AbortController();
    setContextError("");
    if (!conversation?.id || !selectedModel) {
      setContextLoading(false);
      setContextInfo({ ...emptyContext, capacity: selectedModel?.context_capacity ?? null,
        outputReserve: selectedModel?.max_output_tokens ?? null });
      return;
    }
    setContextInfo(emptyContext);
    setContextLoading(true);
    const params = new URLSearchParams({ provider_id: modelId, thinking_config_version: String(thinkingVersion) });
    params.set("web_search", String(webEnabled && webAvailable));
    if (thinkingId) params.set("thinking_option_id", thinkingId);
    request<ContextResponse>(`/conversations/${conversation.id}/context?${params}`,
      { signal: controller.signal }).then(value => {
        if (!controller.signal.aborted) setContextInfo(current => acceptContextState(current, contextState(value)));
      }).catch(error => {
        if (!controller.signal.aborted) setContextError(
          error instanceof Error ? error.message : "上下文状态加载失败");
      }).finally(() => { if (!controller.signal.aborted) setContextLoading(false); });
    return () => controller.abort();
  }, [conversation?.id, modelId, selectedModel, thinkingId, thinkingVersion, contextAttempt, webEnabled, webAvailable]);

  const report = useCallback((error: unknown) => {
    setNotice({
      text: error instanceof Error ? error.message : "请求失败，请重试",
      error: true,
    });
  }, []);
  const refreshList = useCallback(async (cursor?: string | null) => {
    const currentEpoch = ++historyEpoch.current;
    const scope = `rag-chat-draft:${session.user.id}:`;
    setHistoryError("");
    setHistoryLoading(true);
    try {
      const page = await request<{ items: Conversation[]; next_cursor: string | null }>(`/conversations${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
      if (historyEpoch.current !== currentEpoch || historyScope.current !== scope) return;
      setConversations(current => cursor ? [...current, ...page.items.filter(item => !current.some(row => row.id === item.id))] : page.items);
      setHistoryCursor(page.next_cursor);
    } catch (error) {
      if (historyEpoch.current === currentEpoch && historyScope.current === scope)
        setHistoryError(error instanceof Error ? error.message : "对话加载失败");
    } finally {
      if (historyEpoch.current === currentEpoch && historyScope.current === scope) setHistoryLoading(false);
    }
  }, [session.user.id]);
  useEffect(() => {
    if (!conversation) return;
    setConversations(items => items.map(item => item.id === conversation.id ? { ...item,
      title: conversation.title, title_source: conversation.title_source, revision: conversation.revision,
      pinned_at: conversation.pinned_at, active_request_id: conversation.active_request_id,
      updated_at: conversation.updated_at } : item));
  }, [conversation?.id, conversation?.title, conversation?.revision, conversation?.active_request_id]);
  const backgroundRequests = conversations.filter(item => item.active_request_id && item.id !== conversation?.id)
    .map(item => item.id).sort().join(",");
  useEffect(() => {
    if (!backgroundRequests) return;
    const controller = new AbortController();
    const timer = setInterval(() => {
      for (const id of backgroundRequests.split(",")) {
        void request<Conversation>(`/conversations/${id}`, { signal: controller.signal }).then(item => {
          if (controller.signal.aborted) return;
          cache.current.set(item.id, item);
          setConversations(items => items.map(row => row.id === id ? { ...row, ...item } : row));
        }).catch(error => {
          if (!controller.signal.aborted && error instanceof ApiError && [403, 404].includes(error.status)) {
            cache.current.delete(id); setConversations(items => items.filter(row => row.id !== id));
          }
        });
      }
    }, 3000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [backgroundRequests, session.user.id]);
  const stopGeneration = useCallback(async () => {
    const active = generation.current;
    if (!active) return;
    await request(`/conversations/${active.conversationId}/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ request_id: active.requestId }),
    });
  }, []);
  useEffect(() => {
    void refreshList();
    return () => {
      epoch.current++;
      generation.current?.controller.abort();
    };
  }, [refreshList, stopGeneration]);
  useEffect(() => {
    const controller = new AbortController();
    setModelLoading(true);
    setModelError("");
    request<ModelOptions>("/models/available", { signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) {
        setModelOptions(data);
        setModelId(current => data.providers.some(item => item.id === current && item.available) ? current
          : data.providers.find(item => item.id === data.default_provider_id && item.available)?.id
            ?? data.providers.find(item => item.available)?.id ?? "");
      }
    }).catch(error => {
      if (!controller.signal.aborted) setModelError(error instanceof Error ? error.message : "模型加载失败");
    }).finally(() => { if (!controller.signal.aborted) setModelLoading(false); });
    return () => controller.abort();
  }, [modelAttempt]);
  useEffect(() => {
    setThinkingId(thinking?.default_option_id ?? "");
    setThinkingVersion(thinking?.version ?? 0);
  }, [modelId, thinking?.version, thinking?.default_option_id]);
  useLayoutEffect(() => {
    // Swap the body before paint; a route change must never display another chat.
    if (conversationId && viewRef.current?.id === conversationId && cacheScope.current === draftPrefix) return;
    const controller = new AbortController();
    const currentEpoch = ++epoch.current;
    saveDraft();
    if (cacheScope.current !== draftPrefix) { cache.current.clear(); setConversations([]); cacheScope.current = draftPrefix; }
    draftReady.current = false;
    draftSending.current = false;
    generation.current?.controller.abort();
    generation.current = null;
    sending.current = false;
    setAsking(false);
    setPhase("");
    setBrowserReconnecting(false);
    draftKey.current = draftRouteKey;
    let draft: typeof liveDraft.current | null = null;
    try { draft = JSON.parse(sessionStorage.getItem(draftKey.current) ?? "null"); } catch { /* Ignore malformed local drafts. */ }
    // 有草稿就恢复原样，不把已删除的提及再次插入。
    librarySeed.current = libraryId && !draft ? draftRouteKey : null;
    const text = typeof draft?.text === "string" ? draft.text : "";
    const mentions = Array.isArray(draft?.mentions) ? draft.mentions : [];
    liveDraft.current = { text, mentions,
      attachments: Array.isArray(draft?.attachments) ? draft.attachments : [],
      scroll: draft?.scroll ?? 0, follow: draft?.follow ?? true };
    setQuestion(text);
    setDocumentMentions(mentions);
    setCaret(text.length);
    attachments.restore(Array.isArray(draft?.attachments) ? draft.attachments : []);
    draftReady.current = true;
    setPreview(null);
    setTrace(null);
    setCloudPreviewId(null);
    setSelectedCitationKey(null);
    const cached = conversationId ? cache.current.get(conversationId) : null;
    setConversation(cached ?? null);
    setConversationError("");
    follow.current = !targetMessage && (draft?.follow ?? !draft);
    const restoreScroll = draft?.scroll ?? 0;
    pendingScroll.current = conversationId && !targetMessage ? { id: conversationId, top: restoreScroll } : null;
    setLoading(!!conversationId && !cached);
    setEditing(false); setRenameTarget(null);
    if (conversationId) void request<Conversation>(`/conversations/${encodeURIComponent(conversationId)}`, { signal: controller.signal })
      .then(item => {
        if (!controller.signal.aborted && epoch.current === currentEpoch) {
          cache.current.set(item.id, item); setConversation(item);
        }
      })
      .catch(error => {
        if (!controller.signal.aborted && epoch.current === currentEpoch) {
          cache.current.delete(conversationId!); setConversation(null);
          setConversationError(error instanceof Error ? error.message : "对话加载失败");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted && epoch.current === currentEpoch) setLoading(false);
      });
    return () => controller.abort();
  }, [conversationId, reloadAttempt, draftPrefix, draftRouteKey, libraryId]);
  useLayoutEffect(() => {
    if (!draftLibrary || libraryEntryBlocked || librarySeed.current !== draftRouteKey) return;
    const mention = { kind: "knowledge_base" as const, id: draftLibrary.id, name: draftLibrary.name };
    const token = mentionToken(mention);
    const text = `${token} `;
    const mentions = [{ ...mention, start: 0, end: token.length }];
    librarySeed.current = null;
    liveDraft.current = { ...liveDraft.current, text, mentions };
    setQuestion(text);
    setDocumentMentions(mentions);
    setCaret(text.length);
  }, [draftLibrary, draftRouteKey, libraryEntryBlocked]);
  useLayoutEffect(() => {
    const position = pendingScroll.current;
    const area = scrollArea.current;
    if (!position || position.id !== conversation?.id || !area) return;
    area.scrollTo({ top: position.top || (follow.current ? area.scrollHeight : 0), behavior: "instant" });
    pendingScroll.current = null;
  }, [conversation?.id, loading]);
  useEffect(() => {
    if (loading || !targetMessage || conversation?.id !== conversationId) return;
    follow.current = false;
    const frame = requestAnimationFrame(() => {
      const target = document.getElementById(`chat-message-${targetMessage}`);
      if (target) { target.scrollIntoView({ block: "center", behavior: "instant" }); setHighlightedMessage(targetMessage); }
    });
    const timer = setTimeout(() => setHighlightedMessage(null), 4500);
    return () => { cancelAnimationFrame(frame); clearTimeout(timer); };
  }, [targetMessage, conversation?.id, conversationId, loading]);
  useEffect(() => {
    if (!modelOptions || loading || (conversationId && conversation?.id !== conversationId)) return;
    const target = conversationId ?? "new";
    if (restoredModelFor.current === target) return;
    restoredModelFor.current = target;
    const previous = conversation?.messages.findLast(item => item.role === "assistant" && item.site_provider_id)?.site_provider_id;
    const available = modelOptions.providers.filter(item => item.available);
    setModelId(current => {
      const restored = available.find(item => item.id === previous);
      const fallback = available.find(item => item.id === modelOptions.default_provider_id)
        ?? available.find(item => item.id === current) ?? available[0];
      return restored?.id ?? (previous ? fallback?.id : available.find(item => item.id === current)?.id ?? fallback?.id) ?? "";
    });
    if (previous && !available.some(item => item.id === previous)) {
      setNotice({ text: available.length ? "之前的模型暂不可用，已选择其他可用模型" : "之前的模型暂不可用，请稍后重试" });
    }
  }, [conversationId, conversation, loading, modelOptions]);
  useEffect(() => {
    const area = scrollArea.current;
    if (area && follow.current) area.scrollTop = area.scrollHeight;
  }, [conversation?.messages, asking, phase]);
  useEffect(() => {
    if (!notice || notice.error) return;
    const timer = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [notice]);
  // A refreshed page can inspect and stop the already-running server request.
  useEffect(() => {
    if (!conversation?.active_request_id || asking) return;
    const id = conversation.id;
    const controller = new AbortController();
    let pending: ReturnType<typeof setTimeout> | undefined;
    const reload = () => {
      request<Conversation>(`/conversations/${id}`)
        .then((item) => {
          if (!controller.signal.aborted && viewRef.current?.id === id && !generation.current)
            setConversation(item);
        })
        .catch(error => {
          if (!controller.signal.aborted && viewRef.current?.id === id && error instanceof ApiError && [403, 404].includes(error.status)) {
            cache.current.delete(id); setConversation(null); setConversationError(error.message);
          }
        });
    };
    void streamRequest(`/conversations/${id}/requests/${conversation.active_request_id}/events`, undefined, controller.signal, (name, data) => {
      if (controller.signal.aborted) return;
      updateHeldFromEvent(name, data);
      if (name === "browser_connection") setBrowserReconnecting((data as { reconnecting: boolean }).reconnecting);
      if (name === "model_recovering") setPhase(recoveryStatus(data));
      if (name === "model_resuming" || name === "phase" || name === "agent_step") setPhase("处理中");
      if (name === "thinking_delta") setPhase("正在思考");
      if (name === "delta") setPhase("正在生成回答");
      if (name === "tool_started") setPhase(`正在执行${(data as { label?: string }).label ?? "工具"}`);
      if (name === "done") { setPhase(""); setBrowserReconnecting(false); }
      if (!pending) pending = setTimeout(() => { pending = undefined; reload(); }, 250);
    }).catch(() => { if (!controller.signal.aborted) reload(); });
    const timer = setInterval(reload, 1500);
    return () => { controller.abort(); clearInterval(timer); if (pending) clearTimeout(pending); };
  }, [conversation?.id, conversation?.active_request_id, asking]);
  useEffect(() => {
    if (!conversation || conversation.title_source !== "temporary" || conversation.active_request_id
        || !conversation.messages.some(item => item.role === "assistant" && item.status === "completed")
        || (conversation.title_task_status && !["queued", "running"].includes(conversation.title_task_status))) return;
    const controller = new AbortController();
    let count = 0;
    const timer = setInterval(() => {
      if (++count > 30) { clearInterval(timer); return; }
      void request<Conversation>(`/conversations/${conversation.id}`, { signal: controller.signal }).then(item => {
        if (!controller.signal.aborted && viewRef.current?.id === item.id) {
          setConversation(current => current && ({ ...current, title: item.title, revision: item.revision,
            title_source: item.title_source, title_task_status: item.title_task_status }));
          if (item.title_source !== "temporary") void refreshList();
        }
      }).catch(() => {});
    }, 2000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [conversation?.id, conversation?.title_source, conversation?.title_task_status, conversation?.active_request_id, asking, refreshList]);

  function newChat() {
    saveDraft();
    if (libraryId) {
      setDraftExtensions(null);
      setSidebar(false);
      router.push("/?chat=1", { scroll: false });
      return;
    }
    setDraftExtensions(null);
    ++epoch.current;
    generation.current?.controller.abort();
    generation.current = null;
    sending.current = false;
    attachments.reset();
    setConversation(null);
    setConversationError("");
    setLoading(false);
    setQuestion("");
    setDocumentMentions([]);
    draftKey.current = draftPrefix + "new";
    liveDraft.current = { text: "", mentions: [], attachments: [], scroll: 0, follow: true };
    try { sessionStorage.removeItem(draftKey.current); } catch { /* Optional persistence. */ }
    setAsking(false);
    setSidebar(false);
    setPreview(null);
    setTrace(null);
    follow.current = true;
    if (conversationId) router.push("/?chat=1", { scroll: false });
    requestAnimationFrame(() => composerInput.current?.focus());
  }
  async function reloadCurrent(id: string, currentEpoch: number) {
    try {
      const saved = await request<Conversation>(`/conversations/${id}`);
      if (epoch.current === currentEpoch) setConversation(current => ({ ...saved,
        messages: saved.messages.reduce((messages, message) => upsert(messages, message),
          current?.id === id ? current.messages.filter(item => saved.messages.some(row => row.id === item.id)) : []),
      }));
      return saved;
    } catch (error) {
      if (epoch.current === currentEpoch) report(error);
    }
  }
  async function stop(immediate?: HeldInput) {
    const id = generation.current?.conversationId ?? conversation?.id;
    const requestId = generation.current?.requestId ?? conversation?.active_request_id;
    if (!id || !requestId || stopping.current) return;
    const currentEpoch = epoch.current;
    stopping.current = true;
    try {
      if (generation.current) {
        const active = generation.current;
        await stopGeneration();
        active.controller.abort();
      } else {
        await request(`/conversations/${id}/stop`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ request_id: requestId }),
        });
      }
      const saved = await reloadCurrent(id, currentEpoch);
      if (epoch.current !== currentEpoch) return;
      const accepted = new Set(saved?.messages.flatMap(message => message.display_blocks ?? [])
        .filter(block => block.type === "user").map(block => block.id));
      const restore = heldInputs.filter(item => item.id !== immediate?.id && !accepted.has(item.id));
      setHeld(immediate && !accepted.has(immediate.id) ? [{ ...immediate, id: crypto.randomUUID(), turn: undefined, immediate: true }] : []);
      if (restore.length) restoreHeld(restore);
    } catch (error) {
      if (epoch.current === currentEpoch) {
        if (immediate && !heldInputs.some(item => item.id === immediate.id))
          restoreHeld([immediate], true);
        report(error);
      }
    } finally {
      stopping.current = false;
      setDrainAttempt(value => value + 1);
    }
  }

  async function holdInput(mode: "steer" | "queue" | "interrupt") {
    const id = conversation?.id;
    const turn = conversation?.active_request_id;
    const text = question.trim();
    if (!canFollowUp || !id || !turn || stopping.current) return;
    const leading = question.length - question.trimStart().length;
    const mentions = documentMentions.map(item => ({ ...item, start: item.start - leading, end: item.end - leading }));
    const entry: HeldInput = { id: crypto.randomUUID(), text, turn: mode === "steer" ? turn : undefined,
      attachments: attachments.ready, mentions };
    setQuestion("");
    setDocumentMentions([]);
    liveDraft.current = { ...liveDraft.current, text: "", mentions: [], attachments: [] };
    attachments.reset(false);
    if (mode === "interrupt") {
      await stop(entry);
      return;
    }
    setHeld(items => [...items, entry]);
    if (mode === "queue") return;
    const submit = () => request<{ id: string; status: string; error?: string }>(`/conversations/${id}/requests/${turn}/steer`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message_id: entry.id, text, attachment_ids: entry.attachments?.map(item => item.id),
        document_ids: mentions.filter(item => item.kind === "document").map(item => item.id),
        knowledge_base_ids: mentions.filter(item => item.kind === "knowledge_base").map(item => item.id),
        resource_ids: mentions.filter(item => item.kind === "resource").map(item => item.id) }),
    });
    try {
      const result = await submit().catch(error => { if (error instanceof ApiError) throw error; return submit(); });
      if (viewRef.current?.id === id && result.status === "accepted")
        setHeld(items => items.filter(item => item.id !== entry.id));
      if (viewRef.current?.id === id && result.status === "rejected" && result.error)
        updateHeldFromEvent("steering_rejected", { id: entry.id, error: result.error });
    } catch (error) {
      if (viewRef.current?.id === id && error instanceof ApiError && error.status < 500) {
        setHeld(items => items.filter(item => item.id !== entry.id));
        restoreHeld([entry], true);
        report(error);
      }
    }
  }

  async function editHeld(entry: HeldInput) {
    const id = conversation?.id;
    if (!id) return;
    if (entry.turn) {
      try {
        const result = await request<{ status: string }>(`/conversations/${id}/requests/${entry.turn}/steer/${entry.id}`, { method: "DELETE" });
        if (viewRef.current?.id !== id) return;
        setHeld(items => items.filter(item => item.id !== entry.id));
        if (result.status === "accepted") return;
      } catch (error) { report(error); return; }
    } else setHeld(items => items.filter(item => item.id !== entry.id));
    restoreHeld([entry], true);
    composerInput.current?.focus();
  }
  async function changeExtensions(value: ExtensionSelection) {
    if (!conversation) { setDraftExtensions(value); return; }
    const id = conversation.id;
    setExtensionBusy(true);
    try {
      const updated = await request<Conversation>(`/conversations/${id}/extensions`, {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value),
      });
      setConversation(current => current?.id === id ? { ...current, skill_ids: updated.skill_ids, mcp_server_ids: updated.mcp_server_ids, question_workbench: updated.question_workbench } : current);
    } finally { setExtensionBusy(false); }
  }

  async function send(queued?: HeldInput) {
    const input = queued?.text ?? question;
    const turnAttachments = queued ? queued.attachments ?? [] : attachments.ready;
    const sourceDraftKey = draftKey.current;
    if (
      sending.current || stopping.current || extensionBusy || !!conversationError ||
      modelLoading || !!modelError || thinkingStale || !modelOptions?.providers.some(item => item.id === modelId && item.available) ||
      loading || libraryEntryBlocked ||
      (!queued && !hasQuestion && !turnAttachments.length) ||
      (queued && !input.trim() && !turnAttachments.length) || (!queued && attachments.blocked) ||
      (!queued && tooManyMentions) ||
      (turnAttachments.some(item => item.kind === "image") && !selectedModel?.supports_images) ||
      conversation?.active_request_id
    )
      return;
    sending.current = true;
    setAsking(true);
    setPhase("处理中");
    setBrowserReconnecting(false);
    const currentEpoch = epoch.current;
    const query = input.trim();
    const leading = input.length - input.trimStart().length;
    const turnDraftMentions = (queued ? queued.mentions ?? [] : documentMentions).map(item => ({ ...item,
      start: item.start - leading, end: item.end - leading }));
    const turnMentions = [...turnDraftMentions].sort((a, b) => a.start - b.start)
      .map(({ start: _start, end: _end, ...item }) => item);
    const turnDocumentMentions = turnMentions.filter((item): item is Extract<MentionReference, { kind: "document" }> => item.kind === "document");
    const turnKnowledgeBaseMentions = turnMentions.filter((item): item is Extract<MentionReference, { kind: "knowledge_base" }> => item.kind === "knowledge_base");
    const turnResourceMentions = turnMentions.filter((item): item is Extract<MentionReference, { kind: "resource" }> => item.kind === "resource");
    const controller = new AbortController();
    let current = conversation;
    let active: Generation | null = null;
    let received = false;
    try {
      if (!current) {
        current = await request<Conversation>("/conversations", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...(draftExtensions ?? {}) }),
          signal: controller.signal,
        });
        if (epoch.current !== currentEpoch) return;
        setConversation(current);
        viewRef.current = current;
        try { sessionStorage.setItem(draftPrefix + current.id, JSON.stringify(liveDraft.current)); } catch { /* Optional persistence. */ }
        try { sessionStorage.removeItem(sourceDraftKey); } catch { /* Optional persistence. */ }
        draftKey.current = draftPrefix + current.id;
        router.replace(`/?conversation=${encodeURIComponent(current.id)}`, {
          scroll: false,
        });
      }
      active = {
        controller,
        conversationId: current.id,
        requestId: queued?.id ?? crypto.randomUUID(),
        epoch: currentEpoch,
      };
      generation.current = active;
      draftSending.current = !queued;
      if (!queued) setQuestion("");
      follow.current = true;
      const pendingUser: Message = {
        id: `pending-${active.requestId}`,
        sequence: (current.messages.at(-1)?.sequence ?? -1) + 1,
        role: "user",
        content: query,
        attachments: turnAttachments,
        document_mentions: turnDocumentMentions,
        knowledge_base_mentions: turnKnowledgeBaseMentions,
        resource_mentions: turnResourceMentions,
        status: "completed",
        citations: [],
        traces: [],
        refused: false,
      };
      setConversation({
        ...current,
        messages: [...current.messages, pendingUser],
      });
      await streamRequest(
        `/conversations/${current.id}/messages`,
        {
          request_id: active.requestId,
          provider_id: modelId,
          web_search: webEnabled && webAvailable,
          thinking_config_version: thinkingVersion,
          document_ids: turnDocumentMentions.map(item => item.id),
          knowledge_base_ids: turnKnowledgeBaseMentions.map(item => item.id),
          resource_ids: turnResourceMentions.map(item => item.id),
          ...(thinkingId ? { thinking_option_id: thinkingId } : {}),
          ...(query ? { query } : {}), attachment_ids: turnAttachments.map(item => item.id),
        },
        controller.signal,
        (name, data) => {
          if (name === "submitted") {
            setConversation(item => item?.id === current!.id ? { ...item, active_request_id: active!.requestId } : item);
            received = true;
            if (!queued) try { sessionStorage.removeItem(draftPrefix + current!.id); } catch { /* Optional persistence. */ }
          }
          if (epoch.current !== currentEpoch || controller.signal.aborted)
            return;
          if (name === "submitted") {
            if (queued) setHeld(items => items.filter(item => item.id !== queued.id));
            else {
              draftSending.current = false;
              setDocumentMentions([]);
              attachments.reset(false);
            }
          }
          if (name === "browser_connection") setBrowserReconnecting((data as { reconnecting: boolean }).reconnecting);
          if (name === "model_recovering") setPhase(recoveryStatus(data));
          if (name === "model_resuming") setPhase("处理中");
          updateHeldFromEvent(name, data);
          if (name === "phase")
            setPhase(
              (data as { phase: string }).phase === "planning"
                ? "处理中"
                : (data as { phase: string }).phase === "retrieving"
                  ? "正在检索资料…"
                  : "正在生成回答…",
            );
          if (name === "agent_step")
            setPhase(
              (data as { status?: string }).status === "decided"
                ? "Agent 正在整理检索结果…"
                : "处理中",
            );
          if (name === "tool_started")
            setPhase(`正在执行${(data as { label?: string }).label ?? "工具"}…`);
          if (name === "tool_result") setPhase("正在分析工具结果…");
          if (name === "thinking_delta") setPhase("正在思考…");
          if (name === "thinking_status" || name === "delta") setPhase("正在生成回答…");
          if (name === "context") setContextInfo(current => acceptContextState(current, contextState(data as ContextResponse)));
          if (name === "context_error") setContextInfo(value => ({ ...value, status: "failed", error: (data as { message: string }).message }));
          if (name === "compaction") {
            const status = (data as ToolEvent).status;
            const update = data as { window_id?: string; context_revision?: number; summary?: string };
            setContextInfo(value => acceptContextState(value, { ...value,
              status: status === "running" ? "running" : status === "completed" ? "completed" : "failed",
              error: status === "failed" ? update.summary : undefined,
              windowId: update.window_id ?? value.windowId, contextRevision: update.context_revision ?? value.contextRevision }));
            setPhase(status === "running" ? "正在整理早期上下文…" : "正在继续回答…");
          }
          if (name === "message" || name === "done") {
            received = true;
          }
          setConversation((item) => {
            if (!item || item.id !== current!.id) return item;
            if (name === "message" || name === "done") {
              return {
                ...item,
                messages: upsert(item.messages, data as Message),
                active_request_id: name === "done" ? null : active!.requestId,
              };
            }
            const messages = item.messages.map((message): Message => {
              if (message.request_id !== active!.requestId) return message;
              if (name === "thinking_delta" || name === "thinking_status") {
                return { ...message, display_blocks: updateThinking(message.display_blocks ?? [],
                  data as { block_id: string; round: number; text?: string; status?: string }) };
              }
              if (name === "delta") {
                const delta = data as { text: string; block_id: string };
                const blocks = message.display_blocks ?? [];
                return {
                  ...message,
                  content: message.content + (blocks.some(block => block.id === delta.block_id) || !message.content ? "" : "\n\n") + delta.text,
                  display_blocks: appendText(blocks, delta.block_id, delta.text),
                };
              }
              if (name === "text_complete") {
                const update = data as { block_id: string; stage: "commentary" | "intermediate" | "final"; status: string };
                return { ...message, display_blocks: message.display_blocks?.map(block => block.id === update.block_id && block.type === "text"
                  ? { ...block, stage: update.stage, status: update.status } : block) };
              }
              if (name === "steered") {
                const entry = data as Extract<DisplayBlock, { type: "user" }>;
                const blocks = message.display_blocks ?? [];
                return blocks.some(block => block.id === entry.id) ? message
                  : { ...message, display_blocks: [...blocks, { ...entry, type: "user" }] };
              }
              if (["tool_call", "tool_started", "tool_result", "compaction"].includes(name)) {
                const update = data as ToolEvent;
                const tools = message.tool_events ?? [];
                const existing = tools.find(tool => tool.call_id === update.call_id);
                if (existing && !["waiting", "running"].includes(existing.status) &&
                    ["waiting", "running"].includes(update.status)) return message;
                const next = { ...existing, ...update, ...(name === "compaction" ? { kind: "compaction", name: "compact_context" } : {}) };
                return { ...message, tool_events: existing
                  ? tools.map(tool => tool.call_id === update.call_id ? next : tool) : [...tools, next],
                  display_blocks: appendActivity(message.display_blocks ?? [], update.call_id) };
              }
              if (name === "web_sources") return { ...message, web_sources: (data as { sources: WebSource[] }).sources };
              if (name === "sources")
                return {
                  ...message,
                  ...(data as { citations: Citation[]; traces: Trace[] }),
                };
              return message;
            });
            return { ...item, messages };
          });
        },
      );
    } catch (error) {
      if (!controller.signal.aborted && epoch.current === currentEpoch) {
        if (error instanceof ApiError && error.status === 409 && error.message.includes("思考配置")) {
          setThinkingStale(true);
          setModelAttempt(value => value + 1);
        }
        report(error);
        if (!received && !queued) { setQuestion(value => value || query); setDocumentMentions(turnDraftMentions); }
      }
    } finally {
      if (epoch.current === currentEpoch) {
        if (current) {
          const saved = await reloadCurrent(current.id, currentEpoch);
          const acceptedRequestId = active?.requestId;
          if (!received && acceptedRequestId && saved?.messages.some(message => message.request_id === acceptedRequestId)) {
            if (queued) setHeld(items => items.filter(item => item.id !== queued.id));
            else { attachments.reset(false); setQuestion(text => text === query ? "" : text); }
          } else if (queued && !received) {
            setHeld(items => items.filter(item => item.id !== queued.id));
            restoreHeld([queued], true);
          }
        }
        generation.current = null;
        draftSending.current = false;
        sending.current = false;
        setAsking(false);
        setPhase("");
        setBrowserReconnecting(false);
        setContextAttempt(value => value + 1);
        setDrainAttempt(value => value + 1);
      }
      void refreshList();
    }
  }
  async function compact() {
    if (!conversation || sending.current || conversation.active_request_id || !selectedModel?.available || thinkingStale) return;
    const currentEpoch = epoch.current;
    const active: Generation = { controller: new AbortController(), conversationId: conversation.id,
      requestId: crypto.randomUUID(), epoch: currentEpoch };
    generation.current = active;
    sending.current = true;
    setAsking(true);
    setPhase("正在整理早期上下文…");
    setContextInfo(value => ({ ...value, status: "running" }));
    try {
      await streamRequest(`/conversations/${conversation.id}/compact`, {
        request_id: active.requestId, provider_id: modelId, thinking_config_version: thinkingVersion,
        ...(thinkingId ? { thinking_option_id: thinkingId } : {}),
      }, active.controller.signal, (name, data) => {
        if (epoch.current !== currentEpoch || active.controller.signal.aborted) return;
        if (name === "compaction") {
          const status = (data as ToolEvent).status;
          const update = data as { window_id?: string; context_revision?: number; summary?: string };
          setContextInfo(value => acceptContextState(value, { ...value,
            status: status === "running" ? "running" : status === "completed" ? "completed" : "failed",
            error: status === "failed" ? update.summary : undefined,
            windowId: update.window_id ?? value.windowId, contextRevision: update.context_revision ?? value.contextRevision }));
        }
        if (name === "context") setContextInfo(current => acceptContextState(current, contextState(data as ContextResponse)));
        if (name === "done") {
          const result = data as { status: string; error?: string };
          if (result.status === "failed") throw new Error(result.error || "整理未完成，原始上下文已保留");
        }
      });
    } catch (error) {
      if (!active.controller.signal.aborted && epoch.current === currentEpoch) {
        setContextInfo(value => ({ ...value, status: "failed", error: error instanceof Error ? error.message : "整理失败" }));
        report(error);
      }
    } finally {
      if (epoch.current === currentEpoch) {
        generation.current = null; sending.current = false; setAsking(false); setPhase("");
        setContextAttempt(value => value + 1);
        await reloadCurrent(active.conversationId, currentEpoch);
      }
    }
  }
  async function rename(event?: FormEvent) {
    event?.preventDefault();
    const target = renameTarget ?? conversation;
    if (!target) return;
    setModalBusy(true);
    setModalError("");
    try {
      const updated = await request<Conversation>(
        `/conversations/${target.id}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: title.trim(), revision: target.revision }),
        },
      );
      setConversation((item) =>
        item?.id === updated.id ? { ...item, ...updated } : item,
      );
      cache.current.delete(target.id);
      setEditing(false);
      void refreshList();
    } catch (error) {
      setModalError(error instanceof Error ? error.message : "重命名失败");
    } finally {
      setModalBusy(false);
    }
  }
  async function pin(item: HistoryItem) {
    try {
      const updated = await request<Conversation>(`/conversations/${item.id}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pinned: !item.pinned_at, revision: item.revision }),
      });
      cache.current.delete(item.id);
      setConversation(current => current?.id === item.id ? { ...current, ...updated } : current);
      void refreshList();
    } catch (error) { report(error); }
  }
  async function remove() {
    if (!deleting) return;
    setModalBusy(true);
    setModalError("");
    try {
      await request(`/conversations/${deleting.id}`, { method: "DELETE" });
      cache.current.delete(deleting.id);
      try { sessionStorage.removeItem(draftPrefix + deleting.id); } catch { /* Optional persistence. */ }
      if (conversation?.id === deleting.id) newChat();
      setDeleting(null);
      void refreshList();
    } catch (error) {
      setModalError(error instanceof Error ? error.message : "删除失败");
    } finally {
      setModalBusy(false);
    }
  }
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setNotice({ text: "已复制" });
    } catch {
      report(new Error("浏览器不允许访问剪贴板"));
    }
  }
  const running = asking || !!conversation?.active_request_id;
  const activeTurn = conversation?.active_request_id ?? generation.current?.requestId;
  const draftReferencesDisabled = loading || (running && !conversation?.active_request_id);
  const tooManyMentions = new Set(documentMentions.map(item => `${item.kind}:${item.id}`)).size > 8;
  const hasQuestion = libraryId
    ? mentionRanges(question, documentMentions).some(part => !part.mention && !!part.text.trim())
    : !!question.trim();
  const canFollowUp = !!conversation?.active_request_id && contextInfo.status !== "running"
    && (!!question.trim() || !!attachments.ready.length) && !attachments.blocked && !tooManyMentions
    && (!attachments.hasImages || !!selectedModel?.supports_images);
  const startedAt = conversation?.messages.find(item => item.request_id === activeTurn)?.created_at;
  const elapsed = startedAt ? Math.max(0, Math.floor((clock - Date.parse(startedAt)) / 1000)) : 0;
  const drainInputs = useRef<() => void>(() => {});
  drainInputs.current = () => {
    if (stopping.current || sending.current || !conversation || loading || heldScope !== inputScope || !heldInputs.length) return;
    const accepted = new Set(conversation.messages.flatMap(message => message.display_blocks ?? [])
      .filter(block => block.type === "user").map(block => block.id));
    if (heldInputs.some(item => item.turn && accepted.has(item.id))) {
      setHeld(items => items.filter(item => !item.turn || !accepted.has(item.id)));
      return;
    }
    if (running) return;
    const dealtWith = heldInputs.filter(item => item.turn || conversation.messages.some(message => message.request_id === item.id));
    const origin = conversation.messages.findLast(message => message.role === "assistant");
    const restore = dealtWith.filter(item => item.turn && !accepted.has(item.id));
    if (origin?.status === "cancelled") restore.push(...heldInputs.filter(item => !item.turn && !item.immediate && !dealtWith.includes(item)));
    if (dealtWith.length || restore.length) {
      const removed = new Set([...dealtWith, ...restore].map(item => item.id));
      setHeld(items => items.filter(item => !removed.has(item.id)));
      if (restore.length) restoreHeld(restore);
      return;
    }
    const next = heldInputs[0];
    if (!next.turn && selectedModel?.available) void send(next);
  };
  useEffect(() => {
    const timer = setTimeout(() => drainInputs.current(), 100);
    return () => clearTimeout(timer);
  }, [running, conversation, loading, held, heldScope, selectedModel?.available, drainAttempt]);
  useEffect(() => {
    if (!running) return;
    setClock(Date.now());
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  function openCitation(citation: Citation, messageId: string) {
    setCloudPreviewId(null);
    setSelectedCitationKey(`${messageId}:${citation.chunk_id}`);
    setPreview({ citation, messageId });
    setTrace(null);
    setInspectorTab("citations");
    inspector.setMode("text");
    inspector.setOpen(true);
  }
  function openTrace(item: Trace) {
    setCloudPreviewId(null);
    setPreview(null);
    setTrace(item);
    setInspectorTab("traces");
    inspector.setMode("text");
    inspector.setOpen(true);
  }
  function openCloudPreview(id: string, trigger?: HTMLElement | null) {
    cloudPreviewTrigger.current = trigger ?? null;
    setCloudPreviewId(id);
    setPreview(null);
    setTrace(null);
    setInspectorTab("preview");
    inspector.setMode("preview");
    inspector.setOpen(true);
  }
  function closeCloudPreview() {
    setCloudPreviewId(null);
    requestAnimationFrame(() => {
      if (cloudPreviewTrigger.current?.isConnected) cloudPreviewTrigger.current.focus();
    });
  }
  useEffect(() => {
    const show = (event: Event) => {
      const detail = (event as CustomEvent<{ id: string; trigger?: HTMLElement }>).detail;
      openCloudPreview(detail.id, detail.trigger);
    };
    window.addEventListener("zhiku:preview", show);
    return () => window.removeEventListener("zhiku:preview", show);
  }, [inspector.setMode, inspector.setOpen]);
  useEffect(() => {
    if (!cloudPreviewId || inspectorTab !== "preview") return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      const dialogs = [...document.querySelectorAll<HTMLElement>('[role="dialog"][data-state="open"]')];
      if (dialogs.some(dialog => !dialog.querySelector("#chat-inspector"))) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      closeCloudPreview();
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [cloudPreviewId, inspectorTab]);
  return (
    <CloudComputerProvider
      scope={{ userId: session.user.id, conversationId: conversation?.id ?? null }}>
      <WorkspaceNavigation>
        <Motion.button className="secondary new-chat" onClick={newChat} {...springPress}>
          <Plus size={16} />
          新建对话
        </Motion.button>
        <ConversationHistory items={conversations} selected={conversationId ?? undefined} libraries={libraries}
          onSelect={(id, message) => { saveDraft(); setSidebar(false); router.push(`/?conversation=${encodeURIComponent(id)}${message ? `&message=${encodeURIComponent(message)}` : ""}`, { scroll: false }); }}
          onRename={item => { setRenameTarget(item); setTitle(item.title); setEditing(true); setModalError(""); }}
          onDelete={item => { setDeleting(conversations.find(value => value.id === item.id) ?? null); setModalError(""); }}
          onPin={item => void pin(item)} cursor={historyCursor} onMore={() => void refreshList(historyCursor)}
          busy={historyLoading} error={historyError} retry={() => void refreshList()} />
      </WorkspaceNavigation>
      <WorkspaceHeader title={conversation?.title || "新对话"} titleContent={conversation && (!renameTarget || renameTarget.id === conversation.id) ? (
        <InlineConversationTitle title={conversation.title} busy={modalBusy} error={modalError} value={title}
          editing={editing} onStart={() => { setRenameTarget(conversation); setTitle(conversation.title); setEditing(true); setModalError(""); }}
          onChange={setTitle} onSave={() => void rename()} onCancel={() => { setEditing(false); setRenameTarget(null); }} />
      ) : undefined} actions={
        <Tooltip content={inspector.open ? "隐藏对话侧栏" : "显示对话侧栏"}>
          <button type="button" className="icon-button" data-chat-inspector-trigger
            aria-label={inspector.open ? "隐藏对话侧栏" : "显示对话侧栏"}
            aria-expanded={inspector.open}
            aria-controls={inspector.compact && !inspector.open ? undefined : "chat-inspector"}
            onClick={() => inspector.setOpen(!inspector.open)}>
            {inspector.open ? <PanelRightClose size={17} /> : <PanelRightOpen size={17} />}
          </button>
        </Tooltip>
      } />
      <div className="chat-main">
        {conversationError && <div className="workspace-request-error" role="alert">
          <CircleAlert size={16} /><span>{conversationError}</span>
          <button className="secondary" onClick={() => setReloadAttempt(value => value + 1)}><RefreshCw size={15} />重试</button>
          <button className="secondary" onClick={newChat}><Plus size={15} />新建对话</button>
        </div>}
        <section
          className="chat-messages"
          aria-label="对话内容"
          ref={scrollArea}
          onScroll={() => {
            const area = scrollArea.current;
            if (area) {
              follow.current =
                area.scrollHeight - area.scrollTop - area.clientHeight < 100;
              setLatest(!follow.current);
            }
          }}
        >
          {loading ? (
            <WorkspaceSkeleton variant="messages" />
          ) : !conversation?.messages.length ? (
            <Motion.div
              className="answer-empty"
              initial={{ opacity: 0, y: 12, filter: "blur(4px)" }}
              animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
              transition={{ duration: 0.3, ease: [0.22, 1, 0.36, 1] }}
            >
              <span className="answer-emblem">
                <img src="/icon.svg" width={38} height={38} alt="" />
              </span>
              <h2>今天想了解什么？</h2>
            </Motion.div>
          ) : (
            <div className="chat-transcript">
              {conversation.messages.map(message => (
                <Fragment key={message.id}>
                <Motion.article
                  id={`chat-message-${message.id}`}
                  className={`chat-message ${message.role}${highlightedMessage === message.id ? " message-search-target" : ""}`}
                  aria-label={message.role === "user" ? "你的问题" : "知库回答"}
                  initial={{ opacity: 0, y: 10, filter: "blur(4px)" }}
                  animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
                  transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
                >
                  <span className="message-label">
                    {message.role === "user" ? (
                      "你"
                    ) : (
                      <>
                        <img src="/icon.svg" width={16} height={16} alt="" />
                        知库
                      </>
                    )}
                    {message.refused && (
                      <span className="answer-label refused">证据不足</span>
                    )}
                  </span>
                  {message.role === "user" ? (
                    <div className="user-message-bubble-group">
                      <MessageAttachments items={message.attachments} />
                      {message.content ? (
                        <div className="user-message-bubble">
                          {questionText(message.content, storedMentions(message))}
                        </div>
                      ) : null}
                    </div>
                  ) : (
                    <MessageFileProvider key={message.id} scope={session?.user.id ?? ""}>
                      {message.display_blocks?.length ? processBlocks(message.display_blocks).map(block => {
                        if (block.type === "text") return <AnswerMarkdown key={block.id} message={message} text={block.text} onCitation={(citation) => openCitation(citation, message.id)} />;
                        if (block.type === "user") return <div key={block.id} className="turn-steering">
                          <span className="answer-label">你</span><MessageAttachments items={block.attachments} />
                          {questionText(block.text, storedMentions(block))}
                        </div>;
                        const thinking = (detail: Extract<DisplayBlock, { type: "thinking" }>) =>
                          <ConversationThinking key={detail.id} block={detail} conversationId={conversation.id}
                            messageId={message.id} messageStatus={message.status} />;
                        const callIds = new Set(block.blocks.flatMap(detail => detail.type === "activity" ? [detail.call_id] : []));
                        const activities = (message.tool_events ?? []).filter(item => callIds.has(item.call_id));
                        const firstWebCall = message.tool_events?.find(item => item.name === "web_search" || item.name === "web_fetch");
                        const sources = message.web_sources?.filter(source => source.call_ids?.length
                          ? source.call_ids.some(id => callIds.has(id)) : !!firstWebCall && callIds.has(firstWebCall.call_id)) ?? [];
                        return <ConversationActivity key={block.id} items={activities.map(activityItem)}
                          detailRoot={message.request_id ? `/conversations/${conversation.id}/requests/${message.request_id}/tools` : undefined}
                          turnFinished={message.status !== "streaming"}
                          finished={message.status !== "streaming" || block.blocks.at(-1)?.id !== message.display_blocks?.at(-1)?.id}
                          thinking={block.blocks.some(detail => detail.type === "thinking" && detail.status === "running")}
                          steps={block.blocks.map(detail => detail.type === "activity"
                            ? { type: "activity", id: detail.call_id }
                            : { type: "detail", id: detail.id, content: detail.type === "thinking" ? thinking(detail)
                              : <AnswerMarkdown message={message} text={detail.text} onCitation={(citation) => openCitation(citation, message.id)} /> })}>
                          {!!sources.length && <div className="source-list activity-sources" aria-label="网页来源">{sources.map(source => <a className="source-chip" key={source.source_id} href={source.url} target="_blank" rel="noopener noreferrer" title={`${source.url} · ${new Date(source.fetched_at).toLocaleString("zh-CN")}`}>
                            <Globe size={14} /><strong>{source.title}</strong><ChevronRight size={14} />
                          </a>)}</div>}
                        </ConversationActivity>;
                      }) : <AnswerMarkdown message={message} onCitation={(citation) => openCitation(citation, message.id)} />}
                      {["failed", "cancelled", "interrupted"].includes(
                        message.status,
                      ) && (
                        <div className="chat-message-error">
                          <CircleAlert size={15} />
                          <span>{message.error_detail || "已停止生成"}</span>
                        </div>
                      )}
                      {!!message.citations.length && (
                        <details className="sources source-disclosure">
                          <summary className="activity-toggle">
                            <ChevronRight size={14} className="activity-chevron" aria-hidden="true" />
                            参考来源<span>{message.citations.length}</span>
                          </summary>
                          <div className="source-list">
                            {message.citations.map((citation, number) => (
                              <Motion.button
                                className="source-chip"
                                key={citation.chunk_id}
                                title={`${citation.knowledge_base_name} · ${citation.filename}`}
                                onClick={() => openCitation(citation, message.id)}
                                initial={{ opacity: 0, x: -6 }}
                                animate={{ opacity: 1, x: 0 }}
                                transition={{
                                  duration: 0.22,
                                  delay: Math.min(number, 4) * 0.035,
                                }}
                                whileHover={{ x: 3 }}
                              >
                                <span>{number + 1}</span>
                                <FileText size={14} />
                                <strong>
                                  {citation.knowledge_base_name} · {citation.filename}{citation.content_origin === "ai_assisted" ? " · AI 辅助生成" : ""}
                                  {citation.page_number ? ` · 第 ${citation.page_number} 页` : ""}
                                </strong>
                                <ChevronRight size={14} />
                              </Motion.button>
                            ))}
                          </div>
                        </details>
                      )}
                      {message.status !== "streaming" && <MessageFiles events={message.tool_events ?? []} />}
                      {message.status !== "streaming" && (
                        <div className="answer-actions">
                          {message.content && (
                            <Tooltip content="复制回答">
                              <CopyButton
                                content={message.content}
                                className="icon-button"
                                title="复制回答"
                                aria-label="复制回答"
                                onCopiedChange={(copied) => { if (copied) setNotice({ text: "已复制" }); }}
                              >
                                <CopyButtonIcon
                                  icon={<Copy size={15} />}
                                  copiedIcon={<Check size={15} color="var(--success)" />}
                                />
                              </CopyButton>
                            </Tooltip>
                          )}
                          {message.status === "completed" && (
                            <AnswerFeedback
                              messageId={message.id}
                              value={message.feedback}
                              onChange={(feedback) =>
                                setConversation((current) =>
                                  current?.id === conversation.id
                                    ? {
                                        ...current,
                                        messages: current.messages.map(
                                          (item) =>
                                            item.id === message.id
                                              ? { ...item, feedback }
                                              : item,
                                        ),
                                      }
                                    : current,
                                )
                              }
                            />
                          )}
                          {(!!message.model || !!message.thinking || !!message.traces.length || !!message.tool_events?.length) && (
                            <details className="answer-details">
                              <summary>回答详情</summary>
                              <dl className="conversation-detail-metadata">
                                {message.model && <div><dt>模型</dt><dd>{message.provider_name} · {message.model}</dd></div>}
                                {message.thinking && <div><dt>思考模式</dt><dd>{message.thinking.label}</dd></div>}
                              </dl>
                              {!message.display_blocks?.length && message.tool_events?.map((item, toolIndex) => (
                                <Motion.div
                                  key={item.call_id}
                                  className="tool-event"
                                  initial={{ opacity: 0, x: -5 }}
                                  animate={{ opacity: 1, x: 0 }}
                                  transition={{ delay: Math.min(toolIndex, 4) * 0.04 }}
                                >
                                  {item.kind === "skill" ? <Puzzle size={13} /> : <Search size={13} />}
                                  <strong>{item.label}</strong>
                                  <span className="tool-status">{item.status === "completed" ? "已完成" : item.status === "error" ? "失败" : "未完成"}</span>
                                </Motion.div>
                              ))}
                              {message.traces.map((item) => (
                                <button
                                  key={item.id}
                                  className="text-button"
                                  onClick={() => openTrace(item)}
                                >
                                  <Search size={13} />
                                  {item.knowledge_base_name} · 检索记录
                                </button>
                              ))}
                            </details>
                          )}
                        </div>
                      )}
                    </MessageFileProvider>
                  )}
                </Motion.article>
                {conversation.compactions?.filter(item => item.after_sequence === message.sequence).map(item => (
                  <div key={item.id} className="conversation-compaction" role="note">
                    <Minimize2 size={14} aria-hidden="true" /><span>上下文已压缩</span>
                  </div>
                ))}
                </Fragment>
              ))}
            </div>
          )}
        </section>
        {latest && <div className="conversation-latest"><button type="button" onClick={() => {
          scrollArea.current?.scrollTo({ top: scrollArea.current.scrollHeight, behavior: "instant" });
          follow.current = true; setLatest(false);
        }}><ArrowDown size={14} />回到最新</button></div>}
        <div className="composer-area">
          {running && <div className="turn-status">
            <Loader2 size={15} className="spin" aria-hidden="true" />
            <span role="status">
              <ShimmeringText
                text={browserReconnecting ? "正在恢复对话连接…" : phase || "处理中"}
                color="var(--agent)"
                shimmeringColor="#a5b4fc"
              />
            </span>
            {startedAt && <time>{Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, "0")}</time>}
            <button type="button" className="icon-button turn-stop" title="停止回答" aria-label="停止回答" onClick={() => void stop()}>
              <Square size={14} aria-hidden="true" />
            </button>
          </div>}
          {[...heldInputs.filter(item => item.turn && !conversation?.messages.some(message =>
            message.request_id === item.turn && message.display_blocks?.some(block => block.type === "user" && block.id === item.id))),
            ...heldInputs.filter(item => !item.turn)].map(item => {
            const summary = [item.text, ...(item.attachments ?? []).map(attachment => attachment.filename)].filter(Boolean).join(" · ");
            return <div className="turn-held-input" key={item.id}>
              <small>{item.error ? "未接纳" : item.turn ? "待补充" : "下一轮"}</small><span title={item.error ?? summary}>{summary}</span>
              <button type="button" className="text-button" onClick={() => void editHeld(item)}>取回编辑</button>
              {item.turn && item.turn === activeTurn && running && !item.error && <button type="button" className="text-button" onClick={() => void stop(item)}>中断并发送</button>}
            </div>;
          })}
          {modelError && <div className="model-status form-error" role="alert">
            <span>{modelError}</span><button className="text-button" onClick={() => setModelAttempt(value => value + 1)}><RefreshCw size={14} />重试</button>
          </div>}
          {!modelLoading && !modelError && modelOptions && !modelOptions.providers.some(item => item.available) &&
            <p className="model-status" role="status">暂无可用模型，请联系站点管理员。</p>}
          {thinkingStale && <div className="model-status form-error" role="alert">
            <span>思考配置已更新，请确认当前设置。</span>
            <button type="button" className="text-button" disabled={modelLoading || !!modelError} onClick={() => setThinkingStale(false)}>
              确认设置
            </button>
          </div>}
          <form
            className={`composer${dragging ? " attachment-dragging" : ""}`}
            onDragOver={event => { if (event.dataTransfer.types.includes("Files")) { event.preventDefault(); setDragging(true); } }}
            onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragging(false); }}
            onDrop={event => {
              event.preventDefault(); setDragging(false);
              if (draftReferencesDisabled) return;
              const error = attachments.add(Array.from(event.dataTransfer.files), !!selectedModel?.supports_images);
              if (error) report(new Error(error));
            }}
            onSubmit={(event) => {
              event.preventDefault();
              if (running) { if (canFollowUp) void holdInput("steer"); }
              else void send();
            }}
          >
            <DraftAttachments items={attachments.items} disabled={draftReferencesDisabled}
              onRemove={attachments.remove} onRetry={item => void attachments.retry(item)} />
            {attachments.limitError && <p className="chat-attachment-warning" role="alert">{attachments.limitError}</p>}
            {libraryEntryBlocked && <p className="chat-attachment-warning" role="status">
              {libraryLoading ? "正在确认知识库…" : libraryError ? "暂时无法确认知识库，请刷新后重试。" : "该知识库不可用于问答，可新建普通对话。"}
            </p>}
            {tooManyMentions && <p className="chat-attachment-warning" role="alert">每条消息最多可以提及 8 项资料。</p>}
            {attachments.hasImages && !selectedModel?.supports_images &&
              <p className="chat-attachment-warning" role="alert">当前模型不支持图片，请选择支持图片的模型。</p>}
            <DocumentMentionMenu key={`mentions:${session.user.id}:${conversation?.id ?? "draft"}`} ref={mentionMenu}
              draft={question} caret={caret} disabled={draftReferencesDisabled || extensionBusy}
              supportsTools={selectedModel?.supports_tools !== false}
              selected={documentMentions} input={composerInput} onActive={updateMentionState}
              onChoose={(item, start, end) => {
                const token = mentionToken(item);
                const tail = question.slice(end);
                const inserted = `${token} `;
                const value = question.slice(0, start) + inserted + tail;
                const nextCaret = start + inserted.length;
                setQuestion(value); setCaret(nextCaret);
                setDocumentMentions(current => [...pruneMentions(question, value, nextCaret, current),
                  { ...item, start, end: start + token.length }]);
                requestAnimationFrame(() => { composerInput.current?.focus(); composerInput.current?.setSelectionRange(nextCaret, nextCaret); });
              }} />
            <ExtensionSlashMenu key={`extensions:${session.user.id}:${conversation?.id ?? "draft"}`} ref={slashMenu}
              compactDisabled={contextLoading || modelLoading || !!contextError || !!modelError || !!conversationError || thinkingStale || !conversation || !selectedModel?.available || !contextInfo.eligible || contextInfo.status === "running"}
              onCompact={() => setCompactRequest(value => value + 1)}
              draft={question} caret={caret} input={composerInput} disabled={running || loading || extensionBusy || mentionState.open}
              supportsTools={selectedModel?.supports_tools !== false} selection={conversation
                ? { skill_ids: conversation.skill_ids, mcp_server_ids: conversation.mcp_server_ids, question_workbench: conversation.question_workbench } : draftExtensions}
              onActive={updateSlashState} onChange={changeExtensions} onInsert={(value, position) => {
                setDocumentMentions(items => pruneMentions(question, value, position, items));
                setQuestion(value); setCaret(position);
                requestAnimationFrame(() => { composerInput.current?.focus(); composerInput.current?.setSelectionRange(position, position); });
              }} />
            <div className={`composer-input-shell${documentMentions.length ? " has-document-mentions" : ""}`}>
              {!!documentMentions.length && <div className="composer-mention-overlay" aria-hidden="true">
                {mentionRanges(question, documentMentions).map((part, partIndex) => part.mention
                  ? <span key={`${part.mention.id}-${partIndex}`} className="composer-mention-link">{part.text}</span>
                  : <Fragment key={partIndex}>{part.text}</Fragment>)}
                {"\u200b"}
              </div>}
            <textarea
              ref={composerInput}
              aria-label="发送消息"
              aria-autocomplete={activeComposerMenu.open ? "list" : undefined}
              aria-controls={activeComposerMenu.open ? (mentionState.open ? "composer-document-options" : "composer-extension-options") : undefined}
              aria-activedescendant={activeComposerMenu.option}
              placeholder="输入消息，@ 引用资料，/ 命令与扩展"
              rows={2}
              value={question}
              disabled={loading || extensionBusy || libraryEntryBlocked}
              onChange={(event) => { const value = event.target.value; const position = event.target.selectionStart; setQuestion(value); setCaret(position); setDocumentMentions(items => pruneMentions(question, value, position, items)); }}
              onSelect={event => setCaret(event.currentTarget.selectionStart)}
              onScroll={event => { const overlay = event.currentTarget.parentElement?.querySelector<HTMLElement>(".composer-mention-overlay"); if (overlay) overlay.scrollTop = event.currentTarget.scrollTop; }}
              onPaste={event => {
                const files = Array.from(event.clipboardData?.files ?? []);
                if (!files.length) return;
                event.preventDefault();
                if (draftReferencesDisabled) return;
                const error = attachments.add(files, !!selectedModel?.supports_images);
                if (error) report(new Error(error));
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (mentionMenu.current?.keyDown(event) || slashMenu.current?.keyDown(event)) return;
                if (event.key === "Escape" && running) { event.preventDefault(); void stop(); return; }
                if (event.key === "Tab" && !event.shiftKey && canFollowUp) {
                  event.preventDefault(); void holdInput("queue"); return;
                }
                if (
                  event.key === "Enter" &&
                  !event.shiftKey &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }}
            />
            </div>
            <div className="composer-footer">
              <AttachmentButton disabled={draftReferencesDisabled || modelLoading || !selectedModel?.available}
                select={item => attachments.selectResource(item, !!selectedModel?.supports_images)}
                add={files => { const error = attachments.add(files, !!selectedModel?.supports_images); if (error) report(new Error(error)); }} />
              <RequestModelPicker models={modelOptions?.providers ?? []} modelId={modelId} thinkingId={thinkingId}
                loading={modelLoading} disabled={running || loading || modelLoading || !!modelError}
                onModelChange={id => { setModelId(id); setThinkingStale(false); }} onThinkingChange={setThinkingId} />
              <ExtensionPicker disabled={running || loading || extensionBusy} supportsTools={selectedModel?.supports_tools !== false}
                selection={conversation ? { skill_ids: conversation.skill_ids, mcp_server_ids: conversation.mcp_server_ids, question_workbench: conversation.question_workbench } : draftExtensions}
                onChange={changeExtensions} />
              <Tooltip content={webFailed ? "联网状态加载失败，点击重试" : webAvailable ? `${webEnabled ? "自动联网" : "联网已关闭"} · 按有效调用计费` : "联网搜索暂不可用"}>
                <button type="button" className="icon-button web-search-toggle" aria-label={webFailed ? "重试联网状态" : "自动联网"} aria-pressed={webEnabled && webAvailable}
                  disabled={running || loading || selectedModel?.supports_tools === false || (!webAvailable && !webFailed)} onClick={() => webFailed ? setWebAttempt(value => value + 1) : setWebEnabled(value => !value)}><Globe size={17} /></button>
              </Tooltip>
              <ConversationContextControl state={contextInfo} loading={contextLoading || modelLoading || loading}
                compactRequest={compactRequest}
                modelSelected={!!selectedModel} loadError={modelError || contextError || conversationError}
                disabled={running || loading || modelLoading || thinkingStale || !conversation || !selectedModel?.available}
                onRetry={() => {
                  if (modelError) setModelAttempt(value => value + 1);
                  else if (conversationError) setReloadAttempt(value => value + 1);
                  else setContextAttempt(value => value + 1);
                }} onCompact={() => void compact()} />
              {running ? (
                <div className="turn-input-actions">
                  {canFollowUp && <>
                    <button className="text-button" type="button" onClick={() => void holdInput("interrupt")}>中断并发送</button>
                    <button className="text-button" type="button" onClick={() => void holdInput("queue")}>排到下一轮</button>
                  </>}
                  <Motion.button className="send-button" type="submit" aria-label="补充当前回答" title="补充当前回答" disabled={!canFollowUp} {...springPress}>
                    <ArrowUp size={18} />
                  </Motion.button>
                </div>
              ) : (
                <Motion.button
                  key="send"
                  className="send-button"
                  title="发送问题"
                  aria-label="发送问题"
                  disabled={
                    (!hasQuestion && !attachments.ready.length) || libraryEntryBlocked || attachments.blocked || tooManyMentions ||
                    (attachments.hasImages && !selectedModel?.supports_images) ||
                    loading || extensionBusy || !!conversationError || modelLoading || !!modelError || thinkingStale ||
                    !modelOptions?.providers.some(item => item.id === modelId && item.available)
                  }
                  type="submit"
                  {...springPress}
                >
                  <ArrowUp size={18} />
                </Motion.button>
              )}
            </div>
          </form>
          <div className="composer-meta">
            <span>AI 回答仅供参考，请核对来源</span>
          </div>
        </div>
      </div>
      <AnimatePresence>
        {notice && (
          <Motion.div
            className={`toast ${notice.error ? "error" : ""}`}
            role={notice.error ? "alert" : "status"}
            initial={{ opacity: 0, y: 20, scale: 0.94 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 10, scale: 0.96 }}
            transition={springToast}
          >
            {notice.error ? <CircleAlert size={16} /> : <Check size={16} />}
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
      <WorkspaceInspector>
        <section id="chat-inspector" className="chat-inspector" aria-label="对话详情">
          <Tabs.Root className="chat-inspector-tabs-root" value={inspectorTab}
            onValueChange={value => {
              if (value !== "preview" && value !== "citations" && value !== "traces") return;
              setInspectorTab(value as "preview" | "citations" | "traces");
              inspector.setMode(value === "preview" ? "preview" : "text");
              setPreview(null);
              setTrace(null);
            }}>
            <div className="chat-inspector-toolbar">
              {preview ? <>
                <button type="button" className="chat-inspector-back" onClick={() => setPreview(null)}>
                  <ArrowLeft size={15} />全部引用
                </button>
                <div className="chat-inspector-toolbar-nav" aria-label="切换引用">
                  <span className="chat-inspector-context">
                    {Math.max(1, activeCitationIndex + 1)} / {Math.max(1, citationRows.length)}
                  </span>
                  {citationRows.length > 1 && <>
                    <button type="button" className="icon-button chat-inspector-step"
                      aria-label="上一条引用"
                      disabled={activeCitationIndex <= 0}
                      onClick={() => {
                        const row = citationRows[activeCitationIndex - 1];
                        if (row) openCitation(row.citation, row.message.id);
                      }}>
                      <ChevronLeft size={15} />
                    </button>
                    <button type="button" className="icon-button chat-inspector-step"
                      aria-label="下一条引用"
                      disabled={activeCitationIndex < 0 || activeCitationIndex >= citationRows.length - 1}
                      onClick={() => {
                        const row = citationRows[activeCitationIndex + 1];
                        if (row) openCitation(row.citation, row.message.id);
                      }}>
                      <ChevronRight size={15} />
                    </button>
                  </>}
                </div>
              </> : trace ? <>
                <button type="button" className="chat-inspector-back" onClick={() => setTrace(null)}>
                  <ArrowLeft size={15} />全部检索记录
                </button>
                <div className="chat-inspector-toolbar-nav" aria-label="切换检索记录">
                  <span className="chat-inspector-context">
                    {traceRows.length > 1
                      ? `${Math.max(1, activeTraceIndex + 1)} / ${traceRows.length}`
                      : `回答 ${traceRows[activeTraceIndex]?.message.sequence ?? ""}`}
                  </span>
                  {traceRows.length > 1 && <>
                    <button type="button" className="icon-button chat-inspector-step"
                      aria-label="上一条检索记录"
                      disabled={activeTraceIndex <= 0}
                      onClick={() => {
                        const row = traceRows[activeTraceIndex - 1];
                        if (row) openTrace(row.item);
                      }}>
                      <ChevronLeft size={15} />
                    </button>
                    <button type="button" className="icon-button chat-inspector-step"
                      aria-label="下一条检索记录"
                      disabled={activeTraceIndex < 0 || activeTraceIndex >= traceRows.length - 1}
                      onClick={() => {
                        const row = traceRows[activeTraceIndex + 1];
                        if (row) openTrace(row.item);
                      }}>
                      <ChevronRight size={15} />
                    </button>
                  </>}
                </div>
              </> : <Tabs.List className={`chat-inspector-tabs${hasCloudPreview ? " has-cloud-tab" : ""}`} aria-label="对话详情类型">
                {hasCloudPreview && (
                  <Tabs.Trigger value="preview" className="chat-inspector-tab-cloud">
                    <Monitor size={14} aria-hidden="true" />云电脑
                    {cloudPreviewRows.length > 0 && <span>{cloudPreviewRows.length}</span>}
                  </Tabs.Trigger>
                )}
                <Tabs.Trigger value="citations">
                  引用<span>{citationRows.length + webSourceRows.length}</span>
                </Tabs.Trigger>
                <Tabs.Trigger value="traces">
                  检索记录<span>{traceRows.length}</span>
                </Tabs.Trigger>
              </Tabs.List>}
            </div>
            <Tabs.Content value="preview" className="chat-inspector-body chat-inspector-preview-body">
              {cloudPreviewId ? <PreviewSurface key={cloudPreviewId} id={cloudPreviewId} onClose={closeCloudPreview} />
                : cloudPreviewRows.length ? <section className="chat-inspector-group" aria-label="云电脑预览">
                  {cloudPreviewRows.map(({ message, preview: item }) => (
                    <button type="button" className="chat-inspector-item" key={item.id}
                      onClick={event => openCloudPreview(item.id, event.currentTarget)}>
                      <Monitor size={16} aria-hidden="true" />
                      <span className="chat-inspector-item-copy"><strong>{item.name}</strong><small>{item.summary || `回答 ${message.sequence}`}</small></span>
                      <ChevronRight size={14} className="chat-inspector-item-arrow" aria-hidden="true" />
                    </button>
                  ))}
                </section> : <p className="chat-inspector-empty">暂无云电脑预览</p>}
            </Tabs.Content>
            <Tabs.Content value="citations" className="chat-inspector-body">
              {preview ? (
                <Motion.div key={`preview-${preview.messageId}-${preview.citation.chunk_id}`}
                  className="chat-inspector-detail"
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}>
                  <div className="chat-inspector-reference-card">
                    <div className="chat-inspector-reference-heading">
                      <FileText size={17} aria-hidden="true" />
                      <div className="chat-inspector-reference-title">
                        <h3 title={preview.citation.filename}>{preview.citation.filename}</h3>
                        <p>
                          {[
                            preview.citation.knowledge_base_name,
                            preview.citation.page_number ? `第 ${preview.citation.page_number} 页` : "",
                            preview.citation.heading_path || "",
                            `回答 ${citationRows[activeCitationIndex]?.message.sequence ?? ""}`,
                          ].filter(Boolean).join(" · ")}
                        </p>
                      </div>
                    </div>
                    <div className="chat-inspector-reference-action">
                      <AnimatePresence mode="wait" initial={false}>
                        <Motion.div key={citationState?.state ?? "checking"} className="chat-inspector-status-motion"
                          initial={{ opacity: 0, y: 2 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -2 }}
                          transition={motionTransition.fade}>
                          {citationState?.state === "changed" ? <p className="chat-inspector-status" role="status">原文已变化</p>
                            : citationState?.state === "unavailable" ? <p className="chat-inspector-status" role="status">原文不可用</p>
                            : citationState?.state === "unknown" ? <div className="chat-inspector-status-row">
                              <p className="chat-inspector-status" role="status">无法确认原文状态</p>
                              <button type="button" className="text-button" onClick={() => setCitationAttempt(value => value + 1)}>重试</button>
                            </div>
                            : citationState?.url ? <a className="chat-inspector-original" href={citationState.url}>
                              <ExternalLink size={13} />查看当前原件</a>
                            : <p className="chat-inspector-status" role="status">正在核对原文</p>}
                        </Motion.div>
                      </AnimatePresence>
                    </div>
                  </div>
                  <section className="chat-inspector-excerpt">
                    <h4>原文摘录</h4>
                    <blockquote className="chat-inspector-quote">{preview.citation.text}</blockquote>
                  </section>
                </Motion.div>
              ) : (
                <div className="chat-inspector-list-view">
                  {!citationRows.length && !webSourceRows.length && <p className="chat-inspector-empty">暂无引用</p>}
                  {!!citationRows.length && <section className="chat-inspector-group" aria-label="知识库引用">
                    <h3>知识库</h3>
                    {citationRows.map(({ message, citation }, idx) => (
                      <Motion.button type="button" className={`chat-inspector-item${selectedCitationKey === `${message.id}:${citation.chunk_id}` ? " is-selected" : ""}`}
                        key={`${message.id}:${citation.chunk_id}`}
                        {...springChoice}
                        onClick={() => openCitation(citation, message.id)}>
                        <span className="chat-inspector-badge">{idx + 1}</span>
                        <span className="chat-inspector-item-copy">
                          <strong title={citation.filename}>{citation.filename}</strong>
                          <small>{citation.knowledge_base_name}
                            {citation.page_number ? ` · 第 ${citation.page_number} 页` : ""}
                            {` · 回答 ${message.sequence}`}
                          </small>
                        </span>
                        <ChevronRight size={14} className="chat-inspector-item-arrow" aria-hidden="true" />
                      </Motion.button>
                    ))}
                  </section>}
                  {!!webSourceRows.length && <section className="chat-inspector-group" aria-label="网页引用">
                    <h3>网页</h3>
                    {webSourceRows.map(({ message, source }) => (
                      <a className="chat-inspector-item" key={`${message.id}:${source.source_id}`}
                        href={source.url} target="_blank" rel="noopener noreferrer">
                        <Globe size={16} aria-hidden="true" />
                        <span className="chat-inspector-item-copy">
                          <strong title={source.title}>{source.title}</strong>
                          <small>{source.site_name || "网页来源"} · 回答 {message.sequence}</small>
                        </span>
                        <ExternalLink size={14} className="chat-inspector-item-arrow" aria-hidden="true" />
                      </a>
                    ))}
                  </section>}
                </div>
              )}
            </Tabs.Content>
            <Tabs.Content value="traces" className="chat-inspector-body">
              {trace ? (
                <Motion.div key={`trace-${trace.id}`}
                  className="chat-inspector-detail"
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}>
                  <TraceInspector
                    traceId={trace.id}
                    knowledgeBaseId={trace.knowledge_base_id}
                    knowledgeBaseName={trace.knowledge_base_name}
                    userFacing
                    onSelectChunk={chunkId => {
                      const match = citationRows.find(row => row.citation.chunk_id === chunkId);
                      if (match) openCitation(match.citation, match.message.id);
                    }}
                  />
                </Motion.div>
              ) : !traceRows.length ? <p className="chat-inspector-empty">暂无检索记录</p> : (
                <section className="chat-inspector-group" aria-label="检索记录">
                  {traceRows.map(({ message, item }, idx) => {
                    const summary = traceSummaries[item.id];
                    const primaryText = summary?.query?.trim() || item.knowledge_base_name || `检索记录 ${idx + 1}`;
                    const secondaryParts = [
                      summary?.query ? item.knowledge_base_name : "",
                      summary ? (RETRIEVAL_MODES[summary.retrieval_mode] ?? summary.retrieval_mode) : "",
                      summary ? `召回 ${summary.result_count} 条` : "",
                      `回答 ${message.sequence}`,
                    ].filter(Boolean);
                    return (
                      <Motion.button type="button" className="chat-inspector-item"
                        key={`${message.id}:${item.id}`} {...springChoice} onClick={() => openTrace(item)}>
                        <span className="chat-inspector-icon-badge" aria-hidden="true">
                          <Search size={13} />
                        </span>
                        <span className="chat-inspector-item-copy">
                          <strong title={primaryText}>{primaryText}</strong>
                          <small>{secondaryParts.join(" · ")}</small>
                        </span>
                        <ChevronRight size={14} className="chat-inspector-item-arrow" aria-hidden="true" />
                      </Motion.button>
                    );
                  })}
                </section>
              )}
            </Tabs.Content>
          </Tabs.Root>
        </section>
      </WorkspaceInspector>
      {editing && renameTarget?.id !== conversation?.id && (
        <Modal
          title="重命名对话"
          busy={modalBusy}
          initialFocusSelector='.modal-form input'
          onClose={() => setEditing(false)}
        >
          <form className="modal-form" onSubmit={(event) => void rename(event)}>
            <label>
              名称
              <input
                autoFocus
                required
                maxLength={200}
                value={title}
                onChange={(event) => setTitle(event.target.value)}
              />
            </label>
            {modalError && (
              <p className="form-error" role="alert">
                {modalError}
              </p>
            )}
            <div className="modal-footer">
              <button
                className="secondary"
                type="button"
                disabled={modalBusy}
                onClick={() => setEditing(false)}
              >
                取消
              </button>
              <button
                className="primary"
                disabled={modalBusy || !title.trim()}
                type="submit"
              >
                保存
              </button>
            </div>
          </form>
        </Modal>
      )}
      {deleting && (
        <Modal
          title="删除对话"
          busy={modalBusy}
          initialFocusSelector='.modal-footer .secondary'
          onClose={() => setDeleting(null)}
        >
          <div className="modal-form">
            <p className="confirm-copy">将删除这条对话及其消息，删除后不可恢复。</p>
            <p className="confirm-target" title={deleting.title}>{deleting.title}</p>
            {modalError && (
              <p className="form-error" role="alert">
                {modalError}
              </p>
            )}
            <div className="modal-footer">
              <button
                className="secondary"
                disabled={modalBusy}
                onClick={() => setDeleting(null)}
              >
                取消
              </button>
              <button
                className="button-danger"
                disabled={modalBusy}
                onClick={() => void remove()}
              >
                <Trash2 size={15} />
                删除
              </button>
            </div>
          </div>
        </Modal>
      )}
    </CloudComputerProvider>
  );
}

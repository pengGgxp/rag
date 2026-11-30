"use client";

import { ReactNode, useEffect, useRef, useState } from "react";
import { Highlight, HighlightItem } from "@animate-ui/react/primitives/effects/highlight";
import { spring } from "@animate-ui/react/utils/motion";
import { CalendarDays, Check, ChevronDown, Library, Loader2, MoreHorizontal, Paperclip, Pencil, Pin, Search, Trash2, X } from "lucide-react";
import { request } from "./api";
import { Modal } from "./modal";
import { Tooltip } from "../components/ui/tooltip";
import { Motion, springPress } from "../components/ui/motion";
import { SelectionHighlight, SelectionHighlightItem, moveSelectionFocus } from "../components/ui/selection-list";
import "./conversation-management.css";

export type HistoryItem = {
  id: string; title: string; revision: number; pinned_at?: string | null;
  updated_at: string; active_request_id?: string | null;
};
type SearchItem = { id: string; title: string; updated_at: string; snippet: string; message_id: string | null };
type Page<T> = { items: T[]; next_cursor: string | null };

const timeFormat = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
const dateFormat = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric" });

function group(item: HistoryItem) {
  if (item.pinned_at) return "置顶";
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
  const date = new Date(item.updated_at);
  return date >= today ? "今天" : date >= yesterday ? "昨天" : "更早";
}

function formatHistoryTime(item: HistoryItem) {
  const date = new Date(item.updated_at);
  if (Number.isNaN(date.getTime())) return "";
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
  if (date >= today) return timeFormat.format(date);
  if (date >= yesterday) return "昨天";
  return dateFormat.format(date);
}

export function ConversationHistory({ items, selected, onSelect, onRename, onDelete, onPin, libraries, cursor, onMore, busy, error, retry }: {
  items: HistoryItem[]; selected?: string; onSelect: (id: string, message?: string) => void;
  onRename: (item: HistoryItem) => void; onDelete: (item: HistoryItem) => void;
  onPin: (item: HistoryItem) => void; libraries: { id: string; name: string }[];
  cursor: string | null; onMore: () => void; busy: boolean; error: string; retry: () => void;
}) {
  const [searchOpen, setSearchOpen] = useState(false);
  const [menu, setMenu] = useState<{ item: HistoryItem; anchor: HTMLButtonElement } | null>(null);
  const [highlightedAction, setHighlightedAction] = useState<string | null>("rename");
  return <>
    <Motion.button className="history-search-trigger" onClick={() => setSearchOpen(true)} {...springPress}>
      <Search size={15} /><span>搜索对话</span>
    </Motion.button>
    <nav className="conversation-list managed-history" aria-label="历史对话">
      {["置顶", "今天", "昨天", "更早"].map(label => {
        const rows = items.filter(item => group(item) === label);
        return rows.length ? <section key={label} aria-label={label}><h2 className="history-heading">{label}</h2>
          {rows.map(item => (
            <div key={item.id} className={`conversation-item ${selected === item.id ? "selected" : ""} ${menu?.item.id === item.id ? "menu-open" : ""}`}>
              <button title={item.title} aria-current={selected === item.id ? "page" : undefined} onClick={() => onSelect(item.id)}>
                <span>{item.title}</span>
                {item.active_request_id
                  ? <span className="history-running" aria-label="正在回答" />
                  : <small className="history-time">{formatHistoryTime(item)}</small>}
              </button>
              <div className={`history-more ${menu?.item.id === item.id ? "open" : ""}`}>
                <Tooltip content="更多操作">
                  <Motion.button
                    type="button"
                    id={`history-more-${item.id}`}
                    className="history-more-trigger"
                    aria-label={`管理对话 ${item.title}`}
                    aria-haspopup="dialog"
                    aria-expanded={menu?.item.id === item.id}
                    onClick={event => {
                      event.stopPropagation();
                      const anchor = event.currentTarget;
                      setHighlightedAction("rename");
                      setMenu(current => current?.item.id === item.id ? null : { item, anchor });
                    }}
                    {...springPress}
                  >
                    <MoreHorizontal size={16} />
                  </Motion.button>
                </Tooltip>
              </div>
            </div>
          ))}</section> : null;
      })}
      {busy && <p className="sidebar-empty" role="status">正在加载…</p>}
      {error && <div className="history-error" role="alert">{error}<button onClick={retry}>重试</button></div>}
      {!busy && !error && !items.length && <p className="sidebar-empty">从一段新对话开始</p>}
      {cursor && <button className="history-load-more" disabled={busy} onClick={onMore}>加载更多</button>}
    </nav>
    {menu && (
      <Modal
        title={`管理对话 ${menu.item.title}`}
        anchor={menu.anchor}
        anchorWidth={184}
        anchorAlign="end"
        anchorMotion="menu"
        initialFocusSelector='[role="menuitem"]:not(:disabled)'
        restoreFocusSelector={`#history-more-${menu.item.id}`}
        onClose={() => setMenu(null)}
      >
        <Highlight
          hover
          controlledItems
          value={highlightedAction}
          onValueChange={setHighlightedAction}
          transition={spring.highlight}
          className="history-menu-highlight"
        >
          <div
            className="history-action-menu"
            role="menu"
            aria-label={`对话操作 ${menu.item.title}`}
            onKeyDown={event => {
              if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
              event.preventDefault();
              const entries = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'));
              if (!entries.length) return;
              const index = entries.indexOf(document.activeElement as HTMLButtonElement);
              const next = entries[
                event.key === "Home"
                  ? 0
                  : event.key === "End"
                    ? entries.length - 1
                    : (index + (event.key === "ArrowUp" ? -1 : 1) + entries.length) % entries.length
              ];
              next?.focus();
            }}
          >
            <HighlightItem value="rename" className="history-menu-item-slot">
              <Motion.button
                type="button"
                role="menuitem"
                className="history-menu-item"
                onFocus={() => setHighlightedAction("rename")}
                onClick={() => { const target = menu.item; setMenu(null); onRename(target); }}
                {...springPress}
              >
                <Pencil size={15} aria-hidden="true" />
                <span>重命名</span>
              </Motion.button>
            </HighlightItem>
            <HighlightItem value="pin" className="history-menu-item-slot">
              <Motion.button
                type="button"
                role="menuitem"
                className="history-menu-item"
                onFocus={() => setHighlightedAction("pin")}
                onClick={() => { const target = menu.item; setMenu(null); onPin(target); }}
                {...springPress}
              >
                <Pin size={15} aria-hidden="true" />
                <span>{menu.item.pinned_at ? "取消置顶" : "置顶"}</span>
              </Motion.button>
            </HighlightItem>
            <div className="history-menu-separator" role="separator" aria-hidden="true" />
            <HighlightItem value="delete" className="history-menu-item-slot" activeClassName="history-menu-highlight-danger">
              <Motion.button
                type="button"
                role="menuitem"
                className="history-menu-item history-delete"
                onFocus={() => setHighlightedAction("delete")}
                onClick={() => { const target = menu.item; setMenu(null); onDelete(target); }}
                {...springPress}
              >
                <Trash2 size={15} aria-hidden="true" />
                <span>删除</span>
              </Motion.button>
            </HighlightItem>
          </div>
        </Highlight>
      </Modal>
    )}
    {searchOpen && <ConversationSearch libraries={libraries} onClose={() => setSearchOpen(false)} onSelect={(id, message) => {
      setSearchOpen(false); onSelect(id, message);
    }} />}
  </>;
}

function ConversationSearch({ libraries, onSelect, onClose }: {
  libraries: { id: string; name: string }[]; onSelect: (id: string, message?: string) => void; onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [period, setPeriod] = useState("");
  const [library, setLibrary] = useState("");
  const [attachments, setAttachments] = useState(false);
  const [page, setPage] = useState<Page<SearchItem>>({ items: [], next_cursor: null });
  const [cursor, setCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [active, setActive] = useState(0);
  const [hoveredResult, setHoveredResult] = useState<string | null>(null);
  const requestEpoch = useRef(0);
  const results = useRef<HTMLDivElement>(null);
  useEffect(() => { setCursor(null); setActive(0); setPage({ items: [], next_cursor: null }); }, [query, period, library, attachments]);
  useEffect(() => {
    const controller = new AbortController();
    const epoch = ++requestEpoch.current;
    if (!query.trim()) { setBusy(false); setError(""); return; }
    setBusy(true); setError("");
    const timer = setTimeout(() => {
      const params = new URLSearchParams({ q: query.trim() });
      if (cursor) params.set("cursor", cursor);
      if (period) params.set("since", new Date(Date.now() - Number(period) * 86400000).toISOString());
      if (library) params.set("knowledge_base_id", library);
      if (attachments) params.set("has_attachments", "true");
      request<Page<SearchItem>>(`/conversations/search?${params}`, { signal: controller.signal }).then(value => {
        if (!controller.signal.aborted && epoch === requestEpoch.current)
          setPage(previous => ({ ...value, items: cursor ? [...previous.items, ...value.items] : value.items }));
      }).catch(reason => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "搜索失败，请重试"); })
        .finally(() => { if (!controller.signal.aborted) setBusy(false); });
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [query, period, library, attachments, cursor, attempt]);
  useEffect(() => { results.current?.querySelectorAll<HTMLElement>("[data-search-result]")[active]?.scrollIntoView({ block: "nearest" }); }, [active]);
  const periodOptions = [{ value: "", label: "全部时间" }, { value: "7", label: "最近 7 天" }, { value: "30", label: "最近 30 天" }, { value: "90", label: "最近 90 天" }];
  const libraryOptions = [{ value: "", label: "全部知识库" }, ...libraries.map(item => ({ value: item.id, label: item.name }))];
  return <Modal title="搜索对话" onClose={onClose} wide restoreFocusSelector=".history-search-trigger"><div className="conversation-search-panel" onKeyDown={event => {
    // 筛选浮层经 Portal 渲染，键盘事件仍会沿 React 树冒泡到这里；只处理面板自身的按键。
    if (event.defaultPrevented || !event.currentTarget.contains(event.target as Node)) return;
    if (event.nativeEvent.isComposing || !page.items.length) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault(); setHoveredResult(null);
      setActive(value => Math.max(0, Math.min(page.items.length - 1, value + (event.key === "ArrowDown" ? 1 : -1))));
    }
    if (event.key === "Enter" && event.target instanceof HTMLInputElement && event.target.type === "search") {
      event.preventDefault(); const item = page.items[active]; onSelect(item.id, item.message_id ?? undefined);
    }
  }}>
    <label className="conversation-search-input"><Search size={18} aria-hidden="true" /><input autoFocus type="search" maxLength={200}
      placeholder="查找标题或聊天内容" aria-label="查找标题或聊天内容" value={query} onChange={event => setQuery(event.target.value)}
      aria-controls="conversation-search-results" aria-activedescendant={page.items[active] ? `search-${page.items[active].id}` : undefined} />
      {busy && <Loader2 size={16} className="spin" aria-label="正在搜索" />}</label>
    <div className="conversation-search-filters" role="group" aria-label="筛选条件">
      <SearchFilterMenu label="时间范围" icon={<CalendarDays size={14} aria-hidden="true" />} value={period}
        options={periodOptions} width={180} onChange={setPeriod} />
      <SearchFilterMenu label="知识库" icon={<Library size={14} aria-hidden="true" />} value={library}
        options={libraryOptions} width={240} onChange={setLibrary} />
      <Motion.button type="button" className="search-filter-chip" aria-pressed={attachments}
        onClick={() => setAttachments(value => !value)} {...springPress}>
        <Paperclip size={14} aria-hidden="true" /><span>包含附件</span>{attachments && <Check size={14} aria-hidden="true" />}
      </Motion.button>
    </div>
    <div className="conversation-search-results" id="conversation-search-results" ref={results}>
      {error && <div role="alert" className="search-state">{error}<button className="secondary" onClick={() => setAttempt(value => value + 1)}>重试</button></div>}
      {!query.trim() && <p className="search-state">找回之前聊过的内容</p>}
      {!!query.trim() && !busy && !error && !page.items.length && <p className="search-state">没有找到相关对话</p>}
      <SelectionHighlight value={hoveredResult ?? (page.items[active] ? `result:${page.items[active].id}` : null)} onValueChange={setHoveredResult}>
        {page.items.map((item, index) => <SelectionHighlightItem key={item.id} value={`result:${item.id}`}>
          <button data-search-result id={`search-${item.id}`} className={active === index ? "active" : ""} title={item.title}
            onFocus={() => setActive(index)} onClick={() => onSelect(item.id, item.message_id ?? undefined)}>
            <span className="search-result-heading"><strong>{item.title}</strong><time>{new Date(item.updated_at).toLocaleDateString()}</time></span>
            <span className="search-result-snippet">{item.snippet}</span>
          </button>
        </SelectionHighlightItem>)}
      </SelectionHighlight>
      {page.next_cursor && <button disabled={busy} className="history-load-more" onClick={() => setCursor(page.next_cursor)}>更多结果</button>}
    </div>
  </div></Modal>;
}

type FilterOption = { value: string; label: string };

/**
 * 搜索弹窗内的单选筛选（时间范围、知识库）。
 *
 * 复用现有 Dialog 的 anchor 模式渲染为嵌套锚定列表：定位、外部点击、Escape 只关闭当前层
 * 及焦点返回触发按钮都沿用 Radix 行为；列表沿用模型选择器的 `listbox` 结构、方向键/Home/End
 * 导航和滑动高亮。本组件只负责展示当前筛选和回传新值，不发起搜索请求。
 *
 * Args:
 *   label: 筛选名称，用于触发按钮与列表的可访问名称。
 *   icon: 触发按钮前的 Lucide 图标。
 *   value: 当前值，空字符串表示不筛选。
 *   options: 可选项，首项为“全部”。
 *   width: 浮层宽度，Dialog 会按视口收窄。
 *   onChange: 选择新值后回调。
 */
function SearchFilterMenu({ label, icon, value, options, width, onChange }: {
  label: string; icon: ReactNode; value: string; options: FilterOption[]; width: number; onChange: (value: string) => void;
}) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const [focused, setFocused] = useState(value);
  const current = options.find(item => item.value === value) ?? options[0];
  const key = (next: string) => `filter:${next || "all"}`;
  function toggle(target: HTMLButtonElement) {
    setHovered(null);
    setFocused(value);
    setAnchor(open => open ? null : target);
  }
  return <>
    <Tooltip content={`${label}：${current.label}`}>
      <Motion.button type="button" className={`search-filter-chip ${value ? "active" : ""}`}
        aria-label={`${label}：${current.label}`} aria-haspopup="dialog" aria-expanded={!!anchor}
        onClick={event => toggle(event.currentTarget)}
        onKeyDown={event => {
          if (event.key !== "ArrowDown" || anchor) return;
          event.preventDefault(); toggle(event.currentTarget);
        }}
        {...springPress}>
        {icon}<span>{current.label}</span><ChevronDown size={13} aria-hidden="true" />
      </Motion.button>
    </Tooltip>
    {anchor && <Modal title={label} anchor={anchor} anchorMotion="menu" anchorWidth={width} onClose={() => setAnchor(null)}>
      <SelectionHighlight value={hovered ?? key(focused)} onValueChange={setHovered}>
        <div className="search-filter-options" role="listbox" aria-label={label}
          onKeyDown={event => { if (moveSelectionFocus(event)) setHovered(null); }}>
          {options.map(item => <SelectionHighlightItem key={key(item.value)} value={key(item.value)}>
            <button type="button" role="option" aria-selected={item.value === value} tabIndex={item.value === value ? 0 : -1}
              title={item.label} onFocus={() => setFocused(item.value)}
              onClick={() => { onChange(item.value); setAnchor(null); }}>
              <span>{item.label}</span>{item.value === value && <Check size={14} aria-hidden="true" />}
            </button>
          </SelectionHighlightItem>)}
        </div>
      </SelectionHighlight>
    </Modal>}
  </>;
}

export function InlineConversationTitle({ title, busy, error, value, editing, onStart, onChange, onSave, onCancel }: {
  title: string; busy: boolean; error: string; value: string; editing: boolean;
  onStart: () => void; onChange: (value: string) => void; onSave: () => void; onCancel: () => void;
}) {
  return editing ? <div className="inline-conversation-title"><form onSubmit={event => { event.preventDefault(); onSave(); }}>
    <input aria-label="对话标题" autoFocus maxLength={200} required value={value} disabled={busy}
      onChange={event => onChange(event.target.value)} onKeyDown={event => {
        if (event.nativeEvent.isComposing) { if (event.key === "Enter") event.preventDefault(); return; }
        if (event.key === "Escape") { event.preventDefault(); onCancel(); }
      }} />
    <Tooltip content="保存标题"><button className="icon-button" aria-label="保存标题" disabled={busy || !value.trim()}><Check size={17} /></button></Tooltip>
    <Tooltip content="取消编辑"><button type="button" className="icon-button" aria-label="取消编辑" disabled={busy} onClick={onCancel}><X size={17} /></button></Tooltip>
  </form>{error && <span role="alert" className="form-error">{error}</span>}</div>
    : <Tooltip content="重命名对话"><button className="conversation-title-button" onClick={onStart}><h1>{title}</h1></button></Tooltip>;
}

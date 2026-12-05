"use client";
import { forwardRef, useEffect, useImperativeHandle, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { Check, FileText, Loader2, Minimize2, Plug, RefreshCw } from "lucide-react";
import { SelectionHighlight, SelectionHighlightItem, SelectionMenuMotion } from "../../components/ui/selection-list";
import { useExtensionCatalog, grantWorkbench } from "./extension-catalog";
import type { ExtensionSelection } from "./extension-data";
import "./extensions.css";

type Option = { id: string; kind: "platform" | "skill" | "mcp" | "command" | "application"; name: string; description: string };
export type SlashMenuHandle = { keyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean };

export const ExtensionSlashMenu = forwardRef<SlashMenuHandle, {
  draft: string; caret: number; disabled: boolean; supportsTools: boolean;
  selection: ExtensionSelection | null; input: RefObject<HTMLTextAreaElement | null>;
  onChange: (selection: ExtensionSelection) => Promise<void>;
  onInsert: (draft: string, caret: number) => void;
  onActive: (open: boolean, option: string | undefined) => void;
  onCompact: () => void; compactDisabled: boolean;
}>(function ExtensionSlashMenu({ draft, caret, disabled, supportsTools, selection, input, onChange, onInsert, onActive, onCompact, compactDisabled }, ref) {
  const [dismissed, setDismissed] = useState(false);
  const [index, setIndex] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const alive = useRef(true);
  const menu = useRef<HTMLDivElement>(null);
  const match = draft.slice(0, caret).match(/(?:^|\s)\/([^\s/]*)$/u);
  const query = match?.[1].toLocaleLowerCase() ?? "";
  const open = !!match && !disabled && !dismissed;
  const catalog = useExtensionCatalog(open);
  const extensionsReady = supportsTools && !catalog.loading && !catalog.error;
  const options: Option[] = [
    { id: "compact", kind: "command" as const, name: "compact", description: compactDisabled ? "暂无可压缩的历史内容" : "压缩上下文" },
    ...(extensionsReady && catalog.workbench?.available ? [{ id: "question-workbench", kind: "application" as const, name: "题目工作台", description: "出题、保存题目与组卷导出" }] : []),
    ...catalog.skills.filter(item => extensionsReady && item.enabled).map(item => ({ ...item, kind: "skill" as const })),
    ...catalog.servers.filter(item => extensionsReady && item.enabled && item.last_checked_at && item.allowed_tools.length)
      .map(item => ({ id: item.id, kind: "mcp" as const, name: item.name, description: `${item.allowed_tools.length} 项已授权工具` })),
  ].filter(item => `${item.name} ${item.description}`.toLocaleLowerCase().includes(query)).slice(0, 30);
  const activeIndex = Math.min(index, Math.max(0, options.length - 1));
  const effective = selection ?? { skill_ids: [],
    mcp_server_ids: catalog.servers.filter(item => item.enabled && item.last_checked_at && item.allowed_tools.length).map(item => item.id) };
  const ready = open && !saving;
  useEffect(() => { setDismissed(false); setIndex(0); setError(""); }, [draft, caret]);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => { onActive(open, ready && options.length ? `extension-slash-${activeIndex}` : undefined); }, [open, ready, activeIndex, options.length, onActive]);
  useEffect(() => {
    if (!open) return;
    function close(event: PointerEvent) {
      const target = event.target as Node;
      if (!menu.current?.contains(target) && target !== input.current) setDismissed(true);
    }
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [open, input]);
  async function choose(item: Option) {
    if (!ready) return;
    if (item.kind === "command") {
      if (compactDisabled) return;
      const start = caret - query.length - 1;
      onInsert(draft.slice(0, start) + draft.slice(caret), start);
      setDismissed(true); onCompact(); return;
    }
    if (!extensionsReady) return;
    setSaving(true); setError("");
    try {
      if (item.kind === "mcp" && !effective.mcp_server_ids.includes(item.id))
        await onChange({ ...effective, mcp_server_ids: [...effective.mcp_server_ids, item.id] });
      else if (item.kind === "application") {
        if (!await grantWorkbench(catalog.workbench)) return;
        await onChange({ ...effective, question_workbench: true }); catalog.retry();
      }
      if (!alive.current) return;
      const start = caret - query.length - 1;
      const inserted = `使用「${item.name}」 `;
      onInsert(draft.slice(0, start) + inserted + draft.slice(caret), start + inserted.length);
      setDismissed(true);
    } catch (e) { if (alive.current) setError(e instanceof Error ? e.message : "选择未保存，请重试"); }
    finally { if (alive.current) setSaving(false); }
  }
  useImperativeHandle(ref, () => ({ keyDown(event) {
    if (!open || event.nativeEvent.isComposing) return false;
    if (event.key === "Escape") { event.preventDefault(); setDismissed(true); return true; }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setIndex(options.length ? (activeIndex + (event.key === "ArrowDown" ? 1 : options.length - 1)) % options.length : 0);
      return true;
    }
    if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey) {
      if (event.key === "Tab" && (!ready || !options.length)) return false;
      event.preventDefault(); if (ready && options[activeIndex]) void choose(options[activeIndex]); return true;
    }
    return false;
  } }));
  useEffect(() => {
    if (open) menu.current?.querySelector<HTMLElement>(`#extension-slash-${activeIndex}`)?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, open]);
  if (!open) return null;
  return <SelectionMenuMotion className="extension-slash-menu" origin="bottom left" menuRef={menu}>
    <div className="extension-slash-heading"><span>命令与扩展</span><kbd>/</kbd>{saving && <Loader2 size={15} className="spin" aria-label="正在选择" />}</div>
    {!supportsTools && <p role="status">当前模型无法使用扩展，请先更换模型。</p>}
    {supportsTools && catalog.loading && <p role="status">正在加载扩展…</p>}
    {supportsTools && catalog.error && <div role="alert"><p>{catalog.error}</p><button className="text-button" type="button" onClick={catalog.retry}><RefreshCw size={14} />重试</button></div>}
    <SelectionHighlight hover={false} value={options.length ? `extension-slash-${activeIndex}` : null}>
      <div id="composer-extension-options" role="listbox" aria-label="命令与扩展" className="extension-slash-options">
        {options.map((item, i) => {
          const unavailable = saving || (item.kind === "command" && compactDisabled);
          return <SelectionHighlightItem key={`${item.kind}:${item.id}`} value={`extension-slash-${i}`} disabled={unavailable}>
            <button id={`extension-slash-${i}`} type="button"
              role="option" aria-selected={i === activeIndex} tabIndex={-1} disabled={unavailable}
              onMouseDown={event => event.preventDefault()} onMouseEnter={() => setIndex(i)} onClick={() => void choose(item)}>
              {item.kind === "command" ? <Minimize2 size={17} /> : item.kind === "mcp" ? <Plug size={17} /> : <FileText size={17} />}
              <span className="extension-slash-copy"><strong title={item.name}>{item.name}</strong><small title={item.description}>{item.description}</small></span>
              <span className="extension-slash-source">{item.kind === "command" ? "命令" : item.kind === "application" ? "应用" : item.kind === "platform" ? "平台 Skill" : item.kind === "skill" ? "我的 Skill" : "MCP"}</span>
              {item.kind === "mcp" && effective.mcp_server_ids.includes(item.id) && <Check size={15} aria-label="已选择" />}
            </button>
          </SelectionHighlightItem>;
        })}
        {!options.length && <p role="status">{query ? "没有匹配项" : "暂无可用命令或扩展"}</p>}
      </div>
    </SelectionHighlight>
    {error && <p role="alert">{error}</p>}
  </SelectionMenuMotion>;
});

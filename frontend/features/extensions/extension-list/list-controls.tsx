"use client";

import { useRef, useState, type ReactNode } from "react";
import { Check, RefreshCw } from "lucide-react";
import { LayoutGroup } from "motion/react";
import { useMotionTokens, useShouldReduceMotion } from "@animate-ui/react/utils/motion";
import { WorkspaceSkeleton } from "../../../app/workspace-header";
import { Motion, springPress } from "../../../components/ui/motion";
import { SearchInput } from "../../../components/ui/search-input";
import { Tooltip } from "../../../components/ui/tooltip";
import {
  extensionResultsState, hasExtensionFilters, mcpStatusOptions, type ExtensionFilters, type ExtensionLoadError, type ExtensionTab,
} from "./list-state";

const searchId = (tab: ExtensionTab) => `extension-search-${tab}`;

export function ExtensionToolbar({ tab, filters, onFilter, refreshing, refreshBlocked, onRefresh }: {
  tab: ExtensionTab;
  filters: ExtensionFilters;
  onFilter: (patch: Partial<ExtensionFilters>) => void;
  refreshing: boolean;
  refreshBlocked: boolean;
  onRefresh: () => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const composing = useRef(false);
  const reducedMotion = useShouldReduceMotion();
  const { spring } = useMotionTokens();
  const noun = tab === "skills" ? "Skill" : tab === "mcp" ? "MCP" : "插件";
  const refreshLabel = tab === "skills" ? "刷新 Skills" : `刷新 ${noun}`;
  return <div className="extension-toolbar">
    <SearchInput id={searchId(tab)} className="extension-search" label={`搜索 ${noun}`}
      placeholder={tab === "mcp" ? "搜索名称或地址" : tab === "plugins" ? "搜索名称或用途" : "搜索名称、用途或目录"}
      value={draft ?? filters.q}
      onClear={() => { composing.current = false; setDraft(null); onFilter({ q: "" }); }}
      onCompositionStart={event => { composing.current = true; setDraft(event.currentTarget.value); }}
      onCompositionEnd={event => {
        if (!composing.current) return;
        composing.current = false;
        setDraft(null);
        onFilter({ q: event.currentTarget.value });
      }}
      onChange={event => {
        const q = event.currentTarget.value;
        if (composing.current) setDraft(q);
        else onFilter({ q });
      }} />
    {tab === "mcp" && <LayoutGroup>
      <fieldset className="extension-filters">
        <legend className="sr-only">启停状态</legend>
        {mcpStatusOptions.map(({ value, label }) => <label key={value}>
          <input className="sr-only" type="radio" name={`extension-status-${tab}`}
            value={value} checked={filters.status === value} onChange={() => onFilter({ status: value })} />
          {filters.status === value && <Motion.span className="extension-filter-highlight" aria-hidden="true"
            layoutId={reducedMotion ? undefined : "extension-filter-selected"} transition={spring.selection} />}
          <span className="extension-filter-label">{label}{filters.status === value && <Check size={12} aria-hidden="true" />}</span>
        </label>)}
      </fieldset>
    </LayoutGroup>}
    <div className="extension-refresh-group">
      <Tooltip content={refreshLabel}>
        <Motion.button id={`extension-refresh-${tab}`} className="icon-button extension-refresh" type="button" aria-label={refreshLabel}
          aria-disabled={refreshBlocked} onClick={() => { if (!refreshBlocked) onRefresh(); }} {...springPress}>
          <RefreshCw size={16} className={refreshing && !reducedMotion ? "spin" : undefined} aria-hidden="true" />
        </Motion.button>
      </Tooltip>
      <span className="extension-refresh-status" role="status">{refreshing ? "正在刷新…" : ""}</span>
    </div>
  </div>;
}

export function ExtensionResults({ tab, filters, loading, error, hasSnapshot, total, visible, retry, clearFilters, addAction, children }: {
  tab: ExtensionTab;
  filters: ExtensionFilters;
  loading: boolean;
  error: ExtensionLoadError | null;
  hasSnapshot: boolean;
  total: number;
  visible: number;
  retry: () => void;
  clearFilters: () => void;
  addAction: ReactNode;
  children: ReactNode;
}) {
  const state = extensionResultsState(loading && !hasSnapshot, hasSnapshot ? null : error, total, visible);
  const noun = tab === "skills" ? "Skill" : tab === "mcp" ? "MCP 连接" : "插件";
  const retryButton = <button className="secondary" type="button" onClick={() => {
    document.getElementById(`extension-refresh-${tab}`)?.focus({ preventScroll: true });
    retry();
  }}>重试</button>;
  if (state === "loading") return <WorkspaceSkeleton />;
  if (state === "error") return <div className="extension-empty extension-load-error">
    <p role="alert">{error === "access" ? `当前无权查看 ${noun} 列表。` : `无法加载 ${noun} 列表，请重试。`}</p>
    {error !== "access" && retryButton}
  </div>;
  return <>
    {error === "temporary" && <div className="extension-error extension-stale-results">
      <span role="alert">刷新失败，当前显示上次结果。</span>{retryButton}
    </div>}
    <p role="status" className="extension-result-count">{visible} 个 {noun}</p>
    <div aria-busy={loading}>
      {state === "results" ? children : <div className="extension-empty">
        <p>{state === "empty" ? `还没有 ${noun}` : `没有符合条件的 ${noun}`}</p>
        {hasExtensionFilters(filters)
          ? <button className="secondary" type="button" onClick={() => {
            document.getElementById(searchId(tab))?.focus();
            clearFilters();
          }}>清除筛选</button>
          : addAction}
      </div>}
    </div>
  </>;
}

"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import ReactMarkdown from "react-markdown";
import { Check, Download, Loader2, RefreshCw, Store } from "lucide-react";
import { LayoutGroup } from "motion/react";
import { useMotionTokens, useShouldReduceMotion } from "@animate-ui/react/utils/motion";
import { ApiError, request } from "../../../app/api";
import type { SkillManifest } from "../../../app/extensions/skill-catalog";
import { Modal } from "../../../app/modal";
import { bytes } from "../../../app/storage-types";
import { WorkspaceSkeleton } from "../../../app/workspace-header";
import { Motion } from "../../../components/ui/motion";
import { SearchInput } from "../../../components/ui/search-input";
import { SKILL_MARKET_PATH, skillDetailHref } from "../extension-list/list-state";
import { useExtensionList } from "../extension-list/use-extension-list";
import {
  filterMarketSkills,
  formatMarketVersion,
  hasMarketFilters,
  installFailure,
  installRequestId,
  installedIndex,
  installedCopies,
  manifestDirectory,
  marketStatusOptions,
  mergeInstalledPaths,
  type InstallFailure,
  type InstallResult,
  type MarketFilters,
  type MarketSkillDetail,
  type MarketSkillSummary,
  type MarketStatus,
} from "./market-state";
import "./skill-market.css";

type InstallState = {
  requestId: string;
  busy: boolean;
  failure: InstallFailure | null;
  result: InstallResult | null;
};

type InstallAddition = { name: string; paths: string[] };

type InstallNotice = { name: string; directory: string; manifest: string; already: boolean };

type DetailState = { item: MarketSkillSummary; titleId: string; loading: boolean; data: MarketSkillDetail | null; error: string };

function loadMarket(signal: AbortSignal) {
  return request<MarketSkillSummary[]>("/agent/skills/market", { signal, cache: "no-store" });
}

function loadWorkspaceSkills(signal: AbortSignal) {
  return request<SkillManifest[]>("/agent/skills", { signal, cache: "no-store" });
}

function directoryLabel(value: string) {
  return value.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

/**
 * Skill 市场视图：市场列表与工作区清单并行读取、各自重试，互不阻塞。
 * 市场在本地完成搜索和安装状态筛选，不因输入或筛选再次请求接口。
 */
export function SkillMarketView({ returnTo = SKILL_MARKET_PATH }: { returnTo?: string }) {
  const market = useExtensionList<MarketSkillSummary[]>(loadMarket);
  const workspace = useExtensionList<SkillManifest[]>(loadWorkspaceSkills);
  const reducedMotion = useShouldReduceMotion();
  const { spring } = useMotionTokens();
  const [filters, setFilters] = useState<MarketFilters>({ q: "", status: "" });
  const [installs, setInstalls] = useState<Record<string, InstallState>>({});
  const [additions, setAdditions] = useState<InstallAddition[]>([]);
  const activeInstalls = useRef(new Set<string>());
  const [notice, setNotice] = useState<InstallNotice | null>(null);
  const [detail, setDetail] = useState<DetailState | null>(null);
  const detailController = useRef<AbortController | null>(null);

  const statusKnown = workspace.data !== null && !workspace.error;
  const baseIndex = useMemo(() => installedIndex(workspace.data ?? []), [workspace.data]);
  const index = useMemo(() => mergeInstalledPaths(baseIndex, additions), [baseIndex, additions]);
  const visible = useMemo(
    () => filterMarketSkills(market.data ?? [], filters, index, statusKnown),
    [market.data, filters, index, statusKnown],
  );

  useEffect(() => () => detailController.current?.abort(), []);

  async function openDetail(item: MarketSkillSummary, titleId: string) {
    detailController.current?.abort();
    const controller = new AbortController();
    detailController.current = controller;
    setDetail({ item, titleId, loading: true, data: null, error: "" });
    try {
      const data = await request<MarketSkillDetail>(`/agent/skills/market/${encodeURIComponent(item.id)}`, {
        signal: controller.signal, cache: "no-store",
      });
      if (!controller.signal.aborted) setDetail({ item, titleId, loading: false, data, error: "" });
    } catch (cause) {
      if (controller.signal.aborted) return;
      setDetail({ item, titleId, loading: false, data: null, error: cause instanceof Error ? cause.message : "无法加载 Skill 详情，请重试。" });
    }
  }

  function closeDetail() {
    detailController.current?.abort();
    setDetail(null);
  }

  async function install(item: MarketSkillSummary) {
    const current = installs[item.id];
    if (activeInstalls.current.has(item.id)) return;
    const requestId = current?.failure?.retryable ? current.requestId : installRequestId();
    activeInstalls.current.add(item.id);
    setInstalls(state => ({ ...state, [item.id]: { requestId, busy: true, failure: null, result: current?.result ?? null } }));
    try {
      const result = await request<InstallResult>(`/agent/skills/market/${encodeURIComponent(item.id)}/install`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ version: item.version, request_id: requestId }),
      });
      const manifests = result.manifest_paths ?? [];
      const directory = directoryLabel(result.directory || (manifests[0] ? manifestDirectory(manifests[0]) : ""));
      const paths = manifests.map(manifestDirectory).filter(Boolean);
      const installName = item.manifest_name || item.name;
      setAdditions(state => [...state, { name: installName, paths: paths.length ? paths : directory ? [directory] : [] }]);
      setInstalls(state => ({ ...state, [item.id]: { requestId, busy: false, failure: null, result } }));
      setNotice({ name: item.name, directory, manifest: manifests[0] ?? "", already: result.already_installed });
      await workspace.reload();
      setAdditions(state => state.filter(addition => addition.name !== installName));
    } catch (cause) {
      const failure = cause instanceof ApiError ? installFailure(cause.status, cause.detail) : installFailure(0);
      setInstalls(state => ({ ...state, [item.id]: { requestId, busy: false, failure, result: current?.result ?? null } }));
      if (failure.conflict) void workspace.reload();
      if (failure.refreshMarket) void market.reload();
    } finally { activeInstalls.current.delete(item.id); }
  }

  function clearFilters() {
    setFilters({ q: "", status: "" });
  }

  const refreshAll = useCallback(() => {
    void market.reload();
    void workspace.reload();
  }, [market, workspace]);

  const retryInstall = (item: MarketSkillSummary) => void install(item);
  const recoverInstall = (failure: InstallFailure) => {
    if (failure.refreshMarket) void market.reload();
    if (failure.conflict) void workspace.reload();
  };

  return <section className="skill-market-view" aria-label="Skill 市场">
    <div className="extension-toolbar skill-market-toolbar">
      <SearchInput id="extension-search-market" className="extension-search" label="搜索市场 Skill"
        placeholder="搜索名称或简介" value={filters.q}
        onChange={event => {
          const q = event.currentTarget.value;
          setFilters(state => ({ ...state, q }));
        }}
        onClear={() => setFilters(state => ({ ...state, q: "" }))} />
      {statusKnown && <fieldset className="extension-filters">
        <legend className="sr-only">安装状态</legend>
        <LayoutGroup>
          {marketStatusOptions.map(({ value, label }) => <label key={value}>
            <input className="sr-only" type="radio" name="extension-market-status" value={value}
              checked={filters.status === value} onChange={() => setFilters(state => ({ ...state, status: value as MarketStatus }))} />
            {filters.status === value && <Motion.span className="extension-filter-highlight" aria-hidden="true"
              layoutId={reducedMotion ? undefined : "extension-market-filter-selected"} transition={spring.selection} />}
            <span className="extension-filter-label">{label}{filters.status === value && <Check size={12} aria-hidden="true" />}</span>
          </label>)}
        </LayoutGroup>
      </fieldset>}
      <div className="extension-refresh-group">
        <button id="extension-refresh-market" className="icon-button extension-refresh" type="button" aria-label="刷新 Skill 市场"
          disabled={market.loading && !market.data} onClick={refreshAll}>
          <RefreshCw size={16} className={market.refreshing ? "spin" : undefined} aria-hidden="true" />
        </button>
        <span className="extension-refresh-status" role="status">{market.refreshing ? "正在刷新…" : ""}</span>
      </div>
    </div>
    {notice && <div className="extension-notice skill-market-notice" role="status">
      <span>{notice.already ? `「${notice.name}」已在工作区中，未创建新副本。` : `已把「${notice.name}」复制到工作区。`}</span>
      {notice.directory && <Link href={`/resources?path=${encodeURIComponent(notice.directory)}`}>{notice.directory}</Link>}
      {notice.manifest && <Link href={skillDetailHref(notice.manifest, returnTo)}>打开工作区副本</Link>}
    </div>}
    {!statusKnown && workspace.error && <div className="extension-error extension-stale-results skill-market-unknown" role="alert">
      <span>{workspace.error === "access" ? "暂时无法读取工作区 Skill，已安装状态未知。" : "暂时无法确认已安装状态。"}</span>
      {workspace.error !== "access" && <button className="secondary" type="button" onClick={() => void workspace.reload()}>重试</button>}
    </div>}
    {market.loading && !market.data ? <WorkspaceSkeleton /> : market.error && !market.data
      ? <div className="extension-empty extension-load-error">
        <p role="alert">{market.error === "access" ? "当前无权查看 Skill 市场。" : "无法加载 Skill 市场，请重试。"}</p>
        {market.error !== "access" && <button className="secondary" type="button" onClick={() => void market.reload()}>重试</button>}
      </div>
      : <>
        {market.error === "temporary" && <div className="extension-error extension-stale-results">
          <span role="alert">刷新失败，当前显示上次结果。</span>
          <button className="secondary" type="button" onClick={() => void market.reload()}>重试</button>
        </div>}
        <p role="status" className="extension-result-count">
          {visible.length} 个 Skill<span className="skill-market-note">市场版本与工作区副本分别维护，「工作区已有同名」不代表内容相同</span>
        </p>
        <div aria-busy={market.loading}>
          {visible.length ? <ul className="extension-list" aria-label="Skill 市场">
            {visible.map((item, position) => {
              const state = installs[item.id];
              const failure = state?.failure ?? null;
              const copies = installedCopies(item, index);
              const paths = copies.map(copy => copy.directory);
              const installed = copies.length > 0;
              const openCopy = copies.find(copy => copy.manifestPath);
              const titleId = `skill-market-title-${position}`;
              return <li key={item.id} className="extension-row skill-market-row">
                <span className="extension-symbol" aria-hidden="true"><Store size={20} /></span>
                <div className="extension-copy">
                  <button type="button" id={titleId} className="extension-row-title" onClick={() => void openDetail(item, titleId)}>{item.name}</button>
                  <span>{item.description || "暂无简介"}</span>
                  {failure && <div className="skill-market-error" role="alert">
                    <span>{failure.message}</span>
                    {failure.retryable && <button type="button" className="text-button" onClick={() => retryInstall(item)}>重试安装</button>}
                    {(failure.conflict || failure.refreshMarket) && <button type="button" className="text-button"
                      onClick={() => recoverInstall(failure)}>刷新状态</button>}
                  </div>}
                </div>
                <div className="extension-meta skill-market-meta">
                  {formatMarketVersion(item.version) && <span className="skill-market-version" title={`市场版本 ${formatMarketVersion(item.version)}`}>市场 {formatMarketVersion(item.version)}</span>}
                  <span className={installed ? "skill-market-tag" : `skill-market-tag skill-market-tag-muted${statusKnown ? "" : " skill-market-tag-unknown"}`}>
                    {installed ? "工作区已有同名" : statusKnown ? "未安装" : "安装状态未知"}</span>
                  {installed && <ul className="skill-market-paths" aria-label={`${item.name} 的工作区路径`}>
                    {paths.map(path => <li key={path}>
                      <Link href={`/resources?path=${encodeURIComponent(path)}`} title={path}>{path}</Link>
                    </li>)}
                  </ul>}
                </div>
                <div className="extension-row-action skill-market-action">
                    {installed && openCopy && <Link className="text-button skill-market-copy-link"
                      href={skillDetailHref(openCopy.manifestPath, returnTo)}
                      title={openCopy.directory ? `打开工作区副本：${openCopy.directory}` : "打开工作区副本"}>打开副本</Link>}
                    {!installed && <button type="button" className="secondary skill-market-install" disabled={state?.busy || (failure?.refreshMarket && market.refreshing)}
                    aria-label={`安装 ${item.name}`} onClick={() => void install(item)}>
                    {state?.busy ? <Loader2 size={15} className="spin" aria-hidden="true" /> : <Download size={15} aria-hidden="true" />}
                    {state?.busy ? "正在安装" : "安装"}
                  </button>}
                </div>
              </li>;
            })}
          </ul> : <div className="extension-empty">
            <p>{market.data?.length ? "没有符合条件的 Skill" : "市场暂时没有上架的 Skill"}</p>
            {hasMarketFilters(filters) && <button className="secondary" type="button" onClick={clearFilters}>清除筛选</button>}
          </div>}
        </div>
      </>}
    {detail && <Modal title={detail.item.name} onClose={closeDetail} wide restoreFocusSelector={`#${detail.titleId}`}>
      <div className="skill-market-detail">
        <p className="skill-market-detail-meta">
          {formatMarketVersion(detail.item.version) || "版本未知"}
          <span>{detail.data?.manifest_description || detail.item.description}</span>
        </p>
        {detail.loading ? <p role="status">正在加载 Skill 详情…</p> : detail.error
          ? <div className="extension-error"><span role="alert">{detail.error}</span>
            <button className="secondary" type="button" onClick={() => void openDetail(detail.item, detail.titleId)}>重试</button></div>
          : detail.data && <>
            <div className="skill-market-markdown"><ReactMarkdown skipHtml components={{
              img: ({ alt }) => <span>{alt || "图片"}</span>,
            }}>{detail.data.markdown || "该 Skill 暂无说明。"}</ReactMarkdown></div>
            {!!detail.data.files?.length && <details className="skill-market-files">
              <summary>附属文件 · {detail.data.files.length}</summary>
              <ul>{detail.data.files.map(file => <li key={file.path}>
                <span>{file.path}</span><small>{bytes(file.size)}</small>
              </li>)}</ul>
            </details>}
          </>}
      </div>
    </Modal>}
  </section>;
}

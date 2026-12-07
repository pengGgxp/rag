"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowUp, ChevronRight, Folder } from "lucide-react";
import { request } from "../../app/api";
import { Modal } from "../../app/modal";
import { moveSelectionFocus } from "../../components/ui/selection-list";
import {
  DESTINATION_AUTO_PAGES,
  destinationBlocker,
  destinationBlockerText,
  destinationCrumbs,
  destinationParent,
  initialDestinationLevel,
  loadDestinationLevel,
  type DestinationLevel,
  type DestinationMode,
  type DestinationPage,
} from "./resource-destination";

export type ResourceDestinationDialogProps = {
  mode: DestinationMode;
  /** 本次要移动或复制的资源路径，用于禁止选择自身及其后代。 */
  paths: string[];
  /** 打开弹窗时所在的目录，作为浏览器起点。 */
  initialPath: string;
  onClose: () => void;
  /** 确认后只交付目的地；是否关闭、如何执行与冲突处理由调用方决定。 */
  onConfirm: (destination: string) => void;
};

/** 目的地目录浏览的请求实现；单独抽出便于组件与纯逻辑共用同一套类型。 */
async function fetchDestinationPage(endpoint: string, signal: AbortSignal): Promise<DestinationPage> {
  return request<DestinationPage>(endpoint, { signal });
}

/**
 * 移动/复制目的地选择弹窗。
 *
 * 按层浏览资源目录，只展示子文件夹；当前所在文件夹就是候目的地，允许选择根目录。
 * 所选路径本身及其后代不能作为目的地，判断在确认前和展示提示时执行。续页严格
 * 跟随服务端实际分页方式，首屏可以在没有文件夹时自动再跟几页，之后由用户显式续页。
 *
 * Args:
 *     mode: ``copy`` 或 ``cut``，只影响文案。
 *     paths: 本次操作的资源路径。
 *     initialPath: 打开时所在的目录。
 *     onClose: 取消或关闭弹窗。
 *     onConfirm: 确认目的地后的回调。
 */
export function ResourceDestinationDialog({
  mode,
  paths,
  initialPath,
  onClose,
  onConfirm,
}: ResourceDestinationDialogProps) {
  const copy = mode === "copy";
  const [currentPath, setCurrentPath] = useState(initialPath);
  const [level, setLevel] = useState<DestinationLevel>(() => initialDestinationLevel(initialPath));
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const generation = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const confirmed = useRef(false);
  const currentCrumb = useRef<HTMLButtonElement>(null);
  const firstOption = useRef<HTMLButtonElement>(null);
  // 点击行进入子目录后该行会卸载；加载期间先把焦点放回当前位置，加载完成再进入列表。
  const focusFirstRow = useRef(false);

  // 切换目录或重试时整体重来：清空旧层，首屏最多自动跟几页，后续页交给显式续页。
  useEffect(() => {
    const token = ++generation.current;
    controller.current?.abort();
    const requestController = new AbortController();
    controller.current = requestController;
    const { signal } = requestController;
    const base = initialDestinationLevel(currentPath);
    setLevel(base);
    setLoading(true);
    setLoadingMore(false);
    setLoadError("");
    confirmed.current = false;
    void loadDestinationLevel(base, fetchDestinationPage, signal, {
      maxPages: DESTINATION_AUTO_PAGES,
      onPage: value => {
        if (signal.aborted || generation.current !== token) return;
        setLevel(value);
      },
    }).then(value => {
      if (signal.aborted || generation.current !== token) return;
      setLevel(value);
    }).catch(cause => {
      if (signal.aborted || generation.current !== token) return;
      // 首屏失败时当前目录是否可用未知；已经加载过页面后失败则保留内容，只提示重试。
      setLoadError(cause instanceof Error ? cause.message : "文件夹加载失败，请重试");
    }).finally(() => {
      if (!signal.aborted && generation.current === token) setLoading(false);
    });
    return () => {
      requestController.abort();
      if (generation.current === token) generation.current += 1;
    };
  }, [currentPath, reloadKey]);

  useEffect(() => () => { controller.current?.abort(); }, []);

  const ready = level.path === currentPath;
  const initialLoading = loading || !ready;
  const blocker = destinationBlocker(currentPath, paths);
  const crumbs = destinationCrumbs(currentPath);
  const folderRows = ready ? level.rows : [];

  useEffect(() => {
    if (!focusFirstRow.current) return;
    currentCrumb.current?.focus();
  }, [currentPath]);

  useEffect(() => {
    if (!focusFirstRow.current || !ready || loading) return;
    focusFirstRow.current = false;
    (firstOption.current ?? currentCrumb.current)?.focus();
  }, [currentPath, ready, loading, folderRows.length]);

  function navigate(nextPath: string, keepFocus = false) {
    if (nextPath === currentPath) return;
    confirmed.current = false;
    focusFirstRow.current = keepFocus;
    setCurrentPath(nextPath);
  }

  /** 重新加载当前层；续页游标失效时同样从第一页重来，避免反复使用坏位置。 */
  function reload() {
    setReloadKey(key => key + 1);
  }

  async function loadMore() {
    if (!ready || loading || loadingMore || loadError || !level.hasMore || !controller.current) return;
    const token = generation.current;
    const { signal } = controller.current;
    setLoadingMore(true);
    try {
      const value = await loadDestinationLevel(level, fetchDestinationPage, signal, {
        maxPages: DESTINATION_AUTO_PAGES,
        onPage: next => {
          if (!signal.aborted && generation.current === token) setLevel(next);
        },
      });
      if (!signal.aborted && generation.current === token) setLevel(value);
    } catch (cause) {
      if (signal.aborted || generation.current !== token) return;
      setLoadError(cause instanceof Error ? cause.message : "文件夹加载失败，请重试");
    } finally {
      if (!signal.aborted && generation.current === token) setLoadingMore(false);
    }
  }

  function confirm() {
    if (confirmed.current || initialLoading || !paths.length) return;
    if (loadError && level.mode === null) return;
    if (destinationBlocker(currentPath, paths)) return;
    confirmed.current = true;
    onConfirm(currentPath);
  }

  return <Modal
    title={copy ? "复制到" : "移动到"}
    subtitle={`${paths.length} 个项目 · 选择目标文件夹`}
    onClose={onClose}
    initialFocusSelector={'.workspace-breadcrumbs button[aria-current="location"]'}
  >
    <div className="resource-picker-v2">
      <div className="workspace-address-bar">
        <button type="button" className="icon-button" aria-label="返回上级文件夹" title="返回上级文件夹"
          disabled={!currentPath} onClick={() => navigate(destinationParent(currentPath))}>
          <ArrowUp size={18} aria-hidden="true" />
        </button>
        <div className="workspace-address">
          <nav className="workspace-breadcrumbs" aria-label="目标文件夹">
            {crumbs.map((crumb, index) => <span key={crumb.path}>
              <button type="button" aria-current={crumb.path === currentPath ? "location" : undefined}
                ref={crumb.path === currentPath ? currentCrumb : undefined}
                onClick={() => navigate(crumb.path)}>{crumb.name}</button>
              {index < crumbs.length - 1 && <ChevronRight size={14} aria-hidden="true" />}
            </span>)}
          </nav>
        </div>
      </div>
      {blocker && <div className="resource-browser-alert" role="status">
        <span>{destinationBlockerText(blocker, mode)}</span>
      </div>}
      {loadError && <div className="resource-browser-alert" role="alert">
        <span>{loadError}</span><button type="button" className="secondary" onClick={reload}>重试</button>
      </div>}
      <div className="resource-browser-results resource-rows" role="group" aria-label="子文件夹"
        aria-busy={initialLoading || loadingMore}
        onKeyDown={event => { moveSelectionFocus(event, "button:not(:disabled)"); }}>
        {initialLoading && <p className="panel-empty" role="status">正在加载文件夹…</p>}
        {!initialLoading && folderRows.map((row, index) => {
          const blocked = destinationBlocker(row.path, paths);
          return <button key={row.path} type="button" className="resource-row resource-item" data-destination-option
            ref={index === 0 ? firstOption : undefined}
            onClick={() => navigate(row.path, true)}>
            <span className="resource-item-open">
              <span className="workspace-file-icon"><Folder size={17} aria-hidden="true" /></span>
              <span className="resource-item-copy">
                <span className="resource-item-name">{row.name}</span>
                {blocked && <span className="resource-item-meta">{blocked === "selected"
                  ? `正在${copy ? "复制" : "移动"}的文件夹`
                  : `位于正在${copy ? "复制" : "移动"}的文件夹内`}</span>}
              </span>
            </span>
            <ChevronRight size={16} aria-hidden="true" />
          </button>;
        })}
        {!initialLoading && !loadError && !folderRows.length && <p className="panel-empty" role="status">
          {level.hasMore ? "本页没有子文件夹，可继续加载" : "这个文件夹里没有子文件夹"}
        </p>}
      </div>
      {(folderRows.length > 0 || (ready && level.hasMore)) && <div className="resource-browser-pagination">
        {folderRows.length > 0 && <span>{level.hasMore ? `已加载 ${folderRows.length} 个文件夹` : `${folderRows.length} 个文件夹`}</span>}
        {level.hasMore && !loadError && <button type="button" className="secondary" disabled={loadingMore}
          onClick={() => void loadMore()}>{loadingMore ? "正在加载…" : "加载更多文件夹"}</button>}
      </div>}
      <div className="modal-footer">
        <button type="button" className="secondary" data-destination-cancel onClick={onClose}>取消</button>
        <button type="button" className="primary" data-destination-confirm disabled={initialLoading || !paths.length || Boolean(blocker) || Boolean(loadError && level.mode === null)}
          onClick={confirm}>{copy ? "复制到这里" : "移动到这里"}</button>
      </div>
    </div>
  </Modal>;
}

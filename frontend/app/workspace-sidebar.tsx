"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { BookOpen, BookOpenCheck, Files, MessageSquare, Puzzle } from "lucide-react";
import { AccountButton, useAuth } from "./auth";
import { request } from "./api";
import type { WorkspaceScreen } from "./workspace-types";
import { UploadTaskEntry } from "./document-uploads";
import { SiteAnnouncementEntry } from "./site-announcement";
import { SuggestionEntry } from "./suggestion";
import { Dialog } from "../components/ui/dialog";
import { Tooltip } from "../components/ui/tooltip";

/**
 * 主工作台上下文面板的显式声明。
 *
 * 面板是否出现由壳体按 screen 声明，不通过 DOM 内容探测：业务模块只负责向
 * `.workspace-context-navigation` 这个 portal 宿主填充内容，面板的有无、
 * 列宽和主区占位都由壳体的声明决定。
 */
export type WorkspaceContextPane = {
  /** 面板的无障碍名称。 */
  label: string;
  /** 面板顶部的可见标题；省略时面板直接展示业务内容（如知识库局部导航）。 */
  heading?: string;
};

const destinations = [
  { mode: "chat", href: "/?chat=1", label: "知识问答", icon: MessageSquare },
  { mode: "catalog", href: "/knowledge", label: "知识库", icon: BookOpen },
  { mode: "files", href: "/resources", label: "我的资源", icon: Files },
  { mode: "extensions", href: "/extensions", label: "扩展", icon: Puzzle },
] as const;

/**
 * 工作台统一侧栏。
 *
 * 所有页面都渲染同一套图标导轨（品牌、产品导航、题目工作台、意见反馈与账户）；
 * 仅当壳体声明了上下文面板时，才在导轨右侧追加面板列并挂载业务 portal 内容。
 */
export function WorkspaceSidebar({ screen, pane, navigationTargetRef, onNavigate }: {
  screen: WorkspaceScreen;
  pane?: WorkspaceContextPane;
  navigationTargetRef?: (element: HTMLDivElement | null) => void;
  onNavigate: () => void;
}) {
  const mode = screen === "knowledge" ? "catalog" : screen;
  const { session } = useAuth();
  const [workbenchAvailable, setWorkbenchAvailable] = useState(false);
  const [versionOpen, setVersionOpen] = useState(false);
  useEffect(() => {
    let live = true;
    setWorkbenchAvailable(false);
    const refresh = () => { void request<{ available: boolean }>("/question-workbench")
      .then(value => { if (live) setWorkbenchAvailable(value.available); })
      .catch(() => { if (live) setWorkbenchAvailable(false); }); };
    refresh();
    window.addEventListener("focus", refresh);
    return () => { live = false; window.removeEventListener("focus", refresh); };
  }, [session.user.id]);
  return <>
    <aside className={`workspace-sidebar${pane ? "" : " workspace-sidebar-rail-only"}`}
      aria-label="工作空间导航">
      <div className="workspace-navigation-rail">
        <Tooltip content="知库" side="right">
          <Link className="workspace-rail-brand" href="/" aria-label="知库，进入对话" onClick={onNavigate}>
            <span className="brand-mark"><img src="/icon.svg" alt="" /></span>
          </Link>
        </Tooltip>
        <nav className="workspace-rail-navigation" aria-label="产品导航">
          {destinations.map(({ mode: itemMode, href, label, icon: Icon }) => (
            <Tooltip key={itemMode} content={label} side="right">
              <Link href={href} scroll={false} onClick={onNavigate}
                className="navigation-item workspace-rail-item"
                aria-label={label} aria-current={mode === itemMode ? "page" : undefined}>
                <Icon size={18} />
              </Link>
            </Tooltip>
          ))}
          {workbenchAvailable && <Tooltip content="题目工作台" side="right">
            <Link className="navigation-item workspace-rail-item" href="/question-workbench"
              target="_blank" rel="noreferrer" aria-label="题目工作台" onClick={onNavigate}>
              <BookOpenCheck size={18} />
            </Link>
          </Tooltip>}
        </nav>
        <div className="workspace-rail-spacer" />
        {/* 只有导轨的页面：公告与上传任务补紧凑入口，与意见反馈、账户并列常驻。
            有上下文面板时这两项仍留在面板底部，避免同页出现两套入口。 */}
        <div className="workspace-rail-utilities">
          {!pane && <>
            <SiteAnnouncementEntry compact onOpen={onNavigate} />
            <UploadTaskEntry compact onOpen={onNavigate} />
          </>}
          <SuggestionEntry compact onOpen={onNavigate} />
          <AccountButton />
        </div>
      </div>
      {pane && <section className="workspace-context-panel" aria-label={pane.label}>
        {pane.heading && <header className="workspace-context-header">
          <h2>{pane.heading}</h2>
        </header>}
        <div className="workspace-context-navigation" ref={navigationTargetRef} />
        <div className="sidebar-footer workspace-context-footer">
          {process.env.NEXT_PUBLIC_TEST_VERSION && <button type="button"
            className="test-environment-version"
            onClick={() => setVersionOpen(true)}>
            测试环境 · {process.env.NEXT_PUBLIC_TEST_VERSION} · {process.env.NEXT_PUBLIC_GIT_COMMIT?.slice(0, 7)}
          </button>}
          <SiteAnnouncementEntry onOpen={onNavigate} />
          <UploadTaskEntry onOpen={onNavigate} />
        </div>
      </section>}
    </aside>
    {versionOpen && <Dialog title="测试环境" onClose={() => setVersionOpen(false)}>
      <p>{process.env.NEXT_PUBLIC_TEST_VERSION}</p>
      <p style={{ overflowWrap: "anywhere" }}>{process.env.NEXT_PUBLIC_GIT_COMMIT}</p>
    </Dialog>}
  </>;
}

"use client";

import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";
import { BookOpen, BookOpenCheck, Files, MessageSquare, Puzzle } from "lucide-react";
import { AccountButton, useAuth } from "./auth";
import { request } from "./api";
import type { WorkspaceScreen } from "./workspace-types";
import { UploadTaskEntry } from "./document-uploads";
import { SiteAnnouncementEntry } from "./site-announcement";
import { SuggestionEntry } from "./suggestion";
import { Dialog } from "../components/ui/dialog";
import { Tooltip } from "../components/ui/tooltip";

const destinations = [
  { mode: "chat", href: "/?chat=1", label: "知识问答", icon: MessageSquare },
  { mode: "catalog", href: "/?catalog=1", label: "知识库", icon: BookOpen },
  { mode: "files", href: "/resources", label: "我的资源", icon: Files },
  { mode: "extensions", href: "/extensions", label: "扩展", icon: Puzzle },
] as const;

export function WorkspaceSidebar({ screen, children, onNavigate }: {
  screen: WorkspaceScreen;
  children: ReactNode;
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
  if (screen === "chat") {
    return <>
      <div className="chat-navigation-rail">
        <Tooltip content="知库" side="right">
          <Link className="chat-rail-brand" href="/" aria-label="知库，进入对话" onClick={onNavigate}>
            <span className="brand-mark"><img src="/icon.svg" alt="" /></span>
          </Link>
        </Tooltip>
        <nav className="chat-rail-navigation" aria-label="产品导航">
          {destinations.map(({ mode: itemMode, href, label, icon: Icon }) => (
            <Tooltip key={itemMode} content={label} side="right">
              <Link href={href} scroll={false} onClick={onNavigate}
                className="navigation-item chat-rail-item"
                aria-label={label} aria-current={mode === itemMode ? "page" : undefined}>
                <Icon size={18} />
              </Link>
            </Tooltip>
          ))}
          {workbenchAvailable && <Tooltip content="题目工作台" side="right">
            <Link className="navigation-item chat-rail-item" href="/question-workbench"
              target="_blank" rel="noreferrer" aria-label="题目工作台" onClick={onNavigate}>
              <BookOpenCheck size={18} />
            </Link>
          </Tooltip>}
        </nav>
        <div className="chat-rail-spacer" />
        <div className="chat-rail-utilities">
          <SuggestionEntry compact onOpen={onNavigate} />
          <AccountButton />
        </div>
      </div>
      <section className="chat-conversations-pane" aria-label="最近对话">
        <header className="chat-conversations-header">
          <h2>最近对话</h2>
        </header>
        {children}
        <div className="sidebar-footer chat-sidebar-footer">
          {process.env.NEXT_PUBLIC_TEST_VERSION && <button type="button"
            className="test-environment-version"
            onClick={() => setVersionOpen(true)}>
            测试环境 · {process.env.NEXT_PUBLIC_TEST_VERSION} · {process.env.NEXT_PUBLIC_GIT_COMMIT?.slice(0, 7)}
          </button>}
          <SiteAnnouncementEntry onOpen={onNavigate} />
          <UploadTaskEntry onOpen={onNavigate} />
        </div>
      </section>
      {versionOpen && <Dialog title="测试环境" onClose={() => setVersionOpen(false)}>
        <p>{process.env.NEXT_PUBLIC_TEST_VERSION}</p>
        <p style={{ overflowWrap: "anywhere" }}>{process.env.NEXT_PUBLIC_GIT_COMMIT}</p>
      </Dialog>}
    </>;
  }
  return <>
    <Link className="brand" href="/" onClick={onNavigate}>
      <span className="brand-mark"><img src="/icon.svg" alt="" /></span><span>知库</span>
    </Link>
    <nav className="primary-navigation" aria-label="产品导航">
      {destinations.map(({ mode: itemMode, href, label, icon: Icon }) => (
        <Link key={itemMode} href={href} scroll={false} onClick={onNavigate}
          className="navigation-item"
          aria-current={mode === itemMode ? "page" : undefined}>
          <Icon size={18} />{label}
        </Link>
      ))}
      {workbenchAvailable && <Link className="navigation-item" href="/question-workbench"
        target="_blank" rel="noreferrer" onClick={onNavigate}>
        <BookOpenCheck size={18} />题目工作台
      </Link>}
    </nav>
    {children}
    <div className="sidebar-footer">
      {process.env.NEXT_PUBLIC_TEST_VERSION && <button type="button"
        className="test-environment-version"
        onClick={() => setVersionOpen(true)}>
        测试环境 · {process.env.NEXT_PUBLIC_TEST_VERSION} · {process.env.NEXT_PUBLIC_GIT_COMMIT?.slice(0, 7)}
      </button>}
      <SuggestionEntry onOpen={onNavigate} /><SiteAnnouncementEntry onOpen={onNavigate} /><UploadTaskEntry onOpen={onNavigate} /><AccountButton />
    </div>
    {versionOpen && <Dialog title="测试环境" onClose={() => setVersionOpen(false)}>
      <p>{process.env.NEXT_PUBLIC_TEST_VERSION}</p>
      <p style={{ overflowWrap: "anywhere" }}>{process.env.NEXT_PUBLIC_GIT_COMMIT}</p>
    </Dialog>}
  </>;
}

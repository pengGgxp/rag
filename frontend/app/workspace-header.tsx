"use client";

import type { ReactNode } from "react";
import { Menu, PanelLeft } from "lucide-react";
import { Tooltip } from "../components/ui/tooltip";
import { Skeleton, SkeletonText } from "../components/ui/skeleton";
import { useUiStore } from "./ui-store";
import { SiteAnnouncementBanner } from "./site-announcement";

export function WorkspaceHeader({ title, context, actions, titleContent }: {
  title: string;
  titleContent?: ReactNode;
  context?: ReactNode;
  actions?: ReactNode;
}) {
  const openNavigation = useUiStore((state) => state.setSidebarOpen);
  return <><header className="workspace-header">
    <Tooltip content="打开导航">
      <button className="icon-button mobile-only" data-workspace-menu
        aria-label="打开导航" aria-haspopup="dialog"
        onClick={() => openNavigation(true)}><Menu size={19} aria-hidden="true" /></button>
    </Tooltip>
    <div className="workspace-header-title">
      {titleContent ?? <Tooltip content={title}><h1 tabIndex={0}>{title}</h1></Tooltip>}
      {context && <span className="workspace-header-context">{context}</span>}
    </div>
    {/* 中窄屏把上下文面板收进抽屉后，标题栏保留一个入口；宽屏由 CSS 隐藏。 */}
    <button className="icon-button workspace-pane-trigger" data-pane-trigger
      aria-label="打开当前区域导航" aria-haspopup="dialog"
      onClick={() => openNavigation(true)}><PanelLeft size={18} aria-hidden="true" /></button>
    {actions && <div className="workspace-header-actions">{actions}</div>}
  </header><SiteAnnouncementBanner /></>;
}

type WorkspaceSkeletonVariant = "list" | "cards" | "messages";

/**
 * 工作台区域级加载骨架。
 *
 * 三种形态各自贴合真实内容的排布：`list` 对应带图标 + 两行文本的行列列表；
 * `cards` 复用知识库卡片的 206px 卡高与三列栅格，`messages` 对应对话消息块。
 * 骨架块自身对辅助技术隐藏，加载状态由容器的 `aria-busy` 与一段 `role="status"`
 * 文本表达，避免标签与隐藏文本重复播报。
 *
 * Args:
 *   variant: 骨架形态，默认 `list`。
 *
 * Examples:
 *   <WorkspaceSkeleton variant="cards" />
 */
export function WorkspaceSkeleton({ variant = "list" }: { variant?: WorkspaceSkeletonVariant }) {
  return <div className={`workspace-skeleton workspace-skeleton-${variant}`} aria-busy="true">
    <span className="sr-only" role="status">正在加载</span>
    {variant === "cards" && Array.from({ length: 3 }, (_, index) => (
      <div className="workspace-skeleton-card" aria-hidden="true" key={index}>
        <Skeleton width={40} height={40} radius={8} />
        <SkeletonText lines={2} height={11} />
        <Skeleton width="38%" height={10} />
      </div>
    ))}
    {variant === "messages" && Array.from({ length: 3 }, (_, index) => (
      <div className={`workspace-skeleton-message${index === 2 ? " is-user" : ""}`} aria-hidden="true" key={index}>
        <SkeletonText lines={index === 0 ? 3 : 2} height={11} widths={["100%", "92%", "64%"]} />
      </div>
    ))}
    {variant === "list" && Array.from({ length: 5 }, (_, index) => (
      <div className="workspace-skeleton-row" aria-hidden="true" key={index}>
        <Skeleton width={36} height={40} radius={8} />
        <SkeletonText lines={2} height={10} widths={["42%", "26%"]} />
      </div>
    ))}
  </div>;
}

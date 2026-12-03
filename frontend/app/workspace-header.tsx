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
    <Tooltip content="鎵撳紑瀵艰埅">
      <button className="icon-button mobile-only" data-workspace-menu
        aria-label="鎵撳紑瀵艰埅" aria-haspopup="dialog"
        onClick={() => openNavigation(true)}><Menu size={19} /></button>
    </Tooltip>
    <div className="workspace-header-title">
      {titleContent ?? <Tooltip content={title}><h1 tabIndex={0}>{title}</h1></Tooltip>}
      {context && <span className="workspace-header-context">{context}</span>}
    </div>
    {/* 涓獎灞忎笂涓嬫枃闈㈡澘鏀惰繘鎶藉眽鍚庯紝鏍囬鏍忎繚鐣欎竴涓叆鍙ｏ紱瀹藉睆鐢?CSS 闅愯棌銆?*/}
    <button className="icon-button workspace-pane-trigger" data-pane-trigger
      aria-label="鎵撳紑褰撳墠鍖哄煙瀵艰埅" aria-haspopup="dialog"
      onClick={() => openNavigation(true)}><PanelLeft size={18} /></button>
    {actions && <div className="workspace-header-actions">{actions}</div>}
  </header><SiteAnnouncementBanner /></>;
}

type WorkspaceSkeletonVariant = "list" | "cards" | "messages";

/**
 * 宸ヤ綔鍙板尯鍩熺骇鍔犺浇楠ㄦ灦銆? *
 * 涓夌褰㈡€佸悇鑷创鍚堢湡瀹炲唴瀹圭殑鎺掑竷锛歚list` 瀵瑰簲甯﹀浘鏍?+ 涓よ鏂囨湰鐨勮鍒楄〃锛? * `cards` 澶嶇敤鐭ヨ瘑搴撳崱鐗囩殑 206px 鍗￠珮涓庝笁鍒楁爡鏍硷紝`messages` 瀵瑰簲瀵硅瘽娑堟伅鍧椼€? * 楠ㄦ灦鍧楄嚜韬杈呭姪鎶€鏈殣钘忥紝鍔犺浇鐘舵€佺敱瀹瑰櫒鐨?`aria-busy` 涓庝竴娈?`role="status"`
 * 鏂囨湰琛ㄨ揪锛岄伩鍏嶆爣绛句笌闅愯棌鏂囨湰閲嶅鎾姤銆? *
 * Args:
 *   variant: 楠ㄦ灦褰㈡€侊紝榛樿 `list`銆? *
 * Examples:
 *   <WorkspaceSkeleton variant="cards" />
 */
export function WorkspaceSkeleton({ variant = "list" }: { variant?: WorkspaceSkeletonVariant }) {
  return <div className={`workspace-skeleton workspace-skeleton-${variant}`} aria-busy="true">
    <span className="sr-only" role="status">姝ｅ湪鍔犺浇</span>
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

"use client";

import { useEffect, useRef } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { FileText, Plug, Plus } from "lucide-react";
import { LayoutGroup, motion } from "motion/react";
import { useMotionTokens, useShouldReduceMotion } from "@animate-ui/react/utils/motion";
import * as Tabs from "../../../components/ui/tabs";
import { WorkspaceHeader, WorkspaceSkeleton } from "../../../app/workspace-header";
import { SkillCatalogView } from "../../../app/extensions/skill-catalog-view";
import { SkillMarketView } from "../skill-market/skill-market-view";
import { extensionListHref, mcpHref, SKILL_MARKET_PATH } from "./list-state";
import { McpList } from "./mcp-list";
import { useExtensionLocation } from "./use-extension-location";

export type SkillView = "mine" | "market";

/** 未指定视图时读取兼容深链 `?view=market`；其余未知参数仍由扩展位置解析忽略。 */
function useSkillView(initialView?: SkillView): SkillView {
  const search = useSearchParams();
  if (initialView) return initialView;
  return search.get("view") === "market" ? "market" : "mine";
}

/**
 * 扩展页壳体：保留 Skills/MCP 外层标签，Skills 内再提供「我的 Skills」与「市场」两个视图。
 * 非法视图参数不落地址；市场使用独立真实路由，个人导入和编辑仍留在默认视图。
 */
export function ExtensionDirectory({ initialView, marketRoute = false }: { initialView?: SkillView; marketRoute?: boolean }) {
  const { location, setFilters, selectTab } = useExtensionLocation();
  const view = useSkillView(initialView);
  const { tab } = location;
  const market = view === "market";
  const returnTo = market ? SKILL_MARKET_PATH : extensionListHref(location);
  const skillImport = `/extensions/skills/new?returnTo=${encodeURIComponent(returnTo)}`;
  const reducedMotion = useShouldReduceMotion();
  const tokens = useMotionTokens();
  const mounted = useRef(false);
  const router = useRouter();
  useEffect(() => { mounted.current = true; }, []);

  const switchTab = (value: string) => {
    if (value !== "skills" && value !== "mcp") return;
    // 市场是独立路由，外层标签跨路径切换交给 Next 路由，避免改写非扩展列表地址。
    if (marketRoute) router.push(extensionListHref({ tab: value, q: "", status: "" }));
    else selectTab(value);
  };

  return <>
    <WorkspaceHeader title="扩展" context={market ? "Skill 市场" : undefined}
      actions={tab === "mcp" ? <Link className="primary skill-add" prefetch={false} href={mcpHref("new", returnTo)}>
        <Plus size={16} aria-hidden="true" />添加 MCP
      </Link> : market ? undefined : <Link className="primary skill-add" prefetch={false} href={skillImport}>
        <Plus size={16} aria-hidden="true" />添加 Skill
      </Link>} />
    <div className="workspace-body extension-page">
      <Tabs.Root className="extension-list-content" value={tab} activationMode="manual" onValueChange={switchTab}>
        <LayoutGroup>
          <Tabs.List className="extension-tabs" aria-label="扩展类型">
            <Tabs.Trigger value="skills"><FileText size={16} aria-hidden="true" />Skills
              {tab === "skills" && <motion.span className="extension-tab-indicator" aria-hidden="true"
                layoutId={reducedMotion ? undefined : "extension-tab-indicator"} transition={tokens.spring.selection} />}
            </Tabs.Trigger>
            <Tabs.Trigger value="mcp"><Plug size={16} aria-hidden="true" />MCP
              {tab === "mcp" && <motion.span className="extension-tab-indicator" aria-hidden="true"
                layoutId={reducedMotion ? undefined : "extension-tab-indicator"} transition={tokens.spring.selection} />}
            </Tabs.Trigger>
          </Tabs.List>
        </LayoutGroup>
        {(["skills", "mcp"] as const).map(value => <Tabs.Content key={value} value={value}
          className="extension-tabpanel" data-extension-panel={value}>
          {tab === value && <motion.div className="extension-panel-body"
            initial={mounted.current && !reducedMotion ? { opacity: 0, y: tokens.shift.handoff } : false}
            animate={{ opacity: 1, y: 0 }} transition={tokens.transition.fade}>
            {value === "skills" ? <>
              <SkillViewSwitch market={market} />
              {market
                ? <SkillMarketView returnTo={SKILL_MARKET_PATH} />
                : <SkillCatalogView filters={location} returnTo={returnTo} importHref={skillImport}
                  onFilter={patch => setFilters(value, patch)} />}
            </> : <McpList filters={location} returnTo={returnTo} onFilter={patch => setFilters(value, patch)} />}
          </motion.div>}
        </Tabs.Content>)}
      </Tabs.Root>
    </div>
  </>;
}

function SkillViewSwitch({ market }: { market: boolean }) {
  return <nav className="skill-view-switch" aria-label="Skill 视图">
    <Link href="/extensions" aria-current={market ? undefined : "page"}>我的 Skills</Link>
    <Link href={SKILL_MARKET_PATH} aria-current={market ? "page" : undefined}>Skill 市场</Link>
  </nav>;
}

/** 直接打开扩展页时仍等待客户端读取地址，保持现有骨架。 */
export function ExtensionDirectoryFallback() {
  return <><WorkspaceHeader title="扩展" />
    <div className="workspace-body extension-page"><div className="extension-list-content"><WorkspaceSkeleton /></div></div>
  </>;
}

"use client";

import { Suspense, useEffect, useRef } from "react";
import Link from "next/link";
import { FileText, Plug, Plus } from "lucide-react";
import { LayoutGroup, motion } from "motion/react";
import { useMotionTokens, useShouldReduceMotion } from "@animate-ui/react/utils/motion";
import * as Tabs from "../../components/ui/tabs";
import { extensionListHref, mcpHref } from "../../features/extensions/extension-list/list-state";
import { McpList } from "../../features/extensions/extension-list/mcp-list";
import { useExtensionLocation } from "../../features/extensions/extension-list/use-extension-location";
import { WorkspaceHeader, WorkspaceSkeleton } from "../workspace-header";
import { SkillCatalogView } from "./skill-catalog-view";

export default function ExtensionsPage() {
  return <Suspense fallback={<><WorkspaceHeader title="扩展" />
    <div className="workspace-body extension-page"><div className="extension-list-content"><WorkspaceSkeleton /></div></div>
  </>}><ExtensionDirectory /></Suspense>;
}

function ExtensionDirectory() {
  const { location, setFilters, selectTab } = useExtensionLocation();
  const { tab } = location;
  const returnTo = extensionListHref(location);
  const skillImport = `/extensions/skills/new?returnTo=${encodeURIComponent(returnTo)}`;
  const reducedMotion = useShouldReduceMotion();
  const tokens = useMotionTokens();
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; }, []);

  return <>
    <WorkspaceHeader title="扩展" actions={<Link className="primary skill-add" prefetch={false} href={tab === "mcp" ? mcpHref("new", returnTo) : skillImport}>
      <Plus size={16} aria-hidden="true" />{tab === "mcp" ? "添加 MCP" : "添加 Skill"}
    </Link>} />
    <div className="workspace-body extension-page">
      <Tabs.Root className="extension-list-content" value={tab} activationMode="manual"
        onValueChange={value => { if (value === "skills" || value === "mcp") selectTab(value); }}>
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
            {value === "skills"
              ? <SkillCatalogView filters={location} returnTo={returnTo} importHref={skillImport} onFilter={patch => setFilters(value, patch)} />
              : <McpList filters={location} returnTo={returnTo} onFilter={patch => setFilters(value, patch)} />}
          </motion.div>}
        </Tabs.Content>)}
      </Tabs.Root>
    </div>
  </>;
}

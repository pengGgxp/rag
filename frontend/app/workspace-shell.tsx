"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Dialog } from "../components/ui/dialog";
import { WorkspaceSidebar } from "./workspace-sidebar";
import { useUiStore } from "./ui-store";
import type { WorkspaceScreen } from "./workspace-types";
import { usePathname } from "next/navigation";
import { SiteAnnouncementProvider } from "./site-announcement";
import { SuggestionProvider } from "./suggestion";

const NavigationSlot = createContext<HTMLDivElement | null>(null);
type InspectorSlotValue = {
  target: HTMLDivElement | null;
  open: boolean;
  compact: boolean;
  setOpen: (open: boolean) => void;
};
const InspectorSlot = createContext<InspectorSlotValue | null>(null);

// Business modules own their navigation state; only its DOM is placed in the shared sidebar.
export function WorkspaceNavigation({ children }: { children: ReactNode }) {
  const target = useContext(NavigationSlot);
  return target ? createPortal(children, target) : null;
}

export function useWorkspaceInspector() {
  const value = useContext(InspectorSlot);
  if (!value) throw new Error("Workspace inspector must be used inside WorkspaceShell");
  return value;
}

export function WorkspaceInspector({ children }: { children: ReactNode }) {
  const { target } = useWorkspaceInspector();
  return target ? createPortal(children, target) : null;
}

export function WorkspaceShell({
  screen,
  children,
}: {
  screen: WorkspaceScreen;
  children: ReactNode;
}) {
  const sidebarOpen = useUiStore((state) => state.sidebarOpen);
  const setSidebarOpen = useUiStore((state) => state.setSidebarOpen);
  const [mobile, setMobile] = useState(false);
  const [target, setTarget] = useState<HTMLDivElement | null>(null);
  const [inspectorTarget, setInspectorTarget] = useState<HTMLDivElement | null>(null);
  const [compactInspector, setCompactInspector] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(screen === "chat");
  const pathname = usePathname();
  useEffect(() => { setSidebarOpen(false); }, [pathname, setSidebarOpen]);
  useEffect(() => {
    const query = window.matchMedia("(max-width: 700px)");
    const update = () => { setMobile(query.matches); setSidebarOpen(false); };
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, [setSidebarOpen]);
  useEffect(() => {
    const query = window.matchMedia("(max-width: 1100px)");
    const update = () => setCompactInspector(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  useEffect(() => {
    setInspectorOpen(screen === "chat" && !compactInspector);
  }, [screen, compactInspector]);
  const navigation = <WorkspaceSidebar screen={screen} onNavigate={() => setSidebarOpen(false)}>
    <div className="workspace-context-navigation" ref={setTarget} />
  </WorkspaceSidebar>;
  return <SiteAnnouncementProvider><SuggestionProvider>
    <NavigationSlot.Provider value={target}>
      <InspectorSlot.Provider value={{
        target: inspectorTarget,
        open: inspectorOpen,
        compact: compactInspector,
        setOpen: setInspectorOpen,
      }}>
        <div className={`workspace${screen === "chat" ? " workspace-chat" : ""}${screen === "chat" && inspectorOpen && !compactInspector ? " workspace-chat-inspector-open" : ""}`}>
          {!mobile && <aside className={`sidebar${screen === "chat" ? " chat-workspace-sidebar" : ""}`}
            aria-label="工作空间导航">{navigation}</aside>}
          <main className="main">{children}</main>
          {screen === "chat" && !compactInspector && (
            <aside className="workspace-inspector-host" aria-label="对话详情" hidden={!inspectorOpen}>
              <div className="workspace-inspector-target" ref={setInspectorTarget} />
            </aside>
          )}
        </div>
        {screen === "chat" && compactInspector && inspectorOpen && (
          <Dialog title="对话详情" fullScreen onClose={() => setInspectorOpen(false)}
            restoreFocusSelector="[data-chat-inspector-trigger]">
            <div className="workspace-inspector-mobile-target" ref={setInspectorTarget} />
          </Dialog>
        )}
        {mobile && sidebarOpen && <Dialog title="工作空间导航" sidePanel
          onClose={() => setSidebarOpen(false)} restoreFocusSelector="[data-workspace-menu]">
          <aside className={`sidebar${screen === "chat" ? " chat-workspace-sidebar" : ""}`}
            aria-label="工作空间导航">{navigation}</aside>
        </Dialog>}
      </InspectorSlot.Provider>
    </NavigationSlot.Provider>
  </SuggestionProvider></SiteAnnouncementProvider>;
}

"use client";

import { createContext, useContext, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Dialog } from "../components/ui/dialog";
import { WorkspaceSidebar, type WorkspaceContextPane } from "./workspace-sidebar";
import { useUiStore } from "./ui-store";
import type { WorkspaceScreen } from "./workspace-types";
import { usePathname } from "next/navigation";
import { SiteAnnouncementProvider } from "./site-announcement";
import { SuggestionProvider } from "./suggestion";

// 面板由壳体按 screen 显式声明：只有声明上下文面板的页面才多出一列。
// 知识库目录（catalog）用面板承载分类与标签筛选；我的资源、扩展与收银台没有局部上下文，只保留图标导轨，主区占满。
// 只有真正有「位置/集合」可导航的页面才声明面板。目录页是全部知识库的平铺视图，
// 没有下钻层级，声明空面板只会留下一整列空灰地面并挤压主区，因此不注册。
const CONTEXT_PANES: Partial<Record<WorkspaceScreen, WorkspaceContextPane>> = {
  chat: { label: "最近对话", heading: "最近对话" },
  knowledge: { label: "知识库导航" },
};

const NavigationSlot = createContext<HTMLDivElement | null>(null);
type InspectorMode = "text" | "preview";
type InspectorSlotValue = {
  target: HTMLDivElement | null;
  open: boolean;
  compact: boolean;
  width: number;
  mode: InspectorMode;
  setOpen: (open: boolean) => void;
  setMode: (mode: InspectorMode) => void;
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
  const pane = CONTEXT_PANES[screen];
  const [mobile, setMobile] = useState(false);
  const [target, setTarget] = useState<HTMLDivElement | null>(null);
  const [inspectorTarget, setInspectorTarget] = useState<HTMLDivElement | null>(null);
  const [compactInspector, setCompactInspector] = useState(false);
  const [compactPane, setCompactPane] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(screen === "chat");
  const [inspectorWidth, setInspectorWidth] = useState(336);
  const [inspectorMode, setInspectorMode] = useState<InspectorMode>("text");
  const resizeStart = useRef<{ pointerId: number; x: number; width: number } | null>(null);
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
  // 中窄屏把上下文面板收进抽屉：主区不再被固定的面板列挤压。
  useEffect(() => {
    const query = window.matchMedia("(max-width: 1024px)");
    const update = () => setCompactPane(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  useEffect(() => {
    setInspectorOpen(screen === "chat" && !compactInspector);
  }, [screen, compactInspector]);
  useEffect(() => {
    const key = "zhiku-chat-inspector-width-text";
    const saved = Number(window.localStorage.getItem(key));
    setInspectorWidth(Number.isFinite(saved) && saved >= 320 ? saved : 336);
  }, []);
  function inspectorWidthMaximum() {
    if (typeof window === "undefined") return 900;
    // 侧栏宽度 = 导轨（56）+ 上下文面板（256），即 --chat-sidebar-width 的桌面值。
    const sidebar = document.querySelector<HTMLElement>(".workspace-sidebar");
    const sidebarWidth = sidebar?.getBoundingClientRect().width ?? 312;
    return Math.round(Math.max(320, Math.min(window.innerWidth * 0.55, window.innerWidth - sidebarWidth - 420)));
  }
  function clampInspectorWidth(value: number) {
    const maximum = inspectorWidthMaximum();
    return Math.round(Math.max(320, Math.min(value, maximum)));
  }
  function saveInspectorWidth(value: number, mode = inspectorMode) {
    setInspectorWidth(value);
    window.localStorage.setItem(`zhiku-chat-inspector-width-${mode}`, String(value));
  }
  function changeInspectorMode(mode: InspectorMode) {
    setInspectorMode(mode);
    const fallback = mode === "preview" ? 560 : 336;
    const saved = Number(window.localStorage.getItem(`zhiku-chat-inspector-width-${mode}`));
    setInspectorWidth(clampInspectorWidth(Number.isFinite(saved) && saved >= 320 ? saved : fallback));
  }
  function resizeInspector(event: ReactPointerEvent<HTMLDivElement>) {
    const start = resizeStart.current;
    if (!start || start.pointerId !== event.pointerId) return;
    setInspectorWidth(clampInspectorWidth(start.width + start.x - event.clientX));
  }
  function finishInspectorResize(event: ReactPointerEvent<HTMLDivElement>) {
    const start = resizeStart.current;
    if (!start || start.pointerId !== event.pointerId) return;
    resizeStart.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
    const width = clampInspectorWidth(start.width + start.x - event.clientX);
    saveInspectorWidth(width);
  }
  function startInspectorResize(event: ReactPointerEvent<HTMLDivElement>) {
    if (compactInspector || !inspectorOpen) return;
    event.preventDefault();
    resizeStart.current = { pointerId: event.pointerId, x: event.clientX, width: inspectorWidth };
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function resetInspectorWidth() {
    const fallback = inspectorMode === "preview" ? 560 : 336;
    window.localStorage.removeItem(`zhiku-chat-inspector-width-${inspectorMode}`);
    setInspectorWidth(clampInspectorWidth(fallback));
  }
  function handleInspectorResizeKey(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) event.preventDefault();
    if (event.key === "ArrowLeft") saveInspectorWidth(clampInspectorWidth(inspectorWidth + 16));
    if (event.key === "ArrowRight") saveInspectorWidth(clampInspectorWidth(inspectorWidth - 16));
    if (event.key === "Home") saveInspectorWidth(320);
    if (event.key === "End") saveInspectorWidth(clampInspectorWidth(window.innerWidth));
  }
  const navigation = <WorkspaceSidebar screen={screen} pane={compactPane ? undefined : pane} onNavigate={() => setSidebarOpen(false)}
    navigationTargetRef={pane && !compactPane ? setTarget : undefined} />;
  return <SiteAnnouncementProvider><SuggestionProvider>
    <NavigationSlot.Provider value={target}>
      <InspectorSlot.Provider value={{
        target: inspectorTarget,
        open: inspectorOpen,
        compact: compactInspector,
        width: inspectorWidth,
        mode: inspectorMode,
        setOpen: setInspectorOpen,
        setMode: changeInspectorMode,
      }}>
        <div className={`workspace${pane && !compactPane ? " workspace-with-context-pane" : ""}${pane && compactPane ? " workspace-pane-compact" : ""}${screen === "chat" ? " workspace-chat" : ""}${screen === "chat" && inspectorOpen && !compactInspector ? " workspace-chat-inspector-open" : ""}`}
          style={screen === "chat" ? { "--chat-inspector-width": `${inspectorWidth}px` } as CSSProperties : undefined}>
          {!mobile && navigation}
          <main className="main">{children}</main>
          {screen === "chat" && !compactInspector && (
            <aside className="workspace-inspector-host" aria-label="对话详情" hidden={!inspectorOpen}>
              <div className="workspace-inspector-resizer" role="separator" aria-orientation="vertical"
                aria-label="调整右侧栏宽度" aria-valuemin={320} aria-valuemax={inspectorWidthMaximum()}
                aria-valuenow={inspectorWidth} tabIndex={0} onPointerDown={startInspectorResize}
                onPointerMove={resizeInspector} onPointerUp={finishInspectorResize} onPointerCancel={finishInspectorResize}
                onDoubleClick={resetInspectorWidth} onKeyDown={handleInspectorResizeKey} />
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
          {navigation}
        </Dialog>}
        {/* 中窄屏：上下文面板收进侧抽屉，主区不再被固定面板列占宽。 */}
        {!mobile && compactPane && pane && sidebarOpen && <Dialog title={pane.label} sidePanel
          onClose={() => setSidebarOpen(false)} restoreFocusSelector="[data-workspace-menu]">
          <WorkspaceSidebar screen={screen} pane={pane} onNavigate={() => setSidebarOpen(false)}
            navigationTargetRef={setTarget} />
        </Dialog>}
      </InspectorSlot.Provider>
    </NavigationSlot.Provider>
  </SuggestionProvider></SiteAnnouncementProvider>;
}

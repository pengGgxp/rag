"use client";

import { useRef, useSyncExternalStore } from "react";
import { useSearchParams } from "next/navigation";
import {
  extensionListHref, readExtensionLocation, switchExtensionTab,
  type ExtensionFilterMemory, type ExtensionFilters, type ExtensionLocation, type ExtensionTab,
} from "./list-state";

const locationChange = "rag:extension-location";

function subscribe(onChange: () => void) {
  window.addEventListener(locationChange, onChange);
  window.addEventListener("popstate", onChange);
  return () => {
    window.removeEventListener(locationChange, onChange);
    window.removeEventListener("popstate", onChange);
  };
}

function currentSearch() { return window.location.search.slice(1); }

function writeLocation(location: ExtensionLocation, method: "pushState" | "replaceState") {
  const href = extensionListHref(location) + window.location.hash;
  if (href === window.location.pathname + window.location.search + window.location.hash) return;
  // 使用 Next 支持的原生历史 API：不重新请求路由，也没有延迟的 URL 写入。
  window.history[method](null, "", href);
  window.dispatchEvent(new Event(locationChange));
}

export function useExtensionLocation() {
  const nextSearch = useSearchParams().toString();
  // Next 的路由更新仍能触发渲染，但客户端快照始终读此刻真实的地址栏。
  const search = useSyncExternalStore(subscribe, currentSearch, () => nextSearch);
  const location = readExtensionLocation(search);
  const memory = useRef<ExtensionFilterMemory>({});

  function setFilters(tab: ExtensionTab, patch: Partial<ExtensionFilters>) {
    if (window.location.pathname !== "/extensions") return;
    const current = readExtensionLocation(currentSearch());
    // 页签已切走时，不让旧输入框迟到的 compositionend 改写新页签。
    if (current.tab !== tab) return;
    const next = { ...current, ...patch };
    memory.current[tab] = { q: next.q, status: next.status };
    writeLocation(next, "replaceState");
  }

  function selectTab(tab: ExtensionTab) {
    const current = readExtensionLocation(currentSearch());
    if (current.tab === tab) return;
    const selected = switchExtensionTab(current, tab, memory.current);
    memory.current = selected.memory;
    writeLocation(selected.location, "pushState");
  }

  return { location, setFilters, selectTab };
}

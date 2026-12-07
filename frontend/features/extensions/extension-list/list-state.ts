export const statusOptions = {
  skills: [
    { value: "", label: "全部" },
    { value: "installed", label: "已安装" },
    { value: "available", label: "未安装" },
  ],
  mcp: [
    { value: "", label: "全部" },
    { value: "enabled", label: "已启用" },
    { value: "disabled", label: "已停用" },
  ],
} as const;

export type ExtensionTab = keyof typeof statusOptions;
export type ExtensionFilters = { q: string; status: string };
export type ExtensionLocation = ExtensionFilters & { tab: ExtensionTab };
export type ExtensionFilterMemory = Partial<Record<ExtensionTab, ExtensionFilters>>;

function normalizeStatus(tab: ExtensionTab, status: string) {
  return statusOptions[tab].some(option => option.value === status) ? status : "";
}

export function readExtensionLocation(search: string): ExtensionLocation {
  const params = new URLSearchParams(search);
  const tab = params.get("tab") === "mcp" ? "mcp" : "skills";
  return { tab, q: params.get("q") ?? "", status: normalizeStatus(tab, params.get("status") ?? "") };
}

export function extensionListHref({ tab, q, status }: ExtensionLocation) {
  const params = new URLSearchParams();
  if (tab === "mcp") params.set("tab", tab);
  if (q) params.set("q", q);
  const valid = normalizeStatus(tab, status);
  if (valid) params.set("status", valid);
  return params.size ? `/extensions?${params}` : "/extensions";
}

export function switchExtensionTab(current: ExtensionLocation, tab: ExtensionTab, memory: ExtensionFilterMemory) {
  if (current.tab === tab) return { location: current, memory };
  return {
    location: { tab, q: memory[tab]?.q ?? "", status: memory[tab]?.status ?? "" },
    memory: { ...memory, [current.tab]: { q: current.q, status: current.status } },
  };
}

export function mcpHref(id: string, returnTo: string) {
  return `/extensions/mcp/${encodeURIComponent(id)}?returnTo=${encodeURIComponent(returnTo)}`;
}

export function mcpStatus(item: { enabled: boolean }) {
  return item.enabled ? "enabled" : "disabled";
}

export function filterMcp<T extends { name: string; url: string; enabled: boolean }>(items: T[], { q, status }: ExtensionFilters) {
  const query = q.trim().toLocaleLowerCase();
  return items.filter(item => (!status || mcpStatus(item) === status)
    && `${item.name} ${item.url}`.toLocaleLowerCase().includes(query));
}

export function hasExtensionFilters({ q, status }: ExtensionFilters) {
  return Boolean(q || status);
}

export type ExtensionLoadError = "access" | "temporary" | "other";
export type ExtensionLoadState<T> = { data: T | null; loading: boolean; error: ExtensionLoadError | null };

export function extensionLoadFailed<T>(previous: ExtensionLoadState<T>, error: ExtensionLoadError): ExtensionLoadState<T> {
  return { data: error === "temporary" ? previous.data : null, loading: false, error };
}

export function extensionResultsState(loading: boolean, error: ExtensionLoadError | null, total: number, visible: number) {
  if (loading) return "loading";
  if (error) return "error";
  if (!total) return "empty";
  return visible ? "results" : "no-results";
}

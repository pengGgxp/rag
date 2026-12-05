const mcpList = "/extensions?tab=mcp";

export function normalizeMcpReturnTo(value: string | null): string {
  // 外层 returnTo 已由 useSearchParams 解码；这里只读取列表自身的查询参数。
  const search = value?.match(/^\/extensions\?([^#]*)/)?.[1];
  if (search === undefined) return mcpList;
  const params = new URLSearchParams(search);
  const tabs = params.getAll("tab");
  if (tabs.length !== 1 || tabs[0] !== "mcp") return mcpList;

  const clean = new URLSearchParams({ tab: "mcp" });
  const query = params.get("q");
  const status = params.get("status");
  if (query) clean.set("q", query);
  if (status === "enabled" || status === "disabled") clean.set("status", status);
  return `/extensions?${clean}`;
}

export function mcpDetailHref(id: string, returnTo: string, discoveryFailed = false): string {
  const params = new URLSearchParams();
  if (discoveryFailed) params.set("discovery", "failed");
  if (returnTo !== mcpList) params.set("returnTo", returnTo);
  return `/extensions/mcp/${encodeURIComponent(id)}${params.size ? `?${params}` : ""}`;
}

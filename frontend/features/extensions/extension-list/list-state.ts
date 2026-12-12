export type ExtensionTab = "skills" | "mcp" | "plugins";
export type ExtensionFilters = { q: string; status: string };
export type ExtensionLocation = ExtensionFilters & { tab: ExtensionTab };
export type ExtensionFilterMemory = Partial<Record<ExtensionTab, ExtensionFilters>>;

/** MCP 仍按连接启停筛选；Skill 列表直接对应工作区清单，没有安装状态。 */
export const mcpStatusOptions = [
  { value: "", label: "全部" },
  { value: "enabled", label: "已启用" },
  { value: "disabled", label: "已停用" },
  { value: "pending", label: "待配置" },
] as const;

function normalizeStatus(tab: ExtensionTab, status: string) {
  return tab === "mcp" && mcpStatusOptions.some(option => option.value === status) ? status : "";
}

export function readExtensionLocation(search: string): ExtensionLocation {
  const params = new URLSearchParams(search);
  const selected = params.get("tab");
  const tab = selected === "mcp" || selected === "plugins" ? selected : "skills";
  return { tab, q: params.get("q") ?? "", status: normalizeStatus(tab, params.get("status") ?? "") };
}

export function extensionListHref({ tab, q, status }: ExtensionLocation) {
  const params = new URLSearchParams();
  if (tab !== "skills") params.set("tab", tab);
  if (q) params.set("q", q);
  const valid = normalizeStatus(tab, status);
  if (valid) params.set("status", valid);
  return params.size ? `/extensions?${params}` : "/extensions";
}

/** 文档化的直达地址重定向到统一列表，并保留目标标签自己支持的筛选。 */
export function extensionListRedirectHref(tab: ExtensionTab, search: string) {
  const params = new URLSearchParams(search);
  params.set("tab", tab);
  return extensionListHref(readExtensionLocation(`?${params}`));
}

export function switchExtensionTab(current: ExtensionLocation, tab: ExtensionTab, memory: ExtensionFilterMemory) {
  if (current.tab === tab) return { location: current, memory };
  const saved = memory[tab];
  return {
    location: { tab, q: saved?.q ?? "", status: normalizeStatus(tab, saved?.status ?? "") },
    memory: { ...memory, [current.tab]: { q: current.q, status: current.status } },
  };
}

export function mcpHref(id: string, returnTo: string) {
  return `/extensions/mcp/${encodeURIComponent(id)}?returnTo=${encodeURIComponent(returnTo)}`;
}

/**
 * 连接状态只从现有字段推导：启用优先；从未成功发现过工具（last_checked_at 为
 * null）显示“待配置”；其余保持“已停用”。不改变授权或启停规则。
 */
export function mcpStatus(item: { enabled: boolean; last_checked_at?: string | null }) {
  if (!item.enabled && item.last_checked_at === null) return "pending";
  return item.enabled ? "enabled" : "disabled";
}

export function filterMcp<T extends { name: string; url: string; enabled: boolean; last_checked_at?: string | null }>(items: T[], { q, status }: ExtensionFilters) {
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

export type SkillDetailAction = "view" | "edit" | "delete";

/** 兼容旧 UUID 详情链接：uninstall 等价于现在的删除。 */
export function skillAction(value: string | null): SkillDetailAction | null {
  if (value === "edit") return "edit";
  if (value === "view") return "view";
  if (value === "delete" || value === "uninstall") return "delete";
  return null;
}

export const SKILL_MARKET_PATH = "/extensions/skills/market";

/** 详情页的返回地址只接受站内扩展页（含市场），避免被外部链接带到其他位置。 */
export function extensionReturnTo(value: string | null) {
  return value && (value === SKILL_MARKET_PATH || /^\/extensions(?:\?|$)/.test(value)) ? value : "/extensions";
}

/**
 * 详情页按真实来源命名返回入口，不再使用已下线的“Skill 仓库”称呼。
 * 市场名以拉丁字母开头，单独补空格符合中英混排习惯。
 */
export function skillBackLabel(returnTo: string) {
  return returnTo === SKILL_MARKET_PATH ? "返回 Skill 市场" : "返回我的 Skills";
}

/** 新列表以真实清单路径定位详情；读回 UUID 后沿用现有编辑、文件与删除接口。 */
export function skillDetailHref(manifestPath: string, returnTo: string, action?: Exclude<SkillDetailAction, "view">) {
  const params = new URLSearchParams({ path: manifestPath });
  if (action) params.set("action", action);
  params.set("returnTo", returnTo);
  return `/extensions/skills/workspace?${params}`;
}

export function readWorkspaceSkillSearch(search: string) {
  const params = new URLSearchParams(search);
  return {
    path: params.get("path") ?? "",
    action: skillAction(params.get("action")),
    returnTo: extensionReturnTo(params.get("returnTo")),
  };
}

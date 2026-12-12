import { redirect } from "next/navigation";
import { extensionListRedirectHref } from "../../../features/extensions/extension-list/list-state";

type SearchParams = Record<string, string | string[] | undefined>;

function searchOf(params: SearchParams) {
  const search = new URLSearchParams();
  for (const key of ["q", "status"] as const) {
    const value = params[key];
    if (typeof value === "string" && value) search.set(key, value);
  }
  const query = search.toString();
  return query ? `?${query}` : "";
}

/** 兼容直接打开 MCP 列表的地址；实际列表仍由 `/extensions?tab=mcp` 统一维护选中态。 */
export default async function McpListPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  redirect(extensionListRedirectHref("mcp", searchOf(await searchParams)));
}

"use client";

import Link from "next/link";
import { ChevronRight, Plug } from "lucide-react";
import { request } from "../../../app/api";
import type { MCPConnection } from "../../../app/extensions/extension-data";
import { useExtensionList } from "./use-extension-list";
import { ExtensionResults, ExtensionToolbar } from "./list-controls";
import { filterMcp, mcpHref, mcpStatus, type ExtensionFilters } from "./list-state";

const loadConnections = (signal: AbortSignal) => request<MCPConnection[]>("/agent/mcp", { signal, cache: "no-store" });
const statusLabel = { enabled: "已启用", disabled: "已停用", pending: "待配置" } as const;

export function McpList({ filters, returnTo, onFilter }: {
  filters: ExtensionFilters;
  returnTo: string;
  onFilter: (patch: Partial<ExtensionFilters>) => void;
}) {
  const resource = useExtensionList(loadConnections);
  const connections = resource.data ?? [];
  const items = filterMcp(connections, filters);
  const reload = () => void resource.reload();

  return <>
    <ExtensionToolbar tab="mcp" filters={filters} onFilter={onFilter} refreshing={resource.refreshing}
      refreshBlocked={resource.loading || resource.error === "access"} onRefresh={reload} />
    <ExtensionResults tab="mcp" filters={filters} loading={resource.loading} error={resource.error} hasSnapshot={resource.data !== null}
      total={connections.length} visible={items.length} retry={reload} clearFilters={() => onFilter({ q: "", status: "" })}
      addAction={<Link className="secondary" href={mcpHref("new", returnTo)}>添加 MCP</Link>}>
      <ul className="extension-list" role="list" aria-label="MCP 连接">
        {items.map(item => <li key={item.id}>
          <Link className="extension-row extension-mcp-row" href={mcpHref(item.id, returnTo)} prefetch={false}>
            <span className="extension-symbol"><Plug size={20} aria-hidden="true" /></span>
            <span className="extension-copy"><strong>{item.name}</strong><span>{item.allowed_tools.length} 个工具已授权</span></span>
            <span className="extension-meta" data-status={mcpStatus(item)}>{statusLabel[mcpStatus(item)]}</span>
            <ChevronRight size={16} aria-hidden="true" />
          </Link>
        </li>)}
      </ul>
    </ExtensionResults>
  </>;
}

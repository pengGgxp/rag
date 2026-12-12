"use client";

import Link from "next/link";
import { ChevronRight, Package } from "lucide-react";
import { request } from "../../../app/api";
import { ExtensionResults, ExtensionToolbar } from "../extension-list/list-controls";
import type { ExtensionFilters } from "../extension-list/list-state";
import { useExtensionList } from "../extension-list/use-extension-list";
import { PLUGINS_API } from "./plugin-api";
import { PluginDetail } from "./plugin-detail";
import { PluginImport } from "./plugin-import";
import { pluginStatus, type Plugin } from "./plugin-state";
import "./plugins.css";

const loadPlugins = async (signal: AbortSignal) => (await request<{ items: Plugin[] }>(PLUGINS_API, { signal, cache: "no-store" })).items;

export function PluginDirectory({ id, filters, listHref, onFilter, onSelect, adding, onAdd, restoreFocusSelector, onCloseAdd }: {
  id?: string; filters: ExtensionFilters; listHref: string;
  onFilter: (patch: Partial<ExtensionFilters>) => void; onSelect: (id: string, replace?: boolean) => void;
  adding: boolean; onAdd: (trigger: HTMLElement) => void; restoreFocusSelector: string; onCloseAdd: () => void;
}) {
  const resource = useExtensionList(loadPlugins);
  if (id) return <PluginDetail key={id} id={id} listHref={listHref} onBack={() => onSelect("", true)}
    onRemove={() => { onSelect("", true); void resource.reload(); }} />;

  const all = resource.data ?? [];
  const query = filters.q.trim().toLocaleLowerCase();
  const plugins = all.filter(plugin => `${plugin.manifest.name} ${plugin.manifest.description} ${plugin.manifest.id}`.toLocaleLowerCase().includes(query));
  const reload = () => void resource.reload();

  return <>
    <ExtensionToolbar tab="plugins" filters={filters} onFilter={onFilter} refreshing={resource.refreshing}
      refreshBlocked={resource.loading || resource.error === "access"} onRefresh={reload} />
    <ExtensionResults tab="plugins" filters={filters} loading={resource.loading} error={resource.error}
      hasSnapshot={resource.data !== null} total={all.length} visible={plugins.length} retry={reload} clearFilters={() => onFilter({ q: "" })}
      addAction={<button id="add-plugin-empty" className="secondary" type="button" onClick={event => onAdd(event.currentTarget)}>添加插件</button>}>
      <ul className="extension-list" aria-label="插件">
        {plugins.map(plugin => <li key={plugin.id}>
          <Link className="extension-row extension-mcp-row" href={`${listHref}&plugin=${encodeURIComponent(plugin.id)}`} prefetch={false}
            onClick={event => {
              if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
              event.preventDefault(); onSelect(plugin.id);
            }}>
            <span className="extension-symbol"><Package size={20} aria-hidden="true" /></span>
            <span className="extension-copy"><strong>{plugin.manifest.name}</strong><span>{plugin.manifest.description || plugin.manifest.id}</span></span>
            <span className="extension-meta">{pluginStatus[plugin.status]}</span>
            <ChevronRight size={16} aria-hidden="true" />
          </Link>
        </li>)}
      </ul>
    </ExtensionResults>
    {adding && <PluginImport onClose={onCloseAdd}
      restoreFocusSelector={restoreFocusSelector}
      onInstall={plugin => { onCloseAdd(); onSelect(plugin.id); reload(); }} />}
  </>;
}

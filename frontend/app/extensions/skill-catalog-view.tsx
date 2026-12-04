"use client";
import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Check, ChevronRight, Download, FileText, FolderOpen, Loader2, MoreHorizontal, Pencil, Plus, Trash2 } from "lucide-react";
import { ExtensionResults, ExtensionToolbar } from "../../features/extensions/extension-list/list-controls";
import type { ExtensionFilters } from "../../features/extensions/extension-list/list-state";
import { Motion, springPress } from "../../components/ui/motion";
import { moveSelectionFocus, SelectionHighlight, SelectionHighlightItem } from "../../components/ui/selection-list";
import { Tooltip } from "../../components/ui/tooltip";
import { extensionAccessDenied, useExtensionList } from "../../features/extensions/extension-list/use-extension-list";
import { skillCatalog, filterSkills, type SkillSummary, type CatalogSkill } from "./skill-catalog";
import { downloadFile, request } from "../api";
import { Modal } from "../modal";

async function loadSkills(signal: AbortSignal) {
  const fetchSource = (path: string) => request<SkillSummary[]>(path, { signal, cache: "no-store" })
    .then(value => ({ ok: true as const, value }), (error: unknown) => {
      if (extensionAccessDenied(error)) throw error;
      return { ok: false as const, error };
    });
  // 两份数据一起替换；任何一方失权都立即清空，不等待另一方完成。
  const [own, packages] = await Promise.all([fetchSource("/agent/skills"), fetchSource("/agent/skills/platform")]);
  if (!own.ok) throw own.error;
  if (!packages.ok) throw packages.error;
  return skillCatalog(packages.value, own.value);
}

export function SkillCatalogView({ filters, returnTo, importHref, onFilter }: {
  filters: ExtensionFilters;
  returnTo: string;
  importHref: string;
  onFilter: (patch: Partial<ExtensionFilters>) => void;
}) {
  const router = useRouter();
  const canWrite = true;
  const [installing, setInstalling] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [feedback, setFeedback] = useState({ error: "", message: "" });
  const [menu, setMenu] = useState<{ item: CatalogSkill; anchor: HTMLButtonElement } | null>(null);
  const [highlightedAction, setHighlightedAction] = useState<string | null>("view");
  const [locations, setLocations] = useState<{ item: CatalogSkill; action: "view" | "edit" | "uninstall" | "locate" } | null>(null);
  const { data, loading, error, refreshing, reload } = useExtensionList(loadSkills);
  const catalog = data ?? [];
  const items = filterSkills(catalog, filters.q, filters.status);
  const refresh = () => { if (!installing) void reload(); };
  const href = (id: string, platform = false, action = "view") => `/extensions/skills/${id}?${platform ? "platform=1&" : ""}${action !== "view" ? `action=${action}&` : ""}returnTo=${encodeURIComponent(returnTo)}`;
  function open(item: CatalogSkill, action: "view" | "edit" | "uninstall" | "locate") {
    setMenu(null);
    if (item.installations.length > 1) { setLocations({ item, action }); return; }
    const current = item.installations[0];
    router.push(action === "locate" && current ? `/resources?path=${encodeURIComponent(current.directory || "")}` : href(current?.id || item.packageId!, !current, action));
  }
  async function install(item: CatalogSkill) {
    if (installing || !item.packageId) return;
    setInstalling(item.key); setFeedback({ error: "", message: "" });
    try {
      await request(`/agent/skills/platform/${item.packageId}/install`, { method: "POST", headers: { "X-Request-ID": crypto.randomUUID() } });
      await reload(); setFeedback({ error: "", message: `已安装 ${item.name}` });
    } catch (cause) { setFeedback({ error: cause instanceof Error ? cause.message : "安装失败，请重试", message: "" }); }
    finally { setInstalling(null); }
  }
  async function download(item: CatalogSkill) {
    if (!item.packageId || downloading) return;
    setDownloading(true); setFeedback({ error: "", message: "" });
    try { await downloadFile(`/agent/skills/platform/${item.packageId}/download`, `${item.name}.zip`); setMenu(null); }
    catch (cause) { setMenu(null); setFeedback({ error: cause instanceof Error ? cause.message : "下载失败，请重试", message: "" }); }
    finally { setDownloading(false); }
  }
  return <>
    <ExtensionToolbar tab="skills" filters={filters} onFilter={onFilter} refreshing={refreshing}
      refreshBlocked={loading || !!installing || error === "access"} onRefresh={refresh} />
    {feedback.error && <p role="alert" className="extension-error skill-catalog-feedback">{feedback.error}<button className="secondary" onClick={() => setFeedback({ error: "", message: "" })}>关闭提示</button></p>}
    {feedback.message && <p role="status" className="skill-catalog-feedback">{feedback.message}</p>}
    <ExtensionResults tab="skills" filters={filters} loading={loading} error={error} hasSnapshot={data !== null} total={catalog.length} visible={items.length}
      retry={refresh} clearFilters={() => onFilter({ q: "", status: "" })}
      addAction={<Link className="secondary" href={importHref}>添加 Skill</Link>}>
      <ul className="extension-list" role="list" aria-label="Skills">{items.map(item => <li className="extension-row extension-skill-row" key={item.key}>
        <span className="extension-symbol"><FileText size={20} aria-hidden="true" /></span>
        <div className="extension-copy">
          <button className="extension-row-title" onClick={() => open(item, "view")}>{item.name}</button>
          <span>{item.description || (item.needsRepair ? "打开后编辑 SKILL.md" : "暂无简介")}</span>
        </div>
        <div className="extension-meta" data-status={item.installations.length ? "installed" : "available"}>
          <span>{item.installations.length ? <><Check size={13} aria-hidden="true" />已安装{item.installations.length > 1 ? ` · ${item.installations.length} 个位置` : ""}</> : "未安装"}</span>
          {item.needsRepair && <span className="extension-repair">需要修复</span>}
        </div>
        {item.installations.length ? <Tooltip content="更多操作"><Motion.button
          type="button"
          id={`skill-more-${item.installations[0].id}`}
          className="icon-button extension-row-action skill-more-trigger"
          aria-label={`${item.name} 的更多操作`}
          aria-haspopup="dialog"
          aria-expanded={menu?.item.key === item.key}
          onClick={event => {
            if (downloading) return;
            const anchor = event.currentTarget;
            setHighlightedAction("view");
            setMenu(current => current?.anchor === anchor ? null : { item, anchor });
          }}
          {...springPress}
        ><MoreHorizontal size={16} aria-hidden="true" /></Motion.button></Tooltip>
          : <button className="secondary extension-row-action extension-install" aria-label={`安装 ${item.name}`} title={canWrite ? "安装到我的资源" : "当前账号无权安装"} disabled={!canWrite || !!installing} onClick={() => void install(item)}>{installing === item.key ? <Loader2 size={16} className="spin" aria-hidden="true" /> : <Plus size={16} aria-hidden="true" />}{installing === item.key ? "安装中" : "安装"}</button>}
      </li>)}</ul>
    </ExtensionResults>
    {data !== null && menu && <Modal title={menu.item.name} anchor={menu.anchor} anchorWidth={216} anchorAlign="end" anchorMotion="menu"
      busy={downloading} onClose={() => setMenu(null)} initialFocusSelector='[role="menuitem"]:not(:disabled)'
      restoreFocusSelector={`#skill-more-${menu.item.installations[0].id}`}>
      <SelectionHighlight value={highlightedAction} onValueChange={setHighlightedAction}>
        <div className="skill-action-menu" role="menu" aria-label={`${menu.item.name} 的操作`}
          onKeyDown={event => moveSelectionFocus(event, '[role="menuitem"]:not(:disabled)')}>
          <SelectionHighlightItem value="view">
            <Motion.button type="button" role="menuitem" onFocus={() => setHighlightedAction("view")}
              onClick={() => open(menu.item, "view")} {...springPress}><FileText size={15} aria-hidden="true" />查看详情</Motion.button>
          </SelectionHighlightItem>
          {canWrite && <SelectionHighlightItem value="edit">
            <Motion.button type="button" role="menuitem" onFocus={() => setHighlightedAction("edit")}
              onClick={() => open(menu.item, "edit")} {...springPress}><Pencil size={15} aria-hidden="true" />编辑 Skill</Motion.button>
          </SelectionHighlightItem>}
          <SelectionHighlightItem value="locate">
            <Motion.button type="button" role="menuitem" onFocus={() => setHighlightedAction("locate")}
              onClick={() => open(menu.item, "locate")} {...springPress}><FolderOpen size={15} aria-hidden="true" />在我的资源中查看</Motion.button>
          </SelectionHighlightItem>
          {menu.item.packageId && <SelectionHighlightItem value="download" disabled={downloading}>
            <Motion.button type="button" role="menuitem" disabled={downloading} onFocus={() => setHighlightedAction("download")}
              onClick={() => void download(menu.item)} {...springPress}>
              {downloading ? <Loader2 size={15} className="spin" aria-hidden="true" /> : <Download size={15} aria-hidden="true" />}
              {downloading ? "正在下载" : "下载仓库包"}
            </Motion.button>
          </SelectionHighlightItem>}
          {canWrite && <>
            <div className="skill-action-separator" role="separator" />
            <SelectionHighlightItem value="uninstall">
              <Motion.button type="button" role="menuitem" className="skill-uninstall" onFocus={() => setHighlightedAction("uninstall")}
                onClick={() => open(menu.item, "uninstall")} {...springPress}><Trash2 size={15} aria-hidden="true" />卸载</Motion.button>
            </SelectionHighlightItem>
          </>}
        </div>
      </SelectionHighlight>
      {downloading && <span className="sr-only" role="status">正在下载仓库包…</span>}
    </Modal>}
    {data !== null && locations && <Modal title="选择安装位置" onClose={() => setLocations(null)} restoreFocusSelector={`#skill-more-${locations.item.installations[0].id}`}><div className="skill-detail-confirm"><p>此 Skill 有多个安装位置，请选择要操作的目录。</p><ul className="skill-detail-directory-list">{locations.item.installations.map(item => <li key={item.id}><Link href={locations.action === "locate" ? `/resources?path=${encodeURIComponent(item.directory || "")}` : href(item.id, false, locations.action)}><FolderOpen size={18} /><span>{item.directory}{item.manifest_error && <small> · 需要修复</small>}</span><ChevronRight size={16} /></Link></li>)}</ul></div></Modal>}
  </>;
}

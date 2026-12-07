"use client";
import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { FileText, FolderOpen, MoreHorizontal, Pencil, Trash2 } from "lucide-react";
import { ExtensionResults, ExtensionToolbar } from "../../features/extensions/extension-list/list-controls";
import { skillDetailHref, type ExtensionFilters } from "../../features/extensions/extension-list/list-state";
import { Motion, springPress } from "../../components/ui/motion";
import { moveSelectionFocus, SelectionHighlight, SelectionHighlightItem } from "../../components/ui/selection-list";
import { Tooltip } from "../../components/ui/tooltip";
import { useExtensionList } from "../../features/extensions/extension-list/use-extension-list";
import { filterSkills, skillDirectory, skillDisplayName, skillKey, skillManifestPath, skillNeedsRepair, type SkillManifest } from "./skill-catalog";
import { request } from "../api";
import { Modal } from "../modal";

const loadSkills = (signal: AbortSignal) => request<SkillManifest[]>("/agent/skills", { signal, cache: "no-store" });

export function SkillCatalogView({ filters, returnTo, importHref, onFilter }: {
  filters: ExtensionFilters;
  returnTo: string;
  importHref: string;
  onFilter: (patch: Partial<ExtensionFilters>) => void;
}) {
  const router = useRouter();
  const [menu, setMenu] = useState<{ item: SkillManifest; anchor: HTMLButtonElement } | null>(null);
  const [highlightedAction, setHighlightedAction] = useState<string | null>("view");
  const { data, loading, error, refreshing, reload } = useExtensionList(loadSkills);
  const skills = data ?? [];
  const items = filterSkills(skills, filters.q);
  const refresh = () => void reload();
  function open(item: SkillManifest, action: "view" | "edit" | "delete" | "locate") {
    setMenu(null);
    if (action === "locate") { router.push(`/resources?path=${encodeURIComponent(skillDirectory(item))}`); return; }
    router.push(skillDetailHref(skillManifestPath(item), returnTo, action === "view" ? undefined : action));
  }
  const menuName = menu ? skillDisplayName(menu.item) : "";
  return <>
    <ExtensionToolbar tab="skills" filters={filters} onFilter={onFilter} refreshing={refreshing}
      refreshBlocked={loading || error === "access"} onRefresh={refresh} />
    <ExtensionResults tab="skills" filters={filters} loading={loading} error={error} hasSnapshot={data !== null} total={skills.length} visible={items.length}
      retry={refresh} clearFilters={() => onFilter({ q: "", status: "" })}
      addAction={<Link className="secondary" href={importHref}>添加 Skill</Link>}>
      <ul className="extension-list" role="list" aria-label="Skills">{items.map((item, index) => {
        const name = skillDisplayName(item);
        const repair = skillNeedsRepair(item);
        const directory = skillDirectory(item);
        const triggerId = `skill-more-${index}`;
        return <li className="extension-row extension-skill-row" key={skillKey(item)}>
          <span className="extension-symbol"><FileText size={20} aria-hidden="true" /></span>
          <div className="extension-copy">
            <button className="extension-row-title" onClick={() => open(item, "view")}>{name}</button>
            <span>{item.description || (repair ? "打开后编辑 SKILL.md" : "暂无简介")}</span>
          </div>
          <div className="extension-meta">
            <span className="extension-skill-path" title={directory}>{directory}</span>
            {repair && <span className="extension-repair">需要修复</span>}
          </div>
          <Tooltip content="更多操作"><Motion.button
            type="button"
            id={triggerId}
            className="icon-button extension-row-action skill-more-trigger"
            aria-label={`${name} 的更多操作`}
            aria-haspopup="dialog"
            aria-expanded={menu?.anchor.id === triggerId}
            onClick={event => {
              const anchor = event.currentTarget;
              setHighlightedAction("view");
              setMenu(current => current?.anchor === anchor ? null : { item, anchor });
            }}
            {...springPress}
          ><MoreHorizontal size={16} aria-hidden="true" /></Motion.button></Tooltip>
        </li>;
      })}</ul>
    </ExtensionResults>
    {data !== null && menu && <Modal title={menuName} anchor={menu.anchor} anchorWidth={216} anchorAlign="end" anchorMotion="menu"
      onClose={() => setMenu(null)} initialFocusSelector='[role="menuitem"]:not(:disabled)'
      restoreFocusSelector={`#${menu.anchor.id}`}>
      <SelectionHighlight value={highlightedAction} onValueChange={setHighlightedAction}>
        <div className="skill-action-menu" role="menu" aria-label={`${menuName} 的操作`}
          onKeyDown={event => moveSelectionFocus(event, '[role="menuitem"]:not(:disabled)')}>
          <SelectionHighlightItem value="view">
            <Motion.button type="button" role="menuitem" onFocus={() => setHighlightedAction("view")}
              onClick={() => open(menu.item, "view")} {...springPress}><FileText size={15} aria-hidden="true" />查看详情</Motion.button>
          </SelectionHighlightItem>
          <SelectionHighlightItem value="edit">
            <Motion.button type="button" role="menuitem" onFocus={() => setHighlightedAction("edit")}
              onClick={() => open(menu.item, "edit")} {...springPress}><Pencil size={15} aria-hidden="true" />编辑 Skill</Motion.button>
          </SelectionHighlightItem>
          <SelectionHighlightItem value="locate">
            <Motion.button type="button" role="menuitem" onFocus={() => setHighlightedAction("locate")}
              onClick={() => open(menu.item, "locate")} {...springPress}><FolderOpen size={15} aria-hidden="true" />在我的资源中查看</Motion.button>
          </SelectionHighlightItem>
          <div className="skill-action-separator" role="separator" />
          <SelectionHighlightItem value="delete">
            <Motion.button type="button" role="menuitem" className="skill-danger" onFocus={() => setHighlightedAction("delete")}
              onClick={() => open(menu.item, "delete")} {...springPress}><Trash2 size={15} aria-hidden="true" />删除 Skill</Motion.button>
          </SelectionHighlightItem>
        </div>
      </SelectionHighlight>
    </Modal>}
  </>;
}

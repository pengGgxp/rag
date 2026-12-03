"use client";

import { ReactNode, useId, useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import { Dialog } from "./dialog";
import { Motion, springPress } from "./motion";
import { Tooltip } from "./tooltip";
import { SelectionHighlight, SelectionHighlightItem, moveSelectionFocus } from "./selection-list";

export type FilterMenuOption = { value: string; label: string };

/**
 * 锚定单选菜单，用于列表上方的筛选与排序。
 *
 * 复用现有 Dialog 的 anchor 模式承载定位、外部点击与 Escape，选项沿用
 * `SelectionHighlight` 的滑动高亮与方向键导航，避免各处再写一套原生下拉。
 *
 * Args:
 *   label: 控件名称，用于触发按钮、浮层与列表的可访问名称。
 *   value: 当前值，空字符串表示“全部”。
 *   options: 可选项，首项通常是“全部”。
 *   onChange: 选择新值后回调。
 *   icon: 触发按钮前的图标。
 *   width: 浮层宽度，Dialog 会按视口收窄。
 *   disabled: 禁用触发按钮。
 *
 * Examples:
 *   <FilterMenu label="来源" value={source} options={sourceOptions} onChange={setSource} />
 */
export function FilterMenu({ label, value, options, onChange, icon, width = 200, disabled = false }: {
  label: string;
  value: string;
  options: FilterMenuOption[];
  onChange: (value: string) => void;
  icon?: ReactNode;
  width?: number;
  disabled?: boolean;
}) {
  const triggerId = useId();
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const [focused, setFocused] = useState(value);
  const current = options.find(item => item.value === value) ?? options[0];
  // 只有确实偏离了「未筛选」的默认值才算激活。首项通常代表「全部/不限」，
  // 不能因为 value 是非空字符串就点亮成激活态。
  const isFiltered = !!value && value !== options[0]?.value;
  const key = (next: string) => `filter:${next || "all"}`;
  function toggle(target: HTMLButtonElement) {
    setHovered(null);
    setFocused(value);
    setAnchor(open => (open ? null : target));
  }
  return <>
    <Tooltip content={`${label}：${current.label}`}>
      <Motion.button type="button" id={triggerId} className={`filter-menu-trigger ${isFiltered ? "active" : ""}`}
        aria-label={`${label}：${current.label}`} aria-haspopup="dialog" aria-expanded={!!anchor} disabled={disabled}
        onClick={event => toggle(event.currentTarget)}
        onKeyDown={event => {
          if (event.key !== "ArrowDown" || anchor) return;
          event.preventDefault();
          toggle(event.currentTarget);
        }}
        {...springPress}>
        {icon}<span>{current.label}</span><ChevronDown size={13} aria-hidden="true" />
      </Motion.button>
    </Tooltip>
    {anchor && <Dialog title={label} anchor={anchor} anchorMotion="menu" anchorWidth={width}
      restoreFocusSelector={`[id="${triggerId}"]`}
      initialFocusSelector='[role="option"]:not(:disabled)' onClose={() => setAnchor(null)}>
      <SelectionHighlight value={hovered ?? key(focused)} onValueChange={setHovered}>
        <div className="filter-menu-options" role="listbox" aria-label={label}
          onKeyDown={event => { if (moveSelectionFocus(event)) setHovered(null); }}>
          {options.map(item => <SelectionHighlightItem key={key(item.value)} value={key(item.value)}>
            <button type="button" role="option" aria-selected={item.value === value} tabIndex={item.value === value ? 0 : -1}
              title={item.label} onFocus={() => setFocused(item.value)}
              onClick={() => { onChange(item.value); setAnchor(null); }}>
              <span>{item.label}</span>{item.value === value && <Check size={14} aria-hidden="true" />}
            </button>
          </SelectionHighlightItem>)}
        </div>
      </SelectionHighlight>
    </Dialog>}
  </>;
}

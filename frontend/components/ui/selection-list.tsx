"use client";

import { CSSProperties, KeyboardEvent, ReactElement, ReactNode, Ref } from "react";
import { motion, useReducedMotion } from "motion/react";
import { Highlight, HighlightItem } from "@animate-ui/react/primitives/effects/highlight";
import { blur, scale, spring, transition } from "@animate-ui/react/utils/motion";

/**
 * 锚定列表与输入补全共用的滑动高亮。
 *
 * 模型选择、搜索筛选、搜索结果和 `@`、`/` 补全使用同一种“当前项在条目间滑动”的反馈
 * （设计规范第 6.4 节 `spring.highlight`）。本组件只组合 Animate UI 的 Highlight，
 * 不接管选中、键盘导航或数据加载；与历史对话菜单一样采用逐项渲染的共享布局高亮，
 * 弹出层缩放展开期间不会因测量坐标而错位。
 *
 * Args:
 *   value: 当前高亮条目的值，与 `SelectionHighlightItem` 的 `value` 对应；为空时不显示高亮。
 *   onValueChange: 指针悬停到其他条目时回调；指针离开时回调 `null`，由调用方决定回落到哪一项。
 *   hover: 是否由指针悬停驱动高亮。输入补全自行维护当前项时传 `false`。
 *   children: 包含 `SelectionHighlightItem` 的列表。
 *
 * Examples:
 *   <SelectionHighlight value={active} onValueChange={next => setActive(next ?? focused)}>
 *     <div role="listbox">
 *       <SelectionHighlightItem value="a"><button role="option">A</button></SelectionHighlightItem>
 *     </div>
 *   </SelectionHighlight>
 */
export function SelectionHighlight({ value, onValueChange, hover = true, children }: {
  value: string | null;
  onValueChange?: (value: string | null) => void;
  hover?: boolean;
  children: ReactNode;
}) {
  return (
    <Highlight
      controlledItems
      value={value}
      onValueChange={onValueChange}
      hover={hover}
      click={false}
      transition={spring.highlight}
      className="selection-highlight"
    >
      {children}
    </Highlight>
  );
}

/**
 * 为单个条目提供高亮槽位。
 *
 * Args:
 *   value: 条目的稳定值，需与 `SelectionHighlight` 的 `value` 使用同一套标识，不能为空字符串。
 *   disabled: 不可选条目不显示高亮。
 *   children: 条目元素本身，通常是 `role="option"` 的按钮。
 */
export function SelectionHighlightItem({ value, disabled, children }: {
  value: string;
  disabled?: boolean;
  children: ReactElement;
}) {
  return <HighlightItem value={value} disabled={disabled} className="selection-item-slot">{children}</HighlightItem>;
}

/**
 * 在可聚焦的条目之间移动焦点，支持方向键循环与 Home/End。
 *
 * 用于焦点进入列表的锚定选择（模型、思考设置、搜索筛选）与锚定菜单（账号菜单）；
 * 输入补全的焦点留在输入框，由各自的 `keyDown` 句柄维护当前项，不使用本函数。
 *
 * Args:
 *   event: 列表或菜单容器上的键盘事件。
 *   selector: 参与循环的条目选择器，默认是列表选项；菜单传 `[role="menuitem"]:not(:disabled)`。
 *
 * Returns:
 *   已处理按键时返回 `true`。
 */
export function moveSelectionFocus(event: KeyboardEvent<HTMLElement>, selector = '[role="option"]:not(:disabled)') {
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return false;
  const options = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(selector));
  if (!options.length) return false;
  event.preventDefault();
  const current = options.findIndex(item => item === document.activeElement);
  const next = event.key === "Home" ? 0 : event.key === "End" ? options.length - 1
    : (current + (event.key === "ArrowUp" ? -1 : 1) + options.length) % options.length;
  options[next].focus();
  return true;
}

/**
 * 不经 Dialog 渲染的锚定菜单（输入框上方的 `@`、`/` 补全）的展开动效外壳。
 *
 * 取 Animate UI 的 `transition.menu`、`scale.menu` 与 `blur.surface`，从 `origin`
 * 指定的触发方向长出；系统开启减少动态时只保留淡入，不做缩放、位移和模糊。
 *
 * Args:
 *   className: 菜单表面的类名，表面样式仍由业务 CSS 决定。
 *   origin: 展开原点，例如输入框上方的菜单使用 `"bottom left"`。
 *   menuRef: 菜单根节点引用，供点击外部关闭和滚动定位使用。
 *   children: 菜单内容。
 */
export function SelectionMenuMotion({ className, origin, menuRef, children }: {
  className: string;
  origin: CSSProperties["transformOrigin"];
  menuRef?: Ref<HTMLDivElement>;
  children: ReactNode;
}) {
  const reducedMotion = useReducedMotion();
  return (
    <motion.div
      ref={menuRef}
      className={className}
      style={{ transformOrigin: origin }}
      initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: scale.menu, y: 4, filter: blur.surface }}
      animate={reducedMotion ? { opacity: 1 } : { opacity: 1, scale: 1, y: 0, filter: "blur(0px)" }}
      transition={transition.menu}
    >
      {children}
    </motion.div>
  );
}

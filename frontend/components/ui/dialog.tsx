"use client";

import * as DialogPrimitive from "@radix-ui/react-dialog";
import { motion, useReducedMotion } from "motion/react";
import { X } from "lucide-react";
import { blur as motionBlur, scale as motionScale, spring as motionSpring, transition as motionTransition } from "@animate-ui/react/utils/motion";
import { CSSProperties, ReactNode, useLayoutEffect, useRef, useState } from "react";

export function Dialog({
  title,
  children,
  onClose,
  busy = false,
  wide = false,
  fullScreen = false,
  sidePanel = false,
  settingsWindow = false,
  restoreFocusSelector,
  anchor,
  anchorWidth = 360,
  anchorAlign = "start",
  anchorMotion = "popover",
  headerActions,
  subtitle,
  initialFocusSelector,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  busy?: boolean;
  wide?: boolean;
  fullScreen?: boolean;
  sidePanel?: boolean;
  settingsWindow?: boolean;
  restoreFocusSelector?: string;
  anchor?: HTMLElement | null;
  anchorWidth?: number;
  anchorAlign?: "start" | "end";
  anchorMotion?: "popover" | "menu";
  headerActions?: ReactNode;
  subtitle?: ReactNode;
  initialFocusSelector?: string;
}) {
  const contentRef = useRef<HTMLDivElement>(null);
  const reducedMotion = useReducedMotion();
  const interactedOutside = useRef(false);
  const [position, setPosition] = useState<CSSProperties>();
  useLayoutEffect(() => {
    if (!anchor) return;
    interactedOutside.current = false;
    const update = () => {
      const rect = anchor.getBoundingClientRect();
      const width = Math.min(anchorWidth, window.innerWidth - 24);
      const measuredHeight = contentRef.current?.offsetHeight ?? (anchorMotion === "menu" ? 168 : 240);
      const spaceBelow = window.innerHeight - rect.bottom - 20;
      const spaceAbove = rect.top - 20;
      const above = anchorMotion === "menu"
        ? spaceBelow < measuredHeight && spaceAbove > spaceBelow
        : rect.top >= 240;
      const rawLeft = anchorAlign === "end" ? rect.right - width : rect.left;
      const horizontalOrigin = anchorAlign === "end" ? "right" : "left";
      setPosition({
        width,
        left: Math.max(12, Math.min(rawLeft, window.innerWidth - width - 12)),
        ...(above ? { bottom: window.innerHeight - rect.top + 6, top: "auto" }
          : { top: rect.bottom + 6, bottom: "auto" }),
        maxHeight: Math.max(120, above ? rect.top - 20 : window.innerHeight - rect.bottom - 20),
        transformOrigin: `${above ? "bottom" : "top"} ${horizontalOrigin}`,
      });
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [anchor, anchorAlign, anchorMotion, anchorWidth]);
  const closeButton = (
    <DialogPrimitive.Close asChild>
      <button className="icon-button" aria-label="关闭" title="关闭" disabled={busy}>
        <X size={18} />
      </button>
    </DialogPrimitive.Close>
  );

  return (
    <DialogPrimitive.Root
      open
      modal={!anchor}
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPrimitive.Portal>
        {!anchor && <DialogPrimitive.Overlay className="modal-overlay" />}
        <DialogPrimitive.Content
          ref={contentRef}
          className={anchor ? "selection-surface" : `modal ${wide ? "modal-wide" : ""} ${fullScreen ? "modal-fullscreen" : ""} ${sidePanel ? "modal-side-panel" : ""} ${settingsWindow ? "modal-settings" : ""}`}
          style={anchor ? position : undefined}
          onOpenAutoFocus={event => {
            if (initialFocusSelector) {
              const target = contentRef.current?.querySelector<HTMLElement>(initialFocusSelector);
              if (target) { event.preventDefault(); target.focus({ preventScroll: true }); }
              return;
            }
            if (!anchor) return;
            event.preventDefault();
            const content = contentRef.current;
            const target = content?.querySelector<HTMLElement>("input")
              ?? content?.querySelector<HTMLElement>('[aria-selected="true"]:not(:disabled)')
              ?? content?.querySelector<HTMLElement>('[role="option"]:not(:disabled)');
            target?.focus();
          }}
          onCloseAutoFocus={(event) => {
            if (anchor) {
              event.preventDefault();
              // 只有在本层之后打开、且不包含触发按钮的弹窗（例如从菜单进入的确认框）才接管焦点；
              // 本层之下的手机导航抽屉等外层弹窗不算阻挡，仍需把焦点还给触发按钮。
              const blockingDialog = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"][data-state="open"]'))
                .filter(element => element !== contentRef.current
                  && !!(anchor.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING))
                .some(element => !anchor.isConnected || !element.contains(anchor));
              if (!interactedOutside.current && !blockingDialog) {
                const target = restoreFocusSelector ? document.querySelector<HTMLElement>(restoreFocusSelector) : null;
                if (target && target.getClientRects().length) target.focus();
                else if (anchor.isConnected) anchor.focus();
              }
              return;
            }
            if (!restoreFocusSelector) return;
            event.preventDefault();
            requestAnimationFrame(() => {
              const target = Array.from(document.querySelectorAll<HTMLElement>(restoreFocusSelector))
                .find(element => element.getClientRects().length > 0);
              const dialogs = Array.from(document.querySelectorAll('[role="dialog"][data-state="open"]'));
              if (dialogs.length && (!target || !dialogs.some(dialog => dialog.contains(target)))) return;
              (target ?? document.querySelector<HTMLElement>("[data-workspace-menu]"))?.focus();
            });
          }}
          onEscapeKeyDown={(event) => {
            if (busy) event.preventDefault();
            else {
              const active = document.activeElement;
              const details = active instanceof HTMLElement ? active.closest("details[open]") : null;
              if (details instanceof HTMLDetailsElement) {
                event.preventDefault();
                details.open = false;
                details.querySelector("summary")?.focus();
              }
            }
          }}
          onPointerDownOutside={(event) => {
            if (busy) event.preventDefault();
          }}
          onInteractOutside={event => {
            if (!anchor) return;
            if (anchor.contains(event.target as Node)) event.preventDefault();
            else interactedOutside.current = true;
          }}
        >
          <motion.div
            initial={
              reducedMotion
                ? false
                : fullScreen
                  ? { opacity: 0 }
                  : anchorMotion === "menu" && anchor
                    ? { opacity: 0, scale: motionScale.menu, y: 4, filter: motionBlur.surface }
                    : anchor
                      ? { opacity: 0, scale: motionScale.popover, y: 6, filter: motionBlur.surface }
                      : { opacity: 0, scale: motionScale.dialog }
            }
            animate={fullScreen ? { opacity: 1 } : { opacity: 1, scale: 1, y: 0, filter: "blur(0px)" }}
            transition={
              reducedMotion
                ? { duration: 0 }
                : anchorMotion === "menu" && anchor
                  ? motionTransition.menu
                  : anchor
                    ? motionSpring.pop
                    : motionSpring.dialog
            }
          >
            <div className={anchor ? "sr-only" : settingsWindow ? "settings-dialog-heading" : "modal-heading"}>
              {subtitle ? <div className="modal-heading-text">
                <DialogPrimitive.Title>{title}</DialogPrimitive.Title>
                <p className="modal-heading-subtitle">{subtitle}</p>
              </div> : <DialogPrimitive.Title>{title}</DialogPrimitive.Title>}
              {headerActions}
              {!anchor && closeButton}
            </div>
            <DialogPrimitive.Description className="sr-only">
              {title}
            </DialogPrimitive.Description>
            {children}
          </motion.div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

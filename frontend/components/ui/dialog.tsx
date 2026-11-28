"use client";

import * as DialogPrimitive from "@radix-ui/react-dialog";
import { motion, useReducedMotion } from "motion/react";
import { X } from "lucide-react";
import { CSSProperties, ReactNode, useLayoutEffect, useRef, useState } from "react";
import { springPop } from "./motion";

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
  headerActions,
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
  headerActions?: ReactNode;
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
      const width = Math.min(360, window.innerWidth - 24);
      const above = rect.top >= 240;
      setPosition({
        width,
        left: Math.max(12, Math.min(rect.left, window.innerWidth - width - 12)),
        ...(above ? { bottom: window.innerHeight - rect.top + 8, top: "auto" }
          : { top: rect.bottom + 8, bottom: "auto" }),
        maxHeight: Math.max(120, above ? rect.top - 20 : window.innerHeight - rect.bottom - 20),
        transformOrigin: above ? "bottom left" : "top left",
      });
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [anchor]);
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
              const anotherDialog = Array.from(document.querySelectorAll('[role="dialog"][data-state="open"]'))
                .some(element => element !== contentRef.current);
              if (!interactedOutside.current && !anotherDialog) {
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
            initial={reducedMotion ? false : fullScreen ? { opacity: 0 } : anchor ? { opacity: 0, scale: 0.95, y: 6, filter: "blur(4px)" } : { opacity: 0, scale: 0.97, y: 6 }}
            animate={fullScreen ? { opacity: 1 } : { opacity: 1, scale: 1, y: 0, filter: "blur(0px)" }}
            transition={reducedMotion ? { duration: 0 } : anchor ? springPop : { duration: 0.16, ease: "easeOut" }}
          >
            <div className={anchor ? "sr-only" : settingsWindow ? "settings-dialog-heading" : "modal-heading"}>
              <DialogPrimitive.Title>{title}</DialogPrimitive.Title>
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

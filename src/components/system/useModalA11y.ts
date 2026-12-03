"use client";

import { useEffect, useRef, type RefObject } from "react";

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';

/**
 * Dialog behaviour for the app's hand-built modals and side panels (the
 * grid's column, AI and enrichment dialogs, import and export modals), whose
 * own layout and portals stay as they are:
 *
 * - focus moves into the panel when it opens (unless something in it already
 *   took focus) and returns to what had it when it closes
 * - Tab and Shift+Tab wrap inside the panel; focus inside a nested popover
 *   portaled elsewhere is left alone
 * - Escape closes it, unless `closeDisabled` (busy) or `escape: false`
 *   (the dialog handles Escape itself)
 *
 * Spread the returned props on the panel element, with an aria-label or
 * aria-labelledby naming the dialog.
 */
export function useModalA11y(
  panelRef: RefObject<HTMLElement | null>,
  { onClose, closeDisabled = false, escape = true, open = true }: { onClose: () => void; closeDisabled?: boolean; escape?: boolean; open?: boolean },
) {
  const close = useRef(onClose);
  const disabled = useRef(closeDisabled);
  useEffect(() => {
    close.current = onClose;
    disabled.current = closeDisabled;
  });

  useEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    if (!panel) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!panel.contains(document.activeElement)) {
      const first = panel.querySelector<HTMLElement>(FOCUSABLE);
      (first ?? panel).focus({ preventScroll: true });
    }

    function onKeyDown(event: KeyboardEvent) {
      if (!panel) return;
      if (event.key === "Escape" && escape && !event.defaultPrevented && !disabled.current) {
        const active = document.activeElement;
        // Only when focus is in this panel or nowhere in particular: an open nested menu closes first.
        if (!active || active === document.body || panel.contains(active)) {
          event.preventDefault();
          close.current();
        }
        return;
      }
      if (event.key !== "Tab" || !panel.contains(document.activeElement)) return;
      const items = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.offsetParent !== null || el === document.activeElement);
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }

    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      if (previous && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, [open, escape, panelRef]);

  return { role: "dialog" as const, "aria-modal": true, tabIndex: -1 };
}

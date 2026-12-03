"use client";

import * as React from "react";
import { RiCheckboxCircleFill, RiCloseLine, RiErrorWarningFill, RiInformationFill, RiSparkling2Fill } from "@remixicon/react";
import { cn } from "@/utils/cn";

/**
 * App-wide toasts: `toast.success("Saved")`, `toast.error(message)`.
 *
 * A module-level store, so any client code can raise one without a hook
 * or a provider in its tree; `<Toaster />` (root layout) renders them.
 * Toasts never move the page under them, stack bottom-right (bottom-center
 * on phones), clear themselves (errors linger), pause while hovered, and
 * are announced to screen readers (polite; errors assertive).
 */
export type ToastTone = "success" | "error" | "info" | "ai";
export type ToastAction = { label: string; onClick: () => void };
export type ToastItem = { id: number; tone: ToastTone; title: string; description?: string; action?: ToastAction; duration: number };

const DEFAULT_DURATION: Record<ToastTone, number> = { success: 4000, info: 5000, ai: 6000, error: 10000 };
const MAX_VISIBLE = 4;

let items: ToastItem[] = [];
let nextId = 1;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

function push(tone: ToastTone, title: string, opts: { description?: string; action?: ToastAction; duration?: number } = {}): number {
  const id = nextId++;
  items = [...items, { id, tone, title, description: opts.description, action: opts.action, duration: opts.duration ?? DEFAULT_DURATION[tone] }].slice(-MAX_VISIBLE);
  emit();
  return id;
}

export function dismissToast(id: number) {
  items = items.filter((t) => t.id !== id);
  emit();
}

type Opts = Parameters<typeof push>[2];
export const toast = {
  success: (title: string, opts?: Opts) => push("success", title, opts),
  error: (title: string, opts?: Opts) => push("error", title, opts),
  info: (title: string, opts?: Opts) => push("info", title, opts),
  /** Something an AI did or finished ("Draft ready"). */
  ai: (title: string, opts?: Opts) => push("ai", title, opts),
  dismiss: dismissToast,
};

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
const snapshot = () => items;
// One stable empty list: useSyncExternalStore requires the same value on every call.
const NO_TOASTS: ToastItem[] = [];
const serverSnapshot = () => NO_TOASTS;

const ICON = { success: RiCheckboxCircleFill, error: RiErrorWarningFill, info: RiInformationFill, ai: RiSparkling2Fill } as const;
const ICON_CLASS: Record<ToastTone, string> = {
  success: "text-success-base",
  error: "text-error-base",
  info: "text-information-base",
  ai: "text-ai-base",
};

export function Toaster() {
  const list = React.useSyncExternalStore(subscribe, snapshot, serverSnapshot);
  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed inset-x-4 bottom-4 z-[110] flex flex-col items-center gap-2 sm:inset-x-auto sm:right-4 sm:items-end"
    >
      {list.map((t) => (
        <ToastCard key={t.id} item={t} />
      ))}
    </div>
  );
}

function ToastCard({ item }: { item: ToastItem }) {
  const [paused, setPaused] = React.useState(false);
  React.useEffect(() => {
    if (paused) return;
    const timer = window.setTimeout(() => dismissToast(item.id), item.duration);
    return () => window.clearTimeout(timer);
  }, [item.id, item.duration, paused]);

  const Icon = ICON[item.tone];
  return (
    <div
      role={item.tone === "error" ? "alert" : "status"}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
      className="pointer-events-auto flex w-full max-w-sm animate-signal-in items-start gap-3 rounded-xl bg-bg-white-0 p-3 shadow-regular-md ring-1 ring-inset ring-stroke-soft-200"
    >
      <Icon className={cn("mt-px size-5 shrink-0", ICON_CLASS[item.tone])} aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="break-words text-label-sm text-text-strong-950">{item.title}</p>
        {item.description && <p className="mt-0.5 break-words text-paragraph-xs text-text-sub-600">{item.description}</p>}
        {item.action && (
          <button
            type="button"
            onClick={() => {
              item.action?.onClick();
              dismissToast(item.id);
            }}
            className="mt-1.5 rounded text-label-xs text-primary-base outline-none hover:underline focus-visible:ring-2 focus-visible:ring-primary-base"
          >
            {item.action.label}
          </button>
        )}
      </div>
      <button
        type="button"
        aria-label="Dismiss"
        onClick={() => dismissToast(item.id)}
        className="shrink-0 rounded-md p-0.5 text-text-soft-400 outline-none transition-colors hover:text-text-strong-950 focus-visible:ring-2 focus-visible:ring-primary-base"
      >
        <RiCloseLine className="size-4" />
      </button>
    </div>
  );
}

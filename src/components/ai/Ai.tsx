"use client";

import Link from "next/link";
import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from "react";
import { RiArrowRightSLine, RiLoader4Line, RiSparkling2Fill, RiSparkling2Line } from "@remixicon/react";
import * as Tooltip from "@/components/alignui/tooltip";
import { cn } from "@/utils/cn";

/**
 * The AI-native layer's building blocks. One visual language for
 * everything an AI wrote, decided or can do:
 *
 * - the AI accent (`ai-*` tokens, globals.css) and nothing else marks AI
 * - one icon, the sparkle (RiSparkling2)
 * - AI never applies silently: an AiAction opens a preview the person
 *   accepts or edits; AI-written content carries an AiBadge
 *
 * These are presentational. Callers keep their own API calls, which go
 * through the prompt registry and traceGeneration like every model call.
 */

export const AI_ICON = RiSparkling2Fill;
export const AI_ICON_LINE = RiSparkling2Line;

/** Marks content an AI wrote or decided. `detail` (model, time, reason) shows on hover. */
export function AiBadge({
  label = "AI",
  detail,
  tone = "subtle",
  className,
}: {
  label?: ReactNode;
  detail?: ReactNode;
  /** "subtle": icon + text, for dense rows. "soft": a tinted pill, for headers and cards. "attention": an AI change someone should review. */
  tone?: "subtle" | "soft" | "attention";
  className?: string;
}) {
  const badge = (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 text-label-xs",
        tone === "subtle" && "text-ai-base",
        tone === "soft" && "rounded-full bg-ai-lighter px-2 py-0.5 text-ai-dark ring-1 ring-inset ring-ai-light",
        tone === "attention" && "rounded-full bg-warning-lighter px-2 py-0.5 text-warning-dark ring-1 ring-inset ring-warning-light",
        className,
      )}
    >
      <RiSparkling2Fill className={cn("size-3", tone === "attention" ? "text-warning-base" : "text-ai-base")} aria-hidden="true" />
      {label}
    </span>
  );
  if (!detail) return badge;
  // Its own provider: the app mounts tooltip providers per surface, not at the root.
  return (
    <Tooltip.Provider delayDuration={200}>
      <Tooltip.Root>
        <Tooltip.Trigger asChild>
          <span tabIndex={0} className="rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ai-base">
            {badge}
          </span>
        </Tooltip.Trigger>
        <Tooltip.Content size="small" className="max-w-xs">
          {detail}
        </Tooltip.Content>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

type AiActionProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  /** True while the AI works: the label stays, a spinner shows, the button is busy. */
  working?: boolean;
  size?: "xsmall" | "small" | "medium";
  /** "soft" (tinted, default) for actions beside content; "ghost" for toolbars and menus. */
  mode?: "soft" | "ghost";
};

/** A button that asks the AI to do something (Draft, Rewrite, Summarize, Suggest). */
export const AiAction = forwardRef<HTMLButtonElement, AiActionProps>(function AiAction(
  { working = false, size = "small", mode = "soft", className, children, disabled, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type="button"
      disabled={disabled || working}
      aria-busy={working || undefined}
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center gap-1.5 overflow-hidden rounded-lg text-label-sm outline-none transition-colors duration-(--duration-fast) ease-signal",
        "focus-visible:ring-2 focus-visible:ring-ai-base focus-visible:ring-offset-2 focus-visible:ring-offset-bg-white-0",
        "disabled:cursor-not-allowed",
        size === "xsmall" && "h-7 px-2 text-label-xs",
        size === "small" && "h-8 px-2.5",
        size === "medium" && "h-9 px-3",
        mode === "soft" && "bg-ai-lighter text-ai-dark ring-1 ring-inset ring-ai-light hover:bg-ai-light",
        mode === "ghost" && "text-ai-dark hover:bg-ai-lighter",
        disabled && !working && "opacity-50",
        className,
      )}
      {...rest}
    >
      {working ? (
        <RiLoader4Line className="size-4 shrink-0 animate-spin text-ai-base" aria-hidden="true" />
      ) : (
        <RiSparkling2Fill className="size-4 shrink-0 text-ai-base" aria-hidden="true" />
      )}
      {children}
    </button>
  );
});

/**
 * The contextual AI panel: what the AI suggests here and why. A card with
 * a sparkle header; `reasoning` is the "why" (a classification's reason,
 * the facts a draft used) and is always visible, not hidden in a tooltip.
 */
export function AiPanel({
  title = "AI assistant",
  description,
  reasoning,
  actions,
  children,
  className,
}: {
  title?: ReactNode;
  description?: ReactNode;
  reasoning?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <section
      aria-label={typeof title === "string" ? title : "AI assistant"}
      className={cn("overflow-hidden rounded-xl bg-bg-white-0 ring-1 ring-inset ring-ai-light", className)}
    >
      <header className="flex items-start gap-2.5 bg-ai-lighter px-4 py-3">
        <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-bg-white-0 ring-1 ring-inset ring-ai-light">
          <RiSparkling2Fill className="size-4 text-ai-base" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="text-label-sm text-text-strong-950">{title}</h3>
          {description && <p className="mt-0.5 text-paragraph-xs text-text-sub-600">{description}</p>}
        </div>
        {actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
      </header>
      {(reasoning || children) && (
        <div className="space-y-3 px-4 py-3">
          {reasoning && (
            <div className="rounded-lg bg-bg-weak-50 px-3 py-2">
              <p className="text-label-xs text-text-sub-600">Why</p>
              <div className="mt-0.5 text-paragraph-sm text-text-strong-950">{reasoning}</div>
            </div>
          )}
          {children}
        </div>
      )}
    </section>
  );
}

/**
 * Shown in place of an AI affordance the AI cannot serve yet. Without a `gap`
 * that means no provider is connected; with one it names what is actually
 * missing (an unpublished agent, a model, the company profile) and its fix.
 */
export function AiUnavailable({ className, canManage = true, gap }: { className?: string; canManage?: boolean; gap?: { message: string; href: string; action: string } | null }) {
  const { message, href, action } = gap ?? { message: "AI needs a connected provider.", href: "/settings/ai", action: "Connect" };
  return (
    <div className={cn("flex items-center gap-2 rounded-lg bg-bg-weak-50 px-3 py-2 text-paragraph-sm text-text-sub-600 ring-1 ring-inset ring-stroke-soft-200", className)}>
      <RiSparkling2Line className="size-4 shrink-0 text-ai-base" aria-hidden="true" />
      <span className="min-w-0 flex-1">{message}</span>
      {canManage ? (
        <Link href={href} className="inline-flex shrink-0 items-center gap-0.5 rounded text-label-sm text-primary-base outline-none hover:underline focus-visible:ring-2 focus-visible:ring-primary-base">
          {action} <RiArrowRightSLine className="size-4" aria-hidden="true" />
        </Link>
      ) : (
        <span className="shrink-0 text-paragraph-xs">Ask an admin to fix this.</span>
      )}
    </div>
  );
}

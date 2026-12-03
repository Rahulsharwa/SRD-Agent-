import { buttonVariants } from "@/components/alignui/button";

/**
 * Class strings for the screens that style native elements (a Link, a
 * <label> wrapping a file input) as controls. They come from AlignUI's own
 * variants, so they look, hover and focus exactly like `Button.Root` and the
 * AlignUI inputs. New code should use the components directly.
 */
export const buttonClass = buttonVariants({ variant: "neutral", mode: "stroke", size: "small" }).root({ class: "gap-1.5 cursor-pointer" });
export const primaryClass = buttonVariants({ variant: "primary", mode: "filled", size: "small" }).root({ class: "gap-1.5 cursor-pointer" });

/** Matches the AlignUI Input/Select trigger: soft ring, strong ring and focus halo on focus. */
export const inputClass =
  "w-full min-w-0 rounded-lg bg-bg-white-0 px-3 py-2 text-paragraph-sm text-text-strong-950 shadow-regular-xs outline-none ring-1 ring-inset ring-stroke-soft-200 transition duration-200 ease-out placeholder:text-text-soft-400 hover:bg-bg-weak-50 focus:bg-bg-white-0 focus-visible:shadow-button-important-focus focus-visible:ring-stroke-strong-950 disabled:cursor-not-allowed disabled:bg-bg-weak-50 disabled:text-text-disabled-300";

"use client";

import {
  RiFacebookCircleFill,
  RiGoogleFill,
  RiInstagramFill,
  RiLinkedinBoxFill,
  RiPinterestFill,
  RiThreadsFill,
  RiTiktokFill,
  RiTwitterXFill,
  RiYoutubeFill,
  type RemixiconComponentType,
} from "@remixicon/react";
import {
  DISPATCH_STATUS_LABEL,
  PLATFORMS,
  REVIEW_STATUS_LABEL,
  type DispatchStatus,
  type ReviewStatus,
  type SocialAccountView,
  type SocialPlatform,
} from "@/lib/social/contract";
import { cn } from "@/utils/cn";

/** Social Media UI building blocks: brand marks, status pills, and one fetch helper for /api/social. */

const ICONS: Record<SocialPlatform, RemixiconComponentType> = {
  instagram: RiInstagramFill,
  tiktok: RiTiktokFill,
  facebook: RiFacebookCircleFill,
  youtube: RiYoutubeFill,
  linkedin: RiLinkedinBoxFill,
  twitter: RiTwitterXFill,
  threads: RiThreadsFill,
  googlebusiness: RiGoogleFill,
  pinterest: RiPinterestFill,
};

/** The platform's brand mark in its brand colour (black marks follow the text colour, for dark mode). */
export function PlatformIcon({ platform, className }: { platform: SocialPlatform; className?: string }) {
  const Icon = ICONS[platform];
  const color = PLATFORMS[platform].color;
  return <Icon aria-hidden="true" className={cn("size-4 shrink-0", className)} style={color === "#000000" ? undefined : { color }} />;
}

export function PlatformLabel({ platform, className }: { platform: SocialPlatform; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5", className)}>
      <PlatformIcon platform={platform} />
      {PLATFORMS[platform].label}
    </span>
  );
}

type Tone = "neutral" | "info" | "success" | "warning" | "error";
const TONE: Record<Tone, string> = {
  neutral: "bg-bg-weak-50 text-text-sub-600 ring-stroke-soft-200",
  info: "bg-information-lighter text-information-dark ring-information-light",
  success: "bg-success-lighter text-success-dark ring-success-light",
  warning: "bg-warning-lighter text-warning-dark ring-warning-light",
  error: "bg-error-lighter text-error-dark ring-error-light",
};

export function Pill({ tone = "neutral", children, className }: { tone?: Tone; children: React.ReactNode; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-label-xs ring-1 ring-inset", TONE[tone], className)}>
      {children}
    </span>
  );
}

const DISPATCH_TONE: Record<DispatchStatus, Tone> = {
  waiting_approval: "warning",
  scheduled: "info",
  publishing: "info",
  published: "success",
  failed: "error",
  cancelled: "neutral",
};
export function DispatchStatusPill({ status }: { status: DispatchStatus }) {
  return <Pill tone={DISPATCH_TONE[status]}>{DISPATCH_STATUS_LABEL[status]}</Pill>;
}

const REVIEW_TONE: Record<ReviewStatus, Tone> = {
  waiting_approval: "warning",
  approved: "success",
  changes_requested: "info",
  rejected: "error",
};
export function ReviewStatusPill({ status }: { status: ReviewStatus }) {
  return <Pill tone={REVIEW_TONE[status]}>{REVIEW_STATUS_LABEL[status]}</Pill>;
}

const ACCOUNT_STATUS: Record<SocialAccountView["status"], { label: string; tone: Tone }> = {
  active: { label: "Connected", tone: "success" },
  needs_reconnect: { label: "Needs reconnect", tone: "warning" },
  error: { label: "Error", tone: "error" },
  disconnected: { label: "Disconnected", tone: "neutral" },
  unknown: { label: "Not checked", tone: "neutral" },
};
export function AccountStatusPill({ status }: { status: SocialAccountView["status"] }) {
  const { label, tone } = ACCOUNT_STATUS[status];
  return <Pill tone={tone}>{label}</Pill>;
}

export function accountLabel(account: Pick<SocialAccountView, "displayName" | "username" | "zernioAccountId">): string {
  return account.displayName || account.username || account.zernioAccountId;
}

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
export function when(iso: string | null | undefined, fallback = "—"): string {
  return iso ? dateTime.format(new Date(iso)) : fallback;
}

/** A slot shown in the schedule's own time zone (what the admin configured), not the viewer's. */
export function inZone(iso: string | null, timeZone: string): string {
  if (!iso) return "—";
  // dateStyle/timeStyle cannot be combined with timeZoneName, so the parts are spelled out.
  return new Intl.DateTimeFormat(undefined, {
    year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone, timeZoneName: "short",
  }).format(new Date(iso));
}

/** Calls an /api/social route; throws the server's (already redacted) message on failure. */
export async function socialApi<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api/social/${path}`, {
      method: init?.method ?? (init?.body === undefined ? "GET" : "POST"),
      headers: init?.body === undefined ? undefined : { "Content-Type": "application/json" },
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
    });
  } catch {
    throw new Error("Network error. Try again.");
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error((data as { error?: string } | null)?.error || `Request failed (${res.status}).`);
  return data as T;
}

/** A native select styled with the app's tokens (the forms here need plain value pickers). */
export function NativeSelect({ className, ...rest }: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      {...rest}
      className={cn(
        "h-9 min-w-0 rounded-lg bg-bg-white-0 px-2.5 text-paragraph-sm text-text-strong-950 ring-1 ring-inset ring-stroke-soft-200",
        "focus:outline-none focus:ring-2 focus:ring-primary-base disabled:opacity-60",
        className,
      )}
    />
  );
}

export function TextInput({ className, ...rest }: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      {...rest}
      className={cn(
        "h-9 min-w-0 rounded-lg bg-bg-white-0 px-2.5 text-paragraph-sm text-text-strong-950 ring-1 ring-inset ring-stroke-soft-200 placeholder:text-text-soft-400",
        "focus:outline-none focus:ring-2 focus:ring-primary-base disabled:opacity-60",
        className,
      )}
    />
  );
}

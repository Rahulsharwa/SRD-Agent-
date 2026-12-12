"use client";

import { useState } from "react";
import { Pill } from "@/components/social/kit";
import type { PublicConnection } from "@/lib/baserow/connections";
import type { FieldStatus, StructureStatus, TableStatus } from "@/lib/baserow/structure";

/** Calls an /api/baserow route; throws the server's (already redacted) message on failure. */
export async function baserowApi<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api/baserow/${path}`, {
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

/** Busy key, error and notice for a section's buttons. */
export function useAction() {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  async function run<T>(key: string, fn: () => Promise<T>, success?: (result: T) => string | void) {
    setBusy(key);
    setError("");
    setNotice("");
    try {
      const result = await fn();
      const message = success?.(result);
      if (message) setNotice(message);
      return result;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong.");
      return undefined;
    } finally {
      setBusy(null);
    }
  }
  return { busy, error, notice, run };
}

const STRUCTURE: Record<StructureStatus | TableStatus, { tone: "success" | "warning" | "error" | "neutral"; label: string }> = {
  ok: { tone: "success", label: "OK" },
  missing_fields: { tone: "warning", label: "Missing fields" },
  broken: { tone: "error", label: "Broken" },
  missing: { tone: "error", label: "Not built" },
  unchecked: { tone: "neutral", label: "Not checked" },
};
export function StructurePill({ status }: { status: string }) {
  const s = STRUCTURE[status as StructureStatus] ?? STRUCTURE.unchecked;
  return <Pill tone={s.tone}>{s.label}</Pill>;
}

export const FIELD_STATUS: Record<FieldStatus, string> = {
  ok: "OK",
  compatible: "Works",
  missing: "Missing",
  wrong_type: "Wrong type",
  missing_options: "Options missing",
  wrong_link: "Wrong link",
};

const CONNECTION: Record<PublicConnection["status"], { tone: "success" | "warning" | "error" | "neutral"; label: string }> = {
  healthy: { tone: "success", label: "Healthy" },
  unchecked: { tone: "neutral", label: "Not checked" },
  failing: { tone: "warning", label: "Failing" },
  auth_failed: { tone: "error", label: "Rejected" },
  disconnected: { tone: "neutral", label: "Disconnected" },
};
export function ConnectionPill({ status }: { status: PublicConnection["status"] }) {
  return <Pill tone={CONNECTION[status].tone}>{CONNECTION[status].label}</Pill>;
}

export const host = (origin: string) => {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
};

export const PURPOSE_LABEL: Record<PublicConnection["purpose"], string> = {
  general: "General",
  social: "Social Media",
  provisioning: "Provisioning",
};

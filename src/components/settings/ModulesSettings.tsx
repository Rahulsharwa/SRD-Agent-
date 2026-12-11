"use client";

import { useState } from "react";
import { RiLinkedinBoxFill, RiWhatsappFill } from "@remixicon/react";

import * as Switch from "@/components/alignui/switch";
import { refreshModules } from "@/components/modules/useModules";
import { MODULE_KEYS, MODULES, type ModuleKey, type ModuleState } from "@/lib/modules/modules";

const ICONS: Record<ModuleKey, typeof RiLinkedinBoxFill> = { linkedin: RiLinkedinBoxFill, whatsapp: RiWhatsappFill };

/** Settings → Organization → Modules: one switch per optional module. */
export function ModulesSettings({ initial, canEdit }: { initial: ModuleState; canEdit: boolean }) {
  const [modules, setModules] = useState(initial);
  const [busy, setBusy] = useState<ModuleKey | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function toggle(key: ModuleKey, on: boolean) {
    setBusy(key);
    setError(null);
    try {
      const res = await fetch("/api/settings/modules", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ [key]: on }),
      });
      const body = (await res.json().catch(() => null)) as { modules?: ModuleState; error?: string } | null;
      if (!res.ok || !body?.modules) throw new Error(body?.error ?? "Could not save the change.");
      setModules(body.modules);
      // The sidebar, ⌘K and the Settings rail update at once.
      await refreshModules(body.modules);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save the change.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <ul className="divide-y divide-stroke-soft-200 rounded-xl ring-1 ring-inset ring-stroke-soft-200">
        {MODULE_KEYS.map((key) => {
          const Icon = ICONS[key];
          const on = modules[key];
          return (
            <li key={key} className="flex items-start gap-3 p-4">
              <Icon className="mt-0.5 size-5 shrink-0 text-text-sub-600" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <p className="text-label-sm text-text-strong-950">{MODULES[key].label}</p>
                <p className="mt-0.5 text-paragraph-sm text-text-sub-600">{MODULES[key].description}</p>
              </div>
              <label className="flex shrink-0 items-center gap-2 text-label-sm text-text-sub-600">
                <Switch.Root
                  checked={on}
                  disabled={!canEdit || busy !== null}
                  aria-label={`Show ${MODULES[key].label}`}
                  onCheckedChange={(next) => void toggle(key, next)}
                />
                {busy === key ? "Saving…" : on ? "Shown" : "Hidden"}
              </label>
            </li>
          );
        })}
      </ul>
      {error && <p role="alert" className="text-paragraph-sm text-error-base">{error}</p>}
      {!canEdit && <p className="text-paragraph-sm text-text-sub-600">Only owners and admins can change modules.</p>}
    </div>
  );
}

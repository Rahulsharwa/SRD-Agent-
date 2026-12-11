"use client";

import { useSyncExternalStore } from "react";
import { DEFAULT_MODULES, normalizeModules, type ModuleState } from "@/lib/modules/modules";

/**
 * The organization's modules for client components (sidebar, ⌘K palette,
 * Settings rail). One shared fetch per page load; `refreshModules(next)`
 * after a change updates every reader at once. Until it loads, modules are
 * at their defaults (off), so a hidden module never flashes into view.
 */
type Snapshot = { modules: ModuleState; loaded: boolean };
const INITIAL: Snapshot = { modules: DEFAULT_MODULES, loaded: false };

let snapshot: Snapshot = INITIAL;
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();

function set(modules: ModuleState) {
  snapshot = { modules, loaded: true };
  for (const listener of listeners) listener();
}

export function refreshModules(next?: ModuleState): Promise<void> {
  if (next) {
    set(next);
    return Promise.resolve();
  }
  inflight ??= fetch("/api/settings/modules", { cache: "no-store" })
    .then((res) => (res.ok ? res.json() : null))
    .then((body: { modules?: unknown } | null) => {
      if (body?.modules) set(normalizeModules(body.modules));
    })
    .catch(() => undefined)
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (!snapshot.loaded) void refreshModules();
  return () => {
    listeners.delete(listener);
  };
}

/** Modules plus whether they have loaded (a gate waits for `loaded` before saying "turned off"). */
export function useModuleStatus(): Snapshot {
  return useSyncExternalStore(subscribe, () => snapshot, () => INITIAL);
}

export function useModules(): ModuleState {
  return useModuleStatus().modules;
}

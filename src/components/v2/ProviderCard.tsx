"use client";

import { useId, useState, type FormEvent, type ReactNode } from "react";
import { RiCheckLine, RiEyeLine, RiEyeOffLine, RiPlugLine } from "@remixicon/react";
import { Field } from "@/components/settings/SettingsKit";
import { PROVIDERS, type BaserowTable, type ConnectionCheck, type ProviderStatus } from "@/lib/v2/providers";
import { buttonClass, inputClass, primaryClass } from "./controls";

type Fields = {
  values: Record<string, string>;
  setValues: (fields: Record<string, string>) => void;
  tables: BaserowTable[];
  loadTables: () => Promise<void>;
  busy: boolean;
  configured: boolean;
};

function Check({ label, check }: { label: string; check: ConnectionCheck | null }) {
  if (!check) return null;
  return (
    <p className={check.ok ? "text-success-base" : "text-error-base"}>
      {label} · {check.httpStatus ? `HTTP ${check.httpStatus} · ` : ""}{check.message}
    </p>
  );
}

export function ProviderCard({ initial, children }: { initial: ProviderStatus; children?: (fields: Fields) => ReactNode }) {
  const id = useId();
  const provider = PROVIDERS[initial.key];
  const [status, setStatus] = useState(initial);
  const [values, setValues] = useState(initial.values);
  const [secret, setSecret] = useState("");
  const [reveal, setReveal] = useState(false);
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [tables, setTables] = useState<BaserowTable[]>([]);
  const dirty = Boolean(secret) || Object.entries(values).some(([key, value]) => initial.key === "baserow"
    ? value !== (status.values[key] ?? "")
    : value !== status.values[key]);

  async function request(method: string, body?: unknown) {
    const response = await fetch(`/api/settings/v2/providers/${status.key}`, {
      method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) throw new Error(data?.error ?? "The request failed. Try again.");
    return data;
  }

  async function act(action: "save" | "test" | "sender" | "disconnect" | "tables") {
    setPending(action);
    setError("");
    setNote("");
    try {
      if (action === "tables") {
        const list: BaserowTable[] = await request("POST", { action });
        setTables(list);
        setNote(list.length ? `${list.length} accessible table${list.length === 1 ? "" : "s"} loaded.` : "The saved token has no accessible tables.");
        return;
      }
      if (action === "save" || action === "disconnect") {
        const next: ProviderStatus = action === "save"
          ? await request("PUT", { secret, values })
          : await request("DELETE");
        setStatus(next);
        setValues(next.values);
        setSecret("");
        setReveal(false);
        if (action === "disconnect" || status.values.origin !== next.values.origin || secret) setTables([]);
        setNote(action === "save" ? "Configuration saved." : "Provider disconnected.");
        return;
      }
      setStatus(await request("POST", { action }));
    } catch (err) {
      setError(err instanceof Error ? err.message : "The request failed.");
    } finally {
      setPending("");
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void act("save");
  }

  const connection = status.check?.ok ? "Connected" : status.configured ? "Not connected · configuration saved" : "Not connected";

  return (
    <section className="overflow-hidden rounded-xl border border-stroke-soft-200 bg-bg-white-0">
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-stroke-soft-200 p-4 sm:p-5">
        <div className="flex items-start gap-3">
          <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-bg-weak-50 text-primary-base"><RiPlugLine className="size-[18px]" aria-hidden /></span>
          <div>
            <h3 className="text-label-md text-text-strong-950">{provider.name}</h3>
            <p className="mt-1 text-paragraph-sm text-text-sub-600">{provider.description}</p>
          </div>
        </div>
        <span className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-label-xs ${status.check?.ok ? "bg-success-lighter text-success-dark" : "bg-bg-weak-50 text-text-sub-600"}`}>
          {status.check?.ok && <RiCheckLine aria-hidden />}{connection}
        </span>
      </header>
      <form className="space-y-4 p-4 sm:p-5" onSubmit={save}>
        <Field label={provider.secretLabel} htmlFor={id} description={provider.help}>
          <div className="flex gap-2">
            <input id={id} className={inputClass} autoComplete="off" spellCheck={false} type={reveal ? "text" : "password"}
              value={secret} maxLength={4096} onChange={(event) => setSecret(event.target.value)} disabled={Boolean(pending)}
              required={!status.configured} placeholder={status.configured ? "••••••••  Leave blank to keep the saved key" : "Enter the key"} />
            <button type="button" className={buttonClass} aria-label={reveal ? "Hide entered key" : "Reveal entered key"}
              aria-pressed={reveal} onClick={() => setReveal(!reveal)}>
              {reveal ? <RiEyeOffLine aria-hidden /> : <RiEyeLine aria-hidden />}
            </button>
          </div>
        </Field>
        {children?.({ values, setValues: (fields) => setValues((current) => ({ ...current, ...fields })),
          tables, loadTables: () => act("tables"), busy: Boolean(pending), configured: status.configured })}
        <div className="flex flex-wrap items-center gap-2">
          <button type="submit" className={primaryClass} disabled={Boolean(pending) || (status.configured && !dirty)}>Save configuration</button>
          <button type="button" className={buttonClass} disabled={!status.configured || Boolean(pending) || dirty} onClick={() => void act("test")}>
            {status.key === "emailit" ? "Test API connection" : "Test connection"}
          </button>
          {status.key === "emailit" && <button type="button" className={buttonClass} disabled={!status.configured || Boolean(pending) || dirty} onClick={() => void act("sender")}>Verify sender configuration</button>}
          {status.configured && <button type="button" className={buttonClass} disabled={Boolean(pending)} onClick={() => void act("disconnect")}>Disconnect</button>}
        </div>
        <div className="space-y-1 text-paragraph-xs text-text-sub-600" aria-live="polite">
          {pending && <p>{pending === "save" ? "Saving configuration…" : "Working…"}</p>}
          {note && <p>{note}</p>}
          {error && <p role="alert" className="text-error-base">{error}</p>}
          {status.lastSuccess && <p>Last successful connection · {new Date(status.lastSuccess).toLocaleString()}</p>}
          <Check check={status.check} label="Connection test" />
          <Check check={status.senderCheck} label="Sender check" />
        </div>
      </form>
    </section>
  );
}

"use client";

import { useState } from "react";
import * as Button from "@/components/alignui/button";
import { Frame, FrameHeader, FramePanel } from "@/components/analytics/kit/Frame";
import { useDialogs } from "@/components/DialogProvider";
import { Callout, Field } from "@/components/settings/SettingsKit";
import { NativeSelect, Pill, TextInput, when } from "@/components/social/kit";
import type { PublicConnection } from "@/lib/baserow/connections";
import { baserowApi, ConnectionPill, host, PURPOSE_LABEL, useAction } from "./kit";

/**
 * The organization's Baserow connections (Phase 1 API): health, default,
 * masked key hint, and adding one. Social Media's and Imported Leads'
 * connections are edited in their own pages; they are listed here so every
 * workspace can be pointed at any of them.
 */
export function ConnectionsSection({ connections, onChange }: { connections: PublicConnection[]; onChange: () => Promise<void> }) {
  const dialogs = useDialogs();
  const { busy, error, notice, run } = useAction();
  const [adding, setAdding] = useState(connections.length === 0);
  const active = connections.filter((c) => c.status !== "disconnected");

  return (
    <Frame>
      <FrameHeader
        title="Connections"
        description="Baserow accounts AgentSDR uses. Keys and passwords are encrypted here; only a masked hint is ever shown."
        actions={!adding && <Button.Root size="small" variant="neutral" mode="stroke" onClick={() => setAdding(true)}>Add connection</Button.Root>}
      />
      <FramePanel className="flex flex-col gap-3">
        {error && <Callout tone="error">{error}</Callout>}
        {notice && <Callout tone="success">{notice}</Callout>}
        {active.length === 0 && !adding && <p className="text-paragraph-sm text-text-sub-600">No Baserow connection yet.</p>}
        {active.length > 0 && (
          <ul className="divide-y divide-stroke-soft-200 rounded-xl ring-1 ring-inset ring-stroke-soft-200">
            {active.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
                <div className="min-w-0 flex-1">
                  <p className="flex flex-wrap items-center gap-2 text-label-sm text-text-strong-950">
                    {c.name}
                    {c.isDefault && <Pill tone="info">Default</Pill>}
                    <ConnectionPill status={c.status} />
                  </p>
                  <p className="mt-0.5 text-paragraph-xs text-text-sub-600">
                    {PURPOSE_LABEL[c.purpose]} · {host(c.origin)} · {c.authMethod === "password" ? `Sign-in ${c.accountEmail ?? ""}` : `Token ${c.keyHint ?? ""}`}
                    {" · "}checked {when(c.lastCheckedAt, "never")}
                    {c.storage !== "native" && <> · edited in {c.managedIn}</>}
                  </p>
                  {c.lastCheckResult && c.status !== "healthy" && <p className="mt-1 text-paragraph-xs text-error-base">{c.lastCheckResult}</p>}
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button.Root size="xsmall" variant="neutral" mode="stroke" disabled={busy !== null}
                    onClick={() => void run(`check-${c.id}`, () => baserowApi<{ ok: boolean; message: string }>(`connections/${c.id}/check`, { method: "POST" }), (r) => {
                      void onChange();
                      return r.ok ? `${c.name}: ${r.message}` : undefined;
                    })}>
                    {busy === `check-${c.id}` ? "Checking…" : "Check"}
                  </Button.Root>
                  {!c.isDefault && c.purpose === "general" && (
                    <Button.Root size="xsmall" variant="neutral" mode="stroke" disabled={busy !== null}
                      onClick={() => void run(`default-${c.id}`, () => baserowApi(`connections/${c.id}`, { method: "PATCH", body: { makeDefault: true } }), () => void onChange())}>
                      Make default
                    </Button.Root>
                  )}
                  {c.storage === "native" && (
                    <Button.Root size="xsmall" variant="error" mode="ghost" disabled={busy !== null}
                      onClick={async () => {
                        const ok = await dialogs.confirm({
                          title: `Disconnect ${c.name}?`,
                          description: "Its credentials are deleted from AgentSDR. Workspaces using it stop syncing (their AgentSDR webhooks are removed) and changes still waiting to sync are cancelled. Your data in Baserow stays as it is.",
                          confirmLabel: "Disconnect", variant: "error",
                        });
                        if (ok) void run(`delete-${c.id}`, () => baserowApi<{ cancelledSync?: number }>(`connections/${c.id}`, { method: "DELETE" }), (r) => {
                          void onChange();
                          const n = r?.cancelledSync ?? 0;
                          return n ? `Disconnected. ${n} change${n === 1 ? "" : "s"} waiting to sync to Baserow ${n === 1 ? "was" : "were"} cancelled; switching sync on again sends everything.` : "Disconnected.";
                        });
                      }}>
                      Disconnect
                    </Button.Root>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
        {adding && <AddConnection first={active.length === 0} onDone={async (saved) => { if (saved) await onChange(); setAdding(false); }} />}
      </FramePanel>
    </Frame>
  );
}

function AddConnection({ first, onDone }: { first: boolean; onDone: (saved: boolean) => Promise<void> }) {
  const { busy, error, run } = useAction();
  const [name, setName] = useState(first ? "Baserow Cloud" : "");
  const [purpose, setPurpose] = useState<"general" | "provisioning">("general");
  const [origin, setOrigin] = useState("https://api.baserow.io");
  const [authMethod, setAuthMethod] = useState<"token" | "password">("password");
  const [token, setToken] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [makeDefault, setMakeDefault] = useState(first);
  const ready = name.trim() && (authMethod === "token" ? token.trim() : email.trim() && password);

  return (
    <form
      className="grid gap-4 rounded-xl p-4 ring-1 ring-inset ring-stroke-soft-200 sm:grid-cols-2"
      onSubmit={(e) => {
        e.preventDefault();
        void run("add", () => baserowApi("connections", {
          method: "POST",
          body: { name, purpose, origin, authMethod, ...(authMethod === "token" ? { token } : { email, password }), ...(purpose === "general" && makeDefault ? { makeDefault: true } : {}) },
        }), () => {
          setToken("");
          setPassword("");
          void onDone(true);
        });
      }}
    >
      {error && <Callout tone="error" className="sm:col-span-2">{error}</Callout>}
      <Field label="Name" htmlFor="bc-name">
        <TextInput id="bc-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} autoComplete="off" />
      </Field>
      <Field label="Purpose" htmlFor="bc-purpose" description="Provisioning: a sign-in used only to build and fix structure.">
        <NativeSelect id="bc-purpose" value={purpose} onChange={(e) => setPurpose(e.target.value === "provisioning" ? "provisioning" : "general")} className="w-full">
          <option value="general">General</option>
          <option value="provisioning">Provisioning</option>
        </NativeSelect>
      </Field>
      <Field label="Host" htmlFor="bc-origin" description="https://api.baserow.io, or a self-hosted origin your administrator allowed.">
        <TextInput id="bc-origin" value={origin} onChange={(e) => setOrigin(e.target.value)} autoComplete="off" />
      </Field>
      <Field label="Sign in with" htmlFor="bc-auth" description="Fix automatically and finding workspaces need email and password; a database token reads and writes rows only.">
        <NativeSelect id="bc-auth" value={authMethod} onChange={(e) => setAuthMethod(e.target.value === "token" ? "token" : "password")} className="w-full">
          <option value="password">Email and password</option>
          <option value="token">Database token</option>
        </NativeSelect>
      </Field>
      {authMethod === "token" ? (
        <Field label="Database token" htmlFor="bc-token" className="sm:col-span-2">
          <TextInput id="bc-token" type="password" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" />
        </Field>
      ) : (
        <>
          <Field label="Email" htmlFor="bc-email">
            <TextInput id="bc-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="off" />
          </Field>
          <Field label="Password" htmlFor="bc-password">
            <TextInput id="bc-password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
          </Field>
        </>
      )}
      {purpose === "general" && (
        <label className="flex items-center gap-2 text-paragraph-sm text-text-strong-950 sm:col-span-2">
          <input type="checkbox" checked={makeDefault} onChange={(e) => setMakeDefault(e.target.checked)} className="size-4 accent-primary-base" />
          Make this the organization&apos;s default connection
        </label>
      )}
      <div className="flex flex-wrap items-center gap-2 sm:col-span-2">
        <Button.Root type="submit" size="small" disabled={!ready || busy !== null}>{busy ? "Checking and saving…" : "Check and save"}</Button.Root>
        <Button.Root type="button" size="small" variant="neutral" mode="ghost" onClick={() => void onDone(false)}>Cancel</Button.Root>
        <p className="text-paragraph-xs text-text-sub-600">Saving makes one read-only call to Baserow to check the sign-in.</p>
      </div>
    </form>
  );
}

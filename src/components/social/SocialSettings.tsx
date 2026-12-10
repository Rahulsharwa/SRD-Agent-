"use client";

import { useEffect, useMemo, useState } from "react";
import * as Button from "@/components/alignui/button";
import { Frame, FrameHeader, FramePanel } from "@/components/analytics/kit/Frame";
import { useDialogs } from "@/components/DialogProvider";
import { Callout, Field } from "@/components/settings/SettingsKit";
import { PLATFORMS, SOCIAL_PLATFORMS, type SocialAccountView, type SocialPlatform } from "@/lib/social/contract";
import type { FieldMapping, MappingCheck } from "@/lib/social/mapping";
import { ROW_FILTER_OPERATORS, ROW_LIMIT_MAX, type RowFilter, type RowFilterCondition, type RowFilterOperator } from "@/lib/social/rowFilter";
import type { ConnectionStatus, LoadedSettings } from "@/lib/social/settings.server";
import {
  AccountStatusPill,
  accountLabel,
  NativeSelect,
  PlatformIcon,
  Pill,
  socialApi,
  TextInput,
  when,
} from "./kit";

type Settings = { baserow: ConnectionStatus; zernio: ConnectionStatus; settings: LoadedSettings; accounts: SocialAccountView[] };
type TableInfo = { id: number; name: string; databaseId: number; databaseName: string | null };
type RowPreview = { count: number; shown: { recordId: number; title: string }[]; limit: number | null };
type FieldInfo = { id: number; name: string; type: string; readOnly: boolean };

const CONNECT_RESULT: Record<string, { tone: "success" | "warning" | "error"; text: string }> = {
  ok: { tone: "success", text: "Account connected." },
  declined: { tone: "warning", text: "The platform's authorization was cancelled. Nothing was connected." },
  invalid: { tone: "error", text: "That connect link expired or belongs to another organization. Start again." },
  failed: { tone: "error", text: "Zernio did not report the new account. Sync accounts, or try again." },
};

/**
 * Settings → Social Media. Admins connect Baserow (content) and Zernio
 * (publishing), map the content table, and manage the social accounts.
 * Secrets go up once and only masked hints come back (settings.server.ts).
 */
export function SocialSettings({ initial, connectResult }: { initial: Settings; connectResult: string | null }) {
  const [state, setState] = useState(initial);
  const reload = async () => setState(await socialApi<Settings>("settings"));
  const banner = connectResult ? CONNECT_RESULT[connectResult] : null;

  return (
    <div className="flex flex-col gap-6">
      <Callout tone="warning" title="Rotate the Zernio key before going live">
        A Zernio key that has ever been pasted into a chat, ticket or document should be treated as exposed. Revoke it in
        Zernio, create a new one, and enter the replacement only here. It is encrypted at rest and never shown again.
      </Callout>
      {banner && <Callout tone={banner.tone}>{banner.text}</Callout>}
      <BaserowSection status={state.baserow} onChange={reload} />
      {state.baserow.connected && <MappingSection settings={state.settings} onChange={reload} />}
      {state.baserow.connected && state.settings.tableId && <RowFilterSection settings={state.settings} onChange={reload} />}
      <ZernioSection status={state.zernio} onChange={reload} />
      {state.zernio.connected && <AccountsSection accounts={state.accounts} onChange={reload} />}
    </div>
  );
}

function useAction() {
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

function CheckLine({ status }: { status: ConnectionStatus }) {
  if (!status.check) return null;
  return (
    <p className={status.check.ok ? "text-paragraph-xs text-text-sub-600" : "text-paragraph-xs text-error-base"}>
      {status.check.message} · checked {when(status.check.checkedAt)}
    </p>
  );
}

/* ------------------------------------------------------------------ Baserow */

function BaserowSection({ status, onChange }: { status: ConnectionStatus; onChange: () => Promise<void> }) {
  const dialogs = useDialogs();
  const { busy, error, notice, run } = useAction();
  const [origin, setOrigin] = useState(status.values.origin ?? "https://api.baserow.io");
  const savedMethod = status.values.authMethod === "password" ? "password" : "token";
  const [authMethod, setAuthMethod] = useState<"token" | "password">(savedMethod);
  const [token, setToken] = useState("");
  const [email, setEmail] = useState(status.values.email ?? "");
  const [password, setPassword] = useState("");
  const keepsSecret = status.connected && authMethod === savedMethod && (authMethod === "token" || email.trim() === (status.values.email ?? ""));
  const canSubmit = authMethod === "token" ? keepsSecret || token.trim() !== "" : email.trim() !== "" && (keepsSecret || password !== "");

  return (
    <Frame>
      <FrameHeader
        title="Baserow"
        description="Where n8n writes the social content. AgentSDR reads it and writes back only the mapped review and publishing fields."
        actions={status.connected ? <Pill tone={status.check?.ok === false ? "error" : "success"}>{status.check?.ok === false ? "Check failed" : "Connected"}</Pill> : <Pill>Not connected</Pill>}
      />
      <FramePanel className="flex flex-col gap-4">
        {error && <Callout tone="error">{error}</Callout>}
        {notice && <Callout tone="success">{notice}</Callout>}
        <form
          className="grid gap-4 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            void run("save", () => socialApi("settings/baserow", { method: "PUT", body: { origin, authMethod, token, email, password } }), () => {
              setToken("");
              setPassword("");
              void onChange();
              return authMethod === "token" ? "Saved. The check only read the token and the table list." : "Saved. The check only signed in and read the table list.";
            });
          }}
        >
          <Field label="Authentication" htmlFor="baserow-auth" description="A database token is recommended. Username & password signs in as the account (like n8n's older Baserow credential) and also shows database names.">
            <NativeSelect id="baserow-auth" value={authMethod} onChange={(e) => setAuthMethod(e.target.value === "password" ? "password" : "token")} className="w-full">
              <option value="token">Database token</option>
              <option value="password">Username &amp; password</option>
            </NativeSelect>
          </Field>
          <Field label="Host" htmlFor="baserow-origin" description="https://api.baserow.io, or a self-hosted origin your administrator allowed.">
            <TextInput id="baserow-origin" value={origin} onChange={(e) => setOrigin(e.target.value)} autoComplete="off" />
          </Field>
          {authMethod === "token" ? (
            <Field
              label="Database token"
              htmlFor="baserow-token"
              description={status.hints.token && savedMethod === "token" ? `Saved: ${status.hints.token}. Leave blank to keep it.` : "Read and update permission on the content table is enough."}
            >
              <TextInput id="baserow-token" type="password" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="new-password" placeholder={savedMethod === "token" ? status.hints.token ?? "Paste the token" : "Paste the token"} />
            </Field>
          ) : (
            <>
              <Field label="Username" htmlFor="baserow-email" description="The email you sign in to Baserow with.">
                <TextInput id="baserow-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="off" placeholder="you@company.com" />
              </Field>
              <Field label="Password" htmlFor="baserow-password" description={keepsSecret ? "Saved. Leave blank to keep it." : "Encrypted at rest; never shown again."}>
                <TextInput id="baserow-password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" placeholder={keepsSecret ? "••••••••" : ""} />
              </Field>
            </>
          )}
          <div className="flex flex-wrap items-center gap-2 sm:col-span-2">
            <Button.Root type="submit" variant="primary" mode="filled" size="small" disabled={busy !== null || !canSubmit}>
              {busy === "save" ? "Checking…" : status.connected ? "Save" : "Connect"}
            </Button.Root>
            {status.connected && (
              <>
                <Button.Root
                  type="button" variant="neutral" mode="stroke" size="small" disabled={busy !== null}
                  onClick={() => void run("test", () => socialApi<{ ok: boolean; message: string; mapping?: MappingCheck }>("settings/baserow/test", { body: {} }), (r) => {
                    void onChange();
                    return r.mapping ? `${r.message} Mapping: ${r.mapping.writable ? "ready for writes" : `${r.mapping.problems.length} problem(s)`}.` : r.message;
                  })}
                >
                  {busy === "test" ? "Testing…" : "Test connection"}
                </Button.Root>
                <Button.Root
                  type="button" variant="error" mode="ghost" size="small" disabled={busy !== null}
                  onClick={async () => {
                    const ok = await dialogs.confirm({ title: "Disconnect Baserow?", description: "Posts stop loading and no status is written back until it is connected again. Pending Baserow updates wait.", confirmLabel: "Disconnect", variant: "error" });
                    if (ok) void run("delete", () => socialApi("settings/baserow", { method: "DELETE" }), () => void onChange());
                  }}
                >
                  Disconnect
                </Button.Root>
              </>
            )}
          </div>
        </form>
        <CheckLine status={status} />
      </FramePanel>
    </Frame>
  );
}

/* ------------------------------------------------------------------ Mapping */

const REVIEW_ROLES: { key: keyof FieldMapping["review"]; label: string }[] = [
  { key: "status", label: "Approval status" },
  { key: "feedback", label: "Feedback" },
  { key: "reviewer", label: "Approved / reviewed by" },
  { key: "reviewedAt", label: "Approval time" },
  { key: "contentUpdatedAt", label: "Content updated time" },
  { key: "publishStatus", label: "Publish status (roll-up)" },
];
const CONTENT_ROLES = ["caption", "hashtags", "cta", "media"] as const;

function MappingSection({ settings, onChange }: { settings: LoadedSettings; onChange: () => Promise<void> }) {
  const { busy, error, notice, run } = useAction();
  const [tables, setTables] = useState<TableInfo[]>([]);
  const [tableId, setTableId] = useState<number | null>(settings.tableId);
  const [databaseId, setDatabaseId] = useState<number | null>(null);
  const [fields, setFields] = useState<FieldInfo[]>([]);
  const [dispatchFieldsFor, setDispatchFieldsFor] = useState<{ tableId: number; fields: FieldInfo[] } | null>(null);
  const [mapping, setMapping] = useState<FieldMapping>(settings.mapping);
  const [check, setCheck] = useState<MappingCheck | null>(settings.mappingCheck);

  useEffect(() => {
    void run("tables", () => socialApi<{ tables: TableInfo[]; fields: FieldInfo[] }>(`settings/baserow/tables${tableId ? `?tableId=${tableId}` : ""}`), (r) => {
      setTables(r.tables);
      setFields(r.fields);
      const current = r.tables.find((t) => t.id === tableId);
      if (current) setDatabaseId(current.databaseId);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reload fields when the table changes only
  }, [tableId]);
  const dispatchTableId = mapping.dispatchTable?.tableId ?? null;
  useEffect(() => {
    if (!dispatchTableId) return;
    void socialApi<{ fields: FieldInfo[] }>(`settings/baserow/tables?tableId=${dispatchTableId}`)
      .then((r) => setDispatchFieldsFor({ tableId: dispatchTableId, fields: r.fields }), () => setDispatchFieldsFor({ tableId: dispatchTableId, fields: [] }));
  }, [dispatchTableId]);
  const dispatchFields = dispatchFieldsFor && dispatchFieldsFor.tableId === dispatchTableId ? dispatchFieldsFor.fields : [];

  const names = useMemo(() => fields.map((f) => f.name), [fields]);
  const databases = useMemo(() => {
    const seen = new Map<number, string>();
    for (const t of tables) if (!seen.has(t.databaseId)) seen.set(t.databaseId, t.databaseName ?? `Database #${t.databaseId}`);
    return [...seen].map(([id, name]) => ({ id, name }));
  }, [tables]);
  const tablesInDatabase = tables.filter((t) => databaseId === null || t.databaseId === databaseId);
  const fieldSelect = (value: string | undefined, onSelect: (name: string | undefined) => void, opts: { optional?: boolean; writable?: boolean; label: string }) => (
    <NativeSelect aria-label={opts.label} value={value ?? ""} onChange={(e) => onSelect(e.target.value || undefined)} className="w-full">
      <option value="">{opts.optional ? "— not mapped —" : "Choose a field"}</option>
      {value && !names.includes(value) && <option value={value}>{value} (missing)</option>}
      {fields.map((f) => (
        <option key={f.id} value={f.name} disabled={opts.writable && f.readOnly}>
          {f.name} · {f.type}{f.readOnly ? " · read-only" : ""}
        </option>
      ))}
    </NativeSelect>
  );

  const setPlatform = (platform: SocialPlatform, role: (typeof CONTENT_ROLES)[number], name: string | undefined) =>
    setMapping((m) => {
      const current = m.platforms[platform] ?? { caption: "" };
      const next = { ...current, [role]: name ?? (role === "caption" ? "" : undefined) };
      const platforms = { ...m.platforms };
      if (!next.caption && !next.hashtags && !next.cta && !next.media) delete platforms[platform];
      else platforms[platform] = next as typeof current;
      return { ...m, platforms };
    });

  return (
    <Frame>
      <FrameHeader
        title="Content table and field mapping"
        description="Each AgentSDR role points at one of your Baserow columns by name. Content columns are only read; nothing else in the row is touched, so the n8n workflow keeps working."
        actions={settings.writesEnabled ? <Pill tone="success">Writes enabled</Pill> : <Pill tone="warning">Writes off until the mapping validates</Pill>}
      />
      <FramePanel className="flex flex-col gap-5">
        {error && <Callout tone="error">{error}</Callout>}
        {notice && <Callout tone="success">{notice}</Callout>}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Database name or ID" htmlFor="social-database">
            <NativeSelect id="social-database" value={databaseId ?? ""} className="w-full"
              onChange={(e) => {
                const next = Number(e.target.value) || null;
                setDatabaseId(next);
                if (next && tableId && !tables.some((t) => t.id === tableId && t.databaseId === next)) setTableId(null);
              }}>
              <option value="">All databases</option>
              {databases.map((d) => <option key={d.id} value={d.id}>{d.name} (#{d.id})</option>)}
            </NativeSelect>
          </Field>
          <Field label="Table name or ID" htmlFor="social-table">
            <NativeSelect id="social-table" value={tableId ?? ""} onChange={(e) => {
              const next = Number(e.target.value) || null;
              setTableId(next);
              const table = tables.find((t) => t.id === next);
              if (table) setDatabaseId(table.databaseId);
            }} className="w-full">
              <option value="">Choose the table n8n writes to</option>
              {tablesInDatabase.map((t) => <option key={t.id} value={t.id}>{t.name} (#{t.id})</option>)}
            </NativeSelect>
          </Field>
        </div>

        {tableId && fields.length > 0 && (
          <>
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="Asset ID">{fieldSelect(mapping.assetId, (n) => setMapping((m) => ({ ...m, assetId: n ?? "" })), { label: "Asset ID" })}</Field>
              <Field label="Title">{fieldSelect(mapping.title, (n) => setMapping((m) => ({ ...m, title: n ?? "" })), { label: "Title" })}</Field>
              <Field label="Campaign" optional>{fieldSelect(mapping.campaign, (n) => setMapping((m) => ({ ...m, campaign: n })), { optional: true, label: "Campaign" })}</Field>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full min-w-[640px] text-left text-paragraph-xs">
                <thead className="text-text-sub-600">
                  <tr>
                    <th className="py-1.5 pr-3 font-medium">Platform</th>
                    {CONTENT_ROLES.map((r) => <th key={r} className="py-1.5 pr-3 font-medium capitalize">{r === "cta" ? "CTA" : r}</th>)}
                  </tr>
                </thead>
                <tbody className="divide-y divide-stroke-soft-200">
                  {SOCIAL_PLATFORMS.map((platform) => (
                    <tr key={platform}>
                      <td className="py-2 pr-3 whitespace-nowrap"><span className="inline-flex items-center gap-1.5 text-label-xs text-text-strong-950"><PlatformIcon platform={platform} />{PLATFORMS[platform].label}</span></td>
                      {CONTENT_ROLES.map((role) => (
                        <td key={role} className="py-2 pr-3">
                          {fieldSelect(mapping.platforms[platform]?.[role] || undefined, (n) => setPlatform(platform, role, n), { optional: true, label: `${PLATFORMS[platform].label} ${role}` })}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div>
              <p className="mb-2 text-label-sm text-text-strong-950">Review fields AgentSDR writes</p>
              <p className="mb-3 text-paragraph-xs text-text-sub-600">
                Add these columns in Baserow if they do not exist (text, long text, date, or a single select whose options match the statuses). They must not be content columns.
              </p>
              <div className="grid gap-4 sm:grid-cols-3">
                {REVIEW_ROLES.map(({ key, label }) => (
                  <Field key={key} label={label} optional={key === "publishStatus" || key === "contentUpdatedAt"}>
                    {fieldSelect(mapping.review[key], (n) => setMapping((m) => ({ ...m, review: { ...m.review, [key]: n ?? "" } })), { writable: true, optional: key === "publishStatus" || key === "contentUpdatedAt", label })}
                  </Field>
                ))}
              </div>
            </div>

            <Field label="Dispatch table" optional description="A second table that gets one row per dispatch (platform + account), updated by Dispatch ID, with every publishing field.">
              <NativeSelect
                value={dispatchTableId ?? ""}
                className="sm:max-w-sm"
                onChange={(e) => {
                  const id = Number(e.target.value) || null;
                  setMapping((m) => ({ ...m, dispatchTable: id ? { tableId: id, fields: m.dispatchTable?.fields ?? defaultDispatchFields() } : undefined }));
                }}
              >
                <option value="">— none (only the roll-up on the content row) —</option>
                {tables.filter((t) => t.id !== tableId).map((t) => <option key={t.id} value={t.id}>{t.name} (#{t.id})</option>)}
              </NativeSelect>
            </Field>
            {mapping.dispatchTable && dispatchFields.length > 0 && (
              <p className="text-paragraph-xs text-text-sub-600">
                Expected columns: {Object.values(mapping.dispatchTable.fields).join(", ")}.{" "}
                Missing: {Object.values(mapping.dispatchTable.fields).filter((n) => !dispatchFields.some((f) => f.name === n)).join(", ") || "none"}.
              </p>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <Button.Root
                variant="primary" mode="filled" size="small" disabled={busy !== null}
                onClick={() => void run("mapping", () => socialApi<MappingCheck>("settings/baserow/mapping", { method: "PUT", body: { tableId, mapping } }), (r) => {
                  setCheck(r);
                  void onChange();
                  return r.writable ? "Mapping saved and validated. Writes are enabled." : undefined;
                })}
              >
                {busy === "mapping" ? "Validating…" : "Validate and save mapping"}
              </Button.Root>
            </div>
          </>
        )}

        {check && (
          <div className="flex flex-col gap-2">
            {check.problems.length > 0 && (
              <Callout tone="error" title="Fix these before AgentSDR writes to Baserow">
                <ul className="list-disc pl-4">
                  {check.problems.map((p, i) => <li key={i}><strong>{p.role}</strong> “{p.field}”: {p.problem}</li>)}
                </ul>
              </Callout>
            )}
            {check.warnings.length > 0 && (
              <Callout tone="info">
                <ul className="list-disc pl-4">{check.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>
              </Callout>
            )}
          </div>
        )}
      </FramePanel>
    </Frame>
  );
}

function defaultDispatchFields(): Record<string, string> {
  return {
    dispatchId: "Dispatch ID", assetId: "Asset ID", recordId: "Content Record ID", platform: "Platform", accountId: "Account ID",
    approvedAt: "Approved At", scheduledFor: "Scheduled For", status: "Publish Status", zernioPostId: "Zernio Post ID",
    platformPostId: "Platform Post ID", publishedAt: "Published At", postUrl: "Post URL", lastError: "Last Error",
    retryCount: "Retry Count", lastAttemptAt: "Last Attempt At",
  };
}

/* --------------------------------------------------------------- Row filter */

const OPERATOR_OPTIONS = Object.entries(ROW_FILTER_OPERATORS) as [RowFilterOperator, (typeof ROW_FILTER_OPERATORS)[RowFilterOperator]][];

/**
 * Which rows of the content table are posts — the n8n Baserow node's
 * Filters and Limit. Baserow applies them; Preview runs them without saving.
 */
function RowFilterSection({ settings, onChange }: { settings: LoadedSettings; onChange: () => Promise<void> }) {
  const { busy, error, notice, run } = useAction();
  const [fields, setFields] = useState<FieldInfo[]>([]);
  const [match, setMatch] = useState<RowFilter["match"]>(settings.rowFilter.match);
  const [conditions, setConditions] = useState<RowFilterCondition[]>(settings.rowFilter.conditions);
  const [limit, setLimit] = useState(settings.rowFilter.limit ? String(settings.rowFilter.limit) : "");
  const [preview, setPreview] = useState<RowPreview | null>(null);

  useEffect(() => {
    void socialApi<{ fields: FieldInfo[] }>(`settings/baserow/tables?tableId=${settings.tableId}`).then((r) => setFields(r.fields), () => setFields([]));
  }, [settings.tableId]);

  const body = () => ({ match, conditions, limit: limit.trim() === "" ? null : Number(limit) });
  const update = (index: number, patch: Partial<RowFilterCondition>) =>
    setConditions((list) => list.map((c, i) => (i === index ? { ...c, ...patch } : c)));
  const summary = (r: RowPreview) => {
    const shown = r.limit ? Math.min(r.count, r.limit) : r.count;
    return `${r.count} row${r.count === 1 ? "" : "s"} match${r.limit ? `; the Posts board will show the first ${shown}` : ""}.`;
  };

  return (
    <Frame>
      <FrameHeader
        title="Filters and limit"
        description="Which rows of the content table are posts, like the Filters and Limit of n8n's Baserow node. Baserow applies them; no filter means every row."
        actions={settings.rowFilter.conditions.length || settings.rowFilter.limit ? <Pill tone="info">Filter on</Pill> : <Pill>All rows</Pill>}
      />
      <FramePanel className="flex flex-col gap-4">
        {error && <Callout tone="error">{error}</Callout>}
        {notice && <Callout tone="success">{notice}</Callout>}
        {conditions.length > 1 && (
          <Field label="Match" htmlFor="row-filter-match">
            <NativeSelect id="row-filter-match" value={match} onChange={(e) => setMatch(e.target.value === "OR" ? "OR" : "AND")} className="sm:max-w-xs">
              <option value="AND">All filters (AND)</option>
              <option value="OR">Any filter (OR)</option>
            </NativeSelect>
          </Field>
        )}
        {conditions.length === 0 ? (
          <p className="text-paragraph-xs text-text-soft-400">No filters: every row of the table is a post.</p>
        ) : (
          <ul className="flex flex-col gap-3">
            {conditions.map((c, index) => {
              const needsValue = ROW_FILTER_OPERATORS[c.op].needsValue;
              return (
                <li key={index} className="grid gap-2 rounded-xl p-3 ring-1 ring-inset ring-stroke-soft-200 sm:grid-cols-[1fr_1fr_1fr_auto] sm:items-end">
                  <Field label={`Field ${index + 1}`} htmlFor={`row-filter-field-${index}`}>
                    <NativeSelect id={`row-filter-field-${index}`} value={c.field} onChange={(e) => update(index, { field: e.target.value })} className="w-full">
                      <option value="">Choose a field</option>
                      {c.field && !fields.some((f) => f.name === c.field) && <option value={c.field}>{c.field} (missing)</option>}
                      {fields.map((f) => <option key={f.id} value={f.name}>{f.name}</option>)}
                    </NativeSelect>
                  </Field>
                  <Field label="Filter" htmlFor={`row-filter-op-${index}`}>
                    <NativeSelect id={`row-filter-op-${index}`} value={c.op} onChange={(e) => update(index, { op: e.target.value as RowFilterOperator })} className="w-full">
                      {OPERATOR_OPTIONS.map(([op, info]) => <option key={op} value={op}>{info.label}</option>)}
                    </NativeSelect>
                  </Field>
                  <Field label="Value" htmlFor={`row-filter-value-${index}`}>
                    <TextInput id={`row-filter-value-${index}`} value={needsValue ? c.value : ""} disabled={!needsValue}
                      placeholder={needsValue ? "e.g. Posted" : "No value needed"} onChange={(e) => update(index, { value: e.target.value })} className="w-full" />
                  </Field>
                  <Button.Root type="button" variant="error" mode="ghost" size="small" aria-label={`Remove filter ${index + 1}`}
                    onClick={() => setConditions((list) => list.filter((_, i) => i !== index))}>
                    Remove
                  </Button.Root>
                </li>
              );
            })}
          </ul>
        )}
        <div>
          <Button.Root type="button" variant="neutral" mode="stroke" size="xsmall" disabled={conditions.length >= 20}
            onClick={() => setConditions((list) => [...list, { field: fields[0]?.name ?? "", op: "contains", value: "" }])}>
            + Add filter
          </Button.Root>
        </div>
        <Field label="Limit" htmlFor="row-filter-limit" optional description={`Only the first N matching rows (1–${ROW_LIMIT_MAX}). Blank returns all.`}>
          <TextInput id="row-filter-limit" inputMode="numeric" value={limit} onChange={(e) => setLimit(e.target.value.replace(/[^0-9]/g, ""))} placeholder="All" className="sm:max-w-[10rem]" />
        </Field>
        <div className="flex flex-wrap items-center gap-2">
          <Button.Root type="button" variant="neutral" mode="stroke" size="small" disabled={busy !== null}
            onClick={() => void run("preview", () => socialApi<RowPreview>("settings/baserow/filter", { body: body() }), (r) => { setPreview(r); return undefined; })}>
            {busy === "preview" ? "Running…" : "Test filter"}
          </Button.Root>
          <Button.Root type="button" variant="primary" mode="filled" size="small" disabled={busy !== null}
            onClick={() => void run("save-filter", () => socialApi<RowPreview>("settings/baserow/filter", { method: "PUT", body: body() }), (r) => {
              setPreview(r);
              void onChange();
              return `Saved. ${summary(r)}`;
            })}>
            {busy === "save-filter" ? "Saving…" : "Save filters"}
          </Button.Root>
        </div>
        {preview && (
          <div className="flex flex-col gap-1.5 rounded-xl bg-bg-weak-50 p-3">
            <p className="text-label-sm text-text-strong-950">{summary(preview)}</p>
            {preview.shown.length > 0 && (
              <ul className="text-paragraph-xs text-text-sub-600">
                {preview.shown.map((row) => <li key={row.recordId}>#{row.recordId} · {row.title || "(no title)"}</li>)}
              </ul>
            )}
          </div>
        )}
      </FramePanel>
    </Frame>
  );
}

/* ------------------------------------------------------------------- Zernio */

function ZernioSection({ status, onChange }: { status: ConnectionStatus; onChange: () => Promise<void> }) {
  const dialogs = useDialogs();
  const { busy, error, notice, run } = useAction();
  const [apiKey, setApiKey] = useState("");

  return (
    <Frame>
      <FrameHeader
        title="Zernio"
        description="Publishes approved posts and reads their analytics. Get a key in Zernio under Settings → API keys."
        actions={status.connected ? <Pill tone={status.check?.ok === false ? "error" : "success"}>{status.check?.ok === false ? "Check failed" : "Connected"}</Pill> : <Pill>Not connected</Pill>}
      />
      <FramePanel className="flex flex-col gap-4">
        {error && <Callout tone="error">{error}</Callout>}
        {notice && <Callout tone="success">{notice}</Callout>}
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void run("save", () => socialApi("settings/zernio", { method: "PUT", body: { apiKey } }), () => {
              setApiKey("");
              void onChange();
              return "Saved. The check only listed your Zernio profiles.";
            });
          }}
        >
          <Field
            label="API key"
            htmlFor="zernio-key"
            description={status.hints.apiKey ? `Saved: ${status.hints.apiKey}. Paste a new key to replace it.` : "Starts with sk_. Stored encrypted; never shown again."}
          >
            <TextInput id="zernio-key" type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} autoComplete="new-password" placeholder={status.hints.apiKey ?? "sk_…"} className="sm:max-w-md" />
          </Field>
          <div className="flex flex-wrap items-center gap-2">
            <Button.Root type="submit" variant="primary" mode="filled" size="small" disabled={busy !== null || !apiKey.trim()}>
              {busy === "save" ? "Checking…" : status.connected ? "Replace key" : "Connect"}
            </Button.Root>
            {status.connected && (
              <>
                <Button.Root type="button" variant="neutral" mode="stroke" size="small" disabled={busy !== null}
                  onClick={() => void run("test", () => socialApi<{ message: string }>("settings/zernio/test", { body: {} }), (r) => { void onChange(); return r.message; })}>
                  {busy === "test" ? "Testing…" : "Test connection"}
                </Button.Root>
                <Button.Root type="button" variant="neutral" mode="stroke" size="small" disabled={busy !== null}
                  onClick={() => void run("webhook", () => socialApi<{ url: string }>("settings/zernio/webhook", { body: {} }), (r) => `Webhook registered: ${r.url.split("?")[0]}`)}>
                  {busy === "webhook" ? "Registering…" : "Register webhook"}
                </Button.Root>
                <Button.Root type="button" variant="error" mode="ghost" size="small" disabled={busy !== null}
                  onClick={async () => {
                    const ok = await dialogs.confirm({ title: "Disconnect Zernio?", description: "Nothing publishes until a key is saved again. Scheduled dispatches wait; connected accounts stay connected in Zernio.", confirmLabel: "Disconnect", variant: "error" });
                    if (ok) void run("delete", () => socialApi("settings/zernio", { method: "DELETE" }), () => void onChange());
                  }}>
                  Disconnect
                </Button.Root>
              </>
            )}
          </div>
        </form>
        <CheckLine status={status} />
        {status.connected && (
          <p className="text-paragraph-xs text-text-soft-400">
            Webhook deliveries are verified with a signing secret ({status.hints.webhookSecret ?? "generated"}) and need the app&apos;s public HTTPS address.
            Without them, publishing status is polled every minute.
          </p>
        )}
      </FramePanel>
    </Frame>
  );
}

/* ----------------------------------------------------------------- Accounts */

function AccountsSection({ accounts, onChange }: { accounts: SocialAccountView[]; onChange: () => Promise<void> }) {
  const dialogs = useDialogs();
  const { busy, error, notice, run } = useAction();
  const [idDrafts, setIdDrafts] = useState<Partial<Record<SocialPlatform, string>>>({});

  const addById = (platform: SocialPlatform) =>
    run(`byid-${platform}`, () => socialApi<SocialAccountView>("accounts/by-id", { body: { platform, accountId: (idDrafts[platform] ?? "").trim() } }), (r) => {
      setIdDrafts((d) => ({ ...d, [platform]: "" }));
      void onChange();
      return `${accountLabel(r)} added. Test: ${r.lastCheckMessage ?? r.status}`;
    });

  const connect = (platform: SocialPlatform) =>
    run(`connect-${platform}`, () => socialApi<{ authUrl: string }>("accounts/connect", { body: { platform } }), (r) => {
      window.location.assign(r.authUrl);
    });

  return (
    <Frame>
      <FrameHeader
        title="Social accounts"
        description="Connect through each platform's own authorization in Zernio, or paste the Zernio account ID of one already connected there. Test checks the authorization only; it never posts."
        actions={
          <Button.Root variant="neutral" mode="stroke" size="xsmall" disabled={busy !== null}
            onClick={() => void run("sync", () => socialApi("accounts", { body: {} }), () => { void onChange(); return "Accounts re-read from Zernio."; })}>
            {busy === "sync" ? "Syncing…" : "Sync accounts"}
          </Button.Root>
        }
      />
      <FramePanel className="flex flex-col gap-4">
        {error && <Callout tone="error">{error}</Callout>}
        {notice && <Callout tone="success">{notice}</Callout>}
        <ul className="grid gap-3 md:grid-cols-2">
          {SOCIAL_PLATFORMS.map((platform) => {
            const info = PLATFORMS[platform];
            const own = accounts.filter((a) => a.platform === platform && a.status !== "disconnected");
            return (
              <li key={platform} className="flex flex-col gap-2 rounded-xl p-3 ring-1 ring-inset ring-stroke-soft-200">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-2 text-label-sm text-text-strong-950">
                    <PlatformIcon platform={platform} className="size-5" />
                    {info.label}
                  </span>
                  <Button.Root variant="neutral" mode="stroke" size="xsmall" disabled={busy !== null} onClick={() => void connect(platform)}>
                    {busy === `connect-${platform}` ? "Opening…" : own.length ? "Connect another" : "Connect"}
                  </Button.Root>
                </div>
                {info.publishUnavailable && (
                  <p className="text-paragraph-xs text-warning-dark">Publishing unavailable: {info.publishUnavailable}</p>
                )}
                <form className="flex gap-1.5" onSubmit={(e) => { e.preventDefault(); if ((idDrafts[platform] ?? "").trim()) void addById(platform); }}>
                  <TextInput
                    aria-label={`${info.label} account ID`}
                    placeholder={`${info.label} account ID (Zernio)`}
                    value={idDrafts[platform] ?? ""}
                    onChange={(e) => setIdDrafts((d) => ({ ...d, [platform]: e.target.value }))}
                    className="h-8 flex-1 font-mono text-paragraph-xs"
                    spellCheck={false}
                    autoComplete="off"
                  />
                  <Button.Root type="submit" variant="neutral" mode="stroke" size="xsmall" disabled={busy !== null || !(idDrafts[platform] ?? "").trim()}>
                    {busy === `byid-${platform}` ? "Testing…" : "Add & test"}
                  </Button.Root>
                </form>
                {own.length === 0 ? (
                  <p className="text-paragraph-xs text-text-soft-400">No account connected.</p>
                ) : (
                  <ul className="divide-y divide-stroke-soft-200">
                    {own.map((account) => (
                      <li key={account.id} className="flex flex-col gap-1.5 py-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-label-sm text-text-strong-950">{accountLabel(account)}</span>
                          {account.username && account.displayName && <span className="text-paragraph-xs text-text-sub-600">@{account.username.replace(/^@/, "")}</span>}
                          <AccountStatusPill status={account.status} />
                          {account.isDefault && <Pill tone="info">Default</Pill>}
                        </div>
                        <p className="text-paragraph-xs text-text-soft-400">
                          ID <code>{account.zernioAccountId}</code> · {account.lastCheckedAt ? `checked ${when(account.lastCheckedAt)}` : "not checked yet"}
                          {account.lastCheckMessage && ` · ${account.lastCheckMessage}`}
                        </p>
                        <div className="flex flex-wrap gap-1.5">
                          <Button.Root variant="neutral" mode="ghost" size="xxsmall" disabled={busy !== null}
                            onClick={() => void run(`test-${account.id}`, () => socialApi<SocialAccountView>(`accounts/${account.id}/test`, { body: {} }), (r) => { void onChange(); return `${accountLabel(r)}: ${r.lastCheckMessage ?? r.status}`; })}>
                            {busy === `test-${account.id}` ? "Testing…" : "Test"}
                          </Button.Root>
                          <Button.Root variant="neutral" mode="ghost" size="xxsmall" disabled={busy !== null} onClick={() => void connect(platform)}>Reconnect</Button.Root>
                          {!account.isDefault && (
                            <Button.Root variant="neutral" mode="ghost" size="xxsmall" disabled={busy !== null}
                              onClick={() => void run(`default-${account.id}`, () => socialApi(`accounts/${account.id}/default`, { body: {} }), () => void onChange())}>
                              Make default
                            </Button.Root>
                          )}
                          <Button.Root variant="error" mode="ghost" size="xxsmall" disabled={busy !== null}
                            onClick={async () => {
                              const ok = await dialogs.confirm({
                                title: `Disconnect ${accountLabel(account)}?`,
                                description: "It is removed from Zernio, and its scheduled or waiting dispatches are cancelled. Published posts stay on the platform.",
                                confirmLabel: "Disconnect", variant: "error",
                              });
                              if (ok) void run(`delete-${account.id}`, () => socialApi(`accounts/${account.id}`, { method: "DELETE" }), () => void onChange());
                            }}>
                            Disconnect
                          </Button.Root>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      </FramePanel>
    </Frame>
  );
}

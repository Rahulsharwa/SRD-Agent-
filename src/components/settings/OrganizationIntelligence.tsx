"use client";

import { useId, useState } from "react";
import Link from "next/link";
import { RiAddLine, RiSearchLine } from "@remixicon/react";
import { Field } from "@/components/settings/SettingsKit";
import { buttonClass, inputClass, primaryClass } from "@/components/v2/controls";
import {
  blankFields, blankProfile, PROFILE_SECTIONS, SERVICE_FIELDS,
  type OrganizationProfile, type ProfileHistory, type ProfileRevision, type WebsiteProposal,
} from "@/lib/organization-intelligence/profile";
import { useDialogs } from "@/components/DialogProvider";

const endpoint = "/api/settings/organization-intelligence";
const panel = "space-y-4 rounded-xl border border-stroke-soft-200 bg-bg-white-0 p-4 sm:p-5";
const shortFields = new Set(["name", "website", "logo", "industry", "location", "language", "tone", "length", "cta", "subject"]);

async function profileRequest<T>(url: string, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(url, { method, ...(body ? {
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  } : {}) });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.error ?? "The request could not be completed.");
  return data;
}

function FormFields<Key extends string>({
  labels, values, change,
}: {
  labels: Record<Key, string>; values: Record<Key, string>; change: (key: Key, value: string) => void;
}) {
  const base = useId();
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {(Object.keys(labels) as Key[]).map((key) => {
        const id = `${base}-${key}`;
        const props = {
          id, value: values[key], maxLength: 2_000, className: inputClass,
          onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => change(key, event.target.value),
        };
        return (
          <Field key={key} label={labels[key]} htmlFor={id}>
            {shortFields.has(key) ? <input {...props} /> : <textarea {...props} rows={3} />}
          </Field>
        );
      })}
    </div>
  );
}

function addFindings(profile: OrganizationProfile, facts: WebsiteProposal["facts"]): OrganizationProfile {
  const draft = structuredClone(profile);
  const targets = {
    company_name: [draft.company, "name"], industry: [draft.company, "industry"], description: [draft.company, "description"],
    location: [draft.company, "location"], background: [draft.company, "background"], proof: [draft.company, "proof"], contact: [draft.company, "contact"],
    industries: [draft.sales, "industries"], positions: [draft.sales, "positions"],
    value_propositions: [draft.sales, "valuePropositions"], positioning: [draft.sales, "positioning"],
  } satisfies Record<string, [Record<string, string>, string]>;
  for (const { field, value } of facts) {
    if (field === "service") {
      if (draft.services.length < 20 && !draft.services.some(({ name }) => name.toLowerCase() === value.toLowerCase())) {
        draft.services.push({ ...blankFields(SERVICE_FIELDS), name: value });
      }
    } else {
      const [section, key]: [Record<string, string>, string] = targets[field];
      if (!section[key]) section[key] = value;
    }
  }
  return draft;
}

export function OrganizationIntelligence({ current, revisions, organizationName }: {
  current: ProfileRevision | null; revisions: ProfileHistory; organizationName: string;
}) {
  const [approved, setApproved] = useState(current);
  const dialogs = useDialogs();
  const [history, setHistory] = useState(revisions);
  const [draft, setDraft] = useState(() => current?.profile ?? blankProfile(organizationName));
  const [proposal, setProposal] = useState<WebsiteProposal | null>(null);
  const [selected, setSelected] = useState<number[]>([]);
  const [revision, setRevision] = useState("");
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [section, setSection] = useState<"company" | "services" | "sales" | "communication">("company");
  const companyWebsite = draft.company.website.trim();
  const dirty = !approved || JSON.stringify(approved.profile) !== JSON.stringify(draft);

  async function action(task: string, perform: () => Promise<void>) {
    setBusy(task);
    setNotice("");
    setError("");
    try { await perform(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "The request could not be completed."); }
    finally { setBusy(""); }
  }

  function analyze() {
    return action("analysis", async () => {
      setProposal(null);
      setSelected([]);
      const result = await profileRequest<WebsiteProposal>(`${endpoint}/analyze`, "POST", { website: companyWebsite });
      setProposal(result);
      setNotice(result.facts.length || result.suggestions.length ? "Review the evidence and suggestions before updating your draft." : "The website analysis returned no supported findings.");
    });
  }

  function approve() {
    return action("approval", async () => {
      const saved = await profileRequest<ProfileRevision>(endpoint, "PUT", { baseVersion: approved?.version ?? 0, profile: draft });
      setApproved(saved);
      setDraft(saved.profile);
      setHistory((items) => [{ version: saved.version, approvedAt: saved.approvedAt }, ...items].slice(0, 30));
      setNotice(`Approved version ${saved.version}.`);
    });
  }

  function loadRevision() {
    return action("history", async () => {
      const earlier = await profileRequest<ProfileRevision>(`${endpoint}?version=${revision}`);
      setDraft(earlier.profile);
      setProposal(null);
      setSelected([]);
      setNotice(`Version ${earlier.version} loaded into the draft. Approve it to create a new version.`);
    });
  }

  const tabs = [
    ["company", "Company"], ["services", "Products and services"], ["sales", "Sales intelligence"], ["communication", "Communication"],
  ] as const;

  return (
    <div className="max-w-4xl space-y-4">
      <div className={`${panel} flex flex-wrap items-center justify-between gap-3 !space-y-0`}>
        <div>
          <p className="text-label-md text-text-strong-950">{approved ? `Approved version ${approved.version}` : "No approved profile yet"}</p>
          <p className="mt-1 text-paragraph-sm text-text-sub-600">{dirty ? "Draft changes are awaiting approval." : "This version is available to agent services."}</p>
        </div>
        <button className={primaryClass} type="button" onClick={() => void approve()} disabled={!dirty || Boolean(busy)}>
          {busy === "approval" ? "Approving…" : "Approve profile"}
        </button>
      </div>
      <div aria-live="polite" className="text-paragraph-sm">
        {notice && <p className="text-text-sub-600">{notice}</p>}
        {error && <p role="alert" className="text-error-base">{error}</p>}
      </div>
      <fieldset disabled={Boolean(busy)} className="space-y-4">
        <nav className="flex flex-wrap gap-2" aria-label="Profile sections">
          {tabs.map(([id, label]) => <button key={id} type="button" aria-pressed={section === id}
            className={section === id ? primaryClass : buttonClass} onClick={() => setSection(id)}>{label}</button>)}
        </nav>
        {section === "company" && (
          <section className={panel}>
            <FormFields labels={PROFILE_SECTIONS.company.fields} values={draft.company}
              change={(key, value) => {
                setDraft((old) => ({ ...old, company: { ...old.company, [key]: value } }));
                if (key === "website") { setProposal(null); setSelected([]); }
              }} />
            <div className="flex flex-wrap items-center gap-3">
              <button className={buttonClass} type="button" disabled={!companyWebsite} onClick={() => void analyze()}>
                <RiSearchLine aria-hidden />{busy === "analysis" ? "Analysing…" : "Analyse My Company Website"}
              </button>
              <Link href="/settings/ai" className="text-label-sm text-primary-base hover:underline">Open AI provider settings</Link>
            </div>
          </section>
        )}
        {section === "services" && (
          <section className={panel}>
            {draft.services.map((service, index) => (
              <div key={index} className="space-y-2 rounded-lg border border-stroke-soft-200 p-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-label-sm">{service.name || "New service"}</h3>
                  <button type="button" className={buttonClass} onClick={() => setDraft((old) => ({
                    ...old, services: old.services.filter((_, position) => position !== index),
                  }))}>Remove from draft</button>
                </div>
                <FormFields labels={SERVICE_FIELDS} values={service} change={(key, value) => setDraft((old) => ({
                  ...old, services: old.services.map((item, position) => position === index ? { ...item, [key]: value } : item),
                }))} />
              </div>
            ))}
            <button type="button" className={buttonClass} disabled={draft.services.length >= 20} onClick={() => setDraft((old) => ({
              ...old, services: [...old.services, blankFields(SERVICE_FIELDS)],
            }))}><RiAddLine aria-hidden />Add service</button>
          </section>
        )}
        {section === "sales" && <section className={panel}><FormFields labels={PROFILE_SECTIONS.sales.fields} values={draft.sales}
          change={(key, value) => setDraft((old) => ({ ...old, sales: { ...old.sales, [key]: value } }))} /></section>}
        {section === "communication" && <section className={panel}><FormFields labels={PROFILE_SECTIONS.communication.fields} values={draft.communication}
          change={(key, value) => setDraft((old) => ({ ...old, communication: { ...old.communication, [key]: value } }))} /></section>}
        {proposal && proposal.facts.length > 0 && (
          <section className={panel}>
            <h3 className="text-label-md">Website findings</h3>
            <ul className="divide-y divide-stroke-soft-200">
              {proposal.facts.map((fact, index) => (
                <li key={index} className="space-y-1 py-2 text-paragraph-sm">
                  <label className="flex items-start gap-2">
                    <input type="checkbox" checked={selected.includes(index)} onChange={(event) => {
                      const checked = event.target.checked;
                      setSelected((ids) => checked ? [...ids, index] : ids.filter((id) => id !== index));
                    }} />
                    <span><strong className="capitalize">{fact.field.replaceAll("_", " ")}</strong> · {fact.value}</span>
                  </label>
                  <p className="text-text-sub-600">{fact.quote}</p>
                  <a href={proposal.sources[fact.page]} target="_blank" rel="noreferrer" className="break-all text-primary-base hover:underline">{proposal.sources[fact.page]}</a>
                </li>
              ))}
            </ul>
            <button type="button" className={buttonClass} disabled={!selected.length} onClick={() => {
              setDraft((old) => addFindings(old, proposal.facts.filter((_, index) => selected.includes(index))));
              setProposal({ ...proposal, facts: [] });
              setSelected([]);
              setNotice("Selected findings filled blank fields in the draft. Review the profile before approving.");
            }}>Add selected findings to draft</button>
          </section>
        )}
        {proposal && proposal.suggestions.length > 0 && (
          <section className={panel}>
            <h3 className="text-label-md">Inferred target audiences</h3>
            <p className="text-paragraph-sm text-text-sub-600">These are suggestions. Confirm them independently before adding them under Sales intelligence.</p>
            <ul className="divide-y divide-stroke-soft-200">
              {proposal.suggestions.map((item, index) => (
                <li key={index} className="space-y-1 py-2 text-paragraph-sm">
                  <p><strong>{item.field === "industries" ? "Industry" : "Job position"}</strong> · {item.value}</p>
                  <p className="text-text-sub-600">{item.quote}</p>
                  <a href={proposal.sources[item.page]} target="_blank" rel="noreferrer" className="break-all text-primary-base hover:underline">{proposal.sources[item.page]}</a>
                </li>
              ))}
            </ul>
          </section>
        )}
        {history.length > 0 && (
          <section className={panel}>
            <h3 className="text-label-md">Approved versions</h3>
            <div className="flex flex-wrap gap-2">
              <select aria-label="Approved version" className={`${inputClass} sm:max-w-60`} value={revision} onChange={(event) => setRevision(event.target.value)}>
                <option value="">Select a version</option>
                {history.map((item) => <option key={item.version} value={item.version}>Version {item.version} · {item.approvedAt.slice(0, 10)}</option>)}
              </select>
              <button className={buttonClass} type="button" disabled={!revision} onClick={async () => {
                if (dirty && !(await dialogs.confirm({ title: "Replace the current draft?", description: "The selected version replaces your unsaved draft.", confirmLabel: "Replace draft", variant: "error" }))) return;
                void loadRevision();
              }}>Load into draft</button>
            </div>
          </section>
        )}
      </fieldset>
    </div>
  );
}

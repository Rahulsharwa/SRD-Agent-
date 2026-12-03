"use client";

import { Field } from "@/components/settings/SettingsKit";
import type { ProviderStatus } from "@/lib/v2/providers";
import { inputClass } from "./controls";
import { ProviderCard } from "./ProviderCard";

export function ApifyConfiguration({ status }: { status: ProviderStatus }) {
  return <ProviderCard initial={status}>{({ values, setValues, busy }) => <fieldset disabled={busy} className="space-y-3">
    <Field label="Research actor ID" htmlFor="apify-actor" optional description="Use an actor authorized for research on existing contacts or company websites. Enter its ID or owner~actor-name.">
      <input id="apify-actor" className={inputClass} maxLength={150} value={values.actorId ?? ""} onChange={(event) => setValues({ actorId: event.target.value })} />
    </Field>
    {values.actorId && <>
      <Field label="Actor input JSON" htmlFor="apify-input" description="Use the actor’s documented input. Placeholders in string values include {{contactName}}, {{company}}, {{industry}}, {{position}}, {{companyWebsite}}, and {{linkedinUrl}}.">
        <textarea id="apify-input" className={inputClass} required rows={4} maxLength={5000} value={values.actorInput ?? ""} onChange={(event) => setValues({ actorInput: event.target.value })} />
      </Field>
      <Field label="Dataset field mapping JSON" htmlFor="apify-output" description="Map url and text to the actor’s output field names. For profile matching also map name, company, position, and linkedin.">
        <textarea id="apify-output" className={inputClass} required rows={3} maxLength={5000} value={values.actorOutput ?? ""} onChange={(event) => setValues({ actorOutput: event.target.value })} />
      </Field>
      <Field label="Approved website hostnames" htmlFor="apify-hosts" optional description="Separate exact hostnames with commas. Company site input and website evidence are restricted to these hosts.">
        <input id="apify-hosts" className={inputClass} maxLength={5000} value={values.approvedHosts ?? ""} onChange={(event) => setValues({ approvedHosts: event.target.value })} />
      </Field>
    </>}
  </fieldset>}</ProviderCard>;
}

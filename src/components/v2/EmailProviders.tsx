"use client";

import Link from "next/link";
import { useState } from "react";
import { Field } from "@/components/settings/SettingsKit";
import type { ProviderStatus } from "@/lib/v2/providers";
import { buttonClass, inputClass } from "./controls";
import { ProviderCard } from "./ProviderCard";

export function EmailProviders({ status }: { status: ProviderStatus }) {
  const [selected, setSelected] = useState("emailit");

  return (
    <div className="max-w-3xl space-y-4">
      <Field label="Email provider" htmlFor="email-provider">
        <select id="email-provider" className={`${inputClass} sm:max-w-72`} value={selected} onChange={(event) => setSelected(event.target.value)}>
          <option value="emailit">Emailit</option>
          <option value="google">Google Workspace</option>
          <option value="outlook">Microsoft Outlook (coming soon)</option>
        </select>
      </Field>
      <div hidden={selected !== "emailit"} className="space-y-4">
        <Link href="/outreach/emailit" className={buttonClass}>Set up two-way Emailit campaigns</Link>
        <ProviderCard initial={status}>
          {({ values, setValues, busy }) => (
            <fieldset disabled={busy} className="grid gap-4 sm:grid-cols-2">
              <Field label="Default sender email" htmlFor="emailit-sender" required>
                <input id="emailit-sender" className={inputClass} type="email" required value={values.senderEmail} onChange={(event) => setValues({ senderEmail: event.target.value })} />
              </Field>
              <Field label="Sender name" htmlFor="emailit-name" optional>
                <input id="emailit-name" className={inputClass} maxLength={128} value={values.senderName} onChange={(event) => setValues({ senderName: event.target.value })} />
              </Field>
              <Field label="Default reply-to email" htmlFor="emailit-reply-to" optional>
                <input id="emailit-reply-to" className={inputClass} type="email" value={values.replyTo} onChange={(event) => setValues({ replyTo: event.target.value })} />
              </Field>
              <div className="flex flex-wrap items-end gap-4 pb-2 text-paragraph-sm text-text-sub-600">
                <label className="flex min-h-6 items-center gap-2"><input type="checkbox" checked={values.trackOpens === "true"} onChange={(event) => setValues({ trackOpens: String(event.target.checked) })} /> Track opens</label>
                <label className="flex min-h-6 items-center gap-2"><input type="checkbox" checked={values.trackClicks === "true"} onChange={(event) => setValues({ trackClicks: String(event.target.checked) })} /> Track clicks</label>
              </div>
            </fieldset>
          )}
        </ProviderCard>
      </div>
      {selected !== "emailit" && (
        <div className="space-y-3 rounded-xl border border-stroke-soft-200 bg-bg-weak-50 p-5">
          <p className="text-paragraph-sm text-text-sub-600">{selected === "google" ? "Google Workspace is configured on the Email Connection tab." : "Microsoft Outlook is listed on the Email Connection tab as an upcoming integration."}</p>
          <Link className={buttonClass} href="/settings/email-connection">Open email connection</Link>
        </div>
      )}
    </div>
  );
}

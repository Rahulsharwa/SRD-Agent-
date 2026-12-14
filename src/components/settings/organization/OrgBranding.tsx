"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import * as Button from "@/components/alignui/button";
import * as Input from "@/components/alignui/input";
import { Frame, FrameFooter, FrameHeader, FramePanel } from "@/components/analytics/kit/Frame";
import { Callout, Field } from "@/components/settings/SettingsKit";
import { BRANDING_FIELDS, MAX_DISPLAY_NAME, parseBrandingInput, type BrandingSettings } from "@/lib/branding/branding";

type FieldErrors = Partial<Record<keyof BrandingSettings, string>>;
type Values = Record<keyof BrandingSettings, string>;

function toValues(settings: BrandingSettings): Values {
  return Object.fromEntries(BRANDING_FIELDS.map((field) => [field, settings[field] ?? ""])) as Values;
}

/**
 * White-label branding for the active organization: what its people see in
 * the sidebar, browser tab and invitation emails. Saved through
 * PUT /api/organization/branding (owners and admins), which changes only this
 * organization's branding. The logo itself is the Logo URL above.
 */
export function OrgBranding({ initial, canEdit }: { initial: BrandingSettings; canEdit: boolean }) {
  const router = useRouter();
  const [saved, setSaved] = useState<Values>(() => toValues(initial));
  const [values, setValues] = useState<Values>(saved);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  const dirty = BRANDING_FIELDS.some((field) => values[field].trim() !== saved[field]);
  const set = (field: keyof BrandingSettings) => (value: string) => {
    setValues((current) => ({ ...current, [field]: value }));
    setDone(false);
  };

  async function save(e: FormEvent) {
    e.preventDefault();
    setFormError("");
    setDone(false);
    // The same checks the server runs, so most mistakes show without a round trip.
    const checked = parseBrandingInput(values);
    if (!checked.ok) {
      const { form, ...fields } = checked.errors;
      setErrors(fields);
      if (form) setFormError(form);
      return;
    }
    setErrors({});
    setBusy(true);
    try {
      const response = await fetch("/api/organization/branding", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(checked.value),
      });
      const body = (await response.json().catch(() => ({}))) as { branding?: BrandingSettings; error?: string; fields?: FieldErrors };
      if (!response.ok || !body.branding) {
        setErrors(body.fields ?? {});
        setFormError(body.error ?? "Could not save the branding.");
        return;
      }
      const next = toValues(body.branding);
      setSaved(next);
      setValues(next);
      setDone(true);
      // Re-render the server parts (sidebar logo, colours, tab title) without leaving the page.
      router.refresh();
    } catch {
      setFormError("Could not reach the server. Try again.");
    } finally {
      setBusy(false);
    }
  }

  const text = (field: keyof BrandingSettings, props: { id: string; type?: string; placeholder?: string; maxLength?: number }) => (
    <Input.Root size="medium" hasError={Boolean(errors[field])}>
      <Input.Wrapper>
        <Input.Input {...props} value={values[field]} onChange={(e) => set(field)(e.target.value)} disabled={!canEdit} aria-invalid={Boolean(errors[field])} />
      </Input.Wrapper>
    </Input.Root>
  );

  const color = (field: "primaryColor" | "secondaryColor", id: string) => (
    <div className="flex items-center gap-2">
      <input
        type="color"
        aria-label="Pick a colour"
        value={/^#[0-9a-f]{6}$/i.test(values[field]) ? values[field] : "#335cff"}
        onChange={(e) => set(field)(e.target.value)}
        disabled={!canEdit}
        className="h-10 w-12 shrink-0 cursor-pointer rounded-10 border border-stroke-soft-200 bg-bg-white-0 p-1 disabled:cursor-not-allowed"
      />
      <div className="min-w-0 flex-1">{text(field, { id, placeholder: "#1f6feb", maxLength: 7 })}</div>
    </div>
  );

  return (
    <Frame>
      <FrameHeader title="Branding" description="How this organization's workspace looks to its people. Empty fields use the default." />
      <FramePanel>
        <form onSubmit={save} className="flex flex-col gap-4" noValidate>
          <Field label="Display brand name" htmlFor="brand-name" description="Shown in the sidebar, the browser tab and invitation emails." error={errors.displayName} optional>
            {text("displayName", { id: "brand-name", maxLength: MAX_DISPLAY_NAME })}
          </Field>
          <Field label="Favicon URL" htmlFor="brand-favicon" description="An https:// image for the browser tab. Without one, the logo is used." error={errors.faviconUrl} optional>
            {text("faviconUrl", { id: "brand-favicon", type: "url", placeholder: "https://" })}
          </Field>
          <Field label="Primary colour" htmlFor="brand-primary" description="Buttons, links and focus rings. Dark enough for white text." error={errors.primaryColor} optional>
            {color("primaryColor", "brand-primary")}
          </Field>
          <Field label="Secondary colour" htmlFor="brand-secondary" description="The accent beside the primary colour." error={errors.secondaryColor} optional>
            {color("secondaryColor", "brand-secondary")}
          </Field>
          <Field label="Website" htmlFor="brand-website" description="Listed in the Help menu." error={errors.websiteUrl} optional>
            {text("websiteUrl", { id: "brand-website", type: "url", placeholder: "https://" })}
          </Field>
          <Field label="Support email" htmlFor="brand-support" description="Listed in the Help menu as Contact support." error={errors.supportEmail} optional>
            {text("supportEmail", { id: "brand-support", type: "email", placeholder: "support@yourcompany.com" })}
          </Field>
          {formError && <Callout tone="error">{formError}</Callout>}
          {done && <Callout tone="success">Saved.</Callout>}
          {canEdit ? (
            <div>
              <Button.Root type="submit" variant="primary" mode="filled" size="small" disabled={!dirty || busy}>
                {busy ? "Saving…" : "Save branding"}
              </Button.Root>
            </div>
          ) : (
            <p className="text-paragraph-xs text-text-sub-600">Only owners and admins can change the branding.</p>
          )}
        </form>
      </FramePanel>
      <FrameFooter>Each organization&apos;s branding is its own: no other organization sees it.</FrameFooter>
    </Frame>
  );
}

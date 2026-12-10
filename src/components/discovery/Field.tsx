import type { ReactNode } from "react";

/** A labelled form control with an optional hint, spaced the same everywhere in Lead Discovery. */
export function Field({ label, hint, className, children }: { label: string; hint?: ReactNode; className?: string; children: ReactNode }) {
  return <label className={"flex flex-col gap-1.5 " + (className ?? "")}>
    <span className="text-label-sm text-text-strong-950">{label}</span>
    {children}
    {hint && <span className="text-paragraph-xs text-text-sub-600">{hint}</span>}
  </label>;
}

/** A titled group of fields inside a form (the form's own fieldset handles disabling). */
export function FieldGroup({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  return <section className="space-y-4 border-t border-stroke-soft-200 pt-5 first:border-t-0 first:pt-0">
    <div className="space-y-1">
      <h3 className="text-label-md">{title}</h3>
      {description && <p className="text-paragraph-sm text-text-sub-600">{description}</p>}
    </div>
    {children}
  </section>;
}

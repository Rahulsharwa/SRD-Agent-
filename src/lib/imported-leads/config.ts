import { z } from "zod";

export const contactFields = ["Name", "Company", "Email", "LinkedIn URL", "Industry", "Position", "Department", "Location", "Company Website"] as const;
export const reportFields = [
  "Research Summary", "Company Research", "Contact Research", "Sales Intelligence", "ICP Fit", "ICP Reason",
  "Lead Temperature", "Temperature Reason", "Buying Intent", "Intent Reason", "Intent Evidence", "Research Confidence",
  "Recommended Service", "Recommended Sales Approach", "Suggested Email Angle", "Research Sources",
  "Research Status", "Research Notes", "Researched At",
] as const;
export const statusFields = ["Email Verification", "Verified Email", "Verified At", "Verification Notes", "Campaign Status", "Reply Status", "Contact Suppression"] as const;
export const crmFields = [...contactFields, ...reportFields, ...statusFields];
export const filterFields = ["Industry", "Position", "Location", "ICP Fit", "Lead Temperature", "Buying Intent", "Research Status", "Email Verification", "Campaign Status", "Reply Status"] as const;
export const defaultColumns = ["Name", "Company", "Position", "ICP Fit", "Lead Temperature", "Buying Intent", "Research Status", "Email Verification", "Campaign Status"] as const;
export type CrmField = typeof crmFields[number];
export type ContactField = typeof contactFields[number];
export type Lead = { id: number; fields: Partial<Record<CrmField, string>> };

const email = z.email().max(254);
export function normalizedEmail(value = "") {
  const clean = value.trim().toLowerCase();
  return email.safeParse(clean).success ? clean : "";
}
export function linkedinUrl(value = "") {
  const clean = value.trim();
  try {
    const url = new URL(/^https?:\/\//i.test(clean) ? clean : `https://${clean}`);
    if (url.username || url.password || url.port || !/^(?:[a-z]{2,3}\.)?linkedin\.com$/i.test(url.hostname)) return "";
    const slug = /^\/in\/([a-z0-9%_-]+)\/?$/i.exec(url.pathname)?.[1];
    if (!slug) return "";
    const decoded = decodeURIComponent(slug).normalize("NFKC").toLowerCase();
    return /^[\p{L}\p{N}_-]{1,200}$/u.test(decoded) ? `https://www.linkedin.com/in/${encodeURIComponent(decoded)}` : "";
  } catch { return ""; }
}
export function website(value = "") {
  try {
    const url = new URL(value);
    return /^(https?):$/.test(url.protocol) && !url.username && !url.password ? url.href : "";
  } catch { return ""; }
}
export const identityText = (value = "") => value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export function identityKeys(fields: Lead["fields"]) {
  const email = normalizedEmail(fields.Email);
  const linkedin = linkedinUrl(fields["LinkedIn URL"]);
  const name = identityText(fields.Name);
  const company = identityText(fields.Company);
  return [email && ["Email", email], linkedin && ["LinkedIn", linkedin], name && company && ["Name and company", `${name}|${company}`]]
    .filter((pair): pair is string[] => Array.isArray(pair)).map(([label, value]) => ({ label, key: `${label}:${value}` }));
}

export function validateContact(fields: Partial<Record<ContactField, string>>) {
  const values = { ...fields };
  for (const field of contactFields) values[field] = (fields[field] ?? "").trim();
  const errors = [];
  if (Object.values(values).some((value) => value.length > 500)) errors.push("A contact field exceeds 500 characters.");
  if (values.Email && !normalizedEmail(values.Email)) errors.push("Invalid email address.");
  if (values["LinkedIn URL"] && !linkedinUrl(values["LinkedIn URL"])) errors.push("Use a LinkedIn personal profile URL.");
  if (values["Company Website"] && !website(values["Company Website"])) errors.push("Enter a complete company website URL.");
  if (!identityKeys(values).length) errors.push("Provide an email, LinkedIn profile, or both name and company.");
  if (!errors.length) {
    values.Email = normalizedEmail(values.Email);
    values["LinkedIn URL"] = linkedinUrl(values["LinkedIn URL"]);
    values["Company Website"] = website(values["Company Website"]);
  }
  return { values, errors };
}

export const maxImportRows = 500;
export const tableId = z.coerce.number().int().min(1).max(999_999_999_999);
export const viewConfig = z.object({
  search: z.string().max(120),
  filters: z.partialRecord(z.enum(filterFields), z.string().max(120)),
  columns: z.array(z.enum(crmFields)).min(1).max(crmFields.length),
  sort: z.enum(crmFields), descending: z.boolean(),
});
export type ViewConfig = z.infer<typeof viewConfig>;
export const initialView: ViewConfig = { search: "", filters: {}, columns: [...defaultColumns], sort: "Name", descending: false };

/**
 * Strips secrets from text that may reach logs, the database or the browser:
 * provider error messages, exception text. Pure.
 *
 * Zernio keys are `sk_` + 64 hex (docs: "Create an API key"); restricted keys
 * are `zrk_…`. Baserow database tokens are 32 alphanumerics; Baserow
 * sign-ins return JWTs (`eyJ….….…`, sent as `Authorization: JWT …`). Bearer /
 * Token / JWT headers, any JWT, token-ish query parameters and JSON keys
 * (`*token`, `jwt`, `password`, `secret`, …) are masked whatever their shape.
 */
const PATTERNS: [RegExp, string][] = [
  [/\b(sk|zrk)_[A-Za-z0-9]{16,}\b/g, "$1_[redacted]"],
  [/\b(Bearer|Token|JWT)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]"],
  [/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, "[redacted]"],
  [/([?&](?:api_?key|[a-z_]*token|secret|signature|sig|key|password|passwd|jwt)=)[^&\s"']+/gi, "$1[redacted]"],
  [/("(?:api_?key|apiKey|[A-Za-z_]*[Tt]oken|secret|client_secret|password|authorization|jwt)"\s*:\s*")[^"]*"/gi, '$1[redacted]"'],
  [/\b[A-Za-z0-9]{32}\b(?=[^A-Za-z0-9]|$)/g, "[redacted]"],
];

export function redact(text: string, secrets: (string | null | undefined)[] = []): string {
  let out = text;
  for (const secret of secrets) if (secret && secret.length >= 6) out = out.split(secret).join("[redacted]");
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

/** A redacted, single-line, length-capped message safe to store and show. */
export function safeMessage(value: unknown, secrets: (string | null | undefined)[] = [], max = 300): string {
  const text = value instanceof Error ? value.message : typeof value === "string" ? value : "Unexpected error";
  const flat = redact(text, secrets).replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat || "Unexpected error";
}

/** "sk_…4f2a": enough to recognise a key, never enough to use it. */
export function maskSecret(secret: string | null | undefined): string | null {
  if (!secret) return null;
  if (secret.length <= 8) return "••••";
  return `${secret.slice(0, 3)}…${secret.slice(-4)}`;
}

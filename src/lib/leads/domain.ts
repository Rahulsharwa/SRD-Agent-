/**
 * A company domain in the one form lead matching compares: lower case, no
 * scheme, path, port, trailing dot or leading "www.".
 * ("https://www.Acme.com/about" → "acme.com")
 */
export function normalizeDomainForTargeting(input: string): string {
  let value = input.trim().toLowerCase();
  value = value.replace(/^https?:\/\//, "").replace(/^\/\//, "");
  value = value.split(/[/?#]/)[0] ?? "";
  value = value.replace(/:\d+$/, "").replace(/\.$/, "");
  return value.replace(/^www\./, "");
}

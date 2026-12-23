/**
 * Explicit opt-out and complaint phrases (pure). Deliberately conservative:
 * only direct first-person commands match, so a reply that merely mentions
 * the word "unsubscribe" is left to the classifier and the reply agent.
 */
const normalize = (text: string) => text.toLowerCase().replace(/[’]/g, "'").replace(/\s+/g, " ").trim();

/** "Unsubscribe me", "do not email me", "stop contacting me" … */
export function detectsExplicitDncIntent(text: string): boolean {
  const normalized = normalize(text);
  return [
    /\bunsubscribe\s+me\b/,
    /\bremove\s+me\s+from\s+(?:your|the)\s+(?:list|emails?)\b/,
    /\b(?:do not|don't)\s+(?:contact|email|message|call)\s+me\b/,
    /\bstop\s+(?:contacting|emailing|messaging|calling)\s+me\b/,
    /\bno\s+more\s+(?:emails?|messages?|calls?)\b/,
  ].some((pattern) => pattern.test(normalized));
}

/** A spam complaint or a reply that is only "stop" / "unsubscribe" (the V2 footer asks for "stop"). */
export function detectsComplaintOrBareStop(text: string): boolean {
  const normalized = normalize(text);
  const firstLine = normalized.split(/\n| > |on .{0,80} wrote:/)[0]?.replace(/[.!\s]+$/g, "").trim() ?? "";
  return /^(stop|unsubscribe|remove me|remove)$/.test(firstLine)
    || /\b(?:this is|that is|it's|reported (?:this |you )?as|marking (?:this|you) as)\s+spam\b/.test(normalized)
    || /\breport(?:ing|ed)? you\b/.test(normalized);
}

/** Either of the above: the person must be suppressed before any model sees the reply. */
export const detectsOptOut = (text: string) => detectsExplicitDncIntent(text) || detectsComplaintOrBareStop(text);

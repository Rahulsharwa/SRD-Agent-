// The email writing system's hard rules that can be checked mechanically
// (docs/email/writing-system.md §10-12). Pure and client-safe.

export type EmailQualityInput = {
  subject?: string | null;
  body: string;
  /** Bodies we already sent on this thread or sequence, newest last. */
  previousBodies?: readonly string[];
  /** A reply in a thread (a "Re:" subject is normal there). */
  reply?: boolean;
};

const BULLET = /^\s*(?:[-*•]|\d+[.)])\s+(.+)$/;
const BANNED_OPENERS = [
  /\bi hope (this|you|all)\b.{0,30}\b(finds?|are|is) (you )?(well|good|great)/i,
  /^\s*(hi|hello|dear)[^\n]*\n+\s*my name is\b/i,
  /\bi (just )?wanted to (reach out|touch base|follow up)\b/i,
  /\bjust (bumping|circling back|checking in|following up)\b/i,
  /\bi('ve| have) (reached out|emailed|written) (to you )?(several|multiple|a few) times\b/i,
];

/** The bullet lines of a body (markdown-style "- ", "* ", "• " or "1."). */
export function bulletLines(body: string) {
  return body.split(/\r?\n/).map((line) => BULLET.exec(line)?.[1]?.trim()).filter((line): line is string => Boolean(line));
}

const words = (text: string) => text.trim().split(/\s+/).filter(Boolean).length;
const normalized = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** Short messages (a time confirmation, a two-line close) may go without bullets. */
export function isShortMessage(body: string) {
  const lines = body.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    // Greeting and sign-off lines do not make a message long.
    .filter((line) => !/^(hi|hello|hey|dear|thanks|thank you|best|regards|cheers)\b[^.!?]{0,40}[,!.]?$/i.test(line));
  return lines.length <= 3 && words(body) <= 45;
}

/** What breaks the rules, as short instructions a writer can act on. Empty when the email passes. */
export function emailQualityIssues(input: EmailQualityInput): string[] {
  const issues: string[] = [];
  const body = input.body.replace(/\{\{\s*booking_link\s*\}\}/g, "BOOKING_LINK");
  const bullets = bulletLines(body);
  if (!isShortMessage(body)) {
    if (bullets.length < 2) issues.push("Include 2 or 3 bullet points (lines starting with \"- \"), one short line each.");
    else if (bullets.length > 3) issues.push(`Use at most 3 bullet points; this draft has ${bullets.length}.`);
  }
  const longBullet = bullets.find((line) => words(line) > 22);
  if (longBullet) issues.push("Keep each bullet to one short line (about 15 words).");

  const links = (body.match(/https?:\/\/\S+|BOOKING_LINK/g) ?? []).length;
  if (links > 1) issues.push("Include at most one link.");

  for (const pattern of BANNED_OPENERS) {
    if (pattern.test(body)) { issues.push("Remove filler and pressure phrases (\"I hope this finds you well\", \"just bumping this\", \"I've reached out several times\"); open with a specific observation."); break; }
  }
  if (!input.reply && input.subject && /^\s*(re|fwd?)\s*:/i.test(input.subject)) issues.push("Do not use a fake \"Re:\" or \"Fwd:\" subject.");

  const earlier = new Set((input.previousBodies ?? []).flatMap((previous) => bulletLines(previous).map(normalized)));
  if (bullets.some((line) => earlier.has(normalized(line)))) issues.push("Do not repeat bullets from an earlier email; bring new points.");
  return issues;
}

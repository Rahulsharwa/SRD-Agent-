/**
 * The mandatory first-touch format (V3 spec §8), pure: the fixed opener,
 * closure and sign-off, and the checks every first email must pass — the live
 * First-touch writer's, Agent 05's Sequence 0 sample, and a person's edit.
 *
 *   Subject: [First name], [specific purpose]
 *   Dear [First name],
 *   <FIRST_TOUCH_OPENER>
 *   [Who we are and why it is relevant: at most two sentences.]
 *   - 2–3 short bullets on one opportunity
 *   [One easy-to-answer question?]
 *   <FIRST_TOUCH_CLOSURE>
 *   All the best,
 *   [approved signature]
 *   [footer]
 */
import { v2Bullets, v2Paragraphs } from "./html";

export const FIRST_TOUCH_OPENER = "I know you're incredibly busy and probably get a lot of messages, so this will only take 60 seconds to read.";
export const FIRST_TOUCH_CLOSURE = "I totally understand if you're too busy to respond. Even a one- or two-line reply will completely make my day.";
export const FIRST_TOUCH_SIGN_OFF = "All the best,";

/** The format as the writers are told it (task prompt and Agent 05's Sequence 0 rule). */
export const FIRST_TOUCH_TEMPLATE = [
  "Subject: [First name], [specific purpose]",
  "",
  "Dear [First name],",
  "",
  FIRST_TOUCH_OPENER,
  "",
  "[Who we are and why the offering is relevant to this person. At most two sentences.]",
  "",
  "- [Useful point 1]",
  "- [Useful point 2]",
  "- [Optional useful point 3]",
  "",
  "[One specific, easy-to-answer question?]",
  "",
  FIRST_TOUCH_CLOSURE,
  "",
  FIRST_TOUCH_SIGN_OFF,
  "[Approved signature, exactly as in the record]",
  "",
  "[Required footer, exactly as in the record]",
].join("\n");

/** Curly quotes and dashes as plain, so a model's typography does not fail an exact phrase. */
export const plainPunctuation = (text: string) => text.replace(/[‘’ʼ]/g, "'").replace(/[“”]/g, "\"").replace(/[–—]/g, "-");
const count = (text: string, part: string) => text.split(part).length - 1;
const sentences = (text: string) => text.split(/(?<=[.!?])\s+(?=\S)/).map((part) => part.trim()).filter(Boolean).length;
const visibleWords = (text: string) => text.split(/\s+/).filter(Boolean).length;

/**
 * What breaks the first-touch format, as instructions a model (or a person)
 * can act on. `signature` and `footer` are the record's approved text; the
 * word count excludes them. Empty: the email follows the format.
 */
export function firstTouchFormatIssues(text: { subject: string; body: string }, knowledge: { signature: string | null; footer: string | null; firstName: string | null }) {
  const issues: string[] = [];
  const body = plainPunctuation(text.body);
  const paragraphs = v2Paragraphs(body);
  const opener = paragraphs.findIndex((paragraph) => paragraph === FIRST_TOUCH_OPENER);
  const closure = paragraphs.findIndex((paragraph) => paragraph === FIRST_TOUCH_CLOSURE);

  const first = knowledge.firstName?.trim();
  if (first && !new RegExp(`^${first.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*,\\s*\\S`, "i").test(text.subject.trim())) {
    issues.push(`The subject is "${first}, " followed by the email's purpose.`);
  }
  if (!/^Dear\s+\S.*,$/.test(paragraphs[0] ?? "")) issues.push('The email opens with "Dear <first name>," on its own line.');
  if (count(body, FIRST_TOUCH_OPENER) !== 1 || opener !== 1) issues.push(`The second paragraph is exactly: "${FIRST_TOUCH_OPENER}"`);
  if (count(body, FIRST_TOUCH_CLOSURE) !== 1 || closure < 0) issues.push(`The closure is exactly, as its own paragraph: "${FIRST_TOUCH_CLOSURE}"`);
  const signOff = body.indexOf(FIRST_TOUCH_SIGN_OFF);
  if (count(body, FIRST_TOUCH_SIGN_OFF) !== 1 || signOff < body.indexOf(FIRST_TOUCH_CLOSURE)) issues.push(`"${FIRST_TOUCH_SIGN_OFF}" follows the closure, once.`);
  if (knowledge.signature && signOff >= 0 && body.indexOf(knowledge.signature, signOff) < 0) issues.push("The approved signature follows \"All the best,\".");

  if (opener === 1 && closure > opener) {
    const middle = paragraphs.slice(opener + 1, closure);
    // The introduction: every line before the first bullet (a lead-in line may sit right above the bullets).
    const lines = middle.join("\n\n").split("\n");
    const firstBullet = lines.findIndex((line) => v2Bullets(line).length > 0);
    const introText = (firstBullet < 0 ? lines.slice(0, 1) : lines.slice(0, firstBullet)).join(" ");
    if (!introText.trim()) issues.push("Say who we are and why it is relevant, in one or two sentences, before the bullets.");
    else if (sentences(introText) > 2) issues.push("The introduction before the bullets is at most two sentences.");
    const bullets = v2Bullets(middle.join("\n\n")).length;
    if (bullets < 2 || bullets > 3) issues.push("Use exactly 2–3 short bullets on one opportunity.");
    const question = middle.at(-1) ?? "";
    if (!question.trim().endsWith("?") || v2Bullets(question).length) issues.push("The paragraph just before the closure is the one question, ending with \"?\".");
    if (count(middle.join(" "), "?") !== 1) issues.push("Ask exactly one question.");
    const words = visibleWords([paragraphs[0], ...paragraphs.slice(opener, closure + 1)].join(" "));
    if (words > 150) issues.push(`The email is ${words} words before the sign-off; keep it to about 60–120.`);
  }
  if (knowledge.footer && count(text.body, knowledge.footer) !== 1) issues.push("The required footer appears exactly once, at the end.");
  return issues;
}

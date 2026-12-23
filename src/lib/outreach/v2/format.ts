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

/** What a final follow-up (FU4) says so the reader knows the sequence ends. */
export const FINAL_NOTE = /\b(final|last) (note|email|message|follow-up)\b/i;
/** Follow-ups that are only a nudge, or that claim the reader missed something. */
const NUDGE = /\b(just checking in|bumping this|in case you missed|haven't heard back|following up on my (last|previous) (email|note|message))\b/i;
const bulletKey = (bullet: string) => plainPunctuation(bullet).toLowerCase().replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();

/** The follow-up format (V3 spec §9), as instructions the writers are told. */
export const FOLLOW_UP_RULES = [
  "Open naturally with a new reason to write. Never repeat the first email's 60-second opener or its closing line.",
  "Exactly 2–3 short bullets, each new: never a point already made in an email that was sent.",
  "Follow-ups 1–3 end with exactly one easy-to-answer question. Follow-up 4 is an explicit final note (say it is your last note), gives two useful takeaways, makes clear no reply is needed, and asks at most one gentle optional question.",
  "Stage purposes: 1 a practical framework or checklist; 2 approved proof, or a clearly labelled illustrative example when there is none; 3 a narrow, complementary option or criterion, phrased as a possibility, never an objection the reader did not raise; 4 the final note.",
  "Keep the offer and the subject of the first email that was sent (record.history, stage 0): the subject is exactly \"Re: \" and that subject.",
  "About 50–100 words before the sign-off. \"All the best,\" then the approved signature and the required footer.",
  "Never say or imply they missed, ignored or did not answer anything, and never write \"just checking in\".",
].map((rule) => `- ${rule}`).join("\n");

/**
 * What breaks the follow-up format. `sentBodies` are the emails already sent
 * to this person (a bullet must not repeat one of theirs); `sequence` is the
 * logical follow-up 1–4. Errors refuse the draft; warnings are kept with it.
 */
export function followUpFormatIssues(text: { subject: string; body: string }, context: {
  sequence: number | null; signature: string | null; footer: string | null; sentBodies: string[];
}) {
  const errors: string[] = [];
  const warnings: string[] = [];
  const body = plainPunctuation(text.body);
  const core = [context.signature, context.footer].reduce<string>((value, part) => (part ? value.replace(plainPunctuation(part), "") : value), body);
  if (body.includes(FIRST_TOUCH_OPENER) || /only take 60 seconds/i.test(body)) errors.push("A follow-up does not repeat the first email's 60-second opener.");
  if (body.includes(FIRST_TOUCH_CLOSURE)) errors.push("A follow-up does not repeat the first email's closing line.");
  if (NUDGE.test(body)) errors.push("Give a new reason to write: no \"just checking in\" and no claim they missed an email.");
  const questions = core.split("?").length - 1;
  if (context.sequence === 4) {
    if (!FINAL_NOTE.test(body)) errors.push("Follow-up 4 says plainly that it is your final note.");
    if (questions > 1) errors.push("Follow-up 4 asks at most one gentle question.");
  } else if (questions !== 1) errors.push("Ask exactly one easy-to-answer question.");
  const sent = new Set(context.sentBodies.flatMap((sentBody) => v2Bullets(sentBody)).map(bulletKey));
  const repeated = v2Bullets(body).filter((bullet) => sent.has(bulletKey(bullet)));
  if (repeated.length) errors.push(`These bullets were already sent; make each one new: ${repeated.map((bullet) => `"${bullet}"`).join(", ")}.`);
  if (!body.includes(FIRST_TOUCH_SIGN_OFF)) warnings.push("Follow-ups close with \"All the best,\" before the signature.");
  const words = visibleWords(core.replace(FIRST_TOUCH_SIGN_OFF, ""));
  if (words < 50 || words > 100) warnings.push(`The follow-up is ${words} words; 50–100 is the target.`);
  return { errors, warnings };
}

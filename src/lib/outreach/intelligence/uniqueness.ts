/**
 * Every lead's email is its own (ADR-006 §8): a subject may not repeat another
 * lead's for the same step or the lead's own other steps, and a body may not be
 * a near-copy of another lead's. Pure: the caller supplies what to compare with.
 */
export const BODY_SIMILARITY_LIMIT = 0.8;

export function normalizeSubject(subject: string) {
  return subject.toLowerCase().replace(/^(re|fwd?):\s*/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function shingles(text: string, size = 3) {
  const words = text.toLowerCase().replace(/[^\p{L}\p{N}\s]+/gu, " ").split(/\s+/).filter(Boolean);
  const set = new Set<string>();
  for (let index = 0; index + size <= words.length; index += 1) set.add(words.slice(index, index + size).join(" "));
  if (!set.size && words.length) set.add(words.join(" "));
  return set;
}

export function bodySimilarity(left: string, right: string) {
  const a = shingles(left);
  const b = shingles(right);
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const item of a) if (b.has(item)) shared += 1;
  return shared / (a.size + b.size - shared);
}

/** Why a written email is not unique enough, or null. */
export function uniquenessProblem(candidate: { subject: string; body: string }, others: {
  sameStepSubjects: readonly string[]; ownSubjects: readonly string[]; sameStepBodies: readonly string[];
}) {
  const subject = normalizeSubject(candidate.subject);
  if (others.ownSubjects.some((item) => normalizeSubject(item) === subject)) return "The subject repeats one of this lead's other steps.";
  if (others.sameStepSubjects.some((item) => normalizeSubject(item) === subject)) return "Another lead already has this subject for this step.";
  if (others.sameStepBodies.some((item) => bodySimilarity(item, candidate.body) >= BODY_SIMILARITY_LIMIT)) return "The body is nearly identical to another lead's email for this step.";
  return null;
}

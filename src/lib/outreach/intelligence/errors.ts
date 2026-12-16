export class IntelligenceError extends Error {
  constructor(message: string, readonly status = 409) { super(message); }
}

/** A stored error made safe to show: database and stack text (rows written before errors were cleaned) becomes a plain sentence. */
export function shownError(text: string | null | undefined): string | null {
  if (!text) return text ?? null;
  return /failed query|\bselect "|\binsert into "|\bupdate "|params:|PostgresError|at [^ ]+\.(?:js|ts):\d+/i.test(text.replace(/\s+/g, " "))
    ? "Something went wrong on the server. It will be tried again." : text;
}

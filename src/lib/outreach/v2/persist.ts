/**
 * What of a validated V2 output is kept (pure). Body_Text is canonical and
 * lives in the draft's `body`; the model's Body_HTML is not stored — only its
 * hash and whether it matched the server's rendering — because the HTML that
 * is sent is rendered from the approved text at send time.
 */
import { createHash } from "node:crypto";
import { v2HtmlMatchesText } from "./html";
import type { V2Output } from "./types";

export type StoredV2Output = Omit<V2Output, "history_draft"> & {
  history_draft: (Omit<NonNullable<V2Output["history_draft"]>, "Body_HTML"> & {
    Body_HTML: { sha256: string; matchesRendered: boolean };
  }) | null;
};

export function storableV2Output(output: V2Output): StoredV2Output {
  const draft = output.history_draft;
  if (!draft) return { ...output, history_draft: null };
  const { Body_HTML: html, ...rest } = draft;
  return {
    ...output,
    history_draft: {
      ...rest,
      Body_HTML: { sha256: createHash("sha256").update(html).digest("hex"), matchesRendered: v2HtmlMatchesText(html, draft.Body_Text) },
    },
  };
}

/** A sha256 of the approved text, so an edit after approval is detectable (package README, data routing). */
export function v2TextHash(subject: string, bodyText: string) {
  return createHash("sha256").update(`${subject}\n\n${bodyText}`).digest("hex");
}

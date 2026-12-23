/**
 * The V2.0 Emailit HTML (package §8 "Emailit HTML specification"), rendered
 * by the server from the approved plain text — never taken from the model.
 *
 * Plain text → rows: each blank-line-separated paragraph is one row; a
 * run of bullet lines is its own row holding a real list; the other lines of
 * a multi-line paragraph (the signature) are joined with <br>.
 * Every inserted character is escaped. Nothing else is added: no document
 * boilerplate, images, tracking or extra styles.
 */
const CELL = '<td style="font-family:Arial,sans-serif;font-size:15px;line-height:24px;color:#222222;padding:8px 16px;">';
const OUTER_OPEN = '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;border-collapse:collapse;"><tr><td align="center"><table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;border-collapse:collapse;">';
const OUTER_CLOSE = "</table></td></tr></table>";

export function escapeV2Html(text: string) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
}

export function v2Paragraphs(bodyText: string) {
  return bodyText.replace(/\r\n?/g, "\n").split(/\n\s*\n/).map((paragraph) => paragraph.trim()).filter(Boolean);
}

/**
 * A bullet line: "- " as the package writes it, or the "•", "*" or "–" models
 * also use. A paragraph may lead into its bullets ("We help through:") without
 * a blank line; the bullet run is still a list.
 */
const BULLET = /^(?:-|\u2022|\*|\u2013)\s+(\S.*)$/;
const bulletText = (line: string) => BULLET.exec(line.trim())?.[1].trim() ?? null;

/** A paragraph's lines as runs: plain lines (joined with <br>) and bullet lists. */
function segments(paragraph: string) {
  const out: ({ kind: "text"; lines: string[] } | { kind: "list"; items: string[] })[] = [];
  for (const raw of paragraph.split("\n")) {
    const line = raw.trim();
    const item = bulletText(line);
    const last = out[out.length - 1];
    if (item !== null) {
      if (last?.kind === "list") last.items.push(item); else out.push({ kind: "list", items: [item] });
    } else if (last?.kind === "text") last.lines.push(line);
    else out.push({ kind: "text", lines: [line] });
  }
  return out;
}

export function v2Bullets(bodyText: string) {
  return v2Paragraphs(bodyText).flatMap((paragraph) => segments(paragraph).flatMap((segment) => (segment.kind === "list" ? segment.items : [])));
}

export function renderV2EmailHtml(bodyText: string) {
  const rows = v2Paragraphs(bodyText).flatMap((paragraph) => segments(paragraph).map((segment) => {
    const content = segment.kind === "list"
      ? `<ul style="margin:0;padding-left:24px;">${segment.items.map((item) => `<li>${escapeV2Html(item)}</li>`).join("")}</ul>`
      : segment.lines.map(escapeV2Html).join("<br>");
    return `<tr>${CELL}${content}</td></tr>`;
  }));
  return `${OUTER_OPEN}${rows.join("")}${OUTER_CLOSE}`;
}

/** The model's Body_HTML is accepted only when it is exactly what the server renders. */
export function v2HtmlMatchesText(html: string, bodyText: string) {
  return html === renderV2EmailHtml(bodyText);
}

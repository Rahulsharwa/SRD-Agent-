/**
 * The V2.0 Emailit HTML (package §8 "Emailit HTML specification"), rendered
 * by the server from the approved plain text — never taken from the model.
 *
 * Plain text → rows: each blank-line-separated paragraph is one row; a
 * paragraph made only of "- " lines is one row holding a real list; the lines
 * of any other multi-line paragraph (the signature) are joined with <br>.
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

const isBulletParagraph = (lines: string[]) => lines.length > 0 && lines.every((line) => /^- \S/.test(line.trim()));

export function v2Bullets(bodyText: string) {
  return v2Paragraphs(bodyText).flatMap((paragraph) => {
    const lines = paragraph.split("\n");
    return isBulletParagraph(lines) ? lines.map((line) => line.trim().slice(2).trim()) : [];
  });
}

export function renderV2EmailHtml(bodyText: string) {
  const rows = v2Paragraphs(bodyText).map((paragraph) => {
    const lines = paragraph.split("\n").map((line) => line.trim());
    const content = isBulletParagraph(lines)
      ? `<ul style="margin:0;padding-left:24px;">${lines.map((line) => `<li>${escapeV2Html(line.slice(2).trim())}</li>`).join("")}</ul>`
      : lines.map(escapeV2Html).join("<br>");
    return `<tr>${CELL}${content}</td></tr>`;
  });
  return `${OUTER_OPEN}${rows.join("")}${OUTER_CLOSE}`;
}

/** The model's Body_HTML is accepted only when it is exactly what the server renders. */
export function v2HtmlMatchesText(html: string, bodyText: string) {
  return html === renderV2EmailHtml(bodyText);
}

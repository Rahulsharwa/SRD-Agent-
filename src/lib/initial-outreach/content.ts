import { z } from "zod";

export const emailContent = z.strictObject({
  subject: z.string().trim().min(1).max(200).regex(/^[^\r\n\0]+$/),
  Body_Text: z.string().trim().min(1).max(6000),
  Body_HTML: z.string().trim().min(1).max(28000),
  personalization_summary: z.string().max(1500),
  recommended_sales_angle: z.string().max(1500),
  quality_score: z.number().int().min(0).max(100),
});
export type EmailContent = z.infer<typeof emailContent>;

export const providerChoice = z.discriminatedUnion("provider", [
  z.object({ provider: z.literal("emailit"), format: z.literal("multipart"), mailboxId: z.uuid().optional() }),
  z.object({ provider: z.literal("gmail"), format: z.enum(["text", "html"]), mailboxId: z.uuid() }),
]);
export type ProviderChoice = z.infer<typeof providerChoice>;
export const sendingMode = z.enum(["manual", "automatic"]);
export type SendingMode = z.infer<typeof sendingMode>;

const tableStyle = "max-width:600px;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;color:#222222;";
const tableAttributes = `role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="${tableStyle}"`;
const rowStart = '<tr><td style="padding:0 0 14px;">';
const markdown = /(^|\n)\s*(?:#{1,6}\s|[-*>]\s|\x60{3})|\*\*|\[[^\]]+\]\([^)]+\)/;

export function escapeEmailHtml(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function normalizedText(text: string) {
  return text.replace(/\s+/g, " ").trim();
}

function paragraphs(text: string) {
  return text.trim().split(/\r?\n[\t ]*\r?\n+/).map((paragraph) => paragraph.trim()).filter(Boolean);
}

export function renderEmailHtml(text: string, unsubscribe?: string) {
  const rows = paragraphs(text).map((part) => `${rowStart}${escapeEmailHtml(part).replace(/\r?\n/g, "<br>")}</td></tr>`);
  if (unsubscribe) rows.push(`${rowStart}<a href="${escapeEmailHtml(unsubscribe)}">Unsubscribe</a></td></tr>`);
  return `<table ${tableAttributes}>${rows.join("")}</table>`;
}

export function validateEmailHtml(content: EmailContent) {
  const tags = /<table\b([^<>]*)>\s*(?:<tbody>\s*)?((?:<tr>\s*<td\b[^<>]*>[^<]*(?:<br\s*\/?\s*>[^<]*)*<\/td>\s*<\/tr>\s*)+)(?:<\/tbody>\s*)?<\/table>/iy;
  if ([content.subject, content.Body_Text].some((value) => /\{[{%#]/.test(value))) {
    throw new Error("Resolve email template expressions before saving.");
  }
  const html = content.Body_HTML.trim();
  const match = tags.exec(html);
  if (!match || tags.lastIndex !== html.length || markdown.test(content.Body_Text)) throw new Error("Use plain text and a table email without Markdown.");
  const style = tableStyle.replace(/\s/g, "").toLowerCase();
  const supplied = match[1].match(/\sstyle="([^"]+)"/i)?.[1].replace(/\s/g, "").toLowerCase();
  if (supplied !== style) throw new Error("Use the standard 600px email table style.");
  const text: string[] = [];
  for (const [, attributes, body] of match[2].matchAll(/<td\b([^<>]*)>([\s\S]*?)<\/td>/gi)) {
    if (!/^\s*style="padding:\s*0\s+0\s+14px;?"\s*$/i.test(attributes)) throw new Error("Use inline email cell padding.");
    const decoded = body.replace(/<br\s*\/?\s*>/gi, "\n")
      .replace(/&(?:amp|lt|gt|quot|apos|nbsp|#39|#34);/gi, (entity) => ({
        "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'", "&nbsp;": " ", "&#39;": "'", "&#34;": '"',
      }[entity.toLowerCase()] ?? entity));
    text.push(decoded);
  }
  if (markdown.test(text.join("\n")) || normalizedText(text.join(" ")) !== normalizedText(content.Body_Text)) {
    throw new Error("The plain-text and HTML email must contain the same message.");
  }
  // Emit only the allowlisted markup. The incoming HTML never reaches the preview or a provider.
  const rebuilt = renderEmailHtml(content.Body_Text);
  const allowedOpening = ` ${tableAttributes}`.replace(/\s+/g, " ").trim();
  if (match[1].replace(/\s+/g, " ").trim().replace(/\s*:\s*/g, ":").replace(/;\s*/g, ";") !== allowedOpening) {
    throw new Error("Use only the standard table attributes.");
  }
  return rebuilt;
}

export const htmlInstructions = `Return raw HTML matching this structure exactly. Use one row per plaintext paragraph, and <br> within a paragraph. Escape text as HTML. No links, Markdown or extra tags. ${renderEmailHtml("Paragraph text")}`;

export const outreachHistoryField = "Initial Outreach History";

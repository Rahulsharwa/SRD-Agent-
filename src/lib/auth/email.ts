import "server-only";

/**
 * Transactional email for authentication — verification, password reset,
 * invitations — through Emailit (POST /v2/emails) or Resend (POST /emails).
 * This is platform infrastructure, one sender for every organization, so it
 * is configured in env rather than in an organization's Integrations:
 *
 *   EMAILIT_API_KEY  — an Emailit sending key; used when set
 *   RESEND_API_KEY   — re_…; used when no Emailit key is set
 *   AUTH_EMAIL_FROM  — "Workspace <auth@yourdomain>" on a domain verified there
 *
 * Without either key the message is written to the server log instead
 * of being sent — so sign-up and invitations work on a laptop, and an
 * operator who has not set up email yet can still complete their own
 * verification from the logs rather than being locked out. In production
 * that is announced once, loudly: real users would wait for email that never
 * comes, so configure Resend before inviting anyone.
 */

let warnedNoEmailService = false;

export type AuthEmail = { to: string; subject: string; text: string; html: string };

type AuthMailer = { name: string; url: string; apiKey: string };

/** Emailit when its key is set, else Resend, else none (logged). */
export function authMailer(env: Record<string, string | undefined> = process.env): AuthMailer | null {
  if (env.EMAILIT_API_KEY) return { name: "Emailit", url: "https://api.emailit.com/v2/emails", apiKey: env.EMAILIT_API_KEY };
  if (env.RESEND_API_KEY) return { name: "Resend", url: "https://api.resend.com/emails", apiKey: env.RESEND_API_KEY };
  return null;
}

export async function sendAuthEmail(email: AuthEmail): Promise<void> {
  const mailer = authMailer();
  if (!mailer) {
    if (process.env.NODE_ENV === "production" && !warnedNoEmailService) {
      warnedNoEmailService = true;
      console.warn(
        "[auth/email] Neither EMAILIT_API_KEY nor RESEND_API_KEY is set: verification, password-reset and invitation emails are written to this log instead of being sent. Set one of them and AUTH_EMAIL_FROM before inviting anyone.",
      );
    }
    console.log(`[auth/email] (not sent — no EMAILIT_API_KEY or RESEND_API_KEY) to=${email.to} subject="${email.subject}"\n${email.text}`);
    return;
  }
  const from = process.env.AUTH_EMAIL_FROM;
  if (!from) throw new Error("AUTH_EMAIL_FROM is not set — e.g. Workspace <auth@yourdomain.com>");

  // Both take the same JSON body for a plain message.
  const response = await fetch(mailer.url, {
    method: "POST",
    headers: { Authorization: `Bearer ${mailer.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from, to: email.to, subject: email.subject, text: email.text, html: email.html }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`${mailer.name} refused the email (${response.status}): ${detail.slice(0, 200)}`);
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/**
 * Who an auth email comes from, as shown in it: the neutral product name, or
 * for an invitation the inviting organization's branding. Only a validated
 * #rrggbb colour reaches the button.
 */
export type AuthEmailBrand = { name: string; primaryColor?: string | null };

const DEFAULT_BUTTON_COLOR = "#335cff";

/** One plain, client-safe layout for every auth email: the brand, a line of text and a button. */
export function authEmail(input: { to: string; subject: string; intro: string; action: string; url: string; outro?: string; brand: AuthEmailBrand }): AuthEmail {
  const button = input.brand.primaryColor && /^#[0-9a-f]{6}$/i.test(input.brand.primaryColor) ? input.brand.primaryColor : DEFAULT_BUTTON_COLOR;
  const outro = input.outro ?? "If you didn't ask for this, you can ignore this email.";
  const text = `${input.intro}\n\n${input.action}: ${input.url}\n\n${outro}`;
  const html = `<!doctype html><html><body style="margin:0;background:#f5f7fa;font-family:Inter,Arial,sans-serif;color:#0e121b">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:40px 16px">
<table role="presentation" width="100%" style="max-width:480px;background:#ffffff;border-radius:16px;padding:32px" cellpadding="0" cellspacing="0">
<tr><td style="font-size:20px;font-weight:600;padding-bottom:16px">${escapeHtml(input.brand.name)}</td></tr>
<tr><td style="font-size:15px;line-height:1.6;color:#525866;padding-bottom:24px">${escapeHtml(input.intro)}</td></tr>
<tr><td style="padding-bottom:24px"><a href="${escapeHtml(input.url)}" style="display:inline-block;background:${button};color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:12px 20px;border-radius:10px">${escapeHtml(input.action)}</a></td></tr>
<tr><td style="font-size:13px;line-height:1.6;color:#99a0ae">${escapeHtml(outro)}<br><br>Or paste this link into your browser:<br><span style="word-break:break-all">${escapeHtml(input.url)}</span></td></tr>
</table></td></tr></table></body></html>`;
  return { to: input.to, subject: input.subject, text, html };
}

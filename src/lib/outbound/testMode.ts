/**
 * Email test mode: a server that is not production (`next dev`, tests, a
 * staging box with `OUTBOUND_TEST_MODE=true`) emails nobody except the
 * addresses and domains in `OUTBOUND_TEST_RECIPIENTS`, so a local server
 * pointed at a real database cannot send a real campaign by accident.
 *
 * - On by default unless NODE_ENV is "production".
 * - `OUTBOUND_TEST_MODE=true` turns it on in production too (staging).
 * - `OUTBOUND_TEST_MODE=false` turns it off outside production (a person
 *   who really means to send from a dev server says so in env).
 * - `OUTBOUND_TEST_RECIPIENTS`: comma-separated `person@example.com` or
 *   `@example.com` (a whole domain). Empty means nobody, except the
 *   reserved test domains (RFC 2606/6761: .test, .example, .invalid,
 *   .localhost), which can never reach a person and are always allowed.
 *
 * Pure, client-safe; the providers call `testModeRefusal` just before the
 * provider request, and the launch gate shows the same rule.
 */
export type TestMode = { on: boolean; allow: string[] };

const RESERVED = /(^|\.)(test|example|invalid|localhost)$/;

export function outboundTestMode(env: Record<string, string | undefined> = process.env): TestMode {
  const flag = env.OUTBOUND_TEST_MODE?.trim().toLowerCase();
  const on = flag === "true" ? true : flag === "false" ? false : env.NODE_ENV !== "production";
  const allow = (env.OUTBOUND_TEST_RECIPIENTS ?? "").split(",").map((item) => item.trim().toLowerCase()).filter(Boolean);
  return { on, allow };
}

export function testRecipientAllowed(address: string, mode: TestMode): boolean {
  if (!mode.on) return true;
  const email = address.trim().toLowerCase();
  const at = email.lastIndexOf("@");
  if (at < 1) return false;
  if (RESERVED.test(email.slice(at + 1))) return true;
  return mode.allow.some((entry) => entry.startsWith("@") ? email.slice(at) === entry : email === entry);
}

/** Why a send to these recipients is refused in test mode, or null when it may go. */
export function testModeRefusal(recipients: string[], mode: TestMode = outboundTestMode()): string | null {
  if (!mode.on) return null;
  const blocked = recipients.filter((address) => !testRecipientAllowed(address, mode));
  if (!blocked.length) return null;
  return `Test mode: this server emails only the addresses in OUTBOUND_TEST_RECIPIENTS, so ${blocked.length === 1 ? "this recipient was" : `${blocked.length} recipients were`} not emailed.`;
}

import { describe, expect, test } from "bun:test";
import { alertEmail } from "./alerts";
import { CHECKS } from "./rules";

describe("alert email", () => {
  test("names the check, its worst status, each problem and the runbook row", () => {
    const email = alertEmail({
      key: CHECKS.duplicateSend.key,
      label: CHECKS.duplicateSend.label,
      items: [
        { status: "warning", message: "1 email may have been sent twice.", organization: "Acme" },
        { status: "critical", message: "2 emails may have been sent twice.", organization: null },
      ],
      appUrl: "https://app.example.test/",
    });
    expect(email.subject).toBe("[AgentSDR CRITICAL] Duplicate sends");
    expect(email.text).toContain("- Acme: 1 email may have been sent twice.");
    expect(email.text).toContain('Runbook, "Duplicate send"');
    expect(email.text).toContain("https://app.example.test/settings/monitoring");
  });

  test("a long list is cut at ten, and the HTML is escaped", () => {
    const items = Array.from({ length: 12 }, (_, i) => ({ status: "warning" as const, message: `<b>${i}</b>`, organization: null }));
    const email = alertEmail({ key: "x.unknown", label: "Something", items, appUrl: null });
    expect(email.subject).toBe("[AgentSDR WARNING] Something");
    expect(email.text).toContain("- and 2 more");
    expect(email.text).toContain("docs/deploy-oci.md §9, Runbook.");
    expect(email.html).not.toContain("<b>");
  });
});

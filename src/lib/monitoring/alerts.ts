import { CHECKS } from "./rules";
import type { MonitoringStatus } from "./schema";

/**
 * The operator's alert email (docs/deploy-oci.md §9): when a check gets
 * worse, one email per check per hour to ALERT_EMAIL_TO, naming the runbook
 * row that says what to do. Pure; checks.server.ts decides when and sends.
 */

export const ALERT_INTERVAL_MINUTES = 60;

/** The row of the runbook table (docs/deploy-oci.md §9, "Runbook") for each check. */
const RUNBOOK: Record<string, string> = {
  [CHECKS.stuckSend.key]: "Send stuck / Uncertain emails",
  [CHECKS.uncertainEmails.key]: "Send stuck / Uncertain emails",
  [CHECKS.duplicateSend.key]: "Duplicate send",
  [CHECKS.deadLetters.key]: "Queue too old",
  [CHECKS.heartbeat.key]: "Queue too old",
  [CHECKS.backlog.key]: "Queue too old",
  [CHECKS.walArchive.key]: "WAL archive failing / Backup too old",
  [CHECKS.backup.key]: "WAL archive failing / Backup too old",
  [CHECKS.restoreDrill.key]: "WAL archive failing / Backup too old",
  [CHECKS.storage.key]: "Disk / Object Storage over 80 %",
  [CHECKS.spendBudget.key]: "Spend at 80 % / 100 %",
  [CHECKS.platformCap.key]: "Spend at 80 % / 100 %",
};

export type AlertItem = { status: MonitoringStatus; message: string; organization: string | null };

export function alertEmail(input: { key: string; label: string; items: AlertItem[]; appUrl: string | null }): { subject: string; text: string; html: string } {
  const worst = input.items.some((i) => i.status === "critical") ? "CRITICAL" : "WARNING";
  const shown = input.items.slice(0, 10);
  const lines = shown.map((i) => `- ${i.organization ? `${i.organization}: ` : ""}${i.message}`);
  if (input.items.length > shown.length) lines.push(`- and ${input.items.length - shown.length} more`);
  const runbook = RUNBOOK[input.key];
  const where = input.appUrl ? `${input.appUrl.replace(/\/$/, "")}/settings/monitoring` : "Settings → Monitoring";
  const text = [
    `${input.label} (${input.key}) is ${worst.toLowerCase()}.`,
    "",
    ...lines,
    "",
    runbook ? `What to do: docs/deploy-oci.md §9, Runbook, "${runbook}".` : "What to do: docs/deploy-oci.md §9, Runbook.",
    `Current state: ${where}`,
    "",
    `At most one email per check every ${ALERT_INTERVAL_MINUTES} minutes; nothing is sent when it clears.`,
  ].join("\n");
  const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
  const html = `<pre style="font-family:ui-monospace,Menlo,monospace;font-size:13px;white-space:pre-wrap">${escape(text)}</pre>`;
  return { subject: `[AgentSDR ${worst}] ${input.label}`, text, html };
}

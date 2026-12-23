import { Callout } from "@/components/settings/SettingsKit";
import { SettingsPage } from "@/components/settings/SettingsPage";
import { can, isPlatformOperator, requirePageOrgContext } from "@/lib/auth/context";
import { monitoringView, type MonitoringViewRow } from "@/lib/monitoring/checks.server";
import { problemRate, type EmailDay } from "@/lib/monitoring/emailStats";
import { emailitDays } from "@/lib/monitoring/emailStats.server";
import { CHECKS } from "@/lib/monitoring/rules";
import { runInOrganization } from "@/lib/tenancy/scope";
import { cn } from "@/utils/cn";

export const metadata = { title: "Monitoring" };
export const dynamic = "force-dynamic";

const LABELS = new Map<string, string>(Object.values(CHECKS).map((c) => [c.key, c.label]));
const TONE: Record<MonitoringViewRow["status"], string> = {
  ok: "bg-success-lighter text-success-dark ring-success-light",
  warning: "bg-warning-lighter text-warning-dark ring-warning-light",
  critical: "bg-error-lighter text-error-dark ring-error-light",
  unknown: "bg-bg-weak-50 text-text-sub-600 ring-stroke-soft-200",
};
const STATUS_LABEL: Record<MonitoringViewRow["status"], string> = { ok: "OK", warning: "Warning", critical: "Critical", unknown: "Not checked" };
const ORDER = { critical: 0, warning: 1, unknown: 2, ok: 3 } as const;

function when(date: Date | null) {
  if (!date) return null;
  const minutes = Math.round((Date.now() - new Date(date).getTime()) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`;
}

function Checks({ title, rows, showOrganization, empty }: { title: string; rows: MonitoringViewRow[]; showOrganization?: boolean; empty: string }) {
  const sorted = [...rows].sort((a, b) => ORDER[a.status] - ORDER[b.status] || a.checkKey.localeCompare(b.checkKey));
  return (
    <section className="space-y-2">
      <h2 className="text-label-md text-text-strong-950">{title}</h2>
      {sorted.length === 0 ? <p className="text-paragraph-sm text-text-sub-600">{empty}</p> : (
        <ul className="divide-y divide-stroke-soft-200 rounded-xl ring-1 ring-inset ring-stroke-soft-200">
          {sorted.map((row) => (
            <li key={row.id} className="flex flex-col gap-1 px-4 py-3 sm:flex-row sm:items-start sm:gap-4">
              <span className={cn("w-fit shrink-0 rounded-md px-1.5 py-0.5 text-label-xs ring-1 ring-inset", TONE[row.status])}>{STATUS_LABEL[row.status]}</span>
              <div className="min-w-0 flex-1">
                <p className="text-label-sm text-text-strong-950">
                  {LABELS.get(row.checkKey) ?? row.checkKey}
                  {showOrganization && row.organizationName ? <span className="text-text-sub-600"> · {row.organizationName}</span> : null}
                </p>
                <p className="text-paragraph-sm text-text-sub-600">{row.message}</p>
              </div>
              <p className="shrink-0 text-paragraph-xs text-text-soft-400">
                {row.firstFailedAt ? `Failing since ${when(row.firstFailedAt)}` : `Checked ${when(row.checkedAt)}`}
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const COLUMNS: { key: keyof Omit<EmailDay, "day">; label: string }[] = [
  { key: "firstTouch", label: "First emails" },
  { key: "followUps", label: "Follow-ups" },
  { key: "delivered", label: "Delivered" },
  { key: "bounced", label: "Bounced" },
  { key: "complaints", label: "Complaints" },
  { key: "replies", label: "Replies" },
  { key: "unsubscribes", label: "Unsubscribes" },
  { key: "uncertain", label: "Uncertain" },
];

function EmailitDelivery({ days }: { days: EmailDay[] }) {
  const total = (key: (typeof COLUMNS)[number]["key"]) => days.reduce((n, d) => n + d[key], 0);
  const active = days.filter((d) => COLUMNS.some((c) => d[c.key] > 0));
  const rate = problemRate(days);
  return (
    <section className="space-y-2">
      <h2 className="text-label-md text-text-strong-950">Emailit delivery, last {days.length} days</h2>
      {active.length === 0 ? <p className="text-paragraph-sm text-text-sub-600">Nothing was sent through Emailit in this time.</p> : (
        <>
          <p className="text-paragraph-sm text-text-sub-600">
            {total("firstTouch") + total("followUps")} sent, {total("delivered")} delivered
            {rate === null ? "" : `; bounces and complaints ${rate}% of those reached`}. Days with no activity are left out.
          </p>
          <div className="overflow-x-auto rounded-xl ring-1 ring-inset ring-stroke-soft-200">
            <table className="w-full min-w-[40rem] text-paragraph-sm">
              <thead className="text-left text-label-xs text-text-sub-600">
                <tr className="border-b border-stroke-soft-200">
                  <th scope="col" className="px-3 py-2 font-medium">Day</th>
                  {COLUMNS.map((c) => <th key={c.key} scope="col" className="px-3 py-2 text-right font-medium">{c.label}</th>)}
                </tr>
              </thead>
              <tbody className="divide-y divide-stroke-soft-200 tabular-nums">
                {active.map((d) => (
                  <tr key={d.day}>
                    <th scope="row" className="whitespace-nowrap px-3 py-2 text-left font-normal text-text-strong-950">{d.day}</th>
                    {COLUMNS.map((c) => (
                      <td key={c.key} className={cn("px-3 py-2 text-right",
                        d[c.key] === 0 ? "text-text-soft-400" : (c.key === "bounced" || c.key === "complaints" || c.key === "uncertain") ? "text-warning-dark" : "text-text-strong-950")}>
                        {d[c.key]}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}

export default async function Page() {
  const ctx = await requirePageOrgContext();
  if (!can(ctx, { integrations: ["manage"] })) {
    return <SettingsPage title="Monitoring" description="Health checks for sending, sync and background work.">
      <Callout tone="info">Only an organization owner or admin can see monitoring.</Callout>
    </SettingsPage>;
  }
  const operator = await isPlatformOperator(ctx);
  const [view, emailit] = await Promise.all([monitoringView(ctx.organizationId, operator), runInOrganization(ctx.organizationId, () => emailitDays(14))]);
  return (
    <SettingsPage title="Monitoring" description="Checked every minute: stuck or duplicate sends, uncertain emails, dead letters, Baserow sync backlog and freshness, failed credentials, database backups.">
      <div className="space-y-6">
        <Callout tone="info">Problems are recorded here and in the server log. When the platform has an alert address (ALERT_EMAIL_TO), its operator is emailed when a check gets worse, at most once an hour per check.</Callout>
        <Checks title="This organization" rows={view.organization} empty="No problems found." />
        <EmailitDelivery days={emailit} />
        {operator && <Checks title="Platform" rows={view.platform} empty="Platform checks have not run yet. They run every minute in production." />}
        {operator && <Checks title="Other organizations" rows={view.others} showOrganization empty="No problems in other organizations." />}
      </div>
    </SettingsPage>
  );
}

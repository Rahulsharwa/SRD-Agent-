import { Callout } from "@/components/settings/SettingsKit";
import { SettingsPage } from "@/components/settings/SettingsPage";
import { can, isPlatformOperator, requirePageOrgContext } from "@/lib/auth/context";
import { monitoringView, type MonitoringViewRow } from "@/lib/monitoring/checks.server";
import { CHECKS } from "@/lib/monitoring/rules";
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

export default async function Page() {
  const ctx = await requirePageOrgContext();
  if (!can(ctx, { integrations: ["manage"] })) {
    return <SettingsPage title="Monitoring" description="Health checks for sending, sync and background work.">
      <Callout tone="info">Only an organization owner or admin can see monitoring.</Callout>
    </SettingsPage>;
  }
  const operator = await isPlatformOperator(ctx);
  const view = await monitoringView(ctx.organizationId, operator);
  return (
    <SettingsPage title="Monitoring" description="Checked every minute: stuck or duplicate sends, uncertain emails, dead letters, Baserow sync backlog and freshness, failed credentials.">
      <div className="space-y-6">
        <Callout tone="info">Problems are recorded here and in the server log. Email alerts are not sent.</Callout>
        <Checks title="This organization" rows={view.organization} empty="No problems found." />
        {operator && <Checks title="Platform" rows={view.platform} empty="Platform checks have not run yet. They run every minute in production." />}
        {operator && <Checks title="Other organizations" rows={view.others} showOrganization empty="No problems in other organizations." />}
      </div>
    </SettingsPage>
  );
}

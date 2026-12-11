import Link from "next/link";
import { PageContainer, PageHeader } from "@/components/page/PageHeader";
import { buttonClass, inputClass, primaryClass } from "@/components/v2/controls";
import { USAGE_VIEWS, apiUsageReport, type UsageView } from "@/lib/api-usage/report";
import { requirePageOrgContext } from "@/lib/auth/context";
import { runInOrganization } from "@/lib/tenancy/scope";

export const metadata = { title: "API usage and cost" };
const endpoint = "/analytics/api-usage";
const money = (value: string | null) => value === null ? "Unavailable" : `$${Number(value).toLocaleString("en-US", { maximumFractionDigits: 10, minimumFractionDigits: 2 })}`;

export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const source = await searchParams;
  const field = (key: string) => typeof source[key] === "string" ? source[key].slice(0, 200) : "";
  const requested = field("view");
  const view = Object.hasOwn(USAGE_VIEWS, requested) ? requested as UsageView : "overview";
  const ctx = await requirePageOrgContext();
  const period = field("period") || "7d";
  const filters = { view, period, start: field("start"), end: field("end"), provider: field("provider"), agent: field("agent"), model: field("model"), campaign: field("campaign") };
  const report = await runInOrganization(ctx.organizationId, () => apiUsageReport(filters));
  const { metrics, grouped, monthly, recent } = report;
  const maxCalls = Math.max(1, ...grouped.map((item) => item.calls));
  const simulated = filters.provider === "discovery-fixture";
  const metricsCards = [
    [simulated ? "Fixture requests" : "Recorded requests", metrics.calls], [simulated ? "Simulated tokens" : "Recorded tokens", metrics.tokens ?? "Unavailable"], ["OpenRouter reported cost", money(metrics.openRouterCost)],
    ["Integration reported cost", money(metrics.integrationCost)], ["Estimated cost", money(metrics.estimated)], ["Successful requests", metrics.successful],
    ["Failed requests", metrics.calls - metrics.successful], ["AI requests blocked by budgets", metrics.blocked], ["Average latency", metrics.latency === null ? "Unavailable" : `${metrics.latency} ms`],
  ];
  return (
    <PageContainer><PageHeader title="API usage and cost" description="Review recorded requests, token usage, and reported costs. Date filters use UTC."
      actions={<><Link href="/settings/api-usage" className={buttonClass}>Spending controls</Link><Link href="/analytics" className={buttonClass}>Analytics dashboard</Link></>} />
      <div className="mt-6">
      <div className="space-y-4">
        {simulated && <p className="text-paragraph-sm text-text-sub-600">Discovery fixture requests and token estimates. No provider charges.</p>}
        <form action={endpoint} className="grid gap-2 rounded-xl border border-stroke-soft-200 p-4 sm:grid-cols-2 lg:grid-cols-4">
          <label className="text-label-xs">View<select name="view" className={inputClass} defaultValue={view}>
            {Object.entries(USAGE_VIEWS).map(([id, title]) => <option key={id} value={id}>{title}</option>)}
          </select></label>
          <label className="text-label-xs">Date range<select name="period" className={inputClass} defaultValue={period}>
            <option value="today">Today</option><option value="yesterday">Yesterday</option><option value="7d">Last 7 days</option>
            <option value="30d">Last 30 days</option><option value="custom">Custom range</option>
          </select></label>
          <label className="text-label-xs">Custom start<input name="start" type="date" className={inputClass} defaultValue={filters.start} /></label>
          <label className="text-label-xs">Custom end<input name="end" type="date" className={inputClass} defaultValue={filters.end} /></label>
          {(["provider", "agent", "model", "campaign"] as const).map((key) => (
            <label key={key} className="text-label-xs capitalize">{key}
              <input name={key} className={inputClass} defaultValue={filters[key]} placeholder={key === "campaign" ? "Campaign ID" : `Exact ${key}`} />
            </label>
          ))}
          <button className={primaryClass} type="submit">Apply filters</button>
        </form>
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          {metricsCards.map(([label, value]) => (
            <section key={label} className="rounded-xl border border-stroke-soft-200 p-3">
              <p className="text-paragraph-xs text-text-sub-600">{label}</p>
              <p className="mt-1 break-words text-label-md text-text-strong-950">{value}</p>
            </section>
          ))}
        </div>
        <div className="grid gap-3 lg:grid-cols-2">
          <section className="rounded-xl border border-stroke-soft-200 p-4">
            <h3 className="text-label-md">{view === "overview" ? "Daily activity" : USAGE_VIEWS[view]}</h3>
            {grouped.length > 0 ? <ul className="mt-2 max-h-72 space-y-2 overflow-auto">{grouped.map((item) => (
              <li className="space-y-1 text-paragraph-xs" key={item.group}>
                <div className="flex flex-wrap justify-between gap-2"><span className="break-all">{item.group}</span>
                  <span>{item.calls} requests · {money(item.cost)}</span></div>
                <progress aria-label={`${item.group} requests`} className="h-1.5 w-full accent-primary-base" max={maxCalls} value={item.calls} />
              </li>
            ))}</ul> : <p className="mt-2 text-paragraph-sm text-text-sub-600">No events match these filters.</p>}
          </section>
          <section className="rounded-xl border border-stroke-soft-200 p-4">
            <h3 className="text-label-md">Monthly totals</h3>
            {monthly.length > 0 ? <ul className="mt-2 space-y-2 text-paragraph-sm">{monthly.map((item) => (
              <li className="flex justify-between gap-2" key={item.month}><span>{item.month}</span>
                <span>{item.calls} requests · {money(item.cost)}</span></li>
            ))}</ul> : <p className="mt-2 text-paragraph-sm text-text-sub-600">No monthly totals yet.</p>}
          </section>
        </div>
        <section className="overflow-hidden rounded-xl border border-stroke-soft-200">
          <h3 className="px-4 pt-4 text-label-md">Recent requests</h3>
          {recent.length > 0 ? <div className="overflow-auto p-4">
            <table className="w-full min-w-160 text-left text-paragraph-xs">
              <thead><tr>{["Time (UTC)", "Provider and action", "Agent / model", "Status", "Tokens", "Cost (USD)", "Latency"].map((title) =>
                <th scope="col" className="p-2" key={title}>{title}</th>)}</tr></thead>
              <tbody>{recent.map((event) => <tr className="border-t border-stroke-soft-200" key={event.id}>
                <td className="p-2">{event.occurredAt.toISOString().slice(0, 19).replace("T", " ")}</td>
                <td className="p-2">{event.provider} · {event.action}</td><td className="p-2">{[event.agent, event.model].filter(Boolean).join(" · ") || "–"}</td>
                <td className="p-2">{event.status.replaceAll("_", " ")}{event.httpStatus ? ` · ${event.httpStatus}` : ""}</td>
                <td className="p-2">{event.totalTokens ?? "–"}</td><td className="p-2">{money(event.actualCost)}</td><td className="p-2">{event.latencyMs} ms</td>
              </tr>)}</tbody>
            </table>
          </div> : <p className="p-4 text-paragraph-sm text-text-sub-600">No recorded requests yet.</p>}
        </section>
      </div>
    </div></PageContainer>
  );
}

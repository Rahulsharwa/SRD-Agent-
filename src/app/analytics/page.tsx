import Link from "next/link";
import { RiArrowRightLine, RiUserSearchLine } from "@remixicon/react";
import AnalyticsClient from "@/components/analytics/AnalyticsClient";
import { DEFAULT_RANGE, parseView, serializeRange } from "@/components/analytics/range";

export const dynamic = "force-dynamic";
export const metadata = { title: "Analytics" };

type Search = Promise<{ view?: string | string[]; range?: string | string[] }>;

export default async function AnalyticsPage({ searchParams }: { searchParams: Search }) {
  const params = await searchParams;
  const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);
  const view = parseView(first(params.view));
  const range = first(params.range);
  return (
    <div className="mx-auto w-full max-w-[1440px] px-4 py-5 sm:px-6 sm:py-6 lg:px-8">
      <section className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-stroke-soft-200 bg-bg-white-0 p-4" aria-labelledby="analytics-discovery">
        <div className="flex items-center gap-3">
          <RiUserSearchLine className="size-5 text-primary-base" aria-hidden />
          <div>
            <h2 id="analytics-discovery" className="text-label-md text-text-strong-950">Lead Discovery</h2>
            <p className="text-paragraph-sm text-text-sub-600">Save prospect search criteria and explore fictional sample results.</p>
          </div>
        </div>
        <Link href="/lead-discovery" className="inline-flex items-center gap-1.5 text-label-sm text-primary-base hover:underline">
          Open Lead Discovery <RiArrowRightLine aria-hidden />
        </Link>
      </section>
      <div className="mb-5"><Link href="/analytics/api-usage" className="inline-flex items-center gap-1.5 text-label-sm text-primary-base hover:underline">
        API Usage &amp; Cost <RiArrowRightLine aria-hidden />
      </Link>
      <Link href="/analytics/social" className="ml-5 inline-flex items-center gap-1.5 text-label-sm text-primary-base hover:underline">
        Social Media <RiArrowRightLine aria-hidden />
      </Link></div>
      <AnalyticsClient initialView={view} initialRange={range ?? serializeRange(DEFAULT_RANGE)} />
    </div>
  );
}

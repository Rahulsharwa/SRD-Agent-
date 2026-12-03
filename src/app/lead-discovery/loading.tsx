import { ListPageSkeleton } from "@/components/page/Skeletons";

/** Lead Discovery: header, the six counts, the results table. */
export default function Loading() {
  return <ListPageSkeleton kpis={6} rows={8} columns={6} />;
}

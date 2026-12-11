import { PageHeaderSkeleton, TableSkeleton } from "@/components/page/Skeletons";

/** The social layout pads the page itself, so no PageContainer here. */
export default function Loading() {
  return (
    <div aria-busy="true" aria-label="Loading posts" className="space-y-6">
      <PageHeaderSkeleton action={false} />
      <TableSkeleton rows={6} columns={4} avatar={false} />
    </div>
  );
}

import { PageHeaderSkeleton, Skeleton } from "@/components/page/Skeletons";

/** The schedule editor's shape: time zone and slots on the left, reserved posts on the right. */
export default function Loading() {
  return (
    <div aria-busy="true" aria-label="Loading schedule" className="space-y-6">
      <PageHeaderSkeleton action={false} />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12 lg:gap-5">
        <Skeleton className="h-72 rounded-2xl lg:col-span-7" />
        <Skeleton className="h-72 rounded-2xl lg:col-span-5" />
      </div>
    </div>
  );
}

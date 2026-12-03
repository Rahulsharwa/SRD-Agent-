import { PageHeaderSkeleton, Skeleton } from "@/components/page/Skeletons";
import { PageContainer } from "@/components/page/PageHeader";

export default function Loading() {
  return (
    <PageContainer>
      <PageHeaderSkeleton back />
      <div className="mt-6 grid grid-cols-1 gap-4 lg:grid-cols-[220px_minmax(0,1fr)] lg:gap-6">
        <div className="flex gap-1 lg:flex-col">{Array.from({ length: 6 }, (_, index) => <Skeleton key={index} className="h-10 w-28 rounded-xl lg:w-full" />)}</div>
        <Skeleton className="h-[28rem] rounded-2xl" />
      </div>
    </PageContainer>
  );
}

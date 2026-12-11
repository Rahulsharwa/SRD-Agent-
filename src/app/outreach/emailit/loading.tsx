import { ListPageSkeleton } from "@/components/page/Skeletons";

export default function Loading() {
  return <ListPageSkeleton rows={3} columns={3} avatar={false} />;
}

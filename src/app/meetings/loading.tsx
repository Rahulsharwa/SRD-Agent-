import { ListPageSkeleton } from "@/components/page/Skeletons";

/** Meetings: header, then the agenda and history. */
export default function Loading() {
  return <ListPageSkeleton rows={6} columns={3} avatar={false} />;
}

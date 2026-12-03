import { ListPageSkeleton } from "@/components/page/Skeletons";

/** Agent Workflows: header, then the agent list and editor. */
export default function Loading() {
  return <ListPageSkeleton rows={6} columns={3} avatar={false} />;
}

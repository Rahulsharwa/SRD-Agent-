import { requirePageOrgContext } from "@/lib/auth/context";

export const dynamic = "force-dynamic";

export default async function OutreachLayout({ children }: { children: React.ReactNode }) {
  await requirePageOrgContext();
  return <>{children}</>;
}

import { AI_CALLING_AVAILABLE } from "@/lib/calls/aiCalling";
import { requirePageOrgContext } from "@/lib/auth/context";
import { AiCampaignWizard } from "@/components/calling/ai/AiCampaignWizard";

export const dynamic = "force-dynamic";

export const metadata = { title: "New calling campaign" };

export default async function NewAiCallCampaignPage({ searchParams }: { searchParams: Promise<{ caller?: string | string[] }> }) {
  await requirePageOrgContext();
  const { caller } = await searchParams;
  // While AI calling is off (aiCalling.ts) every new calling campaign is a rep's.
  return <AiCampaignWizard initialCaller={caller === "rep" || !AI_CALLING_AVAILABLE ? "rep" : "agent"} />;
}

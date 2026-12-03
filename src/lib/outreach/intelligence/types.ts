import { z } from "zod";

const guidance = z.string().trim().min(1).max(1800);
export const campaignBrief = z.strictObject({
  objective: guidance, audience: guidance, positioning: guidance, claims: guidance, instructions: z.string().trim().max(3000),
});
export const campaignStep = z.strictObject({
  objective: guidance, approach: guidance, subjectInstructions: guidance, bodyInstructions: guidance,
  cta: guidance, waitDays: z.number().int().min(0).max(60), stopConditions: guidance,
});
export const campaignSequence = z.array(campaignStep).min(1).max(8);
export const draftText = z.strictObject({
  subject: z.string().trim().min(1).max(200).regex(/^[^\r\n\0]+$/),
  body: z.string().trim().min(1).max(6000),
});
export type Brief = z.infer<typeof campaignBrief>;
export type AiStep = z.infer<typeof campaignStep>;
export type CampaignIntelligence = {
  revision: number;
  mode: "manual" | "automatic";
  brief: Brief;
  steps: AiStep[];
  approvedAt: string | null;
  approvedBy: string | null;
  history: { revision: number; brief: Brief; steps: AiStep[]; approvedAt: string | null }[];
};
export type PersonalizedDraft = z.infer<typeof draftText> & {
  id: string; cacheKey: string; step: number; generatedAt: string; evidence: string[];
  approvedAt: string | null; approvedBy: string | null;
};

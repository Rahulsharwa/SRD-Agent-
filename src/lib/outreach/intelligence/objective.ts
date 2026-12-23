import "server-only";
import { z } from "zod";
import { prepareLeadAgent } from "@/lib/imported-leads/model";
import { getPromptTemplate } from "@/lib/observability/langfuse";
import { CAMPAIGN_TYPE_LABEL, CAMPAIGN_TYPES } from "@/lib/outreach/v2/context";

/** What the New campaign form knows when a person asks for objectives (nothing is saved yet). */
export const objectiveSuggestionRequest = z.object({
  name: z.string().trim().max(200).optional(),
  campaignType: z.enum(CAMPAIGN_TYPES),
  primaryOffering: z.string().trim().max(200).nullish(),
  eventName: z.string().trim().max(200).nullish(),
  eventStart: z.string().trim().max(40).nullish(),
  eventEnd: z.string().trim().max(40).nullish(),
  eventLocation: z.string().trim().max(200).nullish(),
  participationConfirmed: z.boolean().optional(),
  occasionName: z.string().trim().max(200).nullish(),
  occasionDate: z.string().trim().max(40).nullish(),
  timezone: z.string().trim().max(64).nullish(),
  objective: z.string().trim().max(1800).optional(),
});
export type ObjectiveSuggestionRequest = z.infer<typeof objectiveSuggestionRequest>;

const suggestions = z.strictObject({ objectives: z.array(z.string().trim().min(10).max(300)).length(3) });

/**
 * Three objectives for a new campaign, suggested by the planning agent (Agent 01's published prompt, model
 * routes and the approved organization profile) with the `outreach/objective-suggest` task.
 * Suggestions only: the form puts one in the field when the person picks it.
 */
export async function suggestObjectives(input: ObjectiveSuggestionRequest, organization: string, signal: AbortSignal) {
  const [task, run] = await Promise.all([getPromptTemplate("outreach/objective-suggest"), prepareLeadAgent("v2Research", organization, "campaign:objective", signal)]);
  const type = input.campaignType;
  const result = await run((infer) => infer({
    schema: suggestions, tool: "submit_campaign_objectives", instructions: task.text,
    input: {
      campaignName: input.name || null, campaignType: CAMPAIGN_TYPE_LABEL[type], primaryOffering: input.primaryOffering ?? null,
      ...(type === "event" ? { event: { name: input.eventName ?? null, start: input.eventStart ?? null, end: input.eventEnd ?? null,
        location: input.eventLocation ?? null, weAreConfirmedToAttend: input.participationConfirmed === true } } : {}),
      ...(type === "occasion" ? { occasion: { name: input.occasionName ?? null, date: input.occasionDate ?? null } } : {}),
      timezone: input.timezone ?? null, existingObjective: input.objective || null, today: new Date().toISOString().slice(0, 10),
    },
  }));
  return [...new Set(result.objectives)];
}

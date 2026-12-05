import { z } from "zod";
const count = z.number().int().nonnegative().max(2147483647);
export const coverageReport = z.strictObject({
  position: z.number().int().positive().max(200),
  complete: z.boolean(),
  coverage: z.strictObject({
    pages: z.array(z.number().int().positive().max(100000)).max(5000).transform((pages) => [...new Set(pages)].sort((a, b) => a - b)),
    checkpoint: z.string().max(500).optional(),
    confirmedExhausted: z.boolean().optional(),
    uniqueProfiles: count.optional(), duplicateProfiles: count.optional(), enriched: count.optional(), verified: count.optional(),
    qualified: count.optional(), usageUnits: count.optional(), costUsdMicros: z.string().regex(/^\d{1,15}$/).optional(),
  }),
}).refine(({ complete, coverage }) => complete || coverage.confirmedExhausted || Boolean(coverage.checkpoint?.trim()),
  "Partial coverage requires a continuation checkpoint.");

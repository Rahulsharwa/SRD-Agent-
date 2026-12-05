import { z } from "zod";

export const serpLimits = z.strictObject({
  resultsPerPage: z.number().int().min(1).max(10),
  maxPagesPerKeyword: z.number().int().min(1).max(10000),
});
export const defaultSerpLimits = { resultsPerPage: 10, maxPagesPerKeyword: 10 };

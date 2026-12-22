import "server-only";

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { db } from "@/lib/db";
import { maybeCurrentOrganizationId } from "@/lib/tenancy/scope";
import { ApiBudgetExceeded, enforceBudget } from "./budgets";
import { apiUsageEvents } from "./schema";

type UsageContext = Pick<typeof apiUsageEvents.$inferInsert,
  "agent" | "leadId" | "campaignId" | "executionId" | "promptVersion" | "profileVersion" | "retryCount"
> & { catalogPricing?: { prompt?: string; completion?: string } };
type Usage = Pick<typeof apiUsageEvents.$inferInsert,
  "model" | "requestId" | "inputTokens" | "outputTokens" | "reasoningTokens" | "cachedTokens" |
  "totalTokens" | "credits" | "actualCost" | "estimatedCost" | "currency" | "pricingSnapshot"
>;

/**
 * inference: a model call. paid: another provider that bills per call. Both
 * are refused before the call once an API usage budget covering them is
 * reached (ApiBudgetExceeded, recorded as status "blocked").
 */
type TrackOptions = { inference?: boolean; paid?: boolean; model?: string };

const contexts = new AsyncLocalStorage<UsageContext>();

export function withApiUsage<T>(details: UsageContext, work: () => T): T {
  const current = contexts.getStore();
  return contexts.run({ executionId: randomUUID(), ...current, ...details }, work);
}

async function trackOperation<T>(
  provider: string,
  action: string,
  send: () => Promise<T>,
  getStatus: (response: T) => number | null,
  inspect?: (response: T) => Promise<Usage & { providerError?: boolean }>,
  options?: TrackOptions,
) {
  const organizationId = maybeCurrentOrganizationId();
  if (!organizationId) return send();
  const { catalogPricing, ...context } = contexts.getStore() ?? {};
  const startedAt = new Date();
  let usage: Usage = { model: options?.model };
  let status = "transport_error";
  let httpStatus: number | null = null;
  let errorCode: string | null = "transport_error";
  let latencyMs = 0;

  try {
    if (options?.inference || options?.paid) {
      await enforceBudget({ provider, agent: context?.agent, kind: options.inference ? "inference" : "paid" });
    }
    const response = await send();
    latencyMs = Date.now() - startedAt.getTime();
    httpStatus = getStatus(response);
    const ok = httpStatus === null || (httpStatus >= 200 && httpStatus < 300);
    status = ok ? "success" : "http_error";
    errorCode = ok ? null : `http_${httpStatus}`;
    if (inspect && ok) {
      try {
        const { providerError, ...metrics } = await inspect(response);
        usage = { ...metrics, model: metrics.model ?? options?.model };
        if (catalogPricing) {
          const promptRate = catalogPricing.prompt ? Number(catalogPricing.prompt) : NaN;
          const completionRate = catalogPricing.completion ? Number(catalogPricing.completion) : NaN;
          if ([promptRate, completionRate].every((rate) => Number.isFinite(rate) && rate >= 0)) {
            usage.pricingSnapshot = { source: "openrouter_catalogue", ...catalogPricing };
            if (usage.actualCost == null && usage.inputTokens != null && usage.outputTokens != null
                && !usage.cachedTokens && !usage.reasoningTokens && !providerError) {
              const estimate = usage.inputTokens * promptRate + usage.outputTokens * completionRate;
              if (estimate < 10_000_000_000) {
                usage.estimatedCost = String(estimate);
                usage.currency = "USD";
              }
            }
          }
        }
        if (providerError) {
          status = "provider_error";
          errorCode = "provider_error";
        }
      } catch {
        // A metrics parse failure does not change the provider response.
      }
    }
    return response;
  } catch (cause) {
    latencyMs = Date.now() - startedAt.getTime();
    const sdkStatus = (cause as { response?: { status?: unknown } } | null)?.response?.status;
    if (typeof sdkStatus === "number" && Number.isInteger(sdkStatus) && sdkStatus >= 400 && sdkStatus <= 599) {
      httpStatus = sdkStatus;
      status = "http_error";
      errorCode = `http_${sdkStatus}`;
    }
    if (cause instanceof ApiBudgetExceeded) { status = "blocked"; errorCode = "budget_limit"; }
    if (cause instanceof Error && (cause.name === "AbortError" || cause.name === "TimeoutError")) errorCode = "aborted";
    throw cause;
  } finally {
    try {
      await db.insert(apiUsageEvents).values({
        ...context, ...usage, organizationId, provider, action, latencyMs, httpStatus, status, errorCode,
        occurredAt: startedAt,
      });
    } catch {
      console.warn("Could not record an API usage event.");
    }
  }
}

export function trackApiRequest(
  provider: string,
  action: string,
  send: () => Promise<Response>,
  inspect?: (response: Response) => Promise<Usage & { providerError?: boolean }>,
  options?: TrackOptions,
) {
  return trackOperation(provider, action, send, (response) => response.status, inspect, options);
}

export function trackSdkRequest<T>(
  provider: string, action: string, send: () => Promise<T>,
) {
  return trackOperation(provider, action, send, (response) => {
    const status = (response as { status?: unknown } | null)?.status;
    return typeof status === "number" && status >= 100 && status <= 599 ? status : null;
  });
}

function units(value: unknown) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 2_147_483_647 ? value : null;
}

export function openRouterUsage(body: unknown): Usage & { providerError?: boolean } {
  const data = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const usage = data.usage as {
    prompt_tokens?: unknown; completion_tokens?: unknown; input_tokens?: unknown; output_tokens?: unknown; total_tokens?: unknown; cost?: unknown;
    prompt_tokens_details?: { cached_tokens?: unknown }; completion_tokens_details?: { reasoning_tokens?: unknown };
    input_tokens_details?: { cached_tokens?: unknown }; output_tokens_details?: { reasoning_tokens?: unknown };
  } | undefined;
  const cost = usage?.cost;
  const reported = typeof cost === "number" && Number.isFinite(cost) && cost >= 0 && cost < 10_000_000_000;
  return {
    requestId: typeof data.id === "string" ? data.id.slice(0, 200) : null,
    model: typeof data.model === "string" ? data.model.slice(0, 200) : null,
    inputTokens: units(usage?.prompt_tokens ?? usage?.input_tokens),
    outputTokens: units(usage?.completion_tokens ?? usage?.output_tokens),
    reasoningTokens: units(usage?.completion_tokens_details?.reasoning_tokens ?? usage?.output_tokens_details?.reasoning_tokens),
    cachedTokens: units(usage?.prompt_tokens_details?.cached_tokens ?? usage?.input_tokens_details?.cached_tokens),
    totalTokens: units(usage?.total_tokens),
    actualCost: reported ? String(cost) : null,
    currency: reported ? "USD" : null,
    providerError: Boolean(data.error),
  };
}

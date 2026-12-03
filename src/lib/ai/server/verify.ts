import "server-only";

import { verifyOpenRouterInferenceKey } from "./openrouter";
import { getAiProvider } from "../catalog";

/**
 * Confirms a key works before it is stored.
 *
 * Each check is the cheapest call that still proves the credential is live:
 * listing models costs nothing and fails clearly on a bad key, whereas a
 * generation request would bill the user just to validate a form.
 */
export async function verifyAiCredentials(
  providerKey: string,
  credentials: Record<string, string>,
): Promise<void> {
  const provider = getAiProvider(providerKey);
  if (!provider) throw new Error("Unknown AI provider");

  const apiKey = credentials.apiKey?.trim();
  if (!apiKey) throw new Error("API key is required");

  try {
    if (providerKey === "openrouter") {
      await verifyOpenRouterInferenceKey(apiKey);
      return;
    }
    throw new Error(`No verifier is registered for ${provider.name}`);
  } catch (cause) {
    throw new Error(
      cause instanceof Error ? cause.message : `Could not verify this ${provider.name} key`,
    );
  }
}

import "server-only";

import { auth as googleAuth } from "@googleapis/gmail";
import type { PlatformCredentials, PlatformKey } from "./catalog";
import { googleServiceAccount } from "./clients";

/**
 * One cheap authenticated call per platform, run before credentials are
 * saved, so a typo fails on the settings form rather than on the first send.
 * Throws an Error whose message is safe to show the user.
 */
export async function verifyPlatformCredentials<K extends PlatformKey>(
  key: K,
  credentials: PlatformCredentials[K],
): Promise<void> {
  if (key === "google") return verifyGoogle(credentials as PlatformCredentials["google"]);
  if (key === "calcom") return verifyCalcom(credentials as PlatformCredentials["calcom"]);
  if (key === "langfuse") return verifyLangfuse(credentials as PlatformCredentials["langfuse"]);
  throw new Error("Unknown integration");
}



/**
 * The webhook secret cannot be checked against Cal.com (it is ours as much as
 * theirs): it only has to be there. An API key, when given, gets one call.
 */
async function verifyCalcom({ webhookSecret, apiKey }: PlatformCredentials["calcom"]): Promise<void> {
  if (webhookSecret.length < 8) throw new Error("Use a webhook secret of at least 8 characters");
  if (!apiKey) return;
  let response: Response;
  try {
    response = await fetch("https://api.cal.com/v2/me", {
      headers: { Authorization: `Bearer ${apiKey}`, accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error("Could not reach Cal.com");
  }
  if (response.status === 401 || response.status === 403) throw new Error("Cal.com didn't accept this API key");
  if (!response.ok) throw new Error(`Cal.com answered ${response.status}`);
}

/**
 * GET /api/public/projects answers a project's API keys with that one
 * project (Langfuse uses it as its own auth check), 401 for a wrong key
 * pair and 403 for an organization-level key, which cannot read prompts.
 */
async function verifyLangfuse({ baseUrl, publicKey, secretKey }: PlatformCredentials["langfuse"]): Promise<void> {
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/api/public/projects`, {
      headers: { Authorization: `Basic ${Buffer.from(`${publicKey}:${secretKey}`).toString("base64")}`, accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error("Could not reach Langfuse at that host");
  }
  if (response.status === 401) throw new Error("Langfuse rejected these keys — check the public and secret key, and that the host is the one they were created on");
  if (response.status === 403) throw new Error("Langfuse refused these keys. Use a project's API keys (project Settings → API Keys), not an organization's");
  if (!response.ok) throw new Error(`Langfuse answered ${response.status}`);
  const body = (await response.json().catch(() => null)) as { data?: unknown } | null;
  if (!body || !Array.isArray(body.data)) throw new Error("That host did not answer like Langfuse — check the address");
}


async function verifyGoogle(credentials: PlatformCredentials["google"]): Promise<void> {
  const key = googleServiceAccount(credentials);
  // A token for the service account itself proves the key is genuine and
  // live. It cannot prove domain-wide delegation — that is per mailbox, and
  // is what "Test connection" on an email account checks.
  const auth = new googleAuth.JWT({
    email: key.client_email,
    key: key.private_key,
    scopes: ["https://www.googleapis.com/auth/cloud-platform"],
  });
  try {
    await auth.authorize();
  } catch {
    throw new Error("Google rejected this service account key");
  }
  const topic = credentials.gmailWatchTopic;
  if (topic && !/^projects\/[^/]+\/topics\/[^/]+$/.test(topic)) {
    throw new Error("Gmail Pub/Sub topic must look like projects/<project>/topics/<topic>");
  }
}



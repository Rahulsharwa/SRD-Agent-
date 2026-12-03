import "server-only";

import { get } from "node:https";
import { z } from "zod";
import { trackApiRequest } from "@/lib/api-usage/track";
import type { BaserowTable, ProviderKey } from "./providers";

const publicBaserow = "https://api.baserow.io";

export class ProviderCheckError extends Error {
  constructor(message: string, readonly status: number | null = null) {
    super(message);
  }
}

export function baserowOrigin(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ProviderCheckError("Enter a valid Baserow instance URL.");
  }
  const allowed = new Set([
    publicBaserow,
    process.env.BASEROW_LOCAL_ORIGIN ?? "http://localhost:8080",
    ...(process.env.BASEROW_ALLOWED_ORIGINS ?? "").split(",").map((origin) => origin.trim()),
  ]);
  if (!allowed.has(url.origin) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new ProviderCheckError("Use the local Baserow URL or an instance allowed by the AgentSDR server.");
  }
  return url.origin;
}

async function getJson<T>(provider: ProviderKey, action: string, url: string | URL, headers: HeadersInit, schema: z.ZodType<T>) {
  let response: Response;
  try {
    response = await trackApiRequest(provider, action, () => fetch(url, {
      headers: { Accept: "application/json", ...headers },
      signal: AbortSignal.timeout(8_000),
      redirect: "error",
      cache: "no-store",
    }));
  } catch {
    // URLs, headers and upstream error text may contain keys. Keep them server-side.
    throw new ProviderCheckError("Could not reach the provider. Check the service and try again.");
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    const message = response.status === 401 || response.status === 403
      ? "The provider rejected the key or it lacks permission for this check."
      : `The provider returned HTTP ${response.status}.`;
    throw new ProviderCheckError(message, response.status);
  }

  const result = schema.safeParse(await response.json().catch(() => null));
  if (!result.success) throw new ProviderCheckError("The provider returned an unexpected response.", response.status);
  return { data: result.data, status: response.status };
}

// EmailVerify requires its key in the query string. Use the native HTTPS
// client so Next's fetch tracing never records that URL.
async function checkEmailVerify(secret: string) {
  const url = new URL("https://app.emailverify.io/api/v2/check-account-balance");
  url.searchParams.set("key", secret);
  const response = await trackApiRequest("emailverify", "read_credits", () => new Promise<Response>((resolve, reject) => {
    const request = get(url, {
      headers: { Accept: "application/json" }, signal: AbortSignal.timeout(8_000),
    }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("error", reject);
      response.on("data", (chunk: string) => {
        body += chunk;
        if (body.length > 64_000) request.destroy(new Error("Response too large"));
      });
      response.on("end", () => {
        const status = response.statusCode ?? 502;
        resolve(new Response([204, 205, 304].includes(status) ? null : body, { status }));
      });
    });
    request.on("error", reject);
  })).catch(() => {
    throw new ProviderCheckError("Could not reach EmailVerify. Try again.");
  });

  if (response.status !== 200) {
    throw new ProviderCheckError("EmailVerify rejected the check or the service is unavailable.", response.status);
  }
  let data: unknown = null;
  try { data = await response.json(); } catch { /* Report the schema error below. */ }
  const parsed = z.object({ api_status: z.string(), available_credits: z.number() }).safeParse(data);
  if (!parsed.success) throw new ProviderCheckError("EmailVerify returned an unexpected response.", response.status);
  if (parsed.data.api_status !== "enabled") throw new ProviderCheckError("EmailVerify reports that API access is disabled.", response.status);
  return { status: response.status, message: "EmailVerify accepted the key and returned the account balance." };
}

const baserowTables = z.array(z.object({
  id: z.number().int().positive(), name: z.string(), database_id: z.number().int().positive(),
}));

export async function listBaserowTables(origin: string, secret: string): Promise<BaserowTable[]> {
  const { data } = await getJson(
    "baserow", "list_tables", `${baserowOrigin(origin)}/api/database/tables/all-tables/`,
    { Authorization: `Token ${secret}` },
    baserowTables,
  );
  return data.map(({ id, name, database_id }) => ({ id, name, databaseId: database_id }));
}

export async function checkProvider(key: ProviderKey, secret: string, values: Record<string, string>, sender: boolean) {
  const bearer = { Authorization: `Bearer ${secret}` };
  switch (key) {
    case "emailit": {
      if (!sender) {
        const { status } = await getJson("emailit", "list_domains", "https://api.emailit.com/v2/domains?limit=1", bearer, z.object({ data: z.array(z.unknown()) }));
        return { status, message: "Emailit accepted the key and granted access to sending domains." };
      }
      const domain = values.senderEmail.split("@")[1].toLowerCase();
      const { data, status } = await getJson(
        "emailit", "verify_sender", `https://api.emailit.com/v2/domains/${encodeURIComponent(domain)}`, bearer,
        z.object({ name: z.string(), verification_status: z.string(), outgoing: z.boolean() }),
      );
      if (data.name.toLowerCase() !== domain || data.verification_status !== "verified" || !data.outgoing) {
        throw new ProviderCheckError("The sender domain has not been verified for outbound email in Emailit.", status);
      }
      return { status, message: "The sender domain is verified and enabled for outbound email." };
    }
    case "apify": {
      const { status } = await getJson("apify", "read_account", "https://api.apify.com/v2/users/me", bearer, z.object({ data: z.object({ id: z.string() }) }));
      return { status, message: "Apify accepted the token." };
    }
    case "signalhire": {
      const { status } = await getJson("signalhire", "read_credits", "https://www.signalhire.com/api/v1/credits", { apikey: secret }, z.object({ credits: z.number() }));
      return { status, message: "SignalHire accepted the key and returned the credit balance." };
    }
    case "emailverify":
      return checkEmailVerify(secret);
    case "baserow": {
      const origin = baserowOrigin(values.origin);
      const headers = { Authorization: `Token ${secret}` };
      const { status } = await getJson("baserow", "check_token", `${origin}/api/database/tokens/check/`, headers, z.object({ token: z.literal("OK") }));
      if (!values.tableId) return { status, message: "Baserow accepted the database token. Choose a table to check read access." };
      const tables = await listBaserowTables(origin, secret);
      if (!tables.some((table) => String(table.id) === values.tableId && String(table.databaseId) === values.databaseId)) {
        throw new ProviderCheckError("The database token cannot access the selected table.");
      }
      const result = await getJson(
        "baserow", "list_fields", `${origin}/api/database/fields/table/${values.tableId}/`, headers,
        z.array(z.object({ id: z.number() })),
      );
      return { status: result.status, message: "Baserow confirmed read access to the selected table schema." };
    }
  }
}

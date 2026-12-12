import { z } from "zod";
import { maskSecret } from "@/lib/social/redact";
import { BASEROW_CLOUD_ORIGIN } from "./origin";

/**
 * Baserow connections: the shapes the API returns and accepts, and the pure
 * rules behind them. Client-safe (no database, no secrets): the server half
 * is connections.server.ts.
 *
 * Nothing returned here ever carries a secret: a connection shows a masked
 * key hint ("abc…wxyz"), its method, the sign-in email for password
 * connections, its health and its quota group. This is also the row the
 * Access workspace's "Connections" table will mirror (kuma-prompts.md §1).
 */

export const CONNECTION_PURPOSES = ["general", "social", "provisioning"] as const;
export const WORKSPACE_PURPOSES = ["access", "leads_crm", "campaigns", "social", "custom"] as const;
export const QUOTA_SCOPES = ["account", "workspace", "instance"] as const;
export const DEFAULT_MAX_CONCURRENCY = 8;

export type ConnectionStorage = "native" | "social" | "imported_leads";

/** Where an admin changes a connection's credentials. */
export const MANAGED_IN: Record<ConnectionStorage, string> = {
  native: "Baserow connections",
  social: "Social Media settings",
  imported_leads: "Imported Leads settings",
};

/** grid_providers keys of the two connections that existed before the registry. */
export const LEGACY_PROVIDER_KEYS = { social: "social-baserow", imported_leads: "v2-provider-baserow" } as const;
export const nativeProviderKey = (connectionId: string) => `baserow-conn-${connectionId}`;

export type PublicQuotaGroup = {
  id: string;
  name: string;
  origin: string;
  scope: (typeof QUOTA_SCOPES)[number];
  maxConcurrency: number;
  connections: number;
};

export type PublicConnection = {
  id: string;
  name: string;
  provider: "Baserow";
  purpose: (typeof CONNECTION_PURPOSES)[number];
  storage: ConnectionStorage;
  managedIn: string;
  origin: string;
  deployment: "cloud" | "self_hosted";
  authMethod: "token" | "password";
  keyType: "Token" | "Login";
  accountEmail: string | null;
  keyHint: string | null;
  keyVersion: number | null;
  lastRotatedAt: string | null;
  isDefault: boolean;
  status: "unchecked" | "healthy" | "failing" | "auth_failed" | "disconnected";
  lastCheckedAt: string | null;
  lastSuccessAt: string | null;
  lastCheckResult: string | null;
  consecutiveFailures: number;
  quotaGroup: { id: string; name: string; maxConcurrency: number };
  connectedBy: string | null;
  createdAt: string;
  updatedAt: string;
};

export type PublicWorkspace = {
  id: string;
  purpose: (typeof WORKSPACE_PURPOSES)[number];
  name: string;
  connectionId: string;
  baserowWorkspaceId: number | null;
  databaseId: number | null;
  rowsUsed: number | null;
  rowLimit: number | null;
  /** Result of the last structure check: unchecked, ok, missing_fields, broken or missing. */
  status: string;
  checkedAt: string | null;
  blueprintVersion: string | null;
};

export type PublicCredentialVersion = {
  version: number;
  source: string;
  authMethod: "token" | "password";
  keyHint: string | null;
  origin: string;
  changedBy: string | null;
  createdAt: string;
  revokedAt: string | null;
};

/* ------------------------------------------------------------------ inputs */

const name = z.string().trim().min(1, "Enter a name.").max(80, "Use at most 80 characters.");
const positiveId = z.number().int().positive().max(2_147_483_647);

export const credentialsInput = z.object({
  origin: z.string().trim().min(1).max(512).default(BASEROW_CLOUD_ORIGIN),
  authMethod: z.enum(["token", "password"]).default("token"),
  token: z.string().max(1024).optional(),
  email: z.string().max(320).optional(),
  password: z.string().max(1024).optional(),
}).strict();

export const createConnectionInput = credentialsInput.extend({
  name,
  purpose: z.enum(CONNECTION_PURPOSES).default("general"),
  makeDefault: z.boolean().optional(),
  quotaGroupId: z.uuid().optional(),
}).strict();

export const updateConnectionInput = z.object({
  name: name.optional(),
  purpose: z.enum(CONNECTION_PURPOSES).optional(),
  makeDefault: z.literal(true).optional(),
  quotaGroupId: z.uuid().optional(),
  credentials: credentialsInput.optional(),
}).strict();

export const quotaGroupInput = z.object({
  name,
  origin: z.string().trim().min(1).max(512),
  scope: z.enum(QUOTA_SCOPES).default("account"),
  maxConcurrency: z.number().int().min(1).max(100).default(DEFAULT_MAX_CONCURRENCY),
}).strict();

export const quotaGroupUpdateInput = z.object({
  name: name.optional(),
  scope: z.enum(QUOTA_SCOPES).optional(),
  maxConcurrency: z.number().int().min(1).max(100).optional(),
}).strict();

export const workspaceInput = z.object({
  purpose: z.enum(WORKSPACE_PURPOSES),
  connectionId: z.uuid(),
  name: name.optional(),
  baserowWorkspaceId: positiveId.nullable().optional(),
  databaseId: positiveId.nullable().optional(),
}).strict();

export type CredentialsInput = z.infer<typeof credentialsInput>;

export type ParsedAuth = { kind: "token"; token: string } | { kind: "password"; email: string; password: string };

/** Validates the secret half of a credentials input. Returns an error message instead of throwing. */
export function parseAuth(input: CredentialsInput): ParsedAuth | { error: string } {
  if (input.authMethod === "token") {
    const token = (input.token ?? "").trim();
    if (!token) return { error: "Enter the Baserow database token." };
    if (token.length > 512 || /\s/.test(token)) return { error: "That does not look like a Baserow database token." };
    return { kind: "token", token };
  }
  const email = (input.email ?? "").trim();
  if (!email || email.length > 254 || /\s/.test(email) || !email.includes("@")) return { error: "Enter the Baserow account email." };
  const password = input.password ?? "";
  if (!password) return { error: "Enter the Baserow password." };
  if (password.length > 256) return { error: "That password is too long." };
  return { kind: "password", email, password };
}

/** The masked hint stored in credential history and shown to admins. Never enough to use the key. */
export function credentialHint(auth: ParsedAuth): string | null {
  return auth.kind === "token" ? maskSecret(auth.token) : "••••••••";
}

/** Name and scope of the quota group a new origin gets by default. Same Cloud origin → one shared group. */
export function defaultQuotaGroup(origin: string): { name: string; scope: (typeof QUOTA_SCOPES)[number] } {
  if (origin === BASEROW_CLOUD_ORIGIN) return { name: "Baserow Cloud", scope: "account" };
  return { name: `Self-hosted ${new URL(origin).host}`, scope: "instance" };
}

/** Health after a check: a rejected key is `auth_failed`, anything else that failed is `failing`. */
export function healthAfter(ok: boolean, httpStatus: number | null): "healthy" | "failing" | "auth_failed" {
  if (ok) return "healthy";
  return httpStatus === 401 || httpStatus === 403 || httpStatus === 400 ? "auth_failed" : "failing";
}

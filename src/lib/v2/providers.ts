export const PROVIDERS = {
  emailit: {
    name: "Emailit", secretLabel: "API key", description: "Configure a transactional email provider and check your sending domain.",
    help: "Use an Emailit full-scope key for the read-only domain checks.",
  },
  apify: {
    name: "Apify", secretLabel: "API token", description: "Configure an Apify actor for imported-lead and company research.",
    help: "The connection test reads the account profile.",
  },
  signalhire: {
    name: "SignalHire", secretLabel: "API key", description: "Configure professional contact enrichment.",
    help: "The connection test reads the remaining credit balance.",
  },
  emailverify: {
    name: "EmailVerify", secretLabel: "API key", description: "Configure email address verification.",
    help: "The connection test reads the account balance.",
  },
  baserow: {
    name: "Baserow", secretLabel: "Database API token", description: "Choose the Baserow table for Imported Leads CRM.",
    help: "Grant read, create, and update access to the CRM table. Grant delete access to remove leads through AgentSDR. Import sources need read access.",
  },
} as const;

export type ProviderKey = keyof typeof PROVIDERS;
export const TOOL_KEYS = ["apify", "signalhire", "emailverify"] as const;

export function isProviderKey(key: string): key is ProviderKey {
  return Object.hasOwn(PROVIDERS, key);
}

export type BaserowTable = { id: number; name: string; databaseId: number };
export type ConnectionCheck = { ok: boolean; message: string; httpStatus: number | null; checkedAt: string };
export type ProviderStatus = {
  key: ProviderKey;
  configured: boolean;
  values: Record<string, string>;
  lastSuccess: string | null;
  check: ConnectionCheck | null;
  senderCheck: ConnectionCheck | null;
};

/**
 * Platform integrations: the services AgentSDR itself runs on — Google
 * Workspace for Gmail, Cal.com for meetings, Langfuse for the AI's prompts
 * and traces. Each is connected once per organization from the Connection
 * page of the channel it powers (PLATFORM_SETTINGS_HREF), and a feature works
 * only while its integration is connected. None of them is read from env.
 *
 * Not to be confused with `src/lib/integrations`, the enrichment providers a
 * grid column calls per row (any number of accounts each). OpenRouter is not
 * here either: it has its own connection flow under `src/lib/ai`
 * (Settings → AI provider).
 *
 * Client-safe — the settings UI imports this. Credentials are resolved in
 * `credentials.ts`.
 */

import { docsPageUrl } from "@/lib/support";

export type PlatformKey = "google" | "calcom" | "langfuse";

/** The decrypted credential object stored for each platform. */
export type PlatformCredentials = {
  google: {
    /** The service account's email, …@….iam.gserviceaccount.com. */
    clientEmail: string;
    /** PEM, -----BEGIN PRIVATE KEY----- … -----END PRIVATE KEY-----. */
    privateKey: string;
    /** Pub/Sub topic Gmail publishes new-mail notifications to. Empty means replies are not picked up. */
    gmailWatchTopic: string;
  };
  calcom: {
    /**
     * The secret set on the Cal.com webhook (Settings → Developer → Webhooks):
     * Cal.com signs every delivery with it (x-cal-signature-256).
     */
    webhookSecret: string;
    /** Optional Cal.com API key (cal_live_…); empty when not given. */
    apiKey: string;
  };
  langfuse: {
    /** The Langfuse host, e.g. https://cloud.langfuse.com or a self-hosted one — no trailing slash. */
    baseUrl: string;
    /** pk-lf-… */
    publicKey: string;
    /** sk-lf-… */
    secretKey: string;
  };
};

export type PlatformField = {
  key: string;
  label: string;
  placeholder?: string;
  /** Where to find the value — written for someone who has never opened the provider's console. */
  help?: string;
  inputType: "text" | "password" | "textarea";
  required: boolean;
  /**
   * Secret values are never sent back to the browser; leaving one blank when
   * editing keeps the saved value. Non-secret values are shown and prefilled.
   */
  secret: boolean;
};

/** A step, optionally with a value the user must paste elsewhere verbatim — shown with a Copy button. */
export type SetupStep = string | { text: string; copy: string };

export type PlatformIntegration = {
  key: PlatformKey;
  name: string;
  description: string;
  /** What stops working without it — shown on the card and in Connect prompts. */
  enables: string[];
  websiteUrl: string;
  /** The provider's own mark, under public/Integrations - Icon/. */
  iconUrl: string;
  /** Numbered "How to connect" steps at the top of the connect dialog. */
  setupSteps: SetupStep[];
  /** Our own written walkthrough (docs.agentsdr.ai), shown as "How to connect" wherever it is connected. */
  guideUrl?: string;
  /** Our own video walkthrough, once there is one. */
  videoUrl?: string;
  /** The provider's reference docs. */
  docsUrl?: string;
  fields: PlatformField[];
  /**
   * A credentials file the provider hands out, read in the browser to fill
   * the fields so nobody has to open it. Returns field values; throws an
   * Error with a user-facing message if the file is not the expected kind.
   */
  keyFile?: {
    label: string;
    accept: string;
    read: (text: string) => Record<string, string>;
  };
};

const GMAIL_SCOPES = "https://www.googleapis.com/auth/gmail.send,https://www.googleapis.com/auth/gmail.readonly";

export const PLATFORM_INTEGRATIONS: readonly PlatformIntegration[] = [
  {
    key: "google",
    name: "Google Workspace",
    description: "Sends and reads Gmail through a service account with domain-wide delegation.",
    enables: ["Email accounts", "Email campaigns and reply sync"],
    websiteUrl: "https://workspace.google.com",
    iconUrl: "/Integrations - Icon/google.svg",
    guideUrl: docsPageUrl("integrations/google-workspace"),
    docsUrl: "https://developers.google.com/identity/protocols/oauth2/service-account#delegatingauthority",
    setupSteps: [
      "In the Google Cloud console, open APIs & Services → Library and enable the Gmail API.",
      "Open IAM & Admin → Service accounts → Create service account. It needs no roles.",
      "Open the new service account → Keys → Add key → Create new key → JSON. A key file downloads.",
      {
        text: "In the Google Admin console, open Security → Access and data control → API controls → Manage domain-wide delegation → Add new. Paste the service account's Client ID (on its Details tab) and these scopes:",
        copy: GMAIL_SCOPES,
      },
      "Upload the key file below to fill in the fields, or copy each value in by hand.",
    ],
    fields: [
      {
        key: "clientEmail",
        label: "Service account email",
        placeholder: "agentsdr@my-project.iam.gserviceaccount.com",
        help: "Google Cloud console → IAM & Admin → Service accounts, in the Email column. It ends in .iam.gserviceaccount.com.",
        inputType: "text",
        required: true,
        secret: false,
      },
      {
        key: "privateKey",
        label: "Private key",
        placeholder: "-----BEGIN PRIVATE KEY-----\n…\n-----END PRIVATE KEY-----",
        help: "Google only gives this out inside a JSON key file (service account → Keys → Add key → Create new key → JSON). Upload that file above, or open it and copy the private_key value, from -----BEGIN to END PRIVATE KEY-----.",
        inputType: "textarea",
        required: true,
        secret: true,
      },
      {
        key: "gmailWatchTopic",
        label: "Gmail Pub/Sub topic",
        placeholder: "projects/my-project/topics/agentsdr-inbox",
        help: "Google Cloud console → Pub/Sub → Topics: create a topic, give gmail-api-push@system.gserviceaccount.com the Pub/Sub Publisher role on it, and copy its full name. Sending works without it, but email replies are not picked up.",
        inputType: "text",
        required: false,
        secret: false,
      },
    ],
    keyFile: {
      label: "Upload key file",
      accept: "application/json,.json",
      read: (text) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          throw new Error("That file is not a Google key file (it is not JSON).");
        }
        const key = (parsed ?? {}) as Record<string, unknown>;
        if (key.type !== "service_account" || typeof key.client_email !== "string" || typeof key.private_key !== "string") {
          throw new Error("That file is not a service account key file. Download one from the service account's Keys tab.");
        }
        return { clientEmail: key.client_email, privateKey: key.private_key };
      },
    },
  },
  {
    key: "calcom",
    name: "Cal.com",
    description: "Tells the app when a lead books, moves or cancels a meeting from the {{booking_link}} in a CRM reply, so the CRM moves them to Meeting Booked and asks afterwards whether they showed up.",
    enables: ["Meetings booked from CRM replies"],
    websiteUrl: "https://cal.com",
    iconUrl: "https://www.google.com/s2/favicons?domain=cal.com&sz=64",
    docsUrl: "https://cal.com/docs/developing/guides/automation/webhooks",
    setupSteps: [
      "In Cal.com, open Settings → Developer → Webhooks and create a new webhook.",
      "Paste the webhook URL shown on this page (it carries your organization) as the Subscriber URL.",
      "Turn on the Booking created, Booking rescheduled and Booking cancelled triggers.",
      "Type a long random secret into Secret, save the webhook, and paste the same secret below.",
    ],
    fields: [
      {
        key: "webhookSecret",
        label: "Webhook secret",
        help: "The Secret you typed on the Cal.com webhook. Deliveries that are not signed with it are refused.",
        inputType: "password",
        required: true,
        secret: true,
      },
      {
        key: "apiKey",
        label: "API key (optional)",
        placeholder: "cal_live_…",
        help: "Cal.com → Settings → Developer → API keys. Lets the CRM's booking link setting pick the link from your Cal.com event types; without it you paste the link yourself.",
        inputType: "password",
        required: false,
        secret: true,
      },
    ],
  },
  {
    key: "langfuse",
    name: "Langfuse",
    description: "Holds the prompts the AI uses, versioned and editable without a deploy, and traces every AI call.",
    enables: [
      "Editing the AI's prompts in Langfuse (versioned)",
      "Traces of every AI call: inputs, outputs, tokens and cost, phone calls as sessions",
    ],
    websiteUrl: "https://langfuse.com",
    iconUrl: "/Integrations - Icon/langfuse.svg",
    guideUrl: docsPageUrl("integrations/langfuse"),
    docsUrl: "https://langfuse.com/docs",
    setupSteps: [
      "In Langfuse (cloud.langfuse.com, or your own Langfuse v3+), create a project for this app, or open an existing one.",
      "Open the project's Settings → API Keys → Create new API keys. Copy the public and the secret key; the secret is shown only once.",
      "Paste the host, the public key and the secret key below.",
      "Save. The app uploads its prompts to the project, labelled production. Prompts already in the project are never overwritten.",
    ],
    fields: [
      {
        key: "baseUrl",
        label: "Host",
        placeholder: "https://cloud.langfuse.com",
        help: "The address you open Langfuse at: https://cloud.langfuse.com (EU), https://us.cloud.langfuse.com (US), or your self-hosted Langfuse. https:// is added if missing.",
        inputType: "text",
        required: true,
        secret: false,
      },
      {
        key: "publicKey",
        label: "Public key",
        placeholder: "pk-lf-…",
        help: "Project settings → API Keys, the key starting pk-lf-.",
        inputType: "text",
        required: true,
        secret: false,
      },
      {
        key: "secretKey",
        label: "Secret key",
        placeholder: "sk-lf-…",
        help: "Shown once, next to the public key, when you create the API keys. It starts sk-lf-.",
        inputType: "password",
        required: true,
        secret: true,
      },
    ],
  },
];

/** OpenRouter is connected on the AI provider page; the Integrations page only shows its card. */
export const OPENROUTER_ICON_URL = "/Integrations - Icon/openrouter.svg";

/**
 * Where each integration is connected in Settings: the Connection page of
 * the channel it powers.
 */
export const PLATFORM_SETTINGS_HREF: Record<PlatformKey, string> = {
  google: "/settings/email-connection",
  calcom: "/settings/email-connection",
  langfuse: "/settings/ai",
};

/** Where that page sits in the Settings sidebar, for messages. */
export const PLATFORM_SETTINGS_LABEL: Record<PlatformKey, string> = {
  google: "Settings → Email → Connection",
  calcom: "Settings → Email → Connection",
  langfuse: "Settings → AI provider",
};

export function getPlatformIntegration(key: string): PlatformIntegration | null {
  return PLATFORM_INTEGRATIONS.find((integration) => integration.key === key) ?? null;
}

export function isPlatformKey(key: string): key is PlatformKey {
  return getPlatformIntegration(key) !== null;
}

/** What the settings UI receives about one platform — never a secret value. */
export type PlatformStatus = {
  key: PlatformKey;
  connected: boolean;
  /** Non-secret field values, for display and to prefill the edit form. */
  values: Record<string, string>;
  /** Secret fields that currently hold a value. */
  secretsSet: string[];
  verifiedAt: string | null;
  /** Langfuse only: the outcome of uploading AgentSDR's prompts on the last save. */
  prompts?: LangfusePromptUpload | null;
};

/** What happened when AgentSDR uploaded its prompts to an organization's Langfuse project. */
export type LangfusePromptUpload = {
  /** uploaded: every missing prompt was created (possibly none). failed: Langfuse refused or could not be reached. */
  status: "uploaded" | "failed";
  at: string;
  /** Prompts created in the project. */
  created: number;
  /** Prompts the project already had, left as they are. */
  existing: number;
  /** Why it failed, in words for the settings page. */
  message?: string;
};

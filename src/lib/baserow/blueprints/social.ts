import { datetime, int, longText, text, url, type Blueprint, type BlueprintTable } from "./types";

/**
 * "Social Media": n8n's workspace. n8n owns the content table; AgentSDR only
 * needs its approval fields and, optionally, a Dispatches table. The names
 * are the defaults of src/lib/social/mapping.ts, which Settings → Social
 * Media can map to others, so this workspace is checked by Social's own
 * mapping check (structure.server.ts) and never fixed from here. The
 * blueprint exists for the Kuma prompt and the registry.
 */

const plainText = ["text", "long_text"] as const;
const status = { accepts: ["text", "long_text", "single_select"] } as const;
const dateOrText = { accepts: ["date", ...plainText] } as const;

const contentTable: BlueprintTable = {
  key: "social_assets",
  name: "Social_Assets",
  direction: "both",
  customerCreates: "yes",
  extendOnly: true,
  fields: [
    text("Approval Status", status),
    longText("Approval Feedback", { accepts: plainText }),
    text("Approved By", { accepts: plainText }),
    datetime("Approved At", dateOrText),
    datetime("Content Updated At", dateOrText),
    text("Publish Status", status),
  ],
};

const dispatchesTable: BlueprintTable = {
  key: "dispatches",
  name: "Dispatches",
  direction: "push",
  customerCreates: "no",
  optional: true,
  fields: [
    text("Dispatch ID", { required: true, accepts: plainText }),
    text("Asset ID", { accepts: plainText }),
    int("Content Record ID", { accepts: plainText }),
    text("Platform", { accepts: plainText }),
    text("Account ID", { accepts: plainText }),
    datetime("Approved At", dateOrText),
    datetime("Scheduled For", dateOrText),
    text("Publish Status", status),
    text("Zernio Post ID", { accepts: plainText }),
    text("Platform Post ID", { accepts: plainText }),
    datetime("Published At", dateOrText),
    url("Post URL", { accepts: plainText }),
    longText("Last Error", { accepts: plainText }),
    int("Retry Count", { accepts: plainText }),
    datetime("Last Attempt At", dateOrText),
  ],
};

export const socialBlueprint: Blueprint = {
  purpose: "social",
  version: "1",
  workspaceName: "Social Media",
  databaseName: null,
  fixable: false,
  tables: [contentTable, dispatchesTable],
};

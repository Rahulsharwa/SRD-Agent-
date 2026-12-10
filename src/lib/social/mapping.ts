import { createHash } from "node:crypto";
import {
  DISPATCH_STATUS_LABEL,
  isSocialPlatform,
  REVIEW_STATUS_LABEL,
  SOCIAL_PLATFORMS,
  type DispatchStatus,
  type MediaItem,
  type PlatformContent,
  type ReviewStatus,
  type SocialContentItem,
  type SocialPlatform,
} from "./contract";

/**
 * How AgentSDR reads and writes the n8n content table in Baserow.
 *
 * The mapping is explicit — every field is named, nothing is guessed from
 * headers at runtime — and stored per organization (social_settings.mapping).
 * DEFAULT_MAPPING matches the "Social_Assets" table as uploaded (28 columns:
 * id, Asset ID, Content Title, Insta *, LinkedIn *, GBP *, X *, …), so the
 * n8n workflow and its columns stay exactly as they are. AgentSDR only ever
 * writes the `review` fields and, when configured, rows of a separate
 * dispatch table; it never writes a content column.
 *
 * Pure apart from node:crypto (server-only callers).
 */

export type PlatformFields = { caption: string; hashtags?: string; cta?: string; media?: string };

export type ReviewFields = {
  status: string;
  feedback: string;
  reviewer: string;
  reviewedAt: string;
  contentUpdatedAt: string;
  /** Optional: a one-line roll-up of the row's dispatches ("Published 2 · Scheduled 1"). */
  publishStatus?: string;
};

export const DISPATCH_FIELD_KEYS = [
  "dispatchId", "assetId", "recordId", "platform", "accountId", "approvedAt", "scheduledFor", "status",
  "zernioPostId", "platformPostId", "publishedAt", "postUrl", "lastError", "retryCount", "lastAttemptAt",
] as const;
export type DispatchFieldKey = (typeof DISPATCH_FIELD_KEYS)[number];

export type FieldMapping = {
  assetId: string;
  title: string;
  campaign?: string;
  /** Optional field listing target platforms; without it a platform is targeted when its caption is filled. */
  targetPlatforms?: string;
  platforms: Partial<Record<SocialPlatform, PlatformFields>>;
  review: ReviewFields;
  /** A second Baserow table with one row per dispatch, upserted by Dispatch ID. Optional. */
  dispatchTable?: { tableId: number; fields: Record<DispatchFieldKey, string> };
};

export const DEFAULT_MAPPING: FieldMapping = {
  assetId: "Asset ID",
  title: "Content Title",
  campaign: "Content Campaign",
  platforms: {
    instagram: { caption: "Insta Caption", hashtags: "Insta Hashtags", cta: "Insta CTA", media: "Image / Video File" },
    linkedin: { caption: "LinkedIn caption", hashtags: "LinkedIn hashtag", cta: "LinkedIn CPT", media: "LinkedIn image file" },
    googlebusiness: { caption: "GBP caption", hashtags: "GBP hashtag", cta: "GBP CTA", media: "GBP image file" },
    twitter: { caption: "X caption", hashtags: "X hashtag", cta: "X CTA", media: "X image file" },
  },
  // Not in the uploaded table: add these columns in Baserow (text, long
  // text or date), or map existing ones, before writes are enabled.
  review: {
    status: "Approval Status",
    feedback: "Approval Feedback",
    reviewer: "Approved By",
    reviewedAt: "Approved At",
    contentUpdatedAt: "Content Updated At",
    publishStatus: "Publish Status",
  },
};

export const DEFAULT_DISPATCH_FIELDS: Record<DispatchFieldKey, string> = {
  dispatchId: "Dispatch ID",
  assetId: "Asset ID",
  recordId: "Content Record ID",
  platform: "Platform",
  accountId: "Account ID",
  approvedAt: "Approved At",
  scheduledFor: "Scheduled For",
  status: "Publish Status",
  zernioPostId: "Zernio Post ID",
  platformPostId: "Platform Post ID",
  publishedAt: "Published At",
  postUrl: "Post URL",
  lastError: "Last Error",
  retryCount: "Retry Count",
  lastAttemptAt: "Last Attempt At",
};

/* ------------------------------------------------------------------ reading */

export type BaserowField = {
  id: number;
  name: string;
  type: string;
  read_only?: boolean;
  primary?: boolean;
  date_include_time?: boolean;
  select_options?: { id: number; value: string }[];
};

export type BaserowRow = { id: number } & Record<string, unknown>;

/** Flattens Baserow cell values (select objects, link rows, lookups) to text. */
export function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(cellText).filter(Boolean).join(", ");
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if ("value" in record) return cellText(record.value);
    if ("name" in record) return cellText(record.name);
  }
  return "";
}

const VIDEO_EXT = /\.(mp4|mov|m4v|webm|avi|mkv)(?:$|\?)/i;
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|heic|avif)(?:$|\?)/i;

/**
 * A file field is an array of { url, visible_name, mime_type, is_image, … }.
 * A text field may hold URLs instead (one per line or comma). Anything whose
 * type cannot be told is left out rather than sent as the wrong type.
 */
export function mediaFrom(value: unknown): MediaItem[] {
  const items: MediaItem[] = [];
  const push = (url: string, name: string, mime?: string, isImage?: boolean) => {
    if (!/^https:\/\//i.test(url)) return;
    const type = mime?.startsWith("video/") || VIDEO_EXT.test(url) || VIDEO_EXT.test(name)
      ? "video"
      : isImage || mime?.startsWith("image/") || IMAGE_EXT.test(url) || IMAGE_EXT.test(name)
        ? "image"
        : null;
    if (type) items.push({ url, name, type });
  };
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (entry && typeof entry === "object") {
        const file = entry as Record<string, unknown>;
        const url = typeof file.url === "string" ? file.url : "";
        const name = typeof file.visible_name === "string" ? file.visible_name : typeof file.name === "string" ? file.name : "";
        push(url, name, typeof file.mime_type === "string" ? file.mime_type : undefined, file.is_image === true);
      } else if (typeof entry === "string") {
        push(entry, entry);
      }
    }
  } else if (typeof value === "string") {
    for (const part of value.split(/[\s,]+/)) if (part) push(part, part.split("/").pop() ?? part);
  }
  return items;
}

const PLATFORM_ALIASES: Record<string, SocialPlatform> = {
  insta: "instagram", ig: "instagram", x: "twitter", "google business": "googlebusiness",
  "google business profile": "googlebusiness", gbp: "googlebusiness", fb: "facebook",
};

export function parsePlatforms(text: string): SocialPlatform[] {
  const found = new Set<SocialPlatform>();
  for (const raw of text.split(/[,;\n]+/)) {
    const token = raw.trim().toLowerCase();
    if (!token) continue;
    const platform = isSocialPlatform(token) ? token : PLATFORM_ALIASES[token];
    if (platform) found.add(platform);
  }
  return SOCIAL_PLATFORMS.filter((platform) => found.has(platform));
}

function variant(row: BaserowRow, platform: SocialPlatform, fields: PlatformFields): PlatformContent {
  return {
    platform,
    caption: cellText(row[fields.caption]).trim(),
    hashtags: fields.hashtags ? cellText(row[fields.hashtags]).trim() : "",
    cta: fields.cta ? cellText(row[fields.cta]).trim() : "",
    media: fields.media ? mediaFrom(row[fields.media]) : [],
  };
}

/**
 * The revision approval is bound to: everything that would change what is
 * published — every mapped platform's caption, hashtags, CTA and media, and
 * the target platforms. Title and campaign are labels, not published, and
 * media are compared by URL and name (Baserow re-signs nothing on read).
 */
export function contentRevision(item: Pick<SocialContentItem, "targets" | "variants">): string {
  const canonical = {
    targets: [...item.targets].sort(),
    variants: [...item.variants]
      .sort((a, b) => a.platform.localeCompare(b.platform))
      .map((v) => [v.platform, v.caption, v.hashtags, v.cta, v.media.map((m) => [m.url.split("?")[0], m.name, m.type])]),
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export function mapRow(row: BaserowRow, mapping: FieldMapping): SocialContentItem {
  const variants = SOCIAL_PLATFORMS.flatMap((platform) => {
    const fields = mapping.platforms[platform];
    return fields ? [variant(row, platform, fields)] : [];
  });
  const explicit = mapping.targetPlatforms ? parsePlatforms(cellText(row[mapping.targetPlatforms])) : null;
  const targets = explicit ?? variants.filter((v) => v.caption).map((v) => v.platform);
  const base = { targets, variants: variants.filter((v) => targets.includes(v.platform)) };
  return {
    recordId: row.id,
    assetId: cellText(row[mapping.assetId]).trim() || String(row.id),
    title: cellText(row[mapping.title]).trim(),
    campaign: mapping.campaign ? cellText(row[mapping.campaign]).trim() : "",
    ...base,
    revision: contentRevision(base),
  };
}

/** The text published for one platform: caption, CTA, then hashtags, each separated by a blank line. */
export { composeText } from "./contract";

/* --------------------------------------------------------------- validation */

const TEXT_TYPES = ["text", "long_text"];
const READ_TYPES = [...TEXT_TYPES, "file", "url", "single_select", "multiple_select", "link_row", "lookup", "formula", "rollup", "number", "autonumber", "uuid"];

export type MappingProblem = { field: string; role: string; problem: string };
export type MappingCheck = { ok: boolean; writable: boolean; problems: MappingProblem[]; warnings: string[] };

function checkField(byName: Map<string, BaserowField>, name: string | undefined, role: string, accept: string[], write: boolean, problems: MappingProblem[]) {
  if (!name) return;
  const field = byName.get(name);
  if (!field) return void problems.push({ field: name, role, problem: "No field with this name in the table." });
  if (!accept.includes(field.type)) return void problems.push({ field: name, role, problem: `Field type “${field.type}” cannot be used here (expected ${accept.join(" / ")}).` });
  if (write && field.read_only) problems.push({ field: name, role, problem: "This field is read-only (formula or lookup); AgentSDR cannot write it." });
}

/**
 * Checks a mapping against the table's live fields. Reading needs the
 * content fields; writes (approval and workflow status) are enabled only
 * when every review field exists with a writable type. Never modifies the table.
 */
export function validateMapping(mapping: FieldMapping, fields: BaserowField[], dispatchFields?: BaserowField[]): MappingCheck {
  const byName = new Map(fields.map((field) => [field.name, field]));
  const readProblems: MappingProblem[] = [];
  const writeProblems: MappingProblem[] = [];
  const warnings: string[] = [];

  checkField(byName, mapping.assetId, "Asset ID", READ_TYPES, false, readProblems);
  checkField(byName, mapping.title, "Title", READ_TYPES, false, readProblems);
  checkField(byName, mapping.campaign, "Campaign", READ_TYPES, false, readProblems);
  checkField(byName, mapping.targetPlatforms, "Target platforms", READ_TYPES, false, readProblems);
  const mapped = Object.entries(mapping.platforms) as [SocialPlatform, PlatformFields][];
  if (!mapped.length) readProblems.push({ field: "—", role: "Platforms", problem: "Map at least one platform's caption field." });
  for (const [platform, f] of mapped) {
    checkField(byName, f.caption, `${platform} caption`, READ_TYPES, false, readProblems);
    checkField(byName, f.hashtags, `${platform} hashtags`, READ_TYPES, false, readProblems);
    checkField(byName, f.cta, `${platform} CTA`, READ_TYPES, false, readProblems);
    checkField(byName, f.media, `${platform} media`, ["file", "url", ...TEXT_TYPES], false, readProblems);
  }

  const review = mapping.review;
  checkField(byName, review.status, "Approval status", [...TEXT_TYPES, "single_select"], true, writeProblems);
  checkField(byName, review.feedback, "Feedback", TEXT_TYPES, true, writeProblems);
  checkField(byName, review.reviewer, "Approver", TEXT_TYPES, true, writeProblems);
  checkField(byName, review.reviewedAt, "Approval time", ["date", ...TEXT_TYPES], true, writeProblems);
  checkField(byName, review.contentUpdatedAt, "Content updated time", ["date", ...TEXT_TYPES], true, writeProblems);
  checkField(byName, review.publishStatus, "Publish status", [...TEXT_TYPES, "single_select"], true, writeProblems);
  const contentNames = new Set([mapping.assetId, mapping.title, mapping.campaign, mapping.targetPlatforms,
    ...mapped.flatMap(([, f]) => [f.caption, f.hashtags, f.cta, f.media])].filter(Boolean));
  for (const name of Object.values(review)) {
    if (name && contentNames.has(name)) writeProblems.push({ field: name, role: "Review field", problem: "A review field cannot also be a content field: AgentSDR never writes content." });
  }
  const statusField = byName.get(review.status);
  if (statusField?.type === "single_select") {
    const options = new Set((statusField.select_options ?? []).map((option) => option.value));
    const missing = Object.values(REVIEW_STATUS_LABEL).filter((label) => !options.has(label));
    if (missing.length) writeProblems.push({ field: review.status, role: "Approval status", problem: `Add these select options: ${missing.join(", ")}.` });
  }

  if (mapping.dispatchTable) {
    if (!dispatchFields) {
      writeProblems.push({ field: String(mapping.dispatchTable.tableId), role: "Dispatch table", problem: "Could not read the dispatch table's fields." });
    } else {
      const dispatchByName = new Map(dispatchFields.map((field) => [field.name, field]));
      for (const key of DISPATCH_FIELD_KEYS) {
        const accept = key === "retryCount" ? ["number", ...TEXT_TYPES] : ["scheduledFor", "approvedAt", "publishedAt", "lastAttemptAt"].includes(key) ? ["date", ...TEXT_TYPES] : key === "postUrl" ? ["url", ...TEXT_TYPES] : key === "status" ? [...TEXT_TYPES, "single_select"] : TEXT_TYPES;
        checkField(dispatchByName, mapping.dispatchTable.fields[key], `Dispatch ${key}`, accept, true, writeProblems);
      }
    }
  } else {
    warnings.push("No dispatch table is mapped: dispatch details are kept in AgentSDR only, and the content row gets the publish-status roll-up.");
  }

  const problems = [...readProblems, ...writeProblems];
  return { ok: readProblems.length === 0, writable: problems.length === 0, problems, warnings };
}

/* ------------------------------------------------------------------ writing */

/** A Baserow cell value for a field: select options by id, dates by type, numbers as numbers. */
export function cellValue(field: BaserowField | undefined, value: string | number | null): unknown {
  if (value === null || value === "") return field?.type === "number" ? null : field?.type === "date" ? null : field?.type === "single_select" ? null : "";
  if (!field) return value;
  if (field.type === "single_select") {
    const option = field.select_options?.find((candidate) => candidate.value === String(value));
    return option ? option.id : null;
  }
  if (field.type === "date") {
    const date = new Date(String(value));
    if (Number.isNaN(date.getTime())) return null;
    return field.date_include_time ? date.toISOString() : date.toISOString().slice(0, 10);
  }
  if (field.type === "number") return Number(value);
  return String(value);
}

export type ReviewPatch = {
  status: ReviewStatus;
  feedback: string | null;
  reviewer: string | null;
  reviewedAt: string | null;
  contentUpdatedAt: string | null;
  publishStatus?: string | null;
};

/** Logical review values → { "Field name": cell value } for PATCH …/rows/table/:id/:row/?user_field_names=true. */
export function reviewRowPatch(mapping: FieldMapping, fields: BaserowField[], patch: Partial<ReviewPatch>): Record<string, unknown> {
  const byName = new Map(fields.map((field) => [field.name, field]));
  const out: Record<string, unknown> = {};
  const set = (name: string | undefined, value: string | number | null | undefined) => {
    if (!name || value === undefined) return;
    out[name] = cellValue(byName.get(name), value);
  };
  set(mapping.review.status, patch.status ? REVIEW_STATUS_LABEL[patch.status] : undefined);
  set(mapping.review.feedback, patch.feedback);
  set(mapping.review.reviewer, patch.reviewer);
  set(mapping.review.reviewedAt, patch.reviewedAt);
  set(mapping.review.contentUpdatedAt, patch.contentUpdatedAt);
  if (patch.publishStatus !== undefined) set(mapping.review.publishStatus, patch.publishStatus);
  return out;
}

export type DispatchMirror = {
  dispatchId: string;
  assetId: string;
  recordId: number;
  platform: SocialPlatform;
  accountId: string;
  approvedAt: string | null;
  scheduledFor: string | null;
  status: DispatchStatus;
  zernioPostId: string | null;
  platformPostId: string | null;
  publishedAt: string | null;
  postUrl: string | null;
  lastError: string | null;
  retryCount: number;
  lastAttemptAt: string | null;
};

export function dispatchRowPatch(mapping: NonNullable<FieldMapping["dispatchTable"]>, fields: BaserowField[], mirror: DispatchMirror): Record<string, unknown> {
  const byName = new Map(fields.map((field) => [field.name, field]));
  const values: Record<DispatchFieldKey, string | number | null> = {
    ...mirror,
    recordId: String(mirror.recordId),
    status: DISPATCH_STATUS_LABEL[mirror.status],
  };
  return Object.fromEntries(DISPATCH_FIELD_KEYS.map((key) => {
    const name = mapping.fields[key];
    return [name, cellValue(byName.get(name), values[key])];
  }));
}

/** "Published 2 · Scheduled 1", in status order; empty when there are no dispatches. */
export function publishRollup(statuses: DispatchStatus[]): string {
  const counts = new Map<DispatchStatus, number>();
  for (const status of statuses) counts.set(status, (counts.get(status) ?? 0) + 1);
  return (Object.keys(DISPATCH_STATUS_LABEL) as DispatchStatus[])
    .filter((status) => counts.has(status))
    .map((status) => `${DISPATCH_STATUS_LABEL[status]} ${counts.get(status)}`)
    .join(" · ");
}

/** Parses a stored mapping defensively; anything malformed falls back to the default. */
export function parseMapping(value: unknown): FieldMapping {
  if (!value || typeof value !== "object") return DEFAULT_MAPPING;
  const candidate = value as Partial<FieldMapping>;
  if (typeof candidate.assetId !== "string" || typeof candidate.title !== "string" || !candidate.platforms || !candidate.review) return DEFAULT_MAPPING;
  return candidate as FieldMapping;
}

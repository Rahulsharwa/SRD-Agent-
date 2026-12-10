import type { BaserowField, BaserowRow } from "@/lib/social/mapping";

/**
 * The n8n "Social_Assets" table as uploaded (export - Social_Assets - Grid.csv,
 * 28 columns), in the shape Baserow's REST API returns it. Header names are
 * the real ones; the text is invented so no client copy lives in the repo.
 * Field types follow what the export shows (file fields export as
 * "name (url)", the campaign/keyword columns as linked-row ids).
 */
let nextId = 1000;
const field = (name: string, type: string, extra: Partial<BaserowField> = {}): BaserowField => ({ id: nextId++, name, type, ...extra });

export const SOCIAL_ASSET_FIELDS: BaserowField[] = [
  field("Asset ID", "autonumber", { read_only: true, primary: true }),
  field("Content Title", "text"),
  field("Insta Caption", "long_text"),
  field("Insta Hashtags", "long_text"),
  field("Insta CTA", "text"),
  field("Insta Image Prompt", "long_text"),
  field("Image / Video File", "file"),
  field("Content Format", "single_select", { select_options: [] }),
  field("Version", "text"),
  field("Content Status", "single_select", { select_options: [] }),
  field("Content Campaign", "link_row"),
  field("LinkedIn caption", "long_text"),
  field("LinkedIn hashtag", "text"),
  field("LinkedIn CPT", "text"),
  field("LinkedIn image prompt", "long_text"),
  field("LinkedIn image file", "file"),
  field("GBP caption", "long_text"),
  field("GBP hashtag", "text"),
  field("GBP CTA", "text"),
  field("GBP image prompt", "long_text"),
  field("GBP image file", "file"),
  field("X caption", "long_text"),
  field("X hashtag", "text"),
  field("X CTA", "text"),
  field("X image prompt", "long_text"),
  field("X image file", "file"),
  field("Seed Keywords", "link_row"),
];

/** The six columns an admin adds so AgentSDR can write approval and status back. */
export const REVIEW_FIELDS: BaserowField[] = [
  field("Approval Status", "single_select", {
    select_options: ["Waiting Approval", "Approved", "Changes Requested", "Rejected"].map((value, index) => ({ id: 9000 + index, value })),
  }),
  field("Approval Feedback", "long_text"),
  field("Approved By", "text"),
  field("Approved At", "date", { date_include_time: true }),
  field("Content Updated At", "date", { date_include_time: true }),
  field("Publish Status", "text"),
];

const file = (name: string, ext = "png", mime = "image/png") => ({
  url: `https://baserow-media.example.com/user_files/${name}.${ext}`,
  visible_name: `${name}.${ext}`,
  name: `${name}.${ext}`,
  mime_type: mime,
  is_image: mime.startsWith("image/"),
  size: 1024,
});

export function socialAssetRow(id: number, overrides: Record<string, unknown> = {}): BaserowRow {
  return {
    id,
    "Asset ID": String(id),
    "Content Title": `Readiness checklist ${id}`,
    "Insta Caption": `Instagram caption ${id}: finishing a course is not the same as shipping.`,
    "Insta Hashtags": "#AgenticAI #Upskilling",
    "Insta CTA": "Save this for your next planning meeting.",
    "Insta Image Prompt": "A clean checklist graphic",
    "Image / Video File": [file(`insta_${id}`)],
    "Content Format": null,
    Version: "",
    "Content Status": null,
    "Content Campaign": [{ id: 10, value: "Q1 launch" }],
    "LinkedIn caption": `LinkedIn caption ${id}: can your team ship agents to production?`,
    "LinkedIn hashtag": "#AgenticAI #TechLeadership",
    "LinkedIn CPT": "Share your approach in the comments.",
    "LinkedIn image prompt": "A team at a whiteboard",
    "LinkedIn image file": [file(`linkedin_${id}`)],
    "GBP caption": `Business Profile caption ${id}.`,
    "GBP hashtag": "#CorporateTraining",
    "GBP CTA": "Explore our training programmes.",
    "GBP image prompt": "Office exterior",
    "GBP image file": [file(`gbp_${id}`)],
    "X caption": `X caption ${id}: course completion ≠ production readiness.`,
    "X hashtag": "#AgenticAI",
    "X CTA": "What would you prioritise?",
    "X image prompt": "Minimal graphic",
    "X image file": [file(`x_${id}`)],
    "Seed Keywords": [{ id: 14, value: "agentic ai" }],
    ...overrides,
  };
}

export const videoFile = (name: string) => file(name, "mp4", "video/mp4");

/**
 * A referral: a lead's reply named someone else to talk to ("speak to Arjun,
 * arjun@brand.in, he runs our ads"). Client-safe shapes shared by the API,
 * the Action required list and the record's Referral card.
 *
 * Flow: the AI reads the contact out of the reply (only details that appear in
 * it) → the referrer's record sits in Action required, group "referral" → a
 * person checks the contact and starts outreach (the referred person becomes a
 * lead of their own and is enrolled in the chosen campaign per channel) or
 * dismisses it. Server half: referrals.ts.
 *
 * Email always runs from the chosen campaign. Three options decide how its
 * emails go out to the referred person (each offered only when possible):
 * from the mailbox that emailed the referrer, as replies on the referrer's
 * own Gmail thread (which also means that mailbox), and with the referrer in
 * Cc or Bcc. They are stored on the campaign lead (outreach_leads.reply_thread,
 * cc_emails / bcc_emails, a pinned mailbox_id) and every step honours them.
 */

export const REFERRAL_STATUSES = ["pending", "started", "dismissed"] as const;
export type ReferralStatus = (typeof REFERRAL_STATUSES)[number];

/** Email only since LinkedIn, WhatsApp and calling were retired; older rows may still hold those keys in `channels`. */
export const REFERRAL_CHANNELS = ["email"] as const;
export type ReferralChannel = (typeof REFERRAL_CHANNELS)[number];

export const REFERRAL_CHANNEL_LABELS: Record<ReferralChannel, string> = {
  email: "Email",
};

/** What a referral needs for each channel to be possible at all. */
export function referralChannelAvailable(
  referral: Pick<Referral, "email" | "phone" | "linkedinUrl">,
  channel: ReferralChannel,
): boolean {
  void channel;
  return Boolean(referral.email);
}

/** How the referred person's campaign emails may go out, as far as the referral allows (null = not possible). */
export type ReferralEmailOptions = {
  /** The mailbox that last emailed the referrer (connected). */
  mailbox: string | null;
  /** The referrer's own email thread, in that mailbox: its subject. Null for anonymous referrals and when there is none. */
  threadSubject: string | null;
  /** The referrer's address to Cc or Bcc. Null for anonymous referrals. */
  referrerEmail: string | null;
  referrerName: string | null;
};

/** What the person chose in the referral box for email. Same thread implies same mailbox; Cc and Bcc exclude each other. */
export type ReferralEmailChoice = { sameMailbox: boolean; sameThread: boolean; ccReferrer: boolean; bccReferrer: boolean };

export type ReferralChannelResult = {
  campaignId: string;
  campaignName: string;
  /** "enrolled", or why not ("already in this campaign", "suppressed", …). */
  outcome: "enrolled" | "skipped" | "failed";
  message: string | null;
};

export type Referral = {
  id: string;
  /** The referrer's CRM record. */
  crmRecordId: string;
  referrerPersonId: string;
  sourceMessageId: string | null;
  name: string | null;
  email: string | null;
  /** E.164 once normalized; as written when it could not be. */
  phone: string | null;
  linkedinUrl: string | null;
  role: string | null;
  companyName: string | null;
  /** The sentence of the reply that names them, for the person checking it. */
  context: string | null;
  /** The referrer asked not to be named to them. */
  anonymous: boolean;
  status: ReferralStatus;
  source: "ai" | "human";
  /** The lead created for them once outreach started. */
  referredPersonId: string | null;
  channels: Partial<Record<ReferralChannel, ReferralChannelResult>> | null;
  decidedBy: string | null;
  decidedAt: string | null;
  createdAt: string;
  /** For a pending referral: which email options are possible (see the header). */
  emailOptions?: ReferralEmailOptions | null;
};

/** PATCH /api/crm/referrals/:id — edit a pending referral. */
export type ReferralUpdateRequest = Partial<Pick<Referral, "name" | "email" | "phone" | "linkedinUrl" | "role" | "companyName" | "anonymous">>;

/** POST /api/crm/records/:id/referrals — a person adds one the AI missed. */
export type ReferralCreateRequest = Pick<Referral, "name" | "email" | "phone" | "linkedinUrl"> & Partial<Pick<Referral, "role" | "companyName" | "anonymous">>;

/** POST /api/crm/referrals/:id/start — campaign per channel; omitted channels are not used. `email`: how its emails go out (default: none of the options). */
export type ReferralStartRequest = { channels: Partial<Record<ReferralChannel, string>>; email?: Partial<ReferralEmailChoice> };
export type ReferralStartResponse = {
  referral: Referral;
  person: { id: string; name: string | null };
  results: Partial<Record<ReferralChannel, ReferralChannelResult>>;
};

/** GET /api/crm/referrals/targets — campaigns a referral can be enrolled in, per channel. */
export type ReferralTarget = { id: string; name: string; status: string; suggested: boolean };
export type ReferralTargetsResponse = Record<ReferralChannel, ReferralTarget[]>;

/** On an Action required row (`referral` field) and in the record workspace (`referrals`). */
export type ReferralSummary = Pick<Referral, "id" | "name" | "email" | "phone" | "linkedinUrl" | "role" | "status">;

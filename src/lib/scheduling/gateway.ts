import { enrollmentScheduling } from "./campaign";
import { syncMeetingCrm } from "./crmSync";
import { publicAppUrl } from "@/lib/http/publicAppUrl";
import { confirmationToken, validConfirmationToken } from "./confirmation";
import "server-only";

import { and, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import { appendCrmEvent } from "@/lib/crm/events";
import { applySchedulingMeeting } from "@/lib/crm/meetings";
import { isPersonDoNotContact } from "@/lib/crm/policies";
import { crmMeetings, crmRecords } from "@/lib/crm/schema";
import { people } from "@/lib/leads/schema";
import { outreachLeads } from "@/lib/outreach/schema";
import { leadsInOrg } from "@/lib/outreach/orgScope";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { calendly, calendlyEvent, calendlyInvitee, calendlyPath, calendlySlots, googleCalendar, googleSlots, httpsLink, SchedulingError } from "./adapters";
import { canOfferBookingLink } from "./policy";
import { meetingProposals, type Slot } from "./schema";
import { schedulingSettings } from "./settings";

type Proposal = typeof meetingProposals.$inferSelect;
type MeetingInfo = { uid: string; start: Date; end: Date; joinUrl: string | null; rescheduleUrl: string | null };
const active = ["proposed", "link", "submitting", "uncertain", "booked"] as const;
const proposalsFor = (recordId: string) => and(inOrg(meetingProposals), eq(meetingProposals.recordId, recordId));
const proposalById = (id: string) => and(inOrg(meetingProposals), eq(meetingProposals.id, id));

export async function listMeetings() {
  return db.select({ id: crmMeetings.id, recordId: crmMeetings.crmRecordId, provider: crmMeetings.provider,
    startAt: crmMeetings.startAt, endAt: crmMeetings.endAt, timezone: crmMeetings.meetingTimezone,
    status: crmMeetings.status, joinUrl: crmMeetings.joinUrl, rescheduleUrl: crmMeetings.rescheduleUrl,
    name: people.fullName }).from(crmMeetings).innerJoin(people, eq(crmMeetings.personId, people.id))
    .where(and(inOrg(crmMeetings), inOrg(people))).orderBy(desc(crmMeetings.startAt)).limit(200);
}

export async function getProposal(recordId: string) {
  const [proposal] = await db.select().from(meetingProposals).where(and(proposalsFor(recordId), inArray(meetingProposals.status, active))).limit(1);
  return proposal ?? null;
}

function bookingLink(url: string, id: string) {
  const link = new URL(url);
  link.searchParams.set("utm_content", id);
  return link.href;
}

export async function proposeMeeting(input: { recordId: string; enrollmentId?: string; start: string; end: string; timezone: string; link?: boolean }) {
  const settings = await schedulingSettings();
  const { provider } = settings;
  if (!provider) throw new SchedulingError("Connect a scheduling provider first.");
  const start = Date.parse(input.start);
  const end = Date.parse(input.end);
  if (start <= Date.now() || end <= start || end - start > 7 * 86400000) {
    throw new SchedulingError("Choose a future availability window of at most seven days.", 400);
  }
  try { new Intl.DateTimeFormat("en", { timeZone: input.timezone }).format(); }
  catch { throw new SchedulingError("Choose a valid time zone.", 400); }
  const [contact] = await db.select({ email: people.email, personId: people.id }).from(crmRecords)
    .innerJoin(people, eq(crmRecords.personId, people.id))
    .where(and(inOrg(crmRecords), inOrg(people), eq(crmRecords.id, input.recordId)));
  if (!contact?.email || !z.email().safeParse(contact.email).success) throw new SchedulingError("This CRM record has no valid contact email.");
  if (await isPersonDoNotContact(db, contact.personId)) throw new SchedulingError("This contact is marked Do Not Contact.");
  const { email } = contact;
  let enrollmentId = input.enrollmentId;
  if (!enrollmentId) {
    const matches = await db.select({ id: outreachLeads.id }).from(outreachLeads).where(and(leadsInOrg(),
      eq(outreachLeads.personId, contact.personId),
      inArray(outreachLeads.sequenceStatus, ["initial_sent", "in_follow_up", "reply_received", "reply_processing"]),
    )).limit(2);
    if (matches.length === 1) enrollmentId = matches[0].id;
  }
  if (enrollmentId) {
    const [enrollment] = await db.select({ id: outreachLeads.id }).from(outreachLeads)
      .where(and(leadsInOrg(), eq(outreachLeads.id, enrollmentId), eq(outreachLeads.personId, contact.personId)));
    if (!enrollment) throw new SchedulingError("This enrollment does not belong to the CRM contact.");
  }
  const { config, credentials } = await enrollmentScheduling(enrollmentId, settings);
  let slots: Slot[] = [];
  let link = Boolean(input.link || config.bookingMode === "link");
  await db.update(meetingProposals).set({ status: "closed", updatedAt: new Date() }).where(and(
    proposalsFor(input.recordId), sql`(
      (status = 'proposed' and not exists (
        select 1 from jsonb_array_elements(slots) slot where (slot->>'start')::timestamptz > now()
      )) or (status = 'booked' and exists (
        select 1 from crm_meetings m where m.organization_id = ${currentOrganizationId()}
          and m.provider_booking_uid = ${meetingProposals.providerUid} and m.end_at <= now()
      ))
    )`,
  ));
  const existing = await getProposal(input.recordId);
  if (existing) {
    if (existing.status === "link" && config.bookingUrl && provider === "calendly") {
      return { proposal: existing, bookingUrl: bookingLink(config.bookingUrl, existing.id) };
    }
    throw new SchedulingError("This contact already has an open proposal or booking.");
  }
  const target = provider === "calendly" ? config.eventType : config.googleHost;
  if (!link) {
    if (provider === "calendly") {
      try {
        const times = await calendlySlots(credentials.token, target, input.start, input.end);
        slots = times.slice(0, 30).map((time) => ({ start: time, end: new Date(Date.parse(time) + (config.eventDuration ?? 30) * 60000).toISOString() }));
      } catch (error) {
        if (!config.bookingUrl) throw error;
        link = true;
      }
    } else {
      slots = await googleSlots(target, input.start, input.end, config.duration * 60000);
    }
  }
  if (!link && !slots.length) return { proposal: null, bookingUrl: null };
  if (link && (!canOfferBookingLink(provider, false) || !config.bookingUrl)) throw new SchedulingError("No Calendly booking link is configured.");
  const proposal = await db.transaction(async (tx) => {
    await tx.select({ id: crmRecords.id }).from(crmRecords).where(and(inOrg(crmRecords), eq(crmRecords.id, input.recordId))).for("update");
    const [booked] = await tx.select({ id: crmMeetings.id }).from(crmMeetings)
      .where(and(inOrg(crmMeetings), eq(crmMeetings.crmRecordId, input.recordId), eq(crmMeetings.status, "booked"), gt(crmMeetings.endAt, new Date()))).limit(1);
    if (booked) throw new SchedulingError("A meeting is already booked for this contact.");
    const [row] = await tx.insert(meetingProposals).values({
      organizationId: currentOrganizationId(), recordId: input.recordId, enrollmentId,
      provider, target, email: email.toLowerCase(), timezone: input.timezone, slots, status: link ? "link" : "proposed",
    }).onConflictDoNothing().returning();
    if (!row) throw new SchedulingError("This contact already has an open proposal or booking.");
    return row;
  });
  return { proposal, bookingUrl: link && config.bookingUrl ? bookingLink(config.bookingUrl, proposal.id) : null,
    confirmationUrl: !link && config.bookingMode === "automatic" ? prospectUrl(proposal.id, credentials.confirmationKey) : null };

}

export async function calendlyMeeting(token: string, eventUri: string, invitee: z.infer<typeof calendlyInvitee>): Promise<MeetingInfo> {
  const { resource } = await calendly(token, calendlyPath(eventUri, "scheduled_events"), z.object({ resource: calendlyEvent }));
  if (resource.status !== "active") throw new SchedulingError("Calendly reports this meeting is no longer active.");
  return { uid: invitee.uri, start: new Date(resource.start_time), end: new Date(resource.end_time),
    joinUrl: httpsLink(resource.location?.join_url), rescheduleUrl: httpsLink(invitee.reschedule_url) };
}

export async function settleMeeting(proposal: Proposal, meeting: MeetingInfo, previousUid?: string) {
  const savedMeeting = await db.transaction(async (tx) => {
    // Record first: all CRM meeting operations share this lock order.
    const [record] = await tx.select().from(crmRecords).where(and(inOrg(crmRecords), eq(crmRecords.id, proposal.recordId))).for("update");
    if (!record) return null;
    const [current] = await tx.select().from(meetingProposals).where(proposalById(proposal.id)).for("update");
    if (!current || current.status === "closed") return null;
    if (current.providerUid && current.providerUid !== meeting.uid && current.providerUid !== previousUid) return null;
    const outcome = await applySchedulingMeeting(tx, proposal.recordId, proposal.provider, {
      kind: "booked", uid: meeting.uid, rescheduleUid: previousUid, startTime: meeting.start, endTime: meeting.end,
    });
    const [saved] = await tx.update(crmMeetings).set({
      providerTarget: proposal.target, joinUrl: meeting.joinUrl, rescheduleUrl: meeting.rescheduleUrl, meetingTimezone: proposal.timezone,
    }).where(and(inOrg(crmMeetings), eq(crmMeetings.crmRecordId, proposal.recordId),
      eq(crmMeetings.provider, proposal.provider), eq(crmMeetings.providerBookingUid, meeting.uid))).returning();
    if (!saved) throw new SchedulingError("The provider booking could not be attached to this CRM record.");
    if (outcome.action !== "ignored") await appendCrmEvent(tx, {
      personId: record.personId, crmRecordId: record.id, pipelineId: record.pipelineId, actorType: "integration",
      actorRef: proposal.provider, eventType: `meeting.${outcome.action}`,
      toData: { proposalId: proposal.id, meetingId: saved.id, start: meeting.start.toISOString(), end: meeting.end.toISOString() },
      meta: { confirmedBy: current.confirmedBy },
    });
    await tx.update(meetingProposals).set({ status: "booked", providerUid: meeting.uid, lastError: null, updatedAt: new Date() }).where(proposalById(proposal.id));
    if (proposal.enrollmentId) await tx.update(outreachLeads).set({ sequenceStatus: "sequence_completed", nextSendAt: null, updatedAt: new Date() })
      .where(and(leadsInOrg(), eq(outreachLeads.id, proposal.enrollmentId),
        inArray(outreachLeads.sequenceStatus, ["pending", "initial_sent", "in_follow_up", "reply_received", "reply_processing"])));
    return saved;
  });
  return savedMeeting;
}

const googleEventId = (id: string) => id.replaceAll("-", "");

export async function confirmMeeting(id: string, start: string, actor: string, prospect = false) {
  const [proposal] = await db.select().from(meetingProposals).where(proposalById(id));
  if (!proposal) throw new SchedulingError("Proposal unavailable.", 404);
  const { provider, config, credentials } = await enrollmentScheduling(proposal.enrollmentId, await schedulingSettings());
  if (proposal.status === "booked") return { status: "booked" };
  const selected = proposal.slots.find((slot) => slot.start === start);
  if (!selected || Date.parse(start) <= Date.now() || proposal.status !== "proposed") throw new SchedulingError("Select an upcoming proposed slot.");
  if (provider !== proposal.provider || (prospect ? config.bookingMode !== "automatic" : config.bookingMode === "link")
    || proposal.target !== (provider === "calendly" ? config.eventType : config.googleHost)) {
    throw new SchedulingError("Scheduling settings changed. Close this proposal and request fresh availability.");
  }
  const [record] = await db.select({ name: people.fullName, email: people.email, personId: people.id }).from(crmRecords).innerJoin(people, eq(crmRecords.personId, people.id))
    .where(and(inOrg(crmRecords), inOrg(people), eq(crmRecords.id, proposal.recordId)));
  if (record?.email?.toLowerCase() !== proposal.email) throw new SchedulingError("The contact email changed. Generate a fresh proposal.");
  if (await isPersonDoNotContact(db, record.personId)) throw new SchedulingError("This contact is marked Do Not Contact.");
  const claim = await db.transaction(async (tx) => {
    if (provider === "google") {
      const key = `meeting-host:${currentOrganizationId()}:${proposal.target}`;
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
      const [overlap] = await tx.select({ id: meetingProposals.id }).from(meetingProposals).where(and(
        inOrg(meetingProposals), eq(meetingProposals.provider, "google"), eq(meetingProposals.target, proposal.target),
        inArray(meetingProposals.status, ["submitting", "uncertain"]),
        sql`(${meetingProposals.selected}->>'start')::timestamptz < ${selected.end}::timestamptz`,
        sql`(${meetingProposals.selected}->>'end')::timestamptz > ${selected.start}::timestamptz`,
      )).limit(1);
      if (overlap) throw new SchedulingError("That calendar slot has a booking in progress.");
    }
    const [claimed] = await tx.update(meetingProposals).set({ status: "submitting", selected, confirmedBy: actor, updatedAt: new Date() })
      .where(and(proposalById(id), eq(meetingProposals.status, "proposed"))).returning();
    return claimed;
  });
  if (!claim) throw new SchedulingError("This proposal is already being processed.");
  let submitted = false;
  let accepted = false;
  async function assertActiveProvider() {
    const current = await enrollmentScheduling(claim.enrollmentId, await schedulingSettings());
    if (current.provider !== claim.provider || (claim.provider === "calendly" ? current.config.eventType : current.config.googleHost) !== claim.target) {
      throw new SchedulingError("The active scheduling provider changed before booking.");
    }
    return current;
  }
  try {
    let meeting: MeetingInfo;
    if (provider === "calendly") {
      const slots = await calendlySlots(credentials.token, claim.target, selected.start, new Date(Date.parse(selected.end) + 1000).toISOString());
      if (!slots.includes(selected.start)) throw new SchedulingError("That slot is no longer available.");
      const latest = await assertActiveProvider();
      submitted = true;
      const { resource } = await calendly(latest.credentials.token, "invitees", z.object({ resource: calendlyInvitee }), {
        event_type: claim.target, start_time: selected.start,
        invitee: { email: claim.email, name: record.name || claim.email, timezone: claim.timezone },
        tracking: { utm_content: claim.id },
      });
      accepted = true;
      await db.update(meetingProposals).set({ providerUid: resource.uri }).where(and(proposalById(id), eq(meetingProposals.status, "submitting")));
      meeting = await calendlyMeeting(latest.credentials.token, resource.event, resource);
    } else {
      const slots = await googleSlots(claim.target, selected.start, selected.end, Date.parse(selected.end) - Date.parse(selected.start));
      if (!slots.length) throw new SchedulingError("That slot is no longer available.");
      const calendar = await googleCalendar(claim.target);
      await assertActiveProvider();
      submitted = true;
      const { data } = await calendar.events.insert({
        calendarId: "primary", sendUpdates: "all", conferenceDataVersion: 1,
        requestBody: { id: googleEventId(id), summary: "Meeting", attendees: [{ email: claim.email }],
          start: { dateTime: selected.start, timeZone: claim.timezone }, end: { dateTime: selected.end, timeZone: claim.timezone },
          ...(config.conferencing === "meet" ? { conferenceData: { createRequest: { requestId: id, conferenceSolutionKey: { type: "hangoutsMeet" } } } } : {}) },
      }, { timeout: 8000, retry: false });
      if (data.id !== googleEventId(id)) throw new SchedulingError("Google Calendar did not return the expected event ID.");
      meeting = { uid: data.id, start: new Date(selected.start), end: new Date(selected.end), joinUrl: httpsLink(data.hangoutLink), rescheduleUrl: httpsLink(data.htmlLink) };
    }
    const saved = await settleMeeting(claim, meeting);
    if (saved) await syncMeetingCrm(claim);
    return { status: "booked", meeting: saved };
  } catch (error) {
    const providerStatus = error instanceof SchedulingError ? error.status : (error as { response?: { status?: number } }).response?.status;
    const definiteRejection = providerStatus !== undefined && [400, 401, 403, 404, 422, 429].includes(providerStatus);
    const uncertain = accepted || (submitted && !definiteRejection);
    const hostedFallback = !prospect && !uncertain && provider === "calendly" && config.bookingUrl &&
      providerStatus !== undefined && [400, 401, 403, 404, 422, 429].includes(providerStatus);
    const [updated] = await db.update(meetingProposals).set({
      status: uncertain ? "uncertain" : hostedFallback ? "link" : "proposed",
      lastError: uncertain ? "Provider result requires reconciliation." : "The provider did not book this slot.", updatedAt: new Date(),
    }).where(and(proposalById(id), eq(meetingProposals.status, "submitting"))).returning({ status: meetingProposals.status });
    if (uncertain) throw new SchedulingError("Booking may have reached the provider. Reconcile before attempting any other booking.");
    if (updated?.status === "link" && config.bookingUrl) return { status: "link", bookingUrl: bookingLink(config.bookingUrl, id) };
    throw error;
  }
}

export async function reconcileMeeting(id: string) {
  const [proposal] = await db.select().from(meetingProposals).where(proposalById(id));
  if (!proposal || !["submitting", "uncertain", "booked"].includes(proposal.status)) throw new SchedulingError("No booking is available to reconcile.");
  const { credentials } = await schedulingSettings();
  if (proposal.provider === "calendly") {
    if (!proposal.providerUid) throw new SchedulingError("Waiting for the signed Calendly booking webhook. Inspect Calendly before taking further action.");
    const { resource } = await calendly(credentials.token, calendlyPath(proposal.providerUid, "scheduled_events"), z.object({ resource: calendlyInvitee }));
    if (resource.status === "canceled") return applyCancellation(proposal, resource.uri);
    const saved = await settleMeeting(proposal, await calendlyMeeting(credentials.token, resource.event, resource));
    if (saved) await syncMeetingCrm(proposal);
    return saved;
  }
  const calendar = await googleCalendar(proposal.target);
  const { data } = await calendar.events.get({ calendarId: "primary", eventId: googleEventId(id) }, { timeout: 8000 });
  if (data.status === "cancelled") return applyCancellation(proposal, googleEventId(id));
  if (!data.id || !data.start?.dateTime || !data.end?.dateTime) throw new SchedulingError("Google Calendar has no complete booking to reconcile.");
  const saved = await settleMeeting(proposal, { uid: data.id, start: new Date(data.start.dateTime), end: new Date(data.end.dateTime),
    joinUrl: httpsLink(data.hangoutLink), rescheduleUrl: httpsLink(data.htmlLink) });
  if (saved) await syncMeetingCrm(proposal);
  return saved;
}

async function applyCancellation(proposal: Proposal, uid: string) {
  const cancelled = await db.transaction(async (tx) => {
    await tx.select({ id: crmRecords.id }).from(crmRecords).where(and(inOrg(crmRecords), eq(crmRecords.id, proposal.recordId))).for("update");
    const [current] = await tx.select().from(meetingProposals).where(proposalById(proposal.id)).for("update");
    if (!current || current.providerUid !== uid || current.status === "closed") return;
    await applySchedulingMeeting(tx, proposal.recordId, proposal.provider, { kind: "cancelled", uid, startTime: null, endTime: null });
    await tx.update(meetingProposals).set({ status: "closed", updatedAt: new Date() }).where(proposalById(proposal.id));
    return true;
  });
  if (cancelled) await syncMeetingCrm(proposal);
}

export async function cancelMeeting(id: string) {
  const [proposal] = await db.select().from(meetingProposals).where(proposalById(id));
  if (!proposal) throw new SchedulingError("Proposal unavailable.", 404);
  if (proposal.status === "proposed") {
    const [closed] = await db.update(meetingProposals).set({ status: "closed", updatedAt: new Date() })
      .where(and(proposalById(id), eq(meetingProposals.status, "proposed"))).returning();
    if (!closed) throw new SchedulingError("Proposal has already changed.");
    return;
  }
  if (proposal.status !== "booked" || !proposal.providerUid) throw new SchedulingError("Resolve the pending booking before cancelling.");
  if (proposal.provider === "calendly") {
    // Event cancellation can cancel every invitee in a group meeting. Use the
    // invitee-specific provider link instead.
    const { credentials } = await schedulingSettings();
    const { resource } = await calendly(credentials.token, calendlyPath(proposal.providerUid, "scheduled_events"), z.object({ resource: calendlyInvitee }));
    if (resource.status === "canceled") return applyCancellation(proposal, resource.uri);
    const cancelUrl = httpsLink(resource.cancel_url);
    if (!cancelUrl) throw new SchedulingError("Calendly did not return an invitee cancellation link.");
    return { cancelUrl };
  }
  const calendar = await googleCalendar(proposal.target);
  try {
    await calendar.events.delete({ calendarId: "primary", eventId: proposal.providerUid, sendUpdates: "all" }, { timeout: 8000 });
  } catch (error) {
    const status = (error as { response?: { status?: number } }).response?.status;
    if (status !== 404 && status !== 410) throw error;
  }
  await applyCancellation(proposal, proposal.providerUid);
}

export async function applyCalendlyInvitee(event: "invitee.created" | "invitee.canceled", invitee: z.infer<typeof calendlyInvitee>, rescheduled: boolean) {
  const uid = invitee.tracking?.utm_content;
  const previousUid = invitee.old_invitee;
  const [proposal] = await db.select().from(meetingProposals).where(and(inOrg(meetingProposals),
    eq(meetingProposals.provider, "calendly"), sql`(
      ${meetingProposals.providerUid} = ${invitee.uri}
      or ${meetingProposals.providerUid} = ${previousUid ?? ""}
      or ${meetingProposals.id}::text = ${uid ?? ""}
    )`)).limit(1);
  if (!proposal || invitee.email.toLowerCase() !== proposal.email) return;
  if (event === "invitee.canceled") {
    // A reschedule consists of two deliveries, which can arrive in either order.
    if (!rescheduled) await applyCancellation(proposal, invitee.uri);
    return;
  }
  const { credentials } = await schedulingSettings();
  const { resource: authoritative } = await calendly(credentials.token, calendlyPath(invitee.uri, "scheduled_events"), z.object({ resource: calendlyInvitee }));
  if (authoritative.status !== "active") return;
  const { resource: eventDetails } = await calendly(credentials.token, calendlyPath(authoritative.event, "scheduled_events"), z.object({ resource: calendlyEvent }));
  if (eventDetails.event_type !== proposal.target || eventDetails.status !== "active") return;
  const saved = await settleMeeting(proposal, { uid: authoritative.uri, start: new Date(eventDetails.start_time), end: new Date(eventDetails.end_time),
    joinUrl: httpsLink(eventDetails.location?.join_url), rescheduleUrl: httpsLink(authoritative.reschedule_url) }, previousUid ?? undefined);
  if (saved) await syncMeetingCrm(proposal);
}

function prospectUrl(id: string, secret: string) {
  const origin = publicAppUrl();
  if (!origin?.startsWith("https://") || !secret) return null;
  const url = new URL("/api/webhooks/meeting-confirmation", origin);
  const org = currentOrganizationId();
  url.search = new URLSearchParams({ org, id, token: confirmationToken(secret, org, id) }).toString();
  return url.href;
}

export async function prospectConfirmationUrl(proposal: Proposal) {
  const { config, provider, credentials } = await enrollmentScheduling(proposal.enrollmentId, await schedulingSettings());
  return config.bookingMode === "automatic" && provider === proposal.provider && proposal.status === "proposed"
    ? prospectUrl(proposal.id, credentials.confirmationKey) : null;
}

export async function readProspectProposal(id: string, token: string) {
  const settings = await schedulingSettings();
  if (!validConfirmationToken(settings.credentials.confirmationKey, currentOrganizationId(), id, token)) return null;
  const [proposal] = await db.select().from(meetingProposals).where(proposalById(id));
  const { config } = await enrollmentScheduling(proposal?.enrollmentId, settings);
  return config.bookingMode === "automatic" && proposal?.provider === settings.provider && proposal.status === "proposed" ? proposal : null;
}

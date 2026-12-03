import "server-only";

import { and, eq, inArray } from "drizzle-orm";
import { inOrg } from "@/lib/tenancy/scope";
import type { CrmTransaction } from "@/lib/crm/repository";
import { enrollmentScheduling } from "./campaign";
import { confirmationToken } from "./confirmation";
import { publicAppUrl } from "@/lib/http/publicAppUrl";
import { currentOrganizationId } from "@/lib/tenancy/scope";
import { meetingProposals } from "./schema";
import { schedulingSettings } from "./settings";

export async function schedulingReplyContext(tx: CrmTransaction, recordId: string) {
  const settings = await schedulingSettings();
  const { provider } = settings;
  if (!provider) return null;
  const [proposal] = await tx.select().from(meetingProposals).where(and(
    inOrg(meetingProposals), eq(meetingProposals.recordId, recordId),
    inArray(meetingProposals.status, ["link", "proposed", "submitting", "uncertain", "booked"]),
  )).limit(1);
  const { config, credentials } = await enrollmentScheduling(proposal?.enrollmentId, settings);
  let link = provider === "calendly" && config.bookingUrl && proposal?.status === "link"
    && proposal.target === config.eventType ? new URL(config.bookingUrl) : null;
  if (link && proposal) link.searchParams.set("utm_content", proposal.id);
  const origin = publicAppUrl();
  if (config.bookingMode === "automatic" && proposal?.status === "proposed" && proposal.provider === provider
    && credentials.confirmationKey && origin?.startsWith("https://")) {
    link = new URL("/api/webhooks/meeting-confirmation", origin);
    const org = currentOrganizationId();
    link.search = new URLSearchParams({ org, id: proposal.id, token: confirmationToken(credentials.confirmationKey, org, proposal.id) }).toString();
  }
  const slots = proposal?.status === "proposed" && proposal.provider === provider
    ? proposal.slots.filter((slot) => Date.parse(slot.start) > Date.now()).slice(0, 3) : [];
  const times = slots.map((slot) => new Intl.DateTimeFormat("en", { dateStyle: "full", timeStyle: "short",
    timeZone: proposal?.timezone }).format(new Date(slot.start)));
  return {
    link: link?.href ?? null,
    instructions: [
      "Meeting scheduling is handled by AgentSDR. Never invent availability or meeting links. A proposed time is not a booking.",
      ...(times.length ? [`Offer only these verified proposal times: ${times.join(" / ")} (${proposal?.timezone}). Ask which slot they accept.`] : []),
      ...(link ? ["A secure booking link is ready. Use {{booking_link}} if requesting that the prospect pick a time."] : []),
      ...(proposal && ["submitting", "uncertain"].includes(proposal.status) ? ["A booking is pending provider confirmation. Do not offer another slot or a booking link."] : []),
    ].join("\n"),
  };
}

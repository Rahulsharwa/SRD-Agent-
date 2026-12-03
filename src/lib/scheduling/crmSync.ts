import "server-only";

import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { crmMeetings } from "@/lib/crm/schema";
import { baserowConnection, withCrmWrite, baserowValue } from "@/lib/imported-leads/baserow";
import { inOrg } from "@/lib/tenancy/scope";
import { meetingProposals } from "./schema";
import { schedulingSettings } from "./settings";

export async function syncMeetingCrm(proposal: typeof meetingProposals.$inferSelect) {
  const scope = and(inOrg(meetingProposals), eq(meetingProposals.id, proposal.id));
  const { config } = await schedulingSettings();
  if (config.crm !== "baserow") return;
  try {
    const connection = await baserowConnection();
    const fields = await connection.fields();
    const field = fields.find((item) => item.name === "Meeting history" && item.type === "long_text");
    const emailField = fields.find((item) => item.name === "Email");
    if (!field || !emailField) throw new Error("Missing meeting history field");
    await withCrmWrite(connection, async () => {
      const matching = await connection.rows(connection.target, { [`filter__field_${emailField.id}__equal`]: proposal.email, size: 2 });
      if (matching.count !== 1 || matching.results.length !== 1) throw new Error("Missing unique lead");
      const row = matching.results[0];
      if (baserowValue(row.Email).trim().toLowerCase() !== proposal.email) throw new Error("Email mismatch");
      const meetings = await db.select({ id: crmMeetings.id, provider: crmMeetings.provider, start: crmMeetings.startAt,
        end: crmMeetings.endAt, status: crmMeetings.status, joinUrl: crmMeetings.joinUrl, timezone: crmMeetings.meetingTimezone })
        .from(crmMeetings).where(and(inOrg(crmMeetings), eq(crmMeetings.crmRecordId, proposal.recordId)));
      await connection.updateMeetingHistory(row.id, JSON.stringify(meetings));
    });
    await db.update(meetingProposals).set({ crmSync: "synced" }).where(scope);
  } catch {
    await db.update(meetingProposals).set({ crmSync: "Baserow sync pending. Check the CRM table, unique email match, and Meeting history field." }).where(scope);
  }
}

import { sql, type SQLWrapper } from "drizzle-orm";
import { currentOrganizationId } from "@/lib/tenancy/scope";

export function enrollmentHasPendingMeeting(enrollmentId: SQLWrapper) {
  return sql<boolean>`exists (
    select 1 from meeting_proposals p
    where p.organization_id = ${currentOrganizationId()} and p.enrollment_id = ${enrollmentId}
      and p.status in ('proposed', 'link', 'submitting', 'uncertain', 'booked')
  )`;
}

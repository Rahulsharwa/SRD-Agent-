import Link from "next/link";
import { z } from "zod";
import { RiCalendarLine } from "@remixicon/react";
import { EmptyState } from "@/components/page/EmptyState";
import { MeetingActions } from "@/components/scheduling/MeetingActions";
import { PageContainer, PageHeader } from "@/components/page/PageHeader";
import { buttonClass } from "@/components/v2/controls";
import { can, requirePageOrgContext } from "@/lib/auth/context";
import { listMeetings } from "@/lib/scheduling/gateway";
import { loadDraftNow } from "@/lib/crm/draftSender";
import { runInOrganization } from "@/lib/tenancy/scope";

export const metadata = { title: "Meetings" };

export default async function Page({ searchParams }: { searchParams: Promise<{ record?: string; enrollment?: string }> }) {
  const org = await requirePageOrgContext();
  const params = await searchParams;
  const record = z.uuid().safeParse(params.record);
  const enrollment = z.uuid().safeParse(params.enrollment);
  const { meetings, now } = await runInOrganization(org.organizationId, async () => ({
    meetings: await listMeetings(),
    now: await loadDraftNow(),
  }));
  const shown = record.success ? meetings.filter((meeting) => meeting.recordId === record.data) : meetings;
  const { timeZone } = now;
  const meetingTime = new Intl.DateTimeFormat("en", { timeZone, dateStyle: "medium", timeStyle: "short" });
  const dayLabel = new Intl.DateTimeFormat("en", { timeZone, weekday: "short", month: "short", day: "numeric" });
  const dayKey = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  const days = Array.from({ length: 7 }, (_, offset) => {
    const day = new Date(Date.parse(now.iso) + offset * 86400000);
    return { key: dayKey.format(day), label: dayLabel.format(day) };
  });
  return <PageContainer><PageHeader title="Meetings" description="Calendar agenda and booking history" />
    <div className="mt-6">
    <div className="space-y-4">
      {record.success && can(org, { integrations: ["manage"] }) &&
        <MeetingActions key={record.data} recordId={record.data} enrollmentId={enrollment.data} />}
      {!record.success && <section className="space-y-2">
        <h2 className="text-label-md">Next seven days · {timeZone}</h2>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-7">
          {days.map((day) => <div key={day.key} className="min-h-20 rounded-lg border border-stroke-soft-200 p-2">
            <h3 className="text-label-sm">{day.label}</h3>
            {shown.filter((meeting) => meeting.status === "booked" && dayKey.format(meeting.startAt) === day.key)
              .map((meeting) => <a key={meeting.id} className="block text-paragraph-sm" href={`#meeting-${meeting.id}`}>{meeting.name || "Meeting"}</a>)}
          </div>)}
        </div>
        <h2 className="text-label-md">Meeting history</h2>
      </section>}
      {!shown.length && <EmptyState icon={RiCalendarLine} title={record.success ? "No meetings with this contact" : "No meetings yet"} description="Booked meetings appear here with their join and reschedule links." />}
      {shown.map((meeting) => <article id={`meeting-${meeting.id}`} key={meeting.id} className="space-y-2 rounded-xl border border-stroke-soft-200 p-4">
        <Link href={`/crm/records/${meeting.recordId}`} className="text-label-md">{meeting.name || "CRM contact"}</Link>
        <p><time dateTime={meeting.startAt.toISOString()}>{meetingTime.format(meeting.startAt)}</time> · {meeting.provider} · {meeting.status}</p>
        {meeting.status === "booked" && <div className="flex flex-wrap gap-2">
          {meeting.joinUrl && <a className={buttonClass} href={meeting.joinUrl} target="_blank" rel="noreferrer">Join meeting</a>}
          {meeting.rescheduleUrl && <a className={buttonClass} href={meeting.rescheduleUrl} target="_blank" rel="noreferrer">{meeting.provider === "google" ? "Open in Google Calendar" : "Reschedule in Calendly"}</a>}
          {!record.success && <Link className={buttonClass} href={`/meetings?record=${meeting.recordId}`}>Manage meeting</Link>}
        </div>}
      </article>)}
    </div>
  </div></PageContainer>;
}

import Link from "next/link";
import { z } from "zod";
import { RiCalendarLine } from "@remixicon/react";
import * as Badge from "@/components/alignui/badge";
import { Frame, FrameHeader, FramePanel } from "@/components/analytics/kit/Frame";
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
  const week = days.map((day) => ({
    ...day,
    meetings: shown.filter((meeting) => meeting.status === "booked" && dayKey.format(meeting.startAt) === day.key),
  }));
  const bookedThisWeek = week.some((day) => day.meetings.length > 0);
  const timeOnly = new Intl.DateTimeFormat("en", { timeZone, timeStyle: "short" });
  return <PageContainer>
    <PageHeader
      title="Meetings"
      description={record.success ? "Meetings with this contact, and booking a new one." : "What is booked this week, and every meeting so far."}
      back={record.success ? { href: "/meetings", label: "All meetings" } : undefined}
    />
    <div className="mt-6 space-y-5">
      {record.success && can(org, { integrations: ["manage"] }) &&
        <MeetingActions key={record.data} recordId={record.data} enrollmentId={enrollment.data} />}

      {!record.success && <Frame>
        <FrameHeader title="Next seven days" description={`Times in ${timeZone}`} />
        <FramePanel className={bookedThisWeek ? "p-2 sm:p-2" : undefined}>
          {bookedThisWeek ? (
            <ol className="grid grid-cols-1 gap-2 sm:grid-cols-4 xl:grid-cols-7">
              {week.map((day) => <li key={day.key} className="min-h-20 rounded-lg p-2">
                <h3 className={day.meetings.length ? "text-label-sm text-text-strong-950" : "text-label-sm text-text-soft-400"}>{day.label}</h3>
                <ul className="mt-1.5 space-y-1">
                  {day.meetings.map((meeting) => <li key={meeting.id}>
                    <a className="block rounded-md bg-primary-lighter px-2 py-1 text-paragraph-xs text-primary-darker hover:bg-primary-light" href={`#meeting-${meeting.id}`}>
                      <span className="tabular-nums">{timeOnly.format(meeting.startAt)}</span> {meeting.name || "Meeting"}
                    </a>
                  </li>)}
                </ul>
              </li>)}
            </ol>
          ) : (
            <p className="text-paragraph-sm text-text-sub-600">Nothing booked in the next seven days.</p>
          )}
        </FramePanel>
      </Frame>}

      <Frame>
        <FrameHeader title={record.success ? "Meetings with this contact" : "Meeting history"} description={shown.length ? `${shown.length} ${shown.length === 1 ? "meeting" : "meetings"}, newest first` : undefined} />
        <FramePanel className="p-0 sm:p-0">
          {!shown.length ? (
            <EmptyState icon={RiCalendarLine} title={record.success ? "No meetings with this contact" : "No meetings yet"} description="Booked meetings appear here with their join and reschedule links." />
          ) : (
            <ul className="divide-y divide-stroke-soft-200">
              {shown.map((meeting) => <li id={`meeting-${meeting.id}`} key={meeting.id} className="flex flex-col gap-3 p-4 target:bg-primary-lighter sm:flex-row sm:items-center sm:justify-between sm:px-5">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <Link href={`/crm/records/${meeting.recordId}`} className="truncate text-label-md text-text-strong-950 underline-offset-2 hover:underline">{meeting.name || "CRM contact"}</Link>
                    <Badge.Root variant="lighter" size="medium" color={STATUS_COLOR[meeting.status] ?? "gray"}><Badge.Dot />{STATUS_LABEL[meeting.status] ?? meeting.status}</Badge.Root>
                  </div>
                  <p className="mt-0.5 text-paragraph-sm text-text-sub-600">
                    <time dateTime={meeting.startAt.toISOString()}>{meetingTime.format(meeting.startAt)}</time>, via {PROVIDER_LABEL[meeting.provider] ?? meeting.provider}
                  </p>
                </div>
                {meeting.status === "booked" && <div className="flex shrink-0 flex-wrap gap-2">
                  {meeting.joinUrl && <a className={buttonClass} href={meeting.joinUrl} target="_blank" rel="noreferrer">Join meeting</a>}
                  {meeting.rescheduleUrl && <a className={buttonClass} href={meeting.rescheduleUrl} target="_blank" rel="noreferrer">{meeting.provider === "google" ? "Open in Google Calendar" : "Reschedule in Calendly"}</a>}
                  {!record.success && <Link className={buttonClass} href={`/meetings?record=${meeting.recordId}`}>Manage</Link>}
                </div>}
              </li>)}
            </ul>
          )}
        </FramePanel>
      </Frame>
    </div>
  </PageContainer>;
}

const STATUS_LABEL: Record<string, string> = { booked: "Booked", cancelled: "Cancelled", canceled: "Cancelled", rescheduled: "Rescheduled", completed: "Done", no_show: "No-show" };
const STATUS_COLOR: Record<string, "blue" | "gray" | "green" | "orange" | "red"> = { booked: "blue", cancelled: "gray", canceled: "gray", rescheduled: "orange", completed: "green", no_show: "red" };
const PROVIDER_LABEL: Record<string, string> = { google: "Google Calendar", calendly: "Calendly", calcom: "Cal.com" };

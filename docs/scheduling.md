# Meeting scheduling

The workspace gateway resolves new meetings to Calendly while its connection is enabled. A Calendly provider error leaves that choice intact. An authorized Google Calendar host handles new meetings when Calendly is disconnected. Saved meetings keep their provider and target. Cal.com bookings continue through the existing integration.

## Local database

Apply `scripts/add-meeting-scheduling.ts` with `DATABASE_URL` and the deployment's usual database SSL setting. Fresh databases get the schema from `db/schema.sql`.

## Configuration

1. Open **Settings → Connections overview → Calendly or Google Calendar**. Save a workspace profile, then configure email delivery separately through the existing Emailit or Gmail connection pages.
2. For Calendly, connect a personal access token with read access to the user, event types, and scheduled events, plus `scheduled_events:write` for direct booking. Select an active event type. Configure Zoom, Meet, or Teams on that Calendly event type. Some event types require additional location or invitee question inputs. Use the hosted booking mode for those event types.
3. Set `BETTER_AUTH_URL` to the app's public HTTPS origin, then register the signed webhook. Calendly must be able to reach that URL for hosted bookings, cancellations, and reschedules. The prospect confirmation links also require a public HTTPS origin.
4. To authorize direct Google Calendar scheduling, enable the Calendar API, delegate `https://www.googleapis.com/auth/calendar.events` and `https://www.googleapis.com/auth/calendar.freebusy` to the existing Google service account, and configure the calendar host. Users need a Calendar account with the ability to invite guests. Gmail uses its own scopes.
5. For Hybrid, connect a Gmail mailbox and choose it as the workspace reply address. Emailit campaign sends use this address as Reply-To. The Gmail Inbox sync handles replies from recognized contacts. Choose the Emailit sender in the campaign when several senders are available.
6. For Baserow sync, add a long-text field named **Meeting history** to the configured Imported Leads CRM table. The integration updates only a unique exact email match. If sync fails, use **Refresh booking from provider** to retry.

## Booking workflow

A classified meeting request can produce a proposal. Operators can also open **Schedule meeting** from the Inbox for a CRM contact. The provider supplies availability. Manual mode requires the operator to attest to prospect confirmation. Automatic mode permits the prospect to submit an explicit choice through a signed, expiring link. Hosted Calendly mode uses a correlated booking link and processes the result from a signed webhook.

A booking claim is durable before the provider call. An ambiguous submission can be reconciled by provider ID or signed webhook. Review such a booking in the provider before taking further action. An active proposal prevents further campaign sends for its matched enrollment, and a saved booking completes that enrollment. The Meetings agenda shows the provider-reported join link when it is available. Calendly rescheduling and invitee cancellation use Calendly's own links. Google Calendar changes can be made through the provider event and imported with **Refresh booking from provider**.

## Provider references

- [Calendly availability guide](https://developer.calendly.com/docs/api-guides/view-event-type-and-user-calendar-availability-data)
- [Calendly Scheduling API](https://developer.calendly.com/api-docs/calendly-api/scheduled-events/create-event-invitee)
- [Calendly Free plan support](https://developer.calendly.com/release-notes/2026/11/3)
- [Calendly webhook signatures](https://developer.calendly.com/docs/webhooks/overview)
- [Google Calendar event creation](https://developers.google.com/workspace/calendar/api/v3/reference/events/insert)

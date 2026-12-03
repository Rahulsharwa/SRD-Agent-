import { z } from "zod";
import { runInOrganization } from "@/lib/tenancy/scope";
import { confirmMeeting, readProspectProposal } from "@/lib/scheduling/gateway";

const requestFields = z.object({ org: z.uuid(), id: z.uuid(), token: z.string().max(80) });
const page = (body: string, status = 200) => new Response(
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Confirm your meeting</title></head><body><main>${body}</main></body></html>`,
  { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" } },
);
const unavailable = () => page("<h1>This proposal is unavailable</h1><p>Contact the organizer for another time or check your calendar invitation.</p>", 404);

async function handle(request: Request, submit: boolean) {
  const input = requestFields.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!input.success) return unavailable();
  const { org, id, token } = input.data;
  return runInOrganization(org, async () => {
    const proposal = await readProspectProposal(id, token);
    if (!proposal) return unavailable();
    const slots = proposal.slots.filter((slot) => Date.parse(slot.start) > Date.now());
    if (!slots.length) return unavailable();
    if (submit) {
      const length = Number(request.headers.get("content-length"));
      if (!Number.isFinite(length) || length < 1 || length > 500) return unavailable();
      const requested = (await request.formData()).get("slot");
      if (typeof requested !== "string" || !slots.some((slot) => slot.start === requested)) return unavailable();
      try {
        await confirmMeeting(id, requested, "prospect-confirmation-link", true);
        return page("<h1>Meeting confirmed</h1><p>Look for the calendar invitation in your email.</p>");
      } catch {
        return page("<h1>Booking status unavailable</h1><p>Check your calendar invitation or contact the organizer before trying another time.</p>", 409);
      }
    }
    const format = new Intl.DateTimeFormat("en", { dateStyle: "full", timeStyle: "long", timeZone: proposal.timezone });
    // All option values and labels are generated from validated dates.
    return page(`<h1>Confirm your meeting</h1><form method="post"><label>Available time <select name="slot" required><option value="">Choose a time</option>${slots.map(({ start }) =>
      `<option value="${new Date(start).toISOString()}">${format.format(new Date(start))}</option>`).join("")}</select></label><button>Confirm and book</button></form>`);
  });
}

export const GET = (request: Request) => handle(request, false);
export const POST = (request: Request) => handle(request, true);

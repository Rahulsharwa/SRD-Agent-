/**
 * Netlify Scheduled Function: once a minute, ask the app to run one pass of
 * its background work (sending ticks, scheduled jobs, CRM and grid workers):
 * POST /api/runtime/background-pass, src/lib/runtime/backgroundPass.ts.
 *
 * Netlify runs no long-lived process, so the loops a server starts in
 * src/instrumentation.ts are off there (src/lib/runtime/backgroundWork.ts);
 * this replaces them. Scheduled functions run only on the published
 * production deploy. On Docker or a VPS this file is unused.
 *
 * It needs CRON_SECRET in the site's environment (the same value the app
 * reads). It imports nothing from the app.
 */

// A scheduled function may run about 30 s. The pass stops starting new steps
// after 20 s, so this waits up to 28 s for its answer.
const WAIT_MS = 28_000;

export default async function backgroundTick(): Promise<Response> {
  const base = process.env.URL;
  const secret = process.env.CRON_SECRET;
  if (!base || !secret) {
    console.error("[background-tick] URL or CRON_SECRET is not set; nothing ran");
    return new Response("not configured", { status: 500 });
  }
  try {
    const response = await fetch(`${base}/api/runtime/background-pass`, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}` },
      signal: AbortSignal.timeout(WAIT_MS),
    });
    const body = await response.text();
    if (!response.ok) console.error(`[background-tick] pass answered ${response.status}: ${body.slice(0, 500)}`);
    else console.log(`[background-tick] ${body.slice(0, 1000)}`);
    return new Response(null, { status: 204 });
  } catch (error) {
    console.error("[background-tick] pass did not answer:", error instanceof Error ? error.message : error);
    return new Response(null, { status: 204 });
  }
}

export const config = { schedule: "* * * * *" };

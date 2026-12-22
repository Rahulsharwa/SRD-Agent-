/**
 * Whether this process may run AgentSDR's in-process background work: the
 * outreach send tick, the WhatsApp campaign sender, the AI calling engine,
 * the scheduled jobs (src/lib/scheduler/), the grid worker and the CRM worker.
 *
 * Those loops assume one long-lived server (the Docker image). On a serverless
 * platform every function instance would start its own copy, and
 * the senders have no distributed lock — duplicate sends. So they never start
 * there:
 *
 * - detected: Netlify functions (`NETLIFY`, `NETLIFY_FUNCTIONS_TOKEN`,
 *   `SITE_ID` with `DEPLOY_ID`) and any AWS Lambda (`AWS_LAMBDA_FUNCTION_NAME`,
 *   which Netlify functions also set), and Vercel (`VERCEL`, set in its
 *   builds and functions);
 * - explicit: `BACKGROUND_WORKERS=false` on any deployment that leaves the
 *   work to another instance (docs/deploy-netlify.md: Netlify serves the
 *   web app, a worker container runs the loops).
 *
 * `BACKGROUND_WORKERS=true` cannot override the serverless detection: there
 * is no safe way to run these loops inside functions.
 *
 * Pure, so instrumentation, the scheduler and tests share one rule.
 */

type Environment = Record<string, string | undefined>;

const OFF = new Set(["0", "false", "no", "off"]);

export function isServerlessRuntime(env: Environment = process.env): boolean {
  return Boolean(
    env.AWS_LAMBDA_FUNCTION_NAME
      || env.NETLIFY_FUNCTIONS_TOKEN
      || (env.NETLIFY && env.NETLIFY !== "false")
      || (env.SITE_ID && env.DEPLOY_ID)
      || (env.VERCEL && env.VERCEL !== "0"),
  );
}

export function backgroundWorkersEnabled(env: Environment = process.env): boolean {
  if (isServerlessRuntime(env)) return false;
  return !OFF.has(env.BACKGROUND_WORKERS?.trim().toLowerCase() ?? "");
}

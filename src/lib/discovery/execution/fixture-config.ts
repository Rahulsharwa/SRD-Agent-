import { isDemoMode } from "@/lib/demo/mode";

type Environment = Record<string, string | undefined>;
const loopback = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function discoveryFixtureScheduleEnabled(env: Environment = process.env) {
  if (env.DISCOVERY_FIXTURES !== "true" || isDemoMode(env)) return false;
  try {
    const database = new URL(env.DATABASE_URL ?? "");
    const application = new URL(env.BETTER_AUTH_URL ?? env.NEXT_PUBLIC_APP_URL ?? "");
    return loopback.has(database.hostname) && loopback.has(application.hostname)
      && /^\/agentsdr_discovery_qa_[a-z0-9_]+$/.test(database.pathname);
  } catch { return false; }
}

/** The interactive fixture controls may also be used in an ordinary loopback development workspace. */
export function discoveryFixturesEnabled(env: Environment = process.env) {
  if (discoveryFixtureScheduleEnabled(env)) return true;
  if (env.NODE_ENV !== "development" || env.DISCOVERY_FIXTURES !== "true" || isDemoMode(env)) return false;
  try {
    return loopback.has(new URL(env.DATABASE_URL ?? "").hostname);
  } catch { return false; }
}

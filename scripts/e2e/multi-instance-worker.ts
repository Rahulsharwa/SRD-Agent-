/**
 * One "app instance" for scripts/e2e/multi-instance-send.ts: a separate
 * process with its own module state, running the real outreach send tick
 * against the shared disposable database. The provider is an injected fake
 * Gmail sender that records every call it receives in MULTI_LEDGER (one line
 * per provider call), so the parent can prove no email went out twice.
 *
 *   MULTI_MODE=tick  one tick, then exit
 *   MULTI_MODE=loop  ticks until SIGTERM, then drains like the app does
 *                    (src/lib/runtime/shutdown.ts) and exits 143
 *
 * Not run on its own. Nothing leaves the machine: any fetch throws.
 */
import { appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.error("Refusing to run: DATABASE_URL must point at a local, disposable database.");
  process.exit(1);
}
process.env.PAUSE_EMAIL_OUTBOUND = "false";
process.env.NEXT_MANUAL_SIG_HANDLE = "true";
globalThis.fetch = (async (input: unknown) => {
  throw new Error(`Live network call attempted in a test: ${String(input).split("?")[0]}`);
}) as unknown as typeof fetch;

const ledger = process.env.MULTI_LEDGER!;
const sendDelayMs = Number(process.env.MULTI_SEND_DELAY_MS ?? 40);

async function main() {
  const { runSchedulerTick } = await import("@/lib/outreach/scheduler");
  const { installShutdownHandler, unlessShuttingDown } = await import("@/lib/runtime/shutdown");
  const { isShuttingDown } = await import("@/lib/runtime/lifecycle");
  type SendEmail = typeof import("@/lib/outreach/gmail").sendEmail;

  const send = (async (input: Parameters<SendEmail>[0]) => {
    // Jitter widens the window in which two instances could race for the same email.
    await new Promise((resolve) => setTimeout(resolve, sendDelayMs / 2 + Math.random() * sendDelayMs));
    appendFileSync(ledger, `${input.sendId}\t${[input.to].flat().join(",")}\t${process.pid}\n`);
    return { id: `gmail-${randomUUID()}`, messageId: `<${randomUUID()}@e2e.test>`, threadId: `thread-${randomUUID()}` };
  }) as unknown as SendEmail;
  const tick = () => runSchedulerTick({ send, now: new Date() });

  if (process.env.MULTI_MODE === "loop") {
    installShutdownHandler();
    console.log("ready");
    while (!isShuttingDown()) {
      await unlessShuttingDown(tick);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    // The shutdown handler exits once tracked work has drained.
    await new Promise(() => {});
  }
  await tick();
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

import { BUDGET_PAUSE_RETRY_MS, isBudgetPause } from "@/lib/api-usage/budgets";
import { runInOrganization } from "@/lib/tenancy/scope";
import type { CrmJobKind } from "./schema";
import {
  CrmJobClaimLostError,
  claimCrmJobs,
  completeCrmJob,
  deferCrmJob,
  failCrmJob,
  recoverStaleCrmJobs,
  type CrmJob,
} from "./queue";
import { beat } from "@/lib/monitoring/heartbeat";
import { unlessShuttingDown } from "@/lib/runtime/shutdown";

export function crmWorkerPositiveInteger(
  value: string | undefined,
  fallback: number,
  minimum: number,
): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= minimum ? Math.floor(parsed) : fallback;
}

const POLL_INTERVAL_MS = crmWorkerPositiveInteger(process.env.CRM_WORKER_POLL_MS, 1_000, 100);
const CONCURRENCY = crmWorkerPositiveInteger(process.env.CRM_WORKER_CONCURRENCY, 4, 1);
const STALE_LOCK_MS = crmWorkerPositiveInteger(
  process.env.CRM_WORKER_STALE_LOCK_MS,
  5 * 60 * 1_000,
  1_000,
);
const STALE_SWEEP_EVERY = 60;
const WORKER_STATE_KEY = Symbol.for("agentsdr.crm-worker-state");
const HANDLER_STATE_KEY = Symbol.for("agentsdr.crm-worker-handlers");

export type CrmJobHandler = (job: CrmJob) => Promise<void>;

export class PermanentCrmJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentCrmJobError";
  }
}

type WorkerState = {
  owner: symbol;
  timer: ReturnType<typeof setInterval>;
};

type WorkerGlobal = typeof globalThis & {
  [WORKER_STATE_KEY]?: WorkerState;
  [HANDLER_STATE_KEY]?: Map<CrmJobKind, CrmJobHandler>;
};

const workerGlobal = globalThis as WorkerGlobal;
const handlers = workerGlobal[HANDLER_STATE_KEY] ?? new Map<CrmJobKind, CrmJobHandler>();
workerGlobal[HANDLER_STATE_KEY] = handlers;

let started = false;
let draining = false;
let inFlight = 0;
let ticks = STALE_SWEEP_EVERY - 1;
const workerOwner = Symbol("crm-worker-generation");
const workerId = `crm:${process.pid}:${Math.random().toString(36).slice(2)}`;

export function registerCrmJobHandler(
  kind: CrmJobKind,
  handler: CrmJobHandler,
): () => void {
  handlers.set(kind, handler);
  return () => {
    if (handlers.get(kind) === handler) handlers.delete(kind);
  };
}

export function registerCrmJobHandlers(input: {
  classification?: CrmJobHandler;
  initialDraft?: CrmJobHandler;
  dueFollowupDraft?: CrmJobHandler;
}): () => void {
  const unregister = [
    input.classification && registerCrmJobHandler("classification", input.classification),
    input.initialDraft && registerCrmJobHandler("initial_draft", input.initialDraft),
    input.dueFollowupDraft && registerCrmJobHandler("due_followup_draft", input.dueFollowupDraft),
  ].filter((value): value is () => void => Boolean(value));
  return () => unregister.forEach((remove) => remove());
}

export function registeredCrmJobKinds(): CrmJobKind[] {
  return [...handlers.keys()];
}

async function runJob(job: CrmJob): Promise<void> {
  const handler = handlers.get(job.kind);
  if (!handler) {
    await failCrmJob(job, `No handler is registered for CRM job kind ${job.kind}`, {
      permanent: false,
    });
    return;
  }

  try {
    // Jobs are claimed across organizations; each one runs as its own.
    await runInOrganization(job.organizationId, () => handler(job));
    await completeCrmJob(job);
  } catch (error) {
    if (error instanceof CrmJobClaimLostError) return;
    const message = error instanceof Error ? error.message : String(error);
    if (isBudgetPause(error)) {
      // A budget pause is not a failure: wait without spending an attempt.
      await deferCrmJob(job, message, BUDGET_PAUSE_RETRY_MS).catch((cause) => {
        if (!(cause instanceof CrmJobClaimLostError)) throw cause;
      });
      return;
    }
    const { willRetry } = await failCrmJob(job, message, {
      permanent: error instanceof PermanentCrmJobError,
    });
    if (!willRetry) {
      console.warn(`[crm/worker] ${job.kind} job ${job.id} failed: ${message}`);
    }
  }
}

async function drain(): Promise<void> {
  if (draining) return;
  const kinds = registeredCrmJobKinds();
  if (!kinds.length) return;
  draining = true;
  try {
    // Materialize due follow-up drafting work before claiming. The enqueuer
    // and queue identities are idempotent, so overlapping instances are safe.
    const { enqueueDueFollowupJobs } = await import("./sequences");
    await enqueueDueFollowupJobs(Math.max(100, CONCURRENCY * 4));

    if (++ticks % STALE_SWEEP_EVERY === 0) {
      const recovered = await recoverStaleCrmJobs(STALE_LOCK_MS);
      if (recovered.requeued || recovered.failed) {
        console.log(
          `[crm/worker] recovered ${recovered.requeued} stale job(s); ${recovered.failed} exhausted`,
        );
      }
    }

    const capacity = CONCURRENCY - inFlight;
    if (capacity <= 0) return;
    const jobs = await claimCrmJobs(capacity, workerId, kinds);
    if (!jobs.length) return;

    inFlight += jobs.length;
    try {
      await Promise.all(jobs.map((job) => runJob(job).catch((error) => {
        console.error("[crm/worker] job threw outside its handler:", error);
      })));
    } finally {
      inFlight -= jobs.length;
    }
  } catch (error) {
    console.error("[crm/worker] drain failed:", error);
  } finally {
    draining = false;
    beat("crm-worker");
  }
}

/** Starts one HMR-safe in-process worker loop. It never performs message sends. */
export function startCrmWorker(): void {
  if (started && workerGlobal[WORKER_STATE_KEY]?.owner === workerOwner) return;
  started = true;

  const previous = workerGlobal[WORKER_STATE_KEY];
  if (previous && previous.owner !== workerOwner) clearInterval(previous.timer);

  console.log(
    `[crm/worker] starting — poll ${POLL_INTERVAL_MS}ms, concurrency ${CONCURRENCY}`,
  );
  const timer = setInterval(() => {
    if (workerGlobal[WORKER_STATE_KEY]?.owner !== workerOwner) {
      clearInterval(timer);
      return;
    }
    void unlessShuttingDown(drain);
  }, POLL_INTERVAL_MS);
  workerGlobal[WORKER_STATE_KEY] = { owner: workerOwner, timer };
  void unlessShuttingDown(drain);
}

/** Runs one synchronous pass for operational endpoints and tests. */
export async function drainOnce(): Promise<void> {
  await drain();
}

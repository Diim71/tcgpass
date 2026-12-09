// Runs background jobs inside the web server process. Designed for free hosting
// (Render free web service + Neon free Postgres):
//  - no constant database polling, so Neon can scale to zero when idle;
//  - jobs start as soon as they are queued (enqueueJob calls kickRunner);
//  - after the server wakes from sleep, any request triggers a check for due
//    or interrupted jobs;
//  - while jobs run, the server pings itself so Render doesn't put it to sleep
//    mid-job.
import { claimNextJob, failJob, finishJob, JobContext, requeueStaleJobs } from "./jobs.server";
import prisma from "../db.server";

interface RunnerState {
  enabled: boolean;
  draining: boolean;
  again: boolean;
  recovered: boolean;
  lastCheck: number;
  timer: ReturnType<typeof setTimeout> | null;
}

// Kept on globalThis so dev-server reloads don't start a second runner.
const g = globalThis as unknown as { __tcgRunner?: RunnerState };
const state: RunnerState = (g.__tcgRunner ??= {
  enabled: false,
  draining: false,
  again: false,
  recovered: false,
  lastCheck: 0,
  timer: null,
});

const CHECK_INTERVAL_MS = 60_000;
const KEEPALIVE_MS = 4 * 60_000;

/** Called once by the web server. Workers and tests never enable it. */
export function enableInProcessRunner() {
  if (process.env.DISABLE_IN_PROCESS_RUNNER === "true") return;
  state.enabled = true;
}

/** Starts draining the queue now (no-op if the runner is disabled). */
export function kickRunner() {
  if (!state.enabled) return;
  if (state.draining) {
    state.again = true;
    return;
  }
  void drain();
}

/** Cheap hook for every incoming request: checks the queue at most once a minute. */
export function onRequest() {
  if (!state.enabled || state.draining) return;
  if (Date.now() - state.lastCheck > CHECK_INTERVAL_MS) kickRunner();
}

/** Claims and runs one job. Returns false when nothing is due. Shared with worker.ts. */
export async function runNextJob(log: (msg: string) => void = console.log): Promise<boolean> {
  const job = await claimNextJob();
  if (!job) return false;

  // Loaded lazily: handlers pull in the Shopify config, which queueing a job
  // (tests, scripts) must not require.
  const { jobHandlers } = await import("./jobHandlers.server");
  const handler = jobHandlers[job.type];
  if (!handler) {
    await failJob({ ...job, attempts: job.maxAttempts }, new Error(`No handler for job type ${job.type}`));
    return true;
  }
  const started = Date.now();
  log(`[jobs] ${job.type} ${job.id} for ${job.shop} (attempt ${job.attempts})`);
  try {
    const outcome = await handler(new JobContext(job));
    await finishJob(job, outcome);
    log(`[jobs] done ${job.id} in ${Date.now() - started}ms`);
  } catch (err) {
    console.error(`[jobs] failed ${job.id}`, err);
    await failJob(job, err);
  }
  return true;
}

async function drain() {
  state.draining = true;
  const keepAlive = startKeepAlive();
  try {
    if (!state.recovered) {
      state.recovered = true;
      // Single web instance: anything still PROCESSING was interrupted by a
      // restart or sleep, so put it back in the queue.
      const n = await requeueStaleJobs(0);
      if (n) console.log(`[jobs] re-queued ${n} interrupted jobs`);
    }
    do {
      state.again = false;
      while (await runNextJob()) {
        /* keep going until the queue is empty */
      }
    } while (state.again);
    await scheduleNextDue();
  } catch (err) {
    console.error("[jobs] runner error", err);
  } finally {
    clearInterval(keepAlive);
    state.draining = false;
    state.lastCheck = Date.now();
  }
}

/** Sets a timer for the next queued job that isn't due yet (e.g. a retry). */
async function scheduleNextDue() {
  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
  const next = await prisma.job.findFirst({
    where: { status: "QUEUED" },
    orderBy: { runAt: "asc" },
    select: { runAt: true },
  });
  if (!next) return;
  const wait = Math.min(Math.max(next.runAt.getTime() - Date.now(), 1000), 60 * 60_000);
  state.timer = setTimeout(() => {
    state.timer = null;
    kickRunner();
  }, wait);
  state.timer.unref?.();
}

/** Pings our own public URL while jobs run so the free instance stays awake. */
function startKeepAlive() {
  const base = process.env.SHOPIFY_APP_URL;
  const interval = setInterval(() => {
    if (!base) return;
    fetch(`${base.replace(/\/$/, "")}/healthz`).catch(() => {});
  }, KEEPALIVE_MS);
  interval.unref?.();
  return interval;
}

// Background worker: claims queued jobs from Postgres and runs them.
// Run with `npm run worker`. In production it runs alongside the web server
// (see the Dockerfile); it can also be split into its own service.
import { claimNextJob, failJob, finishJob, JobContext, requeueStaleJobs } from "./app/lib/jobs.server";
import { jobHandlers } from "./app/lib/jobHandlers.server";

const IDLE_MS = Number(process.env.WORKER_IDLE_MS ?? 2000);
let stopping = false;

async function runOnce(): Promise<boolean> {
  const job = await claimNextJob();
  if (!job) return false;

  const handler = jobHandlers[job.type];
  if (!handler) {
    await failJob({ ...job, attempts: job.maxAttempts }, new Error(`No handler for job type ${job.type}`));
    return true;
  }

  const started = Date.now();
  console.log(`[worker] ${job.type} ${job.id} for ${job.shop} (attempt ${job.attempts})`);
  try {
    const outcome = await handler(new JobContext(job));
    await finishJob(job, outcome);
    console.log(`[worker] done ${job.id} in ${Date.now() - started}ms`);
  } catch (err) {
    console.error(`[worker] failed ${job.id}`, err);
    await failJob(job, err);
  }
  return true;
}

async function main() {
  console.log("[worker] started");
  const requeued = await requeueStaleJobs();
  if (requeued) console.log(`[worker] re-queued ${requeued} stale jobs`);

  let lastStaleCheck = Date.now();
  while (!stopping) {
    try {
      const didWork = await runOnce();
      if (Date.now() - lastStaleCheck > 5 * 60_000) {
        await requeueStaleJobs();
        lastStaleCheck = Date.now();
      }
      if (!didWork) await new Promise((r) => setTimeout(r, IDLE_MS));
    } catch (err) {
      console.error("[worker] loop error", err);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
  console.log("[worker] stopped");
  process.exit(0);
}

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    console.log(`[worker] ${sig} received, finishing current job`);
    stopping = true;
  });
}

main();

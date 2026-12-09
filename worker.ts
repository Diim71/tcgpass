// Optional standalone worker. By default jobs run inside the web server
// (app/lib/runner.server.ts). Use this when the app moves to paid hosting with
// a separate worker service: set DISABLE_IN_PROCESS_RUNNER=true on the web
// service and run `npm run worker` here.
import { requeueStaleJobs } from "./app/lib/jobs.server";
import { runNextJob } from "./app/lib/runner.server";

const IDLE_MS = Number(process.env.WORKER_IDLE_MS ?? 5000);
let stopping = false;

async function main() {
  console.log("[worker] started");
  const requeued = await requeueStaleJobs();
  if (requeued) console.log(`[worker] re-queued ${requeued} stale jobs`);

  let lastStaleCheck = Date.now();
  while (!stopping) {
    try {
      const didWork = await runNextJob();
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

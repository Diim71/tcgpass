// Shared by the worker and the admin UI (safe to import in browser code).
export const JOB_STATUSES = [
  "QUEUED",
  "PROCESSING",
  "SUCCEEDED",
  "SKIPPED",
  "FAILED",
  "COMPLETED_WITH_ERRORS",
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

// Postgres-backed job queue. The admin enqueues jobs; worker.ts claims and runs
// them. Claiming uses FOR UPDATE SKIP LOCKED so several workers can run safely.
import type { Job, Prisma } from "@prisma/client";
import prisma from "../db.server";

import { JOB_STATUSES, type JobStatus } from "./jobStatus";
export { JOB_STATUSES, type JobStatus };

export const JOB_LABELS: Record<string, string> = {
  SYNC_PRODUCTS: "Sync products",
  SYNC_COLLECTIONS: "Sync collections",
  SYNC_LOCATIONS: "Sync locations",
  ASSIGN_PRODUCT_LINES: "Assign product lines",
  IMPORT_CATALOG: "Import card catalog",
  MATCH_LISTINGS: "Match existing listings to the catalog",
  CREATE_PRODUCTS: "Create products",
  UPDATE_PRICES: "Update prices",
  APPLY_PRICE_CHANGES: "Apply approved price changes",
};

export interface EnqueueOptions {
  label?: string;
  createdBy?: string | null;
  runAt?: Date;
  maxAttempts?: number;
  /** Skip if a job of the same type is already queued or running for this shop. */
  dedupe?: boolean;
}

export async function enqueueJob(
  shop: string,
  type: string,
  payload: Prisma.InputJsonValue = {},
  opts: EnqueueOptions = {},
): Promise<Job> {
  if (opts.dedupe) {
    const existing = await prisma.job.findFirst({
      where: { shop, type, status: { in: ["QUEUED", "PROCESSING"] } },
    });
    if (existing) return existing;
  }
  const job = await prisma.job.create({
    data: {
      shop,
      type,
      payload,
      label: opts.label ?? JOB_LABELS[type] ?? type,
      createdBy: opts.createdBy ?? null,
      runAt: opts.runAt ?? new Date(),
      maxAttempts: opts.maxAttempts ?? 3,
    },
  });
  // Start it right away when running inside the web server. Imported lazily to
  // avoid a circular import (the runner imports this module).
  const { kickRunner } = await import("./runner.server");
  kickRunner();
  return job;
}

/** Atomically claims the next due job, or returns null. */
export async function claimNextJob(): Promise<Job | null> {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    UPDATE "Job" SET status = 'PROCESSING', "startedAt" = NOW(), attempts = attempts + 1
    WHERE id = (
      SELECT id FROM "Job"
      WHERE status = 'QUEUED' AND "runAt" <= NOW()
      ORDER BY "runAt" ASC, "createdAt" ASC
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    RETURNING id`;
  if (rows.length === 0) return null;
  return prisma.job.findUnique({ where: { id: rows[0].id } });
}

/** Jobs left PROCESSING by a crashed worker are put back in the queue. */
export async function requeueStaleJobs(olderThanMinutes = 30): Promise<number> {
  const cutoff = new Date(Date.now() - olderThanMinutes * 60_000);
  const res = await prisma.job.updateMany({
    where: { status: "PROCESSING", OR: [{ startedAt: { lt: cutoff } }, { startedAt: null }] },
    data: { status: "QUEUED", message: "Re-queued after the worker stopped unexpectedly" },
  });
  return res.count;
}

/** Context passed to job handlers for progress reporting. */
export class JobContext {
  private lastWrite = 0;
  constructor(public job: Job) {}

  get shop() {
    return this.job.shop;
  }

  /** Data saved with the job so an interrupted job can resume (merged into payload). */
  get checkpoint(): Record<string, unknown> {
    const p = this.job.payload as Record<string, unknown> | null;
    return (p?.checkpoint as Record<string, unknown>) ?? {};
  }

  async saveCheckpoint(data: Record<string, unknown>) {
    const payload = { ...((this.job.payload as Record<string, unknown>) ?? {}), checkpoint: { ...this.checkpoint, ...data } };
    this.job = { ...this.job, payload: payload as Prisma.JsonValue };
    await prisma.job.update({ where: { id: this.job.id }, data: { payload: payload as Prisma.InputJsonValue } });
  }

  /** Progress writes are throttled to one per second. */
  async progress(progress: number, total?: number, message?: string) {
    const now = Date.now();
    if (now - this.lastWrite < 1000 && progress !== total) return;
    this.lastWrite = now;
    await prisma.job.update({
      where: { id: this.job.id },
      data: { progress, ...(total !== undefined ? { total } : {}), ...(message ? { message } : {}) },
    });
  }
}

export interface JobOutcome {
  status?: Extract<JobStatus, "SUCCEEDED" | "SKIPPED" | "COMPLETED_WITH_ERRORS">;
  message?: string;
  result?: Prisma.InputJsonValue;
}

export type JobHandler = (ctx: JobContext) => Promise<JobOutcome | void>;

export async function finishJob(job: Job, outcome: JobOutcome | void) {
  await prisma.job.update({
    where: { id: job.id },
    data: {
      status: outcome?.status ?? "SUCCEEDED",
      message: outcome?.message ?? null,
      result: outcome?.result ?? undefined,
      finishedAt: new Date(),
      error: null,
    },
  });
}

export async function failJob(job: Job, err: unknown) {
  const error = err instanceof Error ? `${err.message}` : String(err);
  const retry = job.attempts < job.maxAttempts;
  await prisma.job.update({
    where: { id: job.id },
    data: retry
      ? {
          status: "QUEUED",
          error,
          message: `Attempt ${job.attempts} failed, retrying`,
          // Exponential backoff: 30s, 2m, 8m...
          runAt: new Date(Date.now() + 30_000 * 4 ** (job.attempts - 1)),
        }
      : { status: "FAILED", error, finishedAt: new Date() },
  });
}

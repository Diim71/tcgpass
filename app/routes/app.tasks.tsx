import { useEffect } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, useLoaderData, useRevalidator, useSearchParams } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import { requireAdmin } from "../lib/admin.server";
import { JOB_STATUSES } from "../lib/jobStatus";
import { logActivity } from "../lib/activity.server";
import { formatDateTime, humanize, JOB_STATUS_TONE } from "../lib/format";

const PAGE_SIZE = 25;

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop } = await requireAdmin(request);
  const url = new URL(request.url);
  const status = url.searchParams.get("status") ?? "";
  const page = Math.max(1, Number(url.searchParams.get("page") ?? 1) || 1);
  const where = { shop, ...(JOB_STATUSES.includes(status as never) ? { status } : {}) };

  const [jobs, total, active] = await Promise.all([
    prisma.job.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
    }),
    prisma.job.count({ where }),
    prisma.job.count({ where: { shop, status: { in: ["QUEUED", "PROCESSING"] } } }),
  ]);
  return {
    status,
    page,
    hasNext: page * PAGE_SIZE < total,
    total,
    active,
    jobs: jobs.map((j) => ({
      id: j.id,
      label: j.label || j.type,
      status: j.status,
      progress: j.progress,
      total: j.total,
      message: j.message,
      error: j.error,
      attempts: j.attempts,
      createdAt: j.createdAt.toISOString(),
      finishedAt: j.finishedAt?.toISOString() ?? null,
    })),
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, actor } = await requireAdmin(request);
  const form = await request.formData();
  const id = String(form.get("id") ?? "");
  const intent = String(form.get("intent") ?? "");
  const job = await prisma.job.findFirst({ where: { id, shop } });
  if (!job) return null;

  if (intent === "retry" && ["FAILED", "COMPLETED_WITH_ERRORS"].includes(job.status)) {
    await prisma.job.update({
      where: { id },
      data: { status: "QUEUED", attempts: 0, error: null, message: null, runAt: new Date(), finishedAt: null },
    });
    await logActivity(shop, actor, "job.retried", `Retried “${job.label}”`, { jobId: id });
  }
  if (intent === "cancel" && job.status === "QUEUED") {
    await prisma.job.update({
      where: { id },
      data: { status: "SKIPPED", message: "Cancelled by staff", finishedAt: new Date() },
    });
    await logActivity(shop, actor, "job.cancelled", `Cancelled “${job.label}”`, { jobId: id });
  }
  return null;
};

export default function Tasks() {
  const data = useLoaderData<typeof loader>();
  const revalidator = useRevalidator();
  const [params, setParams] = useSearchParams();

  // Refresh every 3 seconds while anything is queued or running.
  useEffect(() => {
    if (data.active === 0) return;
    const t = setInterval(() => {
      if (revalidator.state === "idle") revalidator.revalidate();
    }, 3000);
    return () => clearInterval(t);
  }, [data.active, revalidator]);

  const go = (next: Record<string, string>) => {
    const p = new URLSearchParams(params);
    for (const [k, v] of Object.entries(next)) {
      if (v) p.set(k, v);
      else p.delete(k);
    }
    setParams(p);
  };

  return (
    <s-page heading="Tasks">
      <s-section>
        <s-stack direction="inline" gap="small-200">
          {["", ...JOB_STATUSES].map((s) => (
            <s-button
              key={s || "all"}
              variant={data.status === s ? "primary" : "secondary"}
              onClick={() => go({ status: s, page: "" })}
            >
              {s ? humanize(s) : "All"}
            </s-button>
          ))}
        </s-stack>
      </s-section>

      <s-section padding="none">
        {data.jobs.length === 0 ? (
          <s-box padding="base">
            <s-paragraph>No tasks yet. Start a sync from Settings &amp; sync.</s-paragraph>
          </s-box>
        ) : (
          <s-table>
            <s-table-header-row>
              <s-table-header listSlot="primary">Task</s-table-header>
              <s-table-header>Status</s-table-header>
              <s-table-header>Progress</s-table-header>
              <s-table-header>Details</s-table-header>
              <s-table-header>Started</s-table-header>
              <s-table-header>Actions</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {data.jobs.map((j) => (
                <s-table-row key={j.id}>
                  <s-table-cell>{j.label}</s-table-cell>
                  <s-table-cell>
                    <s-badge tone={JOB_STATUS_TONE[j.status] ?? "neutral"}>{humanize(j.status)}</s-badge>
                  </s-table-cell>
                  <s-table-cell>{j.total > 0 ? `${j.progress} / ${j.total}` : "—"}</s-table-cell>
                  <s-table-cell>
                    <s-stack direction="block" gap="none">
                      {j.message && <s-text>{j.message}</s-text>}
                      {j.error && <s-text tone="critical">{j.error}</s-text>}
                    </s-stack>
                  </s-table-cell>
                  <s-table-cell>{formatDateTime(j.createdAt)}</s-table-cell>
                  <s-table-cell>
                    {["FAILED", "COMPLETED_WITH_ERRORS"].includes(j.status) && (
                      <Form method="post">
                        <input type="hidden" name="id" value={j.id} />
                        <input type="hidden" name="intent" value="retry" />
                        <s-button type="submit" variant="tertiary">Retry</s-button>
                      </Form>
                    )}
                    {j.status === "QUEUED" && (
                      <Form method="post">
                        <input type="hidden" name="id" value={j.id} />
                        <input type="hidden" name="intent" value="cancel" />
                        <s-button type="submit" variant="tertiary">Cancel</s-button>
                      </Form>
                    )}
                  </s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        )}
      </s-section>

      <s-stack direction="inline" gap="base">
        {data.page > 1 && <s-button onClick={() => go({ page: String(data.page - 1) })}>Previous</s-button>}
        {data.hasNext && <s-button onClick={() => go({ page: String(data.page + 1) })}>Next</s-button>}
      </s-stack>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);

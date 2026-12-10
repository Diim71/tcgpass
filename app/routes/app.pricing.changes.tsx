import type { Prisma } from "@prisma/client";
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import {
  Form,
  useActionData,
  useLoaderData,
  useNavigation,
  useSearchParams,
} from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import { requireAdmin } from "../lib/admin.server";
import { enqueueJob } from "../lib/jobs.server";
import { isPricingPaused } from "../lib/pricing/run.server";
import { formatDateTime, formatMoney } from "../lib/format";

const PAGE_SIZE = 100;
const STATUSES = [
  { value: "", label: "All" },
  { value: "PENDING", label: "Waiting for approval" },
  { value: "APPLIED", label: "Applied" },
  { value: "PREVIEW", label: "Preview (not applied)" },
  { value: "REJECTED", label: "Rejected" },
  { value: "FAILED", label: "Failed" },
  { value: "SUPERSEDED", label: "Replaced by a newer calculation" },
];
const TONE: Record<
  string,
  "success" | "warning" | "critical" | "neutral" | "info"
> = {
  APPLIED: "success",
  PENDING: "warning",
  FAILED: "critical",
  PREVIEW: "info",
};

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop } = await requireAdmin(request);
  const url = new URL(request.url);
  const status = url.searchParams.get("status") ?? "";
  const run = url.searchParams.get("run") ?? "";
  const q = (url.searchParams.get("q") ?? "").trim();
  const direction = url.searchParams.get("direction") ?? "";
  const page = Math.max(1, Number(url.searchParams.get("page") ?? 1) || 1);

  const where: Prisma.PriceChangeWhereInput = { shop };
  if (status) where.status = status;
  if (run) where.runId = run;
  if (q) where.title = { contains: q, mode: "insensitive" };
  if (direction === "up") where.changePct = { gt: 0 };
  if (direction === "down") where.changePct = { lt: 0 };

  const [changes, total, runInfo, pendingTotal] = await Promise.all([
    prisma.priceChange.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { title: "asc" }],
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
    }),
    prisma.priceChange.count({ where }),
    run ? prisma.pricingRun.findFirst({ where: { id: run, shop } }) : null,
    prisma.priceChange.count({ where: { shop, status: "PENDING" } }),
  ]);
  const numericShopId = shop.replace(".myshopify.com", "");
  return {
    filters: { status, run, q, direction },
    page,
    total,
    hasNext: page * PAGE_SIZE < total,
    pendingTotal,
    run: runInfo && {
      startedAt: runInfo.startedAt,
      dryRun: runInfo.dryRun,
      trigger: runInfo.trigger,
      counts: runInfo.counts as Record<string, number>,
    },
    adminBase: `https://admin.shopify.com/store/${numericShopId}/products/`,
    changes: changes.map((c) => {
      const b = c.basis as {
        rule?: string | null;
        source?: string;
        usd?: number;
        protectedByLow?: boolean;
        conditionPct?: number;
        fixed?: boolean;
      };
      return {
        id: c.id,
        title: c.title,
        productNumericId: c.productId.split("/").pop(),
        oldPrice: c.oldPrice.toString(),
        newPrice: c.newPrice.toString(),
        changePct: c.changePct === null ? null : Number(c.changePct),
        status: c.status,
        error: c.error,
        createdAt: c.createdAt,
        why: b.fixed
          ? `Fixed price (rule “${b.rule}”)`
          : `${b.source} US$${b.usd?.toFixed(2)}${b.protectedByLow ? " (raised to low)" : ""}${b.conditionPct && b.conditionPct !== 100 ? `, ${b.conditionPct}%` : ""}${b.rule ? `, rule “${b.rule}”` : ""}`,
      };
    }),
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, actor } = await requireAdmin(request);
  const form = await request.formData();
  const intent = String(form.get("intent"));
  const scope = String(form.get("scope") ?? "");
  const ids = scope === "all" ? "ALL" : form.getAll("changeId").map(String);
  if (ids !== "ALL" && ids.length === 0)
    return { error: "Tick at least one change." };
  const approve = intent === "approve";
  if (approve && (await isPricingPaused(shop)))
    return {
      error:
        "Automatic pricing is paused. Turn it back on (Pricing page) to apply changes.",
    };
  await enqueueJob(
    shop,
    "APPLY_PRICE_CHANGES",
    { ids, approve },
    {
      createdBy: actor,
      label: approve ? "Apply approved price changes" : "Reject price changes",
    },
  );
  return {
    notice: approve
      ? "Applying the approved prices. Follow it in Tasks."
      : "Rejecting. The prices stay as they are.",
  };
};

const off = (b: boolean) => (b ? { disabled: true } : {});

export default function PriceChanges() {
  const data = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const busy = useNavigation().state === "submitting";
  const [params, setParams] = useSearchParams();
  const showSelect = data.filters.status === "PENDING";

  const submit = (intent: string, scope: string) => {
    const formEl = document.getElementById(
      "decide-form",
    ) as HTMLFormElement | null;
    if (!formEl) return;
    formEl.querySelector<HTMLInputElement>("input[name=intent]")!.value =
      intent;
    formEl.querySelector<HTMLInputElement>("input[name=scope]")!.value = scope;
    formEl.requestSubmit();
  };
  const goPage = (page: number) => {
    const p = new URLSearchParams(params);
    p.set("page", String(page));
    setParams(p);
  };

  return (
    <s-page heading="Price change report" inlineSize="large">
      <s-link slot="breadcrumb-actions" href="/app/pricing">
        Pricing
      </s-link>
      {result && "notice" in result && (
        <s-banner tone="success">{result.notice}</s-banner>
      )}
      {result && "error" in result && (
        <s-banner tone="critical">{result.error}</s-banner>
      )}

      {data.run && (
        <s-section>
          <s-paragraph>
            {data.run.dryRun
              ? "Preview"
              : data.run.trigger === "SCHEDULE"
                ? "Daily update"
                : "Manual update"}{" "}
            of {formatDateTime(data.run.startedAt)}:{" "}
            {data.run.dryRun
              ? `${data.run.counts.preview ?? 0} would change`
              : `${data.run.counts.applied ?? 0} changed`}
            , {data.run.counts.pending ?? 0} waiting for approval,{" "}
            {data.run.counts.unchanged ?? 0} unchanged,{" "}
            {data.run.counts.locked ?? 0} locked, {data.run.counts.noPrice ?? 0}{" "}
            without a TCGplayer price, {data.run.counts.notLinked ?? 0} not
            linked to the catalog, {data.run.counts.sealed ?? 0} sealed and{" "}
            {data.run.counts.graded ?? 0} graded left alone.
          </s-paragraph>
        </s-section>
      )}

      <s-section>
        <Form method="get">
          {data.filters.run && (
            <input type="hidden" name="run" value={data.filters.run} />
          )}
          <s-grid
            gridTemplateColumns="2fr 1fr 1fr auto"
            gap="base"
            alignItems="end"
          >
            <s-search-field label="Product" name="q" value={data.filters.q} />
            <s-select label="Status" name="status" value={data.filters.status}>
              {STATUSES.map((s) => (
                <s-option key={s.value} value={s.value}>
                  {s.label}
                </s-option>
              ))}
            </s-select>
            <s-select
              label="Direction"
              name="direction"
              value={data.filters.direction}
            >
              <s-option value="">Up and down</s-option>
              <s-option value="up">Increases</s-option>
              <s-option value="down">Decreases</s-option>
            </s-select>
            <s-button type="submit">Filter</s-button>
          </s-grid>
        </Form>
      </s-section>

      <Form method="post" id="decide-form">
        <input type="hidden" name="intent" value="approve" />
        <input type="hidden" name="scope" value="" />
        {data.pendingTotal > 0 && (
          <s-section>
            <s-stack direction="inline" gap="base" alignItems="center">
              <s-text>{data.pendingTotal} changes wait for approval.</s-text>
              {!showSelect && (
                <s-button
                  href="/app/pricing/changes?status=PENDING"
                  variant="tertiary"
                >
                  Show them
                </s-button>
              )}
              {showSelect && (
                <>
                  <s-button
                    variant="primary"
                    {...off(busy)}
                    onClick={() => submit("approve", "")}
                  >
                    Approve ticked
                  </s-button>
                  <s-button {...off(busy)} onClick={() => submit("reject", "")}>
                    Reject ticked
                  </s-button>
                </>
              )}
              <s-button {...off(busy)} onClick={() => submit("approve", "all")}>
                Approve all {data.pendingTotal}
              </s-button>
              <s-button
                tone="critical"
                variant="tertiary"
                {...off(busy)}
                onClick={() => submit("reject", "all")}
              >
                Reject all
              </s-button>
            </s-stack>
          </s-section>
        )}

        <s-section padding="none" heading={`${data.total} changes`}>
          <s-table>
            <s-table-header-row>
              {showSelect && <s-table-header>Pick</s-table-header>}
              <s-table-header listSlot="primary">Product</s-table-header>
              <s-table-header format="numeric">Before</s-table-header>
              <s-table-header format="numeric">After</s-table-header>
              <s-table-header format="numeric">Change</s-table-header>
              <s-table-header>Why</s-table-header>
              <s-table-header>Status</s-table-header>
              <s-table-header>When</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {data.changes.map((c) => (
                <s-table-row key={c.id}>
                  {showSelect && (
                    <s-table-cell>
                      <s-checkbox
                        name="changeId"
                        value={c.id}
                        accessibilityLabel={`Pick ${c.title}`}
                      />
                    </s-table-cell>
                  )}
                  <s-table-cell>
                    <s-link
                      href={`${data.adminBase}${c.productNumericId}`}
                      target="_blank"
                    >
                      {c.title}
                    </s-link>
                  </s-table-cell>
                  <s-table-cell>{formatMoney(c.oldPrice)}</s-table-cell>
                  <s-table-cell>{formatMoney(c.newPrice)}</s-table-cell>
                  <s-table-cell>
                    {c.changePct === null
                      ? "—"
                      : `${c.changePct > 0 ? "+" : ""}${c.changePct}%`}
                  </s-table-cell>
                  <s-table-cell>{c.why}</s-table-cell>
                  <s-table-cell>
                    <s-badge tone={TONE[c.status] ?? "neutral"}>
                      {STATUSES.find((s) => s.value === c.status)?.label ??
                        c.status}
                    </s-badge>
                    {c.error && <s-text color="subdued"> {c.error}</s-text>}
                  </s-table-cell>
                  <s-table-cell>{formatDateTime(c.createdAt)}</s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        </s-section>
      </Form>

      <s-section>
        <s-stack direction="inline" gap="small-200" justifyContent="end">
          <s-button
            {...off(data.page <= 1)}
            onClick={() => goPage(data.page - 1)}
          >
            Previous
          </s-button>
          <s-button
            {...off(!data.hasNext)}
            onClick={() => goPage(data.page + 1)}
          >
            Next
          </s-button>
        </s-stack>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) =>
  boundary.headers(headersArgs);

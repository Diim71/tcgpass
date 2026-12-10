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
} from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import { requireAdmin } from "../lib/admin.server";
import { enqueueJob } from "../lib/jobs.server";
import { logActivity } from "../lib/activity.server";
import { pricingWithDefaults, PRICE_SOURCES } from "../lib/pricing/engine";
import {
  lineVariants,
  lockVariants,
  isPricingPaused,
  setPricingPaused,
  unlockVariants,
} from "../lib/pricing/run.server";
import { formatDateTime } from "../lib/format";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop } = await requireAdmin(request);
  const [lines, profiles, counts, linked, locks, runs, pending, running, state] =
    await Promise.all([
      prisma.productLine.findMany({
        where: { shop },
        orderBy: [{ priority: "asc" }, { name: "asc" }],
      }),
      prisma.pricingProfile.findMany({ where: { shop } }),
      prisma.product.groupBy({
        by: ["productLineId"],
        where: { shop },
        _count: { _all: true },
      }),
      prisma.$queryRaw<{ productLineId: string | null; n: bigint }[]>`
      SELECT p."productLineId", COUNT(DISTINCT l."variantId") AS n
      FROM "CatalogLink" l JOIN "Product" p ON p.id = l."productId"
      WHERE l.shop = ${shop} GROUP BY p."productLineId"`,
      prisma.$queryRaw<{ productLineId: string | null; n: bigint }[]>`
      SELECT p."productLineId", COUNT(*) AS n
      FROM "PriceLock" k JOIN "Product" p ON p.id = k."productId"
      WHERE k.shop = ${shop} GROUP BY p."productLineId"`,
      prisma.pricingRun.findMany({
        where: { shop },
        orderBy: { startedAt: "desc" },
        take: 10,
      }),
      prisma.priceChange.count({ where: { shop, status: "PENDING" } }),
      prisma.job.findFirst({
        where: {
          shop,
          type: { in: ["UPDATE_PRICES", "APPLY_PRICE_CHANGES"] },
          status: { in: ["QUEUED", "PROCESSING"] },
        },
      }),
      prisma.shopState.findUnique({ where: { shop } }),
    ]);
  const profileBy = new Map(profiles.map((p) => [p.productLineId, p]));
  const n = (rows: { productLineId: string | null; n: bigint }[], id: string) =>
    Number(rows.find((r) => r.productLineId === id)?.n ?? 0);
  return {
    paused: state?.pricingPaused
      ? { at: state.pricingPausedAt, by: state.pricingPausedBy }
      : null,
    pending,
    running: running
      ? {
          label: running.label,
          message: running.message,
          status: running.status,
        }
      : null,
    lines: lines.map((l) => {
      const profile = profileBy.get(l.id);
      const s = pricingWithDefaults(profile?.settings);
      return {
        id: l.id,
        name: l.name,
        products:
          counts.find((c) => c.productLineId === l.id)?._count._all ?? 0,
        linked: n(linked, l.id),
        locked: n(locks, l.id),
        enabled: !!profile?.enabled,
        configured: !!profile,
        summary: `${PRICE_SOURCES.find((x) => x.value === s.priceSource)?.label}${s.multiplier !== 1 ? ` × ${s.multiplier}` : ""}${s.markup ? ` + ${s.markup.toFixed(2)} $` : ""}${s.rules.length ? `, ${s.rules.length} rules` : ""}${s.runDaily ? ", daily" : ""}`,
      };
    }),
    runs: runs.map((r) => ({
      id: r.id,
      trigger: r.trigger,
      dryRun: r.dryRun,
      status: r.status,
      startedAt: r.startedAt,
      counts: r.counts as Record<string, number>,
    })),
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, actor } = await requireAdmin(request);
  const form = await request.formData();
  const intent = String(form.get("intent"));
  const lineId = String(form.get("lineId") ?? "") || null;

  if (intent === "pause" || intent === "resume") {
    const paused = intent === "pause";
    await setPricingPaused(shop, paused, actor);
    await logActivity(
      shop,
      actor,
      paused ? "pricing.paused" : "pricing.resumed",
      paused ? "Paused automatic pricing" : "Turned automatic pricing back on",
    );
    return {
      notice: paused
        ? "Automatic pricing is paused. No price will change until you turn it back on."
        : "Automatic pricing is back on.",
    };
  }

  if (intent === "run" || intent === "preview") {
    const dryRun = intent === "preview";
    if (!dryRun && (await isPricingPaused(shop)))
      return {
        error:
          "Automatic pricing is paused. Turn it back on to update prices.",
      };
    await enqueueJob(
      shop,
      "UPDATE_PRICES",
      { trigger: "MANUAL", dryRun, productLineIds: lineId ? [lineId] : null },
      {
        createdBy: actor,
        label: dryRun ? "Preview price changes" : "Update prices",
      },
    );
    if (!dryRun)
      await logActivity(
        shop,
        actor,
        "pricing.run_requested",
        "Started a price update",
      );
    return {
      notice: dryRun
        ? "Calculating a preview. Nothing changes in Shopify; open the report when the task is done."
        : "Updating prices. Follow it in Tasks.",
    };
  }
  if ((intent === "lock" || intent === "unlock") && lineId) {
    const items = await lineVariants(shop, lineId);
    const line = await prisma.productLine.findFirst({
      where: { id: lineId, shop },
    });
    if (!line) return { error: "Product line not found" };
    if (intent === "lock") await lockVariants(shop, items, actor);
    else
      await unlockVariants(
        shop,
        items.map((x) => x.variantId),
      );
    await logActivity(
      shop,
      actor,
      `pricing.${intent}_all`,
      `${intent === "lock" ? "Locked" : "Unlocked"} all prices in “${line.name}”`,
      { variants: items.length },
    );
    return {
      notice: `${intent === "lock" ? "Locked" : "Unlocked"} ${items.length} prices in ${line.name}.`,
    };
  }
  return { error: "Unknown action" };
};

const off = (b: boolean) => (b ? { disabled: true } : {});

function ActionButton({
  intent,
  lineId,
  label,
  busy,
  tone,
}: {
  intent: string;
  lineId?: string;
  label: string;
  busy: boolean;
  tone?: "critical";
}) {
  return (
    <Form method="post">
      <input type="hidden" name="intent" value={intent} />
      {lineId && <input type="hidden" name="lineId" value={lineId} />}
      <s-button
        type="submit"
        variant="tertiary"
        {...(tone ? { tone } : {})}
        {...off(busy)}
      >
        {label}
      </s-button>
    </Form>
  );
}

export default function Pricing() {
  const data = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const busy = useNavigation().state === "submitting";
  const anyEnabled = data.lines.some((l) => l.enabled);
  const paused = !!data.paused;

  return (
    <s-page heading="Pricing" inlineSize="large">
      <s-link slot="secondary-actions" href="/app/pricing/changes">
        Price change report
      </s-link>
      {result && "notice" in result && (
        <s-banner tone="success">{result.notice}</s-banner>
      )}
      {result && "error" in result && (
        <s-banner tone="critical">{result.error}</s-banner>
      )}
      {data.running && (
        <s-banner tone="info">
          {data.running.label}:{" "}
          {data.running.status === "QUEUED"
            ? "waiting"
            : (data.running.message ?? "running")}
          . <s-link href="/app/tasks">Open Tasks</s-link>
        </s-banner>
      )}
      {data.pending > 0 && (
        <s-banner tone="warning">
          {data.pending} price changes are bigger than your approval limit and
          wait for you.{" "}
          <s-link href="/app/pricing/changes?status=PENDING">
            Review them
          </s-link>
        </s-banner>
      )}

      {data.paused && (
        <s-banner tone="warning" heading="Automatic pricing is paused">
          <s-paragraph>
            Since {formatDateTime(data.paused.at)}
            {data.paused.by ? ` (${data.paused.by})` : ""}. The daily update
            doesn’t run, “Update prices” is off and approved changes aren’t
            pushed to Shopify. You can still preview, and set prices by hand.
          </s-paragraph>
          <Form method="post">
            <input type="hidden" name="intent" value="resume" />
            <s-button type="submit" variant="primary" {...off(busy)}>
              Turn automatic pricing back on
            </s-button>
          </Form>
        </s-banner>
      )}

      <s-section heading="Automatic pricing">
        <s-stack direction="block" gap="base">
          <s-paragraph>
            Prices follow TCGplayer, converted to CAD, with your rules per
            product line. Only raw single cards are priced: sealed products and
            graded cards (PSA, CGC, BGS, TAG… in the title, a “Graded” tag or
            product type) are never changed. Only products linked to a catalog card can be priced
            (see the Catalog page). Locked prices and prices set by hand are
            never changed, and a card without a TCGplayer price keeps its
            current price.
          </s-paragraph>
          <s-stack direction="inline" gap="base">
            <Form method="post">
              <input type="hidden" name="intent" value="preview" />
              <s-button type="submit" {...off(busy || !anyEnabled)}>
                Preview changes
              </s-button>
            </Form>
            <Form method="post">
              <input type="hidden" name="intent" value="run" />
              <s-button
                type="submit"
                variant="primary"
                {...off(busy || !anyEnabled || paused)}
              >
                Update prices now
              </s-button>
            </Form>
            {!paused && (
              <Form method="post">
                <input type="hidden" name="intent" value="pause" />
                <s-button type="submit" tone="critical" {...off(busy)}>
                  Pause all automatic pricing
                </s-button>
              </Form>
            )}
          </s-stack>
          {!anyEnabled && (
            <s-text color="subdued">
              Turn on automatic pricing for a product line first.
            </s-text>
          )}
        </s-stack>
      </s-section>

      <s-section heading="Product lines" padding="none">
        {data.lines.length === 0 ? (
          <s-box padding="base">
            <s-paragraph>
              Create product lines first:{" "}
              <s-link href="/app/product-lines">Product lines</s-link>.
            </s-paragraph>
          </s-box>
        ) : (
          <s-table>
            <s-table-header-row>
              <s-table-header listSlot="primary">Product line</s-table-header>
              <s-table-header>Automatic pricing</s-table-header>
              <s-table-header format="numeric">Products</s-table-header>
              <s-table-header format="numeric">
                Linked to catalog
              </s-table-header>
              <s-table-header format="numeric">Locked</s-table-header>
              <s-table-header>Actions</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {data.lines.map((l) => (
                <s-table-row key={l.id}>
                  <s-table-cell>
                    <s-link href={`/app/pricing/${l.id}`}>{l.name}</s-link>
                  </s-table-cell>
                  <s-table-cell>
                    <s-stack direction="block">
                      <s-badge tone={l.enabled ? "success" : "neutral"}>
                        {l.enabled ? "On" : "Off"}
                      </s-badge>
                      {l.configured && (
                        <s-text color="subdued">{l.summary}</s-text>
                      )}
                    </s-stack>
                  </s-table-cell>
                  <s-table-cell>{l.products}</s-table-cell>
                  <s-table-cell>{l.linked}</s-table-cell>
                  <s-table-cell>{l.locked}</s-table-cell>
                  <s-table-cell>
                    <s-stack direction="inline" gap="small-200">
                      <s-button
                        href={`/app/pricing/${l.id}`}
                        variant="tertiary"
                      >
                        Settings
                      </s-button>
                      {l.enabled && !paused && (
                        <ActionButton
                          intent="run"
                          lineId={l.id}
                          label="Update"
                          busy={busy}
                        />
                      )}
                      <ActionButton
                        intent="lock"
                        lineId={l.id}
                        label="Lock all"
                        busy={busy}
                      />
                      {l.locked > 0 && (
                        <ActionButton
                          intent="unlock"
                          lineId={l.id}
                          label="Unlock all"
                          busy={busy}
                        />
                      )}
                    </s-stack>
                  </s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        )}
      </s-section>

      <s-section heading="Recent runs" padding="none">
        {data.runs.length === 0 ? (
          <s-box padding="base">
            <s-text color="subdued">No price updates yet.</s-text>
          </s-box>
        ) : (
          <s-table>
            <s-table-header-row>
              <s-table-header listSlot="primary">When</s-table-header>
              <s-table-header>Type</s-table-header>
              <s-table-header format="numeric">Changed</s-table-header>
              <s-table-header format="numeric">
                Waiting for approval
              </s-table-header>
              <s-table-header format="numeric">Unchanged</s-table-header>
              <s-table-header format="numeric">Skipped</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {data.runs.map((r) => (
                <s-table-row key={r.id}>
                  <s-table-cell>
                    <s-link href={`/app/pricing/changes?run=${r.id}`}>
                      {formatDateTime(r.startedAt)}
                    </s-link>
                  </s-table-cell>
                  <s-table-cell>
                    {r.dryRun
                      ? "Preview"
                      : r.trigger === "SCHEDULE"
                        ? "Daily"
                        : "Manual"}
                    {r.status === "FAILED" && (
                      <>
                        {" "}
                        <s-badge tone="critical">Failed</s-badge>
                      </>
                    )}
                    {r.status === "RUNNING" && (
                      <>
                        {" "}
                        <s-badge tone="info">Running</s-badge>
                      </>
                    )}
                  </s-table-cell>
                  <s-table-cell>
                    {r.dryRun
                      ? (r.counts.preview ?? 0)
                      : (r.counts.applied ?? 0)}
                  </s-table-cell>
                  <s-table-cell>{r.counts.pending ?? 0}</s-table-cell>
                  <s-table-cell>{r.counts.unchanged ?? 0}</s-table-cell>
                  <s-table-cell>
                    {(r.counts.locked ?? 0) +
                      (r.counts.noPrice ?? 0) +
                      (r.counts.ruleSkipped ?? 0) +
                      (r.counts.decreaseBlocked ?? 0)}
                  </s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        )}
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) =>
  boundary.headers(headersArgs);

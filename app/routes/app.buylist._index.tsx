import type { Prisma } from "@prisma/client";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, useLoaderData, useNavigation, useSearchParams } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import { requireAdmin } from "../lib/admin.server";
import { getBuylistSettings } from "../lib/buylist/buylist.server";
import { STATUS_LABELS } from "../lib/buylist/settings";
import { submissionSummary } from "../lib/buylist/offers";
import { formatDateTime, formatMoney } from "../lib/format";
import { GAME_LABELS } from "../lib/catalog/templates";

const PAGE_SIZE = 50;
const FILTERS = [
  { value: "open", label: "To do (submitted, approved, received)" },
  { value: "SUBMITTED", label: "Submitted" },
  { value: "APPROVED", label: "Approved" },
  { value: "RECEIVED", label: "Received" },
  { value: "COMPLETED", label: "Paid" },
  { value: "REJECTED", label: "Rejected" },
  { value: "CANCELLED", label: "Cancelled" },
  { value: "", label: "All" },
];
const TONE: Record<string, "success" | "warning" | "critical" | "neutral" | "info"> = {
  SUBMITTED: "warning",
  APPROVED: "info",
  RECEIVED: "info",
  PAYING: "info",
  COMPLETED: "success",
  REJECTED: "critical",
};

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop } = await requireAdmin(request);
  const url = new URL(request.url);
  const status = url.searchParams.get("status") ?? "open";
  const q = (url.searchParams.get("q") ?? "").trim();
  const page = Math.max(1, Number(url.searchParams.get("page") ?? 1) || 1);

  const where: Prisma.BuylistSubmissionWhereInput = { shop };
  if (status === "open") where.status = { in: ["SUBMITTED", "APPROVED", "RECEIVED", "PAYING"] };
  else if (status) where.status = status;
  if (q) {
    const n = Number(q.replace("#", ""));
    where.OR = [
      { customerName: { contains: q, mode: "insensitive" } },
      { customerEmail: { contains: q, mode: "insensitive" } },
      ...(Number.isInteger(n) && n > 0 ? [{ number: n }] : []),
    ];
  }
  const showDone = url.searchParams.get("requests") === "all";
  const [subs, total, counts, settings, lines, configs, hotCount, requests] = await Promise.all([
    prisma.buylistSubmission.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      include: { _count: { select: { items: true } } },
    }),
    prisma.buylistSubmission.count({ where }),
    prisma.buylistSubmission.groupBy({ by: ["status"], where: { shop }, _count: true }),
    getBuylistSettings(shop),
    prisma.productLine.findMany({ where: { shop, game: { in: ["POKEMON", "ONE_PIECE"] } }, orderBy: { priority: "asc" } }),
    prisma.buylistLineConfig.findMany({ where: { shop } }),
    prisma.buylistHotlistItem.count({ where: { shop } }),
    prisma.buylistRequest.findMany({ where: { shop, ...(showDone ? {} : { status: "OPEN" }) }, orderBy: { createdAt: "desc" }, take: 50 }),
  ]);
  const handle = shop.replace(".myshopify.com", "");
  return {
    filters: { status, q },
    page,
    total,
    hasNext: page * PAGE_SIZE < total,
    counts: Object.fromEntries(counts.map((c) => [c.status, c._count])) as Record<string, number>,
    open: settings.open,
    hotCount,
    showDone,
    requestsEnabled: settings.requestsEnabled,
    requests: requests.map((r) => ({ id: r.id, name: r.name, email: r.email, cards: r.cards, notes: r.notes, status: r.status, createdAt: r.createdAt })),
    standaloneUrl: `${(process.env.SHOPIFY_APP_URL ?? "").replace(/\/$/, "")}/buylist/${handle}`,
    lines: lines.map((l) => ({
      id: l.id,
      name: l.name,
      game: GAME_LABELS[l.game] ?? l.game,
      kind: l.kind,
      enabled: !!configs.find((c) => c.productLineId === l.id)?.enabled,
    })),
    subs: subs.map((s) => ({
      id: s.id,
      number: s.number,
      customerName: s.customerName,
      customerEmail: s.customerEmail,
      status: s.status,
      paymentLabel: submissionSummary(s).label,
      total: submissionSummary(s).total,
      items: s._count.items,
      createdAt: s.createdAt,
    })),
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop } = await requireAdmin(request);
  const form = await request.formData();
  const id = String(form.get("requestId") ?? "");
  const status = form.get("intent") === "reopen" ? "OPEN" : "DONE";
  await prisma.buylistRequest.updateMany({ where: { id, shop }, data: { status } });
  return { ok: true };
};

const off = (b: boolean) => (b ? { disabled: true } : {});

export default function Buylist() {
  const data = useLoaderData<typeof loader>();
  const [params, setParams] = useSearchParams();
  const goPage = (page: number) => {
    const p = new URLSearchParams(params);
    p.set("page", String(page));
    setParams(p);
  };
  const noLines = !data.lines.some((l) => l.enabled);
  const busy = useNavigation().state === "submitting";

  return (
    <s-page heading="Buylist" inlineSize="large">
      <s-button slot="primary-action" href="/app/buylist/settings">
        Settings
      </s-button>
      <s-button slot="secondary-actions" href="/app/buylist/hotlist">
        Hot list ({data.hotCount})
      </s-button>

      {!data.open && <s-banner tone="warning">The buylist is closed: customers see your “closed” message. Open it in Settings.</s-banner>}
      {noLines && (
        <s-banner tone="warning">
          No product line buys cards yet. Turn the buylist on for a line below{data.lines.length ? "" : " (create product lines first, in Product lines)"}.
        </s-banner>
      )}

      <s-section heading="Where customers sell to you">
        <s-stack direction="block" gap="small-200">
          <s-paragraph>
            In your online store: <s-text type="strong">/apps/buylist</s-text> (add it to your menu in Online Store &gt; Navigation). Logged-in customers also see their trade-in history there.
          </s-paragraph>
          <s-paragraph>
            Standalone page (no theme, works even without the store): <s-link href={data.standaloneUrl} target="_blank">{data.standaloneUrl}</s-link>
          </s-paragraph>
        </s-stack>
      </s-section>

      {(data.requests.length > 0 || data.showDone) && (
        <s-section heading={`“Can’t find my card” requests (${data.requests.length})`}>
          <s-stack direction="block" gap="base">
            {data.requests.map((r) => (
              <s-box key={r.id} padding="base" border="base" borderRadius="base">
                <s-stack direction="block" gap="small-200">
                  <s-stack direction="inline" gap="base" alignItems="center">
                    <s-text type="strong">{r.name}</s-text>
                    <s-link href={`mailto:${r.email}`}>{r.email}</s-link>
                    <s-text color="subdued">{formatDateTime(r.createdAt)}</s-text>
                    {r.status === "DONE" && <s-badge>Done</s-badge>}
                  </s-stack>
                  <pre style={{ whiteSpace: "pre-wrap", fontFamily: "inherit", margin: 0 }}>{r.cards}</pre>
                  {r.notes && <s-text color="subdued">{r.notes}</s-text>}
                  <Form method="post">
                    <input type="hidden" name="requestId" value={r.id} />
                    <input type="hidden" name="intent" value={r.status === "DONE" ? "reopen" : "done"} />
                    <s-button type="submit" variant="tertiary" {...off(busy)}>
                      {r.status === "DONE" ? "Reopen" : "Mark as done"}
                    </s-button>
                  </Form>
                </s-stack>
              </s-box>
            ))}
            <s-link href={data.showDone ? "/app/buylist" : "/app/buylist?requests=all"}>{data.showDone ? "Hide done requests" : "Show done requests"}</s-link>
          </s-stack>
        </s-section>
      )}

      <s-section heading="Product lines">
        {data.lines.length === 0 ? (
          <s-paragraph>
            No Pokémon or One Piece product lines yet. <s-link href="/app/product-lines">Create them</s-link>, then set what you pay here.
          </s-paragraph>
        ) : (
          <s-table>
            <s-table-header-row>
              <s-table-header listSlot="primary">Line</s-table-header>
              <s-table-header>Game</s-table-header>
              <s-table-header>Buying</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {data.lines.map((l) => (
                <s-table-row key={l.id}>
                  <s-table-cell>
                    <s-link href={`/app/buylist/lines/${l.id}`}>{l.name}</s-link>
                  </s-table-cell>
                  <s-table-cell>
                    {l.game} · {l.kind === "SEALED" ? "Sealed" : "Singles"}
                  </s-table-cell>
                  <s-table-cell>
                    <s-badge tone={l.enabled ? "success" : "neutral"}>{l.enabled ? "On" : "Off"}</s-badge>
                  </s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        )}
      </s-section>

      <s-section>
        <Form method="get">
          <s-grid gridTemplateColumns="2fr 1fr auto" gap="base" alignItems="end">
            <s-search-field label="Customer, email or #" name="q" value={data.filters.q} />
            <s-select label="Status" name="status" value={data.filters.status}>
              {FILTERS.map((f) => (
                <s-option key={f.value} value={f.value}>
                  {f.label}
                  {f.value && f.value !== "open" && data.counts[f.value] ? ` (${data.counts[f.value]})` : ""}
                </s-option>
              ))}
            </s-select>
            <s-button type="submit">Filter</s-button>
          </s-grid>
        </Form>
      </s-section>

      <s-section padding="none" heading={`${data.total} trade-ins`}>
        <s-table>
          <s-table-header-row>
            <s-table-header listSlot="primary">#</s-table-header>
            <s-table-header>Customer</s-table-header>
            <s-table-header>Status</s-table-header>
            <s-table-header format="numeric">Cards</s-table-header>
            <s-table-header format="numeric">Total</s-table-header>
            <s-table-header>Payment</s-table-header>
            <s-table-header>Submitted</s-table-header>
          </s-table-header-row>
          <s-table-body>
            {data.subs.map((s) => (
              <s-table-row key={s.id}>
                <s-table-cell>
                  <s-link href={`/app/buylist/${s.id}`}>#{s.number}</s-link>
                </s-table-cell>
                <s-table-cell>
                  {s.customerName}
                  <s-text color="subdued"> {s.customerEmail}</s-text>
                </s-table-cell>
                <s-table-cell>
                  <s-badge tone={TONE[s.status] ?? "neutral"}>{STATUS_LABELS[s.status] ?? s.status}</s-badge>
                </s-table-cell>
                <s-table-cell>{s.items}</s-table-cell>
                <s-table-cell>{formatMoney(s.total)}</s-table-cell>
                <s-table-cell>{s.paymentLabel}</s-table-cell>
                <s-table-cell>{formatDateTime(s.createdAt)}</s-table-cell>
              </s-table-row>
            ))}
          </s-table-body>
        </s-table>
      </s-section>

      <s-section>
        <s-stack direction="inline" gap="small-200" justifyContent="end">
          <s-button {...off(data.page <= 1)} onClick={() => goPage(data.page - 1)}>
            Previous
          </s-button>
          <s-button {...off(!data.hasNext)} onClick={() => goPage(data.page + 1)}>
            Next
          </s-button>
        </s-stack>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);

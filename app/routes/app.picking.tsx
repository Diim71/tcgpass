import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { requireAdmin } from "../lib/admin.server";
import { buildPickList, cardInfo, openOrders, type PickOrder } from "../lib/picking.server";
import { formatDateTime } from "../lib/format";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, shop } = await requireAdmin(request);
  const url = new URL(request.url);
  const chosen = url.searchParams.getAll("o");
  let orders: PickOrder[] = [];
  let error: string | null = null;
  try {
    orders = await openOrders(admin);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    error = /access denied|read_orders|scope/i.test(message)
      ? "TCGPass can't read orders yet. Release the new app version (it asks for the orders permission), then open TCGPass again to accept it."
      : message;
  }
  const selected = chosen.length ? orders.filter((o) => chosen.includes(o.id.split("/").pop()!)) : orders;
  const info = await cardInfo(shop, [...new Set(selected.flatMap((o) => o.lines.map((l) => l.variantId).filter((v): v is string => !!v)))]);
  return {
    error,
    orders: orders.map((o) => ({
      id: o.id.split("/").pop()!,
      name: o.name,
      createdAt: o.createdAt,
      customer: o.customer,
      items: o.lines.reduce((n, l) => n + l.quantity, 0),
      selected: selected.includes(o),
    })),
    list: buildPickList(selected, info),
  };
};

export default function Picking() {
  const { error, orders, list } = useLoaderData<typeof loader>();
  return (
    <s-page heading="Picking sheets">
      <s-button slot="primary-action" onClick={() => window.print()}>
        Print
      </s-button>
      <style>{`@media print { .no-print { display: none !important; } }`}</style>
      {error && <s-banner tone="critical">{error}</s-banner>}

      <div className="no-print">
        <s-section heading={`Open orders to pick (${orders.length})`}>
          {!orders.length && !error && <s-paragraph>Nothing to pick: every open order is fulfilled.</s-paragraph>}
          {!!orders.length && (
            <Form method="get">
              <s-stack gap="base">
                <s-table>
                  <s-table-header-row>
                    <s-table-header listSlot="primary">Order</s-table-header>
                    <s-table-header>Customer</s-table-header>
                    <s-table-header>Placed</s-table-header>
                    <s-table-header format="numeric">Items to pick</s-table-header>
                  </s-table-header-row>
                  <s-table-body>
                    {orders.map((o) => (
                      <s-table-row key={o.id}>
                        <s-table-cell>
                          <s-checkbox name="o" value={o.id} label={o.name} {...(o.selected ? { checked: true } : {})} />
                        </s-table-cell>
                        <s-table-cell>{o.customer || "—"}</s-table-cell>
                        <s-table-cell>{formatDateTime(o.createdAt)}</s-table-cell>
                        <s-table-cell>{o.items}</s-table-cell>
                      </s-table-row>
                    ))}
                  </s-table-body>
                </s-table>
                <s-stack direction="inline" gap="base">
                  <s-button type="submit" variant="primary">
                    Make the pick list for the checked orders
                  </s-button>
                  <s-link href="/app/picking">All orders</s-link>
                </s-stack>
              </s-stack>
            </Form>
          )}
        </s-section>
      </div>

      <s-section heading={`Pick list: ${list.orderCount} orders, ${list.cardCount} cards`}>
        {!list.sets.length && !list.other.length && <s-paragraph>No items.</s-paragraph>}
        {list.sets.map((set) => (
          <s-box key={set.setId} paddingBlockEnd="base">
            <s-heading>
              {set.setName}
              {set.setCode ? ` (${set.setCode})` : ""} · {set.game}
            </s-heading>
            <s-table>
              <s-table-header-row>
                <s-table-header>#</s-table-header>
                <s-table-header listSlot="primary">Card</s-table-header>
                <s-table-header>Condition</s-table-header>
                <s-table-header format="numeric">Qty</s-table-header>
                <s-table-header>Orders</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {set.rows.map((r) => (
                  <s-table-row key={r.key}>
                    <s-table-cell>{r.number ?? "—"}</s-table-cell>
                    <s-table-cell>
                      {r.name}
                      {r.finish ? ` · ${r.finish}` : ""}
                    </s-table-cell>
                    <s-table-cell>{r.condition}</s-table-cell>
                    <s-table-cell>{r.quantity}</s-table-cell>
                    <s-table-cell>{r.orders.join(", ")}</s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
          </s-box>
        ))}
        {!!list.other.length && (
          <s-box>
            <s-heading>Other items</s-heading>
            <s-table>
              <s-table-header-row>
                <s-table-header listSlot="primary">Item</s-table-header>
                <s-table-header>SKU</s-table-header>
                <s-table-header format="numeric">Qty</s-table-header>
                <s-table-header>Orders</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {list.other.map((r) => (
                  <s-table-row key={r.key}>
                    <s-table-cell>
                      {r.title}
                      {r.variantTitle && r.variantTitle !== "Default Title" ? ` · ${r.variantTitle}` : ""}
                    </s-table-cell>
                    <s-table-cell>{r.sku || "—"}</s-table-cell>
                    <s-table-cell>{r.quantity}</s-table-cell>
                    <s-table-cell>{r.orders.join(", ")}</s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
          </s-box>
        )}
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);

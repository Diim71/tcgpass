// Picking sheets: what to pull for open online orders, with singles grouped by
// set and sorted by collector number, the way they sit in the binders.
import prisma from "../db.server";
import { finishLabel, GAME_LABELS } from "./catalog/templates";
import { gql, type AdminClient } from "./sync.server";

const OPEN_ORDERS = `#graphql
  query PickingOrders($q: String!, $after: String) {
    orders(first: 50, after: $after, query: $q, sortKey: CREATED_AT) {
      nodes {
        id
        name
        createdAt
        displayFulfillmentStatus
        customer { displayName }
        shippingAddress { name }
        lineItems(first: 100) {
          nodes { id title variantTitle sku unfulfilledQuantity variant { id } }
        }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

export interface PickOrder {
  id: string;
  name: string;
  createdAt: string;
  customer: string;
  status: string;
  lines: { title: string; variantTitle: string | null; sku: string | null; quantity: number; variantId: string | null }[];
}

/** Open orders that still have something to ship or hand over (up to 250). */
export async function openOrders(admin: AdminClient): Promise<PickOrder[]> {
  const out: PickOrder[] = [];
  let after: string | null = null;
  for (let page = 0; page < 5; page++) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const data: any = await gql(admin, OPEN_ORDERS, { q: "status:open AND (fulfillment_status:unfulfilled OR fulfillment_status:partial)", after });
    for (const o of data.orders.nodes) {
      const lines = (o.lineItems.nodes as { title: string; variantTitle: string | null; sku: string | null; unfulfilledQuantity: number; variant: { id: string } | null }[])
        .filter((l) => l.unfulfilledQuantity > 0)
        .map((l) => ({ title: l.title, variantTitle: l.variantTitle, sku: l.sku, quantity: l.unfulfilledQuantity, variantId: l.variant?.id ?? null }));
      if (!lines.length) continue;
      out.push({
        id: o.id,
        name: o.name,
        createdAt: o.createdAt,
        customer: o.customer?.displayName ?? o.shippingAddress?.name ?? "",
        status: o.displayFulfillmentStatus,
        lines,
      });
    }
    if (!data.orders.pageInfo.hasNextPage) break;
    after = data.orders.pageInfo.endCursor;
  }
  return out;
}

export interface CardInfo {
  setId: number;
  setName: string;
  setCode: string | null;
  setDate: string | null;
  game: string;
  name: string;
  number: string | null;
  condition: string;
  finish: string;
}

/** Catalog details for the variants the app knows as cards. */
export async function cardInfo(shop: string, variantIds: string[]): Promise<Map<string, CardInfo>> {
  if (!variantIds.length) return new Map();
  const links = await prisma.catalogLink.findMany({ where: { shop, variantId: { in: variantIds } } });
  const cards = await prisma.catalogCard.findMany({
    where: { id: { in: links.map((l) => l.cardId) } },
    select: { id: true, name: true, number: true, game: true, isSealed: true, set: { select: { id: true, name: true, code: true, publishedOn: true } } },
  });
  const byId = new Map(cards.map((c) => [c.id, c]));
  const out = new Map<string, CardInfo>();
  for (const l of links) {
    const c = byId.get(l.cardId);
    if (!c || c.isSealed || !l.variantId) continue;
    out.set(l.variantId, {
      setId: c.set.id,
      setName: c.set.name,
      setCode: c.set.code,
      setDate: c.set.publishedOn?.toISOString() ?? null,
      game: GAME_LABELS[c.game] ?? c.game,
      name: c.name,
      number: c.number,
      condition: l.condition,
      finish: finishLabel(l.finish),
    });
  }
  return out;
}

export interface PickRow {
  key: string;
  number: string | null;
  name: string;
  condition: string;
  finish: string;
  quantity: number;
  orders: string[];
}

export interface PickList {
  orderCount: number;
  cardCount: number;
  sets: { setId: number; setName: string; setCode: string | null; game: string; rows: PickRow[] }[];
  other: { key: string; title: string; variantTitle: string | null; sku: string | null; quantity: number; orders: string[] }[];
}

const byNumber = (a: string | null, b: string | null) =>
  (a ?? "").localeCompare(b ?? "", undefined, { numeric: true, sensitivity: "base" });

/** One combined pick list for the chosen orders. */
export function buildPickList(orders: PickOrder[], info: Map<string, CardInfo>): PickList {
  const sets = new Map<number, PickList["sets"][number] & { date: string | null }>();
  const other = new Map<string, PickList["other"][number]>();
  let cardCount = 0;
  for (const o of orders) {
    for (const l of o.lines) {
      const c = l.variantId ? info.get(l.variantId) : undefined;
      if (!c) {
        const key = l.variantId ?? `${l.title}|${l.variantTitle ?? ""}`;
        const row = other.get(key) ?? { key, title: l.title, variantTitle: l.variantTitle, sku: l.sku, quantity: 0, orders: [] };
        row.quantity += l.quantity;
        if (!row.orders.includes(o.name)) row.orders.push(o.name);
        other.set(key, row);
        continue;
      }
      cardCount += l.quantity;
      const set = sets.get(c.setId) ?? { setId: c.setId, setName: c.setName, setCode: c.setCode, game: c.game, rows: [], date: c.setDate };
      sets.set(c.setId, set);
      const key = l.variantId!;
      let row = set.rows.find((r) => r.key === key);
      if (!row) {
        row = { key, number: c.number, name: c.name, condition: c.condition, finish: c.finish, quantity: 0, orders: [] };
        set.rows.push(row);
      }
      row.quantity += l.quantity;
      if (!row.orders.includes(o.name)) row.orders.push(o.name);
    }
  }
  const sorted = [...sets.values()]
    .sort((a, b) => a.game.localeCompare(b.game) || (b.date ?? "").localeCompare(a.date ?? "") || a.setName.localeCompare(b.setName))
    .map((s) => ({ setId: s.setId, setName: s.setName, setCode: s.setCode, game: s.game, rows: s.rows.sort((a, b) => byNumber(a.number, b.number) || a.name.localeCompare(b.name) || a.condition.localeCompare(b.condition)) }));
  return {
    orderCount: orders.length,
    cardCount,
    sets: sorted,
    other: [...other.values()].sort((a, b) => a.title.localeCompare(b.title)),
  };
}

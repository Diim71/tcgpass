// Shopify POS: card lookup (store price, stock and buylist offer), customer
// summary (store credit and trade-ins) and trade-ins taken at the counter.
import prisma from "../db.server";
import { usdToStoreRate } from "./fx.server";
import { normalizeSearch } from "./catalog/tcgcsv.server";
import { CONDITIONS, finishLabel, GAME_LABELS } from "./catalog/templates";
import { isGradedListing } from "./pricing/eligibility";
import { gql, type AdminClient } from "./sync.server";
import { getBuylistSettings, loadOfferEnv, newToken, nextSubmissionNumber, offerFor } from "./buylist/buylist.server";
import { submissionSummary, submissionTotals } from "./buylist/offers";
import { STATUS_LABELS } from "./buylist/settings";
import { addToInventory, payout } from "./buylist/submissions.server";

const CARD_INCLUDE = { set: { select: { name: true, code: true } }, printings: true } as const;
const cents = (n: number) => Math.round(n * 100) / 100;

export interface PosCondition {
  condition: string; // "" for sealed
  price: number | null; // the store's price, when it sells this card
  stock: number;
  variantId: string | null;
  cash: number | null; // buylist offer, null when the store doesn't buy it
  credit: number | null;
}

export interface PosCard {
  id: number;
  name: string;
  number: string | null;
  setName: string;
  setCode: string | null;
  game: string;
  imageUrl: string | null;
  printings: { finish: string; finishLabel: string; market: number | null; conditions: PosCondition[] }[];
}

/** Catalog cards matching a search, with the store's price, stock and buylist offer for each version. */
export async function posSearch(shop: string, q: string, limit = 20): Promise<PosCard[]> {
  const words = normalizeSearch(q).split(" ").filter(Boolean);
  if (!words.length) return [];
  const cards = await prisma.catalogCard.findMany({
    where: { game: { in: ["POKEMON", "ONE_PIECE"] }, AND: words.map((w) => ({ searchText: { contains: w } })) },
    include: CARD_INCLUDE,
    orderBy: [{ releasedOn: "desc" }, { setId: "desc" }, { id: "asc" }],
    take: limit,
  });
  if (!cards.length) return [];
  const ids = cards.map((c) => c.id);
  const [env, rate, links] = await Promise.all([
    loadOfferEnv(shop, ids),
    usdToStoreRate(),
    prisma.catalogLink.findMany({ where: { shop, cardId: { in: ids }, variantId: { not: null } } }),
  ]);
  const variants = await prisma.variant.findMany({
    where: { id: { in: links.map((l) => l.variantId!) } },
    select: { id: true, price: true, inventoryQuantity: true, product: { select: { title: true, tags: true, productType: true, status: true } } },
  });
  // Graded copies have their own listing and price: lookups are for raw cards.
  const byVariant = new Map(variants.filter((v) => !isGradedListing(v.product)).map((v) => [v.id, v]));
  const linkOf = new Map(links.map((l) => [`${l.cardId}|${l.finish}|${l.condition}`, l]));

  return cards.map((c) => ({
    id: c.id,
    name: c.name,
    number: c.number,
    setName: c.set.name,
    setCode: c.set.code,
    game: GAME_LABELS[c.game] ?? c.game,
    imageUrl: c.imageUrl?.replace("_in_1000x1000", "_200w") ?? null,
    printings: c.printings.map((p) => ({
      finish: p.finish,
      finishLabel: finishLabel(p.finish) || "Normal",
      market: p.marketPrice === null ? null : cents(Number(p.marketPrice) * rate),
      conditions: (c.isSealed ? [""] : [...CONDITIONS]).map((condition) => {
        const link = linkOf.get(`${c.id}|${p.finish}|${condition}`);
        const v = link?.variantId ? byVariant.get(link.variantId) : undefined;
        const offer = offerFor(env, c, p.finish, condition);
        return {
          condition,
          price: v ? Number(v.price) : null,
          stock: v?.inventoryQuantity ?? 0,
          variantId: v?.id ?? null,
          cash: "reject" in offer ? null : offer.cash,
          credit: "reject" in offer ? null : offer.credit,
        };
      }),
    })),
  }));
}

// ---------------------------------------------------------------------------
// Customer
// ---------------------------------------------------------------------------

export const customerGid = (id: string | number) => (String(id).startsWith("gid://") ? String(id) : `gid://shopify/Customer/${id}`);

const CUSTOMER = `#graphql
  query PosCustomer($id: ID!) {
    customer(id: $id) {
      id
      displayName
      email
      phone
      storeCreditAccounts(first: 5) { nodes { id balance { amount currencyCode } } }
    }
  }`;

export interface PosCustomer {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  credit: { amount: number; currency: string }[];
  submissions: { id: string; number: number; status: string; statusLabel: string; total: number; label: string; count: number; createdAt: string }[];
}

/** A customer's store credit balance and their trade-ins. */
export async function customerSummary(admin: AdminClient, shop: string, id: string | number): Promise<PosCustomer | null> {
  const gid = customerGid(id);
  const data = await gql(admin, CUSTOMER, { id: gid });
  const c = data.customer;
  if (!c) return null;
  const email = (c.email as string | null)?.toLowerCase() ?? null;
  const rows = await prisma.buylistSubmission.findMany({
    where: { shop, OR: [{ customerId: gid }, ...(email ? [{ customerEmail: email }] : [])] },
    orderBy: { createdAt: "desc" },
    take: 15,
    include: { _count: { select: { items: true } } },
  });
  return {
    id: gid,
    name: c.displayName,
    email,
    phone: c.phone ?? null,
    credit: (c.storeCreditAccounts?.nodes ?? []).map((a: { balance: { amount: string; currencyCode: string } }) => ({
      amount: Number(a.balance.amount),
      currency: a.balance.currencyCode,
    })),
    submissions: rows.map((s) => {
      const sum = submissionSummary(s);
      return {
        id: s.id,
        number: s.number,
        status: s.status,
        statusLabel: STATUS_LABELS[s.status] ?? s.status,
        total: sum.total,
        label: sum.label,
        count: s._count.items,
        createdAt: s.createdAt.toISOString(),
      };
    }),
  };
}

// ---------------------------------------------------------------------------
// Trade-in at the counter
// ---------------------------------------------------------------------------

export interface IntakeItem {
  cardId: number;
  finish: string;
  condition: string;
  quantity: number;
  /** Staff can change the offer at the counter; otherwise the buylist offer is used. */
  cash?: number | null;
  credit?: number | null;
}

export interface IntakeInput {
  customerId?: string | number | null;
  customerName?: string;
  customerEmail?: string;
  customerPhone?: string;
  items: IntakeItem[];
  paymentTypeId: string;
  creditShare?: number | null;
  notes?: string;
  /** Pay now: store credit is issued in Shopify; cash is recorded as paid from the till. */
  pay: boolean;
  cashMethod?: string;
  /** Add the cards to inventory at this location (GID or numeric id). */
  locationId?: string | number | null;
}

export type IntakeResult =
  | { ok: true; id: string; number: number; status: string; total: number; label: string; warnings: string[] }
  | { ok: false; errors: string[] };

const locationGid = (id: string | number) => (String(id).startsWith("gid://") ? String(id) : `gid://shopify/Location/${id}`);

/**
 * Records a trade-in taken at the counter. The cards are in hand, so the
 * submission starts as received; it can then be paid and put in stock right away.
 */
export async function posIntake(admin: AdminClient | null, shop: string, input: IntakeInput, actor: string): Promise<IntakeResult> {
  const settings = await getBuylistSettings(shop);
  const errors: string[] = [];
  const items = (input.items ?? []).filter((i) => i && i.quantity > 0);
  if (!items.length) errors.push("Add at least one card.");
  const payment = settings.paymentTypes.find((p) => p.id === input.paymentTypeId && p.enabled);
  if (!payment) errors.push("Choose how the customer is paid.");

  let customerId = input.customerId ? customerGid(input.customerId) : null;
  let name = (input.customerName ?? "").trim();
  let email = (input.customerEmail ?? "").trim().toLowerCase();
  if (customerId && admin && (!name || !email)) {
    const c = (await gql(admin, CUSTOMER, { id: customerId })).customer;
    if (!c) customerId = null;
    else {
      name ||= c.displayName ?? "";
      email ||= (c.email ?? "").toLowerCase();
    }
  }
  if (!name) name = "Walk-in customer";
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.push("The email address isn't valid.");
  if (payment?.kind === "CREDIT" && !customerId && !email) errors.push("Store credit needs a customer: pick one in POS or enter an email.");

  let creditShare: number | null = null;
  if (input.creditShare !== null && input.creditShare !== undefined && input.creditShare > 0 && input.creditShare < 100) {
    if (payment?.kind !== "CREDIT") errors.push("A credit/cash split needs a store credit payment type.");
    else creditShare = Math.round(input.creditShare);
  }

  const cards = await prisma.catalogCard.findMany({
    where: { id: { in: items.map((i) => i.cardId) } },
    include: { set: { select: { name: true } }, printings: true },
  });
  const env = await loadOfferEnv(shop, cards.map((c) => c.id));
  const lines = [];
  for (const [index, i] of items.entries()) {
    const card = cards.find((c) => c.id === i.cardId);
    if (!card || !card.printings.some((p) => p.finish === i.finish)) {
      errors.push(`Card ${i.cardId} wasn't found.`);
      continue;
    }
    const offer = offerFor(env, card, i.finish, card.isSealed ? "" : i.condition);
    const cash = i.cash ?? ("reject" in offer ? null : offer.cash);
    const credit = i.credit ?? ("reject" in offer ? null : offer.credit);
    if (cash === null || credit === null || cash < 0 || credit < 0) {
      errors.push(`${card.name}: the store doesn't buy this card, enter an offer.`);
      continue;
    }
    const printing = card.printings.find((p) => p.finish === i.finish)!;
    lines.push({
      cardId: card.id,
      finish: i.finish,
      condition: card.isSealed ? "" : i.condition,
      name: card.name,
      setName: card.set.name,
      number: card.number,
      imageUrl: card.imageUrl,
      quantity: Math.round(i.quantity),
      cashOffer: cents(cash),
      creditOffer: cents(credit),
      retailPrice: printing.marketPrice === null ? null : cents(Number(printing.marketPrice) * env.rate),
      productLineId: "reject" in offer ? null : (offer.lineId ?? null),
      position: index,
      changed: i.cash != null || i.credit != null,
    });
  }
  if (errors.length) return { ok: false, errors };

  const cashTotal = cents(lines.reduce((n, l) => n + l.cashOffer * l.quantity, 0));
  const creditTotal = cents(lines.reduce((n, l) => n + l.creditOffer * l.quantity, 0));
  let submission: { id: string; number: number } | null = null;
  for (let attempt = 0; attempt < 5 && !submission; attempt++) {
    try {
      submission = await prisma.buylistSubmission.create({
        data: {
          shop,
          number: await nextSubmissionNumber(shop),
          token: newToken(),
          status: "RECEIVED",
          receivedAt: new Date(),
          customerId,
          customerName: name,
          customerEmail: email,
          customerPhone: input.customerPhone?.trim() || null,
          paymentTypeId: payment!.id,
          paymentLabel: payment!.label,
          paymentKind: payment!.kind,
          creditShare,
          dropOffLabel: "In store (POS)",
          staffNotes: input.notes?.trim() || null,
          cashTotal,
          creditTotal,
          items: { create: lines.map((l) => ({ ...l, changed: undefined })) },
          events: {
            create: {
              actor,
              type: "RECEIVED",
              message: `Taken at the counter: ${lines.reduce((n, l) => n + l.quantity, 0)} cards, ${cashTotal.toFixed(2)} $ cash or ${creditTotal.toFixed(2)} $ credit, ${payment!.label}${creditShare !== null ? ` (${creditShare}% credit)` : ""}${lines.some((l) => l.changed) ? "; some offers changed by staff" : ""}`,
            },
          },
        },
        select: { id: true, number: true },
      });
    } catch (err) {
      if ((err as { code?: string }).code !== "P2002") throw err;
    }
  }
  if (!submission) return { ok: false, errors: ["Please try again."] };

  const warnings: string[] = [];
  if (input.locationId && admin) {
    try {
      await addToInventory(admin, shop, submission.id, locationGid(input.locationId), actor);
    } catch (err) {
      warnings.push(`Not added to inventory: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (input.pay && admin) {
    const t = submissionTotals({ paymentKind: payment!.kind, cashTotal, creditTotal, creditShare });
    try {
      await payout(
        admin,
        shop,
        submission.id,
        payment!.kind === "CREDIT"
          ? { amount: t.credit, cashAmount: t.cash, method: input.cashMethod || "Cash", notifyCustomer: true }
          : { amount: t.total, method: input.cashMethod || payment!.label },
        actor,
      );
    } catch (err) {
      warnings.push(`Not paid: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const final = await prisma.buylistSubmission.findUniqueOrThrow({ where: { id: submission.id } });
  const sum = submissionSummary(final);
  return { ok: true, id: final.id, number: final.number, status: STATUS_LABELS[final.status] ?? final.status, total: sum.total, label: sum.label, warnings };
}

/** What the POS needs to start a trade-in: payment types, split options, locations. */
export async function posConfig(shop: string) {
  const settings = await getBuylistSettings(shop);
  return {
    paymentTypes: settings.paymentTypes.filter((p) => p.enabled).map((p) => ({ id: p.id, label: p.label, kind: p.kind })),
    allowSplit: settings.allowSplit,
    splitOptions: settings.splitOptions,
    conditions: [...CONDITIONS],
  };
}

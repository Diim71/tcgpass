// Staff actions on buylist submissions: edit, approve/reject, receive, pay
// (Shopify store credit or a recorded cash payout) and add cards to inventory.
import type { Prisma } from "@prisma/client";
import prisma from "../../db.server";
import { gql, type AdminClient } from "../sync.server";
import { createProducts } from "../catalog/create.server";
import { lineTotal, unitCostPaid, weightedCost } from "./offers";
import { getBuylistSettings, loadOfferEnv, offerFor } from "./buylist.server";
import { sendBuylistEmail } from "./email.server";
import type { EmailEvent } from "./settings";

export { STATUS_LABELS } from "./settings";

const cents = (v: number) => Math.round(v * 100) / 100;

async function event(submissionId: string, actor: string, type: string, message: string, data?: Prisma.InputJsonValue) {
  await prisma.buylistEvent.create({ data: { submissionId, actor, type, message, data } });
}

const nameCache = new Map<string, { name: string; at: number }>();

/** The store's name, for emails and the standalone page (cached for an hour). */
export async function storeName(admin: AdminClient | null, shop: string): Promise<string> {
  const cached = nameCache.get(shop);
  if (cached && Date.now() - cached.at < 3600_000) return cached.name;
  try {
    const client = admin ?? (await (await import("../../shopify.server")).unauthenticated.admin(shop)).admin;
    const d = await gql(client, `{ shop { name } }`);
    nameCache.set(shop, { name: d.shop.name as string, at: Date.now() });
    return d.shop.name as string;
  } catch {
    return shop.replace(".myshopify.com", "");
  }
}

export async function notify(admin: AdminClient | null, shop: string, submissionId: string, emailEvent: EmailEvent) {
  const settings = await getBuylistSettings(shop);
  await sendBuylistEmail(submissionId, emailEvent, settings, await storeName(admin, shop));
}

export async function getSubmission(shop: string, id: string) {
  const s = await prisma.buylistSubmission.findFirst({
    where: { shop, id },
    include: { items: { orderBy: { position: "asc" } }, events: { orderBy: { createdAt: "asc" } } },
  });
  if (!s) throw new Response("Submission not found", { status: 404 });
  return s;
}

/** Recomputes the totals from the items (accepted quantities and offers). */
export async function recalcTotals(submissionId: string) {
  const items = await prisma.buylistItem.findMany({ where: { submissionId } });
  const t = (kind: string) =>
    cents(items.reduce((s, i) => s + lineTotal({ cashOffer: Number(i.cashOffer), creditOffer: Number(i.creditOffer), quantity: i.quantity, acceptedQty: i.acceptedQty }, kind), 0));
  await prisma.buylistSubmission.update({ where: { id: submissionId }, data: { cashTotal: t("CASH"), creditTotal: t("CREDIT") } });
}

export interface ItemEdit {
  id: string;
  acceptedQty: number;
  condition: string;
  cashOffer: number;
  creditOffer: number;
}

const EDITABLE = ["SUBMITTED", "APPROVED", "RECEIVED"];

export async function editItems(shop: string, submissionId: string, edits: ItemEdit[], actor: string) {
  const s = await getSubmission(shop, submissionId);
  if (!EDITABLE.includes(s.status)) throw new Error("This submission can no longer be edited.");
  const changes: string[] = [];
  // Re-grading a card recalculates its offer, unless staff typed a price too.
  const regraded = edits.filter((e) => {
    const item = s.items.find((i) => i.id === e.id);
    return item && e.condition !== item.condition && cents(e.cashOffer) === Number(item.cashOffer) && cents(e.creditOffer) === Number(item.creditOffer);
  });
  if (regraded.length) {
    const ids = regraded.map((e) => s.items.find((i) => i.id === e.id)!.cardId);
    const [env, cards] = await Promise.all([
      loadOfferEnv(shop, ids),
      prisma.catalogCard.findMany({ where: { id: { in: ids } }, include: { set: { select: { name: true } }, printings: true } }),
    ]);
    for (const e of regraded) {
      const item = s.items.find((i) => i.id === e.id)!;
      const card = cards.find((c) => c.id === item.cardId);
      const r = card ? offerFor(env, card, item.finish, e.condition) : { reject: "NO_PRICE" as const };
      e.cashOffer = "reject" in r ? 0 : r.cash;
      e.creditOffer = "reject" in r ? 0 : r.credit;
    }
  }
  for (const e of edits) {
    const item = s.items.find((i) => i.id === e.id);
    if (!item) continue;
    const acceptedQty = Math.max(0, Math.min(item.quantity, Math.round(e.acceptedQty)));
    const diff: string[] = [];
    if (acceptedQty !== (item.acceptedQty ?? item.quantity)) diff.push(`qty ${item.acceptedQty ?? item.quantity} → ${acceptedQty}`);
    if (e.condition !== item.condition) diff.push(`condition ${item.condition} → ${e.condition}`);
    if (cents(e.cashOffer) !== Number(item.cashOffer)) diff.push(`cash ${Number(item.cashOffer).toFixed(2)} → ${e.cashOffer.toFixed(2)}`);
    if (cents(e.creditOffer) !== Number(item.creditOffer)) diff.push(`credit ${Number(item.creditOffer).toFixed(2)} → ${e.creditOffer.toFixed(2)}`);
    if (!diff.length) continue;
    await prisma.buylistItem.update({
      where: { id: item.id },
      data: { acceptedQty, condition: e.condition, cashOffer: Math.max(0, cents(e.cashOffer)), creditOffer: Math.max(0, cents(e.creditOffer)) },
    });
    changes.push(`${item.name}: ${diff.join(", ")}`);
  }
  if (changes.length) {
    await recalcTotals(submissionId);
    await event(submissionId, actor, "EDITED", `Edited ${changes.length} cards`, { changes });
  }
  return changes.length;
}

export async function changePayment(shop: string, submissionId: string, paymentTypeId: string, detail: string, actor: string, creditShare: number | null = null) {
  const s = await getSubmission(shop, submissionId);
  if (!EDITABLE.includes(s.status)) throw new Error("The payment can no longer be changed.");
  const settings = await getBuylistSettings(shop);
  const p = settings.paymentTypes.find((x) => x.id === paymentTypeId);
  if (!p) throw new Error("Unknown payment type");
  await prisma.buylistSubmission.update({
    where: { id: submissionId },
    data: {
      paymentTypeId: p.id,
      paymentLabel: p.label,
      paymentKind: p.kind,
      paymentDetail: detail.trim() || null,
      creditShare: p.kind === "CREDIT" && creditShare !== null && creditShare > 0 && creditShare < 100 ? Math.round(creditShare) : null,
    },
  });
  const share = p.kind === "CREDIT" && creditShare && creditShare < 100 ? ` (${Math.round(creditShare)}% credit, rest cash)` : "";
  await event(submissionId, actor, "PAYMENT_CHANGED", `Payment changed from ${s.paymentLabel} to ${p.label}${share}`);
}

const TRANSITIONS: Record<string, { from: string[]; to: string; email?: EmailEvent; message: string; stamp?: "approvedAt" | "receivedAt" }> = {
  approve: { from: ["SUBMITTED"], to: "APPROVED", email: "APPROVED", message: "Approved", stamp: "approvedAt" },
  reject: { from: ["SUBMITTED", "APPROVED", "RECEIVED"], to: "REJECTED", email: "REJECTED", message: "Rejected" },
  receive: { from: ["SUBMITTED", "APPROVED"], to: "RECEIVED", email: "RECEIVED", message: "Cards received", stamp: "receivedAt" },
  cancel: { from: ["SUBMITTED", "APPROVED", "RECEIVED"], to: "CANCELLED", message: "Cancelled" },
  reopen: { from: ["REJECTED", "CANCELLED"], to: "SUBMITTED", message: "Reopened" },
};

export async function transition(admin: AdminClient | null, shop: string, submissionId: string, action: string, actor: string, staffNotes?: string) {
  const t = TRANSITIONS[action];
  if (!t) throw new Error("Unknown action");
  const res = await prisma.buylistSubmission.updateMany({
    where: { id: submissionId, shop, status: { in: t.from } },
    data: { status: t.to, ...(t.stamp ? { [t.stamp]: new Date() } : {}), ...(staffNotes !== undefined ? { staffNotes: staffNotes || null } : {}) },
  });
  if (res.count === 0) throw new Error("This submission isn't in a state where that can be done (it may have changed). Reload the page.");
  await event(submissionId, actor, t.to, t.message);
  if (t.email) await notify(admin, shop, submissionId, t.email);
}

// ---------------------------------------------------------------------------
// Payout
// ---------------------------------------------------------------------------

const FIND_CUSTOMER = `#graphql
  query FindCustomer($q: String!) { customers(first: 1, query: $q) { nodes { id displayName email } } }`;
const CREATE_CUSTOMER = `#graphql
  mutation CreateCustomer($input: CustomerInput!) {
    customerCreate(input: $input) { customer { id } userErrors { field message } }
  }`;
const CREDIT = `#graphql
  mutation Credit($id: ID!, $input: StoreCreditAccountCreditInput!) {
    storeCreditAccountCredit(id: $id, creditInput: $input) {
      storeCreditAccountTransaction { id amount { amount currencyCode } account { id balance { amount currencyCode } } }
      userErrors { field message code }
    }
  }`;

/** The Shopify customer for a submission: the one it was made with, one with the same email, or a new one. */
export async function ensureCustomer(admin: AdminClient, s: { customerId: string | null; customerEmail: string; customerName: string; customerPhone: string | null }) {
  if (s.customerId) return { id: s.customerId, created: false };
  const found = await gql(admin, FIND_CUSTOMER, { q: `email:"${s.customerEmail.replace(/"/g, "")}"` });
  const existing = found.customers.nodes[0];
  if (existing) return { id: existing.id as string, created: false };
  const [firstName, ...rest] = s.customerName.trim().split(/\s+/);
  const data = await gql(admin, CREATE_CUSTOMER, {
    input: { email: s.customerEmail, firstName, lastName: rest.join(" ") || undefined, note: "Created for a buylist trade-in" },
  });
  const errs = data.customerCreate.userErrors as { message: string }[];
  if (errs.length) throw new Error(`Couldn't create the customer: ${errs.map((e) => e.message).join("; ")}`);
  return { id: data.customerCreate.customer.id as string, created: true };
}

export interface PayoutInput {
  amount: number; // what is paid; for a split payout, the store credit part
  cashAmount?: number; // split payout only: the cash part, paid by staff and recorded
  method?: string; // for cash/other: "Cash", "e-Transfer"…
  reference?: string;
  notifyCustomer?: boolean; // Shopify's own store credit email
}

/**
 * Pays a submission. The status moves to PAYING first (only one request can do
 * that), so store credit can never be issued twice for the same submission.
 */
export async function payout(admin: AdminClient, shop: string, submissionId: string, input: PayoutInput, actor: string, currency = "CAD") {
  const s = await getSubmission(shop, submissionId);
  if (!(input.amount > 0)) throw new Error("The amount must be more than 0.");
  const split = s.paymentKind === "CREDIT" && s.creditShare !== null;
  const cashPart = split ? Math.max(0, cents(input.cashAmount ?? 0)) : 0;
  const claimed = await prisma.buylistSubmission.updateMany({
    where: { id: submissionId, shop, status: { in: ["APPROVED", "RECEIVED"] } },
    data: { status: "PAYING" },
  });
  if (claimed.count === 0) throw new Error("Only approved or received submissions can be paid (it may already be paid). Reload the page.");

  // Once the store credit request has gone out, an unclear failure (timeout,
  // network) may still have paid: the submission then stays PAYING until staff
  // check the customer's store credit in Shopify. Shopify offers no idempotency
  // key for store credit, so it is never retried automatically.
  let sent = false;
  try {
    let payoutData: Record<string, unknown>;
    let customerId = s.customerId;
    if (s.paymentKind === "CREDIT") {
      const customer = await ensureCustomer(admin, s);
      customerId = customer.id;
      if (!s.customerId) await prisma.buylistSubmission.update({ where: { id: submissionId }, data: { customerId } });
      sent = true;
      const data = await gql(admin, CREDIT, {
        id: customer.id,
        input: { creditAmount: { amount: input.amount.toFixed(2), currencyCode: currency }, notify: input.notifyCustomer ?? true },
      });
      const errs = data.storeCreditAccountCredit.userErrors as { message: string }[];
      if (errs.length) {
        sent = false; // Shopify refused it: nothing was paid.
        throw new Error(errs.map((e) => e.message).join("; "));
      }
      const tx = data.storeCreditAccountCredit.storeCreditAccountTransaction;
      payoutData = {
        kind: "CREDIT",
        ...(split ? { cashAmount: cashPart, method: input.method || "Cash", reference: input.reference || null } : {}),
        transactionId: tx.id,
        accountId: tx.account?.id,
        balanceAfter: tx.account?.balance?.amount,
        customerCreated: customer.created,
        paidBy: actor,
      };
    } else {
      payoutData = { kind: s.paymentKind, method: input.method || s.paymentLabel, reference: input.reference || null, paidBy: actor };
    }
    await finishPayout(submissionId, input.amount + cashPart, payoutData, customerId, actor, s.paymentKind === "CREDIT"
      ? `Paid ${input.amount.toFixed(2)} $ in Shopify store credit${split ? ` and ${cashPart.toFixed(2)} $ by ${input.method || "Cash"}` : ""}`
      : `Paid ${input.amount.toFixed(2)} $ by ${payoutData.method}${input.reference ? ` (ref. ${input.reference})` : ""}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (sent) {
      await event(submissionId, actor, "PAYOUT_UNCERTAIN", `Store credit may or may not have been issued (${message}). Check the customer's store credit in Shopify, then mark it as paid or not paid.`, { previousStatus: s.status, amount: input.amount, cashAmount: cashPart });
      throw new Error(`We couldn't confirm the store credit (${message}). Check the customer's store credit in Shopify before doing anything else.`);
    }
    await prisma.buylistSubmission.update({ where: { id: submissionId }, data: { status: s.status } });
    await event(submissionId, actor, "PAYOUT_FAILED", `Payout failed: ${message}`);
    throw err;
  }
  await notify(admin, shop, submissionId, "COMPLETED");
}

async function finishPayout(submissionId: string, amount: number, payoutData: Record<string, unknown>, customerId: string | null, actor: string, message: string) {
  await prisma.buylistSubmission.update({
    where: { id: submissionId },
    data: { status: "COMPLETED", paidAt: new Date(), paidAmount: cents(amount), payout: payoutData as Prisma.InputJsonValue, customerId },
  });
  await event(submissionId, actor, "COMPLETED", message, payoutData as Prisma.InputJsonValue);
}

/** Settles a payout left in PAYING after an unclear store credit failure. */
export async function resolvePaying(admin: AdminClient | null, shop: string, submissionId: string, paid: boolean, actor: string) {
  const s = await getSubmission(shop, submissionId);
  if (s.status !== "PAYING") throw new Error("This submission isn't waiting for a payout check.");
  const pending = [...s.events].reverse().find((e) => e.type === "PAYOUT_UNCERTAIN")?.data as { previousStatus?: string; amount?: number; cashAmount?: number } | null;
  if (paid) {
    const amount = pending?.amount !== undefined ? pending.amount + (pending.cashAmount ?? 0) : s.paymentKind === "CREDIT" ? Number(s.creditTotal) : Number(s.cashTotal);
    await finishPayout(submissionId, amount, { kind: s.paymentKind, confirmedManually: true, paidBy: actor }, s.customerId, actor, `Marked as paid (${amount.toFixed(2)} $) after checking Shopify`);
    await notify(admin, shop, submissionId, "COMPLETED");
  } else {
    await prisma.buylistSubmission.update({ where: { id: submissionId }, data: { status: pending?.previousStatus ?? "RECEIVED" } });
    await event(submissionId, actor, "PAYOUT_RELEASED", "Not paid: the payout can be tried again");
  }
}

// ---------------------------------------------------------------------------
// Inventory
// ---------------------------------------------------------------------------

const ADJUST = `#graphql
  mutation Receive($input: InventoryAdjustQuantitiesInput!, $key: String!) {
    inventoryAdjustQuantities(input: $input) @idempotent(key: $key) {
      inventoryAdjustmentGroup { id }
      userErrors { field message }
    }
  }`;

/**
 * Adds the accepted cards to inventory at a location. Cards the store doesn't
 * list yet get a product first (same no-duplicate rules as the catalog). The
 * idempotency key makes a retry safe: Shopify applies the adjustment once.
 */
export async function addToInventory(admin: AdminClient, shop: string, submissionId: string, locationId: string, actor: string) {
  const s = await getSubmission(shop, submissionId);
  if (s.inventoryAdded) throw new Error("These cards were already added to inventory.");
  const items = s.items.filter((i) => (i.acceptedQty ?? i.quantity) > 0);
  if (!items.length) throw new Error("No accepted cards to add.");

  // Create products for cards, finishes and conditions the store doesn't sell yet.
  const key = (i: { cardId: number; finish: string; condition: string }) => `${i.cardId}|${i.finish}|${i.condition}`;
  const links = await prisma.catalogLink.findMany({ where: { shop, cardId: { in: items.map((i) => i.cardId) } } });
  const linked = new Map(links.map((l) => [key(l), l]));
  const missing = items.filter((i) => !linked.has(key(i)));
  let created = 0;
  const errors: string[] = [];
  for (const i of missing) {
    const card = await prisma.catalogCard.findUnique({ where: { id: i.cardId }, select: { game: true, isSealed: true } });
    if (!card) continue;
    const r = await createProducts(admin, shop, {
      game: card.game,
      kind: card.isSealed ? "SEALED" : "SINGLES",
      cardIds: [i.cardId],
      finishes: [i.finish],
      conditions: card.isSealed ? null : [i.condition as "NM"],
    });
    created += r.created;
    errors.push(...r.errors);
  }
  const fresh = await prisma.catalogLink.findMany({ where: { shop, cardId: { in: items.map((i) => i.cardId) } } });
  const freshBy = new Map(fresh.map((l) => [key(l), l]));
  const variants = await prisma.variant.findMany({
    where: { id: { in: fresh.map((l) => l.variantId).filter((v): v is string => !!v) } },
    select: { id: true, inventoryItemId: true, inventoryQuantity: true },
  });
  const itemOf = new Map(variants.map((v) => [v.id, v.inventoryItemId]));

  const changes: { inventoryItemId: string; locationId: string; delta: number }[] = [];
  const paid = new Map<string, number>(); // inventory item -> total paid for the copies added
  const skipped: string[] = [];
  for (const i of items) {
    const link = freshBy.get(key(i));
    const inventoryItemId = link?.variantId ? itemOf.get(link.variantId) : null;
    if (!inventoryItemId) {
      skipped.push(`${i.name} (${i.condition || "sealed"})`);
      continue;
    }
    const qty = i.acceptedQty ?? i.quantity;
    const existing = changes.find((c) => c.inventoryItemId === inventoryItemId);
    if (existing) existing.delta += qty;
    else changes.push({ inventoryItemId, locationId, delta: qty });
    const unit = unitCostPaid({ cashOffer: Number(i.cashOffer), creditOffer: Number(i.creditOffer) }, s);
    paid.set(inventoryItemId, (paid.get(inventoryItemId) ?? 0) + unit * qty);
  }
  if (changes.length) {
    const data = await gql(admin, ADJUST, {
      key: `buylist-${submissionId}`,
      input: {
        name: "available",
        reason: "received",
        referenceDocumentUri: `tcgpass://buylist/${s.number}`,
        changes,
      },
    });
    const errs = data.inventoryAdjustQuantities.userErrors as { message: string }[];
    if (errs.length) throw new Error(errs.map((e) => e.message).join("; "));
  }
  await prisma.buylistSubmission.update({ where: { id: submissionId }, data: { inventoryAdded: true } });
  const added = changes.reduce((n, c) => n + c.delta, 0);
  const costs = (await getBuylistSettings(shop)).recordCost
    ? await recordCosts(admin, changes.map((c) => ({
        inventoryItemId: c.inventoryItemId,
        addQty: c.delta,
        addCost: (paid.get(c.inventoryItemId) ?? 0) / c.delta,
        oldQty: variants.find((v) => v.inventoryItemId === c.inventoryItemId)?.inventoryQuantity ?? 0,
      })))
    : { updated: 0, errors: [] as string[] };
  errors.push(...costs.errors);
  await event(
    submissionId,
    actor,
    "INVENTORY",
    `Added ${added} cards to inventory${created ? ` (${created} new products created)` : ""}${costs.updated ? `; cost updated on ${costs.updated} items` : ""}${skipped.length ? `; not added: ${skipped.join(", ")}` : ""}`,
    { changes, skipped, errors } as Prisma.InputJsonValue,
  );
  // Keep the local mirror's stock in step until the next sync.
  for (const c of changes) {
    const v = variants.find((x) => x.inventoryItemId === c.inventoryItemId);
    if (v) await prisma.variant.update({ where: { id: v.id }, data: { inventoryQuantity: { increment: c.delta } } });
  }
  return { added, created, skipped };
}

const ITEM_COSTS = `#graphql
  query ItemCosts($ids: [ID!]!) {
    nodes(ids: $ids) { ... on InventoryItem { id unitCost { amount } } }
  }`;

const SET_COST = `#graphql
  mutation SetCost($id: ID!, $input: InventoryItemInput!) {
    inventoryItemUpdate(id: $id, input: $input) {
      inventoryItem { id }
      userErrors { field message }
    }
  }`;

/**
 * Sets each item's Shopify cost to the weighted average of the copies already
 * in stock and the ones just bought. A failure here never undoes the stock
 * change: it is reported in the submission's history.
 */
async function recordCosts(admin: AdminClient, rows: { inventoryItemId: string; addQty: number; addCost: number; oldQty: number }[]) {
  const errors: string[] = [];
  let updated = 0;
  if (!rows.length) return { updated, errors };
  try {
    const current = new Map<string, number | null>();
    for (let i = 0; i < rows.length; i += 100) {
      const data = await gql(admin, ITEM_COSTS, { ids: rows.slice(i, i + 100).map((r) => r.inventoryItemId) });
      for (const n of data.nodes ?? []) if (n?.id) current.set(n.id, n.unitCost ? Number(n.unitCost.amount) : null);
    }
    for (const r of rows) {
      const cost = weightedCost(r.oldQty, current.get(r.inventoryItemId) ?? null, r.addQty, r.addCost);
      const data = await gql(admin, SET_COST, { id: r.inventoryItemId, input: { cost: cost.toFixed(2) } });
      const errs = data.inventoryItemUpdate.userErrors as { message: string }[];
      if (errs.length) errors.push(`Cost: ${errs.map((e) => e.message).join("; ")}`);
      else updated++;
    }
  } catch (err) {
    errors.push(`Cost not updated: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { updated, errors };
}

export async function addNote(shop: string, submissionId: string, note: string, actor: string) {
  await getSubmission(shop, submissionId);
  await prisma.buylistSubmission.update({ where: { id: submissionId }, data: { staffNotes: note || null } });
  await event(submissionId, actor, "NOTE", "Updated the staff note");
}

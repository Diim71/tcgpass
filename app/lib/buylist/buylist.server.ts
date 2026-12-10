// Buylist data access: settings, offers for catalog cards, carts and submissions.
import { randomBytes } from "node:crypto";
import type { Prisma } from "@prisma/client";
import prisma from "../../db.server";
import { usdToStoreRate } from "../fx.server";
import { normalizeSearch } from "../catalog/tcgcsv.server";
import { finishLabel, GAME_LABELS } from "../catalog/templates";
import { pricingWithDefaults, type SourcePrices } from "../pricing/engine";
import { isGradedListing } from "../pricing/eligibility";
import { computeOffer, lineWithDefaults, type BuylistLineSettings, type Offer, type OfferResult } from "./offers";
import { buylistWithDefaults, type BuylistSettingsData } from "./settings";

export const newToken = () => randomBytes(18).toString("base64url");

export async function getBuylistSettings(shop: string): Promise<BuylistSettingsData> {
  const row = await prisma.buylistSettings.findUnique({ where: { shop } });
  return buylistWithDefaults(row?.settings);
}

export interface BuylistLine {
  id: string;
  name: string;
  game: string;
  kind: string;
  priority: number;
  settings: BuylistLineSettings;
  retail: ReturnType<typeof pricingWithDefaults>;
}

/** Product lines with the buylist turned on, lowest priority number first. */
export async function getBuylistLines(shop: string): Promise<BuylistLine[]> {
  const configs = await prisma.buylistLineConfig.findMany({ where: { shop, enabled: true } });
  if (!configs.length) return [];
  const [lines, profiles] = await Promise.all([
    prisma.productLine.findMany({ where: { shop, id: { in: configs.map((c) => c.productLineId) } }, orderBy: { priority: "asc" } }),
    prisma.pricingProfile.findMany({ where: { shop, productLineId: { in: configs.map((c) => c.productLineId) } } }),
  ]);
  return lines
    .filter((l) => l.game === "POKEMON" || l.game === "ONE_PIECE")
    .map((l) => ({
      id: l.id,
      name: l.name,
      game: l.game,
      kind: l.kind,
      priority: l.priority,
      settings: lineWithDefaults(configs.find((c) => c.productLineId === l.id)?.settings),
      retail: pricingWithDefaults(profiles.find((p) => p.productLineId === l.id)?.settings),
    }));
}

/** The buylist line a catalog card belongs to: same game, singles or sealed. */
export function lineForCard(lines: BuylistLine[], card: { game: string; isSealed: boolean }): BuylistLine | null {
  const kind = card.isSealed ? "SEALED" : "SINGLES";
  return lines.find((l) => l.game === card.game && l.kind === kind) ?? null;
}

type CardWithPrintings = Prisma.CatalogCardGetPayload<{ include: { set: { select: { name: true } }; printings: true } }>;

const dec = (v: Prisma.Decimal | null) => (v === null ? null : Number(v));
export const pricesOf = (p: CardWithPrintings["printings"][number]): SourcePrices => ({
  market: dec(p.marketPrice),
  low: dec(p.lowPrice),
  mid: dec(p.midPrice),
  high: dec(p.highPrice),
  directLow: dec(p.directLowPrice),
});

export interface OfferEnv {
  settings: BuylistSettingsData;
  lines: BuylistLine[];
  rate: number;
  hotlist: Map<string, { bonusPct: number | null; fixedCash: number | null; maxQty: number | null }>;
  stock: Map<string, number>; // "cardId|finish|condition" -> quantity in store
}

export async function loadOfferEnv(shop: string, cardIds: number[]): Promise<OfferEnv> {
  const [settings, lines, rate, hot, links] = await Promise.all([
    getBuylistSettings(shop),
    getBuylistLines(shop),
    usdToStoreRate(),
    prisma.buylistHotlistItem.findMany({ where: { shop, cardId: { in: cardIds } } }),
    prisma.catalogLink.findMany({ where: { shop, cardId: { in: cardIds }, variantId: { not: null } } }),
  ]);
  const variants = await prisma.variant.findMany({
    where: { id: { in: links.map((l) => l.variantId!) } },
    select: { id: true, inventoryQuantity: true, product: { select: { title: true, tags: true, productType: true } } },
  });
  // Stock counts raw copies only: a graded copy isn't the same item.
  const qty = new Map(variants.filter((v) => !isGradedListing(v.product)).map((v) => [v.id, v.inventoryQuantity]));
  return {
    settings,
    lines,
    rate,
    hotlist: new Map(
      hot.map((h) => [
        `${h.cardId}|${h.finish}`,
        { bonusPct: dec(h.bonusPct), fixedCash: dec(h.fixedCash), maxQty: h.maxQty },
      ]),
    ),
    stock: new Map(links.map((l) => [`${l.cardId}|${l.finish}|${l.condition}`, qty.get(l.variantId!) ?? 0])),
  };
}

export function offerFor(env: OfferEnv, card: CardWithPrintings, finish: string, condition: string): OfferResult & { lineId?: string } {
  const line = lineForCard(env.lines, card);
  if (!line) return { reject: "NOT_BUYING" };
  const printing = card.printings.find((p) => p.finish === finish);
  if (!printing) return { reject: "NO_PRICE" };
  const hot = env.hotlist.get(`${card.id}|${finish}`) ?? env.hotlist.get(`${card.id}|`) ?? null;
  const r = computeOffer(
    {
      prices: pricesOf(printing),
      usdToStore: env.rate,
      name: card.name,
      setName: card.set.name,
      rarity: card.rarity,
      releasedOn: card.releasedOn,
      finish,
      condition,
      stock: env.stock.get(`${card.id}|${finish}|${condition}`) ?? 0,
    },
    {
      retail: line.retail,
      line: line.settings,
      globalCreditBonusPct: env.settings.creditBonusPct,
      globalMaxQty: env.settings.maxQtyPerCard,
      hotlist: hot,
    },
  );
  return { ...r, lineId: line.id };
}

export interface SearchCard {
  id: number;
  name: string;
  number: string | null;
  rarity: string | null;
  setName: string;
  game: string;
  imageUrl: string | null;
  hot: boolean;
  options: { finish: string; finishLabel: string; condition: string; cash: number; credit: number; maxQty: number | null }[];
}

const CARD_INCLUDE = { set: { select: { name: true } }, printings: true } as const;

/** Cards matching a search, with every finish/condition the store buys and its offer. */
export async function searchBuylist(
  shop: string,
  params: { q: string; game?: string; setId?: number | null; hotOnly?: boolean; page: number; staff?: boolean },
  pageSize = 24,
): Promise<{ cards: SearchCard[]; hasMore: boolean; games: string[] }> {
  const lines = await getBuylistLines(shop);
  // Staff (POS) see every line and every condition, hidden or not.
  const visible = params.staff ? lines : lines.filter((l) => !l.settings.hidden);
  const games = [...new Set(lines.map((l) => l.game))];
  if (!lines.length) return { cards: [], hasMore: false, games };

  const words = normalizeSearch(params.q).split(" ").filter(Boolean);
  const hot = await prisma.buylistHotlistItem.findMany({ where: { shop }, select: { cardId: true } });
  const hotIds = hot.map((h) => h.cardId);
  if (!words.length && !params.setId && !params.hotOnly) return { cards: [], hasMore: false, games };

  // Visible lines show all their cards; hidden lines only their hotlist cards.
  const scope: Prisma.CatalogCardWhereInput[] = lines.map((l) => ({
    game: l.game,
    isSealed: l.kind === "SEALED",
    ...(visible.includes(l) && (params.staff || !l.settings.hotlistOnly) && !params.hotOnly ? {} : { id: { in: hotIds } }),
  }));
  const where: Prisma.CatalogCardWhereInput = {
    OR: scope,
    ...(params.game ? { game: params.game } : {}),
    ...(params.setId ? { setId: params.setId } : {}),
    ...(words.length ? { AND: words.map((w) => ({ searchText: { contains: w } })) } : {}),
  };
  const found = await prisma.catalogCard.findMany({
    where,
    include: CARD_INCLUDE,
    orderBy: [{ releasedOn: "desc" }, { setId: "desc" }, { id: "asc" }],
    skip: (params.page - 1) * pageSize,
    take: pageSize + 1,
  });
  const page = found.slice(0, pageSize);
  const env = await loadOfferEnv(shop, page.map((c) => c.id));
  const conditionsFor = (card: CardWithPrintings) => {
    if (card.isSealed) return [""];
    const hidden = params.staff ? [] : (lineForCard(env.lines, card)?.settings.hiddenConditions ?? []);
    return ["NM", "LP", "MP", "HP", "DMG"].filter((c) => !hidden.includes(c));
  };

  const cards: SearchCard[] = page.map((c) => {
    const options: SearchCard["options"] = [];
    let isHot = false;
    for (const p of c.printings) {
      for (const condition of conditionsFor(c)) {
        const r = offerFor(env, c, p.finish, condition);
        if ("reject" in r) continue;
        isHot ||= r.hot;
        options.push({ finish: p.finish, finishLabel: finishLabel(p.finish) || "Normal", condition, cash: r.cash, credit: r.credit, maxQty: r.maxQty });
      }
    }
    return {
      id: c.id,
      name: c.name,
      number: c.number,
      rarity: c.rarity,
      setName: c.set.name,
      game: GAME_LABELS[c.game] ?? c.game,
      imageUrl: c.imageUrl?.replace("_in_1000x1000", "_200w") ?? null,
      hot: isHot,
      options,
    };
  });
  return { cards: cards.filter((c) => c.options.length > 0), hasMore: found.length > pageSize, games };
}

// ---------------------------------------------------------------------------
// Cart
// ---------------------------------------------------------------------------

export interface CartItem {
  cardId: number;
  finish: string;
  condition: string;
  quantity: number;
}

export interface CartLine extends CartItem {
  name: string;
  setName: string;
  number: string | null;
  imageUrl: string | null;
  finishLabel: string;
  cash: number | null; // per card; null = no longer bought
  credit: number | null;
  retail: number | null;
  maxQty: number | null;
  lineId: string | null;
  problem: string | null;
}

export interface CartView {
  token: string;
  lines: CartLine[];
  cashTotal: number;
  creditTotal: number;
  count: number;
  problems: string[]; // things that block checkout
}

export async function loadCart(shop: string, token: string | null): Promise<{ token: string; items: CartItem[] }> {
  if (token) {
    const cart = await prisma.buylistCart.findFirst({ where: { token, shop } });
    if (cart) return { token, items: cart.items as unknown as CartItem[] };
  }
  const created = await prisma.buylistCart.create({ data: { token: newToken(), shop } });
  return { token: created.token, items: [] };
}

export async function saveCart(token: string, items: CartItem[]) {
  await prisma.buylistCart.update({ where: { token }, data: { items: items as unknown as Prisma.InputJsonValue } });
}

const REJECT_TEXT: Record<string, string> = {
  NO_PRICE: "We can't price this card right now.",
  NOT_BUYING: "We're not buying this card at the moment.",
  NOT_WANTED: "We're not buying this card at the moment.",
  BELOW_MIN: "This card is below our minimum offer.",
};

export async function viewCart(shop: string, token: string, items: CartItem[]): Promise<CartView> {
  const cards = await prisma.catalogCard.findMany({ where: { id: { in: items.map((i) => i.cardId) } }, include: CARD_INCLUDE });
  const byId = new Map(cards.map((c) => [c.id, c]));
  const env = await loadOfferEnv(shop, cards.map((c) => c.id));
  const lines: CartLine[] = items.map((it) => {
    const card = byId.get(it.cardId);
    if (!card)
      return { ...it, name: "Unknown card", setName: "", number: null, imageUrl: null, finishLabel: it.finish, cash: null, credit: null, retail: null, maxQty: null, lineId: null, problem: "This card is no longer available." };
    const r = offerFor(env, card, it.finish, it.condition);
    const ok = !("reject" in r);
    const offer = ok ? (r as Offer) : null;
    let problem = ok ? null : REJECT_TEXT[(r as { reject: string }).reject];
    if (ok && it.condition && lineForCard(env.lines, card)?.settings.hiddenConditions.includes(it.condition))
      problem = "We don't buy this card in this condition online.";
    if (offer?.maxQty && it.quantity > offer.maxQty) problem = `We buy at most ${offer.maxQty} of this card.`;
    return {
      ...it,
      name: card.name,
      setName: card.set.name,
      number: card.number,
      imageUrl: card.imageUrl?.replace("_in_1000x1000", "_200w") ?? null,
      finishLabel: finishLabel(it.finish) || "Normal",
      cash: offer?.cash ?? null,
      credit: offer?.credit ?? null,
      retail: offer?.retail ?? null,
      maxQty: offer?.maxQty ?? null,
      lineId: (r as { lineId?: string }).lineId ?? null,
      problem,
    };
  });

  const sorted = [...lines];
  const sort = env.settings.cartSort;
  if (sort === "NAME") sorted.sort((a, b) => a.name.localeCompare(b.name));
  if (sort === "SET") sorted.sort((a, b) => a.setName.localeCompare(b.setName) || a.name.localeCompare(b.name));
  if (sort === "VALUE") sorted.sort((a, b) => (b.cash ?? 0) * b.quantity - (a.cash ?? 0) * a.quantity);

  const good = lines.filter((l) => !l.problem && l.cash !== null);
  const cents = (v: number) => Math.round(v * 100) / 100;
  const cashTotal = cents(good.reduce((s, l) => s + l.cash! * l.quantity, 0));
  const creditTotal = cents(good.reduce((s, l) => s + l.credit! * l.quantity, 0));

  const problems: string[] = [];
  if (lines.some((l) => l.problem)) problems.push("Some cards in your list can't be sold as they are. Change or remove them first.");
  if (env.settings.minSubmissionTotal > 0 && cashTotal < env.settings.minSubmissionTotal)
    problems.push(`The minimum for a trade-in is ${env.settings.minSubmissionTotal.toFixed(2)} $.`);
  for (const line of env.lines) {
    const min = line.settings.checkoutMinimum;
    if (!min) continue;
    const sub = good.filter((l) => l.lineId === line.id).reduce((s, l) => s + l.cash! * l.quantity, 0);
    if (sub > 0 && sub < min) problems.push(`${line.name}: the minimum is ${min.toFixed(2)} $ (you have ${sub.toFixed(2)} $).`);
  }
  return { token, lines: sorted, cashTotal, creditTotal, count: lines.reduce((n, l) => n + l.quantity, 0), problems };
}

export function addToCart(items: CartItem[], add: CartItem): CartItem[] {
  const next = items.map((i) => ({ ...i }));
  const same = next.find((i) => i.cardId === add.cardId && i.finish === add.finish && i.condition === add.condition);
  if (same) same.quantity += add.quantity;
  else next.push(add);
  return next.filter((i) => i.quantity > 0);
}

// ---------------------------------------------------------------------------
// Submissions
// ---------------------------------------------------------------------------

export interface SubmitInput {
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  paymentTypeId: string;
  paymentDetail: string;
  dropOffId: string;
  notes: string;
  agreed: boolean;
  signature: string;
  customerId: string | null;
  /** Split payout: % of the value in store credit (store credit payment types only). */
  creditShare?: number | null;
}

export async function nextSubmissionNumber(shop: string): Promise<number> {
  const max = await prisma.buylistSubmission.aggregate({ where: { shop }, _max: { number: true } });
  return (max._max.number ?? 1000) + 1;
}

export async function submitCart(
  shop: string,
  token: string,
  input: SubmitInput,
): Promise<{ ok: true; submission: { id: string; number: number; token: string } } | { ok: false; errors: string[] }> {
  const { items } = await loadCart(shop, token);
  const view = await viewCart(shop, token, items);
  const settings = await getBuylistSettings(shop);
  const errors: string[] = [...view.problems];
  if (!settings.open) errors.push(settings.closedMessage);
  if (!view.lines.length) errors.push("Your list is empty.");
  if (!input.customerName.trim()) errors.push("Enter your name.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.customerEmail.trim())) errors.push("Enter a valid email address.");
  const payment = settings.paymentTypes.find((p) => p.id === input.paymentTypeId && p.enabled);
  if (!payment) errors.push("Choose how you want to be paid.");
  const total = payment?.kind === "CREDIT" ? view.creditTotal : view.cashTotal;
  if (payment?.min && total < payment.min) errors.push(`${payment.label} needs a total of at least ${payment.min.toFixed(2)} $.`);
  if (payment?.max && total > payment.max) errors.push(`${payment.label} is limited to ${payment.max.toFixed(2)} $.`);
  if (payment?.customerField && !input.paymentDetail.trim()) errors.push(`Enter your ${payment.customerField}.`);
  let creditShare: number | null = null;
  if (input.creditShare !== null && input.creditShare !== undefined && input.creditShare < 100) {
    if (payment?.kind !== "CREDIT" || !settings.allowSplit || !settings.splitOptions.includes(input.creditShare))
      errors.push("Choose a store credit share from the list.");
    else creditShare = input.creditShare;
  }
  const dropOffs = settings.dropOffOptions.filter((d) => d.enabled);
  const dropOff = dropOffs.find((d) => d.id === input.dropOffId) ?? (dropOffs.length === 1 ? dropOffs[0] : null);
  if (dropOffs.length && !dropOff) errors.push("Choose how you'll bring us the cards.");
  if (!input.agreed) errors.push("Please accept the trade-in agreement.");
  if (settings.requireSignature && !input.signature.trim()) errors.push("Type your full name to sign.");
  if (errors.length) return { ok: false, errors };

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const number = await nextSubmissionNumber(shop);
      const submission = await prisma.buylistSubmission.create({
        data: {
          shop,
          number,
          token: newToken(),
          customerId: input.customerId,
          customerName: input.customerName.trim(),
          customerEmail: input.customerEmail.trim().toLowerCase(),
          customerPhone: input.customerPhone.trim() || null,
          paymentTypeId: payment!.id,
          paymentLabel: payment!.label,
          paymentKind: payment!.kind,
          paymentDetail: input.paymentDetail.trim() || null,
          creditShare,
          dropOffLabel: dropOff?.label ?? null,
          agreementName: input.signature.trim() || null,
          agreedAt: new Date(),
          customerNotes: input.notes.trim() || null,
          cashTotal: view.cashTotal,
          creditTotal: view.creditTotal,
          items: {
            create: view.lines.map((l, i) => ({
              cardId: l.cardId,
              finish: l.finish,
              condition: l.condition,
              name: l.name,
              setName: l.setName,
              number: l.number,
              imageUrl: l.imageUrl,
              quantity: l.quantity,
              cashOffer: l.cash!,
              creditOffer: l.credit!,
              retailPrice: l.retail,
              productLineId: l.lineId,
              position: i,
            })),
          },
          events: {
            create: {
              actor: "customer",
              type: "SUBMITTED",
              message: `Submitted ${view.count} cards: ${view.cashTotal.toFixed(2)} $ cash or ${view.creditTotal.toFixed(2)} $ credit, ${payment!.label}${creditShare !== null ? ` (${creditShare}% credit, ${100 - creditShare}% cash)` : ""} chosen`,
              data: { agreement: settings.agreementText, signature: input.signature.trim() },
            },
          },
        },
      });
      await prisma.buylistCart.delete({ where: { token } }).catch(() => undefined);
      return { ok: true, submission: { id: submission.id, number: submission.number, token: submission.token } };
    } catch (err) {
      // Two submissions at the same moment can take the same number: try the next one.
      if ((err as { code?: string }).code !== "P2002") throw err;
    }
  }
  return { ok: false, errors: ["Please try again."] };
}

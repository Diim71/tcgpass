// Buylist offers. Client-safe and pure.
// Offer = the card's Near Mint retail price (same calculation as automatic
// pricing) × the line's cash % (or a rule's), × the buylist condition %,
// rounded down. Store credit adds the credit bonus on top of cash.
import { CONDITIONS, type Condition } from "../catalog/templates";
import { computePrice, ruleMatches, type PriceInput, type PricingRule, type PricingSettings, type RuleCriteria } from "../pricing/engine";

export interface BuylistRuleAction {
  cashPercent?: number | null;
  flatCash?: number | null; // NM cash offer in CAD
  creditBonusPct?: number | null;
  maxQty?: number | null;
  skip?: boolean; // not buying these
}

export interface BuylistRule {
  id: string;
  name: string;
  criteria: RuleCriteria;
  action: BuylistRuleAction;
}

export interface BuylistLineSettings {
  /** Not shown in search, but hotlist cards from this line still are. */
  hidden: boolean;
  /** Only buy cards on the hotlist. */
  hotlistOnly: boolean;
  /** Cards from this line must add up to at least this much (cash) to submit. */
  checkoutMinimum: number | null;
  /** Cash offers below this are not shown (not buying). */
  minOffer: number;
  cashPercent: number;
  conditionPercent: Record<Condition, number>;
  creditBonusPct: number | null; // null = the shop-wide credit bonus
  roundTo: number; // offers are rounded down to a multiple of this
  maxQty: number | null; // null = the shop-wide limit
  /** Conditions customers can't choose (staff can still grade cards with them). */
  hiddenConditions: string[];
  rules: BuylistRule[];
}

export const DEFAULT_LINE_SETTINGS: BuylistLineSettings = {
  hidden: false,
  hotlistOnly: false,
  checkoutMinimum: null,
  minOffer: 0.25,
  cashPercent: 50,
  conditionPercent: { NM: 100, LP: 80, MP: 60, HP: 40, DMG: 20 },
  creditBonusPct: null,
  roundTo: 0.05,
  maxQty: null,
  hiddenConditions: [],
  rules: [],
};

export function lineWithDefaults(saved: unknown): BuylistLineSettings {
  const base = structuredClone(DEFAULT_LINE_SETTINGS);
  if (!saved || typeof saved !== "object") return base;
  const s = saved as Partial<BuylistLineSettings>;
  return {
    ...base,
    ...s,
    conditionPercent: { ...base.conditionPercent, ...(s.conditionPercent ?? {}) },
    rules: Array.isArray(s.rules) ? s.rules : [],
    hiddenConditions: Array.isArray(s.hiddenConditions) ? s.hiddenConditions : [],
  };
}

export interface HotlistEntry {
  bonusPct: number | null;
  fixedCash: number | null;
  maxQty: number | null;
}

export interface OfferContext {
  retail: PricingSettings; // the line's automatic pricing settings (or defaults)
  line: BuylistLineSettings;
  globalCreditBonusPct: number;
  globalMaxQty: number;
  hotlist: HotlistEntry | null;
}

export type Offer = {
  cash: number;
  credit: number;
  retail: number; // NM retail the offer is based on
  maxQty: number | null;
  hot: boolean;
  rule: string | null;
};

export type OfferResult = Offer | { reject: "NO_PRICE" | "NOT_BUYING" | "NOT_WANTED" | "BELOW_MIN"; rule?: string | null };

export function roundDown(value: number, step: number): number {
  if (!(step > 0)) return Math.floor(value * 100) / 100;
  return Math.floor(value / step + 1e-9) * step;
}
const cents = (v: number) => Math.round(v * 100) / 100;
const n = (v: number | null | undefined) => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function computeOffer(input: PriceInput, ctx: OfferContext): OfferResult {
  const { line } = ctx;
  if (line.hotlistOnly && !ctx.hotlist) return { reject: "NOT_WANTED" };

  // The store's minimum selling price is ignored: it would make bulk cards look
  // worth more than they are and the store would overpay for them.
  const retail = computePrice({ ...input, condition: "NM" }, { ...ctx.retail, minPrice: 0.01 });
  if ("skip" in retail) return { reject: "NO_PRICE" };
  const nmRetail = retail.price;

  let rule: BuylistRule | null = null;
  for (let i = line.rules.length - 1; i >= 0; i--) {
    const r = line.rules[i];
    if (ruleMatches({ ...r, action: {} } as PricingRule, input, nmRetail)) {
      rule = r;
      break;
    }
  }
  const a = rule?.action ?? {};
  if (a.skip && !ctx.hotlist) return { reject: "NOT_BUYING", rule: rule?.name ?? null };

  let nmCash = n(a.flatCash) ?? (nmRetail * (n(a.cashPercent) ?? line.cashPercent)) / 100;
  const hot = !!ctx.hotlist;
  if (ctx.hotlist) {
    if (n(ctx.hotlist.fixedCash) !== null) nmCash = ctx.hotlist.fixedCash!;
    else if (n(ctx.hotlist.bonusPct) !== null) nmCash = nmCash * (1 + ctx.hotlist.bonusPct! / 100);
  }
  const condPct = input.condition ? (line.conditionPercent[input.condition as Condition] ?? 100) : 100;
  const cash = cents(roundDown((nmCash * condPct) / 100, line.roundTo));
  if (cash <= 0 || cash < line.minOffer) return { reject: "BELOW_MIN", rule: rule?.name ?? null };

  const bonus = n(a.creditBonusPct) ?? line.creditBonusPct ?? ctx.globalCreditBonusPct;
  const credit = cents(roundDown(cash * (1 + bonus / 100), line.roundTo));
  const maxQty = n(ctx.hotlist?.maxQty) ?? n(a.maxQty) ?? line.maxQty ?? (ctx.globalMaxQty > 0 ? ctx.globalMaxQty : null);
  return { cash, credit, retail: nmRetail, maxQty, hot, rule: rule?.name ?? null };
}

/** The amount paid for a submission line, by payment kind. */
export function lineTotal(item: { cashOffer: number; creditOffer: number; quantity: number; acceptedQty?: number | null }, kind: string) {
  const qty = item.acceptedQty ?? item.quantity;
  return cents((kind === "CREDIT" ? item.creditOffer : item.cashOffer) * qty);
}

/** What a submission pays: all credit, all cash, or a split between the two. */
export function submissionTotals(s: { paymentKind: string; cashTotal: number; creditTotal: number; creditShare?: number | null }) {
  if (s.paymentKind !== "CREDIT") return { credit: 0, cash: s.cashTotal, total: s.cashTotal, split: false };
  const share = s.creditShare ?? null;
  if (share === null || share >= 100) return { credit: s.creditTotal, cash: 0, total: s.creditTotal, split: false };
  const credit = cents((s.creditTotal * share) / 100);
  const cash = cents((s.cashTotal * (100 - share)) / 100);
  return { credit, cash, total: cents(credit + cash), split: true };
}

/** What the store paid for one card of a line: cash, credit, or the blend of a split payout. */
export function unitCostPaid(item: { cashOffer: number; creditOffer: number }, s: { paymentKind: string; creditShare?: number | null }) {
  if (s.paymentKind !== "CREDIT") return item.cashOffer;
  const share = s.creditShare ?? 100;
  if (share >= 100) return item.creditOffer;
  return cents((item.creditOffer * share + item.cashOffer * (100 - share)) / 100);
}

/** New average cost once `addQty` copies bought at `addCost` join `oldQty` copies at `oldCost`. */
export function weightedCost(oldQty: number, oldCost: number | null, addQty: number, addCost: number) {
  if (oldCost === null || oldQty <= 0) return cents(addCost);
  return cents((oldQty * oldCost + addQty * addCost) / (oldQty + addQty));
}

type Num = number | string | { toString(): string };
const num = (v: Num | null | undefined) => (v === null || v === undefined ? null : Number(v.toString()));

/** The total to show for a submission (what was paid once it's paid) and how it's paid. */
export function submissionSummary(s: { paymentKind: string; paymentLabel: string; cashTotal: Num; creditTotal: Num; creditShare?: number | null; paidAmount?: Num | null }) {
  const t = submissionTotals({ paymentKind: s.paymentKind, cashTotal: num(s.cashTotal)!, creditTotal: num(s.creditTotal)!, creditShare: s.creditShare });
  const paid = num(s.paidAmount);
  const fmt = (v: number) => `${v.toFixed(2)} $`;
  return {
    ...t,
    total: paid ?? t.total,
    label: t.split ? `${s.paymentLabel} ${fmt(t.credit)} + cash ${fmt(t.cash)} (${s.creditShare}% credit)` : s.paymentLabel,
  };
}

export { CONDITIONS };

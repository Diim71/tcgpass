// Retail price calculation. Pure and client-safe: used by the daily run, the
// settings preview and the tests.
import { CONDITIONS, roundPrice, type Condition } from "../catalog/templates";

export const PRICE_SOURCES = [
  { value: "market", label: "Market price" },
  { value: "low", label: "Low price" },
  { value: "mid", label: "Mid price" },
  { value: "high", label: "High price" },
  { value: "directLow", label: "Direct low price" },
] as const;
export type PriceSource = (typeof PRICE_SOURCES)[number]["value"];

export interface RuleCriteria {
  /** CAD value of the card's source price (before condition and rounding). */
  priceMin?: number | null;
  priceMax?: number | null;
  nameContains?: string | null;
  sets?: string[];
  rarities?: string[];
  finishes?: string[];
  conditions?: string[];
  releasedAfter?: string | null; // YYYY-MM-DD
  releasedBefore?: string | null;
  stockMin?: number | null;
  stockMax?: number | null;
}

export interface RuleAction {
  priceSource?: PriceSource | null;
  multiplier?: number | null;
  markup?: number | null;
  minPrice?: number | null;
  /** A fixed price in CAD (condition % still applies). */
  fixedPrice?: number | null;
  /** Leave matching cards alone. */
  skip?: boolean;
}

export interface PricingRule {
  id: string;
  name: string;
  criteria: RuleCriteria;
  action: RuleAction;
}

export interface PricingSettings {
  priceSource: PriceSource;
  /** Price protection: never go below the TCGplayer low price (use the higher of low and the source). */
  protection: boolean;
  multiplier: number;
  markup: number;
  priceEndings: number[];
  minPrice: number;
  conditionPercent: Record<Condition, number>;
  /** Changes bigger than this % wait for approval. null = never. */
  approvalPct: number | null;
  allowDecreases: boolean;
  /** Included in the automatic daily update. */
  runDaily: boolean;
  /** Checked from the bottom of the list up; the first rule that matches is used. */
  rules: PricingRule[];
}

export const DEFAULT_PRICING: PricingSettings = {
  priceSource: "market",
  protection: true,
  multiplier: 1,
  markup: 0,
  priceEndings: [0.49, 0.99],
  minPrice: 0.99,
  conditionPercent: { NM: 100, LP: 85, MP: 70, HP: 50, DMG: 30 },
  approvalPct: 30,
  allowDecreases: true,
  runDaily: true,
  rules: [],
};

export function pricingWithDefaults(saved: unknown): PricingSettings {
  const base = structuredClone(DEFAULT_PRICING);
  if (!saved || typeof saved !== "object") return base;
  const s = saved as Partial<PricingSettings>;
  return {
    ...base,
    ...s,
    conditionPercent: {
      ...base.conditionPercent,
      ...(s.conditionPercent ?? {}),
    },
    rules: Array.isArray(s.rules) ? s.rules : [],
  };
}

export interface SourcePrices {
  market: number | null;
  low: number | null;
  mid: number | null;
  high: number | null;
  directLow: number | null;
}

export interface PriceInput {
  prices: SourcePrices; // USD
  usdToStore: number;
  name: string;
  setName: string;
  rarity: string | null;
  releasedOn: string | Date | null;
  finish: string;
  condition: string; // "" for sealed
  stock: number;
}

export interface PriceBasis {
  source: PriceSource;
  usd: number;
  protectedByLow: boolean;
  rate: number;
  rule: string | null;
  multiplier: number;
  markup: number;
  conditionPct: number;
  fixed: boolean;
}

export type PriceResult =
  | { price: number; basis: PriceBasis }
  | { skip: "NO_PRICE" | "RULE_SKIP"; rule?: string | null };

const lower = (s: string) =>
  s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();

const inList = (list: string[] | undefined, value: string | null) =>
  !list?.length ||
  (value !== null && list.some((x) => lower(x) === lower(value)));

const num = (v: number | null | undefined) =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

export function ruleMatches(
  rule: PricingRule,
  input: PriceInput,
  sourceCad: number | null,
): boolean {
  const c = rule.criteria ?? {};
  if (
    num(c.priceMin) !== null &&
    (sourceCad === null || sourceCad < c.priceMin!)
  )
    return false;
  if (
    num(c.priceMax) !== null &&
    (sourceCad === null || sourceCad > c.priceMax!)
  )
    return false;
  if (c.nameContains && !lower(input.name).includes(lower(c.nameContains)))
    return false;
  if (!inList(c.sets, input.setName)) return false;
  if (!inList(c.rarities, input.rarity)) return false;
  if (!inList(c.finishes, input.finish)) return false;
  if (!inList(c.conditions, input.condition)) return false;
  const released = input.releasedOn
    ? new Date(input.releasedOn).getTime()
    : null;
  if (
    c.releasedAfter &&
    (released === null || released < new Date(c.releasedAfter).getTime())
  )
    return false;
  if (
    c.releasedBefore &&
    (released === null || released > new Date(c.releasedBefore).getTime())
  )
    return false;
  if (num(c.stockMin) !== null && input.stock < c.stockMin!) return false;
  if (num(c.stockMax) !== null && input.stock > c.stockMax!) return false;
  return true;
}

function sourcePrice(prices: SourcePrices, source: PriceSource): number | null {
  const v = prices[source];
  return v !== null && v > 0 ? v : null;
}

export function computePrice(
  input: PriceInput,
  settings: PricingSettings,
): PriceResult {
  // Rules are checked bottom to top against the line's default source price.
  const defaultUsd =
    sourcePrice(input.prices, settings.priceSource) ??
    sourcePrice(input.prices, "market");
  const defaultCad = defaultUsd === null ? null : defaultUsd * input.usdToStore;
  let rule: PricingRule | null = null;
  for (let i = settings.rules.length - 1; i >= 0; i--) {
    if (ruleMatches(settings.rules[i], input, defaultCad)) {
      rule = settings.rules[i];
      break;
    }
  }
  const a = rule?.action ?? {};
  if (a.skip) return { skip: "RULE_SKIP", rule: rule?.name ?? null };

  const conditionPct = input.condition
    ? (settings.conditionPercent[input.condition as Condition] ?? 100)
    : 100;
  const multiplier = num(a.multiplier) ?? settings.multiplier;
  const markup = num(a.markup) ?? settings.markup;
  const minPrice = num(a.minPrice) ?? settings.minPrice;
  const source = a.priceSource ?? settings.priceSource;

  let cad: number;
  let usd = 0;
  let protectedByLow = false;
  const fixed = num(a.fixedPrice) !== null;
  if (fixed) {
    cad = a.fixedPrice!;
  } else {
    const picked = sourcePrice(input.prices, source);
    // Never price from nothing: no source price means no change.
    if (picked === null) return { skip: "NO_PRICE", rule: rule?.name ?? null };
    usd = picked;
    const low = sourcePrice(input.prices, "low");
    if (settings.protection && low !== null && low > usd) {
      usd = low;
      protectedByLow = true;
    }
    cad = usd * input.usdToStore * multiplier + markup;
  }

  const price = Math.max(
    minPrice,
    roundPrice((cad * conditionPct) / 100, settings.priceEndings),
  );
  if (!(price > 0)) return { skip: "NO_PRICE", rule: rule?.name ?? null };
  return {
    price: Math.round(price * 100) / 100,
    basis: {
      source,
      usd,
      protectedByLow,
      rate: input.usdToStore,
      rule: rule?.name ?? null,
      multiplier,
      markup,
      conditionPct,
      fixed,
    },
  };
}

export type ChangeDecision =
  "UNCHANGED" | "APPLY" | "PENDING" | "DECREASE_BLOCKED";

/** What to do with a computed price, given the current one. */
export function decideChange(
  oldPrice: number,
  newPrice: number,
  settings: PricingSettings,
): { decision: ChangeDecision; changePct: number | null } {
  if (Math.abs(newPrice - oldPrice) < 0.005)
    return { decision: "UNCHANGED", changePct: 0 };
  const changePct =
    oldPrice > 0
      ? Math.round(((newPrice - oldPrice) / oldPrice) * 10000) / 100
      : null;
  if (newPrice < oldPrice && !settings.allowDecreases)
    return { decision: "DECREASE_BLOCKED", changePct };
  if (
    settings.approvalPct !== null &&
    changePct !== null &&
    Math.abs(changePct) > settings.approvalPct
  )
    return { decision: "PENDING", changePct };
  return { decision: "APPLY", changePct };
}

export { CONDITIONS };

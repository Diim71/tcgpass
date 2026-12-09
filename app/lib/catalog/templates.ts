// Product creation templates: how a catalog card becomes a Shopify product.
// Client-safe (used by the settings page for its live preview).

export const CONDITIONS = ["NM", "LP", "MP", "HP", "DMG"] as const;
export type Condition = (typeof CONDITIONS)[number];

export const CONDITION_NAMES: Record<Condition, string> = {
  NM: "Near Mint",
  LP: "Lightly Played",
  MP: "Moderately Played",
  HP: "Heavily Played",
  DMG: "Damaged",
};

export type Layout = "PER_CONDITION" | "VARIANTS";

export interface TemplateSettings {
  /**
   * PER_CONDITION: one product per card, finish and condition (how the store lists cards today).
   * VARIANTS: one product per card, with a variant for each finish × condition.
   */
  layout: Layout;
  title: string;
  vendor: string;
  productType: string;
  /** Comma-separated; placeholders allowed. Empty tags are dropped. */
  tags: string;
  sku: string;
  description: string;
  status: "ACTIVE" | "DRAFT";
  /** Conditions created by default (singles). */
  conditions: Condition[];
  /** Price for each condition, in % of the Near Mint price. */
  conditionPercent: Record<Condition, number>;
  priceSource: "market" | "low" | "mid";
  /** Prices are rounded up to end in one of these, e.g. [0.49, 0.99]. */
  priceEndings: number[];
  minPrice: number;
  /** Publish new products to the Online Store and Point of Sale. */
  publish: boolean;
}

export const PLACEHOLDERS: { key: string; help: string }[] = [
  { key: "name", help: "Card name, e.g. Mega Pyroar ex" },
  { key: "number", help: "Collector number, e.g. 015/086" },
  { key: "set", help: "Set name, e.g. Chaos Rising" },
  { key: "setCode", help: "Set code, e.g. DLR or OP18" },
  { key: "rarity", help: "e.g. Double Rare" },
  {
    key: "finish",
    help: "Finish label: Holo, Reverse Holo, Foil (empty for normal)",
  },
  { key: "condition", help: "NM, LP, MP, HP, DMG" },
  { key: "conditionName", help: "Near Mint, Lightly Played…" },
  { key: "cardType", help: "e.g. Grass, Leader" },
  { key: "game", help: "Pokémon or One Piece" },
  { key: "year", help: "Release year" },
  { key: "productId", help: "TCGplayer product id" },
];

const BASE: Omit<
  TemplateSettings,
  "title" | "vendor" | "productType" | "tags" | "sku" | "description"
> = {
  layout: "PER_CONDITION",
  status: "ACTIVE",
  conditions: ["NM"],
  conditionPercent: { NM: 100, LP: 85, MP: 70, HP: 50, DMG: 30 },
  priceSource: "market",
  priceEndings: [0.49, 0.99],
  minPrice: 0.99,
  publish: true,
};

/** Defaults copied from how the store already titles and tags its cards. */
export const DEFAULT_TEMPLATES: Record<
  string,
  Record<string, TemplateSettings>
> = {
  POKEMON: {
    SINGLES: {
      ...BASE,
      title:
        "Pokémon TCG - {name} - {number} - {set} - {rarity} {finish} - {condition}",
      vendor: "The Pokémon Company",
      productType: "Pokémon Card",
      tags: "{condition}, {set}, {rarity}, {finish}, Pokemon Card, raw cards",
      sku: "PKM-{productId}-{finishCode}-{condition}",
      description:
        "<p>{name} ({number}) from {set}. {rarity}{finishSentence}. Condition: {conditionName}.</p>",
    },
    SEALED: {
      ...BASE,
      title: "Pokémon TCG - {name}",
      vendor: "The Pokémon Company",
      productType: "CCG Sealed Boxes",
      tags: "{set}, Pokemon, sealed products",
      sku: "PKM-{productId}",
      description: "<p>{name} from {set}. Factory sealed.</p>",
    },
  },
  ONE_PIECE: {
    SINGLES: {
      ...BASE,
      title:
        "One Piece Card Game - {name} - {number} - {set} - {rarity} {finish} - {condition}",
      vendor: "Bandai",
      productType: "One Piece Card",
      tags: "{condition}, {set}, {rarity}, {finish}, One Piece Card, raw cards",
      sku: "OP-{productId}-{finishCode}-{condition}",
      description:
        "<p>{name} ({number}) from {set}. {rarity}{finishSentence}. Condition: {conditionName}.</p>",
    },
    SEALED: {
      ...BASE,
      title: "One Piece Card Game - {name}",
      vendor: "Bandai",
      productType: "CCG Sealed Boxes",
      tags: "{set}, One Piece, sealed products",
      sku: "OP-{productId}",
      description: "<p>{name} from {set}. Factory sealed.</p>",
    },
  },
};

export function defaultTemplate(game: string, kind: string): TemplateSettings {
  return structuredClone(
    DEFAULT_TEMPLATES[game]?.[kind] ?? DEFAULT_TEMPLATES.POKEMON.SINGLES,
  );
}

/** Saved settings merged over the defaults, so new options get a value. */
export function withDefaults(
  game: string,
  kind: string,
  saved: unknown,
): TemplateSettings {
  const base = defaultTemplate(game, kind);
  if (!saved || typeof saved !== "object") return base;
  const s = saved as Partial<TemplateSettings>;
  return {
    ...base,
    ...s,
    conditionPercent: {
      ...base.conditionPercent,
      ...(s.conditionPercent ?? {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Finishes
// ---------------------------------------------------------------------------

/** How a TCGplayer finish appears in titles and tags. "Normal" is left out. */
export function finishLabel(finish: string): string {
  switch (finish) {
    case "Normal":
      return "";
    case "Holofoil":
      return "Holo";
    case "Reverse Holofoil":
      return "Reverse Holo";
    case "1st Edition Holofoil":
      return "1st Edition Holo";
    case "1st Edition Normal":
      return "1st Edition";
    case "Unlimited Holofoil":
      return "Unlimited Holo";
    default:
      return finish;
  }
}

export function finishCode(finish: string): string {
  const words = finish.split(/\s+/).filter(Boolean);
  if (finish === "Normal") return "N";
  return words
    .map((w) => (/^\d/.test(w) ? w.replace(/\D/g, "") : w[0].toUpperCase()))
    .join("");
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

export interface TemplateCard {
  id: number;
  game: string;
  name: string;
  number: string | null;
  rarity: string | null;
  cardType: string | null;
  setName: string;
  setCode: string | null;
  releasedOn: string | Date | null;
}

export const GAME_LABELS: Record<string, string> = {
  POKEMON: "Pokémon",
  ONE_PIECE: "One Piece",
};

export function templateValues(
  card: TemplateCard,
  finish: string,
  condition: string,
): Record<string, string> {
  const label = finishLabel(finish);
  const year = card.releasedOn
    ? String(new Date(card.releasedOn).getUTCFullYear())
    : "";
  return {
    name: card.name,
    number: card.number ?? "",
    set: card.setName,
    setCode: card.setCode ?? "",
    rarity: card.rarity ?? "",
    finish: label,
    finishCode: finishCode(finish),
    finishSentence: label ? ` ${label}` : "",
    condition,
    conditionName: CONDITION_NAMES[condition as Condition] ?? condition,
    cardType: card.cardType ?? "",
    game: GAME_LABELS[card.game] ?? card.game,
    year,
    productId: String(card.id),
  };
}

/** Fills {placeholders} and tidies up what empty values leave behind. */
export function render(
  template: string,
  values: Record<string, string>,
): string {
  const out = template.replace(/\{(\w+)\}/g, (_, k: string) => values[k] ?? "");
  return out
    .replace(/[ \t]{2,}/g, " ")
    .replace(/(\s-\s*)+(?=\s-\s)/g, "") // "a -  - b" -> "a - b"
    .replace(/\s+-\s*$/g, "")
    .replace(/^\s*-\s+/g, "")
    .replace(/\(\s*\)/g, "")
    .trim();
}

export function renderTags(
  template: string,
  values: Record<string, string>,
): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const part of template.split(",")) {
    const tag = render(part, values).replace(/,/g, " ").trim();
    if (tag && !seen.has(tag.toLowerCase())) {
      seen.add(tag.toLowerCase());
      tags.push(tag);
    }
  }
  return tags;
}

/** Rounds up to the next allowed ending, e.g. 3.12 -> 3.49, 3.60 -> 3.99. */
export function roundPrice(value: number, endings: number[]): number {
  if (!endings.length) return Math.round(value * 100) / 100;
  const sorted = [...endings].sort((a, b) => a - b);
  const whole = Math.floor(value);
  for (const base of [whole - 1, whole, whole + 1]) {
    for (const e of sorted) {
      const candidate = Math.round((base + e) * 100) / 100;
      if (candidate >= value - 0.001 && candidate > 0) return candidate;
    }
  }
  return Math.round(value * 100) / 100;
}

export interface PriceInputs {
  usd: number | null;
  usdToStore: number;
  condition: string;
  settings: Pick<
    TemplateSettings,
    "conditionPercent" | "priceEndings" | "minPrice"
  >;
}

/** Store price for a printing in a condition. Missing prices fall back to the minimum. */
export function initialPrice({
  usd,
  usdToStore,
  condition,
  settings,
}: PriceInputs): { price: number; missing: boolean } {
  if (usd === null || !(usd > 0))
    return { price: settings.minPrice, missing: true };
  const pct = settings.conditionPercent[condition as Condition] ?? 100;
  const raw = usd * usdToStore * (pct / 100);
  return {
    price: Math.max(settings.minPrice, roundPrice(raw, settings.priceEndings)),
    missing: false,
  };
}

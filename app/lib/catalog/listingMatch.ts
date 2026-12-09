// Reads an existing Shopify listing's title and tags to work out which catalog
// card, finish and condition it sells. Pure functions, unit tested.
import { CONDITIONS, type Condition } from "./templates";

export interface ParsedListing {
  game: "POKEMON" | "ONE_PIECE" | null;
  numbers: string[]; // normalized collector numbers found in the title
  finish: string | null; // a TCGplayer finish name, or null if the title doesn't say
  condition: Condition | null;
  foreign: boolean; // French / Japanese / ... printings aren't in the (English) catalog
  sealed: boolean;
  text: string; // normalized title + tags, for name and set checks
}

export function norm(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9/]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** "015/086" -> "15/86", "#96/122" -> "96/122", "TG05/TG30" -> "TG5/TG30", "OP18-021" -> "OP18-21". */
export function normalizeNumber(value: string): string {
  return value
    .toUpperCase()
    .replace(/^#/, "")
    .replace(/(^|[^0-9])0+(?=\d)/g, "$1");
}

const NUMBER_TOKEN =
  /^#?(?:[A-Z]{1,4}\d{1,2}-\d{3}[A-Z]?|[A-Z]{0,6}\d{1,4}[A-Za-z]?\/[A-Z]{0,6}\d{1,4}|[A-Z]{2,6}\d{1,4}|#?\d{1,4})$/;

const FOREIGN =
  /\((french|japanese|german|italian|spanish|portuguese|korean|chinese|francais|fr|jp)\)|\b(japanese|french|francais)\b/i;

export function parseListing(title: string, tags: string[]): ParsedListing {
  const t = norm(title);
  const tagText = norm(tags.join(" "));
  const game = /\bpokemon\b/.test(t)
    ? "POKEMON"
    : /\bone piece\b/.test(t)
      ? "ONE_PIECE"
      : null;

  const segments = title.split(/\s+-\s+/).map((s) => s.trim());
  const numbers: string[] = [];
  // The first segment is the game ("Pokémon TCG"), the second the card name.
  for (const seg of segments.slice(2)) {
    for (const word of [seg, ...seg.split(/\s+/)]) {
      if (NUMBER_TOKEN.test(word)) {
        // A bare number only counts when it is the whole segment (e.g. "045").
        if (/^#?\d{1,4}$/.test(word) && word !== seg && !word.startsWith("#"))
          continue;
        const n = normalizeNumber(word);
        if (!numbers.includes(n)) numbers.push(n);
      }
    }
  }

  const lower = `${title} ${tags.join(" ")}`.toLowerCase();
  let finish: string | null = null;
  if (/reverse\s*holo/.test(lower)) finish = "Reverse Holofoil";
  else if (game === "ONE_PIECE" && /\bfoil\b/.test(lower)) finish = "Foil";
  else if (/\bholo(foil)?\b/.test(lower)) finish = "Holofoil";

  const last = segments[segments.length - 1]?.toUpperCase();
  let condition: Condition | null = (CONDITIONS as readonly string[]).includes(
    last,
  )
    ? (last as Condition)
    : null;
  if (!condition) {
    const tagCond = tags
      .map((x) => x.toUpperCase())
      .find((x) => (CONDITIONS as readonly string[]).includes(x));
    condition = (tagCond as Condition) ?? null;
  }

  return {
    game,
    numbers,
    finish,
    condition,
    foreign:
      FOREIGN.test(title) || tags.some((x) => /^(japanese|french)$/i.test(x)),
    sealed: tags.some((x) => x.toLowerCase() === "sealed products"),
    text: `${t} ${tagText}`,
  };
}

export interface CandidateCard {
  id: number;
  name: string;
  number: string | null;
  setName: string;
  finishes: string[];
}

export interface ListingMatch {
  cardId: number;
  finish: string;
  condition: Condition;
  warnings: string[]; // FINISH, CONDITION
}

/** Card name without the bracketed parts TCGplayer adds, e.g. "Loki (Alternate Art)" -> "loki". */
function coreName(name: string): string {
  return norm(name.replace(/\([^)]*\)/g, " "));
}

const has = (text: string, phrase: string) =>
  phrase.length > 0 && ` ${text} `.includes(` ${phrase} `);

export type MatchFailure =
  "FOREIGN" | "SEALED" | "NO_NUMBER" | "NO_CARD" | "AMBIGUOUS";

/** Finds the catalog card for a parsed listing among cards with a matching number. */
export function matchListing(
  parsed: ParsedListing,
  byNumber: Map<string, CandidateCard[]>,
): { match: ListingMatch } | { failure: MatchFailure } {
  if (parsed.foreign) return { failure: "FOREIGN" };
  if (parsed.sealed) return { failure: "SEALED" };
  if (parsed.numbers.length === 0) return { failure: "NO_NUMBER" };

  const candidates = parsed.numbers.flatMap((n) => byNumber.get(n) ?? []);
  const named = candidates.filter((c) => has(parsed.text, coreName(c.name)));
  if (named.length === 0) return { failure: "NO_CARD" };

  // "Legendary Treasures: Radiant Collection" also matches a title that only says "Legendary Treasures".
  const setMatches = (c: CandidateCard) =>
    has(parsed.text, norm(c.setName)) ||
    (c.setName.includes(":") &&
      has(parsed.text, norm(c.setName.split(":")[0])));
  let chosen: CandidateCard[] = named.filter(setMatches);
  if (chosen.length === 0) {
    // Promo codes like SWSH118 are unique across sets; plain numbers are not.
    const promoOnly = parsed.numbers.every(
      (n) => /^[A-Z]/.test(n) && !n.includes("/"),
    );
    if (promoOnly) {
      chosen =
        named.length === 1
          ? named
          : named.filter(
              (c) => /promo/i.test(c.setName) && /\bpromo/.test(parsed.text),
            );
    }
  }
  if (chosen.length > 1) {
    // Prefer the most specific name, e.g. "Pikachu ex" over "Pikachu".
    const longest = Math.max(...chosen.map((c) => coreName(c.name).length));
    chosen = chosen.filter((c) => coreName(c.name).length === longest);
    // Same card in different variants of a set ("Nico Robin" vs "Nico Robin (Manga)"): exact title words win.
    if (chosen.length > 1) {
      const exact = chosen.filter((c) => has(parsed.text, norm(c.name)));
      if (exact.length >= 1) chosen = exact;
    }
  }
  if (chosen.length !== 1)
    return { failure: chosen.length === 0 ? "NO_CARD" : "AMBIGUOUS" };

  const card = chosen[0];
  const warnings: string[] = [];
  let finish = parsed.finish ?? "Normal";
  if (card.finishes.length > 0 && !card.finishes.includes(finish)) {
    const nonReverse = card.finishes.filter((f) => !/reverse/i.test(f));
    finish = (nonReverse[0] ?? card.finishes[0]) as string;
    // Not a guess when the title names no finish and the card has only one
    // non-reverse finish (e.g. an Ultra Rare that only exists as Holofoil).
    if (parsed.finish !== null || nonReverse.length !== 1)
      warnings.push("FINISH");
  }
  let condition = parsed.condition;
  if (!condition) {
    condition = "NM";
    warnings.push("CONDITION");
  }
  return { match: { cardId: card.id, finish, condition, warnings } };
}

export interface UnlinkedListing {
  title: string;
  numbers: string[];
  condition: Condition | null;
  text: string;
}

/**
 * Safety net for listings the matcher couldn't link with certainty: does any
 * of them look like this card in this condition (same name and number)?
 * Used to skip creating a product that might duplicate one.
 */
export function findLookalike(
  card: { name: string; number: string | null },
  condition: string,
  byNumber: Map<string, UnlinkedListing[]>,
): UnlinkedListing | null {
  if (!card.number) return null;
  const name = coreName(card.name);
  for (const l of byNumber.get(normalizeNumber(card.number)) ?? []) {
    if (!has(l.text, name)) continue;
    if (!condition || l.condition === null || l.condition === condition)
      return l;
  }
  return null;
}

export function indexUnlinked(
  listings: { title: string; tags: string[] }[],
): Map<string, UnlinkedListing[]> {
  const byNumber = new Map<string, UnlinkedListing[]>();
  for (const { title, tags } of listings) {
    const p = parseListing(title, tags);
    if (p.foreign) continue; // a Japanese/French card is a different product
    for (const n of p.numbers) {
      const list = byNumber.get(n) ?? [];
      list.push({
        title,
        numbers: p.numbers,
        condition: p.condition,
        text: p.text,
      });
      byNumber.set(n, list);
    }
  }
  return byNumber;
}

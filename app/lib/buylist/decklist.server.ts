// Decklist builder: a customer pastes a list of cards (a PTCGL / One Piece
// export or plain lines) and gets an offer for every card at once.
import type { Prisma } from "@prisma/client";
import prisma from "../../db.server";
import { normalizeSearch } from "../catalog/tcgcsv.server";
import { finishLabel } from "../catalog/templates";
import { getBuylistLines, lineForCard, loadOfferEnv, offerFor } from "./buylist.server";

export interface ParsedLine {
  raw: string;
  qty: number;
  name: string; // may be empty when only a number was given
  setCode: string | null; // PTCGL set code, e.g. "OBF"
  number: string | null; // "125", "58/102", "OP01-001", "SVP 85" -> "85"
}

const SECTION = /^(pok[eé]mon|trainer|energy|leader|character|event|stage|total cards|deck|sideboard)\b.*[:)]?\s*\d*\s*$/i;
const OP_NUMBER = /\b((?:OP|ST|EB|PRB|P)\d{0,2}-\d{3}[A-Z]?)\b/i;
const SLASH_NUMBER = /\b([A-Z]{0,6}\d{1,4}[a-z]?\/[A-Z]{0,6}\d{1,4})\b/;
const CODE_AND_NUMBER = /\s([A-Z][A-Z0-9]{1,4}(?:-[A-Z0-9]{1,3})?)\s+([A-Z]{0,3}\d{1,4}[a-z]?)$/;
const TRAILING_NUMBER = /\s#?(\d{1,4})$/;

/** Reads one line of a decklist. Returns null for blank lines and section headers. */
export function parseDecklistLine(line: string): ParsedLine | null {
  const raw = line.trim();
  if (!raw || raw.startsWith("#") || raw.startsWith("//") || SECTION.test(raw)) return null;
  let rest = raw.replace(/^[*•-]\s*/, "");
  let qty = 1;
  const q = /^(\d{1,3})\s*[x×]?\s+|^(\d{1,3})[x×]\s*|^[x×](\d{1,3})\s+/i.exec(rest);
  if (q) {
    qty = Number(q[1] ?? q[2] ?? q[3]);
    rest = rest.slice(q[0].length);
  } else {
    const tail = /\s+[x×]\s*(\d{1,3})$/i.exec(rest);
    if (tail) {
      qty = Number(tail[1]);
      rest = rest.slice(0, tail.index);
    }
  }
  rest = rest.replace(/\s+\(([A-Z0-9-]+)\)\s*$/, " $1").trim(); // "Zoro (OP01-025)"
  let setCode: string | null = null;
  let number: string | null = null;
  let m: RegExpExecArray | null;
  if ((m = OP_NUMBER.exec(rest))) {
    number = m[1].toUpperCase();
    rest = (rest.slice(0, m.index) + rest.slice(m.index + m[0].length)).trim();
  } else if ((m = SLASH_NUMBER.exec(rest))) {
    number = m[1];
    rest = (rest.slice(0, m.index) + rest.slice(m.index + m[0].length)).trim();
  } else if ((m = CODE_AND_NUMBER.exec(rest))) {
    setCode = m[1].toUpperCase();
    number = m[2];
    rest = rest.slice(0, m.index).trim();
  } else if ((m = TRAILING_NUMBER.exec(rest)) && rest.slice(0, m.index).trim()) {
    number = m[1];
    rest = rest.slice(0, m.index).trim();
  }
  const name = rest.replace(/[-–|,]+$/, "").trim();
  if (!name && !number) return null;
  return { raw, qty: Math.max(1, Math.min(99, qty)), name, setCode, number };
}

export function parseDecklist(text: string): ParsedLine[] {
  return text
    .split(/\r?\n/)
    .slice(0, 200)
    .map(parseDecklistLine)
    .filter((l): l is ParsedLine => l !== null);
}

/** "058/102" -> "58", "OP01-001" -> "OP01-001", "SV085" -> "SV85" */
const numKey = (n: string) => n.toUpperCase().split("/")[0].replace(/(^|[^0-9])0+(?=\d)/g, "$1");

export interface DecklistOption {
  value: string; // "cardId|finish|condition"
  label: string;
  cash: number;
  credit: number;
}

export interface DecklistRow {
  line: ParsedLine;
  status: "FOUND" | "AMBIGUOUS" | "NOT_FOUND" | "NOT_BUYING";
  card: { id: number; name: string; setName: string; number: string | null; imageUrl: string | null } | null;
  options: DecklistOption[]; // first = default (Near Mint of the first version)
  others: { id: number; label: string }[]; // other cards that also match
}

type Card = Prisma.CatalogCardGetPayload<{ include: { set: { select: { name: true; code: true } }; printings: true } }>;

function pickCandidates(line: ParsedLine, cards: Card[]): Card[] {
  const nameNorm = normalizeSearch(line.name);
  let list = cards;
  if (line.number) {
    const key = numKey(line.number);
    list = list.filter((c) => c.number && numKey(c.number) === key);
  }
  if (line.setCode) {
    const inSet = list.filter((c) => (c.set.code ?? "").toUpperCase() === line.setCode);
    if (inSet.length) list = inSet;
  }
  if (nameNorm) {
    const exact = list.filter((c) => normalizeSearch(c.name) === nameNorm);
    if (exact.length) list = exact;
  }
  return [...list].sort((a, b) => (b.releasedOn?.getTime() ?? 0) - (a.releasedOn?.getTime() ?? 0));
}

/** Matches every line to a catalog card and prices it with the buylist offers. */
export async function priceDecklist(shop: string, text: string): Promise<DecklistRow[]> {
  const lines = parseDecklist(text);
  const buyLines = await getBuylistLines(shop);
  const games = [...new Set(buyLines.map((l) => l.game))];
  if (!lines.length || !games.length) return lines.map((line) => ({ line, status: "NOT_BUYING", card: null, options: [], others: [] }));

  const include = { set: { select: { name: true, code: true } }, printings: true } as const;
  const found: Card[][] = [];
  for (const line of lines) {
    const words = normalizeSearch(line.name).split(" ").filter(Boolean);
    const where: Prisma.CatalogCardWhereInput = { game: { in: games }, isSealed: false };
    if (words.length) where.AND = words.map((w) => ({ searchText: { contains: w } }));
    if (line.number && OP_NUMBER.test(line.number)) where.number = { startsWith: line.number.split("-")[0], contains: line.number.split("-")[1] };
    else if (line.number && !words.length) where.number = { contains: line.number.split("/")[0].replace(/^0+/, "") };
    found.push(pickCandidates(line, await prisma.catalogCard.findMany({ where, include, take: 300 })));
  }
  const ids = [...new Set(found.flatMap((f) => f.slice(0, 4).map((c) => c.id)))];
  const env = await loadOfferEnv(shop, ids);

  return lines.map((line, i) => {
    const candidates = found[i];
    if (!candidates.length) return { line, status: "NOT_FOUND", card: null, options: [], others: [] };
    const card = candidates[0];
    const line_ = lineForCard(env.lines, card);
    const hidden = line_?.settings.hiddenConditions ?? [];
    const options: DecklistOption[] = [];
    // Near Mint of each version first, then the other conditions.
    for (const condition of ["NM", "LP", "MP", "HP", "DMG"].filter((c) => !hidden.includes(c)))
      for (const p of card.printings) {
        const r = offerFor(env, card, p.finish, condition);
        if ("reject" in r) continue;
        options.push({
          value: `${card.id}|${p.finish}|${condition}`,
          label: `${finishLabel(p.finish) || "Normal"} · ${condition} — ${r.cash.toFixed(2)} $ / ${r.credit.toFixed(2)} $ credit`,
          cash: r.cash,
          credit: r.credit,
        });
      }
    return {
      line,
      status: !options.length ? "NOT_BUYING" : candidates.length > 1 ? "AMBIGUOUS" : "FOUND",
      card: { id: card.id, name: card.name, setName: card.set.name, number: card.number, imageUrl: card.imageUrl?.replace("_in_1000x1000", "_200w") ?? null },
      options,
      others: candidates.slice(1, 4).map((c) => ({ id: c.id, label: `${c.name}${c.number ? ` ${c.number}` : ""} · ${c.set.name}` })),
    };
  });
}

// Client for TCGCSV (https://tcgcsv.com), a free daily mirror of TCGplayer's
// catalog and prices. No key needed. Updated once a day around 20:00 UTC.

export const TCGCSV_CATEGORY: Record<string, number> = {
  POKEMON: 3,
  ONE_PIECE: 68,
};
const BASE = "https://tcgcsv.com/tcgplayer";

export interface TcgGroup {
  groupId: number;
  name: string;
  abbreviation: string | null;
  isSupplemental: boolean;
  publishedOn: string | null;
  modifiedOn: string | null;
}

export interface TcgProduct {
  productId: number;
  name: string;
  cleanName?: string;
  imageUrl?: string | null;
  url?: string | null;
  groupId: number;
  modifiedOn?: string | null;
  presaleInfo?: { releasedOn?: string | null } | null;
  extendedData?: { name: string; value: string }[];
}

export interface TcgPrice {
  productId: number;
  subTypeName: string;
  lowPrice: number | null;
  midPrice: number | null;
  highPrice: number | null;
  marketPrice: number | null;
  directLowPrice: number | null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function getJson<T>(path: string): Promise<T[]> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(`${BASE}/${path}`, {
        headers: { "user-agent": "tcgpass-catalog-import" },
      });
      if (res.status === 404) return [];
      if (!res.ok) throw new Error(`TCGCSV ${path}: HTTP ${res.status}`);
      const body = (await res.json()) as {
        success?: boolean;
        results?: T[];
        errors?: unknown[];
      };
      return body.results ?? [];
    } catch (err) {
      lastError = err;
      await sleep(1000 * 2 ** attempt);
    }
  }
  throw lastError;
}

export const fetchGroups = (game: string) =>
  getJson<TcgGroup>(`${TCGCSV_CATEGORY[game]}/groups`);
export const fetchProducts = (game: string, groupId: number) =>
  getJson<TcgProduct>(`${TCGCSV_CATEGORY[game]}/${groupId}/products`);
export const fetchPrices = (game: string, groupId: number) =>
  getJson<TcgPrice>(`${TCGCSV_CATEGORY[game]}/${groupId}/prices`);

// ---------------------------------------------------------------------------
// Mapping to catalog rows
// ---------------------------------------------------------------------------

/** "ME06: Delta Reign" -> "Delta Reign"; "SV: Scarlet & Violet 151" -> "Scarlet & Violet 151". */
export function setDisplayName(name: string): string {
  const m = name.match(/^[A-Za-z0-9.\- ]{1,12}:\s+(.+)$/);
  return (m ? m[1] : name).trim();
}

export function normalizeSearch(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9/]+/g, " ")
    .trim();
}

export interface CardRow {
  id: number;
  game: string;
  setId: number;
  name: string;
  number: string | null;
  rarity: string | null;
  cardType: string | null;
  isSealed: boolean;
  imageUrl: string | null;
  url: string | null;
  releasedOn: string | null;
  searchText: string;
  details: Record<string, string>;
}

const MAIN_FIELDS = new Set(["Number", "Rarity", "Card Type", "CardType"]);

export function largeImage(productId: number): string {
  return `https://tcgplayer-cdn.tcgplayer.com/product/${productId}_in_1000x1000.jpg`;
}

export function cardFromProduct(game: string, p: TcgProduct): CardRow {
  const ext = new Map((p.extendedData ?? []).map((e) => [e.name, e.value]));
  const number = ext.get("Number")?.trim() || null;
  const rarity = ext.get("Rarity")?.trim() || null;
  // Pokémon names carry the number: "Masquerain - 003/103".
  let name = p.name.trim();
  if (number && name.endsWith(` - ${number}`))
    name = name.slice(0, -(number.length + 3)).trim();
  const details: Record<string, string> = {};
  for (const [k, v] of ext)
    if (!MAIN_FIELDS.has(k)) details[k] = v.replace(/<br\s*\/?>/gi, "\n");
  return {
    id: p.productId,
    game,
    setId: p.groupId,
    name,
    number,
    rarity,
    cardType: ext.get("Card Type") ?? ext.get("CardType") ?? null,
    isSealed: !rarity && !number,
    imageUrl: p.imageUrl ? largeImage(p.productId) : null,
    url: p.url ?? null,
    releasedOn: p.presaleInfo?.releasedOn ?? null,
    searchText: normalizeSearch(`${name} ${number ?? ""}`),
    details,
  };
}

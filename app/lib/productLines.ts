// Pure product-line matching logic (no database access), shared by the sync
// worker, webhooks and the admin "matches N products" preview.

export const GAMES = [
  { value: "POKEMON", label: "Pokémon" },
  { value: "ONE_PIECE", label: "One Piece" },
  { value: "OTHER", label: "Other" },
] as const;

export const LINE_KINDS = [
  { value: "SINGLES", label: "Singles" },
  { value: "SEALED", label: "Sealed product" },
  { value: "ACCESSORIES", label: "Accessories" },
  { value: "OTHER", label: "Other" },
] as const;

export interface LineRules {
  id: string;
  productTypes: string[];
  includeTags: string[];
  excludeTags: string[];
  skuPrefix: string | null;
  titleContains: string | null;
  priority: number;
  isActive: boolean;
}

export interface MatchableProduct {
  title: string;
  productType: string;
  tags: string[];
  skus: (string | null | undefined)[];
}

/** Case- and accent-insensitive comparison key ("Pokémon" == "pokemon"). */
export const norm = (s: string) =>
  s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toLowerCase();

/** A line with no rules at all would swallow every product, so it never matches. */
export function hasAnyRule(line: Omit<LineRules, "id" | "priority" | "isActive">): boolean {
  return (
    line.productTypes.length > 0 ||
    line.includeTags.length > 0 ||
    line.excludeTags.length > 0 ||
    Boolean(line.skuPrefix?.trim()) ||
    Boolean(line.titleContains?.trim())
  );
}

export function productMatchesLine(product: MatchableProduct, line: LineRules): boolean {
  if (!line.isActive || !hasAnyRule(line)) return false;

  const tags = new Set(product.tags.map(norm));

  if (line.productTypes.length > 0) {
    const type = norm(product.productType);
    if (!line.productTypes.some((t) => norm(t) === type)) return false;
  }
  if (line.includeTags.length > 0) {
    if (!line.includeTags.some((t) => tags.has(norm(t)))) return false;
  }
  if (line.excludeTags.some((t) => tags.has(norm(t)))) return false;

  const prefix = line.skuPrefix?.trim();
  if (prefix) {
    const p = norm(prefix);
    if (!product.skus.some((sku) => sku && norm(sku).startsWith(p))) return false;
  }
  const titleNeedle = line.titleContains?.trim();
  if (titleNeedle && !norm(product.title).includes(norm(titleNeedle))) return false;
  return true;
}

/** Lines sorted by priority (lowest first, then id for stability). */
export function sortLines<T extends LineRules>(lines: T[]): T[] {
  return [...lines].sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
}

/** Returns the id of the first matching line, or null. */
export function assignProductLine(product: MatchableProduct, lines: LineRules[]): string | null {
  for (const line of sortLines(lines)) {
    if (productMatchesLine(product, line)) return line.id;
  }
  return null;
}

/** Parses a comma- or newline-separated list from a form field. */
export function parseList(value: FormDataEntryValue | null | undefined): string[] {
  if (typeof value !== "string") return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of value.split(/[,\n]/)) {
    const item = raw.trim();
    if (item && !seen.has(item.toLowerCase())) {
      seen.add(item.toLowerCase());
      out.push(item);
    }
  }
  return out;
}

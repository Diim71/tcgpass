// Which listings automatic pricing may touch: raw single cards only.
// Sealed products and graded (slabbed) cards are always left alone, whatever
// the product line or rules say. Pure and client-safe.

export type Exclusion = "SEALED" | "GRADED";

export interface ListingInfo {
  title: string;
  productType?: string | null;
  tags?: string[] | null;
}

// A grading company followed by a grade, e.g. "PSA 10", "CGC 9.5", "BGS 10 Black
// Label", "TAG 10", "PSA Authentic", "CGC Pristine 10". "ACE SPEC" and "TAG TEAM"
// are card names, not grades, so a number (or Authentic/Pristine) must follow.
const GRADE_IN_TITLE =
  /\b(?:PSA|BGS|CGC|SGC|TAG|ACE|PCA|AGS|GMA|HGA|Beckett|MNT|CGA)\s*(?:-\s*)?(?:\d{1,2}(?:\.\d)?|Authentic|Auth|Pristine|Gem\s*Mint|Black\s*Label)\b/i;
const GRADED_TAGS = new Set(["graded", "graded cards", "graded card", "slab", "slabs", "slabbed", "gradée", "gradé", "cartes gradées"]);
const SEALED_TAGS = new Set(["sealed", "sealed products", "sealed product", "scellé", "produits scellés"]);
const SEALED_TYPE = /\bsealed\b|\bscell[ée]/i;
const GRADED_TYPE = /\bgraded\b|\bslab|\bgrad[ée]e?s?\b/i;

/** Detects a graded card from its title, tags or product type. */
export function isGradedListing(p: ListingInfo): boolean {
  const tags = (p.tags ?? []).map((t) => t.trim().toLowerCase());
  if (tags.some((t) => GRADED_TAGS.has(t) || GRADE_IN_TITLE.test(t))) return true;
  if (p.productType && GRADED_TYPE.test(p.productType) && !/\bungraded\b/i.test(p.productType)) return true;
  return GRADE_IN_TITLE.test(p.title);
}

export function isSealedListing(p: ListingInfo): boolean {
  const tags = (p.tags ?? []).map((t) => t.trim().toLowerCase());
  return tags.some((t) => SEALED_TAGS.has(t)) || (!!p.productType && SEALED_TYPE.test(p.productType));
}

/**
 * Why automatic pricing must skip this variant, or null when it's a raw single.
 * `card` is the catalog card it is linked to and `condition` the link's
 * condition ("" for sealed products created by the app).
 */
export function pricingExclusion(
  product: ListingInfo,
  card: { isSealed: boolean } | null,
  condition: string | null,
  lineKind?: string | null,
): Exclusion | null {
  if (card?.isSealed || condition === "" || lineKind === "SEALED" || isSealedListing(product)) return "SEALED";
  if (isGradedListing(product)) return "GRADED";
  return null;
}

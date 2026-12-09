// Links the shop's existing listings to catalog cards ("Imported" in the catalog).
import prisma from "../../db.server";
import {
  matchListing,
  normalizeNumber,
  parseListing,
  type CandidateCard,
  type MatchFailure,
} from "./listingMatch";

export interface MatchResult {
  scanned: number;
  linked: number;
  alreadyLinked: number;
  /** Listings that sell the same card, finish and condition as another listing. */
  duplicates: { productId: string; title: string; sameAs: string }[];
  finishWarnings: number;
  unmatched: Record<MatchFailure, number>;
  removedStaleLinks: number;
}

async function loadCandidates(
  game: string,
): Promise<Map<string, CandidateCard[]>> {
  const cards = await prisma.catalogCard.findMany({
    where: { game, isSealed: false, number: { not: null } },
    select: {
      id: true,
      name: true,
      number: true,
      set: { select: { name: true } },
      printings: { select: { finish: true } },
    },
  });
  const byNumber = new Map<string, CandidateCard[]>();
  for (const c of cards) {
    const key = normalizeNumber(c.number!);
    const list = byNumber.get(key) ?? [];
    list.push({
      id: c.id,
      name: c.name,
      number: c.number,
      setName: c.set.name,
      finishes: c.printings.map((p) => p.finish),
    });
    byNumber.set(key, list);
  }
  return byNumber;
}

export async function matchExistingListings(
  shop: string,
  game: string,
): Promise<MatchResult> {
  // Links to products that were deleted in Shopify are dropped, so those cards can be listed again.
  const stale = await prisma.$executeRaw`
    DELETE FROM "CatalogLink" l WHERE l.shop = ${shop}
    AND NOT EXISTS (SELECT 1 FROM "Product" p WHERE p.id = l."productId")`;

  const byNumber = await loadCandidates(game);
  const products = await prisma.product.findMany({
    where: { shop },
    select: {
      id: true,
      title: true,
      tags: true,
      variants: { select: { id: true }, orderBy: { position: "asc" }, take: 2 },
    },
    orderBy: { id: "asc" },
  });
  const existing = await prisma.catalogLink.findMany({
    where: { shop },
    select: { productId: true, cardId: true, finish: true, condition: true },
  });
  const linkedProducts = new Set(existing.map((l) => l.productId));
  const taken = new Map(
    existing.map((l) => [
      `${l.cardId}|${l.finish}|${l.condition}`,
      l.productId,
    ]),
  );
  const titles = new Map(products.map((p) => [p.id, p.title]));

  const result: MatchResult = {
    scanned: 0,
    linked: 0,
    alreadyLinked: 0,
    duplicates: [],
    finishWarnings: 0,
    unmatched: {
      FOREIGN: 0,
      SEALED: 0,
      NO_NUMBER: 0,
      NO_CARD: 0,
      AMBIGUOUS: 0,
    },
    removedStaleLinks: stale,
  };

  const toCreate: {
    shop: string;
    cardId: number;
    finish: string;
    condition: string;
    productId: string;
    variantId: string | null;
    source: string;
    warning: string | null;
  }[] = [];
  for (const p of products) {
    const parsed = parseListing(p.title, p.tags);
    if (parsed.game !== game) continue;
    result.scanned++;
    if (linkedProducts.has(p.id)) {
      result.alreadyLinked++;
      continue;
    }
    // Listings with several variants are handled by the catalog's own products only.
    if (p.variants.length !== 1) continue;
    const m = matchListing(parsed, byNumber);
    if ("failure" in m) {
      result.unmatched[m.failure]++;
      continue;
    }
    const key = `${m.match.cardId}|${m.match.finish}|${m.match.condition}`;
    const owner = taken.get(key);
    if (owner) {
      result.duplicates.push({
        productId: p.id,
        title: p.title,
        sameAs: titles.get(owner) ?? owner,
      });
      continue;
    }
    taken.set(key, p.id);
    if (m.match.warnings.includes("FINISH")) result.finishWarnings++;
    toCreate.push({
      shop,
      cardId: m.match.cardId,
      finish: m.match.finish,
      condition: m.match.condition,
      productId: p.id,
      variantId: p.variants[0]?.id ?? null,
      source: "IMPORTED",
      warning: m.match.warnings.length ? m.match.warnings.join(",") : null,
    });
  }

  for (let i = 0; i < toCreate.length; i += 500) {
    const res = await prisma.catalogLink.createMany({
      data: toCreate.slice(i, i + 500),
      skipDuplicates: true,
    });
    result.linked += res.count;
  }
  return result;
}

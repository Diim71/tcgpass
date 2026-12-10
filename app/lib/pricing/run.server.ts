// "Update prices": computes new retail prices for every variant linked to the
// catalog in priced product lines, then applies them in Shopify (or queues
// big changes for approval). Locked variants and missing prices are skipped.
import type { Prisma } from "@prisma/client";
import prisma from "../../db.server";
import { pricingExclusion } from "./eligibility";
import { gql, type AdminClient } from "../sync.server";
import { usdToStoreRate } from "../fx.server";
import { importCatalog } from "../catalog/import.server";
import {
  computePrice,
  decideChange,
  pricingWithDefaults,
  type PricingSettings,
  type SourcePrices,
} from "./engine";

export interface RunOptions {
  trigger: "MANUAL" | "SCHEDULE";
  dryRun?: boolean;
  productLineIds?: string[] | null;
  createdBy?: string | null;
  /** Import fresh TCGplayer prices first when they are older than this many hours. */
  refreshOlderThanHours?: number;
}

export interface RunCounts {
  considered: number;
  unchanged: number;
  applied: number;
  pending: number;
  preview: number;
  failed: number;
  locked: number;
  noPrice: number;
  ruleSkipped: number;
  decreaseBlocked: number;
  notLinked: number;
  sealed: number; // never priced automatically
  graded: number; // never priced automatically
}

const emptyCounts = (): RunCounts => ({
  considered: 0,
  unchanged: 0,
  applied: 0,
  pending: 0,
  preview: 0,
  failed: 0,
  locked: 0,
  noPrice: 0,
  ruleSkipped: 0,
  decreaseBlocked: 0,
  notLinked: 0,
  sealed: 0,
  graded: 0,
});

export interface PlannedPrice {
  productId: string;
  variantId: string;
  title: string;
  oldPrice: number;
  newPrice: number;
  changePct: number | null;
  basis: Prisma.InputJsonValue;
  decision: "APPLY" | "PENDING";
}

/** Everything that would change, without touching Shopify. */
export async function computeChanges(
  shop: string,
  lineIds: string[],
  profiles: Map<string, PricingSettings>,
  counts: RunCounts,
): Promise<PlannedPrice[]> {
  const products = await prisma.product.findMany({
    where: { shop, productLineId: { in: lineIds } },
    select: {
      id: true,
      title: true,
      productType: true,
      tags: true,
      productLineId: true,
      productLine: { select: { kind: true } },
      variants: {
        select: { id: true, title: true, price: true, inventoryQuantity: true },
      },
    },
  });
  const variantIds = products.flatMap((p) => p.variants.map((v) => v.id));
  const [links, locks] = await Promise.all([
    prisma.catalogLink.findMany({
      where: { shop, variantId: { in: variantIds } },
    }),
    prisma.priceLock.findMany({
      where: { shop, variantId: { in: variantIds } },
      select: { variantId: true },
    }),
  ]);
  const linkByVariant = new Map(links.map((l) => [l.variantId!, l]));
  const locked = new Set(locks.map((l) => l.variantId));
  const cards = await prisma.catalogCard.findMany({
    where: { id: { in: [...new Set(links.map((l) => l.cardId))] } },
    include: { set: { select: { name: true } }, printings: true },
  });
  const cardById = new Map(cards.map((c) => [c.id, c]));
  const rate = await usdToStoreRate();
  const d = (v: Prisma.Decimal | null) => (v === null ? null : Number(v));

  const planned: PlannedPrice[] = [];
  for (const p of products) {
    const settings = profiles.get(p.productLineId!)!;
    for (const v of p.variants) {
      const link = linkByVariant.get(v.id);
      // Raw singles only: sealed products and graded cards are never repriced.
      const excluded = pricingExclusion(
        p,
        link ? (cardById.get(link.cardId) ?? null) : null,
        link?.condition ?? null,
        p.productLine?.kind,
      );
      if (excluded) {
        counts[excluded === "SEALED" ? "sealed" : "graded"]++;
        continue;
      }
      if (!link) {
        counts.notLinked++;
        continue;
      }
      counts.considered++;
      if (locked.has(v.id)) {
        counts.locked++;
        continue;
      }
      const card = cardById.get(link.cardId);
      const printing = card?.printings.find((x) => x.finish === link.finish);
      if (!card || !printing) {
        counts.noPrice++;
        continue;
      }
      const prices: SourcePrices = {
        market: d(printing.marketPrice),
        low: d(printing.lowPrice),
        mid: d(printing.midPrice),
        high: d(printing.highPrice),
        directLow: d(printing.directLowPrice),
      };
      const r = computePrice(
        {
          prices,
          usdToStore: rate,
          name: card.name,
          setName: card.set.name,
          rarity: card.rarity,
          releasedOn: card.releasedOn,
          finish: link.finish,
          condition: link.condition,
          stock: v.inventoryQuantity,
        },
        settings,
      );
      if ("skip" in r) {
        if (r.skip === "NO_PRICE") counts.noPrice++;
        else counts.ruleSkipped++;
        continue;
      }
      const oldPrice = Number(v.price);
      const { decision, changePct } = decideChange(oldPrice, r.price, settings);
      if (decision === "UNCHANGED") {
        counts.unchanged++;
        continue;
      }
      if (decision === "DECREASE_BLOCKED") {
        counts.decreaseBlocked++;
        continue;
      }
      planned.push({
        productId: p.id,
        variantId: v.id,
        title: p.variants.length > 1 ? `${p.title} — ${v.title}` : p.title,
        oldPrice,
        newPrice: r.price,
        changePct,
        basis: {
          ...r.basis,
          cardId: card.id,
          finish: link.finish,
          condition: link.condition,
          prices: { ...prices },
        },
        decision,
      });
    }
  }
  return planned;
}

const BULK_UPDATE = `#graphql
  mutation SetPrices($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants) {
      productVariants { id price }
      userErrors { field message }
    }
  }`;

/** Pushes prices to Shopify, one call per product. Returns the ids that failed with their error. */
export async function pushPrices(
  admin: AdminClient,
  shop: string,
  items: { productId: string; variantId: string; price: number }[],
  onProgress?: (done: number, total: number) => Promise<void>,
): Promise<Map<string, string>> {
  const failed = new Map<string, string>();
  const byProduct = new Map<string, { variantId: string; price: number }[]>();
  for (const it of items)
    byProduct.set(it.productId, [...(byProduct.get(it.productId) ?? []), it]);
  let done = 0;
  for (const [productId, list] of byProduct) {
    try {
      const data = await gql(admin, BULK_UPDATE, {
        productId,
        variants: list.map((x) => ({
          id: x.variantId,
          price: x.price.toFixed(2),
        })),
      });
      const errs = data.productVariantsBulkUpdate.userErrors as {
        message: string;
      }[];
      if (errs.length) throw new Error(errs.map((e) => e.message).join("; "));
      for (const x of list)
        await prisma.variant.updateMany({
          where: { id: x.variantId },
          data: { price: x.price },
        });
    } catch (err) {
      for (const x of list)
        failed.set(
          x.variantId,
          (err instanceof Error ? err.message : String(err)).slice(0, 300),
        );
    }
    done += list.length;
    await onProgress?.(done, items.length);
  }
  return failed;
}

async function refreshCatalogPrices(lineIds: string[], olderThanHours: number) {
  const lines = await prisma.productLine.findMany({
    where: { id: { in: lineIds } },
    select: { game: true },
  });
  const games = [...new Set(lines.map((l) => l.game))].filter(
    (g) => g === "POKEMON" || g === "ONE_PIECE",
  );
  for (const game of games) {
    const row = await prisma.catalogGame.findUnique({ where: { game } });
    if (
      !row?.pricesAt ||
      Date.now() - row.pricesAt.getTime() > olderThanHours * 3600_000
    )
      await importCatalog(game);
  }
}

export async function runPricing(
  admin: AdminClient,
  shop: string,
  opts: RunOptions,
  onProgress?: (done: number, total: number, message: string) => Promise<void>,
) {
  const profileRows = await prisma.pricingProfile.findMany({
    where: {
      shop,
      enabled: true,
      ...(opts.productLineIds?.length
        ? { productLineId: { in: opts.productLineIds } }
        : {}),
    },
  });
  const profiles = new Map(
    profileRows.map((p) => [p.productLineId, pricingWithDefaults(p.settings)]),
  );
  if (opts.trigger === "SCHEDULE")
    for (const [id, s] of profiles) if (!s.runDaily) profiles.delete(id);
  const lineIds = [...profiles.keys()];

  const run = await prisma.pricingRun.create({
    data: {
      shop,
      trigger: opts.trigger,
      dryRun: !!opts.dryRun,
      createdBy: opts.createdBy ?? null,
    },
  });
  const counts = emptyCounts();
  try {
    if (lineIds.length === 0) {
      await prisma.pricingRun.update({
        where: { id: run.id },
        data: { status: "DONE", counts: { ...counts }, finishedAt: new Date() },
      });
      return { runId: run.id, counts, lines: 0 };
    }
    await onProgress?.(0, 0, "Getting today's TCGplayer prices…");
    await refreshCatalogPrices(lineIds, opts.refreshOlderThanHours ?? 20);

    await onProgress?.(0, 0, "Calculating prices…");
    const planned = await computeChanges(shop, lineIds, profiles, counts);

    // A new calculation replaces older changes still waiting for approval.
    await prisma.priceChange.updateMany({
      where: {
        shop,
        status: "PENDING",
        variantId: { in: planned.map((p) => p.variantId) },
      },
      data: { status: "SUPERSEDED" },
    });

    const toApply = opts.dryRun
      ? []
      : planned
          .filter((p) => p.decision === "APPLY")
          .map((p) => ({
            productId: p.productId,
            variantId: p.variantId,
            price: p.newPrice,
          }));
    const failed = await pushPrices(
      admin,
      shop,
      toApply,
      (done, total) =>
        onProgress?.(done, total, "Updating prices in Shopify…") ??
        Promise.resolve(),
    );

    const rows = planned.map((p) => {
      const status = opts.dryRun
        ? "PREVIEW"
        : p.decision === "PENDING"
          ? "PENDING"
          : failed.has(p.variantId)
            ? "FAILED"
            : "APPLIED";
      if (status === "PREVIEW") counts.preview++;
      else if (status === "PENDING") counts.pending++;
      else if (status === "FAILED") counts.failed++;
      else counts.applied++;
      return {
        shop,
        runId: run.id,
        productId: p.productId,
        variantId: p.variantId,
        title: p.title,
        oldPrice: p.oldPrice,
        newPrice: p.newPrice,
        changePct: p.changePct,
        basis: p.basis,
        status,
        error: failed.get(p.variantId) ?? null,
        appliedAt: status === "APPLIED" ? new Date() : null,
      };
    });
    for (let i = 0; i < rows.length; i += 500)
      await prisma.priceChange.createMany({ data: rows.slice(i, i + 500) });

    await prisma.pricingRun.update({
      where: { id: run.id },
      data: { status: "DONE", counts: { ...counts }, finishedAt: new Date() },
    });
    return { runId: run.id, counts, lines: lineIds.length };
  } catch (err) {
    await prisma.pricingRun.update({
      where: { id: run.id },
      data: { status: "FAILED", counts: { ...counts }, finishedAt: new Date() },
    });
    throw err;
  }
}

/** Approves (applies) or rejects changes waiting for approval. */
export async function decidePending(
  admin: AdminClient,
  shop: string,
  changeIds: string[] | "ALL",
  approve: boolean,
  actor: string,
) {
  const changes = await prisma.priceChange.findMany({
    where: {
      shop,
      status: "PENDING",
      ...(changeIds === "ALL" ? {} : { id: { in: changeIds } }),
    },
  });
  if (!approve) {
    await prisma.priceChange.updateMany({
      where: { id: { in: changes.map((c) => c.id) } },
      data: { status: "REJECTED", decidedBy: actor },
    });
    return { applied: 0, rejected: changes.length, failed: 0 };
  }
  // A price locked after the calculation stays as it is.
  const locked = new Set(
    (
      await prisma.priceLock.findMany({
        where: { shop, variantId: { in: changes.map((c) => c.variantId) } },
      })
    ).map((l) => l.variantId),
  );
  const ok = changes.filter((c) => !locked.has(c.variantId));
  const failed = await pushPrices(
    admin,
    shop,
    ok.map((c) => ({
      productId: c.productId,
      variantId: c.variantId,
      price: Number(c.newPrice),
    })),
  );
  for (const c of changes) {
    const status = locked.has(c.variantId)
      ? "REJECTED"
      : failed.has(c.variantId)
        ? "FAILED"
        : "APPLIED";
    await prisma.priceChange.update({
      where: { id: c.id },
      data: {
        status,
        decidedBy: actor,
        error:
          failed.get(c.variantId) ??
          (locked.has(c.variantId) ? "Price is locked" : null),
        appliedAt: status === "APPLIED" ? new Date() : null,
      },
    });
  }
  return {
    applied: ok.length - failed.size,
    rejected: changes.length - ok.length,
    failed: failed.size,
  };
}

/** Sets a product's price by hand (all its variants) and locks it so automatic updates leave it alone. */
export async function setManualPrice(
  admin: AdminClient,
  shop: string,
  productId: string,
  price: number,
  actor: string,
) {
  const variants = await prisma.variant.findMany({
    where: { shop, productId },
    select: { id: true },
  });
  if (!variants.length) throw new Error("Product not found");
  const failed = await pushPrices(
    admin,
    shop,
    variants.map((v) => ({ productId, variantId: v.id, price })),
  );
  if (failed.size) throw new Error([...failed.values()][0]);
  await lockVariants(
    shop,
    variants.map((v) => ({ variantId: v.id, productId })),
    actor,
    "MANUAL_PRICE",
  );
}

export async function lockVariants(
  shop: string,
  items: { variantId: string; productId: string }[],
  actor: string | null,
  reason = "LOCKED",
) {
  for (let i = 0; i < items.length; i += 1000) {
    await prisma.priceLock.createMany({
      data: items
        .slice(i, i + 1000)
        .map((x) => ({
          shop,
          variantId: x.variantId,
          productId: x.productId,
          lockedBy: actor,
          reason,
        })),
      skipDuplicates: true,
    });
  }
  // Pending changes for locked variants no longer apply.
  await prisma.priceChange.updateMany({
    where: {
      shop,
      status: "PENDING",
      variantId: { in: items.map((x) => x.variantId) },
    },
    data: { status: "REJECTED", error: "Price is locked" },
  });
}

export async function unlockVariants(shop: string, variantIds: string[]) {
  const res = await prisma.priceLock.deleteMany({
    where: { shop, variantId: { in: variantIds } },
  });
  return res.count;
}

export async function lineVariants(shop: string, productLineId: string) {
  const products = await prisma.product.findMany({
    where: { shop, productLineId },
    select: { id: true, variants: { select: { id: true } } },
  });
  return products.flatMap((p) =>
    p.variants.map((v) => ({ variantId: v.id, productId: p.id })),
  );
}


// ---------------------------------------------------------------------------
// Store-wide pause
// ---------------------------------------------------------------------------

export async function isPricingPaused(shop: string): Promise<boolean> {
  const state = await prisma.shopState.findUnique({ where: { shop }, select: { pricingPaused: true } });
  return !!state?.pricingPaused;
}

export async function setPricingPaused(shop: string, paused: boolean, actor: string | null) {
  const data = { pricingPaused: paused, pricingPausedAt: paused ? new Date() : null, pricingPausedBy: paused ? (actor ?? "staff") : null };
  await prisma.shopState.upsert({ where: { shop }, create: { shop, ...data }, update: data });
}

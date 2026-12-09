// Registry of background job handlers. Later phases add catalog imports,
// price updates and buylist recalculations here.
import { unauthenticated } from "../shopify.server";
import type { JobHandler } from "./jobs.server";
import { logActivity } from "./activity.server";
import {
  reassignAllProductLines,
  syncCollections,
  syncLocations,
  syncProducts,
} from "./sync.server";
import { importCatalog } from "./catalog/import.server";
import { matchExistingListings } from "./catalog/match.server";
import { createProducts, type CreateRequest } from "./catalog/create.server";
import { refreshUsdCad } from "./fx.server";
import { GAME_LABELS } from "./catalog/templates";

export const jobHandlers: Record<string, JobHandler> = {
  async SYNC_PRODUCTS(ctx) {
    const mode =
      (ctx.job.payload as { mode?: string })?.mode === "recent"
        ? "recent"
        : "full";
    const { admin } = await unauthenticated.admin(ctx.shop);
    const result = await syncProducts(
      admin,
      ctx.shop,
      mode,
      (done, total, message) => ctx.progress(done, total, message),
      {
        resumeId: ctx.checkpoint.bulkOperationId as string | undefined,
        onStarted: (id) => ctx.saveCheckpoint({ bulkOperationId: id }),
      },
    );
    await logActivity(
      ctx.shop,
      "system",
      "sync.products",
      `Synced ${result.products} products (${mode})`,
      { ...result },
    );
    return {
      status: result.orphanVariants > 0 ? "COMPLETED_WITH_ERRORS" : "SUCCEEDED",
      message:
        `${result.products} products, ${result.variants} variants` +
        (result.removed ? `, ${result.removed} removed` : "") +
        (result.orphanVariants
          ? `, ${result.orphanVariants} variants without a product were skipped`
          : ""),
      result: { ...result },
    };
  },

  async SYNC_COLLECTIONS(ctx) {
    const { admin } = await unauthenticated.admin(ctx.shop);
    const count = await syncCollections(admin, ctx.shop);
    return { message: `${count} collections` };
  },

  async SYNC_LOCATIONS(ctx) {
    const { admin } = await unauthenticated.admin(ctx.shop);
    const count = await syncLocations(admin, ctx.shop);
    return { message: `${count} locations` };
  },

  async ASSIGN_PRODUCT_LINES(ctx) {
    const { total, changed } = await reassignAllProductLines(
      ctx.shop,
      (done, t) => ctx.progress(done, t, "Matching products to product lines…"),
    );
    return {
      message: `${changed} of ${total} products changed product line`,
      result: { total, changed },
    };
  },

  async IMPORT_CATALOG(ctx) {
    const { game, force } = ctx.job.payload as {
      game: string;
      force?: boolean;
    };
    await refreshUsdCad().catch(() => undefined);
    const result = await importCatalog(game, {
      force,
      startAt: (ctx.checkpoint.setIndex as number | undefined) ?? 0,
      onSetDone: (i) =>
        i % 10 === 0 ? ctx.saveCheckpoint({ setIndex: i }) : Promise.resolve(),
      onProgress: (done, total, message) => ctx.progress(done, total, message),
    });
    // Link the store's existing listings to the (new) catalog cards.
    const matching = await matchExistingListings(ctx.shop, game);
    const label = GAME_LABELS[game] ?? game;
    await logActivity(
      ctx.shop,
      "system",
      "catalog.imported",
      `Imported the ${label} catalog`,
      { ...result },
    );
    return {
      message: `${label}: ${result.sets} sets, ${result.cards} cards (${result.setsUpdated} sets updated), ${result.printings} prices. ${matching.linked} existing listings matched.`,
      result: { ...result, matching: { ...matching } },
    };
  },

  async MATCH_LISTINGS(ctx) {
    const { game } = ctx.job.payload as { game: string };
    const r = await matchExistingListings(ctx.shop, game);
    const unmatched = Object.values(r.unmatched).reduce((a, b) => a + b, 0);
    return {
      message:
        `${r.linked} listings matched (${r.alreadyLinked} already were), ${unmatched} not matched` +
        (r.finishWarnings
          ? `, ${r.finishWarnings} with a finish warning`
          : "") +
        (r.duplicates.length
          ? `, ${r.duplicates.length} duplicate listings found`
          : ""),
      result: { ...r },
    };
  },

  async CREATE_PRODUCTS(ctx) {
    const req = ctx.job.payload as unknown as CreateRequest;
    const { admin } = await unauthenticated.admin(ctx.shop);
    const r = await createProducts(
      admin,
      ctx.shop,
      req,
      (done, total, message) => ctx.progress(done, total, message),
    );
    await logActivity(
      ctx.shop,
      ctx.job.createdBy ?? "system",
      "catalog.products_created",
      `Created ${r.created} products from the catalog`,
      {
        created: r.created,
        variantsAdded: r.variantsAdded,
        skippedExisting: r.skippedExisting,
        errors: r.errors.length,
      },
    );
    const parts = [`${r.created} created`];
    if (r.variantsAdded) parts.push(`${r.variantsAdded} variants added`);
    if (r.skippedExisting)
      parts.push(`${r.skippedExisting} skipped (already in your store)`);
    if (r.foundInShopify)
      parts.push(`${r.foundInShopify} found already in Shopify and linked`);
    if (r.possibleDuplicates.length)
      parts.push(
        `${r.possibleDuplicates.length} skipped (an existing listing looks like the same card; see details)`,
      );
    if (r.skuConflicts)
      parts.push(`${r.skuConflicts} skipped (SKU already used)`);
    if (r.missingPrice)
      parts.push(`${r.missingPrice} priced at your minimum (no market price)`);
    if (r.errors.length) parts.push(`${r.errors.length} failed`);
    const nothing = r.created + r.variantsAdded + r.foundInShopify === 0;
    return {
      status: r.errors.length
        ? "COMPLETED_WITH_ERRORS"
        : nothing
          ? "SKIPPED"
          : "SUCCEEDED",
      message: parts.join(", "),
      result: { ...r, matching: { ...r.matching } },
    };
  },
};

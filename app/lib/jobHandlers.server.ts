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

export const jobHandlers: Record<string, JobHandler> = {
  async SYNC_PRODUCTS(ctx) {
    const mode = (ctx.job.payload as { mode?: string })?.mode === "recent" ? "recent" : "full";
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
    await logActivity(ctx.shop, "system", "sync.products", `Synced ${result.products} products (${mode})`, { ...result });
    return {
      status: result.orphanVariants > 0 ? "COMPLETED_WITH_ERRORS" : "SUCCEEDED",
      message:
        `${result.products} products, ${result.variants} variants` +
        (result.removed ? `, ${result.removed} removed` : "") +
        (result.orphanVariants ? `, ${result.orphanVariants} variants without a product were skipped` : ""),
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
    const { total, changed } = await reassignAllProductLines(ctx.shop, (done, t) =>
      ctx.progress(done, t, "Matching products to product lines…"),
    );
    return { message: `${changed} of ${total} products changed product line`, result: { total, changed } };
  },
};

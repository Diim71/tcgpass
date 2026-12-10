import { afterAll, describe, expect, it, vi } from "vitest";

// If a paused job ever reached Shopify, this would throw and fail the test.
vi.mock("../app/shopify.server", () => ({
  unauthenticated: {
    admin: vi.fn(async () => {
      throw new Error("Shopify must not be called while pricing is paused");
    }),
  },
}));

import prisma from "../app/db.server";
import { jobHandlers } from "../app/lib/jobHandlers.server";
import type { JobContext } from "../app/lib/jobs.server";
import { isPricingPaused, setPricingPaused } from "../app/lib/pricing/run.server";

const SHOP = "pause-test.myshopify.com";
const ctx = (type: string, payload: object) =>
  ({
    shop: SHOP,
    job: { id: "j", type, payload, createdBy: "test" },
    checkpoint: null,
    saveCheckpoint: async () => undefined,
    progress: async () => undefined,
  }) as unknown as JobContext;

afterAll(async () => {
  await prisma.shopState.deleteMany({ where: { shop: SHOP } });
});

describe("pausing automatic pricing", () => {
  it("is off by default and can be turned on and off", async () => {
    expect(await isPricingPaused(SHOP)).toBe(false);
    await setPricingPaused(SHOP, true, "owner");
    expect(await isPricingPaused(SHOP)).toBe(true);
    const state = await prisma.shopState.findUniqueOrThrow({ where: { shop: SHOP } });
    expect(state.pricingPausedBy).toBe("owner");
  });

  it("skips price updates and approved changes without calling Shopify", async () => {
    await setPricingPaused(SHOP, true, "owner");
    const run = await jobHandlers.UPDATE_PRICES(ctx("UPDATE_PRICES", { trigger: "SCHEDULE" }));
    expect(run).toMatchObject({ status: "SKIPPED", message: expect.stringMatching(/paused/) });
    const apply = await jobHandlers.APPLY_PRICE_CHANGES(ctx("APPLY_PRICE_CHANGES", { ids: "ALL", approve: true }));
    expect(apply).toMatchObject({ status: "SKIPPED" });
  });

  it("runs again once turned back on", async () => {
    await setPricingPaused(SHOP, false, "owner");
    expect(await isPricingPaused(SHOP)).toBe(false);
    // Not paused: the job goes on to Shopify (the mock throws, proving it got past the check).
    await expect(jobHandlers.UPDATE_PRICES(ctx("UPDATE_PRICES", {}))).rejects.toThrow(/must not be called/);
  });
});

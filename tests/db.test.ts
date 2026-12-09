// Integration tests against a real Postgres (DATABASE_URL). Uses a throwaway shop name.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import prisma from "../app/db.server";
import { claimNextJob, enqueueJob, failJob, finishJob, requeueStaleJobs } from "../app/lib/jobs.server";
import { previewLine, reassignAllProductLines, syncProducts, upsertProducts, type AdminClient } from "../app/lib/sync.server";
import type { ProductRecord } from "../app/lib/shopifyMapping";

const SHOP = `test-${Date.now()}.myshopify.com`;

async function cleanup() {
  await prisma.product.deleteMany({ where: { shop: SHOP } });
  await prisma.productLine.deleteMany({ where: { shop: SHOP } });
  await prisma.job.deleteMany({ where: { shop: SHOP } });
  await prisma.shopState.deleteMany({ where: { shop: SHOP } });
}
beforeAll(cleanup);
afterAll(async () => {
  await cleanup();
  await prisma.$disconnect();
});

const product = (n: number, over: Partial<ProductRecord> = {}): ProductRecord => ({
  id: `gid://shopify/Product/${n}`,
  title: `Pokémon TCG - Card ${n} - NM`,
  handle: `card-${n}`,
  productType: "Pokémon Card",
  vendor: "",
  tags: ["NM"],
  status: "ACTIVE",
  imageUrl: null,
  shopifyUpdatedAt: null,
  variants: [
    { id: `gid://shopify/ProductVariant/${n}`, title: "Default Title", sku: `SKU${n}`, price: "1.50", compareAtPrice: null, inventoryQuantity: 1, inventoryItemId: null, options: [], position: 1 },
  ],
  ...over,
});

describe("job queue", () => {
  it("claims each job once, retries failures with backoff, then fails", async () => {
    const job = await enqueueJob(SHOP, "TEST", { a: 1 }, { maxAttempts: 2 });
    const dup = await enqueueJob(SHOP, "TEST", {}, { dedupe: true });
    expect(dup.id).toBe(job.id);

    const [c1, c2] = await Promise.all([claimNextJob(), claimNextJob()]);
    const claimed = [c1, c2].filter((j) => j?.shop === SHOP);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]!.status).toBe("PROCESSING");
    expect(claimed[0]!.attempts).toBe(1);

    await failJob(claimed[0]!, new Error("boom"));
    let row = await prisma.job.findUniqueOrThrow({ where: { id: job.id } });
    expect(row.status).toBe("QUEUED");
    expect(row.runAt.getTime()).toBeGreaterThan(Date.now());

    // Make it due again, claim and fail for the last time.
    await prisma.job.update({ where: { id: job.id }, data: { runAt: new Date(0) } });
    const again = await claimNextJob();
    expect(again?.id).toBe(job.id);
    await failJob(again!, new Error("boom 2"));
    row = await prisma.job.findUniqueOrThrow({ where: { id: job.id } });
    expect(row.status).toBe("FAILED");
    expect(row.error).toBe("boom 2");
  });

  it("finishes jobs and re-queues stale ones", async () => {
    const job = await enqueueJob(SHOP, "TEST2");
    await prisma.job.update({ where: { id: job.id }, data: { runAt: new Date(0) } });
    const claimed = await claimNextJob();
    expect(claimed?.id).toBe(job.id);
    await prisma.job.update({ where: { id: job.id }, data: { startedAt: new Date(Date.now() - 3600_000) } });
    expect(await requeueStaleJobs(30)).toBeGreaterThanOrEqual(1);
    const re = await claimNextJob();
    expect(re?.id).toBe(job.id);
    await finishJob(re!, { message: "ok" });
    const row = await prisma.job.findUniqueOrThrow({ where: { id: job.id } });
    expect(row.status).toBe("SUCCEEDED");
    expect(row.finishedAt).not.toBeNull();
  });
});

describe("products and product lines", () => {
  it("upserts products, replaces variants and assigns lines", async () => {
    const line = await prisma.productLine.create({
      data: { shop: SHOP, name: "Pokémon Singles", productTypes: ["pokemon card"], priority: 10 },
    });
    await upsertProducts(SHOP, [product(1), product(2, { productType: "Video Game", title: "Mario" })]);
    let p1 = await prisma.product.findUniqueOrThrow({ where: { id: "gid://shopify/Product/1" }, include: { variants: true } });
    expect(p1.productLineId).toBe(line.id);
    expect(p1.variants[0].price.toString()).toBe("1.5");

    // Variant replaced on update
    await upsertProducts(SHOP, [
      product(1, {
        variants: [{ id: "gid://shopify/ProductVariant/100", title: "LP", sku: "N", price: "2.00", compareAtPrice: "3.00", inventoryQuantity: 4, inventoryItemId: null, options: [], position: 1 }],
      }),
    ]);
    p1 = await prisma.product.findUniqueOrThrow({ where: { id: "gid://shopify/Product/1" }, include: { variants: true } });
    expect(p1.variants.map((v) => v.id)).toEqual(["gid://shopify/ProductVariant/100"]);

    const preview = await previewLine(
      SHOP,
      { name: "x", productTypes: [], includeTags: ["NM"], excludeTags: [], skuPrefix: null, titleContains: null, priority: 50, isActive: true } as never,
      null,
    );
    expect(preview.matches).toBe(2); // both products are tagged NM
    expect(preview.claimedByOtherLines).toBe(1); // product 1 is taken by the priority-10 line

    await prisma.productLine.update({ where: { id: line.id }, data: { isActive: false } });
    const res = await reassignAllProductLines(SHOP);
    expect(res).toEqual({ total: 2, changed: 1 });
    p1 = await prisma.product.findUniqueOrThrow({ where: { id: "gid://shopify/Product/1" }, include: { variants: true } });
    expect(p1.productLineId).toBeNull();
  });

  it("full bulk sync mirrors Shopify and removes deleted products", async () => {
    const jsonl = [
      { id: "gid://shopify/Product/1", title: "Card 1 renamed", handle: "c1", productType: "Pokémon Card", vendor: "", tags: [], status: "ACTIVE", updatedAt: null, featuredMedia: null },
      { id: "gid://shopify/ProductVariant/100", title: "Default Title", sku: "N", price: "5.00", inventoryQuantity: 2, position: 1, inventoryItem: { id: "gid://shopify/InventoryItem/1" }, selectedOptions: [], __parentId: "gid://shopify/Product/1" },
      { id: "gid://shopify/Product/3", title: "New card", handle: "c3", productType: "", vendor: "", tags: [], status: "ACTIVE", updatedAt: null, featuredMedia: null },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n");

    const calls: string[] = [];
    const admin: AdminClient = {
      graphql: async (query: string) => {
        calls.push(query.includes("bulkOperationRunQuery") ? "run" : "poll");
        const body = query.includes("bulkOperationRunQuery")
          ? { data: { bulkOperationRunQuery: { bulkOperation: { id: "gid://shopify/BulkOperation/1", status: "CREATED" }, userErrors: [] } } }
          : { data: { node: { id: "gid://shopify/BulkOperation/1", status: "COMPLETED", errorCode: null, objectCount: "3", url: "https://storage.example/bulk.jsonl", partialDataUrl: null } } };
        return new Response(JSON.stringify(body));
      },
    };
    const fetchMock = vi.fn(async () => new Response(jsonl));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const result = await syncProducts(admin, SHOP, "full");
      expect(result).toMatchObject({ mode: "full", products: 2, variants: 1, removed: 1, orphanVariants: 0 });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(calls).toEqual(["run", "poll"]);
    const ids = (await prisma.product.findMany({ where: { shop: SHOP }, orderBy: { id: "asc" } })).map((p) => p.id);
    expect(ids).toEqual(["gid://shopify/Product/1", "gid://shopify/Product/3"]);
    const state = await prisma.shopState.findUniqueOrThrow({ where: { shop: SHOP } });
    expect(state.productsSyncedAt).not.toBeNull();
  }, 20_000);
});

describe("paged sync fallback", () => {
  it("pages through products when bulk queries are not enabled for the app", async () => {
    const v = (id: number) => ({ id: `gid://shopify/ProductVariant/${id}`, title: `V${id}`, sku: `S${id}`, price: "2.00", compareAtPrice: null, inventoryQuantity: 1, position: id, inventoryItem: { id: `gid://shopify/InventoryItem/${id}` }, selectedOptions: [] });
    const p = (id: number, variants: unknown[], hasNextPage = false) => ({
      id: `gid://shopify/Product/${id}`, title: `Pokémon TCG - Paged ${id}`, handle: `p${id}`, productType: "", vendor: "", tags: [], status: "ACTIVE", updatedAt: null, featuredMedia: null,
      variants: { nodes: variants, pageInfo: { hasNextPage, endCursor: hasNextPage ? "vc1" : null } },
    });
    const calls: string[] = [];
    const admin: AdminClient = {
      graphql: async (query: string, opts?: { variables?: Record<string, unknown> }) => {
        let body: unknown;
        if (query.includes("bulkOperationRunQuery")) {
          calls.push("bulk");
          body = { errors: [{ message: "Access denied for bulkOperationRunQuery field. Required access: see docs" }] };
        } else if (query.includes("MoreVariants")) {
          calls.push("variants");
          body = { data: { product: { variants: { nodes: [v(12)], pageInfo: { hasNextPage: false, endCursor: null } } } } };
        } else if (query.includes("bulkOperation")) {
          calls.push("status");
          body = { data: { currentBulkOperation: null, node: null } };
        } else {
          const after = opts?.variables?.after;
          calls.push(`page:${after ?? "start"}`);
          body = after
            ? { data: { products: { nodes: [p(202, [v(21)])], pageInfo: { hasNextPage: false, endCursor: null } } } }
            : { data: { products: { nodes: [p(201, [v(11)], true)], pageInfo: { hasNextPage: true, endCursor: "c1" } } } };
        }
        return new Response(JSON.stringify(body));
      },
    };
    const result = await syncProducts(admin, SHOP, "full");
    expect(result).toMatchObject({ mode: "full", products: 2, variants: 3 });
    expect(calls.filter((c) => c !== "status")).toEqual(["bulk", "page:start", "variants", "page:c1"]);
    const saved = await prisma.product.findUniqueOrThrow({ where: { id: "gid://shopify/Product/201" }, include: { variants: true } });
    expect(saved.variants.map((x) => x.sku).sort()).toEqual(["S11", "S12"]);
  }, 20_000);
});

describe("resumable bulk sync", () => {
  it("re-uses a finished export from an interrupted attempt instead of starting a new one", async () => {
    const calls: string[] = [];
    const admin: AdminClient = {
      graphql: async (query: string) => {
        calls.push(query.includes("bulkOperationRunQuery") ? "run" : "poll");
        const body = { data: { node: { id: "gid://shopify/BulkOperation/9", status: "COMPLETED", errorCode: null, objectCount: "0", url: null, partialDataUrl: null } } };
        return new Response(JSON.stringify(body));
      },
    };
    const result = await syncProducts(admin, SHOP, "recent", undefined, { resumeId: "gid://shopify/BulkOperation/9" });
    expect(calls).toEqual(["poll"]);
    expect(result.products).toBe(0);
  });

  it("starts a new export when the saved one expired, and reports its id", async () => {
    const calls: string[] = [];
    const started: string[] = [];
    const admin: AdminClient = {
      graphql: async (query: string, opts?: { variables?: Record<string, unknown> }) => {
        if (query.includes("bulkOperationRunQuery")) {
          calls.push("run");
          return new Response(JSON.stringify({ data: { bulkOperationRunQuery: { bulkOperation: { id: "gid://shopify/BulkOperation/10", status: "CREATED" }, userErrors: [] } } }));
        }
        calls.push(`poll:${opts?.variables?.id}`);
        const expired = opts?.variables?.id === "gid://shopify/BulkOperation/9";
        return new Response(JSON.stringify({ data: { node: { id: opts?.variables?.id, status: expired ? "EXPIRED" : "COMPLETED", errorCode: null, objectCount: "0", url: null, partialDataUrl: null } } }));
      },
    };
    await syncProducts(admin, SHOP, "recent", undefined, {
      resumeId: "gid://shopify/BulkOperation/9",
      onStarted: async (id) => {
        started.push(id);
      },
    });
    expect(calls).toEqual(["poll:gid://shopify/BulkOperation/9", "run", "poll:gid://shopify/BulkOperation/10"]);
    expect(started).toEqual(["gid://shopify/BulkOperation/10"]);
  }, 20_000);
});

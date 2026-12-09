// Shopify → app database sync: products (bulk export), collections, locations,
// and product-line assignment.
import { Prisma } from "@prisma/client";
import prisma from "../db.server";
import {
  assignProductLine,
  productMatchesLine,
  type LineRules,
} from "./productLines";
import {
  BulkProductCollector,
  PRODUCT_FIELDS,
  productFromGraphql,
  productsBulkQuery,
  VARIANT_FIELDS,
  type ProductRecord,
} from "./shopifyMapping";

/** Minimal shape of the Admin GraphQL client returned by the Shopify app package. */
export interface AdminClient {
  graphql: (
    query: string,
    options?: { variables?: Record<string, unknown> },
  ) => Promise<Response>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function gql<T = any>(
  admin: AdminClient,
  query: string,
  variables?: Record<string, unknown>,
): Promise<T> {
  // Shopify answers THROTTLED when the app's query budget runs out; it refills
  // within seconds, so wait and try again.
  for (let attempt = 0; ; attempt++) {
    let json: { data?: unknown; errors?: unknown[] };
    try {
      const res = await admin.graphql(query, variables ? { variables } : undefined);
      json = await res.json();
    } catch (err) {
      if (attempt < 6 && /throttled/i.test(String((err as Error)?.message ?? err))) {
        await sleep(2000 * (attempt + 1));
        continue;
      }
      throw err;
    }
    if (json.errors?.length) {
      const text = JSON.stringify(json.errors);
      if (attempt < 6 && /THROTTLED/i.test(text)) {
        await sleep(2000 * (attempt + 1));
        continue;
      }
      throw new Error(`Shopify GraphQL error: ${text.slice(0, 500)}`);
    }
    return json.data as T;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Product lines
// ---------------------------------------------------------------------------

export async function loadLineRules(shop: string): Promise<LineRules[]> {
  return prisma.productLine.findMany({
    where: { shop },
    select: {
      id: true,
      productTypes: true,
      includeTags: true,
      excludeTags: true,
      skuPrefix: true,
      titleContains: true,
      priority: true,
      isActive: true,
    },
  });
}

function lineFor(product: ProductRecord, lines: LineRules[]) {
  return assignProductLine(
    {
      title: product.title,
      productType: product.productType,
      tags: product.tags,
      skus: product.variants.map((v) => v.sku),
    },
    lines,
  );
}

/** Recomputes the product line of every product in the shop. */
export async function reassignAllProductLines(
  shop: string,
  onProgress?: (done: number, total: number) => Promise<void>,
): Promise<{ total: number; changed: number }> {
  const lines = await loadLineRules(shop);
  const total = await prisma.product.count({ where: { shop } });
  let cursor: string | undefined;
  let done = 0;
  let changed = 0;

  for (;;) {
    const batch = await prisma.product.findMany({
      where: { shop },
      select: {
        id: true,
        title: true,
        productType: true,
        tags: true,
        productLineId: true,
        variants: { select: { sku: true } },
      },
      orderBy: { id: "asc" },
      take: 500,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    });
    if (batch.length === 0) break;

    const updates = new Map<string | null, string[]>();
    for (const p of batch) {
      const lineId = assignProductLine(
        {
          title: p.title,
          productType: p.productType,
          tags: p.tags,
          skus: p.variants.map((v) => v.sku),
        },
        lines,
      );
      if (lineId !== p.productLineId) {
        const ids = updates.get(lineId) ?? [];
        ids.push(p.id);
        updates.set(lineId, ids);
        changed++;
      }
    }
    for (const [lineId, ids] of updates) {
      await prisma.product.updateMany({
        where: { id: { in: ids } },
        data: { productLineId: lineId },
      });
    }
    done += batch.length;
    cursor = batch[batch.length - 1].id;
    await onProgress?.(done, total);
  }
  return { total, changed };
}

// ---------------------------------------------------------------------------
// Products
// ---------------------------------------------------------------------------

/** Upserts products and replaces their variants. */
export async function upsertProducts(
  shop: string,
  products: ProductRecord[],
  lines?: LineRules[],
) {
  const rules = lines ?? (await loadLineRules(shop));
  const now = new Date();
  for (let i = 0; i < products.length; i += 100) {
    const chunk = products.slice(i, i + 100);
    await prisma.$transaction([
      ...chunk.map((p) => {
        const data = {
          shop,
          title: p.title,
          handle: p.handle,
          productType: p.productType,
          vendor: p.vendor,
          tags: p.tags,
          status: p.status,
          imageUrl: p.imageUrl,
          shopifyUpdatedAt: p.shopifyUpdatedAt,
          syncedAt: now,
          productLineId: lineFor(p, rules),
        };
        return prisma.product.upsert({
          where: { id: p.id },
          create: { id: p.id, ...data },
          update: data,
        });
      }),
      prisma.variant.deleteMany({
        where: { productId: { in: chunk.map((p) => p.id) } },
      }),
      prisma.variant.createMany({
        data: chunk.flatMap((p) =>
          p.variants.map((v) => ({
            id: v.id,
            shop,
            productId: p.id,
            title: v.title,
            sku: v.sku,
            price: new Prisma.Decimal(v.price || "0"),
            compareAtPrice: v.compareAtPrice
              ? new Prisma.Decimal(v.compareAtPrice)
              : null,
            inventoryQuantity: v.inventoryQuantity,
            inventoryItemId: v.inventoryItemId,
            options: v.options,
            position: v.position,
          })),
        ),
        skipDuplicates: true,
      }),
    ]);
  }
}

export async function deleteProduct(shop: string, productId: string) {
  await prisma.product.deleteMany({ where: { shop, id: productId } });
}

interface BulkOperationState {
  id: string;
  status: string;
  errorCode: string | null;
  objectCount: string;
  url: string | null;
  partialDataUrl: string | null;
}

const BULK_STATUS_QUERY = `#graphql
  query BulkStatus($id: ID!) {
    node(id: $id) {
      ... on BulkOperation { id status errorCode objectCount url partialDataUrl }
    }
  }`;

export interface BulkResume {
  /** A bulk operation started by an earlier, interrupted attempt. */
  resumeId?: string | null;
  /** Called with the new operation id so the caller can save it. */
  onStarted?: (id: string) => Promise<void>;
}

async function runBulkQuery(
  admin: AdminClient,
  query: string,
  onPoll?: (objectCount: number) => Promise<void>,
  resume?: BulkResume,
): Promise<BulkOperationState> {
  if (resume?.resumeId) {
    // Results stay available for 7 days, so an interrupted sync can pick up
    // the export it already started instead of starting a new one.
    const data = await gql(admin, BULK_STATUS_QUERY, { id: resume.resumeId });
    const op = data.node as BulkOperationState | null;
    if (op && ["CREATED", "RUNNING", "COMPLETED"].includes(op.status)) {
      return op.status === "COMPLETED" ? op : pollBulk(admin, op.id, onPoll);
    }
  }
  const started = await gql(
    admin,
    `#graphql
    mutation RunBulk($query: String!) {
      bulkOperationRunQuery(query: $query, groupObjects: false) {
        bulkOperation { id status }
        userErrors { field message }
      }
    }`,
    { query },
  );
  const payload = started.bulkOperationRunQuery;
  if (payload.userErrors?.length) {
    throw new Error(
      `Bulk export refused: ${payload.userErrors.map((e: { message: string }) => e.message).join("; ")}`,
    );
  }
  const id: string = payload.bulkOperation.id;
  await resume?.onStarted?.(id);
  return pollBulk(admin, id, onPoll);
}

async function pollBulk(
  admin: AdminClient,
  id: string,
  onPoll?: (objectCount: number) => Promise<void>,
): Promise<BulkOperationState> {
  const deadline = Date.now() + 60 * 60_000;
  let delay = 2000;
  while (Date.now() < deadline) {
    await sleep(delay);
    delay = Math.min(delay * 1.5, 15_000);
    const data = await gql(admin, BULK_STATUS_QUERY, { id });
    const op = data.node as BulkOperationState;
    await onPoll?.(Number(op.objectCount ?? 0));
    if (op.status === "COMPLETED") return op;
    if (["FAILED", "CANCELED", "EXPIRED"].includes(op.status)) {
      throw new Error(
        `Bulk export ${op.status.toLowerCase()} (${op.errorCode ?? "no error code"})`,
      );
    }
  }
  throw new Error("Bulk export did not finish within 60 minutes");
}

export interface ProductSyncResult {
  mode: "full" | "recent";
  products: number;
  variants: number;
  removed: number;
  orphanVariants: number;
}

/**
 * Exports products with a bulk operation and mirrors them in the database.
 * Full mode also removes products that no longer exist in Shopify.
 */
export async function syncProducts(
  admin: AdminClient,
  shop: string,
  mode: "full" | "recent",
  onProgress?: (done: number, total: number, message: string) => Promise<void>,
  resume?: BulkResume,
): Promise<ProductSyncResult> {
  const runStart = new Date();
  let search: string | undefined;
  if (mode === "recent") {
    const state = await prisma.shopState.findUnique({ where: { shop } });
    // Overlap by an hour so edits made during the previous sync are not missed.
    const since = state?.productsSyncedAt
      ? new Date(state.productsSyncedAt.getTime() - 60 * 60_000)
      : null;
    if (since) search = `updated_at:>'${since.toISOString()}'`;
  }

  let products: ProductRecord[];
  let orphanVariants = 0;
  try {
    ({ products, orphanVariants } = await exportProductsInBulk(
      admin,
      search,
      onProgress,
      resume,
    ));
  } catch (err) {
    if (!isBulkAccessDenied(err)) throw err;
    // Bulk queries must be enabled per app in the Dev Dashboard, and Shopify
    // turns them off again after 31 days without use. Fall back to paging.
    products = await fetchProductsPaged(admin, search, onProgress);
  }

  const lines = await loadLineRules(shop);
  const total = products.length;
  for (let i = 0; i < total; i += 500) {
    await upsertProducts(shop, products.slice(i, i + 500), lines);
    await onProgress?.(Math.min(i + 500, total), total, `Saving products…`);
  }

  let removed = 0;
  if (mode === "full") {
    const res = await prisma.product.deleteMany({
      where: { shop, syncedAt: { lt: runStart } },
    });
    removed = res.count;
  }

  await prisma.shopState.upsert({
    where: { shop },
    create: { shop, productsSyncedAt: runStart },
    update: { productsSyncedAt: runStart },
  });

  return {
    mode,
    products: total,
    variants: products.reduce((n, p) => n + p.variants.length, 0),
    removed,
    orphanVariants,
  };
}

export function isBulkAccessDenied(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /access denied for bulkOperationRunQuery/i.test(msg);
}

async function exportProductsInBulk(
  admin: AdminClient,
  search: string | undefined,
  onProgress:
    | ((done: number, total: number, message: string) => Promise<void>)
    | undefined,
  resume: BulkResume | undefined,
): Promise<{ products: ProductRecord[]; orphanVariants: number }> {
  const op = await runBulkQuery(
    admin,
    productsBulkQuery(search),
    (count) =>
      onProgress?.(
        0,
        0,
        `Shopify is exporting products (${count} rows so far)…`,
      ) ?? Promise.resolve(),
    resume,
  );

  const collector = new BulkProductCollector();
  if (op.url) {
    const res = await fetch(op.url);
    if (!res.ok || !res.body)
      throw new Error(`Could not download bulk export (HTTP ${res.status})`);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        collector.push(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
      }
    }
    collector.push(buffer);
  }
  return collector.finish();
}

const PRODUCTS_PAGE_QUERY = `#graphql
  query ProductsPage($after: String, $query: String) {
    products(first: 50, after: $after, query: $query) {
      nodes {
        ${PRODUCT_FIELDS}
        variants(first: 10) {
          nodes { ${VARIANT_FIELDS} }
          pageInfo { hasNextPage endCursor }
        }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

const MORE_VARIANTS_QUERY = `#graphql
  query MoreVariants($id: ID!, $after: String) {
    product(id: $id) {
      variants(first: 100, after: $after) {
        nodes { ${VARIANT_FIELDS} }
        pageInfo { hasNextPage endCursor }
      }
    }
  }`;

/** Slower export that pages through products 50 at a time (no bulk access needed). */
export async function fetchProductsPaged(
  admin: AdminClient,
  search: string | undefined,
  onProgress?: (done: number, total: number, message: string) => Promise<void>,
): Promise<ProductRecord[]> {
  const products: ProductRecord[] = [];
  let after: string | null = null;
  do {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const data: any = await gql(admin, PRODUCTS_PAGE_QUERY, {
      after,
      query: search ?? null,
    });
    for (const node of data.products.nodes) {
      const record = productFromGraphql({
        ...node,
        variants: {
          edges: node.variants.nodes.map((n: unknown) => ({ node: n })),
        },
      });
      // Rare: products with more than 10 variants need extra pages.
      let vPage = node.variants.pageInfo;
      while (vPage.hasNextPage) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const more: any = await gql(admin, MORE_VARIANTS_QUERY, {
          id: node.id,
          after: vPage.endCursor,
        });
        const extra = productFromGraphql({
          id: node.id,
          variants: {
            edges: more.product.variants.nodes.map((n: unknown) => ({
              node: n,
            })),
          },
        });
        record.variants.push(...extra.variants);
        vPage = more.product.variants.pageInfo;
      }
      products.push(record);
    }
    await onProgress?.(
      0,
      0,
      `Reading products from Shopify (${products.length} so far)…`,
    );
    after = data.products.pageInfo.hasNextPage
      ? data.products.pageInfo.endCursor
      : null;
  } while (after);
  return products;
}

// ---------------------------------------------------------------------------
// Collections and locations (small, paginated)
// ---------------------------------------------------------------------------

export async function syncCollections(
  admin: AdminClient,
  shop: string,
): Promise<number> {
  const runStart = new Date();
  let after: string | null = null;
  let count = 0;
  do {
    const data: {
      collections: {
        nodes: {
          id: string;
          title: string;
          handle: string;
          productsCount: { count: number } | null;
        }[];
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
      };
    } = await gql(
      admin,
      `#graphql
      query Collections($after: String) {
        collections(first: 100, after: $after) {
          nodes { id title handle productsCount { count } }
          pageInfo { hasNextPage endCursor }
        }
      }`,
      { after },
    );
    for (const c of data.collections.nodes) {
      const row = {
        shop,
        title: c.title,
        handle: c.handle,
        productsCount: c.productsCount?.count ?? 0,
        syncedAt: runStart,
      };
      await prisma.collection.upsert({
        where: { id: c.id },
        create: { id: c.id, ...row },
        update: row,
      });
      count++;
    }
    after = data.collections.pageInfo.hasNextPage
      ? data.collections.pageInfo.endCursor
      : null;
  } while (after);

  await prisma.collection.deleteMany({
    where: { shop, syncedAt: { lt: runStart } },
  });
  await prisma.shopState.upsert({
    where: { shop },
    create: { shop, collectionsSyncedAt: runStart },
    update: { collectionsSyncedAt: runStart },
  });
  return count;
}

export async function syncLocations(
  admin: AdminClient,
  shop: string,
): Promise<number> {
  const runStart = new Date();
  let after: string | null = null;
  let count = 0;
  do {
    const data: {
      locations: {
        nodes: { id: string; name: string; isActive: boolean }[];
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
      };
    } = await gql(
      admin,
      `#graphql
      query Locations($after: String) {
        locations(first: 100, after: $after, includeInactive: true) {
          nodes { id name isActive }
          pageInfo { hasNextPage endCursor }
        }
      }`,
      { after },
    );
    for (const l of data.locations.nodes) {
      const row = {
        shop,
        name: l.name,
        isActive: l.isActive,
        syncedAt: runStart,
      };
      await prisma.location.upsert({
        where: { id: l.id },
        create: { id: l.id, ...row },
        update: row,
      });
      count++;
    }
    after = data.locations.pageInfo.hasNextPage
      ? data.locations.pageInfo.endCursor
      : null;
  } while (after);

  await prisma.location.deleteMany({
    where: { shop, syncedAt: { lt: runStart } },
  });
  await prisma.shopState.upsert({
    where: { shop },
    create: { shop, locationsSyncedAt: runStart },
    update: { locationsSyncedAt: runStart },
  });
  return count;
}

// ---------------------------------------------------------------------------
// Product line preview (used by the editor before saving)
// ---------------------------------------------------------------------------

export interface LinePreview {
  matches: number;
  /** Matches that a higher-priority line would take instead. */
  claimedByOtherLines: number;
  samples: { id: string; title: string; productType: string }[];
}

export async function previewLine(
  shop: string,
  draft: Omit<LineRules, "id">,
  editingLineId: string | null,
): Promise<LinePreview> {
  const others = (await loadLineRules(shop)).filter(
    (l) => l.id !== editingLineId,
  );
  const candidate: LineRules = {
    ...draft,
    id: editingLineId ?? "__draft__",
    isActive: true,
  };
  const all = [...others, candidate];

  let matches = 0;
  let claimed = 0;
  const samples: LinePreview["samples"] = [];
  let cursor: string | undefined;
  for (;;) {
    const batch = await prisma.product.findMany({
      where: { shop },
      select: {
        id: true,
        title: true,
        productType: true,
        tags: true,
        variants: { select: { sku: true } },
      },
      orderBy: { id: "asc" },
      take: 1000,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    });
    if (batch.length === 0) break;
    for (const p of batch) {
      const m = {
        title: p.title,
        productType: p.productType,
        tags: p.tags,
        skus: p.variants.map((v) => v.sku),
      };
      if (!productMatchesLine(m, candidate)) continue;
      matches++;
      if (assignProductLine(m, all) !== candidate.id) claimed++;
      else if (samples.length < 10)
        samples.push({ id: p.id, title: p.title, productType: p.productType });
    }
    cursor = batch[batch.length - 1].id;
  }
  return { matches, claimedByOtherLines: claimed, samples };
}

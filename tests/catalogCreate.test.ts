// End-to-end "Create products" against a real Postgres with a fake Shopify:
// proves that nothing the store already sells is ever created twice.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import prisma from "../app/db.server";
import { createProducts } from "../app/lib/catalog/create.server";
import type { AdminClient } from "../app/lib/sync.server";

const SHOP = `create-test-${Date.now()}.myshopify.com`;
const SET_ID = 990_000_001;
const CARD_A = 990_000_101; // already sold by an existing listing (NM Holofoil)
const CARD_B = 990_000_102; // new card

async function cleanup() {
  await prisma.catalogLink.deleteMany({ where: { shop: SHOP } });
  await prisma.product.deleteMany({ where: { shop: SHOP } });
  await prisma.catalogSet.deleteMany({ where: { id: SET_ID } });
}

beforeAll(async () => {
  await cleanup();
  await prisma.exchangeRate.upsert({
    where: { pair: "USDCAD" },
    create: { pair: "USDCAD", rate: 1.4, asOf: new Date() },
    update: { rate: 1.4, asOf: new Date() },
  });
  await prisma.catalogSet.create({
    data: {
      id: SET_ID,
      game: "POKEMON",
      name: "Test Rising",
      fullName: "TR: Test Rising",
      code: "TR",
      cardCount: 2,
    },
  });
  for (const [id, name, number] of [
    [CARD_A, "Testmon ex", "015/086"],
    [CARD_B, "Otherling", "020/086"],
  ] as const) {
    await prisma.catalogCard.create({
      data: {
        id,
        game: "POKEMON",
        setId: SET_ID,
        name,
        number,
        rarity: "Double Rare",
        searchText: name.toLowerCase(),
        printings: { create: [{ finish: "Holofoil", marketPrice: 2 }] },
      },
    });
  }
  // The store already lists Testmon ex NM Holo, under its own title format.
  await prisma.product.create({
    data: {
      id: "gid://shopify/Product/500",
      shop: SHOP,
      title:
        "Pokémon TCG - Testmon ex - 015/086 - Test Rising - Double Rare Holo - NM",
      handle: "existing-testmon",
      tags: ["NM", "raw cards"],
      variants: {
        create: [
          {
            id: "gid://shopify/ProductVariant/500",
            shop: SHOP,
            sku: "318000000001",
            price: 3,
          },
        ],
      },
    },
  });
});

afterAll(async () => {
  await cleanup();
  await prisma.$disconnect();
});

/** Fake Admin API that remembers what it created, like Shopify would. */
function fakeShopify() {
  const byHandle = new Map<string, Record<string, unknown>>();
  let nextId = 1000;
  const calls: string[] = [];
  const admin: AdminClient = {
    graphql: async (
      query: string,
      opts?: { variables?: Record<string, unknown> },
    ) => {
      const v = opts?.variables ?? {};
      let data: unknown;
      if (query.includes("currentAppInstallation")) {
        data = {
          currentAppInstallation: {
            accessScopes: [{ handle: "write_products" }],
          },
        };
      } else if (query.includes("productByIdentifier")) {
        calls.push(`lookup:${v.handle}`);
        data = {
          productByIdentifier: byHandle.get(v.handle as string) ?? null,
        };
      } else if (query.includes("productSet")) {
        const input = v.input as {
          handle: string;
          title: string;
          tags: string[];
          variants: {
            sku: string;
            price: string;
            optionValues: { optionName: string; name: string }[];
          }[];
        };
        calls.push(`create:${input.handle}`);
        const id = nextId++;
        const product = {
          id: `gid://shopify/Product/${id}`,
          title: input.title,
          handle: input.handle,
          productType: "Pokémon Card",
          vendor: "The Pokémon Company",
          tags: input.tags,
          status: "ACTIVE",
          updatedAt: new Date().toISOString(),
          featuredMedia: null,
          variants: {
            nodes: input.variants.map((iv, i) => ({
              id: `gid://shopify/ProductVariant/${id}${i}`,
              title: "Default Title",
              sku: iv.sku,
              price: iv.price,
              compareAtPrice: null,
              inventoryQuantity: 0,
              position: i + 1,
              inventoryItem: { id: `gid://shopify/InventoryItem/${id}${i}` },
              selectedOptions: iv.optionValues.map((o) => ({
                name: o.optionName,
                value: o.name,
              })),
            })),
          },
        };
        byHandle.set(input.handle, product);
        data = { productSet: { product, userErrors: [] } };
      } else {
        throw new Error(`Unexpected query: ${query.slice(0, 80)}`);
      }
      return new Response(JSON.stringify({ data }));
    },
  };
  return { admin, calls, byHandle };
}

describe("create products without duplicates", () => {
  const req = {
    game: "POKEMON",
    kind: "SINGLES" as const,
    cardIds: [CARD_A, CARD_B],
    conditions: ["NM" as const],
    finishes: null,
  };

  it("skips the card the store already sells and creates the new one", async () => {
    const shopify = fakeShopify();
    const r = await createProducts(shopify.admin, SHOP, req);
    expect(r.matching.linked).toBe(1); // the existing listing was matched first
    expect(r).toMatchObject({
      created: 1,
      skippedExisting: 1,
      foundInShopify: 0,
      errors: [],
    });
    expect(shopify.calls).toEqual([
      `lookup:pkm-${CARD_B}-h-nm`,
      `create:pkm-${CARD_B}-h-nm`,
    ]);

    const links = await prisma.catalogLink.findMany({
      where: { shop: SHOP },
      orderBy: { cardId: "asc" },
    });
    expect(links.map((l) => [l.cardId, l.source, l.productId])).toEqual([
      [CARD_A, "IMPORTED", "gid://shopify/Product/500"],
      [CARD_B, "CREATED", "gid://shopify/Product/1000"],
    ]);

    // Running the same request again creates nothing.
    const again = await createProducts(shopify.admin, SHOP, req);
    expect(again).toMatchObject({ created: 0, skippedExisting: 2 });
    expect(shopify.calls).toHaveLength(2);
  });

  it("re-links instead of re-creating when a product with the handle exists in Shopify (retried job)", async () => {
    const shopify = fakeShopify();
    const first = await createProducts(shopify.admin, SHOP, {
      ...req,
      cardIds: [CARD_B],
      conditions: ["LP"],
    });
    expect(first.created).toBe(1);
    // Simulate a crash right after Shopify created the product: our records are lost.
    await prisma.catalogLink.deleteMany({
      where: { shop: SHOP, cardId: CARD_B, condition: "LP" },
    });
    const retry = await createProducts(shopify.admin, SHOP, {
      ...req,
      cardIds: [CARD_B],
      conditions: ["LP"],
    });
    expect(retry).toMatchObject({ created: 0, foundInShopify: 1 });
    expect(shopify.calls.filter((c) => c.startsWith("create:"))).toHaveLength(
      1,
    );
    expect(
      await prisma.catalogLink.count({
        where: { shop: SHOP, cardId: CARD_B, condition: "LP" },
      }),
    ).toBe(1);
  });

  it("never reuses a SKU another product already has", async () => {
    await prisma.product.create({
      data: {
        id: "gid://shopify/Product/600",
        shop: SHOP,
        title: "Some hand-made listing",
        handle: "hand-made",
        variants: {
          create: [
            {
              id: "gid://shopify/ProductVariant/600",
              shop: SHOP,
              sku: `PKM-${CARD_B}-H-MP`,
              price: 1,
            },
          ],
        },
      },
    });
    const shopify = fakeShopify();
    const r = await createProducts(shopify.admin, SHOP, {
      ...req,
      cardIds: [CARD_B],
      conditions: ["MP"],
    });
    expect(r).toMatchObject({ created: 0, skuConflicts: 1 });
    expect(shopify.calls.filter((c) => c.startsWith("create:"))).toHaveLength(
      0,
    );
  });
});

describe("look-alike safety net", () => {
  it("does not create a card that an unmatched listing seems to sell already", async () => {
    // Title the matcher can't link (unknown set name), but same card name, number and condition.
    await prisma.product.create({
      data: {
        id: "gid://shopify/Product/700",
        shop: SHOP,
        title: "Pokémon TCG - Otherling - 020/086 - Mystery Box Exclusive - HP",
        handle: "odd-otherling",
        tags: ["HP"],
        variants: {
          create: [
            {
              id: "gid://shopify/ProductVariant/700",
              shop: SHOP,
              sku: "X700",
              price: 1,
            },
          ],
        },
      },
    });
    const shopify = fakeShopify();
    const r = await createProducts(shopify.admin, SHOP, {
      game: "POKEMON",
      kind: "SINGLES",
      cardIds: [CARD_B],
      conditions: ["HP", "DMG"],
      finishes: null,
    });
    expect(r.possibleDuplicates).toEqual([
      {
        planned: expect.stringContaining("Otherling"),
        existing:
          "Pokémon TCG - Otherling - 020/086 - Mystery Box Exclusive - HP",
      },
    ]);
    expect(r.created).toBe(1); // DMG is created, HP is not
    expect(shopify.calls.filter((c) => c.startsWith("create:"))).toEqual([
      `create:pkm-${CARD_B}-h-dmg`,
    ]);
  });
});

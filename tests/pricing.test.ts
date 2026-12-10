import { afterAll, beforeAll, describe, expect, it } from "vitest";
import prisma from "../app/db.server";
import {
  computePrice,
  decideChange,
  DEFAULT_PRICING,
  type PriceInput,
  type PricingSettings,
} from "../app/lib/pricing/engine";
import {
  decidePending,
  lockVariants,
  runPricing,
} from "../app/lib/pricing/run.server";
import type { AdminClient } from "../app/lib/sync.server";

const input = (over: Partial<PriceInput> = {}): PriceInput => ({
  prices: { market: 10, low: 8, mid: 11, high: 20, directLow: null },
  usdToStore: 1.4,
  name: "Charizard ex",
  setName: "Obsidian Flames",
  rarity: "Double Rare",
  releasedOn: "2023-08-11",
  finish: "Holofoil",
  condition: "NM",
  stock: 1,
  ...over,
});
const settings = (over: Partial<PricingSettings> = {}): PricingSettings => ({
  ...structuredClone(DEFAULT_PRICING),
  ...over,
});

describe("pricing engine", () => {
  it("converts, applies condition % and rounds up", () => {
    expect(computePrice(input(), settings())).toMatchObject({
      price: 14.49,
      basis: { source: "market", usd: 10, conditionPct: 100 },
    });
    expect(computePrice(input({ condition: "LP" }), settings())).toMatchObject({
      price: 11.99,
    }); // 14 * 0.85 = 11.90
    expect(
      computePrice(input(), settings({ multiplier: 1.1, markup: 1 })),
    ).toMatchObject({ price: 16.49 }); // 15.4 + 1
  });

  it("protects with the low price and never prices from nothing", () => {
    const r = computePrice(
      input({
        prices: { market: 5, low: 8, mid: null, high: null, directLow: null },
      }),
      settings(),
    );
    expect(r).toMatchObject({
      price: 11.49,
      basis: { protectedByLow: true, usd: 8 },
    });
    expect(
      computePrice(
        input({
          prices: {
            market: null,
            low: null,
            mid: null,
            high: null,
            directLow: null,
          },
        }),
        settings(),
      ),
    ).toEqual({
      skip: "NO_PRICE",
      rule: null,
    });
    expect(
      computePrice(
        input({
          prices: {
            market: 0.01,
            low: 0.01,
            mid: null,
            high: null,
            directLow: null,
          },
        }),
        settings(),
      ),
    ).toMatchObject({
      price: 0.99,
    });
  });

  it("checks rules bottom to top", () => {
    const s = settings({
      rules: [
        {
          id: "a",
          name: "Over $10",
          criteria: { priceMin: 10 },
          action: { multiplier: 1.2 },
        },
        {
          id: "b",
          name: "Charizards",
          criteria: { nameContains: "charizard" },
          action: { fixedPrice: 50 },
        },
        {
          id: "c",
          name: "Skip LP",
          criteria: { conditions: ["LP"] },
          action: { skip: true },
        },
      ],
    });
    expect(computePrice(input(), s)).toMatchObject({
      price: 50.49,
      basis: { rule: "Charizards", fixed: true },
    });
    expect(computePrice(input({ condition: "LP" }), s)).toEqual({
      skip: "RULE_SKIP",
      rule: "Skip LP",
    });
    expect(computePrice(input({ name: "Pikachu" }), s)).toMatchObject({
      price: 16.99,
      basis: { rule: "Over $10" },
    }); // 14*1.2=16.8
    expect(
      computePrice(
        input({
          name: "Pikachu",
          prices: { market: 2, low: 1, mid: null, high: null, directLow: null },
        }),
        s,
      ),
    ).toMatchObject({
      basis: { rule: null },
    });
  });

  it("decides what needs approval", () => {
    const s = settings({ approvalPct: 30 });
    expect(decideChange(10, 10, s).decision).toBe("UNCHANGED");
    expect(decideChange(10, 12.99, s).decision).toBe("APPLY");
    expect(decideChange(10, 13.49, s).decision).toBe("PENDING");
    expect(decideChange(0, 5, s).decision).toBe("APPLY");
    expect(
      decideChange(10, 8, settings({ allowDecreases: false })).decision,
    ).toBe("DECREASE_BLOCKED");
  });
});

// ---------------------------------------------------------------------------

const SHOP = `pricing-test-${Date.now()}.myshopify.com`;
const SET_ID = 990_000_201;
let lineId = "";

function fakeShopify(failProduct?: string) {
  const updates: {
    productId: string;
    variants: { id: string; price: string }[];
  }[] = [];
  const admin: AdminClient = {
    graphql: async (
      _q: string,
      opts?: { variables?: Record<string, unknown> },
    ) => {
      const v = opts!.variables as {
        productId: string;
        variants: { id: string; price: string }[];
      };
      updates.push(v);
      const userErrors =
        v.productId === failProduct
          ? [{ field: ["price"], message: "Nope" }]
          : [];
      return new Response(
        JSON.stringify({
          data: {
            productVariantsBulkUpdate: { productVariants: [], userErrors },
          },
        }),
      );
    },
  };
  return { admin, updates };
}

async function addProduct(
  n: number,
  price: number,
  cardId: number | null,
  condition = "NM",
  finish = "Holofoil",
  extra: { title?: string; tags?: string[]; productType?: string } = {},
) {
  await prisma.product.create({
    data: {
      id: `gid://shopify/Product/9${n}`,
      shop: SHOP,
      title: extra.title ?? `Card ${n}`,
      tags: extra.tags ?? [],
      productType: extra.productType ?? "",
      handle: `c${n}`,
      productLineId: lineId,
      variants: {
        create: [
          { id: `gid://shopify/ProductVariant/9${n}`, shop: SHOP, price },
        ],
      },
    },
  });
  if (cardId)
    await prisma.catalogLink.create({
      data: {
        shop: SHOP,
        cardId,
        finish,
        condition,
        productId: `gid://shopify/Product/9${n}`,
        variantId: `gid://shopify/ProductVariant/9${n}`,
        source: "IMPORTED",
      },
    });
}

beforeAll(async () => {
  await prisma.catalogSet.deleteMany({ where: { id: SET_ID } });
  await prisma.exchangeRate.upsert({
    where: { pair: "USDCAD" },
    create: { pair: "USDCAD", rate: 1.4, asOf: new Date() },
    update: { rate: 1.4 },
  });
  await prisma.catalogGame.upsert({
    where: { game: "POKEMON" },
    create: { game: "POKEMON", pricesAt: new Date() },
    update: { pricesAt: new Date() },
  });
  await prisma.catalogSet.create({
    data: {
      id: SET_ID,
      game: "POKEMON",
      name: "Price Set",
      fullName: "Price Set",
      cardCount: 3,
    },
  });
  const cards: [number, number | null][] = [
    [990_000_301, 10], // -> 14.49
    [990_000_302, 2], // -> 2.99
    [990_000_303, null], // no price
  ];
  for (const [id, market] of cards)
    await prisma.catalogCard.create({
      data: {
        id,
        game: "POKEMON",
        setId: SET_ID,
        name: `Card ${id}`,
        number: "1/1",
        searchText: "x",
        printings: { create: [{ finish: "Holofoil", marketPrice: market }] },
      },
    });
  const line = await prisma.productLine.create({
    data: {
      shop: SHOP,
      name: "Pokémon Singles",
      game: "POKEMON",
      titleContains: "Card",
    },
  });
  lineId = line.id;
  await prisma.pricingProfile.create({
    data: {
      shop: SHOP,
      productLineId: lineId,
      enabled: true,
      settings: { ...DEFAULT_PRICING, approvalPct: 30 } as object,
    },
  });
  await addProduct(1, 13.99, 990_000_301); // +3.6% -> applied
  await addProduct(2, 1.0, 990_000_302); // +199% -> pending approval
  await addProduct(3, 5.0, 990_000_303); // no TCGplayer price -> untouched
  await addProduct(4, 11.99, 990_000_301, "LP"); // already right (14 × 85% = 11.90 -> 11.99) -> unchanged
  await addProduct(5, 3.0, null); // not linked to the catalog
  await addProduct(6, 1.0, 990_000_301, "MP"); // locked
  // Never priced automatically, even though they are linked to priced cards:
  await addProduct(7, 1.0, 990_000_301, "HP", "Holofoil", {
    title: "Card 7 - Holo Rare - PSA 10",
  }); // graded (title only)
  await addProduct(8, 1.0, 990_000_301, "DMG", "Holofoil", {
    title: "Card 8 slab",
    tags: ["eBay Import", "Graded", "graded cards"],
  }); // graded (tags)
  await addProduct(9, 1.0, 990_000_302, "", "Holofoil", {
    title: "Card 9 Booster Box",
  }); // sealed (created by the app: no condition)
  await lockVariants(
    SHOP,
    [
      {
        variantId: "gid://shopify/ProductVariant/96",
        productId: "gid://shopify/Product/96",
      },
    ],
    "test",
  );
});

afterAll(async () => {
  await prisma.pricingRun.deleteMany({ where: { shop: SHOP } });
  await prisma.priceLock.deleteMany({ where: { shop: SHOP } });
  await prisma.pricingProfile.deleteMany({ where: { shop: SHOP } });
  await prisma.catalogLink.deleteMany({ where: { shop: SHOP } });
  await prisma.product.deleteMany({ where: { shop: SHOP } });
  await prisma.productLine.deleteMany({ where: { shop: SHOP } });
  await prisma.catalogSet.deleteMany({ where: { id: SET_ID } });
  await prisma.$disconnect();
});

describe("price update run", () => {
  it("a preview changes nothing", async () => {
    const shopify = fakeShopify();
    const r = await runPricing(shopify.admin, SHOP, {
      trigger: "MANUAL",
      dryRun: true,
    });
    expect(r.counts).toMatchObject({
      preview: 2,
      applied: 0,
      pending: 0,
      unchanged: 1,
      locked: 1,
      noPrice: 1,
      notLinked: 1,
      graded: 2,
      sealed: 1,
    });
    expect(shopify.updates).toHaveLength(0);
  });

  it("applies small changes, holds big ones and skips locked / unpriced / unlinked", async () => {
    const shopify = fakeShopify();
    const r = await runPricing(shopify.admin, SHOP, { trigger: "MANUAL" });
    expect(r.counts).toMatchObject({
      applied: 1,
      pending: 1,
      unchanged: 1,
      locked: 1,
      noPrice: 1,
      notLinked: 1,
      failed: 0,
    });
    expect(shopify.updates).toEqual([
      {
        productId: "gid://shopify/Product/91",
        variants: [{ id: "gid://shopify/ProductVariant/91", price: "14.49" }],
      },
    ]);
    const prices = await prisma.variant.findMany({
      where: { shop: SHOP },
      orderBy: { id: "asc" },
      select: { id: true, price: true },
    });
    expect(prices.map((p) => Number(p.price))).toEqual([
      14.49, 1, 5, 11.99, 3, 1, 1, 1, 1, // 7-9: graded and sealed, untouched
    ]);
  });

  it("a new run replaces the change waiting for approval; approving applies it", async () => {
    const shopify = fakeShopify();
    await runPricing(shopify.admin, SHOP, { trigger: "MANUAL" });
    const pending = await prisma.priceChange.findMany({
      where: { shop: SHOP, status: "PENDING" },
    });
    expect(pending).toHaveLength(1);
    expect(
      await prisma.priceChange.count({
        where: { shop: SHOP, status: "SUPERSEDED" },
      }),
    ).toBe(1);

    const r = await decidePending(shopify.admin, SHOP, "ALL", true, "test");
    expect(r).toEqual({ applied: 1, rejected: 0, failed: 0 });
    const v = await prisma.variant.findUniqueOrThrow({
      where: { id: "gid://shopify/ProductVariant/92" },
    });
    expect(Number(v.price)).toBe(2.99);
  });

  it("the daily run leaves out lines with the daily update turned off", async () => {
    await prisma.pricingProfile.update({
      where: { productLineId: lineId },
      data: { settings: { ...DEFAULT_PRICING, runDaily: false } as object },
    });
    const shopify = fakeShopify();
    const r = await runPricing(shopify.admin, SHOP, { trigger: "SCHEDULE" });
    expect(r.lines).toBe(0);
    expect(shopify.updates).toHaveLength(0);
  });
});

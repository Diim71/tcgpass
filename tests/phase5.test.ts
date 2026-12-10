import { afterAll, beforeAll, describe, expect, it } from "vitest";
import prisma from "../app/db.server";
import { unitCostPaid, weightedCost } from "../app/lib/buylist/offers";
import { buildPickList, cardInfo, type PickOrder } from "../app/lib/picking.server";
import { posIntake, posSearch } from "../app/lib/pos.server";
import { browseKiosk, createKioskOrder, getKioskSettings } from "../app/lib/kiosk.server";
import { kioskWithDefaults } from "../app/lib/kiosk";
import type { AdminClient } from "../app/lib/sync.server";

describe("cost of goods", () => {
  it("costs a card at what was paid, blended for a split", () => {
    expect(unitCostPaid({ cashOffer: 4, creditOffer: 5 }, { paymentKind: "CASH" })).toBe(4);
    expect(unitCostPaid({ cashOffer: 4, creditOffer: 5 }, { paymentKind: "CREDIT" })).toBe(5);
    expect(unitCostPaid({ cashOffer: 4, creditOffer: 5 }, { paymentKind: "CREDIT", creditShare: 50 })).toBe(4.5);
  });

  it("averages the new copies with the ones in stock", () => {
    expect(weightedCost(0, null, 2, 3)).toBe(3);
    expect(weightedCost(5, null, 1, 3)).toBe(3); // no cost known yet
    expect(weightedCost(2, 5, 1, 9)).toBe(6.33);
    expect(weightedCost(-3, 5, 1, 9)).toBe(9); // oversold: start over
  });
});

// ---------------------------------------------------------------------------

const SHOP = "phase5-test.myshopify.com";
const SET_A = 990_005;
const SET_B = 990_006;
const CARD = 990_000_501;
const CARD_2 = 990_000_502;
const CARD_B = 990_000_601;
const P = (n: number) => `gid://shopify/Product/9905${n}`;
const V = (n: number) => `gid://shopify/ProductVariant/9905${n}`;
const ITEM = (n: number) => `gid://shopify/InventoryItem/9905${n}`;

async function cleanup() {
  await prisma.buylistSubmission.deleteMany({ where: { shop: SHOP } });
  await prisma.buylistLineConfig.deleteMany({ where: { shop: SHOP } });
  await prisma.buylistSettings.deleteMany({ where: { shop: SHOP } });
  await prisma.kioskSettings.deleteMany({ where: { shop: SHOP } });
  await prisma.catalogLink.deleteMany({ where: { shop: SHOP } });
  await prisma.product.deleteMany({ where: { shop: SHOP } });
  await prisma.location.deleteMany({ where: { shop: SHOP } });
  await prisma.productLine.deleteMany({ where: { shop: SHOP } });
  await prisma.catalogSet.deleteMany({ where: { id: { in: [SET_A, SET_B] } } });
}

async function product(n: number, title: string, variant: { price: number; qty: number; title?: string }, extra: { status?: string; tags?: string[] } = {}) {
  await prisma.product.create({
    data: {
      id: P(n),
      shop: SHOP,
      title,
      handle: `p-${n}`,
      status: extra.status ?? "ACTIVE",
      tags: extra.tags ?? [],
      variants: { create: { id: V(n), shop: SHOP, title: variant.title ?? "Near Mint", price: variant.price, inventoryQuantity: variant.qty, inventoryItemId: ITEM(n) } },
    },
  });
}

beforeAll(async () => {
  await cleanup();
  await prisma.exchangeRate.upsert({ where: { pair: "USDCAD" }, create: { pair: "USDCAD", rate: 1.4, asOf: new Date() }, update: { rate: 1.4 } });
  await prisma.catalogSet.create({ data: { id: SET_A, game: "POKEMON", name: "Alpha Set", fullName: "Alpha Set", code: "ALP", publishedOn: new Date("2025-01-01") } });
  await prisma.catalogSet.create({ data: { id: SET_B, game: "POKEMON", name: "Beta Set", fullName: "Beta Set", code: "BET", publishedOn: new Date("2026-01-01") } });
  const cards: [number, number, string, string][] = [
    [CARD, SET_A, "Quibblefin", "10/100"],
    [CARD_2, SET_A, "Quibblefin", "2/100"],
    [CARD_B, SET_B, "Moltrex", "55/120"],
  ];
  for (const [id, setId, name, number] of cards) {
    await prisma.catalogCard.create({
      data: { id, game: "POKEMON", setId, name, number, searchText: `${name.toLowerCase()} ${number}`, printings: { create: { finish: "Holofoil", marketPrice: 10 } } },
    });
  }
  // Store listings: CARD NM (2 in stock), CARD_2 NM (none), CARD_B NM (1, draft), a graded CARD.
  await product(1, "Quibblefin (10/100) [Alpha Set]", { price: 14.49, qty: 2 }, { tags: ["New"] });
  await product(2, "Quibblefin (2/100) [Alpha Set]", { price: 13.99, qty: 0 });
  await product(3, "Moltrex (55/120) [Beta Set]", { price: 20, qty: 1 }, { status: "DRAFT" });
  await product(4, "Booster box", { price: 150, qty: 3 });
  for (const [n, cardId] of [
    [1, CARD],
    [2, CARD_2],
    [3, CARD_B],
  ] as const) {
    await prisma.catalogLink.create({ data: { shop: SHOP, cardId, finish: "Holofoil", condition: "NM", productId: P(n), variantId: V(n), source: "CREATED" } });
  }
  await prisma.location.create({ data: { id: "gid://shopify/Location/1", shop: SHOP, name: "Main store" } });
  const line = await prisma.productLine.create({ data: { shop: SHOP, name: "Pokémon singles", game: "POKEMON", kind: "SINGLES" } });
  await prisma.buylistLineConfig.create({ data: { shop: SHOP, productLineId: line.id, enabled: true, settings: { hiddenConditions: ["DMG"] } } });
});

afterAll(async () => {
  await cleanup();
});

describe("picking sheets", () => {
  it("groups singles by set and sorts them by collector number", async () => {
    const orders: PickOrder[] = [
      {
        id: "o1",
        name: "#1001",
        createdAt: "",
        customer: "A",
        status: "UNFULFILLED",
        lines: [
          { title: "Quibblefin 10", variantTitle: "NM", sku: null, quantity: 1, variantId: V(1) },
          { title: "Booster box", variantTitle: null, sku: "BB", quantity: 1, variantId: V(4) },
        ],
      },
      {
        id: "o2",
        name: "#1002",
        createdAt: "",
        customer: "B",
        status: "UNFULFILLED",
        lines: [
          { title: "Quibblefin 10", variantTitle: "NM", sku: null, quantity: 2, variantId: V(1) },
          { title: "Quibblefin 2", variantTitle: "NM", sku: null, quantity: 1, variantId: V(2) },
          { title: "Moltrex", variantTitle: "NM", sku: null, quantity: 1, variantId: V(3) },
        ],
      },
    ];
    const info = await cardInfo(SHOP, [V(1), V(2), V(3), V(4)]);
    const list = buildPickList(orders, info);
    expect(list).toMatchObject({ orderCount: 2, cardCount: 5 });
    expect(list.sets.map((s) => s.setCode)).toEqual(["BET", "ALP"]); // newest set first
    expect(list.sets[1].rows.map((r) => [r.number, r.quantity, r.orders])).toEqual([
      ["2/100", 1, ["#1002"]],
      ["10/100", 3, ["#1001", "#1002"]],
    ]);
    expect(list.other).toMatchObject([{ title: "Booster box", quantity: 1, orders: ["#1001"] }]);
  });
});

describe("POS", () => {
  const calls: { name: string; variables?: Record<string, unknown> }[] = [];
  const admin: AdminClient = {
    graphql: async (query, options) => {
      const name = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "shop";
      calls.push({ name, variables: options?.variables });
      let data: unknown = { shop: { name: "Test store" } };
      if (name === "PosCustomer") data = { customer: { id: "gid://shopify/Customer/5", displayName: "Sam Lee", email: "sam@example.com", phone: null, storeCreditAccounts: { nodes: [] } } };
      if (name === "Credit")
        data = {
          storeCreditAccountCredit: {
            storeCreditAccountTransaction: { id: "tx", amount: { amount: "9", currencyCode: "CAD" }, account: { id: "acc", balance: { amount: "9", currencyCode: "CAD" } } },
            userErrors: [],
          },
        };
      if (name === "Receive") data = { inventoryAdjustQuantities: { inventoryAdjustmentGroup: { id: "g" }, userErrors: [] } };
      if (name === "ItemCosts") data = { nodes: [{ id: ITEM(1), unitCost: { amount: "5.0" } }] };
      if (name === "SetCost") data = { inventoryItemUpdate: { inventoryItem: { id: ITEM(1) }, userErrors: [] } };
      return new Response(JSON.stringify({ data }));
    },
  };

  it("looks up a card's price, stock and offer, hidden conditions included", async () => {
    const [card] = (await posSearch(SHOP, "quibblefin 10")).filter((c) => c.id === CARD);
    const nm = card.printings[0].conditions.find((c) => c.condition === "NM")!;
    expect(nm).toMatchObject({ price: 14.49, stock: 2, variantId: V(1), cash: 7.2, credit: 9 });
    expect(card.printings[0].conditions.find((c) => c.condition === "DMG")!.cash).not.toBeNull();
    expect(card.printings[0].market).toBe(14);
  });

  it("takes a trade-in at the counter, pays credit, adds stock and records the cost", async () => {
    calls.length = 0;
    const r = await posIntake(
      admin,
      SHOP,
      { customerId: 5, items: [{ cardId: CARD, finish: "Holofoil", condition: "NM", quantity: 1 }], paymentTypeId: "credit", pay: true, locationId: 1 },
      "POS staff #1",
    );
    expect(r).toMatchObject({ ok: true, status: "Paid", total: 9, warnings: [] });
    const s = await prisma.buylistSubmission.findFirstOrThrow({ where: { shop: SHOP }, include: { items: true } });
    expect(s).toMatchObject({ status: "COMPLETED", customerId: "gid://shopify/Customer/5", customerName: "Sam Lee", customerEmail: "sam@example.com", inventoryAdded: true });
    expect(calls.filter((c) => c.name === "Credit")).toHaveLength(1);
    const receive = calls.find((c) => c.name === "Receive")!;
    expect(receive.variables).toMatchObject({ input: { changes: [{ inventoryItemId: ITEM(1), locationId: "gid://shopify/Location/1", delta: 1 }] } });
    // 2 copies at 5.00 + 1 bought for 9.00 credit = 6.33
    expect(calls.find((c) => c.name === "SetCost")!.variables).toEqual({ id: ITEM(1), input: { cost: "6.33" } });
    expect((await prisma.variant.findUniqueOrThrow({ where: { id: V(1) } })).inventoryQuantity).toBe(3);
  });

  it("needs a customer for store credit and an offer for cards it doesn't buy", async () => {
    const r = await posIntake(admin, SHOP, { items: [{ cardId: CARD, finish: "Holofoil", condition: "NM", quantity: 1 }], paymentTypeId: "credit", pay: false }, "staff");
    expect(r).toMatchObject({ ok: false, errors: [expect.stringMatching(/needs a customer/)] });
    const cash = await posIntake(
      admin,
      SHOP,
      { customerName: "Walk in", items: [{ cardId: CARD, finish: "Holofoil", condition: "NM", quantity: 2, cash: 6, credit: 7 }], paymentTypeId: "cash", pay: true },
      "staff",
    );
    expect(cash).toMatchObject({ ok: true, status: "Paid", total: 12 });
  });
});

describe("kiosk", () => {
  const drafts: unknown[] = [];
  const admin: AdminClient = {
    graphql: async (_query, options) => {
      drafts.push(options?.variables);
      return new Response(JSON.stringify({ data: { draftOrderCreate: { draftOrder: { id: "gid://shopify/DraftOrder/1", name: "#D7" }, userErrors: [] } } }));
    },
  };

  it("makes a secret link and shows active singles in stock", async () => {
    const settings = await getKioskSettings(SHOP);
    expect(settings.key.length).toBeGreaterThan(15);
    expect((await getKioskSettings(SHOP)).key).toBe(settings.key);
    const s = { ...settings, badgeTags: ["new"] };
    const r = await browseKiosk(SHOP, s, { q: "", game: "", page: 1 });
    expect(r.products.map((p) => p.id)).toEqual([P(1)]); // not the sold-out, draft or sealed ones
    expect(r.products[0]).toMatchObject({ setName: "Alpha Set", number: "10/100", badges: ["New"], graded: false });
    const all = await browseKiosk(SHOP, { ...s, inStockOnly: false, activeOnly: false }, { q: "quibblefin", game: "", page: 1 });
    expect(all.products.map((p) => p.id).sort()).toEqual([P(1), P(2)]);
  });

  it("sends a cart to the counter as a draft order", async () => {
    const settings = kioskWithDefaults({ enabled: true, key: "k" });
    const empty = await createKioskOrder(admin, SHOP, settings, { items: [], name: "" });
    expect(empty).toMatchObject({ ok: false });
    const tooMany = await createKioskOrder(admin, SHOP, settings, { items: [{ variantId: V(1), quantity: 50 }], name: "Jo" });
    expect(tooMany).toMatchObject({ ok: false, errors: [expect.stringMatching(/Only 3 of/)] });
    const sealed = await createKioskOrder(admin, SHOP, settings, { items: [{ variantId: V(4), quantity: 1 }], name: "Jo" });
    expect(sealed).toMatchObject({ ok: false, errors: [expect.stringMatching(/no longer available/)] });

    const ok = await createKioskOrder(admin, SHOP, settings, { items: [{ variantId: V(1), quantity: 2 }], name: "Jo", phone: "555" });
    expect(ok).toMatchObject({ ok: true, name: "#D7", message: expect.stringContaining("#D7") });
    expect(drafts.at(-1)).toMatchObject({ input: { lineItems: [{ variantId: V(1), quantity: 2 }], phone: "555", tags: ["kiosk"], note: expect.stringContaining("Pickup: Main store") } });
  });
});

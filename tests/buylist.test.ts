import { afterAll, beforeAll, describe, expect, it } from "vitest";
import prisma from "../app/db.server";
import { computeOffer, DEFAULT_LINE_SETTINGS, lineTotal, submissionTotals, type BuylistLineSettings, type OfferContext } from "../app/lib/buylist/offers";
import { DEFAULT_PRICING, type PriceInput } from "../app/lib/pricing/engine";
import { addToCart, loadCart, saveCart, searchBuylist, submitCart, viewCart } from "../app/lib/buylist/buylist.server";
import { editItems, payout, resolvePaying, transition } from "../app/lib/buylist/submissions.server";
import { h, handleStorefront } from "../app/lib/buylist/storefront.server";
import { parseDecklistLine } from "../app/lib/buylist/decklist.server";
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
  stock: 0,
  ...over,
});
const ctx = (line: Partial<BuylistLineSettings> = {}, over: Partial<OfferContext> = {}): OfferContext => ({
  retail: structuredClone(DEFAULT_PRICING),
  line: { ...structuredClone(DEFAULT_LINE_SETTINGS), ...line },
  globalCreditBonusPct: 25,
  globalMaxQty: 8,
  hotlist: null,
  ...over,
});

describe("buylist offers", () => {
  it("pays a % of the NM selling price, by condition, with a credit bonus", () => {
    // NM retail 10 USD × 1.4 = 14 -> 14.49; cash 50% = 7.245 -> 7.20; credit +25% = 9.00
    expect(computeOffer(input(), ctx())).toMatchObject({ cash: 7.2, credit: 9, retail: 14.49, maxQty: 8, hot: false });
    // LP 80% of 7.245 = 5.796 -> 5.75
    expect(computeOffer(input({ condition: "LP" }), ctx())).toMatchObject({ cash: 5.75 });
    expect(computeOffer(input(), ctx({ creditBonusPct: 0 }))).toMatchObject({ credit: 7.2 });
  });

  it("uses the last matching rule, and can refuse cards", () => {
    const rules = [
      { id: "a", name: "Expensive", criteria: { priceMin: 10 }, action: { cashPercent: 70 } },
      { id: "b", name: "Charizard", criteria: { nameContains: "charizard" }, action: { flatCash: 20, maxQty: 2 } },
    ];
    expect(computeOffer(input(), ctx({ rules }))).toMatchObject({ cash: 20, maxQty: 2, rule: "Charizard" });
    expect(computeOffer(input({ name: "Pikachu" }), ctx({ rules }))).toMatchObject({ cash: 10.1, rule: "Expensive" }); // 14.49*0.7=10.143
    expect(computeOffer(input(), ctx({ rules: [{ id: "c", name: "No", criteria: {}, action: { skip: true } }] }))).toEqual({ reject: "NOT_BUYING", rule: "No" });
  });

  it("applies the hot list, minimums and missing prices", () => {
    expect(computeOffer(input(), ctx({}, { hotlist: { bonusPct: 20, fixedCash: null, maxQty: 3 } }))).toMatchObject({ cash: 8.65, hot: true, maxQty: 3 }); // 7.245*1.2=8.694
    expect(computeOffer(input(), ctx({ hotlistOnly: true }))).toEqual({ reject: "NOT_WANTED" });
    expect(computeOffer(input(), ctx({ minOffer: 10 }))).toMatchObject({ reject: "BELOW_MIN" });
    expect(computeOffer(input({ prices: { market: null, low: null, mid: null, high: null, directLow: null } }), ctx())).toEqual({ reject: "NO_PRICE" });
  });

  it("totals use the accepted quantity", () => {
    expect(lineTotal({ cashOffer: 2, creditOffer: 2.5, quantity: 4, acceptedQty: 3 }, "CREDIT")).toBe(7.5);
    expect(lineTotal({ cashOffer: 2, creditOffer: 2.5, quantity: 4 }, "CASH")).toBe(8);
  });

  it("escapes customer text, including Liquid braces", () => {
    expect(h(`<b>{{ shop.name }}</b>`)).toBe("&lt;b&gt;&#123;&#123; shop.name &#125;&#125;&lt;/b&gt;");
  });
});

// ---------------------------------------------------------------------------

const SHOP = "buylist-test.myshopify.com";
const SET_ID = 990_004;
const CARD = 990_000_401;
const CARD_CHEAP = 990_000_402;

async function cleanup() {
  await prisma.buylistSubmission.deleteMany({ where: { shop: SHOP } });
  await prisma.buylistCart.deleteMany({ where: { shop: SHOP } });
  await prisma.buylistRequest.deleteMany({ where: { shop: SHOP } });
  await prisma.buylistHotlistItem.deleteMany({ where: { shop: SHOP } });
  await prisma.buylistLineConfig.deleteMany({ where: { shop: SHOP } });
  await prisma.buylistSettings.deleteMany({ where: { shop: SHOP } });
  await prisma.productLine.deleteMany({ where: { shop: SHOP } });
  await prisma.catalogSet.deleteMany({ where: { id: SET_ID } });
}

beforeAll(async () => {
  await cleanup();
  await prisma.exchangeRate.upsert({
    where: { pair: "USDCAD" },
    create: { pair: "USDCAD", rate: 1.4, asOf: new Date() },
    update: { rate: 1.4 },
  });
  await prisma.catalogSet.create({ data: { id: SET_ID, game: "POKEMON", name: "Buy Set", fullName: "Buy Set", code: "BYS", cardCount: 2 } });
  for (const [id, name, market] of [
    [CARD, "Zapdozer", 10],
    [CARD_CHEAP, "Zapdozer Jr", 0.1],
  ] as const) {
    await prisma.catalogCard.create({
      data: { id, game: "POKEMON", setId: SET_ID, name, number: `${id % 1000}/100`, searchText: `${name.toLowerCase()} ${id % 1000}/100`, printings: { create: { finish: "Holofoil", marketPrice: market } } },
    });
  }
  const line = await prisma.productLine.create({ data: { shop: SHOP, name: "Pokémon singles", game: "POKEMON", kind: "SINGLES" } });
  await prisma.buylistLineConfig.create({ data: { shop: SHOP, productLineId: line.id, enabled: true, settings: {} } });
});

afterAll(async () => {
  await cleanup();
});

const details = {
  customerName: "Alex Tremblay",
  customerEmail: "Alex@Example.com",
  customerPhone: "",
  paymentTypeId: "credit",
  paymentDetail: "",
  dropOffId: "store",
  notes: "",
  agreed: true,
  signature: "Alex Tremblay",
  customerId: null,
};

describe("buylist cart and submission", () => {
  it("finds cards with offers and hides ones below the minimum", async () => {
    const r = await searchBuylist(SHOP, { q: "zapdozer", page: 1 });
    expect(r.cards.map((c) => c.id)).toEqual([CARD]);
    expect(r.cards[0].options.find((o) => o.condition === "NM")).toMatchObject({ cash: 7.2, credit: 9 });
    expect(r.cards[0].options).toHaveLength(5);
  });

  it("validates and submits with offers recomputed on the server", async () => {
    const { token, items } = await loadCart(SHOP, null);
    await saveCart(token, addToCart(addToCart(items, { cardId: CARD, finish: "Holofoil", condition: "NM", quantity: 2 }), { cardId: CARD, finish: "Holofoil", condition: "NM", quantity: 1 }));
    const view = await viewCart(SHOP, token, (await loadCart(SHOP, token)).items);
    expect(view).toMatchObject({ count: 3, cashTotal: 21.6, creditTotal: 27, problems: [] });

    const bad = await submitCart(SHOP, token, { ...details, agreed: false, customerEmail: "nope" });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors).toEqual(expect.arrayContaining(["Enter a valid email address.", "Please accept the trade-in agreement."]));

    const ok = await submitCart(SHOP, token, details);
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(ok.submission.number).toBe(1001);
    const s = await prisma.buylistSubmission.findUniqueOrThrow({ where: { id: ok.submission.id }, include: { items: true } });
    expect(s).toMatchObject({ customerEmail: "alex@example.com", paymentKind: "CREDIT", status: "SUBMITTED" });
    expect(Number(s.creditTotal)).toBe(27);
    expect(await prisma.buylistCart.findUnique({ where: { token } })).toBeNull();
  });

  it("refuses a list above the per-card limit", async () => {
    const { token } = await loadCart(SHOP, null);
    await saveCart(token, [{ cardId: CARD, finish: "Holofoil", condition: "NM", quantity: 9 }]);
    const view = await viewCart(SHOP, token, (await loadCart(SHOP, token)).items);
    expect(view.lines[0].problem).toMatch(/at most 8/);
    expect(view.problems.length).toBeGreaterThan(0);
  });
});

describe("staff review and payout", () => {
  const calls: string[] = [];
  let failNext: "network" | "userError" | null = null;
  const admin: AdminClient = {
    graphql: async (query: string) => {
      const name = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "shop";
      calls.push(name);
      let data: unknown = { shop: { name: "Test store" } };
      if (name === "FindCustomer") data = { customers: { nodes: [] } };
      if (name === "CreateCustomer") data = { customerCreate: { customer: { id: "gid://shopify/Customer/77" }, userErrors: [] } };
      if (name === "Credit") {
        if (failNext === "network") {
          failNext = null;
          throw new Error("socket hang up");
        }
        if (failNext === "userError") {
          failNext = null;
          data = { storeCreditAccountCredit: { storeCreditAccountTransaction: null, userErrors: [{ field: null, message: "Account frozen", code: "X" }] } };
        } else
          data = {
            storeCreditAccountCredit: {
              storeCreditAccountTransaction: { id: "gid://shopify/StoreCreditAccountCreditTransaction/1", amount: { amount: "1", currencyCode: "CAD" }, account: { id: "acc", balance: { amount: "1", currencyCode: "CAD" } } },
              userErrors: [],
            },
          };
      }
      return new Response(JSON.stringify({ data }));
    },
  };

  async function newSubmission() {
    const { token } = await loadCart(SHOP, null);
    await saveCart(token, [{ cardId: CARD, finish: "Holofoil", condition: "NM", quantity: 2 }]);
    const r = await submitCart(SHOP, token, details);
    if (!r.ok) throw new Error(r.errors.join());
    return r.submission.id;
  }

  it("edits cards and recomputes totals", async () => {
    const id = await newSubmission();
    const item = (await prisma.buylistItem.findFirstOrThrow({ where: { submissionId: id } })).id;
    await editItems(SHOP, id, [{ id: item, acceptedQty: 1, condition: "LP", cashOffer: 5, creditOffer: 6 }], "staff");
    const s = await prisma.buylistSubmission.findUniqueOrThrow({ where: { id } });
    expect([Number(s.cashTotal), Number(s.creditTotal)]).toEqual([5, 6]);
  });

  it("pays store credit once, creating the customer", async () => {
    const id = await newSubmission();
    await expect(payout(admin, SHOP, id, { amount: 18 }, "staff")).rejects.toThrow(/approved or received/);
    await transition(admin, SHOP, id, "approve", "staff");
    calls.length = 0;
    await payout(admin, SHOP, id, { amount: 18 }, "staff");
    expect(calls.filter((c) => c === "Credit")).toHaveLength(1);
    expect(calls).toContain("CreateCustomer");
    const s = await prisma.buylistSubmission.findUniqueOrThrow({ where: { id } });
    expect(s).toMatchObject({ status: "COMPLETED", customerId: "gid://shopify/Customer/77" });
    expect(Number(s.paidAmount)).toBe(18);
    // A second click can't pay again.
    await expect(payout(admin, SHOP, id, { amount: 18 }, "staff")).rejects.toThrow();
    expect(calls.filter((c) => c === "Credit")).toHaveLength(1);
  });

  it("two payouts at the same moment only pay once", async () => {
    const id = await newSubmission();
    await transition(admin, SHOP, id, "approve", "staff");
    calls.length = 0;
    const results = await Promise.allSettled([payout(admin, SHOP, id, { amount: 18 }, "a"), payout(admin, SHOP, id, { amount: 18 }, "b")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(calls.filter((c) => c === "Credit")).toHaveLength(1);
  });

  it("a refused credit can be retried; an unclear failure waits for staff", async () => {
    const id = await newSubmission();
    await transition(admin, SHOP, id, "approve", "staff");
    failNext = "userError";
    await expect(payout(admin, SHOP, id, { amount: 18 }, "staff")).rejects.toThrow(/Account frozen/);
    expect((await prisma.buylistSubmission.findUniqueOrThrow({ where: { id } })).status).toBe("APPROVED");

    failNext = "network";
    await expect(payout(admin, SHOP, id, { amount: 18 }, "staff")).rejects.toThrow(/couldn't confirm/);
    expect((await prisma.buylistSubmission.findUniqueOrThrow({ where: { id } })).status).toBe("PAYING");
    await expect(payout(admin, SHOP, id, { amount: 18 }, "staff")).rejects.toThrow();
    await resolvePaying(admin, SHOP, id, false, "staff");
    expect((await prisma.buylistSubmission.findUniqueOrThrow({ where: { id } })).status).toBe("APPROVED");
    await payout(admin, SHOP, id, { amount: 18 }, "staff");
    expect((await prisma.buylistSubmission.findUniqueOrThrow({ where: { id } })).status).toBe("COMPLETED");
  });
});

describe("storefront pages", () => {
  const sf = { shop: SHOP, base: "/apps/buylist", customerId: null, storeName: "Test store" };
  const post = (path: string, fields: Record<string, string>) =>
    handleStorefront(new Request(`https://x${sf.base}/${path}`, { method: "POST", body: new URLSearchParams(fields) }), sf, path);
  const get = (path: string) => handleStorefront(new Request(`https://x${sf.base}/${path}`), sf, path);

  it("goes from search to a tracked submission", async () => {
    const page = await handleStorefront(new Request(`https://x${sf.base}?q=zapdozer`), sf, "");
    expect("html" in page && page.html).toContain("Zapdozer");

    const added = await post("", { intent: "add", cardId: String(CARD), option: "Holofoil|NM", qty: "2", q: "zapdozer" });
    if (!("redirect" in added)) throw new Error("expected a redirect");
    const c = new URL(added.redirect, "https://x").searchParams.get("c")!;
    expect(c).toBeTruthy();

    const cart = await get(`cart?c=${c}`);
    const cartWithToken = await handleStorefront(new Request(`https://x${sf.base}/cart?c=${c}`), sf, "cart");
    expect("html" in cart).toBe(true);
    expect("html" in cartWithToken && cartWithToken.html).toContain("14.40 $");

    const failed = await post("checkout", { intent: "submit", c, name: "Sam", email: "sam@example.com", payment: "cash", dropOff: "store" });
    expect("html" in failed && failed.html).toContain("Please accept the trade-in agreement.");

    const done = await post("checkout", { intent: "submit", c, name: "Sam", email: "sam@example.com", payment: "cash", dropOff: "store", agree: "yes", signature: "Sam" });
    if (!("redirect" in done)) throw new Error("expected a redirect");
    const token = done.redirect.split("/s/")[1].split("?")[0];
    const tracking = await get(`s/${token}`);
    expect("html" in tracking && tracking.html).toMatch(/Trade-in #\d+/);
    expect("html" in tracking && tracking.html).toContain("14.40 $");

    await post(`s/${token}`, { intent: "cancel" });
    expect((await prisma.buylistSubmission.findUniqueOrThrow({ where: { token } })).status).toBe("CANCELLED");
  });

  it("shows the closed message", async () => {
    await prisma.buylistSettings.upsert({ where: { shop: SHOP }, create: { shop: SHOP, settings: { open: false } }, update: { settings: { open: false } } });
    const page = await get("");
    expect("html" in page && page.html).toContain("closed");
    await prisma.buylistSettings.delete({ where: { shop: SHOP } });
  });
});

describe("buylist extras", () => {
  const sf = { shop: SHOP, base: "/apps/buylist", customerId: null, storeName: "Test store" };
  const post = (path: string, fields: Record<string, string>) =>
    handleStorefront(new Request(`https://x${sf.base}/${path}`, { method: "POST", body: new URLSearchParams(fields) }), sf, path);
  const html = (r: Awaited<ReturnType<typeof handleStorefront>>) => ("html" in r ? r.html : "");

  it("reads decklist lines in the usual formats", () => {
    expect(parseDecklistLine("4 Charizard ex OBF 125")).toMatchObject({ qty: 4, name: "Charizard ex", setCode: "OBF", number: "125" });
    expect(parseDecklistLine("2x Pikachu 58/102")).toMatchObject({ qty: 2, name: "Pikachu", number: "58/102" });
    expect(parseDecklistLine("4xOP01-001 Roronoa Zoro")).toMatchObject({ qty: 4, name: "Roronoa Zoro", number: "OP01-001" });
    expect(parseDecklistLine("Mew VMAX x3")).toMatchObject({ qty: 3, name: "Mew VMAX", number: null });
    expect(parseDecklistLine("1 Boss's Orders PAL 172")).toMatchObject({ name: "Boss's Orders", setCode: "PAL", number: "172" });
    expect(parseDecklistLine("Pokémon: 12")).toBeNull();
    expect(parseDecklistLine("")).toBeNull();
  });

  it("prices a pasted list and adds the ticked cards", async () => {
    const r = await post("decklist", { intent: "decklist", list: "3 Zapdozer BYS 401\n1 Not A Real Card 999/999" });
    expect(html(r)).toContain("1 of 2 lines found");
    expect(html(r)).toContain(`${CARD}|Holofoil|NM`);
    const added = await post("decklist", { intent: "addMany", use_0: "1", opt_0: `${CARD}|Holofoil|LP`, qty_0: "3", opt_1: "", qty_1: "1" });
    if (!("redirect" in added)) throw new Error("expected a redirect");
    const c = new URL(added.redirect, "https://x").searchParams.get("c")!;
    expect((await loadCart(SHOP, c)).items).toEqual([{ cardId: CARD, finish: "Holofoil", condition: "LP", quantity: 3 }]);
  });

  it("hides conditions from customers but lets staff use them", async () => {
    await prisma.buylistLineConfig.updateMany({ where: { shop: SHOP }, data: { settings: { hiddenConditions: ["DMG", "HP"] } } });
    const r = await searchBuylist(SHOP, { q: "zapdozer", page: 1 });
    expect(r.cards[0].options.map((o) => o.condition)).toEqual(["NM", "LP", "MP"]);
    const { token } = await loadCart(SHOP, null);
    await saveCart(token, [{ cardId: CARD, finish: "Holofoil", condition: "DMG", quantity: 1 }]);
    expect((await viewCart(SHOP, token, (await loadCart(SHOP, token)).items)).lines[0].problem).toMatch(/condition/);

    // Staff re-grade NM -> HP: the offer is recalculated (HP 40% of 7.245 = 2.898 -> 2.85).
    await saveCart(token, [{ cardId: CARD, finish: "Holofoil", condition: "NM", quantity: 1 }]);
    const sub = await submitCart(SHOP, token, details);
    if (!sub.ok) throw new Error(sub.errors.join());
    const item = await prisma.buylistItem.findFirstOrThrow({ where: { submissionId: sub.submission.id } });
    await editItems(SHOP, sub.submission.id, [{ id: item.id, acceptedQty: 1, condition: "HP", cashOffer: 7.2, creditOffer: 9 }], "staff");
    const after = await prisma.buylistItem.findUniqueOrThrow({ where: { id: item.id } });
    expect([after.condition, Number(after.cashOffer), Number(after.creditOffer)]).toEqual(["HP", 2.85, 3.55]);
    await prisma.buylistLineConfig.updateMany({ where: { shop: SHOP }, data: { settings: {} } });
  });

  it("splits store credit and cash when allowed", async () => {
    expect(submissionTotals({ paymentKind: "CREDIT", cashTotal: 40, creditTotal: 50, creditShare: 50 })).toEqual({ credit: 25, cash: 20, total: 45, split: true });
    const { token } = await loadCart(SHOP, null);
    await saveCart(token, [{ cardId: CARD, finish: "Holofoil", condition: "NM", quantity: 1 }]);
    const refused = await submitCart(SHOP, token, { ...details, creditShare: 50 });
    expect(refused.ok).toBe(false); // splitting is off by default
    await prisma.buylistSettings.create({ data: { shop: SHOP, settings: { allowSplit: true, splitOptions: [50] } } });
    const ok = await submitCart(SHOP, token, { ...details, creditShare: 50 });
    if (!ok.ok) throw new Error(ok.errors.join());
    expect((await prisma.buylistSubmission.findUniqueOrThrow({ where: { id: ok.submission.id } })).creditShare).toBe(50);
    await prisma.buylistSettings.delete({ where: { shop: SHOP } });
  });

  it("takes missing-card requests and serves the theme block data", async () => {
    const bad = await post("request", { intent: "request", name: "", email: "x", cards: "" });
    expect(html(bad)).toContain("Enter your name.");
    await post("request", { intent: "request", name: "Kim", email: "kim@example.com", cards: "Japanese Pikachu promo" });
    expect(await prisma.buylistRequest.count({ where: { shop: SHOP, status: "OPEN" } })).toBe(1);

    await prisma.buylistHotlistItem.create({ data: { shop: SHOP, cardId: CARD, finish: "", bonusPct: 10 } });
    const hot = await handleStorefront(new Request(`https://x${sf.base}/api/hotlist`), sf, "api/hotlist");
    expect("json" in hot && hot.json).toMatchObject({ items: [{ id: CARD, name: "Zapdozer" }] });
    const bySet = await handleStorefront(new Request(`https://x${sf.base}?set=${SET_ID}`), sf, "");
    expect(html(bySet)).toContain("Buy Set");
    expect(html(bySet)).toContain("Zapdozer");
  });
});

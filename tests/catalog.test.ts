import { describe, expect, it } from "vitest";
import {
  initialPrice,
  render,
  renderTags,
  roundPrice,
  templateValues,
  defaultTemplate,
  finishCode,
} from "../app/lib/catalog/templates";
import {
  matchListing,
  normalizeNumber,
  parseListing,
  type CandidateCard,
} from "../app/lib/catalog/listingMatch";
import {
  handleFor,
  linkKey,
  planProducts,
  type PlanCard,
} from "../app/lib/catalog/plan";
import {
  cardFromProduct,
  setDisplayName,
} from "../app/lib/catalog/tcgcsv.server";

const card: PlanCard = {
  id: 726510,
  game: "POKEMON",
  name: "Mega Pyroar ex",
  number: "015/086",
  rarity: "Double Rare",
  cardType: "Fire",
  setName: "Chaos Rising",
  setCode: "CRI",
  releasedOn: "2026-09-01",
  isSealed: false,
  imageUrl: "https://example/img.jpg",
  printings: [
    { finish: "Holofoil", marketPrice: 2.0, lowPrice: 1.5, midPrice: 2.2 },
    {
      finish: "Reverse Holofoil",
      marketPrice: null,
      lowPrice: null,
      midPrice: null,
    },
  ],
};

describe("templates", () => {
  it("renders the store's title format and drops empty parts", () => {
    const t = defaultTemplate("POKEMON", "SINGLES");
    expect(render(t.title, templateValues(card, "Holofoil", "NM"))).toBe(
      "Pokémon TCG - Mega Pyroar ex - 015/086 - Chaos Rising - Double Rare Holo - NM",
    );
    const normal = { ...card, rarity: null };
    expect(render(t.title, templateValues(normal, "Normal", "LP"))).toBe(
      "Pokémon TCG - Mega Pyroar ex - 015/086 - Chaos Rising - LP",
    );
    expect(renderTags(t.tags, templateValues(card, "Normal", "NM"))).toEqual([
      "NM",
      "Chaos Rising",
      "Double Rare",
      "Pokemon Card",
      "raw cards",
    ]);
  });

  it("rounds up to the allowed endings and applies condition %", () => {
    expect(roundPrice(3.12, [0.49, 0.99])).toBe(3.49);
    expect(roundPrice(3.6, [0.49, 0.99])).toBe(3.99);
    expect(roundPrice(0.2, [0.49, 0.99])).toBe(0.49);
    const settings = {
      conditionPercent: { NM: 100, LP: 85, MP: 70, HP: 50, DMG: 30 },
      priceEndings: [0.99],
      minPrice: 0.99,
    };
    expect(
      initialPrice({ usd: 10, usdToStore: 1.4, condition: "NM", settings }),
    ).toEqual({ price: 14.99, missing: false });
    expect(
      initialPrice({ usd: 10, usdToStore: 1.4, condition: "HP", settings }),
    ).toEqual({ price: 7.99, missing: false });
    expect(
      initialPrice({ usd: null, usdToStore: 1.4, condition: "NM", settings }),
    ).toEqual({ price: 0.99, missing: true });
    expect(finishCode("Reverse Holofoil")).toBe("RH");
  });
});

describe("TCGCSV mapping", () => {
  it("strips the number from Pokémon names and set code prefixes", () => {
    const row = cardFromProduct("POKEMON", {
      productId: 1,
      name: "Masquerain - 003/103",
      groupId: 9,
      imageUrl: "x",
      extendedData: [
        { name: "Number", value: "003/103" },
        { name: "Rarity", value: "Common" },
        { name: "Card Type", value: "Grass" },
        { name: "HP", value: "110" },
      ],
    });
    expect(row).toMatchObject({
      name: "Masquerain",
      number: "003/103",
      rarity: "Common",
      cardType: "Grass",
      isSealed: false,
    });
    expect(row.details).toEqual({ HP: "110" });
    expect(
      cardFromProduct("POKEMON", {
        productId: 2,
        name: "Booster Box",
        groupId: 9,
      }).isSealed,
    ).toBe(true);
    expect(setDisplayName("ME06: Delta Reign")).toBe("Delta Reign");
    expect(setDisplayName("Legendary Treasures: Radiant Collection")).toBe(
      "Legendary Treasures: Radiant Collection",
    );
  });
});

describe("matching existing listings", () => {
  const c = (
    id: number,
    name: string,
    number: string,
    setName: string,
    finishes: string[],
  ): CandidateCard => ({
    id,
    name,
    number,
    setName,
    finishes,
  });
  const index = new Map<string, CandidateCard[]>();
  for (const x of [
    c(1, "Mega Pyroar ex", "015/086", "Chaos Rising", ["Holofoil"]),
    c(2, "Shellder", "31/146", "XY Base Set", ["Normal", "Reverse Holofoil"]),
    c(3, "Tapu Koko GX", "SM50", "SM Promos", ["Holofoil"]),
    c(4, "Tapu Koko GX", "SM50", "Jumbo Cards", ["Holofoil"]),
    c(5, "Pikachu", "35/108", "XY - Evolutions", ["Normal"]),
    c(6, "Blastoise", "16/101", "Plasma Blast", [
      "Holofoil",
      "Reverse Holofoil",
    ]),
  ]) {
    const k = normalizeNumber(x.number!);
    index.set(k, [...(index.get(k) ?? []), x]);
  }
  const match = (title: string, tags: string[] = []) =>
    matchListing(parseListing(title, tags), index);

  it("matches by number, name, set, finish and condition", () => {
    expect(
      match(
        "Pokémon TCG - Mega Pyroar ex - 015/086 - Chaos Rising - Double Rare Holo - NM",
      ),
    ).toEqual({
      match: { cardId: 1, finish: "Holofoil", condition: "NM", warnings: [] },
    });
    expect(
      match(
        "Pokémon TCG - Shellder Common - 31/146 - XY Base Set - Reverse Holo - LP",
      ),
    ).toEqual({
      match: {
        cardId: 2,
        finish: "Reverse Holofoil",
        condition: "LP",
        warnings: [],
      },
    });
    expect(
      match(
        "Pokémon TCG - Tapu Koko GX - SM50 - Sun & Moon Promos - Ultra Rare - DMG",
      ),
    ).toMatchObject({
      match: { cardId: 3, condition: "DMG" },
    });
  });

  it("flags a guessed finish and refuses uncertain or foreign listings", () => {
    expect(
      match("Pokémon TCG - Blastoise - 16/101 - Plasma Blast - Rare - MP"),
    ).toMatchObject({
      match: { cardId: 6, finish: "Holofoil", warnings: [] },
    });
    expect(
      match("Pokémon TCG - Shellder - 31/146 - XY Base Set - Holo - NM"),
    ).toMatchObject({
      match: { cardId: 2, finish: "Normal", warnings: ["FINISH"] },
    });
    expect(
      match(
        "Pokémon TCG - Pikachu Cracked Ice Theme Deck Deck Exclusives - 35/108 - Holo - LP",
      ),
    ).toEqual({ failure: "NO_CARD" });
    expect(
      match(
        "Pokémon TCG - Suicune - #245 - Neo Premium File 3 (Japanese) - Promo - MP",
      ),
    ).toEqual({ failure: "FOREIGN" });
    expect(
      match("Pokémon TCG - Mega Pyroar ex Booster", ["sealed products"]),
    ).toEqual({ failure: "SEALED" });
  });
});

describe("planning products", () => {
  const settings = defaultTemplate("POKEMON", "SINGLES");
  const ctx = { usdToStore: 1.4, links: new Map<string, string>() };

  it("plans one product per finish and condition with fixed handles", () => {
    const plan = planProducts(
      [card],
      settings,
      { kind: "SINGLES", conditions: ["NM", "LP"] },
      ctx,
    );
    expect(plan.products.map((p) => p.handle)).toEqual([
      "pkm-726510-h-nm",
      "pkm-726510-h-lp",
      "pkm-726510-rh-nm",
      "pkm-726510-rh-lp",
    ]);
    expect(plan.products[0].variants[0]).toMatchObject({
      sku: "PKM-726510-H-NM",
      price: 2.99,
      missingPrice: false,
    });
    expect(plan.products[2].variants[0].missingPrice).toBe(true);
    expect(handleFor(card, null, null)).toBe("pkm-726510");
  });

  it("skips every combination the store already sells", () => {
    const links = new Map([
      [linkKey(card.id, "Holofoil", "NM"), "gid://shopify/Product/1"],
    ]);
    const plan = planProducts(
      [card],
      settings,
      { kind: "SINGLES", conditions: ["NM"] },
      { ...ctx, links },
    );
    expect(plan.skippedExisting).toBe(1);
    expect(plan.products.map((p) => p.handle)).toEqual(["pkm-726510-rh-nm"]);
  });

  it("adds only missing variants to an existing product in the variants layout", () => {
    const links = new Map([
      [linkKey(card.id, "Holofoil", "NM"), "gid://shopify/Product/9"],
    ]);
    const plan = planProducts(
      [card],
      { ...settings, layout: "VARIANTS" },
      { kind: "SINGLES", conditions: ["NM", "LP"] },
      { ...ctx, links },
    );
    expect(plan.products).toHaveLength(1);
    expect(plan.products[0].existingProductId).toBe("gid://shopify/Product/9");
    expect(
      plan.products[0].variants.map((v) =>
        v.optionValues.map((o) => o.name).join("/"),
      ),
    ).toEqual(["Holo/LP", "Reverse Holo/NM", "Reverse Holo/LP"]);
    expect(plan.products[0].title).toBe(
      "Pokémon TCG - Mega Pyroar ex - 015/086 - Chaos Rising - Double Rare",
    );
  });
});

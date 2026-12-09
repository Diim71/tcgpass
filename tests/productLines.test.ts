import { describe, expect, it } from "vitest";
import { assignProductLine, hasAnyRule, parseList, productMatchesLine, type LineRules } from "../app/lib/productLines";

const line = (over: Partial<LineRules>): LineRules => ({
  id: "x",
  productTypes: [],
  includeTags: [],
  excludeTags: [],
  skuPrefix: null,
  titleContains: null,
  priority: 100,
  isActive: true,
  ...over,
});

const pokemonSingle = {
  title: "Pokémon TCG - Slowpoke (Master Ball) - 018/131 - Prismatic Evolutions - NM",
  productType: "Pokémon Card",
  tags: ["NM", "Pokemon Card", "raw cards"],
  skus: ["860207519639"],
};
const onePieceSingle = {
  title: "One Piece Card Game - Kaido - OP08-079 - Two Legends - Super Rare - NM",
  productType: "CCG Individual Cards",
  tags: ["eBay Import", "raw cards", "Ungraded"],
  skus: ["318865525487"],
};
const pokemonSealed = {
  title: "Pokémon TCG - Unova Heavy Hitters Premium Collection",
  productType: "",
  tags: ["sealed products"],
  skus: [null],
};

describe("productMatchesLine", () => {
  it("matches product type ignoring case and accents", () => {
    expect(productMatchesLine(pokemonSingle, line({ productTypes: ["pokemon card"] }))).toBe(true);
    expect(productMatchesLine(onePieceSingle, line({ productTypes: ["Pokémon Card"] }))).toBe(false);
  });

  it("requires at least one included tag", () => {
    expect(productMatchesLine(pokemonSealed, line({ includeTags: ["Sealed Products", "other"] }))).toBe(true);
    expect(productMatchesLine(pokemonSingle, line({ includeTags: ["sealed products"] }))).toBe(false);
  });

  it("drops products with an excluded tag", () => {
    expect(productMatchesLine(pokemonSingle, line({ productTypes: ["Pokémon Card"], excludeTags: ["nm"] }))).toBe(false);
  });

  it("matches on title and SKU prefix", () => {
    expect(productMatchesLine(onePieceSingle, line({ titleContains: "one piece card game" }))).toBe(true);
    expect(productMatchesLine(onePieceSingle, line({ skuPrefix: "3188" }))).toBe(true);
    expect(productMatchesLine(onePieceSingle, line({ skuPrefix: "999" }))).toBe(false);
    expect(productMatchesLine(pokemonSealed, line({ skuPrefix: "1" }))).toBe(false);
  });

  it("never matches inactive lines or lines without rules", () => {
    expect(productMatchesLine(pokemonSingle, line({}))).toBe(false);
    expect(productMatchesLine(pokemonSingle, line({ productTypes: ["Pokémon Card"], isActive: false }))).toBe(false);
    expect(hasAnyRule(line({}))).toBe(false);
  });
});

describe("assignProductLine", () => {
  const lines = [
    line({ id: "sealed", includeTags: ["sealed products"], titleContains: "Pokémon", priority: 30 }),
    line({ id: "op", titleContains: "One Piece Card Game", excludeTags: ["sealed products"], priority: 20 }),
    line({ id: "poke", productTypes: ["Pokémon Card"], priority: 10 }),
    line({ id: "broad", includeTags: ["raw cards"], priority: 50 }),
  ];

  it("picks the lowest-priority matching line", () => {
    expect(assignProductLine(pokemonSingle, lines)).toBe("poke");
    expect(assignProductLine(onePieceSingle, lines)).toBe("op");
    expect(assignProductLine(pokemonSealed, lines)).toBe("sealed");
  });

  it("returns null when nothing matches", () => {
    expect(assignProductLine({ title: "Mario Kart", productType: "Video Game", tags: [], skus: [] }, lines)).toBeNull();
  });
});

describe("parseList", () => {
  it("splits on commas and newlines, trims and dedupes", () => {
    expect(parseList(" NM, LP\nnm ,, Holo ")).toEqual(["NM", "LP", "Holo"]);
    expect(parseList(null)).toEqual([]);
  });
});

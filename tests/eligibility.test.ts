import { describe, expect, it } from "vitest";
import { isGradedListing, pricingExclusion } from "../app/lib/pricing/eligibility";

// Titles, tags and product types as they appear in the store.
describe("raw singles only", () => {
  it("recognises graded cards by title, tag or product type", () => {
    for (const title of [
      "Pokémon TCG - Charizard - 4/102 - Celebrations Classic Collection - Holo - PSA 10",
      "One Piece Card Game - Monkey.D.Luffy (Judge Pack Promo) - OP03-070 - Promo Judge Pack - Promo - CGC 10 Pristine",
      "Pokémon TCG - Heliolisk - 229/217 - Ascended Heroes - Illustration Rare - TAG 10",
      "Pokémon TCG - Celebi - 92/102 - HS Triumphant - Holo Rare - PSA 2",
      "Pokémon TCG - Umbreon - BGS 9.5",
      "Pokémon TCG - Mew - PSA Authentic",
    ])
      expect(isGradedListing({ title }), title).toBe(true);
    expect(isGradedListing({ title: "Celebi VMAX", tags: ["eBay Import", "Graded", "graded cards"] })).toBe(true);
    expect(isGradedListing({ title: "Dark Charizard - 21/82", productType: "Graded Card" })).toBe(true);
    expect(isGradedListing({ title: "Charizard EX", tags: ["PSA 10"] })).toBe(true);
  });

  it("leaves raw cards alone, including card names that look like graders", () => {
    for (const p of [
      { title: "Pokémon TCG - Hero's Cape - 152/162 - Temporal Forces - ACE SPEC Rare - NM", tags: ["eBay Import", "raw cards", "Ungraded"] },
      { title: "Pokémon TCG - Pikachu & Zekrom GX - 33/181 - Team Up - TAG TEAM - NM" },
      { title: "Pokémon TCG - Absol ex - 214/197 - Obsidian Flames - Ultra Rare", productType: "CCG Individual Cards", tags: ["Ungraded"] },
      { title: "EVORETRO Graded Card Sleeves (Pack of 100)", productType: "Card Supplies" },
    ])
      expect(isGradedListing(p), p.title).toBe(false);
  });

  it("excludes sealed products however they are marked", () => {
    const raw = { title: "Card", tags: [] };
    expect(pricingExclusion(raw, { isSealed: true }, "NM")).toBe("SEALED");
    expect(pricingExclusion(raw, { isSealed: false }, "")).toBe("SEALED");
    expect(pricingExclusion(raw, null, "NM", "SEALED")).toBe("SEALED");
    expect(pricingExclusion({ title: "ETB", tags: ["Sealed Products"] }, null, null)).toBe("SEALED");
    expect(pricingExclusion(raw, { isSealed: false }, "NM", "SINGLES")).toBeNull();
    expect(pricingExclusion({ title: "Charizard - PSA 10" }, { isSealed: false }, "NM")).toBe("GRADED");
  });
});

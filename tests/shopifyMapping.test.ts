import { describe, expect, it } from "vitest";
import { BulkProductCollector, productFromWebhook, productsBulkQuery } from "../app/lib/shopifyMapping";

describe("BulkProductCollector", () => {
  it("joins variants to products even when rows arrive out of order", () => {
    const c = new BulkProductCollector();
    const rows = [
      { id: "gid://shopify/ProductVariant/2", title: "Default Title", sku: "B", price: "2.50", inventoryQuantity: 3, position: 1, inventoryItem: { id: "gid://shopify/InventoryItem/2" }, selectedOptions: [{ name: "Title", value: "Default Title" }], __parentId: "gid://shopify/Product/20" },
      { id: "gid://shopify/Product/10", title: "Card A", handle: "card-a", productType: "Pokémon Card", vendor: "V", tags: ["NM"], status: "ACTIVE", updatedAt: "2026-12-09T02:00:00Z", featuredMedia: { preview: { image: { url: "https://cdn/x.png" } } } },
      { id: "gid://shopify/ProductVariant/1", title: "Default Title", sku: "", price: "1.00", compareAtPrice: null, inventoryQuantity: 0, position: 1, inventoryItem: null, selectedOptions: [], __parentId: "gid://shopify/Product/10" },
      { id: "gid://shopify/Product/20", title: "Card B", handle: "card-b", productType: "", vendor: "", tags: [], status: "DRAFT", updatedAt: null, featuredMedia: null },
      { id: "gid://shopify/ProductVariant/3", title: "x", sku: "Z", price: "9", position: 1, __parentId: "gid://shopify/Product/99" },
    ];
    for (const r of rows) c.push(JSON.stringify(r));
    c.push("");
    const { products, orphanVariants } = c.finish();

    expect(orphanVariants).toBe(1);
    const a = products.find((p) => p.id.endsWith("/10"))!;
    expect(a.imageUrl).toBe("https://cdn/x.png");
    expect(a.variants).toHaveLength(1);
    expect(a.variants[0].sku).toBeNull();
    expect(a.shopifyUpdatedAt?.toISOString()).toBe("2026-12-09T02:00:00.000Z");
    const b = products.find((p) => p.id.endsWith("/20"))!;
    expect(b.variants[0]).toMatchObject({ sku: "B", price: "2.50", inventoryQuantity: 3, inventoryItemId: "gid://shopify/InventoryItem/2" });
  });
});

describe("productFromWebhook", () => {
  it("maps the REST webhook payload", () => {
    const p = productFromWebhook({
      id: 123,
      admin_graphql_api_id: "gid://shopify/Product/123",
      title: "Card",
      handle: "card",
      product_type: "Pokémon Card",
      vendor: "V",
      tags: "NM, Holo , raw cards",
      status: "active",
      updated_at: "2026-12-09T10:00:00-05:00",
      image: { src: "https://cdn/img.png" },
      options: [{ name: "Condition", position: 1 }],
      variants: [
        { id: 5, admin_graphql_api_id: "gid://shopify/ProductVariant/5", title: "NM", sku: "S1", price: "4.99", compare_at_price: null, inventory_quantity: 2, inventory_item_id: 77, option1: "NM", option2: null, option3: null, position: 1 },
      ],
    });
    expect(p.tags).toEqual(["NM", "Holo", "raw cards"]);
    expect(p.status).toBe("ACTIVE");
    expect(p.variants[0]).toMatchObject({
      id: "gid://shopify/ProductVariant/5",
      inventoryItemId: "gid://shopify/InventoryItem/77",
      options: [{ name: "Condition", value: "NM" }],
      compareAtPrice: null,
    });
  });
});

describe("productsBulkQuery", () => {
  it("adds a search filter only when given", () => {
    expect(productsBulkQuery()).toContain("products {");
    expect(productsBulkQuery("updated_at:>'2026-01-01T00:00:00.000Z'")).toContain(
      `products(query: "updated_at:>'2026-01-01T00:00:00.000Z'")`,
    );
  });
});

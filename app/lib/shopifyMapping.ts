// Pure mapping helpers that turn Shopify data (bulk-operation JSONL lines and
// webhook payloads) into the app's product/variant records. No I/O here, so
// it is fully unit-tested.

export interface ProductRecord {
  id: string;
  title: string;
  handle: string;
  productType: string;
  vendor: string;
  tags: string[];
  status: string;
  imageUrl: string | null;
  shopifyUpdatedAt: Date | null;
  variants: VariantRecord[];
}

export interface VariantRecord {
  id: string;
  title: string;
  sku: string | null;
  price: string;
  compareAtPrice: string | null;
  inventoryQuantity: number;
  inventoryItemId: string | null;
  options: { name: string; value: string }[];
  position: number;
}

/** GraphQL selection used both by the bulk export and by single-product refreshes. */
export const PRODUCT_FIELDS = `
  id
  title
  handle
  productType
  vendor
  tags
  status
  updatedAt
  featuredMedia { preview { image { url } } }
`;

export const VARIANT_FIELDS = `
  id
  title
  sku
  price
  compareAtPrice
  inventoryQuantity
  position
  inventoryItem { id }
  selectedOptions { name value }
`;

/** Bulk query; `search` is a Shopify product search string such as `updated_at:>'2026-01-01'`. */
export function productsBulkQuery(search?: string): string {
  const args = search ? `(query: ${JSON.stringify(search)})` : "";
  return `{
  products${args} {
    edges {
      node {
        ${PRODUCT_FIELDS}
        variants {
          edges {
            node {
              ${VARIANT_FIELDS}
            }
          }
        }
      }
    }
  }
}`;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function toProduct(node: any): ProductRecord {
  return {
    id: node.id,
    title: node.title ?? "",
    handle: node.handle ?? "",
    productType: node.productType ?? "",
    vendor: node.vendor ?? "",
    tags: Array.isArray(node.tags) ? node.tags : [],
    status: node.status ?? "ACTIVE",
    imageUrl: node.featuredMedia?.preview?.image?.url ?? null,
    shopifyUpdatedAt: node.updatedAt ? new Date(node.updatedAt) : null,
    variants: [],
  };
}

function toVariant(node: any): VariantRecord {
  return {
    id: node.id,
    title: node.title ?? "",
    sku: node.sku || null,
    price: String(node.price ?? "0"),
    compareAtPrice: node.compareAtPrice != null ? String(node.compareAtPrice) : null,
    inventoryQuantity: Number(node.inventoryQuantity ?? 0),
    inventoryItemId: node.inventoryItem?.id ?? null,
    options: Array.isArray(node.selectedOptions) ? node.selectedOptions : [],
    position: Number(node.position ?? 0),
  };
}

/**
 * Collects bulk-operation JSONL rows into products. Without `groupObjects`,
 * Shopify does not guarantee that child rows (variants, which carry
 * `__parentId`) follow their parent, so rows are buffered and joined at the end.
 */
export class BulkProductCollector {
  private products = new Map<string, ProductRecord>();
  private variantsByParent = new Map<string, VariantRecord[]>();

  push(line: string) {
    const trimmed = line.trim();
    if (!trimmed) return;
    const row = JSON.parse(trimmed);
    if (row.__parentId) {
      const list = this.variantsByParent.get(row.__parentId) ?? [];
      list.push(toVariant(row));
      this.variantsByParent.set(row.__parentId, list);
      return;
    }
    if (typeof row.id === "string" && row.id.includes("/Product/")) {
      this.products.set(row.id, toProduct(row));
    }
  }

  /** Returns the assembled products and the number of variant rows whose product was missing. */
  finish(): { products: ProductRecord[]; orphanVariants: number } {
    let orphanVariants = 0;
    for (const [parentId, variants] of this.variantsByParent) {
      const product = this.products.get(parentId);
      if (!product) {
        orphanVariants += variants.length;
        continue;
      }
      product.variants = variants.sort((a, b) => a.position - b.position);
    }
    return { products: [...this.products.values()], orphanVariants };
  }
}

/** Maps a GraphQL product node with `variants(first:N){edges{node}}` to a record. */
export function productFromGraphql(node: any): ProductRecord {
  const product = toProduct(node);
  product.variants = (node.variants?.edges ?? []).map((e: any) => toVariant(e.node));
  return product;
}

/** Maps a `products/create` / `products/update` webhook payload (REST shape). */
export function productFromWebhook(payload: any): ProductRecord {
  const tags =
    typeof payload.tags === "string"
      ? payload.tags.split(",").map((t: string) => t.trim()).filter(Boolean)
      : Array.isArray(payload.tags)
        ? payload.tags
        : [];
  const optionNames: string[] = (payload.options ?? [])
    .slice()
    .sort((a: any, b: any) => (a.position ?? 0) - (b.position ?? 0))
    .map((o: any) => o.name);

  return {
    id: payload.admin_graphql_api_id ?? `gid://shopify/Product/${payload.id}`,
    title: payload.title ?? "",
    handle: payload.handle ?? "",
    productType: payload.product_type ?? "",
    vendor: payload.vendor ?? "",
    tags,
    status: String(payload.status ?? "active").toUpperCase(),
    imageUrl: payload.image?.src ?? payload.images?.[0]?.src ?? null,
    shopifyUpdatedAt: payload.updated_at ? new Date(payload.updated_at) : null,
    variants: (payload.variants ?? []).map((v: any) => ({
      id: v.admin_graphql_api_id ?? `gid://shopify/ProductVariant/${v.id}`,
      title: v.title ?? "",
      sku: v.sku || null,
      price: String(v.price ?? "0"),
      compareAtPrice: v.compare_at_price != null && v.compare_at_price !== "" ? String(v.compare_at_price) : null,
      inventoryQuantity: Number(v.inventory_quantity ?? 0),
      inventoryItemId: v.inventory_item_id ? `gid://shopify/InventoryItem/${v.inventory_item_id}` : null,
      options: [v.option1, v.option2, v.option3]
        .map((value, i) => (value != null ? { name: optionNames[i] ?? `Option ${i + 1}`, value: String(value) } : null))
        .filter((o): o is { name: string; value: string } => o !== null),
      position: Number(v.position ?? 0),
    })),
  };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

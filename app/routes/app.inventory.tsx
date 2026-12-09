import type { Prisma } from "@prisma/client";
import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, useLoaderData, useSearchParams } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import { requireAdmin } from "../lib/admin.server";
import { formatMoney } from "../lib/format";

const PAGE_SIZE = 50;

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop } = await requireAdmin(request);
  const url = new URL(request.url);
  const q = (url.searchParams.get("q") ?? "").trim();
  const line = url.searchParams.get("line") ?? "";
  const stock = url.searchParams.get("stock") ?? "";
  const page = Math.max(1, Number(url.searchParams.get("page") ?? 1) || 1);

  const where: Prisma.ProductWhereInput = { shop };
  if (q) {
    where.OR = [
      { title: { contains: q, mode: "insensitive" } },
      { variants: { some: { sku: { contains: q, mode: "insensitive" } } } },
      { tags: { has: q } },
    ];
  }
  if (line === "none") where.productLineId = null;
  else if (line) where.productLineId = line;
  if (stock === "in") where.variants = { some: { inventoryQuantity: { gt: 0 } } };
  if (stock === "out") where.variants = { every: { inventoryQuantity: { lte: 0 } } };

  const [products, total, lines] = await Promise.all([
    prisma.product.findMany({
      where,
      include: { variants: { orderBy: { position: "asc" } }, productLine: { select: { name: true } } },
      orderBy: { title: "asc" },
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
    }),
    prisma.product.count({ where }),
    prisma.productLine.findMany({ where: { shop }, orderBy: { priority: "asc" }, select: { id: true, name: true } }),
  ]);

  const numericShopId = shop.replace(".myshopify.com", "");
  return {
    q,
    line,
    stock,
    page,
    total,
    hasNext: page * PAGE_SIZE < total,
    lines,
    adminBase: `https://admin.shopify.com/store/${numericShopId}/products/`,
    products: products.map((p) => ({
      id: p.id,
      numericId: p.id.split("/").pop(),
      title: p.title,
      imageUrl: p.imageUrl,
      productType: p.productType,
      status: p.status,
      line: p.productLine?.name ?? null,
      skus: p.variants.map((v) => v.sku).filter(Boolean).join(", "),
      quantity: p.variants.reduce((n, v) => n + v.inventoryQuantity, 0),
      price:
        p.variants.length === 0
          ? null
          : p.variants.length === 1
            ? p.variants[0].price.toString()
            : `${Math.min(...p.variants.map((v) => Number(v.price)))}`,
      multiPrice: new Set(p.variants.map((v) => v.price.toString())).size > 1,
    })),
  };
};

export default function Inventory() {
  const data = useLoaderData<typeof loader>();
  const [params, setParams] = useSearchParams();
  const goPage = (page: number) => {
    const p = new URLSearchParams(params);
    p.set("page", String(page));
    setParams(p);
  };

  return (
    <s-page heading="Inventory" inlineSize="large">
      <s-section>
        <Form method="get">
          <s-grid gridTemplateColumns="2fr 1fr 1fr auto" gap="base" alignItems="end">
            <s-search-field label="Search" name="q" value={data.q} placeholder="Card name, SKU or exact tag" />
            <s-select label="Product line" name="line" value={data.line}>
              <s-option value="">All</s-option>
              <s-option value="none">Not in a product line</s-option>
              {data.lines.map((l) => (
                <s-option key={l.id} value={l.id}>
                  {l.name}
                </s-option>
              ))}
            </s-select>
            <s-select label="Stock" name="stock" value={data.stock}>
              <s-option value="">Any</s-option>
              <s-option value="in">In stock</s-option>
              <s-option value="out">Out of stock</s-option>
            </s-select>
            <s-button type="submit">Filter</s-button>
          </s-grid>
        </Form>
      </s-section>

      <s-section padding="none">
        {data.products.length === 0 ? (
          <s-box padding="base">
            <s-paragraph>
              No products found. If you haven’t imported your catalog yet, go to{" "}
              <s-link href="/app/settings">Settings &amp; sync</s-link> and choose “Sync all products”.
            </s-paragraph>
          </s-box>
        ) : (
          <s-table>
            <s-table-header-row>
              <s-table-header listSlot="primary">Product</s-table-header>
              <s-table-header>Product line</s-table-header>
              <s-table-header>SKU</s-table-header>
              <s-table-header format="numeric">Price</s-table-header>
              <s-table-header format="numeric">Stock</s-table-header>
              <s-table-header>Status</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {data.products.map((p) => (
                <s-table-row key={p.id}>
                  <s-table-cell>
                    <s-stack direction="inline" gap="small-200" alignItems="center">
                      <s-thumbnail src={p.imageUrl ?? undefined} alt={p.title} size="small" />
                      <s-link href={`${data.adminBase}${p.numericId}`} target="_blank">
                        {p.title}
                      </s-link>
                    </s-stack>
                  </s-table-cell>
                  <s-table-cell>{p.line ?? <s-text color="subdued">None</s-text>}</s-table-cell>
                  <s-table-cell>{p.skus || "—"}</s-table-cell>
                  <s-table-cell>
                    {p.multiPrice ? "from " : ""}
                    {formatMoney(p.price)}
                  </s-table-cell>
                  <s-table-cell>{p.quantity}</s-table-cell>
                  <s-table-cell>
                    <s-badge tone={p.status === "ACTIVE" ? "success" : "neutral"}>
                      {p.status.charAt(0) + p.status.slice(1).toLowerCase()}
                    </s-badge>
                  </s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        )}
      </s-section>

      <s-stack direction="inline" gap="base" alignItems="center">
        <s-text>
          {data.total} products · page {data.page}
        </s-text>
        {data.page > 1 && <s-button onClick={() => goPage(data.page - 1)}>Previous</s-button>}
        {data.hasNext && <s-button onClick={() => goPage(data.page + 1)}>Next</s-button>}
      </s-stack>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);

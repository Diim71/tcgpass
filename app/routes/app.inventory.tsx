import type { Prisma } from "@prisma/client";
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import {
  Form,
  useActionData,
  useLoaderData,
  useNavigation,
  useSearchParams,
} from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import { requireAdmin } from "../lib/admin.server";
import { formatMoney } from "../lib/format";
import { logActivity } from "../lib/activity.server";
import {
  lockVariants,
  setManualPrice,
  unlockVariants,
} from "../lib/pricing/run.server";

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
  if (stock === "in")
    where.variants = { some: { inventoryQuantity: { gt: 0 } } };
  if (stock === "out")
    where.variants = { every: { inventoryQuantity: { lte: 0 } } };

  const [products, total, lines] = await Promise.all([
    prisma.product.findMany({
      where,
      include: {
        variants: { orderBy: { position: "asc" } },
        productLine: { select: { name: true } },
      },
      orderBy: { title: "asc" },
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
    }),
    prisma.product.count({ where }),
    prisma.productLine.findMany({
      where: { shop },
      orderBy: { priority: "asc" },
      select: { id: true, name: true },
    }),
  ]);

  const variantIds = products.flatMap((p) => p.variants.map((v) => v.id));
  const [locks, links] = await Promise.all([
    prisma.priceLock.findMany({
      where: { shop, variantId: { in: variantIds } },
      select: { productId: true, reason: true },
    }),
    prisma.catalogLink.findMany({
      where: { shop, productId: { in: products.map((p) => p.id) } },
      select: { productId: true },
      distinct: ["productId"],
    }),
  ]);
  const lockBy = new Map(locks.map((l) => [l.productId, l.reason]));
  const linked = new Set(links.map((l) => l.productId));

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
      skus: p.variants
        .map((v) => v.sku)
        .filter(Boolean)
        .join(", "),
      quantity: p.variants.reduce((n, v) => n + v.inventoryQuantity, 0),
      price:
        p.variants.length === 0
          ? null
          : p.variants.length === 1
            ? p.variants[0].price.toString()
            : `${Math.min(...p.variants.map((v) => Number(v.price)))}`,
      multiPrice: new Set(p.variants.map((v) => v.price.toString())).size > 1,
      lock: lockBy.get(p.id) ?? null,
      linked: linked.has(p.id),
    })),
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, actor, admin } = await requireAdmin(request);
  const form = await request.formData();
  const intent = String(form.get("intent"));
  const productId = String(form.get("productId"));
  const product = await prisma.product.findFirst({
    where: { id: productId, shop },
    include: { variants: { select: { id: true } } },
  });
  if (!product) return { error: "Product not found" };
  const items = product.variants.map((v) => ({ variantId: v.id, productId }));

  if (intent === "setPrice") {
    const price = Number(String(form.get("price") ?? "").replace(",", "."));
    if (!(price > 0)) return { error: "Enter a price above 0" };
    try {
      await setManualPrice(
        admin,
        shop,
        productId,
        Math.round(price * 100) / 100,
        actor ?? "staff",
      );
    } catch (err) {
      return {
        error: `Shopify refused the price: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    await logActivity(
      shop,
      actor,
      "pricing.manual",
      `Set ${product.title} to ${price.toFixed(2)} $ and locked it`,
      { productId, price },
    );
    return {
      notice: `${product.title}: price set to ${formatMoney(price)} and locked.`,
    };
  }
  if (intent === "lock") {
    await lockVariants(shop, items, actor);
    await logActivity(
      shop,
      actor,
      "pricing.lock",
      `Locked the price of ${product.title}`,
      { productId },
    );
    return { notice: `${product.title}: price locked.` };
  }
  if (intent === "unlock") {
    await unlockVariants(
      shop,
      items.map((x) => x.variantId),
    );
    await logActivity(
      shop,
      actor,
      "pricing.unlock",
      `Unlocked the price of ${product.title}`,
      { productId },
    );
    return {
      notice: `${product.title}: price unlocked; automatic pricing applies again.`,
    };
  }
  return { error: "Unknown action" };
};

function RowForm({
  intent,
  productId,
  label,
  busy,
}: {
  intent: string;
  productId: string;
  label: string;
  busy: boolean;
}) {
  return (
    <Form method="post">
      <input type="hidden" name="intent" value={intent} />
      <input type="hidden" name="productId" value={productId} />
      <s-button
        type="submit"
        variant="tertiary"
        {...(busy ? { disabled: true } : {})}
      >
        {label}
      </s-button>
    </Form>
  );
}

export default function Inventory() {
  const data = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const busy = useNavigation().state === "submitting";
  const [params, setParams] = useSearchParams();
  const goPage = (page: number) => {
    const p = new URLSearchParams(params);
    p.set("page", String(page));
    setParams(p);
  };

  return (
    <s-page heading="Inventory" inlineSize="large">
      {result && "notice" in result && (
        <s-banner tone="success">{result.notice}</s-banner>
      )}
      {result && "error" in result && (
        <s-banner tone="critical">{result.error}</s-banner>
      )}
      <s-section>
        <Form method="get">
          <s-grid
            gridTemplateColumns="2fr 1fr 1fr auto"
            gap="base"
            alignItems="end"
          >
            <s-search-field
              label="Search"
              name="q"
              value={data.q}
              placeholder="Card name, SKU or exact tag"
            />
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
              <s-link href="/app/settings">Settings &amp; sync</s-link> and
              choose “Sync all products”.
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
              <s-table-header>Price</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {data.products.map((p) => (
                <s-table-row key={p.id}>
                  <s-table-cell>
                    <s-stack
                      direction="inline"
                      gap="small-200"
                      alignItems="center"
                    >
                      <s-thumbnail
                        src={p.imageUrl ?? undefined}
                        alt={p.title}
                        size="small"
                      />
                      <s-link
                        href={`${data.adminBase}${p.numericId}`}
                        target="_blank"
                      >
                        {p.title}
                      </s-link>
                    </s-stack>
                  </s-table-cell>
                  <s-table-cell>
                    {p.line ?? <s-text color="subdued">None</s-text>}
                  </s-table-cell>
                  <s-table-cell>{p.skus || "—"}</s-table-cell>
                  <s-table-cell>
                    {p.multiPrice ? "from " : ""}
                    {formatMoney(p.price)}
                  </s-table-cell>
                  <s-table-cell>{p.quantity}</s-table-cell>
                  <s-table-cell>
                    <s-badge
                      tone={p.status === "ACTIVE" ? "success" : "neutral"}
                    >
                      {p.status.charAt(0) + p.status.slice(1).toLowerCase()}
                    </s-badge>
                  </s-table-cell>
                  <s-table-cell>
                    <s-stack
                      direction="inline"
                      gap="small-200"
                      alignItems="center"
                    >
                      {p.lock ? (
                        <s-badge tone="warning">
                          {p.lock === "MANUAL_PRICE" ? "Set by hand" : "Locked"}
                        </s-badge>
                      ) : p.linked ? (
                        <s-badge tone="info">Automatic</s-badge>
                      ) : (
                        <s-text color="subdued">Not in catalog</s-text>
                      )}
                      <Form method="post">
                        <input type="hidden" name="intent" value="setPrice" />
                        <input type="hidden" name="productId" value={p.id} />
                        <s-stack
                          direction="inline"
                          gap="small-200"
                          alignItems="center"
                        >
                          <s-number-field
                            label="New price"
                            labelAccessibilityVisibility="exclusive"
                            name="price"
                            step={0.01}
                            min={0.01}
                            placeholder="0.00"
                          />
                          <s-button
                            type="submit"
                            variant="tertiary"
                            {...(busy ? { disabled: true } : {})}
                          >
                            Set &amp; lock
                          </s-button>
                        </s-stack>
                      </Form>
                      {p.lock ? (
                        <RowForm
                          intent="unlock"
                          productId={p.id}
                          label="Unlock"
                          busy={busy}
                        />
                      ) : (
                        <RowForm
                          intent="lock"
                          productId={p.id}
                          label="Lock"
                          busy={busy}
                        />
                      )}
                    </s-stack>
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
        {data.page > 1 && (
          <s-button onClick={() => goPage(data.page - 1)}>Previous</s-button>
        )}
        {data.hasNext && (
          <s-button onClick={() => goPage(data.page + 1)}>Next</s-button>
        )}
      </s-stack>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) =>
  boundary.headers(headersArgs);

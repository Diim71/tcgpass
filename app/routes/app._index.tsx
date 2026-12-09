import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import { requireAdmin } from "../lib/admin.server";
import { formatDateTime, humanize, JOB_STATUS_TONE } from "../lib/format";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop } = await requireAdmin(request);
  const [state, products, variants, inStock, lines, lineCounts, unassigned, recentJobs] = await Promise.all([
    prisma.shopState.findUnique({ where: { shop } }),
    prisma.product.count({ where: { shop } }),
    prisma.variant.count({ where: { shop } }),
    prisma.product.count({ where: { shop, variants: { some: { inventoryQuantity: { gt: 0 } } } } }),
    prisma.productLine.findMany({ where: { shop }, orderBy: { priority: "asc" } }),
    prisma.product.groupBy({ by: ["productLineId"], where: { shop }, _count: { _all: true } }),
    prisma.product.count({ where: { shop, productLineId: null } }),
    prisma.job.findMany({ where: { shop }, orderBy: { createdAt: "desc" }, take: 5 }),
  ]);
  const countBy = new Map(lineCounts.map((c) => [c.productLineId, c._count._all]));

  return {
    productsSyncedAt: state?.productsSyncedAt?.toISOString() ?? null,
    products,
    variants,
    inStock,
    unassigned,
    lines: lines.map((l) => ({ id: l.id, name: l.name, products: countBy.get(l.id) ?? 0, isActive: l.isActive })),
    checklist: [
      { done: products > 0, label: "Import your Shopify products", href: "/app/settings" },
      { done: lines.length > 0, label: "Set up product lines", href: "/app/product-lines" },
    ],
    recentJobs: recentJobs.map((j) => ({
      id: j.id,
      label: j.label || j.type,
      status: j.status,
      message: j.message,
      createdAt: j.createdAt.toISOString(),
    })),
  };
};

export default function Dashboard() {
  const data = useLoaderData<typeof loader>();
  const pending = data.checklist.filter((c) => !c.done);

  return (
    <s-page heading="Dashboard">
      {pending.length > 0 && (
        <s-section heading="Setup checklist">
          <s-stack direction="block" gap="small-200">
            {data.checklist.map((c) => (
              <s-stack key={c.label} direction="inline" gap="small-200" alignItems="center">
                <s-badge tone={c.done ? "success" : "neutral"}>{c.done ? "Done" : "To do"}</s-badge>
                <s-link href={c.href}>{c.label}</s-link>
              </s-stack>
            ))}
          </s-stack>
        </s-section>
      )}

      <s-section heading="Catalog">
        <s-grid gridTemplateColumns="repeat(4, 1fr)" gap="base">
          <Stat label="Products" value={data.products} />
          <Stat label="Variants" value={data.variants} />
          <Stat label="Products in stock" value={data.inStock} />
          <Stat label="Not in a product line" value={data.unassigned} />
        </s-grid>
        <s-paragraph>Last full or recent sync: {formatDateTime(data.productsSyncedAt)}</s-paragraph>
      </s-section>

      <s-section heading="Product lines">
        {data.lines.length === 0 ? (
          <s-paragraph>
            No product lines yet. <s-link href="/app/product-lines">Set them up</s-link>.
          </s-paragraph>
        ) : (
          <s-unordered-list>
            {data.lines.map((l) => (
              <s-list-item key={l.id}>
                <s-link href={`/app/inventory?line=${l.id}`}>{l.name}</s-link>: {l.products} products
                {!l.isActive && " (inactive)"}
              </s-list-item>
            ))}
          </s-unordered-list>
        )}
      </s-section>

      <s-section slot="aside" heading="Recent tasks">
        {data.recentJobs.length === 0 ? (
          <s-paragraph>No tasks yet.</s-paragraph>
        ) : (
          <s-stack direction="block" gap="small-200">
            {data.recentJobs.map((j) => (
              <s-stack key={j.id} direction="block" gap="none">
                <s-stack direction="inline" gap="small-200" alignItems="center">
                  <s-text type="strong">{j.label}</s-text>
                  <s-badge tone={JOB_STATUS_TONE[j.status] ?? "neutral"}>{humanize(j.status)}</s-badge>
                </s-stack>
                <s-text color="subdued">{j.message ?? formatDateTime(j.createdAt)}</s-text>
              </s-stack>
            ))}
            <s-link href="/app/tasks">All tasks</s-link>
          </s-stack>
        )}
      </s-section>
    </s-page>
  );
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <s-box padding="base" borderWidth="base" borderRadius="base">
      <s-stack direction="block" gap="none">
        <s-text color="subdued">{label}</s-text>
        <s-heading>{value.toLocaleString("en-CA")}</s-heading>
      </s-stack>
    </s-box>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);

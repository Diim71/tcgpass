import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, useActionData, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import { requireAdmin } from "../lib/admin.server";
import { enqueueJob } from "../lib/jobs.server";
import { logActivity } from "../lib/activity.server";
import { GAMES, LINE_KINDS } from "../lib/productLines";

// Starting point based on how Les Cartes Fantastiques tags its catalog today.
// Every rule can be edited afterwards.
const SUGGESTED_LINES = [
  {
    name: "Pokémon Singles",
    game: "POKEMON",
    kind: "SINGLES",
    titleContains: "Pokémon TCG",
    includeTags: ["raw cards"],
    priority: 10,
  },
  {
    name: "One Piece Singles",
    game: "ONE_PIECE",
    kind: "SINGLES",
    titleContains: "One Piece Card Game",
    includeTags: ["raw cards"],
    priority: 20,
  },
  {
    name: "Pokémon Sealed",
    game: "POKEMON",
    kind: "SEALED",
    includeTags: ["sealed products"],
    titleContains: "Pokémon TCG",
    priority: 30,
  },
  {
    name: "One Piece Sealed",
    game: "ONE_PIECE",
    kind: "SEALED",
    includeTags: ["sealed products"],
    titleContains: "One Piece",
    priority: 40,
  },
];

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop } = await requireAdmin(request);
  const [lines, counts, unassigned, totalProducts] = await Promise.all([
    prisma.productLine.findMany({ where: { shop }, orderBy: [{ priority: "asc" }, { name: "asc" }] }),
    prisma.product.groupBy({ by: ["productLineId"], where: { shop }, _count: { _all: true } }),
    prisma.product.count({ where: { shop, productLineId: null } }),
    prisma.product.count({ where: { shop } }),
  ]);
  const countBy = new Map(counts.map((c) => [c.productLineId, c._count._all]));
  return {
    totalProducts,
    unassigned,
    lines: lines.map((l) => ({
      id: l.id,
      name: l.name,
      game: GAMES.find((g) => g.value === l.game)?.label ?? l.game,
      kind: LINE_KINDS.find((k) => k.value === l.kind)?.label ?? l.kind,
      priority: l.priority,
      isActive: l.isActive,
      products: countBy.get(l.id) ?? 0,
    })),
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, actor } = await requireAdmin(request);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");

  if (intent === "create-suggested") {
    const existing = await prisma.productLine.count({ where: { shop } });
    if (existing > 0) return { error: "Suggested lines can only be added when no product lines exist yet." };
    await prisma.productLine.createMany({ data: SUGGESTED_LINES.map((l) => ({ shop, ...l })) });
    await logActivity(shop, actor, "product_line.suggested", `Created ${SUGGESTED_LINES.length} suggested product lines`);
  }
  if (intent === "create-suggested" || intent === "reassign") {
    await enqueueJob(shop, "ASSIGN_PRODUCT_LINES", {}, { createdBy: actor, dedupe: true });
    return { ok: "Product lines are being re-applied to all products. This takes a few seconds." };
  }
  return null;
};

export default function ProductLines() {
  const data = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();

  return (
    <s-page heading="Product lines">
      <s-button slot="primary-action" variant="primary" href="/app/product-lines/new">
        Add product line
      </s-button>

      {result && "ok" in result && <s-banner tone="success">{result.ok}</s-banner>}
      {result && "error" in result && <s-banner tone="critical">{result.error}</s-banner>}

      <s-section>
        <s-paragraph>
          A product line is a group of products that share pricing and buylist rules, such as “Pokémon Singles”. Each
          product belongs to the first active line (lowest priority number) whose rules it matches.
        </s-paragraph>
        <s-paragraph>
          {data.totalProducts} products synced · {data.unassigned} not in any product line
        </s-paragraph>
      </s-section>

      {data.lines.length === 0 ? (
        <s-section heading="Get started">
          <s-paragraph>
            Add the suggested lines to start quickly. They are based on your current catalog: singles are tagged “raw
            cards” and sealed products “sealed products”, and the game is in the title (“Pokémon TCG”, “One Piece Card
            Game”). Matching ignores accents, so “Pokemon TCG” titles are included. You can edit every rule afterwards.
          </s-paragraph>
          <Form method="post">
            <input type="hidden" name="intent" value="create-suggested" />
            <s-button type="submit" variant="primary">
              Add suggested product lines
            </s-button>
          </Form>
        </s-section>
      ) : (
        <s-section padding="none">
          <s-table>
            <s-table-header-row>
              <s-table-header listSlot="primary">Name</s-table-header>
              <s-table-header>Game</s-table-header>
              <s-table-header>Type</s-table-header>
              <s-table-header format="numeric">Priority</s-table-header>
              <s-table-header format="numeric">Products</s-table-header>
              <s-table-header>Status</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {data.lines.map((l) => (
                <s-table-row key={l.id}>
                  <s-table-cell>
                    <s-link href={`/app/product-lines/${l.id}`}>{l.name}</s-link>
                  </s-table-cell>
                  <s-table-cell>{l.game}</s-table-cell>
                  <s-table-cell>{l.kind}</s-table-cell>
                  <s-table-cell>{l.priority}</s-table-cell>
                  <s-table-cell>
                    <s-link href={`/app/inventory?line=${l.id}`}>{l.products}</s-link>
                  </s-table-cell>
                  <s-table-cell>
                    <s-badge tone={l.isActive ? "success" : "neutral"}>{l.isActive ? "Active" : "Inactive"}</s-badge>
                  </s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        </s-section>
      )}

      {data.lines.length > 0 && (
        <s-section>
          <Form method="post">
            <input type="hidden" name="intent" value="reassign" />
            <s-button type="submit">Re-apply product lines to all products</s-button>
          </Form>
        </s-section>
      )}
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);

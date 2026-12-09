import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { data as json, Form, redirect, useActionData, useLoaderData, useNavigation } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import { requireAdmin } from "../lib/admin.server";
import { enqueueJob } from "../lib/jobs.server";
import { logActivity } from "../lib/activity.server";
import { GAMES, hasAnyRule, LINE_KINDS, parseList } from "../lib/productLines";
import { previewLine } from "../lib/sync.server";

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { shop } = await requireAdmin(request);
  const [productTypes, line] = await Promise.all([
    prisma.product.groupBy({
      by: ["productType"],
      where: { shop },
      _count: { _all: true },
      orderBy: { _count: { productType: "desc" } },
      take: 30,
    }),
    params.id === "new" ? null : prisma.productLine.findFirst({ where: { id: params.id, shop } }),
  ]);
  if (params.id !== "new" && !line) throw new Response("Product line not found", { status: 404 });

  return {
    isNew: !line,
    line: line && {
      id: line.id,
      name: line.name,
      game: line.game,
      kind: line.kind,
      productTypes: line.productTypes.join(", "),
      includeTags: line.includeTags.join(", "),
      excludeTags: line.excludeTags.join(", "),
      skuPrefix: line.skuPrefix ?? "",
      titleContains: line.titleContains ?? "",
      priority: String(line.priority),
      isActive: line.isActive,
    },
    productTypes: productTypes
      .filter((t) => t.productType)
      .map((t) => ({ name: t.productType, count: t._count._all })),
  };
};

function readForm(form: FormData) {
  const priority = Number(form.get("priority"));
  return {
    name: String(form.get("name") ?? "").trim(),
    game: String(form.get("game") ?? "OTHER"),
    kind: String(form.get("kind") ?? "SINGLES"),
    productTypes: parseList(form.get("productTypes")),
    includeTags: parseList(form.get("includeTags")),
    excludeTags: parseList(form.get("excludeTags")),
    skuPrefix: String(form.get("skuPrefix") ?? "").trim() || null,
    titleContains: String(form.get("titleContains") ?? "").trim() || null,
    priority: Number.isFinite(priority) ? Math.round(priority) : 100,
    isActive: form.get("isActive") !== null,
  };
}

export const action = async ({ request, params }: ActionFunctionArgs) => {
  const { shop, actor } = await requireAdmin(request);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "save");
  const existing = params.id === "new" ? null : await prisma.productLine.findFirst({ where: { id: params.id, shop } });
  if (params.id !== "new" && !existing) throw new Response("Product line not found", { status: 404 });

  if (intent === "delete" && existing) {
    await prisma.productLine.delete({ where: { id: existing.id } });
    await logActivity(shop, actor, "product_line.deleted", `Deleted product line “${existing.name}”`);
    await enqueueJob(shop, "ASSIGN_PRODUCT_LINES", {}, { createdBy: actor, dedupe: true });
    return redirect("/app/product-lines");
  }

  const values = readForm(form);
  const errors: Record<string, string> = {};
  if (!values.name) errors.name = "Enter a name";
  if (!hasAnyRule(values)) errors.rules = "Add at least one matching rule, otherwise no product can match this line";
  if (Object.keys(errors).length) return json({ errors, preview: null }, { status: 400 });

  if (intent === "preview") {
    const preview = await previewLine(shop, values, existing?.id ?? null);
    return { errors: null, preview };
  }

  const saved = existing
    ? await prisma.productLine.update({ where: { id: existing.id }, data: values })
    : await prisma.productLine.create({ data: { shop, ...values } });
  await logActivity(
    shop,
    actor,
    existing ? "product_line.updated" : "product_line.created",
    `${existing ? "Updated" : "Created"} product line “${saved.name}”`,
    { id: saved.id, ...values },
  );
  await enqueueJob(shop, "ASSIGN_PRODUCT_LINES", {}, { createdBy: actor, dedupe: true });
  return redirect("/app/product-lines");
};

export default function ProductLineEditor() {
  const { line, isNew, productTypes } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const navigation = useNavigation();
  const busy = navigation.state === "submitting";
  const errors = (result && "errors" in result && result.errors) || {};
  const preview = result && "preview" in result ? result.preview : null;

  return (
    <s-page heading={isNew ? "Add product line" : line!.name}>
      <s-link slot="breadcrumb-actions" href="/app/product-lines">
        Product lines
      </s-link>

      <Form method="post" id="line-form">
        <s-section heading="Details">
          <s-stack direction="block" gap="base">
            <s-text-field label="Name" name="name" value={line?.name ?? ""} error={errors.name} required />
            <s-grid gridTemplateColumns="1fr 1fr" gap="base">
              <s-select label="Game" name="game" value={line?.game ?? "POKEMON"}>
                {GAMES.map((g) => (
                  <s-option key={g.value} value={g.value}>
                    {g.label}
                  </s-option>
                ))}
              </s-select>
              <s-select label="Type" name="kind" value={line?.kind ?? "SINGLES"}>
                {LINE_KINDS.map((k) => (
                  <s-option key={k.value} value={k.value}>
                    {k.label}
                  </s-option>
                ))}
              </s-select>
            </s-grid>
            <s-number-field
              label="Priority"
              name="priority"
              value={line?.priority ?? "100"}
              details="Lower numbers are checked first. A product joins the first line it matches."
            />
            <s-checkbox label="Active" name="isActive" {...((line?.isActive ?? true) ? { checked: true } : {})} />
          </s-stack>
        </s-section>

        <s-section heading="Matching rules">
          <s-stack direction="block" gap="base">
            <s-paragraph>
              A product must pass every rule you fill in. Leave a field empty to ignore it. Lists are comma-separated.
              Matching ignores capitals and accents.
            </s-paragraph>
            {errors.rules && <s-banner tone="critical">{errors.rules}</s-banner>}
            <s-text-field
              label="Shopify product types"
              name="productTypes"
              value={line?.productTypes ?? ""}
              details="The product's type must be one of these."
            />
            <s-text-field
              label="Shopify tags"
              name="includeTags"
              value={line?.includeTags ?? ""}
              details="The product must have at least one of these tags."
            />
            <s-text-field
              label="Exclude Shopify tags"
              name="excludeTags"
              value={line?.excludeTags ?? ""}
              details="Products with any of these tags are left out."
            />
            <s-text-field
              label="Title contains"
              name="titleContains"
              value={line?.titleContains ?? ""}
              details="For example “One Piece Card Game”."
            />
            <s-text-field
              label="Start of SKU"
              name="skuPrefix"
              value={line?.skuPrefix ?? ""}
              details="At least one variant's SKU must start with this."
            />
          </s-stack>
        </s-section>

        <s-section heading="Preview">
          <s-stack direction="block" gap="base">
            {preview ? (
              <>
                <s-paragraph>
                  <s-text type="strong">{preview.matches} products</s-text> match these rules
                  {preview.claimedByOtherLines > 0 &&
                    `, but ${preview.claimedByOtherLines} of them belong to a line with a lower priority number`}
                  .
                </s-paragraph>
                {preview.samples.length > 0 && (
                  <s-unordered-list>
                    {preview.samples.map((s) => (
                      <s-list-item key={s.id}>
                        {s.title} {s.productType && <s-text color="subdued">({s.productType})</s-text>}
                      </s-list-item>
                    ))}
                  </s-unordered-list>
                )}
              </>
            ) : (
              <s-paragraph>Check which products these rules would pick up before saving.</s-paragraph>
            )}
            <s-button
              {...(busy ? { loading: true } : {})}
              onClick={() => {
                const formEl = document.getElementById("line-form") as HTMLFormElement | null;
                const intent = formEl?.querySelector<HTMLInputElement>("input[name=intent]");
                if (formEl && intent) {
                  intent.value = "preview";
                  formEl.requestSubmit();
                  intent.value = "save";
                }
              }}
            >
              Preview matching products
            </s-button>
          </s-stack>
        </s-section>

        <input type="hidden" name="intent" value="save" />
        <s-stack direction="inline" gap="base">
          <s-button type="submit" variant="primary" {...(busy ? { loading: true } : {})}>
            Save
          </s-button>
        </s-stack>
      </Form>

      {!isNew && (
        <s-section heading="Delete">
          <Form method="post">
            <input type="hidden" name="intent" value="delete" />
            <s-paragraph>Products in this line become unassigned. Nothing changes in Shopify.</s-paragraph>
            <s-button type="submit" tone="critical">
              Delete product line
            </s-button>
          </Form>
        </s-section>
      )}

      <s-section slot="aside" heading="Product types in your store">
        {productTypes.length === 0 ? (
          <s-paragraph>Sync your products first (Settings &amp; sync).</s-paragraph>
        ) : (
          <s-unordered-list>
            {productTypes.map((t) => (
              <s-list-item key={t.name}>
                {t.name} ({t.count})
              </s-list-item>
            ))}
          </s-unordered-list>
        )}
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);

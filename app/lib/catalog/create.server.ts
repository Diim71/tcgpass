// "Create products" job: turns catalog cards into Shopify products using the
// shop's product template, without ever creating a duplicate:
//   1. existing listings are matched to the catalog first and skipped;
//   2. card + finish + condition is unique per shop in CatalogLink;
//   3. each product has a fixed handle, checked in Shopify before creating, so
//      a retried job finds the product it already made;
//   4. a SKU already used in the store is never reused.
import prisma from "../../db.server";
import {
  productFromGraphql,
  PRODUCT_FIELDS,
  VARIANT_FIELDS,
} from "../shopifyMapping";
import {
  gql,
  loadLineRules,
  upsertProducts,
  type AdminClient,
} from "../sync.server";
import { usdToStoreRate } from "../fx.server";
import { matchExistingListings, type MatchResult } from "./match.server";
import { findLookalike, indexUnlinked } from "./listingMatch";
import {
  linkKey,
  planProducts,
  type PlanCard,
  type PlannedProduct,
  type PlanRequest,
} from "./plan";
import { withDefaults } from "./templates";

export interface CreateRequest extends PlanRequest {
  game: string;
  cardIds: number[];
}

export interface CreateResult {
  requestedCards: number;
  created: number; // products created
  variantsAdded: number; // variants added to existing products (VARIANTS layout)
  skippedExisting: number; // already sold in the store (matched or created earlier)
  foundInShopify: number; // product with the same handle already in Shopify (e.g. job retried)
  skuConflicts: number; // SKU already used by another product: not created
  /** Skipped because an existing listing that couldn't be matched for sure looks like the same card. */
  possibleDuplicates: { planned: string; existing: string }[];
  missingPrice: number; // priced at the minimum because TCGplayer has no price
  published: boolean;
  errors: string[];
  matching: MatchResult;
}

export async function loadPlanCards(cardIds: number[]): Promise<PlanCard[]> {
  const cards = await prisma.catalogCard.findMany({
    where: { id: { in: cardIds } },
    include: { set: { select: { name: true, code: true } }, printings: true },
    orderBy: [{ setId: "asc" }, { number: "asc" }, { name: "asc" }],
  });
  return cards.map((c) => ({
    id: c.id,
    game: c.game,
    name: c.name,
    number: c.number,
    rarity: c.rarity,
    cardType: c.cardType,
    setName: c.set.name,
    setCode: c.set.code,
    releasedOn: c.releasedOn,
    isSealed: c.isSealed,
    imageUrl: c.imageUrl,
    printings: c.printings
      .sort((a, b) => FINISH_ORDER(a.finish) - FINISH_ORDER(b.finish))
      .map((p) => ({
        finish: p.finish,
        marketPrice: p.marketPrice === null ? null : Number(p.marketPrice),
        lowPrice: p.lowPrice === null ? null : Number(p.lowPrice),
        midPrice: p.midPrice === null ? null : Number(p.midPrice),
      })),
  }));
}

const FINISH_ORDER = (f: string) =>
  ["Normal", "Holofoil", "Reverse Holofoil", "Foil"].indexOf(f) + 1 || 9;

export async function loadLinks(
  shop: string,
  cardIds: number[],
): Promise<Map<string, string>> {
  const links = await prisma.catalogLink.findMany({
    where: { shop, cardId: { in: cardIds } },
  });
  return new Map(
    links.map((l) => [linkKey(l.cardId, l.finish, l.condition), l.productId]),
  );
}

/** Builds the plan for a request: what would be created, and what is skipped. */
export async function buildPlan(shop: string, req: CreateRequest) {
  const template = await prisma.productTemplate.findUnique({
    where: { shop_game_kind: { shop, game: req.game, kind: req.kind } },
  });
  const settings = withDefaults(req.game, req.kind, template?.settings);
  const [cards, links, usdToStore, linkedIds] = await Promise.all([
    loadPlanCards(req.cardIds),
    loadLinks(shop, req.cardIds),
    usdToStoreRate(),
    prisma.catalogLink.findMany({
      where: { shop },
      select: { productId: true },
      distinct: ["productId"],
    }),
  ]);
  const plan = planProducts(cards, settings, req, { usdToStore, links });

  // Safety net for listings the matcher couldn't link with certainty: if one
  // has the same card name, number and condition, don't risk a duplicate.
  const unlinked = await prisma.product.findMany({
    where: { shop, id: { notIn: linkedIds.map((l) => l.productId) } },
    select: { title: true, tags: true },
  });
  const lookalikes = indexUnlinked(unlinked);
  const byId = new Map(cards.map((c) => [c.id, c]));
  const possibleDuplicates: { planned: string; existing: string }[] = [];
  const products = plan.products.filter((p) => {
    const card = byId.get(p.cardId);
    if (!card || card.isSealed) return true;
    p.variants = p.variants.filter((v) => {
      const twin = findLookalike(card, v.condition, lookalikes);
      if (twin)
        possibleDuplicates.push({
          planned: `${p.title}${p.variants.length > 1 ? ` (${v.finish} ${v.condition})` : ""}`,
          existing: twin.title,
        });
      return !twin;
    });
    return p.variants.length > 0;
  });
  return {
    settings,
    products,
    skippedExisting: plan.skippedExisting,
    possibleDuplicates,
    usdToStore,
  };
}

const PRODUCT_SET = `#graphql
  mutation CreateCatalogProduct($input: ProductSetInput!) {
    productSet(input: $input, synchronous: true) {
      product {
        ${PRODUCT_FIELDS}
        variants(first: 100) { nodes { ${VARIANT_FIELDS} } }
      }
      userErrors { field message code }
    }
  }`;

const ADD_VARIANTS = `#graphql
  mutation AddCatalogVariants($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkCreate(productId: $productId, variants: $variants) {
      userErrors { field message code }
    }
  }`;

const BY_HANDLE = `#graphql
  query ProductByHandle($handle: String!) {
    productByIdentifier(identifier: { handle: $handle }) {
      ${PRODUCT_FIELDS}
      variants(first: 100) { nodes { ${VARIANT_FIELDS} } }
    }
  }`;

const REFRESH = `#graphql
  query RefreshProduct($id: ID!) {
    product(id: $id) {
      ${PRODUCT_FIELDS}
      variants(first: 100) { nodes { ${VARIANT_FIELDS} } }
    }
  }`;

/** Shopify returns `variants.nodes`; the mapper expects edges. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toRecord(node: any) {
  return productFromGraphql({
    ...node,
    variants: {
      edges: (node.variants?.nodes ?? []).map((n: unknown) => ({ node: n })),
    },
  });
}

async function publicationIds(admin: AdminClient): Promise<string[] | null> {
  const data = await gql(
    admin,
    `{ currentAppInstallation { accessScopes { handle } } }`,
  );
  const scopes: string[] = data.currentAppInstallation.accessScopes.map(
    (s: { handle: string }) => s.handle,
  );
  if (!scopes.includes("write_publications")) return null;
  const pubs = await gql(
    admin,
    `{ publications(first: 25) { nodes { id name } } }`,
  );
  return pubs.publications.nodes
    .filter((p: { name: string }) => /online store|point of sale/i.test(p.name))
    .map((p: { id: string }) => p.id);
}

export async function createProducts(
  admin: AdminClient,
  shop: string,
  req: CreateRequest,
  onProgress?: (done: number, total: number, message: string) => Promise<void>,
): Promise<CreateResult> {
  // 1. Match existing listings first, so cards the store already sells are skipped.
  const matching = await matchExistingListings(shop, req.game);
  const { settings, products, skippedExisting, possibleDuplicates } =
    await buildPlan(shop, req);

  const result: CreateResult = {
    requestedCards: req.cardIds.length,
    created: 0,
    variantsAdded: 0,
    skippedExisting,
    foundInShopify: 0,
    skuConflicts: 0,
    possibleDuplicates,
    missingPrice: 0,
    published: false,
    errors: [],
    matching,
  };

  const pubs = settings.publish
    ? await publicationIds(admin).catch(() => null)
    : null;
  result.published = !!pubs?.length;
  const lines = await loadLineRules(shop);

  for (let i = 0; i < products.length; i++) {
    const plan = products[i];
    await onProgress?.(i, products.length, `${plan.title}`);
    try {
      await createOne(admin, shop, plan, pubs, lines, result);
    } catch (err) {
      result.errors.push(
        `${plan.title}: ${err instanceof Error ? err.message : String(err)}`.slice(
          0,
          300,
        ),
      );
    }
  }
  await onProgress?.(products.length, products.length, "Done");
  return result;
}

async function createOne(
  admin: AdminClient,
  shop: string,
  plan: PlannedProduct,
  pubs: string[] | null,
  lines: Awaited<ReturnType<typeof loadLineRules>>,
  result: CreateResult,
) {
  // Never reuse a SKU another product already has.
  const skus = plan.variants.map((v) => v.sku).filter(Boolean);
  const clash = skus.length
    ? await prisma.variant.findFirst({
        where: { shop, sku: { in: skus } },
        select: { productId: true },
      })
    : null;

  // VARIANTS layout: the product exists, only variants are missing.
  if (plan.existingProductId) {
    if (clash) {
      result.skuConflicts++;
      return;
    }
    const data = await gql(admin, ADD_VARIANTS, {
      productId: plan.existingProductId,
      variants: plan.variants.map((v) => ({
        optionValues: v.optionValues,
        price: v.price.toFixed(2),
        inventoryItem: { sku: v.sku, tracked: true },
      })),
    });
    const errs = data.productVariantsBulkCreate.userErrors;
    if (errs.length)
      throw new Error(
        errs.map((e: { message: string }) => e.message).join("; "),
      );
    const refreshed = await gql(admin, REFRESH, { id: plan.existingProductId });
    await saveAndLink(shop, plan, refreshed.product, lines, "CREATED");
    result.variantsAdded += plan.variants.length;
    result.missingPrice += plan.variants.filter((v) => v.missingPrice).length;
    return;
  }

  // A product with this handle already exists: an earlier (interrupted) run made it.
  const found = await gql(admin, BY_HANDLE, { handle: plan.handle });
  if (found.productByIdentifier) {
    await saveAndLink(shop, plan, found.productByIdentifier, lines, "CREATED");
    result.foundInShopify++;
    return;
  }
  if (clash) {
    result.skuConflicts++;
    return;
  }

  const singleDefault =
    plan.variants.length === 1 &&
    plan.variants[0].optionValues[0]?.optionName === "Title";
  const optionNames = singleDefault ? ["Title"] : ["Finish", "Condition"];
  const input = {
    handle: plan.handle,
    title: plan.title,
    vendor: plan.vendor,
    productType: plan.productType,
    tags: plan.tags,
    descriptionHtml: plan.descriptionHtml,
    status: plan.status,
    productOptions: optionNames.map((name) => ({
      name,
      values: [
        ...new Set(
          plan.variants.map(
            (v) => v.optionValues.find((o) => o.optionName === name)!.name,
          ),
        ),
      ].map((n) => ({ name: n })),
    })),
    variants: plan.variants.map((v, idx) => ({
      optionValues: v.optionValues,
      price: v.price.toFixed(2),
      sku: v.sku || undefined,
      position: idx + 1,
      inventoryItem: { tracked: true },
    })),
    files: plan.imageUrl
      ? [
          {
            originalSource: plan.imageUrl,
            contentType: "IMAGE",
            alt: plan.imageAlt,
          },
        ]
      : undefined,
  };
  const data = await gql(admin, PRODUCT_SET, { input });
  const errs = data.productSet.userErrors;
  if (errs.length)
    throw new Error(errs.map((e: { message: string }) => e.message).join("; "));
  const product = data.productSet.product;
  await saveAndLink(shop, plan, product, lines, "CREATED");
  result.created++;
  result.missingPrice += plan.variants.filter((v) => v.missingPrice).length;

  if (pubs?.length) {
    await gql(
      admin,
      `mutation Publish($id: ID!, $input: [PublicationInput!]!) { publishablePublish(id: $id, input: $input) { userErrors { message } } }`,
      {
        id: product.id,
        input: pubs.map((publicationId) => ({ publicationId })),
      },
    );
  }
}

/** Mirrors the product locally and records which variant sells which card/finish/condition. */
async function saveAndLink(
  shop: string,
  plan: PlannedProduct,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  node: any,
  lines: Awaited<ReturnType<typeof loadLineRules>>,
  source: string,
) {
  const record = toRecord(node);
  await upsertProducts(shop, [record], lines);
  for (const v of plan.variants) {
    const variant =
      record.variants.find((rv) => v.sku && rv.sku === v.sku) ??
      record.variants.find((rv) =>
        v.optionValues.every((o) =>
          rv.options.some(
            (ro) => ro.name === o.optionName && ro.value === o.name,
          ),
        ),
      );
    await prisma.catalogLink.upsert({
      where: {
        shop_cardId_finish_condition: {
          shop,
          cardId: plan.cardId,
          finish: v.finish,
          condition: v.condition,
        },
      },
      create: {
        shop,
        cardId: plan.cardId,
        finish: v.finish,
        condition: v.condition,
        productId: record.id,
        variantId: variant?.id ?? null,
        source,
      },
      update: {},
    });
  }
}

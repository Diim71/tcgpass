import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import {
  data as json,
  Form,
  useActionData,
  useLoaderData,
  useNavigation,
} from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import { requireAdmin } from "../lib/admin.server";
import { logActivity } from "../lib/activity.server";
import { usdToStoreRate } from "../lib/fx.server";
import { loadPlanCards } from "../lib/catalog/create.server";
import { planProducts } from "../lib/catalog/plan";
import {
  CONDITION_NAMES,
  CONDITIONS,
  defaultTemplate,
  GAME_LABELS,
  PLACEHOLDERS,
  withDefaults,
  type Condition,
  type TemplateSettings,
} from "../lib/catalog/templates";
import { formatMoney } from "../lib/format";

const GAMES = Object.keys(GAME_LABELS);

function readScope(url: URL) {
  const game = GAMES.includes(url.searchParams.get("game") ?? "")
    ? url.searchParams.get("game")!
    : "POKEMON";
  const kind = url.searchParams.get("kind") === "SEALED" ? "SEALED" : "SINGLES";
  return { game, kind } as const;
}

async function sampleCardId(
  game: string,
  kind: string,
): Promise<number | null> {
  const card = await prisma.catalogCard.findFirst({
    where: {
      game,
      isSealed: kind === "SEALED",
      printings: { some: { marketPrice: { gt: 1 } } },
      ...(kind === "SINGLES" ? { rarity: { not: null } } : {}),
    },
    orderBy: [{ set: { publishedOn: "desc" } }, { id: "asc" }],
    select: { id: true },
  });
  return card?.id ?? null;
}

async function previewFor(
  game: string,
  kind: "SINGLES" | "SEALED",
  settings: TemplateSettings,
) {
  const id = await sampleCardId(game, kind);
  if (!id) return null;
  const cards = await loadPlanCards([id]);
  const plan = planProducts(
    cards,
    settings,
    { kind },
    { usdToStore: await usdToStoreRate(), links: new Map() },
  );
  return {
    card: `${cards[0].name}${cards[0].number ? ` (${cards[0].number})` : ""}, ${cards[0].setName}`,
    products: plan.products.slice(0, 6).map((p) => ({
      handle: p.handle,
      title: p.title,
      tags: p.tags,
      vendor: p.vendor,
      productType: p.productType,
      variants: p.variants.map((v) => ({
        sku: v.sku,
        price: v.price,
        label: v.optionValues.map((o) => o.name).join(" / "),
      })),
    })),
  };
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop } = await requireAdmin(request);
  const { game, kind } = readScope(new URL(request.url));
  const row = await prisma.productTemplate.findUnique({
    where: { shop_game_kind: { shop, game, kind } },
  });
  const settings = withDefaults(game, kind, row?.settings);
  return {
    game,
    kind,
    settings,
    saved: !!row,
    preview: await previewFor(game, kind, settings),
  };
};

function readSettings(
  form: FormData,
  base: TemplateSettings,
): { settings: TemplateSettings; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const text = (k: string) => String(form.get(k) ?? "").trim();
  const num = (k: string, fallback: number) => {
    const n = Number(String(form.get(k) ?? "").replace(",", "."));
    return Number.isFinite(n) ? n : fallback;
  };
  const conditionPercent = { ...base.conditionPercent };
  for (const c of CONDITIONS)
    conditionPercent[c] = Math.min(
      200,
      Math.max(0, num(`pct_${c}`, base.conditionPercent[c])),
    );
  const endings = text("priceEndings")
    .split(/[,\s]+/)
    .map((x) => Number(x.replace(",", ".")))
    .filter((x) => x >= 0 && x < 1);
  const settings: TemplateSettings = {
    layout: text("layout") === "VARIANTS" ? "VARIANTS" : "PER_CONDITION",
    title: text("title"),
    vendor: text("vendor"),
    productType: text("productType"),
    tags: text("tags"),
    sku: text("sku"),
    description: String(form.get("description") ?? ""),
    status: text("status") === "DRAFT" ? "DRAFT" : "ACTIVE",
    conditions: form
      .getAll("conditions")
      .map(String)
      .filter((c): c is Condition =>
        (CONDITIONS as readonly string[]).includes(c),
      ),
    conditionPercent,
    priceSource: (["market", "low", "mid"].includes(text("priceSource"))
      ? text("priceSource")
      : "market") as TemplateSettings["priceSource"],
    priceEndings: endings,
    minPrice: Math.max(0.01, num("minPrice", base.minPrice)),
    publish: form.get("publish") !== null,
  };
  if (!settings.title) errors.title = "Enter a title template";
  if (base.conditions.length && settings.conditions.length === 0)
    errors.conditions = "Pick at least one condition";
  if (settings.sku && !/\{productId\}|\{number\}/.test(settings.sku))
    errors.sku =
      "Include {productId} or {number} so every card gets its own SKU";
  return { settings, errors };
}

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, actor } = await requireAdmin(request);
  const { game, kind } = readScope(new URL(request.url));
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "save");

  if (intent === "reset") {
    await prisma.productTemplate.deleteMany({ where: { shop, game, kind } });
    await logActivity(
      shop,
      actor,
      "catalog.template_reset",
      `Reset ${GAME_LABELS[game]} ${kind.toLowerCase()} product settings`,
    );
    return {
      notice: "Settings reset to the defaults.",
      errors: null,
      preview: null,
    };
  }

  const base = defaultTemplate(game, kind);
  if (kind === "SEALED") base.conditions = [];
  const { settings, errors } = readSettings(form, base);
  if (kind === "SEALED") settings.conditions = [];
  if (Object.keys(errors).length)
    return json({ errors, notice: null, preview: null }, { status: 400 });

  if (intent === "preview")
    return {
      errors: null,
      notice: null,
      preview: await previewFor(game, kind, settings),
    };

  await prisma.productTemplate.upsert({
    where: { shop_game_kind: { shop, game, kind } },
    create: { shop, game, kind, settings: settings as object },
    update: { settings: settings as object },
  });
  await logActivity(
    shop,
    actor,
    "catalog.template_saved",
    `Saved ${GAME_LABELS[game]} ${kind.toLowerCase()} product settings`,
    {
      ...settings,
    },
  );
  return {
    notice: "Saved. New products will use these settings.",
    errors: null,
    preview: null,
  };
};

const off = (b: boolean) => (b ? { disabled: true } : {});

export default function CatalogSettings() {
  const data = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const navigation = useNavigation();
  const busy = navigation.state === "submitting";
  const s = data.settings;
  const errors = (result?.errors ?? {}) as Record<string, string>;
  const preview = result?.preview ?? data.preview;
  const singles = data.kind === "SINGLES";

  const submitWith = (intent: string) => {
    const formEl = document.getElementById(
      "template-form",
    ) as HTMLFormElement | null;
    const input = formEl?.querySelector<HTMLInputElement>("input[name=intent]");
    if (!formEl || !input) return;
    input.value = intent;
    formEl.requestSubmit();
    input.value = "save";
  };

  return (
    <s-page heading="Product creation settings">
      <s-link slot="breadcrumb-actions" href="/app/catalog">
        Catalog
      </s-link>

      <s-section>
        <s-stack direction="inline" gap="small-200">
          {GAMES.flatMap((g) =>
            (["SINGLES", "SEALED"] as const).map((k) => (
              <s-button
                key={`${g}${k}`}
                href={`/app/catalog/settings?game=${g}&kind=${k}`}
                {...(g === data.game && k === data.kind
                  ? { variant: "primary" }
                  : {})}
              >
                {GAME_LABELS[g]} {k === "SINGLES" ? "singles" : "sealed"}
              </s-button>
            )),
          )}
        </s-stack>
      </s-section>

      {result?.notice && <s-banner tone="success">{result.notice}</s-banner>}

      <Form
        method="post"
        id="template-form"
        key={`${data.game}${data.kind}${data.saved}`}
      >
        <input type="hidden" name="intent" value="save" />

        <s-section heading="Listing layout">
          <s-stack direction="block" gap="base">
            {singles ? (
              <s-select label="Layout" name="layout" value={s.layout}>
                <s-option value="PER_CONDITION">
                  One product per card, finish and condition (how your store
                  lists cards today)
                </s-option>
                <s-option value="VARIANTS">
                  One product per card, with a variant for each finish and
                  condition
                </s-option>
              </s-select>
            ) : (
              <input type="hidden" name="layout" value="PER_CONDITION" />
            )}
            <s-select
              label="Status of new products"
              name="status"
              value={s.status}
            >
              <s-option value="ACTIVE">Active</s-option>
              <s-option value="DRAFT">Draft (review before selling)</s-option>
            </s-select>
            <s-checkbox
              label="Publish new products to the Online Store and Point of Sale"
              name="publish"
              details="Needs the “write_publications” permission. Without it, products are created but you publish them from Shopify."
              {...(s.publish ? { checked: true } : {})}
            />
          </s-stack>
        </s-section>

        <s-section heading="Product details">
          <s-stack direction="block" gap="base">
            <s-text-field
              label="Title"
              name="title"
              value={s.title}
              error={errors.title}
            />
            <s-grid gridTemplateColumns="1fr 1fr" gap="base">
              <s-text-field label="Vendor" name="vendor" value={s.vendor} />
              <s-text-field
                label="Product type"
                name="productType"
                value={s.productType}
              />
            </s-grid>
            <s-text-field
              label="Tags"
              name="tags"
              value={s.tags}
              details="Comma-separated. Empty tags are left out."
            />
            <s-text-field
              label="SKU"
              name="sku"
              value={s.sku}
              error={errors.sku}
            />
            <s-text-area
              label="Description (HTML)"
              name="description"
              value={s.description}
              rows={3}
            />
            <s-paragraph>
              Placeholders: {PLACEHOLDERS.map((p) => `{${p.key}}`).join(" ")}{" "}
              {"{finishCode}"}. Parts left empty (for example the finish of a
              normal card) are removed with their dash.
            </s-paragraph>
          </s-stack>
        </s-section>

        <s-section heading="Pricing of new products">
          <s-stack direction="block" gap="base">
            <s-paragraph>
              New products get the TCGplayer price converted to CAD. Automatic
              daily repricing comes with the pricing module.
            </s-paragraph>
            <s-grid gridTemplateColumns="1fr 1fr 1fr" gap="base">
              <s-select
                label="Price source"
                name="priceSource"
                value={s.priceSource}
              >
                <s-option value="market">Market price</s-option>
                <s-option value="low">Low price</s-option>
                <s-option value="mid">Mid price</s-option>
              </s-select>
              <s-text-field
                label="Round up to prices ending in"
                name="priceEndings"
                value={s.priceEndings.join(", ")}
                details="e.g. 0.49, 0.99"
              />
              <s-number-field
                label="Minimum price"
                name="minPrice"
                value={String(s.minPrice)}
                step={0.01}
              />
            </s-grid>
            {singles && (
              <>
                <s-text type="strong">Conditions</s-text>
                {errors.conditions && (
                  <s-banner tone="critical">{errors.conditions}</s-banner>
                )}
                <s-grid gridTemplateColumns="repeat(5, 1fr)" gap="base">
                  {CONDITIONS.map((c) => (
                    <s-stack key={c} direction="block" gap="small-200">
                      <s-checkbox
                        label={`${c} by default`}
                        name="conditions"
                        value={c}
                        details={CONDITION_NAMES[c]}
                        {...(s.conditions.includes(c) ? { checked: true } : {})}
                      />
                      <s-number-field
                        label={`${c} price, % of NM`}
                        name={`pct_${c}`}
                        value={String(s.conditionPercent[c])}
                        min={0}
                        max={200}
                      />
                    </s-stack>
                  ))}
                </s-grid>
              </>
            )}
          </s-stack>
        </s-section>

        <s-section heading="Preview">
          {preview ? (
            <s-stack direction="block" gap="base">
              <s-text color="subdued">Example card: {preview.card}</s-text>
              <s-table>
                <s-table-header-row>
                  <s-table-header listSlot="primary">Title</s-table-header>
                  <s-table-header>Variants</s-table-header>
                  <s-table-header>Tags</s-table-header>
                </s-table-header-row>
                <s-table-body>
                  {preview.products.map((p) => (
                    <s-table-row key={p.handle}>
                      <s-table-cell>
                        <s-stack direction="block">
                          <s-text>{p.title}</s-text>
                          <s-text color="subdued">
                            {p.vendor} · {p.productType} · /{p.handle}
                          </s-text>
                        </s-stack>
                      </s-table-cell>
                      <s-table-cell>
                        {p.variants.map((v) => (
                          <div key={v.sku + v.label}>
                            {v.label !== "Default Title" ? `${v.label}: ` : ""}
                            {formatMoney(v.price)}{" "}
                            <s-text color="subdued">{v.sku}</s-text>
                          </div>
                        ))}
                      </s-table-cell>
                      <s-table-cell>{p.tags.join(", ")}</s-table-cell>
                    </s-table-row>
                  ))}
                </s-table-body>
              </s-table>
            </s-stack>
          ) : (
            <s-paragraph>
              Import the {GAME_LABELS[data.game]} catalog to see a preview.
            </s-paragraph>
          )}
        </s-section>

        <s-stack direction="inline" gap="base">
          <s-button type="submit" variant="primary" {...off(busy)}>
            Save
          </s-button>
          <s-button {...off(busy)} onClick={() => submitWith("preview")}>
            Preview changes
          </s-button>
          <s-button
            tone="critical"
            variant="tertiary"
            {...off(busy)}
            onClick={() => submitWith("reset")}
          >
            Reset to defaults
          </s-button>
        </s-stack>
      </Form>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) =>
  boundary.headers(headersArgs);

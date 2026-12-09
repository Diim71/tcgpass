// Works out which Shopify products and variants to create for a set of catalog
// cards, leaving out every card/finish/condition the store already sells.
// Pure function: the job does the Shopify calls.
import {
  finishCode,
  finishLabel,
  initialPrice,
  render,
  renderTags,
  templateValues,
  type Condition,
  type TemplateCard,
  type TemplateSettings,
} from "./templates";

export interface PlanCard extends TemplateCard {
  isSealed: boolean;
  imageUrl: string | null;
  printings: {
    finish: string;
    marketPrice: number | null;
    lowPrice: number | null;
    midPrice: number | null;
  }[];
}

export interface PlannedVariant {
  finish: string;
  condition: string; // "" for sealed
  sku: string;
  price: number;
  missingPrice: boolean;
  optionValues: { optionName: string; name: string }[];
}

export interface PlannedProduct {
  cardId: number;
  handle: string;
  title: string;
  vendor: string;
  productType: string;
  tags: string[];
  descriptionHtml: string;
  status: "ACTIVE" | "DRAFT";
  imageUrl: string | null;
  imageAlt: string;
  /** Set when the product exists (VARIANTS layout) and only variants are missing. */
  existingProductId: string | null;
  variants: PlannedVariant[];
}

export interface PlanRequest {
  kind: "SINGLES" | "SEALED";
  finishes?: string[] | null; // null = every finish TCGplayer lists for the card
  conditions?: Condition[] | null; // null = the template's conditions
}

export interface PlanResult {
  products: PlannedProduct[];
  skippedExisting: number; // card/finish/condition combos the store already sells
}

export const linkKey = (cardId: number, finish: string, condition: string) =>
  `${cardId}|${finish}|${condition}`;

const GAME_PREFIX: Record<string, string> = { POKEMON: "pkm", ONE_PIECE: "op" };

export function handleFor(
  card: { id: number; game: string },
  finish: string | null,
  condition: string | null,
): string {
  const parts = [GAME_PREFIX[card.game] ?? "tcg", String(card.id)];
  if (finish !== null) parts.push(finishCode(finish));
  if (condition) parts.push(condition);
  return parts.join("-").toLowerCase();
}

function priceOf(
  p: PlanCard["printings"][number] | undefined,
  source: TemplateSettings["priceSource"],
): number | null {
  if (!p) return null;
  const v =
    source === "low"
      ? p.lowPrice
      : source === "mid"
        ? p.midPrice
        : p.marketPrice;
  return v ?? p.marketPrice ?? null;
}

export function planProducts(
  cards: PlanCard[],
  settings: TemplateSettings,
  req: PlanRequest,
  ctx: {
    usdToStore: number;
    /** Existing links: key -> productId. */
    links: Map<string, string>;
  },
): PlanResult {
  const products: PlannedProduct[] = [];
  let skippedExisting = 0;
  const conditions: string[] =
    req.kind === "SEALED"
      ? [""]
      : req.conditions?.length
        ? req.conditions
        : settings.conditions;

  for (const card of cards) {
    const printings = card.printings.length
      ? card.printings
      : [
          {
            finish: "Normal",
            marketPrice: null,
            lowPrice: null,
            midPrice: null,
          },
        ];
    const finishes = printings.filter(
      (p) => !req.finishes?.length || req.finishes.includes(p.finish),
    );

    const combos: {
      printing: (typeof printings)[number];
      condition: string;
    }[] = [];
    for (const printing of finishes) {
      for (const condition of conditions) {
        if (ctx.links.has(linkKey(card.id, printing.finish, condition)))
          skippedExisting++;
        else combos.push({ printing, condition });
      }
    }
    if (combos.length === 0) continue;

    const variantFor = (
      printing: (typeof printings)[number],
      condition: string,
      optionValues: PlannedVariant["optionValues"],
    ): PlannedVariant => {
      const values = templateValues(card, printing.finish, condition);
      const { price, missing } = initialPrice({
        usd: priceOf(printing, settings.priceSource),
        usdToStore: ctx.usdToStore,
        condition: condition || "NM",
        settings,
      });
      return {
        finish: printing.finish,
        condition,
        sku: render(settings.sku, values),
        price,
        missingPrice: missing,
        optionValues,
      };
    };

    const productFields = (finish: string, condition: string) => {
      const values = templateValues(card, finish, condition);
      return {
        title: render(settings.title, values),
        vendor: render(settings.vendor, values),
        productType: render(settings.productType, values),
        tags: renderTags(settings.tags, values),
        descriptionHtml: render(settings.description, values),
      };
    };

    if (settings.layout === "PER_CONDITION" || req.kind === "SEALED") {
      for (const { printing, condition } of combos) {
        products.push({
          cardId: card.id,
          handle: handleFor(
            card,
            req.kind === "SEALED" ? null : printing.finish,
            condition || null,
          ),
          ...productFields(printing.finish, condition),
          status: settings.status,
          imageUrl: card.imageUrl,
          imageAlt: card.name,
          existingProductId: null,
          variants: [
            variantFor(printing, condition, [
              { optionName: "Title", name: "Default Title" },
            ]),
          ],
        });
      }
    } else {
      // One product per card; variants are Finish × Condition.
      const existingProductId =
        [...ctx.links.entries()].find(([k]) =>
          k.startsWith(`${card.id}|`),
        )?.[1] ?? null;
      const fields = productFields("", "");
      products.push({
        cardId: card.id,
        handle: handleFor(card, null, null),
        ...fields,
        // Per-condition words in the template make no sense on a shared product.
        title: render(
          settings.title.replace(/\{(condition|conditionName|finish)\}/g, ""),
          templateValues(card, "Normal", ""),
        ),
        status: settings.status,
        imageUrl: card.imageUrl,
        imageAlt: card.name,
        existingProductId,
        variants: combos.map(({ printing, condition }) =>
          variantFor(printing, condition, [
            {
              optionName: "Finish",
              name: finishLabel(printing.finish) || "Normal",
            },
            { optionName: "Condition", name: condition },
          ]),
        ),
      });
    }
  }
  return { products, skippedExisting };
}

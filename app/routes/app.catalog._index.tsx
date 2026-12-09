import type { Prisma } from "@prisma/client";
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
  useSearchParams,
} from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import { requireAdmin } from "../lib/admin.server";
import { enqueueJob } from "../lib/jobs.server";
import { logActivity } from "../lib/activity.server";
import { usdToStoreRate } from "../lib/fx.server";
import { buildPlan } from "../lib/catalog/create.server";
import {
  CONDITIONS,
  finishLabel,
  GAME_LABELS,
  type Condition,
} from "../lib/catalog/templates";
import { normalizeSearch } from "../lib/catalog/tcgcsv.server";
import { formatDateTime, formatMoney } from "../lib/format";

const PAGE_SIZE = 50;
const MAX_CARDS_PER_JOB = 3000;
const GAMES = Object.keys(GAME_LABELS);

interface Filters {
  game: string;
  set: string;
  q: string;
  rarity: string;
  kind: "SINGLES" | "SEALED";
  show: string; // "" | missing | instore
}

function readFilters(params: URLSearchParams): Filters {
  const game = GAMES.includes(params.get("game") ?? "")
    ? params.get("game")!
    : "POKEMON";
  return {
    game,
    set: params.get("set") ?? "",
    q: (params.get("q") ?? "").trim(),
    rarity: params.get("rarity") ?? "",
    kind: params.get("kind") === "SEALED" ? "SEALED" : "SINGLES",
    show: params.get("show") ?? "",
  };
}

function cardWhere(shop: string, f: Filters): Prisma.CatalogCardWhereInput {
  const where: Prisma.CatalogCardWhereInput = {
    game: f.game,
    isSealed: f.kind === "SEALED",
  };
  if (f.set) where.setId = Number(f.set);
  if (f.rarity) where.rarity = f.rarity;
  if (f.q) {
    const words = normalizeSearch(f.q).split(" ").filter(Boolean);
    where.AND = words.map((w) => ({ searchText: { contains: w } }));
  }
  return where;
}

async function cardIdsFor(
  shop: string,
  f: Filters,
  limit: number,
): Promise<number[]> {
  const where = cardWhere(shop, f);
  let ids = (
    await prisma.catalogCard.findMany({
      where,
      select: { id: true },
      orderBy: [{ setId: "desc" }, { id: "asc" }],
      take: limit * 2,
    })
  ).map((c) => c.id);
  if (f.show) {
    const linked = new Set(
      (
        await prisma.catalogLink.findMany({
          where: { shop, cardId: { in: ids } },
          select: { cardId: true },
          distinct: ["cardId"],
        })
      ).map((l) => l.cardId),
    );
    ids = ids.filter((id) =>
      f.show === "instore" ? linked.has(id) : !linked.has(id),
    );
  }
  return ids.slice(0, limit);
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop } = await requireAdmin(request);
  const url = new URL(request.url);
  const f = readFilters(url.searchParams);
  const page = Math.max(1, Number(url.searchParams.get("page") ?? 1) || 1);

  const [games, sets, rarities, rate] = await Promise.all([
    prisma.catalogGame.findMany(),
    prisma.catalogSet.findMany({
      where: { game: f.game, cardCount: { gt: 0 } },
      orderBy: [{ publishedOn: "desc" }, { name: "asc" }],
      select: { id: true, name: true, code: true },
    }),
    prisma.catalogCard.groupBy({
      by: ["rarity"],
      where: {
        game: f.game,
        isSealed: false,
        ...(f.set ? { setId: Number(f.set) } : {}),
      },
      _count: { _all: true },
      orderBy: { rarity: "asc" },
    }),
    usdToStoreRate(),
  ]);

  // "In store / not in store" needs the link table, so it is filtered in memory (bounded).
  let cards;
  let total;
  if (f.show) {
    const ids = await cardIdsFor(shop, f, 5000);
    total = ids.length;
    const pageIds = ids.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
    cards = await prisma.catalogCard.findMany({
      where: { id: { in: pageIds } },
      include: { set: { select: { name: true } }, printings: true },
      orderBy: [{ setId: "desc" }, { id: "asc" }],
    });
  } else {
    const where = cardWhere(shop, f);
    [cards, total] = await Promise.all([
      prisma.catalogCard.findMany({
        where,
        include: { set: { select: { name: true } }, printings: true },
        orderBy: [{ setId: "desc" }, { id: "asc" }],
        skip: (page - 1) * PAGE_SIZE,
        take: PAGE_SIZE,
      }),
      prisma.catalogCard.count({ where }),
    ]);
  }
  // Within a set, order by collector number like a binder.
  cards.sort(
    (a, b) =>
      b.setId - a.setId ||
      (a.number ?? "").localeCompare(b.number ?? "", undefined, {
        numeric: true,
      }),
  );

  const links = await prisma.catalogLink.findMany({
    where: { shop, cardId: { in: cards.map((c) => c.id) } },
  });
  const linksByCard = new Map<number, typeof links>();
  for (const l of links)
    linksByCard.set(l.cardId, [...(linksByCard.get(l.cardId) ?? []), l]);

  const recentJobs = await prisma.job.findMany({
    where: {
      shop,
      type: { in: ["IMPORT_CATALOG", "CREATE_PRODUCTS", "MATCH_LISTINGS"] },
      status: { in: ["QUEUED", "PROCESSING"] },
    },
    select: { id: true, label: true, status: true, message: true },
  });

  const numericShopId = shop.replace(".myshopify.com", "");
  return {
    filters: f,
    page,
    total,
    hasNext: page * PAGE_SIZE < total,
    rate,
    games: GAMES.map((g) => {
      const row = games.find((x) => x.game === g);
      return {
        game: g,
        label: GAME_LABELS[g],
        importedAt: row?.importedAt ?? null,
        cardCount: row?.cardCount ?? 0,
      };
    }),
    sets,
    rarities: rarities
      .filter((r) => r.rarity)
      .map((r) => ({ name: r.rarity!, count: r._count._all })),
    runningJobs: recentJobs,
    adminBase: `https://admin.shopify.com/store/${numericShopId}/products/`,
    cards: cards.map((c) => ({
      id: c.id,
      name: c.name,
      number: c.number,
      rarity: c.rarity,
      setName: c.set.name,
      imageUrl: c.imageUrl?.replace("_in_1000x1000", "_200w") ?? null,
      url: c.url,
      printings: c.printings.map((p) => ({
        finish: p.finish,
        label: finishLabel(p.finish) || "Normal",
        market: p.marketPrice === null ? null : Number(p.marketPrice) * rate,
      })),
      links: (linksByCard.get(c.id) ?? []).map((l) => ({
        finish: finishLabel(l.finish) || "Normal",
        condition: l.condition,
        source: l.source,
        warning: l.warning,
        productNumericId: l.productId.split("/").pop(),
      })),
    })),
  };
};

function readCreateRequest(form: FormData) {
  const conditions = form
    .getAll("conditions")
    .map(String)
    .filter((c) =>
      (CONDITIONS as readonly string[]).includes(c),
    ) as Condition[];
  const finish = String(form.get("finish") ?? "");
  return {
    conditions: conditions.length ? conditions : null,
    finishes: finish ? [finish] : null,
  };
}

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, actor } = await requireAdmin(request);
  const form = await request.formData();
  const intent = String(form.get("intent"));
  const f = readFilters(new URLSearchParams(String(form.get("filters") ?? "")));

  if (intent === "import") {
    const game = String(form.get("game"));
    if (!GAMES.includes(game))
      return json({ error: "Unknown game" }, { status: 400 });
    await enqueueJob(
      shop,
      "IMPORT_CATALOG",
      { game },
      {
        createdBy: actor,
        dedupe: true,
        label: `Import ${GAME_LABELS[game]} catalog`,
      },
    );
    await logActivity(
      shop,
      actor,
      "catalog.import_requested",
      `Started a ${GAME_LABELS[game]} catalog import`,
    );
    return {
      notice: `The ${GAME_LABELS[game]} catalog import has started. It takes a few minutes; follow it in Tasks.`,
    };
  }

  if (intent === "match") {
    await enqueueJob(
      shop,
      "MATCH_LISTINGS",
      { game: f.game },
      { createdBy: actor, dedupe: true },
    );
    return {
      notice:
        "Matching your existing listings to the catalog. Follow it in Tasks.",
    };
  }

  // Which cards: the ticked ones, or every card matching the filters.
  let cardIds: number[];
  if (form.get("cardIdsJson"))
    cardIds = JSON.parse(String(form.get("cardIdsJson")));
  else if (form.get("scope") === "all")
    cardIds = await cardIdsFor(shop, f, MAX_CARDS_PER_JOB + 1);
  else cardIds = form.getAll("cardId").map(Number).filter(Boolean);
  if (cardIds.length === 0)
    return json(
      { error: "Tick at least one card, or use “All matching cards”." },
      { status: 400 },
    );
  if (cardIds.length > MAX_CARDS_PER_JOB)
    return json(
      {
        error: `That is more than ${MAX_CARDS_PER_JOB} cards. Pick a set or a rarity first.`,
      },
      { status: 400 },
    );

  const createReq = {
    game: f.game,
    kind: f.kind,
    cardIds,
    ...readCreateRequest(form),
  };

  if (intent === "preview") {
    const plan = await buildPlan(shop, createReq);
    return {
      preview: {
        cards: cardIds.length,
        products: plan.products.length,
        variants: plan.products.reduce((n, p) => n + p.variants.length, 0),
        skippedExisting: plan.skippedExisting,
        possibleDuplicates: plan.possibleDuplicates.slice(0, 10),
        possibleDuplicateCount: plan.possibleDuplicates.length,
        missingPrice: plan.products.reduce(
          (n, p) => n + p.variants.filter((v) => v.missingPrice).length,
          0,
        ),
        samples: plan.products.slice(0, 6).map((p) => ({
          title: p.title,
          price: p.variants[0]?.price ?? null,
          sku: p.variants[0]?.sku ?? "",
          handle: p.handle,
          variants: p.variants.length,
        })),
        cardIdsJson: JSON.stringify(cardIds),
        conditions: createReq.conditions,
        finishes: createReq.finishes,
      },
    };
  }

  if (intent === "create") {
    await enqueueJob(shop, "CREATE_PRODUCTS", createReq, {
      createdBy: actor,
      label: `Create ${GAME_LABELS[f.game]} products (${cardIds.length} cards)`,
    });
    await logActivity(
      shop,
      actor,
      "catalog.create_requested",
      `Started creating products for ${cardIds.length} ${GAME_LABELS[f.game]} cards`,
    );
    return {
      notice:
        "Creating products. Cards your store already sells are skipped. Follow it in Tasks.",
    };
  }
  return json({ error: "Unknown action" }, { status: 400 });
};

/** Custom elements treat any `disabled` value (even false) as disabled in React 18. */
const off = (b: boolean) => (b ? { disabled: true } : {});

function submitForm(formId: string, values: Record<string, string>) {
  const formEl = document.getElementById(formId) as HTMLFormElement | null;
  if (!formEl) return;
  for (const [name, value] of Object.entries(values)) {
    const input = formEl.querySelector<HTMLInputElement>(`input[name=${name}]`);
    if (input) input.value = value;
  }
  formEl.requestSubmit();
}

export default function Catalog() {
  const data = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const navigation = useNavigation();
  const busy = navigation.state === "submitting";
  const [params, setParams] = useSearchParams();
  const f = data.filters;
  const gameInfo = data.games.find((g) => g.game === f.game)!;
  const filterString = params.toString();
  const preview = result && "preview" in result ? result.preview : null;

  const goPage = (page: number) => {
    const p = new URLSearchParams(params);
    p.set("page", String(page));
    setParams(p);
  };

  return (
    <s-page heading="Catalog" inlineSize="large">
      <s-link slot="secondary-actions" href="/app/catalog/settings">
        Product creation settings
      </s-link>

      {result && "notice" in result && (
        <s-banner tone="success">{result.notice}</s-banner>
      )}
      {result && "error" in result && (
        <s-banner tone="critical">{result.error}</s-banner>
      )}
      {data.runningJobs.length > 0 && (
        <s-banner tone="info">
          {data.runningJobs
            .map(
              (j) =>
                `${j.label}: ${j.status === "QUEUED" ? "waiting" : (j.message ?? "running")}`,
            )
            .join(" · ")}{" "}
          <s-link href="/app/tasks">Open Tasks</s-link>
        </s-banner>
      )}

      <s-section heading="Card data">
        <s-stack direction="block" gap="base">
          <s-paragraph>
            Card details, images and prices come from TCGplayer (through
            TCGCSV), updated daily. Prices are converted from USD at{" "}
            {data.rate.toFixed(4)} CAD per USD (Bank of Canada).
          </s-paragraph>
          <s-grid gridTemplateColumns="1fr 1fr" gap="base">
            {data.games.map((g) => (
              <s-box
                key={g.game}
                padding="base"
                border="base"
                borderRadius="base"
              >
                <s-stack direction="block" gap="small-200">
                  <s-text type="strong">{g.label}</s-text>
                  <s-text color="subdued">
                    {g.cardCount
                      ? `${g.cardCount.toLocaleString("en-CA")} cards and sealed products, updated ${formatDateTime(g.importedAt)}`
                      : "Not imported yet"}
                  </s-text>
                  <Form method="post">
                    <input type="hidden" name="game" value={g.game} />
                    <input type="hidden" name="intent" value="import" />
                    <s-button type="submit" {...off(busy)}>
                      {g.cardCount ? "Update now" : "Import catalog"}
                    </s-button>
                  </Form>
                </s-stack>
              </s-box>
            ))}
          </s-grid>
        </s-stack>
      </s-section>

      {gameInfo.cardCount > 0 && (
        <>
          <s-section>
            <Form method="get">
              <s-grid
                gridTemplateColumns="1fr 2fr 1fr 1fr 1fr"
                gap="base"
                alignItems="end"
              >
                <s-select label="Game" name="game" value={f.game}>
                  {data.games.map((g) => (
                    <s-option key={g.game} value={g.game}>
                      {g.label}
                    </s-option>
                  ))}
                </s-select>
                <s-select label="Set" name="set" value={f.set}>
                  <s-option value="">All sets</s-option>
                  {data.sets.map((s) => (
                    <s-option key={s.id} value={String(s.id)}>
                      {s.name}
                      {s.code ? ` (${s.code})` : ""}
                    </s-option>
                  ))}
                </s-select>
                <s-select label="Type" name="kind" value={f.kind}>
                  <s-option value="SINGLES">Singles</s-option>
                  <s-option value="SEALED">Sealed</s-option>
                </s-select>
                <s-select label="Rarity" name="rarity" value={f.rarity}>
                  <s-option value="">Any</s-option>
                  {data.rarities.map((r) => (
                    <s-option key={r.name} value={r.name}>
                      {r.name} ({r.count})
                    </s-option>
                  ))}
                </s-select>
                <s-select label="In your store" name="show" value={f.show}>
                  <s-option value="">All cards</s-option>
                  <s-option value="missing">Not in your store</s-option>
                  <s-option value="instore">In your store</s-option>
                </s-select>
              </s-grid>
              <s-box paddingBlockStart="base">
                <s-grid
                  gridTemplateColumns="1fr auto"
                  gap="base"
                  alignItems="end"
                >
                  <s-search-field
                    label="Search"
                    name="q"
                    value={f.q}
                    placeholder="Card name or number, e.g. Charizard 4/102"
                  />
                  <s-button type="submit">Filter</s-button>
                </s-grid>
              </s-box>
            </Form>
          </s-section>

          {preview && (
            <s-section heading="Confirm product creation">
              <Form method="post">
                <input type="hidden" name="filters" value={filterString} />
                <input
                  type="hidden"
                  name="cardIdsJson"
                  value={preview.cardIdsJson}
                />
                {(preview.conditions ?? []).map((c) => (
                  <input key={c} type="hidden" name="conditions" value={c} />
                ))}
                <input
                  type="hidden"
                  name="finish"
                  value={preview.finishes?.[0] ?? ""}
                />
                <input type="hidden" name="intent" value="create" />
                <s-stack direction="block" gap="base">
                  {preview.possibleDuplicateCount > 0 && (
                    <s-banner tone="warning">
                      {preview.possibleDuplicateCount} will not be created
                      because an existing listing looks like the same card (same
                      name, number and condition) but couldn’t be matched for
                      sure. Fix or delete that listing, then use “Re-match
                      existing listings”.
                      <s-unordered-list>
                        {preview.possibleDuplicates.map((d) => (
                          <s-list-item key={d.planned}>
                            {d.planned} → already: {d.existing}
                          </s-list-item>
                        ))}
                      </s-unordered-list>
                    </s-banner>
                  )}
                  {preview.products === 0 ? (
                    <s-banner tone="info">
                      Nothing to create: your store already sells these cards in
                      the conditions and finishes you picked.
                    </s-banner>
                  ) : (
                    <s-paragraph>
                      <s-text type="strong">
                        {preview.products} products ({preview.variants}{" "}
                        variants)
                      </s-text>{" "}
                      will be created for {preview.cards} cards.
                      {preview.skippedExisting > 0 &&
                        ` ${preview.skippedExisting} combinations are skipped because your store already sells them.`}
                      {preview.missingPrice > 0 &&
                        ` ${preview.missingPrice} have no TCGplayer price and will get your minimum price.`}
                    </s-paragraph>
                  )}
                  {preview.samples.length > 0 && (
                    <s-table>
                      <s-table-header-row>
                        <s-table-header listSlot="primary">
                          Title
                        </s-table-header>
                        <s-table-header>SKU</s-table-header>
                        <s-table-header format="numeric">Price</s-table-header>
                      </s-table-header-row>
                      <s-table-body>
                        {preview.samples.map((s) => (
                          <s-table-row key={s.handle}>
                            <s-table-cell>
                              {s.title}
                              {s.variants > 1
                                ? ` (${s.variants} variants)`
                                : ""}
                            </s-table-cell>
                            <s-table-cell>{s.sku}</s-table-cell>
                            <s-table-cell>{formatMoney(s.price)}</s-table-cell>
                          </s-table-row>
                        ))}
                      </s-table-body>
                    </s-table>
                  )}
                  {preview.products > 0 && (
                    <s-stack direction="inline" gap="base">
                      <s-button variant="primary" type="submit" {...off(busy)}>
                        Create {preview.products} products
                      </s-button>
                      <s-link href={`/app/catalog?${filterString}`}>
                        Cancel
                      </s-link>
                    </s-stack>
                  )}
                </s-stack>
              </Form>
            </s-section>
          )}

          <Form method="post" id="create-form">
            <input type="hidden" name="filters" value={filterString} />
            <input type="hidden" name="intent" value="preview" />
            <input type="hidden" name="scope" value="" />
            <s-section
              heading={`${data.total.toLocaleString("en-CA")} ${f.kind === "SEALED" ? "sealed products" : "cards"}`}
            >
              <s-stack direction="block" gap="base">
                <s-grid
                  gridTemplateColumns={
                    f.kind === "SEALED" ? "auto 1fr" : "2fr 1fr 1fr"
                  }
                  gap="base"
                  alignItems="end"
                >
                  {f.kind === "SINGLES" && (
                    <s-stack direction="inline" gap="small-200">
                      {CONDITIONS.map((c) => (
                        <s-checkbox
                          key={c}
                          label={c}
                          name="conditions"
                          value={c}
                          {...(c === "NM" ? { checked: true } : {})}
                        />
                      ))}
                    </s-stack>
                  )}
                  {f.kind === "SINGLES" && (
                    <s-select label="Finishes" name="finish" value="">
                      <s-option value="">Every finish the card has</s-option>
                      <s-option value="Normal">Normal only</s-option>
                      <s-option value="Holofoil">Holo only</s-option>
                      <s-option value="Reverse Holofoil">
                        Reverse Holo only
                      </s-option>
                      <s-option value="Foil">Foil only (One Piece)</s-option>
                    </s-select>
                  )}
                  <s-stack direction="inline" gap="small-200">
                    <s-button
                      variant="primary"
                      {...off(busy)}
                      onClick={() => submitForm("create-form", { scope: "" })}
                    >
                      Create products for ticked cards
                    </s-button>
                    <s-button
                      {...off(busy || data.total > MAX_CARDS_PER_JOB)}
                      onClick={() =>
                        submitForm("create-form", { scope: "all" })
                      }
                    >
                      All {data.total.toLocaleString("en-CA")} matching
                    </s-button>
                  </s-stack>
                </s-grid>
                <s-text color="subdued">
                  You will see what will be created before anything is sent to
                  Shopify. Cards, finishes and conditions your store already
                  sells are always skipped.
                </s-text>
              </s-stack>
            </s-section>

            <s-section padding="none">
              <s-table>
                <s-table-header-row>
                  <s-table-header>Pick</s-table-header>
                  <s-table-header listSlot="primary">Card</s-table-header>
                  <s-table-header>Number</s-table-header>
                  <s-table-header>Rarity</s-table-header>
                  <s-table-header>Market price (CAD)</s-table-header>
                  <s-table-header>In your store</s-table-header>
                </s-table-header-row>
                <s-table-body>
                  {data.cards.map((c) => (
                    <s-table-row key={c.id}>
                      <s-table-cell>
                        <s-checkbox
                          name="cardId"
                          value={String(c.id)}
                          accessibilityLabel={`Pick ${c.name}`}
                        />
                      </s-table-cell>
                      <s-table-cell>
                        <s-stack
                          direction="inline"
                          gap="small-200"
                          alignItems="center"
                        >
                          <s-thumbnail
                            src={c.imageUrl ?? undefined}
                            alt={c.name}
                            size="small"
                          />
                          <s-stack direction="block">
                            <s-text type="strong">{c.name}</s-text>
                            <s-text color="subdued">{c.setName}</s-text>
                          </s-stack>
                        </s-stack>
                      </s-table-cell>
                      <s-table-cell>{c.number ?? "—"}</s-table-cell>
                      <s-table-cell>{c.rarity ?? "—"}</s-table-cell>
                      <s-table-cell>
                        {c.printings.length === 0
                          ? "—"
                          : c.printings
                              .map((p) => `${p.label} ${formatMoney(p.market)}`)
                              .join(" · ")}
                      </s-table-cell>
                      <s-table-cell>
                        {c.links.length === 0 ? (
                          <s-text color="subdued">Not listed</s-text>
                        ) : (
                          <s-stack direction="inline" gap="small-200">
                            {c.links.map((l) => (
                              <s-link
                                key={`${l.finish}${l.condition}`}
                                href={`${data.adminBase}${l.productNumericId}`}
                                target="_blank"
                              >
                                <s-badge
                                  tone={
                                    l.warning
                                      ? "warning"
                                      : l.source === "IMPORTED"
                                        ? "info"
                                        : "success"
                                  }
                                >
                                  {[l.finish, l.condition]
                                    .filter(Boolean)
                                    .join(" ")}
                                  {l.source === "IMPORTED" ? " · Imported" : ""}
                                  {l.warning?.includes("FINISH")
                                    ? " · Finish warning"
                                    : ""}
                                </s-badge>
                              </s-link>
                            ))}
                          </s-stack>
                        )}
                      </s-table-cell>
                    </s-table-row>
                  ))}
                </s-table-body>
              </s-table>
            </s-section>
          </Form>

          <s-section>
            <s-stack
              direction="inline"
              gap="base"
              justifyContent="space-between"
              alignItems="center"
            >
              <s-text color="subdued">
                Page {data.page}. “Imported” means an existing listing was
                matched to this card; a finish warning means its title didn’t
                say which finish it is.{" "}
              </s-text>
              <s-stack direction="inline" gap="small-200">
                <Form method="post">
                  <input type="hidden" name="filters" value={filterString} />
                  <input type="hidden" name="intent" value="match" />
                  <s-button type="submit" variant="tertiary" {...off(busy)}>
                    Re-match existing listings
                  </s-button>
                </Form>
                <s-button
                  {...off(data.page <= 1)}
                  onClick={() => goPage(data.page - 1)}
                >
                  Previous
                </s-button>
                <s-button
                  {...off(!data.hasNext)}
                  onClick={() => goPage(data.page + 1)}
                >
                  Next
                </s-button>
              </s-stack>
            </s-stack>
          </s-section>
        </>
      )}
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) =>
  boundary.headers(headersArgs);

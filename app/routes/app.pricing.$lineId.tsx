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
import {
  CONDITIONS,
  CONDITION_NAMES,
  type Condition,
} from "../lib/catalog/templates";
import {
  PRICE_SOURCES,
  pricingWithDefaults,
  type PriceSource,
  type PricingRule,
  type PricingSettings,
} from "../lib/pricing/engine";
import { computeChanges } from "../lib/pricing/run.server";
import { formatMoney } from "../lib/format";

async function loadLine(shop: string, id: string) {
  const line = await prisma.productLine.findFirst({ where: { id, shop } });
  if (!line) throw new Response("Product line not found", { status: 404 });
  return line;
}

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { shop } = await requireAdmin(request);
  const line = await loadLine(shop, params.lineId!);
  const profile = await prisma.pricingProfile.findUnique({
    where: { productLineId: line.id },
  });
  const [sets, rarities] = await Promise.all([
    prisma.catalogSet.findMany({
      where: { game: line.game },
      orderBy: { publishedOn: "desc" },
      select: { name: true },
      take: 400,
    }),
    prisma.catalogCard.findMany({
      where: { game: line.game, rarity: { not: null } },
      distinct: ["rarity"],
      select: { rarity: true },
    }),
  ]);
  return {
    line: { id: line.id, name: line.name, game: line.game, kind: line.kind },
    enabled: !!profile?.enabled,
    settings: pricingWithDefaults(profile?.settings),
    setNames: sets.map((s) => s.name),
    rarities: rarities.map((r) => r.rarity!).sort(),
  };
};

const list = (v: FormDataEntryValue | null) =>
  String(v ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
const optNum = (v: FormDataEntryValue | null) => {
  const s = String(v ?? "")
    .trim()
    .replace(",", ".");
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};

function readSettings(form: FormData): {
  settings: PricingSettings;
  enabled: boolean;
  errors: string[];
} {
  const errors: string[] = [];
  const base = pricingWithDefaults(null);
  const conditionPercent = { ...base.conditionPercent };
  for (const c of CONDITIONS)
    conditionPercent[c] = Math.min(
      300,
      Math.max(0, optNum(form.get(`pct_${c}`)) ?? base.conditionPercent[c]),
    );

  const rules: (PricingRule & { position: number })[] = [];
  const count = Number(form.get("ruleCount") ?? 0);
  for (let i = 0; i < count; i++) {
    const g = (k: string) => form.get(`rule_${i}_${k}`);
    if (g("remove") !== null) continue;
    const name = String(g("name") ?? "").trim();
    const rule: PricingRule & { position: number } = {
      id: String(g("id") || `r${Date.now()}${i}`),
      name,
      position: optNum(g("position")) ?? i + 1,
      criteria: {
        priceMin: optNum(g("priceMin")),
        priceMax: optNum(g("priceMax")),
        nameContains: String(g("nameContains") ?? "").trim() || null,
        sets: list(g("sets")),
        rarities: list(g("rarities")),
        finishes: list(g("finishes")),
        conditions: list(g("conditions")).map((c) => c.toUpperCase()),
        releasedAfter: String(g("releasedAfter") ?? "") || null,
        releasedBefore: String(g("releasedBefore") ?? "") || null,
        stockMin: optNum(g("stockMin")),
        stockMax: optNum(g("stockMax")),
      },
      action: {
        priceSource: (String(g("priceSource") ?? "") ||
          null) as PriceSource | null,
        multiplier: optNum(g("multiplier")),
        markup: optNum(g("markup")),
        minPrice: optNum(g("minPrice")),
        fixedPrice: optNum(g("fixedPrice")),
        skip: g("skip") !== null,
      },
    };
    const hasContent =
      name ||
      Object.values(rule.criteria).some((v) =>
        Array.isArray(v) ? v.length : v !== null,
      ) ||
      Object.entries(rule.action).some(([k, v]) =>
        k === "skip" ? v : v !== null,
      );
    if (!hasContent) continue; // the empty "new rule" row
    if (!name) errors.push(`Rule ${i + 1} needs a name`);
    rules.push(rule);
  }
  rules.sort((a, b) => a.position - b.position);

  const approval = optNum(form.get("approvalPct"));
  const settings: PricingSettings = {
    priceSource: (PRICE_SOURCES.some((s) => s.value === form.get("priceSource"))
      ? form.get("priceSource")
      : "market") as PriceSource,
    protection: form.get("protection") !== null,
    multiplier: optNum(form.get("multiplier")) ?? 1,
    markup: optNum(form.get("markup")) ?? 0,
    priceEndings: String(form.get("priceEndings") ?? "")
      .split(/[,\s]+/)
      .map((x) => Number(x.replace(",", ".")))
      .filter((x) => x >= 0 && x < 1),
    minPrice: Math.max(0.01, optNum(form.get("minPrice")) ?? base.minPrice),
    conditionPercent,
    approvalPct: form.get("useApproval") !== null ? (approval ?? 30) : null,
    allowDecreases: form.get("allowDecreases") !== null,
    runDaily: form.get("runDaily") !== null,
    rules: rules.map((r) => ({
      id: r.id,
      name: r.name,
      criteria: r.criteria,
      action: r.action,
    })),
  };
  if (!(settings.multiplier > 0))
    errors.push("The multiplier must be more than 0");
  return { settings, enabled: form.get("enabled") !== null, errors };
}

export const action = async ({ request, params }: ActionFunctionArgs) => {
  const { shop, actor } = await requireAdmin(request);
  const line = await loadLine(shop, params.lineId!);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "save");
  const { settings, enabled, errors } = readSettings(form);
  if (errors.length)
    return json(
      { errors, notice: null, preview: null, settings, enabled },
      { status: 400 },
    );

  if (intent === "preview") {
    const counts = {
      considered: 0,
      unchanged: 0,
      applied: 0,
      pending: 0,
      preview: 0,
      failed: 0,
      locked: 0,
      noPrice: 0,
      ruleSkipped: 0,
      decreaseBlocked: 0,
      notLinked: 0,
      sealed: 0,
      graded: 0,
    };
    const planned = await computeChanges(
      shop,
      [line.id],
      new Map([[line.id, settings]]),
      counts,
    );
    planned.sort(
      (a, b) =>
        Math.abs(b.newPrice - b.oldPrice) - Math.abs(a.newPrice - a.oldPrice),
    );
    return {
      errors: null,
      notice: null,
      settings,
      enabled,
      preview: {
        counts,
        changes: planned.length,
        pending: planned.filter((p) => p.decision === "PENDING").length,
        rows: planned.slice(0, 40).map((p) => ({
          id: p.variantId,
          title: p.title,
          oldPrice: p.oldPrice,
          newPrice: p.newPrice,
          changePct: p.changePct,
          pending: p.decision === "PENDING",
          rule: (p.basis as { rule?: string | null }).rule ?? null,
        })),
      },
    };
  }

  await prisma.pricingProfile.upsert({
    where: { productLineId: line.id },
    create: {
      shop,
      productLineId: line.id,
      enabled,
      settings: settings as object,
    },
    update: { enabled, settings: settings as object },
  });
  await logActivity(
    shop,
    actor,
    "pricing.settings_saved",
    `Saved pricing for “${line.name}” (${enabled ? "on" : "off"})`,
    {
      enabled,
      ...settings,
    } as object,
  );
  return { errors: null, notice: "Saved.", preview: null, settings, enabled };
};

const off = (b: boolean) => (b ? { disabled: true } : {});
const on = (b: boolean) => (b ? { checked: true } : {});
const str = (v: number | null | undefined) =>
  v === null || v === undefined ? "" : String(v);

export default function PricingLine() {
  const data = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const busy = useNavigation().state === "submitting";
  const s = result?.settings ?? data.settings;
  const enabled = result?.enabled ?? data.enabled;
  const singles = data.line.kind !== "SEALED";
  const rules: (PricingRule | null)[] = [...s.rules, null]; // last row adds a rule

  const submitWith = (intent: string) => {
    const formEl = document.getElementById(
      "pricing-form",
    ) as HTMLFormElement | null;
    const input = formEl?.querySelector<HTMLInputElement>("input[name=intent]");
    if (!formEl || !input) return;
    input.value = intent;
    formEl.requestSubmit();
    input.value = "save";
  };

  return (
    <s-page heading={`Pricing: ${data.line.name}`} inlineSize="large">
      <s-link slot="breadcrumb-actions" href="/app/pricing">
        Pricing
      </s-link>
      {result?.notice && <s-banner tone="success">{result.notice}</s-banner>}
      {result?.errors && (
        <s-banner tone="critical">
          {result.errors.map((e) => (
            <div key={e}>{e}</div>
          ))}
        </s-banner>
      )}

      <Form
        method="post"
        id="pricing-form"
        key={JSON.stringify(s) + String(result?.notice ?? "")}
      >
        <input type="hidden" name="intent" value="save" />
        <input type="hidden" name="ruleCount" value={rules.length} />

        <s-section heading="Automatic pricing">
          <s-stack direction="block" gap="base">
            <s-checkbox
              label="Turn on automatic pricing for this product line"
              name="enabled"
              {...on(enabled)}
            />
            <s-checkbox
              label="Include in the daily update"
              name="runDaily"
              {...on(s.runDaily)}
              details="Runs every night after TCGplayer publishes new prices."
            />
          </s-stack>
        </s-section>

        <s-section heading="Base price">
          <s-stack direction="block" gap="base">
            <s-grid gridTemplateColumns="1fr 1fr 1fr" gap="base">
              <s-select
                label="TCGplayer price"
                name="priceSource"
                value={s.priceSource}
              >
                {PRICE_SOURCES.map((p) => (
                  <s-option key={p.value} value={p.value}>
                    {p.label}
                  </s-option>
                ))}
              </s-select>
              <s-number-field
                label="Multiplier"
                name="multiplier"
                value={String(s.multiplier)}
                step={0.01}
                details="1.10 = 10% above the converted price"
              />
              <s-number-field
                label="Add (CAD)"
                name="markup"
                value={String(s.markup)}
                step={0.01}
              />
            </s-grid>
            <s-grid gridTemplateColumns="1fr 1fr" gap="base">
              <s-text-field
                label="Round up to prices ending in"
                name="priceEndings"
                value={s.priceEndings.join(", ")}
                details="e.g. 0.49, 0.99. Empty = to the cent."
              />
              <s-number-field
                label="Minimum price (CAD)"
                name="minPrice"
                value={String(s.minPrice)}
                step={0.01}
              />
            </s-grid>
            <s-checkbox
              label="Price protection: never price below the TCGplayer low price"
              name="protection"
              details="Uses the higher of the low price and your chosen price."
              {...on(s.protection)}
            />
            {singles && (
              <>
                <s-text type="strong">Condition prices (% of Near Mint)</s-text>
                <s-grid gridTemplateColumns="repeat(5, 1fr)" gap="base">
                  {CONDITIONS.map((c) => (
                    <s-number-field
                      key={c}
                      label={`${c} (${CONDITION_NAMES[c]})`}
                      name={`pct_${c}`}
                      value={String(s.conditionPercent[c as Condition])}
                      min={0}
                      max={300}
                    />
                  ))}
                </s-grid>
              </>
            )}
          </s-stack>
        </s-section>

        <s-section heading="Safety">
          <s-stack direction="block" gap="base">
            <s-grid gridTemplateColumns="auto 1fr" gap="base" alignItems="end">
              <s-checkbox
                label="Ask me to approve big changes"
                name="useApproval"
                {...on(s.approvalPct !== null)}
              />
              <s-number-field
                label="Bigger than (%)"
                name="approvalPct"
                value={str(s.approvalPct ?? 30)}
                min={1}
              />
            </s-grid>
            <s-checkbox
              label="Allow price decreases"
              name="allowDecreases"
              {...on(s.allowDecreases)}
              details="Turn off to only ever raise prices automatically."
            />
            <s-text color="subdued">
              Always on: locked prices and prices you set by hand are skipped; a
              card with no TCGplayer price keeps its price; a price is never set
              to zero.
            </s-text>
          </s-stack>
        </s-section>

        <s-section heading="Rules">
          <s-stack direction="block" gap="base">
            <s-paragraph>
              Rules change the price for some cards. They are checked from the
              bottom of the list up, and the first one that matches is used. A
              card that matches none uses the base price above. Leave a field
              empty to ignore it; lists are comma-separated. The price filter
              uses the converted TCGplayer price (CAD) before condition and
              rounding.
            </s-paragraph>
            {rules.map((r, i) => (
              <s-box
                key={r?.id ?? "new"}
                padding="base"
                border="base"
                borderRadius="base"
              >
                <input
                  type="hidden"
                  name={`rule_${i}_id`}
                  value={r?.id ?? ""}
                />
                <s-stack direction="block" gap="small-200">
                  <s-grid
                    gridTemplateColumns="3fr 1fr auto"
                    gap="base"
                    alignItems="end"
                  >
                    <s-text-field
                      label={r ? `Rule ${i + 1}` : "Add a rule"}
                      name={`rule_${i}_name`}
                      value={r?.name ?? ""}
                      placeholder="e.g. Chase cards over $50"
                    />
                    <s-number-field
                      label="Order"
                      name={`rule_${i}_position`}
                      value={String(i + 1)}
                    />
                    {r ? (
                      <s-checkbox label="Remove" name={`rule_${i}_remove`} />
                    ) : (
                      <span />
                    )}
                  </s-grid>
                  <s-text type="strong">When</s-text>
                  <s-grid gridTemplateColumns="repeat(4, 1fr)" gap="base">
                    <s-number-field
                      label="Price from (CAD)"
                      name={`rule_${i}_priceMin`}
                      value={str(r?.criteria.priceMin)}
                    />
                    <s-number-field
                      label="Price up to (CAD)"
                      name={`rule_${i}_priceMax`}
                      value={str(r?.criteria.priceMax)}
                    />
                    <s-text-field
                      label="Name contains"
                      name={`rule_${i}_nameContains`}
                      value={r?.criteria.nameContains ?? ""}
                    />
                    <s-text-field
                      label="Conditions"
                      name={`rule_${i}_conditions`}
                      value={(r?.criteria.conditions ?? []).join(", ")}
                      placeholder="NM, LP"
                    />
                    <s-text-field
                      label="Sets"
                      name={`rule_${i}_sets`}
                      value={(r?.criteria.sets ?? []).join(", ")}
                      placeholder={data.setNames.slice(0, 2).join(", ")}
                    />
                    <s-text-field
                      label="Rarities"
                      name={`rule_${i}_rarities`}
                      value={(r?.criteria.rarities ?? []).join(", ")}
                      placeholder={data.rarities.slice(0, 2).join(", ")}
                    />
                    <s-text-field
                      label="Finishes"
                      name={`rule_${i}_finishes`}
                      value={(r?.criteria.finishes ?? []).join(", ")}
                      placeholder="Normal, Holofoil, Reverse Holofoil"
                    />
                    <s-grid gridTemplateColumns="1fr 1fr" gap="small-200">
                      <s-number-field
                        label="Stock from"
                        name={`rule_${i}_stockMin`}
                        value={str(r?.criteria.stockMin)}
                      />
                      <s-number-field
                        label="Stock up to"
                        name={`rule_${i}_stockMax`}
                        value={str(r?.criteria.stockMax)}
                      />
                    </s-grid>
                    <s-date-field
                      label="Released after"
                      name={`rule_${i}_releasedAfter`}
                      value={r?.criteria.releasedAfter ?? ""}
                    />
                    <s-date-field
                      label="Released before"
                      name={`rule_${i}_releasedBefore`}
                      value={r?.criteria.releasedBefore ?? ""}
                    />
                  </s-grid>
                  <s-text type="strong">Then</s-text>
                  <s-grid
                    gridTemplateColumns="repeat(5, 1fr) auto"
                    gap="base"
                    alignItems="end"
                  >
                    <s-select
                      label="TCGplayer price"
                      name={`rule_${i}_priceSource`}
                      value={r?.action.priceSource ?? ""}
                    >
                      <s-option value="">Same as base</s-option>
                      {PRICE_SOURCES.map((p) => (
                        <s-option key={p.value} value={p.value}>
                          {p.label}
                        </s-option>
                      ))}
                    </s-select>
                    <s-number-field
                      label="Multiplier"
                      name={`rule_${i}_multiplier`}
                      value={str(r?.action.multiplier)}
                      step={0.01}
                    />
                    <s-number-field
                      label="Add (CAD)"
                      name={`rule_${i}_markup`}
                      value={str(r?.action.markup)}
                      step={0.01}
                    />
                    <s-number-field
                      label="Minimum (CAD)"
                      name={`rule_${i}_minPrice`}
                      value={str(r?.action.minPrice)}
                      step={0.01}
                    />
                    <s-number-field
                      label="Fixed price (CAD)"
                      name={`rule_${i}_fixedPrice`}
                      value={str(r?.action.fixedPrice)}
                      step={0.01}
                    />
                    <s-checkbox
                      label="Don't change"
                      name={`rule_${i}_skip`}
                      {...on(!!r?.action.skip)}
                    />
                  </s-grid>
                </s-stack>
              </s-box>
            ))}
          </s-stack>
        </s-section>

        {result?.preview && (
          <s-section heading="Preview">
            <s-stack direction="block" gap="base">
              <s-paragraph>
                With these settings,{" "}
                <s-text type="strong">
                  {result.preview.changes} prices would change
                </s-text>
                {result.preview.pending > 0 &&
                  ` (${result.preview.pending} would wait for your approval)`}
                , {result.preview.counts.unchanged} stay the same,{" "}
                {result.preview.counts.locked} are locked,{" "}
                {result.preview.counts.noPrice} have no TCGplayer price and{" "}
                {result.preview.counts.notLinked} variants aren’t linked to the
                catalog.{" "}
                {result.preview.counts.sealed + result.preview.counts.graded > 0 &&
                  `${result.preview.counts.sealed} sealed and ${result.preview.counts.graded} graded products are left alone (only raw singles are priced). `}
                Biggest changes first:
              </s-paragraph>
              {result.preview.rows.length > 0 && (
                <s-table>
                  <s-table-header-row>
                    <s-table-header listSlot="primary">Product</s-table-header>
                    <s-table-header format="numeric">Now</s-table-header>
                    <s-table-header format="numeric">New</s-table-header>
                    <s-table-header format="numeric">Change</s-table-header>
                    <s-table-header>Rule</s-table-header>
                  </s-table-header-row>
                  <s-table-body>
                    {result.preview.rows.map((row) => (
                      <s-table-row key={row.id}>
                        <s-table-cell>{row.title}</s-table-cell>
                        <s-table-cell>{formatMoney(row.oldPrice)}</s-table-cell>
                        <s-table-cell>{formatMoney(row.newPrice)}</s-table-cell>
                        <s-table-cell>
                          {row.changePct === null
                            ? "new"
                            : `${row.changePct > 0 ? "+" : ""}${row.changePct}%`}
                          {row.pending && (
                            <>
                              {" "}
                              <s-badge tone="warning">Approval</s-badge>
                            </>
                          )}
                        </s-table-cell>
                        <s-table-cell>{row.rule ?? "Base"}</s-table-cell>
                      </s-table-row>
                    ))}
                  </s-table-body>
                </s-table>
              )}
            </s-stack>
          </s-section>
        )}

        <s-stack direction="inline" gap="base">
          <s-button type="submit" variant="primary" {...off(busy)}>
            Save
          </s-button>
          <s-button {...off(busy)} onClick={() => submitWith("preview")}>
            Preview prices
          </s-button>
        </s-stack>
      </Form>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) =>
  boundary.headers(headersArgs);

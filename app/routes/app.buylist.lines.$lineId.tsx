import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, useActionData, useLoaderData, useNavigation } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import { requireAdmin } from "../lib/admin.server";
import { logActivity } from "../lib/activity.server";
import { loadOfferEnv, pricesOf } from "../lib/buylist/buylist.server";
import { computeOffer, lineWithDefaults, type BuylistLineSettings, type BuylistRule } from "../lib/buylist/offers";
import { CONDITIONS, CONDITION_NAMES, finishLabel, type Condition } from "../lib/catalog/templates";
import { normalizeSearch } from "../lib/catalog/tcgcsv.server";
import { pricingWithDefaults } from "../lib/pricing/engine";
import { formatMoney } from "../lib/format";

async function loadLine(shop: string, id: string) {
  const line = await prisma.productLine.findFirst({ where: { id, shop } });
  if (!line) throw new Response("Product line not found", { status: 404 });
  return line;
}

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { shop } = await requireAdmin(request);
  const line = await loadLine(shop, params.lineId!);
  const [config, others] = await Promise.all([
    prisma.buylistLineConfig.findUnique({ where: { productLineId: line.id } }),
    prisma.buylistLineConfig.findMany({ where: { shop, productLineId: { not: line.id } } }),
  ]);
  const otherLines = await prisma.productLine.findMany({ where: { shop, id: { in: others.map((o) => o.productLineId) } }, select: { id: true, name: true } });
  return {
    line: { id: line.id, name: line.name, game: line.game, kind: line.kind },
    enabled: !!config?.enabled,
    settings: lineWithDefaults(config?.settings),
    otherLines,
  };
};

const list = (v: FormDataEntryValue | null) =>
  String(v ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
const optNum = (v: FormDataEntryValue | null) => {
  const s = String(v ?? "").trim().replace(",", ".");
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};

function readSettings(form: FormData) {
  const errors: string[] = [];
  const base = lineWithDefaults(null);
  const conditionPercent = { ...base.conditionPercent };
  for (const c of CONDITIONS) conditionPercent[c] = Math.min(100, Math.max(0, optNum(form.get(`pct_${c}`)) ?? base.conditionPercent[c]));
  const rules: (BuylistRule & { position: number })[] = [];
  const count = Number(form.get("ruleCount") ?? 0);
  for (let i = 0; i < count; i++) {
    const g = (k: string) => form.get(`rule_${i}_${k}`);
    if (g("remove") !== null) continue;
    const name = String(g("name") ?? "").trim();
    const rule: BuylistRule & { position: number } = {
      id: String(g("id") || `b${Date.now()}${i}`),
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
        cashPercent: optNum(g("cashPercent")),
        flatCash: optNum(g("flatCash")),
        creditBonusPct: optNum(g("creditBonusPct")),
        maxQty: optNum(g("maxQty")),
        skip: g("skip") !== null,
      },
    };
    const hasContent =
      name ||
      Object.values(rule.criteria).some((v) => (Array.isArray(v) ? v.length : v !== null)) ||
      Object.entries(rule.action).some(([k, v]) => (k === "skip" ? v : v !== null));
    if (!hasContent) continue;
    if (!name) errors.push(`Rule ${i + 1} needs a name`);
    rules.push(rule);
  }
  rules.sort((a, b) => a.position - b.position);
  const settings: BuylistLineSettings = {
    hidden: form.get("hidden") !== null,
    hotlistOnly: form.get("hotlistOnly") !== null,
    checkoutMinimum: optNum(form.get("checkoutMinimum")),
    minOffer: Math.max(0, optNum(form.get("minOffer")) ?? base.minOffer),
    cashPercent: Math.max(0, Math.min(200, optNum(form.get("cashPercent")) ?? base.cashPercent)),
    conditionPercent,
    creditBonusPct: optNum(form.get("creditBonusPct")),
    roundTo: Math.max(0.01, optNum(form.get("roundTo")) ?? base.roundTo),
    maxQty: optNum(form.get("maxQty")),
    hiddenConditions: CONDITIONS.filter((c) => form.get(`hide_${c}`) !== null),
    rules: rules.map((r) => ({ id: r.id, name: r.name, criteria: r.criteria, action: r.action })),
  };
  return { settings, enabled: form.get("enabled") !== null, errors };
}

export const action = async ({ request, params }: ActionFunctionArgs) => {
  const { shop, actor } = await requireAdmin(request);
  const line = await loadLine(shop, params.lineId!);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "save");

  if (intent === "copyRules") {
    const from = await prisma.buylistLineConfig.findFirst({ where: { shop, productLineId: String(form.get("copyFrom")) } });
    const current = await prisma.buylistLineConfig.findUnique({ where: { productLineId: line.id } });
    if (!from) return { errors: ["Pick a line to copy from."], notice: null, preview: null, settings: null, enabled: null };
    const settings = { ...lineWithDefaults(current?.settings), rules: lineWithDefaults(from.settings).rules };
    return { errors: null, notice: `Copied ${settings.rules.length} rules. Review them, then save.`, preview: null, settings, enabled: !!current?.enabled };
  }

  const { settings, enabled, errors } = readSettings(form);
  if (errors.length) return { errors, notice: null, preview: null, settings, enabled };

  if (intent === "preview") {
    const q = normalizeSearch(String(form.get("previewQ") ?? ""));
    const words = q.split(" ").filter(Boolean);
    const cards = await prisma.catalogCard.findMany({
      where: {
        game: line.game,
        isSealed: line.kind === "SEALED",
        ...(words.length ? { AND: words.map((w) => ({ searchText: { contains: w } })) } : { printings: { some: { marketPrice: { gt: 0 } } } }),
      },
      include: { set: { select: { name: true } }, printings: true },
      orderBy: words.length ? [{ releasedOn: "desc" }] : [{ releasedOn: "desc" }],
      take: words.length ? 15 : 60,
    });
    const env = await loadOfferEnv(shop, cards.map((c) => c.id));
    const profile = await prisma.pricingProfile.findUnique({ where: { productLineId: line.id } });
    const retail = pricingWithDefaults(profile?.settings);
    const rows: { key: string; name: string; finish: string; cond: string; retail: number | null; cash: number | null; credit: number | null; note: string }[] = [];
    for (const c of cards) {
      for (const p of c.printings) {
        const cond = c.isSealed ? "" : "NM";
        const hot = env.hotlist.get(`${c.id}|${p.finish}`) ?? env.hotlist.get(`${c.id}|`) ?? null;
        const r = computeOffer(
          {
            prices: pricesOf(p),
            usdToStore: env.rate,
            name: c.name,
            setName: c.set.name,
            rarity: c.rarity,
            releasedOn: c.releasedOn,
            finish: p.finish,
            condition: cond,
            stock: env.stock.get(`${c.id}|${p.finish}|${cond}`) ?? 0,
          },
          { retail, line: settings, globalCreditBonusPct: env.settings.creditBonusPct, globalMaxQty: env.settings.maxQtyPerCard, hotlist: hot },
        );
        const reject = "reject" in r ? r.reject : null;
        rows.push({
          key: `${c.id}-${p.finish}`,
          name: `${c.name}${c.number ? ` (${c.number})` : ""} · ${c.set.name}`,
          finish: finishLabel(p.finish) || "Normal",
          cond: cond || "Sealed",
          retail: reject ? null : (r as { retail: number }).retail,
          cash: reject ? null : (r as { cash: number }).cash,
          credit: reject ? null : (r as { credit: number }).credit,
          note: reject ? { NO_PRICE: "No price", NOT_BUYING: "Not buying", NOT_WANTED: "Not buying (rule)", BELOW_MIN: "Below minimum" }[reject] : [(r as { rule?: string | null }).rule, (r as { hot?: boolean }).hot ? "Hot" : null].filter(Boolean).join(" · "),
        });
      }
    }
    rows.sort((a, b) => (b.retail ?? 0) - (a.retail ?? 0));
    return { errors: null, notice: null, settings, enabled, preview: { q: String(form.get("previewQ") ?? ""), rows: rows.slice(0, 40) } };
  }

  await prisma.buylistLineConfig.upsert({
    where: { productLineId: line.id },
    create: { shop, productLineId: line.id, enabled, settings: settings as object },
    update: { enabled, settings: settings as object },
  });
  await logActivity(shop, actor, "buylist.line_saved", `Saved the buylist for “${line.name}” (${enabled ? "on" : "off"})`, { enabled, ...settings } as object);
  return { errors: null, notice: "Saved.", preview: null, settings, enabled };
};

const off = (b: boolean) => (b ? { disabled: true } : {});
const on = (b: boolean) => (b ? { checked: true } : {});
const str = (v: number | null | undefined) => (v === null || v === undefined ? "" : String(v));

export default function BuylistLine() {
  const data = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const busy = useNavigation().state === "submitting";
  const s = result?.settings ?? data.settings;
  const enabled = result?.enabled ?? data.enabled;
  const singles = data.line.kind !== "SEALED";
  const rules: (BuylistRule | null)[] = [...s.rules, null];

  const submitWith = (intent: string) => {
    const el = document.getElementById("line-form") as HTMLFormElement | null;
    const input = el?.querySelector<HTMLInputElement>("input[name=intent]");
    if (!el || !input) return;
    input.value = intent;
    el.requestSubmit();
    input.value = "save";
  };

  return (
    <s-page heading={`Buylist: ${data.line.name}`} inlineSize="large">
      <s-link slot="breadcrumb-actions" href="/app/buylist">
        Buylist
      </s-link>
      {result?.notice && <s-banner tone="success">{result.notice}</s-banner>}
      {result?.errors && (
        <s-banner tone="critical">
          {result.errors.map((e) => (
            <div key={e}>{e}</div>
          ))}
        </s-banner>
      )}

      <Form method="post" id="line-form" key={JSON.stringify(s) + String(result?.notice ?? "")}>
        <input type="hidden" name="intent" value="save" />
        <input type="hidden" name="ruleCount" value={rules.length} />

        <s-section heading="Buying">
          <s-stack direction="block" gap="base">
            <s-checkbox label="Buy cards from this product line" name="enabled" {...on(enabled)} />
            <s-checkbox label="Hide from search (hot list cards still show)" name="hidden" {...on(s.hidden)} />
            <s-checkbox label="Only buy cards on the hot list" name="hotlistOnly" {...on(s.hotlistOnly)} />
          </s-stack>
        </s-section>

        <s-section heading="What you pay">
          <s-stack direction="block" gap="base">
            <s-paragraph>
              The offer starts from your Near Mint selling price for the card (the same calculation as automatic pricing for this line), times the cash %, then the condition %, rounded down.
              Store credit adds the credit bonus on top of cash.
            </s-paragraph>
            <s-grid gridTemplateColumns="repeat(4, 1fr)" gap="base">
              <s-number-field label="Cash (% of our price)" name="cashPercent" value={String(s.cashPercent)} min={0} max={200} />
              <s-number-field label="Credit bonus (%)" name="creditBonusPct" value={str(s.creditBonusPct)} min={0} details="Empty = the shop-wide bonus" />
              <s-number-field label="Round down to (CAD)" name="roundTo" value={String(s.roundTo)} step={0.01} min={0.01} />
              <s-number-field label="Don't buy below (CAD)" name="minOffer" value={String(s.minOffer)} step={0.01} min={0} />
              <s-number-field label="Most copies per card" name="maxQty" value={str(s.maxQty)} min={0} details="Empty = shop-wide limit" />
              <s-number-field label="Minimum for this line (CAD)" name="checkoutMinimum" value={str(s.checkoutMinimum)} step={0.01} min={0} details="Customer must reach it to submit" />
            </s-grid>
            {singles && (
              <>
                <s-text type="strong">Condition (% of the Near Mint offer)</s-text>
                <s-grid gridTemplateColumns="repeat(5, 1fr)" gap="base">
                  {CONDITIONS.map((c) => (
                    <s-stack key={c} direction="block" gap="small-200">
                      <s-number-field label={`${c} (${CONDITION_NAMES[c]})`} name={`pct_${c}`} value={String(s.conditionPercent[c as Condition])} min={0} max={100} />
                      <s-checkbox label="Hide from customers" name={`hide_${c}`} {...on(s.hiddenConditions.includes(c))} />
                    </s-stack>
                  ))}
                </s-grid>
                <s-text color="subdued">
                  Hidden conditions aren’t offered to customers, but staff can still grade a card with them when reviewing a trade-in (the offer is recalculated).
                </s-text>
              </>
            )}
          </s-stack>
        </s-section>

        <s-section heading="Rules">
          <s-stack direction="block" gap="base">
            <s-paragraph>
              Rules change the offer for some cards. They are checked from the bottom up and the first match is used. The price filter is the card’s converted TCGplayer price (CAD). Leave fields empty
              to ignore them; lists are comma-separated.
            </s-paragraph>
            {rules.map((r, i) => (
              <s-box key={r?.id ?? "new"} padding="base" border="base" borderRadius="base">
                <input type="hidden" name={`rule_${i}_id`} value={r?.id ?? ""} />
                <s-stack direction="block" gap="small-200">
                  <s-grid gridTemplateColumns="3fr 1fr auto" gap="base" alignItems="end">
                    <s-text-field label={r ? `Rule ${i + 1}` : "Add a rule"} name={`rule_${i}_name`} value={r?.name ?? ""} placeholder="e.g. Pay more for chase cards" />
                    <s-number-field label="Order" name={`rule_${i}_position`} value={String(i + 1)} />
                    {r ? <s-checkbox label="Remove" name={`rule_${i}_remove`} /> : <span />}
                  </s-grid>
                  <s-text type="strong">When</s-text>
                  <s-grid gridTemplateColumns="repeat(4, 1fr)" gap="base">
                    <s-number-field label="Price from (CAD)" name={`rule_${i}_priceMin`} value={str(r?.criteria.priceMin)} />
                    <s-number-field label="Price up to (CAD)" name={`rule_${i}_priceMax`} value={str(r?.criteria.priceMax)} />
                    <s-text-field label="Name contains" name={`rule_${i}_nameContains`} value={r?.criteria.nameContains ?? ""} />
                    <s-text-field label="Conditions" name={`rule_${i}_conditions`} value={(r?.criteria.conditions ?? []).join(", ")} placeholder="NM, LP" />
                    <s-text-field label="Sets" name={`rule_${i}_sets`} value={(r?.criteria.sets ?? []).join(", ")} />
                    <s-text-field label="Rarities" name={`rule_${i}_rarities`} value={(r?.criteria.rarities ?? []).join(", ")} />
                    <s-text-field label="Finishes" name={`rule_${i}_finishes`} value={(r?.criteria.finishes ?? []).join(", ")} placeholder="Normal, Holofoil" />
                    <s-grid gridTemplateColumns="1fr 1fr" gap="small-200">
                      <s-number-field label="Stock from" name={`rule_${i}_stockMin`} value={str(r?.criteria.stockMin)} />
                      <s-number-field label="Stock up to" name={`rule_${i}_stockMax`} value={str(r?.criteria.stockMax)} />
                    </s-grid>
                    <s-date-field label="Released after" name={`rule_${i}_releasedAfter`} value={r?.criteria.releasedAfter ?? ""} />
                    <s-date-field label="Released before" name={`rule_${i}_releasedBefore`} value={r?.criteria.releasedBefore ?? ""} />
                  </s-grid>
                  <s-text type="strong">Then</s-text>
                  <s-grid gridTemplateColumns="repeat(4, 1fr) auto" gap="base" alignItems="end">
                    <s-number-field label="Cash (%)" name={`rule_${i}_cashPercent`} value={str(r?.action.cashPercent)} />
                    <s-number-field label="Fixed NM cash (CAD)" name={`rule_${i}_flatCash`} value={str(r?.action.flatCash)} step={0.01} />
                    <s-number-field label="Credit bonus (%)" name={`rule_${i}_creditBonusPct`} value={str(r?.action.creditBonusPct)} />
                    <s-number-field label="Most copies" name={`rule_${i}_maxQty`} value={str(r?.action.maxQty)} />
                    <s-checkbox label="Don't buy" name={`rule_${i}_skip`} {...on(!!r?.action.skip)} />
                  </s-grid>
                </s-stack>
              </s-box>
            ))}
          </s-stack>
        </s-section>

        <s-section heading="Preview offers">
          <s-grid gridTemplateColumns="1fr auto" gap="base" alignItems="end">
            <s-text-field label="Card search (empty = recent cards with a price)" name="previewQ" value={result?.preview?.q ?? ""} />
            <s-button {...off(busy)} onClick={() => submitWith("preview")}>
              Preview with these settings
            </s-button>
          </s-grid>
          {result?.preview && (
            <s-table>
              <s-table-header-row>
                <s-table-header listSlot="primary">Card</s-table-header>
                <s-table-header>Version</s-table-header>
                <s-table-header format="numeric">Our price</s-table-header>
                <s-table-header format="numeric">Cash</s-table-header>
                <s-table-header format="numeric">Credit</s-table-header>
                <s-table-header>Note</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {result.preview.rows.map((r) => (
                  <s-table-row key={r.key}>
                    <s-table-cell>{r.name}</s-table-cell>
                    <s-table-cell>
                      {r.finish} · {r.cond}
                    </s-table-cell>
                    <s-table-cell>{formatMoney(r.retail)}</s-table-cell>
                    <s-table-cell>{formatMoney(r.cash)}</s-table-cell>
                    <s-table-cell>{formatMoney(r.credit)}</s-table-cell>
                    <s-table-cell>{r.note}</s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
          )}
        </s-section>

        <s-stack direction="inline" gap="base">
          <s-button type="submit" variant="primary" {...off(busy)}>
            Save
          </s-button>
        </s-stack>
      </Form>

      {data.otherLines.length > 0 && (
        <s-section heading="Copy rules from another line">
          <Form method="post">
            <input type="hidden" name="intent" value="copyRules" />
            <s-grid gridTemplateColumns="1fr auto" gap="base" alignItems="end">
              <s-select label="Line" name="copyFrom">
                {data.otherLines.map((l) => (
                  <s-option key={l.id} value={l.id}>
                    {l.name}
                  </s-option>
                ))}
              </s-select>
              <s-button type="submit" {...off(busy)}>
                Copy rules
              </s-button>
            </s-grid>
          </Form>
        </s-section>
      )}
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);

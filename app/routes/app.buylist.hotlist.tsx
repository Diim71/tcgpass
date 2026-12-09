import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, useActionData, useLoaderData, useNavigation } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import { requireAdmin } from "../lib/admin.server";
import { finishLabel, GAME_LABELS } from "../lib/catalog/templates";
import { normalizeSearch } from "../lib/catalog/tcgcsv.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop } = await requireAdmin(request);
  const q = (new URL(request.url).searchParams.get("q") ?? "").trim();
  const items = await prisma.buylistHotlistItem.findMany({ where: { shop }, orderBy: { createdAt: "desc" } });
  const cards = await prisma.catalogCard.findMany({
    where: { id: { in: items.map((i) => i.cardId) } },
    include: { set: { select: { name: true } } },
  });
  const words = normalizeSearch(q).split(" ").filter(Boolean);
  const found = words.length
    ? await prisma.catalogCard.findMany({
        where: { game: { in: ["POKEMON", "ONE_PIECE"] }, AND: words.map((w) => ({ searchText: { contains: w } })) },
        include: { set: { select: { name: true } }, printings: { select: { finish: true } } },
        orderBy: [{ releasedOn: "desc" }],
        take: 25,
      })
    : [];
  const describe = (c: (typeof cards)[number] | undefined) => (c ? `${c.name}${c.number ? ` (${c.number})` : ""} · ${c.set.name} · ${GAME_LABELS[c.game] ?? c.game}` : "Unknown card");
  return {
    q,
    items: items.map((i) => ({
      id: i.id,
      card: describe(cards.find((c) => c.id === i.cardId)),
      finish: i.finish ? finishLabel(i.finish) || "Normal" : "All versions",
      bonusPct: i.bonusPct === null ? "" : String(Number(i.bonusPct)),
      fixedCash: i.fixedCash === null ? "" : String(Number(i.fixedCash)),
      maxQty: i.maxQty === null ? "" : String(i.maxQty),
      note: i.note ?? "",
    })),
    found: found.map((c) => ({
      id: c.id,
      label: describe(c as unknown as (typeof cards)[number]),
      finishes: c.printings.map((p) => ({ value: p.finish, label: finishLabel(p.finish) || "Normal" })),
    })),
  };
};

const optNum = (v: FormDataEntryValue | null) => {
  const s = String(v ?? "").trim().replace(",", ".");
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop } = await requireAdmin(request);
  const form = await request.formData();
  const intent = String(form.get("intent"));
  if (intent === "add") {
    const cardId = Number(form.get("cardId"));
    const finish = String(form.get(`finish_${cardId}`) ?? "");
    const data = { bonusPct: optNum(form.get(`bonus_${cardId}`)) ?? 10, fixedCash: null, maxQty: null };
    await prisma.buylistHotlistItem.upsert({
      where: { shop_cardId_finish: { shop, cardId, finish } },
      create: { shop, cardId, finish, ...data },
      update: data,
    });
    return { notice: "Added to the hot list." };
  }
  if (intent === "save") {
    for (const id of form.getAll("itemId").map(String)) {
      if (form.get(`remove_${id}`) !== null) {
        await prisma.buylistHotlistItem.deleteMany({ where: { id, shop } });
        continue;
      }
      await prisma.buylistHotlistItem.updateMany({
        where: { id, shop },
        data: {
          bonusPct: optNum(form.get(`bonus_${id}`)),
          fixedCash: optNum(form.get(`fixed_${id}`)),
          maxQty: optNum(form.get(`max_${id}`)),
          note: String(form.get(`note_${id}`) ?? "").trim() || null,
        },
      });
    }
    return { notice: "Saved." };
  }
  return { notice: null };
};

const off = (b: boolean) => (b ? { disabled: true } : {});

export default function Hotlist() {
  const data = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const busy = useNavigation().state === "submitting";

  const add = (cardId: number) => {
    const el = document.getElementById("add-form") as HTMLFormElement | null;
    if (!el) return;
    el.querySelector<HTMLInputElement>("input[name=cardId]")!.value = String(cardId);
    el.requestSubmit();
  };

  return (
    <s-page heading="Hot list" inlineSize="large">
      <s-link slot="breadcrumb-actions" href="/app/buylist">
        Buylist
      </s-link>
      {result?.notice && <s-banner tone="success">{result.notice}</s-banner>}
      <s-section>
        <s-paragraph>
          Cards you want most. They are marked HOT for customers, get a bonus on top of the normal offer (or a fixed NM cash offer), and still show when their line is hidden or set to “hot list
          only”.
        </s-paragraph>
      </s-section>

      <s-section heading="Add cards">
        <Form method="get">
          <s-grid gridTemplateColumns="1fr auto" gap="base" alignItems="end">
            <s-search-field label="Card name or number" name="q" value={data.q} />
            <s-button type="submit">Search</s-button>
          </s-grid>
        </Form>
        {data.found.length > 0 && (
          <Form method="post" id="add-form">
            <input type="hidden" name="intent" value="add" />
            <input type="hidden" name="cardId" value="" />
            <s-table>
              <s-table-header-row>
                <s-table-header listSlot="primary">Card</s-table-header>
                <s-table-header>Version</s-table-header>
                <s-table-header>Bonus (%)</s-table-header>
                <s-table-header></s-table-header>
              </s-table-header-row>
              <s-table-body>
                {data.found.map((c) => (
                  <s-table-row key={c.id}>
                    <s-table-cell>{c.label}</s-table-cell>
                    <s-table-cell>
                      <s-select label="Version" labelAccessibilityVisibility="exclusive" name={`finish_${c.id}`} value="">
                        <s-option value="">All versions</s-option>
                        {c.finishes.map((f) => (
                          <s-option key={f.value} value={f.value}>
                            {f.label}
                          </s-option>
                        ))}
                      </s-select>
                    </s-table-cell>
                    <s-table-cell>
                      <s-number-field label="Bonus" labelAccessibilityVisibility="exclusive" name={`bonus_${c.id}`} value="10" />
                    </s-table-cell>
                    <s-table-cell>
                      <s-button {...off(busy)} onClick={() => add(c.id)}>
                        Add
                      </s-button>
                    </s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
          </Form>
        )}
      </s-section>

      <Form method="post">
        <input type="hidden" name="intent" value="save" />
        <s-section heading={`${data.items.length} cards on the hot list`} padding="none">
          <s-table>
            <s-table-header-row>
              <s-table-header listSlot="primary">Card</s-table-header>
              <s-table-header>Version</s-table-header>
              <s-table-header>Bonus (%)</s-table-header>
              <s-table-header>Fixed NM cash</s-table-header>
              <s-table-header>Most copies</s-table-header>
              <s-table-header>Note</s-table-header>
              <s-table-header>Remove</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {data.items.map((i) => (
                <s-table-row key={i.id}>
                  <s-table-cell>
                    <input type="hidden" name="itemId" value={i.id} />
                    {i.card}
                  </s-table-cell>
                  <s-table-cell>{i.finish}</s-table-cell>
                  <s-table-cell>
                    <s-number-field label="Bonus" labelAccessibilityVisibility="exclusive" name={`bonus_${i.id}`} value={i.bonusPct} />
                  </s-table-cell>
                  <s-table-cell>
                    <s-number-field label="Fixed cash" labelAccessibilityVisibility="exclusive" name={`fixed_${i.id}`} value={i.fixedCash} step={0.01} />
                  </s-table-cell>
                  <s-table-cell>
                    <s-number-field label="Most copies" labelAccessibilityVisibility="exclusive" name={`max_${i.id}`} value={i.maxQty} />
                  </s-table-cell>
                  <s-table-cell>
                    <s-text-field label="Note" labelAccessibilityVisibility="exclusive" name={`note_${i.id}`} value={i.note} />
                  </s-table-cell>
                  <s-table-cell>
                    <s-checkbox accessibilityLabel="Remove" name={`remove_${i.id}`} />
                  </s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        </s-section>
        {data.items.length > 0 && (
          <s-section>
            <s-button type="submit" variant="primary" {...off(busy)}>
              Save
            </s-button>
          </s-section>
        )}
      </Form>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);

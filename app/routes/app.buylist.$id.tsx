import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, useActionData, useLoaderData, useNavigation } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import { requireAdmin } from "../lib/admin.server";
import { getBuylistSettings } from "../lib/buylist/buylist.server";
import { trackingUrl } from "../lib/buylist/email.server";
import { lineTotal, submissionSummary } from "../lib/buylist/offers";
import {
  addNote,
  addToInventory,
  changePayment,
  editItems,
  getSubmission,
  payout,
  resolvePaying,
  transition,
} from "../lib/buylist/submissions.server";
import { CONDITIONS, finishLabel } from "../lib/catalog/templates";
import { STATUS_LABELS } from "../lib/buylist/settings";
import { formatDateTime, formatMoney } from "../lib/format";

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { shop } = await requireAdmin(request);
  const s = await getSubmission(shop, params.id!);
  const [settings, locations] = await Promise.all([
    getBuylistSettings(shop),
    prisma.location.findMany({ where: { shop, isActive: true }, orderBy: { name: "asc" } }),
  ]);
  const handle = shop.replace(".myshopify.com", "");
  return {
    s: {
      id: s.id,
      number: s.number,
      status: s.status,
      customerName: s.customerName,
      customerEmail: s.customerEmail,
      customerPhone: s.customerPhone,
      customerUrl: s.customerId ? `https://admin.shopify.com/store/${handle}/customers/${s.customerId.split("/").pop()}` : null,
      paymentTypeId: s.paymentTypeId,
      paymentLabel: s.paymentLabel,
      paymentKind: s.paymentKind,
      paymentDetail: s.paymentDetail,
      dropOffLabel: s.dropOffLabel,
      agreementName: s.agreementName,
      agreedAt: s.agreedAt,
      customerNotes: s.customerNotes,
      staffNotes: s.staffNotes,
      cashTotal: Number(s.cashTotal),
      creditShare: s.creditShare,
      split: submissionSummary(s),
      creditTotal: Number(s.creditTotal),
      paidAmount: s.paidAmount === null ? null : Number(s.paidAmount),
      payout: s.payout as Record<string, unknown> | null,
      inventoryAdded: s.inventoryAdded,
      createdAt: s.createdAt,
      trackingUrl: trackingUrl(shop, s.token),
      items: s.items.map((i) => ({
        id: i.id,
        name: i.name,
        setName: i.setName,
        number: i.number,
        imageUrl: i.imageUrl,
        finish: finishLabel(i.finish) || "Normal",
        condition: i.condition,
        quantity: i.quantity,
        acceptedQty: i.acceptedQty ?? i.quantity,
        cashOffer: Number(i.cashOffer),
        creditOffer: Number(i.creditOffer),
        retailPrice: i.retailPrice === null ? null : Number(i.retailPrice),
        total: lineTotal({ cashOffer: Number(i.cashOffer), creditOffer: Number(i.creditOffer), quantity: i.quantity, acceptedQty: i.acceptedQty }, s.paymentKind),
      })),
      events: s.events.map((e) => ({ id: e.id, actor: e.actor, type: e.type, message: e.message, createdAt: e.createdAt })),
    },
    paymentTypes: settings.paymentTypes.map((p) => ({ id: p.id, label: p.label, kind: p.kind })),
    locations: locations.map((l) => ({ id: l.id, name: l.name })),
  };
};

const num = (v: FormDataEntryValue | null) => Number(String(v ?? "").replace(",", ".").trim());

export const action = async ({ request, params }: ActionFunctionArgs) => {
  const { shop, actor, admin } = await requireAdmin(request);
  const who = actor ?? "staff";
  const id = params.id!;
  const form = await request.formData();
  const intent = String(form.get("intent"));
  try {
    if (intent === "edit") {
      const ids = form.getAll("itemId").map(String);
      const n = await editItems(
        shop,
        id,
        ids.map((itemId) => ({
          id: itemId,
          acceptedQty: num(form.get(`qty_${itemId}`)),
          condition: String(form.get(`cond_${itemId}`) ?? ""),
          cashOffer: num(form.get(`cash_${itemId}`)),
          creditOffer: num(form.get(`credit_${itemId}`)),
        })),
        who,
      );
      return { notice: n ? `Saved ${n} changes. Totals updated.` : "Nothing changed." };
    }
    if (["approve", "reject", "receive", "cancel", "reopen"].includes(intent)) {
      const note = form.get("staffNotes");
      await transition(admin, shop, id, intent, who, note === null ? undefined : String(note));
      return { notice: "Done." };
    }
    if (intent === "payment") {
      const share = Number(form.get("creditShare") ?? 100);
      await changePayment(shop, id, String(form.get("paymentTypeId")), String(form.get("paymentDetail") ?? ""), who, share > 0 && share < 100 ? share : null);
      return { notice: "Payment type changed." };
    }
    if (intent === "pay") {
      const amount = num(form.get("amount"));
      const cashAmount = form.get("cashAmount") === null ? undefined : num(form.get("cashAmount"));
      await payout(admin, shop, id, { amount, cashAmount, method: String(form.get("method") ?? ""), reference: String(form.get("reference") ?? ""), notifyCustomer: form.get("notifyCustomer") !== null }, who);
      return { notice: `Paid ${formatMoney(amount + (cashAmount ?? 0))}.` };
    }
    if (intent === "paidYes" || intent === "paidNo") {
      await resolvePaying(admin, shop, id, intent === "paidYes", who);
      return { notice: intent === "paidYes" ? "Marked as paid." : "Released: you can pay again." };
    }
    if (intent === "inventory") {
      const r = await addToInventory(admin, shop, id, String(form.get("locationId")), who);
      return {
        notice: `Added ${r.added} cards to inventory${r.created ? `, created ${r.created} new products` : ""}.`,
        warning: r.skipped.length ? `Not added (no product could be made for them): ${r.skipped.join(", ")}` : null,
      };
    }
    if (intent === "note") {
      await addNote(shop, id, String(form.get("staffNotes") ?? "").trim(), who);
      return { notice: "Note saved." };
    }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
  return { error: "Unknown action" };
};

const off = (b: boolean) => (b ? { disabled: true } : {});
const on = (b: boolean) => (b ? { checked: true } : {});
const TONE: Record<string, "success" | "warning" | "critical" | "neutral" | "info"> = {
  SUBMITTED: "warning",
  APPROVED: "info",
  RECEIVED: "info",
  PAYING: "warning",
  COMPLETED: "success",
  REJECTED: "critical",
};

export default function Submission() {
  const { s, paymentTypes, locations } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const busy = useNavigation().state === "submitting";
  const editable = ["SUBMITTED", "APPROVED", "RECEIVED"].includes(s.status);
  const payable = ["APPROVED", "RECEIVED"].includes(s.status);
  const total = s.split.split ? s.split.credit : s.paymentKind === "CREDIT" ? s.creditTotal : s.cashTotal;

  const submitIntent = (formId: string, intent: string) => {
    const el = document.getElementById(formId) as HTMLFormElement | null;
    const input = el?.querySelector<HTMLInputElement>("input[name=intent]");
    if (!el || !input) return;
    input.value = intent;
    el.requestSubmit();
  };

  return (
    <s-page heading={`Trade-in #${s.number}`} inlineSize="large">
      <s-link slot="breadcrumb-actions" href="/app/buylist">
        Buylist
      </s-link>
      {result && "notice" in result && <s-banner tone="success">{result.notice}</s-banner>}
      {result && "warning" in result && result.warning && <s-banner tone="warning">{result.warning}</s-banner>}
      {result && "error" in result && <s-banner tone="critical">{result.error}</s-banner>}
      {s.status === "PAYING" && (
        <s-banner tone="warning" heading="Check the payout">
          <s-paragraph>
            We couldn’t confirm whether the store credit was issued. Open the customer in Shopify and look at their store credit. Then tell us what happened. Nothing is retried automatically, so
            the customer can’t be paid twice.
          </s-paragraph>
          {s.customerUrl && (
            <s-link href={s.customerUrl} target="_blank">
              Open the customer
            </s-link>
          )}
          <Form method="post">
            <input type="hidden" name="intent" value="paidYes" />
            <s-stack direction="inline" gap="base">
              <s-button type="submit" variant="primary" {...off(busy)}>
                It was paid
              </s-button>
            </s-stack>
          </Form>
          <Form method="post">
            <input type="hidden" name="intent" value="paidNo" />
            <s-button type="submit" {...off(busy)}>
              It wasn’t paid
            </s-button>
          </Form>
        </s-banner>
      )}

      <s-section heading="Summary">
        <s-grid gridTemplateColumns="1fr 1fr 1fr" gap="base">
          <s-stack direction="block" gap="small-200">
            <s-text type="strong">Status</s-text>
            <s-badge tone={TONE[s.status] ?? "neutral"}>{STATUS_LABELS[s.status] ?? s.status}</s-badge>
            <s-text color="subdued">Submitted {formatDateTime(s.createdAt)}</s-text>
            <s-link href={s.trackingUrl} target="_blank">
              Customer’s tracking page
            </s-link>
          </s-stack>
          <s-stack direction="block" gap="small-200">
            <s-text type="strong">Customer</s-text>
            <s-text>{s.customerName}</s-text>
            <s-text>{s.customerEmail}</s-text>
            {s.customerPhone && <s-text>{s.customerPhone}</s-text>}
            {s.customerUrl && (
              <s-link href={s.customerUrl} target="_blank">
                Shopify customer
              </s-link>
            )}
          </s-stack>
          <s-stack direction="block" gap="small-200">
            <s-text type="strong">Payment</s-text>
            <s-text>
              {s.split.label}: {formatMoney(s.split.total)}
            </s-text>
            <s-text color="subdued">
              Cash {formatMoney(s.cashTotal)} · Credit {formatMoney(s.creditTotal)}
            </s-text>
            {s.paymentDetail && <s-text>{s.paymentDetail}</s-text>}
            {s.dropOffLabel && <s-text>Drop-off: {s.dropOffLabel}</s-text>}
            {s.paidAmount !== null && <s-text type="strong">Paid {formatMoney(s.paidAmount)}</s-text>}
          </s-stack>
        </s-grid>
        {s.customerNotes && (
          <s-box padding="base" background="subdued" borderRadius="base">
            <s-text type="strong">Customer’s note: </s-text>
            <s-text>{s.customerNotes}</s-text>
          </s-box>
        )}
        {s.agreementName && (
          <s-text color="subdued">
            Agreement signed “{s.agreementName}” on {formatDateTime(s.agreedAt)}
          </s-text>
        )}
      </s-section>

      <Form method="post" id="items-form" key={JSON.stringify(s.items)}>
        <input type="hidden" name="intent" value="edit" />
        <s-section heading={`Cards (${s.items.reduce((n, i) => n + i.quantity, 0)})`} padding="none">
          <s-table>
            <s-table-header-row>
              <s-table-header listSlot="primary">Card</s-table-header>
              <s-table-header>Condition</s-table-header>
              <s-table-header format="numeric">Sent</s-table-header>
              <s-table-header format="numeric">Accepted</s-table-header>
              <s-table-header format="numeric">Cash each</s-table-header>
              <s-table-header format="numeric">Credit each</s-table-header>
              <s-table-header format="numeric">Our price</s-table-header>
              <s-table-header format="numeric">Line total</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {s.items.map((i) => (
                <s-table-row key={i.id}>
                  <s-table-cell>
                    <input type="hidden" name="itemId" value={i.id} />
                    <s-stack direction="inline" gap="small-200" alignItems="center">
                      {i.imageUrl && <s-thumbnail src={i.imageUrl} alt={i.name} size="small" />}
                      <s-stack direction="block">
                        <s-text type="strong">{i.name}</s-text>
                        <s-text color="subdued">
                          {i.setName}
                          {i.number ? ` · ${i.number}` : ""} · {i.finish}
                        </s-text>
                      </s-stack>
                    </s-stack>
                  </s-table-cell>
                  <s-table-cell>
                    {i.condition && editable ? (
                      <s-select label="Condition" labelAccessibilityVisibility="exclusive" name={`cond_${i.id}`} value={i.condition}>
                        {CONDITIONS.map((c) => (
                          <s-option key={c} value={c}>
                            {c}
                          </s-option>
                        ))}
                      </s-select>
                    ) : (
                      <>
                        <input type="hidden" name={`cond_${i.id}`} value={i.condition} />
                        {i.condition || "Sealed"}
                      </>
                    )}
                  </s-table-cell>
                  <s-table-cell>{i.quantity}</s-table-cell>
                  <s-table-cell>
                    {editable ? (
                      <s-number-field label="Accepted" labelAccessibilityVisibility="exclusive" name={`qty_${i.id}`} value={String(i.acceptedQty)} min={0} max={i.quantity} />
                    ) : (
                      i.acceptedQty
                    )}
                  </s-table-cell>
                  <s-table-cell>
                    {editable ? (
                      <s-number-field label="Cash" labelAccessibilityVisibility="exclusive" name={`cash_${i.id}`} value={i.cashOffer.toFixed(2)} step={0.01} min={0} />
                    ) : (
                      formatMoney(i.cashOffer)
                    )}
                  </s-table-cell>
                  <s-table-cell>
                    {editable ? (
                      <s-number-field label="Credit" labelAccessibilityVisibility="exclusive" name={`credit_${i.id}`} value={i.creditOffer.toFixed(2)} step={0.01} min={0} />
                    ) : (
                      formatMoney(i.creditOffer)
                    )}
                  </s-table-cell>
                  <s-table-cell>{formatMoney(i.retailPrice)}</s-table-cell>
                  <s-table-cell>{formatMoney(i.total)}</s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        </s-section>
        {editable && (
          <s-section>
            <s-stack direction="inline" gap="base" alignItems="center">
              <s-button type="submit" {...off(busy)}>
                Save card changes
              </s-button>
              <s-text color="subdued">Changing the condition doesn’t change the offer: adjust the price too. Set “Accepted” to 0 for a card you don’t take.</s-text>
            </s-stack>
          </s-section>
        )}
      </Form>

      <s-section heading="Next step">
        <s-stack direction="block" gap="base">
          {(editable || s.status === "REJECTED" || s.status === "CANCELLED") && (
            <Form method="post" id="status-form">
              <input type="hidden" name="intent" value="approve" />
              <s-stack direction="block" gap="base">
                <s-text-area label="Message for the customer (included in the email)" name="staffNotes" value={s.staffNotes ?? ""} rows={2} />
                <s-stack direction="inline" gap="base">
                  {s.status === "SUBMITTED" && (
                    <s-button variant="primary" {...off(busy)} onClick={() => submitIntent("status-form", "approve")}>
                      Approve
                    </s-button>
                  )}
                  {["SUBMITTED", "APPROVED"].includes(s.status) && (
                    <s-button {...off(busy)} onClick={() => submitIntent("status-form", "receive")}>
                      Cards received
                    </s-button>
                  )}
                  {editable && (
                    <s-button tone="critical" {...off(busy)} onClick={() => submitIntent("status-form", "reject")}>
                      Reject
                    </s-button>
                  )}
                  {editable && (
                    <s-button variant="tertiary" {...off(busy)} onClick={() => submitIntent("status-form", "cancel")}>
                      Cancel (no email)
                    </s-button>
                  )}
                  {(s.status === "REJECTED" || s.status === "CANCELLED") && (
                    <s-button {...off(busy)} onClick={() => submitIntent("status-form", "reopen")}>
                      Reopen
                    </s-button>
                  )}
                  <s-button variant="tertiary" {...off(busy)} onClick={() => submitIntent("status-form", "note")}>
                    Save message only
                  </s-button>
                </s-stack>
              </s-stack>
            </Form>
          )}

          {payable && (
            <s-box padding="base" border="base" borderRadius="base">
              <Form method="post">
                <input type="hidden" name="intent" value="pay" />
                <s-stack direction="block" gap="base">
                  <s-text type="strong">Pay the customer</s-text>
                  {s.paymentKind === "CREDIT" ? (
                    <s-paragraph>
                      Adds Shopify store credit to the customer account for {s.customerEmail}
                      {s.customerUrl ? "" : " (created if it doesn’t exist)"}. They can spend it online and at the POS.
                    </s-paragraph>
                  ) : (
                    <s-paragraph>Pay the customer yourself, then record it here.</s-paragraph>
                  )}
                  <s-grid gridTemplateColumns="1fr 1fr 1fr" gap="base">
                    <s-number-field label={s.split.split ? "Store credit (CAD)" : "Amount (CAD)"} name="amount" value={total.toFixed(2)} step={0.01} min={0} />
                    {s.split.split && <s-number-field label="Cash part, paid by you (CAD)" name="cashAmount" value={s.split.cash.toFixed(2)} step={0.01} min={0} />}
                    {(s.paymentKind !== "CREDIT" || s.split.split) && <s-text-field label="Paid by" name="method" value={s.split.split ? "Cash" : s.paymentLabel} />}
                    {(s.paymentKind !== "CREDIT" || s.split.split) && <s-text-field label="Reference (optional)" name="reference" />}
                    {s.paymentKind === "CREDIT" && <s-checkbox label="Shopify also emails the customer about the credit" name="notifyCustomer" {...on(true)} />}
                  </s-grid>
                  <s-button type="submit" variant="primary" {...off(busy)}>
                    {s.split.split ? "Issue store credit and record the cash" : s.paymentKind === "CREDIT" ? "Issue store credit" : "Record payment"}
                  </s-button>
                </s-stack>
              </Form>
            </s-box>
          )}

          {editable && (
            <Form method="post">
              <input type="hidden" name="intent" value="payment" />
              <s-grid gridTemplateColumns="1fr 1fr 2fr auto" gap="base" alignItems="end">
                <s-select label="Change the payment type" name="paymentTypeId" value={s.paymentTypeId}>
                  {paymentTypes.map((p) => (
                    <s-option key={p.id} value={p.id}>
                      {p.label}
                    </s-option>
                  ))}
                </s-select>
                <s-number-field label="% in store credit" name="creditShare" value={String(s.creditShare ?? 100)} min={1} max={100} details="Credit types only. Below 100 = the rest in cash." />
                <s-text-field label="Payment detail" name="paymentDetail" value={s.paymentDetail ?? ""} />
                <s-button type="submit" {...off(busy)}>
                  Change
                </s-button>
              </s-grid>
            </Form>
          )}

          {["RECEIVED", "COMPLETED"].includes(s.status) && !s.inventoryAdded && (
            <s-box padding="base" border="base" borderRadius="base">
              <Form method="post">
                <input type="hidden" name="intent" value="inventory" />
                <s-stack direction="block" gap="base">
                  <s-text type="strong">Add the accepted cards to inventory</s-text>
                  <s-paragraph>
                    Adds each accepted card to the matching product’s stock. Cards you don’t sell yet get a new product from your catalog template (never a duplicate). Can only be done once.
                  </s-paragraph>
                  <s-grid gridTemplateColumns="1fr auto" gap="base" alignItems="end">
                    <s-select label="Location" name="locationId">
                      {locations.map((l) => (
                        <s-option key={l.id} value={l.id}>
                          {l.name}
                        </s-option>
                      ))}
                    </s-select>
                    <s-button type="submit" {...off(busy || !locations.length)}>
                      Add to inventory
                    </s-button>
                  </s-grid>
                </s-stack>
              </Form>
            </s-box>
          )}
          {s.inventoryAdded && <s-badge tone="success">Added to inventory</s-badge>}
        </s-stack>
      </s-section>

      <s-section heading="History">
        <s-stack direction="block" gap="small-200">
          {s.events.map((e) => (
            <s-text key={e.id}>
              <s-text color="subdued">{formatDateTime(e.createdAt)}</s-text> · {e.message}
              <s-text color="subdued"> ({e.actor})</s-text>
            </s-text>
          ))}
        </s-stack>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);

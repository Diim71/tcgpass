import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, useActionData, useLoaderData, useNavigation } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import { requireAdmin } from "../lib/admin.server";
import { logActivity } from "../lib/activity.server";
import { getBuylistSettings } from "../lib/buylist/buylist.server";
import {
  EMAIL_EVENTS,
  EMAIL_PLACEHOLDERS,
  fillTemplate,
  type BuylistSettingsData,
  type DropOffOption,
  type PaymentKind,
  type PaymentType,
} from "../lib/buylist/settings";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop } = await requireAdmin(request);
  return {
    settings: await getBuylistSettings(shop),
    emailReady: !!(process.env.RESEND_API_KEY && process.env.BUYLIST_FROM_EMAIL),
  };
};

const optNum = (v: FormDataEntryValue | null) => {
  const s = String(v ?? "").trim().replace(",", ".");
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};
const text = (v: FormDataEntryValue | null) => String(v ?? "").trim();
const slug = (v: string, i: number) => v.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || `option-${i}`;

function readSettings(form: FormData, current: BuylistSettingsData) {
  const errors: string[] = [];
  const paymentTypes: PaymentType[] = [];
  const ptCount = Number(form.get("ptCount") ?? 0);
  const defaultPt = text(form.get("ptDefault"));
  for (let i = 0; i < ptCount; i++) {
    const g = (k: string) => form.get(`pt_${i}_${k}`);
    if (g("remove") !== null) continue;
    const label = text(g("label"));
    if (!label) continue; // the empty "new" row
    const id = text(g("id")) || slug(label, i);
    paymentTypes.push({
      id: paymentTypes.some((p) => p.id === id) ? `${id}-${i}` : id,
      label,
      kind: (["CREDIT", "CASH", "OTHER"].includes(text(g("kind"))) ? text(g("kind")) : "CASH") as PaymentKind,
      description: text(g("description")),
      min: optNum(g("min")),
      max: optNum(g("max")),
      customerField: text(g("customerField")),
      isDefault: false,
      enabled: g("enabled") !== null,
    });
  }
  if (!paymentTypes.some((p) => p.enabled)) errors.push("Keep at least one payment type turned on.");
  const def = paymentTypes.find((p) => p.id === defaultPt && p.enabled) ?? paymentTypes.find((p) => p.enabled);
  if (def) def.isDefault = true;

  const dropOffOptions: DropOffOption[] = [];
  const doCount = Number(form.get("doCount") ?? 0);
  for (let i = 0; i < doCount; i++) {
    const g = (k: string) => form.get(`do_${i}_${k}`);
    if (g("remove") !== null) continue;
    const label = text(g("label"));
    if (!label) continue;
    dropOffOptions.push({ id: text(g("id")) || slug(label, i), label, description: text(g("description")), enabled: g("enabled") !== null });
  }

  const emails = { ...current.emails };
  for (const ev of EMAIL_EVENTS) {
    emails[ev] = {
      enabled: form.get(`email_${ev}_enabled`) !== null,
      subject: text(form.get(`email_${ev}_subject`)) || current.emails[ev].subject,
      body: String(form.get(`email_${ev}_body`) ?? "").replace(/\r\n/g, "\n").trim() || current.emails[ev].body,
    };
  }

  const notifyEmail = text(form.get("notifyEmail"));
  if (notifyEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(notifyEmail)) errors.push("The notification email isn't valid.");
  const settings: BuylistSettingsData = {
    open: form.get("open") !== null,
    title: text(form.get("title")) || current.title,
    intro: text(form.get("intro")),
    closedMessage: text(form.get("closedMessage")) || current.closedMessage,
    creditBonusPct: Math.max(0, Math.min(200, optNum(form.get("creditBonusPct")) ?? 0)),
    maxQtyPerCard: Math.max(0, Math.round(optNum(form.get("maxQtyPerCard")) ?? 0)),
    minSubmissionTotal: Math.max(0, optNum(form.get("minSubmissionTotal")) ?? 0),
    cartSort: (["ADDED", "NAME", "SET", "VALUE"].includes(text(form.get("cartSort"))) ? text(form.get("cartSort")) : "ADDED") as BuylistSettingsData["cartSort"],
    agreementText: text(form.get("agreementText")),
    requireSignature: form.get("requireSignature") !== null,
    paymentTypes,
    dropOffOptions,
    emails,
    notifyEmail,
    allowSplit: form.get("allowSplit") !== null,
    splitOptions: String(form.get("splitOptions") ?? "")
      .split(/[,\s]+/)
      .map((x) => Math.round(Number(x)))
      .filter((x) => x > 0 && x < 100)
      .sort((a, b) => a - b),
    requestsEnabled: form.get("requestsEnabled") !== null,
    decklistEnabled: form.get("decklistEnabled") !== null,
    recordCost: form.get("recordCost") !== null,
  };
  return { settings, errors };
}

const SAMPLE = {
  customerName: "Alex Tremblay",
  number: "1042",
  status: "APPROVED",
  cashTotal: "40.00 $",
  creditTotal: "50.00 $",
  total: "50.00 $",
  paymentType: "Store credit",
  dropOff: "Drop off in store",
  items: "2 × Pikachu (58/102), Base Set, NM: 10.00 $\n1 × Charizard (4/102), Base Set, Holofoil, LP: 40.00 $",
  trackingUrl: "https://…/s/abc123",
  storeName: "Your store",
  staffNotes: "Thanks for coming in!",
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, actor } = await requireAdmin(request);
  const form = await request.formData();
  const current = await getBuylistSettings(shop);
  const { settings, errors } = readSettings(form, current);
  if (String(form.get("intent")) === "preview") {
    const ev = String(form.get("previewEvent")) as (typeof EMAIL_EVENTS)[number];
    const t = settings.emails[ev] ?? current.emails.SUBMITTED;
    return { errors: null, notice: null, settings, preview: { subject: fillTemplate(t.subject, SAMPLE), body: fillTemplate(t.body, SAMPLE) } };
  }
  if (errors.length) return { errors, notice: null, settings, preview: null };
  await prisma.buylistSettings.upsert({ where: { shop }, create: { shop, settings: settings as object }, update: { settings: settings as object } });
  await logActivity(shop, actor, "buylist.settings_saved", `Saved buylist settings (${settings.open ? "open" : "closed"})`, settings as object);
  return { errors: null, notice: "Saved.", settings, preview: null };
};

const off = (b: boolean) => (b ? { disabled: true } : {});
const on = (b: boolean) => (b ? { checked: true } : {});
const str = (v: number | null | undefined) => (v === null || v === undefined ? "" : String(v));
const EVENT_NAMES: Record<string, string> = {
  SUBMITTED: "Submission received",
  APPROVED: "Approved",
  REJECTED: "Rejected",
  RECEIVED: "Cards received",
  COMPLETED: "Paid",
};

export default function BuylistSettings() {
  const data = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const busy = useNavigation().state === "submitting";
  const s = result?.settings ?? data.settings;
  const pts: (PaymentType | null)[] = [...s.paymentTypes, null];
  const dos: (DropOffOption | null)[] = [...s.dropOffOptions, null];

  const preview = (ev: string) => {
    const el = document.getElementById("buylist-settings") as HTMLFormElement | null;
    if (!el) return;
    el.querySelector<HTMLInputElement>("input[name=intent]")!.value = "preview";
    el.querySelector<HTMLInputElement>("input[name=previewEvent]")!.value = ev;
    el.requestSubmit();
    el.querySelector<HTMLInputElement>("input[name=intent]")!.value = "save";
  };

  return (
    <s-page heading="Buylist settings" inlineSize="large">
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

      <Form method="post" id="buylist-settings" key={JSON.stringify(s) + String(result?.notice ?? "")}>
        <input type="hidden" name="intent" value="save" />
        <input type="hidden" name="previewEvent" value="" />
        <input type="hidden" name="ptCount" value={pts.length} />
        <input type="hidden" name="doCount" value={dos.length} />

        <s-section heading="General">
          <s-stack direction="block" gap="base">
            <s-checkbox label="The buylist is open to customers" name="open" {...on(s.open)} />
            <s-text-field label="Page title" name="title" value={s.title} />
            <s-text-area label="Introduction" name="intro" value={s.intro} rows={3} />
            <s-text-field label="Message when closed" name="closedMessage" value={s.closedMessage} />
            <s-grid gridTemplateColumns="1fr 1fr 1fr 1fr" gap="base">
              <s-number-field label="Store credit bonus (%)" name="creditBonusPct" value={String(s.creditBonusPct)} min={0} details="Credit pays this much more than cash. A product line can override it." />
              <s-number-field label="Most copies per card" name="maxQtyPerCard" value={String(s.maxQtyPerCard)} min={0} details="0 = no limit" />
              <s-number-field label="Minimum trade-in (CAD)" name="minSubmissionTotal" value={String(s.minSubmissionTotal)} min={0} step={0.01} details="Cash total. 0 = none" />
              <s-select label="Sort the customer's list by" name="cartSort" value={s.cartSort}>
                <s-option value="ADDED">Order added</s-option>
                <s-option value="NAME">Card name</s-option>
                <s-option value="SET">Set</s-option>
                <s-option value="VALUE">Value</s-option>
              </s-select>
            </s-grid>
          </s-stack>
        </s-section>

        <s-section heading="Customer options">
          <s-stack direction="block" gap="base">
            <s-checkbox
              label="Let customers split store credit and cash"
              name="allowSplit"
              {...on(s.allowSplit)}
              details="A customer who picks store credit can take part of the value in cash, e.g. 50% credit and 50% cash."
            />
            <s-text-field label="Store credit shares offered (%)" name="splitOptions" value={s.splitOptions.join(", ")} details="e.g. 25, 50, 75" />
            <s-checkbox label="Decklist builder: paste a list of cards and get an offer for all of them" name="decklistEnabled" {...on(s.decklistEnabled)} />
            <s-checkbox label="“Can’t find your card?” request form" name="requestsEnabled" {...on(s.requestsEnabled)} details="Requests show up on the Buylist page." />
            <s-checkbox label="Record the cost of cards bought (COGS)" name="recordCost" {...on(s.recordCost)} details="When cards are added to inventory, the Shopify cost of each item becomes the average of what you paid for the copies in stock and the new ones. Store credit counts at its face value." />
          </s-stack>
        </s-section>

        <s-section heading="Agreement">
          <s-stack direction="block" gap="base">
            <s-text-area label="Text the customer must accept" name="agreementText" value={s.agreementText} rows={4} />
            <s-checkbox label="Ask the customer to sign by typing their full name" name="requireSignature" {...on(s.requireSignature)} />
          </s-stack>
        </s-section>

        <s-section heading="Payment types">
          <s-stack direction="block" gap="base">
            <s-paragraph>
              “Store credit” payment types pay the credit offer into the customer’s Shopify store credit. The others pay the cash offer, and you record how you paid. “Ask the customer for” adds a field at
              checkout, e.g. “Interac e-Transfer email”.
            </s-paragraph>
            {pts.map((p, i) => (
              <s-box key={p?.id ?? "new"} padding="base" border="base" borderRadius="base">
                <input type="hidden" name={`pt_${i}_id`} value={p?.id ?? ""} />
                <s-stack direction="block" gap="small-200">
                  <s-grid gridTemplateColumns="2fr 1fr 1fr 1fr" gap="base" alignItems="end">
                    <s-text-field label={p ? "Name" : "Add a payment type"} name={`pt_${i}_label`} value={p?.label ?? ""} placeholder="e.g. Interac e-Transfer" />
                    <s-select label="Pays" name={`pt_${i}_kind`} value={p?.kind ?? "CASH"}>
                      <s-option value="CREDIT">Store credit offer</s-option>
                      <s-option value="CASH">Cash offer</s-option>
                      <s-option value="OTHER">Cash offer (other method)</s-option>
                    </s-select>
                    <s-number-field label="Minimum (CAD)" name={`pt_${i}_min`} value={str(p?.min)} step={0.01} />
                    <s-number-field label="Maximum (CAD)" name={`pt_${i}_max`} value={str(p?.max)} step={0.01} />
                  </s-grid>
                  <s-grid gridTemplateColumns="2fr 1fr" gap="base">
                    <s-text-field label="Description for customers" name={`pt_${i}_description`} value={p?.description ?? ""} />
                    <s-text-field label="Ask the customer for" name={`pt_${i}_customerField`} value={p?.customerField ?? ""} />
                  </s-grid>
                  <s-stack direction="inline" gap="large">
                    <s-checkbox label="On" name={`pt_${i}_enabled`} {...on(p ? p.enabled : true)} />
                    {p && (
                      <s-stack direction="inline" gap="small-200" alignItems="center">
                        <input type="radio" name="ptDefault" value={p.id} defaultChecked={p.isDefault} id={`ptdef-${i}`} />
                        <label htmlFor={`ptdef-${i}`}>Chosen by default</label>
                      </s-stack>
                    )}
                    {p && <s-checkbox label="Remove" name={`pt_${i}_remove`} />}
                  </s-stack>
                </s-stack>
              </s-box>
            ))}
          </s-stack>
        </s-section>

        <s-section heading="Drop-off options">
          <s-stack direction="block" gap="base">
            {dos.map((d, i) => (
              <s-grid key={d?.id ?? "new"} gridTemplateColumns="1fr 2fr auto auto" gap="base" alignItems="end">
                <input type="hidden" name={`do_${i}_id`} value={d?.id ?? ""} />
                <s-text-field label={d ? "Option" : "Add an option"} name={`do_${i}_label`} value={d?.label ?? ""} />
                <s-text-field label="Description" name={`do_${i}_description`} value={d?.description ?? ""} />
                <s-checkbox label="On" name={`do_${i}_enabled`} {...on(d ? d.enabled : true)} />
                {d ? <s-checkbox label="Remove" name={`do_${i}_remove`} /> : <span />}
              </s-grid>
            ))}
          </s-stack>
        </s-section>

        <s-section heading="Emails">
          <s-stack direction="block" gap="base">
            {!data.emailReady && (
              <s-banner tone="warning">
                Emails aren’t being sent yet: add RESEND_API_KEY and BUYLIST_FROM_EMAIL on Render (free Resend account). Until then each email is listed as “not sent” in the trade-in’s history.
              </s-banner>
            )}
            <s-text-field label="Notify this address when a trade-in comes in" name="notifyEmail" value={s.notifyEmail} />
            <s-text color="subdued">Placeholders: {EMAIL_PLACEHOLDERS.map((p) => `{${p}}`).join(" ")}</s-text>
            {EMAIL_EVENTS.map((ev) => (
              <s-box key={ev} padding="base" border="base" borderRadius="base">
                <s-stack direction="block" gap="small-200">
                  <s-checkbox label={`Send “${EVENT_NAMES[ev]}”`} name={`email_${ev}_enabled`} {...on(s.emails[ev].enabled)} />
                  <s-text-field label="Subject" name={`email_${ev}_subject`} value={s.emails[ev].subject} />
                  <s-text-area label="Message" name={`email_${ev}_body`} value={s.emails[ev].body} rows={6} />
                  <s-button variant="tertiary" {...off(busy)} onClick={() => preview(ev)}>
                    Preview
                  </s-button>
                </s-stack>
              </s-box>
            ))}
          </s-stack>
        </s-section>

        {result?.preview && (
          <s-section heading="Email preview (sample trade-in)">
            <s-stack direction="block" gap="small-200">
              <s-text type="strong">{result.preview.subject}</s-text>
              <pre style={{ whiteSpace: "pre-wrap", fontFamily: "inherit", margin: 0 }}>{result.preview.body}</pre>
            </s-stack>
          </s-section>
        )}

        <s-button type="submit" variant="primary" {...off(busy)}>
          Save
        </s-button>
      </Form>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);

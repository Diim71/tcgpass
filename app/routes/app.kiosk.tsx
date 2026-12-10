import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, useActionData, useLoaderData, useNavigation } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import { requireAdmin } from "../lib/admin.server";
import { logActivity } from "../lib/activity.server";
import { GAME_LABELS } from "../lib/catalog/templates";
import { getKioskSettings, kioskPath, newKioskKey, saveKioskSettings } from "../lib/kiosk.server";
import type { KioskSettingsData } from "../lib/kiosk";

const GAMES = ["POKEMON", "ONE_PIECE"];

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop } = await requireAdmin(request);
  const settings = await getKioskSettings(shop);
  const locations = await prisma.location.findMany({ where: { shop, isActive: true }, orderBy: { name: "asc" } });
  return {
    settings,
    url: `${process.env.SHOPIFY_APP_URL ?? ""}${kioskPath(shop, settings.key)}`,
    locations: locations.map((l) => ({ id: l.id, name: l.name })),
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, actor } = await requireAdmin(request);
  const form = await request.formData();
  const current = await getKioskSettings(shop);
  if (form.get("intent") === "newKey") {
    await saveKioskSettings(shop, { ...current, key: newKioskKey() });
    await logActivity(shop, actor, "kiosk.key_changed", "Made a new kiosk link (the old one stopped working)");
    return { notice: "New link made. Open it on the tablet: the old link no longer works." };
  }
  const text = (name: string, max = 500) => String(form.get(name) ?? "").trim().slice(0, max);
  const settings: KioskSettingsData = {
    ...current,
    enabled: form.get("enabled") !== null,
    title: text("title", 100) || current.title,
    welcome: text("welcome"),
    inStockOnly: form.get("inStockOnly") !== null,
    activeOnly: form.get("activeOnly") !== null,
    games: GAMES.filter((g) => form.get(`game_${g}`) !== null),
    locationIds: form.getAll("locationIds").map(String),
    badgeTags: text("badgeTags")
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean)
      .slice(0, 20),
    postPurchaseMessage: text("postPurchaseMessage", 1000) || current.postPurchaseMessage,
    buylistButton: form.get("buylistButton") !== null,
    idleMinutes: Math.min(60, Math.max(1, Math.round(Number(form.get("idleMinutes")) || current.idleMinutes))),
  };
  await saveKioskSettings(shop, settings);
  await logActivity(shop, actor, "kiosk.settings_saved", `Saved kiosk settings (${settings.enabled ? "on" : "off"})`);
  return { notice: "Saved." };
};

const on = (b: boolean) => (b ? { checked: true } : {});

export default function Kiosk() {
  const { settings: s, url, locations } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const busy = useNavigation().state === "submitting";
  return (
    <s-page heading="In-store kiosk">
      {result?.notice && <s-banner tone="success">{result.notice}</s-banner>}
      <s-section heading="Kiosk link">
        <s-stack gap="base">
          <s-paragraph>
            Open this link on the store tablet (in Chrome or Safari, then “Add to Home Screen” for a full-screen app). Customers browse your singles in stock and
            send their cart to the counter: it shows up as an unpaid draft order tagged “kiosk” in Orders › Drafts, ready to charge in POS.
          </s-paragraph>
          {s.enabled ? (
            <s-text-field label="Kiosk link" value={url} readOnly />
          ) : (
            <s-banner tone="warning">The kiosk is off. Turn it on below to use the link.</s-banner>
          )}
          <Form method="post">
            <input type="hidden" name="intent" value="newKey" />
            <s-button type="submit" variant="secondary">
              Make a new link (stops the old one)
            </s-button>
          </Form>
        </s-stack>
      </s-section>

      <Form method="post" key={JSON.stringify(s)}>
        <input type="hidden" name="intent" value="save" />
        <s-section heading="Settings">
          <s-stack gap="base">
            <s-checkbox label="Kiosk on" name="enabled" {...on(s.enabled)} />
            <s-text-field label="Title" name="title" value={s.title} />
            <s-text-area label="Welcome text" name="welcome" value={s.welcome} rows={2} />
            <s-checkbox label="Only cards in stock" name="inStockOnly" {...on(s.inStockOnly)} />
            <s-checkbox label="Only active products" name="activeOnly" {...on(s.activeOnly)} details="Drafts and archived products stay hidden." />
            <s-stack gap="small-200">
              <s-text>Games</s-text>
              {GAMES.map((g) => (
                <s-checkbox key={g} label={GAME_LABELS[g] ?? g} name={`game_${g}`} {...on(s.games.includes(g))} />
              ))}
            </s-stack>
            <s-stack gap="small-200">
              <s-text>Pickup locations customers can choose (none checked = all)</s-text>
              {locations.map((l) => (
                <s-checkbox key={l.id} label={l.name} name="locationIds" value={l.id} {...on(s.locationIds.includes(l.id))} />
              ))}
            </s-stack>
            <s-text-field label="Tags shown as badges" name="badgeTags" value={s.badgeTags.join(", ")} details="Product tags, separated by commas, e.g. New, Staff pick. Graded cards always get a “Graded” badge." />
            <s-text-area
              label="Message after an order"
              name="postPurchaseMessage"
              value={s.postPurchaseMessage}
              rows={3}
              details="{{order}} is the draft order number, {{name}} the customer's name."
            />
            <s-checkbox label="“Sell us your cards” button (opens the buylist)" name="buylistButton" {...on(s.buylistButton)} />
            <s-number-field label="Back to the start after (minutes without a touch)" name="idleMinutes" value={String(s.idleMinutes)} min={1} max={60} details="The cart is emptied too, for the next customer." />
            <s-button type="submit" variant="primary" {...(busy ? { loading: true } : {})}>
              Save
            </s-button>
          </s-stack>
        </s-section>
      </Form>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);

// The in-store kiosk: /kiosk/<store handle>/<secret key>. A tablet opens this
// link full screen; orders go to the counter as unpaid draft orders.
import { timingSafeEqual } from "node:crypto";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import prisma from "../db.server";
import { unauthenticated } from "../shopify.server";
import { browseKiosk, createKioskOrder, getKioskSettings, kioskLocations, kioskPath, renderKiosk, type KioskOrderInput } from "../lib/kiosk.server";
import { getBuylistSettings } from "../lib/buylist/buylist.server";
import { logActivity } from "../lib/activity.server";
import { storeName as getStoreName } from "../lib/buylist/submissions.server";

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

async function open(params: { store?: string; key?: string }) {
  const { store, key } = params;
  if (!store || !key || !/^[a-z0-9][a-z0-9-]*$/.test(store)) return null;
  const shop = `${store}.myshopify.com`;
  const installed = await prisma.session.findFirst({ where: { shop }, select: { id: true } });
  if (!installed) return null;
  const settings = await getKioskSettings(shop);
  if (!settings.enabled || !same(settings.key, key)) return null;
  return { shop, store, settings };
}

const notFound = () => new Response("Not found", { status: 404, headers: { "X-Robots-Tag": "noindex" } });

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const k = await open(params);
  if (!k) return notFound();
  const url = new URL(request.url);
  const q = (url.searchParams.get("q") ?? "").slice(0, 100);
  const game = url.searchParams.get("game") ?? "";
  const page = Math.min(500, Math.max(1, Number(url.searchParams.get("page") ?? 1) || 1));
  const [storeName, browse, locations, buylist] = await Promise.all([
    getStoreName(null, k.shop),
    browseKiosk(k.shop, k.settings, { q, game, page }),
    kioskLocations(k.shop, k.settings),
    getBuylistSettings(k.shop),
  ]);
  const html = renderKiosk({
    storeName,
    base: kioskPath(k.shop, k.settings.key),
    buylistUrl: k.settings.buylistButton && buylist.open ? `/buylist/${k.store}/` : null,
    settings: k.settings,
    ...browse,
    q,
    game,
    page,
    locations: locations.map((l) => ({ id: l.id, name: l.name })),
  });
  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex", "X-Frame-Options": "DENY" },
  });
};

export const action = async ({ request, params }: ActionFunctionArgs) => {
  const k = await open(params);
  if (!k) return notFound();
  let input: KioskOrderInput;
  try {
    input = (await request.json()) as KioskOrderInput;
  } catch {
    return Response.json({ ok: false, errors: ["Bad request."] }, { status: 400 });
  }
  try {
    const { admin } = await unauthenticated.admin(k.shop);
    const result = await createKioskOrder(admin, k.shop, k.settings, input);
    if (result.ok) {
      await logActivity(k.shop, "kiosk", "kiosk.order", `Kiosk order ${result.name} for ${String(input.name).slice(0, 80)}`);
    }
    return Response.json(result, { status: result.ok ? 200 : 422 });
  } catch (err) {
    console.error("Kiosk order failed", err);
    return Response.json({ ok: false, errors: ["We couldn't send your order. Please ask at the counter."] }, { status: 500 });
  }
};

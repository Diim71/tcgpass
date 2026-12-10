// The customer buylist: search, list ("cart"), checkout, tracking and history.
// Plain server-rendered HTML with forms, no client JavaScript, so it works both
// inside the theme (Shopify app proxy, /apps/buylist) and as a standalone page
// (/buylist/<store>). The list is identified by a random token carried in the
// URL (?c=…) because Shopify strips cookies from app proxy requests.
import prisma from "../../db.server";
import { GAME_LABELS } from "../catalog/templates";
import { addToCart, getBuylistLines, getBuylistSettings, loadCart, saveCart, searchBuylist, submitCart, viewCart, type CartView } from "./buylist.server";
import { lineTotal, submissionSummary } from "./offers";
import { priceDecklist } from "./decklist.server";
import { notify, STATUS_LABELS } from "./submissions.server";
import type { BuylistSettingsData } from "./settings";

export interface StorefrontContext {
  shop: string;
  /** Path the pages live under, e.g. "/apps/buylist" or "/buylist/my-store". */
  base: string;
  /** Shopify customer GID when the customer is logged in (app proxy only). */
  customerId: string | null;
  customer?: { name: string; email: string; phone: string } | null;
  storeName: string;
}

export type StorefrontResult = { redirect: string } | { json: unknown } | { html: string; title: string; status?: number };

/** HTML-escapes text, and the braces too so customer text can't become Liquid. */
export const h = (v: unknown) =>
  String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/\{/g, "&#123;")
    .replace(/\}/g, "&#125;");

const money = (v: number | null | undefined) => (v === null || v === undefined ? "—" : `${v.toFixed(2)} $`);
const COND_NAMES: Record<string, string> = { NM: "Near Mint", LP: "Lightly Played", MP: "Moderately Played", HP: "Heavily Played", DMG: "Damaged", "": "Sealed" };
const TOKEN_RE = /^[A-Za-z0-9_-]{10,64}$/;

function url(ctx: StorefrontContext, path: string, params: Record<string, string | number | null | undefined> = {}) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined && v !== "") q.set(k, String(v));
  const s = q.toString();
  return `${ctx.base}${path ? `/${path}` : ""}${s ? `?${s}` : ""}`;
}

const STYLE = `
.tcgb{max-width:1100px;margin:0 auto;padding:16px;font:15px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1a1a1a}
.tcgb *{box-sizing:border-box}
.tcgb h1{font-size:26px;margin:4px 0 8px}.tcgb h2{font-size:19px;margin:20px 0 8px}
.tcgb a{color:#0b57d0}
.tcgb .bar{display:flex;gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap;margin-bottom:12px}
.tcgb .pill{display:inline-block;padding:6px 12px;border-radius:999px;background:#111;color:#fff;text-decoration:none;font-weight:600}
.tcgb form.search{display:flex;gap:8px;flex-wrap:wrap;margin:12px 0}
.tcgb input,.tcgb select,.tcgb textarea{font:inherit;padding:8px 10px;border:1px solid #bbb;border-radius:6px;background:#fff;color:#111;max-width:100%}
.tcgb input[type=search]{flex:1;min-width:200px}
.tcgb button{font:inherit;padding:8px 14px;border:0;border-radius:6px;background:#111;color:#fff;cursor:pointer;font-weight:600}
.tcgb button.light{background:#eee;color:#111}
.tcgb .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:14px}
.tcgb .card{border:1px solid #e3e3e3;border-radius:10px;padding:10px;display:flex;flex-direction:column;gap:6px;background:#fff}
.tcgb .card img{width:100%;aspect-ratio:5/7;object-fit:contain;background:#f6f6f6;border-radius:6px}
.tcgb .muted{color:#666;font-size:13px}
.tcgb .hot{display:inline-block;background:#d93025;color:#fff;border-radius:4px;padding:1px 6px;font-size:12px;font-weight:700}
.tcgb .row{display:flex;gap:6px;align-items:center}
.tcgb .row select{flex:1;min-width:0}.tcgb .row input{width:62px}
.tcgb table{width:100%;border-collapse:collapse}
.tcgb td,.tcgb th{padding:8px;border-bottom:1px solid #eee;text-align:left;vertical-align:middle}
.tcgb td.n,.tcgb th.n{text-align:right;white-space:nowrap}
.tcgb td img{width:48px;border-radius:4px}
.tcgb .box{border:1px solid #e3e3e3;border-radius:10px;padding:14px;margin:12px 0;background:#fff}
.tcgb .err{border-color:#d93025;background:#fdecea}
.tcgb .ok{border-color:#188038;background:#e6f4ea}
.tcgb .totals{display:flex;gap:20px;flex-wrap:wrap;font-size:17px}
.tcgb label{display:block;font-weight:600;margin:10px 0 4px}
.tcgb label.inline{display:flex;gap:8px;font-weight:400;align-items:flex-start}
.tcgb .choice{border:1px solid #ddd;border-radius:8px;padding:10px;margin:6px 0;display:flex;gap:10px;align-items:flex-start;font-weight:400}
.tcgb .wide{width:100%}
.tcgb .status{display:inline-block;padding:3px 10px;border-radius:999px;background:#e8f0fe;font-weight:600}
.tcgb ol.events{padding-left:18px}
`;

function frame(ctx: StorefrontContext, settings: BuylistSettingsData, cartToken: string | null, count: number, body: string) {
  const cartLink = url(ctx, "cart", { c: cartToken });
  return `<style>${STYLE}</style><div class="tcgb">
<div class="bar"><a href="${h(url(ctx, "", { c: cartToken }))}" style="text-decoration:none;color:inherit"><h1>${h(settings.title)}</h1></a>
<span>${settings.decklistEnabled ? `<a href="${h(url(ctx, "decklist", { c: cartToken }))}">Paste a list</a> · ` : ""}${settings.requestsEnabled ? `<a href="${h(url(ctx, "request", { c: cartToken }))}">Can't find a card?</a> · ` : ""}${ctx.customerId ? `<a href="${h(url(ctx, "account", { c: cartToken }))}">My trade-ins</a> · ` : ""}<a class="pill" href="${h(cartLink)}">My list (${count})</a></span></div>
${body}</div>`;
}

function errorsBox(errors: string[]) {
  return errors.length ? `<div class="box err"><ul>${errors.map((e) => `<li>${h(e)}</li>`).join("")}</ul></div>` : "";
}

async function cartCount(shop: string, token: string | null) {
  if (!token || !TOKEN_RE.test(token)) return 0;
  const cart = await prisma.buylistCart.findFirst({ where: { token, shop }, select: { items: true } });
  return ((cart?.items ?? []) as { quantity: number }[]).reduce((n, i) => n + (i.quantity || 0), 0);
}

const validToken = (t: string | null) => (t && TOKEN_RE.test(t) ? t : null);

// ---------------------------------------------------------------------------

export async function handleStorefront(request: Request, ctx: StorefrontContext, path: string): Promise<StorefrontResult> {
  const reqUrl = new URL(request.url);
  const settings = await getBuylistSettings(ctx.shop);
  const parts = path.split("/").filter(Boolean);
  const form = request.method === "POST" ? await request.formData() : null;
  const field = (k: string) => String(form?.get(k) ?? "").trim();
  const c = validToken(form ? field("c") : reqUrl.searchParams.get("c"));

  // Data for the theme blocks (hot list carousel, featured sets).
  if (parts[0] === "api") return { json: await api(ctx, parts[1] ?? "", settings) };

  // Tracking pages work even when the buylist is closed.
  if (parts[0] === "s" && parts[1]) return tracking(ctx, settings, parts[1], c, form ? field("intent") : "");
  if (parts[0] === "account") return account(ctx, settings, c);

  if (!settings.open) {
    return { title: settings.title, html: frame(ctx, settings, c, 0, `<div class="box">${h(settings.closedMessage)}</div>`) };
  }

  if (form) {
    const intent = field("intent");
    const { token, items } = await loadCart(ctx.shop, c);
    if (intent === "add") {
      const [finish = "", condition = ""] = field("option").split("|");
      const qty = Math.max(1, Math.min(99, Math.round(Number(field("qty")) || 1)));
      const cardId = Number(field("cardId"));
      if (cardId) await saveCart(token, addToCart(items, { cardId, finish, condition, quantity: qty }));
      return { redirect: url(ctx, "", { c: token, q: field("q"), set: field("set"), game: field("game"), hot: field("hot"), page: field("page"), added: cardId || null }) };
    }
    if (intent === "addMany") {
      let next = items;
      let added = 0;
      for (let i = 0; i < 200; i++) {
        if (!form.has(`opt_${i}`)) break;
        if (field(`use_${i}`) !== "1") continue;
        const [cardId, finish = "", condition = ""] = field(`opt_${i}`).split("|");
        const qty = Math.max(0, Math.min(99, Math.round(Number(field(`qty_${i}`)) || 0)));
        if (!Number(cardId) || !qty) continue;
        next = addToCart(next, { cardId: Number(cardId), finish, condition, quantity: qty });
        added += qty;
      }
      await saveCart(token, next);
      return { redirect: url(ctx, "cart", { c: token, added: added || null }) };
    }
    if (intent === "decklist" && settings.decklistEnabled) return decklist(ctx, settings, token, field("list"));
    if (intent === "request" && settings.requestsEnabled) return request_(ctx, settings, token, form);
    if (intent === "update") {
      const next = items
        .map((it, i) => ({ ...it, quantity: field(`remove_${i}`) ? 0 : Math.max(0, Math.min(99, Math.round(Number(field(`qty_${i}`)) || 0))) }))
        .filter((i) => i.quantity > 0);
      await saveCart(token, next);
      return { redirect: url(ctx, "cart", { c: token }) };
    }
    if (intent === "remove") {
      const idx = Number(field("index"));
      await saveCart(token, items.filter((_, i) => i !== idx));
      return { redirect: url(ctx, "cart", { c: token }) };
    }
    if (intent === "submit") {
      const result = await submitCart(ctx.shop, token, {
        customerName: field("name"),
        customerEmail: field("email"),
        customerPhone: field("phone"),
        paymentTypeId: field("payment"),
        paymentDetail: field(`paymentDetail_${field("payment")}`),
        dropOffId: field("dropOff"),
        notes: field("notes"),
        agreed: field("agree") === "yes",
        signature: field("signature"),
        customerId: ctx.customerId,
        creditShare: field("creditShare") ? Number(field("creditShare")) : null,
      });
      if (result.ok) {
        await notify(null, ctx.shop, result.submission.id, "SUBMITTED").catch((e) => console.error("buylist email", e));
        return { redirect: url(ctx, `s/${result.submission.token}`, { new: 1 }) };
      }
      return checkout(ctx, settings, token, result.errors, Object.fromEntries([...form.entries()].map(([k, v]) => [k, String(v)])));
    }
    return { redirect: url(ctx, "", { c: token }) };
  }

  if (parts[0] === "cart") return cart(ctx, settings, c);
  if (parts[0] === "checkout") return checkout(ctx, settings, c, [], null);
  if (parts[0] === "decklist" && settings.decklistEnabled) return decklist(ctx, settings, c, null);
  if (parts[0] === "request" && settings.requestsEnabled) return request_(ctx, settings, c, null, reqUrl.searchParams.get("cards") ?? "");
  return search(ctx, settings, c, reqUrl.searchParams);
}

// ---------------------------------------------------------------------------

async function search(ctx: StorefrontContext, settings: BuylistSettingsData, c: string | null, params: URLSearchParams): Promise<StorefrontResult> {
  const q = (params.get("q") ?? "").slice(0, 100);
  const game = params.get("game") ?? "";
  const hot = params.get("hot") === "1";
  const page = Math.max(1, Math.min(50, Number(params.get("page")) || 1));
  const added = Number(params.get("added")) || null;
  const setId = Number(params.get("set")) || null;
  const [res, count, set] = await Promise.all([
    searchBuylist(ctx.shop, { q, game: game || undefined, hotOnly: hot, page, setId }),
    cartCount(ctx.shop, c),
    setId ? prisma.catalogSet.findUnique({ where: { id: setId }, select: { name: true } }) : null,
  ]);

  const gameSelect =
    res.games.length > 1
      ? `<select name="game"><option value="">All games</option>${res.games.map((g) => `<option value="${h(g)}"${g === game ? " selected" : ""}>${h(GAME_LABELS[g] ?? g)}</option>`).join("")}</select>`
      : "";
  let body = `<p>${h(settings.intro)}</p>
<form class="search" method="get" action="${h(ctx.base)}">
${c ? `<input type="hidden" name="c" value="${h(c)}">` : ""}
${setId ? `<input type="hidden" name="set" value="${setId}">` : ""}
<input type="search" name="q" value="${h(q)}" placeholder="Card name, number or set (e.g. Charizard 4/102)" aria-label="Search">
${gameSelect}
<label class="inline" style="margin:0;align-items:center"><input type="checkbox" name="hot" value="1"${hot ? " checked" : ""}> Hot list only</label>
<button type="submit">Search</button></form>`;

  if (set) body += `<h2>${h(set.name)} <a class="muted" href="${h(url(ctx, "", { c }))}">(all sets)</a></h2>`;
  if (added) body += `<div class="box ok">Added to your list. <a href="${h(url(ctx, "cart", { c }))}">See my list</a></div>`;

  if (!q && !hot && !setId) {
    body += `<div class="box">Search for a card to see what we pay, or <a href="${h(url(ctx, "", { c, hot: 1 }))}">see the cards we want most</a>.</div>`;
  } else if (!res.cards.length) {
    body += `<div class="box">No cards found${q ? ` for “${h(q)}”` : ""}. Try the card's name or its number.${settings.requestsEnabled ? ` Still can't find it? <a href="${h(url(ctx, "request", { c, cards: q }))}">Tell us what you have</a>.` : ""}</div>`;
  } else {
    body += `<div class="grid">${res.cards
      .map((card) => {
        const opts = card.options
          .map(
            (o) =>
              `<option value="${h(`${o.finish}|${o.condition}`)}">${h(o.finishLabel)}${o.condition ? ` · ${h(o.condition)}` : ""} — ${money(o.cash)} cash / ${money(o.credit)} credit</option>`,
          )
          .join("");
        return `<div class="card">
${card.imageUrl ? `<img src="${h(card.imageUrl)}" alt="${h(card.name)}" loading="lazy">` : ""}
<div><strong>${h(card.name)}</strong> ${card.hot ? '<span class="hot">HOT</span>' : ""}</div>
<div class="muted">${h(card.setName)}${card.number ? ` · ${h(card.number)}` : ""}${card.rarity ? ` · ${h(card.rarity)}` : ""}</div>
<form method="post" action="${h(ctx.base)}" class="row">
<input type="hidden" name="intent" value="add"><input type="hidden" name="cardId" value="${card.id}">
${c ? `<input type="hidden" name="c" value="${h(c)}">` : ""}
<input type="hidden" name="q" value="${h(q)}"><input type="hidden" name="set" value="${setId ?? ""}"><input type="hidden" name="game" value="${h(game)}"><input type="hidden" name="hot" value="${hot ? "1" : ""}"><input type="hidden" name="page" value="${page}">
<select name="option" aria-label="Version and condition">${opts}</select>
<input type="number" name="qty" value="1" min="1" max="99" aria-label="Quantity">
<button type="submit">Add</button></form></div>`;
      })
      .join("")}</div>`;
    const nav: string[] = [];
    if (page > 1) nav.push(`<a href="${h(url(ctx, "", { c, q, game, set: setId, hot: hot ? 1 : null, page: page - 1 }))}">← Previous</a>`);
    if (res.hasMore) nav.push(`<a href="${h(url(ctx, "", { c, q, game, set: setId, hot: hot ? 1 : null, page: page + 1 }))}">Next →</a>`);
    if (nav.length) body += `<p class="bar">${nav.join(" ")}</p>`;
  }
  body += `<p class="muted">Prices are for cards in the condition you choose: ${Object.entries(COND_NAMES)
    .filter(([k]) => k)
    .map(([k, v]) => `${k} = ${v}`)
    .join(", ")}.</p>`;
  return { title: settings.title, html: frame(ctx, settings, c, count, body) };
}

function cartTable(ctx: StorefrontContext, view: CartView, editable: boolean) {
  return `<table><thead><tr><th></th><th>Card</th><th class="n">Cash each</th><th class="n">Credit each</th><th class="n">Qty</th>${editable ? "<th></th>" : ""}</tr></thead><tbody>
${view.lines
  .map((l, i) => {
    // The form fields use the position in the saved list, not the sorted one.
    return `<tr><td>${l.imageUrl ? `<img src="${h(l.imageUrl)}" alt="">` : ""}</td>
<td><strong>${h(l.name)}</strong><div class="muted">${h(l.setName)}${l.number ? ` · ${h(l.number)}` : ""} · ${h(l.finishLabel)}${l.condition ? ` · ${h(COND_NAMES[l.condition] ?? l.condition)}` : ""}</div>${l.problem ? `<div style="color:#d93025">${h(l.problem)}</div>` : ""}</td>
<td class="n">${money(l.cash)}</td><td class="n">${money(l.credit)}</td>
<td class="n">${editable ? `<input type="number" name="qty_${i}" value="${l.quantity}" min="0" max="99" style="width:64px" aria-label="Quantity">` : l.quantity}</td>
${editable ? `<td><label class="inline" style="margin:0"><input type="checkbox" name="remove_${i}" value="1"> Remove</label></td>` : ""}</tr>`;
  })
  .join("")}</tbody></table>`;
}

async function cart(ctx: StorefrontContext, settings: BuylistSettingsData, c: string | null): Promise<StorefrontResult> {
  const { token, items } = c ? await loadCart(ctx.shop, c) : { token: null, items: [] };
  if (!token || !items.length) {
    return { title: "My list", html: frame(ctx, settings, token, 0, `<div class="box">Your list is empty. <a href="${h(url(ctx, "", { c: token }))}">Search for cards</a>.</div>`) };
  }
  // Keep the saved order for the form field names.
  const view = await viewCart(ctx.shop, token, items);
  const ordered = { ...view, lines: items.map((it) => view.lines.find((l) => l.cardId === it.cardId && l.finish === it.finish && l.condition === it.condition)!).filter(Boolean) };
  const body = `<h2>My list</h2>
<form method="post" action="${h(url(ctx, "cart"))}"><input type="hidden" name="intent" value="update"><input type="hidden" name="c" value="${h(token)}">
${cartTable(ctx, ordered, true)}
<p><button type="submit" class="light">Update quantities</button></p></form>
<div class="box"><div class="totals"><span>Cash: <strong>${money(view.cashTotal)}</strong></span><span>Store credit: <strong>${money(view.creditTotal)}</strong></span><span>${view.count} cards</span></div>
${settings.creditBonusPct ? `<p class="muted">Store credit pays ${settings.creditBonusPct}% more than cash.</p>` : ""}</div>
${errorsBox(view.problems)}
<p><a href="${h(url(ctx, "", { c: token }))}">← Add more cards</a>
${view.problems.length ? "" : ` &nbsp; <a class="pill" href="${h(url(ctx, "checkout", { c: token }))}">Continue →</a>`}</p>`;
  return { title: "My list", html: frame(ctx, settings, token, view.count, body) };
}

async function checkout(
  ctx: StorefrontContext,
  settings: BuylistSettingsData,
  c: string | null,
  errors: string[],
  values: Record<string, string> | null,
): Promise<StorefrontResult> {
  const { token, items } = c ? await loadCart(ctx.shop, c) : { token: null, items: [] };
  if (!token || !items.length) return { redirect: url(ctx, "cart", { c: token }) };
  const view = await viewCart(ctx.shop, token, items);
  const v = (k: string, fallback = "") => values?.[k] ?? fallback;
  const payments = settings.paymentTypes.filter((p) => p.enabled);
  const chosen = v("payment", payments.find((p) => p.isDefault)?.id ?? payments[0]?.id ?? "");
  const dropOffs = settings.dropOffOptions.filter((d) => d.enabled);
  const chosenDrop = v("dropOff", dropOffs[0]?.id ?? "");

  const body = `<h2>Send your trade-in</h2>
${errorsBox(errors)}
${cartTable(ctx, view, false)}
<p><a href="${h(url(ctx, "cart", { c: token }))}">← Change my list</a></p>
<form method="post" action="${h(url(ctx, "checkout"))}"><input type="hidden" name="intent" value="submit"><input type="hidden" name="c" value="${h(token)}">
<div class="box"><h2 style="margin-top:0">How do you want to be paid?</h2>
${payments
  .map((p) => {
    const total = p.kind === "CREDIT" ? view.creditTotal : view.cashTotal;
    return `<label class="choice"><input type="radio" name="payment" value="${h(p.id)}"${p.id === chosen ? " checked" : ""}>
<span><strong>${h(p.label)} — ${money(total)}</strong><br><span class="muted">${h(p.description)}${p.min ? ` Minimum ${money(p.min)}.` : ""}${p.max ? ` Maximum ${money(p.max)}.` : ""}</span>
${p.customerField ? `<br><input name="paymentDetail_${h(p.id)}" class="wide" placeholder="${h(p.customerField)}" value="${h(v(`paymentDetail_${p.id}`))}" aria-label="${h(p.customerField)}">` : ""}</span></label>`;
  })
  .join("")}
${
  settings.allowSplit && settings.splitOptions.length && payments.some((p) => p.kind === "CREDIT")
    ? `<h2>Taking store credit? You can take part of it in cash</h2>
<label class="choice"><input type="radio" name="creditShare" value=""${!v("creditShare") ? " checked" : ""}><span><strong>All in store credit — ${money(view.creditTotal)}</strong></span></label>
${settings.splitOptions
  .map((share) => {
    const credit = Math.round(view.creditTotal * share) / 100;
    const cash = Math.round(view.cashTotal * (100 - share)) / 100;
    return `<label class="choice"><input type="radio" name="creditShare" value="${share}"${v("creditShare") === String(share) ? " checked" : ""}><span><strong>${share}% credit: ${money(credit)} credit + ${money(cash)} cash</strong></span></label>`;
  })
  .join("")}<p class="muted">Only applies when you choose store credit above.</p>`
    : ""
}</div>
${
  dropOffs.length
    ? `<div class="box"><h2 style="margin-top:0">How will you bring us the cards?</h2>${dropOffs
        .map(
          (d) =>
            `<label class="choice"><input type="radio" name="dropOff" value="${h(d.id)}"${d.id === chosenDrop ? " checked" : ""}><span><strong>${h(d.label)}</strong><br><span class="muted">${h(d.description)}</span></span></label>`,
        )
        .join("")}</div>`
    : ""
}
<div class="box"><h2 style="margin-top:0">Your details</h2>
<label for="b-name">Name</label><input id="b-name" class="wide" name="name" required value="${h(v("name", ctx.customer?.name ?? ""))}" autocomplete="name">
<label for="b-email">Email</label><input id="b-email" class="wide" type="email" name="email" required value="${h(v("email", ctx.customer?.email ?? ""))}" autocomplete="email">
<label for="b-phone">Phone (optional)</label><input id="b-phone" class="wide" name="phone" value="${h(v("phone", ctx.customer?.phone ?? ""))}" autocomplete="tel">
<label for="b-notes">Notes for the store (optional)</label><textarea id="b-notes" class="wide" name="notes" rows="3">${h(v("notes"))}</textarea>
${ctx.customerId ? "" : `<p class="muted">Store credit goes to the customer account with this email. We create one if you don't have it yet.</p>`}</div>
<div class="box"><h2 style="margin-top:0">Agreement</h2><p>${h(settings.agreementText)}</p>
<label class="inline"><input type="checkbox" name="agree" value="yes"${v("agree") === "yes" ? " checked" : ""}> I agree</label>
${settings.requireSignature ? `<label for="b-sig">Type your full name to sign</label><input id="b-sig" class="wide" name="signature" value="${h(v("signature"))}">` : ""}</div>
<p><button type="submit">Send my trade-in</button></p></form>`;
  return { title: "Send your trade-in", html: frame(ctx, settings, token, view.count, body) };
}

async function tracking(ctx: StorefrontContext, settings: BuylistSettingsData, token: string, c: string | null, intent: string): Promise<StorefrontResult> {
  if (!TOKEN_RE.test(token)) return { title: "Not found", status: 404, html: frame(ctx, settings, c, 0, `<div class="box">This trade-in wasn't found.</div>`) };
  const s = await prisma.buylistSubmission.findFirst({
    where: { token, shop: ctx.shop },
    include: { items: { orderBy: { position: "asc" } }, events: { orderBy: { createdAt: "asc" } } },
  });
  if (!s) return { title: "Not found", status: 404, html: frame(ctx, settings, c, 0, `<div class="box">This trade-in wasn't found.</div>`) };

  if (intent === "cancel" && s.status === "SUBMITTED") {
    const r = await prisma.buylistSubmission.updateMany({ where: { id: s.id, status: "SUBMITTED" }, data: { status: "CANCELLED" } });
    if (r.count) await prisma.buylistEvent.create({ data: { submissionId: s.id, actor: "customer", type: "CANCELLED", message: "Cancelled by the customer" } });
    return { redirect: url(ctx, `s/${token}`) };
  }

  const kind = s.paymentKind;
  const summary = submissionSummary(s);
  const shownTotal = summary.total;
  const visibleEvents = s.events.filter((e) => ["SUBMITTED", "APPROVED", "REJECTED", "RECEIVED", "COMPLETED", "CANCELLED", "EDITED", "PAYMENT_CHANGED"].includes(e.type));
  const eventText = (e: (typeof visibleEvents)[number]) =>
    e.type === "EDITED" ? "We adjusted some cards after review" : e.type === "SUBMITTED" ? "Submitted" : e.type === "COMPLETED" ? "Paid" : e.message;
  const body = `<h2>Trade-in #${s.number}</h2>
<p><span class="status">${h(STATUS_LABELS[s.status] ?? s.status)}</span></p>
<div class="box"><div class="totals"><span>${h(summary.label)}: <strong>${money(shownTotal)}</strong></span>${s.dropOffLabel ? `<span>${h(s.dropOffLabel)}</span>` : ""}</div>
${s.staffNotes && ["APPROVED", "REJECTED", "COMPLETED", "RECEIVED"].includes(s.status) ? `<p>${h(s.staffNotes)}</p>` : ""}</div>
<table><thead><tr><th>Card</th><th class="n">Qty</th><th class="n">Each</th><th class="n">Total</th></tr></thead><tbody>
${s.items
  .map((i) => {
    const each = kind === "CREDIT" ? Number(i.creditOffer) : Number(i.cashOffer);
    const qty = i.acceptedQty ?? i.quantity;
    const changed = i.acceptedQty !== null && i.acceptedQty !== i.quantity;
    return `<tr><td><strong>${h(i.name)}</strong><div class="muted">${h(i.setName)}${i.number ? ` · ${h(i.number)}` : ""}${i.condition ? ` · ${h(i.condition)}` : ""}</div></td>
<td class="n">${changed ? `<s>${i.quantity}</s> ` : ""}${qty}</td><td class="n">${money(each)}</td><td class="n">${money(lineTotal({ cashOffer: Number(i.cashOffer), creditOffer: Number(i.creditOffer), quantity: i.quantity, acceptedQty: i.acceptedQty }, kind))}</td></tr>`;
  })
  .join("")}</tbody></table>
<h2>History</h2><ol class="events">${visibleEvents.map((e) => `<li>${h(e.createdAt.toLocaleString("en-CA", { timeZone: "America/Toronto", dateStyle: "medium", timeStyle: "short" }))} — ${h(eventText(e))}</li>`).join("")}</ol>
${
  s.status === "SUBMITTED"
    ? `<form method="post" action="${h(url(ctx, `s/${token}`))}"><input type="hidden" name="intent" value="cancel"><button class="light" type="submit">Cancel this trade-in</button></form>`
    : ""
}
<p class="muted">Keep this page's address to follow your trade-in. We also email you at ${h(s.customerEmail)}.</p>`;
  const count = await cartCount(ctx.shop, c);
  return { title: `Trade-in #${s.number}`, html: frame(ctx, settings, c, count, body) };
}

async function account(ctx: StorefrontContext, settings: BuylistSettingsData, c: string | null): Promise<StorefrontResult> {
  if (!ctx.customerId) {
    return { title: "My trade-ins", html: frame(ctx, settings, c, 0, `<div class="box">Log in to your account to see your trade-ins.</div>`) };
  }
  const subs = await prisma.buylistSubmission.findMany({ where: { shop: ctx.shop, customerId: ctx.customerId }, orderBy: { createdAt: "desc" }, take: 100 });
  const body = `<h2>My trade-ins</h2>${
    subs.length
      ? `<table><thead><tr><th>#</th><th>Date</th><th>Status</th><th class="n">Total</th></tr></thead><tbody>${subs
          .map(
            (s) =>
              `<tr><td><a href="${h(url(ctx, `s/${s.token}`, { c }))}">#${s.number}</a></td><td>${h(s.createdAt.toLocaleDateString("en-CA", { timeZone: "America/Toronto" }))}</td><td>${h(STATUS_LABELS[s.status] ?? s.status)}</td><td class="n">${money(submissionSummary(s).total)} (${h(submissionSummary(s).label)})</td></tr>`,
          )
          .join("")}</tbody></table>`
      : `<div class="box">No trade-ins yet.</div>`
  }`;
  return { title: "My trade-ins", html: frame(ctx, settings, c, await cartCount(ctx.shop, c), body) };
}

// ---------------------------------------------------------------------------
// Decklist builder
// ---------------------------------------------------------------------------

const DECK_STATUS: Record<string, string> = {
  FOUND: "",
  AMBIGUOUS: "Several cards match: check it's the right one.",
  NOT_FOUND: "Not found. Check the name and number.",
  NOT_BUYING: "We're not buying this card right now.",
};

async function decklist(ctx: StorefrontContext, settings: BuylistSettingsData, c: string | null, list: string | null): Promise<StorefrontResult> {
  const count = await cartCount(ctx.shop, c);
  let body = `<h2>Paste a list of cards</h2>
<p>One card per line, with the quantity first. Exports from Pokémon TCG Live and One Piece deck builders work as they are, for example:</p>
<pre class="box muted" style="white-space:pre-wrap;margin:8px 0">4 Charizard ex OBF 125
2 Pikachu 58/102
4xOP01-001 Roronoa Zoro
1 Mew VMAX</pre>
<form method="post" action="${h(url(ctx, "decklist"))}"><input type="hidden" name="intent" value="decklist">${c ? `<input type="hidden" name="c" value="${h(c)}">` : ""}
<textarea name="list" rows="10" class="wide" aria-label="Your cards" placeholder="4 Charizard ex OBF 125">${h(list ?? "")}</textarea>
<p><button type="submit">Get my offer</button></p></form>`;

  if (list !== null) {
    const rows = (await priceDecklist(ctx.shop, list)).slice(0, 200);
    if (!rows.length) body += `<div class="box err">We couldn't read any card in your list.</div>`;
    else {
      const usable = rows.filter((r) => r.options.length);
      const cash = usable.reduce((t, r) => t + r.options[0].cash * r.line.qty, 0);
      const credit = usable.reduce((t, r) => t + r.options[0].credit * r.line.qty, 0);
      body += `<form method="post" action="${h(url(ctx, "decklist"))}"><input type="hidden" name="intent" value="addMany">${c ? `<input type="hidden" name="c" value="${h(c)}">` : ""}
<div class="box"><div class="totals"><span>${usable.length} of ${rows.length} lines found</span><span>Near Mint: <strong>${money(cash)}</strong> cash</span><span><strong>${money(credit)}</strong> store credit</span></div>
<p class="muted">Pick the version and condition of each card, then add them all to your list.</p></div>
<table><thead><tr><th>Add</th><th>Your line</th><th>Card</th><th>Version and condition</th><th class="n">Qty</th></tr></thead><tbody>
${rows
  .map((r, i) => {
    const note = DECK_STATUS[r.status];
    const alt = r.others.length ? `<div class="muted">Or: ${r.others.map((o) => `<a href="${h(url(ctx, "", { c, q: o.label.split(" · ")[0] }))}">${h(o.label)}</a>`).join(", ")}</div>` : "";
    return `<tr><td>${r.options.length ? `<input type="checkbox" name="use_${i}" value="1" checked aria-label="Add">` : ""}</td>
<td class="muted">${h(r.line.raw)}</td>
<td>${r.card ? `<strong>${h(r.card.name)}</strong><div class="muted">${h(r.card.setName)}${r.card.number ? ` · ${h(r.card.number)}` : ""}</div>` : ""}${note ? `<div style="color:#b06000">${h(note)}</div>` : ""}${alt}</td>
<td>${r.options.length ? `<select name="opt_${i}" aria-label="Version and condition">${r.options.map((o) => `<option value="${h(o.value)}">${h(o.label)}</option>`).join("")}</select>` : `<input type="hidden" name="opt_${i}" value="">`}</td>
<td class="n"><input type="number" name="qty_${i}" value="${r.line.qty}" min="0" max="99" style="width:64px" aria-label="Quantity"></td></tr>`;
  })
  .join("")}</tbody></table>
${usable.length ? `<p><button type="submit">Add the ticked cards to my list</button></p>` : ""}</form>`;
    }
  }
  return { title: "Paste a list", html: frame(ctx, settings, c, count, body) };
}

// ---------------------------------------------------------------------------
// "Can't find your card?" requests
// ---------------------------------------------------------------------------

async function request_(ctx: StorefrontContext, settings: BuylistSettingsData, c: string | null, form: FormData | null, prefill = ""): Promise<StorefrontResult> {
  const count = await cartCount(ctx.shop, c);
  const f = (k: string) => String(form?.get(k) ?? "").trim();
  const errors: string[] = [];
  if (form) {
    if (!f("name")) errors.push("Enter your name.");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f("email"))) errors.push("Enter a valid email address.");
    if (!f("cards")) errors.push("Tell us which cards you want to sell.");
    if (!errors.length) {
      await prisma.buylistRequest.create({
        data: { shop: ctx.shop, name: f("name").slice(0, 200), email: f("email").toLowerCase().slice(0, 200), cards: f("cards").slice(0, 5000), notes: f("notes").slice(0, 2000) || null },
      });
      return {
        title: "Thanks",
        html: frame(ctx, settings, c, count, `<div class="box ok">Thanks! We'll look at your cards and email you at ${h(f("email"))}.</div><p><a href="${h(url(ctx, "", { c }))}">← Back to the buylist</a></p>`),
      };
    }
  }
  const body = `<h2>Can't find your card?</h2>
<p>Tell us what you'd like to sell and we'll get back to you with an offer.</p>
${errorsBox(errors)}
<form method="post" action="${h(url(ctx, "request"))}"><input type="hidden" name="intent" value="request">${c ? `<input type="hidden" name="c" value="${h(c)}">` : ""}
<label for="r-name">Name</label><input id="r-name" class="wide" name="name" value="${h(f("name") || ctx.customer?.name || "")}">
<label for="r-email">Email</label><input id="r-email" class="wide" type="email" name="email" value="${h(f("email") || ctx.customer?.email || "")}">
<label for="r-cards">Cards (name, set, number, condition, quantity)</label><textarea id="r-cards" class="wide" name="cards" rows="6">${h(f("cards") || prefill.slice(0, 200))}</textarea>
<label for="r-notes">Anything else (optional)</label><textarea id="r-notes" class="wide" name="notes" rows="2">${h(f("notes"))}</textarea>
<p><button type="submit">Send</button></p></form>`;
  return { title: "Can't find your card?", html: frame(ctx, settings, c, count, body) };
}

// ---------------------------------------------------------------------------
// JSON for the theme app blocks
// ---------------------------------------------------------------------------

async function api(ctx: StorefrontContext, what: string, settings: BuylistSettingsData) {
  if (!settings.open) return { open: false, items: [] };
  if (what === "hotlist") {
    const res = await searchBuylist(ctx.shop, { q: "", hotOnly: true, page: 1 }, 16);
    return {
      open: true,
      items: res.cards.map((card) => {
        const nm = card.options.find((o) => o.condition === "NM" || o.condition === "") ?? card.options[0];
        return { id: card.id, name: card.name, set: card.setName, number: card.number, image: card.imageUrl, cash: nm?.cash ?? null, credit: nm?.credit ?? null, url: url(ctx, "", { q: `${card.name} ${card.number ?? ""}`.trim() }) };
      }),
    };
  }
  if (what === "sets") {
    const lines = await getBuylistLines(ctx.shop);
    const games = [...new Set(lines.filter((l) => !l.settings.hidden && !l.settings.hotlistOnly).map((l) => l.game))];
    const sets = await prisma.catalogSet.findMany({
      where: { game: { in: games }, isSupplemental: false, publishedOn: { lte: new Date() } },
      orderBy: { publishedOn: "desc" },
      take: 12,
      select: { id: true, name: true, game: true, code: true },
    });
    return { open: true, items: sets.map((st) => ({ ...st, game: GAME_LABELS[st.game] ?? st.game, url: url(ctx, "", { set: st.id }) })) };
  }
  return { error: "unknown" };
}

/** A full page for the standalone buylist (outside the theme). */
export function standaloneDocument(title: string, storeName: string, html: string) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${h(title)} · ${h(storeName)}</title><meta name="robots" content="noindex"></head><body style="margin:0;background:#fafafa">${html}</body></html>`;
}

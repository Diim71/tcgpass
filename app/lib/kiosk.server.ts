// In-store kiosk: a full-screen page for a tablet where customers browse the
// singles in stock and send an order to the counter as an unpaid draft order.
import { randomBytes } from "node:crypto";
import type { Prisma } from "@prisma/client";
import prisma from "../db.server";
import { GAME_LABELS } from "./catalog/templates";
import { isGradedListing } from "./pricing/eligibility";
import { gql, type AdminClient } from "./sync.server";
import { h } from "./buylist/storefront.server";
import { kioskWithDefaults, type KioskSettingsData } from "./kiosk";

export const newKioskKey = () => randomBytes(15).toString("base64url");

export async function getKioskSettings(shop: string): Promise<KioskSettingsData> {
  const row = await prisma.kioskSettings.findUnique({ where: { shop } });
  const settings = kioskWithDefaults(row?.settings);
  if (!settings.key) {
    settings.key = newKioskKey();
    await saveKioskSettings(shop, settings);
  }
  return settings;
}

export async function saveKioskSettings(shop: string, settings: KioskSettingsData) {
  const data = settings as unknown as Prisma.InputJsonValue;
  await prisma.kioskSettings.upsert({ where: { shop }, create: { shop, settings: data }, update: { settings: data } });
}

/** The kiosk link's path, e.g. /kiosk/my-store/<key>. */
export const kioskPath = (shop: string, key: string) => `/kiosk/${shop.replace(/\.myshopify\.com$/, "")}/${key}`;

export interface KioskProduct {
  id: string;
  title: string;
  imageUrl: string | null;
  setName: string | null;
  number: string | null;
  game: string | null;
  badges: string[];
  graded: boolean;
  variants: { id: string; title: string; price: number; stock: number }[];
}

const PAGE_SIZE = 24;

/** Products the kiosk can show: singles from the catalog, and products in singles product lines. */
async function singlesProductIds(shop: string, games: string[]) {
  const [links, lineProducts] = await Promise.all([
    prisma.$queryRaw<{ productId: string }[]>`
      SELECT DISTINCT l."productId" FROM "CatalogLink" l JOIN "CatalogCard" c ON c.id = l."cardId"
      WHERE l.shop = ${shop} AND l.condition <> '' AND c."isSealed" = false AND c.game = ANY(${games})`,
    prisma.product.findMany({ where: { shop, productLine: { kind: "SINGLES", game: { in: games } } }, select: { id: true } }),
  ]);
  return [...new Set([...links.map((l) => l.productId), ...lineProducts.map((p) => p.id)])];
}

export async function browseKiosk(
  shop: string,
  settings: KioskSettingsData,
  params: { q: string; game: string; page: number },
): Promise<{ products: KioskProduct[]; hasMore: boolean }> {
  const games = params.game && settings.games.includes(params.game) ? [params.game] : settings.games;
  if (!games.length) return { products: [], hasMore: false };
  const ids = await singlesProductIds(shop, games);
  const words = params.q.trim().split(/\s+/).filter(Boolean).slice(0, 6);
  const where: Prisma.ProductWhereInput = {
    shop,
    id: { in: ids },
    ...(settings.activeOnly ? { status: "ACTIVE" } : {}),
    ...(settings.inStockOnly ? { variants: { some: { inventoryQuantity: { gt: 0 } } } } : {}),
    ...(words.length ? { AND: words.map((w) => ({ OR: [{ title: { contains: w, mode: "insensitive" as const } }, { tags: { has: w } }] })) } : {}),
  };
  const rows = await prisma.product.findMany({
    where,
    include: { variants: { orderBy: { position: "asc" } } },
    orderBy: [{ shopifyUpdatedAt: "desc" }, { title: "asc" }],
    skip: (params.page - 1) * PAGE_SIZE,
    take: PAGE_SIZE + 1,
  });
  const page = rows.slice(0, PAGE_SIZE);
  const links = await prisma.catalogLink.findMany({ where: { shop, productId: { in: page.map((p) => p.id) } }, select: { productId: true, cardId: true } });
  const cards = await prisma.catalogCard.findMany({
    where: { id: { in: [...new Set(links.map((l) => l.cardId))] } },
    select: { id: true, number: true, game: true, set: { select: { name: true } } },
  });
  const cardOf = new Map(links.map((l) => [l.productId, cards.find((c) => c.id === l.cardId)]));
  const badgeTags = settings.badgeTags.map((t) => t.toLowerCase());
  return {
    hasMore: rows.length > PAGE_SIZE,
    products: page.map((p) => {
      const card = cardOf.get(p.id);
      return {
        id: p.id,
        title: p.title,
        imageUrl: p.imageUrl,
        setName: card?.set.name ?? null,
        number: card?.number ?? null,
        game: card ? (GAME_LABELS[card.game] ?? card.game) : null,
        badges: p.tags.filter((t) => badgeTags.includes(t.toLowerCase())),
        graded: isGradedListing(p),
        variants: p.variants
          .filter((v) => !settings.inStockOnly || v.inventoryQuantity > 0)
          .map((v) => ({ id: v.id, title: v.title === "Default Title" ? "" : v.title, price: Number(v.price), stock: Math.max(0, v.inventoryQuantity) })),
      };
    }),
  };
}

export async function kioskLocations(shop: string, settings: KioskSettingsData) {
  const all = await prisma.location.findMany({ where: { shop, isActive: true }, orderBy: { name: "asc" } });
  return settings.locationIds.length ? all.filter((l) => settings.locationIds.includes(l.id)) : all;
}

const DRAFT = `#graphql
  mutation KioskDraft($input: DraftOrderInput!) {
    draftOrderCreate(input: $input) {
      draftOrder { id name }
      userErrors { field message }
    }
  }`;

export interface KioskOrderInput {
  items: { variantId: string; quantity: number }[];
  name: string;
  email?: string;
  phone?: string;
  locationId?: string;
}

/** Sends a kiosk cart to the counter as an unpaid draft order. */
export async function createKioskOrder(
  admin: AdminClient,
  shop: string,
  settings: KioskSettingsData,
  input: KioskOrderInput,
): Promise<{ ok: true; name: string; message: string } | { ok: false; errors: string[] }> {
  const errors: string[] = [];
  const name = (input.name ?? "").trim().slice(0, 80);
  const email = (input.email ?? "").trim().slice(0, 120);
  const phone = (input.phone ?? "").trim().slice(0, 40);
  if (!name) errors.push("Enter your name so we can find your order.");
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.push("The email address isn't valid.");
  const wanted = new Map<string, number>();
  for (const i of (input.items ?? []).slice(0, 100)) {
    const q = Math.round(Number(i.quantity));
    if (typeof i.variantId === "string" && q > 0) wanted.set(i.variantId, Math.min(99, (wanted.get(i.variantId) ?? 0) + q));
  }
  if (!wanted.size) errors.push("Your cart is empty.");
  const locations = await kioskLocations(shop, settings);
  const location = locations.find((l) => l.id === input.locationId) ?? (locations.length === 1 ? locations[0] : null);
  if (locations.length > 1 && !location) errors.push("Choose where you'll pick up your order.");
  if (errors.length) return { ok: false, errors };

  // Only products the kiosk shows can be ordered, at most what's in stock.
  const allowed = new Set(await singlesProductIds(shop, settings.games));
  const variants = await prisma.variant.findMany({
    where: { shop, id: { in: [...wanted.keys()] } },
    include: { product: { select: { id: true, title: true, status: true } } },
  });
  const lineItems: { variantId: string; quantity: number }[] = [];
  for (const [variantId, quantity] of wanted) {
    const v = variants.find((x) => x.id === variantId);
    if (!v || !allowed.has(v.product.id) || (settings.activeOnly && v.product.status !== "ACTIVE")) {
      errors.push("A card in your cart is no longer available. Please remove it.");
      continue;
    }
    if (settings.inStockOnly && quantity > v.inventoryQuantity) {
      errors.push(`Only ${Math.max(0, v.inventoryQuantity)} of ${v.product.title} left.`);
      continue;
    }
    lineItems.push({ variantId, quantity });
  }
  if (errors.length) return { ok: false, errors };

  const data = await gql(admin, DRAFT, {
    input: {
      lineItems,
      ...(email ? { email } : {}),
      ...(phone ? { phone } : {}),
      note: [`Kiosk order for ${name}`, phone && `Phone: ${phone}`, location && `Pickup: ${location.name}`].filter(Boolean).join("\n"),
      tags: ["kiosk"],
    },
  });
  const errs = data.draftOrderCreate.userErrors as { message: string }[];
  if (errs.length) return { ok: false, errors: errs.map((e) => e.message) };
  const draft = data.draftOrderCreate.draftOrder as { id: string; name: string };
  return { ok: true, name: draft.name, message: settings.postPurchaseMessage.replaceAll("{{order}}", draft.name).replaceAll("{{name}}", name) };
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

const money = (n: number) => `${n.toFixed(2)} $`;
/** JSON that is safe inside a <script> element. */
const scriptJson = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");

export function renderKiosk(opts: {
  storeName: string;
  base: string;
  buylistUrl: string | null;
  settings: KioskSettingsData;
  products: KioskProduct[];
  hasMore: boolean;
  q: string;
  game: string;
  page: number;
  locations: { id: string; name: string }[];
}) {
  const { settings: s, products } = opts;
  const link = (params: Record<string, string | number>) => {
    const u = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== "" && v !== 1) u.set(k, String(v));
    const qs = u.toString();
    return `${opts.base}${qs ? `?${qs}` : ""}`;
  };
  const tabs =
    s.games.length > 1
      ? `<nav class="tabs"><a href="${h(link({ q: opts.q }))}" class="${opts.game ? "" : "on"}">All</a>${s.games
          .map((g) => `<a href="${h(link({ q: opts.q, game: g }))}" class="${opts.game === g ? "on" : ""}">${h(GAME_LABELS[g] ?? g)}</a>`)
          .join("")}</nav>`
      : "";
  const grid = products.length
    ? `<div class="grid">${products
        .map((p) => {
          const from = p.variants.length ? Math.min(...p.variants.map((v) => v.price)) : null;
          const stock = p.variants.reduce((n, v) => n + v.stock, 0);
          return `<button class="card" data-id="${h(p.id)}">${p.imageUrl ? `<img src="${h(p.imageUrl)}" alt="" loading="lazy">` : `<div class="noimg"></div>`}<span class="badges">${p.graded ? `<b class="badge graded">Graded</b>` : ""}${p.badges
            .map((b) => `<b class="badge">${h(b)}</b>`)
            .join("")}</span><span class="t">${h(p.title)}</span><span class="m">${h([p.setName, p.number && `#${p.number}`].filter(Boolean).join(" · "))}</span><span class="p">${from === null ? "Sold out" : `${p.variants.length > 1 ? "From " : ""}${money(from)}`}${stock ? ` <small>${stock} in stock</small>` : ""}</span></button>`;
        })
        .join("")}</div>`
    : `<p class="empty">${opts.q ? "No cards match your search." : "No cards to show."}</p>`;
  const pager = `<div class="pager">${opts.page > 1 ? `<a href="${h(link({ q: opts.q, game: opts.game, page: opts.page - 1 }))}">‹ Previous</a>` : ""}${opts.hasMore ? `<a href="${h(link({ q: opts.q, game: opts.game, page: opts.page + 1 }))}">Next ›</a>` : ""}</div>`;
  const locationField =
    opts.locations.length > 1
      ? `<label>Pickup<select name="locationId" required>${opts.locations.map((l) => `<option value="${h(l.id)}">${h(l.name)}</option>`).join("")}</select></label>`
      : "";

  const html = `
<header><a class="home" href="${h(opts.base)}">${h(opts.storeName)}</a>
<form class="search" action="${h(opts.base)}" method="get">${opts.game ? `<input type="hidden" name="game" value="${h(opts.game)}">` : ""}<input type="search" name="q" value="${h(opts.q)}" placeholder="Search a card: name, number or set" autocomplete="off"><button>Search</button></form>
${opts.buylistUrl ? `<a class="sell" href="${h(opts.buylistUrl)}">Sell us your cards</a>` : ""}
<button class="cartbtn" id="cartbtn">Cart <b id="cartcount">0</b></button></header>
<main><h1>${h(s.title)}</h1>${!opts.q && opts.page === 1 ? `<p class="welcome">${h(s.welcome)}</p>` : ""}${tabs}${grid}${pager}</main>
<dialog id="product"><div id="pbody"></div><button class="close" data-close>Close</button></dialog>
<dialog id="cart"><h2>Your cart</h2><div id="clines"></div>
<form id="checkout"><label>Your name<input name="name" required maxlength="80" autocomplete="off"></label><label>Email (optional)<input name="email" type="email" maxlength="120" autocomplete="off"></label><label>Phone (optional)<input name="phone" type="tel" maxlength="40" autocomplete="off"></label>${locationField}<p class="err" id="err"></p><button class="primary" id="send">Send my order to the counter</button></form>
<button class="close" data-close>Keep browsing</button></dialog>
<dialog id="done"><p id="donemsg"></p><button class="primary" data-close>Done</button></dialog>
<script type="application/json" id="data">${scriptJson({ products, idleMinutes: s.idleMinutes, base: opts.base })}</script>
<script>${KIOSK_JS}</script>`;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no"><meta name="robots" content="noindex"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes"><title>${h(s.title)} · ${h(opts.storeName)}</title><style>${KIOSK_CSS}</style></head><body>${html}</body></html>`;
}

const KIOSK_CSS = `
*{box-sizing:border-box}body{margin:0;font:16px/1.4 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f4f4f5;color:#18181b;-webkit-user-select:none;user-select:none;overscroll-behavior:none}
header{position:sticky;top:0;z-index:5;display:flex;gap:12px;align-items:center;padding:12px 16px;background:#18181b;color:#fff}
header a{color:#fff;text-decoration:none}.home{font-weight:700;font-size:18px;white-space:nowrap}
.search{flex:1;display:flex;gap:8px}.search input{flex:1;font-size:18px;padding:12px 14px;border-radius:10px;border:0}
button,.sell{font:inherit;cursor:pointer;border:0;border-radius:10px;padding:12px 16px;background:#e4e4e7;color:#18181b;text-decoration:none;white-space:nowrap}
.sell{background:#facc15}.cartbtn{background:#22c55e;color:#fff}.cartbtn b{background:#fff;color:#16a34a;border-radius:99px;padding:0 8px;margin-left:4px}
main{padding:16px}h1{margin:4px 0 8px;font-size:24px}.welcome{margin:0 0 12px;color:#52525b}
.tabs{display:flex;gap:8px;margin:0 0 12px}.tabs a{padding:8px 14px;border-radius:99px;background:#e4e4e7;color:#18181b;text-decoration:none}.tabs a.on{background:#18181b;color:#fff}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:12px}
.card{display:flex;flex-direction:column;gap:4px;text-align:left;background:#fff;padding:10px;border-radius:12px;position:relative;box-shadow:0 1px 2px #0001}
.card img,.noimg{width:100%;aspect-ratio:5/7;object-fit:contain;background:#f4f4f5;border-radius:8px}
.badges{position:absolute;top:14px;left:14px;display:flex;flex-wrap:wrap;gap:4px}.badge{background:#2563eb;color:#fff;font-size:12px;padding:2px 8px;border-radius:99px}.badge.graded{background:#7c3aed}
.t{font-weight:600}.m{color:#71717a;font-size:14px}.p{font-weight:700}.p small{font-weight:400;color:#71717a}
.pager{display:flex;justify-content:space-between;margin:16px 0}.pager a{padding:12px 18px;background:#fff;border-radius:10px;color:#18181b;text-decoration:none}
.empty{padding:40px;text-align:center;color:#71717a}
dialog{border:0;border-radius:16px;padding:20px;width:min(640px,94vw);max-height:90vh}dialog::backdrop{background:#0008}
.pd{display:flex;gap:16px}.pd img{width:220px;border-radius:10px}.pd h2{margin:0 0 4px}
.v{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:10px 0;border-bottom:1px solid #e4e4e7}
.primary{background:#16a34a;color:#fff;font-weight:600}.close{margin-top:12px;width:100%}
label{display:block;margin:10px 0}label input,label select{display:block;width:100%;font-size:18px;padding:10px;border:1px solid #d4d4d8;border-radius:8px;margin-top:4px;-webkit-user-select:text;user-select:text}
.err{color:#dc2626}.line{display:flex;justify-content:space-between;gap:8px;align-items:center;padding:8px 0;border-bottom:1px solid #e4e4e7}.qty button{padding:6px 12px}
#send{width:100%;margin-top:8px}
@media (max-width:640px){.pd{flex-direction:column}.pd img{width:100%}header{flex-wrap:wrap}}`;

const KIOSK_JS = `
(function(){
var D=JSON.parse(document.getElementById('data').textContent);
var byId={};D.products.forEach(function(p){byId[p.id]=p});
var KEY='tcgpass-kiosk-cart';
function load(){try{return JSON.parse(localStorage.getItem(KEY))||[]}catch(e){return[]}}
function save(c){localStorage.setItem(KEY,JSON.stringify(c));render()}
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
function money(n){return n.toFixed(2)+' $'}
function count(){return load().reduce(function(n,i){return n+i.quantity},0)}
function render(){document.getElementById('cartcount').textContent=count();var c=load(),t=0;
 document.getElementById('clines').innerHTML=c.length?c.map(function(i,ix){t+=i.price*i.quantity;return '<div class="line"><span>'+esc(i.title)+(i.variant?' · '+esc(i.variant):'')+'<br><small>'+money(i.price)+'</small></span><span class="qty"><button data-dec="'+ix+'">−</button> '+i.quantity+' <button data-inc="'+ix+'">+</button></span></div>'}).join('')+'<p><b>Total '+money(t)+'</b> (taxes at the counter)</p>':'<p>Your cart is empty.</p>';
 document.getElementById('checkout').style.display=c.length?'':'none'}
function add(p,v){var c=load(),f=c.find(function(i){return i.variantId===v.id});
 if(f){if(f.quantity<v.stock||!v.stock)f.quantity++}else c.push({variantId:v.id,title:p.title,variant:v.title,price:v.price,stock:v.stock,quantity:1});save(c)}
document.addEventListener('click',function(e){var el=e.target.closest('[data-id],[data-add],[data-inc],[data-dec],[data-close],#cartbtn');if(!el)return;
 if(el.dataset.id){var p=byId[el.dataset.id];var b=document.getElementById('pbody');
  b.innerHTML='<div class="pd">'+(p.imageUrl?'<img src="'+esc(p.imageUrl)+'" alt="">':'')+'<div><h2>'+esc(p.title)+'</h2><p>'+esc([p.game,p.setName,p.number&&('#'+p.number)].filter(Boolean).join(' · '))+'</p><p>'+(p.graded?'<b class="badge graded">Graded</b> ':'')+p.badges.map(function(t){return '<b class="badge">'+esc(t)+'</b>'}).join(' ')+'</p>'+(p.variants.length?p.variants.map(function(v){return '<div class="v"><span>'+esc(v.title||'—')+'<br><small>'+v.stock+' in stock</small></span><b>'+money(v.price)+'</b><button class="primary" data-add="'+esc(p.id)+'|'+esc(v.id)+'">Add to cart</button></div>'}).join(''):'<p>Sold out</p>')+'</div></div>';
  document.getElementById('product').showModal()}
 else if(el.dataset.add){var parts=el.dataset.add.split('|');var pp=byId[parts[0]];var vv=pp.variants.find(function(x){return x.id===parts[1]});add(pp,vv);el.textContent='Added ✓'}
 else if(el.dataset.inc!=null){var c=load();var i=c[+el.dataset.inc];if(!i.stock||i.quantity<i.stock)i.quantity++;save(c)}
 else if(el.dataset.dec!=null){var c2=load();var j=c2[+el.dataset.dec];j.quantity--;save(c2.filter(function(x){return x.quantity>0}))}
 else if(el.hasAttribute('data-close')){el.closest('dialog').close()}
 else if(el.id==='cartbtn'){render();document.getElementById('err').textContent='';document.getElementById('cart').showModal()}});
document.getElementById('checkout').addEventListener('submit',function(e){e.preventDefault();var f=e.target,btn=document.getElementById('send');btn.disabled=true;
 var body={items:load().map(function(i){return{variantId:i.variantId,quantity:i.quantity}}),name:f.name.value,email:f.email.value,phone:f.phone.value,locationId:f.locationId?f.locationId.value:''};
 fetch(location.pathname,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}).then(function(r){return r.json()}).then(function(r){btn.disabled=false;
  if(!r.ok){document.getElementById('err').textContent=(r.errors||['Something went wrong.']).join(' ');return}
  localStorage.removeItem(KEY);f.reset();render();document.getElementById('cart').close();document.getElementById('donemsg').textContent=r.message;document.getElementById('done').showModal()})
 .catch(function(){btn.disabled=false;document.getElementById('err').textContent='Could not send the order. Please ask at the counter.'})});
// Back to the start after a while without touches, so the next customer starts fresh.
var idle;function reset(){clearTimeout(idle);idle=setTimeout(function(){localStorage.removeItem(KEY);if(location.href!==location.origin+D.base)location.href=D.base;else{document.querySelectorAll('dialog[open]').forEach(function(d){d.close()});render()}},D.idleMinutes*60000)}
['click','touchstart','keydown','scroll'].forEach(function(t){document.addEventListener(t,reset,{passive:true})});reset();
document.addEventListener('contextmenu',function(e){e.preventDefault()});
document.addEventListener('click',function once(){var el=document.documentElement;if(!document.fullscreenElement&&el.requestFullscreen)el.requestFullscreen().catch(function(){});document.removeEventListener('click',once)});
render();})();`;

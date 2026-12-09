# Plan: a StorePass-style Shopify app for your TCG store

## 1. What StorePass does (from its documentation)

StorePass is a back-office system for trading card game shops that runs alongside Shopify. Its main parts:

| Area | What it does |
|---|---|
| **Catalog & product creation** | A built-in card database (sets, rarities, finishes such as foil and non-foil, images). You pick cards or whole sets and it creates Shopify products using your naming, SKU, tag, vendor, description, image and variant templates. Background tasks with statuses (queued, processing, succeeded, failed…). "Bulk Standardize" rebuilds existing listings from the templates. Flags listings that are disconnected or have the wrong finish. |
| **Retail pricing automation** | Price rules for each product line (e.g. MTG singles, Pokémon singles), using TCGplayer market and low prices. Rule sets apply by price, name, set, rarity, date or stock. Price locks, approval holds for big changes, price protection ("higher of low or market"), and it never pushes zero or missing prices. |
| **Buylist (trade-ins)** | A public "we buy cards" page. Customers search, add cards with a condition, and check out choosing cash or store credit (credit pays a % more) and a drop-off method. Staff review, edit, approve or reject the submission, and payment or Shopify store credit is issued. Also: per-line pricing rules (percentage of retail or flat), condition grades with discounts, a hotlist, minimum offers, checkout minimums, quantity limits, a submission agreement and signature, email templates for each status, customer accounts with history, a decklist builder, and a page builder for the buylist home page. |
| **Point of sale** | Its own POS (carts, tenders, receipts, picking sheets, Stripe Terminal readers, staff PINs) and a **kiosk mode**: an in-store tablet where customers browse stock or start a buylist, with orders created unpaid for the counter. |
| **Storefront** | A card-aware search with filters by game, set, rarity, finish and condition, plus synonyms, badges and sort options. A "Smart Page Builder" for collection landing pages. |
| **Account** | Staff accounts, per-feature permissions, activity logs. |
| **Integrations** | Shopify sync (products, collections, customers, orders, locations, store credit), TCGplayer prices, Stripe. BigCommerce is also supported, but you don't need it. |

The docs list about 60 articles. I read the 10 section overviews and the key pages: buylist settings, buylist price rules, kiosk mode, Stripe Terminal and the page builder. The remaining articles cover detail within these same features, and I'll read them while building each phase.

## 2. Key design decisions (my recommendations)

1. **A custom Shopify app for your store only**, not one listed on the App Store. You install it with one link. There's no app review, and it can't be used by anyone else.
2. **Stack:** Shopify's official app template (React Router/Remix, Polaris admin UI, embedded in Shopify admin), Postgres through Prisma, and a background job worker for syncs and price updates.
3. **Hosting:** Fly.io, Render or Railway, roughly $10–30/month for the app, database and worker. Shopify does not host apps.
4. **Use Shopify where it already does the job, rather than rebuilding it.** You get the same features with less to maintain:
   - **POS:** use **Shopify POS** (it already handles carts, tenders, receipts, card readers and staff PINs) and add a **POS UI extension** for the TCG parts: buylist intake at the counter, store credit lookup and payout, and quick card lookup. Rebuilding a full POS with Stripe Terminal is a large project that would duplicate what you already have.
   - **Store credit:** use Shopify's **native store credit** (customers spend it at online checkout and in POS).
   - **Page builder:** **theme app blocks** that you place and edit in Shopify's theme editor (buylist home, hotlist, card search) instead of a separate builder.
   - **Staff:** use the Shopify staff accounts you already have, plus app-level roles (for example, Buylist reviewer or Pricing admin) and an activity log.
5. **Card data and prices:** TCGplayer's own API is closed to new developers. Instead:
   - **Scryfall** for MTG (free; a full card list is downloaded daily).
   - **TCGCSV** (a free daily mirror of TCGplayer categories, products and market/low/mid prices) for Pokémon, Lorcana, One Piece, Yu-Gi-Oh!, Flesh and Blood and others.
   - Optional per-game APIs (pokemontcg.io, YGOPRODeck) for better images and metadata.
   - Card images are used under each source's terms, with attribution where required.
6. **Storefront pieces** are built as a **theme app extension**, so nothing in your theme is overwritten, plus an **app proxy** (`yourstore.com/apps/buylist`). The buylist then lives on your own domain and uses your theme's look.

## 3. Phases

Each phase ends with something you can install and test on a development store before it goes near your live store.

### Phase 0: Foundations
- Scaffold the app, database and job worker, and set up hosting and a dev store.
- **Product lines** (for example, "MTG Singles" = product type X + tags Y), used by every other module.
- Shopify sync: products, collections, customers, locations, orders, kept current by webhooks, with manual "Sync…" buttons.
- Admin shell with navigation, settings, app roles and the activity log.
- **You can test:** the app opens in your Shopify admin and shows your synced inventory, grouped by product line.

### Phase 1: Catalog & product creation
- Import card data for your chosen games: sets, cards, printings, finishes, rarities, images.
- Catalog browser with filters (game, set, rarity, finish), and "Create product" for one card or "Create products" for a filtered set.
- Product Creation Settings: templates for title, SKU, vendor, tags, description, image, status, and variants (condition × finish), with a live preview.
- Task queue and Task Monitor (queued, processing, succeeded, skipped, failed, completed with errors).
- Linking existing listings to catalog cards: an "Imported" label, a "Finish warning", and a fix action. **Bulk Standardize.**
- **You can test:** create a whole set as products in a couple of clicks.

### Phase 2: Retail pricing automation
- Daily price import (market, low, mid) for each printing and finish.
- Retail rules per product line: base price source, multiplier or markup, rounding (.49/.99), minimum price, condition discounts (NM/LP/MP/HP/DMG), and rule sets by price, name, set, rarity, release date or stock, matched bottom to top.
- Safety: price locks, an approval queue for changes over X%, price protection (higher of low and market), and never pushing zero or missing prices.
- Actions: Update Prices (for a product line or a filtered selection), set a price manually, Lock or Unlock all. Runs on a schedule.
- **You can test:** prices update automatically every night, with a report of what changed.

### Phase 3: Buylist core (the largest phase)
- Buylist settings, matching the StorePass tabs:
  - **Product lines** (product type, tags, exclude tags, hidden, checkout minimum, minimum offer, hotlist-only).
  - **Global settings** (credit %, quantity limits, cart sort).
  - **Drop-off options** and **payment types** (label, minimum and maximum, the customer field to collect, a default, and whether customers may change it).
- Buylist pricing rules: a percentage of retail or a flat price per condition, a credit bonus %, rule sets with criteria, Copy Rules, and Recalculate or Refresh offers.
- Storefront buylist on your domain:
  - search cards, choose a condition, see cash and credit offers, and add to a trade-in cart;
  - checkout with payment type, drop-off option, agreement text and signature;
  - customer login with submission history.
- Admin Submissions: a list with statuses, then review, edit quantity, condition or price, approve or reject, and receive the cards.
- Payout: **Shopify store credit is issued automatically**, or a cash or other payout is recorded. Optionally, received cards are added to inventory.
- Email templates for submitted, approved, rejected and credit-issued, each with a preview.
- **You can test:** the full trade-in flow from the customer's search to credit in their Shopify account.

### Phase 4: Buylist extras
- Hotlist (cards you're actively seeking, at boosted offers), hiding conditions from customers, staff-only grades, variable store-credit amounts, and a missing-card request form.
- **Decklist builder:** paste a decklist and get an instant offer for the whole list.
- Theme app blocks for buylist home sections: banner, hotlist carousel, featured sets, FAQ.

### Phase 5: In-store (POS + kiosk)
- **Shopify POS UI extension:**
  - staff buylist intake at the counter (scan or search cards, set condition, show offer, pay in credit or cash);
  - a customer's credit balance and submission history;
  - price lookup.
- **Kiosk mode:** a locked, full-screen web page for an in-store tablet.
  - Customers browse in-stock singles (product detail modal, tag badges) or start a buylist.
  - Orders are created as unpaid draft orders for the counter.
  - Settings: in-stock only, active only, which locations can be chosen, and a post-purchase message.
- Picking sheets for online orders that list singles by set and collector number, so they're quicker to pull.
- Cost of goods sold recorded on items bought through the buylist.

### Phase 6: Storefront search & landing pages
- Card-aware search and filter page: game, set, rarity, finish, condition, price, in stock, with synonyms, badges and default sorts. Shopify's Search & Discovery app may cover much of this if your product data (metafields) is clean, so I'll check that first.
- Theme app blocks for set and collection landing pages.

### Phase 7: Hardening & launch
- Permissions per role, audit log, error alerts, and limits on API usage.
- Data backups, a load test of price updates on your full inventory, and a deploy to production.
- A short guide for your staff.

**Not replicated:** StorePass's support-ticket system (that's their help desk for their customers) and BigCommerce support.

## 4. Order and effort

Phases 0 → 3 give you a working "StorePass core" (catalog, automated pricing, buylist with store credit), which is where most of the value is. Phases 4–7 can follow in any order you prefer.

Each phase is several focused working sessions. Phase 3 is the largest. I'll build one phase at a time, push it to a GitHub repo, and you test it on a dev store before we move on.

## 5. Decisions so far

- Games: Pokémon and One Piece first.
- Store: Les Cartes Fantastiques (live store, Shopify POS in-store).
- Hosting: Render free web service + Neon free Postgres. Code: github.com/Diim71/tcgpass.
- Trade-in payouts: **both store credit and cash**. Customers choose at checkout (credit pays a bonus %); staff can change it at review. Store credit goes to the customer's Shopify store credit account; cash payouts are recorded with who paid and when. Cash % and credit bonus % start as placeholders you set in Buylist settings.

## 6. What I needed from you before starting

1. **Which games and products?** For example: MTG singles, Pokémon singles, sealed product, Lorcana, One Piece, Yu-Gi-Oh!. This sets which card data I import first.
2. **A Shopify Partner account (free) and a development store** for testing. Installing on your live store comes at the end, with your OK.
3. **A GitHub repository** for the code. You can create an empty one, or I can create it if you connect GitHub to this session.
4. **Hosting choice:** Fly.io, Render or Railway. I recommend Render for simplicity.
5. **Shopify POS:** do you use it in-store already, and on which hardware? This decides whether Phase 5 builds on Shopify POS as I recommend.
6. **Your current buylist numbers**, if you have them: cash %, credit %, condition discounts. I'll use them as defaults; otherwise there will be placeholders for you to fill in.
7. **Running the app in development needs your machine:** `shopify app dev` logs in through your browser. I'll write all the code here, and you run one command locally, or we connect your computer to this session.

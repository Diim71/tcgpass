# TCGPass – setup

A private Shopify app for Les Cartes Fantastiques: card catalog, automated pricing,
buylist with store credit, POS tools. Built in phases (see `docs/plan.md`).

## Local development

1. Node 22+, a Postgres database, and the Shopify CLI (`npm i -g @shopify/cli`).
2. `npm install`
3. Create `.env` with `DATABASE_URL=postgresql://USER@localhost:5432/tcgpass`.
4. `npx prisma migrate dev`
5. `npm run config:link` once (connects this code to your app in the Shopify Dev Dashboard).
6. In two terminals: `npm run dev` (web app, opens the Shopify tunnel) and `npm run worker` (background tasks).

## Production (Render)

`render.yaml` creates the web service and the Postgres database. Set `SHOPIFY_API_KEY`,
`SHOPIFY_API_SECRET` and `SHOPIFY_APP_URL` on the service, then put the same URL in
`shopify.app.toml` (`application_url` and `[auth] redirect_urls`) and run `npm run deploy`
so Shopify knows the URL, scopes and webhooks.

## Checks

- `npm test` – unit tests plus database tests (needs `DATABASE_URL`)
- `npm run typecheck`, `npm run lint`, `npm run build`

## Code map

- `app/lib/productLines.ts` – product line matching rules
- `app/lib/shopifyMapping.ts` – Shopify bulk-export and webhook parsing
- `app/lib/sync.server.ts` – sync of products, collections and locations
- `app/lib/jobs.server.ts`, `app/lib/jobHandlers.server.ts`, `worker.ts` – background task queue
- `app/routes/app.*.tsx` – admin pages; `app/routes/webhooks.*.tsx` – Shopify webhooks

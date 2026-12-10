// The standalone buylist (outside the theme), and where tracking links in
// emails point: /buylist/<store handle>/..., e.g. /buylist/g70irk-5p/s/<token>.
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import prisma from "../db.server";
import { handleStorefront, standaloneDocument } from "../lib/buylist/storefront.server";
import { storeName as getStoreName } from "../lib/buylist/submissions.server";

async function serve(request: Request, store: string | undefined, splat: string | undefined) {
  if (!store || !/^[a-z0-9][a-z0-9-]*$/.test(store)) return new Response("Not found", { status: 404 });
  const shop = `${store}.myshopify.com`;
  const installed = await prisma.session.findFirst({ where: { shop }, select: { id: true } });
  if (!installed) return new Response("Not found", { status: 404 });
  const storeName = await getStoreName(null, shop);
  const result = await handleStorefront(request, { shop, base: `/buylist/${store}`, customerId: null, storeName }, splat ?? "");
  if ("redirect" in result) return new Response(null, { status: 303, headers: { Location: result.redirect } });
  if ("json" in result) return Response.json(result.json, { headers: { "Cache-Control": "public, max-age=300" } });
  return new Response(standaloneDocument(result.title, storeName, result.html), {
    status: result.status ?? 200,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" },
  });
}

export const loader = ({ request, params }: LoaderFunctionArgs) => serve(request, params.store, params["*"]);
export const action = ({ request, params }: ActionFunctionArgs) => serve(request, params.store, params["*"]);

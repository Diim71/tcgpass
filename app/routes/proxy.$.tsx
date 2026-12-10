// The buylist inside the online store's theme, through the Shopify app proxy:
// https://<store>/apps/buylist/... is forwarded here, signed by Shopify.
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { handleStorefront, type StorefrontContext } from "../lib/buylist/storefront.server";
import { gql } from "../lib/sync.server";

async function serve(request: Request, splat: string | undefined) {
  const { session, admin, liquid } = await authenticate.public.appProxy(request);
  if (!session) return new Response("This app isn't installed on this store.", { status: 404 });
  const params = new URL(request.url).searchParams;
  const base = (params.get("path_prefix") || "/apps/buylist").replace(/\/$/, "");
  const customerNumericId = params.get("logged_in_customer_id") || "";
  const customerId = /^\d+$/.test(customerNumericId) ? `gid://shopify/Customer/${customerNumericId}` : null;

  let customer: StorefrontContext["customer"] = null;
  let storeName = session.shop.replace(".myshopify.com", "");
  if (admin) {
    try {
      const data = await gql(
        admin,
        `query Ctx($id: ID!, $withCustomer: Boolean!) {
          shop { name }
          customer(id: $id) @include(if: $withCustomer) { displayName defaultEmailAddress { emailAddress } defaultPhoneNumber { phoneNumber } }
        }`,
        { id: customerId ?? "gid://shopify/Customer/0", withCustomer: !!customerId },
      );
      storeName = data.shop.name;
      if (data.customer)
        customer = {
          name: data.customer.displayName ?? "",
          email: data.customer.defaultEmailAddress?.emailAddress ?? "",
          phone: data.customer.defaultPhoneNumber?.phoneNumber ?? "",
        };
    } catch {
      // No customer access yet (scopes not approved): the form just isn't prefilled.
    }
  }

  const result = await handleStorefront(request, { shop: session.shop, base, customerId, customer, storeName }, splat ?? "");
  if ("redirect" in result) return new Response(null, { status: 303, headers: { Location: result.redirect } });
  if ("json" in result) return Response.json(result.json, { headers: { "Cache-Control": "public, max-age=300" } });
  return liquid(result.html, { status: result.status ?? 200, layout: true });
}

export const loader = ({ request, params }: LoaderFunctionArgs) => serve(request, params["*"]);
export const action = ({ request, params }: ActionFunctionArgs) => serve(request, params["*"]);

import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { onRequest } from "../lib/runner.server";
import { productFromWebhook } from "../lib/shopifyMapping";
import { deleteProduct, upsertProducts } from "../lib/sync.server";

// Keeps the product mirror current between full syncs.
// Topics: products/create, products/update, products/delete.
export const action = async ({ request }: ActionFunctionArgs) => {
  onRequest();
  const { shop, topic, payload } = await authenticate.webhook(request);

  if (topic === "PRODUCTS_DELETE") {
    await deleteProduct(shop, `gid://shopify/Product/${payload.id}`);
  } else if (topic === "PRODUCTS_CREATE" || topic === "PRODUCTS_UPDATE") {
    await upsertProducts(shop, [productFromWebhook(payload)]);
  }
  return new Response();
};

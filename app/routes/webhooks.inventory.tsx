import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { onRequest } from "../lib/runner.server";
import prisma from "../db.server";
import { gql } from "../lib/sync.server";

// inventory_levels/update: stock changes don't fire product webhooks, so
// refresh the total quantity of the variant(s) behind this inventory item.
export const action = async ({ request }: ActionFunctionArgs) => {
  onRequest();
  const { shop, payload, admin } = await authenticate.webhook(request);
  if (!admin || !payload?.inventory_item_id) return new Response();

  const data = await gql(
    admin,
    `#graphql
    query InventoryItemVariants($id: ID!) {
      inventoryItem(id: $id) { variants(first: 10) { nodes { id inventoryQuantity } } }
    }`,
    { id: `gid://shopify/InventoryItem/${payload.inventory_item_id}` },
  );
  for (const v of data.inventoryItem?.variants?.nodes ?? []) {
    await prisma.variant.updateMany({
      where: { shop, id: v.id },
      data: { inventoryQuantity: v.inventoryQuantity ?? 0 },
    });
  }
  return new Response();
};

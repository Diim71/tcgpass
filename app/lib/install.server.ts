import prisma from "../db.server";
import { enqueueJob } from "./jobs.server";

/** Queues the initial syncs the first time the app is opened on a shop. */
export async function onFirstInstall(shop: string) {
  const state = await prisma.shopState.findUnique({ where: { shop } });
  if (state) return;
  await prisma.shopState.create({ data: { shop } });
  await enqueueJob(shop, "SYNC_LOCATIONS", {}, { dedupe: true });
  await enqueueJob(shop, "SYNC_COLLECTIONS", {}, { dedupe: true });
  await enqueueJob(shop, "SYNC_PRODUCTS", { mode: "full" }, { dedupe: true, label: "Sync products (full)" });
}

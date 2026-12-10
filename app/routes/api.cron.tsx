import type { ActionFunctionArgs } from "react-router";
import { timingSafeEqual } from "node:crypto";
import prisma from "../db.server";
import { enqueueJob } from "../lib/jobs.server";
import { onRequest } from "../lib/runner.server";
import { isPricingPaused } from "../lib/pricing/run.server";

// Called nightly by .github/workflows/nightly.yml. Wakes the app and queues a
// catch-up sync for every installed shop. Protected by CRON_SECRET.
function authorized(request: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const given = (request.headers.get("authorization") ?? "").replace(
    /^Bearer\s+/i,
    "",
  );
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

export const action = async ({ request }: ActionFunctionArgs) => {
  if (!authorized(request))
    return new Response("Unauthorized", { status: 401 });
  onRequest();

  const shops = await prisma.session.findMany({
    where: { isOnline: false },
    distinct: ["shop"],
    select: { shop: true },
  });
  for (const { shop } of shops) {
    await enqueueJob(
      shop,
      "SYNC_PRODUCTS",
      { mode: "recent" },
      {
        dedupe: true,
        label: "Nightly catch-up sync",
        createdBy: "cron",
      },
    );
    // Daily repricing runs after the sync (jobs run in the order they were queued).
    if (
      !(await isPricingPaused(shop)) &&
      (await prisma.pricingProfile.count({ where: { shop, enabled: true } }))
    ) {
      await enqueueJob(
        shop,
        "UPDATE_PRICES",
        { trigger: "SCHEDULE" },
        {
          dedupe: true,
          label: "Daily price update",
          createdBy: "cron",
        },
      );
    }
  }
  return Response.json({ queued: shops.length });
};

export const loader = () => new Response("Method Not Allowed", { status: 405 });

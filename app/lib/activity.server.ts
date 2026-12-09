import type { Prisma } from "@prisma/client";
import prisma from "../db.server";

/** Records a staff or system action in the activity log. Never throws. */
export async function logActivity(
  shop: string,
  actor: string | null | undefined,
  action: string,
  summary: string,
  details?: Prisma.InputJsonValue,
) {
  try {
    await prisma.activityLog.create({
      data: { shop, actor: actor || "system", action, summary, details },
    });
  } catch (err) {
    console.error("Failed to write activity log", err);
  }
}

/** Shopify staff user id from an embedded-admin session token, when present. */
export function actorFromSessionToken(token: { sub?: string } | undefined | null): string | null {
  return token?.sub ? `staff:${token.sub}` : null;
}

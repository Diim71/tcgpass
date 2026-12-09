import { authenticate } from "../shopify.server";
import { actorFromSessionToken } from "./activity.server";
import { onRequest } from "./runner.server";

/** Authenticates an embedded-admin request and returns the shop and acting staff member. */
export async function requireAdmin(request: Request) {
  onRequest();
  const ctx = await authenticate.admin(request);
  const sessionToken = "sessionToken" in ctx ? (ctx.sessionToken as { sub?: string }) : null;
  return {
    ...ctx,
    shop: ctx.session.shop,
    actor: actorFromSessionToken(sessionToken),
  };
}

// Backend for the Shopify POS extension. Every request carries a POS session
// token; the shop comes from that token, never from the request.
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { authenticate, unauthenticated } from "../shopify.server";
import { customerSummary, posConfig, posIntake, posSearch, type IntakeInput } from "../lib/pos.server";

async function context(request: Request) {
  const { sessionToken, cors } = await authenticate.pos(request);
  const shop = new URL(String(sessionToken.dest)).hostname;
  const actor = `POS staff ${String(sessionToken.sub ?? "").replace("gid://shopify/User/", "#") || "(unknown)"}`;
  return { shop, actor, cors };
}

const fail = (message: string, status = 400) => Response.json({ error: message }, { status });

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { shop, cors } = await context(request);
  const url = new URL(request.url);
  const path = params["*"] ?? "";
  try {
    if (path === "config") return cors(Response.json(await posConfig(shop)));
    if (path === "search") return cors(Response.json({ cards: await posSearch(shop, url.searchParams.get("q") ?? "") }));
    if (path === "customer") {
      const id = url.searchParams.get("id");
      if (!id) return cors(fail("Missing customer"));
      const { admin } = await unauthenticated.admin(shop);
      const customer = await customerSummary(admin, shop, id);
      return cors(customer ? Response.json({ customer }) : fail("Customer not found", 404));
    }
    return cors(fail("Not found", 404));
  } catch (err) {
    return cors(fail(err instanceof Error ? err.message : String(err), 500));
  }
};

export const action = async ({ request, params }: ActionFunctionArgs) => {
  const { shop, actor, cors } = await context(request);
  const path = params["*"] ?? "";
  if (path !== "intake") return cors(fail("Not found", 404));
  try {
    const input = (await request.json()) as IntakeInput;
    const { admin } = await unauthenticated.admin(shop);
    const result = await posIntake(admin, shop, input, actor);
    return cors(Response.json(result, { status: result.ok ? 200 : 422 }));
  } catch (err) {
    return cors(fail(err instanceof Error ? err.message : String(err), 500));
  }
};

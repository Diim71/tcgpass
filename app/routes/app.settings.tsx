import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, useActionData, useLoaderData, useNavigation } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import { requireAdmin } from "../lib/admin.server";
import { enqueueJob } from "../lib/jobs.server";
import { logActivity } from "../lib/activity.server";
import { formatDateTime } from "../lib/format";

const SYNC_ACTIONS: Record<string, { type: string; payload?: object; summary: string }> = {
  "sync-all": { type: "SYNC_PRODUCTS", payload: { mode: "full" }, summary: "Started a full product sync" },
  "sync-recent": { type: "SYNC_PRODUCTS", payload: { mode: "recent" }, summary: "Started a recent-changes product sync" },
  "sync-collections": { type: "SYNC_COLLECTIONS", summary: "Started a collection sync" },
  "sync-locations": { type: "SYNC_LOCATIONS", summary: "Started a location sync" },
};

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop } = await requireAdmin(request);
  const [state, collections, locations, running] = await Promise.all([
    prisma.shopState.findUnique({ where: { shop } }),
    prisma.collection.count({ where: { shop } }),
    prisma.location.findMany({ where: { shop }, orderBy: { name: "asc" } }),
    prisma.job.findMany({
      where: { shop, status: { in: ["QUEUED", "PROCESSING"] } },
      select: { type: true },
    }),
  ]);
  return {
    shop,
    productsSyncedAt: state?.productsSyncedAt?.toISOString() ?? null,
    collectionsSyncedAt: state?.collectionsSyncedAt?.toISOString() ?? null,
    locationsSyncedAt: state?.locationsSyncedAt?.toISOString() ?? null,
    collections,
    locations: locations.map((l) => ({ id: l.id, name: l.name, isActive: l.isActive })),
    runningTypes: [...new Set(running.map((j) => j.type))],
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, actor } = await requireAdmin(request);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");
  const def = SYNC_ACTIONS[intent];
  if (!def) return { error: "Unknown action" };

  const job = await enqueueJob(shop, def.type, def.payload ?? {}, {
    createdBy: actor,
    dedupe: true,
    label: def.type === "SYNC_PRODUCTS" ? `Sync products (${(def.payload as { mode: string }).mode})` : undefined,
  });
  await logActivity(shop, actor, `sync.${intent}`, def.summary, { jobId: job.id });
  return { queued: job.label };
};

function SyncButton({ intent, label, busy }: { intent: string; label: string; busy: boolean }) {
  return (
    <Form method="post">
      <input type="hidden" name="intent" value={intent} />
      <s-button type="submit" {...(busy ? { disabled: true } : {})}>
        {label}
      </s-button>
    </Form>
  );
}

export default function Settings() {
  const data = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const navigation = useNavigation();
  const submitting = navigation.state !== "idle";
  const productsRunning = data.runningTypes.includes("SYNC_PRODUCTS");

  return (
    <s-page heading="Settings & sync">
      {result && "queued" in result && (
        <s-banner tone="success">
          “{result.queued}” was added to the queue. Follow it on the <s-link href="/app/tasks">Tasks</s-link> page.
        </s-banner>
      )}

      <s-section heading="Products">
        <s-paragraph>
          The app keeps its own copy of your Shopify products so it can match them to product lines, price them and
          offer them on the buylist. Product edits and stock changes arrive automatically through webhooks; use these
          buttons for the first import or if something looks out of date.
        </s-paragraph>
        <s-paragraph>
          <s-text type="strong">Last product sync:</s-text> {formatDateTime(data.productsSyncedAt)}
          {productsRunning && " (a sync is running now)"}
        </s-paragraph>
        <s-stack direction="inline" gap="base">
          <SyncButton intent="sync-all" label="Sync all products" busy={submitting || productsRunning} />
          <SyncButton intent="sync-recent" label="Sync recent changes only" busy={submitting || productsRunning} />
        </s-stack>
      </s-section>

      <s-section heading="Collections">
        <s-paragraph>
          {data.collections} collections synced · last sync {formatDateTime(data.collectionsSyncedAt)}
        </s-paragraph>
        <SyncButton
          intent="sync-collections"
          label="Sync collections"
          busy={submitting || data.runningTypes.includes("SYNC_COLLECTIONS")}
        />
      </s-section>

      <s-section heading="Locations">
        {data.locations.length === 0 ? (
          <s-paragraph>No locations synced yet.</s-paragraph>
        ) : (
          <s-unordered-list>
            {data.locations.map((l) => (
              <s-list-item key={l.id}>
                {l.name} {l.isActive ? "" : "(inactive)"}
              </s-list-item>
            ))}
          </s-unordered-list>
        )}
        <s-paragraph>Last sync {formatDateTime(data.locationsSyncedAt)}</s-paragraph>
        <SyncButton
          intent="sync-locations"
          label="Sync locations"
          busy={submitting || data.runningTypes.includes("SYNC_LOCATIONS")}
        />
      </s-section>

      <s-section slot="aside" heading="Store">
        <s-paragraph>{data.shop}</s-paragraph>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);

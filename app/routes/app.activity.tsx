import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData, useSearchParams } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import { requireAdmin } from "../lib/admin.server";
import { formatDateTime } from "../lib/format";

const PAGE_SIZE = 50;

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop } = await requireAdmin(request);
  const url = new URL(request.url);
  const page = Math.max(1, Number(url.searchParams.get("page") ?? 1) || 1);
  const [entries, total] = await Promise.all([
    prisma.activityLog.findMany({
      where: { shop },
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
    }),
    prisma.activityLog.count({ where: { shop } }),
  ]);
  return {
    page,
    hasNext: page * PAGE_SIZE < total,
    entries: entries.map((e) => ({
      id: e.id,
      actor: e.actor === "system" ? "System" : e.actor.startsWith("staff:") ? `Staff #${e.actor.slice(6)}` : e.actor,
      summary: e.summary,
      action: e.action,
      createdAt: e.createdAt.toISOString(),
    })),
  };
};

export default function Activity() {
  const data = useLoaderData<typeof loader>();
  const [, setParams] = useSearchParams();

  return (
    <s-page heading="Activity log">
      <s-section padding="none">
        {data.entries.length === 0 ? (
          <s-box padding="base">
            <s-paragraph>Nothing recorded yet.</s-paragraph>
          </s-box>
        ) : (
          <s-table>
            <s-table-header-row>
              <s-table-header listSlot="primary">What happened</s-table-header>
              <s-table-header>Who</s-table-header>
              <s-table-header>When</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {data.entries.map((e) => (
                <s-table-row key={e.id}>
                  <s-table-cell>{e.summary}</s-table-cell>
                  <s-table-cell>{e.actor}</s-table-cell>
                  <s-table-cell>{formatDateTime(e.createdAt)}</s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        )}
      </s-section>
      <s-stack direction="inline" gap="base">
        {data.page > 1 && <s-button onClick={() => setParams({ page: String(data.page - 1) })}>Previous</s-button>}
        {data.hasNext && <s-button onClick={() => setParams({ page: String(data.page + 1) })}>Next</s-button>}
      </s-stack>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);

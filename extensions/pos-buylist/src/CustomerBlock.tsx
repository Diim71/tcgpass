import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { api, money, type PosCustomer } from "./api";

export default async () => {
  render(<Block />, document.body);
};

function Block() {
  const [customer, setCustomer] = useState<PosCustomer | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api
      .customer(shopify.customer.id)
      .then(setCustomer)
      .catch((e) => setError(String(e.message ?? e)));
  }, []);
  const balance = customer?.credit.reduce((n, a) => n + a.amount, 0) ?? 0;
  return (
    <s-pos-block heading="Store credit & trade-ins">
      <s-button slot="secondary-actions" onClick={() => shopify.action.presentModal()}>
        Buy cards from this customer
      </s-button>
      <s-stack direction="block" gap="small">
        {error && <s-text tone="critical">{error}</s-text>}
        {!customer && !error && <s-text color="subdued">Loading…</s-text>}
        {customer && (
          <>
            <s-text type="strong">Store credit: {money(balance)}</s-text>
            {!customer.submissions.length && <s-text color="subdued">No trade-ins yet.</s-text>}
            {customer.submissions.slice(0, 5).map((s) => (
              <s-text key={s.id}>
                #{s.number} · {new Date(s.createdAt).toLocaleDateString()} · {s.count} cards · {money(s.total)} · {s.statusLabel}
              </s-text>
            ))}
          </>
        )}
      </s-stack>
    </s-pos-block>
  );
}

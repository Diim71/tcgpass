// The screens shared by the home tile modal and the customer modal:
// search, card details, the trade-in list, checkout and the result.
import { useEffect, useState } from "preact/hooks";
import { api, money, type IntakeResult, type PosCard, type PosConfig } from "./api";

type Mode = "TRADE" | "PRICE";
type Screen = "SEARCH" | "CARD" | "LIST" | "CHECKOUT" | "DONE";

interface ListItem {
  key: string;
  cardId: number;
  name: string;
  setName: string;
  number: string | null;
  finish: string;
  finishLabel: string;
  condition: string;
  quantity: number;
  cash: number;
  credit: number;
  edited: boolean;
}

type Ev = { currentTarget: unknown };
const str = (e: Ev) => String((e.currentTarget as { value?: string }).value ?? "");
const num = (e: Ev) => Number(str(e).replace(",", "."));

export function BuylistApp(props: { customerId?: number | null; startMode?: Mode }) {
  const [mode, setMode] = useState<Mode>(props.startMode ?? "TRADE");
  const [screen, setScreen] = useState<Screen>("SEARCH");
  const [config, setConfig] = useState<PosConfig | null>(null);
  const [query, setQuery] = useState("");
  const [cards, setCards] = useState<PosCard[]>([]);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [card, setCard] = useState<PosCard | null>(null);
  const [finish, setFinish] = useState<string>("");
  const [list, setList] = useState<ListItem[]>([]);
  const [result, setResult] = useState<IntakeResult | null>(null);

  useEffect(() => {
    api.config().then(setConfig).catch((e) => setError(String(e.message ?? e)));
  }, []);

  // Search as the staff member types, once they pause.
  useEffect(() => {
    if (query.trim().length < 2) {
      setCards([]);
      return;
    }
    const t = setTimeout(() => {
      setSearching(true);
      api
        .search(query)
        .then((r) => {
          setCards(r);
          setError(null);
        })
        .catch((e) => setError(String(e.message ?? e)))
        .finally(() => setSearching(false));
    }, 350);
    return () => clearTimeout(t);
  }, [query]);

  const open = (c: PosCard) => {
    setCard(c);
    setFinish(c.printings[0]?.finish ?? "");
    setScreen("CARD");
  };

  const add = (c: PosCard, f: string, condition: string) => {
    const p = c.printings.find((x) => x.finish === f);
    const o = p?.conditions.find((x) => x.condition === condition);
    const key = `${c.id}|${f}|${condition}`;
    setList((items) => {
      const found = items.find((i) => i.key === key);
      if (found) return items.map((i) => (i.key === key ? { ...i, quantity: i.quantity + 1 } : i));
      return [
        ...items,
        {
          key,
          cardId: c.id,
          name: c.name,
          setName: c.setName,
          number: c.number,
          finish: f,
          finishLabel: p?.finishLabel ?? "",
          condition,
          quantity: 1,
          cash: o?.cash ?? 0,
          credit: o?.credit ?? 0,
          edited: o?.cash == null,
        },
      ];
    });
    shopify.toast.show(`Added ${c.name} (${condition || "sealed"})`);
  };

  const count = list.reduce((n, i) => n + i.quantity, 0);
  const cashTotal = list.reduce((n, i) => n + i.cash * i.quantity, 0);
  const creditTotal = list.reduce((n, i) => n + i.credit * i.quantity, 0);

  const back = () => {
    if (screen === "CARD") setScreen("SEARCH");
    else if (screen === "CHECKOUT") setScreen("LIST");
    else if (screen === "LIST") setScreen("SEARCH");
    else if (screen === "DONE") {
      setList([]);
      setResult(null);
      setScreen("SEARCH");
    }
  };

  const heading =
    screen === "LIST" ? `Trade-in list (${count})` : screen === "CHECKOUT" ? "Pay the customer" : screen === "DONE" ? "Trade-in saved" : card && screen === "CARD" ? card.name : mode === "TRADE" ? "Buy cards" : "Price check";

  return (
    <s-page heading={heading} subheading={mode === "TRADE" && screen !== "DONE" ? `${count} cards · ${money(cashTotal)} cash / ${money(creditTotal)} credit` : undefined}>
      {screen === "SEARCH" && mode === "TRADE" && (
        <s-button slot="secondary-actions" onClick={() => setScreen("LIST")} disabled={!list.length}>
          Review list ({count})
        </s-button>
      )}
      {screen !== "SEARCH" && (
        <s-button slot="secondary-actions" onClick={back}>
          {screen === "DONE" ? "New trade-in" : "Back"}
        </s-button>
      )}
      <s-scroll-box>
        <s-stack direction="block" gap="base">
          {error && <s-banner heading={error} tone="critical" />}

          {screen === "SEARCH" && (
            <>
              <s-stack direction="inline" gap="small">
                <s-button variant={mode === "TRADE" ? "primary" : "secondary"} onClick={() => setMode("TRADE")}>
                  Buy cards
                </s-button>
                <s-button variant={mode === "PRICE" ? "primary" : "secondary"} onClick={() => setMode("PRICE")}>
                  Price check
                </s-button>
              </s-stack>
              <s-search-field placeholder="Card name, number or set code (e.g. Charizard 199 or OP05-119)" value={query} onInput={(e: Ev) => setQuery(str(e))} />
              {searching && <s-spinner />}
              {!searching && query.trim().length >= 2 && !cards.length && <s-text>No cards found.</s-text>}
              {cards.map((c) => (
                <s-clickable key={c.id} onClick={() => open(c)}>
                  <s-box padding="small">
                    <s-stack direction="inline" gap="base">
                      {c.imageUrl && <s-image src={c.imageUrl} />}
                      <s-stack direction="block" gap="small">
                        <s-text type="strong">{c.name}</s-text>
                        <s-text color="subdued">
                          {c.setName}
                          {c.number ? ` · #${c.number}` : ""} · {c.game}
                        </s-text>
                        <s-text color="subdued">{summary(c, mode)}</s-text>
                      </s-stack>
                    </s-stack>
                  </s-box>
                </s-clickable>
              ))}
            </>
          )}

          {screen === "CARD" && card && (
            <>
              <s-text color="subdued">
                {card.setName}
                {card.number ? ` · #${card.number}` : ""}
              </s-text>
              {card.printings.length > 1 && (
                <s-stack direction="inline" gap="small">
                  {card.printings.map((p) => (
                    <s-button key={p.finish} variant={finish === p.finish ? "primary" : "secondary"} onClick={() => setFinish(p.finish)}>
                      {p.finishLabel}
                    </s-button>
                  ))}
                </s-stack>
              )}
              {card.printings
                .filter((p) => p.finish === finish)
                .map((p) => (
                  <s-section key={p.finish} heading={`${p.finishLabel} · market ${money(p.market)}`}>
                    <s-stack direction="block" gap="small">
                      {p.conditions.map((o) => (
                        <s-box key={o.condition} padding="small">
                          <s-stack direction="inline" gap="base" alignItems="center">
                            <s-text type="strong">{o.condition || "Sealed"}</s-text>
                            <s-text>
                              Price {money(o.price)} · {o.stock} in stock
                            </s-text>
                            <s-text color="subdued">{o.cash === null ? "Not buying" : `Buy ${money(o.cash)} cash / ${money(o.credit)} credit`}</s-text>
                            {mode === "TRADE" && (
                              <s-button onClick={() => add(card, p.finish, o.condition)}>{o.cash === null ? "Add (set offer)" : "Add"}</s-button>
                            )}
                          </s-stack>
                        </s-box>
                      ))}
                    </s-stack>
                  </s-section>
                ))}
            </>
          )}

          {screen === "LIST" && (
            <>
              {!list.length && <s-text>The list is empty.</s-text>}
              {list.map((i) => (
                <s-section key={i.key} heading={`${i.name} · ${i.condition || "Sealed"}`}>
                  <s-stack direction="block" gap="small">
                    <s-text color="subdued">
                      {i.setName}
                      {i.number ? ` #${i.number}` : ""} · {i.finishLabel}
                    </s-text>
                    <s-number-field
                      label="Quantity"
                      controls="stepper"
                      min={0}
                      max={999}
                      value={String(i.quantity)}
                      onChange={(e: Ev) => setList((items) => items.map((x) => (x.key === i.key ? { ...x, quantity: Math.max(0, Math.round(num(e))) } : x)).filter((x) => x.quantity > 0))}
                    />
                    <s-stack direction="inline" gap="small">
                      <s-number-field
                        label="Cash per card"
                        min={0}
                        value={i.cash.toFixed(2)}
                        onChange={(e: Ev) => setList((items) => items.map((x) => (x.key === i.key ? { ...x, cash: Math.max(0, num(e) || 0), edited: true } : x)))}
                      />
                      <s-number-field
                        label="Credit per card"
                        min={0}
                        value={i.credit.toFixed(2)}
                        onChange={(e: Ev) => setList((items) => items.map((x) => (x.key === i.key ? { ...x, credit: Math.max(0, num(e) || 0), edited: true } : x)))}
                      />
                    </s-stack>
                    <s-button tone="critical" variant="secondary" onClick={() => setList((items) => items.filter((x) => x.key !== i.key))}>
                      Remove
                    </s-button>
                  </s-stack>
                </s-section>
              ))}
              {!!list.length && (
                <s-button variant="primary" onClick={() => setScreen("CHECKOUT")}>
                  Continue: {money(cashTotal)} cash / {money(creditTotal)} credit
                </s-button>
              )}
            </>
          )}

          {screen === "CHECKOUT" && config && (
            <Checkout
              config={config}
              customerId={props.customerId ?? null}
              list={list}
              cashTotal={cashTotal}
              creditTotal={creditTotal}
              onDone={(r) => {
                setResult(r);
                setScreen("DONE");
              }}
            />
          )}

          {screen === "DONE" && result?.ok && (
            <>
              <s-banner heading={`Trade-in #${result.number}: ${result.status}`} tone={result.warnings.length ? "warning" : "success"} />
              <s-text>
                {money(result.total)} · {result.label}
              </s-text>
              {result.warnings.map((w) => (
                <s-text key={w} tone="critical">
                  {w}
                </s-text>
              ))}
              <s-text color="subdued">It's on the Buylist page in the TCGPass admin, where you can finish anything left to do.</s-text>
            </>
          )}
        </s-stack>
      </s-scroll-box>
    </s-page>
  );
}

function summary(c: PosCard, mode: Mode) {
  const options = c.printings.flatMap((p) => p.conditions);
  if (mode === "PRICE") {
    const nm = options.find((o) => o.condition === "NM" || o.condition === "");
    const stock = options.reduce((n, o) => n + o.stock, 0);
    return `${nm?.price != null ? `NM ${money(nm.price)}` : "Not listed"} · ${stock} in stock`;
  }
  const best = options.filter((o) => o.cash !== null).sort((a, b) => (b.cash ?? 0) - (a.cash ?? 0))[0];
  return best ? `Buying up to ${money(best.cash)} cash / ${money(best.credit)} credit` : "Not on the buylist";
}

function Checkout(props: {
  config: PosConfig;
  customerId: number | null;
  list: ListItem[];
  cashTotal: number;
  creditTotal: number;
  onDone: (r: IntakeResult) => void;
}) {
  const { config } = props;
  const [paymentTypeId, setPaymentTypeId] = useState(config.paymentTypes[0]?.id ?? "");
  const [share, setShare] = useState(100);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [pay, setPay] = useState(true);
  const [stock, setStock] = useState(true);
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const payment = config.paymentTypes.find((p) => p.id === paymentTypeId);
  const isCredit = payment?.kind === "CREDIT";
  const split = isCredit && share < 100;
  const creditPart = split ? (props.creditTotal * share) / 100 : isCredit ? props.creditTotal : 0;
  const cashPart = split ? (props.cashTotal * (100 - share)) / 100 : isCredit ? 0 : props.cashTotal;

  const submit = async () => {
    setBusy(true);
    setErrors([]);
    try {
      const r = await api.intake({
        customerId: props.customerId,
        customerName: name,
        customerEmail: email,
        paymentTypeId,
        creditShare: split ? share : null,
        notes,
        pay,
        locationId: stock ? shopify.session.currentSession.locationId : null,
        items: props.list.map((i) => ({
          cardId: i.cardId,
          finish: i.finish,
          condition: i.condition,
          quantity: i.quantity,
          ...(i.edited ? { cash: i.cash, credit: i.credit } : {}),
        })),
      });
      if (r.ok) props.onDone(r);
      else setErrors(r.errors);
    } catch (e) {
      setErrors([String((e as Error).message ?? e)]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <s-stack direction="block" gap="base">
      {errors.map((e) => (
        <s-banner key={e} heading={e} tone="critical" />
      ))}
      <s-section heading="Customer">
        <s-stack direction="block" gap="small">
          {props.customerId ? (
            <s-text>The customer in this sale.</s-text>
          ) : (
            <>
              <s-text color="subdued">Add a customer to the sale first to pay them in store credit, or enter their details.</s-text>
              <s-text-field label="Name" value={name} onInput={(e: Ev) => setName(str(e))} />
              <s-email-field label="Email (needed for store credit)" value={email} onInput={(e: Ev) => setEmail(str(e))} />
            </>
          )}
        </s-stack>
      </s-section>
      <s-section heading="Payment">
        <s-stack direction="block" gap="small">
          <s-choice-list values={[paymentTypeId]} onChange={(e: Ev) => setPaymentTypeId(((e.currentTarget as { values?: string[] }).values ?? [])[0] ?? "")}>
            {config.paymentTypes.map((p) => (
              <s-choice key={p.id} value={p.id}>
                {p.label}
              </s-choice>
            ))}
          </s-choice-list>
          {isCredit && config.allowSplit && (
            <s-stack direction="inline" gap="small">
              {[100, ...config.splitOptions].map((o) => (
                <s-button key={o} variant={share === o ? "primary" : "secondary"} onClick={() => setShare(o)}>
                  {o === 100 ? "All credit" : `${o}% credit`}
                </s-button>
              ))}
            </s-stack>
          )}
          <s-text type="strong">
            {isCredit ? `Store credit ${money(creditPart)}` : `${payment?.label ?? "Cash"} ${money(cashPart)}`}
            {split ? ` + cash ${money(cashPart)}` : ""}
          </s-text>
        </s-stack>
      </s-section>
      <s-section heading="Finish">
        <s-stack direction="block" gap="small">
          <s-switch label={isCredit ? "Issue the store credit now" : "Mark as paid now (from the till)"} checked={pay} onChange={() => setPay(!pay)} />
          <s-switch label="Add the cards to inventory at this location" checked={stock} onChange={() => setStock(!stock)} />
          <s-text-area label="Staff notes" value={notes} onInput={(e: Ev) => setNotes(str(e))} />
        </s-stack>
      </s-section>
      <s-button variant="primary" loading={busy} disabled={busy} onClick={submit}>
        Save trade-in
      </s-button>
    </s-stack>
  );
}

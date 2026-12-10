// Calls to the TCGPass backend, signed with the POS session token.
export const APP_URL = "https://tcgpass-b6su.onrender.com";

export interface PosCondition {
  condition: string;
  price: number | null;
  stock: number;
  variantId: string | null;
  cash: number | null;
  credit: number | null;
}

export interface PosCard {
  id: number;
  name: string;
  number: string | null;
  setName: string;
  setCode: string | null;
  game: string;
  imageUrl: string | null;
  printings: { finish: string; finishLabel: string; market: number | null; conditions: PosCondition[] }[];
}

export interface PosConfig {
  paymentTypes: { id: string; label: string; kind: string }[];
  allowSplit: boolean;
  splitOptions: number[];
  conditions: string[];
}

export interface PosCustomer {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  credit: { amount: number; currency: string }[];
  submissions: { id: string; number: number; status: string; statusLabel: string; total: number; label: string; count: number; createdAt: string }[];
}

export type IntakeResult =
  | { ok: true; id: string; number: number; status: string; total: number; label: string; warnings: string[] }
  | { ok: false; errors: string[] };

async function call<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const token = await shopify.session.getSessionToken();
  if (!token) throw new Error("This staff account can't use TCGPass. Ask the store owner to give it app permissions.");
  const res = await fetch(`${APP_URL}/api/pos/${path}`, {
    method: init.method ?? "GET",
    headers: { Authorization: `Bearer ${token}`, ...(init.body ? { "Content-Type": "application/json" } : {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok && res.status !== 422) throw new Error((data as { error?: string }).error ?? `Request failed (${res.status})`);
  return data as T;
}

export const api = {
  config: () => call<PosConfig>("config"),
  search: (q: string) => call<{ cards: PosCard[] }>(`search?q=${encodeURIComponent(q)}`).then((r) => r.cards),
  customer: (id: string | number) => call<{ customer: PosCustomer }>(`customer?id=${encodeURIComponent(String(id))}`).then((r) => r.customer),
  intake: (body: unknown) => call<IntakeResult>("intake", { method: "POST", body }),
};

export const money = (v: number | null | undefined) => (v === null || v === undefined ? "—" : `${v.toFixed(2)} $`);

// USD -> CAD exchange rate from the Bank of Canada (free, no key), cached daily.
import prisma from "../db.server";

const FALLBACK_USDCAD = 1.38;

export async function refreshUsdCad(): Promise<number> {
  const res = await fetch(
    "https://www.bankofcanada.ca/valet/observations/FXUSDCAD/json?recent=1",
  );
  if (!res.ok) throw new Error(`Bank of Canada rate: HTTP ${res.status}`);
  const body = (await res.json()) as {
    observations?: { d: string; FXUSDCAD?: { v: string } }[];
  };
  const obs = body.observations?.[0];
  const rate = Number(obs?.FXUSDCAD?.v);
  if (!obs || !(rate > 0))
    throw new Error("Bank of Canada rate: no observation");
  await prisma.exchangeRate.upsert({
    where: { pair: "USDCAD" },
    create: { pair: "USDCAD", rate, asOf: new Date(obs.d) },
    update: { rate, asOf: new Date(obs.d) },
  });
  return rate;
}

/** Rate to convert catalog prices (USD) to the store currency. Refreshed when older than a day. */
export async function usdToStoreRate(currency = "CAD"): Promise<number> {
  if (currency === "USD") return 1;
  const row = await prisma.exchangeRate.findUnique({
    where: { pair: "USDCAD" },
  });
  if (row && Date.now() - row.updatedAt.getTime() < 24 * 3600_000)
    return Number(row.rate);
  try {
    return await refreshUsdCad();
  } catch {
    return row ? Number(row.rate) : FALLBACK_USDCAD;
  }
}

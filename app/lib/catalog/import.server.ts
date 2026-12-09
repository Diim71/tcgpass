// Imports a game's sets, cards and prices from TCGCSV into the shared catalog.
// Sets whose data hasn't changed since the last import only get new prices.
import prisma from "../../db.server";
import {
  cardFromProduct,
  fetchGroups,
  fetchPrices,
  fetchProducts,
  setDisplayName,
  type TcgPrice,
} from "./tcgcsv.server";

export interface ImportProgress {
  (done: number, total: number, message: string): Promise<void>;
}

export interface ImportResult {
  sets: number;
  setsUpdated: number;
  cards: number;
  printings: number;
}

const CHUNK = 500;

async function upsertCards(rows: ReturnType<typeof cardFromProduct>[]) {
  for (let i = 0; i < rows.length; i += CHUNK) {
    const json = JSON.stringify(rows.slice(i, i + CHUNK));
    await prisma.$executeRaw`
      INSERT INTO "CatalogCard" (id, game, "setId", name, number, rarity, "cardType", "isSealed", "imageUrl", url, "releasedOn", "searchText", details)
      SELECT id, game, "setId", name, number, rarity, "cardType", "isSealed", "imageUrl", url, "releasedOn", "searchText", details
      FROM jsonb_to_recordset(${json}::jsonb) AS x(
        id int, game text, "setId" int, name text, number text, rarity text, "cardType" text, "isSealed" boolean,
        "imageUrl" text, url text, "releasedOn" timestamp, "searchText" text, details jsonb)
      ON CONFLICT (id) DO UPDATE SET
        game = EXCLUDED.game, "setId" = EXCLUDED."setId", name = EXCLUDED.name, number = EXCLUDED.number,
        rarity = EXCLUDED.rarity, "cardType" = EXCLUDED."cardType", "isSealed" = EXCLUDED."isSealed",
        "imageUrl" = EXCLUDED."imageUrl", url = EXCLUDED.url, "releasedOn" = EXCLUDED."releasedOn",
        "searchText" = EXCLUDED."searchText", details = EXCLUDED.details`;
  }
}

async function upsertPrintings(prices: TcgPrice[], knownCards: Set<number>) {
  const rows = prices
    .filter((p) => knownCards.has(p.productId) && p.subTypeName)
    .map((p) => ({
      cardId: p.productId,
      finish: p.subTypeName,
      lowPrice: p.lowPrice,
      midPrice: p.midPrice,
      highPrice: p.highPrice,
      marketPrice: p.marketPrice,
      directLowPrice: p.directLowPrice,
    }));
  for (let i = 0; i < rows.length; i += CHUNK) {
    const json = JSON.stringify(rows.slice(i, i + CHUNK));
    await prisma.$executeRaw`
      INSERT INTO "CatalogPrinting" ("cardId", finish, "lowPrice", "midPrice", "highPrice", "marketPrice", "directLowPrice", "updatedAt")
      SELECT "cardId", finish, "lowPrice", "midPrice", "highPrice", "marketPrice", "directLowPrice", NOW()
      FROM jsonb_to_recordset(${json}::jsonb) AS x(
        "cardId" int, finish text, "lowPrice" numeric, "midPrice" numeric, "highPrice" numeric,
        "marketPrice" numeric, "directLowPrice" numeric)
      ON CONFLICT ("cardId", finish) DO UPDATE SET
        "lowPrice" = EXCLUDED."lowPrice", "midPrice" = EXCLUDED."midPrice", "highPrice" = EXCLUDED."highPrice",
        "marketPrice" = EXCLUDED."marketPrice", "directLowPrice" = EXCLUDED."directLowPrice", "updatedAt" = NOW()`;
  }
  return rows.length;
}

/**
 * Imports one game. `startAt` resumes an interrupted import at that set index;
 * `onSetDone` is called after each set so the caller can save a checkpoint.
 */
export async function importCatalog(
  game: string,
  opts: {
    force?: boolean;
    startAt?: number;
    onSetDone?: (index: number) => Promise<void>;
    onProgress?: ImportProgress;
  } = {},
): Promise<ImportResult> {
  const groups = await fetchGroups(game);
  if (groups.length === 0)
    throw new Error(`TCGCSV returned no sets for ${game}`);
  const existing = new Map(
    (
      await prisma.catalogSet.findMany({
        where: { game },
        select: { id: true, sourceModifiedOn: true, cardCount: true },
      })
    ).map((s) => [s.id, s]),
  );

  let setsUpdated = 0;
  let printings = 0;
  for (let i = opts.startAt ?? 0; i < groups.length; i++) {
    const g = groups[i];
    await opts.onProgress?.(
      i,
      groups.length,
      `${setDisplayName(g.name)} (${i + 1} of ${groups.length})`,
    );
    const prev = existing.get(g.groupId);
    const modifiedOn = g.modifiedOn ? new Date(g.modifiedOn) : null;
    const changed =
      opts.force ||
      !prev ||
      prev.cardCount === 0 ||
      (modifiedOn?.getTime() ?? 0) !== (prev.sourceModifiedOn?.getTime() ?? 0);

    const setData = {
      game,
      name: setDisplayName(g.name),
      fullName: g.name,
      code: g.abbreviation || null,
      publishedOn: g.publishedOn ? new Date(g.publishedOn) : null,
      isSupplemental: g.isSupplemental,
    };

    let cardIds: Set<number>;
    if (changed) {
      const products = await fetchProducts(game, g.groupId);
      const rows = products.map((p) => cardFromProduct(game, p));
      await prisma.catalogSet.upsert({
        where: { id: g.groupId },
        create: {
          id: g.groupId,
          ...setData,
          cardCount: rows.length,
          sourceModifiedOn: modifiedOn,
        },
        update: {
          ...setData,
          cardCount: rows.length,
          sourceModifiedOn: modifiedOn,
          importedAt: new Date(),
        },
      });
      await upsertCards(rows);
      cardIds = new Set(rows.map((r) => r.id));
      setsUpdated++;
    } else {
      await prisma.catalogSet.update({
        where: { id: g.groupId },
        data: setData,
      });
      cardIds = new Set(
        (
          await prisma.catalogCard.findMany({
            where: { setId: g.groupId },
            select: { id: true },
          })
        ).map((c) => c.id),
      );
    }

    printings += await upsertPrintings(
      await fetchPrices(game, g.groupId),
      cardIds,
    );
    await opts.onSetDone?.(i + 1);
  }

  const [sets, cards] = await Promise.all([
    prisma.catalogSet.count({ where: { game } }),
    prisma.catalogCard.count({ where: { game } }),
  ]);
  const now = new Date();
  await prisma.catalogGame.upsert({
    where: { game },
    create: {
      game,
      importedAt: now,
      pricesAt: now,
      setCount: sets,
      cardCount: cards,
    },
    update: {
      importedAt: now,
      pricesAt: now,
      setCount: sets,
      cardCount: cards,
    },
  });
  return { sets, setsUpdated, cards, printings };
}

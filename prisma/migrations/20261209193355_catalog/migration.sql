-- CreateTable
CREATE TABLE "CatalogGame" (
    "game" TEXT NOT NULL,
    "importedAt" TIMESTAMP(3),
    "pricesAt" TIMESTAMP(3),
    "setCount" INTEGER NOT NULL DEFAULT 0,
    "cardCount" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "CatalogGame_pkey" PRIMARY KEY ("game")
);

-- CreateTable
CREATE TABLE "CatalogSet" (
    "id" INTEGER NOT NULL,
    "game" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "fullName" TEXT NOT NULL,
    "code" TEXT,
    "publishedOn" TIMESTAMP(3),
    "isSupplemental" BOOLEAN NOT NULL DEFAULT false,
    "cardCount" INTEGER NOT NULL DEFAULT 0,
    "sourceModifiedOn" TIMESTAMP(3),
    "importedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CatalogSet_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CatalogCard" (
    "id" INTEGER NOT NULL,
    "game" TEXT NOT NULL,
    "setId" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "number" TEXT,
    "rarity" TEXT,
    "cardType" TEXT,
    "isSealed" BOOLEAN NOT NULL DEFAULT false,
    "imageUrl" TEXT,
    "url" TEXT,
    "releasedOn" TIMESTAMP(3),
    "searchText" TEXT NOT NULL,
    "details" JSONB NOT NULL DEFAULT '{}',

    CONSTRAINT "CatalogCard_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CatalogPrinting" (
    "cardId" INTEGER NOT NULL,
    "finish" TEXT NOT NULL,
    "lowPrice" DECIMAL(12,2),
    "midPrice" DECIMAL(12,2),
    "highPrice" DECIMAL(12,2),
    "marketPrice" DECIMAL(12,2),
    "directLowPrice" DECIMAL(12,2),
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CatalogPrinting_pkey" PRIMARY KEY ("cardId","finish")
);

-- CreateTable
CREATE TABLE "ProductTemplate" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "game" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'SINGLES',
    "settings" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProductTemplate_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CatalogLink" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "cardId" INTEGER NOT NULL,
    "finish" TEXT NOT NULL,
    "condition" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "variantId" TEXT,
    "source" TEXT NOT NULL,
    "warning" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CatalogLink_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExchangeRate" (
    "pair" TEXT NOT NULL,
    "rate" DECIMAL(12,6) NOT NULL,
    "asOf" TIMESTAMP(3) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ExchangeRate_pkey" PRIMARY KEY ("pair")
);

-- CreateIndex
CREATE INDEX "CatalogSet_game_publishedOn_idx" ON "CatalogSet"("game", "publishedOn");

-- CreateIndex
CREATE INDEX "CatalogCard_game_setId_idx" ON "CatalogCard"("game", "setId");

-- CreateIndex
CREATE UNIQUE INDEX "ProductTemplate_shop_game_kind_key" ON "ProductTemplate"("shop", "game", "kind");

-- CreateIndex
CREATE INDEX "CatalogLink_shop_productId_idx" ON "CatalogLink"("shop", "productId");

-- CreateIndex
CREATE UNIQUE INDEX "CatalogLink_shop_cardId_finish_condition_key" ON "CatalogLink"("shop", "cardId", "finish", "condition");

-- AddForeignKey
ALTER TABLE "CatalogCard" ADD CONSTRAINT "CatalogCard_setId_fkey" FOREIGN KEY ("setId") REFERENCES "CatalogSet"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CatalogPrinting" ADD CONSTRAINT "CatalogPrinting_cardId_fkey" FOREIGN KEY ("cardId") REFERENCES "CatalogCard"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CreateTable
CREATE TABLE "PricingProfile" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "productLineId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "settings" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PricingProfile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PriceLock" (
    "variantId" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "lockedBy" TEXT,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PriceLock_pkey" PRIMARY KEY ("variantId")
);

-- CreateTable
CREATE TABLE "PricingRun" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "trigger" TEXT NOT NULL,
    "dryRun" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'RUNNING',
    "counts" JSONB NOT NULL DEFAULT '{}',
    "createdBy" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "PricingRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PriceChange" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "variantId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "oldPrice" DECIMAL(12,2) NOT NULL,
    "newPrice" DECIMAL(12,2) NOT NULL,
    "changePct" DECIMAL(8,2),
    "basis" JSONB NOT NULL,
    "status" TEXT NOT NULL,
    "error" TEXT,
    "decidedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "appliedAt" TIMESTAMP(3),

    CONSTRAINT "PriceChange_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PricingProfile_productLineId_key" ON "PricingProfile"("productLineId");

-- CreateIndex
CREATE INDEX "PricingProfile_shop_idx" ON "PricingProfile"("shop");

-- CreateIndex
CREATE INDEX "PriceLock_shop_idx" ON "PriceLock"("shop");

-- CreateIndex
CREATE INDEX "PricingRun_shop_startedAt_idx" ON "PricingRun"("shop", "startedAt");

-- CreateIndex
CREATE INDEX "PriceChange_shop_status_idx" ON "PriceChange"("shop", "status");

-- CreateIndex
CREATE INDEX "PriceChange_runId_idx" ON "PriceChange"("runId");

-- CreateIndex
CREATE INDEX "PriceChange_variantId_idx" ON "PriceChange"("variantId");

-- AddForeignKey
ALTER TABLE "PriceChange" ADD CONSTRAINT "PriceChange_runId_fkey" FOREIGN KEY ("runId") REFERENCES "PricingRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CreateTable
CREATE TABLE "BuylistSettings" (
    "shop" TEXT NOT NULL,
    "settings" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BuylistSettings_pkey" PRIMARY KEY ("shop")
);

-- CreateTable
CREATE TABLE "BuylistLineConfig" (
    "productLineId" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "settings" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BuylistLineConfig_pkey" PRIMARY KEY ("productLineId")
);

-- CreateTable
CREATE TABLE "BuylistHotlistItem" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "cardId" INTEGER NOT NULL,
    "finish" TEXT NOT NULL DEFAULT '',
    "bonusPct" DECIMAL(8,2),
    "fixedCash" DECIMAL(12,2),
    "maxQty" INTEGER,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BuylistHotlistItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BuylistCart" (
    "token" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "items" JSONB NOT NULL DEFAULT '[]',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BuylistCart_pkey" PRIMARY KEY ("token")
);

-- CreateTable
CREATE TABLE "BuylistSubmission" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "token" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'SUBMITTED',
    "customerId" TEXT,
    "customerName" TEXT NOT NULL,
    "customerEmail" TEXT NOT NULL,
    "customerPhone" TEXT,
    "paymentTypeId" TEXT NOT NULL,
    "paymentLabel" TEXT NOT NULL,
    "paymentKind" TEXT NOT NULL,
    "paymentDetail" TEXT,
    "dropOffLabel" TEXT,
    "agreementName" TEXT,
    "agreedAt" TIMESTAMP(3),
    "customerNotes" TEXT,
    "staffNotes" TEXT,
    "cashTotal" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "creditTotal" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "paidAmount" DECIMAL(12,2),
    "payout" JSONB,
    "inventoryAdded" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "approvedAt" TIMESTAMP(3),
    "receivedAt" TIMESTAMP(3),
    "paidAt" TIMESTAMP(3),

    CONSTRAINT "BuylistSubmission_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BuylistItem" (
    "id" TEXT NOT NULL,
    "submissionId" TEXT NOT NULL,
    "cardId" INTEGER NOT NULL,
    "finish" TEXT NOT NULL,
    "condition" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "setName" TEXT NOT NULL,
    "number" TEXT,
    "imageUrl" TEXT,
    "quantity" INTEGER NOT NULL,
    "acceptedQty" INTEGER,
    "cashOffer" DECIMAL(12,2) NOT NULL,
    "creditOffer" DECIMAL(12,2) NOT NULL,
    "retailPrice" DECIMAL(12,2),
    "productLineId" TEXT,
    "position" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "BuylistItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BuylistEvent" (
    "id" TEXT NOT NULL,
    "submissionId" TEXT NOT NULL,
    "actor" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "data" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BuylistEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "BuylistLineConfig_shop_idx" ON "BuylistLineConfig"("shop");

-- CreateIndex
CREATE UNIQUE INDEX "BuylistHotlistItem_shop_cardId_finish_key" ON "BuylistHotlistItem"("shop", "cardId", "finish");

-- CreateIndex
CREATE INDEX "BuylistCart_shop_idx" ON "BuylistCart"("shop");

-- CreateIndex
CREATE UNIQUE INDEX "BuylistSubmission_token_key" ON "BuylistSubmission"("token");

-- CreateIndex
CREATE INDEX "BuylistSubmission_shop_status_idx" ON "BuylistSubmission"("shop", "status");

-- CreateIndex
CREATE INDEX "BuylistSubmission_shop_customerId_idx" ON "BuylistSubmission"("shop", "customerId");

-- CreateIndex
CREATE INDEX "BuylistSubmission_shop_customerEmail_idx" ON "BuylistSubmission"("shop", "customerEmail");

-- CreateIndex
CREATE UNIQUE INDEX "BuylistSubmission_shop_number_key" ON "BuylistSubmission"("shop", "number");

-- CreateIndex
CREATE INDEX "BuylistEvent_submissionId_idx" ON "BuylistEvent"("submissionId");

-- AddForeignKey
ALTER TABLE "BuylistItem" ADD CONSTRAINT "BuylistItem_submissionId_fkey" FOREIGN KEY ("submissionId") REFERENCES "BuylistSubmission"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BuylistEvent" ADD CONSTRAINT "BuylistEvent_submissionId_fkey" FOREIGN KEY ("submissionId") REFERENCES "BuylistSubmission"("id") ON DELETE CASCADE ON UPDATE CASCADE;

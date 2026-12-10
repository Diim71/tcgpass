-- AlterTable
ALTER TABLE "BuylistSubmission" ADD COLUMN     "creditShare" INTEGER;

-- CreateTable
CREATE TABLE "BuylistRequest" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "cards" TEXT NOT NULL,
    "notes" TEXT,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "staffNotes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BuylistRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "BuylistRequest_shop_status_idx" ON "BuylistRequest"("shop", "status");

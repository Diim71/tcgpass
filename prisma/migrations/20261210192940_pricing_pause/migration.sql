-- AlterTable
ALTER TABLE "ShopState" ADD COLUMN     "pricingPaused" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "pricingPausedAt" TIMESTAMP(3),
ADD COLUMN     "pricingPausedBy" TEXT;

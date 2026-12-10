-- CreateTable
CREATE TABLE "KioskSettings" (
    "shop" TEXT NOT NULL,
    "settings" JSONB NOT NULL DEFAULT '{}',
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "KioskSettings_pkey" PRIMARY KEY ("shop")
);

-- Usage snapshot for usage-based billing (one row per shop and billing period).
CREATE TABLE "UsageSnapshot" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shop" TEXT NOT NULL,
    "periodKey" TEXT NOT NULL,
    "skuCount" INTEGER NOT NULL DEFAULT 0,
    "blocks" INTEGER NOT NULL DEFAULT 1,
    "chargedAmount" REAL NOT NULL DEFAULT 0,
    "dueAmount" REAL NOT NULL DEFAULT 0,
    "capReached" BOOLEAN NOT NULL DEFAULT false,
    "checkedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE UNIQUE INDEX "UsageSnapshot_shop_periodKey_key" ON "UsageSnapshot"("shop", "periodKey");
CREATE INDEX "UsageSnapshot_shop_idx" ON "UsageSnapshot"("shop");

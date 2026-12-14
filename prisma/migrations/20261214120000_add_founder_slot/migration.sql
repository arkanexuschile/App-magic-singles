-- Founder slots (Titanes de Urza): the first 9 merchants keep the founder price.
CREATE TABLE "FounderSlot" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shop" TEXT NOT NULL,
    "note" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX "FounderSlot_shop_key" ON "FounderSlot"("shop");
CREATE INDEX "FounderSlot_createdAt_idx" ON "FounderSlot"("createdAt");

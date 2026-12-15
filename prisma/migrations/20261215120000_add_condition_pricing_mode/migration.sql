-- Condition pricing mode: "percent" (NM price x %), "manual" (only NM is synced) or "off" (single variant).
ALTER TABLE "SyncConfiguration" ADD COLUMN "conditionPricingMode" TEXT NOT NULL DEFAULT 'percent';

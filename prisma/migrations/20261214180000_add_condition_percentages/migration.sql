-- Per-condition price multipliers (percent of the Near Mint price).
ALTER TABLE "SyncConfiguration" ADD COLUMN "conditionPercentLp" REAL NOT NULL DEFAULT 90;
ALTER TABLE "SyncConfiguration" ADD COLUMN "conditionPercentMp" REAL NOT NULL DEFAULT 75;
ALTER TABLE "SyncConfiguration" ADD COLUMN "conditionPercentHp" REAL NOT NULL DEFAULT 60;
ALTER TABLE "SyncConfiguration" ADD COLUMN "conditionPercentDmg" REAL NOT NULL DEFAULT 45;

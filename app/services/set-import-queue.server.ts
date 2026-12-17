import type { SetImportJob } from "@prisma/client";
import { spawn } from "child_process";
import path from "path";
import db from "../db.server";
import {
  getScryfallSet,
} from "./set-importer.server";
import { ensureProductMetafieldDefinitions } from "./metafield-definitions.server";
import { createShopAdminClient } from "./shopify/admin-client.server";
import { getOrCreateSyncConfiguration } from "./sync-config.server";
import type { SetImportProgress } from "./set-importer.server";

const ERROR_CAP = 50;

/**
 * Scryfall rate limits are per IP, and every set import spawns its own worker
 * process with its own throttle. Importing several sets at once therefore
 * bursts Scryfall and fails with HTTP 429, so imports run through a small
 * semaphore (1 by default) and are processed one after another.
 */
const MAX_CONCURRENT_IMPORTS = (() => {
  const raw = Number(process.env.MAX_CONCURRENT_IMPORTS ?? "1");
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 1;
})();

class ImportSemaphore {
  private active = 0;
  private waiting: Array<() => void> = [];

  constructor(private readonly max: number) {}

  async acquire(): Promise<void> {
    if (this.active >= this.max) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    this.active += 1;
  }

  release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.waiting.shift();
    if (next) {
      next();
    }
  }
}

const importSemaphore = new ImportSemaphore(MAX_CONCURRENT_IMPORTS);


export async function recoverStaleImportJobs(): Promise<number> {
  const result = await db.setImportJob.updateMany({
    where: { status: { in: ["queued", "running"] } },
    data: {
      status: "failed",
      message: "The dev process restarted and the import was interrupted. Please import the set again.",
      finishedAt: new Date(),
    },
  });
  if (result.count > 0) {
    console.log(`[SetImportQueue] recovered ${result.count} stale import job(s)`);
  }
  return result.count;
}

export type SetImportJobView = {
  id: string;
  setCode: string;
  status: string;
  createAsActive: boolean;
  total: number;
  processed: number;
  created: number;
  failed: number;
  skipped: number;
  errorCount: number;
  errors: Array<{ card: string; error: string }>;
  existingItems: Array<{ scryfallId: string; name: string; sku: string; foil: boolean; stock: number }>;
  message: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
};

function serializeJob(row: SetImportJob): SetImportJobView {
  let errors: Array<{ card: string; error: string }> = [];
  if (row.errors) {
    try {
      errors = JSON.parse(row.errors) as Array<{ card: string; error: string }>;
    } catch {
      errors = [];
    }
  }
  let existingItems: Array<{ scryfallId: string; name: string; sku: string; foil: boolean; stock: number }> = [];
  if (row.existingItems) {
    try {
      existingItems = JSON.parse(row.existingItems) as Array<{ scryfallId: string; name: string; sku: string; foil: boolean; stock: number }>;
    } catch {
      existingItems = [];
    }
  }
  return {
    id: row.id,
    setCode: row.setCode,
    status: row.status,
    createAsActive: row.createAsActive,
    total: row.total,
    processed: row.processed,
    created: row.created,
    failed: row.failed,
    skipped: row.skipped,
    errorCount: row.errorCount,
    errors,
    existingItems,
    message: row.message,
    startedAt: row.startedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function enqueueSetImport(params: {
  shop: string;
  accessToken: string;
  adminGraphql: (query: string, options?: Record<string, unknown>) => Promise<Response>;
  setCode: string;
  createAsActive: boolean;
  lang?: string;
  uiLang?: "es" | "en";
  cardIds?: string[];
  cardSelections?: Array<{ scryfallId: string; foil: boolean; stock: number; condition?: string }>;
}): Promise<{ job: SetImportJobView; alreadyRunning: boolean }> {
  const setCode = params.setCode.toLowerCase();

  const active = await db.setImportJob.findFirst({
    where: { shop: params.shop, setCode, status: { in: ["queued", "running"] } },
    orderBy: { createdAt: "desc" },
  });
  if (active) {
    const ageMs = Date.now() - active.createdAt.getTime();
    if (active.status === "queued" && ageMs > 5 * 60 * 1000) {
      await db.setImportJob.update({
        where: { id: active.id },
        data: { status: "failed", message: "Import stuck (automatic restart)", finishedAt: new Date() },
      });
    } else if (active.status === "running" && ageMs > 10 * 60 * 1000) {
      await db.setImportJob.update({
        where: { id: active.id },
        data: { status: "failed", message: "Import exceeded the time limit", finishedAt: new Date() },
      });
    } else {
      return { job: serializeJob(active), alreadyRunning: true };
    }
  }

  const row = await db.setImportJob.create({
    data: {
      shop: params.shop,
      setCode,
      status: "queued",
      createAsActive: params.createAsActive,
    },
  });

  void runJobInBackground({ jobId: row.id, ...params });

  return { job: serializeJob(row), alreadyRunning: false };
}

export async function listSetImportJobs(shop: string): Promise<SetImportJobView[]> {
  const rows = await db.setImportJob.findMany({
    where: { shop },
    orderBy: { createdAt: "desc" },
    take: 20,
  });
  return rows.map(serializeJob);
}

export async function getSetImportJob(id: string, shop: string): Promise<SetImportJobView | null> {
  const row = await db.setImportJob.findFirst({ where: { id, shop } });
  return row ? serializeJob(row) : null;
}

export async function cancelSetImportJob(id: string, shop: string): Promise<boolean> {
  const row = await db.setImportJob.findFirst({ where: { id, shop, status: { in: ["queued", "running"] } } });
  if (!row) return false;
  await db.setImportJob.update({
    where: { id },
    data: { status: "cancelled", message: "Cancelado por el usuario", finishedAt: new Date() },
  });
  console.log(`[SetImportQueue] cancelled job ${id}`);
  return true;
}

async function runJobInBackground(params: {
  jobId: string;
  shop: string;
  accessToken: string;
  adminGraphql: (query: string, options?: Record<string, unknown>) => Promise<Response>;
  setCode: string;
  createAsActive: boolean;
  lang?: string;
  uiLang?: "es" | "en";
  cardIds?: string[];
  cardSelections?: Array<{ scryfallId: string; foil: boolean; stock: number; condition?: string }>;
}): Promise<void> {
  await importSemaphore.acquire();
  try {
    await runJobInBackgroundInner(params);
  } finally {
    importSemaphore.release();
  }
}

async function runJobInBackgroundInner(params: {
  jobId: string;
  shop: string;
  accessToken: string;
  adminGraphql: (query: string, options?: Record<string, unknown>) => Promise<Response>;
  setCode: string;
  createAsActive: boolean;
  lang?: string;
  uiLang?: "es" | "en";
  cardIds?: string[];
  cardSelections?: Array<{ scryfallId: string; foil: boolean; stock: number; condition?: string }>;
}): Promise<void> {
  const { jobId, shop, accessToken, setCode, createAsActive, lang, cardIds, cardSelections } = params;

  console.log(`[SetImportQueue] starting import for set=${setCode} job=${jobId}`);
  await db.setImportJob.update({ where: { id: jobId }, data: { status: "running", startedAt: new Date() } }).catch(() => {});

  let setInfo;
  try {
    setInfo = await getScryfallSet(setCode);
  } catch (e) {
    await db.setImportJob.update({
      where: { id: jobId },
      data: { status: "failed", message: `Scryfall API error: ${e instanceof Error ? e.message : String(e)}`, finishedAt: new Date() },
    });
    return;
  }
  if (!setInfo) {
    await db.setImportJob.update({
      where: { id: jobId },
      data: { status: "failed", message: `Set "${setCode}" not found`, finishedAt: new Date() },
    });
    return;
  }

  try {
    await ensureProductMetafieldDefinitions(
      createShopAdminClient(shop, accessToken).graphql,
      params.uiLang,
    );
  } catch (error) {
    await db.setImportJob.update({
      where: { id: jobId },
      data: {
        status: "failed",
        message: `Could not create the metafield definitions: ${error instanceof Error ? error.message : String(error)}`,
        finishedAt: new Date(),
      },
    });
    return;
  }

  const config = await getOrCreateSyncConfiguration(shop);

  const hasSelections = Array.isArray(cardSelections) && cardSelections.length > 0;
  // Env-driven so the same code can run as two separate deployments (merchant
  // app + store app) pointing at their own worker script and database.
  const workerPath = process.env.IMPORT_WORKER_PATH || "/var/www/shopify-price-singles/import-worker.cjs";
  const workerDbUrl = process.env.DATABASE_URL || "file:/var/www/shopify-price-singles/prisma/dev.sqlite";
  const workerArgs = JSON.stringify({
    jobId,
    shop,
    accessToken,
    setCode,
    createAsActive,
    lang: hasSelections ? "all" : cardIds && cardIds.length > 0 ? "all" : lang || "en",
    cardIds,
    cardSelections: hasSelections ? cardSelections : undefined,
    genericDescription: config.genericDescription || "",
    uiLang: params.uiLang ?? process.env.DEFAULT_LOCALE ?? "es",
    conditionPricing: {
      mode: config.conditionPricingMode || "percent",
      lp: config.conditionPercentLp,
      mp: config.conditionPercentMp,
      hp: config.conditionPercentHp,
      dmg: config.conditionPercentDmg,
    },
  });

  console.log(`[SetImportQueue] spawning worker: ${workerPath} job=${jobId} db=${workerDbUrl}`);
  const child = spawn(process.execPath, [workerPath, workerArgs], {
    stdio: "inherit",
    env: { ...process.env, DATABASE_URL: workerDbUrl },
  });
  // Wait for the worker to finish so the semaphore keeps imports serialized.
  await new Promise<void>((resolve) => {
    child.on("error", (err) => {
      console.error(`[SetImportQueue] spawn error: ${err.message}`);
      resolve();
    });
    child.on("exit", (code) => {
      console.log(`[SetImportQueue] worker finished job=${jobId} code=${code ?? "null"}`);
      resolve();
    });
  });
}

void recoverStaleImportJobs();

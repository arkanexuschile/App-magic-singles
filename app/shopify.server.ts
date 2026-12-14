import "@shopify/shopify-app-remix/adapters/node";
import {
  ApiVersion,
  AppDistribution,
  BillingInterval,
  shopifyApp,
} from "@shopify/shopify-app-remix/server";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
import prisma from "./db.server";
import { startPriceSyncScheduler } from "./services/sync-scheduler.server";
import { ensureProductMetafieldDefinitions } from "./services/metafield-definitions.server";
import { createShopAdminClient } from "./services/shopify/admin-client.server";

export const STANDARD_MONTHLY_PLAN = "Standard Monthly";
export const STANDARD_ANNUAL_PLAN = "Standard Annual";
export const FOUNDER_MONTHLY_PLAN = "Founder Monthly";
export const FOUNDER_ANNUAL_PLAN = "Founder Annual";

export const BILLING_TRIAL_DAYS = 14;
/** SKUs with stock included in the base price of every plan. */
export const BILLING_BLOCK_SIZE = 10_000;
/** Available founder (Titanes de Urza) slots. */
export const BILLING_FOUNDER_SLOTS = 9;

function billingNumber(name: string, fallback: number): number {
  const raw = Number(process.env[name] ?? fallback);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

function billingPlanAmount(): number {
  return billingNumber("BILLING_STANDARD_MONTHLY", 29);
}

function billingAnnualAmount(): number {
  return billingNumber("BILLING_STANDARD_ANNUAL", 290);
}

function billingFounderAmount(): number {
  return billingNumber("BILLING_FOUNDER_MONTHLY", 19);
}

function billingFounderAnnualAmount(): number {
  return billingNumber("BILLING_FOUNDER_ANNUAL", 190);
}

export type BillingPlanInfo = {
  key: string;
  kind: "standard" | "founder";
  amount: number;
  currencyCode: string;
  interval: "every_30_days" | "annual";
  trialDays: number;
  /** Price of each additional 10k-SKU block (also the usage cap). */
  extraBlockAmount: number;
  /** Maximum total charge before Shopify asks the merchant to approve more. */
  maxCharge: number;
};

/**
 * Plans offered to merchants. Keep these aligned with the prices advertised on
 * the App Store listing.
 */
export function getBillingPlans(): BillingPlanInfo[] {
  const currencyCode = billingCurrency();
  const monthly = billingPlanAmount();
  const annual = billingAnnualAmount();
  const founderMonthly = billingFounderAmount();
  const founderAnnual = billingFounderAnnualAmount();
  const base = { currencyCode, trialDays: BILLING_TRIAL_DAYS };
  return [
    {
      key: STANDARD_MONTHLY_PLAN,
      kind: "standard",
      amount: monthly,
      interval: "every_30_days",
      extraBlockAmount: monthly,
      maxCharge: monthly * 2,
      ...base,
    },
    {
      key: STANDARD_ANNUAL_PLAN,
      kind: "standard",
      amount: annual,
      interval: "annual",
      extraBlockAmount: annual,
      maxCharge: annual * 2,
      ...base,
    },
    {
      key: FOUNDER_MONTHLY_PLAN,
      kind: "founder",
      amount: founderMonthly,
      interval: "every_30_days",
      extraBlockAmount: founderMonthly,
      maxCharge: founderMonthly * 2,
      ...base,
    },
    {
      key: FOUNDER_ANNUAL_PLAN,
      kind: "founder",
      amount: founderAnnual,
      interval: "annual",
      extraBlockAmount: founderAnnual,
      maxCharge: founderAnnual * 2,
      ...base,
    },
  ];
}

export function getBillingPlanByKey(key: string | null | undefined): BillingPlanInfo | null {
  if (!key) {
    return null;
  }
  return getBillingPlans().find((plan) => plan.key === key) ?? null;
}

function billingCurrency(): string {
  const raw = (process.env.BILLING_CURRENCY || "USD").trim().toUpperCase();
  return raw || "USD";
}

export function isBillingTestMode(): boolean {
  if ((process.env.BILLING_TEST_MODE || "").trim().toLowerCase() === "false") {
    return false;
  }
  return true;
}

/**
 * Whether the subscription gate is enforced. Disabled by default so a
 * single deployment can run either with billing (the store app) or without
 * it (the original merchant app). Enable with BILLING_ENABLED=true.
 */
export function isBillingEnabled(): boolean {
  return (process.env.BILLING_ENABLED || "").trim().toLowerCase() === "true";
}

const shopify = shopifyApp({
  apiKey: process.env.SHOPIFY_API_KEY,
  apiSecretKey: process.env.SHOPIFY_API_SECRET || "",
  apiVersion: ApiVersion.April26,
  scopes: process.env.SCOPES?.split(","),
  appUrl: process.env.SHOPIFY_APP_URL || process.env.HOST || `https://${process.env.APP_URL?.replace(/^https?:\/\//, "") || "localhost"}`,
  authPathPrefix: "/auth",
  sessionStorage: new PrismaSessionStorage(prisma),
  distribution: AppDistribution.AppStore,
  billing: {
    [STANDARD_MONTHLY_PLAN]: {
      trialDays: BILLING_TRIAL_DAYS,
      lineItems: [
        {
          amount: billingPlanAmount(),
          currencyCode: billingCurrency(),
          interval: BillingInterval.Every30Days,
        },
        {
          amount: billingPlanAmount(),
          currencyCode: billingCurrency(),
          interval: BillingInterval.Usage,
          terms: `USD ${billingPlanAmount()} per additional ${BILLING_BLOCK_SIZE.toLocaleString("en-US")} SKUs with stock`,
        },
      ],
    },
    [STANDARD_ANNUAL_PLAN]: {
      trialDays: BILLING_TRIAL_DAYS,
      lineItems: [
        {
          amount: billingAnnualAmount(),
          currencyCode: billingCurrency(),
          interval: BillingInterval.Annual,
        },
        {
          amount: billingAnnualAmount(),
          currencyCode: billingCurrency(),
          interval: BillingInterval.Usage,
          terms: `USD ${billingAnnualAmount()} per additional ${BILLING_BLOCK_SIZE.toLocaleString("en-US")} SKUs with stock (12 months)`,
        },
      ],
    },
    [FOUNDER_MONTHLY_PLAN]: {
      trialDays: BILLING_TRIAL_DAYS,
      lineItems: [
        {
          amount: billingFounderAmount(),
          currencyCode: billingCurrency(),
          interval: BillingInterval.Every30Days,
        },
        {
          amount: billingFounderAmount(),
          currencyCode: billingCurrency(),
          interval: BillingInterval.Usage,
          terms: `Founder price: USD ${billingFounderAmount()} per additional ${BILLING_BLOCK_SIZE.toLocaleString("en-US")} SKUs with stock`,
        },
      ],
    },
    [FOUNDER_ANNUAL_PLAN]: {
      trialDays: BILLING_TRIAL_DAYS,
      lineItems: [
        {
          amount: billingFounderAnnualAmount(),
          currencyCode: billingCurrency(),
          interval: BillingInterval.Annual,
        },
        {
          amount: billingFounderAnnualAmount(),
          currencyCode: billingCurrency(),
          interval: BillingInterval.Usage,
          terms: `Founder price: USD ${billingFounderAnnualAmount()} per additional ${BILLING_BLOCK_SIZE.toLocaleString("en-US")} SKUs with stock (12 months)`,
        },
      ],
    },
  },
  future: {
    unstable_newEmbeddedAuthStrategy: true,
    expiringOfflineAccessTokens: true,
  },
  ...(process.env.SHOP_CUSTOM_DOMAIN
    ? { customShopDomains: [process.env.SHOP_CUSTOM_DOMAIN] }
    : {}),
  hooks: {
    afterAuth: async ({ session }) => {
      try {
        const adminGraphql = createShopAdminClient(session.shop, session.accessToken ?? "");
        const result = await ensureProductMetafieldDefinitions(adminGraphql.graphql);
        console.log(
          `[afterAuth] shop=${session.shop} metafield definitions created=${result.created} existing=${result.existing}`,
        );
      } catch (error) {
        console.error(
          `[afterAuth] failed to create metafield definitions for ${session.shop}`,
          error instanceof Error ? error.message : String(error),
        );
      }
    },
  },
});

export default shopify;
export const apiVersion = ApiVersion.April26;
export const addDocumentResponseHeaders = shopify.addDocumentResponseHeaders;
export const authenticate = shopify.authenticate;
export const unauthenticated = shopify.unauthenticated;
export const login = shopify.login;
export const registerWebhooks = shopify.registerWebhooks;
export const sessionStorage = shopify.sessionStorage;

startPriceSyncScheduler();

import { redirect } from "@remix-run/node";
import { BillingReplacementBehavior } from "@shopify/shopify-app-remix/server";
import {
  authenticate,
  BILLING_FOUNDER_SLOTS,
  FOUNDER_ANNUAL_PLAN,
  FOUNDER_MONTHLY_PLAN,
  STANDARD_ANNUAL_PLAN,
  STANDARD_MONTHLY_PLAN,
  getBillingPlans,
  isBillingTestMode,
  isBillingEnabled,
} from "../shopify.server";
import type { BillingPlanInfo } from "../shopify.server";
import db from "../db.server";
import { getBillingPlanByKey } from "../shopify.server";
import { getUsageSnapshotForShop, fetchUsageSubscription, isUsageBlocked } from "./usage-billing.server";
import type { UsageSnapshotView } from "./usage-billing.server";

export {
  FOUNDER_ANNUAL_PLAN,
  FOUNDER_MONTHLY_PLAN,
  STANDARD_ANNUAL_PLAN,
  STANDARD_MONTHLY_PLAN,
  getBillingPlans,
  BILLING_FOUNDER_SLOTS,
};
export type { BillingPlanInfo };

export const ALL_PLANS: string[] = [
  STANDARD_MONTHLY_PLAN,
  STANDARD_ANNUAL_PLAN,
  FOUNDER_MONTHLY_PLAN,
  FOUNDER_ANNUAL_PLAN,
];

export const FOUNDER_PLANS: string[] = [FOUNDER_MONTHLY_PLAN, FOUNDER_ANNUAL_PLAN];

/**
 * The Remix billing helpers are generic over the app config, but the inferred
 * type of `Config["billing"]` resolves to `never` for this configuration, so we
 * describe the slice of the API we use instead.
 */
type BillingApi = {
  require: (options: {
    plans: string[];
    isTest?: boolean;
    onFailure: () => Promise<Response>;
  }) => Promise<unknown>;
  check: (options: { plans: string[]; isTest?: boolean }) => Promise<{
    hasActivePayment: boolean;
    appSubscriptions?: Array<{ id: string; name?: string | null }>;
  }>;
  request: (options: {
    plan: string;
    isTest?: boolean;
    replacementBehavior?: BillingReplacementBehavior;
  }) => Promise<never>;
  cancel: (options: {
    subscriptionId: string;
    isTest?: boolean;
    prorate?: boolean;
  }) => Promise<unknown>;
  updateUsageCappedAmount: (options: {
    subscriptionLineItemId: string;
    cappedAmount: { amount: number; currencyCode: string };
  }) => Promise<never>;
};

function asBillingApi(billing: unknown): BillingApi {
  return billing as unknown as BillingApi;
}

export type BillingStatus = {
  hasActivePayment: boolean;
  activePlanKey: string | null;
  activePlanName: string | null;
  isTestMode: boolean;
  subscriptionId: string | null;
  plans: BillingPlanInfo[];
  founderSlotsLeft: number;
  founderSlotsTotal: number;
  hasFounderSlot: boolean;
  usage: UsageSnapshotView | null;
};

export function isKnownPlan(plan: string | null | undefined): plan is string {
  return typeof plan === "string" && ALL_PLANS.includes(plan);
}

export function isFounderPlan(plan: string | null | undefined): boolean {
  return typeof plan === "string" && FOUNDER_PLANS.includes(plan);
}

export async function countFounderSlots(): Promise<number> {
  return db.founderSlot.count();
}

export async function hasFounderSlot(shop: string): Promise<boolean> {
  const row = await db.founderSlot.findUnique({ where: { shop } });
  return Boolean(row);
}

/**
 * Claims a founder slot for the shop if there is one available. Returns true if
 * the shop already had one or just got it.
 */
export async function claimFounderSlot(shop: string): Promise<boolean> {
  if (await hasFounderSlot(shop)) {
    return true;
  }
  const used = await countFounderSlots();
  if (used >= BILLING_FOUNDER_SLOTS) {
    return false;
  }
  try {
    await db.founderSlot.create({ data: { shop } });
    return true;
  } catch {
    // Unique constraint: another request claimed it for this shop.
    return hasFounderSlot(shop);
  }
}

/**
 * Requires an active subscription on any of the offered plans. If the shop has
 * none, redirects to /app/billing so the merchant can pick a plan.
 * When billing is disabled (BILLING_ENABLED != true), this is a no-op.
 */
export async function requireActiveSubscription(request: Request): Promise<void> {
  if (!isBillingEnabled()) {
    return;
  }
  const { billing, session } = await authenticate.admin(request);
  await asBillingApi(billing).require({
    plans: ALL_PLANS,
    isTest: isBillingTestMode(),
    onFailure: async () => {
      // Preserve the embedded auth query params (embedded, hmac, host,
      // id_token, shop, ...). Dropping them breaks embedded auth and loops
      // the request to /auth/login.
      const url = new URL(request.url);
      throw redirect(`/app/billing${url.search}`);
    },
  });

  // Hard stop: the merchant exceeded the approved usage cap and has not
  // approved a higher one, so we pause syncing and new imports.
  if (await isUsageBlocked(session.shop)) {
    const url = new URL(request.url);
    throw redirect(`/app/billing${url.search}`);
  }
}

/**
 * Returns the current subscription status, the active plan and every plan the
 * merchant can switch to. Used by the billing page itself.
 */
export async function getBillingStatus(request: Request): Promise<BillingStatus> {
  const { billing, session } = await authenticate.admin(request);
  const { hasActivePayment, appSubscriptions } = await asBillingApi(billing).check({
    plans: ALL_PLANS,
    isTest: isBillingTestMode(),
  });
  const subscription = appSubscriptions?.[0] ?? null;
  const activePlanKey = subscription?.name && isKnownPlan(subscription.name)
    ? subscription.name
    : null;

  const [usedSlots, shopHasSlot] = await Promise.all([
    countFounderSlots(),
    hasFounderSlot(session.shop),
  ]);
  const usage = await getUsageSnapshotForShop(session.shop);

  return {
    hasActivePayment,
    activePlanKey,
    activePlanName: subscription?.name ?? null,
    isTestMode: isBillingTestMode(),
    subscriptionId: subscription?.id ?? null,
    plans: getBillingPlans(),
    founderSlotsLeft: Math.max(0, BILLING_FOUNDER_SLOTS - usedSlots),
    founderSlotsTotal: BILLING_FOUNDER_SLOTS,
    hasFounderSlot: shopHasSlot,
    usage,
  };
}

/**
 * Requests a plan (or a plan change). When the merchant already has an active
 * subscription, `replacementBehavior: STANDARD` makes Shopify prorate the
 * unused time and create the new charge instead of requiring a cancel first.
 */
export async function requestPlan(request: Request, plan: string): Promise<never> {
  const { billing, session } = await authenticate.admin(request);
  const status = await getBillingStatus(request);

  if (isFounderPlan(plan)) {
    const claimed = await claimFounderSlot(session.shop);
    if (!claimed) {
      throw new Response("Founder slots are no longer available", { status: 409 });
    }
  }

  return asBillingApi(billing).request({
    plan,
    isTest: isBillingTestMode(),
    ...(status.hasActivePayment
      ? { replacementBehavior: BillingReplacementBehavior.Standard }
      : {}),
  });
}

export async function cancelActiveSubscription(request: Request): Promise<boolean> {
  const { billing } = await authenticate.admin(request);
  const status = await getBillingStatus(request);
  if (!status.subscriptionId) {
    return false;
  }
  await asBillingApi(billing).cancel({
    subscriptionId: status.subscriptionId,
    isTest: isBillingTestMode(),
    prorate: true,
  });
  return true;
}

/**
 * Asks Shopify to raise the usage cap by one more block. Shopify shows the
 * merchant an approval screen, so this always redirects (never returns).
 */
export async function requestCapIncrease(request: Request): Promise<never> {
  const { billing, admin } = await authenticate.admin(request);
  const subscription = await fetchUsageSubscription(admin.graphql);
  if (!subscription) {
    throw new Response("No usage subscription", { status: 400 });
  }
  const plan = getBillingPlanByKey(subscription.planName);
  const increment = plan?.extraBlockAmount ?? subscription.capAmount;
  const nextCap = Math.round((subscription.capAmount + increment) * 100) / 100;

  return asBillingApi(billing).updateUsageCappedAmount({
    subscriptionLineItemId: subscription.lineItemId,
    cappedAmount: {
      amount: nextCap,
      currencyCode: subscription.currencyCode,
    },
  });
}

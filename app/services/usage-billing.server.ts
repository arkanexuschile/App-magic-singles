import db from "../db.server";
import { createShopAdminClient } from "./shopify/admin-client.server";
import type { AdminGraphqlClient } from "./shopify/admin-client.server";
import { BILLING_BLOCK_SIZE, getBillingPlanByKey } from "../shopify.server";

export type UsageSubscription = {
  subscriptionId: string;
  planName: string;
  lineItemId: string;
  capAmount: number;
  balanceUsed: number;
  currencyCode: string;
};

export type UsageStatus = {
  planName: string;
  skuCount: number;
  blocks: number;
  extraBlocks: number;
  dueAmount: number;
  chargedAmount: number;
  capAmount: number;
  capReached: boolean;
  currencyCode: string;
  checkedAt: string | null;
};

const SUBSCRIPTION_QUERY = `#graphql
  query UsageSubscription {
    currentAppInstallation {
      activeSubscriptions {
        id
        name
        status
        lineItems {
          id
          plan {
            pricingDetails {
              ... on AppUsagePricing {
                cappedAmount { amount currencyCode }
                balanceUsed { amount }
                terms
              }
            }
          }
        }
      }
    }
  }
`;

const COUNT_PAGE_QUERY = `#graphql
  query StockedVariantsPage($first: Int!, $after: String, $query: String) {
    productVariants(first: $first, after: $after, query: $query) {
      edges {
        cursor
        node { id }
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
`;

const CREATE_USAGE_MUTATION = `#graphql
  mutation CreateUsageRecord($subscriptionLineItemId: ID!, $price: MoneyInput!, $description: String!, $idempotencyKey: String) {
    appUsageRecordCreate(
      subscriptionLineItemId: $subscriptionLineItemId
      price: $price
      description: $description
      idempotencyKey: $idempotencyKey
    ) {
      appUsageRecord { id }
      userErrors { field message }
    }
  }
`;

type GraphqlResponse<T> = { data?: T; errors?: unknown };

async function runGraphql<T>(
  adminGraphql: AdminGraphqlClient["graphql"],
  query: string,
  variables?: Record<string, unknown>,
): Promise<T> {
  const response = await adminGraphql(query, { variables });
  const json = (await response.json()) as GraphqlResponse<T>;
  if (!response.ok || json.errors) {
    throw new Error(
      `[usage-billing] GraphQL failed: ${JSON.stringify(json.errors ?? response.status).slice(0, 300)}`,
    );
  }
  return (json.data ?? {}) as T;
}

/** Reads the active subscription and its usage (capped) line item. */
export async function fetchUsageSubscription(
  adminGraphql: AdminGraphqlClient["graphql"],
): Promise<UsageSubscription | null> {
  const data = await runGraphql<{
    currentAppInstallation?: {
      activeSubscriptions?: Array<{
        id: string;
        name: string;
        status: string;
        lineItems: Array<{
          id: string;
          plan?: {
            pricingDetails?: {
              cappedAmount?: { amount: number; currencyCode: string };
              balanceUsed?: { amount: number };
            };
          };
        }>;
      }>;
    };
  }>(adminGraphql, SUBSCRIPTION_QUERY);

  const subscriptions = data.currentAppInstallation?.activeSubscriptions ?? [];
  const active = subscriptions.find((sub) => sub.status === "ACTIVE");
  if (!active) {
    return null;
  }
  for (const lineItem of active.lineItems ?? []) {
    const usage = lineItem.plan?.pricingDetails;
    if (usage?.cappedAmount) {
      return {
        subscriptionId: active.id,
        planName: active.name,
        lineItemId: lineItem.id,
        capAmount: Number(usage.cappedAmount.amount ?? 0),
        balanceUsed: Number(usage.balanceUsed?.amount ?? 0),
        currencyCode: usage.cappedAmount.currencyCode ?? "USD",
      };
    }
  }
  return null;
}

/**
 * Number of product variants with stock (inventory_quantity > 0). Foil and
 * non-foil are separate variants and therefore separate SKUs.
 *
 * `productVariantsCount` does not support the `inventory_quantity` filter, so we
 * page through `productVariants` with that filter instead.
 */
export async function countStockedVariants(
  adminGraphql: AdminGraphqlClient["graphql"],
): Promise<number> {
  const pageSize = 250;
  const maxPages = 1000; // safety valve: 250k variants
  let count = 0;
  let after: string | null = null;

  for (let page = 0; page < maxPages; page += 1) {
    const data = await runGraphql<{
      productVariants?: {
        edges: Array<{ cursor: string }>;
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
      };
    }>(adminGraphql, COUNT_PAGE_QUERY, {
      first: pageSize,
      after,
      query: "inventory_quantity:>0",
    });

    const connection = data.productVariants;
    if (!connection) {
      throw new Error("[usage-billing] productVariants query returned no data");
    }
    count += connection.edges.length;
    if (!connection.pageInfo.hasNextPage || !connection.pageInfo.endCursor) {
      return count;
    }
    after = connection.pageInfo.endCursor;
  }

  throw new Error("[usage-billing] stock count exceeded the page limit");
}

export function computeBlocks(skuCount: number): number {
  if (skuCount <= 0) {
    return 1;
  }
  return Math.max(1, Math.ceil(skuCount / BILLING_BLOCK_SIZE));
}

function periodKeyFor(planName: string, now = new Date()): string {
  const plan = getBillingPlanByKey(planName);
  const year = now.getUTCFullYear();
  if (plan?.interval === "annual") {
    return `${year}`;
  }
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

export type UsageSnapshotView = {
  skuCount: number;
  blocks: number;
  extraBlocks: number;
  dueAmount: number;
  chargedAmount: number;
  capReached: boolean;
  checkedAt: string;
};

export async function getUsageSnapshotForShop(shop: string): Promise<UsageSnapshotView | null> {
  const row = await db.usageSnapshot.findFirst({
    where: { shop },
    orderBy: { checkedAt: "desc" },
  });
  if (!row) {
    return null;
  }
  return {
    skuCount: row.skuCount,
    blocks: row.blocks,
    extraBlocks: Math.max(0, row.blocks - 1),
    dueAmount: row.dueAmount,
    chargedAmount: row.chargedAmount,
    capReached: row.capReached,
    checkedAt: row.checkedAt.toISOString(),
  };
}

export type UsageSyncResult =
  | { ok: false; reason: string }
  | {
      ok: true;
      status: UsageStatus;
      chargedNow: number;
    };

/**
 * Counts stocked SKUs and charges the extra blocks through Shopify usage
 * billing, never exceeding the approved cap. Also stores a snapshot so the app
 * can show the usage and whether the merchant must approve a higher cap.
 */
export async function syncUsageForShop(params: {
  shop: string;
  accessToken: string;
}): Promise<UsageSyncResult> {
  const admin = createShopAdminClient(params.shop, params.accessToken);
  const subscription = await fetchUsageSubscription(admin.graphql);
  if (!subscription) {
    return { ok: false, reason: "no_usage_subscription" };
  }
  const plan = getBillingPlanByKey(subscription.planName);
  if (!plan) {
    return { ok: false, reason: "unknown_plan" };
  }

  const skuCount = await countStockedVariants(admin.graphql);
  const blocks = computeBlocks(skuCount);
  const extraBlocks = Math.max(0, blocks - 1);
  const dueAmount = roundMoney(extraBlocks * plan.extraBlockAmount);
  const alreadyCharged = roundMoney(subscription.balanceUsed);
  const capAmount = roundMoney(subscription.capAmount);
  const capacity = Math.max(0, roundMoney(capAmount - alreadyCharged));
  const toCharge = Math.min(Math.max(0, roundMoney(dueAmount - alreadyCharged)), capacity);

  let chargedNow = 0;
  if (toCharge >= 1) {
    const periodKey = periodKeyFor(subscription.planName);
    await runGraphql(admin.graphql, CREATE_USAGE_MUTATION, {
      subscriptionLineItemId: subscription.lineItemId,
      price: { amount: toCharge.toFixed(2), currencyCode: subscription.currencyCode },
      description: `${extraBlocks} additional block(s) of ${BILLING_BLOCK_SIZE.toLocaleString("en-US")} SKUs with stock (${periodKey})`,
      idempotencyKey: `${params.shop}-${periodKey}-${blocks}`,
    });
    chargedNow = toCharge;
  }

  const capReached = dueAmount > capAmount;
  const status: UsageStatus = {
    planName: subscription.planName,
    skuCount,
    blocks,
    extraBlocks,
    dueAmount,
    chargedAmount: roundMoney(alreadyCharged + chargedNow),
    capAmount,
    capReached,
    currencyCode: subscription.currencyCode,
    checkedAt: new Date().toISOString(),
  };

  const periodKey = periodKeyFor(subscription.planName);
  await db.usageSnapshot.upsert({
    where: { shop_periodKey: { shop: params.shop, periodKey } },
    create: {
      shop: params.shop,
      periodKey,
      skuCount,
      blocks,
      chargedAmount: status.chargedAmount,
      dueAmount,
      capReached,
    },
    update: {
      skuCount,
      blocks,
      chargedAmount: status.chargedAmount,
      dueAmount,
      capReached,
      checkedAt: new Date(),
    },
  });

  return { ok: true, status, chargedNow };
}

export function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

/** True when the shop exceeded the approved cap and must approve more. */
export async function isUsageBlocked(shop: string): Promise<boolean> {
  const row = await db.usageSnapshot.findFirst({
    where: { shop },
    orderBy: { checkedAt: "desc" },
  });
  if (!row) {
    return false;
  }
  // Ignore stale snapshots (older than 7 days).
  const ageMs = Date.now() - row.checkedAt.getTime();
  if (ageMs > 7 * 24 * 60 * 60 * 1000) {
    return false;
  }
  return row.capReached;
}

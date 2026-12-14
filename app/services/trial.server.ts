import db from "../db.server";
import type { AdminGraphqlClient } from "./shopify/admin-client.server";

const TRIAL_QUERY = `#graphql
  query TrialState {
    currentAppInstallation {
      activeSubscriptions {
        status
        createdAt
        trialDays
      }
    }
  }
`;

export type TrialState = {
  inTrial: boolean;
  trialStartedAt: Date | null;
};

/** Reads the active subscription and whether it is still in its trial. */
export async function getTrialState(
  adminGraphql: AdminGraphqlClient["graphql"],
): Promise<TrialState> {
  try {
    const response = await adminGraphql(TRIAL_QUERY);
    const json = (await response.json()) as {
      data?: {
        currentAppInstallation?: {
          activeSubscriptions?: Array<{
            status: string;
            createdAt: string;
            trialDays: number;
          }>;
        };
      };
    };
    const subscription = (json.data?.currentAppInstallation?.activeSubscriptions ?? []).find(
      (item) => item.status === "ACTIVE",
    );
    if (!subscription || !subscription.trialDays) {
      return { inTrial: false, trialStartedAt: null };
    }
    const start = new Date(subscription.createdAt);
    const end = new Date(start.getTime() + subscription.trialDays * 24 * 60 * 60 * 1000);
    return { inTrial: Date.now() < end.getTime(), trialStartedAt: start };
  } catch {
    // If we can't read the trial state, do not block the merchant.
    return { inTrial: false, trialStartedAt: null };
  }
}

/** Distinct editions imported by the shop since the given date. */
export async function getTrialEditions(shop: string, since: Date): Promise<Set<string>> {
  const rows = await db.setImportJob.findMany({
    where: { shop, createdAt: { gte: since } },
    select: { setCode: true },
    distinct: ["setCode"],
  });
  return new Set(rows.map((row) => row.setCode.toLowerCase()));
}

/**
 * During the 14-day trial the merchant can import a single edition. Re-importing
 * that same edition (retries) stays allowed; a different one requires an active
 * (paid) subscription.
 */
export async function checkTrialImport(params: {
  shop: string;
  adminGraphql: AdminGraphqlClient["graphql"];
  setCodes: string[];
  isEs: boolean;
}): Promise<{ allowed: true } | { allowed: false; error: string }> {
  const trial = await getTrialState(params.adminGraphql);
  if (!trial.inTrial || !trial.trialStartedAt) {
    return { allowed: true };
  }

  const requested = [...new Set(params.setCodes.map((code) => code.toLowerCase()))];
  if (requested.length > 1) {
    return {
      allowed: false,
      error: params.isEs
        ? "Durante la prueba gratis puedes importar una sola edición. Elige una y vuelve a subir el archivo."
        : "During the free trial you can import a single edition. Pick one and upload the file again.",
    };
  }

  const used = await getTrialEditions(params.shop, trial.trialStartedAt);
  const requestedCode = requested[0];
  if (used.size >= 1 && requestedCode && !used.has(requestedCode)) {
    return {
      allowed: false,
      error: params.isEs
        ? "Ya usaste la edición incluida en la prueba. Suscríbete a un plan para importar más ediciones."
        : "You already used the trial edition. Subscribe to a plan to import more editions.",
    };
  }

  return { allowed: true };
}

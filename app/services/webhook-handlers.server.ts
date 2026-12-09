import type { ActionFunctionArgs } from "@remix-run/node";
import db from "../db.server";
import { authenticate } from "../shopify.server";

/**
 * `authenticate.webhook` validates the HMAC and then loads (and, with expiring
 * offline tokens, refreshes) the shop's offline session. When the app was
 * already uninstalled the refresh fails and the SDK throws
 * `new Response(undefined, { status: 500 })`, which used to bubble up as a 500
 * and made Shopify retry the webhook over and over.
 *
 * Only real authentication failures (bad HMAC, wrong method, bad payload) keep
 * their status. Anything else is logged and acknowledged, because these
 * handlers are idempotent and there is nothing the merchant can do about it.
 */
function isAuthFailure(error: unknown): error is Response {
  return error instanceof Response && [400, 401, 405].includes(error.status);
}

function describeError(error: unknown): string {
  if (error instanceof Response) {
    return `Response ${error.status} ${error.statusText || ""}`.trim();
  }
  if (error instanceof Error) {
    return error.stack ?? error.message;
  }
  return String(error);
}

/** Webhooks that only need to acknowledge the delivery. */
export function createAckWebhookHandler(label: string) {
  return async ({ request }: ActionFunctionArgs) => {
    try {
      const { topic, shop } = await authenticate.webhook(request);
      console.log(`Received ${topic} webhook for ${shop}`);
      return new Response();
    } catch (error) {
      if (isAuthFailure(error)) {
        throw error;
      }
      const shop = request.headers.get("x-shopify-shop-domain") ?? "unknown";
      console.error(`[webhook:${label}] failed for ${shop}`, describeError(error));
      return new Response();
    }
  };
}

/**
 * Cleanup webhooks (app/uninstalled, shop/redact). Deletes the shop session and
 * configuration, and still cleans up by the signed shop domain when the session
 * cannot be refreshed because the app was already uninstalled.
 */
export function createCleanupWebhookHandler(label: string) {
  return async ({ request }: ActionFunctionArgs) => {
    const deleteShopData = async (shop: string) => {
      await db.session.deleteMany({ where: { shop } });
      await db.syncConfiguration.deleteMany({ where: { shop } });
    };

    try {
      const { topic, shop, session } = await authenticate.webhook(request);
      console.log(`Received ${topic} webhook for ${shop}`);
      if (session) {
        await db.session.deleteMany({ where: { shop } });
      }
      await db.syncConfiguration.deleteMany({ where: { shop } });
      return new Response();
    } catch (error) {
      if (isAuthFailure(error)) {
        throw error;
      }
      const shop = request.headers.get("x-shopify-shop-domain");
      console.error(`[webhook:${label}] failed for ${shop ?? "unknown"}`, describeError(error));
      if (shop) {
        try {
          await deleteShopData(shop);
          console.log(`[webhook:${label}] cleanup completed for ${shop}`);
        } catch (cleanupError) {
          console.error(
            `[webhook:${label}] cleanup failed for ${shop}`,
            describeError(cleanupError),
          );
          // Let Shopify retry only when we could not delete the data.
          return new Response(undefined, { status: 500 });
        }
      }
      return new Response();
    }
  };
}

/**
 * Scopes update: refresh the stored scopes. If the session cannot be loaded we
 * just acknowledge, because the next OAuth install writes the fresh scopes.
 */
export function createScopesUpdateWebhookHandler() {
  return async ({ request }: ActionFunctionArgs) => {
    try {
      const { payload, session, topic, shop } = await authenticate.webhook(request);
      console.log(`Received ${topic} webhook for ${shop}`);

      const currentScopes = Array.isArray(payload.current)
        ? payload.current.filter((value): value is string => typeof value === "string")
        : [];

      if (session) {
        await db.session.update({
          where: { id: session.id },
          data: { scope: currentScopes.join(",") },
        });
      }
      return new Response();
    } catch (error) {
      if (isAuthFailure(error)) {
        throw error;
      }
      const shop = request.headers.get("x-shopify-shop-domain") ?? "unknown";
      console.error(`[webhook:app/scopes_update] failed for ${shop}`, describeError(error));
      return new Response();
    }
  };
}

import type { ActionFunctionArgs } from "@remix-run/node";
import db from "../db.server";
import { authenticate } from "../shopify.server";

/**
 * Webhooks that only need to acknowledge the delivery.
 *
 * `authenticate.webhook` also validates the HMAC and tries to load (and, with
 * expiring offline tokens, refresh) the shop's offline session. For shops that
 * already uninstalled the app that refresh fails, which used to bubble up as a
 * 500 and made Shopify retry the webhook over and over. We keep the auth
 * failures (invalid HMAC/method) but acknowledge everything else.
 */
export function createAckWebhookHandler(label: string) {
  return async ({ request }: ActionFunctionArgs) => {
    try {
      const { topic, shop } = await authenticate.webhook(request);
      console.log(`Received ${topic} webhook for ${shop}`);
      return new Response();
    } catch (error) {
      if (error instanceof Response) {
        throw error;
      }
      const shop = request.headers.get("x-shopify-shop-domain") ?? "unknown";
      console.error(
        `[webhook:${label}] failed for ${shop}`,
        error instanceof Error ? error.stack : String(error),
      );
      // Acknowledge: the handler has nothing else to do and the delivery is
      // idempotent. Returning 5xx here only makes Shopify retry.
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
      if (error instanceof Response) {
        throw error;
      }
      const shop = request.headers.get("x-shopify-shop-domain");
      console.error(
        `[webhook:${label}] failed for ${shop ?? "unknown"}`,
        error instanceof Error ? error.stack : String(error),
      );
      if (shop) {
        try {
          await deleteShopData(shop);
          console.log(`[webhook:${label}] cleanup completed for ${shop}`);
        } catch (cleanupError) {
          console.error(
            `[webhook:${label}] cleanup failed for ${shop}`,
            cleanupError instanceof Error ? cleanupError.stack : String(cleanupError),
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
      if (error instanceof Response) {
        throw error;
      }
      const shop = request.headers.get("x-shopify-shop-domain") ?? "unknown";
      console.error(
        `[webhook:app/scopes_update] failed for ${shop}`,
        error instanceof Error ? error.stack : String(error),
      );
      return new Response();
    }
  };
}

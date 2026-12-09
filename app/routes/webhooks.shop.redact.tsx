import { createCleanupWebhookHandler } from "../services/webhook-handlers.server";

export const action = createCleanupWebhookHandler("shop/redact");

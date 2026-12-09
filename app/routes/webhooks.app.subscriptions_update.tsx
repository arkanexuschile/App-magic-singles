import { createAckWebhookHandler } from "../services/webhook-handlers.server";

export const action = createAckWebhookHandler("app/subscriptions_update");

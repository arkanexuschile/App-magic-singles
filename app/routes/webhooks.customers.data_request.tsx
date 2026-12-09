import { createAckWebhookHandler } from "../services/webhook-handlers.server";

// This app stores no customer PII outside the Shopify session/auth context.
// If customer data storage is added later, export it here.
export const action = createAckWebhookHandler("customers/data_request");

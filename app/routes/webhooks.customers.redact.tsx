import { createAckWebhookHandler } from "../services/webhook-handlers.server";

// This app stores no customer PII records. If customer data is added later,
// erase that data before returning so redaction requirements are met.
export const action = createAckWebhookHandler("customers/redact");

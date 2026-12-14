import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { json, redirect } from "@remix-run/node";
import { Form, useActionData, useLoaderData, useNavigation } from "@remix-run/react";
import { TitleBar } from "@shopify/app-bridge-react";
import {
  Badge,
  Banner,
  BlockStack,
  Button,
  Card,
  InlineStack,
  Layout,
  Page,
  Text,
} from "@shopify/polaris";
import { authenticate, isBillingEnabled } from "../shopify.server";
import type { BillingPlanInfo } from "../shopify.server";
import {
  cancelActiveSubscription,
  getBillingStatus,
  isKnownPlan,
  requestCapIncrease,
  requestPlan,
} from "../services/billing.server";
import { detectLanguage } from "../utils/i18n";

const BLOCK_SIZE = 10_000;

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await authenticate.admin(request);
  if (!isBillingEnabled()) {
    throw redirect(`/app${new URL(request.url).search}`);
  }
  const lang = detectLanguage(request);
  const status = await getBillingStatus(request);
  return json({ lang, status });
};

export const action = async ({ request }: ActionFunctionArgs) => {
  await authenticate.admin(request);
  const isEs = detectLanguage(request) === "es";
  const formData = await request.formData();
  const intent = String(formData.get("intent") || "");
  const requestedPlan = String(formData.get("plan") || "");

  if (intent === "subscribe" || intent === "change") {
    if (!isKnownPlan(requestedPlan)) {
      return json(
        { ok: false, error: isEs ? "Plan inválido" : "Invalid plan" },
        { status: 400 },
      );
    }
    await requestPlan(request, requestedPlan);
    return json({ ok: true });
  }

  if (intent === "raise_cap") {
    await requestCapIncrease(request);
    return json({ ok: true });
  }

  if (intent === "cancel") {
    const cancelled = await cancelActiveSubscription(request);
    if (!cancelled) {
      return json(
        { ok: false, error: isEs ? "No hay suscripción activa" : "No active subscription" },
        { status: 400 },
      );
    }
    return json({ ok: true, cancelled: true });
  }

  return json(
    { ok: false, error: isEs ? "Acción no válida" : "Invalid action" },
    { status: 400 },
  );
};

function planTitle(plan: BillingPlanInfo, isEs: boolean): string {
  const interval = plan.interval === "annual" ? (isEs ? "Anual" : "Annual") : isEs ? "Mensual" : "Monthly";
  const kind = plan.kind === "founder" ? (isEs ? "Titanes de Urza · " : "Founder · ") : "";
  return `${kind}${interval}`;
}

function planIntervalLabel(plan: BillingPlanInfo, isEs: boolean): string {
  if (plan.interval === "annual") {
    return isEs ? "cada 12 meses" : "every 12 months";
  }
  return isEs ? "cada 30 días" : "every 30 days";
}

export default function BillingPage() {
  const { lang, status } = useLoaderData<typeof loader>();
  const actionData = useActionData<{ ok?: boolean; cancelled?: boolean; error?: string }>();
  const navigation = useNavigation();
  const isEs = lang === "es";
  const busy = navigation.state === "submitting";
  const activePlan = status.plans.find((plan) => plan.key === status.activePlanKey) ?? null;

  // Founder plans are only offered while slots remain (or to a shop that already
  // holds one, so it can switch between its monthly and annual founder price).
  const founderAvailable = status.hasFounderSlot || status.founderSlotsLeft > 0;
  const visiblePlans = status.plans.filter((plan) => plan.kind === "standard" || founderAvailable);
  const founderMonthlyPlan =
    status.plans.find((plan) => plan.kind === "founder" && plan.interval === "every_30_days") ?? null;

  return (
    <Page>
      <TitleBar title={isEs ? "Suscripción" : "Subscription"} />
      <Layout>
        <Layout.Section>
          <BlockStack gap="400">
            <Card>
              <BlockStack gap="300">
                <InlineStack gap="200" blockAlign="center" align="space-between">
                  <Text as="h2" variant="headingMd">
                    {isEs ? "Plan actual" : "Current plan"}
                  </Text>
                  {status.hasActivePayment ? (
                    <Badge tone="success">
                      {isEs ? "Suscripción activa" : "Active subscription"}
                    </Badge>
                  ) : (
                    <Badge tone="attention">
                      {isEs ? "Sin suscripción activa" : "No active subscription"}
                    </Badge>
                  )}
                </InlineStack>
                {status.hasActivePayment && activePlan ? (
                  <Text as="p" variant="bodyMd">
                    <strong>{planTitle(activePlan, isEs)}</strong> —{" "}
                    {activePlan.currencyCode} {activePlan.amount}{" "}
                    {planIntervalLabel(activePlan, isEs)}
                  </Text>
                ) : (
                  <Text as="p" variant="bodyMd" tone="subdued">
                    {isEs
                      ? "Elige un plan para continuar. Incluye 14 días de prueba y una edición completa de regalo."
                      : "Pick a plan to continue. Includes a 14-day trial and one free full edition."}
                  </Text>
                )}
                {status.isTestMode && (
                  <Text as="p" variant="bodySm" tone="subdued">
                    {isEs
                      ? "Modo de prueba: no se realizará ningún cargo real."
                      : "Test mode: no real charge will be made."}
                  </Text>
                )}
              </BlockStack>
            </Card>

            {status.usage && status.usage.blocks > 1 && !status.usage.capReached && (
              <Banner tone="warning">
                {isEs
                  ? `Superaste el bloque incluido: se están cobrando ${status.usage.extraBlocks} bloque(s) extra según el stock actual.`
                  : `You passed the included block: ${status.usage.extraBlocks} extra block(s) are being charged based on current stock.`}
              </Banner>
            )}

            {status.usage && (
              <Card>
                <BlockStack gap="200">
                  <Text as="h2" variant="headingMd">
                    {isEs ? "Uso del período" : "Usage this period"}
                  </Text>
                  <Text as="p" variant="bodyMd">
                    {isEs
                      ? `${status.usage.skuCount.toLocaleString("es-CL")} SKUs con stock · ${status.usage.blocks} bloque(s) de 10.000`
                      : `${status.usage.skuCount.toLocaleString("en-US")} SKUs with stock · ${status.usage.blocks} block(s) of 10,000`}
                  </Text>
                  <Text as="p" variant="bodySm" tone="subdued">
                    {isEs
                      ? `Uso facturado en el ciclo: ${status.usage.chargedAmount}. Estimado según el stock actual: ${status.usage.dueAmount}.`
                      : `Charged this cycle: ${status.usage.chargedAmount}. Estimated from current stock: ${status.usage.dueAmount}.`}
                  </Text>
                  {status.usage.capReached && (
                    <>
                      <Banner
                        tone="critical"
                        title={isEs ? "Tope de cobro alcanzado" : "Usage cap reached"}
                      >
                        {isEs
                          ? "Autoriza un bloque más para seguir sincronizando e importando ediciones nuevas."
                          : "Approve one more block to keep syncing and importing new editions."}
                      </Banner>
                      <Form method="post">
                        <input type="hidden" name="intent" value="raise_cap" />
                        <Button submit variant="primary" loading={busy} disabled={busy}>
                          {isEs ? "Autorizar un bloque más" : "Approve one more block"}
                        </Button>
                      </Form>
                    </>
                  )}
                </BlockStack>
              </Card>
            )}

            <Card>
              <BlockStack gap="300">
                <Text as="h2" variant="headingMd">
                  {isEs ? "Planes disponibles" : "Available plans"}
                </Text>
                <Text as="p" variant="bodySm" tone="subdued">
                  {isEs
                    ? `Cada plan incluye ${BLOCK_SIZE.toLocaleString("es-CL")} SKUs con stock. Cada bloque adicional de 10.000 se cobra aparte y puedes autorizar más cuando lo necesites.`
                    : `Every plan includes ${BLOCK_SIZE.toLocaleString("en-US")} SKUs with stock. Each additional 10,000 block is charged separately, and you can approve more when needed.`}
                </Text>
                {founderAvailable && founderMonthlyPlan && (
                  <Banner tone="info">
                    {isEs
                      ? `Titanes de Urza: quedan ${status.founderSlotsLeft} de ${status.founderSlotsTotal} cupos con precio de fundador (${founderMonthlyPlan.currencyCode} ${founderMonthlyPlan.amount}/mes y ${founderMonthlyPlan.extraBlockAmount} por bloque extra).`
                      : `Titanes de Urza: ${status.founderSlotsLeft} of ${status.founderSlotsTotal} founder slots left (${founderMonthlyPlan.currencyCode} ${founderMonthlyPlan.amount}/month and ${founderMonthlyPlan.extraBlockAmount} per extra block).`}
                  </Banner>
                )}
                <BlockStack gap="300">
                  {visiblePlans.map((plan) => {
                    const isActive = status.activePlanKey === plan.key;
                    return (
                      <Card key={plan.key} padding="300">
                        <InlineStack gap="300" blockAlign="center" align="space-between" wrap>
                          <BlockStack gap="100">
                            <InlineStack gap="200" blockAlign="center">
                              <Text as="h3" variant="headingSm">
                                {planTitle(plan, isEs)}
                              </Text>
                              {plan.kind === "founder" && <Badge tone="attention">Titanes</Badge>}
                              {isActive && (
                                <Badge tone="success">
                                  {isEs ? "Plan actual" : "Current plan"}
                                </Badge>
                              )}
                            </InlineStack>
                            <Text as="p" variant="bodyMd">
                              {plan.currencyCode} {plan.amount} {planIntervalLabel(plan, isEs)}
                              {" · "}
                              {isEs
                                ? `${plan.trialDays} días de prueba`
                                : `${plan.trialDays}-day trial`}
                            </Text>
                            <Text as="p" variant="bodySm" tone="subdued">
                              {isEs
                                ? `Hasta ${plan.currencyCode} ${plan.maxCharge} sin aprobación adicional · ${plan.currencyCode} ${plan.extraBlockAmount} por cada 10.000 SKUs extra`
                                : `Up to ${plan.currencyCode} ${plan.maxCharge} without extra approval · ${plan.currencyCode} ${plan.extraBlockAmount} per additional 10,000 SKUs`}
                            </Text>
                          </BlockStack>
                          {!isActive && (
                            <Form method="post">
                              <input
                                type="hidden"
                                name="intent"
                                value={status.hasActivePayment ? "change" : "subscribe"}
                              />
                              <input type="hidden" name="plan" value={plan.key} />
                              <Button submit variant="primary" loading={busy} disabled={busy}>
                                {status.hasActivePayment
                                  ? isEs
                                    ? "Cambiar a este plan"
                                    : "Switch to this plan"
                                  : isEs
                                    ? "Suscribirme"
                                    : "Subscribe"}
                              </Button>
                            </Form>
                          )}
                        </InlineStack>
                      </Card>
                    );
                  })}
                </BlockStack>
              </BlockStack>
            </Card>

            {actionData?.cancelled && (
              <Banner tone="success">
                {isEs ? "Suscripción cancelada." : "Subscription cancelled."}
              </Banner>
            )}
            {actionData?.error && <Banner tone="critical">{actionData.error}</Banner>}

            {status.hasActivePayment && (
              <Card>
                <BlockStack gap="200">
                  <Text as="h3" variant="headingSm">
                    {isEs ? "Cancelar suscripción" : "Cancel subscription"}
                  </Text>
                  <Text as="p" variant="bodySm" tone="subdued">
                    {isEs
                      ? "Si cancelas, se detienen la sincronización y las importaciones nuevas. Tus productos ya creados se mantienen en la tienda."
                      : "If you cancel, syncing and new imports stop. Products already created stay in your store."}
                  </Text>
                  <Form method="post">
                    <input type="hidden" name="intent" value="cancel" />
                    <Button submit tone="critical" loading={busy} disabled={busy}>
                      {isEs ? "Cancelar suscripción" : "Cancel subscription"}
                    </Button>
                  </Form>
                </BlockStack>
              </Card>
            )}
          </BlockStack>
        </Layout.Section>
      </Layout>
    </Page>
  );
}

import { createHash } from 'node:crypto';

export interface SandboxSettings {
  scope: string;
  clientId: string;
  secret: string;
  webhook: string;
  allowCheckout: boolean;
}

// payment_enabled refers to real-money payments in all public v1/v2 contracts.
export type PaymentConfig = {
  enabled: false;
  status: 'disabled' | 'missing_configuration' | 'pending_integration' | 'sandbox';
  sandbox?: SandboxSettings;
};

export function loadPaymentConfig(env: NodeJS.ProcessEnv): PaymentConfig {
  const allowCheckout = env.PAYPAL_ENABLED === 'true';
  const clientId = env.PAYPAL_CLIENT_ID?.trim(), secret = env.PAYPAL_CLIENT_SECRET?.trim();
  const webhook = env.PAYPAL_WEBHOOK_ID?.trim();
  const environment = env.PAYPAL_ENVIRONMENT;
  const display: PaymentConfig = { enabled: false, status: 'disabled' };
  if (!clientId || !secret || !webhook || !['sandbox','live'].includes(environment ?? '')) {
    if (allowCheckout) display.status = 'missing_configuration';
  } else if (environment === 'sandbox') {
    if (allowCheckout) display.status = 'sandbox';
    // Closing new checkouts must not drop renewals, refunds or cancellations.
    const scope = 'sandbox:' + createHash('sha256').update(clientId).digest('hex');
    Object.defineProperty(display, 'sandbox', { value: { scope, clientId, secret, webhook, allowCheckout } });
  } else if (allowCheckout) {
    display.status = 'pending_integration';
  }
  return display;
}

// Keep checkout closed until server-side PayPal verification and fulfilment are implemented.
// Only expose the switch state to the app. Credentials are never needed for catalog reads.
export type PaymentConfig = {
  enabled: false;
  status: 'disabled' | 'missing_configuration' | 'pending_integration';
};

export function loadPaymentConfig(env: NodeJS.ProcessEnv): PaymentConfig {
  if (env.PAYPAL_ENABLED !== 'true') return { enabled: false, status: 'disabled' };
  const configured = (env.PAYPAL_ENVIRONMENT === 'sandbox' || env.PAYPAL_ENVIRONMENT === 'live')
    && [env.PAYPAL_CLIENT_ID, env.PAYPAL_CLIENT_SECRET, env.PAYPAL_WEBHOOK_ID].every(value => !!value?.trim());
  return { enabled: false, status: configured ? 'pending_integration' : 'missing_configuration' };
}

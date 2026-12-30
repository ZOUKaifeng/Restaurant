-- Sandbox data never contributes to paid subscriptions, quotas or revenue.
-- Scope separates PayPal apps. Existing orders keep their original server quotation.
CREATE TABLE paypal_plans (
  scope text NOT NULL,
  price_id text NOT NULL REFERENCES billing_price_versions(id),
  plan_id text NOT NULL,
  PRIMARY KEY(scope,price_id),
  UNIQUE(scope,plan_id)
);
CREATE TABLE paypal_checkouts (
  id uuid PRIMARY KEY,
  scope text NOT NULL CHECK(scope ~ '^sandbox:[a-f0-9]{64}$'),
  account_id text NOT NULL REFERENCES billing_accounts(id),
  request_key uuid NOT NULL,
  item_id text NOT NULL,
  kind text NOT NULL CHECK(kind IN ('subscription','pack')),
  name text NOT NULL,
  amount_minor integer NOT NULL CHECK(amount_minor>0),
  credits integer NOT NULL CHECK(credits>=0),
  plan_id text,
  remote_id text,
  status text NOT NULL DEFAULT 'creating' CHECK(status IN
    ('creating','pending','approved','active','suspended','past_due','cancelled','expired','completed','failed','refunded','review')),
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  checked_at timestamptz,
  UNIQUE(scope,account_id,request_key),
  UNIQUE(scope,remote_id),
  UNIQUE(scope,id),
  FOREIGN KEY(scope,plan_id) REFERENCES paypal_plans(scope,plan_id),
  CHECK((kind='subscription')=(plan_id IS NOT NULL))
);
CREATE UNIQUE INDEX paypal_one_subscription ON paypal_checkouts(scope,account_id)
  WHERE kind='subscription' AND status IN ('creating','pending','approved','active','suspended','past_due','review');
CREATE INDEX paypal_history ON paypal_checkouts(scope,account_id,created_at DESC);

CREATE TABLE paypal_receipts (
  scope text NOT NULL,
  checkout_id uuid NOT NULL,
  transaction_id text NOT NULL,
  PRIMARY KEY(scope,transaction_id),
  FOREIGN KEY(scope,checkout_id) REFERENCES paypal_checkouts(scope,id),
  paid_at timestamptz NOT NULL,
  expires_at timestamptz,
  removed_at timestamptz,
  status text NOT NULL CHECK(status IN ('completed','refunded','review')),
  CHECK((status='completed')=(removed_at IS NULL)),
  CHECK(expires_at IS NULL OR expires_at>paid_at)
);
CREATE INDEX paypal_receipts_checkout ON paypal_receipts(checkout_id,paid_at);
CREATE TABLE paypal_events (
  scope text NOT NULL,
  event_id text NOT NULL,
  event_type text NOT NULL,
  checkout_id uuid NOT NULL,
  FOREIGN KEY(scope,checkout_id) REFERENCES paypal_checkouts(scope,id),
  processed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(scope,event_id)
);

DO $roles$
DECLARE
  app text := CASE WHEN current_user='restaurant_test_owner' AND current_database()='restaurant_test'
    THEN 'restaurant_test_app' ELSE 'restaurant_app' END;
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['paypal_plans','paypal_checkouts','paypal_receipts','paypal_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC',t);
    EXECUTE format('GRANT SELECT, INSERT ON %I TO %I',t,app);
    EXECUTE format('CREATE POLICY payment_app ON %I TO %I USING (true) WITH CHECK (true)',t,app);
  END LOOP;
  EXECUTE format('GRANT UPDATE(remote_id,status,revision,checked_at) ON paypal_checkouts TO %I',app);
  EXECUTE format('GRANT UPDATE(status,expires_at,removed_at) ON paypal_receipts TO %I',app);
END $roles$;

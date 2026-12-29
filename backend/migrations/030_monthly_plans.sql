-- The hosting-only tier can have a zero allowance. Keep NULL reserved for unlimited.
ALTER TABLE billing_plan_versions
  DROP CONSTRAINT billing_plan_versions_monthly_credits_check,
  ADD CONSTRAINT billing_plan_versions_monthly_credits_check CHECK (
    monthly_credits BETWEEN 1 AND 9007199254740991 OR
    (code='maintain' AND ai_mode='limited' AND monthly_credits=0)
  );

-- Retire only 011's drafts. Historical subscriptions and grants keep their original IDs and amounts.
UPDATE billing_price_versions SET status='retired'
WHERE status='draft' AND plan_version_id IN (
  'bpv_000000000000000000000001','bpv_000000000000000000000002','bpv_000000000000000000000003'
);
UPDATE billing_plan_versions SET status='retired'
WHERE status='draft' AND id IN (
  'bpv_000000000000000000000001','bpv_000000000000000000000002','bpv_000000000000000000000003'
);

-- Confirm the allowance and site count only. No purchase, subscription or credit grant.
INSERT INTO billing_plan_versions
  (id,code,version,name,ai_mode,monthly_credits,hosted_site_limit,allocation_status,grant_schedule)
VALUES
  ('bpv_000000000000000000000004','maintain',2,'Maintain','limited',0,1,'confirmed','service_month'),
  ('bpv_000000000000000000000005','build',2,'Build','limited',2000,1,'confirmed','service_month');

INSERT INTO billing_price_versions(id,plan_version_id,interval,amount_minor) VALUES
  ('bpr_000000000000000000000008','bpv_000000000000000000000004','month',990),
  ('bpr_000000000000000000000009','bpv_000000000000000000000005','month',2900);

INSERT INTO billing_credit_pack_versions(id,name,credits,amount_minor,validity_policy) VALUES
  ('bcp_000000000000000000000001','500 credits',500,700,'never_expires'),
  ('bcp_000000000000000000000002','1,000 credits',1000,1400,'never_expires'),
  ('bcp_000000000000000000000003','2,000 credits',2000,2800,'never_expires'),
  ('bcp_000000000000000000000004','5,000 credits',5000,7000,'never_expires');

-- First-party traffic only. No raw URLs, IPs, user agents, email or authentication cookies.
CREATE TABLE platform_traffic (
  event_id uuid PRIMARY KEY,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  visitor text NOT NULL CHECK(visitor ~ '^[a-f0-9]{64}$'),
  account text CHECK(account ~ '^[a-f0-9]{64}$'),
  page text NOT NULL CHECK(page IN ('home','examples','pricing','register','login','app','billing','usage','sessions','legal','auth','signup')),
  channel text NOT NULL CHECK(channel IN ('direct','search','social','referral','internal')),
  device text NOT NULL CHECK(device IN ('mobile','desktop','tablet')),
  country text NOT NULL CHECK(country ~ '^[A-Z]{2}$')
);
ALTER TABLE platform_traffic ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON platform_traffic FROM PUBLIC;
CREATE INDEX platform_traffic_time ON platform_traffic(occurred_at);
CREATE INDEX platform_traffic_accounts ON platform_traffic(account,occurred_at) WHERE account IS NOT NULL;
CREATE INDEX analytics_events_time ON analytics_events(namespace,occurred_at);
DO $grant$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['restaurant_app','restaurant_test_app'] LOOP
    IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN
      EXECUTE format('GRANT SELECT, INSERT(event_id,visitor,account,page,channel,device,country), DELETE ON platform_traffic TO %I',r);
      EXECUTE format('CREATE POLICY %I ON platform_traffic FOR SELECT TO %I USING(true)','traffic_read_'||r,r);
      EXECUTE format('CREATE POLICY %I ON platform_traffic FOR INSERT TO %I WITH CHECK(true)','traffic_insert_'||r,r);
      EXECUTE format('CREATE POLICY %I ON platform_traffic FOR DELETE TO %I USING(occurred_at < now()-interval ''120 days'')','traffic_expired_'||r,r);
    END IF;
  END LOOP;
END $grant$;

CREATE TABLE website_domains (
  id text PRIMARY KEY,
  restaurant_id text NOT NULL UNIQUE REFERENCES restaurants(id),
  hostname text NOT NULL UNIQUE CHECK(hostname=lower(hostname) AND length(hostname) BETWEEN 4 AND 253),
  verification_token text NOT NULL,
  provider_id text,
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','active','error','deleting')),
  hostname_status text NOT NULL DEFAULT 'pending',
  ssl_status text NOT NULL DEFAULT 'pending',
  ownership_verified boolean NOT NULL DEFAULT false,
  dns_verified boolean NOT NULL DEFAULT false,
  dns_records jsonb NOT NULL DEFAULT '[]',
  last_error text,
  checked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE website_domains ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON website_domains FROM PUBLIC;
DO $grant$
DECLARE r text;
BEGIN
 FOREACH r IN ARRAY ARRAY['restaurant_app','restaurant_test_app'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN
   EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON website_domains TO %I',r);
   EXECUTE format('CREATE POLICY %I ON website_domains TO %I USING(true) WITH CHECK(true)','website_domains_'||r,r);
  END IF;
 END LOOP;
END $grant$;

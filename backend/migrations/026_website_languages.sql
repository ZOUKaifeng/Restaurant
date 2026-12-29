ALTER TABLE restaurants ADD COLUMN website_languages jsonb NOT NULL DEFAULT '{"locales":[],"translations":{}}'::jsonb
  CHECK(jsonb_typeof(website_languages)='object' AND jsonb_typeof(website_languages->'locales')='array'
    AND jsonb_typeof(website_languages->'translations')='object' AND octet_length(website_languages::text)<=200000);
DO $grant$
DECLARE r text;
BEGIN
 FOREACH r IN ARRAY ARRAY['restaurant_app','restaurant_test_app'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN
   EXECUTE format('GRANT UPDATE(website_languages) ON restaurants TO %I',r);
  END IF;
 END LOOP;
END $grant$;

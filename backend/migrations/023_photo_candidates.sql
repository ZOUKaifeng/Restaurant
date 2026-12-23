ALTER TABLE assets DROP CONSTRAINT assets_origin_check;
ALTER TABLE assets ADD CONSTRAINT assets_origin_check CHECK(origin IN ('upload','ai_enhanced'));
CREATE TABLE photo_candidates (
  id text PRIMARY KEY CHECK(id ~ '^phc_[A-Za-z0-9_-]{24}$'),
  restaurant_id text NOT NULL REFERENCES restaurants(id),
  turn_id text NOT NULL, action_id text NOT NULL UNIQUE REFERENCES conversation_actions(id),
  source_asset_id text NOT NULL, parent_candidate_id text,
  prompt text NOT NULL CHECK(length(prompt) BETWEEN 1 AND 2000),
  model text NOT NULL, project_id text NOT NULL, location text NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','running','ready','saved','failed','expired')),
  asset_id text NOT NULL UNIQUE CHECK(asset_id ~ '^ast_[A-Za-z0-9_-]{24}$'),
  storage_backend text NOT NULL CHECK(storage_backend IN ('local','s3')),
  storage_key text NOT NULL UNIQUE, checksum text, size_bytes integer, width_px integer, height_px integer,
  usage jsonb, error_code text, started_at timestamptz,
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '7 days',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(restaurant_id,id),
  FOREIGN KEY(turn_id,restaurant_id) REFERENCES conversation_turns(id,restaurant_id),
  FOREIGN KEY(restaurant_id,source_asset_id) REFERENCES assets(restaurant_id,id),
  FOREIGN KEY(restaurant_id,parent_candidate_id) REFERENCES photo_candidates(restaurant_id,id),
  CHECK(storage_key=restaurant_id||'/'||asset_id||'.png'),
  CHECK(status NOT IN ('ready','saved') OR (checksum ~ '^[a-f0-9]{64}$' AND size_bytes BETWEEN 1 AND 10485760 AND width_px>0 AND height_px>0))
);
CREATE INDEX photo_candidates_restaurant ON photo_candidates(restaurant_id,created_at DESC);
ALTER TABLE photo_candidates ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON photo_candidates FROM PUBLIC;
DO $grant$
DECLARE r text;
BEGIN
 FOREACH r IN ARRAY ARRAY['restaurant_app','restaurant_test_app'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN
   EXECUTE format('GRANT SELECT,INSERT ON photo_candidates TO %I',r);
   EXECUTE format('GRANT UPDATE(status,checksum,size_bytes,width_px,height_px,usage,error_code,started_at,updated_at) ON photo_candidates TO %I',r);
   EXECUTE format('GRANT INSERT(origin) ON assets TO %I',r);
   EXECUTE format('CREATE POLICY %I ON photo_candidates FOR SELECT TO %I USING(true)','photo_select_'||r,r);
   EXECUTE format('CREATE POLICY %I ON photo_candidates FOR INSERT TO %I WITH CHECK(true)','photo_insert_'||r,r);
   EXECUTE format('CREATE POLICY %I ON photo_candidates FOR UPDATE TO %I USING(true) WITH CHECK(true)','photo_update_'||r,r);
  END IF;
 END LOOP;
END $grant$;

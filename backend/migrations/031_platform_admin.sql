-- Existing sign-ins stay merchant-only. Password resets and "sign out everywhere"
-- still revoke both types of session through auth_sessions.
ALTER TABLE auth_sessions ADD COLUMN session_scope text NOT NULL DEFAULT 'merchant'
  CHECK (session_scope IN ('merchant','admin'));

CREATE FUNCTION revoke_platform_admin_sessions() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,public AS $fn$
BEGIN
  UPDATE public.auth_sessions SET revoked_at=clock_timestamp(),updated_at=clock_timestamp()
    WHERE user_id=OLD.id AND session_scope='admin' AND revoked_at IS NULL;
  RETURN NEW;
END $fn$;
REVOKE ALL ON FUNCTION revoke_platform_admin_sessions() FROM PUBLIC;
CREATE TRIGGER revoke_platform_admin_sessions AFTER UPDATE OF platform_role,status ON users
  FOR EACH ROW WHEN (OLD.platform_role='admin' AND (NEW.platform_role<>'admin' OR NEW.status<>'active'))
  EXECUTE FUNCTION revoke_platform_admin_sessions();

CREATE INDEX audit_logs_recent ON audit_logs(created_at DESC,id DESC);
DO $grant$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['restaurant_app','restaurant_test_app'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname=r) THEN
      EXECUTE format('GRANT UPDATE(last_seen_at) ON auth_sessions TO %I',r);
      EXECUTE format('GRANT SELECT(id,actor_type,actor_user_id,action,entity_type,entity_id,outcome,created_at) ON audit_logs TO %I',r);
    END IF;
  END LOOP;
END $grant$;

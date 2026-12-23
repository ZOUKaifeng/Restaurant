-- PostgreSQL CHECK accepts NULL: ready results must explicitly have all metadata.
ALTER TABLE photo_candidates ADD CONSTRAINT photo_ready_metadata CHECK (
  status NOT IN ('ready','saved') OR
  (checksum IS NOT NULL AND size_bytes IS NOT NULL AND width_px IS NOT NULL AND height_px IS NOT NULL)
);
CREATE OR REPLACE FUNCTION guard_enhanced_asset() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $fn$
BEGIN
 IF NEW.origin='ai_enhanced' AND NOT EXISTS(
   SELECT 1 FROM public.photo_candidates p JOIN public.assets source
     ON source.id=p.source_asset_id AND source.restaurant_id=p.restaurant_id
   WHERE p.asset_id=NEW.id AND p.restaurant_id=NEW.restaurant_id
     AND p.status='ready' AND p.expires_at>clock_timestamp() AND p.storage_key=NEW.storage_key AND p.storage_backend=NEW.storage_backend
     AND p.checksum=NEW.checksum AND p.size_bytes=NEW.size_bytes AND p.width_px=NEW.width_px AND p.height_px=NEW.height_px
     AND source.status='ready' AND source.safety_status='approved' AND NEW.kind=source.kind
     AND NEW.source_checksum=source.checksum AND NEW.mime_type='image/png' AND NEW.rights_confirmed_at IS NOT NULL
 ) THEN
  RAISE EXCEPTION 'AI素材必须来自未过期的真实候选并保留来源' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $fn$;

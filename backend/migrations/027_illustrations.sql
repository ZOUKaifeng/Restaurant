ALTER TABLE assets DROP CONSTRAINT assets_origin_check;
ALTER TABLE assets ADD CONSTRAINT assets_origin_check CHECK(origin IN ('upload','ai_enhanced','ai_illustration'));
ALTER TABLE photo_candidates ALTER COLUMN source_asset_id DROP NOT NULL;
ALTER TABLE photo_candidates ADD CONSTRAINT illustration_no_parent CHECK(source_asset_id IS NOT NULL OR parent_candidate_id IS NULL);

CREATE OR REPLACE FUNCTION guard_photo_candidate() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $fn$
BEGIN
 IF TG_OP='INSERT' THEN
  IF NEW.status<>'queued' OR NOT EXISTS(SELECT 1 FROM public.conversation_actions a JOIN public.conversation_turns t
    ON t.id=a.turn_id AND t.restaurant_id=a.restaurant_id
    WHERE a.id=NEW.action_id AND a.turn_id=NEW.turn_id AND a.restaurant_id=NEW.restaurant_id AND (
        (a.tool_name='enhance_photo' AND a.arguments->>'source_asset_id'=NEW.source_asset_id)
        OR (a.tool_name='generate_illustration' AND NEW.source_asset_id IS NULL AND NEW.parent_candidate_id IS NULL)
      ) AND a.arguments->>'prompt'=NEW.prompt
      AND (a.arguments->>'parent_candidate_id') IS NOT DISTINCT FROM NEW.parent_candidate_id
      AND t.status='running' AND t.lease_expires_at>clock_timestamp()) THEN
   RAISE EXCEPTION '图片候选必须关联实际进行中的工具调用' USING ERRCODE='23514';
  END IF;
 ELSIF TG_OP='UPDATE' THEN
  IF (NEW.id,NEW.restaurant_id,NEW.turn_id,NEW.action_id,NEW.source_asset_id,NEW.parent_candidate_id,NEW.prompt,
      NEW.model,NEW.project_id,NEW.location,NEW.asset_id,NEW.storage_backend,NEW.storage_key)
     IS DISTINCT FROM (OLD.id,OLD.restaurant_id,OLD.turn_id,OLD.action_id,OLD.source_asset_id,OLD.parent_candidate_id,OLD.prompt,
      OLD.model,OLD.project_id,OLD.location,OLD.asset_id,OLD.storage_backend,OLD.storage_key) THEN
   RAISE EXCEPTION '图片候选来源不可覆写' USING ERRCODE='23514';
  END IF;
  IF NEW.status<>OLD.status AND NOT ((OLD.status='queued' AND NEW.status IN ('running','failed','expired')) OR
    (OLD.status='running' AND NEW.status IN ('ready','failed','expired')) OR
    (OLD.status='ready' AND NEW.status IN ('saved','expired')) OR (OLD.status='failed' AND NEW.status='expired')) THEN
   RAISE EXCEPTION '图片候选状态转换无效' USING ERRCODE='23514';
  END IF;
  IF OLD.status IN ('ready','saved','expired') AND (NEW.checksum,NEW.size_bytes,NEW.width_px,NEW.height_px) IS DISTINCT FROM
    (OLD.checksum,OLD.size_bytes,OLD.width_px,OLD.height_px) THEN
   RAISE EXCEPTION '已完成图片内容不可覆写' USING ERRCODE='23514';
  END IF;
  IF NEW.status='saved' AND NOT EXISTS(SELECT 1 FROM public.assets a WHERE a.id=NEW.asset_id AND a.restaurant_id=NEW.restaurant_id
    AND a.origin=CASE WHEN NEW.source_asset_id IS NULL THEN 'ai_illustration' ELSE 'ai_enhanced' END AND a.storage_key=NEW.storage_key AND a.checksum=NEW.checksum AND a.size_bytes=NEW.size_bytes) THEN
   RAISE EXCEPTION '保存结果必须对应实际素材' USING ERRCODE='23514';
  END IF;
 END IF;
 RETURN NEW;
END $fn$;

CREATE OR REPLACE FUNCTION guard_enhanced_asset() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $fn$
BEGIN
 IF NEW.origin='ai_illustration' AND NOT EXISTS(
   SELECT 1 FROM public.photo_candidates p
   WHERE p.asset_id=NEW.id AND p.restaurant_id=NEW.restaurant_id AND p.source_asset_id IS NULL
     AND p.status='ready' AND p.expires_at>clock_timestamp() AND p.storage_key=NEW.storage_key AND p.storage_backend=NEW.storage_backend
     AND p.checksum=NEW.checksum AND p.size_bytes=NEW.size_bytes AND p.width_px=NEW.width_px AND p.height_px=NEW.height_px
     AND NEW.kind='restaurant_photo' AND NEW.source_checksum=NEW.checksum AND NEW.mime_type='image/png' AND NEW.rights_confirmed_at IS NOT NULL
 ) THEN
   RAISE EXCEPTION 'Illustration must match a current candidate' USING ERRCODE='23514';
 END IF;
 IF NEW.origin='ai_enhanced' AND NOT EXISTS(
   SELECT 1 FROM public.photo_candidates p JOIN public.assets source
     ON source.id=p.source_asset_id AND source.restaurant_id=p.restaurant_id
   WHERE p.asset_id=NEW.id AND p.restaurant_id=NEW.restaurant_id
     AND p.status='ready' AND p.expires_at>clock_timestamp() AND p.storage_key=NEW.storage_key AND p.storage_backend=NEW.storage_backend
     AND p.checksum=NEW.checksum AND p.size_bytes=NEW.size_bytes AND p.width_px=NEW.width_px AND p.height_px=NEW.height_px
     AND source.origin<>'ai_illustration' AND source.status='ready' AND source.safety_status='approved' AND NEW.kind=source.kind
     AND NEW.source_checksum=source.checksum AND NEW.mime_type='image/png' AND NEW.rights_confirmed_at IS NOT NULL
 ) THEN
  RAISE EXCEPTION 'AI素材必须来自未过期的真实候选并保留来源' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $fn$;

CREATE OR REPLACE FUNCTION guard_website_asset_reference() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $fn$
BEGIN
  IF TG_OP='UPDATE' THEN RAISE EXCEPTION '素材引用不可覆写' USING ERRCODE='23514'; END IF;
  IF TG_OP='DELETE' THEN
    IF OLD.purpose='website_version' THEN RAISE EXCEPTION '网页版本素材引用永久保留' USING ERRCODE='23514'; END IF;
    IF current_user IN ('restaurant_app','restaurant_test_app') AND NOT (
      (OLD.purpose IN ('photo_source','photo_parent') AND EXISTS(SELECT 1 FROM public.photo_candidates p
        WHERE p.id=OLD.resource_id AND p.restaurant_id=OLD.restaurant_id AND p.status='expired')) OR
      (OLD.purpose='website_job' AND EXISTS (SELECT 1 FROM public.website_jobs j
        WHERE j.id=OLD.resource_id AND j.restaurant_id=OLD.restaurant_id AND j.status='failed')) OR
      (OLD.purpose='menu_job' AND EXISTS (SELECT 1 FROM public.menu_jobs j
        WHERE j.id=OLD.resource_id AND j.restaurant_id=OLD.restaurant_id AND j.status='failed'))
    ) THEN RAISE EXCEPTION '仅允许释放失败任务自己的引用' USING ERRCODE='42501'; END IF;
    RETURN OLD;
  END IF;
  PERFORM 1 FROM public.restaurants WHERE id=NEW.restaurant_id FOR UPDATE;
  PERFORM 1 FROM public.assets WHERE restaurant_id=NEW.restaurant_id AND id=NEW.asset_id AND status='ready' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION '素材不可引用' USING ERRCODE='23514'; END IF;
  IF NEW.purpose='website_version' THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.website_versions v JOIN public.assets a
        ON a.restaurant_id=v.restaurant_id AND a.id=NEW.asset_id AND a.status='ready' AND a.safety_status='approved'
      WHERE v.id=NEW.resource_id AND v.restaurant_id=NEW.restaurant_id AND NEW.asset_id=ANY(v.asset_ids)
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(v.snapshot->'assets') saved WHERE
          saved=jsonb_build_object('id',a.id,'kind',a.kind,'mime_type',a.mime_type,'checksum',a.checksum,
            'width_px',a.width_px,'height_px',a.height_px))
    ) THEN RAISE EXCEPTION '版本引用须精确匹配同店已确认素材清单' USING ERRCODE='23514'; END IF;
  ELSIF current_user IN ('restaurant_app','restaurant_test_app') AND NOT (
    (NEW.purpose='photo_source' AND EXISTS(SELECT 1 FROM public.photo_candidates p
      WHERE p.id=NEW.resource_id AND p.restaurant_id=NEW.restaurant_id AND p.status='queued' AND p.source_asset_id=NEW.asset_id)) OR
    (NEW.purpose='photo_parent' AND EXISTS(SELECT 1 FROM public.photo_candidates p JOIN public.photo_candidates parent
      ON parent.id=p.parent_candidate_id AND parent.restaurant_id=p.restaurant_id
      WHERE p.id=NEW.resource_id AND p.restaurant_id=NEW.restaurant_id AND p.status='queued'
        AND parent.status='saved' AND parent.asset_id=NEW.asset_id)) OR
    (NEW.purpose='website_job' AND EXISTS (SELECT 1 FROM public.website_jobs j
      WHERE j.id=NEW.resource_id AND j.restaurant_id=NEW.restaurant_id AND j.kind='generate' AND j.status='queued'
        AND j.snapshot->'assets' @> jsonb_build_array(jsonb_build_object('id',NEW.asset_id)))) OR
    (NEW.purpose='menu_job' AND EXISTS (SELECT 1 FROM public.menu_jobs j
      WHERE j.id=NEW.resource_id AND j.restaurant_id=NEW.restaurant_id AND j.status='queued'
        AND j.sources @> jsonb_build_array(jsonb_build_object('id',NEW.asset_id))))
  ) THEN RAISE EXCEPTION '仅允许已入队任务引用其快照来源' USING ERRCODE='42501'; END IF;
  RETURN NEW;
END $fn$;

CREATE FUNCTION guard_photo_candidate() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $fn$
BEGIN
 IF TG_OP='INSERT' THEN
  IF NEW.status<>'queued' OR NOT EXISTS(SELECT 1 FROM public.conversation_actions a JOIN public.conversation_turns t
    ON t.id=a.turn_id AND t.restaurant_id=a.restaurant_id
    WHERE a.id=NEW.action_id AND a.turn_id=NEW.turn_id AND a.restaurant_id=NEW.restaurant_id AND a.tool_name='enhance_photo'
      AND a.arguments->>'source_asset_id'=NEW.source_asset_id AND a.arguments->>'prompt'=NEW.prompt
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
    AND a.origin='ai_enhanced' AND a.storage_key=NEW.storage_key AND a.checksum=NEW.checksum AND a.size_bytes=NEW.size_bytes) THEN
   RAISE EXCEPTION '保存结果必须对应实际素材' USING ERRCODE='23514';
  END IF;
 END IF;
 RETURN NEW;
END $fn$;
CREATE TRIGGER photo_candidate_guard BEFORE INSERT OR UPDATE ON photo_candidates FOR EACH ROW EXECUTE FUNCTION guard_photo_candidate();
REVOKE ALL ON FUNCTION guard_photo_candidate() FROM PUBLIC;

CREATE FUNCTION guard_enhanced_asset() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $fn$
BEGIN
 IF NEW.origin='ai_enhanced' AND NOT EXISTS(SELECT 1 FROM public.photo_candidates p WHERE p.asset_id=NEW.id AND p.restaurant_id=NEW.restaurant_id
   AND p.status='ready' AND p.expires_at>clock_timestamp() AND p.storage_key=NEW.storage_key AND p.storage_backend=NEW.storage_backend
   AND p.checksum=NEW.checksum AND p.size_bytes=NEW.size_bytes AND p.width_px=NEW.width_px AND p.height_px=NEW.height_px) THEN
  RAISE EXCEPTION 'AI素材必须来自未过期的真实候选' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $fn$;
CREATE TRIGGER enhanced_asset_guard BEFORE INSERT ON assets FOR EACH ROW EXECUTE FUNCTION guard_enhanced_asset();
REVOKE ALL ON FUNCTION guard_enhanced_asset() FROM PUBLIC;

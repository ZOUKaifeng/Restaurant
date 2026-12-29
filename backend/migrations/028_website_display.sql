-- Keep strict asset equality, including illustration provenance. Old photos have no origin key.
ALTER TABLE website_version_sources DROP CONSTRAINT website_version_sources_renderer_version_check;
ALTER TABLE website_version_sources ADD CONSTRAINT website_version_sources_renderer_version_check
  CHECK (renderer_version IN ('website-v1','website-v2'));
ALTER TABLE website_version_sources ALTER COLUMN renderer_version SET DEFAULT 'website-v2';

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
          saved=(jsonb_build_object('id',a.id,'kind',a.kind,'mime_type',a.mime_type,'checksum',a.checksum,
            'width_px',a.width_px,'height_px',a.height_px) ||
            CASE WHEN a.origin='ai_illustration' THEN jsonb_build_object('origin',a.origin) ELSE '{}'::jsonb END))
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

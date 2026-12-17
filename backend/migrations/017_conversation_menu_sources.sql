-- 经典请求保留原三个字段；对话请求只能额外携带服务端记录的 turn/action 标识。
-- expected_revision 与独立列相等的原有 CHECK 保留，不回写任何历史任务。
ALTER TABLE public.menu_jobs DROP CONSTRAINT menu_jobs_input_check;
ALTER TABLE public.menu_jobs ADD CONSTRAINT menu_jobs_input_check CHECK ((
  CASE WHEN jsonb_typeof(input)='object' THEN
    input ?& ARRAY['asset_ids','consent_to_ai_processing','expected_revision'] AND
    input->'consent_to_ai_processing'='true'::jsonb AND jsonb_typeof(input->'asset_ids')='array' AND (
      input-ARRAY['asset_ids','consent_to_ai_processing','expected_revision']='{}'::jsonb OR (
        input ? 'conversation_source' AND
        input-ARRAY['asset_ids','consent_to_ai_processing','expected_revision','conversation_source']='{}'::jsonb AND
        CASE WHEN jsonb_typeof(input->'conversation_source')='object' THEN
          (input->'conversation_source') ?& ARRAY['turn_id','action_id'] AND
          (input->'conversation_source')-ARRAY['turn_id','action_id']='{}'::jsonb AND
          jsonb_typeof(input->'conversation_source'->'turn_id')='string' AND
          jsonb_typeof(input->'conversation_source'->'action_id')='string' AND
          input->'conversation_source'->>'turn_id' ~ '^ctn_[A-Za-z0-9_-]{24}$' AND
          input->'conversation_source'->>'action_id' ~ '^cac_[A-Za-z0-9_-]{24}$'
        ELSE false END
      )
    )
  ELSE false END
) IS TRUE);

CREATE OR REPLACE FUNCTION public.guard_menu_job() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $fn$
DECLARE ids jsonb; count_sources integer; total_size bigint; conversation_source jsonb;
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION '菜单任务来历不可删除' USING ERRCODE='23514'; END IF;
  IF TG_OP='INSERT' THEN
    IF jsonb_typeof(NEW.sources) IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION '菜单任务只接受已验证菜单图片快照' USING ERRCODE='23514';
    END IF;
    IF NEW.input ? 'conversation_source' THEN
      conversation_source:=NEW.input->'conversation_source';
      IF jsonb_typeof(conversation_source) IS DISTINCT FROM 'object' THEN
        RAISE EXCEPTION '菜单任务对话来源不合法' USING ERRCODE='23514';
      END IF;
      IF NOT conversation_source ?& ARRAY['turn_id','action_id'] OR conversation_source-ARRAY['turn_id','action_id']<>'{}'::jsonb OR
        jsonb_typeof(conversation_source->'turn_id') IS DISTINCT FROM 'string' OR
        jsonb_typeof(conversation_source->'action_id') IS DISTINCT FROM 'string' OR
        (conversation_source->>'turn_id' ~ '^ctn_[A-Za-z0-9_-]{24}$') IS DISTINCT FROM true OR
        (conversation_source->>'action_id' ~ '^cac_[A-Za-z0-9_-]{24}$') IS DISTINCT FROM true THEN
        RAISE EXCEPTION '菜单任务对话来源不合法' USING ERRCODE='23514';
      END IF;
      -- 只认真实数据库记录，锁定本轮授权和 pending action，不信任输入中的授权布尔值。
      PERFORM t.id FROM public.conversation_turns t
        JOIN public.conversation_actions ca ON ca.id=conversation_source->>'action_id' AND ca.turn_id=t.id AND ca.restaurant_id=t.restaurant_id
        WHERE t.id=conversation_source->>'turn_id' AND t.restaurant_id=NEW.restaurant_id AND t.requesting_user_id=NEW.requesting_user_id
        AND t.image_consent=true AND t.status='running' AND t.lease_token IS NOT NULL AND t.lease_expires_at>clock_timestamp()
        AND ca.tool_name='recognize_menu' AND ca.status='pending' AND ca.result IS NULL
        AND ca.arguments=jsonb_build_object('asset_ids',NEW.input->'asset_ids')
        AND ca.arguments->'asset_ids'=NEW.input->'asset_ids' AND to_jsonb(t.asset_ids) @> NEW.input->'asset_ids'
        FOR SHARE OF t,ca;
      IF NOT FOUND THEN
        RAISE EXCEPTION '菜单任务对话来源未经本轮授权' USING ERRCODE='23514';
      END IF;
      SELECT jsonb_agg(source->'id' ORDER BY ordinal),count(*),sum(a.size_bytes) INTO ids,count_sources,total_size
        FROM jsonb_array_elements(NEW.sources) WITH ORDINALITY entry(source,ordinal)
        JOIN public.assets a ON a.id=source->>'id' AND a.restaurant_id=NEW.restaurant_id
        AND a.kind IN ('menu_source','restaurant_photo','dish_photo','logo') AND a.status='ready'
        AND a.safety_status='approved' AND a.rights_confirmed_at IS NOT NULL AND a.origin='upload'
        AND a.mime_type IN ('image/jpeg','image/png') AND a.size_bytes<=10485760
        AND source=jsonb_build_object('id',a.id,'mime_type',a.mime_type,'checksum',a.checksum,'size_bytes',a.size_bytes,
          'storage_key',a.storage_key,'storage_backend',a.storage_backend,'source_kind',a.kind);
    ELSE
      SELECT jsonb_agg(source->'id' ORDER BY ordinal),count(*),sum(a.size_bytes) INTO ids,count_sources,total_size
        FROM jsonb_array_elements(NEW.sources) WITH ORDINALITY entry(source,ordinal)
        JOIN public.assets a ON a.id=source->>'id' AND a.restaurant_id=NEW.restaurant_id AND a.kind='menu_source' AND a.status='ready'
        AND a.mime_type IN ('image/jpeg','image/png') AND a.size_bytes<=10485760
        AND source=jsonb_build_object('id',a.id,'mime_type',a.mime_type,'checksum',a.checksum,'size_bytes',a.size_bytes,
          'storage_key',a.storage_key,'storage_backend',a.storage_backend);
    END IF;
    IF count_sources<>jsonb_array_length(NEW.sources) OR ids IS DISTINCT FROM NEW.input->'asset_ids' OR total_size>20971520 OR
      (SELECT count(DISTINCT source->>'id') FROM jsonb_array_elements(NEW.sources) source)<>count_sources THEN
      RAISE EXCEPTION '菜单任务只接受已验证菜单图片快照' USING ERRCODE='23514';
    END IF;
    IF current_user IN ('restaurant_app','restaurant_test_app') AND NEW.status<>'queued' THEN
      RAISE EXCEPTION '菜单任务必须先入队' USING ERRCODE='42501';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.id,NEW.restaurant_id,NEW.requesting_user_id,NEW.idempotency_key,NEW.request_fingerprint,NEW.input,NEW.sources,NEW.expected_revision,NEW.created_at)
    IS DISTINCT FROM (OLD.id,OLD.restaurant_id,OLD.requesting_user_id,OLD.idempotency_key,OLD.request_fingerprint,OLD.input,OLD.sources,OLD.expected_revision,OLD.created_at) THEN
    RAISE EXCEPTION '菜单任务原始输入不可变更' USING ERRCODE='23514';
  END IF;
  IF OLD.status IN ('succeeded','failed') OR NEW.status='queued' OR
    (OLD.status='queued' AND NEW.status NOT IN ('running','failed')) OR
    (OLD.status='running' AND NEW.status NOT IN ('succeeded','failed')) THEN
    RAISE EXCEPTION '菜单任务不可重新计费或撤回终态' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $fn$;
REVOKE ALL ON FUNCTION public.guard_menu_job() FROM PUBLIC;

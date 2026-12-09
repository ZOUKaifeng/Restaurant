-- 对话调用独立记录真实交换及用量；观察模式不授予、预留或消费额度。
-- 允许新的 AI 衍生候选保留基版来源，旧 generation 和 content_refresh 行均保持有效。
DO $source$
DECLARE constraint_name text; matches integer;
BEGIN
  SELECT count(*),min(conname) INTO matches,constraint_name FROM pg_constraint
    WHERE conrelid='public.website_version_sources'::regclass AND contype='c'
      AND pg_get_constraintdef(oid) LIKE '%origin%generation%base_version_id IS NULL%source_job_id IS NOT NULL%content_refresh%';
  IF matches<>1 THEN RAISE EXCEPTION 'Website source origin constraint mismatch'; END IF;
  EXECUTE format('ALTER TABLE public.website_version_sources DROP CONSTRAINT %I',constraint_name);
END $source$;
ALTER TABLE website_version_sources ADD CONSTRAINT website_version_sources_generation_base_check
  CHECK ((origin='generation' AND source_job_id IS NOT NULL) OR
    (origin='content_refresh' AND base_version_id IS NOT NULL AND source_job_id IS NULL));
CREATE TABLE conversation_turns (
  id text PRIMARY KEY CHECK (id ~ '^ctn_[A-Za-z0-9_-]{24}$'),
  restaurant_id text NOT NULL REFERENCES restaurants(id),
  requesting_user_id text NOT NULL REFERENCES users(id),
  session_id text NOT NULL REFERENCES auth_sessions(id),
  idempotency_key varchar(128) NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9_.:-]{16,128}$'),
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  message text NOT NULL CHECK (length(message) BETWEEN 1 AND 8000 AND length(btrim(message))>0),
  asset_ids text[] NOT NULL DEFAULT '{}' CHECK (cardinality(asset_ids)<=8),
  image_consent boolean NOT NULL DEFAULT false,
  public_assets_confirmed boolean NOT NULL DEFAULT false,
  input_snapshot jsonb NOT NULL CHECK (jsonb_typeof(input_snapshot)='object'),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','waiting_confirmation','succeeded','failed','cancelled')),
  lease_token uuid,
  lease_expires_at timestamptz,
  error_code text,
  reply text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (id,restaurant_id),
  UNIQUE (restaurant_id,requesting_user_id,idempotency_key)
);
COMMENT ON COLUMN conversation_turns.input_snapshot IS
  '服务端在 INSERT 时保存初始餐厅 revision、菜单 revision 和版本上下文；客户端不得提供快照，运行时不可更新。';
CREATE UNIQUE INDEX conversation_turns_one_active ON conversation_turns(restaurant_id)
  WHERE status IN ('queued','running','waiting_confirmation');
CREATE INDEX conversation_turns_restaurant_time ON conversation_turns(restaurant_id,created_at DESC,id DESC);
CREATE INDEX conversation_turns_session ON conversation_turns(session_id);
CREATE INDEX conversation_turns_requesting_user ON conversation_turns(requesting_user_id);

CREATE TABLE conversation_actions (
  id text PRIMARY KEY CHECK (id ~ '^cac_[A-Za-z0-9_-]{24}$'),
  turn_id text NOT NULL,
  restaurant_id text NOT NULL,
  action_index integer NOT NULL CHECK (action_index>=1),
  tool_name text NOT NULL,
  arguments jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','succeeded','failed')),
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (turn_id,action_index),
  FOREIGN KEY (turn_id,restaurant_id) REFERENCES conversation_turns(id,restaurant_id)
);

CREATE TABLE conversation_events (
  id text PRIMARY KEY CHECK (id ~ '^cev_[A-Za-z0-9_-]{24}$'),
  turn_id text NOT NULL,
  restaurant_id text NOT NULL,
  sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  event_type text NOT NULL CHECK (event_type IN ('turn_started','tool_started','tool_succeeded','confirmation_required','turn_succeeded','turn_failed','turn_cancelled')),
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (turn_id,restaurant_id) REFERENCES conversation_turns(id,restaurant_id)
);
COMMENT ON COLUMN conversation_events.sequence IS
  '数据库全局生成的事件序号；GET 按餐厅过滤并使用 sequence::text 返回游标，不转为 JavaScript number，不由模型生成。';
CREATE INDEX conversation_events_restaurant_sequence ON conversation_events(restaurant_id,sequence);
CREATE INDEX conversation_events_turn ON conversation_events(turn_id,restaurant_id);

CREATE TABLE conversation_calls (
  id text PRIMARY KEY CHECK (id ~ '^ccl_[A-Za-z0-9_-]{24}$'),
  turn_id text NOT NULL,
  restaurant_id text NOT NULL,
  call_index integer NOT NULL CHECK (call_index>0),
  runner_token uuid NOT NULL,
  status text NOT NULL DEFAULT 'started' CHECK (status IN ('started','completed','failed')),
  usage_status text NOT NULL DEFAULT 'pending' CHECK (usage_status IN ('pending','known','unknown')),
  prompt_tokens bigint CHECK (prompt_tokens BETWEEN 0 AND 9007199254740991),
  completion_tokens bigint CHECK (completion_tokens BETWEEN 0 AND 9007199254740991),
  total_tokens bigint CHECK (total_tokens BETWEEN 0 AND 9007199254740991),
  elapsed_ms bigint CHECK (elapsed_ms BETWEEN 0 AND 9007199254740991),
  error_code text,
  response jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  UNIQUE (turn_id,call_index),
  FOREIGN KEY (turn_id,restaurant_id) REFERENCES conversation_turns(id,restaurant_id),
  CHECK ((usage_status='known' AND prompt_tokens IS NOT NULL AND completion_tokens IS NOT NULL AND total_tokens IS NOT NULL
      AND prompt_tokens::numeric+completion_tokens::numeric=total_tokens::numeric) OR
    (usage_status IN ('pending','unknown') AND prompt_tokens IS NULL AND completion_tokens IS NULL AND total_tokens IS NULL)),
  CHECK ((status='started' AND usage_status='pending' AND finished_at IS NULL AND elapsed_ms IS NULL AND error_code IS NULL AND response IS NULL) OR
    (status IN ('completed','failed') AND usage_status IN ('known','unknown') AND finished_at IS NOT NULL)),
  CHECK (status='failed' OR error_code IS NULL),
  CHECK (finished_at IS NULL OR finished_at>=created_at)
);
COMMENT ON COLUMN conversation_calls.response IS
  '保存实际模型交换供恢复，不存凭据；没有逐调用事实时不得虚构调用或用量，不复用具有 website/menu 外键的 ai_model_calls。';

ALTER TABLE conversation_turns ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversation_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversation_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversation_calls ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON conversation_turns,conversation_actions,conversation_events,conversation_calls FROM PUBLIC;
REVOKE ALL ON SEQUENCE conversation_events_sequence_seq FROM PUBLIC;

-- 固定后端角色由应用层校验已验证店主及有效会话；列权限锁定身份与输入，取消更新状态而不删除历史。
DO $grant$
DECLARE role_name text; table_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['restaurant_app','restaurant_test_app'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname=role_name) THEN
      EXECUTE format('REVOKE ALL ON conversation_turns,conversation_actions,conversation_events,conversation_calls FROM %I',role_name);
      EXECUTE format('REVOKE ALL ON SEQUENCE conversation_events_sequence_seq FROM %I',role_name);
      EXECUTE format('GRANT SELECT ON conversation_turns,conversation_actions,conversation_events,conversation_calls TO %I',role_name);
      EXECUTE format('GRANT INSERT(id,restaurant_id,requesting_user_id,session_id,idempotency_key,request_fingerprint,message,asset_ids,image_consent,public_assets_confirmed,input_snapshot) ON conversation_turns TO %I',role_name);
      EXECUTE format('GRANT UPDATE(status,lease_token,lease_expires_at,error_code,reply,updated_at) ON conversation_turns TO %I',role_name);
      EXECUTE format('GRANT INSERT(id,turn_id,restaurant_id,action_index,tool_name,arguments) ON conversation_actions TO %I',role_name);
      EXECUTE format('GRANT UPDATE(status,result,updated_at) ON conversation_actions TO %I',role_name);
      EXECUTE format('GRANT INSERT(id,turn_id,restaurant_id,event_type,payload) ON conversation_events TO %I',role_name);
      EXECUTE format('GRANT INSERT(id,turn_id,restaurant_id,call_index,runner_token) ON conversation_calls TO %I',role_name);
      EXECUTE format('GRANT UPDATE(status,usage_status,prompt_tokens,completion_tokens,total_tokens,elapsed_ms,error_code,response,finished_at) ON conversation_calls TO %I',role_name);
      FOREACH table_name IN ARRAY ARRAY['conversation_turns','conversation_actions','conversation_events','conversation_calls'] LOOP
        EXECUTE format('CREATE POLICY %I ON %I FOR SELECT TO %I USING (true)',table_name||'_'||role_name||'_select',table_name,role_name);
        EXECUTE format('CREATE POLICY %I ON %I FOR INSERT TO %I WITH CHECK (true)',table_name||'_'||role_name||'_insert',table_name,role_name);
        IF table_name<>'conversation_events' THEN
          EXECUTE format('CREATE POLICY %I ON %I FOR UPDATE TO %I USING (true) WITH CHECK (true)',table_name||'_'||role_name||'_update',table_name,role_name);
        END IF;
      END LOOP;
    END IF;
  END LOOP;
END $grant$;

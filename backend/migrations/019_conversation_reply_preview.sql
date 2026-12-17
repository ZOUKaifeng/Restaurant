-- Add live user-facing reply previews, not model reasoning or raw tool arguments.
-- Final reply/history and all existing actions remain authoritative and immutable by this migration.
ALTER TABLE conversation_turns ADD COLUMN reply_preview text;
ALTER TABLE conversation_turns ADD CONSTRAINT conversation_reply_preview_valid CHECK (
  reply_preview IS NULL OR (status='running' AND char_length(reply_preview)<=8000)
);
COMMENT ON COLUMN conversation_turns.reply_preview IS
  '暂存模型原生流中的用户回复前缀；不是已完成回执，终态/待审/取消清空，不存思维链或其他工具参数。';
DO $grant$
DECLARE role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['restaurant_app','restaurant_test_app'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname=role_name) THEN
      EXECUTE format('GRANT UPDATE(reply_preview) ON conversation_turns TO %I',role_name);
    END IF;
  END LOOP;
END $grant$;

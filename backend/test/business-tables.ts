// Disposable test databases only. Preserve immutable catalog seeds and migration history.
export const businessTables = [
  'paypal_events','paypal_receipts','paypal_checkouts','paypal_plans','platform_traffic',
  'website_domains','photo_candidates','conversation_events','conversation_calls','conversation_actions',
  'conversation_turns','ai_calendar_credit_grants','website_content_actions','website_version_sources','billing_subscriptions',
  'billing_offer_grants','ai_quota_ledger','ai_quota_periods','ai_model_calls','billing_accounts',
  'analytics_events','analytics_daily','website_model_calls','menu_jobs','menu_drafts',
  'website_publish_actions','website_publications','website_jobs','website_versions','website_agents',
  'asset_references','asset_upload_intents','assets','reservations','reservation_events',
  'reservation_access_tokens','audit_logs','email_outbox','opening_hours','restaurant_members',
  'auth_tokens','auth_sessions','auth_identities','restaurants','users',
].join(',');

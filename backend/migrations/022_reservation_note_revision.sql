-- Keep original facts and status transitions protected while versioning internal notes.
CREATE OR REPLACE FUNCTION guard_reservation() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $fn$
BEGIN
  IF TG_OP='DELETE' THEN
    RAISE EXCEPTION '订位记录不可删除' USING ERRCODE='23514';
  END IF;
  IF (NEW.id,NEW.restaurant_id,NEW.public_reference,NEW.customer_user_id,NEW.source,NEW.website_version_id,
      NEW.guest_name,NEW.guest_email,NEW.guest_email_normalized,NEW.guest_phone,NEW.guest_email_verified_at,
      NEW.party_size,NEW.requested_local_date,NEW.requested_local_time,NEW.timezone_snapshot,NEW.requested_start_at,
      NEW.guest_note,NEW.privacy_notice_version,NEW.privacy_notice_shown_at,NEW.idempotency_key,
      NEW.initial_request_fingerprint,NEW.created_at)
    IS DISTINCT FROM
      (OLD.id,OLD.restaurant_id,OLD.public_reference,OLD.customer_user_id,OLD.source,OLD.website_version_id,
      OLD.guest_name,OLD.guest_email,OLD.guest_email_normalized,OLD.guest_phone,OLD.guest_email_verified_at,
      OLD.party_size,OLD.requested_local_date,OLD.requested_local_time,OLD.timezone_snapshot,OLD.requested_start_at,
      OLD.guest_note,OLD.privacy_notice_version,OLD.privacy_notice_shown_at,OLD.idempotency_key,
      OLD.initial_request_fingerprint,OLD.created_at) THEN
    RAISE EXCEPTION '订位原始申请不可修改' USING ERRCODE='23514';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF OLD.status IN ('declined','cancelled') OR
      (OLD.status='pending' AND NEW.status NOT IN ('confirmed','declined','cancelled')) OR
      (OLD.status='confirmed' AND NEW.status<>'cancelled') THEN
      RAISE EXCEPTION '不允许的订位状态迁移' USING ERRCODE='23514';
    END IF;
    IF NEW.revision<>OLD.revision+1 THEN
      RAISE EXCEPTION '订位状态变更必须递增revision' USING ERRCODE='23514';
    END IF;
  ELSIF NEW.internal_note IS DISTINCT FROM OLD.internal_note THEN
    IF NEW.revision<>OLD.revision+1 THEN
      RAISE EXCEPTION '订位备注变更必须递增revision' USING ERRCODE='23514';
    END IF;
  ELSIF NEW.revision<>OLD.revision THEN
    RAISE EXCEPTION '未变更状态不能修改revision' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $fn$;

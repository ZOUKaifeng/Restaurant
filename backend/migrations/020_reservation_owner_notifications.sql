-- Add an owner notification using the existing transactional outbox and scope.
ALTER TABLE email_outbox DROP CONSTRAINT email_outbox_template_key_check;
ALTER TABLE email_outbox ADD CONSTRAINT email_outbox_template_key_check CHECK (template_key IN
  ('verify_email','reset_password','reservation_received','reservation_confirmed',
   'reservation_declined','reservation_cancelled','reservation_owner_received'));

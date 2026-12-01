ALTER TABLE website_publications
  DROP CONSTRAINT website_publications_deployment_mode_check;
ALTER TABLE website_publications
  ADD CONSTRAINT website_publications_deployment_mode_check
  CHECK (deployment_mode IN ('local','hosted','unconfigured'));

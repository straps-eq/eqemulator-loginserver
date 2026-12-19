-- What each node last reported about the game logins it holds. The master
-- shows a standby that holds newer passwords than it does (what the master
-- looks like after its database was restored from a backup), and uses the
-- numbers when an admin presses "This node was restored from a backup".
--
-- Additions only: three nullable columns, NULL until a node reports. No
-- existing value is changed and nothing is deleted. Safe to run twice.
-- verify: SELECT COUNT(*)=3 FROM information_schema.COLUMNS WHERE table_schema=DATABASE() AND table_name='federation_nodes' AND column_name IN ('credential_max_rev','credentials_held_back','own_login_id_max')
--
--   federation_nodes.credential_max_rev  the highest credential_rev the node
--     holds.
--   federation_nodes.credentials_held_back  how many of the master's logins
--     it kept at its last sync because it holds a newer password.
--   federation_nodes.own_login_id_max  the highest id it holds of a game
--     login made on the website.

ALTER TABLE `federation_nodes`
  ADD COLUMN IF NOT EXISTS `credential_max_rev` INT UNSIGNED NULL DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS `credentials_held_back` INT UNSIGNED NULL DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS `own_login_id_max` INT UNSIGNED NULL DEFAULT NULL;

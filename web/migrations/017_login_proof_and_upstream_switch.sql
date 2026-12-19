-- Additions on top of 016: six nullable or defaulted columns, one new
-- table, two grants, and one column that may now be empty. No value in any
-- existing row is changed and nothing is deleted.
-- verify: SELECT COUNT(*)=1 FROM information_schema.COLUMNS WHERE table_schema=DATABASE() AND table_name='account_login_links' AND column_name='proven_at'
-- verify: SELECT COUNT(*)>0 FROM information_schema.TABLE_PRIVILEGES WHERE table_schema=DATABASE() AND table_name='platform_config' AND grantee LIKE '%eqemu_ls%' AND privilege_type='SELECT'
-- verify: SELECT COUNT(*)=1 FROM information_schema.COLUMNS WHERE table_schema=DATABASE() AND table_name='server_profiles' AND column_name='world_server_id' AND is_nullable='YES'
-- verify: SELECT COUNT(*)=1 FROM information_schema.COLUMNS WHERE table_schema=DATABASE() AND table_name='login_accounts' AND column_name='credential_rev'
-- verify: SELECT COUNT(*)=1 FROM information_schema.COLUMNS WHERE table_schema=DATABASE() AND table_name='account_login_links' AND column_name='received_from_node_id'
-- verify: SELECT COUNT(*)=1 FROM information_schema.TABLES WHERE table_schema=DATABASE() AND table_name='world_server_origins'
-- verify: SELECT COUNT(*)>0 FROM information_schema.TABLE_PRIVILEGES WHERE table_schema=DATABASE() AND table_name='world_server_origins' AND grantee LIKE '%eqemu_web%' AND privilege_type='INSERT'
-- verify: SELECT COUNT(*)=3 FROM information_schema.COLUMNS WHERE table_schema=DATABASE() AND table_name='federation_nodes' AND column_name IN ('credential_max_rev','credentials_held_back','own_login_id_max')
--   account_login_links.proven_at  when the owner of the website account last
--     proved the game login's password on this site, or made the login here.
--     NULL for every link made before this column existed: those were made
--     under looser rules, so the site asks for the login's current password
--     once before it lets the link set a new one.
--   account_login_links.received_from_node_id  the node this link was taken
--     from by the sync (the master, on a standby). NULL for a link made on
--     this node and for every link from before this column. A standby removes
--     a link only when it carries the master's id here and the master's
--     complete list no longer has it.
--   login_accounts.credential_rev  goes up by one each time the site sets
--     or switches off this login's password. It travels with the password,
--     so a node can tell an older password from a newer one however they
--     arrive. 0 for every login until then.
--   federation_nodes.credential_max_rev, credentials_held_back,
--     own_login_id_max  what a node last reported about the game logins it
--     holds: its highest credential_rev, how many of the master's logins it
--     kept back at its last sync because it holds a newer password, and the
--     highest id it holds of a login made on the website. The master shows
--     a standby that is ahead of it (the master's database restored from a
--     backup) and uses the numbers when an admin puts that right.
--   platform_config  the loginserver reads upstream_login from it (on | off:
--     may it ask login.eqemulator.net). It never writes there.
--   server_profiles.world_server_id  may be NULL. An operator can write their
--     server's profile before the world has connected for the first time,
--     when it has no world server row to belong to yet. Such a profile used
--     to be stored with world 0, of which the unique key allows one, and the
--     sync's housekeeping deleted it within a minute. It now waits with NULL
--     under the operator's world server account (login_server_admin_id) and
--     is attached when the world appears. Rows that hold 0 today are left as
--     they are and treated the same way.
--   world_server_origins  where a world server row was registered: 0 for this
--     node, otherwise the node its copy first came from. Written once per
--     world and never changed. login_world_servers.federation_source_node_id
--     only says which node a world is connected through right now; it used
--     to stand for both, so a world that moved to another node for a while
--     looked like that node's world and could be changed or removed on its
--     word. Filled here for the rows that are certain: every world that is
--     local now, and every world that has connected to this node's own
--     loginserver at some time (only that writes last_ip_address). A row
--     that is routed through another node and has never connected here is
--     left without an origin. Nothing says whose it was, so nothing is
--     assumed: it is protected like a world registered here until an admin
--     says where it came from (docs/game-logins.md). A copy the sync inserts
--     from now on gets its origin in the same statement.
ALTER TABLE `account_login_links`
  ADD COLUMN IF NOT EXISTS `proven_at` DATETIME NULL DEFAULT NULL;

GRANT SELECT ON `eqemu_login`.`platform_config` TO 'eqemu_ls'@'%';
FLUSH PRIVILEGES;

ALTER TABLE `server_profiles`
  MODIFY COLUMN `world_server_id` INT UNSIGNED NULL DEFAULT NULL;

ALTER TABLE `account_login_links`
  ADD COLUMN IF NOT EXISTS `received_from_node_id` INT UNSIGNED NULL DEFAULT NULL;

ALTER TABLE `login_accounts`
  ADD COLUMN IF NOT EXISTS `credential_rev` INT UNSIGNED NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS `world_server_origins` (
  `world_server_id` INT UNSIGNED NOT NULL,
  `origin_node_id` INT UNSIGNED NOT NULL DEFAULT 0,
  `recorded_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`world_server_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT IGNORE INTO `world_server_origins` (`world_server_id`, `origin_node_id`)
  SELECT `id`, 0 FROM `login_world_servers`
   WHERE `federation_source_node_id` IS NULL OR `federation_source_node_id` = 0
      OR COALESCE(`last_ip_address`, '') <> '';

GRANT SELECT, INSERT ON `eqemu_login`.`world_server_origins` TO 'eqemu_web'@'%';
FLUSH PRIVILEGES;

ALTER TABLE `federation_nodes`
  ADD COLUMN IF NOT EXISTS `credential_max_rev` INT UNSIGNED NULL DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS `credentials_held_back` INT UNSIGNED NULL DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS `own_login_id_max` INT UNSIGNED NULL DEFAULT NULL;

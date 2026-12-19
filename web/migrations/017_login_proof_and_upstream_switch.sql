-- Small additions on top of 016: one nullable column, one grant, and one
-- column that may now be empty. No existing row is changed.
-- verify: SELECT COUNT(*)=1 FROM information_schema.COLUMNS WHERE table_schema=DATABASE() AND table_name='account_login_links' AND column_name='proven_at'
-- verify: SELECT COUNT(*)>0 FROM information_schema.TABLE_PRIVILEGES WHERE table_schema=DATABASE() AND table_name='platform_config' AND grantee LIKE '%eqemu_ls%' AND privilege_type='SELECT'
-- verify: SELECT COUNT(*)=1 FROM information_schema.COLUMNS WHERE table_schema=DATABASE() AND table_name='server_profiles' AND column_name='world_server_id' AND is_nullable='YES'
--   account_login_links.proven_at  when the owner of the website account last
--     proved the game login's password on this site, or made the login here.
--     NULL for every link made before this column existed: those were made
--     under looser rules, so the site asks for the login's current password
--     once before it lets the link set a new one.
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
ALTER TABLE `account_login_links`
  ADD COLUMN IF NOT EXISTS `proven_at` DATETIME NULL DEFAULT NULL;

GRANT SELECT ON `eqemu_login`.`platform_config` TO 'eqemu_ls'@'%';
FLUSH PRIVILEGES;

ALTER TABLE `server_profiles`
  MODIFY COLUMN `world_server_id` INT UNSIGNED NULL DEFAULT NULL;

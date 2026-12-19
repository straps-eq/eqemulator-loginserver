-- Two small additions on top of 016. Additive: one nullable column, one grant.
-- No existing row is changed.
-- verify: SELECT COUNT(*)=1 FROM information_schema.COLUMNS WHERE table_schema=DATABASE() AND table_name='account_login_links' AND column_name='proven_at'
-- verify: SELECT COUNT(*)>0 FROM information_schema.TABLE_PRIVILEGES WHERE table_schema=DATABASE() AND table_name='platform_config' AND grantee LIKE '%eqemu_ls%' AND privilege_type='SELECT'
--   account_login_links.proven_at  when the owner of the website account last
--     proved the game login's password on this site, or made the login here.
--     NULL for every link made before this column existed: those were made
--     under looser rules, so the site asks for the login's current password
--     once before it lets the link set a new one.
--   platform_config  the loginserver reads upstream_login from it (on | off:
--     may it ask login.eqemulator.net). It never writes there.
ALTER TABLE `account_login_links`
  ADD COLUMN IF NOT EXISTS `proven_at` DATETIME NULL DEFAULT NULL;

GRANT SELECT ON `eqemu_login`.`platform_config` TO 'eqemu_ls'@'%';
FLUSH PRIVILEGES;

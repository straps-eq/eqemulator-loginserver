-- Game logins created on this site (source name "eqdev"), sign-in with
-- Microsoft and Yahoo, and invite codes for creating a game login.
-- Additive and idempotent: one new column with a default, two more values at
-- the end of an enum, and two new tables. No existing row is changed.
-- verify: SELECT COUNT(*)=1 FROM information_schema.COLUMNS WHERE table_schema=DATABASE() AND table_name='login_accounts' AND column_name='password_managed'
-- verify: SELECT COUNT(*)=1 FROM information_schema.COLUMNS WHERE table_schema=DATABASE() AND table_name='platform_oauth_links' AND column_name='provider' AND column_type LIKE '%microsoft%' AND column_type LIKE '%yahoo%'
-- verify: SELECT COUNT(*)=2 FROM information_schema.TABLES WHERE table_schema=DATABASE() AND table_name IN ('game_login_invites','game_login_access')
-- verify: SELECT COUNT(DISTINCT table_name)=2 FROM information_schema.TABLE_PRIVILEGES WHERE table_schema=DATABASE() AND table_name IN ('game_login_invites','game_login_access') AND grantee LIKE '%eqemu_web%' AND privilege_type='INSERT'
--   login_accounts.password_managed  1 once the password was set on this site.
--     The loginserver then stops asking the upstream loginserver about it.
--   game_login_invites   codes an admin hands out
--   game_login_access    website accounts allowed to create game logins while
--                        sign-up is invite only (platform_config game_login_signup)
ALTER TABLE `login_accounts`
  ADD COLUMN IF NOT EXISTS `password_managed` TINYINT(1) NOT NULL DEFAULT 0;

ALTER TABLE `platform_oauth_links`
  MODIFY COLUMN `provider` ENUM('google', 'discord', 'microsoft', 'yahoo') NOT NULL;

CREATE TABLE IF NOT EXISTS `game_login_invites` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  `code` VARCHAR(32) NOT NULL,
  `note` VARCHAR(255) NOT NULL DEFAULT '',
  `max_uses` INT UNSIGNED NOT NULL DEFAULT 1,
  `used_count` INT UNSIGNED NOT NULL DEFAULT 0,
  `expires_at` DATETIME DEFAULT NULL,
  `revoked_at` DATETIME DEFAULT NULL,
  `created_by` INT UNSIGNED NOT NULL COMMENT 'platform_accounts.id',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_invite_code` (`code`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `game_login_access` (
  `platform_account_id` INT UNSIGNED NOT NULL PRIMARY KEY COMMENT 'platform_accounts.id',
  `invite_id` INT UNSIGNED DEFAULT NULL COMMENT 'game_login_invites.id, NULL when an admin granted it',
  `granted_by` INT UNSIGNED DEFAULT NULL COMMENT 'platform_accounts.id of the admin, NULL for an invite code',
  `granted_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY `idx_access_invite` (`invite_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

GRANT SELECT, INSERT, UPDATE, DELETE ON `eqemu_login`.`game_login_invites` TO 'eqemu_web'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE ON `eqemu_login`.`game_login_access` TO 'eqemu_web'@'%';
FLUSH PRIVILEGES;

-- A profile whose world_server_id names no world row is parked: the number
-- moves to orphaned_world_server_id and world_server_id becomes NULL, which
-- is how a profile waiting for its world is stored since migration 017.
--
-- Why: older versions could leave such a number behind. The banner upload of
-- 1.7.19 and earlier stored the world server account's id as the world when
-- the world had not connected yet, and a world removed by hand leaves its
-- profile's number pointing at nothing. The next world row that gets that
-- number (a world registering, or a copy arriving from another node) would
-- then show that operator's profile as its own, and a sync could write over
-- it. Parked, the profile is kept with all its text, its banner and its
-- operator, and waits for its world like any other (server-profile-store.ts
-- attaches it only when that is certain).
--
-- No row is deleted and no profile text changes. The old number stays in
-- orphaned_world_server_id. Safe to run twice: a parked row has no number
-- left to move. The website parks any new such row the same way (sync
-- housekeeping).
-- verify: SELECT COUNT(*)=1 FROM information_schema.COLUMNS WHERE table_schema=DATABASE() AND table_name='server_profiles' AND column_name='orphaned_world_server_id'

ALTER TABLE `server_profiles`
  ADD COLUMN IF NOT EXISTS `orphaned_world_server_id` INT UNSIGNED NULL DEFAULT NULL;

UPDATE `server_profiles` sp
  LEFT JOIN `login_world_servers` w ON w.id = sp.world_server_id
   SET sp.orphaned_world_server_id = sp.world_server_id,
       sp.world_server_id = NULL
 WHERE sp.world_server_id > 0 AND w.id IS NULL;

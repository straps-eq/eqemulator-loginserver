# Game logins and sign-in

Two different things are called an account here, and the site keeps the names
apart:

- An **EQEmulator.dev account** is how a person signs in to the website. It
  has no password of its own: sign-in goes through Google, Discord, Microsoft
  or Yahoo.
- A **game login** is the account name and password typed into the EQ client.
  It is a row in `login_accounts`. One EQEmulator.dev account can hold several.

The website account is what proves who owns a game login. A forgotten game
password is recovered by signing in and setting a new one, so there is no
email reset flow and no email sign-up.

## Game logins made on this site

A world identifies a player by the pair (loginserver name, account id), so a
game login made here needs a name and an id that nothing else uses:

| | |
|---|---|
| Loginserver name (`source_loginserver`) | `eqdev`. Worlds store it with the player's characters, so it never changes. |
| Account id | From 100,000,000 up, far above any id the upstream loginserver has handed out. |
| Account name | 4 to 15 letters and digits, starting with a letter. Refused if any game login on this server already uses it, whatever its source. |
| Password | 8 to 15 printable characters without spaces, which every supported client can type. The site can make one, shown once. Stored as a `$7$` scrypt hash, the kind the loginserver verifies. |

`eqemu` rows (logins first seen through login.eqemulator.net) keep their name
and id exactly as they are. Nothing is ever converted from one source to
another: that would cut the login off from its characters.

Ids are never handed out twice. The highest id used is kept in
`platform_config` (`game_login_last_id`), and an `eqdev` login is never
deleted: an admin disables it instead. The row stays, its password stops
working and its link to the website account is removed, so the id and the
characters behind it can never pass to someone else.

### What the player types in the game

Just the name. The loginserver looks a plain name up in this order:

1. The `eqdev` login of that name. If its password matches, the player is in.
2. The saved `eqemu` login of that name, as before.
3. login.eqemulator.net, as before, while that is switched on and answering
   (see [standalone.md](standalone.md)).

`eqdev:Name` and `eqemu:Name` still work and mean that one source only.

The loginserver refuses a login rather than guess. If the database does not
answer a lookup, the name is not treated as unknown and nothing is asked of
login.eqemulator.net. And a saved `eqemu` login is only ever refreshed from
there when the account id that comes back is the one saved here; a different
id is refused (see [standalone.md](standalone.md)).

A wrong password for an `eqdev` name is never sent to login.eqemulator.net
unless this server already holds an `eqemu` login of the same name. That can
only happen when someone with an eqemulator.net account of that name logs in
here for the first time after the `eqdev` login was made; they type
`eqemu:Name` once, and from then on the plain name finds whichever login the
password fits.

The admin setting "Tell players to type eqdev:Name" is only for a loginserver
older than this website, which does not do step 1. While it is ticked the
account page tells players to type the prefix, and new names are limited to 9
characters so the prefix still fits in the client's name box.

## Who can create one

Admin panel, **Loginserver** tab, **Game login sign-up** (admin role):

- **Who can create a game login**: `Invite code only` (the default) or
  `Anyone who signs in`. Admins and moderators can always create one.
- **Game logins per account**: 20 by default. It counts every login linked to
  the account, created or linked. Linking a login a player already uses is
  never refused because of the limit.
- **Invite codes**: a code works for a set number of website accounts and can
  expire. An account that used a code keeps its access if the code is revoked.

Linking a game login someone already plays on ("Link one you already use" on
the account page) is always open. It asks for that login's current name and
password and only ties the login to the website account. A login whose
password was set on this site is linked with that password only; the old
eqemulator.net password no longer proves anything about it. A name that only
exists as an `eqdev` login is never sent to login.eqemulator.net either, and
a disabled login cannot be linked.

## Passwords

A player can set a new password, or have one made, for any game login linked
to their account: `eqdev`, `eqemu` or `local`.

Setting it marks the row `password_managed = 1`. From then on this site owns
the password: the loginserver never checks it against login.eqemulator.net and
never replaces it from there. For an `eqemu` login that means the password the
player used here before stops working as soon as they save, and changing the
password at eqemulator.net later changes nothing here.

### When every login server has to be ready first

An older loginserver knows only one password for an `eqemu` login, the one
login.eqemulator.net accepts, and puts it back over anything the site saved.
So the site sets a password on a login it did not make only when every login
server would keep it:

- this node's own loginserver is the build that keeps site passwords (the
  website asks it, `GET /v1/own_accounts`), and
- every official node says the same about itself. A node reports federation
  protocol 3 in its heartbeat once both its website and its loginserver are
  on this version. A lower number, or none, counts as not ready.
- every official node has said so within the last 3 minutes. Nodes report to
  each other once a minute. What a node reported earlier says nothing about
  the loginserver it runs now, so an official node that has gone quiet counts
  as not ready until it reports again.

The site asks all of this again as the last step before it writes the
password, so the answer is never one from an earlier request.

Until then the player is told to try again later, and the **Loginserver**
tab shows which node the site is waiting for, and whether that node needs an
update or has not reported lately. This covers the minutes of an upgrade when
the new website is already up and the new loginserver is not, a standby that
has not been upgraded yet, and a standby that is down. If an official node is
gone for good, change it to mesh or remove it under **Federation**; the site
stops waiting for it. Logins made on this site (`eqdev`) are never held back:
no loginserver, old or new, checks them with login.eqemulator.net.

### Proof on older links

A link made before this version carries no record of how it was proven. The
first time a password is set through such a link, the site asks for the
login's current password once. Links made from now on are proven when they
are made (`account_login_links.proven_at`). The proof and the change are one
step: if the login's password changes in between, nothing is written and the
site asks again.

### Admins

An admin can reset the password of any game login from the Loginserver tab.
It is written to the audit log (`game_login_password_reset_by_admin`). Admins
can also disable an `eqdev` login or delete any other one there; moderators
cannot. A disabled login stays disabled: nobody can set its password, it
cannot be linked, and it is refused in the game and by every node.

## Standby nodes

Game logins belong to one node: the federation master (or a node that is not
federated). They are created there, their passwords are changed there, and
it hands out the ids, so two nodes can never issue the same one.

Linking a login, redeeming an invite code, confirming an email address and
the settings on the Loginserver tab also happen on that node only.

- The master takes no game login and no password from any other node, not
  with the sync and not as a push. A node that was broken into, or just holds
  an older copy, cannot change who can log in.
- That rule is one decision, made before anything is written, and every
  path that touches game logins asks it: the full sync, the refresh of login
  times that runs when nothing else changed, the password push, the links
  and their removals. On the master the answer is always no.
- An official standby takes game logins from the master only: new ones,
  changed passwords and disabled ones. A password change is also pushed to
  the official nodes at once, signed, and checked against the node's pinned
  certificate where one is stored. Only the master sends that push, a standby
  accepts it from the master only, and it is never applied to a disabled
  login. A push a node did not take is noted in the
  audit log (`notApplied`); the next sync brings the master's copy anyway.
- The master gives game logins, their password hashes and their links only
  to an official node that reported federation protocol 3 within the last 3
  minutes, in the sync and in the push alike. A node on an older version, or
  one that has gone quiet, gets everything else and an empty list of game
  logins. It keeps the logins and links it has: an empty list that is held
  back is not marked complete, so no version removes anything because of
  it. (A list the master does mark complete is a different case: links the
  master no longer has are removed, as described below.) A push that was
  not sent for this reason is in the audit log
  (`notSent`). A standby gives game logins to no one. More under "While
  nodes are on different versions" below.
- The master numbers every password it sets and every login it switches off
  (`login_accounts.credential_rev`, one higher each time, counted per
  login). The number travels with the password. A standby takes a pushed
  password only when its number is higher than the one it holds, and takes
  the master's full copy unless it already holds a higher one. Two changes
  that arrive in the wrong order end on the later one.
- A password that arrives with no number comes from a master on an older
  version. A standby takes it only for a login it holds with number 0, not
  set on the website and not switched off, which is every login such a
  master knows about. It never replaces a numbered password and never
  switches a login back on. A number that is there but is not a whole number
  is refused together with its row.
- A login is matched by its source and name. If the id it arrives with is
  held by a different login on the standby, nothing is moved and nothing is
  overwritten: both rows stay as they are, the conflict is logged on every
  sync and written to the audit log (`login_id_conflict`) once an hour until
  someone looks at it. A standby's own copy of the same login under another
  id is moved to the master's id only when that id is free.
- The links between website accounts and game logins follow the master too,
  with their proof (`proven_at`). A standby takes a link only for a login it
  holds under the master's id and name; the link of a login that is in
  conflict (previous point) is left alone. Links are matched by the login
  they are for, so a login that was unlinked and linked again on the master
  ends up with the master's new link, and a link that changed owner never
  keeps the last owner's proof. Replacing a link is one step: if the new one
  cannot be written, the old one is put back, and it stays until the new one
  is stored.
- A standby remembers which links it took from the master
  (`account_login_links.received_from_node_id`). When the master says its
  list is complete and a link taken from it is no longer on that list, the
  standby removes it. A link made on the standby itself is never removed this
  way. Nothing is removed when more than 25 links would go at once and that
  is also more than a quarter of the links the standby took from the master:
  that looks like a list cut short, and it is logged instead. A master on an
  older version does not say whether its list is complete, so nothing is
  removed on its word.
- Website accounts, their sign-in methods and the admin list are taken from
  the master only.
- Which nodes are official is the master's decision. Every node follows the
  master's list on each heartbeat, so a node the master has demoted stops
  receiving accounts from every other node within a minute.
- Mesh nodes receive no account data and no password hashes.

One thing follows from the first point. A player with an eqemulator.net
account who logs in on a standby before ever logging in on the master is
saved on that standby only. The master saves the same login, with the same
id, the first time that player logs in there.

A standby must run a version with migration 016 before Microsoft or Yahoo
sign-in is switched on at the master, or it cannot store those links.

### While nodes are on different versions

Upgrade the standbys first, then the master.

- New master, older standby: the standby gets no game logins and no password
  pushes until it reports protocol 3, which it does once its website and its
  loginserver are both on this version. It goes on answering logins with
  what it has. Meanwhile the site sets no password on an `eqemu` login (see
  "When every login server has to be ready first").
- Older master, new standby: the standby takes the master's logins by the
  rules above. An older master sends no numbers, so its passwords reach only
  the logins the standby holds without one.
- A new standby gives game logins to no one, so an older master cannot take
  a login or a password from it.

Two things this does not cover. Two nodes that are both on an older version
go on exchanging logins by the old rules until one of them is upgraded. And
an older standby answers logins with the passwords it holds: a password
changed on the master while that standby is behind reaches it only after its
upgrade.

An older node also keeps its own housekeeping until it is upgraded. In
1.7.3 and 1.7.19 that removes a world row routed through another node when a
world of the same name is connected locally, or when that node stops listing
it, and removes profiles whose world row is gone. A new node that starts
syncing right after its upgrade also matches world server accounts and links
before anyone has compared the two nodes. So the release runs in a
maintenance window with the sync paused on both nodes, from just before the
final lists ("Lists to keep for a release") until both upgrades are done and
compared. Tell the world operators first that world server accounts,
profiles and banners should not be changed during the window (logins and
worlds go on as normal). Once they have been told, a node that runs
`docker-compose.release.yml` copies its banners out of the web container
once more (UPGRADING.md) right before the commands below, because they
recreate that container and a banner uploaded since the first copy would
go with it; compare `docker compose exec -T web sh -c 'cd /app/public/uploads/banners && sha256sum *'`
with the copies. On each node, in `/opt/eqemu` (add
`-f docker-compose.release.yml` to both `docker compose` commands on a node
that runs that file):

```bash
cp -p .env ~/env-before-release      # keeps .env's owner and mode
ls -l ~/env-before-release           # must show -rw------- (600)
sed -i 's/^FEDERATION_SYNC_SECRET=.*/FEDERATION_SYNC_SECRET=/' .env
docker compose up -d --no-deps web    # recreates the website only; logins go on
docker compose exec -T web sh -c 'test -z "$FEDERATION_SYNC_SECRET" && echo "sync paused" || echo "STILL SET"'
```

The last line must print `sync paused` (it shows no value either way).
Without that value 1.7.3, 1.7.19 and this version run no sync cycle (and so
no housekeeping), and a peer's "please sync" call does nothing either; the
log still says `auto-sync started`, which means nothing here. Each node's
loginserver keeps answering logins. The value stays blank through each
node's upgrade (the new website starts paused too, and its upgrade checks do
not need it). Two things still run and are left alone for the window: the
admin **Sync Now** button (do not press it on either node until the release
steps say so) and an operator deleting their own world server account on
their account page (which is why the operators are told first).

The 1.7.3 and 1.7.19 loginservers (on both nodes until each is upgraded)
also still write a world's owner when it reconnects, as they always have: a
world that reconnects without its world server account login can lose its
owner there, or get a different one. Pausing the website's sync does not
stop that. So owner corrections (the
"Who owns a world" report) are made after the master's upgrade, not before,
and the owner lists taken before the release are compared with the owners
after it on both nodes. A cleared owner or an owner changed to a different
account that nobody can explain stops the release at that point: it is
sorted out before origins are recorded or the sync is turned back on. The new standby never clears an owner because the master's row
has none.

After both upgrades, and after the lists taken then have been compared with
the ones from before, the value goes back: copy the line from
`~/env-before-release` into `.env` on the master first, then on the
standby, and recreate the website on each with `docker compose up -d
--no-deps web` (with `-f docker-compose.release.yml` where used, the same
file as when it was paused). Check that the value reached the container,
without printing it:

```bash
docker compose exec -T web sh -c 'test -n "$FEDERATION_SYNC_SECRET" && echo "sync on" || echo "STILL BLANK"'
```

It must print `sync on`. Then wait two minutes, without pressing Sync Now,
and check that **Admin**, **Federation** shows the other node's last sync
time moving: that is the scheduled sync running, which Sync Now does not
prove. The time moves after a failed pull too, so also check that those
cycles went through:

```bash
if logs="$(docker compose logs --since 3m web)"; then grep -E "sync_data failed|sync_data error|row error|auto-sync: .*\\[" <<<"$logs" || echo "no sync errors"; else echo "LOG NOT READ"; fi
```

It must print `no sync errors` (`LOG NOT READ` means the check did not run). A line it prints is looked at, and the
check repeated after the next cycle, before the next step. Do the same check again after the websites are recreated for the
sign-in keys. Then `rm -f ~/env-before-release` on both: it holds every
secret in `.env`. Take a backup of both databases before the window in any
case.

Do not roll the master's website back to 1.7.19 after this version ran
there. 1.7.19's housekeeping removes every profile without a world row, and
this version stores the profiles of operators whose world has not connected
yet exactly that way. Roll back the database from the backup too, or not at
all.

### Lists to keep for a release

Taken on both nodes, read only: once before the window as a first look, and
again inside the window with the sync paused, which are the lists
everything afterwards is compared with. The queries run on 1.7.3, 1.7.19
and this version alike. Ids differ between nodes, so compare by world name,
account name and fingerprint. A fingerprint is taken over the fields as a
JSON array, so an empty field and a missing one count as different. Hashes
are shortened to fingerprints so the lists can be put side by side without copying passwords or email addresses
around.

```sql
-- 1. Worlds, owners and profiles. On this version, after the upgrade,
--    replace "NULL AS origin_node_id" with "o.origin_node_id" and add
--    "LEFT JOIN world_server_origins o ON o.world_server_id = w.id".
SELECT w.id, w.short_name, w.long_name, w.federation_source_node_id AS routed_through, NULL AS origin_node_id,
       w.is_server_trusted AS trusted, w.login_server_list_type_id AS list_type,
       LEFT(SHA2(JSON_ARRAY(w.long_name, w.tag_description,
            w.is_server_trusted, w.note), 256), 12) AS world_fingerprint,
       w.login_server_admin_id AS owner_id, a.account_name AS owner,
       LEFT(SHA2(a.account_password, 256), 12) AS owner_fingerprint,
       p.id AS profile_id, p.login_server_admin_id AS profile_owner_id, pa.account_name AS profile_owner,
       (p.id IS NOT NULL AND COALESCE(p.login_server_admin_id, 0) <> COALESCE(w.login_server_admin_id, 0)) AS profile_owner_differs,
       IF(p.id IS NULL, NULL, LEFT(SHA2(JSON_ARRAY(p.description, p.website_url, p.discord_url,
       SUBSTRING_INDEX(p.banner_image_url, '/', -1), p.expansion_era, p.custom_ruleset, p.tags,
       p.display_tier, p.show_player_count), 256), 12)) AS profile_fingerprint
  FROM login_world_servers w
  LEFT JOIN login_server_admins a ON a.id = w.login_server_admin_id
  LEFT JOIN server_profiles p ON p.world_server_id = w.id
  LEFT JOIN login_server_admins pa ON pa.id = p.login_server_admin_id
 ORDER BY w.short_name, w.id;

-- 2. Profiles with no world row (still waiting, or their row is gone).
--    On this version, after the upgrade, add "p.orphaned_world_server_id,"
--    after "p.world_server_id,".
SELECT p.id, p.world_server_id, p.login_server_admin_id, a.account_name, p.updated_at,
       IF(p.id IS NULL, NULL, LEFT(SHA2(JSON_ARRAY(p.description, p.website_url, p.discord_url,
       SUBSTRING_INDEX(p.banner_image_url, '/', -1), p.expansion_era, p.custom_ruleset, p.tags,
       p.display_tier, p.show_player_count), 256), 12)) AS profile_fingerprint
  FROM server_profiles p
  LEFT JOIN login_world_servers w ON w.id = p.world_server_id
  LEFT JOIN login_server_admins a ON a.id = p.login_server_admin_id
 WHERE w.id IS NULL;

-- 3. Every world server account, own and copied, with where it came from.
SELECT id, account_name, COALESCE(federation_source_node_id, 0) AS source, registration_date,
       LEFT(SHA2(account_password, 256), 12) AS fingerprint,
       LEFT(SHA2(JSON_ARRAY(first_name, last_name, email, registration_date), 256), 12) AS details_fingerprint
  FROM login_server_admins ORDER BY account_name, id;

-- 4. Every link between a website account and a world server account, with
--    who the website account is (name, email fingerprint, sign-in
--    fingerprints). Links whose world server account is gone show with an
--    empty account_name.
SELECT l.id AS link_id, l.login_server_admin_id AS admin_id, a.account_name,
       LEFT(SHA2(a.account_password, 256), 12) AS fingerprint,
       l.platform_account_id, l.linked_at, pa.username, LEFT(SHA2(LOWER(pa.email), 256), 12) AS email_fingerprint,
       (SELECT GROUP_CONCAT(CONCAT(ol.provider, ':', LEFT(SHA2(ol.provider_user_id, 256), 12))
                            ORDER BY ol.provider, ol.provider_user_id SEPARATOR ' ')
          FROM platform_oauth_links ol WHERE ol.platform_account_id = pa.id) AS sign_ins
  FROM world_server_admin_links l
  LEFT JOIN login_server_admins a ON a.id = l.login_server_admin_id
  LEFT JOIN platform_accounts pa ON pa.id = l.platform_account_id
 ORDER BY a.account_name, l.id;

-- 5. Server claims, without their tokens.
SELECT id, world_server_id, login_account_id, verification_method, verified, created_at
  FROM server_claims ORDER BY id;
```

List 2 is normally empty on 1.7.3 and 1.7.19: their housekeeping deletes
every profile without a world row each minute, so a row there was written
after the sync was paused. A row with a positive `world_server_id` names a
world number that has no world: on this version migration 019 moves that
number to `orphaned_world_server_id` and leaves the profile waiting (text,
banner and operator unchanged), so a world that is given that number later
does not show it as its own. After the upgrade, each such row must show in
list 2 with `world_server_id` empty, the old number in
`orphaned_world_server_id` and the same fingerprint. It is attached to its
operator's world when that operator has exactly one world here without a
profile; otherwise it waits and is decided by hand.

On the standby, also note the copies of the master's world server accounts
(list 3, `source` = the master's node id there) whose name is not in the
master's list 3. The sync keeps such a copy and reports it (`were not matched to one of its accounts since this version
started`); one is removed only after
the master has listed it at least once since the upgrade, the sync matched
it to that account (exactly one copy under the name, nothing ambiguous),
and the master then stopped listing it. Copies under a name held by two or
more rows are never matched and never removed (`could not be matched to one account for certain`). Decide by hand
whether each is still needed. After the upgrade, sort the copies in three
groups: matched to one of the master's accounts, under an unclear name, and
never seen in the master's list; only the first can ever be removed by the
sync.

Also keep `sha256sum uploads/banners/*` from each node. A node that runs
`docker-compose.release.yml` copies its banners out of the web container
first (UPGRADING.md), so take the checksums after that.

After each upgrade, run the same queries again (list 1 in its form for this
version) and compare. Look at every world whose world fingerprint, owner,
owner fingerprint, profile owner or profile fingerprint changed, whether the
owner went to nobody or to a different account, at every world whose
`profile_owner_differs` is 1, and at every account (fingerprint or details
fingerprint) or link that is new, gone or different. Each of those is
explained before the sync is turned back on.

### After the main node was restored from a backup

Restoring the master's database, in this order:

1. Pause the sync on the standbys (blank `FEDERATION_SYNC_SECRET`, as in
   "While nodes are on different versions") so none of them takes the old
   data from the master before it is reviewed. The master keeps hearing
   their status reports, which the recovery needs.
2. On the master, set `GAME_LOGIN_CREATION_PAUSED=1` in `.env` and recreate
   the website (`docker compose up -d --no-deps web`). No game login can
   then be made, not by admins or invite holders either, and the setting is
   outside the database, so the restore does not undo it.
3. If the master's current database can still be read, write down its
   highest site-made id first:
   `SELECT GREATEST(COALESCE(MAX(id), 0), (SELECT COALESCE(MAX(config_value + 0), 0) FROM platform_config WHERE config_key = 'game_login_last_id')) FROM login_accounts WHERE id >= 100000000;`
4. Take the five lists ("Lists to keep for a release") on every standby and
   copy out the tables named at the end of this section.
5. Restore the database and start the website. After a start the site also
   makes no game login until every official node has reported again (for
   up to 10 minutes), and it never gives out an id any node has reported
   holding. Both are extra protection; the pause from step 2 is what holds
   creation through the restore.
6. If the number from step 3 is higher than the restored mark, put it back
   (`UPDATE platform_config SET config_value = '<number>' WHERE config_key =
   'game_login_last_id';`, or insert the row if it is missing).
7. Take the lists on the master, compare them with the standbys' and put
   back by hand what should stay (worlds, owners, profiles, links, claims,
   origins, banners in `uploads/banners`).
8. Press the button described below and check the result: the id mark it
   reports is above every id a node holds (it adds 10,000 more for logins
   made after the backup that reached no node, also when the backup held
   none). The button needs, from every official node, a report from the
   last few minutes with its highest number and its highest site-made id;
   a standby with its sync paused still sends both. It does not need the
   count kept back, which a paused standby cannot have, so the Loginserver
   tab shows such a node as not reported until step 9. To see the reports:
   `SELECT id, name, last_status_at, credential_max_rev, own_login_id_max FROM federation_nodes WHERE is_self = 0;`
9. Turn the standbys' sync back on and check the Loginserver tab: each
   node should report the restore's number within a few minutes.
10. Only then remove `GAME_LOGIN_CREATION_PAUSED` (or set it empty) and
    recreate the website again.

A backup is older than the standbys. After a restore the master holds, for
some logins, the password from before the backup, and the standbys hold the
later one under a higher number. A standby keeps what it holds and says so
in its log (`kept as they are: this node already holds a newer password`).
It also reports it: with its status, every node sends the highest number it
holds, how many of the master's logins it kept back at its last sync, and
the highest id it holds of a login made on the site. The count kept back is
the one its website process found at its last full sync from the master; it
is sent as unknown after the website restarts, after a pull from the master
fails or its apply is rolled back, and while some logins could not be
compared, until a full sync goes through again.

The **Loginserver** tab on the master shows the result under "Game passwords
on the standby nodes": each official node is in step, holds newer passwords,
or has not reported.

To make the master's passwords the ones every node uses, press **This node
was restored from a backup** there. It

- gives every game login on the master one new number, above every number
  an official node has reported and above the master's own (the time in
  seconds, when that is higher still). A login whose number is already
  higher keeps it,
- raises the mark for new login ids above the highest id an official node
  reported, and
- writes `game_login_password_order_recovered` to the audit log.

It is refused while an official node has not reported, in the last few
minutes, its highest number and its highest site-made login id: that node's
newest passwords and login ids are not known, so the button could not put
them behind the master. The refusal names the node. The count kept back is
not needed for the button (a standby whose sync is paused for a restore
cannot have one); the tab needs it before it says a node is in step. A report with a number more than a year ahead of the
clock, or a site-made id outside the range the site gives out, does not count.
The reports are read inside the same database transaction that gives out the
numbers. If the master's database lacks the report columns (migration 018 not
applied), the button is refused instead of treating the nodes as silent.
Wait until it reports, or press **Go ahead without it**. If you go ahead,
that node may hold a login id the master gives out again; when it comes
back that shows as an id conflict on that node (nothing is overwritten),
and the tab may show it holding newer passwords, in which case press the
button again.

Each standby takes the master's copy of every login at its next sync, within
about a minute. The tab says for each node whether it reports the restore's
number yet: it does once it reports the number the button gave out and
nothing kept back at its last sync. A node with no such report shows as
"has not reported the restore's number yet"; the tab checks again every 20
seconds while any node is in that state. The nodes left out with **Go ahead
without it** are listed under the result until the button is pressed again. Nothing has to be cleared by hand: the new numbers change what the
master sends, so every standby applies it. The button changes no password
on the master. It is for admins, on the main node only, and asks to be
confirmed.

Outside a recovery the tab says "no newer passwords reported". That means
the node holds no number the master has not given out, not that it holds
every password the master holds. A node that holds newer passwords usually
means the master was restored from a backup, but check that before pressing
the button.

What a restore loses, button or not, is what was made on the master after
the backup:

- A password set after the backup. The master has the older one; once the
  button is pressed, so does every standby.
- A login made after the backup. It stays on the standbys that have it (no
  sync removes a login), and its id is not given out again, but the master
  does not have it.
- A link made after the backup. It is not on the restored master's list, so
  the standbys drop it at their next sync after the restore, unless that
  would be more than 25 links at once and more than a quarter of what the
  standby took from the master (the rule above).
- A login switched off after the backup. The master has it switched on
  again, and so does every standby once the button is pressed.
- Website accounts, their sign-in providers and the admin list as they were
  after the backup. The standbys take the master's, so a provider connected
  since is usually gone and one removed since may come back. This is not
  exact: a standby keeps a row it cannot match to the master's, so check
  `platform_oauth_links` and `platform_admins` on each standby after the
  restore.

If any of that matters, copy `login_accounts`, `account_login_links`,
`platform_accounts`, `platform_oauth_links` and `platform_admins` out of a
standby before the restored master is started, compare them with the
master's, and put what is missing back on the master by hand before
pressing the button.

## World servers and their profiles on more than one node

A world server is registered on the node its operator set it up on. When it
connects through another node for a while (a failover), the row gets that
node's number in `federation_source_node_id`, so the game's server list can
send players there. That number is routing and nothing else.

Where a world belongs is kept separately and never changes
(`world_server_origins`: 0 for a world that is this node's own, otherwise
the node its copy first came from). A node changes a world row, its owner or
its profile on another node's word only when that node is the world's
origin. A world that is this node's own stays as its operator left it,
wherever it is connected. For worlds that existed before this version the
record says which node protects the world, which is not always the node it
was first registered on (see "Worlds without an origin").

This is about the website's sync. The loginserver itself still updates a
world's last connection time and address when the world connects, and the
owner in the one case described under "Who owns a world".

On the account page an operator edits one profile per world server
account: the profile of a world registered on this node first, then a
profile waiting for its world, then one of another node's world (whose edit
is refused with where to make it). An account with exactly one world here
and no profile for it gets one with the first save. Among several profiles
of one kind the lowest id is the one edited; there is no picker for an
account that runs several worlds here. The page sends the id of the profile
it shows, and a save (text or banner) that would go to another profile is
refused with "Reload the page". A page opened before this version sends no
id, so its first save after the upgrade asks for a reload too. The save finds,
checks and writes the profile in one database transaction, and writes only
while the row still belongs to that account and that world, so a sync that
moves the row at the same moment makes the save ask for a reload instead of
writing into another world's profile. A banner uploaded before the first
save makes the profile; the text typed so far stays on the page and the
next save goes to that profile.

Nothing removes a world server or a profile by itself:

- A copy another node no longer lists stays, as an offline world.
- Two rows with the same short name, one connected here and one routed
  through another node, are both kept. Earlier versions removed the routed
  one. The web log lists them when the list changes (`have the same short
  name as a world connected here`); whether one of them should go is for an
  admin to decide.
- A world nobody has reported for 10 minutes is shown as down, in the game
  and on the site, until it is reported again. If it was registered here, it
  goes back to being listed as this node's own.
- A profile whose world has not connected yet waits under the operator's
  world server account. It is attached once that account has exactly one
  world registered here and that world has no profile. If that is not
  certain (two worlds, two waiting profiles, a profile already there), it is
  left waiting and the web log says why
  (`operator profile(s) left waiting`).
- An operator cannot take over a profile that is kept under another world
  server account; the site says so and changes nothing.
- The profile and banner of a world registered on another node follow that
  node's copy, so they are edited on that node's site. This site refuses the
  edit and names that site, instead of saving a change the next sync would
  replace.

An operator can still delete their own world server account on their account
page. Apart from that, taking a world or a profile out for good is done by
hand in the database, after a backup; no part of the sync does it.

### Who owns a world

A world's owner (`login_world_servers.login_server_admin_id`) is the world
server account it registered with. The loginserver writes it when the world
registers for the first time. When a world connects again, the loginserver
updates the time and address of its last connection and nothing else:

- A world that connects without an account, or with a wrong password, keeps
  its owner.
- A world that connects with a different, valid world server account is
  refused and not listed: that is someone else's server using the name. The
  loginserver logs `refused, not listed` with both account ids. A connection
  without an account is still listed, so worlds that never set up a login
  keep working.
- A refused connection drops the world's name at once (so it neither shows
  up nor blocks the real world) and is closed 30 seconds later.
- A world that has no owner gets one the first time it connects with a valid
  world server account.

Giving a world to another world server account is done by hand in the
database. Before this version every reconnect wrote the owner again from the
connection, so a world that reconnected without its account was left with no
owner, and one that reconnected with another account changed hands.

That means a world with no owner today is not always a world nobody owns:
the old behaviour may have cleared its owner. Before the release, list the
worlds without an owner that still have a profile, which says whose they
were:

```sql
SELECT w.id, w.short_name, w.long_name, p.login_server_admin_id AS profile_account, a.account_name
  FROM login_world_servers w
  JOIN server_profiles p ON p.world_server_id = w.id
  LEFT JOIN login_server_admins a ON a.id = p.login_server_admin_id
 WHERE w.login_server_admin_id = 0 AND p.login_server_admin_id > 0;
```

For each one that is right, give the world back to that account:

```sql
UPDATE login_world_servers SET login_server_admin_id = <profile_account>
 WHERE id = <world id> AND login_server_admin_id = 0;
```

A world without an owner and without a profile is still claimed by the first
world server account that connects under its name, as it is today. That is
how an operator attaches a world they set up before making an account.

Because a world keeps its owner, the world server account it belongs to
cannot be deleted on the account page while any world row names it as
owner, wherever the world was registered (the page says which, and offers a
password reset instead; see "Deleting accounts").
Deleted, it would leave the world refused to every other account. Earlier
versions allowed it, so before the release list the worlds whose owner names
no account at all:

```sql
SELECT w.id, w.short_name, w.login_server_admin_id AS missing_account
  FROM login_world_servers w
  LEFT JOIN login_server_admins a ON a.id = w.login_server_admin_id
 WHERE w.login_server_admin_id > 0 AND a.id IS NULL
   AND (w.federation_source_node_id IS NULL OR w.federation_source_node_id = 0);
```

Each of them would be refused to every world server account that connects
under its name. Run it once more without the last line to see copies of
other nodes' worlds whose owner number names no account here; those are
looked at, not changed blindly (the number may be the other node's). Give it to the operator's current account with the
`UPDATE` above (with `login_server_admin_id = <missing_account>` in place of
`= 0`), or set it to 0 so the operator's next connection with a valid
account claims it.

### A second connection under a connected world's name

While a world is connected, a new connection under the same name replaces it
only when it comes from the same address, or when it signs in with the
world's own world server account (any valid account while the world has no
owner). A valid account that belongs to someone else is refused, and the
loginserver logs `did not prove the world's own world server account` with
both account ids. Before this version any valid world server account could
replace a connected world.

The refused connection is handled as above: its name is dropped at once and
it is closed after 30 seconds. An EQEmu world reconnects by itself, so a
real world that came back from a new address before its old connection was
gone is admitted on a later try. A connection whose network went away
without closing (a pulled cable, a crashed host) is noticed by TCP
keepalive: the first probe after 60 idle seconds, then every 10 seconds, so
it is closed within about two minutes. Until then the old connection holds
the name and the world's reconnect from a new address with its own world
server account replaces it at once; without an account it has to wait.

### Worlds without an origin

Migration 017 records an origin only where it can: a world that is connected
to this node, or has connected to it before, is taken as this node's own.
That protects it from every other node. It does not prove the world was
first registered here: a world of the master that once failed over to a
standby counts as the standby's own there, and the standby then keeps it as
it is instead of taking the master's changes. A row that is routed through
another node and has never connected here gets no origin. It may be a copy from that node, or a world registered here
long ago that has only been seen through the other node since, and nothing
tells the two apart. A world without an origin is changed by no other node,
so it stays exactly as it is, and the web log lists such worlds when the
list changes (`have no origin on record`).

A standby's copies of the master's worlds are recorded as the master's one
by one, from a reviewed list, and only once both nodes run this version.
Once a row is on record as the master's copy, the master's next full sync
replaces its details and its profile with the master's, so each world on
the list has to pass five checks first.

1. **Its profile is the same on both nodes**, or what should stay has been
   copied to the master's site: the same `profile_fingerprint` in list 1 of
   "Lists to keep for a release" (taken after both upgrades) on both nodes,
   and the same checksum for its banner file. A world that has a profile on
   one node and none on the other counts as different.
2. **Its owner is the same account on both nodes**: the same `owner` and
   `owner_fingerprint` in list 1, and the same `profile_owner` where it has
   a profile.
3. **The same person manages it on both nodes, and can on the master.** In
   list 4, the owner's account has at least one linked website account on
   the master, and the linked website accounts are the same on both nodes
   (same `username`, `email_fingerprint` and `sign_ins`). A count of links is
   not enough: it does not say who they are.

   An owner with no linked website account on the master cannot edit that
   world's profile there; one whose linked accounts differ may be two
   different people. Leave such a world out of the list: its record on the
   standby stays as it is, and its operator goes on managing it there.
4. **Its world details are the same on both nodes, and it is one world on
   each.** The same `world_fingerprint` in list 1 (long name, tag, trust,
   note; the list type is left out because each node sets it from the
   world's population every minute): once its origin is recorded the master's details are
   written over the standby's. And its short name is on exactly one row on
   each node (the database compares names without case and trailing
   spaces): a name held by two rows on either side is left out until it is
   sorted out by hand. Write the pair down in the review list, the master's
   world id next to the standby's.

5. **Its operator can still edit it on the master.** The account page edits
   one profile per world server account (see "World servers and their
   profiles on more than one node"). Once the world is the master's, its
   operator edits it on the master only, so on the master, for the world's
   owner:

   ```sql
   SELECT sp.id AS profile_id, lws.short_name,
          CASE
            WHEN sp.world_server_id IS NULL OR sp.world_server_id = 0 OR lws.id IS NULL THEN 1
            WHEN o.origin_node_id = 0 THEN 0
            WHEN o.world_server_id IS NULL
                 AND (lws.federation_source_node_id IS NULL OR lws.federation_source_node_id = 0) THEN 0
            ELSE 2
          END AS rnk
     FROM server_profiles sp
     JOIN login_server_admins a ON a.id = sp.login_server_admin_id
     LEFT JOIN login_world_servers lws ON lws.id = sp.world_server_id
     LEFT JOIN world_server_origins o ON o.world_server_id = lws.id
    WHERE a.account_name = '<owner>'
    ORDER BY rnk, sp.id;
   ```

   The first row is the profile the account page edits. The world passes
   only if that first row is its profile. An owner with two or more worlds
   whose world is not on the first row would lose the only page where they
   edit it: leave it out, and its record on the standby stays as it is.

Repeat the five checks after any owner is put right, and again after the
master's first sync once its sync is back on, before the standby's sync is
turned back on: the master's first sync can attach a waiting profile or
change a world, and the standby's first sync, about 15 seconds after it
starts with the secret back, already applies the master's data to every
world on record as the master's. A world that no longer passes has its
origin row on the standby put back as it was (deleted where it had none,
`origin_node_id = 0` where migration 017 had recorded it as the standby's)
before the standby's sync is turned back on.

Look at every world in list 1 whose origin is 0 or empty although
it is the master's: a master's world that once failed over to the standby
got origin 0 from migration 017, including one that is connected to the
standby right now (`routed_through` empty). Then, on the standby, with the
ids that passed all five checks and the master's node id (the `id` of the
master in `federation_nodes` on the standby):

```sql
-- worlds with no origin yet
INSERT IGNORE INTO world_server_origins (world_server_id, origin_node_id)
SELECT id, <master node id> FROM login_world_servers WHERE id IN (<ids>);
-- worlds migration 017 recorded as the standby's own
UPDATE world_server_origins SET origin_node_id = <master node id>
 WHERE origin_node_id = 0 AND world_server_id IN (<ids>);
```

Then, on the same node, open **Admin**, **Federation** and press **Sync
Now**. During a release whose sync is paused, leave this for the step that
turns the sync back on: pressing it runs a sync even with the secret blank. A sync whose data has not changed since the last one is skipped, and
the statement above changes nothing the master sends; Sync Now applies the
master's data in full. Check that the worlds and their profiles show the
master's values.

To see what is on record, and which rows have none:

```sql
SELECT w.id, w.short_name, w.federation_source_node_id AS routed_through,
       COALESCE(w.last_ip_address, '') <> '' AS connected_here_before,
       o.origin_node_id, o.recorded_at
  FROM login_world_servers w
  LEFT JOIN world_server_origins o ON o.world_server_id = w.id
 ORDER BY o.origin_node_id IS NULL DESC, w.id;
```

A row on record can be corrected by hand (`UPDATE world_server_origins SET
origin_node_id = ... WHERE world_server_id = ...`), followed by Sync Now.

### World server accounts on more than one node

- A world server account copied from another node stays while a world, a
  link to a website account or a profile on this node points at it, also
  after the other node stops listing it. The web log names the ones kept for
  that reason (`no longer lists ... They are kept`).
- World server accounts are made, have their password reset and are
  deleted on the master only. On a standby the account page refuses those
  three for the master's accounts and points at the main site. The one
  exception is below: a standby's own older account keeps its password
  reset there.
- An account a standby made itself before this version stays exactly as it
  is, with its id, worlds, links and profiles. Nobody has to make it again,
  and its operator can still reset its password on that standby (the
  master's sync never writes it). Deleting it is done by an admin by hand.
  Older versions copied it to the master, and the master now sends that copy
  back. The standby takes the master's copy as its own account only when
  both carry exactly the same password hash: then it is used for the
  master's worlds and links and is not written a second time (web log:
  `are this node's own, made here before`). A name alone does not prove it
  is the same account (two sites could each have let someone pick it while
  they were apart). With a different hash nothing is linked or written, the
  master's worlds owned by that name keep their owner on the standby as they
  are, and the web log names it (`with a DIFFERENT password`). Where an
  older version already wrote the master's copy next to the standby's own
  row, both rows stay exactly as they are, neither is used for the master's
  worlds or links, and the web log names them (`are here twice`); which one
  a world signs in with is up to the loginserver, so look at those by hand.
  The sync never changes or removes either row.

  From then on the standby's own row and the master's copy are two separate
  passwords: a reset on the standby does not reach the master's copy, and a
  reset of the copy on the master does not reach the standby's row. The
  master has no link from a website account to its copy (older versions did
  not bring those links up), so on the master the operator does not see it
  on their account page. Worlds that sign in to the master with it use the
  master's copy.

  Before the release, take lists 3 and 4 of "Lists to keep for a release"
  on both nodes, and on the standby also the names it holds twice (all read
  only):

  ```sql
  SELECT account_name, GROUP_CONCAT(id ORDER BY id) AS ids, GROUP_CONCAT(COALESCE(federation_source_node_id, 0) ORDER BY id) AS sources
    FROM login_server_admins GROUP BY account_name HAVING COUNT(*) > 1;
  ```

  Keep the lists with the release notes. Look at: a name in the "held
  twice" list; a name that is the standby's own and is on the master with a
  different fingerprint (two different accounts, or a password changed on
  one side); a name on the master with source 0 that is also the
  standby's own (made on both sides); and a name the standby holds as two
  copies of the same node's account. The sync leaves those as they are
  (two copies of one account are not used for that node's worlds or links
  at all, and the web log says `could not be matched to one account for
  certain`); what to do with them is decided by hand.

  A single copy of the master's account on the standby is different: it is
  the master's account, and the first sync after the release writes the
  master's password and details over it, as every sync always has. So a
  copy whose fingerprint or details fingerprint is not the master's is
  looked at before the standby's sync is turned back on. Usually the master
  is right (a password changed on the master that has not reached the
  standby yet). If the standby's value is the one to keep, set it on the
  master first (reset the password there) and take the lists again.
- World server accounts are made on the master, and a node writes only the
  master's. From any other node the copies already held are used to match
  the owners of that node's worlds, and nothing is added, changed or removed;
  the web log names the accounts that were not taken (`is not the master, so
  its ... world server account(s) ... were not taken`). Before this version
  every official node took every other node's accounts, so an account
  deleted on the master came back as a copy from a standby. Copies the
  master took that way before the upgrade stay where they are: to take one
  out of use, delete it on the master (it is then removed from the standbys
  by the sync, unless a world, link or profile there points at it) and
  delete the master's own copy of it by hand, or change its password.
- An account with no name left (a copy from an older version) is removed
  only when no world, link or profile points at it.
- The links between website accounts and world server accounts follow the
  master. Which of them can be brought over is worked out before anything is
  written: a link whose world server account is linked here by a row that
  stays is left out and logged, with every link that depended on it. The
  rest are written together or not at all, so a link is never left pointing
  at no account.

### Server claims

`server_claims.login_account_id` is a column no part of the site reads or
writes today, and nothing says whether it held a game login or a website
account id. So no sync rewrites it. When the sync would move a game login to
the master's id and a claim names the old or the new id, that login keeps
its id here and the web log says so (`kept their id here because a server
claim names it`). A website account that would have to move off an id that
a claim names is not moved at all; the master's account at that id is then
not taken by this node and the web log says why (`is not moved, because
server claim(s) ... name that id`). Either way nothing a claim may point at
changes. Before the release, see whether any node has such rows at all, and
if it is not 0, look at the rows before going on:

```sql
SELECT COUNT(*) FROM server_claims;
```

## Sign-in providers

A provider's button is shown only when both its values are in `.env`:

```
GOOGLE_CLIENT_ID=        GOOGLE_CLIENT_SECRET=
DISCORD_CLIENT_ID=       DISCORD_CLIENT_SECRET=
MICROSOFT_CLIENT_ID=     MICROSOFT_CLIENT_SECRET=
YAHOO_CLIENT_ID=         YAHOO_CLIENT_SECRET=
```

Each app needs the redirect address
`https://<host>/api/auth/callback/<provider>` for every hostname people sign
in on (the main site and each standby).

- **Microsoft**: an app registration in Microsoft Entra, account type
  "Personal Microsoft accounts only", platform "Web". The client secret
  lasts 24 months at most, so it has to be replaced before it runs out.
- **Yahoo**: an app at developer.yahoo.com, "Confidential Client", with the
  OpenID Connect permissions Email and Profile.

After changing `.env`: `docker compose up -d web`.

### Usernames

An account made by signing in with a provider gets a name built from the
provider's, such as `JaneDoe_k3x9`. Its owner can change it on the account
page: 3 to 25 letters, digits and underscores, not taken (upper and lower
case count as the same) and not one that reads as staff, such as `admin`.
Three changes per account per day.

- The name is a label for the website only. Game logins, worlds and roles
  belong to the account's id and do not change with it.
- An account with a website password signs in with the new name from then
  on. Sessions on other browsers end, because a session is good only while it
  carries the account's current name.
- Names are changed on the main node only; the others get them with the next
  sync. If another account on that node holds the name, that one is renamed
  there (`platform account ... is now` in the web log), so the main node's
  account never lands on someone else's row. Upgrade standbys before the
  main node when this first ships.
- The old name is free again at once.

### What an email address may decide

Signing in with a provider identity the site has not seen before:

- The identity is attached to an existing EQEmulator.dev account only when
  all of this is true: the provider says it verified the address, the
  provider runs that mailbox itself (a gmail.com or Google Workspace address
  at Google, a Yahoo mail address at Yahoo), exactly one account holds the
  address as a verified one, and that account has no identity from the same
  provider yet. One account never ends up with two Google identities.
- If the address already belongs to an account and any of that is not true,
  the sign-in is refused. The person signs in the way they did before and
  connects the new provider under **Sign-in Methods**. This is always the
  case for Discord and Microsoft.
- If nobody holds the address, a new account is created. Its email is marked
  unverified when the provider is Microsoft, which does not vouch for the
  address it sends.
- If the provider did not verify the address (other than Microsoft), nothing
  is matched or created.

Connecting another provider while signed in does not look at email at all. A
provider is connected only to the account that pressed **Connect** and is
still the one logged in when the provider sends the person back. Connecting
starts only from that button on the account page. Opening a sign-in address
directly, or from a link on another site, only ever signs in.

An account holds one identity per provider. Connecting and unlinking are
decided while the account is locked, so two requests at the same moment
cannot both go through. A provider can be unlinked only while another
provider stays connected: an account always keeps a way to sign in.

An admin can take a provider off any account under **Accounts**, the last
one too: that is how an identity that should never have been on an account
is cut off. It waits for the same lock, and the page says so when it was the
account's last provider.

New accounts are made by signing in with a provider. Email sign-up is closed;
accounts that already have a website password keep using it.

A first sign-in with a provider is joined to an existing account by its email
address only when the provider runs that mailbox and says it verified the
address, exactly one account holds the address as confirmed, and that account
has no website password. The owner of a password account signs in with the
password and connects the provider from the account page.

### Server owners and admins

Server owners, admins and moderators get a code by email every time they sign
in. An account whose email is not confirmed (one made with Microsoft) is asked
to confirm it before it can add a world server account or be given a role.
The confirmation link works only while that same account is signed in.

### Deleting accounts

A world keeps the world server account it registered with, and a world that
has an owner is refused to every other world server account. So:

- A world server account that any world row names as its owner, on this
  node or as the copy of another node's world, is not deleted from the
  account page. The page names the worlds and offers a password reset
  instead.
- Nor one that a world's profile names as its operator: a profile of a
  world, or one parked by migration 019 (`orphaned_world_server_id`). The
  profile would go with it. A profile still waiting for its first world
  is the account's own and is deleted with it.
- A website account that still manages a world server account is not
  deleted from the admin page: that link is the only way its operator
  reaches the account and its worlds on the site, and one world server
  account has one link. Deleting a website account never deletes its world
  server accounts.

To retire a world server account (A) whose operator has another one (B),
give each world to B together with its profile, in one transaction, on the
node the world was registered on (its origin; the other node follows at its
next sync). The profile keeps its id, text, banner and any claim:

First check that the operator can still edit every profile afterwards: the
account page edits one profile per world server account. Run the query of
check 5 in "Worlds without an origin" for B as it will be after the move
(B's profiles plus the moved one); if the moved profile or B's own would no
longer be the first row, do not combine the accounts, and keep A. Otherwise:

```sql
START TRANSACTION;
UPDATE login_world_servers SET login_server_admin_id = <B> WHERE id = <world id> AND login_server_admin_id = <A>;
UPDATE server_profiles SET login_server_admin_id = <B> WHERE world_server_id = <world id> AND login_server_admin_id = <A>;
-- The first must say 1 row, the second 1 row (0 if the world has no
-- profile). Anything else: ROLLBACK and look again.
COMMIT;
```

After the next sync, open the account page as the operator on the site of
each world's origin node (a copy on the other site refuses edits by design)
and check each affected profile can be edited. Only then delete A on the
account page.

To move a link to an operator's other website account, do it on every node
that has the link, with that node's own ids: the sync keeps a link whose
website account differs from the master's as it is (`left as they are`), so
it does not carry such a change over by itself.

1. Pause the sync on both nodes ("While nodes are on different versions").
2. On each node, find the world server account by `account_name` and both
   website accounts by `username` and email fingerprint, and check they are
   the same people on both nodes. List 4 shows the old one; for the new one
   (which may hold no link yet):
   `SELECT id, username, email_verified, LEFT(SHA2(LOWER(email), 256), 12) AS email_fingerprint FROM platform_accounts WHERE id IN (<old id>, <new id>);`
3. On each node, with its ids:

   ```sql
   UPDATE world_server_admin_links SET platform_account_id = <new website account id>
    WHERE login_server_admin_id = <world server account id> AND platform_account_id = <old website account id>;
   ```

   It must say 1 row.
4. Take list 4 on both nodes and compare; then turn the sync back on,
   master first, and check the operator's account page on both sites shows
   the world server account.

Only then delete the old website account.

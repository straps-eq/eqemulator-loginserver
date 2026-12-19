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
- The master numbers every password it sets and every login it switches off
  (`login_accounts.credential_rev`, higher each time). The number travels
  with the password. A standby takes a pushed password only when its number
  is higher than the one it holds, and takes the master's full copy unless it
  already holds a higher one. Two changes that arrive in the wrong order end
  on the later one.
- The number is the last one plus one, or the time of the change in seconds
  when that is higher. So after the master's database is restored from a
  backup, the next password set on the master still wins on every standby.
  Until then a standby keeps the later password it already holds for a login
  and says so in its log (`kept as they are: this node already holds a newer
  password`). To make a standby take the master's copy of every login, run
  `UPDATE login_accounts SET credential_rev = 0;` on the standby; it takes
  them with the next sync that carries a change to any game login.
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
  keeps the last owner's proof.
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

## World servers and their profiles on more than one node

A world server is registered on the node its operator set it up on. When it
connects through another node for a while (a failover), the row gets that
node's number in `federation_source_node_id`, so the game's server list can
send players there. That number is routing and nothing else.

Where a world was registered is kept separately and never changes
(`world_server_origins`: 0 for a world registered on this node, otherwise
the node its copy first came from). A node changes a world row, its owner or
its profile on another node's word only when that node is the world's
origin. A world registered here stays as its operator left it, wherever it
is connected.

Nothing removes a world server or a profile by itself:

- A copy another node no longer lists stays, as an offline world.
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

An operator can still delete their own world server account on their account
page. Apart from that, taking a world or a profile out for good is done by
hand in the database, after a backup; no part of the sync does it.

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

New accounts are made by signing in with a provider. Email sign-up is closed;
accounts that already have a website password keep using it.

### Server owners and admins

Server owners, admins and moderators get a code by email every time they sign
in. An account whose email is not confirmed (one made with Microsoft) is asked
to confirm it before it can add a world server account or be given a role.
The confirmation link works only while that same account is signed in.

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
eqemulator.net password no longer proves anything about it.

## Passwords

A player can set a new password, or have one made, for any game login linked
to their account: `eqdev`, `eqemu` or `local`.

Setting it marks the row `password_managed = 1`. From then on this site owns
the password: the loginserver never checks it against login.eqemulator.net and
never replaces it from there. For an `eqemu` login that means the password the
player used here before stops working as soon as they save, and changing the
password at eqemulator.net later changes nothing here.

A link made before this version carries no record of how it was proven. The
first time a password is set through such a link, the site asks for the
login's current password once. Links made from now on are proven when they
are made (`account_login_links.proven_at`).

An admin can reset the password of any game login from the Loginserver tab.
It is written to the audit log (`game_login_password_reset_by_admin`). Admins
can also disable an `eqdev` login or delete any other one there; moderators
cannot.

## Standby nodes

Game logins are created, and their passwords changed, on one node only: the
federation master (or a node that is not federated). It hands out the ids, so
two nodes can never issue the same one.

Linking a login, redeeming an invite code and the settings on the Loginserver
tab also happen on that node only.

- New logins reach official nodes with the account sync. A password change is
  also pushed to them at once, over the pinned connection, and to official
  nodes only.
- For an `eqdev` login, or any login with `password_managed = 1`, a node takes
  the password only from the master, and the master never takes it from a
  peer. Without this a node holding an older hash could put it back.
- A login is matched by its source and name. If the id it arrives with is
  held by a different login, nothing is overwritten: a standby taking the
  master's copy moves its own row out of the way, and in every other case
  both rows are left alone and the conflict is logged.
- Website accounts, their sign-in methods, links and the admin list are taken
  from the master only.
- Mesh nodes receive no account data and no password hashes.

A standby must run a version with migration 016 before Microsoft or Yahoo
sign-in is switched on at the master, or it cannot store those links.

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
  at Google, a Yahoo mail address at Yahoo), and exactly one account holds
  the address as a verified one.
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
still the one logged in when the provider sends the person back.

New accounts are made by signing in with a provider. Email sign-up is closed;
accounts that already have a website password keep using it.

### Server owners and admins

Server owners, admins and moderators get a code by email every time they sign
in. An account whose email is not confirmed (one made with Microsoft) is asked
to confirm it before it can add a world server account or be given a role.
The confirmation link works only while that same account is signed in.

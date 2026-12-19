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
| Account name | 4 to 15 letters and digits, starting with a letter. Refused if any game login already uses it, whatever its source. |
| Password | 8 to 15 printable characters without spaces, which every supported client can type. The site can make one, shown once. Stored as a `$7$` scrypt hash, the kind the loginserver verifies. |

`eqemu` rows (logins first seen through login.eqemulator.net) keep their name
and id exactly as they are. Nothing is ever converted from one source to
another: that would cut the login off from its characters.

Until the loginserver looks plain names up in our own accounts, a player types
an `eqdev` login as `eqdev:Name`. The admin setting "Tell players to type
eqdev:Name" makes the account page say so.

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
password and only ties the login to the website account.

## Passwords

A player can set a new password, or have one made, for:

- any `eqdev` login, and
- any `local` login.

Setting it marks the row `password_managed = 1`: from then on this site owns
the password. For `eqemu` logins the site does not offer it yet. The
loginserver still asks the upstream loginserver about those, and a login with
the old upstream password would put the old hash back.

An admin can reset the password of any game login from the Loginserver tab.
It is written to the audit log (`game_login_password_reset_by_admin`).

## Standby nodes

Game logins are created, and their passwords changed, on one node only: the
federation master (or a node that is not federated). It hands out the ids, so
two nodes can never issue the same one.

- New logins reach official nodes with the account sync. A password change is
  also pushed to them at once.
- For an `eqdev` login, or any login with `password_managed = 1`, a node takes
  the password only from the master, and the master never takes it from a
  peer. Without this a node holding an older hash could put it back.
- Mesh nodes receive no account data.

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

- If the provider says it verified the email address, and an EQEmulator.dev
  account has that same address as a verified one, the identity is attached
  to that account. Otherwise a new account is created.
- If the provider did not verify the address, nothing is matched or created.
- Microsoft does not vouch for the address it sends, so a Microsoft sign-in
  never joins an existing account by email. If the address already belongs to
  an account, the person signs in the way they did before and connects
  Microsoft under **Sign-in Methods**. Otherwise a new account is created
  with its email marked unverified.

Connecting another provider while signed in does not look at email at all.

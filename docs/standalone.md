# Running without login.eqemulator.net

This loginserver has always leaned on login.eqemulator.net for two things:

- a player this server has never seen logs in with their eqemulator.net name
  and password, and the server saves both, and
- a player whose saved password no longer matches is checked there again, in
  case they changed it.

Everything else is already local. This page is about what happens when
login.eqemulator.net is slow, gone or no longer answers this server, and how
to stop depending on it.

## Who is affected when it does not answer

| Player | Can log in? |
|---|---|
| Has logged in here before, password unchanged | Yes. The saved password is checked locally. |
| Uses a game login made on EQEmulator.dev | Yes. |
| Set a password on their account page | Yes. That password is the only one that counts. |
| Has never logged in here | No, until they have a game login made on the site. |
| Changed their password at eqemulator.net since their last login here | Only with the old password, or after setting a new one on their account page. |

## What the loginserver does by itself

A check with login.eqemulator.net holds up every other login for up to 1.5
seconds while it waits. So after 3 checks in a row without an answer the
loginserver stops asking for 2 minutes. Then exactly one check is let
through; logins that need login.eqemulator.net while that one is under way
are refused like the rest. If it goes unanswered too, the loginserver waits
twice as long, up to 30 minutes between tries. Any answer, accepted or
refused, puts things back to normal.

While it is not asking, a login that would have needed login.eqemulator.net is
refused at once and everyone else gets in without a delay. Nothing needs to be
restarted. At most 3 checks are ever on their way at the same time, so a
burst of them cannot queue up behind each other, and the loginserver's own
health check always has a free worker. A check is counted out again however
it ends. A reply from login.eqemulator.net that is too short or cannot be
read counts as no answer.

In the loginserver log:

```
LSPX | Upstream paused for [120] seconds after [3] checks without an answer
LSPX | Not asking upstream for [Name] reason [paused, 97 seconds left]
LSPX | Upstream answering again
```

The reason is one of:

| Reason | Meaning |
|---|---|
| `paused, N seconds left` | login.eqemulator.net went silent, see above. |
| `one check after the pause is under way` | The pause is over and the one check that tests it has not come back yet. |
| `busy` | 3 checks are already on their way. |
| `switched off` | The switch below is off. |
| `switch not read yet` | The loginserver has not been able to read the switch since it started. |
| `password set on the website` | That login's password belongs to the site, so login.eqemulator.net has no say. |

The same lines show up as events in the admin panel. The upgrade agent used to
restart the loginserver when the checks timed out; it now only reports it,
because a restart drops every connected world and does not bring the other
side back. `LSPX_WATCHDOG=restart` in `.env` brings the old behaviour back.

## The switch

Admin panel, **Loginserver** tab, **Checks with login.eqemulator.net**.

- **On** (the default): as described above.
- **Off**: nothing is sent to login.eqemulator.net, ever. Names and password
  attempts stay on this server.

It takes effect within 15 seconds without a restart. It is set on the main
node; standby nodes follow within a minute. The setting is the row
`upstream_login` in `platform_config`, which the loginserver reads itself.

A loginserver that has just started reads the setting before it asks
anything. If the database cannot be read at that moment, it asks nothing
until it can, so an "off" is never skipped because of a database hiccup. A
value it has read before stands through any later error, whatever the error
is: a switch that was read as off is never turned back on by a failed read.
Logins made on the site and logins with a saved password work the whole time.

There is one case where the switch counts as on without having been read: a
database the website has not upgraded at all. The loginserver takes that to
be the case only when both are true: it cannot read `platform_config` (the
table is missing, or its database user has no right to read it) and
`login_accounts` has no `password_managed` column. That is how every earlier
version behaved, and nobody can have turned the switch off there. If the
column is there but the setting still cannot be read, the switch counts as
not read and nothing is asked. The log says which:

```
LSPX | Upstream switch has no setting to read (website not migrated yet), it is [on]
LSPX | Upstream switch cannot be read (this server's database user has no SELECT on platform_config, see migration 017), not asking upstream until it can
LSPX | Upstream switch could not be read, it stays [off]
```

Turn it off when login.eqemulator.net is gone for good, or when nothing should
be sent there any more.

## When the database cannot answer

The loginserver refuses a login rather than guess:

- If it cannot tell whether a password was set on the website, it treats it
  as set and asks login.eqemulator.net nothing about that login.
- If a lookup fails, the name is not treated as unknown, so no new login is
  made from an answer login.eqemulator.net gives.
- A password that came back as accepted is saved only over the exact hash
  that was checked. If the site set a password in the same moment, the site's
  password stays.
- The same goes for every other password the loginserver writes by itself:
  the replacement of an old-style hash at login, and the password update of
  its web API and command line. None of them changes a login made on the
  site or a password set there, and a login whose old-style hash could not
  be replaced because the row changed in that moment is refused.
- If login.eqemulator.net knows a name under a different account id than the
  one saved here, the login is refused and the saved login is left alone:

```
LSPX | Login refused for [Name] upstream account id [2500031] is not the saved id [2600000]
```

That last line means two different people hold that name, one here and one
at eqemulator.net. The player here keeps the login; setting a password on
the account page ends the question for good.

At startup the loginserver says what it found:

```
[Config] [Account] Passwords set on the website [kept]
[Config] [Account] LSPX upstream switch [on]
```

## Before turning it off

Players who have logged in here before keep getting in with the password this
server has saved. The ones to look after are those whose saved password is out
of date, and anyone new:

1. Have the Microsoft, Yahoo, Google and Discord sign-in keys in `.env` on
   every node, so people can reach their account page.
2. Tell players to sign in on the site, link the game login they already use
   (it asks for the name and current password), and set a password there.
   From then on that login no longer depends on login.eqemulator.net at all.
   The site allows this only once every login server runs this version; the
   **Loginserver** tab says so when one does not (see
   [game-logins.md](game-logins.md), Passwords).
3. Decide who can make a new game login: invite codes, or everyone who signs
   in (Loginserver tab, **Game login sign-up**).

A player who cannot remember the password saved here, and never linked the
login, cannot prove it is theirs once the switch is off. An admin can reset
that login's password from the Loginserver tab after checking who is asking.

## What does not change

- A game login keeps its name, its source (`eqemu`, `eqdev` or `local`) and
  its account id for good. Worlds know a player by source and id, so nothing
  is ever converted and no characters move.
- Worlds need no change and no restart.
- `LSPX=1` stays set in the compose files. Without it a plain name would stop
  meaning the saved `eqemu` login.

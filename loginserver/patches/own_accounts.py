#!/usr/bin/env python3
"""Game logins made on the website, and the switch for login.eqemulator.net.

Before this patch a name typed without "source:" in front always meant an
"eqemu" login, and every name or password this server did not know was sent
to login.eqemulator.net. A game login made on the website (source "eqdev")
only worked when the player typed "eqdev:Name".

What this patch does:

  * A plain name is looked up in the game logins made on the website first.
    If that login's password matches, the player is in. Otherwise the saved
    "eqemu" login of that name is tried, and after that login.eqemulator.net,
    as before. "source:Name" still means that one source and nothing else.
    A wrong password for one of our own logins never creates a "local" login
    of the same name.

  * login.eqemulator.net is asked only while all of these hold:
      - LSPX is set (unchanged),
      - the switch is on. The website keeps it in platform_config
        (upstream_login = on | off, missing means on). It is read at most
        every 15 seconds, so turning it off needs no restart,
      - it has not gone silent. After 3 checks in a row without a login
        reply (timeout, no DNS, or a dropped connection) the server stops
        asking for 2 minutes, then tries one login again; each further
        silence doubles the wait, up to 30 minutes. A reply of any kind
        (accepted or refused) clears it. While it waits, a login that would
        have needed login.eqemulator.net is refused at once instead of
        holding every other player up for 1.5 seconds.
    The web API check used by the website's claim form follows the same rules.

  * A password set on the website (login_accounts.password_managed = 1) is
    the only password of that login. It is never checked against, or replaced
    from, login.eqemulator.net. A database without the column (website not
    migrated yet) behaves as before.

  * A successful login writes the player's IP address only. It used to write
    the whole row back, password included, which could undo a password set on
    the website while the login was in flight (and undid the upgrade of an
    old md5/sha hash on every login).

  * A world that answers a play request without naming the loginserver (the
    old reply format) finds the player by account id when the default source
    does not match, so our own logins can enter such a world too.

Log lines the watchdog in scripts/upgrade-agent.js reads are unchanged. New:
  LSPX | Upstream switched [on|off]
  LSPX | Upstream paused for [N] seconds after [M] checks without an answer
  LSPX | Upstream answering again
  LSPX | Not asking upstream for [name] reason [switched off | paused | password set on the website]

Every edit asserts its anchor, so a source change upstream fails the build
instead of silently skipping a step. Run it after population_bands.py.

Usage: own_accounts.py <EQEmu source root>
"""
import sys

root = sys.argv[1].rstrip("/") if len(sys.argv) > 1 else "/build/source"


def read(rel):
    with open(f"{root}/{rel}") as f:
        return f.read()


def write(rel, s):
    with open(f"{root}/{rel}", "w") as f:
        f.write(s)


def replace_once(s, old, new, what):
    assert s.count(old) == 1, f"{what}: expected 1 of {old!r}, found {s.count(old)}"
    return s.replace(old, new)


def insert_after(s, anchor, text, what):
    assert s.count(anchor) == 1, f"{what}: anchor not found exactly once: {anchor!r}"
    i = s.find(anchor) + len(anchor)
    return s[:i] + text + s[i:]


def insert_before(s, anchor, text, what):
    assert s.count(anchor) == 1, f"{what}: anchor not found exactly once: {anchor!r}"
    i = s.find(anchor)
    return s[:i] + text + s[i:]


HEADER = r'''#pragma once

// Game logins made on the website, and the switch for asking
// login.eqemulator.net (patches/own_accounts.py).

#include "common/eqemu_logsys.h"
#include "common/strings.h"
#include "loginserver/account_management.h"

#include <chrono>
#include <cstdint>
#include <cstdlib>
#include <mutex>
#include <string>

namespace OwnAccounts {

// Source name of the game logins made on the website. Worlds keep characters
// under (source name, account id), so this name never changes.
inline const std::string &Source()
{
	static const std::string s = "eqdev";
	return s;
}

inline int64_t Now()
{
	return std::chrono::duration_cast<std::chrono::seconds>(
		std::chrono::steady_clock::now().time_since_epoch()
	).count();
}

// The website's migration adds login_accounts.password_managed. Until it has
// run there is no such column; look again once a minute.
inline bool HasManagedColumn()
{
	static std::mutex mutex;
	static bool       has        = false;
	static int64_t    checked_at = -1;

	std::lock_guard<std::mutex> lock(mutex);
	if (has) {
		return true;
	}

	const int64_t now = Now();
	if (checked_at >= 0 && now - checked_at < 60) {
		return false;
	}
	checked_at = now;

	auto r = database.QueryDatabase("SHOW COLUMNS FROM login_accounts LIKE 'password_managed'");
	has = r.Success() && r.RowCount() > 0;

	return has;
}

// True when the password of this login was set on the website. That password
// is the only one: it is never checked against, or replaced from,
// login.eqemulator.net. When the answer cannot be read it is "yes", so a
// database hiccup can refuse a login but never puts an old password back.
inline bool IsPasswordManaged(uint32_t account_id)
{
	if (!HasManagedColumn()) {
		return false;
	}

	auto r = database.QueryDatabase(
		fmt::format("SELECT password_managed FROM login_accounts WHERE id = {} LIMIT 1", account_id)
	);
	if (!r.Success()) {
		return true;
	}
	if (r.RowCount() == 0) {
		return false;
	}

	auto row = r.begin();

	return row[0] && std::atoi(row[0]) != 0;
}

// A successful login records where it came from and nothing else.
inline void SaveLoginAddress(uint32_t account_id, const std::string &ip_address)
{
	database.QueryDatabase(
		fmt::format(
			"UPDATE login_accounts SET last_ip_address = '{}' WHERE id = {}",
			Strings::Escape(ip_address),
			account_id
		)
	);
}

}

namespace UpstreamLogin {

constexpr int     SILENT_LIMIT   = 3;    // checks in a row without an answer
constexpr int64_t FIRST_PAUSE    = 120;  // seconds
constexpr int64_t LONGEST_PAUSE  = 1800;
constexpr int64_t SWITCH_REFRESH = 15;
constexpr int64_t SWITCH_RETRY   = 300;  // after the setting could not be read

struct State {
	std::mutex mutex;
	bool       switched_on    = true;
	int64_t    switch_read_at = -1;
	int64_t    switch_next_at = 0;
	int        silent_in_row  = 0;
	int64_t    pause_seconds  = 0;
	int64_t    paused_until   = 0;
};

inline State &Get()
{
	static State s;
	return s;
}

// The website keeps the switch in platform_config (upstream_login = on | off).
// No row means on. A setting that cannot be read keeps its last known value.
inline bool SwitchedOn()
{
	auto &s = Get();
	std::lock_guard<std::mutex> lock(s.mutex);

	const int64_t now = OwnAccounts::Now();
	if (s.switch_read_at >= 0 && now < s.switch_next_at) {
		return s.switched_on;
	}
	s.switch_read_at = now;

	auto r = database.QueryDatabase(
		"SELECT config_value FROM platform_config WHERE config_key = 'upstream_login' LIMIT 1"
	);
	if (!r.Success()) {
		s.switch_next_at = now + SWITCH_RETRY;
		return s.switched_on;
	}
	s.switch_next_at = now + SWITCH_REFRESH;

	bool on = true;
	if (r.RowCount() > 0) {
		auto row = r.begin();
		on = !(row[0] && std::string(row[0]) == "off");
	}
	if (on != s.switched_on) {
		LogInfo("LSPX | Upstream switched [{}]", on ? "on" : "off");
		s.switched_on = on;
	}

	return s.switched_on;
}

// Seconds left of the current pause, 0 when upstream may be asked.
inline int64_t PauseLeft()
{
	auto &s = Get();
	std::lock_guard<std::mutex> lock(s.mutex);

	const int64_t left = s.paused_until - OwnAccounts::Now();

	return left > 0 ? left : 0;
}

// May login.eqemulator.net be asked about this name right now?
inline bool MayAsk(const std::string &username)
{
	if (!std::getenv("LSPX")) {
		return false;
	}
	if (!SwitchedOn()) {
		LogInfo("LSPX | Not asking upstream for [{}] reason [switched off]", username);
		return false;
	}

	const int64_t left = PauseLeft();
	if (left > 0) {
		LogInfo("LSPX | Not asking upstream for [{}] reason [paused] seconds left [{}]", username, left);
		return false;
	}

	return true;
}

// Called after every check that was really sent.
inline void Report(bool answered)
{
	auto &s = Get();
	std::lock_guard<std::mutex> lock(s.mutex);

	if (answered) {
		if (s.pause_seconds > 0) {
			LogInfo("LSPX | Upstream answering again");
		}
		s.silent_in_row = 0;
		s.pause_seconds = 0;
		s.paused_until  = 0;
		return;
	}

	if (s.silent_in_row < SILENT_LIMIT) {
		s.silent_in_row++;
	}
	if (s.silent_in_row < SILENT_LIMIT) {
		return;
	}

	// Silent again on the one login tried after a pause: wait twice as long.
	s.pause_seconds = s.pause_seconds == 0 ? FIRST_PAUSE : s.pause_seconds * 2;
	if (s.pause_seconds > LONGEST_PAUSE) {
		s.pause_seconds = LONGEST_PAUSE;
	}
	s.paused_until = OwnAccounts::Now() + s.pause_seconds;

	LogInfo(
		"LSPX | Upstream paused for [{}] seconds after [{}] checks without an answer",
		s.pause_seconds,
		s.silent_in_row
	);
}

// May a wrong password for this saved "eqemu" login be checked upstream?
inline bool MayCheckPassword(uint32_t account_id, const std::string &username)
{
	if (OwnAccounts::IsPasswordManaged(account_id)) {
		LogInfo("LSPX | Not asking upstream for [{}] reason [password set on the website]", username);
		return false;
	}

	return MayAsk(username);
}

}
'''

assert "OwnAccounts" not in read("loginserver/client.cpp"), "already patched"

write("loginserver/own_accounts.h", HEADER)

INCLUDE = '\n#include "loginserver/own_accounts.h"'

# ── client.cpp: the login itself ──
f = "loginserver/client.cpp"
s = read(f)
s = insert_after(s, '#include "client.h"', INCLUDE, f"{f} include")

# Did the player type "source:Name"?
s = insert_after(
    s,
    "\tauto components = Strings::Split(user, ':');",
    "\n\tconst bool typed_source = components.size() == 2;",
    f"{f} typed source",
)

# A plain name: our own game logins come first.
s = insert_before(
    s,
    "\tauto a = LoginAccountsRepository::GetAccountFromContext(database, c);\n\tif (a.id > 0) {\n\t\tlogin_success = VerifyAndUpdateLoginHash(c, a);",
    "\t// A plain name is looked up in the game logins made on the website first.\n"
    "\t// A name typed as \"source:Name\" only ever means that source.\n"
    "\tbool own_name_exists = false;\n"
    "\tif (!typed_source) {\n"
    "\t\tLoginAccountContext o = c;\n"
    "\t\to.source_loginserver = OwnAccounts::Source();\n"
    "\n"
    "\t\tauto own = LoginAccountsRepository::GetAccountFromContext(database, o);\n"
    "\t\tif (own.id > 0) {\n"
    "\t\t\tif (VerifyAndUpdateLoginHash(o, own)) {\n"
    "\t\t\t\tDoSuccessfulLogin(own);\n"
    "\t\t\t\treturn;\n"
    "\t\t\t}\n"
    "\t\t\town_name_exists = true;\n"
    "\t\t}\n"
    "\t}\n"
    "\n",
    f"{f} own lookup",
)

# A wrong password for a saved eqemu login: ask upstream only when allowed.
s = replace_once(
    s,
    '\t\tif (std::getenv("LSPX") && !login_success && db_loginserver == "eqemu") {\n'
    '\t\t\tLogInfo("LSPX | Attempting login account via [{}]", db_loginserver);',
    '\t\tif (std::getenv("LSPX") && !login_success && db_loginserver == "eqemu" && UpstreamLogin::MayCheckPassword(a.id, user)) {\n'
    '\t\t\tLogInfo("LSPX | Attempting login account via [{}]", db_loginserver);',
    f"{f} upstream password check",
)

# The website may have set a password while upstream was being asked.
s = replace_once(
    s,
    '\t\t\tLogInfo("LSPX | External login account id [{}]", account_id);\n'
    "\t\t\tif (account_id > 0) {\n"
    "\t\t\t\tauto updated_account = LoginAccountsRepository::UpdateAccountPassword(database, a, cred);",
    '\t\t\tLogInfo("LSPX | External login account id [{}]", account_id);\n'
    "\t\t\tif (account_id > 0 && !OwnAccounts::IsPasswordManaged(a.id)) {\n"
    "\t\t\t\tauto updated_account = LoginAccountsRepository::UpdateAccountPassword(database, a, cred);",
    f"{f} upstream password update",
)

# The name is one of our own logins and the password was wrong. Nothing is
# created for it and nobody else is asked about it.
s = insert_before(
    s,
    "\t// if we are here, the account does not exist\n\tm_client_status = cs_creating_account;",
    "\t// The name is a game login made on the website and the password was wrong.\n"
    "\t// A mistyped password for one of our own logins stays on this server: it\n"
    "\t// is not sent upstream. A player who has an upstream account under the\n"
    "\t// same name types \"eqemu:Name\" the first time; after that the plain name\n"
    "\t// finds both.\n"
    "\tif (own_name_exists) {\n"
    "\t\tLogInfo(\"Successful login [false]\");\n"
    "\t\tSendFailedLogin();\n"
    "\t\treturn;\n"
    "\t}\n"
    "\n",
    f"{f} no upstream check for an own name",
)

# A name this server has never seen: ask upstream only when allowed.
s = insert_before(
    s,
    '\t\tLogInfo("LSPX | Attempting login account creation via [{}]", c.source_loginserver);',
    "\t\tif (!UpstreamLogin::MayAsk(c.username)) {\n"
    "\t\t\tSendFailedLogin();\n"
    "\t\t\treturn;\n"
    "\t\t}\n"
    "\n",
    f"{f} upstream account creation",
)

# A successful login no longer writes the password back.
s = replace_once(
    s,
    "\ta.last_ip_address = std::string(inet_ntoa(in));\n\tLoginAccountsRepository::UpdateOne(database, a);",
    "\ta.last_ip_address = std::string(inet_ntoa(in));\n\tOwnAccounts::SaveLoginAddress(a.id, a.last_ip_address);",
    f"{f} login address",
)
write(f, s)

# ── account_management.cpp: the upstream check ──
f = "loginserver/account_management.cpp"
s = read(f)
s = insert_after(s, '#include "account_management.h"', INCLUDE, f"{f} include")

start = "uint64 AccountManagement::CheckExternalLoginserverUserCredentials(LoginAccountContext c)\n{\n"
assert s.count(start) == 1, f"{f}: upstream check not found exactly once"
i = s.find(start)
j = s.find("\nuint64 AccountManagement::HealthCheckUserLogin()", i)
assert j > i, f"{f}: end of the upstream check not found"
body = s[i:j]

body = insert_after(
    body,
    start,
    "\tif (!UpstreamLogin::MayAsk(c.username)) {\n"
    "\t\treturn 0;\n"
    "\t}\n"
    "\n"
    "\t// set when upstream sent a login reply, whatever it said\n"
    "\tbool upstream_answered = false;\n"
    "\n",
    f"{f} gate",
)
body = replace_once(
    body,
    "\t\t\t\t\t\t\t\tret     = (response_error <= 101 ? m_dbid : 0);\n",
    "\t\t\t\t\t\t\t\tupstream_answered = true;\n"
    "\t\t\t\t\t\t\t\tret     = (response_error <= 101 ? m_dbid : 0);\n",
    f"{f} reply",
)
body = replace_once(
    body,
    "\treturn res.get();\n",
    "\tauto upstream_account_id = res.get();\n"
    "\tUpstreamLogin::Report(upstream_answered);\n"
    "\n"
    "\treturn upstream_account_id;\n",
    f"{f} report",
)
s = s[:i] + body + s[j:]
write(f, s)

# ── world_server.cpp: old play reply format ──
f = "loginserver/world_server.cpp"
s = read(f)
s = insert_after(s, '#include "world_server.h"', INCLUDE, f"{f} include")
s = replace_once(
    s,
    "\tClient *c = server.client_manager->GetClient(res->lsaccountid, db_loginserver);\n",
    "\tClient *c = server.client_manager->GetClient(res->lsaccountid, db_loginserver);\n"
    "\tif (!c) {\n"
    "\t\t// This reply does not name the loginserver. Account ids are unique\n"
    "\t\t// across sources, so the same id can only be one of our own logins.\n"
    "\t\tc = server.client_manager->GetClient(res->lsaccountid, OwnAccounts::Source());\n"
    "\t}\n",
    f"{f} old play reply",
)
write(f, s)

# ── main.cpp: say what is configured ──
f = "loginserver/main.cpp"
s = read(f)
s = insert_after(s, '#include "loginserver/login_server.h"', INCLUDE, f"{f} include")
s = insert_after(
    s,
    '\t\tLogInfo("[Config] [Account] LSPX [on]");\n',
    '\t\tLogInfo("[Config] [Account] LSPX upstream switch [{}]", UpstreamLogin::SwitchedOn() ? "on" : "off");\n',
    f"{f} switch",
)
s = insert_before(
    s,
    '\tif (std::getenv("LSPX")) {\n\t\tLogInfo("[Config] [Account] LSPX [on]");',
    '\tLogInfo("[Config] [Account] OwnSource [{}]", OwnAccounts::Source());\n',
    f"{f} own source",
)
write(f, s)

print("own accounts patch applied")

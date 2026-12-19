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
        every 15 seconds, so turning it off needs no restart. Until it has
        been read once, nothing is asked upstream. Once it has been read,
        its last answer stands while the database cannot be asked: no error
        turns a switch that was off back on. (A database the website has not
        migrated at all, with neither the setting's table readable nor the
        password_managed column there, counts as on. A database that has the
        column but will not let this server read the setting does not: the
        switch counts as not read there.)
      - it has not gone silent. After 3 checks in a row without a login
        reply (timeout, no DNS, or a dropped connection) the server stops
        asking for 2 minutes, then lets exactly one check through; each
        further silence doubles the wait, up to 30 minutes. A reply of any
        kind (accepted or refused) clears it. While it waits, a login that
        would have needed login.eqemulator.net is refused at once instead
        of holding every other player up for 1.5 seconds,
      - no more than 3 checks are under way. The 4 worker threads take
        them at once, so a check never waits in line behind others, and one
        thread is always free for the health check, which runs on the same
        threads.
    The web API check used by the website's claim form follows the same rules.

    A check is counted out again however it ends, an exception included, and
    a reply from login.eqemulator.net that is too short or cannot be read is
    treated as no answer instead of being read past its end.

  * A password set on the website (login_accounts.password_managed = 1) is
    the only password of that login. It is never checked against, or replaced
    from, login.eqemulator.net, whoever asks: the game login, the claim form
    or the web API. A database without the column (website not migrated yet)
    behaves as before. A database that cannot say whether the column is
    there counts as "set on the website": a login may be refused for a
    moment, an old password is never put back.

  * Nothing writes a whole login row any more. A successful login writes the
    player's IP address. A new password hash is written on its own, and only
    while the row still holds the hash the login was checked against (and,
    for a password learned from login.eqemulator.net, only while the website
    does not manage it). When that write changes nothing the login is
    refused. The old code wrote the row as it had read it, which could undo
    a password set on the website while the login was in flight.

    Every such write goes through one function (SaveCheckedPassword), which
    never touches a login made on the website or a password set there: the
    password learned from login.eqemulator.net, the replacement of an
    old-style hash at login, and the password update of the web API and the
    command line. POST /v1/account/credentials/update/external, which gave a
    login from login.eqemulator.net any password the caller sent, now
    refuses every request.

    The account update a trusted world may send for a "local" login follows
    the same rule.

  * login.eqemulator.net has to mean the same account as the one saved here:
    when it accepts a name and password under another account id than the
    saved login has, the login is refused.

  * A name is only treated as unknown, and asked about upstream or created,
    when the database says in so many words that it has no such login. A
    lookup that failed is not "unknown". A login just created is read back
    and has to hold the id and the password that were written.

  * A world that answers a play request without naming the loginserver (the
    old reply format) finds the player by account id when the default source
    does not match, so our own logins can enter such a world too.

Log lines the watchdog in scripts/upgrade-agent.js reads are unchanged. New:
  LSPX | Upstream switched [on|off]
  LSPX | Upstream paused for [N] seconds after [M] checks without an answer
  LSPX | Upstream answering again
  LSPX | Not asking upstream for [name] reason [switched off | switch not read yet | paused | one check after the pause is under way | busy | password set on the website]
  LSPX | Login refused for [name] upstream account id [N] is not the saved id [M]
  LSPX | Upstream switch could not be read, it stays [on|off]
  LSPX | Upstream switch cannot be read (...), not asking upstream until it can
  LSPX | Upstream sent a login reply of [N] bytes, not an answer
  LSPX | Upstream check for [name] failed [reason]

The web API gets GET /v1/own_accounts, which says what this build does. The
website reads it before it sets a password on an "eqemu" login.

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
#include "common/repositories/login_accounts_repository.h"
#include "common/strings.h"
#include "loginserver/account_management.h"
#include "loginserver/encryption.h"
#include "loginserver/login_types.h"

#include <chrono>
#include <cstdint>
#include <cstdlib>
#include <mutex>
#include <string>

namespace OwnAccounts {

// What this build does, for the website (GET /v1/own_accounts).
// 2: a password set on the website is kept whatever the database or
//    login.eqemulator.net does.
constexpr int REVISION = 2;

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

// The website's migration adds login_accounts.password_managed. "Absent" is
// only ever the database's own answer, and is asked again once a minute.
// "Unknown" means the database could not say; nothing is remembered then.
enum class Column { Unknown, Absent, Present };

inline Column ManagedColumn()
{
	static std::mutex mutex;
	static Column     state     = Column::Unknown;
	static int64_t    absent_at = 0;

	std::lock_guard<std::mutex> lock(mutex);
	if (state == Column::Present) {
		return state;
	}

	const int64_t now = Now();
	if (state == Column::Absent && now - absent_at < 60) {
		return state;
	}

	auto r = database.QueryDatabase("SHOW COLUMNS FROM login_accounts LIKE 'password_managed'");
	if (!r.Success()) {
		state = Column::Unknown;
		return state;
	}

	state     = r.RowCount() > 0 ? Column::Present : Column::Absent;
	absent_at = now;

	return state;
}

inline const char *ColumnText(Column c)
{
	return c == Column::Present ? "kept" : (c == Column::Absent ? "website not migrated yet" : "database could not be read");
}

// True when the password of this login was set on the website. That password
// is the only one: it is never checked against, or replaced from,
// login.eqemulator.net. When the answer cannot be read it is "yes", so a
// database hiccup can refuse a login but never puts an old password back.
inline bool IsPasswordManaged(uint32_t account_id)
{
	const auto column = ManagedColumn();
	if (column == Column::Unknown) {
		return true;
	}
	if (column == Column::Absent) {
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

// May a name and password be sent to login.eqemulator.net at all? Not when
// the saved "eqemu" login of that name has its password set on the website,
// and not when the database cannot say. Every upstream check passes here,
// whoever asked for it.
inline bool MayBeCheckedUpstream(const std::string &username)
{
	const auto column = ManagedColumn();
	if (column == Column::Unknown) {
		return false;
	}
	if (column == Column::Absent) {
		return true;
	}

	auto r = database.QueryDatabase(
		fmt::format(
			"SELECT COUNT(*) FROM login_accounts WHERE account_name = '{}' AND source_loginserver = 'eqemu' AND password_managed <> 0",
			Strings::Escape(username)
		)
	);
	if (!r.Success() || r.RowCount() != 1) {
		return false;
	}

	auto row = r.begin();

	return row[0] && std::atoi(row[0]) == 0;
}

// True only when the database answers, and the answer is that it has no login
// of this name under that source (for a plain name: nor one of our own). A
// lookup that failed looks the same as "not found" to the caller, so this is
// asked before a name is treated as new.
inline bool ConfirmNoLogin(const std::string &username, const std::string &source, bool also_own)
{
	std::string sources = fmt::format("'{}'", Strings::Escape(source));
	if (also_own) {
		sources += fmt::format(", '{}'", Strings::Escape(Source()));
	}

	auto r = database.QueryDatabase(
		fmt::format(
			"SELECT COUNT(*) FROM login_accounts WHERE account_name = '{}' AND source_loginserver IN ({})",
			Strings::Escape(username),
			sources
		)
	);
	if (!r.Success() || r.RowCount() != 1) {
		return false;
	}

	auto row = r.begin();

	return row[0] && std::atoi(row[0]) == 0;
}

// The one way this server replaces a stored password by itself: with a
// password that has just been checked (by login.eqemulator.net, against an
// older kind of hash of the same password, or by whoever holds a write token
// for the web API or runs the command line). One statement, and it changes
// the row only while it is still the row that was read: same login, same old
// hash. It never changes a login made on the website or a password set
// there, whether that was so when the row was read or happened since. When
// the database cannot say whether a password was set on the website, nothing
// is written. `only_source` narrows it to logins of one source. Returns an
// empty login when nothing was written.
inline LoginAccountsRepository::LoginAccounts SaveCheckedPassword(
	LoginAccountsRepository::LoginAccounts a,
	const std::string &password,
	const std::string &only_source = ""
)
{
	const auto column = ManagedColumn();
	if (column == Column::Unknown) {
		return LoginAccountsRepository::NewEntity();
	}

	LoginAccountContext c;
	c.username = a.account_name;
	c.password = password;
	auto e = EncryptPasswordFromContext(c);

	auto r = database.QueryDatabase(
		fmt::format(
			"UPDATE login_accounts SET account_password = '{}', updated_at = NOW() "
			"WHERE id = {} AND account_name = '{}' AND account_password = '{}' AND source_loginserver <> '{}'{}{}",
			Strings::Escape(e.password),
			a.id,
			Strings::Escape(a.account_name),
			Strings::Escape(a.account_password),
			Strings::Escape(Source()),
			only_source.empty() ? "" : fmt::format(" AND source_loginserver = '{}'", Strings::Escape(only_source)),
			column == Column::Present ? " AND password_managed = 0" : ""
		)
	);
	if (!r.Success() || r.RowsAffected() == 0) {
		return LoginAccountsRepository::NewEntity();
	}

	a.account_password = e.password;

	return a;
}

// login.eqemulator.net accepted this password for a saved "eqemu" login whose
// saved hash did not match: keep the new hash, under the rules above. The
// caller refuses the login when nothing was written.
inline LoginAccountsRepository::LoginAccounts SaveUpstreamPassword(
	LoginAccountsRepository::LoginAccounts a,
	const std::string &password
)
{
	return SaveCheckedPassword(a, password, "eqemu");
}

// A trusted world may update a "local" login it shares with this server
// (ServerOP_LSAccountUpdate). The three fields it sends are written, not the
// whole row, and never over a password set on the website.
inline void SaveWorldAccountUpdate(uint32_t account_id, const std::string &email, const std::string &password)
{
	const auto column = ManagedColumn();
	if (column == Column::Unknown) {
		return;
	}

	database.QueryDatabase(
		fmt::format(
			"UPDATE login_accounts SET account_email = '{}', account_password = '{}', last_ip_address = '0.0.0.0', updated_at = NOW() "
			"WHERE id = {} AND source_loginserver = 'local'{}",
			Strings::Escape(email),
			Strings::Escape(password),
			account_id,
			column == Column::Present ? " AND password_managed = 0" : ""
		)
	);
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

constexpr int     SILENT_LIMIT    = 3;    // checks in a row without an answer
constexpr int64_t FIRST_PAUSE     = 120;  // seconds
constexpr int64_t LONGEST_PAUSE   = 1800;
constexpr int64_t SWITCH_REFRESH  = 15;
constexpr int64_t SWITCH_UNREAD   = 2;    // look again this soon while it has never been read
constexpr int64_t SWITCH_NO_TABLE = 60;
// The task runner has 4 worker threads, and the health check runs on it too:
// one of them is always left for it.
constexpr int     MOST_AT_ONCE    = 3;

struct State {
	std::mutex mutex;
	bool       switched_on    = true;
	bool       switch_known   = false;  // there is a value to go by
	bool       switch_read    = false;  // and it is what the table itself last said
	bool       switch_tried   = false;
	std::string switch_note;            // the last thing logged about a failed read
	int64_t    switch_next_at = 0;
	int        silent_in_row  = 0;
	int64_t    pause_seconds  = 0;
	int64_t    paused_until   = 0;
	bool       probe_running  = false;  // the one check let through after a pause
	int        running        = 0;      // checks under way
};

inline State &Get()
{
	static State s;
	return s;
}

// The website keeps the switch in platform_config (upstream_login = on | off).
// No row means on.
//
// Once the table has answered, its last answer stands until it answers
// again: no error of any kind turns a switch that was read as off back on.
// Before the first answer the switch counts as off. There is one exception,
// and it needs both halves every time it is used: the table cannot be read
// because it is not there or this server may not read it (1146, 1142), and
// login_accounts has no password_managed column either. That is a database
// the website's migrations have not reached at all, where nobody can have
// turned the switch off, so it is on, as it was before this patch. A missing
// right on a database that has been migrated is not that: the switch may well
// be off there, and it counts as not read.
inline bool SwitchedOn()
{
	auto &s = Get();
	std::lock_guard<std::mutex> lock(s.mutex);

	const int64_t now = OwnAccounts::Now();
	if (s.switch_tried && now < s.switch_next_at) {
		return s.switch_known && s.switched_on;
	}
	s.switch_tried = true;

	auto r = database.QueryDatabase(
		"SELECT config_value FROM platform_config WHERE config_key = 'upstream_login' LIMIT 1"
	);
	if (!r.Success()) {
		const bool no_table = r.ErrorNumber() == 1142 || r.ErrorNumber() == 1146;

		std::string note;
		if (s.switch_read) {
			// What the table last said stands.
			note             = fmt::format("could not be read, it stays [{}]", s.switched_on ? "on" : "off");
			s.switch_next_at = now + SWITCH_REFRESH;
		}
		else if (no_table && OwnAccounts::ManagedColumn() == OwnAccounts::Column::Absent) {
			note             = "has no setting to read (website not migrated yet), it is [on]";
			s.switch_known   = true;
			s.switched_on    = true;
			s.switch_next_at = now + SWITCH_NO_TABLE;
		}
		else {
			note = no_table
				? "cannot be read (this server's database user has no SELECT on platform_config, see migration 017), not asking upstream until it can"
				: "could not be read, not asking upstream until it can";
			s.switch_known   = false;
			s.switch_next_at = now + SWITCH_UNREAD;
		}
		if (note != s.switch_note) {
			LogWarning("LSPX | Upstream switch {}", note);
			s.switch_note = note;
		}

		return s.switch_known && s.switched_on;
	}
	s.switch_next_at = now + SWITCH_REFRESH;
	s.switch_note.clear();

	bool on = true;
	if (r.RowCount() > 0) {
		auto row = r.begin();
		on = !(row[0] && std::string(row[0]) == "off");
	}
	if (!s.switch_read || on != s.switched_on) {
		LogInfo("LSPX | Upstream switched [{}]", on ? "on" : "off");
	}
	s.switched_on  = on;
	s.switch_known = true;
	s.switch_read  = true;

	return on;
}

// For the log: on, off, or not read yet.
inline std::string SwitchText()
{
	const bool on = SwitchedOn();

	auto &s = Get();
	std::lock_guard<std::mutex> lock(s.mutex);

	return on ? "on" : (s.switch_known ? "off" : "not read yet, off until it is");
}

// Why upstream is not asked right now; empty when it may be. With `reserve`
// the caller is about to ask and has to call Report() when it is done.
inline std::string Refusal(bool reserve)
{
	if (!std::getenv("LSPX")) {
		return "LSPX not set";
	}
	if (!SwitchedOn()) {
		auto &k = Get();
		std::lock_guard<std::mutex> lock(k.mutex);
		return k.switch_known ? "switched off" : "switch not read yet";
	}

	auto &s = Get();
	std::lock_guard<std::mutex> lock(s.mutex);

	const int64_t left = s.paused_until - OwnAccounts::Now();
	if (left > 0) {
		return fmt::format("paused, {} seconds left", left);
	}
	// The pause is over but upstream has not answered since: one check goes
	// out, and the others wait for what it finds.
	if (s.pause_seconds > 0 && s.probe_running) {
		return "one check after the pause is under way";
	}
	if (s.running >= MOST_AT_ONCE) {
		return "busy";
	}

	if (reserve) {
		s.running++;
		if (s.pause_seconds > 0) {
			s.probe_running = true;
		}
	}

	return "";
}

// May login.eqemulator.net be asked about this name right now? Asked before
// a login goes any further; the check itself passes Begin().
inline bool MayAsk(const std::string &username)
{
	const std::string why = Refusal(false);
	if (why.empty()) {
		return true;
	}
	if (why != "LSPX not set") {
		LogInfo("LSPX | Not asking upstream for [{}] reason [{}]", username, why);
	}

	return false;
}

// The start of a check that is really sent. True means go, and Report() must
// follow exactly once: the caller makes an Attempt right away, which does that.
inline bool Begin(const std::string &username)
{
	const std::string why = Refusal(true);
	if (why.empty()) {
		return true;
	}
	if (why != "LSPX not set") {
		LogInfo("LSPX | Not asking upstream for [{}] reason [{}]", username, why);
	}

	return false;
}

// Called after every check that passed Begin().
inline void Report(bool answered)
{
	auto &s = Get();
	std::lock_guard<std::mutex> lock(s.mutex);

	if (s.running > 0) {
		s.running--;
	}
	s.probe_running = false;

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
	// A check that was already on its way when the pause began.
	if (s.paused_until > OwnAccounts::Now()) {
		return;
	}

	// Silent again on the one check tried after a pause: wait twice as long.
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

// One check that passed Begin(). Report() follows exactly once, when the
// check is over, however it ends: a normal return, an early one, or an
// exception on the way. Without it a check that ended badly stayed counted
// as under way for good, and a few of those stopped every later check.
class Attempt {
public:
	Attempt() = default;
	Attempt(const Attempt &) = delete;
	Attempt &operator=(const Attempt &) = delete;

	~Attempt()
	{
		try {
			Report(answered);
		}
		catch (...) {
		}
	}

	// upstream sent a login reply that could be read, whatever it said
	bool answered = false;
};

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

# Upstream accepted the password. It has to mean the login saved here, and the
# new hash is written only while the row is still the one that was checked:
# the website may have set a password while upstream was being asked.
s = replace_once(
    s,
    '\t\t\tLogInfo("LSPX | External login account id [{}]", account_id);\n'
    "\t\t\tif (account_id > 0) {\n"
    "\t\t\t\tauto updated_account = LoginAccountsRepository::UpdateAccountPassword(database, a, cred);",
    '\t\t\tLogInfo("LSPX | External login account id [{}]", account_id);\n'
    "\t\t\tif (account_id > 0 && account_id != (uint32) a.id) {\n"
    "\t\t\t\t// Upstream knows this name as another account than the one saved\n"
    "\t\t\t\t// here. Letting it in would hand over that login's characters.\n"
    '\t\t\t\tLogError("LSPX | Login refused for [{}] upstream account id [{}] is not the saved id [{}]", user, account_id, a.id);\n'
    "\t\t\t\tSendFailedLogin();\n"
    "\t\t\t\treturn;\n"
    "\t\t\t}\n"
    "\t\t\tif (account_id > 0) {\n"
    "\t\t\t\tauto updated_account = OwnAccounts::SaveUpstreamPassword(a, cred);",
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
    "\n"
    "\t// \"Not found\" above is also what a lookup that failed looks like. Before\n"
    "\t// the name is asked about upstream or a login is created for it, the\n"
    "\t// database has to say that it has no such login.\n"
    "\tif (!OwnAccounts::ConfirmNoLogin(c.username, c.source_loginserver, !typed_source)) {\n"
    "\t\tLogWarning(\"Login [{}] source [{}] could not be confirmed as unknown, login refused\", c.username, c.source_loginserver);\n"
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

# An old kind of hash matched and is replaced by a current one. That write
# said nothing when it changed no row (the login got another password while
# this one was being checked), and the login went through all the same.
s = replace_once(
    s,
    "\t\tLoginAccountsRepository::UpdateAccountPassword(database, a, c.password);\n"
    "\n"
    "\t\treturn true;\n",
    "\t\t// Only while the row is still the one that was checked, and never over\n"
    "\t\t// a password set on the website. If nothing was written, the login is\n"
    "\t\t// not the one this password was checked against any more.\n"
    "\t\tif (!OwnAccounts::SaveCheckedPassword(a, c.password).id) {\n"
    "\t\t\tLogWarning(\n"
    '\t\t\t\t"Login [{}] loginserver [{}] changed while its password was being checked, login refused",\n'
    "\t\t\t\tc.username,\n"
    "\t\t\t\tc.source_loginserver\n"
    "\t\t\t);\n"
    "\n"
    "\t\t\treturn false;\n"
    "\t\t}\n"
    "\n"
    "\t\treturn true;\n",
    f"{f} old hash upgrade",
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
    "\t// Every upstream check comes through here: the game login, the claim\n"
    "\t// form and the web API. A login whose password was set on the website is\n"
    "\t// never one of them.\n"
    "\tif (!OwnAccounts::MayBeCheckedUpstream(c.username)) {\n"
    '\t\tLogInfo("LSPX | Not asking upstream for [{}] reason [password set on the website]", c.username);\n'
    "\t\treturn 0;\n"
    "\t}\n"
    "\tif (!UpstreamLogin::Begin(c.username)) {\n"
    "\t\treturn 0;\n"
    "\t}\n"
    "\n"
    "\t// Begin() counted this check in. The count is given back when this\n"
    "\t// function is left, whichever way that is.\n"
    "\tUpstreamLogin::Attempt attempt;\n"
    "\t// set when upstream sent a login reply that could be read, whatever it said\n"
    "\tbool &upstream_answered = attempt.answered;\n"
    "\n",
    f"{f} gate",
)

# The name lookup answers on this worker's event loop, which outlives one
# check: an answer that comes after the 1.5 seconds used to run with what was
# left of that check's stack. It now carries its own copy of the port and a
# flag that says whether the check is still there.
body = replace_once(
    body,
    "\t\t\tbool   running = true;\n\t\t\tuint32 ret     = 0;\n",
    "\t\t\tbool   running = true;\n\t\t\tuint32 ret     = 0;\n"
    "\t\t\tauto   attempt_alive = std::make_shared<bool>(true);\n"
    "\t\t\t// cleared when this check is over, however it ends\n"
    "\t\t\tstruct AttemptOver {\n"
    "\t\t\t\tstd::shared_ptr<bool> alive;\n"
    "\t\t\t\t~AttemptOver() { *alive = false; }\n"
    "\t\t\t} attempt_over{attempt_alive};\n",
    f"{f} attempt flag",
)
body = replace_once(
    body,
    "\t\t\t\t\taddress, port, false, [&](const std::string &addr) {\n"
    "\t\t\t\t\t\tif (addr.empty()) {\n"
    "\t\t\t\t\t\t\tret     = 0;\n"
    "\t\t\t\t\t\t\trunning = false;\n"
    "\t\t\t\t\t\t}\n"
    "\n"
    "\t\t\t\t\t\tmgr.Connect(addr, port);\n",
    "\t\t\t\t\taddress, port, false, [&, port, attempt_alive](const std::string &addr) {\n"
    "\t\t\t\t\t\tif (!*attempt_alive) {\n"
    "\t\t\t\t\t\t\treturn;\n"
    "\t\t\t\t\t\t}\n"
    "\t\t\t\t\t\tif (addr.empty()) {\n"
    "\t\t\t\t\t\t\tret     = 0;\n"
    "\t\t\t\t\t\t\trunning = false;\n"
    "\t\t\t\t\t\t\treturn;\n"
    "\t\t\t\t\t\t}\n"
    "\n"
    "\t\t\t\t\t\tmgr.Connect(addr, port);\n",
    f"{f} name lookup",
)
# What login.eqemulator.net sends is read with care: a reply too short to
# hold an answer used to be read past its end, and anything thrown while a
# packet is handled stays inside the handler instead of leaving through the
# event loop.
body = replace_once(
    body,
    "\t\t\t\t[&](std::shared_ptr<EQ::Net::ReliableStreamConnection> conn, const EQ::Net::Packet &p) {\n"
    "\t\t\t\t\tauto opcode = p.GetUInt16(0);\n"
    "\t\t\t\t\tswitch (opcode) {\n",
    "\t\t\t\t[&](std::shared_ptr<EQ::Net::ReliableStreamConnection> conn, const EQ::Net::Packet &p) {\n"
    "\t\t\t\t\ttry {\n"
    "\t\t\t\t\tauto opcode = p.GetUInt16(0);\n"
    "\t\t\t\t\tswitch (opcode) {\n",
    f"{f} packet handler start",
)
body = replace_once(
    body,
    "\t\t\t\t\t\tcase 0x0018: {\n"
    "\t\t\t\t\t\t\tauto encrypt_size = p.Length() - 12;\n",
    "\t\t\t\t\t\tcase 0x0018: {\n"
    "\t\t\t\t\t\t\t// 12 bytes of header, then at least two cipher blocks: the\n"
    "\t\t\t\t\t\t\t// account id sits at offset 8 of what they hold.\n"
    "\t\t\t\t\t\t\tif (p.Length() < 12 + 16) {\n"
    '\t\t\t\t\t\t\t\tLogWarning("LSPX | Upstream sent a login reply of [{}] bytes, not an answer", p.Length());\n'
    "\t\t\t\t\t\t\t\tret     = 0;\n"
    "\t\t\t\t\t\t\t\trunning = false;\n"
    "\t\t\t\t\t\t\t\tbreak;\n"
    "\t\t\t\t\t\t\t}\n"
    "\n"
    "\t\t\t\t\t\t\tauto encrypt_size = p.Length() - 12;\n",
    f"{f} reply length",
)
body = replace_once(
    body,
    "\t\t\t\t\t\t\tbreak;\n"
    "\t\t\t\t\t\t}\n"
    "\t\t\t\t\t}\n"
    "\t\t\t\t}\n"
    "\t\t\t);\n"
    "\n"
    "\t\t\tauto s = Strings::Split(server.options.GetEQEmuLoginServerAddress(), ':');\n",
    "\t\t\t\t\t\t\tbreak;\n"
    "\t\t\t\t\t\t}\n"
    "\t\t\t\t\t}\n"
    "\t\t\t\t\t}\n"
    "\t\t\t\t\tcatch (const std::exception &e) {\n"
    '\t\t\t\t\t\tLogWarning("LSPX | Upstream sent something that could not be read [{}], not an answer", e.what());\n'
    "\t\t\t\t\t\tret     = 0;\n"
    "\t\t\t\t\t\trunning = false;\n"
    "\t\t\t\t\t}\n"
    "\t\t\t\t}\n"
    "\t\t\t);\n"
    "\n"
    "\t\t\tauto s = Strings::Split(server.options.GetEQEmuLoginServerAddress(), ':');\n",
    f"{f} packet handler end",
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
    "\t// Whatever went wrong on the worker comes out here. It is not a login,\n"
    "\t// and it does not go further up: `attempt` reports the check as over.\n"
    "\tuint64 upstream_account_id = 0;\n"
    "\ttry {\n"
    "\t\tupstream_account_id = res.get();\n"
    "\t}\n"
    "\tcatch (const std::exception &e) {\n"
    '\t\tLogError("LSPX | Upstream check for [{}] failed [{}]", c.username, e.what());\n'
    "\t\tupstream_account_id = 0;\n"
    "\t}\n"
    "\tcatch (...) {\n"
    '\t\tLogError("LSPX | Upstream check for [{}] failed", c.username);\n'
    "\t\tupstream_account_id = 0;\n"
    "\t}\n"
    "\n"
    "\treturn upstream_account_id;\n",
    f"{f} report",
)
s = s[:i] + body + s[j:]

# The password update of the web API and the command line said "updated"
# whatever happened, and wrote over any password, one set on the website
# included.
s = replace_once(
    s,
    "\tLoginAccountsRepository::UpdateAccountPassword(database, a, c.password);\n",
    "\t// A login made on the website, and any password set there, is changed on\n"
    "\t// the website only. Said here for the log; the write below refuses the\n"
    "\t// same by itself, in its own statement.\n"
    "\tif (OwnAccounts::IsPasswordManaged(a.id)) {\n"
    "\t\tLogError(\n"
    '\t\t\t"account [{}] source_loginserver [{}] password not updated, it is set on the website",\n'
    "\t\t\tc.username,\n"
    "\t\t\tc.source_loginserver\n"
    "\t\t);\n"
    "\n"
    "\t\treturn false;\n"
    "\t}\n"
    "\n"
    "\tif (!OwnAccounts::SaveCheckedPassword(a, c.password).id) {\n"
    "\t\tLogError(\n"
    '\t\t\t"account [{}] source_loginserver [{}] password not updated, the login changed in the meantime or its password is set on the website",\n'
    "\t\t\tc.username,\n"
    "\t\t\tc.source_loginserver\n"
    "\t\t);\n"
    "\n"
    "\t\treturn false;\n"
    "\t}\n",
    f"{f} password update guard",
)
write(f, s)

# ── login_accounts_repository.h: no whole-row writes, no unchecked creation ──
f = "common/repositories/login_accounts_repository.h"
s = read(f)
s = replace_once(
    s,
    "\t\tauto e = EncryptPasswordFromContext(c);\n"
    "\t\ta.account_password = e.password;\n"
    "\n"
    "\t\tint success = LoginAccountsRepository::UpdateOne(db, a);\n"
    "\n"
    "\t\treturn success ? a : NewEntity();\n",
    "\t\tauto e = EncryptPasswordFromContext(c);\n"
    "\n"
    "\t\t// The password and nothing else, and only while the row still holds\n"
    "\t\t// the hash the caller read. Writing the whole row back could undo a\n"
    "\t\t// password set on the website in the meantime.\n"
    "\t\tauto results = db.QueryDatabase(\n"
    "\t\t\tfmt::format(\n"
    "\t\t\t\t\"UPDATE login_accounts SET account_password = '{}', updated_at = NOW() \"\n"
    "\t\t\t\t\"WHERE id = {} AND account_name = '{}' AND account_password = '{}'\",\n"
    "\t\t\t\tStrings::Escape(e.password),\n"
    "\t\t\t\ta.id,\n"
    "\t\t\t\tStrings::Escape(a.account_name),\n"
    "\t\t\t\tStrings::Escape(a.account_password)\n"
    "\t\t\t)\n"
    "\t\t);\n"
    "\t\tif (!results.Success() || results.RowsAffected() == 0) {\n"
    "\t\t\treturn NewEntity();\n"
    "\t\t}\n"
    "\n"
    "\t\ta.account_password = e.password;\n"
    "\n"
    "\t\treturn a;\n",
    f"{f} password write",
)
s = replace_once(
    s,
    "\t\tLoginAccountsRepository::InsertOne(db, a);\n"
    "\n"
    "\t\treturn GetAccountFromContext(db, c).id > 0 ? a : NewEntity();\n",
    "\t\tif (a.id <= 0) {\n"
    "\t\t\t// no free id could be read: an id of 0 would be numbered by the table\n"
    "\t\t\treturn NewEntity();\n"
    "\t\t}\n"
    "\t\tLoginAccountsRepository::InsertOne(db, a);\n"
    "\n"
    "\t\t// Read it back: the row has to be the one just written, with this id\n"
    "\t\t// and this password. A login that was already there is not ours to\n"
    "\t\t// hand out.\n"
    "\t\tc.login_account_id = a.id;\n"
    "\t\tauto stored = GetAccountFromContext(db, c);\n"
    "\n"
    "\t\treturn stored.id == a.id && stored.account_password == a.account_password ? a : NewEntity();\n",
    f"{f} creation read back",
)
write(f, s)

# ── loginserver_webserver.cpp: what this build does ──
f = "loginserver/loginserver_webserver.cpp"
s = read(f)
s = insert_after(s, '#include "loginserver/login_server.h"', INCLUDE, f"{f} include")

# POST /v1/account/credentials/update/external gave a login that came from
# login.eqemulator.net whatever password the caller sent. Such a login has
# the password that is checked there, or the one its owner set on the
# website; this server changes neither on request. The route stays, so a
# caller gets an answer, and the answer is no.
route = (
    '\t\t\t"/v1/account/credentials/update/external", [](const httplib::Request &request, httplib::Response &res) {\n'
    "\t\t\t\tif (!LoginserverWebserver::TokenManager::AuthCanWrite(request, res)) {\n"
    "\t\t\t\t\treturn;\n"
    "\t\t\t\t}\n"
)
assert s.count(route) == 1, f"{f}: update/external route not found exactly once"
i = s.find(route) + len(route)
j = s.find("\t\t\t}\n\t\t);\n", i)
assert j > i, f"{f}: end of the update/external route not found"
assert s[i:j].count("AccountManagement::UpdateLoginserverUserCredentials(c)") == 1, f"{f}: update/external route is not what it was"
s = (
    s[:i]
    + "\n"
    "\t\t\t\tJson::Value response;\n"
    "\t\t\t\tres.status = HTTP_RESPONSE_BAD_REQUEST;\n"
    '\t\t\t\tresponse["error"] = "Not available: the password of a login from another login server is not changed here";\n'
    "\t\t\t\tLoginserverWebserver::SendResponse(response, res);\n"
    + s[j:]
)
s = insert_before(
    s,
    '\t\tapi.Post(\n\t\t\t"/v1/account/credentials/validate/external"',
    "\t\t// The website asks this before it sets a password on a login that used\n"
    "\t\t// to be checked with login.eqemulator.net.\n"
    "\t\tapi.Get(\n"
    '\t\t\t"/v1/own_accounts", [](const httplib::Request &request, httplib::Response &res) {\n'
    "\t\t\t\tif (!LoginserverWebserver::TokenManager::AuthCanRead(request, res)) {\n"
    "\t\t\t\t\treturn;\n"
    "\t\t\t\t}\n"
    "\n"
    "\t\t\t\tJson::Value response;\n"
    '\t\t\t\tresponse["revision"]          = OwnAccounts::REVISION;\n'
    '\t\t\t\tresponse["own_source"]        = OwnAccounts::Source();\n'
    '\t\t\t\tresponse["managed_passwords"] = OwnAccounts::ManagedColumn() == OwnAccounts::Column::Present;\n'
    "\n"
    "\t\t\t\tLoginserverWebserver::SendResponse(response, res);\n"
    "\t\t\t}\n"
    "\t\t);\n"
    "\n",
    f"{f} own accounts route",
)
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
s = replace_once(
    s,
    "\t\t\ta.account_email    = r->user_email;\n"
    "\t\t\ta.account_password = r->user_account_password;\n"
    '\t\t\ta.last_ip_address  = "0.0.0.0";\n'
    "\t\t\tLoginAccountsRepository::UpdateOne(database, a);\n",
    "\t\t\tOwnAccounts::SaveWorldAccountUpdate(a.id, r->user_email, r->user_account_password);\n",
    f"{f} account update from a trusted world",
)
write(f, s)

# ── main.cpp: say what is configured ──
f = "loginserver/main.cpp"
s = read(f)
s = insert_after(s, '#include "loginserver/login_server.h"', INCLUDE, f"{f} include")
s = insert_after(
    s,
    '\t\tLogInfo("[Config] [Account] LSPX [on]");\n',
    '\t\tLogInfo("[Config] [Account] LSPX upstream switch [{}]", UpstreamLogin::SwitchText());\n',
    f"{f} switch",
)
s = insert_before(
    s,
    '\tif (std::getenv("LSPX")) {\n\t\tLogInfo("[Config] [Account] LSPX [on]");',
    '\tLogInfo("[Config] [Account] OwnSource [{}]", OwnAccounts::Source());\n'
    '\tLogInfo("[Config] [Account] Passwords set on the website [{}]", OwnAccounts::ColumnText(OwnAccounts::ManagedColumn()));\n',
    f"{f} own source",
)
write(f, s)

print("own accounts patch applied")

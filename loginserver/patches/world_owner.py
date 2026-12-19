#!/usr/bin/env python3
"""A world's owner is set when the world is registered, not each time it connects.

Upstream writes the whole login_world_servers row back on every connection,
and the Dockerfile used to put the connection's world server account into
that row first. The account is 0 unless the world sent credentials that
checked out. So a registered world that reconnected without credentials had
its owner cleared, and one that connected with another account's credentials
was handed to that account. The row written back was also the row as read at
the start of the connection, so a setting changed on the website in between
(trust, list type, description) was put back to its old value.

Now a connection updates when and from where the world last connected, in a
statement that names those two columns. The owner is written in one case
only: the world has no owner yet and the connection proved a world server
account. That is how an operator ties a world that registered by itself to
their account. The statement checks it itself (login_server_admin_id = 0),
so an owner on record is never cleared and never replaced from here. Moving a
world to another account is done on the website by an admin.

A world registered on this connection gets its owner in the INSERT, as
before.

A world that has an owner is not listed for a connection that proved a
different world server account: that is somebody else's server using the
name. It is refused (refused_world_connections.py: not listed, gives up
the name, closed after a pause) and logged with both account ids. A connection without
credentials is still listed, as it is today, so worlds that never set up a
login keep working.

Usage: world_owner.py <EQEmu source root>
"""
import sys

root = sys.argv[1].rstrip("/") if len(sys.argv) > 1 else "/build/source"
path = f"{root}/loginserver/world_server.cpp"
s = open(path).read()

assert "world.login_server_admin_id = c.admin_id;" not in s, \
    "the owner is still assigned on every connection (old Dockerfile step?)"
assert s.count("w.login_server_admin_id     = c.admin_id;") == 1, \
    "owner of a newly registered world not set exactly once"

old = '''	// Update the last login date and IP address
	world.last_login_date = std::time(nullptr);
	world.last_ip_address = m_remote_ip_address;
	LoginWorldServersRepository::UpdateOne(database, world);
'''
new = '''	// Update the last login date and IP address, and nothing else. The row
	// is not written back as a whole: what the website changed on it while
	// this connection was being set up stays as the website left it.
	database.QueryDatabase(
		fmt::format(
			"UPDATE login_world_servers SET last_login_date = NOW(), last_ip_address = '{}' WHERE id = {}",
			Strings::Escape(m_remote_ip_address),
			world.id
		)
	);

	// The owner is set when a world is registered. After that it is written
	// in one case only: the world has no owner and this connection proved a
	// world server account. The statement checks that itself, so an owner on
	// record is never cleared and never replaced from here.
	// (A different owner was refused above.)
	if (c.admin_id != 0 && world.login_server_admin_id != c.admin_id) {
		if (world.login_server_admin_id == 0) {
			auto owner_result = database.QueryDatabase(
				fmt::format(
					"UPDATE login_world_servers SET login_server_admin_id = {} WHERE id = {} AND login_server_admin_id = 0",
					c.admin_id,
					world.id
				)
			);
			if (owner_result.Success() && owner_result.RowsAffected() > 0) {
				LogInfo(
					"World [{}] id [{}] had no owner, it now belongs to world server account id [{}]",
					world.short_name,
					world.id,
					c.admin_id
				);
			}
			else {
				LogWarning(
					"World [{}] id [{}] had no owner when it connected, but world server account id [{}] was not recorded as its owner | the row changed in the meantime or the write failed",
					world.short_name,
					world.id,
					c.admin_id
				);
			}
		}
	}
'''
assert s.count(old) == 1, "last-login update not found exactly once"
s = s.replace(old, new)

lookup = "	auto world = LoginWorldServersRepository::GetFromWorldContext(database, c);\n"
refuse = lookup + '''
	// A world that has an owner is not listed for a connection that proved a
	// different world server account. A connection without credentials is
	// still listed, as before.
	if (world.id && world.login_server_admin_id != 0 && c.admin_id != 0 &&
		world.login_server_admin_id != c.admin_id) {
		LogError(
			"World [{}] id [{}] belongs to world server account id [{}] and a connection from [{}] signed in with account id [{}] | refused, not listed",
			world.short_name,
			world.id,
			world.login_server_admin_id,
			m_connection->Handle()->RemoteIP(),
			c.admin_id
		);
		RefuseConnection();
		return;
	}
'''
assert s.count(lookup) == 1, "world lookup not found exactly once"
s = s.replace(lookup, refuse)
assert "LoginWorldServersRepository::UpdateOne" not in s, "a whole-row write of a world is left"
open(path, "w").write(s)

# The API's server list (read by the website and passed to the other nodes)
# shows the same worlds as the in-game list: a connection that was refused,
# here or by the duplicate-name check, is not one of them.
api_path = f"{root}/loginserver/loginserver_webserver.cpp"
a = open(api_path).read()
api_old = """				for (const auto &s: server.server_manager->GetWorldServers()) {
					Json::Value row;
					row["server_long_name"]    = s->GetServerLongName();"""
api_new = """				for (const auto &s: server.server_manager->GetWorldServers()) {
					if (!s->IsAuthorizedToList()) {
						continue;
					}
					Json::Value row;
					row["server_long_name"]    = s->GetServerLongName();"""
assert a.count(api_old) == 1, "API server list loop not found exactly once"
a = a.replace(api_old, api_new)
open(api_path, "w").write(a)
print("world owner patch applied")

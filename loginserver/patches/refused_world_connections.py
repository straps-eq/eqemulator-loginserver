#!/usr/bin/env python3
"""A world connection that is refused is closed, after a pause.

Two checks refuse a world connection: the duplicate-name check (a world of
that name is connected and the new connection proved neither its address nor
its own world server account) and the owner check (the world has an owner
and the connection proved a different world server account). Until now a
refused connection was left open: still counted under the name it asked
for, and still authorized to list if it had proved any account. So it could
be listed next to the real world, keep the real world out of the duplicate
check, and hide the real world's listing from another node.

Now a refused connection gives up the name, is not authorized to list, and
is closed 30 seconds later. A world server reconnects by itself when its
connection closes, so a real world that was refused because its old,
half-open connection was still registered here is let in on a later try,
once that connection is gone (see tcp_keepalive.cpp for how long that
takes). The pause keeps a refused server from reconnecting ten times a
second.

A world connected here that is not listed here no longer hides the same
world's listing from another node.

Usage: refused_world_connections.py <EQEmu source root>
"""
import sys

root = sys.argv[1].rstrip("/") if len(sys.argv) > 1 else "/build/source"

h_path = f"{root}/loginserver/world_server.h"
h = open(h_path).read()
inc_old = '#include "common/net/servertalk_server_connection.h"\n'
inc_new = inc_old + '#include "common/event/timer.h"\n'
assert h.count(inc_old) == 1, "servertalk include not found exactly once"
h = h.replace(inc_old, inc_new)
decl_old = "\tstatic void FormatWorldServerName(char *name, int8 server_list_type);\n};"
decl_new = """\tstatic void FormatWorldServerName(char *name, int8 server_list_type);

public:
\t// Give up the name, stop being listed and close the connection after a pause.
\tvoid RefuseConnection();

private:
\tstd::unique_ptr<EQ::Timer> m_refused_close_timer;
};"""
assert h.count(decl_old) == 1, "end of WorldServer class not found exactly once"
h = h.replace(decl_old, decl_new)
open(h_path, "w").write(h)

c_path = f"{root}/loginserver/world_server.cpp"
c = open(c_path).read()
assert c.count("RefuseConnection();") == 2, \
    "expected the duplicate check and the owner check to call RefuseConnection()"
assert "void WorldServer::RefuseConnection()" not in c, "RefuseConnection already defined"
c = c.rstrip("\n") + """

void WorldServer::RefuseConnection()
{
\tconstexpr uint64_t refused_close_delay_ms = 30000;

\tm_is_server_authorized_to_list = false;
\tm_server_long_name.clear();
\tm_server_short_name.clear();

\t// The timer belongs to this object, so it is gone with it if the
\t// connection closes first.
\tauto connection = m_connection;
\tm_refused_close_timer = std::make_unique<EQ::Timer>(
\t\trefused_close_delay_ms, false, [connection](EQ::Timer *) {
\t\t\tconnection->Handle()->Disconnect();
\t\t}
\t);
}
"""
open(c_path, "w").write(c)

# A world connected here hides the same world's listing from another node
# only when it is itself listed here.
m_path = f"{root}/loginserver/world_server_manager.cpp"
m = open(m_path).read()
dedupe_old = "return ws->GetServerShortName() == fs.short_name;"
dedupe_new = "return ws->IsAuthorizedToList() && ws->GetServerShortName() == fs.short_name;"
assert m.count(dedupe_old) == 1, "federated duplicate check not found exactly once"
m = m.replace(dedupe_old, dedupe_new)
open(m_path, "w").write(m)
print("refused world connection patch applied")

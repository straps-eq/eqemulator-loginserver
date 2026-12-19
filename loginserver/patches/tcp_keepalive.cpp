		// Enable TCP keepalive on every accepted connection.
		//
		// A world server whose link dies without a clean shutdown (an ISP outage,
		// a killed process, a hypervisor pause) leaves this side of the socket
		// wedged in ESTABLISHED forever: the peer never sends FIN or RST, and the
		// loginserver only ever reads from world server connections, so it never
		// writes anything that would provoke a RST. Nothing in the stack detects
		// the loss and the world server is never removed from the list.
		//
		// Keepalive makes the kernel probe idle connections so those half-open
		// sockets are eventually torn down, which fires OnConnectionRemoved and
		// drops the stale world server. The first probe goes out after 60 seconds
		// of silence, then one every 10 seconds, and the socket is given up after
		// 6 unanswered probes: a dead link is noticed within about 2 minutes. The
		// host defaults (75 seconds, 9 probes) would take over 12 minutes, and a
		// real world reconnecting from a new address waits for that.
		// A failure is written to stderr (the container log) the first time
		// only, so the two minutes above are not promised when they do not hold.
		{
			static bool keepalive_failure_logged = false;
			bool keepalive_ok = uv_tcp_keepalive(client, 1, 60) == 0;
#ifdef __linux__
			uv_os_fd_t keepalive_fd;
			if (keepalive_ok && uv_fileno((uv_handle_t *) client, &keepalive_fd) == 0) {
				int keepalive_interval = 10;
				int keepalive_probes   = 6;
				keepalive_ok = setsockopt(keepalive_fd, IPPROTO_TCP, TCP_KEEPINTVL, &keepalive_interval, sizeof(keepalive_interval)) == 0
					&& setsockopt(keepalive_fd, IPPROTO_TCP, TCP_KEEPCNT, &keepalive_probes, sizeof(keepalive_probes)) == 0;
			}
			else {
				keepalive_ok = false;
			}
#endif
			if (!keepalive_ok && !keepalive_failure_logged) {
				keepalive_failure_logged = true;
				fprintf(stderr, "TCP keepalive could not be set on a world server connection; a dead link may take the host default time to be noticed\n");
			}
		}


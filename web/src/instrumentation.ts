export async function register() {
  // Metrics collection is now handled by Prometheus scraping /api/metrics

  // Server-side only
  if (typeof window === "undefined" && process.env.NODE_ENV === "production") {
    const port = process.env.PORT || "3000";
    const syncSecret = process.env.FEDERATION_SYNC_SECRET || "";

    // ── Startup self-check: validate DB schema & grants via /api/health ──
    setTimeout(async () => {
      try {
        const res = await fetch(`http://localhost:${port}/api/health`);
        // 503 carries the list of what is missing.
        if (res.ok || res.status === 503) {
          const data = await res.json();
          if (data.issues && data.issues.length > 0) {
            console.warn(`[startup] ⚠ ${data.issues.length} issue(s) detected:`);
            data.issues.forEach((msg: string) => console.warn(`  → ${msg}`));
            console.warn("[startup] Run ./scripts/validate.sh for full diagnostics");
          } else {
            console.log(`[startup] ✓ DB schema and grants validated (${data.passed} checks passed)`);
          }
        }
      } catch {
        // Server not ready yet — will be validated on next restart
      }
    }, 10_000); // Wait 10s for app + DB to be ready

    // ── Automatic federation sync cycle ──
    // Next calls register() once per runtime (nodejs and edge), and the edge
    // sandbox has its own globalThis, so a flag alone still started two loops.
    // Run it in the Node.js runtime only, and once per process there (a second
    // loop raced the first one's initial pull and duplicated every world server).
    if (process.env.NEXT_RUNTIME !== "nodejs") return;
    const g = globalThis as unknown as { __eqemuAutoSyncStarted?: boolean };
    if (g.__eqemuAutoSyncStarted) return;
    g.__eqemuAutoSyncStarted = true;

    const SYNC_INTERVAL_MS = 60_000; // 60 seconds
    let syncRunning = false;

    // Delay first sync to let the app fully start, then run one immediately
    // (it also refreshes this node's own version/status row) and every 60s.
    setTimeout(() => {
      const tick = async () => {
        if (syncRunning || !syncSecret) return;
        syncRunning = true;
        try {
          const res = await fetch(`http://localhost:${port}/api/federation/sync`, {
            method: "POST",
            headers: { "x-sync-secret": syncSecret },
          });
          if (res.ok) {
            const data = await res.json();
            if (data.changesApplied > 0 || (data.errors && data.errors.length > 0)) {
              console.log(`[federation] auto-sync: ${data.peersChecked} peers, ${data.changesApplied} changes`, data.errors?.length ? data.errors : "");
            }
          }
        } catch {
          // Server not ready yet or sync endpoint unavailable — silent retry
        } finally {
          syncRunning = false;
        }
      };
      void tick();
      setInterval(tick, SYNC_INTERVAL_MS);

      console.log("[federation] auto-sync started (60s interval)");
    }, 15_000); // Wait 15s for app startup

    // ── Client probe schedule (Node.js runtime only: it uses UDP sockets) ──
    // Whether it actually probes is decided on every check (CLIENT_PROBE_ENABLED,
    // or the federation master when unset); see docs/client-probe.md.
    if (process.env.NEXT_RUNTIME === "nodejs") {
      const { startClientProbeScheduler } = await import("./lib/client-probe/scheduler");
      startClientProbeScheduler();
    }
  }
}

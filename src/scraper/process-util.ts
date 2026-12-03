/**
 * Spawn options for scraper processes. On Linux and macOS the child starts a
 * new session (`setsid`), so its pid is also its process group id and
 * killProcessTree's `-pid` reaches Chrome and the other descendants. Windows
 * is unchanged (taskkill /T walks the tree).
 */
export const SPAWN_GROUP: { detached?: boolean } = process.platform === "win32" ? {} : { detached: true };

/** How long killProcessTree waits after SIGTERM before it sends SIGKILL to what is left of the group. */
export const KILL_GRACE_MS = 5_000;

/**
 * Kill a process and its entire process tree (children, grandchildren).
 * On Windows, uses `taskkill /F /T /PID` which kills the tree.
 * On Unix, sends SIGTERM to the process group (the child was spawned with
 * SPAWN_GROUP, so the group id is its pid) and to the pid. After `graceMs` it
 * checks the group itself, whether or not the original pid is still alive,
 * and sends SIGKILL to the group if any member remains.
 *
 * This is critical for nodriver scrapers: proc.kill() only kills the
 * Python process, leaving Chrome child processes orphaned.
 */
export function killProcessTree(pid: number, graceMs: number = KILL_GRACE_MS): void {
  try {
    if (process.platform === "win32") {
      Bun.spawnSync(["taskkill", "/F", "/T", "/PID", String(pid)], {
        stdout: "ignore",
        stderr: "ignore",
      });
    } else {
      // Kill the process group (negative PID); the group id is the original pid
      const pgid = pid;
      try { process.kill(-pgid, "SIGTERM"); } catch {}
      try { process.kill(pid, "SIGTERM"); } catch {}
      const escalate = setTimeout(() => {
        let remaining = false;
        try { process.kill(-pgid, 0); remaining = true; } catch {}
        if (remaining) {
          try { process.kill(-pgid, "SIGKILL"); } catch {}
        }
      }, graceMs);
      (escalate as any).unref?.();
    }
  } catch {
    // Best-effort — process may already be dead
  }
}

/**
 * Spawn options for scraper processes. On Linux and macOS the child starts a
 * new session (`setsid`), so its pid is also its process group id and
 * killProcessTree's `-pid` reaches Chrome and the other descendants. Windows
 * is unchanged (taskkill /T walks the tree).
 */
export const SPAWN_GROUP: { detached?: boolean } = process.platform === "win32" ? {} : { detached: true };

/** How long killProcessTree waits after SIGTERM before it sends SIGKILL to what is left of the group. */
export const KILL_GRACE_MS = 5_000;

/** After SIGKILL, how long killProcessTree waits for the group to disappear before it gives up. */
export const KILL_CONFIRM_MS = 5_000;

/** The system calls killProcessTree uses (tests inject fakes). */
export interface KillSys {
  platform: string;
  kill: (pid: number, signal: NodeJS.Signals | number) => void;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}
const realSys: KillSys = {
  platform: process.platform,
  kill: (pid, signal) => { process.kill(pid, signal); },
  sleep: (ms) => Bun.sleep(ms),
  now: () => Date.now(),
};
const POLL_MS = 100;

/**
 * After a scraper process has exited, for any reason (success, crash or
 * timeout): on Linux and macOS, if anything is left in its process group (an
 * orphaned Chrome, say), kill it with killProcessTree and wait until the group
 * is gone. A source has not stopped while its group still has members.
 * Resolves at once on Windows or when the group is already empty. Never rejects.
 */
export async function endProcessGroup(pid: number, sys: KillSys = realSys): Promise<void> {
  if (sys.platform === "win32") return;
  try { sys.kill(-pid, 0); } catch { return; }
  await killProcessTree(pid, KILL_GRACE_MS, sys);
}

/**
 * Kill a process and its entire process tree (children, grandchildren).
 * On Windows, uses `taskkill /F /T /PID` which kills the tree.
 * On Unix, sends SIGTERM to the process group (the child was spawned with
 * SPAWN_GROUP, so the group id is its pid) and to the pid. It then checks the
 * group itself (`kill(-pgid, 0)`), whether or not the original pid is still
 * alive; if any member remains after `graceMs`, it sends SIGKILL to the group.
 *
 * The returned promise settles only when the group is gone (or, after SIGKILL,
 * KILL_CONFIRM_MS has passed). Scraper wrappers await it before they report a
 * timeout, so a refresh does not free the job while a browser still runs.
 * It never rejects.
 *
 * This is critical for nodriver scrapers: proc.kill() only kills the
 * Python process, leaving Chrome child processes orphaned.
 */
export function killProcessTree(pid: number, graceMs: number = KILL_GRACE_MS, sys: KillSys = realSys): Promise<void> {
  if (sys.platform === "win32") {
    try {
      Bun.spawnSync(["taskkill", "/F", "/T", "/PID", String(pid)], {
        stdout: "ignore",
        stderr: "ignore",
      });
    } catch {
      // Best-effort — process may already be dead
    }
    return Promise.resolve();
  }
  // Kill the process group (negative PID); the group id is the original pid
  const pgid = pid;
  const groupAlive = () => { try { sys.kill(-pgid, 0); return true; } catch { return false; } };
  try { sys.kill(-pgid, "SIGTERM"); } catch {}
  try { sys.kill(pid, "SIGTERM"); } catch {}
  return (async () => {
    const t0 = sys.now();
    while (sys.now() - t0 < graceMs) {
      if (!groupAlive()) return;
      await sys.sleep(POLL_MS);
    }
    if (!groupAlive()) return;
    try { sys.kill(-pgid, "SIGKILL"); } catch {}
    const t1 = sys.now();
    while (groupAlive() && sys.now() - t1 < KILL_CONFIRM_MS) await sys.sleep(POLL_MS);
  })().catch(() => undefined);
}

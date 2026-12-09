"""Autotrader runner for the home NAS (container car-at-runner, see docker/at-runner.sh).

The hosted dashboard cannot load Autotrader from its own browser, so it asks this
runner over the tailnet (scripts/remote-run.py). The runner listens on
127.0.0.1:3129 inside the car-proxy Tailscale namespace and runs one fixed
command per container life:

  client -> runner   one line "RUN autotrader\\n" (5 s, at most 64 bytes), then
                     "H\\n" every 10 s while it waits (the lease)
  runner -> client   "O <line>" per fetcher stdout line, "E <line>" per stderr line,
                     then exactly one "X <code>" once both pipes reached EOF and
                     every frame was sent; "X 75" when busy

The fetcher (autotrader-fetch.py) runs in its own process group with a minimal
environment; Chrome goes through Squid (SCRAPER_PROXY, checked at start). A managed
Chrome policy (docker/at-runner-chrome-policy.json, installed by docker/at-runner.sh,
checked at start) classes the proxy address as public, blocks a page's subresource,
frame and WebSocket requests to other loopback or local-network addresses (Local
Network Access; Chrome may still open the TCP connection or send a TLS greeting
first, but sends no HTTP request), and blocks plain-http navigations and the listed
local hosts. The fetcher keeps its Chrome profile on the
/profile volume (checked at start), so cookies carry over between runs. A run ends on the fetcher's exit,
a lost client (EOF, any byte other than a heartbeat, no byte for 30 s, a write
error) or the 490 s run limit. Then the whole process group is killed (<= 10 s),
the pipes are drained (<= 5 s, only while the client is there), the per-run
directory is removed and the X frame is sent. No X is sent when output is
incomplete or the client is gone. After one run the runner exits so Docker
restarts the container (cleanup after normal runs; not a security boundary).

Test overrides (read only when AT_RUNNER_TEST=1): AT_RUNNER_FETCH_CMD (JSON list),
AT_RUNNER_YEARS, AT_RUNNER_PORT, AT_RUNNER_LEASE_S, AT_RUNNER_RUN_S,
AT_RUNNER_DRAIN_S, AT_RUNNER_TMP.
"""
import asyncio
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time

TEST = os.environ.get("AT_RUNNER_TEST") == "1"


def _test_env(name, default):
    return os.environ.get(name, default) if TEST else default


HOST = "127.0.0.1"
PORT = int(_test_env("AT_RUNNER_PORT", "3129"))
HANDSHAKE = b"RUN autotrader\n"
HANDSHAKE_S = 5.0
HANDSHAKE_MAX = 64
LEASE_S = float(_test_env("AT_RUNNER_LEASE_S", "30"))
RUN_S = float(_test_env("AT_RUNNER_RUN_S", "490"))
TERM_GRACE_S = 5.0
KILL_CONFIRM_S = 5.0
DRAIN_S = float(_test_env("AT_RUNNER_DRAIN_S", "5"))
FLUSH_S = 5.0
DISCARD_S = 2.0
PIPE_LIMIT = 4 * 1024 * 1024
PROXY = "http://127.0.0.1:3128"
POLICY_SRC = "/app/docker/at-runner-chrome-policy.json"
POLICY_LIVE = "/etc/opt/chrome/policies/managed/at-runner.json"
PROFILE = "/profile"
PROFILE_DIR = PROFILE + "/chrome"
EXIT_TIMEOUT = 7
EXIT_BUSY = 75
YEARS_RE = re.compile(r"\A\d{4}-\d{4}\Z")


def log(msg):
    print(f"{time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())} at_runner: {msg}", flush=True)


def _policy(path):
    try:
        with open(path, encoding="utf-8") as f:
            value = json.load(f)
    except (OSError, ValueError):
        return None
    return value if isinstance(value, dict) and value.get("URLBlocklist") else None


def check_proxy():
    """Chrome must go through Squid with the loopback policy: refuse to start otherwise."""
    if TEST:
        return
    if os.environ.get("SCRAPER_PROXY") != PROXY:
        log(f"refusing to start: SCRAPER_PROXY must be {PROXY}")
        sys.exit(2)
    want = _policy(POLICY_SRC)
    live_dir = os.path.dirname(POLICY_LIVE)
    try:
        names = sorted(os.listdir(live_dir))
    except OSError:
        names = []
    if want is None or names != [os.path.basename(POLICY_LIVE)] or _policy(POLICY_LIVE) != want:
        log(f"refusing to start: {live_dir} must hold only {os.path.basename(POLICY_LIVE)}, equal to {POLICY_SRC}")
        sys.exit(2)
    if not os.path.ismount(PROFILE) or not _writable(PROFILE):
        log(f"refusing to start: {PROFILE} must be a writable mounted volume (the kept Chrome profile)")
        sys.exit(2)


def _writable(path):
    try:
        fd, name = tempfile.mkstemp(dir=path, prefix=".probe-")
        os.close(fd)
        os.unlink(name)
        return True
    except OSError:
        return False


def model_years():
    """The search years, read from the image's model-years.ts (single source)."""
    years = _test_env("AT_RUNNER_YEARS", "")
    if not years:
        out = subprocess.run(
            ["bun", "-e", "import { MODEL_YEAR_RANGE } from '/app/src/scraper/model-years.ts'; console.log(MODEL_YEAR_RANGE)"],
            capture_output=True, text=True, timeout=30,
        )
        years = out.stdout.strip()
    if not YEARS_RE.match(years):
        log(f"refusing to start: model years {years!r} not in the form 2023-2027")
        sys.exit(2)
    return years


def fetch_cmd(years):
    override = _test_env("AT_RUNNER_FETCH_CMD", "")
    if override:
        return json.loads(override)
    return ["python", "-u", "/app/scripts/autotrader-fetch.py", "--years", years, "--profile-dir", PROFILE_DIR]


def child_env(run_dir):
    env = {
        "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
        "HOME": os.environ.get("HOME", "/root"),
        "DISPLAY": ":99",
        "TMPDIR": run_dir,
        "XDG_CACHE_HOME": os.path.join(run_dir, "cache"),
        "XDG_CONFIG_HOME": os.path.join(run_dir, "config"),
    }
    for name in ("SCRAPER_PROXY", "TZ"):
        if os.environ.get(name):
            env[name] = os.environ[name]
    return env


def group_alive(pgid):
    try:
        os.killpg(pgid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


async def exited(proc, timeout=None):
    """Wait for the fetcher's exit. asyncio's Process.wait() also waits for the pipes to
    close, which an orphan holding them can delay forever; returncode is set at exit."""
    deadline = None if timeout is None else time.monotonic() + timeout
    while proc.returncode is None:
        if deadline is not None and time.monotonic() >= deadline:
            return False
        await asyncio.sleep(0.05)
    return True


def killpg_quiet(pgid, sig):
    try:
        os.killpg(pgid, sig)
    except (ProcessLookupError, PermissionError):
        pass


class Runner:
    def __init__(self, years):
        self.years = years
        self.busy = False
        self.done = asyncio.Event()
        self.server = None
        self.active = None  # the running Run, for SIGTERM

    async def handle(self, reader, writer):
        try:
            line = await asyncio.wait_for(reader.readline(), HANDSHAKE_S)
        except (asyncio.TimeoutError, asyncio.LimitOverrunError, ValueError, ConnectionError):
            writer.transport.abort()
            return
        if line != HANDSHAKE:
            writer.transport.abort()
            return
        if self.busy or self.done.is_set():
            try:
                writer.write(b"X %d\n" % EXIT_BUSY)
                await asyncio.wait_for(writer.drain(), 2)
                writer.close()
            except Exception:
                writer.transport.abort()
            return
        self.busy = True  # never released: one run per container life; later arrivals get X 75
        run = Run(self, reader, writer)
        self.active = run
        try:
            await run.go()
        finally:
            self.active = None
            self.done.set()

    def stop(self):
        if self.active is not None:
            self.active.cancel("runner stopping")
        else:
            self.done.set()


class Run:
    def __init__(self, runner, reader, writer):
        self.runner = runner
        self.reader = reader
        self.writer = writer
        self.gone = False
        self.lock = asyncio.Lock()
        self.cancelled = asyncio.Event()
        self.reason = ""

    def mark_gone(self):
        if not self.gone:
            self.gone = True
            self.writer.transport.abort()

    def cancel(self, reason):
        if not self.cancelled.is_set():
            self.reason = reason
            self.cancelled.set()
            self.mark_gone()

    async def send(self, frame, timeout=None):
        """Send one frame. Frames during the run wait as long as the lease allows; after the
        run (timeout=FLUSH_S) a client that stops reading is dropped instead."""
        if self.gone:
            return
        try:
            async with self.lock:
                if self.gone:
                    return
                self.writer.write(frame)
                await asyncio.wait_for(self.writer.drain(), timeout)
        except Exception:
            self.cancel("client write failed")

    async def forward(self, stream, tag):
        """Relay one pipe until EOF; frames are dropped (pipe still read) once the client is gone."""
        while True:
            try:
                line = await stream.readline()
            except (asyncio.LimitOverrunError, ValueError):
                # a line over 4 MiB: drop the client so no result is reported as complete
                self.cancel("output line over the limit")
                await stream.read(PIPE_LIMIT)
                continue
            if not line:
                return
            if not line.endswith(b"\n"):
                line += b"\n"
            await self.send(tag + line)

    async def lease(self):
        """The client must send only heartbeats, at least every LEASE_S seconds."""
        buf = b""
        while True:
            try:
                data = await asyncio.wait_for(self.reader.read(64), LEASE_S)
            except asyncio.TimeoutError:
                self.cancel("client lease expired")
                return
            except Exception:
                self.cancel("client read failed")
                return
            if not data:
                self.cancel("client closed")
                return
            buf += data
            while buf.startswith(b"H\n"):
                buf = buf[2:]
            if buf not in (b"", b"H"):
                self.cancel("unexpected client bytes")
                return

    async def go(self):
        start = time.monotonic()
        tmp_root = _test_env("AT_RUNNER_TMP", "/tmp")
        run_dir = tempfile.mkdtemp(prefix="at-run-", dir=tmp_root)
        os.makedirs(os.path.join(run_dir, "cache"), exist_ok=True)
        os.makedirs(os.path.join(run_dir, "config"), exist_ok=True)
        cmd = fetch_cmd(self.runner.years)
        log(f"run start: {cmd[-3:] if len(cmd) >= 3 else cmd}")
        proc = None
        pipes = []
        lease_task = None
        timed_out = False
        try:
            proc = await asyncio.create_subprocess_exec(
                *cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                env=child_env(run_dir), start_new_session=True, limit=PIPE_LIMIT,
            )
            pipes = [asyncio.create_task(self.forward(proc.stdout, b"O ")),
                     asyncio.create_task(self.forward(proc.stderr, b"E "))]
            lease_task = asyncio.create_task(self.lease())
            exited_task = asyncio.create_task(exited(proc))
            cancelled = asyncio.create_task(self.cancelled.wait())
            done, _ = await asyncio.wait({exited_task, cancelled}, timeout=RUN_S, return_when=asyncio.FIRST_COMPLETED)
            if not done:
                timed_out = True
            for t in (exited_task, cancelled):
                if not t.done():
                    t.cancel()
        except Exception as e:  # spawn failure and the like: report it as the fetcher's own failure
            log(f"run error: {type(e).__name__}: {e}")
            await self.send(f"E [Autotrader] FAILED: runner could not start the fetcher: {type(e).__name__}\n".encode(), FLUSH_S)
        finally:
            await self.cleanup(proc, pipes, lease_task, run_dir, timed_out)
            code = proc.returncode if proc is not None else None
            log(f"run end: code={code} timed_out={timed_out} client_gone={self.gone} reason={self.reason!r} "
                f"seconds={time.monotonic() - start:.1f}")

    async def cleanup(self, proc, pipes, lease_task, run_dir, timed_out):
        # 1. Kill phase (<= 10 s). SIGTERM at most once; the fetcher is reaped before the group is probed.
        if proc is not None:
            pgid = proc.pid
            if proc.returncode is None:
                killpg_quiet(pgid, signal.SIGTERM)
                await exited(proc, TERM_GRACE_S)
            killpg_quiet(pgid, signal.SIGKILL)
            deadline = time.monotonic() + KILL_CONFIRM_S  # reap and group check share one 5 s window
            if not await exited(proc, KILL_CONFIRM_S):
                log(f"fetcher {pgid} not reaped after SIGKILL")
            while group_alive(pgid) and time.monotonic() < deadline:
                await asyncio.sleep(0.1)
            if group_alive(pgid):
                log(f"process group {pgid} still present after SIGKILL")
        if lease_task is not None:
            lease_task.cancel()
            try:  # let its pending read unwind, so finish() can read the stream after X
                await lease_task
            except (asyncio.CancelledError, Exception):
                pass
        # 2./3. Pipes: only waited for while the client is there; otherwise dropped at once.
        complete = True
        if pipes:
            if self.gone:
                complete = False
            else:
                try:
                    await asyncio.wait_for(asyncio.gather(*pipes), DRAIN_S)
                except (asyncio.TimeoutError, Exception):
                    complete = False
            if not complete:
                self.mark_gone()
            for t in pipes:
                if not t.done():
                    t.cancel()
        shutil.rmtree(run_dir, ignore_errors=True)
        if self.gone:
            return
        if proc is None:  # the fetcher never started; the E line above says why
            await self.finish(1)
            return
        rc = proc.returncode
        if timed_out:
            await self.send(f"E [Autotrader] FAILED: runner timed out after {RUN_S:g}s\n".encode(), FLUSH_S)
            code = EXIT_TIMEOUT
        elif rc < 0:
            await self.send(f"E [Autotrader] FAILED: fetcher killed by signal {-rc}\n".encode(), FLUSH_S)
            code = 128 - rc
        else:
            code = rc
        await self.finish(code)

    async def finish(self, code):
        """Send the one X frame (bounded), half-close, discard heartbeats until EOF (bounded), close."""
        if self.gone:
            return
        try:
            async with self.lock:
                # high-water 0: drain() returns only once every byte, X included, left Python's buffer
                self.writer.transport.set_write_buffer_limits(0)
                self.writer.write(b"X %d\n" % code)
                await asyncio.wait_for(self.writer.drain(), FLUSH_S)
        except Exception:
            self.mark_gone()
            return
        discarded, eof, error = 0, False, ""
        try:
            if self.writer.can_write_eof():
                self.writer.write_eof()
            end = time.monotonic() + DISCARD_S
            while time.monotonic() < end:
                left = end - time.monotonic()
                data = await asyncio.wait_for(self.reader.read(4096), max(left, 0.01))
                if not data:
                    eof = True
                    break
                discarded += len(data)
        except asyncio.TimeoutError:
            pass
        except Exception as e:
            error = type(e).__name__
        log(f"after X {code}: discarded {discarded} bytes, eof={eof}" + (f", error={error}" if error else ""))
        try:
            self.writer.close()
        except Exception:
            self.writer.transport.abort()


async def main():
    check_proxy()
    years = model_years()
    runner = Runner(years)
    runner.server = await asyncio.start_server(runner.handle, HOST, PORT, limit=HANDSHAKE_MAX)
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, runner.stop)
    log(f"listening on {HOST}:{PORT} (years {years})")
    await runner.done.wait()
    runner.server.close()
    log("exiting after one run (the container restarts)")


if __name__ == "__main__":
    asyncio.run(main())
    sys.stdout.flush()
    os._exit(0)

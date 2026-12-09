"""Run Autotrader on the home NAS runner and relay its output (hosted server only).

src/scraper/autotrader.ts starts this instead of autotrader-fetch.py when
AUTOTRADER_REMOTE=nas. It connects to the runner (scripts/at_runner.py) with
`tailscale nc nas-car-proxy 3129`, sends "RUN autotrader", keeps its side open
with a heartbeat every 10 s, and turns the runner's frames back into the
fetcher's own stdout lines, stderr lines and exit code, so the wrapper treats it
exactly like a local fetch. Its arguments (the wrapper adds --years) are ignored:
the runner fixes them.

Failures end with one "[Autotrader] remote runner: ..." line on stderr and exit 1:
no first frame within 30 s, busy (X 75), an unknown frame, a bad or second X, or
the connection closing without X. On every exit, tailscale nc is closed, stopped
and reaped, so nothing outlives this process.

Test overrides (read only when REMOTE_RUN_TEST=1): REMOTE_RUN_CONNECT (JSON list),
REMOTE_RUN_FIRST_S, REMOTE_RUN_HEARTBEAT_S.
"""
import asyncio
import json
import os
import re
import signal
import sys

TEST = os.environ.get("REMOTE_RUN_TEST") == "1"


def _test_env(name, default):
    return os.environ.get(name, default) if TEST else default


CONNECT = json.loads(_test_env(
    "REMOTE_RUN_CONNECT",
    json.dumps(["tailscale", "--socket=/tmp/tailscaled.sock", "nc", "nas-car-proxy", "3129"]),
))
FIRST_FRAME_S = float(_test_env("REMOTE_RUN_FIRST_S", "30"))
HEARTBEAT_S = float(_test_env("REMOTE_RUN_HEARTBEAT_S", "10"))
AFTER_X_S = 5.0
LINE_LIMIT = 4 * 1024 * 1024
EXIT_BUSY = 75
X_RE = re.compile(rb"\AX (\d{1,3})\n\Z")


class Failure(Exception):
    pass


def out(stream, data):
    stream.buffer.write(data)
    stream.buffer.flush()


async def heartbeat(stdin):
    try:
        while True:
            await asyncio.sleep(HEARTBEAT_S)
            stdin.write(b"H\n")
            await stdin.drain()
    except Exception:
        pass


async def relay(proc):
    stdin = proc.stdin
    try:
        stdin.write(b"RUN autotrader\n")
        await stdin.drain()
    except (BrokenPipeError, ConnectionError):
        raise Failure("not reachable")
    beat = asyncio.create_task(heartbeat(stdin))
    try:
        first = True
        while True:
            try:
                if first:
                    line = await asyncio.wait_for(proc.stdout.readline(), FIRST_FRAME_S)
                else:
                    line = await proc.stdout.readline()
            except asyncio.TimeoutError:
                raise Failure("not reachable")
            except (asyncio.LimitOverrunError, ValueError):
                raise Failure("frame over the size limit")
            if not line:
                raise Failure("not reachable" if first else "closed without a result")
            if not line.endswith(b"\n"):  # cut off by a dropped connection: never relayed
                raise Failure("closed without a result")
            first = False
            if line.startswith(b"O "):
                out(sys.stdout, line[2:])
            elif line.startswith(b"E "):
                out(sys.stderr, line[2:])
            elif line.startswith(b"X"):
                m = X_RE.match(line)
                if not m or int(m.group(1)) > 255:
                    raise Failure("bad result frame")
                code = int(m.group(1))
                beat.cancel()
                # The runner closes after X; anything more is a protocol error. stdin stays open
                # until then, because a connector may end at stdin EOF before a stray frame arrives.
                try:
                    extra = await asyncio.wait_for(proc.stdout.read(1), AFTER_X_S)
                except asyncio.TimeoutError:
                    extra = b""
                if extra:
                    raise Failure("data after the result frame")
                if code == EXIT_BUSY:
                    raise Failure("busy")
                return code
            else:
                raise Failure("unknown frame")
    finally:
        beat.cancel()


async def stop_nc(proc):
    try:
        proc.stdin.close()
    except Exception:
        pass
    # asyncio's Process.wait() also waits for the pipes to close; returncode is set at exit,
    # so poll it instead, with a bound at each step.
    async def exited(timeout):
        end = loop_time() + timeout
        while proc.returncode is None and loop_time() < end:
            await asyncio.sleep(0.05)
        return proc.returncode is not None

    loop_time = asyncio.get_running_loop().time
    if proc.returncode is None:
        try:
            proc.terminate()
        except ProcessLookupError:
            pass
        if not await exited(2):
            try:
                proc.kill()
            except ProcessLookupError:
                pass
            await exited(2)


async def main():
    try:
        proc = await asyncio.create_subprocess_exec(
            *CONNECT, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, limit=LINE_LIMIT,
        )
    except OSError as e:
        print(f"[Autotrader] remote runner: not reachable ({type(e).__name__})", file=sys.stderr, flush=True)
        return 1
    task = asyncio.current_task()
    loop = asyncio.get_running_loop()
    stopping = []

    def on_signal():  # the first SIGTERM/SIGINT cancels the relay; later ones are ignored
        if not stopping:
            stopping.append(True)
            task.cancel()

    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, on_signal)
    try:
        return await relay(proc)
    except Failure as f:
        print(f"[Autotrader] remote runner: {f}", file=sys.stderr, flush=True)
        return 1
    except asyncio.CancelledError:
        print("[Autotrader] remote runner: stopped", file=sys.stderr, flush=True)
        return 1
    finally:
        stopping.append(True)  # a signal during cleanup must not cut it short (handlers stay installed)
        await stop_nc(proc)


if __name__ == "__main__":
    code = asyncio.run(main())
    sys.stdout.flush()
    sys.stderr.flush()
    sys.exit(code)

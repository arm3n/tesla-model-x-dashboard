"""End-to-end checks of the NAS Autotrader runner (scripts/at_runner.py) and its
client (scripts/remote-run.py), in the dashboard image on Linux, offline.

Run with tests/at-runner-e2e.sh (docker run --network none --cap-drop=ALL
--security-opt no-new-privileges --read-only --tmpfs /tmp --tmpfs /root, under
tini). Stub fetchers stand in for autotrader-fetch.py; stub_nc.py stands in for
`tailscale nc` and, like it, ends when either direction ends. The browser
boundary case starts real Chrome through nodriver with the runner's proxy
arguments. Prints one line per case and exits non-zero on any failure.
"""
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import textwrap
import threading
import time

APP = os.environ.get("APP", "/app")
RUNNER = f"{APP}/scripts/at_runner.py"
CLIENT = f"{APP}/scripts/remote-run.py"
WORK = tempfile.mkdtemp(prefix="e2e-", dir="/tmp")
FAILS = []
PORTS = iter(range(3201, 3299))


def case(name):
    def wrap(fn):
        def run():
            t = time.monotonic()
            try:
                fn()
                print(f"PASS {name} ({time.monotonic() - t:.1f}s)", flush=True)
            except Exception as e:  # noqa: BLE001
                FAILS.append(name)
                print(f"FAIL {name}: {type(e).__name__}: {e}", flush=True)
                if not isinstance(e, AssertionError):
                    import traceback
                    print("  " + " | ".join(traceback.format_exc().strip().splitlines()[-6:]), flush=True)
        run.__name__ = name
        CASES.append(run)
        return fn
    return wrap


CASES = []


def check(cond, msg):
    if not cond:
        raise AssertionError(msg)


def write(name, body):
    path = os.path.join(WORK, name)
    with open(path, "w") as f:
        f.write(textwrap.dedent(body))
    return path


# --- stubs -------------------------------------------------------------------

STUB_NC = write("stub_nc.py", """
    # Like `tailscale nc`: relay stdin<->TCP, exit when either direction ends.
    # Freeze once, without closing anything, for STUB_FREEZE_S seconds (default: forever):
    #   STUB_FREEZE_AFTER=n   after n bytes from the server
    #   STUB_FREEZE_AFTER_NL=1 after relaying the first chunk that holds a whole line
    # STUB_FREEZE_UP=1 (default) also stops client->server bytes (a silent partition);
    # 0 freezes only the server->client direction (a slow reader; heartbeats still flow).
    # STUB_RCVBUF=n sets a small receive buffer so the server's sends block early.
    # STUB_IGNORE_TERM=1: ignore SIGTERM (only SIGKILL stops it). STUB_HOLD_ON_EOF=1: keep running after stdin EOF.
    import os, signal, socket, sys, threading, time
    if os.environ.get("STUB_IGNORE_TERM") == "1":
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
    host, port = sys.argv[1], int(sys.argv[2])
    s = socket.socket()
    rcvbuf = int(os.environ.get("STUB_RCVBUF", "0"))
    if rcvbuf:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, rcvbuf)
    s.connect((host, port))
    freeze_after = int(os.environ.get("STUB_FREEZE_AFTER", "-1"))
    freeze_nl = os.environ.get("STUB_FREEZE_AFTER_NL") == "1"
    freeze_up = os.environ.get("STUB_FREEZE_UP", "1") == "1"
    freeze_s = float(os.environ.get("STUB_FREEZE_S", "1e9"))
    frozen = threading.Event()
    done = threading.Event()
    def up():
        try:
            while True:
                d = os.read(0, 4096)
                if not d:
                    break
                while freeze_up and frozen.is_set():
                    time.sleep(0.05)
                s.sendall(d)
        except OSError:
            pass
        if os.environ.get("STUB_HOLD_ON_EOF") == "1":  # a connector slow to stop: stdin EOF does not end it
            return
        done.set()
    def down():
        got = 0
        froze = False
        try:
            while True:
                d = s.recv(65536)
                if not d:
                    break
                got += len(d)
                os.write(1, d)
                hit = (freeze_after >= 0 and got >= freeze_after) or (freeze_nl and b"\\n" in d)
                if hit and not froze:
                    froze = True
                    frozen.set()
                    time.sleep(freeze_s)
                    frozen.clear()
        except OSError:
            pass
        done.set()
    threading.Thread(target=up, daemon=True).start()
    threading.Thread(target=down, daemon=True).start()
    done.wait()
    os._exit(0)
""")

FETCH = write("fetch.py", """
    # Stub fetcher. MODE picks the behaviour; writes its own and its child's pid to PIDS.
    import os, sys, time, signal, json
    mode = os.environ.get("MODE", "ok")
    pids = os.environ.get("PIDS")
    def note(*p):
        if pids:
            with open(pids, "a") as f:
                f.write(" ".join(map(str, p)) + "\\n")
    page = lambda i, n: "__AUTOTRADER_PAGE__" + json.dumps([{"vin": "7SAXCBE60PF%06d" % (i * 100 + k), "pad": "x" * 200} for k in range(n)]) + "__END_PAGE__"
    if mode == "ok":
        print("[Autotrader] Launching undetected Chrome...", file=sys.stderr, flush=True)
        print(page(1, 3), flush=True)
        big = "__AUTOTRADER_PAGE__" + json.dumps([{"vin": "7SAXCBE60PF999999", "pad": "y" * 100000}]) + "__END_PAGE__"
        print(big, flush=True)
        print("[Autotrader] Done: 4 listings over 2 pages", file=sys.stderr, flush=True)
        sys.stdout.write("partial-last-line-no-newline")
        sys.exit(0)
    if mode in ("exit2", "exit5"):
        print(page(1, 2), flush=True)
        print("[Autotrader] FAILED: Blocked on page 2: challenge evidence: /akamai-block/" if mode == "exit2" else "[Autotrader] FAILED: No page data on page 1", file=sys.stderr, flush=True)
        sys.exit(2 if mode == "exit2" else 5)
    if mode in ("orphan0", "orphan1"):
        pid = os.fork()
        if pid == 0:
            signal.signal(signal.SIGTERM, signal.SIG_IGN)
            os.close(1); os.close(2)  # the orphan does not hold the pipes
            time.sleep(600)
            os._exit(0)
        note(os.getpid(), pid)
        print(page(1, 1), flush=True)
        sys.exit(0 if mode == "orphan0" else 1)
    if mode == "orphan_pipes":
        pid = os.fork()
        if pid == 0:
            signal.signal(signal.SIGTERM, signal.SIG_IGN)
            time.sleep(600)  # holds stdout/stderr open
            os._exit(0)
        note(os.getpid(), pid)
        print(page(1, 1), flush=True)
        sys.exit(0)
    if mode == "hang":
        pid = os.fork()
        if pid == 0:
            signal.signal(signal.SIGTERM, signal.SIG_IGN)
            os.close(1); os.close(2)
            time.sleep(600)
            os._exit(0)
        note(os.getpid(), pid)
        print("[Autotrader] Loading page 1...", file=sys.stderr, flush=True)
        while True:
            time.sleep(1)
    if mode == "flood":
        pid = os.fork()
        if pid == 0:
            signal.signal(signal.SIGTERM, signal.SIG_IGN)
            os.close(1); os.close(2)
            time.sleep(600)
            os._exit(0)
        note(os.getpid(), pid)
        line = "x" * 60000
        while True:
            print(line, flush=True)
    if mode == "pages_then_exit":
        # one small page first (reaches the client before its connector freezes), then about
        # 7 MB: more than the socket buffers, so the runner's sends block, but less than the
        # runner's pipe reader buffer (8 MiB), so this fetcher finishes writing and exits 0
        print(page(0, 2), flush=True)
        for i in range(1, 8):
            print("__AUTOTRADER_PAGE__" + json.dumps([{"vin": "7SAXCBE60PF%06d" % (i * 100 + k), "pad": "z" * 25000} for k in range(40)]) + "__END_PAGE__", flush=True)
        print("[Autotrader] Done", file=sys.stderr, flush=True)
        sys.exit(0)
    if mode == "slow_ok":
        print(page(1, 2), flush=True)
        time.sleep(1.0)
        print("[Autotrader] Done", file=sys.stderr, flush=True)
        sys.exit(0)
    if mode == "sigkill":
        print(page(1, 1), flush=True)
        os.kill(os.getpid(), signal.SIGKILL)
    sys.exit(9)
""")

HANG_NC = write("hang_nc.py", """
    # A connector that never answers and holds stderr open.
    import time
    while True:
        time.sleep(1)
""")


# --- helpers -----------------------------------------------------------------

def alive(pid):
    """True for a live process; a zombie (killed, awaiting reaping) counts as dead."""
    try:
        with open(f"/proc/{pid}/stat") as f:
            state = f.read().rsplit(")", 1)[1].split()[0]
        return state != "Z"
    except (FileNotFoundError, ProcessLookupError):  # gone between open and read: ESRCH
        return False


def gone(pid):
    """Neither live nor a zombie: the pid no longer exists."""
    return not os.path.exists(f"/proc/{pid}")


def read_pids(path):
    try:
        with open(path) as f:
            return [int(x) for line in f for x in line.split()]
    except FileNotFoundError:
        return []


def start_runner(port, mode="ok", extra=None, pids=None, test=True):
    # the runner passes a minimal env to the fetcher, so the stub's MODE and PIDS go through `env`
    env = {"PATH": os.environ["PATH"], "HOME": "/root", "AT_RUNNER_PORT": str(port), "AT_RUNNER_YEARS": "2023-2027",
           "AT_RUNNER_FETCH_CMD": json.dumps(["env", f"MODE={mode}", f"PIDS={pids or ''}", sys.executable, "-u", FETCH])}
    if test:
        env["AT_RUNNER_TEST"] = "1"
    env.update(extra or {})
    cmd = [sys.executable, "-u", RUNNER]
    p = subprocess.Popen(cmd, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        try:
            socket.create_connection(("127.0.0.1", port), timeout=0.2).close()
            # that probe connection is an invalid handshake; the runner just closes it
            return p
        except OSError:
            if p.poll() is not None:
                raise AssertionError(f"runner exited early: {p.stdout.read().decode()[-500:]}")
            time.sleep(0.1)
    raise AssertionError("runner did not listen")


def client(port, extra=None, connect=None, timeout=60, new_session=False):
    env = {"PATH": os.environ["PATH"], "HOME": "/root", "REMOTE_RUN_TEST": "1",
           "REMOTE_RUN_CONNECT": json.dumps(connect or [sys.executable, "-u", STUB_NC, "127.0.0.1", str(port)])}
    env.update(extra or {})
    return subprocess.Popen([sys.executable, "-u", CLIENT, "--years", "2023-2027"], env=env,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=new_session)


def finish(p, timeout=60):
    out, err = p.communicate(timeout=timeout)
    return p.returncode, out.decode(), err.decode()


def wait_exit(p, timeout):
    try:
        p.wait(timeout=timeout)
        return True
    except subprocess.TimeoutExpired:
        return False


def stop(p):
    if p and p.poll() is None:
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        p.wait()


# --- cases -------------------------------------------------------------------

@case("a normal run: frames relayed, >64 KiB line intact, partial last line, exit 0, runner exits 0")
def _():
    port = next(PORTS)
    r = start_runner(port, "ok")
    try:
        code, out, err = finish(client(port))
        check(code == 0, f"client exit {code}, err={err[-300:]}")
        lines = out.split("\n")
        check(lines[0].startswith("__AUTOTRADER_PAGE__") and lines[0].endswith("__END_PAGE__"), "first page")
        check(len(lines[1]) > 65536 and lines[1].endswith("__END_PAGE__"), f"big line length {len(lines[1])}")
        check("partial-last-line-no-newline" in out, "partial last line")
        check("[Autotrader] Done: 4 listings" in err, "stderr relayed")
        check(wait_exit(r, 10) and r.returncode == 0, f"runner exit {r.poll()}")
    finally:
        stop(r)


@case("b fetcher exit 2 and 5: same exit code and last [Autotrader] line")
def _():
    for mode, want in (("exit2", 2), ("exit5", 5)):
        port = next(PORTS)
        r = start_runner(port, mode)
        try:
            code, out, err = finish(client(port))
            check(code == want, f"{mode}: exit {code}")
            last = [l for l in err.splitlines() if l.startswith("[Autotrader]")][-1]
            check("FAILED" in last, f"{mode}: last line {last!r}")
            check("__AUTOTRADER_PAGE__" in out, f"{mode}: streamed page kept")
        finally:
            stop(r)


@case("c orphan that ignores SIGTERM, parent exit 0 and 1: dead before X arrives")
def _():
    for mode, want in (("orphan0", 0), ("orphan1", 1)):
        port = next(PORTS)
        pids = os.path.join(WORK, f"pids-{mode}")
        r = start_runner(port, mode, pids=pids)
        try:
            c = client(port)
            code, out, err = finish(c)
            check(code == want, f"{mode}: exit {code} {err[-200:]}")
            ps = read_pids(pids)
            check(len(ps) == 2, f"{mode}: pids {ps}")
            check(gone(ps[1]), f"{mode}: orphan {ps[1]} still present (live or zombie) after X")
        finally:
            stop(r)


@case("c2 orphan holding the pipes: killed, drain completes, exit 0")
def _():
    port = next(PORTS)
    pids = os.path.join(WORK, "pids-orphan-pipes")
    r = start_runner(port, "orphan_pipes", pids=pids)
    try:
        code, out, err = finish(client(port), timeout=40)
        check(code == 0, f"exit {code} {err[-200:]}")
        ps = read_pids(pids)
        check(ps and gone(ps[1]), f"orphan present (live or zombie) {ps}")
    finally:
        stop(r)


@case("d client killed mid-run: fetcher group gone within 10 s, runner exits")
def _():
    port = next(PORTS)
    pids = os.path.join(WORK, "pids-d")
    r = start_runner(port, "hang", pids=pids)
    try:
        c = client(port, new_session=True)
        time.sleep(2)
        ps = read_pids(pids)
        check(len(ps) == 2 and all(alive(p) for p in ps), f"not running: {ps}")
        if c.poll() is not None:
            out, err = c.communicate()
            raise AssertionError(f"client ended early: exit {c.returncode} err={err.decode()[-300:]!r}")
        try:
            os.killpg(c.pid, signal.SIGKILL)  # as autotrader.ts kills the client's group
        except ProcessLookupError:
            out, err = c.communicate()
            raise AssertionError(f"client ended by itself: exit {c.returncode} out={out.decode()[-200:]!r} err={err.decode()[-300:]!r} "
                                 f"runner={runner_log(r)[-600:]!r}")
        c.wait()
        t = time.monotonic()
        while any(alive(p) for p in ps) and time.monotonic() - t < 12:
            time.sleep(0.1)
        check(not any(alive(p) for p in ps), f"group alive after {time.monotonic() - t:.1f}s")
        check(time.monotonic() - t <= 10.5, f"took {time.monotonic() - t:.1f}s")
        check(wait_exit(r, 15), "runner did not exit")
    finally:
        stop(r)


@case("e runner timeout: E line and X 7")
def _():
    port = next(PORTS)
    pids = os.path.join(WORK, "pids-e")
    r = start_runner(port, "hang", pids=pids, extra={"AT_RUNNER_RUN_S": "3"})
    try:
        code, out, err = finish(client(port), timeout=40)
        check(code == 7, f"exit {code}")
        check("[Autotrader] FAILED: runner timed out after 3s" in err, err[-300:])
        check(not any(alive(p) for p in read_pids(pids)), "group alive")
    finally:
        stop(r)


@case("f second client during a run: X 75, exit 1 'busy', first run unaffected")
def _():
    port = next(PORTS)
    r = start_runner(port, "slow_ok")
    try:
        c1 = client(port)
        time.sleep(0.5)
        code2, _, err2 = finish(client(port, extra={"REMOTE_RUN_FIRST_S": "3"}), timeout=20)
        check(code2 == 1 and "remote runner: busy" in err2, f"second: {code2} {err2[-200:]}")
        code1, out1, _ = finish(c1)
        check(code1 == 0 and "__AUTOTRADER_PAGE__" in out1, f"first: {code1}")
    finally:
        stop(r)


@case("g wrong, slow and oversized first lines are closed; the runner stays free for a valid run")
def _():
    port = next(PORTS)
    r = start_runner(port, "ok")
    try:
        for payload, wait in ((b"HELLO\n", 0), (b"", 6.5), (b"R" * 200, 0), (b"RUN autotrader\nextra", 0)):
            s = socket.create_connection(("127.0.0.1", port))
            if payload:
                s.sendall(payload)
            s.settimeout(10)
            t = time.monotonic()
            data = b""
            try:
                while True:  # read to EOF
                    chunk = s.recv(4096)
                    if not chunk:
                        break
                    data += chunk
            except ConnectionResetError:
                pass
            s.close()
            if payload.startswith(b"RUN autotrader\n"):
                # a valid handshake followed by a non-heartbeat byte: the run is cancelled, no X
                check(b"\nX " not in b"\n" + data, f"X after bad bytes: {data[-80:]!r}")
                return  # that consumed the run; the runner exits
            check(data == b"", f"{payload[:10]!r}: got {data!r}")
            if wait:
                check(time.monotonic() - t <= wait, "slow first line not closed in time")
            check(r.poll() is None, "runner exited after a rejected first line")
    finally:
        stop(r)


@case("g2 after rejected first lines a valid run still works")
def _():
    port = next(PORTS)
    r = start_runner(port, "ok")
    try:
        for payload in (b"HELLO\n", b"R" * 200):
            s = socket.create_connection(("127.0.0.1", port))
            s.sendall(payload)
            s.settimeout(10)
            try:
                s.recv(10)
            except ConnectionResetError:
                pass
            s.close()
        code, _, err = finish(client(port))
        check(code == 0, f"exit {code} {err[-200:]}")
    finally:
        stop(r)


def fake_server(script):
    """A runner stand-in that sends the given chunks (with pauses) after the handshake."""
    srv = socket.socket()
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", 0))
    srv.listen(1)
    port = srv.getsockname()[1]

    def serve():
        conn, _ = srv.accept()
        conn.recv(100)
        for item in script:
            if isinstance(item, (int, float)):
                time.sleep(item)
            else:
                conn.sendall(item)
        time.sleep(0.5)
        conn.close()
        srv.close()
    threading.Thread(target=serve, daemon=True).start()
    return port


@case("h client: EOF without X, unknown frame, bad X, duplicate X split across reads, X 75 -> exit 1")
def _():
    for name, script in (
        ("eof", [b"O __AUTOTRADER_PAGE__[]__END_PAGE__\n"]),
        ("unknown", [b"Z what\n"]),
        ("badx", [b"X 300\n"]),
        ("dupx", [b"O a\n", b"X 0\n", 0.3, b"X 0\n"]),
        ("busy", [b"X 75\n"]),
    ):
        port = fake_server(script)
        code, out, err = finish(client(port), timeout=20)
        check(code == 1, f"{name}: exit {code}")
        check("[Autotrader] remote runner:" in err, f"{name}: {err[-200:]}")


@case("i client keeps its side open: a long run through an nc that ends on stdin EOF succeeds")
def _():
    port = next(PORTS)
    r = start_runner(port, "slow_ok")
    try:
        code, out, err = finish(client(port))
        check(code == 0, f"exit {code} {err[-200:]}")
    finally:
        stop(r)


@case("j silent partition while the fetcher floods: cancelled within the lease, group gone <= 10 s later, runner exits")
def _():
    port = next(PORTS)
    pids = os.path.join(WORK, "pids-j")
    r = start_runner(port, "flood", pids=pids, extra={"AT_RUNNER_LEASE_S": "3"})
    c = None
    try:
        c = client(port, extra={"STUB_FREEZE_AFTER": "200000", "REMOTE_RUN_HEARTBEAT_S": "0.5"}, new_session=True)
        t0 = time.monotonic()
        check(wait_exit(r, 3 + 10 + 3), f"runner still running after {time.monotonic() - t0:.1f}s")
        ps = read_pids(pids)
        check(ps and not any(alive(p) for p in ps), f"group alive {ps}")
    finally:
        stop(r)
        if c:
            stop(c)


# A slow reader: the connector relays the first small page, then stops reading (only that
# direction) for 6 s while heartbeats keep flowing; the fetcher writes ~7 MB and exits 0.
SLOW_READER = {"STUB_FREEZE_AFTER_NL": "1", "STUB_FREEZE_UP": "0", "STUB_FREEZE_S": "6", "STUB_RCVBUF": "32768",
               "REMOTE_RUN_HEARTBEAT_S": "1"}


def runner_log(r):
    stop(r)
    return r.stdout.read().decode(errors="replace")


def complete_pages(out):
    lines = out.splitlines()
    for line in lines:
        check(line.startswith("__AUTOTRADER_PAGE__") and line.endswith("__END_PAGE__"), f"incomplete line relayed: {line[:60]!r}…")
    return len(lines)


@case("j2 slow reader after fetcher exit 0, drain bound 2 s: runner drops the client without X; client exit 1 'closed without a result'; only complete pages")
def _():
    port = next(PORTS)
    t0 = time.monotonic()
    r = start_runner(port, "pages_then_exit", extra={"AT_RUNNER_DRAIN_S": "2"})
    try:
        code, out, err = finish(client(port, extra=SLOW_READER), timeout=40)
        check(code == 1, f"exit {code} {err[-200:]}")
        check("closed without a result" in err, err[-200:])
        check(complete_pages(out) >= 1, "the first page did not arrive")
        check(wait_exit(r, 15), "runner did not exit")
        elapsed = time.monotonic() - t0
        log = runner_log(r)
        check("run end: code=0" in log and "client_gone=True" in log, f"runner log: {log[-400:]}")
        check(elapsed < 20, f"took {elapsed:.1f}s")
    finally:
        stop(r)


@case("j2c control: same slow reader with the drain bound above the freeze -> X 0, all 8 pages (the drain bound is what fails j2)")
def _():
    port = next(PORTS)
    r = start_runner(port, "pages_then_exit", extra={"AT_RUNNER_DRAIN_S": "60"})
    try:
        code, out, err = finish(client(port, extra=SLOW_READER), timeout=60)
        check(code == 0, f"exit {code} {err[-200:]}")
        check(complete_pages(out) == 8, f"pages {len(out.splitlines())}")
        check(wait_exit(r, 15), "runner did not exit")
        log = runner_log(r)
        check("run end: code=0" in log and "client_gone=False" in log, f"runner log: {log[-400:]}")
    finally:
        stop(r)


def bun_scrape(port, extra):
    """scrapeAutotrader with its default command under AUTOTRADER_REMOTE=nas; returns its result line."""
    js = textwrap.dedent(f"""
        import {{ scrapeAutotrader }} from "{APP}/src/scraper/autotrader.ts";
        let partial = 0;
        try {{
          const all = await scrapeAutotrader(undefined, (b) => {{ partial += b.length; }});
          console.log("RESULT " + JSON.stringify({{ ok: true, n: all.length, partial }}));
        }} catch (e) {{
          console.log("RESULT " + JSON.stringify({{ ok: false, partial, err: String(e) }}));
        }}
    """)
    path = write(f"scrape-{port}.ts", js)
    env = dict(os.environ, NODE_ENV="test", AUTOTRADER_REMOTE="nas", REMOTE_RUN_TEST="1",
               REMOTE_RUN_CONNECT=json.dumps([sys.executable, "-u", STUB_NC, "127.0.0.1", str(port)]), **extra)
    res = subprocess.run(["bun", path], env=env, capture_output=True, text=True, timeout=90, cwd=WORK)
    line = [l for l in res.stdout.splitlines() if l.startswith("RESULT ")]
    check(line, f"bun: {res.stdout[-300:]} {res.stderr[-300:]}")
    return json.loads(line[-1][7:]), res.stdout + res.stderr


@case("j2w the same slow reader through scrapeAutotrader (AUTOTRADER_REMOTE=nas): it fails, the streamed page is kept")
def _():
    port = next(PORTS)
    r = start_runner(port, "pages_then_exit", extra={"AT_RUNNER_DRAIN_S": "2"})
    try:
        res, text = bun_scrape(port, SLOW_READER)
        check(not res["ok"], f"reported success: {res}")
        check(res["partial"] >= 2, f"streamed listings {res}")
        check("closed without a result" in text, text[-300:])
    finally:
        stop(r)


@case("a2 normal run through scrapeAutotrader (AUTOTRADER_REMOTE=nas, default command): 4 listings, success")
def _():
    port = next(PORTS)
    r = start_runner(port, "ok")
    try:
        res, text = bun_scrape(port, {})
        check(res["ok"] and res["n"] == 4, f"{res} {text[-300:]}")
    finally:
        stop(r)


@case("k connector that never answers and holds stderr: client fails in time, connector reaped; via scrapeAutotrader too")
def _():
    c = client(0, connect=[sys.executable, "-u", HANG_NC], extra={"REMOTE_RUN_FIRST_S": "2"})
    t = time.monotonic()
    code, out, err = finish(c, timeout=20)
    check(code == 1 and "not reachable" in err, f"{code} {err[-200:]}")
    check(time.monotonic() - t < 8, f"took {time.monotonic() - t:.1f}s")
    leftover = subprocess.run(["pgrep", "-f", HANG_NC], capture_output=True, text=True).stdout.split()
    check(not [p for p in leftover if alive(int(p))], f"connector alive {leftover}")
    js = textwrap.dedent(f"""
        import {{ scrapeAutotrader }} from "{APP}/src/scraper/autotrader.ts";
        const t = Date.now();
        try {{ await scrapeAutotrader(undefined, undefined, {{ cmd: ["{sys.executable}", "{CLIENT}"], timeoutMs: 30000 }}); console.log("NOERROR"); }}
        catch (e) {{ console.log("ERR " + (Date.now() - t) + " " + String(e)); }}
    """)
    path = write("k.ts", js)
    env = dict(os.environ, REMOTE_RUN_TEST="1", REMOTE_RUN_FIRST_S="2",
               REMOTE_RUN_CONNECT=json.dumps([sys.executable, "-u", HANG_NC]), NODE_ENV="test")
    res = subprocess.run(["bun", path], env=env, capture_output=True, text=True, timeout=60, cwd=WORK)
    line = [l for l in res.stdout.splitlines() if l.startswith("ERR ") or l == "NOERROR"]
    check(line and line[-1].startswith("ERR "), f"bun: {res.stdout[-300:]} {res.stderr[-300:]}")
    ms = int(line[-1].split()[1])
    check(ms < 10000 and "not reachable" in line[-1], line[-1])


@case("l runner SIGTERM mid-run: group gone, runner exits")
def _():
    port = next(PORTS)
    pids = os.path.join(WORK, "pids-l")
    r = start_runner(port, "hang", pids=pids)
    c = None
    try:
        c = client(port)
        time.sleep(2)
        r.send_signal(signal.SIGTERM)
        check(wait_exit(r, 15), "runner did not exit")
        ps = read_pids(pids)
        check(ps and not any(alive(p) for p in ps), f"group alive {ps}")
        code, _, err = finish(c, timeout=20)
        check(code == 1, f"client exit {code}")
    finally:
        stop(r)
        if c:
            stop(c)


@case("m fetcher killed by signal 9: E line and X 137")
def _():
    port = next(PORTS)
    r = start_runner(port, "sigkill")
    try:
        code, out, err = finish(client(port))
        check(code == 137, f"exit {code}")
        check("fetcher killed by signal 9" in err, err[-200:])
    finally:
        stop(r)


@case("n start guard: SCRAPER_PROXY missing or different, the Chrome policy missing, empty, different or not alone, or /profile not writable -> exit 2; exact proxy, policy and a writable /profile start")
def _():
    base = {"PATH": os.environ["PATH"], "HOME": "/root"}
    good = {"SCRAPER_PROXY": "http://127.0.0.1:3128"}
    policy = open(POLICY_SRC).read()
    check(os.path.ismount("/profile"), "the harness must mount /profile")

    def refused(extra, body, label, extra_file=None):
        set_policy(body, extra_file)
        res = subprocess.run([sys.executable, RUNNER], env=dict(base, **extra), capture_output=True, text=True, timeout=30)
        check(res.returncode == 2 and "refusing to start" in res.stdout, f"{label}: {res.returncode} {res.stdout[-200:]}")

    try:
        for extra, body in (({}, policy), ({"SCRAPER_PROXY": "http://127.0.0.1:3129"}, policy),
                            ({"SCRAPER_PROXY": "http://127.0.0.1:3128/"}, policy),
                            (good, None), (good, ""), (good, "{}"), (good, '{"URLBlocklist": ["localhost"]}')):
            refused(extra, body, f"{extra} policy={body!r:.40}")
        refused(good, policy, "second policy file", extra_file="zz-override.json")
        os.chmod("/profile", 0o555)
        try:
            refused(good, policy, "read-only /profile")
        finally:
            os.chmod("/profile", 0o1777)
        # the exact proxy, policy and a writable /profile pass the guard and read the years from model-years.ts
        set_policy(policy)
        p = subprocess.Popen([sys.executable, "-u", RUNNER], env=dict(base, **good),
                             stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        try:
            line = p.stdout.readline().decode()
            check("listening on 127.0.0.1:3129 (years 20" in line, line)
            p.send_signal(signal.SIGTERM)
            check(wait_exit(p, 10) and p.returncode == 0, f"exit {p.returncode}")
        finally:
            stop(p)
    finally:
        set_policy(None)


@case("o container hardening in effect: no capabilities, no_new_privs, read-only root")
def _():
    status = open("/proc/self/status").read()
    caps = {l.split(":")[0]: l.split(":")[1].strip() for l in status.splitlines() if l.startswith("Cap")}
    check(int(caps["CapEff"], 16) == 0 and int(caps["CapBnd"], 16) == 0, f"caps {caps}")
    # kernel 4.4 has no NoNewPrivs line in /proc; ask the kernel (PR_GET_NO_NEW_PRIVS = 39)
    import ctypes
    nnp = ctypes.CDLL(None, use_errno=True).prctl(39, 0, 0, 0, 0)
    check(nnp == 1, f"no_new_privs = {nnp}")
    try:
        open("/app/e2e-write-probe", "w")
        raise AssertionError("root filesystem is writable")
    except OSError:
        pass


@case("p heartbeats during cleanup: no reset before X, repeated")
def _():
    for _ in range(5):
        port = next(PORTS)
        r = start_runner(port, "slow_ok")
        try:
            code, out, err = finish(client(port, extra={"REMOTE_RUN_HEARTBEAT_S": "0.05"}))
            check(code == 0 and "__AUTOTRADER_PAGE__" in out, f"exit {code} {err[-200:]}")
            check(wait_exit(r, 10) and r.returncode == 0, "runner exit")
        finally:
            stop(r)


@case("p2 heartbeats after X are read and discarded until the client's EOF: X arrives, no reset, runner logs the discard")
def _():
    for _ in range(3):
        port = next(PORTS)
        r = start_runner(port, "slow_ok")
        try:
            s = socket.create_connection(("127.0.0.1", port))
            s.sendall(b"RUN autotrader\n")
            got_x = threading.Event()
            stop_beat = threading.Event()

            def beat():
                while not stop_beat.is_set():
                    try:
                        s.sendall(b"H\n")
                    except OSError:
                        return
                    time.sleep(0.05)
            threading.Thread(target=beat, daemon=True).start()
            data = b""
            s.settimeout(30)
            try:
                while True:
                    chunk = s.recv(65536)
                    if not chunk:
                        break
                    data += chunk
                    if data.endswith(b"X 0\n"):
                        got_x.set()
            except ConnectionResetError:
                raise AssertionError(f"reset; got {data[-80:]!r}")
            check(data.endswith(b"X 0\n"), f"no X 0: {data[-80:]!r}")
            time.sleep(0.5)  # keep heartbeating after X, as remote-run.py's connector may
            stop_beat.set()
            s.shutdown(socket.SHUT_WR)
            s.close()
            check(wait_exit(r, 10) and r.returncode == 0, "runner exit")
            log = runner_log(r)
            line = [l for l in log.splitlines() if "after X 0:" in l]
            check(line and "eof=True" in line[-1] and "error" not in line[-1], f"runner log: {log[-400:]}")
            n = int(line[-1].split("discarded ")[1].split()[0])
            check(n > 0, f"nothing discarded: {line[-1]}")
        finally:
            stop(r)


def children(pid):
    out = []
    for d in os.listdir("/proc"):
        if d.isdigit():
            try:
                with open(f"/proc/{d}/stat") as f:
                    if int(f.read().rsplit(")", 1)[1].split()[1]) == pid:
                        out.append(int(d))
            except (OSError, IndexError, ValueError):
                pass
    return out


@case("s2 two SIGTERMs, back to back (as killProcessTree sends) or the second during cleanup: client exits 1 'stopped', connector reaped")
def _():
    # "group": like process-util.ts (group, then leader). "leader": both signals to the client
    # only, so the connector is stopped by the client's own cleanup, not by the signal.
    # "late": the connector ignores SIGTERM, so the client's cleanup is still waiting to SIGKILL
    # it when the second SIGTERM arrives 0.5 s later; the client must finish that cleanup.
    for how in ("group", "leader", "late", "late"):
        port = next(PORTS)
        r = start_runner(port, "hang")
        c = None
        try:
            c = client(port, new_session=True,
                       extra={"STUB_IGNORE_TERM": "1", "STUB_HOLD_ON_EOF": "1"} if how == "late" else None)
            time.sleep(1.5)
            kids = children(c.pid)
            check(kids, "no connector child")
            if how == "group":
                os.killpg(c.pid, signal.SIGTERM)
            else:
                os.kill(c.pid, signal.SIGTERM)
            if how == "late":
                time.sleep(0.5)
            os.kill(c.pid, signal.SIGTERM)
            code, out, err = finish(c, timeout=15)
            check(code == 1 and "remote runner: stopped" in err, f"exit {code} {err[-200:]}")
            check(all(gone(k) for k in kids), f"connector left: {kids}")
            check(wait_exit(r, 15), "runner did not exit")
        finally:
            stop(r)
            if c:
                stop(c)


BOUNDARY_JS = r"""
import asyncio, json, os, socket, ssl, sys, threading, time
sys.path.insert(0, "/app/scripts")
from proxy_args import proxy_args
import nodriver as uc

direct_hits, tls_hello, tcp_only, proxy_lines, errors = [], [], [], [], []
tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
tls.load_cert_chain(sys.argv[1], sys.argv[2])

def listen(addr, handler):
    s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.bind(addr); s.listen(100)
    def one(c):
        try:
            c.settimeout(3)
            handler(c)
        except Exception as e:
            errors.append(f"{addr}: {type(e).__name__}: {e}")
        finally:
            c.close()
    def loop():
        while True:
            c, _ = s.accept()
            threading.Thread(target=one, args=(c,), daemon=True).start()
    threading.Thread(target=loop, daemon=True).start()

def direct(c):
    # every loopback address lands here: an HTTP line is a request that got out, anything else only a TCP connection
    try:
        if c.recv(2, socket.MSG_PEEK) == bytes([0x16, 0x03]):  # Chrome upgrades an http image on an https page to https
            tls_hello.append(1)
            c = tls.wrap_socket(c, server_side=True)  # complete it, to see whether a request follows
        data = c.recv(4096)
    except OSError:  # reset, or idle for 3 s
        data = b""
    if not data:
        tcp_only.append(1)
        return
    direct_hits.append(data.split(b"\r\n")[0].decode(errors="replace"))
    c.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")

PAGE = b'''<html><head><title>boundary</title></head><body>
<img src="/ok-img"><script src="/ok-js"></script>
<img src="http://127.0.0.1:8081/img-ip"><img src="http://localhost:8081/img-name"><img src="http://127.0.0.2:8081/img-ip2">
<img src="http://127.0.0.11:8081/img-dns">
<iframe src="http://127.0.0.2:8081/frame2"></iframe><iframe src="http://localhost:8081/frame-name"></iframe>
<script>
window.out = {secure: isSecureContext, perm: {}, fetches: {}};
for (const name of ["loopback-network", "local-network"])
  navigator.permissions.query({name}).then(s => { out.perm[name] = s.state; }, e => { out.perm[name] = "error " + e.message; });
const t0 = performance.now();
for (const [k, u, o] of [["ip", "http://127.0.0.1:8081/fetch-ip", {}], ["ip2", "http://127.0.0.2:8081/fetch-ip2", {method: "POST", body: "x", mode: "no-cors"}]])
  fetch(u, {mode: "no-cors", ...o}).then(() => { out.fetches[k] = "ok"; }, () => { out.fetches[k] = "rejected"; });
fetch("/ok-fetch").then(() => { out.fetches.own = "ok"; }, () => { out.fetches.own = "rejected"; });
try { new WebSocket("ws://127.0.0.1:8081/ws"); new WebSocket("ws://127.0.0.2:8081/ws2"); } catch (e) {}
var r = new Image(); r.src = "/redir";  // answers 302 to loopback
</script></body></html>'''

def proxy(c):
    # stands in for Squid: a CONNECT tunnel to the public https test site, nothing else
    line = c.recv(4096).split(b"\r\n")[0].decode(errors="replace")
    if not line.startswith("CONNECT test.example:443 "):
        proxy_lines.append(line)
        c.sendall(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
        return
    c.sendall(b"HTTP/1.1 200 OK\r\n\r\n")
    with tls.wrap_socket(c, server_side=True) as t:
        try:
            line = t.recv(8192).split(b"\r\n")[0].decode(errors="replace")
        except OSError:  # a spare preconnected tunnel
            return
        proxy_lines.append(line)
        if "/redir " in line:
            t.sendall(b"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.2:8081/redirected\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
        elif "/page " in line:
            t.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: %d\r\nConnection: close\r\n\r\n" % len(PAGE) + PAGE)
        else:
            t.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")

async def main():
    listen(("0.0.0.0", 8081), direct)
    listen(("127.0.0.1", 3128), proxy)
    # the certificate flag is for the test site's own certificate only
    b = await uc.start(headless=False, browser_args=proxy_args() + ["--ignore-certificate-errors"])
    out, navs = {}, {}
    try:
        tab = await b.get("https://test.example/page")  # a public https page, as Autotrader is
        await asyncio.sleep(7)
        out = json.loads(await tab.evaluate("JSON.stringify(window.out)"))
        for path, host in (("nav-ip", "127.0.0.1"), ("nav2", "127.0.0.2"), ("nav-any", "0.0.0.0")):
            await tab.get("https://test.example/page")
            await asyncio.sleep(1)
            await tab.evaluate(f"location.href = 'http://{host}:8081/{path}'; 1")
            await asyncio.sleep(2)
    finally:
        b.stop()
    print(json.dumps({"direct": direct_hits, "tcp_only": len(tcp_only), "tls_hello": len(tls_hello), "proxy": proxy_lines, "out": out,
                      "errors": [e for e in errors if "8081" in e], "args": proxy_args()}))

asyncio.run(main())
"""

POLICY_DIR = "/tmp/chrome-policy"
POLICY_SRC = f"{APP}/docker/at-runner-chrome-policy.json"


def set_policy(body, extra=None):
    """Install (body = text) or remove (None) the runner's Chrome policy, as docker/at-runner.sh does."""
    shutil.rmtree(POLICY_DIR, ignore_errors=True)
    if body is not None:
        os.makedirs(POLICY_DIR)
        with open(os.path.join(POLICY_DIR, "at-runner.json"), "w") as f:
            f.write(body)
        if extra:
            with open(os.path.join(POLICY_DIR, extra), "w") as f:
                f.write("{}")


def run_chrome_script(name, script, *args, timeout=120):
    env = dict(os.environ, DISPLAY=":97", SCRAPER_PROXY="http://127.0.0.1:3128",
               TMPDIR=WORK, XDG_CACHE_HOME=WORK, XDG_CONFIG_HOME=WORK)
    res = subprocess.run([sys.executable, "-u", script, *args], env=env, capture_output=True, text=True, timeout=timeout, cwd=WORK)
    last = [l for l in res.stdout.splitlines() if l.startswith("{")]
    check(last, f"{name}: no result: {res.stdout[-300:]} {res.stderr[-500:]}")
    return json.loads(last[-1]) if last else None


@case("q browser boundary (real Chrome via nodriver, public https page): with the runner's policy Chrome denies loopback and local access and sends no HTTP request to loopback by img, fetch, iframe, WebSocket, redirect or http navigation, while the page's own proxied loads work; same override with access allowed instead of denied, they all go out")
def _():
    script = write("boundary.py", BOUNDARY_JS)
    cert, key = os.path.join(WORK, "t.crt"), os.path.join(WORK, "t.key")
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=test.example",
                    "-addext", "subjectAltName=DNS:test.example", "-keyout", key, "-out", cert], check=True, capture_output=True)
    xvfb = subprocess.Popen(["Xvfb", ":97", "-screen", "0", "1280x800x24", "-nolisten", "tcp"],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    policy = json.load(open(POLICY_SRC))
    # the control keeps the proxy-as-public override and only turns the denials into permissions
    control = {"LocalNetworkAccessIpAddressSpaceOverrides": policy["LocalNetworkAccessIpAddressSpaceOverrides"],
               "LoopbackNetworkAllowedForUrls": ["*"], "LocalNetworkAllowedForUrls": ["*"]}
    nolna = dict(policy, **{"LoopbackNetworkBlockedForUrls": [], "LocalNetworkBlockedForUrls": []})
    try:
        time.sleep(1.5)
        results = {}
        for name, body in (("runner", policy), ("control", control), ("denials-removed", nolna)):
            set_policy(json.dumps(body))
            got = run_chrome_script(name, script, cert, key)
            results[name] = got
            print(f"  {name}: direct {[l.split()[1] for l in got['direct'] if ' ' in l]} tcp-only {got['tcp_only']} tls-hello {got['tls_hello']} {got['out']}", flush=True)
            check(got["out"].get("secure") is True, f"{name}: not a secure context: {got['out']}")
            check(got["errors"] == [], f"{name}: direct server errors {got['errors']}")
        run, ctl = results["runner"], results["control"]
        check(not any("--proxy-bypass-list" in a for a in run["args"]), f"runner args {run['args']}")
        check(run["direct"] == [], f"runner: direct requests {run['direct']}")
        check(run["out"]["perm"] == {"loopback-network": "denied", "local-network": "denied"}, f"runner permissions {run['out']['perm']}")
        check(run["out"]["fetches"] == {"ip": "rejected", "ip2": "rejected", "own": "ok"}, f"runner fetches {run['out']['fetches']}")
        proxied = " ".join(run["proxy"])
        for want in ("/page ", "/ok-img ", "/ok-js ", "/ok-fetch ", "/redir "):
            check(want in proxied, f"runner: {want} not loaded through the proxy: {run['proxy']}")
        sent = " ".join(ctl["direct"])
        for want in ("/img-ip ", "/img-name ", "/img-ip2 ", "/img-dns ", "/frame2 ", "/frame-name ", "/fetch-ip ",
                     "/fetch-ip2 ", "/ws ", "/ws2 ", "/redirected ", "/nav-ip ", "/nav2 ", "/nav-any "):
            check(want in sent, f"control: {want.strip()} not sent: {ctl['direct']}")
        check(ctl["out"]["perm"].get("loopback-network") == "granted", f"control permissions {ctl['out']['perm']}")
        # without the two denials Chrome would ask: the runner's "denied" comes from them
        check(results["denials-removed"]["out"]["perm"].get("loopback-network") == "prompt",
              f"denials removed: permissions {results['denials-removed']['out']['perm']}")
    finally:
        set_policy(None)
        xvfb.terminate()
        xvfb.wait()


PROFILE_JS = r"""
import asyncio, importlib.util, json, socket, sys, threading
sys.path.insert(0, "/app/scripts")
spec = importlib.util.spec_from_file_location("atf", "/app/scripts/autotrader-fetch.py")
atf = importlib.util.module_from_spec(spec); spec.loader.exec_module(atf)
cookies = []

def serve_proxy():
    s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.bind(("127.0.0.1", 3128)); s.listen(50)
    while True:
        c, _ = s.accept()
        try:
            req = c.recv(8192).decode(errors="replace")
            if "test.example/page" in req.split("\r\n")[0]:
                cookies.append([h for h in req.split("\r\n") if h.lower().startswith("cookie:")])
                body = b"<html><body>ok</body></html>"
                c.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nSet-Cookie: kept=1; Max-Age=86400; Path=/\r\nContent-Length: %d\r\nConnection: close\r\n\r\n" % len(body) + body)
            else:
                c.sendall(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
        finally:
            c.close()

async def short_run(browser, cdp, years, max_pages):  # a blocked run: one page, then exit 2
    await browser.get("http://test.example/page")
    await asyncio.sleep(2)
    return 2

atf.run = short_run
closes = []
real_close = atf.close_browser

async def timed_close(*a):
    t0 = asyncio.get_running_loop().time()
    ok = await real_close(*a)
    closes.append([ok, round(asyncio.get_running_loop().time() - t0, 2)])
    return ok

atf.close_browser = timed_close
threading.Thread(target=serve_proxy, daemon=True).start()
code = asyncio.run(atf.main(["x", "--profile-dir", sys.argv[1]]))  # the fetcher's own start and shutdown
print(json.dumps({"cookies": cookies, "code": code, "closes": closes}), flush=True)
"""


@case("r kept profile: the runner passes --profile-dir /profile/chrome; a cookie set in a short run through the fetcher's own shutdown, with the group killed at once as the runner does, is sent in the next; a stale lock from another host and the caches are cleared; the profile stays")
def _():
    import importlib.util
    spec = importlib.util.spec_from_file_location("atr", RUNNER)
    atr = importlib.util.module_from_spec(spec)
    saved = os.environ.pop("AT_RUNNER_TEST", None)
    try:
        spec.loader.exec_module(atr)
    finally:
        if saved is not None:
            os.environ["AT_RUNNER_TEST"] = saved
    cmd = atr.fetch_cmd("2023-2027")
    check(cmd[-2:] == ["--profile-dir", "/profile/chrome"], f"fetch command {cmd}")
    script = write("profile.py", PROFILE_JS)
    path = os.path.join(WORK, "kept-profile")
    xvfb = subprocess.Popen(["Xvfb", ":97", "-screen", "0", "1280x800x24", "-nolisten", "tcp"],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def once(label):
        p = subprocess.Popen([sys.executable, "-u", script, path], start_new_session=True, cwd=WORK, text=True,
                             env=dict(os.environ, DISPLAY=":97", SCRAPER_PROXY="http://127.0.0.1:3128"),
                             stdout=open(os.path.join(WORK, label), "w"), stderr=subprocess.STDOUT)
        try:
            p.wait(60)
        finally:
            try:  # the runner kills what is left of the group as soon as the fetcher has exited
                os.killpg(p.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        text = open(os.path.join(WORK, label)).read()
        last = [l for l in text.splitlines() if l.startswith("{")]
        check(last, f"{label}: no result: {text[-600:]}")
        out = json.loads(last[-1])
        check(out["code"] == 2, f"{label}: exit code {out['code']}")
        print(f"  {label}: clean close {out['closes']}", flush=True)
        check(out["closes"] and all(ok and t < 3 for ok, t in out["closes"]), f"{label}: Chrome did not close cleanly: {out['closes']}")
        return out["cookies"]

    try:
        time.sleep(1.5)
        first = once("run1")
        check(first == [[]], f"first run sent a cookie: {first}")
        # what an earlier container leaves behind: a lock naming another host, and caches
        lock = os.path.join(path, "SingletonLock")
        if os.path.lexists(lock):
            os.unlink(lock)
        os.symlink("other-container-123", lock)
        stale = os.path.join(path, "Default", "Cache", "x")
        os.makedirs(stale, exist_ok=True)
        second = once("run2")
        check(len(second) == 1 and any("kept=1" in h for h in second[0]), f"second run did not send the cookie: {second}")
        check(not os.path.exists(stale), "cache not cleared")
        check(os.path.isdir(path), "profile removed")
    finally:
        xvfb.terminate()
        xvfb.wait()


if __name__ == "__main__":
    only = sys.argv[1:]
    for c in CASES:
        if not only or any(c.__name__.startswith(o) for o in only):
            c()
    print(f"{len(CASES) - len(FAILS)} passed, {len(FAILS)} failed" + (f": {FAILS}" if FAILS else ""), flush=True)
    sys.exit(1 if FAILS else 0)

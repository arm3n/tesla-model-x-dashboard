#!/bin/sh
# Offline test of docker/start.sh's car-site proxy branch, with stub programs on PATH.
# Linux only (stubs make unix sockets with python3). Run as root in a disposable
# container (start.sh uses fixed paths under /tmp and /data). No network, no Tailscale.
# Cleanup stops only processes whose pids the stubs recorded themselves.
# Exit 0 = every case passed.
set -u
ROOT=$(cd "$(dirname "$0")/.." && pwd)
SENT="tskey-auth-SENTINEL$$x-must-not-leak"
W=$(mktemp -d)
B="$W/bin"
FAIL=0

# Helper used by stubs: listen on a unix socket at $1 for 120 s, recording its own pid.
cat > "$W/sock.py" <<'PYEOF'
import os, socket, sys, time
p, pids = sys.argv[1], sys.argv[2]
with open(pids, "a") as f:
    f.write(f"{os.getpid()}\n")
os.makedirs(os.path.dirname(p), exist_ok=True)
s = socket.socket(socket.AF_UNIX)
s.bind(p)
s.listen()
time.sleep(120)
PYEOF

# $1 tailscaled (ok|nosock)  $2 `tailscale up` (ok|fail|hang)  $3 `tailscale status` (ok|fail|hang)  $4 socat (ok|die)
stubs() {
  rm -rf "$B" "$W/rec"
  mkdir -p "$B" "$W/rec"
  for p in Xvfb tailscaled tailscale socat bun tini; do
    printf '#!/bin/sh\necho "%s $*" >> "%s/rec/argv"\nenv > "%s/rec/env.%s.$$"\n' "$p" "$W" "$W" "$p" > "$B/$p"
  done
  printf 'echo $$ >> "%s/pids"\nexec python3 "%s/sock.py" /tmp/.X11-unix/X99 "%s/pids"\n' "$W" "$W" "$W" >> "$B/Xvfb"
  printf 'echo $$ > "%s/rec/tsdpid"\necho $$ >> "%s/pids"\n' "$W" "$W" >> "$B/tailscaled"
  if [ "$1" = ok ]; then
    printf 'exec python3 "%s/sock.py" /tmp/tailscaled.sock "%s/pids"\n' "$W" "$W" >> "$B/tailscaled"
  else
    printf 'exec sleep 120\n' >> "$B/tailscaled"
  fi
  # tailscale: on `up`, check the key file (content, mode) and remember its path; never print the key
  printf 'R="%s/rec"\ncase " $* " in\n' "$W" >> "$B/tailscale"
  printf '  *" up "*)\n' >> "$B/tailscale"
  printf '    f=$(echo "$*" | sed -n "s/.*--auth-key=file:\\([^ ]*\\).*/\\1/p")\n' >> "$B/tailscale"
  printf '    echo "$f" > "$R/keyfile"; stat -c %%a "$f" > "$R/keymode" 2>/dev/null\n' >> "$B/tailscale"
  printf '    [ -n "$f" ] && [ "$(cat "$f")" = "%s" ] && echo match > "$R/keyok"\n' "$SENT" >> "$B/tailscale"
  case "$2" in
    ok) printf '    exit 0 ;;\n' >> "$B/tailscale" ;;
    fail) printf '    echo "backend error" >&2; exit 1 ;;\n' >> "$B/tailscale" ;;
    hang) printf '    echo $$ >> "%s/pids"; exec sleep 30 ;;\n' "$W" >> "$B/tailscale" ;;
  esac
  case "$3" in
    ok) printf '  *" status "*) exit 0 ;;\n' >> "$B/tailscale" ;;
    fail) printf '  *" status "*) exit 1 ;;\n' >> "$B/tailscale" ;;
    hang) printf '  *" status "*) echo $$ >> "%s/pids"; exec sleep 30 ;;\n' "$W" >> "$B/tailscale" ;;
  esac
  printf 'esac\nexit 0\n' >> "$B/tailscale"
  if [ "$4" = ok ]; then
    printf 'echo $$ >> "%s/pids"\nexec sleep 120\n' "$W" >> "$B/socat"
  else
    printf 'exit 1\n' >> "$B/socat"
  fi
  # tini: pass-through like the real one (drop "--", exec the rest)
  printf '[ "$1" = -- ] && shift\nexec "$@"\n' >> "$B/tini"
  printf 'exit 0\n' >> "$B/bun"
  chmod +x "$B"/*
}

cleanup() {
  if [ -f "$W/pids" ]; then
    for p in $(cat "$W/pids"); do kill "$p" 2>/dev/null; done
    rm -f "$W/pids"
  fi
  rm -f /tmp/tailscaled.sock /tmp/.X11-unix/X99 /tmp/tailscaled.log /tmp/socat.log
}

# $1 = case name, $2 = TS_AUTHKEY value or "-" for unset, $3 = timeout for `up` and `status` (s),
# $4 = a SCRAPER_PROXY value the host presets ("" for none; start.sh must drop it)
run() {
  if [ "$2" = - ]; then
    env -u TS_AUTHKEY -u SCRAPER_PROXY ${4:+SCRAPER_PROXY=$4} PATH="$B:$PATH" DASHBOARD_PASSWORD=x \
      TS_UP_TIMEOUT="$3" TS_STATUS_TIMEOUT="$3" sh "$ROOT/docker/start.sh" > "$W/out.$1" 2>&1
  else
    env -u SCRAPER_PROXY ${4:+SCRAPER_PROXY=$4} PATH="$B:$PATH" DASHBOARD_PASSWORD=x TS_AUTHKEY="$2" \
      TS_UP_TIMEOUT="$3" TS_STATUS_TIMEOUT="$3" sh "$ROOT/docker/start.sh" > "$W/out.$1" 2>&1
  fi
  sed 's/^/  | /' "$W/out.$1"
}

dead() { # pid not running (gone or zombie)
  st=$(awk '{print $3}' "/proc/$1/stat" 2>/dev/null)
  [ -z "$st" ] || [ "$st" = Z ]
}

# $1 = case name, $2 = proxy expected (yes|no), $3 = `tailscale up` expected (yes|no)
check() {
  ok=1
  bunenv=$(ls "$W"/rec/env.bun.* 2>/dev/null | head -n 1)
  tinienv=$(ls "$W"/rec/env.tini.* 2>/dev/null | head -n 1)
  if [ -z "$bunenv" ] || [ -z "$tinienv" ]; then
    echo "  dashboard (tini -> bun) did not start"; ok=0
  else
    grep -qx 'tini -- bun run start' "$W/rec/argv" || { echo "  not started as: tini -- bun run start"; ok=0; }
    if [ "$2" = yes ]; then
      grep -qx 'SCRAPER_PROXY=http://127.0.0.1:3128' "$bunenv" || { echo "  SCRAPER_PROXY not set for the dashboard"; ok=0; }
    else
      if grep -q '^SCRAPER_PROXY=' "$bunenv"; then echo "  SCRAPER_PROXY set but should not be"; ok=0; fi
    fi
  fi
  if grep -q '^TS_AUTHKEY=' "$W"/rec/env.* 2>/dev/null; then echo "  TS_AUTHKEY in a child's environment"; ok=0; fi
  if grep -rqF "$SENT" "$W/rec" "$W/out.$1" /tmp/tailscaled.log /tmp/socat.log 2>/dev/null; then echo "  sentinel key found in argv/env/output/log"; ok=0; fi
  n=$(grep -c '^tailscale ' "$W/rec/argv")
  s=$(grep '^tailscale ' "$W/rec/argv" | grep -c -- '--socket=/tmp/tailscaled.sock')
  [ "$n" = "$s" ] || { echo "  tailscale calls with --socket: $s of $n"; ok=0; }
  if [ "$3" = yes ]; then
    grep -q '^tailscale .* up ' "$W/rec/argv" || { echo "  tailscale up not called"; ok=0; }
    [ -f "$W/rec/keyok" ] || { echo "  key file did not hold the key"; ok=0; }
    [ "$(cat "$W/rec/keymode" 2>/dev/null)" = 600 ] || { echo "  key file mode not 600"; ok=0; }
    kf=$(cat "$W/rec/keyfile" 2>/dev/null)
    if [ -z "$kf" ] || [ -e "$kf" ] || [ -e "$(dirname "$kf")" ]; then echo "  key file or its directory left behind"; ok=0; fi
  else
    if grep -q '^tailscale ' "$W/rec/argv" 2>/dev/null; then echo "  tailscale CLI was called"; ok=0; fi
  fi
  if [ "$2" = yes ]; then
    grep -q '^tailscale .* status' "$W/rec/argv" || { echo "  tailscale status not called"; ok=0; }
    grep -qx 'socat TCP-LISTEN:3128,bind=127.0.0.1,fork,reuseaddr EXEC:tailscale --socket=/tmp/tailscaled.sock nc nas-car-proxy 3128' "$W/rec/argv" \
      || { echo "  socat relay not started as expected"; ok=0; }
  elif [ -f "$W/rec/tsdpid" ] && ! dead "$(cat "$W/rec/tsdpid")"; then
    echo "  tailscaled still running after a failure"; ok=0
  fi
  if [ "$ok" = 1 ]; then echo "PASS $1"; else echo "FAIL $1"; FAIL=$((FAIL + 1)); fi
}

#     tailscaled up   status socat    case          key       timeout preset              proxy up
stubs ok        ok   ok     ok;  run nokey        -         60 "";                   check nokey        no  no;  cleanup
stubs ok        ok   ok     ok;  run nokey_preset -         60 http://127.0.0.1:9;   check nokey_preset no  no;  cleanup
stubs ok        ok   ok     ok;  run success      "$SENT"   60 http://127.0.0.1:9;   check success      yes yes; cleanup
stubs ok        fail ok     ok;  run upfail       "$SENT"   60 "";                   check upfail       no  yes; cleanup
stubs ok        hang ok     ok;  run uphang       "$SENT"   2  "";                   check uphang       no  yes; cleanup
stubs ok        ok   fail   ok;  run statusfail   "$SENT"   60 "";                   check statusfail   no  yes; cleanup
stubs ok        ok   hang   ok;  run statushang   "$SENT"   2  "";                   check statushang   no  yes; cleanup
stubs ok        ok   ok     die; run socatdies    "$SENT"   60 "";                   check socatdies    no  yes; cleanup
stubs nosock    ok   ok     ok;  run nosocket     "$SENT"   60 "";                   check nosocket     no  no;  cleanup

rm -rf "$W"
echo "RESULT: $FAIL failed"
[ "$FAIL" = 0 ]

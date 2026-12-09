#!/bin/sh
# Container start: refuse to run without a login, start a virtual display for
# Chrome, then run the dashboard on all interfaces with the database on the volume.
set -eu

if [ -z "${DASHBOARD_PASSWORD:-}" ]; then
  echo "DASHBOARD_PASSWORD is not set; refusing to start a public server without a login." >&2
  exit 1
fi

# Take the Tailscale key (if any) out of the environment before any process starts.
ts_key="${TS_AUTHKEY:-}"
unset TS_AUTHKEY
# Only this script sets the browser proxy.
unset SCRAPER_PROXY

rm -f /tmp/.X99-lock /tmp/.X11-unix/X99
Xvfb :99 -screen 0 1920x1080x24 -nolisten tcp &

# Wait up to 10 s for the display's socket
i=0
while [ ! -S /tmp/.X11-unix/X99 ]; do
  i=$((i + 1))
  if [ "$i" -gt 100 ]; then
    echo "Xvfb did not start within 10 s." >&2
    exit 1
  fi
  sleep 0.1
done

mkdir -p /data
export DISPLAY=:99 HOST=0.0.0.0 DASHBOARD_DB=/data/listings.db
# Car-site proxy (only when the host sets TS_AUTHKEY): join the tailnet in
# userspace mode and relay 127.0.0.1:3128 to the home proxy, so the browser
# sources' Chrome traffic leaves from the home connection (scripts/proxy_args.py).
# The key goes only into a private file for `tailscale up`; no process gets it
# in its arguments or environment, and the final exec below replaces this
# process's environment (PID 1's /proc/1/environ) with one without it. Every
# Tailscale step is time-bounded; any failure stops what was started, logs one
# line and starts without the proxy. The dashboard never fails to start because of this.
start_car_proxy() {
  S=/tmp/tailscaled.sock
  rm -f "$S"
  tailscaled --tun=userspace-networking --state=mem: --socket="$S" >/tmp/tailscaled.log 2>&1 &
  ts_pid=$!
  n=0
  while [ ! -S "$S" ]; do
    n=$((n + 1))
    if [ "$n" -gt 150 ]; then
      echo "car-site proxy: tailscaled did not start within 15 s; starting without it" >&2
      kill "$ts_pid" 2>/dev/null || true
      return 1
    fi
    sleep 0.1
  done
  kd=$(mktemp -d) || { echo "car-site proxy: no temp dir; starting without it" >&2; kill "$ts_pid" 2>/dev/null || true; return 1; }
  (umask 077 && printf '%s' "$ts_key" > "$kd/key")
  rc=0
  timeout -k 5 "${TS_UP_TIMEOUT:-60}" tailscale --socket="$S" up --auth-key="file:$kd/key" --hostname=railway-dashboard --accept-dns=false >/dev/null 2>&1 || rc=$?
  rm -rf "$kd"
  if [ "$rc" -ne 0 ]; then
    echo "car-site proxy: tailscale up failed (exit $rc); starting without it" >&2
    kill "$ts_pid" 2>/dev/null || true
    return 1
  fi
  rc=0
  timeout -k 5 "${TS_STATUS_TIMEOUT:-10}" tailscale --socket="$S" status >/dev/null 2>&1 || rc=$?
  if [ "$rc" -ne 0 ]; then
    echo "car-site proxy: tailscale status failed (exit $rc); starting without it" >&2
    kill "$ts_pid" 2>/dev/null || true
    return 1
  fi
  socat TCP-LISTEN:3128,bind=127.0.0.1,fork,reuseaddr EXEC:"tailscale --socket=$S nc nas-car-proxy 3128" >/tmp/socat.log 2>&1 &
  so_pid=$!
  sleep 1
  if ! kill -0 "$so_pid" 2>/dev/null; then
    echo "car-site proxy: relay exited at start; starting without it" >&2
    kill "$ts_pid" 2>/dev/null || true
    return 1
  fi
  echo "car-site proxy: relay started on 127.0.0.1:3128 to nas-car-proxy"
  return 0
}

if [ -n "$ts_key" ]; then
  if start_car_proxy; then
    export SCRAPER_PROXY=http://127.0.0.1:3128
  fi
fi
ts_key=

# One browser (Chrome) source at a time unless the host sets another value:
# several Chrome trees at once hit the container's process limit.
export BROWSER_CONCURRENCY="${BROWSER_CONCURRENCY:-1}"
# tini becomes PID 1 here (reaps children, forwards signals) with this scrubbed environment.
exec tini -- bun run start

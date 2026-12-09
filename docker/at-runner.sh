#!/bin/sh
# Entrypoint of the NAS Autotrader runner container (car-at-runner). The image is
# the dashboard image; compose sets SCRAPER_PROXY=http://127.0.0.1:3128, a
# read-only root with tmpfs /tmp (16g limit: Chrome sizes its storage quota from
# it, and a small quota got the Autotrader block page) and /root, and no
# capabilities. The image links Chrome's managed-policy folder to
# /tmp/chrome-policy (absent on Railway); the runner's loopback policy goes there.
# at_runner.py refuses to start without the proxy setting and the policy.
set -eu

# Leftovers from an earlier container life (tmpfs is normally empty here).
rm -f /tmp/.X99-lock /tmp/.X11-unix/X99
rm -rf /tmp/at-run-*

mkdir -p /tmp/chrome-policy
cp /app/docker/at-runner-chrome-policy.json /tmp/chrome-policy/at-runner.json

Xvfb :99 -screen 0 1920x1080x24 -nolisten tcp >/dev/null 2>&1 &
i=0
while [ ! -S /tmp/.X11-unix/X99 ]; do
  i=$((i + 1))
  if [ "$i" -gt 100 ]; then
    echo "at-runner: Xvfb did not start within 10 s" >&2
    exit 1
  fi
  sleep 0.1
done

# tini reaps every orphan; at_runner.py exits after one run and Docker restarts the container.
exec tini -- python -u /app/scripts/at_runner.py

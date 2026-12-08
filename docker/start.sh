#!/bin/sh
# Container start: refuse to run without a login, start a virtual display for
# Chrome, then run the dashboard on all interfaces with the database on the volume.
set -eu

if [ -z "${DASHBOARD_PASSWORD:-}" ]; then
  echo "DASHBOARD_PASSWORD is not set; refusing to start a public server without a login." >&2
  exit 1
fi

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
# One browser (Chrome) source at a time unless the host sets another value:
# several Chrome trees at once hit the container's process limit.
export BROWSER_CONCURRENCY="${BROWSER_CONCURRENCY:-1}"
exec bun run start

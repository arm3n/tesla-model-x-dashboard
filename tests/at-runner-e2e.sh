#!/bin/sh
# Runs tests/at_runner_e2e.py in the dashboard image, offline and hardened like
# the NAS runner container. Needs Docker and a built image:
#   docker build -t car-at-runner-test .
#   sh tests/at-runner-e2e.sh car-at-runner-test [case-prefix ...]
set -eu
IMAGE=${1:?image}
shift
exec docker run --rm --network none --init \
  --cap-drop=ALL --security-opt no-new-privileges --read-only \
  --tmpfs /tmp:rw,size=1g,mode=1777 --tmpfs /root:rw,size=64m --tmpfs /profile:rw,size=256m,mode=1777 \
  --shm-size 1g --memory 2g --memory-swap 2g \
  "$IMAGE" python -u /app/tests/at_runner_e2e.py "$@"

"""Chrome proxy arguments for the browser scrapers (hosted server only).

On the hosted server, docker/start.sh may set SCRAPER_PROXY=http://127.0.0.1:3128,
a local relay to the home car-site proxy. Then Chrome sends all its traffic
through it (host names are resolved by the proxy) and WebRTC may not use UDP
outside the proxy. Unset (home, Windows): no arguments, behaviour unchanged.
Any other value is ignored with one stderr line.

Chrome still connects directly to localhost, loopback and link-local addresses
(its implicit proxy bypass). The NAS Autotrader runner stops page requests to them
with a Chrome policy instead (docker/at-runner-chrome-policy.json);
--proxy-bypass-list=<-loopback> is not used: every Autotrader load with it got the
block page (4 of 4, cause not isolated; G9-AT-NAS rollout, 2026-12-09).
"""
import json
import os
import re
import sys

_LOCAL = re.compile(r"\Ahttp://127\.0\.0\.1:([1-9][0-9]{0,4})\Z")


def proxy_args(env=None):
    env = os.environ if env is None else env
    value = env.get("SCRAPER_PROXY", "")
    if not value:
        return []
    m = _LOCAL.match(value)
    if not m or not 1 <= int(m.group(1)) <= 65535:
        print("[proxy] SCRAPER_PROXY ignored: not an http://127.0.0.1:<port> address", file=sys.stderr)
        return []
    return ["--proxy-server=" + value, "--webrtc-ip-handling-policy=disable_non_proxied_udp"]


if __name__ == "__main__":
    print(json.dumps(proxy_args()))

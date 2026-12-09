"""Chrome proxy arguments for the browser scrapers (hosted server only).

On the hosted server, docker/start.sh may set SCRAPER_PROXY=http://127.0.0.1:3128,
a local relay to the home car-site proxy. Then Chrome sends all its traffic
through it (host names are resolved by the proxy) and WebRTC may not use UDP
outside the proxy. Unset (home, Windows): no arguments, behaviour unchanged.
Any other value is ignored with one stderr line.

On the NAS Autotrader runner (docker/at-runner.sh), AT_RUNNER_BYPASS_LOOPBACK=1
also adds --proxy-bypass-list=<-loopback>: Chrome then sends localhost, loopback
and link-local requests through the proxy too, instead of its implicit direct
connections. It has no effect without a valid SCRAPER_PROXY.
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
    args = ["--proxy-server=" + value, "--webrtc-ip-handling-policy=disable_non_proxied_udp"]
    if env.get("AT_RUNNER_BYPASS_LOOPBACK") == "1":
        args.append("--proxy-bypass-list=<-loopback>")
    return args


if __name__ == "__main__":
    print(json.dumps(proxy_args()))

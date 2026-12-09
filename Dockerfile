# Tesla dashboard for a hosted container (Railway). The local Windows setup does not use this file.
FROM oven/bun:1.3.14-debian@sha256:9dba1a1b43ce28c9d7931bfc4eb00feb63b0114720a0277a8f939ae4dfc9db6f

ENV DEBIAN_FRONTEND=noninteractive

# Python, a virtual display, ps, tini, and Google Chrome from Google's apt repository
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      python3 python3-venv xvfb curl ca-certificates gnupg procps tini xz-utils \
 && curl -fsSL https://dl.google.com/linux/linux_signing_key.pub | gpg --dearmor -o /usr/share/keyrings/google-chrome.gpg \
 && echo "deb [arch=amd64 signed-by=/usr/share/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" > /etc/apt/sources.list.d/google-chrome.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends google-chrome-stable \
 && rm -rf /var/lib/apt/lists/* \
 && google-chrome --version

# Tailscale (userspace mode, for the optional car-site proxy in docker/start.sh) and socat,
# from Tailscale's signed apt repository for this Debian release
RUN . /etc/os-release \
 && curl -fsSL "https://pkgs.tailscale.com/stable/debian/${VERSION_CODENAME}.noarmor.gpg" -o /usr/share/keyrings/tailscale-archive-keyring.gpg \
 && curl -fsSL "https://pkgs.tailscale.com/stable/debian/${VERSION_CODENAME}.tailscale-keyring.list" -o /etc/apt/sources.list.d/tailscale.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends tailscale socat \
 && rm -rf /var/lib/apt/lists/* \
 && tailscale version && tailscaled --version && socat -V | head -2

# Node.js (runs the TypeScript runner natively; needs 22.18+), checked against its published SHA-256
ARG NODE_VERSION=22.23.5
ARG NODE_SHA256=cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8
RUN curl -fsSLo /tmp/node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
 && echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c - \
 && tar -xJf /tmp/node.tar.xz -C /opt \
 && rm /tmp/node.tar.xz \
 && ln -s "/opt/node-v${NODE_VERSION}-linux-x64/bin/node" /usr/local/bin/node \
 && test "$(node --version)" = "v${NODE_VERSION}"

# nodriver in a venv (Debian blocks a system-wide pip install); the venv's python comes first on PATH
RUN python3 -m venv /opt/venv \
 && /opt/venv/bin/pip install --no-cache-dir nodriver==0.50.99
ENV PATH="/opt/venv/bin:${PATH}"
RUN python -c "import importlib.metadata as m; print('nodriver', m.version('nodriver'))"

WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY . .
RUN sed -i 's/\r$//' docker/start.sh docker/at-runner.sh && chmod +x docker/start.sh docker/at-runner.sh
# NAS Autotrader runner only: docker/at-runner.sh puts its Chrome policy in /tmp/chrome-policy.
# On Railway that folder does not exist, so Chrome there has no managed policy.
RUN rm -rf /etc/opt/chrome/policies/managed && mkdir -p /etc/opt/chrome/policies \
 && ln -s /tmp/chrome-policy /etc/opt/chrome/policies/managed
# Mount point for the runner's kept Chrome profile (the NAS container's root is read-only).
RUN mkdir -p /profile

# start.sh runs as PID 1 and ends with `exec tini -- bun run start`, so PID 1's
# environment no longer holds TS_AUTHKEY once the dashboard runs.
CMD ["/app/docker/start.sh"]

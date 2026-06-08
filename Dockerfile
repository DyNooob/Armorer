FROM rust:1-bookworm AS rust-builder

WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
RUN cargo build --release --package armorer-gateway
RUN cargo install armorer-guard --locked --force --version 0.2.4 && \
    /usr/local/cargo/bin/armorer-guard --version

FROM node:24-bookworm-slim

WORKDIR /app

ARG GIT_SHA=unknown
ARG BUILD_TIME=unknown
ARG CODEX_CLI_VERSION=0.133.0
ARG AGENT_BROWSER_VERSION=0.27.1

ENV PATH="/root/.local/bin:/root/bin:${PATH}"
ENV AGENT_BROWSER_EXECUTABLE_PATH="/usr/bin/chromium"

RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates chromium curl git g++ make python3 xz-utils; \
    apt-get clean; \
    rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*

RUN set -eux; \
    arch="$(dpkg --print-architecture)"; \
    case "$arch" in \
      amd64) docker_arch="x86_64"; buildx_arch="amd64" ;; \
      arm64) docker_arch="aarch64"; buildx_arch="arm64" ;; \
      *) echo "Unsupported architecture: $arch" >&2; exit 1 ;; \
    esac; \
    curl --http1.1 -fL -C - --retry 12 --retry-all-errors --retry-delay 2 --connect-timeout 30 --max-time 3600 "https://download.docker.com/linux/static/stable/${docker_arch}/docker-29.3.0.tgz" -o /tmp/docker.tgz; \
    tar -xzf /tmp/docker.tgz -C /tmp; \
    install -m 0755 /tmp/docker/docker /usr/local/bin/docker; \
    mkdir -p /usr/local/libexec/docker/cli-plugins; \
    curl --http1.1 -fL -C - --retry 12 --retry-all-errors --retry-delay 2 --connect-timeout 30 --max-time 3600 "https://github.com/docker/buildx/releases/download/v0.23.0/buildx-v0.23.0.linux-${buildx_arch}" -o /usr/local/libexec/docker/cli-plugins/docker-buildx; \
    curl --http1.1 -fL -C - --retry 12 --retry-all-errors --retry-delay 2 --connect-timeout 30 --max-time 3600 "https://github.com/docker/compose/releases/download/v2.35.1/docker-compose-linux-${docker_arch}" -o /usr/local/libexec/docker/cli-plugins/docker-compose; \
    chmod +x /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-compose; \
    rm -rf /tmp/docker /tmp/docker.tgz

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY scripts ./scripts
COPY packages ./packages
COPY catalog ./catalog
COPY web/armorer-ui-selfhost ./web/armorer-ui-selfhost
COPY --from=rust-builder /src/target/release/armorer-gateway /usr/local/bin/armorer-gateway
COPY --from=rust-builder /usr/local/cargo/bin/armorer-guard /usr/local/bin/armorer-guard

RUN corepack enable && pnpm install --frozen-lockfile && pnpm build && pnpm --filter armorer-ui-selfhost build
RUN npm install -g "@openai/codex@${CODEX_CLI_VERSION}" && codex --version
RUN npm install -g "agent-browser@${AGENT_BROWSER_VERSION}" && \
    if [ "$(dpkg --print-architecture)" != "arm64" ]; then agent-browser install --with-deps; fi && \
    agent-browser doctor --offline --quick --json && \
    agent-browser --version

ENV NODE_ENV=production
ENV PORT=3000
ENV ARMORER_GUARD_BIN=/usr/local/bin/armorer-guard
ENV ARMORER_IMAGE_SHA="${GIT_SHA}"
ENV ARMORER_IMAGE_BUILD_TIME="${BUILD_TIME}"
ENV ARMORER_INSTALL_ROOT=/app/installed

RUN mkdir -p /root/.armorer /app/installed
VOLUME /root/.armorer
VOLUME /app/installed

EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=30s --retries=5 \
    CMD curl -fsS http://127.0.0.1:3000/api/healthz || exit 1
ENTRYPOINT ["pnpm"]
CMD ["start"]

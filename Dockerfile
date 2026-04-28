FROM rust:1.76 AS guard-builder

WORKDIR /build
COPY Cargo.toml /build/
COPY rust/ /build/rust/
RUN cargo build --release -p armorer-guard

FROM python:3.12

WORKDIR /app

# Install system dependencies
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        git; \
    apt-get clean; \
    rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*

# Install Docker CLI + Compose/Buildx plugins directly so the container can talk
# to the host daemon over the mounted socket without depending on distro packaging.
RUN set -eux; \
    arch="$(dpkg --print-architecture)"; \
    case "$arch" in \
        amd64) docker_arch="x86_64"; buildx_arch="amd64" ;; \
        arm64) docker_arch="aarch64"; buildx_arch="arm64" ;; \
        *) echo "Unsupported architecture: $arch" >&2; exit 1 ;; \
    esac; \
    curl -fsSL "https://download.docker.com/linux/static/stable/${docker_arch}/docker-29.3.0.tgz" \
        -o /tmp/docker.tgz; \
    tar -xzf /tmp/docker.tgz -C /tmp; \
    install -m 0755 /tmp/docker/docker /usr/local/bin/docker; \
    mkdir -p /usr/local/libexec/docker/cli-plugins; \
    curl -fsSL "https://github.com/docker/buildx/releases/download/v0.23.0/buildx-v0.23.0.linux-${buildx_arch}" \
        -o /usr/local/libexec/docker/cli-plugins/docker-buildx; \
    curl -fsSL "https://github.com/docker/compose/releases/download/v2.35.1/docker-compose-linux-${docker_arch}" \
        -o /usr/local/libexec/docker/cli-plugins/docker-compose; \
    chmod +x /usr/local/libexec/docker/cli-plugins/docker-buildx; \
    chmod +x /usr/local/libexec/docker/cli-plugins/docker-compose; \
    rm -rf /tmp/docker /tmp/docker.tgz

# Install python dependencies
RUN pip install --no-cache-dir \
    openai-agents \
    python-dotenv \
    rich \
    questionary \
    InquirerPy \
    pyyaml \
    google-genai \
    typer \
    keyring \
    keyrings.alt \
    pycryptodome \
    watchdog \
    duckduckgo-search \
    openai \
    anthropic \
    boto3

# Copy source code
COPY src/ /app/src
COPY pyproject.toml /app/
COPY README.md /app/
COPY Cargo.toml /app/
COPY rust/ /app/rust/
COPY --from=guard-builder /build/target/release/armorer-guard /usr/local/bin/armorer-guard
ENV PYTHONPATH=/app/src

# Install the project itself to get the 'armorer' command.
RUN pip install -e .

# Set up persistent config directory
RUN mkdir -p /root/.armorer
VOLUME /root/.armorer
VOLUME /app/installed

# Entrypoint is the armorer CLI
ENTRYPOINT ["python", "src/armorer/main.py"]

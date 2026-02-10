FROM python:3.12-slim

WORKDIR /app

# Install system dependencies
RUN apt-get update && apt-get install -y \
    git \
    curl \
    gnupg \
    && mkdir -p /etc/apt/keyrings \
    && curl -fsSL https://download.docker.com/linux/debian/gpg | gpg --dearmor -o /etc/apt/keyrings/docker.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/debian bookworm stable" | tee /etc/apt/sources.list.d/docker.list > /dev/null \
    && apt-get update \
    && apt-get install -y docker-ce-cli \
    && rm -rf /var/lib/apt/lists/*

# Install python dependencies
RUN pip install --no-cache-dir \
    strands-agents \
    strands-agents-tools \
    python-dotenv \
    rich \
    questionary \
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
ENV PYTHONPATH=/app/src

# Install the project itself to get the 'armorer' command
RUN pip install -e .

# Set up persistent config directory
RUN mkdir -p /root/.armorer
VOLUME /root/.armorer
VOLUME /app/installed

# Entrypoint is the armorer CLI
ENTRYPOINT ["python", "src/armorer/main.py"]

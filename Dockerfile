FROM python:3.12-slim

WORKDIR /app

# Install system dependencies
RUN apt-get update && apt-get install -y \
    git \
    docker.io \
    curl \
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
    watchdog \
    duckduckgo-search \
    openai \
    anthropic \
    boto3

# Copy source code
COPY src/ /app/src
ENV PYTHONPATH=/app/src

# Set up persistent config directory
RUN mkdir -p /root/.armorer
VOLUME /root/.armorer
VOLUME /app/installed

# Entrypoint is the armorer CLI
ENTRYPOINT ["python", "src/armorer/main.py"]

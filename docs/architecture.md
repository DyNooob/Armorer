# Architecture

Armorer acts as a secure orchestrator between the User, the AI Provider, and the Agent Runtime.

## High-Level Design

```mermaid
graph TD
    User[User] --> CLI[Armorer CLI]
    CLI --> Scanner[Vulnerability Scanner]
    CLI --> Interview[AI Interviewer]
    CLI --> Installer[Profile Installer]
    
    Scanner -->|Risk Report| Interview
    Interview -->|Profile Config| Installer
    
    Installer -->|Generates| DockerCompose[docker-compose.yml]
    Installer -->|Injects| Secrets[Docker Secrets]
    
    DockerCompose --> Container[Agent Container]
    Secrets --> Container
```

## Components

### 1. CLI (`armorer`)
built with **Typer**. Handles user interaction, command dispatching, and configuration management.

### 2. AI Security Architect (`armorer.agent`)
Built with **Strands** (Google's agent framework).
-   **Inputs**: Vulnerability Report, User Answers.
-   **Identity**: "Senior Security Engineer".
-   **Output**: Recommended Risk Profile (`SANDBOXED`, `SCOPED`, `ISOLATED`).

### 3. Installers (`armorer.installers`)
Profile-aware configuration generators.
-   **Input**: Risk Profile.
-   **Output**: Optimized `docker-compose.yml` with network policies, volume mounts, and secret definitions.

### 4. Runner
Abstracts `docker compose` commands to transparently handle secret injection from the System Keyring.

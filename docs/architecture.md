# Architecture

Armorer acts as a secure orchestrator between the User, the AI Provider, and the Agent Runtime.

## High-Level Design

```mermaid
graph TD
    User[User] --> CLI[Armorer CLI]
    CLI --> Vault[Credential Vault]
    CLI --> Armory[Skill Armory]
    CLI --> Registry[App Registry]
    
    CLI --> Installer[Dynamic Installer]
    Installer -->|Search| Hub[Docker Hub]
    Installer -->|Fetch| Vault
    
    Installer -->|Register| Registry
    Registry -->|Config Path| Injector[Skill Injector]
    Armory -->|MCP Config| Injector
    
    Injector -->|Update| Config[Agent Config]
    Installer -->|Start| Container[Agent Container]
```

## Core Components

### 1. App Registry (Knowledge Graph)
The registry (`~/.armorer/registry.json`) tracks all installed applications. It stores:
-   **Config Locations**: Automatic discovery of `openclaw.json`, `.env`, etc.
-   **Resource Mapping**: Which Vault keys and Armory skills are active in which agent.
-   **Run Preferences**: User choice for background vs interactive mode.

### 2. Credential Vault
A semantic layer over the **OS System Keyring**.
-   **Normalization**: Maps various env var names (e.g., `OAI_KEY`) to a single "Standard" key.
-   **Interactive Harvesting**: Prompts to save new keys discovered during installation.

### 3. Skill Armory
A centralized library of **MCP (Model Context Protocol)** servers.
-   **Reusability**: Define a tool (e.g., Brave Search) once and inject it into multiple agents.
-   **Intelligent Merging**: Uses an AI agent to safely modify target configuration files (JSON/YAML) to register new skills.

### 4. Agentic Installer & Recovery
The system uses a **Strands-based Agent** to:
-   **Analyze**: Inspect help text and file structures to understand app capabilities.
-   **Recover**: Automatically diagnose and fix Docker/configuration errors using `shell` and `file_write` tools.


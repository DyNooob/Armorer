# Architecture

Armorer evolved from a simple CLI into a **Service-Oriented Architecture** where a persistent background "Core" manages security and execution, while lightweight interfaces (CLI, Signal) handle user interaction.

## System Topology

```mermaid
graph TD
    subgraph "Host Machine (Mac/Linux)"
        CLI[Armorer CLI] -->|Inbox/Outbox| Core[Armorer Core Container]
        Core -->|Docker Socket| Daemon[Docker Daemon]
        
        subgraph "Sandboxed Runtime"
            Daemon -->|Spawn| Agent1[Agent A]
            Daemon -->|Spawn| Agent2[Agent B]
        end
        
        Data[(Installed Data)]
        Core -->|RW Access| Data
        Agent1 -->|Scoped Access| Data
        Agent2 -->|Scoped Access| Data
    end
```

## Core Components

### 1. Armorer Core (The Brain)
The Core is a persistent background service running in a Docker container. It is responsible for:
-   **Security Oversight**: Real-time monitoring and redaction of agent logs.
-   **Command Execution**: Processing asynchronous tasks from the CLI or future remote interfaces.
-   **State Management**: Maintaining the App Registry and Secure Vault.

### 2. The Sandbox Inception Model
Armorer uses a "Docker-out-of-Docker" pattern. The Core container mounts the host's `/var/run/docker.sock`, allowing it to manage the lifecycle of other containers (the agents) without being physically "inside" them.

## The "Superior Observer" Security Model

Armorer is designed with a **Unidirectional Privilege Boundary**. This ensures that even if an agent is fully compromised, it cannot attack the oversight system.

### How it Works:
1.  **Isolation**: Every agent runs in its own isolated Docker container.
2.  **RW Access**: The Armorer Core mounts the agent's data volume with **Read-Write** permissions. It can see and edit everything the agent does.
3.  **Invisible Sentry**: The agent has **no network access** to the Armorer Core. It cannot "see" the oversight process or the CLI.
4.  **Host-Level Protection**: Because the Core manages the volumes from the "sibling" level, it can redact a secret on the host filesystem before the agent even has a chance to process the next turn.

### Priviledge Diagram

```mermaid
sequenceDiagram
    participant User
    participant CLI as Armorer CLI
    participant Core as Armorer Core (Superior)
    participant Agent as Agent Sandbox (Inferior)
    
    User->>CLI: "Check logs for keys"
    CLI->>Core: Create Task (Inbox)
    Core->>Agent: Inspect Files (RW Volume)
    Note over Core,Agent: Agent cannot see Core
    Core->>Agent: Redact Secret (Write)
    Core->>CLI: Return Result (Outbox)
    CLI->>User: "Redaction Complete"
```

## Path Translation
When running in Docker, Armorer intelligently translates paths between the container environment and the host system using the `HOST_PROJECT_ROOT` variable. This ensures that volume mounts always point to the correct physical location on your machine.

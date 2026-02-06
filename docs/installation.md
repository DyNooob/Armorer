# Installation

Armorer is a standard Python application that can be installed globally (recommended) or locally.

## Prerequisites

- **Python 3.12+**
- **Docker** (Required for running agents)
- **uv** (Recommended package manager)

## Global Installation (Recommended)

Installing Armorer as a tool makes it available from any directory while keeping its dependencies isolated.

```bash
uv tool install .
```

Verify the installation:
```bash
armorer --help
```

## Local Development

If you are contributing to Armorer, you can run it from the source directory.

1.  Clone the repository:
    ```bash
    git clone https://github.com/secureneural/armorer.git
    cd armorer
    ```

2.  Sync dependencies:
    ```bash
    uv sync
    ```

3.  Run via `uv`:
    ```bash
    uv run armorer --help
    ```

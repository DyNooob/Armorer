# Vulnerability Scanning

Armorer automatically detects security risks in agent code before installation.

## How it works

The scanner runs two industry-standard tools:

1.  **Safety**: Checks `requirements.txt` or installed packages against a database of known vulnerable dependencies.
2.  **Bandit**: Performs static code analysis (AST) to find common security issues in Python code.

## Agent-Specific Risks

Standard scanners often miss context. Armorer refines the results to specifically hunt for risks dangerous to **Autonomous Agents**:

### 1. Shell Injection (`B60x`)
Agents often try to use `subprocess` to execute system commands.
-   **Risk**: If an agent generates the command string based on user input or its own hallucination, it can lead to Remote Code Execution (RCE).
-   **Detection**: Armorer flags `subprocess.run(..., shell=True)` and other unsafe variants as **CRITICAL**.

### 2. Dynamic Execution (`B102`, `B307`)
-   **Risk**: Usage of `eval()` or `exec()` allows the agent to execute arbitrary code string.
-   **Detection**: Any usage of these functions is flagged.

### 3. Unsafe Deserialization (`B301`, `B403`)
-   **Risk**: `pickle` module can execute code during object loading.
-   **Detection**: Armorer flags `pickle.load` usage.

## Impact on Installation

If **Agent Risks** are found:
-   The **AI Security Architect** is notified.
-   The recommendation engine will aggressively push for `SANDBOXED` or `SCOPED` profiles.
-   The user is warned explicitly about the detected risks.

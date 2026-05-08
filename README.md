<div align="center">

<a href="https://armorer-ui.pages.dev/">
  <img src="https://raw.githubusercontent.com/SecureNeural/Armorer/main/assets/armorer-hero.png" alt="Armorer: run any agent securely" width="100%" />
</a>

# Armorer

### The secure local control plane for installing, configuring, and monitoring AI agents.

[Website](https://armorer-ui.pages.dev/) · [Human docs](HUMANS.md) · [Issues](https://github.com/SecureNeural/Armorer/issues)

</div>

---

## Use Your Agent To Install It

One command:

```bash
curl -fsSL https://raw.githubusercontent.com/SecureNeural/Armorer/main/scripts/install.sh | sh
```

Fully automated:

```bash
curl -fsSL https://raw.githubusercontent.com/SecureNeural/Armorer/main/scripts/install.sh | sh -s -- --yes
```

Point Codex, Claude Code, or another coding agent at this repository and ask:

```text
Set up Armorer from https://github.com/SecureNeural/Armorer on this machine.
Follow AGENTS.md and the repository instructions.
Install Armorer, verify Docker, start the local UI, then help me install and configure OpenClaw through Armorer.
Do not report success until the Armorer CLI works, the UI is reachable, and runtime health checks pass.
```

## Humans

Prefer doing it yourself?

Start here: [HUMANS.md](HUMANS.md)

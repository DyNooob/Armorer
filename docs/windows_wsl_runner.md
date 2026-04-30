# Windows WSL2 Runner

This is the recommended way to run Armorer's self-hosted E2E workflow from a
Windows machine.

The important idea is simple:

- Windows hosts the machine
- Docker Desktop provides Docker
- WSL2 Ubuntu is where Armorer and the GitHub runner actually run

That gives us Linux semantics for Docker, paths, sockets, and process control,
which is what Armorer expects best.

## Architecture

```text
GitHub Actions
  -> self-hosted runner
  -> Ubuntu inside WSL2
  -> Docker Desktop WSL integration
  -> Armorer disposable E2E workspace
```

Do **not** run this workflow from native PowerShell unless you are debugging a
Windows-specific fallback issue. For CI, use WSL2.

## 1. Prepare WSL2 and Docker Desktop

Follow the WSL2 + Docker Desktop setup in [installation.md](installation.md).

Then verify inside Ubuntu:

```bash
docker version
docker run --rm hello-world
```

## 2. Install the GitHub self-hosted runner inside WSL

Inside Ubuntu, pick a durable directory:

```bash
mkdir -p ~/actions-runner
cd ~/actions-runner
```

Download the Linux x64 or arm64 runner package from GitHub and unpack it.

Then configure it against the repository:

```bash
./config.sh \
  --url https://github.com/SecureNeural/Armorer \
  --token <RUNNER_REGISTRATION_TOKEN> \
  --name windows-wsl-armorer \
  --labels self-hosted,linux,x64,armorer-e2e,wsl2 \
  --work _work \
  --unattended
```

Use `arm64` instead of `x64` in the labels if the Windows machine is running an
ARM-based Linux environment.

Recommended labels:

- `self-hosted`
- `linux`
- `x64` or `arm64`
- `armorer-e2e`
- `wsl2`

The workflow added in this repo targets:

- `self-hosted`
- `linux`
- `armorer-e2e`

So those labels need to exist on the runner.

## 3. Run the runner as a service

Inside Ubuntu:

```bash
sudo ./svc.sh install
sudo ./svc.sh start
```

Or keep it foregrounded while proving the setup:

```bash
./run.sh
```

## 4. Add repository secrets

In GitHub repository settings, add:

- `E2E_GEMINI_API_KEY`

Optional:

- `E2E_ARMORER_TELEGRAM_BOT_TOKEN`
- `E2E_ARMORER_TELEGRAM_ADMIN_CHAT_ID`
- `E2E_ARMORER_TELEGRAM_ADMIN_USER_ID`
- `E2E_OPENCLAW_TELEGRAM_BOT_TOKEN`
- `E2E_OPENCLAW_EXTRA_SECRETS_JSON`

For the first pass, `E2E_GEMINI_API_KEY` is the important one.

## 5. Trigger the workflow

Use:

```text
Actions -> E2E Self-Hosted -> Run workflow
```

That should schedule onto the WSL2 runner and execute the harness defined in:

```text
scripts/e2e/run_armorer_stack.py
```

## 6. Local dry-run inside WSL

Before trusting GitHub Actions, run the harness manually from Ubuntu:

```bash
git clone https://github.com/SecureNeural/Armorer.git
cd Armorer

export GEMINI_API_KEY=...

python3 scripts/e2e/run_armorer_stack.py \
  --source-repo . \
  --install-mode package \
  --source-mode copy \
  --run-root /tmp/armorer-e2e-local \
  --artifacts-dir /tmp/armorer-e2e-local-artifacts \
  --provider gemini \
  --model gemini-3.1-flash-lite-preview \
  --openclaw-skill healthcheck \
  --openclaw-skill xurl
```

If that works locally in WSL, the GitHub runner is usually straightforward.

Use `--install-mode package` for release-style verification. It installs the
same public package an external user gets with `pip install "armorer[guard]"`.
Use `--install-mode source` when validating unmerged local code.

## Operational notes

- This workflow intentionally runs Armorer itself in host mode with an isolated
  `HOME` and `ARMORER_CONFIG_DIR`.
- Docker is still used for OpenClaw and other managed agents.
- The workflow is safe to run on the same physical machine as your day-to-day
  Windows environment because it does not rely on your main user profile.

## Current boundary

This setup validates:

- install from scratch
- Armorer control-plane bootstrap
- provider/model configuration
- OpenClaw install
- OpenClaw setup
- OpenClaw response path

It does not yet validate real inbound Telegram user messaging. That should be a
second-phase nightly or release gate with a dedicated Telegram test account.

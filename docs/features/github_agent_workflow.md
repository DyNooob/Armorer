# GitHub Agent Workflow

Armorer's private GitHub workflow is designed for issue-driven development with an explicit verification handoff.

For the full architecture, security model, and GitHub Actions operating guide, see [`docs/architecture/github_agent_workflow_architecture.md`](/Users/daniel/Projects/armorer-worktrees/github-action-docs/docs/architecture/github_agent_workflow_architecture.md).

## Flow

1. Create an issue with either the `Agent-Ready Change Request` template or simple free text that includes what should happen and how to test it.
2. A development agent takes the issue, works until every success criterion is satisfied, and records local validation.
3. A separate verifier agent receives the issue plus verification steps, but not the development context.
4. The verifier installs and sets up Armorer from a clean checkout and proves the feature end to end.
5. If verification fails, the work returns to development with concrete failed checks.
6. If verification passes, the issue waits for manual approval when required, then the change can be merged.

## Repo Conventions

- Keep all issue content, branches, and PR discussion in the private repository.
- Use labels to show state clearly:
  - `agent-ready`
  - `agent-in-progress`
  - `agent-verifying`
  - `agent-blocked`
  - `agent-awaiting-approval`
- Keep the issue as the source of truth for:
  - user-visible summary
  - success criteria
  - end-to-end verification steps
  - privacy or security constraints

## Simple Issue Format

The workflow no longer requires rigid markdown sections. This lighter format works well:

```md
What:
Add a welcome print to the CLI.

Expected:
- Running `armorer` prints `Welcome to Armorer`.
- Existing help still appears.

How to test:
- Run `armorer`.
- Confirm the welcome message appears first.
```

Markdown headings like `## Summary`, `## Expected`, and `## How to test` still work too.

## Status Reporting

The workflow uses both labels and issue comments.

Labels show machine-readable state:

- `agent-in-progress`
- `agent-verifying`
- `agent-awaiting-approval`
- `agent-blocked`

Issue comments provide human-readable stage updates, including:

- pickup details
- development completion
- verification start
- verification result
- PR-ready implementation summary
- changed files
- verifier evidence excerpt
- PR creation warnings when applicable

## Why This Split Matters

The development agent has implementation context and can move quickly, but the verifier should not rely on that context. Treating verification as a fresh-user exercise catches setup gaps, broken assumptions, and incomplete instructions before merge.

## Code Support

Armorer includes a small GitHub issue workflow contract in [`src/armorer/core/workflows/github_issue.py`](/Users/daniel/Projects/armorer-worktrees/github-agent-workflow/src/armorer/core/workflows/github_issue.py). It can:

- parse an issue body into structured success criteria and verification steps
- generate a development brief
- generate an independent verification brief
- decide whether the next stage is `back_to_development` or `await_manual_approval`

This keeps the private GitHub workflow explicit and testable even before a full tracker integration layer is added.

## Default Model Configuration

The repo-local pipeline config lives at [`/.github/armorer-agent-workflow.yml`](/Users/daniel/Projects/armorer-worktrees/github-agent-workflow/.github/armorer-agent-workflow.yml).

The current default for all workflow roles is:

- provider: `openrouter`
- model: `qwen/qwen3.6-plus:free`

## Automation Options

This workflow can be started in three ways:

- manually with `armorer.main github run-issue`
- manually from GitHub Actions via workflow dispatch
- automatically from GitHub Actions on issue events or scheduled polling

The GitHub Actions entrypoint lives at [`.github/workflows/github-agent-runner.yml`](/Users/daniel/Projects/armorer-worktrees/github-action-docs/.github/workflows/github-agent-runner.yml).

In addition, every new agent-created PR can trigger an independent PR verifier run through [`.github/workflows/github-pr-verifier.yml`](/Users/daniel/Projects/armorer-worktrees/github-action-docs/.github/workflows/github-pr-verifier.yml). That workflow comments on the PR with the verification steps performed and a verifier output excerpt.

That default is also reflected in the loader at [`src/armorer/core/workflows/github_pipeline_config.py`](/Users/daniel/Projects/armorer-worktrees/github-agent-workflow/src/armorer/core/workflows/github_pipeline_config.py), so future runner code can use one source of truth for planner, developer, verifier, and publisher model selection.

## Local Verifier Script

The repository now includes a reusable verifier script at [`scripts/verify_openclaw_e2e.sh`](/Users/daniel/Projects/armorer-worktrees/github-agent-workflow/scripts/verify_openclaw_e2e.sh).

It follows Armorer's real lifecycle checks:

- `armorer core status`
- `armorer list`
- install `openclaw` if missing
- optionally reconfigure provider/model through `armorer app configure`
- `armorer run openclaw status`
- `armorer run openclaw doctor`
- optional feature-specific verification command

Recommended verifier usage from a fresh mainline workspace:

```bash
SYNC_ENV=1 \
CONFIGURE_OPENCLAW=1 \
PROVIDER=openrouter \
MODEL=qwen/qwen3.6-plus:free \
scripts/verify_openclaw_e2e.sh
```

For a non-disruptive smoke check against an already running local instance:

```bash
scripts/verify_openclaw_e2e.sh
```

Notes:

- `CONFIGURE_OPENCLAW=0` by default so the script does not mutate an existing instance unless you opt in.
- `STRICT_DOCTOR=1` turns doctor warnings into a hard failure.
- `FEATURE_VERIFY_CMD` lets the verifier append one feature-specific command after the baseline lifecycle checks.

# GitHub Delivery Pipeline Spec

## Purpose

This spec describes the full GitHub-driven delivery pipeline now implemented in Armorer for:

- issue-driven machine work
- human-authored pull requests
- machine-authored pull requests
- post-merge packaging
- release creation

It captures the current architecture, the workflows now running on `main`, the validation that has already been performed, and the known remaining gaps.

## Goals

The pipeline is intended to provide:

1. event-driven issue pickup for agent work
2. independent verification for agent-authored pull requests
3. standard post-PR CI for all pull requests
4. package build validation before release
5. release automation after merge
6. clear GitHub-native status surfaces for humans

## Non-Goals

The current implementation does not try to:

- auto-merge changes
- publish to PyPI or another package registry
- make the entire historical Python test suite a required PR gate
- eliminate every legacy test/import issue already present on `main`

## High-Level Architecture

The solution is now split into four layers.

### 1. GitHub control surface

GitHub is the visible source of truth for:

- issues
- labels
- issue comments
- pull requests
- checks
- releases

### 2. Armorer orchestration

Armorer owns repository-specific workflow behavior:

- issue parsing
- branch naming
- worktree setup
- agent prompts
- verifier prompts
- PR body generation
- issue comment generation

Key files:

- [`src/armorer/core/workflows/github_issue.py`](/Users/daniel/Projects/armorer-worktrees/ci-release-spec/src/armorer/core/workflows/github_issue.py)
- [`src/armorer/core/workflows/github_pipeline.py`](/Users/daniel/Projects/armorer-worktrees/ci-release-spec/src/armorer/core/workflows/github_pipeline.py)
- [`src/armorer/core/workflows/github_pipeline_config.py`](/Users/daniel/Projects/armorer-worktrees/ci-release-spec/src/armorer/core/workflows/github_pipeline_config.py)
- [`src/armorer/cli/github_workflow.py`](/Users/daniel/Projects/armorer-worktrees/ci-release-spec/src/armorer/cli/github_workflow.py)

### 3. LLM execution backend

Claude Code is used as the headless execution backend for:

- development
- independent verification

OpenRouter is the configured provider for the GitHub agent workflow model roles.

### 4. Standard CI and release automation

GitHub Actions now provides:

- issue runner
- PR verifier
- PR CI
- release automation

## Active GitHub Workflows

### Issue Runner

Workflow:

- [`.github/workflows/github-agent-runner.yml`](/Users/daniel/Projects/armorer-worktrees/ci-release-spec/.github/workflows/github-agent-runner.yml)

Trigger model:

- `issues.opened`
- `issues.reopened`
- `issues.labeled`
- `workflow_dispatch`

Important change:

- scheduled polling was removed
- the workflow is now event-driven and manual only

Responsibilities:

- pick eligible issues
- create or reuse the issue branch/worktree
- run development
- run independent verification
- push branch
- open or reuse draft PR
- comment back to the issue with status and run links

### PR Verifier

Workflow:

- [`.github/workflows/github-pr-verifier.yml`](/Users/daniel/Projects/armorer-worktrees/ci-release-spec/.github/workflows/github-pr-verifier.yml)

Trigger model:

- `pull_request` on open, reopen, sync, ready-for-review

Scope:

- only runs for agent-style branches such as `codex/issue-*`

Responsibilities:

- run verifier-only logic against the PR head
- comment on the PR with performed checks and verifier output excerpt
- upload verifier artifacts

### Standard PR CI

Workflow:

- [`.github/workflows/pr-ci.yml`](/Users/daniel/Projects/armorer-worktrees/ci-release-spec/.github/workflows/pr-ci.yml)

Trigger model:

- all ordinary `pull_request` events on open, reopen, sync, ready-for-review

Responsibilities:

- enforce the same engineering gate for human and machine PRs

Jobs:

- `Python Integration`
- `Web Build`
- `Package Smoke`

### Release

Workflow:

- [`.github/workflows/release.yml`](/Users/daniel/Projects/armorer-worktrees/ci-release-spec/.github/workflows/release.yml)

Trigger model:

- push of `v*` tags
- manual `workflow_dispatch`

Responsibilities:

- rebuild package artifacts
- rerun package smoke validation
- upload `dist/` as workflow artifacts
- create or update GitHub release objects

## Repo-Owned CI Entry Points

The standard CI pipeline is intentionally built on repo-owned scripts rather than long inline shell blocks.

Scripts:

- [`scripts/ci_integration_smoke.sh`](/Users/daniel/Projects/armorer-worktrees/ci-release-spec/scripts/ci_integration_smoke.sh)
- [`scripts/ci_package_smoke.sh`](/Users/daniel/Projects/armorer-worktrees/ci-release-spec/scripts/ci_package_smoke.sh)
- [`scripts/ci_web_build.sh`](/Users/daniel/Projects/armorer-worktrees/ci-release-spec/scripts/ci_web_build.sh)

### `ci_integration_smoke.sh`

Current responsibilities:

- run curated stable pytest coverage
- validate host-mode `armorer --help`
- validate offline GitHub issue planning via CLI

Important implementation detail:

- `ARMORER_SANDBOX=0` is required for host-mode CLI smoke checks in CI because default Dockerized Armorer execution is not assumed to be available on CI runners

### `ci_package_smoke.sh`

Current responsibilities:

- `uv build`
- locate wheel artifact
- install wheel into a fresh venv
- run installed `armorer --help`

This ensures package build output is not only generated but usable.

### `ci_web_build.sh`

Current responsibilities:

- `npm ci`
- `npm run build`

against the self-hosted UI in `web/armorer-ui-selfhost`

## Agent Issue Lifecycle

### Eligibility

An issue is eligible when:

- its title starts with `[Agent]`
- or it has the `agent-ready` label

### Protection against duplicate pickup

The picker now excludes issues already labeled:

- `agent-in-progress`
- `agent-verifying`
- `agent-awaiting-approval`
- `agent-blocked`

This prevents scheduled or repeated invocations from re-processing already-active or already-reviewed issues.

### Issue status surfaces

The issue itself is the primary human status surface.

Current issue comments include:

- pickup details
- branch
- worktree
- plan artifact location
- workflow name
- workflow run id
- direct log link
- development completion
- verification start
- verification completion
- PR link when available

## PR Behavior

### Agent-authored PRs

Agent-authored PRs now get:

- normal PR CI
- agent PR verifier when branch matches `codex/issue-*`

### Human-authored PRs

Human-authored PRs now get:

- normal PR CI
- no agent verifier unless they intentionally use an agent-style branch

## Packaging Model

Current package metadata is defined in:

- [`pyproject.toml`](/Users/daniel/Projects/armorer-worktrees/ci-release-spec/pyproject.toml)

Current build backend:

- `hatchling`

Current produced artifacts:

- source distribution
- universal wheel

## Release Model

### Tag-triggered releases

If a real `v*` tag is pushed:

- the release workflow runs against that tag
- package artifacts are rebuilt
- release assets are attached to the GitHub release

### Manual releases

If the workflow is run manually:

- the requested tag input is required
- the workflow now creates and pushes the tag if it does not already exist
- the workflow then creates or updates the release

## Validation Already Performed

The following paths have been validated during implementation:

### Agent workflow

- issue pickup
- development stage
- independent verification stage
- issue comments with workflow links
- draft PR creation

### PR CI

A real PR was opened and merged to validate the full post-PR CI path:

- PR [#33](https://github.com/SecureNeural/Armorer/pull/33)

Observed successful checks:

- `Python Integration`
- `Web Build`
- `Package Smoke`

### Release workflow

Real manual release smoke runs were executed on `main`.

Validated behaviors:

- package build
- package smoke verification
- artifact upload
- GitHub release object creation
- tag creation for manual release dispatch

## Current Known Gaps

### 1. Full Python suite is not yet a required gate

The full Python suite on current `main` still contains unrelated collection/import failures outside the delivery pipeline work.

Examples observed during validation:

- `tests/test_config.py` import mismatch with `tests/armorer/test_config.py`
- import failures involving symbols expected by older tests
- additional failures in parts of `tests/test_main_run.py`

Because of that, PR CI uses a curated stable smoke set rather than the full suite.

### 2. Draft release URL behavior is still odd

Even after ensuring a real git tag is created for manual dispatch, GitHub draft releases may still surface an `untagged-...` HTML URL while reporting the correct `tag_name`.

Observed behavior:

- release object had the correct `tag_name`
- release assets were attached correctly
- remote git tag existed correctly
- GitHub still displayed an `untagged-...` release URL

This appears to be a GitHub release UX/API quirk rather than a packaging or tagging failure, but it should be revisited before relying on manual draft releases as polished operator-facing artifacts.

### 3. Node 20 deprecation warnings remain

Current workflows still use GitHub Actions steps running on Node 20-era actions.

They work today, but GitHub warns that:

- Node 24 will become the default
- Node 20 will be removed from runners later

The workflows should be refreshed to newer action versions or explicitly tested with the Node 24 transition.

## Recommended Next Steps

1. Decide whether release publishing should remain draft-first or move to published releases for real tags.
2. Investigate the `untagged-...` draft release URL behavior and, if needed, switch to a more explicit release creation/update sequence.
3. Gradually repair the legacy failing Python tests so the curated PR smoke set can grow into a full required suite.
4. Mark `Python Integration`, `Web Build`, and `Package Smoke` as required branch protection checks if they are not already enforced.
5. Consider adding registry publishing later only after GitHub-release-based packaging is stable.

## Source References

Primary implementation:

- [`.github/workflows/github-agent-runner.yml`](/Users/daniel/Projects/armorer-worktrees/ci-release-spec/.github/workflows/github-agent-runner.yml)
- [`.github/workflows/github-pr-verifier.yml`](/Users/daniel/Projects/armorer-worktrees/ci-release-spec/.github/workflows/github-pr-verifier.yml)
- [`.github/workflows/pr-ci.yml`](/Users/daniel/Projects/armorer-worktrees/ci-release-spec/.github/workflows/pr-ci.yml)
- [`.github/workflows/release.yml`](/Users/daniel/Projects/armorer-worktrees/ci-release-spec/.github/workflows/release.yml)
- [`scripts/ci_integration_smoke.sh`](/Users/daniel/Projects/armorer-worktrees/ci-release-spec/scripts/ci_integration_smoke.sh)
- [`scripts/ci_package_smoke.sh`](/Users/daniel/Projects/armorer-worktrees/ci-release-spec/scripts/ci_package_smoke.sh)
- [`scripts/ci_web_build.sh`](/Users/daniel/Projects/armorer-worktrees/ci-release-spec/scripts/ci_web_build.sh)

Supporting docs:

- [`docs/architecture/github_agent_workflow_architecture.md`](/Users/daniel/Projects/armorer-worktrees/ci-release-spec/docs/architecture/github_agent_workflow_architecture.md)
- [`docs/architecture/ci_release_pipeline.md`](/Users/daniel/Projects/armorer-worktrees/ci-release-spec/docs/architecture/ci_release_pipeline.md)

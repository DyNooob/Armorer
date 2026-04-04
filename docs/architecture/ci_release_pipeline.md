# CI And Release Pipeline

This document describes the standard post-PR build, packaging, and release pipeline that complements Armorer's agent-specific GitHub workflows.

## Goals

The pipeline should work the same way for:

- human-authored pull requests
- machine-authored pull requests

It should answer three separate questions:

1. does the PR pass the repository's standard checks
2. can Armorer still be packaged and installed
3. can a reviewed merge be turned into a release artifact safely

## Current Post-PR Design

### Standard PR CI

The repository now has a standard pull request workflow at [`.github/workflows/pr-ci.yml`](/Users/daniel/Projects/armorer-worktrees/pr-ci-release/.github/workflows/pr-ci.yml).

It runs for every PR on:

- open
- reopen
- synchronize
- ready for review

The workflow contains three jobs:

- `python-integration`
- `web-build`
- `package-smoke`

These three jobs are intended to become the standard required checks for ordinary pull requests, regardless of whether the author is a human or an automated agent.

### Python Integration

The Python integration job runs the repo-owned smoke script at [`scripts/ci_integration_smoke.sh`](/Users/daniel/Projects/armorer-worktrees/pr-ci-release/scripts/ci_integration_smoke.sh).

That script validates:

- curated stable pytest coverage for the GitHub workflow, rebuild logic, packaging consistency, and selected CLI behavior
- host-mode `armorer --help`
- offline GitHub issue planning through the Armorer CLI

This is intentionally a curated stable set rather than the full Python suite, because the current `main` branch still has unrelated failing collectors and imports in parts of the legacy test surface.

### Web Build

The web build job runs [`scripts/ci_web_build.sh`](/Users/daniel/Projects/armorer-worktrees/pr-ci-release/scripts/ci_web_build.sh).

It performs:

- `npm ci`
- `npm run build`

against the self-hosted UI in `web/armorer-ui-selfhost`.

### Package Smoke

The packaging job runs [`scripts/ci_package_smoke.sh`](/Users/daniel/Projects/armorer-worktrees/pr-ci-release/scripts/ci_package_smoke.sh).

It performs:

- `uv build`
- wheel discovery
- install of the built wheel into a fresh virtual environment
- `armorer --help` from the installed wheel

This verifies that Armorer is not only source-correct, but releasable as a package.

## Release Flow

The repository now has a release workflow at [`.github/workflows/release.yml`](/Users/daniel/Projects/armorer-worktrees/pr-ci-release/.github/workflows/release.yml).

It can be triggered in two ways:

- pushing a tag like `v0.1.2`
- manual `workflow_dispatch`

The release workflow:

1. checks out the source
2. rebuilds package artifacts
3. reruns the package smoke checks
4. uploads `dist/` as workflow artifacts
5. creates or updates a GitHub release with the built artifacts

## Relationship To Agent Workflows

The agent workflows remain useful for issue-driven implementation and verifier handoff:

- [`.github/workflows/github-agent-runner.yml`](/Users/daniel/Projects/armorer-worktrees/pr-ci-release/.github/workflows/github-agent-runner.yml)
- [`.github/workflows/github-pr-verifier.yml`](/Users/daniel/Projects/armorer-worktrees/pr-ci-release/.github/workflows/github-pr-verifier.yml)

The new CI and release workflows serve a different purpose:

- PR CI is the shared engineering quality gate for all PRs
- PR verifier is the agent-specific behavioral verifier for machine-generated changes
- Release is the post-merge packaging and publish surface

## Known Gap

The full Python test suite on `main` is not yet suitable as a required CI gate. At the time this pipeline was added, the repository still had unrelated collection/import failures outside the curated stable smoke set. The PR CI therefore uses a proven green subset plus packaging and integration checks.

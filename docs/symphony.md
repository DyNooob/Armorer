# Symphony Setup

This repository is set up to work with the Symphony Elixir orchestrator described in the upstream [Symphony Elixir README](https://github.com/openai/symphony/blob/main/elixir/README.md).

## What Is Included In This Repo

Armorer already includes the repo-side pieces Symphony expects:

- [`WORKFLOW.md`](../WORKFLOW.md)
- [`AGENTS.md`](../AGENTS.md)
- repo-local Codex skills under [`.codex/skills`](../.codex/skills)

The workflow file is tailored for this repository and:

- polls a Linear project
- creates one workspace per issue
- clones this repo into the issue workspace
- runs Codex in app-server mode
- tells the agent to follow the Armorer operating rules in `AGENTS.md`

## Required Local Prerequisites

You run Symphony itself outside this repository.

Minimum prerequisites:

- Elixir/Erlang for Symphony Elixir
- `mise` if you want to follow the upstream version-management path
- `codex` available on `PATH`
- a Linear personal API key

The Armorer repo itself does not contain the Symphony runtime.

## Recommended Symphony Bootstrap

Clone the upstream Symphony repo and use its Elixir implementation:

```bash
git clone https://github.com/openai/symphony
cd symphony/elixir
mise trust
mise install
mise exec -- mix setup
mise exec -- mix build
```

Then point Symphony at this repository's workflow file:

```bash
export LINEAR_API_KEY=...
mise exec -- ./bin/symphony /Users/cristianleo/workplace/SecureNeural/Armorer/WORKFLOW.md
```

## Workflow Configuration

The repo workflow currently expects:

- `LINEAR_API_KEY`

Optional environment variables:

- `SOURCE_REPO_URL`
  - defaults to `https://github.com/SecureNeural/Armorer.git`
- `SOURCE_REPO_BRANCH`
  - defaults to `main`

Example:

```bash
export LINEAR_API_KEY=...
export SOURCE_REPO_BRANCH=main
mise exec -- ./bin/symphony /Users/cristianleo/workplace/SecureNeural/Armorer/WORKFLOW.md
```

## Repo Skills

This repo vendors the `linear` skill from Symphony because Symphony exposes a
`linear_graphql` app-server tool during issue sessions.

That skill lives at:

- [`.codex/skills/linear/SKILL.md`](../.codex/skills/linear/SKILL.md)

The existing Armorer-specific operating skill remains available at:

- [`.codex/skills/armorer/SKILL.md`](../.codex/skills/armorer/SKILL.md)

## Notes

- The workflow uses this repo's `AGENTS.md` as the source of truth for how agents should operate Armorer.
- The clone hook defaults to `main`, not a development branch, so the setup is stable by default.
- If you want to test Symphony against a fork or temporary branch, set `SOURCE_REPO_URL` and `SOURCE_REPO_BRANCH` explicitly before starting Symphony.

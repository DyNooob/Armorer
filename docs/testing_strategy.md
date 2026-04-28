# Testing Strategy

This is Armorer's official testing direction.

The goal is not just to keep unit tests green. The goal is to prove that a real
user can install Armorer from scratch, configure it, install managed agents, and
successfully use the product end to end before we ship changes.

## Principles

Armorer is a control plane. That means the most important failures are often not
pure function bugs. They are:

- install regressions
- runtime/bootstrap drift
- Docker/image regressions
- setup flow regressions
- provider/auth drift
- channel binding failures
- webhook or Telegram routing failures
- agent integration drift

So the official testing method needs multiple layers.

## Official Layers

### 1. Fast developer feedback

These checks should stay cheap and run constantly during development:

- unit tests
- focused integration tests
- UI build
- schema and API shape checks

This layer answers:

- did we break a local contract?
- did we regress a specific code path?

### 2. Local pre-push E2E

This is the first official whole-product gate.

The canonical harness is:

```text
scripts/e2e/run_armorer_stack.py
```

This harness should be the normal way to prove a branch works before pushing or
requesting review.

Its job is to:

- create a disposable environment
- install Armorer from scratch
- bootstrap Armorer control-plane services
- configure a real provider/model
- install OpenClaw through Armorer
- apply OpenClaw setup through Armorer
- verify OpenClaw can answer a real prompt

This is the baseline "does the product still basically work?" gate.

### 3. Self-hosted PR E2E

This is the automated form of the same contract.

The workflow entrypoint is:

```text
.github/workflows/e2e-selfhosted.yml
```

It should run on trusted self-hosted infrastructure and become the required
automation gate for changes that affect:

- install flows
- runtime lifecycle
- settings/setup
- OpenClaw integration
- Telegram/webhook behavior
- security controls

### 4. Cross-configuration matrix

Once the first pass is stable, the official method should expand into a matrix.

Examples:

- macOS local developer run
- Windows via WSL2
- Linux self-hosted runner
- Raspberry Pi / arm64 runner
- provider variants
  - Gemini
  - OpenAI
  - Anthropic
- setup variants
  - local-only
  - remote via Tailscale
  - Telegram enabled
  - Telegram disabled
  - OpenClaw with selected skill sets

The important point is that the harness should expand, not be replaced.

## Official Expansion Path

This is the intended evolution of the harness.

### Phase 1: deterministic install/setup gate

Current focus:

- install Armorer from scratch
- configure provider/model
- install OpenClaw
- apply setup
- verify OpenClaw response

### Phase 2: real channel validation

Add real inbound and outbound channel checks:

- Armorer Telegram reply path
- OpenClaw Telegram reply path
- webhook relay path
- pairing flows where relevant

### Phase 3: security and interception validation

Add the flows that matter most for trust:

- credential interception from channel input
- alert generation
- vault storage confirmation
- blocked downstream propagation

### Phase 4: environment matrix and release gate

Run the same official harness across:

- multiple runner types
- multiple architectures
- selected provider/model combinations

At that point, this becomes the release gate before production rollout.

## What "official" means here

Going forward, changes that materially affect Armorer behavior should not rely
only on unit tests and manual confidence.

The intended standard is:

1. unit/integration tests pass
2. the official local E2E harness passes
3. the self-hosted E2E workflow passes
4. for risky changes, the relevant extended matrix or nightly scenario passes

## Current Boundary

We are not fully at the final state yet.

Today:

- the official harness exists
- the self-hosted workflow exists
- local isolation is in place for Armorer and OpenClaw
- true inbound Telegram user-message testing is still phase 2

That is acceptable as long as we treat the current harness as the foundation and
keep expanding it instead of fragmenting into ad hoc test scripts.

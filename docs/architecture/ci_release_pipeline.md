# CI And Release Pipeline

CI verifies the TypeScript workspace:

- install dependencies with pnpm
- build all packages
- run package tests
- run TypeScript typecheck
- build the self-hosted UI

Release builds the same workspace, packages an archive, builds the container image, publishes GHCR tags, and creates a GitHub release.

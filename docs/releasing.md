# Releasing

Armorer releases ship two artifacts:

- Native `armorer` launchers for macOS and Linux.
- A multi-arch OCI appliance image at `ghcr.io/armorerlabs/armorer/appliance:<version>`.

## Source Of Truth

- Workspace version: `package.json`
- TypeScript runtime: `packages/*` and `web/armorer-ui-selfhost`
- Rust launcher: `crates/armorer-launcher`
- Rust gateway: `crates/armorer-gateway`
- Appliance image: root `Dockerfile`

## Local Verification

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm build
pnpm test
pnpm typecheck
pnpm --filter armorer-ui-selfhost build
cargo test --workspace
docker build -t armorer:local .
```

Run black-box UAT from `armorer-testing` before promoting a release candidate:

```bash
uv run --extra dev --extra telegram-user --no-editable pytest
uv run --no-editable armorer-uat doctor
uv run --extra dev --extra telegram-user --no-editable armorer-uat run \
  --repository /path/to/Armorer \
  --suite agent \
  --scenario nanoclaw-minimax \
  --dry-run
```

For live provider, Telegram, or NanoClaw pairing scenarios, inject shared
secrets with Bitwarden when available:

```bash
uv run --no-editable armorer-uat bitwarden doctor
uv run --no-editable armorer-uat bitwarden run -- \
  uv run --extra dev --extra telegram-user --no-editable armorer-uat run --suite smoke
```

Attach the UAT artifact directory and tested commit to the release notes or
release checklist.

## Release Flow

Tag releases with the root package version:

```bash
git tag v$(node -p "require('./package.json').version")
git push origin --tags
```

The release workflow:

- tests the TypeScript and Rust workspaces
- builds native launcher archives for macOS/Linux
- builds and pushes `linux/amd64` and `linux/arm64` appliance images
- tags GHCR with the immutable tag and `stable`
- attaches launcher archives to the GitHub release

Signing and notarization should be applied to macOS launcher/pkg artifacts when Apple Developer credentials are available in CI.

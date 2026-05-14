# Releasing

Armorer releases ship two artifacts:

- Native `armorer` launchers for macOS and Linux.
- A multi-arch OCI appliance image at `ghcr.io/armorerlabs/armorer:<version>`.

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

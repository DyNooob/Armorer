# Releasing

Armorer releases are TypeScript workspace releases.

## Source Of Truth

- Workspace version: `package.json`
- Packages: `packages/*/package.json`
- Container image: `Dockerfile`
- UI artifact: `web/armorer-ui-selfhost`

## Local Verification

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm build
pnpm test
pnpm typecheck
pnpm --filter armorer-ui-selfhost build
```

## Tagging

Update versions, then tag with the root package version:

```bash
git tag v$(node -p "require('./package.json').version")
git push origin --tags
```

The release workflow builds, tests, packages a workspace archive, builds the container image, pushes GHCR tags, and creates the GitHub release.

# Releasing Armorer

Armorer ships through three channels:

- GitHub Releases for human-friendly release notes and downloadable artifacts
- GHCR for the full application container image
- PyPI for the Python CLI and developer workflows

## Recommended Channels

Use the release channel that matches the job:

- Full application or self-hosted deployment:
  - use the GHCR container image from the GitHub Release
- Python CLI or automation:
  - use `pipx install armorer==<version>` or `pip install armorer==<version>`
- Advanced or air-gapped setups:
  - use the release artifacts attached to the GitHub Release

## Versioning

- `pyproject.toml` is the source of truth for the package version
- Git tags use the format `vX.Y.Z`
- The release workflow verifies that the pushed tag matches `pyproject.toml`

## What the Release Workflow Publishes

On a version tag push such as `v0.1.2`, GitHub Actions will:

1. run release verification tests
2. build the Python wheel and source distribution
3. validate the Python artifacts with `twine check`
4. build the self-hosted UI bundle
5. build and push a multi-arch GHCR image
6. publish the Python package to PyPI
7. create a GitHub Release with all release artifacts attached

Artifacts:

- `armorer-<version>.tar.gz`
- `armorer-<version>-py3-none-any.whl`
- `armorer-ui-selfhost-<version>.tar.gz`

## Triggering a Release

1. update `pyproject.toml` to the target version
2. commit the change
3. push the commit to `main`
4. create and push a matching tag:

```bash
git tag v0.1.2
git push origin v0.1.2
```

The GitHub Actions workflow at `.github/workflows/release.yml` handles the rest.

## Local Verification Before Tagging

Use these commands before cutting a release:

```bash
uv run pytest tests/test_app_configure.py tests/test_openclaw_config.py tests/test_daily_report.py -q
uv build
uvx twine check dist/*
```

## Notes

- PyPI publishing uses GitHub trusted publishing in CI, not local secrets
- GHCR publishing uses the repository `GITHUB_TOKEN`
- If you need Docker Hub later, add a second publish step with explicit Docker Hub credentials


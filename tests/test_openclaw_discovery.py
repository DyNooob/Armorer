import subprocess
from pathlib import Path
from types import SimpleNamespace

from armorer.apps.openclaw.discovery import (
    MODEL_DISCOVERY_TIMEOUT_SECONDS,
    _reconcile_runtime_override_file,
    _resolve_runtime_fallback_image,
    openclaw_discovered_catalog,
)
from armorer.installers.dynamic.local_images import ensure_local_compose_images_impl


class _NoopConsole:
    def print(self, *_args, **_kwargs):
        return None


def test_resolve_runtime_fallback_image_prefers_running_container_image(tmp_path: Path, monkeypatch):
    from armorer import docker_runner

    (tmp_path / "docker-compose.yml").write_text(
        "services:\n  openclaw-gateway:\n    image: openclaw:local\n"
    )
    monkeypatch.setattr(
        docker_runner,
        "compose_ps",
        lambda **_kwargs: docker_runner.DockerResult(args=["docker", "compose", "ps"], returncode=0, stdout="abc123\n", stderr=""),
    )
    monkeypatch.setattr(
        docker_runner,
        "docker_container_inspect_format",
        lambda *_args, **_kwargs: docker_runner.DockerResult(args=["docker", "inspect"], returncode=0, stdout="openclaw:local\n", stderr=""),
    )

    result = _resolve_runtime_fallback_image(tmp_path, {"OPENCLAW_IMAGE": "openclaw:local"})

    assert result == "openclaw:local"


def test_resolve_runtime_fallback_image_avoids_stale_armorer_image(tmp_path: Path, monkeypatch):
    from armorer import docker_runner

    (tmp_path / "docker-compose.yml").write_text(
        "services:\n  openclaw-gateway:\n    image: openclaw:local\n"
    )
    monkeypatch.setattr(
        docker_runner,
        "compose_ps",
        lambda **_kwargs: docker_runner.DockerResult(args=["docker", "compose", "ps"], returncode=0, stdout="abc123\n", stderr=""),
    )
    monkeypatch.setattr(
        docker_runner,
        "docker_container_inspect_format",
        lambda *_args, **_kwargs: docker_runner.DockerResult(
            args=["docker", "inspect"], returncode=0, stdout="openclaw:armorer-deadbeef\n", stderr=""
        ),
    )
    monkeypatch.setattr(
        docker_runner,
        "docker_image_inspect",
        lambda _image: docker_runner.DockerResult(args=["docker", "image", "inspect"], returncode=1, stdout="", stderr="missing"),
    )
    monkeypatch.setattr("armorer.installers.dynamic.local_images.compose_source_revision", lambda **_kwargs: "new-rev")
    monkeypatch.setattr("armorer.installers.dynamic.local_images.docker_image_source_revision", lambda _image: "old-rev")

    result = _resolve_runtime_fallback_image(tmp_path, {"OPENCLAW_IMAGE": "openclaw:local"})

    assert result == "openclaw:local"


def test_resolve_runtime_fallback_image_prefers_live_armorer_image_when_default_missing(tmp_path: Path, monkeypatch):
    from armorer import docker_runner

    (tmp_path / "docker-compose.yml").write_text(
        "services:\n  openclaw-gateway:\n    image: openclaw:local\n"
    )
    monkeypatch.setattr(
        docker_runner,
        "compose_ps",
        lambda **_kwargs: docker_runner.DockerResult(args=["docker", "compose", "ps"], returncode=0, stdout="abc123\n", stderr=""),
    )
    monkeypatch.setattr(
        docker_runner,
        "docker_container_inspect_format",
        lambda *_args, **_kwargs: docker_runner.DockerResult(
            args=["docker", "inspect"], returncode=0, stdout="openclaw:armorer-live\n", stderr=""
        ),
    )

    def _fake_image_inspect(image: str):
        if image == "openclaw:armorer-live":
            return docker_runner.DockerResult(args=["docker", "image", "inspect"], returncode=0, stdout="[]", stderr="")
        return docker_runner.DockerResult(args=["docker", "image", "inspect"], returncode=1, stdout="", stderr="missing")

    monkeypatch.setattr(docker_runner, "docker_image_inspect", _fake_image_inspect)
    monkeypatch.setattr("armorer.installers.dynamic.local_images.compose_source_revision", lambda **_kwargs: "new-rev")
    monkeypatch.setattr("armorer.installers.dynamic.local_images.docker_image_source_revision", lambda _image: None)

    result = _resolve_runtime_fallback_image(tmp_path, {"OPENCLAW_IMAGE": "openclaw:local"})

    assert result == "openclaw:armorer-live"


def test_reconcile_runtime_override_file_rewrites_stale_armorer_image(tmp_path: Path, monkeypatch):
    override_path = tmp_path / "docker-compose.override.yml"
    override_path.write_text(
        "services:\n"
        "  openclaw-gateway:\n"
        "    build:\n"
        "      context: .\n"
        "      dockerfile: .armorer/openclaw-runtime.Dockerfile\n"
        "    image: openclaw:armorer-deadbeef\n"
        "  openclaw-cli:\n"
        "    image: openclaw:armorer-deadbeef\n"
    )

    monkeypatch.setattr("armorer.installers.dynamic.local_images.compose_source_revision", lambda **_kwargs: "new-rev")
    monkeypatch.setattr("armorer.installers.dynamic.local_images.docker_image_source_revision", lambda _image: "old-rev")

    changed = _reconcile_runtime_override_file(tmp_path, {"OPENCLAW_IMAGE": "openclaw:local"})

    assert changed is True
    text = override_path.read_text()
    assert "openclaw:armorer-deadbeef" not in text
    assert "image: openclaw:local" in text
    assert "dockerfile:" not in text


def test_reconcile_runtime_override_file_preserves_current_armorer_image(tmp_path: Path, monkeypatch):
    override_path = tmp_path / "docker-compose.override.yml"
    override_path.write_text(
        "services:\n"
        "  openclaw-gateway:\n"
        "    build:\n"
        "      context: .\n"
        "      dockerfile: .armorer/openclaw-runtime.Dockerfile\n"
        "    image: openclaw:armorer-current\n"
    )
    before = override_path.read_text()

    monkeypatch.setattr("armorer.installers.dynamic.local_images.compose_source_revision", lambda **_kwargs: "same-rev")
    monkeypatch.setattr("armorer.installers.dynamic.local_images.docker_image_source_revision", lambda _image: "same-rev")

    changed = _reconcile_runtime_override_file(tmp_path, {"OPENCLAW_IMAGE": "openclaw:local"})

    assert changed is False
    assert override_path.read_text() == before


def test_reconcile_runtime_override_file_prefers_current_running_image(tmp_path: Path, monkeypatch):
    override_path = tmp_path / "docker-compose.override.yml"
    override_path.write_text(
        "services:\n"
        "  openclaw-gateway:\n"
        "    build:\n"
        "      context: .\n"
        "      dockerfile: .armorer/openclaw-runtime.Dockerfile\n"
        "    image: openclaw:armorer-stale\n"
        "  openclaw-cli:\n"
        "    image: openclaw:armorer-stale\n"
    )

    monkeypatch.setattr(
        "armorer.apps.openclaw.discovery._resolve_runtime_fallback_image",
        lambda *_args, **_kwargs: "openclaw:armorer-current",
    )
    monkeypatch.setattr("armorer.installers.dynamic.local_images.compose_source_revision", lambda **_kwargs: "new-rev")
    monkeypatch.setattr("armorer.installers.dynamic.local_images.docker_image_source_revision", lambda _image: "old-rev")

    changed = _reconcile_runtime_override_file(tmp_path, {"OPENCLAW_IMAGE": "openclaw:local"})

    assert changed is True
    text = override_path.read_text()
    assert "image: openclaw:armorer-current" in text
    assert "openclaw:armorer-stale" not in text


def test_reconcile_runtime_override_file_drops_stale_loopback_bind_override(tmp_path: Path, monkeypatch):
    override_path = tmp_path / "docker-compose.override.yml"
    override_path.write_text(
        "services:\n"
        "  openclaw-gateway:\n"
        "    image: openclaw:armorer-current\n"
        "    command:\n"
        "      - node\n"
        "      - dist/index.js\n"
        "      - gateway\n"
        "      - --bind\n"
        "      - loopback\n"
        "      - --port\n"
        "      - '18789'\n"
    )

    monkeypatch.setattr("armorer.installers.dynamic.local_images.compose_source_revision", lambda **_kwargs: "same-rev")
    monkeypatch.setattr("armorer.installers.dynamic.local_images.docker_image_source_revision", lambda _image: "same-rev")

    changed = _reconcile_runtime_override_file(tmp_path, {"OPENCLAW_IMAGE": "openclaw:local", "OPENCLAW_GATEWAY_BIND": "lan"})

    assert changed is True
    text = override_path.read_text()
    assert "loopback" not in text
    assert "command:" not in text


def test_openclaw_discovered_catalog_uses_short_timeout(tmp_path: Path, monkeypatch):
    (tmp_path / "docker-compose.yml").write_text(
        "services:\n  openclaw-cli:\n    image: openclaw:local\n"
    )
    captured: dict[str, object] = {}

    def _fake_run_discovery(cmd, **kwargs):
        captured["timeout"] = kwargs.get("timeout")
        raise subprocess.TimeoutExpired(cmd=cmd, timeout=kwargs.get("timeout"))

    monkeypatch.setattr("armorer.apps.openclaw.discovery._run_discovery_command", _fake_run_discovery)
    monkeypatch.setattr(
        "armorer.apps.openclaw.discovery._resolve_runtime_fallback_image",
        lambda *_args, **_kwargs: "openclaw:local",
    )
    monkeypatch.setattr(
        "armorer.apps.openclaw.discovery._reconcile_runtime_override_file",
        lambda *_args, **_kwargs: False,
    )

    models, error = openclaw_discovered_catalog(
        "openclaw",
        resolve_install_dir=lambda _agent: tmp_path,
        build_runtime_env=lambda _install_dir: {},
    )

    assert models == []
    assert "timed out after" in str(error).lower()
    assert captured["timeout"] == MODEL_DISCOVERY_TIMEOUT_SECONDS


def test_ensure_local_compose_images_retags_matching_openclaw_local_image(tmp_path: Path, monkeypatch):
    requested_image = "openclaw:e2e-run"
    (tmp_path / ".env").write_text(f"OPENCLAW_IMAGE={requested_image}\n")
    (tmp_path / "Dockerfile").write_text("FROM scratch\n")
    (tmp_path / "docker-compose.yml").write_text(
        "services:\n"
        "  openclaw-gateway:\n"
        "    image: ${OPENCLAW_IMAGE:-openclaw:local}\n"
    )
    existing_images = {"openclaw:local"}
    tagged_commands: list[list[str]] = []

    class FakeInstaller:
        app_name = "openclaw"
        _docker_compose_cwd = tmp_path

        def _docker_image_exists(self, image: str) -> bool:
            return image in existing_images

        def _docker_build_local_image(self, *_args, **_kwargs):
            return SimpleNamespace(returncode=0, stdout="", stderr="")

        def _run_with_live_logs(self, cmd, **_kwargs):
            tagged_commands.append(list(cmd))
            existing_images.add(requested_image)
            return SimpleNamespace(returncode=0, stdout="", stderr="")

    monkeypatch.setattr("armorer.installers.dynamic.local_images.compose_source_revision", lambda **_kwargs: "rev1")
    monkeypatch.setattr("armorer.installers.dynamic.local_images.docker_image_source_revision", lambda _image: "rev1")
    monkeypatch.setattr("armorer.installers.dynamic.local_images._stage_openclaw_bundled_plugin_deps", lambda *_args, **_kwargs: None)

    ensure_local_compose_images_impl(
        FakeInstaller(),
        console=_NoopConsole(),
        load_dotenv_kv=lambda _path: {"OPENCLAW_IMAGE": requested_image},
        resolve_compose_var_default=lambda _value, _env: requested_image,
    )

    assert [cmd for cmd in tagged_commands if cmd == ["docker", "image", "tag", "openclaw:local", requested_image]]

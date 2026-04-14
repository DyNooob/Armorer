from pathlib import Path

from armorer.apps.openclaw.discovery import _reconcile_runtime_override_file, _resolve_runtime_fallback_image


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

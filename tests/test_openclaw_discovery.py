from pathlib import Path

from armorer.apps.openclaw.discovery import _resolve_runtime_fallback_image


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
    monkeypatch.setattr("armorer.installers.dynamic.local_images.compose_source_revision", lambda **_kwargs: "new-rev")
    monkeypatch.setattr("armorer.installers.dynamic.local_images.docker_image_source_revision", lambda _image: "old-rev")

    result = _resolve_runtime_fallback_image(tmp_path, {"OPENCLAW_IMAGE": "openclaw:local"})

    assert result == "openclaw:local"

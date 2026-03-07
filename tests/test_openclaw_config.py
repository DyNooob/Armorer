import json
import socket
from types import SimpleNamespace
from unittest.mock import patch

from armorer.openclaw_config import (
    _port_is_bindable,
    derive_openclaw_control_ui_origins,
    ensure_openclaw_instance_ports,
    ensure_openclaw_bootstrap_config,
)


def test_derive_openclaw_control_ui_origins_uses_custom_port_and_host_bind(tmp_path):
    (tmp_path / ".env").write_text("OPENCLAW_GATEWAY_PORT=19001\nOPENCLAW_GATEWAY_BIND=myhost.local\n")
    (tmp_path / "docker-compose.yml").write_text(
        """
services:
  openclaw-gateway:
    command:
      - node
      - dist/index.js
      - gateway
      - --bind
      - ${OPENCLAW_GATEWAY_BIND:-lan}
      - --port
      - "18789"
    ports:
      - ${OPENCLAW_GATEWAY_PORT:-18789}:18789
"""
    )

    origins = derive_openclaw_control_ui_origins(tmp_path)

    assert origins == [
        "http://127.0.0.1:19001",
        "http://localhost:19001",
        "http://[::1]:19001",
        "http://myhost.local:19001",
    ]


def test_ensure_openclaw_bootstrap_config_merges_existing_origins(tmp_path):
    (tmp_path / ".env").write_text("")
    (tmp_path / "docker-compose.yml").write_text(
        """
services:
  openclaw-gateway:
    command:
      - node
      - dist/index.js
      - gateway
      - --bind
      - ${OPENCLAW_GATEWAY_BIND:-lan}
    ports:
      - ${OPENCLAW_GATEWAY_PORT:-18789}:18789
"""
    )
    config_path = tmp_path / ".openclaw" / "openclaw.json"
    config_path.parent.mkdir(parents=True, exist_ok=True)
    config_path.write_text(
        json.dumps(
            {
                "gateway": {
                    "mode": "local",
                    "controlUi": {
                        "allowedOrigins": ["https://openclaw.example.com"]
                    },
                }
            },
            indent=2,
        )
        + "\n"
    )

    changed = ensure_openclaw_bootstrap_config(config_path, tmp_path)
    data = json.loads(config_path.read_text())

    assert changed is True
    assert data["gateway"]["controlUi"]["allowedOrigins"] == [
        "https://openclaw.example.com",
        "http://127.0.0.1:18789",
        "http://localhost:18789",
        "http://[::1]:18789",
    ]


def test_ensure_openclaw_bootstrap_config_is_idempotent(tmp_path):
    (tmp_path / ".env").write_text("")
    (tmp_path / "docker-compose.yml").write_text(
        """
services:
  openclaw-gateway:
    command:
      - node
      - dist/index.js
      - gateway
      - --bind
      - ${OPENCLAW_GATEWAY_BIND:-lan}
    ports:
      - ${OPENCLAW_GATEWAY_PORT:-18789}:18789
"""
    )
    config_path = tmp_path / ".openclaw" / "openclaw.json"

    first = ensure_openclaw_bootstrap_config(config_path, tmp_path)
    second = ensure_openclaw_bootstrap_config(config_path, tmp_path)

    assert first is True
    assert second is False


@patch("armorer.openclaw_config._docker_published_ports", return_value=set())
@patch("armorer.openclaw_config._port_is_bindable", return_value=True)
@patch("armorer.openclaw_config.AppRegistry")
def test_ensure_openclaw_instance_ports_assigns_next_free_pair(
    mock_registry_cls, mock_bindable, mock_docker_ports, tmp_path
):
    other = tmp_path.parent / "openclaw_2"
    other.mkdir()
    (other / ".env").write_text("OPENCLAW_GATEWAY_PORT=18789\nOPENCLAW_BRIDGE_PORT=18790\n")
    mock_registry = mock_registry_cls.return_value
    mock_registry.list_apps.return_value = [
        SimpleNamespace(name="openclaw_2", agent_id="openclaw", install_path=str(other))
    ]
    (tmp_path / ".env").write_text("")

    env = ensure_openclaw_instance_ports(tmp_path)

    assert env["OPENCLAW_GATEWAY_PORT"] == "18791"
    assert env["OPENCLAW_BRIDGE_PORT"] == "18792"
    saved = (tmp_path / ".env").read_text()
    assert "OPENCLAW_GATEWAY_PORT=18791" in saved
    assert "OPENCLAW_BRIDGE_PORT=18792" in saved


@patch("armorer.openclaw_config._docker_published_ports", return_value=set())
@patch("armorer.openclaw_config._port_is_bindable", return_value=True)
@patch("armorer.openclaw_config.AppRegistry")
def test_ensure_openclaw_instance_ports_preserves_existing_values(
    mock_registry_cls, mock_bindable, mock_docker_ports, tmp_path
):
    mock_registry_cls.return_value.list_apps.return_value = []
    (tmp_path / ".env").write_text("OPENCLAW_GATEWAY_PORT=19001\nOPENCLAW_BRIDGE_PORT=19002\n")

    env = ensure_openclaw_instance_ports(tmp_path)

    assert env["OPENCLAW_GATEWAY_PORT"] == "19001"
    assert env["OPENCLAW_BRIDGE_PORT"] == "19002"


@patch("armorer.openclaw_config._docker_published_ports", return_value={18789, 18790})
@patch("armorer.openclaw_config._port_is_bindable", return_value=True)
@patch("armorer.openclaw_config.AppRegistry")
def test_ensure_openclaw_instance_ports_avoids_docker_published_ports(
    mock_registry_cls, mock_bindable, mock_docker_ports, tmp_path
):
    mock_registry_cls.return_value.list_apps.return_value = []
    (tmp_path / ".env").write_text("")

    env = ensure_openclaw_instance_ports(tmp_path)

    assert env["OPENCLAW_GATEWAY_PORT"] == "18791"
    assert env["OPENCLAW_BRIDGE_PORT"] == "18792"


def test_port_is_bindable_tolerates_missing_ipv6_loopback(monkeypatch):
    real_socket = socket.socket

    class IPv6MissingSocket:
        def __init__(self, family, *args, **kwargs):
            self._family = family
            self._sock = None if family == socket.AF_INET6 else real_socket(family, *args, **kwargs)

        def setsockopt(self, *args, **kwargs):
            if self._sock is not None:
                self._sock.setsockopt(*args, **kwargs)

        def bind(self, address):
            if self._family == socket.AF_INET6:
                raise OSError("Address family not supported by protocol")
            self._sock.bind(address)

        def close(self):
            if self._sock is not None:
                self._sock.close()

    monkeypatch.setattr("armorer.openclaw_config.socket.socket", IPv6MissingSocket)

    assert _port_is_bindable(19889) is True

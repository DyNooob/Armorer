from typer.testing import CliRunner

from armorer.main import app
from armorer.monitoring.ebpf import ebpf_capabilities, ebpf_plan


runner = CliRunner()


def test_ebpf_capabilities_shape():
    payload = ebpf_capabilities()
    assert payload["ok"] is True
    assert "supported" in payload
    assert "recommended_mode" in payload


def test_ebpf_plan_shape():
    payload = ebpf_plan()
    assert payload["ok"] is True
    assert len(payload["phases"]) >= 3


def test_ebpf_cli_commands_render():
    status_result = runner.invoke(app, ["ebpf-status"], catch_exceptions=False)
    plan_result = runner.invoke(app, ["ebpf-plan"], catch_exceptions=False)

    assert status_result.exit_code == 0
    assert "eBPF Capabilities" in status_result.stdout
    assert plan_result.exit_code == 0
    assert "eBPF Rollout Plan" in plan_result.stdout

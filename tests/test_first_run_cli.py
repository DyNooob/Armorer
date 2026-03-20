"""Tests for one-time first-run onboarding on bare `armorer` invocation."""

from pathlib import Path
from unittest.mock import patch

import pytest
from typer.testing import CliRunner

from armorer.main import app
from armorer.cli import first_run as first_run_mod


runner = CliRunner()


def _cfg_dir(tmp_path: Path) -> Path:
    d = tmp_path / "armorer_cfg"
    d.mkdir(parents=True, exist_ok=True)
    return d


def test_bare_armorer_shows_help_when_onboarding_complete(tmp_path, monkeypatch):
    cfg = _cfg_dir(tmp_path)
    monkeypatch.setenv("ARMORER_CONFIG_DIR", str(cfg))
    first_run_mod.mark_first_run_setup_complete(cfg)

    result = runner.invoke(app, [], catch_exceptions=False)

    assert result.exit_code == 0
    assert "Armorer" in result.stdout
    assert "run" in result.stdout


def test_bare_armorer_runs_onboarding_when_not_complete(tmp_path, monkeypatch):
    cfg = _cfg_dir(tmp_path)
    monkeypatch.setenv("ARMORER_CONFIG_DIR", str(cfg))

    called = {"n": 0}

    def fake_onboarding(**kwargs):
        called["n"] += 1
        assert kwargs["config_dir"] == cfg
        first_run_mod.mark_first_run_setup_complete(cfg)
        return True

    with patch.object(first_run_mod, "run_first_run_onboarding", side_effect=fake_onboarding):
        result = runner.invoke(app, [], catch_exceptions=False)

    assert called["n"] == 1
    assert result.exit_code == 0
    assert "run" in result.stdout


def test_bare_armorer_exit_error_when_onboarding_fails(tmp_path, monkeypatch):
    cfg = _cfg_dir(tmp_path)
    monkeypatch.setenv("ARMORER_CONFIG_DIR", str(cfg))

    with patch.object(first_run_mod, "run_first_run_onboarding", return_value=False):
        result = runner.invoke(app, [], catch_exceptions=False)

    assert result.exit_code == 1
    assert "setup is required" in result.stdout.lower()


def test_help_skips_first_run_gate(tmp_path, monkeypatch):
    cfg = _cfg_dir(tmp_path)
    monkeypatch.setenv("ARMORER_CONFIG_DIR", str(cfg))

    def boom(**kwargs):
        raise AssertionError("first run should not run for --help")

    with patch.object(first_run_mod, "run_first_run_onboarding", side_effect=boom):
        result = runner.invoke(app, ["--help"], catch_exceptions=False)

    assert result.exit_code == 0
    assert "Armorer" in result.stdout


def test_subcommand_bypasses_first_run_gate(tmp_path, monkeypatch):
    cfg = _cfg_dir(tmp_path)
    monkeypatch.setenv("ARMORER_CONFIG_DIR", str(cfg))

    def boom(**kwargs):
        raise AssertionError("first run should not run for subcommands")

    with patch.object(first_run_mod, "run_first_run_onboarding", side_effect=boom):
        with patch("armorer.cli.registry_helpers.list_apps_with_openclaw_fallback", return_value=[]):
            with patch("armorer.main.AppRegistry") as mock_reg:
                mock_reg.return_value.list_apps.return_value = []
                result = runner.invoke(app, ["list"], catch_exceptions=False)

    assert result.exit_code == 0


def test_should_use_dashboard_respects_disable_env(monkeypatch):
    from armorer.cli import dashboard as dashboard_mod

    monkeypatch.delenv("ARMORER_DISABLE_DASHBOARD", raising=False)
    monkeypatch.setenv("ARMORER_DISABLE_DASHBOARD", "1")
    assert dashboard_mod.should_use_dashboard() is False


def test_first_run_marker_helpers(tmp_path):
    cfg = _cfg_dir(tmp_path)
    assert first_run_mod.is_first_run_setup_complete(cfg) is False
    first_run_mod.mark_first_run_setup_complete(cfg)
    assert first_run_mod.is_first_run_setup_complete(cfg) is True

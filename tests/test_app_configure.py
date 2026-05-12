import json
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from typer.testing import CliRunner

from armorer.apps.openclaw import OpenClawInstanceConfig, apply_openclaw_instance_config, load_openclaw_instance_config
from armorer.apps.openclaw.skills import OpenClawSkill
from armorer.tools.app_setup import (
    _OPENCLAW_PROVIDER_CATALOG_CACHE,
    _ensure_openclaw_runtime_for_catalog,
    _openclaw_provider_catalog,
    _openclaw_tailscale_state,
    apply_openclaw_config,
    get_openclaw_setup_context,
    set_openclaw_secret,
    update_openclaw_setup,
    validate_openclaw_selection,
)
from armorer.main import _configure_openclaw_instance, _prompt_openclaw_pairing_followup, app


runner = CliRunner()


def test_openclaw_provider_catalog_fallback_uses_curated_models(monkeypatch, tmp_path):
    _OPENCLAW_PROVIDER_CATALOG_CACHE.clear()
    install_dir = tmp_path / "openclaw"
    install_dir.mkdir()
    monkeypatch.setattr(
        "armorer.tools.app_setup.openclaw_discovered_catalog",
        lambda *args, **kwargs: ([], "gateway offline"),
    )

    catalog = _openclaw_provider_catalog("openclaw", install_dir)

    assert catalog["discovery_error"] == ""
    assert catalog["provider_default_models"]["gemini"] == "gemini-2.5-flash"
    assert catalog["provider_models"]["gemini"] == [
        "gemini-3.1-pro-preview",
        "gemini-3-flash-preview",
        "gemini-3.1-flash-lite-preview",
        "gemini-2.5-pro",
        "gemini-2.5-flash",
        "gemini-2.5-flash-lite",
    ]
    for provider in [
        "openai-codex",
        "github-copilot",
        "groq",
        "xai",
        "mistral",
        "deepseek",
        "chutes",
        "vercel-ai-gateway",
        "amazon-bedrock",
        "anthropic-vertex",
        "lmstudio",
    ]:
        assert provider in catalog["providers"]
        assert catalog["provider_default_models"][provider]
        assert catalog["provider_models"][provider]


def test_openclaw_provider_catalog_live_fallback_reports_discovery_error(monkeypatch, tmp_path):
    _OPENCLAW_PROVIDER_CATALOG_CACHE.clear()
    install_dir = tmp_path / "openclaw"
    install_dir.mkdir()
    monkeypatch.setattr(
        "armorer.tools.app_setup.openclaw_discovered_catalog",
        lambda *args, **kwargs: ([], "gateway offline"),
    )

    catalog = _openclaw_provider_catalog("openclaw", install_dir, live=True)

    assert catalog["discovery_error"] == "gateway offline"
    assert catalog["provider_default_models"]["gemini"] == "gemini-2.5-flash"


def test_openclaw_provider_auth_status_uses_static_profile_by_default(monkeypatch, tmp_path):
    install_dir = tmp_path / "openclaw"
    config_dir = install_dir / ".openclaw"
    config_dir.mkdir(parents=True)
    (config_dir / "openclaw.json").write_text(
        json.dumps(
            {
                "auth": {
                    "profiles": {
                        "openai-codex:default": {
                            "mode": "oauth",
                            "provider": "openai-codex",
                        }
                    }
                }
            }
        )
    )
    monkeypatch.setattr(
        "armorer.tools.app_setup.provider_auth_statuses",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("live auth should not run")),
    )

    from armorer.tools.app_setup import _provider_runtime_auth_statuses

    status = _provider_runtime_auth_statuses("openclaw", install_dir, provider="openai-codex")

    assert status["openai-codex"]["ready"] is True
    assert status["openai-codex"]["checked"] is False

    live_catalog = _openclaw_provider_catalog("openclaw", install_dir, live=True)

    assert live_catalog["discovery_error"] == "gateway offline"


def test_ensure_openclaw_runtime_for_catalog_starts_stopped_runtime(monkeypatch, tmp_path):
    install_dir = tmp_path / "openclaw"
    install_dir.mkdir()
    states = [
        {"state": "not_running", "summary": "Not running"},
        {"state": "running", "summary": "Running (1 container)"},
    ]
    run_calls = []

    monkeypatch.setattr(
        "armorer.tools.app_setup._openclaw_runtime_status",
        lambda _agent: states.pop(0) if states else {"state": "running", "summary": "Running (1 container)"},
    )
    monkeypatch.setattr(
        "armorer.tools.orchestrator.run_agent",
        lambda agent, mode="background", timeout=None, command=None: run_calls.append((agent, mode, timeout))
        or {"ok": True, "stdout": "started"},
    )

    result = _ensure_openclaw_runtime_for_catalog("openclaw", install_dir)

    assert result["attempted"] is True
    assert result["running"] is True
    assert run_calls == [("openclaw", "background", 30)]


@patch("armorer.tools.app_setup._provider_runtime_auth_statuses")
@patch("armorer.tools.app_setup._openclaw_provider_catalog")
@patch("armorer.tools.app_setup._openclaw_tailscale_state")
@patch("armorer.tools.app_setup.discover_openclaw_skills")
@patch("armorer.tools.app_setup.ConfigManager")
@patch("armorer.tools.app_setup.AppRegistry")
def test_get_openclaw_setup_context_includes_openai_codex_oauth_hint(
    mock_registry_cls,
    mock_cfg_cls,
    mock_discover_skills,
    mock_tailscale,
    mock_provider_catalog,
    mock_provider_auth,
    tmp_path,
):
    install_dir = tmp_path / "openclaw"
    install_dir.mkdir()
    app_meta = SimpleNamespace(
        agent_id="openclaw",
        name="openclaw",
        install_path=str(install_dir),
        app_config_state={},
        managed_files=[],
        channels_enabled=[],
        skills_enabled=[],
        injected_skills=[],
    )
    registry = MagicMock()
    registry.get_app.return_value = app_meta
    mock_registry_cls.return_value = registry

    cfg = MagicMock()
    cfg.find_vault_key.return_value = None
    cfg.get_key.return_value = None
    mock_cfg_cls.return_value = cfg
    mock_discover_skills.return_value = []
    mock_provider_catalog.return_value = {
        "providers": ["openai", "openai-codex", "amazon-bedrock", "kimi-coding", "vercel-ai-gateway"],
        "provider_default_models": {
            "openai": "gpt-4o",
            "openai-codex": "gpt-5-codex",
            "amazon-bedrock": "claude-sonnet-4-6",
            "kimi-coding": "k2p5",
            "vercel-ai-gateway": "claude-sonnet-4-6",
        },
        "provider_models": {
            "openai": ["gpt-4o"],
            "openai-codex": ["gpt-5-codex"],
            "amazon-bedrock": ["claude-sonnet-4-6"],
            "kimi-coding": ["k2p5"],
            "vercel-ai-gateway": ["claude-sonnet-4-6"],
        },
        "discovery_error": "",
    }
    mock_provider_auth.return_value = {
        "openai-codex": {
            "provider": "openai-codex",
            "required": True,
            "ready": False,
            "status": "missing",
            "message": "OpenClaw is using openai-codex, but it has no saved auth profile yet.",
            "interactive_required": True,
            "login_command": "armorer run openclaw -- models auth login --provider openai-codex",
            "check_command": "armorer run openclaw -- models status --json",
            "profiles": [],
            "missing_in_use": True,
            "checked": True,
        }
    }
    mock_tailscale.return_value = {
        "configured": False,
        "local_available": True,
        "local_logged_in": True,
        "remote_available": True,
        "remote_logged_in": True,
        "remote_magicdns_name": "",
        "tailnet_name": "tailnet.ts.net",
        "reachable": True,
        "serve_enabled": False,
        "serve_configured": False,
        "serve_enable_url": "https://login.tailscale.com/f/serve?node=abc123",
        "last_check_error": "",
    }

    context = get_openclaw_setup_context("openclaw")

    assert context["ok"] is True
    assert "openai-codex" not in context["options"]["provider_credential_keys"]
    assert context["options"]["provider_setup_hints"]["openai-codex"]["title"] == "OpenAI Codex OAuth"
    assert context["options"]["provider_setup_hints"]["openai-codex"]["login_command"] == "armorer run openclaw -- models auth login --provider openai-codex"
    assert "armorer run openclaw -- models status --json" in context["options"]["provider_setup_hints"]["openai-codex"]["where"]
    assert context["options"]["provider_auth_statuses"]["openai-codex"]["ready"] is False
    assert context["options"]["provider_setup_hints"]["amazon-bedrock"]["title"] == "Amazon Bedrock credentials"
    assert context["options"]["provider_credential_keys"]["kimi-coding"] == "KIMI_API_KEY"
    assert context["options"]["provider_credential_keys"]["vercel-ai-gateway"] == "AI_GATEWAY_API_KEY"


@patch("armorer.tools.app_setup._provider_runtime_auth_statuses")
@patch("armorer.tools.app_setup._openclaw_provider_catalog")
@patch("armorer.tools.app_setup._openclaw_tailscale_state")
@patch("armorer.tools.app_setup.discover_openclaw_skills")
@patch("armorer.tools.app_setup.ConfigManager")
@patch("armorer.tools.app_setup.AppRegistry")
def test_openclaw_setup_accepts_current_oauth_provider_missing_from_catalog(
    mock_registry_cls,
    mock_cfg_cls,
    mock_discover_skills,
    mock_tailscale,
    mock_provider_catalog,
    mock_provider_auth,
    tmp_path,
):
    install_dir = tmp_path / "openclaw"
    install_dir.mkdir()
    (install_dir / ".env").write_text("OPENCLAW_CONFIG_DIR=./.openclaw\nOPENCLAW_WORKSPACE_DIR=./workspace\n")
    (install_dir / ".openclaw").mkdir()
    (install_dir / ".openclaw" / "openclaw.json").write_text(
        json.dumps({"agents": {"defaults": {"model": {"primary": "openai-codex/gpt-5.5"}}}}) + "\n"
    )
    app_meta = SimpleNamespace(
        agent_id="openclaw",
        name="openclaw",
        install_path=str(install_dir),
        app_config_state={},
        managed_files=[],
        channels_enabled=[],
        skills_enabled=[],
        injected_skills=[],
    )
    registry = MagicMock()
    registry.get_app.return_value = app_meta
    mock_registry_cls.return_value = registry

    cfg = MagicMock()
    cfg.find_vault_key.return_value = None
    cfg.get_key.return_value = None
    mock_cfg_cls.return_value = cfg
    mock_discover_skills.return_value = []
    mock_provider_catalog.return_value = {
        "providers": ["gemini"],
        "provider_default_models": {"gemini": "gemini-3-flash-preview"},
        "provider_models": {"gemini": ["gemini-3-flash-preview"]},
        "discovery_error": "",
    }
    mock_provider_auth.return_value = {"openai-codex": {"ready": True}}
    mock_tailscale.return_value = {"configured": False}

    context = get_openclaw_setup_context("openclaw")
    validation = validate_openclaw_selection("openclaw", config_patch={})

    assert context["current_config"]["primary_provider"] == "openai-codex"
    assert "openai-codex" in context["options"]["providers"]
    assert validation["ok"] is True
    assert not any("Unsupported provider" in error for error in validation["errors"])


@patch("armorer.tools.app_setup._provider_runtime_auth_statuses")
@patch("armorer.tools.app_setup._openclaw_provider_catalog")
@patch("armorer.tools.app_setup._openclaw_tailscale_state")
@patch("armorer.tools.app_setup.discover_openclaw_skills")
@patch("armorer.tools.app_setup.ConfigManager")
@patch("armorer.tools.app_setup.AppRegistry")
def test_get_openclaw_setup_context_includes_skill_secret_requirements(
    mock_registry_cls,
    mock_cfg_cls,
    mock_discover_skills,
    mock_tailscale,
    mock_provider_catalog,
    mock_provider_auth,
    tmp_path,
):
    install_dir = tmp_path / "openclaw"
    install_dir.mkdir()
    app_meta = SimpleNamespace(
        agent_id="openclaw",
        name="openclaw",
        install_path=str(install_dir),
        app_config_state={},
        managed_files=[],
        channels_enabled=[],
        skills_enabled=["gh-issues"],
        injected_skills=[],
    )
    registry = MagicMock()
    registry.get_app.return_value = app_meta
    mock_registry_cls.return_value = registry

    cfg = MagicMock()
    cfg.find_vault_key.return_value = None
    cfg.get_key.return_value = None
    cfg.get_scoped_secret.return_value = None
    mock_cfg_cls.return_value = cfg
    mock_discover_skills.return_value = [
        OpenClawSkill(
            key="gh-issues",
            name="GitHub Issues",
            description="Track GitHub issues",
            skill_dir=install_dir / "skills" / "gh-issues",
            primary_env="GH_TOKEN",
            required_env=["GH_TOKEN"],
        )
    ]
    mock_provider_catalog.return_value = {
        "providers": ["openai-codex"],
        "provider_default_models": {"openai-codex": "gpt-5.4"},
        "provider_models": {"openai-codex": ["gpt-5.4"]},
        "discovery_error": "",
    }
    mock_provider_auth.return_value = {"openai-codex": {"ready": True}}
    mock_tailscale.return_value = {
        "configured": True,
        "local_available": True,
        "local_logged_in": True,
        "remote_available": True,
        "remote_logged_in": True,
        "remote_magicdns_name": "raspberrypi.tailnet.ts.net",
        "tailnet_name": "tailnet.ts.net",
        "reachable": True,
        "serve_enabled": True,
        "serve_configured": True,
        "serve_enable_url": "",
        "last_check_error": "",
    }

    context = get_openclaw_setup_context("openclaw")

    assert context["credentials"]["GH_TOKEN"]["kind"] == "skill"
    assert context["credentials"]["GH_TOKEN"]["skill"] == "gh-issues"
    assert context["credentials"]["GH_TOKEN"]["present"] is False
    assert context["options"]["skills"][0]["required_env"] == ["GH_TOKEN"]


@patch("armorer.tools.app_setup._provider_runtime_auth_statuses")
@patch("armorer.tools.app_setup._openclaw_provider_catalog")
@patch("armorer.tools.app_setup._openclaw_tailscale_state")
@patch("armorer.tools.app_setup.runtime_openclaw_bin_map")
@patch("armorer.tools.app_setup.runtime_openclaw_bin_exists")
@patch("armorer.tools.app_setup.describe_openclaw_runtime")
@patch("armorer.tools.app_setup.discover_openclaw_skills")
@patch("armorer.tools.app_setup.ConfigManager")
@patch("armorer.tools.app_setup.AppRegistry")
def test_get_openclaw_setup_context_caches_runtime_bin_checks(
    mock_registry_cls,
    mock_cfg_cls,
    mock_discover_skills,
    mock_describe_runtime,
    mock_runtime_bin_exists,
    mock_runtime_bin_map,
    mock_tailscale,
    mock_provider_catalog,
    mock_provider_auth,
    tmp_path,
):
    install_dir = tmp_path / "openclaw"
    install_dir.mkdir()
    app_meta = SimpleNamespace(
        agent_id="openclaw",
        name="openclaw",
        install_path=str(install_dir),
        app_config_state={},
        managed_files=[],
        channels_enabled=[],
        skills_enabled=[],
        injected_skills=[],
    )
    registry = MagicMock()
    registry.get_app.return_value = app_meta
    mock_registry_cls.return_value = registry

    cfg = MagicMock()
    cfg.find_vault_key.return_value = None
    cfg.get_key.return_value = None
    cfg.get_scoped_secret.return_value = None
    mock_cfg_cls.return_value = cfg

    shared_bin = "shared-cli"
    mock_discover_skills.return_value = [
        OpenClawSkill(
            key="demo-a",
            name="Demo A",
            description="First demo skill",
            skill_dir=install_dir / "skills" / "demo-a",
            required_bins=[shared_bin],
        ),
        OpenClawSkill(
            key="demo-b",
            name="Demo B",
            description="Second demo skill",
            skill_dir=install_dir / "skills" / "demo-b",
            required_bins=[shared_bin],
        ),
    ]
    mock_describe_runtime.return_value = SimpleNamespace(
        execution_mode="container",
        os_family="linux",
        architecture="arm64",
        package_managers=["apt", "npm"],
        supports_host_integration=False,
        service_name="openclaw-gateway",
    )
    mock_runtime_bin_map.return_value = {shared_bin: False}
    mock_runtime_bin_exists.return_value = False
    mock_provider_catalog.return_value = {
        "providers": ["openai"],
        "provider_default_models": {"openai": "gpt-4o"},
        "provider_models": {"openai": ["gpt-4o"]},
        "discovery_error": "",
    }
    mock_provider_auth.return_value = {}
    mock_tailscale.return_value = {
        "configured": False,
        "local_available": False,
        "local_logged_in": False,
        "remote_available": False,
        "remote_logged_in": False,
        "remote_magicdns_name": "",
        "tailnet_name": "",
        "reachable": False,
        "serve_enabled": False,
        "serve_configured": False,
        "serve_enable_url": "",
        "last_check_error": "",
    }

    context = get_openclaw_setup_context("openclaw")

    assert context["ok"] is True
    mock_runtime_bin_map.assert_called_once_with(install_dir, [shared_bin, shared_bin])
    mock_runtime_bin_exists.assert_not_called()


@patch("armorer.tools.app_setup.tailscale_serve_status_summary")
@patch("armorer.tools.app_setup.tailscale_status_summary")
def test_openclaw_tailscale_state_reuses_local_status_for_same_machine_remote_host(
    mock_status,
    mock_serve_status,
):
    mock_status.side_effect = [
        {
            "available": True,
            "logged_in": True,
            "magicdns_name": "raspberrypi.tailnet.ts.net",
            "tailnet_name": "tailnet.ts.net",
            "reachable": True,
            "last_check_error": "",
        }
    ]
    mock_serve_status.side_effect = [
        {
            "available": True,
            "enabled": True,
            "configured": True,
            "enable_url": "",
            "last_check_error": "",
        }
    ]

    state = _openclaw_tailscale_state(
        OpenClawInstanceConfig(
            access_mode="remote_tailscale",
            remote_host="raspberrypi.tailnet.ts.net",
            remote_magicdns_name="",
        )
    )

    assert state["configured"] is True
    assert state["remote_magicdns_name"] == "raspberrypi.tailnet.ts.net"
    assert mock_status.call_count == 1
    assert mock_serve_status.call_count == 1


@patch("armorer.tools.app_setup.ensure_tailscale_serve")
@patch("armorer.tools.app_setup.resolve_openclaw_registered_install_path")
@patch("armorer.tools.app_setup.load_openclaw_instance_config")
@patch("armorer.tools.app_setup.validate_openclaw_selection")
@patch("armorer.tools.app_setup.apply_openclaw_instance_config")
@patch("armorer.tools.app_setup.tailscale_status_summary")
@patch("armorer.tools.app_setup.AppRegistry")
def test_apply_openclaw_config_uses_local_tailscale_publish_for_same_machine_remote_host(
    mock_registry_cls,
    mock_tailscale_status,
    mock_apply_instance_config,
    mock_validate,
    mock_load_config,
    mock_resolve_install,
    mock_ensure_tailscale_serve,
    tmp_path,
):
    install_dir = tmp_path / "openclaw"
    install_dir.mkdir()
    app_meta = SimpleNamespace(
        agent_id="openclaw",
        name="openclaw",
        install_path=str(install_dir),
        app_config_state={},
        managed_files=[],
        channels_enabled=[],
        skills_enabled=[],
        injected_skills=[],
    )
    registry = MagicMock()
    registry.get_app.return_value = app_meta
    mock_registry_cls.return_value = registry
    mock_resolve_install.return_value = install_dir
    mock_load_config.return_value = OpenClawInstanceConfig(
        access_mode="remote_tailscale",
        primary_provider="gemini",
        default_model="gemini-3.1-flash-lite-preview",
        enabled_channels=[],
        enabled_skills=[],
        remote_host="raspberrypi.tailnet.ts.net",
        remote_magicdns_name="raspberrypi.tailnet.ts.net",
    )
    mock_validate.return_value = {"ok": True, "warnings": [], "errors": [], "missing_credentials": []}
    mock_apply_instance_config.return_value = {
        "ok": True,
        "compose_changed": False,
        "runtime_env_changed": False,
        "bootstrap_config_changed": False,
        "channels_enabled": [],
        "skills_enabled": [],
        "provider": "gemini",
        "model": "gemini-3.1-flash-lite-preview",
    }
    mock_tailscale_status.return_value = {
        "available": True,
        "logged_in": True,
        "magicdns_name": "raspberrypi.tailnet.ts.net",
        "tailnet_name": "tailnet.ts.net",
        "reachable": True,
        "last_check_error": "",
    }
    mock_ensure_tailscale_serve.return_value = {
        "ok": True,
        "configured": True,
        "url": "https://raspberrypi.tailnet.ts.net",
        "magicdns_name": "raspberrypi.tailnet.ts.net",
        "message": "",
    }

    result = apply_openclaw_config("openclaw")

    assert result["ok"] is True
    mock_ensure_tailscale_serve.assert_called_once_with("localhost:3000", host=None)


@patch("armorer.tools.app_setup.ensure_tailscale_serve")
@patch("armorer.tools.app_setup.resolve_openclaw_registered_install_path")
@patch("armorer.tools.app_setup.load_openclaw_instance_config")
@patch("armorer.tools.app_setup.validate_openclaw_selection")
@patch("armorer.tools.app_setup.apply_openclaw_instance_config")
@patch("armorer.tools.app_setup.AppRegistry")
@patch("armorer.tools.app_setup.ConfigManager")
def test_apply_openclaw_config_saves_generic_runtime_secret_as_scoped(
    mock_cfg_cls,
    mock_registry_cls,
    mock_apply_instance_config,
    mock_validate,
    mock_load_config,
    mock_resolve_install,
    mock_ensure_tailscale_serve,
    tmp_path,
):
    install_dir = tmp_path / "openclaw"
    install_dir.mkdir()
    app_meta = SimpleNamespace(
        agent_id="openclaw",
        name="openclaw",
        install_path=str(install_dir),
        app_config_state={},
        managed_files=[],
        channels_enabled=["telegram"],
        skills_enabled=["gh-issues"],
        injected_skills=[],
    )
    registry = MagicMock()
    registry.get_app.return_value = app_meta
    mock_registry_cls.return_value = registry
    mock_resolve_install.return_value = install_dir
    mock_load_config.return_value = OpenClawInstanceConfig(
        access_mode="local",
        primary_provider="openai-codex",
        default_model="gpt-5.4",
        enabled_channels=["telegram"],
        enabled_skills=["gh-issues"],
        trusted_proxies=[],
        skill_settings={},
        web_search_provider="disabled",
    )
    cfg = MagicMock()
    cfg.find_vault_key.return_value = None
    cfg.get_key.return_value = None
    cfg.get_scoped_secret.return_value = None
    mock_cfg_cls.return_value = cfg
    mock_validate.return_value = {
        "ok": True,
        "warnings": [],
        "errors": [],
        "missing_credentials": [],
        "prepared_skills": ["gh-issues"],
        "skill_settings": {"gh-issues": {"enabled": True, "apiKey": "ghp_test"}},
        "proposed_config": {
            **OpenClawInstanceConfig(
                access_mode="local",
                primary_provider="openai-codex",
                default_model="gpt-5.4",
                enabled_channels=["telegram"],
                enabled_skills=["gh-issues"],
                trusted_proxies=[],
                skill_settings={},
                web_search_provider="disabled",
            ).__dict__,
            "skill_settings": {"gh-issues": {"enabled": True, "apiKey": "ghp_test"}},
        },
    }
    mock_apply_instance_config.return_value = {
        "app_config_state": {},
        "managed_files": [],
        "channels_enabled": ["telegram"],
        "skills_enabled": ["gh-issues"],
        "runtime_env_changed": False,
        "bootstrap_config_changed": False,
        "compose_changed": False,
        "runtime_access_issues": [],
    }
    mock_ensure_tailscale_serve.return_value = {"ok": True, "configured": True, "message": ""}

    result = apply_openclaw_config("openclaw", secrets={"GH_TOKEN": "ghp_test"}, bind_channels=False)

    assert result["ok"] is True
    cfg.save_scoped_secret.assert_called_once_with("openclaw", "GH_TOKEN", "ghp_test", description="OpenClaw credential for openclaw")


@patch("armorer.tools.app_setup.apply_openclaw_config")
def test_set_openclaw_secret_uses_apply_openclaw_config(mock_apply):
    mock_apply.return_value = {"ok": True, "message": "Applied"}

    result = set_openclaw_secret("openclaw", "GH_TOKEN", "ghp_test")

    assert result["ok"] is True
    mock_apply.assert_called_once_with(
        "openclaw",
        config_patch={},
        secrets={"GH_TOKEN": "ghp_test"},
        bind_channels=False,
    )


@patch("armorer.tools.app_setup.apply_openclaw_config")
@patch("armorer.tools.app_setup.get_openclaw_setup_context")
def test_update_openclaw_setup_merges_skills_and_saves_credentials_redacted(mock_context, mock_apply):
    mock_context.return_value = {
        "ok": True,
        "current_config": {
            "primary_provider": "openai-codex",
            "default_model": "gpt-5.4",
            "enabled_channels": ["telegram"],
            "enabled_skills": ["healthcheck"],
            "web_search_provider": "disabled",
        },
    }
    mock_apply.return_value = {
        "ok": True,
        "message": "Applied",
        "warnings": [],
        "result": {
            "app_config_state": {
                "enabled_skills": ["healthcheck", "gh-issues"],
                "skill_settings": {"gh-issues": {"enabled": True, "apiKey": "ghp_secret"}},
            }
        },
    }

    result = update_openclaw_setup(
        "openclaw",
        add_skills=["gh-issues"],
        secrets={"GH_TOKEN": "ghp_secret"},
        bind_channels=False,
    )

    assert result["ok"] is True
    assert result["changed_fields"] == ["enabled_skills"]
    assert result["saved_secret_keys"] == ["GH_TOKEN"]
    assert result["result"]["result"]["app_config_state"]["skill_settings"]["gh-issues"]["apiKey"] == "[redacted]"
    mock_apply.assert_called_once_with(
        "openclaw",
        config_patch={"enabled_skills": ["healthcheck", "gh-issues"]},
        secrets={"GH_TOKEN": "ghp_secret"},
        bind_channels=False,
        unready_skill_action="",
    )


@patch("armorer.tools.app_setup.apply_openclaw_config")
@patch("armorer.tools.app_setup.get_openclaw_setup_context")
def test_update_openclaw_setup_supports_provider_model_and_channel_changes(mock_context, mock_apply):
    mock_context.return_value = {
        "ok": True,
        "current_config": {
            "primary_provider": "openai",
            "default_model": "gpt-4o",
            "enabled_channels": [],
            "enabled_skills": [],
            "web_search_provider": "disabled",
        },
    }
    mock_apply.return_value = {
        "ok": True,
        "message": "Applied",
        "warnings": [],
        "result": {},
    }

    result = update_openclaw_setup(
        "openclaw",
        provider="gemini",
        model="gemini-3.1-flash-lite-preview",
        enable_channels=["telegram"],
        secrets={"GEMINI_API_KEY": "secret"},
    )

    assert result["ok"] is True
    assert result["changed_fields"] == ["default_model", "enabled_channels", "primary_provider"]
    mock_apply.assert_called_once_with(
        "openclaw",
        config_patch={
            "primary_provider": "gemini",
            "default_model": "gemini-3.1-flash-lite-preview",
            "enabled_channels": ["telegram"],
        },
        secrets={"GEMINI_API_KEY": "secret"},
        bind_channels=True,
        unready_skill_action="",
    )


@patch("armorer.tools.app_setup._prepare_skill_settings")
@patch("armorer.tools.app_setup._provider_runtime_auth_statuses")
@patch("armorer.tools.app_setup._openclaw_provider_catalog")
@patch("armorer.tools.app_setup._openclaw_tailscale_state")
@patch("armorer.tools.app_setup.discover_openclaw_skills")
@patch("armorer.tools.app_setup.ConfigManager")
@patch("armorer.tools.app_setup.AppRegistry")
def test_validate_openclaw_selection_surfaces_pending_skill_decision_for_runtime_failures(
    mock_registry_cls,
    mock_cfg_cls,
    mock_discover_skills,
    mock_tailscale_state,
    mock_provider_catalog,
    mock_provider_auth,
    mock_prepare_skill_settings,
    tmp_path,
):
    install_dir = tmp_path / "openclaw"
    install_dir.mkdir()
    app_meta = SimpleNamespace(
        name="openclaw",
        install_path=str(install_dir),
        agent_id="openclaw",
        app_config_state={},
        managed_files=[],
        channels_enabled=[],
        skills_enabled=[],
        injected_skills=[],
    )
    registry = MagicMock()
    registry.get_app.return_value = app_meta
    mock_registry_cls.return_value = registry

    cfg = MagicMock()
    cfg.find_vault_key.return_value = None
    cfg.get_key.return_value = None
    cfg.get_scoped_secret.return_value = None
    mock_cfg_cls.return_value = cfg
    mock_discover_skills.return_value = [OpenClawSkill(key="gogcli", name="gogcli", description="GOG CLI", skill_dir=install_dir / "skills" / "gogcli")]
    mock_tailscale_state.return_value = {
        "remote_available": True,
        "remote_logged_in": True,
        "serve_enabled": True,
        "remote_magicdns_name": "",
    }
    mock_provider_catalog.return_value = {
        "providers": ["openai"],
        "provider_default_models": {"openai": "gpt-4o"},
        "provider_models": {"openai": ["gpt-4o"]},
        "discovery_error": "",
    }
    mock_provider_auth.return_value = {}
    mock_prepare_skill_settings.return_value = (
        [],
        {},
        [],
            {
                "gogcli": {
                    "key": "gogcli",
                    "ready": False,
                    "selectable": True,
                    "status": "auto_installable",
                    "reason": "Unavailable on container linux runtime: skill only declares brew installers.",
                    "missing_env": [],
                    "missing_bins": ["gog"],
                    "auto_install_supported": True,
                    "unsupported_installers": ["Install with Homebrew"],
                    "runtime_verify_failed": False,
                    "install_attempted": False,
                    "installed": False,
                    "selected_installer": "",
            }
        },
    )

    validation = validate_openclaw_selection(
        "openclaw",
        config_patch={
            "primary_provider": "openai",
            "default_model": "gpt-4o",
            "enabled_channels": [],
            "enabled_skills": ["gogcli"],
            "web_search_provider": "disabled",
        },
        secrets={"OPENAI_API_KEY": "sk-test"},
    )

    assert validation["ok"] is True
    assert not validation["missing_credentials"]
    assert validation["pending_skill_decision"]["failed_skills"][0]["key"] == "gogcli"
    assert "brew installers" in validation["pending_skill_decision"]["failed_skills"][0]["reason"]


@patch("armorer.tools.app_setup.load_openclaw_instance_config")
@patch("armorer.tools.app_setup.validate_openclaw_selection")
@patch("armorer.tools.app_setup.AppRegistry")
@patch("armorer.tools.app_setup.ConfigManager")
def test_apply_openclaw_config_requires_confirmation_for_unready_skills(
    mock_cfg_cls,
    mock_registry_cls,
    mock_validate,
    mock_load_config,
    tmp_path,
):
    install_dir = tmp_path / "openclaw"
    install_dir.mkdir()
    app_meta = SimpleNamespace(
        agent_id="openclaw",
        name="openclaw",
        install_path=str(install_dir),
        app_config_state={},
        managed_files=[],
        channels_enabled=[],
        skills_enabled=[],
        injected_skills=[],
    )
    registry = MagicMock()
    registry.get_app.return_value = app_meta
    mock_registry_cls.return_value = registry
    mock_cfg_cls.return_value = MagicMock()
    mock_load_config.return_value = OpenClawInstanceConfig(
        access_mode="local",
        primary_provider="openai",
        default_model="gpt-4o",
        enabled_channels=[],
        enabled_skills=["gogcli"],
        trusted_proxies=[],
        skill_settings={},
        web_search_provider="disabled",
    )
    mock_validate.return_value = {
        "ok": True,
        "warnings": [],
        "errors": [],
        "missing_credentials": [],
        "prepared_skills": [],
        "skill_settings": {},
        "skill_outcomes": {},
        "pending_skill_decision": {
            "message": "Some selected skills could not be prepared in the OpenClaw runtime. Continue without them?",
            "failed_skills": [{"key": "gogcli", "reason": "runtime binaries still missing: gog"}],
            "continue_with_skills": [],
            "options": ["continue_without_failed", "stop_and_revise", "retry_after_runtime_changes"],
        },
    }

    result = apply_openclaw_config(
        "openclaw",
        config_patch={"enabled_skills": ["gogcli"]},
        bind_channels=False,
    )

    assert result["ok"] is False
    assert result["requires_confirmation"] is True
    assert result["pending_skill_decision"]["failed_skills"][0]["key"] == "gogcli"


@patch("armorer.main._prepare_openclaw_skills")
@patch("armorer.main._prompt_secret_with_help")
@patch("armorer.main.discover_openclaw_skills")
@patch("armorer.main._ui_confirm")
@patch("armorer.main._ui_checkbox")
@patch("armorer.main._ui_text")
@patch("armorer.main._ui_select")
@patch("armorer.main.ConfigManager")
@patch("armorer.main.load_openclaw_instance_config")
def test_configure_openclaw_instance_confirms_empty_channel_selection(
    mock_load_config,
    mock_config_cls,
    mock_ui_select,
    mock_ui_text,
    mock_ui_checkbox,
    mock_ui_confirm,
    mock_discover_skills,
    mock_prompt_secret,
    mock_prepare_skills,
    tmp_path,
):
    install_dir = tmp_path / "openclaw"
    install_dir.mkdir()
    app_meta = SimpleNamespace(name="openclaw", app_config_state={})
    mock_load_config.return_value = OpenClawInstanceConfig(
        access_mode="local",
        primary_provider="openai",
        default_model="gpt-4o",
        enabled_channels=["telegram"],
        enabled_skills=[],
        trusted_proxies=[],
        skill_settings={},
        web_search_provider="disabled",
    )
    mock_config_cls.return_value = MagicMock()
    mock_ui_select.side_effect = ["openai", "gpt-5.4", "disabled"]
    mock_ui_text.return_value = "gpt-5.4"
    mock_ui_checkbox.side_effect = [[], ["discord"], []]
    mock_ui_confirm.side_effect = [False, True, True]
    mock_discover_skills.return_value = []
    mock_prompt_secret.return_value = None
    mock_prepare_skills.return_value = ([], {}, {})

    config_state, secrets = _configure_openclaw_instance(app_meta, install_dir)

    assert config_state.enabled_channels == ["discord"]
    assert secrets["__ARMORER_BIND_CHANNELS__"] == "true"
    assert mock_ui_checkbox.call_count == 3
    assert mock_ui_confirm.call_args_list[0].args[0] == "You did not select any chat connections. Continue without enabling any channels?"


@patch("armorer.main.approve_openclaw_pairings")
@patch("armorer.main.discover_openclaw_pairing_requests")
@patch("armorer.main._ui_text")
@patch("armorer.main._ui_confirm")
def test_prompt_openclaw_pairing_followup_uses_detected_code_when_bot_reply_is_missing(
    mock_confirm,
    mock_text,
    mock_discover,
    mock_approve,
    tmp_path,
):
    mock_discover.return_value = [
        {
            "id": "350926187",
            "code": "B3KHK7HN",
            "username": "Shot2kill",
        }
    ]
    mock_confirm.return_value = True
    mock_text.return_value = ""
    mock_approve.return_value = {
        "statuses": {"telegram": {"approved": True, "detail": "approved"}},
        "warnings": [],
    }

    result = _prompt_openclaw_pairing_followup(tmp_path, ["telegram"])

    mock_approve.assert_called_once_with(tmp_path, {"telegram": "B3KHK7HN"})
    assert result["statuses"]["telegram"]["approved"] is True


@patch("armorer.apps.openclaw.config_adapter.ConfigManager")
@patch("armorer.apps.openclaw.config_adapter.ensure_openclaw_instance_ports")
@patch("armorer.apps.openclaw.config_adapter._endpoint_reachable", return_value=True)
def test_apply_openclaw_instance_config_writes_env_and_json(mock_endpoint_reachable, mock_ports, mock_cfg_cls, tmp_path):
    (tmp_path / ".env").write_text("OPENCLAW_CONFIG_DIR=./.openclaw\nOPENCLAW_WORKSPACE_DIR=./workspace\n")
    (tmp_path / "docker-compose.yml").write_text(
        "services:\n  openclaw-gateway:\n    image: test\n  openclaw-cli:\n    image: test\n    network_mode: service:openclaw-gateway\n"
    )
    mock_cfg = MagicMock()
    mock_cfg.get_key.side_effect = lambda key: {
        "ARMORER_OTEL_ENDPOINT": "http://127.0.0.1:4318",
        "ARMORER_OTEL_COLLECTOR_PORT": "4318",
        "ARMORER_OPENCLAW_OTEL_ENABLED": "true",
    }.get(key)
    mock_cfg_cls.return_value = mock_cfg
    cfg = OpenClawInstanceConfig(
        access_mode="reverse_proxy",
        primary_provider="openai",
        default_model="gpt-4o",
        enabled_channels=["telegram"],
        enabled_skills=["filesystem"],
        trusted_proxies=["10.0.0.2"],
        skill_settings={"filesystem": {"enabled": True, "env": {"ROOT_DIR": "/tmp"}}},
        web_search_provider="brave",
    )

    result = apply_openclaw_instance_config(
        tmp_path,
        cfg,
        secrets_map={
            "OPENAI_API_KEY": "sk-test",
            "TELEGRAM_BOT_TOKEN": "tg-token",
            "BRAVE_API_KEY": "brave-key",
        },
    )

    env_text = (tmp_path / ".env").read_text()
    runtime_env_text = (tmp_path / ".openclaw" / ".env").read_text()
    data = json.loads((tmp_path / ".openclaw" / "openclaw.json").read_text())

    assert "OPENAI_API_KEY=sk-test" in env_text
    assert "TELEGRAM_BOT_TOKEN=tg-token" in env_text
    assert "OPENAI_API_KEY=sk-test" in runtime_env_text
    assert "TELEGRAM_BOT_TOKEN=tg-token" in runtime_env_text
    assert "BRAVE_API_KEY=brave-key" in runtime_env_text
    assert "OPENCLAW_GATEWAY_TOKEN=" in env_text
    assert "OPENCLAW_GATEWAY_BIND=lan" in env_text
    assert "MODEL_PROVIDER=openai" in env_text
    assert "Armorer_MODEL=gpt-4o" in env_text
    assert data["gateway"]["controlUi"]["allowedOrigins"]
    assert "trustedProxies" not in data["gateway"]
    assert data["agents"]["defaults"]["model"]["primary"] == "openai/gpt-4o"
    assert data["diagnostics"]["enabled"] is True
    assert data["diagnostics"]["otel"]["enabled"] is True
    assert data["diagnostics"]["otel"]["endpoint"] == "http://host.docker.internal:4318"
    assert data["diagnostics"]["otel"]["serviceName"] == tmp_path.name
    assert data["diagnostics"]["otel"]["traces"] is True
    assert data["diagnostics"]["otel"]["metrics"] is True
    assert data["diagnostics"]["otel"]["logs"] is True
    assert data["plugins"]["enabled"] is True
    assert data["plugins"]["slots"]["memory"] == "none"
    assert data["plugins"]["entries"]["memory-core"]["enabled"] is False
    assert data["plugins"]["entries"]["diagnostics-otel"]["enabled"] is True
    assert data["channels"]["telegram"]["enabled"] is True
    assert data["tools"]["web"]["search"]["enabled"] is True
    assert data["tools"]["web"]["search"]["provider"] == "brave"
    assert data["tools"]["web"]["search"]["apiKey"] == "brave-key"
    assert data["skills"]["entries"]["filesystem"]["enabled"] is True
    assert data["skills"]["entries"]["filesystem"]["env"]["ROOT_DIR"] == "/tmp"
    auth_store = json.loads((tmp_path / ".openclaw" / "agents" / "main" / "agent" / "auth-profiles.json").read_text())
    assert auth_store["profiles"]["openai:default"]["keyRef"]["id"] == "OPENAI_API_KEY"
    assert "armorer" not in data
    assert result["channels_enabled"] == ["telegram"]
    assert result["compose_changed"] is True
    compose_text = (tmp_path / "docker-compose.yml").read_text()
    assert compose_text.count("host.docker.internal:host-gateway") == 1
    assert "network_mode: service:openclaw-gateway" in compose_text


@patch("armorer.apps.openclaw.config_adapter.ConfigManager")
@patch("armorer.apps.openclaw.config_adapter.ensure_openclaw_instance_ports")
def test_apply_openclaw_instance_config_writes_ollama_runtime_config(mock_ports, mock_cfg_cls, tmp_path):
    (tmp_path / ".env").write_text("OPENCLAW_CONFIG_DIR=./.openclaw\nOPENCLAW_WORKSPACE_DIR=./workspace\n")
    mock_cfg = MagicMock()
    mock_cfg.get_key.side_effect = lambda key: None
    mock_cfg_cls.return_value = mock_cfg
    cfg = OpenClawInstanceConfig(
        access_mode="local",
        primary_provider="ollama",
        default_model="armorer-qwen3.5-9b",
        enabled_channels=[],
        enabled_skills=[],
        trusted_proxies=[],
        skill_settings={},
        web_search_provider="disabled",
    )

    apply_openclaw_instance_config(
        tmp_path,
        cfg,
        secrets_map={
            "OLLAMA_BASE_URL": "http://localhost:11434/v1/",
        },
    )

    env_text = (tmp_path / ".env").read_text()
    runtime_env_text = (tmp_path / ".openclaw" / ".env").read_text()
    data = json.loads((tmp_path / ".openclaw" / "openclaw.json").read_text())

    assert "MODEL_PROVIDER=ollama" in env_text
    assert "Armorer_MODEL=armorer-qwen3.5-9b" in env_text
    assert "OLLAMA_BASE_URL=http://localhost:11434/v1/" in env_text
    assert "OLLAMA_API_KEY=ollama-local" in env_text
    assert "OLLAMA_BASE_URL=http://localhost:11434/v1/" in runtime_env_text
    assert "OLLAMA_API_KEY=ollama-local" in runtime_env_text
    assert data["agents"]["defaults"]["model"]["primary"] == "ollama/armorer-qwen3.5-9b"
    assert data["models"]["providers"]["ollama"]["baseUrl"] == "http://host.docker.internal:11434"
    assert data["models"]["providers"]["ollama"]["api"] == "ollama"
    assert data["models"]["providers"]["ollama"]["apiKey"] == "ollama-local"
    assert data["models"]["providers"]["ollama"]["models"][0]["id"] == "armorer-qwen3.5-9b"


@patch("armorer.apps.openclaw.config_adapter.ensure_openclaw_instance_ports")
def test_apply_openclaw_instance_config_maps_gemini_to_google_provider(mock_ports, tmp_path):
    (tmp_path / ".env").write_text("OPENCLAW_CONFIG_DIR=./.openclaw\nOPENCLAW_WORKSPACE_DIR=./workspace\n")
    cfg = OpenClawInstanceConfig(
        access_mode="local",
        primary_provider="gemini",
        default_model="gemini-flash-lite-latest",
        enabled_channels=[],
        enabled_skills=[],
        trusted_proxies=[],
        skill_settings={},
        web_search_provider="disabled",
    )

    apply_openclaw_instance_config(
        tmp_path,
        cfg,
        secrets_map={"GEMINI_API_KEY": "gm-test"},
    )

    runtime_env_text = (tmp_path / ".openclaw" / ".env").read_text()
    data = json.loads((tmp_path / ".openclaw" / "openclaw.json").read_text())
    auth_store = json.loads((tmp_path / ".openclaw" / "agents" / "main" / "agent" / "auth-profiles.json").read_text())
    paired_store = json.loads((tmp_path / ".openclaw" / "devices" / "paired.json").read_text())
    paired_device = next(iter(paired_store.values()))

    assert data["agents"]["defaults"]["model"]["primary"] == "google/gemini-flash-lite-latest"
    assert "GEMINI_API_KEY=gm-test" in runtime_env_text
    assert auth_store["profiles"]["google:default"] == {
        "type": "api_key",
        "provider": "google",
        "keyRef": {"source": "env", "provider": "default", "id": "GEMINI_API_KEY"},
    }
    assert paired_device["roles"] == ["operator"]
    assert paired_device["tokens"]["operator"]["role"] == "operator"
    assert "operator.write" in paired_device["tokens"]["operator"]["scopes"]


@patch("armorer.apps.openclaw.config_adapter.ensure_openclaw_instance_ports")
def test_apply_openclaw_instance_config_removes_stale_runtime_env_for_unselected_managed_keys(mock_ports, tmp_path):
    (tmp_path / ".env").write_text("OPENCLAW_CONFIG_DIR=./.openclaw\nOPENCLAW_WORKSPACE_DIR=./workspace\n")
    (tmp_path / ".openclaw").mkdir()
    (tmp_path / ".openclaw" / ".env").write_text(
        "OPENAI_API_KEY=old-openai\n"
        "TELEGRAM_BOT_TOKEN=old-telegram\n"
        "UNMANAGED_KEY=keep-me\n"
    )
    cfg = OpenClawInstanceConfig(
        access_mode="local",
        primary_provider="gemini",
        default_model="gemini-flash-lite-latest",
        enabled_channels=[],
        enabled_skills=[],
        trusted_proxies=[],
        skill_settings={},
        web_search_provider="disabled",
    )

    apply_openclaw_instance_config(
        tmp_path,
        cfg,
        secrets_map={"GEMINI_API_KEY": "gm-test"},
    )

    runtime_env_text = (tmp_path / ".openclaw" / ".env").read_text()
    assert "GEMINI_API_KEY=gm-test" in runtime_env_text
    assert "OPENAI_API_KEY=" not in runtime_env_text
    assert "TELEGRAM_BOT_TOKEN=" not in runtime_env_text
    assert "UNMANAGED_KEY=keep-me" in runtime_env_text


@patch("armorer.apps.openclaw.config_adapter.ensure_openclaw_instance_ports")
def test_apply_openclaw_instance_config_preserves_existing_required_runtime_env_in_compose_env(mock_ports, tmp_path):
    (tmp_path / ".env").write_text("OPENCLAW_CONFIG_DIR=./.openclaw\nOPENCLAW_WORKSPACE_DIR=./workspace\n")
    (tmp_path / ".openclaw").mkdir()
    (tmp_path / ".openclaw" / ".env").write_text("GEMINI_API_KEY=gm-existing\nGH_TOKEN=gh-existing\n")
    (tmp_path / ".openclaw" / "openclaw.json").write_text(
        json.dumps(
            {
                "models": {
                    "providers": {
                        "gemini": {
                            "apiKey": {
                                "source": "env",
                                "provider": "default",
                                "id": "GEMINI_API_KEY",
                            },
                        },
                    },
                },
            }
        )
    )
    skill_dir = tmp_path / "skills" / "gh-issues"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        """---
name: gh-issues
description: GitHub issues
metadata:
  openclaw:
    primaryEnv: GH_TOKEN
    requires:
      env: [GH_TOKEN]
---
"""
    )
    cfg = OpenClawInstanceConfig(
        access_mode="local",
        primary_provider="openai-codex",
        default_model="gpt-5.5",
        enabled_channels=[],
        enabled_skills=["gh-issues"],
        trusted_proxies=[],
        skill_settings={"gh-issues": {"enabled": True, "apiKey": "gh-existing"}},
        web_search_provider="disabled",
    )

    apply_openclaw_instance_config(tmp_path, cfg, secrets_map={})

    env_text = (tmp_path / ".env").read_text()
    runtime_env_text = (tmp_path / ".openclaw" / ".env").read_text()
    assert "GEMINI_API_KEY=gm-existing" in env_text
    assert "GH_TOKEN=gh-existing" in env_text
    assert "GEMINI_API_KEY=gm-existing" in runtime_env_text
    assert "GH_TOKEN=gh-existing" in runtime_env_text


@patch("armorer.apps.openclaw.config_adapter.discover_openclaw_skills")
@patch("armorer.apps.openclaw.config_adapter.ensure_openclaw_instance_ports")
def test_apply_openclaw_instance_config_syncs_skill_env_into_runtime_env(mock_ports, mock_discover_skills, tmp_path):
    (tmp_path / ".env").write_text("OPENCLAW_CONFIG_DIR=./.openclaw\nOPENCLAW_WORKSPACE_DIR=./workspace\n")
    mock_discover_skills.return_value = [
        OpenClawSkill(
            key="notion",
            name="Notion",
            description="Notion integration",
            skill_dir=tmp_path / "skills" / "notion",
            primary_env="NOTION_API_KEY",
            required_env=["NOTION_API_KEY"],
        )
    ]
    cfg = OpenClawInstanceConfig(
        access_mode="local",
        primary_provider="openai",
        default_model="gpt-4o",
        enabled_channels=[],
        enabled_skills=["notion"],
        trusted_proxies=[],
        skill_settings={
            "notion": {
                "enabled": True,
                "env": {"NOTION_API_KEY": "ntn-inline"},
            }
        },
        web_search_provider="disabled",
    )

    apply_openclaw_instance_config(
        tmp_path,
        cfg,
        secrets_map={"OPENAI_API_KEY": "sk-test", "NOTION_API_KEY": "ntn-secret"},
    )

    runtime_env_text = (tmp_path / ".openclaw" / ".env").read_text()
    assert "OPENAI_API_KEY=sk-test" in runtime_env_text
    assert "NOTION_API_KEY=ntn-secret" in runtime_env_text


def test_load_openclaw_instance_config_reads_enabled_channels_from_openclaw_json(tmp_path):
    (tmp_path / ".openclaw").mkdir(parents=True)
    (tmp_path / ".openclaw" / "openclaw.json").write_text(
        json.dumps(
            {
                "channels": {
                    "telegram": {"enabled": True},
                }
            }
        )
    )

    current = load_openclaw_instance_config(tmp_path, {})

    assert "telegram" in current.enabled_channels


def test_load_openclaw_instance_config_infers_proxy_webhook_mode_from_openclaw_json(tmp_path):
    (tmp_path / ".openclaw").mkdir(parents=True)
    (tmp_path / ".openclaw" / "openclaw.json").write_text(
        json.dumps(
            {
                "channels": {
                    "telegram": {
                        "enabled": True,
                        "webhookUrl": "https://raspberrypi.tail4b0864.ts.net/api/openclaw/telegram/openclaw/webhook",
                        "webhookSecret": "secret-123",
                        "webhookHost": "openclaw-gateway",
                        "webhookPort": 3000,
                        "webhookPath": "/api/telegram/webhook",
                    }
                }
            }
        )
    )

    current = load_openclaw_instance_config(tmp_path, {})

    assert current.telegram_channel_mode == "proxy-webhook"
    assert current.telegram_public_webhook_url == "https://raspberrypi.tail4b0864.ts.net/api/openclaw/telegram/openclaw/webhook"
    assert current.telegram_internal_webhook_url == "http://openclaw-gateway:3000/api/telegram/webhook"
    assert current.telegram_webhook_secret == "secret-123"


@patch("armorer.apps.openclaw.config_adapter.ensure_openclaw_instance_ports")
def test_apply_openclaw_instance_config_disables_existing_unselected_channel(mock_ports, tmp_path):
    (tmp_path / ".env").write_text("OPENCLAW_CONFIG_DIR=./.openclaw\nOPENCLAW_WORKSPACE_DIR=./workspace\n")
    (tmp_path / ".openclaw").mkdir()
    (tmp_path / ".openclaw" / "openclaw.json").write_text(
        json.dumps(
            {
                "channels": {
                    "telegram": {"enabled": True},
                    "discord": {"enabled": True},
                }
            }
        )
    )
    cfg = OpenClawInstanceConfig(
        access_mode="local",
        primary_provider="openai",
        default_model="gpt-4o",
        enabled_channels=["telegram"],
        enabled_skills=[],
        trusted_proxies=[],
        skill_settings={},
        web_search_provider="disabled",
    )

    apply_openclaw_instance_config(
        tmp_path,
        cfg,
        secrets_map={
            "OPENAI_API_KEY": "sk-test",
            "TELEGRAM_BOT_TOKEN": "tg-token",
        },
    )

    data = json.loads((tmp_path / ".openclaw" / "openclaw.json").read_text())
    assert data["channels"]["telegram"]["enabled"] is True
    assert data["channels"]["discord"]["enabled"] is False


@patch("armorer.apps.openclaw.config_adapter.ensure_openclaw_instance_ports")
def test_apply_openclaw_instance_config_persists_proxy_webhook_telegram_fields(mock_ports, tmp_path):
    (tmp_path / ".env").write_text("OPENCLAW_CONFIG_DIR=./.openclaw\nOPENCLAW_WORKSPACE_DIR=./workspace\n")
    cfg = OpenClawInstanceConfig(
        access_mode="remote_tailscale",
        remote_magicdns_name="raspberrypi.tail4b0864.ts.net",
        primary_provider="gemini",
        default_model="gemini-3.1-flash-lite-preview",
        enabled_channels=["telegram"],
        telegram_channel_mode="proxy-webhook",
        telegram_public_webhook_url="https://raspberrypi.tail4b0864.ts.net/api/openclaw/telegram/openclaw/webhook",
        telegram_internal_webhook_url="http://openclaw-gateway:3000/api/telegram/webhook",
        telegram_webhook_secret="secret-123",
        enabled_skills=[],
        trusted_proxies=[],
        skill_settings={},
        web_search_provider="disabled",
    )

    apply_openclaw_instance_config(
        tmp_path,
        cfg,
        secrets_map={
            "GEMINI_API_KEY": "gm-test",
            "TELEGRAM_BOT_TOKEN": "tg-token",
        },
    )

    data = json.loads((tmp_path / ".openclaw" / "openclaw.json").read_text())
    telegram_cfg = data["channels"]["telegram"]
    assert telegram_cfg["enabled"] is True
    assert telegram_cfg["botToken"] == "tg-token"
    assert telegram_cfg["webhookUrl"] == "https://raspberrypi.tail4b0864.ts.net/api/openclaw/telegram/openclaw/webhook"
    assert telegram_cfg["webhookSecret"] == "secret-123"
    assert telegram_cfg["webhookHost"] == "openclaw-gateway"
    assert telegram_cfg["webhookPort"] == 3000
    assert telegram_cfg["webhookPath"] == "/api/telegram/webhook"


@patch("armorer.apps.openclaw.config_adapter.ensure_openclaw_instance_ports")
def test_apply_openclaw_instance_config_disables_previously_managed_unselected_skill(mock_ports, tmp_path):
    (tmp_path / ".env").write_text("OPENCLAW_CONFIG_DIR=./.openclaw\nOPENCLAW_WORKSPACE_DIR=./workspace\n")
    (tmp_path / ".openclaw").mkdir()
    (tmp_path / ".openclaw" / "openclaw.json").write_text(
        json.dumps(
            {
                "skills": {
                    "entries": {
                        "blogwatcher": {"enabled": True},
                        "github": {"enabled": True},
                        "xurl": {"enabled": True},
                        "manual-skill": {"enabled": True},
                    }
                }
            }
        )
    )
    cfg = OpenClawInstanceConfig(
        access_mode="local",
        primary_provider="gemini",
        default_model="gemini-flash-lite-latest",
        enabled_channels=[],
        enabled_skills=["blogwatcher"],
        trusted_proxies=[],
        skill_settings={"blogwatcher": {"enabled": True}},
        web_search_provider="disabled",
    )

    apply_openclaw_instance_config(
        tmp_path,
        cfg,
        secrets_map={"GEMINI_API_KEY": "gem-key"},
        managed_skill_keys=["blogwatcher", "github", "xurl"],
    )

    data = json.loads((tmp_path / ".openclaw" / "openclaw.json").read_text())
    assert data["skills"]["entries"]["blogwatcher"]["enabled"] is True
    assert data["skills"]["entries"]["github"]["enabled"] is False
    assert data["skills"]["entries"]["xurl"]["enabled"] is False
    assert data["skills"]["entries"]["manual-skill"]["enabled"] is True


@patch("armorer.main._check_notifications")
@patch("armorer.main.load_dotenv")
@patch("armorer.main._configure_openclaw_instance")
@patch("armorer.main.apply_openclaw_config")
@patch("armorer.main.AppRegistry")
def test_app_configure_updates_registry_for_openclaw(
    mock_registry_cls,
    mock_apply_tool,
    mock_configure,
    mock_load_dotenv,
    mock_check_notifications,
    tmp_path,
):
    install_dir = tmp_path / "openclaw"
    install_dir.mkdir()
    (install_dir / ".env").write_text("")
    app_meta = SimpleNamespace(
        name="openclaw",
        install_path=str(install_dir),
        agent_id="openclaw",
        app_config_state={},
        managed_files=[],
        channels_enabled=[],
        skills_enabled=[],
        injected_skills=[],
    )
    registry = MagicMock()
    registry.get_app.return_value = app_meta
    mock_registry_cls.return_value = registry
    mock_configure.return_value = (
        OpenClawInstanceConfig(access_mode="local", primary_provider="openai", default_model="gpt-4o"),
        {"OPENAI_API_KEY": "sk-test"},
    )
    mock_apply_tool.return_value = {
        "ok": True,
        "warnings": [],
        "channel_verification": {"statuses": {}, "warnings": []},
        "result": {
            "app_config_state": {"access_mode": "local", "primary_provider": "openai", "default_model": "gpt-4o"},
            "managed_files": [".env", ".openclaw/openclaw.json"],
            "channels_enabled": [],
            "skills_enabled": ["filesystem"],
        },
    }

    result = runner.invoke(app, ["app", "configure", "openclaw"])

    assert result.exit_code == 0
    assert "OpenClaw is configured inside Armorer" in result.stdout
    mock_apply_tool.assert_called_once()


@patch("armorer.main._check_notifications")
@patch("armorer.main.load_dotenv")
@patch("armorer.main.apply_openclaw_config")
@patch("armorer.main.AppRegistry")
def test_app_configure_supports_noninteractive_flags(
    mock_registry_cls,
    mock_apply_tool,
    mock_load_dotenv,
    mock_check_notifications,
    tmp_path,
):
    install_dir = tmp_path / "openclaw"
    install_dir.mkdir()
    (install_dir / ".env").write_text("")
    app_meta = SimpleNamespace(
        name="openclaw",
        install_path=str(install_dir),
        agent_id="openclaw",
        app_config_state={},
        managed_files=[],
        channels_enabled=[],
        skills_enabled=[],
        injected_skills=[],
    )
    registry = MagicMock()
    registry.get_app.return_value = app_meta
    mock_registry_cls.return_value = registry
    mock_apply_tool.return_value = {
        "ok": True,
        "warnings": [],
        "channel_verification": {"statuses": {}, "warnings": []},
        "result": {
            "app_config_state": {
                "primary_provider": "gemini",
                "default_model": "gemini-flash-lite-latest",
                "enabled_channels": ["telegram"],
                "enabled_skills": ["github"],
            },
            "managed_files": [".env", ".openclaw/openclaw.json"],
            "channels_enabled": ["telegram"],
            "skills_enabled": ["github"],
        },
    }

    result = runner.invoke(
        app,
        [
            "app",
            "config",
            "openclaw",
            "--provider",
            "gemini",
            "--model",
            "gemini-flash-lite-latest",
            "--channel",
            "telegram",
            "--skill",
            "github",
            "--secret",
            "GEMINI_API_KEY=gm-test",
            "--secret",
            "TELEGRAM_BOT_TOKEN=tg-test",
        ],
    )

    assert result.exit_code == 0
    assert "OpenClaw is configured inside Armorer" in result.stdout
    mock_apply_tool.assert_called_once_with(
        "openclaw",
        config_patch={
            "primary_provider": "gemini",
            "default_model": "gemini-flash-lite-latest",
            "enabled_channels": ["telegram"],
            "enabled_skills": ["github"],
        },
        secrets={
            "GEMINI_API_KEY": "gm-test",
            "TELEGRAM_BOT_TOKEN": "tg-test",
        },
        bind_channels=True,
        pairing_codes={},
    )


@patch("armorer.main._check_notifications")
@patch("armorer.main.load_dotenv")
@patch("armorer.main.apply_openclaw_config")
@patch("armorer.main.AppRegistry")
def test_app_configure_supports_skip_bind(
    mock_registry_cls,
    mock_apply_tool,
    mock_load_dotenv,
    mock_check_notifications,
    tmp_path,
):
    install_dir = tmp_path / "openclaw"
    install_dir.mkdir()
    (install_dir / ".env").write_text("")
    app_meta = SimpleNamespace(
        name="openclaw",
        install_path=str(install_dir),
        agent_id="openclaw",
        app_config_state={},
        managed_files=[],
        channels_enabled=[],
        skills_enabled=[],
        injected_skills=[],
    )
    registry = MagicMock()
    registry.get_app.return_value = app_meta
    mock_registry_cls.return_value = registry
    mock_apply_tool.return_value = {
        "ok": True,
        "warnings": [],
        "channels_bound": False,
        "channel_verification": {"statuses": {}, "warnings": []},
        "result": {
            "app_config_state": {
                "primary_provider": "gemini",
                "default_model": "gemini-flash-lite-latest",
                "enabled_channels": ["telegram"],
                "enabled_skills": [],
            },
            "managed_files": [".env", ".openclaw/openclaw.json"],
            "channels_enabled": ["telegram"],
            "skills_enabled": [],
        },
    }

    result = runner.invoke(
        app,
        [
            "app",
            "config",
            "openclaw",
            "--provider",
            "gemini",
            "--model",
            "gemini-flash-lite-latest",
            "--channel",
            "telegram",
            "--skip-bind",
        ],
    )

    assert result.exit_code == 0
    assert "Channel verification: deferred" in result.stdout
    assert mock_apply_tool.call_args.kwargs["bind_channels"] is False


@patch("armorer.apps.openclaw.config_adapter.ensure_openclaw_instance_ports")
@patch("armorer.tools.app_setup.discover_openclaw_skills")
@patch("armorer.tools.app_setup._provider_runtime_auth_statuses")
@patch("armorer.tools.app_setup._openclaw_provider_catalog")
@patch("armorer.tools.app_setup.approve_openclaw_pairings")
@patch("armorer.tools.app_setup.verify_openclaw_channels")
@patch("armorer.tools.app_setup.bind_openclaw_channels")
@patch("armorer.tools.app_setup.wait_for_compose_service_ready")
@patch("armorer.tools.app_setup.recreate_compose_service")
@patch("armorer.tools.app_setup.load_compose_services")
@patch("armorer.tools.app_setup.tailscale_serve_status_summary")
@patch("armorer.tools.app_setup.tailscale_status_summary")
@patch("armorer.tools.app_setup.ConfigManager")
@patch("armorer.tools.app_setup.AppRegistry")
def test_openclaw_chat_tools_context_validate_apply(
    mock_registry_cls,
    mock_cfg_cls,
    mock_tailscale,
    mock_serve_status,
    mock_load_compose_services,
    mock_recreate_compose_service,
    mock_wait_ready,
    mock_bind_channels,
    mock_verify_channels,
    mock_approve_pairings,
    mock_provider_catalog,
    mock_provider_auth,
    mock_discover_skills,
    mock_ports,
    tmp_path,
):
    install_dir = tmp_path / "openclaw"
    (install_dir / ".openclaw").mkdir(parents=True)
    (install_dir / ".env").write_text("OPENCLAW_CONFIG_DIR=./.openclaw\nOPENCLAW_WORKSPACE_DIR=./workspace\n")
    (install_dir / ".openclaw" / "openclaw.json").write_text("{}\n")

    cfg = MagicMock()
    cfg.find_vault_key.return_value = None
    cfg.get_key.return_value = None
    mock_cfg_cls.return_value = cfg
    mock_provider_auth.return_value = {}
    mock_provider_catalog.return_value = {
        "providers": ["openai"],
        "provider_default_models": {"openai": "gpt-4o"},
        "provider_models": {"openai": ["gpt-4o"]},
        "discovery_error": "",
    }
    mock_discover_skills.return_value = []
    mock_load_compose_services.return_value = []
    mock_recreate_compose_service.return_value = {"restarted": False}
    mock_wait_ready.return_value = {"ready": False}
    mock_bind_channels.return_value = {"bound": [], "warnings": []}
    mock_verify_channels.return_value = {"statuses": {}, "warnings": []}
    mock_approve_pairings.return_value = {"statuses": {}, "warnings": []}
    mock_tailscale.return_value = {
        "available": False,
        "logged_in": False,
        "magicdns_name": "",
        "tailnet_name": "",
        "reachable": False,
        "last_check_error": "Tailscale CLI is not installed on this host.",
    }
    mock_serve_status.return_value = {
        "available": False,
        "enabled": False,
        "configured": False,
        "enable_url": "",
        "last_check_error": "Tailscale CLI is not installed on this host.",
    }
    mock_ports.return_value = {
        "OPENCLAW_GATEWAY_PORT": "18789",
        "OPENCLAW_BRIDGE_PORT": "18790",
    }

    app_meta = SimpleNamespace(
        name="openclaw",
        install_path=str(install_dir),
        agent_id="openclaw",
        app_config_state={},
        managed_files=[],
        channels_enabled=[],
        skills_enabled=[],
        injected_skills=[],
    )
    registry = MagicMock()
    registry.get_app.return_value = app_meta
    mock_registry_cls.return_value = registry

    context = get_openclaw_setup_context("openclaw")
    assert context["ok"] is True
    assert "current_config" in context
    assert "options" in context
    assert context["state_summary"]["provider"] == "openai"
    assert "setup_kb" in context
    assert context["setup_kb"]["next_questions"]

    validation = validate_openclaw_selection(
        "openclaw",
        config_patch={
            "primary_provider": "openai",
            "default_model": "gpt-4o",
            "enabled_channels": [],
            "enabled_skills": [],
            "web_search_provider": "disabled",
        },
        secrets={"OPENAI_API_KEY": "sk-test"},
    )
    assert validation["ok"] is True

    result = apply_openclaw_config(
        "openclaw",
        config_patch={
            "primary_provider": "openai",
            "default_model": "gpt-4o",
            "enabled_channels": [],
            "enabled_skills": [],
            "web_search_provider": "disabled",
        },
        secrets={"OPENAI_API_KEY": "sk-test"},
    )
    assert result["ok"] is True
    assert "Applied OpenClaw configuration for 'openclaw'." in result["message"]

    env_text = (install_dir / ".env").read_text()
    data = json.loads((install_dir / ".openclaw" / "openclaw.json").read_text())
    assert "OPENCLAW_GATEWAY_BIND=lan" in env_text
    assert "armorer" not in data
    registry.add_app.assert_called_once()


@patch("armorer.tools.app_setup.approve_openclaw_pairings")
@patch("armorer.tools.app_setup.verify_openclaw_channels")
@patch("armorer.tools.app_setup.bind_openclaw_channels")
@patch("armorer.tools.app_setup.ensure_tailscale_serve")
@patch("armorer.tools.app_setup.wait_for_compose_service_ready")
@patch("armorer.tools.app_setup.recreate_compose_service")
@patch("armorer.tools.app_setup.load_compose_services")
@patch("armorer.tools.app_setup.apply_openclaw_instance_config")
@patch("armorer.tools.app_setup.validate_openclaw_selection")
@patch("armorer.tools.app_setup.load_openclaw_instance_config")
@patch("armorer.tools.app_setup.ConfigManager")
@patch("armorer.tools.app_setup.AppRegistry")
def test_apply_openclaw_config_reuses_existing_credentials_in_runtime_apply(
    mock_registry_cls,
    mock_cfg_cls,
    mock_load_config,
    mock_validate,
    mock_apply_instance,
    mock_load_compose_services,
    mock_recreate_compose_service,
    mock_wait_ready,
    mock_ensure_tailscale_serve,
    mock_bind_channels,
    mock_verify_channels,
    mock_approve_pairings,
    tmp_path,
):
    install_dir = tmp_path / "openclaw"
    install_dir.mkdir()
    (install_dir / ".env").write_text("")
    app_meta = SimpleNamespace(
        name="openclaw",
        install_path=str(install_dir),
        agent_id="openclaw",
        app_config_state={},
        managed_files=[],
        channels_enabled=[],
        skills_enabled=[],
        injected_skills=[],
    )
    registry = MagicMock()
    registry.get_app.return_value = app_meta
    mock_registry_cls.return_value = registry

    cfg = MagicMock()
    cfg.find_vault_key.side_effect = lambda key: {
        "GEMINI_API_KEY": "gm-existing",
        "TELEGRAM_BOT_TOKEN": "tg-existing",
    }.get(key)
    cfg.get_scoped_secret.side_effect = lambda agent, key, fallback_to_global=False: {
        ("openclaw", "TELEGRAM_BOT_TOKEN"): "tg-existing",
    }.get((agent, key))
    cfg.get_key.return_value = None
    mock_cfg_cls.return_value = cfg

    mock_load_config.return_value = OpenClawInstanceConfig(
        access_mode="local",
        primary_provider="openai",
        default_model="gpt-4o",
        enabled_channels=[],
        enabled_skills=[],
        trusted_proxies=[],
        skill_settings={},
        web_search_provider="disabled",
    )
    mock_validate.return_value = {
        "ok": True,
        "warnings": [],
        "errors": [],
        "missing_credentials": [],
        "prepared_skills": [],
        "skill_settings": {},
    }
    mock_apply_instance.return_value = {
        "app_config_state": {"access_mode": "local", "primary_provider": "gemini", "default_model": "gemini-flash-lite-latest"},
        "managed_files": [".env", ".openclaw/openclaw.json"],
        "channels_enabled": ["telegram"],
        "skills_enabled": [],
        "runtime_env_changed": True,
    }
    mock_load_compose_services.return_value = {"openclaw-gateway": {}}
    mock_recreate_compose_service.return_value = SimpleNamespace(returncode=0, stdout="", stderr="")
    mock_wait_ready.return_value = {"ok": True, "status": "running", "health": "healthy"}
    mock_ensure_tailscale_serve.return_value = {
        "ok": True,
        "configured": True,
        "url": "https://raspberrypi.tailnet.ts.net",
        "magicdns_name": "raspberrypi.tailnet.ts.net",
        "message": "",
    }
    mock_bind_channels.return_value = {"bound_channels": ["telegram"], "warnings": []}
    mock_verify_channels.return_value = {"statuses": {"telegram": {"verified": True}}, "warnings": []}
    mock_approve_pairings.return_value = {"statuses": {"telegram": {"approved": True}}, "warnings": []}

    result = apply_openclaw_config(
        "openclaw",
        config_patch={
            "primary_provider": "gemini",
            "default_model": "gemini-flash-lite-latest",
            "enabled_channels": ["telegram"],
            "enabled_skills": [],
            "web_search_provider": "disabled",
        },
        secrets={},
        pairing_codes={"telegram": "PAIRME12"},
    )

    assert result["ok"] is True
    effective_secrets = mock_apply_instance.call_args.kwargs["secrets_map"]
    assert effective_secrets["GEMINI_API_KEY"] == "gm-existing"
    assert effective_secrets["TELEGRAM_BOT_TOKEN"] == "tg-existing"
    assert mock_bind_channels.call_args.args[2]["GEMINI_API_KEY"] == "gm-existing"
    assert mock_bind_channels.call_args.args[2]["TELEGRAM_BOT_TOKEN"] == "tg-existing"
    mock_recreate_compose_service.assert_called_once_with(install_dir, "openclaw-gateway")
    mock_wait_ready.assert_called_once_with(install_dir, "openclaw-gateway", timeout_seconds=480)
    mock_approve_pairings.assert_called_once_with(install_dir, {"telegram": "PAIRME12"})
    assert result["pairing_approval"]["statuses"]["telegram"]["approved"] is True
    assert result["runtime_restart"]["restarted"] is True
    mock_ensure_tailscale_serve.assert_not_called()


@patch("armorer.tools.app_setup.approve_openclaw_pairings")
@patch("armorer.tools.app_setup.verify_openclaw_channels")
@patch("armorer.tools.app_setup.bind_openclaw_channels")
@patch("armorer.tools.app_setup.wait_for_compose_service_ready")
@patch("armorer.tools.app_setup.recreate_compose_service")
@patch("armorer.tools.app_setup.load_compose_services")
@patch("armorer.tools.app_setup.apply_openclaw_instance_config")
@patch("armorer.tools.app_setup.validate_openclaw_selection")
@patch("armorer.tools.app_setup.load_openclaw_instance_config")
@patch("armorer.tools.app_setup.ConfigManager")
@patch("armorer.tools.app_setup.AppRegistry")
def test_apply_openclaw_config_skips_direct_bind_for_proxy_webhook_telegram(
    mock_registry_cls,
    mock_cfg_cls,
    mock_load_config,
    mock_validate,
    mock_apply_instance,
    mock_load_compose_services,
    mock_recreate_compose_service,
    mock_wait_ready,
    mock_bind_channels,
    mock_verify_channels,
    mock_approve_pairings,
    tmp_path,
):
    install_dir = tmp_path / "openclaw"
    install_dir.mkdir()
    (install_dir / ".env").write_text("")
    app_meta = SimpleNamespace(
        name="openclaw",
        install_path=str(install_dir),
        agent_id="openclaw",
        app_config_state={},
        managed_files=[],
        channels_enabled=[],
        skills_enabled=[],
        injected_skills=[],
    )
    registry = MagicMock()
    registry.get_app.return_value = app_meta
    mock_registry_cls.return_value = registry
    mock_cfg_cls.return_value = MagicMock()
    mock_load_config.return_value = OpenClawInstanceConfig(
        access_mode="local",
        primary_provider="gemini",
        default_model="gemini-3.1-flash-lite-preview",
        enabled_channels=["telegram"],
        telegram_channel_mode="proxy-webhook",
        telegram_public_webhook_url="https://raspberrypi.tail4b0864.ts.net/api/openclaw/telegram/openclaw/webhook",
        telegram_internal_webhook_url="http://openclaw-gateway:3000/api/telegram/webhook",
        telegram_webhook_secret="secret-123",
        enabled_skills=[],
        trusted_proxies=[],
        skill_settings={},
        web_search_provider="disabled",
    )
    mock_validate.return_value = {
        "ok": True,
        "warnings": [],
        "errors": [],
        "missing_credentials": [],
        "prepared_skills": [],
        "skill_settings": {},
        "proposed_config": {
            "access_mode": "local",
            "remote_host": "",
            "remote_magicdns_name": "",
            "primary_provider": "gemini",
            "default_model": "gemini-3.1-flash-lite-preview",
            "enabled_channels": ["telegram"],
            "telegram_channel_mode": "proxy-webhook",
            "telegram_public_webhook_url": "https://raspberrypi.tail4b0864.ts.net/api/openclaw/telegram/openclaw/webhook",
            "telegram_internal_webhook_url": "http://openclaw-gateway:3000/api/telegram/webhook",
            "telegram_webhook_secret": "secret-123",
            "enabled_skills": [],
            "trusted_proxies": [],
            "skill_settings": {},
            "web_search_provider": "disabled",
        },
    }
    mock_apply_instance.return_value = {
        "app_config_state": mock_validate.return_value["proposed_config"],
        "managed_files": [".env", ".openclaw/openclaw.json"],
        "channels_enabled": ["telegram"],
        "skills_enabled": [],
        "runtime_env_changed": False,
        "bootstrap_config_changed": False,
        "compose_changed": False,
        "runtime_access_issues": [],
    }
    mock_load_compose_services.return_value = []
    mock_bind_channels.return_value = {"bound_channels": [], "config_managed_channels": [], "warnings": []}
    mock_verify_channels.return_value = {"statuses": {"telegram": {"configured": True}}, "warnings": []}
    mock_approve_pairings.return_value = {"statuses": {}, "warnings": []}

    result = apply_openclaw_config(
        "openclaw",
        config_patch={
            "enabled_channels": ["telegram"],
            "telegram_channel_mode": "proxy-webhook",
            "telegram_public_webhook_url": "https://raspberrypi.tail4b0864.ts.net/api/openclaw/telegram/openclaw/webhook",
            "telegram_internal_webhook_url": "http://openclaw-gateway:3000/api/telegram/webhook",
            "telegram_webhook_secret": "secret-123",
        },
        secrets={"TELEGRAM_BOT_TOKEN": "tg-token"},
    )

    assert result["ok"] is True
    mock_bind_channels.assert_called_once()
    assert mock_bind_channels.call_args.args[1] == []
    assert "telegram" in result["channel_binding"]["config_managed_channels"]
    assert mock_verify_channels.call_args.args[1] == ["telegram"]


@patch("armorer.tools.app_setup.approve_openclaw_pairings")
@patch("armorer.tools.app_setup.verify_openclaw_channels")
@patch("armorer.tools.app_setup.bind_openclaw_channels")
@patch("armorer.tools.app_setup.ensure_tailscale_serve")
@patch("armorer.tools.app_setup.wait_for_compose_service_ready")
@patch("armorer.tools.app_setup.recreate_compose_service")
@patch("armorer.tools.app_setup.load_compose_services")
@patch("armorer.tools.app_setup.apply_openclaw_instance_config")
@patch("armorer.tools.app_setup.validate_openclaw_selection")
@patch("armorer.tools.app_setup.load_openclaw_instance_config")
@patch("armorer.tools.app_setup.ConfigManager")
@patch("armorer.tools.app_setup.AppRegistry")
def test_apply_openclaw_config_provisions_tailscale_serve_for_remote_mode(
    mock_registry_cls,
    mock_cfg_cls,
    mock_load_config,
    mock_validate,
    mock_apply_instance,
    mock_load_compose_services,
    mock_recreate_compose_service,
    mock_wait_ready,
    mock_ensure_tailscale_serve,
    mock_bind_channels,
    mock_verify_channels,
    mock_approve_pairings,
    tmp_path,
):
    install_dir = tmp_path / "openclaw"
    install_dir.mkdir()
    (install_dir / ".env").write_text("")
    app_meta = SimpleNamespace(
        name="openclaw",
        install_path=str(install_dir),
        agent_id="openclaw",
        app_config_state={},
        managed_files=[],
        channels_enabled=[],
        skills_enabled=[],
        injected_skills=[],
    )
    registry = MagicMock()
    registry.get_app.return_value = app_meta
    mock_registry_cls.return_value = registry

    cfg = MagicMock()
    cfg.find_vault_key.return_value = None
    cfg.get_scoped_secret.return_value = None
    cfg.get_key.return_value = None
    mock_cfg_cls.return_value = cfg

    mock_load_config.return_value = OpenClawInstanceConfig(
        access_mode="local",
        primary_provider="openai",
        default_model="gpt-4o",
        enabled_channels=[],
        enabled_skills=[],
        trusted_proxies=[],
        skill_settings={},
        web_search_provider="disabled",
    )
    mock_validate.return_value = {
        "ok": True,
        "warnings": [],
        "errors": [],
        "missing_credentials": [],
        "prepared_skills": [],
        "skill_settings": {},
        "proposed_config": {
            "access_mode": "remote_tailscale",
            "remote_host": "raspberrypi.tailnet.ts.net",
            "remote_magicdns_name": "raspberrypi.tailnet.ts.net",
            "primary_provider": "openai",
            "default_model": "gpt-4o",
            "enabled_channels": [],
            "enabled_skills": [],
            "trusted_proxies": [],
            "skill_settings": {},
            "web_search_provider": "disabled",
        },
    }
    mock_apply_instance.return_value = {
        "app_config_state": {
            "access_mode": "remote_tailscale",
            "remote_host": "raspberrypi.tailnet.ts.net",
            "remote_magicdns_name": "raspberrypi.tailnet.ts.net",
        },
        "managed_files": [".env", ".openclaw/openclaw.json"],
        "channels_enabled": [],
        "skills_enabled": [],
        "runtime_env_changed": False,
        "bootstrap_config_changed": False,
        "compose_changed": True,
    }
    mock_load_compose_services.return_value = {"openclaw-gateway": {}}
    mock_recreate_compose_service.return_value = SimpleNamespace(returncode=0, stdout="", stderr="")
    mock_wait_ready.return_value = {"ok": True, "status": "running", "health": "healthy"}
    mock_ensure_tailscale_serve.return_value = {
        "ok": True,
        "configured": True,
        "url": "https://raspberrypi.tailnet.ts.net",
        "magicdns_name": "raspberrypi.tailnet.ts.net",
        "message": "",
    }
    mock_bind_channels.return_value = {"bound_channels": [], "warnings": []}
    mock_verify_channels.return_value = {"statuses": {}, "warnings": []}
    mock_approve_pairings.return_value = {"statuses": {}, "warnings": []}

    result = apply_openclaw_config(
        "openclaw",
        config_patch={
            "access_mode": "remote_tailscale",
            "remote_host": "raspberrypi.tailnet.ts.net",
            "primary_provider": "openai",
            "default_model": "gpt-4o",
            "enabled_channels": [],
            "enabled_skills": [],
            "web_search_provider": "disabled",
        },
        secrets={"OPENAI_API_KEY": "sk-test"},
    )

    assert result["ok"] is True
    mock_ensure_tailscale_serve.assert_called_once_with(
        "localhost:3000",
        host="raspberrypi.tailnet.ts.net",
    )
    mock_recreate_compose_service.assert_called_once_with(install_dir, "openclaw-gateway")
    assert result["tailscale_publish"]["configured"] is True


@patch("armorer.tools.app_setup.approve_openclaw_pairings")
@patch("armorer.tools.app_setup.validate_openclaw_selection")
@patch("armorer.tools.app_setup.load_openclaw_instance_config")
@patch("armorer.tools.app_setup.ConfigManager")
@patch("armorer.tools.app_setup.AppRegistry")
def test_apply_openclaw_config_pairing_only_skips_validation(
    mock_registry_cls,
    mock_cfg_cls,
    mock_load_config,
    mock_validate,
    mock_approve_pairings,
    tmp_path,
):
    install_dir = tmp_path / "openclaw"
    install_dir.mkdir()
    app_meta = SimpleNamespace(
        name="openclaw",
        install_path=str(install_dir),
        agent_id="openclaw",
        app_config_state={},
        managed_files=[".env", ".openclaw/openclaw.json"],
        channels_enabled=["telegram"],
        skills_enabled=["blogwatcher"],
        injected_skills=["blogwatcher"],
    )
    registry = MagicMock()
    registry.get_app.return_value = app_meta
    mock_registry_cls.return_value = registry
    mock_cfg_cls.return_value = MagicMock()
    mock_load_config.return_value = OpenClawInstanceConfig(
        access_mode="local",
        primary_provider="gemini",
        default_model="gemini-flash-lite-latest",
        enabled_channels=["telegram"],
        enabled_skills=["blogwatcher"],
        trusted_proxies=[],
        skill_settings={"blogwatcher": {"enabled": True}},
        web_search_provider="disabled",
    )
    mock_approve_pairings.return_value = {
        "ok": True,
        "statuses": {"telegram": {"approved": True, "detail": "approved"}},
        "warnings": [],
    }

    result = apply_openclaw_config(
        "openclaw",
        config_patch={},
        secrets={},
        pairing_codes={"telegram": "PAIRME12"},
    )

    assert result["ok"] is True
    mock_validate.assert_not_called()
    mock_approve_pairings.assert_called_once_with(install_dir, {"telegram": "PAIRME12"})
    assert result["pairing_approval"]["statuses"]["telegram"]["approved"] is True


@patch("armorer.tools.app_setup.discover_openclaw_skills")
@patch("armorer.tools.app_setup._provider_runtime_auth_statuses")
@patch("armorer.tools.app_setup._openclaw_provider_catalog")
@patch("armorer.tools.app_setup.tailscale_serve_status_summary")
@patch("armorer.tools.app_setup.tailscale_status_summary")
@patch("armorer.tools.app_setup.ConfigManager")
@patch("armorer.tools.app_setup.AppRegistry")
def test_validate_openclaw_selection_requires_openai_codex_auth(
    mock_registry_cls,
    mock_cfg_cls,
    mock_tailscale,
    mock_serve_status,
    mock_provider_catalog,
    mock_provider_auth,
    mock_discover_skills,
    tmp_path,
):
    install_dir = tmp_path / "openclaw"
    install_dir.mkdir()
    (install_dir / ".env").write_text("OPENCLAW_CONFIG_DIR=./.openclaw\nOPENCLAW_WORKSPACE_DIR=./workspace\n")
    (install_dir / ".openclaw").mkdir()
    (install_dir / ".openclaw" / "openclaw.json").write_text("{}\n")

    app_meta = SimpleNamespace(
        name="openclaw",
        install_path=str(install_dir),
        agent_id="openclaw",
        app_config_state={},
        managed_files=[],
        channels_enabled=[],
        skills_enabled=[],
        injected_skills=[],
    )
    registry = MagicMock()
    registry.get_app.return_value = app_meta
    mock_registry_cls.return_value = registry

    cfg = MagicMock()
    cfg.find_vault_key.return_value = None
    cfg.get_key.return_value = None
    mock_cfg_cls.return_value = cfg
    mock_provider_catalog.return_value = {
        "providers": ["openai-codex"],
        "provider_default_models": {"openai-codex": "gpt-5.4"},
        "provider_models": {"openai-codex": ["gpt-5.4"]},
        "discovery_error": "",
    }
    mock_provider_auth.return_value = {
        "openai-codex": {
            "provider": "openai-codex",
            "required": True,
            "ready": False,
            "status": "missing",
            "message": "OpenClaw is using openai-codex, but it has no saved auth profile yet. Run `armorer run openclaw -- models auth login --provider openai-codex` on the machine where this OpenClaw instance runs, then come back and check again.",
            "interactive_required": True,
            "login_command": "armorer run openclaw -- models auth login --provider openai-codex",
            "check_command": "armorer run openclaw -- models status --json",
            "profiles": [],
            "missing_in_use": True,
            "checked": True,
        }
    }
    mock_discover_skills.return_value = []
    mock_tailscale.return_value = {
        "available": True,
        "logged_in": True,
        "magicdns_name": "",
        "tailnet_name": "tailnet.ts.net",
        "reachable": True,
        "last_check_error": "",
    }
    mock_serve_status.return_value = {
        "available": True,
        "enabled": False,
        "configured": False,
        "enable_url": "",
        "last_check_error": "",
    }

    validation = validate_openclaw_selection(
        "openclaw",
        config_patch={
            "primary_provider": "openai-codex",
            "default_model": "gpt-5.4",
            "enabled_channels": [],
            "enabled_skills": [],
            "web_search_provider": "disabled",
        },
    )

    assert validation["ok"] is False
    assert not validation["missing_credentials"]
    assert "openai-codex" in validation["errors"][0]
    assert validation["provider_auth_statuses"]["openai-codex"]["ready"] is False


@patch("armorer.tools.app_setup.discover_openclaw_skills")
@patch("armorer.tools.app_setup._provider_runtime_auth_statuses")
@patch("armorer.tools.app_setup._openclaw_provider_catalog")
@patch("armorer.tools.app_setup.tailscale_serve_status_summary")
@patch("armorer.tools.app_setup.tailscale_status_summary")
@patch("armorer.tools.app_setup.ConfigManager")
@patch("armorer.tools.app_setup.AppRegistry")
def test_validate_openclaw_selection_blocks_remote_tailscale_without_local_cli(
    mock_registry_cls,
    mock_cfg_cls,
    mock_tailscale,
    mock_serve_status,
    mock_provider_catalog,
    mock_provider_auth,
    mock_discover_skills,
    tmp_path,
):
    install_dir = tmp_path / "openclaw"
    install_dir.mkdir()
    (install_dir / ".env").write_text("OPENCLAW_CONFIG_DIR=./.openclaw\nOPENCLAW_WORKSPACE_DIR=./workspace\n")
    (install_dir / ".openclaw").mkdir()
    (install_dir / ".openclaw" / "openclaw.json").write_text("{}\n")

    app_meta = SimpleNamespace(
        name="openclaw",
        install_path=str(install_dir),
        agent_id="openclaw",
        app_config_state={},
        managed_files=[],
        channels_enabled=[],
        skills_enabled=[],
        injected_skills=[],
    )
    registry = MagicMock()
    registry.get_app.return_value = app_meta
    mock_registry_cls.return_value = registry

    cfg = MagicMock()
    cfg.find_vault_key.return_value = None
    cfg.get_key.return_value = None
    mock_cfg_cls.return_value = cfg
    mock_provider_catalog.return_value = {
        "providers": ["openai"],
        "provider_default_models": {"openai": "gpt-4o"},
        "provider_models": {"openai": ["gpt-4o"]},
        "discovery_error": "",
    }
    mock_provider_auth.return_value = {}
    mock_discover_skills.return_value = []
    mock_tailscale.return_value = {
        "available": False,
        "logged_in": False,
        "magicdns_name": "",
        "tailnet_name": "",
        "reachable": False,
        "last_check_error": "Tailscale CLI is not installed on this host.",
    }
    mock_serve_status.return_value = {
        "available": False,
        "enabled": False,
        "configured": False,
        "enable_url": "",
        "last_check_error": "Tailscale CLI is not installed on this host.",
    }

    validation = validate_openclaw_selection(
        "openclaw",
        config_patch={
            "access_mode": "remote_tailscale",
            "primary_provider": "openai",
            "default_model": "gpt-4o",
            "enabled_channels": [],
            "enabled_skills": [],
            "web_search_provider": "disabled",
        },
        secrets={"OPENAI_API_KEY": "sk-test"},
    )

    assert validation["ok"] is False
    assert "Tailscale CLI is not installed on this host." in validation["errors"]


@patch("armorer.tools.app_setup.discover_openclaw_skills")
@patch("armorer.tools.app_setup._provider_runtime_auth_statuses")
@patch("armorer.tools.app_setup._openclaw_provider_catalog")
@patch("armorer.tools.app_setup.tailscale_serve_status_summary")
@patch("armorer.tools.app_setup.tailscale_status_summary")
@patch("armorer.tools.app_setup.ConfigManager")
@patch("armorer.tools.app_setup.AppRegistry")
def test_validate_openclaw_selection_sets_remote_tailscale_magicdns(
    mock_registry_cls,
    mock_cfg_cls,
    mock_tailscale,
    mock_serve_status,
    mock_provider_catalog,
    mock_provider_auth,
    mock_discover_skills,
    tmp_path,
):
    install_dir = tmp_path / "openclaw"
    install_dir.mkdir()
    (install_dir / ".env").write_text("OPENCLAW_CONFIG_DIR=./.openclaw\nOPENCLAW_WORKSPACE_DIR=./workspace\n")
    (install_dir / ".openclaw").mkdir()
    (install_dir / ".openclaw" / "openclaw.json").write_text("{}\n")

    app_meta = SimpleNamespace(
        name="openclaw",
        install_path=str(install_dir),
        agent_id="openclaw",
        app_config_state={},
        managed_files=[],
        channels_enabled=[],
        skills_enabled=[],
        injected_skills=[],
    )
    registry = MagicMock()
    registry.get_app.return_value = app_meta
    mock_registry_cls.return_value = registry

    cfg = MagicMock()
    cfg.find_vault_key.return_value = None
    cfg.get_key.return_value = None
    mock_cfg_cls.return_value = cfg
    mock_provider_catalog.return_value = {
        "providers": ["openai"],
        "provider_default_models": {"openai": "gpt-4o"},
        "provider_models": {"openai": ["gpt-4o"]},
        "discovery_error": "",
    }
    mock_provider_auth.return_value = {}
    mock_discover_skills.return_value = []
    mock_tailscale.return_value = {
        "available": True,
        "logged_in": True,
        "magicdns_name": "raspberrypi.tailnet.ts.net",
        "tailnet_name": "tailnet.ts.net",
        "reachable": True,
        "last_check_error": "",
    }
    mock_serve_status.return_value = {
        "available": True,
        "enabled": True,
        "configured": False,
        "enable_url": "",
        "last_check_error": "",
    }

    validation = validate_openclaw_selection(
        "openclaw",
        config_patch={
            "access_mode": "remote_tailscale",
            "primary_provider": "openai",
            "default_model": "gpt-4o",
            "enabled_channels": [],
            "enabled_skills": [],
            "web_search_provider": "disabled",
        },
        secrets={"OPENAI_API_KEY": "sk-test"},
    )

    assert validation["ok"] is True
    assert validation["proposed_config"]["access_mode"] == "remote_tailscale"
    assert validation["proposed_config"]["remote_magicdns_name"] == "raspberrypi.tailnet.ts.net"
    assert validation["proposed_config"]["remote_host"] == ""


@patch("armorer.tools.app_setup.discover_openclaw_skills")
@patch("armorer.tools.app_setup._provider_runtime_auth_statuses")
@patch("armorer.tools.app_setup._openclaw_provider_catalog")
@patch("armorer.tools.app_setup.tailscale_serve_status_summary")
@patch("armorer.tools.app_setup.tailscale_status_summary")
@patch("armorer.tools.app_setup.ConfigManager")
@patch("armorer.tools.app_setup.AppRegistry")
def test_validate_openclaw_selection_blocks_remote_tailscale_when_serve_disabled(
    mock_registry_cls,
    mock_cfg_cls,
    mock_tailscale,
    mock_serve_status,
    mock_provider_catalog,
    mock_provider_auth,
    mock_discover_skills,
    tmp_path,
):
    install_dir = tmp_path / "openclaw"
    install_dir.mkdir()
    (install_dir / ".env").write_text("OPENCLAW_CONFIG_DIR=./.openclaw\nOPENCLAW_WORKSPACE_DIR=./workspace\n")
    (install_dir / ".openclaw").mkdir()
    (install_dir / ".openclaw" / "openclaw.json").write_text("{}\n")

    app_meta = SimpleNamespace(
        name="openclaw",
        install_path=str(install_dir),
        agent_id="openclaw",
        app_config_state={},
        managed_files=[],
        channels_enabled=[],
        skills_enabled=[],
        injected_skills=[],
    )
    registry = MagicMock()
    registry.get_app.return_value = app_meta
    mock_registry_cls.return_value = registry

    cfg = MagicMock()
    cfg.find_vault_key.return_value = None
    cfg.get_key.return_value = None
    mock_cfg_cls.return_value = cfg
    mock_provider_catalog.return_value = {
        "providers": ["openai"],
        "provider_default_models": {"openai": "gpt-4o"},
        "provider_models": {"openai": ["gpt-4o"]},
        "discovery_error": "",
    }
    mock_provider_auth.return_value = {}
    mock_discover_skills.return_value = []
    mock_tailscale.return_value = {
        "available": True,
        "logged_in": True,
        "magicdns_name": "raspberrypi.tailnet.ts.net",
        "tailnet_name": "tailnet.ts.net",
        "reachable": True,
        "last_check_error": "",
    }
    mock_serve_status.return_value = {
        "available": True,
        "enabled": False,
        "configured": False,
        "enable_url": "https://login.tailscale.com/f/serve?node=abc123",
        "last_check_error": "Enable Tailscale Serve in your tailnet before using remote OpenClaw access.",
    }

    validation = validate_openclaw_selection(
        "openclaw",
        config_patch={
            "access_mode": "remote_tailscale",
            "primary_provider": "openai",
            "default_model": "gpt-4o",
            "enabled_channels": [],
            "enabled_skills": [],
            "web_search_provider": "disabled",
        },
        secrets={"OPENAI_API_KEY": "sk-test"},
    )

    assert validation["ok"] is False
    assert "Enable Tailscale Serve in your tailnet before enabling remote OpenClaw access." in validation["errors"]
    assert validation["tailscale"]["serve_enable_url"] == "https://login.tailscale.com/f/serve?node=abc123"

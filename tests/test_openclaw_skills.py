from armorer.apps.openclaw.skills import (
    OpenClawRuntimeDescriptor,
    OpenClawSkill,
    _resolve_runtime_base_image,
    _select_runtime_install_option,
    assess_openclaw_skill_feasibility,
    bootstrap_openclaw_skill_runtime_auth,
    check_openclaw_skill,
    describe_openclaw_runtime,
    discover_openclaw_skills,
    ensure_openclaw_skill_runtime_dependencies,
    runtime_openclaw_bin_map,
)


def test_discover_openclaw_skills_reads_frontmatter(tmp_path):
    skill_dir = tmp_path / "skills" / "demo"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        """---
name: demo
description: Demo skill
metadata:
  openclaw:
    primaryEnv: DEMO_API_KEY
    requires:
      env: [DEMO_API_KEY, DEMO_REGION]
      bins: [demo-cli]
    install:
      - id: brew
        label: Install Demo CLI
---
"""
    )

    skills = discover_openclaw_skills(tmp_path)

    assert len(skills) == 1
    assert skills[0].key == "demo"
    assert skills[0].primary_env == "DEMO_API_KEY"
    assert skills[0].required_env == ["DEMO_API_KEY", "DEMO_REGION"]
    assert skills[0].required_bins == ["demo-cli"]
    assert skills[0].install_options[0].label == "Install Demo CLI"
    assert skills[0].install_options[0].kind == ""


def test_check_openclaw_skill_reports_missing_requirements(tmp_path, monkeypatch):
    skill_dir = tmp_path / "skills" / "demo"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        """---
name: demo
description: Demo skill
metadata:
  openclaw:
    primaryEnv: DEMO_API_KEY
    requires:
      env: [DEMO_API_KEY]
      bins: [demo-cli]
---
"""
    )
    skill = discover_openclaw_skills(tmp_path)[0]
    monkeypatch.setattr("armorer.apps.openclaw.skills.shutil.which", lambda name: None)

    result = check_openclaw_skill(skill, env_lookup=lambda key: None)

    assert result.ready is False
    assert result.missing_env == ["DEMO_API_KEY"]
    assert result.missing_bins == ["demo-cli"]


def test_check_openclaw_skill_uses_custom_bin_lookup(tmp_path):
    skill_dir = tmp_path / "skills" / "demo"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        """---
name: demo
description: Demo skill
metadata:
  openclaw:
    requires:
      bins: [demo-cli]
---
"""
    )
    skill = discover_openclaw_skills(tmp_path)[0]

    result = check_openclaw_skill(skill, env_lookup=lambda key: None, bin_lookup=lambda name: name == "demo-cli")

    assert result.ready is True
    assert result.missing_bins == []


def test_discover_openclaw_skills_ignores_missing_primary_env(tmp_path):
    skill_dir = tmp_path / "skills" / "demo"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        """---
name: demo
description: Demo skill
metadata:
  openclaw:
    requires:
      bins: [demo-cli]
---
"""
    )

    skill = discover_openclaw_skills(tmp_path)[0]

    assert skill.primary_env is None


def test_discover_openclaw_skills_ignores_none_and_null_in_requirement_lists(tmp_path):
    skill_dir = tmp_path / "skills" / "demo"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        """---
name: demo
description: Demo skill
metadata:
  openclaw:
    primaryEnv:
    requires:
      env: [null, None, DEMO_API_KEY]
      bins: [null, None, demo-cli]
      anyBins: [null, helper-cli]
---
"""
    )

    skill = discover_openclaw_skills(tmp_path)[0]

    assert skill.primary_env is None
    assert skill.required_env == ["DEMO_API_KEY"]
    assert skill.required_bins == ["demo-cli"]
    assert skill.any_bins == ["helper-cli"]


def test_select_runtime_install_option_prefers_npm_then_go(tmp_path):
    skill_dir = tmp_path / "skills" / "demo"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        """---
name: demo
description: Demo skill
metadata:
  openclaw:
    requires:
      bins: [demo-cli]
    install:
      - id: brew
        kind: brew
        formula: demo/tap/demo
        bins: [demo-cli]
      - id: npm
        kind: npm
        package: demo-cli
        bins: [demo-cli]
      - id: go
        kind: go
        module: example.com/demo@latest
        bins: [demo-cli]
---
"""
    )
    skill = discover_openclaw_skills(tmp_path)[0]

    option = _select_runtime_install_option(skill)

    assert option is not None
    assert option.kind == "npm"
    assert option.package == "demo-cli"


def test_select_runtime_install_option_supports_apt(tmp_path):
    skill_dir = tmp_path / "skills" / "demo"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        """---
name: demo
description: Demo skill
metadata:
  openclaw:
    requires:
      bins: [demo-cli]
    install:
      - id: apt
        kind: apt
        package: demo-cli
        bins: [demo-cli]
---
"""
    )
    skill = discover_openclaw_skills(tmp_path)[0]

    option = _select_runtime_install_option(skill)

    assert option is not None
    assert option.kind == "apt"
    assert option.package == "demo-cli"


def test_ensure_openclaw_skill_runtime_dependencies_renders_overlay(tmp_path, monkeypatch):
    skill_dir = tmp_path / "skills" / "demo"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        """---
name: demo
description: Demo skill
metadata:
  openclaw:
    requires:
      bins: [demo-cli]
    install:
      - id: npm
        kind: npm
        package: demo-cli
        bins: [demo-cli]
---
"""
    )
    (tmp_path / "docker-compose.yml").write_text(
        """
services:
  openclaw-gateway:
    image: openclaw:local
  openclaw-cli:
    image: openclaw:local
"""
    )
    (tmp_path / ".openclaw").mkdir()
    (tmp_path / ".openclaw" / ".env").write_text("GEMINI_API_KEY=gm-existing\n")
    (tmp_path / ".env").write_text("OPENCLAW_IMAGE=openclaw:armorer-current\n")
    skill = discover_openclaw_skills(tmp_path)[0]
    calls = []

    def fake_bin_exists(install_dir, bin_name, service_name=None):
        return len(calls) >= 2

    def fake_run(cmd, cwd=None, check=False, **kwargs):
        calls.append((cmd, cwd, check))
        class Result:
            returncode = 0
        return Result()

    monkeypatch.setattr("armorer.apps.openclaw.skills.runtime_openclaw_bin_exists", fake_bin_exists)
    monkeypatch.setattr("armorer.apps.openclaw.skills.subprocess.run", fake_run)
    # New behavior: docker/compose calls are routed through docker_runner.
    from armorer import docker_runner

    def fake_build_file(*, context, tag, dockerfile, **kwargs):
        calls.append((["docker", "build", "-t", tag, "-f", str(dockerfile), "."], context, True))
        return docker_runner.DockerResult(args=["docker", "build"], returncode=0, stdout="", stderr="")

    def fake_compose_up(*, cwd, **kwargs):
        calls.append((["docker", "compose", "up", "-d", "--force-recreate"], cwd, True))
        return docker_runner.DockerResult(args=["docker", "compose", "up"], returncode=0, stdout="", stderr="")

    monkeypatch.setattr(docker_runner, "docker_build_file", fake_build_file)
    monkeypatch.setattr(docker_runner, "compose_up", fake_compose_up)
    monkeypatch.setattr(
        "armorer.apps.openclaw.skills.describe_openclaw_runtime",
        lambda _install_dir: OpenClawRuntimeDescriptor(
            execution_mode="container",
            os_family="linux",
            architecture="arm64",
            package_managers=["npm"],
            supports_host_integration=False,
            service_name="openclaw-gateway",
        ),
    )

    result = ensure_openclaw_skill_runtime_dependencies(tmp_path, [skill])

    assert result["blocked"] == []
    assert "demo" in result["installed"]
    assert result["skills"]["demo"]["installed"] is True
    assert result["skills"]["demo"]["runtime_verify_failed"] is False
    dockerfile = (tmp_path / ".armorer" / "openclaw-runtime.Dockerfile").read_text()
    override = (tmp_path / "docker-compose.override.yml").read_text()
    assert "ARG OPENCLAW_BASE_IMAGE=openclaw:armorer-current" in dockerfile
    assert "OPENCLAW_BASE_IMAGE: openclaw:armorer-current" in override
    assert "USER root" in dockerfile
    assert "npm install -g demo-cli" in dockerfile
    assert "armorer-github-credential-helper" in dockerfile
    assert "credential.https://github.com.helper" in dockerfile
    assert "armorer-github-askpass" in dockerfile
    assert "printf '%s\\n'" in dockerfile
    assert "> /usr/local/bin/git" in dockerfile
    assert 'exec /usr/bin/git "$@"' in dockerfile
    assert "openclaw:armorer-" in override
    assert "env_file:" in override
    assert "- .openclaw/.env" in override
    assert "GEMINI_API_KEY:" not in override
    assert "GH_TOKEN:" not in override
    assert "CHROME_BIN: /usr/bin/chromium" in override
    assert "GIT_CONFIG_GLOBAL: /home/node/.openclaw/.gitconfig" in override
    env_text = (tmp_path / ".env").read_text()
    assert "GEMINI_API_KEY=gm-existing" in env_text
    assert "OPENCLAW_IMAGE=openclaw:armorer-" in env_text
    assert any(call[0][:3] == ["docker", "build", "-t"] for call in calls)
    assert any(call[0] == ["docker", "compose", "up", "-d", "--force-recreate"] for call in calls)


def test_bootstrap_openclaw_skill_runtime_auth_sets_github_git_helper(tmp_path, monkeypatch):
    skill = OpenClawSkill(
        key="github",
        name="github",
        description="GitHub",
        skill_dir=tmp_path / "skills" / "github",
        required_bins=["gh"],
    )
    captured = {}

    def fake_runtime_shell_capture(install_dir, shell_cmd, **kwargs):
        captured["cmd"] = shell_cmd
        return 0, "github_git_auth_ready\n"

    monkeypatch.setattr("armorer.apps.openclaw.skills._runtime_shell_capture", fake_runtime_shell_capture)

    result = bootstrap_openclaw_skill_runtime_auth(
        tmp_path,
        [skill],
        env_lookup=lambda name: "ghp_test" if name == "GH_TOKEN" else None,
    )

    assert result["ok"] is True
    assert result["actions"] == ["github_git_auth"]
    assert "GIT_CONFIG_GLOBAL" in captured["cmd"]
    assert "gh auth setup-git --hostname github.com" in captured["cmd"]
    assert "GIT_TERMINAL_PROMPT=0 git ls-remote" in captured["cmd"]


def test_bootstrap_openclaw_skill_runtime_auth_skips_without_github_skill(tmp_path, monkeypatch):
    monkeypatch.setattr(
        "armorer.apps.openclaw.skills._runtime_shell_capture",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("runtime should not be called")),
    )

    result = bootstrap_openclaw_skill_runtime_auth(tmp_path, [], env_lookup=lambda _name: None)

    assert result == {"ok": True, "actions": [], "warnings": []}


def test_github_runtime_helper_readiness_requires_git_wrapper(tmp_path, monkeypatch):
    from armorer.apps.openclaw import skills as skills_mod

    captured = {}

    def fake_runtime_shell_capture(_install_dir, shell_cmd, **_kwargs):
        captured["cmd"] = shell_cmd
        return 0, ""

    monkeypatch.setattr(skills_mod, "_runtime_shell_capture", fake_runtime_shell_capture)

    assert skills_mod._runtime_github_system_git_helper_ready(tmp_path) is True
    assert "test -x /usr/local/bin/git" in captured["cmd"]
    assert "armorer-github-askpass" in captured["cmd"]
    assert "command -v git | grep -q '^/usr/local/bin/git$'" in captured["cmd"]
    assert "grep -q 'exec /usr/bin/git' /usr/local/bin/git" in captured["cmd"]
    assert "grep -q 'x-access-token' /usr/local/bin/armorer-github-askpass" in captured["cmd"]


def test_ensure_openclaw_skill_runtime_dependencies_reports_unsupported_runtime_installer(tmp_path, monkeypatch):
    skill_dir = tmp_path / "skills" / "demo"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        """---
name: demo
description: Demo skill
metadata:
  openclaw:
    requires:
      bins: [demo-cli]
    install:
      - id: brew
        label: Install with Homebrew
        kind: brew
        formula: demo/tap/demo
        bins: [demo-cli]
---
"""
    )
    skill = discover_openclaw_skills(tmp_path)[0]

    monkeypatch.setattr("armorer.apps.openclaw.skills.runtime_openclaw_bin_exists", lambda *_args, **_kwargs: False)
    monkeypatch.setattr(
        "armorer.apps.openclaw.skills.describe_openclaw_runtime",
        lambda _install_dir: OpenClawRuntimeDescriptor(
            execution_mode="container",
            os_family="linux",
            architecture="arm64",
            package_managers=["apt", "npm", "go"],
            supports_host_integration=False,
            service_name="openclaw-gateway",
        ),
    )

    result = ensure_openclaw_skill_runtime_dependencies(tmp_path, [skill])

    assert result["installed"] == []
    assert result["blocked"] == ["demo"]
    assert result["skills"]["demo"]["ready"] is False
    assert result["skills"]["demo"]["unsupported_installers"] == ["Install with Homebrew"]


def test_assess_openclaw_skill_feasibility_marks_brew_only_skill_unavailable_in_linux_container(tmp_path):
    skill_dir = tmp_path / "skills" / "demo"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        """---
name: demo
description: Demo skill
metadata:
  openclaw:
    requires:
      bins: [demo-cli]
    install:
      - id: brew
        kind: brew
        formula: demo/tap/demo
        bins: [demo-cli]
---
"""
    )
    skill = discover_openclaw_skills(tmp_path)[0]
    runtime = OpenClawRuntimeDescriptor(
        execution_mode="container",
        os_family="linux",
        architecture="arm64",
        package_managers=["apt", "npm", "go"],
        supports_host_integration=False,
        service_name="openclaw-gateway",
    )

    outcome = assess_openclaw_skill_feasibility(skill, runtime, env_lookup=lambda _name: None, bin_lookup=lambda _name: False)

    assert outcome.selectable is False
    assert outcome.status == "unavailable"
    assert "brew" in outcome.reason


def test_assess_openclaw_skill_feasibility_allows_brew_skill_on_host_macos(tmp_path):
    skill_dir = tmp_path / "skills" / "demo"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        """---
name: demo
description: Demo skill
metadata:
  openclaw:
    requires:
      bins: [demo-cli]
    install:
      - id: brew
        kind: brew
        formula: demo/tap/demo
        bins: [demo-cli]
---
"""
    )
    skill = discover_openclaw_skills(tmp_path)[0]
    runtime = OpenClawRuntimeDescriptor(
        execution_mode="host",
        os_family="macos",
        architecture="arm64",
        package_managers=["brew"],
        supports_host_integration=True,
    )

    outcome = assess_openclaw_skill_feasibility(skill, runtime, env_lookup=lambda _name: None, bin_lookup=lambda _name: False)

    assert outcome.selectable is True
    assert outcome.ready is False
    assert outcome.status == "needs_runtime"


def test_assess_openclaw_skill_feasibility_allows_windows_package_manager_support(tmp_path):
    skill_dir = tmp_path / "skills" / "demo"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        """---
name: demo
description: Demo skill
metadata:
  openclaw:
    requires:
      bins: [demo-cli]
    install:
      - id: winget
        kind: winget
        package: Demo.CLI
        bins: [demo-cli]
---
"""
    )
    skill = discover_openclaw_skills(tmp_path)[0]
    runtime = OpenClawRuntimeDescriptor(
        execution_mode="host",
        os_family="windows",
        architecture="x86-64",
        package_managers=["winget"],
        supports_host_integration=True,
    )

    outcome = assess_openclaw_skill_feasibility(skill, runtime, env_lookup=lambda _name: None, bin_lookup=lambda _name: False)

    assert outcome.selectable is True
    assert outcome.status == "needs_runtime"


def test_describe_openclaw_runtime_normalizes_linux_distros(tmp_path, monkeypatch):
    (tmp_path / "docker-compose.yml").write_text(
        """
services:
  openclaw-gateway:
    image: openclaw:local
"""
    )
    monkeypatch.setattr(
        "armorer.apps.openclaw.skills._runtime_shell_capture",
        lambda *_args, **_kwargs: (0, "os=debian\narch=aarch64\npm=apt\npm=npm\n"),
    )

    runtime = describe_openclaw_runtime(tmp_path)

    assert runtime.execution_mode == "container"
    assert runtime.os_family == "linux"
    assert runtime.architecture == "arm64"
    assert runtime.package_managers == ["apt", "npm"]


def test_runtime_openclaw_bin_map_batches_results(tmp_path, monkeypatch):
    (tmp_path / "docker-compose.yml").write_text(
        """
services:
  openclaw-gateway:
    image: openclaw:local
"""
    )

    monkeypatch.setattr(
        "armorer.apps.openclaw.skills._runtime_shell_capture",
        lambda *_args, **_kwargs: (0, "gh=1\nxurl=0\n"),
    )

    result = runtime_openclaw_bin_map(tmp_path, ["gh", "xurl", "gh"])

    assert result == {"gh": True, "xurl": False}


def test_assess_openclaw_skill_feasibility_accepts_linux_support_for_debian_runtime(tmp_path):
    skill_dir = tmp_path / "skills" / "demo"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        """---
name: demo
description: Demo skill
metadata:
  openclaw:
    supportedExecutionModes: [container]
    supportedOsFamilies: [linux]
    supportedPackageManagers: [apt]
    requires:
      bins: [demo-cli]
    install:
      - id: apt
        kind: apt
        package: demo-cli
        bins: [demo-cli]
---
"""
    )
    skill = discover_openclaw_skills(tmp_path)[0]
    runtime = OpenClawRuntimeDescriptor(
        execution_mode="container",
        os_family="linux",
        architecture="arm64",
        package_managers=["apt"],
        supports_host_integration=False,
        service_name="openclaw-gateway",
    )

    outcome = assess_openclaw_skill_feasibility(skill, runtime, env_lookup=lambda _name: None, bin_lookup=lambda _name: False)

    assert outcome.selectable is True
    assert outcome.status == "auto_installable"
    assert outcome.reason == ""


def test_assess_openclaw_skill_feasibility_treats_node_installer_as_npm_support(tmp_path):
    skill_dir = tmp_path / "skills" / "demo"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        """---
name: demo
description: Demo skill
metadata:
  openclaw:
    requires:
      bins: [demo-cli]
    install:
      - id: node
        kind: node
        package: demo-cli
        bins: [demo-cli]
---
"""
    )
    skill = discover_openclaw_skills(tmp_path)[0]
    runtime = OpenClawRuntimeDescriptor(
        execution_mode="container",
        os_family="linux",
        architecture="arm64",
        package_managers=["npm"],
        supports_host_integration=False,
        service_name="openclaw-gateway",
    )

    outcome = assess_openclaw_skill_feasibility(skill, runtime, env_lookup=lambda _name: None, bin_lookup=lambda _name: False)

    assert outcome.selectable is True
    assert outcome.status == "auto_installable"
    assert outcome.supported_installers == ["node"]


def test_assess_openclaw_skill_feasibility_disables_host_integration_skill_in_container(tmp_path):
    skill_dir = tmp_path / "skills" / "demo"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        """---
name: demo
description: Demo skill
metadata:
  openclaw:
    requiresHostIntegration: true
    requires:
      bins: [demo-cli]
---
"""
    )
    skill = discover_openclaw_skills(tmp_path)[0]
    runtime = OpenClawRuntimeDescriptor(
        execution_mode="container",
        os_family="linux",
        architecture="arm64",
        package_managers=["apt"],
        supports_host_integration=False,
        service_name="openclaw-gateway",
    )

    outcome = assess_openclaw_skill_feasibility(skill, runtime, env_lookup=lambda _name: None, bin_lookup=lambda _name: False)

    assert outcome.selectable is False
    assert "host desktop integration" in outcome.reason


def test_assess_openclaw_skill_feasibility_disables_unknown_platform_without_declared_support(tmp_path):
    skill_dir = tmp_path / "skills" / "demo"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        """---
name: demo
description: Demo skill
metadata:
  openclaw:
    requires:
      bins: [demo-cli]
---
"""
    )
    skill = discover_openclaw_skills(tmp_path)[0]
    runtime = OpenClawRuntimeDescriptor(
        execution_mode="host",
        os_family="unknown",
        architecture="unknown",
        package_managers=[],
        supports_host_integration=True,
    )

    outcome = assess_openclaw_skill_feasibility(skill, runtime, env_lookup=lambda _name: None, bin_lookup=lambda _name: False)

    assert outcome.selectable is False
    assert "No declared support" in outcome.reason


def test_resolve_runtime_base_image_prefers_running_container_configured_image(tmp_path, monkeypatch):
    from armorer import docker_runner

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

    result = _resolve_runtime_base_image(tmp_path, "openclaw-gateway", "openclaw:local")

    assert result == "openclaw:local"


def test_resolve_runtime_base_image_falls_back_when_container_returns_digest(tmp_path, monkeypatch):
    from armorer import docker_runner

    monkeypatch.setattr(
        docker_runner,
        "compose_ps",
        lambda **_kwargs: docker_runner.DockerResult(args=["docker", "compose", "ps"], returncode=0, stdout="abc123\n", stderr=""),
    )
    monkeypatch.setattr(
        docker_runner,
        "docker_container_inspect_format",
        lambda *_args, **_kwargs: docker_runner.DockerResult(args=["docker", "inspect"], returncode=0, stdout="sha256:deadbeef\n", stderr=""),
    )

    result = _resolve_runtime_base_image(tmp_path, "openclaw-gateway", "openclaw:local")

    assert result == "openclaw:local"


def test_resolve_runtime_base_image_falls_back_when_running_armorer_image_is_stale(tmp_path, monkeypatch):
    from armorer import docker_runner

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

    result = _resolve_runtime_base_image(tmp_path, "openclaw-gateway", "openclaw:local")

    assert result == "openclaw:local"

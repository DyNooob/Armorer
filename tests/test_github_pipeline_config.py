from pathlib import Path

from armorer.core.workflows.github_pipeline_config import (
    DEFAULT_MODEL,
    DEFAULT_PROVIDER,
    load_github_pipeline_config,
)


def test_load_github_pipeline_config_uses_repo_defaults_when_missing(tmp_path):
    config = load_github_pipeline_config(tmp_path)

    assert config.llm.default.provider == DEFAULT_PROVIDER
    assert config.llm.default.model == DEFAULT_MODEL
    assert config.llm.developer.model == DEFAULT_MODEL
    assert config.llm.verifier.provider == DEFAULT_PROVIDER
    assert config.privacy.private_repo_only is True
    assert config.manual_approval_required_by_default is True


def test_load_github_pipeline_config_reads_role_specific_overrides(tmp_path):
    config_path = tmp_path / ".github" / "armorer-agent-workflow.yml"
    config_path.parent.mkdir(parents=True, exist_ok=True)
    config_path.write_text(
        """
llm:
  default:
    provider: openrouter
    model: qwen/qwen3.6-plus:free
  verifier:
    model: anthropic/claude-sonnet-4-6
privacy:
  private_repo_only: true
  allow_public_forks: false
manual_approval_required_by_default: true
""".strip()
    )

    config = load_github_pipeline_config(tmp_path)

    assert config.llm.developer.provider == "openrouter"
    assert config.llm.developer.model == "qwen/qwen3.6-plus:free"
    assert config.llm.verifier.provider == "openrouter"
    assert config.llm.verifier.model == "anthropic/claude-sonnet-4-6"


def test_load_github_pipeline_config_tracks_source_path(tmp_path):
    config = load_github_pipeline_config(tmp_path)

    assert config.config_path == Path(tmp_path).resolve() / ".github" / "armorer-agent-workflow.yml"

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any

import yaml


DEFAULT_GITHUB_PIPELINE_CONFIG_PATH = Path(".github") / "armorer-agent-workflow.yml"
DEFAULT_PROVIDER = "openrouter"
DEFAULT_MODEL = "qwen/qwen3.6-plus:free"


@dataclass(slots=True)
class GitHubPipelineRoleModel:
    provider: str
    model: str


@dataclass(slots=True)
class GitHubPipelineLLMConfig:
    default: GitHubPipelineRoleModel
    planner: GitHubPipelineRoleModel
    developer: GitHubPipelineRoleModel
    verifier: GitHubPipelineRoleModel
    publisher: GitHubPipelineRoleModel


@dataclass(slots=True)
class GitHubPipelinePrivacyConfig:
    private_repo_only: bool
    allow_public_forks: bool


@dataclass(slots=True)
class GitHubPipelineConfig:
    llm: GitHubPipelineLLMConfig
    privacy: GitHubPipelinePrivacyConfig
    manual_approval_required_by_default: bool
    config_path: Path | None = None


def default_github_pipeline_config() -> GitHubPipelineConfig:
    default_role = GitHubPipelineRoleModel(provider=DEFAULT_PROVIDER, model=DEFAULT_MODEL)
    return GitHubPipelineConfig(
        llm=GitHubPipelineLLMConfig(
            default=default_role,
            planner=default_role,
            developer=default_role,
            verifier=default_role,
            publisher=default_role,
        ),
        privacy=GitHubPipelinePrivacyConfig(
            private_repo_only=True,
            allow_public_forks=False,
        ),
        manual_approval_required_by_default=True,
        config_path=None,
    )


def load_github_pipeline_config(repo_root: str | Path) -> GitHubPipelineConfig:
    root = Path(repo_root).expanduser().resolve()
    config_path = root / DEFAULT_GITHUB_PIPELINE_CONFIG_PATH
    config = default_github_pipeline_config()
    config.config_path = config_path

    if not config_path.exists():
        return config

    raw = yaml.safe_load(config_path.read_text()) or {}
    if not isinstance(raw, dict):
        return config

    llm_raw = raw.get("llm") if isinstance(raw.get("llm"), dict) else {}
    privacy_raw = raw.get("privacy") if isinstance(raw.get("privacy"), dict) else {}

    default_role = _merge_role(
        config.llm.default,
        llm_raw.get("default") if isinstance(llm_raw.get("default"), dict) else {},
    )
    config.llm = GitHubPipelineLLMConfig(
        default=default_role,
        planner=_merge_role(default_role, llm_raw.get("planner") if isinstance(llm_raw.get("planner"), dict) else {}),
        developer=_merge_role(default_role, llm_raw.get("developer") if isinstance(llm_raw.get("developer"), dict) else {}),
        verifier=_merge_role(default_role, llm_raw.get("verifier") if isinstance(llm_raw.get("verifier"), dict) else {}),
        publisher=_merge_role(default_role, llm_raw.get("publisher") if isinstance(llm_raw.get("publisher"), dict) else {}),
    )
    config.privacy = GitHubPipelinePrivacyConfig(
        private_repo_only=_coerce_bool(
            privacy_raw.get("private_repo_only"),
            default=config.privacy.private_repo_only,
        ),
        allow_public_forks=_coerce_bool(
            privacy_raw.get("allow_public_forks"),
            default=config.privacy.allow_public_forks,
        ),
    )
    config.manual_approval_required_by_default = _coerce_bool(
        raw.get("manual_approval_required_by_default"),
        default=config.manual_approval_required_by_default,
    )
    return config


def _merge_role(base: GitHubPipelineRoleModel, override: dict[str, Any]) -> GitHubPipelineRoleModel:
    return GitHubPipelineRoleModel(
        provider=str(override.get("provider") or base.provider).strip(),
        model=str(override.get("model") or base.model).strip(),
    )


def _coerce_bool(value: Any, *, default: bool) -> bool:
    if isinstance(value, bool):
        return value
    if value is None:
        return default
    normalized = str(value).strip().lower()
    if normalized in {"1", "true", "yes", "on"}:
        return True
    if normalized in {"0", "false", "no", "off"}:
        return False
    return default

import json
import shutil
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Dict, List, Optional

import yaml


def _normalize_metadata_value(value: object) -> str:
    if value is None:
        return ""
    normalized = str(value).strip()
    if normalized.lower() in {"", "none", "null"}:
        return ""
    return normalized


def _normalize_metadata_list(values: object) -> List[str]:
    if not isinstance(values, list):
        return []
    normalized: List[str] = []
    for value in values:
        item = _normalize_metadata_value(value)
        if item:
            normalized.append(item)
    return normalized


@dataclass
class OpenClawSkillInstallOption:
    id: str
    label: str
    bins: List[str] = field(default_factory=list)


@dataclass
class OpenClawSkill:
    key: str
    name: str
    description: str
    skill_dir: Path
    primary_env: Optional[str] = None
    required_env: List[str] = field(default_factory=list)
    required_bins: List[str] = field(default_factory=list)
    any_bins: List[str] = field(default_factory=list)
    install_options: List[OpenClawSkillInstallOption] = field(default_factory=list)


@dataclass
class OpenClawSkillCheck:
    key: str
    ready: bool
    missing_env: List[str] = field(default_factory=list)
    missing_bins: List[str] = field(default_factory=list)
    install_help: List[str] = field(default_factory=list)


def _parse_skill_frontmatter(skill_md: Path) -> Dict[str, object]:
    text = skill_md.read_text()
    if not text.startswith("---\n"):
        return {}
    try:
        _, frontmatter, _ = text.split("---", 2)
    except ValueError:
        return {}
    parsed = yaml.safe_load(frontmatter) or {}
    if not isinstance(parsed, dict):
        return {}
    metadata = parsed.get("metadata")
    if isinstance(metadata, str):
        try:
            parsed["metadata"] = json.loads(metadata)
        except Exception:
            pass
    return parsed


def _skill_dirs(install_dir: Path) -> List[Path]:
    candidates = [install_dir / "skills", install_dir / ".openclaw" / "skills"]
    workspace_dir = install_dir / "workspace" / "skills"
    candidates.append(workspace_dir)
    return [path for path in candidates if path.exists()]


def discover_openclaw_skills(install_dir: Path) -> List[OpenClawSkill]:
    discovered: Dict[str, OpenClawSkill] = {}
    for skills_root in _skill_dirs(install_dir):
        for skill_md in sorted(skills_root.glob("*/SKILL.md")):
            frontmatter = _parse_skill_frontmatter(skill_md)
            name = str(frontmatter.get("name") or skill_md.parent.name).strip()
            description = str(frontmatter.get("description") or name).strip()
            metadata = frontmatter.get("metadata") or {}
            if not isinstance(metadata, dict):
                metadata = {}
            openclaw_meta = metadata.get("openclaw") or {}
            if not isinstance(openclaw_meta, dict):
                openclaw_meta = {}
            requires = openclaw_meta.get("requires") or {}
            if not isinstance(requires, dict):
                requires = {}
            skill_key = str(openclaw_meta.get("skillKey") or name).strip()
            install_specs = openclaw_meta.get("install") or []
            install_options: List[OpenClawSkillInstallOption] = []
            if isinstance(install_specs, list):
                for idx, spec in enumerate(install_specs):
                    if not isinstance(spec, dict):
                        continue
                    install_options.append(
                        OpenClawSkillInstallOption(
                            id=str(spec.get("id") or f"option-{idx + 1}"),
                            label=str(spec.get("label") or spec.get("kind") or f"option-{idx + 1}"),
                            bins=_normalize_metadata_list(spec.get("bins", [])),
                        )
                    )
            primary_env_raw = openclaw_meta.get("primaryEnv")
            primary_env = _normalize_metadata_value(primary_env_raw)

            discovered[skill_key] = OpenClawSkill(
                key=skill_key,
                name=name,
                description=description,
                skill_dir=skill_md.parent,
                primary_env=primary_env or None,
                required_env=_normalize_metadata_list(requires.get("env", [])),
                required_bins=_normalize_metadata_list(requires.get("bins", [])),
                any_bins=_normalize_metadata_list(requires.get("anyBins", [])),
                install_options=install_options,
            )
    return sorted(discovered.values(), key=lambda skill: skill.key)


def check_openclaw_skill(
    skill: OpenClawSkill,
    env_lookup: Optional[Callable[[str], Optional[str]]] = None,
) -> OpenClawSkillCheck:
    resolver = env_lookup or (lambda key: None)
    required_env = [
        env_name
        for env_name in dict.fromkeys([skill.primary_env, *skill.required_env])
        if env_name
    ]
    missing_env = [env_name for env_name in required_env if env_name and not resolver(env_name)]
    missing_bins = [bin_name for bin_name in skill.required_bins if shutil.which(bin_name) is None]
    if skill.any_bins and not any(shutil.which(bin_name) for bin_name in skill.any_bins):
        missing_bins.extend(skill.any_bins)
    install_help = [option.label for option in skill.install_options]
    return OpenClawSkillCheck(
        key=skill.key,
        ready=not missing_env and not missing_bins,
        missing_env=missing_env,
        missing_bins=missing_bins,
        install_help=install_help,
    )

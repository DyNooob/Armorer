from armorer.apps.openclaw.skills import check_openclaw_skill, discover_openclaw_skills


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

from pathlib import Path

from armorer.core.workflows.github_pipeline import (
    GitHubIssueContext,
    create_issue_worktree,
    pick_next_github_issue,
    write_issue_plan_artifacts,
)


def test_pick_next_github_issue_prefers_agent_ready(monkeypatch):
    issues = [
        GitHubIssueContext(
            repo_full_name="SecureNeural/Armorer",
            issue_number=23,
            title="[Agent] Add welcome print",
            body="",
            labels=["agent-ready"],
            created_at="2026-04-03T12:00:00Z",
        ),
        GitHubIssueContext(
            repo_full_name="SecureNeural/Armorer",
            issue_number=24,
            title="[Agent] Another task",
            body="",
            labels=["agent-ready"],
            created_at="2026-04-03T12:10:00Z",
        ),
    ]

    monkeypatch.setattr(
        "armorer.core.workflows.github_pipeline.list_github_issues",
        lambda repo_full_name, label="", limit=20, state="open": issues if label == "agent-ready" else [],
    )

    picked = pick_next_github_issue("SecureNeural/Armorer")

    assert picked is not None
    assert picked.issue_number == 23


def test_write_issue_plan_artifacts_persists_handoffs(tmp_path: Path):
    plan = {
        "source_issue": {"issue_number": 23},
        "stages": [
            {"brief": "developer brief"},
            {"brief": "verifier brief"},
        ],
    }

    paths = write_issue_plan_artifacts(tmp_path, plan)

    assert Path(paths["plan_json"]).exists()
    assert Path(paths["development_handoff"]).read_text().strip() == "developer brief"
    assert Path(paths["verification_handoff"]).read_text().strip() == "verifier brief"


def test_create_issue_worktree_returns_existing_path_without_git_calls(tmp_path: Path, monkeypatch):
    repo_root = tmp_path / "repo"
    repo_root.mkdir()
    worktrees_dir = tmp_path / "worktrees"
    existing = worktrees_dir / "codex-issue-23-add-welcome"
    existing.mkdir(parents=True)

    def _unexpected_run(*args, **kwargs):
        raise AssertionError("git should not run when worktree already exists")

    monkeypatch.setattr("armorer.core.workflows.github_pipeline.subprocess.run", _unexpected_run)

    path = create_issue_worktree(
        repo_root=repo_root,
        branch_name="codex/issue-23-add-welcome",
        worktrees_dir=worktrees_dir,
    )

    assert path == existing


def test_create_issue_worktree_uses_parent_worktrees_dir_when_already_inside_one(tmp_path: Path, monkeypatch):
    repo_root = tmp_path / "armorer-worktrees" / "github-agent-workflow"
    repo_root.mkdir(parents=True)
    calls: list[list[str]] = []

    def _fake_run(args, cwd=None, capture_output=None, text=None, check=None):
        calls.append(list(args))
        if args[:4] == ["git", "worktree", "list", "--porcelain"]:
            return type("Result", (), {"stdout": ""})()
        if args[:3] == ["git", "worktree", "add"]:
            target = Path(args[3])
            target.mkdir(parents=True, exist_ok=True)
        return type("Result", (), {"stdout": ""})()

    monkeypatch.setattr("armorer.core.workflows.github_pipeline.subprocess.run", _fake_run)

    path = create_issue_worktree(
        repo_root=repo_root,
        branch_name="codex/issue-23-add-welcome",
    )

    assert path == tmp_path / "armorer-worktrees" / "codex-issue-23-add-welcome"
    assert calls[2][3] == str(path)


def test_create_issue_worktree_reuses_existing_branch_worktree(tmp_path: Path, monkeypatch):
    repo_root = tmp_path / "armorer-worktrees" / "github-agent-workflow"
    repo_root.mkdir(parents=True)
    existing = tmp_path / "armorer-worktrees" / "codex-issue-23-add-welcome"
    existing.mkdir(parents=True)

    def _fake_run(args, cwd=None, capture_output=None, text=None, check=None):
        if args[:4] == ["git", "worktree", "list", "--porcelain"]:
            return type(
                "Result",
                (),
                {
                    "stdout": (
                        f"worktree {existing}\n"
                        "HEAD 1234567890abcdef\n"
                        "branch refs/heads/codex/issue-23-add-welcome\n"
                    )
                },
            )()
        raise AssertionError(f"unexpected git invocation: {args}")

    monkeypatch.setattr("armorer.core.workflows.github_pipeline.subprocess.run", _fake_run)

    path = create_issue_worktree(
        repo_root=repo_root,
        branch_name="codex/issue-23-add-welcome",
    )

    assert path == existing

import json
from pathlib import Path
from types import SimpleNamespace

from typer.testing import CliRunner

from armorer.cli.github_workflow import (
    _claude_exec_env,
    _format_output_excerpt,
    _issue_number_for_pull_request,
    _pr_body_for_issue,
    _safe_create_pull_request,
    _summarize_output_file,
    _verification_comment_for_pull_request,
    _workflow_context_lines,
    github_app,
)
from armorer.core.workflows.github_pipeline import (
    build_github_issue_pipeline_plan,
    fetch_github_issue,
    pick_next_github_issue,
    suggested_branch_name,
)


runner = CliRunner()


def test_build_github_issue_pipeline_plan_uses_repo_config(tmp_path: Path):
    github_dir = tmp_path / ".github"
    github_dir.mkdir(parents=True, exist_ok=True)
    (github_dir / "armorer-agent-workflow.yml").write_text(
        """
llm:
  default:
    provider: openrouter
    model: qwen/qwen3.6-plus:free
manual_approval_required_by_default: true
""".strip()
    )

    plan = build_github_issue_pipeline_plan(
        repo_root=tmp_path,
        repo_full_name="SecureNeural/Armorer",
        issue_number=123,
        title="Add print when running armorer",
        body="""
## Summary
Add an extra line when running armorer.

## Success Criteria
- Running `armorer` shows the new line.

## Verification Steps
- Run `armorer`.
- Confirm the new line appears.
""",
    )

    assert plan["branch_name"] == "codex/issue-123-add-print-when-running-armorer"
    assert plan["llm"]["developer"]["provider"] == "openrouter"
    assert plan["llm"]["verifier"]["model"] == "qwen/qwen3.6-plus:free"
    assert plan["stages"][0]["name"] == "development"


def test_suggested_branch_name_slugifies_title():
    branch = suggested_branch_name(
        SimpleNamespace(issue_number=9, title="Create an additional print when we run armorer!")
    )

    assert branch == "codex/issue-9-create-an-additional-print-when-we-run-armorer"


def test_fetch_github_issue_falls_back_to_gh(monkeypatch):
    payload = {
        "number": 77,
        "title": "Pipeline issue",
        "body": "## Summary\nTest",
        "url": "https://github.com/SecureNeural/Armorer/issues/77",
        "state": "OPEN",
        "labels": [{"name": "agent-ready"}],
    }

    monkeypatch.delenv("GITHUB_TOKEN", raising=False)
    monkeypatch.delenv("GH_TOKEN", raising=False)

    def _fake_run(*args, **kwargs):
        return SimpleNamespace(stdout=json.dumps(payload))

    monkeypatch.setattr("armorer.core.workflows.github_pipeline.subprocess.run", _fake_run)

    issue = fetch_github_issue("SecureNeural/Armorer", 77)

    assert issue.issue_number == 77
    assert issue.title == "Pipeline issue"
    assert issue.labels == ["agent-ready"]


def test_github_plan_cli_supports_offline_issue_file(tmp_path: Path):
    body_path = tmp_path / "issue.md"
    body_path.write_text(
        """
## Summary
Add a print.

## Success Criteria
- `armorer` prints a new line.

## Verification Steps
- Run `armorer`.
""".strip()
    )

    result = runner.invoke(
        github_app,
        [
            "plan",
            "--repo",
            "SecureNeural/Armorer",
            "--issue-number",
            "321",
            "--title",
            "Add a print when running armorer",
            "--body-file",
            str(body_path),
            "--format",
            "json",
        ],
    )

    assert result.exit_code == 0
    payload = json.loads(result.stdout)
    assert payload["source_issue"]["issue_number"] == 321
    assert payload["source_issue"]["repo_full_name"] == "SecureNeural/Armorer"
    assert payload["stages"][1]["owner"] == "verifier"


def test_claude_exec_env_adds_openrouter_credentials(monkeypatch):
    monkeypatch.setattr("armorer.cli.github_workflow.ConfigManager.find_vault_key", lambda self, key: "sk-or-test")

    env = _claude_exec_env(provider="openrouter")

    assert env["ANTHROPIC_BASE_URL"] == "https://openrouter.ai/api"
    assert env["ANTHROPIC_AUTH_TOKEN"] == "sk-or-test"
    assert env["ANTHROPIC_API_KEY"] == ""


def test_claude_exec_env_adds_anthropic_key(monkeypatch):
    monkeypatch.setattr("armorer.cli.github_workflow.ConfigManager.find_vault_key", lambda self, key: "anthropic-key")

    env = _claude_exec_env(provider="anthropic")

    assert env["ANTHROPIC_API_KEY"] == "anthropic-key"


def test_claude_exec_env_prefers_process_environment(monkeypatch):
    monkeypatch.setenv("OPENROUTER_API_KEY", "sk-or-env")
    monkeypatch.setattr("armorer.cli.github_workflow.ConfigManager.find_vault_key", lambda self, key: "sk-or-vault")

    env = _claude_exec_env(provider="openrouter")

    assert env["ANTHROPIC_AUTH_TOKEN"] == "sk-or-env"


def test_safe_create_pull_request_returns_warning_on_failure(monkeypatch):
    def _raise(*args, **kwargs):
        raise __import__("subprocess").CalledProcessError(1, ["gh", "pr", "create"], stderr="not permitted")

    monkeypatch.setattr("armorer.cli.github_workflow.create_pull_request", _raise)

    pr_url, pr_error = _safe_create_pull_request(
        "SecureNeural/Armorer",
        branch_name="codex/test",
        title="Test",
        body="Body",
        draft=True,
    )

    assert pr_url == ""
    assert "not permitted" in pr_error


def test_summarize_output_file_returns_first_line(tmp_path: Path):
    output = tmp_path / "result.txt"
    output.write_text("Line one\nLine two\n")

    assert _summarize_output_file(output) == "Result summary: Line one"


def test_format_output_excerpt_truncates_to_requested_lines(tmp_path: Path):
    output = tmp_path / "result.txt"
    output.write_text("one\ntwo\nthree\nfour\n")

    excerpt = _format_output_excerpt(output, max_lines=2)

    assert excerpt == "one\ntwo\n..."


def test_pr_body_for_issue_includes_change_and_verifier_details(tmp_path: Path, monkeypatch):
    dev_output = tmp_path / "development.txt"
    verify_output = tmp_path / "verification.txt"
    dev_output.write_text("Updated the CLI banner and tests.\nAdded one new line.\n")
    verify_output.write_text("Verified `armorer` prints the new line before help output.\nAll checks passed.\n")

    monkeypatch.setattr(
        "armorer.cli.github_workflow._files_changed_in_commit",
        lambda worktree_path, commit_sha: ["src/armorer/main.py", "tests/test_main_run.py"],
    )

    body = _pr_body_for_issue(
        issue_number=25,
        issue_title="[Agent] Add sample startup line for workflow validation",
        issue_spec={
            "summary": "Add a small startup line to validate the automated workflow.",
            "success_criteria": [
                "Running `armorer` prints the new line.",
                "Existing help output still appears.",
            ],
            "verification_steps": [
                "Run `armorer` with no subcommand.",
                "Confirm the new line appears before help output.",
            ],
        },
        worktree_path=tmp_path,
        commit_sha="abc123",
        dev_output=dev_output,
        verify_output=verify_output,
    )

    assert "## Why" in body
    assert "Add a small startup line to validate the automated workflow." in body
    assert "## What Changed" in body
    assert "Updated the CLI banner and tests." in body
    assert "## Files Changed" in body
    assert "`src/armorer/main.py`" in body
    assert "## Verification" in body
    assert "Verifier output:" in body
    assert "Verified `armorer` prints the new line before help output." in body


def test_issue_number_for_pull_request_prefers_branch_name():
    pull_request = SimpleNamespace(head_branch="codex/issue-25-add-welcome", body="Automated run for issue #99")

    assert _issue_number_for_pull_request(pull_request) == 25


def test_verification_comment_for_pull_request_includes_steps_and_excerpt(tmp_path: Path):
    verify_output = tmp_path / "verification.txt"
    verify_output.write_text("Verified CLI behavior end to end.\nAll checks passed.\n")

    body = _verification_comment_for_pull_request(
        pr_number=27,
        issue_number=25,
        verification_steps=["Run `armorer`.", "Confirm the new line appears."],
        verify_output=verify_output,
    )

    assert "### Armorer PR Verification Complete" in body
    assert "Checks performed:" in body
    assert "Run `armorer`." in body
    assert "Verifier output:" in body
    assert "Verified CLI behavior end to end." in body


def test_workflow_context_lines_includes_run_url(monkeypatch):
    monkeypatch.setenv("GITHUB_WORKFLOW", "GitHub Agent Runner")
    monkeypatch.setenv("GITHUB_RUN_ID", "123456")
    monkeypatch.setenv("GITHUB_RUN_ATTEMPT", "2")
    monkeypatch.setenv("GITHUB_REPOSITORY", "SecureNeural/Armorer")
    monkeypatch.setenv("GITHUB_SERVER_URL", "https://github.com")

    lines = _workflow_context_lines()

    assert "Workflow run:" in lines
    assert "- Workflow: `GitHub Agent Runner`" in lines
    assert "- Run: `123456` (attempt 2)" in lines
    assert "- Logs: https://github.com/SecureNeural/Armorer/actions/runs/123456" in lines


def test_pick_next_github_issue_skips_already_in_progress(monkeypatch):
    issues = [
        SimpleNamespace(title="[Agent] First", labels=["agent-awaiting-approval"]),
        SimpleNamespace(title="[Agent] Second", labels=[]),
    ]

    monkeypatch.setattr("armorer.core.workflows.github_pipeline.list_github_issues", lambda *args, **kwargs: issues)

    picked = pick_next_github_issue("SecureNeural/Armorer")

    assert picked.title == "[Agent] Second"

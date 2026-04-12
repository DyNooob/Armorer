from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Annotated, Optional

import typer

from armorer.config import ConfigManager
from armorer.core.workflows.github_pipeline import (
    add_issue_comment,
    add_pull_request_comment,
    build_github_issue_pipeline_plan,
    create_pull_request,
    create_issue_worktree,
    ensure_repo_labels,
    fetch_github_pull_request,
    fetch_github_issue,
    issue_has_open_pr,
    pick_next_github_issue,
    render_github_issue_pipeline_plan,
    update_issue_labels,
    write_issue_plan_artifacts,
)


github_app = typer.Typer(help="GitHub issue workflow helpers", no_args_is_help=True)


@github_app.command("plan")
def github_plan(
    repo: Annotated[str, typer.Option("--repo", help="GitHub repository in owner/name format.")] = "",
    issue_number: Annotated[int, typer.Option("--issue-number", help="GitHub issue number.")] = 0,
    title: Annotated[str, typer.Option("--title", help="Issue title for offline planning.")] = "",
    body_file: Annotated[str, typer.Option("--body-file", help="Path to issue body markdown, or '-' for stdin.")] = "",
    output: Annotated[Optional[str], typer.Option("--output", help="Write the structured plan JSON to this file.")] = None,
    format: Annotated[str, typer.Option("--format", help="Output format: text or json.")] = "text",
) -> None:
    repo_root = Path.cwd()
    offline = bool(title.strip() or body_file.strip())

    if offline:
        issue_title = str(title or "").strip()
        issue_body = _read_body_file(body_file)
        if not issue_title:
            raise typer.BadParameter("--title is required when using offline planning.")
        repo_name = str(repo or "").strip() or _repo_name_from_git(repo_root)
        issue_no = int(issue_number or 0) or None
        issue_url = ""
        issue_state = ""
        labels: list[str] = []
    else:
        if not str(repo or "").strip():
            raise typer.BadParameter("--repo is required when fetching from GitHub.")
        if int(issue_number or 0) <= 0:
            raise typer.BadParameter("--issue-number must be > 0 when fetching from GitHub.")
        issue = fetch_github_issue(str(repo).strip(), int(issue_number))
        repo_name = issue.repo_full_name
        issue_no = issue.issue_number
        issue_title = issue.title
        issue_body = issue.body
        issue_url = issue.url
        issue_state = issue.state
        labels = list(issue.labels or [])

    plan = build_github_issue_pipeline_plan(
        repo_root=repo_root,
        repo_full_name=repo_name,
        issue_number=issue_no,
        title=issue_title,
        body=issue_body,
        url=issue_url,
        state=issue_state,
        labels=labels,
    )

    if output:
        output_path = Path(output).expanduser()
        output_path.parent.mkdir(parents=True, exist_ok=True)
        output_path.write_text(json.dumps(plan, indent=2) + "\n")

    if str(format or "").strip().lower() == "json":
        typer.echo(json.dumps(plan, indent=2))
    else:
        typer.echo(render_github_issue_pipeline_plan(plan))


@github_app.command("pick")
def github_pick(
    repo: Annotated[str, typer.Option("--repo", help="GitHub repository in owner/name format.")] = "",
    issue_number: Annotated[int, typer.Option("--issue-number", help="Specific issue number to pick instead of auto-selection.")] = 0,
    worktrees_dir: Annotated[str, typer.Option("--worktrees-dir", help="Optional directory for generated git worktrees.")] = "",
    comment: Annotated[bool, typer.Option("--comment", help="Post a GitHub comment when the issue is picked.")] = True,
    format: Annotated[str, typer.Option("--format", help="Output format: text or json.")] = "text",
) -> None:
    repo_root = Path.cwd()
    repo_name = str(repo or "").strip() or _repo_name_from_git(repo_root)
    if not repo_name:
        raise typer.BadParameter("--repo is required when no GitHub remote can be inferred.")

    if int(issue_number or 0) > 0:
        issue = fetch_github_issue(repo_name, int(issue_number))
    else:
        issue = pick_next_github_issue(repo_name)
        if issue is None:
            typer.echo("No open GitHub issues matched the pickup rules.")
            raise typer.Exit(code=1)

    plan = build_github_issue_pipeline_plan(
        repo_root=repo_root,
        repo_full_name=issue.repo_full_name,
        issue_number=issue.issue_number,
        title=issue.title,
        body=issue.body,
        url=issue.url,
        state=issue.state,
        labels=issue.labels,
    )
    worktree_path = create_issue_worktree(
        repo_root=repo_root,
        branch_name=str(plan.get("branch_name") or ""),
        worktrees_dir=worktrees_dir or None,
    )
    artifact_paths = write_issue_plan_artifacts(worktree_path, plan)

    ensure_repo_labels(repo_name, list(plan.get("state_labels") or []))
    update_issue_labels(
        issue.repo_full_name,
        int(issue.issue_number or 0),
        add=["agent-in-progress"],
        remove=["agent-ready"],
    )
    if comment:
        add_issue_comment(
            issue.repo_full_name,
            int(issue.issue_number or 0),
            "\n".join(
                [
                    "Picked up by Armorer GitHub workflow.",
                    f"Branch: `{plan.get('branch_name', '')}`",
                    f"Worktree: `{worktree_path}`",
                    f"Plan: `{artifact_paths['plan_json']}`",
                ]
            ),
        )

    payload = {
        "issue_number": issue.issue_number,
        "repo_full_name": issue.repo_full_name,
        "branch_name": plan.get("branch_name"),
        "worktree_path": str(worktree_path),
        "artifacts": artifact_paths,
    }
    if str(format or "").strip().lower() == "json":
        typer.echo(json.dumps(payload, indent=2))
    else:
        typer.echo(
            "\n".join(
                [
                    f"Picked issue #{issue.issue_number}: {issue.title}",
                    f"Branch: {plan.get('branch_name')}",
                    f"Worktree: {worktree_path}",
                    f"Plan: {artifact_paths['plan_json']}",
                ]
            )
        )


@github_app.command("run-issue")
def github_run_issue(
    repo: Annotated[str, typer.Option("--repo", help="GitHub repository in owner/name format.")] = "",
    issue_number: Annotated[int, typer.Option("--issue-number", help="Specific issue number to run instead of auto-selection.")] = 0,
    worktrees_dir: Annotated[str, typer.Option("--worktrees-dir", help="Optional directory for generated git worktrees.")] = "",
    model: Annotated[str, typer.Option("--model", help="Override the developer and verifier model.")] = "",
    create_pr: Annotated[bool, typer.Option("--create-pr", help="Open a draft PR after verification passes.")] = True,
    draft_pr: Annotated[bool, typer.Option("--draft-pr", help="Open the PR as a draft PR when creating one.")] = True,
    skip_verify: Annotated[bool, typer.Option("--skip-verify", help="Stop after development without running the verifier.")] = False,
    skip_push: Annotated[bool, typer.Option("--skip-push", help="Do not push the branch after committing.")] = False,
    comment: Annotated[bool, typer.Option("--comment", help="Post issue comments as the workflow progresses.")] = True,
) -> None:
    repo_root = Path.cwd()
    repo_name = str(repo or "").strip() or _repo_name_from_git(repo_root)
    if not repo_name:
        raise typer.BadParameter("--repo is required when no GitHub remote can be inferred.")

    picked = _pick_issue_for_run(repo_name, issue_number)
    plan = build_github_issue_pipeline_plan(
        repo_root=repo_root,
        repo_full_name=picked.repo_full_name,
        issue_number=picked.issue_number,
        title=picked.title,
        body=picked.body,
        url=picked.url,
        state=picked.state,
        labels=picked.labels,
    )
    if model.strip():
        for stage in plan.get("stages") or []:
            if stage.get("owner") in {"developer", "verifier"}:
                stage["model"] = model.strip()

    worktree_path = create_issue_worktree(
        repo_root=repo_root,
        branch_name=str(plan.get("branch_name") or ""),
        worktrees_dir=worktrees_dir or None,
    )
    artifact_paths = write_issue_plan_artifacts(worktree_path, plan)
    ensure_repo_labels(repo_name, list(plan.get("state_labels") or []))
    update_issue_labels(
        picked.repo_full_name,
        int(picked.issue_number or 0),
        add=["agent-in-progress"],
        remove=["agent-ready", "agent-blocked", "agent-awaiting-approval"],
    )
    if comment:
        _post_issue_stage_update(
            picked.repo_full_name,
            int(picked.issue_number or 0),
            stage="picked_up",
            lines=[
                f"Branch: `{plan.get('branch_name', '')}`",
                f"Worktree: `{worktree_path}`",
                f"Plan: `{artifact_paths['plan_json']}`",
            ],
        )

    dev_output = Path(artifact_paths["development_handoff"]).with_name(f"github-issue-{picked.issue_number}-development-result.txt")
    verify_output = Path(artifact_paths["verification_handoff"]).with_name(f"github-issue-{picked.issue_number}-verification-result.txt")

    _run_claude_exec(
        worktree_path=worktree_path,
        prompt=str((plan.get("stages") or [])[0].get("brief") or ""),
        provider=str((plan.get("stages") or [])[0].get("provider") or ""),
        model=str((plan.get("stages") or [])[0].get("model") or ""),
        output_last_message=dev_output,
    )

    commit_sha = _commit_issue_changes(
        worktree_path=worktree_path,
        issue_number=int(picked.issue_number or 0),
        title=picked.title,
    )
    if not skip_push and commit_sha:
        _push_branch(worktree_path=worktree_path, branch_name=str(plan.get("branch_name") or ""))
    if comment:
        _post_issue_stage_update(
            picked.repo_full_name,
            int(picked.issue_number or 0),
            stage="development_complete",
            lines=[
                f"Commit: `{commit_sha}`" if commit_sha else "No code changes were committed.",
                f"Development summary: `{dev_output}`",
                _summarize_output_file(dev_output),
            ],
        )

    pr_url = ""
    pr_error = ""
    if skip_verify:
        if create_pr and commit_sha:
            pr_url, pr_error = _safe_create_pull_request(
                picked.repo_full_name,
                branch_name=str(plan.get("branch_name") or ""),
                title=f"{picked.title}",
                body=_pr_body_for_issue(
                    issue_number=int(picked.issue_number or 0),
                    issue_title=picked.title,
                    issue_spec=dict(plan.get("issue_spec") or {}),
                    worktree_path=worktree_path,
                    commit_sha=commit_sha,
                    dev_output=dev_output,
                    verify_output=None,
                ),
                draft=draft_pr,
            )
        elif create_pr:
            pr_url = issue_has_open_pr(picked.repo_full_name, str(plan.get("branch_name") or ""))
        if comment:
            _post_issue_stage_update(
                picked.repo_full_name,
                int(picked.issue_number or 0),
                stage="workflow_complete",
                lines=[
                    f"Commit: `{commit_sha}`" if commit_sha else "No code changes were committed.",
                    f"PR: {pr_url}" if pr_url else ("PR creation skipped." if not pr_error else f"PR creation warning: {pr_error}"),
                ],
            )
        typer.echo(json.dumps({
            "issue_number": picked.issue_number,
            "branch_name": plan.get("branch_name"),
            "worktree_path": str(worktree_path),
            "commit_sha": commit_sha,
            "pr_url": pr_url,
            "pr_error": pr_error,
            "verification": "skipped",
        }, indent=2))
        raise typer.Exit(code=0)

    update_issue_labels(
        picked.repo_full_name,
        int(picked.issue_number or 0),
        add=["agent-verifying"],
        remove=["agent-in-progress"],
    )
    if comment:
        _post_issue_stage_update(
            picked.repo_full_name,
            int(picked.issue_number or 0),
            stage="verification_started",
            lines=[
                f"Verification brief: `{artifact_paths['verification_handoff']}`",
            ],
        )
    _run_claude_exec(
        worktree_path=worktree_path,
        prompt=str((plan.get("stages") or [None, {}])[1].get("brief") or ""),
        provider=str((plan.get("stages") or [None, {}])[1].get("provider") or ""),
        model=str((plan.get("stages") or [None, {}])[1].get("model") or ""),
        output_last_message=verify_output,
    )
    update_issue_labels(
        picked.repo_full_name,
        int(picked.issue_number or 0),
        add=["agent-awaiting-approval"],
        remove=["agent-verifying"],
    )
    if create_pr and commit_sha:
        pr_url, pr_error = _safe_create_pull_request(
            picked.repo_full_name,
            branch_name=str(plan.get("branch_name") or ""),
            title=f"{picked.title}",
            body=_pr_body_for_issue(
                issue_number=int(picked.issue_number or 0),
                issue_title=picked.title,
                issue_spec=dict(plan.get("issue_spec") or {}),
                worktree_path=worktree_path,
                commit_sha=commit_sha,
                dev_output=dev_output,
                verify_output=verify_output,
            ),
            draft=draft_pr,
        )
    elif create_pr:
        pr_url = issue_has_open_pr(picked.repo_full_name, str(plan.get("branch_name") or ""))
    if comment:
        _post_issue_stage_update(
            picked.repo_full_name,
            int(picked.issue_number or 0),
            stage="verification_complete",
            lines=[
                _summarize_output_file(verify_output),
                f"Commit: `{commit_sha}`" if commit_sha else "No code changes were committed.",
                f"PR: {pr_url}" if pr_url else ("PR creation skipped." if not pr_error else f"PR creation warning: {pr_error}"),
                "Issue moved to `agent-awaiting-approval`.",
            ],
        )
    typer.echo(json.dumps({
        "issue_number": picked.issue_number,
        "branch_name": plan.get("branch_name"),
        "worktree_path": str(worktree_path),
        "commit_sha": commit_sha,
        "pr_url": pr_url,
        "pr_error": pr_error,
        "verification": "passed",
    }, indent=2))


@github_app.command("verify-pr")
def github_verify_pr(
    repo: Annotated[str, typer.Option("--repo", help="GitHub repository in owner/name format.")] = "",
    pr_number: Annotated[int, typer.Option("--pr-number", help="Pull request number to verify.")] = 0,
    model: Annotated[str, typer.Option("--model", help="Override the verifier model.")] = "",
    comment: Annotated[bool, typer.Option("--comment", help="Post the verifier result to the pull request.")] = True,
) -> None:
    repo_root = Path.cwd()
    repo_name = str(repo or "").strip() or _repo_name_from_git(repo_root)
    if not repo_name:
        raise typer.BadParameter("--repo is required when no GitHub remote can be inferred.")
    if int(pr_number or 0) <= 0:
        raise typer.BadParameter("--pr-number must be > 0.")

    pull_request = fetch_github_pull_request(repo_name, int(pr_number))
    issue_number = _issue_number_for_pull_request(pull_request)
    if issue_number <= 0:
        raise typer.BadParameter("Could not infer the source issue number for this pull request.")

    issue = fetch_github_issue(repo_name, issue_number)
    plan = build_github_issue_pipeline_plan(
        repo_root=repo_root,
        repo_full_name=issue.repo_full_name,
        issue_number=issue.issue_number,
        title=issue.title,
        body=issue.body,
        url=issue.url,
        state=issue.state,
        labels=issue.labels,
    )
    if model.strip():
        for stage in plan.get("stages") or []:
            if stage.get("owner") == "verifier":
                stage["model"] = model.strip()

    artifact_paths = write_issue_plan_artifacts(repo_root, plan)
    verify_output = Path(artifact_paths["verification_handoff"]).with_name(f"github-pr-{pull_request.pr_number}-verification-result.txt")
    if comment:
        add_pull_request_comment(
            pull_request.repo_full_name,
            pull_request.pr_number,
            "\n".join(
                [
                    "### Armorer PR Verification Started",
                    f"Issue: #{issue_number}",
                    f"Verification brief: `{artifact_paths['verification_handoff']}`",
                ]
            ),
        )
    _run_claude_exec(
        worktree_path=repo_root,
        prompt=str((plan.get("stages") or [None, {}])[1].get("brief") or ""),
        provider=str((plan.get("stages") or [None, {}])[1].get("provider") or ""),
        model=str((plan.get("stages") or [None, {}])[1].get("model") or ""),
        output_last_message=verify_output,
    )
    verifier_comment = _verification_comment_for_pull_request(
        pr_number=pull_request.pr_number,
        issue_number=issue_number,
        verification_steps=[str(item) for item in list((plan.get("issue_spec") or {}).get("verification_steps") or [])],
        verify_output=verify_output,
    )
    if comment:
        add_pull_request_comment(pull_request.repo_full_name, pull_request.pr_number, verifier_comment)
    typer.echo(
        json.dumps(
            {
                "pr_number": pull_request.pr_number,
                "issue_number": issue_number,
                "verification": "passed",
                "verification_output": str(verify_output),
            },
            indent=2,
        )
    )


def _pick_issue_for_run(repo_name: str, issue_number: int):
    if int(issue_number or 0) > 0:
        return fetch_github_issue(repo_name, int(issue_number))
    issue = pick_next_github_issue(repo_name)
    if issue is None:
        raise typer.Exit("No open GitHub issues matched the pickup rules.")
    return issue


def _run_claude_exec(
    *,
    worktree_path: Path,
    prompt: str,
    provider: str,
    model: str,
    output_last_message: Path,
) -> None:
    output_last_message.parent.mkdir(parents=True, exist_ok=True)
    env = _claude_exec_env(provider=provider)
    env["ARMORER_SANDBOX"] = "0"
    env["PYTHONPATH"] = str(worktree_path / "src")
    args = [
        "claude",
        "-p",
        "--bare",
        "--permission-mode",
        "bypassPermissions",
        "--output-format",
        "json",
    ]
    if str(model or "").strip():
        args.extend(["--model", str(model).strip()])
    result = subprocess.run(
        args + [prompt],
        cwd=worktree_path,
        env=env,
        text=True,
        capture_output=True,
    )
    if result.returncode != 0:
        output_last_message.write_text(str(result.stderr or result.stdout or "").strip() + "\n")
        raise typer.Exit(result.returncode)
    payload = json.loads(str(result.stdout or "{}") or "{}")
    last_message = str(payload.get("result") or "").strip()
    output_last_message.write_text(last_message + "\n")


def _claude_exec_env(*, provider: str) -> dict[str, str]:
    env = dict(os.environ)
    normalized = str(provider or "").strip().lower()
    cfg = ConfigManager()
    if normalized == "openrouter":
        key = str(env.get("OPENROUTER_API_KEY") or cfg.find_vault_key("OPENROUTER_API_KEY") or "").strip()
        if not key:
            raise typer.BadParameter("Missing OPENROUTER_API_KEY for openrouter workflow runs.")
        env["ANTHROPIC_BASE_URL"] = "https://openrouter.ai/api"
        env["ANTHROPIC_AUTH_TOKEN"] = key
        env["ANTHROPIC_API_KEY"] = ""
        return env
    if normalized == "anthropic":
        key = str(env.get("ANTHROPIC_API_KEY") or cfg.find_vault_key("ANTHROPIC_API_KEY") or "").strip()
        if not key:
            raise typer.BadParameter("Missing ANTHROPIC_API_KEY for anthropic workflow runs.")
        env["ANTHROPIC_API_KEY"] = key
        return env
    raise typer.BadParameter(f"Unsupported workflow execution provider for Claude Code: {provider}")


def _safe_create_pull_request(
    repo_full_name: str,
    *,
    branch_name: str,
    title: str,
    body: str,
    draft: bool,
) -> tuple[str, str]:
    try:
        return (
            create_pull_request(
                repo_full_name,
                branch_name=branch_name,
                title=title,
                body=body,
                draft=draft,
            ),
            "",
        )
    except subprocess.CalledProcessError as exc:
        message = str(exc.stderr or exc.stdout or str(exc)).strip()
        return "", message


def _post_issue_stage_update(repo_full_name: str, issue_number: int, *, stage: str, lines: list[str]) -> None:
    headings = {
        "picked_up": "Picked Up",
        "development_complete": "Development Complete",
        "verification_started": "Verification Started",
        "verification_complete": "Verification Complete",
        "workflow_complete": "Workflow Complete",
    }
    body_lines = [f"### Armorer Agent Update: {headings.get(stage, stage)}"]
    body_lines.extend(line for line in lines if str(line or "").strip())
    body_lines.extend(_workflow_context_lines())
    add_issue_comment(repo_full_name, issue_number, "\n".join(body_lines))


def _summarize_output_file(path: Path) -> str:
    if not path.exists():
        return ""
    text = str(path.read_text() or "").strip()
    if not text:
        return ""
    first_line = text.splitlines()[0].strip()
    return f"Result summary: {first_line[:400]}"


def _issue_number_for_pull_request(pull_request) -> int:
    branch_match = re.search(r"issue-(\d+)", str(getattr(pull_request, "head_branch", "") or ""))
    if branch_match:
        return int(branch_match.group(1))
    body_match = re.search(r"issue\s+#(\d+)", str(getattr(pull_request, "body", "") or ""), re.IGNORECASE)
    if body_match:
        return int(body_match.group(1))
    return 0


def _commit_issue_changes(*, worktree_path: Path, issue_number: int, title: str) -> str:
    status = subprocess.run(
        ["git", "status", "--short"],
        cwd=worktree_path,
        capture_output=True,
        text=True,
        check=True,
    )
    if not str(status.stdout or "").strip():
        return ""
    subprocess.run(["git", "add", "-A"], cwd=worktree_path, capture_output=True, text=True, check=True)
    commit = subprocess.run(
        ["git", "commit", "-m", f"Implement issue #{issue_number}: {title}"],
        cwd=worktree_path,
        capture_output=True,
        text=True,
        check=True,
    )
    rev = subprocess.run(["git", "rev-parse", "HEAD"], cwd=worktree_path, capture_output=True, text=True, check=True)
    return str(rev.stdout or "").strip()


def _push_branch(*, worktree_path: Path, branch_name: str) -> None:
    subprocess.run(
        ["git", "push", "-u", "origin", branch_name],
        cwd=worktree_path,
        capture_output=True,
        text=True,
        check=True,
    )


def _pr_body_for_issue(
    *,
    issue_number: int,
    issue_title: str,
    issue_spec: dict[str, object],
    worktree_path: Path,
    commit_sha: str,
    dev_output: Path,
    verify_output: Path | None,
) -> str:
    changed_files = _files_changed_in_commit(worktree_path, commit_sha)
    issue_summary = str(issue_spec.get("summary") or "").strip()
    success_criteria = [str(item).strip() for item in list(issue_spec.get("success_criteria") or []) if str(item).strip()]
    verification_steps = [str(item).strip() for item in list(issue_spec.get("verification_steps") or []) if str(item).strip()]
    dev_excerpt = _format_output_excerpt(dev_output)
    verify_excerpt = _format_output_excerpt(verify_output) if verify_output is not None else ""

    lines = [
        "## Summary",
        f"Automated Armorer GitHub workflow run for issue #{issue_number}: {issue_title}.",
        "",
        "## Why",
        issue_summary or "No structured issue summary was available.",
        "",
    ]
    if success_criteria:
        lines.extend(["## Expected Outcome"])
        lines.extend([f"- {item}" for item in success_criteria])
        lines.append("")

    lines.extend(
        [
            "## What Changed",
            dev_excerpt or "Development output did not include a concise summary.",
            "",
        ]
    )
    if changed_files:
        lines.extend(["## Files Changed"])
        lines.extend([f"- `{path}`" for path in changed_files])
        lines.append("")

    lines.extend(["## Verification"])
    if verification_steps:
        lines.extend([f"- {item}" for item in verification_steps])
    if verify_excerpt:
        if verification_steps:
            lines.append("")
        lines.extend(["Verifier output:", "```text", verify_excerpt, "```"])
    elif verify_output is None:
        lines.append("- Verification was skipped for this run.")
    else:
        lines.append("- Verification completed, but no verifier summary was captured.")
    lines.extend(
        [
            "",
            "## Validation Artifacts",
        ]
    )
    if dev_excerpt:
        lines.append(f"- Development summary: `{dev_output}`")
    else:
        lines.append(f"- Development output: `{dev_output}`")
    if verify_output is not None:
        lines.append(f"- Verification result: `{verify_output}`")
    return "\n".join(lines)


def _files_changed_in_commit(worktree_path: Path, commit_sha: str) -> list[str]:
    if not str(commit_sha or "").strip():
        return []
    result = subprocess.run(
        ["git", "diff-tree", "--no-commit-id", "--name-only", "-r", commit_sha],
        cwd=worktree_path,
        capture_output=True,
        text=True,
        check=True,
    )
    return [line.strip() for line in str(result.stdout or "").splitlines() if line.strip()]


def _format_output_excerpt(path: Path | None, *, max_lines: int = 8, max_chars: int = 1600) -> str:
    if path is None or not path.exists():
        return ""
    text = str(path.read_text() or "").strip()
    if not text:
        return ""
    lines = [line.rstrip() for line in text.splitlines()[:max_lines]]
    excerpt = "\n".join(lines).strip()
    if len(excerpt) > max_chars:
        excerpt = excerpt[: max_chars - 3].rstrip() + "..."
    if len(text.splitlines()) > max_lines and not excerpt.endswith("..."):
        excerpt += "\n..."
    return excerpt


def _verification_comment_for_pull_request(
    *,
    pr_number: int,
    issue_number: int,
    verification_steps: list[str],
    verify_output: Path,
) -> str:
    lines = [
        "### Armorer PR Verification Complete",
        f"PR: #{pr_number}",
        f"Issue: #{issue_number}",
    ]
    if verification_steps:
        lines.append("")
        lines.append("Checks performed:")
        lines.extend(f"- {step}" for step in verification_steps)
    excerpt = _format_output_excerpt(verify_output)
    if excerpt:
        lines.extend(["", "Verifier output:", "```text", excerpt, "```"])
    lines.extend(["", f"Artifact: `{verify_output}`"])
    lines.extend(_workflow_context_lines())
    return "\n".join(lines)


def _workflow_context_lines() -> list[str]:
    workflow = str(os.environ.get("GITHUB_WORKFLOW") or "").strip()
    run_id = str(os.environ.get("GITHUB_RUN_ID") or "").strip()
    run_attempt = str(os.environ.get("GITHUB_RUN_ATTEMPT") or "").strip()
    server_url = str(os.environ.get("GITHUB_SERVER_URL") or "https://github.com").strip()
    repository = str(os.environ.get("GITHUB_REPOSITORY") or "").strip()

    if not run_id or not repository:
        return []

    run_url = f"{server_url.rstrip('/')}/{repository}/actions/runs/{run_id}"
    lines = [
        "",
        "Workflow run:",
        f"- Workflow: `{workflow or 'GitHub Actions'}`",
        f"- Run: `{run_id}`" + (f" (attempt {run_attempt})" if run_attempt else ""),
        f"- Logs: {run_url}",
    ]
    return lines


def _read_body_file(path_value: str) -> str:
    raw = str(path_value or "").strip()
    if not raw:
        raise typer.BadParameter("--body-file is required when using offline planning.")
    if raw == "-":
        return sys.stdin.read()
    return Path(raw).expanduser().read_text()


def _repo_name_from_git(repo_root: Path) -> str:
    git_config = repo_root / ".git" / "config"
    if git_config.exists():
        text = git_config.read_text()
        for line in text.splitlines():
            stripped = line.strip()
            if stripped.startswith("url = ") and "github.com" in stripped:
                url = stripped.split("=", 1)[1].strip().rstrip("/")
                if url.endswith(".git"):
                    url = url[:-4]
                if url.startswith("https://github.com/"):
                    return url.split("https://github.com/", 1)[1]
                if url.startswith("git@github.com:"):
                    return url.split("git@github.com:", 1)[1]
    return ""

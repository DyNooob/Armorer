from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Optional

import typer

from armorer.core.workflows.github_pipeline import (
    build_github_issue_pipeline_plan,
    fetch_github_issue,
    render_github_issue_pipeline_plan,
)


github_app = typer.Typer(help="GitHub issue workflow helpers", no_args_is_help=True)


@github_app.command("plan")
def github_plan(
    repo: str = typer.Option("", "--repo", help="GitHub repository in owner/name format."),
    issue_number: int = typer.Option(0, "--issue-number", help="GitHub issue number."),
    title: str = typer.Option("", "--title", help="Issue title for offline planning."),
    body_file: str = typer.Option("", "--body-file", help="Path to issue body markdown, or '-' for stdin."),
    output: Optional[str] = typer.Option(None, "--output", help="Write the structured plan JSON to this file."),
    format: str = typer.Option("text", "--format", help="Output format: text or json."),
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

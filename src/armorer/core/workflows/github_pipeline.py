from __future__ import annotations

from dataclasses import asdict, dataclass
import json
import os
import re
import subprocess
from pathlib import Path
from typing import Any
from urllib import error as urllib_error
from urllib import request as urllib_request

from armorer.core.workflows.github_issue import (
    GitHubIssueSpec,
    build_development_brief,
    build_verification_brief,
    parse_github_issue_spec,
)
from armorer.core.workflows.github_pipeline_config import GitHubPipelineConfig, load_github_pipeline_config


@dataclass(slots=True)
class GitHubIssueContext:
    repo_full_name: str
    issue_number: int | None
    title: str
    body: str
    url: str = ""
    state: str = ""
    labels: list[str] | None = None


def fetch_github_issue(repo_full_name: str, issue_number: int) -> GitHubIssueContext:
    token = _github_token_from_env()
    if token:
        try:
            return _fetch_github_issue_via_http(repo_full_name, issue_number, token)
        except Exception:
            pass
    return _fetch_github_issue_via_gh(repo_full_name, issue_number)


def build_github_issue_pipeline_plan(
    *,
    repo_root: str | Path,
    repo_full_name: str,
    issue_number: int | None,
    title: str,
    body: str,
    url: str = "",
    state: str = "",
    labels: list[str] | None = None,
) -> dict[str, Any]:
    config = load_github_pipeline_config(repo_root)
    spec = parse_github_issue_spec(title=title, body=body, issue_number=issue_number)
    branch_name = suggested_branch_name(spec)
    return {
        "source_issue": {
            "repo_full_name": repo_full_name,
            "issue_number": issue_number,
            "title": title,
            "url": url,
            "state": state,
            "labels": list(labels or []),
        },
        "issue_spec": asdict(spec),
        "branch_name": branch_name,
        "llm": _llm_plan(config),
        "stages": [
            {
                "name": "development",
                "owner": "developer",
                "provider": config.llm.developer.provider,
                "model": config.llm.developer.model,
                "brief": build_development_brief(spec),
                "exit_conditions": list(spec.success_criteria),
            },
            {
                "name": "verification",
                "owner": "verifier",
                "provider": config.llm.verifier.provider,
                "model": config.llm.verifier.model,
                "brief": build_verification_brief(spec),
                "exit_conditions": list(spec.verification_steps or spec.success_criteria),
            },
            {
                "name": "approval",
                "owner": "human",
                "required": bool(spec.manual_approval_required),
                "brief": (
                    "Review verifier evidence and approve merge if the issue is fully satisfied."
                    if spec.manual_approval_required
                    else "Manual approval is optional for this issue after verification passes."
                ),
            },
        ],
        "privacy": {
            "private_repo_only": config.privacy.private_repo_only,
            "allow_public_forks": config.privacy.allow_public_forks,
        },
        "manual_approval_required": spec.manual_approval_required,
        "state_labels": [
            "agent-ready",
            "agent-in-progress",
            "agent-verifying",
            "agent-blocked",
            "agent-awaiting-approval",
        ],
        "artifacts": {
            "development_handoff": f".artifacts/github-issue-{issue_number or 'local'}-development.txt",
            "verification_handoff": f".artifacts/github-issue-{issue_number or 'local'}-verification.txt",
            "plan_json": f".artifacts/github-issue-{issue_number or 'local'}-plan.json",
        },
    }


def render_github_issue_pipeline_plan(plan: dict[str, Any]) -> str:
    issue = plan.get("source_issue") or {}
    llm = plan.get("llm") or {}
    lines = [
        f"Issue: {issue.get('repo_full_name', '')}#{issue.get('issue_number', '')} {issue.get('title', '')}".strip(),
        f"Branch: {plan.get('branch_name', '')}",
        f"Manual approval required: {'yes' if plan.get('manual_approval_required') else 'no'}",
        "Role models:",
        f"- planner: {llm.get('planner', {}).get('provider', '')} / {llm.get('planner', {}).get('model', '')}",
        f"- developer: {llm.get('developer', {}).get('provider', '')} / {llm.get('developer', {}).get('model', '')}",
        f"- verifier: {llm.get('verifier', {}).get('provider', '')} / {llm.get('verifier', {}).get('model', '')}",
        "Stages:",
    ]
    for stage in plan.get("stages") or []:
        lines.append(f"- {stage.get('name')}: {stage.get('owner')}")
    return "\n".join(lines).strip()


def suggested_branch_name(spec: GitHubIssueSpec) -> str:
    slug = _slugify(spec.title) or "untitled"
    if spec.issue_number is not None:
        return f"codex/issue-{spec.issue_number}-{slug}"
    return f"codex/issue-{slug}"


def _llm_plan(config: GitHubPipelineConfig) -> dict[str, Any]:
    return {
        "default": asdict(config.llm.default),
        "planner": asdict(config.llm.planner),
        "developer": asdict(config.llm.developer),
        "verifier": asdict(config.llm.verifier),
        "publisher": asdict(config.llm.publisher),
    }


def _slugify(text: str) -> str:
    normalized = re.sub(r"[^a-zA-Z0-9]+", "-", str(text or "").strip().lower()).strip("-")
    if len(normalized) > 48:
        normalized = normalized[:48].rstrip("-")
    return normalized


def _github_token_from_env() -> str:
    for key in ("GITHUB_TOKEN", "GH_TOKEN"):
        value = str(os.environ.get(key) or "").strip()
        if value:
            return value
    return ""


def _fetch_github_issue_via_http(repo_full_name: str, issue_number: int, token: str) -> GitHubIssueContext:
    url = f"https://api.github.com/repos/{repo_full_name}/issues/{issue_number}"
    req = urllib_request.Request(
        url,
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
        },
    )
    try:
        with urllib_request.urlopen(req, timeout=15) as response:
            payload = json.loads(response.read().decode("utf-8"))
    except urllib_error.URLError as exc:
        raise RuntimeError(f"GitHub API request failed: {exc}") from exc

    return GitHubIssueContext(
        repo_full_name=repo_full_name,
        issue_number=int(payload.get("number") or issue_number),
        title=str(payload.get("title") or "").strip(),
        body=str(payload.get("body") or ""),
        url=str(payload.get("html_url") or "").strip(),
        state=str(payload.get("state") or "").strip(),
        labels=[str(item.get("name") or "").strip() for item in (payload.get("labels") or []) if isinstance(item, dict)],
    )


def _fetch_github_issue_via_gh(repo_full_name: str, issue_number: int) -> GitHubIssueContext:
    result = subprocess.run(
        [
            "gh",
            "issue",
            "view",
            str(issue_number),
            "--repo",
            repo_full_name,
            "--json",
            "number,title,body,url,state,labels",
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    payload = json.loads(result.stdout)
    return GitHubIssueContext(
        repo_full_name=repo_full_name,
        issue_number=int(payload.get("number") or issue_number),
        title=str(payload.get("title") or "").strip(),
        body=str(payload.get("body") or ""),
        url=str(payload.get("url") or "").strip(),
        state=str(payload.get("state") or "").strip(),
        labels=[str(item.get("name") or "").strip() for item in (payload.get("labels") or []) if isinstance(item, dict)],
    )

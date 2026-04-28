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
    created_at: str = ""


@dataclass(slots=True)
class GitHubPullRequestContext:
    repo_full_name: str
    pr_number: int
    title: str
    body: str
    url: str = ""
    state: str = ""
    head_branch: str = ""
    base_branch: str = ""


def fetch_github_issue(repo_full_name: str, issue_number: int) -> GitHubIssueContext:
    token = _github_token_from_env()
    if token:
        try:
            return _fetch_github_issue_via_http(repo_full_name, issue_number, token)
        except Exception:
            pass
    return _fetch_github_issue_via_gh(repo_full_name, issue_number)


def fetch_github_pull_request(repo_full_name: str, pr_number: int) -> GitHubPullRequestContext:
    result = subprocess.run(
        [
            "gh",
            "pr",
            "view",
            str(pr_number),
            "--repo",
            repo_full_name,
            "--json",
            "number,title,body,url,state,headRefName,baseRefName",
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    payload = json.loads(result.stdout)
    return GitHubPullRequestContext(
        repo_full_name=repo_full_name,
        pr_number=int(payload.get("number") or pr_number),
        title=str(payload.get("title") or "").strip(),
        body=str(payload.get("body") or ""),
        url=str(payload.get("url") or "").strip(),
        state=str(payload.get("state") or "").strip(),
        head_branch=str(payload.get("headRefName") or "").strip(),
        base_branch=str(payload.get("baseRefName") or "").strip(),
    )


def list_github_issues(
    repo_full_name: str,
    *,
    state: str = "open",
    label: str = "",
    limit: int = 20,
) -> list[GitHubIssueContext]:
    args = [
        "gh",
        "issue",
        "list",
        "--repo",
        repo_full_name,
        "--state",
        state,
        "--limit",
        str(limit),
        "--json",
        "number,title,body,url,state,labels,createdAt",
    ]
    if str(label or "").strip():
        args.extend(["--label", str(label).strip()])
    result = subprocess.run(args, capture_output=True, text=True, check=True)
    payload = json.loads(result.stdout)
    issues: list[GitHubIssueContext] = []
    for item in payload or []:
        if not isinstance(item, dict):
            continue
        issues.append(
            GitHubIssueContext(
                repo_full_name=repo_full_name,
                issue_number=int(item.get("number") or 0) or None,
                title=str(item.get("title") or "").strip(),
                body=str(item.get("body") or ""),
                url=str(item.get("url") or "").strip(),
                state=str(item.get("state") or "").strip(),
                labels=[str(label_item.get("name") or "").strip() for label_item in (item.get("labels") or []) if isinstance(label_item, dict)],
                created_at=str(item.get("createdAt") or "").strip(),
            )
        )
    issues.sort(key=lambda issue: issue.created_at or "")
    return issues


def pick_next_github_issue(repo_full_name: str) -> GitHubIssueContext | None:
    blocked_labels = {"agent-in-progress", "agent-verifying", "agent-awaiting-approval", "agent-blocked"}
    labeled = list_github_issues(repo_full_name, label="agent-ready", limit=50)
    labeled = [issue for issue in labeled if not blocked_labels.intersection(set(issue.labels or []))]
    if labeled:
        return labeled[0]
    fallback = list_github_issues(repo_full_name, limit=50)
    prefixed = [
        issue
        for issue in fallback
        if str(issue.title or "").startswith("[Agent]") and not blocked_labels.intersection(set(issue.labels or []))
    ]
    return prefixed[0] if prefixed else None


def update_issue_labels(
    repo_full_name: str,
    issue_number: int,
    *,
    add: list[str] | None = None,
    remove: list[str] | None = None,
) -> None:
    args = ["gh", "issue", "edit", str(issue_number), "--repo", repo_full_name]
    for label in add or []:
        if str(label or "").strip():
            args.extend(["--add-label", str(label).strip()])
    for label in remove or []:
        if str(label or "").strip():
            args.extend(["--remove-label", str(label).strip()])
    subprocess.run(args, capture_output=True, text=True, check=True)


def ensure_repo_labels(repo_full_name: str, labels: list[str]) -> None:
    color_map = {
        "agent-ready": "0e8a16",
        "agent-in-progress": "fbca04",
        "agent-verifying": "1d76db",
        "agent-blocked": "d73a4a",
        "agent-awaiting-approval": "5319e7",
    }
    for label in labels:
        name = str(label or "").strip()
        if not name:
            continue
        subprocess.run(
            [
                "gh",
                "label",
                "create",
                name,
                "--repo",
                repo_full_name,
                "--color",
                color_map.get(name, "ededed"),
                "--force",
            ],
            capture_output=True,
            text=True,
            check=True,
        )


def add_issue_comment(repo_full_name: str, issue_number: int, body: str) -> None:
    subprocess.run(
        [
            "gh",
            "issue",
            "comment",
            str(issue_number),
            "--repo",
            repo_full_name,
            "--body",
            body,
        ],
        capture_output=True,
        text=True,
        check=True,
    )


def add_pull_request_comment(repo_full_name: str, pr_number: int, body: str) -> None:
    subprocess.run(
        [
            "gh",
            "pr",
            "comment",
            str(pr_number),
            "--repo",
            repo_full_name,
            "--body",
            body,
        ],
        capture_output=True,
        text=True,
        check=True,
    )


def issue_has_open_pr(repo_full_name: str, branch_name: str) -> str:
    result = subprocess.run(
        [
            "gh",
            "pr",
            "list",
            "--repo",
            repo_full_name,
            "--head",
            branch_name,
            "--state",
            "open",
            "--json",
            "url",
            "--limit",
            "1",
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    payload = json.loads(result.stdout)
    if payload:
        return str(payload[0].get("url") or "").strip()
    return ""


def create_pull_request(
    repo_full_name: str,
    *,
    branch_name: str,
    title: str,
    body: str,
    draft: bool = True,
    base: str = "main",
) -> str:
    existing = issue_has_open_pr(repo_full_name, branch_name)
    if existing:
        return existing
    args = [
        "gh",
        "pr",
        "create",
        "--repo",
        repo_full_name,
        "--base",
        base,
        "--head",
        branch_name,
        "--title",
        title,
        "--body",
        body,
    ]
    if draft:
        args.append("--draft")
    result = subprocess.run(args, capture_output=True, text=True, check=True)
    return str(result.stdout).strip()


def create_issue_worktree(
    *,
    repo_root: str | Path,
    branch_name: str,
    base_ref: str = "origin/main",
    worktrees_dir: str | Path | None = None,
) -> Path:
    root = Path(repo_root).resolve()
    if worktrees_dir:
        worktrees_root = Path(worktrees_dir).resolve()
    elif root.parent.name == "armorer-worktrees":
        worktrees_root = root.parent
    else:
        worktrees_root = root.parent / "armorer-worktrees"
    worktrees_root.mkdir(parents=True, exist_ok=True)
    leaf = branch_name.replace("/", "-")
    worktree_path = worktrees_root / leaf
    if worktree_path.exists():
        return worktree_path
    existing_worktree = _existing_worktree_for_branch(root, branch_name)
    if existing_worktree is not None:
        return existing_worktree
    subprocess.run(["git", "fetch", "origin", "main"], cwd=root, capture_output=True, text=True, check=True)
    subprocess.run(
        ["git", "worktree", "add", str(worktree_path), "-b", branch_name, base_ref],
        cwd=root,
        capture_output=True,
        text=True,
        check=True,
    )
    return worktree_path


def _existing_worktree_for_branch(repo_root: Path, branch_name: str) -> Path | None:
    result = subprocess.run(
        ["git", "worktree", "list", "--porcelain"],
        cwd=repo_root,
        capture_output=True,
        text=True,
        check=True,
    )
    current_path = ""
    current_branch = ""
    for line in str(getattr(result, "stdout", "") or "").splitlines():
        if line.startswith("worktree "):
            if current_path and current_branch == f"refs/heads/{branch_name}":
                return Path(current_path).resolve()
            current_path = line.split(" ", 1)[1].strip()
            current_branch = ""
            continue
        if line.startswith("branch "):
            current_branch = line.split(" ", 1)[1].strip()
            continue
        if not line.strip() and current_path and current_branch == f"refs/heads/{branch_name}":
            return Path(current_path).resolve()
    if current_path and current_branch == f"refs/heads/{branch_name}":
        return Path(current_path).resolve()
    return None


def write_issue_plan_artifacts(worktree_path: str | Path, plan: dict[str, Any]) -> dict[str, str]:
    root = Path(worktree_path).resolve()
    artifacts = root / ".artifacts"
    artifacts.mkdir(parents=True, exist_ok=True)
    issue_number = (plan.get("source_issue") or {}).get("issue_number") or "local"
    plan_path = artifacts / f"github-issue-{issue_number}-plan.json"
    dev_path = artifacts / f"github-issue-{issue_number}-development.txt"
    verify_path = artifacts / f"github-issue-{issue_number}-verification.txt"
    plan_path.write_text(json.dumps(plan, indent=2) + "\n")
    stages = plan.get("stages") or []
    if len(stages) > 0:
        dev_path.write_text(str(stages[0].get("brief") or "").strip() + "\n")
    if len(stages) > 1:
        verify_path.write_text(str(stages[1].get("brief") or "").strip() + "\n")
    return {
        "plan_json": str(plan_path),
        "development_handoff": str(dev_path),
        "verification_handoff": str(verify_path),
    }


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
        created_at=str(payload.get("created_at") or payload.get("createdAt") or "").strip(),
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
        created_at=str(payload.get("createdAt") or "").strip(),
    )

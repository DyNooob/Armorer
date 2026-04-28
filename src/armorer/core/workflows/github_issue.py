from __future__ import annotations

from dataclasses import dataclass
import re
from typing import Literal


_SECTION_ALIASES: dict[str, tuple[str, ...]] = {
    "summary": ("summary", "context", "problem"),
    "success_criteria": ("success criteria", "success criteria / acceptance criteria", "acceptance criteria", "expected", "expected behavior"),
    "verification_steps": ("verification steps", "verification", "e2e verification", "how to test", "test", "testing", "verify"),
    "constraints": ("constraints", "guardrails", "privacy"),
    "manual_approval": ("manual approval", "approval", "merge approval"),
}

_INLINE_LABEL_ALIASES: dict[str, tuple[str, ...]] = {
    "summary": ("summary", "context", "problem", "what", "request"),
    "success_criteria": ("success criteria", "acceptance criteria", "expected", "expected behavior"),
    "verification_steps": ("verification steps", "how to test", "test", "verify", "testing"),
    "constraints": ("constraints", "guardrails", "privacy", "notes"),
    "manual_approval": ("manual approval", "approval", "merge approval"),
}


@dataclass(slots=True)
class GitHubIssueSpec:
    issue_number: int | None
    title: str
    summary: str
    success_criteria: list[str]
    verification_steps: list[str]
    constraints: list[str]
    manual_approval_required: bool


@dataclass(slots=True)
class GitHubVerificationOutcome:
    passed: bool
    evidence: list[str]
    failed_checks: list[str]
    recommendation: Literal["back_to_development", "await_manual_approval"]


def parse_github_issue_spec(*, title: str, body: str, issue_number: int | None = None) -> GitHubIssueSpec:
    normalized_body = str(body or "").strip()
    sections = _parse_markdown_sections(normalized_body)
    inline_sections = _parse_inline_sections(normalized_body)
    success_criteria = _extract_bullets(sections.get("success_criteria", "") or inline_sections.get("success_criteria", ""))
    verification_steps = _extract_bullets(sections.get("verification_steps", "") or inline_sections.get("verification_steps", ""))
    constraints = _extract_bullets(sections.get("constraints", "") or inline_sections.get("constraints", ""))
    summary = (
        sections.get("summary", "").strip()
        or inline_sections.get("summary", "").strip()
        or _fallback_summary(normalized_body)
    )
    if not success_criteria:
        success_criteria = _infer_success_criteria(normalized_body)
    if not verification_steps:
        verification_steps = _infer_verification_steps(normalized_body)
    manual_approval_required = _parse_manual_approval(sections.get("manual_approval", "") or inline_sections.get("manual_approval", ""))
    return GitHubIssueSpec(
        issue_number=issue_number,
        title=str(title or "").strip(),
        summary=summary,
        success_criteria=success_criteria,
        verification_steps=verification_steps,
        constraints=constraints,
        manual_approval_required=manual_approval_required,
    )


def build_development_brief(spec: GitHubIssueSpec) -> str:
    issue_ref = f"#{spec.issue_number}" if spec.issue_number is not None else "(untracked issue)"
    lines = [
        f"You are implementing GitHub issue {issue_ref}: {spec.title}",
        f"Summary: {spec.summary or 'No additional summary provided.'}",
        "",
        "You must stay in the development loop until every success criterion is satisfied with concrete evidence.",
        "Do not hand off to verification until the implementation is complete and local validation has run.",
    ]
    lines.extend(_render_list("Success criteria", spec.success_criteria))
    lines.extend(_render_list("Pre-handoff verification", spec.verification_steps))
    lines.extend(_render_list("Constraints", spec.constraints))
    lines.append("")
    lines.append("When ready for handoff, provide a concise implementation summary, validation run, and any setup notes the verifier needs.")
    return "\n".join(lines).strip()


def build_verification_brief(spec: GitHubIssueSpec) -> str:
    issue_ref = f"#{spec.issue_number}" if spec.issue_number is not None else "(untracked issue)"
    lines = [
        f"You are the independent verifier for GitHub issue {issue_ref}: {spec.title}",
        "You do not have development context and must verify the change end to end from the user-facing behavior.",
        "Start from a clean checkout, install and set up Armorer as needed, and validate the feature through the documented workflow.",
        "Do not trust the developer summary without reproducing the result yourself.",
    ]
    lines.extend(_render_list("Success criteria to prove", spec.success_criteria))
    lines.extend(_render_list("Required end-to-end verification steps", spec.verification_steps))
    lines.extend(_render_list("Constraints", spec.constraints))
    lines.append("")
    lines.append(
        "If any check fails or is incomplete, recommend back_to_development. "
        "Only recommend await_manual_approval when the issue is fully verified."
    )
    return "\n".join(lines).strip()


def decide_post_verification_stage(outcome: GitHubVerificationOutcome, *, manual_approval_required: bool) -> str:
    if not outcome.passed:
        return "back_to_development"
    if manual_approval_required:
        return "await_manual_approval"
    return outcome.recommendation


def _parse_markdown_sections(body: str) -> dict[str, str]:
    if not body:
        return {}

    sections: dict[str, list[str]] = {}
    current_key: str | None = None

    for raw_line in body.splitlines():
        header_key = _section_key_for_line(raw_line)
        if header_key is not None:
            current_key = header_key
            sections.setdefault(current_key, [])
            continue
        if current_key is not None:
            sections[current_key].append(raw_line)

    return {key: "\n".join(lines).strip() for key, lines in sections.items()}


def _section_key_for_line(line: str) -> str | None:
    match = re.match(r"^\s{0,3}#{1,6}\s+(.*?)\s*$", str(line or ""))
    if not match:
        return None
    normalized = re.sub(r"\s+", " ", match.group(1).strip().lower())
    for canonical, aliases in _SECTION_ALIASES.items():
        if normalized in aliases:
            return canonical
    return None


def _parse_inline_sections(body: str) -> dict[str, str]:
    sections: dict[str, list[str]] = {}
    current_key: str | None = None
    for raw_line in str(body or "").splitlines():
        stripped = raw_line.strip()
        inline_key, inline_value = _inline_label_for_line(stripped)
        if inline_key is not None:
            current_key = inline_key
            sections.setdefault(current_key, [])
            if inline_value:
                sections[current_key].append(inline_value)
            continue
        if current_key is not None and stripped:
            sections[current_key].append(stripped)
    return {key: "\n".join(lines).strip() for key, lines in sections.items()}


def _inline_label_for_line(line: str) -> tuple[str | None, str]:
    match = re.match(r"^\s*([A-Za-z][A-Za-z /_-]{1,40})\s*:\s*(.*)$", str(line or ""))
    if not match:
        return None, ""
    normalized = re.sub(r"\s+", " ", match.group(1).strip().lower())
    for canonical, aliases in _INLINE_LABEL_ALIASES.items():
        if normalized in aliases:
            return canonical, match.group(2).strip()
    return None, ""


def _extract_bullets(text: str) -> list[str]:
    bullets: list[str] = []
    for line in str(text or "").splitlines():
        match = re.match(r"^\s*[-*]\s+(.*\S)\s*$", line)
        if match:
            bullets.append(match.group(1).strip())
    if bullets:
        return bullets
    compact = [line.strip() for line in str(text or "").splitlines() if line.strip()]
    return compact


def _fallback_summary(body: str) -> str:
    lines: list[str] = []
    for line in str(body or "").splitlines():
        if _section_key_for_line(line) is not None:
            break
        inline_key, _ = _inline_label_for_line(line.strip())
        if inline_key is not None:
            break
        stripped = line.strip()
        if stripped:
            lines.append(stripped)
        if lines and not stripped:
            break
    return " ".join(lines).strip()


def _infer_success_criteria(body: str) -> list[str]:
    matches = re.findall(r"(?im)^\s*[-*]\s+(?:expected|should|must|result|behavior)\s*[:\-]?\s+(.*\S)\s*$", str(body or ""))
    return [item.strip() for item in matches]


def _infer_verification_steps(body: str) -> list[str]:
    matches = re.findall(r"(?im)^\s*[-*]\s+(?:test|verify|check|run)\s*[:\-]?\s+(.*\S)\s*$", str(body or ""))
    return [item.strip() for item in matches]


def _parse_manual_approval(text: str) -> bool:
    normalized = re.sub(r"\s+", " ", str(text or "").strip().lower())
    if not normalized:
        return True
    if any(token in normalized for token in ("no", "not required", "auto-merge", "automatic merge")):
        return False
    return True


def _render_list(title: str, items: list[str]) -> list[str]:
    if not items:
        return [f"{title}: none provided"]
    lines = [f"{title}:"]
    lines.extend(f"- {item}" for item in items)
    return lines

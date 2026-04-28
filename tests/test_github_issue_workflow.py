from armorer.core.workflows.github_issue import (
    GitHubVerificationOutcome,
    build_development_brief,
    build_verification_brief,
    decide_post_verification_stage,
    parse_github_issue_spec,
)


def test_parse_github_issue_spec_extracts_sections():
    spec = parse_github_issue_spec(
        issue_number=42,
        title="Add private GitHub issue workflow",
        body="""
## Summary
We need a private issue pipeline for Armorer.

## Success Criteria
- Agent can work an issue until the criteria are met.
- A separate verifier tests the feature end to end without development context.

## Verification Steps
- Install Armorer from a clean checkout.
- Configure the minimum setup needed to exercise the new feature.
- Verify the user-visible workflow works.

## Constraints
- Keep the repository private.
- Do not merge without human approval.

## Manual Approval
Required before merge.
""",
    )

    assert spec.issue_number == 42
    assert spec.summary == "We need a private issue pipeline for Armorer."
    assert spec.success_criteria == [
        "Agent can work an issue until the criteria are met.",
        "A separate verifier tests the feature end to end without development context.",
    ]
    assert spec.verification_steps[0] == "Install Armorer from a clean checkout."
    assert spec.constraints[-1] == "Do not merge without human approval."
    assert spec.manual_approval_required is True


def test_parse_github_issue_spec_defaults_manual_approval_to_required():
    spec = parse_github_issue_spec(
        title="Small change",
        body="""
Short introduction.

## Success Criteria
- Ship the fix.
""",
    )

    assert spec.summary == "Short introduction."
    assert spec.manual_approval_required is True


def test_parse_github_issue_spec_supports_simple_free_text_sections():
    spec = parse_github_issue_spec(
        issue_number=25,
        title="Simple issue",
        body="""
Add a new welcome line to the CLI.

Expected:
- Running `armorer` prints `Welcome`.
- Existing help still shows.

How to test:
- Run `armorer`.
- Confirm `Welcome` appears first.
""",
    )

    assert spec.summary == "Add a new welcome line to the CLI."
    assert spec.success_criteria == [
        "Running `armorer` prints `Welcome`.",
        "Existing help still shows.",
    ]
    assert spec.verification_steps == [
        "Run `armorer`.",
        "Confirm `Welcome` appears first.",
    ]


def test_build_briefs_include_private_verification_loop():
    spec = parse_github_issue_spec(
        issue_number=7,
        title="Add verifier handoff",
        body="""
## Summary
Add a clean verifier handoff.

## Success Criteria
- Developer loop runs until all criteria pass.

## Verification Steps
- Verify from a clean checkout.

## Constraints
- Keep all work private.
""",
    )

    development_brief = build_development_brief(spec)
    verification_brief = build_verification_brief(spec)

    assert "stay in the development loop" in development_brief.lower()
    assert "keep all work private" in development_brief.lower()
    assert "do not have development context" in verification_brief.lower()
    assert "clean checkout" in verification_brief.lower()


def test_decide_post_verification_stage_routes_failures_back_to_development():
    outcome = GitHubVerificationOutcome(
        passed=False,
        evidence=["Install failed"],
        failed_checks=["Could not complete setup"],
        recommendation="back_to_development",
    )

    assert decide_post_verification_stage(outcome, manual_approval_required=True) == "back_to_development"


def test_decide_post_verification_stage_waits_for_manual_approval_after_pass():
    outcome = GitHubVerificationOutcome(
        passed=True,
        evidence=["Fresh install succeeded", "Feature worked end to end"],
        failed_checks=[],
        recommendation="await_manual_approval",
    )

    assert decide_post_verification_stage(outcome, manual_approval_required=True) == "await_manual_approval"

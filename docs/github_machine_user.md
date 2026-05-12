# GitHub Machine User

Armorer uses a machine-user identity for commits that should appear as the
product rather than an individual developer.

## Recommended Identity

- GitHub username: `armorer-bot`
- Git display name: `Armorer`
- Commit email: GitHub noreply email for `armorer-bot`

The exact noreply email includes the account ID, so resolve it after the
account exists:

```bash
gh api users/armorer-bot --jq '"\(.id)+\(.login)@users.noreply.github.com"'
```

## Setup Steps

1. Create the GitHub account `armorer-bot`.
2. Set its profile display name to `Armorer`.
3. Add it to the `ArmorerLabs` organization or invite it directly to
   `ArmorerLabs/Armorer` with write access.
4. Enable 2FA and store credentials in the company password manager.
5. Configure each Armorer clone:

```bash
scripts/git/configure-armorer-identity.sh armorer-bot
```

6. Verify the local identity:

```bash
git config user.name
git config user.email
```

Expected output:

```text
Armorer
<github-id>+armorer-bot@users.noreply.github.com
```

## Operating Model

Developers can still write code normally, but commits intended for the main
Armorer history should be authored and committed as `Armorer`.

To preserve human accountability, include co-author trailers when a human or
agent did meaningful work:

```text
Co-authored-by: Cristian Leo <github-noreply-email>
Co-authored-by: Daniel Begimher <github-noreply-email>
```

Until branch protection is available for this private repository, this is a
convention enforced by local setup and review discipline. Once the repository is
public or the organization plan supports branch protection/rulesets, require PRs
and allow only the bot or merge automation to update `main`.

## Existing History

This setup only affects new commits. Existing commits keep their current
authors unless history is rewritten. Do not rewrite public history without a
deliberate migration plan.

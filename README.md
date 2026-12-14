# Croakwise

A self-hosted AI teammate for GitHub repos:

- **PR walkthroughs and reviews.** Every PR gets one walkthrough comment, a summary plus a table of what changed per file, updated in place on each push. Real problems get inline comments, and findings already posted aren't repeated.
- **Commands.** Anyone with write access can comment `/croak …` (or `@croakwise …`) on a PR or issue, or simply reply to one of its review comments ("@croakwise add tests for this", "@croakwise why does this fail?"). On a PR it pushes to the PR's branch. On an issue it opens a new branch and a PR.
- **CI auto-fix.** When a check fails on a PR from the same repo, it reads the logs, fixes the cause, and pushes to that PR's branch. It's limited to N attempts per PR per day, and it explains instead of pushing when a failure isn't caused by the code.
- **Issue triage.** It adds existing labels to new issues, links likely duplicates, and asks for missing reproduction details.

It ships as a GitHub App plus a small service (this repo, hosted on Orchard at `croakwise.sabhya.me`). The agents themselves are Claude Code, run by `anthropics/claude-code-action` **inside each repo's own GitHub Actions** with that repo's own `CLAUDE_CODE_OAUTH_TOKEN` secret. The service never sees your Claude token and never runs PR code.

## How a task flows

```
GitHub ──webhook──▶ Croakwise service ──workflow_dispatch(job id)──▶ repo's croakwise.yml run
                         ▲                                                   │
                         └──── OIDC: "I am run X of croakwise.yml on main" ──┘
                               ◀── task + token scoped to 1 repo & task ──
```

1. A webhook arrives. The service checks its HMAC signature, drops duplicate deliveries, and checks the account allowlist, the repo's settings, the author's permission, loops and rate limits. It then records a **job** whose prompt, tools, branch and permissions are all fixed at this point, and dispatches the repo's `croakwise.yml` workflow with only the random job id.
2. The run asks GitHub for an **OIDC token** and presents it to `/api/jobs/:id/start`. The service checks the signature and the issuer, that the audience is `croakwise`, and that the run is in the same repo. The run must also come from `.github/workflows/croakwise.yml` **on the default branch**, be started by `croakwise[bot]` via `workflow_dispatch`, and use a GitHub-hosted runner. Each job can be claimed by exactly one run.
3. The service returns the task and a **GitHub installation token limited to that one repo** with only that task's permissions. A review gets read-only access, triage gets issues, a command or auto-fix gets contents and PRs.
4. Claude Code works with an explicit tool allowlist. Reviews can only read, and they write their findings to two files. The run sends those files back, and the service validates and sanitizes them before posting one GitHub review plus the walkthrough comment. Reviews never hold a token that can write to GitHub.
5. The run reports back and revokes its token.

## Security

- **Webhooks:** HMAC-SHA256 checked in constant time, delivery-id dedupe, a 10 MB body cap, and processing in the background.
- **Who it acts for:** an allowlist of accounts, or `*` for everyone (the Marketplace setting), minus a blocklist. In open mode anyone can sign in to the dashboard but only sees and manages repos they admin. There is also a per-account hourly cap (`ACCOUNT_JOBS_PER_HOUR`, 60). Commands work for people with write, maintain or admin access, plus members of teams listed in the repo's settings (the app needs the read-only "Members" org permission for that check). Bots, including itself, can't trigger it. Its own pushes don't trigger new reviews.
- **Forks:** fork PRs get a review with no checkout of fork code and no project tooling, using a read-only token. Commands on fork PRs can't push. CI auto-fix ignores forks.
- **Untrusted text:** PR and issue content, comments and CI logs are framed as data in every prompt. Output is size-capped, @mentions are neutralised, HTML comments are stripped, and comment paths are validated.
- **Branches:** the agent never gets the default branch as a push target, and every prompt forbids force-pushes, history rewrites and workflow edits. Turn on a ruleset or branch protection for the default branch too; the dashboard flags repos without one.
- **Limits:** tasks per repo per hour, auto-fix attempts per PR per day, a 45-minute job timeout, and a 100-turn agent cap. Stale jobs expire.
- **Secrets:** the GitHub App is created through the manifest flow, so its private key and webhook secret go straight from GitHub to this server's database (mode 0600, on a private volume) and are never typed or pasted. Only `OWNER_LOGIN` can complete setup. Dashboard sign-in uses GitHub OAuth, and the user token is revoked right after reading the login. Sessions are HMAC-signed, HttpOnly, Secure and SameSite=Lax cookies with CSRF tokens on every form. A strict CSP and the other security headers are set on every response.
- **Supply chain:** third-party actions are pinned to commit SHAs, and the service has three runtime dependencies (hono, @hono/node-server, jose).
- **Audit log:** setup, sign-ins, settings changes, refused commands, rate-limit hits and every job start are recorded (90 days) and shown on the Activity page.

## Adding a repo

1. Install the app on the repo (Dashboard → *Install on more repos*). The owning account must be on the allowlist.
2. Add `.github/workflows/croakwise.yml` to the default branch. Get it from `https://croakwise.sabhya.me/workflow.yml`.
3. Add the Claude token: `claude setup-token`, then `gh secret set CLAUDE_CODE_OAUTH_TOKEN -R owner/repo`.
4. Protect the default branch.

Per-repo settings (features, model, limits, project instructions) live in the dashboard.

## Running

```bash
npm ci
npm test
PUBLIC_URL=https://croakwise.example.com OWNER_LOGIN=you DATA_DIR=./data npm start
```

| Env | Meaning |
|---|---|
| `PUBLIC_URL` | Public HTTPS origin (webhook, OAuth and OIDC callbacks) |
| `OWNER_LOGIN` | GitHub account that creates and administers the app |
| `ALLOWED_ACCOUNTS` | Initial account allowlist (comma-separated; editable in the dashboard) |
| `DATA_DIR` | Where the SQLite database lives (mount a persistent volume) |
| `APP_NAME` | Defaults to `Croakwise` (also sets the @mention) |
| `DEFAULT_MODEL` | Defaults to `claude-opus-5-5` |

First start: open `/setup` while signed in to GitHub as `OWNER_LOGIN` and click *Create GitHub App*.

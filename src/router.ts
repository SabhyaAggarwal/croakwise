import { randomBytes } from "node:crypto";
import { config, mention } from "./config.ts";
import {
  audit,
  countAccountJobsSince,
  countJobsSince,
  createJob,
  getCredentials,
  getRepo,
  removeRepo,
  setJobStatus,
  upsertRepo,
  type JobSpec,
  type RepoSettings,
} from "./db.ts";
import { canWrite, gh, GitHubError, repoPermission, serviceToken, teamMember } from "./github.ts";
import * as P from "./prompts.ts";
import { accountAllowed } from "./auth.ts";
import { postReviewing } from "./progress.ts";

type Ctx = { event: string; payload: any };

const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);

export function botLogin(): string {
  const c = getCredentials();
  return c ? `${c.slug}[bot]` : "";
}

// Write access to the repo, or membership in one of the repo's allowed teams.
async function mayCommand(token: string, repo: string, login: string, s: RepoSettings): Promise<{ ok: boolean; why: string }> {
  const perm = await repoPermission(token, repo, login);
  if (canWrite(perm)) return { ok: true, why: perm };
  for (const team of s.allowedTeams) {
    if (await teamMember(token, team, login)) return { ok: true, why: `team ${team}` };
  }
  return { ok: false, why: perm };
}

const isBot = (user: any) => user?.type === "Bot" || String(user?.login ?? "").endsWith("[bot]");

// Ways to call Croakwise: "@croakwise …" anywhere, or "/croak …" / "/croakwise …"
// at the start of a line (GitHub can't autocomplete an app's @name, a slash
// command is quicker to type).
export function mentions(body: string | null | undefined): boolean {
  if (!body) return false;
  const name = config.appName.toLowerCase();
  const at = new RegExp(`(^|[^\\w/])@${name}(?![\\w-])`, "i");
  const slash = new RegExp(`(^|\\n)\\s*/(croak|${name})(?![\\w-])`, "i");
  return at.test(body) || slash.test(body);
}

export async function handleEvent({ event, payload }: Ctx): Promise<string> {
  const repo: string | undefined = payload.repository?.full_name;
  const installationId: number | undefined = payload.installation?.id;

  const account = String(payload.installation?.account?.login ?? payload.repository?.owner?.login ?? "").toLowerCase();
  if (account && !accountAllowed(account)) {
    if (event === "installation" && payload.action === "created") audit("install from account not on allowlist", payload.sender?.login, account);
    return `ignored: account ${account} is not allowed`;
  }
  if (event === "installation" || event === "installation_repositories") {
    return syncInstallation(event, payload);
  }
  if (!repo || !installationId) return "ignored: no repo/installation";

  // Make sure we know the repo even if we missed the installation event.
  let entry = getRepo(repo);
  if (!entry || entry.installationId !== installationId) {
    upsertRepo(repo, installationId, entry?.settings);
    entry = getRepo(repo)!;
  }
  const settings = entry.settings;

  switch (event) {
    case "pull_request":
      return onPullRequest(repo, installationId, settings, payload);
    case "issue_comment":
      return onComment(repo, installationId, settings, payload, payload.comment, payload.issue, "issue_comment");
    case "pull_request_review_comment":
      return onComment(repo, installationId, settings, payload, payload.comment, payload.pull_request, "review_comment");
    case "pull_request_review":
      if (payload.action !== "submitted") return "ignored";
      return onComment(repo, installationId, settings, payload, payload.review, payload.pull_request, "review");
    case "issues":
      return onIssue(repo, installationId, settings, payload);
    case "workflow_run":
      return onWorkflowRun(repo, installationId, settings, payload);
    default:
      return `ignored event ${event}`;
  }
}

function syncInstallation(event: string, payload: any): string {
  const id: number = payload.installation.id;
  const owner = payload.installation.account?.login;
  if (event === "installation") {
    if (payload.action === "deleted") {
      for (const r of payload.repositories ?? []) removeRepo(r.full_name);
      audit("app uninstalled", payload.sender?.login, owner);
      return "uninstalled";
    }
    for (const r of payload.repositories ?? []) upsertRepo(r.full_name, id);
    audit(`installation ${payload.action}`, payload.sender?.login, owner);
    return "installation synced";
  }
  for (const r of payload.repositories_added ?? []) upsertRepo(r.full_name, id);
  for (const r of payload.repositories_removed ?? []) removeRepo(r.full_name);
  audit("repositories changed", payload.sender?.login, owner);
  return "repositories synced";
}

async function onPullRequest(repo: string, inst: number, s: RepoSettings, p: any): Promise<string> {
  if (!["opened", "synchronize", "ready_for_review", "reopened"].includes(p.action)) return "ignored action";
  if (!s.review) return "review disabled";
  const pr = p.pull_request;
  if (pr.draft && !s.reviewDrafts) return "draft";
  // Our own pushes (auto-fix, commands) shouldn't trigger yet another review.
  if (p.action === "synchronize" && p.sender?.login === botLogin()) return "own push";
  const trusted = pr.head?.repo?.full_name?.toLowerCase() === repo.toLowerCase();
  return enqueue(repo, inst, s, {
    kind: "review",
    number: pr.number,
    isPr: true,
    trusted,
    checkoutRef: trusted ? pr.head.ref : null,
    pushBranch: null,
    permissions: P.PERMISSIONS[trusted ? "review" : "review-untrusted"],
    allowedTools: P.reviewTools(trusted),
    model: s.model,
    prompt: P.reviewPrompt({ repo, number: pr.number, title: pr.title ?? "", trusted, settings: s, rereview: p.action === "synchronize" }),
    triggeredBy: p.sender?.login ?? "",
    headSha: pr.head?.sha,
  });
}

type Source = "issue_comment" | "review_comment" | "review" | "issue_body";

async function onComment(repo: string, inst: number, s: RepoSettings, p: any, comment: any, issue: any, source: Source): Promise<string> {
  if (p.action !== "created" && p.action !== "submitted") return "ignored action";
  if (!s.commands) return "commands disabled";
  // A reply in a thread Croakwise started counts as talking to it.
  const replyToBot = source === "review_comment" && comment?.in_reply_to_id ? await isBotComment(repo, inst, comment.in_reply_to_id) : false;
  if (!comment || (!mentions(comment.body) && !replyToBot)) return "no mention";
  if (isBot(comment.user)) return "bot comment";
  const author: string = comment.user.login;
  const token = await serviceToken(inst);
  const allowed = await mayCommand(token, repo, author, s);
  if (!allowed.ok) {
    audit("command refused (no write access or allowed team)", author, repo, `#${issue.number}`);
    await react(token, repo, source, comment, issue, "confused");
    return `refused: ${author} has ${allowed.why}`;
  }
  await react(token, repo, source, comment, issue, "eyes");

  const isPr = Boolean(issue.pull_request) || source === "review_comment" || source === "review";
  let canPush = false;
  let pushBranch: string | null = null;
  let checkoutRef: string | null = null;
  const defaultBranch: string = p.repository.default_branch;
  if (isPr) {
    const pr = source === "issue_comment" ? await gh(token, "GET", `/repos/${repo}/pulls/${issue.number}`) : issue;
    canPush = pr.head?.repo?.full_name?.toLowerCase() === repo.toLowerCase() && pr.state === "open";
    if (canPush) {
      pushBranch = pr.head.ref;
      checkoutRef = pr.head.ref;
    }
  } else {
    canPush = true;
    pushBranch = `${config.appName.toLowerCase()}/issue-${issue.number}-${randomBytes(2).toString("hex")}`;
    checkoutRef = defaultBranch;
  }
  if (pushBranch === defaultBranch) {
    canPush = false;
    pushBranch = null;
  }
  return enqueue(repo, inst, s, {
    kind: "command",
    number: issue.number,
    isPr,
    trusted: canPush,
    checkoutRef,
    pushBranch,
    permissions: P.PERMISSIONS[canPush ? "command-push" : "command-readonly"],
    allowedTools: P.commandTools({ isPr, canPush }),
    model: s.model,
    prompt: P.commandPrompt({
      repo,
      number: issue.number,
      isPr,
      title: issue.title ?? "",
      canPush,
      pushBranch,
      defaultBranch,
      author,
      comment: comment.body,
      settings: s,
    }),
    triggeredBy: author,
  });
}

async function onIssue(repo: string, inst: number, s: RepoSettings, p: any): Promise<string> {
  if (p.action !== "opened") return "ignored action";
  if (!s.triage) return "triage disabled";
  const issue = p.issue;
  if (isBot(issue.user)) return "bot issue";
  // An issue opened with an @mention is a command, not just triage.
  if (s.commands && mentions(issue.body)) {
    return onComment(repo, inst, s, { ...p, action: "created" }, issue, issue, "issue_body");
  }
  return enqueue(repo, inst, s, {
    kind: "triage",
    number: issue.number,
    isPr: false,
    trusted: false,
    checkoutRef: null,
    pushBranch: null,
    permissions: P.PERMISSIONS.triage,
    allowedTools: P.triageTools(),
    model: s.model,
    prompt: P.triagePrompt({ repo, number: issue.number, title: issue.title ?? "", body: issue.body ?? "", author: issue.user.login, settings: s }),
    triggeredBy: issue.user.login,
  });
}

async function onWorkflowRun(repo: string, inst: number, s: RepoSettings, p: any): Promise<string> {
  const run = p.workflow_run;
  if (p.action !== "completed" || run.conclusion !== "failure") return "ignored";
  if (!s.autofix) return "autofix disabled";
  if (String(run.path ?? "").endsWith(`/${config.workflowFile}`)) return "own workflow";
  if (run.head_repository?.full_name?.toLowerCase() !== repo.toLowerCase()) return "fork";
  const prRef = (run.pull_requests ?? [])[0];
  if (!prRef) return "not a PR run";
  const token = await serviceToken(inst);
  const pr = await gh(token, "GET", `/repos/${repo}/pulls/${prRef.number}`);
  if (pr.state !== "open" || pr.head.sha !== run.head_sha) return "stale run";
  if (pr.head.ref === p.repository.default_branch) return "default branch";
  // Only fix PRs opened by people with write access.
  if (pr.user.login !== botLogin() && !(await mayCommand(token, repo, pr.user.login, s)).ok) return "author lacks write";
  const attempts = countJobsSince(repo, Math.floor(Date.now() / 1000) - 86400, "autofix", pr.number);
  if (attempts >= s.autofixMaxAttempts) {
    audit("autofix limit reached", null, repo, `#${pr.number}`);
    return "attempt limit";
  }
  return enqueue(repo, inst, s, {
    kind: "autofix",
    number: pr.number,
    isPr: true,
    trusted: true,
    checkoutRef: pr.head.ref,
    pushBranch: pr.head.ref,
    permissions: P.PERMISSIONS.autofix,
    allowedTools: P.autofixTools(),
    model: s.model,
    prompt: P.autofixPrompt({
      repo,
      number: pr.number,
      branch: pr.head.ref,
      runId: run.id,
      workflowName: run.name,
      attempt: attempts + 1,
      maxAttempts: s.autofixMaxAttempts,
      settings: s,
    }),
    triggeredBy: run.actor?.login ?? "",
    headSha: run.head_sha,
  });
}

async function isBotComment(repo: string, inst: number, id: number): Promise<boolean> {
  try {
    const c = await gh(await serviceToken(inst), "GET", `/repos/${repo}/pulls/comments/${id}`);
    return c.user?.login === botLogin();
  } catch {
    return false;
  }
}

async function react(token: string, repo: string, source: Source, comment: any, issue: any, content: string) {
  const path = {
    issue_comment: `/repos/${repo}/issues/comments/${comment.id}/reactions`,
    review_comment: `/repos/${repo}/pulls/comments/${comment.id}/reactions`,
    issue_body: `/repos/${repo}/issues/${issue.number}/reactions`,
    review: null,
  }[source];
  if (!path) return;
  try {
    await gh(token, "POST", path, { content });
  } catch (e) {
    log("reaction failed", (e as Error).message);
  }
}

async function enqueue(repo: string, inst: number, s: RepoSettings, spec: JobSpec): Promise<string> {
  const hourAgo = Math.floor(Date.now() / 1000) - 3600;
  const perAccount = Number(process.env.ACCOUNT_JOBS_PER_HOUR ?? 60);
  if (countAccountJobsSince(repo.split("/")[0], hourAgo) >= perAccount) {
    audit("account rate limited", spec.triggeredBy, repo, `${spec.kind} #${spec.number}`);
    return "account rate limited";
  }
  if (countJobsSince(repo, hourAgo) >= s.maxJobsPerHour) {
    audit("rate limited", spec.triggeredBy, repo, `${spec.kind} #${spec.number}`);
    return "rate limited";
  }
  const job = createJob(repo, inst, spec);
  try {
    const token = await serviceToken(inst);
    const { default_branch } = await gh(token, "GET", `/repos/${repo}`);
    await gh(token, "POST", `/repos/${repo}/actions/workflows/${config.workflowFile}/dispatches`, {
      ref: default_branch,
      inputs: { job: job.id, kind: spec.kind, number: String(spec.number) },
    });
    setJobStatus(job.id, "dispatched");
    log("dispatched", repo, spec.kind, spec.number, job.id);
    if (spec.kind === "review") await postReviewing(job);
    return `dispatched ${spec.kind}`;
  } catch (e) {
    const msg =
      e instanceof GitHubError && e.status === 404
        ? `workflow .github/workflows/${config.workflowFile} not found on the default branch`
        : (e as Error).message;
    setJobStatus(job.id, "failed", msg.slice(0, 500));
    log("dispatch failed", repo, msg);
    return `dispatch failed: ${msg}`;
  }
}

import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import { config } from "./config.ts";
import { beginFinish, audit, claimJob, getJob, setJobStatus, type Job } from "./db.ts";
import { gh, installationToken, serviceToken } from "./github.ts";
import { botLogin } from "./router.ts";
import { REVIEW_FILE, WALKTHROUGH_FILE } from "./prompts.ts";
import { postReview } from "./review.ts";
import { clearReviewing } from "./progress.ts";

const ISSUER = "https://token.actions.githubusercontent.com";
const jwks = createRemoteJWKSet(new URL(`${ISSUER}/.well-known/jwks`));

type GitHubOidc = JWTPayload & {
  repository: string;
  repository_id: string;
  workflow_ref: string;
  event_name: string;
  ref: string;
  run_id: string;
  run_attempt: string;
  actor: string;
  runner_environment?: string;
};

export class BrokerError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// Verifies the run's OIDC token and that it belongs to this job: right repo,
// the Croakwise workflow file from the default branch, dispatched by our bot,
// on a GitHub-hosted runner.
export async function verifyRun(authHeader: string | undefined, job: Job, verifyOptions?: { jwks?: any; skipRepoLookup?: string }): Promise<GitHubOidc> {
  const token = authHeader?.match(/^Bearer (.+)$/i)?.[1];
  if (!token) throw new BrokerError(401, "missing bearer token");
  let claims: GitHubOidc;
  try {
    const { payload } = await jwtVerify(token, verifyOptions?.jwks ?? jwks, {
      issuer: ISSUER,
      audience: config.oidcAudience,
      maxTokenAge: config.maxOidcAgeSeconds,
      algorithms: ["RS256"],
    });
    claims = payload as GitHubOidc;
  } catch (e) {
    throw new BrokerError(401, `invalid OIDC token: ${(e as Error).message}`);
  }
  if (claims.repository?.toLowerCase() !== job.repo) throw new BrokerError(403, "token is for a different repository");
  if (claims.event_name !== "workflow_dispatch") throw new BrokerError(403, "run was not started by workflow_dispatch");
  if (claims.runner_environment && claims.runner_environment !== "github-hosted") throw new BrokerError(403, "self-hosted runners are not allowed");
  if (claims.actor !== botLogin()) throw new BrokerError(403, `run was started by ${claims.actor}, not ${botLogin()}`);

  const defaultBranch =
    verifyOptions?.skipRepoLookup ?? (await gh(await serviceToken(job.installationId), "GET", `/repos/${job.repo}`)).default_branch;
  const expected = `${job.repo}/.github/workflows/${config.workflowFile}@refs/heads/${defaultBranch}`.toLowerCase();
  if (claims.workflow_ref?.toLowerCase() !== expected) throw new BrokerError(403, `unexpected workflow_ref ${claims.workflow_ref}`);
  return claims;
}

export async function startJob(id: string, authHeader: string | undefined) {
  const job = getJob(id);
  if (!job) throw new BrokerError(404, "unknown job");
  const claims = await verifyRun(authHeader, job);
  if (!claimJob(job.id, Number(claims.run_id))) {
    audit("job claim refused", claims.actor, job.repo, `${job.kind} #${job.number} status=${job.status} run=${claims.run_id}`);
    throw new BrokerError(409, `job is ${job.status}, not waiting to start`);
  }
  const s = job.spec;
  const repoName = job.repo.split("/")[1];
  const t = await installationToken(job.installationId, { repositories: [repoName], permissions: s.permissions });
  audit("job started", s.triggeredBy, job.repo, `${job.kind} #${job.number} run=${claims.run_id}`);
  const bot = botLogin();
  const botUser = await gh(await serviceToken(job.installationId), "GET", `/users/${encodeURIComponent(bot)}`).catch(() => null);
  return {
    token: t.token,
    kind: s.kind,
    number: s.number,
    model: s.model,
    allowed_tools: s.allowedTools.join(","),
    prompt: s.prompt,
    checkout_ref: s.checkoutRef ?? "",
    push_branch: s.pushBranch ?? "",
    is_pr: s.isPr,
    trusted: s.trusted,
    walkthrough_file: s.kind === "review" ? WALKTHROUGH_FILE : "",
    review_file: s.kind === "review" ? REVIEW_FILE : "",
    // Install the project's dependencies only for code we trust (same-repo branches).
    install: s.trusted && s.kind !== "triage" ? "true" : "false",
    bot_login: bot,
    bot_id: botUser ? String(botUser.id) : "",
  };
}

export async function finishJob(
  id: string,
  authHeader: string | undefined,
  body: { outcome?: string; walkthrough?: string; review?: unknown },
) {
  const job = getJob(id);
  if (!job) throw new BrokerError(404, "unknown job");
  const claims = await verifyRun(authHeader, job);
  if (String(job.runId) !== String(claims.run_id)) throw new BrokerError(403, "run does not own this job");
  // Retries are expected (the runner retries on timeouts and lost responses),
  // so a report for a job that's already finished, or being finished, is a
  // success, not an error, and is never applied twice.
  if (job.status === "succeeded" || job.status === "finishing") return { ok: true, duplicate: true };
  if (job.status !== "running" || !beginFinish(job.id)) {
    const now = getJob(id)?.status;
    if (now === "succeeded" || now === "finishing") return { ok: true, duplicate: true };
    throw new BrokerError(409, `job is already ${now ?? job.status}`);
  }
  const outcome = String(body.outcome ?? "unknown");
  if (outcome !== "success") {
    setJobStatus(job.id, "failed", `agent step ${outcome}`);
    await clearReviewing(job);
    return { ok: true };
  }
  if (job.kind === "review") {
    try {
      const r = await postReview(job, typeof body.walkthrough === "string" ? body.walkthrough : undefined, body.review);
      setJobStatus(job.id, "succeeded", `${r.posted} inline, ${r.outsideDiff} outside diff`);
      await clearReviewing(job);
      return { ok: true, ...r };
    } catch (e) {
      setJobStatus(job.id, "failed", `posting review: ${(e as Error).message}`.slice(0, 500));
      await clearReviewing(job);
      throw new BrokerError(502, "could not post the review");
    }
  }
  setJobStatus(job.id, "succeeded");
  return { ok: true };
}

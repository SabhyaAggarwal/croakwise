import { config } from "./config.ts";
import { getJob, jobsWithStaleProgress, setJobSpec, type Job } from "./db.ts";
import { gh, GitHubError, serviceToken } from "./github.ts";
import { botLogin } from "./router.ts";

export const PROGRESS_MARKER = `<!-- ${config.appName.toLowerCase()}:reviewing -->`;
const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);

// Posts "reviewing…" on the PR (replacing any older one) and remembers its id.
export async function postReviewing(job: Job) {
  try {
    const token = await serviceToken(job.installationId);
    await deleteProgressComments(token, job.repo, job.number);
    const sha = job.spec.headSha ? ` \`${job.spec.headSha.slice(0, 7)}\`` : "";
    const c = await gh(token, "POST", `/repos/${job.repo}/issues/${job.number}/comments`, {
      body: `🐸 **${config.appName} is reviewing${sha}…** This comment disappears when the review is posted.\n${PROGRESS_MARKER}`,
    });
    const fresh = getJob(job.id);
    if (fresh) setJobSpec(job.id, { ...fresh.spec, progressCommentId: c.id });
  } catch (e) {
    log("progress comment failed", job.repo, (e as Error).message);
  }
}

async function deleteProgressComments(token: string, repo: string, number: number) {
  const bot = botLogin();
  const list: any[] = await gh(token, "GET", `/repos/${repo}/issues/${number}/comments?per_page=100`);
  for (const c of list) {
    if (c.user?.login === bot && String(c.body).includes(PROGRESS_MARKER)) {
      await gh(token, "DELETE", `/repos/${repo}/issues/comments/${c.id}`).catch(() => {});
    }
  }
}

export async function clearReviewing(job: Job) {
  const id = job.spec.progressCommentId;
  if (!id) return;
  try {
    const token = await serviceToken(job.installationId);
    await gh(token, "DELETE", `/repos/${job.repo}/issues/comments/${id}`);
  } catch (e) {
    if (!(e instanceof GitHubError && e.status === 404)) {
      log("progress delete failed", job.repo, (e as Error).message);
      return;
    }
  }
  const { progressCommentId, ...rest } = job.spec;
  setJobSpec(job.id, rest);
}

// Runs that were cancelled or died never report back; clean up after them.
export async function sweepReviewing() {
  for (const j of jobsWithStaleProgress()) await clearReviewing(j);
}

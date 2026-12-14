import { config } from "./config.ts";
import type { Job } from "./db.ts";
import { gh, GitHubError, serviceToken } from "./github.ts";
import { botLogin } from "./router.ts";

export const MARKER = `<!-- ${config.appName.toLowerCase()}:walkthrough -->`;
const MAX_COMMENTS = 25;
const MAX_BODY = 6000;

export type ReviewComment = { path: string; line: number; side?: "LEFT" | "RIGHT"; start_line?: number; body: string };

// Output of the agent is untrusted (it read untrusted PR content), so keep it
// from pinging people or teams and cap its size.
export function sanitize(text: string, max: number): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/(^|[^\w`])@([A-Za-z0-9][\w-]*(\/[\w.-]+)?)/g, "$1@​$2")
    .slice(0, max);
}

export function validateComments(input: unknown): ReviewComment[] {
  const list = (input as { comments?: unknown })?.comments;
  if (!Array.isArray(list)) return [];
  const out: ReviewComment[] = [];
  for (const c of list.slice(0, MAX_COMMENTS)) {
    if (!c || typeof c !== "object") continue;
    const { path, line, side, start_line, body } = c as Record<string, unknown>;
    if (typeof path !== "string" || !path || path.length > 500 || path.includes("..")) continue;
    if (!Number.isInteger(line) || (line as number) < 1) continue;
    if (typeof body !== "string" || !body.trim()) continue;
    const comment: ReviewComment = { path, line: line as number, side: side === "LEFT" ? "LEFT" : "RIGHT", body: sanitize(body, MAX_BODY) };
    if (Number.isInteger(start_line) && (start_line as number) >= 1 && (start_line as number) < (line as number)) {
      comment.start_line = start_line as number;
    }
    out.push(comment);
  }
  return out;
}

const key = (path: string, line: number | null, body: string) => `${path}:${line}:${body.replace(/\s+/g, " ").trim().slice(0, 80)}`;

export async function postReview(job: Job, walkthroughRaw: string | undefined, reviewRaw: unknown) {
  const token = await serviceToken(job.installationId);
  const { repo, number } = job;
  const bot = botLogin();
  const pr = await gh(token, "GET", `/repos/${repo}/pulls/${number}`);
  const commitId = job.spec.headSha ?? pr.head.sha;

  // Drop findings that are already posted.
  const existing: any[] = await gh(token, "GET", `/repos/${repo}/pulls/${number}/comments?per_page=100`);
  const seen = new Set(existing.filter((c) => c.user?.login === bot).map((c) => key(c.path, c.line ?? c.original_line, c.body)));
  const comments = validateComments(reviewRaw).filter((c) => !seen.has(key(c.path, c.line, c.body)));

  const failed: ReviewComment[] = [];
  const shortSha = commitId.slice(0, 7);
  if (!comments.length) {
    // Editing the walkthrough doesn't notify anyone, so always leave a visible review.
    await gh(token, "POST", `/repos/${repo}/pulls/${number}/reviews`, {
      commit_id: commitId,
      event: "COMMENT",
      body: `${config.appName} reviewed \`${shortSha}\`: no new issues. The walkthrough comment is updated.`,
    });
  } else {
    const toApi = (c: ReviewComment) => ({
      path: c.path,
      line: c.line,
      side: c.side,
      ...(c.start_line ? { start_line: c.start_line, start_side: c.side } : {}),
      body: c.body,
    });
    try {
      await gh(token, "POST", `/repos/${repo}/pulls/${number}/reviews`, {
        commit_id: commitId,
        event: "COMMENT",
        body: `${config.appName} reviewed \`${shortSha}\` and found ${comments.length} issue${comments.length === 1 ? "" : "s"}.`,
        comments: comments.map(toApi),
      });
    } catch (e) {
      if (!(e instanceof GitHubError) || e.status !== 422) throw e;
      // Usually one comment points at a line outside the diff: post the rest one by one.
      for (const c of comments) {
        try {
          await gh(token, "POST", `/repos/${repo}/pulls/${number}/comments`, { commit_id: commitId, ...toApi(c) });
        } catch {
          failed.push(c);
        }
      }
    }
  }

  if (walkthroughRaw?.trim() || failed.length) {
    let body = sanitize(walkthroughRaw?.trim() || `## ${config.appName} walkthrough`, 60000);
    if (failed.length) {
      body += `\n\n<details><summary>${failed.length} finding${failed.length === 1 ? "" : "s"} outside the diff</summary>\n\n`;
      body += failed.map((c) => `**\`${c.path}:${c.line}\`**\n\n${c.body}`).join("\n\n---\n\n");
      body += "\n\n</details>";
    }
    body += `\n\n<sub>Reviewed ${commitId.slice(0, 7)} by ${config.appName}. To ask for changes, reply to any of its comments or comment \`/croak <what you want>\`.</sub>\n${MARKER}`;
    await upsertWalkthrough(token, repo, number, bot, body);
  }
  return { posted: comments.length - failed.length, outsideDiff: failed.length };
}

async function upsertWalkthrough(token: string, repo: string, number: number, bot: string, body: string) {
  for (let page = 1; page <= 10; page++) {
    const list: any[] = await gh(token, "GET", `/repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`);
    const mine = list.find((c) => c.user?.login === bot && typeof c.body === "string" && c.body.includes(MARKER));
    if (mine) {
      await gh(token, "PATCH", `/repos/${repo}/issues/comments/${mine.id}`, { body });
      return;
    }
    if (list.length < 100) break;
  }
  await gh(token, "POST", `/repos/${repo}/issues/${number}/comments`, { body });
}

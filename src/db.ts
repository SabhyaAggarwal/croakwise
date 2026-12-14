import { DatabaseSync } from "node:sqlite";
import { mkdirSync, chmodSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { config } from "./config.ts";

export type RepoSettings = {
  review: boolean;
  reviewDrafts: boolean;
  commands: boolean;
  autofix: boolean;
  autofixMaxAttempts: number;
  triage: boolean;
  model: string;
  instructions: string;
  maxJobsPerHour: number;
  // "org/team-slug" entries whose members may use commands even without write access.
  allowedTeams: string[];
};

export const defaultSettings = (): RepoSettings => ({
  review: true,
  reviewDrafts: false,
  commands: true,
  autofix: true,
  autofixMaxAttempts: 2,
  triage: true,
  model: config.defaultModel,
  instructions: "",
  maxJobsPerHour: 40,
  allowedTeams: [],
});

export type AppCredentials = {
  appId: number;
  slug: string;
  clientId: string;
  clientSecret: string;
  pem: string;
  webhookSecret: string;
  ownerLogin: string;
};

export type JobKind = "review" | "command" | "autofix" | "triage";
export type JobStatus = "queued" | "dispatched" | "running" | "finishing" | "succeeded" | "failed" | "expired";

export type Job = {
  id: string;
  repo: string;
  installationId: number;
  kind: JobKind;
  number: number;
  status: JobStatus;
  spec: JobSpec;
  createdAt: number;
  runId: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  detail: string | null;
};

// Everything the workflow run needs; built when the job is queued so the
// run can't influence it.
export type JobSpec = {
  kind: JobKind;
  number: number;
  isPr: boolean;
  trusted: boolean; // head branch lives in this repo and trigger has write access
  checkoutRef: string | null; // branch to check out, null = default branch / none
  pushBranch: string | null; // branch the agent may push to
  permissions: Record<string, "read" | "write">;
  allowedTools: string[];
  model: string;
  prompt: string;
  triggeredBy: string;
  headSha?: string;
  // "Reviewing…" comment to delete when the job ends.
  progressCommentId?: number;
};

mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
const file = join(config.dataDir, "croakwise.db");
export const db = new DatabaseSync(file);
try {
  chmodSync(file, 0o600);
} catch {}

db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS repos (
    repo TEXT PRIMARY KEY,
    installation_id INTEGER NOT NULL,
    settings TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    repo TEXT NOT NULL,
    installation_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    number INTEGER NOT NULL,
    status TEXT NOT NULL,
    spec TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    run_id INTEGER,
    started_at INTEGER,
    finished_at INTEGER,
    detail TEXT
  );
  CREATE INDEX IF NOT EXISTS jobs_repo_created ON jobs (repo, created_at);
  CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, received_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS audit (
    at INTEGER NOT NULL, actor TEXT, action TEXT NOT NULL, repo TEXT, detail TEXT
  );
`);

const now = () => Math.floor(Date.now() / 1000);

export function kvGet(key: string): string | null {
  const row = db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function kvSet(key: string, value: string) {
  db.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

// A random secret generated on first boot, used to sign session cookies.
export function sessionSecret(): string {
  let s = kvGet("session_secret");
  if (!s) {
    s = randomBytes(32).toString("base64url");
    kvSet("session_secret", s);
  }
  return s;
}

export function getCredentials(): AppCredentials | null {
  const raw = kvGet("app_credentials");
  return raw ? (JSON.parse(raw) as AppCredentials) : null;
}

export function saveCredentials(c: AppCredentials) {
  kvSet("app_credentials", JSON.stringify(c));
}

export function getRepo(repo: string): { installationId: number; settings: RepoSettings } | null {
  const row = db.prepare("SELECT installation_id, settings FROM repos WHERE repo = ?").get(repo.toLowerCase()) as
    | { installation_id: number; settings: string }
    | undefined;
  if (!row) return null;
  return { installationId: row.installation_id, settings: { ...defaultSettings(), ...JSON.parse(row.settings) } };
}

export function upsertRepo(repo: string, installationId: number, settings?: RepoSettings) {
  const existing = getRepo(repo);
  const s = settings ?? existing?.settings ?? defaultSettings();
  db.prepare(
    `INSERT INTO repos (repo, installation_id, settings, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(repo) DO UPDATE SET installation_id = excluded.installation_id, settings = excluded.settings, updated_at = excluded.updated_at`,
  ).run(repo.toLowerCase(), installationId, JSON.stringify(s), now());
}

export function removeRepo(repo: string) {
  db.prepare("DELETE FROM repos WHERE repo = ?").run(repo.toLowerCase());
}

export function listRepos(): { repo: string; installationId: number; settings: RepoSettings }[] {
  const rows = db.prepare("SELECT repo, installation_id, settings FROM repos ORDER BY repo").all() as {
    repo: string;
    installation_id: number;
    settings: string;
  }[];
  return rows.map((r) => ({
    repo: r.repo,
    installationId: r.installation_id,
    settings: { ...defaultSettings(), ...JSON.parse(r.settings) },
  }));
}

// Returns false if this delivery was already processed (GitHub retries).
export function claimDelivery(id: string): boolean {
  const r = db.prepare("INSERT OR IGNORE INTO deliveries (id, received_at) VALUES (?, ?)").run(id, now());
  db.prepare("DELETE FROM deliveries WHERE received_at < ?").run(now() - 7 * 86400);
  return r.changes === 1;
}

function rowToJob(r: any): Job {
  return {
    id: r.id,
    repo: r.repo,
    installationId: r.installation_id,
    kind: r.kind,
    number: r.number,
    status: r.status,
    spec: JSON.parse(r.spec),
    createdAt: r.created_at,
    runId: r.run_id,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    detail: r.detail,
  };
}

export function createJob(repo: string, installationId: number, spec: JobSpec): Job {
  const id = randomBytes(16).toString("hex");
  db.prepare(
    `INSERT INTO jobs (id, repo, installation_id, kind, number, status, spec, created_at) VALUES (?, ?, ?, ?, ?, 'queued', ?, ?)`,
  ).run(id, repo.toLowerCase(), installationId, spec.kind, spec.number, JSON.stringify(spec), now());
  return getJob(id)!;
}

export function getJob(id: string): Job | null {
  const r = db.prepare("SELECT * FROM jobs WHERE id = ?").get(id);
  return r ? rowToJob(r) : null;
}

export function setJobStatus(id: string, status: JobStatus, detail?: string | null) {
  const finished = ["succeeded", "failed", "expired"].includes(status) ? now() : null;
  db.prepare("UPDATE jobs SET status = ?, detail = COALESCE(?, detail), finished_at = COALESCE(?, finished_at) WHERE id = ?").run(
    status,
    detail ?? null,
    finished,
    id,
  );
}

// Moves a running job to "finishing". Succeeds only once, so a retried
// /finish can't post the same review twice.
export function beginFinish(id: string): boolean {
  return db.prepare("UPDATE jobs SET status = 'finishing' WHERE id = ? AND status = 'running'").run(id).changes === 1;
}

// Binds a job to the workflow run that claimed it. Succeeds only once.
export function claimJob(id: string, runId: number): boolean {
  const r = db
    .prepare("UPDATE jobs SET status = 'running', run_id = ?, started_at = ? WHERE id = ? AND status = 'dispatched' AND run_id IS NULL")
    .run(runId, now(), id);
  return r.changes === 1;
}

export function setJobSpec(id: string, spec: JobSpec) {
  db.prepare("UPDATE jobs SET spec = ? WHERE id = ?").run(JSON.stringify(spec), id);
}

// Finished jobs whose progress comment is still up.
export function jobsWithStaleProgress(): Job[] {
  return (db.prepare("SELECT * FROM jobs WHERE status IN ('succeeded','failed','expired') AND spec LIKE '%progressCommentId%' ORDER BY created_at DESC LIMIT 50").all() as any[])
    .map(rowToJob)
    .filter((j) => j.spec.progressCommentId);
}

export function recentJobs(repo?: string, limit = 50): Job[] {
  const rows = repo
    ? db.prepare("SELECT * FROM jobs WHERE repo = ? ORDER BY created_at DESC LIMIT ?").all(repo.toLowerCase(), limit)
    : db.prepare("SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?").all(limit);
  return rows.map(rowToJob);
}

export function countJobsSince(repo: string, since: number, kind?: JobKind, number?: number): number {
  let sql = "SELECT COUNT(*) AS n FROM jobs WHERE repo = ? AND created_at >= ?";
  const args: (string | number)[] = [repo.toLowerCase(), since];
  if (kind) {
    sql += " AND kind = ?";
    args.push(kind);
  }
  if (number !== undefined) {
    sql += " AND number = ?";
    args.push(number);
  }
  return (db.prepare(sql).get(...args) as { n: number }).n;
}

// Jobs for every repo of one account (user or org) since a time.
export function countAccountJobsSince(account: string, since: number): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE repo LIKE ? AND created_at >= ?").get(`${account.toLowerCase()}/%`, since) as { n: number }).n;
}

export function expireStaleJobs() {
  db.prepare("UPDATE jobs SET status = 'expired', finished_at = ? WHERE status IN ('queued','dispatched') AND created_at < ?").run(
    now(),
    now() - config.jobTtlSeconds,
  );
  // A run that never reported back (cancelled, runner died).
  db.prepare("UPDATE jobs SET status = 'failed', detail = 'no report from run', finished_at = ? WHERE status IN ('running','finishing') AND started_at < ?").run(
    now(),
    now() - 3 * 3600,
  );
}

export function audit(action: string, actor: string | null, repo: string | null, detail?: string) {
  db.prepare("INSERT INTO audit (at, actor, action, repo, detail) VALUES (?, ?, ?, ?, ?)").run(now(), actor, action, repo, detail ?? null);
  db.prepare("DELETE FROM audit WHERE at < ?").run(now() - 90 * 86400);
}

export function recentAudit(limit = 100) {
  return db.prepare("SELECT * FROM audit ORDER BY at DESC LIMIT ?").all(limit) as {
    at: number;
    actor: string | null;
    action: string;
    repo: string | null;
    detail: string | null;
  }[];
}

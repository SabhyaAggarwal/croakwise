import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { SignJWT, generateKeyPair, exportJWK, createLocalJWKSet } from "jose";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "croakwise-test-"));
process.env.OWNER_LOGIN = "owner";
process.env.ALLOWED_ACCOUNTS = "owner,team-org";

const db = await import("../src/db.ts");
const gh = await import("../src/github.ts");
const router = await import("../src/router.ts");
const review = await import("../src/review.ts");
const broker = await import("../src/broker.ts");

// ---- fake GitHub API ----
type Call = { method: string; url: string; body: any };
let calls: Call[] = [];
let permissions: Record<string, string> = {};
let prs: Record<number, any> = {};
const realFetch = globalThis.fetch;
before(() => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  db.saveCredentials({ appId: 1, slug: "croakwise", clientId: "c", clientSecret: "s", pem: privateKey as unknown as string, webhookSecret: "whsec", ownerLogin: "owner" });
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, body });
    const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status });
    let m: RegExpMatchArray | null;
    if ((m = url.match(/access_tokens$/))) return json({ token: "ghs_test", expires_at: new Date(Date.now() + 3600e3).toISOString() }, 201);
    if ((m = url.match(/collaborators\/([^/]+)\/permission$/))) return json({ permission: permissions[decodeURIComponent(m[1])] ?? "read", role_name: permissions[decodeURIComponent(m[1])] ?? "read" });
    if (url.endsWith("/dispatches")) return new Response(null, { status: 204 });
    if (url.match(/\/reactions$/)) return json({}, 201);
    if ((m = url.match(/\/pulls\/(\d+)$/))) return json(prs[Number(m[1])]);
    if (url.match(/\/repos\/[^/]+\/[^/]+$/)) return json({ default_branch: "main" });
    return json({ message: "not mocked " + url }, 404);
  }) as typeof fetch;
});

const repo = { full_name: "Owner/App", default_branch: "main", owner: { login: "Owner" } };
const base = { repository: repo, installation: { id: 7 } };
const jobsFor = (kind: string) => db.recentJobs("owner/app", 100).filter((j) => j.kind === kind);

test("webhook signatures", () => {
  const body = '{"a":1}';
  const sig = "sha256=" + createHmac("sha256", "whsec").update(body).digest("hex");
  assert.equal(gh.verifySignature("whsec", body, sig), true);
  assert.equal(gh.verifySignature("whsec", body + " ", sig), false);
  assert.equal(gh.verifySignature("other", body, sig), false);
  assert.equal(gh.verifySignature("whsec", body, undefined), false);
  assert.equal(gh.verifySignature("whsec", body, "sha1=abc"), false);
});

test("mention detection", () => {
  assert.ok(router.mentions("@croakwise fix this"));
  assert.ok(router.mentions("hey @Croakwise, please"));
  assert.ok(!router.mentions("email me at a@croakwise.dev"));
  assert.ok(!router.mentions("@croakwise-fan hi"));
  assert.ok(!router.mentions("see https://x.com/@croakwise"));
  assert.ok(!router.mentions(null));
});

test("same-repo PR gets a trusted, read-only review", async () => {
  calls = [];
  const r = await router.handleEvent({
    event: "pull_request",
    payload: { ...base, action: "opened", sender: { login: "dev" }, pull_request: { number: 5, title: "t", draft: false, head: { ref: "feat", sha: "abc", repo: { full_name: "Owner/App" } } } },
  });
  assert.equal(r, "dispatched review");
  const job = jobsFor("review")[0];
  assert.equal(job.spec.trusted, true);
  assert.equal(job.spec.checkoutRef, "feat");
  assert.equal(job.spec.permissions.pull_requests, "read");
  assert.equal(job.spec.permissions.contents, "read");
  assert.equal(job.status, "dispatched");
  const d = calls.find((c) => c.url.endsWith("/dispatches"))!;
  assert.deepEqual(d.body.inputs, { job: job.id, kind: "review", number: "5" });
  assert.equal(d.body.ref, "main");
});

test("fork PR review never checks out fork code", async () => {
  await router.handleEvent({
    event: "pull_request",
    payload: { ...base, action: "opened", sender: { login: "x" }, pull_request: { number: 6, title: "t", draft: false, head: { ref: "main", sha: "f", repo: { full_name: "evil/App" } } } },
  });
  const job = jobsFor("review").find((j) => j.number === 6)!;
  assert.equal(job.spec.trusted, false);
  assert.equal(job.spec.checkoutRef, null);
  assert.ok(!job.spec.allowedTools.some((t) => t === "Read" || t.startsWith("Bash(pnpm")));
});

test("drafts and the bot's own pushes are skipped", async () => {
  const pr = { number: 8, title: "t", draft: true, head: { ref: "b", sha: "s", repo: { full_name: "Owner/App" } } };
  assert.equal(await router.handleEvent({ event: "pull_request", payload: { ...base, action: "opened", sender: { login: "d" }, pull_request: pr } }), "draft");
  assert.equal(
    await router.handleEvent({ event: "pull_request", payload: { ...base, action: "synchronize", sender: { login: "croakwise[bot]" }, pull_request: { ...pr, draft: false } } }),
    "own push",
  );
});

test("commands need write access", async () => {
  permissions = { reader: "read", writer: "write" };
  const issue = { number: 9, title: "Bug", user: { login: "x" } };
  const refused = await router.handleEvent({
    event: "issue_comment",
    payload: { ...base, action: "created", issue, comment: { id: 1, body: "@croakwise fix", user: { login: "reader", type: "User" } } },
  });
  assert.match(refused, /^refused/);
  const ok = await router.handleEvent({
    event: "issue_comment",
    payload: { ...base, action: "created", issue, comment: { id: 2, body: "@croakwise fix", user: { login: "writer", type: "User" } } },
  });
  assert.equal(ok, "dispatched command");
  const job = jobsFor("command").find((j) => j.number === 9)!;
  assert.match(job.spec.pushBranch!, /^croakwise\/issue-9-/);
  assert.equal(job.spec.checkoutRef, "main");
  assert.ok(job.spec.prompt.includes("<untrusted_request>"));
  assert.ok(calls.some((c) => c.url.endsWith("/issues/comments/2/reactions") && c.body.content === "eyes"));
});

test("bot comments and comments without a mention are ignored", async () => {
  const issue = { number: 10, title: "t", user: { login: "x" } };
  assert.equal(
    await router.handleEvent({ event: "issue_comment", payload: { ...base, action: "created", issue, comment: { id: 3, body: "@croakwise hi", user: { login: "croakwise[bot]", type: "Bot" } } } }),
    "bot comment",
  );
  assert.equal(
    await router.handleEvent({ event: "issue_comment", payload: { ...base, action: "created", issue, comment: { id: 4, body: "nice", user: { login: "writer", type: "User" } } } }),
    "no mention",
  );
});

test("command on a fork PR can't push", async () => {
  permissions = { writer: "write" };
  prs[11] = { number: 11, state: "open", head: { ref: "main", repo: { full_name: "evil/App" } } };
  await router.handleEvent({
    event: "issue_comment",
    payload: { ...base, action: "created", issue: { number: 11, title: "t", pull_request: {} }, comment: { id: 5, body: "@croakwise fix", user: { login: "writer", type: "User" } } },
  });
  const job = jobsFor("command").find((j) => j.number === 11)!;
  assert.equal(job.spec.pushBranch, null);
  assert.equal(job.spec.permissions.contents, "read");
  assert.ok(!job.spec.allowedTools.some((t) => t.startsWith("Bash(git push")));
});

test("command on a same-repo PR pushes to the PR branch, never the default branch", async () => {
  prs[12] = { number: 12, state: "open", head: { ref: "feature", repo: { full_name: "Owner/App" } } };
  prs[13] = { number: 13, state: "open", head: { ref: "main", repo: { full_name: "Owner/App" } } };
  for (const n of [12, 13]) {
    await router.handleEvent({
      event: "issue_comment",
      payload: { ...base, action: "created", issue: { number: n, title: "t", pull_request: {} }, comment: { id: 100 + n, body: "@croakwise go", user: { login: "writer", type: "User" } } },
    });
  }
  assert.equal(jobsFor("command").find((j) => j.number === 12)!.spec.pushBranch, "feature");
  assert.equal(jobsFor("command").find((j) => j.number === 13)!.spec.pushBranch, null);
});

test("auto-fix only for same-repo PRs, with an attempt limit", async () => {
  permissions = { dev: "write" };
  prs[20] = { number: 20, state: "open", user: { login: "dev" }, head: { ref: "fix-me", sha: "h1", repo: { full_name: "Owner/App" } } };
  const run = (over: any = {}) => ({
    ...base,
    action: "completed",
    workflow_run: { id: 99, name: "CI", path: ".github/workflows/ci.yml", conclusion: "failure", head_sha: "h1", head_repository: { full_name: "Owner/App" }, pull_requests: [{ number: 20 }], actor: { login: "dev" }, ...over },
  });
  assert.equal(await router.handleEvent({ event: "workflow_run", payload: run({ path: ".github/workflows/croakwise.yml" }) }), "own workflow");
  assert.equal(await router.handleEvent({ event: "workflow_run", payload: run({ head_repository: { full_name: "evil/App" } }) }), "fork");
  assert.equal(await router.handleEvent({ event: "workflow_run", payload: run({ conclusion: "success" }) }), "ignored");
  assert.equal(await router.handleEvent({ event: "workflow_run", payload: run() }), "dispatched autofix");
  assert.equal(await router.handleEvent({ event: "workflow_run", payload: run() }), "dispatched autofix");
  assert.equal(await router.handleEvent({ event: "workflow_run", payload: run() }), "attempt limit");
});

test("events from accounts not on the allowlist are ignored", async () => {
  const r = await router.handleEvent({
    event: "issues",
    payload: { repository: { full_name: "stranger/x", owner: { login: "stranger" } }, installation: { id: 8 }, action: "opened", issue: { number: 1, user: { login: "a" } } },
  });
  assert.match(r, /not allowed/);
  assert.equal(db.getRepo("stranger/x"), null);
});

test("review output is validated and can't ping people", () => {
  const c = review.validateComments({
    comments: [
      { path: "a.ts", line: 3, body: "ping @org/team and @someone" },
      { path: "../etc/passwd", line: 1, body: "x" },
      { path: "b.ts", line: 0, body: "x" },
      { path: "c.ts", line: 2, body: "" },
      { path: "d.ts", line: 5, start_line: 9, body: "bad range" },
    ],
  });
  assert.equal(c.length, 2);
  assert.ok(!/@org\/team/.test(c[0].body) && !/(^|\s)@someone/.test(c[0].body));
  assert.equal(c[1].start_line, undefined);
  assert.equal(review.validateComments("nope").length, 0);
  assert.ok(!review.sanitize(`x ${review.MARKER}`, 100).includes(review.MARKER));
});

test("OIDC: only the bot-dispatched workflow from the default branch can claim a job", async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: "k", alg: "RS256" }] });
  const job = db.createJob("owner/app", 7, { kind: "review", number: 1, isPr: true, trusted: true, checkoutRef: null, pushBranch: null, permissions: {}, allowedTools: [], model: "m", prompt: "p", triggeredBy: "x" });
  const good = {
    repository: "Owner/App",
    repository_id: "1",
    workflow_ref: "Owner/App/.github/workflows/croakwise.yml@refs/heads/main",
    event_name: "workflow_dispatch",
    ref: "refs/heads/main",
    run_id: "555",
    run_attempt: "1",
    actor: "croakwise[bot]",
    runner_environment: "github-hosted",
  };
  const sign = (claims: any, aud = "croakwise", iss = "https://token.actions.githubusercontent.com") =>
    new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k" }).setIssuer(iss).setAudience(aud).setIssuedAt().setExpirationTime("5m").sign(privateKey);
  const opts = { jwks, skipRepoLookup: "main" };
  const verify = async (claims: any, aud?: string, iss?: string) => broker.verifyRun(`Bearer ${await sign(claims, aud, iss)}`, job, opts);

  assert.equal((await verify(good)).run_id, "555");
  const bad: [string, any, string?, string?][] = [
    ["other repo", { ...good, repository: "Owner/Other" }],
    ["workflow from a PR branch", { ...good, workflow_ref: "Owner/App/.github/workflows/croakwise.yml@refs/heads/evil" }],
    ["different workflow file", { ...good, workflow_ref: "Owner/App/.github/workflows/x.yml@refs/heads/main" }],
    ["started by a human", { ...good, actor: "mallory" }],
    ["pull_request event", { ...good, event_name: "pull_request" }],
    ["self-hosted runner", { ...good, runner_environment: "self-hosted" }],
    ["wrong audience", good, "sts.amazonaws.com"],
    ["wrong issuer", good, undefined, "https://evil.example"],
  ];
  for (const [name, claims, aud, iss] of bad) {
    await assert.rejects(verify(claims, aud, iss), broker.BrokerError, name);
  }
  await assert.rejects(broker.verifyRun(undefined, job, opts), broker.BrokerError);
  await assert.rejects(broker.verifyRun("Bearer not.a.jwt", job, opts), broker.BrokerError);
});

test("a job can be claimed by exactly one run", () => {
  const job = db.createJob("owner/app", 7, { kind: "triage", number: 2, isPr: false, trusted: false, checkoutRef: null, pushBranch: null, permissions: {}, allowedTools: [], model: "m", prompt: "p", triggeredBy: "x" });
  assert.equal(db.claimJob(job.id, 1), false, "not dispatched yet");
  db.setJobStatus(job.id, "dispatched");
  assert.equal(db.claimJob(job.id, 1), true);
  assert.equal(db.claimJob(job.id, 2), false);
});

test("rate limit per repo", async () => {
  db.upsertRepo("owner/app", 7, { ...db.defaultSettings(), maxJobsPerHour: 1 });
  const r = await router.handleEvent({ event: "issues", payload: { ...base, action: "opened", issue: { number: 30, title: "t", body: "b", user: { login: "u" } } } });
  assert.equal(r, "rate limited");
  globalThis.fetch = realFetch;
});

test("members of an allowed team can use commands without write access", async () => {
  const saved = globalThis.fetch;
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = String(input);
    if (url.includes("/orgs/owner/teams/developers/memberships/teammate")) return new Response(JSON.stringify({ state: "active" }), { status: 200 });
    if (url.includes("/teams/")) return new Response("{}", { status: 404 });
    if (url.match(/collaborators\/[^/]+\/permission$/)) return new Response(JSON.stringify({ permission: "read", role_name: "read" }), { status: 200 });
    if (url.endsWith("/access_tokens")) return new Response(JSON.stringify({ token: "t", expires_at: new Date(Date.now() + 3600e3).toISOString() }), { status: 201 });
    if (url.endsWith("/dispatches")) return new Response(null, { status: 204 });
    if (url.endsWith("/reactions")) return new Response("{}", { status: 201 });
    return new Response(JSON.stringify({ default_branch: "main" }), { status: 200 });
  }) as typeof fetch;
  db.upsertRepo("owner/app", 7, { ...db.defaultSettings(), allowedTeams: ["owner/developers"] });
  const issue = { number: 40, title: "t", user: { login: "x" } };
  const ok = await router.handleEvent({ event: "issue_comment", payload: { ...base, action: "created", issue, comment: { id: 41, body: "@croakwise do it", user: { login: "teammate", type: "User" } } } });
  assert.equal(ok, "dispatched command");
  const no = await router.handleEvent({ event: "issue_comment", payload: { ...base, action: "created", issue, comment: { id: 42, body: "@croakwise do it", user: { login: "outsider", type: "User" } } } });
  assert.match(no, /^refused/);
  globalThis.fetch = saved;
});

test("a review posts a 'reviewing' comment, and it's deleted when the job ends", async () => {
  const progress = await import("../src/progress.ts");
  const saved = globalThis.fetch;
  const seen: { method: string; url: string; body?: any }[] = [];
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    seen.push({ method, url, body: init.body ? JSON.parse(init.body) : undefined });
    if (url.endsWith("/access_tokens")) return new Response(JSON.stringify({ token: "t", expires_at: new Date(Date.now() + 3600e3).toISOString() }), { status: 201 });
    if (url.includes("/issues/50/comments") && method === "GET") return new Response(JSON.stringify([{ id: 7, user: { login: "croakwise[bot]" }, body: `old ${progress.PROGRESS_MARKER}` }]), { status: 200 });
    if (url.includes("/issues/50/comments") && method === "POST") return new Response(JSON.stringify({ id: 8 }), { status: 201 });
    if (method === "DELETE") return new Response(null, { status: 204 });
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const job = db.createJob("owner/app", 7, { kind: "review", number: 50, isPr: true, trusted: true, checkoutRef: null, pushBranch: null, permissions: {}, allowedTools: [], model: "m", prompt: "p", triggeredBy: "x", headSha: "abcdef1234" });
  await progress.postReviewing(job);
  assert.ok(seen.some((c) => c.method === "DELETE" && c.url.endsWith("/issues/comments/7")), "older reviewing comment removed");
  assert.match(seen.find((c) => c.method === "POST")!.body.body, /reviewing `abcdef1`/);
  assert.equal(db.getJob(job.id)!.spec.progressCommentId, 8);
  db.setJobStatus(job.id, "expired");
  await progress.sweepReviewing();
  assert.ok(seen.some((c) => c.method === "DELETE" && c.url.endsWith("/issues/comments/8")));
  assert.equal(db.getJob(job.id)!.spec.progressCommentId, undefined);
  globalThis.fetch = saved;
});

test("slash commands also call Croakwise", () => {
  assert.ok(router.mentions("/croak fix the lint errors"));
  assert.ok(router.mentions("thanks!\n/croakwise add a test"));
  assert.ok(router.mentions("  /Croak why does this fail?"));
  assert.ok(!router.mentions("see a/croak/b"));
  assert.ok(!router.mentions("/croaky"));
  assert.ok(!router.mentions("use /croak in the middle of a sentence"));
});

test("replying to a Croakwise review comment counts as a command", async () => {
  const saved = globalThis.fetch;
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = String(input);
    if (url.endsWith("/pulls/comments/500")) return new Response(JSON.stringify({ id: 500, user: { login: "croakwise[bot]" } }), { status: 200 });
    if (url.endsWith("/pulls/comments/501")) return new Response(JSON.stringify({ id: 501, user: { login: "someone" } }), { status: 200 });
    if (url.match(/collaborators\/[^/]+\/permission$/)) return new Response(JSON.stringify({ permission: "write", role_name: "write" }), { status: 200 });
    if (url.endsWith("/access_tokens")) return new Response(JSON.stringify({ token: "t", expires_at: new Date(Date.now() + 3600e3).toISOString() }), { status: 201 });
    if (url.endsWith("/dispatches")) return new Response(null, { status: 204 });
    if (url.endsWith("/reactions")) return new Response("{}", { status: 201 });
    return new Response(JSON.stringify({ default_branch: "main" }), { status: 200 });
  }) as typeof fetch;
  db.upsertRepo("owner/app", 7, db.defaultSettings());
  const pull = { number: 60, title: "t", state: "open", head: { ref: "feat", repo: { full_name: "Owner/App" } } };
  const reply = (to: number) => ({ ...base, action: "created", pull_request: pull, comment: { id: 900 + to, body: "good catch, please fix it", in_reply_to_id: to, user: { login: "dev", type: "User" } } });
  assert.equal(await router.handleEvent({ event: "pull_request_review_comment", payload: reply(500) }), "dispatched command");
  assert.equal(await router.handleEvent({ event: "pull_request_review_comment", payload: reply(501) }), "no mention");
  globalThis.fetch = saved;
});

test("open-to-all mode, blocklist and per-account cap", async () => {
  const auth = await import("../src/auth.ts");
  auth.setAllowedAccounts(["*"]);
  auth.setBlockedAccounts(["spammer"]);
  assert.equal(auth.accountAllowed("random-org"), true);
  assert.equal(auth.accountAllowed("Spammer"), false);
  const r = await router.handleEvent({ event: "issues", payload: { repository: { full_name: "spammer/x", owner: { login: "spammer" } }, installation: { id: 9 }, action: "opened", issue: { number: 1, user: { login: "a" } } } });
  assert.match(r, /not allowed/);
  auth.setAllowedAccounts(["owner", "team-org"]);
  auth.setBlockedAccounts([]);
  assert.equal(auth.accountAllowed("random-org"), false);
});

test("a repeated /finish is a no-op success, never posted twice", async () => {
  const db = await import("../src/db.ts");
  const job = db.createJob("owner/app", 7, { kind: "triage", number: 77, isPr: false, trusted: false, checkoutRef: null, pushBranch: null, permissions: {}, allowedTools: [], model: "m", prompt: "p", triggeredBy: "x" });
  db.setJobStatus(job.id, "dispatched");
  assert.equal(db.claimJob(job.id, 42), true);
  assert.equal(db.beginFinish(job.id), true);
  assert.equal(db.beginFinish(job.id), false, "only one /finish may proceed");
  assert.equal(db.getJob(job.id)!.status, "finishing");
});

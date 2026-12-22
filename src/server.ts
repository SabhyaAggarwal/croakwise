import { readFileSync } from "node:fs";
import { serve } from "@hono/node-server";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { config } from "./config.ts";
import {
  audit,
  claimDelivery,
  defaultSettings,
  expireStaleJobs,
  getCredentials,
  getRepo,
  listRepos,
  recentAudit,
  recentJobs,
  saveCredentials,
  upsertRepo,
  type RepoSettings,
} from "./db.ts";
import {
  allowedAccounts,
  blockedAccounts,
  openToAll,
  setBlockedAccounts,
  checkCsrf,
  checkState,
  csrfToken,
  dashboardUsers,
  endSession,
  getSession,
  isOwner,
  makeState,
  setAllowedAccounts,
  setDashboardUsers,
  startSession,
  type Session,
} from "./auth.ts";
import { gh, GitHubError, repoPermission, serviceToken, verifySignature } from "./github.ts";
import { handleEvent } from "./router.ts";
import { BrokerError, finishJob, startJob } from "./broker.ts";
import * as V from "./views.ts";
import { sweepReviewing } from "./progress.ts";
import { redeliverFailed } from "./redeliver.ts";

const app = new Hono();
const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);

app.use("*", async (c, next) => {
  await next();
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "same-origin");
  c.header("X-Frame-Options", "DENY");
  c.header(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self' https://github.com; frame-ancestors 'none'; base-uri 'none'",
  );
  if (config.publicUrl.startsWith("https://")) c.header("Strict-Transport-Security", "max-age=31536000");
});

app.get("/healthz", (c) => c.text("ok"));

// ---------- Marketplace plan events ----------
// Both plans are free and nothing depends on them, so these are only logged.
app.post("/marketplace-webhook", bodyLimit({ maxSize: 1024 * 1024 }), async (c) => {
  try {
    const p = (await c.req.json()) as any;
    console.log(new Date().toISOString(), "marketplace", p?.action ?? "?", p?.marketplace_purchase?.account?.login ?? "", p?.marketplace_purchase?.plan?.name ?? "");
  } catch {}
  return c.text("ok", 200);
});

// ---------- GitHub webhooks ----------
app.post("/webhook", bodyLimit({ maxSize: 10 * 1024 * 1024 }), async (c) => {
  const creds = getCredentials();
  if (!creds) return c.text("not set up", 503);
  const body = await c.req.text();
  if (!verifySignature(creds.webhookSecret, body, c.req.header("x-hub-signature-256"))) return c.text("bad signature", 401);
  const delivery = c.req.header("x-github-delivery") ?? "";
  const event = c.req.header("x-github-event") ?? "";
  if (!delivery || !claimDelivery(delivery)) return c.text("duplicate", 200);
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return c.text("bad json", 400);
  }
  // Answer GitHub right away; the work happens in the background.
  handleEvent({ event, payload })
    .then((r) => log("event", event, (payload as any)?.action ?? "", (payload as any)?.repository?.full_name ?? "", "->", r))
    .catch((e) => log("event failed", event, (e as Error).stack));
  return c.text("accepted", 202);
});

// ---------- Token broker for workflow runs ----------
const brokerError = (c: Context, e: unknown) => {
  if (e instanceof BrokerError) {
    log("broker refused", c.req.path, e.status, e.message);
    return c.json({ error: e.message }, e.status as 400);
  }
  log("broker failed", c.req.path, (e as Error).stack);
  return c.json({ error: "internal error" }, 500);
};

app.post("/api/jobs/:id/start", bodyLimit({ maxSize: 4096 }), async (c) => {
  try {
    return c.json(await startJob(c.req.param("id"), c.req.header("authorization")));
  } catch (e) {
    return brokerError(c, e);
  }
});

app.post("/api/jobs/:id/finish", bodyLimit({ maxSize: 2 * 1024 * 1024 }), async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    return c.json(await finishJob(c.req.param("id"), c.req.header("authorization"), body));
  } catch (e) {
    return brokerError(c, e);
  }
});

// ---------- Workflow file for repos ----------
app.get("/workflow.yml", (c) => {
  const creds = getCredentials();
  const yml = readFileSync(new URL("../templates/workflow.yml", import.meta.url), "utf8")
    .replaceAll("{{APP_NAME}}", config.appName)
    .replaceAll("{{SLUG}}", creds?.slug ?? config.appName.toLowerCase())
    .replaceAll("{{PUBLIC_URL}}", config.publicUrl)
    .replaceAll("{{AUDIENCE}}", config.oidcAudience);
  c.header("Content-Disposition", `inline; filename="${config.workflowFile}"`);
  return c.body(yml, 200, { "Content-Type": "text/yaml; charset=utf-8" });
});

// ---------- One-time GitHub App creation (manifest flow) ----------
function manifest() {
  return JSON.stringify({
    name: config.appName,
    url: config.publicUrl,
    description: "AI PR walkthroughs and reviews, @mention commands, CI auto-fix and issue triage. Self-hosted; agents run in each repo's GitHub Actions.",
    hook_attributes: { url: `${config.publicUrl}/webhook`, active: true },
    redirect_url: `${config.publicUrl}/setup/callback`,
    callback_urls: [`${config.publicUrl}/auth/callback`],
    setup_url: `${config.publicUrl}/`,
    setup_on_update: true,
    public: true,
    default_permissions: {
      contents: "write",
      pull_requests: "write",
      issues: "write",
      actions: "write",
      checks: "read",
      metadata: "read",
      members: "read",
    },
    default_events: ["issues", "issue_comment", "pull_request", "pull_request_review", "pull_request_review_comment", "workflow_run"],
  });
}

app.get("/setup", (c) => {
  if (getCredentials()) return c.redirect("/");
  return c.html(V.setupPage(manifest(), makeState("manifest"), config.ownerLogin));
});

app.get("/setup/callback", async (c) => {
  if (getCredentials()) return c.redirect("/");
  if (!checkState("manifest", c.req.query("state"))) return c.html(V.message("Setup failed", "The setup link expired or was tampered with. Start again."), 400);
  const code = c.req.query("code");
  if (!code || !/^[\w-]+$/.test(code)) return c.html(V.message("Setup failed", "GitHub didn't return a code."), 400);
  const res = await fetch(`https://api.github.com/app-manifests/${code}/conversions`, {
    method: "POST",
    headers: { Accept: "application/vnd.github+json", "User-Agent": "croakwise" },
  });
  if (!res.ok) return c.html(V.message("Setup failed", `GitHub refused the conversion (${res.status}).`), 502);
  const a = (await res.json()) as any;
  if (String(a.owner?.login).toLowerCase() !== config.ownerLogin.toLowerCase()) {
    audit("setup rejected: wrong owner", a.owner?.login, null);
    return c.html(V.message("Wrong account", `The app must be created by @${config.ownerLogin}. Delete the app you just made in GitHub settings.`), 403);
  }
  saveCredentials({
    appId: a.id,
    slug: a.slug,
    clientId: a.client_id,
    clientSecret: a.client_secret,
    pem: a.pem,
    webhookSecret: a.webhook_secret,
    ownerLogin: a.owner.login,
  });
  audit("github app created", a.owner.login, null, `${a.slug} (${a.id})`);
  log("app created", a.slug, a.id);
  return c.redirect(`https://github.com/apps/${a.slug}/installations/new`);
});

// ---------- Sign in with GitHub ----------
app.get("/login", (c) => {
  const creds = getCredentials();
  if (!creds) return c.redirect("/setup");
  const url = new URL("https://github.com/login/oauth/authorize");
  url.searchParams.set("client_id", creds.clientId);
  url.searchParams.set("redirect_uri", `${config.publicUrl}/auth/callback`);
  url.searchParams.set("state", makeState("login"));
  url.searchParams.set("allow_signup", "false");
  return c.redirect(url.toString());
});

app.get("/auth/callback", async (c) => {
  const creds = getCredentials();
  if (!creds) return c.redirect("/setup");
  if (!checkState("login", c.req.query("state"))) return c.html(V.message("Sign-in failed", "The sign-in link expired. Try again."), 400);
  const res = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": "croakwise" },
    body: JSON.stringify({ client_id: creds.clientId, client_secret: creds.clientSecret, code: c.req.query("code") }),
  });
  const tok = (await res.json()) as { access_token?: string };
  if (!tok.access_token) return c.html(V.message("Sign-in failed", "GitHub didn't issue a token."), 400);
  const user = await gh<{ login: string }>(tok.access_token, "GET", "/user");
  // We only needed the login; drop the user token right away.
  await fetch(`https://api.github.com/applications/${creds.clientId}/token`, {
    method: "DELETE",
    headers: {
      Authorization: `Basic ${Buffer.from(`${creds.clientId}:${creds.clientSecret}`).toString("base64")}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "User-Agent": "croakwise",
    },
    body: JSON.stringify({ access_token: tok.access_token }),
  }).catch(() => {});
  if ((!openToAll() && !dashboardUsers().includes(user.login.toLowerCase())) || blockedAccounts().includes(user.login.toLowerCase())) {
    audit("sign-in refused", user.login, null);
    return c.html(V.message("Not allowed", `@${user.login} isn't allowed to use this dashboard.`), 403);
  }
  startSession(c, user.login);
  audit("signed in", user.login, null);
  return c.redirect("/");
});

app.post("/logout", async (c) => {
  const s = getSession(c);
  const form = await c.req.parseBody();
  if (s && checkCsrf(s, form.csrf)) endSession(c);
  return c.redirect("/");
});

// ---------- Dashboard ----------
// Repos this user may see (owner: all; others: repos they admin or maintain).
async function visibleRepos(s: Session) {
  const all = listRepos();
  if (isOwner(s)) return all;
  const out = [];
  for (const r of all) {
    const p = await repoPermission(await serviceToken(r.installationId), r.repo, s.login).catch(() => "none");
    if (p === "admin" || p === "maintain") out.push(r);
  }
  return out;
}

function requireSession(c: Context): Session | null {
  return getSession(c);
}

app.get("/", async (c) => {
  if (!getCredentials()) return c.redirect("/setup");
  const s = requireSession(c);
  if (!s) return c.html(V.landing());
  const repos = await visibleRepos(s);
  const names = new Set(repos.map((r) => r.repo));
  const jobs = recentJobs(undefined, 200).filter((j) => names.has(j.repo));
  return c.html(
    V.homePage({
      login: s.login,
      csrf: csrfToken(s),
      owner: isOwner(s),
      slug: getCredentials()!.slug,
      repos: repos.map((r) => ({ ...r, lastJob: jobs.find((j) => j.repo === r.repo) })),
      jobs: jobs.slice(0, 25),
      accounts: allowedAccounts(),
      users: dashboardUsers().slice(1),
      blocked: blockedAccounts(),
      flash: c.req.query("saved") ? "Saved." : undefined,
    }),
  );
});

app.get("/activity", async (c) => {
  const s = requireSession(c);
  if (!s) return c.redirect("/");
  const names = new Set((await visibleRepos(s)).map((r) => r.repo));
  const jobs = recentJobs(undefined, 200).filter((j) => names.has(j.repo));
  const auditRows = isOwner(s) ? recentAudit(200) : recentAudit(500).filter((a) => a.repo && names.has(a.repo.toLowerCase())).slice(0, 200);
  return c.html(V.activityPage({ login: s.login, csrf: csrfToken(s), jobs, audit: auditRows }));
});

app.post("/settings/accounts", bodyLimit({ maxSize: 65536 }), async (c) => {
  const s = requireSession(c);
  const form = await c.req.parseBody();
  if (!s || !isOwner(s) || !checkCsrf(s, form.csrf)) return c.text("forbidden", 403);
  const list = String(form.accounts ?? "").split(/[\s,]+/).filter((a) => a === "*" || /^[\w.-]{1,39}$/.test(a));
  setAllowedAccounts(list);
  audit("allowed accounts changed", s.login, null, list.join(", "));
  return c.redirect("/?saved=1");
});

app.post("/settings/blocked", bodyLimit({ maxSize: 65536 }), async (c) => {
  const s = requireSession(c);
  const form = await c.req.parseBody();
  if (!s || !isOwner(s) || !checkCsrf(s, form.csrf)) return c.text("forbidden", 403);
  const list = String(form.blocked ?? "").split(/[\s,]+/).filter((a) => /^[\w.-]{1,39}$/.test(a));
  setBlockedAccounts(list);
  audit("blocked accounts changed", s.login, null, list.join(", "));
  return c.redirect("/?saved=1");
});

app.get("/privacy", (c) => c.html(V.legalPage("privacy")));
app.get("/terms", (c) => c.html(V.legalPage("terms")));
app.get("/support", (c) => c.html(V.legalPage("support")));

app.post("/settings/users", bodyLimit({ maxSize: 65536 }), async (c) => {
  const s = requireSession(c);
  const form = await c.req.parseBody();
  if (!s || !isOwner(s) || !checkCsrf(s, form.csrf)) return c.text("forbidden", 403);
  const list = String(form.users ?? "").split(/[\s,]+/).filter((a) => /^[\w-]{1,39}$/.test(a));
  setDashboardUsers(list);
  audit("dashboard users changed", s.login, null, list.join(", "));
  return c.redirect("/?saved=1");
});

async function repoAccess(s: Session, repo: string) {
  const entry = getRepo(repo);
  if (!entry) return null;
  if (isOwner(s)) return { entry, canEdit: true };
  const p = await repoPermission(await serviceToken(entry.installationId), repo, s.login).catch(() => "none");
  if (p !== "admin" && p !== "maintain") return null;
  return { entry, canEdit: p === "admin" };
}

app.get("/repos/:owner/:name", async (c) => {
  const s = requireSession(c);
  if (!s) return c.redirect("/");
  const repo = `${c.req.param("owner")}/${c.req.param("name")}`.toLowerCase();
  const access = await repoAccess(s, repo);
  if (!access) return c.html(V.message("Not found", "That repo isn't installed, or you can't manage it."), 404);
  const token = await serviceToken(access.entry.installationId);
  let workflowInstalled: boolean | null = null;
  let mainProtected: boolean | null = null;
  try {
    const r = await gh(token, "GET", `/repos/${repo}`);
    try {
      await gh(token, "GET", `/repos/${repo}/contents/.github/workflows/${config.workflowFile}?ref=${encodeURIComponent(r.default_branch)}`);
      workflowInstalled = true;
    } catch (e) {
      workflowInstalled = e instanceof GitHubError && e.status === 404 ? false : null;
    }
    const rules: { type: string }[] = await gh(token, "GET", `/repos/${repo}/rules/branches/${encodeURIComponent(r.default_branch)}`).catch(() => []);
    const branch = await gh(token, "GET", `/repos/${repo}/branches/${encodeURIComponent(r.default_branch)}`).catch(() => null);
    mainProtected = rules.some((x) => x.type === "update" || x.type === "pull_request") || Boolean(branch?.protected);
  } catch {}
  return c.html(
    V.repoPage({
      login: s.login,
      csrf: csrfToken(s),
      repo,
      settings: access.entry.settings,
      canEdit: access.canEdit,
      workflowInstalled,
      mainProtected,
      jobs: recentJobs(repo, 50),
      flash: c.req.query("saved") ? "Settings saved." : undefined,
    }),
  );
});

app.post("/repos/:owner/:name", bodyLimit({ maxSize: 65536 }), async (c) => {
  const s = requireSession(c);
  if (!s) return c.redirect("/");
  const form = await c.req.parseBody();
  if (!checkCsrf(s, form.csrf)) return c.text("forbidden", 403);
  const repo = `${c.req.param("owner")}/${c.req.param("name")}`.toLowerCase();
  const access = await repoAccess(s, repo);
  if (!access?.canEdit) return c.text("forbidden", 403);
  const d = defaultSettings();
  const int = (v: unknown, lo: number, hi: number, fallback: number) => {
    const n = Number(v);
    return Number.isInteger(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
  };
  const models = ["claude-opus-5-6", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"];
  const next: RepoSettings = {
    review: form.review === "on",
    reviewDrafts: form.reviewDrafts === "on",
    commands: form.commands === "on",
    autofix: form.autofix === "on",
    triage: form.triage === "on",
    autofixMaxAttempts: int(form.autofixMaxAttempts, 1, 5, d.autofixMaxAttempts),
    maxJobsPerHour: int(form.maxJobsPerHour, 1, 200, d.maxJobsPerHour),
    model: models.includes(String(form.model)) ? String(form.model) : d.model,
    instructions: String(form.instructions ?? "").slice(0, 4000),
    allowedTeams: String(form.allowedTeams ?? "")
      .split(/[\s,]+/)
      .map((t) => t.trim().replace(/^@/, "").toLowerCase())
      .filter((t) => /^[\w.-]{1,39}\/[\w.-]{1,100}$/.test(t))
      .slice(0, 20),
  };
  upsertRepo(repo, access.entry.installationId, next);
  audit("settings changed", s.login, repo);
  return c.redirect(`/repos/${repo}?saved=1`);
});

app.onError((e, c) => {
  log("error", c.req.method, c.req.path, e.stack);
  return c.text("internal error", 500);
});

// GitHub doesn't retry failed deliveries; resend what we missed while restarting.
const redeliver = () =>
  getCredentials() &&
  redeliverFailed()
    .then((n) => n && log("redelivered", n, "failed webhook(s)"))
    .catch((e) => log("redeliver failed", (e as Error).message));
setTimeout(redeliver, 20_000).unref();
setInterval(redeliver, 5 * 60_000).unref();

setInterval(() => {
  expireStaleJobs();
  sweepReviewing().catch((e) => log("sweep failed", (e as Error).message));
}, 5 * 60_000).unref();

serve({ fetch: app.fetch, port: config.port }, () => log(`${config.appName} listening on :${config.port} (${config.publicUrl})`));

export { app };

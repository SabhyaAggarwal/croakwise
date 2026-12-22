import { config } from "./config.ts";
import type { Job, RepoSettings } from "./db.ts";

export const esc = (v: unknown) =>
  String(v ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

const LOGO = `<svg viewBox="0 0 32 32" width="28" height="28" aria-hidden="true"><circle cx="16" cy="18" r="11" fill="var(--accent)"/><circle cx="10" cy="9" r="5" fill="var(--accent)"/><circle cx="22" cy="9" r="5" fill="var(--accent)"/><circle cx="10" cy="9" r="2.2" fill="var(--bg)"/><circle cx="22" cy="9" r="2.2" fill="var(--bg)"/><path d="M10 21q6 4 12 0" stroke="var(--bg)" stroke-width="2" fill="none" stroke-linecap="round"/></svg>`;

const CSS = `
:root{--bg:#fbfcfa;--fg:#17201a;--muted:#5d6b62;--line:#dfe5e0;--card:#fff;--accent:#2f8f57;--accent-soft:#e4f3e9;--warn:#a15c07;--warn-soft:#fdf1de;--bad:#b42318;--bad-soft:#fde8e6}
@media (prefers-color-scheme:dark){:root{--bg:#0f1411;--fg:#e6ece7;--muted:#97a69c;--line:#26302a;--card:#151b17;--accent:#4cc07d;--accent-soft:#1a2e21;--warn:#e9a23b;--warn-soft:#2e2414;--bad:#f97066;--bad-soft:#331a18}}
*{box-sizing:border-box}body{margin:0;font:15px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--bg);color:var(--fg)}
a{color:var(--accent)}header{display:flex;align-items:center;gap:12px;padding:14px 28px;border-bottom:1px solid var(--line)}
header .brand{display:flex;align-items:center;gap:10px;font-weight:650;font-size:17px;color:var(--fg);text-decoration:none}
header nav{margin-left:auto;display:flex;gap:18px;align-items:center;color:var(--muted)}header nav a{color:var(--muted);text-decoration:none}header nav a:hover{color:var(--fg)}
main{max-width:1040px;margin:0 auto;padding:28px}h1{font-size:24px;margin:0 0 6px}h2{font-size:17px;margin:28px 0 10px}
.sub{color:var(--muted);margin:0 0 20px}.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:18px 20px;margin-bottom:16px}
table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:9px 10px;border-bottom:1px solid var(--line);vertical-align:top}th{font-size:12px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);font-weight:600}
tr:last-child td{border-bottom:0}.chip{display:inline-block;padding:1px 8px;border-radius:999px;font-size:12px;margin:0 4px 4px 0;background:var(--accent-soft);color:var(--accent)}
.chip.off{background:transparent;color:var(--muted);border:1px solid var(--line)}.chip.warn{background:var(--warn-soft);color:var(--warn)}.chip.bad{background:var(--bad-soft);color:var(--bad)}
.btn{display:inline-block;background:var(--accent);color:#fff;border:0;border-radius:8px;padding:9px 16px;font:inherit;font-weight:600;cursor:pointer;text-decoration:none}
.btn.ghost{background:transparent;color:var(--fg);border:1px solid var(--line)}label{display:block;font-weight:600;margin:14px 0 4px}
.check{display:flex;gap:10px;align-items:flex-start;font-weight:500;margin:10px 0}.check input{margin-top:4px}.check small{display:block;color:var(--muted);font-weight:400}
input[type=text],input[type=number],select,textarea{width:100%;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg);font:inherit}
textarea{min-height:130px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px}code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px}
pre{background:var(--accent-soft);padding:12px;border-radius:8px;overflow:auto}.muted{color:var(--muted)}.row{display:grid;grid-template-columns:1fr 1fr;gap:16px}
.steps li{margin:6px 0}.ok{color:var(--accent)}.no{color:var(--bad)}.hero{text-align:center;padding:70px 20px}.hero svg{width:72px;height:72px}
.flash{padding:10px 14px;border-radius:8px;background:var(--accent-soft);color:var(--accent);margin-bottom:16px}
@media (max-width:720px){.row{grid-template-columns:1fr}main{padding:18px}}
`;

export function page(title: string, body: string, opts: { login?: string; csrf?: string } = {}) {
  const nav = opts.login
    ? `<nav><a href="/">Repos</a><a href="/activity">Activity</a><span>@${esc(opts.login)}</span>
       <form method="post" action="/logout" style="margin:0"><input type="hidden" name="csrf" value="${esc(opts.csrf)}"><button class="btn ghost" style="padding:5px 10px">Sign out</button></form></nav>`
    : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · ${esc(config.appName)}</title><style>${CSS}</style></head>
<body><header><a class="brand" href="/">${LOGO}${esc(config.appName)}</a>${nav}</header><main>${body}</main></body></html>`;
}

export function landing() {
  return page(
    "Sign in",
    `<div class="hero">${LOGO}<h1>${esc(config.appName)}</h1>
     <p class="sub">PR walkthroughs and reviews, <code>@${esc(config.appName.toLowerCase())}</code> commands, CI auto-fix and issue triage.<br>Runs in your own GitHub Actions with your own Claude token.</p>
     <a class="btn" href="/login">Sign in with GitHub</a></div>`,
  );
}

export function setupPage(manifest: string, state: string, owner: string) {
  return page(
    "Set up",
    `<h1>Create the ${esc(config.appName)} GitHub App</h1>
     <p class="sub">One-time setup. GitHub creates the app under <b>@${esc(owner)}</b> and hands its credentials straight to this server; they never pass through anyone's hands.</p>
     <div class="card"><form method="post" action="https://github.com/settings/apps/new?state=${encodeURIComponent(state)}">
       <input type="hidden" name="manifest" value="${esc(manifest)}">
       <p>You'll be asked to confirm on GitHub while signed in as <b>@${esc(owner)}</b>. Any other account is rejected.</p>
       <button class="btn">Create GitHub App</button></form></div>`,
  );
}

function featureChips(s: RepoSettings) {
  const chip = (on: boolean, label: string) => `<span class="chip ${on ? "" : "off"}">${label}</span>`;
  return chip(s.review, "Review") + chip(s.commands, "Commands") + chip(s.autofix, "CI auto-fix") + chip(s.triage, "Triage");
}

const STATUS_CLASS: Record<string, string> = { succeeded: "", running: "warn", dispatched: "warn", queued: "warn", failed: "bad", expired: "bad" };

export function ago(ts: number | null) {
  if (!ts) return "";
  const s = Math.floor(Date.now() / 1000) - ts;
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export function jobsTable(jobs: Job[], showRepo: boolean) {
  if (!jobs.length) return `<p class="muted">No activity yet.</p>`;
  const rows = jobs
    .map((j) => {
      const kindPath = j.spec.isPr ? "pull" : "issues";
      const runLink = j.runId ? ` · <a href="https://github.com/${esc(j.repo)}/actions/runs/${j.runId}">run</a>` : "";
      return `<tr><td>${ago(j.createdAt)}</td>${showRepo ? `<td><a href="/repos/${esc(j.repo)}">${esc(j.repo)}</a></td>` : ""}
        <td>${esc(j.kind)}</td><td><a href="https://github.com/${esc(j.repo)}/${kindPath}/${j.number}">#${j.number}</a></td>
        <td>${esc(j.spec.triggeredBy)}</td><td><span class="chip ${STATUS_CLASS[j.status] ?? ""}">${esc(j.status)}</span>${runLink}
        ${j.detail ? `<div class="muted" style="font-size:12px">${esc(j.detail)}</div>` : ""}</td></tr>`;
    })
    .join("");
  return `<table><thead><tr><th>When</th>${showRepo ? "<th>Repo</th>" : ""}<th>Task</th><th>On</th><th>By</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table>`;
}

export function homePage(o: {
  login: string;
  csrf: string;
  owner: boolean;
  slug: string;
  repos: { repo: string; settings: RepoSettings; lastJob?: Job }[];
  jobs: Job[];
  accounts: string[];
  users: string[];
  blocked: string[];
  flash?: string;
}) {
  const repoRows = o.repos.length
    ? o.repos
        .map(
          (r) => `<tr><td><a href="/repos/${esc(r.repo)}"><b>${esc(r.repo)}</b></a></td><td>${featureChips(r.settings)}</td>
            <td class="muted">${esc(r.settings.model)}</td><td class="muted">${r.lastJob ? `${esc(r.lastJob.kind)} ${ago(r.lastJob.createdAt)}` : "never"}</td></tr>`,
        )
        .join("")
    : `<tr><td colspan="4" class="muted">No repos yet. Install the app to add some.</td></tr>`;
  const owner = o.owner
    ? `<h2>Access</h2><div class="row">
        <div class="card"><b>Accounts it works for</b><p class="muted" style="margin:4px 0 10px">Installs on any other user or org are ignored.</p>
          <form method="post" action="/settings/accounts"><input type="hidden" name="csrf" value="${esc(o.csrf)}">
          <textarea name="accounts" style="min-height:90px">${esc(o.accounts.join("\n"))}</textarea><p><button class="btn ghost">Save</button></p></form></div>
        <div class="card"><b>Who can sign in here</b><p class="muted" style="margin:4px 0 10px">You always can. Others only see repos they admin.</p>
          <form method="post" action="/settings/users"><input type="hidden" name="csrf" value="${esc(o.csrf)}">
          <textarea name="users" style="min-height:90px">${esc(o.users.join("\n"))}</textarea><p><button class="btn ghost">Save</button></p></form></div></div>
        <div class="card"><b>Blocked accounts</b><p class="muted" style="margin:4px 0 10px">Users or orgs that can never use ${esc(config.appName)}, even when it's open to everyone (put <code>*</code> in the first box to open it).</p>
          <form method="post" action="/settings/blocked"><input type="hidden" name="csrf" value="${esc(o.csrf)}">
          <textarea name="blocked" style="min-height:70px">${esc(o.blocked.join("\n"))}</textarea><p><button class="btn ghost">Save</button></p></form></div>`
    : "";
  return page(
    "Repos",
    `${o.flash ? `<div class="flash">${esc(o.flash)}</div>` : ""}
     <div style="display:flex;align-items:center;gap:12px"><div><h1>Repositories</h1><p class="sub">Every repo ${esc(config.appName)} is installed on.</p></div>
     <a class="btn" style="margin-left:auto" href="https://github.com/apps/${esc(o.slug)}/installations/new">Install on more repos</a></div>
     <div class="card" style="padding:6px 10px"><table><thead><tr><th>Repo</th><th>Features</th><th>Model</th><th>Last task</th></tr></thead><tbody>${repoRows}</tbody></table></div>
     <h2>Recent activity</h2><div class="card" style="padding:6px 10px">${jobsTable(o.jobs, true)}</div>${owner}`,
    { login: o.login, csrf: o.csrf },
  );
}

export function repoPage(o: {
  login: string;
  csrf: string;
  repo: string;
  settings: RepoSettings;
  canEdit: boolean;
  workflowInstalled: boolean | null;
  mainProtected: boolean | null;
  jobs: Job[];
  flash?: string;
}) {
  const s = o.settings;
  const dis = o.canEdit ? "" : "disabled";
  const box = (name: keyof RepoSettings, title: string, help: string) =>
    `<label class="check"><input type="checkbox" name="${name}" ${s[name] ? "checked" : ""} ${dis}><span>${title}<small>${help}</small></span></label>`;
  const mark = (v: boolean | null, yes: string, no: string) =>
    v === null ? `<span class="muted">couldn't check</span>` : v ? `<span class="ok">✓ ${yes}</span>` : `<span class="no">✗ ${no}</span>`;
  const m = `@${config.appName.toLowerCase()}`;
  return page(
    o.repo,
    `${o.flash ? `<div class="flash">${esc(o.flash)}</div>` : ""}
     <h1>${esc(o.repo)}</h1><p class="sub"><a href="https://github.com/${esc(o.repo)}">Open on GitHub</a></p>
     <div class="card"><b>Setup</b><ol class="steps">
       <li>Workflow file <code>.github/workflows/${esc(config.workflowFile)}</code> on the default branch: ${mark(o.workflowInstalled, "installed", "missing")}.
         <a href="/workflow.yml">Get the file</a></li>
       <li>Repository secret <code>CLAUDE_CODE_OAUTH_TOKEN</code> (or <code>ANTHROPIC_API_KEY</code>):
         <pre>claude setup-token\ngh secret set CLAUDE_CODE_OAUTH_TOKEN -R ${esc(o.repo)}</pre></li>
       <li>Default branch protected (so the agent can never push to it): ${mark(o.mainProtected, "yes", "no, add a ruleset or branch protection")}</li>
     </ol></div>
     <form method="post" action="/repos/${esc(o.repo)}"><input type="hidden" name="csrf" value="${esc(o.csrf)}">
     <div class="row"><div class="card"><b>Features</b>
       ${box("review", "PR review", "Walkthrough comment plus inline comments on every PR, updated on each push.")}
       ${box("reviewDrafts", "Review drafts too", "Off: drafts are reviewed when marked ready.")}
       ${box("commands", `${m} commands`, `People with write access (or in an allowed team) mention ${m} on a PR or issue to get changes made.`)}
       ${box("autofix", "CI auto-fix", "When a check fails on a PR from this repo, read the logs and push a fix to that branch.")}
       ${box("triage", "Issue triage", "Label new issues, spot duplicates, ask for missing details.")}
     </div><div class="card"><b>Limits</b>
       <label>Model</label><select name="model" ${dis}>${["claude-opus-5-6", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]
         .map((x) => `<option ${x === s.model ? "selected" : ""}>${x}</option>`)
         .join("")}</select>
       <label>Auto-fix attempts per PR per day</label><input type="number" name="autofixMaxAttempts" min="1" max="5" value="${s.autofixMaxAttempts}" ${dis}>
       <label>Teams that may use ${m}</label><input type="text" name="allowedTeams" placeholder="org/team, org/other-team" value="${esc(s.allowedTeams.join(", "))}" ${dis}>
       <small class="muted">Members can use commands even without write access, so the bot can push for them. Write access always works.</small>
       <label>Max tasks per hour</label><input type="number" name="maxJobsPerHour" min="1" max="200" value="${s.maxJobsPerHour}" ${dis}>
     </div></div>
     <div class="card"><b>Project instructions</b><p class="muted" style="margin:4px 0 0">Added to every task: conventions, things to focus on, things to ignore.</p>
       <textarea name="instructions" maxlength="4000" ${dis}>${esc(s.instructions)}</textarea></div>
     ${o.canEdit ? `<button class="btn">Save settings</button>` : `<p class="muted">You need admin access to ${esc(o.repo)} to change these.</p>`}
     </form><h2>Activity</h2><div class="card" style="padding:6px 10px">${jobsTable(o.jobs, false)}</div>`,
    { login: o.login, csrf: o.csrf },
  );
}

export function activityPage(o: { login: string; csrf: string; jobs: Job[]; audit: { at: number; actor: string | null; action: string; repo: string | null; detail: string | null }[] }) {
  const rows = o.audit
    .map((a) => `<tr><td>${ago(a.at)}</td><td>${esc(a.action)}</td><td>${esc(a.repo)}</td><td>${esc(a.actor)}</td><td class="muted">${esc(a.detail)}</td></tr>`)
    .join("");
  return page(
    "Activity",
    `<h1>Activity</h1><h2>Tasks</h2><div class="card" style="padding:6px 10px">${jobsTable(o.jobs, true)}</div>
     <h2>Audit log</h2><div class="card" style="padding:6px 10px"><table><thead><tr><th>When</th><th>Event</th><th>Repo</th><th>Actor</th><th>Detail</th></tr></thead><tbody>${rows || `<tr><td colspan="5" class="muted">Nothing yet.</td></tr>`}</tbody></table></div>`,
    { login: o.login, csrf: o.csrf },
  );
}

const LEGAL: Record<"privacy" | "terms" | "support", { title: string; body: string }> = {
  privacy: {
    title: "Privacy policy",
    body: `<p class="sub">Last updated 14 December 2026.</p>
<p>${config.appName} is a GitHub App run by Sabhya Aggarwal (<a href="https://github.com/${config.ownerLogin}">@${config.ownerLogin}</a>). This page explains what it handles.</p>
<h2>What it receives</h2><p>GitHub webhook events for the repositories you install it on: pull requests, issues, comments, reviews and workflow runs. These include usernames, titles, bodies and code diffs.</p>
<h2>What it stores</h2><p>A record of each task (repository, PR or issue number, who triggered it, status, and the prompt built for it) and an audit log, kept for at most 90 days. Per-repository settings you choose in the dashboard. Signing in to the dashboard stores only your GitHub login in a signed cookie; the GitHub token used to read it is revoked immediately.</p>
<h2>Where the AI runs</h2><p>The AI agent runs in <b>your own</b> GitHub Actions, with <b>your own</b> Anthropic credentials (a repository secret ${config.appName} never sees). Your code and the agent's output are processed by Anthropic under your own agreement with them. ${config.appName}'s server never runs your code.</p>
<h2>What it never does</h2><p>It doesn't sell or share data, use it for advertising, or train models on it. It has no access to repositories you didn't install it on.</p>
<h2>Deleting data</h2><p>Uninstalling the app stops all events. To have stored task records deleted sooner, open an issue at <a href="https://github.com/${config.ownerLogin}/croakwise/issues">github.com/${config.ownerLogin}/croakwise</a>.</p>`,
  },
  terms: {
    title: "Terms of service",
    body: `<p class="sub">Last updated 14 December 2026.</p>
<p>${config.appName} is a free, open-source tool (<a href="https://github.com/${config.ownerLogin}/croakwise">source</a>) provided <b>as is, without warranty</b>. AI reviews and code changes can be wrong: review everything before merging, and protect your default branch.</p>
<p>You're responsible for the repositories you install it on, the Anthropic credentials you provide, and your use of Anthropic's services under their terms. Don't use ${config.appName} for abuse, spam, or anything illegal. Accounts that do may be blocked without notice, and the service may be rate-limited, changed or discontinued at any time.</p>`,
  },
  support: {
    title: "Support",
    body: `<p>Questions, bugs or feature requests: <a href="https://github.com/${config.ownerLogin}/croakwise/issues/new">open an issue on GitHub</a>.</p>
<h2>Setting up a repository</h2><ol class="steps"><li>Install the app on the repository.</li><li>Add <code>.github/workflows/${config.workflowFile}</code> from <a href="/workflow.yml">/workflow.yml</a> to the default branch.</li><li>Add a <code>CLAUDE_CODE_OAUTH_TOKEN</code> (from <code>claude setup-token</code>) or <code>ANTHROPIC_API_KEY</code> repository secret.</li><li>Protect the default branch.</li></ol>
<h2>Using it</h2><p>Every PR gets a walkthrough and inline review. To ask for changes, comment <code>/croak &lt;request&gt;</code> or reply to one of its review comments. Manage features and the model per repository in the <a href="/">dashboard</a>.</p>`,
  },
};

export function legalPage(kind: "privacy" | "terms" | "support") {
  const p = LEGAL[kind];
  return page(p.title, `<h1>${esc(p.title)}</h1>${p.body}`);
}

export function message(title: string, text: string) {
  return page(title, `<div class="hero"><h1>${esc(title)}</h1><p class="sub">${esc(text)}</p><a class="btn ghost" href="/">Back</a></div>`);
}

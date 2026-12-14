// Runtime configuration. Nothing secret lives in env: the GitHub App's
// credentials are created by the manifest flow and kept in the database.

function required(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (!value) throw new Error(`Missing required env var ${name}`);
  return value;
}

export const config = {
  port: Number(process.env.PORT ?? 8080),
  // Public HTTPS origin, no trailing slash, e.g. https://croakwise.sabhya.me
  publicUrl: required("PUBLIC_URL", "http://localhost:8080").replace(/\/$/, ""),
  dataDir: required("DATA_DIR", "./data"),
  // Only this GitHub account may create the app through /setup, and it is the
  // only account allowed into the dashboard until it grants others.
  ownerLogin: required("OWNER_LOGIN", "SabhyaAggarwal"),
  // Name used for the GitHub App, the @mention and the workflow file.
  appName: process.env.APP_NAME ?? "Croakwise",
  // Audience the workflow must request on its GitHub OIDC token.
  oidcAudience: process.env.OIDC_AUDIENCE ?? "croakwise",
  workflowFile: process.env.WORKFLOW_FILE ?? "croakwise.yml",
  defaultModel: process.env.DEFAULT_MODEL ?? "claude-sonnet-5-5",
  // A job must be picked up by its workflow run within this many seconds.
  jobTtlSeconds: Number(process.env.JOB_TTL_SECONDS ?? 1800),
  // Seconds a GitHub OIDC token may be old (GitHub issues them for ~5 min).
  maxOidcAgeSeconds: 600,
};

export const mention = `@${config.appName.toLowerCase()}`;

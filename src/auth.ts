import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { config } from "./config.ts";
import { kvGet, kvSet, sessionSecret } from "./db.ts";

const COOKIE = "cw_session";
const TTL = 8 * 3600;
const secure = config.publicUrl.startsWith("https://");

export type Session = { login: string; exp: number; nonce: string };

const sign = (data: string) => createHmac("sha256", sessionSecret()).update(data).digest("base64url");

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function startSession(c: Context, login: string) {
  const s: Session = { login, exp: Math.floor(Date.now() / 1000) + TTL, nonce: randomBytes(8).toString("hex") };
  const data = Buffer.from(JSON.stringify(s)).toString("base64url");
  setCookie(c, COOKIE, `${data}.${sign(data)}`, { httpOnly: true, secure, sameSite: "Lax", path: "/", maxAge: TTL });
}

export function endSession(c: Context) {
  deleteCookie(c, COOKIE, { path: "/" });
}

export function getSession(c: Context): Session | null {
  const raw = getCookie(c, COOKIE);
  if (!raw) return null;
  const [data, mac] = raw.split(".");
  if (!data || !mac || !safeEqual(mac, sign(data))) return null;
  try {
    const s = JSON.parse(Buffer.from(data, "base64url").toString()) as Session;
    if (s.exp < Date.now() / 1000) return null;
    if (!openToAll() && !dashboardUsers().includes(s.login.toLowerCase())) return null;
    if (blockedAccounts().includes(s.login.toLowerCase())) return null;
    return s;
  } catch {
    return null;
  }
}

export const csrfToken = (s: Session) => sign(`csrf:${s.login}:${s.nonce}`);
export const checkCsrf = (s: Session, token: unknown) => typeof token === "string" && safeEqual(token, csrfToken(s));

// Short-lived signed state for OAuth and manifest round trips.
export function makeState(purpose: string): string {
  const data = `${purpose}.${Math.floor(Date.now() / 1000)}.${randomBytes(8).toString("hex")}`;
  return `${data}.${sign(data)}`;
}

export function checkState(purpose: string, state: string | undefined): boolean {
  if (!state) return false;
  const i = state.lastIndexOf(".");
  const data = state.slice(0, i);
  const mac = state.slice(i + 1);
  if (!safeEqual(mac, sign(data))) return false;
  const [p, ts] = data.split(".");
  return p === purpose && Date.now() / 1000 - Number(ts) < 900;
}

// Who may sign in to the dashboard (lowercase logins). The owner always can.
export function dashboardUsers(): string[] {
  const extra = JSON.parse(kvGet("dashboard_users") ?? "[]") as string[];
  return [config.ownerLogin.toLowerCase(), ...extra.map((u) => u.toLowerCase())];
}

export function setDashboardUsers(users: string[]) {
  kvSet("dashboard_users", JSON.stringify([...new Set(users.map((u) => u.trim().toLowerCase()).filter(Boolean))]));
}

// Accounts (users/orgs) whose installations Croakwise will act for.
export function allowedAccounts(): string[] {
  const raw = kvGet("allowed_accounts");
  const list = raw ? (JSON.parse(raw) as string[]) : (process.env.ALLOWED_ACCOUNTS ?? config.ownerLogin).split(",");
  return [...new Set([config.ownerLogin, ...list].map((a) => a.trim().toLowerCase()).filter((a) => a && /^[\w.*-]+$/.test(a)))];
}

// Accounts that may never use Croakwise (abuse), regardless of the allowlist.
export function blockedAccounts(): string[] {
  const raw = kvGet("blocked_accounts");
  const list = raw ? (JSON.parse(raw) as string[]) : (process.env.BLOCKED_ACCOUNTS ?? "").split(",");
  return [...new Set(list.map((a) => a.trim().toLowerCase()).filter(Boolean))];
}

export function setBlockedAccounts(list: string[]) {
  kvSet("blocked_accounts", JSON.stringify([...new Set(list.map((a) => a.trim().toLowerCase()).filter(Boolean))]));
}

// "*" in the allowlist opens Croakwise to every account (Marketplace listing).
export const openToAll = () => allowedAccounts().includes("*");

export function accountAllowed(account: string): boolean {
  const a = account.toLowerCase();
  if (blockedAccounts().includes(a)) return false;
  return openToAll() || allowedAccounts().includes(a);
}

export function setAllowedAccounts(list: string[]) {
  kvSet("allowed_accounts", JSON.stringify([...new Set(list.map((a) => a.trim().toLowerCase()).filter(Boolean))]));
}

export const isOwner = (s: Session | null) => !!s && s.login.toLowerCase() === config.ownerLogin.toLowerCase();

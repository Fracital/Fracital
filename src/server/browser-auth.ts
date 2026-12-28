/**
 * Native / custom browser sign-in for Fracital Accounts (OAuth 2.0 Authorization Code + PKCE S256
 * with strict redirect_uri allowlists and revocable SHA-256-hashed Bearer tokens).
 *
 * Flow (RFC 8252):
 * 1. Custom browser generates a PKCE `code_verifier` + `code_challenge = base64url(sha256(verifier))`
 *    and opens `GET /browser-auth?client_id=...&redirect_uri=...&code_challenge=...&code_challenge_method=S256&state=...`.
 * 2. User signs in on Fracital (any method: email/password, OAuth, Last.fm, Terbium) and approves.
 * 3. `POST /api/auth/browser/authorize` (session-cookie only) issues a single-use 2-minute auth code
 *    bound to `client_id`, `redirect_uri`, and `code_challenge`, and returns the callback URL.
 * 4. Browser backend redeems `{ code, code_verifier, client_id, redirect_uri }` at
 *    `POST /api/auth/browser/token` and receives a `frb_...` Bearer token valid for `/api/me/*`.
 * 5. Users can inspect and revoke connected browsers from `about:account` (`/api/me/browser-tokens`),
 *    and the browser signs out cleanly via `POST /api/auth/browser/revoke`.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Context, Hono } from "hono";
import type { Pool } from "pg";
import * as z from "zod";
import type { Env } from "./accounts.ts";
import { clientRealIp } from "./ad-tag.ts";
import { isBanned, userMeta } from "./artists.ts";
import { isReadOnlySchemaMismatch } from "./db-connect.ts";

export const BROWSER_TOKEN_PREFIX = "frb_";
const AUTH_CODE_TTL_MS = 2 * 60 * 1000;
const TOKEN_TTL_S = 60 * 60 * 24 * 90; // 90 days
const LAST_USED_TOUCH_INTERVAL_S = 5 * 60;
const RATE_WINDOW_MS = 15 * 60 * 1000;
const TOKEN_RATE_MAX = 30;
const AUTHORIZE_RATE_MAX = 20;

const PKCE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/;
const SCHEME_RE = /^[a-z][a-z0-9+.-]{1,31}$/;
const FORBIDDEN_SCHEMES = new Set(["javascript", "data", "vbscript", "file", "blob", "about"]);

export interface BrowserAuthClient {
	id: string;
	name: string;
	/** Custom URI schemes allowed for callbacks (e.g. ["fracital-browser", "mybrowser"]). */
	schemes: string[];
	/** Allow RFC 8252 loopback callbacks (`http://127.0.0.1:<port>/...`, `http://localhost:<port>/...`, `http://[::1]:<port>/...`). */
	allowLoopback: boolean;
	/** Optional exact redirect URIs always permitted for this client. */
	redirectUris: string[];
}

const DEFAULT_CLIENTS: readonly BrowserAuthClient[] = [
	{
		id: "fracital-browser",
		name: "Fracital Browser",
		schemes: ["fracital-browser", "fracital"],
		allowLoopback: true,
		redirectUris: [],
	},
	{
		id: "roblox-in-net",
		name: "Roblox (roblox.in.net)",
		schemes: [],
		allowLoopback: true,
		redirectUris: [
			"https://roblox.in.net/login?fracital_sso=1",
			"https://roblox.int.eli.gift/login?fracital_sso=1",
		],
	},
];

const envClientSchema = z.object({
	id: z
		.string()
		.trim()
		.min(2)
		.max(64)
		.regex(/^[a-zA-Z0-9._-]+$/),
	name: z.string().trim().min(1).max(80),
	schemes: z.array(z.string().trim().toLowerCase().regex(SCHEME_RE)).max(8).default([]),
	allowLoopback: z.boolean().default(true),
	redirectUris: z.array(z.string().trim().max(512)).max(16).default([]),
});

/** Loads built-in + optional `BROWSER_AUTH_CLIENTS` JSON env entries (env overrides same client id). */
export function resolveBrowserClients(rawEnv = process.env.BROWSER_AUTH_CLIENTS): BrowserAuthClient[] {
	const byId = new Map<string, BrowserAuthClient>();
	for (const c of DEFAULT_CLIENTS) byId.set(c.id, { ...c, schemes: [...c.schemes], redirectUris: [...c.redirectUris] });
	const raw = (rawEnv || "").trim();
	if (!raw) return [...byId.values()];
	try {
		const parsed = z.array(envClientSchema).safeParse(JSON.parse(raw));
		if (!parsed.success) return [...byId.values()];
		for (const item of parsed.data) {
			const safeSchemes = item.schemes.filter(s => !FORBIDDEN_SCHEMES.has(s) && s !== "http" && s !== "https");
			byId.set(item.id, {
				id: item.id,
				name: item.name,
				schemes: safeSchemes,
				allowLoopback: item.allowLoopback,
				redirectUris: item.redirectUris,
			});
		}
	} catch {
		// Ignore malformed env JSON and keep defaults.
	}
	return [...byId.values()];
}

export function findBrowserClient(clientId: string, rawEnv = process.env.BROWSER_AUTH_CLIENTS): BrowserAuthClient | null {
	return resolveBrowserClients(rawEnv).find(c => c.id === clientId) ?? null;
}

/** Validates a redirect_uri strictly against a client's exact URIs, RFC 8252 loopback, or registered custom scheme. */
export function isAllowedRedirectUri(client: BrowserAuthClient, rawUri: string): boolean {
	if (!rawUri || rawUri.length > 512) return false;
	let url: URL;
	try {
		url = new URL(rawUri);
	} catch {
		return false;
	}
	if (url.hash || url.username || url.password) return false;
	const scheme = url.protocol.replace(/:$/, "").toLowerCase();
	if (FORBIDDEN_SCHEMES.has(scheme)) return false;

	if (client.redirectUris.includes(rawUri)) return true;

	if (client.allowLoopback && scheme === "http") {
		const host = url.hostname.toLowerCase();
		const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
		const port = url.port ? Number(url.port) : 0;
		if (isLoopback && Number.isInteger(port) && port >= 1 && port <= 65535) return true;
	}

	if (scheme !== "http" && scheme !== "https" && client.schemes.includes(scheme)) {
		return true;
	}
	return false;
}

export function sha256Hex(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

export function pkceChallengeS256(verifier: string): string {
	return createHash("sha256").update(verifier).digest("base64url");
}

/** Constant-time PKCE S256 verification (RFC 7636). */
export function verifyPkceS256(verifier: string, challenge: string): boolean {
	if (!PKCE_VERIFIER_RE.test(verifier) || !PKCE_CHALLENGE_RE.test(challenge)) return false;
	const computed = Buffer.from(pkceChallengeS256(verifier), "utf8");
	const expected = Buffer.from(challenge, "utf8");
	return computed.length === expected.length && timingSafeEqual(computed, expected);
}

/** Extracts `frb_...` from an `Authorization: Bearer ...` header, or null. */
export function parseBearerBrowserToken(header: string | undefined | null): string | null {
	if (!header) return null;
	const m = /^Bearer\s+(\S+)$/i.exec(header.trim());
	if (!m) return null;
	const token = m[1];
	return token.startsWith(BROWSER_TOKEN_PREFIX) && token.length >= 36 && token.length <= 128 ? token : null;
}

/** Sensitive account-takeover routes stay cookie-session-only even when a valid browser token is sent. */
export function isBlockedForBrowserToken(method: string, path: string): boolean {
	if (method === "POST" && (path === "/api/me/password" || path === "/api/me/delete/request" || path === "/api/me/delete/confirm")) return true;
	if (method === "DELETE" && (path.startsWith("/api/me/accounts/") || path.startsWith("/api/me/browser-tokens/"))) return true;
	return false;
}

export async function migrateBrowserAuth(pool: Pool) {
	await pool.query(`create table if not exists fracital_browser_auth_codes (
		code_hash text primary key,
		user_id text not null references "user"(id) on delete cascade,
		client_id text not null,
		client_name text not null,
		redirect_uri text not null,
		code_challenge text not null,
		scope text not null default 'account',
		device_name text not null default '',
		created_at timestamptz not null default now(),
		expires_at timestamptz not null
	)`);
	await pool.query(`create table if not exists fracital_browser_tokens (
		id text primary key,
		token_hash text not null unique,
		user_id text not null references "user"(id) on delete cascade,
		client_id text not null,
		client_name text not null,
		device_name text not null default '',
		scope text not null default 'account',
		created_at timestamptz not null default now(),
		last_used_at timestamptz not null default now(),
		expires_at timestamptz not null,
		revoked_at timestamptz
	)`);
	await pool.query("create index if not exists fracital_browser_tokens_user on fracital_browser_tokens (user_id, created_at desc)");
}

export interface BrowserTokenUser {
	id: string;
	name: string;
	email: string;
	emailVerified: boolean;
	image: string | null;
	createdAt: Date;
	updatedAt: Date;
	tokenId: string;
	clientId: string;
}

/** Resolves an active, non-expired, non-revoked `frb_...` Bearer token to its user row. */
export async function resolveBrowserTokenUser(pool: Pool, rawToken: string): Promise<BrowserTokenUser | null> {
	const hash = sha256Hex(rawToken);
	try {
		const { rows } = await pool.query<{
			token_id: string;
			client_id: string;
			last_used_at: Date;
			id: string;
			name: string;
			email: string;
			emailVerified: boolean;
			image: string | null;
			createdAt: Date;
			updatedAt: Date;
		}>(
			`select t.id as token_id, t.client_id, t.last_used_at,
				u.id, u.name, u.email, u."emailVerified", u.image, u."createdAt", u."updatedAt"
			 from fracital_browser_tokens t
			 join "user" u on u.id = t.user_id
			 where t.token_hash = $1
			   and t.revoked_at is null
			   and t.expires_at > now()`,
			[hash],
		);
		const row = rows[0];
		if (!row) return null;
		// Throttled touch so read-heavy browsing doesn't write on every request.
		if (Date.now() - row.last_used_at.getTime() > LAST_USED_TOUCH_INTERVAL_S * 1000) {
			void pool.query("update fracital_browser_tokens set last_used_at = now() where id = $1", [row.token_id]).catch(() => undefined);
		}
		return {
			id: row.id,
			name: row.name,
			email: row.email,
			emailVerified: Boolean(row.emailVerified),
			image: row.image ?? null,
			createdAt: row.createdAt,
			updatedAt: row.updatedAt,
			tokenId: row.token_id,
			clientId: row.client_id,
		};
	} catch (err) {
		if (isReadOnlySchemaMismatch(err)) return null;
		throw err;
	}
}

const authorizeSchema = z.object({
	client_id: z.string().trim().min(2).max(64),
	redirect_uri: z.string().trim().min(1).max(512),
	code_challenge: z.string().trim().regex(PKCE_CHALLENGE_RE, "Invalid PKCE code_challenge"),
	code_challenge_method: z.literal("S256").default("S256"),
	state: z.string().trim().min(8, "state must be at least 8 characters").max(200),
	device_name: z.string().trim().max(80).default(""),
});

const tokenExchangeSchema = z.object({
	grant_type: z.literal("authorization_code").default("authorization_code"),
	client_id: z.string().trim().min(2).max(64),
	redirect_uri: z.string().trim().min(1).max(512),
	code: z.string().trim().min(20).max(128),
	code_verifier: z.string().trim().regex(PKCE_VERIFIER_RE, "Invalid PKCE code_verifier"),
	device_name: z.string().trim().max(80).optional(),
});

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const escapeForScript = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");

/** Renders the standalone `/browser-auth` sign-in & consent page (direct hosts only, never on decoys). */
export function renderBrowserAuthPage(params: { client: BrowserAuthClient; redirectUri: string; codeChallenge: string; state: string; deviceName: string }): string {
	const payload = {
		client_id: params.client.id,
		client_name: params.client.name,
		redirect_uri: params.redirectUri,
		code_challenge: params.codeChallenge,
		code_challenge_method: "S256",
		state: params.state,
		device_name: params.deviceName,
	};
	const title = `Sign in to ${escapeHtml(params.client.name)} · Fracital`;
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${title}</title>
<style>
  :root{color-scheme:dark;--bg:#121116;--card:#1b1a22;--surface:#25232f;--border:#ffffff1a;--text:#f5f4f8;--muted:#a4a0b5;--accent:#fb74fe;--danger:#f87171;--ok:#34d399}
  *{box-sizing:border-box}
  button,input{font-family:inherit}
  body{margin:0;min-height:100vh;display:grid;place-items:center;padding:20px;background:radial-gradient(60% 50% at 50% 0%,#fb74fe1c,transparent),var(--bg);color:var(--text);font:14px/1.5 Inter,system-ui,-apple-system,sans-serif}
  .card{width:100%;max-width:420px;background:var(--card);border:1px solid var(--border);border-radius:18px;padding:24px;box-shadow:0 24px 60px #00000080;display:flex;flex-direction:column;gap:16px}
  .brand{display:flex;align-items:center;gap:10px}
  .logo{width:36px;height:36px;flex-shrink:0;display:block}
  h1{margin:0;font-size:19px;line-height:1.25}
  p{margin:0;color:var(--muted);font-size:13px}
  .user-box{display:flex;align-items:center;gap:12px;padding:12px;border-radius:12px;background:var(--surface);border:1px solid var(--border)}
  .avatar{width:40px;height:40px;border-radius:999px;object-fit:cover;background:#fb74fe33;display:grid;place-items:center;font-weight:800;color:var(--accent);flex-shrink:0}
  .meta{min-width:0}
  .meta strong{display:block;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .meta span{display:block;font-size:12px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .perms{margin:0;padding:10px 12px 10px 28px;border-radius:12px;background:#ffffff07;border:1px solid var(--border);color:var(--muted);font-size:12.5px}
  .perms li{margin:4px 0}
  .tabs{display:grid;grid-template-columns:1fr 1fr;gap:4px;padding:4px;border-radius:10px;background:var(--surface)}
  .tab{border:0;background:transparent;color:var(--muted);padding:7px;border-radius:8px;font-family:inherit;font-size:13px;font-weight:600;line-height:1.2;cursor:pointer}
  .tab.active{background:var(--accent);color:#141118}
  form{display:flex;flex-direction:column;gap:10px}
  input{width:100%;padding:10px 12px;border-radius:10px;border:1px solid var(--border);background:var(--surface);color:var(--text);font-family:inherit;font-size:13.5px;font-weight:500;line-height:1.2;outline:none}
  input:focus{border-color:var(--accent)}
  .btn{width:100%;padding:10px 14px;border-radius:10px;border:1px solid transparent;font-family:inherit;font-size:13.5px;font-weight:700;line-height:1.2;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:8px;transition:filter .15s,background .15s}
  .btn:disabled{opacity:.5;cursor:default}
  .btn-primary{background:var(--accent);color:#141118}
  .btn-primary:hover:not(:disabled){filter:brightness(1.08)}
  .btn-secondary{background:var(--surface);color:var(--text);border-color:var(--border)}
  .btn-secondary:hover:not(:disabled){background:#2f2c3b}
  .btn-ghost{background:transparent;color:var(--muted)}
  .btn-ghost:hover:not(:disabled){color:var(--text)}
  .row{display:flex;gap:8px}
  .socials{display:grid;grid-template-columns:1fr 1fr;gap:8px}
  .err{color:var(--danger);font-size:12.5px;font-weight:600;min-height:16px}
  .ok{color:var(--ok);font-size:13px;font-weight:600}
  .hide{display:none!important}
</style>
</head>
<body>
<main class="card">
  <div class="brand">
    <svg class="logo" width="36" height="36" viewBox="0 0 128 128" fill="none" xmlns="http://www.w3.org/2000/svg"><circle cx="64" cy="64" r="64" fill="#FB74FE"/><path fill-rule="evenodd" clip-rule="evenodd" d="M64 0C99.3462 0 128 28.6538 128 64C128 99.3462 99.3462 128 64 128C28.6538 128 0 99.3462 0 64C0 28.6538 28.6538 0 64 0ZM64 7C32.5198 7 7 32.5198 7 64C7 95.4802 32.5198 121 64 121C95.4802 121 121 95.4802 121 64C121 32.5198 95.4802 7 64 7Z" fill="white" fill-opacity="0.5"/><path d="M51 87V41H81V51.5H62.1278V59.75H78.9222L76.5 70.25H62.1278V85L51 87Z" fill="#FFE866"/></svg>
    <div>
      <h1>Sign in to ${escapeHtml(params.client.name)}</h1>
      <p>Continue with your Fracital Account${params.deviceName ? ` · ${escapeHtml(params.deviceName)}` : ""}</p>
    </div>
  </div>

  <div id="loading"><p>Checking your session…</p></div>

  <section id="consent" class="hide" style="display:flex;flex-direction:column;gap:12px">
    <div class="user-box">
      <div id="avatar" class="avatar"></div>
      <div class="meta">
        <strong id="uname"></strong>
        <span id="uhandle"></span>
      </div>
    </div>
    <ul class="perms">
      <li>Access your Fracital profile, settings, saved library, and playlists</li>
      <li>Sync browser features with your account (passwords &amp; account deletion stay web-only)</li>
      <li>Revoke access anytime from <strong>about:account</strong></li>
    </ul>
    <button id="approve" class="btn btn-primary" type="button">Continue to ${escapeHtml(params.client.name)}</button>
    <div class="row">
      <button id="switch" class="btn btn-secondary" type="button">Switch account</button>
      <button id="cancel" class="btn btn-ghost" type="button">Cancel</button>
    </div>
  </section>

  <section id="signin" class="hide" style="display:flex;flex-direction:column;gap:12px">
    <div class="tabs">
      <button id="tab-in" class="tab active" type="button">Sign in</button>
      <button id="tab-up" class="tab" type="button">Create account</button>
    </div>
    <form id="email-form">
      <input id="f-name" class="hide" type="text" placeholder="Display name" autocomplete="name" maxlength="60">
      <input id="f-email" type="email" placeholder="Email" autocomplete="email" required>
      <input id="f-pass" type="password" placeholder="Password" autocomplete="current-password" minlength="8" maxlength="120" required>
      <button id="f-submit" class="btn btn-primary" type="submit">Sign in</button>
    </form>
    <div id="social-wrap" class="hide" style="display:flex;flex-direction:column;gap:8px">
      <p style="text-align:center">or continue with</p>
      <div id="socials" class="socials"></div>
    </div>
    <button id="cancel-out" class="btn btn-ghost" type="button">Cancel</button>
  </section>

  <section id="redirecting" class="hide" style="display:flex;flex-direction:column;gap:10px">
    <p class="ok">Approved! Returning you to ${escapeHtml(params.client.name)}…</p>
    <a id="manual-link" class="btn btn-primary" href="#" style="text-decoration:none">Open ${escapeHtml(params.client.name)}</a>
  </section>

  <div id="err" class="err" role="alert"></div>
</main>
<script>
const REQ = ${escapeForScript(payload)};
const $ = id => document.getElementById(id);
let mode = "in";

function show(id) {
  for (const s of ["loading", "consent", "signin", "redirecting"]) $(s).classList.toggle("hide", s !== id);
}
function setErr(msg) { $("err").textContent = msg || ""; }
function cancelFlow() {
  try {
    const u = new URL(REQ.redirect_uri);
    u.searchParams.set("error", "access_denied");
    u.searchParams.set("state", REQ.state);
    location.href = u.toString();
  } catch { window.close(); }
}

async function apiJson(url, opts) {
  const res = await fetch(url, { credentials: "include", ...opts, headers: { "Content-Type": "application/json", ...(opts && opts.headers || {}) } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || data.message || ("Request failed (" + res.status + ")"));
  return data;
}

async function loadState() {
  setErr("");
  show("loading");
  try {
    const me = await apiJson("/api/me", { method: "GET" });
    if (me && me.user) {
      $("uname").textContent = me.user.name || "Fracital User";
      $("uhandle").textContent = me.username ? "@" + me.username : (me.user.email || "");
      const av = $("avatar");
      av.textContent = "";
      if (me.user.image) {
        const img = document.createElement("img");
        img.src = me.user.image;
        img.className = "avatar";
        img.alt = "";
        av.replaceWith(img);
        img.id = "avatar";
      } else {
        av.textContent = (me.user.name || "F").slice(0, 1).toUpperCase();
      }
      show("consent");
      return;
    }
  } catch {}
  show("signin");
  loadOptions();
}

async function loadOptions() {
  try {
    const opts = await apiJson("/api/me/options", { method: "GET" });
    const list = (opts && Array.isArray(opts.social)) ? opts.social : [];
    const box = $("socials");
    box.innerHTML = "";
    const labels = { google: "Google", discord: "Discord", github: "GitHub", microsoft: "Microsoft" };
    for (const p of list) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-secondary";
      btn.textContent = labels[p] || p;
      btn.onclick = () => startSocial(p);
      box.appendChild(btn);
    }
    $("social-wrap").classList.toggle("hide", list.length === 0);
    const autoProvider = (new URLSearchParams(location.search).get("provider") || "").trim().toLowerCase();
    if (autoProvider && list.includes(autoProvider) && !window.__baAutoStarted) {
      window.__baAutoStarted = true;
      startSocial(autoProvider);
    }
  } catch {}
}

async function startSocial(provider) {
  setErr("");
  try {
    const u = new URL(location.href);
    u.searchParams.delete("provider");
    const back = u.pathname + u.search;
    const data = await apiJson("/api/auth/sign-in/social", {
      method: "POST",
      body: JSON.stringify({ provider, callbackURL: back, newUserCallbackURL: back, errorCallbackURL: back, disableRedirect: true }),
    });
    if (!data || !data.url) throw new Error("Couldn't start " + provider + " sign-in");
    location.href = data.url;
  } catch (e) { setErr(e.message); }
}

$("tab-in").onclick = () => {
  mode = "in";
  $("tab-in").classList.add("active");
  $("tab-up").classList.remove("active");
  $("f-name").classList.add("hide");
  $("f-name").required = false;
  $("f-pass").autocomplete = "current-password";
  $("f-submit").textContent = "Sign in";
  setErr("");
};
$("tab-up").onclick = () => {
  mode = "up";
  $("tab-up").classList.add("active");
  $("tab-in").classList.remove("active");
  $("f-name").classList.remove("hide");
  $("f-name").required = true;
  $("f-pass").autocomplete = "new-password";
  $("f-submit").textContent = "Create account";
  setErr("");
};

$("email-form").onsubmit = async e => {
  e.preventDefault();
  setErr("");
  $("f-submit").disabled = true;
  try {
    const email = $("f-email").value.trim();
    const password = $("f-pass").value;
    if (mode === "up") {
      await apiJson("/api/auth/sign-up/email", { method: "POST", body: JSON.stringify({ name: $("f-name").value.trim(), email, password }) });
    } else {
      await apiJson("/api/auth/sign-in/email", { method: "POST", body: JSON.stringify({ email, password, rememberMe: true }) });
    }
    await loadState();
  } catch (err) {
    setErr(err.message);
  } finally {
    $("f-submit").disabled = false;
  }
};

$("approve").onclick = async () => {
  setErr("");
  $("approve").disabled = true;
  try {
    const res = await apiJson("/api/auth/browser/authorize", { method: "POST", body: JSON.stringify(REQ) });
    $("manual-link").href = res.redirectUrl;
    show("redirecting");
    location.href = res.redirectUrl;
  } catch (err) {
    setErr(err.message);
    $("approve").disabled = false;
  }
};

$("switch").onclick = async () => {
  setErr("");
  await fetch("/api/auth/sign-out", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: "{}" }).catch(() => {});
  await loadState();
};
$("cancel").onclick = cancelFlow;
$("cancel-out").onclick = cancelFlow;
loadState();
</script>
</body>
</html>`;
}

export function renderBrowserAuthErrorPage(message: string): string {
	return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sign-in Error · Fracital</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;padding:20px;background:#121116;color:#f5f4f8;font:14px/1.5 system-ui,sans-serif}.card{max-width:400px;background:#1b1a22;border:1px solid #ffffff1a;border-radius:16px;padding:24px}h1{margin:0 0 8px;font-size:18px;color:#f87171}p{margin:0;color:#a4a0b5}</style>
</head>
<body><div class="card"><h1>Invalid browser sign-in request</h1><p>${escapeHtml(message)}</p></div></body></html>`;
}

/** Validates GET /browser-auth query params and returns rendered HTML + status code. */
export function handleBrowserAuthPageRequest(c: Context): Response {
	c.header("Cache-Control", "no-store");
	c.header("X-Frame-Options", "DENY");
	c.header("Content-Security-Policy", "frame-ancestors 'none'");
	c.header("Referrer-Policy", "no-referrer");

	const clientId = (c.req.query("client_id") || "").trim();
	const redirectUri = (c.req.query("redirect_uri") || "").trim();
	const codeChallenge = (c.req.query("code_challenge") || "").trim();
	const method = (c.req.query("code_challenge_method") || "S256").trim();
	const state = (c.req.query("state") || "").trim();
	const deviceName = (c.req.query("device_name") || "").trim().slice(0, 80);

	const client = findBrowserClient(clientId);
	if (!client) return c.html(renderBrowserAuthErrorPage("Unrecognized browser client_id."), 400);
	if (!isAllowedRedirectUri(client, redirectUri)) return c.html(renderBrowserAuthErrorPage("The requested redirect_uri is not allowed for this browser."), 400);
	if (method !== "S256" || !PKCE_CHALLENGE_RE.test(codeChallenge)) return c.html(renderBrowserAuthErrorPage("A valid PKCE S256 code_challenge is required."), 400);
	if (state.length < 8 || state.length > 200) return c.html(renderBrowserAuthErrorPage("A state parameter (8–200 characters) is required."), 400);

	return c.html(renderBrowserAuthPage({ client, redirectUri, codeChallenge, state, deviceName }), 200);
}

type SessionAuth = { api: { getSession: (o: { headers: Headers }) => Promise<{ user: Env["Variables"]["user"] } | null> } };
type Deps = { init: () => Promise<{ pool: Pool; auth: SessionAuth } | null>; down: (c: Context) => Response };

/** Registers `/api/auth/browser/*` routes (must be mounted ahead of `/api/auth/*`). */
export function registerBrowserAuthPublicRoutes(app: Hono<Env>, { init, down }: Deps) {
	const tokenHits = new Map<string, number[]>();
	const authHits = new Map<string, number[]>();
	const hitLimit = (map: Map<string, number[]>, key: string, max: number) => {
		const now = Date.now();
		const list = (map.get(key) ?? []).filter(t => now - t < RATE_WINDOW_MS);
		if (list.length >= max) {
			map.set(key, list);
			return false;
		}
		list.push(now);
		map.set(key, list);
		return true;
	};

	// Issues a single-use PKCE authorization code for an already-signed-in web session (never via Bearer token).
	app.post("/api/auth/browser/authorize", async c => {
		const ctx = await init();
		if (!ctx) return down(c);
		const session = await ctx.auth.api.getSession({ headers: c.req.raw.headers }).catch(() => null);
		if (!session) return c.json({ error: "Not signed in" }, 401);
		if (await isBanned(ctx.pool, session.user.id)) return c.json({ error: "This account has been banned" }, 403);
		if (!hitLimit(authHits, session.user.id, AUTHORIZE_RATE_MAX)) {
			return c.json({ error: "Too many sign-in attempts — wait a few minutes and try again." }, 429);
		}

		const parsed = authorizeSchema.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || "Invalid authorization request" }, 400);
		const d = parsed.data;
		const client = findBrowserClient(d.client_id);
		if (!client) return c.json({ error: "Unknown browser client_id" }, 400);
		if (!isAllowedRedirectUri(client, d.redirect_uri)) return c.json({ error: "Disallowed redirect_uri" }, 400);

		const code = randomBytes(32).toString("base64url");
		const codeHash = sha256Hex(code);
		const expiresAt = new Date(Date.now() + AUTH_CODE_TTL_MS);

		await ctx.pool.query("delete from fracital_browser_auth_codes where expires_at < now()");
		await ctx.pool.query(
			`insert into fracital_browser_auth_codes (code_hash, user_id, client_id, client_name, redirect_uri, code_challenge, scope, device_name, expires_at)
			 values ($1, $2, $3, $4, $5, $6, 'account', $7, $8)`,
			[codeHash, session.user.id, client.id, client.name, d.redirect_uri, d.code_challenge, d.device_name, expiresAt],
		);

		const cb = new URL(d.redirect_uri);
		cb.searchParams.set("code", code);
		cb.searchParams.set("state", d.state);
		c.header("Cache-Control", "no-store");
		return c.json({ redirectUrl: cb.toString(), expiresIn: Math.floor(AUTH_CODE_TTL_MS / 1000) });
	});

	// Exchanges a single-use authorization code + PKCE verifier for a long-lived revocable Bearer token.
	app.post("/api/auth/browser/token", async c => {
		const ctx = await init();
		if (!ctx) return down(c);
		const ip = clientRealIp(c.req.raw.headers) || "unknown";
		if (!hitLimit(tokenHits, ip, TOKEN_RATE_MAX)) {
			return c.json({ error: "Too many token requests — wait a few minutes and try again." }, 429);
		}

		const parsed = tokenExchangeSchema.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || "Invalid token request" }, 400);
		const d = parsed.data;

		const client = findBrowserClient(d.client_id);
		if (!client || !isAllowedRedirectUri(client, d.redirect_uri)) {
			return c.json({ error: "Invalid client_id or redirect_uri" }, 400);
		}

		const codeHash = sha256Hex(d.code);
		// Atomic single-use burn: even racing requests can only redeem the code once.
		const { rows } = await ctx.pool.query<{
			user_id: string;
			client_id: string;
			client_name: string;
			redirect_uri: string;
			code_challenge: string;
			scope: string;
			device_name: string;
			expires_at: Date;
		}>("delete from fracital_browser_auth_codes where code_hash = $1 returning user_id, client_id, client_name, redirect_uri, code_challenge, scope, device_name, expires_at", [codeHash]);

		const rec = rows[0];
		if (!rec || rec.expires_at.getTime() <= Date.now()) {
			return c.json({ error: "Invalid or expired authorization code" }, 400);
		}
		if (rec.client_id !== d.client_id || rec.redirect_uri !== d.redirect_uri) {
			return c.json({ error: "Authorization code does not match client_id or redirect_uri" }, 400);
		}
		if (!verifyPkceS256(d.code_verifier, rec.code_challenge)) {
			return c.json({ error: "PKCE code_verifier mismatch" }, 400);
		}
		if (await isBanned(ctx.pool, rec.user_id)) {
			return c.json({ error: "This account has been banned" }, 403);
		}

		const { rows: userRows } = await ctx.pool.query<{ id: string; name: string; email: string; image: string | null }>('select id, name, email, image from "user" where id = $1', [rec.user_id]);
		const user = userRows[0];
		if (!user) return c.json({ error: "Account not found" }, 404);
		const meta = await userMeta(ctx.pool, user);

		const tokenId = randomBytes(16).toString("hex");
		const accessToken = `${BROWSER_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
		const tokenHash = sha256Hex(accessToken);
		const expiresAt = new Date(Date.now() + TOKEN_TTL_S * 1000);
		const deviceName = (d.device_name?.trim() || rec.device_name || "").slice(0, 80);

		await ctx.pool.query(
			`insert into fracital_browser_tokens (id, token_hash, user_id, client_id, client_name, device_name, scope, expires_at)
			 values ($1, $2, $3, $4, $5, $6, $7, $8)`,
			[tokenId, tokenHash, user.id, rec.client_id, rec.client_name, deviceName, rec.scope, expiresAt],
		);

		c.header("Cache-Control", "no-store");
		return c.json({
			token_type: "Bearer",
			access_token: accessToken,
			expires_in: TOKEN_TTL_S,
			expires_at: expiresAt.toISOString(),
			scope: rec.scope,
			token_id: tokenId,
			user: {
				id: user.id,
				name: user.name,
				username: meta.username,
				image: user.image,
				premium: meta.premium,
			},
		});
	});

	// Revokes the presented Bearer token (called by the browser on sign-out).
	app.post("/api/auth/browser/revoke", async c => {
		const ctx = await init();
		if (!ctx) return down(c);
		const fromHeader = parseBearerBrowserToken(c.req.header("authorization"));
		const body = await c.req.json().catch(() => null);
		const fromBody = body && typeof body === "object" && typeof (body as { token?: unknown }).token === "string" ? (body as { token: string }).token.trim() : null;
		const rawToken = fromHeader || (fromBody && fromBody.startsWith(BROWSER_TOKEN_PREFIX) ? fromBody : null);
		if (!rawToken) return c.json({ ok: true });
		await ctx.pool.query("update fracital_browser_tokens set revoked_at = now() where token_hash = $1 and revoked_at is null", [sha256Hex(rawToken)]).catch(() => undefined);
		c.header("Cache-Control", "no-store");
		return c.json({ ok: true });
	});
}

/** Registers `/api/me/browser-tokens*` management routes (mounted behind `requireUser`). */
export function registerBrowserAuthMeRoutes(app: Hono<Env>) {
	app.get("/api/me/browser-tokens", async c => {
		const pool = c.get("pool");
		const userId = c.get("user").id;
		try {
			const { rows } = await pool.query<{
				id: string;
				client_id: string;
				client_name: string;
				device_name: string;
				scope: string;
				created_at: Date;
				last_used_at: Date;
				expires_at: Date;
			}>(
				`select id, client_id, client_name, device_name, scope, created_at, last_used_at, expires_at
				 from fracital_browser_tokens
				 where user_id = $1 and revoked_at is null and expires_at > now()
				 order by last_used_at desc, created_at desc`,
				[userId],
			);
			return c.json({
				tokens: rows.map(r => ({
					id: r.id,
					clientId: r.client_id,
					clientName: r.client_name,
					deviceName: r.device_name,
					scope: r.scope,
					createdAt: r.created_at.toISOString(),
					lastUsedAt: r.last_used_at.toISOString(),
					expiresAt: r.expires_at.toISOString(),
				})),
			});
		} catch (err) {
			if (isReadOnlySchemaMismatch(err)) return c.json({ tokens: [] });
			throw err;
		}
	});

	app.delete("/api/me/browser-tokens/:id", async c => {
		const { rowCount } = await c.get("pool").query("update fracital_browser_tokens set revoked_at = now() where id = $1 and user_id = $2 and revoked_at is null", [c.req.param("id"), c.get("user").id]);
		return rowCount ? c.json({ ok: true }) : c.json({ error: "Token not found" }, 404);
	});
}

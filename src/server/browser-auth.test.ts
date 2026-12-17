import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import type { Pool } from "pg";
import type { Env } from "./accounts.ts";
import {
	BROWSER_TOKEN_PREFIX,
	findBrowserClient,
	handleBrowserAuthPageRequest,
	isAllowedRedirectUri,
	isBlockedForBrowserToken,
	parseBearerBrowserToken,
	pkceChallengeS256,
	registerBrowserAuthMeRoutes,
	registerBrowserAuthPublicRoutes,
	resolveBrowserClients,
	resolveBrowserTokenUser,
	verifyPkceS256,
} from "./browser-auth.ts";

test("PKCE S256 verification accepts matching verifier and rejects wrong or malformed inputs", () => {
	const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk_extra12345";
	const challenge = pkceChallengeS256(verifier);
	assert.equal(verifyPkceS256(verifier, challenge), true);
	assert.equal(verifyPkceS256(`${verifier}x`, challenge), false);
	assert.equal(verifyPkceS256("too-short", challenge), false);
	assert.equal(verifyPkceS256(verifier, "short"), false);
});

test("isAllowedRedirectUri allows loopback and registered custom schemes and blocks external web hosts", () => {
	const client = findBrowserClient("fracital-browser");
	assert.ok(client);
	assert.equal(isAllowedRedirectUri(client, "http://127.0.0.1:41234/callback"), true);
	assert.equal(isAllowedRedirectUri(client, "http://localhost:8765/auth/cb"), true);
	assert.equal(isAllowedRedirectUri(client, "fracital-browser://auth/callback"), true);
	assert.equal(isAllowedRedirectUri(client, "fracital://login"), true);

	// External sites, fragments, credentials, and dangerous schemes are rejected.
	assert.equal(isAllowedRedirectUri(client, "https://evil.example/callback"), false);
	assert.equal(isAllowedRedirectUri(client, "http://127.0.0.1/no-port"), false);
	assert.equal(isAllowedRedirectUri(client, "fracital-browser://auth#frag"), false);
	assert.equal(isAllowedRedirectUri(client, "http://user:pass@127.0.0.1:9000/cb"), false);
	assert.equal(isAllowedRedirectUri(client, "javascript:alert(1)"), false);
	assert.equal(isAllowedRedirectUri(client, "otherbrowser://callback"), false);

	const custom = resolveBrowserClients(JSON.stringify([{ id: "rust-cef", name: "Rust CEF", schemes: ["rustcef", "https", "javascript"], allowLoopback: true }]));
	const cef = custom.find(c => c.id === "rust-cef");
	assert.ok(cef);
	assert.deepEqual(cef.schemes, ["rustcef"]);
	assert.equal(isAllowedRedirectUri(cef, "rustcef://auth"), true);
	assert.equal(isAllowedRedirectUri(cef, "https://evil.example/cb"), false);
});

test("parseBearerBrowserToken and isBlockedForBrowserToken enforce token format and web-only routes", () => {
	const good = `${BROWSER_TOKEN_PREFIX}${"a".repeat(43)}`;
	assert.equal(parseBearerBrowserToken(`Bearer ${good}`), good);
	assert.equal(parseBearerBrowserToken(`bearer ${good}`), good);
	assert.equal(parseBearerBrowserToken("Bearer not-a-browser-token"), null);
	assert.equal(parseBearerBrowserToken("Basic abcdef"), null);

	assert.equal(isBlockedForBrowserToken("POST", "/api/me/password"), true);
	assert.equal(isBlockedForBrowserToken("POST", "/api/me/delete/confirm"), true);
	assert.equal(isBlockedForBrowserToken("DELETE", "/api/me/accounts/discord"), true);
	assert.equal(isBlockedForBrowserToken("DELETE", "/api/me/browser-tokens/abc"), true);
	assert.equal(isBlockedForBrowserToken("GET", "/api/me"), false);
	assert.equal(isBlockedForBrowserToken("PUT", "/api/me/settings"), false);
});

test("full PKCE browser auth flow: page -> authorize -> token exchange -> resolve -> revoke", async () => {
	const codes = new Map<string, Record<string, unknown>>();
	const tokens = new Map<string, Record<string, unknown>>();
	const now = new Date();

	const mockPool = {
		query: async (sql: string, params: unknown[] = []) => {
			const norm = sql.replace(/\s+/g, " ").trim().toLowerCase();
			if (norm.startsWith("select 1 from fracital_user_meta where user_id = $1 and banned_at is not null")) {
				return { rows: [] };
			}
			if (norm.startsWith("delete from fracital_browser_auth_codes where expires_at < now()")) {
				return { rowCount: 0, rows: [] };
			}
			if (norm.startsWith("insert into fracital_browser_auth_codes")) {
				const [code_hash, user_id, client_id, client_name, redirect_uri, code_challenge, device_name, expires_at] = params;
				codes.set(String(code_hash), { code_hash, user_id, client_id, client_name, redirect_uri, code_challenge, scope: "account", device_name, expires_at });
				return { rowCount: 1, rows: [] };
			}
			if (norm.startsWith("delete from fracital_browser_auth_codes where code_hash = $1 returning")) {
				const key = String(params[0]);
				const row = codes.get(key);
				codes.delete(key);
				return { rowCount: row ? 1 : 0, rows: row ? [row] : [] };
			}
			if (norm.startsWith('select id, name, email, image from "user" where id = $1')) {
				return { rows: [{ id: "u1", name: "Ada", email: "ada@example.com", image: null }] };
			}
			if (norm.includes("fracital_user_meta m")) {
				return { rows: [{ role: null, username: "ada", admin_premium: false, promo_until: null, paid: false, had_premium: false, banned_at: null, ban_reason: null }] };
			}
			if (norm.startsWith("insert into fracital_browser_tokens")) {
				const [id, token_hash, user_id, client_id, client_name, device_name, scope, expires_at] = params;
				tokens.set(String(token_hash), { id, token_hash, user_id, client_id, client_name, device_name, scope, created_at: now, last_used_at: now, expires_at, revoked_at: null });
				return { rowCount: 1, rows: [] };
			}
			if (norm.startsWith("select t.id as token_id")) {
				const row = tokens.get(String(params[0]));
				if (!row || row.revoked_at) return { rows: [] };
				return {
					rows: [
						{
							token_id: row.id,
							client_id: row.client_id,
							last_used_at: row.last_used_at,
							id: "u1",
							name: "Ada",
							email: "ada@example.com",
							emailVerified: true,
							image: null,
							createdAt: now,
							updatedAt: now,
						},
					],
				};
			}
			if (norm.startsWith("update fracital_browser_tokens set revoked_at = now() where token_hash = $1")) {
				const row = tokens.get(String(params[0]));
				if (row && !row.revoked_at) {
					row.revoked_at = new Date();
					return { rowCount: 1, rows: [] };
				}
				return { rowCount: 0, rows: [] };
			}
			if (norm.startsWith("select id, client_id, client_name, device_name")) {
				const list = [...tokens.values()].filter(t => t.user_id === params[0] && !t.revoked_at);
				return { rows: list };
			}
			return { rows: [], rowCount: 0 };
		},
	} as unknown as Pool;

	let signedIn = true;
	const app = new Hono<Env>();
	app.get("/browser-auth", c => handleBrowserAuthPageRequest(c));
	registerBrowserAuthPublicRoutes(app, {
		init: async () => ({
			pool: mockPool,
			auth: {
				api: {
					getSession: async () => (signedIn ? { user: { id: "u1", name: "Ada", email: "ada@example.com" } } : null),
				},
			},
		}),
		down: c => c.json({ error: "down" }, 503),
	});
	app.use("/api/me/*", async (c, next) => {
		c.set("user", { id: "u1", name: "Ada", email: "ada@example.com" });
		c.set("pool", mockPool);
		await next();
	});
	registerBrowserAuthMeRoutes(app);

	const verifier = "RustCefBrowserVerifier_0123456789_abcdefghijk";
	const challenge = pkceChallengeS256(verifier);
	const redirectUri = "fracital-browser://auth/callback";
	const state = "state-nonce-123456";

	// Bad redirect_uri is rejected on GET /browser-auth.
	const badPage = await app.request(`http://localhost/browser-auth?client_id=fracital-browser&redirect_uri=${encodeURIComponent("https://evil.example/cb")}&code_challenge=${challenge}&code_challenge_method=S256&state=${state}`);
	assert.equal(badPage.status, 400);

	// Valid GET /browser-auth returns frame-protected consent page.
	const okPage = await app.request(`http://localhost/browser-auth?client_id=fracital-browser&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${challenge}&code_challenge_method=S256&state=${state}&device_name=macOS`);
	assert.equal(okPage.status, 200);
	assert.equal(okPage.headers.get("x-frame-options"), "DENY");
	assert.ok((await okPage.text()).includes("Sign in to Fracital Browser"));

	// Authorize requires a web session.
	signedIn = false;
	const unauth = await app.request("http://localhost/api/auth/browser/authorize", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ client_id: "fracital-browser", redirect_uri: redirectUri, code_challenge: challenge, state }),
	});
	assert.equal(unauth.status, 401);

	// Signed-in authorize mints a single-use code on the callback URL.
	signedIn = true;
	const authRes = await app.request("http://localhost/api/auth/browser/authorize", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ client_id: "fracital-browser", redirect_uri: redirectUri, code_challenge: challenge, state, device_name: "macOS" }),
	});
	assert.equal(authRes.status, 200);
	const { redirectUrl } = (await authRes.json()) as { redirectUrl: string };
	const cb = new URL(redirectUrl);
	assert.equal(cb.protocol, "fracital-browser:");
	assert.equal(cb.searchParams.get("state"), state);
	const code = cb.searchParams.get("code") || "";
	assert.ok(code.length >= 20);

	// Exchange code with valid verifier succeeds and issues frb_... Bearer token.
	const tokRes = await app.request("http://localhost/api/auth/browser/token", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ client_id: "fracital-browser", redirect_uri: redirectUri, code, code_verifier: verifier }),
	});
	assert.equal(tokRes.status, 200);
	const tokData = (await tokRes.json()) as { token_type: string; access_token: string; user: { id: string; username: string } };
	assert.equal(tokData.token_type, "Bearer");
	assert.ok(tokData.access_token.startsWith(BROWSER_TOKEN_PREFIX));
	assert.equal(tokData.user.username, "ada");

	// Replaying the same code fails (atomic single-use).
	const replay = await app.request("http://localhost/api/auth/browser/token", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ client_id: "fracital-browser", redirect_uri: redirectUri, code, code_verifier: verifier }),
	});
	assert.equal(replay.status, 400);

	// Bearer token resolves to the user and shows up in /api/me/browser-tokens.
	const resolved = await resolveBrowserTokenUser(mockPool, tokData.access_token);
	assert.equal(resolved?.id, "u1");
	const listRes = await app.request("http://localhost/api/me/browser-tokens");
	assert.equal(listRes.status, 200);
	const listed = (await listRes.json()) as { tokens: { clientId: string; deviceName: string }[] };
	assert.equal(listed.tokens.length, 1);
	assert.equal(listed.tokens[0].deviceName, "macOS");

	// Revoking via /api/auth/browser/revoke immediately invalidates the token.
	const revRes = await app.request("http://localhost/api/auth/browser/revoke", {
		method: "POST",
		headers: { authorization: `Bearer ${tokData.access_token}` },
	});
	assert.equal(revRes.status, 200);
	assert.equal(await resolveBrowserTokenUser(mockPool, tokData.access_token), null);
});

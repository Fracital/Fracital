/*
 * test_browser_auth.c - Unit & end-to-end tests for native/custom browser
 * OAuth 2.0 + PKCE (S256) sign-in and revocable Bearer tokens in bot-c.
 */
#define _POSIX_C_SOURCE 200809L

#include "fracital_accounts.h"
#include "fracital_api.h"
#include "fracital_bot_abi.h"
#include "fracital_browser_auth.h"
#include "module_internal.h"

#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

extern const fb_feature_module *fracital_bot_feature_v1(void);

typedef struct mock_code_row {
	int active;
	char code_hash[68];
	char user_id[64];
	char client_id[68];
	char client_name[96];
	char redirect_uri[544];
	char code_challenge[160];
	char scope[32];
	char device_name[96];
	int64_t expires_sec;
} mock_code_row;

typedef struct mock_tok_row {
	int active;
	int revoked;
	char id[68];
	char token_hash[68];
	char user_id[64];
	char client_id[68];
	char client_name[96];
	char device_name[96];
	char scope[32];
	int64_t last_used_sec;
	int64_t expires_sec;
} mock_tok_row;

typedef struct mock_env {
	uint64_t now_ms;
	int64_t wall_sec;

	char user_id[64];
	char user_name[64];
	char user_email[128];
	char user_username[64];
	char session_token[96];
	int banned;

	mock_code_row codes[16];
	mock_tok_row tokens[16];
} mock_env;

static uint64_t mock_now_ms(void *ud) {
	return ((mock_env *)ud)->now_ms;
}

static int64_t mock_wall_sec(void *ud) {
	return ((mock_env *)ud)->wall_sec;
}

static void pg_fill(hw_app_pg_result *out, size_t nrows, size_t ncols, const char *const *vals) {
	memset(out, 0, sizeof(*out));
	if (nrows == 0 || ncols == 0) return;
	out->rows = calloc(nrows, sizeof(hw_app_pg_row));
	assert(out->rows != NULL);
	out->row_count = nrows;
	for (size_t r = 0; r < nrows; r++) {
		out->rows[r].cols = calloc(ncols, sizeof(char *));
		assert(out->rows[r].cols != NULL);
		out->rows[r].col_count = ncols;
		for (size_t c = 0; c < ncols; c++) {
			const char *v = vals[r * ncols + c];
			out->rows[r].cols[c] = v ? strdup(v) : NULL;
		}
	}
}

static int mock_pg_exec(void *impl, const char *sql, int nparams,
                        const char *const *params, hw_app_pg_result *out) {
	(void)nparams;
	mock_env *e = impl;
	memset(out, 0, sizeof(*out));

	if (strstr(sql, "CREATE TABLE") != NULL || strstr(sql, "CREATE INDEX") != NULL) {
		return 0;
	}

	/* Session auth */
	if (strstr(sql, "FROM \"session\" s") != NULL) {
		if (params[0] && strcmp(params[0], e->session_token) == 0) {
			char exp_s[32];
			snprintf(exp_s, sizeof(exp_s), "%lld", (long long)(e->wall_sec + 3600));
			const char *v[8] = {
				"sess-1", e->session_token, exp_s,
				e->user_id, e->user_name, e->user_email, "t", ""
			};
			pg_fill(out, 1, 8, v);
		}
		return 0;
	}

	/* User meta */
	if (strstr(sql, "LEFT JOIN fracital_user_meta m") != NULL) {
		const char *v[8] = {
			"user", e->banned ? "t" : "f", e->user_username,
			"t", "f", "f", "", "t"
		};
		pg_fill(out, 1, 8, v);
		return 0;
	}

	/* Discord linked id */
	if (strstr(sql, "FROM \"account\"") != NULL) {
		return 0;
	}

	/* User lookup by id */
	if (strstr(sql, "FROM \"user\" WHERE id = $1") != NULL) {
		if (params[0] && strcmp(params[0], e->user_id) == 0) {
			const char *v[4] = { e->user_id, e->user_name, e->user_email, "" };
			pg_fill(out, 1, 4, v);
		}
		return 0;
	}

	/* Own profile GET (for testing Bearer auth on /api/me/profile) */
	if (strstr(sql, "FROM fracital_profiles WHERE user_id = $1") != NULL) {
		const char *v[4] = { "Browser dev", "", "#fb74fe", "f" };
		pg_fill(out, 1, 4, v);
		return 0;
	}

	/* Browser auth codes: prune, insert, atomic delete-returning */
	if (strstr(sql, "DELETE FROM fracital_browser_auth_codes WHERE expires_at") != NULL) {
		for (size_t i = 0; i < 16; i++) {
			if (e->codes[i].active && e->codes[i].expires_sec < e->wall_sec) {
				e->codes[i].active = 0;
			}
		}
		return 0;
	}
	if (strstr(sql, "INSERT INTO fracital_browser_auth_codes") != NULL) {
		for (size_t i = 0; i < 16; i++) {
			if (!e->codes[i].active) {
				e->codes[i].active = 1;
				snprintf(e->codes[i].code_hash, sizeof(e->codes[i].code_hash), "%s", params[0]);
				snprintf(e->codes[i].user_id, sizeof(e->codes[i].user_id), "%s", params[1]);
				snprintf(e->codes[i].client_id, sizeof(e->codes[i].client_id), "%s", params[2]);
				snprintf(e->codes[i].client_name, sizeof(e->codes[i].client_name), "%s", params[3]);
				snprintf(e->codes[i].redirect_uri, sizeof(e->codes[i].redirect_uri), "%s", params[4]);
				snprintf(e->codes[i].code_challenge, sizeof(e->codes[i].code_challenge), "%s", params[5]);
				snprintf(e->codes[i].scope, sizeof(e->codes[i].scope), "account");
				snprintf(e->codes[i].device_name, sizeof(e->codes[i].device_name), "%s", params[6]);
				e->codes[i].expires_sec = e->wall_sec + FB_BROWSER_CODE_TTL_SEC;
				return 0;
			}
		}
		return -1;
	}
	if (strstr(sql, "DELETE FROM fracital_browser_auth_codes WHERE code_hash = $1") != NULL) {
		for (size_t i = 0; i < 16; i++) {
			if (e->codes[i].active && strcmp(e->codes[i].code_hash, params[0]) == 0) {
				e->codes[i].active = 0;
				char exp_s[32];
				snprintf(exp_s, sizeof(exp_s), "%lld", (long long)e->codes[i].expires_sec);
				const char *v[8] = {
					e->codes[i].user_id, e->codes[i].client_id, e->codes[i].client_name,
					e->codes[i].redirect_uri, e->codes[i].code_challenge,
					e->codes[i].scope, e->codes[i].device_name, exp_s
				};
				pg_fill(out, 1, 8, v);
				return 0;
			}
		}
		return 0;
	}

	/* Browser tokens: insert, authenticate, touch, list, revoke */
	if (strstr(sql, "INSERT INTO fracital_browser_tokens") != NULL) {
		for (size_t i = 0; i < 16; i++) {
			if (!e->tokens[i].active) {
				e->tokens[i].active = 1;
				e->tokens[i].revoked = 0;
				snprintf(e->tokens[i].id, sizeof(e->tokens[i].id), "%s", params[0]);
				snprintf(e->tokens[i].token_hash, sizeof(e->tokens[i].token_hash), "%s", params[1]);
				snprintf(e->tokens[i].user_id, sizeof(e->tokens[i].user_id), "%s", params[2]);
				snprintf(e->tokens[i].client_id, sizeof(e->tokens[i].client_id), "%s", params[3]);
				snprintf(e->tokens[i].client_name, sizeof(e->tokens[i].client_name), "%s", params[4]);
				snprintf(e->tokens[i].device_name, sizeof(e->tokens[i].device_name), "%s", params[5]);
				snprintf(e->tokens[i].scope, sizeof(e->tokens[i].scope), "%s", params[6]);
				e->tokens[i].last_used_sec = e->wall_sec;
				e->tokens[i].expires_sec = e->wall_sec + FB_BROWSER_TOKEN_TTL_SEC;
				return 0;
			}
		}
		return -1;
	}
	if (strstr(sql, "FROM fracital_browser_tokens t") != NULL) {
		for (size_t i = 0; i < 16; i++) {
			if (e->tokens[i].active && !e->tokens[i].revoked &&
			    strcmp(e->tokens[i].token_hash, params[0]) == 0 &&
			    e->tokens[i].expires_sec > e->wall_sec) {
				char lu_s[32], exp_s[32];
				snprintf(lu_s, sizeof(lu_s), "%lld", (long long)e->tokens[i].last_used_sec);
				snprintf(exp_s, sizeof(exp_s), "%lld", (long long)e->tokens[i].expires_sec);
				const char *v[8] = {
					e->tokens[i].id, lu_s, exp_s,
					e->user_id, e->user_name, e->user_email, "t", ""
				};
				pg_fill(out, 1, 8, v);
				return 0;
			}
		}
		return 0;
	}
	if (strstr(sql, "UPDATE fracital_browser_tokens SET last_used_at") != NULL) {
		return 0;
	}
	if (strstr(sql, "UPDATE fracital_browser_tokens SET revoked_at = NOW() WHERE token_hash = $1") != NULL) {
		for (size_t i = 0; i < 16; i++) {
			if (e->tokens[i].active && !e->tokens[i].revoked &&
			    strcmp(e->tokens[i].token_hash, params[0]) == 0) {
				e->tokens[i].revoked = 1;
			}
		}
		return 0;
	}
	if (strstr(sql, "UPDATE fracital_browser_tokens SET revoked_at = NOW() WHERE id = $1") != NULL) {
		for (size_t i = 0; i < 16; i++) {
			if (e->tokens[i].active && !e->tokens[i].revoked &&
			    strcmp(e->tokens[i].id, params[0]) == 0 &&
			    strcmp(e->tokens[i].user_id, params[1]) == 0) {
				e->tokens[i].revoked = 1;
				const char *v[1] = { e->tokens[i].id };
				pg_fill(out, 1, 1, v);
				return 0;
			}
		}
		return 0;
	}
	if (strstr(sql, "FROM fracital_browser_tokens") != NULL) {
		const char *vals[8 * 16];
		size_t n = 0;
		for (size_t i = 0; i < 16; i++) {
			if (e->tokens[i].active && !e->tokens[i].revoked &&
			    strcmp(e->tokens[i].user_id, params[0]) == 0) {
				vals[n * 8 + 0] = e->tokens[i].id;
				vals[n * 8 + 1] = e->tokens[i].client_id;
				vals[n * 8 + 2] = e->tokens[i].client_name;
				vals[n * 8 + 3] = e->tokens[i].device_name;
				vals[n * 8 + 4] = e->tokens[i].scope;
				vals[n * 8 + 5] = "2026-12-16T06:00:00Z";
				vals[n * 8 + 6] = "2026-12-16T06:00:00Z";
				vals[n * 8 + 7] = "2027-03-16T06:00:00Z";
				n++;
			}
		}
		if (n > 0) pg_fill(out, n, 8, vals);
		return 0;
	}

	return 0;
}

static int do_http(const fb_feature_module *mod, void *st,
                   const char *method, const char *path, const char *query,
                   const char *body, const hw_app_header *hdrs, size_t hdr_count,
                   hw_app_http_resp *resp) {
	hw_app_http_req req;
	memset(&req, 0, sizeof(req));
	req.method = method;
	req.path = path;
	req.query = query;
	req.host = "fracit.al";
	req.client_ip = "203.0.113.10";
	req.body = (const uint8_t *)body;
	req.body_len = body ? strlen(body) : 0;
	req.headers = hdrs;
	req.header_count = hdr_count;
	memset(resp, 0, sizeof(*resp));
	return mod->on_http(st, &req, resp);
}

static void free_resp(hw_app_http_resp *resp) {
	if (resp->body && resp->body != resp->inline_body) free(resp->body);
	memset(resp, 0, sizeof(*resp));
}

int main(void) {
	/* 1. PKCE S256 RFC 7636 test vector + negative tests. */
	const char *rfc_verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
	const char *rfc_challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
	char calc[64];
	assert(fb_pkce_challenge_s256(rfc_verifier, calc, sizeof(calc)) == 0);
	assert(strcmp(calc, rfc_challenge) == 0);
	assert(fb_pkce_verify_s256(rfc_verifier, rfc_challenge) == 1);
	assert(fb_pkce_verify_s256("wrong-verifier-aaaaaaaaaaaaaaaaaaaaaaaaaaaa", rfc_challenge) == 0);
	assert(fb_pkce_verify_s256("too-short", rfc_challenge) == 0);

	/* 2. Client registry + strict redirect URI allowlist. */
	fb_browser_client cli;
	assert(fb_browser_find_client("fracital-browser", "", &cli) == 1);
	assert(fb_browser_find_client("unknown-app", "", &cli) == 0);
	assert(fb_browser_redirect_allowed(&cli, "http://127.0.0.1:43210/cb") == 1);
	assert(fb_browser_redirect_allowed(&cli, "http://localhost:8999/auth") == 1);
	assert(fb_browser_redirect_allowed(&cli, "http://[::1]:5555/cb") == 1);
	assert(fb_browser_redirect_allowed(&cli, "fracital-browser://auth/callback") == 1);
	assert(fb_browser_redirect_allowed(&cli, "http://127.0.0.1/no-port") == 0);
	assert(fb_browser_redirect_allowed(&cli, "https://evil.example/cb") == 0);
	assert(fb_browser_redirect_allowed(&cli, "http://127.0.0.1:4321/cb#frag") == 0);
	assert(fb_browser_redirect_allowed(&cli, "http://user@127.0.0.1:4321/cb") == 0);
	assert(fb_browser_redirect_allowed(&cli, "javascript:alert(1)") == 0);
	assert(fb_browser_redirect_allowed(&cli, "data:text/html,hi") == 0);

	const char *custom_env =
		"[{\"id\":\"nova-cef\",\"name\":\"Nova Browser\",\"schemes\":[\"nova\",\"javascript\"],"
		"\"allowLoopback\":false,\"redirectUris\":[\"https://exact.local/cb\"]}]";
	assert(fb_browser_find_client("nova-cef", custom_env, &cli) == 1);
	assert(strcmp(cli.name, "Nova Browser") == 0);
	assert(fb_browser_redirect_allowed(&cli, "nova://cb") == 1);
	assert(fb_browser_redirect_allowed(&cli, "https://exact.local/cb") == 1);
	assert(fb_browser_redirect_allowed(&cli, "http://127.0.0.1:4321/cb") == 0);
	assert(fb_browser_redirect_allowed(&cli, "javascript:alert(1)") == 0);

	/* 3. Sensitive route blocklist for Bearer tokens. */
	assert(fb_browser_route_blocked("POST", "/api/me/password") == 1);
	assert(fb_browser_route_blocked("POST", "/api/me/delete/confirm") == 1);
	assert(fb_browser_route_blocked("POST", "/api/auth/browser/authorize") == 1);
	assert(fb_browser_route_blocked("DELETE", "/api/me/browser-tokens/abc") == 1);
	assert(fb_browser_route_blocked("GET", "/api/me/browser-tokens") == 0);
	assert(fb_browser_route_blocked("GET", "/api/me/profile") == 0);

	/* 4. Full HTTP end-to-end PKCE flow through fracital_bot_feature_v1(). */
	setenv("BETTER_AUTH_SECRET", "test-browser-auth-secret", 1);

	mock_env env;
	memset(&env, 0, sizeof(env));
	env.now_ms = 1000000ULL;
	env.wall_sec = 1765865000LL;
	snprintf(env.user_id, sizeof(env.user_id), "user-cef-1");
	snprintf(env.user_name, sizeof(env.user_name), "Snoot");
	snprintf(env.user_email, sizeof(env.user_email), "snoot@fracit.al");
	snprintf(env.user_username, sizeof(env.user_username), "snoot");
	snprintf(env.session_token, sizeof(env.session_token), "sess_tok_valid_123456");

	hw_app_pg_ops pg_ops = { .exec_params = mock_pg_exec };
	hw_app_pg_pool pg = { .impl = &env, .ops = &pg_ops };
	hw_app_host_ctx hw;
	memset(&hw, 0, sizeof(hw));
	hw.abi_version = HW_APP_ABI_VERSION;
	hw.pg = &pg;
	hw.now_ms = mock_now_ms;
	hw.wall_sec = mock_wall_sec;
	hw.clock_ud = &env;

	fb_host_api host;
	memset(&host, 0, sizeof(host));
	host.abi_version = FRACITAL_BOT_ABI_VERSION;
	host.hw = &hw;
	host.host_ud = &env;

	const fb_feature_module *mod = fracital_bot_feature_v1();
	char err[128] = { 0 };
	void *st = mod->init(&host, NULL, err, sizeof(err));
	assert(st != NULL);

	char signed_cookie[256];
	assert(fb_cookie_sign(env.session_token, "test-browser-auth-secret",
	                      signed_cookie, sizeof(signed_cookie)) == 0);
	char cookie_hdr[320];
	snprintf(cookie_hdr, sizeof(cookie_hdr), "%s=%s", FB_COOKIE_SESSION, signed_cookie);
	hw_app_header web_hdr[1] = { { "Cookie", cookie_hdr } };

	hw_app_http_resp resp;

	/* 4a. GET /browser-auth invalid -> 400; valid -> 200 HTML with anti-clickjacking headers. */
	assert(do_http(mod, st, "GET", "/browser-auth", "client_id=bad", NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 400);
	free_resp(&resp);

	char qs[512];
	snprintf(qs, sizeof(qs),
	         "client_id=fracital-browser&redirect_uri=http%%3A%%2F%%2F127.0.0.1%%3A43210%%2Fcb"
	         "&code_challenge=%s&code_challenge_method=S256&state=state_12345678&device_name=macOS+CEF",
	         rfc_challenge);
	assert(do_http(mod, st, "GET", "/browser-auth", qs, NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "Sign in to Fracital Browser") != NULL);
	assert(strstr((const char *)resp.body, "macOS CEF") != NULL);
	int saw_frame_deny = 0;
	for (size_t i = 0; i < resp.extra_header_count; i++) {
		if (strstr(resp.extra_headers[i], "X-Frame-Options: DENY") != NULL) saw_frame_deny = 1;
	}
	assert(saw_frame_deny == 1);
	free_resp(&resp);

	/* 4b. POST /api/auth/browser/authorize without cookie -> 401. */
	char auth_body[512];
	snprintf(auth_body, sizeof(auth_body),
	         "{\"client_id\":\"fracital-browser\",\"redirect_uri\":\"http://127.0.0.1:43210/cb\","
	         "\"code_challenge\":\"%s\",\"code_challenge_method\":\"S256\","
	         "\"state\":\"state_12345678\",\"device_name\":\"macOS CEF\"}",
	         rfc_challenge);
	assert(do_http(mod, st, "POST", "/api/auth/browser/authorize", NULL, auth_body, NULL, 0, &resp) == 1);
	assert(resp.status == 401);
	free_resp(&resp);

	/* 4c. POST /api/auth/browser/authorize with cookie -> 200 with code + state. */
	assert(do_http(mod, st, "POST", "/api/auth/browser/authorize", NULL, auth_body, web_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	char redir[768] = { 0 };
	assert(fb_json_get_string((const char *)resp.body, "redirectUrl", redir, sizeof(redir)) == 1);
	assert(strstr(redir, "http://127.0.0.1:43210/cb?code=") != NULL);
	assert(strstr(redir, "&state=state_12345678") != NULL);
	char code1[128] = { 0 };
	const char *qpart = strchr(redir, '?');
	assert(qpart != NULL && fb_query_param(qpart + 1, "code", code1, sizeof(code1)) == 1);
	free_resp(&resp);

	/* 4d. Wrong PKCE verifier -> 400 AND code is atomically burned (replay fails too). */
	char bad_tok_body[512];
	snprintf(bad_tok_body, sizeof(bad_tok_body),
	         "{\"client_id\":\"fracital-browser\",\"redirect_uri\":\"http://127.0.0.1:43210/cb\","
	         "\"code\":\"%s\",\"code_verifier\":\"wrong-verifier-aaaaaaaaaaaaaaaaaaaaaaaaaaaa\"}",
	         code1);
	assert(do_http(mod, st, "POST", "/api/auth/browser/token", NULL, bad_tok_body, NULL, 0, &resp) == 1);
	assert(resp.status == 400);
	free_resp(&resp);

	char replay_body[512];
	snprintf(replay_body, sizeof(replay_body),
	         "{\"client_id\":\"fracital-browser\",\"redirect_uri\":\"http://127.0.0.1:43210/cb\","
	         "\"code\":\"%s\",\"code_verifier\":\"%s\"}",
	         code1, rfc_verifier);
	assert(do_http(mod, st, "POST", "/api/auth/browser/token", NULL, replay_body, NULL, 0, &resp) == 1);
	assert(resp.status == 400);
	free_resp(&resp);

	/* 4e. Fresh authorize + valid PKCE verifier -> 200 frb_ Bearer token. */
	assert(do_http(mod, st, "POST", "/api/auth/browser/authorize", NULL, auth_body, web_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(fb_json_get_string((const char *)resp.body, "redirectUrl", redir, sizeof(redir)) == 1);
	char code2[128] = { 0 };
	qpart = strchr(redir, '?');
	assert(qpart != NULL && fb_query_param(qpart + 1, "code", code2, sizeof(code2)) == 1);
	free_resp(&resp);

	char ok_tok_body[512];
	snprintf(ok_tok_body, sizeof(ok_tok_body),
	         "{\"client_id\":\"fracital-browser\",\"redirect_uri\":\"http://127.0.0.1:43210/cb\","
	         "\"code\":\"%s\",\"code_verifier\":\"%s\"}",
	         code2, rfc_verifier);
	assert(do_http(mod, st, "POST", "/api/auth/browser/token", NULL, ok_tok_body, NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	char access_tok[128] = { 0 }, tok_id[68] = { 0 };
	assert(fb_json_get_string((const char *)resp.body, "access_token", access_tok, sizeof(access_tok)) == 1);
	assert(fb_json_get_string((const char *)resp.body, "token_id", tok_id, sizeof(tok_id)) == 1);
	assert(strncmp(access_tok, "frb_", 4) == 0);
	assert(strstr((const char *)resp.body, "\"username\":\"snoot\"") != NULL);
	free_resp(&resp);

	/* 4f. Bearer token authenticates /api/auth/me, /api/me/profile, and /api/me/browser-tokens. */
	char bearer_val[160];
	snprintf(bearer_val, sizeof(bearer_val), "Bearer %s", access_tok);
	hw_app_header bearer_hdr[1] = { { "Authorization", bearer_val } };

	assert(do_http(mod, st, "GET", "/api/auth/me", NULL, NULL, bearer_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"id\":\"user-cef-1\"") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/me", NULL, NULL, bearer_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"username\":\"snoot\"") != NULL);
	free_resp(&resp);

	/* Unauthenticated GET /api/me passes through to holt (rc == 0). */
	assert(do_http(mod, st, "GET", "/api/me", NULL, NULL, NULL, 0, &resp) == 0);

	assert(do_http(mod, st, "GET", "/api/me/profile", NULL, NULL, bearer_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "Browser dev") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/me/browser-tokens", NULL, NULL, bearer_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, tok_id) != NULL);
	free_resp(&resp);

	/* 4g. Bearer token is rejected on cookie-only routes (authorize, delete browser-token). */
	assert(do_http(mod, st, "POST", "/api/auth/browser/authorize", NULL, auth_body, bearer_hdr, 1, &resp) == 1);
	assert(resp.status == 401);
	free_resp(&resp);

	char del_path[128];
	snprintf(del_path, sizeof(del_path), "/api/me/browser-tokens/%s", tok_id);
	assert(do_http(mod, st, "DELETE", del_path, NULL, NULL, bearer_hdr, 1, &resp) == 1);
	assert(resp.status == 401);
	free_resp(&resp);

	/* 4h. POST /api/auth/browser/revoke immediately invalidates the Bearer token. */
	assert(do_http(mod, st, "POST", "/api/auth/browser/revoke", NULL, "{}", bearer_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/auth/me", NULL, NULL, bearer_hdr, 1, &resp) == 1);
	assert(resp.status == 401);
	free_resp(&resp);

	/* 4i. Issue a second token and revoke it via cookie-authed DELETE /api/me/browser-tokens/:id. */
	assert(do_http(mod, st, "POST", "/api/auth/browser/authorize", NULL, auth_body, web_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(fb_json_get_string((const char *)resp.body, "redirectUrl", redir, sizeof(redir)) == 1);
	qpart = strchr(redir, '?');
	assert(qpart != NULL && fb_query_param(qpart + 1, "code", code2, sizeof(code2)) == 1);
	free_resp(&resp);

	snprintf(ok_tok_body, sizeof(ok_tok_body),
	         "{\"client_id\":\"fracital-browser\",\"redirect_uri\":\"http://127.0.0.1:43210/cb\","
	         "\"code\":\"%s\",\"code_verifier\":\"%s\"}",
	         code2, rfc_verifier);
	assert(do_http(mod, st, "POST", "/api/auth/browser/token", NULL, ok_tok_body, NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(fb_json_get_string((const char *)resp.body, "token_id", tok_id, sizeof(tok_id)) == 1);
	free_resp(&resp);

	snprintf(del_path, sizeof(del_path), "/api/me/browser-tokens/%s", tok_id);
	assert(do_http(mod, st, "DELETE", del_path, NULL, NULL, web_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	free_resp(&resp);

	assert(do_http(mod, st, "DELETE", del_path, NULL, NULL, web_hdr, 1, &resp) == 1);
	assert(resp.status == 404);
	free_resp(&resp);

	/* 4j. Decoy-host invariant: /browser-auth MUST NOT serve on decoy hosts (returns 0). */
	{
		hw_app_http_req dreq;
		memset(&dreq, 0, sizeof(dreq));
		dreq.method = "GET";
		dreq.path = "/browser-auth";
		dreq.query = qs;
		dreq.host = "catamounthealth.org";
		dreq.client_ip = "203.0.113.10";
		memset(&resp, 0, sizeof(resp));
		assert(mod->on_http(st, &dreq, &resp) == 0);
		free_resp(&resp);

		const hw_app_header xfh[] = { { "X-Forwarded-Host", "coopsa.org" } };
		dreq.host = "fracit.al";
		dreq.headers = xfh;
		dreq.header_count = 1;
		memset(&resp, 0, sizeof(resp));
		assert(mod->on_http(st, &dreq, &resp) == 0);
		free_resp(&resp);
	}

	mod->destroy(st);
	printf("test_browser_auth: ALL PASSED\n");
	return 0;
}

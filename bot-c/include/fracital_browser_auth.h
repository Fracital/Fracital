/*
 * fracital_browser_auth.h - Native/custom browser OAuth 2.0 + PKCE (S256)
 * sign-in and revocable SHA-256-hashed Bearer tokens (frb_...) for holyWisp.
 *
 * Mirrors src/server/browser-auth.ts:
 *   - GET  /browser-auth                (consent + sign-in page, frame-ancestors 'none')
 *   - POST /api/auth/browser/authorize  (session-cookie only, issues single-use 2m code)
 *   - POST /api/auth/browser/token      (PKCE S256 verification + atomic burn -> frb_ token)
 *   - POST /api/auth/browser/revoke     (revokes presented frb_ Bearer/body token)
 *   - GET  /api/me/browser-tokens       (lists active browser tokens for user)
 *   - DELETE /api/me/browser-tokens/:id (session-cookie only, revokes by id)
 */
#ifndef FRACITAL_BROWSER_AUTH_H
#define FRACITAL_BROWSER_AUTH_H

#include <stddef.h>
#include <stdint.h>

#include "fracital_accounts.h"
#include "fracital_bot_abi.h"

#ifdef __cplusplus
extern "C" {
#endif

#define FB_BROWSER_TOKEN_PREFIX        "frb_"
#define FB_BROWSER_CODE_TTL_SEC        120LL
#define FB_BROWSER_TOKEN_TTL_SEC       (90LL * 24LL * 60LL * 60LL)
#define FB_BROWSER_TOUCH_INTERVAL_SEC  300LL
#define FB_BROWSER_MAX_SCHEMES         8U
#define FB_BROWSER_MAX_REDIRECT_URIS   16U

typedef struct fb_browser_client {
	char id[68];
	char name[96];
	char schemes[FB_BROWSER_MAX_SCHEMES][36];
	size_t scheme_count;
	int allow_loopback;
	char redirect_uris[FB_BROWSER_MAX_REDIRECT_URIS][516];
	size_t redirect_uri_count;
} fb_browser_client;

struct fb_mod_state;

/* Computes lowercase SHA-256 hex digest (64 chars + NUL). Returns 0 on success. */
int fb_sha256_hex(const char *src, size_t len, char *out, size_t out_cap);

/* Encodes bytes as unpadded base64url (RFC 4648). Returns 0 on success. */
int fb_base64url_encode(const uint8_t *in, size_t len, char *out, size_t out_cap);

/* Computes base64url(SHA-256(verifier)) (43 chars + NUL). Returns 0 on success. */
int fb_pkce_challenge_s256(const char *verifier, char *out, size_t out_cap);

/* Constant-time RFC 7636 S256 verification. Returns 1 if valid, 0 otherwise. */
int fb_pkce_verify_s256(const char *verifier, const char *challenge);

/*
 * Looks up a registered browser client by id (built-in `fracital-browser` plus
 * optional BROWSER_AUTH_CLIENTS JSON env). Returns 1 if found, 0 otherwise.
 */
int fb_browser_find_client(const char *client_id, const char *raw_env, fb_browser_client *out);

/*
 * Strictly validates `redirect_uri` against a client's exact redirect URIs,
 * RFC 8252 loopback (`http://127.0.0.1:<port>/...`, `localhost`, `[::1]`),
 * or registered custom schemes. Returns 1 if allowed, 0 otherwise.
 */
int fb_browser_redirect_allowed(const fb_browser_client *client, const char *raw_uri);

/*
 * Extracts a `frb_...` token (36..128 chars) from `Authorization: Bearer ...`.
 * Returns 1 if found and well-formed, 0 otherwise.
 */
int fb_browser_parse_bearer(const hw_app_http_req *req, char *out, size_t out_cap);

/*
 * Returns 1 if `method` + `path` is a web-session-only sensitive route that
 * must NOT accept browser Bearer tokens.
 */
int fb_browser_route_blocked(const char *method, const char *path);

/*
 * Resolves an active, non-expired, non-revoked `frb_...` Bearer token from
 * `req` against Postgres `fracital_browser_tokens` + `"user"` + meta.
 * Returns 1 if authenticated, 0 if missing/blocked/invalid/expired/revoked,
 * -2 if user is banned, -1 on DB error.
 */
int fb_browser_authenticate_token(const fb_host_api *host, const hw_app_http_req *req,
                                  fb_account_user *user_out);

/*
 * Handles /browser-auth, /api/auth/browser/{authorize,token,revoke}, and
 * /api/me/browser-tokens[/<id>]. Returns 1 if handled, 0 to pass through.
 */
int fb_browser_auth_on_http(struct fb_mod_state *st, const hw_app_http_req *req,
                            hw_app_http_resp *resp);

#ifdef __cplusplus
}
#endif

#endif

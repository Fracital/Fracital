/*
 * fracital_accounts.h - Fracital account system, better-auth compatible
 * scrypt password hashing, session cookies, Discord OAuth2 state nonces,
 * entitlement-to-Discord role sync, and Discord presence caching.
 */
#ifndef FRACITAL_ACCOUNTS_H
#define FRACITAL_ACCOUNTS_H

#include <stddef.h>
#include <stdint.h>

#include "domain_core.h"
#include "fracital_bot_abi.h"

#ifdef __cplusplus
extern "C" {
#endif

/* Better-auth compatible scrypt parameters (N=16384, r=16, p=1, dkLen=64). */
#define FB_SCRYPT_N             16384ULL
#define FB_SCRYPT_R             16ULL
#define FB_SCRYPT_P             1ULL
#define FB_SCRYPT_MAXMEM        (128ULL * FB_SCRYPT_N * FB_SCRYPT_R * 2ULL)
#define FB_SCRYPT_SALT_BYTES    16U
#define FB_SCRYPT_DK_BYTES      64U
/* 32 hex salt + ':' + 128 hex derived key + NUL = 162 bytes. */
#define FB_PASSWORD_HASH_MAX    192U

#define FB_SESSION_TOKEN_BYTES  32U
#define FB_SESSION_TOKEN_MAX    96U
#define FB_SESSION_TTL_SEC      (30LL * 24LL * 60LL * 60LL)

#define FB_OAUTH_STATE_BYTES    24U
#define FB_OAUTH_STATE_MAX      64U
#define FB_OAUTH_STATE_TTL_MS   (10ULL * 60ULL * 1000ULL)
#define FB_MAX_OAUTH_STATES     256U

#define FB_OAUTH_MODE_SIGNIN    0
#define FB_OAUTH_MODE_LINK      1

#define FB_MAX_SYNC_ROLES       16U
#define FB_PRESENCE_TTL_MS      60000ULL

#define FB_COOKIE_SESSION       "better-auth.session_token"
#define FB_COOKIE_SESSION_SEC   "__Secure-better-auth.session_token"

typedef struct fb_account_user {
	char id[FB_ID_MAX];
	char name[128];
	char email[256];
	char image[512];
	char username[64];
	char role[32];
	char plan[32]; /* "free", "monthly", "annual", "admin", "promo" */
	int email_verified;
	int is_admin;
	int banned;
	int premium;
	int had_premium;
} fb_account_user;

typedef struct fb_account_session {
	char id[FB_ID_MAX];
	char token[FB_SESSION_TOKEN_MAX];
	char user_id[FB_ID_MAX];
	int64_t expires_at;
	char ip_address[64];
	char user_agent[256];
} fb_account_session;

typedef struct fb_oauth_state_slot {
	int active;
	char state[FB_OAUTH_STATE_MAX];
	int mode; /* FB_OAUTH_MODE_SIGNIN or FB_OAUTH_MODE_LINK */
	char user_id[FB_ID_MAX];
	char redirect_to[256];
	uint64_t created_ms;
} fb_oauth_state_slot;

typedef struct fb_role_sync_cfg {
	char guild_id[FB_ID_MAX];
	char linked_role_id[FB_ID_MAX];
	char premium_role_id[FB_ID_MAX];
	char monthly_role_id[FB_ID_MAX];
	char annual_role_id[FB_ID_MAX];
} fb_role_sync_cfg;

typedef struct fb_role_sync_diff {
	char to_grant[FB_MAX_SYNC_ROLES][FB_ID_MAX];
	size_t grant_count;
	char to_revoke[FB_MAX_SYNC_ROLES][FB_ID_MAX];
	size_t revoke_count;
} fb_role_sync_diff;

/* Forward declaration of internal module state. */
struct fb_mod_state;

/* ---- Password hashing & constant-time verification (OpenSSL 3.x scrypt) ---- */

/*
 * Hashes `password` using OpenSSL 3.x EVP_PBE_scrypt with better-auth's exact
 * parameters (16-byte random salt hex-encoded as 32 chars, N=16384, r=16, p=1,
 * dkLen=64) formatted as "<salt_hex>:<key_hex>".
 * Returns 0 on success, -1 on error.
 */
int fb_password_hash(const char *password, char *out, size_t out_cap);

/*
 * Verifies `password` against a stored "<salt_hex>:<key_hex>" hash using
 * constant-time CRYPTO_memcmp.
 * Returns 1 on match, 0 on mismatch, -1 on invalid input/error.
 */
int fb_password_verify(const char *password, const char *stored_hash);

/* ---- Session tokens & signed cookies ---- */

/* Generates a cryptographically random 32-byte session token as 64 hex chars. */
int fb_session_generate_token(char *out, size_t out_cap);

/*
 * Signs `value` with HMAC-SHA256(secret, value) encoded as base64:
 * "<value>.<base64_hmac>". Matches better-auth signed cookies.
 * Returns 0 on success, -1 on error.
 */
int fb_cookie_sign(const char *value, const char *secret, char *out, size_t out_cap);

/*
 * Verifies a signed cookie "<value>.<base64_hmac>" using constant-time
 * CRYPTO_memcmp and writes `<value>` into `val_out`.
 * If `secret` is NULL or empty, extracts the raw value without signature check.
 * Returns 1 if valid, 0 if invalid/tampered, -1 on error.
 */
int fb_cookie_verify(const char *signed_val, const char *secret, char *val_out, size_t val_cap);

/* Extracts a named cookie from req->headers ("Cookie"). Returns 1 if found, 0 otherwise. */
int fb_cookie_extract(const hw_app_http_req *req, const char *cookie_name, char *out, size_t out_cap);

/*
 * Extracts and verifies the session token from __Secure-better-auth.session_token,
 * better-auth.session_token, or Authorization: Bearer <token>.
 * Returns 1 if a valid token was extracted, 0 otherwise.
 */
int fb_session_token_from_req(const hw_app_http_req *req, const char *secret,
                              char *token_out, size_t token_cap);

/* ---- OAuth2 CSRF/state nonce management (survives HMR) ---- */

int fb_oauth_state_create(struct fb_mod_state *st, int mode, const char *user_id,
                          const char *redirect_to, char *state_out, size_t state_cap);

/*
 * Verifies and atomically consumes a single-use OAuth state nonce using
 * constant-time comparison. Rejects expired or replayed nonces.
 * Returns 1 on valid match, 0 on invalid/expired/replayed.
 */
int fb_oauth_state_consume(struct fb_mod_state *st, const char *state, int *mode_out,
                           char *user_id_out, size_t user_id_cap,
                           char *redirect_out, size_t redirect_cap);

/* ---- Account authentication & HTTP handler ---- */

/*
 * Authenticates an HTTP request against Postgres `"session"`, `"user"`,
 * `fracital_user_meta`, and `fracital_billing`. Checks expiry and ban status.
 * Returns 1 if authenticated, 0 if unauthenticated/expired, -2 if banned, -1 on DB error.
 */
int fb_accounts_authenticate_req(const fb_host_api *host, const hw_app_http_req *req,
                                 fb_account_user *user_out, fb_account_session *sess_out);

/* Handles /api/auth HTTP endpoints. Returns 1 if handled, 0 to pass through. */
int fb_accounts_on_http(struct fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp);

/* ---- Discord linking, role/entitlement sync, and presence ---- */

/* Loads role sync IDs from environment variables (DISCORD_GUILD_ID, etc.). */
void fb_role_sync_cfg_from_env(const fb_host_api *host, fb_role_sync_cfg *cfg);

/*
 * Pure diff helper: computes exact Discord roles to grant and revoke based on
 * account link status, premium entitlement, plan ("monthly"/"annual"), and the
 * member's current guild role IDs.
 * Returns 0 on success, -1 on invalid arguments.
 */
int fb_discord_compute_role_diff(const fb_role_sync_cfg *cfg, int is_linked, int is_premium,
                                 const char *plan, const char *const *current_roles,
                                 size_t current_role_count, fb_role_sync_diff *out);

/*
 * Syncs a Fracital user's Discord guild roles via host->discord_rest
 * (GET member, PUT/DELETE /guilds/{guild}/members/{user}/roles/{role}).
 * Returns 0 on success, -1 on error (or if unconfigured/not linked).
 */
int fb_discord_sync_user_roles(const fb_host_api *host, const fb_role_sync_cfg *cfg,
                               const char *user_id, const char *discord_id_override,
                               fb_role_sync_diff *diff_out);

/*
 * Checks guild membership and fetches username, avatar URL, and current role IDs
 * via host->discord_rest GET /guilds/{guild}/members/{user}.
 * Returns 1 if member exists, 0 if not in guild, -1 on error.
 */
int fb_discord_check_guild_member(const fb_host_api *host, const char *guild_id,
                                  const char *discord_user_id,
                                  char *username_out, size_t username_cap,
                                  char *avatar_url_out, size_t avatar_cap,
                                  char roles_out[][FB_ID_MAX], size_t max_roles,
                                  size_t *role_count_out);

/* Links or updates a Discord account row in Postgres `"account"`. */
int fb_discord_link_account(const fb_host_api *host, const char *user_id,
                            const char *discord_user_id, const char *access_token,
                            const char *refresh_token, const char *scope);

/* Unlinks a Discord account row in Postgres `"account"`. */
int fb_discord_unlink_account(const fb_host_api *host, const char *user_id);

/* Looks up a user's linked Discord snowflake ID from `"account"`. Returns 1 if found. */
int fb_discord_find_linked_id(const fb_host_api *host, const char *user_id,
                              char *discord_id_out, size_t out_cap);

/* Validates artwork CDN URLs against discord-presence.ts allowlist. Returns 1 if allowed. */
int fb_discord_artwork_url_allowed(const char *raw_url);

/* Redis presence cache helpers. */
int fb_discord_presence_set_cache(const fb_host_api *host, const char *discord_user_id,
                                  const char *presence_json, uint64_t ttl_ms);
int fb_discord_presence_get_cache(const fb_host_api *host, const char *discord_user_id,
                                  char *out, size_t out_cap);

/* Handles /api/discord HTTP endpoints. Returns 1 if handled, 0 to pass through. */
int fb_discord_on_http(struct fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp);

/* Handles /account slash command (link, sync, status). */
int fb_account_on_command(struct fb_mod_state *st, const fb_interaction *ix, fb_reply *reply);

#ifdef __cplusplus
}
#endif

#endif

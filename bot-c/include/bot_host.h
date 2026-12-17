/*
 * bot_host.h - Persistent C11 Discord Gateway Host, Sharding Engine,
 * dlopen HMR Loader, Zero-Spam SHA-256 Command Sync, and Holt HMAC Bridge.
 */
#ifndef FRACITAL_BOT_HOST_H
#define FRACITAL_BOT_HOST_H

#include <stddef.h>
#include <stdint.h>

#include "fracital_bot_abi.h"

#ifdef __cplusplus
extern "C" {
#endif

/* ---- Dedicated libpq Postgres Pool -------------------------------------- */

typedef struct fb_pg_pool fb_pg_pool;

/*
 * Opens a dedicated thread-safe libpq connection pool from `dsn` (appending
 * sslmode=verify-full & sslrootcert=`ca_path` if `ca_path` is non-empty and
 * `dsn` does not already specify sslmode). Never logs the DSN.
 */
fb_pg_pool *fb_pg_pool_create(const char *dsn, const char *ca_path, int max_conns,
                              char *err, size_t err_cap);
hw_app_pg_pool *fb_pg_pool_as_hw(fb_pg_pool *pool);
void fb_pg_pool_destroy(fb_pg_pool *pool);

/* ---- Zero-Spam SHA-256 Command Sync ------------------------------------- */

#define FB_SHA256_HEX_LEN         64
#define FB_CMD_SYNC_DEFAULT_CD    30

typedef enum fb_cmd_sync_status {
	FB_CMD_SYNC_ERROR = -1,
	FB_CMD_SYNC_UNCHANGED = 0,
	FB_CMD_SYNC_SYNCED = 1,
	FB_CMD_SYNC_COOLDOWN = 2
} fb_cmd_sync_status;

typedef int (*fb_cmd_sync_put_fn)(void *ud, const char *app_id, const char *guild_id,
                                  const char *manifest_json, size_t manifest_len,
                                  char *err, size_t err_cap);

typedef struct fb_cmd_sync_cfg {
	const char *cache_path; /* e.g. "/var/lib/fracital-bot/commands.sha256" */
	const char *app_id;
	const char *guild_id;   /* NULL or "" for global application commands */
	int64_t cooldown_sec;   /* <= 0 defaults to FB_CMD_SYNC_DEFAULT_CD (30s) */
	fb_cmd_sync_put_fn put_fn;
	void *put_ud;
	int64_t (*now_sec_fn)(void *clock_ud); /* Optional; NULL uses time(NULL) */
	void *clock_ud;
} fb_cmd_sync_cfg;

typedef struct fb_cmd_sync_ctx fb_cmd_sync_ctx;

/*
 * Compute canonical SHA-256 hex digest of a JSON command manifest.
 * Strips insignificant ASCII whitespace outside string literals so formatting
 * differences never trigger redundant Discord PUT calls.
 * Returns 0 on success, -1 on error.
 */
int fb_cmd_sync_hash_manifest(const char *manifest_json, size_t len,
                              char out_hex[FB_SHA256_HEX_LEN + 1]);

fb_cmd_sync_ctx *fb_cmd_sync_create(const fb_cmd_sync_cfg *cfg);
void fb_cmd_sync_destroy(fb_cmd_sync_ctx *ctx);

/*
 * Compare manifest hash against disk/memory cache.
 * - Unchanged hash: returns FB_CMD_SYNC_UNCHANGED (0 API calls).
 * - Changed hash within cooldown window (unless force != 0): returns FB_CMD_SYNC_COOLDOWN.
 * - Changed hash outside cooldown: calls put_fn once, persists hash on success,
 *   returns FB_CMD_SYNC_SYNCED.
 */
fb_cmd_sync_status fb_cmd_sync_maybe_sync(fb_cmd_sync_ctx *ctx,
                                          const char *manifest_json,
                                          size_t manifest_len,
                                          int force,
                                          char *err,
                                          size_t err_cap);

uint64_t fb_cmd_sync_api_calls(const fb_cmd_sync_ctx *ctx);
const char *fb_cmd_sync_last_hash(const fb_cmd_sync_ctx *ctx);

/* ---- dlopen + inotify Hot-Module-Reload Loader -------------------------- */

typedef void (*fb_hmr_reloaded_fn)(void *ud, uint64_t revision, const char *manifest_json);

typedef struct fb_hmr_cfg {
	const char *so_path;           /* Path to libfracital_bot_features.so */
	const char *tmp_dir;           /* Optional directory for .rev<N>.so copies */
	const fb_host_api *host_api;   /* Passed to feature module init() */
	fb_hmr_reloaded_fn on_reloaded;
	void *on_reloaded_ud;
} fb_hmr_cfg;

typedef struct fb_hmr_loader fb_hmr_loader;

fb_hmr_loader *fb_hmr_create(const fb_hmr_cfg *cfg, char *err, size_t err_cap);
int fb_hmr_start_watcher(fb_hmr_loader *loader, char *err, size_t err_cap);
void fb_hmr_stop_watcher(fb_hmr_loader *loader);
int fb_hmr_reload_now(fb_hmr_loader *loader, char *err, size_t err_cap);

int fb_hmr_on_interaction(fb_hmr_loader *loader, const fb_interaction *ix, fb_reply *out_reply);
int fb_hmr_on_http(fb_hmr_loader *loader, const hw_app_http_req *req, hw_app_http_resp *resp);
int fb_hmr_allow_domain(fb_hmr_loader *loader, const char *domain);
int fb_hmr_get_manifest(fb_hmr_loader *loader, char *buf, size_t cap);
uint64_t fb_hmr_revision(const fb_hmr_loader *loader);
void fb_hmr_destroy(fb_hmr_loader *loader);

/* ---- Holt HMAC-SHA256 Bridge -------------------------------------------- */

#define FB_HOLT_DEFAULT_MAX_SKEW_SEC 300

typedef int (*fb_holt_http_post_fn)(void *ud, const char *url,
                                    const char *sig_header,
                                    const char *body, size_t body_len,
                                    long *http_status_out,
                                    char *err, size_t err_cap);

typedef struct fb_holt_bridge_cfg {
	const char *endpoint_url; /* e.g. "http://127.0.0.1:8081/holt-hook/event" */
	const char *secret;       /* Shared HMAC-SHA256 secret */
	long timeout_ms;          /* <= 0 defaults to 5000ms */
	fb_holt_http_post_fn http_post_fn; /* Optional; NULL uses libcurl POST */
	void *http_post_ud;
	int64_t (*now_sec_fn)(void *clock_ud); /* Optional; NULL uses time(NULL) */
	void *clock_ud;
} fb_holt_bridge_cfg;

typedef struct fb_holt_bridge fb_holt_bridge;

/*
 * Format X-Holt-Signature value:
 *   t=<unix_sec>,v1=<base64url(HMAC-SHA256(secret, "<t>.<body>"))>
 * Returns 0 on success, -1 on error.
 */
int fb_holt_sign(const char *secret, const char *body, size_t body_len,
                 int64_t now_sec, char *out_hdr, size_t out_cap);

/*
 * Constant-time verification of X-Holt-Signature with replay skew window.
 * Returns 1 if valid, 0 if invalid.
 */
int fb_holt_verify(const char *secret, const char *body, size_t body_len,
                   const char *sig_hdr, int64_t now_sec, int64_t max_skew_sec);

fb_holt_bridge *fb_holt_bridge_create(const fb_holt_bridge_cfg *cfg);
void fb_holt_bridge_destroy(fb_holt_bridge *bridge);

/*
 * Forward a Discord gateway event (MESSAGE_CREATE, MESSAGE_UPDATE,
 * MESSAGE_DELETE, GUILD_MEMBER_ADD, GUILD_MEMBER_REMOVE) to Holt.
 * Returns 0 on success (HTTP 2xx), -1 on failure.
 */
int fb_holt_bridge_forward_event(fb_holt_bridge *bridge,
                                 const char *event_type,
                                 const char *payload_json,
                                 size_t payload_len,
                                 char *err,
                                 size_t err_cap);

/* ---- Concord Gateway & Sharding Engine ---------------------------------- */

#define FB_IDENTIFY_STAGGER_MS 5500U

typedef struct fb_shard_plan {
	int total_shards;
	int shard_start;
	int shard_count_local;
	int max_concurrency;
	uint32_t identify_stagger_ms;
	char gateway_url[256];
} fb_shard_plan;

typedef struct fb_gateway_cfg {
	const char *bot_token;        /* NULL or "" enables offline/mock mode */
	const char *app_id;           /* Optional; auto-populated on READY */
	const char *env_shard_id;     /* Optional DISCORD_SHARD_ID override */
	const char *env_shard_count;  /* Optional DISCORD_SHARD_COUNT override */
	uint32_t identify_stagger_ms; /* 0 defaults to FB_IDENTIFY_STAGGER_MS (5500) */
	fb_hmr_loader *hmr;           /* Borrowed */
	fb_holt_bridge *holt;         /* Optional, borrowed */
	fb_cmd_sync_ctx *cmd_sync;    /* Optional, borrowed */
	void (*log_msg)(void *ud, int level, const char *fmt, ...);
	void *log_ud;
} fb_gateway_cfg;

typedef struct fb_concord_gateway fb_concord_gateway;

int fb_shard_plan_resolve(const char *bot_token,
                          const char *env_shard_id,
                          const char *env_shard_count,
                          fb_shard_plan *out,
                          char *err,
                          size_t err_cap);

fb_concord_gateway *fb_gateway_create(const fb_gateway_cfg *cfg, char *err, size_t err_cap);
int fb_gateway_start(fb_concord_gateway *gw, char *err, size_t err_cap);
void fb_gateway_stop(fb_concord_gateway *gw);
void fb_gateway_destroy(fb_concord_gateway *gw);

int fb_gateway_is_offline(const fb_concord_gateway *gw);
const fb_shard_plan *fb_gateway_shard_plan(const fb_concord_gateway *gw);
int fb_gateway_dispatch_mock_interaction(fb_concord_gateway *gw,
                                         const fb_interaction *ix,
                                         fb_reply *out_reply);

int fb_gateway_discord_rest(fb_concord_gateway *gw,
                            const char *method,
                            const char *path,
                            const char *json_body,
                            char *resp_buf,
                            size_t resp_cap);

int fb_gateway_reply_interaction(fb_concord_gateway *gw,
                                 const fb_interaction *ix,
                                 const fb_reply *reply);

int fb_gateway_send_webhook(fb_concord_gateway *gw,
                            const char *webhook_url,
                            const char *content);

/* Default put_commands callback backed by fb_gateway_discord_rest(). */
int fb_gateway_put_commands(void *ud, const char *app_id, const char *guild_id,
                            const char *manifest_json, size_t manifest_len,
                            char *err, size_t err_cap);

#ifdef __cplusplus
}
#endif

#endif /* FRACITAL_BOT_HOST_H */

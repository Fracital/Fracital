/*
 * module_internal.h - Internal state and helpers shared across the hot-reloadable
 * Fracital Discord bot feature module translation units.
 */
#ifndef FRACITAL_BOT_MODULE_INTERNAL_H
#define FRACITAL_BOT_MODULE_INTERNAL_H

#include <pthread.h>
#include <stddef.h>
#include <stdint.h>

#include "domain_core.h"
#include "fracital_accounts.h"
#include "fracital_api.h"
#include "fracital_bot_abi.h"
#include "fracital_browser_auth.h"

#define FB_MAX_CONFIRM_TOKENS  256
#define FB_MAX_RATE_LIMITS     512
#define FB_MAX_VERIFY_STATES   128
#define FB_MAX_BULK_SESSIONS   64
#define FB_ALLOW_CACHE_SLOTS   512
#define FB_CONFIRM_TTL_MS      (5ULL * 60ULL * 1000ULL)
#define FB_BULK_TTL_MS         (15ULL * 60ULL * 1000ULL)
#define FB_VERIFY_TTL_MS       (2ULL * 60ULL * 1000ULL)
#define FB_ALLOW_POS_TTL_MS    (30ULL * 1000ULL)
#define FB_ALLOW_NEG_TTL_MS    (10ULL * 1000ULL)
#define FB_MUTATIONS_PER_MIN   10
#define FB_REPORTS_PER_MIN     5

typedef struct fb_confirm_slot {
	int active;
	char token[32];
	char user_id[FB_ID_MAX];
	char guild_id[FB_ID_MAX];
	char brand_key[FB_BRAND_MAX];
	fb_site site;
	uint64_t created_ms;
} fb_confirm_slot;

typedef struct fb_rate_slot {
	int active;
	char key[96];
	uint64_t window_start_ms;
	int count;
} fb_rate_slot;

typedef struct fb_verify_slot {
	int active;
	char state[40];
	char guild_id[FB_ID_MAX];
	char target_user_id[FB_ID_MAX];
	char staff_user_id[FB_ID_MAX];
	char brand_key[FB_BRAND_MAX];
	uint64_t created_ms;
} fb_verify_slot;

typedef struct fb_allow_cache_slot {
	int active;
	char domain[FB_DOMAIN_MAX];
	int decision; /* 1 allow, 0 deny */
	uint64_t expires_ms;
} fb_allow_cache_slot;

typedef struct fb_bulk_session {
	int active;
	char token[24];
	char urls[2048];
	size_t page;
	int nocache;
	int showms;
	int expanded;
	uint64_t created_ms;
} fb_bulk_session;

typedef struct fb_mod_state {
	const fb_host_api *host;
	pthread_mutex_t mu;
	fb_confirm_slot confirms[FB_MAX_CONFIRM_TOKENS];
	fb_rate_slot rates[FB_MAX_RATE_LIMITS];
	fb_verify_slot verifies[FB_MAX_VERIFY_STATES];
	fb_allow_cache_slot allow_cache[FB_ALLOW_CACHE_SLOTS];
	fb_oauth_state_slot oauth_states[FB_MAX_OAUTH_STATES];
	fb_bulk_session bulks[FB_MAX_BULK_SESSIONS];
	int browser_auth_tables_ready;
	uint64_t rng_state;
} fb_mod_state;

/* Shared utilities (implemented in feature_entry.c). */
uint64_t fb_now_ms(const fb_host_api *host);
int64_t fb_wall_sec(const fb_host_api *host);
void fb_random_hex(fb_mod_state *st, char *out, size_t nbytes);

const fb_brand_cfg *fb_find_brand_by_guild(const fb_host_api *host, const char *guild_id);
const fb_brand_cfg *fb_find_brand_by_key(const fb_host_api *host, const char *key);
const char *fb_brand_name_or_key(const fb_host_api *host, const char *key);
const fb_option *fb_find_opt(const fb_interaction *ix, const char *name);
const char *fb_opt_str(const fb_interaction *ix, const char *name);
int fb_opt_bool(const fb_interaction *ix, const char *name, int fallback);
int64_t fb_opt_int(const fb_interaction *ix, const char *name, int64_t fallback);
int fb_member_has_role(const fb_interaction *ix, const char *role_id);
int fb_is_blocked_member(const fb_brand_cfg *brand, const fb_interaction *ix);
int fb_is_snowflake(const char *s);

int fb_check_rate_limit(fb_mod_state *st, const char *key, int max_per_min);
void fb_create_confirm_token(fb_mod_state *st, const char *user_id, const char *guild_id,
                             const char *brand_key, fb_site site, char *token_out, size_t token_cap);
int fb_take_confirm_token(fb_mod_state *st, const char *token, const char *user_id,
                          const char *guild_id, int consume, fb_site *site_out);

size_t fb_json_escape(const char *src, char *dst, size_t dst_cap);
int fb_normalize_link_url(const char *raw, char *out, size_t out_cap);
void fb_reply_ephemeral(fb_reply *reply, const char *msg);
void fb_send_webhook_fmt(const fb_host_api *host, const fb_brand_cfg *brand, const char *fmt, ...);

/* Sub-module dispatchers. */
int fb_domain_on_command(fb_mod_state *st, const fb_interaction *ix, fb_reply *reply);
int fb_domain_on_autocomplete(fb_mod_state *st, const fb_interaction *ix, fb_reply *reply);
int fb_domain_on_component(fb_mod_state *st, const fb_interaction *ix, fb_reply *reply);
int fb_domain_on_modal(fb_mod_state *st, const fb_interaction *ix, fb_reply *reply);

int fb_links_on_command(fb_mod_state *st, const fb_interaction *ix, fb_reply *reply);
int fb_links_on_component(fb_mod_state *st, const fb_interaction *ix, fb_reply *reply);
int fb_linkadmin_on_command(fb_mod_state *st, const fb_interaction *ix, fb_reply *reply);
int fb_linkadmin_on_autocomplete(fb_mod_state *st, const fb_interaction *ix, fb_reply *reply);
int fb_link_dispenser_add_many(const fb_host_api *host, const fb_brand_cfg *brand,
                               const char *const *urls, size_t url_count, const char *added_by,
                               size_t *added_out, size_t *restored_out, size_t *existing_out);
int fb_link_dispenser_retire_one(const fb_host_api *host, const fb_brand_cfg *brand, const char *url);

int fb_verify_on_command(fb_mod_state *st, const fb_interaction *ix, fb_reply *reply);
int fb_manverify_on_command(fb_mod_state *st, const fb_interaction *ix, fb_reply *reply);
int fb_panel_on_command(fb_mod_state *st, const fb_interaction *ix, fb_reply *reply);
int fb_mod_on_command(fb_mod_state *st, const fb_interaction *ix, fb_reply *reply);
int fb_filter_on_command(fb_mod_state *st, const fb_interaction *ix, fb_reply *reply);
int fb_filter_on_autocomplete(fb_mod_state *st, const fb_interaction *ix, fb_reply *reply);
int fb_filter_on_component(fb_mod_state *st, const fb_interaction *ix, fb_reply *reply);
int fb_verify_on_http(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp);
int fb_verify_allow_domain(fb_mod_state *st, const char *domain);

/* Shared HTTP, JSON, and PG helpers (implemented in feature_entry.c). */
int fb_pg_available(const fb_host_api *host);
int fb_pg_exec(const fb_host_api *host, const char *sql, int nparams,
               const char *const *params, hw_app_pg_result *out);
int fb_is_direct_host(const hw_app_http_req *req);
int fb_api_crypto_client_negotiated(const hw_app_http_req *req);
int fb_api_crypto_seal_json(const uint8_t seed[32], const uint8_t *pt, size_t pt_len,
                            uint8_t **out_buf, size_t *out_len);
int fb_api_crypto_open_json(const uint8_t seed[32], const uint8_t *frame, size_t frame_len,
                            uint8_t **out_buf, size_t *out_len);
void fb_announcements_cache_invalidate(void);
void fb_api_shutdown(void);
int fb_http_set_body(hw_app_http_resp *resp, const void *data, size_t len);
int fb_http_set_json(hw_app_http_resp *resp, int status, const char *json);
int fb_http_set_html(hw_app_http_resp *resp, int status, const char *html);
int fb_http_add_header(hw_app_http_resp *resp, const char *line);
const char *fb_http_get_header(const hw_app_http_req *req, const char *name);
int fb_query_param(const char *qs, const char *key, char *out, size_t out_cap);
int fb_json_find_field(const char *json, const char *key,
                       const char **val_start, const char **val_end);
int fb_json_get_string(const char *json, const char *key, char *out, size_t out_cap);
int fb_json_get_string_alloc(const char *json, const char *key,
                             char **out_buf, size_t *out_len, size_t max_len);
int fb_json_get_raw_alloc(const char *json, const char *key,
                          char **out_buf, size_t *out_len, size_t max_len);
int fb_json_get_int64(const char *json, const char *key, int64_t *out);
int fb_json_get_bool(const char *json, const char *key, int fallback);
int fb_json_is_null(const char *json, const char *key);

/* HMR OAuth state & internal account auth helpers (implemented in accounts_auth.c). */
size_t fb_oauth_export_json(fb_mod_state *st, char *buf, size_t cap, uint64_t now);
void fb_oauth_restore_json(fb_mod_state *st, const char *json, uint64_t now);
int fb_accounts_load_user_meta(const fb_host_api *host, fb_account_user *u);
int fb_accounts_is_admin(const fb_account_user *u);
int fb_accounts_authenticate_cookie(const fb_host_api *host, const hw_app_http_req *req,
                                    fb_account_user *user_out, fb_account_session *sess_out);
int fb_accounts_create_session(const fb_host_api *host, const char *user_id,
                               const char *ip, const char *ua, fb_account_session *out);
void fb_accounts_add_session_cookie(hw_app_http_resp *resp, const char *token, int clear);
const char *fb_accounts_auth_secret(void);
int fb_accounts_gen_id(char *out, size_t cap);
int fb_accounts_on_me(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp);
int fb_accounts_handle_set_password(fb_mod_state *st, const hw_app_http_req *req,
                                    hw_app_http_resp *resp);
int fb_accounts_handle_disconnect_provider(fb_mod_state *st, const hw_app_http_req *req,
                                           const char *provider, hw_app_http_resp *resp);
int fb_account_data_on_http(fb_mod_state *st, const hw_app_http_req *req,
                            hw_app_http_resp *resp);
int fb_store_on_http(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp);
int fb_admin_on_http(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp);
int fb_social_on_http(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp);
int fb_db_extras_on_http(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp);
int fb_music_on_http(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp);
void fb_music_init(void);
void fb_music_shutdown(void);
int fb_legal_on_http(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp);
int fb_links_on_http(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp);

/* Discord presence/activity gateway bot (fracital_discord_bot.c). */
void fb_discord_bot_init(const fb_host_api *host);
void fb_discord_bot_shutdown(void);
int fb_discord_bot_has_token(void);
const char *fb_discord_bot_state_str(void);
int fb_discord_bot_format_presence_json(const char *discord_user_id, int include_voice,
                                        char *out, size_t out_cap);
void fb_discord_bot_reset_for_test(void);
void fb_discord_bot_set_state_for_test(const char *state_str);
int fb_discord_bot_dispatch_json(const char *event_type, const char *data_json);

/* Third-party OAuth2 (Google/Discord/GitHub/Microsoft), Last.fm, and Terbium (oauth_providers.c). */
typedef int (*fb_oauth_http_fn)(const char *method, const char *url,
                                const char *const *headers, size_t header_count,
                                const char *body, size_t body_len,
                                int *status_out, char *resp_buf, size_t resp_cap);
void fb_oauth_set_http_client(fb_oauth_http_fn fn);
int fb_oauth_http_request(const char *method, const char *url,
                          const char *const *headers, size_t header_count,
                          const char *body, size_t body_len,
                          int *status_out, char *resp_buf, size_t resp_cap);
int fb_oauth_providers_on_auth_http(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp);
int fb_oauth_providers_on_me_http(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp);

#endif

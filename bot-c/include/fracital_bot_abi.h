/*
 * fracital_bot_abi.h - Hot-reloadable C11 Discord Bot Feature ABI (v1).
 *
 * The persistent Gateway Host (libhw_fracital_bot.so) owns the single Concord
 * Discord Gateway connection (with built-in sharding), the holyWisp hw_app_host_ctx
 * (shared Postgres pool, Redis client, HTTP server, TLS allow_domain hook), and the
 * inotify + dlopen HMR loader.
 *
 * Feature logic (BYOD /domain, /links, /linkadmin, /verify, /mod, HTTP verify, TLS
 * allow_domain) lives in libfracital_bot_features.so and reloads in milliseconds
 * without dropping the Discord gateway or spamming command registration APIs.
 */
#ifndef FRACITAL_BOT_ABI_H
#define FRACITAL_BOT_ABI_H

#include <stddef.h>
#include <stdint.h>

#include "holywisp/app.h"

#ifdef __cplusplus
extern "C" {
#endif

#define FRACITAL_BOT_ABI_VERSION 1U
#define FB_MAX_OPTIONS           16
#define FB_MAX_ROLES             64
#define FB_MAX_BRANDS            16
#define FB_REPLY_BUF_CAP         8192

typedef enum fb_interaction_kind {
	FB_INTERACTION_COMMAND = 1,
	FB_INTERACTION_AUTOCOMPLETE = 2,
	FB_INTERACTION_COMPONENT = 3,
	FB_INTERACTION_MODAL = 4
} fb_interaction_kind;

typedef struct fb_option {
	const char *name;
	const char *value;
	const char *attachment_url;
	const char *attachment_name;
	size_t attachment_size;
	const uint8_t *attachment_bytes;
	size_t attachment_bytes_len;
} fb_option;

typedef struct fb_interaction {
	fb_interaction_kind kind;
	const char *interaction_id;
	const char *token;
	const char *guild_id;
	const char *channel_id;
	const char *user_id;
	int user_is_bot;
	int is_staff;
	const char *const *role_ids;
	size_t role_count;
	const char *command_name;
	const char *subcommand;
	const char *custom_id;
	const char *focused_name;
	const char *focused_value;
	const fb_option *options;
	size_t option_count;
	const char *raw_json;
	size_t raw_json_len;
} fb_interaction;

typedef struct fb_reply {
	int ephemeral;
	int is_update;
	int is_modal;
	int is_autocomplete;
	char content[FB_REPLY_BUF_CAP];
	char modal_custom_id[128];
	char modal_title[128];
	char modal_label[128];
	char modal_placeholder[256];
	/* 43 filter vendor rows overflow a 4096 byte embed buffer. */
	char components_json[8192];
	char embeds_json[8192];
	char choices_json[4096];
	char attachment_name[128];
	uint8_t *attachment_data;
	size_t attachment_len;
} fb_reply;

typedef struct fb_brand_cfg {
	const char *key;
	const char *name;
	const char *guild_id;
	int home;
	const char *default_site;
	const char *muted_role_id;
	const char *alt_role_id;
	const char *verified_role_id;
	const char *unlimited_role_id;
	const char *webhook_url;
	int links_per_month;
} fb_brand_cfg;

typedef struct fb_host_api {
	uint32_t abi_version;
	const hw_app_host_ctx *hw;
	const fb_brand_cfg *brands;
	size_t brand_count;
	int max_user_routes;
	const char *const *protected_zones;
	size_t protected_zone_count;
	const char *const *edge_ips;
	size_t edge_ip_count;
	void *host_ud;

	int (*reply_interaction)(void *host_ud, const fb_interaction *ix, const fb_reply *reply);
	int (*send_webhook)(void *host_ud, const char *webhook_url, const char *content);
	int (*discord_rest)(void *host_ud, const char *method, const char *path, const char *json_body,
	                    char *resp_buf, size_t resp_cap);
	int (*redis_hset)(void *host_ud, const char *key, const char *field, const char *val);
	int (*redis_hdel)(void *host_ud, const char *key, const char *field);
	int (*redis_hset_batch)(void *host_ud, const char *key, const char *const *fields,
	                        const char *const *vals, size_t count);
	int (*redis_hdel_batch)(void *host_ud, const char *key, const char *const *fields, size_t count);
	void (*log_msg)(void *host_ud, int level, const char *fmt, ...);
	/* Dedicated community Postgres pool (COMMUNITY_DATABASE_URL, e.g. link_dispenser_* & link_route). */
	const hw_app_pg_pool *community_pg;
} fb_host_api;

typedef struct fb_feature_module {
	uint32_t abi_version;
	const char *name;
	const char *version;
	void *(*init)(const fb_host_api *host, const char *prev_state_json, char *err, size_t err_cap);
	const char *(*commands_manifest_json)(void *state);
	int (*on_interaction)(void *state, const fb_interaction *ix, fb_reply *out_reply);
	int (*on_http)(void *state, const hw_app_http_req *req, hw_app_http_resp *resp);
	int (*allow_domain)(void *state, const char *domain);
	int (*export_state)(void *state, char *buf, size_t cap);
	void (*destroy)(void *state);
} fb_feature_module;

typedef const fb_feature_module *(*fb_feature_entry_fn)(void);

#ifdef __cplusplus
}
#endif

#endif

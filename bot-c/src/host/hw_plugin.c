/*
 * hw_plugin.c - holyWisp hw_app_module_v1 dynamic plugin for Fracital Bot.
 *
 * Exports hw_app_module_v1() with name = "fracital_bot", mounts /discord/verify
 * and /ask, shares host->pg and host->redis, runs the persistent Concord
 * gateway on dedicated shard pthreads (never blocking holyWisp's epoll loop),
 * and wires on_reload -> fb_hmr_reload_now().
 */
#define _POSIX_C_SOURCE 200809L

#include "bot_host.h"

#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct fb_plugin_state {
	hw_app_host_ctx hw_copy;   /* Snapshot of stack-allocated host_ctx passed to init */
	const hw_app_host_ctx *hw; /* Points to hw_copy; never destroy host's pg or redis */
	fb_pg_pool *own_pg;        /* Dedicated Fracital libpq pool (from DATABASE_URL) */
	fb_host_api host_api;
	fb_cmd_sync_ctx *cmd_sync;
	fb_holt_bridge *holt;
	fb_hmr_loader *hmr;
	fb_concord_gateway *gw;
} fb_plugin_state;

static const char *env_or(const char *name, const char *fallback) {
	const char *v = getenv(name);
	return (v && v[0] != '\0') ? v : fallback;
}

static void plugin_log_msg(void *ud, int level, const char *fmt, ...) {
	(void)ud;
	static const char *levels[] = { "DEBUG", "INFO", "WARN", "ERROR" };
	int idx = (level >= 0 && level <= 3) ? level : 1;
	fprintf(stderr, "[fracital_bot:%s] ", levels[idx]);
	va_list ap;
	va_start(ap, fmt);
	vfprintf(stderr, fmt, ap);
	va_end(ap);
	fputc('\n', stderr);
}

static int host_reply_interaction(void *host_ud, const fb_interaction *ix, const fb_reply *reply) {
	fb_plugin_state *st = (fb_plugin_state *)host_ud;
	if (!st || !st->gw) {
		return -1;
	}
	return fb_gateway_reply_interaction(st->gw, ix, reply);
}

static int host_send_webhook(void *host_ud, const char *webhook_url, const char *content) {
	fb_plugin_state *st = (fb_plugin_state *)host_ud;
	return fb_gateway_send_webhook(st ? st->gw : NULL, webhook_url, content);
}

static int host_discord_rest(void *host_ud, const char *method, const char *path,
                             const char *json_body, char *resp_buf, size_t resp_cap) {
	fb_plugin_state *st = (fb_plugin_state *)host_ud;
	if (!st || !st->gw) {
		return -1;
	}
	return fb_gateway_discord_rest(st->gw, method, path, json_body, resp_buf, resp_cap);
}

static int host_redis_hset(void *host_ud, const char *key, const char *field, const char *val) {
	fb_plugin_state *st = (fb_plugin_state *)host_ud;
	if (!st || !st->hw || !st->hw->redis || !st->hw->redis->ops || !st->hw->redis->ops->set) {
		return -1;
	}
	if (!key || !field || !val) {
		return -1;
	}
	char composite[512];
	int n = snprintf(composite, sizeof(composite), "%s:%s", key, field);
	if (n < 0 || (size_t)n >= sizeof(composite)) {
		return -1;
	}
	return st->hw->redis->ops->set(st->hw->redis->impl, composite, val, strlen(val), 0);
}

static int host_redis_hdel(void *host_ud, const char *key, const char *field) {
	fb_plugin_state *st = (fb_plugin_state *)host_ud;
	if (!st || !st->hw || !st->hw->redis || !st->hw->redis->ops || !st->hw->redis->ops->del) {
		return -1;
	}
	if (!key || !field) {
		return -1;
	}
	char composite[512];
	int n = snprintf(composite, sizeof(composite), "%s:%s", key, field);
	if (n < 0 || (size_t)n >= sizeof(composite)) {
		return -1;
	}
	return st->hw->redis->ops->del(st->hw->redis->impl, composite);
}

static int host_redis_hset_batch(void *host_ud, const char *key, const char *const *fields,
                                 const char *const *vals, size_t count) {
	for (size_t i = 0; i < count; i++) {
		if (host_redis_hset(host_ud, key, fields[i], vals[i]) != 0) {
			return -1;
		}
	}
	return 0;
}

static int host_redis_hdel_batch(void *host_ud, const char *key, const char *const *fields,
                                 size_t count) {
	for (size_t i = 0; i < count; i++) {
		if (host_redis_hdel(host_ud, key, fields[i]) != 0) {
			return -1;
		}
	}
	return 0;
}

static void on_features_reloaded(void *ud, uint64_t revision, const char *manifest_json) {
	fb_plugin_state *st = (fb_plugin_state *)ud;
	if (!st) {
		return;
	}
	plugin_log_msg(st, 1, "feature module active at revision %llu", (unsigned long long)revision);

	if (manifest_json && manifest_json[0] != '\0' && st->cmd_sync && st->gw &&
	    !fb_gateway_is_offline(st->gw)) {
		char err[256] = {0};
		fb_cmd_sync_status rc = fb_cmd_sync_maybe_sync(st->cmd_sync, manifest_json,
		                                               strlen(manifest_json), 0,
		                                               err, sizeof(err));
		if (rc == FB_CMD_SYNC_SYNCED) {
			plugin_log_msg(st, 1, "synced updated command manifest after HMR");
		} else if (rc == FB_CMD_SYNC_COOLDOWN) {
			plugin_log_msg(st, 2, "command manifest sync deferred by cooldown");
		} else if (rc == FB_CMD_SYNC_ERROR) {
			plugin_log_msg(st, 3, "command manifest sync error after HMR: %s", err);
		}
	}
}

static int plugin_cmd_sync_put(void *ud, const char *app_id, const char *guild_id,
                               const char *manifest_json, size_t manifest_len,
                               char *err, size_t err_cap) {
	fb_plugin_state *st = (fb_plugin_state *)ud;
	if (!st || !st->gw) {
		if (err && err_cap > 0) {
			snprintf(err, err_cap, "gateway not initialized");
		}
		return -1;
	}
	return fb_gateway_put_commands(st->gw, app_id, guild_id, manifest_json, manifest_len,
	                               err, err_cap);
}

static void plugin_destroy(void *state) {
	fb_plugin_state *st = (fb_plugin_state *)state;
	if (!st) {
		return;
	}
	fb_gateway_destroy(st->gw);
	fb_hmr_destroy(st->hmr);
	fb_holt_bridge_destroy(st->holt);
	fb_cmd_sync_destroy(st->cmd_sync);
	fb_pg_pool_destroy(st->own_pg);
	free(st);
}

static void *plugin_init(const hw_app_host_ctx *host, char *err, size_t err_cap) {
	if (!host || host->abi_version != HW_APP_ABI_VERSION) {
		if (err && err_cap > 0) {
			snprintf(err, err_cap, "unsupported hw_app_host_ctx ABI version");
		}
		return NULL;
	}

	fb_plugin_state *st = calloc(1, sizeof(*st));
	if (!st) {
		if (err && err_cap > 0) {
			snprintf(err, err_cap, "out of memory allocating fb_plugin_state");
		}
		return NULL;
	}

	/* Copy host_ctx by value: holyWisp passes a stack-allocated struct to init(). */
	st->hw_copy = *host;
	st->hw_copy.arg = NULL;
	/*
	 * Dedicated Fracital Postgres pool: holyWisp's shared host->pg is bound to
	 * HOLYWISP_PG_DSN (e.g. fg_api_beta on multi-tenant edge), so prefer
	 * FRACITAL_DATABASE_URL / DATABASE_URL (+ DATABASE_CA) when configured.
	 */
	const char *pg_dsn = env_or("FRACITAL_DATABASE_URL", env_or("DATABASE_URL", NULL));
	if (pg_dsn) {
		char pg_err[256] = { 0 };
		st->own_pg = fb_pg_pool_create(pg_dsn, env_or("DATABASE_CA", NULL), 8,
		                               pg_err, sizeof(pg_err));
		if (st->own_pg) {
			st->hw_copy.pg = fb_pg_pool_as_hw(st->own_pg);
			if (pg_err[0]) {
				plugin_log_msg(st, 2, "dedicated Postgres pool created with initial connect warning: %s", pg_err);
			} else {
				plugin_log_msg(st, 1, "connected dedicated Fracital Postgres pool");
			}
		} else {
			plugin_log_msg(st, 2, "dedicated Postgres pool unavailable (%s); falling back to host->pg",
			               pg_err[0] ? pg_err : "unknown");
		}
	}
	st->hw = &st->hw_copy;
	st->host_api.abi_version = FRACITAL_BOT_ABI_VERSION;
	st->host_api.hw = &st->hw_copy;
	st->host_api.host_ud = st;
	st->host_api.max_user_routes = atoi(env_or("FRACITAL_BOT_MAX_USER_ROUTES", "5"));
	if (st->host_api.max_user_routes <= 0) {
		st->host_api.max_user_routes = 5;
	}
	st->host_api.reply_interaction = host_reply_interaction;
	st->host_api.send_webhook = host_send_webhook;
	st->host_api.discord_rest = host_discord_rest;
	st->host_api.redis_hset = host_redis_hset;
	st->host_api.redis_hdel = host_redis_hdel;
	st->host_api.redis_hset_batch = host_redis_hset_batch;
	st->host_api.redis_hdel_batch = host_redis_hdel_batch;
	st->host_api.log_msg = plugin_log_msg;

	/* Optional Holt HMAC bridge for single-connection Discord event forwarding. */
	const char *holt_url = env_or("HOLT_HOOK_URL", NULL);
	const char *holt_secret = env_or("HOLT_HOOK_SECRET", NULL);
	if (holt_url && holt_secret) {
		fb_holt_bridge_cfg hcfg;
		memset(&hcfg, 0, sizeof(hcfg));
		hcfg.endpoint_url = holt_url;
		hcfg.secret = holt_secret;
		hcfg.timeout_ms = 5000;
		hcfg.now_sec_fn = host->wall_sec;
		hcfg.clock_ud = host->clock_ud;
		st->holt = fb_holt_bridge_create(&hcfg);
	}

	/* Zero-spam SHA-256 command sync manager. */
	const char *app_id = env_or("DISCORD_APP_ID", env_or("DISCORD_APPLICATION_ID", NULL));
	fb_cmd_sync_cfg scfg;
	memset(&scfg, 0, sizeof(scfg));
	scfg.cache_path = env_or("FRACITAL_BOT_CMD_CACHE", "/tmp/fracital-bot-commands.sha256");
	scfg.app_id = app_id;
	scfg.guild_id = env_or("DISCORD_GUILD_ID", NULL);
	scfg.cooldown_sec = FB_CMD_SYNC_DEFAULT_CD;
	scfg.put_fn = plugin_cmd_sync_put;
	scfg.put_ud = st;
	scfg.now_sec_fn = host->wall_sec;
	scfg.clock_ud = host->clock_ud;
	st->cmd_sync = fb_cmd_sync_create(&scfg);
	if (!st->cmd_sync) {
		if (err && err_cap > 0) {
			snprintf(err, err_cap, "failed to initialize fb_cmd_sync");
		}
		plugin_destroy(st);
		return NULL;
	}

	/* Hot-module-reload loader for libfracital_bot_features.so. */
	const char *so_path = env_or("FRACITAL_BOT_FEATURES_SO",
	                             (host->arg && host->arg[0]) ? host->arg
	                                                         : "./libfracital_bot_features.so");
	fb_hmr_cfg rcfg;
	memset(&rcfg, 0, sizeof(rcfg));
	rcfg.so_path = so_path;
	rcfg.tmp_dir = env_or("FRACITAL_BOT_HMR_TMP_DIR", NULL);
	rcfg.host_api = &st->host_api;
	rcfg.on_reloaded = on_features_reloaded;
	rcfg.on_reloaded_ud = st;

	st->hmr = fb_hmr_create(&rcfg, err, err_cap);
	if (!st->hmr) {
		plugin_destroy(st);
		return NULL;
	}
	if (fb_hmr_start_watcher(st->hmr, err, err_cap) != 0) {
		plugin_log_msg(st, 2, "inotify watcher unavailable (%s); SIGHUP reload still active",
		               (err && err[0]) ? err : "unknown");
	}

	/* Persistent Concord gateway with built-in sharding. */
	fb_gateway_cfg gcfg;
	memset(&gcfg, 0, sizeof(gcfg));
	gcfg.bot_token = env_or("DISCORD_BOT_TOKEN", NULL);
	gcfg.app_id = app_id;
	gcfg.env_shard_id = env_or("DISCORD_SHARD_ID", NULL);
	gcfg.env_shard_count = env_or("DISCORD_SHARD_COUNT", NULL);
	gcfg.identify_stagger_ms = FB_IDENTIFY_STAGGER_MS;
	gcfg.hmr = st->hmr;
	gcfg.holt = st->holt;
	gcfg.cmd_sync = st->cmd_sync;
	gcfg.log_msg = plugin_log_msg;
	gcfg.log_ud = st;

	st->gw = fb_gateway_create(&gcfg, err, err_cap);
	if (!st->gw) {
		plugin_destroy(st);
		return NULL;
	}
	if (fb_gateway_start(st->gw, err, err_cap) != 0) {
		plugin_destroy(st);
		return NULL;
	}

	return st;
}

static int plugin_on_http(void *state, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_plugin_state *st = (fb_plugin_state *)state;
	if (!st || !st->hmr) {
		return 0;
	}
	return fb_hmr_on_http(st->hmr, req, resp);
}

static int plugin_allow_domain(void *state, const char *domain) {
	fb_plugin_state *st = (fb_plugin_state *)state;
	if (!st || !st->hmr) {
		return -1;
	}
	return fb_hmr_allow_domain(st->hmr, domain);
}

static int plugin_on_reload(void *state, char *err, size_t err_cap) {
	fb_plugin_state *st = (fb_plugin_state *)state;
	if (!st || !st->hmr) {
		if (err && err_cap > 0) {
			snprintf(err, err_cap, "HMR loader not initialized");
		}
		return -1;
	}
	return fb_hmr_reload_now(st->hmr, err, err_cap);
}

static const hw_app_module g_fracital_bot_module = {
	.abi_version = HW_APP_ABI_VERSION,
	.name = "fracital_bot",
	.default_mounts = {
		"/discord/verify",
		"/ask",
		"/browser-auth",
		"/api/",
		"/api"
	},
	.default_mount_count = 5,
	.init = plugin_init,
	.on_http = plugin_on_http,
	.on_ws = NULL,
	.allow_domain = plugin_allow_domain,
	.on_reload = plugin_on_reload,
	.destroy = plugin_destroy
};

const hw_app_module *hw_app_module_v1(void) {
	return &g_fracital_bot_module;
}

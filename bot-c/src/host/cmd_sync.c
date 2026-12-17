/*
 * cmd_sync.c - Zero-spam SHA-256 Discord application command manifest sync.
 *
 * Canonicalizes the JSON manifest, hashes it with OpenSSL EVP_sha256(),
 * persists the last synced hash on disk (commands.sha256), and enforces a
 * cooldown window so hot reloads never spam Discord's command PUT endpoint.
 */
#define _POSIX_C_SOURCE 200809L

#include "bot_host.h"

#include <ctype.h>
#include <errno.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#include <openssl/evp.h>

struct fb_cmd_sync_ctx {
	pthread_mutex_t mu;
	char *cache_path;
	char *app_id;
	char *guild_id;
	int64_t cooldown_sec;
	fb_cmd_sync_put_fn put_fn;
	void *put_ud;
	int64_t (*now_sec_fn)(void *clock_ud);
	void *clock_ud;
	char last_hash[FB_SHA256_HEX_LEN + 1];
	int has_hash;
	int64_t last_sync_sec;
	uint64_t api_calls;
};

static int64_t sync_now_sec(const fb_cmd_sync_ctx *ctx) {
	if (ctx && ctx->now_sec_fn) {
		return ctx->now_sec_fn(ctx->clock_ud);
	}
	return (int64_t)time(NULL);
}

static void set_err(char *err, size_t err_cap, const char *msg) {
	if (err && err_cap > 0) {
		snprintf(err, err_cap, "%s", msg ? msg : "unknown error");
	}
}

static int is_valid_sha256_hex(const char *s) {
	if (!s) {
		return 0;
	}
	size_t n = strlen(s);
	if (n != FB_SHA256_HEX_LEN) {
		return 0;
	}
	for (size_t i = 0; i < n; i++) {
		unsigned char c = (unsigned char)s[i];
		if (!isxdigit(c)) {
			return 0;
		}
	}
	return 1;
}

int fb_cmd_sync_hash_manifest(const char *manifest_json, size_t len,
                              char out_hex[FB_SHA256_HEX_LEN + 1]) {
	if (!manifest_json || !out_hex) {
		return -1;
	}

	EVP_MD_CTX *mdctx = EVP_MD_CTX_new();
	if (!mdctx) {
		return -1;
	}
	if (EVP_DigestInit_ex(mdctx, EVP_sha256(), NULL) != 1) {
		EVP_MD_CTX_free(mdctx);
		return -1;
	}

	/* Strip insignificant JSON whitespace outside quoted strings. */
	unsigned char chunk[512];
	size_t chunk_len = 0;
	int in_string = 0;
	int escaped = 0;

	for (size_t i = 0; i < len; i++) {
		unsigned char c = (unsigned char)manifest_json[i];
		if (in_string) {
			if (escaped) {
				escaped = 0;
			} else if (c == '\\') {
				escaped = 1;
			} else if (c == '"') {
				in_string = 0;
			}
			chunk[chunk_len++] = c;
		} else {
			if (c == ' ' || c == '\t' || c == '\r' || c == '\n') {
				continue;
			}
			if (c == '"') {
				in_string = 1;
			}
			chunk[chunk_len++] = c;
		}

		if (chunk_len == sizeof(chunk)) {
			if (EVP_DigestUpdate(mdctx, chunk, chunk_len) != 1) {
				EVP_MD_CTX_free(mdctx);
				return -1;
			}
			chunk_len = 0;
		}
	}

	if (chunk_len > 0) {
		if (EVP_DigestUpdate(mdctx, chunk, chunk_len) != 1) {
			EVP_MD_CTX_free(mdctx);
			return -1;
		}
	}

	unsigned char digest[EVP_MAX_MD_SIZE];
	unsigned int digest_len = 0;
	if (EVP_DigestFinal_ex(mdctx, digest, &digest_len) != 1 || digest_len != 32) {
		EVP_MD_CTX_free(mdctx);
		return -1;
	}
	EVP_MD_CTX_free(mdctx);

	static const char hex_chars[] = "0123456789abcdef";
	for (unsigned int i = 0; i < 32; i++) {
		out_hex[i * 2] = hex_chars[(digest[i] >> 4) & 0x0F];
		out_hex[i * 2 + 1] = hex_chars[digest[i] & 0x0F];
	}
	out_hex[FB_SHA256_HEX_LEN] = '\0';
	return 0;
}

static void load_disk_hash(fb_cmd_sync_ctx *ctx) {
	if (!ctx || !ctx->cache_path || ctx->cache_path[0] == '\0') {
		return;
	}
	FILE *fp = fopen(ctx->cache_path, "r");
	if (!fp) {
		return;
	}
	char buf[128];
	if (fgets(buf, sizeof(buf), fp)) {
		size_t n = strlen(buf);
		while (n > 0 && (buf[n - 1] == '\n' || buf[n - 1] == '\r' || buf[n - 1] == ' ' || buf[n - 1] == '\t')) {
			buf[--n] = '\0';
		}
		for (size_t i = 0; i < n; i++) {
			buf[i] = (char)tolower((unsigned char)buf[i]);
		}
		if (is_valid_sha256_hex(buf)) {
			memcpy(ctx->last_hash, buf, FB_SHA256_HEX_LEN + 1);
			ctx->has_hash = 1;
		}
	}
	fclose(fp);
}

static int save_disk_hash(const fb_cmd_sync_ctx *ctx, const char *hash_hex, char *err, size_t err_cap) {
	if (!ctx || !ctx->cache_path || ctx->cache_path[0] == '\0') {
		return 0;
	}
	size_t path_len = strlen(ctx->cache_path);
	char *tmp_path = malloc(path_len + 32);
	if (!tmp_path) {
		set_err(err, err_cap, "out of memory allocating cache temp path");
		return -1;
	}
	snprintf(tmp_path, path_len + 32, "%s.tmp.%ld", ctx->cache_path, (long)getpid());

	FILE *fp = fopen(tmp_path, "w");
	if (!fp) {
		if (err && err_cap > 0) {
			snprintf(err, err_cap, "failed to open %s: %s", tmp_path, strerror(errno));
		}
		free(tmp_path);
		return -1;
	}
	int wrote_ok = (fprintf(fp, "%s\n", hash_hex) > 0);
	int close_ok = (fclose(fp) == 0);
	if (!wrote_ok || !close_ok) {
		unlink(tmp_path);
		free(tmp_path);
		set_err(err, err_cap, "failed writing command hash cache");
		return -1;
	}
	if (rename(tmp_path, ctx->cache_path) != 0) {
		if (err && err_cap > 0) {
			snprintf(err, err_cap, "failed renaming %s to %s: %s", tmp_path, ctx->cache_path, strerror(errno));
		}
		unlink(tmp_path);
		free(tmp_path);
		return -1;
	}
	free(tmp_path);
	return 0;
}

fb_cmd_sync_ctx *fb_cmd_sync_create(const fb_cmd_sync_cfg *cfg) {
	if (!cfg) {
		return NULL;
	}
	fb_cmd_sync_ctx *ctx = calloc(1, sizeof(*ctx));
	if (!ctx) {
		return NULL;
	}
	if (pthread_mutex_init(&ctx->mu, NULL) != 0) {
		free(ctx);
		return NULL;
	}
	if (cfg->cache_path && cfg->cache_path[0] != '\0') {
		ctx->cache_path = strdup(cfg->cache_path);
		if (!ctx->cache_path) {
			goto fail;
		}
	}
	if (cfg->app_id && cfg->app_id[0] != '\0') {
		ctx->app_id = strdup(cfg->app_id);
		if (!ctx->app_id) {
			goto fail;
		}
	}
	if (cfg->guild_id && cfg->guild_id[0] != '\0') {
		ctx->guild_id = strdup(cfg->guild_id);
		if (!ctx->guild_id) {
			goto fail;
		}
	}
	ctx->cooldown_sec = (cfg->cooldown_sec > 0) ? cfg->cooldown_sec : FB_CMD_SYNC_DEFAULT_CD;
	ctx->put_fn = cfg->put_fn;
	ctx->put_ud = cfg->put_ud;
	ctx->now_sec_fn = cfg->now_sec_fn;
	ctx->clock_ud = cfg->clock_ud;

	load_disk_hash(ctx);
	return ctx;

fail:
	fb_cmd_sync_destroy(ctx);
	return NULL;
}

void fb_cmd_sync_destroy(fb_cmd_sync_ctx *ctx) {
	if (!ctx) {
		return;
	}
	pthread_mutex_destroy(&ctx->mu);
	free(ctx->cache_path);
	free(ctx->app_id);
	free(ctx->guild_id);
	free(ctx);
}

fb_cmd_sync_status fb_cmd_sync_maybe_sync(fb_cmd_sync_ctx *ctx,
                                          const char *manifest_json,
                                          size_t manifest_len,
                                          int force,
                                          char *err,
                                          size_t err_cap) {
	if (!ctx || !manifest_json) {
		set_err(err, err_cap, "invalid arguments to fb_cmd_sync_maybe_sync");
		return FB_CMD_SYNC_ERROR;
	}

	char digest[FB_SHA256_HEX_LEN + 1];
	if (fb_cmd_sync_hash_manifest(manifest_json, manifest_len, digest) != 0) {
		set_err(err, err_cap, "failed to hash command manifest");
		return FB_CMD_SYNC_ERROR;
	}

	pthread_mutex_lock(&ctx->mu);

	if (ctx->has_hash && strcmp(ctx->last_hash, digest) == 0) {
		pthread_mutex_unlock(&ctx->mu);
		return FB_CMD_SYNC_UNCHANGED;
	}

	int64_t now = sync_now_sec(ctx);
	if (!force && ctx->last_sync_sec > 0 && (now - ctx->last_sync_sec) < ctx->cooldown_sec) {
		pthread_mutex_unlock(&ctx->mu);
		return FB_CMD_SYNC_COOLDOWN;
	}

	if (!ctx->put_fn) {
		pthread_mutex_unlock(&ctx->mu);
		set_err(err, err_cap, "no put_fn configured for command sync");
		return FB_CMD_SYNC_ERROR;
	}

	char put_err[256] = {0};
	int rc = ctx->put_fn(ctx->put_ud, ctx->app_id, ctx->guild_id,
	                     manifest_json, manifest_len, put_err, sizeof(put_err));
	ctx->api_calls++;
	if (rc != 0) {
		pthread_mutex_unlock(&ctx->mu);
		set_err(err, err_cap, put_err[0] ? put_err : "command sync put_fn failed");
		return FB_CMD_SYNC_ERROR;
	}

	memcpy(ctx->last_hash, digest, FB_SHA256_HEX_LEN + 1);
	ctx->has_hash = 1;
	ctx->last_sync_sec = now;

	char disk_err[256] = {0};
	if (save_disk_hash(ctx, digest, disk_err, sizeof(disk_err)) != 0) {
		/* Sync succeeded on Discord; report disk warning only if caller provided err buffer. */
		set_err(err, err_cap, disk_err);
	}

	pthread_mutex_unlock(&ctx->mu);
	return FB_CMD_SYNC_SYNCED;
}

uint64_t fb_cmd_sync_api_calls(const fb_cmd_sync_ctx *ctx) {
	if (!ctx) {
		return 0;
	}
	return ctx->api_calls;
}

const char *fb_cmd_sync_last_hash(const fb_cmd_sync_ctx *ctx) {
	if (!ctx || !ctx->has_hash) {
		return "";
	}
	return ctx->last_hash;
}

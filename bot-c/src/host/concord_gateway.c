/*
 * concord_gateway.c - Persistent Concord Discord Gateway manager with built-in
 * sharding, 5500ms IDENTIFY stagger, thread-per-shard isolation, REST helpers,
 * and Holt event forwarding.
 *
 * Links against Concord when compiled with -DFB_WITH_CONCORD=1.
 * Runs cleanly in offline/mock mode when DISCORD_BOT_TOKEN is unset, and with
 * only the WebSocket gateway disabled when built without Concord (REST stays live).
 */
#define _POSIX_C_SOURCE 200809L

#include "bot_host.h"

#include <ctype.h>
#include <errno.h>
#include <inttypes.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#include <curl/curl.h>

#ifdef FB_WITH_CONCORD
#include "discord.h"
#include "discord-internal.h"
#endif

#define FB_DISCORD_API_BASE "https://discord.com/api/v10"
#define FB_INTENT_MESSAGE_CONTENT (1ULL << 15)

typedef struct fb_shard_worker {
	struct fb_concord_gateway *gw;
	int shard_id;
	int local_idx;
	pthread_t thread;
	int thread_started;
#ifdef FB_WITH_CONCORD
	struct discord *client;
	int shard_pair[2];
	struct integers shard_vec;
#endif
} fb_shard_worker;

struct fb_concord_gateway {
	char *bot_token;
	char app_id[64];
	fb_shard_plan plan;
	fb_hmr_loader *hmr;
	fb_holt_bridge *holt;
	fb_cmd_sync_ctx *cmd_sync;
	void (*log_msg)(void *ud, int level, const char *fmt, ...);
	void *log_ud;

	int offline_mode;
	int started;
	volatile int stop_requested;

	pthread_mutex_t mu;
	int async_workers;
	fb_shard_worker *workers;
	int worker_count;
};

static void set_err(char *err, size_t err_cap, const char *msg) {
	if (err && err_cap > 0) {
		snprintf(err, err_cap, "%s", msg ? msg : "unknown error");
	}
}

static void gw_log(const fb_concord_gateway *gw, int level, const char *fmt, ...) {
	if (!gw || !gw->log_msg) {
		return;
	}
	char buf[1024];
	va_list ap;
	va_start(ap, fmt);
	vsnprintf(buf, sizeof(buf), fmt, ap);
	va_end(ap);
	gw->log_msg(gw->log_ud, level, "%s", buf);
}

/* ---- Minimal curl response buffer & JSON helpers ------------------------ */

typedef struct curl_buf {
	char *data;
	size_t len;
	size_t cap;
} curl_buf;

static size_t curl_write_cb(char *ptr, size_t size, size_t nmemb, void *ud) {
	curl_buf *b = (curl_buf *)ud;
	size_t n = size * nmemb;
	if (!b || !b->data || b->cap == 0) {
		return n;
	}
	size_t avail = (b->cap - 1) - b->len;
	size_t copy = n < avail ? n : avail;
	if (copy > 0) {
		memcpy(b->data + b->len, ptr, copy);
		b->len += copy;
		b->data[b->len] = '\0';
	}
	return n;
}

static size_t json_escape(const char *src, char *dst, size_t dst_cap) {
	if (!dst || dst_cap == 0) {
		return 0;
	}
	if (!src) {
		dst[0] = '\0';
		return 0;
	}
	size_t out = 0;
	for (const unsigned char *p = (const unsigned char *)src; *p; p++) {
		unsigned char c = *p;
		const char *esc = NULL;
		char ubuf[8];
		switch (c) {
		case '"':  esc = "\\\""; break;
		case '\\': esc = "\\\\"; break;
		case '\b': esc = "\\b"; break;
		case '\f': esc = "\\f"; break;
		case '\n': esc = "\\n"; break;
		case '\r': esc = "\\r"; break;
		case '\t': esc = "\\t"; break;
		default:
			if (c < 0x20) {
				snprintf(ubuf, sizeof(ubuf), "\\u%04x", (unsigned)c);
				esc = ubuf;
			}
			break;
		}
		if (esc) {
			size_t elen = strlen(esc);
			if (out + elen >= dst_cap) {
				break;
			}
			memcpy(dst + out, esc, elen);
			out += elen;
		} else {
			if (out + 1 >= dst_cap) {
				break;
			}
			dst[out++] = (char)c;
		}
	}
	dst[out] = '\0';
	return out;
}

static int json_find_int(const char *json, const char *key, int *out_val) {
	if (!json || !key || !out_val) {
		return 0;
	}
	char pat[128];
	snprintf(pat, sizeof(pat), "\"%s\"", key);
	const char *p = strstr(json, pat);
	if (!p) {
		return 0;
	}
	p += strlen(pat);
	while (*p && (*p == ' ' || *p == '\t' || *p == ':')) {
		p++;
	}
	if (!*p || (!isdigit((unsigned char)*p) && *p != '-')) {
		return 0;
	}
	char *endptr = NULL;
	long v = strtol(p, &endptr, 10);
	if (endptr == p) {
		return 0;
	}
	*out_val = (int)v;
	return 1;
}

static int json_find_str(const char *json, const char *key, char *out, size_t out_cap) {
	if (!json || !key || !out || out_cap == 0) {
		return 0;
	}
	char pat[128];
	snprintf(pat, sizeof(pat), "\"%s\"", key);
	const char *p = strstr(json, pat);
	if (!p) {
		return 0;
	}
	p += strlen(pat);
	while (*p && (*p == ' ' || *p == '\t' || *p == ':')) {
		p++;
	}
	if (*p != '"') {
		return 0;
	}
	p++;
	size_t n = 0;
	while (*p && *p != '"' && n + 1 < out_cap) {
		if (*p == '\\' && p[1]) {
			p++;
		}
		out[n++] = *p++;
	}
	out[n] = '\0';
	return (*p == '"') ? 1 : 0;
}

static int parse_nonneg_int(const char *s, int *out) {
	if (!s || !s[0] || !out) {
		return 0;
	}
	char *endptr = NULL;
	long v = strtol(s, &endptr, 10);
	if (!endptr || *endptr != '\0' || v < 0 || v > 100000) {
		return 0;
	}
	*out = (int)v;
	return 1;
}

static int discord_rest_raw(const char *bot_token, const char *method, const char *url,
                            const char *json_body, char *resp_buf, size_t resp_cap,
                            long *http_status_out) {
	CURL *curl = curl_easy_init();
	if (!curl) {
		return -1;
	}

	struct curl_slist *hdrs = NULL;
	if (bot_token && bot_token[0] != '\0') {
		char auth[256];
		snprintf(auth, sizeof(auth), "Authorization: Bot %s", bot_token);
		hdrs = curl_slist_append(hdrs, auth);
	}
	hdrs = curl_slist_append(hdrs, "Content-Type: application/json");
	hdrs = curl_slist_append(hdrs, "User-Agent: FracitalBotC (https://fracit.al, 1.0)");

	curl_buf cbuf = { .data = resp_buf, .len = 0, .cap = resp_cap };
	if (resp_buf && resp_cap > 0) {
		resp_buf[0] = '\0';
	}

	curl_easy_setopt(curl, CURLOPT_URL, url);
	curl_easy_setopt(curl, CURLOPT_HTTPHEADER, hdrs);
	curl_easy_setopt(curl, CURLOPT_CUSTOMREQUEST, method ? method : "GET");
	if (json_body) {
		curl_easy_setopt(curl, CURLOPT_POSTFIELDS, json_body);
		curl_easy_setopt(curl, CURLOPT_POSTFIELDSIZE_LARGE, (curl_off_t)strlen(json_body));
	}
	curl_easy_setopt(curl, CURLOPT_TIMEOUT_MS, 10000L);
	curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
	curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, curl_write_cb);
	curl_easy_setopt(curl, CURLOPT_WRITEDATA, &cbuf);

	CURLcode cres = curl_easy_perform(curl);
	long status = 0;
	if (cres == CURLE_OK) {
		curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &status);
	}
	curl_slist_free_all(hdrs);
	curl_easy_cleanup(curl);

	if (http_status_out) {
		*http_status_out = status;
	}
	if (cres != CURLE_OK) {
		return -1;
	}
	return (status >= 200 && status < 300) ? 0 : -1;
}

/* ---- Shard Plan Resolution ---------------------------------------------- */

int fb_shard_plan_resolve(const char *bot_token,
                          const char *env_shard_id,
                          const char *env_shard_count,
                          fb_shard_plan *out,
                          char *err,
                          size_t err_cap) {
	if (!out) {
		set_err(err, err_cap, "NULL shard plan output");
		return -1;
	}
	memset(out, 0, sizeof(*out));
	out->total_shards = 1;
	out->shard_start = 0;
	out->shard_count_local = 1;
	out->max_concurrency = 1;
	out->identify_stagger_ms = FB_IDENTIFY_STAGGER_MS;
	snprintf(out->gateway_url, sizeof(out->gateway_url), "wss://gateway.discord.gg");

	int have_count_override = 0;
	int count_override = 1;
	if (env_shard_count && env_shard_count[0] != '\0') {
		if (!parse_nonneg_int(env_shard_count, &count_override) || count_override < 1) {
			set_err(err, err_cap, "invalid DISCORD_SHARD_COUNT");
			return -1;
		}
		have_count_override = 1;
	}

	/* Query /gateway/bot when online to discover recommended shards and max_concurrency. */
	if (bot_token && bot_token[0] != '\0') {
		char resp[2048];
		long status = 0;
		if (discord_rest_raw(bot_token, "GET", FB_DISCORD_API_BASE "/gateway/bot",
		                     NULL, resp, sizeof(resp), &status) == 0) {
			int rec_shards = 1;
			if (json_find_int(resp, "shards", &rec_shards) && rec_shards >= 1) {
				out->total_shards = rec_shards;
			}
			int mc = 1;
			if (json_find_int(resp, "max_concurrency", &mc) && mc >= 1) {
				out->max_concurrency = mc;
			}
			char url_buf[256];
			if (json_find_str(resp, "url", url_buf, sizeof(url_buf)) && url_buf[0] != '\0') {
				snprintf(out->gateway_url, sizeof(out->gateway_url), "%s", url_buf);
			}
		}
	}

	if (have_count_override) {
		out->total_shards = count_override;
	}
	out->shard_count_local = out->total_shards;

	if (env_shard_id && env_shard_id[0] != '\0') {
		int sid = 0;
		if (!parse_nonneg_int(env_shard_id, &sid) || sid >= out->total_shards) {
			set_err(err, err_cap, "DISCORD_SHARD_ID out of range for total_shards");
			return -1;
		}
		out->shard_start = sid;
		out->shard_count_local = 1;
	}

	return 0;
}

/* ---- Concord Gateway Callbacks ------------------------------------------ */

#ifdef FB_WITH_CONCORD

static pthread_once_t g_ccord_init_once = PTHREAD_ONCE_INIT;

static void ccord_init_once_fn(void) {
	ccord_global_init();
}

static void on_concord_ready(struct discord *client, const struct discord_ready *event) {
	fb_shard_worker *w = (fb_shard_worker *)discord_get_data(client);
	if (!w || !w->gw) {
		return;
	}
	fb_concord_gateway *gw = w->gw;

	if (event && event->application && event->application->id != 0) {
		pthread_mutex_lock(&gw->mu);
		if (gw->app_id[0] == '\0') {
			snprintf(gw->app_id, sizeof(gw->app_id), "%" PRIu64, event->application->id);
		}
		pthread_mutex_unlock(&gw->mu);
	}

	const char *uname = (event && event->user && event->user->username) ? event->user->username : "bot";
	const char *disc = (event && event->user && event->user->discriminator) ? event->user->discriminator : "0000";
	gw_log(gw, 1, "shard %d/%d READY as %s#%s",
	       w->shard_id, gw->plan.total_shards, uname, disc);

	/* Sync slash commands once from shard 0 using zero-spam SHA-256 guard. */
	if (w->local_idx == 0 && gw->cmd_sync && gw->hmr) {
		char *manifest = malloc(128 * 1024);
		if (manifest) {
			int mlen = fb_hmr_get_manifest(gw->hmr, manifest, 128 * 1024);
			if (mlen > 0) {
				char serr[256] = {0};
				fb_cmd_sync_status st = fb_cmd_sync_maybe_sync(gw->cmd_sync, manifest,
				                                               (size_t)mlen, 0,
				                                               serr, sizeof(serr));
				if (st == FB_CMD_SYNC_SYNCED) {
					gw_log(gw, 1, "command manifest synced to Discord");
				} else if (st == FB_CMD_SYNC_ERROR) {
					gw_log(gw, 3, "command manifest sync failed: %s", serr);
				}
			}
			free(manifest);
		}
	}
}

static int ix_opt_is_true(const fb_interaction *ix, const char *name) {
	if (!ix || !ix->options || !name) {
		return 0;
	}
	for (size_t i = 0; i < ix->option_count; i++) {
		const fb_option *o = &ix->options[i];
		if (!o->name || strcmp(o->name, name) != 0 || !o->value) {
			continue;
		}
		if (strcmp(o->value, "true") == 0 || strcmp(o->value, "1") == 0) {
			return 1;
		}
		return 0;
	}
	return 0;
}

static int ix_should_defer_command(const fb_interaction *ix) {
	return ix && ix->kind == FB_INTERACTION_COMMAND && ix->command_name &&
	       (strcmp(ix->command_name, "check") == 0 ||
	        strcmp(ix->command_name, "bulkcheck") == 0 ||
	        strcmp(ix->command_name, "Check URLs") == 0 ||
	        strcmp(ix->command_name, "status") == 0);
}

static int ix_should_defer_component(const fb_interaction *ix) {
	return ix && ix->kind == FB_INTERACTION_COMPONENT && ix->custom_id &&
	       (strncmp(ix->custom_id, "bp:", 3) == 0 ||
	        strncmp(ix->custom_id, "bn:", 3) == 0 ||
	        strncmp(ix->custom_id, "rc:", 3) == 0);
}

static int json_unescape_str_field(const char *json, const char *key, char *out, size_t out_cap) {
	if (!json || !key || !out || out_cap == 0) {
		return 0;
	}
	char pat[128];
	snprintf(pat, sizeof(pat), "\"%s\"", key);
	const char *p = json;
	while ((p = strstr(p, pat)) != NULL) {
		p += strlen(pat);
		while (*p && (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n')) {
			p++;
		}
		if (*p != ':') {
			continue;
		}
		p++;
		while (*p && (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n')) {
			p++;
		}
		if (*p != '"') {
			return 0;
		}
		p++;
		size_t n = 0;
		while (*p && *p != '"' && n + 1 < out_cap) {
			if (*p == '\\' && p[1]) {
				p++;
				switch (*p) {
				case 'n':  out[n++] = '\n'; break;
				case 'r':  out[n++] = '\r'; break;
				case 't':  out[n++] = '\t'; break;
				case '"':  out[n++] = '"';  break;
				case '\\': out[n++] = '\\'; break;
				case '/':  out[n++] = '/';  break;
				default:   out[n++] = *p;   break;
				}
				p++;
			} else {
				out[n++] = *p++;
			}
		}
		out[n] = '\0';
		return 1;
	}
	return 0;
}

static int json_extract_object_for_key(const char *json, const char *key, char *out, size_t out_cap) {
	if (!json || !key || !key[0] || !out || out_cap < 3) {
		return 0;
	}
	out[0] = '\0';
	char pat[96];
	snprintf(pat, sizeof(pat), "\"%s\"", key);
	const char *p = json;
	while ((p = strstr(p, pat)) != NULL) {
		p += strlen(pat);
		while (*p && (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n')) {
			p++;
		}
		if (*p != ':') {
			continue;
		}
		p++;
		while (*p && (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n')) {
			p++;
		}
		if (*p != '{') {
			return 0;
		}
		const char *start = p;
		int depth = 0;
		int in_str = 0;
		int esc = 0;
		for (; *p; p++) {
			char c = *p;
			if (in_str) {
				if (esc) esc = 0;
				else if (c == '\\') esc = 1;
				else if (c == '"') in_str = 0;
			} else {
				if (c == '"') in_str = 1;
				else if (c == '{') depth++;
				else if (c == '}') {
					depth--;
					if (depth == 0) {
						size_t len = (size_t)(p - start + 1);
						if (len >= out_cap) {
							return 0;
						}
						memcpy(out, start, len);
						out[len] = '\0';
						return 1;
					}
				}
			}
		}
		return 0;
	}
	return 0;
}

static void extract_resolved_message_text(const char *msg_json, char *out, size_t out_cap) {
	if (!msg_json || !out || out_cap == 0) {
		return;
	}
	out[0] = '\0';
	size_t pos = 0;

	if (json_unescape_str_field(msg_json, "content", out, out_cap)) {
		pos = strlen(out);
	}

	/* Also collect any embed URLs present in the resolved message JSON. */
	const char *p = strstr(msg_json, "\"embeds\"");
	if (!p) {
		return;
	}
	while ((p = strstr(p, "\"url\"")) != NULL && pos + 2 < out_cap) {
		p += 5;
		while (*p && (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n')) {
			p++;
		}
		if (*p != ':') {
			continue;
		}
		p++;
		while (*p && (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n')) {
			p++;
		}
		if (*p != '"') {
			continue;
		}
		p++;
		if (strncmp(p, "http://", 7) != 0 && strncmp(p, "https://", 8) != 0) {
			continue;
		}
		if (pos > 0 && pos + 1 < out_cap) {
			out[pos++] = ' ';
		}
		while (*p && *p != '"' && pos + 1 < out_cap) {
			if (*p == '\\' && p[1]) {
				p++;
			}
			out[pos++] = *p++;
		}
		out[pos] = '\0';
	}
}

static int send_interaction_defer(fb_concord_gateway *gw,
                                  const fb_interaction *ix,
                                  int defer_type,
                                  int ephemeral) {
	if (!gw || !ix || !ix->interaction_id || !ix->token) {
		return -1;
	}
	if (gw->offline_mode) {
		return 0;
	}
	char path[512];
	snprintf(path, sizeof(path), "/interactions/%s/%s/callback", ix->interaction_id, ix->token);
	char body[128];
	if (defer_type == 5 && ephemeral) {
		snprintf(body, sizeof(body), "{\"type\":5,\"data\":{\"flags\":64}}");
	} else {
		snprintf(body, sizeof(body), "{\"type\":%d}", defer_type);
	}
	char resp[512] = { 0 };
	int rc = -1;
	for (int attempt = 0; attempt < 2; attempt++) {
		resp[0] = '\0';
		rc = fb_gateway_discord_rest(gw, "POST", path, body, resp, sizeof(resp));
		if (rc == 0) {
			break;
		}
		if (attempt == 0 &&
		    strstr(resp, "10062") == NULL &&
		    strstr(resp, "40060") == NULL) {
			struct timespec ts = { .tv_sec = 0, .tv_nsec = 100000000L };
			nanosleep(&ts, NULL);
			continue;
		}
		break;
	}
	if (rc != 0) {
		gw_log(gw, 3, "interaction defer REST failed (type=%d rc=%d body=%.200s)",
		       defer_type, rc, resp);
	}
	return rc;
}

#define FB_MAX_ASYNC_IX_WORKERS 32

static long parse_retry_after_ms(const char *json, long fallback_ms) {
	if (!json) {
		return fallback_ms;
	}
	const char *p = strstr(json, "\"retry_after\"");
	if (!p) {
		return fallback_ms;
	}
	p += 13;
	while (*p && (*p == ' ' || *p == '\t' || *p == ':')) {
		p++;
	}
	char *endp = NULL;
	double sec = strtod(p, &endp);
	if (endp == p || sec < 0.0) {
		return fallback_ms;
	}
	long ms = (long)(sec * 1000.0) + 150L;
	if (ms < 300L) ms = 300L;
	if (ms > 4000L) ms = 4000L;
	return ms;
}

static int patch_interaction_original(fb_concord_gateway *gw,
                                      const char *app_id,
                                      const fb_interaction *ix,
                                      const fb_reply *reply) {
	if (!gw || !ix || !reply || !ix->token || !app_id || app_id[0] == '\0') {
		if (gw) {
			gw_log(gw, 3, "interaction patch skipped: missing app_id or token");
		}
		return -1;
	}
	if (gw->offline_mode) {
		return 0;
	}
	char path[512];
	snprintf(path, sizeof(path), "/webhooks/%s/%s/messages/@original", app_id, ix->token);

	char *body = malloc(32 * 1024);
	if (!body) {
		return -1;
	}

	char esc_content[FB_REPLY_BUF_CAP * 2];
	json_escape(reply->content, esc_content, sizeof(esc_content));

	size_t pos = 0;
	pos += (size_t)snprintf(body + pos, 32 * 1024 - pos,
	                        "{\"content\":\"%s\"", esc_content);
	if (pos < 32 * 1024 && reply->embeds_json[0] != '\0') {
		pos += (size_t)snprintf(body + pos, 32 * 1024 - pos, ",\"embeds\":%s",
		                        reply->embeds_json);
	}
	if (pos < 32 * 1024 && reply->components_json[0] != '\0') {
		pos += (size_t)snprintf(body + pos, 32 * 1024 - pos, ",\"components\":%s",
		                        reply->components_json);
	}
	if (pos < 32 * 1024) {
		pos += (size_t)snprintf(body + pos, 32 * 1024 - pos, "}");
	}

	int rc = -1;
	if (pos > 0 && pos < 32 * 1024) {
		char resp[512] = { 0 };
		for (int attempt = 0; attempt < 4; attempt++) {
			resp[0] = '\0';
			rc = fb_gateway_discord_rest(gw, "PATCH", path, body, resp, sizeof(resp));
			if (rc == 0) {
				break;
			}
			if (attempt == 3) {
				gw_log(gw, 3, "interaction patch REST failed after %d attempts (rc=%d body=%.200s)",
				       attempt + 1, rc, resp);
				break;
			}
			long delay_ms = parse_retry_after_ms(resp, 500L * (attempt + 1));
			gw_log(gw, 3, "interaction patch REST failed (attempt=%d rc=%d body=%.160s); retrying in %ldms",
			       attempt + 1, rc, resp, delay_ms);
			struct timespec ts = { .tv_sec = delay_ms / 1000L, .tv_nsec = (delay_ms % 1000L) * 1000000L };
			nanosleep(&ts, NULL);
		}
	}
	free(body);
	return rc;
}

typedef struct fb_async_ix_job {
	fb_concord_gateway *gw;
	char app_id[64];
	char *interaction_id;
	char *token;
	char *guild_id;
	char *channel_id;
	char *user_id;
	char *command_name;
	char *subcommand;
	char *custom_id;
	char *focused_name;
	char *focused_value;
	char *role_strs[FB_MAX_ROLES];
	const char *role_ptrs[FB_MAX_ROLES];
	size_t role_count;
	char *opt_names[FB_MAX_OPTIONS];
	char *opt_vals[FB_MAX_OPTIONS];
	char *opt_att_urls[FB_MAX_OPTIONS];
	fb_option opts[FB_MAX_OPTIONS];
	size_t opt_count;
	fb_interaction ix;
} fb_async_ix_job;

static void async_ix_job_free(fb_async_ix_job *job) {
	if (!job) return;
	free(job->interaction_id);
	free(job->token);
	free(job->guild_id);
	free(job->channel_id);
	free(job->user_id);
	free(job->command_name);
	free(job->subcommand);
	free(job->custom_id);
	free(job->focused_name);
	free(job->focused_value);
	for (size_t i = 0; i < job->role_count; i++) free(job->role_strs[i]);
	for (size_t i = 0; i < job->opt_count; i++) {
		free(job->opt_names[i]);
		free(job->opt_vals[i]);
		free(job->opt_att_urls[i]);
	}
	free(job);
}

static char *dup_opt_str(const char *s) {
	return s ? strdup(s) : NULL;
}

static void *async_ix_worker_main(void *arg) {
	fb_async_ix_job *job = (fb_async_ix_job *)arg;
	fb_concord_gateway *gw = job->gw;
	fb_reply *reply = calloc(1, sizeof(*reply));
	if (reply) {
		int rc = fb_hmr_on_interaction(gw->hmr, &job->ix, reply);
		if (rc > 0 || (rc == 0 && (reply->content[0] != '\0' || reply->embeds_json[0] != '\0' ||
		                           reply->choices_json[0] != '\0' || reply->is_modal))) {
			int send_rc = patch_interaction_original(gw, job->app_id, &job->ix, reply);
			if (send_rc != 0) {
				gw_log(gw, 3, "interaction reply failed (deferred=1 kind=%d cmd=%s custom_id=%s guild=%s)",
				       (int)job->ix.kind,
				       job->ix.command_name ? job->ix.command_name : "",
				       job->ix.custom_id ? job->ix.custom_id : "",
				       job->ix.guild_id ? job->ix.guild_id : "");
			}
		}
		free(reply->attachment_data);
		free(reply);
	}
	pthread_mutex_lock(&gw->mu);
	if (gw->async_workers > 0) gw->async_workers--;
	pthread_mutex_unlock(&gw->mu);
	async_ix_job_free(job);
	return NULL;
}

static int spawn_async_deferred_ix(fb_concord_gateway *gw, const char *app_id,
                                   const fb_interaction *ix) {
	pthread_mutex_lock(&gw->mu);
	if (gw->stop_requested || gw->async_workers >= FB_MAX_ASYNC_IX_WORKERS) {
		pthread_mutex_unlock(&gw->mu);
		return -1;
	}
	gw->async_workers++;
	pthread_mutex_unlock(&gw->mu);

	fb_async_ix_job *job = calloc(1, sizeof(*job));
	if (!job) {
		pthread_mutex_lock(&gw->mu);
		gw->async_workers--;
		pthread_mutex_unlock(&gw->mu);
		return -1;
	}
	job->gw = gw;
	snprintf(job->app_id, sizeof(job->app_id), "%s", app_id ? app_id : "");
	job->ix = *ix;
	job->interaction_id = dup_opt_str(ix->interaction_id);
	job->token = dup_opt_str(ix->token);
	job->guild_id = dup_opt_str(ix->guild_id);
	job->channel_id = dup_opt_str(ix->channel_id);
	job->user_id = dup_opt_str(ix->user_id);
	job->command_name = dup_opt_str(ix->command_name);
	job->subcommand = dup_opt_str(ix->subcommand);
	job->custom_id = dup_opt_str(ix->custom_id);
	job->focused_name = dup_opt_str(ix->focused_name);
	job->focused_value = dup_opt_str(ix->focused_value);

	job->ix.interaction_id = job->interaction_id;
	job->ix.token = job->token;
	job->ix.guild_id = job->guild_id;
	job->ix.channel_id = job->channel_id;
	job->ix.user_id = job->user_id;
	job->ix.command_name = job->command_name;
	job->ix.subcommand = job->subcommand;
	job->ix.custom_id = job->custom_id;
	job->ix.focused_name = job->focused_name;
	job->ix.focused_value = job->focused_value;

	job->role_count = ix->role_count < FB_MAX_ROLES ? ix->role_count : FB_MAX_ROLES;
	for (size_t i = 0; i < job->role_count; i++) {
		job->role_strs[i] = dup_opt_str(ix->role_ids[i]);
		job->role_ptrs[i] = job->role_strs[i];
	}
	job->ix.role_ids = job->role_ptrs;
	job->ix.role_count = job->role_count;

	job->opt_count = ix->option_count < FB_MAX_OPTIONS ? ix->option_count : FB_MAX_OPTIONS;
	for (size_t i = 0; i < job->opt_count; i++) {
		job->opt_names[i] = dup_opt_str(ix->options[i].name);
		job->opt_vals[i] = dup_opt_str(ix->options[i].value);
		job->opt_att_urls[i] = dup_opt_str(ix->options[i].attachment_url);
		job->opts[i].name = job->opt_names[i];
		job->opts[i].value = job->opt_vals[i];
		job->opts[i].attachment_url = job->opt_att_urls[i];
	}
	job->ix.options = job->opts;
	job->ix.option_count = job->opt_count;

	pthread_t tid;
	pthread_attr_t attr;
	pthread_attr_init(&attr);
	pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
	int prc = pthread_create(&tid, &attr, async_ix_worker_main, job);
	pthread_attr_destroy(&attr);
	if (prc != 0) {
		async_ix_job_free(job);
		pthread_mutex_lock(&gw->mu);
		gw->async_workers--;
		pthread_mutex_unlock(&gw->mu);
		return -1;
	}
	return 0;
}

static void on_concord_interaction(struct discord *client, const struct discord_interaction *ev) {
	fb_shard_worker *w = (fb_shard_worker *)discord_get_data(client);
	if (!w || !w->gw || !w->gw->hmr || !ev) {
		return;
	}
	fb_concord_gateway *gw = w->gw;

	fb_interaction ix;
	memset(&ix, 0, sizeof(ix));

	switch (ev->type) {
	case DISCORD_INTERACTION_APPLICATION_COMMAND:
		ix.kind = FB_INTERACTION_COMMAND;
		break;
	case DISCORD_INTERACTION_APPLICATION_COMMAND_AUTOCOMPLETE:
		ix.kind = FB_INTERACTION_AUTOCOMPLETE;
		break;
	case DISCORD_INTERACTION_MESSAGE_COMPONENT:
		ix.kind = FB_INTERACTION_COMPONENT;
		break;
	case DISCORD_INTERACTION_MODAL_SUBMIT:
		ix.kind = FB_INTERACTION_MODAL;
		break;
	default:
		return;
	}

	char id_buf[32], guild_buf[32], chan_buf[32], user_buf[32];
	snprintf(id_buf, sizeof(id_buf), "%" PRIu64, ev->id);
	snprintf(guild_buf, sizeof(guild_buf), "%" PRIu64, ev->guild_id);
	snprintf(chan_buf, sizeof(chan_buf), "%" PRIu64, ev->channel_id);
	ix.interaction_id = id_buf;
	ix.token = ev->token ? ev->token : "";
	ix.guild_id = ev->guild_id ? guild_buf : "";
	ix.channel_id = ev->channel_id ? chan_buf : "";

	const struct discord_user *u = (ev->member && ev->member->user) ? ev->member->user : ev->user;
	if (u) {
		snprintf(user_buf, sizeof(user_buf), "%" PRIu64, u->id);
		ix.user_id = user_buf;
		ix.user_is_bot = u->bot ? 1 : 0;
	} else {
		ix.user_id = "";
	}

	char role_strs[FB_MAX_ROLES][32];
	const char *role_ptrs[FB_MAX_ROLES];
	size_t role_count = 0;
	if (ev->member) {
		/* ManageGuild (1<<5) or Administrator (1<<3) */
		if (ev->member->permissions & ((1ULL << 5) | (1ULL << 3))) {
			ix.is_staff = 1;
		}
		if (ev->member->roles && ev->member->roles->array) {
			for (int i = 0; i < ev->member->roles->size && role_count < FB_MAX_ROLES; i++) {
				snprintf(role_strs[role_count], sizeof(role_strs[role_count]),
				         "%" PRIu64, ev->member->roles->array[i]);
				role_ptrs[role_count] = role_strs[role_count];
				role_count++;
			}
		}
	}
	ix.role_ids = role_ptrs;
	ix.role_count = role_count;

	fb_option opts[FB_MAX_OPTIONS];
	memset(opts, 0, sizeof(opts));
	size_t opt_count = 0;
	char target_content[4096] = { 0 };
	char file_url[1024] = { 0 };

	if (ev->data) {
		ix.command_name = ev->data->name;
		ix.custom_id = ev->data->custom_id;

		const struct discord_application_command_interaction_data_options *src_opts = ev->data->options;
		/* Unwrap single subcommand if option type == 1 (SUB_COMMAND). */
		if (src_opts && src_opts->size == 1 && src_opts->array &&
		    src_opts->array[0].type == 1) {
			ix.subcommand = src_opts->array[0].name;
			src_opts = src_opts->array[0].options;
		}
		if (src_opts && src_opts->array) {
			for (int i = 0; i < src_opts->size && opt_count < FB_MAX_OPTIONS; i++) {
				const struct discord_application_command_interaction_data_option *o = &src_opts->array[i];
				opts[opt_count].name = o->name;
				opts[opt_count].value = o->value;
				if (o->focused) {
					ix.focused_name = o->name;
					ix.focused_value = o->value;
				}
				if (o->name && strcmp(o->name, "file") == 0 && o->value && o->value[0] &&
				    ev->data->resolved && ev->data->resolved->attachments) {
					char att_obj[1536];
					if (json_extract_object_for_key(ev->data->resolved->attachments,
					                                o->value, att_obj, sizeof(att_obj)) &&
					    json_unescape_str_field(att_obj, "url", file_url, sizeof(file_url))) {
						opts[opt_count].attachment_url = file_url;
					}
				}
				opt_count++;
			}
		}
		if (file_url[0] && opt_count < FB_MAX_OPTIONS) {
			opts[opt_count].name = "_file_url";
			opts[opt_count].value = file_url;
			opt_count++;
		}
		if (ev->data->type == 3 && ev->data->resolved && ev->data->resolved->messages &&
		    opt_count < FB_MAX_OPTIONS) {
			char target_id_buf[32] = { 0 };
			char msg_obj[8192];
			int got_msg = 0;
			if (ev->data->target_id != 0) {
				snprintf(target_id_buf, sizeof(target_id_buf), "%" PRIu64, ev->data->target_id);
				got_msg = json_extract_object_for_key(ev->data->resolved->messages,
				                                      target_id_buf, msg_obj, sizeof(msg_obj));
			}
			const char *src_json = got_msg ? msg_obj : ev->data->resolved->messages;
			extract_resolved_message_text(src_json, target_content, sizeof(target_content));
			opts[opt_count].name = "_target_content";
			opts[opt_count].value = target_content;
			opt_count++;
		}
		if (ev->data->values && ev->data->values->array) {
			for (int i = 0; i < ev->data->values->size && opt_count < FB_MAX_OPTIONS; i++) {
				opts[opt_count].name = "value";
				opts[opt_count].value = ev->data->values->array[i];
				opt_count++;
			}
		}
	}
	ix.options = opts;
	ix.option_count = opt_count;

	char app_id_buf[64] = { 0 };
	if (ev->application_id != 0) {
		snprintf(app_id_buf, sizeof(app_id_buf), "%" PRIu64, ev->application_id);
	} else {
		pthread_mutex_lock(&gw->mu);
		snprintf(app_id_buf, sizeof(app_id_buf), "%s", gw->app_id);
		pthread_mutex_unlock(&gw->mu);
	}

	int deferred = 0;
	if (ix_should_defer_command(&ix)) {
		int ephemeral = ix_opt_is_true(&ix, "hidden");
		if (send_interaction_defer(gw, &ix, 5, ephemeral) == 0) {
			deferred = 1;
		} else {
			/* Running a slow command inline on the Concord gateway thread blocks
			 * event handling and causes cascading 10062 timeouts on other clicks. */
			gw_log(gw, 3, "interaction defer failed (cmd=%s guild=%s); dropping instead of blocking gateway",
			       ix.command_name ? ix.command_name : "",
			       ix.guild_id ? ix.guild_id : "");
			return;
		}
	} else if (ix_should_defer_component(&ix)) {
		if (send_interaction_defer(gw, &ix, 6, 0) == 0) {
			deferred = 1;
		} else {
			gw_log(gw, 3, "interaction defer failed (custom_id=%s guild=%s); dropping instead of blocking gateway",
			       ix.custom_id ? ix.custom_id : "",
			       ix.guild_id ? ix.guild_id : "");
			return;
		}
	}

	if (deferred && spawn_async_deferred_ix(gw, app_id_buf, &ix) == 0) {
		return;
	}

	fb_reply *reply = calloc(1, sizeof(*reply));
	if (!reply) {
		return;
	}
	int rc = fb_hmr_on_interaction(gw->hmr, &ix, reply);
	if (rc > 0 || (rc == 0 && (reply->content[0] != '\0' || reply->embeds_json[0] != '\0' ||
	                           reply->choices_json[0] != '\0' || reply->is_modal))) {
		int send_rc = deferred ? patch_interaction_original(gw, app_id_buf, &ix, reply)
		                       : fb_gateway_reply_interaction(gw, &ix, reply);
		if (send_rc != 0) {
			gw_log(gw, 3, "interaction reply failed (deferred=%d kind=%d cmd=%s custom_id=%s guild=%s)",
			       deferred,
			       (int)ix.kind,
			       ix.command_name ? ix.command_name : "",
			       ix.custom_id ? ix.custom_id : "",
			       ix.guild_id ? ix.guild_id : "");
		}
	}
	free(reply->attachment_data);
	free(reply);
}

static void forward_message_event(fb_concord_gateway *gw, const char *event_type,
                                  const struct discord_message *msg) {
	if (!gw || !gw->holt || !msg) {
		return;
	}
	char esc_content[8192];
	char esc_user[256];
	json_escape(msg->content ? msg->content : "", esc_content, sizeof(esc_content));
	json_escape((msg->author && msg->author->username) ? msg->author->username : "",
	            esc_user, sizeof(esc_user));

	char payload[10240];
	int n = snprintf(payload, sizeof(payload),
	                 "{\"id\":\"%" PRIu64 "\",\"channel_id\":\"%" PRIu64 "\","
	                 "\"guild_id\":\"%" PRIu64 "\",\"content\":\"%s\","
	                 "\"author\":{\"id\":\"%" PRIu64 "\",\"username\":\"%s\",\"bot\":%s}}",
	                 msg->id, msg->channel_id, msg->guild_id, esc_content,
	                 msg->author ? msg->author->id : (uint64_t)0,
	                 esc_user,
	                 (msg->author && msg->author->bot) ? "true" : "false");
	if (n > 0 && (size_t)n < sizeof(payload)) {
		char err[256] = {0};
		if (fb_holt_bridge_forward_event(gw->holt, event_type, payload, (size_t)n,
		                                 err, sizeof(err)) != 0) {
			gw_log(gw, 3, "holt forward %s failed: %s", event_type, err);
		}
	}
}

static void on_concord_message_create(struct discord *client, const struct discord_message *msg) {
	fb_shard_worker *w = (fb_shard_worker *)discord_get_data(client);
	if (w && w->gw) {
		forward_message_event(w->gw, "MESSAGE_CREATE", msg);
	}
}

static void on_concord_message_update(struct discord *client, const struct discord_message *msg) {
	fb_shard_worker *w = (fb_shard_worker *)discord_get_data(client);
	if (w && w->gw) {
		forward_message_event(w->gw, "MESSAGE_UPDATE", msg);
	}
}

static void on_concord_message_delete(struct discord *client,
                                      const struct discord_message_delete *ev) {
	fb_shard_worker *w = (fb_shard_worker *)discord_get_data(client);
	if (!w || !w->gw || !w->gw->holt || !ev) {
		return;
	}
	char payload[256];
	int n = snprintf(payload, sizeof(payload),
	                 "{\"id\":\"%" PRIu64 "\",\"channel_id\":\"%" PRIu64 "\","
	                 "\"guild_id\":\"%" PRIu64 "\"}",
	                 ev->id, ev->channel_id, ev->guild_id);
	if (n > 0 && (size_t)n < sizeof(payload)) {
		char err[256] = {0};
		(void)fb_holt_bridge_forward_event(w->gw->holt, "MESSAGE_DELETE", payload,
		                                   (size_t)n, err, sizeof(err));
	}
}

static void on_concord_guild_member_add(struct discord *client,
                                        const struct discord_guild_member *ev) {
	fb_shard_worker *w = (fb_shard_worker *)discord_get_data(client);
	if (!w || !w->gw || !w->gw->holt || !ev) {
		return;
	}
	char esc_user[256];
	json_escape((ev->user && ev->user->username) ? ev->user->username : "",
	            esc_user, sizeof(esc_user));
	char payload[512];
	int n = snprintf(payload, sizeof(payload),
	                 "{\"guild_id\":\"%" PRIu64 "\",\"user\":{\"id\":\"%" PRIu64 "\","
	                 "\"username\":\"%s\",\"bot\":%s}}",
	                 ev->guild_id,
	                 ev->user ? ev->user->id : (uint64_t)0,
	                 esc_user,
	                 (ev->user && ev->user->bot) ? "true" : "false");
	if (n > 0 && (size_t)n < sizeof(payload)) {
		char err[256] = {0};
		(void)fb_holt_bridge_forward_event(w->gw->holt, "GUILD_MEMBER_ADD", payload,
		                                   (size_t)n, err, sizeof(err));
	}
}

static void on_concord_guild_member_remove(struct discord *client,
                                           const struct discord_guild_member_remove *ev) {
	fb_shard_worker *w = (fb_shard_worker *)discord_get_data(client);
	if (!w || !w->gw || !w->gw->holt || !ev) {
		return;
	}
	char esc_user[256];
	json_escape((ev->user && ev->user->username) ? ev->user->username : "",
	            esc_user, sizeof(esc_user));
	char payload[512];
	int n = snprintf(payload, sizeof(payload),
	                 "{\"guild_id\":\"%" PRIu64 "\",\"user\":{\"id\":\"%" PRIu64 "\","
	                 "\"username\":\"%s\",\"bot\":%s}}",
	                 ev->guild_id,
	                 ev->user ? ev->user->id : (uint64_t)0,
	                 esc_user,
	                 (ev->user && ev->user->bot) ? "true" : "false");
	if (n > 0 && (size_t)n < sizeof(payload)) {
		char err[256] = {0};
		(void)fb_holt_bridge_forward_event(w->gw->holt, "GUILD_MEMBER_REMOVE", payload,
		                                   (size_t)n, err, sizeof(err));
	}
}

static void sleep_interruptible_ms(const fb_concord_gateway *gw, uint64_t ms) {
	uint64_t elapsed = 0;
	while (elapsed < ms && !gw->stop_requested) {
		uint64_t step = (ms - elapsed > 100) ? 100 : (ms - elapsed);
		struct timespec ts;
		ts.tv_sec = (time_t)(step / 1000);
		ts.tv_nsec = (long)((step % 1000) * 1000000L);
		nanosleep(&ts, NULL);
		elapsed += step;
	}
}

static void *shard_thread_main(void *arg) {
	fb_shard_worker *w = (fb_shard_worker *)arg;
	fb_concord_gateway *gw = w->gw;

	int mc = gw->plan.max_concurrency > 0 ? gw->plan.max_concurrency : 1;
	uint64_t bucket = (uint64_t)(w->local_idx / mc);
	uint64_t delay_ms = bucket * (uint64_t)gw->plan.identify_stagger_ms;
	if (delay_ms > 0) {
		sleep_interruptible_ms(gw, delay_ms);
	}
	if (gw->stop_requested) {
		return NULL;
	}

	struct discord *client = discord_init(gw->bot_token);
	if (!client) {
		gw_log(gw, 3, "discord_init failed on shard %d", w->shard_id);
		return NULL;
	}

	pthread_mutex_lock(&gw->mu);
	w->client = client;
	pthread_mutex_unlock(&gw->mu);

	discord_set_data(client, w);
	discord_add_intents(client,
	                    DISCORD_GATEWAY_GUILDS |
	                    DISCORD_GATEWAY_GUILD_MEMBERS |
	                    DISCORD_GATEWAY_GUILD_MESSAGES |
	                    DISCORD_GATEWAY_DIRECT_MESSAGES |
	                    FB_INTENT_MESSAGE_CONTENT);

	if (gw->plan.total_shards > 1) {
		w->shard_pair[0] = w->shard_id;
		w->shard_pair[1] = gw->plan.total_shards;
		w->shard_vec.size = 2;
		w->shard_vec.array = w->shard_pair;
		w->shard_vec.realsize = 2;
		client->gw.id.shard = &w->shard_vec;
	}

	discord_set_on_ready(client, on_concord_ready);
	discord_set_on_interaction_create(client, on_concord_interaction);
	discord_set_on_message_create(client, on_concord_message_create);
	discord_set_on_message_update(client, on_concord_message_update);
	discord_set_on_message_delete(client, on_concord_message_delete);
	discord_set_on_guild_member_add(client, on_concord_guild_member_add);
	discord_set_on_guild_member_remove(client, on_concord_guild_member_remove);

	discord_run(client);

	pthread_mutex_lock(&gw->mu);
	w->client = NULL;
	pthread_mutex_unlock(&gw->mu);

	/* Clear borrowed stack/struct shard vector before discord_cleanup(). */
	client->gw.id.shard = NULL;
	discord_cleanup(client);
	return NULL;
}

#endif /* FB_WITH_CONCORD */

/* ---- Public Gateway Lifecycle ------------------------------------------- */

fb_concord_gateway *fb_gateway_create(const fb_gateway_cfg *cfg, char *err, size_t err_cap) {
	if (!cfg) {
		set_err(err, err_cap, "NULL gateway config");
		return NULL;
	}

	fb_concord_gateway *gw = calloc(1, sizeof(*gw));
	if (!gw) {
		set_err(err, err_cap, "out of memory allocating fb_concord_gateway");
		return NULL;
	}
	if (pthread_mutex_init(&gw->mu, NULL) != 0) {
		free(gw);
		set_err(err, err_cap, "pthread_mutex_init failed");
		return NULL;
	}

	if (cfg->bot_token && cfg->bot_token[0] != '\0') {
		gw->bot_token = strdup(cfg->bot_token);
		if (!gw->bot_token) {
			fb_gateway_destroy(gw);
			set_err(err, err_cap, "out of memory copying bot_token");
			return NULL;
		}
		gw->offline_mode = 0;
	} else {
		gw->offline_mode = 1;
	}

	if (cfg->app_id && cfg->app_id[0] != '\0') {
		snprintf(gw->app_id, sizeof(gw->app_id), "%s", cfg->app_id);
	}

	gw->hmr = cfg->hmr;
	gw->holt = cfg->holt;
	gw->cmd_sync = cfg->cmd_sync;
	gw->log_msg = cfg->log_msg;
	gw->log_ud = cfg->log_ud;

	if (fb_shard_plan_resolve(gw->bot_token, cfg->env_shard_id, cfg->env_shard_count,
	                          &gw->plan, err, err_cap) != 0) {
		fb_gateway_destroy(gw);
		return NULL;
	}
	if (cfg->identify_stagger_ms > 0) {
		gw->plan.identify_stagger_ms = cfg->identify_stagger_ms;
	}

	return gw;
}

int fb_gateway_start(fb_concord_gateway *gw, char *err, size_t err_cap) {
	if (!gw) {
		set_err(err, err_cap, "NULL gateway");
		return -1;
	}
	if (gw->started) {
		return 0;
	}

	gw->stop_requested = 0;
	if (gw->offline_mode) {
		gw->started = 1;
		gw_log(gw, 1, "gateway started in offline/mock mode (DISCORD_BOT_TOKEN unset)");
		return 0;
	}

#ifdef FB_WITH_CONCORD
	pthread_once(&g_ccord_init_once, ccord_init_once_fn);

	int n = gw->plan.shard_count_local;
	gw->workers = calloc((size_t)n, sizeof(*gw->workers));
	if (!gw->workers) {
		set_err(err, err_cap, "out of memory allocating shard workers");
		return -1;
	}
	gw->worker_count = n;

	for (int i = 0; i < n; i++) {
		gw->workers[i].gw = gw;
		gw->workers[i].shard_id = gw->plan.shard_start + i;
		gw->workers[i].local_idx = i;
		if (pthread_create(&gw->workers[i].thread, NULL, shard_thread_main, &gw->workers[i]) != 0) {
			set_err(err, err_cap, "pthread_create failed for shard worker");
			fb_gateway_stop(gw);
			return -1;
		}
		gw->workers[i].thread_started = 1;
	}

	gw->started = 1;
	return 0;
#else
	/* Built without Concord: only the Discord WebSocket shard gateway is disabled.
	 * REST helpers (interaction replies, webhooks, command sync) and every HTTP
	 * route keep working, so this is not a plugin init failure. */
	gw->started = 1;
	gw_log(gw, 2, "Concord not linked (FB_WITH_CONCORD=0); Discord WebSocket gateway disabled, "
	       "REST helpers and HTTP routes remain active");
	(void)err;
	(void)err_cap;
	return 0;
#endif
}

void fb_gateway_stop(fb_concord_gateway *gw) {
	if (!gw) {
		return;
	}
	gw->stop_requested = 1;

#ifdef FB_WITH_CONCORD
	pthread_mutex_lock(&gw->mu);
	for (int i = 0; i < gw->worker_count; i++) {
		if (gw->workers[i].client) {
			discord_shutdown(gw->workers[i].client);
		}
	}
	pthread_mutex_unlock(&gw->mu);

	for (int i = 0; i < gw->worker_count; i++) {
		if (gw->workers[i].thread_started) {
			pthread_join(gw->workers[i].thread, NULL);
			gw->workers[i].thread_started = 0;
		}
	}
#endif

	for (int wait_i = 0; wait_i < 100; wait_i++) {
		pthread_mutex_lock(&gw->mu);
		int active = gw->async_workers;
		pthread_mutex_unlock(&gw->mu);
		if (active == 0) break;
		struct timespec ts = { .tv_sec = 0, .tv_nsec = 50000000L };
		nanosleep(&ts, NULL);
	}

	free(gw->workers);
	gw->workers = NULL;
	gw->worker_count = 0;
	gw->started = 0;
}

void fb_gateway_destroy(fb_concord_gateway *gw) {
	if (!gw) {
		return;
	}
	fb_gateway_stop(gw);
	pthread_mutex_destroy(&gw->mu);
	free(gw->bot_token);
	free(gw);
}

int fb_gateway_is_offline(const fb_concord_gateway *gw) {
	return gw ? gw->offline_mode : 1;
}

const fb_shard_plan *fb_gateway_shard_plan(const fb_concord_gateway *gw) {
	return gw ? &gw->plan : NULL;
}

int fb_gateway_dispatch_mock_interaction(fb_concord_gateway *gw,
                                         const fb_interaction *ix,
                                         fb_reply *out_reply) {
	if (!gw || !gw->hmr || !ix || !out_reply) {
		return -1;
	}
	return fb_hmr_on_interaction(gw->hmr, ix, out_reply);
}

/* ---- Discord REST & Interaction Reply Helpers --------------------------- */

int fb_gateway_discord_rest(fb_concord_gateway *gw,
                            const char *method,
                            const char *path,
                            const char *json_body,
                            char *resp_buf,
                            size_t resp_cap) {
	if (!gw || !path || path[0] == '\0') {
		return -1;
	}
	if (gw->offline_mode) {
		if (resp_buf && resp_cap > 0) {
			snprintf(resp_buf, resp_cap, "{\"offline\":true}");
		}
		return 0;
	}
	char url[512];
	snprintf(url, sizeof(url), "%s%s%s", FB_DISCORD_API_BASE,
	         (path[0] == '/') ? "" : "/", path);
	long status = 0;
	return discord_rest_raw(gw->bot_token, method, url, json_body, resp_buf, resp_cap, &status);
}

int fb_gateway_reply_interaction(fb_concord_gateway *gw,
                                 const fb_interaction *ix,
                                 const fb_reply *reply) {
	if (!gw || !ix || !reply || !ix->interaction_id || !ix->token) {
		return -1;
	}
	if (gw->offline_mode) {
		return 0;
	}

	char path[512];
	snprintf(path, sizeof(path), "/interactions/%s/%s/callback", ix->interaction_id, ix->token);

	char *body = malloc(32 * 1024);
	if (!body) {
		return -1;
	}

	int n = 0;
	if (reply->is_autocomplete) {
		n = snprintf(body, 32 * 1024, "{\"type\":8,\"data\":{\"choices\":%s}}",
		             reply->choices_json[0] ? reply->choices_json : "[]");
	} else if (reply->is_modal) {
		char cid[256], title[256], label[256], ph[512];
		json_escape(reply->modal_custom_id, cid, sizeof(cid));
		json_escape(reply->modal_title, title, sizeof(title));
		json_escape(reply->modal_label, label, sizeof(label));
		json_escape(reply->modal_placeholder, ph, sizeof(ph));
		n = snprintf(body, 32 * 1024,
		             "{\"type\":9,\"data\":{\"custom_id\":\"%s\",\"title\":\"%s\","
		             "\"components\":[{\"type\":1,\"components\":[{\"type\":4,"
		             "\"custom_id\":\"input\",\"style\":1,\"label\":\"%s\","
		             "\"placeholder\":\"%s\",\"required\":true}]}]}}",
		             cid, title, label, ph);
	} else {
		int cb_type = reply->is_update ? 7 : 4;
		char esc_content[FB_REPLY_BUF_CAP * 2];
		json_escape(reply->content, esc_content, sizeof(esc_content));

		size_t pos = 0;
		pos += (size_t)snprintf(body + pos, 32 * 1024 - pos,
		                        "{\"type\":%d,\"data\":{\"content\":\"%s\"",
		                        cb_type, esc_content);
		if (reply->ephemeral) {
			pos += (size_t)snprintf(body + pos, 32 * 1024 - pos, ",\"flags\":64");
		}
		if (reply->embeds_json[0] != '\0') {
			pos += (size_t)snprintf(body + pos, 32 * 1024 - pos, ",\"embeds\":%s",
			                        reply->embeds_json);
		}
		if (reply->components_json[0] != '\0') {
			pos += (size_t)snprintf(body + pos, 32 * 1024 - pos, ",\"components\":%s",
			                        reply->components_json);
		}
		pos += (size_t)snprintf(body + pos, 32 * 1024 - pos, "}}");
		n = (int)pos;
	}

	int rc = -1;
	if (n > 0 && n < 32 * 1024) {
		char resp[512] = { 0 };
		rc = fb_gateway_discord_rest(gw, "POST", path, body, resp, sizeof(resp));
		if (rc != 0) {
			gw_log(gw, 3, "interaction reply failed (rc=%d body=%.200s)", rc, resp);
		}
	}
	free(body);
	return rc;
}

int fb_gateway_send_webhook(fb_concord_gateway *gw,
                            const char *webhook_url,
                            const char *content) {
	if (!webhook_url || !webhook_url[0] || !content) {
		return -1;
	}
	if (gw && gw->offline_mode) {
		return 0;
	}
	char esc[4096];
	json_escape(content, esc, sizeof(esc));
	char body[4200];
	snprintf(body, sizeof(body), "{\"content\":\"%s\"}", esc);
	long status = 0;
	return discord_rest_raw(NULL, "POST", webhook_url, body, NULL, 0, &status);
}

int fb_gateway_put_commands(void *ud, const char *app_id, const char *guild_id,
                            const char *manifest_json, size_t manifest_len,
                            char *err, size_t err_cap) {
	fb_concord_gateway *gw = (fb_concord_gateway *)ud;
	if (!gw || !manifest_json || manifest_len == 0) {
		set_err(err, err_cap, "invalid arguments to fb_gateway_put_commands");
		return -1;
	}

	const char *effective_app = (app_id && app_id[0] != '\0') ? app_id : gw->app_id;
	if (!effective_app || effective_app[0] == '\0') {
		set_err(err, err_cap, "application_id not known yet for command sync");
		return -1;
	}

	char path[256];
	if (guild_id && guild_id[0] != '\0') {
		snprintf(path, sizeof(path), "/applications/%s/guilds/%s/commands",
		         effective_app, guild_id);
	} else {
		snprintf(path, sizeof(path), "/applications/%s/commands", effective_app);
	}

	char resp[1024] = {0};
	int rc = fb_gateway_discord_rest(gw, "PUT", path, manifest_json, resp, sizeof(resp));
	if (rc != 0) {
		if (err && err_cap > 0) {
			snprintf(err, err_cap, "Discord PUT %s failed: %.180s", path, resp);
		}
		return -1;
	}
	return 0;
}

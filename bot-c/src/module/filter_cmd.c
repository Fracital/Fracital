/*
 * filter_cmd.c - Public user-installable /check and /bulkcheck slash commands.
 *
 * Calls Holt's public filter REST API (HOLT_FILTER_API_URL, default
 * https://fracit.al/_holt/api/filter) with format="discord", extracts embeds
 * and components arrays into fb_reply, and maintains bounded in-memory
 * pagination sessions for /bulkcheck bp:<token> / bn:<token> button clicks.
 */
#define _POSIX_C_SOURCE 200809L

#include "module_internal.h"

#include <ctype.h>
#include <curl/curl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#define FB_DEFAULT_FILTER_API   "https://fracit.al/_holt/api/filter"
#define FB_BULK_MAX_RESP        (128U * 1024U)
#define FB_VENDORS_RESP_CAP     (64U * 1024U)
#define FB_CHECK_RESP_CAP       (64U * 1024U)
#define FB_MAX_DYNAMIC_VENDORS  128U
#define FB_VENDOR_CACHE_TTL_MS  60000ULL
#define FB_DEFAULT_VENDOR_COUNT 82U
#define FB_DEFAULT_LIVE_COUNT   72U

typedef struct fb_vendor_entry {
	char slug[48];
	char display_name[64];
	int configured;
} fb_vendor_entry;

static int get_holt_json(const char *path, char *resp_out, size_t resp_cap, long *status_out);

typedef struct fb_curl_buf {
	char *data;
	size_t len;
	size_t cap;
} fb_curl_buf;

static size_t curl_write_cb(void *ptr, size_t size, size_t nmemb, void *userdata) {
	size_t total = size * nmemb;
	fb_curl_buf *b = (fb_curl_buf *)userdata;
	if (!b || !ptr || total == 0) return total;
	if (b->len + total + 1 > b->cap) {
		size_t ncap = b->cap ? b->cap * 2 : 4096;
		while (ncap < b->len + total + 1) ncap *= 2;
		if (ncap > FB_BULK_MAX_RESP) return 0;
		char *nd = realloc(b->data, ncap);
		if (!nd) return 0;
		b->data = nd;
		b->cap = ncap;
	}
	memcpy(b->data + b->len, ptr, total);
	b->len += total;
	b->data[b->len] = '\0';
	return total;
}

static int post_filter_json(const char *path_suffix, const char *json_body,
                            char *resp_out, size_t resp_cap, long *status_out) {
	const char *env_base = getenv("HOLT_FILTER_API_URL");
	int use_loopback = (!env_base || !env_base[0]);
	const char *base = use_loopback ? FB_DEFAULT_FILTER_API : env_base;

	char url[512];
	snprintf(url, sizeof(url), "%s%s", base, path_suffix);

	CURL *curl = curl_easy_init();
	if (!curl) return -1;

	fb_curl_buf buf = { 0 };
	struct curl_slist *hdrs = NULL;
	struct curl_slist *resolve_list = NULL;
	hdrs = curl_slist_append(hdrs, "Content-Type: application/json");
	hdrs = curl_slist_append(hdrs, "Accept: application/json");

	curl_easy_setopt(curl, CURLOPT_URL, url);
	if (use_loopback) {
		/* Avoid hairpin NAT timeouts when calling fracit.al from edge itself. */
		resolve_list = curl_slist_append(resolve_list, "fracit.al:443:127.0.0.1");
		curl_easy_setopt(curl, CURLOPT_RESOLVE, resolve_list);
		curl_easy_setopt(curl, CURLOPT_SSL_VERIFYPEER, 0L);
	}
	curl_easy_setopt(curl, CURLOPT_POST, 1L);
	curl_easy_setopt(curl, CURLOPT_POSTFIELDS, json_body);
	curl_easy_setopt(curl, CURLOPT_POSTFIELDSIZE, (long)strlen(json_body));
	curl_easy_setopt(curl, CURLOPT_HTTPHEADER, hdrs);
	curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, curl_write_cb);
	curl_easy_setopt(curl, CURLOPT_WRITEDATA, &buf);
	curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT, 4L);
	curl_easy_setopt(curl, CURLOPT_TIMEOUT_MS, 30000L);
	curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);

	CURLcode res = curl_easy_perform(curl);
	long status = 0;
	curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &status);
	curl_slist_free_all(hdrs);
	curl_slist_free_all(resolve_list);
	curl_easy_cleanup(curl);

	if (status_out) *status_out = status;
	if (res != CURLE_OK || !buf.data || buf.len == 0) {
		free(buf.data);
		return -1;
	}
	if (buf.len >= resp_cap) {
		free(buf.data);
		return -1;
	}
	memcpy(resp_out, buf.data, buf.len + 1);
	free(buf.data);
	return 0;
}

/* Extracts a top-level JSON array value (e.g. "embeds":[...]) verbatim. */
static int json_extract_array(const char *json, const char *key, char *out, size_t out_cap) {
	if (!json || !key || !out || out_cap < 3) return 0;
	out[0] = '\0';
	char pat[64];
	snprintf(pat, sizeof(pat), "\"%s\"", key);
	const char *p = json;
	while ((p = strstr(p, pat)) != NULL) {
		p += strlen(pat);
		while (*p && isspace((unsigned char)*p)) p++;
		if (*p != ':') continue;
		p++;
		while (*p && isspace((unsigned char)*p)) p++;
		if (*p != '[') return 0;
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
				else if (c == '[') depth++;
				else if (c == ']') {
					depth--;
					if (depth == 0) {
						size_t len = (size_t)(p - start + 1);
						if (len >= out_cap) return 0;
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

static int apply_discord_payload(const char *resp, fb_reply *reply) {
	if (!json_extract_array(resp, "embeds", reply->embeds_json, sizeof(reply->embeds_json))) {
		return 0;
	}
	(void)json_extract_array(resp, "components", reply->components_json, sizeof(reply->components_json));
	return 1;
}

static void bulk_redis_key(const char *token, char *out, size_t out_cap) {
	snprintf(out, out_cap, "fb:bulk:%s", token);
}

static void save_bulk_session(fb_mod_state *st, const char *token, const char *urls,
                              size_t page, int nocache, int showms, int expanded) {
	uint64_t now = fb_now_ms(st->host);
	pthread_mutex_lock(&st->mu);
	size_t slot = 0;
	for (size_t i = 0; i < FB_MAX_BULK_SESSIONS; i++) {
		if (!st->bulks[i].active || now - st->bulks[i].created_ms > FB_BULK_TTL_MS) {
			slot = i;
			break;
		}
		if (st->bulks[i].created_ms < st->bulks[slot].created_ms) slot = i;
	}
	st->bulks[slot].active = 1;
	snprintf(st->bulks[slot].token, sizeof(st->bulks[slot].token), "%s", token);
	snprintf(st->bulks[slot].urls, sizeof(st->bulks[slot].urls), "%s", urls);
	st->bulks[slot].page = page;
	st->bulks[slot].nocache = nocache;
	st->bulks[slot].showms = showms;
	st->bulks[slot].expanded = expanded;
	st->bulks[slot].created_ms = now;
	pthread_mutex_unlock(&st->mu);

	/* Persist in Redis (EX 900) when available so sessions survive HMR/restarts. */
	if (st->host && st->host->hw && st->host->hw->redis &&
	    st->host->hw->redis->ops && st->host->hw->redis->ops->set) {
		char key[64];
		bulk_redis_key(token, key, sizeof(key));
		char esc_urls[4096];
		fb_json_escape(urls, esc_urls, sizeof(esc_urls));
		char val[4352];
		int n = snprintf(val, sizeof(val),
		                 "{\"urls\":\"%s\",\"page\":%zu,\"nocache\":%s,"
		                 "\"showms\":%s,\"expanded\":%s}",
		                 esc_urls, page,
		                 nocache ? "true" : "false",
		                 showms ? "true" : "false",
		                 expanded ? "true" : "false");
		if (n > 0 && (size_t)n < sizeof(val)) {
			(void)st->host->hw->redis->ops->set(st->host->hw->redis->impl,
			                                    key, val, (size_t)n,
			                                    FB_BULK_TTL_MS);
		}
	}
}

static int json_get_size_t(const char *json, const char *key, size_t *out_val) {
	if (!json || !key || !out_val) return 0;
	char pat[64];
	snprintf(pat, sizeof(pat), "\"%s\"", key);
	const char *p = strstr(json, pat);
	if (!p) return 0;
	p += strlen(pat);
	while (*p && isspace((unsigned char)*p)) p++;
	if (*p != ':') return 0;
	p++;
	while (*p && isspace((unsigned char)*p)) p++;
	if (!isdigit((unsigned char)*p)) return 0;
	char *endptr = NULL;
	unsigned long long v = strtoull(p, &endptr, 10);
	if (endptr == p) return 0;
	*out_val = (size_t)v;
	return 1;
}

static int load_bulk_session(fb_mod_state *st, const char *token, int delta,
                             char *urls_out, size_t urls_cap, size_t *page_out,
                             int *nocache_out, int *showms_out, int *expanded_out) {
	if (st->host && st->host->hw && st->host->hw->redis &&
	    st->host->hw->redis->ops && st->host->hw->redis->ops->get) {
		char key[64];
		bulk_redis_key(token, key, sizeof(key));
		char *val = NULL;
		size_t val_len = 0;
		if (st->host->hw->redis->ops->get(st->host->hw->redis->impl, key, &val, &val_len) == 0 &&
		    val && val_len > 0) {
			char *zval = malloc(val_len + 1);
			if (zval) {
				memcpy(zval, val, val_len);
				zval[val_len] = '\0';
				size_t p = 1;
				int got_urls = fb_json_get_string(zval, "urls", urls_out, urls_cap);
				(void)json_get_size_t(zval, "page", &p);
				int nc = fb_json_get_bool(zval, "nocache", 0);
				int sm = fb_json_get_bool(zval, "showms", 0);
				int ex = fb_json_get_bool(zval, "expanded", 0);
				free(zval);
				free(val);
				if (got_urls && urls_out[0]) {
					if (p < 1) p = 1;
					if (delta < 0 && p > 1) p--;
					else if (delta > 0) p++;
					*page_out = p;
					*nocache_out = nc;
					*showms_out = sm;
					*expanded_out = ex;
					save_bulk_session(st, token, urls_out, p, nc, sm, ex);
					return 1;
				}
			} else {
				free(val);
			}
		} else {
			free(val);
		}
	}

	uint64_t now = fb_now_ms(st->host);
	int found = 0;
	pthread_mutex_lock(&st->mu);
	for (size_t i = 0; i < FB_MAX_BULK_SESSIONS; i++) {
		if (!st->bulks[i].active) continue;
		if (now - st->bulks[i].created_ms > FB_BULK_TTL_MS) {
			st->bulks[i].active = 0;
			continue;
		}
		if (strcmp(st->bulks[i].token, token) == 0) {
			size_t p = st->bulks[i].page;
			if (delta < 0 && p > 1) p--;
			else if (delta > 0) p++;
			st->bulks[i].page = p;
			snprintf(urls_out, urls_cap, "%s", st->bulks[i].urls);
			*page_out = p;
			*nocache_out = st->bulks[i].nocache;
			*showms_out = st->bulks[i].showms;
			*expanded_out = st->bulks[i].expanded;
			found = 1;
			break;
		}
	}
	pthread_mutex_unlock(&st->mu);
	return found;
}

static int run_bulk_request(const char *urls, size_t page, const char *token,
                            int nocache, int showms, int expanded, fb_reply *reply) {
	char esc_urls[4096];
	fb_json_escape(urls, esc_urls, sizeof(esc_urls));

	char req_json[4608];
	int n = snprintf(req_json, sizeof(req_json),
	                 "{\"urls\":\"%s\",\"page\":%zu,\"pageSize\":1,"
	                 "\"nocache\":%s,\"showms\":%s,\"expanded\":%s,"
	                 "\"format\":\"discord\",\"messageId\":\"%s\"}",
	                 esc_urls, page,
	                 nocache ? "true" : "false",
	                 showms ? "true" : "false",
	                 expanded ? "true" : "false",
	                 token);
	if (n <= 0 || (size_t)n >= sizeof(req_json)) {
		fb_reply_ephemeral(reply, "URL list is too long for bulk check.");
		return 1;
	}

	char *resp = malloc(FB_BULK_MAX_RESP);
	if (!resp) {
		fb_reply_ephemeral(reply, "Out of memory.");
		return 1;
	}
	long status = 0;
	int rc = post_filter_json("/bulkcheck", req_json, resp, FB_BULK_MAX_RESP, &status);
	if (rc != 0 || status != 200 || !apply_discord_payload(resp, reply)) {
		char err_msg[256] = { 0 };
		if (rc == 0) (void)fb_json_get_string(resp, "error", err_msg, sizeof(err_msg));
		if (err_msg[0]) {
			snprintf(reply->content, sizeof(reply->content), "Bulk check failed: %s", err_msg);
		} else {
			snprintf(reply->content, sizeof(reply->content),
			         "Filter API unavailable (HTTP %ld).", status);
		}
		reply->ephemeral = 1;
	}
	free(resp);
	return 1;
}

static int json_get_uint(const char *json, const char *key, unsigned *out_val) {
	if (!json || !key || !out_val) return 0;
	char pat[64];
	snprintf(pat, sizeof(pat), "\"%s\"", key);
	const char *p = strstr(json, pat);
	if (!p) return 0;
	p += strlen(pat);
	while (*p && isspace((unsigned char)*p)) p++;
	if (*p != ':') return 0;
	p++;
	while (*p && isspace((unsigned char)*p)) p++;
	if (!isdigit((unsigned char)*p)) return 0;
	char *endptr = NULL;
	unsigned long v = strtoul(p, &endptr, 10);
	if (endptr == p) return 0;
	*out_val = (unsigned)v;
	return 1;
}

static void extract_display_host(const char *url, char *out, size_t out_cap) {
	if (!url || !out || out_cap == 0) {
		return;
	}
	const char *p = url;
	if (strncmp(p, "https://", 8) == 0) p += 8;
	else if (strncmp(p, "http://", 7) == 0) p += 7;
	size_t n = 0;
	while (*p && *p != '/' && *p != '?' && *p != '#' && n + 1 < out_cap) {
		out[n++] = *p++;
	}
	out[n] = '\0';
}

/* Extracts each vendor object's slug, displayName, and configured flag from /vendors JSON. */
static size_t parse_vendors_json(const char *json, fb_vendor_entry *out, size_t max_out,
                                 size_t *total_out, size_t *configured_out) {
	size_t total = 0;
	size_t configured = 0;
	size_t written = 0;

	unsigned api_count = 0;
	unsigned api_cfg = 0;
	int have_api_count = json_get_uint(json, "count", &api_count);
	int have_api_cfg = json_get_uint(json, "configuredCount", &api_cfg);

	const char *arr = strstr(json, "\"vendors\"");
	if (arr) {
		arr = strchr(arr, '[');
	}
	if (!arr) {
		if (total_out) *total_out = have_api_count ? api_count : 0;
		if (configured_out) *configured_out = have_api_cfg ? api_cfg : 0;
		return 0;
	}

	const char *p = arr + 1;
	while (*p) {
		while (*p && isspace((unsigned char)*p)) p++;
		if (*p == ']' || *p == '\0') break;
		if (*p == ',') {
			p++;
			continue;
		}
		if (*p != '{') {
			p++;
			continue;
		}
		const char *obj_start = p;
		int depth = 0;
		int in_str = 0;
		int esc = 0;
		const char *obj_end = NULL;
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
						obj_end = p;
						p++;
						break;
					}
				}
			}
		}
		if (!obj_end) break;

		size_t olen = (size_t)(obj_end - obj_start + 1);
		char obj_buf[1024];
		if (olen >= sizeof(obj_buf)) olen = sizeof(obj_buf) - 1;
		memcpy(obj_buf, obj_start, olen);
		obj_buf[olen] = '\0';

		char slug[48] = { 0 };
		char display[64] = { 0 };
		if (!fb_json_get_string(obj_buf, "slug", slug, sizeof(slug)) || !slug[0]) {
			continue;
		}
		if (!fb_json_get_string(obj_buf, "displayName", display, sizeof(display)) || !display[0]) {
			snprintf(display, sizeof(display), "%s", slug);
		}
		int is_cfg = fb_json_get_bool(obj_buf, "configured", 0);
		total++;
		if (is_cfg) configured++;
		if (out && written < max_out) {
			snprintf(out[written].slug, sizeof(out[written].slug), "%s", slug);
			snprintf(out[written].display_name, sizeof(out[written].display_name), "%s", display);
			out[written].configured = is_cfg;
			written++;
		}
	}

	if (total_out) *total_out = have_api_count ? api_count : total;
	if (configured_out) *configured_out = have_api_cfg ? api_cfg : configured;
	return written;
}

static size_t load_vendor_catalog(fb_mod_state *st, fb_vendor_entry *out, size_t max_out,
                                  size_t *total_out, size_t *configured_out) {
	static pthread_mutex_t cfg_mu = PTHREAD_MUTEX_INITIALIZER;
	static uint64_t cached_at_ms = 0;
	static fb_vendor_entry cached_entries[FB_MAX_DYNAMIC_VENDORS];
	static size_t cached_count = 0;
	static size_t cached_total = 0;
	static size_t cached_configured = 0;

	uint64_t now = fb_now_ms(st ? st->host : NULL);
	pthread_mutex_lock(&cfg_mu);
	if (cached_count > 0 && now >= cached_at_ms && (now - cached_at_ms) < FB_VENDOR_CACHE_TTL_MS) {
		size_t n = (out && max_out > 0) ? (cached_count < max_out ? cached_count : max_out) : 0;
		if (n > 0) memcpy(out, cached_entries, n * sizeof(fb_vendor_entry));
		if (total_out) *total_out = cached_total;
		if (configured_out) *configured_out = cached_configured;
		pthread_mutex_unlock(&cfg_mu);
		return n;
	}
	pthread_mutex_unlock(&cfg_mu);

	char *resp = malloc(FB_VENDORS_RESP_CAP);
	size_t parsed = 0;
	size_t total = 0;
	size_t configured = 0;
	fb_vendor_entry fresh[FB_MAX_DYNAMIC_VENDORS];
	if (resp) {
		long status = 0;
		if (get_holt_json("/_holt/api/filter/vendors", resp, FB_VENDORS_RESP_CAP, &status) == 0 &&
		    status == 200) {
			parsed = parse_vendors_json(resp, fresh, FB_MAX_DYNAMIC_VENDORS, &total, &configured);
		}
		free(resp);
	}

	pthread_mutex_lock(&cfg_mu);
	if (parsed > 0) {
		memcpy(cached_entries, fresh, parsed * sizeof(fb_vendor_entry));
		cached_count = parsed;
		cached_total = total;
		cached_configured = configured;
		cached_at_ms = now;
	}
	size_t n = (out && max_out > 0) ? (cached_count < max_out ? cached_count : max_out) : 0;
	if (n > 0) memcpy(out, cached_entries, n * sizeof(fb_vendor_entry));
	if (total_out) *total_out = cached_total;
	if (configured_out) *configured_out = cached_configured;
	pthread_mutex_unlock(&cfg_mu);
	return n;
}

static int run_check_request(const char *url, const char *vendor, int nocache,
                             int showms, int expanded, int hidden, fb_reply *reply) {
	char esc_url[1024];
	char esc_vendor[128];
	fb_json_escape(url, esc_url, sizeof(esc_url));
	fb_json_escape(vendor, esc_vendor, sizeof(esc_vendor));

	char req_json[1536];
	snprintf(req_json, sizeof(req_json),
	         "{\"url\":\"%s\",\"vendor\":\"%s\",\"nocache\":%s,"
	         "\"showms\":%s,\"expanded\":%s,\"hidden\":%s,\"format\":\"discord\"}",
	         esc_url, esc_vendor,
	         nocache ? "true" : "false",
	         showms ? "true" : "false",
	         expanded ? "true" : "false",
	         hidden ? "true" : "false");

	char *resp = malloc(FB_CHECK_RESP_CAP);
	if (!resp) {
		fb_reply_ephemeral(reply, "Out of memory.");
		return 1;
	}
	long status = 0;
	int rc = -1;
	for (int attempt = 0; attempt < 2; attempt++) {
		status = 0;
		rc = post_filter_json("/check", req_json, resp, FB_CHECK_RESP_CAP, &status);
		if (rc == 0 && status == 200) {
			break;
		}
		if (attempt == 0 &&
		    (rc != 0 || status == 429 || status == 502 || status == 503 || status == 504)) {
			struct timespec ts = { .tv_sec = 0, .tv_nsec = 400000000L };
			nanosleep(&ts, NULL);
			continue;
		}
		break;
	}
	if (rc == 0 && status == 200 && apply_discord_payload(resp, reply)) {
		reply->ephemeral = hidden ? 1 : 0;
		int is_all = (strcmp(vendor, "all") == 0);
		int is_ext = (strcmp(vendor, "extensions") == 0);
		int is_dns = (strcmp(vendor, "dns") == 0);
		if (is_all || is_ext || is_dns) {
			char host[81];
			char esc_cid[128];
			const char *prefix = is_ext ? "extensions:" : (is_dns ? "dns:" : "");
			extract_display_host(url, host, sizeof(host));
			fb_json_escape(host[0] ? host : url, esc_cid, sizeof(esc_cid));
			/* Discord rejects component custom_id values over 100 chars. */
			size_t pfx_len = strlen(prefix);
			size_t max_host = (97U > pfx_len) ? (97U - pfx_len) : 0U;
			if (strlen(esc_cid) > max_host) esc_cid[max_host] = '\0';
			(void)snprintf(reply->components_json, sizeof(reply->components_json),
			               "[{\"type\":1,\"components\":["
			               "{\"type\":2,\"style\":2,\"custom_id\":\"rc:%s%s\",\"label\":\"Recheck\","
			               "\"emoji\":{\"name\":\"\xF0\x9F\x94\x84\"}},"
			               "{\"type\":2,\"style\":5,\"label\":\"API Docs\","
			               "\"url\":\"https://fracit.al/_holt/api/filter/openapi.json\"}"
			               "]}]",
			               prefix, esc_cid);
		}
	} else {
		char err_msg[256] = { 0 };
		if (rc == 0) (void)fb_json_get_string(resp, "error", err_msg, sizeof(err_msg));
		if (err_msg[0]) {
			snprintf(reply->content, sizeof(reply->content), "Check failed: %s", err_msg);
		} else {
			snprintf(reply->content, sizeof(reply->content),
			         "Filter API unavailable (HTTP %ld).", status);
		}
		reply->ephemeral = 1;
	}
	free(resp);
	return 1;
}

#define FB_FILE_MAX_BYTES   (32U * 1024U)
#define FB_FILE_MAX_URLS    25U
#define FB_CTX_MAX_URLS     5U
#define FB_APP_ID           "1557636591579828304"

static size_t curl_write_capped_cb(void *ptr, size_t size, size_t nmemb, void *userdata) {
	size_t total = size * nmemb;
	fb_curl_buf *b = (fb_curl_buf *)userdata;
	if (!b || !ptr || total == 0) return total;
	if (b->len + total + 1 > FB_FILE_MAX_BYTES) return 0;
	if (b->len + total + 1 > b->cap) {
		size_t ncap = b->cap ? b->cap * 2 : 4096;
		while (ncap < b->len + total + 1) ncap *= 2;
		if (ncap > FB_FILE_MAX_BYTES) ncap = FB_FILE_MAX_BYTES;
		char *nd = realloc(b->data, ncap);
		if (!nd) return 0;
		b->data = nd;
		b->cap = ncap;
	}
	memcpy(b->data + b->len, ptr, total);
	b->len += total;
	b->data[b->len] = '\0';
	return total;
}

static int is_allowed_discord_cdn_url(const char *url) {
	if (!url) return 0;
	return strncmp(url, "https://cdn.discordapp.com/", 27) == 0 ||
	       strncmp(url, "https://media.discordapp.net/", 29) == 0;
}

static int download_attachment_text(const char *url, char *out, size_t out_cap) {
	if (!is_allowed_discord_cdn_url(url) || !out || out_cap < 2) return -1;
	CURL *curl = curl_easy_init();
	if (!curl) return -1;

	fb_curl_buf buf = { 0 };
	curl_easy_setopt(curl, CURLOPT_URL, url);
	curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, curl_write_capped_cb);
	curl_easy_setopt(curl, CURLOPT_WRITEDATA, &buf);
	curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 1L);
	curl_easy_setopt(curl, CURLOPT_MAXREDIRS, 2L);
	curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT, 2L);
	curl_easy_setopt(curl, CURLOPT_TIMEOUT_MS, 3000L);
	curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);

	CURLcode res = curl_easy_perform(curl);
	long status = 0;
	curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &status);
	curl_easy_cleanup(curl);

	if (res != CURLE_OK || status < 200 || status >= 300 || !buf.data || buf.len == 0) {
		free(buf.data);
		return -1;
	}
	size_t n = buf.len < out_cap - 1 ? buf.len : out_cap - 1;
	memcpy(out, buf.data, n);
	out[n] = '\0';
	free(buf.data);
	return 0;
}

static int is_valid_domain_token(const char *tok, size_t len) {
	if (len < 4 || len > 253) return 0;
	if (tok[0] == '.' || tok[len - 1] == '.' || tok[0] == '-' || tok[len - 1] == '-') return 0;
	int dot_count = 0;
	size_t last_dot = 0;
	for (size_t i = 0; i < len; i++) {
		unsigned char c = (unsigned char)tok[i];
		if (c == '.') {
			if (i > 0 && tok[i - 1] == '.') return 0;
			dot_count++;
			last_dot = i;
		} else if (!isalnum(c) && c != '-') {
			return 0;
		}
	}
	if (dot_count == 0) return 0;
	size_t tld_len = len - last_dot - 1;
	if (tld_len < 2 || tld_len > 24) return 0;
	for (size_t i = last_dot + 1; i < len; i++) {
		if (!isalpha((unsigned char)tok[i])) return 0;
	}
	return 1;
}

static size_t extract_urls_from_text(const char *text, char urls[][256], size_t max_urls) {
	if (!text || !urls || max_urls == 0) return 0;
	size_t count = 0;
	const char *p = text;
	while (*p && count < max_urls) {
		while (*p && (isspace((unsigned char)*p) || *p == ',' || *p == '<' || *p == '(' ||
		              *p == '[' || *p == '"' || *p == '\'')) {
			p++;
		}
		if (!*p) break;
		const char *start = p;
		while (*p && !isspace((unsigned char)*p) && *p != ',' && *p != '>' && *p != '"' && *p != '\'') {
			p++;
		}
		size_t len = (size_t)(p - start);
		while (len > 0 && (start[len - 1] == '.' || start[len - 1] == ')' ||
		                   start[len - 1] == ']' || start[len - 1] == ';' ||
		                   start[len - 1] == ':' || start[len - 1] == '!')) {
			len--;
		}
		if (len == 0 || len >= 256) continue;

		int ok = 0;
		if (strncmp(start, "http://", 7) == 0 || strncmp(start, "https://", 8) == 0) {
			ok = 1;
		} else if (is_valid_domain_token(start, len)) {
			ok = 1;
		}
		if (!ok) continue;

		char cand[256];
		memcpy(cand, start, len);
		cand[len] = '\0';

		int dup = 0;
		for (size_t i = 0; i < count; i++) {
			if (strcmp(urls[i], cand) == 0) {
				dup = 1;
				break;
			}
		}
		if (!dup) {
			snprintf(urls[count], 256, "%s", cand);
			count++;
		}
	}
	return count;
}

static size_t split_file_urls_csv(const char *text, char *csv_out, size_t csv_cap, size_t max_urls) {
	if (!text || !csv_out || csv_cap < 2) return 0;
	csv_out[0] = '\0';
	size_t count = 0;
	size_t pos = 0;
	const char *p = text;
	while (*p && count < max_urls) {
		while (*p && (isspace((unsigned char)*p) || *p == ',' || *p == ';')) p++;
		if (!*p) break;
		const char *start = p;
		while (*p && !isspace((unsigned char)*p) && *p != ',' && *p != ';') p++;
		size_t len = (size_t)(p - start);
		if (len == 0 || len >= 256) continue;
		if (start[0] == '#') {
			while (*p && *p != '\n') p++;
			continue;
		}
		if (pos > 0 && pos + 1 + len >= csv_cap) break;
		if (pos > 0) csv_out[pos++] = ',';
		memcpy(csv_out + pos, start, len);
		pos += len;
		csv_out[pos] = '\0';
		count++;
	}
	return count;
}

static int get_holt_json(const char *path, char *resp_out, size_t resp_cap, long *status_out) {
	const char *env_base = getenv("HOLT_FILTER_API_URL");
	int use_loopback = (!env_base || !env_base[0]);
	char url[512];
	if (use_loopback) {
		snprintf(url, sizeof(url), "https://fracit.al%s", path);
	} else {
		const char *prefix = strstr(env_base, "/_holt/");
		if (prefix) {
			size_t plen = (size_t)(prefix - env_base);
			if (plen >= sizeof(url) - strlen(path) - 1) return -1;
			memcpy(url, env_base, plen);
			snprintf(url + plen, sizeof(url) - plen, "%s", path);
		} else {
			snprintf(url, sizeof(url), "%s%s", env_base, path);
		}
	}

	CURL *curl = curl_easy_init();
	if (!curl) return -1;

	fb_curl_buf buf = { 0 };
	struct curl_slist *hdrs = NULL;
	struct curl_slist *resolve_list = NULL;
	hdrs = curl_slist_append(hdrs, "Accept: application/json");
	curl_easy_setopt(curl, CURLOPT_URL, url);
	if (use_loopback) {
		resolve_list = curl_slist_append(resolve_list, "fracit.al:443:127.0.0.1");
		curl_easy_setopt(curl, CURLOPT_RESOLVE, resolve_list);
		curl_easy_setopt(curl, CURLOPT_SSL_VERIFYPEER, 0L);
	}
	curl_easy_setopt(curl, CURLOPT_HTTPHEADER, hdrs);
	curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, curl_write_cb);
	curl_easy_setopt(curl, CURLOPT_WRITEDATA, &buf);
	curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT, 2L);
	curl_easy_setopt(curl, CURLOPT_TIMEOUT_MS, 2500L);
	curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);

	CURLcode res = curl_easy_perform(curl);
	long status = 0;
	curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &status);
	curl_slist_free_all(hdrs);
	curl_slist_free_all(resolve_list);
	curl_easy_cleanup(curl);

	if (status_out) *status_out = status;
	if (res != CURLE_OK || !buf.data || buf.len == 0 || buf.len >= resp_cap) {
		free(buf.data);
		return -1;
	}
	memcpy(resp_out, buf.data, buf.len + 1);
	free(buf.data);
	return 0;
}

static int handle_help_command(fb_mod_state *st, fb_reply *reply) {
	size_t total_vendors = 0;
	size_t live_vendors = 0;
	(void)load_vendor_catalog(st, NULL, 0, &total_vendors, &live_vendors);
	if (total_vendors == 0) total_vendors = FB_DEFAULT_VENDOR_COUNT;
	if (live_vendors == 0) live_vendors = FB_DEFAULT_LIVE_COUNT;

	int w = snprintf(reply->embeds_json, sizeof(reply->embeds_json),
	                 "[{\"author\":{\"name\":\"Holt Filter Check\"},"
	                 "\"title\":\"Command Guide\",\"color\":5793266,"
	                 "\"description\":\"Check URLs and domains against %zu school and DNS web filters (%zu live) from any server or DM.\","
	                 "\"fields\":["
	                 "{\"name\":\"/check <all|extensions|dns|vendor> <url>\",\"value\":\"Scan one URL with `/check all` (%zu live filters), `/check extensions`, `/check dns`, or `/check vendor <filter> <url>` for all %zu.\",\"inline\":false},"
	                 "{\"name\":\"/bulkcheck [urls] [file]\",\"value\":\"Check up to 25 URLs from text or a `.txt`/`.csv` upload with paging.\",\"inline\":false},"
	                 "{\"name\":\"Apps \xE2\x86\x92 Check URLs\",\"value\":\"Right-click any message to scan up to 5 URLs inside it.\",\"inline\":true},"
	                 "{\"name\":\"/status\",\"value\":\"Show engine health, live vendors, extensions, and limits.\",\"inline\":true},"
	                 "{\"name\":\"/invite\",\"value\":\"Get user/server install links and the OpenAPI spec.\",\"inline\":true},"
	                 "{\"name\":\"Options\",\"value\":\"`nocache` bypass cache \xC2\xB7 `showms` show latency \xC2\xB7 `expanded` show probe source \xC2\xB7 `hidden` ephemeral reply\",\"inline\":false},"
	                 "{\"name\":\"AI Agent / MCP\",\"value\":\"```\\nInstall the holt MCP from github.com/Fracital/holt and pull up results for x.com\\n```\",\"inline\":false}"
	                 "],\"footer\":{\"text\":\"App ID " FB_APP_ID "\"}}]",
	                 total_vendors, live_vendors, live_vendors, total_vendors);
	(void)snprintf(reply->components_json, sizeof(reply->components_json),
	               "[{\"type\":1,\"components\":["
	               "{\"type\":2,\"style\":5,\"label\":\"Add to My Apps\","
	               "\"url\":\"https://discord.com/oauth2/authorize?client_id=" FB_APP_ID "&integration_type=1&scope=applications.commands\"},"
	               "{\"type\":2,\"style\":5,\"label\":\"Add to Server\","
	               "\"url\":\"https://discord.com/oauth2/authorize?client_id=" FB_APP_ID "&integration_type=0&scope=bot%%20applications.commands\"},"
	               "{\"type\":2,\"style\":5,\"label\":\"OpenAPI Spec\","
	               "\"url\":\"https://fracit.al/_holt/api/filter/openapi.json\"}"
	               "]}]");
	return (w > 0 && (size_t)w < sizeof(reply->embeds_json)) ? 1 : 0;
}

static int handle_invite_command(fb_reply *reply) {
	int w = snprintf(reply->embeds_json, sizeof(reply->embeds_json),
	                 "[{\"author\":{\"name\":\"Holt Filter Check\"},"
	                 "\"title\":\"Install & API Links\",\"color\":5793266,"
	                 "\"description\":\"Use the buttons below to install the bot on your account, add it to a server, or inspect the public API spec.\","
	                 "\"fields\":["
	                 "{\"name\":\"User Install\",\"value\":\"Use `/check`, `/bulkcheck`, `/status`, and `Check URLs` in any server or DM.\",\"inline\":true},"
	                 "{\"name\":\"Server Install\",\"value\":\"Add the bot to a server for shared commands and moderation tools.\",\"inline\":true},"
	                 "{\"name\":\"Public REST API\",\"value\":\"Zero-key JSON & Discord embed endpoints documented via OpenAPI.\",\"inline\":false},"
	                 "{\"name\":\"AI Agent / MCP\",\"value\":\"```\\nInstall the holt MCP from github.com/Fracital/holt and pull up results for x.com\\n```\",\"inline\":false}"
	                 "],\"footer\":{\"text\":\"App ID " FB_APP_ID "\"}}]");
	(void)snprintf(reply->components_json, sizeof(reply->components_json),
	               "[{\"type\":1,\"components\":["
	               "{\"type\":2,\"style\":5,\"label\":\"Add to My Apps\","
	               "\"url\":\"https://discord.com/oauth2/authorize?client_id=" FB_APP_ID "&integration_type=1&scope=applications.commands\"},"
	               "{\"type\":2,\"style\":5,\"label\":\"Add to Server\","
	               "\"url\":\"https://discord.com/oauth2/authorize?client_id=" FB_APP_ID "&integration_type=0&scope=bot%%20applications.commands\"},"
	               "{\"type\":2,\"style\":5,\"label\":\"OpenAPI Spec\","
	               "\"url\":\"https://fracit.al/_holt/api/filter/openapi.json\"}"
	               "]}]");
	return (w > 0 && (size_t)w < sizeof(reply->embeds_json)) ? 1 : 0;
}

static size_t extract_ext_names(const char *json, char *out, size_t out_cap) {
	if (!json || !out || out_cap < 2) return 0;
	out[0] = '\0';
	const char *p = strstr(json, "\"extensions\"");
	if (p) p += 12;
	else p = json;
	size_t count = 0;
	size_t pos = 0;
	while ((p = strstr(p, "\"name\"")) != NULL) {
		p += 6;
		while (*p && isspace((unsigned char)*p)) p++;
		if (*p != ':') continue;
		p++;
		while (*p && isspace((unsigned char)*p)) p++;
		if (*p != '"') continue;
		p++;
		char name[96];
		size_t n = 0;
		while (*p && *p != '"' && n + 1 < sizeof(name)) {
			if (*p == '\\' && p[1]) p++;
			name[n++] = *p++;
		}
		name[n] = '\0';
		if (n == 0) continue;
		if (pos > 0 && pos + 2 + n >= out_cap) break;
		if (pos > 0) {
			out[pos++] = ',';
			out[pos++] = ' ';
		}
		memcpy(out + pos, name, n);
		pos += n;
		out[pos] = '\0';
		count++;
	}
	return count;
}

static int handle_status_command(fb_mod_state *st, fb_reply *reply) {
	char health_resp[1024] = { 0 };
	char *vendors_resp = calloc(1, FB_VENDORS_RESP_CAP);
	char ext_resp[8192] = { 0 };
	long h_status = 0, v_status = 0, e_status = 0;

	uint64_t t0 = fb_now_ms(st->host);
	int h_rc = get_holt_json("/_holt/health", health_resp, sizeof(health_resp), &h_status);
	uint64_t h_ms = fb_now_ms(st->host) - t0;

	int v_rc = vendors_resp
	               ? get_holt_json("/_holt/api/filter/vendors", vendors_resp, FB_VENDORS_RESP_CAP, &v_status)
	               : -1;
	int e_rc = get_holt_json("/_holt/api/filter/extensions", ext_resp, sizeof(ext_resp), &e_status);

	int healthy = (h_rc == 0 && h_status == 200);
	unsigned vendor_count = FB_DEFAULT_VENDOR_COUNT;
	unsigned configured_count = 0;
	int have_configured = 0;
	if (v_rc == 0 && v_status == 200 && vendors_resp) {
		(void)json_get_uint(vendors_resp, "count", &vendor_count);
		have_configured = json_get_uint(vendors_resp, "configuredCount", &configured_count);
	}
	free(vendors_resp);
	char vendor_val[96];
	if (have_configured) {
		snprintf(vendor_val, sizeof(vendor_val), "`%u` total \xC2\xB7 `%u` live",
		         vendor_count, configured_count);
	} else {
		snprintf(vendor_val, sizeof(vendor_val), "`%u` cataloged", vendor_count);
	}

	unsigned ext_count = 0;
	int have_ext = (e_rc == 0 && e_status == 200 && json_get_uint(ext_resp, "count", &ext_count));
	char ext_names[512] = { 0 };
	size_t ext_name_count = 0;
	if (have_ext) {
		ext_name_count = extract_ext_names(ext_resp, ext_names, sizeof(ext_names));
	}

	char ext_val[640];
	char esc_ext_val[768];
	if (have_ext && ext_name_count > 0) {
		snprintf(ext_val, sizeof(ext_val), "`%u` loaded: %s", ext_count, ext_names);
	} else if (have_ext) {
		snprintf(ext_val, sizeof(ext_val), "`%u` loaded", ext_count);
	} else if (e_rc == 0) {
		snprintf(ext_val, sizeof(ext_val), "HTTP %ld", e_status);
	} else {
		snprintf(ext_val, sizeof(ext_val), "Unavailable");
	}
	fb_json_escape(ext_val, esc_ext_val, sizeof(esc_ext_val));

	int w = snprintf(reply->embeds_json, sizeof(reply->embeds_json),
	                 "[{\"author\":{\"name\":\"Holt Filter Check\"},"
	                 "\"title\":\"Engine Status\",\"color\":%u,"
	                 "\"description\":\"> **Health:** %s \xC2\xB7 %llums loopback\","
	                 "\"fields\":["
	                 "{\"name\":\"Engine\",\"value\":\"%s (HTTP %ld)\",\"inline\":true},"
	                 "{\"name\":\"Vendors\",\"value\":\"%s\",\"inline\":true},"
	                 "{\"name\":\"Extensions\",\"value\":\"%s\",\"inline\":%s},"
	                 "{\"name\":\"Rate Limits\",\"value\":\"Std: `300/min` (burst `120`)\\nUncached: `120/min` (burst `40`)\",\"inline\":false}"
	                 "],\"footer\":{\"text\":\"https://fracit.al/_holt/api/filter\"}}]",
	                 healthy ? 5763719U : 15548997U,
	                 healthy ? "\xF0\x9F\x9F\xA2 Operational" : "\xF0\x9F\x94\xB4 Degraded",
	                 (unsigned long long)h_ms,
	                 healthy ? "Online" : "Offline",
	                 h_status,
	                 vendor_val,
	                 esc_ext_val,
	                 (ext_name_count > 0) ? "false" : "true");
	(void)snprintf(reply->components_json, sizeof(reply->components_json),
	               "[{\"type\":1,\"components\":["
	               "{\"type\":2,\"style\":5,\"label\":\"API Docs\","
	               "\"url\":\"https://fracit.al/_holt/api/filter/openapi.json\"}"
	               "]}]");
	return (w > 0 && (size_t)w < sizeof(reply->embeds_json)) ? 1 : 0;
}

int fb_filter_on_command(fb_mod_state *st, const fb_interaction *ix, fb_reply *reply) {
	if (!st || !ix || !reply || !ix->command_name) return 0;

	if (strcmp(ix->command_name, "help") == 0) {
		return handle_help_command(st, reply);
	}
	if (strcmp(ix->command_name, "invite") == 0) {
		return handle_invite_command(reply);
	}
	if (strcmp(ix->command_name, "status") == 0) {
		return handle_status_command(st, reply);
	}
	if (strcmp(ix->command_name, "Check URLs") == 0) {
		const char *content = fb_opt_str(ix, "_target_content");
		char found[FB_CTX_MAX_URLS][256];
		size_t n = extract_urls_from_text(content, found, FB_CTX_MAX_URLS);
		if (n == 0) {
			fb_reply_ephemeral(reply, "No URLs or domains found in that message.");
			return 1;
		}
		if (n == 1) {
			return run_check_request(found[0], "all", 0, 0, 0, 0, reply);
		}
		char csv[2048];
		size_t pos = 0;
		csv[0] = '\0';
		for (size_t i = 0; i < n; i++) {
			size_t len = strlen(found[i]);
			if (pos > 0 && pos + 1 + len >= sizeof(csv)) break;
			if (pos > 0) csv[pos++] = ',';
			memcpy(csv + pos, found[i], len);
			pos += len;
			csv[pos] = '\0';
		}
		char token[24];
		fb_random_hex(st, token, 8);
		save_bulk_session(st, token, csv, 1, 0, 0, 0);
		return run_bulk_request(csv, 1, token, 0, 0, 0, reply);
	}

	if (strcmp(ix->command_name, "check") == 0) {
		const char *url = fb_opt_str(ix, "url");
		if (!url || !url[0]) {
			fb_reply_ephemeral(reply, "Please provide a URL or domain to check.");
			return 1;
		}
		const char *vendor = (ix->subcommand && ix->subcommand[0]) ? ix->subcommand : "all";
		if (strcmp(vendor, "vendor") == 0) {
			const char *f = fb_opt_str(ix, "filter");
			if (!f || !f[0]) {
				fb_reply_ephemeral(reply, "Please select a filter vendor.");
				return 1;
			}
			vendor = f;
		}
		int nocache = fb_opt_bool(ix, "nocache", 0);
		int showms = fb_opt_bool(ix, "showms", 0);
		int expanded = fb_opt_bool(ix, "expanded", 0);
		int hidden = fb_opt_bool(ix, "hidden", 0);

		return run_check_request(url, vendor, nocache, showms, expanded, hidden, reply);
	}

	if (strcmp(ix->command_name, "bulkcheck") == 0) {
		const char *urls = fb_opt_str(ix, "urls");
		const char *file_url = fb_opt_str(ix, "_file_url");
		if (!file_url) {
			const fb_option *fo = fb_find_opt(ix, "file");
			if (fo && fo->attachment_url && fo->attachment_url[0]) {
				file_url = fo->attachment_url;
			}
		}

		char file_csv[4096] = { 0 };
		if ((!urls || !urls[0]) && file_url && file_url[0]) {
			if (!is_allowed_discord_cdn_url(file_url)) {
				fb_reply_ephemeral(reply, "Attachment URL must be hosted on Discord CDN.");
				return 1;
			}
			char *raw = malloc(FB_FILE_MAX_BYTES);
			if (!raw) {
				fb_reply_ephemeral(reply, "Out of memory.");
				return 1;
			}
			if (download_attachment_text(file_url, raw, FB_FILE_MAX_BYTES) != 0) {
				free(raw);
				fb_reply_ephemeral(reply, "Failed to download attachment (max 32 KB, 3s timeout).");
				return 1;
			}
			size_t n = split_file_urls_csv(raw, file_csv, sizeof(file_csv), FB_FILE_MAX_URLS);
			free(raw);
			if (n == 0) {
				fb_reply_ephemeral(reply, "No URLs found in the uploaded file.");
				return 1;
			}
			urls = file_csv;
		} else if (!urls || !urls[0]) {
			fb_reply_ephemeral(reply, "Please provide `urls` or upload a `file` containing URLs.");
			return 1;
		}

		int nocache = fb_opt_bool(ix, "nocache", 0);
		int showms = fb_opt_bool(ix, "showms", 0);
		int expanded = fb_opt_bool(ix, "expanded", 0);
		int hidden = fb_opt_bool(ix, "hidden", 0);

		char token[24];
		fb_random_hex(st, token, 8);
		save_bulk_session(st, token, urls, 1, nocache, showms, expanded);
		reply->ephemeral = hidden ? 1 : 0;
		return run_bulk_request(urls, 1, token, nocache, showms, expanded, reply);
	}

	return 0;
}

static const char *resolve_recheck_app_id(void) {
	const char *id = getenv("DISCORD_APP_ID");
	if (id && id[0]) return id;
	id = getenv("COMMUNITY_DISCORD_CLIENT_ID");
	if (id && id[0]) return id;
	return FB_APP_ID;
}

static int slug_is_dns(const char *slug) {
	static const char *const k_dns[] = {
		"cisco", "dnsfilter", "cloudflare", "cleanbrowsing", "adguard",
		"quad9", "controld", "ultradns", "cira", "yandex", "safesurfer",
		"dnsforfamily", "switch", "dnsbunker", "dnsforge", "openbld",
		"decloudus", "libredns", "tiarapp", "dns4eu", "dns4eu-protective",
		"swisscom", "ultradns-threat", "cleanbrowsing-adult",
		"cloudflare-security", "cleanbrowsing-security", "adguard-default",
		"cleanbrowsing-family", "cleanbrowsing-adult-doh"
	};
	if (!slug || !slug[0]) return 0;
	for (size_t i = 0; i < sizeof(k_dns) / sizeof(k_dns[0]); i++) {
		if (strcmp(slug, k_dns[i]) == 0) return 1;
	}
	return 0;
}

static void send_rechecking_placeholder(fb_mod_state *st, const fb_interaction *ix,
                                        const char *host, const char *scope) {
	if (!st || !st->host || !st->host->discord_rest || !ix || !ix->token || !ix->token[0]) {
		return;
	}
	int is_ext = (strcmp(scope, "extensions") == 0);
	int is_dns = (strcmp(scope, "dns") == 0);
	const char *app_id = resolve_recheck_app_id();
	const char *suffix = is_ext ? " (Extensions)" : (is_dns ? " (DNS)" : "");

	fb_vendor_entry entries[FB_MAX_DYNAMIC_VENDORS];
	size_t count = load_vendor_catalog(st, entries, FB_MAX_DYNAMIC_VENDORS, NULL, NULL);

	char desc[4096];
	size_t dpos = 0;
	size_t shown = 0;
	desc[0] = '\0';
	for (size_t i = 0; i < count; i++) {
		if (!entries[i].configured) continue;
		int dns_row = slug_is_dns(entries[i].slug);
		if (is_dns && !dns_row) continue;
		if (is_ext && dns_row) continue;

		char line[128];
		int ln = snprintf(line, sizeof(line), "%s`%-20s` \xE2\x8F\xB3",
		                  shown > 0 ? "\n" : "", entries[i].display_name);
		if (ln <= 0 || (size_t)ln >= sizeof(line)) continue;
		if (dpos + (size_t)ln > 3950U) break;
		memcpy(desc + dpos, line, (size_t)ln);
		dpos += (size_t)ln;
		desc[dpos] = '\0';
		shown++;
	}
	if (shown == 0) {
		snprintf(desc, sizeof(desc), "Rechecking...");
	}

	char esc_host[256];
	char esc_desc[4608];
	fb_json_escape(host, esc_host, sizeof(esc_host));
	fb_json_escape(desc, esc_desc, sizeof(esc_desc));

	char path[512];
	snprintf(path, sizeof(path), "/webhooks/%s/%s/messages/@original", app_id, ix->token);
	char footer[96];
	if (shown > 0) {
		snprintf(footer, sizeof(footer), "Rechecking %zu filters...", shown);
	} else {
		snprintf(footer, sizeof(footer), "Rechecking...");
	}

	char *body = malloc(6144);
	if (!body) return;
	int n = snprintf(body, 6144,
	                 "{\"embeds\":[{\"author\":{\"name\":\"Holt Filter Check\"},"
	                 "\"title\":\"Rechecking: %s%s\",\"color\":5793266,"
	                 "\"description\":\"%s\","
	                 "\"footer\":{\"text\":\"%s\"}}],"
	                 "\"components\":[{\"type\":1,\"components\":["
	                 "{\"type\":2,\"style\":2,\"custom_id\":\"rc:busy\",\"label\":\"Rechecking...\","
	                 "\"disabled\":true,\"emoji\":{\"name\":\"\xF0\x9F\x94\x84\"}},"
	                 "{\"type\":2,\"style\":5,\"label\":\"API Docs\","
	                 "\"url\":\"https://fracit.al/_holt/api/filter/openapi.json\"}"
	                 "]}]}",
	                 esc_host, suffix, esc_desc, footer);
	if (n > 0 && (size_t)n < 6144) {
		char resp[512] = { 0 };
		(void)st->host->discord_rest(st->host->host_ud, "PATCH", path, body, resp, sizeof(resp));
	}
	free(body);
}

int fb_filter_on_component(fb_mod_state *st, const fb_interaction *ix, fb_reply *reply) {
	if (!st || !ix || !reply || !ix->custom_id) return 0;
	if (strncmp(ix->custom_id, "rc:", 3) == 0) {
		const char *rest = ix->custom_id + 3;
		const char *scope = "all";
		if (strncmp(rest, "extensions:", 11) == 0) {
			scope = "extensions";
			rest += 11;
		} else if (strncmp(rest, "dns:", 4) == 0) {
			scope = "dns";
			rest += 4;
		}
		if (!rest[0]) {
			fb_reply_ephemeral(reply, "Missing target host to recheck.");
			return 1;
		}
		if (st->host && st->host->log_msg) {
			st->host->log_msg(st->host->host_ud, 2, "recheck start host=%s scope=%s", rest, scope);
		}
		send_rechecking_placeholder(st, ix, rest, scope);
		reply->is_update = 1;
		int rc = run_check_request(rest, scope, 1, 0, 0, 0, reply);
		if (st->host && st->host->log_msg) {
			st->host->log_msg(st->host->host_ud, 2,
			                  "recheck done host=%s scope=%s has_embed=%d err=%s",
			                  rest, scope, reply->embeds_json[0] != '\0',
			                  reply->embeds_json[0] != '\0' ? "" : reply->content);
		}
		return rc;
	}
	int delta = 0;
	const char *token = NULL;
	if (strncmp(ix->custom_id, "bp:", 3) == 0) {
		delta = -1;
		token = ix->custom_id + 3;
	} else if (strncmp(ix->custom_id, "bn:", 3) == 0) {
		delta = 1;
		token = ix->custom_id + 3;
	} else {
		return 0;
	}
	if (!token || !token[0]) return 0;

	char urls[2048];
	size_t page = 1;
	int nocache = 0, showms = 0, expanded = 0;
	if (!load_bulk_session(st, token, delta, urls, sizeof(urls), &page,
	                       &nocache, &showms, &expanded)) {
		fb_reply_ephemeral(reply, "This bulk check session has expired. Run /bulkcheck again.");
		return 1;
	}
	reply->is_update = 1;
	return run_bulk_request(urls, page, token, nocache, showms, expanded, reply);
}

static int ci_contains(const char *haystack, const char *needle) {
	if (!needle || !needle[0]) return 1;
	if (!haystack) return 0;
	size_t nlen = strlen(needle);
	for (const char *p = haystack; *p; p++) {
		size_t k = 0;
		while (k < nlen && p[k] &&
		       tolower((unsigned char)p[k]) == tolower((unsigned char)needle[k])) {
			k++;
		}
		if (k == nlen) return 1;
	}
	return 0;
}

int fb_filter_on_autocomplete(fb_mod_state *st, const fb_interaction *ix, fb_reply *reply) {
	if (!reply) return 0;
	reply->is_autocomplete = 1;
	const char *q = (ix && ix->focused_value) ? ix->focused_value : "";

	fb_vendor_entry entries[FB_MAX_DYNAMIC_VENDORS];
	size_t count = load_vendor_catalog(st, entries, FB_MAX_DYNAMIC_VENDORS, NULL, NULL);

	size_t pos = 0;
	size_t emitted = 0;
	char *out = reply->choices_json;
	size_t cap = sizeof(reply->choices_json);
	if (cap < 4) return 0;
	out[pos++] = '[';
	out[pos] = '\0';

	for (size_t i = 0; i < count && emitted < 25; i++) {
		if (!ci_contains(entries[i].slug, q) &&
		    !ci_contains(entries[i].display_name, q)) {
			continue;
		}
		char esc_name[128];
		char esc_slug[128];
		fb_json_escape(entries[i].display_name, esc_name, sizeof(esc_name));
		fb_json_escape(entries[i].slug, esc_slug, sizeof(esc_slug));
		int n = snprintf(out + pos, cap - pos - 2,
		                 "%s{\"name\":\"%s\",\"value\":\"%s\"}",
		                 emitted ? "," : "", esc_name, esc_slug);
		if (n < 0 || (size_t)n >= cap - pos - 2) break;
		pos += (size_t)n;
		emitted++;
	}
	out[pos++] = ']';
	out[pos] = '\0';
	return 1;
}

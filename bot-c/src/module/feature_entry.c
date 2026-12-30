/*
 * feature_entry.c - Hot-reloadable entry point for libfracital_bot_features.so.
 * Exports fracital_bot_feature_v1(), the canonical Discord slash-command
 * manifest JSON, interaction/HTTP/allow_domain dispatchers, and HMR state
 * export/restore for confirm tokens and per-user rate limits.
 */
#define _POSIX_C_SOURCE 200809L

#include "module_internal.h"

#include <ctype.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <time.h>

#include <openssl/crypto.h>
#include <openssl/evp.h>
#include <openssl/hmac.h>
#include <openssl/rand.h>

/* ---- Shared utilities ---- */

uint64_t fb_now_ms(const fb_host_api *host) {
	if (host && host->hw && host->hw->now_ms) {
		return host->hw->now_ms(host->hw->clock_ud);
	}
	struct timespec ts;
	clock_gettime(CLOCK_MONOTONIC, &ts);
	return (uint64_t)ts.tv_sec * 1000ULL + (uint64_t)(ts.tv_nsec / 1000000L);
}

int64_t fb_wall_sec(const fb_host_api *host) {
	if (host && host->hw && host->hw->wall_sec) {
		return host->hw->wall_sec(host->hw->clock_ud);
	}
	return (int64_t)time(NULL);
}

void fb_random_hex(fb_mod_state *st, char *out, size_t nbytes) {
	static const char hex[] = "0123456789abcdef";
	(void)st;
	if (!out) return;
	size_t done = 0;
	unsigned char buf[64];
	while (done < nbytes) {
		size_t chunk = nbytes - done;
		if (chunk > sizeof(buf)) chunk = sizeof(buf);
		if (RAND_bytes(buf, (int)chunk) != 1) {
			/* Fallback to /dev/urandom if OpenSSL CSPRNG ever reports failure. */
			FILE *ur = fopen("/dev/urandom", "rb");
			size_t got = ur ? fread(buf, 1, chunk, ur) : 0;
			if (ur) fclose(ur);
			if (got < chunk) {
				struct timespec ts;
				clock_gettime(CLOCK_REALTIME, &ts);
				uint64_t mix = (uint64_t)ts.tv_nsec ^ ((uint64_t)ts.tv_sec << 32) ^ (uintptr_t)out;
				for (size_t k = got; k < chunk; k++) {
					mix ^= mix << 13;
					mix ^= mix >> 7;
					mix ^= mix << 17;
					buf[k] = (unsigned char)(mix & 0xFF);
				}
			}
		}
		for (size_t i = 0; i < chunk; i++) {
			unsigned char b = buf[i];
			out[(done + i) * 2] = hex[b >> 4];
			out[(done + i) * 2 + 1] = hex[b & 0x0F];
		}
		done += chunk;
	}
	out[nbytes * 2] = '\0';
}

const fb_brand_cfg *fb_find_brand_by_guild(const fb_host_api *host, const char *guild_id) {
	if (!host || !host->brands || !guild_id || !guild_id[0]) return NULL;
	for (size_t i = 0; i < host->brand_count; i++) {
		if (host->brands[i].guild_id && strcmp(host->brands[i].guild_id, guild_id) == 0) {
			return &host->brands[i];
		}
	}
	return NULL;
}

const fb_brand_cfg *fb_find_brand_by_key(const fb_host_api *host, const char *key) {
	if (!host || !host->brands || !key || !key[0]) return NULL;
	for (size_t i = 0; i < host->brand_count; i++) {
		if (host->brands[i].key && strcmp(host->brands[i].key, key) == 0) {
			return &host->brands[i];
		}
	}
	return NULL;
}

const char *fb_brand_name_or_key(const fb_host_api *host, const char *key) {
	const fb_brand_cfg *b = fb_find_brand_by_key(host, key);
	if (b && b->name && b->name[0]) return b->name;
	return (key && key[0]) ? key : "server";
}

const fb_option *fb_find_opt(const fb_interaction *ix, const char *name) {
	if (!ix || !ix->options || !name) return NULL;
	for (size_t i = 0; i < ix->option_count; i++) {
		if (ix->options[i].name && strcmp(ix->options[i].name, name) == 0) {
			return &ix->options[i];
		}
	}
	return NULL;
}

const char *fb_opt_str(const fb_interaction *ix, const char *name) {
	const fb_option *o = fb_find_opt(ix, name);
	if (!o || !o->value) return NULL;
	return o->value;
}

int fb_opt_bool(const fb_interaction *ix, const char *name, int fallback) {
	const char *v = fb_opt_str(ix, name);
	if (!v || !v[0]) return fallback;
	if (strcasecmp(v, "true") == 0 || strcmp(v, "1") == 0 || strcasecmp(v, "yes") == 0) return 1;
	if (strcasecmp(v, "false") == 0 || strcmp(v, "0") == 0 || strcasecmp(v, "no") == 0) return 0;
	return fallback;
}

int64_t fb_opt_int(const fb_interaction *ix, const char *name, int64_t fallback) {
	const char *v = fb_opt_str(ix, name);
	if (!v || !v[0]) return fallback;
	char *end = NULL;
	long long n = strtoll(v, &end, 10);
	if (end == v) return fallback;
	return (int64_t)n;
}

int fb_member_has_role(const fb_interaction *ix, const char *role_id) {
	if (!ix || !ix->role_ids || !role_id || !role_id[0]) return 0;
	for (size_t i = 0; i < ix->role_count; i++) {
		if (ix->role_ids[i] && strcmp(ix->role_ids[i], role_id) == 0) return 1;
	}
	return 0;
}

int fb_is_blocked_member(const fb_brand_cfg *brand, const fb_interaction *ix) {
	if (!brand || !ix) return 0;
	if (brand->muted_role_id && brand->muted_role_id[0] && fb_member_has_role(ix, brand->muted_role_id)) return 1;
	if (brand->alt_role_id && brand->alt_role_id[0] && fb_member_has_role(ix, brand->alt_role_id)) return 1;
	return 0;
}

int fb_is_snowflake(const char *s) {
	if (!s) return 0;
	size_t n = strlen(s);
	if (n < 17 || n > 20) return 0;
	for (size_t i = 0; i < n; i++) {
		if (!isdigit((unsigned char)s[i])) return 0;
	}
	return 1;
}

int fb_check_rate_limit(fb_mod_state *st, const char *key, int max_per_min) {
	if (!st || !key || max_per_min <= 0) return 1;
	uint64_t now = fb_now_ms(st->host);
	int allowed = 1;

	pthread_mutex_lock(&st->mu);
	int found = -1;
	int empty = -1;
	int oldest = 0;
	for (int i = 0; i < FB_MAX_RATE_LIMITS; i++) {
		if (st->rates[i].active) {
			if (now - st->rates[i].window_start_ms >= 60000ULL) {
				st->rates[i].active = 0;
				if (empty < 0) empty = i;
				continue;
			}
			if (strcmp(st->rates[i].key, key) == 0) {
				found = i;
				break;
			}
			if (st->rates[i].window_start_ms < st->rates[oldest].window_start_ms) oldest = i;
		} else if (empty < 0) {
			empty = i;
		}
	}

	if (found >= 0) {
		if (st->rates[found].count >= max_per_min) {
			allowed = 0;
		} else {
			st->rates[found].count++;
		}
	} else {
		int idx = (empty >= 0) ? empty : oldest;
		st->rates[idx].active = 1;
		snprintf(st->rates[idx].key, sizeof(st->rates[idx].key), "%s", key);
		st->rates[idx].window_start_ms = now;
		st->rates[idx].count = 1;
	}
	pthread_mutex_unlock(&st->mu);
	return allowed;
}

void fb_create_confirm_token(fb_mod_state *st, const char *user_id, const char *guild_id,
                             const char *brand_key, fb_site site, char *token_out, size_t token_cap) {
	char tok[20];
	fb_random_hex(st, tok, 8);
	uint64_t now = fb_now_ms(st->host);

	pthread_mutex_lock(&st->mu);
	size_t slot = 0;
	for (size_t i = 0; i < FB_MAX_CONFIRM_TOKENS; i++) {
		if (!st->confirms[i].active || now - st->confirms[i].created_ms > FB_CONFIRM_TTL_MS) {
			slot = i;
			break;
		}
		if (st->confirms[i].created_ms < st->confirms[slot].created_ms) slot = i;
	}
	st->confirms[slot].active = 1;
	snprintf(st->confirms[slot].token, sizeof(st->confirms[slot].token), "%s", tok);
	snprintf(st->confirms[slot].user_id, sizeof(st->confirms[slot].user_id), "%s", user_id ? user_id : "");
	snprintf(st->confirms[slot].guild_id, sizeof(st->confirms[slot].guild_id), "%s", guild_id ? guild_id : "");
	snprintf(st->confirms[slot].brand_key, sizeof(st->confirms[slot].brand_key), "%s", brand_key ? brand_key : "");
	st->confirms[slot].site = site;
	st->confirms[slot].created_ms = now;
	pthread_mutex_unlock(&st->mu);

	if (token_out && token_cap > 0) snprintf(token_out, token_cap, "%s", tok);
}

int fb_take_confirm_token(fb_mod_state *st, const char *token, const char *user_id,
                          const char *guild_id, int consume, fb_site *site_out) {
	if (!st || !token || !token[0]) return 0;
	uint64_t now = fb_now_ms(st->host);
	int ok = 0;

	pthread_mutex_lock(&st->mu);
	for (size_t i = 0; i < FB_MAX_CONFIRM_TOKENS; i++) {
		if (!st->confirms[i].active) continue;
		if (now - st->confirms[i].created_ms > FB_CONFIRM_TTL_MS) {
			st->confirms[i].active = 0;
			continue;
		}
		if (strcmp(st->confirms[i].token, token) == 0) {
			int user_ok = (!user_id || strcmp(st->confirms[i].user_id, user_id) == 0);
			int guild_ok = (!guild_id || strcmp(st->confirms[i].guild_id, guild_id) == 0);
			if (user_ok && guild_ok) {
				if (site_out) *site_out = st->confirms[i].site;
				if (consume) st->confirms[i].active = 0;
				ok = 1;
			}
			break;
		}
	}
	pthread_mutex_unlock(&st->mu);
	return ok;
}

size_t fb_json_escape(const char *src, char *dst, size_t dst_cap) {
	if (!dst || dst_cap == 0) return 0;
	if (!src) {
		dst[0] = '\0';
		return 0;
	}
	size_t n = 0;
	for (const unsigned char *p = (const unsigned char *)src; *p && n + 2 < dst_cap; p++) {
		unsigned char c = *p;
		if (c == '"' || c == '\\') {
			if (n + 2 >= dst_cap) break;
			dst[n++] = '\\';
			dst[n++] = (char)c;
		} else if (c == '\n') {
			if (n + 2 >= dst_cap) break;
			dst[n++] = '\\';
			dst[n++] = 'n';
		} else if (c == '\r') {
			if (n + 2 >= dst_cap) break;
			dst[n++] = '\\';
			dst[n++] = 'r';
		} else if (c == '\t') {
			if (n + 2 >= dst_cap) break;
			dst[n++] = '\\';
			dst[n++] = 't';
		} else if (c < 0x20) {
			continue;
		} else {
			dst[n++] = (char)c;
		}
	}
	dst[n] = '\0';
	return n;
}

int fb_normalize_link_url(const char *raw, char *out, size_t out_cap) {
	if (!raw || !out || out_cap < 16) return -1;
	char dom[FB_DOMAIN_MAX];
	if (fb_normalize_domain(raw, dom, sizeof(dom)) != 0) return -1;

	/* Preserve path/query if present after host, strip hash and trailing bare '/'. */
	const char *p = raw;
	while (*p && (isspace((unsigned char)*p) || *p == '<')) p++;
	const char *sep = strstr(p, "://");
	if (sep) p = sep + 3;
	const char *slash = strchr(p, '/');
	const char *qmark = strchr(p, '?');
	const char *rest = NULL;
	if (slash && (!qmark || slash < qmark)) rest = slash;
	else if (qmark) rest = qmark;

	if (!rest) {
		snprintf(out, out_cap, "https://%s", dom);
		return 0;
	}
	char suffix[256] = { 0 };
	size_t n = 0;
	for (; *rest && *rest != '#' && *rest != '>' && !isspace((unsigned char)*rest) && n + 1 < sizeof(suffix); rest++) {
		suffix[n++] = *rest;
	}
	suffix[n] = '\0';
	if (strcmp(suffix, "/") == 0) suffix[0] = '\0';
	snprintf(out, out_cap, "https://%s%s", dom, suffix);
	return 0;
}

void fb_reply_ephemeral(fb_reply *reply, const char *msg) {
	if (!reply) return;
	reply->ephemeral = 1;
	snprintf(reply->content, sizeof(reply->content), "%s", msg ? msg : "");
}

void fb_send_webhook_fmt(const fb_host_api *host, const fb_brand_cfg *brand, const char *fmt, ...) {
	if (!host || !host->send_webhook || !brand || !brand->webhook_url || !brand->webhook_url[0]) return;
	char msg[1024];
	va_list ap;
	va_start(ap, fmt);
	vsnprintf(msg, sizeof(msg), fmt, ap);
	va_end(ap);
	(void)host->send_webhook(host->host_ud, brand->webhook_url, msg);
}

/* ---- Shared PG, HTTP, and lightweight JSON helpers ---- */

int fb_pg_available(const fb_host_api *host) {
	return (host && host->hw && host->hw->pg && host->hw->pg->ops &&
	        host->hw->pg->ops->exec_params) ? 1 : 0;
}

int fb_pg_exec(const fb_host_api *host, const char *sql, int nparams,
               const char *const *params, hw_app_pg_result *out) {
	if (!fb_pg_available(host)) {
		if (out) memset(out, 0, sizeof(*out));
		return -1;
	}
	return host->hw->pg->ops->exec_params(host->hw->pg->impl, sql, nparams, params, out);
}

/* ---- Direct-host / cloak safety guard ---- */

static int normalize_host_val(const char *raw, size_t raw_len, char *out, size_t cap) {
	if (!raw || cap == 0) return 0;
	while (raw_len > 0 && isspace((unsigned char)raw[0])) {
		raw++;
		raw_len--;
	}
	while (raw_len > 0 && isspace((unsigned char)raw[raw_len - 1])) {
		raw_len--;
	}
	if (raw_len == 0) return 0;

	if (raw[0] == '[') {
		const char *rb = memchr(raw, ']', raw_len);
		if (rb && rb > raw + 1) {
			raw_len = (size_t)(rb - raw - 1);
			raw++;
		}
	} else {
		const char *colon = memchr(raw, ':', raw_len);
		if (colon) raw_len = (size_t)(colon - raw);
	}
	while (raw_len > 0 && raw[raw_len - 1] == '.') {
		raw_len--;
	}
	if (raw_len == 0 || raw_len >= cap) return 0;
	for (size_t i = 0; i < raw_len; i++) {
		out[i] = (char)tolower((unsigned char)raw[i]);
	}
	out[raw_len] = '\0';
	return 1;
}

static int host_matches_direct_domain(const char *h, size_t hlen, const char *dom) {
	size_t dlen = strlen(dom);
	if (hlen == dlen && strcmp(h, dom) == 0) return 1;
	if (hlen > dlen + 1 && h[hlen - dlen - 1] == '.' && strcmp(h + hlen - dlen, dom) == 0) {
		return 1;
	}
	return 0;
}

int fb_is_direct_host(const hw_app_http_req *req) {
	if (!req) return 0;
	const char *raw = fb_http_get_header(req, "X-Forwarded-Host");
	if (!raw || !raw[0]) raw = (req->host && req->host[0]) ? req->host : fb_http_get_header(req, "Host");
	if (!raw || !raw[0]) return 0;

	/* Take first host if X-Forwarded-Host is comma-separated. */
	const char *first_comma = strchr(raw, ',');
	size_t raw_len = first_comma ? (size_t)(first_comma - raw) : strlen(raw);

	char h[256];
	if (!normalize_host_val(raw, raw_len, h, sizeof(h))) return 0;
	size_t hlen = strlen(h);

	static const char *const k_direct_domains[] = {
		"fracit.al",
		"fracital.xyz",
		"fracital.dev",
		"fractial.dev",
	};
	for (size_t i = 0; i < sizeof(k_direct_domains) / sizeof(k_direct_domains[0]); i++) {
		if (host_matches_direct_domain(h, hlen, k_direct_domains[i])) return 1;
	}
	if (strcmp(h, "localhost") == 0 || strcmp(h, "127.0.0.1") == 0) return 1;

	const char *env_hosts = getenv("CLOAK_DIRECT_HOSTS");
	if (env_hosts && env_hosts[0]) {
		const char *p = env_hosts;
		while (*p) {
			const char *comma = strchr(p, ',');
			size_t seg_len = comma ? (size_t)(comma - p) : strlen(p);
			char eh[256];
			if (normalize_host_val(p, seg_len, eh, sizeof(eh)) && strcmp(h, eh) == 0) {
				return 1;
			}
			if (!comma) break;
			p = comma + 1;
		}
	}
	return 0;
}

/* ---- API response sealing (x-frx-crypto: v1, matching src/server/api-crypto.ts) ---- */

static int b64url_val(unsigned char c) {
	if (c >= 'A' && c <= 'Z') return c - 'A';
	if (c >= 'a' && c <= 'z') return 26 + (c - 'a');
	if (c >= '0' && c <= '9') return 52 + (c - '0');
	if (c == '-' || c == '+') return 62;
	if (c == '_' || c == '/') return 63;
	return -1;
}

static size_t b64url_encode_bytes(const uint8_t *src, size_t len, char *dst, size_t cap) {
	static const char alpha[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
	size_t out = 0;
	size_t i = 0;
	for (; i + 3 <= len && out + 4 < cap; i += 3) {
		uint32_t n = ((uint32_t)src[i] << 16) | ((uint32_t)src[i + 1] << 8) | src[i + 2];
		dst[out++] = alpha[(n >> 18) & 63];
		dst[out++] = alpha[(n >> 12) & 63];
		dst[out++] = alpha[(n >> 6) & 63];
		dst[out++] = alpha[n & 63];
	}
	size_t rem = len - i;
	if (rem == 1 && out + 2 < cap) {
		uint32_t n = (uint32_t)src[i] << 16;
		dst[out++] = alpha[(n >> 18) & 63];
		dst[out++] = alpha[(n >> 12) & 63];
	} else if (rem == 2 && out + 3 < cap) {
		uint32_t n = ((uint32_t)src[i] << 16) | ((uint32_t)src[i + 1] << 8);
		dst[out++] = alpha[(n >> 18) & 63];
		dst[out++] = alpha[(n >> 12) & 63];
		dst[out++] = alpha[(n >> 6) & 63];
	}
	if (cap > 0) dst[out] = '\0';
	return out;
}

static int decode_wcs_seed(const char *val, size_t val_len, uint8_t seed_out[32]) {
	char clean[64];
	size_t clen = 0;
	for (size_t i = 0; i < val_len; i++) {
		unsigned char c = (unsigned char)val[i];
		if (b64url_val(c) >= 0) {
			if (clen >= sizeof(clean)) return 0;
			clean[clen++] = (char)c;
		}
	}
	if (clen != 43) return 0; /* 32 bytes in base64url is always 43 chars without padding */
	size_t o = 0;
	size_t i = 0;
	for (; i + 4 <= clen; i += 4) {
		int a = b64url_val((unsigned char)clean[i]);
		int b = b64url_val((unsigned char)clean[i + 1]);
		int c = b64url_val((unsigned char)clean[i + 2]);
		int d = b64url_val((unsigned char)clean[i + 3]);
		if (a < 0 || b < 0 || c < 0 || d < 0) return 0;
		uint32_t n = ((uint32_t)a << 18) | ((uint32_t)b << 12) | ((uint32_t)c << 6) | (uint32_t)d;
		seed_out[o++] = (uint8_t)((n >> 16) & 0xFF);
		seed_out[o++] = (uint8_t)((n >> 8) & 0xFF);
		seed_out[o++] = (uint8_t)(n & 0xFF);
	}
	/* Remaining 3 chars -> 2 bytes (total 32 bytes). */
	int a = b64url_val((unsigned char)clean[i]);
	int b = b64url_val((unsigned char)clean[i + 1]);
	int c = b64url_val((unsigned char)clean[i + 2]);
	if (a < 0 || b < 0 || c < 0) return 0;
	seed_out[o++] = (uint8_t)(((a << 2) | (b >> 4)) & 0xFF);
	seed_out[o++] = (uint8_t)(((b << 4) | (c >> 2)) & 0xFF);
	return (o == 32) ? 1 : 0;
}

static int seed_from_cookie_hdr(const hw_app_http_req *req, uint8_t seed_out[32]) {
	const char *cookie = fb_http_get_header(req, "Cookie");
	if (!cookie || !cookie[0]) return 0;
	const char *p = cookie;
	while (*p) {
		while (*p == ' ' || *p == '\t' || *p == ';') p++;
		if (!*p) break;
		const char *semi = strchr(p, ';');
		size_t seg_len = semi ? (size_t)(semi - p) : strlen(p);
		const char *eq = memchr(p, '=', seg_len);
		if (eq) {
			size_t klen = (size_t)(eq - p);
			while (klen > 0 && isspace((unsigned char)p[klen - 1])) klen--;
			if (klen == 3 && memcmp(p, "wcs", 3) == 0) {
				const char *v = eq + 1;
				size_t vlen = seg_len - (size_t)(v - p);
				while (vlen > 0 && isspace((unsigned char)*v)) { v++; vlen--; }
				while (vlen > 0 && isspace((unsigned char)v[vlen - 1])) vlen--;
				return decode_wcs_seed(v, vlen, seed_out);
			}
		}
		if (!semi) break;
		p = semi + 1;
	}
	return 0;
}

int fb_api_crypto_client_negotiated(const hw_app_http_req *req) {
	const char *hdr = fb_http_get_header(req, "x-frx-crypto");
	if (!hdr || !hdr[0]) return 0;
	const char *p = hdr;
	while (*p) {
		while (*p == ' ' || *p == '\t' || *p == ',') p++;
		if (!*p) break;
		const char *comma = strchr(p, ',');
		size_t len = comma ? (size_t)(comma - p) : strlen(p);
		while (len > 0 && isspace((unsigned char)p[len - 1])) len--;
		if (len == 2 && memcmp(p, "v1", 2) == 0) return 1;
		if (!comma) break;
		p = comma + 1;
	}
	return 0;
}

static uint32_t load_le32(const uint8_t *p) {
	return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static void store_le32(uint8_t *p, uint32_t v) {
	p[0] = (uint8_t)(v & 0xFF);
	p[1] = (uint8_t)((v >> 8) & 0xFF);
	p[2] = (uint8_t)((v >> 16) & 0xFF);
	p[3] = (uint8_t)((v >> 24) & 0xFF);
}

static uint32_t rotl32(uint32_t v, int n) {
	return (v << n) | (v >> (32 - n));
}

#define HCHACHA_QR(s, a, b, c, d) do { \
	s[a] += s[b]; s[d] = rotl32(s[d] ^ s[a], 16); \
	s[c] += s[d]; s[b] = rotl32(s[b] ^ s[c], 12); \
	s[a] += s[b]; s[d] = rotl32(s[d] ^ s[a], 8);  \
	s[c] += s[d]; s[b] = rotl32(s[b] ^ s[c], 7);  \
} while (0)

static void hchacha20_subkey(const uint8_t key[32], const uint8_t nonce16[16], uint8_t out[32]) {
	uint32_t s[16];
	s[0] = 0x61707865U;
	s[1] = 0x3320646eU;
	s[2] = 0x79622d32U;
	s[3] = 0x6b206574U;
	for (int i = 0; i < 8; i++) s[4 + i] = load_le32(key + i * 4);
	for (int i = 0; i < 4; i++) s[12 + i] = load_le32(nonce16 + i * 4);

	for (int r = 0; r < 10; r++) {
		HCHACHA_QR(s, 0, 4, 8, 12);
		HCHACHA_QR(s, 1, 5, 9, 13);
		HCHACHA_QR(s, 2, 6, 10, 14);
		HCHACHA_QR(s, 3, 7, 11, 15);
		HCHACHA_QR(s, 0, 5, 10, 15);
		HCHACHA_QR(s, 1, 6, 11, 12);
		HCHACHA_QR(s, 2, 7, 8, 13);
		HCHACHA_QR(s, 3, 4, 9, 14);
	}
	for (int i = 0; i < 4; i++) store_le32(out + i * 4, s[i]);
	for (int i = 0; i < 4; i++) store_le32(out + 16 + i * 4, s[12 + i]);
	OPENSSL_cleanse(s, sizeof(s));
}

static int derive_api_res_key(const uint8_t seed[32], uint8_t key_res[32]) {
	static const char salt[] = "frx-api-cloak/v1";
	static const uint8_t info_res[4] = { 'r', 'e', 's', 0x01 };
	uint8_t master[EVP_MAX_MD_SIZE];
	unsigned int mlen = 0;
	if (!HMAC(EVP_sha256(), salt, 16, seed, 32, master, &mlen) || mlen != 32) {
		return -1;
	}
	uint8_t out[EVP_MAX_MD_SIZE];
	unsigned int olen = 0;
	int ok = (HMAC(EVP_sha256(), master, 32, info_res, sizeof(info_res), out, &olen) != NULL && olen == 32);
	OPENSSL_cleanse(master, sizeof(master));
	if (!ok) return -1;
	memcpy(key_res, out, 32);
	OPENSSL_cleanse(out, sizeof(out));
	return 0;
}

int fb_api_crypto_seal_json(const uint8_t seed[32], const uint8_t *pt, size_t pt_len,
                            uint8_t **out_buf, size_t *out_len) {
	if (!seed || (!pt && pt_len > 0) || !out_buf || !out_len) return -1;
	*out_buf = NULL;
	*out_len = 0;

	uint8_t key_res[32];
	if (derive_api_res_key(seed, key_res) != 0) return -1;

	uint8_t nonce[24];
	if (RAND_bytes(nonce, (int)sizeof(nonce)) != 1) {
		OPENSSL_cleanse(key_res, sizeof(key_res));
		return -1;
	}

	uint8_t subkey[32];
	hchacha20_subkey(key_res, nonce, subkey);
	OPENSSL_cleanse(key_res, sizeof(key_res));

	uint8_t ietf_nonce[12];
	memset(ietf_nonce, 0, 4);
	memcpy(ietf_nonce + 4, nonce + 16, 8);

	size_t total = 24 + pt_len + 16;
	uint8_t *frame = malloc(total);
	if (!frame) {
		OPENSSL_cleanse(subkey, sizeof(subkey));
		return -1;
	}
	memcpy(frame, nonce, 24);

	EVP_CIPHER_CTX *ctx = EVP_CIPHER_CTX_new();
	int ok = 0;
	int len1 = 0, len2 = 0;
	if (ctx &&
	    EVP_EncryptInit_ex(ctx, EVP_chacha20_poly1305(), NULL, NULL, NULL) == 1 &&
	    EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_AEAD_SET_IVLEN, 12, NULL) == 1 &&
	    EVP_EncryptInit_ex(ctx, NULL, NULL, subkey, ietf_nonce) == 1 &&
	    (pt_len == 0 || EVP_EncryptUpdate(ctx, frame + 24, &len1, pt, (int)pt_len) == 1) &&
	    EVP_EncryptFinal_ex(ctx, frame + 24 + len1, &len2) == 1 &&
	    (size_t)(len1 + len2) == pt_len &&
	    EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_AEAD_GET_TAG, 16, frame + 24 + pt_len) == 1) {
		ok = 1;
	}
	if (ctx) EVP_CIPHER_CTX_free(ctx);
	OPENSSL_cleanse(subkey, sizeof(subkey));

	if (!ok) {
		free(frame);
		return -1;
	}
	*out_buf = frame;
	*out_len = total;
	return 0;
}

int fb_api_crypto_open_json(const uint8_t seed[32], const uint8_t *frame, size_t frame_len,
                            uint8_t **out_buf, size_t *out_len) {
	if (!seed || !frame || frame_len < 40 || !out_buf || !out_len) return -1;
	*out_buf = NULL;
	*out_len = 0;

	uint8_t key_res[32];
	if (derive_api_res_key(seed, key_res) != 0) return -1;

	uint8_t subkey[32];
	hchacha20_subkey(key_res, frame, subkey);
	OPENSSL_cleanse(key_res, sizeof(key_res));

	uint8_t ietf_nonce[12];
	memset(ietf_nonce, 0, 4);
	memcpy(ietf_nonce + 4, frame + 16, 8);

	size_t pt_len = frame_len - 40;
	uint8_t *pt = malloc(pt_len + 1);
	if (!pt) {
		OPENSSL_cleanse(subkey, sizeof(subkey));
		return -1;
	}

	EVP_CIPHER_CTX *ctx = EVP_CIPHER_CTX_new();
	int ok = 0;
	int len1 = 0, len2 = 0;
	if (ctx &&
	    EVP_DecryptInit_ex(ctx, EVP_chacha20_poly1305(), NULL, NULL, NULL) == 1 &&
	    EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_AEAD_SET_IVLEN, 12, NULL) == 1 &&
	    EVP_DecryptInit_ex(ctx, NULL, NULL, subkey, ietf_nonce) == 1 &&
	    (pt_len == 0 || EVP_DecryptUpdate(ctx, pt, &len1, frame + 24, (int)pt_len) == 1) &&
	    EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_AEAD_SET_TAG, 16, (void *)(frame + 24 + pt_len)) == 1 &&
	    EVP_DecryptFinal_ex(ctx, pt + len1, &len2) == 1 &&
	    (size_t)(len1 + len2) == pt_len) {
		ok = 1;
	}
	if (ctx) EVP_CIPHER_CTX_free(ctx);
	OPENSSL_cleanse(subkey, sizeof(subkey));

	if (!ok) {
		free(pt);
		return -1;
	}
	pt[pt_len] = '\0';
	*out_buf = pt;
	*out_len = pt_len;
	return 0;
}

static void http_set_or_replace_header(hw_app_http_resp *resp, const char *name_colon, const char *full_line) {
	if (!resp || !name_colon || !full_line) return;
	size_t nlen = strlen(name_colon);
	for (size_t i = 0; i < resp->extra_header_count; i++) {
		if (strncasecmp(resp->extra_headers[i], name_colon, nlen) == 0) {
			snprintf(resp->extra_headers[i], HW_APP_MAX_HDR_LINE, "%s", full_line);
			return;
		}
	}
	(void)fb_http_add_header(resp, full_line);
}

static void apply_api_crypto_sealing(const hw_app_http_req *req, hw_app_http_resp *resp) {
	if (!req || !resp || !req->path) return;
	if (strncmp(req->path, "/api/", 5) != 0 && strcmp(req->path, "/api") != 0) return;

	uint8_t seed[32];
	int had_seed = seed_from_cookie_hdr(req, seed);
	if (!had_seed) {
		if (RAND_bytes(seed, (int)sizeof(seed)) != 1) return;
		char b64[64];
		b64url_encode_bytes(seed, 32, b64, sizeof(b64));
		const char *xfp = fb_http_get_header(req, "X-Forwarded-Proto");
		int is_https = (xfp && strcasecmp(xfp, "https") == 0);
		char cookie_hdr[160];
		snprintf(cookie_hdr, sizeof(cookie_hdr), "Set-Cookie: wcs=%s; Path=/; SameSite=Lax%s",
		         b64, is_https ? "; Secure" : "");
		(void)fb_http_add_header(resp, cookie_hdr);
	}

	if (!fb_api_crypto_client_negotiated(req)) return;
	if (strstr(resp->content_type, "application/json") == NULL) return;

	uint8_t *frame = NULL;
	size_t frame_len = 0;
	if (fb_api_crypto_seal_json(seed, resp->body ? resp->body : (const uint8_t *)"",
	                            resp->body_len, &frame, &frame_len) != 0) {
		return;
	}
	if (fb_http_set_body(resp, frame, frame_len) == 0) {
		snprintf(resp->content_type, sizeof(resp->content_type), "application/frx-sealed");
		http_set_or_replace_header(resp, "x-frx-crypto:", "x-frx-crypto: v1");
		http_set_or_replace_header(resp, "Vary:", "Vary: x-frx-crypto");
		http_set_or_replace_header(resp, "Cache-Control:", "Cache-Control: private, no-store");
	}
	free(frame);
}

int fb_http_set_body(hw_app_http_resp *resp, const void *data, size_t len) {
	if (!resp || (!data && len > 0)) return -1;
	if (len < HW_APP_INLINE_BODY && (!resp->body || resp->body == resp->inline_body)) {
		resp->body = resp->inline_body;
		resp->body_cap = HW_APP_INLINE_BODY - 1;
		if (len > 0) memcpy(resp->body, data, len);
		resp->body[len] = '\0';
		resp->body_len = len;
		return 0;
	}
	if (len > resp->body_cap || resp->body == resp->inline_body) {
		uint8_t *old_heap = (resp->body && resp->body != resp->inline_body) ? resp->body : NULL;
		uint8_t *nb = realloc(old_heap, len + 1);
		if (!nb) return -1;
		resp->body = nb;
		resp->body_cap = len;
	}
	if (len > 0) memcpy(resp->body, data, len);
	if (resp->body) resp->body[len] = '\0';
	resp->body_len = len;
	return 0;
}

int fb_http_set_json(hw_app_http_resp *resp, int status, const char *json) {
	if (!resp || !json) return -1;
	resp->status = status;
	snprintf(resp->content_type, sizeof(resp->content_type), "application/json; charset=utf-8");
	return fb_http_set_body(resp, json, strlen(json));
}

int fb_http_set_html(hw_app_http_resp *resp, int status, const char *html) {
	if (!resp || !html) return -1;
	resp->status = status;
	snprintf(resp->content_type, sizeof(resp->content_type), "text/html; charset=utf-8");
	return fb_http_set_body(resp, html, strlen(html));
}

int fb_http_add_header(hw_app_http_resp *resp, const char *line) {
	if (!resp || !line || !line[0] || resp->extra_header_count >= HW_APP_MAX_HEADERS) return -1;
	snprintf(resp->extra_headers[resp->extra_header_count], HW_APP_MAX_HDR_LINE, "%s", line);
	resp->extra_header_count++;
	return 0;
}

const char *fb_http_get_header(const hw_app_http_req *req, const char *name) {
	if (!req || !req->headers || !name) return NULL;
	for (size_t i = 0; i < req->header_count; i++) {
		if (req->headers[i].name && strcasecmp(req->headers[i].name, name) == 0) {
			return req->headers[i].value;
		}
	}
	return NULL;
}

int fb_query_param(const char *qs, const char *key, char *out, size_t out_cap) {
	if (!qs || !key || !out || out_cap == 0) return 0;
	out[0] = '\0';
	size_t klen = strlen(key);
	const char *p = qs;
	while (*p) {
		if (strncmp(p, key, klen) == 0 && p[klen] == '=') {
			p += klen + 1;
			size_t n = 0;
			while (*p && *p != '&' && n + 1 < out_cap) {
				if (*p == '%' && isxdigit((unsigned char)p[1]) && isxdigit((unsigned char)p[2])) {
					char hex[3] = { p[1], p[2], '\0' };
					out[n++] = (char)strtol(hex, NULL, 16);
					p += 3;
				} else if (*p == '+') {
					out[n++] = ' ';
					p++;
				} else {
					out[n++] = *p++;
				}
			}
			out[n] = '\0';
			return 1;
		}
		const char *amp = strchr(p, '&');
		if (!amp) break;
		p = amp + 1;
	}
	return 0;
}

static const char *skip_json_ws(const char *p) {
	while (p && (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r')) p++;
	return p;
}

static const char *skip_json_string(const char *p) {
	if (!p || *p != '"') return NULL;
	p++;
	while (*p) {
		if (*p == '\\') {
			if (!p[1]) return NULL;
			p += 2;
		} else if (*p == '"') {
			return p + 1;
		} else {
			p++;
		}
	}
	return NULL;
}

static const char *skip_json_value(const char *p) {
	p = skip_json_ws(p);
	if (!p || !*p) return NULL;
	if (*p == '"') return skip_json_string(p);
	if (*p == '{' || *p == '[') {
		char open = *p;
		char close = (open == '{') ? '}' : ']';
		int depth = 0;
		while (*p) {
			if (*p == '"') {
				p = skip_json_string(p);
				if (!p) return NULL;
				continue;
			}
			if (*p == open) {
				depth++;
			} else if (*p == close) {
				depth--;
				if (depth == 0) return p + 1;
			}
			p++;
		}
		return NULL;
	}
	const char *start = p;
	while (*p && *p != ',' && *p != '}' && *p != ']' &&
	       *p != ' ' && *p != '\t' && *p != '\n' && *p != '\r') {
		p++;
	}
	return (p > start) ? p : NULL;
}

static int parse_hex4(const char *p, uint32_t *out) {
	uint32_t v = 0;
	for (int i = 0; i < 4; i++) {
		unsigned char c = (unsigned char)p[i];
		uint32_t d;
		if (c >= '0' && c <= '9') d = (uint32_t)(c - '0');
		else if (c >= 'a' && c <= 'f') d = (uint32_t)(10 + c - 'a');
		else if (c >= 'A' && c <= 'F') d = (uint32_t)(10 + c - 'A');
		else return -1;
		v = (v << 4) | d;
	}
	*out = v;
	return 0;
}

static size_t append_utf8(uint32_t cp, char *dst, size_t dst_cap, size_t pos) {
	if (cp <= 0x7FUL) {
		if (dst && pos + 1 < dst_cap) dst[pos] = (char)cp;
		return 1;
	} else if (cp <= 0x7FFUL) {
		if (dst && pos + 2 < dst_cap) {
			dst[pos] = (char)(0xC0U | (cp >> 6));
			dst[pos + 1] = (char)(0x80U | (cp & 0x3FU));
		}
		return 2;
	} else if (cp <= 0xFFFFUL) {
		if (dst && pos + 3 < dst_cap) {
			dst[pos] = (char)(0xE0U | (cp >> 12));
			dst[pos + 1] = (char)(0x80U | ((cp >> 6) & 0x3FU));
			dst[pos + 2] = (char)(0x80U | (cp & 0x3FU));
		}
		return 3;
	} else if (cp <= 0x10FFFFUL) {
		if (dst && pos + 4 < dst_cap) {
			dst[pos] = (char)(0xF0U | (cp >> 18));
			dst[pos + 1] = (char)(0x80U | ((cp >> 12) & 0x3FU));
			dst[pos + 2] = (char)(0x80U | ((cp >> 6) & 0x3FU));
			dst[pos + 3] = (char)(0x80U | (cp & 0x3FU));
		}
		return 4;
	}
	return 0;
}

/*
 * Decodes a JSON string token [tok_start, tok_end) (including outer quotes).
 * When dst != NULL, writes up to dst_cap - 1 bytes and NUL-terminates.
 * Returns total decoded byte length via *decoded_len_out (if non-NULL).
 * Returns 0 on success, -1 on malformed token.
 */
static int decode_json_string_token(const char *tok_start, const char *tok_end,
                                    char *dst, size_t dst_cap, size_t *decoded_len_out) {
	if (!tok_start || !tok_end || tok_end - tok_start < 2 ||
	    *tok_start != '"' || tok_end[-1] != '"') {
		return -1;
	}
	const char *p = tok_start + 1;
	const char *end = tok_end - 1;
	size_t n = 0;

	while (p < end) {
		unsigned char c = (unsigned char)*p;
		if (c == '\\') {
			p++;
			if (p >= end) return -1;
			char esc = *p++;
			char simple = 0;
			if (esc == '"' || esc == '\\' || esc == '/') simple = esc;
			else if (esc == 'b') simple = '\b';
			else if (esc == 'f') simple = '\f';
			else if (esc == 'n') simple = '\n';
			else if (esc == 'r') simple = '\r';
			else if (esc == 't') simple = '\t';
			if (simple != 0 || esc == '"' || esc == '\\' || esc == '/') {
				if (dst && n + 1 < dst_cap) dst[n] = simple;
				n++;
			} else if (esc == 'u') {
				uint32_t cp = 0;
				if (p + 4 > end || parse_hex4(p, &cp) != 0) return -1;
				p += 4;
				if (cp >= 0xD800U && cp <= 0xDBFFU) {
					if (p + 6 <= end && p[0] == '\\' && p[1] == 'u') {
						uint32_t lo = 0;
						if (parse_hex4(p + 2, &lo) == 0 && lo >= 0xDC00U && lo <= 0xDFFFU) {
							p += 6;
							cp = 0x10000U + (((cp - 0xD800U) << 10) | (lo - 0xDC00U));
						} else {
							cp = 0xFFFDU;
						}
					} else {
						cp = 0xFFFDU;
					}
				} else if (cp >= 0xDC00U && cp <= 0xDFFFU) {
					cp = 0xFFFDU;
				}
				n += append_utf8(cp, dst, dst_cap, n);
			} else {
				if (dst && n + 1 < dst_cap) dst[n] = esc;
				n++;
			}
		} else {
			if (dst && n + 1 < dst_cap) dst[n] = (char)c;
			n++;
			p++;
		}
	}
	if (dst && dst_cap > 0) {
		size_t term = (n < dst_cap) ? n : (dst_cap - 1);
		dst[term] = '\0';
	}
	if (decoded_len_out) *decoded_len_out = n;
	return 0;
}

int fb_json_find_field(const char *json, const char *key,
                       const char **val_start, const char **val_end) {
	if (val_start) *val_start = NULL;
	if (val_end) *val_end = NULL;
	if (!json || !key) return 0;

	const char *p = skip_json_ws(json);
	if (!p || *p != '{') return 0;
	p = skip_json_ws(p + 1);
	if (!p || *p == '}') return 0;

	size_t target_len = strlen(key);
	while (*p) {
		p = skip_json_ws(p);
		if (*p == '}') return 0;
		if (*p != '"') return 0;
		const char *k_start = p;
		const char *k_end = skip_json_string(k_start);
		if (!k_end) return 0;

		int key_match = 0;
		/* Fast path for keys without escapes; fallback to decoded compare if escaped. */
		if (memchr(k_start + 1, '\\', (size_t)(k_end - k_start - 2)) == NULL) {
			size_t klen = (size_t)(k_end - k_start - 2);
			if (klen == target_len && memcmp(k_start + 1, key, target_len) == 0) {
				key_match = 1;
			}
		} else if (target_len < 128) {
			char kbuf[128];
			size_t dklen = 0;
			if (decode_json_string_token(k_start, k_end, kbuf, sizeof(kbuf), &dklen) == 0 &&
			    dklen == target_len && memcmp(kbuf, key, target_len) == 0) {
				key_match = 1;
			}
		}

		p = skip_json_ws(k_end);
		if (*p != ':') return 0;
		p = skip_json_ws(p + 1);
		if (!*p) return 0;

		const char *v_start = p;
		const char *v_end = skip_json_value(v_start);
		if (!v_end) return 0;

		if (key_match) {
			if (val_start) *val_start = v_start;
			if (val_end) *val_end = v_end;
			return 1;
		}

		p = skip_json_ws(v_end);
		if (*p == ',') {
			p++;
			continue;
		}
		if (*p == '}') return 0;
		return 0;
	}
	return 0;
}

int fb_json_get_string(const char *json, const char *key, char *out, size_t out_cap) {
	if (!json || !key || !out || out_cap == 0) return 0;
	out[0] = '\0';
	const char *vs = NULL, *ve = NULL;
	if (!fb_json_find_field(json, key, &vs, &ve)) return 0;
	if (!vs || *vs != '"') return 0;
	return (decode_json_string_token(vs, ve, out, out_cap, NULL) == 0) ? 1 : 0;
}

int fb_json_get_string_alloc(const char *json, const char *key,
                             char **out_buf, size_t *out_len, size_t max_len) {
	if (out_buf) *out_buf = NULL;
	if (out_len) *out_len = 0;
	if (!json || !key || !out_buf) return 0;

	const char *vs = NULL, *ve = NULL;
	if (!fb_json_find_field(json, key, &vs, &ve)) return 0;
	if (!vs || *vs != '"') return 0;

	size_t dlen = 0;
	if (decode_json_string_token(vs, ve, NULL, 0, &dlen) != 0) return 0;
	if (max_len > 0 && dlen > max_len) return -1;

	char *buf = malloc(dlen + 1);
	if (!buf) return -1;
	if (decode_json_string_token(vs, ve, buf, dlen + 1, &dlen) != 0) {
		free(buf);
		return 0;
	}
	*out_buf = buf;
	if (out_len) *out_len = dlen;
	return 1;
}

int fb_json_get_raw_alloc(const char *json, const char *key,
                          char **out_buf, size_t *out_len, size_t max_len) {
	if (out_buf) *out_buf = NULL;
	if (out_len) *out_len = 0;
	if (!json || !key || !out_buf) return 0;

	const char *vs = NULL, *ve = NULL;
	if (!fb_json_find_field(json, key, &vs, &ve)) return 0;
	size_t rlen = (size_t)(ve - vs);
	if (max_len > 0 && rlen > max_len) return -1;

	char *buf = malloc(rlen + 1);
	if (!buf) return -1;
	memcpy(buf, vs, rlen);
	buf[rlen] = '\0';
	*out_buf = buf;
	if (out_len) *out_len = rlen;
	return 1;
}

int fb_json_get_int64(const char *json, const char *key, int64_t *out) {
	if (!json || !key || !out) return 0;
	const char *vs = NULL, *ve = NULL;
	if (!fb_json_find_field(json, key, &vs, &ve)) return 0;
	size_t len = (size_t)(ve - vs);
	if (len == 0 || len >= 32) return 0;
	char buf[32];
	memcpy(buf, vs, len);
	buf[len] = '\0';
	if (buf[0] != '-' && !isdigit((unsigned char)buf[0])) return 0;
	char *end = NULL;
	long long v = strtoll(buf, &end, 10);
	if (end != buf + len) return 0;
	*out = (int64_t)v;
	return 1;
}

int fb_json_get_bool(const char *json, const char *key, int fallback) {
	if (!json || !key) return fallback;
	const char *vs = NULL, *ve = NULL;
	if (!fb_json_find_field(json, key, &vs, &ve)) return fallback;
	size_t len = (size_t)(ve - vs);
	if (len == 4 && strncmp(vs, "true", 4) == 0) return 1;
	if (len == 5 && strncmp(vs, "false", 5) == 0) return 0;
	return fallback;
}

int fb_json_is_null(const char *json, const char *key) {
	if (!json || !key) return 0;
	const char *vs = NULL, *ve = NULL;
	if (!fb_json_find_field(json, key, &vs, &ve)) return 0;
	return (ve - vs == 4 && strncmp(vs, "null", 4) == 0) ? 1 : 0;
}

/* ---- HMR state export / restore ---- */

static int parse_json_str_field(const char *obj, const char *key, char *out, size_t out_cap) {
	char pat[64];
	snprintf(pat, sizeof(pat), "\"%s\":\"", key);
	const char *p = strstr(obj, pat);
	if (!p) return 0;
	p += strlen(pat);
	size_t n = 0;
	while (*p && *p != '"' && n + 1 < out_cap) {
		if (*p == '\\' && p[1]) p++;
		out[n++] = *p++;
	}
	out[n] = '\0';
	return 1;
}

static uint64_t parse_json_u64_field(const char *obj, const char *key) {
	char pat[64];
	snprintf(pat, sizeof(pat), "\"%s\":", key);
	const char *p = strstr(obj, pat);
	if (!p) return 0;
	p += strlen(pat);
	return (uint64_t)strtoull(p, NULL, 10);
}

static void restore_state_json(fb_mod_state *st, const char *json) {
	if (!st || !json || !json[0]) return;
	uint64_t now = fb_now_ms(st->host);

	const char *csec = strstr(json, "\"confirms\":[");
	if (csec) {
		const char *p = csec + 12;
		size_t idx = 0;
		while (*p && *p != ']' && idx < FB_MAX_CONFIRM_TOKENS) {
			const char *ob = strchr(p, '{');
			const char *cb = ob ? strchr(ob, '}') : NULL;
			if (!ob || !cb) break;
			size_t len = (size_t)(cb - ob + 1);
			char chunk[512];
			if (len >= sizeof(chunk)) len = sizeof(chunk) - 1;
			memcpy(chunk, ob, len);
			chunk[len] = '\0';

			uint64_t created = parse_json_u64_field(chunk, "t");
			if (created > 0 && now >= created && now - created <= FB_CONFIRM_TTL_MS) {
				fb_confirm_slot *s = &st->confirms[idx];
				parse_json_str_field(chunk, "tok", s->token, sizeof(s->token));
				parse_json_str_field(chunk, "u", s->user_id, sizeof(s->user_id));
				parse_json_str_field(chunk, "g", s->guild_id, sizeof(s->guild_id));
				parse_json_str_field(chunk, "b", s->brand_key, sizeof(s->brand_key));
				s->site = (fb_site)parse_json_u64_field(chunk, "s");
				s->created_ms = created;
				if (s->token[0]) {
					s->active = 1;
					idx++;
				}
			}
			p = cb + 1;
		}
	}

	const char *rsec = strstr(json, "\"rates\":[");
	if (rsec) {
		const char *p = rsec + 9;
		size_t idx = 0;
		while (*p && *p != ']' && idx < FB_MAX_RATE_LIMITS) {
			const char *ob = strchr(p, '{');
			const char *cb = ob ? strchr(ob, '}') : NULL;
			if (!ob || !cb) break;
			size_t len = (size_t)(cb - ob + 1);
			char chunk[256];
			if (len >= sizeof(chunk)) len = sizeof(chunk) - 1;
			memcpy(chunk, ob, len);
			chunk[len] = '\0';

			uint64_t ws = parse_json_u64_field(chunk, "w");
			if (ws > 0 && now >= ws && now - ws < 60000ULL) {
				fb_rate_slot *r = &st->rates[idx];
				parse_json_str_field(chunk, "k", r->key, sizeof(r->key));
				r->window_start_ms = ws;
				r->count = (int)parse_json_u64_field(chunk, "c");
				if (r->key[0] && r->count > 0) {
					r->active = 1;
					idx++;
				}
			}
			p = cb + 1;
		}
	}

	fb_oauth_restore_json(st, json, now);
}

static int mod_export_state(void *state, char *buf, size_t cap) {
	fb_mod_state *st = state;
	if (!st || !buf || cap < 32) return -1;
	uint64_t now = fb_now_ms(st->host);
	size_t pos = 0;

	pthread_mutex_lock(&st->mu);
	pos += (size_t)snprintf(buf + pos, cap - pos, "{\"confirms\":[");
	int first = 1;
	for (size_t i = 0; i < FB_MAX_CONFIRM_TOKENS; i++) {
		const fb_confirm_slot *s = &st->confirms[i];
		if (!s->active || now - s->created_ms > FB_CONFIRM_TTL_MS) continue;
		if (pos + 256 >= cap) break;
		pos += (size_t)snprintf(buf + pos, cap - pos,
		                        "%s{\"tok\":\"%s\",\"u\":\"%s\",\"g\":\"%s\",\"b\":\"%s\",\"s\":%d,\"t\":%llu}",
		                        first ? "" : ",", s->token, s->user_id, s->guild_id,
		                        s->brand_key, (int)s->site, (unsigned long long)s->created_ms);
		first = 0;
	}
	pos += (size_t)snprintf(buf + pos, cap - pos, "],\"rates\":[");
	first = 1;
	for (size_t i = 0; i < FB_MAX_RATE_LIMITS; i++) {
		const fb_rate_slot *r = &st->rates[i];
		if (!r->active || now - r->window_start_ms >= 60000ULL) continue;
		if (pos + 160 >= cap) break;
		pos += (size_t)snprintf(buf + pos, cap - pos,
		                        "%s{\"k\":\"%s\",\"w\":%llu,\"c\":%d}",
		                        first ? "" : ",", r->key, (unsigned long long)r->window_start_ms, r->count);
		first = 0;
	}
	pos += (size_t)snprintf(buf + pos, cap - pos, "],\"oauth_states\":[");
	if (pos < cap) {
		pos += fb_oauth_export_json(st, buf + pos, cap - pos, now);
	}
	pos += (size_t)snprintf(buf + pos, cap - pos, "]}");
	pthread_mutex_unlock(&st->mu);
	return (int)pos;
}

/* ---- Canonical slash-command manifest JSON ---- */

#define SITE_CHOICES_JSON \
	"[{\"name\":\"Fracital\",\"value\":\"fracital\"}," \
	"{\"name\":\"STomp\",\"value\":\"stomp\"}," \
	"{\"name\":\"Abstract\",\"value\":\"abstract\"}," \
	"{\"name\":\"Holy Unblocker\",\"value\":\"holy\"}," \
	"{\"name\":\"Splash\",\"value\":\"splash\"}]"

#define CHECK_OPTS_JSON \
	"[{\"type\":3,\"name\":\"url\",\"description\":\"URL or domain to check\",\"required\":true,\"max_length\":512}," \
	"{\"type\":5,\"name\":\"nocache\",\"description\":\"Bypass cache\"}," \
	"{\"type\":5,\"name\":\"showms\",\"description\":\"Show probe latency in milliseconds\"}," \
	"{\"type\":5,\"name\":\"expanded\",\"description\":\"Show expanded details\"}," \
	"{\"type\":5,\"name\":\"hidden\",\"description\":\"Only show the result to you\"}]"

#define CHECK_SUB(slug, desc) \
	"{\"type\":1,\"name\":\"" slug "\",\"description\":\"" desc "\",\"options\":" CHECK_OPTS_JSON "}"

#define CHECK_VENDOR_SUB \
	"{\"type\":1,\"name\":\"vendor\",\"description\":\"Check against any of 43 cataloged filters\",\"options\":[" \
	"{\"type\":3,\"name\":\"filter\",\"description\":\"Filter vendor slug or name\",\"required\":true,\"autocomplete\":true,\"max_length\":32}," \
	"{\"type\":3,\"name\":\"url\",\"description\":\"URL or domain to check\",\"required\":true,\"max_length\":512}," \
	"{\"type\":5,\"name\":\"nocache\",\"description\":\"Bypass cache\"}," \
	"{\"type\":5,\"name\":\"showms\",\"description\":\"Show probe latency in milliseconds\"}," \
	"{\"type\":5,\"name\":\"expanded\",\"description\":\"Show expanded details\"}," \
	"{\"type\":5,\"name\":\"hidden\",\"description\":\"Only show the result to you\"}]}"

static const char k_commands_manifest_json[] =
	"["
	"{\"name\":\"domain\",\"description\":\"Register, own, and bulk-manage your BYOD domains.\",\"integration_types\":[0],\"contexts\":[0],\"options\":["
	  "{\"type\":1,\"name\":\"add\",\"description\":\"Add one or many domains (leave domains/file empty for a paste box).\",\"options\":["
	    "{\"type\":3,\"name\":\"domains\",\"description\":\"Domain(s) or 'domain site' pairs, separated by spaces/commas\",\"max_length\":4000},"
	    "{\"type\":3,\"name\":\"site\",\"description\":\"Destination site (defaults to this server's site)\",\"choices\":" SITE_CHOICES_JSON "},"
	    "{\"type\":11,\"name\":\"file\",\"description\":\"Text file (.txt/.csv) of domains, one per line\"},"
	    "{\"type\":5,\"name\":\"community\",\"description\":\"Staff only: also add to this server's /links pool\"},"
	    "{\"type\":6,\"name\":\"owner\",\"description\":\"Staff only: assign ownership to this member (default: server)\"}"
	  "]},"
	  "{\"type\":1,\"name\":\"modify\",\"description\":\"Bulk-change destination site for domains you own (or staff routes).\",\"options\":["
	    "{\"type\":3,\"name\":\"site\",\"description\":\"New destination site\",\"required\":true,\"choices\":" SITE_CHOICES_JSON "},"
	    "{\"type\":3,\"name\":\"domains\",\"description\":\"Domain(s), or 'all' for all yours (leave empty for paste box)\",\"max_length\":4000,\"autocomplete\":true},"
	    "{\"type\":3,\"name\":\"from_site\",\"description\":\"Update all routes currently pointing to this site\",\"choices\":" SITE_CHOICES_JSON "},"
	    "{\"type\":11,\"name\":\"file\",\"description\":\"Text file (.txt/.csv) of domains to update\"},"
	    "{\"type\":3,\"name\":\"scope\",\"description\":\"Staff only: update your personal routes or server routes\",\"choices\":[{\"name\":\"My domains\",\"value\":\"mine\"},{\"name\":\"Server routes (staff)\",\"value\":\"server\"}]}"
	  "]},"
	  "{\"type\":1,\"name\":\"remove\",\"description\":\"Remove one or many domains you own (use 'all' or a site filter to clear in bulk).\",\"options\":["
	    "{\"type\":3,\"name\":\"domains\",\"description\":\"Domain(s) to remove, or 'all' (leave empty for paste box)\",\"max_length\":4000,\"autocomplete\":true},"
	    "{\"type\":3,\"name\":\"site\",\"description\":\"Remove all of your personal domains pointing to this site\",\"choices\":" SITE_CHOICES_JSON "},"
	    "{\"type\":11,\"name\":\"file\",\"description\":\"Text file (.txt/.csv) of domains to remove\"},"
	    "{\"type\":3,\"name\":\"scope\",\"description\":\"Staff only: remove personal routes or explicit server routes\",\"choices\":[{\"name\":\"My domains\",\"value\":\"mine\"},{\"name\":\"Server routes (staff)\",\"value\":\"server\"}]}"
	  "]},"
	  "{\"type\":1,\"name\":\"list\",\"description\":\"List or export domains you own (staff can view server/member routes).\",\"options\":["
	    "{\"type\":3,\"name\":\"site\",\"description\":\"Filter by destination site\",\"choices\":" SITE_CHOICES_JSON "},"
	    "{\"type\":3,\"name\":\"scope\",\"description\":\"Staff only: which routes to show\",\"choices\":[{\"name\":\"My domains\",\"value\":\"mine\"},{\"name\":\"Server routes (staff)\",\"value\":\"server\"},{\"name\":\"User routes in this server (staff)\",\"value\":\"users\"},{\"name\":\"All routes in this server (staff)\",\"value\":\"all\"}]},"
	    "{\"type\":6,\"name\":\"owner\",\"description\":\"Staff only: list routes owned by this member\"},"
	    "{\"type\":4,\"name\":\"page\",\"description\":\"Page number\",\"min_value\":1},"
	    "{\"type\":5,\"name\":\"export\",\"description\":\"Attach a domains.txt file of all matching routes\"}"
	  "]},"
	  "{\"type\":1,\"name\":\"info\",\"description\":\"Check where a domain leads, who owns it, and whether DNS points to the edge.\",\"options\":["
	    "{\"type\":3,\"name\":\"domain\",\"description\":\"The domain or subdomain\",\"required\":true,\"max_length\":300,\"autocomplete\":true}"
	  "]},"
	  "{\"type\":1,\"name\":\"transfer\",\"description\":\"Transfer ownership of one, many, or all of your domains.\",\"options\":["
	    "{\"type\":6,\"name\":\"to\",\"description\":\"New owner (staff may leave empty to transfer to server)\"},"
	    "{\"type\":3,\"name\":\"domains\",\"description\":\"Domain(s) to transfer, or 'all' (leave empty for paste box)\",\"max_length\":4000,\"autocomplete\":true},"
	    "{\"type\":11,\"name\":\"file\",\"description\":\"Text file (.txt/.csv) of domains to transfer\"}"
	  "]}"
	"]},"
	"{\"name\":\"links\",\"description\":\"Get links from the link dispenser.\",\"integration_types\":[0],\"contexts\":[0],\"options\":["
	  "{\"type\":1,\"name\":\"get\",\"description\":\"Get a new link (counts toward your monthly allowance).\",\"options\":["
	    "{\"type\":3,\"name\":\"filter\",\"description\":\"Optional school filter to verify the link is unblocked for (e.g. goguardian, securly, lightspeed)\",\"max_length\":32}"
	  "]},"
	  "{\"type\":1,\"name\":\"mine\",\"description\":\"Show the links you got this month and how many you have left.\"},"
	  "{\"type\":1,\"name\":\"plans\",\"description\":\"See the monthly link allowance and how to get more.\"}"
	"]},"
	"{\"name\":\"linkadmin\",\"description\":\"Manage the link dispenser.\",\"default_member_permissions\":\"32\",\"integration_types\":[0],\"contexts\":[0],\"options\":["
	  "{\"type\":1,\"name\":\"panel\",\"description\":\"Post the link dispenser panel in this channel.\"},"
	  "{\"type\":1,\"name\":\"add\",\"description\":\"Add links to the pool (restores retired links; routes unrouted hosts).\",\"options\":["
	    "{\"type\":3,\"name\":\"urls\",\"description\":\"One or more links, separated by spaces or commas\",\"required\":true,\"max_length\":4000}"
	  "]},"
	  "{\"type\":1,\"name\":\"retire\",\"description\":\"Stop handing out one or more links (separated by spaces, commas, or newlines).\",\"options\":["
	    "{\"type\":3,\"name\":\"url\",\"description\":\"One or more links to retire\",\"required\":true,\"max_length\":4000,\"autocomplete\":true}"
	  "]},"
	  "{\"type\":1,\"name\":\"list\",\"description\":\"List the pool with how often each link was handed out.\"},"
	  "{\"type\":1,\"name\":\"credit\",\"description\":\"Give a member extra links this month.\",\"options\":["
	    "{\"type\":6,\"name\":\"member\",\"description\":\"Who gets the extra links\",\"required\":true},"
	    "{\"type\":4,\"name\":\"amount\",\"description\":\"How many extra links\",\"required\":true,\"min_value\":1,\"max_value\":20},"
	    "{\"type\":3,\"name\":\"reason\",\"description\":\"Why (logged)\",\"max_length\":200}"
	  "]},"
	  "{\"type\":1,\"name\":\"reset\",\"description\":\"Give a member their full monthly allowance back.\",\"options\":["
	    "{\"type\":6,\"name\":\"member\",\"description\":\"Whose allowance to reset\",\"required\":true},"
	    "{\"type\":3,\"name\":\"reason\",\"description\":\"Why (logged)\",\"max_length\":200}"
	  "]}"
	"]},"
	"{\"name\":\"verify\",\"description\":\"Interactively verify a user via OAuth and Turnstile.\",\"default_member_permissions\":\"268435456\",\"integration_types\":[0],\"contexts\":[0],\"options\":["
	  "{\"type\":6,\"name\":\"user\",\"description\":\"The user to verify.\",\"required\":true}"
	"]},"
	"{\"name\":\"manverify\",\"description\":\"Manually verify a user against a staff-supplied IP address.\",\"default_member_permissions\":\"268435456\",\"integration_types\":[0],\"contexts\":[0],\"options\":["
	  "{\"type\":6,\"name\":\"user\",\"description\":\"The user to verify.\",\"required\":true},"
	  "{\"type\":3,\"name\":\"ip\",\"description\":\"The IP address to record.\",\"required\":true}"
	"]},"
	"{\"name\":\"panel\",\"description\":\"Send a verification panel button in this channel.\",\"default_member_permissions\":\"32\",\"integration_types\":[0],\"contexts\":[0]},"
	"{\"name\":\"mod\",\"description\":\"Server moderation commands.\",\"default_member_permissions\":\"32\",\"integration_types\":[0],\"contexts\":[0],\"options\":["
	  "{\"type\":1,\"name\":\"kick\",\"description\":\"Kick a member from the server.\",\"options\":["
	    "{\"type\":6,\"name\":\"user\",\"description\":\"Member to kick\",\"required\":true},"
	    "{\"type\":3,\"name\":\"reason\",\"description\":\"Reason for kick\",\"max_length\":300}"
	  "]},"
	  "{\"type\":1,\"name\":\"ban\",\"description\":\"Ban a member from the server.\",\"options\":["
	    "{\"type\":6,\"name\":\"user\",\"description\":\"Member to ban\",\"required\":true},"
	    "{\"type\":4,\"name\":\"delete_seconds\",\"description\":\"Seconds of messages to delete (0-604800)\",\"min_value\":0,\"max_value\":604800},"
	    "{\"type\":3,\"name\":\"reason\",\"description\":\"Reason for ban\",\"max_length\":300}"
	  "]},"
	  "{\"type\":1,\"name\":\"timeout\",\"description\":\"Timeout a member (0 minutes clears timeout).\",\"options\":["
	    "{\"type\":6,\"name\":\"user\",\"description\":\"Member to timeout\",\"required\":true},"
	    "{\"type\":4,\"name\":\"minutes\",\"description\":\"Timeout duration in minutes (0-40320)\",\"required\":true,\"min_value\":0,\"max_value\":40320},"
	    "{\"type\":3,\"name\":\"reason\",\"description\":\"Reason for timeout\",\"max_length\":300}"
	  "]},"
	  "{\"type\":1,\"name\":\"purge\",\"description\":\"Bulk-delete recent messages in this channel.\",\"options\":["
	    "{\"type\":4,\"name\":\"count\",\"description\":\"Number of messages to delete (2-100)\",\"required\":true,\"min_value\":2,\"max_value\":100}"
	  "]},"
	  "{\"type\":1,\"name\":\"audit\",\"description\":\"Fetch recent guild audit log entries.\",\"options\":["
	    "{\"type\":4,\"name\":\"limit\",\"description\":\"Number of entries (1-25)\",\"min_value\":1,\"max_value\":25}"
	  "]}"
	"]},"
	"{\"name\":\"account\",\"description\":\"Link your Fracital account and sync Discord roles.\",\"integration_types\":[0,1],\"contexts\":[0,1,2],\"dm_permission\":true,\"options\":["
	  "{\"type\":1,\"name\":\"link\",\"description\":\"Get a link to connect your Discord account to Fracital.\"},"
	  "{\"type\":1,\"name\":\"sync\",\"description\":\"Sync your Fracital Premium and linked Discord roles now.\"},"
	  "{\"type\":1,\"name\":\"status\",\"description\":\"Check whether your Discord account is linked to Fracital.\"}"
	"]},"
	"{\"name\":\"check\",\"description\":\"Check a URL against school and DNS web filters.\",\"integration_types\":[0,1],\"contexts\":[0,1,2],\"dm_permission\":true,\"options\":["
	  CHECK_SUB("all", "Check against all live filters") ","
	  CHECK_SUB("extensions", "Check against school, extension, and web filters") ","
	  CHECK_SUB("dns", "Check against DNS and DoH filters") ","
	  CHECK_VENDOR_SUB ","
	  CHECK_SUB("goguardian", "Check against GoGuardian") ","
	  CHECK_SUB("lightspeed", "Check against Lightspeed") ","
	  CHECK_SUB("securly", "Check against Securly") ","
	  CHECK_SUB("linewize", "Check against Linewize") ","
	  CHECK_SUB("cisco", "Check against Cisco Umbrella") ","
	  CHECK_SUB("iboss", "Check against iBoss") ","
	  CHECK_SUB("fortiguard", "Check against FortiGuard") ","
	  CHECK_SUB("lanschool", "Check against LanSchool") ","
	  CHECK_SUB("blocksi", "Check against Blocksi Web") ","
	  CHECK_SUB("blocksiai", "Check against Blocksi AI") ","
	  CHECK_SUB("aristotlek12", "Check against AristotleK12") ","
	  CHECK_SUB("senso", "Check against Senso Cloud") ","
	  CHECK_SUB("symantec", "Check against Symantec") ","
	  CHECK_SUB("sophos", "Check against Sophos") ","
	  CHECK_SUB("deledao", "Check against Deledao") ","
	  CHECK_SUB("cloudflare", "Check against Cloudflare Families") ","
	  CHECK_SUB("cleanbrowsing", "Check against CleanBrowsing") ","
	  CHECK_SUB("adguard", "Check against AdGuard Family") ","
	  CHECK_SUB("quad9", "Check against Quad9 Security") ","
	  CHECK_SUB("controld", "Check against Control D Family") ","
	  CHECK_SUB("ultradns", "Check against UltraDNS Family")
	"]},"
	"{\"name\":\"bulkcheck\",\"description\":\"Check multiple URLs across all live filters.\",\"integration_types\":[0,1],\"contexts\":[0,1,2],\"dm_permission\":true,\"options\":["
	  "{\"type\":3,\"name\":\"urls\",\"description\":\"Comma or newline separated URLs\",\"max_length\":4000},"
	  "{\"type\":11,\"name\":\"file\",\"description\":\"Text file (.txt/.csv) of URLs, up to 25\"},"
	  "{\"type\":5,\"name\":\"nocache\",\"description\":\"Bypass cache\"},"
	  "{\"type\":5,\"name\":\"showms\",\"description\":\"Show probe latency in milliseconds\"},"
	  "{\"type\":5,\"name\":\"expanded\",\"description\":\"Show expanded details\"},"
	  "{\"type\":5,\"name\":\"hidden\",\"description\":\"Only show the result to you\"}"
	"]},"
	"{\"name\":\"help\",\"type\":1,\"description\":\"Show commands and usage for the Fracital filter checker.\",\"integration_types\":[0,1],\"contexts\":[0,1,2],\"dm_permission\":true},"
	"{\"name\":\"invite\",\"type\":1,\"description\":\"Get install links and the public filter API spec.\",\"integration_types\":[0,1],\"contexts\":[0,1,2],\"dm_permission\":true},"
	"{\"name\":\"status\",\"type\":1,\"description\":\"Show Holt filter engine status, live probes, and loaded extensions\",\"integration_types\":[0,1],\"contexts\":[0,1,2],\"dm_permission\":true},"
	"{\"name\":\"Check URLs\",\"type\":3,\"integration_types\":[0,1],\"contexts\":[0,1,2],\"dm_permission\":true}"
	"]";

/* ---- Module lifecycle & dispatch ---- */

static void *mod_init(const fb_host_api *host, const char *prev_state_json, char *err, size_t err_cap) {
	if (!host || host->abi_version != FRACITAL_BOT_ABI_VERSION) {
		if (err && err_cap > 0) snprintf(err, err_cap, "incompatible fracital bot ABI version");
		return NULL;
	}
	fb_mod_state *st = calloc(1, sizeof(*st));
	if (!st) {
		if (err && err_cap > 0) snprintf(err, err_cap, "out of memory");
		return NULL;
	}
	st->host = host;
	pthread_mutex_init(&st->mu, NULL);
	st->rng_state = (uint64_t)time(NULL) ^ (uintptr_t)st ^ 0x2545F4914F6CDD1DULL;
	if (prev_state_json && prev_state_json[0]) {
		restore_state_json(st, prev_state_json);
	}
	fb_music_init();
	fb_discord_bot_init(host);
	return st;
}

static const char *mod_commands_manifest(void *state) {
	(void)state;
	return k_commands_manifest_json;
}

static int mod_on_interaction(void *state, const fb_interaction *ix, fb_reply *out_reply) {
	fb_mod_state *st = state;
	if (!st || !ix || !out_reply) return -1;
	memset(out_reply, 0, sizeof(*out_reply));

	if (ix->kind == FB_INTERACTION_COMMAND && ix->command_name) {
		if (strcmp(ix->command_name, "domain") == 0) return fb_domain_on_command(st, ix, out_reply);
		if (strcmp(ix->command_name, "links") == 0) return fb_links_on_command(st, ix, out_reply);
		if (strcmp(ix->command_name, "linkadmin") == 0) return fb_linkadmin_on_command(st, ix, out_reply);
		if (strcmp(ix->command_name, "verify") == 0) return fb_verify_on_command(st, ix, out_reply);
		if (strcmp(ix->command_name, "manverify") == 0) return fb_manverify_on_command(st, ix, out_reply);
		if (strcmp(ix->command_name, "panel") == 0) return fb_panel_on_command(st, ix, out_reply);
		if (strcmp(ix->command_name, "mod") == 0) return fb_mod_on_command(st, ix, out_reply);
		if (strcmp(ix->command_name, "account") == 0) return fb_account_on_command(st, ix, out_reply);
		if (strcmp(ix->command_name, "check") == 0) return fb_filter_on_command(st, ix, out_reply);
		if (strcmp(ix->command_name, "bulkcheck") == 0) return fb_filter_on_command(st, ix, out_reply);
		if (strcmp(ix->command_name, "help") == 0) return fb_filter_on_command(st, ix, out_reply);
		if (strcmp(ix->command_name, "invite") == 0) return fb_filter_on_command(st, ix, out_reply);
		if (strcmp(ix->command_name, "status") == 0) return fb_filter_on_command(st, ix, out_reply);
		if (strcmp(ix->command_name, "Check URLs") == 0) return fb_filter_on_command(st, ix, out_reply);
		return 0;
	}

	if (ix->kind == FB_INTERACTION_AUTOCOMPLETE && ix->command_name) {
		if (strcmp(ix->command_name, "domain") == 0) return fb_domain_on_autocomplete(st, ix, out_reply);
		if (strcmp(ix->command_name, "linkadmin") == 0) return fb_linkadmin_on_autocomplete(st, ix, out_reply);
		if (strcmp(ix->command_name, "check") == 0) return fb_filter_on_autocomplete(st, ix, out_reply);
		out_reply->is_autocomplete = 1;
		snprintf(out_reply->choices_json, sizeof(out_reply->choices_json), "[]");
		return 1;
	}

	if (ix->kind == FB_INTERACTION_COMPONENT && ix->custom_id) {
		if (strncmp(ix->custom_id, "domain:", 7) == 0) return fb_domain_on_component(st, ix, out_reply);
		if (strncmp(ix->custom_id, "links:", 6) == 0) return fb_links_on_component(st, ix, out_reply);
		if (strncmp(ix->custom_id, "bp:", 3) == 0 || strncmp(ix->custom_id, "bn:", 3) == 0 ||
		    strncmp(ix->custom_id, "rc:", 3) == 0) {
			return fb_filter_on_component(st, ix, out_reply);
		}
		return 0;
	}

	if (ix->kind == FB_INTERACTION_MODAL && ix->custom_id) {
		if (strncmp(ix->custom_id, "domain:modal:", 13) == 0) return fb_domain_on_modal(st, ix, out_reply);
		return 0;
	}

	return 0;
}

static int is_holt_owned_api_path(const hw_app_http_req *req) {
	if (!req || !req->path) return 0;
	if (req->method && strcasecmp(req->method, "OPTIONS") == 0) return 1;
	if (strcmp(req->path, "/api/session") == 0) return 1;
	if (strcmp(req->path, "/api/me") == 0) return 1;
	if (strncmp(req->path, "/api/discord/bridge/", 20) == 0) return 1;
	if (strncmp(req->path, "/api/platform/", 14) == 0) return 1;
	return 0;
}

static int mod_on_http(void *state, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_mod_state *st = state;
	if (!st || !req || !resp) return -1;
	int rc = fb_browser_auth_on_http(st, req, resp);
	if (rc == 0) rc = fb_accounts_on_me(st, req, resp);
	if (rc == 0) rc = fb_accounts_on_http(st, req, resp);
	if (rc == 0) rc = fb_discord_on_http(st, req, resp);
	if (rc == 0) rc = fb_api_on_http(st, req, resp);
	if (rc == 0) rc = fb_verify_on_http(st, req, resp);
	if (rc == 0) rc = fb_legal_on_http(st, req, resp);
	if (rc == 0) rc = fb_links_on_http(st, req, resp);
	/* Never let unhandled /api/ requests fall through to vite-spa index.html. */
	if (rc == 0 && req->path &&
	    (strncmp(req->path, "/api/", 5) == 0 || strcmp(req->path, "/api") == 0) &&
	    !is_holt_owned_api_path(req)) {
		fb_http_set_json(resp, 404, "{\"error\":\"Not found\"}");
		rc = 1;
	}
	if (rc > 0) {
		apply_api_crypto_sealing(req, resp);
	}
	return rc;
}

static int mod_allow_domain(void *state, const char *domain) {
	fb_mod_state *st = state;
	if (!st || !domain) return 0;
	return fb_verify_allow_domain(st, domain);
}

static void mod_destroy(void *state) {
	fb_mod_state *st = state;
	if (!st) return;
	fb_discord_bot_shutdown();
	fb_music_shutdown();
	fb_api_shutdown();
	pthread_mutex_destroy(&st->mu);
	free(st);
}

static const fb_feature_module k_fracital_bot_feature_module = {
	.abi_version = FRACITAL_BOT_ABI_VERSION,
	.name = "fracital_bot_features",
	.version = "1.0.0",
	.init = mod_init,
	.commands_manifest_json = mod_commands_manifest,
	.on_interaction = mod_on_interaction,
	.on_http = mod_on_http,
	.allow_domain = mod_allow_domain,
	.export_state = mod_export_state,
	.destroy = mod_destroy,
};

const fb_feature_module *fracital_bot_feature_v1(void) {
	return &k_fracital_bot_feature_module;
}

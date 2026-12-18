/*
 * fracital_api.c - Non-sensitive Fracital backend HTTP APIs in C11.
 *
 * Implements parameterized-SQL (host->hw->pg) and Redis-cached (host->hw->redis)
 * handlers for announcements, blog, store, profiles, playlists, streaks,
 * activity, comments, feedback, user data export, and Stripe billing status +
 * HMAC-SHA256 webhook verification with Discord role sync.
 */
#define _POSIX_C_SOURCE 200809L

#include "fracital_api.h"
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

/* ---- Dynamic string builder for arbitrarily sized JSON responses ---- */

typedef struct fb_strbuf {
	char *data;
	size_t len;
	size_t cap;
	int oom;
} fb_strbuf;

static void sb_init(fb_strbuf *sb, size_t initial_cap) {
	sb->len = 0;
	sb->cap = initial_cap > 64 ? initial_cap : 256;
	sb->data = malloc(sb->cap);
	sb->oom = (sb->data == NULL);
	if (sb->data) sb->data[0] = '\0';
}

static void sb_free(fb_strbuf *sb) {
	free(sb->data);
	sb->data = NULL;
	sb->len = 0;
	sb->cap = 0;
}

static int sb_reserve(fb_strbuf *sb, size_t extra) {
	if (sb->oom) return -1;
	size_t need = sb->len + extra + 1;
	if (need <= sb->cap) return 0;
	size_t ncap = sb->cap * 2;
	while (ncap < need) ncap *= 2;
	char *nd = realloc(sb->data, ncap);
	if (!nd) {
		sb->oom = 1;
		return -1;
	}
	sb->data = nd;
	sb->cap = ncap;
	return 0;
}

static void sb_append_n(fb_strbuf *sb, const char *s, size_t n) {
	if (!s || n == 0 || sb->oom) return;
	if (sb_reserve(sb, n) != 0) return;
	memcpy(sb->data + sb->len, s, n);
	sb->len += n;
	sb->data[sb->len] = '\0';
}

static void sb_append(fb_strbuf *sb, const char *s) {
	if (!s) return;
	sb_append_n(sb, s, strlen(s));
}

static void sb_appendf(fb_strbuf *sb, const char *fmt, ...) {
	if (sb->oom) return;
	va_list ap;
	va_start(ap, fmt);
	va_list ap2;
	va_copy(ap2, ap);
	int n = vsnprintf(NULL, 0, fmt, ap);
	va_end(ap);
	if (n < 0) {
		va_end(ap2);
		return;
	}
	if (sb_reserve(sb, (size_t)n) != 0) {
		va_end(ap2);
		return;
	}
	vsnprintf(sb->data + sb->len, sb->cap - sb->len, fmt, ap2);
	va_end(ap2);
	sb->len += (size_t)n;
}

static void sb_append_json_str(fb_strbuf *sb, const char *s) {
	if (!s) {
		sb_append(sb, "null");
		return;
	}
	sb_append_n(sb, "\"", 1);
	for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
		unsigned char c = *p;
		if (c == '"') sb_append_n(sb, "\\\"", 2);
		else if (c == '\\') sb_append_n(sb, "\\\\", 2);
		else if (c == '\n') sb_append_n(sb, "\\n", 2);
		else if (c == '\r') sb_append_n(sb, "\\r", 2);
		else if (c == '\t') sb_append_n(sb, "\\t", 2);
		else if (c < 0x20) continue;
		else sb_append_n(sb, (const char *)&c, 1);
	}
	sb_append_n(sb, "\"", 1);
}

static void sb_append_json_str_or_null(fb_strbuf *sb, const char *s) {
	if (!s || !s[0]) {
		sb_append(sb, "null");
	} else {
		sb_append_json_str(sb, s);
	}
}

/* ---- Common small helpers ---- */

static const char *pg_cell(const hw_app_pg_result *res, size_t row, size_t col) {
	if (!res || row >= res->row_count || col >= res->rows[row].col_count) return "";
	return res->rows[row].cols[col] ? res->rows[row].cols[col] : "";
}

static int parse_pg_bool(const char *val) {
	if (!val || !val[0]) return 0;
	return (val[0] == 't' || val[0] == 'T' || strcmp(val, "1") == 0 || strcasecmp(val, "true") == 0) ? 1 : 0;
}

static int is_valid_slug(const char *s, size_t max_len) {
	if (!s || !s[0]) return 0;
	size_t n = strlen(s);
	if (n == 0 || n > max_len) return 0;
	for (size_t i = 0; i < n; i++) {
		unsigned char c = (unsigned char)s[i];
		if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-')) return 0;
	}
	return 1;
}

static int is_valid_id_token(const char *s, size_t max_len) {
	if (!s || !s[0]) return 0;
	size_t n = strlen(s);
	if (n == 0 || n > max_len) return 0;
	for (size_t i = 0; i < n; i++) {
		unsigned char c = (unsigned char)s[i];
		if (!(isalnum(c) || c == '-' || c == '_' || c == '.')) return 0;
	}
	return 1;
}

static int is_valid_hex6(const char *s) {
	if (!s) return 0;
	if (s[0] == '\0') return 1; /* empty clears banner color */
	if (strlen(s) != 7 || s[0] != '#') return 0;
	for (size_t i = 1; i < 7; i++) {
		if (!isxdigit((unsigned char)s[i])) return 0;
	}
	return 1;
}

static void trim_inplace(char *s) {
	if (!s) return;
	size_t len = strlen(s);
	size_t start = 0;
	while (start < len && isspace((unsigned char)s[start])) start++;
	while (len > start && isspace((unsigned char)s[len - 1])) len--;
	size_t n = len - start;
	if (start > 0 && n > 0) memmove(s, s + start, n);
	s[n] = '\0';
}

static int gen_random_uuid_hex(char *out, size_t out_cap) {
	static const char hex[] = "0123456789abcdef";
	if (!out || out_cap < 33) return -1;
	uint8_t buf[16];
	if (RAND_bytes(buf, (int)sizeof(buf)) != 1) return -1;
	for (size_t i = 0; i < sizeof(buf); i++) {
		out[i * 2] = hex[buf[i] >> 4];
		out[i * 2 + 1] = hex[buf[i] & 0x0F];
	}
	out[32] = '\0';
	return 0;
}

static void format_iso8601(int64_t epoch_sec, char *out, size_t out_cap) {
	time_t t = (time_t)epoch_sec;
	struct tm gmt;
	gmtime_r(&t, &gmt);
	strftime(out, out_cap, "%Y-%m-%dT%H:%M:%SZ", &gmt);
}

static int req_body_str(const hw_app_http_req *req, char *out, size_t out_cap) {
	if (!out || out_cap == 0) return -1;
	out[0] = '\0';
	if (!req || !req->body || req->body_len == 0) return 0;
	if (req->body_len >= out_cap) return -1;
	memcpy(out, req->body, req->body_len);
	out[req->body_len] = '\0';
	return 0;
}

static int require_auth(const fb_host_api *host, const hw_app_http_req *req,
                        hw_app_http_resp *resp, fb_account_user *user_out) {
	int rc = fb_accounts_authenticate_req(host, req, user_out, NULL);
	if (rc == 1) return 1;
	if (rc == -2) {
		fb_http_set_json(resp, 403, "{\"error\":\"Account is banned\"}");
		return 0;
	}
	if (rc == -1) {
		fb_http_set_json(resp, 503, "{\"error\":\"Database unavailable\"}");
		return 0;
	}
	fb_http_set_json(resp, 401, "{\"error\":\"Authentication required\"}");
	return 0;
}

static int is_paid_status(const char *status) {
	if (!status || !status[0]) return 0;
	return (strcmp(status, "active") == 0 ||
	        strcmp(status, "trialing") == 0 ||
	        strcmp(status, "past_due") == 0) ? 1 : 0;
}

/* ---- Exported pure helpers ---- */

size_t fb_html_escape(const char *src, char *dst, size_t dst_cap) {
	if (!dst || dst_cap == 0) return 0;
	if (!src) {
		dst[0] = '\0';
		return 0;
	}
	size_t n = 0;
	for (const unsigned char *p = (const unsigned char *)src; *p && n + 1 < dst_cap; p++) {
		unsigned char c = *p;
		const char *rep = NULL;
		if (c == '&') rep = "&amp;";
		else if (c == '<') rep = "&lt;";
		else if (c == '>') rep = "&gt;";
		else if (c == '"') rep = "&quot;";
		else if (c == '\'') rep = "&#39;";
		else if (c < 0x20 && c != '\n' && c != '\r' && c != '\t') continue;

		if (rep) {
			size_t rlen = strlen(rep);
			if (n + rlen >= dst_cap) break;
			memcpy(dst + n, rep, rlen);
			n += rlen;
		} else {
			dst[n++] = (char)c;
		}
	}
	dst[n] = '\0';
	return n;
}

size_t fb_comment_target_key(const char *name, const char *artist, char *out, size_t out_cap) {
	if (!out || out_cap == 0) return 0;
	out[0] = '\0';
	if (!name || !artist) return 0;

	/* Extract primary artist before ',', " & ", " feat", " ft", " x ". */
	char first[304];
	snprintf(first, sizeof(first), "%s", artist);
	char *cut = strchr(first, ',');
	if (cut) *cut = '\0';
	const char *seps[] = { " & ", " feat. ", " feat ", " ft. ", " ft ", " x " };
	for (size_t i = 0; i < sizeof(seps) / sizeof(seps[0]); i++) {
		char *found = strstr(first, seps[i]);
		if (found) *found = '\0';
	}
	trim_inplace(first);

	char combined[640];
	snprintf(combined, sizeof(combined), "%s|%s", first, name);

	size_t n = 0;
	int in_paren = 0;
	int in_bracket = 0;
	for (const unsigned char *p = (const unsigned char *)combined; *p && n + 1 < out_cap; p++) {
		unsigned char c = *p;
		if (c == '(') {
			in_paren++;
			continue;
		}
		if (c == ')' && in_paren > 0) {
			in_paren--;
			continue;
		}
		if (c == '[') {
			in_bracket++;
			continue;
		}
		if (c == ']' && in_bracket > 0) {
			in_bracket--;
			continue;
		}
		if (in_paren > 0 || in_bracket > 0) continue;
		if (isalnum(c) || c == '|') {
			out[n++] = (char)tolower(c);
		}
	}
	out[n] = '\0';
	return n;
}

static int hex_nibble(char c) {
	if (c >= '0' && c <= '9') return c - '0';
	if (c >= 'a' && c <= 'f') return 10 + (c - 'a');
	if (c >= 'A' && c <= 'F') return 10 + (c - 'A');
	return -1;
}

static int hex_decode_32(const char *hex, size_t hex_len, uint8_t out[32]) {
	if (!hex || hex_len != 64) return -1;
	for (size_t i = 0; i < 32; i++) {
		int hi = hex_nibble(hex[i * 2]);
		int lo = hex_nibble(hex[i * 2 + 1]);
		if (hi < 0 || lo < 0) return -1;
		out[i] = (uint8_t)((hi << 4) | lo);
	}
	return 0;
}

int fb_stripe_verify_signature(const char *sig_header, const char *payload, size_t payload_len,
                               const char *secret, int64_t now_sec, int64_t tolerance_sec) {
	if (!sig_header || !sig_header[0] || !payload || !secret || !secret[0]) return 0;

	/* Parse t=<unix_sec> and collect all v1=<64-hex> signatures. */
	char ts_str[32] = { 0 };
	int64_t ts = 0;
	int has_ts = 0;
	uint8_t v1_sigs[8][32];
	size_t v1_count = 0;

	const char *p = sig_header;
	while (*p) {
		while (*p == ' ' || *p == ',') p++;
		if (!*p) break;
		const char *end = strchr(p, ',');
		size_t tok_len = end ? (size_t)(end - p) : strlen(p);
		while (tok_len > 0 && isspace((unsigned char)p[tok_len - 1])) tok_len--;

		const char *eq = memchr(p, '=', tok_len);
		if (eq) {
			size_t klen = (size_t)(eq - p);
			const char *val = eq + 1;
			size_t vlen = tok_len - klen - 1;
			if (klen == 1 && p[0] == 't' && vlen > 0 && vlen < sizeof(ts_str)) {
				memcpy(ts_str, val, vlen);
				ts_str[vlen] = '\0';
				char *num_end = NULL;
				long long parsed = strtoll(ts_str, &num_end, 10);
				if (num_end && *num_end == '\0' && parsed > 0) {
					ts = (int64_t)parsed;
					has_ts = 1;
				}
			} else if (klen == 2 && p[0] == 'v' && p[1] == '1' && v1_count < 8) {
				if (hex_decode_32(val, vlen, v1_sigs[v1_count]) == 0) {
					v1_count++;
				}
			}
		}
		if (!end) break;
		p = end + 1;
	}

	if (!has_ts || v1_count == 0) return 0;

	if (tolerance_sec > 0) {
		int64_t diff = now_sec - ts;
		if (diff < 0) diff = -diff;
		if (diff > tolerance_sec) return 0;
	}

	/* Compute expected HMAC-SHA256(secret, "<t>.<payload>"). */
	size_t ts_len = strlen(ts_str);
	size_t msg_len = ts_len + 1 + payload_len;
	uint8_t *msg = malloc(msg_len);
	if (!msg) return -1;
	memcpy(msg, ts_str, ts_len);
	msg[ts_len] = '.';
	if (payload_len > 0) memcpy(msg + ts_len + 1, payload, payload_len);

	unsigned char expected[EVP_MAX_MD_SIZE];
	unsigned int expected_len = 0;
	unsigned char *ok = HMAC(EVP_sha256(), secret, (int)strlen(secret),
	                         msg, msg_len, expected, &expected_len);
	free(msg);
	if (!ok || expected_len != 32) {
		OPENSSL_cleanse(expected, sizeof(expected));
		return -1;
	}

	int matched = 0;
	for (size_t i = 0; i < v1_count; i++) {
		if (CRYPTO_memcmp(expected, v1_sigs[i], 32) == 0) {
			matched = 1;
			break;
		}
	}
	OPENSSL_cleanse(expected, sizeof(expected));
	return matched;
}

/* ---- 1. GET /api/announcements ---- */

static int handle_announcements_get(fb_mod_state *st, hw_app_http_resp *resp) {
	const fb_host_api *host = st->host;
	fb_http_add_header(resp, "Cache-Control: no-store");

	/* Try Redis short cache first when available. */
	if (host && host->hw && host->hw->redis && host->hw->redis->ops && host->hw->redis->ops->get) {
		char *cached = NULL;
		size_t cached_len = 0;
		if (host->hw->redis->ops->get(host->hw->redis->impl, FB_ANNOUNCEMENTS_CACHE_KEY,
		                              &cached, &cached_len) == 0 && cached && cached_len > 0) {
			int rc = fb_http_set_json(resp, 200, cached);
			free(cached);
			return (rc == 0) ? 1 : -1;
		}
		free(cached);
	}

	hw_app_pg_result res;
	if (fb_pg_exec(host,
	               "SELECT id, title, message, kind, tone, COALESCE(accent, ''), "
	               "COALESCE(action_label, ''), COALESCE(action_url, ''), dismissible, "
	               "auto_hide_seconds, audience, COALESCE(placement, 'bottom_right'), "
	               "COALESCE(published_at::text, updated_at::text), COALESCE(expires_at::text, '') "
	               "FROM fracital_announcements "
	               "WHERE status = 'live' AND (expires_at IS NULL OR expires_at > NOW()) "
	               "ORDER BY published_at DESC NULLS LAST, created_at DESC LIMIT 20",
	               0, NULL, &res) != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"version\":0,\"announcements\":[]}");
		return 1;
	}

	fb_strbuf sb;
	sb_init(&sb, 1024);
	sb_append(&sb, "{\"version\":1,\"announcements\":[");
	for (size_t i = 0; i < res.row_count; i++) {
		if (i > 0) sb_append_n(&sb, ",", 1);
		sb_append(&sb, "{\"id\":");
		sb_append_json_str(&sb, pg_cell(&res, i, 0));
		sb_append(&sb, ",\"title\":");
		sb_append_json_str(&sb, pg_cell(&res, i, 1));
		sb_append(&sb, ",\"message\":");
		sb_append_json_str(&sb, pg_cell(&res, i, 2));
		sb_append(&sb, ",\"kind\":");
		sb_append_json_str(&sb, pg_cell(&res, i, 3));
		sb_append(&sb, ",\"tone\":");
		sb_append_json_str(&sb, pg_cell(&res, i, 4));
		sb_append(&sb, ",\"accent\":");
		sb_append_json_str_or_null(&sb, pg_cell(&res, i, 5));
		sb_append(&sb, ",\"actionLabel\":");
		sb_append_json_str_or_null(&sb, pg_cell(&res, i, 6));
		sb_append(&sb, ",\"actionUrl\":");
		sb_append_json_str_or_null(&sb, pg_cell(&res, i, 7));
		sb_appendf(&sb, ",\"dismissible\":%s,\"autoHideSeconds\":%d",
		           parse_pg_bool(pg_cell(&res, i, 8)) ? "true" : "false",
		           atoi(pg_cell(&res, i, 9)));
		sb_append(&sb, ",\"audience\":");
		sb_append_json_str(&sb, pg_cell(&res, i, 10));
		sb_append(&sb, ",\"placement\":");
		sb_append_json_str(&sb, pg_cell(&res, i, 11));
		sb_append(&sb, ",\"publishedAt\":");
		sb_append_json_str(&sb, pg_cell(&res, i, 12));
		sb_append(&sb, ",\"expiresAt\":");
		sb_append_json_str_or_null(&sb, pg_cell(&res, i, 13));
		sb_append_n(&sb, "}", 1);
	}
	sb_append(&sb, "]}");
	fb_pg_result_free(&res);

	if (sb.oom) {
		sb_free(&sb);
		fb_http_set_json(resp, 500, "{\"error\":\"Out of memory\"}");
		return 1;
	}

	if (host && host->hw && host->hw->redis && host->hw->redis->ops && host->hw->redis->ops->set) {
		(void)host->hw->redis->ops->set(host->hw->redis->impl, FB_ANNOUNCEMENTS_CACHE_KEY,
		                                sb.data, sb.len, FB_ANNOUNCEMENTS_CACHE_TTL_MS);
	}

	fb_http_set_json(resp, 200, sb.data);
	sb_free(&sb);
	return 1;
}

/* ---- 2. GET /api/blog & /api/blog/<slug> ---- */

static int handle_blog_list(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	char kind_q[32] = { 0 };
	char limit_q[16] = { 0 };
	int has_kind = fb_query_param(req->query, "kind", kind_q, sizeof(kind_q));
	int limit = 50;
	if (fb_query_param(req->query, "limit", limit_q, sizeof(limit_q))) {
		int v = atoi(limit_q);
		if (v >= 1 && v <= 100) limit = v;
	}
	if (has_kind && strcmp(kind_q, "devlog") != 0 && strcmp(kind_q, "terms") != 0 &&
	    strcmp(kind_q, "privacy") != 0) {
		has_kind = 0;
	}

	char limit_str[16];
	snprintf(limit_str, sizeof(limit_str), "%d", limit);

	hw_app_pg_result res;
	int qrc;
	if (has_kind) {
		const char *p[2] = { kind_q, limit_str };
		qrc = fb_pg_exec(st->host,
		                 "SELECT slug, title, kind, summary, "
		                 "COALESCE(published_at::text, updated_at::text) "
		                 "FROM fracital_blog_posts "
		                 "WHERE published_at IS NOT NULL AND kind = $1 "
		                 "ORDER BY published_at DESC LIMIT $2::int",
		                 2, p, &res);
	} else {
		const char *p[1] = { limit_str };
		qrc = fb_pg_exec(st->host,
		                 "SELECT slug, title, kind, summary, "
		                 "COALESCE(published_at::text, updated_at::text) "
		                 "FROM fracital_blog_posts "
		                 "WHERE published_at IS NOT NULL "
		                 "ORDER BY published_at DESC LIMIT $1::int",
		                 1, p, &res);
	}
	if (qrc != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"posts\":[]}");
		return 1;
	}

	fb_strbuf sb;
	sb_init(&sb, 1024);
	sb_append(&sb, "{\"posts\":[");
	for (size_t i = 0; i < res.row_count; i++) {
		if (i > 0) sb_append_n(&sb, ",", 1);
		sb_append(&sb, "{\"slug\":");
		sb_append_json_str(&sb, pg_cell(&res, i, 0));
		sb_append(&sb, ",\"title\":");
		sb_append_json_str(&sb, pg_cell(&res, i, 1));
		sb_append(&sb, ",\"kind\":");
		sb_append_json_str(&sb, pg_cell(&res, i, 2));
		sb_append(&sb, ",\"summary\":");
		sb_append_json_str(&sb, pg_cell(&res, i, 3));
		sb_append(&sb, ",\"date\":");
		sb_append_json_str(&sb, pg_cell(&res, i, 4));
		sb_append(&sb, ",\"source\":\"db\",\"published\":true}");
	}
	sb_append(&sb, "]}");
	fb_pg_result_free(&res);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	sb_free(&sb);
	return 1;
}

static int handle_blog_get(fb_mod_state *st, const char *slug, hw_app_http_resp *resp) {
	if (!is_valid_slug(slug, 80)) {
		fb_http_set_json(resp, 404, "{\"error\":\"No such post\"}");
		return 1;
	}
	const char *p[1] = { slug };
	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "SELECT slug, title, kind, summary, body_md, "
	               "COALESCE(published_at::text, updated_at::text) "
	               "FROM fracital_blog_posts "
	               "WHERE slug = $1 AND published_at IS NOT NULL LIMIT 1",
	               1, p, &res) != 0 || res.row_count == 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 404, "{\"error\":\"No such post\"}");
		return 1;
	}

	fb_strbuf sb;
	sb_init(&sb, 1024);
	sb_append(&sb, "{\"post\":{\"slug\":");
	sb_append_json_str(&sb, pg_cell(&res, 0, 0));
	sb_append(&sb, ",\"title\":");
	sb_append_json_str(&sb, pg_cell(&res, 0, 1));
	sb_append(&sb, ",\"kind\":");
	sb_append_json_str(&sb, pg_cell(&res, 0, 2));
	sb_append(&sb, ",\"summary\":");
	sb_append_json_str(&sb, pg_cell(&res, 0, 3));
	sb_append(&sb, ",\"bodyMd\":");
	sb_append_json_str(&sb, pg_cell(&res, 0, 4));
	sb_append(&sb, ",\"date\":");
	sb_append_json_str(&sb, pg_cell(&res, 0, 5));
	sb_append(&sb, ",\"source\":\"db\",\"published\":true}}");
	fb_pg_result_free(&res);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	sb_free(&sb);
	return 1;
}

/* ---- 3. GET /api/store & /api/store/<id> ---- */

static void append_store_item_json(fb_strbuf *sb, const hw_app_pg_result *res, size_t i) {
	sb_append(sb, "{\"id\":");
	sb_append_json_str(sb, pg_cell(res, i, 0));
	sb_append(sb, ",\"slug\":");
	sb_append_json_str(sb, pg_cell(res, i, 1));
	sb_append(sb, ",\"kind\":");
	sb_append_json_str(sb, pg_cell(res, i, 2));
	sb_append(sb, ",\"status\":");
	sb_append_json_str(sb, pg_cell(res, i, 3));
	sb_append(sb, ",\"name\":");
	sb_append_json_str(sb, pg_cell(res, i, 4));
	sb_append(sb, ",\"description\":");
	sb_append_json_str(sb, pg_cell(res, i, 5));
	sb_append(sb, ",\"version\":");
	sb_append_json_str(sb, pg_cell(res, i, 6));
	sb_append(sb, ",\"brightness\":");
	sb_append_json_str_or_null(sb, pg_cell(res, i, 7));
	sb_appendf(sb, ",\"featured\":%s,\"installs\":%d,\"likes\":%d",
	           parse_pg_bool(pg_cell(res, i, 8)) ? "true" : "false",
	           atoi(pg_cell(res, i, 9)),
	           atoi(pg_cell(res, i, 10)));
	sb_append(sb, ",\"author\":{\"id\":");
	sb_append_json_str(sb, pg_cell(res, i, 11));
	sb_append(sb, ",\"name\":");
	sb_append_json_str(sb, pg_cell(res, i, 12));
	sb_append(sb, ",\"username\":");
	sb_append_json_str_or_null(sb, pg_cell(res, i, 13));
	sb_append(sb, "},\"createdAt\":");
	sb_append_json_str(sb, pg_cell(res, i, 14));
	sb_append_n(sb, "}", 1);
}

static int handle_store_list(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	char kind[32] = "theme";
	char limit_q[16] = { 0 };
	char offset_q[16] = { 0 };
	char sort_q[32] = { 0 };

	if (fb_query_param(req->query, "kind", kind, sizeof(kind))) {
		if (strcmp(kind, "theme") != 0 && strcmp(kind, "extension") != 0) {
			fb_http_set_json(resp, 400, "{\"error\":\"Invalid store kind\"}");
			return 1;
		}
	}
	int limit = 24;
	if (fb_query_param(req->query, "limit", limit_q, sizeof(limit_q))) {
		int v = atoi(limit_q);
		if (v >= 1 && v <= 48) limit = v;
	}
	int offset = 0;
	if (fb_query_param(req->query, "offset", offset_q, sizeof(offset_q))) {
		int v = atoi(offset_q);
		if (v >= 0 && v <= 5000) offset = v;
	}

	const char *order_sql = "i.featured DESC, i.installs_count DESC, i.likes_count DESC, i.created_at DESC";
	if (fb_query_param(req->query, "sort", sort_q, sizeof(sort_q))) {
		if (strcmp(sort_q, "newest") == 0) order_sql = "i.created_at DESC";
		else if (strcmp(sort_q, "liked") == 0) order_sql = "i.likes_count DESC, i.installs_count DESC, i.created_at DESC";
	}

	char limit_str[16], offset_str[16];
	snprintf(limit_str, sizeof(limit_str), "%d", limit);
	snprintf(offset_str, sizeof(offset_str), "%d", offset);

	char sql[512];
	snprintf(sql, sizeof(sql),
	         "SELECT i.id, i.slug, i.kind, i.status, i.name, i.description, i.version, "
	         "COALESCE(i.brightness, ''), i.featured, i.installs_count, i.likes_count, "
	         "i.user_id, u.name, COALESCE(um.username, ''), i.created_at::text "
	         "FROM fracital_store_items i "
	         "JOIN \"user\" u ON u.id = i.user_id "
	         "LEFT JOIN fracital_user_meta um ON um.user_id = i.user_id "
	         "WHERE i.kind = $1 AND i.status = 'published' "
	         "ORDER BY %s LIMIT $2::int OFFSET $3::int",
	         order_sql);

	const char *p[3] = { kind, limit_str, offset_str };
	hw_app_pg_result res;
	if (fb_pg_exec(st->host, sql, 3, p, &res) != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"items\":[],\"total\":0,\"available\":true}");
		return 1;
	}

	fb_strbuf sb;
	sb_init(&sb, 1024);
	sb_append(&sb, "{\"items\":[");
	for (size_t i = 0; i < res.row_count; i++) {
		if (i > 0) sb_append_n(&sb, ",", 1);
		append_store_item_json(&sb, &res, i);
	}
	sb_appendf(&sb, "],\"total\":%zu,\"available\":true}", res.row_count);
	fb_pg_result_free(&res);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	sb_free(&sb);
	return 1;
}

static int handle_store_get(fb_mod_state *st, const char *id_or_slug, hw_app_http_resp *resp) {
	if (!is_valid_id_token(id_or_slug, 80)) {
		fb_http_set_json(resp, 404, "{\"error\":\"Not found\"}");
		return 1;
	}
	const char *p[1] = { id_or_slug };
	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "SELECT i.id, i.slug, i.kind, i.status, i.name, i.description, i.version, "
	               "COALESCE(i.brightness, ''), i.featured, i.installs_count, i.likes_count, "
	               "i.user_id, u.name, COALESCE(um.username, ''), i.created_at::text "
	               "FROM fracital_store_items i "
	               "JOIN \"user\" u ON u.id = i.user_id "
	               "LEFT JOIN fracital_user_meta um ON um.user_id = i.user_id "
	               "WHERE (i.id = $1 OR lower(i.slug) = lower($1)) AND i.status = 'published' LIMIT 1",
	               1, p, &res) != 0 || res.row_count == 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 404, "{\"error\":\"Not found\"}");
		return 1;
	}

	fb_strbuf sb;
	sb_init(&sb, 512);
	sb_append(&sb, "{\"item\":");
	append_store_item_json(&sb, &res, 0);
	sb_append_n(&sb, "}", 1);
	fb_pg_result_free(&res);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	sb_free(&sb);
	return 1;
}

/* ---- 4. GET /api/profiles/<handle> & GET/PATCH /api/me/profile ---- */

static int is_profile_section(const char *s) {
	static const char *const k_sections[] = {
		"comments", "artists", "stats", "playlists",
		"listening", "playing", "discord", "lastfm", "store"
	};
	for (size_t i = 0; i < sizeof(k_sections) / sizeof(k_sections[0]); i++) {
		if (strcmp(s, k_sections[i]) == 0) return 1;
	}
	return 0;
}

static int is_reserved_username(const char *s) {
	static const char *const k_reserved[] = {
		"admin", "admins", "fracital", "support", "help", "staff", "mod",
		"moderator", "official", "system", "root", "api", "artists",
		"artist", "null", "undefined", "me", "user"
	};
	for (size_t i = 0; i < sizeof(k_reserved) / sizeof(k_reserved[0]); i++) {
		if (strcmp(s, k_reserved[i]) == 0) return 1;
	}
	return 0;
}

static int is_valid_username_str(const char *s) {
	if (!s) return 0;
	size_t n = strlen(s);
	if (n < 3 || n > 30) return 0;
	for (size_t i = 0; i < n; i++) {
		unsigned char c = (unsigned char)s[i];
		if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '.')) return 0;
	}
	return 1;
}

static const char *api_skip_ws(const char *p) {
	while (p && (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r')) p++;
	return p;
}

static const char *api_skip_str(const char *p) {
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

static const char *api_skip_obj(const char *p) {
	if (!p || *p != '{') return NULL;
	int depth = 0;
	while (*p) {
		if (*p == '"') {
			p = api_skip_str(p);
			if (!p) return NULL;
			continue;
		}
		if (*p == '{') depth++;
		else if (*p == '}') {
			depth--;
			if (depth == 0) return p + 1;
		}
		p++;
	}
	return NULL;
}

static int decode_simple_json_str(const char *start, const char *end, char *out, size_t cap) {
	if (!start || !end || end - start < 2 || *start != '"' || end[-1] != '"') return -1;
	const char *p = start + 1;
	const char *lim = end - 1;
	size_t n = 0;
	while (p < lim) {
		if (*p == '\\') {
			p++;
			if (p >= lim) return -1;
			char c = *p++;
			char mapped = c;
			if (c == 'n') mapped = '\n';
			else if (c == 'r') mapped = '\r';
			else if (c == 't') mapped = '\t';
			if (n + 1 >= cap) return -1;
			out[n++] = mapped;
		} else {
			if (n + 1 >= cap) return -1;
			out[n++] = *p++;
		}
	}
	out[n] = '\0';
	return 0;
}

static int normalize_hidden_array(const char *raw, char *out, size_t out_cap) {
	const char *p = api_skip_ws(raw);
	if (!p || *p != '[') return 0;
	p = api_skip_ws(p + 1);
	const char *seen[16];
	size_t seen_count = 0;
	char buf_items[16][32];

	fb_strbuf sb;
	sb_init(&sb, 128);
	sb_append_n(&sb, "[", 1);
	if (*p != ']') {
		while (*p) {
			p = api_skip_ws(p);
			const char *se = api_skip_str(p);
			if (!se) {
				sb_free(&sb);
				return 0;
			}
			char sec[32];
			if (decode_simple_json_str(p, se, sec, sizeof(sec)) != 0 || !is_profile_section(sec)) {
				sb_free(&sb);
				return 0;
			}
			int dup = 0;
			for (size_t i = 0; i < seen_count; i++) {
				if (strcmp(seen[i], sec) == 0) {
					dup = 1;
					break;
				}
			}
			if (!dup && seen_count < 16) {
				snprintf(buf_items[seen_count], sizeof(buf_items[seen_count]), "%s", sec);
				seen[seen_count] = buf_items[seen_count];
				if (seen_count > 0) sb_append_n(&sb, ",", 1);
				sb_append_json_str(&sb, sec);
				seen_count++;
			}
			p = api_skip_ws(se);
			if (*p == ',') {
				p++;
				continue;
			}
			if (*p == ']') break;
			sb_free(&sb);
			return 0;
		}
	}
	sb_append_n(&sb, "]", 1);
	if (sb.oom || sb.len >= out_cap) {
		sb_free(&sb);
		return 0;
	}
	memcpy(out, sb.data, sb.len + 1);
	sb_free(&sb);
	return 1;
}

static int normalize_interests_array(const char *raw, char *out, size_t out_cap) {
	const char *p = api_skip_ws(raw);
	if (!p || *p != '[') return 0;
	p = api_skip_ws(p + 1);
	char seen_keys[8][64];
	size_t count = 0;

	fb_strbuf sb;
	sb_init(&sb, 256);
	sb_append_n(&sb, "[", 1);
	if (*p != ']') {
		while (*p) {
			p = api_skip_ws(p);
			const char *oe = api_skip_obj(p);
			if (!oe) {
				sb_free(&sb);
				return 0;
			}
			if (count >= 8) {
				sb_free(&sb);
				return 0;
			}
			size_t olen = (size_t)(oe - p);
			if (olen >= 512) {
				sb_free(&sb);
				return 0;
			}
			char obj[512];
			memcpy(obj, p, olen);
			obj[olen] = '\0';

			char kind[16] = { 0 }, name[64] = { 0 };
			if (!fb_json_get_string(obj, "kind", kind, sizeof(kind)) ||
			    !fb_json_get_string(obj, "name", name, sizeof(name))) {
				sb_free(&sb);
				return 0;
			}
			trim_inplace(name);
			if ((strcmp(kind, "game") != 0 && strcmp(kind, "music") != 0) ||
			    !name[0] || strlen(name) > 40) {
				sb_free(&sb);
				return 0;
			}

			char dkey[64];
			snprintf(dkey, sizeof(dkey), "%s|", kind);
			size_t dk = strlen(dkey);
			for (size_t i = 0; name[i] && dk + 1 < sizeof(dkey); i++) {
				dkey[dk++] = (char)tolower((unsigned char)name[i]);
			}
			dkey[dk] = '\0';

			int dup = 0;
			for (size_t i = 0; i < count; i++) {
				if (strcmp(seen_keys[i], dkey) == 0) {
					dup = 1;
					break;
				}
			}
			if (!dup) {
				snprintf(seen_keys[count], sizeof(seen_keys[count]), "%s", dkey);
				if (count > 0) sb_append_n(&sb, ",", 1);
				sb_append(&sb, "{\"kind\":");
				sb_append_json_str(&sb, kind);
				sb_append(&sb, ",\"name\":");
				sb_append_json_str(&sb, name);
				sb_append_n(&sb, "}", 1);
				count++;
			}

			p = api_skip_ws(oe);
			if (*p == ',') {
				p++;
				continue;
			}
			if (*p == ']') break;
			sb_free(&sb);
			return 0;
		}
	}
	sb_append_n(&sb, "]", 1);
	if (sb.oom || sb.len >= out_cap) {
		sb_free(&sb);
		return 0;
	}
	memcpy(out, sb.data, sb.len + 1);
	sb_free(&sb);
	return 1;
}

static int normalize_links_array(const char *raw, char *out, size_t out_cap) {
	const char *p = api_skip_ws(raw);
	if (!p || *p != '[') return 0;
	p = api_skip_ws(p + 1);
	char seen[6][224];
	size_t count = 0;

	fb_strbuf sb;
	sb_init(&sb, 256);
	sb_append_n(&sb, "[", 1);
	if (*p != ']') {
		while (*p) {
			p = api_skip_ws(p);
			const char *se = api_skip_str(p);
			if (!se || count >= 6) {
				sb_free(&sb);
				return 0;
			}
			char val[240];
			if (decode_simple_json_str(p, se, val, sizeof(val)) != 0) {
				sb_free(&sb);
				return 0;
			}
			trim_inplace(val);
			if (!val[0] || strlen(val) > 200) {
				sb_free(&sb);
				return 0;
			}
			char normalized[224];
			if (strncasecmp(val, "https://", 8) == 0) {
				snprintf(normalized, sizeof(normalized), "%s", val);
			} else if (strstr(val, "://") != NULL || strncasecmp(val, "javascript:", 11) == 0 ||
			           strncasecmp(val, "data:", 5) == 0) {
				sb_free(&sb);
				return 0;
			} else {
				snprintf(normalized, sizeof(normalized), "https://%s", val);
			}
			const char *host = normalized + 8;
			const char *slash = strchr(host, '/');
			size_t hlen = slash ? (size_t)(slash - host) : strlen(host);
			if (hlen == 0 || memchr(host, '.', hlen) == NULL || strchr(normalized, ' ') != NULL) {
				sb_free(&sb);
				return 0;
			}

			int dup = 0;
			for (size_t i = 0; i < count; i++) {
				if (strcmp(seen[i], normalized) == 0) {
					dup = 1;
					break;
				}
			}
			if (!dup) {
				snprintf(seen[count], sizeof(seen[count]), "%s", normalized);
				if (count > 0) sb_append_n(&sb, ",", 1);
				sb_append_json_str(&sb, normalized);
				count++;
			}

			p = api_skip_ws(se);
			if (*p == ',') {
				p++;
				continue;
			}
			if (*p == ']') break;
			sb_free(&sb);
			return 0;
		}
	}
	sb_append_n(&sb, "]", 1);
	if (sb.oom || sb.len >= out_cap) {
		sb_free(&sb);
		return 0;
	}
	memcpy(out, sb.data, sb.len + 1);
	sb_free(&sb);
	return 1;
}

static int handle_profile_public_get(fb_mod_state *st, const hw_app_http_req *req,
                                     const char *raw_handle, hw_app_http_resp *resp) {
	const char *handle = raw_handle;
	if (handle && handle[0] == '@') handle++;
	if (!is_valid_id_token(handle, 80)) {
		fb_http_set_json(resp, 404, "{\"error\":\"No one has that username\"}");
		return 1;
	}

	const char *p[1] = { handle };
	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "SELECT u.id, u.name, COALESCE(u.image, ''), u.\"createdAt\"::text, "
	               "COALESCE(um.username, ''), (um.banned_at IS NOT NULL), "
	               "COALESCE(p.bio, ''), COALESCE(p.banner, ''), COALESCE(p.banner_color, ''), "
	               "COALESCE(p.private, false), COALESCE(to_json(p.hidden)::text, '[]'), "
	               "COALESCE(p.interests::text, '[]'), COALESCE(to_json(p.links)::text, '[]'), "
	               "COALESCE(p.banner_crop::text, 'null') "
	               "FROM \"user\" u "
	               "LEFT JOIN fracital_user_meta um ON um.user_id = u.id "
	               "LEFT JOIN fracital_profiles p ON p.user_id = u.id "
	               "WHERE u.id = $1 OR lower(um.username) = lower($1) LIMIT 1",
	               1, p, &res) != 0 || res.row_count == 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 404, "{\"error\":\"No one has that username\"}");
		return 1;
	}

	if (parse_pg_bool(pg_cell(&res, 0, 5))) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 404, "{\"error\":\"No one has that username\"}");
		return 1;
	}

	char uid[FB_ID_MAX];
	snprintf(uid, sizeof(uid), "%s", pg_cell(&res, 0, 0));
	int is_private = parse_pg_bool(pg_cell(&res, 0, 9));
	const char *raw_hidden = pg_cell(&res, 0, 10);
	const char *raw_interests = pg_cell(&res, 0, 11);
	const char *raw_links = pg_cell(&res, 0, 12);
	const char *raw_crop = pg_cell(&res, 0, 13);
	if (raw_hidden[0] != '[') raw_hidden = "[]";
	if (raw_interests[0] != '[') raw_interests = "[]";
	if (raw_links[0] != '[') raw_links = "[]";
	if (raw_crop[0] != '{') raw_crop = "null";

	fb_account_user viewer;
	memset(&viewer, 0, sizeof(viewer));
	int viewer_ok = (fb_accounts_authenticate_req(st->host, req, &viewer, NULL) == 1);
	int own = (viewer_ok && strcmp(viewer.id, uid) == 0);

	/* Follower/following counts (+ whether viewer follows this profile). */
	int followers = 0, following = 0, followed = 0;
	const char *fp[2] = { uid, viewer_ok ? viewer.id : "" };
	hw_app_pg_result fres;
	if (fb_pg_exec(st->host,
	               "SELECT (SELECT COUNT(*) FROM fracital_user_follows WHERE followee_id = $1), "
	               "(SELECT COUNT(*) FROM fracital_user_follows WHERE follower_id = $1), "
	               "EXISTS (SELECT 1 FROM fracital_user_follows WHERE follower_id = NULLIF($2, '') AND followee_id = $1)",
	               2, fp, &fres) == 0 && fres.row_count > 0) {
		followers = atoi(pg_cell(&fres, 0, 0));
		following = atoi(pg_cell(&fres, 0, 1));
		followed = parse_pg_bool(pg_cell(&fres, 0, 2));
	}
	fb_pg_result_free(&fres);

	int comments_shown = (own || (!is_private && strstr(raw_hidden, "\"comments\"") == NULL)) ? 1 : 0;

	fb_strbuf sb;
	sb_init(&sb, 1024);
	sb_append(&sb, "{\"user\":{\"id\":");
	sb_append_json_str(&sb, uid);
	sb_append(&sb, ",\"name\":");
	sb_append_json_str(&sb, pg_cell(&res, 0, 1));
	sb_append(&sb, ",\"image\":");
	sb_append_json_str_or_null(&sb, pg_cell(&res, 0, 2));
	sb_append(&sb, ",\"joinedAt\":");
	sb_append_json_str(&sb, pg_cell(&res, 0, 3));
	sb_append(&sb, ",\"username\":");
	sb_append_json_str_or_null(&sb, pg_cell(&res, 0, 4));
	sb_appendf(&sb, "},\"own\":%s,\"private\":%s,\"followers\":%d,\"following\":%d,\"followed\":%s",
	           own ? "true" : "false", is_private ? "true" : "false",
	           followers, following, followed ? "true" : "false");
	if (own) {
		sb_append(&sb, ",\"hidden\":");
		sb_append(&sb, raw_hidden);
	}

	if (!is_private || own) {
		sb_append(&sb, ",\"bio\":");
		sb_append_json_str(&sb, pg_cell(&res, 0, 6));
		sb_append(&sb, ",\"banner\":");
		sb_append_json_str_or_null(&sb, pg_cell(&res, 0, 7));
		sb_append(&sb, ",\"bannerColor\":");
		sb_append_json_str_or_null(&sb, pg_cell(&res, 0, 8));
		sb_append(&sb, ",\"bannerCrop\":");
		sb_append(&sb, raw_crop);
		sb_append(&sb, ",\"interests\":");
		sb_append(&sb, raw_interests);
		sb_append(&sb, ",\"links\":");
		sb_append(&sb, raw_links);
		sb_appendf(&sb, ",\"artistPages\":[],\"comments\":%s", comments_shown ? "true" : "false");
	}
	sb_append_n(&sb, "}", 1);
	fb_pg_result_free(&res);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	sb_free(&sb);
	return 1;
}

static int handle_me_profile_get(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;

	const char *p[1] = { user.id };
	hw_app_pg_result res;
	char bio[320] = { 0 };
	char banner[256] = { 0 };
	char banner_color[16] = { 0 };
	char hidden_json[512] = "[]";
	char interests_json[2048] = "[]";
	char links_json[2048] = "[]";
	char crop_json[256] = "null";
	int is_private = 0;

	if (fb_pg_exec(st->host,
	               "SELECT COALESCE(bio, ''), COALESCE(banner, ''), COALESCE(banner_color, ''), "
	               "COALESCE(private, false), COALESCE(to_json(hidden)::text, '[]'), "
	               "COALESCE(interests::text, '[]'), COALESCE(to_json(links)::text, '[]'), "
	               "COALESCE(banner_crop::text, 'null') "
	               "FROM fracital_profiles WHERE user_id = $1 LIMIT 1",
	               1, p, &res) == 0 && res.row_count > 0) {
		snprintf(bio, sizeof(bio), "%s", pg_cell(&res, 0, 0));
		snprintf(banner, sizeof(banner), "%s", pg_cell(&res, 0, 1));
		snprintf(banner_color, sizeof(banner_color), "%s", pg_cell(&res, 0, 2));
		is_private = parse_pg_bool(pg_cell(&res, 0, 3));
		const char *hj = pg_cell(&res, 0, 4);
		if (hj[0] == '[') snprintf(hidden_json, sizeof(hidden_json), "%s", hj);
		const char *ij = pg_cell(&res, 0, 5);
		if (ij[0] == '[') snprintf(interests_json, sizeof(interests_json), "%s", ij);
		const char *lj = pg_cell(&res, 0, 6);
		if (lj[0] == '[') snprintf(links_json, sizeof(links_json), "%s", lj);
		const char *cj = pg_cell(&res, 0, 7);
		if (cj[0] == '{') snprintf(crop_json, sizeof(crop_json), "%s", cj);
	}
	fb_pg_result_free(&res);

	fb_strbuf sb;
	sb_init(&sb, 1024);
	sb_append(&sb, "{\"userId\":");
	sb_append_json_str(&sb, user.id);
	sb_append(&sb, ",\"name\":");
	sb_append_json_str(&sb, user.name);
	sb_append(&sb, ",\"username\":");
	sb_append_json_str_or_null(&sb, user.username);
	sb_append(&sb, ",\"bio\":");
	sb_append_json_str(&sb, bio);
	sb_append(&sb, ",\"banner\":");
	sb_append_json_str_or_null(&sb, banner);
	sb_append(&sb, ",\"bannerColor\":");
	sb_append_json_str_or_null(&sb, banner_color);
	sb_append(&sb, ",\"bannerCrop\":");
	sb_append(&sb, crop_json);
	sb_appendf(&sb, ",\"private\":%s,\"hidden\":", is_private ? "true" : "false");
	sb_append(&sb, hidden_json);
	sb_append(&sb, ",\"interests\":");
	sb_append(&sb, interests_json);
	sb_append(&sb, ",\"links\":");
	sb_append(&sb, links_json);
	sb_append_n(&sb, "}", 1);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	sb_free(&sb);
	return 1;
}

static int handle_me_profile_patch(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;

	if (!req->body || req->body_len == 0 || req->body_len > 65536) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request body\"}");
		return 1;
	}
	char *body = malloc(req->body_len + 1);
	if (!body) {
		fb_http_set_json(resp, 500, "{\"error\":\"Out of memory\"}");
		return 1;
	}
	memcpy(body, req->body, req->body_len);
	body[req->body_len] = '\0';

	/* 1. Validate & apply account-level fields (name, username, image) when provided. */
	const char *fs = NULL, *fe = NULL;
	if (fb_json_find_field(body, "name", &fs, &fe)) {
		char new_name[128] = { 0 };
		if (!fb_json_get_string(body, "name", new_name, sizeof(new_name))) {
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Display name can't be empty\"}");
			return 1;
		}
		trim_inplace(new_name);
		if (!new_name[0]) {
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Display name can't be empty\"}");
			return 1;
		}
		if (strlen(new_name) > 50) {
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Display name is too long\"}");
			return 1;
		}
		const char *np[2] = { user.id, new_name };
		hw_app_pg_result nres;
		if (fb_pg_exec(st->host, "UPDATE \"user\" SET name = $2, \"updatedAt\" = NOW() WHERE id = $1",
		               2, np, &nres) != 0) {
			fb_pg_result_free(&nres);
			free(body);
			fb_http_set_json(resp, 500, "{\"error\":\"Failed to update display name\"}");
			return 1;
		}
		fb_pg_result_free(&nres);
		snprintf(user.name, sizeof(user.name), "%s", new_name);
	}

	if (fb_json_find_field(body, "username", &fs, &fe)) {
		if (fb_json_is_null(body, "username")) {
			char base[64];
			unsigned char rbuf[2];
			uint16_t rnum = 1000;
			if (RAND_bytes(rbuf, 2) == 1) {
				rnum = (uint16_t)(1000 + (((unsigned int)rbuf[0] << 8) | rbuf[1]) % 9000U);
			}
			snprintf(base, sizeof(base), "user%u", (unsigned int)rnum);
			const char *up[2] = { user.id, base };
			hw_app_pg_result ures;
			(void)fb_pg_exec(
				st->host,
				"INSERT INTO fracital_user_meta (user_id, username) VALUES ($1, $2) "
				"ON CONFLICT (user_id) DO UPDATE SET username = EXCLUDED.username",
				2, up, &ures);
			fb_pg_result_free(&ures);
		} else {
			char raw_un[64] = { 0 };
			if (!fb_json_get_string(body, "username", raw_un, sizeof(raw_un))) {
				free(body);
				fb_http_set_json(resp, 400, "{\"error\":\"Usernames are 3-30 characters: letters, numbers, _ and .\"}");
				return 1;
			}
			trim_inplace(raw_un);
			for (size_t i = 0; raw_un[i]; i++) raw_un[i] = (char)tolower((unsigned char)raw_un[i]);
			if (!is_valid_username_str(raw_un)) {
				free(body);
				fb_http_set_json(resp, 400, "{\"error\":\"Usernames are 3-30 characters: letters, numbers, _ and .\"}");
				return 1;
			}
			if (is_reserved_username(raw_un)) {
				free(body);
				fb_http_set_json(resp, 409, "{\"error\":\"That username is reserved\"}");
				return 1;
			}
			const char *tp[2] = { raw_un, user.id };
			hw_app_pg_result tres;
			if (fb_pg_exec(st->host,
			               "SELECT 1 FROM fracital_user_meta WHERE lower(username) = $1 AND user_id <> $2 LIMIT 1",
			               2, tp, &tres) != 0) {
				fb_pg_result_free(&tres);
				free(body);
				fb_http_set_json(resp, 503, "{\"error\":\"Database unavailable\"}");
				return 1;
			}
			int taken = (tres.row_count > 0);
			fb_pg_result_free(&tres);
			if (taken) {
				free(body);
				fb_http_set_json(resp, 409, "{\"error\":\"That username is taken\"}");
				return 1;
			}
			const char *up[2] = { user.id, raw_un };
			hw_app_pg_result ures;
			if (fb_pg_exec(
				    st->host,
				    "INSERT INTO fracital_user_meta (user_id, username) VALUES ($1, $2) "
				    "ON CONFLICT (user_id) DO UPDATE SET username = EXCLUDED.username",
				    2, up, &ures) != 0) {
				fb_pg_result_free(&ures);
				free(body);
				fb_http_set_json(resp, 500, "{\"error\":\"Failed to update username\"}");
				return 1;
			}
			fb_pg_result_free(&ures);
		}
	}

	if (fb_json_find_field(body, "image", &fs, &fe)) {
		if (fb_json_is_null(body, "image")) {
			const char *ip[1] = { user.id };
			hw_app_pg_result ires;
			(void)fb_pg_exec(st->host,
			                 "UPDATE \"user\" SET image = NULL, \"updatedAt\" = NOW() WHERE id = $1",
			                 1, ip, &ires);
			fb_pg_result_free(&ires);
		} else {
			char *img = NULL;
			size_t ilen = 0;
			int irc = fb_json_get_string_alloc(body, "image", &img, &ilen, 2000U);
			if (irc != 1 || !img ||
			    !(img[0] == '\0' || strncmp(img, "/api/artist-media/", 18) == 0 || strncmp(img, "https://", 8) == 0)) {
				free(img);
				free(body);
				fb_http_set_json(resp, 400, "{\"error\":\"Invalid image\"}");
				return 1;
			}
			const char *ip[2] = { user.id, img };
			hw_app_pg_result ires;
			(void)fb_pg_exec(st->host,
			                 "UPDATE \"user\" SET image = NULLIF($2, ''), \"updatedAt\" = NOW() WHERE id = $1",
			                 2, ip, &ires);
			fb_pg_result_free(&ires);
			free(img);
		}
	}

	/* 2. Load existing public profile so PATCH/PUT preserves unspecified fields. */
	char bio[512] = { 0 };
	char banner[256] = { 0 };
	char banner_color[32] = { 0 };
	char hidden_json[512] = "[]";
	char interests_json[2048] = "[]";
	char links_json[2048] = "[]";
	char crop_json[256] = "null";
	int is_private = 0;

	const char *gp[1] = { user.id };
	hw_app_pg_result gres;
	if (fb_pg_exec(st->host,
	               "SELECT COALESCE(bio, ''), COALESCE(banner_color, ''), COALESCE(private, false), "
	               "COALESCE(banner, ''), COALESCE(to_json(hidden)::text, '[]'), "
	               "COALESCE(interests::text, '[]'), COALESCE(to_json(links)::text, '[]'), "
	               "COALESCE(banner_crop::text, 'null') "
	               "FROM fracital_profiles WHERE user_id = $1 LIMIT 1",
	               1, gp, &gres) == 0 && gres.row_count > 0) {
		snprintf(bio, sizeof(bio), "%s", pg_cell(&gres, 0, 0));
		snprintf(banner_color, sizeof(banner_color), "%s", pg_cell(&gres, 0, 1));
		is_private = parse_pg_bool(pg_cell(&gres, 0, 2));
		snprintf(banner, sizeof(banner), "%s", pg_cell(&gres, 0, 3));
		const char *hj = pg_cell(&gres, 0, 4);
		if (hj[0] == '[') snprintf(hidden_json, sizeof(hidden_json), "%s", hj);
		const char *ij = pg_cell(&gres, 0, 5);
		if (ij[0] == '[') snprintf(interests_json, sizeof(interests_json), "%s", ij);
		const char *lj = pg_cell(&gres, 0, 6);
		if (lj[0] == '[') snprintf(links_json, sizeof(links_json), "%s", lj);
		const char *cj = pg_cell(&gres, 0, 7);
		if (cj[0] == '{') snprintf(crop_json, sizeof(crop_json), "%s", cj);
	}
	fb_pg_result_free(&gres);

	int has_profile_update = 0;
	char new_bio[512] = { 0 };
	if (fb_json_get_string(body, "bio", new_bio, sizeof(new_bio))) {
		trim_inplace(new_bio);
		if (strlen(new_bio) > 300) {
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Bios are up to 300 characters\"}");
			return 1;
		}
		snprintf(bio, sizeof(bio), "%s", new_bio);
		has_profile_update = 1;
	}

	char new_color[32] = { 0 };
	if (fb_json_get_string(body, "bannerColor", new_color, sizeof(new_color))) {
		trim_inplace(new_color);
		if (!is_valid_hex6(new_color)) {
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"bannerColor must be a 6-digit hex color\"}");
			return 1;
		}
		snprintf(banner_color, sizeof(banner_color), "%s", new_color);
		has_profile_update = 1;
	}

	if (fb_json_find_field(body, "private", &fs, &fe)) {
		is_private = fb_json_get_bool(body, "private", is_private);
		has_profile_update = 1;
	}

	char *raw_hidden = NULL;
	size_t rhl = 0;
	int hrc = fb_json_get_raw_alloc(body, "hidden", &raw_hidden, &rhl, 2048U);
	if (hrc == 1 && raw_hidden) {
		char norm_h[512];
		int ok = normalize_hidden_array(raw_hidden, norm_h, sizeof(norm_h));
		free(raw_hidden);
		if (!ok) {
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
			return 1;
		}
		snprintf(hidden_json, sizeof(hidden_json), "%s", norm_h);
		has_profile_update = 1;
	} else if (hrc == -1) {
		free(body);
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}

	char *raw_interests = NULL;
	size_t ril = 0;
	int irc2 = fb_json_get_raw_alloc(body, "interests", &raw_interests, &ril, 4096U);
	if (irc2 == 1 && raw_interests) {
		char norm_i[2048];
		int ok = normalize_interests_array(raw_interests, norm_i, sizeof(norm_i));
		free(raw_interests);
		if (!ok) {
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Add up to 8 interests, 40 characters each\"}");
			return 1;
		}
		snprintf(interests_json, sizeof(interests_json), "%s", norm_i);
		has_profile_update = 1;
	} else if (irc2 == -1) {
		free(body);
		fb_http_set_json(resp, 400, "{\"error\":\"Add up to 8 interests, 40 characters each\"}");
		return 1;
	}

	char *raw_links = NULL;
	size_t rll = 0;
	int lrc = fb_json_get_raw_alloc(body, "links", &raw_links, &rll, 4096U);
	if (lrc == 1 && raw_links) {
		char norm_l[2048];
		int ok = normalize_links_array(raw_links, norm_l, sizeof(norm_l));
		free(raw_links);
		if (!ok) {
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Add up to 6 https links\"}");
			return 1;
		}
		snprintf(links_json, sizeof(links_json), "%s", norm_l);
		has_profile_update = 1;
	} else if (lrc == -1) {
		free(body);
		fb_http_set_json(resp, 400, "{\"error\":\"Add up to 6 https links\"}");
		return 1;
	}

	free(body);

	if (has_profile_update) {
		const char *priv_str = is_private ? "true" : "false";
		const char *up[7] = {
			user.id, bio, banner_color, priv_str,
			hidden_json, interests_json, links_json
		};
		hw_app_pg_result ures;
		if (fb_pg_exec(
			    st->host,
			    "INSERT INTO fracital_profiles (user_id, bio, banner_color, private, hidden, interests, links, updated_at) "
			    "VALUES ($1, $2, $3, $4::boolean, "
			    "  ARRAY(SELECT jsonb_array_elements_text($5::jsonb)), $6::jsonb, "
			    "  ARRAY(SELECT jsonb_array_elements_text($7::jsonb)), NOW()) "
			    "ON CONFLICT (user_id) DO UPDATE SET bio = $2, banner_color = $3, "
			    "private = $4::boolean, hidden = EXCLUDED.hidden, interests = EXCLUDED.interests, "
			    "links = EXCLUDED.links, updated_at = NOW()",
			    7, up, &ures) != 0) {
			fb_pg_result_free(&ures);
			fb_http_set_json(resp, 500, "{\"error\":\"Failed to update profile\"}");
			return 1;
		}
		fb_pg_result_free(&ures);
	}

	fb_strbuf sb;
	sb_init(&sb, 1024);
	sb_append(&sb, "{\"ok\":true,\"bio\":");
	sb_append_json_str(&sb, bio);
	sb_append(&sb, ",\"banner\":");
	sb_append_json_str_or_null(&sb, banner);
	sb_append(&sb, ",\"bannerColor\":");
	sb_append_json_str_or_null(&sb, banner_color);
	sb_append(&sb, ",\"bannerCrop\":");
	sb_append(&sb, crop_json);
	sb_appendf(&sb, ",\"private\":%s,\"hidden\":", is_private ? "true" : "false");
	sb_append(&sb, hidden_json);
	sb_append(&sb, ",\"interests\":");
	sb_append(&sb, interests_json);
	sb_append(&sb, ",\"links\":");
	sb_append(&sb, links_json);
	sb_append_n(&sb, "}", 1);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	sb_free(&sb);
	return 1;
}

/* ---- 5. /api/me/playlists & /api/me/playlists/<id> ---- */

static int handle_me_playlists_list(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;

	const char *p[1] = { user.id };
	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "SELECT p.id, p.name, COUNT(t.track_id) AS count "
	               "FROM fracital_playlists p "
	               "LEFT JOIN fracital_playlist_tracks t ON t.playlist_id = p.id "
	               "WHERE p.user_id = $1 GROUP BY p.id ORDER BY p.updated_at DESC",
	               1, p, &res) != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"playlists\":[]}");
		return 1;
	}

	fb_strbuf sb;
	sb_init(&sb, 512);
	sb_append(&sb, "{\"playlists\":[");
	for (size_t i = 0; i < res.row_count; i++) {
		if (i > 0) sb_append_n(&sb, ",", 1);
		sb_append(&sb, "{\"id\":");
		sb_append_json_str(&sb, pg_cell(&res, i, 0));
		sb_append(&sb, ",\"name\":");
		sb_append_json_str(&sb, pg_cell(&res, i, 1));
		sb_appendf(&sb, ",\"count\":%d,\"artwork\":[]}", atoi(pg_cell(&res, i, 2)));
	}
	sb_append(&sb, "]}");
	fb_pg_result_free(&res);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	sb_free(&sb);
	return 1;
}

static int handle_me_playlists_create(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;

	char body[1024];
	if (req_body_str(req, body, sizeof(body)) != 0 || !body[0]) {
		fb_http_set_json(resp, 400, "{\"error\":\"Give the playlist a name\"}");
		return 1;
	}
	char name[128] = { 0 };
	if (!fb_json_get_string(body, "name", name, sizeof(name))) {
		fb_http_set_json(resp, 400, "{\"error\":\"Give the playlist a name\"}");
		return 1;
	}
	trim_inplace(name);
	if (name[0] == '\0' || strlen(name) > 100) {
		fb_http_set_json(resp, 400, "{\"error\":\"Playlist name must be 1 to 100 characters\"}");
		return 1;
	}

	const char *cp[1] = { user.id };
	hw_app_pg_result cres;
	if (fb_pg_exec(st->host, "SELECT COUNT(*) FROM fracital_playlists WHERE user_id = $1",
	               1, cp, &cres) == 0 && cres.row_count > 0) {
		if (atoi(pg_cell(&cres, 0, 0)) >= 200) {
			fb_pg_result_free(&cres);
			fb_http_set_json(resp, 409, "{\"error\":\"Playlist limit reached\"}");
			return 1;
		}
	}
	fb_pg_result_free(&cres);

	char pid[40];
	if (gen_random_uuid_hex(pid, sizeof(pid)) != 0) {
		fb_http_set_json(resp, 500, "{\"error\":\"RNG failure\"}");
		return 1;
	}

	const char *ip[3] = { pid, user.id, name };
	hw_app_pg_result ires;
	if (fb_pg_exec(st->host,
	               "INSERT INTO fracital_playlists (id, user_id, name) VALUES ($1, $2, $3)",
	               3, ip, &ires) != 0) {
		fb_pg_result_free(&ires);
		fb_http_set_json(resp, 500, "{\"error\":\"Failed to create playlist\"}");
		return 1;
	}
	fb_pg_result_free(&ires);

	fb_strbuf sb;
	sb_init(&sb, 256);
	sb_append(&sb, "{\"playlist\":{\"id\":");
	sb_append_json_str(&sb, pid);
	sb_append(&sb, ",\"name\":");
	sb_append_json_str(&sb, name);
	sb_append(&sb, ",\"count\":0,\"artwork\":[]}}");

	fb_http_set_json(resp, sb.oom ? 500 : 201, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	sb_free(&sb);
	return 1;
}

static int handle_me_playlist_one(fb_mod_state *st, const hw_app_http_req *req,
                                  const char *playlist_id, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;

	if (!is_valid_id_token(playlist_id, 80)) {
		fb_http_set_json(resp, 404, "{\"error\":\"Playlist not found\"}");
		return 1;
	}

	if (strcasecmp(req->method, "DELETE") == 0) {
		const char *dp[2] = { playlist_id, user.id };
		hw_app_pg_result dres;
		if (fb_pg_exec(st->host,
		               "DELETE FROM fracital_playlists WHERE id = $1 AND user_id = $2 RETURNING id",
		               2, dp, &dres) != 0) {
			fb_pg_result_free(&dres);
			fb_http_set_json(resp, 500, "{\"error\":\"Failed to delete playlist\"}");
			return 1;
		}
		int deleted = (dres.row_count > 0);
		fb_pg_result_free(&dres);
		if (!deleted) {
			fb_http_set_json(resp, 404, "{\"error\":\"Playlist not found\"}");
			return 1;
		}
		fb_http_set_json(resp, 200, "{\"ok\":true}");
		return 1;
	}

	if (strcasecmp(req->method, "GET") == 0) {
		const char *op[2] = { playlist_id, user.id };
		hw_app_pg_result ores;
		if (fb_pg_exec(st->host,
		               "SELECT id, name FROM fracital_playlists WHERE id = $1 AND user_id = $2 LIMIT 1",
		               2, op, &ores) != 0 || ores.row_count == 0) {
			fb_pg_result_free(&ores);
			fb_http_set_json(resp, 404, "{\"error\":\"Playlist not found\"}");
			return 1;
		}
		char pname[128];
		snprintf(pname, sizeof(pname), "%s", pg_cell(&ores, 0, 1));
		fb_pg_result_free(&ores);

		const char *tp[1] = { playlist_id };
		hw_app_pg_result tres;
		int trc = fb_pg_exec(st->host,
		                     "SELECT track_id, data::text FROM fracital_playlist_tracks "
		                     "WHERE playlist_id = $1 ORDER BY position LIMIT 500",
		                     1, tp, &tres);

		fb_strbuf sb;
		sb_init(&sb, 512);
		sb_append(&sb, "{\"id\":");
		sb_append_json_str(&sb, playlist_id);
		sb_append(&sb, ",\"name\":");
		sb_append_json_str(&sb, pname);
		sb_append(&sb, ",\"tracks\":[");
		if (trc == 0) {
			for (size_t i = 0; i < tres.row_count; i++) {
				if (i > 0) sb_append_n(&sb, ",", 1);
				const char *raw = pg_cell(&tres, i, 1);
				if (raw[0] == '{') sb_append(&sb, raw);
				else sb_append_json_str(&sb, pg_cell(&tres, i, 0));
			}
		}
		sb_append(&sb, "]}");
		fb_pg_result_free(&tres);

		fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
		sb_free(&sb);
		return 1;
	}

	fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
	return 1;
}

/* ---- 6. /api/me/streaks & /api/me/activity ---- */

static int handle_me_streaks_get(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;

	const char *p[1] = { user.id };
	hw_app_pg_result res;
	int current = 0, best = 0, today_sec = 0;
	char last_day[32] = { 0 };
	if (fb_pg_exec(st->host,
	               "SELECT current, best, today_seconds, COALESCE(last_day::text, '') "
	               "FROM fracital_streaks WHERE user_id = $1 LIMIT 1",
	               1, p, &res) == 0 && res.row_count > 0) {
		current = atoi(pg_cell(&res, 0, 0));
		best = atoi(pg_cell(&res, 0, 1));
		today_sec = atoi(pg_cell(&res, 0, 2));
		snprintf(last_day, sizeof(last_day), "%s", pg_cell(&res, 0, 3));
	}
	fb_pg_result_free(&res);

	int today_min = today_sec / 60;
	int goal_min = 10;
	int active_today = (today_sec >= 600);

	fb_strbuf sb;
	sb_init(&sb, 320);
	sb_appendf(&sb,
	           "{\"current\":%d,\"best\":%d,\"activeToday\":%s,\"todayMinutes\":%d,\"goalMinutes\":%d,"
	           "\"promo\":null,\"todaySeconds\":%d,\"targetSeconds\":600,\"lastDay\":",
	           current, best, active_today ? "true" : "false", today_min, goal_min, today_sec);
	sb_append_json_str_or_null(&sb, last_day);
	sb_append_n(&sb, "}", 1);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	sb_free(&sb);
	return 1;
}

static int handle_me_streaks_post(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;

	const char *p[1] = { user.id };
	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "INSERT INTO fracital_streaks (user_id, current, best, last_day, today, today_seconds, last_ping_at) "
	               "VALUES ($1, 1, 1, CURRENT_DATE, CURRENT_DATE, 60, NOW()) "
	               "ON CONFLICT (user_id) DO UPDATE SET "
	               "today_seconds = CASE WHEN fracital_streaks.today = CURRENT_DATE "
	               "THEN fracital_streaks.today_seconds + 60 ELSE 60 END, "
	               "today = CURRENT_DATE, "
	               "current = CASE WHEN fracital_streaks.last_day = CURRENT_DATE THEN fracital_streaks.current "
	               "ELSE fracital_streaks.current + 1 END, "
	               "best = GREATEST(fracital_streaks.best, "
	               "CASE WHEN fracital_streaks.last_day = CURRENT_DATE THEN fracital_streaks.current "
	               "ELSE fracital_streaks.current + 1 END), "
	               "last_day = CURRENT_DATE, last_ping_at = NOW() "
	               "RETURNING current, best, today_seconds, COALESCE(last_day::text, '')",
	               1, p, &res) != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 500, "{\"error\":\"Failed to record streak check-in\"}");
		return 1;
	}

	int current = (res.row_count > 0) ? atoi(pg_cell(&res, 0, 0)) : 1;
	int best = (res.row_count > 0) ? atoi(pg_cell(&res, 0, 1)) : 1;
	int today_sec = (res.row_count > 0) ? atoi(pg_cell(&res, 0, 2)) : 60;
	char last_day[32] = { 0 };
	if (res.row_count > 0) snprintf(last_day, sizeof(last_day), "%s", pg_cell(&res, 0, 3));
	fb_pg_result_free(&res);

	/* Also mark hourly activity. */
	hw_app_pg_result ares;
	(void)fb_pg_exec(st->host,
	                 "INSERT INTO fracital_activity_hours (user_id, hour) "
	                 "VALUES ($1, date_trunc('hour', NOW())) ON CONFLICT DO NOTHING",
	                 1, p, &ares);
	fb_pg_result_free(&ares);

	fb_strbuf sb;
	sb_init(&sb, 256);
	sb_appendf(&sb, "{\"ok\":true,\"current\":%d,\"best\":%d,\"todaySeconds\":%d,\"lastDay\":",
	           current, best, today_sec);
	sb_append_json_str_or_null(&sb, last_day);
	sb_append_n(&sb, "}", 1);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	sb_free(&sb);
	return 1;
}

static int handle_me_activity(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;

	const char *p[1] = { user.id };
	if (strcasecmp(req->method, "POST") == 0) {
		hw_app_pg_result ares;
		if (fb_pg_exec(st->host,
		               "INSERT INTO fracital_activity_hours (user_id, hour) "
		               "VALUES ($1, date_trunc('hour', NOW())) ON CONFLICT DO NOTHING",
		               1, p, &ares) != 0) {
			fb_pg_result_free(&ares);
			fb_http_set_json(resp, 500, "{\"error\":\"Failed to record activity\"}");
			return 1;
		}
		fb_pg_result_free(&ares);
		fb_http_set_json(resp, 200, "{\"ok\":true}");
		return 1;
	}

	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "SELECT hour::text FROM fracital_activity_hours "
	               "WHERE user_id = $1 ORDER BY hour DESC LIMIT 168",
	               1, p, &res) != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"hours\":[]}");
		return 1;
	}

	fb_strbuf sb;
	sb_init(&sb, 512);
	sb_append(&sb, "{\"hours\":[");
	for (size_t i = 0; i < res.row_count; i++) {
		if (i > 0) sb_append_n(&sb, ",", 1);
		sb_append_json_str(&sb, pg_cell(&res, i, 0));
	}
	sb_append(&sb, "]}");
	fb_pg_result_free(&res);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	sb_free(&sb);
	return 1;
}

/* ---- 7. GET/POST /api/comments ---- */

static int handle_comments_get(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	char kind[16] = "song";
	char name[304] = { 0 };
	char artist[304] = { 0 };
	char target[320] = { 0 };
	char offset_q[16] = { 0 };

	if (fb_query_param(req->query, "kind", kind, sizeof(kind))) {
		if (strcmp(kind, "song") != 0 && strcmp(kind, "album") != 0) {
			fb_http_set_json(resp, 400, "{\"error\":\"Invalid kind\"}");
			return 1;
		}
	}
	int has_target = fb_query_param(req->query, "target", target, sizeof(target));
	if (!has_target || !target[0]) {
		int has_name = fb_query_param(req->query, "name", name, sizeof(name));
		int has_artist = fb_query_param(req->query, "artist", artist, sizeof(artist));
		if (!has_name || !has_artist || !name[0] || !artist[0]) {
			fb_http_set_json(resp, 400, "{\"error\":\"Missing name and artist\"}");
			return 1;
		}
		fb_comment_target_key(name, artist, target, sizeof(target));
	}
	if (!target[0]) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid target\"}");
		return 1;
	}

	int offset = 0;
	if (fb_query_param(req->query, "offset", offset_q, sizeof(offset_q))) {
		int v = atoi(offset_q);
		if (v >= 0 && v <= 10000) offset = v;
	}
	char offset_str[16];
	snprintf(offset_str, sizeof(offset_str), "%d", offset);

	fb_account_user viewer;
	memset(&viewer, 0, sizeof(viewer));
	int signed_in = (fb_accounts_authenticate_req(st->host, req, &viewer, NULL) == 1);
	int is_admin = signed_in && viewer.is_admin;

	const char *p[3] = { kind, target, offset_str };
	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "SELECT c.id, c.body, c.created_at::text, COALESCE(c.edited_at::text, ''), "
	               "c.user_id, u.name, COALESCE(um.username, ''), COALESCE(u.image, '') "
	               "FROM fracital_comments c "
	               "JOIN \"user\" u ON u.id = c.user_id "
	               "LEFT JOIN fracital_user_meta um ON um.user_id = c.user_id "
	               "WHERE c.kind = $1 AND c.target = $2 "
	               "ORDER BY c.id DESC LIMIT 31 OFFSET $3::int",
	               3, p, &res) != 0) {
		fb_pg_result_free(&res);
		char empty_json[160];
		snprintf(empty_json, sizeof(empty_json),
		         "{\"comments\":[],\"more\":false,\"total\":0,\"viewer\":{\"signedIn\":%s,\"isAdmin\":%s}}",
		         signed_in ? "true" : "false", is_admin ? "true" : "false");
		fb_http_set_json(resp, 200, empty_json);
		return 1;
	}

	int has_more = (res.row_count > 30);
	size_t emit_count = has_more ? 30 : res.row_count;

	fb_strbuf sb;
	sb_init(&sb, 1024);
	sb_append(&sb, "{\"comments\":[");
	for (size_t i = 0; i < emit_count; i++) {
		const char *uid = pg_cell(&res, i, 4);
		int mine = (signed_in && strcmp(viewer.id, uid) == 0);
		int can_delete = (mine || is_admin);
		if (i > 0) sb_append_n(&sb, ",", 1);
		sb_appendf(&sb, "{\"id\":%lld,\"body\":", strtoll(pg_cell(&res, i, 0), NULL, 10));
		sb_append_json_str(&sb, pg_cell(&res, i, 1));
		sb_append(&sb, ",\"at\":");
		sb_append_json_str(&sb, pg_cell(&res, i, 2));
		sb_append(&sb, ",\"editedAt\":");
		sb_append_json_str_or_null(&sb, pg_cell(&res, i, 3));
		sb_append(&sb, ",\"user\":{\"id\":");
		sb_append_json_str(&sb, uid);
		sb_append(&sb, ",\"name\":");
		sb_append_json_str(&sb, pg_cell(&res, i, 5));
		sb_append(&sb, ",\"image\":");
		sb_append_json_str_or_null(&sb, pg_cell(&res, i, 7));
		sb_append(&sb, ",\"username\":");
		sb_append_json_str_or_null(&sb, pg_cell(&res, i, 6));
		sb_appendf(&sb,
		           "},\"mine\":%s,\"canDelete\":%s,\"likes\":0,\"liked\":false,\"byArtist\":false,\"followed\":false}",
		           mine ? "true" : "false", can_delete ? "true" : "false");
	}
	sb_appendf(&sb, "],\"more\":%s,\"total\":%zu,\"target\":",
	           has_more ? "true" : "false", emit_count);
	sb_append_json_str(&sb, target);
	sb_appendf(&sb, ",\"viewer\":{\"signedIn\":%s,\"isAdmin\":%s}}",
	           signed_in ? "true" : "false", is_admin ? "true" : "false");
	fb_pg_result_free(&res);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	sb_free(&sb);
	return 1;
}

static int handle_comments_post(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;

	char rate_key[96];
	snprintf(rate_key, sizeof(rate_key), "comment:%s", user.id);
	if (!fb_check_rate_limit(st, rate_key, 6)) {
		fb_http_set_json(resp, 429, "{\"error\":\"You are commenting too fast. Try again in a moment.\"}");
		return 1;
	}

	char raw_body[2048];
	if (req_body_str(req, raw_body, sizeof(raw_body)) != 0 || !raw_body[0]) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request body\"}");
		return 1;
	}

	char kind[16] = "song";
	char name[304] = { 0 };
	char artist[304] = { 0 };
	char text[512] = { 0 };

	(void)fb_json_get_string(raw_body, "kind", kind, sizeof(kind));
	if (strcmp(kind, "song") != 0 && strcmp(kind, "album") != 0) {
		fb_http_set_json(resp, 400, "{\"error\":\"kind must be song or album\"}");
		return 1;
	}
	if (!fb_json_get_string(raw_body, "name", name, sizeof(name)) ||
	    !fb_json_get_string(raw_body, "artist", artist, sizeof(artist)) ||
	    !fb_json_get_string(raw_body, "body", text, sizeof(text))) {
		fb_http_set_json(resp, 400, "{\"error\":\"name, artist, and body are required\"}");
		return 1;
	}
	trim_inplace(name);
	trim_inplace(artist);
	trim_inplace(text);
	if (!name[0] || !artist[0] || !text[0] || strlen(text) > 500) {
		fb_http_set_json(resp, 400, "{\"error\":\"Comments must be 1 to 500 characters\"}");
		return 1;
	}

	char target[320];
	fb_comment_target_key(name, artist, target, sizeof(target));
	if (!target[0]) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid comment target\"}");
		return 1;
	}

	char safe_text[1536];
	fb_html_escape(text, safe_text, sizeof(safe_text));

	const char *p[6] = { kind, target, user.id, safe_text, name, artist };
	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "INSERT INTO fracital_comments (kind, target, user_id, body, title, artist) "
	               "VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
	               6, p, &res) != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 500, "{\"error\":\"Failed to post comment\"}");
		return 1;
	}
	long long cid = (res.row_count > 0) ? strtoll(pg_cell(&res, 0, 0), NULL, 10) : 0;
	fb_pg_result_free(&res);

	char created_at[32];
	format_iso8601(fb_wall_sec(st->host), created_at, sizeof(created_at));

	fb_strbuf sb;
	sb_init(&sb, 512);
	sb_appendf(&sb, "{\"comment\":{\"id\":%lld,\"kind\":", cid);
	sb_append_json_str(&sb, kind);
	sb_append(&sb, ",\"target\":");
	sb_append_json_str(&sb, target);
	sb_append(&sb, ",\"body\":");
	sb_append_json_str(&sb, safe_text);
	sb_append(&sb, ",\"at\":");
	sb_append_json_str(&sb, created_at);
	sb_append(&sb, ",\"editedAt\":null,\"user\":{\"id\":");
	sb_append_json_str(&sb, user.id);
	sb_append(&sb, ",\"name\":");
	sb_append_json_str(&sb, user.name);
	sb_append(&sb, ",\"image\":");
	sb_append_json_str_or_null(&sb, user.image);
	sb_append(&sb, ",\"username\":");
	sb_append_json_str_or_null(&sb, user.username);
	sb_append(&sb, "},\"mine\":true,\"canDelete\":true,\"likes\":0,\"liked\":false,\"byArtist\":false,\"followed\":false}}");

	fb_http_set_json(resp, sb.oom ? 500 : 201, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	sb_free(&sb);
	return 1;
}

/* ---- 8. GET/POST /api/feedback ---- */

static int handle_feedback_get(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user viewer;
	memset(&viewer, 0, sizeof(viewer));
	int signed_in = (fb_accounts_authenticate_req(st->host, req, &viewer, NULL) == 1);
	int is_admin = signed_in && viewer.is_admin;

	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "SELECT r.id, r.req_type, r.category, r.title, r.body, r.status, r.created_at::text "
	               "FROM fracital_feature_requests r "
	               "WHERE r.is_public = true ORDER BY r.created_at DESC LIMIT 100",
	               0, NULL, &res) != 0) {
		fb_pg_result_free(&res);
		char empty_json[128];
		snprintf(empty_json, sizeof(empty_json),
		         "{\"requests\":[],\"viewer\":{\"signedIn\":%s,\"isAdmin\":%s}}",
		         signed_in ? "true" : "false", is_admin ? "true" : "false");
		fb_http_set_json(resp, 200, empty_json);
		return 1;
	}

	fb_strbuf sb;
	sb_init(&sb, 1024);
	sb_append(&sb, "{\"requests\":[");
	for (size_t i = 0; i < res.row_count; i++) {
		if (i > 0) sb_append_n(&sb, ",", 1);
		sb_appendf(&sb, "{\"id\":%lld,\"type\":", strtoll(pg_cell(&res, i, 0), NULL, 10));
		sb_append_json_str(&sb, pg_cell(&res, i, 1));
		sb_append(&sb, ",\"category\":");
		sb_append_json_str(&sb, pg_cell(&res, i, 2));
		sb_append(&sb, ",\"title\":");
		sb_append_json_str(&sb, pg_cell(&res, i, 3));
		sb_append(&sb, ",\"body\":");
		sb_append_json_str(&sb, pg_cell(&res, i, 4));
		sb_append(&sb, ",\"status\":");
		sb_append_json_str(&sb, pg_cell(&res, i, 5));
		sb_append(&sb, ",\"createdAt\":");
		sb_append_json_str(&sb, pg_cell(&res, i, 6));
		sb_append_n(&sb, "}", 1);
	}
	sb_appendf(&sb, "],\"viewer\":{\"signedIn\":%s,\"isAdmin\":%s}}",
	           signed_in ? "true" : "false", is_admin ? "true" : "false");
	fb_pg_result_free(&res);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	sb_free(&sb);
	return 1;
}

static int handle_feedback_post(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;

	char rate_key[96];
	snprintf(rate_key, sizeof(rate_key), "feedback:%s", user.id);
	if (!fb_check_rate_limit(st, rate_key, 4)) {
		fb_http_set_json(resp, 429, "{\"error\":\"Rate limit exceeded for feedback submissions\"}");
		return 1;
	}

	char raw_body[4096];
	if (req_body_str(req, raw_body, sizeof(raw_body)) != 0 || !raw_body[0]) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request body\"}");
		return 1;
	}

	char rtype[32] = "feature";
	char category[64] = "Other";
	char title[160] = { 0 };
	char text[2048] = { 0 };
	char env_str[256] = { 0 };

	(void)fb_json_get_string(raw_body, "type", rtype, sizeof(rtype));
	if (strcmp(rtype, "feature") != 0 && strcmp(rtype, "improvement") != 0 &&
	    strcmp(rtype, "content") != 0 && strcmp(rtype, "bug") != 0) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid feedback type\"}");
		return 1;
	}
	(void)fb_json_get_string(raw_body, "category", category, sizeof(category));
	trim_inplace(category);
	if (!category[0]) snprintf(category, sizeof(category), "Other");

	if (!fb_json_get_string(raw_body, "title", title, sizeof(title)) ||
	    !fb_json_get_string(raw_body, "body", text, sizeof(text))) {
		fb_http_set_json(resp, 400, "{\"error\":\"title and body are required\"}");
		return 1;
	}
	(void)fb_json_get_string(raw_body, "env", env_str, sizeof(env_str));
	trim_inplace(title);
	trim_inplace(text);
	trim_inplace(env_str);

	if (strlen(title) < 3 || strlen(title) > 140) {
		fb_http_set_json(resp, 400, "{\"error\":\"Title must be 3 to 140 characters\"}");
		return 1;
	}
	if (strlen(text) < 5 || strlen(text) > 2000) {
		fb_http_set_json(resp, 400, "{\"error\":\"Body must be 5 to 2000 characters\"}");
		return 1;
	}

	char safe_title[320];
	char safe_text[3072];
	fb_html_escape(title, safe_title, sizeof(safe_title));
	fb_html_escape(text, safe_text, sizeof(safe_text));

	const char *p[6] = { user.id, rtype, category, safe_title, safe_text, env_str };
	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "INSERT INTO fracital_feature_requests (user_id, req_type, category, title, body, env) "
	               "VALUES ($1, $2, $3, $4, $5, NULLIF($6, '')) RETURNING id",
	               6, p, &res) != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 500, "{\"error\":\"Failed to submit feedback\"}");
		return 1;
	}
	long long fid = (res.row_count > 0) ? strtoll(pg_cell(&res, 0, 0), NULL, 10) : 0;
	fb_pg_result_free(&res);

	fb_strbuf sb;
	sb_init(&sb, 512);
	sb_appendf(&sb, "{\"request\":{\"id\":%lld,\"type\":", fid);
	sb_append_json_str(&sb, rtype);
	sb_append(&sb, ",\"category\":");
	sb_append_json_str(&sb, category);
	sb_append(&sb, ",\"title\":");
	sb_append_json_str(&sb, safe_title);
	sb_append(&sb, ",\"body\":");
	sb_append_json_str(&sb, safe_text);
	sb_append(&sb, ",\"status\":\"new\"}}");

	fb_http_set_json(resp, sb.oom ? 500 : 201, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	sb_free(&sb);
	return 1;
}

/* ---- 9. GET /api/me/export ---- */

static int handle_me_export(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;

	char exported_at[32];
	format_iso8601(fb_wall_sec(st->host), exported_at, sizeof(exported_at));

	const char *p[1] = { user.id };
	fb_strbuf sb;
	sb_init(&sb, 2048);
	sb_append(&sb, "{\"exportedAt\":");
	sb_append_json_str(&sb, exported_at);

	/* Account summary (no secrets/hashes/tokens). */
	sb_append(&sb, ",\"account\":{\"id\":");
	sb_append_json_str(&sb, user.id);
	sb_append(&sb, ",\"name\":");
	sb_append_json_str(&sb, user.name);
	sb_append(&sb, ",\"email\":");
	sb_append_json_str(&sb, user.email);
	sb_append(&sb, ",\"username\":");
	sb_append_json_str_or_null(&sb, user.username);
	sb_append(&sb, ",\"role\":");
	sb_append_json_str(&sb, user.role);
	sb_append(&sb, ",\"plan\":");
	sb_append_json_str(&sb, user.plan);
	sb_appendf(&sb, ",\"premium\":%s}", user.premium ? "true" : "false");

	/* Profile. */
	hw_app_pg_result pres;
	sb_append(&sb, ",\"profile\":");
	if (fb_pg_exec(st->host,
	               "SELECT COALESCE(bio, ''), COALESCE(banner_color, ''), COALESCE(private, false) "
	               "FROM fracital_profiles WHERE user_id = $1 LIMIT 1",
	               1, p, &pres) == 0 && pres.row_count > 0) {
		sb_append(&sb, "{\"bio\":");
		sb_append_json_str(&sb, pg_cell(&pres, 0, 0));
		sb_append(&sb, ",\"bannerColor\":");
		sb_append_json_str_or_null(&sb, pg_cell(&pres, 0, 1));
		sb_appendf(&sb, ",\"private\":%s}", parse_pg_bool(pg_cell(&pres, 0, 2)) ? "true" : "false");
	} else {
		sb_append(&sb, "null");
	}
	fb_pg_result_free(&pres);

	/* Playlists. */
	hw_app_pg_result plres;
	sb_append(&sb, ",\"playlists\":[");
	if (fb_pg_exec(st->host,
	               "SELECT id, name, created_at::text FROM fracital_playlists "
	               "WHERE user_id = $1 ORDER BY created_at",
	               1, p, &plres) == 0) {
		for (size_t i = 0; i < plres.row_count; i++) {
			if (i > 0) sb_append_n(&sb, ",", 1);
			sb_append(&sb, "{\"id\":");
			sb_append_json_str(&sb, pg_cell(&plres, i, 0));
			sb_append(&sb, ",\"name\":");
			sb_append_json_str(&sb, pg_cell(&plres, i, 1));
			sb_append(&sb, ",\"createdAt\":");
			sb_append_json_str(&sb, pg_cell(&plres, i, 2));
			sb_append_n(&sb, "}", 1);
		}
	}
	fb_pg_result_free(&plres);
	sb_append_n(&sb, "]", 1);

	/* Streak. */
	hw_app_pg_result sres;
	sb_append(&sb, ",\"streak\":");
	if (fb_pg_exec(st->host,
	               "SELECT current, best, COALESCE(last_day::text, '') "
	               "FROM fracital_streaks WHERE user_id = $1 LIMIT 1",
	               1, p, &sres) == 0 && sres.row_count > 0) {
		sb_appendf(&sb, "{\"current\":%d,\"best\":%d,\"lastDay\":",
		           atoi(pg_cell(&sres, 0, 0)), atoi(pg_cell(&sres, 0, 1)));
		sb_append_json_str_or_null(&sb, pg_cell(&sres, 0, 2));
		sb_append_n(&sb, "}", 1);
	} else {
		sb_append(&sb, "null");
	}
	fb_pg_result_free(&sres);

	/* Comments. */
	hw_app_pg_result cres;
	sb_append(&sb, ",\"comments\":[");
	if (fb_pg_exec(st->host,
	               "SELECT id, kind, target, body, created_at::text FROM fracital_comments "
	               "WHERE user_id = $1 ORDER BY created_at DESC LIMIT 200",
	               1, p, &cres) == 0) {
		for (size_t i = 0; i < cres.row_count; i++) {
			if (i > 0) sb_append_n(&sb, ",", 1);
			sb_appendf(&sb, "{\"id\":%lld,\"kind\":", strtoll(pg_cell(&cres, i, 0), NULL, 10));
			sb_append_json_str(&sb, pg_cell(&cres, i, 1));
			sb_append(&sb, ",\"target\":");
			sb_append_json_str(&sb, pg_cell(&cres, i, 2));
			sb_append(&sb, ",\"body\":");
			sb_append_json_str(&sb, pg_cell(&cres, i, 3));
			sb_append(&sb, ",\"createdAt\":");
			sb_append_json_str(&sb, pg_cell(&cres, i, 4));
			sb_append_n(&sb, "}", 1);
		}
	}
	fb_pg_result_free(&cres);
	sb_append(&sb, "]}");

	fb_http_add_header(resp, "Cache-Control: no-store");
	fb_http_add_header(resp, "Content-Disposition: attachment; filename=\"fracital-account-data.json\"");
	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	sb_free(&sb);
	return 1;
}

/* ---- 10. GET /api/me/billing/status & POST /api/billing/webhook ---- */

static int handle_me_billing_status(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;

	const char *sk = getenv("STRIPE_SECRET_KEY");
	int enabled = (sk && sk[0]) ? 1 : 0;

	const char *p[1] = { user.id };
	hw_app_pg_result res;
	char status[32] = { 0 };
	char plan[32] = { 0 };
	char period_end[64] = { 0 };
	char cancel_at[64] = { 0 };

	if (fb_pg_exec(st->host,
	               "SELECT COALESCE(status, ''), COALESCE(plan, ''), "
	               "COALESCE(current_period_end::text, ''), COALESCE(cancel_at::text, '') "
	               "FROM fracital_billing WHERE user_id = $1 LIMIT 1",
	               1, p, &res) == 0 && res.row_count > 0) {
		snprintf(status, sizeof(status), "%s", pg_cell(&res, 0, 0));
		snprintf(plan, sizeof(plan), "%s", pg_cell(&res, 0, 1));
		snprintf(period_end, sizeof(period_end), "%s", pg_cell(&res, 0, 2));
		snprintf(cancel_at, sizeof(cancel_at), "%s", pg_cell(&res, 0, 3));
	}
	fb_pg_result_free(&res);

	int paid = is_paid_status(status);
	fb_strbuf sb;
	sb_init(&sb, 512);
	sb_appendf(&sb, "{\"enabled\":%s,\"premium\":%s,\"plan\":",
	           enabled ? "true" : "false",
	           (user.premium || paid) ? "true" : "false");
	sb_append_json_str(&sb, paid && plan[0] ? plan : user.plan);
	sb_append(&sb, ",\"subscription\":");
	if (paid) {
		sb_append(&sb, "{\"plan\":");
		sb_append_json_str_or_null(&sb, plan);
		sb_append(&sb, ",\"status\":");
		sb_append_json_str(&sb, status);
		sb_append(&sb, ",\"renewsAt\":");
		sb_append_json_str_or_null(&sb, cancel_at[0] ? NULL : period_end);
		sb_append(&sb, ",\"endsAt\":");
		sb_append_json_str_or_null(&sb, cancel_at);
		sb_append_n(&sb, "}", 1);
	} else {
		sb_append(&sb, "null");
	}
	sb_append_n(&sb, "}", 1);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	sb_free(&sb);
	return 1;
}

static int handle_billing_webhook(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	const char *secret = getenv("STRIPE_WEBHOOK_SECRET");
	if (!secret || !secret[0]) {
		fb_http_set_json(resp, 503, "{\"error\":\"Stripe webhook not configured\"}");
		return 1;
	}

	const char *sig_hdr = fb_http_get_header(req, "Stripe-Signature");
	if (!sig_hdr || !req->body || req->body_len == 0) {
		fb_http_set_json(resp, 400, "{\"error\":\"Missing Stripe signature or payload\"}");
		return 1;
	}

	int vrc = fb_stripe_verify_signature(sig_hdr, (const char *)req->body, req->body_len,
	                                     secret, fb_wall_sec(st->host),
	                                     FB_STRIPE_WEBHOOK_TOLERANCE_SEC);
	if (vrc != 1) {
		fb_http_set_json(resp, 400, "{\"error\":\"Bad signature\"}");
		return 1;
	}

	char payload[8192];
	if (req_body_str(req, payload, sizeof(payload)) != 0) {
		fb_http_set_json(resp, 413, "{\"error\":\"Webhook payload too large\"}");
		return 1;
	}

	char event_type[96] = { 0 };
	char customer_id[96] = { 0 };
	char sub_id[96] = { 0 };
	char status[32] = { 0 };
	char plan[32] = { 0 };
	char user_id[FB_ID_MAX] = { 0 };

	(void)fb_json_get_string(payload, "type", event_type, sizeof(event_type));
	char *data_raw = NULL;
	size_t data_raw_len = 0;
	char *obj_raw = NULL;
	size_t obj_raw_len = 0;
	if (fb_json_get_raw_alloc(payload, "data", &data_raw, &data_raw_len, 8192U) == 1 && data_raw) {
		(void)fb_json_get_raw_alloc(data_raw, "object", &obj_raw, &obj_raw_len, 8192U);
		free(data_raw);
	}
	const char *evt_obj = obj_raw ? obj_raw : payload;

	if (!fb_json_get_string(evt_obj, "customer", customer_id, sizeof(customer_id))) {
		(void)fb_json_get_string(payload, "customer", customer_id, sizeof(customer_id));
	}
	if (!fb_json_get_string(evt_obj, "subscription", sub_id, sizeof(sub_id))) {
		if (obj_raw) {
			(void)fb_json_get_string(obj_raw, "id", sub_id, sizeof(sub_id));
		} else {
			(void)fb_json_get_string(payload, "subscription", sub_id, sizeof(sub_id));
		}
	}
	if (!fb_json_get_string(evt_obj, "status", status, sizeof(status))) {
		(void)fb_json_get_string(payload, "status", status, sizeof(status));
	}
	if (!fb_json_get_string(evt_obj, "plan", plan, sizeof(plan))) {
		(void)fb_json_get_string(payload, "plan", plan, sizeof(plan));
	}
	if (!fb_json_get_string(evt_obj, "user_id", user_id, sizeof(user_id)) &&
	    !fb_json_get_string(evt_obj, "client_reference_id", user_id, sizeof(user_id))) {
		if (!fb_json_get_string(payload, "user_id", user_id, sizeof(user_id))) {
			(void)fb_json_get_string(payload, "client_reference_id", user_id, sizeof(user_id));
		}
	}

	/* Map Stripe event defaults if status was omitted. */
	if (!status[0]) {
		if (strcmp(event_type, "customer.subscription.deleted") == 0) {
			snprintf(status, sizeof(status), "canceled");
		} else if (strcmp(event_type, "checkout.session.completed") == 0 ||
		           strcmp(event_type, "invoice.paid") == 0) {
			snprintf(status, sizeof(status), "active");
		} else if (strcmp(event_type, "invoice.payment_failed") == 0) {
			snprintf(status, sizeof(status), "past_due");
		}
	}

	/* Map Stripe price ID to plan if plan was not explicit. */
	if (!plan[0]) {
		char price_id[96] = { 0 };
		if (fb_json_get_string(evt_obj, "price", price_id, sizeof(price_id)) ||
		    fb_json_get_string(evt_obj, "price_id", price_id, sizeof(price_id)) ||
		    fb_json_get_string(payload, "price", price_id, sizeof(price_id)) ||
		    fb_json_get_string(payload, "price_id", price_id, sizeof(price_id))) {
			const char *p_annual = getenv("STRIPE_PRICE_ANNUAL");
			const char *p_monthly = getenv("STRIPE_PRICE_MONTHLY");
			if (p_annual && p_annual[0] && strcmp(price_id, p_annual) == 0) {
				snprintf(plan, sizeof(plan), "annual");
			} else if (p_monthly && p_monthly[0] && strcmp(price_id, p_monthly) == 0) {
				snprintf(plan, sizeof(plan), "monthly");
			}
		}
	}
	free(obj_raw);

	/* Resolve user_id via fracital_billing.customer_id if not in payload. */
	if (!user_id[0] && customer_id[0]) {
		const char *lp[1] = { customer_id };
		hw_app_pg_result lres;
		if (fb_pg_exec(st->host,
		               "SELECT user_id FROM fracital_billing WHERE customer_id = $1 LIMIT 1",
		               1, lp, &lres) == 0 && lres.row_count > 0) {
			snprintf(user_id, sizeof(user_id), "%s", pg_cell(&lres, 0, 0));
		}
		fb_pg_result_free(&lres);
	}

	int synced = 0;
	if (user_id[0]) {
		const char *cid_val = customer_id[0] ? customer_id : user_id;
		const char *up[5] = { user_id, cid_val, sub_id, status, plan };
		hw_app_pg_result ures;
		if (fb_pg_exec(st->host,
		               "INSERT INTO fracital_billing (user_id, customer_id, subscription_id, status, plan, updated_at) "
		               "VALUES ($1, $2, NULLIF($3, ''), NULLIF($4, ''), NULLIF($5, ''), NOW()) "
		               "ON CONFLICT (user_id) DO UPDATE SET "
		               "subscription_id = COALESCE(NULLIF($3, ''), fracital_billing.subscription_id), "
		               "status = COALESCE(NULLIF($4, ''), fracital_billing.status), "
		               "plan = COALESCE(NULLIF($5, ''), fracital_billing.plan), "
		               "updated_at = NOW()",
		               5, up, &ures) != 0) {
			fb_pg_result_free(&ures);
			fb_http_set_json(resp, 500, "{\"error\":\"Failed to update billing state\"}");
			return 1;
		}
		fb_pg_result_free(&ures);

		if (is_paid_status(status)) {
			const char *mp[1] = { user_id };
			hw_app_pg_result mres;
			(void)fb_pg_exec(st->host,
			                 "INSERT INTO fracital_user_meta (user_id, had_premium) "
			                 "VALUES ($1, true) "
			                 "ON CONFLICT (user_id) DO UPDATE SET had_premium = true",
			                 1, mp, &mres);
			fb_pg_result_free(&mres);
		}

		/* Trigger Discord role sync for updated entitlement. */
		fb_role_sync_cfg rcfg;
		fb_role_sync_cfg_from_env(st->host, &rcfg);
		fb_role_sync_diff diff;
		if (fb_discord_sync_user_roles(st->host, &rcfg, user_id, NULL, &diff) == 0) {
			synced = 1;
		}
	}

	fb_strbuf sb;
	sb_init(&sb, 256);
	sb_appendf(&sb, "{\"received\":true,\"synced\":%s,\"eventType\":", synced ? "true" : "false");
	sb_append_json_str(&sb, event_type);
	sb_append_n(&sb, "}", 1);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	sb_free(&sb);
	return 1;
}

/* ---- 11. GET /api/me/options ---- */

static void extract_url_host(const char *url, char *out, size_t out_sz) {
	out[0] = '\0';
	if (!url || !url[0]) return;
	const char *p = strstr(url, "://");
	p = p ? p + 3 : url;
	size_t n = 0;
	while (p[n] && p[n] != '/' && p[n] != '?' && p[n] != '#' && n + 1 < out_sz) {
		out[n] = p[n];
		n++;
	}
	out[n] = '\0';
}

static void extract_url_origin(const char *url, char *out, size_t out_sz) {
	out[0] = '\0';
	if (!url || !url[0]) return;
	const char *scheme_end = strstr(url, "://");
	if (!scheme_end) return;
	const char *path_start = scheme_end + 3;
	while (*path_start && *path_start != '/' && *path_start != '?' && *path_start != '#') {
		path_start++;
	}
	size_t len = (size_t)(path_start - url);
	if (len >= out_sz) len = out_sz - 1;
	memcpy(out, url, len);
	out[len] = '\0';
}

static int handle_me_options_get(const hw_app_http_req *req, hw_app_http_resp *resp) {
	const char *req_host = fb_http_get_header(req, "x-forwarded-host");
	if (!req_host || !req_host[0]) req_host = fb_http_get_header(req, "host");
	if (!req_host || !req_host[0]) req_host = req->host ? req->host : "";

	const char *base = getenv("BETTER_AUTH_URL");
	char base_host[256];
	extract_url_host(base, base_host, sizeof(base_host));
	int redirect_ok = (!base || !base[0] || strcasecmp(base_host, req_host) == 0);

	/* Advertise third-party providers whose credentials are configured in env. */
	const char *sealed_hdr = fb_http_get_header(req, "x-fracital-seal");
	int sealed = (sealed_hdr && sealed_hdr[0] != '\0');

	char social_json[128] = "[";
	size_t spos = 1;
	static const struct {
		const char *name;
		const char *id_env;
		const char *sec_env;
	} social_defs[] = {
		{ "google",    "GOOGLE_CLIENT_ID",    "GOOGLE_CLIENT_SECRET" },
		{ "discord",   "DISCORD_CLIENT_ID",   "DISCORD_CLIENT_SECRET" },
		{ "github",    "GITHUB_CLIENT_ID",    "GITHUB_CLIENT_SECRET" },
		{ "microsoft", "MICROSOFT_CLIENT_ID", "MICROSOFT_CLIENT_SECRET" },
	};
	int first_social = 1;
	for (size_t i = 0; i < sizeof(social_defs) / sizeof(social_defs[0]); i++) {
		const char *cid = getenv(social_defs[i].id_env);
		const char *csec = getenv(social_defs[i].sec_env);
		if (cid && cid[0] && csec && csec[0]) {
			spos += (size_t)snprintf(social_json + spos, sizeof(social_json) - spos,
			                         "%s\"%s\"", first_social ? "" : ",", social_defs[i].name);
			first_social = 0;
		}
	}
	snprintf(social_json + spos, sizeof(social_json) - spos, "]");

	const char *lf_key = getenv("LASTFM_API_KEY");
	const char *lf_sec = getenv("LASTFM_API_SECRET");
	int has_lastfm = (lf_key && lf_key[0] && lf_sec && lf_sec[0]);

	const char *tb_url = getenv("TERBIUM_AUTH_URL");
	int has_terbium = (tb_url && tb_url[0]);

	char hub_origin[256];
	const char *hub_raw = getenv("SIGNIN_HUB_URL");
	if (!hub_raw || !hub_raw[0]) hub_raw = base;
	extract_url_origin(hub_raw, hub_origin, sizeof(hub_origin));

	char auth_origin[256];
	extract_url_origin(base, auth_origin, sizeof(auth_origin));

	fb_strbuf sb;
	sb_init(&sb, 512);
	sb_appendf(&sb,
	           "{\"social\":%s,\"lastfm\":%s,\"terbium\":%s,\"passkeys\":false,\"mail\":false,\"redirectOk\":%s,\"hub\":",
	           social_json,
	           has_lastfm ? "true" : "false",
	           has_terbium ? "true" : "false",
	           redirect_ok ? "true" : "false");
	if (sealed && hub_origin[0]) {
		sb_append_json_str(&sb, hub_origin);
	} else {
		sb_append(&sb, "null");
	}
	sb_append(&sb, ",\"authHost\":");
	if (sealed && !redirect_ok && auth_origin[0]) {
		sb_append_json_str(&sb, auth_origin);
	} else {
		sb_append(&sb, "null");
	}
	sb_append_n(&sb, "}", 1);

	fb_http_add_header(resp, "Cache-Control: no-store");
	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	sb_free(&sb);
	return 1;
}

/* ---- 12. Binary media (/api/artist-media/<id>, /api/profile-media/<id>) & account data ---- */

static int media_hex_nibble(char c) {
	if (c >= '0' && c <= '9') return c - '0';
	if (c >= 'a' && c <= 'f') return 10 + (c - 'a');
	if (c >= 'A' && c <= 'F') return 10 + (c - 'A');
	return -1;
}

static int handle_media_get(fb_mod_state *st, const char *table_sql,
                            const char *id, int head_only, hw_app_http_resp *resp) {
	if (!is_valid_id_token(id, 64)) {
		fb_http_set_json(resp, 404, "{\"error\":\"Not found\"}");
		return 1;
	}
	const char *p[1] = { id };
	hw_app_pg_result res;
	if (fb_pg_exec(st->host, table_sql, 1, p, &res) != 0 || res.row_count == 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 404, "{\"error\":\"Not found\"}");
		return 1;
	}
	const char *mime = pg_cell(&res, 0, 0);
	const char *hex = pg_cell(&res, 0, 1);
	size_t hex_len = strlen(hex);
	if (!mime[0] || hex_len == 0 || (hex_len & 1U) != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 404, "{\"error\":\"Not found\"}");
		return 1;
	}

	resp->status = 200;
	snprintf(resp->content_type, sizeof(resp->content_type), "%s", mime);
	fb_http_add_header(resp, "Cache-Control: public, max-age=31536000, immutable");
	fb_http_add_header(resp, "Content-Security-Policy: default-src 'none'; sandbox");
	fb_http_add_header(resp, "Access-Control-Allow-Origin: *");

	if (head_only) {
		fb_pg_result_free(&res);
		(void)fb_http_set_body(resp, "", 0);
		return 1;
	}

	size_t bin_len = hex_len / 2;
	uint8_t *bin = malloc(bin_len);
	if (!bin) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 500, "{\"error\":\"Out of memory\"}");
		return 1;
	}
	for (size_t i = 0; i < bin_len; i++) {
		int hi = media_hex_nibble(hex[i * 2]);
		int lo = media_hex_nibble(hex[i * 2 + 1]);
		if (hi < 0 || lo < 0) {
			free(bin);
			fb_pg_result_free(&res);
			fb_http_set_json(resp, 500, "{\"error\":\"Corrupt media\"}");
			return 1;
		}
		bin[i] = (uint8_t)((hi << 4) | lo);
	}
	fb_pg_result_free(&res);

	int rc = fb_http_set_body(resp, bin, bin_len);
	free(bin);
	if (rc != 0) fb_http_set_json(resp, 500, "{\"error\":\"Out of memory\"}");
	return 1;
}

static int handle_me_settings_get(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;

	const char *p[1] = { user.id };
	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "SELECT value, updated_at::text FROM fracital_settings WHERE user_id = $1 LIMIT 1",
	               1, p, &res) != 0 || res.row_count == 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"value\":null}");
		return 1;
	}
	fb_strbuf sb;
	sb_init(&sb, 1024);
	sb_append(&sb, "{\"value\":");
	sb_append_json_str(&sb, pg_cell(&res, 0, 0));
	sb_append(&sb, ",\"updatedAt\":");
	sb_append_json_str(&sb, pg_cell(&res, 0, 1));
	sb_append_n(&sb, "}", 1);
	fb_pg_result_free(&res);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	sb_free(&sb);
	return 1;
}

static int handle_me_settings_put(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	if (!req->body || req->body_len == 0 || req->body_len > 600000) {
		fb_http_set_json(resp, 400, "{\"error\":\"value must be a string under 500KB\"}");
		return 1;
	}
	char *raw = malloc(req->body_len + 1);
	char *val = malloc(req->body_len + 1);
	if (!raw || !val) {
		free(raw);
		free(val);
		fb_http_set_json(resp, 500, "{\"error\":\"Out of memory\"}");
		return 1;
	}
	memcpy(raw, req->body, req->body_len);
	raw[req->body_len] = '\0';
	int ok = fb_json_get_string(raw, "value", val, req->body_len + 1);
	free(raw);
	if (!ok || strlen(val) > 512000) {
		free(val);
		fb_http_set_json(resp, 400, "{\"error\":\"value must be a string under 500KB\"}");
		return 1;
	}
	const char *p[2] = { user.id, val };
	hw_app_pg_result res;
	int rc = fb_pg_exec(st->host,
	                    "INSERT INTO fracital_settings (user_id, value, updated_at) "
	                    "VALUES ($1, $2, NOW()) "
	                    "ON CONFLICT (user_id) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()",
	                    2, p, &res);
	fb_pg_result_free(&res);
	free(val);
	fb_http_set_json(resp, rc == 0 ? 200 : 500, rc == 0 ? "{\"ok\":true}" : "{\"error\":\"Failed to save settings\"}");
	return 1;
}

static int handle_me_saved_get(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;

	const char *p[1] = { user.id };
	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "SELECT kind, data::text FROM fracital_saved_items "
	               "WHERE user_id = $1 ORDER BY created_at DESC LIMIT 2000",
	               1, p, &res) != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"tracks\":[],\"albums\":[]}");
		return 1;
	}
	fb_strbuf tracks, albums;
	sb_init(&tracks, 512);
	sb_init(&albums, 512);
	int ft = 1, fa = 1;
	for (size_t i = 0; i < res.row_count; i++) {
		const char *kind = pg_cell(&res, i, 0);
		const char *data = pg_cell(&res, i, 1);
		if (data[0] != '{') continue;
		if (strcmp(kind, "track") == 0) {
			if (!ft) sb_append_n(&tracks, ",", 1);
			sb_append(&tracks, data);
			ft = 0;
		} else if (strcmp(kind, "album") == 0) {
			if (!fa) sb_append_n(&albums, ",", 1);
			sb_append(&albums, data);
			fa = 0;
		}
	}
	fb_pg_result_free(&res);

	fb_strbuf sb;
	sb_init(&sb, tracks.len + albums.len + 64);
	sb_append(&sb, "{\"tracks\":[");
	sb_append(&sb, tracks.data ? tracks.data : "");
	sb_append(&sb, "],\"albums\":[");
	sb_append(&sb, albums.data ? albums.data : "");
	sb_append(&sb, "]}");
	sb_free(&tracks);
	sb_free(&albums);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	sb_free(&sb);
	return 1;
}

static int handle_me_artists_get(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;

	const char *p[1] = { user.id };
	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "SELECT artist_id, name, COALESCE(picture, '') FROM fracital_saved_artists "
	               "WHERE user_id = $1 ORDER BY created_at DESC LIMIT 500",
	               1, p, &res) != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"artists\":[]}");
		return 1;
	}
	fb_strbuf sb;
	sb_init(&sb, 512);
	sb_append(&sb, "{\"artists\":[");
	for (size_t i = 0; i < res.row_count; i++) {
		if (i > 0) sb_append_n(&sb, ",", 1);
		sb_append(&sb, "{\"id\":");
		sb_append_json_str(&sb, pg_cell(&res, i, 0));
		sb_append(&sb, ",\"name\":");
		sb_append_json_str(&sb, pg_cell(&res, i, 1));
		sb_append(&sb, ",\"picture\":");
		sb_append_json_str(&sb, pg_cell(&res, i, 2));
		sb_append_n(&sb, "}", 1);
	}
	sb_append(&sb, "]}");
	fb_pg_result_free(&res);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	sb_free(&sb);
	return 1;
}

static int handle_me_game_saves_get(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;

	long long quota = user.premium ? 200000000LL : 75000000LL;
	const char *p[1] = { user.id };
	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "SELECT game_key, title, hash, size, updated_at::text FROM fracital_game_saves "
	               "WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 500",
	               1, p, &res) != 0) {
		fb_pg_result_free(&res);
		char empty[160];
		snprintf(empty, sizeof(empty), "{\"saves\":[],\"used\":0,\"quota\":%lld,\"premiumQuota\":200000000}", quota);
		fb_http_set_json(resp, 200, empty);
		return 1;
	}
	long long used = 0;
	fb_strbuf sb;
	sb_init(&sb, 512);
	sb_append(&sb, "{\"saves\":[");
	for (size_t i = 0; i < res.row_count; i++) {
		long long sz = strtoll(pg_cell(&res, i, 3), NULL, 10);
		if (sz > 0) used += sz;
		if (i > 0) sb_append_n(&sb, ",", 1);
		sb_append(&sb, "{\"key\":");
		sb_append_json_str(&sb, pg_cell(&res, i, 0));
		sb_append(&sb, ",\"title\":");
		sb_append_json_str(&sb, pg_cell(&res, i, 1));
		sb_append(&sb, ",\"hash\":");
		sb_append_json_str(&sb, pg_cell(&res, i, 2));
		sb_appendf(&sb, ",\"size\":%lld,\"updatedAt\":", sz);
		sb_append_json_str(&sb, pg_cell(&res, i, 4));
		sb_append_n(&sb, "}", 1);
	}
	sb_appendf(&sb, "],\"used\":%lld,\"quota\":%lld,\"premiumQuota\":200000000}", used, quota);
	fb_pg_result_free(&res);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	sb_free(&sb);
	return 1;
}

static int handle_me_history_backup_get(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;

	int cap = user.premium ? 20000 : 5000;
	char meta_q[16] = { 0 };
	int meta_only = (req->query && fb_query_param(req->query, "meta", meta_q, sizeof(meta_q)) && meta_q[0]);

	const char *p[1] = { user.id };
	hw_app_pg_result res;
	int enabled = 0;
	int count = 0;
	char updated_at[64] = { 0 };
	const char *visits = "[]";
	const char *tombstones = "{\"ids\":[],\"ranges\":[],\"clearedBefore\":0}";

	int qrc = fb_pg_exec(st->host,
	                     "SELECT enabled, COALESCE(jsonb_array_length(visits), 0), "
	                     "COALESCE(updated_at::text, ''), "
	                     "CASE WHEN $2 = '1' THEN '[]' ELSE COALESCE(visits::text, '[]') END, "
	                     "CASE WHEN $2 = '1' THEN '{}' ELSE COALESCE(tombstones::text, '{\"ids\":[],\"ranges\":[],\"clearedBefore\":0}') END "
	                     "FROM fracital_history_backup WHERE user_id = $1 LIMIT 1",
	                     2, (const char *const[]){ user.id, meta_only ? "1" : "0" }, &res);
	(void)p;
	if (qrc == 0 && res.row_count > 0) {
		enabled = parse_pg_bool(pg_cell(&res, 0, 0));
		count = atoi(pg_cell(&res, 0, 1));
		snprintf(updated_at, sizeof(updated_at), "%s", pg_cell(&res, 0, 2));
		const char *v = pg_cell(&res, 0, 3);
		const char *t = pg_cell(&res, 0, 4);
		if (v[0] == '[') visits = v;
		if (t[0] == '{') tombstones = t;
	}

	fb_strbuf sb;
	sb_init(&sb, meta_only ? 256 : strlen(visits) + strlen(tombstones) + 256);
	sb_appendf(&sb, "{\"enabled\":%s,\"cap\":%d,\"premiumCap\":20000,\"count\":%d,\"updatedAt\":",
	           enabled ? "true" : "false", cap, count);
	sb_append_json_str_or_null(&sb, updated_at);
	if (!meta_only) {
		sb_append(&sb, ",\"visits\":");
		sb_append(&sb, visits);
		sb_append(&sb, ",\"tombstones\":");
		sb_append(&sb, tombstones);
	}
	sb_append_n(&sb, "}", 1);
	fb_pg_result_free(&res);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	sb_free(&sb);
	return 1;
}

static int handle_me_promos_get(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	fb_http_set_json(resp, 200, "{\"promos\":[]}");
	return 1;
}

/* ---- Top-level HTTP router ---- */

int fb_api_on_http(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	if (!st || !req || !req->path || !req->method || !resp) return 0;

	int orc = fb_oauth_providers_on_me_http(st, req, resp);
	if (orc != 0) return orc;

	int arc = fb_account_data_on_http(st, req, resp);
	if (arc != 0) return arc;

	const char *path = req->path;
	const char *method = req->method;

	/* /api/announcements */
	if (strcmp(path, "/api/announcements") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_announcements_get(st, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	/* /api/blog & /api/blog/<slug> */
	if (strcmp(path, "/api/blog") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_blog_list(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strncmp(path, "/api/blog/", 10) == 0 && path[10] != '\0') {
		if (strcasecmp(method, "GET") == 0) return handle_blog_get(st, path + 10, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	/* /api/store & /api/store/<id> */
	if (strcmp(path, "/api/store") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_store_list(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strncmp(path, "/api/store/", 11) == 0 && path[11] != '\0') {
		if (strcasecmp(method, "GET") == 0) return handle_store_get(st, path + 11, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	/* /api/artist-media/<id> & /api/profile-media/<id> (avatars, banners, artist images) */
	if (strncmp(path, "/api/artist-media/", 18) == 0 && path[18] != '\0' && strchr(path + 18, '/') == NULL) {
		if (strcasecmp(method, "GET") == 0 || strcasecmp(method, "HEAD") == 0) {
			return handle_media_get(st,
			                        "SELECT mime, encode(bytes, 'hex') FROM artist_media WHERE id = $1 LIMIT 1",
			                        path + 18, strcasecmp(method, "HEAD") == 0, resp);
		}
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strncmp(path, "/api/profile-media/", 19) == 0 && path[19] != '\0' && strchr(path + 19, '/') == NULL) {
		if (strcasecmp(method, "GET") == 0 || strcasecmp(method, "HEAD") == 0) {
			return handle_media_get(st,
			                        "SELECT mime, encode(bytes, 'hex') FROM fracital_profile_media WHERE id = $1 LIMIT 1",
			                        path + 19, strcasecmp(method, "HEAD") == 0, resp);
		}
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	/* /api/profiles/<handle> */
	if (strncmp(path, "/api/profiles/", 14) == 0 && path[14] != '\0' && strchr(path + 14, '/') == NULL) {
		if (strcasecmp(method, "GET") == 0) return handle_profile_public_get(st, req, path + 14, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	/* /api/me/options (public sign-in capability probe) */
	if (strcmp(path, "/api/me/options") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_me_options_get(req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	/* /api/me/profile & /api/me/public-profile */
	if (strcmp(path, "/api/me/profile") == 0 || strcmp(path, "/api/me/public-profile") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_me_profile_get(st, req, resp);
		if (strcasecmp(method, "PATCH") == 0 || strcasecmp(method, "PUT") == 0) {
			return handle_me_profile_patch(st, req, resp);
		}
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	/* /api/me/playlists & /api/me/playlists/<id> */
	if (strcmp(path, "/api/me/playlists") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_me_playlists_list(st, req, resp);
		if (strcasecmp(method, "POST") == 0) return handle_me_playlists_create(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strncmp(path, "/api/me/playlists/", 18) == 0 && path[18] != '\0' && strchr(path + 18, '/') == NULL) {
		return handle_me_playlist_one(st, req, path + 18, resp);
	}

	/* /api/me/streak & /api/me/streaks */
	if (strcmp(path, "/api/me/streak") == 0 || strcmp(path, "/api/me/streaks") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_me_streaks_get(st, req, resp);
		if (strcasecmp(method, "POST") == 0) return handle_me_streaks_post(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	/* /api/me/settings */
	if (strcmp(path, "/api/me/settings") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_me_settings_get(st, req, resp);
		if (strcasecmp(method, "PUT") == 0) return handle_me_settings_put(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	/* /api/me/saved, /api/me/artists, /api/me/game-saves, /api/me/history-backup, /api/me/promos */
	if (strcmp(path, "/api/me/saved") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_me_saved_get(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strcmp(path, "/api/me/artists") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_me_artists_get(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strcmp(path, "/api/me/game-saves") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_me_game_saves_get(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strcmp(path, "/api/me/history-backup") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_me_history_backup_get(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strcmp(path, "/api/me/promos") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_me_promos_get(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	/* /api/me/activity */
	if (strcmp(path, "/api/me/activity") == 0) {
		if (strcasecmp(method, "GET") == 0 || strcasecmp(method, "POST") == 0) {
			return handle_me_activity(st, req, resp);
		}
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	/* /api/comments & /api/me/comments */
	if (strcmp(path, "/api/comments") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_comments_get(st, req, resp);
		if (strcasecmp(method, "POST") == 0) return handle_comments_post(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strcmp(path, "/api/me/comments") == 0) {
		if (strcasecmp(method, "POST") == 0) return handle_comments_post(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	/* /api/feedback & /api/me/feedback */
	if (strcmp(path, "/api/feedback") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_feedback_get(st, req, resp);
		if (strcasecmp(method, "POST") == 0) return handle_feedback_post(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strcmp(path, "/api/me/feedback") == 0) {
		if (strcasecmp(method, "POST") == 0) return handle_feedback_post(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	/* /api/me/export */
	if (strcmp(path, "/api/me/export") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_me_export(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	/* /api/me/billing/status */
	if (strcmp(path, "/api/me/billing/status") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_me_billing_status(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	/* /api/billing/webhook */
	if (strcmp(path, "/api/billing/webhook") == 0) {
		if (strcasecmp(method, "POST") == 0) return handle_billing_webhook(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	return 0;
}

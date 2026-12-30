/*
 * fracital_store.c - Community Web Store routes for Fracital themes & extensions.
 *
 * Implements public catalog browsing/search/detail/install, signed-in author
 * publishing/editing/deleting/liking/reporting, and admin moderation/featured
 * controls matching src/server/store.ts.
 */
#define _POSIX_C_SOURCE 200809L

#include "fracital_api.h"
#include "module_internal.h"

#include <ctype.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <time.h>

#define STORE_MAX_ITEMS_PER_USER 50
#define STORE_MAX_EXTRA_CSS_LEN  4000
#define STORE_MAX_EXT_CSS_LEN    16000
#define STORE_MAX_EXT_JS_LEN     24000
#define STORE_MAX_EXT_MATCHES    20
#define STORE_MAX_EXT_BLOCK_RULES 50
#define STORE_MAX_PATTERN_LEN    160
#define STORE_MAX_TAGS           4
#define STORE_PUBLISH_WINDOW_MS  (10ULL * 60ULL * 1000ULL)
#define STORE_PUBLISH_PER_WINDOW 5
#define STORE_INSTALL_COOLDOWN_MS (60ULL * 1000ULL)
#define STORE_INSTALL_CACHE_MAX  512
#define STORE_PUBLISH_CACHE_MAX  256

/* ---- Dynamic string builder (local to this TU) ---- */

typedef struct st_sb {
	char *data;
	size_t len;
	size_t cap;
	int oom;
} st_sb;

static void st_sb_init(st_sb *sb, size_t init_cap) {
	sb->len = 0;
	sb->cap = init_cap > 64 ? init_cap : 256;
	sb->data = malloc(sb->cap);
	sb->oom = (sb->data == NULL);
	if (sb->data) sb->data[0] = '\0';
}

static void st_sb_free(st_sb *sb) {
	free(sb->data);
	sb->data = NULL;
	sb->len = 0;
	sb->cap = 0;
}

static int st_sb_reserve(st_sb *sb, size_t extra) {
	if (sb->oom) return -1;
	size_t need = sb->len + extra + 1;
	if (need <= sb->cap) return 0;
	size_t ncap = sb->cap ? sb->cap : 256;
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

static void st_sb_append_n(st_sb *sb, const char *s, size_t n) {
	if (!s || n == 0 || st_sb_reserve(sb, n) != 0) return;
	memcpy(sb->data + sb->len, s, n);
	sb->len += n;
	sb->data[sb->len] = '\0';
}

static void st_sb_append(st_sb *sb, const char *s) {
	if (s) st_sb_append_n(sb, s, strlen(s));
}

static void st_sb_appendf(st_sb *sb, const char *fmt, ...) {
	if (sb->oom) return;
	va_list ap;
	va_start(ap, fmt);
	va_list ap2;
	va_copy(ap2, ap);
	int need = vsnprintf(NULL, 0, fmt, ap);
	va_end(ap);
	if (need < 0) {
		va_end(ap2);
		sb->oom = 1;
		return;
	}
	if (st_sb_reserve(sb, (size_t)need) != 0) {
		va_end(ap2);
		return;
	}
	vsnprintf(sb->data + sb->len, (size_t)need + 1, fmt, ap2);
	va_end(ap2);
	sb->len += (size_t)need;
}

static void st_sb_append_json_str(st_sb *sb, const char *s) {
	if (!s) {
		st_sb_append(sb, "\"\"");
		return;
	}
	size_t slen = strlen(s);
	size_t worst = slen * 6 + 3;
	if (st_sb_reserve(sb, worst) != 0) return;
	size_t wrote = fb_json_escape(s, sb->data + sb->len, sb->cap - sb->len);
	sb->data[sb->len + wrote] = '\0';
	/* Shift to wrap in quotes. */
	if (st_sb_reserve(sb, wrote + 2) != 0) return;
	memmove(sb->data + sb->len + 1, sb->data + sb->len, wrote);
	sb->data[sb->len] = '"';
	sb->data[sb->len + 1 + wrote] = '"';
	sb->len += wrote + 2;
	sb->data[sb->len] = '\0';
}

static void st_sb_append_json_str_or_null(st_sb *sb, const char *s) {
	if (!s || !s[0]) {
		st_sb_append(sb, "null");
		return;
	}
	st_sb_append_json_str(sb, s);
}

static const char *st_cell(const hw_app_pg_result *res, size_t r, size_t c) {
	if (!res || r >= res->row_count || c >= res->rows[r].col_count) return "";
	return res->rows[r].cols[c] ? res->rows[r].cols[c] : "";
}

static int st_parse_bool(const char *v) {
	if (!v || !v[0]) return 0;
	return (v[0] == 't' || v[0] == 'T' || strcmp(v, "1") == 0 || strcasecmp(v, "true") == 0);
}

static void st_trim_inplace(char *s) {
	if (!s) return;
	size_t len = strlen(s);
	size_t start = 0;
	while (start < len && isspace((unsigned char)s[start])) start++;
	size_t end = len;
	while (end > start && isspace((unsigned char)s[end - 1])) end--;
	if (start > 0 && end > start) memmove(s, s + start, end - start);
	s[end - start] = '\0';
}

static char *st_alloc_body(const hw_app_http_req *req, size_t max_bytes, hw_app_http_resp *resp) {
	if (!req || !req->body || req->body_len == 0) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return NULL;
	}
	if (req->body_len > max_bytes) {
		fb_http_set_json(resp, 400, "{\"error\":\"Request body too large\"}");
		return NULL;
	}
	char *buf = malloc(req->body_len + 1);
	if (!buf) {
		fb_http_set_json(resp, 500, "{\"error\":\"Out of memory\"}");
		return NULL;
	}
	memcpy(buf, req->body, req->body_len);
	buf[req->body_len] = '\0';
	return buf;
}

static int st_is_valid_token(const char *s, size_t max_len) {
	if (!s || !s[0]) return 0;
	size_t n = strlen(s);
	if (n == 0 || n > max_len) return 0;
	for (size_t i = 0; i < n; i++) {
		unsigned char c = (unsigned char)s[i];
		if (!(isalnum(c) || c == '-' || c == '_' || c == '.')) return 0;
	}
	return 1;
}

static int st_is_valid_slug(const char *s) {
	if (!s) return 0;
	size_t n = strlen(s);
	if (n == 0 || n > 60) return 0;
	if (!(isalnum((unsigned char)s[0]))) return 0;
	if (!(isalnum((unsigned char)s[n - 1]))) return 0;
	for (size_t i = 0; i < n; i++) {
		unsigned char c = (unsigned char)s[i];
		if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-')) return 0;
	}
	return 1;
}

static int st_is_hex6(const char *s, char out[8]) {
	if (!s) return 0;
	size_t len = strlen(s);
	size_t start = 0;
	while (start < len && isspace((unsigned char)s[start])) start++;
	while (len > start && isspace((unsigned char)s[len - 1])) len--;
	if (len - start != 7 || s[start] != '#') return 0;
	out[0] = '#';
	for (size_t i = 1; i < 7; i++) {
		unsigned char c = (unsigned char)s[start + i];
		if (!isxdigit(c)) return 0;
		out[i] = (char)tolower(c);
	}
	out[7] = '\0';
	return 1;
}

static int st_is_version(const char *s) {
	if (!s || !s[0]) return 0;
	int parts = 0;
	const char *p = s;
	while (*p) {
		if (!isdigit((unsigned char)*p)) return 0;
		while (isdigit((unsigned char)*p)) p++;
		parts++;
		if (*p == '.') {
			p++;
			if (!*p) return 0;
		} else if (*p != '\0') {
			return 0;
		}
	}
	return parts == 3;
}

/* ---- Per-worker rate limits & install cooldown ---- */

typedef struct publish_entry {
	char user_id[80];
	uint64_t times[STORE_PUBLISH_PER_WINDOW];
	size_t count;
	uint64_t last_seen;
} publish_entry;

typedef struct install_entry {
	char key[180];
	uint64_t at;
} install_entry;

static pthread_mutex_t g_store_mu = PTHREAD_MUTEX_INITIALIZER;
static publish_entry g_publish_rate[STORE_PUBLISH_CACHE_MAX];
static size_t g_publish_used = 0;
static install_entry g_install_seen[STORE_INSTALL_CACHE_MAX];
static size_t g_install_used = 0;
static size_t g_install_cursor = 0;

static int check_publish_rate_limit(const fb_host_api *host, const char *user_id, int record) {
	uint64_t now = fb_now_ms(host);
	pthread_mutex_lock(&g_store_mu);
	publish_entry *slot = NULL;
	publish_entry *oldest = &g_publish_rate[0];
	for (size_t i = 0; i < g_publish_used; i++) {
		if (strcmp(g_publish_rate[i].user_id, user_id) == 0) {
			slot = &g_publish_rate[i];
			break;
		}
		if (g_publish_rate[i].last_seen < oldest->last_seen) oldest = &g_publish_rate[i];
	}
	if (!slot) {
		if (g_publish_used < STORE_PUBLISH_CACHE_MAX) {
			slot = &g_publish_rate[g_publish_used++];
		} else {
			slot = oldest;
		}
		memset(slot, 0, sizeof(*slot));
		snprintf(slot->user_id, sizeof(slot->user_id), "%s", user_id);
	}

	uint64_t kept[STORE_PUBLISH_PER_WINDOW];
	size_t k = 0;
	for (size_t i = 0; i < slot->count; i++) {
		if (now >= slot->times[i] && (now - slot->times[i]) < STORE_PUBLISH_WINDOW_MS) {
			kept[k++] = slot->times[i];
		}
	}
	for (size_t i = 0; i < k; i++) slot->times[i] = kept[i];
	slot->count = k;
	slot->last_seen = now;

	int allowed = (k < STORE_PUBLISH_PER_WINDOW) ? 1 : 0;
	if (record && allowed) {
		slot->times[slot->count++] = now;
	}
	pthread_mutex_unlock(&g_store_mu);
	return allowed;
}

static int bump_install_cooldown(const fb_host_api *host, const char *key) {
	uint64_t now = fb_now_ms(host);
	pthread_mutex_lock(&g_store_mu);
	for (size_t i = 0; i < g_install_used; i++) {
		if (strcmp(g_install_seen[i].key, key) == 0) {
			if (now >= g_install_seen[i].at && (now - g_install_seen[i].at) < STORE_INSTALL_COOLDOWN_MS) {
				pthread_mutex_unlock(&g_store_mu);
				return 0;
			}
			g_install_seen[i].at = now;
			pthread_mutex_unlock(&g_store_mu);
			return 1;
		}
	}
	size_t idx = (g_install_used < STORE_INSTALL_CACHE_MAX)
	                 ? g_install_used++
	                 : (g_install_cursor++ % STORE_INSTALL_CACHE_MAX);
	snprintf(g_install_seen[idx].key, sizeof(g_install_seen[idx].key), "%s", key);
	g_install_seen[idx].at = now;
	pthread_mutex_unlock(&g_store_mu);
	return 1;
}

/* ---- CSS / JS / tag / pattern validators matching src/server/store.ts ---- */

static int is_ident_char(unsigned char c) {
	return isalnum(c) || c == '_' || c == '-';
}

static int has_ci_word(const char *s, const char *word) {
	size_t wlen = strlen(word);
	for (const char *p = s; *p; p++) {
		if (strncasecmp(p, word, wlen) == 0) {
			int left_ok = (p == s) || !is_ident_char((unsigned char)p[-1]);
			int right_ok = !is_ident_char((unsigned char)p[wlen]);
			if (left_ok && right_ok) return 1;
		}
	}
	return 0;
}

static int has_ci_func_call(const char *s, const char *name) {
	size_t nlen = strlen(name);
	for (const char *p = s; *p; p++) {
		if (strncasecmp(p, name, nlen) == 0) {
			int left_ok = (p == s) || !is_ident_char((unsigned char)p[-1]);
			if (!left_ok) continue;
			const char *q = p + nlen;
			while (*q && isspace((unsigned char)*q)) q++;
			if (*q == '(') return 1;
		}
	}
	return 0;
}

static int has_ci_colon_token(const char *s, const char *name, int require_boundary) {
	size_t nlen = strlen(name);
	for (const char *p = s; *p; p++) {
		if (strncasecmp(p, name, nlen) == 0) {
			if (require_boundary && p != s && is_ident_char((unsigned char)p[-1])) continue;
			const char *q = p + nlen;
			while (*q && isspace((unsigned char)*q)) q++;
			if (*q == ':') return 1;
		}
	}
	return 0;
}

static int has_ci_open_tag(const char *s, const char *tag, int closing) {
	size_t tlen = strlen(tag);
	for (const char *p = s; *p; p++) {
		if (*p != '<') continue;
		const char *q = p + 1;
		if (closing) {
			if (*q != '/') continue;
			q++;
		}
		while (*q && isspace((unsigned char)*q)) q++;
		if (strncasecmp(q, tag, tlen) == 0 && !isalpha((unsigned char)q[tlen])) return 1;
	}
	return 0;
}

static int has_ci_at_import(const char *s) {
	for (const char *p = s; *p; p++) {
		if (*p == '@' && strncasecmp(p + 1, "import", 6) == 0 && !is_ident_char((unsigned char)p[7])) {
			return 1;
		}
	}
	return 0;
}

static const char *validate_css_common(const char *raw, size_t max_len, int allow_url, const char *label) {
	static char err[128];
	size_t n = strlen(raw);
	if (n > max_len) {
		snprintf(err, sizeof(err), "%s must be %zu characters or fewer", label, max_len);
		return err;
	}
	if (has_ci_at_import(raw)) return "@import rules are not allowed";
	if (!allow_url && has_ci_func_call(raw, "url")) return "External url() references are not allowed in store themes";
	if (has_ci_func_call(raw, "expression")) return "Legacy CSS expression() is not allowed";
	if (has_ci_word(raw, "-moz-binding")) return "-moz-binding is not allowed";
	if (has_ci_colon_token(raw, "behavior", 1)) return "behavior rules are not allowed";
	if (has_ci_colon_token(raw, "javascript", 0)) return "javascript: URIs are not allowed";
	if (has_ci_open_tag(raw, "style", 1)) return "Closing style tags are not allowed";
	if (has_ci_open_tag(raw, "script", 0)) return "Script tags are not allowed";
	return NULL;
}

static const char *validate_ext_js(const char *raw) {
	if (strlen(raw) > STORE_MAX_EXT_JS_LEN) return "Extension script must be 24000 characters or fewer";
	if (has_ci_open_tag(raw, "script", 1)) return "Closing script tags are not allowed in extension scripts";
	return NULL;
}

/* Parse a JSON string array field (e.g. "tags":["a","b"]) into dst[max_items].
 * Returns: 1 if field found and is a JSON array, 0 if field not found, -1 if malformed/not array. */
static int parse_json_str_array(const char *json, const char *key,
                                char dst[][STORE_MAX_PATTERN_LEN + 4], size_t max_items, size_t *out_count) {
	*out_count = 0;
	const char *vs = NULL, *ve = NULL;
	if (fb_json_find_field(json, key, &vs, &ve) != 1) return 0;
	while (vs < ve && isspace((unsigned char)*vs)) vs++;
	if (vs >= ve || *vs == 'n') return 0; /* treat null as absent */
	if (*vs != '[') return -1;
	const char *p = vs + 1;
	while (p < ve) {
		while (p < ve && (isspace((unsigned char)*p) || *p == ',')) p++;
		if (p >= ve || *p == ']') break;
		if (*p != '"') return -1;
		p++;
		char tmp[STORE_MAX_PATTERN_LEN + 4];
		size_t k = 0;
		while (p < ve && *p != '"') {
			unsigned char ch = (unsigned char)*p;
			if (ch == '\\' && p + 1 < ve) {
				p++;
				char esc = *p;
				char decoded = esc;
				if (esc == 'n') decoded = '\n';
				else if (esc == 'r') decoded = '\r';
				else if (esc == 't') decoded = '\t';
				if (k + 1 < sizeof(tmp)) tmp[k++] = decoded;
				p++;
			} else {
				if (k + 1 < sizeof(tmp)) tmp[k++] = (char)ch;
				p++;
			}
		}
		if (p >= ve || *p != '"') return -1;
		p++;
		tmp[k] = '\0';
		if (*out_count < max_items) {
			snprintf(dst[*out_count], sizeof(dst[*out_count]), "%s", tmp);
			(*out_count)++;
		}
	}
	return 1;
}

static size_t normalize_tags(char raw[][STORE_MAX_PATTERN_LEN + 4], size_t raw_n,
                             char out[STORE_MAX_TAGS][24]) {
	size_t n = 0;
	for (size_t i = 0; i < raw_n && n < STORE_MAX_TAGS; i++) {
		char clean[32];
		size_t w = 0;
		int prev_dash = 0;
		for (const char *p = raw[i]; *p && w + 1 < sizeof(clean); p++) {
			unsigned char c = (unsigned char)*p;
			if (isalnum(c) || c == '-') {
				char lc = (char)tolower(c);
				if (lc == '-' && (w == 0 || prev_dash)) continue;
				clean[w++] = lc;
				prev_dash = (lc == '-');
			} else if (!isspace(c)) {
				if (w > 0 && !prev_dash) {
					clean[w++] = '-';
					prev_dash = 1;
				}
			} else if (w > 0) {
				if (!prev_dash) {
					clean[w++] = '-';
					prev_dash = 1;
				}
			}
		}
		while (w > 0 && clean[w - 1] == '-') w--;
		clean[w] = '\0';
		if (w < 2 || w > 20 || !isalnum((unsigned char)clean[0])) continue;
		int dup = 0;
		for (size_t j = 0; j < n; j++) {
			if (strcmp(out[j], clean) == 0) {
				dup = 1;
				break;
			}
		}
		if (!dup) {
			snprintf(out[n], 24, "%.23s", clean);
			n++;
		}
	}
	return n;
}

static size_t normalize_patterns(char raw[][STORE_MAX_PATTERN_LEN + 4], size_t raw_n,
                                 char out[][STORE_MAX_PATTERN_LEN + 4], size_t max_out, size_t min_len) {
	size_t n = 0;
	for (size_t i = 0; i < raw_n && n < max_out; i++) {
		char tmp[STORE_MAX_PATTERN_LEN + 4];
		snprintf(tmp, sizeof(tmp), "%s", raw[i]);
		st_trim_inplace(tmp);
		size_t len = strlen(tmp);
		if (len < min_len || len > STORE_MAX_PATTERN_LEN) continue;
		int has_ws = 0;
		for (size_t k = 0; k < len; k++) {
			if (isspace((unsigned char)tmp[k])) {
				has_ws = 1;
				break;
			}
		}
		if (has_ws) continue;
		int dup = 0;
		for (size_t j = 0; j < n; j++) {
			if (strcasecmp(out[j], tmp) == 0) {
				dup = 1;
				break;
			}
		}
		if (!dup) {
			snprintf(out[n], STORE_MAX_PATTERN_LEN + 4, "%s", tmp);
			n++;
		}
	}
	return n;
}

static void format_pg_text_array(char items[][24], size_t n, char *out, size_t out_cap) {
	size_t pos = 0;
	if (out_cap < 3) return;
	out[pos++] = '{';
	for (size_t i = 0; i < n; i++) {
		size_t ilen = strlen(items[i]);
		if (pos + ilen + 4 >= out_cap) break;
		if (i > 0) out[pos++] = ',';
		out[pos++] = '"';
		memcpy(out + pos, items[i], ilen);
		pos += ilen;
		out[pos++] = '"';
	}
	out[pos++] = '}';
	out[pos] = '\0';
}

static void slugify_name(const char *name, char *out, size_t out_cap) {
	size_t w = 0;
	int prev_dash = 0;
	for (const char *p = name; *p && w < 48 && w + 1 < out_cap; p++) {
		unsigned char c = (unsigned char)*p;
		if (isalnum(c)) {
			out[w++] = (char)tolower(c);
			prev_dash = 0;
		} else if (w > 0 && !prev_dash) {
			out[w++] = '-';
			prev_dash = 1;
		}
	}
	while (w > 0 && out[w - 1] == '-') w--;
	out[w] = '\0';
	if (w == 0) snprintf(out, out_cap, "theme");
}

/* ---- Shared item serializer (toPublicItem) ---- */

static void append_store_item_json(st_sb *sb, const hw_app_pg_result *res, size_t r,
                                   const char *viewer_id, int viewer_is_admin, int include_admin_fields) {
	const char *id = st_cell(res, r, 0);
	const char *slug = st_cell(res, r, 1);
	const char *kind = st_cell(res, r, 2);
	const char *status = st_cell(res, r, 3);
	const char *name = st_cell(res, r, 4);
	const char *desc = st_cell(res, r, 5);
	const char *ver = st_cell(res, r, 6);
	const char *bright = st_cell(res, r, 7);
	int featured = st_parse_bool(st_cell(res, r, 8));
	long long installs = strtoll(st_cell(res, r, 9), NULL, 10);
	long long likes = strtoll(st_cell(res, r, 10), NULL, 10);
	const char *uid = st_cell(res, r, 11);
	const char *aname = st_cell(res, r, 12);
	const char *auname = st_cell(res, r, 13);
	const char *created = st_cell(res, r, 14);

	size_t cc = res->rows[r].col_count;
	const char *updated = (cc > 15 && st_cell(res, r, 15)[0]) ? st_cell(res, r, 15) : created;
	const char *aimg = (cc > 16) ? st_cell(res, r, 16) : "";
	const char *tags_json = (cc > 17 && st_cell(res, r, 17)[0] == '[') ? st_cell(res, r, 17) : "[]";
	const char *payload_json = (cc > 18 && st_cell(res, r, 18)[0] == '{') ? st_cell(res, r, 18) : "{}";
	const char *mod_note = (cc > 19) ? st_cell(res, r, 19) : "";
	int liked = (cc > 20) ? st_parse_bool(st_cell(res, r, 20)) : 0;
	long long reports = (cc > 21) ? strtoll(st_cell(res, r, 21), NULL, 10) : 0;

	int mine = (viewer_id && viewer_id[0] && strcmp(viewer_id, uid) == 0);
	int can_manage = (viewer_id && viewer_id[0] && (mine || viewer_is_admin));

	st_sb_append(sb, "{\"id\":");
	st_sb_append_json_str(sb, id);
	st_sb_append(sb, ",\"slug\":");
	st_sb_append_json_str(sb, slug);
	st_sb_append(sb, ",\"kind\":");
	st_sb_append_json_str(sb, kind);
	st_sb_append(sb, ",\"status\":");
	st_sb_append_json_str(sb, status);
	st_sb_append(sb, ",\"name\":");
	st_sb_append_json_str(sb, name);
	st_sb_append(sb, ",\"description\":");
	st_sb_append_json_str(sb, desc);
	st_sb_append(sb, ",\"version\":");
	st_sb_append_json_str(sb, ver);
	st_sb_append(sb, ",\"brightness\":");
	st_sb_append_json_str_or_null(sb, bright);
	st_sb_append(sb, ",\"tags\":");
	st_sb_append(sb, tags_json);
	st_sb_append(sb, ",\"payload\":");
	st_sb_append(sb, payload_json);
	st_sb_appendf(sb, ",\"featured\":%s,\"installs\":%lld,\"likes\":%lld,\"liked\":%s,\"mine\":%s,\"canManage\":%s",
	              featured ? "true" : "false", installs, likes,
	              liked ? "true" : "false",
	              mine ? "true" : "false",
	              can_manage ? "true" : "false");
	if (include_admin_fields) {
		st_sb_append(sb, ",\"moderationNote\":");
		st_sb_append_json_str(sb, mod_note);
		st_sb_appendf(sb, ",\"reports\":%lld", reports);
	} else if (can_manage && mod_note[0]) {
		st_sb_append(sb, ",\"moderationNote\":");
		st_sb_append_json_str(sb, mod_note);
	}
	st_sb_append(sb, ",\"author\":{\"id\":");
	st_sb_append_json_str(sb, uid);
	st_sb_append(sb, ",\"name\":");
	st_sb_append_json_str(sb, aname);
	st_sb_append(sb, ",\"username\":");
	st_sb_append_json_str_or_null(sb, auname);
	st_sb_append(sb, ",\"image\":");
	st_sb_append_json_str_or_null(sb, aimg);
	st_sb_append(sb, "},\"createdAt\":");
	st_sb_append_json_str(sb, created);
	st_sb_append(sb, ",\"updatedAt\":");
	st_sb_append_json_str(sb, updated);
	st_sb_append_n(sb, "}", 1);
}

#define STORE_SELECT_COLS \
	"i.id, i.slug, i.kind, i.status, i.name, i.description, i.version, " \
	"COALESCE(i.brightness, ''), i.featured, i.installs_count, i.likes_count, " \
	"i.user_id, u.name, COALESCE(um.username, ''), i.created_at::text, i.updated_at::text, " \
	"COALESCE(u.image, ''), COALESCE(array_to_json(i.tags)::text, '[]'), " \
	"COALESCE(i.payload::text, '{}'), COALESCE(i.moderation_note, '')"

/* ---- Handlers ---- */

static int require_signed_in(const fb_host_api *host, const hw_app_http_req *req,
                             hw_app_http_resp *resp, fb_account_user *u) {
	int rc = fb_accounts_authenticate_req(host, req, u, NULL);
	if (rc == 1) return 1;
	if (rc == -2) fb_http_set_json(resp, 403, "{\"error\":\"This account has been banned\"}");
	else if (rc == -1) fb_http_set_json(resp, 503, "{\"error\":\"Accounts unavailable\",\"code\":\"accounts_unavailable\"}");
	else fb_http_set_json(resp, 401, "{\"error\":\"Sign in required\"}");
	return 0;
}

static int require_admin_cookie(const fb_host_api *host, const hw_app_http_req *req,
                                hw_app_http_resp *resp, fb_account_user *u) {
	int rc = fb_accounts_authenticate_cookie(host, req, u, NULL);
	if (rc == -1) {
		fb_http_set_json(resp, 503, "{\"error\":\"Accounts unavailable\",\"code\":\"accounts_unavailable\"}");
		return 0;
	}
	if (rc == -2) {
		fb_http_set_json(resp, 403, "{\"error\":\"This account has been banned\"}");
		return 0;
	}
	if (rc != 1) {
		fb_http_set_json(resp, 401, "{\"error\":\"Sign in required\"}");
		return 0;
	}
	if (!fb_accounts_is_admin(u)) {
		fb_http_set_json(resp, 403, "{\"error\":\"Admin access required\"}");
		return 0;
	}
	return 1;
}

static int handle_store_list(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	char kind[32] = "theme";
	char q[96] = { 0 };
	char brightness[16] = { 0 };
	char sort[24] = "popular";
	char featured_q[16] = { 0 };
	char mine_q[16] = { 0 };
	char by_q[128] = { 0 };
	char limit_q[16] = { 0 };
	char offset_q[16] = { 0 };

	if (fb_query_param(req->query, "kind", kind, sizeof(kind)) && kind[0]) {
		if (strcmp(kind, "theme") != 0 && strcmp(kind, "extension") != 0) {
			fb_http_set_json(resp, 400, "{\"error\":\"Invalid query\"}");
			return 1;
		}
	} else {
		snprintf(kind, sizeof(kind), "theme");
	}
	(void)fb_query_param(req->query, "q", q, sizeof(q));
	st_trim_inplace(q);
	if (fb_query_param(req->query, "brightness", brightness, sizeof(brightness)) && brightness[0]) {
		if (strcmp(brightness, "dark") != 0 && strcmp(brightness, "light") != 0) {
			fb_http_set_json(resp, 400, "{\"error\":\"Invalid query\"}");
			return 1;
		}
	}
	if (fb_query_param(req->query, "sort", sort, sizeof(sort)) && sort[0]) {
		if (strcmp(sort, "popular") != 0 && strcmp(sort, "newest") != 0 && strcmp(sort, "liked") != 0) {
			fb_http_set_json(resp, 400, "{\"error\":\"Invalid query\"}");
			return 1;
		}
	} else {
		snprintf(sort, sizeof(sort), "popular");
	}
	(void)fb_query_param(req->query, "featured", featured_q, sizeof(featured_q));
	(void)fb_query_param(req->query, "mine", mine_q, sizeof(mine_q));
	(void)fb_query_param(req->query, "by", by_q, sizeof(by_q));
	st_trim_inplace(by_q);
	const char *by_clean = (by_q[0] == '@') ? by_q + 1 : by_q;

	int limit = 24;
	if (fb_query_param(req->query, "limit", limit_q, sizeof(limit_q)) && limit_q[0]) {
		int v = atoi(limit_q);
		if (v < 1 || v > 48) {
			fb_http_set_json(resp, 400, "{\"error\":\"Invalid query\"}");
			return 1;
		}
		limit = v;
	}
	int offset = 0;
	if (fb_query_param(req->query, "offset", offset_q, sizeof(offset_q)) && offset_q[0]) {
		int v = atoi(offset_q);
		if (v < 0 || v > 5000) {
			fb_http_set_json(resp, 400, "{\"error\":\"Invalid query\"}");
			return 1;
		}
		offset = v;
	}

	fb_account_user viewer;
	memset(&viewer, 0, sizeof(viewer));
	int has_viewer = (fb_accounts_authenticate_req(st->host, req, &viewer, NULL) == 1);
	const char *viewer_id = has_viewer ? viewer.id : "";
	int viewer_is_admin = has_viewer ? fb_accounts_is_admin(&viewer) : 0;

	int want_mine = (strcmp(mine_q, "1") == 0 || strcmp(mine_q, "true") == 0) && has_viewer;
	int want_featured = (strcmp(featured_q, "1") == 0 || strcmp(featured_q, "true") == 0);

	const char *params[8];
	int np = 0;
	st_sb where;
	st_sb_init(&where, 256);
	params[np++] = kind;
	st_sb_append(&where, "i.kind = $1");

	if (want_mine) {
		params[np++] = viewer_id;
		st_sb_appendf(&where, " AND i.user_id = $%d AND i.status <> 'removed'", np);
	} else {
		st_sb_append(&where, " AND i.status = 'published'");
	}
	if (brightness[0]) {
		params[np++] = brightness;
		st_sb_appendf(&where, " AND i.brightness = $%d", np);
	}
	if (want_featured) {
		st_sb_append(&where, " AND i.featured = true");
	}
	if (by_clean[0]) {
		params[np++] = by_clean;
		st_sb_appendf(&where, " AND (lower(COALESCE(um.username, '')) = lower($%d) OR i.user_id = $%d)", np, np);
	}
	char q_like[100];
	if (q[0]) {
		char qlow[96];
		size_t qi = 0;
		for (; q[qi] && qi + 1 < sizeof(qlow); qi++) qlow[qi] = (char)tolower((unsigned char)q[qi]);
		qlow[qi] = '\0';
		snprintf(q_like, sizeof(q_like), "%%%s%%", qlow);
		params[np++] = q_like;
		st_sb_appendf(&where,
		              " AND (lower(i.name) LIKE $%d OR lower(i.description) LIKE $%d "
		              "OR lower(u.name) LIKE $%d OR lower(COALESCE(um.username, '')) LIKE $%d "
		              "OR EXISTS (SELECT 1 FROM unnest(i.tags) t WHERE t LIKE $%d))",
		              np, np, np, np, np);
	}

	st_sb count_sql;
	st_sb_init(&count_sql, 384);
	st_sb_append(&count_sql,
	             "SELECT COUNT(*) AS total FROM fracital_store_items i "
	             "JOIN \"user\" u ON u.id = i.user_id "
	             "LEFT JOIN fracital_user_meta um ON um.user_id = i.user_id "
	             "WHERE ");
	st_sb_append(&count_sql, where.data ? where.data : "true");

	long long total = -1;
	hw_app_pg_result cres;
	if (!count_sql.oom && fb_pg_exec(st->host, count_sql.data, np, params, &cres) == 0 && cres.row_count > 0) {
		total = strtoll(st_cell(&cres, 0, 0), NULL, 10);
	}
	fb_pg_result_free(&cres);
	st_sb_free(&count_sql);

	const char *order_sql = "i.featured DESC, i.installs_count DESC, i.likes_count DESC, i.created_at DESC";
	if (strcmp(sort, "newest") == 0) order_sql = "i.created_at DESC";
	else if (strcmp(sort, "liked") == 0) order_sql = "i.likes_count DESC, i.installs_count DESC, i.created_at DESC";

	char limit_str[16], offset_str[16];
	snprintf(limit_str, sizeof(limit_str), "%d", limit);
	snprintf(offset_str, sizeof(offset_str), "%d", offset);

	int vp = np + 1;
	int lp = np + 2;
	int op = np + 3;
	params[np++] = viewer_id;
	params[np++] = limit_str;
	params[np++] = offset_str;

	st_sb list_sql;
	st_sb_init(&list_sql, 768);
	st_sb_appendf(&list_sql,
	              "SELECT " STORE_SELECT_COLS ", "
	              "EXISTS (SELECT 1 FROM fracital_store_likes l WHERE l.item_id = i.id AND l.user_id = $%d::text) AS liked "
	              "FROM fracital_store_items i "
	              "JOIN \"user\" u ON u.id = i.user_id "
	              "LEFT JOIN fracital_user_meta um ON um.user_id = i.user_id "
	              "WHERE %s ORDER BY %s LIMIT $%d::int OFFSET $%d::int",
	              vp, where.data ? where.data : "true", order_sql, lp, op);
	st_sb_free(&where);

	hw_app_pg_result res;
	if (list_sql.oom || fb_pg_exec(st->host, list_sql.data, np, params, &res) != 0) {
		st_sb_free(&list_sql);
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"items\":[],\"total\":0,\"available\":true}");
		return 1;
	}
	st_sb_free(&list_sql);

	if (total < 0) total = (long long)res.row_count;

	st_sb sb;
	st_sb_init(&sb, 1024);
	st_sb_append(&sb, "{\"items\":[");
	for (size_t i = 0; i < res.row_count; i++) {
		if (i > 0) st_sb_append_n(&sb, ",", 1);
		append_store_item_json(&sb, &res, i, viewer_id, viewer_is_admin, 0);
	}
	st_sb_appendf(&sb, "],\"total\":%lld,\"available\":true}", total);
	fb_pg_result_free(&res);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	st_sb_free(&sb);
	return 1;
}

static int handle_store_get(fb_mod_state *st, const hw_app_http_req *req,
                              const char *raw_slug, hw_app_http_resp *resp) {
	if (!st_is_valid_token(raw_slug, 80)) {
		fb_http_set_json(resp, 404, "{\"error\":\"Not found\"}");
		return 1;
	}
	char slug[80];
	size_t slen = strlen(raw_slug);
	for (size_t i = 0; i < slen; i++) slug[i] = (char)tolower((unsigned char)raw_slug[i]);
	slug[slen] = '\0';

	fb_account_user viewer;
	memset(&viewer, 0, sizeof(viewer));
	int has_viewer = (fb_accounts_authenticate_req(st->host, req, &viewer, NULL) == 1);
	const char *viewer_id = has_viewer ? viewer.id : "";
	int viewer_is_admin = has_viewer ? fb_accounts_is_admin(&viewer) : 0;

	const char *p[2] = { slug, viewer_id };
	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "SELECT " STORE_SELECT_COLS ", "
	               "EXISTS (SELECT 1 FROM fracital_store_likes l WHERE l.item_id = i.id AND l.user_id = $2::text) AS liked "
	               "FROM fracital_store_items i "
	               "JOIN \"user\" u ON u.id = i.user_id "
	               "LEFT JOIN fracital_user_meta um ON um.user_id = i.user_id "
	               "WHERE (i.id = $1 OR lower(i.slug) = lower($1)) LIMIT 1",
	               2, p, &res) != 0 || res.row_count == 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 404, "{\"error\":\"Not found\"}");
		return 1;
	}

	const char *status = st_cell(&res, 0, 3);
	const char *uid = st_cell(&res, 0, 11);
	if (strcmp(status, "published") != 0 && !(has_viewer && (strcmp(uid, viewer_id) == 0 || viewer_is_admin))) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 404, "{\"error\":\"Not found\"}");
		return 1;
	}

	st_sb sb;
	st_sb_init(&sb, 1024);
	st_sb_append(&sb, "{\"item\":");
	append_store_item_json(&sb, &res, 0, viewer_id, viewer_is_admin, 0);
	st_sb_append_n(&sb, "}", 1);
	fb_pg_result_free(&res);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	st_sb_free(&sb);
	return 1;
}

static int handle_store_install_post(fb_mod_state *st, const hw_app_http_req *req,
                                     const char *raw_slug, hw_app_http_resp *resp) {
	char slug[80];
	size_t slen = strlen(raw_slug);
	if (slen == 0 || slen > 60) {
		fb_http_set_json(resp, 404, "{\"error\":\"Not found\"}");
		return 1;
	}
	for (size_t i = 0; i < slen; i++) slug[i] = (char)tolower((unsigned char)raw_slug[i]);
	slug[slen] = '\0';
	if (!st_is_valid_slug(slug)) {
		fb_http_set_json(resp, 404, "{\"error\":\"Not found\"}");
		return 1;
	}

	fb_account_user viewer;
	memset(&viewer, 0, sizeof(viewer));
	int has_viewer = (fb_accounts_authenticate_req(st->host, req, &viewer, NULL) == 1);
	const char *ident = has_viewer ? viewer.id : fb_http_get_header(req, "CF-Connecting-IP");
	if (!ident || !ident[0]) ident = fb_http_get_header(req, "X-Real-IP");
	if (!ident || !ident[0]) ident = fb_http_get_header(req, "X-Forwarded-For");
	if (!ident || !ident[0]) ident = "anon";

	char key[180];
	snprintf(key, sizeof(key), "%.60s|%.80s", slug, ident);
	int should_count = bump_install_cooldown(st->host, key);

	const char *p[1] = { slug };
	hw_app_pg_result res;
	const char *sql = should_count
		? "UPDATE fracital_store_items i SET installs_count = installs_count + 1 "
		  "FROM \"user\" u "
		  "WHERE (i.slug = $1 OR i.id = $1) AND i.status = 'published' AND u.id = i.user_id "
		  "RETURNING i.id, i.installs_count, i.payload::text, i.name, i.description, "
		  "i.version, COALESCE(i.brightness, ''), u.name"
		: "SELECT i.id, i.installs_count, i.payload::text, i.name, i.description, "
		  "i.version, COALESCE(i.brightness, ''), u.name "
		  "FROM fracital_store_items i JOIN \"user\" u ON u.id = i.user_id "
		  "WHERE (i.slug = $1 OR i.id = $1) AND i.status = 'published' LIMIT 1";

	if (fb_pg_exec(st->host, sql, 1, p, &res) != 0 || res.row_count == 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 404, "{\"error\":\"Not found\"}");
		return 1;
	}

	const char *payload = st_cell(&res, 0, 2);
	if (payload[0] != '{') payload = "{}";
	st_sb sb;
	st_sb_init(&sb, strlen(payload) + 384);
	st_sb_append(&sb, "{\"id\":");
	st_sb_append_json_str(&sb, st_cell(&res, 0, 0));
	st_sb_appendf(&sb, ",\"installs\":%lld,\"name\":", strtoll(st_cell(&res, 0, 1), NULL, 10));
	st_sb_append_json_str(&sb, st_cell(&res, 0, 3));
	st_sb_append(&sb, ",\"description\":");
	st_sb_append_json_str(&sb, st_cell(&res, 0, 4));
	st_sb_append(&sb, ",\"version\":");
	st_sb_append_json_str(&sb, st_cell(&res, 0, 5));
	st_sb_append(&sb, ",\"brightness\":");
	st_sb_append_json_str_or_null(&sb, st_cell(&res, 0, 6));
	st_sb_append(&sb, ",\"author\":");
	st_sb_append_json_str(&sb, st_cell(&res, 0, 7));
	st_sb_append(&sb, ",\"payload\":");
	st_sb_append(&sb, payload);
	st_sb_append_n(&sb, "}", 1);
	fb_pg_result_free(&res);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	st_sb_free(&sb);
	return 1;
}

static int parse_and_build_theme_palette(const char *palette_json, st_sb *out_pal,
                                         char brightness_out[8], const char **err_out) {
	static const char *const k_hex_keys[] = {
		"primary", "secondary", "tertiary", "quaternary",
		"accent", "logoPrimary", "logoSecondary", "textPrimary"
	};
	char bright[16] = { 0 };
	if (fb_json_get_string(palette_json, "brightness", bright, sizeof(bright)) != 1 ||
	    (strcmp(bright, "dark") != 0 && strcmp(bright, "light") != 0)) {
		*err_out = "Invalid theme palette brightness";
		return -1;
	}
	snprintf(brightness_out, 8, "%s", strcmp(bright, "dark") == 0 ? "dark" : "light");

	st_sb_append_n(out_pal, "{", 1);
	for (size_t i = 0; i < 8; i++) {
		char raw_hex[32] = { 0 };
		char clean_hex[8] = { 0 };
		if (fb_json_get_string(palette_json, k_hex_keys[i], raw_hex, sizeof(raw_hex)) != 1 ||
		    !st_is_hex6(raw_hex, clean_hex)) {
			*err_out = "Expected a 6-digit hex color";
			return -1;
		}
		if (i > 0) st_sb_append_n(out_pal, ",", 1);
		st_sb_appendf(out_pal, "\"%s\":\"%s\"", k_hex_keys[i], clean_hex);
	}
	st_sb_appendf(out_pal, ",\"brightness\":\"%s\"}", brightness_out);
	return 0;
}

static void append_str_array_json(st_sb *sb, char arr[][STORE_MAX_PATTERN_LEN + 4], size_t n) {
	st_sb_append_n(sb, "[", 1);
	for (size_t i = 0; i < n; i++) {
		if (i > 0) st_sb_append_n(sb, ",", 1);
		st_sb_append_json_str(sb, arr[i]);
	}
	st_sb_append_n(sb, "]", 1);
}

static int handle_me_store_post(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_signed_in(st->host, req, resp, &user)) return 1;

	char *body = st_alloc_body(req, 96 * 1024U, resp);
	if (!body) return 1;

	if (!check_publish_rate_limit(st->host, user.id, 0)) {
		free(body);
		fb_http_set_json(resp, 429,
		                 "{\"error\":\"You're publishing too fast — wait a few minutes and try again.\"}");
		return 1;
	}

	const char *cp[1] = { user.id };
	hw_app_pg_result cres;
	int existing_count = 0;
	if (fb_pg_exec(st->host,
	               "SELECT COUNT(*) FROM fracital_store_items WHERE user_id = $1 AND status <> 'removed'",
	               1, cp, &cres) == 0 && cres.row_count > 0) {
		existing_count = atoi(st_cell(&cres, 0, 0));
	}
	fb_pg_result_free(&cres);
	if (existing_count >= STORE_MAX_ITEMS_PER_USER) {
		free(body);
		fb_http_set_json(resp, 409, "{\"error\":\"You can publish up to 50 store items.\"}");
		return 1;
	}

	char kind[24] = "theme";
	(void)fb_json_get_string(body, "kind", kind, sizeof(kind));
	int is_ext = (strcmp(kind, "extension") == 0);
	if (!is_ext && strcmp(kind, "theme") != 0 && kind[0] != '\0') {
		free(body);
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid kind\"}");
		return 1;
	}

	char name[64] = { 0 };
	char desc[200] = { 0 };
	char version[24] = "1.0.0";
	if (fb_json_get_string(body, "name", name, sizeof(name)) != 1) {
		free(body);
		fb_http_set_json(resp, 400, "{\"error\":\"Name must be at least 2 characters\"}");
		return 1;
	}
	st_trim_inplace(name);
	if (strlen(name) < 2 || strlen(name) > 40) {
		free(body);
		fb_http_set_json(resp, 400,
		                 "{\"error\":\"Name must be between 2 and 40 characters\"}");
		return 1;
	}
	if (fb_json_get_string(body, "description", desc, sizeof(desc)) == 1) {
		st_trim_inplace(desc);
		if (strlen(desc) > 160) {
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Description must be 160 characters or fewer\"}");
			return 1;
		}
	}
	if (fb_json_get_string(body, "version", version, sizeof(version)) == 1) {
		st_trim_inplace(version);
		if (!st_is_version(version)) {
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Version must look like 1.0.0\"}");
			return 1;
		}
	} else {
		snprintf(version, sizeof(version), "1.0.0");
	}

	char raw_tags[8][STORE_MAX_PATTERN_LEN + 4];
	char norm_tags[STORE_MAX_TAGS][24];
	size_t raw_tags_n = 0;
	int trc = parse_json_str_array(body, "tags", raw_tags, 8, &raw_tags_n);
	if (trc == -1) {
		free(body);
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid tags\"}");
		return 1;
	}
	size_t norm_tags_n = normalize_tags(raw_tags, raw_tags_n, norm_tags);
	char pg_tags[160];
	format_pg_text_array(norm_tags, norm_tags_n, pg_tags, sizeof(pg_tags));

	int is_admin = fb_accounts_is_admin(&user);
	const char *status = "published";
	char brightness[8] = "";
	st_sb payload_sb;
	st_sb_init(&payload_sb, 1024);

	if (is_ext) {
		char raw_matches[STORE_MAX_EXT_MATCHES][STORE_MAX_PATTERN_LEN + 4];
		char matches[STORE_MAX_EXT_MATCHES][STORE_MAX_PATTERN_LEN + 4];
		size_t rm_n = 0;
		if (parse_json_str_array(body, "matches", raw_matches, STORE_MAX_EXT_MATCHES, &rm_n) != 1 || rm_n == 0) {
			st_sb_free(&payload_sb);
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Add at least one target site (or * for all sites)\"}");
			return 1;
		}
		size_t m_n = normalize_patterns(raw_matches, rm_n, matches, STORE_MAX_EXT_MATCHES, 1);
		if (m_n == 0) {
			st_sb_free(&payload_sb);
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Add at least one valid target site (e.g. * or youtube.com)\"}");
			return 1;
		}

		char raw_blocks[STORE_MAX_EXT_BLOCK_RULES][STORE_MAX_PATTERN_LEN + 4];
		char blocks[STORE_MAX_EXT_BLOCK_RULES][STORE_MAX_PATTERN_LEN + 4];
		size_t rb_n = 0;
		int brc = parse_json_str_array(body, "blockRules", raw_blocks, STORE_MAX_EXT_BLOCK_RULES, &rb_n);
		if (brc == -1) {
			st_sb_free(&payload_sb);
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Invalid blockRules\"}");
			return 1;
		}
		size_t b_n = normalize_patterns(raw_blocks, rb_n, blocks, STORE_MAX_EXT_BLOCK_RULES, 3);

		char *css = NULL;
		size_t css_len = 0;
		int has_css = fb_json_get_string_alloc(body, "css", &css, &css_len, STORE_MAX_EXT_CSS_LEN + 64);
		if (has_css == 1 && css) {
			st_trim_inplace(css);
			const char *cerr = validate_css_common(css, STORE_MAX_EXT_CSS_LEN, 1, "Extension CSS");
			if (cerr) {
				char msg[200];
				snprintf(msg, sizeof(msg), "{\"error\":\"%s\"}", cerr);
				free(css);
				st_sb_free(&payload_sb);
				free(body);
				fb_http_set_json(resp, 400, msg);
				return 1;
			}
		}

		char *js = NULL;
		size_t js_len = 0;
		int has_js = fb_json_get_string_alloc(body, "js", &js, &js_len, STORE_MAX_EXT_JS_LEN + 64);
		if (has_js == 1 && js) {
			st_trim_inplace(js);
			const char *jerr = validate_ext_js(js);
			if (jerr) {
				char msg[200];
				snprintf(msg, sizeof(msg), "{\"error\":\"%s\"}", jerr);
				free(css);
				free(js);
				st_sb_free(&payload_sb);
				free(body);
				fb_http_set_json(resp, 400, msg);
				return 1;
			}
		}

		if ((!css || !css[0]) && (!js || !js[0]) && b_n == 0) {
			free(css);
			free(js);
			st_sb_free(&payload_sb);
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Add custom CSS, a userscript, or at least one URL block rule\"}");
			return 1;
		}

		char run_at[24] = "document-end";
		if (fb_json_get_string(body, "runAt", run_at, sizeof(run_at)) == 1) {
			if (strcmp(run_at, "document-start") != 0 && strcmp(run_at, "document-end") != 0) {
				free(css);
				free(js);
				st_sb_free(&payload_sb);
				free(body);
				fb_http_set_json(resp, 400, "{\"error\":\"Invalid runAt\"}");
				return 1;
			}
		}

		char accent_raw[32] = "#fb74fe";
		char accent_clean[8] = "#fb74fe";
		if (fb_json_get_string(body, "accentColor", accent_raw, sizeof(accent_raw)) == 1) {
			if (!st_is_hex6(accent_raw, accent_clean)) {
				free(css);
				free(js);
				st_sb_free(&payload_sb);
				free(body);
				fb_http_set_json(resp, 400, "{\"error\":\"Expected a 6-digit hex color\"}");
				return 1;
			}
		}

		st_sb_append(&payload_sb, "{\"matches\":");
		append_str_array_json(&payload_sb, matches, m_n);
		st_sb_appendf(&payload_sb, ",\"runAt\":\"%s\",\"accentColor\":\"%s\"", run_at, accent_clean);
		if (css && css[0]) {
			st_sb_append(&payload_sb, ",\"css\":");
			st_sb_append_json_str(&payload_sb, css);
		}
		if (js && js[0]) {
			st_sb_append(&payload_sb, ",\"js\":");
			st_sb_append_json_str(&payload_sb, js);
		}
		if (b_n > 0) {
			st_sb_append(&payload_sb, ",\"blockRules\":");
			append_str_array_json(&payload_sb, blocks, b_n);
		}
		st_sb_append_n(&payload_sb, "}", 1);
		free(css);
		free(js);

		status = is_admin ? "published" : "pending";
	} else {
		char *pal_raw = NULL;
		size_t pal_len = 0;
		if (fb_json_get_raw_alloc(body, "palette", &pal_raw, &pal_len, 4096) != 1 || !pal_raw) {
			st_sb_free(&payload_sb);
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Invalid theme payload\"}");
			return 1;
		}
		st_sb pal_sb;
		st_sb_init(&pal_sb, 512);
		const char *perr = NULL;
		if (parse_and_build_theme_palette(pal_raw, &pal_sb, brightness, &perr) != 0) {
			char msg[160];
			snprintf(msg, sizeof(msg), "{\"error\":\"%s\"}", perr ? perr : "Invalid palette");
			free(pal_raw);
			st_sb_free(&pal_sb);
			st_sb_free(&payload_sb);
			free(body);
			fb_http_set_json(resp, 400, msg);
			return 1;
		}
		free(pal_raw);

		char *extra_css = NULL;
		size_t extra_len = 0;
		int has_ec = fb_json_get_string_alloc(body, "extraCss", &extra_css, &extra_len, STORE_MAX_EXTRA_CSS_LEN + 64);
		if (has_ec == 1 && extra_css) {
			st_trim_inplace(extra_css);
			const char *cerr = validate_css_common(extra_css, STORE_MAX_EXTRA_CSS_LEN, 0, "Extra CSS");
			if (cerr) {
				char msg[200];
				snprintf(msg, sizeof(msg), "{\"error\":\"%s\"}", cerr);
				free(extra_css);
				st_sb_free(&pal_sb);
				st_sb_free(&payload_sb);
				free(body);
				fb_http_set_json(resp, 400, msg);
				return 1;
			}
		}

		st_sb_append(&payload_sb, "{\"palette\":");
		st_sb_append(&payload_sb, pal_sb.data ? pal_sb.data : "{}");
		if (extra_css && extra_css[0]) {
			st_sb_append(&payload_sb, ",\"extraCss\":");
			st_sb_append_json_str(&payload_sb, extra_css);
		}
		st_sb_append_n(&payload_sb, "}", 1);
		free(extra_css);
		st_sb_free(&pal_sb);
	}
	free(body);

	if (payload_sb.oom) {
		st_sb_free(&payload_sb);
		fb_http_set_json(resp, 500, "{\"error\":\"Out of memory\"}");
		return 1;
	}

	char base_slug[52];
	slugify_name(name, base_slug, sizeof(base_slug));
	char slug[64];
	snprintf(slug, sizeof(slug), "%s", base_slug);

	for (int attempt = 0; attempt < 6; attempt++) {
		const char *sp[1] = { slug };
		hw_app_pg_result sres;
		int exists = (fb_pg_exec(st->host, "SELECT 1 FROM fracital_store_items WHERE slug = $1 LIMIT 1",
		                         1, sp, &sres) == 0 && sres.row_count > 0);
		fb_pg_result_free(&sres);
		if (!exists) break;
		char suffix[40];
		if (fb_accounts_gen_id(suffix, sizeof(suffix)) != 0) snprintf(suffix, sizeof(suffix), "%d", attempt + 10);
		snprintf(slug, sizeof(slug), "%.40s-%.6s", base_slug, suffix);
	}

	char id[40];
	if (fb_accounts_gen_id(id, sizeof(id)) != 0) {
		st_sb_free(&payload_sb);
		fb_http_set_json(resp, 500, "{\"error\":\"ID generation failed\"}");
		return 1;
	}

	const char *ip[11] = {
		id, slug, is_ext ? "extension" : "theme", status,
		user.id, name, desc, version,
		brightness[0] ? brightness : NULL,
		pg_tags, payload_sb.data
	};
	hw_app_pg_result ires;
	int irc = fb_pg_exec(st->host,
	                     "INSERT INTO fracital_store_items "
	                     "(id, slug, kind, status, user_id, name, description, version, brightness, tags, payload) "
	                     "VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULLIF($9, ''), $10::text[], $11::jsonb)",
	                     11, ip, &ires);
	fb_pg_result_free(&ires);
	st_sb_free(&payload_sb);
	if (irc != 0) {
		fb_http_set_json(resp, 500, "{\"error\":\"Failed to publish item\"}");
		return 1;
	}

	(void)check_publish_rate_limit(st->host, user.id, 1);

	const char *fp[1] = { id };
	hw_app_pg_result fres;
	if (fb_pg_exec(st->host,
	               "SELECT " STORE_SELECT_COLS ", false AS liked "
	               "FROM fracital_store_items i "
	               "JOIN \"user\" u ON u.id = i.user_id "
	               "LEFT JOIN fracital_user_meta um ON um.user_id = i.user_id "
	               "WHERE i.id = $1 LIMIT 1",
	               1, fp, &fres) != 0 || fres.row_count == 0) {
		fb_pg_result_free(&fres);
		fb_http_set_json(resp, 201, "{\"item\":null}");
		return 1;
	}

	st_sb out;
	st_sb_init(&out, 1024);
	st_sb_append(&out, "{\"item\":");
	append_store_item_json(&out, &fres, 0, user.id, is_admin, 0);
	st_sb_append_n(&out, "}", 1);
	fb_pg_result_free(&fres);

	fb_http_set_json(resp, out.oom ? 500 : 201, out.oom ? "{\"error\":\"Out of memory\"}" : out.data);
	st_sb_free(&out);
	return 1;
}

static int handle_me_store_patch(fb_mod_state *st, const hw_app_http_req *req,
                                 const char *id, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_signed_in(st->host, req, resp, &user)) return 1;
	if (!st_is_valid_token(id, 80)) {
		fb_http_set_json(resp, 404, "{\"error\":\"Item not found\"}");
		return 1;
	}

	char *body = st_alloc_body(req, 96 * 1024U, resp);
	if (!body) return 1;

	const char *qp[2] = { id, user.id };
	hw_app_pg_result eres;
	if (fb_pg_exec(st->host,
	               "SELECT id, kind, status, name, description, version, COALESCE(brightness, ''), "
	               "COALESCE(array_to_json(tags)::text, '[]'), COALESCE(payload::text, '{}'), "
	               "COALESCE(moderation_note, '') "
	               "FROM fracital_store_items WHERE id = $1 AND user_id = $2 AND status <> 'removed' LIMIT 1",
	               2, qp, &eres) != 0 || eres.row_count == 0) {
		fb_pg_result_free(&eres);
		free(body);
		fb_http_set_json(resp, 404, "{\"error\":\"Item not found\"}");
		return 1;
	}

	char prev_kind[24], prev_status[24], prev_name[64], prev_desc[200], prev_ver[24], prev_bright[16];
	snprintf(prev_kind, sizeof(prev_kind), "%s", st_cell(&eres, 0, 1));
	snprintf(prev_status, sizeof(prev_status), "%s", st_cell(&eres, 0, 2));
	snprintf(prev_name, sizeof(prev_name), "%s", st_cell(&eres, 0, 3));
	snprintf(prev_desc, sizeof(prev_desc), "%s", st_cell(&eres, 0, 4));
	snprintf(prev_ver, sizeof(prev_ver), "%s", st_cell(&eres, 0, 5));
	snprintf(prev_bright, sizeof(prev_bright), "%s", st_cell(&eres, 0, 6));
	char *prev_payload = strdup(st_cell(&eres, 0, 8));
	char *prev_tags_json = strdup(st_cell(&eres, 0, 7));
	char prev_mod_note[320];
	snprintf(prev_mod_note, sizeof(prev_mod_note), "%s", st_cell(&eres, 0, 9));
	fb_pg_result_free(&eres);

	if (!prev_payload || !prev_tags_json) {
		free(prev_payload);
		free(prev_tags_json);
		free(body);
		fb_http_set_json(resp, 500, "{\"error\":\"Out of memory\"}");
		return 1;
	}

	char next_name[64];
	snprintf(next_name, sizeof(next_name), "%s", prev_name);
	if (fb_json_get_string(body, "name", next_name, sizeof(next_name)) == 1) {
		st_trim_inplace(next_name);
		if (strlen(next_name) < 2 || strlen(next_name) > 40) {
			free(prev_payload);
			free(prev_tags_json);
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Invalid update\"}");
			return 1;
		}
	}

	char next_desc[200];
	snprintf(next_desc, sizeof(next_desc), "%s", prev_desc);
	if (fb_json_get_string(body, "description", next_desc, sizeof(next_desc)) == 1) {
		st_trim_inplace(next_desc);
		if (strlen(next_desc) > 160) {
			free(prev_payload);
			free(prev_tags_json);
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Invalid update\"}");
			return 1;
		}
	}

	char next_ver[24];
	snprintf(next_ver, sizeof(next_ver), "%s", prev_ver);
	if (fb_json_get_string(body, "version", next_ver, sizeof(next_ver)) == 1) {
		st_trim_inplace(next_ver);
		if (!st_is_version(next_ver)) {
			free(prev_payload);
			free(prev_tags_json);
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Invalid update\"}");
			return 1;
		}
	}

	char raw_tags[8][STORE_MAX_PATTERN_LEN + 4];
	char norm_tags[STORE_MAX_TAGS][24];
	size_t raw_tags_n = 0;
	int tags_rc = parse_json_str_array(body, "tags", raw_tags, 8, &raw_tags_n);
	if (tags_rc == -1) {
		free(prev_payload);
		free(prev_tags_json);
		free(body);
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid update\"}");
		return 1;
	}
	if (tags_rc == 0) {
		/* Preserve previous tags. */
		st_sb wrap;
		st_sb_init(&wrap, strlen(prev_tags_json) + 16);
		st_sb_appendf(&wrap, "{\"tags\":%s}", prev_tags_json);
		if (!wrap.oom) (void)parse_json_str_array(wrap.data, "tags", raw_tags, 8, &raw_tags_n);
		st_sb_free(&wrap);
	}
	size_t norm_tags_n = normalize_tags(raw_tags, raw_tags_n, norm_tags);
	char pg_tags[160];
	format_pg_text_array(norm_tags, norm_tags_n, pg_tags, sizeof(pg_tags));
	free(prev_tags_json);

	int is_admin = fb_accounts_is_admin(&user);
	st_sb next_payload;
	st_sb_init(&next_payload, 1024);

	if (strcmp(prev_kind, "extension") == 0) {
		char matches[STORE_MAX_EXT_MATCHES][STORE_MAX_PATTERN_LEN + 4];
		size_t m_n = 0;
		char raw_matches[STORE_MAX_EXT_MATCHES][STORE_MAX_PATTERN_LEN + 4];
		size_t rm_n = 0;
		int m_rc = parse_json_str_array(body, "matches", raw_matches, STORE_MAX_EXT_MATCHES, &rm_n);
		if (m_rc == -1) {
			free(prev_payload);
			st_sb_free(&next_payload);
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Invalid update\"}");
			return 1;
		}
		if (m_rc == 1) {
			m_n = normalize_patterns(raw_matches, rm_n, matches, STORE_MAX_EXT_MATCHES, 1);
			if (m_n == 0) {
				free(prev_payload);
				st_sb_free(&next_payload);
				free(body);
				fb_http_set_json(resp, 400, "{\"error\":\"Add at least one valid target site\"}");
				return 1;
			}
		} else {
			(void)parse_json_str_array(prev_payload, "matches", raw_matches, STORE_MAX_EXT_MATCHES, &rm_n);
			m_n = normalize_patterns(raw_matches, rm_n, matches, STORE_MAX_EXT_MATCHES, 1);
			if (m_n == 0) {
				snprintf(matches[0], sizeof(matches[0]), "*");
				m_n = 1;
			}
		}

		char blocks[STORE_MAX_EXT_BLOCK_RULES][STORE_MAX_PATTERN_LEN + 4];
		size_t b_n = 0;
		char raw_blocks[STORE_MAX_EXT_BLOCK_RULES][STORE_MAX_PATTERN_LEN + 4];
		size_t rb_n = 0;
		int b_rc = parse_json_str_array(body, "blockRules", raw_blocks, STORE_MAX_EXT_BLOCK_RULES, &rb_n);
		if (b_rc == -1) {
			free(prev_payload);
			st_sb_free(&next_payload);
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Invalid update\"}");
			return 1;
		}
		if (b_rc == 1) {
			b_n = normalize_patterns(raw_blocks, rb_n, blocks, STORE_MAX_EXT_BLOCK_RULES, 3);
		} else {
			(void)parse_json_str_array(prev_payload, "blockRules", raw_blocks, STORE_MAX_EXT_BLOCK_RULES, &rb_n);
			b_n = normalize_patterns(raw_blocks, rb_n, blocks, STORE_MAX_EXT_BLOCK_RULES, 3);
		}

		char *next_css = NULL;
		size_t css_len = 0;
		const char *vs = NULL, *ve = NULL;
		int css_sent = (fb_json_find_field(body, "css", &vs, &ve) == 1);
		if (css_sent) {
			if (fb_json_get_string_alloc(body, "css", &next_css, &css_len, STORE_MAX_EXT_CSS_LEN + 64) == 1 && next_css) {
				st_trim_inplace(next_css);
				const char *cerr = validate_css_common(next_css, STORE_MAX_EXT_CSS_LEN, 1, "Extension CSS");
				if (cerr) {
					char msg[200];
					snprintf(msg, sizeof(msg), "{\"error\":\"%s\"}", cerr);
					free(next_css);
					free(prev_payload);
					st_sb_free(&next_payload);
					free(body);
					fb_http_set_json(resp, 400, msg);
					return 1;
				}
			}
		} else {
			(void)fb_json_get_string_alloc(prev_payload, "css", &next_css, &css_len, STORE_MAX_EXT_CSS_LEN + 64);
		}

		char *next_js = NULL;
		size_t js_len = 0;
		int js_sent = (fb_json_find_field(body, "js", &vs, &ve) == 1);
		if (js_sent) {
			if (fb_json_get_string_alloc(body, "js", &next_js, &js_len, STORE_MAX_EXT_JS_LEN + 64) == 1 && next_js) {
				st_trim_inplace(next_js);
				const char *jerr = validate_ext_js(next_js);
				if (jerr) {
					char msg[200];
					snprintf(msg, sizeof(msg), "{\"error\":\"%s\"}", jerr);
					free(next_css);
					free(next_js);
					free(prev_payload);
					st_sb_free(&next_payload);
					free(body);
					fb_http_set_json(resp, 400, msg);
					return 1;
				}
			}
		} else {
			(void)fb_json_get_string_alloc(prev_payload, "js", &next_js, &js_len, STORE_MAX_EXT_JS_LEN + 64);
		}

		if ((!next_css || !next_css[0]) && (!next_js || !next_js[0]) && b_n == 0) {
			free(next_css);
			free(next_js);
			free(prev_payload);
			st_sb_free(&next_payload);
			free(body);
			fb_http_set_json(resp, 400,
			                 "{\"error\":\"Extension must include CSS, a userscript, or at least one block rule\"}");
			return 1;
		}

		char run_at[24] = "document-end";
		int run_sent = (fb_json_get_string(body, "runAt", run_at, sizeof(run_at)) == 1);
		if (!run_sent) (void)fb_json_get_string(prev_payload, "runAt", run_at, sizeof(run_at));
		if (strcmp(run_at, "document-start") != 0 && strcmp(run_at, "document-end") != 0) {
			free(next_css);
			free(next_js);
			free(prev_payload);
			st_sb_free(&next_payload);
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Invalid update\"}");
			return 1;
		}

		char accent_raw[32] = "#fb74fe", accent_clean[8] = "#fb74fe";
		if (fb_json_get_string(body, "accentColor", accent_raw, sizeof(accent_raw)) == 1) {
			if (!st_is_hex6(accent_raw, accent_clean)) {
				free(next_css);
				free(next_js);
				free(prev_payload);
				st_sb_free(&next_payload);
				free(body);
				fb_http_set_json(resp, 400, "{\"error\":\"Invalid update\"}");
				return 1;
			}
		} else if (fb_json_get_string(prev_payload, "accentColor", accent_raw, sizeof(accent_raw)) == 1) {
			(void)st_is_hex6(accent_raw, accent_clean);
		}

		st_sb_append(&next_payload, "{\"matches\":");
		append_str_array_json(&next_payload, matches, m_n);
		st_sb_appendf(&next_payload, ",\"runAt\":\"%s\",\"accentColor\":\"%s\"", run_at, accent_clean);
		if (next_css && next_css[0]) {
			st_sb_append(&next_payload, ",\"css\":");
			st_sb_append_json_str(&next_payload, next_css);
		}
		if (next_js && next_js[0]) {
			st_sb_append(&next_payload, ",\"js\":");
			st_sb_append_json_str(&next_payload, next_js);
		}
		if (b_n > 0) {
			st_sb_append(&next_payload, ",\"blockRules\":");
			append_str_array_json(&next_payload, blocks, b_n);
		}
		st_sb_append_n(&next_payload, "}", 1);
		free(next_css);
		free(next_js);
		free(prev_payload);
		free(body);

		int code_changed = (m_rc == 1 || css_sent || js_sent || b_rc == 1 || run_sent);
		const char *next_status = (!is_admin && (code_changed || strcmp(prev_status, "rejected") == 0))
		                              ? "pending"
		                              : prev_status;
		const char *next_mod = (strcmp(next_status, "pending") == 0) ? "" : prev_mod_note;

		const char *up[8] = { id, next_name, next_desc, next_ver, pg_tags, next_payload.data, next_status, next_mod };
		hw_app_pg_result ures;
		int urc = fb_pg_exec(st->host,
		                     "UPDATE fracital_store_items "
		                     "SET name = $2, description = $3, version = $4, tags = $5::text[], "
		                     "payload = $6::jsonb, status = $7, moderation_note = $8, updated_at = NOW() "
		                     "WHERE id = $1",
		                     8, up, &ures);
		fb_pg_result_free(&ures);
		st_sb_free(&next_payload);
		if (urc != 0) {
			fb_http_set_json(resp, 500, "{\"error\":\"Failed to update item\"}");
			return 1;
		}
		char out[128];
		snprintf(out, sizeof(out), "{\"ok\":true,\"status\":\"%s\"}", next_status);
		fb_http_set_json(resp, 200, out);
		return 1;
	}

	/* Theme update */
	char next_bright[16];
	snprintf(next_bright, sizeof(next_bright), "%s", prev_bright[0] ? prev_bright : "dark");

	st_sb pal_sb;
	st_sb_init(&pal_sb, 512);
	char *pal_raw = NULL;
	size_t pal_len = 0;
	if (fb_json_get_raw_alloc(body, "palette", &pal_raw, &pal_len, 4096) == 1 && pal_raw) {
		const char *perr = NULL;
		if (parse_and_build_theme_palette(pal_raw, &pal_sb, next_bright, &perr) != 0) {
			free(pal_raw);
			st_sb_free(&pal_sb);
			free(prev_payload);
			st_sb_free(&next_payload);
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Invalid update\"}");
			return 1;
		}
		free(pal_raw);
	} else {
		char *prev_pal = NULL;
		size_t pplen = 0;
		if (fb_json_get_raw_alloc(prev_payload, "palette", &prev_pal, &pplen, 4096) == 1 && prev_pal) {
			st_sb_append(&pal_sb, prev_pal);
			free(prev_pal);
		} else {
			st_sb_append(&pal_sb, "{}");
		}
	}

	char *next_ec = NULL;
	size_t ec_len = 0;
	const char *vs = NULL, *ve = NULL;
	if (fb_json_find_field(body, "extraCss", &vs, &ve) == 1) {
		if (fb_json_get_string_alloc(body, "extraCss", &next_ec, &ec_len, STORE_MAX_EXTRA_CSS_LEN + 64) == 1 && next_ec) {
			st_trim_inplace(next_ec);
			const char *cerr = validate_css_common(next_ec, STORE_MAX_EXTRA_CSS_LEN, 0, "Extra CSS");
			if (cerr) {
				char msg[200];
				snprintf(msg, sizeof(msg), "{\"error\":\"%s\"}", cerr);
				free(next_ec);
				st_sb_free(&pal_sb);
				free(prev_payload);
				st_sb_free(&next_payload);
				free(body);
				fb_http_set_json(resp, 400, msg);
				return 1;
			}
		}
	} else {
		(void)fb_json_get_string_alloc(prev_payload, "extraCss", &next_ec, &ec_len, STORE_MAX_EXTRA_CSS_LEN + 64);
	}

	st_sb_append(&next_payload, "{\"palette\":");
	st_sb_append(&next_payload, pal_sb.data ? pal_sb.data : "{}");
	if (next_ec && next_ec[0]) {
		st_sb_append(&next_payload, ",\"extraCss\":");
		st_sb_append_json_str(&next_payload, next_ec);
	}
	st_sb_append_n(&next_payload, "}", 1);
	free(next_ec);
	st_sb_free(&pal_sb);
	free(prev_payload);
	free(body);

	const char *up[7] = { id, next_name, next_desc, next_ver, next_bright, pg_tags, next_payload.data };
	hw_app_pg_result ures;
	int urc = fb_pg_exec(st->host,
	                     "UPDATE fracital_store_items "
	                     "SET name = $2, description = $3, version = $4, brightness = $5, "
	                     "tags = $6::text[], payload = $7::jsonb, updated_at = NOW() "
	                     "WHERE id = $1",
	                     7, up, &ures);
	fb_pg_result_free(&ures);
	st_sb_free(&next_payload);
	if (urc != 0) {
		fb_http_set_json(resp, 500, "{\"error\":\"Failed to update item\"}");
		return 1;
	}

	hw_app_pg_result fres;
	if (fb_pg_exec(st->host,
	               "SELECT " STORE_SELECT_COLS ", "
	               "EXISTS (SELECT 1 FROM fracital_store_likes l WHERE l.item_id = i.id AND l.user_id = $2::text) AS liked "
	               "FROM fracital_store_items i "
	               "JOIN \"user\" u ON u.id = i.user_id "
	               "LEFT JOIN fracital_user_meta um ON um.user_id = i.user_id "
	               "WHERE i.id = $1 LIMIT 1",
	               2, qp, &fres) != 0 || fres.row_count == 0) {
		fb_pg_result_free(&fres);
		fb_http_set_json(resp, 200, "{\"ok\":true}");
		return 1;
	}

	st_sb out;
	st_sb_init(&out, 1024);
	st_sb_append(&out, "{\"ok\":true,\"item\":");
	append_store_item_json(&out, &fres, 0, user.id, is_admin, 0);
	st_sb_append_n(&out, "}", 1);
	fb_pg_result_free(&fres);

	fb_http_set_json(resp, out.oom ? 500 : 200, out.oom ? "{\"error\":\"Out of memory\"}" : out.data);
	st_sb_free(&out);
	return 1;
}

static int handle_me_store_delete(fb_mod_state *st, const hw_app_http_req *req,
                                  const char *id, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_signed_in(st->host, req, resp, &user)) return 1;
	if (!st_is_valid_token(id, 80)) {
		fb_http_set_json(resp, 404, "{\"error\":\"Item not found\"}");
		return 1;
	}
	const char *p[2] = { id, user.id };
	hw_app_pg_result res;
	int found = (fb_pg_exec(st->host,
	                        "DELETE FROM fracital_store_items WHERE id = $1 AND user_id = $2 RETURNING id",
	                        2, p, &res) == 0 && res.row_count > 0);
	fb_pg_result_free(&res);
	fb_http_set_json(resp, found ? 200 : 404, found ? "{\"ok\":true}" : "{\"error\":\"Item not found\"}");
	return 1;
}

static int handle_me_store_like_post(fb_mod_state *st, const hw_app_http_req *req,
                                     const char *id, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_signed_in(st->host, req, resp, &user)) return 1;
	if (!st_is_valid_token(id, 80)) {
		fb_http_set_json(resp, 404, "{\"error\":\"Item not found\"}");
		return 1;
	}

	const char *ep[1] = { id };
	hw_app_pg_result eres;
	if (fb_pg_exec(st->host,
	               "SELECT 1 FROM fracital_store_items WHERE id = $1 AND status = 'published' LIMIT 1",
	               1, ep, &eres) != 0 || eres.row_count == 0) {
		fb_pg_result_free(&eres);
		fb_http_set_json(resp, 404, "{\"error\":\"Item not found\"}");
		return 1;
	}
	fb_pg_result_free(&eres);

	const char *lp[2] = { id, user.id };
	hw_app_pg_result dres;
	int was_liked = (fb_pg_exec(st->host,
	                            "DELETE FROM fracital_store_likes WHERE item_id = $1 AND user_id = $2 RETURNING item_id",
	                            2, lp, &dres) == 0 && dres.row_count > 0);
	fb_pg_result_free(&dres);

	int liked = 0;
	if (!was_liked) {
		hw_app_pg_result ires;
		(void)fb_pg_exec(st->host,
		                 "INSERT INTO fracital_store_likes (item_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
		                 2, lp, &ires);
		fb_pg_result_free(&ires);
		liked = 1;
	}

	int likes = 0;
	hw_app_pg_result cres;
	if (fb_pg_exec(st->host,
	               "UPDATE fracital_store_items SET likes_count = "
	               "(SELECT COUNT(*) FROM fracital_store_likes WHERE item_id = $1) "
	               "WHERE id = $1 RETURNING likes_count",
	               1, ep, &cres) == 0 && cres.row_count > 0) {
		likes = atoi(st_cell(&cres, 0, 0));
	}
	fb_pg_result_free(&cres);

	char out[64];
	snprintf(out, sizeof(out), "{\"liked\":%s,\"likes\":%d}", liked ? "true" : "false", likes);
	fb_http_set_json(resp, 200, out);
	return 1;
}

static int handle_me_store_report_post(fb_mod_state *st, const hw_app_http_req *req,
                                       const char *id, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_signed_in(st->host, req, resp, &user)) return 1;
	if (!st_is_valid_token(id, 80)) {
		fb_http_set_json(resp, 404, "{\"error\":\"Item not found\"}");
		return 1;
	}

	char *body = st_alloc_body(req, 1024U, resp);
	if (!body) return 1;
	char reason[320] = { 0 };
	int ok = fb_json_get_string(body, "reason", reason, sizeof(reason));
	free(body);
	st_trim_inplace(reason);
	if (!ok || strlen(reason) < 3 || strlen(reason) > 300) {
		fb_http_set_json(resp, 400, "{\"error\":\"Add a brief reason\"}");
		return 1;
	}

	const char *ep[1] = { id };
	hw_app_pg_result eres;
	if (fb_pg_exec(st->host, "SELECT 1 FROM fracital_store_items WHERE id = $1 LIMIT 1",
	               1, ep, &eres) != 0 || eres.row_count == 0) {
		fb_pg_result_free(&eres);
		fb_http_set_json(resp, 404, "{\"error\":\"Item not found\"}");
		return 1;
	}
	fb_pg_result_free(&eres);

	const char *rp[3] = { id, user.id, reason };
	hw_app_pg_result rres;
	int rc = fb_pg_exec(st->host,
	                    "INSERT INTO fracital_store_reports (item_id, user_id, reason) VALUES ($1, $2, $3) "
	                    "ON CONFLICT (item_id, user_id) DO UPDATE SET reason = EXCLUDED.reason, created_at = NOW()",
	                    3, rp, &rres);
	fb_pg_result_free(&rres);
	fb_http_set_json(resp, rc == 0 ? 200 : 500, rc == 0 ? "{\"ok\":true}" : "{\"error\":\"Failed to report\"}");
	return 1;
}

static int handle_admin_store_list(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin_cookie(st->host, req, resp, &admin)) return 1;

	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "SELECT " STORE_SELECT_COLS ", false AS liked, "
	               "(SELECT COUNT(*) FROM fracital_store_reports r WHERE r.item_id = i.id) AS report_count "
	               "FROM fracital_store_items i "
	               "JOIN \"user\" u ON u.id = i.user_id "
	               "LEFT JOIN fracital_user_meta um ON um.user_id = i.user_id "
	               "ORDER BY (SELECT COUNT(*) FROM fracital_store_reports r WHERE r.item_id = i.id) DESC, "
	               "CASE i.status WHEN 'pending' THEN 0 WHEN 'published' THEN 1 ELSE 2 END, "
	               "i.created_at DESC LIMIT 150",
	               0, NULL, &res) != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"items\":[]}");
		return 1;
	}

	st_sb sb;
	st_sb_init(&sb, 1024);
	st_sb_append(&sb, "{\"items\":[");
	for (size_t i = 0; i < res.row_count; i++) {
		if (i > 0) st_sb_append_n(&sb, ",", 1);
		append_store_item_json(&sb, &res, i, admin.id, 1, 1);
	}
	st_sb_append(&sb, "]}");
	fb_pg_result_free(&res);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	st_sb_free(&sb);
	return 1;
}

static int handle_admin_store_patch(fb_mod_state *st, const hw_app_http_req *req,
                                    const char *id, hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin_cookie(st->host, req, resp, &admin)) return 1;
	if (!st_is_valid_token(id, 80)) {
		fb_http_set_json(resp, 404, "{\"error\":\"Item not found\"}");
		return 1;
	}

	char *body = st_alloc_body(req, 4096U, resp);
	if (!body) return 1;

	const char *qp[1] = { id };
	hw_app_pg_result eres;
	if (fb_pg_exec(st->host,
	               "SELECT status, featured, COALESCE(moderation_note, '') "
	               "FROM fracital_store_items WHERE id = $1 LIMIT 1",
	               1, qp, &eres) != 0 || eres.row_count == 0) {
		fb_pg_result_free(&eres);
		free(body);
		fb_http_set_json(resp, 404, "{\"error\":\"Item not found\"}");
		return 1;
	}
	char next_status[24];
	snprintf(next_status, sizeof(next_status), "%s", st_cell(&eres, 0, 0));
	int next_feat = st_parse_bool(st_cell(&eres, 0, 1));
	char next_note[320];
	snprintf(next_note, sizeof(next_note), "%s", st_cell(&eres, 0, 2));
	fb_pg_result_free(&eres);

	const char *vs = NULL, *ve = NULL;
	if (fb_json_find_field(body, "status", &vs, &ve) == 1) {
		if (fb_json_get_string(body, "status", next_status, sizeof(next_status)) != 1 ||
		    (strcmp(next_status, "published") != 0 && strcmp(next_status, "pending") != 0 &&
		     strcmp(next_status, "rejected") != 0 && strcmp(next_status, "removed") != 0)) {
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
			return 1;
		}
	}
	if (fb_json_find_field(body, "featured", &vs, &ve) == 1) {
		next_feat = fb_json_get_bool(body, "featured", next_feat);
	}
	if (fb_json_find_field(body, "moderationNote", &vs, &ve) == 1) {
		if (fb_json_get_string(body, "moderationNote", next_note, sizeof(next_note)) != 1) {
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
			return 1;
		}
		st_trim_inplace(next_note);
		if (strlen(next_note) > 300) {
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
			return 1;
		}
	}
	int clear_reports = fb_json_get_bool(body, "clearReports", 0);
	free(body);

	const char *up[4] = { id, next_status, next_feat ? "true" : "false", next_note };
	hw_app_pg_result ures;
	int urc = fb_pg_exec(st->host,
	                     "UPDATE fracital_store_items "
	                     "SET status = $2, featured = ($3 = 'true'), moderation_note = $4, updated_at = NOW() "
	                     "WHERE id = $1",
	                     4, up, &ures);
	fb_pg_result_free(&ures);
	if (urc != 0) {
		fb_http_set_json(resp, 500, "{\"error\":\"Failed to update\"}");
		return 1;
	}
	if (clear_reports) {
		hw_app_pg_result rres;
		(void)fb_pg_exec(st->host, "DELETE FROM fracital_store_reports WHERE item_id = $1", 1, qp, &rres);
		fb_pg_result_free(&rres);
	}
	fb_http_set_json(resp, 200, "{\"ok\":true}");
	return 1;
}

static int handle_admin_store_delete(fb_mod_state *st, const hw_app_http_req *req,
                                     const char *id, hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin_cookie(st->host, req, resp, &admin)) return 1;
	if (!st_is_valid_token(id, 80)) {
		fb_http_set_json(resp, 404, "{\"error\":\"Item not found\"}");
		return 1;
	}
	const char *p[1] = { id };
	hw_app_pg_result res;
	int found = (fb_pg_exec(st->host,
	                        "DELETE FROM fracital_store_items WHERE id = $1 RETURNING id",
	                        1, p, &res) == 0 && res.row_count > 0);
	fb_pg_result_free(&res);
	fb_http_set_json(resp, found ? 200 : 404, found ? "{\"ok\":true}" : "{\"error\":\"Item not found\"}");
	return 1;
}

int fb_store_on_http(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	if (!st || !req || !req->path || !req->method || !resp) return 0;
	const char *path = req->path;
	const char *method = req->method;

	if (strcmp(path, "/api/store") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_store_list(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strncmp(path, "/api/store/", 11) == 0 && path[11] != '\0') {
		const char *rest = path + 11;
		const char *slash = strchr(rest, '/');
		if (!slash) {
			if (strcasecmp(method, "GET") == 0) return handle_store_get(st, req, rest, resp);
			fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
			return 1;
		}
		if (strcmp(slash, "/install") == 0) {
			size_t slen = (size_t)(slash - rest);
			if (slen > 0 && slen < 80) {
				char slug[80];
				memcpy(slug, rest, slen);
				slug[slen] = '\0';
				if (strcasecmp(method, "POST") == 0) return handle_store_install_post(st, req, slug, resp);
				fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
				return 1;
			}
		}
	}

	if (strcmp(path, "/api/me/store") == 0) {
		if (strcasecmp(method, "POST") == 0) return handle_me_store_post(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strncmp(path, "/api/me/store/", 14) == 0 && path[14] != '\0') {
		const char *rest = path + 14;
		const char *slash = strchr(rest, '/');
		if (!slash) {
			if (strcasecmp(method, "PATCH") == 0) return handle_me_store_patch(st, req, rest, resp);
			if (strcasecmp(method, "DELETE") == 0) return handle_me_store_delete(st, req, rest, resp);
			fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
			return 1;
		}
		size_t ilen = (size_t)(slash - rest);
		if (ilen > 0 && ilen < 80) {
			char iid[80];
			memcpy(iid, rest, ilen);
			iid[ilen] = '\0';
			if (strcmp(slash + 1, "like") == 0) {
				if (strcasecmp(method, "POST") == 0) return handle_me_store_like_post(st, req, iid, resp);
				fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
				return 1;
			}
			if (strcmp(slash + 1, "report") == 0) {
				if (strcasecmp(method, "POST") == 0) return handle_me_store_report_post(st, req, iid, resp);
				fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
				return 1;
			}
		}
	}

	if (strcmp(path, "/api/admin/store") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_admin_store_list(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strncmp(path, "/api/admin/store/", 17) == 0 && path[17] != '\0' && strchr(path + 17, '/') == NULL) {
		if (strcasecmp(method, "PATCH") == 0) return handle_admin_store_patch(st, req, path + 17, resp);
		if (strcasecmp(method, "DELETE") == 0) return handle_admin_store_delete(st, req, path + 17, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	return 0;
}

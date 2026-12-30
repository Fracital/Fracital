/*
 * fracital_music_catalog.c - C11 implementation of Fracital's music catalog,
 * search, ranking, radio, and metadata HTTP endpoints:
 *   - GET /api/music/charts
 *   - GET /api/music/search
 *   - GET /api/music/album/<id>
 *   - GET /api/music/artist/<id> & /api/music/artist/<id>/top
 *   - GET /api/music/radio
 *   - GET /api/music/artist-extras
 *   - GET /api/music/song-info
 *   - GET /api/music/album-info
 *   - GET /api/music/song-credits
 * Plus shared JSON DOM parser, m_sb builder, and libcurl IPv4 HTTP client.
 */
#define _POSIX_C_SOURCE 200809L

#include "fracital_music_internal.h"

#include <ctype.h>
#include <curl/curl.h>
#include <math.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <time.h>

#define MUSIC_UA          "Fracital/2.0 (https://github.com/Fracital/Fracital)"
#define HTTP_JSON_MAX     (4U * 1024U * 1024U)
#define CAT_CACHE_SLOTS   64
#define CHARTS_TTL_SEC    (30LL * 60LL)
#define ARTIST_TTL_SEC    (60LL * 60LL)
#define INFO_TTL_SEC      (24LL * 60LL * 60LL)
#define INFO_MISS_TTL_SEC (2LL * 60LL)

/* ---- Dynamic string/byte buffer ---- */

void m_sb_init(m_sb *sb, size_t init_cap) {
	sb->len = 0;
	sb->cap = init_cap > 64 ? init_cap : 256;
	sb->data = malloc(sb->cap);
	sb->oom = (sb->data == NULL);
	if (sb->data) sb->data[0] = '\0';
}

void m_sb_free(m_sb *sb) {
	free(sb->data);
	sb->data = NULL;
	sb->len = 0;
	sb->cap = 0;
}

static int m_sb_reserve(m_sb *sb, size_t extra) {
	if (sb->oom) return -1;
	size_t need = sb->len + extra + 1;
	if (need <= sb->cap) return 0;
	size_t ncap = sb->cap ? sb->cap : 256;
	while (ncap < need) {
		if (ncap > (size_t)-1 / 2) {
			sb->oom = 1;
			return -1;
		}
		ncap *= 2;
	}
	char *nd = realloc(sb->data, ncap);
	if (!nd) {
		sb->oom = 1;
		return -1;
	}
	sb->data = nd;
	sb->cap = ncap;
	return 0;
}

void m_sb_append_n(m_sb *sb, const char *s, size_t n) {
	if (!s || n == 0 || m_sb_reserve(sb, n) != 0) return;
	memcpy(sb->data + sb->len, s, n);
	sb->len += n;
	sb->data[sb->len] = '\0';
}

void m_sb_append(m_sb *sb, const char *s) {
	if (s) m_sb_append_n(sb, s, strlen(s));
}

void m_sb_appendf(m_sb *sb, const char *fmt, ...) {
	if (sb->oom) return;
	va_list ap, ap2;
	va_start(ap, fmt);
	va_copy(ap2, ap);
	int need = vsnprintf(NULL, 0, fmt, ap);
	va_end(ap);
	if (need < 0) {
		va_end(ap2);
		sb->oom = 1;
		return;
	}
	if (m_sb_reserve(sb, (size_t)need) != 0) {
		va_end(ap2);
		return;
	}
	vsnprintf(sb->data + sb->len, (size_t)need + 1, fmt, ap2);
	va_end(ap2);
	sb->len += (size_t)need;
}

void m_sb_append_json_str(m_sb *sb, const char *s) {
	if (!s) {
		m_sb_append(sb, "\"\"");
		return;
	}
	static const char hex[] = "0123456789abcdef";
	m_sb_append_n(sb, "\"", 1);
	for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
		unsigned char c = *p;
		switch (c) {
		case '"': m_sb_append_n(sb, "\\\"", 2); break;
		case '\\': m_sb_append_n(sb, "\\\\", 2); break;
		case '\b': m_sb_append_n(sb, "\\b", 2); break;
		case '\f': m_sb_append_n(sb, "\\f", 2); break;
		case '\n': m_sb_append_n(sb, "\\n", 2); break;
		case '\r': m_sb_append_n(sb, "\\r", 2); break;
		case '\t': m_sb_append_n(sb, "\\t", 2); break;
		default:
			if (c < 0x20) {
				char esc[7] = { '\\', 'u', '0', '0', hex[c >> 4], hex[c & 0x0f], '\0' };
				m_sb_append_n(sb, esc, 6);
			} else {
				m_sb_append_n(sb, (const char *)&c, 1);
			}
			break;
		}
	}
	m_sb_append_n(sb, "\"", 1);
}

void m_sb_append_json_str_or_null(m_sb *sb, const char *s) {
	if (!s || !s[0]) m_sb_append(sb, "null");
	else m_sb_append_json_str(sb, s);
}

void m_sb_append_url_enc(m_sb *sb, const char *s) {
	static const char hex[] = "0123456789ABCDEF";
	if (!s) return;
	for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
		unsigned char c = *p;
		if (isalnum(c) || c == '-' || c == '_' || c == '.' || c == '~') {
			m_sb_append_n(sb, (const char *)&c, 1);
		} else {
			char esc[3] = { '%', hex[c >> 4], hex[c & 0x0F] };
			m_sb_append_n(sb, esc, 3);
		}
	}
}

/* ---- Lightweight C11 JSON DOM parser ---- */

typedef struct mj_parser {
	const char *p;
	const char *end;
	int depth;
} mj_parser;

static void mj_skip_ws(mj_parser *ps) {
	while (ps->p < ps->end) {
		char c = *ps->p;
		if (c == ' ' || c == '\t' || c == '\r' || c == '\n') ps->p++;
		else break;
	}
}

static int hex_val(char c) {
	if (c >= '0' && c <= '9') return c - '0';
	if (c >= 'a' && c <= 'f') return 10 + (c - 'a');
	if (c >= 'A' && c <= 'F') return 10 + (c - 'A');
	return -1;
}

static int read_hex4(const char *p, uint32_t *out) {
	uint32_t v = 0;
	for (int i = 0; i < 4; i++) {
		int h = hex_val(p[i]);
		if (h < 0) return -1;
		v = (v << 4) | (uint32_t)h;
	}
	*out = v;
	return 0;
}

static void sb_append_utf8(m_sb *sb, uint32_t cp) {
	char buf[4];
	if (cp <= 0x7F) {
		buf[0] = (char)cp;
		m_sb_append_n(sb, buf, 1);
	} else if (cp <= 0x7FF) {
		buf[0] = (char)(0xC0 | (cp >> 6));
		buf[1] = (char)(0x80 | (cp & 0x3F));
		m_sb_append_n(sb, buf, 2);
	} else if (cp <= 0xFFFF) {
		buf[0] = (char)(0xE0 | (cp >> 12));
		buf[1] = (char)(0x80 | ((cp >> 6) & 0x3F));
		buf[2] = (char)(0x80 | (cp & 0x3F));
		m_sb_append_n(sb, buf, 3);
	} else if (cp <= 0x10FFFF) {
		buf[0] = (char)(0xF0 | (cp >> 18));
		buf[1] = (char)(0x80 | ((cp >> 12) & 0x3F));
		buf[2] = (char)(0x80 | ((cp >> 6) & 0x3F));
		buf[3] = (char)(0x80 | (cp & 0x3F));
		m_sb_append_n(sb, buf, 4);
	}
}

static char *mj_parse_string_raw(mj_parser *ps) {
	if (ps->p >= ps->end || *ps->p != '"') return NULL;
	ps->p++;
	m_sb sb;
	m_sb_init(&sb, 64);
	while (ps->p < ps->end) {
		char c = *ps->p++;
		if (c == '"') {
			if (sb.oom) {
				m_sb_free(&sb);
				return NULL;
			}
			return sb.data;
		}
		if (c == '\\') {
			if (ps->p >= ps->end) {
				m_sb_free(&sb);
				return NULL;
			}
			char esc = *ps->p++;
			switch (esc) {
			case '"': m_sb_append_n(&sb, "\"", 1); break;
			case '\\': m_sb_append_n(&sb, "\\", 1); break;
			case '/': m_sb_append_n(&sb, "/", 1); break;
			case 'b': m_sb_append_n(&sb, "\b", 1); break;
			case 'f': m_sb_append_n(&sb, "\f", 1); break;
			case 'n': m_sb_append_n(&sb, "\n", 1); break;
			case 'r': m_sb_append_n(&sb, "\r", 1); break;
			case 't': m_sb_append_n(&sb, "\t", 1); break;
			case 'u': {
				uint32_t cp = 0;
				if (ps->p + 4 > ps->end || read_hex4(ps->p, &cp) != 0) {
					m_sb_free(&sb);
					return NULL;
				}
				ps->p += 4;
				if (cp >= 0xD800 && cp <= 0xDBFF && ps->p + 6 <= ps->end &&
				    ps->p[0] == '\\' && ps->p[1] == 'u') {
					uint32_t lo = 0;
					if (read_hex4(ps->p + 2, &lo) == 0 && lo >= 0xDC00 && lo <= 0xDFFF) {
						cp = 0x10000 + (((cp - 0xD800) << 10) | (lo - 0xDC00));
						ps->p += 6;
					}
				}
				sb_append_utf8(&sb, cp);
				break;
			}
			default:
				m_sb_append_n(&sb, &esc, 1);
				break;
			}
		} else {
			m_sb_append_n(&sb, &c, 1);
		}
	}
	m_sb_free(&sb);
	return NULL;
}

static mj_val *mj_parse_val(mj_parser *ps);

static mj_val *mj_alloc(mj_kind k) {
	mj_val *v = calloc(1, sizeof(*v));
	if (v) v->kind = k;
	return v;
}

static mj_val *mj_parse_arr(mj_parser *ps) {
	ps->p++; /* skip '[' */
	mj_val *arr = mj_alloc(MJ_ARR);
	if (!arr) return NULL;
	mj_skip_ws(ps);
	if (ps->p < ps->end && *ps->p == ']') {
		ps->p++;
		return arr;
	}
	while (ps->p < ps->end) {
		mj_val *item = mj_parse_val(ps);
		if (!item) {
			mj_free(arr);
			return NULL;
		}
		if (arr->u.arr.len == arr->u.arr.cap) {
			size_t ncap = arr->u.arr.cap ? arr->u.arr.cap * 2 : 8;
			mj_val **ni = realloc(arr->u.arr.items, ncap * sizeof(mj_val *));
			if (!ni) {
				mj_free(item);
				mj_free(arr);
				return NULL;
			}
			arr->u.arr.items = ni;
			arr->u.arr.cap = ncap;
		}
		arr->u.arr.items[arr->u.arr.len++] = item;
		mj_skip_ws(ps);
		if (ps->p < ps->end && *ps->p == ',') {
			ps->p++;
			continue;
		}
		if (ps->p < ps->end && *ps->p == ']') {
			ps->p++;
			return arr;
		}
		mj_free(arr);
		return NULL;
	}
	mj_free(arr);
	return NULL;
}

static mj_val *mj_parse_obj(mj_parser *ps) {
	ps->p++; /* skip '{' */
	mj_val *obj = mj_alloc(MJ_OBJ);
	if (!obj) return NULL;
	mj_skip_ws(ps);
	if (ps->p < ps->end && *ps->p == '}') {
		ps->p++;
		return obj;
	}
	while (ps->p < ps->end) {
		mj_skip_ws(ps);
		char *key = mj_parse_string_raw(ps);
		if (!key) {
			mj_free(obj);
			return NULL;
		}
		mj_skip_ws(ps);
		if (ps->p >= ps->end || *ps->p != ':') {
			free(key);
			mj_free(obj);
			return NULL;
		}
		ps->p++;
		mj_val *val = mj_parse_val(ps);
		if (!val) {
			free(key);
			mj_free(obj);
			return NULL;
		}
		if (obj->u.obj.len == obj->u.obj.cap) {
			size_t ncap = obj->u.obj.cap ? obj->u.obj.cap * 2 : 8;
			mj_kv *ne = realloc(obj->u.obj.entries, ncap * sizeof(mj_kv));
			if (!ne) {
				free(key);
				mj_free(val);
				mj_free(obj);
				return NULL;
			}
			obj->u.obj.entries = ne;
			obj->u.obj.cap = ncap;
		}
		obj->u.obj.entries[obj->u.obj.len].key = key;
		obj->u.obj.entries[obj->u.obj.len].val = val;
		obj->u.obj.len++;
		mj_skip_ws(ps);
		if (ps->p < ps->end && *ps->p == ',') {
			ps->p++;
			continue;
		}
		if (ps->p < ps->end && *ps->p == '}') {
			ps->p++;
			return obj;
		}
		mj_free(obj);
		return NULL;
	}
	mj_free(obj);
	return NULL;
}

static mj_val *mj_parse_val(mj_parser *ps) {
	if (ps->depth >= 64) return NULL;
	mj_skip_ws(ps);
	if (ps->p >= ps->end) return NULL;
	char c = *ps->p;
	if (c == '{') {
		ps->depth++;
		mj_val *v = mj_parse_obj(ps);
		ps->depth--;
		return v;
	}
	if (c == '[') {
		ps->depth++;
		mj_val *v = mj_parse_arr(ps);
		ps->depth--;
		return v;
	}
	if (c == '"') {
		char *s = mj_parse_string_raw(ps);
		if (!s) return NULL;
		mj_val *v = mj_alloc(MJ_STR);
		if (!v) {
			free(s);
			return NULL;
		}
		v->u.str = s;
		return v;
	}
	if (c == 't' && ps->p + 4 <= ps->end && memcmp(ps->p, "true", 4) == 0) {
		ps->p += 4;
		mj_val *v = mj_alloc(MJ_BOOL);
		if (v) v->u.boolean = 1;
		return v;
	}
	if (c == 'f' && ps->p + 5 <= ps->end && memcmp(ps->p, "false", 5) == 0) {
		ps->p += 5;
		mj_val *v = mj_alloc(MJ_BOOL);
		if (v) v->u.boolean = 0;
		return v;
	}
	if (c == 'n' && ps->p + 4 <= ps->end && memcmp(ps->p, "null", 4) == 0) {
		ps->p += 4;
		return mj_alloc(MJ_NULL);
	}
	if (c == '-' || isdigit((unsigned char)c)) {
		const char *start = ps->p;
		if (*ps->p == '-') ps->p++;
		if (ps->p >= ps->end || !isdigit((unsigned char)*ps->p)) return NULL;
		while (ps->p < ps->end && isdigit((unsigned char)*ps->p)) ps->p++;
		if (ps->p < ps->end && *ps->p == '.') {
			ps->p++;
			if (ps->p >= ps->end || !isdigit((unsigned char)*ps->p)) return NULL;
			while (ps->p < ps->end && isdigit((unsigned char)*ps->p)) ps->p++;
		}
		if (ps->p < ps->end && (*ps->p == 'e' || *ps->p == 'E')) {
			ps->p++;
			if (ps->p < ps->end && (*ps->p == '+' || *ps->p == '-')) ps->p++;
			if (ps->p >= ps->end || !isdigit((unsigned char)*ps->p)) return NULL;
			while (ps->p < ps->end && isdigit((unsigned char)*ps->p)) ps->p++;
		}
		size_t nlen = (size_t)(ps->p - start);
		char buf[128];
		double d = 0.0;
		if (nlen < sizeof(buf)) {
			memcpy(buf, start, nlen);
			buf[nlen] = '\0';
			d = strtod(buf, NULL);
		}
		mj_val *v = mj_alloc(MJ_NUM);
		if (v) v->u.num = d;
		return v;
	}
	return NULL;
}

mj_val *mj_parse(const char *json, size_t len) {
	if (!json || len == 0) return NULL;
	mj_parser ps = { .p = json, .end = json + len, .depth = 0 };
	return mj_parse_val(&ps);
}

void mj_free(mj_val *v) {
	if (!v) return;
	if (v->kind == MJ_STR) {
		free(v->u.str);
	} else if (v->kind == MJ_ARR) {
		for (size_t i = 0; i < v->u.arr.len; i++) mj_free(v->u.arr.items[i]);
		free(v->u.arr.items);
	} else if (v->kind == MJ_OBJ) {
		for (size_t i = 0; i < v->u.obj.len; i++) {
			free(v->u.obj.entries[i].key);
			mj_free(v->u.obj.entries[i].val);
		}
		free(v->u.obj.entries);
	}
	free(v);
}

const mj_val *mj_obj_get(const mj_val *obj, const char *key) {
	if (!obj || obj->kind != MJ_OBJ || !key) return NULL;
	for (size_t i = 0; i < obj->u.obj.len; i++) {
		if (obj->u.obj.entries[i].key && strcmp(obj->u.obj.entries[i].key, key) == 0) {
			return obj->u.obj.entries[i].val;
		}
	}
	return NULL;
}

const char *mj_str(const mj_val *v, const char *fallback) {
	if (!v || v->kind != MJ_STR || !v->u.str) return fallback;
	return v->u.str;
}

double mj_num(const mj_val *v, double fallback) {
	if (!v) return fallback;
	if (v->kind == MJ_NUM) return v->u.num;
	if (v->kind == MJ_STR && v->u.str && v->u.str[0]) {
		char *end = NULL;
		double d = strtod(v->u.str, &end);
		if (end && end != v->u.str) return d;
	}
	return fallback;
}

int64_t mj_i64(const mj_val *v, int64_t fallback) {
	if (!v) return fallback;
	if (v->kind == MJ_NUM) return (int64_t)v->u.num;
	if (v->kind == MJ_STR && v->u.str && v->u.str[0]) {
		char *end = NULL;
		long long ll = strtoll(v->u.str, &end, 10);
		if (end && end != v->u.str) return (int64_t)ll;
	}
	return fallback;
}

int mj_bool(const mj_val *v, int fallback) {
	if (!v) return fallback;
	if (v->kind == MJ_BOOL) return v->u.boolean;
	return fallback;
}

size_t mj_arr_len(const mj_val *v) {
	if (!v || v->kind != MJ_ARR) return 0;
	return v->u.arr.len;
}

const mj_val *mj_arr_get(const mj_val *v, size_t idx) {
	if (!v || v->kind != MJ_ARR || idx >= v->u.arr.len) return NULL;
	return v->u.arr.items[idx];
}

/* ---- Binary-capable HTTP client (pooled libcurl IPv4 keepalive + test override) ---- */

#define CURL_POOL_MAX 8

static fb_music_http_fn g_http_override = NULL;
static pthread_mutex_t g_curl_pool_mu = PTHREAD_MUTEX_INITIALIZER;
static CURL *g_curl_pool[CURL_POOL_MAX];
static size_t g_curl_pool_n = 0;

void fb_music_set_http_client(fb_music_http_fn fn) {
	g_http_override = fn;
}

int fb_music_has_http_override(void) {
	return g_http_override != NULL;
}

static CURL *curl_pool_acquire(void) {
	CURL *c = NULL;
	pthread_mutex_lock(&g_curl_pool_mu);
	if (g_curl_pool_n > 0) {
		c = g_curl_pool[--g_curl_pool_n];
	}
	pthread_mutex_unlock(&g_curl_pool_mu);
	if (c) {
		curl_easy_reset(c);
		return c;
	}
	return curl_easy_init();
}

static void curl_pool_release(CURL *c) {
	if (!c) return;
	if (!fb_music_is_shutting_down()) {
		pthread_mutex_lock(&g_curl_pool_mu);
		if (g_curl_pool_n < CURL_POOL_MAX) {
			curl_easy_reset(c);
			g_curl_pool[g_curl_pool_n++] = c;
			pthread_mutex_unlock(&g_curl_pool_mu);
			return;
		}
		pthread_mutex_unlock(&g_curl_pool_mu);
	}
	curl_easy_cleanup(c);
}

static void curl_pool_drain(void) {
	pthread_mutex_lock(&g_curl_pool_mu);
	for (size_t i = 0; i < g_curl_pool_n; i++) {
		curl_easy_cleanup(g_curl_pool[i]);
		g_curl_pool[i] = NULL;
	}
	g_curl_pool_n = 0;
	pthread_mutex_unlock(&g_curl_pool_mu);
}

void fb_music_http_resp_free(fb_music_http_resp *r) {
	if (!r) return;
	free(r->body);
	memset(r, 0, sizeof(*r));
}

typedef struct curl_buf_ctx {
	uint8_t *data;
	size_t len;
	size_t cap;
	size_t max_bytes;
	int overflow;
} curl_buf_ctx;

static size_t curl_write_cb(void *ptr, size_t size, size_t nmemb, void *ud) {
	curl_buf_ctx *ctx = ud;
	if (fb_music_is_shutting_down()) return 0;
	size_t n = size * nmemb;
	if (n == 0) return 0;
	if (ctx->len + n > ctx->max_bytes) {
		ctx->overflow = 1;
		return 0;
	}
	if (ctx->len + n + 1 > ctx->cap) {
		size_t ncap = ctx->cap ? ctx->cap : 4096;
		while (ncap < ctx->len + n + 1) ncap *= 2;
		uint8_t *nd = realloc(ctx->data, ncap);
		if (!nd) return 0;
		ctx->data = nd;
		ctx->cap = ncap;
	}
	memcpy(ctx->data + ctx->len, ptr, n);
	ctx->len += n;
	ctx->data[ctx->len] = '\0';
	return n;
}

static size_t curl_hdr_cb(char *buf, size_t size, size_t nitems, void *ud) {
	fb_music_http_resp *out = ud;
	size_t len = size * nitems;
	if (len == 0) return 0;
	char line[256];
	size_t copy = len < sizeof(line) - 1 ? len : sizeof(line) - 1;
	memcpy(line, buf, copy);
	line[copy] = '\0';
	while (copy > 0 && (line[copy - 1] == '\r' || line[copy - 1] == '\n' ||
	                    line[copy - 1] == ' ' || line[copy - 1] == '\t')) {
		line[--copy] = '\0';
	}
	/* Reset per-hop headers on redirect status lines so intermediate headers do not leak. */
	if (strncmp(line, "HTTP/", 5) == 0) {
		out->content_type[0] = '\0';
		out->content_range[0] = '\0';
		out->content_length = -1;
		return len;
	}
	if (strncasecmp(line, "content-type:", 13) == 0) {
		const char *v = line + 13;
		while (*v == ' ' || *v == '\t') v++;
		snprintf(out->content_type, sizeof(out->content_type), "%.127s", v);
	} else if (strncasecmp(line, "content-range:", 14) == 0) {
		const char *v = line + 14;
		while (*v == ' ' || *v == '\t') v++;
		snprintf(out->content_range, sizeof(out->content_range), "%.127s", v);
	} else if (strncasecmp(line, "content-length:", 15) == 0) {
		const char *v = line + 15;
		while (*v == ' ' || *v == '\t') v++;
		long long cl = strtoll(v, NULL, 10);
		if (cl >= 0) out->content_length = (int64_t)cl;
	}
	return len;
}

static int curl_xfer_cb(void *ud, curl_off_t dlt, curl_off_t dln, curl_off_t ult, curl_off_t uln) {
	(void)ud;
	(void)dlt;
	(void)dln;
	(void)ult;
	(void)uln;
	return fb_music_is_shutting_down() ? 1 : 0;
}

int fb_music_http_request(const char *method, const char *url,
                          const char *const *headers, size_t header_count,
                          const char *body, size_t body_len,
                          size_t max_bytes, int timeout_sec,
                          fb_music_http_resp *out) {
	if (!method || !url || !out) return -1;
	memset(out, 0, sizeof(*out));
	out->content_length = -1;

	if (g_http_override) {
		return g_http_override(method, url, headers, header_count, body, body_len, out);
	}
	if (fb_music_is_shutting_down()) return -1;

	CURL *c = curl_pool_acquire();
	if (!c) return -1;

	curl_buf_ctx ctx;
	memset(&ctx, 0, sizeof(ctx));
	ctx.max_bytes = max_bytes > 0 ? max_bytes : HTTP_JSON_MAX;

	struct curl_slist *hdrs = NULL;
	for (size_t i = 0; i < header_count; i++) {
		if (headers && headers[i]) hdrs = curl_slist_append(hdrs, headers[i]);
	}

	curl_easy_setopt(c, CURLOPT_URL, url);
	curl_easy_setopt(c, CURLOPT_IPRESOLVE, CURL_IPRESOLVE_V4);
	curl_easy_setopt(c, CURLOPT_TCP_KEEPALIVE, 1L);
	curl_easy_setopt(c, CURLOPT_TCP_KEEPIDLE, 30L);
	curl_easy_setopt(c, CURLOPT_TCP_KEEPINTVL, 15L);
	curl_easy_setopt(c, CURLOPT_FOLLOWLOCATION, 1L);
	curl_easy_setopt(c, CURLOPT_MAXREDIRS, 5L);
	curl_easy_setopt(c, CURLOPT_NOSIGNAL, 1L);
	curl_easy_setopt(c, CURLOPT_CONNECTTIMEOUT, 5L);
	curl_easy_setopt(c, CURLOPT_TIMEOUT, timeout_sec > 0 ? (long)timeout_sec : 12L);
	curl_easy_setopt(c, CURLOPT_LOW_SPEED_LIMIT, 1024L);
	curl_easy_setopt(c, CURLOPT_LOW_SPEED_TIME, 10L);
	curl_easy_setopt(c, CURLOPT_ACCEPT_ENCODING, "");
	curl_easy_setopt(c, CURLOPT_WRITEFUNCTION, curl_write_cb);
	curl_easy_setopt(c, CURLOPT_WRITEDATA, &ctx);
	curl_easy_setopt(c, CURLOPT_HEADERFUNCTION, curl_hdr_cb);
	curl_easy_setopt(c, CURLOPT_HEADERDATA, out);
	curl_easy_setopt(c, CURLOPT_NOPROGRESS, 0L);
	curl_easy_setopt(c, CURLOPT_XFERINFOFUNCTION, curl_xfer_cb);
	if (hdrs) curl_easy_setopt(c, CURLOPT_HTTPHEADER, hdrs);

	if (strcasecmp(method, "POST") == 0) {
		curl_easy_setopt(c, CURLOPT_POST, 1L);
		curl_easy_setopt(c, CURLOPT_POSTFIELDS, body ? body : "");
		curl_easy_setopt(c, CURLOPT_POSTFIELDSIZE, (long)body_len);
	} else if (strcasecmp(method, "HEAD") == 0) {
		curl_easy_setopt(c, CURLOPT_NOBODY, 1L);
	}

	CURLcode cc = curl_easy_perform(c);
	long code = 0;
	curl_easy_getinfo(c, CURLINFO_RESPONSE_CODE, &code);
	out->status = (int)code;

	if (hdrs) curl_slist_free_all(hdrs);
	curl_pool_release(c);

	if (cc != CURLE_OK || ctx.overflow) {
		free(ctx.data);
		memset(out, 0, sizeof(*out));
		return -1;
	}
	if (!ctx.data) {
		ctx.data = calloc(1, 1);
	}
	out->body = ctx.data;
	out->body_len = ctx.len;
	return 0;
}

/* ---- Shared music helpers ---- */

char *fb_music_strdup(const char *s) {
	if (!s) s = "";
	size_t n = strlen(s) + 1;
	char *p = malloc(n);
	if (p) memcpy(p, s, n);
	return p;
}

void fb_music_trim(char *s) {
	if (!s) return;
	size_t n = strlen(s);
	size_t start = 0;
	while (start < n && isspace((unsigned char)s[start])) start++;
	while (n > start && isspace((unsigned char)s[n - 1])) n--;
	if (start > 0) memmove(s, s + start, n - start);
	s[n - start] = '\0';
}

void fb_music_url_decode(const char *src, char *dst, size_t cap, int plus_as_space) {
	if (!dst || cap == 0) return;
	if (!src) {
		dst[0] = '\0';
		return;
	}
	size_t n = 0;
	for (const char *p = src; *p && n + 1 < cap; p++) {
		if (plus_as_space && *p == '+') {
			dst[n++] = ' ';
		} else if (*p == '%' && isxdigit((unsigned char)p[1]) && isxdigit((unsigned char)p[2])) {
			int hi = hex_val(p[1]);
			int lo = hex_val(p[2]);
			dst[n++] = (char)((hi << 4) | lo);
			p += 2;
		} else {
			dst[n++] = *p;
		}
	}
	dst[n] = '\0';
}

void fb_music_artwork_hd(const char *raw, char *out, size_t cap) {
	if (!out || cap == 0) return;
	out[0] = '\0';
	if (!raw || !raw[0]) return;
	const char *p = raw;
	const char *match = NULL;
	const char *match_end = NULL;
	while (*p) {
		if (isdigit((unsigned char)*p)) {
			const char *d1 = p;
			while (isdigit((unsigned char)*p)) p++;
			if (*p == 'x' && isdigit((unsigned char)p[1])) {
				p++;
				while (isdigit((unsigned char)*p)) p++;
				if (p[0] == 'b' && p[1] == 'b') {
					match = d1;
					match_end = p + 2;
					break;
				}
			}
		} else {
			p++;
		}
	}
	if (!match) {
		snprintf(out, cap, "%s", raw);
		return;
	}
	size_t pre = (size_t)(match - raw);
	snprintf(out, cap, "%.*s600x600bb%s", (int)pre, raw, match_end);
}

const char *fb_music_album_type(const char *title) {
	if (!title) return "album";
	size_t n = strlen(title);
	while (n > 0 && isspace((unsigned char)title[n - 1])) n--;
	if (n >= 9 && strncasecmp(title + n - 9, " - single", 9) == 0) return "single";
	if (n >= 5 && strncasecmp(title + n - 5, " - ep", 5) == 0) return "ep";
	return "album";
}

int fb_music_is_explicit_edition(const char *explicitness) {
	if (!explicitness) return 0;
	return strcmp(explicitness, "explicit") == 0 || strcmp(explicitness, "cleaned") == 0;
}

void fb_music_build_stream_url(m_sb *sb, const char *id, const char *title,
                               const char *artist, int explicit_flag, int duration_sec) {
	m_sb_append(sb, "/api/music/playback/");
	m_sb_append_url_enc(sb, id ? id : "");
	m_sb_append(sb, "?title=");
	m_sb_append_url_enc(sb, title ? title : "");
	m_sb_append(sb, "&artist=");
	m_sb_append_url_enc(sb, artist ? artist : "");
	if (explicit_flag) m_sb_append(sb, "&explicit=1");
	if (duration_sec > 0) m_sb_appendf(sb, "&dur=%d", duration_sec);
}

void fb_music_norm_ascii(const char *src, char *out, size_t cap, int keep_spaces) {
	if (!out || cap == 0) return;
	out[0] = '\0';
	if (!src) return;
	size_t n = 0;
	int prev_space = 1;
	for (const unsigned char *p = (const unsigned char *)src; *p && n + 1 < cap; p++) {
		unsigned char c = *p;
		if (c < 0x80) {
			if (isalnum(c)) {
				out[n++] = (char)tolower(c);
				prev_space = 0;
			} else if (keep_spaces && !prev_space) {
				out[n++] = ' ';
				prev_space = 1;
			}
		} else {
			/* Keep non-ASCII UTF-8 bytes (e.g. non-Latin titles) as-is. */
			out[n++] = (char)c;
			prev_space = 0;
		}
	}
	if (keep_spaces && n > 0 && out[n - 1] == ' ') n--;
	out[n] = '\0';
}

int fb_music_contains_word_ci(const char *haystack, const char *word) {
	if (!haystack || !word || !word[0]) return 0;
	size_t wlen = strlen(word);
	const char *p = haystack;
	while (*p) {
		if (strncasecmp(p, word, wlen) == 0) {
			int left_ok = (p == haystack || !isalnum((unsigned char)p[-1]));
			int right_ok = (!isalnum((unsigned char)p[wlen]));
			if (left_ok && right_ok) return 1;
		}
		p++;
	}
	return 0;
}

int fb_music_send_json_cached(hw_app_http_resp *resp, int status, const char *json, const char *cache_ctrl) {
	if (cache_ctrl && cache_ctrl[0]) {
		char hdr[160];
		snprintf(hdr, sizeof(hdr), "Cache-Control: %s", cache_ctrl);
		fb_http_add_header(resp, hdr);
	}
	fb_http_set_json(resp, status, json ? json : "{}");
	return 1;
}

int fb_music_has_lastfm_key(char *out, size_t cap) {
	const char *v = getenv("LASTFM_API_KEY");
	if (!v || !v[0]) {
		if (out && cap > 0) out[0] = '\0';
		return 0;
	}
	if (out && cap > 0) {
		snprintf(out, cap, "%s", v);
		fb_music_trim(out);
		return out[0] != '\0';
	}
	return 1;
}

mj_val *fb_music_lastfm_call(const char *const *kv_pairs, size_t pair_count) {
	char key[128];
	if (!fb_music_has_lastfm_key(key, sizeof(key))) return NULL;
	m_sb url;
	m_sb_init(&url, 256);
	m_sb_append(&url, "https://ws.audioscrobbler.com/2.0/?api_key=");
	m_sb_append_url_enc(&url, key);
	m_sb_append(&url, "&format=json");
	for (size_t i = 0; i < pair_count; i++) {
		const char *k = kv_pairs[i * 2];
		const char *v = kv_pairs[i * 2 + 1];
		if (!k || !v) continue;
		m_sb_append(&url, "&");
		m_sb_append_url_enc(&url, k);
		m_sb_append(&url, "=");
		m_sb_append_url_enc(&url, v);
	}
	if (url.oom) {
		m_sb_free(&url);
		return NULL;
	}
	const char *hdrs[2] = { "Accept: application/json", "User-Agent: Fracital/2.0" };
	fb_music_http_resp hr;
	int rc = fb_music_http_request("GET", url.data, hdrs, 2, NULL, 0, HTTP_JSON_MAX, 8, &hr);
	m_sb_free(&url);
	if (rc != 0 || hr.status < 200 || hr.status >= 300 || !hr.body) {
		fb_music_http_resp_free(&hr);
		return NULL;
	}
	mj_val *root = mj_parse((const char *)hr.body, hr.body_len);
	fb_music_http_resp_free(&hr);
	if (!root || mj_obj_get(root, "error")) {
		mj_free(root);
		return NULL;
	}
	return root;
}

static mj_val *fetch_json_url(const char *url, const char *const *hdrs, size_t hdr_cnt, int timeout_sec) {
	fb_music_http_resp hr;
	if (fb_music_http_request("GET", url, hdrs, hdr_cnt, NULL, 0, HTTP_JSON_MAX, timeout_sec, &hr) != 0) {
		fb_music_http_resp_free(&hr);
		return NULL;
	}
	if (hr.status < 200 || hr.status >= 300 || !hr.body) {
		fb_music_http_resp_free(&hr);
		return NULL;
	}
	mj_val *root = mj_parse((const char *)hr.body, hr.body_len);
	fb_music_http_resp_free(&hr);
	return root;
}

/* ---- Thread-safe in-memory JSON caches ---- */

typedef struct cat_cache_slot {
	int active;
	char key[192];
	char *json;
	int64_t at_sec;
	int64_t ttl_sec;
} cat_cache_slot;

typedef struct dz_artist_info {
	int64_t id;
	char name[160];
	char pic_med[256];
	char pic_big[256];
	char pic_xl[256];
	int64_t fans;
} dz_artist_info;

typedef struct dz_artist_slot {
	int active;
	char key[160];
	int found;
	dz_artist_info artist;
	int64_t at_sec;
} dz_artist_slot;

typedef struct bio_slot {
	int active;
	char key[160];
	char *bio;
	int64_t at_sec;
} bio_slot;

typedef struct lfm_artist_slot {
	int active;
	char key[160];
	int64_t listeners;
	int64_t plays;
	int64_t at_sec;
	int64_t ttl_sec;
} lfm_artist_slot;

#define LFM_STAT_SLOTS     128
#define LFM_STAT_TTL_SEC   (6LL * 60LL * 60LL)
#define LFM_STAT_MISS_SEC  (30LL * 60LL)

static pthread_mutex_t g_cat_mu = PTHREAD_MUTEX_INITIALIZER;
static cat_cache_slot g_charts_cache;
static cat_cache_slot g_info_cache[CAT_CACHE_SLOTS];
static dz_artist_slot g_dz_artist_cache[CAT_CACHE_SLOTS];
static bio_slot g_bio_cache[CAT_CACHE_SLOTS];
static lfm_artist_slot g_lfm_artist_cache[LFM_STAT_SLOTS];

static int64_t now_epoch_sec(void) {
	return (int64_t)time(NULL);
}

static char *cache_get_json(cat_cache_slot *slots, size_t nslots, const char *key) {
	char *res = NULL;
	int64_t now = now_epoch_sec();
	pthread_mutex_lock(&g_cat_mu);
	for (size_t i = 0; i < nslots; i++) {
		if (slots[i].active && strcmp(slots[i].key, key) == 0) {
			if (now - slots[i].at_sec < slots[i].ttl_sec && slots[i].json) {
				res = fb_music_strdup(slots[i].json);
			}
			break;
		}
	}
	pthread_mutex_unlock(&g_cat_mu);
	return res;
}

static void cache_put_json(cat_cache_slot *slots, size_t nslots, const char *key,
                           const char *json, int64_t ttl_sec) {
	if (!key || !json) return;
	int64_t now = now_epoch_sec();
	pthread_mutex_lock(&g_cat_mu);
	size_t target = 0;
	int found = 0;
	int64_t oldest_t = INT64_MAX;
	for (size_t i = 0; i < nslots; i++) {
		if (slots[i].active && strcmp(slots[i].key, key) == 0) {
			target = i;
			found = 1;
			break;
		}
		if (!slots[i].active) {
			target = i;
			found = 1;
			break;
		}
		if (slots[i].at_sec < oldest_t) {
			oldest_t = slots[i].at_sec;
			target = i;
		}
	}
	(void)found;
	free(slots[target].json);
	slots[target].active = 1;
	snprintf(slots[target].key, sizeof(slots[target].key), "%s", key);
	slots[target].json = fb_music_strdup(json);
	slots[target].at_sec = now;
	slots[target].ttl_sec = ttl_sec;
	pthread_mutex_unlock(&g_cat_mu);
}

void fb_music_catalog_shutdown(void) {
	curl_pool_drain();
	pthread_mutex_lock(&g_cat_mu);
	free(g_charts_cache.json);
	memset(&g_charts_cache, 0, sizeof(g_charts_cache));
	for (size_t i = 0; i < CAT_CACHE_SLOTS; i++) {
		free(g_info_cache[i].json);
		g_info_cache[i].json = NULL;
		g_info_cache[i].active = 0;
		g_dz_artist_cache[i].active = 0;
		free(g_bio_cache[i].bio);
		g_bio_cache[i].bio = NULL;
		g_bio_cache[i].active = 0;
	}
	for (size_t i = 0; i < LFM_STAT_SLOTS; i++) {
		g_lfm_artist_cache[i].active = 0;
	}
	pthread_mutex_unlock(&g_cat_mu);
}

/* ---- Track, Album, Artist models + Ranking (port of src/server/music-rank.ts) ---- */

typedef struct m_track {
	char id[64];
	char title[256];
	char artist[256];
	char artist_id[64];
	char album[256];
	char album_id[64];
	int duration;
	char artwork[512];
	char preview_url[512];
	int explicit_flag;
	double popularity;
	char release_date[48]; /* unused on tracks, kept clean */
} m_track;

typedef struct m_album {
	char id[64];
	char title[256];
	char artist[256];
	char artist_id[64];
	char artwork[512];
	int track_count;
	char release_date[48];
	char type[16];
	int explicit_flag;
} m_album;

typedef struct m_artist {
	char id[64];
	char name[256];
	char picture[512];
	char banner[512];
	int64_t fans;
} m_artist;

static void append_track_json(m_sb *sb, const m_track *t) {
	m_sb_append(sb, "{\"id\":");
	m_sb_append_json_str(sb, t->id);
	m_sb_append(sb, ",\"title\":");
	m_sb_append_json_str(sb, t->title);
	m_sb_append(sb, ",\"artist\":");
	m_sb_append_json_str(sb, t->artist);
	if (t->artist_id[0]) {
		m_sb_append(sb, ",\"artistId\":");
		m_sb_append_json_str(sb, t->artist_id);
	}
	if (t->album[0]) {
		m_sb_append(sb, ",\"album\":");
		m_sb_append_json_str(sb, t->album);
	}
	if (t->album_id[0]) {
		m_sb_append(sb, ",\"albumId\":");
		m_sb_append_json_str(sb, t->album_id);
	}
	m_sb_appendf(sb, ",\"duration\":%d,\"artwork\":", t->duration);
	m_sb_append_json_str(sb, t->artwork);
	m_sb_append(sb, ",\"streamUrl\":");
	m_sb url;
	m_sb_init(&url, 256);
	const char *play_id = (strncmp(t->id, "dz-", 3) == 0) ? (t->id + 3) : t->id;
	fb_music_build_stream_url(&url, play_id, t->title, t->artist, t->explicit_flag, t->duration);
	m_sb_append_json_str(sb, url.data ? url.data : "");
	m_sb_free(&url);
	m_sb_append(sb, ",\"previewUrl\":");
	m_sb_append_json_str(sb, t->preview_url);
	m_sb_appendf(sb, ",\"explicit\":%s}", t->explicit_flag ? "true" : "false");
}

static void append_album_json(m_sb *sb, const m_album *a, int include_explicit) {
	m_sb_append(sb, "{\"id\":");
	m_sb_append_json_str(sb, a->id);
	m_sb_append(sb, ",\"title\":");
	m_sb_append_json_str(sb, a->title);
	m_sb_append(sb, ",\"artist\":");
	m_sb_append_json_str(sb, a->artist);
	if (a->artist_id[0]) {
		m_sb_append(sb, ",\"artistId\":");
		m_sb_append_json_str(sb, a->artist_id);
	}
	m_sb_append(sb, ",\"artwork\":");
	m_sb_append_json_str(sb, a->artwork);
	if (a->track_count > 0) m_sb_appendf(sb, ",\"trackCount\":%d", a->track_count);
	if (a->release_date[0]) {
		m_sb_append(sb, ",\"releaseDate\":");
		m_sb_append_json_str(sb, a->release_date);
	}
	m_sb_append(sb, ",\"type\":");
	m_sb_append_json_str(sb, a->type[0] ? a->type : "album");
	if (include_explicit) {
		m_sb_appendf(sb, ",\"explicit\":%s", a->explicit_flag ? "true" : "false");
	}
	m_sb_append(sb, "}");
}

static size_t split_tokens(const char *s, char tokens[][48], size_t max_tok) {
	char norm[512];
	fb_music_norm_ascii(s, norm, sizeof(norm), 1);
	size_t n = 0;
	const char *p = norm;
	while (*p && n < max_tok) {
		while (*p == ' ') p++;
		if (!*p) break;
		const char *end = strchr(p, ' ');
		size_t tlen = end ? (size_t)(end - p) : strlen(p);
		if (tlen > 0) {
			size_t copy = tlen < 47 ? tlen : 47;
			memcpy(tokens[n], p, copy);
			tokens[n][copy] = '\0';
			n++;
		}
		if (!end) break;
		p = end + 1;
	}
	return n;
}

static int edit_dist(const char *a, const char *b) {
	size_t la = strlen(a);
	size_t lb = strlen(b);
	if (strcmp(a, b) == 0) return 0;
	if (la == 0 || lb == 0) return (int)(la > lb ? la : lb);
	if (la > 47 || lb > 47) return 99;
	int prev[48], cur[48];
	for (size_t j = 0; j <= lb; j++) prev[j] = (int)j;
	for (size_t i = 1; i <= la; i++) {
		cur[0] = (int)i;
		for (size_t j = 1; j <= lb; j++) {
			int del = prev[j] + 1;
			int ins = cur[j - 1] + 1;
			int sub = prev[j - 1] + (a[i - 1] == b[j - 1] ? 0 : 1);
			int m = del < ins ? del : ins;
			cur[j] = m < sub ? m : sub;
		}
		memcpy(prev, cur, (lb + 1) * sizeof(int));
	}
	return prev[lb];
}

static int token_eq(const char *a, const char *b) {
	if (strcmp(a, b) == 0) return 1;
	size_t la = strlen(a), lb = strlen(b);
	size_t mn = la < lb ? la : lb;
	return mn >= 5 && edit_dist(a, b) <= 1;
}

static int has_token(char hay[][48], size_t hay_n, const char *needle) {
	for (size_t i = 0; i < hay_n; i++) {
		if (token_eq(hay[i], needle)) return 1;
	}
	return 0;
}

static double query_score(const char *query, const char *title, const char *artist, const char *album) {
	char want[24][48], t_tok[32][48], a_tok[32][48], al_tok[32][48];
	size_t wn = split_tokens(query, want, 24);
	if (wn == 0) return 0.0;
	size_t tn = split_tokens(title, t_tok, 32);
	size_t an = split_tokens(artist, a_tok, 32);
	size_t aln = split_tokens(album ? album : "", al_tok, 32);

	double credited = 0.0, total = 0.0;
	for (size_t i = 0; i < wn; i++) {
		double w = (double)strlen(want[i]);
		total += w;
		if (has_token(t_tok, tn, want[i])) credited += w;
		else if (has_token(a_tok, an, want[i])) credited += w * 0.95;
		else if (has_token(al_tok, aln, want[i])) credited += w * 0.55;
	}
	double coverage = credited / (total > 0.0 ? total : 1.0);
	double title_chars = 0.0, noise = 0.0;
	for (size_t i = 0; i < tn; i++) {
		double w = (double)strlen(t_tok[i]);
		title_chars += w;
		if (!has_token(want, wn, t_tok[i])) noise += w;
	}
	if (title_chars <= 0.0) title_chars = 1.0;
	return coverage - (noise / title_chars) * 0.18;
}

static int has_any_phrase(const char *s, const char *const *phrases, size_t n) {
	if (!s || !s[0]) return 0;
	for (size_t i = 0; i < n; i++) {
		if (fb_music_contains_word_ci(s, phrases[i])) return 1;
	}
	return 0;
}

static int is_junk_field(const char *query, const char *f1, const char *f2, const char *f3) {
	static const char *const k_junk[] = {
		"karaoke", "tribute", "originally performed", "in the style of",
		"made famous", "cover version", "covered by", "8-bit", "8 bit", "8bit",
		"ringtone", "lullaby version", "music box version", "workout remix"
	};
	size_t n = sizeof(k_junk) / sizeof(k_junk[0]);
	if (has_any_phrase(query, k_junk, n)) return 0;
	return has_any_phrase(f1, k_junk, n) || has_any_phrase(f2, k_junk, n) || has_any_phrase(f3, k_junk, n);
}

static int is_cover_track(const char *query, const char *artist, const char *album) {
	static const char *const k_cover_act[] = {
		"string quartet", "piano tribute", "piano dreamers", "piano cover",
		"piano covers", "piano version", "lullaby", "lullabies", "rendition",
		"renditions", "performs", "tribute", "music box", "rockabye",
		"kidz bop", "8-bit", "8 bit", "8bit", "midi", "karaoke",
		"in the style of", "made famous", "as made popular"
	};
	static const char *const k_cover_rel[] = {
		"string quartet", "quartet", "orchestra", "piano tribute", "piano dreamers",
		"piano cover", "piano covers", "piano version", "lullaby", "lullabies",
		"rendition", "renditions", "performs", "tribute", "instrumental",
		"instrumentals", "music box", "rockabye", "kidz bop", "8-bit", "8 bit", "8bit",
		"midi", "cover", "covers", "karaoke", "in the style of", "made famous",
		"as made popular"
	};
	if (has_any_phrase(query, k_cover_rel, sizeof(k_cover_rel) / sizeof(k_cover_rel[0]))) return 0;
	return has_any_phrase(artist, k_cover_act, sizeof(k_cover_act) / sizeof(k_cover_act[0])) ||
	       has_any_phrase(album, k_cover_rel, sizeof(k_cover_rel) / sizeof(k_cover_rel[0]));
}

typedef struct scored_idx {
	size_t idx;
	double score;
} scored_idx;

static int cmp_scored_desc(const void *a, const void *b) {
	const scored_idx *sa = a;
	const scored_idx *sb = b;
	if (sb->score > sa->score) return 1;
	if (sb->score < sa->score) return -1;
	return (sa->idx > sb->idx) ? 1 : (sa->idx < sb->idx ? -1 : 0);
}

static size_t rank_tracks(const char *query, m_track *tracks, size_t n, m_track *out, size_t max_out) {
	if (n == 0) return 0;
	scored_idx *sc = calloc(n, sizeof(scored_idx));
	if (!sc) return 0;
	size_t sc_n = 0;
	for (size_t i = 0; i < n; i++) {
		if (is_junk_field(query, tracks[i].title, tracks[i].artist, tracks[i].album)) continue;
		double s = query_score(query, tracks[i].title, tracks[i].artist, tracks[i].album);
		s += ((double)(n - i) / (double)n) * 0.05;
		if (is_cover_track(query, tracks[i].artist, tracks[i].album)) s -= 0.3;
		if (tracks[i].popularity > 0.0) {
			double ratio = log10(1.0 + tracks[i].popularity) / 6.0;
			if (ratio > 1.0) ratio = 1.0;
			s += 0.25 * ratio;
		}
		if (s >= 0.45) {
			sc[sc_n].idx = i;
			sc[sc_n].score = s;
			sc_n++;
		}
	}
	qsort(sc, sc_n, sizeof(scored_idx), cmp_scored_desc);

	size_t out_n = 0;
	char (*keys)[256] = calloc(sc_n > 0 ? sc_n : 1, 256);
	for (size_t k = 0; k < sc_n && keys; k++) {
		const m_track *tr = &tracks[sc[k].idx];
		char nt[120], na[120], comb[256];
		fb_music_norm_ascii(tr->title, nt, sizeof(nt), 1);
		fb_music_norm_ascii(tr->artist, na, sizeof(na), 1);
		snprintf(comb, sizeof(comb), "%s|%s", nt, na);

		int existing = -1;
		for (size_t j = 0; j < out_n; j++) {
			if (strcmp(keys[j], comb) == 0) {
				existing = (int)j;
				break;
			}
		}
		if (existing < 0) {
			if (out_n >= max_out) continue;
			snprintf(keys[out_n], 256, "%s", comb);
			out[out_n++] = *tr;
		} else {
			const m_track *kept = &out[existing];
			int kept_single = (strcmp(fb_music_album_type(kept->album), "album") != 0);
			int tr_album = (strcmp(fb_music_album_type(tr->album), "album") == 0);
			if ((kept_single && tr_album) || (!kept->album_id[0] && tr->album_id[0])) {
				out[existing] = *tr;
			}
		}
	}
	free(keys);
	free(sc);
	return out_n;
}

static size_t rank_albums(const char *query, const m_album *albums, size_t n, m_album *out, size_t max_out) {
	if (n == 0) return 0;
	scored_idx *sc = calloc(n, sizeof(scored_idx));
	if (!sc) return 0;
	size_t sc_n = 0;
	for (size_t i = 0; i < n; i++) {
		if (is_junk_field(query, albums[i].title, albums[i].artist, NULL)) continue;
		double s = query_score(query, albums[i].title, albums[i].artist, NULL) + ((double)(n - i) / (double)n) * 0.05;
		if (s >= 0.45) {
			sc[sc_n].idx = i;
			sc[sc_n].score = s;
			sc_n++;
		}
	}
	qsort(sc, sc_n, sizeof(scored_idx), cmp_scored_desc);

	size_t out_n = 0;
	char (*keys)[256] = calloc(sc_n > 0 ? sc_n : 1, 256);
	for (size_t k = 0; k < sc_n && keys && out_n < max_out; k++) {
		const m_album *al = &albums[sc[k].idx];
		char nt[120], na[120], comb[256];
		fb_music_norm_ascii(al->title, nt, sizeof(nt), 1);
		fb_music_norm_ascii(al->artist, na, sizeof(na), 1);
		snprintf(comb, sizeof(comb), "%s|%s", nt, na);
		int dup = 0;
		for (size_t j = 0; j < out_n; j++) {
			if (strcmp(keys[j], comb) == 0) {
				dup = 1;
				break;
			}
		}
		if (!dup) {
			snprintf(keys[out_n], 256, "%s", comb);
			out[out_n++] = *al;
		}
	}
	free(keys);
	free(sc);
	return out_n;
}

static size_t rank_artists(const char *query, const m_artist *artists, size_t n, m_artist *out, size_t max_out) {
	if (n == 0) return 0;
	scored_idx *sc = calloc(n, sizeof(scored_idx));
	if (!sc) return 0;
	size_t sc_n = 0;
	for (size_t i = 0; i < n; i++) {
		double s = query_score(query, artists[i].name, "", NULL) + ((double)(n - i) / (double)n) * 0.05;
		if (s >= 0.5) {
			sc[sc_n].idx = i;
			sc[sc_n].score = s;
			sc_n++;
		}
	}
	qsort(sc, sc_n, sizeof(scored_idx), cmp_scored_desc);
	size_t out_n = 0;
	for (size_t i = 0; i < sc_n && out_n < max_out; i++) {
		out[out_n++] = artists[sc[i].idx];
	}
	free(sc);
	return out_n;
}

/* ---- Deezer helpers ---- */

static void parse_dz_artist_obj(const mj_val *o, dz_artist_info *out) {
	memset(out, 0, sizeof(*out));
	out->id = mj_i64(mj_obj_get(o, "id"), 0);
	snprintf(out->name, sizeof(out->name), "%s", mj_str(mj_obj_get(o, "name"), ""));
	snprintf(out->pic_med, sizeof(out->pic_med), "%s", mj_str(mj_obj_get(o, "picture_medium"), ""));
	snprintf(out->pic_big, sizeof(out->pic_big), "%s", mj_str(mj_obj_get(o, "picture_big"), ""));
	snprintf(out->pic_xl, sizeof(out->pic_xl), "%s", mj_str(mj_obj_get(o, "picture_xl"), ""));
	out->fans = mj_i64(mj_obj_get(o, "nb_fan"), 0);
}

static int dz_find_artist(const char *name, dz_artist_info *out) {
	if (!name || !name[0]) return 0;
	char key[160];
	snprintf(key, sizeof(key), "%.159s", name);
	for (char *p = key; *p; p++) *p = (char)tolower((unsigned char)*p);
	fb_music_trim(key);
	if (!key[0]) return 0;

	int64_t now = now_epoch_sec();
	pthread_mutex_lock(&g_cat_mu);
	for (size_t i = 0; i < CAT_CACHE_SLOTS; i++) {
		if (g_dz_artist_cache[i].active && strcmp(g_dz_artist_cache[i].key, key) == 0 &&
		    now - g_dz_artist_cache[i].at_sec < ARTIST_TTL_SEC) {
			int found = g_dz_artist_cache[i].found;
			if (found) *out = g_dz_artist_cache[i].artist;
			pthread_mutex_unlock(&g_cat_mu);
			return found;
		}
	}
	pthread_mutex_unlock(&g_cat_mu);

	m_sb url;
	m_sb_init(&url, 256);
	m_sb_append(&url, "https://api.deezer.com/search/artist?q=");
	m_sb_append_url_enc(&url, name);
	m_sb_append(&url, "&limit=10");
	const char *hdrs[1] = { "Accept: application/json" };
	mj_val *root = url.oom ? NULL : fetch_json_url(url.data, hdrs, 1, 8);
	m_sb_free(&url);
	if (!root || mj_obj_get(root, "error")) {
		mj_free(root);
		return 0;
	}

	const mj_val *data = mj_obj_get(root, "data");
	size_t n = mj_arr_len(data);
	char want_plain[160];
	fb_music_norm_ascii(name, want_plain, sizeof(want_plain), 0);

	dz_artist_info best;
	memset(&best, 0, sizeof(best));
	int has_exact = 0, has_any = 0;
	for (size_t i = 0; i < n; i++) {
		const mj_val *item = mj_arr_get(data, i);
		dz_artist_info cand;
		parse_dz_artist_obj(item, &cand);
		if (!cand.name[0]) continue;
		char got_plain[160];
		fb_music_norm_ascii(cand.name, got_plain, sizeof(got_plain), 0);
		if (strcmp(got_plain, want_plain) == 0) {
			if (!has_exact || cand.fans > best.fans) {
				best = cand;
				has_exact = 1;
				has_any = 1;
			}
		} else if (!has_exact && !has_any) {
			best = cand;
			has_any = 1;
		}
	}
	mj_free(root);

	pthread_mutex_lock(&g_cat_mu);
	size_t slot = 0;
	int64_t oldest = INT64_MAX;
	for (size_t i = 0; i < CAT_CACHE_SLOTS; i++) {
		if (!g_dz_artist_cache[i].active || strcmp(g_dz_artist_cache[i].key, key) == 0) {
			slot = i;
			break;
		}
		if (g_dz_artist_cache[i].at_sec < oldest) {
			oldest = g_dz_artist_cache[i].at_sec;
			slot = i;
		}
	}
	g_dz_artist_cache[slot].active = 1;
	snprintf(g_dz_artist_cache[slot].key, sizeof(g_dz_artist_cache[slot].key), "%s", key);
	g_dz_artist_cache[slot].found = has_any;
	g_dz_artist_cache[slot].artist = best;
	g_dz_artist_cache[slot].at_sec = now;
	pthread_mutex_unlock(&g_cat_mu);

	if (has_any) *out = best;
	return has_any;
}

static void parse_dz_track(const mj_val *o, m_track *t) {
	memset(t, 0, sizeof(*t));
	int64_t id = mj_i64(mj_obj_get(o, "id"), 0);
	snprintf(t->id, sizeof(t->id), "dz-%lld", (long long)id);
	const char *ts = mj_str(mj_obj_get(o, "title_short"), "");
	const char *tf = mj_str(mj_obj_get(o, "title"), "");
	snprintf(t->title, sizeof(t->title), "%s", ts[0] ? ts : tf);
	const mj_val *art = mj_obj_get(o, "artist");
	snprintf(t->artist, sizeof(t->artist), "%s", mj_str(mj_obj_get(art, "name"), ""));
	const mj_val *alb = mj_obj_get(o, "album");
	snprintf(t->album, sizeof(t->album), "%s", mj_str(mj_obj_get(alb, "title"), ""));
	t->duration = (int)mj_i64(mj_obj_get(o, "duration"), 0);
	const char *cxl = mj_str(mj_obj_get(alb, "cover_xl"), "");
	const char *cbig = mj_str(mj_obj_get(alb, "cover_big"), "");
	const char *cmed = mj_str(mj_obj_get(alb, "cover_medium"), "");
	snprintf(t->artwork, sizeof(t->artwork), "%s", cxl[0] ? cxl : (cbig[0] ? cbig : cmed));
	snprintf(t->preview_url, sizeof(t->preview_url), "%s", mj_str(mj_obj_get(o, "preview"), ""));
	t->explicit_flag = mj_bool(mj_obj_get(o, "explicit_lyrics"), 0);
	t->popularity = mj_num(mj_obj_get(o, "rank"), 0.0);
}

static size_t dz_search_tracks(const char *query, size_t limit, m_track *out, size_t max_out) {
	m_sb url;
	m_sb_init(&url, 256);
	m_sb_append(&url, "https://api.deezer.com/search?q=");
	m_sb_append_url_enc(&url, query);
	m_sb_appendf(&url, "&limit=%zu", limit);
	const char *hdrs[1] = { "Accept: application/json" };
	mj_val *root = url.oom ? NULL : fetch_json_url(url.data, hdrs, 1, 8);
	m_sb_free(&url);
	if (!root) return 0;

	const mj_val *data = mj_obj_get(root, "data");
	size_t n = mj_arr_len(data);
	size_t count = 0;
	for (size_t i = 0; i < n && count < max_out; i++) {
		m_track tr;
		parse_dz_track(mj_arr_get(data, i), &tr);
		if (!tr.title[0] || !tr.artist[0]) continue;
		out[count++] = tr;
	}
	mj_free(root);
	return count;
}

static int parse_itunes_track(const mj_val *item, const char *fallback_artwork, m_track *t) {
	const char *wt = mj_str(mj_obj_get(item, "wrapperType"), "");
	const char *kd = mj_str(mj_obj_get(item, "kind"), "");
	const char *tn = mj_str(mj_obj_get(item, "trackName"), "");
	const char *an = mj_str(mj_obj_get(item, "artistName"), "");
	if (strcmp(wt, "track") != 0 || strcmp(kd, "song") != 0 || !tn[0] || !an[0]) return 0;

	memset(t, 0, sizeof(*t));
	int64_t tid = mj_i64(mj_obj_get(item, "trackId"), 0);
	int64_t aid = mj_i64(mj_obj_get(item, "artistId"), 0);
	int64_t cid = mj_i64(mj_obj_get(item, "collectionId"), 0);
	snprintf(t->id, sizeof(t->id), "%lld", (long long)tid);
	snprintf(t->title, sizeof(t->title), "%s", tn);
	snprintf(t->artist, sizeof(t->artist), "%s", an);
	if (aid > 0) snprintf(t->artist_id, sizeof(t->artist_id), "%lld", (long long)aid);
	snprintf(t->album, sizeof(t->album), "%s", mj_str(mj_obj_get(item, "collectionName"), ""));
	if (cid > 0) snprintf(t->album_id, sizeof(t->album_id), "%lld", (long long)cid);
	double ms = mj_num(mj_obj_get(item, "trackTimeMillis"), 0.0);
	t->duration = (int)llround(ms / 1000.0);
	fb_music_artwork_hd(mj_str(mj_obj_get(item, "artworkUrl100"), ""), t->artwork, sizeof(t->artwork));
	if (!t->artwork[0] && fallback_artwork) {
		snprintf(t->artwork, sizeof(t->artwork), "%s", fallback_artwork);
	}
	snprintf(t->preview_url, sizeof(t->preview_url), "%s", mj_str(mj_obj_get(item, "previewUrl"), ""));
	t->explicit_flag = fb_music_is_explicit_edition(mj_str(mj_obj_get(item, "trackExplicitness"), ""));
	return 1;
}

static int parse_itunes_album(const mj_val *item, m_album *a) {
	const char *wt = mj_str(mj_obj_get(item, "wrapperType"), "");
	const char *cn = mj_str(mj_obj_get(item, "collectionName"), "");
	if (strcmp(wt, "collection") != 0 || !cn[0]) return 0;

	memset(a, 0, sizeof(*a));
	int64_t cid = mj_i64(mj_obj_get(item, "collectionId"), 0);
	int64_t aid = mj_i64(mj_obj_get(item, "artistId"), 0);
	snprintf(a->id, sizeof(a->id), "%lld", (long long)cid);
	snprintf(a->title, sizeof(a->title), "%s", cn);
	snprintf(a->artist, sizeof(a->artist), "%s", mj_str(mj_obj_get(item, "artistName"), ""));
	if (aid > 0) snprintf(a->artist_id, sizeof(a->artist_id), "%lld", (long long)aid);
	fb_music_artwork_hd(mj_str(mj_obj_get(item, "artworkUrl100"), ""), a->artwork, sizeof(a->artwork));
	a->track_count = (int)mj_i64(mj_obj_get(item, "trackCount"), 0);
	snprintf(a->release_date, sizeof(a->release_date), "%s", mj_str(mj_obj_get(item, "releaseDate"), ""));
	snprintf(a->type, sizeof(a->type), "%s", fb_music_album_type(cn));
	a->explicit_flag = fb_music_is_explicit_edition(mj_str(mj_obj_get(item, "collectionExplicitness"), ""));
	return 1;
}

/* ---- Route 1: GET /api/music/charts ---- */

static int handle_charts(const hw_app_http_req *req, hw_app_http_resp *resp) {
	char lim_s[16] = { 0 };
	int limit = 25;
	if (fb_query_param(req->query, "limit", lim_s, sizeof(lim_s))) {
		int v = atoi(lim_s);
		if (v >= 1) limit = v > 50 ? 50 : v;
	}

	int64_t now = now_epoch_sec();
	pthread_mutex_lock(&g_cat_mu);
	if (g_charts_cache.active && g_charts_cache.json &&
	    now - g_charts_cache.at_sec < CHARTS_TTL_SEC) {
		char *hit = fb_music_strdup(g_charts_cache.json);
		pthread_mutex_unlock(&g_cat_mu);
		if (hit) {
			fb_music_send_json_cached(resp, 200, hit, NULL);
			free(hit);
			return 1;
		}
	}
	pthread_mutex_unlock(&g_cat_mu);

	char feed_url[192];
	snprintf(feed_url, sizeof(feed_url),
	         "https://rss.marketingtools.apple.com/api/v2/us/music/most-played/%d/songs.json", limit);
	const char *hdrs[1] = { "Accept: application/json" };
	mj_val *feed = fetch_json_url(feed_url, hdrs, 1, 10);
	const mj_val *results = mj_obj_get(mj_obj_get(feed, "feed"), "results");
	size_t n_ids = mj_arr_len(results);
	if (!feed || n_ids == 0) {
		mj_free(feed);
		return fb_music_send_json_cached(resp, 502, "{\"error\":\"Empty charts feed\"}", NULL);
	}

	m_sb lookup_url;
	m_sb_init(&lookup_url, 512);
	m_sb_append(&lookup_url, "https://itunes.apple.com/lookup?id=");
	char (*ids)[32] = calloc(n_ids, 32);
	size_t id_count = 0;
	for (size_t i = 0; i < n_ids && ids; i++) {
		const char *id = mj_str(mj_obj_get(mj_arr_get(results, i), "id"), "");
		if (!id[0]) continue;
		if (id_count > 0) m_sb_append(&lookup_url, ",");
		m_sb_append_url_enc(&lookup_url, id);
		snprintf(ids[id_count++], 32, "%s", id);
	}
	m_sb_append(&lookup_url, "&entity=song");
	mj_free(feed);

	mj_val *lookup = (!lookup_url.oom && id_count > 0) ? fetch_json_url(lookup_url.data, hdrs, 1, 10) : NULL;
	m_sb_free(&lookup_url);
	if (!lookup) {
		free(ids);
		return fb_music_send_json_cached(resp, 502, "{\"error\":\"Charts lookup failed\"}", NULL);
	}

	const mj_val *lres = mj_obj_get(lookup, "results");
	size_t lres_n = mj_arr_len(lres);

	m_track *tracks = calloc(id_count > 0 ? id_count : 1, sizeof(m_track));
	size_t tcount = 0;
	m_album albums[12];
	size_t acount = 0;

	if (tracks && ids) {
		for (size_t i = 0; i < id_count; i++) {
			for (size_t j = 0; j < lres_n; j++) {
				const mj_val *item = mj_arr_get(lres, j);
				m_track tr;
				if (!parse_itunes_track(item, NULL, &tr)) continue;
				if (strcmp(tr.id, ids[i]) != 0) continue;
				tracks[tcount++] = tr;
				if (tr.album_id[0] && acount < 12) {
					int seen = 0;
					for (size_t k = 0; k < acount; k++) {
						if (strcmp(albums[k].id, tr.album_id) == 0) {
							seen = 1;
							break;
						}
					}
					if (!seen) {
						memset(&albums[acount], 0, sizeof(m_album));
						snprintf(albums[acount].id, sizeof(albums[acount].id), "%s", tr.album_id);
						snprintf(albums[acount].title, sizeof(albums[acount].title), "%s", tr.album);
						snprintf(albums[acount].artist, sizeof(albums[acount].artist), "%s", tr.artist);
						snprintf(albums[acount].artwork, sizeof(albums[acount].artwork), "%s", tr.artwork);
						acount++;
					}
				}
				break;
			}
		}
	}
	free(ids);
	mj_free(lookup);

	m_sb out;
	m_sb_init(&out, 4096);
	m_sb_append(&out, "{\"tracks\":[");
	for (size_t i = 0; i < tcount; i++) {
		if (i > 0) m_sb_append(&out, ",");
		append_track_json(&out, &tracks[i]);
	}
	m_sb_append(&out, "],\"albums\":[");
	for (size_t i = 0; i < acount; i++) {
		if (i > 0) m_sb_append(&out, ",");
		m_sb_append(&out, "{\"id\":");
		m_sb_append_json_str(&out, albums[i].id);
		m_sb_append(&out, ",\"title\":");
		m_sb_append_json_str(&out, albums[i].title);
		m_sb_append(&out, ",\"artist\":");
		m_sb_append_json_str(&out, albums[i].artist);
		m_sb_append(&out, ",\"artwork\":");
		m_sb_append_json_str(&out, albums[i].artwork);
		m_sb_append(&out, "}");
	}
	m_sb_append(&out, "]}");
	free(tracks);

	if (!out.oom) {
		pthread_mutex_lock(&g_cat_mu);
		free(g_charts_cache.json);
		g_charts_cache.active = 1;
		g_charts_cache.json = fb_music_strdup(out.data);
		g_charts_cache.at_sec = now_epoch_sec();
		g_charts_cache.ttl_sec = CHARTS_TTL_SEC;
		pthread_mutex_unlock(&g_cat_mu);
		fb_music_send_json_cached(resp, 200, out.data, NULL);
	} else {
		fb_music_send_json_cached(resp, 500, "{\"error\":\"Out of memory\"}", NULL);
	}
	m_sb_free(&out);
	return 1;
}

/* ---- Route 2: GET /api/music/search ---- */

static int handle_search(const hw_app_http_req *req, hw_app_http_resp *resp) {
	char q[256] = { 0 };
	if (!fb_query_param(req->query, "q", q, sizeof(q))) {
		return fb_music_send_json_cached(resp, 200, "{\"tracks\":[],\"albums\":[],\"artists\":[]}", NULL);
	}
	fb_music_trim(q);
	if (!q[0]) {
		return fb_music_send_json_cached(resp, 200, "{\"tracks\":[],\"albums\":[],\"artists\":[]}", NULL);
	}

	char brief_s[16] = { 0 };
	int brief = (fb_query_param(req->query, "brief", brief_s, sizeof(brief_s)) && strcmp(brief_s, "1") == 0);
	char lim_s[16] = { 0 };
	int max_limit = brief ? 8 : 50;
	int limit = 24;
	if (fb_query_param(req->query, "limit", lim_s, sizeof(lim_s))) {
		int v = atoi(lim_s);
		if (v >= 1) limit = v;
	}
	if (limit > max_limit) limit = max_limit;

	const char *hdrs[1] = { "Accept: application/json" };

	m_sb url;
	m_sb_init(&url, 256);
	m_sb_append(&url, "https://itunes.apple.com/search?term=");
	m_sb_append_url_enc(&url, q);
	m_sb_appendf(&url, "&entity=song&limit=%d&country=US", limit);
	mj_val *song_cat = url.oom ? NULL : fetch_json_url(url.data, hdrs, 1, 10);
	m_sb_free(&url);
	if (!song_cat) {
		return fb_music_send_json_cached(resp, 502, "{\"error\":\"iTunes search failed\"}", NULL);
	}

	mj_val *album_cat = NULL;
	mj_val *artist_cat = NULL;
	if (!brief) {
		m_sb_init(&url, 256);
		m_sb_append(&url, "https://itunes.apple.com/search?term=");
		m_sb_append_url_enc(&url, q);
		m_sb_append(&url, "&entity=album&limit=24&country=US");
		album_cat = url.oom ? NULL : fetch_json_url(url.data, hdrs, 1, 10);
		m_sb_free(&url);

		m_sb_init(&url, 256);
		m_sb_append(&url, "https://itunes.apple.com/search?term=");
		m_sb_append_url_enc(&url, q);
		m_sb_append(&url, "&entity=musicArtist&limit=12&country=US");
		artist_cat = url.oom ? NULL : fetch_json_url(url.data, hdrs, 1, 10);
		m_sb_free(&url);
	}

	const mj_val *song_res = mj_obj_get(song_cat, "results");
	size_t it_song_n = mj_arr_len(song_res);
	size_t dz_cap = brief ? 8 : 25;
	m_track *raw_tracks = calloc(it_song_n + dz_cap + 1, sizeof(m_track));
	size_t raw_t_n = 0;
	size_t it_parsed_n = 0;

	if (raw_tracks) {
		for (size_t i = 0; i < it_song_n; i++) {
			if (parse_itunes_track(mj_arr_get(song_res, i), NULL, &raw_tracks[raw_t_n])) {
				raw_t_n++;
			}
		}
		it_parsed_n = raw_t_n;
		raw_t_n += dz_search_tracks(q, dz_cap, raw_tracks + raw_t_n, dz_cap);
	}
	mj_free(song_cat);

	m_track *ranked_tracks = calloc(raw_t_n > 0 ? raw_t_n : 1, sizeof(m_track));
	size_t ranked_t_n = raw_tracks && ranked_tracks ? rank_tracks(q, raw_tracks, raw_t_n, ranked_tracks, raw_t_n) : 0;

	m_album *ranked_albums = NULL;
	size_t ranked_al_n = 0;
	if (album_cat) {
		const mj_val *al_res = mj_obj_get(album_cat, "results");
		size_t al_n = mj_arr_len(al_res);
		m_album *raw_albums = calloc(al_n > 0 ? al_n : 1, sizeof(m_album));
		ranked_albums = calloc(al_n > 0 ? al_n : 1, sizeof(m_album));
		size_t raw_al_n = 0;
		if (raw_albums && ranked_albums) {
			for (size_t i = 0; i < al_n; i++) {
				if (parse_itunes_album(mj_arr_get(al_res, i), &raw_albums[raw_al_n])) raw_al_n++;
			}
			ranked_al_n = rank_albums(q, raw_albums, raw_al_n, ranked_albums, raw_al_n);
		}
		free(raw_albums);
		mj_free(album_cat);
	}

	m_artist raw_artists[16];
	size_t raw_ar_n = 0;
	if (brief) {
		/* Brief search: derive up to 3 unique artists from iTunes tracks and enrich with Deezer PFPs. */
		m_artist cand[32];
		size_t cand_n = 0;
		for (size_t i = 0; i < it_parsed_n && raw_tracks && cand_n < 32; i++) {
			const m_track *tr = &raw_tracks[i];
			if (!tr->artist_id[0] || !tr->artist[0]) continue;
			char low[256];
			snprintf(low, sizeof(low), "%s", tr->artist);
			for (char *p = low; *p; p++) *p = (char)tolower((unsigned char)*p);
			fb_music_trim(low);
			int dup = 0;
			for (size_t j = 0; j < cand_n; j++) {
				char prev[256];
				snprintf(prev, sizeof(prev), "%s", cand[j].name);
				for (char *p = prev; *p; p++) *p = (char)tolower((unsigned char)*p);
				fb_music_trim(prev);
				if (strcmp(prev, low) == 0) {
					dup = 1;
					break;
				}
			}
			if (!dup) {
				memset(&cand[cand_n], 0, sizeof(m_artist));
				snprintf(cand[cand_n].id, sizeof(cand[cand_n].id), "%s", tr->artist_id);
				snprintf(cand[cand_n].name, sizeof(cand[cand_n].name), "%s", tr->artist);
				cand_n++;
			}
		}
		m_artist top3[3];
		size_t top3_n = rank_artists(q, cand, cand_n, top3, 3);
		for (size_t i = 0; i < top3_n; i++) {
			dz_artist_info dz;
			if (dz_find_artist(top3[i].name, &dz)) {
				snprintf(top3[i].picture, sizeof(top3[i].picture), "%s",
				         dz.pic_med[0] ? dz.pic_med : dz.pic_big);
				snprintf(top3[i].banner, sizeof(top3[i].banner), "%s",
				         dz.pic_xl[0] ? dz.pic_xl : dz.pic_big);
				top3[i].fans = dz.fans;
			}
			raw_artists[raw_ar_n++] = top3[i];
		}
	} else if (artist_cat) {
		const mj_val *ar_res = mj_obj_get(artist_cat, "results");
		size_t ar_n = mj_arr_len(ar_res);
		for (size_t i = 0; i < ar_n && raw_ar_n < 10; i++) {
			const mj_val *item = mj_arr_get(ar_res, i);
			int64_t aid = mj_i64(mj_obj_get(item, "artistId"), 0);
			const char *aname = mj_str(mj_obj_get(item, "artistName"), "");
			if (aid <= 0 || !aname[0]) continue;
			char low[256];
			snprintf(low, sizeof(low), "%s", aname);
			for (char *p = low; *p; p++) *p = (char)tolower((unsigned char)*p);
			fb_music_trim(low);
			int dup = 0;
			for (size_t j = 0; j < raw_ar_n; j++) {
				char prev[256];
				snprintf(prev, sizeof(prev), "%s", raw_artists[j].name);
				for (char *p = prev; *p; p++) *p = (char)tolower((unsigned char)*p);
				fb_music_trim(prev);
				if (strcmp(prev, low) == 0) {
					dup = 1;
					break;
				}
			}
			if (dup) continue;
			m_artist *ma = &raw_artists[raw_ar_n++];
			memset(ma, 0, sizeof(*ma));
			snprintf(ma->id, sizeof(ma->id), "%lld", (long long)aid);
			snprintf(ma->name, sizeof(ma->name), "%s", aname);
			dz_artist_info dz;
			if (dz_find_artist(aname, &dz)) {
				snprintf(ma->picture, sizeof(ma->picture), "%s",
				         dz.pic_big[0] ? dz.pic_big : dz.pic_med);
				snprintf(ma->banner, sizeof(ma->banner), "%s",
				         dz.pic_xl[0] ? dz.pic_xl : dz.pic_big);
				ma->fans = dz.fans;
			}
		}
		mj_free(artist_cat);
	}
	free(raw_tracks);

	m_artist ranked_artists[16];
	size_t ranked_ar_n = rank_artists(q, raw_artists, raw_ar_n, ranked_artists, 16);

	m_sb out;
	m_sb_init(&out, 4096);
	m_sb_append(&out, "{\"tracks\":[");
	for (size_t i = 0; i < ranked_t_n; i++) {
		if (i > 0) m_sb_append(&out, ",");
		append_track_json(&out, &ranked_tracks[i]);
	}
	m_sb_append(&out, "],\"albums\":[");
	for (size_t i = 0; i < ranked_al_n; i++) {
		if (i > 0) m_sb_append(&out, ",");
		append_album_json(&out, &ranked_albums[i], 0);
	}
	m_sb_append(&out, "],\"artists\":[");
	for (size_t i = 0; i < ranked_ar_n; i++) {
		if (i > 0) m_sb_append(&out, ",");
		m_sb_append(&out, "{\"id\":");
		m_sb_append_json_str(&out, ranked_artists[i].id);
		m_sb_append(&out, ",\"name\":");
		m_sb_append_json_str(&out, ranked_artists[i].name);
		m_sb_append(&out, ",\"picture\":");
		m_sb_append_json_str(&out, ranked_artists[i].picture);
		m_sb_append(&out, ",\"banner\":");
		m_sb_append_json_str(&out, ranked_artists[i].banner);
		if (ranked_artists[i].fans > 0) m_sb_appendf(&out, ",\"fans\":%lld", (long long)ranked_artists[i].fans);
		m_sb_append(&out, "}");
	}
	m_sb_append(&out, "]}");

	free(ranked_tracks);
	free(ranked_albums);

	fb_music_send_json_cached(resp, out.oom ? 500 : 200,
	                          out.oom ? "{\"error\":\"Out of memory\"}" : out.data, NULL);
	m_sb_free(&out);
	return 1;
}

/* ---- Route 3: GET /api/music/album/<id> ---- */

static int handle_album(const char *raw_id, hw_app_http_resp *resp) {
	char id[128];
	fb_music_url_decode(raw_id, id, sizeof(id), 0);
	if (!id[0]) return fb_music_send_json_cached(resp, 400, "{\"error\":\"Missing album ID\"}", NULL);

	m_sb url;
	m_sb_init(&url, 192);
	m_sb_append(&url, "https://itunes.apple.com/lookup?id=");
	m_sb_append_url_enc(&url, id);
	m_sb_append(&url, "&entity=song");
	const char *hdrs[1] = { "Accept: application/json" };
	mj_val *cat = url.oom ? NULL : fetch_json_url(url.data, hdrs, 1, 10);
	m_sb_free(&url);
	if (!cat) return fb_music_send_json_cached(resp, 502, "{\"error\":\"iTunes album lookup failed\"}", NULL);

	const mj_val *res = mj_obj_get(cat, "results");
	size_t n = mj_arr_len(res);
	m_album album;
	memset(&album, 0, sizeof(album));
	snprintf(album.id, sizeof(album.id), "%.63s", id);
	snprintf(album.title, sizeof(album.title), "Album");
	snprintf(album.type, sizeof(album.type), "album");
	for (size_t i = 0; i < n; i++) {
		if (parse_itunes_album(mj_arr_get(res, i), &album)) break;
	}

	m_track *tracks = calloc(n > 0 ? n : 1, sizeof(m_track));
	size_t tcount = 0;
	if (tracks) {
		for (size_t i = 0; i < n; i++) {
			m_track tr;
			if (parse_itunes_track(mj_arr_get(res, i), album.artwork, &tr)) {
				if (!tr.album_id[0]) snprintf(tr.album_id, sizeof(tr.album_id), "%.63s", id);
				if (!tr.album[0]) snprintf(tr.album, sizeof(tr.album), "%s", album.title);
				tracks[tcount++] = tr;
			}
		}
	}
	mj_free(cat);

	m_sb out;
	m_sb_init(&out, 4096);
	m_sb_append(&out, "{\"album\":");
	append_album_json(&out, &album, 0);
	m_sb_append(&out, ",\"tracks\":[");
	for (size_t i = 0; i < tcount; i++) {
		if (i > 0) m_sb_append(&out, ",");
		append_track_json(&out, &tracks[i]);
	}
	m_sb_append(&out, "]}");
	free(tracks);

	fb_music_send_json_cached(resp, out.oom ? 500 : 200,
	                          out.oom ? "{\"error\":\"Out of memory\"}" : out.data, NULL);
	m_sb_free(&out);
	return 1;
}

/* ---- Route 4: GET /api/music/artist/<id> & /api/music/artist/<id>/top ---- */

static void wiki_artist_bio(const char *name, char *out, size_t cap) {
	if (!out || cap == 0) return;
	out[0] = '\0';
	if (!name || !name[0]) return;

	char key[160];
	snprintf(key, sizeof(key), "%.159s", name);
	for (char *p = key; *p; p++) *p = (char)tolower((unsigned char)*p);
	fb_music_trim(key);

	int64_t now = now_epoch_sec();
	pthread_mutex_lock(&g_cat_mu);
	for (size_t i = 0; i < CAT_CACHE_SLOTS; i++) {
		if (g_bio_cache[i].active && strcmp(g_bio_cache[i].key, key) == 0 &&
		    now - g_bio_cache[i].at_sec < ARTIST_TTL_SEC) {
			if (g_bio_cache[i].bio) snprintf(out, cap, "%s", g_bio_cache[i].bio);
			pthread_mutex_unlock(&g_cat_mu);
			return;
		}
	}
	pthread_mutex_unlock(&g_cat_mu);

	static const char *const k_suffixes[] = { "", " (band)", " (rapper)", " (singer)", " (musician)" };
	static const char *const k_act_words[] = {
		"band", "musician", "rapper", "singer", "songwriter", "dj", "producer",
		"group", "duo", "trio", "artist", "composer", "vocalist", "guitarist",
		"drummer", "pianist", "entertainer"
	};
	static const char *const k_bad_words[] = { "album", "song", "single", "ep", "mixtape", "soundtrack", "film", "tour" };
	const char *hdrs[2] = { "User-Agent: " MUSIC_UA, "Accept: application/json" };

	for (size_t i = 0; i < sizeof(k_suffixes) / sizeof(k_suffixes[0]); i++) {
		char cand[300];
		snprintf(cand, sizeof(cand), "%s%s", name, k_suffixes[i]);
		for (char *p = cand; *p; p++) {
			if (*p == ' ') *p = '_';
		}
		m_sb url;
		m_sb_init(&url, 256);
		m_sb_append(&url, "https://en.wikipedia.org/api/rest_v1/page/summary/");
		m_sb_append_url_enc(&url, cand);
		m_sb_append(&url, "?redirect=true");
		mj_val *root = url.oom ? NULL : fetch_json_url(url.data, hdrs, 2, 6);
		m_sb_free(&url);
		if (!root) continue;

		const char *type = mj_str(mj_obj_get(root, "type"), "");
		const char *extract = mj_str(mj_obj_get(root, "extract"), "");
		const char *desc = mj_str(mj_obj_get(root, "description"), "");
		if (strcmp(type, "standard") == 0 && extract[0] &&
		    has_any_phrase(desc, k_act_words, sizeof(k_act_words) / sizeof(k_act_words[0])) &&
		    !has_any_phrase(desc, k_bad_words, sizeof(k_bad_words) / sizeof(k_bad_words[0]))) {
			snprintf(out, cap, "%s", extract);
			mj_free(root);
			break;
		}
		mj_free(root);
	}

	/* Last resort: Wikipedia search, accepting only a page titled after the artist. */
	if (!out[0]) {
		m_sb sq, surl;
		m_sb_init(&sq, 128);
		m_sb_appendf(&sq, "%s musician", name);
		m_sb_init(&surl, 256);
		m_sb_append(&surl, "https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=");
		m_sb_append_url_enc(&surl, sq.data ? sq.data : "");
		m_sb_append(&surl, "&format=json&srlimit=3");
		m_sb_free(&sq);
		mj_val *sroot = surl.oom ? NULL : fetch_json_url(surl.data, hdrs, 2, 6);
		m_sb_free(&surl);
		if (sroot) {
			char want_norm[160];
			fb_music_norm_ascii(name, want_norm, sizeof(want_norm), 1);
			const mj_val *sarr = mj_obj_get(mj_obj_get(sroot, "query"), "search");
			for (size_t i = 0; i < mj_arr_len(sarr); i++) {
				const char *stitle = mj_str(mj_obj_get(mj_arr_get(sarr, i), "title"), "");
				if (!stitle[0]) continue;
				char clean_t[256];
				size_t ci = 0;
				int in_p = 0;
				for (const char *p = stitle; *p && ci + 1 < sizeof(clean_t); p++) {
					if (*p == '(') { in_p++; continue; }
					if (*p == ')' && in_p > 0) { in_p--; continue; }
					if (!in_p) clean_t[ci++] = *p;
				}
				clean_t[ci] = '\0';
				char got_norm[160];
				fb_music_norm_ascii(clean_t, got_norm, sizeof(got_norm), 1);
				if (strcmp(got_norm, want_norm) != 0) continue;

				char cand[300];
				snprintf(cand, sizeof(cand), "%s", stitle);
				for (char *p = cand; *p; p++) if (*p == ' ') *p = '_';
				m_sb url;
				m_sb_init(&url, 256);
				m_sb_append(&url, "https://en.wikipedia.org/api/rest_v1/page/summary/");
				m_sb_append_url_enc(&url, cand);
				m_sb_append(&url, "?redirect=true");
				mj_val *root = url.oom ? NULL : fetch_json_url(url.data, hdrs, 2, 6);
				m_sb_free(&url);
				if (root) {
					const char *type = mj_str(mj_obj_get(root, "type"), "");
					const char *extract = mj_str(mj_obj_get(root, "extract"), "");
					const char *desc = mj_str(mj_obj_get(root, "description"), "");
					if (strcmp(type, "standard") == 0 && extract[0] &&
					    has_any_phrase(desc, k_act_words, sizeof(k_act_words) / sizeof(k_act_words[0])) &&
					    !has_any_phrase(desc, k_bad_words, sizeof(k_bad_words) / sizeof(k_bad_words[0]))) {
						snprintf(out, cap, "%s", extract);
					}
					mj_free(root);
				}
				break;
			}
			mj_free(sroot);
		}
	}

	pthread_mutex_lock(&g_cat_mu);
	size_t slot = 0;
	int64_t oldest = INT64_MAX;
	for (size_t i = 0; i < CAT_CACHE_SLOTS; i++) {
		if (!g_bio_cache[i].active || strcmp(g_bio_cache[i].key, key) == 0) {
			slot = i;
			break;
		}
		if (g_bio_cache[i].at_sec < oldest) {
			oldest = g_bio_cache[i].at_sec;
			slot = i;
		}
	}
	free(g_bio_cache[slot].bio);
	g_bio_cache[slot].active = 1;
	snprintf(g_bio_cache[slot].key, sizeof(g_bio_cache[slot].key), "%s", key);
	g_bio_cache[slot].bio = fb_music_strdup(out);
	g_bio_cache[slot].at_sec = now;
	pthread_mutex_unlock(&g_cat_mu);
}

static size_t dz_artist_top_tracks(int64_t dz_id, size_t limit, m_track *out, size_t max_out) {
	if (dz_id <= 0) return 0;
	char url[192];
	snprintf(url, sizeof(url), "https://api.deezer.com/artist/%lld/top?limit=%zu",
	         (long long)dz_id, limit);
	const char *hdrs[1] = { "Accept: application/json" };
	mj_val *root = fetch_json_url(url, hdrs, 1, 8);
	if (!root) return 0;
	const mj_val *data = mj_obj_get(root, "data");
	size_t n = mj_arr_len(data);
	size_t count = 0;
	for (size_t i = 0; i < n && count < max_out; i++) {
		parse_dz_track(mj_arr_get(data, i), &out[count]);
		if (out[count].title[0] && out[count].artist[0]) count++;
	}
	mj_free(root);
	/* Sort descending by rank. */
	for (size_t i = 1; i < count; i++) {
		m_track key = out[i];
		size_t j = i;
		while (j > 0 && out[j - 1].popularity < key.popularity) {
			out[j] = out[j - 1];
			j--;
		}
		out[j] = key;
	}
	return count;
}

static void lfm_artist_stats(const char *name, int64_t *listeners_out, int64_t *plays_out) {
	*listeners_out = 0;
	*plays_out = 0;
	if (!name || !name[0] || !fb_music_has_lastfm_key(NULL, 0)) return;

	char key[160];
	snprintf(key, sizeof(key), "%.159s", name);
	for (char *p = key; *p; p++) *p = (char)tolower((unsigned char)*p);
	fb_music_trim(key);
	if (!key[0]) return;

	int64_t now = now_epoch_sec();
	pthread_mutex_lock(&g_cat_mu);
	for (size_t i = 0; i < LFM_STAT_SLOTS; i++) {
		if (g_lfm_artist_cache[i].active && strcmp(g_lfm_artist_cache[i].key, key) == 0 &&
		    now - g_lfm_artist_cache[i].at_sec < g_lfm_artist_cache[i].ttl_sec) {
			*listeners_out = g_lfm_artist_cache[i].listeners;
			*plays_out = g_lfm_artist_cache[i].plays;
			pthread_mutex_unlock(&g_cat_mu);
			return;
		}
	}
	pthread_mutex_unlock(&g_cat_mu);

	const char *kv[6] = { "method", "artist.getInfo", "artist", name, "autocorrect", "0" };
	mj_val *root = fb_music_lastfm_call(kv, 3);
	const mj_val *stats = mj_obj_get(mj_obj_get(root, "artist"), "stats");
	int64_t l = mj_i64(mj_obj_get(stats, "listeners"), 0);
	if (l <= 0) {
		mj_free(root);
		const char *kv2[6] = { "method", "artist.getInfo", "artist", name, "autocorrect", "1" };
		root = fb_music_lastfm_call(kv2, 3);
		stats = mj_obj_get(mj_obj_get(root, "artist"), "stats");
		l = mj_i64(mj_obj_get(stats, "listeners"), 0);
	}
	int64_t p = 0;
	if (l > 0) {
		*listeners_out = l;
		p = mj_i64(mj_obj_get(stats, "playcount"), 0);
		*plays_out = p;
	}
	mj_free(root);

	pthread_mutex_lock(&g_cat_mu);
	size_t slot = 0;
	int64_t oldest = INT64_MAX;
	for (size_t i = 0; i < LFM_STAT_SLOTS; i++) {
		if (!g_lfm_artist_cache[i].active || strcmp(g_lfm_artist_cache[i].key, key) == 0) {
			slot = i;
			break;
		}
		if (g_lfm_artist_cache[i].at_sec < oldest) {
			oldest = g_lfm_artist_cache[i].at_sec;
			slot = i;
		}
	}
	g_lfm_artist_cache[slot].active = 1;
	snprintf(g_lfm_artist_cache[slot].key, sizeof(g_lfm_artist_cache[slot].key), "%s", key);
	g_lfm_artist_cache[slot].listeners = l > 0 ? l : 0;
	g_lfm_artist_cache[slot].plays = l > 0 ? p : 0;
	g_lfm_artist_cache[slot].at_sec = now;
	g_lfm_artist_cache[slot].ttl_sec = l > 0 ? LFM_STAT_TTL_SEC : LFM_STAT_MISS_SEC;
	pthread_mutex_unlock(&g_cat_mu);
}

static int cmp_album_release_desc(const void *a, const void *b) {
	const m_album *aa = a;
	const m_album *bb = b;
	return strcmp(bb->release_date, aa->release_date);
}

static int handle_artist(const char *raw_id, int top_only, const hw_app_http_req *req, hw_app_http_resp *resp) {
	char id[128];
	fb_music_url_decode(raw_id, id, sizeof(id), 0);
	if (!id[0]) return fb_music_send_json_cached(resp, 400, "{\"error\":\"Missing artist ID\"}", NULL);

	int top_limit = 20;
	if (top_only) {
		char ls[16] = { 0 };
		if (fb_query_param(req->query, "limit", ls, sizeof(ls))) {
			int v = atoi(ls);
			if (v >= 1 && v <= 50) top_limit = v;
		}
	}

	const char *hdrs[1] = { "Accept: application/json" };
	m_sb url;
	m_sb_init(&url, 192);
	m_sb_append(&url, "https://itunes.apple.com/lookup?id=");
	m_sb_append_url_enc(&url, id);
	m_sb_append(&url, "&entity=song&limit=25");
	mj_val *songs_data = url.oom ? NULL : fetch_json_url(url.data, hdrs, 1, 10);
	m_sb_free(&url);

	mj_val *albums_data = NULL;
	if (!top_only) {
		m_sb_init(&url, 192);
		m_sb_append(&url, "https://itunes.apple.com/lookup?id=");
		m_sb_append_url_enc(&url, id);
		m_sb_append(&url, "&entity=album&limit=200");
		albums_data = url.oom ? NULL : fetch_json_url(url.data, hdrs, 1, 10);
		m_sb_free(&url);
	}

	const mj_val *sres = mj_obj_get(songs_data, "results");
	const mj_val *ares = mj_obj_get(albums_data, "results");
	const mj_val *rec = mj_arr_len(sres) > 0 ? mj_arr_get(sres, 0) : mj_arr_get(ares, 0);

	char artist_name[256];
	snprintf(artist_name, sizeof(artist_name), "%s",
	         mj_str(mj_obj_get(rec, "artistName"), "Unknown"));
	const char *aname = artist_name;
	int64_t rec_aid = mj_i64(mj_obj_get(rec, "artistId"), 0);
	int known = (strcmp(aname, "Unknown") != 0 && strcmp(aname, "Unknown Artist") != 0);

	dz_artist_info dz;
	memset(&dz, 0, sizeof(dz));
	int has_dz = known ? dz_find_artist(aname, &dz) : 0;

	m_track tracks[50];
	size_t tcount = 0;
	if (has_dz) {
		tcount = dz_artist_top_tracks(dz.id, (size_t)top_limit, tracks, 50);
	}
	if (tcount == 0 && sres) {
		size_t n = mj_arr_len(sres);
		for (size_t i = 0; i < n && tcount < (size_t)top_limit; i++) {
			if (parse_itunes_track(mj_arr_get(sres, i), NULL, &tracks[tcount])) tcount++;
		}
	}

	if (top_only) {
		mj_free(songs_data);
		mj_free(albums_data);
		m_sb out;
		m_sb_init(&out, 2048);
		m_sb_append(&out, "{\"tracks\":[");
		for (size_t i = 0; i < tcount; i++) {
			if (i > 0) m_sb_append(&out, ",");
			append_track_json(&out, &tracks[i]);
		}
		m_sb_append(&out, "]}");
		fb_music_send_json_cached(resp, out.oom ? 500 : 200,
		                          out.oom ? "{\"error\":\"Out of memory\"}" : out.data, NULL);
		m_sb_free(&out);
		return 1;
	}

	char banner[512] = { 0 };
	if (has_dz) {
		snprintf(banner, sizeof(banner), "%s", dz.pic_xl[0] ? dz.pic_xl : dz.pic_big);
	}
	char pic[512] = { 0 };
	if (banner[0]) snprintf(pic, sizeof(pic), "%s", banner);
	else fb_music_artwork_hd(mj_str(mj_obj_get(rec, "artworkUrl100"), ""), pic, sizeof(pic));

	char *bio = calloc(1, 4096);
	if (known && bio) wiki_artist_bio(aname, bio, 4096);

	/* Related artists via Deezer */
	m_artist similar[10];
	size_t sim_n = 0;
	if (has_dz && dz.id > 0) {
		char rurl[192];
		snprintf(rurl, sizeof(rurl), "https://api.deezer.com/artist/%lld/related?limit=10",
		         (long long)dz.id);
		mj_val *rroot = fetch_json_url(rurl, hdrs, 1, 8);
		const mj_val *rdata = mj_obj_get(rroot, "data");
		size_t rn = mj_arr_len(rdata);
		for (size_t i = 0; i < rn && sim_n < 10; i++) {
			dz_artist_info sdz;
			parse_dz_artist_obj(mj_arr_get(rdata, i), &sdz);
			if (!sdz.name[0]) continue;
			memset(&similar[sim_n], 0, sizeof(m_artist));
			snprintf(similar[sim_n].name, sizeof(similar[sim_n].name), "%s", sdz.name);
			snprintf(similar[sim_n].picture, sizeof(similar[sim_n].picture), "%s",
			         sdz.pic_big[0] ? sdz.pic_big : sdz.pic_med);
			similar[sim_n].fans = sdz.fans;
			sim_n++;
		}
		mj_free(rroot);
	}

	int64_t main_l = 0, main_p = 0;
	if (known) lfm_artist_stats(aname, &main_l, &main_p);
	int64_t sim_listeners[10];
	memset(sim_listeners, 0, sizeof(sim_listeners));
	for (size_t i = 0; i < sim_n; i++) {
		int64_t sp = 0;
		lfm_artist_stats(similar[i].name, &sim_listeners[i], &sp);
	}

	/* Albums sorted by releaseDate descending */
	size_t an = mj_arr_len(ares);
	m_album *albums = calloc(an > 0 ? an : 1, sizeof(m_album));
	size_t acount = 0;
	if (albums && ares) {
		for (size_t i = 0; i < an; i++) {
			if (parse_itunes_album(mj_arr_get(ares, i), &albums[acount])) acount++;
		}
		if (acount > 1) qsort(albums, acount, sizeof(m_album), cmp_album_release_desc);
	}

	mj_free(songs_data);
	mj_free(albums_data);

	char aid_str[64];
	if (rec_aid > 0) snprintf(aid_str, sizeof(aid_str), "%lld", (long long)rec_aid);
	else snprintf(aid_str, sizeof(aid_str), "%.63s", id);

	m_sb out;
	m_sb_init(&out, 8192);
	m_sb_append(&out, "{\"artist\":{\"id\":");
	m_sb_append_json_str(&out, aid_str);
	m_sb_append(&out, ",\"name\":");
	m_sb_append_json_str(&out, aname);
	m_sb_append(&out, ",\"picture\":");
	m_sb_append_json_str(&out, pic);
	m_sb_append(&out, ",\"banner\":");
	m_sb_append_json_str(&out, banner);
	m_sb_append(&out, ",\"bio\":");
	m_sb_append_json_str(&out, bio ? bio : "");
	if (has_dz && dz.fans > 0) m_sb_appendf(&out, ",\"fans\":%lld", (long long)dz.fans);
	if (main_l > 0) m_sb_appendf(&out, ",\"listeners\":%lld,\"scrobbles\":%lld", (long long)main_l, (long long)main_p);
	m_sb_append(&out, "},\"similar\":[");
	for (size_t i = 0; i < sim_n; i++) {
		if (i > 0) m_sb_append(&out, ",");
		m_sb_append(&out, "{\"name\":");
		m_sb_append_json_str(&out, similar[i].name);
		m_sb_append(&out, ",\"picture\":");
		m_sb_append_json_str(&out, similar[i].picture);
		if (similar[i].fans > 0) m_sb_appendf(&out, ",\"fans\":%lld", (long long)similar[i].fans);
		if (sim_listeners[i] > 0) m_sb_appendf(&out, ",\"listeners\":%lld", (long long)sim_listeners[i]);
		m_sb_append(&out, "}");
	}
	m_sb_append(&out, "],\"tracks\":[");
	for (size_t i = 0; i < tcount; i++) {
		if (i > 0) m_sb_append(&out, ",");
		append_track_json(&out, &tracks[i]);
	}
	m_sb_append(&out, "],\"albums\":[");
	for (size_t i = 0; i < acount; i++) {
		if (i > 0) m_sb_append(&out, ",");
		append_album_json(&out, &albums[i], 1);
	}
	m_sb_append(&out, "]}");

	free(bio);
	free(albums);

	fb_music_send_json_cached(resp, out.oom ? 500 : 200,
	                          out.oom ? "{\"error\":\"Out of memory\"}" : out.data, NULL);
	m_sb_free(&out);
	return 1;
}

/* ---- Route 5: GET /api/music/radio ---- */

typedef struct radio_cand {
	m_track track;
	double score;
	int is_seed;
} radio_cand;

static void make_song_key(const char *title, const char *artist, char *out, size_t cap) {
	char na[120], nt[120];
	fb_music_norm_ascii(artist, na, sizeof(na), 0);
	/* Strip bracketed suffixes from title */
	char clean[256];
	size_t ci = 0;
	int in_br = 0;
	for (const char *p = title ? title : ""; *p && ci + 1 < sizeof(clean); p++) {
		if (*p == '(' || *p == '[') {
			in_br++;
			continue;
		}
		if ((*p == ')' || *p == ']') && in_br > 0) {
			in_br--;
			continue;
		}
		if (!in_br) clean[ci++] = *p;
	}
	clean[ci] = '\0';
	fb_music_norm_ascii(clean, nt, sizeof(nt), 0);
	snprintf(out, cap, "%s|%s", na, nt);
}

static int is_not_a_song(const char *title) {
	static const char *const k_skip[] = {
		"skit", "interlude", "intro", "outro", "live", "instrumental",
		"acapella", "a cappella", "sped up", "slowed", "reverb",
		"commentary", "voice memo"
	};
	return has_any_phrase(title, k_skip, sizeof(k_skip) / sizeof(k_skip[0]));
}

static int handle_radio(const hw_app_http_req *req, hw_app_http_resp *resp) {
	char artist[256] = { 0 };
	if (!fb_query_param(req->query, "artist", artist, sizeof(artist))) {
		return fb_music_send_json_cached(resp, 400, "{\"error\":\"artist is required\"}", NULL);
	}
	fb_music_trim(artist);
	if (!artist[0]) {
		return fb_music_send_json_cached(resp, 400, "{\"error\":\"artist is required\"}", NULL);
	}
	char title[256] = { 0 };
	(void)fb_query_param(req->query, "title", title, sizeof(title));
	fb_music_trim(title);

	int variety = 40;
	char var_s[16] = { 0 };
	if (fb_query_param(req->query, "variety", var_s, sizeof(var_s))) {
		variety = atoi(var_s);
		if (variety < 0) variety = 0;
		if (variety > 100) variety = 100;
	}
	int limit = 25;
	char lim_s[16] = { 0 };
	if (fb_query_param(req->query, "limit", lim_s, sizeof(lim_s))) {
		int v = atoi(lim_s);
		if (v >= 1) limit = v > 50 ? 50 : v;
	}

	dz_artist_info seed;
	if (!dz_find_artist(artist, &seed)) {
		return fb_music_send_json_cached(resp, 404, "{\"error\":\"Artist not found\"}", NULL);
	}

	char seed_ak[160];
	fb_music_norm_ascii(seed.name, seed_ak, sizeof(seed_ak), 0);

	m_track seed_top[50];
	size_t seed_top_n = dz_artist_top_tracks(seed.id, 50, seed_top, 50);

	double v = (double)variety / 100.0;
	size_t reach = (size_t)llround(5.0 + v * 13.0);
	if (reach > 18) reach = 18;

	typedef struct sim_art_item {
		char name[160];
		int64_t dz_id;
		double match;
	} sim_art_item;
	sim_art_item sim_arts[30];
	size_t sim_art_n = 0;

	radio_cand *pool = calloc(256, sizeof(radio_cand));
	size_t pool_n = 0;
	if (!pool) {
		return fb_music_send_json_cached(resp, 500, "{\"error\":\"Out of memory\"}", NULL);
	}

	double max_seed_rank = 1.0;
	for (size_t i = 0; i < seed_top_n; i++) {
		if (seed_top[i].popularity > max_seed_rank) max_seed_rank = seed_top[i].popularity;
	}
	for (size_t i = 0; i < seed_top_n && pool_n < 256; i++) {
		if (is_not_a_song(seed_top[i].title)) continue;
		if (!seed_top[i].artist[0]) snprintf(seed_top[i].artist, sizeof(seed_top[i].artist), "%s", seed.name);
		pool[pool_n].track = seed_top[i];
		pool[pool_n].score = 0.35 + 0.65 * (seed_top[i].popularity / max_seed_rank);
		pool[pool_n].is_seed = 1;
		pool_n++;
	}

	/* Try Last.fm similar artists / tracks when LASTFM_API_KEY is configured. */
	if (fb_music_has_lastfm_key(NULL, 0)) {
		const char *kva[8] = { "method", "artist.getSimilar", "artist", seed.name, "limit", "30", "autocorrect", "1" };
		mj_val *lfm_a = fb_music_lastfm_call(kva, 4);
		const mj_val *sarr = mj_obj_get(mj_obj_get(lfm_a, "similarartists"), "artist");
		if (sarr && sarr->kind == MJ_ARR) {
			for (size_t i = 0; i < mj_arr_len(sarr) && sim_art_n < 30; i++) {
				const mj_val *it = mj_arr_get(sarr, i);
				const char *nm = mj_str(mj_obj_get(it, "name"), "");
				if (!nm[0]) continue;
				char ak[160];
				fb_music_norm_ascii(nm, ak, sizeof(ak), 0);
				if (strcmp(ak, seed_ak) == 0) continue;
				snprintf(sim_arts[sim_art_n].name, sizeof(sim_arts[sim_art_n].name), "%s", nm);
				sim_arts[sim_art_n].dz_id = 0;
				sim_arts[sim_art_n].match = mj_num(mj_obj_get(it, "match"), 0.0);
				sim_art_n++;
			}
		}
		mj_free(lfm_a);

		if (title[0]) {
			const char *kvt[10] = { "method", "track.getSimilar", "artist", seed.name,
			                        "track", title, "limit", "40", "autocorrect", "1" };
			mj_val *lfm_t = fb_music_lastfm_call(kvt, 5);
			const mj_val *tarr = mj_obj_get(mj_obj_get(lfm_t, "similartracks"), "track");
			if (tarr && tarr->kind == MJ_ARR) {
				double max_tm = 0.01;
				for (size_t i = 0; i < mj_arr_len(tarr); i++) {
					double m = mj_num(mj_obj_get(mj_arr_get(tarr, i), "match"), 0.0);
					if (m > max_tm) max_tm = m;
				}
				for (size_t i = 0; i < mj_arr_len(tarr) && pool_n < 256; i++) {
					const mj_val *it = mj_arr_get(tarr, i);
					const char *tnm = mj_str(mj_obj_get(it, "name"), "");
					const mj_val *ao = mj_obj_get(it, "artist");
					const char *anm = (ao && ao->kind == MJ_STR) ? mj_str(ao, "") : mj_str(mj_obj_get(ao, "name"), "");
					if (!tnm[0] || !anm[0] || is_not_a_song(tnm)) continue;
					char sk[256];
					make_song_key(tnm, anm, sk, sizeof(sk));
					int dup = 0;
					for (size_t k = 0; k < pool_n; k++) {
						char sk2[256];
						make_song_key(pool[k].track.title, pool[k].track.artist, sk2, sizeof(sk2));
						if (strcmp(sk, sk2) == 0) { dup = 1; break; }
					}
					if (dup) continue;
					double m = mj_num(mj_obj_get(it, "match"), 0.0);
					m_track tr;
					memset(&tr, 0, sizeof(tr));
					/* Deterministic lfm- hex id from FNV-1a 64-bit hash of song key. */
					uint64_t h = 14695981039346656037ULL;
					for (const unsigned char *p = (const unsigned char *)sk; *p; p++) {
						h ^= *p;
						h *= 1099511628211ULL;
					}
					snprintf(tr.id, sizeof(tr.id), "lfm-%016llx", (unsigned long long)h);
					snprintf(tr.title, sizeof(tr.title), "%s", tnm);
					snprintf(tr.artist, sizeof(tr.artist), "%s", anm);
					char ak[160];
					fb_music_norm_ascii(anm, ak, sizeof(ak), 0);
					pool[pool_n].track = tr;
					pool[pool_n].score = 0.5 + 0.7 * (m / max_tm);
					pool[pool_n].is_seed = (strcmp(ak, seed_ak) == 0);
					pool_n++;
				}
			}
			mj_free(lfm_t);
		}
	}

	/* Fall back to Deezer's related-artists graph when Last.fm returned none. */
	if (sim_art_n == 0) {
		const char *hdrs[1] = { "Accept: application/json" };
		char rurl[192];
		snprintf(rurl, sizeof(rurl), "https://api.deezer.com/artist/%lld/related?limit=20", (long long)seed.id);
		mj_val *rroot = fetch_json_url(rurl, hdrs, 1, 8);
		const mj_val *rdata = mj_obj_get(rroot, "data");
		size_t rn = mj_arr_len(rdata);
		for (size_t i = 0; i < rn && sim_art_n < 30; i++) {
			dz_artist_info rel;
			parse_dz_artist_obj(mj_arr_get(rdata, i), &rel);
			if (!rel.name[0] || rel.id <= 0) continue;
			char rel_ak[160];
			fb_music_norm_ascii(rel.name, rel_ak, sizeof(rel_ak), 0);
			if (strcmp(rel_ak, seed_ak) == 0) continue;
			snprintf(sim_arts[sim_art_n].name, sizeof(sim_arts[sim_art_n].name), "%s", rel.name);
			sim_arts[sim_art_n].dz_id = rel.id;
			sim_arts[sim_art_n].match = 1.0 - (double)i / (double)(rn > 0 ? rn : 1);
			sim_art_n++;
		}
		mj_free(rroot);
	}

	size_t chosen_n = sim_art_n < reach ? sim_art_n : reach;
	double max_art_match = 0.01;
	for (size_t i = 0; i < chosen_n; i++) {
		if (sim_arts[i].match > max_art_match) max_art_match = sim_arts[i].match;
	}
	for (size_t i = 0; i < chosen_n && pool_n < 256; i++) {
		int64_t dz_id = sim_arts[i].dz_id;
		if (dz_id <= 0) {
			dz_artist_info dza;
			if (dz_find_artist(sim_arts[i].name, &dza)) dz_id = dza.id;
		}
		if (dz_id <= 0) continue;

		m_track rtop[10];
		size_t rtop_n = dz_artist_top_tracks(dz_id, 10, rtop, 10);
		double tmax = 1.0;
		for (size_t j = 0; j < rtop_n; j++) {
			if (rtop[j].popularity > tmax) tmax = rtop[j].popularity;
		}
		for (size_t j = 0; j < rtop_n && pool_n < 256; j++) {
			if (is_not_a_song(rtop[j].title)) continue;
			char sk[256];
			make_song_key(rtop[j].title, rtop[j].artist, sk, sizeof(sk));
			int dup = 0;
			for (size_t k = 0; k < pool_n; k++) {
				char sk2[256];
				make_song_key(pool[k].track.title, pool[k].track.artist, sk2, sizeof(sk2));
				if (strcmp(sk, sk2) == 0) {
					dup = 1;
					break;
				}
			}
			if (dup) continue;
			pool[pool_n].track = rtop[j];
			pool[pool_n].score = (title[0] ? 0.75 : 1.0) * (sim_arts[i].match / max_art_match) *
			                     (0.4 + 0.6 * (rtop[j].popularity / tmax));
			pool[pool_n].is_seed = 0;
			pool_n++;
		}
	}

	m_track *picked = calloc((size_t)limit > 0 ? (size_t)limit : 1, sizeof(m_track));
	int *used = calloc(pool_n > 0 ? pool_n : 1, sizeof(int));
	size_t picked_n = 0;
	char used_keys[64][256];
	char picked_ak[64][160];

	if (picked && used) {
		if (title[0]) {
			/* Look for matching track in seed_top first */
			char want_sk[256];
			make_song_key(title, seed.name, want_sk, sizeof(want_sk));
			int found_seed_idx = -1;
			for (size_t i = 0; i < pool_n; i++) {
				char sk[256];
				make_song_key(pool[i].track.title, pool[i].track.artist, sk, sizeof(sk));
				if (strcmp(sk, want_sk) == 0) {
					found_seed_idx = (int)i;
					break;
				}
			}
			if (found_seed_idx >= 0) {
				picked[0] = pool[found_seed_idx].track;
				used[found_seed_idx] = 1;
			} else {
				m_track *st0 = &picked[0];
				memset(st0, 0, sizeof(*st0));
				snprintf(st0->id, sizeof(st0->id), "rd-seed");
				snprintf(st0->title, sizeof(st0->title), "%s", title);
				snprintf(st0->artist, sizeof(st0->artist), "%s", seed.name);
				snprintf(st0->artwork, sizeof(st0->artwork), "%s",
				         seed.pic_big[0] ? seed.pic_big : seed.pic_med);
			}
			make_song_key(picked[0].title, picked[0].artist, used_keys[0], 256);
			fb_music_norm_ascii(picked[0].artist, picked_ak[0], 160, 0);
			picked_n = 1;
		}

		double seed_share = 0.85 - 0.75 * v;
		size_t other_cap = (size_t)((limit + 9) / 10);
		if (other_cap < 2) other_cap = 2;
		size_t spacing = 3;
		size_t seed_spacing = seed_share >= 0.6 ? 0 : (seed_share >= 0.35 ? 1 : 2);
		unsigned int rng = (unsigned int)time(NULL) ^ (unsigned int)(uintptr_t)req;

		while (picked_n < (size_t)limit) {
			size_t seed_cnt = 0;
			for (size_t i = 0; i < picked_n; i++) {
				if (strcmp(picked_ak[i], seed_ak) == 0) seed_cnt++;
			}
			rng = rng * 1664525U + 1013904223U;
			double r01 = (double)(rng & 0xFFFFU) / 65536.0;
			int want_seed = ((double)seed_cnt < seed_share * (double)(picked_n + 1) - r01 * 0.8);

			double wsum = 0.0;
			int best_fallback = -1;
			for (int strict = 1; strict >= 0; strict--) {
				for (int pref = 1; pref >= 0; pref--) {
					wsum = 0.0;
					for (size_t i = 0; i < pool_n; i++) {
						if (used[i]) continue;
						char sk[256];
						make_song_key(pool[i].track.title, pool[i].track.artist, sk, sizeof(sk));
						int dup_k = 0;
						for (size_t k = 0; k < picked_n; k++) {
							if (strcmp(used_keys[k], sk) == 0) {
								dup_k = 1;
								break;
							}
						}
						if (dup_k) continue;

						char ak[160];
						fb_music_norm_ascii(pool[i].track.artist, ak, sizeof(ak), 0);
						int is_s = (strcmp(ak, seed_ak) == 0);
						if (strict) {
							if (is_s && seed_spacing > 0) {
								int rs = 0;
								size_t start = picked_n > seed_spacing ? picked_n - seed_spacing : 0;
								for (size_t k = start; k < picked_n; k++) {
									if (strcmp(picked_ak[k], seed_ak) == 0) {
										rs = 1;
										break;
									}
								}
								if (rs) continue;
							}
							if (!is_s) {
								int ro = 0;
								size_t start = picked_n > spacing ? picked_n - spacing : 0;
								for (size_t k = start; k < picked_n; k++) {
									if (strcmp(picked_ak[k], ak) == 0) {
										ro = 1;
										break;
									}
								}
								if (ro) continue;
							}
						}
						if (!is_s) {
							size_t oc = 0;
							for (size_t k = 0; k < picked_n; k++) {
								if (strcmp(picked_ak[k], ak) == 0) oc++;
							}
							if (oc >= other_cap) continue;
						}
						if (pref && is_s != want_seed) continue;
						wsum += pool[i].score * pool[i].score;
						if (best_fallback < 0) best_fallback = (int)i;
					}
					if (wsum > 0.0) {
						rng = rng * 1664525U + 1013904223U;
						double target = ((double)(rng & 0xFFFFU) / 65536.0) * wsum;
						double acc = 0.0;
						int chosen = best_fallback;
						for (size_t i = 0; i < pool_n; i++) {
							if (used[i]) continue;
							char sk[256];
							make_song_key(pool[i].track.title, pool[i].track.artist, sk, sizeof(sk));
							int dup_k = 0;
							for (size_t k = 0; k < picked_n; k++) {
								if (strcmp(used_keys[k], sk) == 0) {
									dup_k = 1;
									break;
								}
							}
							if (dup_k) continue;
							char ak[160];
							fb_music_norm_ascii(pool[i].track.artist, ak, sizeof(ak), 0);
							int is_s = (strcmp(ak, seed_ak) == 0);
							if (strict) {
								if (is_s && seed_spacing > 0) {
									int rs = 0;
									size_t start = picked_n > seed_spacing ? picked_n - seed_spacing : 0;
									for (size_t k = start; k < picked_n; k++) {
										if (strcmp(picked_ak[k], seed_ak) == 0) {
											rs = 1;
											break;
										}
									}
									if (rs) continue;
								}
								if (!is_s) {
									int ro = 0;
									size_t start = picked_n > spacing ? picked_n - spacing : 0;
									for (size_t k = start; k < picked_n; k++) {
										if (strcmp(picked_ak[k], ak) == 0) {
											ro = 1;
											break;
										}
									}
									if (ro) continue;
								}
							}
							if (!is_s) {
								size_t oc = 0;
								for (size_t k = 0; k < picked_n; k++) {
									if (strcmp(picked_ak[k], ak) == 0) oc++;
								}
								if (oc >= other_cap) continue;
							}
							if (pref && is_s != want_seed) continue;
							acc += pool[i].score * pool[i].score;
							if (acc >= target) {
								chosen = (int)i;
								break;
							}
						}
						if (chosen >= 0) {
							used[chosen] = 1;
							picked[picked_n] = pool[chosen].track;
							make_song_key(picked[picked_n].title, picked[picked_n].artist,
							              used_keys[picked_n], 256);
							fb_music_norm_ascii(picked[picked_n].artist, picked_ak[picked_n], 160, 0);
							picked_n++;
							goto picked_next;
						}
					}
				}
			}
			break;
		picked_next:;
		}
	}

	free(used);
	free(pool);

	const char *banner = seed.pic_xl[0] ? seed.pic_xl : seed.pic_big;
	m_sb out;
	m_sb_init(&out, 4096);
	m_sb_append(&out, "{\"seed\":{\"artist\":");
	m_sb_append_json_str(&out, seed.name);
	m_sb_append(&out, ",\"banner\":");
	m_sb_append_json_str(&out, banner);
	m_sb_append(&out, "},\"tracks\":[");
	for (size_t i = 0; i < picked_n; i++) {
		if (i > 0) m_sb_append(&out, ",");
		append_track_json(&out, &picked[i]);
	}
	m_sb_append(&out, "]}");
	free(picked);

	fb_music_send_json_cached(resp, out.oom ? 500 : 200,
	                          out.oom ? "{\"error\":\"Out of memory\"}" : out.data, NULL);
	m_sb_free(&out);
	return 1;
}

/* ---- Route 6: GET /api/music/artist-extras ---- */

static const char *classify_social_link(const char *url, const char *rel_type) {
	if (!url || !url[0]) return NULL;
	const char *p = strstr(url, "://");
	if (!p) return NULL;
	p += 3;
	if (strncasecmp(p, "www.", 4) == 0) p += 4;
	const char *slash = strchr(p, '/');
	size_t hlen = slash ? (size_t)(slash - p) : strlen(p);
	char host[128];
	if (hlen == 0 || hlen >= sizeof(host)) return NULL;
	for (size_t i = 0; i < hlen; i++) host[i] = (char)tolower((unsigned char)p[i]);
	host[hlen] = '\0';

	if (strcmp(host, "instagram.com") == 0 || (hlen > 14 && strcmp(host + hlen - 14, ".instagram.com") == 0)) return "instagram";
	if (strcmp(host, "open.spotify.com") == 0) return "spotify";
	if (strcmp(host, "youtube.com") == 0 || strcmp(host, "m.youtube.com") == 0) return "youtube";
	if (strcmp(host, "tidal.com") == 0 || (hlen > 10 && strcmp(host + hlen - 10, ".tidal.com") == 0)) return "tidal";
	if (strcmp(host, "music.apple.com") == 0) return "apple";
	if (strcmp(host, "soundcloud.com") == 0) return "soundcloud";
	if (strcmp(host, "twitter.com") == 0 || strcmp(host, "x.com") == 0) return "x";
	if (strcmp(host, "tiktok.com") == 0) return "tiktok";
	if (strcmp(host, "facebook.com") == 0) return "facebook";
	if (strcmp(host, "bandcamp.com") == 0 || (hlen > 13 && strcmp(host + hlen - 13, ".bandcamp.com") == 0)) return "bandcamp";
	if (strcmp(host, "deezer.com") == 0) return "deezer";
	if (rel_type && strcmp(rel_type, "official homepage") == 0) return "website";
	return NULL;
}

static void append_lucene_quoted(m_sb *sb, const char *s) {
	m_sb_append_n(sb, "\"", 1);
	for (const char *p = s ? s : ""; *p; p++) {
		if (*p == '\\' || *p == '"') m_sb_append_n(sb, "\\", 1);
		m_sb_append_n(sb, p, 1);
	}
	m_sb_append_n(sb, "\"", 1);
}

static int handle_artist_extras(const hw_app_http_req *req, hw_app_http_resp *resp) {
	char name[256] = { 0 };
	if (!fb_query_param(req->query, "name", name, sizeof(name))) {
		return fb_music_send_json_cached(resp, 400, "{\"error\":\"name is required\"}", NULL);
	}
	fb_music_trim(name);
	if (!name[0]) return fb_music_send_json_cached(resp, 400, "{\"error\":\"name is required\"}", NULL);

	char ckey[192];
	snprintf(ckey, sizeof(ckey), "ex:%.180s", name);
	for (char *p = ckey + 3; *p; p++) *p = (char)tolower((unsigned char)*p);
	char *cached = cache_get_json(g_info_cache, CAT_CACHE_SLOTS, ckey);
	if (cached) {
		fb_music_send_json_cached(resp, 200, cached, "public, max-age=3600");
		free(cached);
		return 1;
	}

	const char *mb_hdrs[2] = { "User-Agent: " MUSIC_UA, "Accept: application/json" };
	const char *adb_key = getenv("THEAUDIODB_API_KEY");
	if (!adb_key || !adb_key[0]) adb_key = "123";

	m_sb url;
	m_sb_init(&url, 256);
	m_sb_append(&url, "https://www.theaudiodb.com/api/v1/json/");
	m_sb_append_url_enc(&url, adb_key);
	m_sb_append(&url, "/search.php?s=");
	m_sb_append_url_enc(&url, name);
	mj_val *adb = url.oom ? NULL : fetch_json_url(url.data, mb_hdrs, 2, 8);
	m_sb_free(&url);

	const mj_val *adb_arr = mj_obj_get(adb, "artists");
	const mj_val *adb_hit = NULL;
	for (size_t i = 0; i < mj_arr_len(adb_arr); i++) {
		const mj_val *a = mj_arr_get(adb_arr, i);
		if (strcasecmp(mj_str(mj_obj_get(a, "strArtist"), ""), name) == 0) {
			adb_hit = a;
			break;
		}
	}

	char mbid[64] = { 0 };
	const char *adb_mbid = mj_str(mj_obj_get(adb_hit, "strMusicBrainzID"), "");
	if (adb_mbid[0]) {
		snprintf(mbid, sizeof(mbid), "%s", adb_mbid);
	} else {
		m_sb_init(&url, 256);
		m_sb_append(&url, "https://musicbrainz.org/ws/2/artist/?query=");
		m_sb q;
		m_sb_init(&q, 128);
		m_sb_append(&q, "artist:");
		append_lucene_quoted(&q, name);
		m_sb_append_url_enc(&url, q.data ? q.data : "");
		m_sb_free(&q);
		m_sb_append(&url, "&limit=3&fmt=json");
		mj_val *mb_search = url.oom ? NULL : fetch_json_url(url.data, mb_hdrs, 2, 8);
		m_sb_free(&url);

		const mj_val *mba = mj_obj_get(mb_search, "artists");
		for (size_t i = 0; i < mj_arr_len(mba); i++) {
			const mj_val *a = mj_arr_get(mba, i);
			if (strcasecmp(mj_str(mj_obj_get(a, "name"), ""), name) == 0 &&
			    mj_num(mj_obj_get(a, "score"), 0.0) >= 90.0) {
				snprintf(mbid, sizeof(mbid), "%s", mj_str(mj_obj_get(a, "id"), ""));
				break;
			}
		}
		mj_free(mb_search);
	}

	mj_val *mb_artist = NULL;
	if (mbid[0]) {
		char mb_url[192];
		snprintf(mb_url, sizeof(mb_url), "https://musicbrainz.org/ws/2/artist/%s?inc=url-rels&fmt=json", mbid);
		mb_artist = fetch_json_url(mb_url, mb_hdrs, 2, 8);
	}

	static const char *const k_order[] = {
		"instagram", "spotify", "youtube", "tidal", "apple", "soundcloud",
		"x", "tiktok", "facebook", "bandcamp", "deezer", "website"
	};
	char link_urls[12][512];
	memset(link_urls, 0, sizeof(link_urls));
	char wikidata_id[64] = { 0 };
	const mj_val *rels = mj_obj_get(mb_artist, "relations");
	for (size_t i = 0; i < mj_arr_len(rels); i++) {
		const mj_val *r = mj_arr_get(rels, i);
		const char *rurl = mj_str(mj_obj_get(mj_obj_get(r, "url"), "resource"), "");
		const char *rtype = mj_str(mj_obj_get(r, "type"), "");
		if (strcmp(rtype, "wikidata") == 0 && rurl[0]) {
			const char *sl = strrchr(rurl, '/');
			if (sl && sl[1]) snprintf(wikidata_id, sizeof(wikidata_id), "%s", sl + 1);
		}
		const char *kind = classify_social_link(rurl, rtype);
		if (!kind) continue;
		for (size_t k = 0; k < 12; k++) {
			if (strcmp(k_order[k], kind) == 0 && !link_urls[k][0]) {
				snprintf(link_urls[k], sizeof(link_urls[k]), "%s", rurl);
				break;
			}
		}
	}
	mj_free(mb_artist);

	char images[8][512];
	size_t img_n = 0;
	static const char *const k_fields[] = {
		"strArtistThumb", "strArtistFanart", "strArtistFanart2",
		"strArtistFanart3", "strArtistFanart4", "strArtistWideThumb"
	};
	for (size_t i = 0; i < sizeof(k_fields) / sizeof(k_fields[0]) && img_n < 8; i++) {
		const char *u = mj_str(mj_obj_get(adb_hit, k_fields[i]), "");
		if (strncmp(u, "https://", 8) == 0) {
			int dup = 0;
			for (size_t j = 0; j < img_n; j++) {
				if (strcmp(images[j], u) == 0) {
					dup = 1;
					break;
				}
			}
			if (!dup) snprintf(images[img_n++], 512, "%s", u);
		}
	}
	mj_free(adb);

	if (wikidata_id[0] && img_n < 8) {
		char wd_url[256];
		snprintf(wd_url, sizeof(wd_url),
		         "https://www.wikidata.org/wiki/Special:EntityData/%s.json", wikidata_id);
		mj_val *wd = fetch_json_url(wd_url, mb_hdrs, 2, 8);
		const mj_val *ent = mj_obj_get(mj_obj_get(wd, "entities"), wikidata_id);
		const mj_val *p18 = mj_obj_get(mj_obj_get(ent, "claims"), "P18");
		const mj_val *dv = mj_obj_get(mj_obj_get(mj_arr_get(p18, 0), "mainsnak"), "datavalue");
		const char *file = mj_str(mj_obj_get(dv, "value"), "");
		if (file[0]) {
			m_sb wu;
			m_sb_init(&wu, 256);
			m_sb_append(&wu, "https://commons.wikimedia.org/wiki/Special:FilePath/");
			m_sb_append_url_enc(&wu, file);
			m_sb_append(&wu, "?width=800");
			if (!wu.oom && wu.data && wu.len < 512) {
				int dup = 0;
				for (size_t j = 0; j < img_n; j++) {
					if (strcmp(images[j], wu.data) == 0) { dup = 1; break; }
				}
				if (!dup) snprintf(images[img_n++], 512, "%s", wu.data);
			}
			m_sb_free(&wu);
		}
		mj_free(wd);
	}

	m_sb out;
	m_sb_init(&out, 1024);
	m_sb_append(&out, "{\"links\":[");
	int first = 1;
	for (size_t k = 0; k < 12; k++) {
		if (!link_urls[k][0]) continue;
		if (!first) m_sb_append(&out, ",");
		first = 0;
		m_sb_append(&out, "{\"kind\":");
		m_sb_append_json_str(&out, k_order[k]);
		m_sb_append(&out, ",\"url\":");
		m_sb_append_json_str(&out, link_urls[k]);
		m_sb_append(&out, "}");
	}
	m_sb_append(&out, "],\"images\":[");
	for (size_t i = 0; i < img_n; i++) {
		if (i > 0) m_sb_append(&out, ",");
		m_sb_append_json_str(&out, images[i]);
	}
	m_sb_append(&out, "]}");

	if (!out.oom) {
		cache_put_json(g_info_cache, CAT_CACHE_SLOTS, ckey, out.data, INFO_TTL_SEC);
		fb_music_send_json_cached(resp, 200, out.data, "public, max-age=3600");
	} else {
		fb_music_send_json_cached(resp, 500, "{\"error\":\"Out of memory\"}", NULL);
	}
	m_sb_free(&out);
	return 1;
}

/* ---- Route 7/8/9: song-info, album-info, song-credits ---- */

static void clean_wiki_html(const char *raw, char *out, size_t cap) {
	if (!out || cap == 0) return;
	out[0] = '\0';
	if (!raw || !raw[0]) return;
	size_t n = 0;
	const char *p = raw;
	while (*p && n + 1 < cap) {
		if (strncasecmp(p, "<a ", 3) == 0 && strstr(p, "Read more on Last.fm")) {
			const char *end = strchr(p, '\0');
			const char *aend = strstr(p, "</a>");
			if (aend && aend < end) {
				p = aend + 4;
				if (*p == '.') p++;
				continue;
			}
		}
		if (*p == '<') {
			const char *gt = strchr(p, '>');
			if (gt) {
				p = gt + 1;
				continue;
			}
		}
		if (strncmp(p, "&quot;", 6) == 0) {
			out[n++] = '"';
			p += 6;
		} else if (strncmp(p, "&amp;", 5) == 0) {
			out[n++] = '&';
			p += 5;
		} else if (strncmp(p, "&#39;", 5) == 0) {
			out[n++] = '\'';
			p += 5;
		} else {
			out[n++] = *p++;
		}
	}
	out[n] = '\0';
	/* Strip trailing Last.fm license boilerplate. */
	char *uc = strstr(out, "User-contributed text is available under");
	if (uc) *uc = '\0';
	fb_music_trim(out);
}

static int handle_song_info(const hw_app_http_req *req, hw_app_http_resp *resp) {
	char title[256] = { 0 }, artist[256] = { 0 }, album_id[64] = { 0 };
	if (!fb_query_param(req->query, "title", title, sizeof(title)) ||
	    !fb_query_param(req->query, "artist", artist, sizeof(artist))) {
		return fb_music_send_json_cached(resp, 400, "{\"error\":\"title and artist are required\"}", NULL);
	}
	fb_music_trim(title);
	fb_music_trim(artist);
	if (!title[0] || !artist[0]) {
		return fb_music_send_json_cached(resp, 400, "{\"error\":\"title and artist are required\"}", NULL);
	}
	(void)fb_query_param(req->query, "albumId", album_id, sizeof(album_id));
	fb_music_trim(album_id);

	char na[64], nt[64], ckey[192];
	fb_music_norm_ascii(artist, na, sizeof(na), 0);
	fb_music_norm_ascii(title, nt, sizeof(nt), 0);
	snprintf(ckey, sizeof(ckey), "si:%.50s|%.60s|%.60s", album_id, na, nt);
	char *cached = cache_get_json(g_info_cache, CAT_CACHE_SLOTS, ckey);
	if (cached) {
		fb_music_send_json_cached(resp, 200, cached, "public, max-age=3600");
		free(cached);
		return 1;
	}

	const char *hdrs[1] = { "Accept: application/json" };
	char release_date[64] = { 0 };
	int is_digits = (album_id[0] != '\0');
	for (const char *p = album_id; *p; p++) {
		if (!isdigit((unsigned char)*p)) is_digits = 0;
	}
	if (is_digits) {
		char url[192];
		snprintf(url, sizeof(url), "https://itunes.apple.com/lookup?id=%s&country=US", album_id);
		mj_val *r = fetch_json_url(url, hdrs, 1, 8);
		const mj_val *arr = mj_obj_get(r, "results");
		for (size_t i = 0; i < mj_arr_len(arr); i++) {
			const char *rd = mj_str(mj_obj_get(mj_arr_get(arr, i), "releaseDate"), "");
			if (rd[0]) {
				snprintf(release_date, sizeof(release_date), "%s", rd);
				break;
			}
		}
		mj_free(r);
	}
	if (!release_date[0]) {
		m_sb url;
		m_sb_init(&url, 256);
		m_sb_append(&url, "https://itunes.apple.com/search?term=");
		m_sb q;
		m_sb_init(&q, 128);
		m_sb_appendf(&q, "%s %s", artist, title);
		m_sb_append_url_enc(&url, q.data ? q.data : "");
		m_sb_free(&q);
		m_sb_append(&url, "&entity=song&limit=10&country=US");
		mj_val *r = url.oom ? NULL : fetch_json_url(url.data, hdrs, 1, 8);
		m_sb_free(&url);
		const mj_val *arr = mj_obj_get(r, "results");
		char na_pref[13];
		snprintf(na_pref, sizeof(na_pref), "%.12s", na);
		char fallback_rd[64] = { 0 };
		for (size_t i = 0; i < mj_arr_len(arr); i++) {
			const mj_val *it = mj_arr_get(arr, i);
			if (strcmp(mj_str(mj_obj_get(it, "wrapperType"), ""), "track") != 0) continue;
			char it_t[64], it_a[64];
			fb_music_norm_ascii(mj_str(mj_obj_get(it, "trackName"), ""), it_t, sizeof(it_t), 0);
			if (strcmp(it_t, nt) != 0) continue;
			const char *rd = mj_str(mj_obj_get(it, "releaseDate"), "");
			if (!rd[0]) continue;
			fb_music_norm_ascii(mj_str(mj_obj_get(it, "artistName"), ""), it_a, sizeof(it_a), 0);
			if (na_pref[0] && strstr(it_a, na_pref) != NULL) {
				snprintf(release_date, sizeof(release_date), "%s", rd);
				break;
			}
			if (!fallback_rd[0]) snprintf(fallback_rd, sizeof(fallback_rd), "%s", rd);
		}
		if (!release_date[0] && fallback_rd[0]) {
			snprintf(release_date, sizeof(release_date), "%s", fallback_rd);
		}
		mj_free(r);
	}

	const char *kv[8] = { "method", "track.getInfo", "artist", artist, "track", title, "autocorrect", "1" };
	mj_val *lfm = fb_music_lastfm_call(kv, 4);
	const mj_val *tr = mj_obj_get(lfm, "track");
	const mj_val *wiki = mj_obj_get(tr, "wiki");
	char *full = calloc(1, 8192);
	char *summary = calloc(1, 2048);
	if (full && summary) {
		clean_wiki_html(mj_str(mj_obj_get(wiki, "content"), ""), full, 8192);
		clean_wiki_html(mj_str(mj_obj_get(wiki, "summary"), ""), summary, 2048);
		if (!summary[0] && full[0]) snprintf(summary, 401, "%s", full);
		if (!full[0] && summary[0]) snprintf(full, 8192, "%s", summary);
	}
	const char *src_url = mj_str(mj_obj_get(tr, "url"), "");
	int64_t listeners = mj_i64(mj_obj_get(tr, "listeners"), 0);
	int64_t playcount = mj_i64(mj_obj_get(tr, "playcount"), 0);

	m_sb out;
	m_sb_init(&out, 1024);
	m_sb_append(&out, "{\"releaseDate\":");
	m_sb_append_json_str_or_null(&out, release_date);
	if (full && full[0]) {
		m_sb_append(&out, ",\"bio\":{\"summary\":");
		m_sb_append_json_str(&out, summary && summary[0] ? summary : full);
		m_sb_append(&out, ",\"full\":");
		m_sb_append_json_str(&out, full);
		m_sb_append(&out, ",\"url\":");
		m_sb_append_json_str_or_null(&out, src_url);
		m_sb_append(&out, "}");
	} else {
		m_sb_append(&out, ",\"bio\":null");
	}
	m_sb_append(&out, ",\"sourceUrl\":");
	m_sb_append_json_str_or_null(&out, src_url);
	if (listeners > 0) m_sb_appendf(&out, ",\"listeners\":%lld", (long long)listeners);
	else m_sb_append(&out, ",\"listeners\":null");
	if (playcount > 0) m_sb_appendf(&out, ",\"playcount\":%lld", (long long)playcount);
	else m_sb_append(&out, ",\"playcount\":null");
	m_sb_append(&out, "}");

	free(full);
	free(summary);
	mj_free(lfm);

	if (!out.oom) {
		cache_put_json(g_info_cache, CAT_CACHE_SLOTS, ckey, out.data,
		               tr ? INFO_TTL_SEC : INFO_MISS_TTL_SEC);
		fb_music_send_json_cached(resp, 200, out.data, "public, max-age=3600");
	} else {
		fb_music_send_json_cached(resp, 500, "{\"error\":\"Out of memory\"}", NULL);
	}
	m_sb_free(&out);
	return 1;
}

typedef struct mb_credit_person {
	char name[128];
	char roles[8][64];
	size_t role_n;
} mb_credit_person;

typedef struct mb_credit_sec {
	const char *title;
	mb_credit_person people[32];
	size_t people_n;
} mb_credit_sec;

static void add_credit(mb_credit_sec secs[5], const char *sec_title, const char *name, const char *role) {
	if (!sec_title || !name || !name[0]) return;
	for (size_t s = 0; s < 5; s++) {
		if (strcmp(secs[s].title, sec_title) != 0) continue;
		mb_credit_person *p = NULL;
		for (size_t i = 0; i < secs[s].people_n; i++) {
			if (strcmp(secs[s].people[i].name, name) == 0) {
				p = &secs[s].people[i];
				break;
			}
		}
		if (!p) {
			if (secs[s].people_n >= 32) return;
			p = &secs[s].people[secs[s].people_n++];
			memset(p, 0, sizeof(*p));
			snprintf(p->name, sizeof(p->name), "%s", name);
		}
		if (role && role[0] && p->role_n < 8) {
			for (size_t r = 0; r < p->role_n; r++) {
				if (strcmp(p->roles[r], role) == 0) return;
			}
			snprintf(p->roles[p->role_n++], 64, "%s", role);
		}
		return;
	}
}

static void cap_words(char *s) {
	int start = 1;
	for (; *s; s++) {
		unsigned char c = (unsigned char)*s;
		if (isalnum(c)) {
			if (start) *s = (char)toupper(c);
			start = 0;
		} else {
			start = 1;
		}
	}
}

static void collect_mb_rels(mb_credit_sec secs[5], const mj_val *rels) {
	for (size_t i = 0; i < mj_arr_len(rels); i++) {
		const mj_val *r = mj_arr_get(rels, i);
		const char *tt = mj_str(mj_obj_get(r, "target-type"), "");
		if (strcmp(tt, "artist") == 0) {
			const char *aname = mj_str(mj_obj_get(mj_obj_get(r, "artist"), "name"), "");
			const char *rtype = mj_str(mj_obj_get(r, "type"), "");
			const mj_val *attrs = mj_obj_get(r, "attributes");
			size_t attr_n = mj_arr_len(attrs);
			const char *sec = NULL;
			char role_buf[64] = { 0 };
			const char *role = NULL;
			if (strcmp(rtype, "composer") == 0) { sec = "Written by"; role = "Composer"; }
			else if (strcmp(rtype, "lyricist") == 0) { sec = "Written by"; role = "Lyricist"; }
			else if (strcmp(rtype, "writer") == 0) { sec = "Written by"; role = "Songwriter"; }
			else if (strcmp(rtype, "arranger") == 0) { sec = "Written by"; role = "Arranger"; }
			else if (strcmp(rtype, "producer") == 0) {
				sec = "Produced by";
				role = "Producer";
				for (size_t a = 0; a < attr_n; a++) {
					const char *av = mj_str(mj_arr_get(attrs, a), "");
					if (strcmp(av, "executive") == 0) { role = "Executive Producer"; break; }
					if (strcmp(av, "co") == 0) { role = "Co-Producer"; }
				}
			} else if (strcmp(rtype, "programming") == 0) { sec = "Produced by"; role = "Programming"; }
			else if (strcmp(rtype, "mix") == 0) { sec = "Engineering"; role = "Mixing Engineer"; }
			else if (strcmp(rtype, "recording") == 0) { sec = "Engineering"; role = "Recording Engineer"; }
			else if (strcmp(rtype, "mastering") == 0) { sec = "Engineering"; role = "Mastering Engineer"; }
			else if (strcmp(rtype, "engineer") == 0 || strcmp(rtype, "audio") == 0 ||
			         strcmp(rtype, "sound") == 0) { sec = "Engineering"; role = "Engineer"; }
			else if (strcmp(rtype, "vocal") == 0) {
				sec = "Performers";
				const char *vattr = NULL;
				for (size_t a = 0; a < attr_n; a++) {
					const char *av = mj_str(mj_arr_get(attrs, a), "");
					if (strstr(av, "vocal") != NULL) { vattr = av; break; }
				}
				if (vattr) {
					snprintf(role_buf, sizeof(role_buf), "%s", vattr);
				} else if (attr_n > 0) {
					snprintf(role_buf, sizeof(role_buf), "%s vocals", mj_str(mj_arr_get(attrs, 0), ""));
				} else {
					snprintf(role_buf, sizeof(role_buf), "Vocals");
				}
				cap_words(role_buf);
				role = role_buf;
			} else if (strcmp(rtype, "instrument") == 0) {
				sec = "Performers";
				size_t pos = 0;
				for (size_t a = 0; a < attr_n; a++) {
					const char *av = mj_str(mj_arr_get(attrs, a), "");
					if (!av[0] || strcmp(av, "additional") == 0 ||
					    strcmp(av, "guest") == 0 || strcmp(av, "solo") == 0) continue;
					if (pos > 0 && pos + 2 < sizeof(role_buf)) {
						role_buf[pos++] = ',';
						role_buf[pos++] = ' ';
					}
					size_t al = strlen(av);
					if (pos + al >= sizeof(role_buf)) al = sizeof(role_buf) - 1 - pos;
					memcpy(role_buf + pos, av, al);
					pos += al;
					role_buf[pos] = '\0';
				}
				if (pos == 0) snprintf(role_buf, sizeof(role_buf), "Instruments");
				cap_words(role_buf);
				role = role_buf;
			} else if (strcmp(rtype, "performer") == 0) { sec = "Performers"; role = "Performer"; }
			if (sec && role) add_credit(secs, sec, aname, role);
		}
		const mj_val *wrels = mj_obj_get(mj_obj_get(r, "work"), "relations");
		if (wrels) collect_mb_rels(secs, wrels);
	}
}

static void append_credits_sections_json(m_sb *out, const mb_credit_sec secs[5],
                                         const char *const *order, size_t order_n) {
	m_sb_append(out, "[");
	int first_s = 1;
	for (size_t o = 0; o < order_n; o++) {
		const mb_credit_sec *sec = NULL;
		for (size_t s = 0; s < 5; s++) {
			if (strcmp(secs[s].title, order[o]) == 0 && secs[s].people_n > 0) {
				sec = &secs[s];
				break;
			}
		}
		if (!sec) continue;
		if (!first_s) m_sb_append(out, ",");
		first_s = 0;
		m_sb_append(out, "{\"title\":");
		m_sb_append_json_str(out, sec->title);
		m_sb_append(out, ",\"credits\":[");
		for (size_t p = 0; p < sec->people_n; p++) {
			if (p > 0) m_sb_append(out, ",");
			m_sb_append(out, "{\"name\":");
			m_sb_append_json_str(out, sec->people[p].name);
			m_sb_append(out, ",\"roles\":[");
			for (size_t r = 0; r < sec->people[p].role_n; r++) {
				if (r > 0) m_sb_append(out, ",");
				m_sb_append_json_str(out, sec->people[p].roles[r]);
			}
			m_sb_append(out, "]}");
		}
		m_sb_append(out, "]}");
	}
	m_sb_append(out, "]");
}

static int handle_song_credits(const hw_app_http_req *req, hw_app_http_resp *resp) {
	char title[256] = { 0 }, artist[256] = { 0 };
	if (!fb_query_param(req->query, "title", title, sizeof(title)) ||
	    !fb_query_param(req->query, "artist", artist, sizeof(artist))) {
		return fb_music_send_json_cached(resp, 400, "{\"error\":\"title and artist are required\"}", NULL);
	}
	fb_music_trim(title);
	fb_music_trim(artist);
	if (!title[0] || !artist[0]) {
		return fb_music_send_json_cached(resp, 400, "{\"error\":\"title and artist are required\"}", NULL);
	}

	char na[64], nt[64], ckey[192];
	fb_music_norm_ascii(artist, na, sizeof(na), 0);
	fb_music_norm_ascii(title, nt, sizeof(nt), 0);
	snprintf(ckey, sizeof(ckey), "sc:%s|%s", na, nt);
	char *cached = cache_get_json(g_info_cache, CAT_CACHE_SLOTS, ckey);
	if (cached) {
		int is_partial = (strstr(cached, "\"partial\":true") != NULL);
		fb_music_send_json_cached(resp, 200, cached, is_partial ? "no-store" : "public, max-age=3600");
		free(cached);
		return 1;
	}

	const char *mb_hdrs[2] = { "User-Agent: " MUSIC_UA, "Accept: application/json" };
	m_sb q, url;
	m_sb_init(&q, 256);
	m_sb_append(&q, "recording:");
	append_lucene_quoted(&q, title);
	m_sb_append(&q, " AND artist:");
	append_lucene_quoted(&q, artist);
	m_sb_append(&q, " AND video:false AND NOT comment:live AND NOT comment:mix"
	                " AND NOT comment:remix AND NOT comment:acapella"
	                " AND NOT comment:instrumental AND NOT comment:edit");
	m_sb_init(&url, 384);
	m_sb_append(&url, "https://musicbrainz.org/ws/2/recording?query=");
	m_sb_append_url_enc(&url, q.data ? q.data : "");
	m_sb_append(&url, "&limit=8&fmt=json");
	m_sb_free(&q);

	mj_val *search = url.oom ? NULL : fetch_json_url(url.data, mb_hdrs, 2, 12);
	m_sb_free(&url);

	int failed = (search == NULL);
	const mj_val *recs = mj_obj_get(search, "recordings");
	typedef struct mb_cand {
		const char *id;
		int has_disambig;
		size_t rel_cnt;
	} mb_cand;
	mb_cand cands[8];
	size_t cand_n = 0;
	for (size_t i = 0; i < mj_arr_len(recs) && cand_n < 8; i++) {
		const mj_val *r = mj_arr_get(recs, i);
		if (mj_num(mj_obj_get(r, "score"), 0.0) < 80.0 || mj_bool(mj_obj_get(r, "video"), 0)) continue;
		char rt[64];
		fb_music_norm_ascii(mj_str(mj_obj_get(r, "title"), ""), rt, sizeof(rt), 0);
		if (strcmp(rt, nt) != 0) continue;
		const char *rid = mj_str(mj_obj_get(r, "id"), NULL);
		if (!rid || !rid[0]) continue;
		cands[cand_n].id = rid;
		cands[cand_n].has_disambig = mj_str(mj_obj_get(r, "disambiguation"), "")[0] != '\0';
		cands[cand_n].rel_cnt = mj_arr_len(mj_obj_get(r, "releases"));
		cand_n++;
	}
	/* Sort: no disambiguation first, then most releases. */
	for (size_t i = 1; i < cand_n; i++) {
		mb_cand key = cands[i];
		size_t j = i;
		while (j > 0 && (cands[j - 1].has_disambig > key.has_disambig ||
		                 (cands[j - 1].has_disambig == key.has_disambig && cands[j - 1].rel_cnt < key.rel_cnt))) {
			cands[j] = cands[j - 1];
			j--;
		}
		cands[j] = key;
	}
	if (cand_n > 3) cand_n = 3;

	mb_credit_sec secs[5];
	memset(secs, 0, sizeof(secs));
	secs[0].title = "Performed by";
	secs[1].title = "Written by";
	secs[2].title = "Produced by";
	secs[3].title = "Engineering";
	secs[4].title = "Performers";
	char rec_url[128] = { 0 };
	size_t best_rel_total = 0;
	int added_performers = 0;
	for (size_t ci = 0; ci < cand_n; ci++) {
		char full_url[256];
		snprintf(full_url, sizeof(full_url),
		         "https://musicbrainz.org/ws/2/recording/%s?inc=artist-credits+artist-rels+work-rels+work-level-rels&fmt=json",
		         cands[ci].id);
		mj_val *full = fetch_json_url(full_url, mb_hdrs, 2, 12);
		if (full) {
			const mj_val *frels = mj_obj_get(full, "relations");
			size_t rtotal = mj_arr_len(frels);
			for (size_t ri = 0; ri < mj_arr_len(frels); ri++) {
				rtotal += mj_arr_len(mj_obj_get(mj_obj_get(mj_arr_get(frels, ri), "work"), "relations"));
			}
			if (!rec_url[0] || rtotal > best_rel_total) {
				best_rel_total = rtotal;
				snprintf(rec_url, sizeof(rec_url), "https://musicbrainz.org/recording/%s", cands[ci].id);
			}
			if (!added_performers) {
				const mj_val *ac = mj_obj_get(full, "artist-credit");
				for (size_t i = 0; i < mj_arr_len(ac); i++) {
					const mj_val *c = mj_arr_get(ac, i);
					const char *cname = mj_str(mj_obj_get(c, "name"), "");
					if (!cname[0]) cname = mj_str(mj_obj_get(mj_obj_get(c, "artist"), "name"), "");
					add_credit(secs, "Performed by", cname, NULL);
				}
				added_performers = 1;
			}
			collect_mb_rels(secs, frels);
			mj_free(full);
		} else {
			failed = 1;
		}
	}
	mj_free(search);

	static const char *const k_order[5] = {
		"Performed by", "Written by", "Produced by", "Engineering", "Performers"
	};
	m_sb out;
	m_sb_init(&out, 1024);
	m_sb_append(&out, "{\"sections\":");
	append_credits_sections_json(&out, secs, k_order, 5);
	m_sb_append(&out, ",\"url\":");
	m_sb_append_json_str_or_null(&out, rec_url);
	if (failed) m_sb_append(&out, ",\"partial\":true");
	m_sb_append(&out, "}");

	if (!out.oom) {
		cache_put_json(g_info_cache, CAT_CACHE_SLOTS, ckey, out.data,
		               failed ? INFO_MISS_TTL_SEC : INFO_TTL_SEC);
		fb_music_send_json_cached(resp, 200, out.data,
		                          failed ? "no-store" : "public, max-age=3600");
	} else {
		fb_music_send_json_cached(resp, 500, "{\"error\":\"Out of memory\"}", NULL);
	}
	m_sb_free(&out);
	return 1;
}

static int handle_album_info(const hw_app_http_req *req, hw_app_http_resp *resp) {
	char raw_title[256] = { 0 }, artist[256] = { 0 }, id[64] = { 0 };
	if (!fb_query_param(req->query, "title", raw_title, sizeof(raw_title)) ||
	    !fb_query_param(req->query, "artist", artist, sizeof(artist))) {
		return fb_music_send_json_cached(resp, 400, "{\"error\":\"title and artist are required\"}", NULL);
	}
	fb_music_trim(raw_title);
	fb_music_trim(artist);
	if (!raw_title[0] || !artist[0]) {
		return fb_music_send_json_cached(resp, 400, "{\"error\":\"title and artist are required\"}", NULL);
	}
	(void)fb_query_param(req->query, "id", id, sizeof(id));
	fb_music_trim(id);
	char trk_s[16] = { 0 };
	int want_tracks = 0;
	if (fb_query_param(req->query, "tracks", trk_s, sizeof(trk_s))) {
		want_tracks = atoi(trk_s);
		if (want_tracks < 0) want_tracks = 0;
	}

	/* Strip trailing " - Single" / " - EP" */
	char title[256];
	snprintf(title, sizeof(title), "%s", raw_title);
	size_t tl = strlen(title);
	if (tl >= 9 && strncasecmp(title + tl - 9, " - single", 9) == 0) title[tl - 9] = '\0';
	else if (tl >= 5 && strncasecmp(title + tl - 5, " - ep", 5) == 0) title[tl - 5] = '\0';
	fb_music_trim(title);

	char na[64], nt[64], ckey[192];
	fb_music_norm_ascii(artist, na, sizeof(na), 0);
	fb_music_norm_ascii(title, nt, sizeof(nt), 0);
	snprintf(ckey, sizeof(ckey), "ai:%.50s|%.60s|%.60s", id, na, nt);
	char *cached = cache_get_json(g_info_cache, CAT_CACHE_SLOTS, ckey);
	if (cached) {
		int is_partial = (strstr(cached, "\"partial\":true") != NULL);
		fb_music_send_json_cached(resp, 200, cached, is_partial ? "no-store" : "public, max-age=3600");
		free(cached);
		return 1;
	}

	const char *hdrs[1] = { "Accept: application/json" };
	char release_date[64] = { 0 }, genre[128] = { 0 }, copyright[256] = { 0 };
	int is_digits = (id[0] != '\0');
	for (const char *p = id; *p; p++) {
		if (!isdigit((unsigned char)*p)) is_digits = 0;
	}
	if (is_digits) {
		char url[192];
		snprintf(url, sizeof(url), "https://itunes.apple.com/lookup?id=%s&country=US", id);
		mj_val *r = fetch_json_url(url, hdrs, 1, 8);
		const mj_val *col = mj_arr_get(mj_obj_get(r, "results"), 0);
		snprintf(release_date, sizeof(release_date), "%s", mj_str(mj_obj_get(col, "releaseDate"), ""));
		snprintf(genre, sizeof(genre), "%s", mj_str(mj_obj_get(col, "primaryGenreName"), ""));
		snprintf(copyright, sizeof(copyright), "%s", mj_str(mj_obj_get(col, "copyright"), ""));
		mj_free(r);
	}

	const char *kv[8] = { "method", "album.getInfo", "artist", artist, "album", title, "autocorrect", "1" };
	mj_val *lfm = fb_music_lastfm_call(kv, 4);
	const mj_val *alb = mj_obj_get(lfm, "album");
	const mj_val *wiki = mj_obj_get(alb, "wiki");
	char *full = calloc(1, 8192);
	char *summary = calloc(1, 2048);
	if (full && summary) {
		clean_wiki_html(mj_str(mj_obj_get(wiki, "content"), ""), full, 8192);
		clean_wiki_html(mj_str(mj_obj_get(wiki, "summary"), ""), summary, 2048);
		if (!summary[0] && full[0]) snprintf(summary, 401, "%s", full);
	}
	int64_t listeners = mj_i64(mj_obj_get(alb, "listeners"), 0);
	int64_t playcount = mj_i64(mj_obj_get(alb, "playcount"), 0);
	const char *lfm_url = mj_str(mj_obj_get(alb, "url"), "");

	const char *mb_hdrs[2] = { "User-Agent: " MUSIC_UA, "Accept: application/json" };
	m_sb mq, murl;
	m_sb_init(&mq, 256);
	m_sb_append(&mq, "release:");
	append_lucene_quoted(&mq, title);
	m_sb_append(&mq, " AND artist:");
	append_lucene_quoted(&mq, artist);
	m_sb_init(&murl, 384);
	m_sb_append(&murl, "https://musicbrainz.org/ws/2/release?query=");
	m_sb_append_url_enc(&murl, mq.data ? mq.data : "");
	m_sb_free(&mq);
	m_sb_append(&murl, "&limit=8&fmt=json");
	mj_val *mb_search = murl.oom ? NULL : fetch_json_url(murl.data, mb_hdrs, 2, 12);
	m_sb_free(&murl);

	int failed = (mb_search == NULL);
	const char *rel_id = NULL;
	int best_official = -1;
	int best_diff = INT32_MAX;
	const mj_val *rels = mj_obj_get(mb_search, "releases");
	for (size_t i = 0; i < mj_arr_len(rels); i++) {
		const mj_val *r = mj_arr_get(rels, i);
		if (mj_num(mj_obj_get(r, "score"), 0.0) < 85.0) continue;
		char rt[64];
		fb_music_norm_ascii(mj_str(mj_obj_get(r, "title"), ""), rt, sizeof(rt), 0);
		if (strcmp(rt, nt) != 0) continue;
		int is_off = (strcmp(mj_str(mj_obj_get(r, "status"), ""), "Official") == 0);
		int tc = (int)mj_i64(mj_obj_get(r, "track-count"), 0);
		int diff = abs(tc - want_tracks);
		if (is_off > best_official || (is_off == best_official && diff < best_diff)) {
			best_official = is_off;
			best_diff = diff;
			rel_id = mj_str(mj_obj_get(r, "id"), NULL);
		}
	}

	char label[128] = { 0 }, credits_url[128] = { 0 };
	mb_credit_sec secs[5];
	memset(secs, 0, sizeof(secs));
	secs[0].title = "Performed by";
	secs[1].title = "Written by";
	secs[2].title = "Produced by";
	secs[3].title = "Engineering";
	secs[4].title = "Performers";
	if (rel_id && rel_id[0]) {
		char rfull_url[256];
		snprintf(rfull_url, sizeof(rfull_url),
		         "https://musicbrainz.org/ws/2/release/%s?inc=labels+artist-rels+recordings+recording-level-rels+work-rels+work-level-rels&fmt=json",
		         rel_id);
		mj_val *rel = fetch_json_url(rfull_url, mb_hdrs, 2, 12);
		if (rel) {
			snprintf(credits_url, sizeof(credits_url), "https://musicbrainz.org/release/%s", rel_id);
			const mj_val *li = mj_obj_get(rel, "label-info");
			for (size_t i = 0; i < mj_arr_len(li); i++) {
				const char *ln = mj_str(mj_obj_get(mj_obj_get(mj_arr_get(li, i), "label"), "name"), "");
				if (ln[0] && strcasecmp(ln, "[no label]") != 0) {
					snprintf(label, sizeof(label), "%s", ln);
					break;
				}
			}
			collect_mb_rels(secs, mj_obj_get(rel, "relations"));
			const mj_val *media = mj_obj_get(rel, "media");
			for (size_t m = 0; m < mj_arr_len(media); m++) {
				const mj_val *tracks = mj_obj_get(mj_arr_get(media, m), "tracks");
				for (size_t t = 0; t < mj_arr_len(tracks); t++) {
					const mj_val *rec = mj_obj_get(mj_arr_get(tracks, t), "recording");
					collect_mb_rels(secs, mj_obj_get(rec, "relations"));
				}
			}
			mj_free(rel);
		} else {
			failed = 1;
		}
	}
	mj_free(mb_search);

	static const char *const k_order[4] = { "Produced by", "Written by", "Engineering", "Performers" };
	m_sb out;
	m_sb_init(&out, 2048);
	m_sb_append(&out, "{\"releaseDate\":");
	m_sb_append_json_str_or_null(&out, release_date);
	m_sb_append(&out, ",\"genre\":");
	m_sb_append_json_str_or_null(&out, genre);
	m_sb_append(&out, ",\"copyright\":");
	m_sb_append_json_str_or_null(&out, copyright);
	m_sb_append(&out, ",\"label\":");
	m_sb_append_json_str_or_null(&out, label);
	if (full && full[0]) {
		m_sb_append(&out, ",\"bio\":{\"summary\":");
		m_sb_append_json_str(&out, summary && summary[0] ? summary : full);
		m_sb_append(&out, ",\"full\":");
		m_sb_append_json_str(&out, full);
		m_sb_append(&out, ",\"url\":");
		m_sb_append_json_str_or_null(&out, lfm_url);
		m_sb_append(&out, "}");
	} else {
		m_sb_append(&out, ",\"bio\":null");
	}
	if (listeners > 0) m_sb_appendf(&out, ",\"listeners\":%lld", (long long)listeners);
	else m_sb_append(&out, ",\"listeners\":null");
	if (playcount > 0) m_sb_appendf(&out, ",\"playcount\":%lld", (long long)playcount);
	else m_sb_append(&out, ",\"playcount\":null");
	m_sb_append(&out, ",\"tags\":[");
	const mj_val *tags = mj_obj_get(mj_obj_get(alb, "tags"), "tag");
	size_t tag_n = 0;
	if (tags && tags->kind == MJ_ARR) {
		for (size_t i = 0; i < mj_arr_len(tags) && tag_n < 5; i++) {
			const char *tname = mj_str(mj_obj_get(mj_arr_get(tags, i), "name"), "");
			if (!tname[0] || strncasecmp(tname, "albums i own", 12) == 0 ||
			    strncasecmp(tname, "album i own", 11) == 0 ||
			    strncasecmp(tname, "seen live", 9) == 0 ||
			    strncasecmp(tname, "favorite", 8) == 0 ||
			    strncasecmp(tname, "favourite", 9) == 0) continue;
			if (tag_n > 0) m_sb_append(&out, ",");
			m_sb_append_json_str(&out, tname);
			tag_n++;
		}
	} else if (tags && tags->kind == MJ_OBJ) {
		const char *tname = mj_str(mj_obj_get(tags, "name"), "");
		if (tname[0] && strncasecmp(tname, "albums i own", 12) != 0 &&
		    strncasecmp(tname, "album i own", 11) != 0 &&
		    strncasecmp(tname, "seen live", 9) != 0 &&
		    strncasecmp(tname, "favorite", 8) != 0 &&
		    strncasecmp(tname, "favourite", 9) != 0) {
			m_sb_append_json_str(&out, tname);
		}
	}
	m_sb_append(&out, "],\"credits\":");
	append_credits_sections_json(&out, secs, k_order, 4);
	m_sb_append(&out, ",\"creditsUrl\":");
	m_sb_append_json_str_or_null(&out, credits_url);
	if (failed) m_sb_append(&out, ",\"partial\":true");
	m_sb_append(&out, "}");

	free(full);
	free(summary);
	mj_free(lfm);

	if (!out.oom) {
		cache_put_json(g_info_cache, CAT_CACHE_SLOTS, ckey, out.data,
		               failed ? INFO_MISS_TTL_SEC : INFO_TTL_SEC);
		fb_music_send_json_cached(resp, 200, out.data,
		                          failed ? "no-store" : "public, max-age=3600");
	} else {
		fb_music_send_json_cached(resp, 500, "{\"error\":\"Out of memory\"}", NULL);
	}
	m_sb_free(&out);
	return 1;
}

/* ---- Sub-dispatcher ---- */

int fb_music_catalog_on_http(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	(void)st;
	const char *path = req->path;
	const char *method = req->method;

	if (strcmp(path, "/api/music/charts") == 0) {
		if (strcasecmp(method, "GET") != 0) return fb_music_send_json_cached(resp, 405, "{\"error\":\"Method not allowed\"}", NULL);
		return handle_charts(req, resp);
	}
	if (strcmp(path, "/api/music/search") == 0) {
		if (strcasecmp(method, "GET") != 0) return fb_music_send_json_cached(resp, 405, "{\"error\":\"Method not allowed\"}", NULL);
		return handle_search(req, resp);
	}
	if (strncmp(path, "/api/music/album/", 17) == 0 && path[17] != '\0' && strchr(path + 17, '/') == NULL) {
		if (strcasecmp(method, "GET") != 0) return fb_music_send_json_cached(resp, 405, "{\"error\":\"Method not allowed\"}", NULL);
		return handle_album(path + 17, resp);
	}
	if (strncmp(path, "/api/music/artist/", 18) == 0 && path[18] != '\0') {
		if (strcasecmp(method, "GET") != 0) return fb_music_send_json_cached(resp, 405, "{\"error\":\"Method not allowed\"}", NULL);
		const char *rest = path + 18;
		const char *slash = strchr(rest, '/');
		if (!slash) return handle_artist(rest, 0, req, resp);
		if (strcmp(slash, "/top") == 0 && (size_t)(slash - rest) > 0) {
			char idbuf[128];
			size_t n = (size_t)(slash - rest);
			if (n >= sizeof(idbuf)) n = sizeof(idbuf) - 1;
			memcpy(idbuf, rest, n);
			idbuf[n] = '\0';
			return handle_artist(idbuf, 1, req, resp);
		}
		return 0;
	}
	if (strcmp(path, "/api/music/radio") == 0) {
		if (strcasecmp(method, "GET") != 0) return fb_music_send_json_cached(resp, 405, "{\"error\":\"Method not allowed\"}", NULL);
		return handle_radio(req, resp);
	}
	if (strcmp(path, "/api/music/artist-extras") == 0) {
		if (strcasecmp(method, "GET") != 0) return fb_music_send_json_cached(resp, 405, "{\"error\":\"Method not allowed\"}", NULL);
		return handle_artist_extras(req, resp);
	}
	if (strcmp(path, "/api/music/song-info") == 0) {
		if (strcasecmp(method, "GET") != 0) return fb_music_send_json_cached(resp, 405, "{\"error\":\"Method not allowed\"}", NULL);
		return handle_song_info(req, resp);
	}
	if (strcmp(path, "/api/music/album-info") == 0) {
		if (strcasecmp(method, "GET") != 0) return fb_music_send_json_cached(resp, 405, "{\"error\":\"Method not allowed\"}", NULL);
		return handle_album_info(req, resp);
	}
	if (strcmp(path, "/api/music/song-credits") == 0) {
		if (strcasecmp(method, "GET") != 0) return fb_music_send_json_cached(resp, 405, "{\"error\":\"Method not allowed\"}", NULL);
		return handle_song_credits(req, resp);
	}
	return 0;
}

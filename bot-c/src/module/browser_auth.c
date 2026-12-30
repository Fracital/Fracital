/*
 * browser_auth.c - Native/custom browser OAuth 2.0 + PKCE (S256) sign-in
 * and revocable SHA-256-hashed Bearer tokens (frb_...) in C11.
 */
#define _POSIX_C_SOURCE 200809L

#include "fracital_browser_auth.h"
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
#include <openssl/rand.h>

/* ---- Dynamic string buffer ---- */

typedef struct ba_buf {
	char *data;
	size_t len;
	size_t cap;
	int oom;
} ba_buf;

static void ba_init(ba_buf *b, size_t cap) {
	b->len = 0;
	b->cap = cap > 64 ? cap : 256;
	b->data = malloc(b->cap);
	b->oom = (b->data == NULL);
	if (b->data) b->data[0] = '\0';
}

static void ba_free(ba_buf *b) {
	free(b->data);
	b->data = NULL;
	b->len = 0;
	b->cap = 0;
}

static int ba_reserve(ba_buf *b, size_t extra) {
	if (b->oom) return -1;
	size_t need = b->len + extra + 1;
	if (need <= b->cap) return 0;
	size_t ncap = b->cap * 2;
	while (ncap < need) ncap *= 2;
	char *nd = realloc(b->data, ncap);
	if (!nd) {
		b->oom = 1;
		return -1;
	}
	b->data = nd;
	b->cap = ncap;
	return 0;
}

static void ba_append_n(ba_buf *b, const char *s, size_t n) {
	if (!s || n == 0 || b->oom) return;
	if (ba_reserve(b, n) != 0) return;
	memcpy(b->data + b->len, s, n);
	b->len += n;
	b->data[b->len] = '\0';
}

static void ba_append(ba_buf *b, const char *s) {
	if (s) ba_append_n(b, s, strlen(s));
}

static void ba_appendf(ba_buf *b, const char *fmt, ...) {
	if (b->oom) return;
	va_list ap, ap2;
	va_start(ap, fmt);
	va_copy(ap2, ap);
	int n = vsnprintf(NULL, 0, fmt, ap);
	va_end(ap);
	if (n < 0 || ba_reserve(b, (size_t)n) != 0) {
		va_end(ap2);
		return;
	}
	vsnprintf(b->data + b->len, b->cap - b->len, fmt, ap2);
	va_end(ap2);
	b->len += (size_t)n;
}

static void ba_append_json_str(ba_buf *b, const char *s) {
	if (!s) {
		ba_append(b, "null");
		return;
	}
	ba_append_n(b, "\"", 1);
	for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
		unsigned char c = *p;
		if (c == '"') ba_append_n(b, "\\\"", 2);
		else if (c == '\\') ba_append_n(b, "\\\\", 2);
		else if (c == '\n') ba_append_n(b, "\\n", 2);
		else if (c == '\r') ba_append_n(b, "\\r", 2);
		else if (c == '\t') ba_append_n(b, "\\t", 2);
		else if (c < 0x20) continue;
		else ba_append_n(b, (const char *)&c, 1);
	}
	ba_append_n(b, "\"", 1);
}

static void ba_append_script_json_str(ba_buf *b, const char *s) {
	if (!s) {
		ba_append(b, "null");
		return;
	}
	ba_append_n(b, "\"", 1);
	for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
		unsigned char c = *p;
		if (c == '"') ba_append_n(b, "\\\"", 2);
		else if (c == '\\') ba_append_n(b, "\\\\", 2);
		else if (c == '\n') ba_append_n(b, "\\n", 2);
		else if (c == '\r') ba_append_n(b, "\\r", 2);
		else if (c == '\t') ba_append_n(b, "\\t", 2);
		else if (c == '<') ba_append_n(b, "\\u003c", 6);
		else if (c == '>') ba_append_n(b, "\\u003e", 6);
		else if (c == '&') ba_append_n(b, "\\u0026", 6);
		else if (c < 0x20) continue;
		else ba_append_n(b, (const char *)&c, 1);
	}
	ba_append_n(b, "\"", 1);
}

static void ba_append_json_str_or_null(ba_buf *b, const char *s) {
	if (!s || !s[0]) ba_append(b, "null");
	else ba_append_json_str(b, s);
}

static void ba_append_html(ba_buf *b, const char *s) {
	if (!s) return;
	for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
		unsigned char c = *p;
		if (c == '&') ba_append_n(b, "&amp;", 5);
		else if (c == '<') ba_append_n(b, "&lt;", 4);
		else if (c == '>') ba_append_n(b, "&gt;", 4);
		else if (c == '"') ba_append_n(b, "&quot;", 6);
		else if (c == '\'') ba_append_n(b, "&#39;", 5);
		else if (c < 0x20 && c != '\n' && c != '\r' && c != '\t') continue;
		else ba_append_n(b, (const char *)&c, 1);
	}
}

/* ---- Small helpers ---- */

static const char *pg_cell(const hw_app_pg_result *res, size_t row, size_t col) {
	if (!res || row >= res->row_count || col >= res->rows[row].col_count) return "";
	return res->rows[row].cols[col] ? res->rows[row].cols[col] : "";
}

static int parse_pg_bool(const char *val) {
	if (!val || !val[0]) return 0;
	return (val[0] == 't' || val[0] == 'T' || strcmp(val, "1") == 0 || strcasecmp(val, "true") == 0) ? 1 : 0;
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

static void format_iso8601(int64_t epoch_sec, char *out, size_t out_cap) {
	time_t t = (time_t)epoch_sec;
	struct tm gmt;
	gmtime_r(&t, &gmt);
	strftime(out, out_cap, "%Y-%m-%dT%H:%M:%SZ", &gmt);
}

static void url_encode_str(const char *src, char *dst, size_t dst_cap) {
	static const char hex[] = "0123456789ABCDEF";
	if (!dst || dst_cap == 0) return;
	if (!src) {
		dst[0] = '\0';
		return;
	}
	size_t n = 0;
	for (const unsigned char *p = (const unsigned char *)src; *p && n + 1 < dst_cap; p++) {
		unsigned char c = *p;
		if (isalnum(c) || c == '-' || c == '_' || c == '.' || c == '~') {
			dst[n++] = (char)c;
		} else {
			if (n + 3 >= dst_cap) break;
			dst[n++] = '%';
			dst[n++] = hex[c >> 4];
			dst[n++] = hex[c & 0x0F];
		}
	}
	dst[n] = '\0';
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

static int gen_random_hex(size_t nbytes, char *out, size_t out_cap) {
	static const char hex[] = "0123456789abcdef";
	if (!out || nbytes == 0 || nbytes > 64 || out_cap < nbytes * 2 + 1) return -1;
	uint8_t buf[64];
	if (RAND_bytes(buf, (int)nbytes) != 1) return -1;
	for (size_t i = 0; i < nbytes; i++) {
		out[i * 2] = hex[buf[i] >> 4];
		out[i * 2 + 1] = hex[buf[i] & 0x0F];
	}
	out[nbytes * 2] = '\0';
	OPENSSL_cleanse(buf, nbytes);
	return 0;
}

/* ---- SHA-256, Base64URL, and PKCE S256 ---- */

int fb_sha256_hex(const char *src, size_t len, char *out, size_t out_cap) {
	static const char hex[] = "0123456789abcdef";
	if (!src || !out || out_cap < 65) return -1;
	uint8_t digest[32];
	unsigned int dlen = 0;
	if (EVP_Digest(src, len, digest, &dlen, EVP_sha256(), NULL) != 1 || dlen != 32) {
		return -1;
	}
	for (size_t i = 0; i < 32; i++) {
		out[i * 2] = hex[digest[i] >> 4];
		out[i * 2 + 1] = hex[digest[i] & 0x0F];
	}
	out[64] = '\0';
	OPENSSL_cleanse(digest, sizeof(digest));
	return 0;
}

int fb_base64url_encode(const uint8_t *in, size_t len, char *out, size_t out_cap) {
	if (!in || !out) return -1;
	size_t b64_max = ((len + 2) / 3) * 4;
	if (out_cap < b64_max + 1) return -1;
	int n = EVP_EncodeBlock((unsigned char *)out, in, (int)len);
	if (n < 0) return -1;
	size_t ulen = (size_t)n;
	while (ulen > 0 && out[ulen - 1] == '=') ulen--;
	for (size_t i = 0; i < ulen; i++) {
		if (out[i] == '+') out[i] = '-';
		else if (out[i] == '/') out[i] = '_';
	}
	out[ulen] = '\0';
	return 0;
}

static int is_valid_pkce_verifier(const char *s) {
	if (!s) return 0;
	size_t n = strlen(s);
	if (n < 43 || n > 128) return 0;
	for (size_t i = 0; i < n; i++) {
		unsigned char c = (unsigned char)s[i];
		if (!(isalnum(c) || c == '-' || c == '.' || c == '_' || c == '~')) return 0;
	}
	return 1;
}

static int is_valid_pkce_challenge(const char *s) {
	if (!s) return 0;
	size_t n = strlen(s);
	if (n < 43 || n > 128) return 0;
	for (size_t i = 0; i < n; i++) {
		unsigned char c = (unsigned char)s[i];
		if (!(isalnum(c) || c == '-' || c == '_')) return 0;
	}
	return 1;
}

int fb_pkce_challenge_s256(const char *verifier, char *out, size_t out_cap) {
	if (!verifier || !out || out_cap < 45) return -1;
	uint8_t digest[32];
	unsigned int dlen = 0;
	if (EVP_Digest(verifier, strlen(verifier), digest, &dlen, EVP_sha256(), NULL) != 1 || dlen != 32) {
		return -1;
	}
	int rc = fb_base64url_encode(digest, sizeof(digest), out, out_cap);
	OPENSSL_cleanse(digest, sizeof(digest));
	return rc;
}

int fb_pkce_verify_s256(const char *verifier, const char *challenge) {
	if (!is_valid_pkce_verifier(verifier) || !is_valid_pkce_challenge(challenge)) return 0;
	char computed[64];
	if (fb_pkce_challenge_s256(verifier, computed, sizeof(computed)) != 0) return 0;
	size_t clen = strlen(computed);
	size_t elen = strlen(challenge);
	if (clen != elen) return 0;
	return CRYPTO_memcmp(computed, challenge, clen) == 0 ? 1 : 0;
}

/* ---- Client Registry & Strict Redirect URI Allowlist ---- */

static int is_forbidden_scheme(const char *scheme) {
	if (!scheme || !scheme[0]) return 1;
	return (strcasecmp(scheme, "javascript") == 0 ||
	        strcasecmp(scheme, "data") == 0 ||
	        strcasecmp(scheme, "vbscript") == 0 ||
	        strcasecmp(scheme, "file") == 0 ||
	        strcasecmp(scheme, "blob") == 0 ||
	        strcasecmp(scheme, "about") == 0) ? 1 : 0;
}

static int is_valid_scheme(const char *scheme) {
	if (!scheme) return 0;
	size_t n = strlen(scheme);
	if (n < 2 || n > 32) return 0;
	if (!isalpha((unsigned char)scheme[0])) return 0;
	for (size_t i = 1; i < n; i++) {
		unsigned char c = (unsigned char)scheme[i];
		if (!(isalnum(c) || c == '+' || c == '.' || c == '-')) return 0;
	}
	return 1;
}

static int is_valid_client_id(const char *id) {
	if (!id) return 0;
	size_t n = strlen(id);
	if (n < 2 || n > 64) return 0;
	for (size_t i = 0; i < n; i++) {
		unsigned char c = (unsigned char)id[i];
		if (!(isalnum(c) || c == '.' || c == '_' || c == '-')) return 0;
	}
	return 1;
}

static void init_default_client(fb_browser_client *c) {
	memset(c, 0, sizeof(*c));
	snprintf(c->id, sizeof(c->id), "fracital-browser");
	snprintf(c->name, sizeof(c->name), "Fracital Browser");
	snprintf(c->schemes[0], sizeof(c->schemes[0]), "fracital-browser");
	snprintf(c->schemes[1], sizeof(c->schemes[1]), "fracital");
	c->scheme_count = 2;
	c->allow_loopback = 1;
	c->redirect_uri_count = 0;
}

static void init_roblox_client(fb_browser_client *c) {
	memset(c, 0, sizeof(*c));
	snprintf(c->id, sizeof(c->id), "roblox-in-net");
	snprintf(c->name, sizeof(c->name), "Roblox (roblox.in.net)");
	c->scheme_count = 0;
	c->allow_loopback = 1;
	snprintf(c->redirect_uris[0], sizeof(c->redirect_uris[0]), "https://roblox.in.net/login?fracital_sso=1");
	snprintf(c->redirect_uris[1], sizeof(c->redirect_uris[1]), "https://roblox.int.eli.gift/login?fracital_sso=1");
	c->redirect_uri_count = 2;
}

/* Parses a JSON string array value starting at '[' inside `obj` for `key`. */
static size_t parse_json_str_array(const char *obj, const char *key,
                                   char *out_flat, size_t elem_stride, size_t max_elems) {
	char pat[64];
	snprintf(pat, sizeof(pat), "\"%s\"", key);
	const char *p = strstr(obj, pat);
	if (!p) return 0;
	p += strlen(pat);
	while (*p && isspace((unsigned char)*p)) p++;
	if (*p != ':') return 0;
	p++;
	while (*p && isspace((unsigned char)*p)) p++;
	if (*p != '[') return 0;
	p++;

	size_t count = 0;
	while (*p && *p != ']' && count < max_elems) {
		while (*p && (isspace((unsigned char)*p) || *p == ',')) p++;
		if (*p != '"') break;
		p++;
		char *dst = out_flat + count * elem_stride;
		size_t n = 0;
		while (*p && *p != '"' && n + 1 < elem_stride) {
			if (*p == '\\' && p[1]) {
				p++;
				dst[n++] = *p++;
			} else {
				dst[n++] = *p++;
			}
		}
		dst[n] = '\0';
		while (*p && *p != '"') {
			if (*p == '\\' && p[1]) p += 2;
			else p++;
		}
		if (*p == '"') p++;
		trim_inplace(dst);
		if (dst[0]) count++;
	}
	return count;
}

/* Finds the closing '}' matching an opening '{', respecting JSON strings. */
static const char *find_matching_brace(const char *open_brace) {
	if (!open_brace || *open_brace != '{') return NULL;
	int depth = 0;
	int in_str = 0;
	for (const char *p = open_brace; *p; p++) {
		if (in_str) {
			if (*p == '\\' && p[1]) {
				p++;
				continue;
			}
			if (*p == '"') in_str = 0;
			continue;
		}
		if (*p == '"') {
			in_str = 1;
		} else if (*p == '{') {
			depth++;
		} else if (*p == '}') {
			depth--;
			if (depth == 0) return p;
		}
	}
	return NULL;
}

int fb_browser_find_client(const char *client_id, const char *raw_env, fb_browser_client *out) {
	if (!client_id || !is_valid_client_id(client_id) || !out) return 0;

	int found = 0;
	fb_browser_client candidate;
	init_default_client(&candidate);
	if (strcmp(candidate.id, client_id) == 0) {
		*out = candidate;
		found = 1;
	}
	init_roblox_client(&candidate);
	if (strcmp(candidate.id, client_id) == 0) {
		*out = candidate;
		found = 1;
	}

	const char *env_str = raw_env ? raw_env : getenv("BROWSER_AUTH_CLIENTS");
	if (!env_str || !env_str[0]) return found;

	const char *p = env_str;
	while (*p && isspace((unsigned char)*p)) p++;
	if (*p != '[') return found;
	p++;

	while (*p) {
		while (*p && *p != '{' && *p != ']') p++;
		if (*p != '{') break;
		const char *end = find_matching_brace(p);
		if (!end) break;

		size_t obj_len = (size_t)(end - p + 1);
		char *obj = malloc(obj_len + 1);
		if (!obj) break;
		memcpy(obj, p, obj_len);
		obj[obj_len] = '\0';

		char id[68] = { 0 }, name[96] = { 0 };
		fb_json_get_string(obj, "id", id, sizeof(id));
		fb_json_get_string(obj, "name", name, sizeof(name));
		trim_inplace(id);
		trim_inplace(name);

		if (is_valid_client_id(id) && name[0] && strcmp(id, client_id) == 0) {
			fb_browser_client c;
			memset(&c, 0, sizeof(c));
			snprintf(c.id, sizeof(c.id), "%s", id);
			snprintf(c.name, sizeof(c.name), "%s", name);
			c.allow_loopback = fb_json_get_bool(obj, "allowLoopback", 1);

			char raw_schemes[FB_BROWSER_MAX_SCHEMES][36];
			memset(raw_schemes, 0, sizeof(raw_schemes));
			size_t sc = parse_json_str_array(obj, "schemes", &raw_schemes[0][0],
			                                 sizeof(raw_schemes[0]), FB_BROWSER_MAX_SCHEMES);
			for (size_t i = 0; i < sc; i++) {
				for (char *ch = raw_schemes[i]; *ch; ch++) *ch = (char)tolower((unsigned char)*ch);
				if (is_valid_scheme(raw_schemes[i]) &&
				    !is_forbidden_scheme(raw_schemes[i]) &&
				    strcmp(raw_schemes[i], "http") != 0 &&
				    strcmp(raw_schemes[i], "https") != 0 &&
				    c.scheme_count < FB_BROWSER_MAX_SCHEMES) {
					memcpy(c.schemes[c.scheme_count], raw_schemes[i], sizeof(c.schemes[0]));
					c.schemes[c.scheme_count][sizeof(c.schemes[0]) - 1] = '\0';
					c.scheme_count++;
				}
			}

			c.redirect_uri_count = parse_json_str_array(
				obj, "redirectUris", &c.redirect_uris[0][0],
				sizeof(c.redirect_uris[0]), FB_BROWSER_MAX_REDIRECT_URIS);

			*out = c;
			found = 1;
		}
		free(obj);
		p = end + 1;
	}
	return found;
}

int fb_browser_redirect_allowed(const fb_browser_client *client, const char *raw_uri) {
	if (!client || !raw_uri || !raw_uri[0]) return 0;
	size_t len = strlen(raw_uri);
	if (len > 512) return 0;
	for (size_t i = 0; i < len; i++) {
		unsigned char c = (unsigned char)raw_uri[i];
		if (c <= 0x20 || c >= 0x7F || c == '#') return 0;
	}

	const char *colon = strchr(raw_uri, ':');
	if (!colon || colon == raw_uri) return 0;
	size_t slen = (size_t)(colon - raw_uri);
	if (slen < 2 || slen > 32) return 0;

	char scheme[36];
	for (size_t i = 0; i < slen; i++) scheme[i] = (char)tolower((unsigned char)raw_uri[i]);
	scheme[slen] = '\0';
	if (!is_valid_scheme(scheme) || is_forbidden_scheme(scheme)) return 0;

	/* Reject userinfo in authority (scheme://user:pass@host). */
	if (colon[1] == '/' && colon[2] == '/') {
		const char *auth = colon + 3;
		const char *auth_end = auth;
		while (*auth_end && *auth_end != '/' && *auth_end != '?') {
			if (*auth_end == '@') return 0;
			auth_end++;
		}
	}

	/* 1. Exact allowlisted redirect URI. */
	for (size_t i = 0; i < client->redirect_uri_count; i++) {
		if (strcmp(client->redirect_uris[i], raw_uri) == 0) return 1;
	}

	/* 2. RFC 8252 loopback: http://127.0.0.1:<port>/..., http://localhost:<port>/..., http://[::1]:<port>/... */
	if (client->allow_loopback && strcmp(scheme, "http") == 0 && colon[1] == '/' && colon[2] == '/') {
		const char *auth = colon + 3;
		const char *auth_end = auth;
		while (*auth_end && *auth_end != '/' && *auth_end != '?') auth_end++;
		size_t alen = (size_t)(auth_end - auth);
		if (alen > 0 && alen < 128) {
			char authority[128];
			memcpy(authority, auth, alen);
			authority[alen] = '\0';

			const char *port_str = NULL;
			int is_loopback = 0;
			if (authority[0] == '[') {
				if (strncasecmp(authority, "[::1]:", 6) == 0) {
					is_loopback = 1;
					port_str = authority + 6;
				}
			} else {
				const char *pcol = strchr(authority, ':');
				if (pcol && pcol > authority && pcol[1]) {
					size_t hlen = (size_t)(pcol - authority);
					if ((hlen == 9 && strncasecmp(authority, "127.0.0.1", 9) == 0) ||
					    (hlen == 9 && strncasecmp(authority, "localhost", 9) == 0)) {
						is_loopback = 1;
						port_str = pcol + 1;
					}
				}
			}

			if (is_loopback && port_str && port_str[0]) {
				int all_digits = 1;
				for (const char *d = port_str; *d; d++) {
					if (!isdigit((unsigned char)*d)) {
						all_digits = 0;
						break;
					}
				}
				if (all_digits && strlen(port_str) <= 5) {
					long port = strtol(port_str, NULL, 10);
					if (port >= 1 && port <= 65535) return 1;
				}
			}
		}
	}

	/* 3. Registered custom URI scheme (non-http/https). */
	if (strcmp(scheme, "http") != 0 && strcmp(scheme, "https") != 0) {
		for (size_t i = 0; i < client->scheme_count; i++) {
			if (strcasecmp(client->schemes[i], scheme) == 0) return 1;
		}
	}

	return 0;
}

/* ---- Bearer Token Parsing & Sensitive Route Blocklist ---- */

int fb_browser_parse_bearer(const hw_app_http_req *req, char *out, size_t out_cap) {
	if (!req || !out || out_cap < 130) return 0;
	out[0] = '\0';
	const char *hdr = fb_http_get_header(req, "Authorization");
	if (!hdr) return 0;
	while (*hdr && isspace((unsigned char)*hdr)) hdr++;
	if (strncasecmp(hdr, "Bearer ", 7) != 0 && strncasecmp(hdr, "Bearer\t", 7) != 0) return 0;
	hdr += 7;
	while (*hdr && isspace((unsigned char)*hdr)) hdr++;

	size_t n = 0;
	while (hdr[n] && !isspace((unsigned char)hdr[n])) n++;
	/* Reject trailing non-whitespace tokens. */
	const char *tail = hdr + n;
	while (*tail && isspace((unsigned char)*tail)) tail++;
	if (*tail != '\0') return 0;

	if (n < 36 || n > 128 || n >= out_cap) return 0;
	if (strncmp(hdr, FB_BROWSER_TOKEN_PREFIX, 4) != 0) return 0;
	memcpy(out, hdr, n);
	out[n] = '\0';
	return 1;
}

int fb_browser_route_blocked(const char *method, const char *path) {
	if (!method || !path) return 0;
	if (strcasecmp(method, "POST") == 0) {
		if (strcmp(path, "/api/me/password") == 0 ||
		    strcmp(path, "/api/me/delete/request") == 0 ||
		    strcmp(path, "/api/me/delete/confirm") == 0 ||
		    strcmp(path, "/api/auth/browser/authorize") == 0) {
			return 1;
		}
	}
	if (strcasecmp(method, "DELETE") == 0) {
		if (strncmp(path, "/api/me/accounts/", 17) == 0 ||
		    strncmp(path, "/api/me/browser-tokens/", 23) == 0) {
			return 1;
		}
	}
	return 0;
}

/* ---- Lazy Idempotent Postgres Schema Setup ---- */

static void ensure_browser_auth_tables(fb_mod_state *st) {
	if (!st || !st->host) return;
	pthread_mutex_lock(&st->mu);
	int ready = st->browser_auth_tables_ready;
	pthread_mutex_unlock(&st->mu);
	if (ready) return;

	hw_app_pg_result r1, r2, r3;
	int ok1 = fb_pg_exec(
		st->host,
		"CREATE TABLE IF NOT EXISTS fracital_browser_auth_codes ("
		"  code_hash text PRIMARY KEY,"
		"  user_id text NOT NULL REFERENCES \"user\"(id) ON DELETE CASCADE,"
		"  client_id text NOT NULL,"
		"  client_name text NOT NULL,"
		"  redirect_uri text NOT NULL,"
		"  code_challenge text NOT NULL,"
		"  scope text NOT NULL DEFAULT 'account',"
		"  device_name text NOT NULL DEFAULT '',"
		"  created_at timestamptz NOT NULL DEFAULT NOW(),"
		"  expires_at timestamptz NOT NULL"
		")",
		0, NULL, &r1);
	fb_pg_result_free(&r1);

	int ok2 = fb_pg_exec(
		st->host,
		"CREATE TABLE IF NOT EXISTS fracital_browser_tokens ("
		"  id text PRIMARY KEY,"
		"  token_hash text NOT NULL UNIQUE,"
		"  user_id text NOT NULL REFERENCES \"user\"(id) ON DELETE CASCADE,"
		"  client_id text NOT NULL,"
		"  client_name text NOT NULL,"
		"  device_name text NOT NULL DEFAULT '',"
		"  scope text NOT NULL DEFAULT 'account',"
		"  created_at timestamptz NOT NULL DEFAULT NOW(),"
		"  last_used_at timestamptz NOT NULL DEFAULT NOW(),"
		"  expires_at timestamptz NOT NULL,"
		"  revoked_at timestamptz"
		")",
		0, NULL, &r2);
	fb_pg_result_free(&r2);

	int ok3 = fb_pg_exec(
		st->host,
		"CREATE INDEX IF NOT EXISTS fracital_browser_tokens_user "
		"ON fracital_browser_tokens (user_id, created_at DESC)",
		0, NULL, &r3);
	fb_pg_result_free(&r3);

	if (ok1 == 0 && ok2 == 0 && ok3 == 0) {
		pthread_mutex_lock(&st->mu);
		st->browser_auth_tables_ready = 1;
		pthread_mutex_unlock(&st->mu);
	}
}

/* ---- Bearer Token Authentication ---- */

int fb_browser_authenticate_token(const fb_host_api *host, const hw_app_http_req *req,
                                  fb_account_user *user_out) {
	if (!host || !req) return -1;
	char raw_tok[160];
	if (!fb_browser_parse_bearer(req, raw_tok, sizeof(raw_tok))) {
		return 0;
	}
	if (fb_browser_route_blocked(req->method ? req->method : "GET", req->path ? req->path : "")) {
		OPENSSL_cleanse(raw_tok, sizeof(raw_tok));
		return 0;
	}

	char hash[65];
	if (fb_sha256_hex(raw_tok, strlen(raw_tok), hash, sizeof(hash)) != 0) {
		OPENSSL_cleanse(raw_tok, sizeof(raw_tok));
		return -1;
	}
	OPENSSL_cleanse(raw_tok, sizeof(raw_tok));

	const char *p[1] = { hash };
	hw_app_pg_result res;
	int rc = fb_pg_exec(
		host,
		"SELECT t.id, EXTRACT(EPOCH FROM t.last_used_at)::bigint, "
		"       EXTRACT(EPOCH FROM t.expires_at)::bigint, "
		"       u.id, u.name, u.email, u.\"emailVerified\", COALESCE(u.image, '') "
		"FROM fracital_browser_tokens t "
		"JOIN \"user\" u ON u.id = t.user_id "
		"WHERE t.token_hash = $1 AND t.revoked_at IS NULL AND t.expires_at > NOW() "
		"LIMIT 1",
		1, p, &res);
	if (rc != 0) {
		fb_pg_result_free(&res);
		return 0;
	}
	if (res.row_count == 0 || res.rows[0].col_count < 8) {
		fb_pg_result_free(&res);
		return 0;
	}

	char tok_id[68];
	snprintf(tok_id, sizeof(tok_id), "%s", pg_cell(&res, 0, 0));
	int64_t last_used_sec = strtoll(pg_cell(&res, 0, 1), NULL, 10);
	int64_t exp_sec = strtoll(pg_cell(&res, 0, 2), NULL, 10);
	int64_t now_sec = fb_wall_sec(host);
	if (exp_sec <= now_sec) {
		fb_pg_result_free(&res);
		return 0;
	}

	fb_account_user u;
	memset(&u, 0, sizeof(u));
	snprintf(u.id, sizeof(u.id), "%s", pg_cell(&res, 0, 3));
	snprintf(u.name, sizeof(u.name), "%s", pg_cell(&res, 0, 4));
	snprintf(u.email, sizeof(u.email), "%s", pg_cell(&res, 0, 5));
	u.email_verified = parse_pg_bool(pg_cell(&res, 0, 6));
	snprintf(u.image, sizeof(u.image), "%s", pg_cell(&res, 0, 7));
	fb_pg_result_free(&res);

	/* Throttled last_used_at touch (every 5 minutes). */
	if (now_sec - last_used_sec > FB_BROWSER_TOUCH_INTERVAL_SEC && tok_id[0]) {
		const char *tp[1] = { tok_id };
		hw_app_pg_result tres;
		(void)fb_pg_exec(host, "UPDATE fracital_browser_tokens SET last_used_at = NOW() WHERE id = $1",
		                 1, tp, &tres);
		fb_pg_result_free(&tres);
	}

	(void)fb_accounts_load_user_meta(host, &u);
	if (u.banned) return -2;
	if (user_out) *user_out = u;
	return 1;
}

/* ---- HTML Consent & Error Page Rendering (GET /browser-auth) ---- */

static void add_browser_auth_security_headers(hw_app_http_resp *resp) {
	(void)fb_http_add_header(resp, "Cache-Control: no-store");
	(void)fb_http_add_header(resp, "X-Frame-Options: DENY");
	(void)fb_http_add_header(resp, "Content-Security-Policy: frame-ancestors 'none'");
	(void)fb_http_add_header(resp, "Referrer-Policy: no-referrer");
}

static int send_browser_auth_error_page(hw_app_http_resp *resp, const char *message) {
	add_browser_auth_security_headers(resp);
	ba_buf b;
	ba_init(&b, 1024);
	ba_append(&b,
		"<!doctype html><html lang=\"en\"><head>"
		"<meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
		"<meta name=\"robots\" content=\"noindex,nofollow\">"
		"<title>Sign-in Error &middot; Fracital</title>"
		"<style>body{margin:0;min-height:100vh;display:grid;place-items:center;padding:20px;background:#121116;color:#f5f4f8;font:14px/1.5 system-ui,sans-serif}"
		".card{max-width:400px;background:#1b1a22;border:1px solid #ffffff1a;border-radius:16px;padding:24px}"
		"h1{margin:0 0 8px;font-size:18px;color:#f87171}p{margin:0;color:#a4a0b5}</style>"
		"</head><body><div class=\"card\"><h1>Invalid browser sign-in request</h1><p>");
	ba_append_html(&b, message);
	ba_append(&b, "</p></div></body></html>");
	(void)fb_http_set_html(resp, b.oom ? 500 : 400, b.oom ? "Out of memory" : b.data);
	ba_free(&b);
	return 1;
}

static int handle_browser_auth_page(const hw_app_http_req *req, hw_app_http_resp *resp) {
	char client_id[96] = { 0 };
	char redirect_uri[544] = { 0 };
	char code_challenge[160] = { 0 };
	char method[32] = "S256";
	char state[256] = { 0 };
	char device_name[96] = { 0 };

	if (req->query) {
		(void)fb_query_param(req->query, "client_id", client_id, sizeof(client_id));
		(void)fb_query_param(req->query, "redirect_uri", redirect_uri, sizeof(redirect_uri));
		(void)fb_query_param(req->query, "code_challenge", code_challenge, sizeof(code_challenge));
		if (!fb_query_param(req->query, "code_challenge_method", method, sizeof(method)) || !method[0]) {
			snprintf(method, sizeof(method), "S256");
		}
		(void)fb_query_param(req->query, "state", state, sizeof(state));
		(void)fb_query_param(req->query, "device_name", device_name, sizeof(device_name));
	}
	trim_inplace(client_id);
	trim_inplace(redirect_uri);
	trim_inplace(code_challenge);
	trim_inplace(method);
	trim_inplace(state);
	trim_inplace(device_name);
	if (strlen(device_name) > 80) device_name[80] = '\0';

	fb_browser_client client;
	if (!fb_browser_find_client(client_id, NULL, &client)) {
		return send_browser_auth_error_page(resp, "Unrecognized browser client_id.");
	}
	if (!fb_browser_redirect_allowed(&client, redirect_uri)) {
		return send_browser_auth_error_page(resp, "The requested redirect_uri is not allowed for this browser.");
	}
	if (strcmp(method, "S256") != 0 || !is_valid_pkce_challenge(code_challenge)) {
		return send_browser_auth_error_page(resp, "A valid PKCE S256 code_challenge is required.");
	}
	size_t slen = strlen(state);
	if (slen < 8 || slen > 200) {
		return send_browser_auth_error_page(resp, "A state parameter (8-200 characters) is required.");
	}

	add_browser_auth_security_headers(resp);

	ba_buf b;
	ba_init(&b, 8192);
	ba_append(&b,
		"<!doctype html><html lang=\"en\"><head>"
		"<meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
		"<meta name=\"robots\" content=\"noindex,nofollow\"><title>Sign in to ");
	ba_append_html(&b, client.name);
	ba_append(&b,
		" &middot; Fracital</title><style>"
		":root{color-scheme:dark;--bg:#121116;--card:#1b1a22;--surface:#25232f;--border:#ffffff1a;--text:#f5f4f8;--muted:#a4a0b5;--accent:#fb74fe;--danger:#f87171;--ok:#34d399}"
		"*{box-sizing:border-box}button,input{font-family:inherit}"
		"body{margin:0;min-height:100vh;display:grid;place-items:center;padding:20px;background:radial-gradient(60% 50% at 50% 0%,#fb74fe1c,transparent),var(--bg);color:var(--text);font:14px/1.5 Inter,system-ui,-apple-system,sans-serif}"
		".card{width:100%;max-width:420px;background:var(--card);border:1px solid var(--border);border-radius:18px;padding:24px;box-shadow:0 24px 60px #00000080;display:flex;flex-direction:column;gap:16px}"
		".brand{display:flex;align-items:center;gap:10px}"
		".logo{width:36px;height:36px;flex-shrink:0;display:block}"
		"h1{margin:0;font-size:19px;line-height:1.25}p{margin:0;color:var(--muted);font-size:13px}"
		".user-box{display:flex;align-items:center;gap:12px;padding:12px;border-radius:12px;background:var(--surface);border:1px solid var(--border)}"
		".avatar{width:40px;height:40px;border-radius:999px;object-fit:cover;background:#fb74fe33;display:grid;place-items:center;font-weight:800;color:var(--accent);flex-shrink:0}"
		".meta{min-width:0}.meta strong{display:block;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}"
		".meta span{display:block;font-size:12px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}"
		".perms{margin:0;padding:10px 12px 10px 28px;border-radius:12px;background:#ffffff07;border:1px solid var(--border);color:var(--muted);font-size:12.5px}.perms li{margin:4px 0}"
		".tabs{display:grid;grid-template-columns:1fr 1fr;gap:4px;padding:4px;border-radius:10px;background:var(--surface)}"
		".tab{border:0;background:transparent;color:var(--muted);padding:7px;border-radius:8px;font-family:inherit;font-size:13px;font-weight:600;line-height:1.2;cursor:pointer}.tab.active{background:var(--accent);color:#141118}"
		"form{display:flex;flex-direction:column;gap:10px}"
		"input{width:100%;padding:10px 12px;border-radius:10px;border:1px solid var(--border);background:var(--surface);color:var(--text);font-family:inherit;font-size:13.5px;font-weight:500;line-height:1.2;outline:none}input:focus{border-color:var(--accent)}"
		".btn{width:100%;padding:10px 14px;border-radius:10px;border:1px solid transparent;font-family:inherit;font-size:13.5px;font-weight:700;line-height:1.2;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:8px;transition:filter .15s,background .15s}"
		".btn:disabled{opacity:.5;cursor:default}.btn-primary{background:var(--accent);color:#141118}.btn-primary:hover:not(:disabled){filter:brightness(1.08)}"
		".btn-secondary{background:var(--surface);color:var(--text);border-color:var(--border)}.btn-secondary:hover:not(:disabled){background:#2f2c3b}"
		".btn-ghost{background:transparent;color:var(--muted)}.btn-ghost:hover:not(:disabled){color:var(--text)}"
		".row{display:flex;gap:8px}.err{color:var(--danger);font-size:12.5px;font-weight:600;min-height:16px}.ok{color:var(--ok);font-size:13px;font-weight:600}"
		".hide{display:none!important}"
		"</style></head><body><main class=\"card\"><div class=\"brand\"><svg class=\"logo\" width=\"36\" height=\"36\" viewBox=\"0 0 128 128\" fill=\"none\" xmlns=\"http://www.w3.org/2000/svg\"><circle cx=\"64\" cy=\"64\" r=\"64\" fill=\"#FB74FE\"/><path fill-rule=\"evenodd\" clip-rule=\"evenodd\" d=\"M64 0C99.3462 0 128 28.6538 128 64C128 99.3462 99.3462 128 64 128C28.6538 128 0 99.3462 0 64C0 28.6538 28.6538 0 64 0ZM64 7C32.5198 7 7 32.5198 7 64C7 95.4802 32.5198 121 64 121C95.4802 121 121 95.4802 121 64C121 32.5198 95.4802 7 64 7Z\" fill=\"white\" fill-opacity=\"0.5\"/><path d=\"M51 87V41H81V51.5H62.1278V59.75H78.9222L76.5 70.25H62.1278V85L51 87Z\" fill=\"#FFE866\"/></svg><div><h1>Sign in to ");
	ba_append_html(&b, client.name);
	ba_append(&b, "</h1><p>Continue with your Fracital Account");
	if (device_name[0]) {
		ba_append(&b, " &middot; ");
		ba_append_html(&b, device_name);
	}
	ba_append(&b,
		"</p></div></div>"
		"<div id=\"loading\"><p>Checking your session&hellip;</p></div>"
		"<section id=\"consent\" class=\"hide\" style=\"display:flex;flex-direction:column;gap:12px\">"
		"<div class=\"user-box\"><div id=\"avatar\" class=\"avatar\"></div><div class=\"meta\"><strong id=\"uname\"></strong><span id=\"uhandle\"></span></div></div>"
		"<ul class=\"perms\">"
		"<li>Access your Fracital profile, settings, saved library, and playlists</li>"
		"<li>Sync browser features with your account (passwords &amp; account deletion stay web-only)</li>"
		"<li>Revoke access anytime from <strong>about:account</strong></li></ul>"
		"<button id=\"approve\" class=\"btn btn-primary\" type=\"button\">Continue to ");
	ba_append_html(&b, client.name);
	ba_append(&b,
		"</button><div class=\"row\">"
		"<button id=\"switch\" class=\"btn btn-secondary\" type=\"button\">Switch account</button>"
		"<button id=\"cancel\" class=\"btn btn-ghost\" type=\"button\">Cancel</button></div></section>"
		"<section id=\"signin\" class=\"hide\" style=\"display:flex;flex-direction:column;gap:12px\">"
		"<div class=\"tabs\"><button id=\"tab-in\" class=\"tab active\" type=\"button\">Sign in</button>"
		"<button id=\"tab-up\" class=\"tab\" type=\"button\">Create account</button></div>"
		"<form id=\"email-form\">"
		"<input id=\"f-name\" class=\"hide\" type=\"text\" placeholder=\"Display name\" autocomplete=\"name\" maxlength=\"60\">"
		"<input id=\"f-email\" type=\"email\" placeholder=\"Email\" autocomplete=\"email\" required>"
		"<input id=\"f-pass\" type=\"password\" placeholder=\"Password\" autocomplete=\"current-password\" minlength=\"8\" maxlength=\"120\" required>"
		"<button id=\"f-submit\" class=\"btn btn-primary\" type=\"submit\">Sign in</button></form>"
		"<div id=\"social-wrap\" class=\"hide\" style=\"display:flex;flex-direction:column;gap:8px\"><div id=\"socials\" style=\"display:flex;flex-direction:column;gap:8px\"></div></div>"
		"<button id=\"cancel-out\" class=\"btn btn-ghost\" type=\"button\">Cancel</button></section>"
		"<section id=\"redirecting\" class=\"hide\" style=\"display:flex;flex-direction:column;gap:10px\">"
		"<p class=\"ok\">Approved! Returning you to ");
	ba_append_html(&b, client.name);
	ba_append(&b,
		"&hellip;</p><a id=\"manual-link\" class=\"btn btn-primary\" href=\"#\" style=\"text-decoration:none\">Open ");
	ba_append_html(&b, client.name);
	ba_append(&b,
		"</a></section>"
		"<div id=\"err\" class=\"err\" role=\"alert\"></div>"
		"</main><script>const REQ={\"client_id\":");
	ba_append_script_json_str(&b, client.id);
	ba_append(&b, ",\"client_name\":");
	ba_append_script_json_str(&b, client.name);
	ba_append(&b, ",\"redirect_uri\":");
	ba_append_script_json_str(&b, redirect_uri);
	ba_append(&b, ",\"code_challenge\":");
	ba_append_script_json_str(&b, code_challenge);
	ba_append(&b, ",\"code_challenge_method\":\"S256\",\"state\":");
	ba_append_script_json_str(&b, state);
	ba_append(&b, ",\"device_name\":");
	ba_append_script_json_str(&b, device_name);
	ba_append(&b,
		"};const $=id=>document.getElementById(id);let mode=\"in\";"
		"function show(id){for(const s of[\"loading\",\"consent\",\"signin\",\"redirecting\"])$(s).classList.toggle(\"hide\",s!==id);}"
		"function setErr(m){$(\"err\").textContent=m||\"\";}"
		"function cancelFlow(){try{const u=new URL(REQ.redirect_uri);u.searchParams.set(\"error\",\"access_denied\");u.searchParams.set(\"state\",REQ.state);location.href=u.toString();}catch{window.close();}}"
		"async function apiJson(url,opts){const res=await fetch(url,{credentials:\"include\",...opts,headers:{\"Content-Type\":\"application/json\",...(opts&&opts.headers||{})}});const data=await res.json().catch(()=>({}));if(!res.ok)throw new Error(data.error||data.message||(\"Request failed (\"+res.status+\")\"));return data;}"
		"async function loadState(){setErr(\"\");show(\"loading\");try{const me=await apiJson(\"/api/auth/me\",{method:\"GET\"});if(me&&me.user){$(\"uname\").textContent=me.user.name||\"Fracital User\";const un=me.user.username||me.username;$(\"uhandle\").textContent=un?\"@\"+un:(me.user.email||\"\");const av=$(\"avatar\");av.textContent=\"\";if(me.user.image){const img=document.createElement(\"img\");img.src=me.user.image;img.className=\"avatar\";img.alt=\"\";av.replaceWith(img);img.id=\"avatar\";}else{av.textContent=(me.user.name||\"F\").slice(0,1).toUpperCase();}show(\"consent\");return;}}catch{}show(\"signin\");loadOptions();}"
		"async function loadOptions(){try{const opts=await apiJson(\"/api/me/options\",{method:\"GET\"});const list=(opts&&Array.isArray(opts.social))?opts.social:[];const box=$(\"socials\");box.innerHTML=\"\";const labels={google:\"Google\",discord:\"Discord\",github:\"GitHub\",microsoft:\"Microsoft\"};for(const p of list){const btn=document.createElement(\"button\");btn.type=\"button\";btn.className=\"btn btn-secondary\";btn.textContent=labels[p]||p;btn.onclick=()=>startSocial(p);box.appendChild(btn);}$(\"social-wrap\").classList.toggle(\"hide\",list.length===0);const autoProvider=(new URLSearchParams(location.search).get(\"provider\")||\"\").trim().toLowerCase();if(autoProvider&&list.includes(autoProvider)&&!window.__baAutoStarted){window.__baAutoStarted=true;startSocial(autoProvider);}}catch{}}"
		"async function startSocial(provider){setErr(\"\");try{const u=new URL(location.href);u.searchParams.delete(\"provider\");const back=u.pathname+u.search;const data=await apiJson(\"/api/auth/sign-in/social\",{method:\"POST\",body:JSON.stringify({provider,callbackURL:back,newUserCallbackURL:back,errorCallbackURL:back,disableRedirect:true})});if(!data||!data.url)throw new Error(\"Couldn't start \"+provider+\" sign-in\");location.href=data.url;}catch(e){setErr(e.message);}}"
		"$(\"tab-in\").onclick=()=>{mode=\"in\";$(\"tab-in\").classList.add(\"active\");$(\"tab-up\").classList.remove(\"active\");$(\"f-name\").classList.add(\"hide\");$(\"f-name\").required=false;$(\"f-pass\").autocomplete=\"current-password\";$(\"f-submit\").textContent=\"Sign in\";setErr(\"\");};"
		"$(\"tab-up\").onclick=()=>{mode=\"up\";$(\"tab-up\").classList.add(\"active\");$(\"tab-in\").classList.remove(\"active\");$(\"f-name\").classList.remove(\"hide\");$(\"f-name\").required=true;$(\"f-pass\").autocomplete=\"new-password\";$(\"f-submit\").textContent=\"Create account\";setErr(\"\");};"
		"$(\"email-form\").onsubmit=async e=>{e.preventDefault();setErr(\"\");$(\"f-submit\").disabled=true;try{const email=$(\"f-email\").value.trim(),password=$(\"f-pass\").value;if(mode===\"up\"){await apiJson(\"/api/auth/sign-up/email\",{method:\"POST\",body:JSON.stringify({name:$(\"f-name\").value.trim(),email,password})});}else{await apiJson(\"/api/auth/sign-in/email\",{method:\"POST\",body:JSON.stringify({email,password,rememberMe:true})});}await loadState();}catch(err){setErr(err.message);}finally{$(\"f-submit\").disabled=false;}};"
		"$(\"approve\").onclick=async()=>{setErr(\"\");$(\"approve\").disabled=true;try{const res=await apiJson(\"/api/auth/browser/authorize\",{method:\"POST\",body:JSON.stringify(REQ)});$(\"manual-link\").href=res.redirectUrl;show(\"redirecting\");location.href=res.redirectUrl;}catch(err){setErr(err.message);$(\"approve\").disabled=false;}};"
		"$(\"switch\").onclick=async()=>{setErr(\"\");await fetch(\"/api/auth/sign-out\",{method:\"POST\",credentials:\"include\",headers:{\"Content-Type\":\"application/json\"},body:\"{}\"}).catch(()=>{});await loadState();};"
		"$(\"cancel\").onclick=cancelFlow;$(\"cancel-out\").onclick=cancelFlow;loadState();"
		"</script></body></html>");

	(void)fb_http_set_html(resp, b.oom ? 500 : 200, b.oom ? "Out of memory" : b.data);
	ba_free(&b);
	return 1;
}

/* ---- POST /api/auth/browser/authorize (cookie-session only) ---- */

static int handle_browser_authorize(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	int auth_rc = fb_accounts_authenticate_cookie(st->host, req, &user, NULL);
	if (auth_rc == -1) {
		(void)fb_http_set_json(resp, 503, "{\"error\":\"Accounts unavailable\",\"code\":\"accounts_unavailable\"}");
		return 1;
	}
	if (auth_rc == -2) {
		(void)fb_http_set_json(resp, 403, "{\"error\":\"This account has been banned\"}");
		return 1;
	}
	if (auth_rc != 1) {
		(void)fb_http_set_json(resp, 401, "{\"error\":\"Not signed in\"}");
		return 1;
	}

	char rate_key[96];
	snprintf(rate_key, sizeof(rate_key), "bauth:%s", user.id);
	if (!fb_check_rate_limit(st, rate_key, 20)) {
		(void)fb_http_set_json(resp, 429, "{\"error\":\"Too many sign-in attempts — wait a few minutes and try again.\"}");
		return 1;
	}

	char raw_body[2048];
	if (req_body_str(req, raw_body, sizeof(raw_body)) != 0 || !raw_body[0]) {
		(void)fb_http_set_json(resp, 400, "{\"error\":\"Invalid authorization request\"}");
		return 1;
	}

	char client_id[96] = { 0 };
	char redirect_uri[544] = { 0 };
	char code_challenge[160] = { 0 };
	char method[32] = "S256";
	char state[256] = { 0 };
	char device_name[96] = { 0 };

	(void)fb_json_get_string(raw_body, "client_id", client_id, sizeof(client_id));
	(void)fb_json_get_string(raw_body, "redirect_uri", redirect_uri, sizeof(redirect_uri));
	(void)fb_json_get_string(raw_body, "code_challenge", code_challenge, sizeof(code_challenge));
	if (!fb_json_get_string(raw_body, "code_challenge_method", method, sizeof(method)) || !method[0]) {
		snprintf(method, sizeof(method), "S256");
	}
	(void)fb_json_get_string(raw_body, "state", state, sizeof(state));
	(void)fb_json_get_string(raw_body, "device_name", device_name, sizeof(device_name));

	trim_inplace(client_id);
	trim_inplace(redirect_uri);
	trim_inplace(code_challenge);
	trim_inplace(method);
	trim_inplace(state);
	trim_inplace(device_name);
	if (strlen(device_name) > 80) device_name[80] = '\0';

	if (strcmp(method, "S256") != 0 || !is_valid_pkce_challenge(code_challenge)) {
		(void)fb_http_set_json(resp, 400, "{\"error\":\"Invalid PKCE code_challenge\"}");
		return 1;
	}
	size_t slen = strlen(state);
	if (slen < 8 || slen > 200) {
		(void)fb_http_set_json(resp, 400, "{\"error\":\"state must be at least 8 characters\"}");
		return 1;
	}

	fb_browser_client client;
	if (!fb_browser_find_client(client_id, NULL, &client)) {
		(void)fb_http_set_json(resp, 400, "{\"error\":\"Unknown browser client_id\"}");
		return 1;
	}
	if (!fb_browser_redirect_allowed(&client, redirect_uri)) {
		(void)fb_http_set_json(resp, 400, "{\"error\":\"Disallowed redirect_uri\"}");
		return 1;
	}

	ensure_browser_auth_tables(st);

	uint8_t raw_code[32];
	if (RAND_bytes(raw_code, (int)sizeof(raw_code)) != 1) {
		(void)fb_http_set_json(resp, 500, "{\"error\":\"Could not generate authorization code\"}");
		return 1;
	}
	char code[64];
	int enc_rc = fb_base64url_encode(raw_code, sizeof(raw_code), code, sizeof(code));
	OPENSSL_cleanse(raw_code, sizeof(raw_code));
	if (enc_rc != 0) {
		(void)fb_http_set_json(resp, 500, "{\"error\":\"Could not encode authorization code\"}");
		return 1;
	}

	char code_hash[65];
	if (fb_sha256_hex(code, strlen(code), code_hash, sizeof(code_hash)) != 0) {
		OPENSSL_cleanse(code, sizeof(code));
		(void)fb_http_set_json(resp, 500, "{\"error\":\"Could not hash authorization code\"}");
		return 1;
	}

	int64_t exp_sec = fb_wall_sec(st->host) + FB_BROWSER_CODE_TTL_SEC;
	char exp_iso[40];
	format_iso8601(exp_sec, exp_iso, sizeof(exp_iso));

	hw_app_pg_result prune_res;
	(void)fb_pg_exec(st->host, "DELETE FROM fracital_browser_auth_codes WHERE expires_at < NOW()",
	                 0, NULL, &prune_res);
	fb_pg_result_free(&prune_res);

	const char *ins_p[8] = {
		code_hash, user.id, client.id, client.name, redirect_uri, code_challenge, device_name, exp_iso
	};
	hw_app_pg_result ins_res;
	if (fb_pg_exec(st->host,
	               "INSERT INTO fracital_browser_auth_codes "
	               "(code_hash, user_id, client_id, client_name, redirect_uri, code_challenge, scope, device_name, expires_at) "
	               "VALUES ($1, $2, $3, $4, $5, $6, 'account', $7, $8::timestamptz)",
	               8, ins_p, &ins_res) != 0) {
		fb_pg_result_free(&ins_res);
		OPENSSL_cleanse(code, sizeof(code));
		(void)fb_http_set_json(resp, 500, "{\"error\":\"Could not store authorization code\"}");
		return 1;
	}
	fb_pg_result_free(&ins_res);

	char enc_code[128], enc_state[640];
	url_encode_str(code, enc_code, sizeof(enc_code));
	url_encode_str(state, enc_state, sizeof(enc_state));
	OPENSSL_cleanse(code, sizeof(code));

	const char *sep = strchr(redirect_uri, '?') ? "&" : "?";
	char cb_url[1408];
	snprintf(cb_url, sizeof(cb_url), "%s%scode=%s&state=%s", redirect_uri, sep, enc_code, enc_state);

	ba_buf sb;
	ba_init(&sb, 1536);
	ba_append(&sb, "{\"redirectUrl\":");
	ba_append_json_str(&sb, cb_url);
	ba_appendf(&sb, ",\"expiresIn\":%lld}", (long long)FB_BROWSER_CODE_TTL_SEC);

	(void)fb_http_add_header(resp, "Cache-Control: no-store");
	(void)fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	ba_free(&sb);
	return 1;
}

/* ---- POST /api/auth/browser/token (PKCE code exchange -> frb_ Bearer token) ---- */

static int handle_browser_token(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	const char *ip = (req->client_ip && req->client_ip[0]) ? req->client_ip : "unknown";
	char rate_key[96];
	snprintf(rate_key, sizeof(rate_key), "btok:%s", ip);
	if (!fb_check_rate_limit(st, rate_key, 30)) {
		(void)fb_http_set_json(resp, 429, "{\"error\":\"Too many token requests — wait a few minutes and try again.\"}");
		return 1;
	}

	char raw_body[2048];
	if (req_body_str(req, raw_body, sizeof(raw_body)) != 0 || !raw_body[0]) {
		(void)fb_http_set_json(resp, 400, "{\"error\":\"Invalid token request\"}");
		return 1;
	}

	char grant_type[32] = "authorization_code";
	char client_id[96] = { 0 };
	char redirect_uri[544] = { 0 };
	char code[160] = { 0 };
	char code_verifier[160] = { 0 };
	char device_name[96] = { 0 };

	if (!fb_json_get_string(raw_body, "grant_type", grant_type, sizeof(grant_type)) || !grant_type[0]) {
		snprintf(grant_type, sizeof(grant_type), "authorization_code");
	}
	(void)fb_json_get_string(raw_body, "client_id", client_id, sizeof(client_id));
	(void)fb_json_get_string(raw_body, "redirect_uri", redirect_uri, sizeof(redirect_uri));
	(void)fb_json_get_string(raw_body, "code", code, sizeof(code));
	(void)fb_json_get_string(raw_body, "code_verifier", code_verifier, sizeof(code_verifier));
	(void)fb_json_get_string(raw_body, "device_name", device_name, sizeof(device_name));

	trim_inplace(grant_type);
	trim_inplace(client_id);
	trim_inplace(redirect_uri);
	trim_inplace(code);
	trim_inplace(code_verifier);
	trim_inplace(device_name);
	if (strlen(device_name) > 80) device_name[80] = '\0';

	if (strcmp(grant_type, "authorization_code") != 0) {
		(void)fb_http_set_json(resp, 400, "{\"error\":\"Unsupported grant_type\"}");
		return 1;
	}
	size_t clen = strlen(code);
	if (clen < 20 || clen > 128) {
		(void)fb_http_set_json(resp, 400, "{\"error\":\"Invalid authorization code\"}");
		return 1;
	}
	if (!is_valid_pkce_verifier(code_verifier)) {
		(void)fb_http_set_json(resp, 400, "{\"error\":\"Invalid PKCE code_verifier\"}");
		return 1;
	}

	fb_browser_client client;
	if (!fb_browser_find_client(client_id, NULL, &client) ||
	    !fb_browser_redirect_allowed(&client, redirect_uri)) {
		(void)fb_http_set_json(resp, 400, "{\"error\":\"Invalid client_id or redirect_uri\"}");
		return 1;
	}

	ensure_browser_auth_tables(st);

	char code_hash[65];
	if (fb_sha256_hex(code, clen, code_hash, sizeof(code_hash)) != 0) {
		(void)fb_http_set_json(resp, 500, "{\"error\":\"Could not verify authorization code\"}");
		return 1;
	}

	/* Atomic single-use burn: even racing requests can only redeem once. */
	const char *del_p[1] = { code_hash };
	hw_app_pg_result dres;
	if (fb_pg_exec(st->host,
	               "DELETE FROM fracital_browser_auth_codes WHERE code_hash = $1 "
	               "RETURNING user_id, client_id, client_name, redirect_uri, code_challenge, "
	               "          scope, device_name, EXTRACT(EPOCH FROM expires_at)::bigint",
	               1, del_p, &dres) != 0) {
		fb_pg_result_free(&dres);
		(void)fb_http_set_json(resp, 503, "{\"error\":\"Accounts unavailable\",\"code\":\"accounts_unavailable\"}");
		return 1;
	}
	if (dres.row_count == 0 || dres.rows[0].col_count < 8) {
		fb_pg_result_free(&dres);
		(void)fb_http_set_json(resp, 400, "{\"error\":\"Invalid or expired authorization code\"}");
		return 1;
	}

	char rec_uid[FB_ID_MAX], rec_cid[68], rec_cname[96], rec_redir[544];
	char rec_chal[160], rec_scope[32], rec_dev[96];
	snprintf(rec_uid, sizeof(rec_uid), "%s", pg_cell(&dres, 0, 0));
	snprintf(rec_cid, sizeof(rec_cid), "%s", pg_cell(&dres, 0, 1));
	snprintf(rec_cname, sizeof(rec_cname), "%s", pg_cell(&dres, 0, 2));
	snprintf(rec_redir, sizeof(rec_redir), "%s", pg_cell(&dres, 0, 3));
	snprintf(rec_chal, sizeof(rec_chal), "%s", pg_cell(&dres, 0, 4));
	snprintf(rec_scope, sizeof(rec_scope), "%s", pg_cell(&dres, 0, 5)[0] ? pg_cell(&dres, 0, 5) : "account");
	snprintf(rec_dev, sizeof(rec_dev), "%s", pg_cell(&dres, 0, 6));
	int64_t code_exp = strtoll(pg_cell(&dres, 0, 7), NULL, 10);
	fb_pg_result_free(&dres);

	int64_t now_sec = fb_wall_sec(st->host);
	if (code_exp <= now_sec) {
		(void)fb_http_set_json(resp, 400, "{\"error\":\"Invalid or expired authorization code\"}");
		return 1;
	}
	if (strcmp(rec_cid, client_id) != 0 || strcmp(rec_redir, redirect_uri) != 0) {
		(void)fb_http_set_json(resp, 400, "{\"error\":\"Authorization code does not match client_id or redirect_uri\"}");
		return 1;
	}
	if (!fb_pkce_verify_s256(code_verifier, rec_chal)) {
		(void)fb_http_set_json(resp, 400, "{\"error\":\"PKCE code_verifier mismatch\"}");
		return 1;
	}

	/* Load user and metadata, checking ban status. */
	const char *up[1] = { rec_uid };
	hw_app_pg_result ures;
	if (fb_pg_exec(st->host,
	               "SELECT id, name, email, COALESCE(image, '') FROM \"user\" WHERE id = $1 LIMIT 1",
	               1, up, &ures) != 0 || ures.row_count == 0) {
		fb_pg_result_free(&ures);
		(void)fb_http_set_json(resp, 404, "{\"error\":\"Account not found\"}");
		return 1;
	}
	fb_account_user u;
	memset(&u, 0, sizeof(u));
	snprintf(u.id, sizeof(u.id), "%s", pg_cell(&ures, 0, 0));
	snprintf(u.name, sizeof(u.name), "%s", pg_cell(&ures, 0, 1));
	snprintf(u.email, sizeof(u.email), "%s", pg_cell(&ures, 0, 2));
	snprintf(u.image, sizeof(u.image), "%s", pg_cell(&ures, 0, 3));
	fb_pg_result_free(&ures);

	(void)fb_accounts_load_user_meta(st->host, &u);
	if (u.banned) {
		(void)fb_http_set_json(resp, 403, "{\"error\":\"This account has been banned\"}");
		return 1;
	}

	char token_id[40];
	if (gen_random_hex(16, token_id, sizeof(token_id)) != 0) {
		(void)fb_http_set_json(resp, 500, "{\"error\":\"Could not generate token id\"}");
		return 1;
	}
	uint8_t raw_tok[32];
	if (RAND_bytes(raw_tok, (int)sizeof(raw_tok)) != 1) {
		(void)fb_http_set_json(resp, 500, "{\"error\":\"Could not generate access token\"}");
		return 1;
	}
	char tok_b64[64];
	int b64_rc = fb_base64url_encode(raw_tok, sizeof(raw_tok), tok_b64, sizeof(tok_b64));
	OPENSSL_cleanse(raw_tok, sizeof(raw_tok));
	if (b64_rc != 0) {
		(void)fb_http_set_json(resp, 500, "{\"error\":\"Could not encode access token\"}");
		return 1;
	}

	char access_token[96];
	snprintf(access_token, sizeof(access_token), "%s%s", FB_BROWSER_TOKEN_PREFIX, tok_b64);
	OPENSSL_cleanse(tok_b64, sizeof(tok_b64));

	char token_hash[65];
	if (fb_sha256_hex(access_token, strlen(access_token), token_hash, sizeof(token_hash)) != 0) {
		OPENSSL_cleanse(access_token, sizeof(access_token));
		(void)fb_http_set_json(resp, 500, "{\"error\":\"Could not hash access token\"}");
		return 1;
	}

	int64_t tok_exp = now_sec + FB_BROWSER_TOKEN_TTL_SEC;
	char tok_exp_iso[40];
	format_iso8601(tok_exp, tok_exp_iso, sizeof(tok_exp_iso));
	const char *final_dev = device_name[0] ? device_name : rec_dev;

	const char *tp[8] = {
		token_id, token_hash, u.id, rec_cid, rec_cname, final_dev, rec_scope, tok_exp_iso
	};
	hw_app_pg_result tres;
	if (fb_pg_exec(st->host,
	               "INSERT INTO fracital_browser_tokens "
	               "(id, token_hash, user_id, client_id, client_name, device_name, scope, expires_at) "
	               "VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz)",
	               8, tp, &tres) != 0) {
		fb_pg_result_free(&tres);
		OPENSSL_cleanse(access_token, sizeof(access_token));
		(void)fb_http_set_json(resp, 500, "{\"error\":\"Could not issue access token\"}");
		return 1;
	}
	fb_pg_result_free(&tres);

	ba_buf sb;
	ba_init(&sb, 1024);
	ba_append(&sb, "{\"token_type\":\"Bearer\",\"access_token\":");
	ba_append_json_str(&sb, access_token);
	OPENSSL_cleanse(access_token, sizeof(access_token));
	ba_appendf(&sb, ",\"expires_in\":%lld,\"expires_at\":", (long long)FB_BROWSER_TOKEN_TTL_SEC);
	ba_append_json_str(&sb, tok_exp_iso);
	ba_append(&sb, ",\"scope\":");
	ba_append_json_str(&sb, rec_scope);
	ba_append(&sb, ",\"token_id\":");
	ba_append_json_str(&sb, token_id);
	ba_append(&sb, ",\"user\":{\"id\":");
	ba_append_json_str(&sb, u.id);
	ba_append(&sb, ",\"name\":");
	ba_append_json_str(&sb, u.name);
	ba_append(&sb, ",\"username\":");
	ba_append_json_str_or_null(&sb, u.username);
	ba_append(&sb, ",\"image\":");
	ba_append_json_str_or_null(&sb, u.image);
	ba_appendf(&sb, ",\"premium\":%s}}", u.premium ? "true" : "false");

	(void)fb_http_add_header(resp, "Cache-Control: no-store");
	(void)fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	ba_free(&sb);
	return 1;
}

/* ---- POST /api/auth/browser/revoke ---- */

static int handle_browser_revoke(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	char raw_tok[160] = { 0 };
	if (!fb_browser_parse_bearer(req, raw_tok, sizeof(raw_tok))) {
		char body[512];
		if (req_body_str(req, body, sizeof(body)) == 0 && body[0]) {
			(void)fb_json_get_string(body, "token", raw_tok, sizeof(raw_tok));
			trim_inplace(raw_tok);
		}
	}

	if (strncmp(raw_tok, FB_BROWSER_TOKEN_PREFIX, 4) == 0 && strlen(raw_tok) >= 36) {
		ensure_browser_auth_tables(st);
		char hash[65];
		if (fb_sha256_hex(raw_tok, strlen(raw_tok), hash, sizeof(hash)) == 0) {
			const char *p[1] = { hash };
			hw_app_pg_result res;
			(void)fb_pg_exec(st->host,
			                 "UPDATE fracital_browser_tokens SET revoked_at = NOW() "
			                 "WHERE token_hash = $1 AND revoked_at IS NULL",
			                 1, p, &res);
			fb_pg_result_free(&res);
		}
	}
	OPENSSL_cleanse(raw_tok, sizeof(raw_tok));

	(void)fb_http_add_header(resp, "Cache-Control: no-store");
	(void)fb_http_set_json(resp, 200, "{\"ok\":true}");
	return 1;
}

/* ---- GET /api/me/browser-tokens & DELETE /api/me/browser-tokens/<id> ---- */

static int handle_me_browser_tokens_get(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	int auth_rc = fb_accounts_authenticate_req(st->host, req, &user, NULL);
	if (auth_rc == -1) {
		(void)fb_http_set_json(resp, 503, "{\"error\":\"Accounts unavailable\",\"code\":\"accounts_unavailable\"}");
		return 1;
	}
	if (auth_rc == -2) {
		(void)fb_http_set_json(resp, 403, "{\"error\":\"Account is banned\"}");
		return 1;
	}
	if (auth_rc != 1) {
		(void)fb_http_set_json(resp, 401, "{\"error\":\"Authentication required\"}");
		return 1;
	}

	ensure_browser_auth_tables(st);

	const char *p[1] = { user.id };
	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "SELECT id, client_id, client_name, device_name, scope, "
	               "       created_at::text, last_used_at::text, expires_at::text "
	               "FROM fracital_browser_tokens "
	               "WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > NOW() "
	               "ORDER BY last_used_at DESC, created_at DESC",
	               1, p, &res) != 0) {
		fb_pg_result_free(&res);
		(void)fb_http_set_json(resp, 200, "{\"tokens\":[]}");
		return 1;
	}

	ba_buf sb;
	ba_init(&sb, 1024);
	ba_append(&sb, "{\"tokens\":[");
	for (size_t i = 0; i < res.row_count; i++) {
		if (i > 0) ba_append_n(&sb, ",", 1);
		ba_append(&sb, "{\"id\":");
		ba_append_json_str(&sb, pg_cell(&res, i, 0));
		ba_append(&sb, ",\"clientId\":");
		ba_append_json_str(&sb, pg_cell(&res, i, 1));
		ba_append(&sb, ",\"clientName\":");
		ba_append_json_str(&sb, pg_cell(&res, i, 2));
		ba_append(&sb, ",\"deviceName\":");
		ba_append_json_str(&sb, pg_cell(&res, i, 3));
		ba_append(&sb, ",\"scope\":");
		ba_append_json_str(&sb, pg_cell(&res, i, 4));
		ba_append(&sb, ",\"createdAt\":");
		ba_append_json_str(&sb, pg_cell(&res, i, 5));
		ba_append(&sb, ",\"lastUsedAt\":");
		ba_append_json_str(&sb, pg_cell(&res, i, 6));
		ba_append(&sb, ",\"expiresAt\":");
		ba_append_json_str(&sb, pg_cell(&res, i, 7));
		ba_append_n(&sb, "}", 1);
	}
	ba_append(&sb, "]}");
	fb_pg_result_free(&res);

	(void)fb_http_add_header(resp, "Cache-Control: no-store");
	(void)fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	ba_free(&sb);
	return 1;
}

static int handle_me_browser_tokens_delete(fb_mod_state *st, const hw_app_http_req *req,
                                           const char *token_id, hw_app_http_resp *resp) {
	/* DELETE /api/me/browser-tokens/:id is blocked for Bearer tokens (cookie session only). */
	fb_account_user user;
	int auth_rc = fb_accounts_authenticate_req(st->host, req, &user, NULL);
	if (auth_rc == -1) {
		(void)fb_http_set_json(resp, 503, "{\"error\":\"Accounts unavailable\",\"code\":\"accounts_unavailable\"}");
		return 1;
	}
	if (auth_rc == -2) {
		(void)fb_http_set_json(resp, 403, "{\"error\":\"Account is banned\"}");
		return 1;
	}
	if (auth_rc != 1) {
		(void)fb_http_set_json(resp, 401, "{\"error\":\"Authentication required\"}");
		return 1;
	}

	if (!token_id || !token_id[0] || strlen(token_id) > 64) {
		(void)fb_http_set_json(resp, 400, "{\"error\":\"Invalid token id\"}");
		return 1;
	}
	for (const char *p = token_id; *p; p++) {
		unsigned char c = (unsigned char)*p;
		if (!(isalnum(c) || c == '-' || c == '_')) {
			(void)fb_http_set_json(resp, 400, "{\"error\":\"Invalid token id\"}");
			return 1;
		}
	}

	ensure_browser_auth_tables(st);

	const char *p[2] = { token_id, user.id };
	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "UPDATE fracital_browser_tokens SET revoked_at = NOW() "
	               "WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL RETURNING id",
	               2, p, &res) != 0) {
		fb_pg_result_free(&res);
		(void)fb_http_set_json(resp, 500, "{\"error\":\"Failed to revoke token\"}");
		return 1;
	}
	int found = (res.row_count > 0);
	fb_pg_result_free(&res);

	(void)fb_http_set_json(resp, found ? 200 : 404, found ? "{\"ok\":true}" : "{\"error\":\"Token not found\"}");
	return 1;
}

/* ---- Top-level HTTP Dispatcher ---- */

int fb_browser_auth_on_http(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	if (!st || !req || !req->path || !resp) return 0;
	const char *method = req->method ? req->method : "GET";
	const char *path = req->path;

	if (strcmp(path, "/browser-auth") == 0) {
		/* Critical cloak invariant: never reveal Fracital sign-in on decoy/unknown hosts. */
		if (!fb_is_direct_host(req)) return 0;
		if (strcasecmp(method, "GET") == 0) return handle_browser_auth_page(req, resp);
		(void)fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	if (strcmp(path, "/api/auth/browser/authorize") == 0) {
		if (strcasecmp(method, "POST") == 0) return handle_browser_authorize(st, req, resp);
		(void)fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	if (strcmp(path, "/api/auth/browser/token") == 0) {
		if (strcasecmp(method, "POST") == 0) return handle_browser_token(st, req, resp);
		(void)fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	if (strcmp(path, "/api/auth/browser/revoke") == 0) {
		if (strcasecmp(method, "POST") == 0) return handle_browser_revoke(st, req, resp);
		(void)fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	if (strcmp(path, "/api/me/browser-tokens") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_me_browser_tokens_get(st, req, resp);
		(void)fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	if (strncmp(path, "/api/me/browser-tokens/", 23) == 0 &&
	    path[23] != '\0' && strchr(path + 23, '/') == NULL) {
		if (strcasecmp(method, "DELETE") == 0) {
			return handle_me_browser_tokens_delete(st, req, path + 23, resp);
		}
		(void)fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	return 0;
}

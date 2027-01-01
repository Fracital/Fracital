/*
 * hw_fracital.c - C11 holyWisp native app module for Fracital (`use fracital;`).
 *
 * Implements HW_APP_ABI_VERSION 1 (`hw_app_module_v1`):
 *   - GET/HEAD /health (200 {"ok":true}, no-store, un-gated)
 *   - GET/HEAD/OPTIONS /api/ping (CORS *, 204/200, no-store, un-gated)
 *   - GET/HEAD /_/v (full RevIQ ad frame HTML, Origin-Agent-Cluster, X-V-Frame, CORS)
 *   - Estrogen firewall: bot-UA + missing-header blocking, SHA-256 PoW verification,
 *     replay-protected nonces, constant-time HMAC-SHA256 challenge & __estrogen_fw
 *     clearance cookies, inline PoW interstitial with per-host favicon, opt-in
 *     devGate strictly disabled when NODE_ENV=production
 *   - Per-domain decoy cloak routing (all CLOAKS_DIR decoys, SHA-256 derived
 *     loader/app/embed paths + legacy /8f3c1a.js & /1.html, strict realpath
 *     containment, CLOAK_DIRECT_HOSTS, AD_SETUP + //js.rev.iq/<host>, uncloak
 *     loader injection, pre-cached hot paths, SIGHUP reload under rwlock)
 *   - Direct host / & /index.html: dist/index.html + window.__FRX_CFG__ + SSR boot
 *     (SsrLoader + fr_ui theme vars) + AD_SETUP + //js.rev.iq/<host> + wcs cookie
 *   - Static dist asset serving & caching headers (Origin-Agent-Cluster: ?1 on
 *     /vendor/rt/, 1y immutable on stamped /assets/ & /vendor/<name>.<stamp>.*,
 *     no-store on 404s, max-age=300 must-revalidate on /sw.js, /libs/, *.svg)
 *   - /api/v/cfg, /api/ads/config, /api/v/cards, /api/v/img/:id,
 *     /api/extensions/filters, /api/extensions/filters/:id with x-frx-crypto: v1
 *     (wcs cookie + HKDF-SHA256 frx-api-cloak/v1 + XChaCha20-Poly1305) sealing
 */

#define _POSIX_C_SOURCE 200809L
#define _DEFAULT_SOURCE

#include "hw_fracital.h"

#include <arpa/inet.h>
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <limits.h>
#include <netdb.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

#include <openssl/crypto.h>
#include <openssl/evp.h>
#include <openssl/hmac.h>
#include <openssl/rand.h>
#include <openssl/sha.h>
#include <openssl/ssl.h>

#ifndef PATH_MAX
#define PATH_MAX 4096
#endif

#define FRACITAL_MAX_DECOYS         256
#define FRACITAL_MAX_DIRECT_HOSTS   64
#define FRACITAL_MAX_SPONSOR_CARDS  24
#define FRACITAL_IMG_CACHE_MAX      32
#define FRACITAL_IMG_CACHE_TTL_SEC  600
#define FRACITAL_IMG_MAX_BYTES      (2 * 1024 * 1024)
#define FRACITAL_FILTER_TTL_SEC     (24 * 3600)
#define FRACITAL_FILTER_MAX_BYTES   (30 * 1024 * 1024)
#define FRACITAL_MAX_FILE_BYTES     (16 * 1024 * 1024)
#define FRACITAL_DEFAULT_DIFFICULTY 14U
#define FRACITAL_MAX_SCORE          45
#define FRACITAL_CLEARANCE_TTL_SEC  86400
#define FRACITAL_CHALLENGE_TTL_SEC  120
#define FRACITAL_NONCE_RING_SIZE    4096

static const char AD_SETUP_SCRIPT[] =
	"<script data-ad-setup>(function () {\n"
	"window.__reviqRewardedGate = true;\n"
	"window.addEventListener(\"error\", function (e) {\n"
	"var t = e && e.target;\n"
	"if (t && t.tagName === \"SCRIPT\" && t.src && t.src.indexOf(\"rev.iq/\") !== -1) window.__frRevFailed = true;\n"
	"if (t && t.tagName === \"SCRIPT\" && t.src && t.src.indexOf(\"doubleclick.net/tag/js/gpt.js\") !== -1) window.__frGptFailed = true;\n"
	"}, true);\n"
	"var add = EventTarget.prototype.addEventListener;\n"
	"EventTarget.prototype.addEventListener = function (type, fn, opts) {\n"
	"if (type === \"click\" && this instanceof Element && this.hasAttribute(\"data-google-rewarded\") && this.getAttribute(\"data-av-rewarded\") !== \"true\") return;\n"
	"return add.call(this, type, fn, opts);\n"
	"};\n"
	"var hold = function (e) {\n"
	"if (!e || e.__held || typeof e.makeRewardedVisible !== \"function\") return;\n"
	"e.__held = true;\n"
	"var show = e.makeRewardedVisible;\n"
	"e.makeRewardedVisible = function () { return true; };\n"
	"window.__heldRewarded = { slot: e.slot, show: function () { return show.call(this); } };\n"
	"window.dispatchEvent(new Event(\"rewarded-held\"));\n"
	"};\n"
	"var g = (window.googletag = window.googletag || {});\n"
	"g.cmd = g.cmd || [];\n"
	"g.cmd.push(function () {\n"
	"var p = window.googletag.pubads(), on = p.addEventListener, ds = window.googletag.destroySlots;\n"
	"if (typeof ds === \"function\") {\n"
	"window.googletag.destroySlots = function (slots) {\n"
	"var h = window.__heldRewarded;\n"
	"if (h && (!slots || slots.indexOf(h.slot) !== -1)) { window.__heldRewarded = null; window.dispatchEvent(new Event(\"rewarded-held\")); }\n"
	"return ds.apply(this, arguments);\n"
	"};\n"
	"}\n"
	"p.addEventListener = function (type, fn) {\n"
	"if (type === \"rewardedSlotReady\" && typeof fn === \"function\") return on.call(this, type, function (e) { hold(e); return fn.apply(this, arguments); });\n"
	"return on.apply(this, arguments);\n"
	"};\n"
	"on.call(p, \"rewardedSlotReady\", hold);\n"
	"});\n"
	"})();</script>";

/* ---- Growable string buffer ------------------------------------------------------------------ */

typedef struct strbuf {
	char *data;
	size_t len;
	size_t cap;
	bool oom;
} strbuf;

static void sb_init(strbuf *sb, size_t init_cap) {
	sb->len = 0;
	sb->cap = init_cap > 64 ? init_cap : 256;
	sb->data = (char *)malloc(sb->cap);
	sb->oom = (sb->data == NULL);
	if (sb->data) sb->data[0] = '\0';
}

static void sb_free(strbuf *sb) {
	free(sb->data);
	sb->data = NULL;
	sb->len = 0;
	sb->cap = 0;
}

static int sb_reserve(strbuf *sb, size_t extra) {
	if (sb->oom) return -1;
	size_t need = sb->len + extra + 1;
	if (need <= sb->cap) return 0;
	size_t ncap = sb->cap;
	while (ncap < need) {
		if (ncap > (SIZE_MAX / 2)) {
			sb->oom = true;
			return -1;
		}
		ncap *= 2;
	}
	char *nd = (char *)realloc(sb->data, ncap);
	if (!nd) {
		sb->oom = true;
		return -1;
	}
	sb->data = nd;
	sb->cap = ncap;
	return 0;
}

static void sb_append_n(strbuf *sb, const char *s, size_t n) {
	if (!s || n == 0 || sb->oom) return;
	if (sb_reserve(sb, n) != 0) return;
	memcpy(sb->data + sb->len, s, n);
	sb->len += n;
	sb->data[sb->len] = '\0';
}

static void sb_append(strbuf *sb, const char *s) {
	if (s) sb_append_n(sb, s, strlen(s));
}

static void sb_appendf(strbuf *sb, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
static void sb_appendf(strbuf *sb, const char *fmt, ...) {
	if (sb->oom) return;
	va_list ap, ap2;
	va_start(ap, fmt);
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

static void sb_append_json_str(strbuf *sb, const char *s) {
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
		else if (c == '<') sb_append_n(sb, "\\u003c", 6);
		else if (c < 0x20) sb_appendf(sb, "\\u%04x", (unsigned int)c);
		else sb_append_n(sb, (const char *)&c, 1);
	}
	sb_append_n(sb, "\"", 1);
}

/* ---- Utility helpers ------------------------------------------------------------------------- */

static void bytes_to_hex(const uint8_t *in, size_t n, char *out) {
	static const char hex[] = "0123456789abcdef";
	for (size_t i = 0; i < n; i++) {
		out[i * 2] = hex[(in[i] >> 4) & 0x0f];
		out[i * 2 + 1] = hex[in[i] & 0x0f];
	}
	out[n * 2] = '\0';
}

static int sha256_hex(const void *data, size_t len, char out[65]) {
	uint8_t digest[SHA256_DIGEST_LENGTH];
	if (!SHA256((const unsigned char *)data, len, digest)) return -1;
	bytes_to_hex(digest, SHA256_DIGEST_LENGTH, out);
	return 0;
}

static int hmac_sha256_raw(const void *key, size_t key_len,
                           const void *msg, size_t msg_len,
                           uint8_t out[SHA256_DIGEST_LENGTH]) {
	unsigned int dlen = 0;
	if (!HMAC(EVP_sha256(), key, (int)key_len,
	          (const unsigned char *)msg, msg_len, out, &dlen) ||
	    dlen != SHA256_DIGEST_LENGTH) {
		return -1;
	}
	return 0;
}

static int hmac_sha256_hex(const char *secret, const char *msg, char out[65]) {
	uint8_t digest[SHA256_DIGEST_LENGTH];
	if (hmac_sha256_raw(secret, strlen(secret), msg, strlen(msg), digest) != 0) return -1;
	bytes_to_hex(digest, SHA256_DIGEST_LENGTH, out);
	return 0;
}

static int random_hex(size_t nbytes, char *out) {
	uint8_t buf[32];
	if (nbytes > sizeof(buf)) return -1;
	if (RAND_bytes(buf, (int)nbytes) != 1) return -1;
	bytes_to_hex(buf, nbytes, out);
	return 0;
}

static const char *find_case_substr(const char *haystack, size_t hlen, const char *needle) {
	size_t nlen = strlen(needle);
	if (nlen == 0 || nlen > hlen) return NULL;
	for (size_t i = 0; i + nlen <= hlen; i++) {
		if (strncasecmp(haystack + i, needle, nlen) == 0) return haystack + i;
	}
	return NULL;
}

static const char *req_header(const hw_app_http_req *req, const char *name) {
	if (!req || !req->headers || !name) return NULL;
	for (size_t i = 0; i < req->header_count; i++) {
		if (req->headers[i].name && strcasecmp(req->headers[i].name, name) == 0) {
			return req->headers[i].value ? req->headers[i].value : "";
		}
	}
	return NULL;
}

static const char *req_effective_host(const hw_app_http_req *req) {
	const char *xfh = req_header(req, "x-forwarded-host");
	if (xfh && *xfh) return xfh;
	if (req->host && *req->host) return req->host;
	const char *h = req_header(req, "host");
	return (h && *h) ? h : "";
}

static int resp_add_header(hw_app_http_resp *resp, const char *line) {
	if (!resp || !line || resp->extra_header_count >= HW_APP_MAX_HEADERS) return -1;
	if (strchr(line, '\r') || strchr(line, '\n')) return -1;
	int n = snprintf(resp->extra_headers[resp->extra_header_count], HW_APP_MAX_HDR_LINE, "%s", line);
	if (n < 0 || (size_t)n >= HW_APP_MAX_HDR_LINE) return -1;
	resp->extra_header_count++;
	return 0;
}

static int resp_set_header(hw_app_http_resp *resp, const char *name, const char *value) {
	if (!resp || !name || !value) return -1;
	if (strchr(name, '\r') || strchr(name, '\n') || strchr(value, '\r') || strchr(value, '\n')) return -1;
	size_t nlen = strlen(name);
	char line[HW_APP_MAX_HDR_LINE];
	int wn = snprintf(line, sizeof(line), "%s: %s", name, value);
	if (wn < 0 || (size_t)wn >= sizeof(line)) return -1;
	for (size_t i = 0; i < resp->extra_header_count; i++) {
		if (strncasecmp(resp->extra_headers[i], name, nlen) == 0 &&
		    resp->extra_headers[i][nlen] == ':') {
			memcpy(resp->extra_headers[i], line, (size_t)wn + 1);
			return 0;
		}
	}
	return resp_add_header(resp, line);
}

static int resp_set_bytes(hw_app_http_resp *resp, int status, const char *ctype,
                          const void *data, size_t len) {
	resp->status = status;
	if (ctype) {
		snprintf(resp->content_type, sizeof(resp->content_type), "%s", ctype);
	}
	if (resp->body && resp->body != resp->inline_body) {
		free(resp->body);
	}
	resp->body = resp->inline_body;
	resp->body_len = 0;
	resp->body_cap = HW_APP_INLINE_BODY;
	resp->inline_body[0] = '\0';
	if (data && len > 0) {
		if (len < HW_APP_INLINE_BODY) {
			memcpy(resp->inline_body, data, len);
			resp->inline_body[len] = '\0';
			resp->body = resp->inline_body;
			resp->body_len = len;
			resp->body_cap = HW_APP_INLINE_BODY;
		} else {
			resp->body = (uint8_t *)malloc(len + 1);
			if (!resp->body) {
				resp->body = resp->inline_body;
				return -1;
			}
			memcpy(resp->body, data, len);
			resp->body[len] = '\0';
			resp->body_len = len;
			resp->body_cap = len + 1;
		}
	}
	return 0;
}

static int resp_set_bytes_head_aware(const hw_app_http_req *req, hw_app_http_resp *resp,
                                     int status, const char *ctype,
                                     const void *data, size_t len) {
	if (req && req->method && strcmp(req->method, "HEAD") == 0) {
		resp->has_head_len = 1;
		resp->head_content_length = (uint64_t)len;
		return resp_set_bytes(resp, status, ctype, NULL, 0);
	}
	return resp_set_bytes(resp, status, ctype, data, len);
}

static int resp_set_str(hw_app_http_resp *resp, int status, const char *ctype, const char *str) {
	return resp_set_bytes(resp, status, ctype, str, str ? strlen(str) : 0);
}

static char *read_file_bounded(const char *path, size_t *out_len) {
	struct stat st;
	if (stat(path, &st) != 0 || !S_ISREG(st.st_mode)) return NULL;
	if (st.st_size < 0 || (size_t)st.st_size > FRACITAL_MAX_FILE_BYTES) return NULL;
	FILE *fp = fopen(path, "rb");
	if (!fp) return NULL;
	size_t sz = (size_t)st.st_size;
	char *buf = (char *)malloc(sz + 1);
	if (!buf) {
		fclose(fp);
		return NULL;
	}
	size_t n = sz > 0 ? fread(buf, 1, sz, fp) : 0;
	fclose(fp);
	if (n != sz) {
		free(buf);
		return NULL;
	}
	buf[sz] = '\0';
	if (out_len) *out_len = sz;
	return buf;
}

static const char *mime_for_path(const char *path) {
	const char *dot = strrchr(path, '.');
	if (!dot) return "application/octet-stream";
	if (strcasecmp(dot, ".html") == 0) return "text/html; charset=utf-8";
	if (strcasecmp(dot, ".js") == 0 || strcasecmp(dot, ".mjs") == 0 || strcasecmp(dot, ".cjs") == 0)
		return "text/javascript; charset=utf-8";
	if (strcasecmp(dot, ".css") == 0) return "text/css; charset=utf-8";
	if (strcasecmp(dot, ".json") == 0) return "application/json; charset=utf-8";
	if (strcasecmp(dot, ".svg") == 0) return "image/svg+xml";
	if (strcasecmp(dot, ".png") == 0) return "image/png";
	if (strcasecmp(dot, ".jpg") == 0 || strcasecmp(dot, ".jpeg") == 0) return "image/jpeg";
	if (strcasecmp(dot, ".gif") == 0) return "image/gif";
	if (strcasecmp(dot, ".webp") == 0) return "image/webp";
	if (strcasecmp(dot, ".avif") == 0) return "image/avif";
	if (strcasecmp(dot, ".ico") == 0) return "image/x-icon";
	if (strcasecmp(dot, ".woff2") == 0) return "font/woff2";
	if (strcasecmp(dot, ".woff") == 0) return "font/woff";
	if (strcasecmp(dot, ".ttf") == 0) return "font/ttf";
	if (strcasecmp(dot, ".otf") == 0) return "font/otf";
	if (strcasecmp(dot, ".txt") == 0) return "text/plain; charset=utf-8";
	if (strcasecmp(dot, ".xml") == 0) return "application/xml; charset=utf-8";
	if (strcasecmp(dot, ".wasm") == 0) return "application/wasm";
	if (strcasecmp(dot, ".swf") == 0) return "application/x-shockwave-flash";
	return "application/octet-stream";
}

/* ---- Base64url + HKDF-SHA256 + XChaCha20-Poly1305 (api-crypto.ts parity) --------------------- */

static const char B64URL_ALPHA[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

static size_t base64url_encode(const uint8_t *in, size_t len, char *out, size_t out_cap) {
	size_t needed = ((len * 4) + 2) / 3;
	if (!out || out_cap <= needed) return 0;
	size_t i = 0, o = 0;
	for (; i + 3 <= len; i += 3) {
		uint32_t n = ((uint32_t)in[i] << 16) | ((uint32_t)in[i + 1] << 8) | (uint32_t)in[i + 2];
		out[o++] = B64URL_ALPHA[(n >> 18) & 63];
		out[o++] = B64URL_ALPHA[(n >> 12) & 63];
		out[o++] = B64URL_ALPHA[(n >> 6) & 63];
		out[o++] = B64URL_ALPHA[n & 63];
	}
	size_t rem = len - i;
	if (rem == 1) {
		uint32_t n = (uint32_t)in[i] << 16;
		out[o++] = B64URL_ALPHA[(n >> 18) & 63];
		out[o++] = B64URL_ALPHA[(n >> 12) & 63];
	} else if (rem == 2) {
		uint32_t n = ((uint32_t)in[i] << 16) | ((uint32_t)in[i + 1] << 8);
		out[o++] = B64URL_ALPHA[(n >> 18) & 63];
		out[o++] = B64URL_ALPHA[(n >> 12) & 63];
		out[o++] = B64URL_ALPHA[(n >> 6) & 63];
	}
	out[o] = '\0';
	return o;
}

static int b64url_val(unsigned char c) {
	if (c >= 'A' && c <= 'Z') return c - 'A';
	if (c >= 'a' && c <= 'z') return 26 + (c - 'a');
	if (c >= '0' && c <= '9') return 52 + (c - '0');
	if (c == '-' || c == '+') return 62;
	if (c == '_' || c == '/') return 63;
	return -1;
}

static int base64url_decode(const char *str, size_t str_len, uint8_t *out, size_t out_cap, size_t *out_len) {
	char clean[128];
	size_t clen = 0;
	for (size_t i = 0; i < str_len; i++) {
		unsigned char c = (unsigned char)str[i];
		if (b64url_val(c) >= 0) {
			if (clen >= sizeof(clean)) return -1;
			clean[clen++] = (char)c;
		}
	}
	if (clen == 0) {
		*out_len = 0;
		return 0;
	}
	if ((clen % 4) == 1) return -1;
	size_t groups = clen / 4;
	size_t rem = clen % 4;
	size_t need = groups * 3 + (rem == 2 ? 1 : (rem == 3 ? 2 : 0));
	if (need > out_cap) return -1;
	size_t o = 0, i = 0;
	for (size_t g = 0; g < groups; g++, i += 4) {
		int a = b64url_val((unsigned char)clean[i]);
		int b = b64url_val((unsigned char)clean[i + 1]);
		int c = b64url_val((unsigned char)clean[i + 2]);
		int d = b64url_val((unsigned char)clean[i + 3]);
		if (a < 0 || b < 0 || c < 0 || d < 0) return -1;
		uint32_t n = ((uint32_t)a << 18) | ((uint32_t)b << 12) | ((uint32_t)c << 6) | (uint32_t)d;
		out[o++] = (uint8_t)((n >> 16) & 0xff);
		out[o++] = (uint8_t)((n >> 8) & 0xff);
		out[o++] = (uint8_t)(n & 0xff);
	}
	if (rem == 2) {
		int a = b64url_val((unsigned char)clean[i]);
		int b = b64url_val((unsigned char)clean[i + 1]);
		if (a < 0 || b < 0) return -1;
		out[o++] = (uint8_t)(((a << 2) | (b >> 4)) & 0xff);
	} else if (rem == 3) {
		int a = b64url_val((unsigned char)clean[i]);
		int b = b64url_val((unsigned char)clean[i + 1]);
		int c = b64url_val((unsigned char)clean[i + 2]);
		if (a < 0 || b < 0 || c < 0) return -1;
		out[o++] = (uint8_t)(((a << 2) | (b >> 4)) & 0xff);
		out[o++] = (uint8_t)(((b << 4) | (c >> 2)) & 0xff);
	}
	*out_len = o;
	return 0;
}

int fracital_decode_wcs_seed(const char *cookie_header, uint8_t seed_out[32]) {
	if (!cookie_header || !*cookie_header || !seed_out) return -1;
	const char *p = cookie_header;
	while (*p) {
		while (*p == ' ' || *p == ';' || *p == '\t') p++;
		const char *eq = strchr(p, '=');
		if (!eq) break;
		const char *semi = strchr(eq + 1, ';');
		const char *k_end = eq;
		while (k_end > p && (k_end[-1] == ' ' || k_end[-1] == '\t')) k_end--;
		size_t klen = (size_t)(k_end - p);
		if (klen == 3 && strncmp(p, "wcs", 3) == 0) {
			const char *v = eq + 1;
			while (*v == ' ' || *v == '\t') v++;
			const char *v_end = semi ? semi : (v + strlen(v));
			while (v_end > v && (v_end[-1] == ' ' || v_end[-1] == '\t')) v_end--;
			size_t decoded_len = 0;
			if (base64url_decode(v, (size_t)(v_end - v), seed_out, 32, &decoded_len) == 0 &&
			    decoded_len == 32) {
				return 0;
			}
			return -1;
		}
		if (!semi) break;
		p = semi + 1;
	}
	return -1;
}

static int derive_api_res_key(const uint8_t seed[32], uint8_t key_res[32]) {
	static const char salt[] = "frx-api-cloak/v1";
	static const uint8_t info_ctr[4] = { 'r', 'e', 's', 0x01 };
	uint8_t prk[SHA256_DIGEST_LENGTH];
	if (hmac_sha256_raw(salt, sizeof(salt) - 1, seed, 32, prk) != 0) return -1;
	int rc = hmac_sha256_raw(prk, sizeof(prk), info_ctr, sizeof(info_ctr), key_res);
	OPENSSL_cleanse(prk, sizeof(prk));
	return rc;
}

static inline uint32_t rotl32(uint32_t v, int c) {
	return (v << c) | (v >> (32 - c));
}

static inline uint32_t load_le32(const uint8_t *p) {
	return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static inline void store_le32(uint8_t *p, uint32_t v) {
	p[0] = (uint8_t)(v & 0xff);
	p[1] = (uint8_t)((v >> 8) & 0xff);
	p[2] = (uint8_t)((v >> 16) & 0xff);
	p[3] = (uint8_t)((v >> 24) & 0xff);
}

#define CHACHA_QR(a, b, c, d) do { \
	a += b; d = rotl32(d ^ a, 16); \
	c += d; b = rotl32(b ^ c, 12); \
	a += b; d = rotl32(d ^ a, 8);  \
	c += d; b = rotl32(b ^ c, 7);  \
} while (0)

static void hchacha20(const uint8_t key[32], const uint8_t nonce16[16], uint8_t subkey[32]) {
	uint32_t s[16];
	s[0] = 0x61707865U;
	s[1] = 0x3320646eU;
	s[2] = 0x79622d32U;
	s[3] = 0x6b206574U;
	for (int i = 0; i < 8; i++) s[4 + i] = load_le32(key + i * 4);
	for (int i = 0; i < 4; i++) s[12 + i] = load_le32(nonce16 + i * 4);
	for (int r = 0; r < 10; r++) {
		CHACHA_QR(s[0], s[4], s[8], s[12]);
		CHACHA_QR(s[1], s[5], s[9], s[13]);
		CHACHA_QR(s[2], s[6], s[10], s[14]);
		CHACHA_QR(s[3], s[7], s[11], s[15]);
		CHACHA_QR(s[0], s[5], s[10], s[15]);
		CHACHA_QR(s[1], s[6], s[11], s[12]);
		CHACHA_QR(s[2], s[7], s[8], s[13]);
		CHACHA_QR(s[3], s[4], s[9], s[14]);
	}
	for (int i = 0; i < 4; i++) store_le32(subkey + i * 4, s[i]);
	for (int i = 0; i < 4; i++) store_le32(subkey + 16 + i * 4, s[12 + i]);
	OPENSSL_cleanse(s, sizeof(s));
}

int fracital_api_seal(const uint8_t seed[32], const uint8_t *plaintext, size_t pt_len,
                      uint8_t **out_buf, size_t *out_len) {
	if (!seed || !out_buf || !out_len) return -1;
	uint8_t key_res[32], nonce[24], subkey[32], ietf_nonce[12];
	if (derive_api_res_key(seed, key_res) != 0) return -1;
	if (RAND_bytes(nonce, sizeof(nonce)) != 1) {
		OPENSSL_cleanse(key_res, sizeof(key_res));
		return -1;
	}
	hchacha20(key_res, nonce, subkey);
	memset(ietf_nonce, 0, 4);
	memcpy(ietf_nonce + 4, nonce + 16, 8);

	size_t total = 24 + pt_len + 16;
	uint8_t *frame = (uint8_t *)malloc(total);
	if (!frame) {
		OPENSSL_cleanse(key_res, sizeof(key_res));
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
	    (pt_len == 0 || EVP_EncryptUpdate(ctx, frame + 24, &len1, plaintext, (int)pt_len) == 1) &&
	    EVP_EncryptFinal_ex(ctx, frame + 24 + len1, &len2) == 1 &&
	    EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_AEAD_GET_TAG, 16, frame + 24 + len1 + len2) == 1) {
		ok = 1;
	}
	EVP_CIPHER_CTX_free(ctx);
	OPENSSL_cleanse(key_res, sizeof(key_res));
	OPENSSL_cleanse(subkey, sizeof(subkey));
	if (!ok) {
		free(frame);
		return -1;
	}
	*out_buf = frame;
	*out_len = 24 + (size_t)len1 + (size_t)len2 + 16;
	return 0;
}

int fracital_api_open(const uint8_t seed[32], const uint8_t *frame, size_t frame_len,
                      uint8_t **out_buf, size_t *out_len) {
	if (!seed || !frame || frame_len < 40 || !out_buf || !out_len) return -1;
	uint8_t key_res[32], subkey[32], ietf_nonce[12];
	if (derive_api_res_key(seed, key_res) != 0) return -1;
	hchacha20(key_res, frame, subkey);
	memset(ietf_nonce, 0, 4);
	memcpy(ietf_nonce + 4, frame + 16, 8);

	size_t ct_len = frame_len - 40;
	uint8_t *pt = (uint8_t *)malloc(ct_len + 1);
	if (!pt) {
		OPENSSL_cleanse(key_res, sizeof(key_res));
		OPENSSL_cleanse(subkey, sizeof(subkey));
		return -1;
	}
	EVP_CIPHER_CTX *ctx = EVP_CIPHER_CTX_new();
	int ok = 0;
	int len1 = 0, len2 = 0;
	uint8_t tag[16];
	memcpy(tag, frame + frame_len - 16, 16);
	if (ctx &&
	    EVP_DecryptInit_ex(ctx, EVP_chacha20_poly1305(), NULL, NULL, NULL) == 1 &&
	    EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_AEAD_SET_IVLEN, 12, NULL) == 1 &&
	    EVP_DecryptInit_ex(ctx, NULL, NULL, subkey, ietf_nonce) == 1 &&
	    (ct_len == 0 || EVP_DecryptUpdate(ctx, pt, &len1, frame + 24, (int)ct_len) == 1) &&
	    EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_AEAD_SET_TAG, 16, tag) == 1 &&
	    EVP_DecryptFinal_ex(ctx, pt + len1, &len2) == 1) {
		ok = 1;
	}
	EVP_CIPHER_CTX_free(ctx);
	OPENSSL_cleanse(key_res, sizeof(key_res));
	OPENSSL_cleanse(subkey, sizeof(subkey));
	if (!ok) {
		free(pt);
		return -1;
	}
	pt[len1 + len2] = '\0';
	*out_buf = pt;
	*out_len = (size_t)(len1 + len2);
	return 0;
}

static bool client_negotiated_crypto(const hw_app_http_req *req) {
	const char *hdr = req_header(req, "x-frx-crypto");
	if (!hdr || !*hdr) return false;
	const char *p = hdr;
	while (*p) {
		while (*p == ' ' || *p == ',' || *p == '\t') p++;
		const char *end = p;
		while (*end && *end != ',') end++;
		const char *trim = end;
		while (trim > p && (trim[-1] == ' ' || trim[-1] == '\t')) trim--;
		if ((size_t)(trim - p) == 2 && strncmp(p, "v1", 2) == 0) return true;
		p = *end ? end + 1 : end;
	}
	return false;
}

static bool request_is_https(const hw_app_http_req *req, bool default_secure) {
	const char *xfp = req_header(req, "x-forwarded-proto");
	if (xfp && *xfp) {
		if (strncasecmp(xfp, "http", 4) == 0 && (xfp[4] == '\0' || xfp[4] == ',' || xfp[4] == ' ')) {
			return false;
		}
		if (strncasecmp(xfp, "https", 5) == 0) return true;
	}
	const char *host = req_effective_host(req);
	if (strncasecmp(host, "localhost", 9) == 0 || strncmp(host, "127.0.0.1", 9) == 0) return false;
	return default_secure;
}

static int ensure_seed_cookie(const hw_app_http_req *req, hw_app_http_resp *resp,
                              bool default_secure, uint8_t seed_out[32]) {
	const char *cookie = req_header(req, "cookie");
	if (fracital_decode_wcs_seed(cookie, seed_out) == 0) return 0;
	if (RAND_bytes(seed_out, 32) != 1) return -1;
	char b64[64];
	if (base64url_encode(seed_out, 32, b64, sizeof(b64)) == 0) return -1;
	char set_cookie[160];
	snprintf(set_cookie, sizeof(set_cookie), "Set-Cookie: wcs=%s; Path=/; SameSite=Lax%s",
	         b64, request_is_https(req, default_secure) ? "; Secure" : "");
	resp_add_header(resp, set_cookie);
	return 0;
}

static int respond_api_json(const hw_app_http_req *req, hw_app_http_resp *resp,
                            bool default_secure, int status, const char *json, size_t json_len) {
	uint8_t seed[32];
	bool has_seed = (ensure_seed_cookie(req, resp, default_secure, seed) == 0);
	if (has_seed && client_negotiated_crypto(req)) {
		uint8_t *sealed = NULL;
		size_t sealed_len = 0;
		if (fracital_api_seal(seed, (const uint8_t *)json, json_len, &sealed, &sealed_len) == 0) {
			resp_set_header(resp, "x-frx-crypto", "v1");
			resp_set_header(resp, "Vary", "x-frx-crypto");
			resp_set_header(resp, "Cache-Control", "private, no-store");
			int rc = resp_set_bytes_head_aware(req, resp, status, "application/frx-sealed",
			                                   sealed, sealed_len);
			free(sealed);
			OPENSSL_cleanse(seed, sizeof(seed));
			return rc == 0 ? 1 : -1;
		}
	}
	OPENSSL_cleanse(seed, sizeof(seed));
	return resp_set_bytes_head_aware(req, resp, status, "application/json; charset=utf-8",
	                                 json, json_len) == 0 ? 1 : -1;
}

/* ---- Hostname validation & cloak endpoint derivation ----------------------------------------- */

int fracital_ad_hostname(const char *raw_host, char *out, size_t out_cap) {
	if (!raw_host || !out || out_cap < 4) return -1;
	for (const char *scan = raw_host; *scan; scan++) {
		unsigned char c = (unsigned char)*scan;
		if (c < 0x20 || c >= 0x7f) return -1;
	}
	while (*raw_host == ' ' || *raw_host == '\t') raw_host++;
	const char *end = raw_host;
	while (*end && *end != ',') end++;
	while (end > raw_host && (end[-1] == ' ' || end[-1] == '\t')) end--;

	size_t len = (size_t)(end - raw_host);
	if (len == 0 || len > 300) return -1;

	char tmp[320];
	for (size_t i = 0; i < len; i++) {
		tmp[i] = (char)tolower((unsigned char)raw_host[i]);
	}
	tmp[len] = '\0';

	if (len > 0 && tmp[len - 1] == '.') tmp[--len] = '\0';

	char *colon = strrchr(tmp, ':');
	if (colon) {
		bool all_digits = colon[1] != '\0';
		for (const char *p = colon + 1; *p; p++) {
			if (!isdigit((unsigned char)*p)) {
				all_digits = false;
				break;
			}
		}
		if (!all_digits) return -1;
		*colon = '\0';
		len = strlen(tmp);
	}

	if (len > 0 && tmp[len - 1] == '.') tmp[--len] = '\0';

	const char *host = tmp;
	if (strncmp(host, "www.", 4) == 0) {
		host += 4;
		len -= 4;
	}
	if (len == 0 || len > 253 || len + 1 > out_cap) return -1;

	size_t label_count = 0;
	const char *p = host;
	const char *last_label = host;
	while (*p) {
		const char *dot = strchr(p, '.');
		size_t llen = dot ? (size_t)(dot - p) : strlen(p);
		if (llen == 0 || llen > 63) return -1;
		if (!isalnum((unsigned char)p[0]) || !isalnum((unsigned char)p[llen - 1])) return -1;
		for (size_t i = 0; i < llen; i++) {
			unsigned char c = (unsigned char)p[i];
			if (!isalnum(c) && c != '-') return -1;
		}
		last_label = p;
		label_count++;
		if (!dot) break;
		p = dot + 1;
		if (*p == '\0') return -1;
	}
	if (label_count < 2) return -1;

	bool tld_all_digits = true;
	for (const char *q = last_label; *q; q++) {
		if (!isdigit((unsigned char)*q)) {
			tld_all_digits = false;
			break;
		}
	}
	if (tld_all_digits) return -1;

	memcpy(out, host, len + 1);
	return 0;
}

static const char *cloak_theme(const char *hostname) {
	size_t hlen = strlen(hostname);
	if (find_case_substr(hostname, hlen, "health") ||
	    find_case_substr(hostname, hlen, "care") ||
	    find_case_substr(hostname, hlen, "well") ||
	    find_case_substr(hostname, hlen, "life")) {
		return "analytics";
	}
	if (find_case_substr(hostname, hlen, "learn") ||
	    find_case_substr(hostname, hlen, "study") ||
	    find_case_substr(hostname, hlen, "academy") ||
	    find_case_substr(hostname, hlen, "college")) {
		return "insights";
	}
	return "metrics";
}

int fracital_cloak_paths(const char *hostname,
                         char *loader_out, size_t loader_cap,
                         char *app_out, size_t app_cap,
                         char *embed_out, size_t embed_cap) {
	if (!hostname || !*hostname) return -1;
	char msg[300];
	char hex[65];

	if (loader_out && loader_cap > 0) {
		int n = snprintf(msg, sizeof(msg), "%s:l", hostname);
		if (n < 0 || (size_t)n >= sizeof(msg) || sha256_hex(msg, (size_t)n, hex) != 0) return -1;
		int w = snprintf(loader_out, loader_cap, "/%s/t%.8s.js", cloak_theme(hostname), hex);
		if (w < 0 || (size_t)w >= loader_cap) return -1;
	}
	if (app_out && app_cap > 0) {
		int n = snprintf(msg, sizeof(msg), "%s:a", hostname);
		if (n < 0 || (size_t)n >= sizeof(msg) || sha256_hex(msg, (size_t)n, hex) != 0) return -1;
		int w = snprintf(app_out, app_cap, "/assets/a%.8s.html", hex);
		if (w < 0 || (size_t)w >= app_cap) return -1;
	}
	if (embed_out && embed_cap > 0) {
		int n = snprintf(msg, sizeof(msg), "%s:e", hostname);
		if (n < 0 || (size_t)n >= sizeof(msg) || sha256_hex(msg, (size_t)n, hex) != 0) return -1;
		int w = snprintf(embed_out, embed_cap, "/assets/e%.8s.html", hex);
		if (w < 0 || (size_t)w >= embed_cap) return -1;
	}
	return 0;
}

/* ---- HTML injection: AD_SETUP + //js.rev.iq/<host>, uncloak, client config, SSR boot --------- */

char *fracital_inject_ad_tag(const char *html, size_t html_len,
                             const char *raw_host, size_t *out_len) {
	if (!html) return NULL;
	char hostname[256];
	if (fracital_ad_hostname(raw_host, hostname, sizeof(hostname)) != 0) {
		char *copy = (char *)malloc(html_len + 1);
		if (!copy) return NULL;
		memcpy(copy, html, html_len);
		copy[html_len] = '\0';
		if (out_len) *out_len = html_len;
		return copy;
	}

	char tag[sizeof(AD_SETUP_SCRIPT) + 320];
	int tag_n = snprintf(tag, sizeof(tag), "%s<script src=\"//js.rev.iq/%s\" defer></script>",
	                     AD_SETUP_SCRIPT, hostname);
	if (tag_n < 0 || (size_t)tag_n >= sizeof(tag)) return NULL;
	size_t tag_len = (size_t)tag_n;

	const char *rev = find_case_substr(html, html_len, "//js.rev.iq/");
	if (rev) {
		const char *script_start = rev;
		while (script_start > html && strncasecmp(script_start, "<script", 7) != 0) script_start--;
		const char *script_end = find_case_substr(rev, html_len - (size_t)(rev - html), "</script>");
		if (strncasecmp(script_start, "<script", 7) == 0 && script_end) {
			script_end += 9;
			const char *setup_marker = find_case_substr(html, (size_t)(script_start - html), "<script data-ad-setup>");
			if (setup_marker) {
				const char *setup_end = find_case_substr(setup_marker, (size_t)(script_start - setup_marker), "</script>");
				if (setup_end) {
					const char *after = setup_end + 9;
					while (after < script_start && isspace((unsigned char)*after)) after++;
					if (after == script_start) script_start = setup_marker;
				}
			}
			size_t prefix_len = (size_t)(script_start - html);
			size_t suffix_len = html_len - (size_t)(script_end - html);
			size_t total = prefix_len + tag_len + suffix_len;
			char *out = (char *)malloc(total + 1);
			if (!out) return NULL;
			memcpy(out, html, prefix_len);
			memcpy(out + prefix_len, tag, tag_len);
			memcpy(out + prefix_len + tag_len, script_end, suffix_len);
			out[total] = '\0';
			if (out_len) *out_len = total;
			return out;
		}
	}

	const char *ins = find_case_substr(html, html_len, "</head>");
	if (!ins) ins = find_case_substr(html, html_len, "<body");
	if (!ins) ins = find_case_substr(html, html_len, "</body>");
	size_t pos = ins ? (size_t)(ins - html) : html_len;
	size_t total = html_len + tag_len;
	char *out = (char *)malloc(total + 1);
	if (!out) return NULL;
	memcpy(out, html, pos);
	memcpy(out + pos, tag, tag_len);
	memcpy(out + pos + tag_len, html + pos, html_len - pos);
	out[total] = '\0';
	if (out_len) *out_len = total;
	return out;
}

char *fracital_inject_uncloak_script(const char *html, size_t html_len,
                                     const char *hostname, size_t *out_len) {
	if (!html || !hostname) return NULL;
	char loader_path[128];
	if (fracital_cloak_paths(hostname, loader_path, sizeof(loader_path), NULL, 0, NULL, 0) != 0) {
		return NULL;
	}
	if (find_case_substr(html, html_len, loader_path)) {
		char *copy = (char *)malloc(html_len + 1);
		if (!copy) return NULL;
		memcpy(copy, html, html_len);
		copy[html_len] = '\0';
		if (out_len) *out_len = html_len;
		return copy;
	}

	char tag[200];
	int tag_n = snprintf(tag, sizeof(tag), "<script src=\"%s\" async></script>", loader_path);
	if (tag_n < 0 || (size_t)tag_n >= sizeof(tag)) return NULL;
	size_t tag_len = (size_t)tag_n;

	const char *ins = find_case_substr(html, html_len, "</body>");
	if (!ins) ins = find_case_substr(html, html_len, "</html>");
	size_t pos = ins ? (size_t)(ins - html) : html_len;
	size_t total = html_len + tag_len;
	char *out = (char *)malloc(total + 1);
	if (!out) return NULL;
	memcpy(out, html, pos);
	memcpy(out + pos, tag, tag_len);
	memcpy(out + pos + tag_len, html + pos, html_len - pos);
	out[total] = '\0';
	if (out_len) *out_len = total;
	return out;
}

static char *inject_base_href(const char *html, size_t html_len, size_t *out_len) {
	if (find_case_substr(html, html_len, "<base")) {
		char *copy = (char *)malloc(html_len + 1);
		if (!copy) return NULL;
		memcpy(copy, html, html_len);
		copy[html_len] = '\0';
		if (out_len) *out_len = html_len;
		return copy;
	}
	const char *head = find_case_substr(html, html_len, "<head");
	if (head) {
		const char *gt = (const char *)memchr(head, '>', html_len - (size_t)(head - html));
		if (gt) {
			static const char base_tag[] = "<base href=\"/\">";
			size_t b_len = sizeof(base_tag) - 1;
			size_t pos = (size_t)(gt - html) + 1;
			char *out = (char *)malloc(html_len + b_len + 1);
			if (!out) return NULL;
			memcpy(out, html, pos);
			memcpy(out + pos, base_tag, b_len);
			memcpy(out + pos + b_len, html + pos, html_len - pos);
			out[html_len + b_len] = '\0';
			if (out_len) *out_len = html_len + b_len;
			return out;
		}
	}
	char *copy = (char *)malloc(html_len + 1);
	if (!copy) return NULL;
	memcpy(copy, html, html_len);
	copy[html_len] = '\0';
	if (out_len) *out_len = html_len;
	return copy;
}

char *fracital_inject_client_config(const char *html, size_t html_len,
                                    const char *relay_path, const char *talk_path,
                                    size_t *out_len) {
	if (!html) return NULL;
	if (find_case_substr(html, html_len, "__FRX_CFG__")) {
		char *copy = (char *)malloc(html_len + 1);
		if (!copy) return NULL;
		memcpy(copy, html, html_len);
		copy[html_len] = '\0';
		if (out_len) *out_len = html_len;
		return copy;
	}

	strbuf tag;
	sb_init(&tag, 192);
	sb_append(&tag, "<script>window.__FRX_CFG__={\"relay\":");
	sb_append_json_str(&tag, (relay_path && *relay_path) ? relay_path : "/wisp/");
	if (talk_path && *talk_path) {
		sb_append(&tag, ",\"talk\":");
		sb_append_json_str(&tag, talk_path);
	}
	sb_append(&tag, "};</script>");
	if (tag.oom) {
		sb_free(&tag);
		return NULL;
	}

	size_t pos = 0;
	const char *ins = find_case_substr(html, html_len, "</head>");
	if (ins) {
		pos = (size_t)(ins - html);
	} else if ((ins = find_case_substr(html, html_len, "<script")) != NULL) {
		pos = (size_t)(ins - html);
	} else if ((ins = find_case_substr(html, html_len, "<head")) != NULL) {
		const char *gt = (const char *)memchr(ins, '>', html_len - (size_t)(ins - html));
		pos = gt ? (size_t)(gt - html) + 1 : 0;
	}

	size_t total = html_len + tag.len;
	char *out = (char *)malloc(total + 1);
	if (!out) {
		sb_free(&tag);
		return NULL;
	}
	memcpy(out, html, pos);
	memcpy(out + pos, tag.data, tag.len);
	memcpy(out + pos + tag.len, html + pos, html_len - pos);
	out[total] = '\0';
	sb_free(&tag);
	if (out_len) *out_len = total;
	return out;
}

/* ---- SSR boot cookie parser & SsrLoader skeleton (bootCache.ts + SsrLoader.tsx parity) ------- */

typedef struct parsed_boot_cookie {
	bool present;
	bool tab_view;
	bool compact;
	char tabs_pos; /* 'l', 'r', 't', 'b' */
	bool is_light;
	char primary[8];   /* "#rrggbb" or "" */
	char secondary[8]; /* "#rrggbb" or "" */
	char accent[8];    /* "#rrggbb" or "" */
} parsed_boot_cookie;

static bool is_hex6(const char *s, size_t n) {
	if (n != 6) return false;
	for (size_t i = 0; i < 6; i++) {
		if (!isxdigit((unsigned char)s[i])) return false;
	}
	return true;
}

static void parse_boot_cookie(const char *cookie_header, parsed_boot_cookie *out) {
	memset(out, 0, sizeof(*out));
	out->tabs_pos = 'r';
	if (!cookie_header || !*cookie_header) return;

	const char *p = cookie_header;
	while (*p) {
		while (*p == ' ' || *p == ';' || *p == '\t') p++;
		const char *eq = strchr(p, '=');
		if (!eq) break;
		const char *semi = strchr(eq + 1, ';');
		size_t klen = (size_t)(eq - p);
		if (klen == 5 && strncmp(p, "fr_ui", 5) == 0) {
			out->present = true;
			const char *v = eq + 1;
			const char *vend = semi ? semi : (v + strlen(v));
			while (v < vend) {
				const char *dot = (const char *)memchr(v, '.', (size_t)(vend - v));
				const char *pend = dot ? dot : vend;
				const char *peq = (const char *)memchr(v, '=', (size_t)(pend - v));
				if (peq && peq > v) {
					size_t fklen = (size_t)(peq - v);
					const char *fv = peq + 1;
					size_t fvlen = (size_t)(pend - fv);
					if (fklen == 2 && strncmp(v, "tv", 2) == 0) {
						out->tab_view = (fvlen == 1 && fv[0] == '1');
					} else if (fklen == 2 && strncmp(v, "cp", 2) == 0) {
						out->compact = (fvlen == 1 && fv[0] == '1');
					} else if (fklen == 2 && strncmp(v, "tp", 2) == 0 && fvlen == 1) {
						if (fv[0] == 'l' || fv[0] == 'r' || fv[0] == 't' || fv[0] == 'b') {
							out->tabs_pos = fv[0];
						}
					} else if (fklen == 2 && strncmp(v, "br", 2) == 0) {
						out->is_light = (fvlen == 1 && fv[0] == 'l');
					} else if (fklen == 2 && strncmp(v, "bg", 2) == 0 && is_hex6(fv, fvlen)) {
						out->primary[0] = '#';
						for (int i = 0; i < 6; i++) out->primary[1 + i] = (char)tolower((unsigned char)fv[i]);
						out->primary[7] = '\0';
					} else if (fklen == 2 && strncmp(v, "sf", 2) == 0 && is_hex6(fv, fvlen)) {
						out->secondary[0] = '#';
						for (int i = 0; i < 6; i++) out->secondary[1 + i] = (char)tolower((unsigned char)fv[i]);
						out->secondary[7] = '\0';
					} else if (fklen == 2 && strncmp(v, "ac", 2) == 0 && is_hex6(fv, fvlen)) {
						out->accent[0] = '#';
						for (int i = 0; i < 6; i++) out->accent[1 + i] = (char)tolower((unsigned char)fv[i]);
						out->accent[7] = '\0';
					}
				}
				v = dot ? dot + 1 : vend;
			}
			return;
		}
		if (!semi) break;
		p = semi + 1;
	}
}

static void append_ssr_loader_markup(strbuf *sb, const parsed_boot_cookie *boot) {
	bool tab_view = boot ? boot->tab_view : false;
	bool compact = boot ? boot->compact : false;
	char tabs_pos = boot ? boot->tabs_pos : 'r';
	bool tabs_top = (!tab_view && tabs_pos == 't');
	bool tabs_bottom = (!tab_view && tabs_pos == 'b');
	bool tabs_side = (!tab_view && !tabs_top && !tabs_bottom);
	bool tabs_left = (tabs_pos == 'l');

	static const char BLK[] = "bg-(--secondary) inset-shadow-(--inset-shadow-primary)";
	static const char GHOST[] = "bg-[color-mix(in_srgb,var(--text-primary)_8%,transparent)]";
	static const char OUTLINE[] = "bg-[color-mix(in_srgb,var(--text-primary)_8%,transparent)] inset-shadow-(--inset-shadow-secondary)";

	sb_append(sb, "<div class=\"relative flex size-full flex-col overflow-hidden bg-(--primary)\" data-server-shell=\"true\">"
	              "<div class=\"flex size-full flex-col gap-2.5 p-3 animate-[pulse_1.6s_infinite]\" aria-hidden=\"true\">"
	              "<div class=\"flex h-14 shrink-0 items-center justify-between gap-2.5 p-1\">"
	              "<div class=\"flex min-w-0 flex-1 items-center gap-2.5\">"
	              "<div class=\"flex items-center gap-1 max-[631px]:hidden\">");
	sb_appendf(sb, "<div class=\"mr-1 size-9 rounded-full %s\"></div>"
	               "<div class=\"flex items-center gap-0.5 rounded-full p-1.5 %s\"></div></div>"
	               "<div class=\"flex h-12 min-w-0 flex-1 items-center justify-end rounded-2xl px-3 xl:w-88 xl:flex-none %s\"></div>"
	               "</div><div class=\"flex shrink-0 items-center gap-2.5\">"
	               "<div class=\"hidden items-center gap-2.5 min-[1212px]:flex\">", BLK, BLK, BLK);
	if (tab_view) {
		sb_append(sb, "<div class=\"mx-1 h-5 w-6 shrink-0 rounded-md border-2 border-(--text-quaternary)\"></div>");
	}
	sb_appendf(sb, "<div class=\"h-9 w-50 rounded-full %s\"></div>"
	               "<div class=\"h-9 w-14.5 rounded-full %s\"></div></div>"
	               "<div class=\"flex items-center gap-2.5 min-[1212px]:hidden\">"
	               "<div class=\"size-9 rounded-full %s\"></div>"
	               "<div class=\"flex h-9 w-16.5 items-center gap-1.5 rounded-full p-1 pl-2 %s\"></div>"
	               "</div></div></div>", BLK, BLK, BLK, BLK);

	if (tabs_top) {
		sb_appendf(sb, "<div class=\"max-[631px]:hidden\"><div class=\"flex %s w-full shrink-0 items-center justify-between gap-2 %s px-2 %s\"></div></div>",
		           compact ? "h-10" : "h-12", compact ? "rounded-3xl" : "rounded-2xl", BLK);
	}

	sb_appendf(sb, "<div class=\"flex min-h-0 flex-1 gap-2.5 %s\">"
	               "<div class=\"hidden w-79 shrink-0 rounded-2xl lg:block %s\"></div>"
	               "<div class=\"min-w-0 flex-1 overflow-hidden rounded-2xl %s\">"
	               "<div class=\"@container flex size-full flex-col overflow-hidden px-2 pt-2\" aria-hidden=\"true\">"
	               "<div class=\"flex flex-1 min-h-0 w-full flex-col items-center justify-center overflow-hidden py-4\">"
	               "<div class=\"flex max-h-full min-h-0 w-full flex-col items-center gap-3.5\">"
	               "<div class=\"h-12 w-45.5 shrink-0 rounded-xl @lg:h-15 @lg:w-57 @2xl:h-18 @2xl:w-68 %s\"></div>"
	               "<div class=\"h-12 w-full max-w-3xl shrink-0 rounded-full %s\"></div>"
	               "<div class=\"flex h-9 w-44 shrink-0 items-center gap-1 rounded-full p-1 %s\">"
	               "<div class=\"h-full flex-1 rounded-full bg-(--accent)/50\"></div>"
	               "<div class=\"h-full flex-1 rounded-full %s\"></div></div>"
	               "<div class=\"h-[min(26rem,46vh)] w-full max-w-3xl min-h-0 overflow-hidden px-1 pt-3.5\">"
	               "<div class=\"grid w-full grid-cols-[repeat(auto-fill,minmax(7.5rem,1fr))] gap-3\">",
	           (tabs_side && tabs_left) ? "flex-row-reverse" : "", BLK, BLK, GHOST, OUTLINE, OUTLINE, GHOST);
	for (int i = 0; i < 6; i++) {
		sb_appendf(sb, "<div class=\"flex h-30.5 flex-col items-center gap-2 rounded-2xl pt-4 %s\">"
		               "<div class=\"size-14 rounded-2xl %s\"></div>"
		               "<div class=\"h-3 w-16 rounded-full %s\"></div>"
		               "<div class=\"h-2.5 w-20 rounded-full %s\"></div></div>",
		           OUTLINE, GHOST, GHOST, GHOST);
	}
	sb_appendf(sb, "<div class=\"h-30.5 rounded-2xl border-2 border-dashed border-(--text-quaternary) opacity-60\"></div>"
	               "</div></div></div></div>"
	               "<div class=\"flex h-9 shrink-0 items-center gap-3 px-2 pb-1\">"
	               "<div class=\"h-4 w-28 rounded-md %s\"></div>"
	               "<div class=\"h-4 w-20 rounded-md %s\"></div></div></div></div>", GHOST, GHOST);

	if (tabs_side) {
		if (compact) {
			sb_appendf(sb, "<div class=\"contents max-[631px]:hidden\"><div class=\"flex w-10 shrink-0 flex-col gap-2.5\">"
			               "<div class=\"flex h-10 items-center justify-center rounded-3xl %s\"></div>"
			               "<div class=\"flex flex-1 flex-col items-center justify-between rounded-3xl p-1 %s\">"
			               "<div class=\"size-8 rounded-full %s\"></div><div class=\"size-8 rounded-full %s\"></div>"
			               "</div></div></div>", BLK, BLK, GHOST, GHOST);
		} else {
			sb_appendf(sb, "<div class=\"contents max-[631px]:hidden\"><div class=\"flex w-10 shrink-0 flex-col gap-2.5 %s\">"
			               "<div class=\"flex h-10 w-full items-center justify-center rounded-xl %s\"></div>"
			               "<div class=\"flex w-50 flex-1 flex-col justify-between rounded-2xl p-2 %s\">"
			               "<div class=\"h-11 rounded-xl %s\"></div><div class=\"h-10 rounded-xl %s\"></div>"
			               "</div></div></div>", tabs_left ? "items-end" : "", BLK, BLK, GHOST, GHOST);
		}
	}
	sb_append(sb, "</div>");
	if (tabs_bottom) {
		sb_appendf(sb, "<div class=\"max-[631px]:hidden\"><div class=\"flex %s w-full shrink-0 items-center justify-between gap-2 %s px-2 %s\"></div></div>",
		           compact ? "h-10" : "h-12", compact ? "rounded-3xl" : "rounded-2xl", BLK);
	}
	sb_append(sb, "</div><div class=\"pointer-events-none absolute inset-0 flex items-center justify-center\">"
	              "<div class=\"size-10 rounded-full border-4 border-[color-mix(in_srgb,var(--text-primary)_12%,transparent)] border-t-(--accent) animate-spin\" aria-hidden=\"true\"></div>"
	              "</div></div>");
}

static char *inject_ssr_loader_into_root(const char *html, size_t html_len,
                                         const parsed_boot_cookie *boot, size_t *out_len) {
	/* Match <div id="root"...></div>, <div id='root'...></div>, or <div id=root...></div> */
	const char *p = html;
	const char *end = html + html_len;
	const char *match = NULL;
	const char *after_id = NULL;
	while (p < end) {
		const char *div = find_case_substr(p, (size_t)(end - p), "<div id=");
		if (!div) break;
		const char *idv = div + 8;
		if ((size_t)(end - idv) >= 6 && strncmp(idv, "\"root\"", 6) == 0) {
			match = div;
			after_id = idv + 6;
			break;
		}
		if ((size_t)(end - idv) >= 6 && strncmp(idv, "'root'", 6) == 0) {
			match = div;
			after_id = idv + 6;
			break;
		}
		if ((size_t)(end - idv) >= 4 && strncmp(idv, "root", 4) == 0 &&
		    (idv[4] == ' ' || idv[4] == '>' || idv[4] == '\t')) {
			match = div;
			after_id = idv + 4;
			break;
		}
		p = div + 8;
	}
	if (!match) {
		char *copy = (char *)malloc(html_len + 1);
		if (!copy) return NULL;
		memcpy(copy, html, html_len);
		copy[html_len] = '\0';
		if (out_len) *out_len = html_len;
		return copy;
	}
	const char *gt = (const char *)memchr(after_id, '>', (size_t)(end - after_id));
	if (!gt || (size_t)(end - (gt + 1)) < 6 || strncasecmp(gt + 1, "</div>", 6) != 0) {
		char *copy = (char *)malloc(html_len + 1);
		if (!copy) return NULL;
		memcpy(copy, html, html_len);
		copy[html_len] = '\0';
		if (out_len) *out_len = html_len;
		return copy;
	}

	strbuf sb;
	sb_init(&sb, html_len + 4096);
	sb_append_n(&sb, html, (size_t)(match - html));
	sb_append(&sb, "<div id=\"root\"");
	sb_append_n(&sb, after_id, (size_t)(gt - after_id));
	sb_append(&sb, ">");
	append_ssr_loader_markup(&sb, boot);
	sb_append(&sb, "</div>");
	sb_append_n(&sb, gt + 7, (size_t)(end - (gt + 7)));
	if (sb.oom) {
		sb_free(&sb);
		return NULL;
	}
	if (out_len) *out_len = sb.len;
	return sb.data;
}

static void replace_hex_after_prefix(strbuf *dst, const char *src, size_t src_len,
                                     const char *marker, const char *new_bg) {
	const char *m = find_case_substr(src, src_len, marker);
	if (!m) {
		sb_append_n(dst, src, src_len);
		return;
	}
	const char *hash = (const char *)memchr(m, '#', src_len - (size_t)(m - src));
	if (!hash || (size_t)(hash - m) > 80) {
		sb_append_n(dst, src, src_len);
		return;
	}
	const char *hend = hash + 1;
	while (hend < src + src_len && isxdigit((unsigned char)*hend)) hend++;
	if ((size_t)(hend - (hash + 1)) < 3 || (size_t)(hend - (hash + 1)) > 8) {
		sb_append_n(dst, src, src_len);
		return;
	}
	sb_append_n(dst, src, (size_t)(hash - src));
	sb_append(dst, new_bg);
	sb_append_n(dst, hend, src_len - (size_t)(hend - src));
}

char *fracital_inject_ssr_boot(const char *html, size_t html_len,
                               const char *cookie_header, size_t *out_len) {
	if (!html) return NULL;
	parsed_boot_cookie boot;
	parse_boot_cookie(cookie_header, &boot);

	size_t step1_len = 0;
	char *step1 = inject_ssr_loader_into_root(html, html_len, boot.present ? &boot : NULL, &step1_len);
	if (!step1) return NULL;
	if (!boot.present) {
		if (out_len) *out_len = step1_len;
		return step1;
	}

	const char *bg = boot.primary[0] ? boot.primary : (boot.is_light ? "#e3e3e3" : "#1a1a1a");
	const char *sf = boot.secondary[0] ? boot.secondary : (boot.is_light ? "#ffffff" : "#232323");

	strbuf s2;
	sb_init(&s2, step1_len + 64);
	replace_hex_after_prefix(&s2, step1, step1_len, "background:", bg);
	free(step1);
	if (s2.oom) {
		sb_free(&s2);
		return NULL;
	}

	strbuf s3;
	sb_init(&s3, s2.len + 64);
	replace_hex_after_prefix(&s3, s2.data, s2.len, "theme-color", bg);
	sb_free(&s2);
	if (s3.oom) {
		sb_free(&s3);
		return NULL;
	}

	strbuf style;
	sb_init(&style, 320);
	sb_appendf(&style,
	           "<style id=\"ssr-boot-vars\">:root{--primary:%s;--secondary:%s;"
	           "--text-primary:%s;--text-quaternary:%s;"
	           "--inset-shadow-primary:0 0 0 2px %s;--inset-shadow-secondary:0 0 0 2px %s",
	           bg, sf,
	           boot.is_light ? "#000000db" : "#ffffffdb",
	           boot.is_light ? "#0000004d" : "#ffffff4d",
	           boot.is_light ? "#00000028" : "#ffffff18",
	           boot.is_light ? "#0000001c" : "#ffffff10");
	if (boot.accent[0]) sb_appendf(&style, ";--accent:%s", boot.accent);
	sb_append(&style, "}</style>");

	const char *ins = find_case_substr(s3.data, s3.len, "</head>");
	if (!ins) ins = find_case_substr(s3.data, s3.len, "<body");
	size_t pos = ins ? (size_t)(ins - s3.data) : 0;

	strbuf final_buf;
	sb_init(&final_buf, s3.len + style.len + 16);
	sb_append_n(&final_buf, s3.data, pos);
	sb_append_n(&final_buf, style.data, style.len);
	sb_append_n(&final_buf, s3.data + pos, s3.len - pos);
	sb_free(&s3);
	sb_free(&style);
	if (final_buf.oom) {
		sb_free(&final_buf);
		return NULL;
	}
	if (out_len) *out_len = final_buf.len;
	return final_buf.data;
}

/* ---- IP parsing & Cloudflare CIDR unwrapping (ad-tag.ts clientRealIp parity) ----------------- */

typedef struct cidr4 {
	uint32_t net;
	uint32_t mask;
} cidr4;

typedef struct cidr6 {
	uint8_t net[16];
	int prefix;
} cidr6;

static uint32_t ipv4_mask(int prefix) {
	if (prefix <= 0) return 0;
	if (prefix >= 32) return 0xffffffffU;
	return ~((1U << (32 - prefix)) - 1U);
}

static bool match_cidr4(uint32_t ip_h, const char *net_str, int prefix) {
	struct in_addr a;
	if (inet_pton(AF_INET, net_str, &a) != 1) return false;
	uint32_t mask = ipv4_mask(prefix);
	return (ip_h & mask) == (ntohl(a.s_addr) & mask);
}

static bool match_cidr6(const uint8_t ip[16], const char *net_str, int prefix) {
	struct in6_addr a;
	if (inet_pton(AF_INET6, net_str, &a) != 1) return false;
	int full = prefix / 8;
	int rem = prefix % 8;
	if (full > 0 && memcmp(ip, a.s6_addr, (size_t)full) != 0) return false;
	if (rem > 0) {
		uint8_t m = (uint8_t)(0xffU << (8 - rem));
		if ((ip[full] & m) != (a.s6_addr[full] & m)) return false;
	}
	return true;
}

typedef struct parsed_ip {
	int family; /* 0 = invalid, 4 = ipv4, 6 = ipv6 */
	uint32_t v4;
	uint8_t v6[16];
	char norm[64];
} parsed_ip;

static bool parse_clean_ip(const char *raw, size_t raw_len, parsed_ip *out) {
	memset(out, 0, sizeof(*out));
	if (!raw) return false;
	while (raw_len > 0 && isspace((unsigned char)*raw)) { raw++; raw_len--; }
	while (raw_len > 0 && isspace((unsigned char)raw[raw_len - 1])) raw_len--;
	if (raw_len >= 2 && raw[0] == '[' && raw[raw_len - 1] == ']') {
		raw++;
		raw_len -= 2;
	}
	if (raw_len == 0 || raw_len >= sizeof(out->norm)) return false;
	char tmp[64];
	memcpy(tmp, raw, raw_len);
	tmp[raw_len] = '\0';

	const char *unmapped = tmp;
	if (strncasecmp(tmp, "::ffff:", 7) == 0) unmapped = tmp + 7;

	struct in_addr a4;
	if (inet_pton(AF_INET, unmapped, &a4) == 1) {
		out->family = 4;
		out->v4 = ntohl(a4.s_addr);
		snprintf(out->norm, sizeof(out->norm), "%s", unmapped);
		return true;
	}
	struct in6_addr a6;
	if (inet_pton(AF_INET6, unmapped, &a6) == 1) {
		out->family = 6;
		memcpy(out->v6, a6.s6_addr, 16);
		for (size_t i = 0; unmapped[i] && i + 1 < sizeof(out->norm); i++) {
			out->norm[i] = (char)tolower((unsigned char)unmapped[i]);
		}
		return true;
	}
	return false;
}

static bool is_cloudflare_ip(const parsed_ip *ip) {
	if (ip->family == 4) {
		static const struct { const char *net; int pfx; } cf4[] = {
			{"173.245.48.0", 20}, {"103.21.244.0", 22}, {"103.22.200.0", 22},
			{"103.31.4.0", 22},   {"141.101.64.0", 18}, {"108.162.192.0", 18},
			{"190.93.240.0", 20}, {"188.114.96.0", 20}, {"197.234.240.0", 22},
			{"198.41.128.0", 17}, {"162.158.0.0", 15},  {"104.16.0.0", 13},
			{"104.24.0.0", 14},   {"172.64.0.0", 13},   {"131.0.72.0", 22},
		};
		for (size_t i = 0; i < sizeof(cf4) / sizeof(cf4[0]); i++) {
			if (match_cidr4(ip->v4, cf4[i].net, cf4[i].pfx)) return true;
		}
	} else if (ip->family == 6) {
		static const struct { const char *net; int pfx; } cf6[] = {
			{"2400:cb00::", 32}, {"2606:4700::", 32}, {"2803:f800::", 32},
			{"2405:b500::", 32}, {"2405:8100::", 32}, {"2a06:98c0::", 29},
			{"2c0f:f248::", 32},
		};
		for (size_t i = 0; i < sizeof(cf6) / sizeof(cf6[0]); i++) {
			if (match_cidr6(ip->v6, cf6[i].net, cf6[i].pfx)) return true;
		}
	}
	return false;
}

static bool is_usable_client_ip(const parsed_ip *ip) {
	if (ip->family == 0 || is_cloudflare_ip(ip)) return false;
	if (ip->family == 4) {
		static const struct { const char *net; int pfx; } nc4[] = {
			{"0.0.0.0", 8}, {"10.0.0.0", 8}, {"100.64.0.0", 10},
			{"127.0.0.0", 8}, {"169.254.0.0", 16}, {"172.16.0.0", 12},
			{"192.168.0.0", 16},
		};
		for (size_t i = 0; i < sizeof(nc4) / sizeof(nc4[0]); i++) {
			if (match_cidr4(ip->v4, nc4[i].net, nc4[i].pfx)) return false;
		}
		return true;
	}
	if (ip->family == 6) {
		static const struct { const char *net; int pfx; } nc6[] = {
			{"::", 128}, {"::1", 128}, {"fc00::", 7}, {"fe80::", 10},
		};
		for (size_t i = 0; i < sizeof(nc6) / sizeof(nc6[0]); i++) {
			if (match_cidr6(ip->v6, nc6[i].net, nc6[i].pfx)) return false;
		}
		return true;
	}
	return false;
}

static bool parse_first_csv_ip(const char *hdr, parsed_ip *out) {
	if (!hdr || !*hdr) return false;
	const char *comma = strchr(hdr, ',');
	size_t len = comma ? (size_t)(comma - hdr) : strlen(hdr);
	return parse_clean_ip(hdr, len, out);
}

int fracital_client_real_ip(const char *x_real_ip, const char *xff,
                            const char *cf_ip, const char *true_client_ip,
                            const char *sock_ip, char *out, size_t out_cap) {
	if (!out || out_cap == 0) return -1;
	out[0] = '\0';

	parsed_ip xr = {0}, sk = {0};
	bool has_xr = parse_first_csv_ip(x_real_ip, &xr);
	bool has_sk = parse_first_csv_ip(sock_ip, &sk);

	parsed_ip xff_list[16];
	size_t xff_count = 0;
	bool via_cf = (has_xr && is_cloudflare_ip(&xr)) || (has_sk && is_cloudflare_ip(&sk));
	if (xff && *xff) {
		const char *p = xff;
		while (*p && xff_count < 16) {
			const char *comma = strchr(p, ',');
			size_t len = comma ? (size_t)(comma - p) : strlen(p);
			if (parse_clean_ip(p, len, &xff_list[xff_count])) {
				if (is_cloudflare_ip(&xff_list[xff_count])) via_cf = true;
				xff_count++;
			}
			if (!comma) break;
			p = comma + 1;
		}
	}

	if (via_cf) {
		parsed_ip cf = {0};
		if (parse_first_csv_ip(cf_ip, &cf) && is_usable_client_ip(&cf)) {
			snprintf(out, out_cap, "%s", cf.norm);
			return 0;
		}
		if (parse_first_csv_ip(true_client_ip, &cf) && is_usable_client_ip(&cf)) {
			snprintf(out, out_cap, "%s", cf.norm);
			return 0;
		}
	}
	if (has_xr && is_usable_client_ip(&xr)) {
		snprintf(out, out_cap, "%s", xr.norm);
		return 0;
	}
	for (size_t i = xff_count; i > 0; i--) {
		if (is_usable_client_ip(&xff_list[i - 1])) {
			snprintf(out, out_cap, "%s", xff_list[i - 1].norm);
			return 0;
		}
	}
	if (has_sk && is_usable_client_ip(&sk)) {
		snprintf(out, out_cap, "%s", sk.norm);
		return 0;
	}
	return -1;
}

int fracital_resolve_ad_frame_origin(const char *env_value, const char *raw_host,
                                     const char *proto, char *out, size_t out_cap) {
	if (!env_value || !out || out_cap < 16) return -1;
	while (*env_value == ' ' || *env_value == '\t') env_value++;
	size_t elen = strlen(env_value);
	while (elen > 0 && (env_value[elen - 1] == ' ' || env_value[elen - 1] == '\t')) elen--;
	if (elen == 0 || elen >= 256) return -1;

	char raw[260];
	memcpy(raw, env_value, elen);
	raw[elen] = '\0';

	/* Extract normalized request host */
	char req_host[256] = {0}, req_host_noport[256] = {0};
	if (raw_host && *raw_host) {
		const char *rh = raw_host;
		while (*rh == ' ' || *rh == '\t') rh++;
		const char *re = rh;
		while (*re && *re != ',') re++;
		while (re > rh && (re[-1] == ' ' || re[-1] == '\t')) re--;
		size_t rlen = (size_t)(re - rh);
		if (rlen > 0 && rlen < sizeof(req_host)) {
			for (size_t i = 0; i < rlen; i++) req_host[i] = (char)tolower((unsigned char)rh[i]);
			if (req_host[rlen - 1] == '.') req_host[--rlen] = '\0';
			snprintf(req_host_noport, sizeof(req_host_noport), "%s", req_host);
			char *c = strrchr(req_host_noport, ':');
			if (c) *c = '\0';
		}
	}

	if (strncasecmp(raw, "http://", 7) == 0 || strncasecmp(raw, "https://", 8) == 0) {
		const char *scheme = (strncasecmp(raw, "http://", 7) == 0) ? "http" : "https";
		const char *after = raw + (scheme[4] == 's' ? 8 : 7);
		const char *slash = strchr(after, '/');
		size_t hlen = slash ? (size_t)(slash - after) : strlen(after);
		if (hlen == 0 || hlen >= 240) return -1;
		char thost[256], thost_np[256];
		for (size_t i = 0; i < hlen; i++) {
			unsigned char ch = (unsigned char)after[i];
			if (ch <= 0x20 || ch >= 0x7f) return -1;
			thost[i] = (char)tolower(ch);
		}
		thost[hlen] = '\0';
		snprintf(thost_np, sizeof(thost_np), "%s", thost);
		char *c = strrchr(thost_np, ':');
		if (c) *c = '\0';
		if (strcmp(thost, req_host) == 0 || strcmp(thost_np, req_host_noport) == 0) return -1;
		int w = snprintf(out, out_cap, "%s://%s", scheme, thost);
		return (w > 0 && (size_t)w < out_cap) ? 0 : -1;
	}

	/* Subdomain prefix e.g. "v" or "v." */
	if (raw[elen - 1] == '.') raw[--elen] = '\0';
	if (elen == 0 || elen > 63) return -1;
	if (!isalnum((unsigned char)raw[0]) || !isalnum((unsigned char)raw[elen - 1])) return -1;
	for (size_t i = 0; i < elen; i++) {
		unsigned char c = (unsigned char)raw[i];
		if (!isalnum(c) && c != '-') return -1;
		raw[i] = (char)tolower(c);
	}
	char base_host[256];
	if (fracital_ad_hostname(raw_host ? raw_host : "", base_host, sizeof(base_host)) != 0) return -1;
	if (strncmp(base_host, raw, elen) == 0 && base_host[elen] == '.') return -1;
	const char *scheme = (proto && strcasecmp(proto, "http") == 0) ? "http" : "https";
	int w = snprintf(out, out_cap, "%s://%s.%s", scheme, raw, base_host);
	return (w > 0 && (size_t)w < out_cap) ? 0 : -1;
}

/* ---- Estrogen Firewall (wire-compatible with @sysce/estrogen/firewall/server) ---------------- */

static bool has_static_ext(const char *path) {
	static const char *const exts[] = {
		".js", ".mjs", ".cjs", ".css", ".wasm", ".png", ".jpg", ".jpeg", ".gif",
		".svg", ".ico", ".webp", ".avif", ".woff", ".woff2", ".ttf", ".otf",
		".eot", ".json", ".bin", ".swf", ".map", ".txt", ".xml", ".mp3", ".mp4",
		".webm", ".ogg", ".wav", ".pdf", ".cur"
	};
	const char *dot = strrchr(path, '.');
	if (!dot) return false;
	for (size_t i = 0; i < sizeof(exts) / sizeof(exts[0]); i++) {
		if (strcasecmp(dot, exts[i]) == 0) return true;
	}
	return false;
}

static bool is_public_seo_content_path(const char *path) {
	if (!path) return false;
	if (strcmp(path, "/robots.txt") == 0 ||
	    strcmp(path, "/sitemap.xml") == 0 ||
	    strcmp(path, "/tos") == 0 ||
	    strcmp(path, "/privacy") == 0 ||
	    strcmp(path, "/terms") == 0 ||
	    strcmp(path, "/blog") == 0) {
		return true;
	}
	if (strncmp(path, "/blog/", 6) == 0 && path[6] != '\0' && !strchr(path + 6, '/')) {
		return true;
	}
	return false;
}

int fracital_canonical_seo_host(const char *raw_host, char *out, size_t out_cap) {
	if (!raw_host || !out || out_cap < 16) return -1;
	char norm[256];
	if (fracital_ad_hostname(raw_host, norm, sizeof(norm)) != 0) return -1;
	if (strcmp(norm, "fracit.al") == 0 || strcmp(norm, "fracital.xyz") == 0) {
		int n = snprintf(out, out_cap, "%s", norm);
		return (n > 0 && (size_t)n < out_cap) ? 0 : -1;
	}
	return -1;
}

int fracital_is_search_crawler_ua(const char *ua) {
	if (!ua) return 0;
	while (*ua == ' ' || *ua == '\t') ua++;
	if (!*ua) return 0;
	size_t len = strlen(ua);
	/* Never classify automation/CLI tools as search crawlers. */
	if (fracital_is_bot_ua(ua)) return 0;
	static const char *const crawlers[] = {
		"googlebot", "google-inspectiontool", "googleother", "mediapartners-google",
		"adsbot-google", "bingbot", "msnbot", "duckduckbot", "applebot",
		"yandexbot", "slurp", "discordbot", "twitterbot", "facebookexternalhit",
		"linkedinbot", "slackbot", "whatsapp", "telegrambot", "oai-searchbot",
		"perplexitybot", "pinterestbot", "embedly", "qwantify", "baiduspider", "sogou"
	};
	for (size_t i = 0; i < sizeof(crawlers) / sizeof(crawlers[0]); i++) {
		if (find_case_substr(ua, len, crawlers[i])) return 1;
	}
	return 0;
}

static const char SEO_TITLE[] = "Fracital - Browser Workspace, Web Proxy, Games &amp; Music";
static const char SEO_DESCRIPTION[] =
	"Fracital is a free browser workspace with a fast built-in web proxy, browser games, "
	"music streaming with Last.fm and ListenBrainz sync, a file manager, and a code editor.";

static int build_seo_meta_block(const char *canonical_host, char *out, size_t out_cap) {
	return snprintf(out, out_cap,
	                "<meta name=\"description\" content=\"%s\" />"
	                "<link rel=\"canonical\" href=\"https://%s/\" />"
	                "<meta property=\"og:type\" content=\"website\" />"
	                "<meta property=\"og:site_name\" content=\"Fracital\" />"
	                "<meta property=\"og:title\" content=\"%s\" />"
	                "<meta property=\"og:description\" content=\"%s\" />"
	                "<meta property=\"og:url\" content=\"https://%s/\" />"
	                "<meta property=\"og:image\" content=\"https://%s/icon.svg\" />"
	                "<meta name=\"twitter:card\" content=\"summary\" />"
	                "<meta name=\"twitter:title\" content=\"%s\" />"
	                "<meta name=\"twitter:description\" content=\"%s\" />"
	                "<meta name=\"twitter:image\" content=\"https://%s/icon.svg\" />"
	                "<script type=\"application/ld+json\">"
	                "{\"@context\":\"https://schema.org\",\"@graph\":["
	                "{\"@type\":\"Organization\",\"name\":\"Fracital\",\"url\":\"https://%s/\",\"logo\":\"https://%s/icon.svg\"},"
	                "{\"@type\":\"WebSite\",\"name\":\"Fracital\",\"url\":\"https://%s/\"},"
	                "{\"@type\":\"WebApplication\",\"name\":\"Fracital\",\"url\":\"https://%s/\","
	                "\"applicationCategory\":\"BrowserApplication\",\"operatingSystem\":\"Any\","
	                "\"description\":\"%s\","
	                "\"offers\":{\"@type\":\"Offer\",\"price\":\"0\",\"priceCurrency\":\"USD\"}}"
	                "]}</script>",
	                SEO_DESCRIPTION, canonical_host, SEO_TITLE, SEO_DESCRIPTION,
	                canonical_host, canonical_host, SEO_TITLE, SEO_DESCRIPTION,
	                canonical_host, canonical_host, canonical_host, canonical_host,
	                canonical_host, SEO_DESCRIPTION);
}

char *fracital_inject_seo_head(const char *html, size_t html_len,
                               const char *canonical_host, size_t *out_len) {
	if (!html || !canonical_host || !*canonical_host) return NULL;
	char meta_block[3072];
	int mn = build_seo_meta_block(canonical_host, meta_block, sizeof(meta_block));
	if (mn <= 0 || (size_t)mn >= sizeof(meta_block)) return NULL;

	static const char ROBOTS_INDEX[] =
		"<meta name=\"robots\" content=\"index, follow, max-image-preview:large, max-snippet:-1\" />";
	static const char TITLE_NEW[] =
		"<title>Fracital - Browser Workspace, Web Proxy, Games &amp; Music</title>";

	/* Pass 1: replace <meta name=robots content=...noindex...> */
	char *step1 = (char *)malloc(html_len + sizeof(ROBOTS_INDEX) + 64);
	if (!step1) return NULL;
	size_t s1_len = 0;
	const char *robots_tag = find_case_substr(html, html_len, "<meta ");
	const char *robots_start = NULL;
	const char *robots_end = NULL;
	while (robots_tag) {
		const char *gt = (const char *)memchr(robots_tag, '>', html_len - (size_t)(robots_tag - html));
		if (!gt) break;
		size_t tlen = (size_t)(gt - robots_tag + 1);
		if (find_case_substr(robots_tag, tlen, "robots") && find_case_substr(robots_tag, tlen, "noindex")) {
			robots_start = robots_tag;
			robots_end = gt + 1;
			break;
		}
		robots_tag = find_case_substr(gt + 1, html_len - (size_t)(gt + 1 - html), "<meta ");
	}
	if (robots_start && robots_end) {
		size_t pre = (size_t)(robots_start - html);
		size_t post = html_len - (size_t)(robots_end - html);
		memcpy(step1, html, pre);
		memcpy(step1 + pre, ROBOTS_INDEX, sizeof(ROBOTS_INDEX) - 1);
		memcpy(step1 + pre + sizeof(ROBOTS_INDEX) - 1, robots_end, post);
		s1_len = pre + sizeof(ROBOTS_INDEX) - 1 + post;
	} else {
		const char *he = find_case_substr(html, html_len, "</head>");
		if (he) {
			size_t pre = (size_t)(he - html);
			size_t post = html_len - pre;
			memcpy(step1, html, pre);
			memcpy(step1 + pre, ROBOTS_INDEX, sizeof(ROBOTS_INDEX) - 1);
			memcpy(step1 + pre + sizeof(ROBOTS_INDEX) - 1, he, post);
			s1_len = pre + sizeof(ROBOTS_INDEX) - 1 + post;
		} else {
			memcpy(step1, html, html_len);
			s1_len = html_len;
		}
	}
	step1[s1_len] = '\0';

	/* Pass 2: replace <title>Workspace</title> */
	char *step2 = (char *)malloc(s1_len + sizeof(TITLE_NEW) + 64);
	if (!step2) {
		free(step1);
		return NULL;
	}
	size_t s2_len = 0;
	const char *title_old = find_case_substr(step1, s1_len, "<title>Workspace</title>");
	if (title_old) {
		size_t pre = (size_t)(title_old - step1);
		size_t old_len = strlen("<title>Workspace</title>");
		size_t post = s1_len - pre - old_len;
		memcpy(step2, step1, pre);
		memcpy(step2 + pre, TITLE_NEW, sizeof(TITLE_NEW) - 1);
		memcpy(step2 + pre + sizeof(TITLE_NEW) - 1, title_old + old_len, post);
		s2_len = pre + sizeof(TITLE_NEW) - 1 + post;
	} else {
		memcpy(step2, step1, s1_len);
		s2_len = s1_len;
	}
	step2[s2_len] = '\0';
	free(step1);

	/* Pass 3: inject canonical, description, OG, Twitter, and JSON-LD before </head> */
	const char *head_end = find_case_substr(step2, s2_len, "</head>");
	char *out = (char *)malloc(s2_len + (size_t)mn + 1);
	if (!out) {
		free(step2);
		return NULL;
	}
	size_t olen = 0;
	if (head_end) {
		size_t pre = (size_t)(head_end - step2);
		size_t post = s2_len - pre;
		memcpy(out, step2, pre);
		memcpy(out + pre, meta_block, (size_t)mn);
		memcpy(out + pre + (size_t)mn, head_end, post);
		olen = pre + (size_t)mn + post;
	} else {
		memcpy(out, step2, s2_len);
		olen = s2_len;
	}
	out[olen] = '\0';
	free(step2);
	if (out_len) *out_len = olen;
	return out;
}

static char *render_crawler_seo_page(const char *canonical_host, size_t *out_len) {
	if (!canonical_host || !*canonical_host) return NULL;
	char meta_block[3072];
	int mn = build_seo_meta_block(canonical_host, meta_block, sizeof(meta_block));
	if (mn <= 0 || (size_t)mn >= sizeof(meta_block)) return NULL;
	char *buf = (char *)malloc(8192);
	if (!buf) return NULL;
	int n = snprintf(
		buf, 8192,
		"<!doctype html>\n"
		"<html lang=\"en\"><head><meta charset=\"utf-8\" />"
		"<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\" />"
		"<meta name=\"robots\" content=\"index, follow, max-image-preview:large, max-snippet:-1\" />"
		"<meta name=\"theme-color\" content=\"#1a1a1a\" />"
		"<link rel=\"icon\" type=\"image/svg+xml\" href=\"/icon.svg\" />"
		"<title>%s</title>%s"
		"<style>"
		":root{color-scheme:dark;--bg:#1a1a1d;--fg:#e8e8ea;--muted:#a3a3ab;--line:#ffffff1f;--link:#8ab4ff}"
		"@media (prefers-color-scheme:light){:root{color-scheme:light;--bg:#fafafa;--fg:#1d1d20;--muted:#5d5d66;--line:#0000001a;--link:#1f5fd6}}"
		"*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);"
		"font:16px/1.65 system-ui,-apple-system,\"Segoe UI\",Roboto,sans-serif}"
		"main{max-width:760px;margin:0 auto;padding:40px 20px 64px}"
		"nav{display:flex;gap:16px;flex-wrap:wrap;align-items:center;margin-bottom:32px;font-size:15px}"
		"nav .brand{font-weight:800;margin-right:auto;color:var(--fg);text-decoration:none}"
		"h1{font-size:34px;line-height:1.2;margin:0 0 12px}h2{font-size:20px;margin:28px 0 8px}"
		"p,li{color:var(--fg)}.lead{color:var(--muted);font-size:18px}a{color:var(--link)}"
		"footer{margin-top:48px;color:var(--muted);font-size:14px;border-top:1px solid var(--line);padding-top:16px}"
		"</style></head>"
		"<body><main>"
		"<nav><a class=\"brand\" href=\"/\">Fracital</a>"
		"<a href=\"/blog\">Blog</a>"
		"<a href=\"/tos\">Terms</a>"
		"<a href=\"/privacy\">Privacy</a></nav>"
		"<header><h1>Fracital</h1>"
		"<p class=\"lead\">%s</p></header>"
		"<section><h2>What is inside Fracital</h2><ul>"
		"<li><strong>Web proxy:</strong> Browse websites inside tabbed and split-screen views directly in your browser.</li>"
		"<li><strong>Music player:</strong> Search and stream tracks, albums, artists, charts, and radio with optional Last.fm and ListenBrainz scrobbling.</li>"
		"<li><strong>Browser games:</strong> Play web and Flash games (via Ruffle) with optional cloud save backups.</li>"
		"<li><strong>Files and editor:</strong> Organize browser files and edit code or text with a built-in Monaco editor.</li>"
		"<li><strong>Optional accounts:</strong> Sync settings, playlists, saved music, themes, and extensions across devices.</li>"
		"</ul></section>"
		"<section><h2>Updates and policies</h2><ul>"
		"<li><a href=\"/blog\">Dev blog and policy updates</a></li>"
		"<li><a href=\"/tos\">Terms of Service</a></li>"
		"<li><a href=\"/privacy\">Privacy Policy</a></li>"
		"</ul></section>"
		"<footer>&copy; Fracital 2026 &middot; <a href=\"/blog\">Blog</a> &middot; "
		"<a href=\"/tos\">Terms</a> &middot; <a href=\"/privacy\">Privacy</a> &middot; "
		"<a href=\"mailto:contact@fracit.al\">contact@fracit.al</a></footer>"
		"</main></body></html>",
		SEO_TITLE, meta_block, SEO_DESCRIPTION);
	if (n <= 0 || n >= 8192) {
		free(buf);
		return NULL;
	}
	if (out_len) *out_len = (size_t)n;
	return buf;
}

int fracital_should_gate_request(const char *method, const char *path) {
	if (!method || !path) return 0;
	if (strcmp(method, "GET") != 0 && strcmp(method, "HEAD") != 0) return 0;
	if (strcmp(path, "/__estrogen_fw/verify") == 0 ||
	    strcmp(path, "/__estrogen_fw/dev-confirm") == 0) return 0;
	if (strcmp(path, "/_/v") == 0 || strncmp(path, "/_/v/", 5) == 0) return 0;
	if (strncmp(path, "/api/", 5) == 0) return 0;
	if (strncmp(path, "/pipe/", 6) == 0 || strncmp(path, "/wisp/", 6) == 0) return 0;
	if (strncmp(path, "/assets/", 8) == 0 ||
	    strncmp(path, "/vendor/", 8) == 0 ||
	    strncmp(path, "/libs/", 6) == 0) return 0;
	if (strcmp(path, "/health") == 0 || strcmp(path, "/sw.js") == 0 ||
	    strcmp(path, "/ads.txt") == 0 || strcmp(path, "/favicon.ico") == 0) return 0;
	if (is_public_seo_content_path(path)) return 0;
	/* Keyed Holt chat prefix /<12hex>/_holt/... or /room/... */
	if (strlen(path) >= 20 && path[0] == '/' && strncmp(path + 13, "/_holt/", 7) == 0) {
		bool hex12 = true;
		for (int i = 1; i <= 12; i++) {
			if (!isxdigit((unsigned char)path[i])) {
				hex12 = false;
				break;
			}
		}
		if (hex12) return 0;
	}
	if (has_static_ext(path)) return 0;
	return 1;
}

int fracital_is_bot_ua(const char *ua) {
	if (!ua) return 1;
	while (*ua == ' ' || *ua == '\t') ua++;
	if (!*ua) return 1;
	size_t len = strlen(ua);
	static const char *const bots[] = {
		"curl/", "wget/", "python-requests", "python-urllib", "httpx/", "aiohttp/",
		"go-http-client", "libwww-perl", "scrapy", "httpie", "httpclient",
		"axios/", "node-fetch", "undici", "java/", "okhttp",
		"headlesschrome", "phantomjs", "slimerjs", "playwright", "puppeteer",
		"selenium", "sqlmap", "nikto", "nmap", "masscan", "zgrab", "censys", "shodan"
	};
	for (size_t i = 0; i < sizeof(bots) / sizeof(bots[0]); i++) {
		if (find_case_substr(ua, len, bots[i])) return 1;
	}
	return 0;
}

int fracital_sha256_pow_valid(const char *ray_id, const char *nonce,
                              uint64_t counter, unsigned int difficulty) {
	if (!ray_id || !nonce || difficulty > 28 || counter > 10000000ULL) return 0;
	char msg[256];
	int n = snprintf(msg, sizeof(msg), "%s:%s:%llu",
	                 ray_id, nonce, (unsigned long long)counter);
	if (n < 0 || (size_t)n >= sizeof(msg)) return 0;
	uint8_t digest[SHA256_DIGEST_LENGTH];
	if (!SHA256((const unsigned char *)msg, (size_t)n, digest)) return 0;

	unsigned int bits = 0;
	for (size_t i = 0; i < SHA256_DIGEST_LENGTH && bits < difficulty; i++) {
		uint8_t b = digest[i];
		for (int s = 7; s >= 0 && bits < difficulty; s--) {
			if ((b >> s) & 1U) return 0;
			bits++;
		}
	}
	return 1;
}

static int ua_hash16(const char *ua, char out[17]) {
	char full[65];
	const char *s = ua ? ua : "";
	if (sha256_hex(s, strlen(s), full) != 0) return -1;
	memcpy(out, full, 16);
	out[16] = '\0';
	return 0;
}

static bool is_valid_ray_id(const char *s) {
	if (!s || strlen(s) != 16) return false;
	for (int i = 0; i < 16; i++) {
		if (!isxdigit((unsigned char)s[i])) return false;
	}
	return true;
}

int fracital_sign_clearance(const char *secret, const char *ray_id,
                            int64_t exp_val, const char *ua,
                            char *cookie_val_out, size_t out_cap) {
	if (!secret || !ray_id || !cookie_val_out || out_cap < 128) return -1;
	char uah[17];
	if (ua_hash16(ua, uah) != 0) return -1;
	char payload[256];
	int n = snprintf(payload, sizeof(payload), "cl:%s:%lld:%s",
	                 ray_id, (long long)exp_val, uah);
	if (n < 0 || (size_t)n >= sizeof(payload)) return -1;
	char mac[65];
	if (hmac_sha256_hex(secret, payload, mac) != 0) return -1;
	int w = snprintf(cookie_val_out, out_cap, "%s.%lld.%s.%s",
	                 ray_id, (long long)exp_val, uah, mac);
	return (w > 0 && (size_t)w < out_cap) ? 0 : -1;
}

int fracital_verify_clearance(const char *secret, const char *cookie_header,
                              const char *ua, int64_t now_sec) {
	if (!secret || !cookie_header || !*cookie_header) return 0;
	const char *p = cookie_header;
	while (*p) {
		while (*p == ' ' || *p == ';' || *p == '\t') p++;
		const char *eq = strchr(p, '=');
		if (!eq) break;
		const char *semi = strchr(eq + 1, ';');
		size_t klen = (size_t)(eq - p);
		size_t vlen = semi ? (size_t)(semi - (eq + 1)) : strlen(eq + 1);
		if (klen == 13 && strncmp(p, "__estrogen_fw", 13) == 0 && vlen > 0 && vlen < 220) {
			char val[224];
			memcpy(val, eq + 1, vlen);
			val[vlen] = '\0';

			char *d1 = strchr(val, '.');
			char *d2 = d1 ? strchr(d1 + 1, '.') : NULL;
			char *d3 = d2 ? strchr(d2 + 1, '.') : NULL;
			if (!d1 || !d2 || !d3 || strchr(d3 + 1, '.')) return 0;
			*d1 = '\0';
			*d2 = '\0';
			*d3 = '\0';
			const char *ray_id = val;
			const char *exp_str = d1 + 1;
			const char *uah = d2 + 1;
			const char *mac = d3 + 1;
			if (strlen(mac) != 64 || strlen(uah) != 16) return 0;

			char *endptr = NULL;
			long long exp_val = strtoll(exp_str, &endptr, 10);
			if (!endptr || *endptr != '\0') return 0;
			/* Support both millisecond (TS Estrogen) and second timestamps. */
			int64_t cmp_now = (exp_val > 100000000000LL) ? (now_sec * 1000LL) : now_sec;
			if (exp_val <= cmp_now) return 0;

			char expected_uah[17];
			if (ua_hash16(ua, expected_uah) != 0) return 0;
			if (CRYPTO_memcmp(uah, expected_uah, 16) != 0) return 0;

			char payload[256];
			int n = snprintf(payload, sizeof(payload), "cl:%s:%lld:%s", ray_id, exp_val, uah);
			if (n < 0 || (size_t)n >= sizeof(payload)) return 0;
			char expected_mac[65];
			if (hmac_sha256_hex(secret, payload, expected_mac) != 0) return 0;
			return CRYPTO_memcmp(mac, expected_mac, 64) == 0 ? 1 : 0;
		}
		if (!semi) break;
		p = semi + 1;
	}
	return 0;
}

/* ---- Minimal JSON extractors ----------------------------------------------------------------- */

static int json_get_string(const char *json, const char *key, char *out, size_t out_cap) {
	if (!json || !key || !out || out_cap == 0) return -1;
	char pat[80];
	int pn = snprintf(pat, sizeof(pat), "\"%s\"", key);
	if (pn < 0 || (size_t)pn >= sizeof(pat)) return -1;
	const char *p = strstr(json, pat);
	if (!p) return -1;
	p += pn;
	while (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r') p++;
	if (*p != ':') return -1;
	p++;
	while (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r') p++;
	if (*p != '"') return -1;
	p++;
	size_t w = 0;
	while (*p && *p != '"') {
		if (*p == '\\' && p[1]) {
			p++;
			char c = *p++;
			if (c == 'n') c = '\n';
			else if (c == 'r') c = '\r';
			else if (c == 't') c = '\t';
			if (w + 1 >= out_cap) return -1;
			out[w++] = c;
			continue;
		}
		if (w + 1 >= out_cap) return -1;
		out[w++] = *p++;
	}
	if (*p != '"') return -1;
	out[w] = '\0';
	return 0;
}

static int json_get_u64(const char *json, const char *key, uint64_t *out) {
	if (!json || !key || !out) return -1;
	char pat[80];
	int pn = snprintf(pat, sizeof(pat), "\"%s\"", key);
	if (pn < 0 || (size_t)pn >= sizeof(pat)) return -1;
	const char *p = strstr(json, pat);
	if (!p) return -1;
	p += pn;
	while (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r') p++;
	if (*p != ':') return -1;
	p++;
	while (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r') p++;
	if (!isdigit((unsigned char)*p)) return -1;
	char *end = NULL;
	unsigned long long v = strtoull(p, &end, 10);
	if (!end || end == p) return -1;
	*out = (uint64_t)v;
	return 0;
}

static int json_get_i64(const char *json, const char *key, int64_t *out) {
	if (!json || !key || !out) return -1;
	char pat[80];
	int pn = snprintf(pat, sizeof(pat), "\"%s\"", key);
	if (pn < 0 || (size_t)pn >= sizeof(pat)) return -1;
	const char *p = strstr(json, pat);
	if (!p) return -1;
	p += pn;
	while (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r') p++;
	if (*p != ':') return -1;
	p++;
	while (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r') p++;
	if (*p != '-' && !isdigit((unsigned char)*p)) return -1;
	char *end = NULL;
	long long v = strtoll(p, &end, 10);
	if (!end || end == p) return -1;
	*out = (int64_t)v;
	return 0;
}

static int json_get_bool(const char *json, const char *key, bool *out) {
	if (!json || !key || !out) return -1;
	char pat[80];
	int pn = snprintf(pat, sizeof(pat), "\"%s\"", key);
	if (pn < 0 || (size_t)pn >= sizeof(pat)) return -1;
	const char *p = strstr(json, pat);
	if (!p) return -1;
	p += pn;
	while (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r') p++;
	if (*p != ':') return -1;
	p++;
	while (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r') p++;
	if (strncmp(p, "true", 4) == 0) {
		*out = true;
		return 0;
	}
	if (strncmp(p, "false", 5) == 0) {
		*out = false;
		return 0;
	}
	return -1;
}

/* ---- Query string helpers -------------------------------------------------------------------- */

static int query_get_param(const char *query, const char *key, char *out, size_t out_cap) {
	if (!query || !key || !out || out_cap == 0) return -1;
	size_t klen = strlen(key);
	const char *p = query;
	if (*p == '?') p++;
	while (*p) {
		const char *amp = strchr(p, '&');
		size_t pair_len = amp ? (size_t)(amp - p) : strlen(p);
		if (pair_len > klen && strncmp(p, key, klen) == 0 && p[klen] == '=') {
			size_t vlen = pair_len - klen - 1;
			if (vlen >= out_cap) vlen = out_cap - 1;
			memcpy(out, p + klen + 1, vlen);
			out[vlen] = '\0';
			return 0;
		}
		if (!amp) break;
		p = amp + 1;
	}
	return -1;
}

static bool is_valid_slot(const char *s) {
	if (!s || !*s || strlen(s) > 48) return false;
	for (; *s; s++) {
		if (!isalnum((unsigned char)*s) && *s != '-') return false;
	}
	return true;
}

static bool is_valid_tag(const char *s) {
	if (!s || !*s || strlen(s) > 32) return false;
	for (; *s; s++) {
		if (!isalnum((unsigned char)*s) && *s != '_' && *s != '-') return false;
	}
	return true;
}

/* ---- Lightweight HTTPS GET client (OpenSSL TLS, bounded timeout & size) ---------------------- */

typedef struct https_result {
	int status;
	char content_type[128];
	char location[512];
	uint8_t *body;
	size_t body_len;
} https_result;

static int parse_https_url(const char *url, char host[256], char port[16], char path[1024]) {
	if (!url || strncmp(url, "https://", 8) != 0) return -1;
	const char *p = url + 8;
	const char *slash = strchr(p, '/');
	const char *host_end = slash ? slash : (p + strlen(p));
	const char *colon = (const char *)memchr(p, ':', (size_t)(host_end - p));
	if (colon) {
		size_t hlen = (size_t)(colon - p);
		size_t plen = (size_t)(host_end - (colon + 1));
		if (hlen == 0 || hlen >= 256 || plen == 0 || plen >= 16) return -1;
		memcpy(host, p, hlen);
		host[hlen] = '\0';
		memcpy(port, colon + 1, plen);
		port[plen] = '\0';
	} else {
		size_t hlen = (size_t)(host_end - p);
		if (hlen == 0 || hlen >= 256) return -1;
		memcpy(host, p, hlen);
		host[hlen] = '\0';
		snprintf(port, 16, "443");
	}
	if (slash) {
		snprintf(path, 1024, "%s", slash);
	} else {
		snprintf(path, 1024, "/");
	}
	return 0;
}

static int decode_chunked(const uint8_t *in, size_t in_len, uint8_t **out, size_t *out_len, size_t max_bytes) {
	strbuf sb;
	sb_init(&sb, in_len > 256 ? in_len : 256);
	size_t pos = 0;
	while (pos < in_len) {
		const char *crlf = strstr((const char *)(in + pos), "\r\n");
		if (!crlf) break;
		size_t line_len = (size_t)(crlf - (const char *)(in + pos));
		char hexbuf[32];
		if (line_len == 0 || line_len >= sizeof(hexbuf)) {
			sb_free(&sb);
			return -1;
		}
		memcpy(hexbuf, in + pos, line_len);
		hexbuf[line_len] = '\0';
		char *semi = strchr(hexbuf, ';');
		if (semi) *semi = '\0';
		unsigned long chunk_sz = strtoul(hexbuf, NULL, 16);
		pos += line_len + 2;
		if (chunk_sz == 0) break;
		if (pos + chunk_sz > in_len || sb.len + chunk_sz > max_bytes) {
			sb_free(&sb);
			return -1;
		}
		sb_append_n(&sb, (const char *)(in + pos), chunk_sz);
		pos += chunk_sz;
		if (pos + 2 <= in_len && in[pos] == '\r' && in[pos + 1] == '\n') pos += 2;
	}
	if (sb.oom) {
		sb_free(&sb);
		return -1;
	}
	*out = (uint8_t *)sb.data;
	*out_len = sb.len;
	return 0;
}

static int https_get_once(const char *url, const char *accept_hdr,
                          int timeout_sec, size_t max_bytes, https_result *res) {
	memset(res, 0, sizeof(*res));
	char host[256], port[16], path[1024];
	if (parse_https_url(url, host, port, path) != 0) return -1;

	struct addrinfo hints, *ai = NULL;
	memset(&hints, 0, sizeof(hints));
	hints.ai_family = AF_UNSPEC;
	hints.ai_socktype = SOCK_STREAM;
	if (getaddrinfo(host, port, &hints, &ai) != 0 || !ai) return -1;

	int fd = -1;
	struct timeval tv = { .tv_sec = timeout_sec, .tv_usec = 0 };
	for (struct addrinfo *it = ai; it; it = it->ai_next) {
		fd = socket(it->ai_family, it->ai_socktype, it->ai_protocol);
		if (fd < 0) continue;
		setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
		setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
		if (connect(fd, it->ai_addr, it->ai_addrlen) == 0) break;
		close(fd);
		fd = -1;
	}
	freeaddrinfo(ai);
	if (fd < 0) return -1;

	SSL_CTX *ctx = SSL_CTX_new(TLS_client_method());
	if (!ctx) {
		close(fd);
		return -1;
	}
	SSL_CTX_set_default_verify_paths(ctx);
	SSL *ssl = SSL_new(ctx);
	if (!ssl) {
		SSL_CTX_free(ctx);
		close(fd);
		return -1;
	}
	SSL_set_tlsext_host_name(ssl, host);
	SSL_set_fd(ssl, fd);
	if (SSL_connect(ssl) != 1) {
		SSL_free(ssl);
		SSL_CTX_free(ctx);
		close(fd);
		return -1;
	}

	char reqbuf[1600];
	int rn = snprintf(reqbuf, sizeof(reqbuf),
	                  "GET %s HTTP/1.1\r\n"
	                  "Host: %s\r\n"
	                  "User-Agent: Fracital/1.0\r\n"
	                  "Accept: %s\r\n"
	                  "Accept-Encoding: identity\r\n"
	                  "Connection: close\r\n\r\n",
	                  path, host, accept_hdr ? accept_hdr : "*/*");
	if (rn < 0 || (size_t)rn >= sizeof(reqbuf) || SSL_write(ssl, reqbuf, rn) != rn) {
		SSL_shutdown(ssl);
		SSL_free(ssl);
		SSL_CTX_free(ctx);
		close(fd);
		return -1;
	}

	strbuf raw;
	sb_init(&raw, 4096);
	char chunk[8192];
	for (;;) {
		int r = SSL_read(ssl, chunk, sizeof(chunk));
		if (r <= 0) break;
		if (raw.len + (size_t)r > max_bytes + 16384) {
			sb_free(&raw);
			SSL_shutdown(ssl);
			SSL_free(ssl);
			SSL_CTX_free(ctx);
			close(fd);
			return -1;
		}
		sb_append_n(&raw, chunk, (size_t)r);
	}
	SSL_shutdown(ssl);
	SSL_free(ssl);
	SSL_CTX_free(ctx);
	close(fd);

	if (raw.oom || raw.len < 12) {
		sb_free(&raw);
		return -1;
	}
	const char *hdr_end = strstr(raw.data, "\r\n\r\n");
	if (!hdr_end) {
		sb_free(&raw);
		return -1;
	}
	if (sscanf(raw.data, "HTTP/%*d.%*d %d", &res->status) != 1) {
		sb_free(&raw);
		return -1;
	}

	bool chunked = false;
	const char *line = strstr(raw.data, "\r\n");
	while (line && line < hdr_end) {
		line += 2;
		const char *next = strstr(line, "\r\n");
		if (!next || line >= hdr_end) break;
		size_t llen = (size_t)(next - line);
		if (llen > 13 && strncasecmp(line, "Content-Type:", 13) == 0) {
			const char *v = line + 13;
			while (v < next && (*v == ' ' || *v == '\t')) v++;
			size_t vlen = (size_t)(next - v);
			if (vlen >= sizeof(res->content_type)) vlen = sizeof(res->content_type) - 1;
			memcpy(res->content_type, v, vlen);
			res->content_type[vlen] = '\0';
		} else if (llen > 9 && strncasecmp(line, "Location:", 9) == 0) {
			const char *v = line + 9;
			while (v < next && (*v == ' ' || *v == '\t')) v++;
			size_t vlen = (size_t)(next - v);
			if (vlen >= sizeof(res->location)) vlen = sizeof(res->location) - 1;
			memcpy(res->location, v, vlen);
			res->location[vlen] = '\0';
		} else if (llen > 18 && strncasecmp(line, "Transfer-Encoding:", 18) == 0 &&
		           find_case_substr(line + 18, llen - 18, "chunked")) {
			chunked = true;
		}
		line = next;
	}

	const uint8_t *body_ptr = (const uint8_t *)(hdr_end + 4);
	size_t body_len = raw.len - (size_t)(body_ptr - (const uint8_t *)raw.data);
	if (chunked) {
		if (decode_chunked(body_ptr, body_len, &res->body, &res->body_len, max_bytes) != 0) {
			sb_free(&raw);
			return -1;
		}
	} else {
		if (body_len > max_bytes) {
			sb_free(&raw);
			return -1;
		}
		res->body = (uint8_t *)malloc(body_len + 1);
		if (!res->body) {
			sb_free(&raw);
			return -1;
		}
		if (body_len > 0) memcpy(res->body, body_ptr, body_len);
		res->body[body_len] = '\0';
		res->body_len = body_len;
	}
	sb_free(&raw);
	return 0;
}

static int https_get(const char *url, const char *accept_hdr,
                     int timeout_sec, size_t max_bytes, https_result *res) {
	char cur[1024];
	snprintf(cur, sizeof(cur), "%s", url);
	for (int hops = 0; hops < 3; hops++) {
		if (https_get_once(cur, accept_hdr, timeout_sec, max_bytes, res) != 0) return -1;
		if ((res->status == 301 || res->status == 302 || res->status == 303 ||
		     res->status == 307 || res->status == 308) &&
		    strncmp(res->location, "https://", 8) == 0) {
			snprintf(cur, sizeof(cur), "%s", res->location);
			free(res->body);
			res->body = NULL;
			continue;
		}
		return 0;
	}
	return -1;
}

/* ---- Sponsor cards (ad-cards.ts parity) ------------------------------------------------------ */

typedef struct sponsor_card {
	char id[36];
	char title[84];
	char body[184];
	char cta[36];
	char badge[28];
	char url[512];
	char source_image[512];
	char accent[10];
	char placement[12]; /* "all", "inpage", "sidebar" */
} sponsor_card;

typedef struct img_cache_entry {
	char id[36];
	uint8_t *buf;
	size_t len;
	char ct[128];
	int64_t at_sec;
} img_cache_entry;

static bool is_valid_card_id(const char *s) {
	if (!s || !*s) return false;
	size_t n = strlen(s);
	if (n == 0 || n > 32) return false;
	for (size_t i = 0; i < n; i++) {
		unsigned char c = (unsigned char)s[i];
		if (!isalnum(c) && c != '_' && c != '-') return false;
	}
	return true;
}

static bool is_safe_card_url(const char *s) {
	if (!s || !*s) return false;
	if (strncasecmp(s, "about:", 6) == 0) {
		const char *p = s + 6;
		if (!*p) return false;
		while (*p && *p != '?') {
			unsigned char c = (unsigned char)*p++;
			if (!isalnum(c) && c != '_' && c != '-') return false;
		}
		while (*p) {
			if (isspace((unsigned char)*p++)) return false;
		}
		return true;
	}
	return strncasecmp(s, "https://", 8) == 0 && strlen(s) > 10 && !strchr(s, ' ');
}

static bool is_safe_image_url(const char *s) {
	return s && strncasecmp(s, "https://", 8) == 0 && strlen(s) > 10 && !strchr(s, ' ');
}

static size_t parse_sponsor_cards(const char *raw_json, sponsor_card out[FRACITAL_MAX_SPONSOR_CARDS]) {
	if (!raw_json) return 0;
	const char *p = raw_json;
	while (*p && isspace((unsigned char)*p)) p++;
	if (*p != '[') return 0;
	p++;
	size_t count = 0;
	while (*p && count < FRACITAL_MAX_SPONSOR_CARDS) {
		while (*p && (*p == ',' || isspace((unsigned char)*p))) p++;
		if (*p == ']' || !*p) break;
		if (*p != '{') break;
		const char *obj_start = p;
		int depth = 0;
		bool in_str = false;
		while (*p) {
			if (*p == '"' && (p == obj_start || p[-1] != '\\')) in_str = !in_str;
			else if (!in_str) {
				if (*p == '{') depth++;
				else if (*p == '}') {
					depth--;
					if (depth == 0) { p++; break; }
				}
			}
			p++;
		}
		size_t obj_len = (size_t)(p - obj_start);
		if (obj_len < 2 || obj_len > 4096) continue;
		char obj[4098];
		memcpy(obj, obj_start, obj_len);
		obj[obj_len] = '\0';

		sponsor_card c;
		memset(&c, 0, sizeof(c));
		if (json_get_string(obj, "id", c.id, sizeof(c.id)) != 0 || !is_valid_card_id(c.id)) continue;
		bool dup = false;
		for (size_t i = 0; i < count; i++) {
			if (strcmp(out[i].id, c.id) == 0) { dup = true; break; }
		}
		if (dup) continue;
		if (json_get_string(obj, "title", c.title, sizeof(c.title)) != 0 || !c.title[0]) continue;
		if (json_get_string(obj, "body", c.body, sizeof(c.body)) != 0 || !c.body[0]) continue;
		if (json_get_string(obj, "cta", c.cta, sizeof(c.cta)) != 0 || !c.cta[0]) continue;
		if (json_get_string(obj, "url", c.url, sizeof(c.url)) != 0 || !is_safe_card_url(c.url)) continue;
		if (json_get_string(obj, "badge", c.badge, sizeof(c.badge)) != 0 || !c.badge[0]) {
			snprintf(c.badge, sizeof(c.badge), "Sponsored");
		}
		char pl[24] = {0};
		if (json_get_string(obj, "placement", pl, sizeof(pl)) == 0 &&
		    (strcasecmp(pl, "inpage") == 0 || strcasecmp(pl, "sidebar") == 0)) {
			for (size_t i = 0; pl[i] && i + 1 < sizeof(c.placement); i++) {
				c.placement[i] = (char)tolower((unsigned char)pl[i]);
			}
		} else {
			snprintf(c.placement, sizeof(c.placement), "all");
		}
		char acc[16] = {0};
		if (json_get_string(obj, "accent", acc, sizeof(acc)) == 0 &&
		    acc[0] == '#' && is_hex6(acc + 1, strlen(acc + 1))) {
			snprintf(c.accent, sizeof(c.accent), "%s", acc);
		}
		char img[512] = {0};
		if (json_get_string(obj, "image", img, sizeof(img)) == 0 && is_safe_image_url(img)) {
			snprintf(c.source_image, sizeof(c.source_image), "%s", img);
		}
		out[count++] = c;
	}
	return count;
}

/* ---- Filter lists (filter-lists.ts parity) --------------------------------------------------- */

#define UBLOCK_BASE "https://raw.githubusercontent.com/ghostery/adblocker/master/packages/adblocker/assets/ublock-origin"

typedef struct filter_list_def {
	const char *id;
	const char *urls[10];
	size_t url_count;
} filter_list_def;

static const filter_list_def k_filter_lists[4] = {
	{ "easylist", { "https://easylist.to/easylist/easylist.txt" }, 1 },
	{ "easyprivacy", { "https://easylist.to/easylist/easyprivacy.txt" }, 1 },
	{
		"ublock",
		{
			UBLOCK_BASE "/filters.txt",
			UBLOCK_BASE "/filters-2020.txt",
			UBLOCK_BASE "/filters-2021.txt",
			UBLOCK_BASE "/filters-2022.txt",
			UBLOCK_BASE "/filters-2023.txt",
			UBLOCK_BASE "/filters-2024.txt",
			UBLOCK_BASE "/badware.txt",
			UBLOCK_BASE "/quick-fixes.txt",
			UBLOCK_BASE "/unbreak.txt",
		},
		9
	},
	{ "resources", { UBLOCK_BASE "/resources.json" }, 1 },
};

typedef struct cached_filter_list {
	char *text;
	size_t text_len;
	char version[17];
	int64_t fetched_at;
} cached_filter_list;

/* ---- Module state ---------------------------------------------------------------------------- */

typedef struct decoy_site {
	char host[256];
	char root_real[PATH_MAX];
	char loader_path[128];
	char app_path[128];
	char embed_path[128];
	bool has_favicon_svg;

	/* Pre-built hot-path caches (reloaded on SIGHUP under write lock). */
	char *loader_js_full;
	size_t loader_js_full_len;
	char *app_shell_html;
	size_t app_shell_html_len;
	char *index_html_injected;
	size_t index_html_injected_len;
	char *embed_html_injected;
	size_t embed_html_injected_len;
} decoy_site;

typedef struct fracital_state {
	pthread_rwlock_t rwlock;

	char dist_dir[PATH_MAX];
	char dist_real[PATH_MAX];
	char cloaks_dir[PATH_MAX];
	char fw_secret[128];
	char relay_path[160];
	char talk_path[32];
	char rewarded_ad_unit[256];
	char ad_frame_origin_env[256];
	bool ad_proxy_fallback;

	unsigned int fw_difficulty;
	bool fw_secure_cookie;
	bool fw_dev_gate;
	bool is_production;
	int64_t (*wall_sec)(void *clock_ud);
	void *clock_ud;

	char *index_html;
	size_t index_html_len;
	char *index_with_cfg;
	size_t index_with_cfg_len;
	char *index_ssr_default;
	size_t index_ssr_default_len;
	char *loader_js;
	size_t loader_js_len;

	decoy_site decoys[FRACITAL_MAX_DECOYS];
	size_t decoy_count;

	char direct_hosts[FRACITAL_MAX_DIRECT_HOSTS][256];
	size_t direct_host_count;

	sponsor_card sponsor_cards[FRACITAL_MAX_SPONSOR_CARDS];
	size_t sponsor_card_count;
	char *sponsor_cards_json;
	size_t sponsor_cards_json_len;

	/* Replay-protected nonce ring buffer */
	pthread_mutex_t nonce_mu;
	char used_nonces[FRACITAL_NONCE_RING_SIZE][36];
	size_t nonce_head;

	/* Sponsor image cache */
	pthread_mutex_t img_cache_mu;
	img_cache_entry img_cache[FRACITAL_IMG_CACHE_MAX];

	/* Filter list cache */
	pthread_mutex_t filter_mu;
	cached_filter_list filter_cache[4];
} fracital_state;

static int64_t current_wall_sec(const fracital_state *st) {
	if (st && st->wall_sec) return st->wall_sec(st->clock_ud);
	return (int64_t)time(NULL);
}

static bool record_used_nonce(fracital_state *st, const char *nonce) {
	pthread_mutex_lock(&st->nonce_mu);
	for (size_t i = 0; i < FRACITAL_NONCE_RING_SIZE; i++) {
		if (st->used_nonces[i][0] && strcmp(st->used_nonces[i], nonce) == 0) {
			pthread_mutex_unlock(&st->nonce_mu);
			return false;
		}
	}
	snprintf(st->used_nonces[st->nonce_head], sizeof(st->used_nonces[0]), "%s", nonce);
	st->nonce_head = (st->nonce_head + 1) % FRACITAL_NONCE_RING_SIZE;
	pthread_mutex_unlock(&st->nonce_mu);
	return true;
}

static bool is_direct_host(const fracital_state *st, const char *host) {
	for (size_t i = 0; i < st->direct_host_count; i++) {
		if (strcasecmp(st->direct_hosts[i], host) == 0) return true;
	}
	return false;
}

static const decoy_site *find_decoy(const fracital_state *st, const char *raw_host) {
	char host[256];
	if (fracital_ad_hostname(raw_host, host, sizeof(host)) != 0) return NULL;
	if (is_direct_host(st, host)) return NULL;
	for (size_t i = 0; i < st->decoy_count; i++) {
		if (strcmp(st->decoys[i].host, host) == 0) return &st->decoys[i];
	}
	return NULL;
}

static const char *resolve_site_icon_url(const fracital_state *st, const char *raw_host) {
	const decoy_site *d = find_decoy(st, raw_host);
	if (d) return d->has_favicon_svg ? "/favicon.svg" : "/favicon.ico";
	return "/icon.svg";
}

static void free_decoy_caches(fracital_state *st) {
	for (size_t i = 0; i < st->decoy_count; i++) {
		free(st->decoys[i].loader_js_full);
		free(st->decoys[i].app_shell_html);
		free(st->decoys[i].index_html_injected);
		free(st->decoys[i].embed_html_injected);
		memset(&st->decoys[i], 0, sizeof(st->decoys[i]));
	}
	st->decoy_count = 0;
}

static void build_sponsor_cards_json(fracital_state *st) {
	free(st->sponsor_cards_json);
	strbuf sb;
	sb_init(&sb, 512);
	sb_append(&sb, "{\"cards\":[");
	for (size_t i = 0; i < st->sponsor_card_count; i++) {
		const sponsor_card *c = &st->sponsor_cards[i];
		if (i > 0) sb_append_n(&sb, ",", 1);
		sb_append(&sb, "{\"id\":");
		sb_append_json_str(&sb, c->id);
		sb_append(&sb, ",\"title\":");
		sb_append_json_str(&sb, c->title);
		sb_append(&sb, ",\"body\":");
		sb_append_json_str(&sb, c->body);
		sb_append(&sb, ",\"cta\":");
		sb_append_json_str(&sb, c->cta);
		sb_append(&sb, ",\"badge\":");
		sb_append_json_str(&sb, c->badge);
		sb_append(&sb, ",\"url\":");
		sb_append_json_str(&sb, c->url);
		if (c->source_image[0]) {
			char img_path[64];
			snprintf(img_path, sizeof(img_path), "/api/v/img/%s", c->id);
			sb_append(&sb, ",\"image\":");
			sb_append_json_str(&sb, img_path);
		}
		if (c->accent[0]) {
			sb_append(&sb, ",\"accent\":");
			sb_append_json_str(&sb, c->accent);
		}
		sb_append(&sb, ",\"placement\":");
		sb_append_json_str(&sb, c->placement);
		sb_append_n(&sb, "}", 1);
	}
	sb_append(&sb, "]}");
	st->sponsor_cards_json = sb.oom ? NULL : sb.data;
	st->sponsor_cards_json_len = sb.oom ? 0 : sb.len;
	if (sb.oom) sb_free(&sb);
}

static int load_assets_and_decoys(fracital_state *st) {
	free(st->index_html);
	st->index_html = NULL;
	st->index_html_len = 0;
	free(st->index_with_cfg);
	st->index_with_cfg = NULL;
	st->index_with_cfg_len = 0;
	free(st->index_ssr_default);
	st->index_ssr_default = NULL;
	st->index_ssr_default_len = 0;
	free(st->loader_js);
	st->loader_js = NULL;
	st->loader_js_len = 0;
	free_decoy_caches(st);

	/* Re-read dynamic env configs on init/SIGHUP */
	const char *wisp_key = getenv("WISP_GATE_KEY");
	if (wisp_key && *wisp_key) {
		snprintf(st->relay_path, sizeof(st->relay_path), "/pipe/%s/", wisp_key);
	} else {
		snprintf(st->relay_path, sizeof(st->relay_path), "/wisp/");
	}

	const char *holt_lic = getenv("HOLT_LICENSE");
	st->talk_path[0] = '\0';
	if (holt_lic && *holt_lic) {
		if (wisp_key && *wisp_key) {
			char rmsg[256], rhex[65];
			int rn = snprintf(rmsg, sizeof(rmsg), "%s:room", wisp_key);
			if (rn > 0 && (size_t)rn < sizeof(rmsg) && sha256_hex(rmsg, (size_t)rn, rhex) == 0) {
				snprintf(st->talk_path, sizeof(st->talk_path), "/%.12s/", rhex);
			}
		} else {
			snprintf(st->talk_path, sizeof(st->talk_path), "/room/");
		}
	}

	const char *rew = getenv("REWARDED_AD_UNIT");
	st->rewarded_ad_unit[0] = '\0';
	if (rew && *rew) snprintf(st->rewarded_ad_unit, sizeof(st->rewarded_ad_unit), "%s", rew);

	const char *afo = getenv("AD_FRAME_ORIGIN");
	st->ad_frame_origin_env[0] = '\0';
	if (afo && *afo) snprintf(st->ad_frame_origin_env, sizeof(st->ad_frame_origin_env), "%s", afo);

	const char *apf = getenv("AD_PROXY_FALLBACK");
	st->ad_proxy_fallback = !(apf && strcmp(apf, "0") == 0);

	st->sponsor_card_count = parse_sponsor_cards(getenv("SPONSOR_CARDS_JSON"), st->sponsor_cards);
	build_sponsor_cards_json(st);

	if (st->dist_dir[0]) {
		if (realpath(st->dist_dir, st->dist_real) != NULL) {
			char p[PATH_MAX];
			if (snprintf(p, sizeof(p), "%s/index.html", st->dist_real) < (int)sizeof(p)) {
				st->index_html = read_file_bounded(p, &st->index_html_len);
			}
			if (snprintf(p, sizeof(p), "%s/libs/ld.js", st->dist_real) < (int)sizeof(p)) {
				st->loader_js = read_file_bounded(p, &st->loader_js_len);
			}
			if (st->index_html) {
				st->index_with_cfg = fracital_inject_client_config(
					st->index_html, st->index_html_len,
					st->relay_path, st->talk_path[0] ? st->talk_path : NULL,
					&st->index_with_cfg_len);
				if (st->index_with_cfg) {
					st->index_ssr_default = inject_ssr_loader_into_root(
						st->index_with_cfg, st->index_with_cfg_len,
						NULL, &st->index_ssr_default_len);
				}
			}
		}
	}

	if (st->cloaks_dir[0]) {
		DIR *d = opendir(st->cloaks_dir);
		if (d) {
			struct dirent *ent;
			while ((ent = readdir(d)) != NULL && st->decoy_count < FRACITAL_MAX_DECOYS) {
				if (ent->d_name[0] == '.') continue;
				char host[256];
				if (fracital_ad_hostname(ent->d_name, host, sizeof(host)) != 0) continue;
				if (is_direct_host(st, host)) continue;

				char dist_candidate[PATH_MAX];
				char real_root[PATH_MAX];
				struct stat sb;
				bool found_root = false;
				if (snprintf(dist_candidate, sizeof(dist_candidate), "%s/%s/dist",
				             st->cloaks_dir, ent->d_name) < (int)sizeof(dist_candidate) &&
				    realpath(dist_candidate, real_root) &&
				    stat(real_root, &sb) == 0 && S_ISDIR(sb.st_mode)) {
					found_root = true;
				} else if (snprintf(dist_candidate, sizeof(dist_candidate), "%s/%s",
				                    st->cloaks_dir, ent->d_name) < (int)sizeof(dist_candidate) &&
				           realpath(dist_candidate, real_root) &&
				           stat(real_root, &sb) == 0 && S_ISDIR(sb.st_mode)) {
					found_root = true;
				}
				if (!found_root) continue;

				decoy_site *slot = &st->decoys[st->decoy_count];
				memset(slot, 0, sizeof(*slot));
				snprintf(slot->host, sizeof(slot->host), "%s", host);
				snprintf(slot->root_real, sizeof(slot->root_real), "%s", real_root);
				if (fracital_cloak_paths(host,
				                         slot->loader_path, sizeof(slot->loader_path),
				                         slot->app_path, sizeof(slot->app_path),
				                         slot->embed_path, sizeof(slot->embed_path)) != 0) {
					continue;
				}

				/* Check favicon.svg once at init/reload */
				char fpath[PATH_MAX];
				if (snprintf(fpath, sizeof(fpath), "%s/favicon.svg", real_root) < (int)sizeof(fpath) &&
				    stat(fpath, &sb) == 0 && S_ISREG(sb.st_mode)) {
					slot->has_favicon_svg = true;
				}

				/* Pre-cache per-domain loader JS */
				if (st->loader_js) {
					char prefix[200];
					int pn = snprintf(prefix, sizeof(prefix), "var __a0=\"%s\";", slot->app_path);
					if (pn > 0 && (size_t)pn < sizeof(prefix)) {
						size_t tot = (size_t)pn + st->loader_js_len;
						slot->loader_js_full = (char *)malloc(tot + 1);
						if (slot->loader_js_full) {
							memcpy(slot->loader_js_full, prefix, (size_t)pn);
							memcpy(slot->loader_js_full + pn, st->loader_js, st->loader_js_len);
							slot->loader_js_full[tot] = '\0';
							slot->loader_js_full_len = tot;
						}
					}
				}

				/* Pre-cache per-domain app shell HTML (with __FRX_CFG__ + decoy ad tag) */
				if (st->index_with_cfg) {
					slot->app_shell_html = fracital_inject_ad_tag(
						st->index_with_cfg, st->index_with_cfg_len,
						slot->host, &slot->app_shell_html_len);
				}

				/* Pre-cache decoy index.html and embed HTML */
				if (snprintf(fpath, sizeof(fpath), "%s/index.html", real_root) < (int)sizeof(fpath)) {
					size_t rlen = 0;
					char *raw_idx = read_file_bounded(fpath, &rlen);
					if (raw_idx) {
						size_t s1_len = 0;
						char *s1 = fracital_inject_uncloak_script(raw_idx, rlen, slot->host, &s1_len);
						if (s1) {
							slot->index_html_injected = fracital_inject_ad_tag(s1, s1_len, slot->host, &slot->index_html_injected_len);
							free(s1);
						}
						size_t b_len = 0;
						char *with_base = inject_base_href(raw_idx, rlen, &b_len);
						if (with_base) {
							size_t e1_len = 0;
							char *e1 = fracital_inject_uncloak_script(with_base, b_len, slot->host, &e1_len);
							free(with_base);
							if (e1) {
								slot->embed_html_injected = fracital_inject_ad_tag(e1, e1_len, slot->host, &slot->embed_html_injected_len);
								free(e1);
							}
						}
						free(raw_idx);
					}
				}

				st->decoy_count++;
			}
			closedir(d);
		}
	}
	return 0;
}

static bool has_traversal_pattern(const char *req_path) {
	if (!req_path) return true;
	size_t len = strlen(req_path);
	return strstr(req_path, "..") != NULL ||
	       strchr(req_path, '\\') != NULL ||
	       find_case_substr(req_path, len, "%2e") != NULL ||
	       find_case_substr(req_path, len, "%2f") != NULL ||
	       find_case_substr(req_path, len, "%5c") != NULL;
}

static bool safe_resolve_under(const char *root_real, const char *req_path,
                               char out_real[PATH_MAX]) {
	if (!root_real || !*root_real || !req_path || req_path[0] != '/') return false;
	if (has_traversal_pattern(req_path)) return false;
	char candidate[PATH_MAX];
	int n = snprintf(candidate, sizeof(candidate), "%s%s", root_real, req_path);
	if (n < 0 || (size_t)n >= sizeof(candidate)) return false;
	if (!realpath(candidate, out_real)) return false;
	size_t rlen = strlen(root_real);
	if (strncmp(out_real, root_real, rlen) != 0) return false;
	if (out_real[rlen] != '\0' && out_real[rlen] != '/') return false;
	struct stat sb;
	if (stat(out_real, &sb) != 0 || !S_ISREG(sb.st_mode)) return false;
	return true;
}

static bool resolve_decoy_file(const char *root_real, const char *req_path, char out_real[PATH_MAX]) {
	if (strcmp(req_path, "/") == 0) {
		return safe_resolve_under(root_real, "/index.html", out_real);
	}
	if (safe_resolve_under(root_real, req_path, out_real)) return true;
	char alt[PATH_MAX];
	size_t plen = strlen(req_path);
	if (plen + 12 < sizeof(alt)) {
		snprintf(alt, sizeof(alt), "%s%sindex.html", req_path,
		         (plen > 0 && req_path[plen - 1] == '/') ? "" : "/");
		if (safe_resolve_under(root_real, alt, out_real)) return true;
	}
	if (plen < 5 || strcasecmp(req_path + plen - 5, ".html") != 0) {
		if (plen + 6 < sizeof(alt)) {
			snprintf(alt, sizeof(alt), "%s.html", req_path);
			if (safe_resolve_under(root_real, alt, out_real)) return true;
		}
	}
	return false;
}

/* ---- Route handlers -------------------------------------------------------------------------- */

static int handle_ad_frame(const fracital_state *st, const hw_app_http_req *req,
                           hw_app_http_resp *resp) {
	resp_add_header(resp, "Cache-Control: private, max-age=300");
	resp_add_header(resp, "X-Robots-Tag: noindex, nofollow");
	resp_add_header(resp, "Origin-Agent-Cluster: ?1");
	resp_add_header(resp, "X-V-Frame: 1");

	const char *origin = req_header(req, "origin");
	if (origin && (strncasecmp(origin, "http://", 7) == 0 || strncasecmp(origin, "https://", 8) == 0)) {
		const char *after = origin + (origin[4] == 's' || origin[4] == 'S' ? 8 : 7);
		if (*after && !strchr(after, '/') && !strchr(after, ' ') && !strchr(after, '\t')) {
			char acao[512];
			int an = snprintf(acao, sizeof(acao), "Access-Control-Allow-Origin: %s", origin);
			if (an > 0 && (size_t)an < sizeof(acao)) {
				resp_add_header(resp, acao);
				resp_add_header(resp, "Access-Control-Expose-Headers: X-V-Frame");
				resp_add_header(resp, "Vary: Origin");
			}
		}
	}

	if (strcmp(req->method, "HEAD") == 0) {
		return resp_set_bytes(resp, 200, "text/html; charset=utf-8", NULL, 0) == 0 ? 1 : -1;
	}

	char raw_slot[64] = {0};
	char raw_slots[256] = {0};
	char raw_mw[32] = {0};
	char raw_tag[64] = {0};
	const char *q = req->query ? req->query : "";
	query_get_param(q, "slot", raw_slot, sizeof(raw_slot));
	query_get_param(q, "slots", raw_slots, sizeof(raw_slots));
	query_get_param(q, "mw", raw_mw, sizeof(raw_mw));
	query_get_param(q, "t", raw_tag, sizeof(raw_tag));

	const char *slot = is_valid_slot(raw_slot) ? raw_slot : "";
	const char *tag = is_valid_tag(raw_tag) ? raw_tag : "";

	char slots_list[8][52];
	size_t slot_count = 0;
	if (raw_slots[0]) {
		char *save = NULL;
		char *tok = strtok_r(raw_slots, ",", &save);
		while (tok && slot_count < 8) {
			if (is_valid_slot(tok)) {
				snprintf(slots_list[slot_count++], sizeof(slots_list[0]), "%s", tok);
			}
			tok = strtok_r(NULL, ",", &save);
		}
	}

	int max_w = 0;
	if (raw_mw[0]) {
		long v = strtol(raw_mw, NULL, 10);
		if (v > 0) max_w = v > 1200 ? 1200 : (int)v;
	}

	bool rewarded_only = (strcmp(slot, "rewarded") == 0 || strcmp(tag, "rewarded") == 0);
	bool has_slots = slot_count > 0;
	bool corner_mode = !slot[0] && !has_slots && !rewarded_only;
	const char *eff_slot = slot[0] ? slot : (has_slots ? slots_list[0] : "");

	strbuf sb;
	sb_init(&sb, 8192);
	sb_appendf(&sb,
		"<!doctype html><html lang=\"en\"><head>"
		"<meta charset=\"utf-8\" />"
		"<meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\" />"
		"<meta name=\"color-scheme\" content=\"dark\" />"
		"<meta name=\"robots\" content=\"noindex, nofollow\" />"
		"<base target=\"_blank\" />"
		"<link rel=\"preconnect\" href=\"https://js.rev.iq\" crossorigin />"
		"<link rel=\"preconnect\" href=\"https://securepubads.g.doubleclick.net\" crossorigin />"
		"<title></title>"
		"<style>"
		"html,body{margin:0;padding:0;width:100%%;height:100%%;overflow:%s;color-scheme:dark;background:transparent;color:#e5e5e5;font-family:system-ui,-apple-system,sans-serif;scrollbar-width:none}"
		"body::-webkit-scrollbar{display:none}"
		"#v-wrap{position:relative;width:100%%;%s}"
		"#v-wrap>div{%s}"
		"#v-wrap iframe,#v-wrap video{max-width:100%%;%s}"
		"[data-dev-placeholder]{display:none!important}"
		"</style>"
		"<script>(function(){"
		"window.__reviqRewardedGate=true;window.__frAdSlotWatched=true;"
		"var TAG=\"%s\",SLOT=\"%s\",MAX_W=%d,CORNER=%s,REWARDED_ONLY=%s;"
		"window.__frAdMeta={tag:TAG,slot:SLOT,maxW:MAX_W,corner:CORNER,rewardedOnly:REWARDED_ONLY};"
		"var emit=function(state,extra){"
		"var payload=Object.assign({__frAd:true,state:state,tag:TAG},extra||{});"
		"try{if(typeof window.__frAdBridge===\"function\"){window.__frAdBridge(payload);return;}}catch(e){}"
		"try{var target=window.top&&window.top!==window?window.top:window.parent;if(target&&target!==window)target.postMessage(payload,\"*\");}catch(e){}"
		"};"
		"var add=EventTarget.prototype.addEventListener;"
		"EventTarget.prototype.addEventListener=function(type,fn,opts){"
		"if(type===\"click\"&&this instanceof Element&&this.hasAttribute(\"data-google-rewarded\")&&this.getAttribute(\"data-av-rewarded\")!==\"true\")return;"
		"return add.call(this,type,fn,opts);};"
		"var muteMedia=function(root){if(REWARDED_ONLY)return;try{var els=(root||document).querySelectorAll(\"video,audio\");"
		"for(var i=0;i<els.length;i++){if(!els[i].dataset.frUserAudio){els[i].muted=true;els[i].setAttribute(\"muted\",\"\");}}}catch(e){}};"
		"var activeSlot=null,heldSlot=null,heldEntry=null,visTimer=0,shownAt=0,earned=0,notifiedPlay=false,emptyRetries=0;"
		"var stopVisPoll=function(){if(visTimer){clearInterval(visTimer);visTimer=0;}};"
		"var adOnScreen=function(){try{var els=document.querySelectorAll(\"iframe,ins[id^='gpt_unit_']\");"
		"for(var i=0;i<els.length;i++){var r=els[i].getBoundingClientRect?els[i].getBoundingClientRect():null;"
		"var w=r?r.width:els[i].offsetWidth||0,h=r?r.height:els[i].offsetHeight||0;if(w>=200&&h>=200)return true;}}catch(e){}return false;};"
		"var startVisPoll=function(){stopVisPoll();visTimer=setInterval(function(){if(!activeSlot){stopVisPoll();return;}emit(\"rewarded-visible\",{visible:adOnScreen()});},450);};"
		"var markPlaying=function(kind){if(notifiedPlay)return;notifiedPlay=true;try{var w=document.getElementById(\"v-wrap\");if(w)w.classList.add(\"fr-live\");}catch(e){}emit(\"playing\",{kind:kind||\"video\"});};"
		"window.__frRevErr=function(){emit(\"empty\",{reason:\"rev-error\"});};"
		"if(REWARDED_ONLY){window.addEventListener(\"message\",function(ev){var cmd=ev&&ev.data&&ev.data.__frAdCmd;if(!cmd||!heldEntry)return;"
		"if(cmd===\"show-rewarded\"){try{var opened=heldEntry.show();if(opened===false)emit(\"rewarded-closed\",{seconds:0});else startVisPoll();}catch(err){emit(\"rewarded-closed\",{seconds:0});}}"
		"else if(cmd===\"refresh-rewarded\"){heldEntry.refresh();}});}"
		"var triggerRewarded=function(e,pubads){if(!e||e.__cornerShown||typeof e.makeRewardedVisible!==\"function\")return;e.__cornerShown=true;"
		"if(REWARDED_ONLY){var rawShow=e.makeRewardedVisible;e.makeRewardedVisible=function(){return true;};heldSlot=e.slot||null;"
		"heldEntry={show:function(){activeSlot=e.slot||null;shownAt=Date.now();earned=0;return rawShow.call(e)!==false;},"
		"refresh:function(){try{if(pubads&&typeof pubads.refresh===\"function\")pubads.refresh([e.slot]);}catch(err){}}};emit(\"rewarded-ready\");return;}"
		"if(!CORNER){e.makeRewardedVisible=function(){return true;};return;}"
		"activeSlot=e.slot||null;shownAt=Date.now();earned=0;emit(\"ready\",{kind:\"rewarded\"});"
		"try{e.makeRewardedVisible();markPlaying(\"rewarded\");muteMedia(document);}catch(err){emit(\"error\",{message:String(err)});}};"
		"var g=(window.googletag=window.googletag||{});g.cmd=g.cmd||[];g.cmd.push(function(){"
		"var p=window.googletag.pubads(),on=p.addEventListener,origDestroy=window.googletag.destroySlots;"
		"if(REWARDED_ONLY&&typeof origDestroy===\"function\"){window.googletag.destroySlots=function(slots){"
		"if(heldSlot&&(!slots||slots.indexOf(heldSlot)!==-1)){heldSlot=null;heldEntry=null;activeSlot=null;stopVisPoll();emit(\"rewarded-cleared\");}"
		"return origDestroy.apply(this,arguments);};}"
		"p.addEventListener=function(type,fn){if(type===\"rewardedSlotReady\"&&typeof fn===\"function\")return on.call(this,type,function(e){triggerRewarded(e,p);return fn.apply(this,arguments);});return on.apply(this,arguments);};"
		"on.call(p,\"rewardedSlotReady\",function(e){triggerRewarded(e,p);});"
		"on.call(p,\"rewardedSlotGranted\",function(e){if(activeSlot&&e.slot!==activeSlot)return;earned=Math.max(1,Math.round((Date.now()-shownAt)/1000));emit(REWARDED_ONLY?\"rewarded-granted\":\"granted\",{seconds:earned});});"
		"on.call(p,\"rewardedSlotClosed\",function(e){if(activeSlot&&e.slot!==activeSlot)return;stopVisPoll();activeSlot=null;notifiedPlay=false;emit(REWARDED_ONLY?\"rewarded-closed\":\"closed\",{seconds:earned});});"
		"on.call(p,\"slotRenderEnded\",function(e){if(!e||!e.slot||REWARDED_ONLY)return;"
		"var w=Array.isArray(e.size)?e.size[0]:0,tooWide=MAX_W>0&&w>MAX_W+40;"
		"if(e.isEmpty||tooWide){if(SLOT&&!REWARDED_ONLY&&!CORNER&&!notifiedPlay){if(tooWide)emit(\"empty\",{reason:\"too-wide\"});"
		"else if(SLOT===\"video\"&&document.querySelector(\"#v-wrap video,#v-wrap iframe\"))return;"
		"else{var maxEmpty=SLOT===\"left-rail-2\"?1:2;if(emptyRetries<maxEmpty){emptyRetries++;setTimeout(function(){try{if(!notifiedPlay)p.refresh([e.slot]);}catch(err){}},SLOT===\"left-rail-2\"?2000:2500);}else emit(\"empty\",{reason:\"unfilled\"});}}return;}"
		"emptyRetries=0;markPlaying(\"slot\");muteMedia(document);});"
		"var unit=",
		has_slots ? "hidden auto" : "hidden",
		has_slots ? "min-height:100%;display:flex;flex-direction:column;align-items:center;gap:8px"
		          : "height:100%;display:flex;align-items:center;justify-content:center;overflow:hidden;border-radius:10px",
		has_slots ? "width:100%;display:flex;justify-content:center;overflow:hidden"
		          : "width:100%;height:100%;display:flex;align-items:center;justify-content:center;overflow:hidden",
		has_slots ? "" : "max-height:100%",
		tag, eff_slot, max_w,
		corner_mode ? "true" : "false",
		rewarded_only ? "true" : "false");
	sb_append_json_str(&sb, st->rewarded_ad_unit);
	sb_append(&sb,
		";if(unit&&(CORNER||REWARDED_ONLY)){try{var own=g.defineOutOfPageSlot(unit,g.enums.OutOfPageFormat.REWARDED);"
		"if(own){own.addService(p);g.enableServices();g.display(own);if(p.isInitialLoadDisabled())p.refresh([own]);}}catch(err){}}});"
		"document.addEventListener(\"click\",function(e){var a=e.target&&e.target.closest?e.target.closest(\"a[href]\"):null;if(!a)return;"
		"var href=a.getAttribute(\"href\")||\"\";if(!href||href.charAt(0)===\"#\"||/^javascript:/i.test(href))return;"
		"if((typeof window.__frAdBridge===\"function\"||(window.parent&&window.parent!==window))&&/^https?:/i.test(a.href)){e.preventDefault();emit(\"open\",{url:a.href});return;}"
		"a.setAttribute(\"target\",\"_blank\");a.setAttribute(\"rel\",\"noopener\");},true);"
		"document.addEventListener(\"DOMContentLoaded\",function(){if(REWARDED_ONLY)return;var host=document.getElementById(\"v-wrap\");if(!host)return;"
		"var moTimer=0,mo=null;var stopObserver=function(){if(moTimer){clearTimeout(moTimer);moTimer=0;}if(mo){mo.disconnect();mo=null;}};"
		"var scan=function(){moTimer=0;muteMedia(host);if(!notifiedPlay){var f=host.querySelector(\"video,iframe\");"
		"if(f&&f.offsetWidth>40&&f.offsetHeight>40){markPlaying(SLOT?\"slot\":\"video\");stopObserver();}}};"
		"mo=new MutationObserver(function(){if(!moTimer)moTimer=setTimeout(scan,250);});"
		"mo.observe(host,{childList:true,subtree:true,attributes:true,attributeFilter:[\"width\",\"style\"]});"
		"setTimeout(function(){stopObserver();if(SLOT&&!notifiedPlay)emit(\"empty\",{reason:\"timeout\"});},SLOT===\"video\"?30000:22000);});"
		"})();</script>"
		"<script src=\"https://js.rev.iq/fracit.al\" async onerror=\"window.__frRevErr&&window.__frRevErr()\"></script>"
		"</head><body><div id=\"v-wrap\">");

	if (rewarded_only) {
		sb_append(&sb,
		          "<button data-av-rewarded=\"true\" aria-hidden=\"true\" tabindex=\"-1\" "
		          "style=\"position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none\"></button>");
	} else if (has_slots) {
		for (size_t i = 0; i < slot_count; i++) {
			sb_appendf(&sb, "<div data-ad=\"%s\"%s></div>", slots_list[i],
			           strcmp(slots_list[i], "video") == 0 ? " data-ad-size=\"400x225\"" : "");
		}
	} else if (slot[0]) {
		sb_appendf(&sb, "<div data-ad=\"%s\"%s></div>", slot,
		           strcmp(slot, "video") == 0 ? " data-ad-size=\"400x225\"" : "");
	} else {
		sb_append(&sb, "<div data-ad=\"video\" data-ad-size=\"400x225\"></div>");
	}
	sb_append(&sb, "</div></body></html>");
	if (sb.oom) {
		sb_free(&sb);
		return -1;
	}
	int rc = resp_set_bytes(resp, 200, "text/html; charset=utf-8", sb.data, sb.len);
	sb_free(&sb);
	return rc == 0 ? 1 : -1;
}

static int handle_firewall_verify(fracital_state *st, const hw_app_http_req *req,
                                  hw_app_http_resp *resp) {
	resp_add_header(resp, "Cache-Control: no-store");
	const char *ua = req_header(req, "user-agent");
	if (fracital_is_bot_ua(ua)) {
		return resp_set_str(resp, 403, "application/json",
		                    "{\"ok\":false,\"rayId\":\"\",\"reason\":\"blocked-ua\"}") == 0 ? 1 : -1;
	}
	if (!req->body || req->body_len == 0 || req->body_len > 8192) {
		return resp_set_str(resp, 403, "application/json",
		                    "{\"ok\":false,\"rayId\":\"\",\"reason\":\"invalid-body\"}") == 0 ? 1 : -1;
	}
	char *body = (char *)malloc(req->body_len + 1);
	if (!body) return -1;
	memcpy(body, req->body, req->body_len);
	body[req->body_len] = '\0';

	char ray_id[48] = {0}, nonce[80] = {0}, sig[80] = {0}, verdict[32] = {0};
	uint64_t difficulty = 0, issued_at = 0, expires_at = 0, counter = 0;
	int64_t score = 0;
	bool trusted = true;
	bool has_verdict = (json_get_string(body, "verdict", verdict, sizeof(verdict)) == 0);
	bool has_score = (json_get_i64(body, "score", &score) == 0);
	bool has_trusted = (json_get_bool(body, "trusted", &trusted) == 0);
	bool parsed = (json_get_string(body, "rayId", ray_id, sizeof(ray_id)) == 0 &&
	               json_get_string(body, "nonce", nonce, sizeof(nonce)) == 0 &&
	               json_get_string(body, "signature", sig, sizeof(sig)) == 0 &&
	               json_get_u64(body, "difficulty", &difficulty) == 0 &&
	               json_get_u64(body, "issuedAt", &issued_at) == 0 &&
	               json_get_u64(body, "expiresAt", &expires_at) == 0 &&
	               json_get_u64(body, "counter", &counter) == 0);
	free(body);

	if (!parsed || !is_valid_ray_id(ray_id) || strlen(sig) != 64 ||
	    difficulty < st->fw_difficulty || difficulty > 28) {
		return resp_set_str(resp, 403, "application/json",
		                    "{\"ok\":false,\"rayId\":\"\",\"reason\":\"invalid-submission\"}") == 0 ? 1 : -1;
	}

	char ray_hdr[80];
	snprintf(ray_hdr, sizeof(ray_hdr), "X-Ray-ID: %s", ray_id);
	resp_add_header(resp, ray_hdr);

	if ((has_trusted && !trusted) || (has_verdict && strcmp(verdict, "bot") == 0) ||
	    (has_score && score > FRACITAL_MAX_SCORE)) {
		char err_json[160];
		snprintf(err_json, sizeof(err_json),
		         "{\"ok\":false,\"rayId\":\"%s\",\"reason\":\"bot-detected\"}", ray_id);
		return resp_set_str(resp, 403, "application/json", err_json) == 0 ? 1 : -1;
	}

	int64_t now_s = current_wall_sec(st);
	bool is_ms = (expires_at > 100000000000ULL);
	int64_t now_cmp = is_ms ? (now_s * 1000LL) : now_s;
	int64_t skew = is_ms ? 60000LL : 60LL;
	if ((int64_t)expires_at <= now_cmp || (int64_t)issued_at > now_cmp + skew) {
		char err_json[160];
		snprintf(err_json, sizeof(err_json),
		         "{\"ok\":false,\"rayId\":\"%s\",\"reason\":\"expired\"}", ray_id);
		return resp_set_str(resp, 403, "application/json", err_json) == 0 ? 1 : -1;
	}

	char ch_msg[256], expected_sig[65];
	int cn = snprintf(ch_msg, sizeof(ch_msg), "ch:%s:%s:%llu:%llu:%llu",
	                  ray_id, nonce, (unsigned long long)difficulty,
	                  (unsigned long long)issued_at, (unsigned long long)expires_at);
	if (cn < 0 || (size_t)cn >= sizeof(ch_msg) ||
	    hmac_sha256_hex(st->fw_secret, ch_msg, expected_sig) != 0 ||
	    CRYPTO_memcmp(sig, expected_sig, 64) != 0) {
		char err_json[160];
		snprintf(err_json, sizeof(err_json),
		         "{\"ok\":false,\"rayId\":\"%s\",\"reason\":\"bad-signature\"}", ray_id);
		return resp_set_str(resp, 403, "application/json", err_json) == 0 ? 1 : -1;
	}

	if (!record_used_nonce(st, nonce)) {
		char err_json[160];
		snprintf(err_json, sizeof(err_json),
		         "{\"ok\":false,\"rayId\":\"%s\",\"reason\":\"replay\"}", ray_id);
		return resp_set_str(resp, 403, "application/json", err_json) == 0 ? 1 : -1;
	}

	if (!fracital_sha256_pow_valid(ray_id, nonce, counter, (unsigned int)difficulty)) {
		char err_json[160];
		snprintf(err_json, sizeof(err_json),
		         "{\"ok\":false,\"rayId\":\"%s\",\"reason\":\"bad-pow\"}", ray_id);
		return resp_set_str(resp, 403, "application/json", err_json) == 0 ? 1 : -1;
	}

	char cval[224], set_cookie[384], ok_json[128];
	int64_t exp_ms = (now_s + FRACITAL_CLEARANCE_TTL_SEC) * 1000LL;
	if (fracital_sign_clearance(st->fw_secret, ray_id, exp_ms, ua, cval, sizeof(cval)) != 0) return -1;
	snprintf(set_cookie, sizeof(set_cookie),
	         "Set-Cookie: __estrogen_fw=%s; Path=/; Max-Age=%d; HttpOnly; SameSite=Lax%s",
	         cval, FRACITAL_CLEARANCE_TTL_SEC, st->fw_secure_cookie ? "; Secure" : "");
	int jn = snprintf(ok_json, sizeof(ok_json), "{\"ok\":true,\"rayId\":\"%s\"}", ray_id);
	resp_add_header(resp, set_cookie);
	return resp_set_bytes(resp, 200, "application/json", ok_json, (size_t)jn) == 0 ? 1 : -1;
}

static int handle_firewall_dev_confirm(const fracital_state *st, const hw_app_http_req *req,
                                       hw_app_http_resp *resp) {
	resp_add_header(resp, "Cache-Control: no-store");
	if (st->is_production || !st->fw_dev_gate) {
		return resp_set_str(resp, 403, "application/json",
		                    "{\"ok\":false,\"reason\":\"dev-gate-disabled\"}") == 0 ? 1 : -1;
	}
	if (!req->body || req->body_len == 0 || req->body_len > 2048) {
		return resp_set_str(resp, 403, "application/json",
		                    "{\"ok\":false,\"reason\":\"invalid-body\"}") == 0 ? 1 : -1;
	}
	char *body = (char *)malloc(req->body_len + 1);
	if (!body) return -1;
	memcpy(body, req->body, req->body_len);
	body[req->body_len] = '\0';
	bool confirmed = false;
	bool has_conf = (json_get_bool(body, "confirmed", &confirmed) == 0);
	char choice[32] = {0};
	bool has_choice = (json_get_string(body, "choice", choice, sizeof(choice)) == 0);
	free(body);

	bool valid_choice = has_choice &&
	                    (strcasecmp(choice, "israel") == 0 || strcasecmp(choice, "ukraine") == 0);
	bool accepted = has_choice ? (valid_choice && (!has_conf || confirmed)) : (has_conf && confirmed);
	if (!accepted) {
		return resp_set_str(resp, 403, "application/json",
		                    "{\"ok\":false,\"reason\":\"not-confirmed\"}") == 0 ? 1 : -1;
	}

	char ray_id[17];
	if (random_hex(8, ray_id) != 0) return -1;
	const char *ua = req_header(req, "user-agent");
	char cval[224], set_cookie[384], ray_hdr[64], ok_json[96];
	int64_t exp_ms = (current_wall_sec(st) + FRACITAL_CLEARANCE_TTL_SEC) * 1000LL;
	if (fracital_sign_clearance(st->fw_secret, ray_id, exp_ms, ua, cval, sizeof(cval)) != 0) return -1;
	snprintf(set_cookie, sizeof(set_cookie),
	         "Set-Cookie: __estrogen_fw=%s; Path=/; Max-Age=%d; HttpOnly; SameSite=Lax%s",
	         cval, FRACITAL_CLEARANCE_TTL_SEC, st->fw_secure_cookie ? "; Secure" : "");
	snprintf(ray_hdr, sizeof(ray_hdr), "X-Ray-ID: %s", ray_id);
	int jn = snprintf(ok_json, sizeof(ok_json), "{\"ok\":true,\"rayId\":\"%s\"}", ray_id);
	resp_add_header(resp, ray_hdr);
	resp_add_header(resp, set_cookie);
	return resp_set_bytes(resp, 200, "application/json", ok_json, (size_t)jn) == 0 ? 1 : -1;
}

static int serve_firewall_gate(const fracital_state *st, const hw_app_http_req *req,
                               hw_app_http_resp *resp) {
	char ray_id[17];
	if (random_hex(8, ray_id) != 0) return -1;
	char ray_hdr[64];
	snprintf(ray_hdr, sizeof(ray_hdr), "X-Ray-ID: %s", ray_id);
	resp_add_header(resp, "Cache-Control: no-store");
	resp_add_header(resp, ray_hdr);

	const char *ua = req_header(req, "user-agent");
	const char *accept = req_header(req, "accept");
	const char *accept_lang = req_header(req, "accept-language");
	const char *sec_mode = req_header(req, "sec-fetch-mode");
	const char *sec_dest = req_header(req, "sec-fetch-dest");

	bool dev_active = (st->fw_dev_gate && !st->is_production);
	bool missing_browser_hdrs = (accept && strcmp(accept, "*/*") == 0 &&
	                             (!accept_lang || !*accept_lang) &&
	                             (!sec_mode || !*sec_mode) &&
	                             (!sec_dest || !*sec_dest));
	if (!dev_active && (fracital_is_bot_ua(ua) || missing_browser_hdrs)) {
		char blocked[768];
		int n = snprintf(blocked, sizeof(blocked),
		                 "<!doctype html><html lang=\"en-US\"><head><title>Access denied</title>"
		                 "<meta charset=\"utf-8\" /><meta name=\"robots\" content=\"noindex,nofollow\" />"
		                 "<style>*{box-sizing:border-box;margin:0;padding:0}body{background:#000;color:#d9d9d9;font-family:system-ui,-apple-system,sans-serif;display:flex;flex-direction:column;min-height:100vh;justify-content:space-between}.m{margin:8rem auto;padding:0 1.5rem;max-width:60rem;width:100%%}h1{color:#fff;font-size:2rem;font-weight:500;margin-bottom:.75rem}</style>"
		                 "</head><body><main class=\"m\"><h1>Access denied</h1><p>Automated requests are not permitted.</p></main>"
		                 "<footer>Ray ID: %s</footer></body></html>", ray_id);
		return resp_set_bytes_head_aware(req, resp, 403, "text/html; charset=utf-8",
		                                 blocked, (size_t)n) == 0 ? 1 : -1;
	}

	const char *raw_host = req_effective_host(req);
	char site_name[256];
	if (fracital_ad_hostname(raw_host, site_name, sizeof(site_name)) != 0) {
		snprintf(site_name, sizeof(site_name), "fracit.al");
	}
	const char *icon_url = resolve_site_icon_url(st, raw_host);

	if (dev_active) {
		char dev_html[1280];
		int n = snprintf(dev_html, sizeof(dev_html),
		                 "<!doctype html><html lang=\"en-US\"><head><title>Dev verification</title>"
		                 "<meta charset=\"utf-8\" /><link rel=\"icon\" href=\"%s\" />"
		                 "<style>body{background:#111;color:#eee;font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0}.card{padding:24px;border:1px solid #333;border-radius:12px;text-align:center}.cb-container,.option{display:inline-block;padding:10px 18px;margin:8px;border:1px solid #555;border-radius:8px;cursor:pointer}</style>"
		                 "</head><body><div class=\"card\"><h2>%s</h2>"
		                 "<div class=\"cb-container\">Verify</div>"
		                 "<div class=\"option\" data-traitor=\"0\">Continue</div>"
		                 "<!-- ray:%s --></div>"
		                 "<script>document.querySelectorAll('.option[data-traitor]').forEach(function(el){el.addEventListener('click',function(){"
		                 "fetch('/__estrogen_fw/dev-confirm',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({confirmed:true})})"
		                 ".then(function(r){if(r.ok)location.reload();});});});</script></body></html>",
		                 icon_url, site_name, ray_id);
		return resp_set_bytes_head_aware(req, resp, 403, "text/html; charset=utf-8",
		                                 dev_html, (size_t)n) == 0 ? 1 : -1;
	}

	char nonce[17], ch_msg[256], sig[65];
	if (random_hex(8, nonce) != 0) return -1;
	int64_t issued_ms = current_wall_sec(st) * 1000LL;
	int64_t expires_ms = issued_ms + (int64_t)FRACITAL_CHALLENGE_TTL_SEC * 1000LL;
	snprintf(ch_msg, sizeof(ch_msg), "ch:%s:%s:%u:%lld:%lld",
	         ray_id, nonce, st->fw_difficulty, (long long)issued_ms, (long long)expires_ms);
	if (hmac_sha256_hex(st->fw_secret, ch_msg, sig) != 0) return -1;

	static const char EFW_WIDGET_CSS[] =
		".efw-widget{position:relative;display:inline-block}.efw-box{background-color:var(--efw-box-bg, #232323);border:1px solid var(--efw-box-border, #797979);border-radius:0;box-sizing:border-box;display:flex;width:300px;height:65px;user-select:none;padding:10px 15px;gap:7px;justify-content:space-between;align-items:center;color:var(--efw-box-fg, #ffffff);font-family:system-ui,-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,Helvetica Neue,Arial,Noto Sans,sans-serif;font-size:14px;font-weight:400;font-style:normal}"
		".efw-theme-light .efw-box,.efw-box.efw-theme-light{--efw-box-bg: #fafafa;--efw-box-border: #e0e0e0;--efw-box-fg: #232323;--efw-cb-bg: #ffffff;--efw-cb-border: #6d6d6d;--efw-brand-muted: #555555}"
		".efw-theme-dark .efw-box,.efw-box.efw-theme-dark{--efw-box-bg: #232323;--efw-box-border: #797979;--efw-box-fg: #ffffff;--efw-cb-bg: #232323;--efw-cb-border: #999999;--efw-brand-muted: #d9d9d9}"
		".efw-box .efw-cb-container{align-items:center;display:none;gap:12px}.efw-box[data-status=idle] .efw-status-idle,.efw-box[data-status=verifying] .efw-status-verifying,.efw-box[data-status=success] .efw-status-success,.efw-box[data-status=failed] .efw-status-failed{display:flex}"
		".efw-box .efw-cb-c{align-items:center;cursor:pointer;display:flex;text-align:left}.efw-box .efw-cb-lb{display:grid;place-items:center;cursor:pointer}.efw-box .efw-cb-lb input{cursor:pointer;grid-area:1/1;height:24px;margin:0;opacity:0;width:24px;z-index:2}"
		".efw-box .efw-cb-lb .efw-cb-i{animation:efw-scale-up-center .4s cubic-bezier(.55,.085,.68,.53) both;background:var(--efw-cb-bg, #1c1c1c);border:2px solid var(--efw-cb-border, #8a8a8a);border-radius:3px;box-sizing:border-box;grid-area:1/1;height:24px;position:relative;transition:all .1s ease-in;width:24px;z-index:1}"
		".efw-box .efw-cb-lb input:active~.efw-cb-i,.efw-box .efw-cb-lb input:focus~.efw-cb-i{border:2px solid #c44d0e}.efw-box .efw-cb-lb input:checked~.efw-cb-i{background-color:#fff;border-radius:5px;opacity:1;transform:rotate(0) scale(1)}"
		".efw-box .efw-cb-lb .efw-cb-i:after{border-radius:5px;content:\"\";position:absolute}.efw-box .efw-cb-lb input:checked~.efw-cb-i:after{border:solid #c44d0e;border-radius:0;border-width:0 4px 4px 0;height:12px;left:5px;top:0;transform:rotate(45deg) scale(1);width:6px}"
		".efw-box .efw-cb-lb .efw-cb-lb-t{grid-column:2;margin-left:10px;white-space:nowrap}.efw-box .efw-verifying-text,.efw-box .efw-success-text,.efw-box .efw-fail-text{white-space:nowrap}"
		".efw-box .efw-spinner-i{animation:efw-spin 5s linear infinite;display:flex;height:30px;width:30px}.efw-box .efw-circle{stroke-width:3px;stroke-linecap:round;stroke:#038127;stroke-dasharray:0,100,0;stroke-dashoffset:200;stroke-miterlimit:1;stroke-linejoin:round}"
		".efw-box .efw-success-i,.efw-box .efw-fail-i{border-radius:50%;display:flex;height:30px;width:30px;stroke-width:1px;fill:#f8f8f8;stroke:#f8f8f8;stroke-miterlimit:10}"
		".efw-box .efw-success-i{animation:efw-scale-up-center .3s cubic-bezier(.55,.085,.68,.53) both;stroke-width:6px;box-shadow:inset 0 0 #038127}.efw-box .efw-success-circle{fill:#038127;stroke:#038127}"
		".efw-box .efw-p1{fill:none;stroke:#fff;stroke-dasharray:242;stroke-dashoffset:242;animation:efw-stroke .4s cubic-bezier(.65,0,.45,1) forwards;animation-delay:.25s}.efw-box .efw-success-text{animation:efw-fade-in .8s forwards;opacity:0}"
		".efw-box .efw-fail-i{animation:efw-scale-up-center .6s cubic-bezier(.55,.085,.68,.53) both,efw-fillfail .4s ease-in-out .2s forwards;box-shadow:inset 0 0 #de1303}.efw-box .efw-failure-circle{fill:#de1303;stroke:#de1303}.efw-box .efw-failure-cross{fill:#fff;stroke:none;animation:efw-fade-in .2s ease-out .3s backwards}"
		".efw-box .efw-branding{display:inline-flex;flex-direction:column;align-items:flex-end;gap:2px;flex-shrink:0}.efw-box .efw-brand-row{display:inline-flex;align-items:center;gap:4px}.efw-box .efw-brand-icon{width:32px;height:32px;display:block}"
		".efw-box .efw-brand-name{font-size:9px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--efw-box-fg, #ffffff);line-height:1}.efw-box .efw-brand-links{font-size:9px;color:var(--efw-brand-muted, #d9d9d9);display:inline-flex;gap:4px;line-height:1.1}.efw-box .efw-brand-links a{color:inherit;text-decoration:underline}"
		"@keyframes efw-spin{to{transform:rotate(1turn)}}@keyframes efw-stroke{to{stroke-dashoffset:0}}@keyframes efw-scale-up-center{0%{transform:scale(.01)}to{transform:scale(1)}}@keyframes efw-fade-in{0%{opacity:0}to{opacity:1}}@keyframes efw-fillfail{to{box-shadow:inset 0 30px #de1303}}";
	static const char EFW_PAGE_CSS[] =
		"*{box-sizing:border-box;margin:0;padding:0}html{line-height:1.15;-webkit-text-size-adjust:100%;color:#313131;font-family:system-ui,-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,Helvetica Neue,Arial,Noto Sans,sans-serif,\"Apple Color Emoji\",\"Segoe UI Emoji\",Segoe UI Symbol,\"Noto Color Emoji\"}body{display:flex;flex-direction:column;height:100vh;min-height:100vh}"
		".efw-page{flex:1;min-height:100vh;display:flex;flex-direction:column;justify-content:space-between;background-color:#000;color:#d9d9d9}.efw-page.efw-theme-light{background-color:#fff;color:#313131}"
		"@media (prefers-color-scheme: light){.efw-page.efw-theme-auto{background-color:#fff;color:#313131}.efw-page.efw-theme-auto .efw-box{--efw-box-bg: #fafafa;--efw-box-border: #e0e0e0;--efw-box-fg: #232323;--efw-cb-bg: #ffffff;--efw-cb-border: #6d6d6d;--efw-brand-muted: #555555}.efw-page.efw-theme-auto .efw-site-title,.efw-page.efw-theme-auto .efw-heading{color:#313131}.efw-page.efw-theme-auto .efw-footer{border-top-color:#d9d9d9;color:#313131}}"
		".efw-main-wrapper{flex:1}.efw-main{margin:8rem auto;padding:0 1.5rem;max-width:60rem}@media (width <= 720px){.efw-main{margin-top:4rem}}.efw-header{display:flex;align-items:center;gap:.75rem;margin-bottom:1rem}.efw-site-icon{width:2rem;height:2rem;flex-shrink:0;border-radius:4px;color:#fff}.efw-page.efw-theme-light .efw-site-icon{color:#313131}"
		".efw-site-title{margin:0;font-size:2.5rem;font-weight:500;line-height:1.2;color:#fff}.efw-page.efw-theme-light .efw-site-title{color:#313131}.efw-heading{margin:0 0 1rem;font-size:1.5rem;font-weight:500;line-height:1.3;color:#fff}.efw-page.efw-theme-light .efw-heading{color:#313131}"
		".efw-message{margin:0 0 2.25rem;font-size:1rem;line-height:1.5;max-width:52rem;color:#d9d9d9}.efw-page.efw-theme-light .efw-message{color:#313131}.efw-footer-wrap{width:100%;max-width:60rem;margin:0 auto;padding:0 1.5rem 1.75rem}.efw-footer{padding-top:1.25rem;border-top:1px solid #d9d9d9;text-align:center;font-size:.78rem;line-height:1.8;color:#d9d9d9}.efw-page.efw-theme-light .efw-footer{border-top-color:#d9d9d9;color:#313131}"
		".efw-footer-sep{margin:0 .4rem;font-weight:700}.efw-footer a{color:#4da3ff;text-decoration:underline}.efw-page.efw-theme-light .efw-footer a{color:#0051c3}"
		"#challenge-error-text{background-image:url(data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIzMiIgaGVpZ2h0PSIzMiIgZmlsbD0ibm9uZSI+PHBhdGggZmlsbD0iI0IyMEYwMyIgZD0iTTE2IDNhMTMgMTMgMCAxIDAgMTMgMTNBMTMuMDE1IDEzLjAxNSAwIDAgMCAxNiAzbTAgMjRhMTEgMTEgMCAxIDEgMTEtMTEgMTEuMDEgMTEuMDEgMCAwIDEtMTEgMTEiLz48cGF0aCBmaWxsPSIjQjIwRjAzIiBkPSJNMTcuMDM4IDE4LjYxNUgxNC44N0wxNC41NjMgOS41aDIuNzgzem0tMS4wODQgMS40MjdxLjY2IDAgMS4wNTcuMzg4LjQwNy4zODkuNDA3Ljk5NCAwIC41OTYtLjQwNy45ODQtLjM5Ny4zOS0xLjA1Ny4zODktLjY1IDAtMS4wNTYtLjM4OS0uMzk4LS4zODktLjM5OC0uOTg0IDAtLjU5Ny4zOTgtLjk4NS40MDYtLjM5NyAxLjA1Ni0uMzk3Ii8+PC9zdmc+);background-repeat:no-repeat;background-size:contain;padding-left:34px;display:inline-block;line-height:32px}";
	static const char EFW_BRAND_SVG[] =
		"<svg class=\"efw-brand-icon\" xmlns=\"http://www.w3.org/2000/svg\" width=\"32\" height=\"32\" viewBox=\"0 0 32 32.000001\" aria-hidden=\"true\">"
		"<g transform=\"translate(0,-1020.3622)\">"
		"<ellipse fill=\"#384e54\" cx=\"-907.35657\" cy=\"479.90009\" rx=\"3.5793996\" ry=\"3.8207953\" transform=\"matrix(-0.49169095,-0.87076978,-0.87076978,0.49169095,0,0)\" />"
		"<ellipse transform=\"matrix(0.49169095,-0.87076978,0.87076978,0.49169095,0,0)\" ry=\"3.8207953\" rx=\"3.5793996\" cy=\"507.8461\" cx=\"-891.57654\" fill=\"#384e54\" />"
		"<path fill=\"#384e54\" d=\"m 16.091693,1021.3642 c -1.105749,0.01 -2.210341,0.049 -3.31609,0.09 C 6.8422558,1021.6738 2,1026.3942 2,1032.3622 c 0,2.9786 0,13 0,20 l 28,0 c 0,-8 0,-16 0,-20 0,-5.9683 -4.667345,-10.4912 -10.59023,-10.908 -1.10575,-0.078 -2.212328,-0.099 -3.318077,-0.09 z\" />"
		"<path d=\"m 4.6078867,1025.0462 c 0.459564,0.2595 1.818262,1.2013 1.980983,1.648 0.183401,0.5035 0.159385,1.0657 -0.114614,1.551 -0.346627,0.6138 -1.005341,0.9487 -1.696421,0.9365 -0.339886,-0.01 -1.720283,-0.6372 -2.042561,-0.8192 -0.97754,-0.5519 -1.350795,-1.7418 -0.833686,-2.6576 0.517109,-0.9158 1.728749,-1.2107 2.706299,-0.6587 z\" fill=\"#76e1fe\" />"
		"<rect fill=\"#000000\" width=\"3.0866659\" height=\"3.5313663\" x=\"14.406213\" y=\"1035.6842\" ry=\"0.62426329\" />"
		"<path fill=\"#76e1fe\" d=\"m 16,1023.3622 c -9,0 -12,3.7153 -12,9 l 0,20 24,0 c -0.04889,-7.3562 0,-18 0,-20 0,-5.2848 -3,-9 -12,-9 z\" />"
		"<path fill=\"#76e1fe\" d=\"m 27.074073,1025.0462 c -0.45957,0.2595 -1.818257,1.2013 -1.980979,1.648 -0.183401,0.5035 -0.159384,1.0657 0.114614,1.551 0.346627,0.6138 1.005335,0.9487 1.696415,0.9365 0.33988,-0.01 1.72029,-0.6372 2.04256,-0.8192 0.97754,-0.5519 1.35079,-1.7418 0.83369,-2.6576 -0.51711,-0.9158 -1.72876,-1.2107 -2.7063,-0.6587 z\" />"
		"<circle fill=\"#ffffff\" cx=\"21.175734\" cy=\"1030.3542\" r=\"4.6537542\" />"
		"<circle r=\"4.8316345\" cy=\"1030.3542\" cx=\"10.339486\" fill=\"#ffffff\" />"
		"<rect fill=\"#000000\" width=\"3.6673687\" height=\"4.1063409\" x=\"14.115863\" y=\"1035.9174\" ry=\"0.72590536\" />"
		"<rect ry=\"0.72590536\" y=\"1035.2253\" x=\"14.115863\" height=\"4.1063409\" width=\"3.6673687\" fill=\"#fffcfb\" />"
		"<path fill=\"#000000\" d=\"m 19.999735,1036.5289 c 0,0.838 -0.871228,1.2682 -2.144766,1.1659 -0.02366,0 -0.04795,-0.6004 -0.254147,-0.5832 -0.503669,0.042 -1.095902,-0.02 -1.685964,-0.02 -0.612939,0 -1.206342,0.1826 -1.68549,0.017 -0.110233,-0.038 -0.178298,0.5838 -0.261532,0.5816 -1.243685,-0.033 -2.078803,-0.3383 -2.078803,-1.1618 0,-1.2118 1.815635,-2.1941 4.055351,-2.1941 2.239704,0 4.055351,0.9823 4.055351,2.1941 z\" />"
		"<path d=\"m 19.977414,1035.7004 c 0,0.5685 -0.433659,0.8554 -1.138091,1.0001 -0.291933,0.06 -0.630371,0.096 -1.003719,0.1166 -0.56405,0.032 -1.207782,0.031 -1.89122,0.031 -0.672834,0 -1.307182,0 -1.864904,-0.029 -0.306268,-0.017 -0.589429,-0.043 -0.843164,-0.084 -0.813833,-0.1318 -1.324962,-0.417 -1.324962,-1.0344 0,-1.1601 1.805642,-2.1006 4.03303,-2.1006 2.227377,0 4.03303,0.9405 4.03303,2.1006 z\" fill=\"#c38c74\" />"
		"<ellipse cy=\"1033.8501\" cx=\"15.944382\" fill=\"#23201f\" rx=\"2.0801733\" ry=\"1.343747\" />"
		"<circle fill=\"#171311\" cx=\"12.414201\" cy=\"1030.3542\" r=\"1.9630634\" />"
		"<circle r=\"1.9630634\" cy=\"1030.3542\" cx=\"23.110121\" fill=\"#171311\" />"
		"<path d=\"m 5.0055377,1027.2727 c -1.170435,-1.0835 -2.026973,-0.7721 -2.044172,-0.7463\" fill=\"none\" stroke=\"#384e54\" stroke-width=\"0.39730874\" stroke-linecap=\"round\" />"
		"<path fill=\"none\" stroke=\"#384e54\" stroke-width=\"0.39730874\" stroke-linecap=\"round\" d=\"m 4.3852457,1026.9152 c -1.158557,0.036 -1.346704,0.6303 -1.33881,0.6523\" />"
		"<path fill=\"none\" stroke=\"#384e54\" stroke-width=\"0.39730874\" stroke-linecap=\"round\" d=\"m 26.630533,1027.1724 c 1.17043,-1.0835 2.02697,-0.7721 2.04417,-0.7463\" />"
		"<path d=\"m 27.321773,1026.673 c 1.15856,0.036 1.3467,0.6302 1.3388,0.6522\" fill=\"none\" stroke=\"#384e54\" stroke-width=\"0.39730874\" stroke-linecap=\"round\" />"
		"</g></svg>";
	static const char EFW_WIDGET_MARKUP[] =
		"<div class=\"efw-widget efw-theme-dark\">"
		"<div class=\"efw-box efw-theme-dark\" data-status=\"verifying\" tabindex=\"-1\">"
		"<div class=\"efw-cb-container efw-status-idle\">"
		"<div class=\"efw-cb-c\" role=\"group\" aria-label=\"Verify you are human\">"
		"<label class=\"efw-cb-lb\"><input type=\"checkbox\" class=\"efw-checkbox\" /><span class=\"efw-cb-i\"></span><span class=\"efw-cb-lb-t\">Verify you are human</span></label>"
		"</div></div>"
		"<div class=\"efw-cb-container efw-status-verifying\" role=\"status\" aria-live=\"polite\">"
		"<div class=\"efw-spinner-container\">"
		"<svg class=\"efw-spinner-i\" viewBox=\"0 0 30 30\" fill=\"none\" xmlns=\"http://www.w3.org/2000/svg\" aria-hidden=\"true\">"
		"<line x1=\"15\" x2=\"15\" y1=\"1.5\" y2=\"5.5\" class=\"efw-circle\"></line>"
		"<line x1=\"24.5459\" x2=\"24.5459\" y1=\"5.45405\" y2=\"10.45405\" transform=\"rotate(45 24.5459 5.45405)\" class=\"efw-circle\"></line>"
		"<line x1=\"28.5\" x2=\"28.5\" y1=\"15\" y2=\"20\" transform=\"rotate(90 28.5 15)\" class=\"efw-circle\"></line>"
		"<line x1=\"24.5459\" x2=\"24.5459\" y1=\"24.546\" y2=\"29.546\" transform=\"rotate(135 24.5459 24.546)\" class=\"efw-circle\"></line>"
		"<line x1=\"15\" x2=\"15\" y1=\"28.5\" y2=\"33.5\" transform=\"rotate(180 15 28.5)\" class=\"efw-circle\"></line>"
		"<line x1=\"5.4541\" x2=\"5.4541\" y1=\"24.5459\" y2=\"29.5459\" transform=\"rotate(-135 5.4541 24.5459)\" class=\"efw-circle\"></line>"
		"<line x1=\"1.5\" x2=\"1.5\" y1=\"15\" y2=\"20\" transform=\"rotate(-90 1.5 15)\" class=\"efw-circle\"></line>"
		"<line x1=\"5.45408\" x2=\"5.45408\" y1=\"5.45404\" y2=\"10.45404\" transform=\"rotate(-45 5.45408 5.45404)\" class=\"efw-circle\"></line>"
		"</svg></div>"
		"<div class=\"efw-verifying-msg\"><span class=\"efw-verifying-text\">Verifying...</span></div>"
		"</div>"
		"<div class=\"efw-cb-container efw-status-success\" role=\"status\" aria-live=\"polite\">"
		"<svg class=\"efw-success-i\" viewBox=\"0 0 52 52\" aria-hidden=\"true\">"
		"<circle class=\"efw-success-circle\" cx=\"26\" cy=\"26\" r=\"25\"></circle>"
		"<path class=\"efw-p1\" d=\"m13,26l9.37,9l17.63,-18\"></path>"
		"</svg><span class=\"efw-success-text\">Success!</span>"
		"</div>"
		"<div class=\"efw-cb-container efw-status-failed\" role=\"alert\">"
		"<svg class=\"efw-fail-i\" viewBox=\"0 0 30 30\" aria-hidden=\"true\">"
		"<circle class=\"efw-failure-circle\" cx=\"15\" cy=\"15\" r=\"15\"></circle>"
		"<path class=\"efw-failure-cross\" d=\"M15.9288 16.2308H13.4273L13.073 7H16.2832L15.9288 16.2308ZM14.6781 19.1636C15.1853 19.1636 15.5918 19.3129 15.8976 19.6117C16.2103 19.9105 16.3666 20.2927 16.3666 20.7583C16.3666 21.2169 16.2103 21.5956 15.8976 21.8944C15.5918 22.1932 15.1853 22.3425 14.6781 22.3425C14.1778 22.3425 13.7713 22.1932 13.4586 21.8944C13.1529 21.5956 13 21.2169 13 20.7583C13 20.2997 13.1529 19.921 13.4586 19.6222C13.7713 19.3164 14.1778 19.1636 14.6781 19.1636Z\"></path>"
		"</svg><div class=\"efw-failure-msg\"><span class=\"efw-fail-text\">Verification failed</span></div>"
		"</div>"
		"<div class=\"efw-branding\">";
	static const char EFW_CLIENT_JS[] =
		"var CH=CFG.challenge;"
		"var box=document.querySelector('.efw-box');"
		"var cb=document.querySelector('.efw-checkbox');"
		"var mountedAt=Date.now(),moves=0,busy=false;"
		"document.addEventListener('pointermove',function(){if(moves<1000)moves++;},{passive:true});"
		"document.addEventListener('mousemove',function(){if(moves<1000)moves++;},{passive:true});"
		"var K=new Uint32Array([0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2]);"
		"var W=new Uint32Array(64),enc=new TextEncoder();"
		"function sha256(str){var d=enc.encode(str),l=d.length,bl=l*8,pl=((l+9+63)>>6)<<6,b=new Uint8Array(pl);b.set(d,0);b[l]=0x80;var v=new DataView(b.buffer);v.setUint32(pl-8,Math.floor(bl/4294967296),false);v.setUint32(pl-4,bl>>>0,false);"
		"var h0=0x6a09e667,h1=0xbb67ae85,h2=0x3c6ef372,h3=0xa54ff53a,h4=0x510e527f,h5=0x9b05688c,h6=0x1f83d9ab,h7=0x5be0cd19;"
		"for(var o=0;o<pl;o+=64){for(var i=0;i<16;i++)W[i]=v.getUint32(o+i*4,false);for(var i=16;i<64;i++){var x=W[i-15],y=W[i-2];W[i]=(W[i-16]+(((x>>>7)|(x<<25))^((x>>>18)|(x<<14))^(x>>>3))+W[i-7]+(((y>>>17)|(y<<15))^((y>>>19)|(y<<13))^(y>>>10)))>>>0;}"
		"var a=h0,b0=h1,c=h2,d0=h3,e=h4,f=h5,g=h6,h=h7;for(var i=0;i<64;i++){var S1=((e>>>6)|(e<<26))^((e>>>11)|(e<<21))^((e>>>25)|(e<<7)),t1=(h+S1+((e&f)^(~e&g))+K[i]+W[i])>>>0,S0=((a>>>2)|(a<<30))^((a>>>13)|(a<<19))^((a>>>22)|(a<<10)),t2=(S0+((a&b0)^(a&c)^(b0&c)))>>>0;h=g;g=f;f=e;e=(d0+t1)>>>0;d0=c;c=b0;b0=a;a=(t1+t2)>>>0;}"
		"h0=(h0+a)>>>0;h1=(h1+b0)>>>0;h2=(h2+c)>>>0;h3=(h3+d0)>>>0;h4=(h4+e)>>>0;h5=(h5+f)>>>0;h6=(h6+g)>>>0;h7=(h7+h)>>>0;}"
		"var out=new Uint8Array(32),ov=new DataView(out.buffer);ov.setUint32(0,h0,false);ov.setUint32(4,h1,false);ov.setUint32(8,h2,false);ov.setUint32(12,h3,false);ov.setUint32(16,h4,false);ov.setUint32(20,h5,false);ov.setUint32(24,h6,false);ov.setUint32(28,h7,false);return out;}"
		"function lz(b){var n=0;for(var i=0;i<b.length;i++){if(b[i]===0){n+=8;continue;}n+=Math.clz32(b[i])-24;break;}return n;}"
		"function detect(ix){var score=0,hard=false,ua=String(navigator.userAgent||'');"
		"if(navigator.webdriver){score+=100;hard=true;}"
		"try{if(Object.prototype.hasOwnProperty.call(navigator,'webdriver')){score+=90;hard=true;}}catch(_){}"
		"var ag=['__playwright__binding__','__pwInitScripts','__puppeteer_evaluation_script__','callPhantom','_phantom','phantom','__nightmare','_selenium','domAutomation','domAutomationController','__webdriver_evaluate'];"
		"for(var i=0;i<ag.length;i++){if(window[ag[i]]!==undefined||document[ag[i]]!==undefined){score+=100;hard=true;break;}}"
		"if(/HeadlessChrome|PhantomJS|Playwright|Puppeteer|Selenium|curl\\/|Wget\\/|python-requests/i.test(ua)){score+=100;hard=true;}"
		"if(window.outerWidth===0&&window.outerHeight===0&&window.innerWidth>0)score+=45;"
		"if(screen.width===0||screen.height===0||screen.colorDepth===0)score+=50;"
		"if(!Array.isArray(navigator.languages)||navigator.languages.length===0)score+=35;"
		"if(typeof navigator.hardwareConcurrency==='number'&&navigator.hardwareConcurrency===0)score+=35;"
		"if(/Chrome\\/\\d+/.test(ua)&&!/CriOS|EdgiOS|FxiOS|Android|Mobile/i.test(ua)&&typeof window.chrome==='undefined')score+=35;"
		"if(ix){if(!ix.trusted){score+=100;hard=true;}if(ix.elapsedMs<60)score+=40;if(!ix.keyboard&&ix.pointerMoves===0&&ix.clientX===0&&ix.clientY===0)score+=45;}"
		"return {verdict:hard||score>=80?'bot':score>=35?'suspect':'human',score:score,hard:hard};}"
		"function solve(cbDone){var c=0,pre=CH.rayId+':'+CH.nonce+':',t0=Date.now();"
		"function step(){for(var i=0;i<2048;i++,c++){if(lz(sha256(pre+c))>=CH.difficulty){cbDone(c,Date.now()-t0);return;}if(c>2000000){cbDone(-1,Date.now()-t0);return;}}setTimeout(step,0);}step();}"
		"function setStatus(s){if(box)box.setAttribute('data-status',s);}"
		"function run(ix){if(busy)return;busy=true;setStatus('verifying');var t0=Date.now(),det=detect(ix);"
		"if(det.verdict==='bot'){setTimeout(function(){setStatus('failed');busy=false;},Math.max(0,600-(Date.now()-t0)));return;}"
		"if(CFG.mode==='managed'&&!ix&&det.verdict==='suspect'){setTimeout(function(){if(cb)cb.checked=false;setStatus('idle');busy=false;},Math.max(0,600-(Date.now()-t0)));return;}"
		"solve(function(counter,elapsed){if(counter<0){setStatus('failed');busy=false;return;}"
		"fetch(CFG.verifyPath,{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},"
		"body:JSON.stringify({rayId:CH.rayId,nonce:CH.nonce,counter:counter,difficulty:CH.difficulty,"
		"issuedAt:CH.issuedAt,expiresAt:CH.expiresAt,signature:CH.signature,"
		"verdict:det.verdict,score:det.score,elapsedMs:elapsed,trusted:ix?ix.trusted:true})})"
		".then(function(r){var w=Math.max(0,600-(Date.now()-t0));setTimeout(function(){if(r.ok){setStatus('success');setTimeout(function(){location.reload();},650);}else{setStatus('failed');busy=false;}},w);})"
		".catch(function(){setStatus('failed');busy=false;});});}"
		"if(cb){cb.addEventListener('click',function(e){if(box.getAttribute('data-status')!=='idle'||busy){e.preventDefault();return;}"
		"run({trusted:Boolean(e.isTrusted),elapsedMs:Date.now()-mountedAt,pointerMoves:moves,keyboard:e.detail===0&&e.clientX===0&&e.clientY===0&&e.isTrusted===true,clientX:e.clientX||0,clientY:e.clientY||0});});}"
		"if(CFG.mode==='managed')run();})();</script></body></html>";

	strbuf sb;
	sb_init(&sb, 16384);
	sb_appendf(&sb,
		"<!doctype html><html lang=\"en-US\"><head><title>Just a moment...</title>"
		"<meta http-equiv=\"Content-Type\" content=\"text/html; charset=UTF-8\" />"
		"<meta http-equiv=\"X-UA-Compatible\" content=\"IE=Edge\" />"
		"<meta name=\"robots\" content=\"noindex,nofollow\" />"
		"<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\" />"
		"<meta http-equiv=\"refresh\" content=\"360\" />"
		"<link rel=\"icon\" href=\"%s\" /><style>",
		icon_url);
	sb_append(&sb, EFW_WIDGET_CSS);
	sb_append(&sb, "\n");
	sb_append(&sb, EFW_PAGE_CSS);
	sb_appendf(&sb,
		"</style></head><body>"
		"<div class=\"efw-page efw-theme-dark\">"
		"<div class=\"efw-main-wrapper\" role=\"main\"><div class=\"efw-main\">"
		"<div class=\"efw-header\"><img class=\"efw-site-icon\" src=\"%s\" alt=\"\" width=\"32\" height=\"32\" onerror=\"this.style.display='none'\" />"
		"<h1 class=\"efw-site-title\">%s</h1></div>"
		"<h2 class=\"efw-heading\">Performing security verification</h2>"
		"<p class=\"efw-message\">This website uses a security service to protect against malicious bots. This page is displayed while the website verifies you are not a bot.</p>"
		"<div class=\"efw-widget-slot\" data-ray=\"%s\" data-nonce=\"%s\" data-diff=\"%u\" data-iat=\"%lld\" data-exp=\"%lld\" data-sig=\"%s\">",
		icon_url, site_name,
		ray_id, nonce, st->fw_difficulty, (long long)issued_ms, (long long)expires_ms, sig);
	sb_append(&sb, EFW_WIDGET_MARKUP);
	sb_append(&sb, EFW_BRAND_SVG);
	sb_appendf(&sb,
		"</div></div></div></div>"
		"<noscript><div class=\"efw-heading\" style=\"margin-top:1.5rem\"><span id=\"challenge-error-text\">Enable JavaScript and cookies to continue</span></div></noscript>"
		"</div></div>"
		"<div class=\"efw-footer-wrap\"><footer class=\"efw-footer\">"
		"<div>Ray ID: <span class=\"efw-ray\">%s</span></div>"
		"<div>Performance and Security by <span>Estrogen</span></div>"
		"</footer></div></div>"
		"<script>(function(){var CFG={challenge:{rayId:\"%s\",nonce:\"%s\",difficulty:%u,issuedAt:%lld,expiresAt:%lld,signature:\"%s\"},verifyPath:\"/__estrogen_fw/verify\",mode:\"managed\"};",
		ray_id,
		ray_id, nonce, st->fw_difficulty, (long long)issued_ms, (long long)expires_ms, sig);
	sb_append(&sb, EFW_CLIENT_JS);
	if (sb.oom) {
		sb_free(&sb);
		return -1;
	}
	int rc = resp_set_bytes_head_aware(req, resp, 403, "text/html; charset=utf-8", sb.data, sb.len);
	sb_free(&sb);
	return rc == 0 ? 1 : -1;
}

/* ---- /api/v/ & /api/extensions/filters handlers -------------------------------------------- */

static int handle_ads_config(const fracital_state *st, const hw_app_http_req *req,
                             hw_app_http_resp *resp) {
	resp_add_header(resp, "Cache-Control: no-store");
	char ip[64] = {0};
	bool has_ip = (fracital_client_real_ip(req_header(req, "x-real-ip"),
	                                       req_header(req, "x-forwarded-for"),
	                                       req_header(req, "cf-connecting-ip"),
	                                       req_header(req, "true-client-ip"),
	                                       req->client_ip, ip, sizeof(ip)) == 0);
	const char *raw_host = req_effective_host(req);
	const char *proto = request_is_https(req, true) ? "https" : "http";
	char frame_origin[320] = {0};
	bool has_fo = (fracital_resolve_ad_frame_origin(st->ad_frame_origin_env, raw_host,
	                                                proto, frame_origin, sizeof(frame_origin)) == 0);

	strbuf sb;
	sb_init(&sb, 256);
	sb_append(&sb, "{\"rewarded\":");
	if (st->rewarded_ad_unit[0]) sb_append_json_str(&sb, st->rewarded_ad_unit);
	else sb_append(&sb, "null");
	sb_append(&sb, ",\"ip\":");
	if (has_ip) sb_append_json_str(&sb, ip);
	else sb_append(&sb, "null");
	sb_append(&sb, ",\"adHost\":\"fracit.al\",\"frameOrigin\":");
	if (has_fo) sb_append_json_str(&sb, frame_origin);
	else sb_append(&sb, "null");
	sb_appendf(&sb, ",\"proxyFallback\":%s}", st->ad_proxy_fallback ? "true" : "false");
	if (sb.oom) {
		sb_free(&sb);
		return -1;
	}
	int rc = respond_api_json(req, resp, st->fw_secure_cookie, 200, sb.data, sb.len);
	sb_free(&sb);
	return rc;
}

static int handle_sponsor_cards(const fracital_state *st, const hw_app_http_req *req,
                                hw_app_http_resp *resp) {
	resp_add_header(resp, "Cache-Control: public, max-age=300");
	const char *json = st->sponsor_cards_json ? st->sponsor_cards_json : "{\"cards\":[]}";
	size_t jlen = st->sponsor_cards_json ? st->sponsor_cards_json_len : 12;
	return respond_api_json(req, resp, st->fw_secure_cookie, 200, json, jlen);
}

static int handle_sponsor_img(fracital_state *st, const hw_app_http_req *req,
                              hw_app_http_resp *resp, const char *id) {
	if (!is_valid_card_id(id)) {
		resp_add_header(resp, "Cache-Control: no-store");
		return resp_set_bytes(resp, 404, NULL, NULL, 0) == 0 ? 1 : -1;
	}
	const char *src_url = NULL;
	for (size_t i = 0; i < st->sponsor_card_count; i++) {
		if (strcmp(st->sponsor_cards[i].id, id) == 0 && st->sponsor_cards[i].source_image[0]) {
			src_url = st->sponsor_cards[i].source_image;
			break;
		}
	}
	if (!src_url) {
		resp_add_header(resp, "Cache-Control: no-store");
		return resp_set_bytes(resp, 404, NULL, NULL, 0) == 0 ? 1 : -1;
	}

	int64_t now = current_wall_sec(st);
	pthread_mutex_lock(&st->img_cache_mu);
	for (size_t i = 0; i < FRACITAL_IMG_CACHE_MAX; i++) {
		if (st->img_cache[i].buf && strcmp(st->img_cache[i].id, id) == 0 &&
		    (now - st->img_cache[i].at_sec) < FRACITAL_IMG_CACHE_TTL_SEC) {
			resp_add_header(resp, "Cache-Control: public, max-age=600");
			int rc = resp_set_bytes_head_aware(req, resp, 200, st->img_cache[i].ct,
			                                   st->img_cache[i].buf, st->img_cache[i].len);
			pthread_mutex_unlock(&st->img_cache_mu);
			return rc == 0 ? 1 : -1;
		}
	}
	pthread_mutex_unlock(&st->img_cache_mu);

	https_result hr;
	if (https_get(src_url, "image/*,*/*;q=0.8", 5, FRACITAL_IMG_MAX_BYTES, &hr) != 0) {
		resp_add_header(resp, "Cache-Control: no-store");
		return resp_set_bytes(resp, 502, NULL, NULL, 0) == 0 ? 1 : -1;
	}
	char *semi = strchr(hr.content_type, ';');
	if (semi) *semi = '\0';
	if (hr.status != 200 || strncasecmp(hr.content_type, "image/", 6) != 0 ||
	    strcasecmp(hr.content_type, "image/svg+xml") == 0 ||
	    hr.body_len == 0 || hr.body_len > FRACITAL_IMG_MAX_BYTES) {
		free(hr.body);
		resp_add_header(resp, "Cache-Control: no-store");
		return resp_set_bytes(resp, 404, NULL, NULL, 0) == 0 ? 1 : -1;
	}

	pthread_mutex_lock(&st->img_cache_mu);
	size_t victim = 0;
	int64_t oldest = INT64_MAX;
	for (size_t i = 0; i < FRACITAL_IMG_CACHE_MAX; i++) {
		if (!st->img_cache[i].buf || strcmp(st->img_cache[i].id, id) == 0) {
			victim = i;
			break;
		}
		if (st->img_cache[i].at_sec < oldest) {
			oldest = st->img_cache[i].at_sec;
			victim = i;
		}
	}
	free(st->img_cache[victim].buf);
	st->img_cache[victim].buf = (uint8_t *)malloc(hr.body_len);
	if (st->img_cache[victim].buf) {
		memcpy(st->img_cache[victim].buf, hr.body, hr.body_len);
		st->img_cache[victim].len = hr.body_len;
		snprintf(st->img_cache[victim].id, sizeof(st->img_cache[victim].id), "%s", id);
		snprintf(st->img_cache[victim].ct, sizeof(st->img_cache[victim].ct), "%s", hr.content_type);
		st->img_cache[victim].at_sec = now;
	}
	pthread_mutex_unlock(&st->img_cache_mu);

	resp_add_header(resp, "Cache-Control: public, max-age=600");
	int rc = resp_set_bytes_head_aware(req, resp, 200, hr.content_type, hr.body, hr.body_len);
	free(hr.body);
	return rc == 0 ? 1 : -1;
}

static int fetch_or_get_filter_list(fracital_state *st, size_t idx,
                                    char **text_out, size_t *text_len_out, char ver_out[17]) {
	int64_t now = current_wall_sec(st);
	pthread_mutex_lock(&st->filter_mu);
	cached_filter_list *held = &st->filter_cache[idx];
	if (held->text && (now - held->fetched_at) < FRACITAL_FILTER_TTL_SEC) {
		if (text_out) {
			*text_out = (char *)malloc(held->text_len + 1);
			if (*text_out) {
				memcpy(*text_out, held->text, held->text_len + 1);
				if (text_len_out) *text_len_out = held->text_len;
			}
		}
		memcpy(ver_out, held->version, 17);
		pthread_mutex_unlock(&st->filter_mu);
		return (text_out && !*text_out) ? -1 : 0;
	}
	pthread_mutex_unlock(&st->filter_mu);

	const filter_list_def *def = &k_filter_lists[idx];
	strbuf combined;
	sb_init(&combined, 65536);
	bool ok = true;
	for (size_t i = 0; i < def->url_count; i++) {
		https_result hr;
		if (https_get(def->urls[i], "text/plain", 30, FRACITAL_FILTER_MAX_BYTES, &hr) != 0 ||
		    hr.status < 200 || hr.status >= 300) {
			free(hr.body);
			ok = false;
			break;
		}
		if (i > 0) sb_append_n(&combined, "\n", 1);
		sb_append_n(&combined, (const char *)hr.body, hr.body_len);
		free(hr.body);
		if (combined.oom || combined.len > FRACITAL_FILTER_MAX_BYTES) {
			ok = false;
			break;
		}
	}

	if (ok && combined.len >= 100 && combined.len <= FRACITAL_FILTER_MAX_BYTES) {
		char full_hex[65];
		if (sha256_hex(combined.data, combined.len, full_hex) == 0) {
			pthread_mutex_lock(&st->filter_mu);
			free(st->filter_cache[idx].text);
			st->filter_cache[idx].text = combined.data;
			st->filter_cache[idx].text_len = combined.len;
			memcpy(st->filter_cache[idx].version, full_hex, 16);
			st->filter_cache[idx].version[16] = '\0';
			st->filter_cache[idx].fetched_at = now;
			memcpy(ver_out, st->filter_cache[idx].version, 17);
			if (text_out) {
				*text_out = (char *)malloc(combined.len + 1);
				if (*text_out) {
					memcpy(*text_out, combined.data, combined.len + 1);
					if (text_len_out) *text_len_out = combined.len;
				}
			}
			pthread_mutex_unlock(&st->filter_mu);
			return (text_out && !*text_out) ? -1 : 0;
		}
	}
	sb_free(&combined);

	/* Fall back to stale cached copy if upstream refresh failed */
	pthread_mutex_lock(&st->filter_mu);
	if (st->filter_cache[idx].text) {
		memcpy(ver_out, st->filter_cache[idx].version, 17);
		if (text_out) {
			*text_out = (char *)malloc(st->filter_cache[idx].text_len + 1);
			if (*text_out) {
				memcpy(*text_out, st->filter_cache[idx].text, st->filter_cache[idx].text_len + 1);
				if (text_len_out) *text_len_out = st->filter_cache[idx].text_len;
			}
		}
		pthread_mutex_unlock(&st->filter_mu);
		return (text_out && !*text_out) ? -1 : 0;
	}
	pthread_mutex_unlock(&st->filter_mu);
	return -1;
}

static int handle_filters_index(fracital_state *st, const hw_app_http_req *req,
                                hw_app_http_resp *resp) {
	strbuf sb;
	sb_init(&sb, 256);
	sb_append(&sb, "{\"lists\":[");
	for (size_t i = 0; i < 4; i++) {
		if (i > 0) sb_append_n(&sb, ",", 1);
		char ver[17] = {0};
		int ok = fetch_or_get_filter_list(st, i, NULL, NULL, ver);
		sb_append(&sb, "{\"id\":");
		sb_append_json_str(&sb, k_filter_lists[i].id);
		sb_append(&sb, ",\"version\":");
		if (ok == 0) sb_append_json_str(&sb, ver);
		else sb_append(&sb, "null");
		sb_append_n(&sb, "}", 1);
	}
	sb_append(&sb, "]}");
	if (sb.oom) {
		sb_free(&sb);
		return -1;
	}
	int rc = respond_api_json(req, resp, st->fw_secure_cookie, 200, sb.data, sb.len);
	sb_free(&sb);
	return rc;
}

static int handle_filters_item(fracital_state *st, const hw_app_http_req *req,
                               hw_app_http_resp *resp, const char *id) {
	size_t idx = 4;
	for (size_t i = 0; i < 4; i++) {
		if (strcmp(k_filter_lists[i].id, id) == 0) {
			idx = i;
			break;
		}
	}
	if (idx == 4) {
		static const char nf[] = "{\"error\":\"unknown list\"}";
		return respond_api_json(req, resp, st->fw_secure_cookie, 404, nf, sizeof(nf) - 1);
	}
	char *text = NULL;
	size_t text_len = 0;
	char ver[17] = {0};
	if (fetch_or_get_filter_list(st, idx, &text, &text_len, ver) != 0 || !text) {
		free(text);
		static const char unavail[] = "{\"error\":\"list unavailable\"}";
		return respond_api_json(req, resp, st->fw_secure_cookie, 502, unavail, sizeof(unavail) - 1);
	}
	strbuf sb;
	sb_init(&sb, text_len + 128);
	sb_append(&sb, "{\"id\":");
	sb_append_json_str(&sb, id);
	sb_append(&sb, ",\"version\":");
	sb_append_json_str(&sb, ver);
	sb_append(&sb, ",\"text\":");
	sb_append_json_str(&sb, text);
	sb_append_n(&sb, "}", 1);
	free(text);
	if (sb.oom) {
		sb_free(&sb);
		return -1;
	}
	int rc = respond_api_json(req, resp, st->fw_secure_cookie, 200, sb.data, sb.len);
	sb_free(&sb);
	return rc;
}

/* ---- Cloak & static asset handlers ----------------------------------------------------------- */

static bool is_app_asset_prefix(const char *p) {
	return strncmp(p, "/vendor/", 8) == 0 ||
	       strncmp(p, "/libs/", 6) == 0 ||
	       strncmp(p, "/themes/", 8) == 0 ||
	       strncmp(p, "/api/", 5) == 0 ||
	       strncmp(p, "/pipe/", 6) == 0 ||
	       strncmp(p, "/_/", 3) == 0 ||
	       strcmp(p, "/sw.js") == 0;
}

static int handle_decoy_request(const fracital_state *st, const decoy_site *decoy,
                                const hw_app_http_req *req, hw_app_http_resp *resp) {
	const char *path = req->path ? req->path : "/";

	/* 1. Per-domain uncloak loader (or legacy /8f3c1a.js) - served from hot cache */
	if (strcmp(path, decoy->loader_path) == 0 || strcmp(path, "/8f3c1a.js") == 0) {
		if (!decoy->loader_js_full) return 0;
		resp_add_header(resp, "Cache-Control: no-store");
		resp_add_header(resp, "CDN-Cache-Control: no-store");
		return resp_set_bytes_head_aware(req, resp, 200, "text/javascript; charset=utf-8",
		                                 decoy->loader_js_full, decoy->loader_js_full_len) == 0 ? 1 : -1;
	}

	/* 2. Per-domain app shell (or legacy /1.html) - served from hot cache + wcs cookie */
	if (strcmp(path, decoy->app_path) == 0 || strcmp(path, "/1.html") == 0) {
		if (!decoy->app_shell_html) return 0;
		uint8_t seed[32];
		ensure_seed_cookie(req, resp, st->fw_secure_cookie, seed);
		OPENSSL_cleanse(seed, sizeof(seed));
		resp_add_header(resp, "Cache-Control: no-store");
		return resp_set_bytes_head_aware(req, resp, 200, "text/html; charset=utf-8",
		                                 decoy->app_shell_html, decoy->app_shell_html_len) == 0 ? 1 : -1;
	}

	/* 3. Per-domain SVG embed decoy entry (/assets/e<8hex>.html) - served from hot cache */
	if (strcmp(path, decoy->embed_path) == 0) {
		if (!decoy->embed_html_injected) return 0;
		resp_add_header(resp, "Cache-Control: no-cache");
		return resp_set_bytes_head_aware(req, resp, 200, "text/html; charset=utf-8",
		                                 decoy->embed_html_injected, decoy->embed_html_injected_len) == 0 ? 1 : -1;
	}

	/* 4. Decoy root `/` or `/index.html` - served from hot cache with zero disk I/O */
	if ((strcmp(path, "/") == 0 || strcmp(path, "/index.html") == 0) && decoy->index_html_injected) {
		resp_add_header(resp, "Cache-Control: no-cache");
		return resp_set_bytes_head_aware(req, resp, 200, "text/html; charset=utf-8",
		                                 decoy->index_html_injected, decoy->index_html_injected_len) == 0 ? 1 : -1;
	}

	/* 5. Skip disk probes for app-owned prefixes */
	if (is_app_asset_prefix(path)) return 0;

	/* 6. Reject traversal attempts explicitly with 400 */
	if (has_traversal_pattern(path)) {
		resp_add_header(resp, "Cache-Control: no-store");
		return resp_set_bytes(resp, 400, "text/plain; charset=utf-8", "Bad Request", 11) == 0 ? 1 : -1;
	}

	char resolved[PATH_MAX];
	if (!resolve_decoy_file(decoy->root_real, path, resolved)) return 0;

	size_t flen = 0;
	char *file_data = read_file_bounded(resolved, &flen);
	if (!file_data) return 0;

	const char *mime = mime_for_path(resolved);
	if (strncmp(mime, "text/html", 9) == 0) {
		size_t step1_len = 0;
		char *step1 = fracital_inject_uncloak_script(file_data, flen, decoy->host, &step1_len);
		free(file_data);
		if (!step1) return -1;
		size_t step2_len = 0;
		char *step2 = fracital_inject_ad_tag(step1, step1_len, decoy->host, &step2_len);
		free(step1);
		if (!step2) return -1;
		resp_add_header(resp, "Cache-Control: no-cache");
		int rc = resp_set_bytes_head_aware(req, resp, 200, mime, step2, step2_len);
		free(step2);
		return rc == 0 ? 1 : -1;
	}

	resp_add_header(resp, "Cache-Control: public, max-age=3600");
	int rc = resp_set_bytes_head_aware(req, resp, 200, mime, file_data, flen);
	free(file_data);
	return rc == 0 ? 1 : -1;
}

/* Match ^/assets/(?:lib/)?[A-Za-z0-9_-]{6,12}\.[a-z0-9]+$ */
static bool is_stamped_asset_path(const char *p) {
	if (strncmp(p, "/assets/", 8) != 0) return false;
	const char *s = p + 8;
	if (strncmp(s, "lib/", 4) == 0) s += 4;
	if (strchr(s, '/')) return false;
	const char *dot = strchr(s, '.');
	if (!dot || strchr(dot + 1, '.')) return false;
	size_t stem = (size_t)(dot - s);
	if (stem < 6 || stem > 12) return false;
	for (size_t i = 0; i < stem; i++) {
		unsigned char c = (unsigned char)s[i];
		if (!isalnum(c) && c != '_' && c != '-') return false;
	}
	const char *ext = dot + 1;
	if (!*ext) return false;
	for (; *ext; ext++) {
		unsigned char c = (unsigned char)*ext;
		if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9'))) return false;
	}
	return true;
}

/* Match ^/vendor/(?:(?:rt|s3|pv)/)?[^/]+\.[0-9a-f]{8}\.[a-z0-9]+$ */
static bool is_stamped_vendor_path(const char *p) {
	if (strncmp(p, "/vendor/", 8) != 0) return false;
	const char *s = p + 8;
	if (strncmp(s, "rt/", 3) == 0 || strncmp(s, "s3/", 3) == 0 || strncmp(s, "pv/", 3) == 0) {
		s += 3;
	}
	if (strchr(s, '/')) return false;
	const char *last_dot = strrchr(s, '.');
	if (!last_dot || last_dot == s || !last_dot[1]) return false;
	for (const char *ext = last_dot + 1; *ext; ext++) {
		unsigned char c = (unsigned char)*ext;
		if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9'))) return false;
	}
	if ((size_t)(last_dot - s) < 10) return false;
	const char *stamp = last_dot - 8;
	if (stamp[-1] != '.' || stamp - 1 == s) return false;
	for (int i = 0; i < 8; i++) {
		unsigned char c = (unsigned char)stamp[i];
		if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
	}
	return true;
}

static bool is_dist_static_candidate(const char *p) {
	size_t len = strlen(p);
	return strncmp(p, "/assets/", 8) == 0 ||
	       strncmp(p, "/vendor/", 8) == 0 ||
	       strncmp(p, "/libs/", 6) == 0 ||
	       strncmp(p, "/themes/", 8) == 0 ||
	       strcmp(p, "/sw.js") == 0 ||
	       strcmp(p, "/ads.txt") == 0 ||
	       strcmp(p, "/robots.txt") == 0 ||
	       strcmp(p, "/favicon.ico") == 0 ||
	       strcmp(p, "/icon.svg") == 0 ||
	       (len > 4 && strcasecmp(p + len - 4, ".svg") == 0);
}

static int handle_dist_static(const fracital_state *st, const hw_app_http_req *req,
                              hw_app_http_resp *resp) {
	const char *path = req->path;
	if (!st->dist_real[0] || !is_dist_static_candidate(path)) return 0;
	if (strcmp(req->method, "GET") != 0 && strcmp(req->method, "HEAD") != 0) return 0;

	if (strncmp(path, "/vendor/rt/", 11) == 0) {
		resp_add_header(resp, "Origin-Agent-Cluster: ?1");
	}
	if (has_traversal_pattern(path)) {
		resp_add_header(resp, "Cache-Control: no-store");
		return resp_set_bytes(resp, 400, "text/plain; charset=utf-8", "Bad Request", 11) == 0 ? 1 : -1;
	}

	char resolved[PATH_MAX];
	if (!safe_resolve_under(st->dist_real, path, resolved)) {
		/* Missing build-stamped or dist-owned asset: 404 with Cache-Control: no-store */
		if (strncmp(path, "/assets/", 8) == 0 ||
		    strncmp(path, "/vendor/", 8) == 0 ||
		    strncmp(path, "/libs/", 6) == 0 ||
		    strcmp(path, "/sw.js") == 0) {
			resp_add_header(resp, "Cache-Control: no-store");
			return resp_set_bytes_head_aware(req, resp, 404, "text/plain; charset=utf-8", "Not Found", 9) == 0 ? 1 : -1;
		}
		return 0;
	}

	size_t flen = 0;
	char *data = read_file_bounded(resolved, &flen);
	if (!data) return 0;

	size_t plen = strlen(path);
	if (is_stamped_asset_path(path) || is_stamped_vendor_path(path)) {
		resp_add_header(resp, "Cache-Control: public, max-age=31536000, immutable");
	} else if (strncmp(path, "/assets/", 8) == 0) {
		resp_add_header(resp, "Cache-Control: no-store");
	} else if (strncmp(path, "/vendor/", 8) == 0 || strncmp(path, "/libs/", 6) == 0 ||
	           strcmp(path, "/sw.js") == 0 || (plen > 4 && strcasecmp(path + plen - 4, ".svg") == 0)) {
		resp_add_header(resp, "Cache-Control: public, max-age=300, must-revalidate");
	}

	int rc = resp_set_bytes_head_aware(req, resp, 200, mime_for_path(resolved), data, flen);
	free(data);
	return rc == 0 ? 1 : -1;
}

/* ---- hw_app_module lifecycle ----------------------------------------------------------------- */

static void resolve_default_cloaks_dir(char out[PATH_MAX]) {
	const char *env_dir = getenv("CLOAKS_DIR");
	if (!env_dir || !*env_dir) env_dir = getenv("CLOAK_DIR");
	if (env_dir && *env_dir) {
		if (env_dir[0] == '~' && (env_dir[1] == '/' || env_dir[1] == '\0')) {
			const char *home = getenv("HOME");
			if (home && *home) {
				snprintf(out, PATH_MAX, "%s%s", home, env_dir + 1);
				return;
			}
		}
		snprintf(out, PATH_MAX, "%s", env_dir);
		return;
	}
	const char *home = getenv("HOME");
	if (home && *home) {
		char cand[PATH_MAX];
		struct stat sb;
		if (snprintf(cand, sizeof(cand), "%s/src/cloaks-fracital", home) < (int)sizeof(cand) &&
		    stat(cand, &sb) == 0 && S_ISDIR(sb.st_mode)) {
			snprintf(out, PATH_MAX, "%s", cand);
			return;
		}
	}
	struct stat sb;
	if (stat("../cloaks-fracital", &sb) == 0 && S_ISDIR(sb.st_mode)) {
		snprintf(out, PATH_MAX, "../cloaks-fracital");
	}
}

static void *fracital_init(const hw_app_host_ctx *host, char *err, size_t err_cap) {
	fracital_state *st = (fracital_state *)calloc(1, sizeof(*st));
	if (!st) {
		if (err && err_cap) snprintf(err, err_cap, "out of memory");
		return NULL;
	}
	pthread_rwlock_init(&st->rwlock, NULL);
	pthread_mutex_init(&st->nonce_mu, NULL);
	pthread_mutex_init(&st->img_cache_mu, NULL);
	pthread_mutex_init(&st->filter_mu, NULL);

	if (host) {
		st->wall_sec = host->wall_sec;
		st->clock_ud = host->clock_ud;
	}

	const char *node_env = getenv("NODE_ENV");
	st->is_production = (node_env && strcmp(node_env, "production") == 0);

	const char *dist_env = (host && host->arg && host->arg[0]) ? host->arg : getenv("FRACITAL_DIST_DIR");
	snprintf(st->dist_dir, sizeof(st->dist_dir), "%s", dist_env && dist_env[0] ? dist_env : "./dist");

	resolve_default_cloaks_dir(st->cloaks_dir);

	const char *sec_env = getenv("ESTROGEN_FIREWALL_SECRET");
	if (!sec_env || strlen(sec_env) < 16) sec_env = getenv("FIREWALL_SECRET");
	if (sec_env && strlen(sec_env) >= 16 && strlen(sec_env) < sizeof(st->fw_secret)) {
		snprintf(st->fw_secret, sizeof(st->fw_secret), "%s", sec_env);
	} else {
		if (random_hex(32, st->fw_secret) != 0) {
			pthread_rwlock_destroy(&st->rwlock);
			pthread_mutex_destroy(&st->nonce_mu);
			pthread_mutex_destroy(&st->img_cache_mu);
			pthread_mutex_destroy(&st->filter_mu);
			free(st);
			if (err && err_cap) snprintf(err, err_cap, "RAND_bytes failed");
			return NULL;
		}
	}

	st->fw_difficulty = FRACITAL_DEFAULT_DIFFICULTY;
	const char *sec_cookie = getenv("FIREWALL_SECURE_COOKIE");
	st->fw_secure_cookie = !(sec_cookie && strcmp(sec_cookie, "0") == 0);
	const char *dev_gate = getenv("ESTROGEN_FIREWALL_DEV_GATE");
	st->fw_dev_gate = (!st->is_production && dev_gate && strcmp(dev_gate, "1") == 0);

	const char *dh_env = getenv("CLOAK_DIRECT_HOSTS");
	char dh_buf[1024];
	snprintf(dh_buf, sizeof(dh_buf), "%s",
	         dh_env && dh_env[0] ? dh_env : "fracit.al,fracital.xyz,fracital.dev,fractial.dev");
	char *save = NULL;
	char *tok = strtok_r(dh_buf, ",", &save);
	while (tok && st->direct_host_count < FRACITAL_MAX_DIRECT_HOSTS) {
		char norm[256];
		if (fracital_ad_hostname(tok, norm, sizeof(norm)) == 0) {
			snprintf(st->direct_hosts[st->direct_host_count++], 256, "%s", norm);
		}
		tok = strtok_r(NULL, ",", &save);
	}

	load_assets_and_decoys(st);
	return st;
}

static int fracital_on_http_locked(fracital_state *st, const hw_app_http_req *req,
                                   hw_app_http_resp *resp) {
	const char *method = req->method;
	const char *path = req->path;

	/* 1. /health (un-gated, no-store) */
	if (strcmp(path, "/health") == 0 &&
	    (strcmp(method, "GET") == 0 || strcmp(method, "HEAD") == 0)) {
		resp_add_header(resp, "Cache-Control: no-store");
		return resp_set_bytes_head_aware(req, resp, 200, "application/json", "{\"ok\":true}", 11) == 0 ? 1 : -1;
	}

	/* 2. /api/ping (CORS *, un-gated, no-store) */
	if (strcmp(path, "/api/ping") == 0 &&
	    (strcmp(method, "GET") == 0 || strcmp(method, "HEAD") == 0 || strcmp(method, "OPTIONS") == 0)) {
		resp_add_header(resp, "Access-Control-Allow-Origin: *");
		resp_add_header(resp, "Access-Control-Allow-Methods: GET, HEAD, OPTIONS");
		resp_add_header(resp, "Cache-Control: no-store");
		if (strcmp(method, "OPTIONS") == 0) {
			return resp_set_bytes(resp, 204, NULL, NULL, 0) == 0 ? 1 : -1;
		}
		return resp_set_bytes_head_aware(req, resp, 200, "application/json", "{\"ok\":true}", 11) == 0 ? 1 : -1;
	}

	/* 3. /api/v/cfg, /api/ads/config, /api/v/cards, /api/v/img/:id, /api/extensions/filters* */
	if (strcmp(method, "GET") == 0 || strcmp(method, "HEAD") == 0) {
		if (strcmp(path, "/api/v/cfg") == 0 || strcmp(path, "/api/ads/config") == 0) {
			return handle_ads_config(st, req, resp);
		}
		if (strcmp(path, "/api/v/cards") == 0) {
			return handle_sponsor_cards(st, req, resp);
		}
		if (strncmp(path, "/api/v/img/", 11) == 0 && path[11] != '\0' && !strchr(path + 11, '/')) {
			return handle_sponsor_img(st, req, resp, path + 11);
		}
		if (strcmp(path, "/api/extensions/filters") == 0) {
			return handle_filters_index(st, req, resp);
		}
		if (strncmp(path, "/api/extensions/filters/", 24) == 0 && path[24] != '\0' && !strchr(path + 24, '/')) {
			return handle_filters_item(st, req, resp, path + 24);
		}
	}

	/* 4. /_/v RevIQ ad frame HTML (un-gated) */
	if (strcmp(path, "/_/v") == 0 &&
	    (strcmp(method, "GET") == 0 || strcmp(method, "HEAD") == 0)) {
		return handle_ad_frame(st, req, resp);
	}

	/* 5. Estrogen firewall POST endpoints */
	if (strcmp(method, "POST") == 0 && strcmp(path, "/__estrogen_fw/verify") == 0) {
		return handle_firewall_verify(st, req, resp);
	}
	if (strcmp(method, "POST") == 0 && strcmp(path, "/__estrogen_fw/dev-confirm") == 0) {
		return handle_firewall_dev_confirm(st, req, resp);
	}

	/* 6. Firewall gate on HTML page routes (with localhost curl health, chatPath, and direct-host crawler SEO bypass) */
	const char *host = req_effective_host(req);
	const decoy_site *decoy = (host && *host) ? find_decoy(st, host) : NULL;
	char seo_host[64] = "";
	bool is_seo_host = (!decoy && host && *host &&
	                    !(strncasecmp(host, "byod.", 5) == 0) &&
	                    fracital_canonical_seo_host(host, seo_host, sizeof(seo_host)) == 0);

	/* 6a. Dynamic per-host /robots.txt (decoys fall through to section 8; never leak Fracital). */
	if (strcmp(path, "/robots.txt") == 0 && !decoy &&
	    (strcmp(method, "GET") == 0 || strcmp(method, "HEAD") == 0)) {
		if (is_seo_host) {
			char rbuf[512];
			int rn = snprintf(rbuf, sizeof(rbuf),
			                  "User-agent: *\n"
			                  "Allow: /\n"
			                  "Disallow: /api/\n"
			                  "Disallow: /pipe/\n"
			                  "Disallow: /wisp/\n"
			                  "Disallow: /_/\n"
			                  "Disallow: /__estrogen_fw/\n"
			                  "Disallow: /browser-auth\n\n"
			                  "Sitemap: https://%s/sitemap.xml\n",
			                  seo_host);
			if (rn <= 0 || (size_t)rn >= sizeof(rbuf)) return -1;
			resp_add_header(resp, "Cache-Control: public, max-age=3600");
			return resp_set_bytes_head_aware(req, resp, 200, "text/plain; charset=utf-8",
			                                 rbuf, (size_t)rn) == 0 ? 1 : -1;
		}
		static const char ROBOTS_DENY[] = "User-agent: *\nDisallow: /\n";
		resp_add_header(resp, "Cache-Control: no-store");
		resp_add_header(resp, "X-Robots-Tag: noindex, nofollow");
		return resp_set_bytes_head_aware(req, resp, 200, "text/plain; charset=utf-8",
		                                 ROBOTS_DENY, sizeof(ROBOTS_DENY) - 1) == 0 ? 1 : -1;
	}

	/* 6b. Verified search/social crawler SSR landing page on direct SEO hosts (never emits WISP_GATE_KEY or wcs). */
	if (is_seo_host &&
	    (strcmp(path, "/") == 0 || strcmp(path, "/index.html") == 0) &&
	    (strcmp(method, "GET") == 0 || strcmp(method, "HEAD") == 0)) {
		const char *ua = req_header(req, "user-agent");
		if (fracital_is_search_crawler_ua(ua)) {
			size_t slen = 0;
			char *seo_html = render_crawler_seo_page(seo_host, &slen);
			if (!seo_html) return -1;
			resp_add_header(resp, "Cache-Control: public, max-age=300");
			resp_add_header(resp, "Vary: User-Agent, Host");
			int rc = resp_set_bytes_head_aware(req, resp, 200, "text/html; charset=utf-8",
			                                   seo_html, slen);
			free(seo_html);
			return rc == 0 ? 1 : -1;
		}
	}

	if (fracital_should_gate_request(method, path) &&
	    !(st->talk_path[0] && strncmp(path, st->talk_path, strlen(st->talk_path)) == 0)) {
		const char *xfh = req_header(req, "x-forwarded-host");
		const char *raw_h = req->host ? req->host : req_header(req, "host");
		const char *ua = req_header(req, "user-agent");
		bool local_curl = (!xfh || !*xfh) && raw_h &&
		                  strncmp(raw_h, "127.0.0.1:", 10) == 0 &&
		                  ua && strncasecmp(ua, "curl/", 5) == 0;
		if (!local_curl) {
			const char *cookie = req_header(req, "cookie");
			if (!fracital_verify_clearance(st->fw_secret, cookie, ua, current_wall_sec(st))) {
				return serve_firewall_gate(st, req, resp);
			}
		}
	}

	/* 7. Legacy /8f3c1a.js loader on any host */
	if (strcmp(path, "/8f3c1a.js") == 0 && st->loader_js &&
	    (strcmp(method, "GET") == 0 || strcmp(method, "HEAD") == 0)) {
		char norm[256];
		if (fracital_ad_hostname(host, norm, sizeof(norm)) != 0) snprintf(norm, sizeof(norm), "fracit.al");
		char app_p[128];
		if (fracital_cloak_paths(norm, NULL, 0, app_p, sizeof(app_p), NULL, 0) == 0) {
			char prefix[200];
			int pn = snprintf(prefix, sizeof(prefix), "var __a0=\"%s\";", app_p);
			if (pn > 0 && (size_t)pn < sizeof(prefix)) {
				size_t tot = (size_t)pn + st->loader_js_len;
				char *buf = (char *)malloc(tot + 1);
				if (!buf) return -1;
				memcpy(buf, prefix, (size_t)pn);
				memcpy(buf + pn, st->loader_js, st->loader_js_len);
				buf[tot] = '\0';
				resp_add_header(resp, "Cache-Control: no-store");
				resp_add_header(resp, "CDN-Cache-Control: no-store");
				int rc = resp_set_bytes_head_aware(req, resp, 200, "text/javascript; charset=utf-8", buf, tot);
				free(buf);
				return rc == 0 ? 1 : -1;
			}
		}
	}

	/* 8. Per-domain decoy cloak routing (decoy hosts never reveal Fracital on plain load) */
	if (decoy) {
		int handled = handle_decoy_request(st, decoy, req, resp);
		if (handled != 0) return handled;

		/* Allow API, Wisp relay, and keyed chat paths to fall through to bot/holywisp. */
		if (strncmp(path, "/api/", 5) == 0 || strcmp(path, "/api") == 0 ||
		    strncmp(path, "/pipe/", 6) == 0 || strncmp(path, "/wisp/", 6) == 0 ||
		    (st->talk_path[0] && strncmp(path, st->talk_path, strlen(st->talk_path)) == 0)) {
			return 0;
		}

		/* Allow app static assets (/assets/, /vendor/, /libs/, /sw.js, etc.) used after Ctrl+E. */
		int decoy_static_rc = handle_dist_static(st, req, resp);
		if (decoy_static_rc != 0) return decoy_static_rc;

		/* Never fall through to direct-host `/` or holyWisp SPA fallback on a decoy host. */
		resp_add_header(resp, "Cache-Control: no-store");
		return resp_set_bytes_head_aware(req, resp, 404, "text/plain; charset=utf-8",
		                                 "Not Found", 9) == 0 ? 1 : -1;
	}

	/* 9. Direct host SPA root `/` & `/index.html` with config + SSR boot + ad tag + wcs cookie */
	if ((strcmp(path, "/") == 0 || strcmp(path, "/index.html") == 0) &&
	    (strcmp(method, "GET") == 0 || strcmp(method, "HEAD") == 0) &&
	    st->index_with_cfg) {
		uint8_t seed[32];
		ensure_seed_cookie(req, resp, st->fw_secure_cookie, seed);
		OPENSSL_cleanse(seed, sizeof(seed));
		resp_add_header(resp, "Cache-Control: no-store");
		resp_add_header(resp, "Vary: Cookie");

		const char *cookie = req_header(req, "cookie");
		char *ssr = NULL;
		size_t ssr_len = 0;
		const char *base_html = st->index_ssr_default ? st->index_ssr_default : st->index_with_cfg;
		size_t base_len = st->index_ssr_default ? st->index_ssr_default_len : st->index_with_cfg_len;
		if (cookie && strstr(cookie, "fr_ui=")) {
			ssr = fracital_inject_ssr_boot(st->index_with_cfg, st->index_with_cfg_len, cookie, &ssr_len);
			if (ssr) {
				base_html = ssr;
				base_len = ssr_len;
			}
		}

		size_t out_len = 0;
		char *html = fracital_inject_ad_tag(base_html, base_len, host ? host : "", &out_len);
		free(ssr);
		if (!html) return -1;
		if (is_seo_host) {
			size_t seo_len = 0;
			char *seo_html = fracital_inject_seo_head(html, out_len, seo_host, &seo_len);
			if (seo_html) {
				free(html);
				html = seo_html;
				out_len = seo_len;
			}
		} else {
			resp_add_header(resp, "X-Robots-Tag: noindex, nofollow");
		}
		int rc = resp_set_bytes_head_aware(req, resp, 200, "text/html; charset=utf-8", html, out_len);
		free(html);
		return rc == 0 ? 1 : -1;
	}

	/* 10. Static dist assets with exact caching & Origin-Agent-Cluster headers */
	int static_rc = handle_dist_static(st, req, resp);
	if (static_rc != 0) return static_rc;

	return 0; /* Pass through to libhw_fracital_bot.so or holyWisp static/Wisp handlers */
}

static int fracital_on_http(void *state, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fracital_state *st = (fracital_state *)state;
	if (!st || !req || !resp || !req->method || !req->path) return 0;
	pthread_rwlock_rdlock(&st->rwlock);
	int rc = fracital_on_http_locked(st, req, resp);
	pthread_rwlock_unlock(&st->rwlock);
	return rc;
}

static int fracital_on_reload(void *state, char *err, size_t err_cap) {
	fracital_state *st = (fracital_state *)state;
	if (!st) return -1;
	(void)err;
	(void)err_cap;
	pthread_rwlock_wrlock(&st->rwlock);
	int rc = load_assets_and_decoys(st);
	pthread_rwlock_unlock(&st->rwlock);
	return rc;
}

static void fracital_destroy(void *state) {
	fracital_state *st = (fracital_state *)state;
	if (!st) return;
	pthread_rwlock_wrlock(&st->rwlock);
	OPENSSL_cleanse(st->fw_secret, sizeof(st->fw_secret));
	free(st->index_html);
	free(st->index_with_cfg);
	free(st->index_ssr_default);
	free(st->loader_js);
	free(st->sponsor_cards_json);
	free_decoy_caches(st);
	pthread_rwlock_unlock(&st->rwlock);

	pthread_mutex_lock(&st->img_cache_mu);
	for (size_t i = 0; i < FRACITAL_IMG_CACHE_MAX; i++) free(st->img_cache[i].buf);
	pthread_mutex_unlock(&st->img_cache_mu);

	pthread_mutex_lock(&st->filter_mu);
	for (size_t i = 0; i < 4; i++) free(st->filter_cache[i].text);
	pthread_mutex_unlock(&st->filter_mu);

	pthread_rwlock_destroy(&st->rwlock);
	pthread_mutex_destroy(&st->nonce_mu);
	pthread_mutex_destroy(&st->img_cache_mu);
	pthread_mutex_destroy(&st->filter_mu);
	free(st);
}

static const hw_app_module FRACITAL_MODULE = {
	.abi_version = HW_APP_ABI_VERSION,
	.name = "fracital",
	.default_mounts = {
		"/health", "/api/ping", "/api/v/", "/api/ads/",
		"/api/extensions/filters", "/_/v", "/__estrogen_fw/", "/"
	},
	.default_mount_count = 8,
	.init = fracital_init,
	.on_http = fracital_on_http,
	.on_ws = NULL,
	.allow_domain = NULL,
	.on_reload = fracital_on_reload,
	.destroy = fracital_destroy,
};

FRACITAL_EXPORT const hw_app_module *hw_app_module_v1(void) {
	return &FRACITAL_MODULE;
}

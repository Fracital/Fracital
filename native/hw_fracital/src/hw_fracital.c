/*
 * hw_fracital.c - Phase 1 C11 holyWisp native app module for Fracital (`use fracital;`).
 *
 * Implements HW_APP_ABI_VERSION 1 (`hw_app_module_v1`):
 *   - GET/HEAD /health (200 {"ok":true}, no-store, un-gated)
 *   - GET/HEAD/OPTIONS /api/ping (CORS *, 204/200, no-store, un-gated)
 *   - GET /_/v (RevIQ ad frame HTML with strict query validation, no-store)
 *   - Estrogen firewall: bot-UA blocking, SHA-256 PoW verification, constant-time
 *     HMAC-SHA256 challenge & __estrogen_fw clearance cookies, opt-in devGate
 *     (strictly disabled when NODE_ENV=production)
 *   - Per-domain decoy cloak routing (SHA-256 derived loader/app/embed paths,
 *     strict realpath containment, CLOAK_DIRECT_HOSTS enforcement, AD_SETUP +
 *     //js.rev.iq/<host> injection, uncloak loader injection, SIGHUP reload)
 */

#define _POSIX_C_SOURCE 200809L
#define _DEFAULT_SOURCE

#include "hw_fracital.h"

#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <limits.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <time.h>

#include <openssl/crypto.h>
#include <openssl/hmac.h>
#include <openssl/rand.h>
#include <openssl/sha.h>

#ifndef PATH_MAX
#define PATH_MAX 4096
#endif

#define FRACITAL_MAX_DECOYS        256
#define FRACITAL_MAX_DIRECT_HOSTS  64
#define FRACITAL_MAX_FILE_BYTES    (16 * 1024 * 1024)
#define FRACITAL_DEFAULT_DIFFICULTY 14U
#define FRACITAL_CLEARANCE_TTL_SEC  (12 * 3600)
#define FRACITAL_CHALLENGE_TTL_SEC  300

static const char AD_SETUP_SCRIPT[] =
	"<script data-ad-setup>(function () {"
	"window.__reviqRewardedGate = true;"
	"window.addEventListener(\"error\", function (e) {"
	"var t = e && e.target;"
	"if (t && t.tagName === \"SCRIPT\" && t.src && t.src.indexOf(\"rev.iq/\") !== -1) window.__frRevFailed = true;"
	"if (t && t.tagName === \"SCRIPT\" && t.src && t.src.indexOf(\"doubleclick.net/tag/js/gpt.js\") !== -1) window.__frGptFailed = true;"
	"}, true);"
	"var add = EventTarget.prototype.addEventListener;"
	"EventTarget.prototype.addEventListener = function (type, fn, opts) {"
	"if (type === \"click\" && this instanceof Element && this.hasAttribute(\"data-google-rewarded\") && this.getAttribute(\"data-av-rewarded\") !== \"true\") return;"
	"return add.call(this, type, fn, opts);"
	"};"
	"var hold = function (e) {"
	"if (!e || e.__held || typeof e.makeRewardedVisible !== \"function\") return;"
	"e.__held = true;"
	"var show = e.makeRewardedVisible;"
	"e.makeRewardedVisible = function () { return true; };"
	"window.__heldRewarded = { slot: e.slot, show: function () { return show.call(this); } };"
	"window.dispatchEvent(new Event(\"rewarded-held\"));"
	"};"
	"var g = (window.googletag = window.googletag || {});"
	"g.cmd = g.cmd || [];"
	"g.cmd.push(function () {"
	"var p = window.googletag.pubads(), on = p.addEventListener, ds = window.googletag.destroySlots;"
	"if (typeof ds === \"function\") {"
	"window.googletag.destroySlots = function (slots) {"
	"var h = window.__heldRewarded;"
	"if (h && (!slots || slots.indexOf(h.slot) !== -1)) { window.__heldRewarded = null; window.dispatchEvent(new Event(\"rewarded-held\")); }"
	"return ds.apply(this, arguments);"
	"};"
	"}"
	"p.addEventListener = function (type, fn) {"
	"if (type === \"rewardedSlotReady\" && typeof fn === \"function\") return on.call(this, type, function (e) { hold(e); return fn.apply(this, arguments); });"
	"return on.apply(this, arguments);"
	"};"
	"on.call(p, \"rewardedSlotReady\", hold);"
	"});"
	"})();</script>";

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

static int hmac_sha256_hex(const char *secret, const char *msg, char out[65]) {
	uint8_t digest[EVP_MAX_MD_SIZE];
	unsigned int dlen = 0;
	if (!HMAC(EVP_sha256(), secret, (int)strlen(secret),
	          (const unsigned char *)msg, strlen(msg), digest, &dlen) ||
	    dlen != SHA256_DIGEST_LENGTH) {
		return -1;
	}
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

static int resp_add_header(hw_app_http_resp *resp, const char *line) {
	if (!resp || !line || resp->extra_header_count >= HW_APP_MAX_HEADERS) return -1;
	/* Reject CRLF injection in response headers. */
	if (strchr(line, '\r') || strchr(line, '\n')) return -1;
	int n = snprintf(resp->extra_headers[resp->extra_header_count], HW_APP_MAX_HDR_LINE, "%s", line);
	if (n < 0 || (size_t)n >= HW_APP_MAX_HDR_LINE) return -1;
	resp->extra_header_count++;
	return 0;
}

static int resp_set_bytes(hw_app_http_resp *resp, int status, const char *ctype,
                          const void *data, size_t len) {
	resp->status = status;
	if (ctype) {
		snprintf(resp->content_type, sizeof(resp->content_type), "%s", ctype);
	}
	free(resp->body);
	resp->body = NULL;
	resp->body_len = 0;
	resp->body_cap = 0;
	if (data && len > 0) {
		resp->body = (uint8_t *)malloc(len + 1);
		if (!resp->body) return -1;
		memcpy(resp->body, data, len);
		resp->body[len] = '\0';
		resp->body_len = len;
		resp->body_cap = len + 1;
	}
	return 0;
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
	if (strcasecmp(dot, ".js") == 0 || strcasecmp(dot, ".mjs") == 0) return "text/javascript; charset=utf-8";
	if (strcasecmp(dot, ".css") == 0) return "text/css; charset=utf-8";
	if (strcasecmp(dot, ".json") == 0) return "application/json; charset=utf-8";
	if (strcasecmp(dot, ".svg") == 0) return "image/svg+xml";
	if (strcasecmp(dot, ".png") == 0) return "image/png";
	if (strcasecmp(dot, ".jpg") == 0 || strcasecmp(dot, ".jpeg") == 0) return "image/jpeg";
	if (strcasecmp(dot, ".gif") == 0) return "image/gif";
	if (strcasecmp(dot, ".webp") == 0) return "image/webp";
	if (strcasecmp(dot, ".ico") == 0) return "image/x-icon";
	if (strcasecmp(dot, ".woff2") == 0) return "font/woff2";
	if (strcasecmp(dot, ".woff") == 0) return "font/woff";
	if (strcasecmp(dot, ".txt") == 0) return "text/plain; charset=utf-8";
	if (strcasecmp(dot, ".xml") == 0) return "application/xml; charset=utf-8";
	if (strcasecmp(dot, ".wasm") == 0) return "application/wasm";
	return "application/octet-stream";
}

/* ---- Hostname validation & cloak endpoint derivation ----------------------------------------- */

int fracital_ad_hostname(const char *raw_host, char *out, size_t out_cap) {
	if (!raw_host || !out || out_cap < 4) return -1;
	/* Reject CRLF or control characters anywhere in the raw header. */
	for (const char *scan = raw_host; *scan; scan++) {
		unsigned char c = (unsigned char)*scan;
		if (c < 0x20 || c >= 0x7f) return -1;
	}
	/* Take first comma-delimited entry, trim whitespace. */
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

	/* Strip trailing dot before or after :port. */
	if (len > 0 && tmp[len - 1] == '.') {
		tmp[--len] = '\0';
	}

	/* Strip trailing :port if all digits. */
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

	/* Strip trailing dot again (handles `example.com.:443`). */
	if (len > 0 && tmp[len - 1] == '.') {
		tmp[--len] = '\0';
	}

	const char *host = tmp;
	if (strncmp(host, "www.", 4) == 0) {
		host += 4;
		len -= 4;
	}
	if (len == 0 || len > 253 || len + 1 > out_cap) return -1;

	/* Validate RFC-1035 DNS labels: >= 2 labels, alphanumeric/hyphen, non-numeric TLD. */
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
		if (*p == '\0') return -1; /* trailing empty label */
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
	if (find_case_substr(hostname, strlen(hostname), "health") ||
	    find_case_substr(hostname, strlen(hostname), "care") ||
	    find_case_substr(hostname, strlen(hostname), "well") ||
	    find_case_substr(hostname, strlen(hostname), "life")) {
		return "analytics";
	}
	if (find_case_substr(hostname, strlen(hostname), "learn") ||
	    find_case_substr(hostname, strlen(hostname), "study") ||
	    find_case_substr(hostname, strlen(hostname), "academy") ||
	    find_case_substr(hostname, strlen(hostname), "college")) {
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

/* ---- HTML injection: AD_SETUP + //js.rev.iq/<host> and uncloak loader ------------------------ */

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

	/* Check if an existing //js.rev.iq/ script tag is present (optionally preceded by <script data-ad-setup>). */
	const char *rev = find_case_substr(html, html_len, "//js.rev.iq/");
	if (rev) {
		const char *script_start = rev;
		while (script_start > html && strncasecmp(script_start, "<script", 7) != 0) script_start--;
		const char *script_end = find_case_substr(rev, html_len - (size_t)(rev - html), "</script>");
		if (strncasecmp(script_start, "<script", 7) == 0 && script_end) {
			script_end += 9; /* past </script> */
			/* Also consume an immediately preceding <script data-ad-setup>...</script>. */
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
	    strcmp(path, "/ads.txt") == 0 || strcmp(path, "/robots.txt") == 0 ||
	    strcmp(path, "/favicon.ico") == 0) return 0;
	/* Keyed Holt chat prefix /<12hex>/_holt/... */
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
	if (!ua || !*ua) return 1;
	size_t len = strlen(ua);
	static const char *const bots[] = {
		"curl/", "wget/", "python-requests", "python-urllib", "go-http-client",
		"scrapy", "httpie", "libwww-perl", "java/", "apache-httpclient",
		"axios/", "node-fetch", "undici", "headlesschrome"
	};
	for (size_t i = 0; i < sizeof(bots) / sizeof(bots[0]); i++) {
		if (find_case_substr(ua, len, bots[i])) return 1;
	}
	return 0;
}

int fracital_sha256_pow_valid(const char *ray_id, const char *nonce,
                              uint64_t counter, unsigned int difficulty) {
	if (!ray_id || !nonce || difficulty > 32) return 0;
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

int fracital_sign_clearance(const char *secret, const char *ray_id,
                            int64_t exp_sec, const char *ua,
                            char *cookie_val_out, size_t out_cap) {
	if (!secret || !ray_id || !cookie_val_out || out_cap < 128) return -1;
	char uah[17];
	if (ua_hash16(ua, uah) != 0) return -1;
	char payload[256];
	int n = snprintf(payload, sizeof(payload), "cl:%s:%lld:%s",
	                 ray_id, (long long)exp_sec, uah);
	if (n < 0 || (size_t)n >= sizeof(payload)) return -1;
	char mac[65];
	if (hmac_sha256_hex(secret, payload, mac) != 0) return -1;
	int w = snprintf(cookie_val_out, out_cap, "%s.%lld.%s.%s",
	                 ray_id, (long long)exp_sec, uah, mac);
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

			/* Parse <rayId>.<exp>.<uaHash>.<mac> */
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
			long long exp_sec = strtoll(exp_str, &endptr, 10);
			if (!endptr || *endptr != '\0' || exp_sec <= now_sec) return 0;

			char expected_uah[17];
			if (ua_hash16(ua, expected_uah) != 0) return 0;
			if (CRYPTO_memcmp(uah, expected_uah, 16) != 0) return 0;

			char payload[256];
			int n = snprintf(payload, sizeof(payload), "cl:%s:%lld:%s", ray_id, exp_sec, uah);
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

/* ---- Minimal JSON field extractors (strict, non-allocating) ---------------------------------- */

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
		if (*p == '\\' && p[1]) p++;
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

/* ---- Query string parser for /_/v ------------------------------------------------------------ */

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

/* ---- Module state ---------------------------------------------------------------------------- */

typedef struct decoy_site {
	char host[256];
	char root_real[PATH_MAX];
	char loader_path[128];
	char app_path[128];
	char embed_path[128];
} decoy_site;

typedef struct fracital_state {
	char dist_dir[PATH_MAX];
	char dist_real[PATH_MAX];
	char cloaks_dir[PATH_MAX];
	char fw_secret[128];
	unsigned int fw_difficulty;
	bool fw_secure_cookie;
	bool fw_dev_gate;
	bool is_production;
	int64_t (*wall_sec)(void *clock_ud);
	void *clock_ud;

	char *index_html;
	size_t index_html_len;
	char *loader_js;
	size_t loader_js_len;

	decoy_site decoys[FRACITAL_MAX_DECOYS];
	size_t decoy_count;

	char direct_hosts[FRACITAL_MAX_DIRECT_HOSTS][256];
	size_t direct_host_count;
} fracital_state;

static int64_t current_wall_sec(const fracital_state *st) {
	if (st && st->wall_sec) return st->wall_sec(st->clock_ud);
	return (int64_t)time(NULL);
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

static int load_assets_and_decoys(fracital_state *st) {
	free(st->index_html);
	st->index_html = NULL;
	st->index_html_len = 0;
	free(st->loader_js);
	st->loader_js = NULL;
	st->loader_js_len = 0;
	st->decoy_count = 0;

	if (st->dist_dir[0]) {
		if (realpath(st->dist_dir, st->dist_real) != NULL) {
			char p[PATH_MAX];
			if (snprintf(p, sizeof(p), "%s/index.html", st->dist_real) < (int)sizeof(p)) {
				st->index_html = read_file_bounded(p, &st->index_html_len);
			}
			if (snprintf(p, sizeof(p), "%s/libs/ld.js", st->dist_real) < (int)sizeof(p)) {
				st->loader_js = read_file_bounded(p, &st->loader_js_len);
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
				if (snprintf(dist_candidate, sizeof(dist_candidate), "%s/%s/dist",
				             st->cloaks_dir, ent->d_name) >= (int)sizeof(dist_candidate)) {
					continue;
				}
				char real_root[PATH_MAX];
				if (!realpath(dist_candidate, real_root)) continue;
				struct stat sb;
				if (stat(real_root, &sb) != 0 || !S_ISDIR(sb.st_mode)) continue;

				decoy_site *slot = &st->decoys[st->decoy_count];
				snprintf(slot->host, sizeof(slot->host), "%s", host);
				snprintf(slot->root_real, sizeof(slot->root_real), "%s", real_root);
				if (fracital_cloak_paths(host,
				                         slot->loader_path, sizeof(slot->loader_path),
				                         slot->app_path, sizeof(slot->app_path),
				                         slot->embed_path, sizeof(slot->embed_path)) == 0) {
					st->decoy_count++;
				}
			}
			closedir(d);
		}
	}
	return 0;
}

static bool safe_resolve_under(const char *root_real, const char *req_path,
                               char out_real[PATH_MAX]) {
	if (!root_real || !*root_real || !req_path || req_path[0] != '/') return false;
	/* Reject null bytes, backslashes, and encoded or raw dot-dot segments before realpath. */
	if (strstr(req_path, "..") || strchr(req_path, '\\') ||
	    find_case_substr(req_path, strlen(req_path), "%2e") ||
	    find_case_substr(req_path, strlen(req_path), "%2f") ||
	    find_case_substr(req_path, strlen(req_path), "%5c")) {
		return false;
	}
	char candidate[PATH_MAX];
	int n = snprintf(candidate, sizeof(candidate), "%s%s", root_real, req_path);
	if (n < 0 || (size_t)n >= sizeof(candidate)) return false;
	if (!realpath(candidate, out_real)) return false;
	size_t rlen = strlen(root_real);
	if (strncmp(out_real, root_real, rlen) != 0) return false;
	if (out_real[rlen] != '\0' && out_real[rlen] != '/') return false;
	return true;
}

/* ---- Route handlers -------------------------------------------------------------------------- */

static int handle_ad_frame(const hw_app_http_req *req, hw_app_http_resp *resp) {
	char host[256];
	const char *raw_host = req->host ? req->host : req_header(req, "host");
	if (fracital_ad_hostname(raw_host ? raw_host : "", host, sizeof(host)) != 0) {
		snprintf(host, sizeof(host), "fracit.al");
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

	char body_slots[1024];
	if (rewarded_only) {
		snprintf(body_slots, sizeof(body_slots),
		         "<button data-av-rewarded=\"true\" aria-hidden=\"true\" tabindex=\"-1\" "
		         "style=\"position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none\"></button>");
	} else if (has_slots) {
		size_t off = 0;
		body_slots[0] = '\0';
		for (size_t i = 0; i < slot_count && off + 80 < sizeof(body_slots); i++) {
			int w = snprintf(body_slots + off, sizeof(body_slots) - off,
			                 "<div data-ad=\"%s\"></div>", slots_list[i]);
			if (w > 0) off += (size_t)w;
		}
	} else if (slot[0]) {
		snprintf(body_slots, sizeof(body_slots), "<div data-ad=\"%s\"></div>", slot);
	} else {
		snprintf(body_slots, sizeof(body_slots), "<div data-ad=\"video\"></div>");
	}

	char html[4096];
	int n = snprintf(
		html, sizeof(html),
		"<!doctype html><html lang=\"en\"><head>"
		"<meta charset=\"utf-8\" />"
		"<meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\" />"
		"<meta name=\"color-scheme\" content=\"dark\" />"
		"<meta name=\"robots\" content=\"noindex, nofollow\" />"
		"<base target=\"_blank\" />"
		"<link rel=\"preconnect\" href=\"https://js.rev.iq\" crossorigin />"
		"<link rel=\"preconnect\" href=\"https://securepubads.g.doubleclick.net\" crossorigin />"
		"<title></title>"
		"<style>html,body{margin:0;padding:0;width:100%%;height:100%%;overflow:%s;color-scheme:dark;background:transparent;color:#e5e5e5;scrollbar-width:none}"
		"#v-wrap{position:relative;width:100%%;%s}</style>"
		"<script>(function(){window.__reviqRewardedGate=true;window.__frAdSlotWatched=true;"
		"window.__frAdMeta={tag:\"%s\",slot:\"%s\",maxW:%d,corner:%s,rewardedOnly:%s};})();</script>"
		"<script src=\"https://js.rev.iq/%s\" async onerror=\"window.__frRevErr&&window.__frRevErr()\"></script>"
		"</head><body><div id=\"v-wrap\">%s</div></body></html>",
		has_slots ? "hidden auto" : "hidden",
		has_slots ? "min-height:100%;display:flex;flex-direction:column;align-items:center;gap:8px"
		          : "height:100%;display:flex;align-items:center;justify-content:center;overflow:hidden",
		tag,
		slot[0] ? slot : (has_slots ? slots_list[0] : ""),
		max_w,
		corner_mode ? "true" : "false",
		rewarded_only ? "true" : "false",
		host,
		body_slots);
	if (n < 0 || (size_t)n >= sizeof(html)) return -1;

	resp_add_header(resp, "Cache-Control: no-store");
	resp_add_header(resp, "X-Robots-Tag: noindex, nofollow");
	return resp_set_bytes(resp, 200, "text/html; charset=utf-8", html, (size_t)n) == 0 ? 1 : -1;
}

static int handle_firewall_verify(const fracital_state *st, const hw_app_http_req *req,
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

	char ray_id[48], nonce[80], sig[80];
	uint64_t difficulty = 0, issued_at = 0, expires_at = 0, counter = 0;
	bool parsed = (json_get_string(body, "rayId", ray_id, sizeof(ray_id)) == 0 &&
	               json_get_string(body, "nonce", nonce, sizeof(nonce)) == 0 &&
	               json_get_string(body, "signature", sig, sizeof(sig)) == 0 &&
	               json_get_u64(body, "difficulty", &difficulty) == 0 &&
	               json_get_u64(body, "issuedAt", &issued_at) == 0 &&
	               json_get_u64(body, "expiresAt", &expires_at) == 0 &&
	               json_get_u64(body, "counter", &counter) == 0);
	free(body);

	if (!parsed || strlen(sig) != 64 || difficulty < st->fw_difficulty || difficulty > 32) {
		return resp_set_str(resp, 403, "application/json",
		                    "{\"ok\":false,\"rayId\":\"\",\"reason\":\"invalid-submission\"}") == 0 ? 1 : -1;
	}

	int64_t now = current_wall_sec(st);
	if ((int64_t)expires_at <= now || (int64_t)issued_at > now + 60) {
		return resp_set_str(resp, 403, "application/json",
		                    "{\"ok\":false,\"rayId\":\"\",\"reason\":\"expired\"}") == 0 ? 1 : -1;
	}

	char ch_msg[256], expected_sig[65];
	int cn = snprintf(ch_msg, sizeof(ch_msg), "ch:%s:%s:%llu:%llu:%llu",
	                  ray_id, nonce, (unsigned long long)difficulty,
	                  (unsigned long long)issued_at, (unsigned long long)expires_at);
	if (cn < 0 || (size_t)cn >= sizeof(ch_msg) ||
	    hmac_sha256_hex(st->fw_secret, ch_msg, expected_sig) != 0 ||
	    CRYPTO_memcmp(sig, expected_sig, 64) != 0) {
		return resp_set_str(resp, 403, "application/json",
		                    "{\"ok\":false,\"rayId\":\"\",\"reason\":\"bad-signature\"}") == 0 ? 1 : -1;
	}

	if (!fracital_sha256_pow_valid(ray_id, nonce, counter, (unsigned int)difficulty)) {
		return resp_set_str(resp, 403, "application/json",
		                    "{\"ok\":false,\"rayId\":\"\",\"reason\":\"bad-pow\"}") == 0 ? 1 : -1;
	}

	char cval[224], set_cookie[384], ray_hdr[80], ok_json[128];
	int64_t exp = now + FRACITAL_CLEARANCE_TTL_SEC;
	if (fracital_sign_clearance(st->fw_secret, ray_id, exp, ua, cval, sizeof(cval)) != 0) return -1;
	snprintf(set_cookie, sizeof(set_cookie),
	         "Set-Cookie: __estrogen_fw=%s; Path=/; HttpOnly; SameSite=Lax; Max-Age=%d%s",
	         cval, FRACITAL_CLEARANCE_TTL_SEC, st->fw_secure_cookie ? "; Secure" : "");
	snprintf(ray_hdr, sizeof(ray_hdr), "X-Ray-ID: %s", ray_id);
	int jn = snprintf(ok_json, sizeof(ok_json), "{\"ok\":true,\"rayId\":\"%s\"}", ray_id);
	resp_add_header(resp, ray_hdr);
	resp_add_header(resp, set_cookie);
	return resp_set_bytes(resp, 200, "application/json", ok_json, (size_t)jn) == 0 ? 1 : -1;
}

static int handle_firewall_dev_confirm(const fracital_state *st, const hw_app_http_req *req,
                                       hw_app_http_resp *resp) {
	resp_add_header(resp, "Cache-Control: no-store");
	/* Strictly disabled in production regardless of env. */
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
	int got = json_get_bool(body, "confirmed", &confirmed);
	free(body);
	if (got != 0 || !confirmed) {
		return resp_set_str(resp, 403, "application/json",
		                    "{\"ok\":false,\"reason\":\"not-confirmed\"}") == 0 ? 1 : -1;
	}

	char ray_id[17];
	if (random_hex(8, ray_id) != 0) return -1;
	const char *ua = req_header(req, "user-agent");
	char cval[224], set_cookie[384], ray_hdr[64], ok_json[96];
	int64_t exp = current_wall_sec(st) + FRACITAL_CLEARANCE_TTL_SEC;
	if (fracital_sign_clearance(st->fw_secret, ray_id, exp, ua, cval, sizeof(cval)) != 0) return -1;
	snprintf(set_cookie, sizeof(set_cookie),
	         "Set-Cookie: __estrogen_fw=%s; Path=/; HttpOnly; SameSite=Lax; Max-Age=%d%s",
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
	if (!(st->fw_dev_gate && !st->is_production) && fracital_is_bot_ua(ua)) {
		char blocked[256];
		int n = snprintf(blocked, sizeof(blocked),
		                 "<!doctype html><html><head><title>Access denied</title></head>"
		                 "<body>Access denied (Ray ID: %s)</body></html>", ray_id);
		return resp_set_bytes(resp, 403, "text/html; charset=utf-8", blocked, (size_t)n) == 0 ? 1 : -1;
	}

	if (st->fw_dev_gate && !st->is_production) {
		char dev_html[512];
		int n = snprintf(dev_html, sizeof(dev_html),
		                 "<!doctype html><html><head><title>Dev verification</title></head>"
		                 "<body><div class=\"cb-container\"></div>"
		                 "<div class=\"option\" data-traitor=\"0\"></div>"
		                 "<!-- ray:%s --></body></html>", ray_id);
		return resp_set_bytes(resp, 403, "text/html; charset=utf-8", dev_html, (size_t)n) == 0 ? 1 : -1;
	}

	char nonce[33], ch_msg[256], sig[65];
	if (random_hex(16, nonce) != 0) return -1;
	int64_t issued = current_wall_sec(st);
	int64_t expires = issued + FRACITAL_CHALLENGE_TTL_SEC;
	snprintf(ch_msg, sizeof(ch_msg), "ch:%s:%s:%u:%lld:%lld",
	         ray_id, nonce, st->fw_difficulty, (long long)issued, (long long)expires);
	if (hmac_sha256_hex(st->fw_secret, ch_msg, sig) != 0) return -1;

	char page[1024];
	int n = snprintf(page, sizeof(page),
	                 "<!doctype html><html><head><title>Just a moment...</title></head>"
	                 "<body><div id=\"fw\" data-ray=\"%s\" data-nonce=\"%s\" data-diff=\"%u\" "
	                 "data-iat=\"%lld\" data-exp=\"%lld\" data-sig=\"%s\">Just a moment...</div></body></html>",
	                 ray_id, nonce, st->fw_difficulty, (long long)issued, (long long)expires, sig);
	return resp_set_bytes(resp, 403, "text/html; charset=utf-8", page, (size_t)n) == 0 ? 1 : -1;
}

static int handle_decoy_request(const fracital_state *st, const decoy_site *decoy,
                                const hw_app_http_req *req, hw_app_http_resp *resp) {
	const char *path = req->path ? req->path : "/";

	/* 1. Per-domain uncloak loader: var __a0="<appPath>"; + dist/libs/ld.js */
	if (strcmp(path, decoy->loader_path) == 0) {
		if (!st->loader_js) return 0;
		char prefix[200];
		int pn = snprintf(prefix, sizeof(prefix), "var __a0=\"%s\";", decoy->app_path);
		if (pn < 0 || (size_t)pn >= sizeof(prefix)) return -1;
		size_t total = (size_t)pn + st->loader_js_len;
		char *buf = (char *)malloc(total + 1);
		if (!buf) return -1;
		memcpy(buf, prefix, (size_t)pn);
		memcpy(buf + pn, st->loader_js, st->loader_js_len);
		buf[total] = '\0';
		resp_add_header(resp, "Cache-Control: no-store");
		int rc = resp_set_bytes(resp, 200, "text/javascript; charset=utf-8", buf, total);
		free(buf);
		return rc == 0 ? 1 : -1;
	}

	/* 2. Per-domain app shell: dist/index.html with ad tag keyed by decoy hostname */
	if (strcmp(path, decoy->app_path) == 0) {
		if (!st->index_html) return 0;
		size_t out_len = 0;
		char *html = fracital_inject_ad_tag(st->index_html, st->index_html_len, decoy->host, &out_len);
		if (!html) return -1;
		resp_add_header(resp, "Cache-Control: no-store");
		int rc = resp_set_bytes(resp, 200, "text/html; charset=utf-8", html, out_len);
		free(html);
		return rc == 0 ? 1 : -1;
	}

	/* 3. Per-domain SVG embed decoy entry (/assets/e<8hex>.html) or decoy root/HTML */
	bool is_embed = (strcmp(path, decoy->embed_path) == 0);
	const char *rel = (is_embed || strcmp(path, "/") == 0) ? "/index.html" : path;
	char resolved[PATH_MAX];
	if (!safe_resolve_under(decoy->root_real, rel, resolved)) {
		/* Reject traversal attempts explicitly with 400; pass unknown non-decoy assets through. */
		if (strstr(rel, "..") || strchr(rel, '\\') ||
		    find_case_substr(rel, strlen(rel), "%2e")) {
			resp_add_header(resp, "Cache-Control: no-store");
			return resp_set_bytes(resp, 400, "text/plain; charset=utf-8", "Bad Request", 11) == 0 ? 1 : -1;
		}
		return 0;
	}

	size_t flen = 0;
	char *file_data = read_file_bounded(resolved, &flen);
	if (!file_data) return 0;

	const char *mime = mime_for_path(resolved);
	if (strncmp(mime, "text/html", 9) == 0) {
		size_t step1_len = 0;
		char *step1 = fracital_inject_ad_tag(file_data, flen, decoy->host, &step1_len);
		free(file_data);
		if (!step1) return -1;
		size_t step2_len = 0;
		char *step2 = fracital_inject_uncloak_script(step1, step1_len, decoy->host, &step2_len);
		free(step1);
		if (!step2) return -1;
		resp_add_header(resp, "Cache-Control: no-store");
		int rc = resp_set_bytes(resp, 200, mime, step2, step2_len);
		free(step2);
		return rc == 0 ? 1 : -1;
	}

	resp_add_header(resp, "Cache-Control: public, max-age=3600");
	int rc = resp_set_bytes(resp, 200, mime, file_data, flen);
	free(file_data);
	return rc == 0 ? 1 : -1;
}

/* ---- hw_app_module lifecycle ----------------------------------------------------------------- */

static void *fracital_init(const hw_app_host_ctx *host, char *err, size_t err_cap) {
	fracital_state *st = (fracital_state *)calloc(1, sizeof(*st));
	if (!st) {
		if (err && err_cap) snprintf(err, err_cap, "out of memory");
		return NULL;
	}

	if (host) {
		st->wall_sec = host->wall_sec;
		st->clock_ud = host->clock_ud;
	}

	const char *node_env = getenv("NODE_ENV");
	st->is_production = (node_env && strcmp(node_env, "production") == 0);

	const char *dist_env = (host && host->arg && host->arg[0]) ? host->arg : getenv("FRACITAL_DIST_DIR");
	snprintf(st->dist_dir, sizeof(st->dist_dir), "%s", dist_env && dist_env[0] ? dist_env : "./dist");

	const char *cloaks_env = getenv("CLOAKS_DIR");
	if (cloaks_env && cloaks_env[0]) {
		snprintf(st->cloaks_dir, sizeof(st->cloaks_dir), "%s", cloaks_env);
	}

	const char *sec_env = getenv("ESTROGEN_FIREWALL_SECRET");
	if (!sec_env || strlen(sec_env) < 16) sec_env = getenv("FIREWALL_SECRET");
	if (sec_env && strlen(sec_env) >= 16 && strlen(sec_env) < sizeof(st->fw_secret)) {
		snprintf(st->fw_secret, sizeof(st->fw_secret), "%s", sec_env);
	} else {
		if (random_hex(32, st->fw_secret) != 0) {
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

	/* Parse CLOAK_DIRECT_HOSTS (comma-separated). */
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

static int fracital_on_http(void *state, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fracital_state *st = (fracital_state *)state;
	if (!st || !req || !resp || !req->method || !req->path) return 0;

	const char *method = req->method;
	const char *path = req->path;

	/* 1. /health (un-gated, no-store) */
	if (strcmp(path, "/health") == 0 &&
	    (strcmp(method, "GET") == 0 || strcmp(method, "HEAD") == 0)) {
		resp_add_header(resp, "Cache-Control: no-store");
		if (strcmp(method, "HEAD") == 0) {
			return resp_set_bytes(resp, 200, "application/json", NULL, 0) == 0 ? 1 : -1;
		}
		return resp_set_bytes(resp, 200, "application/json", "{\"ok\":true}", 11) == 0 ? 1 : -1;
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
		if (strcmp(method, "HEAD") == 0) {
			return resp_set_bytes(resp, 200, "application/json", NULL, 0) == 0 ? 1 : -1;
		}
		return resp_set_bytes(resp, 200, "application/json", "{\"ok\":true}", 11) == 0 ? 1 : -1;
	}

	/* 3. /_/v RevIQ ad frame HTML (un-gated, no-store) */
	if (strcmp(path, "/_/v") == 0 &&
	    (strcmp(method, "GET") == 0 || strcmp(method, "HEAD") == 0)) {
		return handle_ad_frame(req, resp);
	}

	/* 4. Estrogen firewall POST endpoints */
	if (strcmp(method, "POST") == 0 && strcmp(path, "/__estrogen_fw/verify") == 0) {
		return handle_firewall_verify(st, req, resp);
	}
	if (strcmp(method, "POST") == 0 && strcmp(path, "/__estrogen_fw/dev-confirm") == 0) {
		return handle_firewall_dev_confirm(st, req, resp);
	}

	/* 5. Firewall gate on HTML page routes */
	if (fracital_should_gate_request(method, path)) {
		const char *cookie = req_header(req, "cookie");
		const char *ua = req_header(req, "user-agent");
		if (!fracital_verify_clearance(st->fw_secret, cookie, ua, current_wall_sec(st))) {
			return serve_firewall_gate(st, req, resp);
		}
	}

	/* 6. Per-domain decoy cloak routing (decoy hosts never reveal Fracital on plain load) */
	const char *host = req->host ? req->host : req_header(req, "host");
	const decoy_site *decoy = host ? find_decoy(st, host) : NULL;
	if (decoy) {
		int handled = handle_decoy_request(st, decoy, req, resp);
		if (handled != 0) return handled;
	}

	/* 7. Direct host SPA root `/` with per-host ad tag injection */
	if (strcmp(path, "/") == 0 &&
	    (strcmp(method, "GET") == 0 || strcmp(method, "HEAD") == 0) &&
	    st->index_html) {
		size_t out_len = 0;
		char *html = fracital_inject_ad_tag(st->index_html, st->index_html_len,
		                                    host ? host : "", &out_len);
		if (!html) return -1;
		resp_add_header(resp, "Cache-Control: no-store");
		int rc = resp_set_bytes(resp, 200, "text/html; charset=utf-8", html, out_len);
		free(html);
		return rc == 0 ? 1 : -1;
	}

	return 0; /* Pass through to holyWisp static files or backend reverse-proxy */
}

static int fracital_on_reload(void *state, char *err, size_t err_cap) {
	fracital_state *st = (fracital_state *)state;
	if (!st) return -1;
	(void)err;
	(void)err_cap;
	return load_assets_and_decoys(st);
}

static void fracital_destroy(void *state) {
	fracital_state *st = (fracital_state *)state;
	if (!st) return;
	OPENSSL_cleanse(st->fw_secret, sizeof(st->fw_secret));
	free(st->index_html);
	free(st->loader_js);
	free(st);
}

static const hw_app_module FRACITAL_MODULE = {
	.abi_version = HW_APP_ABI_VERSION,
	.name = "fracital",
	.default_mounts = { "/health", "/api/ping", "/_/v", "/__estrogen_fw/", "/" },
	.default_mount_count = 5,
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

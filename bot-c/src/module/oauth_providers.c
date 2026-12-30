/*
 * oauth_providers.c - Third-party Fracital Accounts sign-in & linking providers:
 *   - Social OAuth2: Google, Discord, GitHub, Microsoft
 *       POST /api/auth/sign-in/social
 *       POST /api/auth/link-social
 *       GET  /api/auth/callback/<provider>
 *       GET  /api/me/oauth/done
 *   - Last.fm Web Auth:
 *       GET    /api/auth/lastfm/start
 *       GET    /api/auth/lastfm/url
 *       GET    /api/auth/lastfm/callback/<nonce>
 *       GET    /api/me/lastfm/done
 *       POST   /api/me/lastfm/refresh
 *       DELETE /api/me/lastfm
 *   - Terbium Accounts:
 *       POST /api/auth/terbium/sign-in
 */
#define _POSIX_C_SOURCE 200809L

#include "module_internal.h"

#include <ctype.h>
#include <curl/curl.h>
#include <openssl/crypto.h>
#include <openssl/evp.h>
#include <openssl/hmac.h>
#include <openssl/rand.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <time.h>

#define FB_OAUTH_COOKIE_SOCIAL "fracital_oauth_state"
#define FB_OAUTH_COOKIE_LASTFM "fracital_lastfm_state"
#define FB_OAUTH_FLOW_TTL_SEC  600LL
#define FB_HTTP_RESP_MAX       65536U

static fb_oauth_http_fn g_http_client_override = NULL;

void fb_oauth_set_http_client(fb_oauth_http_fn fn) {
	g_http_client_override = fn;
}

/* ---- Small string, URL, Base64URL, and JSON helpers ---- */

static int env_nonempty(const char *name, char *out, size_t cap) {
	if (out && cap > 0) out[0] = '\0';
	const char *v = getenv(name);
	if (!v) return 0;
	while (*v && isspace((unsigned char)*v)) v++;
	size_t len = strlen(v);
	while (len > 0 && isspace((unsigned char)v[len - 1])) len--;
	if (len == 0) return 0;
	if (out && cap > 0) {
		size_t n = (len >= cap) ? cap - 1 : len;
		memcpy(out, v, n);
		out[n] = '\0';
	}
	return 1;
}

static int hex_nibble(char c) {
	if (c >= '0' && c <= '9') return c - '0';
	if (c >= 'a' && c <= 'f') return 10 + (c - 'a');
	if (c >= 'A' && c <= 'F') return 10 + (c - 'A');
	return -1;
}

static void url_encode(const char *src, char *dst, size_t cap) {
	static const char hex[] = "0123456789ABCDEF";
	if (!dst || cap == 0) return;
	if (!src) {
		dst[0] = '\0';
		return;
	}
	size_t n = 0;
	for (const unsigned char *p = (const unsigned char *)src; *p && n + 1 < cap; p++) {
		unsigned char c = *p;
		if (isalnum(c) || c == '-' || c == '_' || c == '.' || c == '~') {
			dst[n++] = (char)c;
		} else {
			if (n + 3 >= cap) break;
			dst[n++] = '%';
			dst[n++] = hex[c >> 4];
			dst[n++] = hex[c & 0x0F];
		}
	}
	dst[n] = '\0';
}

static void url_decode(const char *src, char *dst, size_t cap, int plus_as_space) {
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
			int hi = hex_nibble(p[1]);
			int lo = hex_nibble(p[2]);
			dst[n++] = (char)((hi << 4) | lo);
			p += 2;
		} else {
			dst[n++] = *p;
		}
	}
	dst[n] = '\0';
}

static void lowercase_str(const char *src, char *dst, size_t cap) {
	if (!dst || cap == 0) return;
	if (!src) {
		dst[0] = '\0';
		return;
	}
	size_t n = 0;
	while (*src && isspace((unsigned char)*src)) src++;
	for (; *src && n + 1 < cap; src++) {
		dst[n++] = (char)tolower((unsigned char)*src);
	}
	while (n > 0 && isspace((unsigned char)dst[n - 1])) n--;
	dst[n] = '\0';
}

static int b64url_encode(const uint8_t *in, size_t in_len, char *out, size_t out_cap) {
	static const char tbl[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
	if (!out || out_cap == 0) return -1;
	size_t needed = ((in_len + 2) / 3) * 4;
	if (needed + 1 > out_cap) return -1;
	size_t o = 0;
	for (size_t i = 0; i < in_len; i += 3) {
		uint32_t v = ((uint32_t)in[i]) << 16;
		size_t rem = in_len - i;
		if (rem > 1) v |= ((uint32_t)in[i + 1]) << 8;
		if (rem > 2) v |= (uint32_t)in[i + 2];
		out[o++] = tbl[(v >> 18) & 0x3F];
		out[o++] = tbl[(v >> 12) & 0x3F];
		if (rem > 1) out[o++] = tbl[(v >> 6) & 0x3F];
		if (rem > 2) out[o++] = tbl[v & 0x3F];
	}
	out[o] = '\0';
	return (int)o;
}

static int b64url_val(unsigned char c) {
	if (c >= 'A' && c <= 'Z') return c - 'A';
	if (c >= 'a' && c <= 'z') return 26 + (c - 'a');
	if (c >= '0' && c <= '9') return 52 + (c - '0');
	if (c == '-') return 62;
	if (c == '_') return 63;
	return -1;
}

static int b64url_decode(const char *in, size_t in_len, uint8_t *out, size_t out_cap, size_t *out_len) {
	if (!in || !out || !out_len) return -1;
	while (in_len > 0 && in[in_len - 1] == '=') in_len--;
	if (in_len % 4 == 1) return -1;
	size_t o = 0;
	for (size_t i = 0; i < in_len; i += 4) {
		size_t rem = in_len - i;
		int a = b64url_val((unsigned char)in[i]);
		int b = b64url_val((unsigned char)in[i + 1]);
		int c = (rem > 2) ? b64url_val((unsigned char)in[i + 2]) : 0;
		int d = (rem > 3) ? b64url_val((unsigned char)in[i + 3]) : 0;
		if (a < 0 || b < 0 || c < 0 || d < 0) return -1;
		uint32_t v = ((uint32_t)a << 18) | ((uint32_t)b << 12) | ((uint32_t)c << 6) | (uint32_t)d;
		if (o >= out_cap) return -1;
		out[o++] = (uint8_t)((v >> 16) & 0xFF);
		if (rem > 2) {
			if (o >= out_cap) return -1;
			out[o++] = (uint8_t)((v >> 8) & 0xFF);
		}
		if (rem > 3) {
			if (o >= out_cap) return -1;
			out[o++] = (uint8_t)(v & 0xFF);
		}
	}
	*out_len = o;
	return 0;
}

/* Extracts a top-level string field, OR decimal/int id rendered as string (e.g. GitHub `id`). */
static int json_get_id_or_string(const char *json, const char *key, char *out, size_t out_cap) {
	if (fb_json_get_string(json, key, out, out_cap) == 1 && out[0]) return 0;
	int64_t num = 0;
	if (fb_json_get_int64(json, key, &num) == 1 && num > 0) {
		snprintf(out, out_cap, "%lld", (long long)num);
		return 0;
	}
	if (out && out_cap > 0) out[0] = '\0';
	return -1;
}

static void json_parse_scopes_array(const char *json, const char *key, char *out, size_t out_cap) {
	out[0] = '\0';
	const char *vs = NULL, *ve = NULL;
	if (fb_json_find_field(json, key, &vs, &ve) != 1 || !vs || *vs != '[') return;
	const char *p = vs + 1;
	size_t used = 0;
	while (p < ve && *p != ']') {
		while (p < ve && (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n' || *p == ',')) p++;
		if (p >= ve || *p == ']') break;
		if (*p != '"') {
			while (p < ve && *p != ',' && *p != ']') p++;
			continue;
		}
		p++;
		char tok[128];
		size_t tn = 0;
		while (p < ve && *p != '"') {
			if (*p == '\\' && p + 1 < ve) p++;
			if (tn + 1 < sizeof(tok)) tok[tn++] = *p;
			p++;
		}
		if (p < ve && *p == '"') p++;
		tok[tn] = '\0';
		/* Allow safe OAuth scope characters only. */
		int valid = (tn > 0 && tn < 80);
		for (size_t i = 0; i < tn && valid; i++) {
			unsigned char c = (unsigned char)tok[i];
			if (!(isalnum(c) || c == '.' || c == '_' || c == '-' || c == ':' || c == '/')) valid = 0;
		}
		if (!valid) continue;
		if (used > 0 && used + 1 < out_cap) out[used++] = ' ';
		for (size_t i = 0; i < tn && used + 1 < out_cap; i++) out[used++] = tok[i];
		out[used] = '\0';
	}
}

/* ---- Libcurl outbound HTTP transport (with test override) ---- */

typedef struct curl_buf {
	char *data;
	size_t len;
	size_t cap;
} curl_buf;

static size_t curl_write_cb(void *ptr, size_t size, size_t nmemb, void *ud) {
	size_t total = size * nmemb;
	curl_buf *b = (curl_buf *)ud;
	if (!b || !b->data || b->cap == 0) return 0;
	size_t avail = (b->cap - 1 > b->len) ? (b->cap - 1 - b->len) : 0;
	size_t take = total < avail ? total : avail;
	if (take > 0) {
		memcpy(b->data + b->len, ptr, take);
		b->len += take;
		b->data[b->len] = '\0';
	}
	/* Reject excessively large responses cleanly by returning what we accepted. */
	return (take == total) ? total : 0;
}

int fb_oauth_http_request(const char *method, const char *url,
                          const char *const *headers, size_t header_count,
                          const char *body, size_t body_len,
                          int *status_out, char *resp_buf, size_t resp_cap) {
	if (status_out) *status_out = 0;
	if (resp_buf && resp_cap > 0) resp_buf[0] = '\0';
	if (!method || !url || !resp_buf || resp_cap < 2) return -1;

	if (g_http_client_override) {
		return g_http_client_override(method, url, headers, header_count, body, body_len,
		                              status_out, resp_buf, resp_cap);
	}

	CURL *curl = curl_easy_init();
	if (!curl) return -1;

	curl_buf cb = { resp_buf, 0, resp_cap };
	struct curl_slist *hdrs = NULL;
	for (size_t i = 0; i < header_count; i++) {
		if (headers && headers[i] && headers[i][0]) {
			hdrs = curl_slist_append(hdrs, headers[i]);
		}
	}

	curl_easy_setopt(curl, CURLOPT_URL, url);
	curl_easy_setopt(curl, CURLOPT_TIMEOUT, 10L);
	curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT, 5L);
	curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 0L);
	curl_easy_setopt(curl, CURLOPT_SSL_VERIFYPEER, 1L);
	curl_easy_setopt(curl, CURLOPT_SSL_VERIFYHOST, 2L);
	curl_easy_setopt(curl, CURLOPT_USERAGENT, "Fracital/2.0");
	curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, curl_write_cb);
	curl_easy_setopt(curl, CURLOPT_WRITEDATA, &cb);
	if (hdrs) curl_easy_setopt(curl, CURLOPT_HTTPHEADER, hdrs);

	if (strcasecmp(method, "POST") == 0) {
		curl_easy_setopt(curl, CURLOPT_POST, 1L);
		curl_easy_setopt(curl, CURLOPT_POSTFIELDS, body ? body : "");
		curl_easy_setopt(curl, CURLOPT_POSTFIELDSIZE, (long)body_len);
	} else if (strcasecmp(method, "GET") != 0) {
		curl_easy_setopt(curl, CURLOPT_CUSTOMREQUEST, method);
	}

	CURLcode cc = curl_easy_perform(curl);
	long http_code = 0;
	curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &http_code);

	if (hdrs) curl_slist_free_all(hdrs);
	curl_easy_cleanup(curl);

	if (cc != CURLE_OK) return -1;
	if (status_out) *status_out = (int)http_code;
	return 0;
}

/* ---- Origin, safe relative paths, HMAC state tokens, and HTML done responses ---- */

static int request_is_https(const hw_app_http_req *req) {
	const char *base = getenv("BETTER_AUTH_URL");
	if (base && strncasecmp(base, "https://", 8) == 0) return 1;
	const char *xfp = fb_http_get_header(req, "x-forwarded-proto");
	if (xfp && strcasecmp(xfp, "https") == 0) return 1;
	return 0;
}

static void add_state_cookie(hw_app_http_resp *resp, const hw_app_http_req *req,
                             const char *name, const char *value, int clear) {
	char hdr[HW_APP_MAX_HDR_LINE];
	const char *sec = request_is_https(req) ? "; Secure" : "";
	if (clear || !value || !value[0]) {
		snprintf(hdr, sizeof(hdr),
		         "Set-Cookie: %s=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0%s",
		         name, sec);
		(void)fb_http_add_header(resp, hdr);
		return;
	}
	char enc[640];
	url_encode(value, enc, sizeof(enc));
	snprintf(hdr, sizeof(hdr),
	         "Set-Cookie: %s=%s; Path=/; HttpOnly; SameSite=Lax; Max-Age=%lld%s",
	         name, enc, (long long)FB_OAUTH_FLOW_TTL_SEC, sec);
	(void)fb_http_add_header(resp, hdr);
}

static int sanitize_relative_path(const char *raw, const char *fallback, char *out, size_t cap) {
	const char *use = (raw && raw[0] == '/' && raw[1] != '/' && raw[1] != '\\' && strlen(raw) < 256)
	                      ? raw
	                      : fallback;
	if (!use) use = "/";
	for (const char *p = use; *p; p++) {
		if ((unsigned char)*p < 0x20) {
			use = fallback ? fallback : "/";
			break;
		}
	}
	snprintf(out, cap, "%s", use);
	return 0;
}

static void build_own_origin(const hw_app_http_req *req, char *out, size_t cap) {
	out[0] = '\0';
	const char *host = fb_http_get_header(req, "x-forwarded-host");
	if (!host || !host[0]) host = fb_http_get_header(req, "host");
	if (!host || !host[0]) host = req->host;
	if (host && host[0]) {
		const char *proto = fb_http_get_header(req, "x-forwarded-proto");
		const char *scheme = (proto && strcasecmp(proto, "http") == 0) ? "http" : "https";
		snprintf(out, cap, "%s://%s", scheme, host);
		return;
	}
	const char *base = getenv("BETTER_AUTH_URL");
	if (base && base[0]) {
		snprintf(out, cap, "%s", base);
		size_t n = strlen(out);
		while (n > 0 && out[n - 1] == '/') out[--n] = '\0';
		return;
	}
	snprintf(out, cap, "https://fracit.al");
}

static void build_auth_callback_url(const hw_app_http_req *req, const char *provider,
                                    char *out, size_t cap) {
	char base[256] = { 0 };
	if (env_nonempty("BETTER_AUTH_URL", base, sizeof(base))) {
		size_t n = strlen(base);
		while (n > 0 && base[n - 1] == '/') base[--n] = '\0';
	} else {
		build_own_origin(req, base, sizeof(base));
	}
	snprintf(out, cap, "%s/api/auth/callback/%s", base, provider);
}

static int sign_payload_b64url(const char *secret, const char *payload, char *out, size_t cap) {
	char b64_pay[1024];
	if (b64url_encode((const uint8_t *)payload, strlen(payload), b64_pay, sizeof(b64_pay)) < 0) return -1;

	const char *sec = (secret && secret[0]) ? secret : "fracital-dev-oauth-secret";
	unsigned char mac[EVP_MAX_MD_SIZE];
	unsigned int mac_len = 0;
	if (!HMAC(EVP_sha256(), sec, (int)strlen(sec),
	          (const unsigned char *)b64_pay, strlen(b64_pay), mac, &mac_len) || mac_len != 32) {
		return -1;
	}
	char b64_sig[64];
	if (b64url_encode(mac, mac_len, b64_sig, sizeof(b64_sig)) < 0) {
		OPENSSL_cleanse(mac, sizeof(mac));
		return -1;
	}
	OPENSSL_cleanse(mac, sizeof(mac));
	int n = snprintf(out, cap, "%s.%s", b64_pay, b64_sig);
	return (n < 0 || (size_t)n >= cap) ? -1 : 0;
}

static int verify_payload_b64url(const char *secret, const char *token, char *payload_out, size_t cap) {
	if (!token || !token[0] || !payload_out || cap < 2) return -1;
	const char *dot = strchr(token, '.');
	if (!dot || dot == token || !dot[1]) return -1;
	size_t pay_b64_len = (size_t)(dot - token);
	const char *sig_b64 = dot + 1;
	size_t sig_b64_len = strlen(sig_b64);

	const char *sec = (secret && secret[0]) ? secret : "fracital-dev-oauth-secret";
	unsigned char mac[EVP_MAX_MD_SIZE];
	unsigned int mac_len = 0;
	if (!HMAC(EVP_sha256(), sec, (int)strlen(sec),
	          (const unsigned char *)token, pay_b64_len, mac, &mac_len) || mac_len != 32) {
		return -1;
	}
	char expected_sig[64];
	if (b64url_encode(mac, mac_len, expected_sig, sizeof(expected_sig)) < 0) {
		OPENSSL_cleanse(mac, sizeof(mac));
		return -1;
	}
	OPENSSL_cleanse(mac, sizeof(mac));
	if (sig_b64_len != strlen(expected_sig)) return -1;
	if (CRYPTO_memcmp(sig_b64, expected_sig, sig_b64_len) != 0) return -1;

	size_t decoded_len = 0;
	if (b64url_decode(token, pay_b64_len, (uint8_t *)payload_out, cap - 1, &decoded_len) != 0) return -1;
	payload_out[decoded_len] = '\0';
	return 0;
}

static void redirect_to_url(hw_app_http_resp *resp, const char *url) {
	char hdr[HW_APP_MAX_HDR_LINE];
	snprintf(hdr, sizeof(hdr), "Location: %.*s", (int)(sizeof(hdr) - 11), url);
	(void)fb_http_add_header(resp, hdr);
	(void)fb_http_add_header(resp, "Cache-Control: no-store");
	resp->status = 302;
	snprintf(resp->content_type, sizeof(resp->content_type), "text/plain; charset=utf-8");
	(void)fb_http_set_body(resp, "Redirecting...", 14);
}

static void redirect_with_error(hw_app_http_resp *resp, const char *base_path,
                                const char *err_code, const char *message) {
	char enc_err[128], enc_msg[512], dest[1024];
	url_encode(err_code ? err_code : "oauth_error", enc_err, sizeof(enc_err));
	url_encode(message ? message : "Sign-in failed", enc_msg, sizeof(enc_msg));
	const char *sep = strchr(base_path, '?') ? "&" : "?";
	const char *st_prefix = (strstr(base_path, "status=") != NULL) ? "" : "status=error&";
	snprintf(dest, sizeof(dest), "%s%s%serror=%s&message=%s",
	         base_path, sep, st_prefix, enc_err, enc_msg);
	redirect_to_url(resp, dest);
}

static void script_json_escape(const char *src, char *dst, size_t cap) {
	if (!dst || cap == 0) return;
	size_t n = 0;
	for (const unsigned char *p = (const unsigned char *)(src ? src : ""); *p && n + 7 < cap; p++) {
		unsigned char c = *p;
		if (c == '"' || c == '\\' || c == '\'' || c == '<' || c == '>' || c == '&' || c == '/') {
			snprintf(dst + n, cap - n, "\\u%04x", (unsigned)c);
			n += 6;
		} else if (c < 0x20 || c == 0x7f) {
			dst[n++] = ' ';
		} else {
			dst[n++] = (char)c;
		}
	}
	dst[n] = '\0';
}

static void oauth_error_message(const char *code, char *out, size_t cap) {
	if (!code || !code[0]) {
		out[0] = '\0';
		return;
	}
	if (strcmp(code, "access_denied") == 0) {
		snprintf(out, cap, "Sign-in was cancelled");
	} else if (strcmp(code, "account_already_linked_to_different_user") == 0) {
		snprintf(out, cap, "This account is already linked to another Fracital account");
	} else if (strcmp(code, "email_already_exists") == 0) {
		snprintf(out, cap, "An account with this email already exists — sign in with your password, then connect this service from your account page");
	} else if (strcmp(code, "oauth_code_missing") == 0 || strcmp(code, "state_mismatch") == 0) {
		snprintf(out, cap, "Your sign-in timed out — try again");
	} else {
		snprintf(out, cap, "Sign-in didn't finish (%s)", code);
	}
}

static int handle_popup_done(const hw_app_http_req *req, hw_app_http_resp *resp,
                             const char *msg_type, const char *title) {
	char status_param[32] = { 0 }, err_param[128] = { 0 }, msg_param[512] = { 0 };
	if (req->query) {
		fb_query_param(req->query, "status", status_param, sizeof(status_param));
		fb_query_param(req->query, "error", err_param, sizeof(err_param));
		fb_query_param(req->query, "message", msg_param, sizeof(msg_param));
	}

	int ok = (strcmp(status_param, "ok") == 0 && err_param[0] == '\0');
	char final_msg[512] = { 0 };
	if (msg_param[0]) {
		snprintf(final_msg, sizeof(final_msg), "%s", msg_param);
	} else if (err_param[0]) {
		oauth_error_message(err_param, final_msg, sizeof(final_msg));
	}

	char jtype[128], jstatus[32], jmsg[2048];
	script_json_escape(msg_type, jtype, sizeof(jtype));
	script_json_escape(ok ? "ok" : "error", jstatus, sizeof(jstatus));
	script_json_escape(final_msg, jmsg, sizeof(jmsg));

	char html[4096];
	snprintf(html, sizeof(html),
	         "<!doctype html><meta charset=\"utf-8\"><title>%s</title>"
	         "<body style=\"background:#1a1a1d;color:#eee;font:15px system-ui;display:grid;place-items:center;height:100vh;margin:0\">"
	         "<p>%s</p>"
	         "<script>"
	         "const data={type:\"%s\",status:\"%s\",message:\"%s\"};"
	         "if(window.opener){window.opener.postMessage(data,location.origin);window.close();}"
	         "else setTimeout(()=>location.replace(\"/\"),1500);"
	         "</script></body>",
	         title,
	         ok ? "Signed in. You can close this window." : "Sign-in didn't finish. You can close this window.",
	         jtype, jstatus, jmsg);

	(void)fb_http_add_header(resp, "Cache-Control: no-store");
	(void)fb_http_set_html(resp, 200, html);
	return 1;
}

/* ---- Shared OAuth / external account linking helper ---- */

typedef struct fb_oauth_profile {
	char account_id[256];
	char email[256];
	int email_verified;
	char name[128];
	char image[512];
	char access_token[1024];
	char refresh_token[1024];
	char scope[512];
} fb_oauth_profile;

/* Checks whether ("providerId", "accountId") already exists; 0 = found, 1 = not found, -1 = db error. */
static int find_account_user_id(const fb_host_api *host, const char *provider,
                                const char *account_id, char *user_id_out, size_t cap) {
	user_id_out[0] = '\0';
	const char *p[2] = { provider, account_id };
	hw_app_pg_result res;
	if (fb_pg_exec(host,
	               "SELECT \"userId\" FROM \"account\" "
	               "WHERE \"providerId\" = $1 AND \"accountId\" = $2 LIMIT 1",
	               2, p, &res) != 0) {
		fb_pg_result_free(&res);
		return -1;
	}
	int rc = 1;
	if (res.row_count > 0 && res.rows[0].col_count > 0 && res.rows[0].cols[0] && res.rows[0].cols[0][0]) {
		snprintf(user_id_out, cap, "%s", res.rows[0].cols[0]);
		rc = 0;
	}
	fb_pg_result_free(&res);
	return rc;
}

static int upsert_account_row(const fb_host_api *host, const char *user_id,
                              const char *provider, const fb_oauth_profile *prof) {
	const char *chk_p[2] = { user_id, provider };
	hw_app_pg_result chk;
	char existing_id[FB_ID_MAX] = { 0 };
	if (fb_pg_exec(host,
	               "SELECT id FROM \"account\" "
	               "WHERE \"userId\" = $1 AND \"providerId\" = $2 LIMIT 1",
	               2, chk_p, &chk) != 0) {
		fb_pg_result_free(&chk);
		return -1;
	}
	if (chk.row_count > 0 && chk.rows[0].col_count > 0 && chk.rows[0].cols[0]) {
		snprintf(existing_id, sizeof(existing_id), "%s", chk.rows[0].cols[0]);
	}
	fb_pg_result_free(&chk);

	const char *at = prof->access_token[0] ? prof->access_token : "";
	const char *rt = prof->refresh_token[0] ? prof->refresh_token : "";
	const char *sc = prof->scope[0] ? prof->scope : "";

	if (existing_id[0]) {
		const char *up[5] = { prof->account_id, at, rt, sc, existing_id };
		hw_app_pg_result ures;
		int rc = fb_pg_exec(host,
		                    "UPDATE \"account\" SET \"accountId\" = $1, \"accessToken\" = $2, "
		                    "\"refreshToken\" = $3, scope = $4, \"updatedAt\" = NOW() WHERE id = $5",
		                    5, up, &ures);
		fb_pg_result_free(&ures);
		return rc;
	}

	char row_id[FB_ID_MAX];
	if (fb_accounts_gen_id(row_id, sizeof(row_id)) != 0) return -1;
	const char *ins[7] = { row_id, prof->account_id, provider, user_id, at, rt, sc };
	hw_app_pg_result ires;
	int rc = fb_pg_exec(host,
	                    "INSERT INTO \"account\" (id, \"accountId\", \"providerId\", \"userId\", "
	                    "\"accessToken\", \"refreshToken\", scope, \"createdAt\", \"updatedAt\") "
	                    "VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), NOW())",
	                    7, ins, &ires);
	fb_pg_result_free(&ires);
	return rc;
}

/* Resolves or creates the Fracital user for a verified third-party profile.
 * Returns 0 on success (with user_id_out set), 1 on link conflict, 2 on unverified email conflict, -1 on error. */
static int resolve_or_create_oauth_user(fb_mod_state *st, const char *provider,
                                        int mode, const char *link_user_id,
                                        const fb_oauth_profile *prof,
                                        char *user_id_out, size_t cap) {
	user_id_out[0] = '\0';
	char existing_uid[FB_ID_MAX] = { 0 };
	int found_acct = find_account_user_id(st->host, provider, prof->account_id,
	                                      existing_uid, sizeof(existing_uid));
	if (found_acct < 0) return -1;

	if (mode == FB_OAUTH_MODE_LINK) {
		if (!link_user_id || !link_user_id[0]) return -1;
		if (found_acct == 0 && strcmp(existing_uid, link_user_id) != 0) {
			return 1;
		}
		if (upsert_account_row(st->host, link_user_id, provider, prof) != 0) return -1;
		snprintf(user_id_out, cap, "%s", link_user_id);
		return 0;
	}

	/* Sign-in mode */
	if (found_acct == 0) {
		(void)upsert_account_row(st->host, existing_uid, provider, prof);
		snprintf(user_id_out, cap, "%s", existing_uid);
		return 0;
	}

	/* No existing (provider, accountId) link: check email match. */
	char email_lc[256] = { 0 };
	lowercase_str(prof->email, email_lc, sizeof(email_lc));
	if (email_lc[0]) {
		const char *ep[1] = { email_lc };
		hw_app_pg_result eres;
		if (fb_pg_exec(st->host,
		               "SELECT id FROM \"user\" WHERE lower(email) = $1 LIMIT 1",
		               1, ep, &eres) != 0) {
			fb_pg_result_free(&eres);
			return -1;
		}
		if (eres.row_count > 0 && eres.rows[0].col_count > 0 && eres.rows[0].cols[0]) {
			char matched_uid[FB_ID_MAX] = { 0 };
			snprintf(matched_uid, sizeof(matched_uid), "%s", eres.rows[0].cols[0]);
			fb_pg_result_free(&eres);
			if (!prof->email_verified) {
				return 2;
			}
			if (upsert_account_row(st->host, matched_uid, provider, prof) != 0) return -1;
			snprintf(user_id_out, cap, "%s", matched_uid);
			return 0;
		}
		fb_pg_result_free(&eres);
	} else {
		snprintf(email_lc, sizeof(email_lc), "%.120s.%.32s@oauth.invalid", prof->account_id, provider);
	}

	char new_uid[FB_ID_MAX];
	if (fb_accounts_gen_id(new_uid, sizeof(new_uid)) != 0) return -1;
	const char *display = prof->name[0] ? prof->name : email_lc;
	const char *verified_s = prof->email_verified ? "true" : "false";
	const char *img = prof->image[0] ? prof->image : NULL;
	const char *up[5] = { new_uid, display, email_lc, verified_s, img };
	hw_app_pg_result ures;
	if (fb_pg_exec(st->host,
	               "INSERT INTO \"user\" (id, name, email, \"emailVerified\", image, \"createdAt\", \"updatedAt\") "
	               "VALUES ($1, $2, $3, $4::boolean, $5, NOW(), NOW())",
	               5, up, &ures) != 0) {
		fb_pg_result_free(&ures);
		return -1;
	}
	fb_pg_result_free(&ures);

	if (upsert_account_row(st->host, new_uid, provider, prof) != 0) return -1;
	snprintf(user_id_out, cap, "%s", new_uid);
	return 0;
}

/* ---- Social OAuth2 (Google, Discord, GitHub, Microsoft) ---- */

typedef struct oauth_provider_cfg {
	const char *id;
	const char *client_id_env;
	const char *client_secret_env;
	const char *default_scopes;
} oauth_provider_cfg;

static const oauth_provider_cfg k_social_providers[] = {
	{ "google",    "GOOGLE_CLIENT_ID",    "GOOGLE_CLIENT_SECRET",    "openid email profile" },
	{ "discord",   "DISCORD_CLIENT_ID",   "DISCORD_CLIENT_SECRET",   "identify email" },
	{ "github",    "GITHUB_CLIENT_ID",    "GITHUB_CLIENT_SECRET",    "read:user user:email" },
	{ "microsoft", "MICROSOFT_CLIENT_ID", "MICROSOFT_CLIENT_SECRET", "openid profile email User.Read" },
};

static const oauth_provider_cfg *find_social_provider(const char *id) {
	if (!id) return NULL;
	for (size_t i = 0; i < sizeof(k_social_providers) / sizeof(k_social_providers[0]); i++) {
		if (strcmp(id, k_social_providers[i].id) == 0) return &k_social_providers[i];
	}
	return NULL;
}

static int load_provider_creds(const oauth_provider_cfg *cfg,
                               char *cid, size_t cid_cap,
                               char *csec, size_t csec_cap) {
	if (!cfg) return 0;
	return env_nonempty(cfg->client_id_env, cid, cid_cap) &&
	       env_nonempty(cfg->client_secret_env, csec, csec_cap);
}

static void build_social_auth_url(const oauth_provider_cfg *cfg, const char *cid,
                                  const char *cb_uri, const char *scopes, const char *state,
                                  char *out, size_t cap) {
	char enc_cid[384], enc_cb[512], enc_sc[512], enc_st[1024];
	url_encode(cid, enc_cid, sizeof(enc_cid));
	url_encode(cb_uri, enc_cb, sizeof(enc_cb));
	url_encode(scopes, enc_sc, sizeof(enc_sc));
	url_encode(state, enc_st, sizeof(enc_st));

	if (strcmp(cfg->id, "google") == 0) {
		snprintf(out, cap,
		         "https://accounts.google.com/o/oauth2/v2/auth?client_id=%s"
		         "&redirect_uri=%s&response_type=code&scope=%s&access_type=offline&state=%s",
		         enc_cid, enc_cb, enc_sc, enc_st);
	} else if (strcmp(cfg->id, "discord") == 0) {
		snprintf(out, cap,
		         "https://discord.com/api/oauth2/authorize?client_id=%s"
		         "&redirect_uri=%s&response_type=code&scope=%s&state=%s",
		         enc_cid, enc_cb, enc_sc, enc_st);
	} else if (strcmp(cfg->id, "github") == 0) {
		snprintf(out, cap,
		         "https://github.com/login/oauth/authorize?client_id=%s"
		         "&redirect_uri=%s&scope=%s&state=%s",
		         enc_cid, enc_cb, enc_sc, enc_st);
	} else {
		char tenant[128] = "common";
		(void)env_nonempty("MICROSOFT_TENANT_ID", tenant, sizeof(tenant));
		char enc_tenant[192];
		url_encode(tenant, enc_tenant, sizeof(enc_tenant));
		snprintf(out, cap,
		         "https://login.microsoftonline.com/%s/oauth2/v2.0/authorize?client_id=%s"
		         "&redirect_uri=%s&response_type=code&scope=%s&state=%s",
		         enc_tenant, enc_cid, enc_cb, enc_sc, enc_st);
	}
}

static int handle_social_start(fb_mod_state *st, const hw_app_http_req *req,
                               hw_app_http_resp *resp, int mode) {
	char link_uid[FB_ID_MAX] = { 0 };
	if (mode == FB_OAUTH_MODE_LINK) {
		fb_account_user u;
		int auth_rc = fb_accounts_authenticate_cookie(st->host, req, &u, NULL);
		if (auth_rc != 1) {
			(void)fb_http_set_json(resp, auth_rc == -1 ? 503 : 401,
			                       auth_rc == -1 ? "{\"message\":\"Accounts unavailable\",\"code\":\"accounts_unavailable\"}"
			                                     : "{\"message\":\"Sign in to Fracital first\"}");
			return 1;
		}
		snprintf(link_uid, sizeof(link_uid), "%s", u.id);
	}

	if (!req->body || req->body_len == 0 || req->body_len > 16384) {
		(void)fb_http_set_json(resp, 400, "{\"message\":\"Missing JSON body\"}");
		return 1;
	}
	char *body = malloc(req->body_len + 1);
	if (!body) {
		(void)fb_http_set_json(resp, 500, "{\"message\":\"Out of memory\"}");
		return 1;
	}
	memcpy(body, req->body, req->body_len);
	body[req->body_len] = '\0';

	char provider[32] = { 0 }, cb_path[256] = { 0 }, new_cb[256] = { 0 }, err_cb[256] = { 0 }, extra_scopes[256] = { 0 };
	fb_json_get_string(body, "provider", provider, sizeof(provider));
	fb_json_get_string(body, "callbackURL", cb_path, sizeof(cb_path));
	fb_json_get_string(body, "newUserCallbackURL", new_cb, sizeof(new_cb));
	fb_json_get_string(body, "errorCallbackURL", err_cb, sizeof(err_cb));
	json_parse_scopes_array(body, "scopes", extra_scopes, sizeof(extra_scopes));
	free(body);

	const oauth_provider_cfg *cfg = find_social_provider(provider);
	if (!cfg) {
		(void)fb_http_set_json(resp, 400, "{\"message\":\"Unsupported sign-in provider\"}");
		return 1;
	}
	char cid[256], csec[256];
	if (!load_provider_creds(cfg, cid, sizeof(cid), csec, sizeof(csec))) {
		(void)fb_http_set_json(resp, 503, "{\"message\":\"Sign-in provider is not configured\"}");
		return 1;
	}
	OPENSSL_cleanse(csec, sizeof(csec));

	char safe_cb[256], safe_err[256];
	sanitize_relative_path(cb_path[0] ? cb_path : new_cb, "/api/me/oauth/done?status=ok", safe_cb, sizeof(safe_cb));
	sanitize_relative_path(err_cb, "/api/me/oauth/done?status=error", safe_err, sizeof(safe_err));

	uint8_t nraw[12];
	if (RAND_bytes(nraw, (int)sizeof(nraw)) != 1) {
		(void)fb_http_set_json(resp, 500, "{\"message\":\"RNG failure\"}");
		return 1;
	}
	char nonce[32];
	b64url_encode(nraw, sizeof(nraw), nonce, sizeof(nonce));

	int64_t exp_sec = fb_wall_sec(st->host) + FB_OAUTH_FLOW_TTL_SEC;
	char enc_cb_val[384], enc_err_val[384], payload[1280], state_tok[2048];
	url_encode(safe_cb, enc_cb_val, sizeof(enc_cb_val));
	url_encode(safe_err, enc_err_val, sizeof(enc_err_val));
	snprintf(payload, sizeof(payload), "%s|%s|%s|%lld|%s|%s|%s",
	         cfg->id, mode == FB_OAUTH_MODE_LINK ? "link" : "signin",
	         link_uid, (long long)exp_sec, nonce, enc_cb_val, enc_err_val);

	if (sign_payload_b64url(fb_accounts_auth_secret(), payload, state_tok, sizeof(state_tok)) != 0) {
		(void)fb_http_set_json(resp, 500, "{\"message\":\"Could not sign OAuth state\"}");
		return 1;
	}

	char scopes[512];
	if (extra_scopes[0]) {
		snprintf(scopes, sizeof(scopes), "%s %s", cfg->default_scopes, extra_scopes);
	} else {
		snprintf(scopes, sizeof(scopes), "%s", cfg->default_scopes);
	}

	char redirect_uri[384], auth_url[3072];
	build_auth_callback_url(req, cfg->id, redirect_uri, sizeof(redirect_uri));
	build_social_auth_url(cfg, cid, redirect_uri, scopes, state_tok, auth_url, sizeof(auth_url));

	add_state_cookie(resp, req, FB_OAUTH_COOKIE_SOCIAL, nonce, 0);

	char esc_url[4096], out[4352];
	fb_json_escape(auth_url, esc_url, sizeof(esc_url));
	snprintf(out, sizeof(out), "{\"url\":\"%s\",\"redirect\":false}", esc_url);
	(void)fb_http_add_header(resp, "Cache-Control: no-store");
	(void)fb_http_set_json(resp, 200, out);
	return 1;
}

static int parse_github_primary_email(const char *json, char *email_out, size_t cap) {
	email_out[0] = '\0';
	if (!json) return 0;
	const char *p = json;
	while ((p = strchr(p, '{')) != NULL) {
		const char *end = strchr(p, '}');
		if (!end) break;
		size_t len = (size_t)(end - p + 1);
		char *obj = malloc(len + 1);
		if (!obj) break;
		memcpy(obj, p, len);
		obj[len] = '\0';
		char em[256] = { 0 };
		fb_json_get_string(obj, "email", em, sizeof(em));
		int prim = fb_json_get_bool(obj, "primary", 0);
		int ver = fb_json_get_bool(obj, "verified", 0);
		free(obj);
		if (em[0] && ver) {
			if (prim || !email_out[0]) snprintf(email_out, cap, "%s", em);
			if (prim) return 1;
		}
		p = end + 1;
	}
	return email_out[0] != '\0';
}

static int exchange_social_code(const hw_app_http_req *req, const oauth_provider_cfg *cfg,
                                const char *code, fb_oauth_profile *prof) {
	memset(prof, 0, sizeof(*prof));
	char cid[256], csec[256], cb_uri[384];
	if (!load_provider_creds(cfg, cid, sizeof(cid), csec, sizeof(csec))) return -1;
	build_auth_callback_url(req, cfg->id, cb_uri, sizeof(cb_uri));

	char enc_cid[384], enc_csec[384], enc_code[512], enc_cb[512], form[2048];
	url_encode(cid, enc_cid, sizeof(enc_cid));
	url_encode(csec, enc_csec, sizeof(enc_csec));
	url_encode(code, enc_code, sizeof(enc_code));
	url_encode(cb_uri, enc_cb, sizeof(enc_cb));
	OPENSSL_cleanse(csec, sizeof(csec));

	snprintf(form, sizeof(form),
	         "grant_type=authorization_code&client_id=%s&client_secret=%s&code=%s&redirect_uri=%s",
	         enc_cid, enc_csec, enc_code, enc_cb);

	char token_url[256];
	if (strcmp(cfg->id, "google") == 0) {
		snprintf(token_url, sizeof(token_url), "https://oauth2.googleapis.com/token");
	} else if (strcmp(cfg->id, "discord") == 0) {
		snprintf(token_url, sizeof(token_url), "https://discord.com/api/oauth2/token");
	} else if (strcmp(cfg->id, "github") == 0) {
		snprintf(token_url, sizeof(token_url), "https://github.com/login/oauth/access_token");
	} else {
		char tenant[128] = "common";
		(void)env_nonempty("MICROSOFT_TENANT_ID", tenant, sizeof(tenant));
		char enc_tenant[192];
		url_encode(tenant, enc_tenant, sizeof(enc_tenant));
		snprintf(token_url, sizeof(token_url), "https://login.microsoftonline.com/%s/oauth2/v2.0/token", enc_tenant);
	}

	const char *tok_hdrs[2] = {
		"Content-Type: application/x-www-form-urlencoded",
		"Accept: application/json",
	};
	int status = 0;
	char *tresp = malloc(FB_HTTP_RESP_MAX);
	if (!tresp) return -1;
	int hrc = fb_oauth_http_request("POST", token_url, tok_hdrs, 2, form, strlen(form),
	                             &status, tresp, FB_HTTP_RESP_MAX);
	OPENSSL_cleanse(form, sizeof(form));
	OPENSSL_cleanse(enc_csec, sizeof(enc_csec));
	if (hrc != 0 || status < 200 || status >= 300) {
		free(tresp);
		return -1;
	}

	fb_json_get_string(tresp, "access_token", prof->access_token, sizeof(prof->access_token));
	fb_json_get_string(tresp, "refresh_token", prof->refresh_token, sizeof(prof->refresh_token));
	fb_json_get_string(tresp, "scope", prof->scope, sizeof(prof->scope));
	free(tresp);
	if (!prof->access_token[0]) return -1;

	char auth_hdr[1280];
	snprintf(auth_hdr, sizeof(auth_hdr), "Authorization: Bearer %s", prof->access_token);
	const char *info_hdrs[2] = { auth_hdr, "Accept: application/json" };

	const char *info_url = NULL;
	if (strcmp(cfg->id, "google") == 0) info_url = "https://openidconnect.googleapis.com/v1/userinfo";
	else if (strcmp(cfg->id, "discord") == 0) info_url = "https://discord.com/api/users/@me";
	else if (strcmp(cfg->id, "github") == 0) info_url = "https://api.github.com/user";
	else info_url = "https://graph.microsoft.com/v1.0/me";

	char *iresp = malloc(FB_HTTP_RESP_MAX);
	if (!iresp) return -1;
	status = 0;
	hrc = fb_oauth_http_request("GET", info_url, info_hdrs, 2, NULL, 0, &status, iresp, FB_HTTP_RESP_MAX);
	if (hrc != 0 || status < 200 || status >= 300) {
		free(iresp);
		return -1;
	}

	if (strcmp(cfg->id, "google") == 0) {
		(void)json_get_id_or_string(iresp, "sub", prof->account_id, sizeof(prof->account_id));
		fb_json_get_string(iresp, "email", prof->email, sizeof(prof->email));
		prof->email_verified = fb_json_get_bool(iresp, "email_verified", 0);
		fb_json_get_string(iresp, "name", prof->name, sizeof(prof->name));
		fb_json_get_string(iresp, "picture", prof->image, sizeof(prof->image));
	} else if (strcmp(cfg->id, "discord") == 0) {
		(void)json_get_id_or_string(iresp, "id", prof->account_id, sizeof(prof->account_id));
		fb_json_get_string(iresp, "email", prof->email, sizeof(prof->email));
		prof->email_verified = fb_json_get_bool(iresp, "verified", 0);
		if (fb_json_get_string(iresp, "global_name", prof->name, sizeof(prof->name)) != 1 || !prof->name[0]) {
			fb_json_get_string(iresp, "username", prof->name, sizeof(prof->name));
		}
		char avatar_hash[128] = { 0 };
		if (fb_json_get_string(iresp, "avatar", avatar_hash, sizeof(avatar_hash)) == 1 &&
		    avatar_hash[0] && prof->account_id[0]) {
			const char *ext = (strncmp(avatar_hash, "a_", 2) == 0) ? "gif" : "png";
			snprintf(prof->image, sizeof(prof->image),
			         "https://cdn.discordapp.com/avatars/%s/%s.%s",
			         prof->account_id, avatar_hash, ext);
		}
	} else if (strcmp(cfg->id, "github") == 0) {
		(void)json_get_id_or_string(iresp, "id", prof->account_id, sizeof(prof->account_id));
		if (fb_json_get_string(iresp, "name", prof->name, sizeof(prof->name)) != 1 || !prof->name[0]) {
			fb_json_get_string(iresp, "login", prof->name, sizeof(prof->name));
		}
		fb_json_get_string(iresp, "avatar_url", prof->image, sizeof(prof->image));
		fb_json_get_string(iresp, "email", prof->email, sizeof(prof->email));
		/* Always verify via /user/emails when primary email wasn't exposed directly. */
		char *eresp = malloc(FB_HTTP_RESP_MAX);
		if (eresp) {
			int est = 0;
			if (fb_oauth_http_request("GET", "https://api.github.com/user/emails", info_hdrs, 2,
			                       NULL, 0, &est, eresp, FB_HTTP_RESP_MAX) == 0 &&
			    est >= 200 && est < 300) {
				char verified_email[256] = { 0 };
				if (parse_github_primary_email(eresp, verified_email, sizeof(verified_email))) {
					snprintf(prof->email, sizeof(prof->email), "%s", verified_email);
					prof->email_verified = 1;
				}
			}
			free(eresp);
		}
	} else {
		/* Microsoft Graph */
		(void)json_get_id_or_string(iresp, "id", prof->account_id, sizeof(prof->account_id));
		fb_json_get_string(iresp, "displayName", prof->name, sizeof(prof->name));
		if (fb_json_get_string(iresp, "mail", prof->email, sizeof(prof->email)) != 1 || !prof->email[0]) {
			fb_json_get_string(iresp, "userPrincipalName", prof->email, sizeof(prof->email));
		}
		prof->email_verified = (prof->email[0] != '\0') ? 1 : 0;
	}

	free(iresp);
	return prof->account_id[0] ? 0 : -1;
}

static int parse_social_state_payload(const char *payload,
                                      char *provider, size_t provider_cap,
                                      int *mode_out,
                                      char *uid_out, size_t uid_cap,
                                      int64_t *exp_out,
                                      char *nonce_out, size_t nonce_cap,
                                      char *cb_out, size_t cb_cap,
                                      char *err_out, size_t err_cap) {
	/* Format: provider|mode|userId|exp|nonce|enc_cb|enc_err */
	const char *parts[7] = { 0 };
	size_t lens[7] = { 0 };
	const char *p = payload;
	for (int i = 0; i < 6; i++) {
		const char *bar = strchr(p, '|');
		if (!bar) return -1;
		parts[i] = p;
		lens[i] = (size_t)(bar - p);
		p = bar + 1;
	}
	parts[6] = p;
	lens[6] = strlen(p);

	if (lens[0] == 0 || lens[0] >= provider_cap) return -1;
	memcpy(provider, parts[0], lens[0]);
	provider[lens[0]] = '\0';

	if (lens[1] == 4 && memcmp(parts[1], "link", 4) == 0) *mode_out = FB_OAUTH_MODE_LINK;
	else if (lens[1] == 6 && memcmp(parts[1], "signin", 6) == 0) *mode_out = FB_OAUTH_MODE_SIGNIN;
	else return -1;

	if (lens[2] >= uid_cap) return -1;
	memcpy(uid_out, parts[2], lens[2]);
	uid_out[lens[2]] = '\0';

	char exp_s[32];
	if (lens[3] == 0 || lens[3] >= sizeof(exp_s)) return -1;
	memcpy(exp_s, parts[3], lens[3]);
	exp_s[lens[3]] = '\0';
	*exp_out = strtoll(exp_s, NULL, 10);

	if (lens[4] == 0 || lens[4] >= nonce_cap) return -1;
	memcpy(nonce_out, parts[4], lens[4]);
	nonce_out[lens[4]] = '\0';

	char enc_cb[512], enc_err[512];
	if (lens[5] >= sizeof(enc_cb) || lens[6] >= sizeof(enc_err)) return -1;
	memcpy(enc_cb, parts[5], lens[5]);
	enc_cb[lens[5]] = '\0';
	memcpy(enc_err, parts[6], lens[6]);
	enc_err[lens[6]] = '\0';

	char dec_cb[256], dec_err[256];
	url_decode(enc_cb, dec_cb, sizeof(dec_cb), 0);
	url_decode(enc_err, dec_err, sizeof(dec_err), 0);
	sanitize_relative_path(dec_cb, "/api/me/oauth/done?status=ok", cb_out, cb_cap);
	sanitize_relative_path(dec_err, "/api/me/oauth/done?status=error", err_out, err_cap);
	return 0;
}

static int handle_social_callback(fb_mod_state *st, const hw_app_http_req *req,
                                  const char *provider, hw_app_http_resp *resp) {
	const oauth_provider_cfg *cfg = find_social_provider(provider);
	if (!cfg) {
		(void)fb_http_set_json(resp, 404, "{\"error\":\"Unknown OAuth provider\"}");
		return 1;
	}

	add_state_cookie(resp, req, FB_OAUTH_COOKIE_SOCIAL, NULL, 1);

	char code[1024] = { 0 }, state_tok[2048] = { 0 }, oauth_err[128] = { 0 };
	if (req->query) {
		fb_query_param(req->query, "code", code, sizeof(code));
		fb_query_param(req->query, "state", state_tok, sizeof(state_tok));
		fb_query_param(req->query, "error", oauth_err, sizeof(oauth_err));
	}

	char err_cb[256] = "/api/me/oauth/done?status=error";
	char cb_url[256] = "/api/me/oauth/done?status=ok";
	char payload[1536] = { 0 };
	char st_prov[32] = { 0 }, st_uid[FB_ID_MAX] = { 0 }, st_nonce[64] = { 0 };
	int st_mode = FB_OAUTH_MODE_SIGNIN;
	int64_t st_exp = 0;
	int state_valid = 0;

	if (state_tok[0] &&
	    verify_payload_b64url(fb_accounts_auth_secret(), state_tok, payload, sizeof(payload)) == 0 &&
	    parse_social_state_payload(payload, st_prov, sizeof(st_prov), &st_mode,
	                               st_uid, sizeof(st_uid), &st_exp,
	                               st_nonce, sizeof(st_nonce),
	                               cb_url, sizeof(cb_url), err_cb, sizeof(err_cb)) == 0) {
		char cookie_raw[128] = { 0 }, cookie_nonce[128] = { 0 };
		int has_cookie = fb_cookie_extract(req, FB_OAUTH_COOKIE_SOCIAL, cookie_raw, sizeof(cookie_raw));
		url_decode(cookie_raw, cookie_nonce, sizeof(cookie_nonce), 0);
		int64_t now_sec = fb_wall_sec(st->host);
		if (has_cookie &&
		    strcmp(st_prov, provider) == 0 &&
		    now_sec <= st_exp &&
		    strlen(cookie_nonce) == strlen(st_nonce) &&
		    CRYPTO_memcmp(cookie_nonce, st_nonce, strlen(st_nonce)) == 0) {
			state_valid = 1;
		}
	}

	if (oauth_err[0]) {
		char msg[256];
		oauth_error_message(oauth_err, msg, sizeof(msg));
		redirect_with_error(resp, err_cb, oauth_err, msg);
		return 1;
	}
	if (!state_valid) {
		redirect_with_error(resp, err_cb, "state_mismatch", "Your sign-in timed out — try again");
		return 1;
	}
	if (!code[0]) {
		redirect_with_error(resp, err_cb, "oauth_code_missing", "Missing authorization code");
		return 1;
	}

	/* In link mode, confirm the same browser session cookie is active now. */
	if (st_mode == FB_OAUTH_MODE_LINK) {
		fb_account_user cur;
		if (fb_accounts_authenticate_cookie(st->host, req, &cur, NULL) != 1 ||
		    strcmp(cur.id, st_uid) != 0) {
			redirect_with_error(resp, err_cb, "unauthorized", "Sign in to Fracital first");
			return 1;
		}
	}

	fb_oauth_profile prof;
	if (exchange_social_code(req, cfg, code, &prof) != 0) {
		redirect_with_error(resp, err_cb, "oauth_exchange_failed", "Could not complete sign-in with provider");
		return 1;
	}

	char user_id[FB_ID_MAX] = { 0 };
	int rrc = resolve_or_create_oauth_user(st, cfg->id, st_mode, st_uid, &prof, user_id, sizeof(user_id));
	if (rrc == 1) {
		redirect_with_error(resp, err_cb, "account_already_linked_to_different_user",
		                    "This account is already linked to another Fracital account");
		return 1;
	}
	if (rrc == 2) {
		redirect_with_error(resp, err_cb, "email_already_exists",
		                    "An account with this email already exists — sign in with your password, then connect this service from your account page");
		return 1;
	}
	if (rrc != 0 || !user_id[0]) {
		redirect_with_error(resp, err_cb, "server_error", "Could not complete sign-in");
		return 1;
	}

	if (strcmp(cfg->id, "discord") == 0) {
		fb_role_sync_cfg rcfg;
		fb_role_sync_cfg_from_env(st->host, &rcfg);
		if (rcfg.guild_id[0]) {
			(void)fb_discord_sync_user_roles(st->host, &rcfg, user_id, prof.account_id, NULL);
		}
	}

	if (st_mode == FB_OAUTH_MODE_SIGNIN) {
		fb_account_session sess;
		const char *ua = fb_http_get_header(req, "User-Agent");
		if (fb_accounts_create_session(st->host, user_id, req->client_ip, ua, &sess) != 0) {
			redirect_with_error(resp, err_cb, "session_error", "Could not create session");
			return 1;
		}
		fb_accounts_add_session_cookie(resp, sess.token, 0);
	}

	redirect_to_url(resp, cb_url);
	return 1;
}

/* ---- Last.fm Web Auth ---- */

static void lastfm_api_sig(const char *const *keys, const char *const *vals, size_t count,
                           const char *secret, char hex_out[33]) {
	char raw[2048];
	size_t n = 0;
	for (size_t i = 0; i < count; i++) {
		int klen = snprintf(raw + n, sizeof(raw) - n, "%s%s", keys[i], vals[i]);
		if (klen < 0 || n + (size_t)klen >= sizeof(raw)) break;
		n += (size_t)klen;
	}
	(void)snprintf(raw + n, sizeof(raw) - n, "%s", secret);

	unsigned char digest[EVP_MAX_MD_SIZE];
	unsigned int dlen = 0;
	EVP_Digest(raw, strlen(raw), digest, &dlen, EVP_md5(), NULL);
	OPENSSL_cleanse(raw, sizeof(raw));

	static const char hex[] = "0123456789abcdef";
	for (unsigned int i = 0; i < 16 && i < dlen; i++) {
		hex_out[i * 2] = hex[digest[i] >> 4];
		hex_out[i * 2 + 1] = hex[digest[i] & 0x0F];
	}
	hex_out[32] = '\0';
}

static int lastfm_get_user_info(const char *key, const char *username,
                                char *realname_out, size_t realname_cap,
                                char *image_out, size_t image_cap,
                                int64_t *playcount_out) {
	if (realname_out && realname_cap > 0) realname_out[0] = '\0';
	if (image_out && image_cap > 0) image_out[0] = '\0';
	if (playcount_out) *playcount_out = 0;

	char enc_key[128], enc_user[192], url[512];
	url_encode(key, enc_key, sizeof(enc_key));
	url_encode(username, enc_user, sizeof(enc_user));
	snprintf(url, sizeof(url),
	         "https://ws.audioscrobbler.com/2.0/?method=user.getInfo&api_key=%s&user=%s&format=json",
	         enc_key, enc_user);

	const char *hdrs[1] = { "Accept: application/json" };
	char *buf = malloc(FB_HTTP_RESP_MAX);
	if (!buf) return -1;
	int status = 0;
	int hrc = fb_oauth_http_request("GET", url, hdrs, 1, NULL, 0, &status, buf, FB_HTTP_RESP_MAX);
	if (hrc != 0 || status < 200 || status >= 300) {
		free(buf);
		return -1;
	}

	char *uobj = NULL;
	if (fb_json_get_raw_alloc(buf, "user", &uobj, NULL, 32768) == 1 && uobj) {
		if (realname_out) fb_json_get_string(uobj, "realname", realname_out, realname_cap);
		if (playcount_out) {
			char pc[32] = { 0 };
			if (fb_json_get_string(uobj, "playcount", pc, sizeof(pc)) == 1 && pc[0]) {
				*playcount_out = strtoll(pc, NULL, 10);
			} else {
				(void)fb_json_get_int64(uobj, "playcount", playcount_out);
			}
		}
		if (image_out) {
			const char *vs = NULL, *ve = NULL;
			if (fb_json_find_field(uobj, "image", &vs, &ve) == 1 && vs && *vs == '[') {
				const char *p = vs;
				while (p < ve && (p = strstr(p, "\"#text\"")) != NULL && p < ve) {
					const char *colon = strchr(p, ':');
					if (!colon || colon >= ve) break;
					const char *q1 = strchr(colon, '"');
					if (!q1 || q1 >= ve) break;
					q1++;
					char tmp[512];
					size_t tn = 0;
					while (q1 < ve && *q1 != '"') {
						if (*q1 == '\\' && q1 + 1 < ve) q1++;
						if (tn + 1 < sizeof(tmp)) tmp[tn++] = *q1;
						q1++;
					}
					tmp[tn] = '\0';
					if (tmp[0]) snprintf(image_out, image_cap, "%s", tmp);
					p = q1 + 1;
				}
			}
		}
		free(uobj);
	}
	free(buf);
	return 0;
}

static int handle_lastfm_begin(fb_mod_state *st, const hw_app_http_req *req,
                               hw_app_http_resp *resp, int json_mode) {
	char lkey[128], lsec[128];
	if (!env_nonempty("LASTFM_API_KEY", lkey, sizeof(lkey)) ||
	    !env_nonempty("LASTFM_API_SECRET", lsec, sizeof(lsec))) {
		if (json_mode) {
			(void)fb_http_set_json(resp, 503, "{\"message\":\"Last.fm isn't configured on this server\"}");
		} else {
			redirect_with_error(resp, "/api/me/lastfm/done", "lastfm_unconfigured",
			                    "Last.fm isn't configured on this server");
		}
		return 1;
	}
	OPENSSL_cleanse(lsec, sizeof(lsec));

	char mode_str[32] = "signin";
	if (req->query) {
		char raw_m[32] = { 0 };
		if (fb_query_param(req->query, "mode", raw_m, sizeof(raw_m)) == 1 &&
		    strcasecmp(raw_m, "link") == 0) {
			snprintf(mode_str, sizeof(mode_str), "link");
		}
	}

	uint8_t nraw[12];
	if (RAND_bytes(nraw, (int)sizeof(nraw)) != 1) {
		(void)fb_http_set_json(resp, 500, "{\"message\":\"RNG failure\"}");
		return 1;
	}
	static const char hex[] = "0123456789abcdef";
	char nonce[25];
	for (size_t i = 0; i < 12; i++) {
		nonce[i * 2] = hex[nraw[i] >> 4];
		nonce[i * 2 + 1] = hex[nraw[i] & 0x0F];
	}
	nonce[24] = '\0';

	int64_t exp_sec = fb_wall_sec(st->host) + FB_OAUTH_FLOW_TTL_SEC;
	char payload[128], signed_cookie[256];
	snprintf(payload, sizeof(payload), "%s|%s|%lld", mode_str, nonce, (long long)exp_sec);
	if (sign_payload_b64url(fb_accounts_auth_secret(), payload, signed_cookie, sizeof(signed_cookie)) != 0) {
		(void)fb_http_set_json(resp, 500, "{\"message\":\"Could not sign Last.fm state\"}");
		return 1;
	}

	char own[256], cb[512], enc_key[192], enc_cb[768], auth_url[1280];
	build_own_origin(req, own, sizeof(own));
	snprintf(cb, sizeof(cb), "%s/api/auth/lastfm/callback/%s", own, nonce);
	url_encode(lkey, enc_key, sizeof(enc_key));
	url_encode(cb, enc_cb, sizeof(enc_cb));
	snprintf(auth_url, sizeof(auth_url),
	         "https://www.last.fm/api/auth/?api_key=%s&cb=%s", enc_key, enc_cb);

	add_state_cookie(resp, req, FB_OAUTH_COOKIE_LASTFM, signed_cookie, 0);

	if (json_mode) {
		char esc_url[2048], esc_cb[1024], out[3328];
		fb_json_escape(auth_url, esc_url, sizeof(esc_url));
		fb_json_escape(cb, esc_cb, sizeof(esc_cb));
		snprintf(out, sizeof(out), "{\"url\":\"%s\",\"callback\":\"%s\"}", esc_url, esc_cb);
		(void)fb_http_add_header(resp, "Cache-Control: no-store");
		(void)fb_http_set_json(resp, 200, out);
		return 1;
	}

	redirect_to_url(resp, auth_url);
	return 1;
}

static int handle_lastfm_callback(fb_mod_state *st, const hw_app_http_req *req,
                                  const char *url_nonce, hw_app_http_resp *resp) {
	add_state_cookie(resp, req, FB_OAUTH_COOKIE_LASTFM, NULL, 1);

	char cookie_raw[256] = { 0 }, cookie_val[256] = { 0 }, payload[128] = { 0 };
	int state_ok = 0;
	char mode_str[16] = { 0 }, ck_nonce[40] = { 0 };
	int64_t exp_sec = 0;
	if (fb_cookie_extract(req, FB_OAUTH_COOKIE_LASTFM, cookie_raw, sizeof(cookie_raw))) {
		url_decode(cookie_raw, cookie_val, sizeof(cookie_val), 0);
		if (verify_payload_b64url(fb_accounts_auth_secret(), cookie_val, payload, sizeof(payload)) == 0) {
			const char *b1 = strchr(payload, '|');
			const char *b2 = b1 ? strchr(b1 + 1, '|') : NULL;
			if (b1 && b2 && (size_t)(b1 - payload) < sizeof(mode_str) &&
			    (size_t)(b2 - (b1 + 1)) < sizeof(ck_nonce)) {
				memcpy(mode_str, payload, (size_t)(b1 - payload));
				mode_str[b1 - payload] = '\0';
				memcpy(ck_nonce, b1 + 1, (size_t)(b2 - (b1 + 1)));
				ck_nonce[b2 - (b1 + 1)] = '\0';
				exp_sec = strtoll(b2 + 1, NULL, 10);
				if (url_nonce[0] &&
				    strcmp(ck_nonce, url_nonce) == 0 &&
				    fb_wall_sec(st->host) <= exp_sec) {
					state_ok = 1;
				}
			}
		}
	}

	if (!state_ok) {
		redirect_with_error(resp, "/api/me/lastfm/done", "expired",
		                    "Your Last.fm sign-in expired — try again");
		return 1;
	}

	char tok[256] = { 0 };
	if (req->query) fb_query_param(req->query, "token", tok, sizeof(tok));
	if (!tok[0]) {
		redirect_with_error(resp, "/api/me/lastfm/done", "cancelled", "Last.fm sign-in was cancelled");
		return 1;
	}

	char lkey[128], lsec[128];
	if (!env_nonempty("LASTFM_API_KEY", lkey, sizeof(lkey)) ||
	    !env_nonempty("LASTFM_API_SECRET", lsec, sizeof(lsec))) {
		redirect_with_error(resp, "/api/me/lastfm/done", "unconfigured", "Last.fm isn't configured on this server");
		return 1;
	}

	const char *keys[3] = { "api_key", "method", "token" };
	const char *vals[3] = { lkey, "auth.getSession", tok };
	char api_sig[33];
	lastfm_api_sig(keys, vals, 3, lsec, api_sig);
	OPENSSL_cleanse(lsec, sizeof(lsec));

	char enc_key[192], enc_tok[384], url[1024];
	url_encode(lkey, enc_key, sizeof(enc_key));
	url_encode(tok, enc_tok, sizeof(enc_tok));
	snprintf(url, sizeof(url),
	         "https://ws.audioscrobbler.com/2.0/?method=auth.getSession"
	         "&api_key=%s&token=%s&api_sig=%s&format=json",
	         enc_key, enc_tok, api_sig);

	const char *hdrs[1] = { "Accept: application/json" };
	char *sresp = malloc(FB_HTTP_RESP_MAX);
	if (!sresp) {
		redirect_with_error(resp, "/api/me/lastfm/done", "oom", "Out of memory");
		return 1;
	}
	int status = 0;
	int hrc = fb_oauth_http_request("GET", url, hdrs, 1, NULL, 0, &status, sresp, FB_HTTP_RESP_MAX);
	if (hrc != 0 || status < 200 || status >= 300) {
		free(sresp);
		redirect_with_error(resp, "/api/me/lastfm/done", "failed", "Last.fm sign-in failed");
		return 1;
	}

	char lfm_name[128] = { 0 }, lfm_sk[256] = { 0 };
	char *sobj = NULL;
	if (fb_json_get_raw_alloc(sresp, "session", &sobj, NULL, 8192) == 1 && sobj) {
		fb_json_get_string(sobj, "name", lfm_name, sizeof(lfm_name));
		fb_json_get_string(sobj, "key", lfm_sk, sizeof(lfm_sk));
		free(sobj);
	}
	free(sresp);
	if (!lfm_name[0] || !lfm_sk[0]) {
		redirect_with_error(resp, "/api/me/lastfm/done", "failed", "Last.fm sign-in failed");
		return 1;
	}

	int mode = (strcmp(mode_str, "link") == 0) ? FB_OAUTH_MODE_LINK : FB_OAUTH_MODE_SIGNIN;
	fb_oauth_profile prof;
	memset(&prof, 0, sizeof(prof));
	snprintf(prof.account_id, sizeof(prof.account_id), "%s", lfm_name);
	snprintf(prof.access_token, sizeof(prof.access_token), "%s", lfm_sk);

	char existing_uid[FB_ID_MAX] = { 0 };
	int found_acct = find_account_user_id(st->host, "lastfm", lfm_name, existing_uid, sizeof(existing_uid));
	if (found_acct < 0) {
		redirect_with_error(resp, "/api/me/lastfm/done", "db_error", "Database unavailable");
		return 1;
	}

	if (mode == FB_OAUTH_MODE_LINK) {
		fb_account_user cur;
		if (fb_accounts_authenticate_cookie(st->host, req, &cur, NULL) != 1) {
			redirect_with_error(resp, "/api/me/lastfm/done", "unauthorized", "Sign in to Fracital first");
			return 1;
		}
		if (found_acct == 0 && strcmp(existing_uid, cur.id) != 0) {
			char msg[256];
			snprintf(msg, sizeof(msg), "@%s is already connected to another Fracital account", lfm_name);
			redirect_with_error(resp, "/api/me/lastfm/done", "conflict", msg);
			return 1;
		}
		/* One Last.fm account per user: remove any older link with another username. */
		const char *dp[2] = { cur.id, lfm_name };
		hw_app_pg_result dres;
		(void)fb_pg_exec(st->host,
		                 "DELETE FROM \"account\" WHERE \"userId\" = $1 "
		                 "AND \"providerId\" = 'lastfm' AND \"accountId\" <> $2",
		                 2, dp, &dres);
		fb_pg_result_free(&dres);

		if (upsert_account_row(st->host, cur.id, "lastfm", &prof) != 0) {
			redirect_with_error(resp, "/api/me/lastfm/done", "db_error", "Could not connect Last.fm");
			return 1;
		}
		redirect_to_url(resp, "/api/me/lastfm/done?status=ok");
		return 1;
	}

	/* Sign-in / create Last.fm account */
	char target_uid[FB_ID_MAX] = { 0 };
	if (found_acct == 0) {
		(void)upsert_account_row(st->host, existing_uid, "lastfm", &prof);
		snprintf(target_uid, sizeof(target_uid), "%s", existing_uid);
	} else {
		char realname[128] = { 0 }, img[512] = { 0 };
		(void)lastfm_get_user_info(lkey, lfm_name, realname, sizeof(realname), img, sizeof(img), NULL);

		char lc_name[128], placeholder_email[192];
		lowercase_str(lfm_name, lc_name, sizeof(lc_name));
		snprintf(placeholder_email, sizeof(placeholder_email), "%s@lastfm.invalid", lc_name);

		if (fb_accounts_gen_id(target_uid, sizeof(target_uid)) != 0) {
			redirect_with_error(resp, "/api/me/lastfm/done", "id_error", "Couldn't create your account");
			return 1;
		}
		const char *display = realname[0] ? realname : lfm_name;
		const char *up[4] = { target_uid, display, placeholder_email, img[0] ? img : NULL };
		hw_app_pg_result ures;
		if (fb_pg_exec(st->host,
		               "INSERT INTO \"user\" (id, name, email, \"emailVerified\", image, \"createdAt\", \"updatedAt\") "
		               "VALUES ($1, $2, $3, false, $4, NOW(), NOW())",
		               4, up, &ures) != 0) {
			fb_pg_result_free(&ures);
			redirect_with_error(resp, "/api/me/lastfm/done", "create_failed", "Couldn't create your account");
			return 1;
		}
		fb_pg_result_free(&ures);

		if (upsert_account_row(st->host, target_uid, "lastfm", &prof) != 0) {
			redirect_with_error(resp, "/api/me/lastfm/done", "create_failed", "Couldn't create your account");
			return 1;
		}
	}

	fb_account_session sess;
	const char *ua = fb_http_get_header(req, "User-Agent");
	if (fb_accounts_create_session(st->host, target_uid, req->client_ip, ua, &sess) != 0) {
		redirect_with_error(resp, "/api/me/lastfm/done", "session_error", "Could not create session");
		return 1;
	}
	fb_accounts_add_session_cookie(resp, sess.token, 0);
	redirect_to_url(resp, "/api/me/lastfm/done?status=ok");
	return 1;
}

static int handle_lastfm_refresh(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user u;
	int auth_rc = fb_accounts_authenticate_req(st->host, req, &u, NULL);
	if (auth_rc != 1) {
		(void)fb_http_set_json(resp, auth_rc == -1 ? 503 : 401,
		                       auth_rc == -1 ? "{\"error\":\"Accounts unavailable\",\"code\":\"accounts_unavailable\"}"
		                                     : "{\"error\":\"Not signed in\"}");
		return 1;
	}

	const char *p[1] = { u.id };
	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "SELECT \"accountId\", COALESCE(\"accessToken\", '') FROM \"account\" "
	               "WHERE \"userId\" = $1 AND \"providerId\" = 'lastfm' LIMIT 1",
	               1, p, &res) != 0) {
		fb_pg_result_free(&res);
		(void)fb_http_set_json(resp, 503, "{\"error\":\"Accounts unavailable\",\"code\":\"accounts_unavailable\"}");
		return 1;
	}
	if (res.row_count == 0 || res.rows[0].col_count < 2 || !res.rows[0].cols[0] || !res.rows[0].cols[0][0]) {
		fb_pg_result_free(&res);
		(void)fb_http_set_json(resp, 409, "{\"error\":\"Connect Last.fm first\"}");
		return 1;
	}
	char username[128], sk[256];
	snprintf(username, sizeof(username), "%s", res.rows[0].cols[0]);
	snprintf(sk, sizeof(sk), "%s", res.rows[0].cols[1] ? res.rows[0].cols[1] : "");
	fb_pg_result_free(&res);

	char image[512] = { 0 };
	int64_t playcount = 0;
	char lkey[128];
	if (env_nonempty("LASTFM_API_KEY", lkey, sizeof(lkey))) {
		(void)lastfm_get_user_info(lkey, username, NULL, 0, image, sizeof(image), &playcount);
	}

	char eu[192], eimg[768], out[1280];
	fb_json_escape(username, eu, sizeof(eu));
	fb_json_escape(image, eimg, sizeof(eimg));
	snprintf(out, sizeof(out),
	         "{\"lastfm\":{\"username\":\"%s\",\"image\":\"%s\",\"playcount\":%lld,"
	         "\"url\":\"https://www.last.fm/user/%s\",\"needsReconnect\":%s}}",
	         eu, eimg, (long long)playcount, eu, sk[0] ? "false" : "true");
	(void)fb_http_set_json(resp, 200, out);
	return 1;
}

/* ---- Terbium Accounts ---- */

static int handle_terbium_signin(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	char tb_base[256];
	if (!env_nonempty("TERBIUM_AUTH_URL", tb_base, sizeof(tb_base))) {
		(void)fb_http_set_json(resp, 404, "{\"message\":\"Terbium sign-in isn't enabled on this server\"}");
		return 1;
	}
	size_t blen = strlen(tb_base);
	while (blen > 0 && tb_base[blen - 1] == '/') tb_base[--blen] = '\0';

	if (!req->body || req->body_len == 0 || req->body_len > 8192) {
		(void)fb_http_set_json(resp, 400, "{\"message\":\"Missing JSON body\"}");
		return 1;
	}
	char *body = malloc(req->body_len + 1);
	if (!body) {
		(void)fb_http_set_json(resp, 500, "{\"message\":\"Out of memory\"}");
		return 1;
	}
	memcpy(body, req->body, req->body_len);
	body[req->body_len] = '\0';

	char raw_email[256] = { 0 }, password[208] = { 0 }, mode_str[16] = "signin";
	fb_json_get_string(body, "email", raw_email, sizeof(raw_email));
	fb_json_get_string(body, "password", password, sizeof(password));
	fb_json_get_string(body, "mode", mode_str, sizeof(mode_str));
	free(body);

	char email[256];
	lowercase_str(raw_email, email, sizeof(email));
	if (!email[0] || !password[0]) {
		OPENSSL_cleanse(password, sizeof(password));
		(void)fb_http_set_json(resp, 400, "{\"message\":\"Email and password are required\"}");
		return 1;
	}

	int mode = (strcmp(mode_str, "link") == 0) ? FB_OAUTH_MODE_LINK : FB_OAUTH_MODE_SIGNIN;
	fb_account_user cur_user;
	memset(&cur_user, 0, sizeof(cur_user));
	if (mode == FB_OAUTH_MODE_LINK) {
		int auth_rc = fb_accounts_authenticate_cookie(st->host, req, &cur_user, NULL);
		if (auth_rc != 1) {
			OPENSSL_cleanse(password, sizeof(password));
			(void)fb_http_set_json(resp, auth_rc == -1 ? 503 : 401,
			                       auth_rc == -1 ? "{\"message\":\"Accounts unavailable\",\"code\":\"accounts_unavailable\"}"
			                                     : "{\"message\":\"Sign in to Fracital first\"}");
			return 1;
		}
	}

	char origin[256];
	if (env_nonempty("BETTER_AUTH_URL", origin, sizeof(origin))) {
		size_t on = strlen(origin);
		while (on > 0 && origin[on - 1] == '/') origin[--on] = '\0';
	} else {
		snprintf(origin, sizeof(origin), "%s", tb_base);
	}

	char esc_email[384], esc_pw[384], req_body[1024], origin_hdr[320], tb_url[320];
	fb_json_escape(email, esc_email, sizeof(esc_email));
	fb_json_escape(password, esc_pw, sizeof(esc_pw));
	OPENSSL_cleanse(password, sizeof(password));
	snprintf(req_body, sizeof(req_body),
	         "{\"email\":\"%s\",\"password\":\"%s\",\"rememberMe\":false}",
	         esc_email, esc_pw);
	OPENSSL_cleanse(esc_pw, sizeof(esc_pw));

	snprintf(origin_hdr, sizeof(origin_hdr), "Origin: %s", origin);
	snprintf(tb_url, sizeof(tb_url), "%s/api/auth/sign-in/email", tb_base);
	const char *hdrs[3] = {
		"Content-Type: application/json",
		"Accept: application/json",
		origin_hdr,
	};

	char *tresp = malloc(FB_HTTP_RESP_MAX);
	if (!tresp) {
		OPENSSL_cleanse(req_body, sizeof(req_body));
		(void)fb_http_set_json(resp, 500, "{\"message\":\"Out of memory\"}");
		return 1;
	}
	int status = 0;
	int hrc = fb_oauth_http_request("POST", tb_url, hdrs, 3, req_body, strlen(req_body),
	                             &status, tresp, FB_HTTP_RESP_MAX);
	OPENSSL_cleanse(req_body, sizeof(req_body));
	if (hrc != 0) {
		free(tresp);
		(void)fb_http_set_json(resp, 502, "{\"message\":\"Terbium Accounts are unavailable right now. Try again later.\"}");
		return 1;
	}
	if (status == 400 || status == 401 || status == 403) {
		free(tresp);
		(void)fb_http_set_json(resp, 401, "{\"message\":\"Wrong Terbium email or password\"}");
		return 1;
	}
	if (status < 200 || status >= 300) {
		free(tresp);
		(void)fb_http_set_json(resp, 502, "{\"message\":\"Terbium Accounts are unavailable right now. Try again later.\"}");
		return 1;
	}

	char *uobj = NULL;
	char tb_id[128] = { 0 }, tb_email[256] = { 0 }, tb_name[128] = { 0 }, tb_img[512] = { 0 };
	int tb_verified = 0;
	if (fb_json_get_raw_alloc(tresp, "user", &uobj, NULL, 16384) == 1 && uobj) {
		(void)json_get_id_or_string(uobj, "id", tb_id, sizeof(tb_id));
		fb_json_get_string(uobj, "email", tb_email, sizeof(tb_email));
		fb_json_get_string(uobj, "name", tb_name, sizeof(tb_name));
		fb_json_get_string(uobj, "image", tb_img, sizeof(tb_img));
		tb_verified = fb_json_get_bool(uobj, "emailVerified", 0);
		free(uobj);
	}
	free(tresp);
	if (!tb_id[0] || !tb_email[0]) {
		(void)fb_http_set_json(resp, 502, "{\"message\":\"Unexpected Terbium response\"}");
		return 1;
	}

	char tb_email_lc[256];
	lowercase_str(tb_email, tb_email_lc, sizeof(tb_email_lc));

	char existing_uid[FB_ID_MAX] = { 0 };
	int found_acct = find_account_user_id(st->host, "terbium", tb_id, existing_uid, sizeof(existing_uid));
	if (found_acct < 0) {
		(void)fb_http_set_json(resp, 503, "{\"message\":\"Accounts unavailable\",\"code\":\"accounts_unavailable\"}");
		return 1;
	}

	fb_oauth_profile prof;
	memset(&prof, 0, sizeof(prof));
	snprintf(prof.account_id, sizeof(prof.account_id), "%s", tb_id);

	if (mode == FB_OAUTH_MODE_LINK) {
		if (found_acct == 0 && strcmp(existing_uid, cur_user.id) != 0) {
			(void)fb_http_set_json(resp, 409,
			                       "{\"message\":\"That Terbium account is already connected to another Fracital account\"}");
			return 1;
		}
		if (upsert_account_row(st->host, cur_user.id, "terbium", &prof) != 0) {
			(void)fb_http_set_json(resp, 500, "{\"message\":\"Could not connect Terbium\"}");
			return 1;
		}
		(void)fb_http_set_json(resp, 200, "{\"ok\":true}");
		return 1;
	}

	char target_uid[FB_ID_MAX] = { 0 };
	if (found_acct == 0) {
		snprintf(target_uid, sizeof(target_uid), "%s", existing_uid);
	} else {
		/* Never merge into an existing account by email alone: owner must link it. */
		const char *ep[1] = { tb_email_lc };
		hw_app_pg_result eres;
		if (fb_pg_exec(st->host, "SELECT id FROM \"user\" WHERE lower(email) = $1 LIMIT 1",
		               1, ep, &eres) != 0) {
			fb_pg_result_free(&eres);
			(void)fb_http_set_json(resp, 503, "{\"message\":\"Accounts unavailable\",\"code\":\"accounts_unavailable\"}");
			return 1;
		}
		int email_taken = (eres.row_count > 0);
		fb_pg_result_free(&eres);
		if (email_taken) {
			(void)fb_http_set_json(resp, 409,
			                       "{\"message\":\"A Fracital Account already uses this email. Sign in to it, then connect Terbium from your account page.\"}");
			return 1;
		}

		if (fb_accounts_gen_id(target_uid, sizeof(target_uid)) != 0) {
			(void)fb_http_set_json(resp, 500, "{\"message\":\"Couldn't create your account\"}");
			return 1;
		}
		const char *display = tb_name[0] ? tb_name : tb_email_lc;
		const char *up[5] = { target_uid, display, tb_email_lc, tb_verified ? "true" : "false",
		                      tb_img[0] ? tb_img : NULL };
		hw_app_pg_result ures;
		if (fb_pg_exec(st->host,
		               "INSERT INTO \"user\" (id, name, email, \"emailVerified\", image, \"createdAt\", \"updatedAt\") "
		               "VALUES ($1, $2, $3, $4::boolean, $5, NOW(), NOW())",
		               5, up, &ures) != 0) {
			fb_pg_result_free(&ures);
			(void)fb_http_set_json(resp, 500, "{\"message\":\"Couldn't create your account\"}");
			return 1;
		}
		fb_pg_result_free(&ures);

		if (upsert_account_row(st->host, target_uid, "terbium", &prof) != 0) {
			(void)fb_http_set_json(resp, 500, "{\"message\":\"Couldn't create your account\"}");
			return 1;
		}
	}

	fb_account_session sess;
	const char *ua = fb_http_get_header(req, "User-Agent");
	if (fb_accounts_create_session(st->host, target_uid, req->client_ip, ua, &sess) != 0) {
		(void)fb_http_set_json(resp, 500, "{\"message\":\"Could not create session\"}");
		return 1;
	}
	fb_accounts_add_session_cookie(resp, sess.token, 0);
	(void)fb_http_set_json(resp, 200, "{\"ok\":true}");
	return 1;
}

/* ---- HTTP Route Dispatchers ---- */

int fb_oauth_providers_on_auth_http(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	if (!st || !req || !req->path || !resp) return 0;
	const char *method = req->method ? req->method : "GET";
	const char *path = req->path;

	if (strcasecmp(method, "POST") == 0 && strcmp(path, "/api/auth/sign-in/social") == 0) {
		return handle_social_start(st, req, resp, FB_OAUTH_MODE_SIGNIN);
	}
	if (strcasecmp(method, "POST") == 0 && strcmp(path, "/api/auth/link-social") == 0) {
		return handle_social_start(st, req, resp, FB_OAUTH_MODE_LINK);
	}
	if (strcasecmp(method, "GET") == 0 && strncmp(path, "/api/auth/callback/", 19) == 0 && path[19] != '\0') {
		return handle_social_callback(st, req, path + 19, resp);
	}
	if (strcasecmp(method, "GET") == 0 && strcmp(path, "/api/auth/lastfm/start") == 0) {
		return handle_lastfm_begin(st, req, resp, 0);
	}
	if (strcasecmp(method, "GET") == 0 && strcmp(path, "/api/auth/lastfm/url") == 0) {
		return handle_lastfm_begin(st, req, resp, 1);
	}
	if (strcasecmp(method, "GET") == 0 && strncmp(path, "/api/auth/lastfm/callback/", 26) == 0 && path[26] != '\0') {
		return handle_lastfm_callback(st, req, path + 26, resp);
	}
	if (strcasecmp(method, "POST") == 0 && strcmp(path, "/api/auth/terbium/sign-in") == 0) {
		return handle_terbium_signin(st, req, resp);
	}
	return 0;
}

int fb_oauth_providers_on_me_http(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	if (!st || !req || !req->path || !resp) return 0;
	const char *method = req->method ? req->method : "GET";
	const char *path = req->path;

	if (strcmp(path, "/api/me/oauth/done") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_popup_done(req, resp, "fracital:oauth", "Sign in");
		(void)fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strcmp(path, "/api/me/lastfm/done") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_popup_done(req, resp, "fracital:lastfm", "Last.fm");
		(void)fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strcmp(path, "/api/me/lastfm/refresh") == 0) {
		if (strcasecmp(method, "POST") == 0) return handle_lastfm_refresh(st, req, resp);
		(void)fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strcmp(path, "/api/me/lastfm") == 0) {
		if (strcasecmp(method, "DELETE") == 0) {
			return fb_accounts_handle_disconnect_provider(st, req, "lastfm", resp);
		}
		(void)fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	return 0;
}

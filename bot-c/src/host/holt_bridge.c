/*
 * holt_bridge.c - HMAC-SHA256 X-Holt-Signature signer/verifier and HTTP POST
 * relay forwarding Discord chat-bridge events to Holt.
 *
 * Matches Fracital's holt-hook protocol:
 *   X-Holt-Signature: t=<unix_sec>,v1=<base64url(HMAC-SHA256(secret, "<t>.<body>"))>
 */
#define _POSIX_C_SOURCE 200809L

#include "bot_host.h"

#include <ctype.h>
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include <curl/curl.h>
#include <openssl/crypto.h>
#include <openssl/evp.h>
#include <openssl/params.h>

struct fb_holt_bridge {
	char *endpoint_url;
	char *secret;
	long timeout_ms;
	fb_holt_http_post_fn http_post_fn;
	void *http_post_ud;
	int64_t (*now_sec_fn)(void *clock_ud);
	void *clock_ud;
};

static void set_err(char *err, size_t err_cap, const char *msg) {
	if (err && err_cap > 0) {
		snprintf(err, err_cap, "%s", msg ? msg : "unknown error");
	}
}

/* Base64url encoding without '=' padding (RFC 4648 section 5). */
static size_t base64url_encode(const uint8_t *in, size_t in_len, char *out, size_t out_cap) {
	static const char tbl[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
	size_t pos = 0;
	for (size_t i = 0; i < in_len; i += 3) {
		uint32_t v = ((uint32_t)in[i]) << 16;
		size_t rem = in_len - i;
		if (rem > 1) {
			v |= ((uint32_t)in[i + 1]) << 8;
		}
		if (rem > 2) {
			v |= (uint32_t)in[i + 2];
		}

		size_t out_chars = (rem == 1) ? 2 : (rem == 2 ? 3 : 4);
		if (pos + out_chars >= out_cap) {
			return 0;
		}
		out[pos++] = tbl[(v >> 18) & 0x3F];
		out[pos++] = tbl[(v >> 12) & 0x3F];
		if (out_chars >= 3) {
			out[pos++] = tbl[(v >> 6) & 0x3F];
		}
		if (out_chars >= 4) {
			out[pos++] = tbl[v & 0x3F];
		}
	}
	if (pos >= out_cap) {
		return 0;
	}
	out[pos] = '\0';
	return pos;
}

static int compute_v1_b64url(const char *secret, const char *body, size_t body_len,
                             int64_t t_sec, char out_b64[64]) {
	if (!secret || !body) {
		return -1;
	}
	char prefix[32];
	int prefix_len = snprintf(prefix, sizeof(prefix), "%" PRId64 ".", t_sec);
	if (prefix_len <= 0 || (size_t)prefix_len >= sizeof(prefix)) {
		return -1;
	}

	EVP_MAC *mac_alg = EVP_MAC_fetch(NULL, "HMAC", NULL);
	if (!mac_alg) {
		return -1;
	}
	EVP_MAC_CTX *mctx = EVP_MAC_CTX_new(mac_alg);
	if (!mctx) {
		EVP_MAC_free(mac_alg);
		return -1;
	}

	OSSL_PARAM params[2];
	params[0] = OSSL_PARAM_construct_utf8_string("digest", (char *)"SHA256", 0);
	params[1] = OSSL_PARAM_construct_end();

	uint8_t mac[EVP_MAX_MD_SIZE];
	size_t mac_len = 0;
	int ok = 1;
	if (EVP_MAC_init(mctx, (const unsigned char *)secret, strlen(secret), params) != 1 ||
	    EVP_MAC_update(mctx, (const unsigned char *)prefix, (size_t)prefix_len) != 1 ||
	    (body_len > 0 && EVP_MAC_update(mctx, (const unsigned char *)body, body_len) != 1) ||
	    EVP_MAC_final(mctx, mac, &mac_len, sizeof(mac)) != 1 || mac_len != 32) {
		ok = 0;
	}
	EVP_MAC_CTX_free(mctx);
	EVP_MAC_free(mac_alg);
	if (!ok) {
		return -1;
	}

	if (base64url_encode(mac, mac_len, out_b64, 64) == 0) {
		return -1;
	}
	return 0;
}

int fb_holt_sign(const char *secret, const char *body, size_t body_len,
                 int64_t now_sec, char *out_hdr, size_t out_cap) {
	if (!secret || !body || !out_hdr || out_cap == 0) {
		return -1;
	}
	char v1[64];
	if (compute_v1_b64url(secret, body, body_len, now_sec, v1) != 0) {
		return -1;
	}
	int n = snprintf(out_hdr, out_cap, "t=%" PRId64 ",v1=%s", now_sec, v1);
	if (n < 0 || (size_t)n >= out_cap) {
		return -1;
	}
	return 0;
}

int fb_holt_verify(const char *secret, const char *body, size_t body_len,
                   const char *sig_hdr, int64_t now_sec, int64_t max_skew_sec) {
	if (!secret || !body || !sig_hdr || sig_hdr[0] == '\0') {
		return 0;
	}
	if (max_skew_sec <= 0) {
		max_skew_sec = FB_HOLT_DEFAULT_MAX_SKEW_SEC;
	}

	int has_t = 0;
	int has_v1 = 0;
	int64_t parsed_t = 0;
	char parsed_v1[128] = {0};

	const char *p = sig_hdr;
	while (*p) {
		while (*p == ' ' || *p == '\t' || *p == ',') {
			p++;
		}
		if (!*p) {
			break;
		}
		const char *eq = strchr(p, '=');
		if (!eq) {
			return 0;
		}
		const char *comma = strchr(eq + 1, ',');
		size_t key_len = (size_t)(eq - p);
		const char *val = eq + 1;
		size_t val_len = comma ? (size_t)(comma - val) : strlen(val);

		while (val_len > 0 && (val[val_len - 1] == ' ' || val[val_len - 1] == '\t')) {
			val_len--;
		}

		if (key_len == 1 && p[0] == 't') {
			char tbuf[32];
			if (val_len == 0 || val_len >= sizeof(tbuf)) {
				return 0;
			}
			memcpy(tbuf, val, val_len);
			tbuf[val_len] = '\0';
			char *endptr = NULL;
			long long tv = strtoll(tbuf, &endptr, 10);
			if (!endptr || *endptr != '\0') {
				return 0;
			}
			parsed_t = (int64_t)tv;
			has_t = 1;
		} else if (key_len == 2 && p[0] == 'v' && p[1] == '1') {
			if (val_len == 0 || val_len >= sizeof(parsed_v1)) {
				return 0;
			}
			memcpy(parsed_v1, val, val_len);
			parsed_v1[val_len] = '\0';
			has_v1 = 1;
		}

		p = comma ? (comma + 1) : (val + val_len);
	}

	if (!has_t || !has_v1) {
		return 0;
	}

	int64_t diff = now_sec - parsed_t;
	if (diff < 0) {
		diff = -diff;
	}
	if (diff > max_skew_sec) {
		return 0;
	}

	char expected_v1[64];
	if (compute_v1_b64url(secret, body, body_len, parsed_t, expected_v1) != 0) {
		return 0;
	}

	size_t expected_len = strlen(expected_v1);
	size_t given_len = strlen(parsed_v1);
	if (expected_len != given_len) {
		return 0;
	}
	return CRYPTO_memcmp(expected_v1, parsed_v1, expected_len) == 0 ? 1 : 0;
}

static size_t curl_discard_cb(char *ptr, size_t size, size_t nmemb, void *ud) {
	(void)ptr;
	(void)ud;
	return size * nmemb;
}

static int default_curl_post(const fb_holt_bridge *bridge, const char *sig_hdr,
                             const char *body, size_t body_len,
                             long *http_status_out, char *err, size_t err_cap) {
	CURL *curl = curl_easy_init();
	if (!curl) {
		set_err(err, err_cap, "curl_easy_init failed");
		return -1;
	}

	struct curl_slist *hdrs = NULL;
	hdrs = curl_slist_append(hdrs, "Content-Type: application/json");

	char sig_line[256];
	snprintf(sig_line, sizeof(sig_line), "X-Holt-Signature: %s", sig_hdr);
	hdrs = curl_slist_append(hdrs, sig_line);

	curl_easy_setopt(curl, CURLOPT_URL, bridge->endpoint_url);
	curl_easy_setopt(curl, CURLOPT_HTTPHEADER, hdrs);
	curl_easy_setopt(curl, CURLOPT_POST, 1L);
	curl_easy_setopt(curl, CURLOPT_POSTFIELDS, body);
	curl_easy_setopt(curl, CURLOPT_POSTFIELDSIZE_LARGE, (curl_off_t)body_len);
	curl_easy_setopt(curl, CURLOPT_TIMEOUT_MS, bridge->timeout_ms);
	curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
	curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, curl_discard_cb);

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
		if (err && err_cap > 0) {
			snprintf(err, err_cap, "holt bridge curl error: %s", curl_easy_strerror(cres));
		}
		return -1;
	}
	return 0;
}

fb_holt_bridge *fb_holt_bridge_create(const fb_holt_bridge_cfg *cfg) {
	if (!cfg || !cfg->endpoint_url || !cfg->endpoint_url[0] || !cfg->secret || !cfg->secret[0]) {
		return NULL;
	}
	fb_holt_bridge *b = calloc(1, sizeof(*b));
	if (!b) {
		return NULL;
	}
	b->endpoint_url = strdup(cfg->endpoint_url);
	b->secret = strdup(cfg->secret);
	if (!b->endpoint_url || !b->secret) {
		fb_holt_bridge_destroy(b);
		return NULL;
	}
	b->timeout_ms = (cfg->timeout_ms > 0) ? cfg->timeout_ms : 5000L;
	b->http_post_fn = cfg->http_post_fn;
	b->http_post_ud = cfg->http_post_ud;
	b->now_sec_fn = cfg->now_sec_fn;
	b->clock_ud = cfg->clock_ud;
	return b;
}

void fb_holt_bridge_destroy(fb_holt_bridge *bridge) {
	if (!bridge) {
		return;
	}
	free(bridge->endpoint_url);
	free(bridge->secret);
	free(bridge);
}

int fb_holt_bridge_forward_event(fb_holt_bridge *bridge,
                                 const char *event_type,
                                 const char *payload_json,
                                 size_t payload_len,
                                 char *err,
                                 size_t err_cap) {
	if (!bridge || !payload_json) {
		set_err(err, err_cap, "invalid arguments to fb_holt_bridge_forward_event");
		return -1;
	}

	char *envelope = NULL;
	const char *body = payload_json;
	size_t body_len = payload_len;

	if (event_type && event_type[0] != '\0') {
		size_t et_len = strlen(event_type);
		size_t cap = et_len + payload_len + 32;
		envelope = malloc(cap);
		if (!envelope) {
			set_err(err, err_cap, "out of memory building holt event envelope");
			return -1;
		}
		int n = snprintf(envelope, cap, "{\"t\":\"%s\",\"d\":%.*s}",
		                 event_type, (int)payload_len, payload_json);
		if (n < 0 || (size_t)n >= cap) {
			free(envelope);
			set_err(err, err_cap, "failed formatting holt event envelope");
			return -1;
		}
		body = envelope;
		body_len = (size_t)n;
	}

	int64_t now_sec = bridge->now_sec_fn ? bridge->now_sec_fn(bridge->clock_ud) : (int64_t)time(NULL);
	char sig_hdr[160];
	if (fb_holt_sign(bridge->secret, body, body_len, now_sec, sig_hdr, sizeof(sig_hdr)) != 0) {
		free(envelope);
		set_err(err, err_cap, "failed signing holt event");
		return -1;
	}

	long status = 0;
	int rc;
	if (bridge->http_post_fn) {
		rc = bridge->http_post_fn(bridge->http_post_ud, bridge->endpoint_url, sig_hdr,
		                          body, body_len, &status, err, err_cap);
	} else {
		rc = default_curl_post(bridge, sig_hdr, body, body_len, &status, err, err_cap);
	}
	free(envelope);

	if (rc != 0) {
		return -1;
	}
	if (status < 200 || status >= 300) {
		if (err && err_cap > 0) {
			snprintf(err, err_cap, "holt bridge rejected event with HTTP %ld", status);
		}
		return -1;
	}
	return 0;
}

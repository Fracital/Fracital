/*
 * accounts_auth.c - Fracital Accounts & Session HTTP APIs in C11.
 *
 * Ports better-auth compatible scrypt password hashing/verification,
 * HMAC-SHA256 signed session cookies, parameterized Postgres account/session
 * queries, Discord OAuth2 start/callback/unlink flows, and HMR-surviving
 * single-use OAuth CSRF state nonces.
 */
#define _POSIX_C_SOURCE 200809L

#include "module_internal.h"

#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <time.h>

#include <openssl/crypto.h>
#include <openssl/evp.h>
#include <openssl/hmac.h>
#include <openssl/rand.h>

/* ---- Internal hex / URL / ID helpers ---- */

static void bytes_to_hex(const uint8_t *in, size_t len, char *out) {
	static const char hex[] = "0123456789abcdef";
	for (size_t i = 0; i < len; i++) {
		out[i * 2] = hex[in[i] >> 4];
		out[i * 2 + 1] = hex[in[i] & 0x0F];
	}
	out[len * 2] = '\0';
}

static int hex_nibble(char c) {
	if (c >= '0' && c <= '9') return c - '0';
	if (c >= 'a' && c <= 'f') return 10 + (c - 'a');
	if (c >= 'A' && c <= 'F') return 10 + (c - 'A');
	return -1;
}

static int hex_to_bytes(const char *hex, size_t hex_len, uint8_t *out, size_t out_len) {
	if (!hex || !out || hex_len != out_len * 2) return -1;
	for (size_t i = 0; i < out_len; i++) {
		int hi = hex_nibble(hex[i * 2]);
		int lo = hex_nibble(hex[i * 2 + 1]);
		if (hi < 0 || lo < 0) return -1;
		out[i] = (uint8_t)((hi << 4) | lo);
	}
	return 0;
}

static void url_decode_str(const char *src, char *dst, size_t dst_cap) {
	if (!dst || dst_cap == 0) return;
	if (!src) {
		dst[0] = '\0';
		return;
	}
	size_t n = 0;
	for (const char *p = src; *p && n + 1 < dst_cap; p++) {
		if (*p == '%' && isxdigit((unsigned char)p[1]) && isxdigit((unsigned char)p[2])) {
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

static int gen_random_id(char *out, size_t out_cap) {
	if (!out || out_cap < 33) return -1;
	uint8_t buf[16];
	if (RAND_bytes(buf, (int)sizeof(buf)) != 1) return -1;
	bytes_to_hex(buf, sizeof(buf), out);
	return 0;
}

static const char *auth_secret_env(void) {
	const char *s = getenv("BETTER_AUTH_SECRET");
	return (s && s[0]) ? s : NULL;
}

static int parse_pg_bool(const char *val) {
	if (!val || !val[0]) return 0;
	return (val[0] == 't' || val[0] == 'T' || strcmp(val, "1") == 0 || strcasecmp(val, "true") == 0) ? 1 : 0;
}

static int is_valid_email(const char *email) {
	if (!email) return 0;
	size_t len = strlen(email);
	if (len < 3 || len > 254) return 0;
	const char *at = strchr(email, '@');
	if (!at || at == email || !at[1]) return 0;
	if (strchr(at + 1, '@') != NULL) return 0;
	if (strchr(at + 1, '.') == NULL) return 0;
	for (size_t i = 0; i < len; i++) {
		unsigned char c = (unsigned char)email[i];
		if (c <= 0x20 || c >= 0x7F) return 0;
	}
	return 1;
}

static void lowercase_copy(const char *src, char *dst, size_t dst_cap) {
	if (!dst || dst_cap == 0) return;
	size_t n = 0;
	if (src) {
		while (*src && isspace((unsigned char)*src)) src++;
		for (; *src && n + 1 < dst_cap; src++) {
			dst[n++] = (char)tolower((unsigned char)*src);
		}
		while (n > 0 && isspace((unsigned char)dst[n - 1])) n--;
	}
	dst[n] = '\0';
}

static void format_iso8601(int64_t epoch_sec, char *out, size_t out_cap) {
	time_t t = (time_t)epoch_sec;
	struct tm gmt;
	gmtime_r(&t, &gmt);
	strftime(out, out_cap, "%Y-%m-%dT%H:%M:%SZ", &gmt);
}

/* ---- Password hashing & verification (OpenSSL 3.x EVP_PBE_scrypt) ---- */

int fb_password_hash(const char *password, char *out, size_t out_cap) {
	if (!password || !password[0] || !out || out_cap < (FB_SCRYPT_SALT_BYTES * 2 + 1 + FB_SCRYPT_DK_BYTES * 2 + 1)) {
		return -1;
	}
	uint8_t salt_raw[FB_SCRYPT_SALT_BYTES];
	if (RAND_bytes(salt_raw, (int)sizeof(salt_raw)) != 1) {
		return -1;
	}
	char salt_hex[FB_SCRYPT_SALT_BYTES * 2 + 1];
	bytes_to_hex(salt_raw, sizeof(salt_raw), salt_hex);

	/*
	 * better-auth passes the lowercase hex string of the 16-byte salt directly
	 * as the UTF-8 salt bytes to Node's crypto.scrypt(pw, saltHex, 64, N=16384, r=16, p=1).
	 */
	uint8_t dk[FB_SCRYPT_DK_BYTES];
	if (EVP_PBE_scrypt(password, strlen(password),
	                   (const unsigned char *)salt_hex, strlen(salt_hex),
	                   FB_SCRYPT_N, FB_SCRYPT_R, FB_SCRYPT_P, FB_SCRYPT_MAXMEM,
	                   dk, sizeof(dk)) != 1) {
		OPENSSL_cleanse(dk, sizeof(dk));
		return -1;
	}

	char dk_hex[FB_SCRYPT_DK_BYTES * 2 + 1];
	bytes_to_hex(dk, sizeof(dk), dk_hex);
	OPENSSL_cleanse(dk, sizeof(dk));

	int n = snprintf(out, out_cap, "%s:%s", salt_hex, dk_hex);
	OPENSSL_cleanse(dk_hex, sizeof(dk_hex));
	if (n < 0 || (size_t)n >= out_cap) return -1;
	return 0;
}

int fb_password_verify(const char *password, const char *stored_hash) {
	if (!password || !stored_hash || !stored_hash[0]) return -1;
	const char *colon = strchr(stored_hash, ':');
	if (!colon || colon == stored_hash || !colon[1]) return -1;

	size_t salt_len = (size_t)(colon - stored_hash);
	const char *key_hex = colon + 1;
	size_t key_hex_len = strlen(key_hex);
	if (salt_len == 0 || salt_len > 128 || key_hex_len != FB_SCRYPT_DK_BYTES * 2) {
		return -1;
	}

	uint8_t expected[FB_SCRYPT_DK_BYTES];
	if (hex_to_bytes(key_hex, key_hex_len, expected, sizeof(expected)) != 0) {
		return -1;
	}

	uint8_t derived[FB_SCRYPT_DK_BYTES];
	if (EVP_PBE_scrypt(password, strlen(password),
	                   (const unsigned char *)stored_hash, salt_len,
	                   FB_SCRYPT_N, FB_SCRYPT_R, FB_SCRYPT_P, FB_SCRYPT_MAXMEM,
	                   derived, sizeof(derived)) != 1) {
		OPENSSL_cleanse(expected, sizeof(expected));
		OPENSSL_cleanse(derived, sizeof(derived));
		return -1;
	}

	int eq = (CRYPTO_memcmp(derived, expected, sizeof(derived)) == 0) ? 1 : 0;
	OPENSSL_cleanse(expected, sizeof(expected));
	OPENSSL_cleanse(derived, sizeof(derived));
	return eq;
}

/* ---- Session tokens & HMAC-SHA256 signed cookies ---- */

int fb_session_generate_token(char *out, size_t out_cap) {
	if (!out || out_cap < FB_SESSION_TOKEN_BYTES * 2 + 1) return -1;
	uint8_t raw[FB_SESSION_TOKEN_BYTES];
	if (RAND_bytes(raw, (int)sizeof(raw)) != 1) return -1;
	bytes_to_hex(raw, sizeof(raw), out);
	OPENSSL_cleanse(raw, sizeof(raw));
	return 0;
}

int fb_cookie_sign(const char *value, const char *secret, char *out, size_t out_cap) {
	if (!value || !value[0] || !out || out_cap < 8) return -1;
	if (!secret || !secret[0]) {
		int n = snprintf(out, out_cap, "%s", value);
		return (n < 0 || (size_t)n >= out_cap) ? -1 : 0;
	}

	unsigned char mac[EVP_MAX_MD_SIZE];
	unsigned int mac_len = 0;
	if (!HMAC(EVP_sha256(), secret, (int)strlen(secret),
	          (const unsigned char *)value, strlen(value), mac, &mac_len) || mac_len != 32) {
		return -1;
	}

	char b64[64];
	int b64_len = EVP_EncodeBlock((unsigned char *)b64, mac, (int)mac_len);
	OPENSSL_cleanse(mac, sizeof(mac));
	if (b64_len <= 0) return -1;
	b64[b64_len] = '\0';

	int n = snprintf(out, out_cap, "%s.%s", value, b64);
	return (n < 0 || (size_t)n >= out_cap) ? -1 : 0;
}

int fb_cookie_verify(const char *signed_val, const char *secret, char *val_out, size_t val_cap) {
	if (!signed_val || !signed_val[0] || !val_out || val_cap < 2) return -1;
	val_out[0] = '\0';

	char decoded[512];
	url_decode_str(signed_val, decoded, sizeof(decoded));

	const char *dot = strrchr(decoded, '.');
	if (!secret || !secret[0]) {
		size_t vlen = dot ? (size_t)(dot - decoded) : strlen(decoded);
		if (vlen == 0 || vlen >= val_cap) return 0;
		memcpy(val_out, decoded, vlen);
		val_out[vlen] = '\0';
		return 1;
	}

	if (!dot || dot == decoded || !dot[1]) return 0;
	size_t vlen = (size_t)(dot - decoded);
	const char *sig = dot + 1;
	size_t sig_len = strlen(sig);

	unsigned char mac[EVP_MAX_MD_SIZE];
	unsigned int mac_len = 0;
	if (!HMAC(EVP_sha256(), secret, (int)strlen(secret),
	          (const unsigned char *)decoded, vlen, mac, &mac_len) || mac_len != 32) {
		return -1;
	}

	char expected_b64[64];
	int b64_len = EVP_EncodeBlock((unsigned char *)expected_b64, mac, (int)mac_len);
	OPENSSL_cleanse(mac, sizeof(mac));
	if (b64_len <= 0) return -1;
	expected_b64[b64_len] = '\0';

	if (sig_len != (size_t)b64_len) return 0;
	if (CRYPTO_memcmp(sig, expected_b64, sig_len) != 0) return 0;
	if (vlen >= val_cap) return -1;

	memcpy(val_out, decoded, vlen);
	val_out[vlen] = '\0';
	return 1;
}

int fb_cookie_extract(const hw_app_http_req *req, const char *cookie_name, char *out, size_t out_cap) {
	if (!req || !cookie_name || !cookie_name[0] || !out || out_cap < 2) return 0;
	out[0] = '\0';
	size_t name_len = strlen(cookie_name);

	for (size_t i = 0; i < req->header_count; i++) {
		if (!req->headers[i].name || !req->headers[i].value) continue;
		if (strcasecmp(req->headers[i].name, "Cookie") != 0) continue;

		const char *p = req->headers[i].value;
		while (*p) {
			while (*p == ' ' || *p == '\t' || *p == ';') p++;
			if (!*p) break;
			if (strncmp(p, cookie_name, name_len) == 0 && p[name_len] == '=') {
				p += name_len + 1;
				size_t n = 0;
				while (*p && *p != ';' && n + 1 < out_cap) {
					out[n++] = *p++;
				}
				while (n > 0 && (out[n - 1] == ' ' || out[n - 1] == '\t')) n--;
				out[n] = '\0';
				return (n > 0) ? 1 : 0;
			}
			const char *semi = strchr(p, ';');
			if (!semi) break;
			p = semi + 1;
		}
	}
	return 0;
}

int fb_session_token_from_req(const hw_app_http_req *req, const char *secret,
                              char *token_out, size_t token_cap) {
	if (!req || !token_out || token_cap < 2) return 0;
	token_out[0] = '\0';

	char raw[512];
	if (fb_cookie_extract(req, FB_COOKIE_SESSION_SEC, raw, sizeof(raw)) ||
	    fb_cookie_extract(req, FB_COOKIE_SESSION, raw, sizeof(raw))) {
		return fb_cookie_verify(raw, secret, token_out, token_cap) == 1 ? 1 : 0;
	}

	const char *auth_hdr = fb_http_get_header(req, "Authorization");
	if (auth_hdr && strncasecmp(auth_hdr, "Bearer ", 7) == 0) {
		const char *tok = auth_hdr + 7;
		while (*tok == ' ') tok++;
		size_t len = strlen(tok);
		if (len > 0 && len < token_cap) {
			memcpy(token_out, tok, len + 1);
			return 1;
		}
	}
	return 0;
}

static void add_session_cookie_header(hw_app_http_resp *resp, const char *token, int clear) {
	char hdr[HW_APP_MAX_HDR_LINE];
	if (clear || !token || !token[0]) {
		snprintf(hdr, sizeof(hdr),
		         "Set-Cookie: %s=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0",
		         FB_COOKIE_SESSION);
		(void)fb_http_add_header(resp, hdr);
		return;
	}
	char signed_tok[256];
	if (fb_cookie_sign(token, auth_secret_env(), signed_tok, sizeof(signed_tok)) != 0) {
		snprintf(signed_tok, sizeof(signed_tok), "%s", token);
	}
	char enc[384];
	url_encode_str(signed_tok, enc, sizeof(enc));
	snprintf(hdr, sizeof(hdr),
	         "Set-Cookie: %s=%s; Path=/; HttpOnly; SameSite=Lax; Max-Age=%lld",
	         FB_COOKIE_SESSION, enc, (long long)FB_SESSION_TTL_SEC);
	(void)fb_http_add_header(resp, hdr);
}

/* ---- OAuth2 CSRF/state nonce table (HMR-persistent) ---- */

int fb_oauth_state_create(fb_mod_state *st, int mode, const char *user_id,
                          const char *redirect_to, char *state_out, size_t state_cap) {
	if (!st || !state_out || state_cap < FB_OAUTH_STATE_BYTES * 2 + 1) return -1;
	uint8_t raw[FB_OAUTH_STATE_BYTES];
	if (RAND_bytes(raw, (int)sizeof(raw)) != 1) return -1;
	char tok[FB_OAUTH_STATE_BYTES * 2 + 1];
	bytes_to_hex(raw, sizeof(raw), tok);
	OPENSSL_cleanse(raw, sizeof(raw));

	uint64_t now = fb_now_ms(st->host);
	pthread_mutex_lock(&st->mu);
	size_t slot = 0;
	for (size_t i = 0; i < FB_MAX_OAUTH_STATES; i++) {
		if (!st->oauth_states[i].active || now - st->oauth_states[i].created_ms > FB_OAUTH_STATE_TTL_MS) {
			slot = i;
			break;
		}
		if (st->oauth_states[i].created_ms < st->oauth_states[slot].created_ms) {
			slot = i;
		}
	}
	fb_oauth_state_slot *s = &st->oauth_states[slot];
	memset(s, 0, sizeof(*s));
	s->active = 1;
	snprintf(s->state, sizeof(s->state), "%s", tok);
	s->mode = mode;
	snprintf(s->user_id, sizeof(s->user_id), "%s", user_id ? user_id : "");
	snprintf(s->redirect_to, sizeof(s->redirect_to), "%s", redirect_to ? redirect_to : "");
	s->created_ms = now;
	pthread_mutex_unlock(&st->mu);

	snprintf(state_out, state_cap, "%s", tok);
	return 0;
}

int fb_oauth_state_consume(fb_mod_state *st, const char *state, int *mode_out,
                           char *user_id_out, size_t user_id_cap,
                           char *redirect_out, size_t redirect_cap) {
	if (!st || !state || !state[0]) return 0;
	size_t slen = strlen(state);
	uint64_t now = fb_now_ms(st->host);
	int found = 0;

	pthread_mutex_lock(&st->mu);
	for (size_t i = 0; i < FB_MAX_OAUTH_STATES; i++) {
		fb_oauth_state_slot *s = &st->oauth_states[i];
		if (!s->active) continue;
		if (now < s->created_ms || now - s->created_ms > FB_OAUTH_STATE_TTL_MS) {
			s->active = 0;
			continue;
		}
		if (strlen(s->state) == slen && CRYPTO_memcmp(s->state, state, slen) == 0) {
			if (mode_out) *mode_out = s->mode;
			if (user_id_out && user_id_cap > 0) snprintf(user_id_out, user_id_cap, "%s", s->user_id);
			if (redirect_out && redirect_cap > 0) snprintf(redirect_out, redirect_cap, "%s", s->redirect_to);
			s->active = 0; /* Single-use: immediately invalidate to prevent replay */
			found = 1;
			break;
		}
	}
	pthread_mutex_unlock(&st->mu);
	return found;
}

size_t fb_oauth_export_json(fb_mod_state *st, char *buf, size_t cap, uint64_t now) {
	if (!st || !buf || cap < 32) return 0;
	size_t pos = 0;
	int first = 1;
	for (size_t i = 0; i < FB_MAX_OAUTH_STATES; i++) {
		const fb_oauth_state_slot *s = &st->oauth_states[i];
		if (!s->active || now < s->created_ms || now - s->created_ms > FB_OAUTH_STATE_TTL_MS) continue;
		char esc_u[128], esc_r[512];
		fb_json_escape(s->user_id, esc_u, sizeof(esc_u));
		fb_json_escape(s->redirect_to, esc_r, sizeof(esc_r));
		if (pos + 256 + strlen(esc_r) >= cap) break;
		pos += (size_t)snprintf(buf + pos, cap - pos,
		                        "%s{\"st\":\"%s\",\"m\":%d,\"u\":\"%s\",\"r\":\"%s\",\"t\":%llu}",
		                        first ? "" : ",", s->state, s->mode, esc_u, esc_r,
		                        (unsigned long long)s->created_ms);
		first = 0;
	}
	return pos;
}

void fb_oauth_restore_json(fb_mod_state *st, const char *json, uint64_t now) {
	if (!st || !json) return;
	const char *osec = strstr(json, "\"oauth_states\":[");
	if (!osec) return;
	const char *p = osec + 16;
	size_t idx = 0;
	while (*p && *p != ']' && idx < FB_MAX_OAUTH_STATES) {
		const char *ob = strchr(p, '{');
		const char *cb = ob ? strchr(ob, '}') : NULL;
		if (!ob || !cb) break;
		size_t len = (size_t)(cb - ob + 1);
		char chunk[768];
		if (len >= sizeof(chunk)) len = sizeof(chunk) - 1;
		memcpy(chunk, ob, len);
		chunk[len] = '\0';

		const char *tp = strstr(chunk, "\"t\":");
		uint64_t created = tp ? (uint64_t)strtoull(tp + 4, NULL, 10) : 0;
		const char *mp = strstr(chunk, "\"m\":");
		int mode = mp ? atoi(mp + 4) : 0;

		if (created > 0 && now >= created && now - created <= FB_OAUTH_STATE_TTL_MS) {
			fb_oauth_state_slot *s = &st->oauth_states[idx];
			memset(s, 0, sizeof(*s));
			fb_json_get_string(chunk, "st", s->state, sizeof(s->state));
			fb_json_get_string(chunk, "u", s->user_id, sizeof(s->user_id));
			fb_json_get_string(chunk, "r", s->redirect_to, sizeof(s->redirect_to));
			s->mode = mode;
			s->created_ms = created;
			if (s->state[0]) {
				s->active = 1;
				idx++;
			}
		}
		p = cb + 1;
	}
}

/* ---- Postgres Account & Session Operations ---- */

static int pg_load_user_meta(const fb_host_api *host, fb_account_user *u) {
	if (!host || !u || !u->id[0]) return -1;
	const char *p[1] = { u->id };
	hw_app_pg_result res;
	int rc = fb_pg_exec(
		host,
		"SELECT COALESCE(m.role, 'user'), "
		"       CASE WHEN m.banned_at IS NOT NULL THEN 't' ELSE 'f' END, "
		"       COALESCE(m.username, ''), "
		"       COALESCE(m.premium, false), "
		"       CASE WHEN m.premium_until > NOW() THEN 't' ELSE 'f' END, "
		"       COALESCE(b.status IN ('active', 'trialing', 'past_due'), false), "
		"       COALESCE(b.plan, ''), "
		"       COALESCE(m.had_premium, false) "
		"FROM (SELECT $1::text AS id) u "
		"LEFT JOIN fracital_user_meta m ON m.user_id = u.id "
		"LEFT JOIN fracital_billing b ON b.user_id = u.id",
		1, p, &res);
	if (rc != 0) {
		fb_pg_result_free(&res);
		snprintf(u->role, sizeof(u->role), "user");
		snprintf(u->plan, sizeof(u->plan), "free");
		return 0;
	}
	if (res.row_count > 0 && res.rows[0].col_count >= 8) {
		const hw_app_pg_row *r = &res.rows[0];
		snprintf(u->role, sizeof(u->role), "%s", r->cols[0] ? r->cols[0] : "user");
		u->banned = parse_pg_bool(r->cols[1]);
		snprintf(u->username, sizeof(u->username), "%s", r->cols[2] ? r->cols[2] : "");
		int admin_prem = parse_pg_bool(r->cols[3]);
		int promo_prem = parse_pg_bool(r->cols[4]);
		int paid_prem = parse_pg_bool(r->cols[5]);
		const char *bplan = (r->cols[6] && r->cols[6][0]) ? r->cols[6] : "";
		u->had_premium = parse_pg_bool(r->cols[7]);
		u->premium = (admin_prem || promo_prem || paid_prem) ? 1 : 0;
		if (paid_prem && bplan[0]) {
			snprintf(u->plan, sizeof(u->plan), "%s", bplan);
		} else if (admin_prem) {
			snprintf(u->plan, sizeof(u->plan), "admin");
		} else if (promo_prem) {
			snprintf(u->plan, sizeof(u->plan), "promo");
		} else {
			snprintf(u->plan, sizeof(u->plan), "free");
		}
	} else {
		snprintf(u->role, sizeof(u->role), "user");
		snprintf(u->plan, sizeof(u->plan), "free");
	}
	fb_pg_result_free(&res);
	u->is_admin = fb_accounts_is_admin(u);
	return 0;
}

int fb_accounts_is_admin(const fb_account_user *u) {
	if (!u) return 0;
	if (strcmp(u->role, "admin") == 0) return 1;
	const char *env = getenv("ADMIN_EMAILS");
	if (!env || !env[0] || !u->email[0]) return 0;
	const char *p = env;
	while (*p) {
		while (*p == ' ' || *p == '\t' || *p == ',') p++;
		if (!*p) break;
		const char *start = p;
		while (*p && *p != ',') p++;
		const char *end = p;
		while (end > start && (end[-1] == ' ' || end[-1] == '\t')) end--;
		size_t len = (size_t)(end - start);
		if (len > 0 && strlen(u->email) == len && strncasecmp(u->email, start, len) == 0) {
			return 1;
		}
	}
	return 0;
}

static int pg_create_session(const fb_host_api *host, const char *user_id,
                             const char *ip, const char *ua, fb_account_session *out) {
	if (!host || !user_id || !out) return -1;
	memset(out, 0, sizeof(*out));
	if (gen_random_id(out->id, sizeof(out->id)) != 0) return -1;
	if (fb_session_generate_token(out->token, sizeof(out->token)) != 0) return -1;
	snprintf(out->user_id, sizeof(out->user_id), "%s", user_id);
	snprintf(out->ip_address, sizeof(out->ip_address), "%s", ip ? ip : "");
	snprintf(out->user_agent, sizeof(out->user_agent), "%s", ua ? ua : "");
	out->expires_at = fb_wall_sec(host) + FB_SESSION_TTL_SEC;

	char exp_iso[40];
	format_iso8601(out->expires_at, exp_iso, sizeof(exp_iso));

	const char *p[6] = { out->id, exp_iso, out->token, out->ip_address, out->user_agent, out->user_id };
	hw_app_pg_result res;
	int rc = fb_pg_exec(
		host,
		"INSERT INTO \"session\" (id, \"expiresAt\", token, \"createdAt\", \"updatedAt\", "
		"\"ipAddress\", \"userAgent\", \"userId\") "
		"VALUES ($1, $2::timestamptz, $3, NOW(), NOW(), $4, $5, $6)",
		6, p, &res);
	fb_pg_result_free(&res);
	return rc;
}

int fb_accounts_load_user_meta(const fb_host_api *host, fb_account_user *u) {
	return pg_load_user_meta(host, u);
}

int fb_accounts_create_session(const fb_host_api *host, const char *user_id,
                               const char *ip, const char *ua, fb_account_session *out) {
	return pg_create_session(host, user_id, ip, ua, out);
}

void fb_accounts_add_session_cookie(hw_app_http_resp *resp, const char *token, int clear) {
	add_session_cookie_header(resp, token, clear);
}

const char *fb_accounts_auth_secret(void) {
	return auth_secret_env();
}

int fb_accounts_gen_id(char *out, size_t cap) {
	return gen_random_id(out, cap);
}

static int authenticate_session_token(const fb_host_api *host, const char *token,
                                      fb_account_user *user_out, fb_account_session *sess_out) {
	const char *p[1] = { token };
	hw_app_pg_result res;
	int rc = fb_pg_exec(
		host,
		"SELECT s.id, s.token, EXTRACT(EPOCH FROM s.\"expiresAt\")::bigint, "
		"       u.id, u.name, u.email, u.\"emailVerified\", COALESCE(u.image, '') "
		"FROM \"session\" s "
		"JOIN \"user\" u ON u.id = s.\"userId\" "
		"WHERE s.token = $1 LIMIT 1",
		1, p, &res);
	if (rc != 0) {
		fb_pg_result_free(&res);
		return -1;
	}
	if (res.row_count == 0 || res.rows[0].col_count < 8) {
		fb_pg_result_free(&res);
		return 0;
	}

	const hw_app_pg_row *r = &res.rows[0];
	int64_t exp_sec = r->cols[2] ? strtoll(r->cols[2], NULL, 10) : 0;
	int64_t now_sec = fb_wall_sec(host);
	if (exp_sec <= now_sec) {
		fb_pg_result_free(&res);
		return 0;
	}

	fb_account_user u;
	memset(&u, 0, sizeof(u));
	snprintf(u.id, sizeof(u.id), "%s", r->cols[3] ? r->cols[3] : "");
	snprintf(u.name, sizeof(u.name), "%s", r->cols[4] ? r->cols[4] : "");
	snprintf(u.email, sizeof(u.email), "%s", r->cols[5] ? r->cols[5] : "");
	u.email_verified = parse_pg_bool(r->cols[6]);
	snprintf(u.image, sizeof(u.image), "%s", r->cols[7] ? r->cols[7] : "");

	if (sess_out) {
		memset(sess_out, 0, sizeof(*sess_out));
		snprintf(sess_out->id, sizeof(sess_out->id), "%s", r->cols[0] ? r->cols[0] : "");
		snprintf(sess_out->token, sizeof(sess_out->token), "%s", r->cols[1] ? r->cols[1] : "");
		snprintf(sess_out->user_id, sizeof(sess_out->user_id), "%s", u.id);
		sess_out->expires_at = exp_sec;
	}
	fb_pg_result_free(&res);

	(void)pg_load_user_meta(host, &u);
	if (u.banned) return -2;
	if (user_out) *user_out = u;
	return 1;
}

int fb_accounts_authenticate_cookie(const fb_host_api *host, const hw_app_http_req *req,
                                    fb_account_user *user_out, fb_account_session *sess_out) {
	if (!host || !req || !fb_pg_available(host)) return -1;
	char raw[512];
	char token[FB_SESSION_TOKEN_MAX];
	if (!fb_cookie_extract(req, FB_COOKIE_SESSION_SEC, raw, sizeof(raw)) &&
	    !fb_cookie_extract(req, FB_COOKIE_SESSION, raw, sizeof(raw))) {
		return 0;
	}
	if (fb_cookie_verify(raw, auth_secret_env(), token, sizeof(token)) != 1) {
		return 0;
	}
	return authenticate_session_token(host, token, user_out, sess_out);
}

int fb_accounts_authenticate_req(const fb_host_api *host, const hw_app_http_req *req,
                                 fb_account_user *user_out, fb_account_session *sess_out) {
	if (!host || !req || !fb_pg_available(host)) return -1;

	/* 1. Web session cookie takes precedence. */
	int cookie_rc = fb_accounts_authenticate_cookie(host, req, user_out, sess_out);
	if (cookie_rc != 0) return cookie_rc;

	/* 2. Native/custom browser PKCE Bearer token (frb_...). */
	char btok[160];
	if (fb_browser_parse_bearer(req, btok, sizeof(btok))) {
		OPENSSL_cleanse(btok, sizeof(btok));
		if (sess_out) memset(sess_out, 0, sizeof(*sess_out));
		return fb_browser_authenticate_token(host, req, user_out);
	}

	/* 3. Legacy raw session token via Authorization: Bearer. */
	char token[FB_SESSION_TOKEN_MAX];
	if (!fb_session_token_from_req(req, auth_secret_env(), token, sizeof(token))) {
		return 0;
	}
	return authenticate_session_token(host, token, user_out, sess_out);
}

static void format_user_json(const fb_account_user *u, char *buf, size_t cap) {
	char eid[128], ename[256], eemail[512], eimg[1024], euname[128], eplan[64];
	fb_json_escape(u->id, eid, sizeof(eid));
	fb_json_escape(u->name, ename, sizeof(ename));
	fb_json_escape(u->email, eemail, sizeof(eemail));
	fb_json_escape(u->image, eimg, sizeof(eimg));
	fb_json_escape(u->username, euname, sizeof(euname));
	fb_json_escape(u->plan[0] ? u->plan : "free", eplan, sizeof(eplan));

	snprintf(buf, cap,
	         "{\"id\":\"%s\",\"name\":\"%s\",\"email\":\"%s\",\"emailVerified\":%s,"
	         "\"image\":%s%s%s,\"username\":\"%s\",\"isAdmin\":%s,\"premium\":%s,\"plan\":\"%s\"}",
	         eid, ename, eemail, u->email_verified ? "true" : "false",
	         eimg[0] ? "\"" : "null", eimg[0] ? eimg : "", eimg[0] ? "\"" : "",
	         euname, u->is_admin ? "true" : "false", u->premium ? "true" : "false", eplan);
}

/* ---- HTTP Route Handlers for /api/auth ---- */

static int handle_register(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	if (!fb_pg_available(st->host)) {
		(void)fb_http_set_json(resp, 503, "{\"error\":\"Accounts unavailable\",\"code\":\"accounts_unavailable\"}");
		return 1;
	}
	if (!req->body || req->body_len == 0) {
		(void)fb_http_set_json(resp, 400, "{\"error\":\"Missing JSON body\"}");
		return 1;
	}
	char *body = malloc(req->body_len + 1);
	if (!body) {
		(void)fb_http_set_json(resp, 500, "{\"error\":\"Out of memory\"}");
		return 1;
	}
	memcpy(body, req->body, req->body_len);
	body[req->body_len] = '\0';

	char raw_email[256] = { 0 }, password[160] = { 0 }, name[128] = { 0 };
	fb_json_get_string(body, "email", raw_email, sizeof(raw_email));
	fb_json_get_string(body, "password", password, sizeof(password));
	fb_json_get_string(body, "name", name, sizeof(name));
	free(body);

	char email[256];
	lowercase_copy(raw_email, email, sizeof(email));
	if (!is_valid_email(email)) {
		(void)fb_http_set_json(resp, 400, "{\"error\":\"Invalid email address\"}");
		return 1;
	}
	size_t pw_len = strlen(password);
	if (pw_len < 8 || pw_len > 120) {
		(void)fb_http_set_json(resp, 400, "{\"error\":\"Password must be 8 to 120 characters\"}");
		return 1;
	}
	if (!name[0]) {
		const char *at = strchr(email, '@');
		size_t nlen = at ? (size_t)(at - email) : strlen(email);
		if (nlen >= sizeof(name)) nlen = sizeof(name) - 1;
		memcpy(name, email, nlen);
		name[nlen] = '\0';
	}

	/* Check if email already exists. */
	const char *chk_p[1] = { email };
	hw_app_pg_result chk;
	if (fb_pg_exec(st->host, "SELECT id FROM \"user\" WHERE lower(email) = $1 LIMIT 1",
	               1, chk_p, &chk) != 0) {
		fb_pg_result_free(&chk);
		(void)fb_http_set_json(resp, 503, "{\"error\":\"Accounts unavailable\",\"code\":\"accounts_unavailable\"}");
		return 1;
	}
	int exists = (chk.row_count > 0);
	fb_pg_result_free(&chk);
	if (exists) {
		(void)fb_http_set_json(resp, 409, "{\"error\":\"An account with this email already exists\"}");
		return 1;
	}

	char pw_hash[FB_PASSWORD_HASH_MAX];
	if (fb_password_hash(password, pw_hash, sizeof(pw_hash)) != 0) {
		OPENSSL_cleanse(password, sizeof(password));
		(void)fb_http_set_json(resp, 500, "{\"error\":\"Password hashing failed\"}");
		return 1;
	}
	OPENSSL_cleanse(password, sizeof(password));

	char user_id[FB_ID_MAX], acct_id[FB_ID_MAX];
	if (gen_random_id(user_id, sizeof(user_id)) != 0 || gen_random_id(acct_id, sizeof(acct_id)) != 0) {
		(void)fb_http_set_json(resp, 500, "{\"error\":\"ID generation failed\"}");
		return 1;
	}

	const char *up[3] = { user_id, name, email };
	hw_app_pg_result ures;
	if (fb_pg_exec(st->host,
	               "INSERT INTO \"user\" (id, name, email, \"emailVerified\", \"createdAt\", \"updatedAt\") "
	               "VALUES ($1, $2, $3, false, NOW(), NOW())",
	               3, up, &ures) != 0) {
		fb_pg_result_free(&ures);
		(void)fb_http_set_json(resp, 500, "{\"error\":\"Could not create user\"}");
		return 1;
	}
	fb_pg_result_free(&ures);

	const char *ap[4] = { acct_id, user_id, user_id, pw_hash };
	hw_app_pg_result ares;
	if (fb_pg_exec(st->host,
	               "INSERT INTO \"account\" (id, \"accountId\", \"providerId\", \"userId\", password, \"createdAt\", \"updatedAt\") "
	               "VALUES ($1, $2, 'credential', $3, $4, NOW(), NOW())",
	               4, ap, &ares) != 0) {
		fb_pg_result_free(&ares);
		(void)fb_http_set_json(resp, 500, "{\"error\":\"Could not create credential account\"}");
		return 1;
	}
	fb_pg_result_free(&ares);

	fb_account_session sess;
	const char *ua = fb_http_get_header(req, "User-Agent");
	if (pg_create_session(st->host, user_id, req->client_ip, ua, &sess) != 0) {
		(void)fb_http_set_json(resp, 500, "{\"error\":\"Could not create session\"}");
		return 1;
	}

	fb_account_user u;
	memset(&u, 0, sizeof(u));
	snprintf(u.id, sizeof(u.id), "%s", user_id);
	snprintf(u.name, sizeof(u.name), "%s", name);
	snprintf(u.email, sizeof(u.email), "%s", email);
	snprintf(u.role, sizeof(u.role), "user");
	snprintf(u.plan, sizeof(u.plan), "free");

	char ujson[3072], out[4096];
	format_user_json(&u, ujson, sizeof(ujson));
	snprintf(out, sizeof(out), "{\"ok\":true,\"user\":%s,\"session\":{\"id\":\"%s\",\"expiresAt\":%lld}}",
	         ujson, sess.id, (long long)sess.expires_at);
	add_session_cookie_header(resp, sess.token, 0);
	(void)fb_http_set_json(resp, 201, out);
	return 1;
}

static int handle_login(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	if (!fb_pg_available(st->host)) {
		(void)fb_http_set_json(resp, 503, "{\"error\":\"Accounts unavailable\",\"code\":\"accounts_unavailable\"}");
		return 1;
	}
	if (!req->body || req->body_len == 0) {
		(void)fb_http_set_json(resp, 400, "{\"error\":\"Missing JSON body\"}");
		return 1;
	}
	char *body = malloc(req->body_len + 1);
	if (!body) {
		(void)fb_http_set_json(resp, 500, "{\"error\":\"Out of memory\"}");
		return 1;
	}
	memcpy(body, req->body, req->body_len);
	body[req->body_len] = '\0';

	char raw_email[256] = { 0 }, password[160] = { 0 };
	fb_json_get_string(body, "email", raw_email, sizeof(raw_email));
	fb_json_get_string(body, "password", password, sizeof(password));
	free(body);

	char email[256];
	lowercase_copy(raw_email, email, sizeof(email));
	if (!email[0] || !password[0]) {
		(void)fb_http_set_json(resp, 400, "{\"error\":\"Email and password are required\"}");
		return 1;
	}

	const char *p[1] = { email };
	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "SELECT u.id, u.name, u.email, u.\"emailVerified\", COALESCE(u.image, ''), a.password "
	               "FROM \"user\" u "
	               "JOIN \"account\" a ON a.\"userId\" = u.id AND a.\"providerId\" = 'credential' "
	               "WHERE lower(u.email) = $1 LIMIT 1",
	               1, p, &res) != 0) {
		fb_pg_result_free(&res);
		OPENSSL_cleanse(password, sizeof(password));
		(void)fb_http_set_json(resp, 503, "{\"error\":\"Accounts unavailable\",\"code\":\"accounts_unavailable\"}");
		return 1;
	}

	if (res.row_count == 0 || res.rows[0].col_count < 6 || !res.rows[0].cols[5]) {
		fb_pg_result_free(&res);
		OPENSSL_cleanse(password, sizeof(password));
		(void)fb_http_set_json(resp, 401, "{\"error\":\"Invalid email or password\"}");
		return 1;
	}

	const hw_app_pg_row *r = &res.rows[0];
	int verified = fb_password_verify(password, r->cols[5]);
	OPENSSL_cleanse(password, sizeof(password));
	if (verified != 1) {
		fb_pg_result_free(&res);
		(void)fb_http_set_json(resp, 401, "{\"error\":\"Invalid email or password\"}");
		return 1;
	}

	fb_account_user u;
	memset(&u, 0, sizeof(u));
	snprintf(u.id, sizeof(u.id), "%s", r->cols[0] ? r->cols[0] : "");
	snprintf(u.name, sizeof(u.name), "%s", r->cols[1] ? r->cols[1] : "");
	snprintf(u.email, sizeof(u.email), "%s", r->cols[2] ? r->cols[2] : "");
	u.email_verified = parse_pg_bool(r->cols[3]);
	snprintf(u.image, sizeof(u.image), "%s", r->cols[4] ? r->cols[4] : "");
	fb_pg_result_free(&res);

	(void)pg_load_user_meta(st->host, &u);
	if (u.banned) {
		(void)fb_http_set_json(resp, 403, "{\"error\":\"This account has been banned\"}");
		return 1;
	}

	fb_account_session sess;
	const char *ua = fb_http_get_header(req, "User-Agent");
	if (pg_create_session(st->host, u.id, req->client_ip, ua, &sess) != 0) {
		(void)fb_http_set_json(resp, 500, "{\"error\":\"Could not create session\"}");
		return 1;
	}

	char ujson[3072], out[4096];
	format_user_json(&u, ujson, sizeof(ujson));
	snprintf(out, sizeof(out), "{\"ok\":true,\"user\":%s,\"session\":{\"id\":\"%s\",\"expiresAt\":%lld}}",
	         ujson, sess.id, (long long)sess.expires_at);
	add_session_cookie_header(resp, sess.token, 0);
	(void)fb_http_set_json(resp, 200, out);
	return 1;
}

static int handle_logout(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	if (!fb_pg_available(st->host)) {
		(void)fb_http_set_json(resp, 503, "{\"error\":\"Accounts unavailable\",\"code\":\"accounts_unavailable\"}");
		return 1;
	}
	char token[FB_SESSION_TOKEN_MAX];
	if (fb_session_token_from_req(req, auth_secret_env(), token, sizeof(token))) {
		const char *p[1] = { token };
		hw_app_pg_result res;
		(void)fb_pg_exec(st->host, "DELETE FROM \"session\" WHERE token = $1", 1, p, &res);
		fb_pg_result_free(&res);
	}
	add_session_cookie_header(resp, NULL, 1);
	(void)fb_http_set_json(resp, 200, "{\"ok\":true}");
	return 1;
}

static int handle_me(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user u;
	fb_account_session sess;
	int auth_rc = fb_accounts_authenticate_req(st->host, req, &u, &sess);
	if (auth_rc == -1) {
		(void)fb_http_set_json(resp, 503, "{\"error\":\"Accounts unavailable\",\"code\":\"accounts_unavailable\"}");
		return 1;
	}
	if (auth_rc == -2) {
		(void)fb_http_set_json(resp, 403, "{\"error\":\"This account has been banned\"}");
		return 1;
	}
	if (auth_rc == 0) {
		(void)fb_http_set_json(resp, 401, "{\"error\":\"Not signed in\"}");
		return 1;
	}

	char discord_id[FB_ID_MAX] = { 0 };
	int has_discord = fb_discord_find_linked_id(st->host, u.id, discord_id, sizeof(discord_id));

	char ujson[3072], out[4096];
	format_user_json(&u, ujson, sizeof(ujson));
	snprintf(out, sizeof(out),
	         "{\"user\":%s,\"discord\":{\"linked\":%s,\"id\":%s%s%s},\"premium\":%s,\"plan\":\"%s\"}",
	         ujson, has_discord ? "true" : "false",
	         has_discord ? "\"" : "null", has_discord ? discord_id : "", has_discord ? "\"" : "",
	         u.premium ? "true" : "false", u.plan[0] ? u.plan : "free");
	(void)fb_http_add_header(resp, "Cache-Control: private, no-store");
	(void)fb_http_set_json(resp, 200, out);
	return 1;
}

static int handle_oauth_discord_start(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	const char *client_id = getenv("DISCORD_CLIENT_ID");
	if (!client_id || !client_id[0]) {
		(void)fb_http_set_json(resp, 503, "{\"error\":\"Discord OAuth is not configured\"}");
		return 1;
	}

	char mode_str[32] = { 0 }, redirect_to[256] = { 0 }, format[32] = { 0 };
	if (req->query) {
		fb_query_param(req->query, "mode", mode_str, sizeof(mode_str));
		fb_query_param(req->query, "redirect", redirect_to, sizeof(redirect_to));
		fb_query_param(req->query, "format", format, sizeof(format));
	}

	int mode = (strcasecmp(mode_str, "link") == 0) ? FB_OAUTH_MODE_LINK : FB_OAUTH_MODE_SIGNIN;
	char user_id[FB_ID_MAX] = { 0 };
	if (mode == FB_OAUTH_MODE_LINK) {
		fb_account_user u;
		int auth_rc = fb_accounts_authenticate_req(st->host, req, &u, NULL);
		if (auth_rc != 1) {
			(void)fb_http_set_json(resp, 401, "{\"error\":\"Sign in to Fracital before linking Discord\"}");
			return 1;
		}
		snprintf(user_id, sizeof(user_id), "%s", u.id);
	}

	char state[FB_OAUTH_STATE_MAX];
	if (fb_oauth_state_create(st, mode, user_id, redirect_to, state, sizeof(state)) != 0) {
		(void)fb_http_set_json(resp, 500, "{\"error\":\"Could not generate OAuth state\"}");
		return 1;
	}

	const char *base_url = getenv("BETTER_AUTH_URL");
	char callback_uri[384];
	if (base_url && base_url[0]) {
		snprintf(callback_uri, sizeof(callback_uri), "%s/api/auth/oauth/discord/callback", base_url);
	} else if (req->host && req->host[0]) {
		snprintf(callback_uri, sizeof(callback_uri), "https://%s/api/auth/oauth/discord/callback", req->host);
	} else {
		snprintf(callback_uri, sizeof(callback_uri), "https://fracit.al/api/auth/oauth/discord/callback");
	}

	char enc_cb[512], auth_url[960];
	url_encode_str(callback_uri, enc_cb, sizeof(enc_cb));
	snprintf(auth_url, sizeof(auth_url),
	         "https://discord.com/api/oauth2/authorize?client_id=%s&response_type=code"
	         "&redirect_uri=%s&scope=identify%%20email&state=%s",
	         client_id, enc_cb, state);

	const char *accept = fb_http_get_header(req, "Accept");
	if (strcasecmp(format, "json") == 0 || (accept && strstr(accept, "application/json") != NULL)) {
		char esc_url[1280], out[1536];
		fb_json_escape(auth_url, esc_url, sizeof(esc_url));
		snprintf(out, sizeof(out), "{\"ok\":true,\"url\":\"%s\",\"state\":\"%s\"}", esc_url, state);
		(void)fb_http_set_json(resp, 200, out);
		return 1;
	}

	char loc_hdr[HW_APP_MAX_HDR_LINE];
	snprintf(loc_hdr, sizeof(loc_hdr), "Location: %s", auth_url);
	(void)fb_http_add_header(resp, loc_hdr);
	resp->status = 302;
	snprintf(resp->content_type, sizeof(resp->content_type), "text/plain; charset=utf-8");
	(void)fb_http_set_body(resp, "Redirecting to Discord...", 25);
	return 1;
}

static int handle_oauth_discord_callback(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	char state[128] = { 0 }, code[256] = { 0 }, err_param[64] = { 0 };
	if (req->query) {
		fb_query_param(req->query, "state", state, sizeof(state));
		fb_query_param(req->query, "code", code, sizeof(code));
		fb_query_param(req->query, "error", err_param, sizeof(err_param));
	}

	if (err_param[0]) {
		(void)fb_http_set_json(resp, 400, "{\"error\":\"Discord OAuth was cancelled\"}");
		return 1;
	}
	if (!state[0] || !code[0]) {
		(void)fb_http_set_json(resp, 400, "{\"error\":\"Missing OAuth code or state\"}");
		return 1;
	}

	int mode = FB_OAUTH_MODE_SIGNIN;
	char link_user_id[FB_ID_MAX] = { 0 };
	char redirect_to[256] = { 0 };
	if (!fb_oauth_state_consume(st, state, &mode, link_user_id, sizeof(link_user_id),
	                            redirect_to, sizeof(redirect_to))) {
		(void)fb_http_set_json(resp, 400, "{\"error\":\"Invalid or expired OAuth state\"}");
		return 1;
	}

	/*
	 * Exchange code via host->discord_rest (/oauth2/token + /users/@me).
	 * When host->discord_rest is available, fetch the Discord user profile.
	 */
	if (!st->host || !st->host->discord_rest) {
		(void)fb_http_set_json(resp, 503, "{\"error\":\"Discord REST client unavailable\"}");
		return 1;
	}

	char tok_body[512], tok_resp[2048] = { 0 };
	char esc_code[384];
	fb_json_escape(code, esc_code, sizeof(esc_code));
	snprintf(tok_body, sizeof(tok_body), "{\"grant_type\":\"authorization_code\",\"code\":\"%s\"}", esc_code);
	if (st->host->discord_rest(st->host->host_ud, "POST", "/oauth2/token",
	                           tok_body, tok_resp, sizeof(tok_resp)) != 0) {
		(void)fb_http_set_json(resp, 502, "{\"error\":\"Discord token exchange failed\"}");
		return 1;
	}

	char access_token[256] = { 0 }, refresh_token[256] = { 0 }, scope[256] = { 0 };
	fb_json_get_string(tok_resp, "access_token", access_token, sizeof(access_token));
	fb_json_get_string(tok_resp, "refresh_token", refresh_token, sizeof(refresh_token));
	fb_json_get_string(tok_resp, "scope", scope, sizeof(scope));

	char me_resp[2048] = { 0 };
	if (st->host->discord_rest(st->host->host_ud, "GET", "/users/@me",
	                           "", me_resp, sizeof(me_resp)) != 0) {
		(void)fb_http_set_json(resp, 502, "{\"error\":\"Could not fetch Discord profile\"}");
		return 1;
	}

	char discord_id[FB_ID_MAX] = { 0 }, d_username[128] = { 0 }, d_email[256] = { 0 };
	fb_json_get_string(me_resp, "id", discord_id, sizeof(discord_id));
	fb_json_get_string(me_resp, "username", d_username, sizeof(d_username));
	fb_json_get_string(me_resp, "email", d_email, sizeof(d_email));
	if (!fb_is_snowflake(discord_id)) {
		(void)fb_http_set_json(resp, 502, "{\"error\":\"Invalid Discord user ID\"}");
		return 1;
	}

	/* Check if this Discord ID is already linked to a Fracital user. */
	char existing_user_id[FB_ID_MAX] = { 0 };
	const char *find_p[1] = { discord_id };
	hw_app_pg_result fres;
	if (fb_pg_exec(st->host,
	               "SELECT \"userId\" FROM \"account\" WHERE \"providerId\" = 'discord' AND \"accountId\" = $1 LIMIT 1",
	               1, find_p, &fres) == 0 && fres.row_count > 0 && fres.rows[0].cols[0]) {
		snprintf(existing_user_id, sizeof(existing_user_id), "%s", fres.rows[0].cols[0]);
	}
	fb_pg_result_free(&fres);

	char target_user_id[FB_ID_MAX] = { 0 };
	if (mode == FB_OAUTH_MODE_LINK) {
		if (!link_user_id[0]) {
			(void)fb_http_set_json(resp, 401, "{\"error\":\"Sign in to Fracital first\"}");
			return 1;
		}
		if (existing_user_id[0] && strcmp(existing_user_id, link_user_id) != 0) {
			(void)fb_http_set_json(resp, 409, "{\"error\":\"That Discord account is already connected to another Fracital account\"}");
			return 1;
		}
		if (fb_discord_link_account(st->host, link_user_id, discord_id,
		                            access_token, refresh_token, scope) != 0) {
			(void)fb_http_set_json(resp, 500, "{\"error\":\"Failed to link Discord account\"}");
			return 1;
		}
		snprintf(target_user_id, sizeof(target_user_id), "%s", link_user_id);
	} else {
		if (existing_user_id[0]) {
			snprintf(target_user_id, sizeof(target_user_id), "%s", existing_user_id);
			(void)fb_discord_link_account(st->host, target_user_id, discord_id,
			                              access_token, refresh_token, scope);
		} else {
			if (gen_random_id(target_user_id, sizeof(target_user_id)) != 0) {
				(void)fb_http_set_json(resp, 500, "{\"error\":\"ID generation failed\"}");
				return 1;
			}
			char email_lc[256];
			if (d_email[0]) {
				lowercase_copy(d_email, email_lc, sizeof(email_lc));
			} else {
				snprintf(email_lc, sizeof(email_lc), "%s@discord.invalid", discord_id);
			}
			const char *uname = d_username[0] ? d_username : discord_id;
			const char *up[3] = { target_user_id, uname, email_lc };
			hw_app_pg_result ures;
			if (fb_pg_exec(st->host,
			               "INSERT INTO \"user\" (id, name, email, \"emailVerified\", \"createdAt\", \"updatedAt\") "
			               "VALUES ($1, $2, $3, true, NOW(), NOW())",
			               3, up, &ures) != 0) {
				fb_pg_result_free(&ures);
				(void)fb_http_set_json(resp, 500, "{\"error\":\"Could not create Discord user\"}");
				return 1;
			}
			fb_pg_result_free(&ures);
			(void)fb_discord_link_account(st->host, target_user_id, discord_id,
			                              access_token, refresh_token, scope);
		}

		fb_account_session sess;
		const char *ua = fb_http_get_header(req, "User-Agent");
		if (pg_create_session(st->host, target_user_id, req->client_ip, ua, &sess) != 0) {
			(void)fb_http_set_json(resp, 500, "{\"error\":\"Could not create session\"}");
			return 1;
		}
		add_session_cookie_header(resp, sess.token, 0);
	}

	/* Best-effort role sync after linking/signing in with Discord. */
	fb_role_sync_cfg rcfg;
	fb_role_sync_cfg_from_env(st->host, &rcfg);
	if (rcfg.guild_id[0]) {
		(void)fb_discord_sync_user_roles(st->host, &rcfg, target_user_id, discord_id, NULL);
	}

	char out[512];
	snprintf(out, sizeof(out),
	         "{\"ok\":true,\"mode\":\"%s\",\"userId\":\"%s\",\"discordId\":\"%s\"}",
	         mode == FB_OAUTH_MODE_LINK ? "link" : "signin", target_user_id, discord_id);
	(void)fb_http_set_json(resp, 200, out);
	return 1;
}

static int handle_oauth_discord_unlink(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user u;
	int auth_rc = fb_accounts_authenticate_req(st->host, req, &u, NULL);
	if (auth_rc == -1) {
		(void)fb_http_set_json(resp, 503, "{\"error\":\"Accounts unavailable\",\"code\":\"accounts_unavailable\"}");
		return 1;
	}
	if (auth_rc != 1) {
		(void)fb_http_set_json(resp, 401, "{\"error\":\"Not signed in\"}");
		return 1;
	}

	/* Prevent lockout if Discord is the account's sole sign-in method. */
	const char *p[1] = { u.id };
	hw_app_pg_result res;
	int other_count = 0;
	if (fb_pg_exec(st->host,
	               "SELECT COUNT(*) FROM \"account\" WHERE \"userId\" = $1 AND \"providerId\" <> 'discord'",
	               1, p, &res) == 0 && res.row_count > 0 && res.rows[0].cols[0]) {
		other_count = atoi(res.rows[0].cols[0]);
	}
	fb_pg_result_free(&res);

	if (other_count <= 0) {
		(void)fb_http_set_json(resp, 400,
		                       "{\"error\":\"This is your account's only way to sign in. Add a password or another sign-in method first.\"}");
		return 1;
	}

	char discord_id[FB_ID_MAX] = { 0 };
	int had_discord = fb_discord_find_linked_id(st->host, u.id, discord_id, sizeof(discord_id));

	if (fb_discord_unlink_account(st->host, u.id) != 0) {
		(void)fb_http_set_json(resp, 500, "{\"error\":\"Could not unlink Discord account\"}");
		return 1;
	}

	/* Best-effort revoke managed Discord roles after unlinking. */
	if (had_discord && discord_id[0]) {
		fb_role_sync_cfg rcfg;
		fb_role_sync_cfg_from_env(st->host, &rcfg);
		if (rcfg.guild_id[0]) {
			(void)fb_discord_sync_user_roles(st->host, &rcfg, u.id, discord_id, NULL);
		}
	}

	(void)fb_http_set_json(resp, 200, "{\"ok\":true}");
	return 1;
}

int fb_accounts_on_me(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	if (!st || !req || !req->path || !resp) return 0;
	if (strcmp(req->path, "/api/me") != 0) return 0;
	const char *method = req->method ? req->method : "GET";
	if (strcasecmp(method, "GET") != 0) return 0;

	if (!fb_pg_available(st->host)) {
		(void)fb_http_set_json(resp, 503, "{\"error\":\"Accounts unavailable\",\"code\":\"accounts_unavailable\"}");
		return 1;
	}

	/*
	 * Claim GET /api/me only when a Fracital session cookie or frb_ browser
	 * Bearer token is present; otherwise pass through to holt untouched.
	 */
	char raw_cookie[512];
	char btok[160];
	int has_cookie = fb_cookie_extract(req, FB_COOKIE_SESSION_SEC, raw_cookie, sizeof(raw_cookie)) ||
	                 fb_cookie_extract(req, FB_COOKIE_SESSION, raw_cookie, sizeof(raw_cookie));
	int has_btok = fb_browser_parse_bearer(req, btok, sizeof(btok));
	OPENSSL_cleanse(btok, sizeof(btok));
	if (!has_cookie && !has_btok) {
		return 0;
	}

	fb_account_user u;
	int auth_rc = fb_accounts_authenticate_req(st->host, req, &u, NULL);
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

	/* Collect linked providers + whether a credential password is set. */
	int has_password = 0;
	char providers_json[512] = "[";
	size_t ppos = 1;
	const char *ap[1] = { u.id };
	hw_app_pg_result ares;
	if (fb_pg_exec(st->host,
	               "SELECT DISTINCT \"providerId\" FROM \"account\" WHERE \"userId\" = $1",
	               1, ap, &ares) == 0) {
		int first = 1;
		for (size_t i = 0; i < ares.row_count; i++) {
			const char *pid = (ares.rows[i].col_count > 0 && ares.rows[i].cols[0]) ? ares.rows[i].cols[0] : "";
			if (!pid[0]) continue;
			if (strcmp(pid, "credential") == 0) has_password = 1;
			char epid[64];
			fb_json_escape(pid, epid, sizeof(epid));
			if (ppos + strlen(epid) + 4 < sizeof(providers_json)) {
				ppos += (size_t)snprintf(providers_json + ppos, sizeof(providers_json) - ppos,
				                         "%s\"%s\"", first ? "" : ",", epid);
				first = 0;
			}
		}
	}
	fb_pg_result_free(&ares);
	if (ppos + 2 < sizeof(providers_json)) {
		providers_json[ppos++] = ']';
		providers_json[ppos] = '\0';
	}

	/* Collect Last.fm link status (if connected) & whether API credentials are set. */
	const char *lf_key = getenv("LASTFM_API_KEY");
	const char *lf_sec = getenv("LASTFM_API_SECRET");
	int lastfm_available = (lf_key && lf_key[0] != '\0' && lf_sec && lf_sec[0] != '\0');
	char lfm_json[512] = "null";
	hw_app_pg_result lres;
	if (fb_pg_exec(st->host,
	               "SELECT \"accountId\", COALESCE(\"accessToken\", '') "
	               "FROM \"account\" WHERE \"userId\" = $1 AND \"providerId\" = 'lastfm' LIMIT 1",
	               1, ap, &lres) == 0 && lres.row_count > 0 && lres.rows[0].col_count >= 2) {
		const char *lfm_user = lres.rows[0].cols[0] ? lres.rows[0].cols[0] : "";
		const char *lfm_sk = lres.rows[0].cols[1] ? lres.rows[0].cols[1] : "";
		if (lfm_user[0]) {
			char eluser[128];
			fb_json_escape(lfm_user, eluser, sizeof(eluser));
			snprintf(lfm_json, sizeof(lfm_json),
			         "{\"username\":\"%s\",\"image\":\"\",\"playcount\":0,"
			         "\"url\":\"https://www.last.fm/user/%s\",\"needsReconnect\":%s}",
			         eluser, eluser, lfm_sk[0] ? "false" : "true");
		}
	}
	fb_pg_result_free(&lres);

	/* Collect ListenBrainz link status (if connected). */
	char lb_json[512] = "null";
	hw_app_pg_result lbres;
	if (fb_pg_exec(st->host,
	               "SELECT username, COALESCE(token, '') FROM fracital_listenbrainz WHERE user_id = $1 LIMIT 1",
	               1, ap, &lbres) == 0 && lbres.row_count > 0 && lbres.rows[0].col_count >= 2) {
		const char *lb_user = lbres.rows[0].cols[0] ? lbres.rows[0].cols[0] : "";
		const char *lb_tok = lbres.rows[0].cols[1] ? lbres.rows[0].cols[1] : "";
		if (lb_user[0]) {
			char elbuser[128], lb_uenc[256];
			fb_json_escape(lb_user, elbuser, sizeof(elbuser));
			url_encode_str(lb_user, lb_uenc, sizeof(lb_uenc));
			snprintf(lb_json, sizeof(lb_json),
			         "{\"username\":\"%s\",\"listenCount\":0,"
			         "\"url\":\"https://listenbrainz.org/user/%s/\",\"needsReconnect\":%s}",
			         elbuser, lb_uenc, lb_tok[0] ? "false" : "true");
		}
	}
	fb_pg_result_free(&lbres);

	/* Collect billing subscription + promo premiumUntil. */
	const char *stripe_key = getenv("STRIPE_SECRET_KEY");
	const char *p_mon = getenv("STRIPE_PRICE_MONTHLY");
	const char *p_ann = getenv("STRIPE_PRICE_ANNUAL");
	int billing_enabled = (stripe_key && stripe_key[0] && p_mon && p_mon[0] && p_ann && p_ann[0]) ? 1 : 0;
	char sub_json[512] = "null";
	int has_paid = 0;
	hw_app_pg_result bres;
	if (fb_pg_exec(st->host,
	               "SELECT COALESCE(status, ''), COALESCE(plan, ''), "
	               "COALESCE(current_period_end::text, ''), COALESCE(cancel_at::text, '') "
	               "FROM fracital_billing WHERE user_id = $1 LIMIT 1",
	               1, ap, &bres) == 0 && bres.row_count > 0 && bres.rows[0].col_count >= 4) {
		const char *bst = bres.rows[0].cols[0] ? bres.rows[0].cols[0] : "";
		const char *bpl = bres.rows[0].cols[1] ? bres.rows[0].cols[1] : "";
		const char *bcpe = bres.rows[0].cols[2] ? bres.rows[0].cols[2] : "";
		const char *bca = bres.rows[0].cols[3] ? bres.rows[0].cols[3] : "";
		if (strcmp(bst, "active") == 0 || strcmp(bst, "trialing") == 0 || strcmp(bst, "past_due") == 0) {
			has_paid = 1;
			char ebpl[64], ebst[64], ere[80], eend[80];
			fb_json_escape(bpl, ebpl, sizeof(ebpl));
			fb_json_escape(bst, ebst, sizeof(ebst));
			fb_json_escape(bca[0] ? "" : bcpe, ere, sizeof(ere));
			fb_json_escape(bca, eend, sizeof(eend));
			snprintf(sub_json, sizeof(sub_json),
			         "{\"plan\":%s%s%s,\"status\":\"%s\",\"renewsAt\":%s%s%s,\"endsAt\":%s%s%s}",
			         ebpl[0] ? "\"" : "null", ebpl[0] ? ebpl : "", ebpl[0] ? "\"" : "",
			         ebst,
			         ere[0] ? "\"" : "null", ere[0] ? ere : "", ere[0] ? "\"" : "",
			         eend[0] ? "\"" : "null", eend[0] ? eend : "", eend[0] ? "\"" : "");
		}
	}
	fb_pg_result_free(&bres);

	char prem_until_json[96] = "null";
	if (!has_paid) {
		hw_app_pg_result mres;
		if (fb_pg_exec(st->host,
		               "SELECT COALESCE(premium, false), "
		               "CASE WHEN premium_until > NOW() THEN premium_until::text ELSE '' END "
		               "FROM fracital_user_meta WHERE user_id = $1 LIMIT 1",
		               1, ap, &mres) == 0 && mres.row_count > 0 && mres.rows[0].col_count >= 2) {
			int adm_prem = parse_pg_bool(mres.rows[0].cols[0]);
			const char *pu = mres.rows[0].cols[1] ? mres.rows[0].cols[1] : "";
			if (!adm_prem && pu[0]) {
				char epu[80];
				fb_json_escape(pu, epu, sizeof(epu));
				snprintf(prem_until_json, sizeof(prem_until_json), "\"%s\"", epu);
			}
		}
		fb_pg_result_free(&mres);
	}

	const char *dbot = getenv("DISCORD_BOT_TOKEN");
	int discord_activity = (dbot && dbot[0] != '\0') ? 1 : 0;

	/* Last.fm-only accounts have a reserved @lastfm.invalid placeholder email. */
	size_t email_len = strlen(u.email);
	const char *lf_suffix = "@lastfm.invalid";
	size_t lf_suf_len = strlen(lf_suffix);
	int placeholder_email = (email_len >= lf_suf_len &&
	                         strcasecmp(u.email + email_len - lf_suf_len, lf_suffix) == 0);

	char eid[128], ename[256], eemail[512], eimg[1024], euname[128];
	fb_json_escape(u.id, eid, sizeof(eid));
	fb_json_escape(u.name, ename, sizeof(ename));
	if (placeholder_email) {
		eemail[0] = '\0';
	} else {
		fb_json_escape(u.email, eemail, sizeof(eemail));
	}
	fb_json_escape(u.image, eimg, sizeof(eimg));
	fb_json_escape(u.username, euname, sizeof(euname));

	int is_admin = fb_accounts_is_admin(&u);

	char out[8192];
	snprintf(out, sizeof(out),
	         "{\"user\":{\"id\":\"%s\",\"name\":\"%s\",\"email\":%s%s%s,"
	         "\"image\":%s%s%s,\"emailVerified\":%s},"
	         "\"hasPassword\":%s,\"providers\":%s,\"passkeys\":0,"
	         "\"lastfm\":%s,\"lastfmAvailable\":%s,\"listenbrainz\":%s,"
	         "\"discordPresence\":null,\"discordActivity\":%s,"
	         "\"isAdmin\":%s,\"username\":%s%s%s,\"premium\":%s,"
	         "\"premiumUntil\":%s,\"hadPremium\":%s,"
	         "\"billing\":{\"enabled\":%s,\"subscription\":%s}}",
	         eid, ename,
	         eemail[0] ? "\"" : "null", eemail[0] ? eemail : "", eemail[0] ? "\"" : "",
	         eimg[0] ? "\"" : "null", eimg[0] ? eimg : "", eimg[0] ? "\"" : "",
	         (!placeholder_email && u.email_verified) ? "true" : "false",
	         has_password ? "true" : "false", providers_json,
	         lfm_json, lastfm_available ? "true" : "false", lb_json,
	         discord_activity ? "true" : "false",
	         is_admin ? "true" : "false",
	         euname[0] ? "\"" : "null", euname[0] ? euname : "", euname[0] ? "\"" : "",
	         u.premium ? "true" : "false",
	         prem_until_json,
	         u.had_premium ? "true" : "false",
	         billing_enabled ? "true" : "false",
	         sub_json);

	(void)fb_http_add_header(resp, "Cache-Control: private, no-store");
	(void)fb_http_set_json(resp, 200, out);
	return 1;
}

static int handle_get_session(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user u;
	fb_account_session sess;
	memset(&sess, 0, sizeof(sess));
	int auth_rc = fb_accounts_authenticate_req(st->host, req, &u, &sess);
	(void)fb_http_add_header(resp, "Cache-Control: private, no-store");
	if (auth_rc == -1) {
		(void)fb_http_set_json(resp, 503, "{\"error\":\"Accounts unavailable\",\"code\":\"accounts_unavailable\"}");
		return 1;
	}
	if (auth_rc != 1) {
		(void)fb_http_set_json(resp, 200, "null");
		return 1;
	}
	char ujson[3072], out[4096];
	format_user_json(&u, ujson, sizeof(ujson));
	snprintf(out, sizeof(out), "{\"user\":%s,\"session\":{\"id\":\"%s\",\"userId\":\"%s\",\"expiresAt\":%lld}}",
	         ujson, sess.id, u.id, (long long)sess.expires_at);
	(void)fb_http_set_json(resp, 200, out);
	return 1;
}

static int handle_change_password(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user u;
	fb_account_session sess;
	memset(&sess, 0, sizeof(sess));
	/* Require web session cookie (never allow frb_ browser Bearer token to change password). */
	int auth_rc = fb_accounts_authenticate_cookie(st->host, req, &u, &sess);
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

	if (!req->body || req->body_len == 0 || req->body_len > 2048) {
		(void)fb_http_set_json(resp, 400, "{\"error\":\"Invalid JSON body\"}");
		return 1;
	}
	char body[2048];
	memcpy(body, req->body, req->body_len);
	body[req->body_len] = '\0';

	char cur_pw[160] = { 0 }, new_pw[160] = { 0 };
	(void)fb_json_get_string(body, "currentPassword", cur_pw, sizeof(cur_pw));
	(void)fb_json_get_string(body, "newPassword", new_pw, sizeof(new_pw));
	int revoke_others = fb_json_get_bool(body, "revokeOtherSessions", 0);

	size_t new_len = strlen(new_pw);
	if (!cur_pw[0]) {
		OPENSSL_cleanse(cur_pw, sizeof(cur_pw));
		OPENSSL_cleanse(new_pw, sizeof(new_pw));
		(void)fb_http_set_json(resp, 400, "{\"error\":\"Current password is required\"}");
		return 1;
	}
	if (new_len < 8 || new_len > 120) {
		OPENSSL_cleanse(cur_pw, sizeof(cur_pw));
		OPENSSL_cleanse(new_pw, sizeof(new_pw));
		(void)fb_http_set_json(resp, 400, "{\"error\":\"Password must be 8 to 120 characters\"}");
		return 1;
	}

	const char *ap[1] = { u.id };
	hw_app_pg_result ares;
	if (fb_pg_exec(st->host,
	               "SELECT password FROM \"account\" "
	               "WHERE \"userId\" = $1 AND \"providerId\" = 'credential' LIMIT 1",
	               1, ap, &ares) != 0) {
		fb_pg_result_free(&ares);
		OPENSSL_cleanse(cur_pw, sizeof(cur_pw));
		OPENSSL_cleanse(new_pw, sizeof(new_pw));
		(void)fb_http_set_json(resp, 503, "{\"error\":\"Accounts unavailable\",\"code\":\"accounts_unavailable\"}");
		return 1;
	}
	if (ares.row_count == 0 || !ares.rows[0].cols[0] || !ares.rows[0].cols[0][0]) {
		fb_pg_result_free(&ares);
		OPENSSL_cleanse(cur_pw, sizeof(cur_pw));
		OPENSSL_cleanse(new_pw, sizeof(new_pw));
		(void)fb_http_set_json(resp, 400, "{\"error\":\"Invalid current password\"}");
		return 1;
	}
	int verified = fb_password_verify(cur_pw, ares.rows[0].cols[0]);
	OPENSSL_cleanse(cur_pw, sizeof(cur_pw));
	fb_pg_result_free(&ares);
	if (verified != 1) {
		OPENSSL_cleanse(new_pw, sizeof(new_pw));
		(void)fb_http_set_json(resp, 400, "{\"error\":\"Invalid current password\"}");
		return 1;
	}

	char pw_hash[FB_PASSWORD_HASH_MAX];
	if (fb_password_hash(new_pw, pw_hash, sizeof(pw_hash)) != 0) {
		OPENSSL_cleanse(new_pw, sizeof(new_pw));
		(void)fb_http_set_json(resp, 500, "{\"error\":\"Password hashing failed\"}");
		return 1;
	}
	OPENSSL_cleanse(new_pw, sizeof(new_pw));

	const char *up[2] = { u.id, pw_hash };
	hw_app_pg_result ures;
	if (fb_pg_exec(st->host,
	               "UPDATE \"account\" SET password = $2, \"updatedAt\" = NOW() "
	               "WHERE \"userId\" = $1 AND \"providerId\" = 'credential'",
	               2, up, &ures) != 0) {
		fb_pg_result_free(&ures);
		OPENSSL_cleanse(pw_hash, sizeof(pw_hash));
		(void)fb_http_set_json(resp, 500, "{\"error\":\"Could not update password\"}");
		return 1;
	}
	fb_pg_result_free(&ures);
	OPENSSL_cleanse(pw_hash, sizeof(pw_hash));

	if (revoke_others && sess.id[0]) {
		const char *rp[2] = { u.id, sess.id };
		hw_app_pg_result rres;
		(void)fb_pg_exec(st->host,
		                 "DELETE FROM \"session\" WHERE \"userId\" = $1 AND id <> $2",
		                 2, rp, &rres);
		fb_pg_result_free(&rres);
	}

	char ujson[3072], out[4096];
	format_user_json(&u, ujson, sizeof(ujson));
	snprintf(out, sizeof(out), "{\"token\":null,\"user\":%s}", ujson);
	(void)fb_http_set_json(resp, 200, out);
	return 1;
}

int fb_accounts_handle_set_password(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	if (!st || !req || !resp) return -1;
	fb_account_user u;
	/* Require web session cookie (blocked for frb_ browser Bearer tokens). */
	int auth_rc = fb_accounts_authenticate_cookie(st->host, req, &u, NULL);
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

	if (!req->body || req->body_len == 0 || req->body_len > 2048) {
		(void)fb_http_set_json(resp, 400, "{\"error\":\"Passwords need 8 to 120 characters\"}");
		return 1;
	}
	char body[2048];
	memcpy(body, req->body, req->body_len);
	body[req->body_len] = '\0';

	char new_pw[160] = { 0 };
	(void)fb_json_get_string(body, "newPassword", new_pw, sizeof(new_pw));
	size_t pw_len = strlen(new_pw);
	if (pw_len < 8 || pw_len > 120) {
		OPENSSL_cleanse(new_pw, sizeof(new_pw));
		(void)fb_http_set_json(resp, 400, "{\"error\":\"Passwords need 8 to 120 characters\"}");
		return 1;
	}

	size_t elen = strlen(u.email);
	if (!u.email[0] || (elen >= 15 && strcmp(u.email + elen - 15, "@lastfm.invalid") == 0)) {
		OPENSSL_cleanse(new_pw, sizeof(new_pw));
		(void)fb_http_set_json(resp, 400, "{\"error\":\"Add an email to your account before setting a password\"}");
		return 1;
	}

	const char *cp[1] = { u.id };
	hw_app_pg_result cres;
	if (fb_pg_exec(st->host,
	               "SELECT 1 FROM \"account\" WHERE \"userId\" = $1 AND \"providerId\" = 'credential' LIMIT 1",
	               1, cp, &cres) != 0) {
		fb_pg_result_free(&cres);
		OPENSSL_cleanse(new_pw, sizeof(new_pw));
		(void)fb_http_set_json(resp, 503, "{\"error\":\"Accounts unavailable\",\"code\":\"accounts_unavailable\"}");
		return 1;
	}
	int has_cred = (cres.row_count > 0);
	fb_pg_result_free(&cres);
	if (has_cred) {
		OPENSSL_cleanse(new_pw, sizeof(new_pw));
		(void)fb_http_set_json(resp, 400, "{\"error\":\"Your account already has a password. Change it instead.\"}");
		return 1;
	}

	char pw_hash[FB_PASSWORD_HASH_MAX], acct_id[FB_ID_MAX];
	if (fb_password_hash(new_pw, pw_hash, sizeof(pw_hash)) != 0 ||
	    gen_random_id(acct_id, sizeof(acct_id)) != 0) {
		OPENSSL_cleanse(new_pw, sizeof(new_pw));
		OPENSSL_cleanse(pw_hash, sizeof(pw_hash));
		(void)fb_http_set_json(resp, 500, "{\"error\":\"Could not set your password\"}");
		return 1;
	}
	OPENSSL_cleanse(new_pw, sizeof(new_pw));

	const char *ap[4] = { acct_id, u.id, u.id, pw_hash };
	hw_app_pg_result ares;
	int rc = fb_pg_exec(st->host,
	                    "INSERT INTO \"account\" (id, \"accountId\", \"providerId\", \"userId\", password, \"createdAt\", \"updatedAt\") "
	                    "VALUES ($1, $2, 'credential', $3, $4, NOW(), NOW())",
	                    4, ap, &ares);
	fb_pg_result_free(&ares);
	OPENSSL_cleanse(pw_hash, sizeof(pw_hash));
	(void)fb_http_set_json(resp, rc == 0 ? 200 : 500,
	                       rc == 0 ? "{\"ok\":true}" : "{\"error\":\"Couldn't set your password\"}");
	return 1;
}

int fb_accounts_handle_disconnect_provider(fb_mod_state *st, const hw_app_http_req *req,
                                           const char *provider, hw_app_http_resp *resp) {
	if (!st || !req || !resp) return -1;
	fb_account_user u;
	/* Block frb_ tokens (consistent with fb_browser_route_blocked). */
	int auth_rc = fb_accounts_authenticate_cookie(st->host, req, &u, NULL);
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

	if (!provider || strcmp(provider, "credential") == 0) {
		(void)fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}
	size_t plen = strlen(provider);
	if (plen < 2 || plen > 30) {
		(void)fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}
	for (size_t i = 0; i < plen; i++) {
		unsigned char c = (unsigned char)provider[i];
		if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-')) {
			(void)fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
			return 1;
		}
	}

	const char *cp[2] = { u.id, provider };
	hw_app_pg_result cres;
	int others = 0;
	if (fb_pg_exec(st->host,
	               "SELECT COUNT(*) FROM \"account\" WHERE \"userId\" = $1 AND \"providerId\" <> $2",
	               2, cp, &cres) == 0 && cres.row_count > 0) {
		others = atoi(cres.rows[0].cols[0] ? cres.rows[0].cols[0] : "0");
	}
	fb_pg_result_free(&cres);
	if (others <= 0) {
		const char *pp[1] = { u.id };
		hw_app_pg_result pres;
		int pks = 0;
		if (fb_pg_exec(st->host, "SELECT COUNT(*) FROM passkey WHERE \"userId\" = $1",
		               1, pp, &pres) == 0 && pres.row_count > 0) {
			pks = atoi(pres.rows[0].cols[0] ? pres.rows[0].cols[0] : "0");
		}
		fb_pg_result_free(&pres);
		others += pks;
	}
	if (others <= 0) {
		(void)fb_http_set_json(
			resp, 400,
			"{\"error\":\"This is your account's only way to sign in. Add a password, passkey or another sign-in method first.\"}");
		return 1;
	}

	hw_app_pg_result dres;
	int rc = fb_pg_exec(st->host,
	                    "DELETE FROM \"account\" WHERE \"userId\" = $1 AND \"providerId\" = $2",
	                    2, cp, &dres);
	fb_pg_result_free(&dres);
	(void)fb_http_set_json(resp, rc == 0 ? 200 : 500, rc == 0 ? "{\"ok\":true}" : "{\"error\":\"Database error\"}");
	return 1;
}

int fb_accounts_on_http(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	if (!st || !req || !req->path || !resp) return 0;
	if (strncmp(req->path, "/api/auth/", 10) != 0 && strcmp(req->path, "/api/auth") != 0) {
		return 0;
	}

	const char *method = req->method ? req->method : "GET";
	const char *path = req->path;

	if (strcasecmp(method, "POST") == 0 &&
	    (strcmp(path, "/api/auth/register") == 0 || strcmp(path, "/api/auth/sign-up/email") == 0)) {
		return handle_register(st, req, resp);
	}
	if (strcasecmp(method, "POST") == 0 &&
	    (strcmp(path, "/api/auth/login") == 0 || strcmp(path, "/api/auth/sign-in/email") == 0)) {
		return handle_login(st, req, resp);
	}
	if (strcasecmp(method, "POST") == 0 && strcmp(path, "/api/auth/change-password") == 0) {
		return handle_change_password(st, req, resp);
	}
	if (strcasecmp(method, "POST") == 0 &&
	    (strcmp(path, "/api/auth/logout") == 0 || strcmp(path, "/api/auth/sign-out") == 0)) {
		return handle_logout(st, req, resp);
	}
	if (strcasecmp(method, "GET") == 0 && strcmp(path, "/api/auth/me") == 0) {
		return handle_me(st, req, resp);
	}
	if (strcasecmp(method, "GET") == 0 && strcmp(path, "/api/auth/get-session") == 0) {
		return handle_get_session(st, req, resp);
	}
	if (strcasecmp(method, "GET") == 0 && strcmp(path, "/api/auth/oauth/discord/start") == 0) {
		return handle_oauth_discord_start(st, req, resp);
	}
	if (strcasecmp(method, "GET") == 0 && strcmp(path, "/api/auth/oauth/discord/callback") == 0) {
		return handle_oauth_discord_callback(st, req, resp);
	}
	if ((strcasecmp(method, "POST") == 0 || strcasecmp(method, "DELETE") == 0) &&
	    strcmp(path, "/api/auth/oauth/discord/unlink") == 0) {
		return handle_oauth_discord_unlink(st, req, resp);
	}

	int oauth_rc = fb_oauth_providers_on_auth_http(st, req, resp);
	if (oauth_rc != 0) return oauth_rc;

	(void)fb_http_set_json(resp, 404, "{\"error\":\"Unknown auth endpoint\"}");
	return 1;
}

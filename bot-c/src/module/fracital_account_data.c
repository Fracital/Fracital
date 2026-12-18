/*
 * fracital_account_data.c - Mutable Fracital account & community data endpoints
 * in C11: game save backups, history backup toggle/sync, avatar & banner media
 * uploads, saved items/artists, playlist track editing, music likes/dislikes,
 * follows, comment & feedback interactions, store installs/likes/reports,
 * profile comments/playlists, and /api/me/chat.
 */
#define _POSIX_C_SOURCE 200809L

#include "module_internal.h"

#include <ctype.h>
#include <math.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <time.h>

#include <openssl/crypto.h>
#include <openssl/rand.h>

#define AD_GAME_SAVE_MAX_BYTES   4000000U
#define AD_GAME_SAVE_BODY_MAX    4500000U
#define AD_GAME_SAVE_MAX_COUNT   500
#define AD_GAME_SAVE_QUOTA_FREE  75000000LL
#define AD_GAME_SAVE_QUOTA_PREM  200000000LL

#define AD_HISTORY_BODY_MAX      8000000U
#define AD_HISTORY_CAP_FREE      5000
#define AD_HISTORY_CAP_PREM      20000

#define AD_AVATAR_MAX_BYTES      (3U * 1024U * 1024U)
#define AD_BANNER_BYTES_FREE     (4U * 1024U * 1024U)
#define AD_BANNER_BYTES_PREM     (15U * 1024U * 1024U)

#define AD_PLAYLIST_MAX_TRACKS   2000
#define AD_FEEDBACK_MAX          5000
#define AD_TRACK_JSON_MAX        8000U

/* ---- Dynamic string builder & tiny helpers ---- */

typedef struct ad_sb {
	char *data;
	size_t len;
	size_t cap;
	int oom;
} ad_sb;

static void ad_sb_init(ad_sb *sb, size_t initial_cap) {
	sb->len = 0;
	sb->cap = initial_cap > 64 ? initial_cap : 256;
	sb->data = malloc(sb->cap);
	sb->oom = (sb->data == NULL);
	if (sb->data) sb->data[0] = '\0';
}

static void ad_sb_free(ad_sb *sb) {
	free(sb->data);
	sb->data = NULL;
	sb->len = 0;
	sb->cap = 0;
}

static int ad_sb_reserve(ad_sb *sb, size_t extra) {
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

static void ad_sb_append_n(ad_sb *sb, const char *s, size_t n) {
	if (!s || n == 0 || sb->oom) return;
	if (ad_sb_reserve(sb, n) != 0) return;
	memcpy(sb->data + sb->len, s, n);
	sb->len += n;
	sb->data[sb->len] = '\0';
}

static void ad_sb_append(ad_sb *sb, const char *s) {
	if (!s) return;
	ad_sb_append_n(sb, s, strlen(s));
}

static void ad_sb_appendf(ad_sb *sb, const char *fmt, ...) {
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
	if (ad_sb_reserve(sb, (size_t)n) != 0) {
		va_end(ap2);
		return;
	}
	vsnprintf(sb->data + sb->len, sb->cap - sb->len, fmt, ap2);
	va_end(ap2);
	sb->len += (size_t)n;
}

static void ad_sb_append_json_str(ad_sb *sb, const char *s) {
	if (!s) {
		ad_sb_append(sb, "null");
		return;
	}
	ad_sb_append_n(sb, "\"", 1);
	for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
		unsigned char c = *p;
		if (c == '"') ad_sb_append_n(sb, "\\\"", 2);
		else if (c == '\\') ad_sb_append_n(sb, "\\\\", 2);
		else if (c == '\n') ad_sb_append_n(sb, "\\n", 2);
		else if (c == '\r') ad_sb_append_n(sb, "\\r", 2);
		else if (c == '\t') ad_sb_append_n(sb, "\\t", 2);
		else if (c < 0x20) continue;
		else ad_sb_append_n(sb, (const char *)&c, 1);
	}
	ad_sb_append_n(sb, "\"", 1);
}

static void ad_sb_append_json_str_or_null(ad_sb *sb, const char *s) {
	if (!s || !s[0]) ad_sb_append(sb, "null");
	else ad_sb_append_json_str(sb, s);
}

static const char *ad_cell(const hw_app_pg_result *res, size_t row, size_t col) {
	if (!res || row >= res->row_count || col >= res->rows[row].col_count) return "";
	return res->rows[row].cols[col] ? res->rows[row].cols[col] : "";
}

static int ad_bool(const char *val) {
	if (!val || !val[0]) return 0;
	return (val[0] == 't' || val[0] == 'T' || strcmp(val, "1") == 0 || strcasecmp(val, "true") == 0) ? 1 : 0;
}

static void ad_trim_inplace(char *s) {
	if (!s) return;
	size_t len = strlen(s);
	size_t start = 0;
	while (start < len && isspace((unsigned char)s[start])) start++;
	while (len > start && isspace((unsigned char)s[len - 1])) len--;
	size_t n = len - start;
	if (start > 0 && n > 0) memmove(s, s + start, n);
	s[n] = '\0';
}

static int ad_require_auth(const fb_host_api *host, const hw_app_http_req *req,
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

static char *ad_alloc_body(const hw_app_http_req *req, size_t max_bytes, hw_app_http_resp *resp) {
	if (!req || !req->body || req->body_len == 0) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return NULL;
	}
	if (req->body_len > max_bytes) {
		fb_http_set_json(resp, 413, "{\"error\":\"Request body too large\"}");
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

static int ad_url_decode(const char *in, size_t in_len, char *out, size_t out_cap) {
	if (!in || !out || out_cap == 0) return -1;
	size_t n = 0;
	for (size_t i = 0; i < in_len; i++) {
		char c = in[i];
		if (c == '%') {
			if (i + 2 >= in_len || !isxdigit((unsigned char)in[i + 1]) ||
			    !isxdigit((unsigned char)in[i + 2])) {
				return -1;
			}
			char hx[3] = { in[i + 1], in[i + 2], '\0' };
			unsigned long v = strtoul(hx, NULL, 16);
			if (v == 0) return -1;
			if (n + 1 >= out_cap) return -1;
			out[n++] = (char)v;
			i += 2;
		} else {
			if (n + 1 >= out_cap) return -1;
			out[n++] = c;
		}
	}
	out[n] = '\0';
	return 0;
}

static int is_valid_game_key(const char *s) {
	if (!s || !s[0]) return 0;
	size_t n = strlen(s);
	if (n == 0 || n > 100) return 0;
	for (size_t i = 0; i < n; i++) {
		unsigned char c = (unsigned char)s[i];
		if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-')) return 0;
	}
	return 1;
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

static int is_valid_digits(const char *s, size_t max_len) {
	if (!s || !s[0]) return 0;
	size_t n = strlen(s);
	if (n == 0 || n > max_len) return 0;
	for (size_t i = 0; i < n; i++) {
		if (!isdigit((unsigned char)s[i])) return 0;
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

static int gen_random_hex_24(char *out, size_t out_cap) {
	static const char hex[] = "0123456789abcdef";
	if (!out || out_cap < 25) return -1;
	uint8_t buf[12];
	if (RAND_bytes(buf, (int)sizeof(buf)) != 1) return -1;
	for (size_t i = 0; i < sizeof(buf); i++) {
		out[i * 2] = hex[buf[i] >> 4];
		out[i * 2 + 1] = hex[buf[i] & 0x0FU];
	}
	out[24] = '\0';
	return 0;
}

static const char *sniff_image_mime(const uint8_t *b, size_t len) {
	if (!b || len < 4) return NULL;
	if (len >= 8 && b[0] == 0x89 && b[1] == 0x50 && b[2] == 0x4E && b[3] == 0x47) return "image/png";
	if (b[0] == 0xFF && b[1] == 0xD8 && b[2] == 0xFF) return "image/jpeg";
	if (len >= 6 && memcmp(b, "GIF8", 4) == 0) return "image/gif";
	if (len >= 12 && memcmp(b, "RIFF", 4) == 0 && memcmp(b + 8, "WEBP", 4) == 0) return "image/webp";
	return NULL;
}

static char *bytes_to_hex_alloc(const uint8_t *b, size_t len) {
	static const char hex[] = "0123456789abcdef";
	char *out = malloc(len * 2 + 1);
	if (!out) return NULL;
	for (size_t i = 0; i < len; i++) {
		out[i * 2] = hex[b[i] >> 4];
		out[i * 2 + 1] = hex[b[i] & 0x0FU];
	}
	out[len * 2] = '\0';
	return out;
}

static void format_mb_one_dec(long long bytes, char *out, size_t cap) {
	long long tenths = (bytes + 50000LL) / 100000LL;
	if (tenths % 10 == 0) {
		snprintf(out, cap, "%lld MB", tenths / 10);
	} else {
		snprintf(out, cap, "%lld.%lld MB", tenths / 10, tenths % 10);
	}
}

/* ---- 1. Game save backups (/api/me/game-saves/<key>) ---- */

static int handle_game_save_get(fb_mod_state *st, const hw_app_http_req *req,
                                const char *key, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!ad_require_auth(st->host, req, resp, &user)) return 1;

	if (!is_valid_game_key(key)) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}

	const char *p[2] = { user.id, key };
	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "SELECT title, hash, data, updated_at::text "
	               "FROM fracital_game_saves WHERE user_id = $1 AND game_key = $2 LIMIT 1",
	               2, p, &res) != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 503, "{\"error\":\"Database unavailable\"}");
		return 1;
	}
	if (res.row_count == 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 404, "{\"error\":\"No backup for this game\"}");
		return 1;
	}

	const char *data_str = ad_cell(&res, 0, 2);
	ad_sb sb;
	ad_sb_init(&sb, strlen(data_str) + 256);
	ad_sb_append(&sb, "{\"key\":");
	ad_sb_append_json_str(&sb, key);
	ad_sb_append(&sb, ",\"title\":");
	ad_sb_append_json_str(&sb, ad_cell(&res, 0, 0));
	ad_sb_append(&sb, ",\"hash\":");
	ad_sb_append_json_str(&sb, ad_cell(&res, 0, 1));
	ad_sb_append(&sb, ",\"data\":");
	ad_sb_append_json_str(&sb, data_str);
	ad_sb_append(&sb, ",\"updatedAt\":");
	ad_sb_append_json_str(&sb, ad_cell(&res, 0, 3));
	ad_sb_append_n(&sb, "}", 1);
	fb_pg_result_free(&res);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	ad_sb_free(&sb);
	return 1;
}

static int validate_save_data_json(const char *data_str) {
	if (!data_str) return 0;
	int64_t ver = 0;
	if (!fb_json_get_int64(data_str, "v", &ver) || ver != 1) return 0;
	const char *ls_s = NULL, *ls_e = NULL;
	if (!fb_json_find_field(data_str, "ls", &ls_s, &ls_e) || !ls_s || *ls_s != '{') return 0;
	return 1;
}

static int handle_game_save_put(fb_mod_state *st, const hw_app_http_req *req,
                                const char *key, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!ad_require_auth(st->host, req, resp, &user)) return 1;

	if (!is_valid_game_key(key)) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}

	char *body = ad_alloc_body(req, AD_GAME_SAVE_BODY_MAX, resp);
	if (!body) return 1;

	char title[320] = { 0 };
	char hash[80] = { 0 };
	char *data_str = NULL;
	size_t data_len = 0;

	int has_title = fb_json_get_string(body, "title", title, sizeof(title));
	int has_hash = fb_json_get_string(body, "hash", hash, sizeof(hash));
	int drc = fb_json_get_string_alloc(body, "data", &data_str, &data_len, AD_GAME_SAVE_MAX_BYTES);
	free(body);

	if (!has_title || !title[0] || strlen(title) > 300 ||
	    !has_hash || !hash[0] || strlen(hash) > 64 ||
	    drc != 1 || !data_str || data_len < 2 || data_len > AD_GAME_SAVE_MAX_BYTES) {
		free(data_str);
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}

	if (!validate_save_data_json(data_str)) {
		free(data_str);
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid save data\"}");
		return 1;
	}

	const char *qp[2] = { user.id, key };
	hw_app_pg_result ores, cres;
	int other_count = 0;
	long long other_used = 0;
	long long current_size = 0;
	long long quota = user.premium ? AD_GAME_SAVE_QUOTA_PREM : AD_GAME_SAVE_QUOTA_FREE;

	if (fb_pg_exec(st->host,
	               "SELECT COUNT(*), COALESCE(SUM(size), 0) "
	               "FROM fracital_game_saves WHERE user_id = $1 AND game_key <> $2",
	               2, qp, &ores) != 0) {
		fb_pg_result_free(&ores);
		free(data_str);
		fb_http_set_json(resp, 503, "{\"error\":\"Database unavailable\"}");
		return 1;
	}
	if (ores.row_count > 0) {
		other_count = atoi(ad_cell(&ores, 0, 0));
		other_used = strtoll(ad_cell(&ores, 0, 1), NULL, 10);
	}
	fb_pg_result_free(&ores);

	if (fb_pg_exec(st->host,
	               "SELECT size FROM fracital_game_saves WHERE user_id = $1 AND game_key = $2 LIMIT 1",
	               2, qp, &cres) == 0 && cres.row_count > 0) {
		current_size = strtoll(ad_cell(&cres, 0, 0), NULL, 10);
	}
	fb_pg_result_free(&cres);

	if (other_count >= AD_GAME_SAVE_MAX_COUNT) {
		free(data_str);
		fb_http_set_json(resp, 409, "{\"error\":\"Too many game backups\"}");
		return 1;
	}

	long long size = (long long)data_len;
	long long used = other_used + size;
	if (used > quota && size > current_size) {
		free(data_str);
		char used_mb[32], quota_mb[32], prem_mb[32], msg[256];
		format_mb_one_dec(other_used, used_mb, sizeof(used_mb));
		format_mb_one_dec(quota, quota_mb, sizeof(quota_mb));
		format_mb_one_dec(AD_GAME_SAVE_QUOTA_PREM, prem_mb, sizeof(prem_mb));
		if (quota < AD_GAME_SAVE_QUOTA_PREM) {
			snprintf(msg, sizeof(msg),
			         "Your game backups are full (%s of %s). Premium gets %s.",
			         used_mb, quota_mb, prem_mb);
		} else {
			snprintf(msg, sizeof(msg), "Your game backups are full (%s of %s).", used_mb, quota_mb);
		}
		ad_sb eb;
		ad_sb_init(&eb, 384);
		ad_sb_append(&eb, "{\"error\":");
		ad_sb_append_json_str(&eb, msg);
		ad_sb_appendf(&eb, ",\"used\":%lld,\"quota\":%lld,\"premiumQuota\":%lld}",
		              other_used, quota, AD_GAME_SAVE_QUOTA_PREM);
		fb_http_set_json(resp, 413, eb.oom ? "{\"error\":\"Game backups full\"}" : eb.data);
		ad_sb_free(&eb);
		return 1;
	}

	char size_str[32];
	snprintf(size_str, sizeof(size_str), "%lld", size);
	const char *up[6] = { user.id, key, title, hash, data_str, size_str };
	hw_app_pg_result ures;
	int urc = fb_pg_exec(
		st->host,
		"INSERT INTO fracital_game_saves (user_id, game_key, title, hash, data, size, updated_at) "
		"VALUES ($1, $2, $3, $4, $5, $6::integer, NOW()) "
		"ON CONFLICT (user_id, game_key) DO UPDATE SET "
		"title = EXCLUDED.title, hash = EXCLUDED.hash, data = EXCLUDED.data, "
		"size = EXCLUDED.size, updated_at = NOW() "
		"RETURNING updated_at::text",
		6, up, &ures);
	free(data_str);
	if (urc != 0) {
		fb_pg_result_free(&ures);
		fb_http_set_json(resp, 500, "{\"error\":\"Failed to save game backup\"}");
		return 1;
	}
	char updated_at[64] = { 0 };
	if (ures.row_count > 0) snprintf(updated_at, sizeof(updated_at), "%s", ad_cell(&ures, 0, 0));
	fb_pg_result_free(&ures);

	ad_sb sb;
	ad_sb_init(&sb, 256);
	ad_sb_append(&sb, "{\"ok\":true,\"updatedAt\":");
	ad_sb_append_json_str(&sb, updated_at);
	ad_sb_appendf(&sb, ",\"used\":%lld,\"quota\":%lld,\"premiumQuota\":%lld}",
	              used, quota, AD_GAME_SAVE_QUOTA_PREM);
	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	ad_sb_free(&sb);
	return 1;
}

static int handle_game_save_delete(fb_mod_state *st, const hw_app_http_req *req,
                                   const char *key, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!ad_require_auth(st->host, req, resp, &user)) return 1;

	if (!is_valid_game_key(key)) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}
	const char *p[2] = { user.id, key };
	hw_app_pg_result res;
	if (fb_pg_exec(st->host, "DELETE FROM fracital_game_saves WHERE user_id = $1 AND game_key = $2",
	               2, p, &res) != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 500, "{\"error\":\"Failed to delete game backup\"}");
		return 1;
	}
	fb_pg_result_free(&res);
	fb_http_set_json(resp, 200, "{\"ok\":true}");
	return 1;
}

/* ---- 2. Browsing history backups (/api/me/history-backup*) ---- */

static int handle_history_backup_enabled_put(fb_mod_state *st, const hw_app_http_req *req,
                                             hw_app_http_resp *resp) {
	fb_account_user user;
	if (!ad_require_auth(st->host, req, resp, &user)) return 1;

	char raw[256];
	if (!req->body || req->body_len == 0 || req->body_len >= sizeof(raw)) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}
	memcpy(raw, req->body, req->body_len);
	raw[req->body_len] = '\0';

	int enabled = fb_json_get_bool(raw, "enabled", -1);
	if (enabled < 0) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}

	int cap = user.premium ? AD_HISTORY_CAP_PREM : AD_HISTORY_CAP_FREE;
	const char *p[2] = { user.id, enabled ? "true" : "false" };
	hw_app_pg_result res;
	if (fb_pg_exec(
		    st->host,
		    "INSERT INTO fracital_history_backup (user_id, enabled, visits, tombstones, updated_at) "
		    "VALUES ($1, $2::boolean, '[]'::jsonb, '{\"ids\":[],\"ranges\":[],\"clearedBefore\":0}'::jsonb, NOW()) "
		    "ON CONFLICT (user_id) DO UPDATE SET enabled = $2::boolean, updated_at = NOW(), "
		    "visits = CASE WHEN $2::boolean THEN fracital_history_backup.visits ELSE '[]'::jsonb END, "
		    "tombstones = CASE WHEN $2::boolean THEN fracital_history_backup.tombstones ELSE '{\"ids\":[],\"ranges\":[],\"clearedBefore\":0}'::jsonb END "
		    "RETURNING enabled, COALESCE(jsonb_array_length(visits), 0), updated_at::text",
		    2, p, &res) != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 500, "{\"error\":\"Failed to update history backup setting\"}");
		return 1;
	}

	int out_enabled = enabled;
	int out_count = 0;
	char updated_at[64] = { 0 };
	if (res.row_count > 0) {
		out_enabled = ad_bool(ad_cell(&res, 0, 0));
		out_count = atoi(ad_cell(&res, 0, 1));
		snprintf(updated_at, sizeof(updated_at), "%s", ad_cell(&res, 0, 2));
	}
	fb_pg_result_free(&res);

	ad_sb sb;
	ad_sb_init(&sb, 256);
	ad_sb_appendf(&sb, "{\"enabled\":%s,\"cap\":%d,\"premiumCap\":%d,\"count\":%d,\"updatedAt\":",
	              out_enabled ? "true" : "false", cap, AD_HISTORY_CAP_PREM, out_count);
	ad_sb_append_json_str_or_null(&sb, updated_at);
	ad_sb_append_n(&sb, "}", 1);
	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	ad_sb_free(&sb);
	return 1;
}

static int handle_history_backup_put(fb_mod_state *st, const hw_app_http_req *req,
                                     hw_app_http_resp *resp) {
	fb_account_user user;
	if (!ad_require_auth(st->host, req, resp, &user)) return 1;

	char *body = ad_alloc_body(req, AD_HISTORY_BODY_MAX, resp);
	if (!body) return 1;

	char *visits_json = NULL;
	char *tomb_json = NULL;
	size_t vlen = 0, tlen = 0;
	int vrc = fb_json_get_raw_alloc(body, "visits", &visits_json, &vlen, AD_HISTORY_BODY_MAX);
	int trc = fb_json_get_raw_alloc(body, "tombstones", &tomb_json, &tlen, 512000U);
	free(body);

	if (vrc != 1 || trc != 1 || !visits_json || visits_json[0] != '[' ||
	    !tomb_json || tomb_json[0] != '{') {
		free(visits_json);
		free(tomb_json);
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}

	const char *cp[1] = { user.id };
	hw_app_pg_result chk;
	if (fb_pg_exec(st->host, "SELECT enabled FROM fracital_history_backup WHERE user_id = $1 LIMIT 1",
	               1, cp, &chk) != 0) {
		fb_pg_result_free(&chk);
		free(visits_json);
		free(tomb_json);
		fb_http_set_json(resp, 503, "{\"error\":\"Database unavailable\"}");
		return 1;
	}
	int enabled = (chk.row_count > 0 && ad_bool(ad_cell(&chk, 0, 0)));
	fb_pg_result_free(&chk);
	if (!enabled) {
		free(visits_json);
		free(tomb_json);
		fb_http_set_json(resp, 403, "{\"error\":\"History backup is off\"}");
		return 1;
	}

	int cap = user.premium ? AD_HISTORY_CAP_PREM : AD_HISTORY_CAP_FREE;
	char cap_str[16];
	snprintf(cap_str, sizeof(cap_str), "%d", cap);

	const char *mp[4] = { user.id, visits_json, tomb_json, cap_str };
	hw_app_pg_result mres;
	int mrc = fb_pg_exec(
		st->host,
		"WITH cur AS (SELECT visits, tombstones FROM fracital_history_backup WHERE user_id = $1), "
		"inc AS (SELECT $2::jsonb AS visits, $3::jsonb AS tombstones), "
		"merged_cleared AS ("
		"  SELECT GREATEST("
		"    COALESCE((cur.tombstones->>'clearedBefore')::double precision, 0), "
		"    COALESCE((inc.tombstones->>'clearedBefore')::double precision, 0)"
		"  ) AS cleared_before FROM cur, inc"
		"), "
		"merged_ids AS ("
		"  SELECT COALESCE(jsonb_agg(id ORDER BY max_ord ASC), '[]'::jsonb) AS ids FROM ("
		"    SELECT id, MAX(ord) AS max_ord FROM ("
		"      SELECT value #>> '{}' AS id, ordinality::bigint AS ord "
		"      FROM cur, jsonb_array_elements(COALESCE(cur.tombstones->'ids', '[]'::jsonb)) WITH ORDINALITY "
		"      UNION ALL "
		"      SELECT value #>> '{}' AS id, 1000000000::bigint + ordinality::bigint AS ord "
		"      FROM inc, jsonb_array_elements(COALESCE(inc.tombstones->'ids', '[]'::jsonb)) WITH ORDINALITY"
		"    ) raw_ids GROUP BY id ORDER BY max_ord DESC LIMIT 2000"
		"  ) limited_ids"
		"), "
		"merged_ranges AS ("
		"  SELECT COALESCE(jsonb_agg(rng ORDER BY max_ord ASC), '[]'::jsonb) AS ranges FROM ("
		"    SELECT (ARRAY_AGG(rng ORDER BY ord DESC))[1] AS rng, MAX(ord) AS max_ord FROM ("
		"      SELECT value AS rng, ordinality::bigint AS ord "
		"      FROM cur, jsonb_array_elements(COALESCE(cur.tombstones->'ranges', '[]'::jsonb)) WITH ORDINALITY "
		"      UNION ALL "
		"      SELECT value AS rng, 1000000000::bigint + ordinality::bigint AS ord "
		"      FROM inc, jsonb_array_elements(COALESCE(inc.tombstones->'ranges', '[]'::jsonb)) WITH ORDINALITY"
		"    ) r0 GROUP BY (rng->>'from'), (rng->>'to') ORDER BY max_ord DESC LIMIT 50"
		"  ) limited_ranges"
		"), "
		"final_tomb AS ("
		"  SELECT jsonb_build_object("
		"    'ids', (SELECT ids FROM merged_ids), "
		"    'ranges', (SELECT ranges FROM merged_ranges), "
		"    'clearedBefore', (SELECT cleared_before FROM merged_cleared)"
		"  ) AS tombstones"
		"), "
		"merged_visits AS ("
		"  SELECT COALESCE(jsonb_agg(v), '[]'::jsonb) AS visits FROM ("
		"    SELECT v FROM ("
		"      SELECT DISTINCT ON (v->>'id') v FROM ("
		"        SELECT value AS v FROM cur, jsonb_array_elements(cur.visits) "
		"        UNION ALL "
		"        SELECT value AS v FROM inc, jsonb_array_elements(inc.visits)"
		"      ) all_v CROSS JOIN final_tomb t "
		"      WHERE COALESCE((v->>'at')::double precision, 0) >= (t.tombstones->>'clearedBefore')::double precision "
		"        AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(t.tombstones->'ids') tid WHERE tid = (v->>'id')) "
		"        AND NOT EXISTS ("
		"          SELECT 1 FROM jsonb_array_elements(t.tombstones->'ranges') rng "
		"          WHERE COALESCE((v->>'at')::double precision, 0) >= (rng->>'from')::double precision "
		"            AND COALESCE((v->>'at')::double precision, 0) <= (rng->>'to')::double precision"
		"        ) "
		"      ORDER BY v->>'id', (COALESCE(length(v->>'title'), 0) + CASE WHEN COALESCE(v->>'icon', '') <> '' THEN 1000 ELSE 0 END) DESC"
		"    ) deduped ORDER BY COALESCE((v->>'at')::double precision, 0) DESC LIMIT $4::int"
		"  ) capped"
		") "
		"UPDATE fracital_history_backup b "
		"SET visits = (SELECT visits FROM merged_visits), "
		"    tombstones = (SELECT tombstones FROM final_tomb), "
		"    updated_at = NOW() "
		"WHERE b.user_id = $1 "
		"RETURNING b.enabled, COALESCE(jsonb_array_length(b.visits), 0), "
		"          b.updated_at::text, b.visits::text, b.tombstones::text",
		4, mp, &mres);
	free(visits_json);
	free(tomb_json);

	if (mrc != 0 || mres.row_count == 0) {
		fb_pg_result_free(&mres);
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}

	const char *out_v = ad_cell(&mres, 0, 3);
	const char *out_t = ad_cell(&mres, 0, 4);
	int out_count = atoi(ad_cell(&mres, 0, 1));
	if (out_v[0] != '[') out_v = "[]";
	if (out_t[0] != '{') out_t = "{\"ids\":[],\"ranges\":[],\"clearedBefore\":0}";

	ad_sb sb;
	ad_sb_init(&sb, strlen(out_v) + strlen(out_t) + 256);
	ad_sb_appendf(&sb, "{\"enabled\":true,\"cap\":%d,\"premiumCap\":%d,\"count\":%d,\"updatedAt\":",
	              cap, AD_HISTORY_CAP_PREM, out_count);
	ad_sb_append_json_str_or_null(&sb, ad_cell(&mres, 0, 2));
	ad_sb_append(&sb, ",\"visits\":");
	ad_sb_append(&sb, out_v);
	ad_sb_append(&sb, ",\"tombstones\":");
	ad_sb_append(&sb, out_t);
	ad_sb_append_n(&sb, "}", 1);
	fb_pg_result_free(&mres);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	ad_sb_free(&sb);
	return 1;
}

/* ---- 3. Avatar & banner uploads (/api/me/avatar, /api/me/public-profile/banner) ---- */

static int handle_me_avatar_post(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!ad_require_auth(st->host, req, resp, &user)) return 1;

	if (!req->body || req->body_len == 0) {
		fb_http_set_json(resp, 400, "{\"error\":\"Empty file\"}");
		return 1;
	}
	if (req->body_len > AD_AVATAR_MAX_BYTES) {
		fb_http_set_json(resp, 413, "{\"error\":\"Image too large (max 3MB)\"}");
		return 1;
	}
	const char *mime = sniff_image_mime((const uint8_t *)req->body, req->body_len);
	if (!mime) {
		fb_http_set_json(resp, 415, "{\"error\":\"Upload a PNG, JPEG, WebP or GIF image\"}");
		return 1;
	}

	char id[32];
	if (gen_random_hex_24(id, sizeof(id)) != 0) {
		fb_http_set_json(resp, 500, "{\"error\":\"ID generation failed\"}");
		return 1;
	}

	char *hex = bytes_to_hex_alloc((const uint8_t *)req->body, req->body_len);
	if (!hex) {
		fb_http_set_json(resp, 500, "{\"error\":\"Out of memory\"}");
		return 1;
	}

	char owner[FB_ID_MAX + 8];
	snprintf(owner, sizeof(owner), "user:%s", user.id);

	const char *dp[1] = { owner };
	hw_app_pg_result dres;
	(void)fb_pg_exec(st->host, "DELETE FROM artist_media WHERE artist_id = $1", 1, dp, &dres);
	fb_pg_result_free(&dres);

	char size_str[32];
	snprintf(size_str, sizeof(size_str), "%zu", req->body_len);
	const char *ip[6] = { id, owner, mime, hex, size_str, user.id };
	hw_app_pg_result ires;
	int irc = fb_pg_exec(
		st->host,
		"INSERT INTO artist_media (id, artist_id, mime, bytes, size, created_by) "
		"VALUES ($1, $2, $3, decode($4, 'hex'), $5::integer, $6)",
		6, ip, &ires);
	free(hex);
	fb_pg_result_free(&ires);
	if (irc != 0) {
		fb_http_set_json(resp, 500, "{\"error\":\"Failed to store avatar\"}");
		return 1;
	}

	char url[96];
	snprintf(url, sizeof(url), "/api/artist-media/%s", id);
	const char *up[2] = { user.id, url };
	hw_app_pg_result ures;
	if (fb_pg_exec(st->host, "UPDATE \"user\" SET image = $2, \"updatedAt\" = NOW() WHERE id = $1",
	               2, up, &ures) != 0) {
		fb_pg_result_free(&ures);
		fb_http_set_json(resp, 500, "{\"error\":\"Failed to update profile image\"}");
		return 1;
	}
	fb_pg_result_free(&ures);

	ad_sb sb;
	ad_sb_init(&sb, 128);
	ad_sb_append(&sb, "{\"url\":");
	ad_sb_append_json_str(&sb, url);
	ad_sb_append_n(&sb, "}", 1);
	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	ad_sb_free(&sb);
	return 1;
}

static int parse_json_number_field(const char *json, const char *key, double *out) {
	const char *vs = NULL, *ve = NULL;
	if (!fb_json_find_field(json, key, &vs, &ve)) return 0;
	size_t len = (size_t)(ve - vs);
	if (len == 0 || len >= 48) return 0;
	char buf[48];
	memcpy(buf, vs, len);
	buf[len] = '\0';
	char *end = NULL;
	double v = strtod(buf, &end);
	if (end != buf + len || !isfinite(v)) return 0;
	*out = v;
	return 1;
}

static int build_public_profile_settings_json(const fb_host_api *host, const char *user_id, ad_sb *sb) {
	const char *p[1] = { user_id };
	hw_app_pg_result res;
	char bio[320] = { 0 };
	char banner[256] = { 0 };
	char banner_color[16] = { 0 };
	char hidden_json[512] = "[]";
	char interests_json[2048] = "[]";
	char links_json[2048] = "[]";
	char crop_json[256] = "null";
	int is_private = 0;

	if (fb_pg_exec(host,
	               "SELECT COALESCE(bio, ''), COALESCE(banner, ''), COALESCE(banner_color, ''), "
	               "COALESCE(private, false), COALESCE(to_json(hidden)::text, '[]'), "
	               "COALESCE(interests::text, '[]'), COALESCE(to_json(links)::text, '[]'), "
	               "COALESCE(banner_crop::text, 'null') "
	               "FROM fracital_profiles WHERE user_id = $1 LIMIT 1",
	               1, p, &res) == 0 && res.row_count > 0) {
		snprintf(bio, sizeof(bio), "%s", ad_cell(&res, 0, 0));
		snprintf(banner, sizeof(banner), "%s", ad_cell(&res, 0, 1));
		snprintf(banner_color, sizeof(banner_color), "%s", ad_cell(&res, 0, 2));
		is_private = ad_bool(ad_cell(&res, 0, 3));
		const char *hj = ad_cell(&res, 0, 4);
		if (hj[0] == '[') snprintf(hidden_json, sizeof(hidden_json), "%s", hj);
		const char *ij = ad_cell(&res, 0, 5);
		if (ij[0] == '[') snprintf(interests_json, sizeof(interests_json), "%s", ij);
		const char *lj = ad_cell(&res, 0, 6);
		if (lj[0] == '[') snprintf(links_json, sizeof(links_json), "%s", lj);
		const char *cj = ad_cell(&res, 0, 7);
		if (cj[0] == '{') snprintf(crop_json, sizeof(crop_json), "%s", cj);
	}
	fb_pg_result_free(&res);

	ad_sb_append(sb, "{\"bio\":");
	ad_sb_append_json_str(sb, bio);
	ad_sb_append(sb, ",\"banner\":");
	ad_sb_append_json_str_or_null(sb, banner);
	ad_sb_append(sb, ",\"bannerColor\":");
	ad_sb_append_json_str_or_null(sb, banner_color);
	ad_sb_append(sb, ",\"bannerCrop\":");
	ad_sb_append(sb, crop_json);
	ad_sb_appendf(sb, ",\"private\":%s,\"hidden\":", is_private ? "true" : "false");
	ad_sb_append(sb, hidden_json);
	ad_sb_append(sb, ",\"interests\":");
	ad_sb_append(sb, interests_json);
	ad_sb_append(sb, ",\"links\":");
	ad_sb_append(sb, links_json);
	ad_sb_append_n(sb, "}", 1);
	return sb->oom ? -1 : 0;
}

static int handle_me_banner_post(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!ad_require_auth(st->host, req, resp, &user)) return 1;

	if (!req->body || req->body_len == 0) {
		fb_http_set_json(resp, 400, "{\"error\":\"Empty file\"}");
		return 1;
	}
	size_t max_bytes = user.premium ? AD_BANNER_BYTES_PREM : AD_BANNER_BYTES_FREE;
	if (req->body_len > max_bytes) {
		fb_http_set_json(resp, 413, "{\"error\":\"Banners are up to 4 MB (15 MB with Premium)\"}");
		return 1;
	}
	const char *mime = sniff_image_mime((const uint8_t *)req->body, req->body_len);
	if (!mime) {
		fb_http_set_json(resp, 415, "{\"error\":\"Upload a PNG, JPEG, WebP or GIF image\"}");
		return 1;
	}

	char crop_sql[256] = { 0 };
	const char *raw_crop = fb_http_get_header(req, "x-banner-crop");
	if (strcmp(mime, "image/gif") == 0 && raw_crop && raw_crop[0]) {
		double cx = 0, cy = 0, cw = 0, ch = 0;
		if (!parse_json_number_field(raw_crop, "x", &cx) ||
		    !parse_json_number_field(raw_crop, "y", &cy) ||
		    !parse_json_number_field(raw_crop, "w", &cw) ||
		    !parse_json_number_field(raw_crop, "h", &ch) ||
		    cx < 0.0 || cy < 0.0 || cw <= 0.0 || ch <= 0.0 ||
		    cx > 1.0 || cy > 1.0 || cw > 1.0 || ch > 1.0 ||
		    cx + cw > 1.001 || cy + ch > 1.001) {
			fb_http_set_json(resp, 400, "{\"error\":\"Invalid crop\"}");
			return 1;
		}
		snprintf(crop_sql, sizeof(crop_sql), "{\"x\":%.6g,\"y\":%.6g,\"w\":%.6g,\"h\":%.6g}", cx, cy, cw, ch);
	}

	char id[32];
	if (gen_random_hex_24(id, sizeof(id)) != 0) {
		fb_http_set_json(resp, 500, "{\"error\":\"ID generation failed\"}");
		return 1;
	}
	char *hex = bytes_to_hex_alloc((const uint8_t *)req->body, req->body_len);
	if (!hex) {
		fb_http_set_json(resp, 500, "{\"error\":\"Out of memory\"}");
		return 1;
	}

	const char *dp[1] = { user.id };
	hw_app_pg_result dres;
	(void)fb_pg_exec(st->host, "DELETE FROM fracital_profile_media WHERE user_id = $1", 1, dp, &dres);
	fb_pg_result_free(&dres);

	char size_str[32];
	snprintf(size_str, sizeof(size_str), "%zu", req->body_len);
	const char *ip[5] = { id, user.id, mime, hex, size_str };
	hw_app_pg_result ires;
	int irc = fb_pg_exec(
		st->host,
		"INSERT INTO fracital_profile_media (id, user_id, mime, bytes, size) "
		"VALUES ($1, $2, $3, decode($4, 'hex'), $5::integer)",
		5, ip, &ires);
	free(hex);
	fb_pg_result_free(&ires);
	if (irc != 0) {
		fb_http_set_json(resp, 500, "{\"error\":\"Failed to store banner\"}");
		return 1;
	}

	char url[96];
	snprintf(url, sizeof(url), "/api/profile-media/%s", id);
	const char *pp[3] = { user.id, url, crop_sql };
	hw_app_pg_result pres;
	(void)fb_pg_exec(
		st->host,
		"INSERT INTO fracital_profiles (user_id, banner, banner_crop, updated_at) "
		"VALUES ($1, $2, NULLIF($3, '')::jsonb, NOW()) "
		"ON CONFLICT (user_id) DO UPDATE SET banner = EXCLUDED.banner, "
		"banner_crop = EXCLUDED.banner_crop, updated_at = NOW()",
		3, pp, &pres);
	fb_pg_result_free(&pres);

	ad_sb sb;
	ad_sb_init(&sb, 1024);
	(void)build_public_profile_settings_json(st->host, user.id, &sb);
	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	ad_sb_free(&sb);
	return 1;
}

static int handle_me_banner_delete(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!ad_require_auth(st->host, req, resp, &user)) return 1;

	const char *p[1] = { user.id };
	hw_app_pg_result res1, res2;
	(void)fb_pg_exec(st->host, "DELETE FROM fracital_profile_media WHERE user_id = $1", 1, p, &res1);
	fb_pg_result_free(&res1);
	(void)fb_pg_exec(
		st->host,
		"INSERT INTO fracital_profiles (user_id, banner, banner_crop, updated_at) "
		"VALUES ($1, '', NULL, NOW()) "
		"ON CONFLICT (user_id) DO UPDATE SET banner = '', banner_crop = NULL, updated_at = NOW()",
		1, p, &res2);
	fb_pg_result_free(&res2);

	ad_sb sb;
	ad_sb_init(&sb, 1024);
	(void)build_public_profile_settings_json(st->host, user.id, &sb);
	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	ad_sb_free(&sb);
	return 1;
}

static int handle_me_game_presence_post(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!ad_require_auth(st->host, req, resp, &user)) return 1;

	char *body = ad_alloc_body(req, 4096U, resp);
	if (!body) return 1;

	if (fb_json_is_null(body, "game")) {
		free(body);
		const char *p[1] = { user.id };
		hw_app_pg_result res;
		(void)fb_pg_exec(
			st->host,
			"UPDATE fracital_game_presence SET game = NULL, started_at = NULL, updated_at = NOW() "
			"WHERE user_id = $1",
			1, p, &res);
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"ok\":true}");
		return 1;
	}

	char *game_json = NULL;
	size_t glen = 0;
	int grc = fb_json_get_raw_alloc(body, "game", &game_json, &glen, 2048U);
	free(body);
	if (grc != 1 || !game_json || game_json[0] != '{') {
		free(game_json);
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}

	char gid[140] = { 0 }, gtitle[220] = { 0 };
	int ok = fb_json_get_string(game_json, "id", gid, sizeof(gid)) &&
	         fb_json_get_string(game_json, "title", gtitle, sizeof(gtitle));
	ad_trim_inplace(gid);
	ad_trim_inplace(gtitle);
	if (!ok || !gid[0] || !gtitle[0] || strlen(gid) > 120 || strlen(gtitle) > 200) {
		free(game_json);
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}

	const char *p[3] = { user.id, game_json, gid };
	hw_app_pg_result res;
	int rc = fb_pg_exec(
		st->host,
		"INSERT INTO fracital_game_presence (user_id, game, started_at, updated_at) "
		"VALUES ($1, $2::jsonb, NOW(), NOW()) "
		"ON CONFLICT (user_id) DO UPDATE SET "
		"started_at = CASE WHEN fracital_game_presence.game IS NOT NULL AND "
		"  fracital_game_presence.game->>'id' = $3 AND "
		"  fracital_game_presence.updated_at > NOW() - INTERVAL '3 minutes' "
		"  THEN fracital_game_presence.started_at ELSE NOW() END, "
		"game = $2::jsonb, updated_at = NOW()",
		3, p, &res);
	free(game_json);
	fb_pg_result_free(&res);
	fb_http_set_json(resp, rc == 0 ? 200 : 500, rc == 0 ? "{\"ok\":true}" : "{\"error\":\"Failed to update game presence\"}");
	return 1;
}

/* ---- 4. Saved items/artists, playlist tracks, music feedback ---- */

static int handle_me_saved_one(fb_mod_state *st, const hw_app_http_req *req,
                               const char *kind, const char *raw_id, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!ad_require_auth(st->host, req, resp, &user)) return 1;

	if (strcmp(kind, "track") != 0 && strcmp(kind, "album") != 0) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}
	char item_id[256];
	if (ad_url_decode(raw_id, strlen(raw_id), item_id, sizeof(item_id)) != 0 ||
	    !item_id[0] || strlen(item_id) > 200) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}

	if (strcasecmp(req->method, "DELETE") == 0) {
		const char *p[3] = { user.id, kind, item_id };
		hw_app_pg_result res;
		int rc = fb_pg_exec(
			st->host,
			"DELETE FROM fracital_saved_items WHERE user_id = $1 AND kind = $2 AND item_id = $3",
			3, p, &res);
		fb_pg_result_free(&res);
		fb_http_set_json(resp, rc == 0 ? 200 : 500, rc == 0 ? "{\"ok\":true,\"saved\":false}" : "{\"error\":\"Database error\"}");
		return 1;
	}

	if (strcasecmp(req->method, "PUT") != 0) {
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	char *body = ad_alloc_body(req, 16384U, resp);
	if (!body) return 1;

	char *data_json = NULL;
	size_t dlen = 0;
	int drc = fb_json_get_raw_alloc(body, "data", &data_json, &dlen, AD_TRACK_JSON_MAX);
	free(body);
	if (drc == -1) {
		fb_http_set_json(resp, 400, "{\"error\":\"Item too large\"}");
		return 1;
	}
	if (drc != 1 || !data_json || data_json[0] != '{') {
		free(data_json);
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}

	char data_id[256] = { 0 }, title[512] = { 0 }, artist[512] = { 0 };
	int ok = fb_json_get_string(data_json, "id", data_id, sizeof(data_id)) &&
	         fb_json_get_string(data_json, "title", title, sizeof(title)) &&
	         fb_json_get_string(data_json, "artist", artist, sizeof(artist));
	if (!ok || !data_id[0] || !title[0] || strcmp(data_id, item_id) != 0) {
		free(data_json);
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}

	const char *p[4] = { user.id, kind, item_id, data_json };
	hw_app_pg_result res;
	int rc = fb_pg_exec(
		st->host,
		"INSERT INTO fracital_saved_items (user_id, kind, item_id, data) "
		"VALUES ($1, $2, $3, $4::jsonb) "
		"ON CONFLICT (user_id, kind, item_id) DO UPDATE SET data = EXCLUDED.data",
		4, p, &res);
	free(data_json);
	fb_pg_result_free(&res);
	fb_http_set_json(resp, rc == 0 ? 200 : 500, rc == 0 ? "{\"ok\":true,\"saved\":true}" : "{\"error\":\"Failed to save item\"}");
	return 1;
}

static int handle_me_artist_one(fb_mod_state *st, const hw_app_http_req *req,
                                const char *raw_id, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!ad_require_auth(st->host, req, resp, &user)) return 1;

	char artist_id[256];
	if (ad_url_decode(raw_id, strlen(raw_id), artist_id, sizeof(artist_id)) != 0 ||
	    !artist_id[0] || strlen(artist_id) > 200) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}

	if (strcasecmp(req->method, "DELETE") == 0) {
		const char *p[2] = { user.id, artist_id };
		hw_app_pg_result res;
		int rc = fb_pg_exec(
			st->host,
			"DELETE FROM fracital_saved_artists WHERE user_id = $1 AND artist_id = $2",
			2, p, &res);
		fb_pg_result_free(&res);
		fb_http_set_json(resp, rc == 0 ? 200 : 500, rc == 0 ? "{\"ok\":true,\"saved\":false}" : "{\"error\":\"Database error\"}");
		return 1;
	}

	if (strcasecmp(req->method, "PUT") != 0) {
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	char *body = ad_alloc_body(req, 4096U, resp);
	if (!body) return 1;

	char name[320] = { 0 };
	char picture[2048] = { 0 };
	int has_name = fb_json_get_string(body, "name", name, sizeof(name));
	(void)fb_json_get_string(body, "picture", picture, sizeof(picture));
	free(body);

	if (!has_name || !name[0] || strlen(name) > 300 || strlen(picture) > 2000) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}

	const char *p[4] = { user.id, artist_id, name, picture };
	hw_app_pg_result res;
	int rc = fb_pg_exec(
		st->host,
		"INSERT INTO fracital_saved_artists (user_id, artist_id, name, picture) "
		"VALUES ($1, $2, $3, $4) "
		"ON CONFLICT (user_id, artist_id) DO UPDATE SET name = EXCLUDED.name, picture = EXCLUDED.picture",
		4, p, &res);
	fb_pg_result_free(&res);
	fb_http_set_json(resp, rc == 0 ? 200 : 500, rc == 0 ? "{\"ok\":true,\"saved\":true}" : "{\"error\":\"Failed to save artist\"}");
	return 1;
}

static int handle_me_playlist_patch(fb_mod_state *st, const hw_app_http_req *req,
                                    const char *playlist_id, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!ad_require_auth(st->host, req, resp, &user)) return 1;

	if (!is_valid_id_token(playlist_id, 80)) {
		fb_http_set_json(resp, 404, "{\"error\":\"Playlist not found\"}");
		return 1;
	}

	char *body = ad_alloc_body(req, 1024U, resp);
	if (!body) return 1;
	char name[128] = { 0 };
	int ok = fb_json_get_string(body, "name", name, sizeof(name));
	free(body);
	ad_trim_inplace(name);
	if (!ok || !name[0] || strlen(name) > 100) {
		fb_http_set_json(resp, 400, "{\"error\":\"Give the playlist a name\"}");
		return 1;
	}

	const char *p[3] = { playlist_id, user.id, name };
	hw_app_pg_result res;
	if (fb_pg_exec(
		    st->host,
		    "UPDATE fracital_playlists SET name = $3, updated_at = NOW() "
		    "WHERE id = $1 AND user_id = $2 RETURNING id",
		    3, p, &res) != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 500, "{\"error\":\"Failed to rename playlist\"}");
		return 1;
	}
	int updated = (res.row_count > 0);
	fb_pg_result_free(&res);
	fb_http_set_json(resp, updated ? 200 : 404, updated ? "{\"ok\":true}" : "{\"error\":\"Playlist not found\"}");
	return 1;
}

static int handle_me_playlist_track_add(fb_mod_state *st, const hw_app_http_req *req,
                                        const char *playlist_id, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!ad_require_auth(st->host, req, resp, &user)) return 1;

	if (!is_valid_id_token(playlist_id, 80)) {
		fb_http_set_json(resp, 404, "{\"error\":\"Playlist not found\"}");
		return 1;
	}

	char *body = ad_alloc_body(req, 16384U, resp);
	if (!body) return 1;
	char *data_json = NULL;
	size_t dlen = 0;
	int drc = fb_json_get_raw_alloc(body, "data", &data_json, &dlen, AD_TRACK_JSON_MAX);
	free(body);
	if (drc != 1 || !data_json || data_json[0] != '{') {
		free(data_json);
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}

	char tid[256] = { 0 }, title[512] = { 0 }, artist[512] = { 0 };
	int ok = fb_json_get_string(data_json, "id", tid, sizeof(tid)) &&
	         fb_json_get_string(data_json, "title", title, sizeof(title)) &&
	         fb_json_get_string(data_json, "artist", artist, sizeof(artist));
	if (!ok || !tid[0] || strlen(tid) > 200 || !title[0]) {
		free(data_json);
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}

	const char *op[2] = { playlist_id, user.id };
	hw_app_pg_result ores;
	if (fb_pg_exec(st->host,
	               "SELECT id FROM fracital_playlists WHERE id = $1 AND user_id = $2 LIMIT 1",
	               2, op, &ores) != 0 || ores.row_count == 0) {
		fb_pg_result_free(&ores);
		free(data_json);
		fb_http_set_json(resp, 404, "{\"error\":\"Playlist not found\"}");
		return 1;
	}
	fb_pg_result_free(&ores);

	const char *cp[1] = { playlist_id };
	hw_app_pg_result cres;
	int count = 0;
	double next_pos = 1.0;
	if (fb_pg_exec(st->host,
	               "SELECT COUNT(*), COALESCE(MAX(position), 0) "
	               "FROM fracital_playlist_tracks WHERE playlist_id = $1",
	               1, cp, &cres) == 0 && cres.row_count > 0) {
		count = atoi(ad_cell(&cres, 0, 0));
		next_pos = strtod(ad_cell(&cres, 0, 1), NULL) + 1.0;
	}
	fb_pg_result_free(&cres);
	if (count >= AD_PLAYLIST_MAX_TRACKS) {
		free(data_json);
		fb_http_set_json(resp, 409, "{\"error\":\"This playlist is full\"}");
		return 1;
	}

	char pos_str[32];
	snprintf(pos_str, sizeof(pos_str), "%.0f", next_pos);
	const char *ip[4] = { playlist_id, tid, pos_str, data_json };
	hw_app_pg_result ires;
	int irc = fb_pg_exec(
		st->host,
		"INSERT INTO fracital_playlist_tracks (playlist_id, track_id, position, data) "
		"VALUES ($1, $2, $3::double precision, $4::jsonb) "
		"ON CONFLICT DO NOTHING RETURNING track_id",
		4, ip, &ires);
	free(data_json);
	if (irc != 0) {
		fb_pg_result_free(&ires);
		fb_http_set_json(resp, 500, "{\"error\":\"Failed to add track\"}");
		return 1;
	}
	int added = (ires.row_count > 0);
	fb_pg_result_free(&ires);

	hw_app_pg_result ures;
	(void)fb_pg_exec(st->host, "UPDATE fracital_playlists SET updated_at = NOW() WHERE id = $1",
	                 1, cp, &ures);
	fb_pg_result_free(&ures);

	fb_http_set_json(resp, 200, added ? "{\"ok\":true,\"added\":true}" : "{\"ok\":true,\"added\":false}");
	return 1;
}

static int handle_me_playlist_track_delete(fb_mod_state *st, const hw_app_http_req *req,
                                           const char *playlist_id, const char *raw_tid,
                                           hw_app_http_resp *resp) {
	fb_account_user user;
	if (!ad_require_auth(st->host, req, resp, &user)) return 1;

	if (!is_valid_id_token(playlist_id, 80)) {
		fb_http_set_json(resp, 404, "{\"error\":\"Playlist not found\"}");
		return 1;
	}
	char track_id[256];
	if (ad_url_decode(raw_tid, strlen(raw_tid), track_id, sizeof(track_id)) != 0 || !track_id[0]) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}

	const char *op[2] = { playlist_id, user.id };
	hw_app_pg_result ores;
	if (fb_pg_exec(st->host,
	               "SELECT id FROM fracital_playlists WHERE id = $1 AND user_id = $2 LIMIT 1",
	               2, op, &ores) != 0 || ores.row_count == 0) {
		fb_pg_result_free(&ores);
		fb_http_set_json(resp, 404, "{\"error\":\"Playlist not found\"}");
		return 1;
	}
	fb_pg_result_free(&ores);

	const char *dp[2] = { playlist_id, track_id };
	hw_app_pg_result dres, ures;
	(void)fb_pg_exec(st->host,
	                 "DELETE FROM fracital_playlist_tracks WHERE playlist_id = $1 AND track_id = $2",
	                 2, dp, &dres);
	fb_pg_result_free(&dres);

	const char *cp[1] = { playlist_id };
	(void)fb_pg_exec(st->host, "UPDATE fracital_playlists SET updated_at = NOW() WHERE id = $1",
	                 1, cp, &ures);
	fb_pg_result_free(&ures);

	fb_http_set_json(resp, 200, "{\"ok\":true}");
	return 1;
}

static int handle_me_track_feedback_get(fb_mod_state *st, const hw_app_http_req *req,
                                        hw_app_http_resp *resp) {
	fb_account_user user;
	if (!ad_require_auth(st->host, req, resp, &user)) return 1;

	const char *p[1] = { user.id };
	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "SELECT song_key, score, data::text FROM fracital_track_feedback "
	               "WHERE user_id = $1 ORDER BY updated_at DESC",
	               1, p, &res) != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"liked\":[],\"disliked\":[]}");
		return 1;
	}

	ad_sb liked, disliked;
	ad_sb_init(&liked, 512);
	ad_sb_init(&disliked, 256);
	int fl = 1, fd = 1;
	for (size_t i = 0; i < res.row_count; i++) {
		const char *skey = ad_cell(&res, i, 0);
		int score = atoi(ad_cell(&res, i, 1));
		const char *data = ad_cell(&res, i, 2);
		if (score > 0 && data[0] == '{') {
			if (!fl) ad_sb_append_n(&liked, ",", 1);
			ad_sb_append(&liked, data);
			fl = 0;
		} else if (score < 0 && skey[0]) {
			if (!fd) ad_sb_append_n(&disliked, ",", 1);
			ad_sb_append_json_str(&disliked, skey);
			fd = 0;
		}
	}
	fb_pg_result_free(&res);

	ad_sb sb;
	ad_sb_init(&sb, liked.len + disliked.len + 64);
	ad_sb_append(&sb, "{\"liked\":[");
	ad_sb_append(&sb, liked.data ? liked.data : "");
	ad_sb_append(&sb, "],\"disliked\":[");
	ad_sb_append(&sb, disliked.data ? disliked.data : "");
	ad_sb_append(&sb, "]}");
	ad_sb_free(&liked);
	ad_sb_free(&disliked);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	ad_sb_free(&sb);
	return 1;
}

static int handle_me_track_feedback_put(fb_mod_state *st, const hw_app_http_req *req,
                                        hw_app_http_resp *resp) {
	fb_account_user user;
	if (!ad_require_auth(st->host, req, resp, &user)) return 1;

	char *body = ad_alloc_body(req, 16384U, resp);
	if (!body) return 1;

	char skey[420] = { 0 };
	int64_t score = 99;
	char *data_json = NULL;
	size_t dlen = 0;

	int has_key = fb_json_get_string(body, "key", skey, sizeof(skey));
	int has_score = fb_json_get_int64(body, "score", &score);
	int drc = fb_json_get_raw_alloc(body, "data", &data_json, &dlen, AD_TRACK_JSON_MAX);
	free(body);

	if (!has_key || !skey[0] || strlen(skey) > 400 ||
	    !has_score || (score != -1 && score != 0 && score != 1) ||
	    drc != 1 || !data_json || data_json[0] != '{') {
		free(data_json);
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}

	char tid[256] = { 0 }, title[512] = { 0 }, artist[512] = { 0 };
	int tok = fb_json_get_string(data_json, "id", tid, sizeof(tid)) &&
	          fb_json_get_string(data_json, "title", title, sizeof(title)) &&
	          fb_json_get_string(data_json, "artist", artist, sizeof(artist));
	if (!tok || !tid[0] || strlen(tid) > 200 || !title[0]) {
		free(data_json);
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}

	if (score == 0) {
		free(data_json);
		const char *dp[2] = { user.id, skey };
		hw_app_pg_result dres;
		(void)fb_pg_exec(
			st->host,
			"DELETE FROM fracital_track_feedback WHERE user_id = $1 AND song_key = $2",
			2, dp, &dres);
		fb_pg_result_free(&dres);
		fb_http_set_json(resp, 200, "{\"ok\":true}");
		return 1;
	}

	const char *cp[1] = { user.id };
	hw_app_pg_result cres;
	if (fb_pg_exec(st->host, "SELECT COUNT(*) FROM fracital_track_feedback WHERE user_id = $1",
	               1, cp, &cres) == 0 && cres.row_count > 0) {
		if (atoi(ad_cell(&cres, 0, 0)) >= AD_FEEDBACK_MAX) {
			fb_pg_result_free(&cres);
			free(data_json);
			fb_http_set_json(resp, 409, "{\"error\":\"You've reached the limit for liked and disliked songs\"}");
			return 1;
		}
	}
	fb_pg_result_free(&cres);

	char score_str[8];
	snprintf(score_str, sizeof(score_str), "%lld", (long long)score);
	const char *up[4] = { user.id, skey, score_str, data_json };
	hw_app_pg_result ures;
	int rc = fb_pg_exec(
		st->host,
		"INSERT INTO fracital_track_feedback (user_id, song_key, score, data, updated_at) "
		"VALUES ($1, $2, $3::smallint, $4::jsonb, NOW()) "
		"ON CONFLICT (user_id, song_key) DO UPDATE SET "
		"score = EXCLUDED.score, data = EXCLUDED.data, updated_at = NOW()",
		4, up, &ures);
	free(data_json);
	fb_pg_result_free(&ures);
	fb_http_set_json(resp, rc == 0 ? 200 : 500, rc == 0 ? "{\"ok\":true}" : "{\"error\":\"Failed to save feedback\"}");
	return 1;
}

/* ---- 5. Follows, comment actions, feedback votes/delete, store actions, /api/me/chat ---- */

static int handle_me_follow(fb_mod_state *st, const hw_app_http_req *req,
                            const char *raw_uid, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!ad_require_auth(st->host, req, resp, &user)) return 1;

	char target_uid[128];
	if (ad_url_decode(raw_uid, strlen(raw_uid), target_uid, sizeof(target_uid)) != 0 ||
	    !is_valid_id_token(target_uid, 80)) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid user\"}");
		return 1;
	}

	if (strcasecmp(req->method, "POST") == 0) {
		if (strcmp(target_uid, user.id) == 0) {
			fb_http_set_json(resp, 400, "{\"error\":\"You can't follow yourself\"}");
			return 1;
		}
		const char *p[2] = { user.id, target_uid };
		hw_app_pg_result res;
		int rc = fb_pg_exec(
			st->host,
			"INSERT INTO fracital_user_follows (follower_id, followee_id) "
			"SELECT $1, id FROM \"user\" WHERE id = $2 ON CONFLICT DO NOTHING",
			2, p, &res);
		fb_pg_result_free(&res);
		fb_http_set_json(resp, rc == 0 ? 200 : 500, rc == 0 ? "{\"ok\":true}" : "{\"error\":\"Failed to follow\"}");
		return 1;
	}

	if (strcasecmp(req->method, "DELETE") == 0) {
		const char *p[2] = { user.id, target_uid };
		hw_app_pg_result res;
		(void)fb_pg_exec(
			st->host,
			"DELETE FROM fracital_user_follows WHERE follower_id = $1 AND followee_id = $2",
			2, p, &res);
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"ok\":true}");
		return 1;
	}

	fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
	return 1;
}

static int handle_me_comment_like(fb_mod_state *st, const hw_app_http_req *req,
                                  const char *cid, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!ad_require_auth(st->host, req, resp, &user)) return 1;
	if (!is_valid_digits(cid, 20)) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid comment id\"}");
		return 1;
	}

	const char *p[2] = { cid, user.id };
	hw_app_pg_result res;
	if (strcasecmp(req->method, "POST") == 0) {
		(void)fb_pg_exec(
			st->host,
			"INSERT INTO fracital_comment_likes (comment_id, user_id) "
			"SELECT id, $2 FROM fracital_comments WHERE id = $1::bigint ON CONFLICT DO NOTHING",
			2, p, &res);
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"ok\":true}");
		return 1;
	}
	if (strcasecmp(req->method, "DELETE") == 0) {
		(void)fb_pg_exec(
			st->host,
			"DELETE FROM fracital_comment_likes WHERE comment_id = $1::bigint AND user_id = $2",
			2, p, &res);
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"ok\":true}");
		return 1;
	}
	fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
	return 1;
}

static int handle_me_comment_report(fb_mod_state *st, const hw_app_http_req *req,
                                    const char *cid, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!ad_require_auth(st->host, req, resp, &user)) return 1;
	if (strcasecmp(req->method, "POST") != 0) {
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (!is_valid_digits(cid, 20)) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid comment id\"}");
		return 1;
	}

	char reason[256] = { 0 };
	if (req->body && req->body_len > 0 && req->body_len < 1024) {
		char raw[1024];
		memcpy(raw, req->body, req->body_len);
		raw[req->body_len] = '\0';
		(void)fb_json_get_string(raw, "reason", reason, sizeof(reason));
		ad_trim_inplace(reason);
		if (strlen(reason) > 200) reason[200] = '\0';
	}

	const char *p[3] = { cid, user.id, reason };
	hw_app_pg_result res;
	if (fb_pg_exec(
		    st->host,
		    "INSERT INTO fracital_comment_reports (comment_id, user_id, reason) "
		    "SELECT id, $2, NULLIF($3, '') FROM fracital_comments WHERE id = $1::bigint "
		    "ON CONFLICT DO NOTHING RETURNING comment_id",
		    3, p, &res) != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 500, "{\"error\":\"Failed to report comment\"}");
		return 1;
	}
	int reported = (res.row_count > 0);
	fb_pg_result_free(&res);
	fb_http_set_json(resp, 200, reported ? "{\"ok\":true,\"reported\":true}" : "{\"ok\":true,\"reported\":false}");
	return 1;
}

static int handle_me_comment_one(fb_mod_state *st, const hw_app_http_req *req,
                                 const char *cid, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!ad_require_auth(st->host, req, resp, &user)) return 1;
	if (!is_valid_digits(cid, 20)) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid comment id\"}");
		return 1;
	}

	if (strcasecmp(req->method, "PATCH") == 0) {
		char *body = ad_alloc_body(req, 2048U, resp);
		if (!body) return 1;
		char text[512] = { 0 };
		int ok = fb_json_get_string(body, "body", text, sizeof(text));
		free(body);
		ad_trim_inplace(text);
		if (!ok || !text[0] || strlen(text) > 500) {
			fb_http_set_json(resp, 400, "{\"error\":\"Comments are 1-500 characters\"}");
			return 1;
		}
		char safe[1536];
		fb_html_escape(text, safe, sizeof(safe));

		const char *up[3] = { cid, user.id, safe };
		hw_app_pg_result ures;
		if (fb_pg_exec(
			    st->host,
			    "UPDATE fracital_comments SET body = $3, edited_at = NOW() "
			    "WHERE id = $1::bigint AND user_id = $2 "
			    "RETURNING id, body, created_at::text, COALESCE(edited_at::text, '')",
			    3, up, &ures) != 0) {
			fb_pg_result_free(&ures);
			fb_http_set_json(resp, 500, "{\"error\":\"Failed to edit comment\"}");
			return 1;
		}
		if (ures.row_count == 0) {
			fb_pg_result_free(&ures);
			fb_http_set_json(resp, 403, "{\"error\":\"You can only edit your own comments\"}");
			return 1;
		}

		ad_sb sb;
		ad_sb_init(&sb, 512);
		ad_sb_appendf(&sb, "{\"comment\":{\"id\":%lld,\"body\":",
		              strtoll(ad_cell(&ures, 0, 0), NULL, 10));
		ad_sb_append_json_str(&sb, ad_cell(&ures, 0, 1));
		ad_sb_append(&sb, ",\"at\":");
		ad_sb_append_json_str(&sb, ad_cell(&ures, 0, 2));
		ad_sb_append(&sb, ",\"editedAt\":");
		ad_sb_append_json_str_or_null(&sb, ad_cell(&ures, 0, 3));
		ad_sb_append(&sb, ",\"user\":{\"id\":");
		ad_sb_append_json_str(&sb, user.id);
		ad_sb_append(&sb, ",\"name\":");
		ad_sb_append_json_str(&sb, user.name);
		ad_sb_append(&sb, ",\"image\":");
		ad_sb_append_json_str_or_null(&sb, user.image);
		ad_sb_append(&sb, ",\"username\":");
		ad_sb_append_json_str_or_null(&sb, user.username);
		ad_sb_appendf(&sb, "},\"mine\":true,\"canDelete\":%s,\"likes\":0,\"liked\":false,\"byArtist\":false,\"followed\":false}}",
		              "true");
		fb_pg_result_free(&ures);
		fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
		ad_sb_free(&sb);
		return 1;
	}

	if (strcasecmp(req->method, "DELETE") == 0) {
		hw_app_pg_result res;
		int rc;
		if (user.is_admin) {
			const char *p[1] = { cid };
			rc = fb_pg_exec(st->host, "DELETE FROM fracital_comments WHERE id = $1::bigint RETURNING id",
			                1, p, &res);
		} else {
			const char *p[2] = { cid, user.id };
			rc = fb_pg_exec(st->host,
			                "DELETE FROM fracital_comments WHERE id = $1::bigint AND user_id = $2 RETURNING id",
			                2, p, &res);
		}
		if (rc != 0) {
			fb_pg_result_free(&res);
			fb_http_set_json(resp, 500, "{\"error\":\"Failed to delete comment\"}");
			return 1;
		}
		int deleted = (res.row_count > 0);
		fb_pg_result_free(&res);
		fb_http_set_json(resp, deleted ? 200 : 403,
		                 deleted ? "{\"ok\":true}" : "{\"error\":\"You can only delete your own comments\"}");
		return 1;
	}

	fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
	return 1;
}

static int handle_me_feedback_vote(fb_mod_state *st, const hw_app_http_req *req,
                                   const char *fid, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!ad_require_auth(st->host, req, resp, &user)) return 1;
	if (!is_valid_digits(fid, 20)) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request id\"}");
		return 1;
	}

	int is_post = (strcasecmp(req->method, "POST") == 0);
	int is_del = (strcasecmp(req->method, "DELETE") == 0);
	if (!is_post && !is_del) {
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	const char *p[2] = { fid, user.id };
	hw_app_pg_result res;
	if (is_post) {
		(void)fb_pg_exec(
			st->host,
			"INSERT INTO fracital_feature_request_votes (request_id, user_id) "
			"SELECT id, $2 FROM fracital_feature_requests WHERE id = $1::bigint AND (is_public = true OR user_id = $2) "
			"ON CONFLICT DO NOTHING",
			2, p, &res);
	} else {
		(void)fb_pg_exec(
			st->host,
			"DELETE FROM fracital_feature_request_votes WHERE request_id = $1::bigint AND user_id = $2",
			2, p, &res);
	}
	fb_pg_result_free(&res);

	int votes = 0;
	const char *cp[1] = { fid };
	hw_app_pg_result cres;
	if (fb_pg_exec(st->host,
	               "SELECT COUNT(*) FROM fracital_feature_request_votes WHERE request_id = $1::bigint",
	               1, cp, &cres) == 0 && cres.row_count > 0) {
		votes = atoi(ad_cell(&cres, 0, 0));
	}
	fb_pg_result_free(&cres);

	char out[96];
	snprintf(out, sizeof(out), "{\"ok\":true,\"votes\":%d,\"voted\":%s}",
	         votes, is_post ? "true" : "false");
	fb_http_set_json(resp, 200, out);
	return 1;
}

static int handle_me_feedback_delete(fb_mod_state *st, const hw_app_http_req *req,
                                     const char *fid, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!ad_require_auth(st->host, req, resp, &user)) return 1;
	if (strcasecmp(req->method, "DELETE") != 0) {
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (!is_valid_digits(fid, 20)) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request id\"}");
		return 1;
	}

	hw_app_pg_result res;
	int rc;
	if (user.is_admin) {
		const char *p[1] = { fid };
		rc = fb_pg_exec(st->host, "DELETE FROM fracital_feature_requests WHERE id = $1::bigint RETURNING id",
		                1, p, &res);
	} else {
		const char *p[2] = { fid, user.id };
		rc = fb_pg_exec(st->host,
		                "DELETE FROM fracital_feature_requests WHERE id = $1::bigint AND user_id = $2 RETURNING id",
		                2, p, &res);
	}
	if (rc != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 500, "{\"error\":\"Failed to delete request\"}");
		return 1;
	}
	int deleted = (res.row_count > 0);
	fb_pg_result_free(&res);
	fb_http_set_json(resp, deleted ? 200 : 403,
	                 deleted ? "{\"ok\":true}" : "{\"error\":\"You can only delete your own requests\"}");
	return 1;
}

static int handle_me_chat_get(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!ad_require_auth(st->host, req, resp, &user)) return 1;

	size_t elen = strlen(user.email);
	int placeholder_email = (elen >= 15 && strcmp(user.email + elen - 15, "@lastfm.invalid") == 0);
	int has_external_provider = 0;

	const char *p[1] = { user.id };
	hw_app_pg_result ares;
	if (fb_pg_exec(st->host,
	               "SELECT 1 FROM \"account\" WHERE \"userId\" = $1 AND \"providerId\" <> 'credential' LIMIT 1",
	               1, p, &ares) == 0 && ares.row_count > 0) {
		has_external_provider = 1;
	}
	fb_pg_result_free(&ares);

	int vouched = ((!placeholder_email && user.email_verified) || has_external_provider) ? 1 : 0;
	const char *uname = user.username[0] ? user.username : user.name;
	const char *avatar = NULL;
	if (strncmp(user.image, "https://", 8) == 0 ||
	    (user.image[0] == '/' && user.image[1] != '/')) {
		avatar = user.image;
	}

	ad_sb sb;
	ad_sb_init(&sb, 384);
	ad_sb_append(&sb, "{\"id\":");
	ad_sb_append_json_str(&sb, user.id);
	ad_sb_append(&sb, ",\"username\":");
	ad_sb_append_json_str(&sb, uname);
	ad_sb_appendf(&sb, ",\"email_verified\":%s,\"avatar\":", vouched ? "true" : "false");
	ad_sb_append_json_str_or_null(&sb, avatar);
	ad_sb_append_n(&sb, "}", 1);

	(void)fb_http_add_header(resp, "Cache-Control: private, no-store");
	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	ad_sb_free(&sb);
	return 1;
}

static int handle_store_install_post(fb_mod_state *st, const char *raw_slug, hw_app_http_resp *resp) {
	char slug[80];
	size_t slen = strlen(raw_slug);
	if (slen == 0 || slen > 60) {
		fb_http_set_json(resp, 404, "{\"error\":\"Not found\"}");
		return 1;
	}
	for (size_t i = 0; i < slen; i++) slug[i] = (char)tolower((unsigned char)raw_slug[i]);
	slug[slen] = '\0';
	if (!is_valid_slug(slug, 60)) {
		fb_http_set_json(resp, 404, "{\"error\":\"Not found\"}");
		return 1;
	}

	const char *p[1] = { slug };
	hw_app_pg_result res;
	if (fb_pg_exec(
		    st->host,
		    "UPDATE fracital_store_items i SET installs_count = installs_count + 1 "
		    "FROM \"user\" u "
		    "WHERE i.slug = $1 AND i.status = 'published' AND u.id = i.user_id "
		    "RETURNING i.id, i.installs_count, i.payload::text, i.name, i.description, "
		    "i.version, COALESCE(i.brightness, ''), u.name",
		    1, p, &res) != 0 || res.row_count == 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 404, "{\"error\":\"Not found\"}");
		return 1;
	}

	const char *payload = ad_cell(&res, 0, 2);
	if (payload[0] != '{') payload = "{}";
	ad_sb sb;
	ad_sb_init(&sb, strlen(payload) + 384);
	ad_sb_append(&sb, "{\"id\":");
	ad_sb_append_json_str(&sb, ad_cell(&res, 0, 0));
	ad_sb_appendf(&sb, ",\"installs\":%lld,\"name\":", strtoll(ad_cell(&res, 0, 1), NULL, 10));
	ad_sb_append_json_str(&sb, ad_cell(&res, 0, 3));
	ad_sb_append(&sb, ",\"description\":");
	ad_sb_append_json_str(&sb, ad_cell(&res, 0, 4));
	ad_sb_append(&sb, ",\"version\":");
	ad_sb_append_json_str(&sb, ad_cell(&res, 0, 5));
	ad_sb_append(&sb, ",\"brightness\":");
	ad_sb_append_json_str_or_null(&sb, ad_cell(&res, 0, 6));
	ad_sb_append(&sb, ",\"author\":");
	ad_sb_append_json_str(&sb, ad_cell(&res, 0, 7));
	ad_sb_append(&sb, ",\"payload\":");
	ad_sb_append(&sb, payload);
	ad_sb_append_n(&sb, "}", 1);
	fb_pg_result_free(&res);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	ad_sb_free(&sb);
	return 1;
}

static int handle_me_store_like_post(fb_mod_state *st, const hw_app_http_req *req,
                                     const char *id, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!ad_require_auth(st->host, req, resp, &user)) return 1;
	if (!is_valid_id_token(id, 80)) {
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
	int was_liked = 0;
	if (fb_pg_exec(st->host,
	               "DELETE FROM fracital_store_likes WHERE item_id = $1 AND user_id = $2 RETURNING item_id",
	               2, lp, &dres) == 0 && dres.row_count > 0) {
		was_liked = 1;
	}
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
		likes = atoi(ad_cell(&cres, 0, 0));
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
	if (!ad_require_auth(st->host, req, resp, &user)) return 1;
	if (!is_valid_id_token(id, 80)) {
		fb_http_set_json(resp, 404, "{\"error\":\"Item not found\"}");
		return 1;
	}

	char *body = ad_alloc_body(req, 1024U, resp);
	if (!body) return 1;
	char reason[320] = { 0 };
	int ok = fb_json_get_string(body, "reason", reason, sizeof(reason));
	free(body);
	ad_trim_inplace(reason);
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
	int rc = fb_pg_exec(
		st->host,
		"INSERT INTO fracital_store_reports (item_id, user_id, reason) VALUES ($1, $2, $3) "
		"ON CONFLICT (item_id, user_id) DO UPDATE SET reason = EXCLUDED.reason, created_at = NOW()",
		3, rp, &rres);
	fb_pg_result_free(&rres);
	fb_http_set_json(resp, rc == 0 ? 200 : 500, rc == 0 ? "{\"ok\":true}" : "{\"error\":\"Failed to report\"}");
	return 1;
}

static int handle_profile_comments_get(fb_mod_state *st, const hw_app_http_req *req,
                                       const char *raw_handle, hw_app_http_resp *resp) {
	const char *h = (raw_handle[0] == '@') ? raw_handle + 1 : raw_handle;
	if (!is_valid_id_token(h, 80)) {
		fb_http_set_json(resp, 404, "{\"error\":\"No one has that username\"}");
		return 1;
	}

	const char *up[1] = { h };
	hw_app_pg_result ures;
	if (fb_pg_exec(
		    st->host,
		    "SELECT u.id, (um.banned_at IS NOT NULL), COALESCE(p.private, false), "
		    "('comments' = ANY(COALESCE(p.hidden, '{}'::text[]))) "
		    "FROM \"user\" u "
		    "LEFT JOIN fracital_user_meta um ON um.user_id = u.id "
		    "LEFT JOIN fracital_profiles p ON p.user_id = u.id "
		    "WHERE u.id = $1 OR lower(um.username) = lower($1) LIMIT 1",
		    1, up, &ures) != 0 || ures.row_count == 0) {
		fb_pg_result_free(&ures);
		fb_http_set_json(resp, 404, "{\"error\":\"No one has that username\"}");
		return 1;
	}
	if (ad_bool(ad_cell(&ures, 0, 1))) {
		fb_pg_result_free(&ures);
		fb_http_set_json(resp, 404, "{\"error\":\"No one has that username\"}");
		return 1;
	}

	char target_uid[FB_ID_MAX];
	snprintf(target_uid, sizeof(target_uid), "%s", ad_cell(&ures, 0, 0));
	int is_private = ad_bool(ad_cell(&ures, 0, 2));
	int comments_hidden = ad_bool(ad_cell(&ures, 0, 3));
	fb_pg_result_free(&ures);

	fb_account_user viewer;
	memset(&viewer, 0, sizeof(viewer));
	int viewer_ok = (fb_accounts_authenticate_req(st->host, req, &viewer, NULL) == 1);
	int own = (viewer_ok && strcmp(viewer.id, target_uid) == 0);
	if (!own && (is_private || comments_hidden)) {
		fb_http_set_json(resp, 403, "{\"error\":\"Their comments are hidden\"}");
		return 1;
	}

	int offset = 0;
	char offset_q[16] = { 0 };
	if (req->query && fb_query_param(req->query, "offset", offset_q, sizeof(offset_q))) {
		int v = atoi(offset_q);
		if (v >= 0 && v <= 10000) offset = v;
	}
	char offset_str[16];
	snprintf(offset_str, sizeof(offset_str), "%d", offset);

	const char *cp[2] = { target_uid, offset_str };
	hw_app_pg_result res;
	if (fb_pg_exec(
		    st->host,
		    "SELECT c.id, c.body, c.created_at::text, COALESCE(c.edited_at::text, ''), "
		    "c.user_id, u.name, COALESCE(um.username, ''), COALESCE(u.image, ''), "
		    "c.kind, c.target, COALESCE(c.title, ''), COALESCE(c.artist, '') "
		    "FROM fracital_comments c "
		    "JOIN \"user\" u ON u.id = c.user_id "
		    "LEFT JOIN fracital_user_meta um ON um.user_id = c.user_id "
		    "WHERE c.user_id = $1 ORDER BY c.id DESC LIMIT 21 OFFSET $2::int",
		    2, cp, &res) != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"comments\":[],\"more\":false}");
		return 1;
	}

	int has_more = (res.row_count > 20);
	size_t emit = has_more ? 20 : res.row_count;
	int is_admin = (viewer_ok && viewer.is_admin);

	ad_sb sb;
	ad_sb_init(&sb, 1024);
	ad_sb_append(&sb, "{\"comments\":[");
	for (size_t i = 0; i < emit; i++) {
		const char *uid = ad_cell(&res, i, 4);
		int mine = (viewer_ok && strcmp(viewer.id, uid) == 0);
		int can_del = (mine || is_admin);
		const char *tgt = ad_cell(&res, i, 9);
		const char *pipe = strchr(tgt, '|');
		char key_artist[160] = { 0 }, key_name[160] = { 0 };
		if (pipe) {
			size_t alen = (size_t)(pipe - tgt);
			if (alen >= sizeof(key_artist)) alen = sizeof(key_artist) - 1;
			memcpy(key_artist, tgt, alen);
			key_artist[alen] = '\0';
			snprintf(key_name, sizeof(key_name), "%s", pipe + 1);
		}
		const char *on_name = ad_cell(&res, i, 10)[0] ? ad_cell(&res, i, 10) : key_name;
		const char *on_artist = ad_cell(&res, i, 11)[0] ? ad_cell(&res, i, 11) : key_artist;

		if (i > 0) ad_sb_append_n(&sb, ",", 1);
		ad_sb_appendf(&sb, "{\"id\":%lld,\"body\":", strtoll(ad_cell(&res, i, 0), NULL, 10));
		ad_sb_append_json_str(&sb, ad_cell(&res, i, 1));
		ad_sb_append(&sb, ",\"at\":");
		ad_sb_append_json_str(&sb, ad_cell(&res, i, 2));
		ad_sb_append(&sb, ",\"editedAt\":");
		ad_sb_append_json_str_or_null(&sb, ad_cell(&res, i, 3));
		ad_sb_append(&sb, ",\"user\":{\"id\":");
		ad_sb_append_json_str(&sb, uid);
		ad_sb_append(&sb, ",\"name\":");
		ad_sb_append_json_str(&sb, ad_cell(&res, i, 5));
		ad_sb_append(&sb, ",\"image\":");
		ad_sb_append_json_str_or_null(&sb, ad_cell(&res, i, 7));
		ad_sb_append(&sb, ",\"username\":");
		ad_sb_append_json_str_or_null(&sb, ad_cell(&res, i, 6));
		ad_sb_appendf(&sb, "},\"mine\":%s,\"canDelete\":%s,\"likes\":0,\"liked\":false,\"byArtist\":false,\"followed\":false,\"on\":{\"kind\":",
		              mine ? "true" : "false", can_del ? "true" : "false");
		ad_sb_append_json_str(&sb, ad_cell(&res, i, 8));
		ad_sb_append(&sb, ",\"name\":");
		ad_sb_append_json_str(&sb, on_name);
		ad_sb_append(&sb, ",\"artist\":");
		ad_sb_append_json_str(&sb, on_artist);
		ad_sb_append(&sb, "}}");
	}
	ad_sb_appendf(&sb, "],\"more\":%s}", has_more ? "true" : "false");
	fb_pg_result_free(&res);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	ad_sb_free(&sb);
	return 1;
}

static int handle_profile_playlist_get(fb_mod_state *st, const hw_app_http_req *req,
                                       const char *raw_handle, const char *playlist_id,
                                       hw_app_http_resp *resp) {
	const char *h = (raw_handle[0] == '@') ? raw_handle + 1 : raw_handle;
	if (!is_valid_id_token(h, 80)) {
		fb_http_set_json(resp, 404, "{\"error\":\"No one has that username\"}");
		return 1;
	}
	if (!is_valid_id_token(playlist_id, 80)) {
		fb_http_set_json(resp, 404, "{\"error\":\"Playlist not found\"}");
		return 1;
	}

	const char *up[1] = { h };
	hw_app_pg_result ures;
	if (fb_pg_exec(
		    st->host,
		    "SELECT u.id, (um.banned_at IS NOT NULL), COALESCE(p.private, false), "
		    "('playlists' = ANY(COALESCE(p.hidden, '{}'::text[]))) "
		    "FROM \"user\" u "
		    "LEFT JOIN fracital_user_meta um ON um.user_id = u.id "
		    "LEFT JOIN fracital_profiles p ON p.user_id = u.id "
		    "WHERE u.id = $1 OR lower(um.username) = lower($1) LIMIT 1",
		    1, up, &ures) != 0 || ures.row_count == 0) {
		fb_pg_result_free(&ures);
		fb_http_set_json(resp, 404, "{\"error\":\"No one has that username\"}");
		return 1;
	}
	if (ad_bool(ad_cell(&ures, 0, 1))) {
		fb_pg_result_free(&ures);
		fb_http_set_json(resp, 404, "{\"error\":\"No one has that username\"}");
		return 1;
	}

	char target_uid[FB_ID_MAX];
	snprintf(target_uid, sizeof(target_uid), "%s", ad_cell(&ures, 0, 0));
	int is_private = ad_bool(ad_cell(&ures, 0, 2));
	int playlists_hidden = ad_bool(ad_cell(&ures, 0, 3));
	fb_pg_result_free(&ures);

	fb_account_user viewer;
	memset(&viewer, 0, sizeof(viewer));
	int viewer_ok = (fb_accounts_authenticate_req(st->host, req, &viewer, NULL) == 1);
	int own = (viewer_ok && strcmp(viewer.id, target_uid) == 0);
	if (!own && (is_private || playlists_hidden)) {
		fb_http_set_json(resp, 403, "{\"error\":\"Their playlists are hidden\"}");
		return 1;
	}

	const char *pp[2] = { playlist_id, target_uid };
	hw_app_pg_result pres;
	if (fb_pg_exec(st->host,
	               "SELECT name FROM fracital_playlists WHERE id = $1 AND user_id = $2 LIMIT 1",
	               2, pp, &pres) != 0 || pres.row_count == 0) {
		fb_pg_result_free(&pres);
		fb_http_set_json(resp, 404, "{\"error\":\"Playlist not found\"}");
		return 1;
	}
	char pname[128];
	snprintf(pname, sizeof(pname), "%s", ad_cell(&pres, 0, 0));
	fb_pg_result_free(&pres);

	const char *tp[1] = { playlist_id };
	hw_app_pg_result tres;
	int trc = fb_pg_exec(
		st->host,
		"SELECT data::text FROM fracital_playlist_tracks WHERE playlist_id = $1 ORDER BY position LIMIT 500",
		1, tp, &tres);

	ad_sb sb;
	ad_sb_init(&sb, 512);
	ad_sb_append(&sb, "{\"name\":");
	ad_sb_append_json_str(&sb, pname);
	ad_sb_append(&sb, ",\"tracks\":[");
	if (trc == 0) {
		int first = 1;
		for (size_t i = 0; i < tres.row_count; i++) {
			const char *d = ad_cell(&tres, i, 0);
			if (d[0] != '{') continue;
			if (!first) ad_sb_append_n(&sb, ",", 1);
			ad_sb_append(&sb, d);
			first = 0;
		}
	}
	ad_sb_append(&sb, "]}");
	fb_pg_result_free(&tres);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	ad_sb_free(&sb);
	return 1;
}

/* ---- Top-level router for account-data module ---- */

int fb_account_data_on_http(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	if (!st || !req || !req->path || !req->method || !resp) return 0;

	const char *path = req->path;
	const char *method = req->method;

	/* /api/me/game-saves/<key> */
	if (strncmp(path, "/api/me/game-saves/", 19) == 0 && path[19] != '\0' && strchr(path + 19, '/') == NULL) {
		const char *key = path + 19;
		if (strcasecmp(method, "GET") == 0) return handle_game_save_get(st, req, key, resp);
		if (strcasecmp(method, "PUT") == 0) return handle_game_save_put(st, req, key, resp);
		if (strcasecmp(method, "DELETE") == 0) return handle_game_save_delete(st, req, key, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	/* /api/me/history-backup/enabled & PUT /api/me/history-backup */
	if (strcmp(path, "/api/me/history-backup/enabled") == 0) {
		if (strcasecmp(method, "PUT") == 0) return handle_history_backup_enabled_put(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strcmp(path, "/api/me/history-backup") == 0 && strcasecmp(method, "PUT") == 0) {
		return handle_history_backup_put(st, req, resp);
	}

	/* /api/me/avatar, /api/me/public-profile/banner, /api/me/game-presence */
	if (strcmp(path, "/api/me/avatar") == 0) {
		if (strcasecmp(method, "POST") == 0) return handle_me_avatar_post(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strcmp(path, "/api/me/public-profile/banner") == 0) {
		if (strcasecmp(method, "POST") == 0) return handle_me_banner_post(st, req, resp);
		if (strcasecmp(method, "DELETE") == 0) return handle_me_banner_delete(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strcmp(path, "/api/me/game-presence") == 0) {
		if (strcasecmp(method, "POST") == 0) return handle_me_game_presence_post(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	/* /api/me/saved/<kind>/<id> & /api/me/artists/<id> */
	if (strncmp(path, "/api/me/saved/", 14) == 0 && path[14] != '\0') {
		const char *rest = path + 14;
		const char *slash = strchr(rest, '/');
		if (slash && slash > rest && slash[1] != '\0' && strchr(slash + 1, '/') == NULL) {
			char kind[16];
			size_t klen = (size_t)(slash - rest);
			if (klen < sizeof(kind)) {
				memcpy(kind, rest, klen);
				kind[klen] = '\0';
				return handle_me_saved_one(st, req, kind, slash + 1, resp);
			}
			fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
			return 1;
		}
	}
	if (strncmp(path, "/api/me/artists/", 16) == 0 && path[16] != '\0' && strchr(path + 16, '/') == NULL) {
		return handle_me_artist_one(st, req, path + 16, resp);
	}

	/* /api/me/playlists/<id>/tracks[/<trackId>] & PATCH /api/me/playlists/<id> */
	if (strncmp(path, "/api/me/playlists/", 18) == 0 && path[18] != '\0') {
		const char *rest = path + 18;
		const char *slash = strchr(rest, '/');
		if (!slash) {
			if (strcasecmp(method, "PATCH") == 0) {
				return handle_me_playlist_patch(st, req, rest, resp);
			}
			return 0; /* GET / DELETE handled in fracital_api.c */
		}
		size_t plen = (size_t)(slash - rest);
		if (plen > 0 && plen < 80) {
			char pid[80];
			memcpy(pid, rest, plen);
			pid[plen] = '\0';
			const char *sub = slash + 1;
			if (strcmp(sub, "tracks") == 0) {
				if (strcasecmp(method, "PUT") == 0) {
					return handle_me_playlist_track_add(st, req, pid, resp);
				}
				fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
				return 1;
			}
			if (strncmp(sub, "tracks/", 7) == 0 && sub[7] != '\0' && strchr(sub + 7, '/') == NULL) {
				if (strcasecmp(method, "DELETE") == 0) {
					return handle_me_playlist_track_delete(st, req, pid, sub + 7, resp);
				}
				fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
				return 1;
			}
		}
	}

	/* GET/PUT /api/me/feedback (track feedback; POST stays feature requests in fracital_api.c) */
	if (strcmp(path, "/api/me/feedback") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_me_track_feedback_get(st, req, resp);
		if (strcasecmp(method, "PUT") == 0) return handle_me_track_feedback_put(st, req, resp);
		return 0;
	}

	/* /api/me/follows/<userId> */
	if (strncmp(path, "/api/me/follows/", 16) == 0 && path[16] != '\0' && strchr(path + 16, '/') == NULL) {
		return handle_me_follow(st, req, path + 16, resp);
	}

	/* /api/me/comments/<id>/like, /report, PATCH/DELETE /api/me/comments/<id> */
	if (strncmp(path, "/api/me/comments/", 17) == 0 && path[17] != '\0') {
		const char *rest = path + 17;
		const char *slash = strchr(rest, '/');
		if (!slash) {
			return handle_me_comment_one(st, req, rest, resp);
		}
		size_t clen = (size_t)(slash - rest);
		if (clen > 0 && clen < 24) {
			char cid[24];
			memcpy(cid, rest, clen);
			cid[clen] = '\0';
			if (strcmp(slash + 1, "like") == 0) return handle_me_comment_like(st, req, cid, resp);
			if (strcmp(slash + 1, "report") == 0) return handle_me_comment_report(st, req, cid, resp);
		}
	}

	/* /api/me/feedback/<id>/vote & DELETE /api/me/feedback/<id> */
	if (strncmp(path, "/api/me/feedback/", 17) == 0 && path[17] != '\0') {
		const char *rest = path + 17;
		const char *slash = strchr(rest, '/');
		if (!slash) {
			return handle_me_feedback_delete(st, req, rest, resp);
		}
		size_t flen = (size_t)(slash - rest);
		if (flen > 0 && flen < 24 && strcmp(slash + 1, "vote") == 0) {
			char fid[24];
			memcpy(fid, rest, flen);
			fid[flen] = '\0';
			return handle_me_feedback_vote(st, req, fid, resp);
		}
	}

	/* /api/me/chat */
	if (strcmp(path, "/api/me/chat") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_me_chat_get(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	/* /api/me/password & /api/me/accounts/<provider> */
	if (strcmp(path, "/api/me/password") == 0) {
		if (strcasecmp(method, "POST") == 0) return fb_accounts_handle_set_password(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strncmp(path, "/api/me/accounts/", 17) == 0 && path[17] != '\0' && strchr(path + 17, '/') == NULL) {
		if (strcasecmp(method, "DELETE") == 0) {
			return fb_accounts_handle_disconnect_provider(st, req, path + 17, resp);
		}
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	/* /api/store/<slug>/install, /api/me/store/<id>/like, /api/me/store/<id>/report */
	if (strncmp(path, "/api/store/", 11) == 0 && path[11] != '\0') {
		const char *rest = path + 11;
		const char *slash = strchr(rest, '/');
		if (slash && strcmp(slash, "/install") == 0) {
			size_t slen = (size_t)(slash - rest);
			if (slen > 0 && slen < 80) {
				char slug[80];
				memcpy(slug, rest, slen);
				slug[slen] = '\0';
				if (strcasecmp(method, "POST") == 0) return handle_store_install_post(st, slug, resp);
				fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
				return 1;
			}
		}
	}
	if (strncmp(path, "/api/me/store/", 14) == 0 && path[14] != '\0') {
		const char *rest = path + 14;
		const char *slash = strchr(rest, '/');
		if (slash && slash > rest) {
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
	}

	/* /api/promo & /api/me/discord/activity* */
	if (strcmp(path, "/api/promo") == 0) {
		if (strcasecmp(method, "GET") == 0) {
			fb_http_set_json(resp, 200, "{\"promo\":null}");
			return 1;
		}
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strcmp(path, "/api/me/discord/activity") == 0) {
		fb_account_user user;
		if (!ad_require_auth(st->host, req, resp, &user)) return 1;
		if (strcasecmp(method, "GET") == 0) {
			fb_http_set_json(resp, 200, "{\"available\":false,\"shown\":false,\"presence\":null}");
			return 1;
		}
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strcmp(path, "/api/me/discord/activity/settings") == 0) {
		fb_account_user user;
		if (!ad_require_auth(st->host, req, resp, &user)) return 1;
		if (strcasecmp(method, "PUT") == 0) {
			fb_http_set_json(resp, 200, "{\"ok\":true}");
			return 1;
		}
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	/* /api/profiles/<handle>/comments & /api/profiles/<handle>/playlists/<id> */
	if (strncmp(path, "/api/profiles/", 14) == 0 && path[14] != '\0') {
		const char *rest = path + 14;
		const char *slash = strchr(rest, '/');
		if (slash && slash > rest) {
			size_t hlen = (size_t)(slash - rest);
			if (hlen > 0 && hlen < 80) {
				char handle[80];
				memcpy(handle, rest, hlen);
				handle[hlen] = '\0';
				const char *sub = slash + 1;
				if (strcmp(sub, "comments") == 0) {
					if (strcasecmp(method, "GET") == 0) return handle_profile_comments_get(st, req, handle, resp);
					fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
					return 1;
				}
				if (strncmp(sub, "playlists/", 10) == 0 && sub[10] != '\0' && strchr(sub + 10, '/') == NULL) {
					if (strcasecmp(method, "GET") == 0) {
						return handle_profile_playlist_get(st, req, handle, sub + 10, resp);
					}
					fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
					return 1;
				}
			}
		}
	}

	return 0;
}

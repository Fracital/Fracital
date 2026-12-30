/*
 * fracital_admin.c - Admin dashboard APIs (overview, users, claims, artists,
 * activity, announcements, blog, feedback, comment-reports, and promos).
 *
 * Every `/api/admin/...` route strictly requires cookie authentication + admin role
 * or ADMIN_EMAILS membership (matching src/server/artists.ts requireAdmin).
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

#include <openssl/rand.h>

/* ---- Dynamic string builder (local to this TU) ---- */

typedef struct ad_sb {
	char *data;
	size_t len;
	size_t cap;
	int oom;
} ad_sb;

static void ad_sb_init(ad_sb *sb, size_t init_cap) {
	sb->len = 0;
	sb->cap = init_cap > 64 ? init_cap : 256;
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

static void ad_sb_append_n(ad_sb *sb, const char *s, size_t n) {
	if (!s || n == 0 || ad_sb_reserve(sb, n) != 0) return;
	memcpy(sb->data + sb->len, s, n);
	sb->len += n;
	sb->data[sb->len] = '\0';
}

static void ad_sb_append(ad_sb *sb, const char *s) {
	if (s) ad_sb_append_n(sb, s, strlen(s));
}

static void ad_sb_appendf(ad_sb *sb, const char *fmt, ...) {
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
	if (ad_sb_reserve(sb, (size_t)need) != 0) {
		va_end(ap2);
		return;
	}
	vsnprintf(sb->data + sb->len, (size_t)need + 1, fmt, ap2);
	va_end(ap2);
	sb->len += (size_t)need;
}

static void ad_sb_append_json_str(ad_sb *sb, const char *s) {
	if (!s) {
		ad_sb_append(sb, "\"\"");
		return;
	}
	size_t slen = strlen(s);
	size_t worst = slen * 6 + 3;
	if (ad_sb_reserve(sb, worst) != 0) return;
	size_t wrote = fb_json_escape(s, sb->data + sb->len, sb->cap - sb->len);
	sb->data[sb->len + wrote] = '\0';
	if (ad_sb_reserve(sb, wrote + 2) != 0) return;
	memmove(sb->data + sb->len + 1, sb->data + sb->len, wrote);
	sb->data[sb->len] = '"';
	sb->data[sb->len + 1 + wrote] = '"';
	sb->len += wrote + 2;
	sb->data[sb->len] = '\0';
}

static void ad_sb_append_json_str_or_null(ad_sb *sb, const char *s) {
	if (!s || !s[0]) {
		ad_sb_append(sb, "null");
		return;
	}
	ad_sb_append_json_str(sb, s);
}

static const char *ad_cell(const hw_app_pg_result *res, size_t r, size_t c) {
	if (!res || r >= res->row_count || c >= res->rows[r].col_count) return "";
	return res->rows[r].cols[c] ? res->rows[r].cols[c] : "";
}

static int ad_parse_bool(const char *v) {
	if (!v || !v[0]) return 0;
	return (v[0] == 't' || v[0] == 'T' || strcmp(v, "1") == 0 || strcasecmp(v, "true") == 0);
}

static void ad_trim_inplace(char *s) {
	if (!s) return;
	size_t len = strlen(s);
	size_t start = 0;
	while (start < len && isspace((unsigned char)s[start])) start++;
	size_t end = len;
	while (end > start && isspace((unsigned char)s[end - 1])) end--;
	if (start > 0 && end > start) memmove(s, s + start, end - start);
	s[end - start] = '\0';
}

static char *ad_alloc_body(const hw_app_http_req *req, size_t max_bytes, hw_app_http_resp *resp) {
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

static int ad_is_valid_id(const char *s, size_t max_len) {
	if (!s || !s[0]) return 0;
	size_t n = strlen(s);
	if (n == 0 || n > max_len) return 0;
	for (size_t i = 0; i < n; i++) {
		unsigned char c = (unsigned char)s[i];
		if (!(isalnum(c) || c == '-' || c == '_' || c == '.')) return 0;
	}
	return 1;
}

static int ad_is_digits(const char *s) {
	if (!s || !s[0]) return 0;
	for (const char *p = s; *p; p++) {
		if (!isdigit((unsigned char)*p)) return 0;
	}
	return 1;
}

static int ad_is_hex6(const char *s, char out[8]) {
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

static int ad_email_in_env(const char *email) {
	const char *env = getenv("ADMIN_EMAILS");
	if (!env || !env[0] || !email || !email[0]) return 0;
	const char *p = env;
	while (*p) {
		while (*p == ' ' || *p == '\t' || *p == ',') p++;
		if (!*p) break;
		const char *start = p;
		while (*p && *p != ',') p++;
		const char *end = p;
		while (end > start && (end[-1] == ' ' || end[-1] == '\t')) end--;
		size_t len = (size_t)(end - start);
		if (len > 0 && strlen(email) == len && strncasecmp(email, start, len) == 0) return 1;
	}
	return 0;
}

static void format_display_email(const char *raw, char *out, size_t out_cap) {
	const char *suf = "@lastfm.invalid";
	size_t slen = strlen(suf);
	size_t rlen = strlen(raw);
	if (rlen >= slen && strcasecmp(raw + rlen - slen, suf) == 0) {
		snprintf(out, out_cap, "Last.fm: %.*s", (int)(rlen - slen), raw);
	} else {
		snprintf(out, out_cap, "%s", raw);
	}
}

static void make_slug_id(const char *title, const char *fallback, char *out, size_t out_cap) {
	char stem[32];
	size_t w = 0;
	int prev_dash = 0;
	for (const char *p = title; *p && w < 28; p++) {
		unsigned char c = (unsigned char)*p;
		if (isalnum(c)) {
			stem[w++] = (char)tolower(c);
			prev_dash = 0;
		} else if (w > 0 && !prev_dash) {
			stem[w++] = '-';
			prev_dash = 1;
		}
	}
	while (w > 0 && stem[w - 1] == '-') w--;
	stem[w] = '\0';
	if (w == 0) snprintf(stem, sizeof(stem), "%s", fallback);

	uint8_t rb[3];
	if (RAND_bytes(rb, 3) != 1) {
		rb[0] = 0xab;
		rb[1] = 0xcd;
		rb[2] = 0xef;
	}
	snprintf(out, out_cap, "%s-%02x%02x%02x", stem, rb[0], rb[1], rb[2]);
}

static int require_admin(const fb_host_api *host, const hw_app_http_req *req,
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
		fb_http_set_json(resp, 403, "{\"error\":\"Admins only\"}");
		return 0;
	}
	return 1;
}

static void invalidate_announcements_cache(const fb_host_api *host) {
	fb_announcements_cache_invalidate();
	if (!host || !host->hw || !host->hw->redis || !host->hw->redis->ops) return;
	if (host->hw->redis->ops->del) {
		(void)host->hw->redis->ops->del(host->hw->redis->impl, FB_ANNOUNCEMENTS_CACHE_KEY);
	} else if (host->hw->redis->ops->set) {
		(void)host->hw->redis->ops->set(host->hw->redis->impl, FB_ANNOUNCEMENTS_CACHE_KEY, "", 0, 1);
	}
}

/* ---- 1. Overview ---- */

static int handle_admin_overview(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin(st->host, req, resp, &admin)) return 1;

	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "SELECT "
	               "(SELECT COUNT(*) FROM \"user\")::int users, "
	               "(SELECT COUNT(*) FROM \"user\" WHERE \"createdAt\" > NOW() - interval '7 days')::int new_users7, "
	               "(SELECT COUNT(*) FROM artist_claims WHERE status = 'pending')::int pending_claims, "
	               "(SELECT COUNT(*) FROM artist_profiles WHERE verified)::int verified_artists, "
	               "(SELECT COUNT(*) FROM music_play_events WHERE at > NOW() - interval '1 day')::int plays1, "
	               "(SELECT COUNT(*) FROM music_play_events WHERE at > NOW() - interval '7 days')::int plays7, "
	               "(SELECT COUNT(*) FROM music_play_events WHERE at > NOW() - interval '28 days')::int plays28, "
	               "(SELECT COUNT(DISTINCT listener) FROM music_play_events WHERE at > NOW() - interval '7 days')::int listeners7, "
	               "(SELECT COUNT(*) FROM fracital_user_meta WHERE banned_at IS NOT NULL)::int banned",
	               0, NULL, &res) != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 500, "{\"error\":\"Failed to load overview\"}");
		return 1;
	}

	int users = res.row_count > 0 ? atoi(ad_cell(&res, 0, 0)) : 0;
	int new_users7 = res.row_count > 0 ? atoi(ad_cell(&res, 0, 1)) : 0;
	int pending_claims = res.row_count > 0 ? atoi(ad_cell(&res, 0, 2)) : 0;
	int verified_artists = res.row_count > 0 ? atoi(ad_cell(&res, 0, 3)) : 0;
	int plays1 = res.row_count > 0 ? atoi(ad_cell(&res, 0, 4)) : 0;
	int plays7 = res.row_count > 0 ? atoi(ad_cell(&res, 0, 5)) : 0;
	int plays28 = res.row_count > 0 ? atoi(ad_cell(&res, 0, 6)) : 0;
	int listeners7 = res.row_count > 0 ? atoi(ad_cell(&res, 0, 7)) : 0;
	int banned = res.row_count > 0 ? atoi(ad_cell(&res, 0, 8)) : 0;
	fb_pg_result_free(&res);

	hw_app_pg_result top;
	int has_top = (fb_pg_exec(st->host,
	                          "SELECT COALESCE(MIN(artist), ''), COUNT(*)::int AS plays "
	                          "FROM music_play_events WHERE at > NOW() - interval '7 days' "
	                          "GROUP BY artist_key ORDER BY plays DESC LIMIT 10",
	                          0, NULL, &top) == 0);

	ad_sb sb;
	ad_sb_init(&sb, 512);
	ad_sb_appendf(&sb,
	              "{\"users\":%d,\"new_users7\":%d,\"pending_claims\":%d,\"verified_artists\":%d,"
	              "\"plays1\":%d,\"plays7\":%d,\"plays28\":%d,\"listeners7\":%d,\"banned\":%d,\"topArtists\":[",
	              users, new_users7, pending_claims, verified_artists,
	              plays1, plays7, plays28, listeners7, banned);
	if (has_top) {
		for (size_t i = 0; i < top.row_count; i++) {
			if (i > 0) ad_sb_append_n(&sb, ",", 1);
			ad_sb_append(&sb, "{\"artist\":");
			ad_sb_append_json_str(&sb, ad_cell(&top, i, 0));
			ad_sb_appendf(&sb, ",\"plays\":%d}", atoi(ad_cell(&top, i, 1)));
		}
	}
	fb_pg_result_free(&top);
	ad_sb_append(&sb, "]}");

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	ad_sb_free(&sb);
	return 1;
}

/* ---- 2. Users ---- */

static int handle_admin_users_list(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin(st->host, req, resp, &admin)) return 1;

	char q[128] = { 0 };
	(void)fb_query_param(req->query, "q", q, sizeof(q));
	ad_trim_inplace(q);

	const char *p[1] = { q };
	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "SELECT u.id, u.name, u.email, COALESCE(u.image, ''), u.\"createdAt\"::text, "
	               "COALESCE(m.role, 'user'), COALESCE(m.banned_at::text, ''), COALESCE(m.ban_reason, ''), "
	               "COALESCE(m.username, ''), COALESCE(m.premium, false), "
	               "CASE WHEN m.premium_until > NOW() THEN m.premium_until::text ELSE '' END, "
	               "COALESCE(m.had_premium, false), "
	               "COALESCE((SELECT b.plan FROM fracital_billing b WHERE b.user_id = u.id AND b.status IN ('active', 'trialing', 'past_due') LIMIT 1), ''), "
	               "(SELECT COUNT(*) FROM artist_members am WHERE am.user_id = u.id)::int, "
	               "(SELECT COUNT(*) FROM artist_claims ac WHERE ac.user_id = u.id)::int, "
	               "COALESCE((SELECT MAX(s.\"updatedAt\")::text FROM \"session\" s WHERE s.\"userId\" = u.id), '') "
	               "FROM \"user\" u LEFT JOIN fracital_user_meta m ON m.user_id = u.id "
	               "WHERE $1 = '' OR u.name ILIKE '%' || $1 || '%' OR u.email ILIKE '%' || $1 || '%' OR m.username ILIKE '%' || $1 || '%' "
	               "ORDER BY u.\"createdAt\" DESC LIMIT 200",
	               1, p, &res) != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"users\":[]}");
		return 1;
	}

	ad_sb sb;
	ad_sb_init(&sb, 2048);
	ad_sb_append(&sb, "{\"users\":[");
	for (size_t i = 0; i < res.row_count; i++) {
		if (i > 0) ad_sb_append_n(&sb, ",", 1);
		const char *uid = ad_cell(&res, i, 0);
		const char *uname = ad_cell(&res, i, 1);
		const char *raw_email = ad_cell(&res, i, 2);
		const char *img = ad_cell(&res, i, 3);
		const char *created = ad_cell(&res, i, 4);
		const char *role = ad_cell(&res, i, 5);
		const char *banned_at = ad_cell(&res, i, 6);
		const char *ban_reason = ad_cell(&res, i, 7);
		const char *username = ad_cell(&res, i, 8);
		int premium = ad_parse_bool(ad_cell(&res, i, 9));
		const char *prem_until = ad_cell(&res, i, 10);
		int had_prem = ad_parse_bool(ad_cell(&res, i, 11));
		const char *paid_plan = ad_cell(&res, i, 12);
		int pages = atoi(ad_cell(&res, i, 13));
		int claims = atoi(ad_cell(&res, i, 14));
		const char *last_seen = ad_cell(&res, i, 15);

		int by_env = ad_email_in_env(raw_email);
		int eff_admin = (strcmp(role, "admin") == 0 || by_env);
		char disp_email[320];
		format_display_email(raw_email, disp_email, sizeof(disp_email));

		ad_sb_append(&sb, "{\"id\":");
		ad_sb_append_json_str(&sb, uid);
		ad_sb_append(&sb, ",\"name\":");
		ad_sb_append_json_str(&sb, uname);
		ad_sb_append(&sb, ",\"email\":");
		ad_sb_append_json_str(&sb, disp_email);
		ad_sb_append(&sb, ",\"image\":");
		ad_sb_append_json_str_or_null(&sb, img);
		ad_sb_append(&sb, ",\"createdAt\":");
		ad_sb_append_json_str(&sb, created);
		ad_sb_append(&sb, ",\"lastSeen\":");
		ad_sb_append_json_str_or_null(&sb, last_seen);
		ad_sb_appendf(&sb, ",\"role\":\"%s\",\"adminByEnv\":%s,\"banned\":%s,\"banReason\":",
		              eff_admin ? "admin" : "user",
		              by_env ? "true" : "false",
		              banned_at[0] ? "true" : "false");
		ad_sb_append_json_str_or_null(&sb, ban_reason);
		ad_sb_append(&sb, ",\"username\":");
		ad_sb_append_json_str_or_null(&sb, username);
		ad_sb_appendf(&sb, ",\"premium\":%s,\"premiumUntil\":", premium ? "true" : "false");
		ad_sb_append_json_str_or_null(&sb, prem_until);
		ad_sb_appendf(&sb, ",\"hadPremium\":%s,\"paidPlan\":", had_prem ? "true" : "false");
		ad_sb_append_json_str_or_null(&sb, paid_plan);
		ad_sb_appendf(&sb, ",\"pages\":%d,\"claims\":%d}", pages, claims);
	}
	ad_sb_append(&sb, "]}");
	fb_pg_result_free(&res);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	ad_sb_free(&sb);
	return 1;
}

static int handle_admin_user_post(fb_mod_state *st, const hw_app_http_req *req,
                                  const char *target, hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin(st->host, req, resp, &admin)) return 1;
	if (!ad_is_valid_id(target, 80)) {
		fb_http_set_json(resp, 404, "{\"error\":\"User not found\"}");
		return 1;
	}

	char *body = ad_alloc_body(req, 4096U, resp);
	if (!body) return 1;

	char role[16] = { 0 };
	int has_role = 0;
	const char *vs = NULL, *ve = NULL;
	if (fb_json_find_field(body, "role", &vs, &ve) == 1) {
		if (fb_json_get_string(body, "role", role, sizeof(role)) != 1 ||
		    (strcmp(role, "admin") != 0 && strcmp(role, "user") != 0)) {
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
			return 1;
		}
		has_role = 1;
	}

	int has_banned = (fb_json_find_field(body, "banned", &vs, &ve) == 1);
	int banned = has_banned ? fb_json_get_bool(body, "banned", 0) : 0;
	int has_premium = (fb_json_find_field(body, "premium", &vs, &ve) == 1);
	int premium = has_premium ? fb_json_get_bool(body, "premium", 0) : 0;

	char reason[512] = { 0 };
	if (fb_json_get_string(body, "reason", reason, sizeof(reason)) == 1) {
		if (strlen(reason) > 500) {
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
			return 1;
		}
	}
	free(body);

	if (strcmp(target, admin.id) == 0 && ((has_banned && banned) || (has_role && strcmp(role, "user") == 0))) {
		fb_http_set_json(resp, 400, "{\"error\":\"You can't ban or demote yourself\"}");
		return 1;
	}

	const char *ip[1] = { target };
	hw_app_pg_result ires;
	if (fb_pg_exec(st->host, "INSERT INTO fracital_user_meta (user_id) VALUES ($1) ON CONFLICT DO NOTHING",
	               1, ip, &ires) != 0) {
		fb_pg_result_free(&ires);
		fb_http_set_json(resp, 500, "{\"error\":\"Database error\"}");
		return 1;
	}
	fb_pg_result_free(&ires);

	if (has_role) {
		const char *rp[2] = { target, role };
		hw_app_pg_result rres;
		(void)fb_pg_exec(st->host, "UPDATE fracital_user_meta SET role = $2 WHERE user_id = $1", 2, rp, &rres);
		fb_pg_result_free(&rres);
	}
	if (has_premium) {
		const char *pp[2] = { target, premium ? "true" : "false" };
		hw_app_pg_result pres;
		(void)fb_pg_exec(st->host, "UPDATE fracital_user_meta SET premium = ($2 = 'true') WHERE user_id = $1",
		                 2, pp, &pres);
		fb_pg_result_free(&pres);
	}
	if (has_banned) {
		if (banned) {
			const char *bp[2] = { target, reason[0] ? reason : "" };
			hw_app_pg_result bres;
			(void)fb_pg_exec(st->host,
			                 "UPDATE fracital_user_meta SET banned_at = NOW(), ban_reason = NULLIF($2, '') WHERE user_id = $1",
			                 2, bp, &bres);
			fb_pg_result_free(&bres);
			hw_app_pg_result sres;
			(void)fb_pg_exec(st->host, "DELETE FROM \"session\" WHERE \"userId\" = $1", 1, ip, &sres);
			fb_pg_result_free(&sres);
		} else {
			hw_app_pg_result bres;
			(void)fb_pg_exec(st->host,
			                 "UPDATE fracital_user_meta SET banned_at = NULL, ban_reason = NULL WHERE user_id = $1",
			                 1, ip, &bres);
			fb_pg_result_free(&bres);
		}
	}

	fb_http_set_json(resp, 200, "{\"ok\":true}");
	return 1;
}

static int handle_admin_user_delete(fb_mod_state *st, const hw_app_http_req *req,
                                    const char *target, hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin(st->host, req, resp, &admin)) return 1;
	if (!ad_is_valid_id(target, 80)) {
		fb_http_set_json(resp, 404, "{\"error\":\"User not found\"}");
		return 1;
	}
	if (strcmp(target, admin.id) == 0) {
		fb_http_set_json(resp, 400, "{\"error\":\"You can't delete yourself\"}");
		return 1;
	}
	const char *p[1] = { target };
	hw_app_pg_result res;
	int ok = (fb_pg_exec(st->host, "DELETE FROM \"user\" WHERE id = $1 RETURNING id", 1, p, &res) == 0 &&
	          res.row_count > 0);
	fb_pg_result_free(&res);
	fb_http_set_json(resp, ok ? 200 : 404, ok ? "{\"ok\":true}" : "{\"error\":\"User not found\"}");
	return 1;
}

/* ---- 3. Claims & Artists ---- */

static int handle_admin_claims_list(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin(st->host, req, resp, &admin)) return 1;

	char status[24] = "pending";
	if (fb_query_param(req->query, "status", status, sizeof(status)) && status[0]) {
		if (strcmp(status, "pending") != 0 && strcmp(status, "approved") != 0 && strcmp(status, "rejected") != 0) {
			snprintf(status, sizeof(status), "pending");
		}
	} else {
		snprintf(status, sizeof(status), "pending");
	}
	const char *order_dir = (strcmp(status, "pending") == 0) ? "ASC" : "DESC";

	char sql[640];
	snprintf(sql, sizeof(sql),
	         "SELECT c.id, c.artist_id, c.artist_name, c.status, COALESCE(c.role_title, ''), "
	         "COALESCE(c.contact_email, ''), COALESCE(c.proof_links, ''), COALESCE(c.message, ''), "
	         "COALESCE(c.admin_note, ''), c.created_at::text, COALESCE(c.reviewed_at::text, ''), "
	         "(SELECT COUNT(*) FROM artist_members m WHERE m.artist_id = c.artist_id)::int, "
	         "c.user_id, u.name, u.email, COALESCE(u.image, ''), u.\"createdAt\"::text "
	         "FROM artist_claims c JOIN \"user\" u ON u.id = c.user_id "
	         "WHERE c.status = $1 ORDER BY c.created_at %s LIMIT 200",
	         order_dir);

	const char *p[1] = { status };
	hw_app_pg_result res;
	if (fb_pg_exec(st->host, sql, 1, p, &res) != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"claims\":[]}");
		return 1;
	}

	ad_sb sb;
	ad_sb_init(&sb, 1024);
	ad_sb_append(&sb, "{\"claims\":[");
	for (size_t i = 0; i < res.row_count; i++) {
		if (i > 0) ad_sb_append_n(&sb, ",", 1);
		char demail[320];
		format_display_email(ad_cell(&res, i, 14), demail, sizeof(demail));
		ad_sb_appendf(&sb, "{\"id\":%lld,\"artistId\":", strtoll(ad_cell(&res, i, 0), NULL, 10));
		ad_sb_append_json_str(&sb, ad_cell(&res, i, 1));
		ad_sb_append(&sb, ",\"artistName\":");
		ad_sb_append_json_str(&sb, ad_cell(&res, i, 2));
		ad_sb_append(&sb, ",\"status\":");
		ad_sb_append_json_str(&sb, ad_cell(&res, i, 3));
		ad_sb_append(&sb, ",\"roleTitle\":");
		ad_sb_append_json_str_or_null(&sb, ad_cell(&res, i, 4));
		ad_sb_append(&sb, ",\"contactEmail\":");
		ad_sb_append_json_str_or_null(&sb, ad_cell(&res, i, 5));
		ad_sb_append(&sb, ",\"proofLinks\":");
		ad_sb_append_json_str_or_null(&sb, ad_cell(&res, i, 6));
		ad_sb_append(&sb, ",\"message\":");
		ad_sb_append_json_str_or_null(&sb, ad_cell(&res, i, 7));
		ad_sb_append(&sb, ",\"adminNote\":");
		ad_sb_append_json_str_or_null(&sb, ad_cell(&res, i, 8));
		ad_sb_append(&sb, ",\"createdAt\":");
		ad_sb_append_json_str(&sb, ad_cell(&res, i, 9));
		ad_sb_append(&sb, ",\"reviewedAt\":");
		ad_sb_append_json_str_or_null(&sb, ad_cell(&res, i, 10));
		ad_sb_appendf(&sb, ",\"existingMembers\":%d,\"user\":{\"id\":", atoi(ad_cell(&res, i, 11)));
		ad_sb_append_json_str(&sb, ad_cell(&res, i, 12));
		ad_sb_append(&sb, ",\"name\":");
		ad_sb_append_json_str(&sb, ad_cell(&res, i, 13));
		ad_sb_append(&sb, ",\"email\":");
		ad_sb_append_json_str(&sb, demail);
		ad_sb_append(&sb, ",\"image\":");
		ad_sb_append_json_str_or_null(&sb, ad_cell(&res, i, 15));
		ad_sb_append(&sb, ",\"createdAt\":");
		ad_sb_append_json_str(&sb, ad_cell(&res, i, 16));
		ad_sb_append(&sb, "}}");
	}
	ad_sb_append(&sb, "]}");
	fb_pg_result_free(&res);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	ad_sb_free(&sb);
	return 1;
}

static int handle_admin_claim_post(fb_mod_state *st, const hw_app_http_req *req,
                                   const char *id, hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin(st->host, req, resp, &admin)) return 1;
	if (!ad_is_digits(id)) {
		fb_http_set_json(resp, 404, "{\"error\":\"Claim not found or already reviewed\"}");
		return 1;
	}

	char *body = ad_alloc_body(req, 4096U, resp);
	if (!body) return 1;
	char action[24] = { 0 };
	if (fb_json_get_string(body, "action", action, sizeof(action)) != 1 ||
	    (strcmp(action, "approve") != 0 && strcmp(action, "reject") != 0)) {
		free(body);
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}
	char note[1024] = { 0 };
	(void)fb_json_get_string(body, "note", note, sizeof(note));
	free(body);

	const char *next_status = (strcmp(action, "approve") == 0) ? "approved" : "rejected";
	const char *p[4] = { id, next_status, note[0] ? note : "", admin.id };
	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "UPDATE artist_claims SET status = $2, admin_note = NULLIF($3, ''), "
	               "reviewed_by = $4, reviewed_at = NOW() "
	               "WHERE id = $1::int AND status = 'pending' "
	               "RETURNING artist_id, artist_name, user_id",
	               4, p, &res) != 0 || res.row_count == 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 404, "{\"error\":\"Claim not found or already reviewed\"}");
		return 1;
	}

	char aid[80], aname[320], uid[80];
	snprintf(aid, sizeof(aid), "%s", ad_cell(&res, 0, 0));
	snprintf(aname, sizeof(aname), "%s", ad_cell(&res, 0, 1));
	snprintf(uid, sizeof(uid), "%s", ad_cell(&res, 0, 2));
	fb_pg_result_free(&res);

	if (strcmp(action, "approve") == 0) {
		const char *ap[2] = { aid, aname };
		hw_app_pg_result pres;
		(void)fb_pg_exec(st->host,
		                 "INSERT INTO artist_profiles (artist_id, name, verified, verified_at) "
		                 "VALUES ($1, $2, true, NOW()) "
		                 "ON CONFLICT (artist_id) DO UPDATE SET verified = true, "
		                 "verified_at = COALESCE(artist_profiles.verified_at, NOW())",
		                 2, ap, &pres);
		fb_pg_result_free(&pres);

		const char *op[1] = { aid };
		hw_app_pg_result ores;
		int has_owner = (fb_pg_exec(st->host,
		                            "SELECT 1 FROM artist_members WHERE artist_id = $1 AND role = 'owner' LIMIT 1",
		                            1, op, &ores) == 0 && ores.row_count > 0);
		fb_pg_result_free(&ores);

		const char *mp[4] = { aid, uid, has_owner ? "admin" : "owner", admin.id };
		hw_app_pg_result mres;
		(void)fb_pg_exec(st->host,
		                 "INSERT INTO artist_members (artist_id, user_id, role, invited_by) "
		                 "VALUES ($1, $2, $3, $4) "
		                 "ON CONFLICT (artist_id, user_id) DO UPDATE SET role = EXCLUDED.role",
		                 4, mp, &mres);
		fb_pg_result_free(&mres);
	}

	fb_http_set_json(resp, 200, "{\"ok\":true}");
	return 1;
}

static int handle_admin_artists_list(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin(st->host, req, resp, &admin)) return 1;

	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "SELECT p.artist_id, p.name, p.verified, COALESCE(p.verified_at::text, ''), "
	               "COALESCE(p.updated_at::text, ''), COALESCE(p.logo, p.photos[1], ''), "
	               "COALESCE(json_agg(json_build_object('userId', u.id, 'name', u.name, 'role', m.role)) "
	               "FILTER (WHERE u.id IS NOT NULL), '[]')::text "
	               "FROM artist_profiles p "
	               "LEFT JOIN artist_members m ON m.artist_id = p.artist_id "
	               "LEFT JOIN \"user\" u ON u.id = m.user_id "
	               "GROUP BY p.artist_id ORDER BY p.verified DESC, p.name LIMIT 500",
	               0, NULL, &res) != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"artists\":[]}");
		return 1;
	}

	ad_sb sb;
	ad_sb_init(&sb, 1024);
	ad_sb_append(&sb, "{\"artists\":[");
	for (size_t i = 0; i < res.row_count; i++) {
		if (i > 0) ad_sb_append_n(&sb, ",", 1);
		const char *members = ad_cell(&res, i, 6);
		if (members[0] != '[') members = "[]";
		ad_sb_append(&sb, "{\"artistId\":");
		ad_sb_append_json_str(&sb, ad_cell(&res, i, 0));
		ad_sb_append(&sb, ",\"name\":");
		ad_sb_append_json_str(&sb, ad_cell(&res, i, 1));
		ad_sb_appendf(&sb, ",\"verified\":%s,\"verifiedAt\":", ad_parse_bool(ad_cell(&res, i, 2)) ? "true" : "false");
		ad_sb_append_json_str_or_null(&sb, ad_cell(&res, i, 3));
		ad_sb_append(&sb, ",\"updatedAt\":");
		ad_sb_append_json_str_or_null(&sb, ad_cell(&res, i, 4));
		ad_sb_append(&sb, ",\"image\":");
		ad_sb_append_json_str_or_null(&sb, ad_cell(&res, i, 5));
		ad_sb_append(&sb, ",\"members\":");
		ad_sb_append(&sb, members);
		ad_sb_append_n(&sb, "}", 1);
	}
	ad_sb_append(&sb, "]}");
	fb_pg_result_free(&res);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	ad_sb_free(&sb);
	return 1;
}

static int handle_admin_artist_revoke(fb_mod_state *st, const hw_app_http_req *req,
                                      const char *artist_id, hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin(st->host, req, resp, &admin)) return 1;
	if (!ad_is_valid_id(artist_id, 80)) {
		fb_http_set_json(resp, 404, "{\"error\":\"Artist not found\"}");
		return 1;
	}
	const char *p[1] = { artist_id };
	hw_app_pg_result res;
	(void)fb_pg_exec(st->host, "UPDATE artist_profiles SET verified = false, verified_at = NULL WHERE artist_id = $1",
	                 1, p, &res);
	fb_pg_result_free(&res);
	(void)fb_pg_exec(st->host, "DELETE FROM artist_members WHERE artist_id = $1", 1, p, &res);
	fb_pg_result_free(&res);
	(void)fb_pg_exec(st->host, "DELETE FROM artist_invites WHERE artist_id = $1", 1, p, &res);
	fb_pg_result_free(&res);
	fb_http_set_json(resp, 200, "{\"ok\":true}");
	return 1;
}

static int handle_admin_artist_verify(fb_mod_state *st, const hw_app_http_req *req,
                                      const char *artist_id, hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin(st->host, req, resp, &admin)) return 1;
	if (!ad_is_valid_id(artist_id, 80)) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid artist\"}");
		return 1;
	}
	char *body = ad_alloc_body(req, 2048U, resp);
	if (!body) return 1;
	char name[320] = { 0 };
	int ok = fb_json_get_string(body, "name", name, sizeof(name));
	free(body);
	if (!ok || strlen(name) < 1 || strlen(name) > 300) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}
	const char *p[2] = { artist_id, name };
	hw_app_pg_result res;
	(void)fb_pg_exec(st->host,
	                 "INSERT INTO artist_profiles (artist_id, name, verified, verified_at) "
	                 "VALUES ($1, $2, true, NOW()) "
	                 "ON CONFLICT (artist_id) DO UPDATE SET verified = true, verified_at = NOW()",
	                 2, p, &res);
	fb_pg_result_free(&res);
	fb_http_set_json(resp, 200, "{\"ok\":true}");
	return 1;
}

static int handle_admin_artist_member_delete(fb_mod_state *st, const hw_app_http_req *req,
                                             const char *artist_id, const char *user_id, hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin(st->host, req, resp, &admin)) return 1;
	if (!ad_is_valid_id(artist_id, 80) || !ad_is_valid_id(user_id, 80)) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}
	const char *p[2] = { artist_id, user_id };
	hw_app_pg_result res;
	(void)fb_pg_exec(st->host, "DELETE FROM artist_members WHERE artist_id = $1 AND user_id = $2", 2, p, &res);
	fb_pg_result_free(&res);
	fb_http_set_json(resp, 200, "{\"ok\":true}");
	return 1;
}

/* ---- 4. Activity ---- */

static int handle_admin_activity(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin(st->host, req, resp, &admin)) return 1;

	hw_app_pg_result pr;
	(void)fb_pg_exec(st->host, "DELETE FROM fracital_activity_hours WHERE hour < NOW() - interval '35 days'",
	                 0, NULL, &pr);
	fb_pg_result_free(&pr);

	const char *p[1] = { "America/New_York" };
	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "WITH h AS ("
	               "  SELECT generate_series(date_trunc('hour', NOW()) - interval '671 hours', date_trunc('hour', NOW()), interval '1 hour') AS ts"
	               "), "
	               "a AS (SELECT hour, COUNT(*) AS n FROM fracital_activity_hours WHERE hour >= (SELECT MIN(ts) FROM h) GROUP BY hour), "
	               "m AS (SELECT date_trunc('hour', at) AS hour, COUNT(*) AS plays, COUNT(DISTINCT listener) AS listeners FROM music_play_events WHERE at >= (SELECT MIN(ts) FROM h) GROUP BY 1), "
	               "u AS (SELECT date_trunc('hour', \"createdAt\") AS hour, COUNT(*) AS n FROM \"user\" WHERE \"createdAt\" >= (SELECT MIN(ts) FROM h) GROUP BY 1) "
	               "SELECT h.ts::text AS at, "
	               "to_char(h.ts AT TIME ZONE $1, 'YYYY-MM-DD') AS day, "
	               "EXTRACT(isodow FROM h.ts AT TIME ZONE $1)::int AS dow, "
	               "EXTRACT(hour FROM h.ts AT TIME ZONE $1)::int AS hour, "
	               "COALESCE(a.n, 0)::int AS active, "
	               "COALESCE(m.listeners, 0)::int AS listeners, "
	               "COALESCE(m.plays, 0)::int AS plays, "
	               "COALESCE(u.n, 0)::int AS signups "
	               "FROM h LEFT JOIN a ON a.hour = h.ts LEFT JOIN m ON m.hour = h.ts LEFT JOIN u ON u.hour = h.ts "
	               "ORDER BY h.ts",
	               1, p, &res) != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"tz\":\"America/New_York\",\"hours\":[]}");
		return 1;
	}

	ad_sb sb;
	ad_sb_init(&sb, 4096);
	ad_sb_append(&sb, "{\"tz\":\"America/New_York\",\"hours\":[");
	for (size_t i = 0; i < res.row_count; i++) {
		if (i > 0) ad_sb_append_n(&sb, ",", 1);
		ad_sb_append(&sb, "{\"at\":");
		ad_sb_append_json_str(&sb, ad_cell(&res, i, 0));
		ad_sb_append(&sb, ",\"day\":");
		ad_sb_append_json_str(&sb, ad_cell(&res, i, 1));
		ad_sb_appendf(&sb, ",\"dow\":%d,\"hour\":%d,\"active\":%d,\"listeners\":%d,\"plays\":%d,\"signups\":%d}",
		              atoi(ad_cell(&res, i, 2)), atoi(ad_cell(&res, i, 3)),
		              atoi(ad_cell(&res, i, 4)), atoi(ad_cell(&res, i, 5)),
		              atoi(ad_cell(&res, i, 6)), atoi(ad_cell(&res, i, 7)));
	}
	ad_sb_append(&sb, "]}");
	fb_pg_result_free(&res);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	ad_sb_free(&sb);
	return 1;
}

/* ---- 5. Announcements ---- */

#define ADMIN_ANN_SELECT \
	"SELECT id, title, message, kind, tone, COALESCE(accent, ''), " \
	"COALESCE(action_label, ''), COALESCE(action_url, ''), dismissible, " \
	"auto_hide_seconds, audience, COALESCE(placement, 'bottom_right'), " \
	"COALESCE(array_to_json(target_views)::text, '[]'), " \
	"CASE WHEN status = 'live' AND expires_at IS NOT NULL AND expires_at <= NOW() THEN 'ended' ELSE status END, " \
	"COALESCE(published_at::text, ''), COALESCE(expires_at::text, ''), " \
	"COALESCE(taken_down_at::text, ''), created_at::text, updated_at::text " \
	"FROM fracital_announcements"

static void append_admin_announcement_json(ad_sb *sb, const hw_app_pg_result *res, size_t i) {
	const char *tv = ad_cell(res, i, 12);
	if (tv[0] != '[') tv = "[]";
	ad_sb_append(sb, "{\"id\":");
	ad_sb_append_json_str(sb, ad_cell(res, i, 0));
	ad_sb_append(sb, ",\"title\":");
	ad_sb_append_json_str(sb, ad_cell(res, i, 1));
	ad_sb_append(sb, ",\"message\":");
	ad_sb_append_json_str(sb, ad_cell(res, i, 2));
	ad_sb_append(sb, ",\"kind\":");
	ad_sb_append_json_str(sb, ad_cell(res, i, 3));
	ad_sb_append(sb, ",\"tone\":");
	ad_sb_append_json_str(sb, ad_cell(res, i, 4));
	ad_sb_append(sb, ",\"accent\":");
	ad_sb_append_json_str_or_null(sb, ad_cell(res, i, 5));
	ad_sb_append(sb, ",\"actionLabel\":");
	ad_sb_append_json_str_or_null(sb, ad_cell(res, i, 6));
	ad_sb_append(sb, ",\"actionUrl\":");
	ad_sb_append_json_str_or_null(sb, ad_cell(res, i, 7));
	ad_sb_appendf(sb, ",\"dismissible\":%s,\"autoHideSeconds\":%d",
	              ad_parse_bool(ad_cell(res, i, 8)) ? "true" : "false",
	              atoi(ad_cell(res, i, 9)));
	ad_sb_append(sb, ",\"audience\":");
	ad_sb_append_json_str(sb, ad_cell(res, i, 10));
	ad_sb_append(sb, ",\"placement\":");
	ad_sb_append_json_str(sb, ad_cell(res, i, 11));
	ad_sb_append(sb, ",\"targetViews\":");
	ad_sb_append(sb, tv);
	ad_sb_append(sb, ",\"status\":");
	ad_sb_append_json_str(sb, ad_cell(res, i, 13));
	ad_sb_append(sb, ",\"publishedAt\":");
	ad_sb_append_json_str_or_null(sb, ad_cell(res, i, 14));
	ad_sb_append(sb, ",\"expiresAt\":");
	ad_sb_append_json_str_or_null(sb, ad_cell(res, i, 15));
	ad_sb_append(sb, ",\"takenDownAt\":");
	ad_sb_append_json_str_or_null(sb, ad_cell(res, i, 16));
	ad_sb_append(sb, ",\"createdAt\":");
	ad_sb_append_json_str(sb, ad_cell(res, i, 17));
	ad_sb_append(sb, ",\"updatedAt\":");
	ad_sb_append_json_str(sb, ad_cell(res, i, 18));
	ad_sb_append_n(sb, "}", 1);
}

static int parse_target_views_pg(const char *json, char *pg_out, size_t cap) {
	const char *vs = NULL, *ve = NULL;
	snprintf(pg_out, cap, "{}");
	if (fb_json_find_field(json, "targetViews", &vs, &ve) != 1) return 0;
	while (vs < ve && isspace((unsigned char)*vs)) vs++;
	if (vs >= ve || *vs != '[') return 0;
	size_t pos = 0;
	pg_out[pos++] = '{';
	int count = 0;
	const char *p = vs + 1;
	while (p < ve) {
		while (p < ve && (isspace((unsigned char)*p) || *p == ',')) p++;
		if (p >= ve || *p == ']') break;
		if (*p != '"') break;
		p++;
		char v[48];
		size_t k = 0;
		while (p < ve && *p != '"') {
			if (k + 1 < sizeof(v)) v[k++] = *p;
			p++;
		}
		if (p < ve && *p == '"') p++;
		v[k] = '\0';
		if (k > 0 && k < 32 && pos + k + 4 < cap) {
			if (count > 0) pg_out[pos++] = ',';
			pg_out[pos++] = '"';
			memcpy(pg_out + pos, v, k);
			pos += k;
			pg_out[pos++] = '"';
			count++;
		}
	}
	pg_out[pos++] = '}';
	pg_out[pos] = '\0';
	return 1;
}

static int handle_admin_announcements_list(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin(st->host, req, resp, &admin)) return 1;

	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               ADMIN_ANN_SELECT
	               " ORDER BY CASE WHEN status = 'live' AND (expires_at IS NULL OR expires_at > NOW()) THEN 0 "
	               "WHEN status = 'draft' THEN 1 ELSE 2 END, COALESCE(published_at, updated_at) DESC LIMIT 100",
	               0, NULL, &res) != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"announcements\":[]}");
		return 1;
	}

	ad_sb sb;
	ad_sb_init(&sb, 1024);
	ad_sb_append(&sb, "{\"announcements\":[");
	for (size_t i = 0; i < res.row_count; i++) {
		if (i > 0) ad_sb_append_n(&sb, ",", 1);
		append_admin_announcement_json(&sb, &res, i);
	}
	ad_sb_append(&sb, "]}");
	fb_pg_result_free(&res);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	ad_sb_free(&sb);
	return 1;
}

static int handle_admin_announcement_save(fb_mod_state *st, const hw_app_http_req *req,
                                          const char *existing_id, hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin(st->host, req, resp, &admin)) return 1;

	char *body = ad_alloc_body(req, 16384U, resp);
	if (!body) return 1;

	char title[140] = { 0 };
	if (fb_json_get_string(body, "title", title, sizeof(title)) != 1) {
		free(body);
		fb_http_set_json(resp, 400, "{\"error\":\"Add a title\"}");
		return 1;
	}
	ad_trim_inplace(title);
	if (strlen(title) < 1 || strlen(title) > 120) {
		free(body);
		fb_http_set_json(resp, 400, "{\"error\":\"Title must be 120 characters or fewer\"}");
		return 1;
	}

	char message[540] = { 0 };
	if (fb_json_get_string(body, "message", message, sizeof(message)) == 1) {
		ad_trim_inplace(message);
		if (strlen(message) > 500) {
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Message must be 500 characters or fewer\"}");
			return 1;
		}
	}

	char kind[24] = "toast";
	(void)fb_json_get_string(body, "kind", kind, sizeof(kind));
	if (strcmp(kind, "toast") != 0 && strcmp(kind, "banner") != 0) snprintf(kind, sizeof(kind), "toast");

	char tone[24] = "accent";
	(void)fb_json_get_string(body, "tone", tone, sizeof(tone));

	char accent_raw[32] = { 0 }, accent[8] = { 0 };
	if (fb_json_get_string(body, "accent", accent_raw, sizeof(accent_raw)) == 1 && accent_raw[0]) {
		if (!ad_is_hex6(accent_raw, accent)) {
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Accent must be a 6-digit hex color\"}");
			return 1;
		}
	}

	char action_label[48] = { 0 };
	if (fb_json_get_string(body, "actionLabel", action_label, sizeof(action_label)) == 1) {
		ad_trim_inplace(action_label);
		if (strlen(action_label) > 40) {
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Button label must be 40 characters or fewer\"}");
			return 1;
		}
	}

	char action_url[320] = { 0 };
	if (fb_json_get_string(body, "actionUrl", action_url, sizeof(action_url)) == 1) {
		ad_trim_inplace(action_url);
		if (action_url[0]) {
			if (strlen(action_url) > 300 ||
			    (strncmp(action_url, "about:", 6) != 0 && strncmp(action_url, "https://", 8) != 0)) {
				free(body);
				fb_http_set_json(resp, 400, "{\"error\":\"Link must be an about: page or https:// URL\"}");
				return 1;
			}
		}
	}

	int dismissible = fb_json_get_bool(body, "dismissible", 1);
	int64_t auto_hide = 0;
	(void)fb_json_get_int64(body, "autoHideSeconds", &auto_hide);
	if (auto_hide < 0 || auto_hide > 3600) auto_hide = 0;

	char audience[24] = "all";
	(void)fb_json_get_string(body, "audience", audience, sizeof(audience));
	char placement[32] = { 0 };
	(void)fb_json_get_string(body, "placement", placement, sizeof(placement));
	if (!placement[0]) snprintf(placement, sizeof(placement), "%s", strcmp(kind, "banner") == 0 ? "top_float" : "bottom_right");

	char target_views_pg[256];
	(void)parse_target_views_pg(body, target_views_pg, sizeof(target_views_pg));

	char req_status[24] = { 0 };
	(void)fb_json_get_string(body, "status", req_status, sizeof(req_status));
	char expires_at[64] = { 0 };
	(void)fb_json_get_string(body, "expiresAt", expires_at, sizeof(expires_at));
	free(body);

	char auto_hide_str[16];
	snprintf(auto_hide_str, sizeof(auto_hide_str), "%lld", (long long)auto_hide);

	if (!existing_id) {
		const char *status = (req_status[0] && (strcmp(req_status, "draft") == 0 || strcmp(req_status, "live") == 0 || strcmp(req_status, "ended") == 0))
		                         ? req_status
		                         : "live";
		char new_id[64];
		make_slug_id(title, "notice", new_id, sizeof(new_id));
		const char *p[16] = {
			new_id, title, message, kind, tone, accent,
			action_label, action_url, dismissible ? "true" : "false", auto_hide_str,
			audience, placement, target_views_pg, status, expires_at, admin.id
		};
		hw_app_pg_result res;
		if (fb_pg_exec(st->host,
		               "INSERT INTO fracital_announcements "
		               "(id, title, message, kind, tone, accent, action_label, action_url, "
		               "dismissible, auto_hide_seconds, audience, placement, target_views, status, "
		               "published_at, expires_at, created_by) "
		               "VALUES ($1, $2, $3, $4, $5, NULLIF($6, ''), NULLIF($7, ''), NULLIF($8, ''), "
		               "($9 = 'true'), $10::int, $11, $12, $13::text[], $14, "
		               "CASE WHEN $14 = 'live' THEN NOW() ELSE NULL END, NULLIF($15, '')::timestamptz, $16) "
		               "RETURNING id",
		               16, p, &res) != 0) {
			fb_pg_result_free(&res);
			fb_http_set_json(resp, 500, "{\"error\":\"Failed to create announcement\"}");
			return 1;
		}
		fb_pg_result_free(&res);
		invalidate_announcements_cache(st->host);

		const char *gp[1] = { new_id };
		hw_app_pg_result gres;
		if (fb_pg_exec(st->host, ADMIN_ANN_SELECT " WHERE id = $1 LIMIT 1", 1, gp, &gres) == 0 && gres.row_count > 0) {
			ad_sb sb;
			ad_sb_init(&sb, 512);
			ad_sb_append(&sb, "{\"announcement\":");
			append_admin_announcement_json(&sb, &gres, 0);
			ad_sb_append_n(&sb, "}", 1);
			fb_pg_result_free(&gres);
			fb_http_set_json(resp, sb.oom ? 500 : 201, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
			ad_sb_free(&sb);
			return 1;
		}
		fb_pg_result_free(&gres);
		fb_http_set_json(resp, 201, "{\"announcement\":null}");
		return 1;
	}

	if (!ad_is_valid_id(existing_id, 80)) {
		fb_http_set_json(resp, 404, "{\"error\":\"Announcement not found\"}");
		return 1;
	}
	const char *ep[1] = { existing_id };
	hw_app_pg_result eres;
	if (fb_pg_exec(st->host,
	               "SELECT CASE WHEN status = 'live' AND expires_at IS NOT NULL AND expires_at <= NOW() THEN 'ended' ELSE status END "
	               "FROM fracital_announcements WHERE id = $1 LIMIT 1",
	               1, ep, &eres) != 0 || eres.row_count == 0) {
		fb_pg_result_free(&eres);
		fb_http_set_json(resp, 404, "{\"error\":\"Announcement not found\"}");
		return 1;
	}
	char cur_status[24];
	snprintf(cur_status, sizeof(cur_status), "%s", ad_cell(&eres, 0, 0));
	fb_pg_result_free(&eres);

	const char *next_status = req_status[0] ? req_status : cur_status;
	int becoming_live = (strcmp(next_status, "live") == 0 && strcmp(cur_status, "live") != 0);

	const char *up[16] = {
		existing_id, title, message, kind, tone, accent,
		action_label, action_url, dismissible ? "true" : "false", auto_hide_str,
		audience, placement, target_views_pg, next_status,
		becoming_live ? "true" : "false", expires_at
	};
	hw_app_pg_result ures;
	if (fb_pg_exec(st->host,
	               "UPDATE fracital_announcements SET "
	               "title = $2, message = $3, kind = $4, tone = $5, accent = NULLIF($6, ''), "
	               "action_label = NULLIF($7, ''), action_url = NULLIF($8, ''), "
	               "dismissible = ($9 = 'true'), auto_hide_seconds = $10::int, audience = $11, "
	               "placement = $12, target_views = $13::text[], status = $14, "
	               "published_at = CASE WHEN ($15 = 'true') THEN NOW() ELSE published_at END, "
	               "taken_down_at = CASE WHEN $14 = 'ended' THEN NOW() WHEN $14 = 'live' THEN NULL ELSE taken_down_at END, "
	               "expires_at = NULLIF($16, '')::timestamptz, updated_at = NOW() "
	               "WHERE id = $1",
	               16, up, &ures) != 0) {
		fb_pg_result_free(&ures);
		fb_http_set_json(resp, 500, "{\"error\":\"Failed to update announcement\"}");
		return 1;
	}
	fb_pg_result_free(&ures);
	invalidate_announcements_cache(st->host);

	hw_app_pg_result gres;
	if (fb_pg_exec(st->host, ADMIN_ANN_SELECT " WHERE id = $1 LIMIT 1", 1, ep, &gres) == 0 && gres.row_count > 0) {
		ad_sb sb;
		ad_sb_init(&sb, 512);
		ad_sb_append(&sb, "{\"announcement\":");
		append_admin_announcement_json(&sb, &gres, 0);
		ad_sb_append_n(&sb, "}", 1);
		fb_pg_result_free(&gres);
		fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
		ad_sb_free(&sb);
		return 1;
	}
	fb_pg_result_free(&gres);
	fb_http_set_json(resp, 200, "{\"announcement\":null}");
	return 1;
}

static int handle_admin_announcement_push_or_takedown(fb_mod_state *st, const hw_app_http_req *req,
                                                      const char *id, int is_push, hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin(st->host, req, resp, &admin)) return 1;
	if (!ad_is_valid_id(id, 80)) {
		fb_http_set_json(resp, 404, "{\"error\":\"Announcement not found\"}");
		return 1;
	}
	const char *p[1] = { id };
	hw_app_pg_result res;
	const char *sql = is_push
		? "UPDATE fracital_announcements SET status = 'live', published_at = NOW(), taken_down_at = NULL, "
		  "expires_at = CASE WHEN expires_at IS NOT NULL AND expires_at <= NOW() THEN NULL ELSE expires_at END, "
		  "updated_at = NOW() WHERE id = $1 RETURNING id"
		: "UPDATE fracital_announcements SET status = 'ended', taken_down_at = NOW(), updated_at = NOW() "
		  "WHERE id = $1 RETURNING id";
	if (fb_pg_exec(st->host, sql, 1, p, &res) != 0 || res.row_count == 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 404, "{\"error\":\"Announcement not found\"}");
		return 1;
	}
	fb_pg_result_free(&res);
	invalidate_announcements_cache(st->host);

	hw_app_pg_result gres;
	if (fb_pg_exec(st->host, ADMIN_ANN_SELECT " WHERE id = $1 LIMIT 1", 1, p, &gres) == 0 && gres.row_count > 0) {
		ad_sb sb;
		ad_sb_init(&sb, 512);
		ad_sb_append(&sb, "{\"announcement\":");
		append_admin_announcement_json(&sb, &gres, 0);
		ad_sb_append_n(&sb, "}", 1);
		fb_pg_result_free(&gres);
		fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
		ad_sb_free(&sb);
		return 1;
	}
	fb_pg_result_free(&gres);
	fb_http_set_json(resp, 200, "{\"announcement\":null}");
	return 1;
}

static int handle_admin_announcements_takedown_all(fb_mod_state *st, const hw_app_http_req *req,
                                                   hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin(st->host, req, resp, &admin)) return 1;
	hw_app_pg_result res;
	int cnt = 0;
	if (fb_pg_exec(st->host,
	               "UPDATE fracital_announcements SET status = 'ended', taken_down_at = NOW(), updated_at = NOW() "
	               "WHERE status = 'live' RETURNING id",
	               0, NULL, &res) == 0) {
		cnt = (int)res.row_count;
	}
	fb_pg_result_free(&res);
	invalidate_announcements_cache(st->host);
	char out[64];
	snprintf(out, sizeof(out), "{\"ok\":true,\"count\":%d}", cnt);
	fb_http_set_json(resp, 200, out);
	return 1;
}

static int handle_admin_announcement_delete(fb_mod_state *st, const hw_app_http_req *req,
                                            const char *id, hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin(st->host, req, resp, &admin)) return 1;
	if (!ad_is_valid_id(id, 80)) {
		fb_http_set_json(resp, 404, "{\"error\":\"Announcement not found\"}");
		return 1;
	}
	const char *p[1] = { id };
	hw_app_pg_result res;
	int ok = (fb_pg_exec(st->host, "DELETE FROM fracital_announcements WHERE id = $1 RETURNING id", 1, p, &res) == 0 &&
	          res.row_count > 0);
	fb_pg_result_free(&res);
	if (ok) invalidate_announcements_cache(st->host);
	fb_http_set_json(resp, ok ? 200 : 404, ok ? "{\"ok\":true}" : "{\"error\":\"Announcement not found\"}");
	return 1;
}

/* ---- 6. Blog ---- */

static int is_valid_blog_slug(const char *s) {
	if (!s || !s[0]) return 0;
	size_t n = strlen(s);
	if (n == 0 || n > 80) return 0;
	for (size_t i = 0; i < n; i++) {
		unsigned char c = (unsigned char)s[i];
		if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-')) return 0;
	}
	return 1;
}

static int handle_admin_blog_list(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin(st->host, req, resp, &admin)) return 1;

	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "SELECT slug, title, COALESCE(published_at::text, updated_at::text), "
	               "kind, COALESCE(summary, ''), body_md, (published_at IS NOT NULL) "
	               "FROM fracital_blog_posts ORDER BY COALESCE(published_at, updated_at) DESC",
	               0, NULL, &res) != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"posts\":[]}");
		return 1;
	}

	ad_sb sb;
	ad_sb_init(&sb, 1024);
	ad_sb_append(&sb, "{\"posts\":[");
	for (size_t i = 0; i < res.row_count; i++) {
		if (i > 0) ad_sb_append_n(&sb, ",", 1);
		ad_sb_append(&sb, "{\"slug\":");
		ad_sb_append_json_str(&sb, ad_cell(&res, i, 0));
		ad_sb_append(&sb, ",\"title\":");
		ad_sb_append_json_str(&sb, ad_cell(&res, i, 1));
		ad_sb_append(&sb, ",\"date\":");
		ad_sb_append_json_str(&sb, ad_cell(&res, i, 2));
		ad_sb_append(&sb, ",\"kind\":");
		ad_sb_append_json_str(&sb, ad_cell(&res, i, 3));
		ad_sb_append(&sb, ",\"summary\":");
		ad_sb_append_json_str(&sb, ad_cell(&res, i, 4));
		ad_sb_append(&sb, ",\"source\":\"db\"");
		ad_sb_appendf(&sb, ",\"published\":%s,\"bodyMd\":", ad_parse_bool(ad_cell(&res, i, 6)) ? "true" : "false");
		ad_sb_append_json_str(&sb, ad_cell(&res, i, 5));
		ad_sb_append_n(&sb, "}", 1);
	}
	ad_sb_append(&sb, "]}");
	fb_pg_result_free(&res);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	ad_sb_free(&sb);
	return 1;
}

static int handle_admin_blog_put(fb_mod_state *st, const hw_app_http_req *req,
                                 const char *slug, hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin(st->host, req, resp, &admin)) return 1;
	if (!is_valid_blog_slug(slug)) {
		fb_http_set_json(resp, 400, "{\"error\":\"Slugs are lowercase letters, digits and dashes\"}");
		return 1;
	}

	char *body = ad_alloc_body(req, 128 * 1024U, resp);
	if (!body) return 1;
	char title[220] = { 0 };
	char kind[24] = "devlog";
	char summary[540] = { 0 };
	if (fb_json_get_string(body, "title", title, sizeof(title)) != 1) {
		free(body);
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}
	ad_trim_inplace(title);
	if (strlen(title) < 1 || strlen(title) > 200) {
		free(body);
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}
	if (fb_json_get_string(body, "kind", kind, sizeof(kind)) != 1 ||
	    (strcmp(kind, "devlog") != 0 && strcmp(kind, "terms") != 0 && strcmp(kind, "privacy") != 0)) {
		free(body);
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}
	(void)fb_json_get_string(body, "summary", summary, sizeof(summary));
	ad_trim_inplace(summary);
	char *body_md = NULL;
	size_t md_len = 0;
	if (fb_json_get_string_alloc(body, "bodyMd", &body_md, &md_len, 100004U) != 1 || !body_md || md_len > 100000U) {
		free(body_md);
		free(body);
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}
	int published = fb_json_get_bool(body, "published", 0);
	free(body);

	const char *p[7] = { slug, title, kind, summary, body_md, published ? "true" : "false", admin.id };
	hw_app_pg_result res;
	int rc = fb_pg_exec(st->host,
	                    "INSERT INTO fracital_blog_posts (slug, title, kind, summary, body_md, published_at, created_by) "
	                    "VALUES ($1, $2, $3, $4, $5, CASE WHEN ($6 = 'true') THEN NOW() ELSE NULL END, $7) "
	                    "ON CONFLICT (slug) DO UPDATE SET title = $2, kind = $3, summary = $4, body_md = $5, "
	                    "updated_at = NOW(), published_at = CASE WHEN ($6 = 'true') THEN COALESCE(fracital_blog_posts.published_at, NOW()) ELSE NULL END",
	                    7, p, &res);
	fb_pg_result_free(&res);
	free(body_md);
	if (rc != 0) {
		fb_http_set_json(resp, 500, "{\"error\":\"Failed to save post\"}");
		return 1;
	}

	const char *gp[1] = { slug };
	hw_app_pg_result gres;
	if (fb_pg_exec(st->host,
	               "SELECT slug, title, COALESCE(published_at::text, updated_at::text), "
	               "kind, COALESCE(summary, ''), body_md, (published_at IS NOT NULL) "
	               "FROM fracital_blog_posts WHERE slug = $1 LIMIT 1",
	               1, gp, &gres) == 0 && gres.row_count > 0) {
		ad_sb sb;
		ad_sb_init(&sb, 1024);
		ad_sb_append(&sb, "{\"post\":{\"slug\":");
		ad_sb_append_json_str(&sb, ad_cell(&gres, 0, 0));
		ad_sb_append(&sb, ",\"title\":");
		ad_sb_append_json_str(&sb, ad_cell(&gres, 0, 1));
		ad_sb_append(&sb, ",\"date\":");
		ad_sb_append_json_str(&sb, ad_cell(&gres, 0, 2));
		ad_sb_append(&sb, ",\"kind\":");
		ad_sb_append_json_str(&sb, ad_cell(&gres, 0, 3));
		ad_sb_append(&sb, ",\"summary\":");
		ad_sb_append_json_str(&sb, ad_cell(&gres, 0, 4));
		ad_sb_append(&sb, ",\"source\":\"db\"");
		ad_sb_appendf(&sb, ",\"published\":%s,\"bodyMd\":", ad_parse_bool(ad_cell(&gres, 0, 6)) ? "true" : "false");
		ad_sb_append_json_str(&sb, ad_cell(&gres, 0, 5));
		ad_sb_append(&sb, "}}");
		fb_pg_result_free(&gres);
		fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
		ad_sb_free(&sb);
		return 1;
	}
	fb_pg_result_free(&gres);
	fb_http_set_json(resp, 200, "{\"post\":null}");
	return 1;
}

static int handle_admin_blog_delete(fb_mod_state *st, const hw_app_http_req *req,
                                    const char *slug, hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin(st->host, req, resp, &admin)) return 1;
	if (!is_valid_blog_slug(slug)) {
		fb_http_set_json(resp, 404, "{\"error\":\"No such post\"}");
		return 1;
	}
	const char *p[1] = { slug };
	hw_app_pg_result res;
	int ok = (fb_pg_exec(st->host, "DELETE FROM fracital_blog_posts WHERE slug = $1 RETURNING slug", 1, p, &res) == 0 &&
	          res.row_count > 0);
	fb_pg_result_free(&res);
	fb_http_set_json(resp, ok ? 200 : 404, ok ? "{\"ok\":true}" : "{\"error\":\"No such post\"}");
	return 1;
}

/* ---- 7. Feedback & Comment Reports ---- */

#define ADMIN_FEEDBACK_SELECT \
	"SELECT r.id, r.user_id, r.req_type, r.category, r.title, r.body, COALESCE(r.env, ''), " \
	"r.status, r.is_public, COALESCE(r.admin_reply, ''), r.created_at::text, r.updated_at::text, " \
	"u.name, COALESCE(u.image, ''), COALESCE(um.username, ''), COALESCE(u.email, ''), " \
	"(SELECT COUNT(*) FROM fracital_feature_request_votes v WHERE v.request_id = r.id)::int, " \
	"EXISTS (SELECT 1 FROM fracital_feature_request_votes v WHERE v.request_id = r.id AND v.user_id = $1) " \
	"FROM fracital_feature_requests r " \
	"JOIN \"user\" u ON u.id = r.user_id " \
	"LEFT JOIN fracital_user_meta um ON um.user_id = r.user_id"

static void append_admin_feedback_json(ad_sb *sb, const hw_app_pg_result *res, size_t i, const char *viewer_id) {
	const char *uid = ad_cell(res, i, 1);
	int mine = (strcmp(viewer_id, uid) == 0);
	ad_sb_appendf(sb, "{\"id\":%lld,\"type\":", strtoll(ad_cell(res, i, 0), NULL, 10));
	ad_sb_append_json_str(sb, ad_cell(res, i, 2));
	ad_sb_append(sb, ",\"category\":");
	ad_sb_append_json_str(sb, ad_cell(res, i, 3));
	ad_sb_append(sb, ",\"title\":");
	ad_sb_append_json_str(sb, ad_cell(res, i, 4));
	ad_sb_append(sb, ",\"body\":");
	ad_sb_append_json_str(sb, ad_cell(res, i, 5));
	ad_sb_append(sb, ",\"status\":");
	ad_sb_append_json_str(sb, ad_cell(res, i, 7));
	ad_sb_appendf(sb, ",\"isPublic\":%s,\"adminReply\":", ad_parse_bool(ad_cell(res, i, 8)) ? "true" : "false");
	ad_sb_append_json_str(sb, ad_cell(res, i, 9));
	ad_sb_appendf(sb, ",\"votes\":%d,\"voted\":%s,\"mine\":%s,\"canDelete\":true,\"createdAt\":",
	              atoi(ad_cell(res, i, 16)),
	              ad_parse_bool(ad_cell(res, i, 17)) ? "true" : "false",
	              mine ? "true" : "false");
	ad_sb_append_json_str(sb, ad_cell(res, i, 10));
	ad_sb_append(sb, ",\"updatedAt\":");
	ad_sb_append_json_str(sb, ad_cell(res, i, 11));
	ad_sb_append(sb, ",\"author\":{\"id\":");
	ad_sb_append_json_str(sb, uid);
	ad_sb_append(sb, ",\"name\":");
	ad_sb_append_json_str(sb, ad_cell(res, i, 12));
	ad_sb_append(sb, ",\"username\":");
	ad_sb_append_json_str_or_null(sb, ad_cell(res, i, 14));
	ad_sb_append(sb, ",\"image\":");
	ad_sb_append_json_str_or_null(sb, ad_cell(res, i, 13));
	ad_sb_append(sb, ",\"email\":");
	ad_sb_append_json_str_or_null(sb, ad_cell(res, i, 15));
	ad_sb_append(sb, "},\"env\":");
	ad_sb_append_json_str_or_null(sb, ad_cell(res, i, 6));
	ad_sb_append_n(sb, "}", 1);
}

static int handle_admin_feedback_list(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin(st->host, req, resp, &admin)) return 1;

	const char *p[1] = { admin.id };
	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               ADMIN_FEEDBACK_SELECT
	               " ORDER BY CASE WHEN r.status = 'new' THEN 0 ELSE 1 END, r.created_at DESC LIMIT 300",
	               1, p, &res) != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"requests\":[]}");
		return 1;
	}

	ad_sb sb;
	ad_sb_init(&sb, 1024);
	ad_sb_append(&sb, "{\"requests\":[");
	for (size_t i = 0; i < res.row_count; i++) {
		if (i > 0) ad_sb_append_n(&sb, ",", 1);
		append_admin_feedback_json(&sb, &res, i, admin.id);
	}
	ad_sb_append(&sb, "]}");
	fb_pg_result_free(&res);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	ad_sb_free(&sb);
	return 1;
}

static int handle_admin_feedback_patch(fb_mod_state *st, const hw_app_http_req *req,
                                       const char *id, hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin(st->host, req, resp, &admin)) return 1;
	if (!ad_is_digits(id)) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request id\"}");
		return 1;
	}

	char *body = ad_alloc_body(req, 8192U, resp);
	if (!body) return 1;

	const char *ep[2] = { admin.id, id };
	hw_app_pg_result eres;
	if (fb_pg_exec(st->host, ADMIN_FEEDBACK_SELECT " WHERE r.id = $2::int LIMIT 1",
	               2, ep, &eres) != 0 || eres.row_count == 0) {
		fb_pg_result_free(&eres);
		free(body);
		fb_http_set_json(resp, 404, "{\"error\":\"Request not found\"}");
		return 1;
	}

	char next_type[32], next_cat[32], next_status[32];
	snprintf(next_type, sizeof(next_type), "%s", ad_cell(&eres, 0, 2));
	snprintf(next_cat, sizeof(next_cat), "%s", ad_cell(&eres, 0, 3));
	snprintf(next_status, sizeof(next_status), "%s", ad_cell(&eres, 0, 7));
	int next_pub = ad_parse_bool(ad_cell(&eres, 0, 8));
	char next_reply[2100];
	snprintf(next_reply, sizeof(next_reply), "%s", ad_cell(&eres, 0, 9));
	fb_pg_result_free(&eres);

	const char *vs = NULL, *ve = NULL;
	if (fb_json_find_field(body, "status", &vs, &ve) == 1) {
		(void)fb_json_get_string(body, "status", next_status, sizeof(next_status));
	}
	if (fb_json_find_field(body, "isPublic", &vs, &ve) == 1) {
		next_pub = fb_json_get_bool(body, "isPublic", next_pub);
	}
	if (fb_json_find_field(body, "adminReply", &vs, &ve) == 1) {
		if (fb_json_get_string(body, "adminReply", next_reply, sizeof(next_reply)) != 1) {
			next_reply[0] = '\0';
		} else {
			ad_trim_inplace(next_reply);
		}
	}
	if (fb_json_find_field(body, "type", &vs, &ve) == 1) {
		(void)fb_json_get_string(body, "type", next_type, sizeof(next_type));
	}
	if (fb_json_find_field(body, "category", &vs, &ve) == 1) {
		(void)fb_json_get_string(body, "category", next_cat, sizeof(next_cat));
	}
	free(body);

	const char *up[6] = { id, next_status, next_pub ? "true" : "false", next_reply, next_type, next_cat };
	hw_app_pg_result ures;
	if (fb_pg_exec(st->host,
	               "UPDATE fracital_feature_requests "
	               "SET status = $2, is_public = ($3 = 'true'), admin_reply = NULLIF($4, ''), "
	               "req_type = $5, category = $6, updated_at = NOW() WHERE id = $1::int",
	               6, up, &ures) != 0) {
		fb_pg_result_free(&ures);
		fb_http_set_json(resp, 500, "{\"error\":\"Failed to update feedback\"}");
		return 1;
	}
	fb_pg_result_free(&ures);

	hw_app_pg_result gres;
	if (fb_pg_exec(st->host, ADMIN_FEEDBACK_SELECT " WHERE r.id = $2::int LIMIT 1",
	               2, ep, &gres) == 0 && gres.row_count > 0) {
		ad_sb sb;
		ad_sb_init(&sb, 512);
		ad_sb_append(&sb, "{\"request\":");
		append_admin_feedback_json(&sb, &gres, 0, admin.id);
		ad_sb_append_n(&sb, "}", 1);
		fb_pg_result_free(&gres);
		fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
		ad_sb_free(&sb);
		return 1;
	}
	fb_pg_result_free(&gres);
	fb_http_set_json(resp, 200, "{\"request\":null}");
	return 1;
}

static int handle_admin_feedback_delete(fb_mod_state *st, const hw_app_http_req *req,
                                        const char *id, hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin(st->host, req, resp, &admin)) return 1;
	if (!ad_is_digits(id)) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request id\"}");
		return 1;
	}
	const char *p[1] = { id };
	hw_app_pg_result res;
	int ok = (fb_pg_exec(st->host, "DELETE FROM fracital_feature_requests WHERE id = $1::int RETURNING id", 1, p, &res) == 0 &&
	          res.row_count > 0);
	fb_pg_result_free(&res);
	fb_http_set_json(resp, ok ? 200 : 404, ok ? "{\"ok\":true}" : "{\"error\":\"Request not found\"}");
	return 1;
}

static int handle_admin_comment_reports_list(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin(st->host, req, resp, &admin)) return 1;

	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "SELECT c.id, c.body, c.created_at::text, COALESCE(c.edited_at::text, ''), "
	               "c.user_id, u.name, COALESCE(u.image, ''), COALESCE(um.username, ''), "
	               "c.kind, c.target, COUNT(r.*)::int, "
	               "COALESCE(array_to_json(array_remove(array_agg(r.reason), NULL))::text, '[]'), "
	               "MAX(r.created_at)::text "
	               "FROM fracital_comment_reports r "
	               "JOIN fracital_comments c ON c.id = r.comment_id "
	               "JOIN \"user\" u ON u.id = c.user_id "
	               "LEFT JOIN fracital_user_meta um ON um.user_id = c.user_id "
	               "GROUP BY c.id, u.name, u.image, um.username "
	               "ORDER BY COUNT(r.*) DESC, MAX(r.created_at) DESC LIMIT 100",
	               0, NULL, &res) != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"reports\":[]}");
		return 1;
	}

	ad_sb sb;
	ad_sb_init(&sb, 1024);
	ad_sb_append(&sb, "{\"reports\":[");
	for (size_t i = 0; i < res.row_count; i++) {
		if (i > 0) ad_sb_append_n(&sb, ",", 1);
		const char *reasons = ad_cell(&res, i, 11);
		if (reasons[0] != '[') reasons = "[]";
		ad_sb_appendf(&sb, "{\"id\":%lld,\"body\":", strtoll(ad_cell(&res, i, 0), NULL, 10));
		ad_sb_append_json_str(&sb, ad_cell(&res, i, 1));
		ad_sb_append(&sb, ",\"at\":");
		ad_sb_append_json_str(&sb, ad_cell(&res, i, 2));
		ad_sb_append(&sb, ",\"editedAt\":");
		ad_sb_append_json_str_or_null(&sb, ad_cell(&res, i, 3));
		ad_sb_append(&sb, ",\"user\":{\"id\":");
		ad_sb_append_json_str(&sb, ad_cell(&res, i, 4));
		ad_sb_append(&sb, ",\"name\":");
		ad_sb_append_json_str(&sb, ad_cell(&res, i, 5));
		ad_sb_append(&sb, ",\"image\":");
		ad_sb_append_json_str_or_null(&sb, ad_cell(&res, i, 6));
		ad_sb_append(&sb, ",\"username\":");
		ad_sb_append_json_str_or_null(&sb, ad_cell(&res, i, 7));
		ad_sb_append(&sb, "},\"mine\":false,\"canDelete\":true,\"likes\":0,\"liked\":false,"
		              "\"byArtist\":false,\"followed\":false,\"kind\":");
		ad_sb_append_json_str(&sb, ad_cell(&res, i, 8));
		ad_sb_append(&sb, ",\"target\":");
		ad_sb_append_json_str(&sb, ad_cell(&res, i, 9));
		ad_sb_appendf(&sb, ",\"reports\":%d,\"reasons\":%s,\"lastReport\":",
		              atoi(ad_cell(&res, i, 10)), reasons);
		ad_sb_append_json_str(&sb, ad_cell(&res, i, 12));
		ad_sb_append_n(&sb, "}", 1);
	}
	ad_sb_append(&sb, "]}");
	fb_pg_result_free(&res);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	ad_sb_free(&sb);
	return 1;
}

static int handle_admin_comment_report_action(fb_mod_state *st, const hw_app_http_req *req,
                                              const char *comment_id, hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin(st->host, req, resp, &admin)) return 1;
	if (!ad_is_digits(comment_id)) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid comment id\"}");
		return 1;
	}
	int remove_comment = 0;
	if (strcasecmp(req->method, "POST") == 0 && req->body && req->body_len > 0) {
		char *body = ad_alloc_body(req, 1024U, resp);
		if (!body) return 1;
		char act[24] = { 0 };
		if (fb_json_get_string(body, "action", act, sizeof(act)) == 1 && strcmp(act, "remove") == 0) {
			remove_comment = 1;
		}
		free(body);
	}

	const char *p[1] = { comment_id };
	hw_app_pg_result res;
	if (remove_comment) {
		(void)fb_pg_exec(st->host, "DELETE FROM fracital_comments WHERE id = $1::int", 1, p, &res);
		fb_pg_result_free(&res);
	}
	(void)fb_pg_exec(st->host, "DELETE FROM fracital_comment_reports WHERE comment_id = $1::int", 1, p, &res);
	fb_pg_result_free(&res);
	fb_http_set_json(resp, 200, "{\"ok\":true}");
	return 1;
}

/* ---- 8. Promos ---- */

#define ADMIN_PROMO_SELECT \
	"SELECT p.id, p.title, p.subtitle, p.accent, p.mode, " \
	"CASE WHEN p.filled OR (p.ends_at IS NOT NULL AND p.ends_at <= NOW()) THEN 'ended' " \
	"WHEN p.status = 'scheduled' AND p.starts_at IS NOT NULL AND p.starts_at <= NOW() THEN 'running' " \
	"WHEN p.status = 'running' OR p.active THEN 'running' " \
	"WHEN p.status IN ('scheduled', 'ended') THEN p.status ELSE 'draft' END, " \
	"p.filled, COALESCE(p.starts_at::text, ''), COALESCE(p.ends_at::text, ''), p.slots, " \
	"p.unlimited_slots, p.match_logic, COALESCE(p.triggers::text, '[]'), p.reward_type, " \
	"p.reward_days, COALESCE(p.badge_title, ''), COALESCE(p.badge_color, ''), " \
	"COALESCE(p.custom_title, ''), COALESCE(p.custom_instructions, ''), p.show_on_home, " \
	"COALESCE(p.created_at::text, ''), COALESCE(p.updated_at::text, ''), " \
	"(SELECT COUNT(*) FROM fracital_promo_entries e WHERE e.promo_id = p.id)::int, " \
	"(SELECT COUNT(*) FROM fracital_promo_winners w WHERE w.promo_id = p.id)::int, " \
	"(SELECT COUNT(*) FROM fracital_promo_winners w WHERE w.promo_id = p.id AND NOT w.fulfilled)::int " \
	"FROM fracital_promos p"

static void append_admin_promo_json(ad_sb *sb, const hw_app_pg_result *res, size_t i) {
	const char *mode = ad_cell(res, i, 4);
	if (strcmp(mode, "raffle") != 0 && strcmp(mode, "instant") != 0) mode = "instant";
	const char *eff_status = ad_cell(res, i, 5);
	int is_active = (strcmp(eff_status, "running") == 0);
	int unlimited = (strcmp(mode, "raffle") == 0) ? 0 : ad_parse_bool(ad_cell(res, i, 10));
	const char *ml = (strcmp(ad_cell(res, i, 11), "any") == 0) ? "any" : "all";
	const char *trigs = ad_cell(res, i, 12);
	if (trigs[0] != '[') trigs = "[]";

	ad_sb_append(sb, "{\"id\":");
	ad_sb_append_json_str(sb, ad_cell(res, i, 0));
	ad_sb_append(sb, ",\"title\":");
	ad_sb_append_json_str(sb, ad_cell(res, i, 1)[0] ? ad_cell(res, i, 1) : "Streak promo");
	ad_sb_append(sb, ",\"subtitle\":");
	ad_sb_append_json_str(sb, ad_cell(res, i, 2));
	ad_sb_append(sb, ",\"accent\":");
	ad_sb_append_json_str(sb, ad_cell(res, i, 3)[0] ? ad_cell(res, i, 3) : "#fb74fe");
	ad_sb_append(sb, ",\"mode\":");
	ad_sb_append_json_str(sb, mode);
	ad_sb_append(sb, ",\"status\":");
	ad_sb_append_json_str(sb, eff_status);
	ad_sb_appendf(sb, ",\"active\":%s,\"filled\":%s,\"startsAt\":",
	              is_active ? "true" : "false",
	              ad_parse_bool(ad_cell(res, i, 6)) ? "true" : "false");
	ad_sb_append_json_str_or_null(sb, ad_cell(res, i, 7));
	ad_sb_append(sb, ",\"endsAt\":");
	ad_sb_append_json_str_or_null(sb, ad_cell(res, i, 8));
	ad_sb_appendf(sb, ",\"slots\":%d,\"unlimitedSlots\":%s,\"matchLogic\":\"%s\",\"triggers\":%s,\"rewardType\":",
	              atoi(ad_cell(res, i, 9)),
	              unlimited ? "true" : "false",
	              ml, trigs);
	ad_sb_append_json_str(sb, ad_cell(res, i, 13)[0] ? ad_cell(res, i, 13) : "premium");
	ad_sb_appendf(sb, ",\"rewardDays\":%d,\"badgeTitle\":", atoi(ad_cell(res, i, 14)));
	ad_sb_append_json_str_or_null(sb, ad_cell(res, i, 15));
	ad_sb_append(sb, ",\"badgeColor\":");
	ad_sb_append_json_str_or_null(sb, ad_cell(res, i, 16));
	ad_sb_append(sb, ",\"customTitle\":");
	ad_sb_append_json_str_or_null(sb, ad_cell(res, i, 17));
	ad_sb_append(sb, ",\"customInstructions\":");
	ad_sb_append_json_str_or_null(sb, ad_cell(res, i, 18));
	ad_sb_appendf(sb, ",\"showOnHome\":%s,\"entryCount\":%d,\"winnerCount\":%d,\"pendingFulfillment\":%d,\"createdAt\":",
	              ad_parse_bool(ad_cell(res, i, 19)) ? "true" : "false",
	              atoi(ad_cell(res, i, 22)),
	              atoi(ad_cell(res, i, 23)),
	              atoi(ad_cell(res, i, 24)));
	ad_sb_append_json_str(sb, ad_cell(res, i, 20));
	ad_sb_append(sb, ",\"updatedAt\":");
	ad_sb_append_json_str(sb, ad_cell(res, i, 21));
	ad_sb_append_n(sb, "}", 1);
}

static int handle_admin_promos_list(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin(st->host, req, resp, &admin)) return 1;

	hw_app_pg_result pres;
	int h_p = (fb_pg_exec(st->host,
	                      ADMIN_PROMO_SELECT
	                      " ORDER BY CASE WHEN p.status = 'running' OR p.active THEN 0 "
	                      "WHEN p.status = 'scheduled' THEN 1 WHEN p.status = 'draft' THEN 2 ELSE 3 END, "
	                      "p.created_at DESC",
	                      0, NULL, &pres) == 0);

	hw_app_pg_result wres;
	int h_w = (fb_pg_exec(st->host,
	                      "SELECT w.promo_id, w.user_id, w.rank, w.won_at::text, w.fulfilled, "
	                      "COALESCE(w.fulfilled_at::text, ''), COALESCE(w.fulfillment_note, ''), "
	                      "COALESCE(w.claim_contact, ''), COALESCE(w.progress_summary, ''), "
	                      "u.name, u.email, COALESCE(um.username, ''), COALESCE(um.premium_until::text, ''), "
	                      "COALESCE(s.current, 0) "
	                      "FROM fracital_promo_winners w "
	                      "JOIN \"user\" u ON u.id = w.user_id "
	                      "LEFT JOIN fracital_user_meta um ON um.user_id = w.user_id "
	                      "LEFT JOIN fracital_streaks s ON s.user_id = w.user_id "
	                      "ORDER BY w.won_at DESC, w.rank ASC LIMIT 500",
	                      0, NULL, &wres) == 0);

	hw_app_pg_result eres;
	int h_e = (fb_pg_exec(st->host,
	                      "SELECT e.promo_id, e.user_id, e.entered_at::text, COALESCE(e.progress_summary, ''), "
	                      "EXISTS(SELECT 1 FROM fracital_promo_winners w WHERE w.promo_id = e.promo_id AND w.user_id = e.user_id), "
	                      "u.name, u.email, COALESCE(um.username, ''), COALESCE(s.current, 0) "
	                      "FROM fracital_promo_entries e "
	                      "JOIN \"user\" u ON u.id = e.user_id "
	                      "LEFT JOIN fracital_user_meta um ON um.user_id = e.user_id "
	                      "LEFT JOIN fracital_streaks s ON s.user_id = e.user_id "
	                      "ORDER BY e.entered_at DESC LIMIT 1000",
	                      0, NULL, &eres) == 0);

	ad_sb sb;
	ad_sb_init(&sb, 2048);
	ad_sb_append(&sb, "{\"promos\":[");
	if (h_p) {
		for (size_t i = 0; i < pres.row_count; i++) {
			if (i > 0) ad_sb_append_n(&sb, ",", 1);
			append_admin_promo_json(&sb, &pres, i);
		}
	}
	ad_sb_append(&sb, "],\"winners\":[");
	if (h_w) {
		for (size_t i = 0; i < wres.row_count; i++) {
			if (i > 0) ad_sb_append_n(&sb, ",", 1);
			ad_sb_append(&sb, "{\"promoId\":");
			ad_sb_append_json_str(&sb, ad_cell(&wres, i, 0));
			ad_sb_append(&sb, ",\"userId\":");
			ad_sb_append_json_str(&sb, ad_cell(&wres, i, 1));
			ad_sb_appendf(&sb, ",\"rank\":%d,\"wonAt\":", atoi(ad_cell(&wres, i, 2)));
			ad_sb_append_json_str(&sb, ad_cell(&wres, i, 3));
			ad_sb_append(&sb, ",\"name\":");
			ad_sb_append_json_str(&sb, ad_cell(&wres, i, 9));
			ad_sb_append(&sb, ",\"email\":");
			ad_sb_append_json_str(&sb, ad_cell(&wres, i, 10));
			ad_sb_append(&sb, ",\"username\":");
			ad_sb_append_json_str_or_null(&sb, ad_cell(&wres, i, 11));
			ad_sb_append(&sb, ",\"premiumUntil\":");
			ad_sb_append_json_str_or_null(&sb, ad_cell(&wres, i, 12));
			ad_sb_appendf(&sb, ",\"streak\":%d,\"fulfilled\":%s,\"fulfilledAt\":",
			              atoi(ad_cell(&wres, i, 13)),
			              ad_parse_bool(ad_cell(&wres, i, 4)) ? "true" : "false");
			ad_sb_append_json_str_or_null(&sb, ad_cell(&wres, i, 5));
			ad_sb_append(&sb, ",\"fulfillmentNote\":");
			ad_sb_append_json_str_or_null(&sb, ad_cell(&wres, i, 6));
			ad_sb_append(&sb, ",\"claimContact\":");
			ad_sb_append_json_str_or_null(&sb, ad_cell(&wres, i, 7));
			ad_sb_append(&sb, ",\"progressSummary\":");
			ad_sb_append_json_str_or_null(&sb, ad_cell(&wres, i, 8));
			ad_sb_append_n(&sb, "}", 1);
		}
	}
	ad_sb_append(&sb, "],\"entries\":[");
	if (h_e) {
		for (size_t i = 0; i < eres.row_count; i++) {
			if (i > 0) ad_sb_append_n(&sb, ",", 1);
			ad_sb_append(&sb, "{\"promoId\":");
			ad_sb_append_json_str(&sb, ad_cell(&eres, i, 0));
			ad_sb_append(&sb, ",\"userId\":");
			ad_sb_append_json_str(&sb, ad_cell(&eres, i, 1));
			ad_sb_append(&sb, ",\"enteredAt\":");
			ad_sb_append_json_str(&sb, ad_cell(&eres, i, 2));
			ad_sb_append(&sb, ",\"name\":");
			ad_sb_append_json_str(&sb, ad_cell(&eres, i, 5));
			ad_sb_append(&sb, ",\"email\":");
			ad_sb_append_json_str(&sb, ad_cell(&eres, i, 6));
			ad_sb_append(&sb, ",\"username\":");
			ad_sb_append_json_str_or_null(&sb, ad_cell(&eres, i, 7));
			ad_sb_appendf(&sb, ",\"streak\":%d,\"progressSummary\":", atoi(ad_cell(&eres, i, 8)));
			ad_sb_append_json_str_or_null(&sb, ad_cell(&eres, i, 3));
			ad_sb_appendf(&sb, ",\"won\":%s}", ad_parse_bool(ad_cell(&eres, i, 4)) ? "true" : "false");
		}
	}
	ad_sb_append(&sb, "]}");

	fb_pg_result_free(&pres);
	fb_pg_result_free(&wres);
	fb_pg_result_free(&eres);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	ad_sb_free(&sb);
	return 1;
}

static int handle_admin_promo_upsert(fb_mod_state *st, const hw_app_http_req *req,
                                     const char *existing_id, hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin(st->host, req, resp, &admin)) return 1;

	char *body = ad_alloc_body(req, 32768U, resp);
	if (!body) return 1;

	char title[140] = { 0 };
	if (fb_json_get_string(body, "title", title, sizeof(title)) != 1) {
		free(body);
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid promo settings\"}");
		return 1;
	}
	ad_trim_inplace(title);
	if (strlen(title) < 1 || strlen(title) > 120) {
		free(body);
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid promo settings\"}");
		return 1;
	}

	char subtitle[300] = { 0 };
	(void)fb_json_get_string(body, "subtitle", subtitle, sizeof(subtitle));
	ad_trim_inplace(subtitle);

	char accent_raw[32] = "#fb74fe", accent[8] = "#fb74fe";
	if (fb_json_get_string(body, "accent", accent_raw, sizeof(accent_raw)) == 1 && accent_raw[0]) {
		if (!ad_is_hex6(accent_raw, accent)) {
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Invalid promo settings\"}");
			return 1;
		}
	}

	char mode[16] = "instant";
	(void)fb_json_get_string(body, "mode", mode, sizeof(mode));
	if (strcmp(mode, "raffle") != 0) snprintf(mode, sizeof(mode), "instant");

	char req_status[24] = { 0 };
	(void)fb_json_get_string(body, "status", req_status, sizeof(req_status));
	char starts_at[64] = { 0 };
	(void)fb_json_get_string(body, "startsAt", starts_at, sizeof(starts_at));
	char ends_at[64] = { 0 };
	(void)fb_json_get_string(body, "endsAt", ends_at, sizeof(ends_at));

	int64_t slots = 10, reward_days = 7, days = 7;
	(void)fb_json_get_int64(body, "slots", &slots);
	(void)fb_json_get_int64(body, "rewardDays", &reward_days);
	if (slots < 1) slots = 1;
	if (reward_days < 1) reward_days = 1;

	int unlimited = (strcmp(mode, "raffle") == 0) ? 0 : fb_json_get_bool(body, "unlimitedSlots", 0);
	char match_logic[8] = "all";
	if (fb_json_get_string(body, "matchLogic", match_logic, sizeof(match_logic)) == 1 &&
	    strcmp(match_logic, "any") != 0) {
		snprintf(match_logic, sizeof(match_logic), "all");
	}

	char *triggers_raw = NULL;
	size_t tlen = 0;
	if (fb_json_get_raw_alloc(body, "triggers", &triggers_raw, &tlen, 8192) != 1 ||
	    !triggers_raw || triggers_raw[0] != '[') {
		free(triggers_raw);
		free(body);
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid promo settings\"}");
		return 1;
	}

	char reward_type[24] = "premium";
	(void)fb_json_get_string(body, "rewardType", reward_type, sizeof(reward_type));
	char badge_title[80] = { 0 }, badge_color[32] = { 0 };
	(void)fb_json_get_string(body, "badgeTitle", badge_title, sizeof(badge_title));
	(void)fb_json_get_string(body, "badgeColor", badge_color, sizeof(badge_color));
	char custom_title[120] = { 0 }, custom_inst[512] = { 0 };
	(void)fb_json_get_string(body, "customTitle", custom_title, sizeof(custom_title));
	(void)fb_json_get_string(body, "customInstructions", custom_inst, sizeof(custom_inst));
	int show_on_home = fb_json_get_bool(body, "showOnHome", 1);
	free(body);

	char slots_str[24], days_str[24], rdays_str[24];
	snprintf(slots_str, sizeof(slots_str), "%lld", (long long)slots);
	snprintf(days_str, sizeof(days_str), "%lld", (long long)days);
	snprintf(rdays_str, sizeof(rdays_str), "%lld", (long long)reward_days);

	if (!existing_id) {
		const char *status = req_status[0] ? req_status : "draft";
		int active = (strcmp(status, "running") == 0);
		char id[64];
		make_slug_id(title, "promo", id, sizeof(id));

		const char *p[21] = {
			id, title, subtitle, accent, mode, status, active ? "true" : "false",
			starts_at, ends_at, slots_str, days_str, rdays_str,
			unlimited ? "true" : "false", match_logic, triggers_raw, reward_type,
			badge_title, badge_color, custom_title, custom_inst,
			show_on_home ? "true" : "false"
		};
		hw_app_pg_result res;
		int rc = fb_pg_exec(st->host,
		                    "INSERT INTO fracital_promos (id, title, subtitle, accent, mode, status, active, filled, "
		                    "starts_at, ends_at, slots, days, reward_days, unlimited_slots, match_logic, triggers, "
		                    "reward_type, badge_title, badge_color, custom_title, custom_instructions, show_on_home) "
		                    "VALUES ($1, $2, $3, $4, $5, $6, ($7 = 'true'), false, "
		                    "COALESCE(NULLIF($8, '')::timestamptz, CASE WHEN ($7 = 'true') THEN NOW() ELSE NULL END), "
		                    "NULLIF($9, '')::timestamptz, $10::int, $11::int, $12::int, ($13 = 'true'), $14, $15::jsonb, "
		                    "$16, NULLIF($17, ''), NULLIF($18, ''), NULLIF($19, ''), NULLIF($20, ''), ($21 = 'true'))",
		                    21, p, &res);
		fb_pg_result_free(&res);
		free(triggers_raw);
		if (rc != 0) {
			fb_http_set_json(resp, 500, "{\"error\":\"Failed to create promo\"}");
			return 1;
		}
		const char *gp[1] = { id };
		hw_app_pg_result gres;
		if (fb_pg_exec(st->host, ADMIN_PROMO_SELECT " WHERE p.id = $1 LIMIT 1", 1, gp, &gres) == 0 && gres.row_count > 0) {
			ad_sb sb;
			ad_sb_init(&sb, 512);
			ad_sb_append(&sb, "{\"promo\":");
			append_admin_promo_json(&sb, &gres, 0);
			ad_sb_append_n(&sb, "}", 1);
			fb_pg_result_free(&gres);
			fb_http_set_json(resp, sb.oom ? 500 : 201, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
			ad_sb_free(&sb);
			return 1;
		}
		fb_pg_result_free(&gres);
		fb_http_set_json(resp, 201, "{\"promo\":null}");
		return 1;
	}

	if (!ad_is_valid_id(existing_id, 80)) {
		free(triggers_raw);
		fb_http_set_json(resp, 404, "{\"error\":\"Promo not found\"}");
		return 1;
	}
	const char *p[21] = {
		existing_id, title, subtitle, accent, mode, req_status,
		(strcmp(req_status, "running") == 0) ? "true" : "false",
		starts_at, ends_at, slots_str, days_str, rdays_str,
		unlimited ? "true" : "false", match_logic, triggers_raw, reward_type,
		badge_title, badge_color, custom_title, custom_inst,
		show_on_home ? "true" : "false"
	};
	hw_app_pg_result ures;
	int urc = fb_pg_exec(st->host,
	                     "UPDATE fracital_promos SET "
	                     "title = $2, subtitle = $3, accent = $4, mode = $5, "
	                     "status = COALESCE(NULLIF($6, ''), status), "
	                     "active = CASE WHEN NULLIF($6, '') IS NOT NULL THEN ($7 = 'true') ELSE active END, "
	                     "starts_at = COALESCE(NULLIF($8, '')::timestamptz, CASE WHEN ($7 = 'true') AND starts_at IS NULL THEN NOW() ELSE starts_at END), "
	                     "ends_at = NULLIF($9, '')::timestamptz, slots = $10::int, days = $11::int, reward_days = $12::int, "
	                     "unlimited_slots = ($13 = 'true'), match_logic = $14, triggers = $15::jsonb, reward_type = $16, "
	                     "badge_title = NULLIF($17, ''), badge_color = NULLIF($18, ''), "
	                     "custom_title = NULLIF($19, ''), custom_instructions = NULLIF($20, ''), show_on_home = ($21 = 'true'), "
	                     "filled = CASE WHEN $6 = 'running' THEN false ELSE filled END, updated_at = NOW() "
	                     "WHERE id = $1 RETURNING id",
	                     21, p, &ures);
	int found = (urc == 0 && ures.row_count > 0);
	fb_pg_result_free(&ures);
	free(triggers_raw);
	if (!found) {
		fb_http_set_json(resp, 404, "{\"error\":\"Promo not found\"}");
		return 1;
	}

	const char *gp[1] = { existing_id };
	hw_app_pg_result gres;
	if (fb_pg_exec(st->host, ADMIN_PROMO_SELECT " WHERE p.id = $1 LIMIT 1", 1, gp, &gres) == 0 && gres.row_count > 0) {
		ad_sb sb;
		ad_sb_init(&sb, 512);
		ad_sb_append(&sb, "{\"promo\":");
		append_admin_promo_json(&sb, &gres, 0);
		ad_sb_append_n(&sb, "}", 1);
		fb_pg_result_free(&gres);
		fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
		ad_sb_free(&sb);
		return 1;
	}
	fb_pg_result_free(&gres);
	fb_http_set_json(resp, 200, "{\"promo\":null}");
	return 1;
}

static int handle_admin_promo_draw(fb_mod_state *st, const hw_app_http_req *req,
                                   const char *promo_id, hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin(st->host, req, resp, &admin)) return 1;
	if (!ad_is_valid_id(promo_id, 80)) {
		fb_http_set_json(resp, 404, "{\"error\":\"Promo not found\"}");
		return 1;
	}

	int64_t req_count = 0;
	int has_close = 0, close_promo = 0;
	if (req->body && req->body_len > 0) {
		char *body = ad_alloc_body(req, 2048U, resp);
		if (!body) return 1;
		(void)fb_json_get_int64(body, "count", &req_count);
		const char *vs = NULL, *ve = NULL;
		if (fb_json_find_field(body, "closePromo", &vs, &ve) == 1) {
			has_close = 1;
			close_promo = fb_json_get_bool(body, "closePromo", 0);
		}
		free(body);
	}

	const char *pp[1] = { promo_id };
	hw_app_pg_result pres;
	if (fb_pg_exec(st->host,
	               "SELECT mode, slots, reward_type, reward_days, COALESCE(badge_title, ''), "
	               "COALESCE(badge_color, '#38bdf8') FROM fracital_promos WHERE id = $1 LIMIT 1",
	               1, pp, &pres) != 0 || pres.row_count == 0) {
		fb_pg_result_free(&pres);
		fb_http_set_json(resp, 404, "{\"error\":\"Promo not found\"}");
		return 1;
	}
	char mode[24], rtype[24], btitle[120], bcolor[24];
	snprintf(mode, sizeof(mode), "%s", ad_cell(&pres, 0, 0));
	int slots = atoi(ad_cell(&pres, 0, 1));
	snprintf(rtype, sizeof(rtype), "%s", ad_cell(&pres, 0, 2));
	int reward_days = atoi(ad_cell(&pres, 0, 3));
	snprintf(btitle, sizeof(btitle), "%s", ad_cell(&pres, 0, 4));
	snprintf(bcolor, sizeof(bcolor), "%s", ad_cell(&pres, 0, 5)[0] ? ad_cell(&pres, 0, 5) : "#38bdf8");
	fb_pg_result_free(&pres);

	if (strcmp(mode, "raffle") != 0) {
		fb_http_set_json(resp, 400, "{\"error\":\"Only giveaway/raffle promos can draw winners\"}");
		return 1;
	}

	hw_app_pg_result wres;
	int taken = 0;
	if (fb_pg_exec(st->host, "SELECT COUNT(*)::int FROM fracital_promo_winners WHERE promo_id = $1",
	               1, pp, &wres) == 0 && wres.row_count > 0) {
		taken = atoi(ad_cell(&wres, 0, 0));
	}
	fb_pg_result_free(&wres);

	int remaining = slots - taken;
	if (remaining <= 0) {
		fb_http_set_json(resp, 409,
		                 "{\"error\":\"All winner slots are already filled. Increase winners or revoke one first.\"}");
		return 1;
	}

	hw_app_pg_result eres;
	if (fb_pg_exec(st->host,
	               "SELECT e.user_id, COALESCE(e.progress_summary, '') "
	               "FROM fracital_promo_entries e "
	               "LEFT JOIN fracital_promo_winners w ON w.promo_id = e.promo_id AND w.user_id = e.user_id "
	               "LEFT JOIN fracital_user_meta um ON um.user_id = e.user_id "
	               "WHERE e.promo_id = $1 AND w.user_id IS NULL AND um.banned_at IS NULL "
	               "ORDER BY RANDOM()",
	               1, pp, &eres) != 0 || eres.row_count == 0) {
		fb_pg_result_free(&eres);
		fb_http_set_json(resp, 409, "{\"error\":\"No eligible entrants left to draw from\"}");
		return 1;
	}

	int to_draw = (req_count > 0 && req_count < remaining) ? (int)req_count : remaining;
	if ((size_t)to_draw > eres.row_count) to_draw = (int)eres.row_count;

	int fulfilled = (strcmp(rtype, "custom") != 0);
	ad_sb sb;
	ad_sb_init(&sb, 256);
	ad_sb_appendf(&sb, "{\"ok\":true,\"drawn\":%d,\"winnerUserIds\":[", to_draw);

	for (int i = 0; i < to_draw; i++) {
		const char *uid = ad_cell(&eres, (size_t)i, 0);
		const char *ps = ad_cell(&eres, (size_t)i, 1);
		char rank_str[16];
		snprintf(rank_str, sizeof(rank_str), "%d", taken + i + 1);
		if (i > 0) ad_sb_append_n(&sb, ",", 1);
		ad_sb_append_json_str(&sb, uid);

		const char *wp[5] = { promo_id, uid, rank_str, fulfilled ? "true" : "false", ps };
		hw_app_pg_result ires;
		(void)fb_pg_exec(st->host,
		                 "INSERT INTO fracital_promo_winners (promo_id, user_id, rank, won_at, fulfilled, fulfilled_at, progress_summary) "
		                 "VALUES ($1, $2, $3::int, NOW(), ($4 = 'true'), CASE WHEN ($4 = 'true') THEN NOW() ELSE NULL END, NULLIF($5, '')) "
		                 "ON CONFLICT (promo_id, user_id) DO NOTHING",
		                 5, wp, &ires);
		fb_pg_result_free(&ires);

		if (strcmp(rtype, "badge") == 0) {
			const char *bp[4] = { uid, promo_id, btitle[0] ? btitle : "Winner", bcolor };
			(void)fb_pg_exec(st->host,
			                 "INSERT INTO fracital_user_badges (user_id, promo_id, title, color) "
			                 "VALUES ($1, $2, $3, $4) ON CONFLICT (user_id, promo_id) DO NOTHING",
			                 4, bp, &ires);
			fb_pg_result_free(&ires);
		} else if (strcmp(rtype, "custom") != 0) {
			char rdays[16];
			snprintf(rdays, sizeof(rdays), "%d", reward_days > 0 ? reward_days : 7);
			const char *mp[2] = { uid, rdays };
			(void)fb_pg_exec(st->host,
			                 "INSERT INTO fracital_user_meta (user_id, premium_until) "
			                 "VALUES ($1, NOW() + make_interval(days => $2::int)) "
			                 "ON CONFLICT (user_id) DO UPDATE SET premium_until = GREATEST(COALESCE(fracital_user_meta.premium_until, NOW()), NOW()) + make_interval(days => $2::int)",
			                 2, mp, &ires);
			fb_pg_result_free(&ires);
		}
	}
	fb_pg_result_free(&eres);

	int now_filled = (taken + to_draw >= slots);
	int should_close = has_close ? close_promo : now_filled;
	if (should_close || now_filled) {
		const char *cp[2] = { promo_id, now_filled ? "true" : "false" };
		hw_app_pg_result cres;
		(void)fb_pg_exec(st->host,
		                 "UPDATE fracital_promos SET active = false, filled = ($2 = 'true'), "
		                 "status = 'ended', ends_at = COALESCE(ends_at, NOW()), updated_at = NOW() WHERE id = $1",
		                 2, cp, &cres);
		fb_pg_result_free(&cres);
	}

	ad_sb_append(&sb, "]}");
	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	ad_sb_free(&sb);
	return 1;
}

static int handle_admin_promo_status(fb_mod_state *st, const hw_app_http_req *req,
                                     const char *id, hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin(st->host, req, resp, &admin)) return 1;
	if (!ad_is_valid_id(id, 80)) {
		fb_http_set_json(resp, 404, "{\"error\":\"Promo not found\"}");
		return 1;
	}
	char *body = ad_alloc_body(req, 1024U, resp);
	if (!body) return 1;
	char status[24] = { 0 };
	int ok = fb_json_get_string(body, "status", status, sizeof(status));
	free(body);
	if (!ok || (strcmp(status, "draft") != 0 && strcmp(status, "scheduled") != 0 &&
	            strcmp(status, "running") != 0 && strcmp(status, "ended") != 0)) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid status\"}");
		return 1;
	}
	const char *p[2] = { id, status };
	hw_app_pg_result res;
	int found = (fb_pg_exec(st->host,
	                        "UPDATE fracital_promos SET status = $2, active = ($2 = 'running'), "
	                        "filled = CASE WHEN $2 = 'running' THEN false ELSE filled END, "
	                        "starts_at = CASE WHEN $2 = 'running' AND (starts_at IS NULL OR starts_at > NOW()) THEN NOW() ELSE starts_at END, "
	                        "ends_at = CASE WHEN $2 = 'ended' THEN COALESCE(ends_at, NOW()) WHEN $2 = 'running' AND ends_at IS NOT NULL AND ends_at <= NOW() THEN NULL ELSE ends_at END, "
	                        "updated_at = NOW() WHERE id = $1 RETURNING id",
	                        2, p, &res) == 0 && res.row_count > 0);
	fb_pg_result_free(&res);
	fb_http_set_json(resp, found ? 200 : 404, found ? "{\"ok\":true}" : "{\"error\":\"Promo not found\"}");
	return 1;
}

static int handle_admin_promo_delete(fb_mod_state *st, const hw_app_http_req *req,
                                     const char *id, hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin(st->host, req, resp, &admin)) return 1;
	if (!ad_is_valid_id(id, 80)) {
		fb_http_set_json(resp, 404, "{\"error\":\"Promo not found\"}");
		return 1;
	}
	const char *p[1] = { id };
	hw_app_pg_result res;
	int ok = (fb_pg_exec(st->host, "DELETE FROM fracital_promos WHERE id = $1 RETURNING id", 1, p, &res) == 0 &&
	          res.row_count > 0);
	fb_pg_result_free(&res);
	fb_http_set_json(resp, ok ? 200 : 404, ok ? "{\"ok\":true}" : "{\"error\":\"Promo not found\"}");
	return 1;
}

static int handle_admin_promo_winner_patch(fb_mod_state *st, const hw_app_http_req *req,
                                           const char *promo_id, const char *user_id, hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin(st->host, req, resp, &admin)) return 1;
	if (!ad_is_valid_id(promo_id, 80) || !ad_is_valid_id(user_id, 80)) {
		fb_http_set_json(resp, 404, "{\"error\":\"Winner not found\"}");
		return 1;
	}
	char *body = ad_alloc_body(req, 2048U, resp);
	if (!body) return 1;
	const char *vs = NULL, *ve = NULL;
	if (fb_json_find_field(body, "fulfilled", &vs, &ve) != 1) {
		free(body);
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}
	int fulfilled = fb_json_get_bool(body, "fulfilled", 0);
	char note[260] = { 0 };
	int has_note = (fb_json_get_string(body, "note", note, sizeof(note)) == 1);
	free(body);

	const char *p[4] = { promo_id, user_id, fulfilled ? "true" : "false", has_note ? note : "" };
	hw_app_pg_result res;
	int ok = (fb_pg_exec(st->host,
	                     "UPDATE fracital_promo_winners SET fulfilled = ($3 = 'true'), "
	                     "fulfilled_at = CASE WHEN ($3 = 'true') THEN NOW() ELSE NULL END, "
	                     "fulfillment_note = CASE WHEN $4 <> '' THEN $4 ELSE fulfillment_note END "
	                     "WHERE promo_id = $1 AND user_id = $2 RETURNING user_id",
	                     4, p, &res) == 0 && res.row_count > 0);
	fb_pg_result_free(&res);
	fb_http_set_json(resp, ok ? 200 : 404, ok ? "{\"ok\":true}" : "{\"error\":\"Winner not found\"}");
	return 1;
}

static int revoke_promo_winner(fb_mod_state *st, const char *promo_id, const char *user_id) {
	const char *pp[1] = { promo_id };
	hw_app_pg_result pres;
	char rtype[24] = "premium", mode[24] = "instant";
	if (fb_pg_exec(st->host, "SELECT reward_type, mode FROM fracital_promos WHERE id = $1 LIMIT 1",
	               1, pp, &pres) == 0 && pres.row_count > 0) {
		snprintf(rtype, sizeof(rtype), "%s", ad_cell(&pres, 0, 0));
		snprintf(mode, sizeof(mode), "%s", ad_cell(&pres, 0, 1));
	}
	fb_pg_result_free(&pres);

	const char *wp[2] = { promo_id, user_id };
	hw_app_pg_result dres;
	int deleted = (fb_pg_exec(st->host,
	                          "DELETE FROM fracital_promo_winners WHERE promo_id = $1 AND user_id = $2 RETURNING user_id",
	                          2, wp, &dres) == 0 && dres.row_count > 0);
	fb_pg_result_free(&dres);
	if (!deleted) return 0;

	hw_app_pg_result tmp;
	if (strcmp(rtype, "badge") == 0) {
		(void)fb_pg_exec(st->host, "DELETE FROM fracital_user_badges WHERE promo_id = $1 AND user_id = $2",
		                 2, wp, &tmp);
		fb_pg_result_free(&tmp);
	} else if (strcmp(rtype, "custom") != 0) {
		const char *up[1] = { user_id };
		(void)fb_pg_exec(st->host, "UPDATE fracital_user_meta SET premium_until = NULL WHERE user_id = $1",
		                 1, up, &tmp);
		fb_pg_result_free(&tmp);
	}
	if (strcmp(mode, "raffle") == 0) {
		(void)fb_pg_exec(st->host, "UPDATE fracital_promos SET filled = false, updated_at = NOW() WHERE id = $1 AND filled",
		                 1, pp, &tmp);
		fb_pg_result_free(&tmp);
	} else {
		(void)fb_pg_exec(st->host,
		                 "UPDATE fracital_promos SET active = true, status = 'running', filled = false, "
		                 "ends_at = NULL, updated_at = NOW() WHERE id = $1 AND filled",
		                 1, pp, &tmp);
		fb_pg_result_free(&tmp);
	}
	return 1;
}

static int handle_admin_legacy_promo(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user admin;
	if (!require_admin(st->host, req, resp, &admin)) return 1;

	const char *pp[1] = { "streak-week" };
	if (strcasecmp(req->method, "GET") == 0) {
		hw_app_pg_result pres, wres;
		(void)fb_pg_exec(st->host,
		                 "SELECT COALESCE(starts_at::text, ''), COALESCE(ends_at::text, ''), filled, slots, days, reward_days, active "
		                 "FROM fracital_promos WHERE id = $1 LIMIT 1",
		                 1, pp, &pres);
		(void)fb_pg_exec(st->host,
		                 "SELECT w.user_id, w.rank, w.won_at::text, u.name, u.email, COALESCE(um.username, ''), "
		                 "COALESCE(um.premium_until::text, ''), COALESCE(s.current, 0) "
		                 "FROM fracital_promo_winners w JOIN \"user\" u ON u.id = w.user_id "
		                 "LEFT JOIN fracital_user_meta um ON um.user_id = w.user_id "
		                 "LEFT JOIN fracital_streaks s ON s.user_id = w.user_id "
		                 "WHERE w.promo_id = $1 ORDER BY w.rank",
		                 1, pp, &wres);
		ad_sb sb;
		ad_sb_init(&sb, 1024);
		if (pres.row_count > 0) {
			ad_sb_appendf(&sb, "{\"promo\":{\"active\":%s,\"startsAt\":",
			              ad_parse_bool(ad_cell(&pres, 0, 6)) ? "true" : "false");
			ad_sb_append_json_str_or_null(&sb, ad_cell(&pres, 0, 0));
			ad_sb_append(&sb, ",\"endsAt\":");
			ad_sb_append_json_str_or_null(&sb, ad_cell(&pres, 0, 1));
			ad_sb_appendf(&sb, ",\"filled\":%s,\"slots\":%d,\"days\":%d,\"rewardDays\":%d},\"winners\":[",
			              ad_parse_bool(ad_cell(&pres, 0, 2)) ? "true" : "false",
			              atoi(ad_cell(&pres, 0, 3)),
			              atoi(ad_cell(&pres, 0, 4)),
			              atoi(ad_cell(&pres, 0, 5)));
		} else {
			ad_sb_append(&sb,
			             "{\"promo\":{\"active\":false,\"startsAt\":null,\"endsAt\":null,"
			             "\"filled\":false,\"slots\":10,\"days\":7,\"rewardDays\":7},\"winners\":[");
		}
		for (size_t i = 0; i < wres.row_count; i++) {
			if (i > 0) ad_sb_append_n(&sb, ",", 1);
			ad_sb_append(&sb, "{\"userId\":");
			ad_sb_append_json_str(&sb, ad_cell(&wres, i, 0));
			ad_sb_appendf(&sb, ",\"rank\":%d,\"wonAt\":", atoi(ad_cell(&wres, i, 1)));
			ad_sb_append_json_str(&sb, ad_cell(&wres, i, 2));
			ad_sb_append(&sb, ",\"name\":");
			ad_sb_append_json_str(&sb, ad_cell(&wres, i, 3));
			ad_sb_append(&sb, ",\"email\":");
			ad_sb_append_json_str(&sb, ad_cell(&wres, i, 4));
			ad_sb_append(&sb, ",\"username\":");
			ad_sb_append_json_str_or_null(&sb, ad_cell(&wres, i, 5));
			ad_sb_append(&sb, ",\"premiumUntil\":");
			ad_sb_append_json_str_or_null(&sb, ad_cell(&wres, i, 6));
			ad_sb_appendf(&sb, ",\"streak\":%d}", atoi(ad_cell(&wres, i, 7)));
		}
		ad_sb_append(&sb, "]}");
		fb_pg_result_free(&pres);
		fb_pg_result_free(&wres);
		fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
		ad_sb_free(&sb);
		return 1;
	}

	char *body = ad_alloc_body(req, 1024U, resp);
	if (!body) return 1;
	char action[16] = { 0 };
	if (fb_json_get_string(body, "action", action, sizeof(action)) != 1 ||
	    (strcmp(action, "start") != 0 && strcmp(action, "stop") != 0)) {
		free(body);
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}
	int64_t slots = 10, days = 7, rdays = 7;
	(void)fb_json_get_int64(body, "slots", &slots);
	(void)fb_json_get_int64(body, "days", &days);
	(void)fb_json_get_int64(body, "rewardDays", &rdays);
	free(body);

	if (strcmp(action, "start") == 0) {
		char s1[24], s2[24], s3[24];
		snprintf(s1, sizeof(s1), "%lld", (long long)(slots > 0 ? slots : 10));
		snprintf(s2, sizeof(s2), "%lld", (long long)(days > 0 ? days : 7));
		snprintf(s3, sizeof(s3), "%lld", (long long)(rdays > 0 ? rdays : 7));
		const char *p[4] = { "streak-week", s1, s2, s3 };
		hw_app_pg_result res;
		(void)fb_pg_exec(st->host,
		                 "INSERT INTO fracital_promos (id, title, starts_at, ends_at, filled, slots, days, reward_days, active, status, triggers, reward_type) "
		                 "VALUES ($1, 'Streak promo', NOW(), NULL, false, $2::int, $3::int, $4::int, true, 'running', "
		                 "jsonb_build_array(jsonb_build_object('type', 'streak', 'days', $3::int)), 'premium') "
		                 "ON CONFLICT (id) DO UPDATE SET starts_at = NOW(), ends_at = NULL, filled = false, "
		                 "slots = $2::int, days = $3::int, reward_days = $4::int, active = true, status = 'running', updated_at = NOW()",
		                 4, p, &res);
		fb_pg_result_free(&res);
	} else {
		hw_app_pg_result res;
		(void)fb_pg_exec(st->host,
		                 "UPDATE fracital_promos SET active = false, status = 'ended', ends_at = NOW(), updated_at = NOW() "
		                 "WHERE id = $1 AND active",
		                 1, pp, &res);
		fb_pg_result_free(&res);
	}
	fb_http_set_json(resp, 200, "{\"ok\":true}");
	return 1;
}

/* ---- Admin router ---- */

int fb_admin_on_http(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	if (!st || !req || !req->path || !req->method || !resp) return 0;
	const char *path = req->path;
	const char *method = req->method;

	if (strncmp(path, "/api/admin/", 11) != 0) return 0;

	if (strcmp(path, "/api/admin/overview") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_admin_overview(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strcmp(path, "/api/admin/users") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_admin_users_list(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strncmp(path, "/api/admin/users/", 17) == 0 && path[17] != '\0' && strchr(path + 17, '/') == NULL) {
		if (strcasecmp(method, "POST") == 0) return handle_admin_user_post(st, req, path + 17, resp);
		if (strcasecmp(method, "DELETE") == 0) return handle_admin_user_delete(st, req, path + 17, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	if (strcmp(path, "/api/admin/claims") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_admin_claims_list(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strncmp(path, "/api/admin/claims/", 18) == 0 && path[18] != '\0' && strchr(path + 18, '/') == NULL) {
		if (strcasecmp(method, "POST") == 0) return handle_admin_claim_post(st, req, path + 18, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	if (strcmp(path, "/api/admin/artists") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_admin_artists_list(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strncmp(path, "/api/admin/artists/", 19) == 0 && path[19] != '\0') {
		const char *rest = path + 19;
		const char *slash = strchr(rest, '/');
		if (slash && slash > rest) {
			size_t alen = (size_t)(slash - rest);
			if (alen < 80) {
				char aid[80];
				memcpy(aid, rest, alen);
				aid[alen] = '\0';
				if (strcmp(slash + 1, "revoke") == 0) {
					if (strcasecmp(method, "POST") == 0) return handle_admin_artist_revoke(st, req, aid, resp);
					fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
					return 1;
				}
				if (strcmp(slash + 1, "verify") == 0) {
					if (strcasecmp(method, "POST") == 0) return handle_admin_artist_verify(st, req, aid, resp);
					fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
					return 1;
				}
				if (strncmp(slash + 1, "members/", 8) == 0 && slash[9] != '\0') {
					if (strcasecmp(method, "DELETE") == 0) {
						return handle_admin_artist_member_delete(st, req, aid, slash + 9, resp);
					}
					fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
					return 1;
				}
			}
		}
	}

	if (strcmp(path, "/api/admin/activity") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_admin_activity(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	if (strcmp(path, "/api/admin/announcements") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_admin_announcements_list(st, req, resp);
		if (strcasecmp(method, "POST") == 0) return handle_admin_announcement_save(st, req, NULL, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strcmp(path, "/api/admin/announcements/takedown-all") == 0) {
		if (strcasecmp(method, "POST") == 0) return handle_admin_announcements_takedown_all(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strncmp(path, "/api/admin/announcements/", 25) == 0 && path[25] != '\0') {
		const char *rest = path + 25;
		const char *slash = strchr(rest, '/');
		if (!slash) {
			if (strcasecmp(method, "PUT") == 0 || strcasecmp(method, "PATCH") == 0) {
				return handle_admin_announcement_save(st, req, rest, resp);
			}
			if (strcasecmp(method, "DELETE") == 0) return handle_admin_announcement_delete(st, req, rest, resp);
			fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
			return 1;
		}
		size_t ilen = (size_t)(slash - rest);
		if (ilen > 0 && ilen < 80) {
			char aid[80];
			memcpy(aid, rest, ilen);
			aid[ilen] = '\0';
			if (strcmp(slash + 1, "push") == 0) {
				if (strcasecmp(method, "POST") == 0) {
					return handle_admin_announcement_push_or_takedown(st, req, aid, 1, resp);
				}
				fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
				return 1;
			}
			if (strcmp(slash + 1, "takedown") == 0) {
				if (strcasecmp(method, "POST") == 0) {
					return handle_admin_announcement_push_or_takedown(st, req, aid, 0, resp);
				}
				fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
				return 1;
			}
		}
	}

	if (strcmp(path, "/api/admin/blog") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_admin_blog_list(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strncmp(path, "/api/admin/blog/", 16) == 0 && path[16] != '\0' && strchr(path + 16, '/') == NULL) {
		if (strcasecmp(method, "PUT") == 0 || strcasecmp(method, "PATCH") == 0) {
			return handle_admin_blog_put(st, req, path + 16, resp);
		}
		if (strcasecmp(method, "DELETE") == 0) return handle_admin_blog_delete(st, req, path + 16, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	if (strcmp(path, "/api/admin/feedback") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_admin_feedback_list(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strncmp(path, "/api/admin/feedback/", 20) == 0 && path[20] != '\0' && strchr(path + 20, '/') == NULL) {
		if (strcasecmp(method, "PATCH") == 0) return handle_admin_feedback_patch(st, req, path + 20, resp);
		if (strcasecmp(method, "DELETE") == 0) return handle_admin_feedback_delete(st, req, path + 20, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	if (strcmp(path, "/api/admin/comment-reports") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_admin_comment_reports_list(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strncmp(path, "/api/admin/comment-reports/", 27) == 0 && path[27] != '\0' && strchr(path + 27, '/') == NULL) {
		if (strcasecmp(method, "DELETE") == 0 || strcasecmp(method, "POST") == 0) {
			return handle_admin_comment_report_action(st, req, path + 27, resp);
		}
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	if (strcmp(path, "/api/admin/promos") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_admin_promos_list(st, req, resp);
		if (strcasecmp(method, "POST") == 0) return handle_admin_promo_upsert(st, req, NULL, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strncmp(path, "/api/admin/promos/", 18) == 0 && path[18] != '\0') {
		const char *rest = path + 18;
		const char *slash = strchr(rest, '/');
		if (!slash) {
			if (strcasecmp(method, "PUT") == 0 || strcasecmp(method, "PATCH") == 0) {
				return handle_admin_promo_upsert(st, req, rest, resp);
			}
			if (strcasecmp(method, "DELETE") == 0) return handle_admin_promo_delete(st, req, rest, resp);
			fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
			return 1;
		}
		size_t ilen = (size_t)(slash - rest);
		if (ilen > 0 && ilen < 80) {
			char pid[80];
			memcpy(pid, rest, ilen);
			pid[ilen] = '\0';
			const char *sub = slash + 1;
			if (strcmp(sub, "draw") == 0) {
				if (strcasecmp(method, "POST") == 0) return handle_admin_promo_draw(st, req, pid, resp);
				fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
				return 1;
			}
			if (strcmp(sub, "status") == 0) {
				if (strcasecmp(method, "POST") == 0) return handle_admin_promo_status(st, req, pid, resp);
				fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
				return 1;
			}
			if (strncmp(sub, "entries/", 8) == 0 && sub[8] != '\0') {
				if (strcasecmp(method, "DELETE") == 0) {
					fb_account_user admin;
					if (!require_admin(st->host, req, resp, &admin)) return 1;
					const char *ep[2] = { pid, sub + 8 };
					hw_app_pg_result eres;
					int ok = (fb_pg_exec(st->host,
					                     "DELETE FROM fracital_promo_entries WHERE promo_id = $1 AND user_id = $2 RETURNING user_id",
					                     2, ep, &eres) == 0 && eres.row_count > 0);
					fb_pg_result_free(&eres);
					fb_http_set_json(resp, ok ? 200 : 404, ok ? "{\"ok\":true}" : "{\"error\":\"Entry not found\"}");
					return 1;
				}
				fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
				return 1;
			}
			if (strncmp(sub, "winners/", 8) == 0 && sub[8] != '\0') {
				if (strcasecmp(method, "PATCH") == 0) {
					return handle_admin_promo_winner_patch(st, req, pid, sub + 8, resp);
				}
				if (strcasecmp(method, "DELETE") == 0) {
					fb_account_user admin;
					if (!require_admin(st->host, req, resp, &admin)) return 1;
					int ok = revoke_promo_winner(st, pid, sub + 8);
					fb_http_set_json(resp, ok ? 200 : 404, ok ? "{\"ok\":true}" : "{\"error\":\"Not a winner\"}");
					return 1;
				}
				fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
				return 1;
			}
		}
	}

	if (strcmp(path, "/api/admin/promo") == 0) {
		if (strcasecmp(method, "GET") == 0 || strcasecmp(method, "POST") == 0) {
			return handle_admin_legacy_promo(st, req, resp);
		}
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strncmp(path, "/api/admin/promo/winners/", 25) == 0 && path[25] != '\0') {
		if (strcasecmp(method, "DELETE") == 0) {
			fb_account_user admin;
			if (!require_admin(st->host, req, resp, &admin)) return 1;
			int ok = revoke_promo_winner(st, "streak-week", path + 25);
			fb_http_set_json(resp, ok ? 200 : 404, ok ? "{\"ok\":true}" : "{\"error\":\"Not a winner\"}");
			return 1;
		}
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	return 0;
}

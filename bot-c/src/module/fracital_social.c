/*
 * fracital_social.c - Community Feed (24h), Live Lounge Chat (24h),
 * Direct Messages (7d free / 30d Premium), People Directory, and Listening Now
 * routes under `/api/me/social/...` (matching src/server/social.ts).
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

#define SOC_MESSAGE_MAX    500
#define SOC_POST_MAX       600
#define SOC_REPLY_MAX      400
#define SOC_DM_MAX         1000
#define SOC_DM_FREE_DAYS   7
#define SOC_DM_PREM_DAYS   30
#define SOC_RATE_GAP_MS    1500ULL
#define SOC_RATE_PER_MIN   15
#define SOC_POST_GAP_MS    5000ULL
#define SOC_POST_PER_MIN   6
#define SOC_RATE_SLOTS     256

#define LIVE_STREAK_SQL(a) \
	"COALESCE(CASE WHEN " a ".last_day >= ((NOW() AT TIME ZONE 'America/New_York')::date - " \
	"CASE EXTRACT(isodow FROM (NOW() AT TIME ZONE 'America/New_York')::date) WHEN 1 THEN 3 WHEN 7 THEN 2 ELSE 1 END) " \
	"THEN " a ".current END, 0)"

/* ---- Dynamic string builder (local to this TU) ---- */

typedef struct soc_sb {
	char *data;
	size_t len;
	size_t cap;
	int oom;
} soc_sb;

static void soc_sb_init(soc_sb *sb, size_t init_cap) {
	sb->len = 0;
	sb->cap = init_cap > 64 ? init_cap : 256;
	sb->data = malloc(sb->cap);
	sb->oom = (sb->data == NULL);
	if (sb->data) sb->data[0] = '\0';
}

static void soc_sb_free(soc_sb *sb) {
	free(sb->data);
	sb->data = NULL;
	sb->len = 0;
	sb->cap = 0;
}

static int soc_sb_reserve(soc_sb *sb, size_t extra) {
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

static void soc_sb_append_n(soc_sb *sb, const char *s, size_t n) {
	if (!s || n == 0 || soc_sb_reserve(sb, n) != 0) return;
	memcpy(sb->data + sb->len, s, n);
	sb->len += n;
	sb->data[sb->len] = '\0';
}

static void soc_sb_append(soc_sb *sb, const char *s) {
	if (s) soc_sb_append_n(sb, s, strlen(s));
}

static void soc_sb_appendf(soc_sb *sb, const char *fmt, ...) {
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
	if (soc_sb_reserve(sb, (size_t)need) != 0) {
		va_end(ap2);
		return;
	}
	vsnprintf(sb->data + sb->len, (size_t)need + 1, fmt, ap2);
	va_end(ap2);
	sb->len += (size_t)need;
}

static void soc_sb_append_json_str(soc_sb *sb, const char *s) {
	if (!s) {
		soc_sb_append(sb, "\"\"");
		return;
	}
	size_t slen = strlen(s);
	size_t worst = slen * 6 + 3;
	if (soc_sb_reserve(sb, worst) != 0) return;
	size_t wrote = fb_json_escape(s, sb->data + sb->len, sb->cap - sb->len);
	sb->data[sb->len + wrote] = '\0';
	if (soc_sb_reserve(sb, wrote + 2) != 0) return;
	memmove(sb->data + sb->len + 1, sb->data + sb->len, wrote);
	sb->data[sb->len] = '"';
	sb->data[sb->len + 1 + wrote] = '"';
	sb->len += wrote + 2;
	sb->data[sb->len] = '\0';
}

static void soc_sb_append_json_str_or_null(soc_sb *sb, const char *s) {
	if (!s || !s[0]) {
		soc_sb_append(sb, "null");
		return;
	}
	soc_sb_append_json_str(sb, s);
}

static const char *soc_cell(const hw_app_pg_result *res, size_t r, size_t c) {
	if (!res || r >= res->row_count || c >= res->rows[r].col_count) return "";
	return res->rows[r].cols[c] ? res->rows[r].cols[c] : "";
}

static int soc_parse_bool(const char *v) {
	if (!v || !v[0]) return 0;
	return (v[0] == 't' || v[0] == 'T' || strcmp(v, "1") == 0 || strcasecmp(v, "true") == 0);
}

static void soc_trim_inplace(char *s) {
	if (!s) return;
	size_t len = strlen(s);
	size_t start = 0;
	while (start < len && isspace((unsigned char)s[start])) start++;
	size_t end = len;
	while (end > start && isspace((unsigned char)s[end - 1])) end--;
	if (start > 0 && end > start) memmove(s, s + start, end - start);
	s[end - start] = '\0';
}

static char *soc_alloc_body(const hw_app_http_req *req, size_t max_bytes, hw_app_http_resp *resp) {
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

static int soc_is_digits(const char *s) {
	if (!s || !s[0]) return 0;
	for (const char *p = s; *p; p++) {
		if (!isdigit((unsigned char)*p)) return 0;
	}
	return 1;
}

static int soc_is_valid_id(const char *s, size_t max_len) {
	if (!s || !s[0]) return 0;
	size_t n = strlen(s);
	if (n == 0 || n > max_len) return 0;
	for (size_t i = 0; i < n; i++) {
		unsigned char c = (unsigned char)s[i];
		if (!(isalnum(c) || c == '-' || c == '_' || c == '.')) return 0;
	}
	return 1;
}

static int require_auth(const fb_host_api *host, const hw_app_http_req *req,
                        hw_app_http_resp *resp, fb_account_user *u) {
	int rc = fb_accounts_authenticate_req(host, req, u, NULL);
	if (rc == 1) return 1;
	if (rc == -2) fb_http_set_json(resp, 403, "{\"error\":\"This account has been banned\"}");
	else if (rc == -1) fb_http_set_json(resp, 503, "{\"error\":\"Accounts unavailable\",\"code\":\"accounts_unavailable\"}");
	else fb_http_set_json(resp, 401, "{\"error\":\"Sign in required\"}");
	return 0;
}

/* ---- Per-worker rate limiter ---- */

typedef struct soc_rate_entry {
	char user_id[80];
	uint64_t times[SOC_RATE_PER_MIN];
	size_t count;
	uint64_t last_seen;
} soc_rate_entry;

static pthread_mutex_t g_soc_mu = PTHREAD_MUTEX_INITIALIZER;
static soc_rate_entry g_msg_rate[SOC_RATE_SLOTS];
static size_t g_msg_used = 0;
static soc_rate_entry g_post_rate[SOC_RATE_SLOTS];
static size_t g_post_used = 0;

static int hit_rate(const fb_host_api *host, soc_rate_entry *arr, size_t *used,
                    const char *user_id, uint64_t gap_ms, size_t per_min) {
	uint64_t now = fb_now_ms(host);
	pthread_mutex_lock(&g_soc_mu);
	soc_rate_entry *slot = NULL;
	soc_rate_entry *oldest = &arr[0];
	for (size_t i = 0; i < *used; i++) {
		if (strcmp(arr[i].user_id, user_id) == 0) {
			slot = &arr[i];
			break;
		}
		if (arr[i].last_seen < oldest->last_seen) oldest = &arr[i];
	}
	if (!slot) {
		if (*used < SOC_RATE_SLOTS) slot = &arr[(*used)++];
		else slot = oldest;
		memset(slot, 0, sizeof(*slot));
		snprintf(slot->user_id, sizeof(slot->user_id), "%s", user_id);
	}
	uint64_t kept[SOC_RATE_PER_MIN];
	size_t k = 0;
	for (size_t i = 0; i < slot->count; i++) {
		if (now >= slot->times[i] && (now - slot->times[i]) < 60000ULL) {
			kept[k++] = slot->times[i];
		}
	}
	for (size_t i = 0; i < k; i++) slot->times[i] = kept[i];
	slot->count = k;
	slot->last_seen = now;

	if (k >= per_min || (k > 0 && now >= kept[k - 1] && (now - kept[k - 1]) < gap_ms)) {
		pthread_mutex_unlock(&g_soc_mu);
		return 1;
	}
	slot->times[slot->count++] = now;
	pthread_mutex_unlock(&g_soc_mu);
	return 0;
}

/* ---- Song JSON parser & serializer ---- */

/* Parse optional `song` object. Returns 1 if valid song written to `out_sb`, 0 if absent/null, -1 if invalid. */
static int parse_song_field(const char *json, int allow_absent, soc_sb *out_sb) {
	const char *vs = NULL, *ve = NULL;
	if (fb_json_find_field(json, "song", &vs, &ve) != 1) {
		return allow_absent ? 0 : -1;
	}
	while (vs < ve && isspace((unsigned char)*vs)) vs++;
	if (vs >= ve) return -1;
	if (*vs == 'n') return 0; /* null */
	if (*vs != '{') return -1;

	size_t rlen = (size_t)(ve - vs);
	char *sub = malloc(rlen + 1);
	if (!sub) return -1;
	memcpy(sub, vs, rlen);
	sub[rlen] = '\0';

	char title[220] = { 0 }, artist[220] = { 0 }, album[220] = { 0 }, artwork[420] = { 0 };
	int ok = (fb_json_get_string(sub, "title", title, sizeof(title)) == 1 && title[0] != '\0' && strlen(title) <= 200 &&
	          fb_json_get_string(sub, "artist", artist, sizeof(artist)) == 1 && artist[0] != '\0' && strlen(artist) <= 200);
	int has_album = (fb_json_get_string(sub, "album", album, sizeof(album)) == 1 && album[0] != '\0');
	int has_art = (fb_json_get_string(sub, "artwork", artwork, sizeof(artwork)) == 1 && artwork[0] != '\0');
	free(sub);

	if (!ok || (has_album && strlen(album) > 200) ||
	    (has_art && (strlen(artwork) > 400 || strncmp(artwork, "https://", 8) != 0))) {
		return -1;
	}

	soc_sb_append(out_sb, "{\"title\":");
	soc_sb_append_json_str(out_sb, title);
	soc_sb_append(out_sb, ",\"artist\":");
	soc_sb_append_json_str(out_sb, artist);
	if (has_album) {
		soc_sb_append(out_sb, ",\"album\":");
		soc_sb_append_json_str(out_sb, album);
	}
	if (has_art) {
		soc_sb_append(out_sb, ",\"artwork\":");
		soc_sb_append_json_str(out_sb, artwork);
	}
	soc_sb_append_n(out_sb, "}", 1);
	return 1;
}

/* ---- DM retention helper ---- */

static void get_dm_retention(const fb_host_api *host, const char *user_id,
                             int *premium_out, int *ret_days_out, int *max_days_out) {
	int premium = 0;
	int pref = SOC_DM_PREM_DAYS;
	const char *p[1] = { user_id };
	hw_app_pg_result res;
	if (fb_pg_exec(host,
	               "SELECT COALESCE(m.premium, false), "
	               "(m.premium_until IS NOT NULL AND m.premium_until > NOW()), "
	               "COALESCE(b.status IN ('active', 'trialing', 'past_due'), false), "
	               "COALESCE(p.retention_days, 30) "
	               "FROM \"user\" u "
	               "LEFT JOIN fracital_user_meta m ON m.user_id = u.id "
	               "LEFT JOIN fracital_billing b ON b.user_id = u.id "
	               "LEFT JOIN fracital_social_dm_prefs p ON p.user_id = u.id "
	               "WHERE u.id = $1 LIMIT 1",
	               1, p, &res) == 0 && res.row_count > 0) {
		int a = soc_parse_bool(soc_cell(&res, 0, 0));
		int pr = soc_parse_bool(soc_cell(&res, 0, 1));
		int pd = soc_parse_bool(soc_cell(&res, 0, 2));
		int pv = atoi(soc_cell(&res, 0, 3));
		premium = (a || pr || pd) ? 1 : 0;
		if (pv == 7 || pv == 14 || pv == 30) pref = pv;
	}
	fb_pg_result_free(&res);
	*premium_out = premium;
	*ret_days_out = premium ? pref : SOC_DM_FREE_DAYS;
	*max_days_out = premium ? SOC_DM_PREM_DAYS : SOC_DM_FREE_DAYS;
}

/* ---- Posts ---- */

#define POST_SELECT \
	"SELECT p.id, p.tag, p.body, COALESCE(p.song::text, ''), p.created_at::text, p.user_id, " \
	"u.name, COALESCE(u.image, ''), COALESCE(um.username, ''), " LIVE_STREAK_SQL("st") ", " \
	"(SELECT COUNT(*) FROM fracital_social_post_likes l WHERE l.post_id = p.id)::int, " \
	"EXISTS (SELECT 1 FROM fracital_social_post_likes l WHERE l.post_id = p.id AND l.user_id = $1), " \
	"(SELECT COUNT(*) FROM fracital_social_post_replies rp WHERE rp.post_id = p.id)::int, " \
	"EXISTS (SELECT 1 FROM fracital_user_follows f WHERE f.follower_id = $1 AND f.followee_id = p.user_id) " \
	"FROM fracital_social_posts p " \
	"JOIN \"user\" u ON u.id = p.user_id " \
	"LEFT JOIN fracital_user_meta um ON um.user_id = p.user_id " \
	"LEFT JOIN fracital_streaks st ON st.user_id = p.user_id"

static void append_post_json(soc_sb *sb, const hw_app_pg_result *res, size_t i,
                             const char *viewer_id, int is_admin) {
	const char *song_raw = soc_cell(res, i, 3);
	const char *song_json = (song_raw[0] == '{') ? song_raw : "null";
	const char *uid = soc_cell(res, i, 5);
	int mine = (strcmp(uid, viewer_id) == 0);

	soc_sb_appendf(sb, "{\"id\":%lld,\"tag\":", strtoll(soc_cell(res, i, 0), NULL, 10));
	soc_sb_append_json_str(sb, soc_cell(res, i, 1));
	soc_sb_append(sb, ",\"body\":");
	soc_sb_append_json_str(sb, soc_cell(res, i, 2));
	soc_sb_appendf(sb, ",\"song\":%s,\"at\":", song_json);
	soc_sb_append_json_str(sb, soc_cell(res, i, 4));
	soc_sb_appendf(sb,
	               ",\"likes\":%d,\"liked\":%s,\"repliesCount\":%d,\"followed\":%s,\"mine\":%s,\"canDelete\":%s,"
	               "\"user\":{\"id\":",
	               atoi(soc_cell(res, i, 10)),
	               soc_parse_bool(soc_cell(res, i, 11)) ? "true" : "false",
	               atoi(soc_cell(res, i, 12)),
	               soc_parse_bool(soc_cell(res, i, 13)) ? "true" : "false",
	               mine ? "true" : "false",
	               (mine || is_admin) ? "true" : "false");
	soc_sb_append_json_str(sb, uid);
	soc_sb_append(sb, ",\"name\":");
	soc_sb_append_json_str(sb, soc_cell(res, i, 6));
	soc_sb_append(sb, ",\"image\":");
	soc_sb_append_json_str_or_null(sb, soc_cell(res, i, 7));
	soc_sb_append(sb, ",\"username\":");
	soc_sb_append_json_str_or_null(sb, soc_cell(res, i, 8));
	soc_sb_appendf(sb, ",\"streak\":%d}}", atoi(soc_cell(res, i, 9)));
}

static int handle_posts_list(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	int is_admin = fb_accounts_is_admin(&user);

	char filter[24] = "all";
	char off_q[16] = "0";
	(void)fb_query_param(req->query, "filter", filter, sizeof(filter));
	(void)fb_query_param(req->query, "offset", off_q, sizeof(off_q));
	int offset = atoi(off_q);
	if (offset < 0) offset = 0;
	if (offset > 1000) offset = 1000;
	char off_str[16];
	snprintf(off_str, sizeof(off_str), "%d", offset);

	int following = (strcmp(filter, "following") == 0);
	const char *sql = following
		? POST_SELECT " WHERE p.created_at > NOW() - interval '24 hours' AND (p.user_id = $1 OR EXISTS (SELECT 1 FROM fracital_user_follows f WHERE f.follower_id = $1 AND f.followee_id = p.user_id)) ORDER BY p.created_at DESC, p.id DESC LIMIT 31 OFFSET $2::int"
		: POST_SELECT " WHERE p.created_at > NOW() - interval '24 hours' ORDER BY p.created_at DESC, p.id DESC LIMIT 31 OFFSET $2::int";

	const char *p[2] = { user.id, off_str };
	hw_app_pg_result res;
	if (fb_pg_exec(st->host, sql, 2, p, &res) != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"posts\":[],\"more\":false,\"ttlHours\":24}");
		return 1;
	}

	size_t limit_n = res.row_count > 30 ? 30 : res.row_count;
	int more = (res.row_count > 30);

	soc_sb sb;
	soc_sb_init(&sb, 1024);
	soc_sb_append(&sb, "{\"posts\":[");
	for (size_t i = 0; i < limit_n; i++) {
		if (i > 0) soc_sb_append_n(&sb, ",", 1);
		append_post_json(&sb, &res, i, user.id, is_admin);
	}
	soc_sb_appendf(&sb, "],\"more\":%s,\"ttlHours\":24}", more ? "true" : "false");
	fb_pg_result_free(&res);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	soc_sb_free(&sb);
	return 1;
}

static int handle_posts_create(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	int is_admin = fb_accounts_is_admin(&user);

	char *body = soc_alloc_body(req, 4096U, resp);
	if (!body) return 1;

	char text[SOC_POST_MAX + 64] = { 0 };
	if (fb_json_get_string(body, "body", text, sizeof(text)) == 1) {
		soc_trim_inplace(text);
		if (strlen(text) > SOC_POST_MAX) {
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Invalid post\"}");
			return 1;
		}
	}
	char tag[24] = "update";
	if (fb_json_get_string(body, "tag", tag, sizeof(tag)) == 1 && tag[0]) {
		if (strcmp(tag, "update") != 0 && strcmp(tag, "music") != 0 &&
		    strcmp(tag, "game") != 0 && strcmp(tag, "theme") != 0) {
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Invalid post\"}");
			return 1;
		}
	} else {
		snprintf(tag, sizeof(tag), "update");
	}

	soc_sb song_sb;
	soc_sb_init(&song_sb, 256);
	int song_rc = parse_song_field(body, 1, &song_sb);
	free(body);
	if (song_rc < 0) {
		soc_sb_free(&song_sb);
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid post\"}");
		return 1;
	}
	if (!text[0] && song_rc == 0) {
		soc_sb_free(&song_sb);
		fb_http_set_json(resp, 400, "{\"error\":\"Write a message or attach a song\"}");
		return 1;
	}
	if (hit_rate(st->host, g_post_rate, &g_post_used, user.id, SOC_POST_GAP_MS, SOC_POST_PER_MIN)) {
		soc_sb_free(&song_sb);
		fb_http_set_json(resp, 429, "{\"error\":\"You're posting too fast — wait a few seconds\"}");
		return 1;
	}

	const char *ip[4] = { user.id, tag, text, (song_rc == 1) ? song_sb.data : "" };
	hw_app_pg_result ires;
	int irc = fb_pg_exec(st->host,
	                     "INSERT INTO fracital_social_posts (user_id, tag, body, song) "
	                     "VALUES ($1, $2, $3, NULLIF($4, '')::jsonb) RETURNING id::text",
	                     4, ip, &ires);
	soc_sb_free(&song_sb);
	if (irc != 0 || ires.row_count == 0) {
		fb_pg_result_free(&ires);
		fb_http_set_json(resp, 500, "{\"error\":\"Failed to create post\"}");
		return 1;
	}
	char post_id[32];
	snprintf(post_id, sizeof(post_id), "%s", soc_cell(&ires, 0, 0));
	fb_pg_result_free(&ires);

	const char *fp[2] = { user.id, post_id };
	hw_app_pg_result fres;
	if (fb_pg_exec(st->host, POST_SELECT " WHERE p.id = $2::bigint LIMIT 1", 2, fp, &fres) != 0 || fres.row_count == 0) {
		fb_pg_result_free(&fres);
		fb_http_set_json(resp, 201, "{\"post\":null}");
		return 1;
	}

	soc_sb sb;
	soc_sb_init(&sb, 512);
	soc_sb_append(&sb, "{\"post\":");
	append_post_json(&sb, &fres, 0, user.id, is_admin);
	soc_sb_append_n(&sb, "}", 1);
	fb_pg_result_free(&fres);

	fb_http_set_json(resp, sb.oom ? 500 : 201, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	soc_sb_free(&sb);
	return 1;
}

static int handle_post_delete(fb_mod_state *st, const hw_app_http_req *req,
                              const char *id, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	if (!soc_is_digits(id)) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}
	int is_admin = fb_accounts_is_admin(&user);
	const char *p[2] = { id, user.id };
	hw_app_pg_result res;
	int rc = is_admin
		? fb_pg_exec(st->host, "DELETE FROM fracital_social_posts WHERE id = $1::bigint RETURNING id", 1, p, &res)
		: fb_pg_exec(st->host, "DELETE FROM fracital_social_posts WHERE id = $1::bigint AND user_id = $2 RETURNING id", 2, p, &res);
	int ok = (rc == 0 && res.row_count > 0);
	fb_pg_result_free(&res);
	fb_http_set_json(resp, ok ? 200 : 404, ok ? "{\"ok\":true}" : "{\"error\":\"Post not found\"}");
	return 1;
}

static int handle_post_like(fb_mod_state *st, const hw_app_http_req *req,
                            const char *id, int add_like, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	if (!soc_is_digits(id)) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}
	const char *p[2] = { id, user.id };
	hw_app_pg_result res;
	if (add_like) {
		(void)fb_pg_exec(st->host,
		                 "INSERT INTO fracital_social_post_likes (post_id, user_id) "
		                 "SELECT id, $2 FROM fracital_social_posts WHERE id = $1::bigint ON CONFLICT DO NOTHING",
		                 2, p, &res);
	} else {
		(void)fb_pg_exec(st->host,
		                 "DELETE FROM fracital_social_post_likes WHERE post_id = $1::bigint AND user_id = $2",
		                 2, p, &res);
	}
	fb_pg_result_free(&res);

	int likes = 0;
	hw_app_pg_result cres;
	if (fb_pg_exec(st->host, "SELECT COUNT(*)::int FROM fracital_social_post_likes WHERE post_id = $1::bigint",
	               1, p, &cres) == 0 && cres.row_count > 0) {
		likes = atoi(soc_cell(&cres, 0, 0));
	}
	fb_pg_result_free(&cres);
	char out[96];
	snprintf(out, sizeof(out), "{\"ok\":true,\"likes\":%d,\"liked\":%s}", likes, add_like ? "true" : "false");
	fb_http_set_json(resp, 200, out);
	return 1;
}

#define REPLY_SELECT \
	"SELECT rp.id, rp.post_id, rp.body, rp.created_at::text, rp.user_id, " \
	"u.name, COALESCE(u.image, ''), COALESCE(um.username, ''), " LIVE_STREAK_SQL("st") " " \
	"FROM fracital_social_post_replies rp " \
	"JOIN \"user\" u ON u.id = rp.user_id " \
	"LEFT JOIN fracital_user_meta um ON um.user_id = rp.user_id " \
	"LEFT JOIN fracital_streaks st ON st.user_id = rp.user_id"

static void append_reply_json(soc_sb *sb, const hw_app_pg_result *res, size_t i,
                              const char *viewer_id, int is_admin) {
	const char *uid = soc_cell(res, i, 4);
	int mine = (strcmp(uid, viewer_id) == 0);
	soc_sb_appendf(sb, "{\"id\":%lld,\"postId\":%lld,\"body\":",
	               strtoll(soc_cell(res, i, 0), NULL, 10),
	               strtoll(soc_cell(res, i, 1), NULL, 10));
	soc_sb_append_json_str(sb, soc_cell(res, i, 2));
	soc_sb_append(sb, ",\"at\":");
	soc_sb_append_json_str(sb, soc_cell(res, i, 3));
	soc_sb_appendf(sb, ",\"mine\":%s,\"canDelete\":%s,\"user\":{\"id\":",
	               mine ? "true" : "false",
	               (mine || is_admin) ? "true" : "false");
	soc_sb_append_json_str(sb, uid);
	soc_sb_append(sb, ",\"name\":");
	soc_sb_append_json_str(sb, soc_cell(res, i, 5));
	soc_sb_append(sb, ",\"image\":");
	soc_sb_append_json_str_or_null(sb, soc_cell(res, i, 6));
	soc_sb_append(sb, ",\"username\":");
	soc_sb_append_json_str_or_null(sb, soc_cell(res, i, 7));
	soc_sb_appendf(sb, ",\"streak\":%d}}", atoi(soc_cell(res, i, 8)));
}

static int handle_post_replies_list(fb_mod_state *st, const hw_app_http_req *req,
                                    const char *post_id, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	if (!soc_is_digits(post_id)) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}
	int is_admin = fb_accounts_is_admin(&user);

	const char *p[1] = { post_id };
	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               REPLY_SELECT " WHERE rp.post_id = $1::bigint ORDER BY rp.created_at ASC, rp.id ASC LIMIT 100",
	               1, p, &res) != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"replies\":[]}");
		return 1;
	}

	soc_sb sb;
	soc_sb_init(&sb, 512);
	soc_sb_append(&sb, "{\"replies\":[");
	for (size_t i = 0; i < res.row_count; i++) {
		if (i > 0) soc_sb_append_n(&sb, ",", 1);
		append_reply_json(&sb, &res, i, user.id, is_admin);
	}
	soc_sb_append(&sb, "]}");
	fb_pg_result_free(&res);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	soc_sb_free(&sb);
	return 1;
}

static int handle_post_reply_create(fb_mod_state *st, const hw_app_http_req *req,
                                    const char *post_id, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	if (!soc_is_digits(post_id)) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}
	int is_admin = fb_accounts_is_admin(&user);

	char *body = soc_alloc_body(req, 2048U, resp);
	if (!body) return 1;
	char text[SOC_REPLY_MAX + 64] = { 0 };
	int ok = fb_json_get_string(body, "body", text, sizeof(text));
	free(body);
	soc_trim_inplace(text);
	if (!ok || !text[0] || strlen(text) > SOC_REPLY_MAX) {
		fb_http_set_json(resp, 400, "{\"error\":\"Replies are 1 to 400 characters\"}");
		return 1;
	}
	if (hit_rate(st->host, g_msg_rate, &g_msg_used, user.id, SOC_RATE_GAP_MS, SOC_RATE_PER_MIN)) {
		fb_http_set_json(resp, 429, "{\"error\":\"You're replying too fast\"}");
		return 1;
	}

	const char *ip[3] = { post_id, user.id, text };
	hw_app_pg_result ires;
	if (fb_pg_exec(st->host,
	               "INSERT INTO fracital_social_post_replies (post_id, user_id, body) "
	               "SELECT id, $2, $3 FROM fracital_social_posts WHERE id = $1::bigint RETURNING id::text",
	               3, ip, &ires) != 0 || ires.row_count == 0) {
		fb_pg_result_free(&ires);
		fb_http_set_json(resp, 404, "{\"error\":\"Post not found\"}");
		return 1;
	}
	char reply_id[32];
	snprintf(reply_id, sizeof(reply_id), "%s", soc_cell(&ires, 0, 0));
	fb_pg_result_free(&ires);

	const char *fp[1] = { reply_id };
	hw_app_pg_result fres;
	if (fb_pg_exec(st->host, REPLY_SELECT " WHERE rp.id = $1::bigint LIMIT 1", 1, fp, &fres) != 0 || fres.row_count == 0) {
		fb_pg_result_free(&fres);
		fb_http_set_json(resp, 201, "{\"reply\":null}");
		return 1;
	}

	soc_sb sb;
	soc_sb_init(&sb, 512);
	soc_sb_append(&sb, "{\"reply\":");
	append_reply_json(&sb, &fres, 0, user.id, is_admin);
	soc_sb_append_n(&sb, "}", 1);
	fb_pg_result_free(&fres);

	fb_http_set_json(resp, sb.oom ? 500 : 201, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	soc_sb_free(&sb);
	return 1;
}

static int handle_post_reply_delete(fb_mod_state *st, const hw_app_http_req *req,
                                    const char *reply_id, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	if (!soc_is_digits(reply_id)) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}
	int is_admin = fb_accounts_is_admin(&user);
	const char *p[2] = { reply_id, user.id };
	hw_app_pg_result res;
	int rc = is_admin
		? fb_pg_exec(st->host, "DELETE FROM fracital_social_post_replies WHERE id = $1::bigint RETURNING id", 1, p, &res)
		: fb_pg_exec(st->host, "DELETE FROM fracital_social_post_replies WHERE id = $1::bigint AND user_id = $2 RETURNING id", 2, p, &res);
	int ok = (rc == 0 && res.row_count > 0);
	fb_pg_result_free(&res);
	fb_http_set_json(resp, ok ? 200 : 404, ok ? "{\"ok\":true}" : "{\"error\":\"Reply not found\"}");
	return 1;
}

/* ---- Direct Messages ---- */

#define DM_REACTIONS_SQL \
	"COALESCE((SELECT json_agg(json_build_object('emoji', g.emoji, 'count', g.cnt, 'reacted', g.reacted) ORDER BY g.first_at ASC) " \
	"FROM (SELECT emoji, COUNT(*)::int AS cnt, bool_or(user_id = $1) AS reacted, MIN(created_at) AS first_at " \
	"FROM fracital_social_dm_reactions WHERE dm_id = d.id GROUP BY emoji) g), '[]'::json)::text"

#define DM_SELECT \
	"SELECT d.id, d.sender_id, d.recipient_id, d.body, COALESCE(d.song::text, ''), " \
	"d.created_at::text, COALESCE(d.edited_at::text, ''), d.expires_at::text, COALESCE(d.read_at::text, ''), " \
	DM_REACTIONS_SQL " " \
	"FROM fracital_social_dms d"

static void append_dm_json(soc_sb *sb, const hw_app_pg_result *res, size_t i, const char *viewer_id) {
	const char *sender = soc_cell(res, i, 1);
	const char *song_raw = soc_cell(res, i, 4);
	const char *song_json = (song_raw[0] == '{') ? song_raw : "null";
	const char *reacts = soc_cell(res, i, 9);
	if (reacts[0] != '[') reacts = "[]";
	int mine = (strcmp(sender, viewer_id) == 0);

	soc_sb_appendf(sb, "{\"id\":%lld,\"senderId\":", strtoll(soc_cell(res, i, 0), NULL, 10));
	soc_sb_append_json_str(sb, sender);
	soc_sb_append(sb, ",\"recipientId\":");
	soc_sb_append_json_str(sb, soc_cell(res, i, 2));
	soc_sb_appendf(sb, ",\"mine\":%s,\"body\":", mine ? "true" : "false");
	soc_sb_append_json_str(sb, soc_cell(res, i, 3));
	soc_sb_appendf(sb, ",\"song\":%s,\"at\":", song_json);
	soc_sb_append_json_str(sb, soc_cell(res, i, 5));
	soc_sb_append(sb, ",\"editedAt\":");
	soc_sb_append_json_str_or_null(sb, soc_cell(res, i, 6));
	soc_sb_append(sb, ",\"expiresAt\":");
	soc_sb_append_json_str(sb, soc_cell(res, i, 7));
	soc_sb_append(sb, ",\"readAt\":");
	soc_sb_append_json_str_or_null(sb, soc_cell(res, i, 8));
	soc_sb_appendf(sb, ",\"reactions\":%s}", reacts);
}

static int handle_dms_list(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;

	int prem = 0, ret_days = SOC_DM_FREE_DAYS, max_days = SOC_DM_FREE_DAYS;
	get_dm_retention(st->host, user.id, &prem, &ret_days, &max_days);

	const char *p[1] = { user.id };
	hw_app_pg_result res;
	int qrc = fb_pg_exec(st->host,
	                     "WITH active AS ("
	                     "  SELECT d.*, CASE WHEN d.sender_id = $1 THEN d.recipient_id ELSE d.sender_id END AS peer_id "
	                     "  FROM fracital_social_dms d WHERE d.expires_at > NOW() AND (d.sender_id = $1 OR d.recipient_id = $1)"
	                     "), latest AS ("
	                     "  SELECT DISTINCT ON (peer_id) peer_id, body AS last_body, (song IS NOT NULL) AS last_has_song, "
	                     "  created_at AS last_at, (sender_id = $1) AS last_mine "
	                     "  FROM active ORDER BY peer_id, created_at DESC, id DESC"
	                     "), unreads AS ("
	                     "  SELECT sender_id AS peer_id, COUNT(*)::int AS unread "
	                     "  FROM active WHERE recipient_id = $1 AND read_at IS NULL GROUP BY sender_id"
	                     ") "
	                     "SELECT l.peer_id, u.name, COALESCE(u.image, ''), COALESCE(um.username, ''), "
	                     LIVE_STREAK_SQL("st") ", l.last_body, l.last_has_song, l.last_at::text, l.last_mine, COALESCE(ur.unread, 0) "
	                     "FROM latest l JOIN \"user\" u ON u.id = l.peer_id "
	                     "LEFT JOIN fracital_user_meta um ON um.user_id = l.peer_id "
	                     "LEFT JOIN fracital_streaks st ON st.user_id = l.peer_id "
	                     "LEFT JOIN unreads ur ON ur.peer_id = l.peer_id "
	                     "WHERE um.banned_at IS NULL ORDER BY l.last_at DESC LIMIT 60",
	                     1, p, &res);

	soc_sb sb;
	soc_sb_init(&sb, 1024);
	soc_sb_append(&sb, "{\"threads\":[");
	if (qrc == 0) {
		for (size_t i = 0; i < res.row_count; i++) {
			if (i > 0) soc_sb_append_n(&sb, ",", 1);
			soc_sb_append(&sb, "{\"peer\":{\"id\":");
			soc_sb_append_json_str(&sb, soc_cell(&res, i, 0));
			soc_sb_append(&sb, ",\"name\":");
			soc_sb_append_json_str(&sb, soc_cell(&res, i, 1));
			soc_sb_append(&sb, ",\"image\":");
			soc_sb_append_json_str_or_null(&sb, soc_cell(&res, i, 2));
			soc_sb_append(&sb, ",\"username\":");
			soc_sb_append_json_str_or_null(&sb, soc_cell(&res, i, 3));
			soc_sb_appendf(&sb, ",\"streak\":%d},\"lastBody\":", atoi(soc_cell(&res, i, 4)));
			soc_sb_append_json_str(&sb, soc_cell(&res, i, 5));
			soc_sb_appendf(&sb, ",\"lastHasSong\":%s,\"lastAt\":",
			               soc_parse_bool(soc_cell(&res, i, 6)) ? "true" : "false");
			soc_sb_append_json_str(&sb, soc_cell(&res, i, 7));
			soc_sb_appendf(&sb, ",\"lastMine\":%s,\"unread\":%d}",
			               soc_parse_bool(soc_cell(&res, i, 8)) ? "true" : "false",
			               atoi(soc_cell(&res, i, 9)));
		}
	}
	fb_pg_result_free(&res);
	soc_sb_appendf(&sb, "],\"premium\":%s,\"retentionDays\":%d,\"maxRetentionDays\":%d}",
	               prem ? "true" : "false", ret_days, max_days);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	soc_sb_free(&sb);
	return 1;
}

static int handle_dms_retention_put(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;

	char *body = soc_alloc_body(req, 512U, resp);
	if (!body) return 1;
	int64_t days = 0;
	int ok = fb_json_get_int64(body, "days", &days);
	free(body);
	if (!ok || (days != 7 && days != 14 && days != 30)) {
		fb_http_set_json(resp, 400, "{\"error\":\"Retention must be 7, 14, or 30 days\"}");
		return 1;
	}

	int prem = 0, ret_days = SOC_DM_FREE_DAYS, max_days = SOC_DM_FREE_DAYS;
	get_dm_retention(st->host, user.id, &prem, &ret_days, &max_days);
	if (days > SOC_DM_FREE_DAYS && !prem) {
		fb_http_set_json(resp, 403, "{\"error\":\"Premium is required to keep DMs longer than 7 days\"}");
		return 1;
	}

	char dstr[24];
	snprintf(dstr, sizeof(dstr), "%lld", (long long)days);
	const char *p[2] = { user.id, dstr };
	hw_app_pg_result res;
	(void)fb_pg_exec(st->host,
	                 "INSERT INTO fracital_social_dm_prefs (user_id, retention_days) VALUES ($1, $2::int) "
	                 "ON CONFLICT (user_id) DO UPDATE SET retention_days = $2::int",
	                 2, p, &res);
	fb_pg_result_free(&res);

	char out[128];
	snprintf(out, sizeof(out),
	         "{\"ok\":true,\"retentionDays\":%lld,\"maxRetentionDays\":%d,\"premium\":%s}",
	         (long long)days, max_days, prem ? "true" : "false");
	fb_http_set_json(resp, 200, out);
	return 1;
}

static int handle_dms_thread_get(fb_mod_state *st, const hw_app_http_req *req,
                                 const char *peer_id, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	if (!soc_is_valid_id(peer_id, 80) || strcmp(peer_id, user.id) == 0) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid conversation\"}");
		return 1;
	}

	const char *pp[1] = { peer_id };
	hw_app_pg_result pres;
	if (fb_pg_exec(st->host,
	               "SELECT u.id, u.name, COALESCE(u.image, ''), COALESCE(um.username, ''), "
	               LIVE_STREAK_SQL("st") ", (um.banned_at IS NOT NULL) "
	               "FROM \"user\" u LEFT JOIN fracital_user_meta um ON um.user_id = u.id "
	               "LEFT JOIN fracital_streaks st ON st.user_id = u.id WHERE u.id = $1 LIMIT 1",
	               1, pp, &pres) != 0 || pres.row_count == 0 || soc_parse_bool(soc_cell(&pres, 0, 5))) {
		fb_pg_result_free(&pres);
		fb_http_set_json(resp, 404, "{\"error\":\"User not found\"}");
		return 1;
	}
	char pname[256], pimg[512], puname[80];
	snprintf(pname, sizeof(pname), "%s", soc_cell(&pres, 0, 1));
	snprintf(pimg, sizeof(pimg), "%s", soc_cell(&pres, 0, 2));
	snprintf(puname, sizeof(puname), "%s", soc_cell(&pres, 0, 3));
	int pstreak = atoi(soc_cell(&pres, 0, 4));
	fb_pg_result_free(&pres);

	const char *rp[2] = { peer_id, user.id };
	hw_app_pg_result rres;
	(void)fb_pg_exec(st->host,
	                 "UPDATE fracital_social_dms SET read_at = NOW() "
	                 "WHERE sender_id = $1 AND recipient_id = $2 AND read_at IS NULL AND expires_at > NOW()",
	                 2, rp, &rres);
	fb_pg_result_free(&rres);

	int my_prem = 0, my_ret = SOC_DM_FREE_DAYS, my_max = SOC_DM_FREE_DAYS;
	int peer_prem = 0, peer_ret = SOC_DM_FREE_DAYS, peer_max = SOC_DM_FREE_DAYS;
	get_dm_retention(st->host, user.id, &my_prem, &my_ret, &my_max);
	get_dm_retention(st->host, peer_id, &peer_prem, &peer_ret, &peer_max);
	int eff_ret = my_ret > peer_ret ? my_ret : peer_ret;

	char after_q[24] = { 0 };
	(void)fb_query_param(req->query, "after", after_q, sizeof(after_q));
	long long after = soc_is_digits(after_q) ? strtoll(after_q, NULL, 10) : 0;

	hw_app_pg_result mres;
	int mrc;
	if (after > 0) {
		const char *mp[3] = { user.id, peer_id, after_q };
		mrc = fb_pg_exec(st->host,
		                 DM_SELECT " WHERE d.expires_at > NOW() AND d.id > $3::bigint "
		                 "AND ((d.sender_id = $1 AND d.recipient_id = $2) OR (d.sender_id = $2 AND d.recipient_id = $1)) "
		                 "ORDER BY d.id ASC LIMIT 80",
		                 3, mp, &mres);
	} else {
		const char *mp[2] = { user.id, peer_id };
		mrc = fb_pg_exec(st->host,
		                 "SELECT * FROM (" DM_SELECT
		                 " WHERE d.expires_at > NOW() "
		                 "AND ((d.sender_id = $1 AND d.recipient_id = $2) OR (d.sender_id = $2 AND d.recipient_id = $1)) "
		                 "ORDER BY d.id DESC LIMIT 80) sub ORDER BY id ASC",
		                 2, mp, &mres);
	}

	soc_sb sb;
	soc_sb_init(&sb, 1024);
	soc_sb_append(&sb, "{\"peer\":{\"id\":");
	soc_sb_append_json_str(&sb, peer_id);
	soc_sb_append(&sb, ",\"name\":");
	soc_sb_append_json_str(&sb, pname);
	soc_sb_append(&sb, ",\"image\":");
	soc_sb_append_json_str_or_null(&sb, pimg);
	soc_sb_append(&sb, ",\"username\":");
	soc_sb_append_json_str_or_null(&sb, puname);
	soc_sb_appendf(&sb, ",\"streak\":%d},\"messages\":[", pstreak);
	if (mrc == 0) {
		for (size_t i = 0; i < mres.row_count; i++) {
			if (i > 0) soc_sb_append_n(&sb, ",", 1);
			append_dm_json(&sb, &mres, i, user.id);
		}
	}
	fb_pg_result_free(&mres);
	soc_sb_appendf(&sb, "],\"retentionDays\":%d,\"myRetentionDays\":%d,\"maxRetentionDays\":%d,\"premium\":%s}",
	               eff_ret, my_ret, my_max, my_prem ? "true" : "false");

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	soc_sb_free(&sb);
	return 1;
}

static int handle_dms_send(fb_mod_state *st, const hw_app_http_req *req,
                           const char *peer_id, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	if (!soc_is_valid_id(peer_id, 80) || strcmp(peer_id, user.id) == 0) {
		fb_http_set_json(resp, 400, "{\"error\":\"You cannot message yourself\"}");
		return 1;
	}

	char *body = soc_alloc_body(req, 4096U, resp);
	if (!body) return 1;

	char text[SOC_DM_MAX + 64] = { 0 };
	if (fb_json_get_string(body, "body", text, sizeof(text)) == 1) {
		soc_trim_inplace(text);
		if (strlen(text) > SOC_DM_MAX) {
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Messages are 1 to 1000 characters\"}");
			return 1;
		}
	}

	soc_sb song_sb;
	soc_sb_init(&song_sb, 256);
	int song_rc = parse_song_field(body, 1, &song_sb);
	free(body);
	if (song_rc < 0) {
		soc_sb_free(&song_sb);
		fb_http_set_json(resp, 400, "{\"error\":\"Messages are 1 to 1000 characters\"}");
		return 1;
	}
	if (!text[0] && song_rc == 0) {
		soc_sb_free(&song_sb);
		fb_http_set_json(resp, 400, "{\"error\":\"Write a message or attach a song\"}");
		return 1;
	}
	if (hit_rate(st->host, g_msg_rate, &g_msg_used, user.id, SOC_RATE_GAP_MS, SOC_RATE_PER_MIN)) {
		soc_sb_free(&song_sb);
		fb_http_set_json(resp, 429, "{\"error\":\"You're sending messages too fast\"}");
		return 1;
	}

	const char *tp[1] = { peer_id };
	hw_app_pg_result tres;
	if (fb_pg_exec(st->host,
	               "SELECT u.id, (um.banned_at IS NOT NULL) FROM \"user\" u "
	               "LEFT JOIN fracital_user_meta um ON um.user_id = u.id WHERE u.id = $1 LIMIT 1",
	               1, tp, &tres) != 0 || tres.row_count == 0 || soc_parse_bool(soc_cell(&tres, 0, 1))) {
		fb_pg_result_free(&tres);
		soc_sb_free(&song_sb);
		fb_http_set_json(resp, 404, "{\"error\":\"User not found\"}");
		return 1;
	}
	fb_pg_result_free(&tres);

	int my_prem = 0, my_ret = SOC_DM_FREE_DAYS, my_max = SOC_DM_FREE_DAYS;
	int peer_prem = 0, peer_ret = SOC_DM_FREE_DAYS, peer_max = SOC_DM_FREE_DAYS;
	get_dm_retention(st->host, user.id, &my_prem, &my_ret, &my_max);
	get_dm_retention(st->host, peer_id, &peer_prem, &peer_ret, &peer_max);
	int days = my_ret > peer_ret ? my_ret : peer_ret;
	char dstr[16];
	snprintf(dstr, sizeof(dstr), "%d", days);

	const char *ip[5] = { user.id, peer_id, text, (song_rc == 1) ? song_sb.data : "", dstr };
	hw_app_pg_result ires;
	int irc = fb_pg_exec(st->host,
	                     "INSERT INTO fracital_social_dms (sender_id, recipient_id, body, song, expires_at) "
	                     "VALUES ($1, $2, $3, NULLIF($4, '')::jsonb, NOW() + ($5 || ' days')::interval) "
	                     "RETURNING id, sender_id, recipient_id, body, COALESCE(song::text, ''), "
	                     "created_at::text, COALESCE(edited_at::text, ''), expires_at::text, COALESCE(read_at::text, ''), '[]'::text",
	                     5, ip, &ires);
	soc_sb_free(&song_sb);
	if (irc != 0 || ires.row_count == 0) {
		fb_pg_result_free(&ires);
		fb_http_set_json(resp, 500, "{\"error\":\"Failed to send message\"}");
		return 1;
	}

	soc_sb sb;
	soc_sb_init(&sb, 512);
	soc_sb_append(&sb, "{\"message\":");
	append_dm_json(&sb, &ires, 0, user.id);
	soc_sb_appendf(&sb, ",\"retentionDays\":%d}", days);
	fb_pg_result_free(&ires);

	fb_http_set_json(resp, sb.oom ? 500 : 201, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	soc_sb_free(&sb);
	return 1;
}

static int handle_dm_patch(fb_mod_state *st, const hw_app_http_req *req,
                           const char *id, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	if (!soc_is_digits(id)) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}
	char *body = soc_alloc_body(req, 2048U, resp);
	if (!body) return 1;
	char text[SOC_DM_MAX + 64] = { 0 };
	int ok = fb_json_get_string(body, "body", text, sizeof(text));
	free(body);
	soc_trim_inplace(text);
	if (!ok || !text[0] || strlen(text) > SOC_DM_MAX) {
		fb_http_set_json(resp, 400, "{\"error\":\"Messages are 1 to 1000 characters\"}");
		return 1;
	}

	const char *up[3] = { id, user.id, text };
	hw_app_pg_result ures;
	int found = (fb_pg_exec(st->host,
	                        "UPDATE fracital_social_dms SET body = $3, edited_at = NOW() "
	                        "WHERE id = $1::bigint AND sender_id = $2 AND expires_at > NOW() RETURNING id",
	                        3, up, &ures) == 0 && ures.row_count > 0);
	fb_pg_result_free(&ures);
	if (!found) {
		fb_http_set_json(resp, 403, "{\"error\":\"You can only edit your own messages\"}");
		return 1;
	}

	const char *fp[2] = { user.id, id };
	hw_app_pg_result fres;
	if (fb_pg_exec(st->host, DM_SELECT " WHERE d.id = $2::bigint LIMIT 1", 2, fp, &fres) != 0 || fres.row_count == 0) {
		fb_pg_result_free(&fres);
		fb_http_set_json(resp, 200, "{\"message\":null}");
		return 1;
	}
	soc_sb sb;
	soc_sb_init(&sb, 512);
	soc_sb_append(&sb, "{\"message\":");
	append_dm_json(&sb, &fres, 0, user.id);
	soc_sb_append_n(&sb, "}", 1);
	fb_pg_result_free(&fres);
	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	soc_sb_free(&sb);
	return 1;
}

static int handle_dm_reactions(fb_mod_state *st, const hw_app_http_req *req,
                               const char *id, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	if (!soc_is_digits(id)) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}
	char *body = soc_alloc_body(req, 256U, resp);
	if (!body) return 1;
	char emoji[32] = { 0 };
	int ok = fb_json_get_string(body, "emoji", emoji, sizeof(emoji));
	free(body);
	soc_trim_inplace(emoji);
	if (!ok || !emoji[0] || strlen(emoji) > 16) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid emoji\"}");
		return 1;
	}

	const char *cp[2] = { id, user.id };
	hw_app_pg_result cres;
	if (fb_pg_exec(st->host,
	               "SELECT id FROM fracital_social_dms WHERE id = $1::bigint AND expires_at > NOW() "
	               "AND (sender_id = $2 OR recipient_id = $2) LIMIT 1",
	               2, cp, &cres) != 0 || cres.row_count == 0) {
		fb_pg_result_free(&cres);
		fb_http_set_json(resp, 404, "{\"error\":\"Message not found\"}");
		return 1;
	}
	fb_pg_result_free(&cres);

	const char *rp[3] = { id, user.id, emoji };
	hw_app_pg_result dres;
	int deleted = (fb_pg_exec(st->host,
	                          "DELETE FROM fracital_social_dm_reactions WHERE dm_id = $1::bigint AND user_id = $2 AND emoji = $3 RETURNING dm_id",
	                          3, rp, &dres) == 0 && dres.row_count > 0);
	fb_pg_result_free(&dres);
	if (!deleted) {
		hw_app_pg_result ires;
		(void)fb_pg_exec(st->host,
		                 "INSERT INTO fracital_social_dm_reactions (dm_id, user_id, emoji) "
		                 "VALUES ($1::bigint, $2, $3) ON CONFLICT DO NOTHING",
		                 3, rp, &ires);
		fb_pg_result_free(&ires);
	}

	const char *fp[2] = { user.id, id };
	hw_app_pg_result fres;
	const char *reacts = "[]";
	if (fb_pg_exec(st->host, "SELECT " DM_REACTIONS_SQL " FROM fracital_social_dms d WHERE d.id = $2::bigint",
	               2, fp, &fres) == 0 && fres.row_count > 0 && soc_cell(&fres, 0, 0)[0] == '[') {
		reacts = soc_cell(&fres, 0, 0);
	}
	soc_sb sb;
	soc_sb_init(&sb, strlen(reacts) + 32);
	soc_sb_appendf(&sb, "{\"reactions\":%s}", reacts);
	fb_pg_result_free(&fres);
	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	soc_sb_free(&sb);
	return 1;
}

static int handle_dm_delete(fb_mod_state *st, const hw_app_http_req *req,
                            const char *id, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	if (!soc_is_digits(id)) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}
	int is_admin = fb_accounts_is_admin(&user);
	const char *p[2] = { id, user.id };
	hw_app_pg_result res;
	int rc = is_admin
		? fb_pg_exec(st->host, "DELETE FROM fracital_social_dms WHERE id = $1::bigint RETURNING id", 1, p, &res)
		: fb_pg_exec(st->host, "DELETE FROM fracital_social_dms WHERE id = $1::bigint AND sender_id = $2 RETURNING id", 2, p, &res);
	int ok = (rc == 0 && res.row_count > 0);
	fb_pg_result_free(&res);
	fb_http_set_json(resp, ok ? 200 : 404, ok ? "{\"ok\":true}" : "{\"error\":\"Message not found\"}");
	return 1;
}

/* ---- People Directory ---- */

static int handle_people_list(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;

	char q[96] = { 0 };
	(void)fb_query_param(req->query, "q", q, sizeof(q));
	soc_trim_inplace(q);
	char q_like[100] = { 0 };
	const char *p[2] = { user.id, NULL };
	int np = 1;
	const char *search_sql = "";
	if (q[0]) {
		snprintf(q_like, sizeof(q_like), "%%%s%%", q);
		p[1] = q_like;
		np = 2;
		search_sql = "AND (u.name ILIKE $2 OR um.username ILIKE $2) ";
	}

	soc_sb sql;
	soc_sb_init(&sql, 1024);
	soc_sb_append(&sql,
	              "SELECT u.id, u.name, COALESCE(u.image, ''), COALESCE(um.username, ''), "
	              LIVE_STREAK_SQL("st") " AS streak, "
	              "CASE WHEN COALESCE(pr.private, false) AND u.id <> $1 THEN '' ELSE COALESCE(pr.bio, '') END, "
	              "(SELECT COUNT(*) FROM fracital_user_follows f WHERE f.followee_id = u.id)::int AS followers, "
	              "EXISTS (SELECT 1 FROM fracital_user_follows f WHERE f.follower_id = $1 AND f.followee_id = u.id), "
	              "CASE WHEN s.share AND s.song IS NOT NULL AND s.updated_at > NOW() - interval '3 minutes' THEN s.song::text ELSE '' END "
	              "FROM \"user\" u "
	              "LEFT JOIN fracital_user_meta um ON um.user_id = u.id "
	              "LEFT JOIN fracital_profiles pr ON pr.user_id = u.id "
	              "LEFT JOIN fracital_streaks st ON st.user_id = u.id "
	              "LEFT JOIN fracital_social_status s ON s.user_id = u.id "
	              "WHERE um.banned_at IS NULL AND (COALESCE(pr.private, false) = false OR u.id = $1) ");
	soc_sb_append(&sql, search_sql);
	soc_sb_append(&sql,
	              "ORDER BY (CASE WHEN s.share AND s.song IS NOT NULL AND s.updated_at > NOW() - interval '3 minutes' THEN 0 ELSE 1 END), "
	              "streak DESC, followers DESC, u.\"createdAt\" DESC LIMIT 60");

	hw_app_pg_result res;
	int qrc = (!sql.oom) ? fb_pg_exec(st->host, sql.data, np, p, &res) : -1;
	soc_sb_free(&sql);
	if (qrc != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"people\":[]}");
		return 1;
	}

	soc_sb sb;
	soc_sb_init(&sb, 1024);
	soc_sb_append(&sb, "{\"people\":[");
	for (size_t i = 0; i < res.row_count; i++) {
		if (i > 0) soc_sb_append_n(&sb, ",", 1);
		const char *lraw = soc_cell(&res, i, 8);
		const char *ljson = (lraw[0] == '{') ? lraw : "null";
		soc_sb_append(&sb, "{\"user\":{\"id\":");
		soc_sb_append_json_str(&sb, soc_cell(&res, i, 0));
		soc_sb_append(&sb, ",\"name\":");
		soc_sb_append_json_str(&sb, soc_cell(&res, i, 1));
		soc_sb_append(&sb, ",\"image\":");
		soc_sb_append_json_str_or_null(&sb, soc_cell(&res, i, 2));
		soc_sb_append(&sb, ",\"username\":");
		soc_sb_append_json_str_or_null(&sb, soc_cell(&res, i, 3));
		soc_sb_appendf(&sb, ",\"streak\":%d},\"bio\":", atoi(soc_cell(&res, i, 4)));
		soc_sb_append_json_str(&sb, soc_cell(&res, i, 5));
		soc_sb_appendf(&sb, ",\"followers\":%d,\"followed\":%s,\"listening\":%s}",
		               atoi(soc_cell(&res, i, 6)),
		               soc_parse_bool(soc_cell(&res, i, 7)) ? "true" : "false",
		               ljson);
	}
	soc_sb_append(&sb, "]}");
	fb_pg_result_free(&res);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	soc_sb_free(&sb);
	return 1;
}

/* ---- Live Lounge Messages ---- */

#define MSG_REACTIONS_SQL \
	"COALESCE((SELECT json_agg(json_build_object('emoji', g.emoji, 'count', g.cnt, 'reacted', g.reacted) ORDER BY g.first_at ASC) " \
	"FROM (SELECT emoji, COUNT(*)::int AS cnt, bool_or(user_id = $1) AS reacted, MIN(created_at) AS first_at " \
	"FROM fracital_social_message_reactions WHERE message_id = m.id GROUP BY emoji) g), '[]'::json)::text"

#define MSG_SELECT \
	"SELECT m.id, m.body, COALESCE(m.song::text, ''), m.created_at::text, COALESCE(m.edited_at::text, ''), " \
	MSG_REACTIONS_SQL ", m.user_id, u.name, COALESCE(u.image, ''), COALESCE(um.username, ''), " \
	LIVE_STREAK_SQL("st") " " \
	"FROM fracital_social_messages m " \
	"JOIN \"user\" u ON u.id = m.user_id " \
	"LEFT JOIN fracital_user_meta um ON um.user_id = m.user_id " \
	"LEFT JOIN fracital_streaks st ON st.user_id = m.user_id"

static void append_message_json(soc_sb *sb, const hw_app_pg_result *res, size_t i) {
	const char *song_raw = soc_cell(res, i, 2);
	const char *song_json = (song_raw[0] == '{') ? song_raw : "null";
	const char *reacts = soc_cell(res, i, 5);
	if (reacts[0] != '[') reacts = "[]";

	soc_sb_appendf(sb, "{\"id\":%lld,\"body\":", strtoll(soc_cell(res, i, 0), NULL, 10));
	soc_sb_append_json_str(sb, soc_cell(res, i, 1));
	soc_sb_appendf(sb, ",\"song\":%s,\"at\":", song_json);
	soc_sb_append_json_str(sb, soc_cell(res, i, 3));
	soc_sb_append(sb, ",\"editedAt\":");
	soc_sb_append_json_str_or_null(sb, soc_cell(res, i, 4));
	soc_sb_appendf(sb, ",\"reactions\":%s,\"user\":{\"id\":", reacts);
	soc_sb_append_json_str(sb, soc_cell(res, i, 6));
	soc_sb_append(sb, ",\"name\":");
	soc_sb_append_json_str(sb, soc_cell(res, i, 7));
	soc_sb_append(sb, ",\"image\":");
	soc_sb_append_json_str_or_null(sb, soc_cell(res, i, 8));
	soc_sb_append(sb, ",\"username\":");
	soc_sb_append_json_str_or_null(sb, soc_cell(res, i, 9));
	soc_sb_appendf(sb, ",\"streak\":%d}}", atoi(soc_cell(res, i, 10)));
}

static int handle_messages_list(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;

	char after_q[24] = { 0 };
	(void)fb_query_param(req->query, "after", after_q, sizeof(after_q));
	long long after = soc_is_digits(after_q) ? strtoll(after_q, NULL, 10) : 0;

	hw_app_pg_result res;
	int qrc;
	if (after > 0) {
		const char *p[2] = { user.id, after_q };
		qrc = fb_pg_exec(st->host,
		                 MSG_SELECT " WHERE m.created_at > NOW() - interval '24 hours' AND m.id > $2::bigint ORDER BY m.id ASC LIMIT 50",
		                 2, p, &res);
	} else {
		const char *p[1] = { user.id };
		qrc = fb_pg_exec(st->host,
		                 "SELECT * FROM (" MSG_SELECT
		                 " WHERE m.created_at > NOW() - interval '24 hours' ORDER BY m.id DESC LIMIT 50) sub ORDER BY id ASC",
		                 1, p, &res);
	}
	if (qrc != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"messages\":[],\"ttlHours\":24}");
		return 1;
	}

	soc_sb sb;
	soc_sb_init(&sb, 1024);
	soc_sb_append(&sb, "{\"messages\":[");
	for (size_t i = 0; i < res.row_count; i++) {
		if (i > 0) soc_sb_append_n(&sb, ",", 1);
		append_message_json(&sb, &res, i);
	}
	soc_sb_append(&sb, "],\"ttlHours\":24}");
	fb_pg_result_free(&res);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	soc_sb_free(&sb);
	return 1;
}

static int handle_messages_post(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;

	char *body = soc_alloc_body(req, 4096U, resp);
	if (!body) return 1;

	char text[SOC_MESSAGE_MAX + 64] = { 0 };
	if (fb_json_get_string(body, "body", text, sizeof(text)) == 1) {
		soc_trim_inplace(text);
		if (strlen(text) > SOC_MESSAGE_MAX) {
			free(body);
			fb_http_set_json(resp, 400, "{\"error\":\"Messages are 1 to 500 characters\"}");
			return 1;
		}
	}

	soc_sb song_sb;
	soc_sb_init(&song_sb, 256);
	int song_rc = parse_song_field(body, 1, &song_sb);
	free(body);
	if (song_rc < 0) {
		soc_sb_free(&song_sb);
		fb_http_set_json(resp, 400, "{\"error\":\"Messages are 1 to 500 characters\"}");
		return 1;
	}
	if (!text[0] && song_rc == 0) {
		soc_sb_free(&song_sb);
		fb_http_set_json(resp, 400, "{\"error\":\"Messages are 1 to 500 characters\"}");
		return 1;
	}
	if (hit_rate(st->host, g_msg_rate, &g_msg_used, user.id, SOC_RATE_GAP_MS, SOC_RATE_PER_MIN)) {
		soc_sb_free(&song_sb);
		fb_http_set_json(resp, 429, "{\"error\":\"You're sending messages too fast\"}");
		return 1;
	}

	const char *ip[3] = { user.id, text, (song_rc == 1) ? song_sb.data : "" };
	hw_app_pg_result ires;
	int irc = fb_pg_exec(st->host,
	                     "INSERT INTO fracital_social_messages (user_id, body, song) "
	                     "VALUES ($1, $2, NULLIF($3, '')::jsonb) RETURNING id::text",
	                     3, ip, &ires);
	soc_sb_free(&song_sb);
	if (irc != 0 || ires.row_count == 0) {
		fb_pg_result_free(&ires);
		fb_http_set_json(resp, 500, "{\"error\":\"Failed to send message\"}");
		return 1;
	}
	char msg_id[32];
	snprintf(msg_id, sizeof(msg_id), "%s", soc_cell(&ires, 0, 0));
	fb_pg_result_free(&ires);

	const char *fp[2] = { user.id, msg_id };
	hw_app_pg_result fres;
	if (fb_pg_exec(st->host, MSG_SELECT " WHERE m.id = $2::bigint LIMIT 1", 2, fp, &fres) != 0 || fres.row_count == 0) {
		fb_pg_result_free(&fres);
		fb_http_set_json(resp, 200, "{\"message\":null}");
		return 1;
	}

	soc_sb sb;
	soc_sb_init(&sb, 512);
	soc_sb_append(&sb, "{\"message\":");
	append_message_json(&sb, &fres, 0);
	soc_sb_append_n(&sb, "}", 1);
	fb_pg_result_free(&fres);

	/* src/server/social.ts returns 200 on POST /api/me/social/messages */
	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	soc_sb_free(&sb);
	return 1;
}

static int handle_message_patch(fb_mod_state *st, const hw_app_http_req *req,
                                const char *id, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	if (!soc_is_digits(id)) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}
	char *body = soc_alloc_body(req, 2048U, resp);
	if (!body) return 1;
	char text[SOC_MESSAGE_MAX + 64] = { 0 };
	int ok = fb_json_get_string(body, "body", text, sizeof(text));
	free(body);
	soc_trim_inplace(text);
	if (!ok || !text[0] || strlen(text) > SOC_MESSAGE_MAX) {
		fb_http_set_json(resp, 400, "{\"error\":\"Messages are 1 to 500 characters\"}");
		return 1;
	}

	const char *up[3] = { id, user.id, text };
	hw_app_pg_result ures;
	int found = (fb_pg_exec(st->host,
	                        "UPDATE fracital_social_messages SET body = $3, edited_at = NOW() "
	                        "WHERE id = $1::bigint AND user_id = $2 AND created_at > NOW() - interval '24 hours' RETURNING id",
	                        3, up, &ures) == 0 && ures.row_count > 0);
	fb_pg_result_free(&ures);
	if (!found) {
		fb_http_set_json(resp, 403, "{\"error\":\"You can only edit your own messages\"}");
		return 1;
	}

	const char *fp[2] = { user.id, id };
	hw_app_pg_result fres;
	if (fb_pg_exec(st->host, MSG_SELECT " WHERE m.id = $2::bigint LIMIT 1", 2, fp, &fres) != 0 || fres.row_count == 0) {
		fb_pg_result_free(&fres);
		fb_http_set_json(resp, 200, "{\"message\":null}");
		return 1;
	}
	soc_sb sb;
	soc_sb_init(&sb, 512);
	soc_sb_append(&sb, "{\"message\":");
	append_message_json(&sb, &fres, 0);
	soc_sb_append_n(&sb, "}", 1);
	fb_pg_result_free(&fres);
	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	soc_sb_free(&sb);
	return 1;
}

static int handle_message_reactions(fb_mod_state *st, const hw_app_http_req *req,
                                    const char *id, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	if (!soc_is_digits(id)) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}
	char *body = soc_alloc_body(req, 256U, resp);
	if (!body) return 1;
	char emoji[32] = { 0 };
	int ok = fb_json_get_string(body, "emoji", emoji, sizeof(emoji));
	free(body);
	soc_trim_inplace(emoji);
	if (!ok || !emoji[0] || strlen(emoji) > 16) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid emoji\"}");
		return 1;
	}

	const char *cp[1] = { id };
	hw_app_pg_result cres;
	if (fb_pg_exec(st->host,
	               "SELECT id FROM fracital_social_messages WHERE id = $1::bigint AND created_at > NOW() - interval '24 hours' LIMIT 1",
	               1, cp, &cres) != 0 || cres.row_count == 0) {
		fb_pg_result_free(&cres);
		fb_http_set_json(resp, 404, "{\"error\":\"Message not found\"}");
		return 1;
	}
	fb_pg_result_free(&cres);

	const char *rp[3] = { id, user.id, emoji };
	hw_app_pg_result dres;
	int deleted = (fb_pg_exec(st->host,
	                          "DELETE FROM fracital_social_message_reactions WHERE message_id = $1::bigint AND user_id = $2 AND emoji = $3 RETURNING message_id",
	                          3, rp, &dres) == 0 && dres.row_count > 0);
	fb_pg_result_free(&dres);
	if (!deleted) {
		hw_app_pg_result ires;
		(void)fb_pg_exec(st->host,
		                 "INSERT INTO fracital_social_message_reactions (message_id, user_id, emoji) "
		                 "VALUES ($1::bigint, $2, $3) ON CONFLICT DO NOTHING",
		                 3, rp, &ires);
		fb_pg_result_free(&ires);
	}

	const char *fp[2] = { user.id, id };
	hw_app_pg_result fres;
	const char *reacts = "[]";
	if (fb_pg_exec(st->host, "SELECT " MSG_REACTIONS_SQL " FROM fracital_social_messages m WHERE m.id = $2::bigint",
	               2, fp, &fres) == 0 && fres.row_count > 0 && soc_cell(&fres, 0, 0)[0] == '[') {
		reacts = soc_cell(&fres, 0, 0);
	}
	soc_sb sb;
	soc_sb_init(&sb, strlen(reacts) + 32);
	soc_sb_appendf(&sb, "{\"reactions\":%s}", reacts);
	fb_pg_result_free(&fres);
	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	soc_sb_free(&sb);
	return 1;
}

static int handle_message_delete(fb_mod_state *st, const hw_app_http_req *req,
                                 const char *id, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	if (!soc_is_digits(id)) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}
	int is_admin = fb_accounts_is_admin(&user);
	const char *p[2] = { id, user.id };
	hw_app_pg_result res;
	int rc = is_admin
		? fb_pg_exec(st->host, "DELETE FROM fracital_social_messages WHERE id = $1::bigint RETURNING id", 1, p, &res)
		: fb_pg_exec(st->host, "DELETE FROM fracital_social_messages WHERE id = $1::bigint AND user_id = $2 RETURNING id", 2, p, &res);
	int ok = (rc == 0 && res.row_count > 0);
	fb_pg_result_free(&res);
	fb_http_set_json(resp, ok ? 200 : 404, ok ? "{\"ok\":true}" : "{\"error\":\"Message not found\"}");
	return 1;
}

/* ---- Listening Now / Share / Status ---- */

static int handle_listening_get(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;

	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "SELECT s.user_id, u.name, COALESCE(u.image, ''), COALESCE(um.username, ''), "
	               LIVE_STREAK_SQL("st") ", s.song::text, s.updated_at::text "
	               "FROM fracital_social_status s "
	               "JOIN \"user\" u ON u.id = s.user_id "
	               "LEFT JOIN fracital_user_meta um ON um.user_id = s.user_id "
	               "LEFT JOIN fracital_streaks st ON st.user_id = s.user_id "
	               "WHERE s.share AND s.song IS NOT NULL AND s.updated_at > NOW() - interval '3 minutes' "
	               "ORDER BY s.updated_at DESC LIMIT 50",
	               0, NULL, &res) != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"listening\":[]}");
		return 1;
	}

	soc_sb sb;
	soc_sb_init(&sb, 512);
	soc_sb_append(&sb, "{\"listening\":[");
	for (size_t i = 0; i < res.row_count; i++) {
		if (i > 0) soc_sb_append_n(&sb, ",", 1);
		const char *sraw = soc_cell(&res, i, 5);
		const char *sjson = (sraw[0] == '{') ? sraw : "null";
		soc_sb_append(&sb, "{\"user\":{\"id\":");
		soc_sb_append_json_str(&sb, soc_cell(&res, i, 0));
		soc_sb_append(&sb, ",\"name\":");
		soc_sb_append_json_str(&sb, soc_cell(&res, i, 1));
		soc_sb_append(&sb, ",\"image\":");
		soc_sb_append_json_str_or_null(&sb, soc_cell(&res, i, 2));
		soc_sb_append(&sb, ",\"username\":");
		soc_sb_append_json_str_or_null(&sb, soc_cell(&res, i, 3));
		soc_sb_appendf(&sb, ",\"streak\":%d},\"song\":%s,\"at\":", atoi(soc_cell(&res, i, 4)), sjson);
		soc_sb_append_json_str(&sb, soc_cell(&res, i, 6));
		soc_sb_append_n(&sb, "}", 1);
	}
	soc_sb_append(&sb, "]}");
	fb_pg_result_free(&res);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	soc_sb_free(&sb);
	return 1;
}

static int handle_share_get(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	const char *p[1] = { user.id };
	hw_app_pg_result res;
	int share = 0;
	if (fb_pg_exec(st->host, "SELECT share FROM fracital_social_status WHERE user_id = $1 LIMIT 1",
	               1, p, &res) == 0 && res.row_count > 0) {
		share = soc_parse_bool(soc_cell(&res, 0, 0));
	}
	fb_pg_result_free(&res);
	fb_http_set_json(resp, 200, share ? "{\"share\":true}" : "{\"share\":false}");
	return 1;
}

static int handle_share_put(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	char *body = soc_alloc_body(req, 256U, resp);
	if (!body) return 1;
	const char *vs = NULL, *ve = NULL;
	if (fb_json_find_field(body, "share", &vs, &ve) != 1) {
		free(body);
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}
	int share = fb_json_get_bool(body, "share", 0);
	free(body);

	const char *p[2] = { user.id, share ? "true" : "false" };
	hw_app_pg_result res;
	(void)fb_pg_exec(st->host,
	                 "INSERT INTO fracital_social_status (user_id, share, song, updated_at) "
	                 "VALUES ($1, ($2 = 'true'), NULL, NOW()) "
	                 "ON CONFLICT (user_id) DO UPDATE SET share = ($2 = 'true'), "
	                 "song = CASE WHEN ($2 = 'true') THEN fracital_social_status.song ELSE NULL END, updated_at = NOW()",
	                 2, p, &res);
	fb_pg_result_free(&res);
	fb_http_set_json(resp, 200, share ? "{\"share\":true}" : "{\"share\":false}");
	return 1;
}

static int handle_status_post(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	char *body = soc_alloc_body(req, 2048U, resp);
	if (!body) return 1;

	soc_sb song_sb;
	soc_sb_init(&song_sb, 256);
	int song_rc = parse_song_field(body, 0, &song_sb);
	free(body);
	if (song_rc < 0) {
		soc_sb_free(&song_sb);
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}

	const char *p[2] = { user.id, (song_rc == 1) ? song_sb.data : "" };
	hw_app_pg_result res;
	(void)fb_pg_exec(st->host,
	                 "UPDATE fracital_social_status SET song = NULLIF($2, '')::jsonb, updated_at = NOW() "
	                 "WHERE user_id = $1 AND share",
	                 2, p, &res);
	fb_pg_result_free(&res);
	soc_sb_free(&song_sb);
	fb_http_set_json(resp, 200, "{\"ok\":true}");
	return 1;
}

/* ---- Router ---- */

int fb_social_on_http(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	if (!st || !req || !req->path || !req->method || !resp) return 0;
	const char *path = req->path;
	const char *method = req->method;

	if (strncmp(path, "/api/me/social/", 15) != 0) return 0;
	const char *sub = path + 15;

	/* Posts */
	if (strcmp(sub, "posts") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_posts_list(st, req, resp);
		if (strcasecmp(method, "POST") == 0) return handle_posts_create(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strncmp(sub, "posts/", 6) == 0 && sub[6] != '\0') {
		const char *rest = sub + 6;
		const char *slash = strchr(rest, '/');
		if (!slash) {
			if (strcasecmp(method, "DELETE") == 0) return handle_post_delete(st, req, rest, resp);
			fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
			return 1;
		}
		size_t ilen = (size_t)(slash - rest);
		if (ilen > 0 && ilen < 32) {
			char pid[32];
			memcpy(pid, rest, ilen);
			pid[ilen] = '\0';
			const char *act = slash + 1;
			if (strcmp(act, "like") == 0) {
				if (strcasecmp(method, "POST") == 0) return handle_post_like(st, req, pid, 1, resp);
				if (strcasecmp(method, "DELETE") == 0) return handle_post_like(st, req, pid, 0, resp);
				fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
				return 1;
			}
			if (strcmp(act, "replies") == 0) {
				if (strcasecmp(method, "GET") == 0) return handle_post_replies_list(st, req, pid, resp);
				if (strcasecmp(method, "POST") == 0) return handle_post_reply_create(st, req, pid, resp);
				fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
				return 1;
			}
			if (strncmp(act, "replies/", 8) == 0 && act[8] != '\0') {
				if (strcasecmp(method, "DELETE") == 0) return handle_post_reply_delete(st, req, act + 8, resp);
				fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
				return 1;
			}
		}
	}

	/* DMs */
	if (strcmp(sub, "dms") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_dms_list(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strcmp(sub, "dms/retention") == 0) {
		if (strcasecmp(method, "PUT") == 0) return handle_dms_retention_put(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strncmp(sub, "dms/", 4) == 0 && sub[4] != '\0') {
		const char *rest = sub + 4;
		const char *slash = strchr(rest, '/');
		if (!slash) {
			if (strcasecmp(method, "GET") == 0) return handle_dms_thread_get(st, req, rest, resp);
			if (strcasecmp(method, "POST") == 0) return handle_dms_send(st, req, rest, resp);
			if (strcasecmp(method, "PATCH") == 0) return handle_dm_patch(st, req, rest, resp);
			if (strcasecmp(method, "DELETE") == 0) return handle_dm_delete(st, req, rest, resp);
			fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
			return 1;
		}
		size_t ilen = (size_t)(slash - rest);
		if (ilen > 0 && ilen < 32 && strcmp(slash + 1, "reactions") == 0) {
			char did[32];
			memcpy(did, rest, ilen);
			did[ilen] = '\0';
			if (strcasecmp(method, "POST") == 0) return handle_dm_reactions(st, req, did, resp);
			fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
			return 1;
		}
	}

	/* People */
	if (strcmp(sub, "people") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_people_list(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	/* Lounge messages */
	if (strcmp(sub, "messages") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_messages_list(st, req, resp);
		if (strcasecmp(method, "POST") == 0) return handle_messages_post(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strncmp(sub, "messages/", 9) == 0 && sub[9] != '\0') {
		const char *rest = sub + 9;
		const char *slash = strchr(rest, '/');
		if (!slash) {
			if (strcasecmp(method, "PATCH") == 0) return handle_message_patch(st, req, rest, resp);
			if (strcasecmp(method, "DELETE") == 0) return handle_message_delete(st, req, rest, resp);
			fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
			return 1;
		}
		size_t ilen = (size_t)(slash - rest);
		if (ilen > 0 && ilen < 32 && strcmp(slash + 1, "reactions") == 0) {
			char mid[32];
			memcpy(mid, rest, ilen);
			mid[ilen] = '\0';
			if (strcasecmp(method, "POST") == 0) return handle_message_reactions(st, req, mid, resp);
			fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
			return 1;
		}
	}

	/* Listening / Share / Status */
	if (strcmp(sub, "listening") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_listening_get(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strcmp(sub, "share") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_share_get(st, req, resp);
		if (strcasecmp(method, "PUT") == 0) return handle_share_put(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strcmp(sub, "status") == 0) {
		if (strcasecmp(method, "POST") == 0) return handle_status_post(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	return 0;
}

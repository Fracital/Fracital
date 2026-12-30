/*
 * fracital_db_extras.c - Promos (/api/promo, /api/me/promos*), For-You & telemetry
 * (/api/game-event, /api/for-you, /api/play-event), Artist Panel & Claims
 * /api/artist-profile/, /api/me/artist-panel, /api/me/claims, /api/me/artist-invites,
 * Billing (/api/billing/return, /api/me/billing/{checkout,portal,sync}),
 * ListenBrainz (/api/me/listenbrainz), and Stats (/api/me/stats/{tracks,artist}).
 */
#define _POSIX_C_SOURCE 200809L

#include "fracital_api.h"
#include "fracital_accounts.h"
#include "module_internal.h"

#include <ctype.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <time.h>

#include <openssl/evp.h>
#include <openssl/rand.h>

#define FB_HTTP_RESP_MAX (256U * 1024U)

/* ---- Dynamic string builder (local to this TU) ---- */

typedef struct ex_sb {
	char *data;
	size_t len;
	size_t cap;
	int oom;
} ex_sb;

static void ex_sb_init(ex_sb *sb, size_t init_cap) {
	sb->len = 0;
	sb->cap = init_cap > 64 ? init_cap : 256;
	sb->data = malloc(sb->cap);
	sb->oom = (sb->data == NULL);
	if (sb->data) sb->data[0] = '\0';
}

static void ex_sb_free(ex_sb *sb) {
	free(sb->data);
	sb->data = NULL;
	sb->len = 0;
	sb->cap = 0;
}

static int ex_sb_reserve(ex_sb *sb, size_t extra) {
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

static void ex_sb_append_n(ex_sb *sb, const char *s, size_t n) {
	if (!s || n == 0 || ex_sb_reserve(sb, n) != 0) return;
	memcpy(sb->data + sb->len, s, n);
	sb->len += n;
	sb->data[sb->len] = '\0';
}

static void ex_sb_append(ex_sb *sb, const char *s) {
	if (s) ex_sb_append_n(sb, s, strlen(s));
}

static void ex_sb_appendf(ex_sb *sb, const char *fmt, ...) {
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
	if (ex_sb_reserve(sb, (size_t)need) != 0) {
		va_end(ap2);
		return;
	}
	vsnprintf(sb->data + sb->len, (size_t)need + 1, fmt, ap2);
	va_end(ap2);
	sb->len += (size_t)need;
}

static void ex_sb_append_json_str(ex_sb *sb, const char *s) {
	if (!s) {
		ex_sb_append(sb, "\"\"");
		return;
	}
	size_t slen = strlen(s);
	size_t worst = slen * 6 + 3;
	if (ex_sb_reserve(sb, worst) != 0) return;
	size_t wrote = fb_json_escape(s, sb->data + sb->len, sb->cap - sb->len);
	sb->data[sb->len + wrote] = '\0';
	if (ex_sb_reserve(sb, wrote + 2) != 0) return;
	memmove(sb->data + sb->len + 1, sb->data + sb->len, wrote);
	sb->data[sb->len] = '"';
	sb->data[sb->len + 1 + wrote] = '"';
	sb->len += wrote + 2;
	sb->data[sb->len] = '\0';
}

static void ex_sb_append_json_str_or_null(ex_sb *sb, const char *s) {
	if (!s || !s[0]) {
		ex_sb_append(sb, "null");
		return;
	}
	ex_sb_append_json_str(sb, s);
}

static const char *ex_cell(const hw_app_pg_result *res, size_t r, size_t c) {
	if (!res || r >= res->row_count || c >= res->rows[r].col_count) return "";
	return res->rows[r].cols[c] ? res->rows[r].cols[c] : "";
}

static int ex_parse_bool(const char *v) {
	if (!v || !v[0]) return 0;
	return (v[0] == 't' || v[0] == 'T' || strcmp(v, "1") == 0 || strcasecmp(v, "true") == 0);
}

static void ex_trim_inplace(char *s) {
	if (!s) return;
	size_t len = strlen(s);
	size_t start = 0;
	while (start < len && isspace((unsigned char)s[start])) start++;
	size_t end = len;
	while (end > start && isspace((unsigned char)s[end - 1])) end--;
	if (start > 0 && end > start) memmove(s, s + start, end - start);
	s[end - start] = '\0';
}

static char *ex_alloc_body(const hw_app_http_req *req, size_t max_bytes, hw_app_http_resp *resp) {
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

static int ex_is_digits(const char *s) {
	if (!s || !s[0]) return 0;
	for (const char *p = s; *p; p++) {
		if (!isdigit((unsigned char)*p)) return 0;
	}
	return 1;
}

static int ex_is_valid_id(const char *s, size_t max_len) {
	if (!s || !s[0]) return 0;
	size_t n = strlen(s);
	if (n == 0 || n > max_len) return 0;
	for (size_t i = 0; i < n; i++) {
		unsigned char c = (unsigned char)s[i];
		if (!(isalnum(c) || c == '-' || c == '_' || c == '.' || c == ':')) return 0;
	}
	return 1;
}

static int require_auth(const fb_host_api *host, const hw_app_http_req *req,
                        hw_app_http_resp *resp, fb_account_user *u) {
	int rc = fb_accounts_authenticate_req(host, req, u, NULL);
	if (rc == 1) return 1;
	if (rc == -2) fb_http_set_json(resp, 403, "{\"error\":\"This account has been banned\"}");
	else if (rc == -1) fb_http_set_json(resp, 503, "{\"error\":\"Accounts unavailable\",\"code\":\"accounts_unavailable\"}");
	else fb_http_set_json(resp, 401, "{\"error\":\"Not signed in\"}");
	return 0;
}

static void ex_url_encode(const char *src, char *dst, size_t cap) {
	static const char hex[] = "0123456789ABCDEF";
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

static void ex_artist_key(const char *artist, char *out, size_t cap) {
	size_t w = 0;
	for (const unsigned char *p = (const unsigned char *)artist; *p && w + 1 < cap; p++) {
		if (isalnum(*p)) out[w++] = (char)tolower(*p);
	}
	out[w] = '\0';
}

/* ---- 1. Promos (/api/promo, /api/me/promos, /api/me/promos/:id/claim) ---- */

static void format_reward_label(const char *rtype, int reward_days, const char *btitle, const char *ctitle,
                                char *out, size_t cap) {
	if (strcmp(rtype, "badge") == 0) {
		snprintf(out, cap, "Badge: %s", btitle[0] ? btitle : "Promo Badge");
	} else if (strcmp(rtype, "custom") == 0) {
		snprintf(out, cap, "%s", ctitle[0] ? ctitle : "Special Prize");
	} else {
		snprintf(out, cap, "%d day%s of Premium", reward_days > 0 ? reward_days : 7,
		         (reward_days == 1) ? "" : "s");
	}
}

typedef struct promo_trig {
	char type[16];     /* streak | time | action | drop */
	int target;
	char action[32];   /* songs_played | games_played | comments_posted | store_published | account_linked */
	char claim_mode[16]; /* checkin | signup */
} promo_trig;

static size_t parse_promo_triggers(const char *json_arr, int fallback_days, promo_trig *out, size_t max_trigs) {
	size_t n = 0;
	if (json_arr && json_arr[0] == '[') {
		const char *p = json_arr + 1;
		while (*p && n < max_trigs) {
			while (*p && *p != '{' && *p != ']') p++;
			if (*p != '{') break;
			const char *start = p;
			int depth = 0, in_str = 0, esc = 0;
			while (*p) {
				char ch = *p;
				if (in_str) {
					if (esc) esc = 0;
					else if (ch == '\\') esc = 1;
					else if (ch == '"') in_str = 0;
				} else {
					if (ch == '"') in_str = 1;
					else if (ch == '{') depth++;
					else if (ch == '}') {
						depth--;
						if (depth == 0) {
							p++;
							break;
						}
					}
				}
				p++;
			}
			size_t len = (size_t)(p - start);
			char *obj = malloc(len + 1);
			if (!obj) break;
			memcpy(obj, start, len);
			obj[len] = '\0';

			promo_trig t;
			memset(&t, 0, sizeof(t));
			(void)fb_json_get_string(obj, "type", t.type, sizeof(t.type));
			int64_t val = 0;
			if (strcmp(t.type, "streak") == 0) {
				(void)fb_json_get_int64(obj, "days", &val);
				t.target = (val > 0) ? (int)val : (fallback_days > 0 ? fallback_days : 5);
			} else if (strcmp(t.type, "time") == 0) {
				(void)fb_json_get_int64(obj, "minutes", &val);
				t.target = (val > 0) ? (int)val : 30;
			} else if (strcmp(t.type, "action") == 0) {
				(void)fb_json_get_string(obj, "action", t.action, sizeof(t.action));
				(void)fb_json_get_int64(obj, "target", &val);
				t.target = (val > 0) ? (int)val : 1;
			} else if (strcmp(t.type, "drop") == 0) {
				(void)fb_json_get_string(obj, "claimMode", t.claim_mode, sizeof(t.claim_mode));
				if (!t.claim_mode[0]) snprintf(t.claim_mode, sizeof(t.claim_mode), "checkin");
				t.target = 1;
			} else {
				free(obj);
				continue;
			}
			free(obj);
			out[n++] = t;
		}
	}
	if (n == 0) {
		memset(&out[0], 0, sizeof(out[0]));
		snprintf(out[0].type, sizeof(out[0].type), "streak");
		out[0].target = (fallback_days > 0) ? fallback_days : 5;
		n = 1;
	}
	return n;
}

static int eval_single_trigger(const fb_host_api *host, const promo_trig *t, const char *user_id,
                               const char *since_iso, const char *until_iso, int manual_claim,
                               int *current_out, char *label_out, size_t label_cap) {
	int cur = 0;
	int met = 0;
	const char *since = since_iso[0] ? since_iso : "1970-01-01T00:00:00Z";
	const char *until = until_iso[0] ? until_iso : "2999-01-01T00:00:00Z";

	if (strcmp(t->type, "streak") == 0) {
		const char *p[2] = { user_id, since };
		hw_app_pg_result res;
		if (fb_pg_exec(host,
		               "SELECT CASE WHEN s.last_day >= ((NOW() AT TIME ZONE 'America/New_York')::date - "
		               "CASE EXTRACT(isodow FROM (NOW() AT TIME ZONE 'America/New_York')::date) WHEN 1 THEN 3 WHEN 7 THEN 2 ELSE 1 END) "
		               "THEN GREATEST(0, LEAST(s.current, (s.last_day - ($2::timestamptz AT TIME ZONE 'America/New_York')::date) + 1)) ELSE 0 END "
		               "FROM fracital_streaks s WHERE s.user_id = $1 LIMIT 1",
		               2, p, &res) == 0 && res.row_count > 0) {
			cur = atoi(ex_cell(&res, 0, 0));
		}
		fb_pg_result_free(&res);
		if (cur > t->target) cur = t->target;
		met = (cur >= t->target);
		snprintf(label_out, label_cap, "%d-day streak", t->target);
	} else if (strcmp(t->type, "time") == 0) {
		const char *p[2] = { user_id, since };
		hw_app_pg_result res;
		if (fb_pg_exec(host,
		               "SELECT COALESCE(FLOOR(active_seconds / 60.0), 0)::int FROM fracital_promo_progress WHERE promo_id <> '' AND user_id = $1 LIMIT 1",
		               1, p, &res) == 0 && res.row_count > 0) {
			cur = atoi(ex_cell(&res, 0, 0));
		}
		fb_pg_result_free(&res);
		met = (cur >= t->target);
		snprintf(label_out, label_cap, "%d min active", t->target);
	} else if (strcmp(t->type, "action") == 0) {
		const char *p[3] = { user_id, since, until };
		const char *sql = NULL;
		if (strcmp(t->action, "songs_played") == 0) {
			sql = "SELECT COUNT(*)::int FROM music_play_events WHERE user_id = $1 AND at >= $2::timestamptz AND at <= $3::timestamptz";
			snprintf(label_out, label_cap, "Play %d song%s", t->target, t->target == 1 ? "" : "s");
		} else if (strcmp(t->action, "games_played") == 0) {
			sql = "SELECT COUNT(*)::int FROM game_play_events WHERE user_id = $1 AND at >= $2::timestamptz AND at <= $3::timestamptz";
			snprintf(label_out, label_cap, "Play %d game%s", t->target, t->target == 1 ? "" : "s");
		} else if (strcmp(t->action, "comments_posted") == 0) {
			sql = "SELECT COUNT(*)::int FROM fracital_comments WHERE user_id = $1 AND created_at >= $2::timestamptz AND created_at <= $3::timestamptz";
			snprintf(label_out, label_cap, "Post %d comment%s", t->target, t->target == 1 ? "" : "s");
		} else if (strcmp(t->action, "store_published") == 0) {
			sql = "SELECT COUNT(*)::int FROM fracital_store_items WHERE user_id = $1 AND status = 'published' AND created_at >= $2::timestamptz AND created_at <= $3::timestamptz";
			snprintf(label_out, label_cap, "Publish %d store item%s", t->target, t->target == 1 ? "" : "s");
		} else {
			sql = "SELECT ((SELECT COUNT(*)::int FROM \"account\" WHERE \"userId\" = $1 AND \"providerId\" <> 'credential') + "
			      "(SELECT COUNT(*)::int FROM fracital_listenbrainz WHERE user_id = $1 AND token <> ''))::int";
			snprintf(label_out, label_cap, "Link an account");
		}
		hw_app_pg_result res;
		if (fb_pg_exec(host, sql, (strcmp(t->action, "account_linked") == 0) ? 1 : 3, p, &res) == 0 &&
		    res.row_count > 0) {
			cur = atoi(ex_cell(&res, 0, 0));
		}
		fb_pg_result_free(&res);
		if (cur > t->target) cur = t->target;
		met = (cur >= t->target);
	} else {
		/* drop */
		int is_signup = (strcmp(t->claim_mode, "signup") == 0);
		if (is_signup) {
			const char *p[2] = { user_id, since };
			hw_app_pg_result res;
			if (fb_pg_exec(host, "SELECT 1 FROM \"user\" WHERE id = $1 AND \"createdAt\" >= $2::timestamptz LIMIT 1",
			               2, p, &res) == 0 && res.row_count > 0) {
				cur = 1;
				met = 1;
			}
			fb_pg_result_free(&res);
			snprintf(label_out, label_cap, "Sign up during window");
		} else {
			cur = manual_claim ? 1 : 0;
			met = manual_claim ? 1 : 0;
			snprintf(label_out, label_cap, "Check in to claim");
		}
	}
	*current_out = cur;
	return met;
}

static int handle_public_promo_get(fb_mod_state *st, hw_app_http_resp *resp) {
	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "SELECT p.id, p.title, p.subtitle, p.accent, p.mode, p.slots, p.days, "
	               "p.reward_days, p.unlimited_slots, p.match_logic, COALESCE(p.triggers::text, '[]'), "
	               "p.reward_type, COALESCE(p.badge_title, ''), COALESCE(p.custom_title, ''), "
	               "COALESCE(p.ends_at::text, ''), COALESCE(p.starts_at::text, p.updated_at::text), "
	               "COALESCE(floor(extract(epoch from COALESCE(p.starts_at, p.updated_at)) * 1000)::bigint::text, ''), "
	               "(SELECT COUNT(*) FROM fracital_promo_winners w WHERE w.promo_id = p.id)::int AS winner_count, "
	               "(SELECT COUNT(*) FROM fracital_promo_entries e WHERE e.promo_id = p.id)::int AS entry_count "
	               "FROM fracital_promos p "
	               "WHERE p.show_on_home AND NOT p.filled "
	               "AND (p.status = 'running' OR p.active OR (p.status = 'scheduled' AND p.starts_at <= NOW())) "
	               "AND (p.starts_at IS NULL OR p.starts_at <= NOW()) "
	               "AND (p.ends_at IS NULL OR p.ends_at > NOW()) "
	               "ORDER BY p.created_at DESC",
	               0, NULL, &res) != 0 || res.row_count == 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"promo\":null,\"promos\":[]}");
		return 1;
	}

	ex_sb list_sb;
	ex_sb_init(&list_sb, 1024);
	ex_sb first_sb;
	ex_sb_init(&first_sb, 512);
	int count = 0;

	for (size_t i = 0; i < res.row_count; i++) {
		const char *id = ex_cell(&res, i, 0);
		const char *mode = strcmp(ex_cell(&res, i, 4), "raffle") == 0 ? "raffle" : "instant";
		int slots = atoi(ex_cell(&res, i, 5));
		int days = atoi(ex_cell(&res, i, 6));
		int rdays = atoi(ex_cell(&res, i, 7));
		int unlim = (strcmp(mode, "raffle") == 0) ? 0 : ex_parse_bool(ex_cell(&res, i, 8));
		int wcount = atoi(ex_cell(&res, i, 17));
		int ecount = atoi(ex_cell(&res, i, 18));
		if (strcmp(mode, "instant") == 0 && !unlim && wcount >= slots) continue;

		promo_trig trigs[8];
		size_t tn = parse_promo_triggers(ex_cell(&res, i, 10), days, trigs, 8);
		int need = days;
		int has_checkin = 0;
		for (size_t k = 0; k < tn; k++) {
			if (strcmp(trigs[k].type, "streak") == 0) need = trigs[k].target;
			if (strcmp(trigs[k].type, "drop") == 0 && strcmp(trigs[k].claim_mode, "checkin") == 0) has_checkin = 1;
		}
		char rlabel[160];
		format_reward_label(ex_cell(&res, i, 11), rdays, ex_cell(&res, i, 12), ex_cell(&res, i, 13), rlabel, sizeof(rlabel));

		char run_key[160];
		const char *ms = ex_cell(&res, i, 16);
		snprintf(run_key, sizeof(run_key), "%s:%s", id, ms[0] ? ms : ex_cell(&res, i, 15));

		ex_sb item;
		ex_sb_init(&item, 512);
		ex_sb_append(&item, "{\"id\":");
		ex_sb_append_json_str(&item, id);
		ex_sb_append(&item, ",\"runKey\":");
		ex_sb_append_json_str(&item, run_key);
		ex_sb_append(&item, ",\"title\":");
		ex_sb_append_json_str(&item, ex_cell(&res, i, 1)[0] ? ex_cell(&res, i, 1) : "Streak promo");
		ex_sb_append(&item, ",\"subtitle\":");
		ex_sb_append_json_str(&item, ex_cell(&res, i, 2));
		ex_sb_append(&item, ",\"accent\":");
		ex_sb_append_json_str(&item, ex_cell(&res, i, 3)[0] ? ex_cell(&res, i, 3) : "#fb74fe");
		ex_sb_appendf(&item, ",\"mode\":\"%s\",\"rewardType\":", mode);
		ex_sb_append_json_str(&item, ex_cell(&res, i, 11)[0] ? ex_cell(&res, i, 11) : "premium");
		ex_sb_appendf(&item, ",\"rewardDays\":%d,\"rewardLabel\":", rdays);
		ex_sb_append_json_str(&item, rlabel);
		ex_sb_append(&item, ",\"ruleSummary\":");
		ex_sb_append_json_str(&item, ex_cell(&res, i, 2));
		ex_sb_appendf(&item, ",\"hasCheckinDrop\":%s,\"slots\":%d,\"unlimitedSlots\":%s,\"slotsLeft\":",
		              has_checkin ? "true" : "false", slots, unlim ? "true" : "false");
		if (unlim) ex_sb_append(&item, "null");
		else ex_sb_appendf(&item, "%d", (slots > wcount) ? (slots - wcount) : 0);
		ex_sb_appendf(&item, ",\"entryCount\":%d,\"endsAt\":", ecount);
		ex_sb_append_json_str_or_null(&item, ex_cell(&res, i, 14));
		ex_sb_appendf(&item, ",\"need\":%d}", need);

		if (count == 0 && !item.oom) ex_sb_append(&first_sb, item.data);
		if (count > 0) ex_sb_append_n(&list_sb, ",", 1);
		if (!item.oom) ex_sb_append(&list_sb, item.data);
		ex_sb_free(&item);
		count++;
	}
	fb_pg_result_free(&res);

	ex_sb out;
	ex_sb_init(&out, list_sb.len + first_sb.len + 64);
	ex_sb_append(&out, "{\"promo\":");
	ex_sb_append(&out, (count > 0 && first_sb.data && first_sb.data[0]) ? first_sb.data : "null");
	ex_sb_append(&out, ",\"promos\":[");
	ex_sb_append(&out, list_sb.data ? list_sb.data : "");
	ex_sb_append(&out, "]}");
	ex_sb_free(&list_sb);
	ex_sb_free(&first_sb);

	fb_http_set_json(resp, out.oom ? 500 : 200, out.oom ? "{\"error\":\"Out of memory\"}" : out.data);
	ex_sb_free(&out);
	return 1;
}

static int build_user_promos_json(const fb_host_api *host, const char *user_id, const char *filter_id,
                                  ex_sb *list_out, ex_sb *match_out) {
	const char *p[1] = { user_id };
	hw_app_pg_result res;
	if (fb_pg_exec(host,
	               "SELECT p.id, p.title, p.subtitle, p.accent, p.mode, p.status, p.active, p.filled, "
	               "COALESCE(p.starts_at::text, ''), COALESCE(p.ends_at::text, ''), p.slots, p.days, p.reward_days, "
	               "p.unlimited_slots, p.match_logic, COALESCE(p.triggers::text, '[]'), p.reward_type, "
	               "COALESCE(p.badge_title, ''), COALESCE(p.custom_title, ''), COALESCE(p.custom_instructions, ''), "
	               "COALESCE(p.created_at::text, ''), "
	               "(SELECT COUNT(*) FROM fracital_promo_winners w WHERE w.promo_id = p.id)::int AS winner_count, "
	               "(SELECT COUNT(*) FROM fracital_promo_entries e WHERE e.promo_id = p.id)::int AS entry_count, "
	               "COALESCE(me.entered_at::text, ''), COALESCE(mw.won_at::text, ''), "
	               "COALESCE(mw.fulfilled, false), COALESCE(mw.claim_contact, '') "
	               "FROM fracital_promos p "
	               "LEFT JOIN fracital_promo_entries me ON me.promo_id = p.id AND me.user_id = $1 "
	               "LEFT JOIN fracital_promo_winners mw ON mw.promo_id = p.id AND mw.user_id = $1 "
	               "WHERE mw.won_at IS NOT NULL OR me.entered_at IS NOT NULL OR ("
	               "NOT p.filled AND (p.status = 'running' OR p.active OR (p.status = 'scheduled' AND p.starts_at <= NOW())) "
	               "AND (p.starts_at IS NULL OR p.starts_at <= NOW()) AND (p.ends_at IS NULL OR p.ends_at > NOW())) "
	               "ORDER BY (mw.won_at IS NOT NULL) ASC, p.created_at DESC",
	               1, p, &res) != 0) {
		fb_pg_result_free(&res);
		return 0;
	}

	int count = 0;
	for (size_t i = 0; i < res.row_count; i++) {
		const char *id = ex_cell(&res, i, 0);
		const char *mode = strcmp(ex_cell(&res, i, 4), "raffle") == 0 ? "raffle" : "instant";
		const char *status = ex_cell(&res, i, 5);
		int p_active = ex_parse_bool(ex_cell(&res, i, 6));
		int filled = ex_parse_bool(ex_cell(&res, i, 7));
		const char *starts_at = ex_cell(&res, i, 8);
		const char *ends_at = ex_cell(&res, i, 9);
		int slots = atoi(ex_cell(&res, i, 10));
		int days = atoi(ex_cell(&res, i, 11));
		int rdays = atoi(ex_cell(&res, i, 12));
		int unlim = (strcmp(mode, "raffle") == 0) ? 0 : ex_parse_bool(ex_cell(&res, i, 13));
		const char *ml = strcmp(ex_cell(&res, i, 14), "any") == 0 ? "any" : "all";
		int wcount = atoi(ex_cell(&res, i, 21));
		int ecount = atoi(ex_cell(&res, i, 22));
		const char *entered_at = ex_cell(&res, i, 23);
		const char *won_at = ex_cell(&res, i, 24);
		int fulfilled = ex_parse_bool(ex_cell(&res, i, 25));
		const char *claim_contact = ex_cell(&res, i, 26);

		int live = (!filled && (strcmp(status, "running") == 0 || p_active || strcmp(status, "scheduled") == 0));
		int slots_left = unlim ? -1 : (slots > wcount ? slots - wcount : 0);
		if (!won_at[0] && !entered_at[0] && (!live || (strcmp(mode, "instant") == 0 && !unlim && slots_left <= 0))) {
			continue;
		}

		promo_trig trigs[8];
		size_t tn = parse_promo_triggers(ex_cell(&res, i, 15), days, trigs, 8);
		const char *since = starts_at[0] ? starts_at : ex_cell(&res, i, 20);

		ex_sb trig_sb;
		ex_sb_init(&trig_sb, 512);
		ex_sb_append_n(&trig_sb, "[", 1);
		int any_manual = 0, all_manual = 1;
		for (size_t k = 0; k < tn; k++) {
			int cur = 0;
			char lbl[120] = { 0 };
			int met = eval_single_trigger(host, &trigs[k], user_id, since, ends_at, 0, &cur, lbl, sizeof(lbl));
			int met_onclick = (met || (strcmp(trigs[k].type, "drop") == 0 && strcmp(trigs[k].claim_mode, "checkin") == 0));
			if (met_onclick) any_manual = 1;
			else all_manual = 0;

			if (k > 0) ex_sb_append_n(&trig_sb, ",", 1);
			ex_sb_append(&trig_sb, "{\"trigger\":{\"type\":");
			ex_sb_append_json_str(&trig_sb, trigs[k].type);
			if (strcmp(trigs[k].type, "streak") == 0) ex_sb_appendf(&trig_sb, ",\"days\":%d", trigs[k].target);
			else if (strcmp(trigs[k].type, "time") == 0) ex_sb_appendf(&trig_sb, ",\"minutes\":%d", trigs[k].target);
			else if (strcmp(trigs[k].type, "action") == 0) {
				ex_sb_append(&trig_sb, ",\"action\":");
				ex_sb_append_json_str(&trig_sb, trigs[k].action);
				ex_sb_appendf(&trig_sb, ",\"target\":%d", trigs[k].target);
			} else {
				ex_sb_append(&trig_sb, ",\"claimMode\":");
				ex_sb_append_json_str(&trig_sb, trigs[k].claim_mode);
			}
			ex_sb_appendf(&trig_sb, "},\"label\":");
			ex_sb_append_json_str(&trig_sb, lbl);
			ex_sb_appendf(&trig_sb, ",\"current\":%d,\"target\":%d,\"met\":%s}",
			              cur, trigs[k].target, met ? "true" : "false");
		}
		ex_sb_append_n(&trig_sb, "]", 1);

		int manual_qual = (strcmp(ml, "any") == 0) ? any_manual : all_manual;
		int can_claim = (strcmp(mode, "raffle") == 0)
		                    ? (!won_at[0] && !entered_at[0] && live && manual_qual)
		                    : (!won_at[0] && live && manual_qual);
		char rlabel[160];
		format_reward_label(ex_cell(&res, i, 16), rdays, ex_cell(&res, i, 17), ex_cell(&res, i, 18), rlabel, sizeof(rlabel));

		ex_sb item;
		ex_sb_init(&item, 512);
		ex_sb_append(&item, "{\"id\":");
		ex_sb_append_json_str(&item, id);
		ex_sb_append(&item, ",\"title\":");
		ex_sb_append_json_str(&item, ex_cell(&res, i, 1)[0] ? ex_cell(&res, i, 1) : "Streak promo");
		ex_sb_append(&item, ",\"subtitle\":");
		ex_sb_append_json_str(&item, ex_cell(&res, i, 2));
		ex_sb_append(&item, ",\"accent\":");
		ex_sb_append_json_str(&item, ex_cell(&res, i, 3)[0] ? ex_cell(&res, i, 3) : "#fb74fe");
		ex_sb_appendf(&item, ",\"mode\":\"%s\",\"rewardType\":", mode);
		ex_sb_append_json_str(&item, ex_cell(&res, i, 16)[0] ? ex_cell(&res, i, 16) : "premium");
		ex_sb_append(&item, ",\"rewardLabel\":");
		ex_sb_append_json_str(&item, rlabel);
		ex_sb_append(&item, ",\"customInstructions\":");
		ex_sb_append_json_str_or_null(&item, ex_cell(&res, i, 19));
		ex_sb_appendf(&item, ",\"matchLogic\":\"%s\",\"triggers\":%s,\"slots\":%d,\"unlimitedSlots\":%s,\"slotsLeft\":",
		              ml, trig_sb.data ? trig_sb.data : "[]", slots, unlim ? "true" : "false");
		if (unlim) ex_sb_append(&item, "null");
		else ex_sb_appendf(&item, "%d", slots_left);
		ex_sb_appendf(&item, ",\"entryCount\":%d,\"endsAt\":", ecount);
		ex_sb_append_json_str_or_null(&item, ends_at);
		ex_sb_appendf(&item, ",\"ended\":%s,\"entered\":%s,\"enteredAt\":",
		              !live ? "true" : "false",
		              (entered_at[0] || won_at[0]) ? "true" : "false");
		ex_sb_append_json_str_or_null(&item, entered_at);
		ex_sb_appendf(&item, ",\"won\":%s,\"wonAt\":", won_at[0] ? "true" : "false");
		ex_sb_append_json_str_or_null(&item, won_at);
		ex_sb_appendf(&item, ",\"fulfilled\":%s,\"claimContact\":", fulfilled ? "true" : "false");
		ex_sb_append_json_str_or_null(&item, claim_contact);
		ex_sb_appendf(&item, ",\"canClaim\":%s}", can_claim ? "true" : "false");
		ex_sb_free(&trig_sb);

		if (filter_id && match_out && strcmp(id, filter_id) == 0 && !item.oom) {
			ex_sb_append(match_out, item.data);
		}
		if (list_out) {
			if (count > 0) ex_sb_append_n(list_out, ",", 1);
			if (!item.oom) ex_sb_append(list_out, item.data);
		}
		ex_sb_free(&item);
		count++;
	}
	fb_pg_result_free(&res);
	return count;
}

static int handle_me_promos_get(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	ex_sb list;
	ex_sb_init(&list, 1024);
	(void)build_user_promos_json(st->host, user.id, NULL, &list, NULL);
	ex_sb out;
	ex_sb_init(&out, list.len + 32);
	ex_sb_append(&out, "{\"promos\":[");
	ex_sb_append(&out, list.data ? list.data : "");
	ex_sb_append(&out, "]}");
	ex_sb_free(&list);
	fb_http_set_json(resp, out.oom ? 500 : 200, out.oom ? "{\"error\":\"Out of memory\"}" : out.data);
	ex_sb_free(&out);
	return 1;
}

static int handle_me_promo_claim_post(fb_mod_state *st, const hw_app_http_req *req,
                                      const char *promo_id, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	if (!ex_is_valid_id(promo_id, 80)) {
		fb_http_set_json(resp, 404, "{\"error\":\"Promo not found\"}");
		return 1;
	}

	char contact[220] = { 0 };
	int has_contact = 0;
	if (req->body && req->body_len > 0) {
		char *body = ex_alloc_body(req, 1024U, resp);
		if (!body) return 1;
		if (fb_json_get_string(body, "contact", contact, sizeof(contact)) == 1) {
			ex_trim_inplace(contact);
			if (strlen(contact) > 200) {
				free(body);
				fb_http_set_json(resp, 400, "{\"error\":\"Contact info must be 200 characters or less\"}");
				return 1;
			}
			has_contact = 1;
		}
		free(body);
	}

	const char *pp[1] = { promo_id };
	hw_app_pg_result pres;
	if (fb_pg_exec(st->host,
	               "SELECT mode, status, active, filled, COALESCE(starts_at::text, ''), COALESCE(ends_at::text, ''), "
	               "slots, days, reward_days, unlimited_slots, match_logic, COALESCE(triggers::text, '[]'), "
	               "reward_type, COALESCE(badge_title, ''), COALESCE(badge_color, '#38bdf8'), COALESCE(created_at::text, '') "
	               "FROM fracital_promos WHERE id = $1 LIMIT 1",
	               1, pp, &pres) != 0 || pres.row_count == 0) {
		fb_pg_result_free(&pres);
		fb_http_set_json(resp, 404, "{\"error\":\"Promo not found\"}");
		return 1;
	}
	char mode[16], status[24], starts_at[64], ends_at[64], ml[8], trigs_raw[2048], rtype[24], btitle[120], bcolor[24], created_at[64];
	snprintf(mode, sizeof(mode), "%s", strcmp(ex_cell(&pres, 0, 0), "raffle") == 0 ? "raffle" : "instant");
	snprintf(status, sizeof(status), "%s", ex_cell(&pres, 0, 1));
	int active = ex_parse_bool(ex_cell(&pres, 0, 2));
	int filled = ex_parse_bool(ex_cell(&pres, 0, 3));
	snprintf(starts_at, sizeof(starts_at), "%s", ex_cell(&pres, 0, 4));
	snprintf(ends_at, sizeof(ends_at), "%s", ex_cell(&pres, 0, 5));
	int slots = atoi(ex_cell(&pres, 0, 6));
	int days = atoi(ex_cell(&pres, 0, 7));
	int rdays = atoi(ex_cell(&pres, 0, 8));
	int unlim = (strcmp(mode, "raffle") == 0) ? 0 : ex_parse_bool(ex_cell(&pres, 0, 9));
	snprintf(ml, sizeof(ml), "%s", strcmp(ex_cell(&pres, 0, 10), "any") == 0 ? "any" : "all");
	snprintf(trigs_raw, sizeof(trigs_raw), "%s", ex_cell(&pres, 0, 11));
	snprintf(rtype, sizeof(rtype), "%s", ex_cell(&pres, 0, 12));
	snprintf(btitle, sizeof(btitle), "%s", ex_cell(&pres, 0, 13));
	snprintf(bcolor, sizeof(bcolor), "%s", ex_cell(&pres, 0, 14)[0] ? ex_cell(&pres, 0, 14) : "#38bdf8");
	snprintf(created_at, sizeof(created_at), "%s", ex_cell(&pres, 0, 15));
	fb_pg_result_free(&pres);

	const char *wp[2] = { promo_id, user.id };
	hw_app_pg_result wchk;
	int already_won = (fb_pg_exec(st->host,
	                              "SELECT 1 FROM fracital_promo_winners WHERE promo_id = $1 AND user_id = $2 LIMIT 1",
	                              2, wp, &wchk) == 0 && wchk.row_count > 0);
	fb_pg_result_free(&wchk);
	if (already_won) {
		if (has_contact) {
			const char *cp[3] = { promo_id, user.id, contact };
			hw_app_pg_result ures;
			(void)fb_pg_exec(st->host,
			                 "UPDATE fracital_promo_winners SET claim_contact = NULLIF($3, '') WHERE promo_id = $1 AND user_id = $2",
			                 3, cp, &ures);
			fb_pg_result_free(&ures);
		}
		ex_sb match;
		ex_sb_init(&match, 512);
		(void)build_user_promos_json(st->host, user.id, promo_id, NULL, &match);
		ex_sb out;
		ex_sb_init(&out, match.len + 64);
		ex_sb_appendf(&out, "{\"ok\":true,\"won\":true,\"entered\":true,\"promo\":%s}",
		              (match.data && match.data[0]) ? match.data : "null");
		ex_sb_free(&match);
		fb_http_set_json(resp, out.oom ? 500 : 200, out.oom ? "{\"error\":\"Out of memory\"}" : out.data);
		ex_sb_free(&out);
		return 1;
	}

	int is_raffle = (strcmp(mode, "raffle") == 0);
	if (is_raffle) {
		hw_app_pg_result echk;
		int entered = (fb_pg_exec(st->host,
		                          "SELECT 1 FROM fracital_promo_entries WHERE promo_id = $1 AND user_id = $2 LIMIT 1",
		                          2, wp, &echk) == 0 && echk.row_count > 0);
		fb_pg_result_free(&echk);
		if (entered) {
			ex_sb match;
			ex_sb_init(&match, 512);
			(void)build_user_promos_json(st->host, user.id, promo_id, NULL, &match);
			ex_sb out;
			ex_sb_init(&out, match.len + 64);
			ex_sb_appendf(&out, "{\"ok\":true,\"won\":false,\"entered\":true,\"promo\":%s}",
			              (match.data && match.data[0]) ? match.data : "null");
			ex_sb_free(&match);
			fb_http_set_json(resp, out.oom ? 500 : 200, out.oom ? "{\"error\":\"Out of memory\"}" : out.data);
			ex_sb_free(&out);
			return 1;
		}
	}

	int live = (!filled && (strcmp(status, "running") == 0 || active || strcmp(status, "scheduled") == 0));
	if (!live) {
		fb_http_set_json(resp, 409,
		                 is_raffle ? "{\"error\":\"This giveaway isn't currently accepting entries\"}"
		                           : "{\"error\":\"This promo isn't currently active\"}");
		return 1;
	}

	promo_trig trigs[8];
	size_t tn = parse_promo_triggers(trigs_raw, days, trigs, 8);
	const char *since = starts_at[0] ? starts_at : created_at;
	int any_met = 0, all_met = 1;
	for (size_t k = 0; k < tn; k++) {
		int cur = 0;
		char lbl[120];
		if (eval_single_trigger(st->host, &trigs[k], user.id, since, ends_at, 1, &cur, lbl, sizeof(lbl))) {
			any_met = 1;
		} else {
			all_met = 0;
		}
	}
	int qualified = (strcmp(ml, "any") == 0) ? any_met : all_met;
	if (!qualified) {
		fb_http_set_json(resp, 400,
		                 is_raffle ? "{\"error\":\"You haven't met the requirements to enter this giveaway yet\"}"
		                           : "{\"error\":\"You haven't met the requirements for this promo yet\"}");
		return 1;
	}

	if (is_raffle) {
		hw_app_pg_result ires;
		(void)fb_pg_exec(st->host,
		                 "INSERT INTO fracital_promo_entries (promo_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
		                 2, wp, &ires);
		fb_pg_result_free(&ires);
		ex_sb match;
		ex_sb_init(&match, 512);
		(void)build_user_promos_json(st->host, user.id, promo_id, NULL, &match);
		ex_sb out;
		ex_sb_init(&out, match.len + 64);
		ex_sb_appendf(&out, "{\"ok\":true,\"won\":false,\"entered\":true,\"promo\":%s}",
		              (match.data && match.data[0]) ? match.data : "null");
		ex_sb_free(&match);
		fb_http_set_json(resp, out.oom ? 500 : 200, out.oom ? "{\"error\":\"Out of memory\"}" : out.data);
		ex_sb_free(&out);
		return 1;
	}

	/* Instant claim */
	hw_app_pg_result cnt_res;
	int taken = 0;
	if (fb_pg_exec(st->host, "SELECT COUNT(*)::int FROM fracital_promo_winners WHERE promo_id = $1",
	               1, pp, &cnt_res) == 0 && cnt_res.row_count > 0) {
		taken = atoi(ex_cell(&cnt_res, 0, 0));
	}
	fb_pg_result_free(&cnt_res);
	if (!unlim && taken >= slots) {
		fb_http_set_json(resp, 409, "{\"error\":\"All spots for this promo are filled\"}");
		return 1;
	}

	char rstr[16];
	snprintf(rstr, sizeof(rstr), "%d", taken + 1);
	int fulfilled = (strcmp(rtype, "custom") != 0);
	const char *ins_p[5] = { promo_id, user.id, rstr, fulfilled ? "true" : "false", contact };
	hw_app_pg_result wres;
	(void)fb_pg_exec(st->host,
	                 "INSERT INTO fracital_promo_winners (promo_id, user_id, rank, won_at, fulfilled, fulfilled_at, claim_contact) "
	                 "VALUES ($1, $2, $3::int, NOW(), ($4 = 'true'), CASE WHEN ($4 = 'true') THEN NOW() ELSE NULL END, NULLIF($5, '')) "
	                 "ON CONFLICT (promo_id, user_id) DO NOTHING",
	                 5, ins_p, &wres);
	fb_pg_result_free(&wres);

	hw_app_pg_result ares;
	if (strcmp(rtype, "badge") == 0) {
		const char *bp[4] = { user.id, promo_id, btitle[0] ? btitle : "Winner", bcolor };
		(void)fb_pg_exec(st->host,
		                 "INSERT INTO fracital_user_badges (user_id, promo_id, title, color) "
		                 "VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
		                 4, bp, &ares);
		fb_pg_result_free(&ares);
	} else if (strcmp(rtype, "custom") != 0) {
		char dstr[16];
		snprintf(dstr, sizeof(dstr), "%d", rdays > 0 ? rdays : 7);
		const char *mp[2] = { user.id, dstr };
		(void)fb_pg_exec(st->host,
		                 "INSERT INTO fracital_user_meta (user_id, premium_until) "
		                 "VALUES ($1, NOW() + make_interval(days => $2::int)) "
		                 "ON CONFLICT (user_id) DO UPDATE SET premium_until = GREATEST(COALESCE(fracital_user_meta.premium_until, NOW()), NOW()) + make_interval(days => $2::int)",
		                 2, mp, &ares);
		fb_pg_result_free(&ares);
	}

	if (!unlim && taken + 1 >= slots) {
		(void)fb_pg_exec(st->host,
		                 "UPDATE fracital_promos SET active = false, filled = true, status = 'ended', ends_at = NOW(), updated_at = NOW() WHERE id = $1",
		                 1, pp, &ares);
		fb_pg_result_free(&ares);
	}

	ex_sb match;
	ex_sb_init(&match, 512);
	(void)build_user_promos_json(st->host, user.id, promo_id, NULL, &match);
	ex_sb out;
	ex_sb_init(&out, match.len + 64);
	ex_sb_appendf(&out, "{\"ok\":true,\"won\":true,\"entered\":false,\"promo\":%s}",
	              (match.data && match.data[0]) ? match.data : "null");
	ex_sb_free(&match);
	fb_http_set_json(resp, out.oom ? 500 : 200, out.oom ? "{\"error\":\"Out of memory\"}" : out.data);
	ex_sb_free(&out);
	return 1;
}

/* ---- 2. For-You & Play/Game Events ---- */

static int handle_game_event_post(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	char *body = ex_alloc_body(req, 2048U, resp);
	if (!body) return 1;
	char game[140] = { 0 }, title[320] = { 0 }, listener[80] = { 0 };
	int ok = (fb_json_get_string(body, "game", game, sizeof(game)) == 1 &&
	          fb_json_get_string(body, "title", title, sizeof(title)) == 1 &&
	          fb_json_get_string(body, "listener", listener, sizeof(listener)) == 1);
	free(body);
	ex_trim_inplace(game);
	ex_trim_inplace(title);
	if (!ok || !game[0] || strlen(game) > 120 || !title[0] || strlen(title) > 300 || !ex_is_valid_id(listener, 64) || strlen(listener) < 8) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}
	char key[140];
	size_t i = 0;
	for (; game[i] && i + 1 < sizeof(key); i++) key[i] = (char)tolower((unsigned char)game[i]);
	key[i] = '\0';

	fb_account_user user;
	memset(&user, 0, sizeof(user));
	int authed = (fb_accounts_authenticate_req(st->host, req, &user, NULL) == 1);

	const char *dp[2] = { listener, key };
	hw_app_pg_result dres;
	int dup = (fb_pg_exec(st->host,
	                      "SELECT 1 FROM game_play_events WHERE listener = $1 AND game_key = $2 AND at > NOW() - interval '10 minutes' LIMIT 1",
	                      2, dp, &dres) == 0 && dres.row_count > 0);
	fb_pg_result_free(&dres);

	if (!dup) {
		const char *ip[4] = { key, title, listener, authed ? user.id : "" };
		hw_app_pg_result ires;
		(void)fb_pg_exec(st->host,
		                 "INSERT INTO game_play_events (game_key, title, listener, user_id) "
		                 "VALUES ($1, $2, $3, NULLIF($4, ''))",
		                 4, ip, &ires);
		fb_pg_result_free(&ires);
	}
	fb_http_set_json(resp, 200, "{\"ok\":true}");
	return 1;
}

static int handle_play_event_post(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	char *body = ex_alloc_body(req, 2048U, resp);
	if (!body) return 1;
	char artist[320] = { 0 }, title[320] = { 0 }, listener[80] = { 0 };
	int ok = (fb_json_get_string(body, "artist", artist, sizeof(artist)) == 1 &&
	          fb_json_get_string(body, "title", title, sizeof(title)) == 1 &&
	          fb_json_get_string(body, "listener", listener, sizeof(listener)) == 1);
	free(body);
	if (!ok || !artist[0] || strlen(artist) > 300 || !title[0] || strlen(title) > 300 ||
	    !ex_is_valid_id(listener, 64) || strlen(listener) < 8) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}
	char key[320];
	ex_artist_key(artist, key, sizeof(key));
	if (!key[0]) {
		fb_http_set_json(resp, 200, "{\"ok\":false}");
		return 1;
	}

	fb_account_user user;
	memset(&user, 0, sizeof(user));
	int authed = (fb_accounts_authenticate_req(st->host, req, &user, NULL) == 1);

	const char *dp[3] = { listener, key, title };
	hw_app_pg_result dres;
	int dup = (fb_pg_exec(st->host,
	                      "SELECT 1 FROM music_play_events WHERE listener = $1 AND artist_key = $2 AND lower(title) = lower($3) AND at > NOW() - interval '10 minutes' LIMIT 1",
	                      3, dp, &dres) == 0 && dres.row_count > 0);
	fb_pg_result_free(&dres);

	if (!dup) {
		const char *ip[5] = { key, artist, title, listener, authed ? user.id : "" };
		hw_app_pg_result ires;
		(void)fb_pg_exec(st->host,
		                 "INSERT INTO music_play_events (artist_key, artist, title, listener, user_id) "
		                 "VALUES ($1, $2, $3, $4, NULLIF($5, ''))",
		                 5, ip, &ires);
		fb_pg_result_free(&ires);
	}
	fb_http_set_json(resp, 200, "{\"ok\":true}");
	return 1;
}

static int handle_for_you_get(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	char listener[80] = { 0 };
	(void)fb_query_param(req->query, "listener", listener, sizeof(listener));
	int valid_listener = (strlen(listener) >= 8 && strlen(listener) <= 64 && ex_is_valid_id(listener, 64));

	fb_account_user user;
	memset(&user, 0, sizeof(user));
	int authed = (fb_accounts_authenticate_req(st->host, req, &user, NULL) == 1);
	if (!authed && !valid_listener) {
		fb_http_set_json(resp, 200,
		                 "{\"signedIn\":false,\"music\":{\"jumpBackIn\":[],\"topArtists\":[],\"artists\":[],\"picks\":[],\"coldStart\":true},\"games\":{\"recent\":[],\"trending\":[]}}");
		return 1;
	}

	const char *who_sql = authed ? "(user_id = $1 OR listener = $2)" : "listener = $1";
	const char *p[2] = { authed ? user.id : listener, valid_listener ? listener : "" };
	int np = authed ? 2 : 1;

	char jsql[256], tsql[256], rsql[256];
	snprintf(jsql, sizeof(jsql),
	         "SELECT MIN(title), MIN(artist), COUNT(*)::int, MAX(at)::text "
	         "FROM music_play_events WHERE %s AND at > NOW() - interval '7 days' "
	         "GROUP BY artist_key, lower(title) ORDER BY MAX(at) DESC LIMIT 8",
	         who_sql);
	snprintf(tsql, sizeof(tsql),
	         "SELECT MIN(artist), COUNT(*)::int FROM music_play_events "
	         "WHERE %s AND at > NOW() - interval '30 days' GROUP BY artist_key ORDER BY COUNT(*) DESC LIMIT 6",
	         who_sql);
	snprintf(rsql, sizeof(rsql),
	         "SELECT game_key, MIN(title), COUNT(*)::int, MAX(at)::text "
	         "FROM game_play_events WHERE %s AND at > NOW() - interval '30 days' GROUP BY game_key ORDER BY MAX(at) DESC LIMIT 8",
	         who_sql);

	hw_app_pg_result jres, tres, rres, trres;
	int hj = (fb_pg_exec(st->host, jsql, np, p, &jres) == 0);
	int ht = (fb_pg_exec(st->host, tsql, np, p, &tres) == 0);
	int hr = (fb_pg_exec(st->host, rsql, np, p, &rres) == 0);
	int htr = (fb_pg_exec(st->host,
	                      "SELECT game_key, MIN(title), COUNT(DISTINCT listener)::int AS players "
	                      "FROM game_play_events WHERE at > NOW() - interval '7 days' GROUP BY game_key ORDER BY players DESC LIMIT 12",
	                      0, NULL, &trres) == 0);

	if (authed && (!hr || rres.row_count == 0)) {
		fb_pg_result_free(&rres);
		const char *up[1] = { user.id };
		hr = (fb_pg_exec(st->host,
		                 "SELECT game_key, title, 1, updated_at::text FROM fracital_game_saves WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 8",
		                 1, up, &rres) == 0);
	}

	int cold_start = !(ht && tres.row_count > 0);
	ex_sb sb;
	ex_sb_init(&sb, 1024);
	ex_sb_appendf(&sb, "{\"signedIn\":%s,\"music\":{\"jumpBackIn\":[", authed ? "true" : "false");
	if (hj) {
		for (size_t i = 0; i < jres.row_count; i++) {
			if (i > 0) ex_sb_append_n(&sb, ",", 1);
			ex_sb_append(&sb, "{\"title\":");
			ex_sb_append_json_str(&sb, ex_cell(&jres, i, 0));
			ex_sb_append(&sb, ",\"artist\":");
			ex_sb_append_json_str(&sb, ex_cell(&jres, i, 1));
			ex_sb_appendf(&sb, ",\"plays\":%d,\"last\":", atoi(ex_cell(&jres, i, 2)));
			ex_sb_append_json_str(&sb, ex_cell(&jres, i, 3));
			ex_sb_append_n(&sb, "}", 1);
		}
	}
	ex_sb_append(&sb, "],\"topArtists\":[");
	if (ht) {
		for (size_t i = 0; i < tres.row_count; i++) {
			if (i > 0) ex_sb_append_n(&sb, ",", 1);
			ex_sb_append(&sb, "{\"name\":");
			ex_sb_append_json_str(&sb, ex_cell(&tres, i, 0));
			ex_sb_appendf(&sb, ",\"plays\":%d,\"picture\":\"\"}", atoi(ex_cell(&tres, i, 1)));
		}
	}
	ex_sb_appendf(&sb, "],\"artists\":[],\"picks\":[],\"coldStart\":%s},\"games\":{\"recent\":[",
	              cold_start ? "true" : "false");
	if (hr) {
		for (size_t i = 0; i < rres.row_count; i++) {
			if (i > 0) ex_sb_append_n(&sb, ",", 1);
			ex_sb_append(&sb, "{\"key\":");
			ex_sb_append_json_str(&sb, ex_cell(&rres, i, 0));
			ex_sb_append(&sb, ",\"title\":");
			ex_sb_append_json_str(&sb, ex_cell(&rres, i, 1));
			ex_sb_appendf(&sb, ",\"plays\":%d,\"last\":", atoi(ex_cell(&rres, i, 2)));
			ex_sb_append_json_str(&sb, ex_cell(&rres, i, 3));
			ex_sb_append_n(&sb, "}", 1);
		}
	}
	ex_sb_append(&sb, "],\"trending\":[");
	if (htr) {
		for (size_t i = 0; i < trres.row_count; i++) {
			if (i > 0) ex_sb_append_n(&sb, ",", 1);
			ex_sb_append(&sb, "{\"key\":");
			ex_sb_append_json_str(&sb, ex_cell(&trres, i, 0));
			ex_sb_append(&sb, ",\"title\":");
			ex_sb_append_json_str(&sb, ex_cell(&trres, i, 1));
			ex_sb_appendf(&sb, ",\"players\":%d}", atoi(ex_cell(&trres, i, 2)));
		}
	}
	ex_sb_append(&sb, "]}}");

	fb_pg_result_free(&jres);
	fb_pg_result_free(&tres);
	fb_pg_result_free(&rres);
	fb_pg_result_free(&trres);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	ex_sb_free(&sb);
	return 1;
}

/* ---- 3. Artists, Artist Panel, Claims, Invites ---- */

static void append_artist_profile_json(ex_sb *sb, const hw_app_pg_result *res) {
	const char *photos = ex_cell(res, 0, 5);
	if (photos[0] != '[') photos = "[]";
	const char *font = ex_cell(res, 0, 7);
	if (font[0] != '{') font = "null";
	const char *links = ex_cell(res, 0, 8);
	if (links[0] != '[') links = "null";
	const char *pick = ex_cell(res, 0, 9);
	if (pick[0] != '{') pick = "null";

	ex_sb_append(sb, "{\"artistId\":");
	ex_sb_append_json_str(sb, ex_cell(res, 0, 0));
	ex_sb_append(sb, ",\"name\":");
	ex_sb_append_json_str(sb, ex_cell(res, 0, 1));
	ex_sb_appendf(&*sb, ",\"verified\":%s,\"bio\":", ex_parse_bool(ex_cell(res, 0, 2)) ? "true" : "false");
	ex_sb_append_json_str_or_null(sb, ex_cell(res, 0, 3));
	ex_sb_append(sb, ",\"banner\":");
	ex_sb_append_json_str_or_null(sb, ex_cell(res, 0, 4));
	ex_sb_appendf(sb, ",\"photos\":%s,\"logo\":", photos);
	ex_sb_append_json_str_or_null(sb, ex_cell(res, 0, 6));
	ex_sb_appendf(sb, ",\"font\":%s,\"links\":%s,\"pick\":%s,\"announcement\":", font, links, pick);
	ex_sb_append_json_str_or_null(sb, ex_cell(res, 0, 10));
	ex_sb_append(sb, ",\"updatedAt\":");
	ex_sb_append_json_str_or_null(sb, ex_cell(res, 0, 11));
	ex_sb_append_n(sb, "}", 1);
}

static int role_rank(const char *r) {
	if (strcmp(r, "owner") == 0) return 3;
	if (strcmp(r, "admin") == 0) return 2;
	if (strcmp(r, "editor") == 0) return 1;
	return 0;
}

static int get_page_role(const fb_host_api *host, const fb_account_user *u,
                         const char *artist_id, char role_out[16]) {
	role_out[0] = '\0';
	const char *p[2] = { artist_id, u->id };
	hw_app_pg_result res;
	if (fb_pg_exec(host, "SELECT role FROM artist_members WHERE artist_id = $1 AND user_id = $2 LIMIT 1",
	               2, p, &res) == 0 && res.row_count > 0) {
		snprintf(role_out, 16, "%s", ex_cell(&res, 0, 0));
	}
	fb_pg_result_free(&res);
	if (!role_out[0] && fb_accounts_is_admin(u)) snprintf(role_out, 16, "admin");
	return role_rank(role_out);
}

static int handle_artist_profile_get(fb_mod_state *st, const char *artist_id, hw_app_http_resp *resp) {
	fb_http_add_header(resp, "Cache-Control: no-cache");
	if (!ex_is_valid_id(artist_id, 100)) {
		fb_http_set_json(resp, 200, "{\"profile\":null}");
		return 1;
	}
	const char *p[1] = { artist_id };
	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "SELECT artist_id, name, verified, COALESCE(bio, ''), COALESCE(banner, ''), "
	               "COALESCE(photos::text, '[]'), COALESCE(logo, ''), COALESCE(font::text, ''), "
	               "COALESCE(links::text, ''), COALESCE(pick::text, ''), COALESCE(announcement, ''), COALESCE(updated_at::text, '') "
	               "FROM artist_profiles WHERE artist_id = $1 LIMIT 1",
	               1, p, &res) != 0 || res.row_count == 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"profile\":null}");
		return 1;
	}
	ex_sb sb;
	ex_sb_init(&sb, 1024);
	ex_sb_append(&sb, "{\"profile\":");
	append_artist_profile_json(&sb, &res);
	ex_sb_append_n(&sb, "}", 1);
	fb_pg_result_free(&res);
	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	ex_sb_free(&sb);
	return 1;
}

static int handle_me_artist_panel_list(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	int is_admin = fb_accounts_is_admin(&user);

	const char *p[1] = { user.id };
	hw_app_pg_result pres, cres;
	int hp = (fb_pg_exec(st->host,
	                     "SELECT m.artist_id, m.role, COALESCE(p.name, ''), COALESCE(p.verified, false), "
	                     "COALESCE(p.logo, p.photos->>0, p.banner, '') "
	                     "FROM artist_members m LEFT JOIN artist_profiles p ON p.artist_id = m.artist_id "
	                     "WHERE m.user_id = $1 ORDER BY p.name",
	                     1, p, &pres) == 0);
	int hc = (fb_pg_exec(st->host,
	                     "SELECT id, artist_id, artist_name, status, role_title, COALESCE(admin_note, ''), "
	                     "created_at::text, COALESCE(reviewed_at::text, '') "
	                     "FROM artist_claims WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50",
	                     1, p, &cres) == 0);

	ex_sb sb;
	ex_sb_init(&sb, 1024);
	ex_sb_appendf(&sb, "{\"isAdmin\":%s,\"pages\":[", is_admin ? "true" : "false");
	if (hp) {
		for (size_t i = 0; i < pres.row_count; i++) {
			if (i > 0) ex_sb_append_n(&sb, ",", 1);
			ex_sb_append(&sb, "{\"artistId\":");
			ex_sb_append_json_str(&sb, ex_cell(&pres, i, 0));
			ex_sb_append(&sb, ",\"role\":");
			ex_sb_append_json_str(&sb, ex_cell(&pres, i, 1));
			ex_sb_append(&sb, ",\"name\":");
			ex_sb_append_json_str(&sb, ex_cell(&pres, i, 2));
			ex_sb_appendf(&sb, ",\"verified\":%s,\"image\":", ex_parse_bool(ex_cell(&pres, i, 3)) ? "true" : "false");
			ex_sb_append_json_str_or_null(&sb, ex_cell(&pres, i, 4));
			ex_sb_append_n(&sb, "}", 1);
		}
	}
	ex_sb_append(&sb, "],\"claims\":[");
	if (hc) {
		for (size_t i = 0; i < cres.row_count; i++) {
			if (i > 0) ex_sb_append_n(&sb, ",", 1);
			ex_sb_appendf(&sb, "{\"id\":%lld,\"artistId\":", strtoll(ex_cell(&cres, i, 0), NULL, 10));
			ex_sb_append_json_str(&sb, ex_cell(&cres, i, 1));
			ex_sb_append(&sb, ",\"artistName\":");
			ex_sb_append_json_str(&sb, ex_cell(&cres, i, 2));
			ex_sb_append(&sb, ",\"status\":");
			ex_sb_append_json_str(&sb, ex_cell(&cres, i, 3));
			ex_sb_append(&sb, ",\"roleTitle\":");
			ex_sb_append_json_str(&sb, ex_cell(&cres, i, 4));
			ex_sb_append(&sb, ",\"adminNote\":");
			ex_sb_append_json_str_or_null(&sb, ex_cell(&cres, i, 5));
			ex_sb_append(&sb, ",\"createdAt\":");
			ex_sb_append_json_str(&sb, ex_cell(&cres, i, 6));
			ex_sb_append(&sb, ",\"reviewedAt\":");
			ex_sb_append_json_str_or_null(&sb, ex_cell(&cres, i, 7));
			ex_sb_append_n(&sb, "}", 1);
		}
	}
	ex_sb_append(&sb, "]}");
	fb_pg_result_free(&pres);
	fb_pg_result_free(&cres);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	ex_sb_free(&sb);
	return 1;
}

static int handle_me_claims_post(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;

	char *body = ex_alloc_body(req, 16384U, resp);
	if (!body) return 1;
	char artist_id[120] = { 0 }, artist_name[320] = { 0 }, role_title[32] = { 0 }, contact_email[320] = { 0 };
	if (fb_json_get_string(body, "artistId", artist_id, sizeof(artist_id)) != 1 || !artist_id[0] || strlen(artist_id) > 100 ||
	    fb_json_get_string(body, "artistName", artist_name, sizeof(artist_name)) != 1 || !artist_name[0] || strlen(artist_name) > 300 ||
	    fb_json_get_string(body, "roleTitle", role_title, sizeof(role_title)) != 1 ||
	    (strcmp(role_title, "Artist") != 0 && strcmp(role_title, "Manager") != 0 &&
	     strcmp(role_title, "Label") != 0 && strcmp(role_title, "Team member") != 0) ||
	    fb_json_get_string(body, "contactEmail", contact_email, sizeof(contact_email)) != 1 ||
	    strchr(contact_email, '@') == NULL || strlen(contact_email) > 300) {
		free(body);
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}

	char *proof_raw = NULL;
	size_t plen = 0;
	if (fb_json_get_raw_alloc(body, "proofLinks", &proof_raw, &plen, 8192) != 1 || !proof_raw ||
	    proof_raw[0] != '[' || strcmp(proof_raw, "[]") == 0) {
		free(proof_raw);
		free(body);
		fb_http_set_json(resp, 400, "{\"error\":\"Add at least one official link\"}");
		return 1;
	}
	char *message = NULL;
	size_t mlen = 0;
	(void)fb_json_get_string_alloc(body, "message", &message, &mlen, 2100);
	free(body);

	const char *cp[2] = { artist_id, user.id };
	hw_app_pg_result chk;
	int is_mem = (fb_pg_exec(st->host, "SELECT 1 FROM artist_members WHERE artist_id = $1 AND user_id = $2 LIMIT 1",
	                         2, cp, &chk) == 0 && chk.row_count > 0);
	fb_pg_result_free(&chk);
	if (is_mem) {
		free(proof_raw);
		free(message);
		fb_http_set_json(resp, 409, "{\"error\":\"You already manage this page\"}");
		return 1;
	}
	int is_pend = (fb_pg_exec(st->host, "SELECT 1 FROM artist_claims WHERE artist_id = $1 AND user_id = $2 AND status = 'pending' LIMIT 1",
	                          2, cp, &chk) == 0 && chk.row_count > 0);
	fb_pg_result_free(&chk);
	if (is_pend) {
		free(proof_raw);
		free(message);
		fb_http_set_json(resp, 409, "{\"error\":\"You already have a pending claim for this artist\"}");
		return 1;
	}
	const char *rp[1] = { user.id };
	int recent = 0;
	if (fb_pg_exec(st->host, "SELECT COUNT(*)::int FROM artist_claims WHERE user_id = $1 AND created_at > NOW() - interval '1 day'",
	               1, rp, &chk) == 0 && chk.row_count > 0) {
		recent = atoi(ex_cell(&chk, 0, 0));
	}
	fb_pg_result_free(&chk);
	if (recent >= 5) {
		free(proof_raw);
		free(message);
		fb_http_set_json(resp, 429, "{\"error\":\"Too many claims today — try again tomorrow\"}");
		return 1;
	}

	const char *ip[7] = { artist_id, artist_name, user.id, role_title, contact_email, proof_raw, message ? message : "" };
	hw_app_pg_result ires;
	int irc = fb_pg_exec(st->host,
	                     "INSERT INTO artist_claims (artist_id, artist_name, user_id, role_title, contact_email, proof_links, message) "
	                     "VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7) RETURNING id",
	                     7, ip, &ires);
	long long new_id = (irc == 0 && ires.row_count > 0) ? strtoll(ex_cell(&ires, 0, 0), NULL, 10) : 0;
	fb_pg_result_free(&ires);
	free(proof_raw);
	free(message);
	if (irc != 0) {
		fb_http_set_json(resp, 500, "{\"error\":\"Failed to submit claim\"}");
		return 1;
	}
	char out[64];
	snprintf(out, sizeof(out), "{\"ok\":true,\"id\":%lld}", new_id);
	fb_http_set_json(resp, 200, out);
	return 1;
}

static int handle_me_claim_delete(fb_mod_state *st, const hw_app_http_req *req,
                                  const char *id, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	if (ex_is_digits(id)) {
		const char *p[2] = { id, user.id };
		hw_app_pg_result res;
		(void)fb_pg_exec(st->host, "DELETE FROM artist_claims WHERE id = $1::int AND user_id = $2 AND status = 'pending'",
		                 2, p, &res);
		fb_pg_result_free(&res);
	}
	fb_http_set_json(resp, 200, "{\"ok\":true}");
	return 1;
}

static int handle_me_artist_panel_get(fb_mod_state *st, const hw_app_http_req *req,
                                      const char *artist_id, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	char role[16];
	if (get_page_role(st->host, &user, artist_id, role) < 1) {
		fb_http_set_json(resp, 403, "{\"error\":\"You don't manage this page\"}");
		return 1;
	}
	const char *p[1] = { artist_id };
	hw_app_pg_result pres, mres, ires;
	int hp = (fb_pg_exec(st->host,
	                     "SELECT artist_id, name, verified, COALESCE(bio, ''), COALESCE(banner, ''), "
	                     "COALESCE(photos::text, '[]'), COALESCE(logo, ''), COALESCE(font::text, ''), "
	                     "COALESCE(links::text, ''), COALESCE(pick::text, ''), COALESCE(announcement, ''), COALESCE(updated_at::text, '') "
	                     "FROM artist_profiles WHERE artist_id = $1 LIMIT 1",
	                     1, p, &pres) == 0 && pres.row_count > 0);
	int hm = (fb_pg_exec(st->host,
	                     "SELECT m.user_id, m.role, m.created_at::text, u.name, u.email, COALESCE(u.image, '') "
	                     "FROM artist_members m JOIN \"user\" u ON u.id = m.user_id "
	                     "WHERE m.artist_id = $1 ORDER BY m.created_at",
	                     1, p, &mres) == 0);
	int hi = (fb_pg_exec(st->host,
	                     "SELECT code, role, created_at::text, expires_at::text "
	                     "FROM artist_invites WHERE artist_id = $1 AND used_by IS NULL AND expires_at > NOW() "
	                     "ORDER BY created_at DESC",
	                     1, p, &ires) == 0);

	ex_sb sb;
	ex_sb_init(&sb, 1024);
	ex_sb_appendf(&sb, "{\"role\":\"%s\",\"profile\":", role);
	if (hp) append_artist_profile_json(&sb, &pres);
	else ex_sb_append(&sb, "null");
	ex_sb_append(&sb, ",\"members\":[");
	if (hm) {
		for (size_t i = 0; i < mres.row_count; i++) {
			if (i > 0) ex_sb_append_n(&sb, ",", 1);
			const char *em = ex_cell(&mres, i, 4);
			size_t el = strlen(em);
			int ph = (el >= 15 && strcasecmp(em + el - 15, "@lastfm.invalid") == 0);
			ex_sb_append(&sb, "{\"userId\":");
			ex_sb_append_json_str(&sb, ex_cell(&mres, i, 0));
			ex_sb_append(&sb, ",\"role\":");
			ex_sb_append_json_str(&sb, ex_cell(&mres, i, 1));
			ex_sb_append(&sb, ",\"name\":");
			ex_sb_append_json_str(&sb, ex_cell(&mres, i, 3));
			ex_sb_append(&sb, ",\"email\":");
			ex_sb_append_json_str_or_null(&sb, ph ? "" : em);
			ex_sb_append(&sb, ",\"image\":");
			ex_sb_append_json_str_or_null(&sb, ex_cell(&mres, i, 5));
			ex_sb_append(&sb, ",\"since\":");
			ex_sb_append_json_str(&sb, ex_cell(&mres, i, 2));
			ex_sb_append_n(&sb, "}", 1);
		}
	}
	ex_sb_append(&sb, "],\"invites\":[");
	if (hi) {
		for (size_t i = 0; i < ires.row_count; i++) {
			if (i > 0) ex_sb_append_n(&sb, ",", 1);
			ex_sb_append(&sb, "{\"code\":");
			ex_sb_append_json_str(&sb, ex_cell(&ires, i, 0));
			ex_sb_append(&sb, ",\"role\":");
			ex_sb_append_json_str(&sb, ex_cell(&ires, i, 1));
			ex_sb_append(&sb, ",\"createdAt\":");
			ex_sb_append_json_str(&sb, ex_cell(&ires, i, 2));
			ex_sb_append(&sb, ",\"expiresAt\":");
			ex_sb_append_json_str(&sb, ex_cell(&ires, i, 3));
			ex_sb_append_n(&sb, "}", 1);
		}
	}
	ex_sb_append(&sb, "]}");
	fb_pg_result_free(&pres);
	fb_pg_result_free(&mres);
	fb_pg_result_free(&ires);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	ex_sb_free(&sb);
	return 1;
}

static int handle_me_artist_profile_put(fb_mod_state *st, const hw_app_http_req *req,
                                        const char *artist_id, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	char role[16];
	if (get_page_role(st->host, &user, artist_id, role) < 1) {
		fb_http_set_json(resp, 403, "{\"error\":\"You don't manage this page\"}");
		return 1;
	}

	char *body = ex_alloc_body(req, 65536U, resp);
	if (!body) return 1;

	char aname[320] = "Unknown Artist";
	if (fb_json_get_string(body, "name", aname, sizeof(aname)) != 1 || !aname[0]) {
		snprintf(aname, sizeof(aname), "Unknown Artist");
	}
	const char *ip[2] = { artist_id, aname };
	hw_app_pg_result ires;
	(void)fb_pg_exec(st->host,
	                 "INSERT INTO artist_profiles (artist_id, name) VALUES ($1, $2) ON CONFLICT (artist_id) DO NOTHING",
	                 2, ip, &ires);
	fb_pg_result_free(&ires);

	const char *vs = NULL, *ve = NULL;
	hw_app_pg_result ures;
	if (fb_json_find_field(body, "bio", &vs, &ve) == 1) {
		char *bio = NULL;
		size_t bl = 0;
		(void)fb_json_get_string_alloc(body, "bio", &bio, &bl, 4096);
		const char *p[3] = { artist_id, bio ? bio : "", user.id };
		(void)fb_pg_exec(st->host, "UPDATE artist_profiles SET bio = NULLIF($2, ''), updated_at = NOW(), updated_by = $3 WHERE artist_id = $1", 3, p, &ures);
		fb_pg_result_free(&ures);
		free(bio);
	}
	if (fb_json_find_field(body, "banner", &vs, &ve) == 1) {
		char val[512] = { 0 };
		(void)fb_json_get_string(body, "banner", val, sizeof(val));
		const char *p[3] = { artist_id, val, user.id };
		(void)fb_pg_exec(st->host, "UPDATE artist_profiles SET banner = NULLIF($2, ''), updated_at = NOW(), updated_by = $3 WHERE artist_id = $1", 3, p, &ures);
		fb_pg_result_free(&ures);
	}
	if (fb_json_find_field(body, "logo", &vs, &ve) == 1) {
		char val[512] = { 0 };
		(void)fb_json_get_string(body, "logo", val, sizeof(val));
		const char *p[3] = { artist_id, val, user.id };
		(void)fb_pg_exec(st->host, "UPDATE artist_profiles SET logo = NULLIF($2, ''), updated_at = NOW(), updated_by = $3 WHERE artist_id = $1", 3, p, &ures);
		fb_pg_result_free(&ures);
	}
	if (fb_json_find_field(body, "announcement", &vs, &ve) == 1) {
		char val[540] = { 0 };
		(void)fb_json_get_string(body, "announcement", val, sizeof(val));
		const char *p[3] = { artist_id, val, user.id };
		(void)fb_pg_exec(st->host, "UPDATE artist_profiles SET announcement = NULLIF($2, ''), updated_at = NOW(), updated_by = $3 WHERE artist_id = $1", 3, p, &ures);
		fb_pg_result_free(&ures);
	}
	const char *json_cols[4] = { "photos", "font", "links", "pick" };
	for (size_t k = 0; k < 4; k++) {
		char *raw = NULL;
		size_t rlen = 0;
		if (fb_json_get_raw_alloc(body, json_cols[k], &raw, &rlen, 16384) == 1 && raw) {
			char sql[160];
			snprintf(sql, sizeof(sql),
			         "UPDATE artist_profiles SET %s = CASE WHEN $2 = 'null' THEN NULL ELSE $2::jsonb END, "
			         "updated_at = NOW(), updated_by = $3 WHERE artist_id = $1",
			         json_cols[k]);
			const char *p[3] = { artist_id, raw, user.id };
			(void)fb_pg_exec(st->host, sql, 3, p, &ures);
			fb_pg_result_free(&ures);
			free(raw);
		}
	}
	free(body);
	return handle_artist_profile_get(st, artist_id, resp);
}

static const char *sniff_media_mime(const uint8_t *b, size_t n, int *is_font) {
	*is_font = 0;
	if (n >= 8 && b[0] == 0x89 && b[1] == 'P' && b[2] == 'N' && b[3] == 'G') return "image/png";
	if (n >= 3 && b[0] == 0xff && b[1] == 0xd8 && b[2] == 0xff) return "image/jpeg";
	if (n >= 6 && memcmp(b, "GIF8", 4) == 0) return "image/gif";
	if (n >= 12 && memcmp(b, "RIFF", 4) == 0 && memcmp(b + 8, "WEBP", 4) == 0) return "image/webp";
	*is_font = 1;
	if (n >= 4 && memcmp(b, "wOF2", 4) == 0) return "font/woff2";
	if (n >= 4 && memcmp(b, "wOFF", 4) == 0) return "font/woff";
	if (n >= 4 && memcmp(b, "OTTO", 4) == 0) return "font/otf";
	if (n >= 4 && ((b[0] == 0x00 && b[1] == 0x01 && b[2] == 0x00 && b[3] == 0x00) || memcmp(b, "true", 4) == 0)) {
		return "font/ttf";
	}
	return NULL;
}

static int handle_me_artist_media_post(fb_mod_state *st, const hw_app_http_req *req,
                                       const char *artist_id, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	char role[16];
	if (get_page_role(st->host, &user, artist_id, role) < 1) {
		fb_http_set_json(resp, 403, "{\"error\":\"You don't manage this page\"}");
		return 1;
	}

	char kind_q[16] = "image";
	(void)fb_query_param(req->query, "kind", kind_q, sizeof(kind_q));
	int want_font = (strcmp(kind_q, "font") == 0);
	size_t max_bytes = want_font ? (2U * 1024U * 1024U) : (5U * 1024U * 1024U);

	if (!req->body || req->body_len == 0) {
		fb_http_set_json(resp, 400, "{\"error\":\"Empty file\"}");
		return 1;
	}
	if (req->body_len > max_bytes) {
		fb_http_set_json(resp, 413, want_font ? "{\"error\":\"File too large (max 2MB)\"}" : "{\"error\":\"File too large (max 5MB)\"}");
		return 1;
	}
	int is_font = 0;
	const char *mime = sniff_media_mime((const uint8_t *)req->body, req->body_len, &is_font);
	if (!mime || (want_font ? !is_font : is_font)) {
		fb_http_set_json(resp, 415,
		                 want_font ? "{\"error\":\"Upload a .woff2, .woff, .ttf or .otf font\"}"
		                           : "{\"error\":\"Upload a PNG, JPEG, WebP or GIF image\"}");
		return 1;
	}

	const char *up[1] = { artist_id };
	hw_app_pg_result ures;
	long long used = 0;
	if (fb_pg_exec(st->host, "SELECT COALESCE(SUM(size), 0)::bigint FROM artist_media WHERE artist_id = $1",
	               1, up, &ures) == 0 && ures.row_count > 0) {
		used = strtoll(ex_cell(&ures, 0, 0), NULL, 10);
	}
	fb_pg_result_free(&ures);
	if (used + (long long)req->body_len > 60LL * 1024LL * 1024LL) {
		fb_http_set_json(resp, 413, "{\"error\":\"This page's upload storage is full (60MB)\"}");
		return 1;
	}

	uint8_t rb[12];
	if (RAND_bytes(rb, 12) != 1) {
		fb_http_set_json(resp, 500, "{\"error\":\"ID generation failed\"}");
		return 1;
	}
	char id[32];
	static const char hx[] = "0123456789abcdef";
	for (size_t i = 0; i < 12; i++) {
		id[i * 2] = hx[rb[i] >> 4];
		id[i * 2 + 1] = hx[rb[i] & 0x0F];
	}
	id[24] = '\0';

	char *hex_bytes = malloc(req->body_len * 2 + 3);
	if (!hex_bytes) {
		fb_http_set_json(resp, 500, "{\"error\":\"Out of memory\"}");
		return 1;
	}
	hex_bytes[0] = '\\';
	hex_bytes[1] = 'x';
	const uint8_t *raw = (const uint8_t *)req->body;
	for (size_t i = 0; i < req->body_len; i++) {
		hex_bytes[2 + i * 2] = hx[raw[i] >> 4];
		hex_bytes[2 + i * 2 + 1] = hx[raw[i] & 0x0F];
	}
	hex_bytes[2 + req->body_len * 2] = '\0';

	char size_str[24];
	snprintf(size_str, sizeof(size_str), "%zu", req->body_len);
	const char *ip[6] = { id, artist_id, mime, hex_bytes, size_str, user.id };
	hw_app_pg_result ires;
	int irc = fb_pg_exec(st->host,
	                     "INSERT INTO artist_media (id, artist_id, mime, bytes, size, created_by) "
	                     "VALUES ($1, $2, $3, $4::bytea, $5::int, $6)",
	                     6, ip, &ires);
	fb_pg_result_free(&ires);
	free(hex_bytes);
	if (irc != 0) {
		fb_http_set_json(resp, 500, "{\"error\":\"Failed to upload\"}");
		return 1;
	}
	char out[128];
	snprintf(out, sizeof(out), "{\"url\":\"/api/artist-media/%s\",\"mime\":\"%s\"}", id, mime);
	fb_http_set_json(resp, 200, out);
	return 1;
}

static int handle_me_artist_stats_get(fb_mod_state *st, const hw_app_http_req *req,
                                      const char *artist_id, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	char role[16];
	if (get_page_role(st->host, &user, artist_id, role) < 1) {
		fb_http_set_json(resp, 403, "{\"error\":\"You don't manage this page\"}");
		return 1;
	}

	const char *ap[1] = { artist_id };
	hw_app_pg_result pres;
	char akey[320] = { 0 };
	if (fb_pg_exec(st->host, "SELECT name FROM artist_profiles WHERE artist_id = $1 LIMIT 1",
	               1, ap, &pres) == 0 && pres.row_count > 0) {
		ex_artist_key(ex_cell(&pres, 0, 0), akey, sizeof(akey));
	}
	fb_pg_result_free(&pres);

	const char *kp[1] = { akey };
	hw_app_pg_result tot, top, daily, saves;
	int ht = (fb_pg_exec(st->host,
	                     "SELECT COUNT(*)::int, COUNT(*) FILTER (WHERE at > NOW() - interval '28 days')::int, "
	                     "COUNT(*) FILTER (WHERE at > NOW() - interval '7 days')::int, "
	                     "COUNT(DISTINCT listener) FILTER (WHERE at > NOW() - interval '28 days')::int, "
	                     "COUNT(DISTINCT listener)::int "
	                     "FROM music_play_events WHERE artist_key = $1",
	                     1, kp, &tot) == 0 && tot.row_count > 0);
	int htop = (fb_pg_exec(st->host,
	                       "SELECT MIN(title), COUNT(*)::int, COUNT(DISTINCT listener)::int "
	                       "FROM music_play_events WHERE artist_key = $1 AND at > NOW() - interval '28 days' "
	                       "GROUP BY lower(title) ORDER BY COUNT(*) DESC LIMIT 10",
	                       1, kp, &top) == 0);
	int hd = (fb_pg_exec(st->host,
	                     "SELECT to_char(d, 'YYYY-MM-DD'), COALESCE(COUNT(e.id), 0)::int "
	                     "FROM generate_series(current_date - 27, current_date, interval '1 day') d "
	                     "LEFT JOIN music_play_events e ON e.artist_key = $1 AND e.at::date = d::date "
	                     "GROUP BY d ORDER BY d",
	                     1, kp, &daily) == 0);
	int hs = (fb_pg_exec(st->host,
	                     "SELECT COUNT(*)::int FROM fracital_saved_artists WHERE artist_id = $1",
	                     1, ap, &saves) == 0 && saves.row_count > 0);

	ex_sb sb;
	ex_sb_init(&sb, 1024);
	ex_sb_appendf(&sb,
	              "{\"totalPlays\":%d,\"plays28\":%d,\"plays7\":%d,\"listeners28\":%d,\"listenersTotal\":%d,\"saves\":%d,\"topSongs\":[",
	              ht ? atoi(ex_cell(&tot, 0, 0)) : 0,
	              ht ? atoi(ex_cell(&tot, 0, 1)) : 0,
	              ht ? atoi(ex_cell(&tot, 0, 2)) : 0,
	              ht ? atoi(ex_cell(&tot, 0, 3)) : 0,
	              ht ? atoi(ex_cell(&tot, 0, 4)) : 0,
	              hs ? atoi(ex_cell(&saves, 0, 0)) : 0);
	if (htop) {
		for (size_t i = 0; i < top.row_count; i++) {
			if (i > 0) ex_sb_append_n(&sb, ",", 1);
			ex_sb_append(&sb, "{\"title\":");
			ex_sb_append_json_str(&sb, ex_cell(&top, i, 0));
			ex_sb_appendf(&sb, ",\"plays\":%d,\"listeners\":%d}",
			              atoi(ex_cell(&top, i, 1)), atoi(ex_cell(&top, i, 2)));
		}
	}
	ex_sb_append(&sb, "],\"daily\":[");
	if (hd) {
		for (size_t i = 0; i < daily.row_count; i++) {
			if (i > 0) ex_sb_append_n(&sb, ",", 1);
			ex_sb_append(&sb, "{\"day\":");
			ex_sb_append_json_str(&sb, ex_cell(&daily, i, 0));
			ex_sb_appendf(&sb, ",\"plays\":%d}", atoi(ex_cell(&daily, i, 1)));
		}
	}
	ex_sb_append(&sb, "]}");
	fb_pg_result_free(&tot);
	fb_pg_result_free(&top);
	fb_pg_result_free(&daily);
	fb_pg_result_free(&saves);

	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	ex_sb_free(&sb);
	return 1;
}

static int handle_me_artist_invites_post(fb_mod_state *st, const hw_app_http_req *req,
                                         const char *artist_id, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	char my_role[16];
	if (get_page_role(st->host, &user, artist_id, my_role) < 2) {
		fb_http_set_json(resp, 403, "{\"error\":\"You don't manage this page\"}");
		return 1;
	}
	char *body = ex_alloc_body(req, 512U, resp);
	if (!body) return 1;
	char role[16] = { 0 };
	int ok = fb_json_get_string(body, "role", role, sizeof(role));
	free(body);
	if (!ok || (strcmp(role, "admin") != 0 && strcmp(role, "editor") != 0)) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid role\"}");
		return 1;
	}

	uint8_t rb[9];
	if (RAND_bytes(rb, 9) != 1) {
		fb_http_set_json(resp, 500, "{\"error\":\"Failed to create invite\"}");
		return 1;
	}
	char code[24];
	int blen = EVP_EncodeBlock((unsigned char *)code, rb, 9);
	code[blen > 0 ? blen : 0] = '\0';
	for (int i = 0; code[i]; i++) {
		if (code[i] == '+') code[i] = '-';
		else if (code[i] == '/') code[i] = '_';
	}

	const char *p[4] = { code, artist_id, role, user.id };
	hw_app_pg_result res;
	int irc = fb_pg_exec(st->host,
	                     "INSERT INTO artist_invites (code, artist_id, role, created_by, expires_at) "
	                     "VALUES ($1, $2, $3, $4, NOW() + interval '7 days')",
	                     4, p, &res);
	fb_pg_result_free(&res);
	if (irc != 0) {
		fb_http_set_json(resp, 500, "{\"error\":\"Failed to create invite\"}");
		return 1;
	}
	char out[64];
	snprintf(out, sizeof(out), "{\"code\":\"%s\"}", code);
	fb_http_set_json(resp, 200, out);
	return 1;
}

static int handle_me_artist_invite_delete(fb_mod_state *st, const hw_app_http_req *req,
                                          const char *artist_id, const char *code, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	char my_role[16];
	if (get_page_role(st->host, &user, artist_id, my_role) < 2) {
		fb_http_set_json(resp, 403, "{\"error\":\"You don't manage this page\"}");
		return 1;
	}
	const char *p[2] = { code, artist_id };
	hw_app_pg_result res;
	(void)fb_pg_exec(st->host, "DELETE FROM artist_invites WHERE code = $1 AND artist_id = $2", 2, p, &res);
	fb_pg_result_free(&res);
	fb_http_set_json(resp, 200, "{\"ok\":true}");
	return 1;
}

static int handle_me_artist_member_delete(fb_mod_state *st, const hw_app_http_req *req,
                                          const char *artist_id, const char *target_id, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	char my_role[16];
	int my_rank = get_page_role(st->host, &user, artist_id, my_role);
	if (my_rank < 1) {
		fb_http_set_json(resp, 403, "{\"error\":\"You don't manage this page\"}");
		return 1;
	}
	const char *p[2] = { artist_id, target_id };
	hw_app_pg_result res;
	if (fb_pg_exec(st->host, "SELECT role FROM artist_members WHERE artist_id = $1 AND user_id = $2 LIMIT 1",
	               2, p, &res) != 0 || res.row_count == 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"ok\":true}");
		return 1;
	}
	char target_role[16];
	snprintf(target_role, sizeof(target_role), "%s", ex_cell(&res, 0, 0));
	fb_pg_result_free(&res);

	if (strcmp(target_id, user.id) != 0 && my_rank <= role_rank(target_role)) {
		fb_http_set_json(resp, 403, "{\"error\":\"You can't remove this member\"}");
		return 1;
	}
	if (strcmp(target_role, "owner") == 0) {
		fb_http_set_json(resp, 400, "{\"error\":\"The owner can't be removed — an admin can revoke the page\"}");
		return 1;
	}
	(void)fb_pg_exec(st->host, "DELETE FROM artist_members WHERE artist_id = $1 AND user_id = $2", 2, p, &res);
	fb_pg_result_free(&res);
	fb_http_set_json(resp, 200, "{\"ok\":true}");
	return 1;
}

static int handle_me_invite_get(fb_mod_state *st, const hw_app_http_req *req,
                                const char *code, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	const char *p[1] = { code };
	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "SELECT i.artist_id, i.role, COALESCE(p.name, '') "
	               "FROM artist_invites i LEFT JOIN artist_profiles p ON p.artist_id = i.artist_id "
	               "WHERE i.code = $1 AND i.used_by IS NULL AND i.expires_at > NOW() LIMIT 1",
	               1, p, &res) != 0 || res.row_count == 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 404, "{\"error\":\"This invite is invalid or expired\"}");
		return 1;
	}
	ex_sb sb;
	ex_sb_init(&sb, 256);
	ex_sb_append(&sb, "{\"artistId\":");
	ex_sb_append_json_str(&sb, ex_cell(&res, 0, 0));
	ex_sb_append(&sb, ",\"artistName\":");
	ex_sb_append_json_str_or_null(&sb, ex_cell(&res, 0, 2));
	ex_sb_append(&sb, ",\"role\":");
	ex_sb_append_json_str(&sb, ex_cell(&res, 0, 1));
	ex_sb_append_n(&sb, "}", 1);
	fb_pg_result_free(&res);
	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	ex_sb_free(&sb);
	return 1;
}

static int handle_me_invite_accept(fb_mod_state *st, const hw_app_http_req *req,
                                   const char *code, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	const char *p[2] = { code, user.id };
	hw_app_pg_result res;
	if (fb_pg_exec(st->host,
	               "UPDATE artist_invites SET used_by = $2, used_at = NOW() "
	               "WHERE code = $1 AND used_by IS NULL AND expires_at > NOW() "
	               "RETURNING artist_id, role, created_by",
	               2, p, &res) != 0 || res.row_count == 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 404, "{\"error\":\"This invite is invalid or expired\"}");
		return 1;
	}
	char aid[100], role[16], cby[80];
	snprintf(aid, sizeof(aid), "%s", ex_cell(&res, 0, 0));
	snprintf(role, sizeof(role), "%s", ex_cell(&res, 0, 1));
	snprintf(cby, sizeof(cby), "%s", ex_cell(&res, 0, 2));
	fb_pg_result_free(&res);

	const char *mp[4] = { aid, user.id, role, cby };
	hw_app_pg_result mres;
	(void)fb_pg_exec(st->host,
	                 "INSERT INTO artist_members (artist_id, user_id, role, invited_by) "
	                 "VALUES ($1, $2, $3, $4) ON CONFLICT (artist_id, user_id) DO NOTHING",
	                 4, mp, &mres);
	fb_pg_result_free(&mres);

	ex_sb sb;
	ex_sb_init(&sb, 160);
	ex_sb_append(&sb, "{\"ok\":true,\"artistId\":");
	ex_sb_append_json_str(&sb, aid);
	ex_sb_append_n(&sb, "}", 1);
	fb_http_set_json(resp, sb.oom ? 500 : 200, sb.oom ? "{\"error\":\"Out of memory\"}" : sb.data);
	ex_sb_free(&sb);
	return 1;
}

/* ---- 4. Billing (Stripe Checkout, Portal, Sync, Return) ---- */

static int billing_is_enabled(void) {
	const char *sk = getenv("STRIPE_SECRET_KEY");
	const char *pm = getenv("STRIPE_PRICE_MONTHLY");
	const char *pa = getenv("STRIPE_PRICE_ANNUAL");
	return (sk && sk[0] && pm && pm[0] && pa && pa[0]) ? 1 : 0;
}

static const char *stripe_base_url(void) {
	const char *b = getenv("STRIPE_API_BASE");
	return (b && b[0]) ? b : "https://api.stripe.com";
}

static int derive_origin(const hw_app_http_req *req, char *out, size_t cap) {
	const char *host = fb_http_get_header(req, "X-Forwarded-Host");
	if (!host || !host[0]) host = fb_http_get_header(req, "Host");
	if (!host || !host[0]) return -1;
	for (const char *p = host; *p; p++) {
		unsigned char c = (unsigned char)*p;
		if (!(isalnum(c) || c == '.' || c == '-' || c == ':')) return -1;
	}
	const char *proto = fb_http_get_header(req, "X-Forwarded-Proto");
	if (!proto || (strcmp(proto, "http") != 0 && strcmp(proto, "https") != 0)) {
		proto = (strncmp(host, "localhost", 9) == 0 || strncmp(host, "127.0.0.1", 9) == 0) ? "http" : "https";
	}
	snprintf(out, cap, "%s://%s", proto, host);
	return 0;
}

static int stripe_post(const char *path, const char *form_body, int *status_out, char *resp_buf, size_t resp_cap) {
	const char *sk = getenv("STRIPE_SECRET_KEY");
	if (!sk || !sk[0]) return -1;
	char url[512];
	snprintf(url, sizeof(url), "%s%s", stripe_base_url(), path);
	char auth_hdr[256];
	snprintf(auth_hdr, sizeof(auth_hdr), "Authorization: Bearer %s", sk);
	const char *hdrs[2] = { auth_hdr, "Content-Type: application/x-www-form-urlencoded" };
	return fb_oauth_http_request("POST", url, hdrs, 2, form_body, form_body ? strlen(form_body) : 0,
	                             status_out, resp_buf, resp_cap);
}

static int handle_billing_return(const hw_app_http_req *req, hw_app_http_resp *resp) {
	char status_q[32] = { 0 };
	(void)fb_query_param(req->query, "status", status_q, sizeof(status_q));
	int done = (strcmp(status_q, "cancel") != 0);
	fb_http_add_header(resp, "Cache-Control: no-store");
	char html[768];
	snprintf(html, sizeof(html),
	         "<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
	         "<meta name=\"robots\" content=\"noindex\"><title>%s</title>"
	         "<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px system-ui,sans-serif;background:#1e1e1e;color:#eee;text-align:center}p{color:#aaa}</style></head>"
	         "<body><div><h1>%s</h1><p>You can close this tab and go back.</p></div><script>window.close()</script></body></html>",
	         done ? "All set" : "Cancelled",
	         done ? "All set" : "Nothing was charged");
	fb_http_set_html(resp, 200, html);
	return 1;
}

static int handle_billing_checkout(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	if (!billing_is_enabled()) {
		fb_http_set_json(resp, 503, "{\"error\":\"Payments aren't set up on this server\"}");
		return 1;
	}
	char *body = ex_alloc_body(req, 512U, resp);
	if (!body) return 1;
	char plan[16] = { 0 };
	int pok = fb_json_get_string(body, "plan", plan, sizeof(plan));
	free(body);
	if (!pok || (strcmp(plan, "monthly") != 0 && strcmp(plan, "annual") != 0)) {
		fb_http_set_json(resp, 400, "{\"error\":\"Invalid request\"}");
		return 1;
	}

	char origin[256];
	if (derive_origin(req, origin, sizeof(origin)) != 0) {
		fb_http_set_json(resp, 400, "{\"error\":\"Open Fracital on one of its own addresses to subscribe\"}");
		return 1;
	}

	const char *up[1] = { user.id };
	hw_app_pg_result bres, mres;
	int has_sub = (fb_pg_exec(st->host,
	                          "SELECT status FROM fracital_billing WHERE user_id = $1 AND status IN ('active', 'trialing', 'past_due') LIMIT 1",
	                          1, up, &bres) == 0 && bres.row_count > 0);
	char cust_id[128] = { 0 };
	fb_pg_result_free(&bres);
	if (has_sub) {
		fb_http_set_json(resp, 409, "{\"error\":\"You already have a subscription. Manage it instead.\",\"manage\":true}");
		return 1;
	}
	int adm_prem = 0, had_prem = user.had_premium;
	if (fb_pg_exec(st->host, "SELECT COALESCE(premium, false), COALESCE(had_premium, false) FROM fracital_user_meta WHERE user_id = $1 LIMIT 1",
	               1, up, &mres) == 0 && mres.row_count > 0) {
		adm_prem = ex_parse_bool(ex_cell(&mres, 0, 0));
		if (ex_parse_bool(ex_cell(&mres, 0, 1))) had_prem = 1;
	}
	fb_pg_result_free(&mres);
	if (adm_prem) {
		fb_http_set_json(resp, 409, "{\"error\":\"You already have Premium\"}");
		return 1;
	}

	if (fb_pg_exec(st->host, "SELECT customer_id FROM fracital_billing WHERE user_id = $1 LIMIT 1",
	               1, up, &bres) == 0 && bres.row_count > 0) {
		snprintf(cust_id, sizeof(cust_id), "%s", ex_cell(&bres, 0, 0));
	}
	fb_pg_result_free(&bres);

	if (!cust_id[0]) {
		char euid[128], ename[256], eemail[320];
		ex_url_encode(user.id, euid, sizeof(euid));
		ex_url_encode(user.name, ename, sizeof(ename));
		ex_url_encode(user.email, eemail, sizeof(eemail));
		char form[1024];
		snprintf(form, sizeof(form), "email=%s&name=%s&metadata[user_id]=%s", eemail, ename, euid);
		int status = 0;
		char *sresp = malloc(FB_HTTP_RESP_MAX);
		if (!sresp || stripe_post("/v1/customers", form, &status, sresp, FB_HTTP_RESP_MAX) != 0 ||
		    status < 200 || status >= 300 || fb_json_get_string(sresp, "id", cust_id, sizeof(cust_id)) != 1) {
			free(sresp);
			fb_http_set_json(resp, 502, "{\"error\":\"Couldn't start checkout. Try again in a moment.\"}");
			return 1;
		}
		free(sresp);
		const char *cp[2] = { user.id, cust_id };
		(void)fb_pg_exec(st->host,
		                 "INSERT INTO fracital_billing (user_id, customer_id) VALUES ($1, $2) ON CONFLICT (user_id) DO NOTHING",
		                 2, cp, &bres);
		fb_pg_result_free(&bres);
	}

	const char *price_id = (strcmp(plan, "annual") == 0) ? getenv("STRIPE_PRICE_ANNUAL") : getenv("STRIPE_PRICE_MONTHLY");
	const char *coupon = getenv("STRIPE_LAUNCH_COUPON");
	int launch = (strcmp(plan, "annual") == 0 && coupon && coupon[0] && !had_prem);

	char ecust[160], euid[128], eprice[160], esuc[512], ecan[512], ecoup[160];
	ex_url_encode(cust_id, ecust, sizeof(ecust));
	ex_url_encode(user.id, euid, sizeof(euid));
	ex_url_encode(price_id, eprice, sizeof(eprice));
	char suc_url[320], can_url[320];
	snprintf(suc_url, sizeof(suc_url), "%s/api/billing/return?status=success", origin);
	snprintf(can_url, sizeof(can_url), "%s/api/billing/return?status=cancel", origin);
	ex_url_encode(suc_url, esuc, sizeof(esuc));
	ex_url_encode(can_url, ecan, sizeof(ecan));

	ex_sb form;
	ex_sb_init(&form, 1024);
	ex_sb_appendf(&form,
	              "mode=subscription&customer=%s&client_reference_id=%s"
	              "&line_items[0][price]=%s&line_items[0][quantity]=1"
	              "&subscription_data[metadata][user_id]=%s&subscription_data[metadata][plan]=%s"
	              "&success_url=%s&cancel_url=%s",
	              ecust, euid, eprice, euid, plan, esuc, ecan);
	if (launch) {
		ex_url_encode(coupon, ecoup, sizeof(ecoup));
		ex_sb_appendf(&form, "&discounts[0][coupon]=%s", ecoup);
	}

	int status = 0;
	char *sresp = malloc(FB_HTTP_RESP_MAX);
	char session_url[1024] = { 0 };
	int hrc = (!form.oom && sresp) ? stripe_post("/v1/checkout/sessions", form.data, &status, sresp, FB_HTTP_RESP_MAX) : -1;
	ex_sb_free(&form);
	if (hrc != 0 || status < 200 || status >= 300 || fb_json_get_string(sresp, "url", session_url, sizeof(session_url)) != 1) {
		free(sresp);
		fb_http_set_json(resp, 502, "{\"error\":\"Couldn't start checkout. Try again in a moment.\"}");
		return 1;
	}
	free(sresp);

	ex_sb out;
	ex_sb_init(&out, 256);
	ex_sb_append(&out, "{\"url\":");
	ex_sb_append_json_str(&out, session_url);
	ex_sb_append_n(&out, "}", 1);
	fb_http_set_json(resp, out.oom ? 500 : 200, out.oom ? "{\"error\":\"Out of memory\"}" : out.data);
	ex_sb_free(&out);
	return 1;
}

static int handle_billing_portal(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;
	const char *sk = getenv("STRIPE_SECRET_KEY");
	if (!sk || !sk[0]) {
		fb_http_set_json(resp, 503, "{\"error\":\"Payments aren't set up on this server\"}");
		return 1;
	}
	char origin[256];
	if (derive_origin(req, origin, sizeof(origin)) != 0) {
		fb_http_set_json(resp, 400, "{\"error\":\"Open Fracital on one of its own addresses to manage your subscription\"}");
		return 1;
	}
	const char *up[1] = { user.id };
	hw_app_pg_result bres;
	char cust_id[128] = { 0 };
	if (fb_pg_exec(st->host, "SELECT customer_id FROM fracital_billing WHERE user_id = $1 LIMIT 1",
	               1, up, &bres) == 0 && bres.row_count > 0) {
		snprintf(cust_id, sizeof(cust_id), "%s", ex_cell(&bres, 0, 0));
	}
	fb_pg_result_free(&bres);
	if (!cust_id[0]) {
		fb_http_set_json(resp, 404, "{\"error\":\"You don't have a subscription yet\"}");
		return 1;
	}

	char ecust[160], eret[512], ret_url[320];
	snprintf(ret_url, sizeof(ret_url), "%s/api/billing/return?status=success", origin);
	ex_url_encode(cust_id, ecust, sizeof(ecust));
	ex_url_encode(ret_url, eret, sizeof(eret));
	ex_sb form;
	ex_sb_init(&form, 512);
	ex_sb_appendf(&form, "customer=%s&return_url=%s", ecust, eret);
	const char *cfg = getenv("STRIPE_PORTAL_CONFIG");
	if (cfg && cfg[0]) {
		char ecfg[160];
		ex_url_encode(cfg, ecfg, sizeof(ecfg));
		ex_sb_appendf(&form, "&configuration=%s", ecfg);
	}

	int status = 0;
	char *sresp = malloc(FB_HTTP_RESP_MAX);
	char portal_url[1024] = { 0 };
	int hrc = (!form.oom && sresp) ? stripe_post("/v1/billing_portal/sessions", form.data, &status, sresp, FB_HTTP_RESP_MAX) : -1;
	ex_sb_free(&form);
	if (hrc != 0 || status < 200 || status >= 300 || fb_json_get_string(sresp, "url", portal_url, sizeof(portal_url)) != 1) {
		free(sresp);
		fb_http_set_json(resp, 502, "{\"error\":\"Couldn't open subscription management. Try again in a moment.\"}");
		return 1;
	}
	free(sresp);

	ex_sb out;
	ex_sb_init(&out, 256);
	ex_sb_append(&out, "{\"url\":");
	ex_sb_append_json_str(&out, portal_url);
	ex_sb_append_n(&out, "}", 1);
	fb_http_set_json(resp, out.oom ? 500 : 200, out.oom ? "{\"error\":\"Out of memory\"}" : out.data);
	ex_sb_free(&out);
	return 1;
}

static int handle_billing_sync(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;

	const char *up[1] = { user.id };
	hw_app_pg_result bres;
	char cust_id[128] = { 0 };
	if (fb_pg_exec(st->host, "SELECT customer_id FROM fracital_billing WHERE user_id = $1 LIMIT 1",
	               1, up, &bres) == 0 && bres.row_count > 0) {
		snprintf(cust_id, sizeof(cust_id), "%s", ex_cell(&bres, 0, 0));
	}
	fb_pg_result_free(&bres);

	const char *sk = getenv("STRIPE_SECRET_KEY");
	if (cust_id[0] && sk && sk[0]) {
		char ecust[160], url[512], auth_hdr[256];
		ex_url_encode(cust_id, ecust, sizeof(ecust));
		snprintf(url, sizeof(url), "%s/v1/subscriptions?customer=%s&status=all&limit=20", stripe_base_url(), ecust);
		snprintf(auth_hdr, sizeof(auth_hdr), "Authorization: Bearer %s", sk);
		const char *hdrs[1] = { auth_hdr };
		char *sresp = malloc(FB_HTTP_RESP_MAX);
		int status = 0;
		if (sresp && fb_oauth_http_request("GET", url, hdrs, 1, NULL, 0, &status, sresp, FB_HTTP_RESP_MAX) == 0 &&
		    status >= 200 && status < 300) {
			/* Parse first subscription entry from Stripe response data array if present. */
			const char *vs = NULL, *ve = NULL;
			if (fb_json_find_field(sresp, "data", &vs, &ve) == 1) {
				const char *obj = strchr(vs, '{');
				if (obj && obj < ve) {
					char sub_id[128] = { 0 }, sub_status[32] = { 0 }, price_id[128] = { 0 };
					int64_t period_end = 0, cancel_at = 0;
					(void)fb_json_get_string(obj, "id", sub_id, sizeof(sub_id));
					(void)fb_json_get_string(obj, "status", sub_status, sizeof(sub_status));
					(void)fb_json_get_int64(obj, "current_period_end", &period_end);
					(void)fb_json_get_int64(obj, "cancel_at", &cancel_at);
					if (fb_json_get_string(obj, "price", price_id, sizeof(price_id)) != 1) {
						const char *pid_pos = strstr(obj, "\"price\"");
						if (pid_pos && pid_pos < ve) (void)fb_json_get_string(pid_pos, "id", price_id, sizeof(price_id));
					}
					const char *pa = getenv("STRIPE_PRICE_ANNUAL");
					const char *pm = getenv("STRIPE_PRICE_MONTHLY");
					const char *plan = (pa && price_id[0] && strcmp(price_id, pa) == 0) ? "annual"
					                 : (pm && price_id[0] && strcmp(price_id, pm) == 0) ? "monthly" : "";
					char pe_str[24] = "", ca_str[24] = "";
					if (period_end > 0) snprintf(pe_str, sizeof(pe_str), "%lld", (long long)period_end);
					if (cancel_at > 0) snprintf(ca_str, sizeof(ca_str), "%lld", (long long)cancel_at);

					const char *sp[6] = { user.id, sub_id, sub_status, plan, pe_str, ca_str };
					hw_app_pg_result sres;
					(void)fb_pg_exec(st->host,
					                 "UPDATE fracital_billing SET subscription_id = NULLIF($2, ''), "
					                 "status = NULLIF($3, ''), plan = NULLIF($4, ''), "
					                 "current_period_end = to_timestamp(NULLIF($5, '')::double precision), "
					                 "cancel_at = to_timestamp(NULLIF($6, '')::double precision), updated_at = NOW() "
					                 "WHERE user_id = $1",
					                 6, sp, &sres);
					fb_pg_result_free(&sres);
					if (strcmp(sub_status, "active") == 0 || strcmp(sub_status, "trialing") == 0 || strcmp(sub_status, "past_due") == 0) {
						(void)fb_pg_exec(st->host,
						                 "INSERT INTO fracital_user_meta (user_id, had_premium) VALUES ($1, true) "
						                 "ON CONFLICT (user_id) DO UPDATE SET had_premium = true",
						                 1, up, &sres);
						fb_pg_result_free(&sres);
					}
					fb_role_sync_cfg rcfg;
					fb_role_sync_cfg_from_env(st->host, &rcfg);
					fb_role_sync_diff diff;
					(void)fb_discord_sync_user_roles(st->host, &rcfg, user.id, NULL, &diff);
				}
			}
		}
		free(sresp);
	}

	/* Return billingSummary */
	char status[32] = { 0 }, plan[32] = { 0 }, cpe[64] = { 0 }, ca[64] = { 0 };
	if (fb_pg_exec(st->host,
	               "SELECT COALESCE(status, ''), COALESCE(plan, ''), COALESCE(current_period_end::text, ''), COALESCE(cancel_at::text, '') "
	               "FROM fracital_billing WHERE user_id = $1 LIMIT 1",
	               1, up, &bres) == 0 && bres.row_count > 0) {
		snprintf(status, sizeof(status), "%s", ex_cell(&bres, 0, 0));
		snprintf(plan, sizeof(plan), "%s", ex_cell(&bres, 0, 1));
		snprintf(cpe, sizeof(cpe), "%s", ex_cell(&bres, 0, 2));
		snprintf(ca, sizeof(ca), "%s", ex_cell(&bres, 0, 3));
	}
	fb_pg_result_free(&bres);

	int paid = (strcmp(status, "active") == 0 || strcmp(status, "trialing") == 0 || strcmp(status, "past_due") == 0);
	ex_sb out;
	ex_sb_init(&out, 256);
	ex_sb_appendf(&out, "{\"enabled\":%s,\"subscription\":", billing_is_enabled() ? "true" : "false");
	if (paid) {
		ex_sb_append(&out, "{\"plan\":");
		ex_sb_append_json_str_or_null(&out, plan);
		ex_sb_append(&out, ",\"status\":");
		ex_sb_append_json_str(&out, status);
		ex_sb_append(&out, ",\"renewsAt\":");
		ex_sb_append_json_str_or_null(&out, ca[0] ? "" : cpe);
		ex_sb_append(&out, ",\"endsAt\":");
		ex_sb_append_json_str_or_null(&out, ca);
		ex_sb_append_n(&out, "}", 1);
	} else {
		ex_sb_append(&out, "null");
	}
	ex_sb_append_n(&out, "}", 1);
	fb_http_set_json(resp, out.oom ? 500 : 200, out.oom ? "{\"error\":\"Out of memory\"}" : out.data);
	ex_sb_free(&out);
	return 1;
}

/* ---- 5. ListenBrainz & Stats ---- */

static int handle_me_listenbrainz(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;

	if (strcasecmp(req->method, "DELETE") == 0) {
		const char *p[1] = { user.id };
		hw_app_pg_result res;
		(void)fb_pg_exec(st->host, "DELETE FROM fracital_listenbrainz WHERE user_id = $1", 1, p, &res);
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"ok\":true}");
		return 1;
	}

	char *body = ex_alloc_body(req, 512U, resp);
	if (!body) return 1;
	char token[128] = { 0 };
	int ok = fb_json_get_string(body, "token", token, sizeof(token));
	free(body);
	ex_trim_inplace(token);
	size_t tlen = strlen(token);
	int valid_tok = (ok && tlen >= 8 && tlen <= 100);
	for (size_t i = 0; valid_tok && i < tlen; i++) {
		unsigned char c = (unsigned char)token[i];
		if (!(isalnum(c) || c == '_' || c == '-')) valid_tok = 0;
	}
	if (!valid_tok) {
		fb_http_set_json(resp, 400, "{\"error\":\"Paste the user token from your ListenBrainz settings page\"}");
		return 1;
	}

	const char *lb_base = getenv("LISTENBRAINZ_API_BASE");
	if (!lb_base || !lb_base[0]) lb_base = "https://api.listenbrainz.org";
	char url[256], auth_hdr[256];
	snprintf(url, sizeof(url), "%s/1/validate-token", lb_base);
	snprintf(auth_hdr, sizeof(auth_hdr), "Authorization: Token %s", token);
	const char *hdrs[2] = { auth_hdr, "Accept: application/json" };

	char *lresp = malloc(FB_HTTP_RESP_MAX);
	int status = 0;
	if (!lresp || fb_oauth_http_request("GET", url, hdrs, 2, NULL, 0, &status, lresp, FB_HTTP_RESP_MAX) != 0 ||
	    status >= 500 || status == 0) {
		free(lresp);
		fb_http_set_json(resp, 502, "{\"error\":\"Couldn't reach ListenBrainz. Try again.\"}");
		return 1;
	}
	int is_valid = fb_json_get_bool(lresp, "valid", 0);
	char uname[128] = { 0 };
	(void)fb_json_get_string(lresp, "user_name", uname, sizeof(uname));
	free(lresp);

	if (status < 200 || status >= 300 || !is_valid || !uname[0]) {
		fb_http_set_json(resp, 400, "{\"error\":\"ListenBrainz didn't accept that token. Copy it again from your ListenBrainz settings.\"}");
		return 1;
	}

	const char *ip[3] = { user.id, uname, token };
	hw_app_pg_result ires;
	int irc = fb_pg_exec(st->host,
	                     "INSERT INTO fracital_listenbrainz (user_id, username, token, updated_at) "
	                     "VALUES ($1, $2, $3, NOW()) "
	                     "ON CONFLICT (user_id) DO UPDATE SET username = EXCLUDED.username, token = EXCLUDED.token, updated_at = NOW()",
	                     3, ip, &ires);
	fb_pg_result_free(&ires);
	if (irc != 0) {
		fb_http_set_json(resp, 409, "{\"error\":\"That ListenBrainz account is already connected to another Fracital account\"}");
		return 1;
	}

	ex_sb out;
	ex_sb_init(&out, 192);
	ex_sb_append(&out, "{\"ok\":true,\"username\":");
	ex_sb_append_json_str(&out, uname);
	ex_sb_append_n(&out, "}", 1);
	fb_http_set_json(resp, out.oom ? 500 : 200, out.oom ? "{\"error\":\"Out of memory\"}" : out.data);
	ex_sb_free(&out);
	return 1;
}

static int handle_me_stats_tracks_post(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;

	const char *lf_key = getenv("LASTFM_API_KEY");
	const char *up[1] = { user.id };
	hw_app_pg_result lres;
	char lfm_user[128] = { 0 };
	if (fb_pg_exec(st->host,
	               "SELECT \"accountId\" FROM \"account\" WHERE \"userId\" = $1 AND \"providerId\" = 'lastfm' LIMIT 1",
	               1, up, &lres) == 0 && lres.row_count > 0) {
		snprintf(lfm_user, sizeof(lfm_user), "%s", ex_cell(&lres, 0, 0));
	}
	fb_pg_result_free(&lres);

	if (!lfm_user[0] || !lf_key || !lf_key[0]) {
		fb_http_set_json(resp, 200, "{}");
		return 1;
	}

	char *body = ex_alloc_body(req, 32768U, resp);
	if (!body) return 1;

	const char *vs = NULL, *ve = NULL;
	if (fb_json_find_field(body, "tracks", &vs, &ve) != 1 || *vs != '[') {
		free(body);
		fb_http_set_json(resp, 200, "{}");
		return 1;
	}

	ex_sb out;
	ex_sb_init(&out, 512);
	ex_sb_append_n(&out, "{", 1);

	const char *p = vs + 1;
	int count = 0;
	char *lresp = malloc(FB_HTTP_RESP_MAX);
	while (p < ve && count < 50 && lresp) {
		while (p < ve && *p != '{' && *p != ']') p++;
		if (p >= ve || *p != '{') break;
		const char *start = p;
		int depth = 0, in_str = 0, esc = 0;
		while (p < ve) {
			char ch = *p;
			if (in_str) {
				if (esc) esc = 0;
				else if (ch == '\\') esc = 1;
				else if (ch == '"') in_str = 0;
			} else {
				if (ch == '"') in_str = 1;
				else if (ch == '{') depth++;
				else if (ch == '}') {
					depth--;
					if (depth == 0) {
						p++;
						break;
					}
				}
			}
			p++;
		}
		size_t len = (size_t)(p - start);
		char *obj = malloc(len + 1);
		if (!obj) break;
		memcpy(obj, start, len);
		obj[len] = '\0';

		char key[256] = { 0 }, title[256] = { 0 }, artist[256] = { 0 };
		int ok = (fb_json_get_string(obj, "key", key, sizeof(key)) == 1 && key[0] &&
		          fb_json_get_string(obj, "title", title, sizeof(title)) == 1 && title[0] &&
		          fb_json_get_string(obj, "artist", artist, sizeof(artist)) == 1 && artist[0]);
		free(obj);
		if (!ok) continue;

		char ekey[128], eart[320], etitle[320], euser[160], url[1400];
		ex_url_encode(lf_key, ekey, sizeof(ekey));
		ex_url_encode(artist, eart, sizeof(eart));
		ex_url_encode(title, etitle, sizeof(etitle));
		ex_url_encode(lfm_user, euser, sizeof(euser));
		snprintf(url, sizeof(url),
		         "https://ws.audioscrobbler.com/2.0/?method=track.getInfo&api_key=%s&artist=%s&track=%s&username=%s&autocorrect=1&format=json",
		         ekey, eart, etitle, euser);

		int status = 0;
		long long uplays = 0;
		int uloved = 0;
		if (fb_oauth_http_request("GET", url, NULL, 0, NULL, 0, &status, lresp, FB_HTTP_RESP_MAX) == 0 && status == 200) {
			char *tr_raw = NULL;
			size_t tr_len = 0;
			const char *src = lresp;
			if (fb_json_get_raw_alloc(lresp, "track", &tr_raw, &tr_len, 65536U) == 1 && tr_raw) {
				src = tr_raw;
			}
			char cnt_s[32] = { 0 }, lov_s[8] = { 0 };
			if (fb_json_get_string(src, "userplaycount", cnt_s, sizeof(cnt_s)) == 1) {
				uplays = strtoll(cnt_s, NULL, 10);
			}
			if (fb_json_get_string(src, "userloved", lov_s, sizeof(lov_s)) == 1) {
				uloved = (strcmp(lov_s, "1") == 0);
			}
			free(tr_raw);
		}

		if (count > 0) ex_sb_append_n(&out, ",", 1);
		ex_sb_append_json_str(&out, key);
		ex_sb_appendf(&out, ":{\"userPlays\":%lld,\"loved\":%s}", uplays, uloved ? "true" : "false");
		count++;
	}
	free(lresp);
	free(body);
	ex_sb_append_n(&out, "}", 1);

	fb_http_set_json(resp, out.oom ? 500 : 200, out.oom ? "{\"error\":\"Out of memory\"}" : out.data);
	ex_sb_free(&out);
	return 1;
}

static int handle_me_stats_artist_get(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user user;
	if (!require_auth(st->host, req, resp, &user)) return 1;

	char name[256] = { 0 };
	(void)fb_query_param(req->query, "name", name, sizeof(name));
	ex_trim_inplace(name);
	const char *lf_key = getenv("LASTFM_API_KEY");
	if (!name[0] || !lf_key || !lf_key[0]) {
		fb_http_set_json(resp, 200, "{\"userPlays\":null}");
		return 1;
	}

	const char *up[1] = { user.id };
	hw_app_pg_result lres;
	char lfm_user[128] = { 0 };
	if (fb_pg_exec(st->host,
	               "SELECT \"accountId\" FROM \"account\" WHERE \"userId\" = $1 AND \"providerId\" = 'lastfm' LIMIT 1",
	               1, up, &lres) == 0 && lres.row_count > 0) {
		snprintf(lfm_user, sizeof(lfm_user), "%s", ex_cell(&lres, 0, 0));
	}
	fb_pg_result_free(&lres);
	if (!lfm_user[0]) {
		fb_http_set_json(resp, 200, "{\"userPlays\":null}");
		return 1;
	}

	char ekey[128], ename[320], euser[160], url[1200];
	ex_url_encode(lf_key, ekey, sizeof(ekey));
	ex_url_encode(name, ename, sizeof(ename));
	ex_url_encode(lfm_user, euser, sizeof(euser));
	snprintf(url, sizeof(url),
	         "https://ws.audioscrobbler.com/2.0/?method=artist.getInfo&api_key=%s&artist=%s&username=%s&format=json",
	         ekey, ename, euser);

	char *lresp = malloc(FB_HTTP_RESP_MAX);
	int status = 0;
	long long plays = 0;
	if (lresp && fb_oauth_http_request("GET", url, NULL, 0, NULL, 0, &status, lresp, FB_HTTP_RESP_MAX) == 0 &&
	    status == 200) {
		char *art_raw = NULL, *st_raw = NULL;
		size_t art_len = 0, st_len = 0;
		const char *src = lresp;
		if (fb_json_get_raw_alloc(lresp, "artist", &art_raw, &art_len, 65536U) == 1 && art_raw) {
			if (fb_json_get_raw_alloc(art_raw, "stats", &st_raw, &st_len, 8192U) == 1 && st_raw) {
				src = st_raw;
			} else {
				src = art_raw;
			}
		}
		char cnt_s[32] = { 0 };
		if (fb_json_get_string(src, "userplaycount", cnt_s, sizeof(cnt_s)) == 1) {
			plays = strtoll(cnt_s, NULL, 10);
		}
		free(st_raw);
		free(art_raw);
	}
	free(lresp);
	char out[64];
	snprintf(out, sizeof(out), "{\"userPlays\":%lld}", plays);
	fb_http_set_json(resp, 200, out);
	return 1;
}

/* ---- Router ---- */

int fb_db_extras_on_http(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	if (!st || !req || !req->path || !req->method || !resp) return 0;
	const char *path = req->path;
	const char *method = req->method;

	/* Promos */
	if (strcmp(path, "/api/promo") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_public_promo_get(st, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strcmp(path, "/api/me/promos") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_me_promos_get(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strncmp(path, "/api/me/promos/", 15) == 0 && path[15] != '\0') {
		const char *rest = path + 15;
		const char *slash = strchr(rest, '/');
		if (slash && strcmp(slash, "/claim") == 0) {
			size_t ilen = (size_t)(slash - rest);
			if (ilen > 0 && ilen < 80) {
				char pid[80];
				memcpy(pid, rest, ilen);
				pid[ilen] = '\0';
				if (strcasecmp(method, "POST") == 0) return handle_me_promo_claim_post(st, req, pid, resp);
				fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
				return 1;
			}
		}
	}

	/* For-You & Events */
	if (strcmp(path, "/api/game-event") == 0) {
		if (strcasecmp(method, "POST") == 0) return handle_game_event_post(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strcmp(path, "/api/play-event") == 0) {
		if (strcasecmp(method, "POST") == 0) return handle_play_event_post(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strcmp(path, "/api/for-you") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_for_you_get(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	/* Public Artist Profile */
	if (strncmp(path, "/api/artist-profile/", 20) == 0 && path[20] != '\0' && strchr(path + 20, '/') == NULL) {
		if (strcasecmp(method, "GET") == 0) return handle_artist_profile_get(st, path + 20, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	/* Artist Panel / Claims / Invites */
	if (strcmp(path, "/api/me/artist-panel") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_me_artist_panel_list(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strcmp(path, "/api/me/claims") == 0) {
		if (strcasecmp(method, "POST") == 0) return handle_me_claims_post(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strncmp(path, "/api/me/claims/", 15) == 0 && path[15] != '\0' && strchr(path + 15, '/') == NULL) {
		if (strcasecmp(method, "DELETE") == 0) return handle_me_claim_delete(st, req, path + 15, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strncmp(path, "/api/me/artist-panel/", 21) == 0 && path[21] != '\0') {
		const char *rest = path + 21;
		const char *slash = strchr(rest, '/');
		if (!slash) {
			if (strcasecmp(method, "GET") == 0) return handle_me_artist_panel_get(st, req, rest, resp);
			fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
			return 1;
		}
		size_t alen = (size_t)(slash - rest);
		if (alen > 0 && alen < 100) {
			char aid[100];
			memcpy(aid, rest, alen);
			aid[alen] = '\0';
			const char *sub = slash + 1;
			if (strcmp(sub, "profile") == 0) {
				if (strcasecmp(method, "PUT") == 0) return handle_me_artist_profile_put(st, req, aid, resp);
				fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
				return 1;
			}
			if (strcmp(sub, "media") == 0) {
				if (strcasecmp(method, "POST") == 0) return handle_me_artist_media_post(st, req, aid, resp);
				fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
				return 1;
			}
			if (strcmp(sub, "stats") == 0) {
				if (strcasecmp(method, "GET") == 0) return handle_me_artist_stats_get(st, req, aid, resp);
				fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
				return 1;
			}
			if (strcmp(sub, "invites") == 0) {
				if (strcasecmp(method, "POST") == 0) return handle_me_artist_invites_post(st, req, aid, resp);
				fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
				return 1;
			}
			if (strncmp(sub, "invites/", 8) == 0 && sub[8] != '\0') {
				if (strcasecmp(method, "DELETE") == 0) return handle_me_artist_invite_delete(st, req, aid, sub + 8, resp);
				fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
				return 1;
			}
			if (strncmp(sub, "members/", 8) == 0 && sub[8] != '\0') {
				if (strcasecmp(method, "DELETE") == 0) return handle_me_artist_member_delete(st, req, aid, sub + 8, resp);
				fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
				return 1;
			}
		}
	}
	if (strncmp(path, "/api/me/artist-invites/", 23) == 0 && path[23] != '\0') {
		const char *rest = path + 23;
		const char *slash = strchr(rest, '/');
		if (!slash) {
			if (strcasecmp(method, "GET") == 0) return handle_me_invite_get(st, req, rest, resp);
			fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
			return 1;
		}
		if (strcmp(slash, "/accept") == 0) {
			size_t clen = (size_t)(slash - rest);
			if (clen > 0 && clen < 64) {
				char code[64];
				memcpy(code, rest, clen);
				code[clen] = '\0';
				if (strcasecmp(method, "POST") == 0) return handle_me_invite_accept(st, req, code, resp);
				fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
				return 1;
			}
		}
	}

	/* Billing */
	if (strcmp(path, "/api/billing/return") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_billing_return(req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strcmp(path, "/api/me/billing/checkout") == 0) {
		if (strcasecmp(method, "POST") == 0) return handle_billing_checkout(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strcmp(path, "/api/me/billing/portal") == 0) {
		if (strcasecmp(method, "POST") == 0) return handle_billing_portal(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strcmp(path, "/api/me/billing/sync") == 0) {
		if (strcasecmp(method, "POST") == 0) return handle_billing_sync(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	/* ListenBrainz & Stats */
	if (strcmp(path, "/api/me/listenbrainz") == 0) {
		if (strcasecmp(method, "POST") == 0 || strcasecmp(method, "DELETE") == 0) {
			return handle_me_listenbrainz(st, req, resp);
		}
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strcmp(path, "/api/me/stats/tracks") == 0) {
		if (strcasecmp(method, "POST") == 0) return handle_me_stats_tracks_post(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}
	if (strcmp(path, "/api/me/stats/artist") == 0) {
		if (strcasecmp(method, "GET") == 0) return handle_me_stats_artist_get(st, req, resp);
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	return 0;
}

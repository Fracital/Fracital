/*
 * test_store_admin_social.c - Unit & integration tests for Fracital C11
 * Web Store, Admin Dashboard, Social, Promos, Artist Panel, Billing,
 * For-You, ListenBrainz, and Stats endpoints.
 */
#define _POSIX_C_SOURCE 200809L

#include "fracital_accounts.h"
#include "fracital_api.h"
#include "fracital_bot_abi.h"
#include "module_internal.h"

#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

extern const fb_feature_module *fracital_bot_feature_v1(void);

typedef struct mock_redis_kv {
	int active;
	char key[256];
	char val[4096];
} mock_redis_kv;

typedef struct mock_env {
	uint64_t now_ms;
	int64_t wall_sec;

	/* Sessions: tok_admin -> admin-1 (role=admin), tok_user -> user-1 (role=user),
	 * tok_envadmin -> envadmin-1 (email matched by ADMIN_EMAILS),
	 * plus browser token brw_token_admin -> admin-1 (must be 401 on /api/admin/). */
	char admin_role[16];
	char user_role[16];
	int user_banned;
	int user_sessions_deleted;

	/* Store */
	char last_store_id[64];
	char last_store_slug[64];
	char last_store_kind[16];
	char last_store_status[16];
	int store_installs;
	int store_liked;
	int store_likes;
	int store_reports;
	int store_admin_cleared_reports;

	/* Admin & Promos */
	int ann_redis_deleted;
	int promo_entered;
	int promo_drawn;
	int claim_approved;
	int artist_revoked;
	int blog_saved;
	int feedback_updated;

	/* Social */
	long long next_post_id;
	long long next_reply_id;
	long long next_dm_id;
	long long next_msg_id;
	int social_share;
	int post_liked;

	/* Extras */
	int game_events;
	int play_events;
	int lb_connected;
	char billing_customer[64];
	char billing_status[32];
	char billing_plan[32];
	int had_premium;

	/* Outbound HTTP log */
	char last_http_url[512];
	char last_http_method[16];

	mock_redis_kv redis[16];
} mock_env;

static mock_env *g_env_ptr = NULL;

static uint64_t mock_now_ms(void *ud) { return ((mock_env *)ud)->now_ms; }
static int64_t mock_wall_sec(void *ud) { return ((mock_env *)ud)->wall_sec; }

static void pg_fill(hw_app_pg_result *out, size_t nrows, size_t ncols, const char *const *vals) {
	memset(out, 0, sizeof(*out));
	if (nrows == 0 || ncols == 0) return;
	out->rows = calloc(nrows, sizeof(hw_app_pg_row));
	assert(out->rows != NULL);
	out->row_count = nrows;
	out->col_count = ncols;
	for (size_t r = 0; r < nrows; r++) {
		out->rows[r].cols = calloc(ncols, sizeof(char *));
		assert(out->rows[r].cols != NULL);
		out->rows[r].col_count = ncols;
		for (size_t c = 0; c < ncols; c++) {
			const char *v = vals[r * ncols + c];
			out->rows[r].cols[c] = v ? strdup(v) : strdup("");
		}
	}
}

static int mock_pg_exec(void *impl, const char *sql, int nparams,
                        const char *const *params, hw_app_pg_result *out) {
	mock_env *e = (mock_env *)impl;
	memset(out, 0, sizeof(*out));
	(void)nparams;

	/* 1. Cookie session auth */
	if (strstr(sql, "WHERE s.token = $1") != NULL) {
		char exp_s[32];
		snprintf(exp_s, sizeof(exp_s), "%lld", (long long)(e->wall_sec + 3600));
		if (params[0] && strcmp(params[0], "tok_admin") == 0) {
			const char *v[8] = { "s-adm", "tok_admin", exp_s, "admin-1", "Admin", "admin@fracit.al", "t", "" };
			pg_fill(out, 1, 8, v);
		} else if (params[0] && strcmp(params[0], "tok_user") == 0) {
			const char *v[8] = { "s-usr", "tok_user", exp_s, "user-1", "Regular", "user@fracit.al", "t", "" };
			pg_fill(out, 1, 8, v);
		} else if (params[0] && strcmp(params[0], "tok_envadmin") == 0) {
			const char *v[8] = { "s-env", "tok_envadmin", exp_s, "envadmin-1", "EnvBoss", "boss@fracit.al", "t", "" };
			pg_fill(out, 1, 8, v);
		}
		return 0;
	}

	/* Browser token auth -> admin-1 (so tests can confirm /api/admin rejects Bearer-only!) */
	if (strstr(sql, "FROM fracital_browser_tokens") != NULL) {
		if (params[0]) {
			const char *v[5] = { "admin-1", "Admin", "admin@fracit.al", "t", "" };
			pg_fill(out, 1, 5, v);
		}
		return 0;
	}

	/* User meta */
	if (strstr(sql, "FROM (SELECT $1::text AS id)") != NULL) {
		const char *uid = params[0] ? params[0] : "";
		if (strcmp(uid, "admin-1") == 0) {
			const char *v[8] = { e->admin_role, "f", "admin", "t", "f", "f", "", "f" };
			pg_fill(out, 1, 8, v);
		} else if (strcmp(uid, "envadmin-1") == 0) {
			const char *v[8] = { "user", "f", "envboss", "f", "f", "f", "", "f" };
			pg_fill(out, 1, 8, v);
		} else {
			const char *v[8] = { e->user_role, e->user_banned ? "t" : "f", "regular", "f", "f", "f", "", "f" };
			pg_fill(out, 1, 8, v);
		}
		return 0;
	}

	if (strstr(sql, "SELECT DISTINCT \"providerId\" FROM \"account\"") != NULL) {
		const char *v[1] = { "credential" };
		pg_fill(out, 1, 1, v);
		return 0;
	}

	if (strstr(sql, "SELECT username, COALESCE(token, '') FROM fracital_listenbrainz") != NULL) {
		if (e->lb_connected) {
			const char *v[2] = { "lb_tester", "lb_tok_123456" };
			pg_fill(out, 1, 2, v);
		}
		return 0;
	}
	if (strstr(sql, "INSERT INTO fracital_listenbrainz") != NULL) {
		e->lb_connected = 1;
		return 0;
	}
	if (strstr(sql, "DELETE FROM fracital_listenbrainz") != NULL) {
		e->lb_connected = 0;
		return 0;
	}

	if (strstr(sql, "FROM fracital_billing WHERE user_id = $1 LIMIT 1") != NULL) {
		if (strstr(sql, "SELECT customer_id") != NULL) {
			if (e->billing_customer[0]) {
				const char *v[1] = { e->billing_customer };
				pg_fill(out, 1, 1, v);
			}
		} else if (strstr(sql, "AND status IN") != NULL) {
			if (strcmp(e->billing_status, "active") == 0) {
				const char *v[1] = { e->billing_status };
				pg_fill(out, 1, 1, v);
			}
		} else if (e->billing_status[0]) {
			const char *v[4] = { e->billing_status, e->billing_plan, "2027-01-01T00:00:00Z", "" };
			pg_fill(out, 1, 4, v);
		}
		return 0;
	}
	if (strstr(sql, "INSERT INTO fracital_billing") != NULL) {
		snprintf(e->billing_customer, sizeof(e->billing_customer), "%s", params[1]);
		return 0;
	}
	if (strstr(sql, "UPDATE fracital_billing SET subscription_id") != NULL) {
		snprintf(e->billing_status, sizeof(e->billing_status), "%s", params[2]);
		snprintf(e->billing_plan, sizeof(e->billing_plan), "%s", params[3]);
		return 0;
	}

	/* 2. Web Store */
	if (strstr(sql, "SELECT COUNT(*) FROM fracital_store_items WHERE user_id") != NULL) {
		const char *v[1] = { "1" };
		pg_fill(out, 1, 1, v);
		return 0;
	}
	if (strstr(sql, "INSERT INTO fracital_store_items") != NULL) {
		snprintf(e->last_store_id, sizeof(e->last_store_id), "%s", params[0]);
		snprintf(e->last_store_slug, sizeof(e->last_store_slug), "%s", params[1]);
		snprintf(e->last_store_kind, sizeof(e->last_store_kind), "%s", params[2]);
		snprintf(e->last_store_status, sizeof(e->last_store_status), "%s", params[3]);
		return 0;
	}
	if (strstr(sql, "SELECT COUNT(*) AS total FROM fracital_store_items") != NULL) {
		const char *v[1] = { "1" };
		pg_fill(out, 1, 1, v);
		return 0;
	}
	if (strstr(sql, "UPDATE fracital_store_items i SET installs_count") != NULL ||
	    strstr(sql, "SELECT i.id, i.installs_count, i.payload::text") != NULL) {
		if (strstr(sql, "UPDATE fracital_store_items") != NULL) e->store_installs++;
		char cnt[16];
		snprintf(cnt, sizeof(cnt), "%d", e->store_installs);
		const char *v[8] = {
			e->last_store_id[0] ? e->last_store_id : "st-1", cnt,
			"{\"palette\":{\"brightness\":\"dark\"}}", "Neon Theme", "Desc", "1.0.0", "dark", "Admin"
		};
		pg_fill(out, 1, 8, v);
		return 0;
	}
	if (strstr(sql, "SELECT 1 FROM fracital_store_items WHERE id = $1") != NULL) {
		const char *v[1] = { "1" };
		pg_fill(out, 1, 1, v);
		return 0;
	}
	if (strstr(sql, "DELETE FROM fracital_store_likes") != NULL) {
		if (e->store_liked) {
			e->store_liked = 0;
			const char *v[1] = { "st-1" };
			pg_fill(out, 1, 1, v);
		}
		return 0;
	}
	if (strstr(sql, "INSERT INTO fracital_store_likes") != NULL) {
		e->store_liked = 1;
		e->store_likes++;
		return 0;
	}
	if (strstr(sql, "UPDATE fracital_store_items SET likes_count") != NULL) {
		char lstr[16];
		snprintf(lstr, sizeof(lstr), "%d", e->store_likes);
		const char *v[1] = { lstr };
		pg_fill(out, 1, 1, v);
		return 0;
	}
	if (strstr(sql, "INSERT INTO fracital_store_reports") != NULL) {
		e->store_reports++;
		return 0;
	}
	if (strstr(sql, "DELETE FROM fracital_store_reports") != NULL) {
		e->store_admin_cleared_reports = 1;
		return 0;
	}
	if (strstr(sql, "SELECT status, featured, COALESCE(moderation_note, '')") != NULL) {
		const char *v[3] = { e->last_store_status[0] ? e->last_store_status : "pending", "f", "" };
		pg_fill(out, 1, 3, v);
		return 0;
	}
	if (strstr(sql, "UPDATE fracital_store_items SET status = $2") != NULL) {
		snprintf(e->last_store_status, sizeof(e->last_store_status), "%s", params[1]);
		return 0;
	}
	if (strstr(sql, "SELECT id, kind, status, name, description, version") != NULL) {
		const char *v[10] = { "st-1", "theme", "published", "Old", "Desc", "1.0.0", "dark", "[]", "{\"palette\":{}}", "" };
		pg_fill(out, 1, 10, v);
		return 0;
	}
	if (strstr(sql, "DELETE FROM fracital_store_items") != NULL) {
		const char *v[1] = { "st-1" };
		pg_fill(out, 1, 1, v);
		return 0;
	}
	if (strstr(sql, "FROM fracital_store_items i") != NULL) {
		if (strstr(sql, "report_count") != NULL) {
			const char *v[22] = {
				"st-1", "neon-theme", "theme", "published", "Neon Theme", "Desc", "1.0.0", "dark", "t",
				"5", "2", "user-1", "Regular", "regular", "2026-12-10T00:00:00Z", "2026-12-10T00:00:00Z",
				"", "[\"dark\"]", "{\"palette\":{\"brightness\":\"dark\"}}", "", "f", "1"
			};
			pg_fill(out, 1, 22, v);
		} else {
			const char *id = e->last_store_id[0] ? e->last_store_id : "st-1";
			const char *slug = e->last_store_slug[0] ? e->last_store_slug : "neon-theme";
			const char *kind = e->last_store_kind[0] ? e->last_store_kind : "theme";
			const char *status = e->last_store_status[0] ? e->last_store_status : "published";
			const char *v[21] = {
				id, slug, kind, status, "Neon Theme", "Desc", "1.0.0", "dark", "t",
				"5", "2", "user-1", "Regular", "regular", "2026-12-10T00:00:00Z", "2026-12-10T00:00:00Z",
				"", "[\"dark\"]", "{\"palette\":{\"brightness\":\"dark\"}}", "", e->store_liked ? "t" : "f"
			};
			pg_fill(out, 1, 21, v);
		}
		return 0;
	}

	/* 3. Admin endpoints */
	if (strstr(sql, "new_users7") != NULL) {
		const char *v[9] = { "42", "5", "2", "3", "10", "50", "200", "18", "1" };
		pg_fill(out, 1, 9, v);
		return 0;
	}
	if (strstr(sql, "SELECT COALESCE(MIN(artist), ''), COUNT(*)::int AS plays") != NULL) {
		const char *v[2] = { "Post Malone", "25" };
		pg_fill(out, 1, 2, v);
		return 0;
	}
	if (strstr(sql, "FROM \"user\" u LEFT JOIN fracital_user_meta m") != NULL) {
		const char *v[16] = {
			"envadmin-1", "EnvBoss", "boss@fracit.al", "", "2026-01-01T00:00:00Z",
			"user", "", "", "envboss", "f", "", "f", "", "0", "0", "2026-12-18T00:00:00Z"
		};
		pg_fill(out, 1, 16, v);
		return 0;
	}
	if (strstr(sql, "DELETE FROM \"session\" WHERE \"userId\"") != NULL) {
		e->user_sessions_deleted++;
		return 0;
	}
	if (strstr(sql, "UPDATE fracital_user_meta SET banned_at = NOW()") != NULL) {
		e->user_banned = 1;
		return 0;
	}
	if (strstr(sql, "DELETE FROM \"user\" WHERE id = $1 RETURNING id") != NULL) {
		const char *v[1] = { "user-1" };
		pg_fill(out, 1, 1, v);
		return 0;
	}
	if (strstr(sql, "FROM artist_claims c JOIN \"user\" u") != NULL) {
		const char *v[17] = {
			"11", "art-1", "Daft Punk", "pending", "Artist", "dp@fracit.al",
			"[\"https://daftpunk.com\"]", "Hi", "", "2026-12-01T00:00:00Z", "",
			"0", "user-1", "Regular", "user@fracit.al", "", "2026-01-01T00:00:00Z"
		};
		pg_fill(out, 1, 17, v);
		return 0;
	}
	if (strstr(sql, "UPDATE artist_claims SET status = $2") != NULL) {
		e->claim_approved = 1;
		const char *v[3] = { "art-1", "Daft Punk", "user-1" };
		pg_fill(out, 1, 3, v);
		return 0;
	}
	if (strstr(sql, "UPDATE artist_profiles SET verified = false") != NULL) {
		e->artist_revoked = 1;
		return 0;
	}
	if (strstr(sql, "FROM artist_profiles p") != NULL) {
		const char *v[7] = {
			"art-1", "Daft Punk", "t", "2026-12-02T00:00:00Z", "2026-12-02T00:00:00Z", "",
			"[{\"userId\":\"user-1\",\"name\":\"Regular\",\"role\":\"owner\"}]"
		};
		pg_fill(out, 1, 7, v);
		return 0;
	}
	if (strstr(sql, "AS dow") != NULL) {
		const char *v[8] = { "2026-12-18T12:00:00Z", "2026-12-18", "5", "12", "3", "2", "9", "1" };
		pg_fill(out, 1, 8, v);
		return 0;
	}
	if (strstr(sql, "INSERT INTO fracital_announcements") != NULL) {
		const char *v[1] = { "ann-123" };
		pg_fill(out, 1, 1, v);
		return 0;
	}
	if (strstr(sql, "UPDATE fracital_announcements SET") != NULL) {
		const char *v[1] = { "ann-123" };
		pg_fill(out, 1, 1, v);
		return 0;
	}
	if (strstr(sql, "DELETE FROM fracital_announcements") != NULL) {
		const char *v[1] = { "ann-123" };
		pg_fill(out, 1, 1, v);
		return 0;
	}
	if (strstr(sql, "FROM fracital_announcements") != NULL) {
		const char *v[19] = {
			"ann-123", "Notice", "Hello world", "toast", "accent", "", "", "",
			"t", "5", "all", "bottom_right", "[\"music\"]", "live",
			"2026-12-18T00:00:00Z", "", "", "2026-12-18T00:00:00Z", "2026-12-18T00:00:00Z"
		};
		pg_fill(out, 1, 19, v);
		return 0;
	}
	if (strstr(sql, "INSERT INTO fracital_blog_posts") != NULL) {
		e->blog_saved = 1;
		return 0;
	}
	if (strstr(sql, "SELECT slug, title, kind, summary, body_md") != NULL &&
	    strstr(sql, "FROM fracital_blog_posts") != NULL) {
		if (strstr(sql, "WHERE slug = $1 AND published_at IS NOT NULL") != NULL) {
			if (params && params[0] && strcmp(params[0], "dev-1") == 0) {
				const char *v[6] = { "dev-1", "Update", "devlog", "Summary", "## Hello\n\nBody text", "2026-12-18T00:00:00Z" };
				pg_fill(out, 1, 6, v);
			} else if (params && params[0] && strcmp(params[0], "xss-test") == 0) {
				const char *v[6] = {
					"xss-test", "XSS <Title>", "devlog", "Sum",
					"<script>alert(1)</script>\n\n[x](javascript:alert(1))\n\n[ok](https://fracit.al)",
					"2026-12-19T00:00:00Z"
				};
				pg_fill(out, 1, 6, v);
			}
			return 0;
		}
		if (strstr(sql, "WHERE published_at IS NOT NULL") != NULL) {
			const char *v[6] = { "dev-1", "Update", "devlog", "Summary", "# Hi", "2026-12-18T00:00:00Z" };
			pg_fill(out, 1, 6, v);
			return 0;
		}
	}
	if (strstr(sql, "FROM fracital_blog_posts") != NULL) {
		const char *v[7] = { "dev-1", "Update", "2026-12-18T00:00:00Z", "devlog", "Summary", "# Hi", "t" };
		pg_fill(out, 1, 7, v);
		return 0;
	}
	if (strstr(sql, "UPDATE fracital_feature_requests") != NULL) {
		e->feedback_updated = 1;
		return 0;
	}
	if (strstr(sql, "FROM fracital_feature_requests r") != NULL) {
		const char *v[18] = {
			"7", "user-1", "feature", "player", "Equalizer", "Add EQ", "web", "planned", "t",
			"Soon!", "2026-12-18T00:00:00Z", "2026-12-18T00:00:00Z", "Regular", "", "regular",
			"user@fracit.al", "4", "f"
		};
		pg_fill(out, 1, 18, v);
		return 0;
	}
	if (strstr(sql, "FROM fracital_comment_reports r") != NULL) {
		const char *v[13] = {
			"9", "spam text", "2026-12-18T00:00:00Z", "", "user-1", "Regular", "", "regular",
			"song", "artist|track", "2", "[\"spam\"]", "2026-12-18T01:00:00Z"
		};
		pg_fill(out, 1, 13, v);
		return 0;
	}
	if (strstr(sql, "FROM fracital_promos") != NULL) {
		if (strstr(sql, "entry_count") != NULL && strstr(sql, "pending_fulfillment") != NULL) {
			const char *v[25] = {
				"promo-1", "Holiday Giveaway", "Win Premium", "#fb74fe", "raffle", "running", "f",
				"2026-12-01T00:00:00Z", "2027-01-01T00:00:00Z", "2", "f", "all",
				"[{\"type\":\"drop\",\"claimMode\":\"checkin\"}]", "premium", "30",
				"", "", "", "", "t", "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z",
				"1", "0", "0"
			};
			pg_fill(out, 1, 25, v);
		} else if (strstr(sql, "WHERE p.show_on_home") != NULL) {
			const char *v[19] = {
				"promo-1", "Holiday Giveaway", "Win Premium", "#fb74fe", "raffle", "2", "5", "30",
				"f", "all", "[{\"type\":\"drop\",\"claimMode\":\"checkin\"}]", "premium", "", "",
				"2027-01-01T00:00:00Z", "2026-12-01T00:00:00Z", "1764547200000", "0", "1"
			};
			pg_fill(out, 1, 19, v);
		} else if (strstr(sql, "fracital_promo_winners mw") != NULL) {
			const char *v[27] = {
				"promo-1", "Holiday Giveaway", "Win Premium", "#fb74fe", "raffle", "running", "t", "f",
				"2026-12-01T00:00:00Z", "2027-01-01T00:00:00Z", "2", "5", "30", "f", "all",
				"[{\"type\":\"drop\",\"claimMode\":\"checkin\"}]", "premium", "", "", "", "2026-12-01T00:00:00Z",
				"0", "1", e->promo_entered ? "2026-12-18T00:00:00Z" : "", "", "f", ""
			};
			pg_fill(out, 1, 27, v);
		} else if (strstr(sql, "SELECT mode, slots") != NULL) {
			const char *v[6] = { "raffle", "2", "premium", "30", "", "#38bdf8" };
			pg_fill(out, 1, 6, v);
		} else {
			const char *v[16] = {
				"raffle", "running", "t", "f", "2026-12-01T00:00:00Z", "2027-01-01T00:00:00Z",
				"2", "5", "30", "f", "all", "[{\"type\":\"drop\",\"claimMode\":\"checkin\"}]",
				"premium", "", "#38bdf8", "2026-12-01T00:00:00Z"
			};
			pg_fill(out, 1, 16, v);
		}
		return 0;
	}
	if (strstr(sql, "SELECT e.user_id, COALESCE(e.progress_summary, '')") != NULL) {
		e->promo_drawn = 1;
		const char *v[2] = { "user-1", "checkin" };
		pg_fill(out, 1, 2, v);
		return 0;
	}
	if (strstr(sql, "INSERT INTO fracital_promo_entries") != NULL) {
		e->promo_entered = 1;
		return 0;
	}

	/* 4. Social */
	if (strstr(sql, "INSERT INTO fracital_social_posts") != NULL) {
		e->next_post_id++;
		char idbuf[24];
		snprintf(idbuf, sizeof(idbuf), "%lld", e->next_post_id);
		const char *v[1] = { idbuf };
		pg_fill(out, 1, 1, v);
		return 0;
	}
	if (strstr(sql, "FROM fracital_social_posts p") != NULL) {
		const char *v[14] = {
			"101", "update", "Hello Social", "", "2026-12-18T00:00:00Z", "user-1",
			"Regular", "", "regular", "3", e->post_liked ? "1" : "0", e->post_liked ? "t" : "f", "1", "f"
		};
		pg_fill(out, 1, 14, v);
		return 0;
	}
	if (strstr(sql, "INSERT INTO fracital_social_post_likes") != NULL) {
		e->post_liked = 1;
		return 0;
	}
	if (strstr(sql, "DELETE FROM fracital_social_post_likes") != NULL) {
		e->post_liked = 0;
		return 0;
	}
	if (strstr(sql, "INSERT INTO fracital_social_post_replies") != NULL) {
		e->next_reply_id++;
		char idbuf[24];
		snprintf(idbuf, sizeof(idbuf), "%lld", e->next_reply_id);
		const char *v[1] = { idbuf };
		pg_fill(out, 1, 1, v);
		return 0;
	}
	if (strstr(sql, "FROM fracital_social_post_replies rp") != NULL) {
		const char *v[9] = { "201", "101", "Nice post!", "2026-12-18T00:01:00Z", "user-1", "Regular", "", "regular", "3" };
		pg_fill(out, 1, 9, v);
		return 0;
	}
	if (strstr(sql, "SELECT COALESCE(m.premium, false)") != NULL) {
		const char *v[4] = { "f", "f", "f", "7" };
		pg_fill(out, 1, 4, v);
		return 0;
	}
	if (strstr(sql, "WITH active AS") != NULL) {
		const char *v[10] = { "admin-1", "Admin", "", "admin", "5", "Hey!", "f", "2026-12-18T00:00:00Z", "f", "1" };
		pg_fill(out, 1, 10, v);
		return 0;
	}
	if (strstr(sql, "WHERE u.id = $1 LIMIT 1") != NULL) {
		const char *v[6] = { "admin-1", "Admin", "", "admin", "5", "f" };
		pg_fill(out, 1, 6, v);
		return 0;
	}
	if (strstr(sql, "INSERT INTO fracital_social_dms") != NULL) {
		e->next_dm_id++;
		char idbuf[24];
		snprintf(idbuf, sizeof(idbuf), "%lld", e->next_dm_id);
		const char *v[10] = {
			idbuf, "user-1", "admin-1", "DM hello", "", "2026-12-18T00:00:00Z", "",
			"2026-12-25T00:00:00Z", "", "[]"
		};
		pg_fill(out, 1, 10, v);
		return 0;
	}
	if (strstr(sql, "FROM fracital_social_dms d") != NULL) {
		if (strstr(sql, "fracital_social_dm_reactions") != NULL && strstr(sql, "SELECT ") == sql && strstr(sql, "d.id,") == NULL) {
			const char *v[1] = { "[{\"emoji\":\"fire\",\"count\":1,\"reacted\":true}]" };
			pg_fill(out, 1, 1, v);
		} else if (strstr(sql, "SELECT id FROM fracital_social_dms") != NULL) {
			const char *v[1] = { "301" };
			pg_fill(out, 1, 1, v);
		} else {
			const char *v[10] = {
				"301", "user-1", "admin-1", "DM edited", "", "2026-12-18T00:00:00Z",
				"2026-12-18T00:01:00Z", "2026-12-25T00:00:00Z", "", "[]"
			};
			pg_fill(out, 1, 10, v);
		}
		return 0;
	}
	if (strstr(sql, "INSERT INTO fracital_social_messages") != NULL) {
		e->next_msg_id++;
		char idbuf[24];
		snprintf(idbuf, sizeof(idbuf), "%lld", e->next_msg_id);
		const char *v[1] = { idbuf };
		pg_fill(out, 1, 1, v);
		return 0;
	}
	if (strstr(sql, "FROM fracital_social_messages m") != NULL) {
		const char *v[11] = {
			"401", "Lounge hi", "", "2026-12-18T00:00:00Z", "", "[]",
			"user-1", "Regular", "", "regular", "3"
		};
		pg_fill(out, 1, 11, v);
		return 0;
	}
	if (strstr(sql, "SELECT share FROM fracital_social_status") != NULL) {
		const char *v[1] = { e->social_share ? "t" : "f" };
		pg_fill(out, 1, 1, v);
		return 0;
	}
	if (strstr(sql, "INSERT INTO fracital_social_status") != NULL) {
		e->social_share = (params[1] && strcmp(params[1], "true") == 0);
		return 0;
	}

	/* 5. DB Extras: game/play events, for-you, artist panel, stats */
	if (strstr(sql, "INSERT INTO game_play_events") != NULL) {
		e->game_events++;
		return 0;
	}
	if (strstr(sql, "INSERT INTO music_play_events") != NULL) {
		e->play_events++;
		return 0;
	}
	if (strstr(sql, "FROM music_play_events WHERE (user_id") != NULL) {
		if (strstr(sql, "artist_key, lower(title)") != NULL) {
			const char *v[4] = { "Sunflower", "Post Malone", "4", "2026-12-18T00:00:00Z" };
			pg_fill(out, 1, 4, v);
		} else {
			const char *v[2] = { "Post Malone", "8" };
			pg_fill(out, 1, 2, v);
		}
		return 0;
	}
	if (strstr(sql, "FROM game_play_events WHERE at > NOW()") != NULL) {
		const char *v[3] = { "slope", "Slope", "15" };
		pg_fill(out, 1, 3, v);
		return 0;
	}
	if (strstr(sql, "SELECT role FROM artist_members") != NULL) {
		const char *v[1] = { "owner" };
		pg_fill(out, 1, 1, v);
		return 0;
	}
	if (strstr(sql, "FROM artist_profiles WHERE artist_id = $1") != NULL) {
		if (strstr(sql, "SELECT name FROM") != NULL) {
			const char *v[1] = { "Daft Punk" };
			pg_fill(out, 1, 1, v);
		} else {
			const char *v[12] = {
				"art-1", "Daft Punk", "t", "French duo", "", "[]", "", "null", "[]", "null", "Tour!", "2026-12-18T00:00:00Z"
			};
			pg_fill(out, 1, 12, v);
		}
		return 0;
	}
	if (strstr(sql, "FROM artist_members m LEFT JOIN artist_profiles p") != NULL) {
		const char *v[5] = { "art-1", "owner", "Daft Punk", "t", "" };
		pg_fill(out, 1, 5, v);
		return 0;
	}
	if (strstr(sql, "INSERT INTO artist_claims") != NULL) {
		const char *v[1] = { "77" };
		pg_fill(out, 1, 1, v);
		return 0;
	}
	if (strstr(sql, "FROM music_play_events WHERE artist_key = $1") != NULL && strstr(sql, "FILTER") != NULL) {
		const char *v[5] = { "100", "40", "12", "20", "50" };
		pg_fill(out, 1, 5, v);
		return 0;
	}
	if (strstr(sql, "UPDATE artist_invites SET used_by") != NULL) {
		const char *v[3] = { "art-1", "editor", "admin-1" };
		pg_fill(out, 1, 3, v);
		return 0;
	}
	if (strstr(sql, "SELECT \"accountId\" FROM \"account\" WHERE \"userId\" = $1 AND \"providerId\" = 'lastfm'") != NULL) {
		const char *v[1] = { "lfm_user" };
		pg_fill(out, 1, 1, v);
		return 0;
	}

	return 0;
}

static int mock_redis_get(void *impl, const char *key, char **val_out, size_t *len_out) {
	mock_env *e = (mock_env *)impl;
	*val_out = NULL;
	if (len_out) *len_out = 0;
	for (size_t i = 0; i < 16; i++) {
		if (e->redis[i].active && strcmp(e->redis[i].key, key) == 0) {
			*val_out = strdup(e->redis[i].val);
			if (len_out) *len_out = strlen(e->redis[i].val);
			return 0;
		}
	}
	return -1;
}

static int mock_redis_set(void *impl, const char *key, const void *val, size_t len, uint64_t ttl_ms) {
	mock_env *e = (mock_env *)impl;
	(void)ttl_ms;
	for (size_t i = 0; i < 16; i++) {
		if (!e->redis[i].active || strcmp(e->redis[i].key, key) == 0) {
			e->redis[i].active = 1;
			snprintf(e->redis[i].key, sizeof(e->redis[i].key), "%s", key);
			size_t cp = len < sizeof(e->redis[i].val) - 1 ? len : sizeof(e->redis[i].val) - 1;
			memcpy(e->redis[i].val, val, cp);
			e->redis[i].val[cp] = '\0';
			return 0;
		}
	}
	return -1;
}

static int mock_redis_del(void *impl, const char *key) {
	mock_env *e = (mock_env *)impl;
	for (size_t i = 0; i < 16; i++) {
		if (e->redis[i].active && strcmp(e->redis[i].key, key) == 0) {
			e->redis[i].active = 0;
			if (strcmp(key, FB_ANNOUNCEMENTS_CACHE_KEY) == 0) e->ann_redis_deleted++;
			return 0;
		}
	}
	if (strcmp(key, FB_ANNOUNCEMENTS_CACHE_KEY) == 0) e->ann_redis_deleted++;
	return 0;
}

static int mock_http_client(const char *method, const char *url,
                            const char *const *headers, size_t header_count,
                            const char *body, size_t body_len,
                            int *status_out, char *resp_buf, size_t resp_cap) {
	(void)headers;
	(void)header_count;
	(void)body;
	(void)body_len;
	if (g_env_ptr) {
		snprintf(g_env_ptr->last_http_method, sizeof(g_env_ptr->last_http_method), "%s", method);
		snprintf(g_env_ptr->last_http_url, sizeof(g_env_ptr->last_http_url), "%s", url);
	}
	*status_out = 200;
	if (strstr(url, "/1/validate-token") != NULL) {
		snprintf(resp_buf, resp_cap, "{\"valid\":true,\"user_name\":\"lb_tester\"}");
	} else if (strstr(url, "/v1/customers") != NULL) {
		snprintf(resp_buf, resp_cap, "{\"id\":\"cus_stripe_new\"}");
	} else if (strstr(url, "/v1/checkout/sessions") != NULL) {
		snprintf(resp_buf, resp_cap, "{\"id\":\"cs_1\",\"url\":\"https://checkout.stripe.com/pay/cs_1\"}");
	} else if (strstr(url, "/v1/billing_portal/sessions") != NULL) {
		snprintf(resp_buf, resp_cap, "{\"id\":\"bps_1\",\"url\":\"https://billing.stripe.com/p/bps_1\"}");
	} else if (strstr(url, "/v1/subscriptions") != NULL) {
		snprintf(resp_buf, resp_cap,
		         "{\"data\":[{\"id\":\"sub_9\",\"status\":\"active\",\"current_period_end\":1893456000,\"price\":\"price_annual_test\"}]}");
	} else if (strstr(url, "method=track.getInfo") != NULL) {
		snprintf(resp_buf, resp_cap, "{\"track\":{\"userplaycount\":\"19\",\"userloved\":\"1\"}}");
	} else if (strstr(url, "method=artist.getInfo") != NULL) {
		snprintf(resp_buf, resp_cap, "{\"artist\":{\"stats\":{\"userplaycount\":\"84\"}}}");
	} else {
		snprintf(resp_buf, resp_cap, "{}");
	}
	return 0;
}

static void free_resp(hw_app_http_resp *r) {
	if (r->body && r->body != r->inline_body) free(r->body);
	memset(r, 0, sizeof(*r));
}

static int do_http_host(const fb_feature_module *mod, void *st, const char *method,
                        const char *host, const char *path, const char *query, const char *body,
                        const hw_app_header *hdrs, size_t hdr_count, hw_app_http_resp *resp) {
	memset(resp, 0, sizeof(*resp));
	hw_app_http_req req;
	memset(&req, 0, sizeof(req));
	req.method = method;
	req.path = path;
	req.query = query ? query : "";
	req.host = host;
	req.client_ip = "203.0.113.10";
	req.headers = hdrs;
	req.header_count = hdr_count;
	req.body = (const uint8_t *)body;
	req.body_len = body ? strlen(body) : 0;
	return mod->on_http(st, &req, resp);
}

static int do_http(const fb_feature_module *mod, void *st, const char *method,
                   const char *path, const char *query, const char *body,
                   const hw_app_header *hdrs, size_t hdr_count, hw_app_http_resp *resp) {
	return do_http_host(mod, st, method, "fracit.al", path, query, body, hdrs, hdr_count, resp);
}

static int resp_has_header(const hw_app_http_resp *r, const char *expected) {
	for (size_t i = 0; i < r->extra_header_count; i++) {
		if (strcasecmp(r->extra_headers[i], expected) == 0) return 1;
	}
	return 0;
}

static void test_legal_and_blog_pages(const fb_feature_module *mod, void *st) {
	hw_app_http_resp resp;

	/* GET /privacy on fracit.al */
	assert(do_http_host(mod, st, "GET", "fracit.al", "/privacy", NULL, NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strcmp(resp.content_type, "text/html; charset=utf-8") == 0);
	assert(resp_has_header(&resp, "Cache-Control: public, max-age=300"));
	assert(strstr((const char *)resp.body, "Privacy Policy") != NULL);
	assert(strstr((const char *)resp.body, "Effective November 17, 2026") != NULL);
	assert(strstr((const char *)resp.body, "contact@fracit.al") != NULL);
	assert(strstr((const char *)resp.body, "id=\"history\"") != NULL);
	assert(strstr((const char *)resp.body, "id=\"ads\"") != NULL);
	assert(strstr((const char *)resp.body, "id=\"rights\"") != NULL);
	free_resp(&resp);

	/* HEAD /privacy */
	assert(do_http_host(mod, st, "HEAD", "fracit.al", "/privacy", NULL, NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strcmp(resp.content_type, "text/html; charset=utf-8") == 0);
	assert(resp_has_header(&resp, "Cache-Control: public, max-age=300"));
	assert(resp.body_len == 0);
	free_resp(&resp);

	/* GET /tos on www.fracit.al */
	assert(do_http_host(mod, st, "GET", "www.fracit.al", "/tos", NULL, NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strcmp(resp.content_type, "text/html; charset=utf-8") == 0);
	assert(resp_has_header(&resp, "Cache-Control: public, max-age=300"));
	assert(strstr((const char *)resp.body, "Terms of Service") != NULL);
	assert(strstr((const char *)resp.body, "1. Who can use Fracital") != NULL);
	assert(strstr((const char *)resp.body, "14. Contact") != NULL);
	free_resp(&resp);

	/* GET /terms -> 301 /tos */
	assert(do_http_host(mod, st, "GET", "fracit.al", "/terms", NULL, NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 301);
	assert(resp_has_header(&resp, "Location: /tos"));
	assert(resp.body_len == 0);
	free_resp(&resp);

	/* GET /blog -> lists DB post + static posts */
	assert(do_http_host(mod, st, "GET", "fracit.al", "/blog", NULL, NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(resp_has_header(&resp, "Cache-Control: public, max-age=300"));
	assert(strstr((const char *)resp.body, "/blog/dev-1") != NULL);
	assert(strstr((const char *)resp.body, "/blog/history-backup") != NULL);
	assert(strstr((const char *)resp.body, "/blog/november-dev-log") != NULL);
	free_resp(&resp);

	/* GET /blog/history-backup -> 200 static post */
	assert(do_http_host(mod, st, "GET", "fracit.al", "/blog/history-backup", NULL, NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "Privacy Policy update: optional history backup") != NULL);
	assert(strstr((const char *)resp.body, "<strong>back up your history to your Fracital account</strong>") != NULL);
	free_resp(&resp);

	/* GET /blog/dev-1 -> 200 DB post */
	assert(do_http_host(mod, st, "GET", "fracit.al", "/blog/dev-1", NULL, NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "<h2>Hello</h2>") != NULL);
	free_resp(&resp);

	/* GET /blog/no-such-post -> 404 */
	assert(do_http_host(mod, st, "GET", "fracit.al", "/blog/no-such-post", NULL, NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 404);
	assert(strstr((const char *)resp.body, "No such post") != NULL);
	free_resp(&resp);

	/* XSS safety in blog Markdown + title */
	assert(do_http_host(mod, st, "GET", "fracit.al", "/blog/xss-test", NULL, NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "<script>alert(1)</script>") == NULL);
	assert(strstr((const char *)resp.body, "&lt;script&gt;alert(1)&lt;/script&gt;") != NULL);
	assert(strstr((const char *)resp.body, "javascript:alert(1)") == NULL);
	assert(strstr((const char *)resp.body, "href=\"https://fracit.al\"") != NULL);
	free_resp(&resp);

	/* Cloak invariant: decoy hosts and NULL host must NOT be handled (return 0) */
	static const char *const k_legal_paths[] = { "/privacy", "/tos", "/terms", "/blog", "/blog/history-backup" };
	for (size_t i = 0; i < sizeof(k_legal_paths) / sizeof(k_legal_paths[0]); i++) {
		assert(do_http_host(mod, st, "GET", "decoy-school.org", k_legal_paths[i], NULL, NULL, NULL, 0, &resp) == 0);
		free_resp(&resp);
		assert(do_http_host(mod, st, "GET", "evilfracit.al", k_legal_paths[i], NULL, NULL, NULL, 0, &resp) == 0);
		free_resp(&resp);
		assert(do_http_host(mod, st, "GET", NULL, k_legal_paths[i], NULL, NULL, NULL, 0, &resp) == 0);
		free_resp(&resp);
	}
}

int main(void) {
	setenv("BETTER_AUTH_SECRET", "test-auth-secret-123", 1);
	setenv("ADMIN_EMAILS", "boss@fracit.al", 1);
	setenv("STRIPE_SECRET_KEY", "sk_test_123", 1);
	setenv("STRIPE_PRICE_MONTHLY", "price_monthly_test", 1);
	setenv("STRIPE_PRICE_ANNUAL", "price_annual_test", 1);
	setenv("LASTFM_API_KEY", "lfm_key_123", 1);
	setenv("LASTFM_API_SECRET", "lfm_sec_123", 1);
	setenv("DISCORD_BOT_TOKEN", "disc_bot_tok", 1);
	setenv("FRACITAL_DISCORD_BOT_OFFLINE", "1", 1);

	mock_env env;
	memset(&env, 0, sizeof(env));
	g_env_ptr = &env;
	env.now_ms = 500000ULL;
	env.wall_sec = 1765865000LL;
	snprintf(env.admin_role, sizeof(env.admin_role), "admin");
	snprintf(env.user_role, sizeof(env.user_role), "user");

	fb_oauth_set_http_client(mock_http_client);

	hw_app_pg_ops pg_ops = { .exec_params = mock_pg_exec };
	hw_app_pg_pool pg = { .impl = &env, .ops = &pg_ops };
	hw_app_redis_ops redis_ops = { .get = mock_redis_get, .set = mock_redis_set, .del = mock_redis_del };
	hw_app_redis redis = { .impl = &env, .ops = &redis_ops };

	hw_app_host_ctx hw;
	memset(&hw, 0, sizeof(hw));
	hw.abi_version = HW_APP_ABI_VERSION;
	hw.pg = &pg;
	hw.redis = &redis;
	hw.now_ms = mock_now_ms;
	hw.wall_sec = mock_wall_sec;
	hw.clock_ud = &env;

	fb_host_api host;
	memset(&host, 0, sizeof(host));
	host.abi_version = FRACITAL_BOT_ABI_VERSION;
	host.hw = &hw;
	host.host_ud = &env;

	const fb_feature_module *mod = fracital_bot_feature_v1();
	assert(mod != NULL);
	char err[128] = { 0 };
	void *st = mod->init(&host, NULL, err, sizeof(err));
	assert(st != NULL);

	char c_adm[256], c_usr[256], c_env[256];
	assert(fb_cookie_sign("tok_admin", "test-auth-secret-123", c_adm, sizeof(c_adm)) == 0);
	assert(fb_cookie_sign("tok_user", "test-auth-secret-123", c_usr, sizeof(c_usr)) == 0);
	assert(fb_cookie_sign("tok_envadmin", "test-auth-secret-123", c_env, sizeof(c_env)) == 0);

	char hval_adm[320], hval_usr[320], hval_env[320];
	snprintf(hval_adm, sizeof(hval_adm), "%s=%s", FB_COOKIE_SESSION, c_adm);
	snprintf(hval_usr, sizeof(hval_usr), "%s=%s", FB_COOKIE_SESSION, c_usr);
	snprintf(hval_env, sizeof(hval_env), "%s=%s", FB_COOKIE_SESSION, c_env);

	hw_app_header adm_hdrs[2] = { { "Cookie", hval_adm }, { "Host", "fracit.al" } };
	hw_app_header usr_hdrs[2] = { { "Cookie", hval_usr }, { "Host", "fracit.al" } };
	hw_app_header env_hdrs[2] = { { "Cookie", hval_env }, { "Host", "fracit.al" } };
	hw_app_header brw_hdrs[1] = { { "Authorization", "Bearer brw_token_admin" } };

	hw_app_http_resp resp;

	/* ---- 1. Web Store ---- */
	const char *bad_theme =
		"{\"kind\":\"theme\",\"name\":\"Bad Theme\",\"version\":\"1.0.0\","
		"\"palette\":{\"primary\":\"#111111\",\"secondary\":\"#222222\",\"tertiary\":\"#333333\","
		"\"quaternary\":\"#444444\",\"accent\":\"#fb74fe\",\"logoPrimary\":\"#ffffff\","
		"\"logoSecondary\":\"#cccccc\",\"textPrimary\":\"#eeeeee\",\"brightness\":\"dark\"},"
		"\"extraCss\":\"body { background: url(https://evil.example/x); }\"}";
	assert(do_http(mod, st, "POST", "/api/me/store", NULL, bad_theme, usr_hdrs, 2, &resp) == 1);
	assert(resp.status == 400);
	free_resp(&resp);

	const char *good_theme =
		"{\"kind\":\"theme\",\"name\":\"Neon Theme\",\"description\":\"Desc\",\"version\":\"1.0.0\","
		"\"tags\":[\"Dark\",\"Sci-Fi!\"],\"palette\":{\"primary\":\"#111111\",\"secondary\":\"#222222\","
		"\"tertiary\":\"#333333\",\"quaternary\":\"#444444\",\"accent\":\"#fb74fe\","
		"\"logoPrimary\":\"#ffffff\",\"logoSecondary\":\"#cccccc\",\"textPrimary\":\"#eeeeee\",\"brightness\":\"dark\"}}";
	assert(do_http(mod, st, "POST", "/api/me/store", NULL, good_theme, usr_hdrs, 2, &resp) == 1);
	assert(resp.status == 201);
	assert(strstr((const char *)resp.body, "\"payload\":") != NULL);
	free_resp(&resp);

	/* Non-admin extension starts pending */
	const char *ext_body =
		"{\"kind\":\"extension\",\"name\":\"Cool Ext\",\"version\":\"1.0.0\","
		"\"matches\":[\"*\"],\"js\":\"console.log(1);\"}";
	assert(do_http(mod, st, "POST", "/api/me/store", NULL, ext_body, usr_hdrs, 2, &resp) == 1);
	assert(resp.status == 201);
	assert(strcmp(env.last_store_status, "pending") == 0);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/store", "kind=theme&sort=popular", NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"total\":1") != NULL);
	assert(strstr((const char *)resp.body, "\"payload\":{") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "POST", "/api/store/neon-theme/install", NULL, NULL, usr_hdrs, 2, &resp) == 1);
	assert(resp.status == 200);
	assert(env.store_installs == 1);
	free_resp(&resp);
	/* Cooldown keeps installs at 1 */
	assert(do_http(mod, st, "POST", "/api/store/neon-theme/install", NULL, NULL, usr_hdrs, 2, &resp) == 1);
	assert(resp.status == 200);
	assert(env.store_installs == 1);
	free_resp(&resp);

	assert(do_http(mod, st, "POST", "/api/me/store/st-1/like", NULL, NULL, usr_hdrs, 2, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"liked\":true") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "POST", "/api/me/store/st-1/report", NULL, "{\"reason\":\"broken css\"}", usr_hdrs, 2, &resp) == 1);
	assert(resp.status == 200);
	assert(env.store_reports == 1);
	free_resp(&resp);

	/* ---- 2. Admin Guard (401 unauthed, 401 Bearer-only, 403 non-admin, 200 admin + ADMIN_EMAILS) ---- */
	assert(do_http(mod, st, "GET", "/api/admin/overview", NULL, NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 401);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/admin/overview", NULL, NULL, brw_hdrs, 1, &resp) == 1);
	assert(resp.status == 401);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/admin/overview", NULL, NULL, usr_hdrs, 2, &resp) == 1);
	assert(resp.status == 403);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/admin/overview", NULL, NULL, env_hdrs, 2, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"new_users7\":5") != NULL);
	assert(strstr((const char *)resp.body, "\"topArtists\":[{\"artist\":\"Post Malone\",\"plays\":25}]") != NULL);
	free_resp(&resp);

	/* Admin users + self-ban guard + ban revokes sessions */
	assert(do_http(mod, st, "GET", "/api/admin/users", NULL, NULL, adm_hdrs, 2, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"adminByEnv\":true") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "POST", "/api/admin/users/admin-1", NULL, "{\"banned\":true}", adm_hdrs, 2, &resp) == 1);
	assert(resp.status == 400);
	free_resp(&resp);

	assert(do_http(mod, st, "POST", "/api/admin/users/user-1", NULL, "{\"banned\":true,\"reason\":\"spam\"}", adm_hdrs, 2, &resp) == 1);
	assert(resp.status == 200);
	assert(env.user_banned == 1 && env.user_sessions_deleted == 1);
	free_resp(&resp);
	env.user_banned = 0;

	/* Admin store moderation */
	assert(do_http(mod, st, "GET", "/api/admin/store", NULL, NULL, adm_hdrs, 2, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"reports\":1") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "PATCH", "/api/admin/store/st-1", NULL,
	               "{\"status\":\"published\",\"featured\":true,\"clearReports\":true}", adm_hdrs, 2, &resp) == 1);
	assert(resp.status == 200);
	assert(env.store_admin_cleared_reports == 1);
	free_resp(&resp);

	/* Admin claims, artists, activity */
	assert(do_http(mod, st, "POST", "/api/admin/claims/11", NULL, "{\"action\":\"approve\"}", adm_hdrs, 2, &resp) == 1);
	assert(resp.status == 200 && env.claim_approved == 1);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/admin/activity", NULL, NULL, adm_hdrs, 2, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"tz\":\"America/New_York\"") != NULL);
	free_resp(&resp);

	/* Admin announcements invalidate Redis cache */
	mock_redis_set(&env, FB_ANNOUNCEMENTS_CACHE_KEY, "{\"cached\":true}", 15, 10000);
	assert(do_http(mod, st, "POST", "/api/admin/announcements", NULL,
	               "{\"title\":\"Live\",\"message\":\"Hello\",\"kind\":\"toast\"}", adm_hdrs, 2, &resp) == 1);
	assert(resp.status == 201);
	assert(env.ann_redis_deleted >= 1);
	free_resp(&resp);

	/* Admin blog, feedback, comment-reports */
	assert(do_http(mod, st, "PUT", "/api/admin/blog/dev-1", NULL,
	               "{\"title\":\"Update\",\"kind\":\"devlog\",\"summary\":\"Sum\",\"bodyMd\":\"# Hi\",\"published\":true}",
	               adm_hdrs, 2, &resp) == 1);
	assert(resp.status == 200 && env.blog_saved == 1);
	free_resp(&resp);

	assert(do_http(mod, st, "PATCH", "/api/admin/feedback/7", NULL, "{\"status\":\"shipped\"}", adm_hdrs, 2, &resp) == 1);
	assert(resp.status == 200 && env.feedback_updated == 1);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/admin/comment-reports", NULL, NULL, adm_hdrs, 2, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"reports\":2") != NULL);
	free_resp(&resp);

	/* Admin promos + raffle draw */
	assert(do_http(mod, st, "POST", "/api/admin/promos/promo-1/draw", NULL, "{\"count\":1}", adm_hdrs, 2, &resp) == 1);
	assert(resp.status == 200 && env.promo_drawn == 1);
	free_resp(&resp);

	/* ---- 3. Social ---- */
	assert(do_http(mod, st, "POST", "/api/me/social/posts", NULL, "{\"body\":\"Hello Social\",\"tag\":\"music\"}", usr_hdrs, 2, &resp) == 1);
	assert(resp.status == 201);
	free_resp(&resp);

	assert(do_http(mod, st, "POST", "/api/me/social/posts/101/replies", NULL, "{\"body\":\"Nice post!\"}", usr_hdrs, 2, &resp) == 1);
	assert(resp.status == 201);
	free_resp(&resp);

	assert(do_http(mod, st, "PUT", "/api/me/social/dms/retention", NULL, "{\"days\":30}", usr_hdrs, 2, &resp) == 1);
	assert(resp.status == 403);
	free_resp(&resp);

	env.now_ms += 2000ULL;
	assert(do_http(mod, st, "POST", "/api/me/social/dms/admin-1", NULL, "{\"body\":\"DM hello\"}", usr_hdrs, 2, &resp) == 1);
	assert(resp.status == 201);
	free_resp(&resp);

	/* Lounge message POST must return 200 (after 1.5s cooldown; immediate hits 429) */
	assert(do_http(mod, st, "POST", "/api/me/social/messages", NULL, "{\"body\":\"Too fast\"}", usr_hdrs, 2, &resp) == 1);
	assert(resp.status == 429);
	free_resp(&resp);
	env.now_ms += 2000ULL;
	assert(do_http(mod, st, "POST", "/api/me/social/messages", NULL, "{\"body\":\"Lounge hi\"}", usr_hdrs, 2, &resp) == 1);
	assert(resp.status == 200);
	free_resp(&resp);

	/* ---- 4. Promos, For-You, Artist Panel, Billing, ListenBrainz, Stats ---- */
	assert(do_http(mod, st, "GET", "/api/promo", NULL, NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"id\":\"promo-1\"") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "POST", "/api/me/promos/promo-1/claim", NULL, NULL, usr_hdrs, 2, &resp) == 1);
	assert(resp.status == 200 && env.promo_entered == 1);
	free_resp(&resp);

	assert(do_http(mod, st, "POST", "/api/game-event", NULL,
	               "{\"game\":\"slope\",\"title\":\"Slope\",\"listener\":\"listener_1234\"}", usr_hdrs, 2, &resp) == 1);
	assert(resp.status == 200 && env.game_events == 1);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/for-you", "listener=listener_1234", NULL, usr_hdrs, 2, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"signedIn\":true") != NULL);
	assert(strstr((const char *)resp.body, "\"coldStart\":false") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/me/artist-panel/art-1/stats", NULL, NULL, usr_hdrs, 2, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"totalPlays\":100") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "POST", "/api/me/billing/checkout", NULL, "{\"plan\":\"annual\"}", usr_hdrs, 2, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "checkout.stripe.com/pay/cs_1") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "POST", "/api/me/billing/portal", NULL, NULL, usr_hdrs, 2, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "billing.stripe.com/p/bps_1") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "POST", "/api/me/billing/sync", NULL, NULL, usr_hdrs, 2, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"status\":\"active\"") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "POST", "/api/me/listenbrainz", NULL, "{\"token\":\"lb_tok_123456\"}", usr_hdrs, 2, &resp) == 1);
	assert(resp.status == 200 && env.lb_connected == 1);
	assert(strstr((const char *)resp.body, "\"username\":\"lb_tester\"") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/me", NULL, NULL, env_hdrs, 2, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"isAdmin\":true") != NULL);
	assert(strstr((const char *)resp.body, "\"lb_tester\"") != NULL);
	assert(strstr((const char *)resp.body, "\"discordActivity\":true") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "POST", "/api/me/stats/tracks", NULL,
	               "{\"tracks\":[{\"key\":\"k1\",\"title\":\"One More Time\",\"artist\":\"Daft Punk\"}]}",
	               usr_hdrs, 2, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"userPlays\":19") != NULL);
	assert(strstr((const char *)resp.body, "\"loved\":true") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/me/stats/artist", "name=Daft%20Punk", NULL, usr_hdrs, 2, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"userPlays\":84") != NULL);
	free_resp(&resp);

	test_legal_and_blog_pages(mod, st);

	mod->destroy(st);
	printf("test_store_admin_social: ALL PASSED\n");
	return 0;
}

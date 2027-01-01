/*
 * test_fracital_api.c - Unit & integration tests for Fracital's ported C11
 * non-sensitive backend HTTP APIs (announcements, blog, store, profiles,
 * playlists, streaks, activity, comments, feedback, export, and Stripe
 * billing status + HMAC-SHA256 webhook verification with Discord role sync).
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

#include <openssl/evp.h>
#include <openssl/hmac.h>

extern const fb_feature_module *fracital_bot_feature_v1(void);

/* ---- Mock Postgres, Redis, and Discord REST ---- */

typedef struct mock_playlist {
	int active;
	char id[64];
	char user_id[64];
	char name[128];
} mock_playlist;

typedef struct mock_comment {
	int active;
	long long id;
	char kind[16];
	char target[128];
	char user_id[64];
	char body[1024];
} mock_comment;

typedef struct mock_feedback {
	int active;
	long long id;
	char user_id[64];
	char type[32];
	char category[64];
	char title[256];
	char body[1024];
} mock_feedback;

typedef struct mock_redis_kv {
	int active;
	char key[256];
	char val[4096];
} mock_redis_kv;

typedef struct mock_rest_call {
	char method[16];
	char path[256];
} mock_rest_call;

typedef struct mock_game_save {
	int active;
	char key[64];
	char title[128];
	char hash[64];
	char data[8192];
	int size;
} mock_game_save;

typedef struct mock_env {
	uint64_t now_ms;
	int64_t wall_sec;

	/* User & session */
	char user_id[64];
	char user_name[64];
	char user_email[128];
	char user_username[64];
	char user_image[256];
	char user_discord_id[64];
	char session_token[96];

	/* Profile */
	char bio[320];
	char banner[256];
	char banner_color[16];
	char hidden[256];
	char interests[512];
	char links[512];
	int profile_private;

	/* Streak & activity */
	int streak_current;
	int streak_best;
	int streak_today_sec;
	int activity_count;

	/* Billing */
	char customer_id[64];
	char subscription_id[64];
	char billing_status[32];
	char billing_plan[32];
	int had_premium;

	/* Game saves & history backup */
	mock_game_save game_saves[8];
	int history_enabled;
	int history_count;
	char saved_item_id[64];
	char saved_artist_id[64];
	char feedback_key[128];
	int feedback_score;
	int followed_count;

	/* Collections */
	mock_playlist playlists[16];
	mock_comment comments[16];
	long long next_comment_id;
	mock_feedback feedbacks[16];
	long long next_feedback_id;
	mock_redis_kv redis[16];
	int announcements_db_hits;

	/* Discord REST recording */
	mock_rest_call rest_calls[32];
	size_t rest_call_count;
} mock_env;

static uint64_t mock_now_ms(void *ud) {
	return ((mock_env *)ud)->now_ms;
}

static int64_t mock_wall_sec(void *ud) {
	return ((mock_env *)ud)->wall_sec;
}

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

	/* Session authentication query (from accounts_auth.c). */
	if (strstr(sql, "FROM \"session\" s") != NULL) {
		if (params[0] && strcmp(params[0], e->session_token) == 0) {
			char exp_s[32];
			snprintf(exp_s, sizeof(exp_s), "%lld", (long long)(e->wall_sec + 3600));
			const char *v[8] = {
				"sess-1", e->session_token, exp_s,
				e->user_id, e->user_name, e->user_email, "t", ""
			};
			pg_fill(out, 1, 8, v);
		}
		return 0;
	}

	/* User meta + billing query (from accounts_auth.c pg_load_user_meta). */
	if (strstr(sql, "COALESCE(m.role, 'user')") != NULL) {
		const char *paid = (strcmp(e->billing_status, "active") == 0) ? "t" : "f";
		const char *hadp = e->had_premium ? "t" : "f";
		const char *plan = e->billing_plan[0] ? e->billing_plan : "";
		const char *v[8] = { "user", "f", e->user_username, "f", "f", paid, plan, hadp };
		pg_fill(out, 1, 8, v);
		return 0;
	}

	/* Announcements. */
	if (strstr(sql, "FROM fracital_announcements") != NULL) {
		e->announcements_db_hits++;
		const char *v[14] = {
			"launch-1", "Fracital C11 Launch", "Hot-reloadable backend live!",
			"banner", "accent", "#fb74fe", "Read more", "https://fracit.al/blog",
			"t", "0", "all", "top_float", "2026-12-16T00:00:00Z", ""
		};
		pg_fill(out, 1, 14, v);
		return 0;
	}

	/* Blog list & single post. */
	if (strstr(sql, "FROM fracital_blog_posts") != NULL) {
		if (strstr(sql, "WHERE slug = $1") != NULL) {
			if (strcmp(params[0], "hello-c11") == 0) {
				const char *v[6] = {
					"hello-c11", "Hello C11", "devlog", "Porting to holyWisp",
					"# Hello\nPure C11.", "2026-12-15T12:00:00Z"
				};
				pg_fill(out, 1, 6, v);
			}
			return 0;
		}
		const char *v[5] = {
			"hello-c11", "Hello C11", "devlog", "Porting to holyWisp", "2026-12-15T12:00:00Z"
		};
		pg_fill(out, 1, 5, v);
		return 0;
	}

	/* Store catalog & single item. */
	if (strstr(sql, "SELECT COUNT(*) AS total FROM fracital_store_items") != NULL) {
		const char *v[1] = { "1" };
		pg_fill(out, 1, 1, v);
		return 0;
	}
	if (strstr(sql, "FROM fracital_store_items") != NULL) {
		if (strstr(sql, "WHERE (i.id = $1") != NULL) {
			if (strcmp(params[0], "item-1") == 0 || strcasecmp(params[0], "midnight-neon") == 0) {
				const char *v[15] = {
					"item-1", "midnight-neon", "theme", "published", "Midnight Neon",
					"Dark purple theme", "1.0.0", "dark", "t", "42", "12",
					e->user_id, e->user_name, e->user_username, "2026-12-10T00:00:00Z"
				};
				pg_fill(out, 1, 15, v);
			}
			return 0;
		}
		const char *v[15] = {
			"item-1", "midnight-neon", "theme", "published", "Midnight Neon",
			"Dark purple theme", "1.0.0", "dark", "t", "42", "12",
			e->user_id, e->user_name, e->user_username, "2026-12-10T00:00:00Z"
		};
		pg_fill(out, 1, 15, v);
		return 0;
	}

	/* Public profile lookup. */
	if (strstr(sql, "LEFT JOIN fracital_profiles p") != NULL) {
		if (strcasecmp(params[0], e->user_username) == 0 || strcmp(params[0], e->user_id) == 0) {
			const char *priv = e->profile_private ? "t" : "f";
			const char *hid = e->hidden[0] ? e->hidden : "[]";
			const char *ints = e->interests[0] ? e->interests : "[]";
			const char *lnks = e->links[0] ? e->links : "[]";
			const char *v[14] = {
				e->user_id, e->user_name, e->user_image, "2026-01-01T00:00:00Z",
				e->user_username, "f", e->bio, e->banner, e->banner_color, priv,
				hid, ints, lnks, "null"
			};
			pg_fill(out, 1, 14, v);
		}
		return 0;
	}

	/* Follower/following counts & follows mutations. */
	if (strstr(sql, "INSERT INTO fracital_user_follows") != NULL) {
		e->followed_count++;
		return 0;
	}
	if (strstr(sql, "DELETE FROM fracital_user_follows") != NULL) {
		if (e->followed_count > 0) e->followed_count--;
		return 0;
	}
	if (strstr(sql, "FROM fracital_user_follows") != NULL) {
		const char *v[3] = { "7", "3", e->followed_count > 0 ? "t" : "f" };
		pg_fill(out, 1, 3, v);
		return 0;
	}

	/* Account user/username/image mutations. */
	if (strstr(sql, "UPDATE \"user\" SET name =") != NULL) {
		snprintf(e->user_name, sizeof(e->user_name), "%s", params[1]);
		return 0;
	}
	if (strstr(sql, "UPDATE \"user\" SET image = NULL") != NULL && nparams == 1) {
		e->user_image[0] = '\0';
		return 0;
	}
	if (strstr(sql, "UPDATE \"user\" SET image =") != NULL && nparams >= 2) {
		snprintf(e->user_image, sizeof(e->user_image), "%s", params[1]);
		return 0;
	}
	if (strstr(sql, "FROM fracital_user_meta WHERE lower(username)") != NULL) {
		if (strcmp(params[0], "takenname") == 0) {
			const char *v[1] = { "1" };
			pg_fill(out, 1, 1, v);
		}
		return 0;
	}
	if (strstr(sql, "INSERT INTO fracital_user_meta (user_id, username)") != NULL) {
		snprintf(e->user_username, sizeof(e->user_username), "%s", params[1]);
		return 0;
	}

	/* Own profile GET & PATCH. */
	if (strstr(sql, "FROM fracital_profiles WHERE user_id = $1") != NULL) {
		const char *priv = e->profile_private ? "t" : "f";
		const char *hid = e->hidden[0] ? e->hidden : "[]";
		const char *ints = e->interests[0] ? e->interests : "[]";
		const char *lnks = e->links[0] ? e->links : "[]";
		if (strstr(sql, "SELECT COALESCE(bio, ''), COALESCE(banner, '')") != NULL) {
			const char *v[8] = {
				e->bio, e->banner, e->banner_color, priv, hid, ints, lnks, "null"
			};
			pg_fill(out, 1, 8, v);
		} else if (strstr(sql, "COALESCE(banner, '')") != NULL) {
			const char *v[8] = {
				e->bio, e->banner_color, priv, e->banner, hid, ints, lnks, "null"
			};
			pg_fill(out, 1, 8, v);
		} else {
			const char *v[3] = { e->bio, e->banner_color, priv };
			pg_fill(out, 1, 3, v);
		}
		return 0;
	}
	if (strstr(sql, "INSERT INTO fracital_profiles (user_id, banner, banner_crop") != NULL) {
		if (nparams >= 2) snprintf(e->banner, sizeof(e->banner), "%s", params[1]);
		else e->banner[0] = '\0';
		return 0;
	}
	if (strstr(sql, "INSERT INTO fracital_profiles") != NULL) {
		snprintf(e->bio, sizeof(e->bio), "%s", params[1]);
		snprintf(e->banner_color, sizeof(e->banner_color), "%s", params[2]);
		e->profile_private = (strcmp(params[3], "true") == 0) ? 1 : 0;
		if (nparams >= 7) {
			snprintf(e->hidden, sizeof(e->hidden), "%s", params[4]);
			snprintf(e->interests, sizeof(e->interests), "%s", params[5]);
			snprintf(e->links, sizeof(e->links), "%s", params[6]);
		}
		return 0;
	}

	/* Playlists. */
	if (strstr(sql, "SELECT COUNT(*) FROM fracital_playlists") != NULL) {
		int cnt = 0;
		for (size_t i = 0; i < 16; i++) if (e->playlists[i].active) cnt++;
		char buf[16];
		snprintf(buf, sizeof(buf), "%d", cnt);
		const char *v[1] = { buf };
		pg_fill(out, 1, 1, v);
		return 0;
	}
	if (strstr(sql, "INSERT INTO fracital_playlists") != NULL) {
		for (size_t i = 0; i < 16; i++) {
			if (!e->playlists[i].active) {
				e->playlists[i].active = 1;
				snprintf(e->playlists[i].id, sizeof(e->playlists[i].id), "%s", params[0]);
				snprintf(e->playlists[i].user_id, sizeof(e->playlists[i].user_id), "%s", params[1]);
				snprintf(e->playlists[i].name, sizeof(e->playlists[i].name), "%s", params[2]);
				return 0;
			}
		}
		return -1;
	}
	if (strstr(sql, "DELETE FROM fracital_playlists") != NULL) {
		for (size_t i = 0; i < 16; i++) {
			if (e->playlists[i].active && strcmp(e->playlists[i].id, params[0]) == 0 &&
			    strcmp(e->playlists[i].user_id, params[1]) == 0) {
				e->playlists[i].active = 0;
				const char *v[1] = { params[0] };
				pg_fill(out, 1, 1, v);
				return 0;
			}
		}
		return 0;
	}
	if (strstr(sql, "FROM fracital_playlists p") != NULL ||
	    strstr(sql, "SELECT id, name, created_at::text FROM fracital_playlists") != NULL) {
		const char *vals[48];
		size_t n = 0;
		for (size_t i = 0; i < 16 && n < 16; i++) {
			if (e->playlists[i].active && strcmp(e->playlists[i].user_id, params[0]) == 0) {
				vals[n * 3 + 0] = e->playlists[i].id;
				vals[n * 3 + 1] = e->playlists[i].name;
				vals[n * 3 + 2] = strstr(sql, "COUNT(") ? "0" : "2026-12-16T00:00:00Z";
				n++;
			}
		}
		if (n > 0) pg_fill(out, n, 3, vals);
		return 0;
	}
	if (strstr(sql, "FROM fracital_playlists WHERE id = $1") != NULL) {
		for (size_t i = 0; i < 16; i++) {
			if (e->playlists[i].active && strcmp(e->playlists[i].id, params[0]) == 0 &&
			    strcmp(e->playlists[i].user_id, params[1]) == 0) {
				const char *v[2] = { e->playlists[i].id, e->playlists[i].name };
				pg_fill(out, 1, 2, v);
				return 0;
			}
		}
		return 0;
	}
	if (strstr(sql, "UPDATE fracital_playlists SET name = $3") != NULL) {
		for (size_t i = 0; i < 16; i++) {
			if (e->playlists[i].active && strcmp(e->playlists[i].id, params[0]) == 0 &&
			    strcmp(e->playlists[i].user_id, params[1]) == 0) {
				snprintf(e->playlists[i].name, sizeof(e->playlists[i].name), "%s", params[2]);
				const char *v[1] = { e->playlists[i].id };
				pg_fill(out, 1, 1, v);
				return 0;
			}
		}
		return 0;
	}
	if (strstr(sql, "SELECT COUNT(*), COALESCE(MAX(position), 0) FROM fracital_playlist_tracks") != NULL) {
		const char *v[2] = { "0", "0" };
		pg_fill(out, 1, 2, v);
		return 0;
	}
	if (strstr(sql, "INSERT INTO fracital_playlist_tracks") != NULL) {
		const char *v[1] = { params[1] };
		pg_fill(out, 1, 1, v);
		return 0;
	}
	if (strstr(sql, "FROM fracital_playlist_tracks") != NULL) {
		return 0;
	}

	/* Streaks & activity. */
	if (strstr(sql, "INSERT INTO fracital_streaks") != NULL) {
		e->streak_current++;
		if (e->streak_current > e->streak_best) e->streak_best = e->streak_current;
		e->streak_today_sec += 60;
		char c1[16], c2[16], c3[16];
		snprintf(c1, sizeof(c1), "%d", e->streak_current);
		snprintf(c2, sizeof(c2), "%d", e->streak_best);
		snprintf(c3, sizeof(c3), "%d", e->streak_today_sec);
		const char *v[4] = { c1, c2, c3, "2026-12-16" };
		pg_fill(out, 1, 4, v);
		return 0;
	}
	if (strstr(sql, "FROM fracital_streaks WHERE user_id = $1") != NULL) {
		char c1[16], c2[16], c3[16];
		snprintf(c1, sizeof(c1), "%d", e->streak_current);
		snprintf(c2, sizeof(c2), "%d", e->streak_best);
		snprintf(c3, sizeof(c3), "%d", e->streak_today_sec);
		if (strstr(sql, "today_seconds") != NULL) {
			const char *v[4] = { c1, c2, c3, "2026-12-16" };
			pg_fill(out, 1, 4, v);
		} else {
			const char *v[3] = { c1, c2, "2026-12-16" };
			pg_fill(out, 1, 3, v);
		}
		return 0;
	}
	if (strstr(sql, "INSERT INTO fracital_activity_hours") != NULL) {
		e->activity_count++;
		return 0;
	}
	if (strstr(sql, "FROM fracital_activity_hours") != NULL) {
		if (e->activity_count > 0) {
			const char *v[1] = { "2026-12-16T06:00:00Z" };
			pg_fill(out, 1, 1, v);
		}
		return 0;
	}

	if (strstr(sql, "INSERT INTO artist_media") != NULL ||
	    strstr(sql, "INSERT INTO fracital_profile_media") != NULL) {
		return 0;
	}
	if (strstr(sql, "FROM artist_media WHERE id = $1") != NULL) {
		if (strcmp(params[0], "av1") == 0) {
			const char *v[2] = { "image/png", "89504e47" };
			pg_fill(out, 1, 2, v);
		}
		return 0;
	}
	if (strstr(sql, "FROM fracital_profile_media WHERE id = $1") != NULL) {
		if (strcmp(params[0], "bn1") == 0) {
			const char *v[2] = { "image/webp", "52494646" };
			pg_fill(out, 1, 2, v);
		}
		return 0;
	}
	if (strstr(sql, "FROM fracital_settings WHERE user_id = $1") != NULL) {
		const char *v[2] = { "{\"theme\":\"dark\"}", "2026-12-16T00:00:00Z" };
		pg_fill(out, 1, 2, v);
		return 0;
	}
	if (strstr(sql, "INSERT INTO fracital_history_backup") != NULL) {
		e->history_enabled = (strcmp(params[1], "true") == 0) ? 1 : 0;
		if (!e->history_enabled) e->history_count = 0;
		const char *en = e->history_enabled ? "t" : "f";
		char cnt[16];
		snprintf(cnt, sizeof(cnt), "%d", e->history_count);
		const char *v[3] = { en, cnt, "2026-12-16T00:00:00Z" };
		pg_fill(out, 1, 3, v);
		return 0;
	}
	if (strstr(sql, "UPDATE fracital_history_backup") != NULL) {
		e->history_count = 1;
		const char *v[5] = {
			"t", "1", "2026-12-16T00:05:00Z",
			"[{\"id\":\"v1\",\"url\":\"https://example.com\",\"title\":\"Example\",\"at\":100}]",
			"{\"ids\":[],\"ranges\":[],\"clearedBefore\":0}"
		};
		pg_fill(out, 1, 5, v);
		return 0;
	}
	if (strstr(sql, "SELECT enabled FROM fracital_history_backup") != NULL) {
		const char *en = e->history_enabled ? "t" : "f";
		pg_fill(out, 1, 1, &en);
		return 0;
	}
	if (strstr(sql, "FROM fracital_history_backup WHERE user_id = $1") != NULL) {
		const char *en = e->history_enabled ? "t" : "f";
		char cnt[16];
		snprintf(cnt, sizeof(cnt), "%d", e->history_count);
		const char *v[5] = { en, cnt, "2026-12-16T00:00:00Z", "[]", "{\"ids\":[],\"ranges\":[],\"clearedBefore\":0}" };
		pg_fill(out, 1, 5, v);
		return 0;
	}

	/* Game saves. */
	if (strstr(sql, "SELECT COUNT(*), COALESCE(SUM(size), 0) FROM fracital_game_saves") != NULL) {
		int cnt = 0;
		long long sum = 0;
		for (size_t i = 0; i < 8; i++) {
			if (e->game_saves[i].active && strcmp(e->game_saves[i].key, params[1]) != 0) {
				cnt++;
				sum += e->game_saves[i].size;
			}
		}
		char cbuf[16], sbuf[32];
		snprintf(cbuf, sizeof(cbuf), "%d", cnt);
		snprintf(sbuf, sizeof(sbuf), "%lld", sum);
		const char *v[2] = { cbuf, sbuf };
		pg_fill(out, 1, 2, v);
		return 0;
	}
	if (strstr(sql, "SELECT size FROM fracital_game_saves") != NULL) {
		for (size_t i = 0; i < 8; i++) {
			if (e->game_saves[i].active && strcmp(e->game_saves[i].key, params[1]) == 0) {
				char sbuf[32];
				snprintf(sbuf, sizeof(sbuf), "%d", e->game_saves[i].size);
				const char *v[1] = { sbuf };
				pg_fill(out, 1, 1, v);
				return 0;
			}
		}
		return 0;
	}
	if (strstr(sql, "INSERT INTO fracital_game_saves") != NULL) {
		int slot = -1;
		for (size_t i = 0; i < 8; i++) {
			if (e->game_saves[i].active && strcmp(e->game_saves[i].key, params[1]) == 0) {
				slot = (int)i;
				break;
			}
			if (!e->game_saves[i].active && slot < 0) slot = (int)i;
		}
		assert(slot >= 0);
		e->game_saves[slot].active = 1;
		snprintf(e->game_saves[slot].key, sizeof(e->game_saves[slot].key), "%s", params[1]);
		snprintf(e->game_saves[slot].title, sizeof(e->game_saves[slot].title), "%s", params[2]);
		snprintf(e->game_saves[slot].hash, sizeof(e->game_saves[slot].hash), "%s", params[3]);
		snprintf(e->game_saves[slot].data, sizeof(e->game_saves[slot].data), "%s", params[4]);
		e->game_saves[slot].size = atoi(params[5]);
		const char *v[1] = { "2026-12-16T01:00:00Z" };
		pg_fill(out, 1, 1, v);
		return 0;
	}
	if (strstr(sql, "SELECT title, hash, data, updated_at::text FROM fracital_game_saves") != NULL) {
		for (size_t i = 0; i < 8; i++) {
			if (e->game_saves[i].active && strcmp(e->game_saves[i].key, params[1]) == 0) {
				const char *v[4] = {
					e->game_saves[i].title, e->game_saves[i].hash,
					e->game_saves[i].data, "2026-12-16T01:00:00Z"
				};
				pg_fill(out, 1, 4, v);
				return 0;
			}
		}
		return 0;
	}
	if (strstr(sql, "DELETE FROM fracital_game_saves") != NULL) {
		for (size_t i = 0; i < 8; i++) {
			if (e->game_saves[i].active && strcmp(e->game_saves[i].key, params[1]) == 0) {
				e->game_saves[i].active = 0;
			}
		}
		return 0;
	}
	if (strstr(sql, "FROM fracital_game_saves") != NULL) {
		const char *vals[5 * 8];
		char sizes[8][32];
		size_t n = 0;
		for (size_t i = 0; i < 8; i++) {
			if (e->game_saves[i].active) {
				snprintf(sizes[n], sizeof(sizes[n]), "%d", e->game_saves[i].size);
				vals[n * 5 + 0] = e->game_saves[i].key;
				vals[n * 5 + 1] = e->game_saves[i].title;
				vals[n * 5 + 2] = e->game_saves[i].hash;
				vals[n * 5 + 3] = sizes[n];
				vals[n * 5 + 4] = "2026-12-16T01:00:00Z";
				n++;
			}
		}
		if (n > 0) pg_fill(out, n, 5, vals);
		return 0;
	}

	/* Saved items, artists, track feedback, comment actions, feedback votes. */
	if (strstr(sql, "INSERT INTO fracital_saved_items") != NULL) {
		snprintf(e->saved_item_id, sizeof(e->saved_item_id), "%s", params[2]);
		return 0;
	}
	if (strstr(sql, "DELETE FROM fracital_saved_items") != NULL) {
		e->saved_item_id[0] = '\0';
		return 0;
	}
	if (strstr(sql, "INSERT INTO fracital_saved_artists") != NULL) {
		snprintf(e->saved_artist_id, sizeof(e->saved_artist_id), "%s", params[1]);
		return 0;
	}
	if (strstr(sql, "DELETE FROM fracital_saved_artists") != NULL) {
		e->saved_artist_id[0] = '\0';
		return 0;
	}
	if (strstr(sql, "INSERT INTO fracital_track_feedback") != NULL) {
		snprintf(e->feedback_key, sizeof(e->feedback_key), "%s", params[1]);
		e->feedback_score = atoi(params[2]);
		return 0;
	}
	if (strstr(sql, "DELETE FROM fracital_track_feedback") != NULL) {
		e->feedback_key[0] = '\0';
		e->feedback_score = 0;
		return 0;
	}
	if (strstr(sql, "FROM fracital_track_feedback") != NULL && strstr(sql, "COUNT(*)") == NULL) {
		if (e->feedback_key[0]) {
			char sc[8];
			snprintf(sc, sizeof(sc), "%d", e->feedback_score);
			const char *v[3] = { e->feedback_key, sc, "{\"id\":\"t1\",\"title\":\"Song\",\"artist\":\"Art\"}" };
			pg_fill(out, 1, 3, v);
		}
		return 0;
	}
	if (strstr(sql, "UPDATE fracital_comments SET body = $3") != NULL) {
		long long cid = strtoll(params[0], NULL, 10);
		for (size_t i = 0; i < 16; i++) {
			if (e->comments[i].active && e->comments[i].id == cid &&
			    strcmp(e->comments[i].user_id, params[1]) == 0) {
				snprintf(e->comments[i].body, sizeof(e->comments[i].body), "%s", params[2]);
				const char *v[4] = { params[0], e->comments[i].body, "2026-12-16T06:00:00Z", "2026-12-16T06:05:00Z" };
				pg_fill(out, 1, 4, v);
				return 0;
			}
		}
		return 0;
	}
	if (strstr(sql, "DELETE FROM fracital_comments WHERE id =") != NULL) {
		long long cid = strtoll(params[0], NULL, 10);
		for (size_t i = 0; i < 16; i++) {
			if (e->comments[i].active && e->comments[i].id == cid) {
				e->comments[i].active = 0;
				const char *v[1] = { params[0] };
				pg_fill(out, 1, 1, v);
				return 0;
			}
		}
		return 0;
	}
	if (strstr(sql, "INSERT INTO fracital_comment_reports") != NULL) {
		const char *v[1] = { params[0] };
		pg_fill(out, 1, 1, v);
		return 0;
	}
	if (strstr(sql, "FROM fracital_feature_request_votes") != NULL &&
	    strstr(sql, "SELECT COUNT(*)") != NULL) {
		const char *v[1] = { "3" };
		pg_fill(out, 1, 1, v);
		return 0;
	}
	if (strstr(sql, "DELETE FROM fracital_feature_requests WHERE id =") != NULL) {
		const char *v[1] = { params[0] };
		pg_fill(out, 1, 1, v);
		return 0;
	}

	/* Comments. */
	if (strstr(sql, "INSERT INTO fracital_comments") != NULL) {
		for (size_t i = 0; i < 16; i++) {
			if (!e->comments[i].active) {
				e->comments[i].active = 1;
				e->comments[i].id = ++e->next_comment_id;
				snprintf(e->comments[i].kind, sizeof(e->comments[i].kind), "%s", params[0]);
				snprintf(e->comments[i].target, sizeof(e->comments[i].target), "%s", params[1]);
				snprintf(e->comments[i].user_id, sizeof(e->comments[i].user_id), "%s", params[2]);
				snprintf(e->comments[i].body, sizeof(e->comments[i].body), "%s", params[3]);
				char id_s[32];
				snprintf(id_s, sizeof(id_s), "%lld", e->comments[i].id);
				const char *v[1] = { id_s };
				pg_fill(out, 1, 1, v);
				return 0;
			}
		}
		return -1;
	}
	if (strstr(sql, "FROM fracital_comments c") != NULL) {
		const char *vals[8 * 16];
		char id_strs[16][32];
		size_t n = 0;
		for (size_t i = 0; i < 16; i++) {
			if (e->comments[i].active && strcmp(e->comments[i].kind, params[0]) == 0 &&
			    strcmp(e->comments[i].target, params[1]) == 0) {
				snprintf(id_strs[n], sizeof(id_strs[n]), "%lld", e->comments[i].id);
				vals[n * 8 + 0] = id_strs[n];
				vals[n * 8 + 1] = e->comments[i].body;
				vals[n * 8 + 2] = "2026-12-16T06:00:00Z";
				vals[n * 8 + 3] = "";
				vals[n * 8 + 4] = e->user_id;
				vals[n * 8 + 5] = e->user_name;
				vals[n * 8 + 6] = e->user_username;
				vals[n * 8 + 7] = "";
				n++;
			}
		}
		if (n > 0) pg_fill(out, n, 8, vals);
		return 0;
	}
	if (strstr(sql, "FROM fracital_comments WHERE user_id = $1") != NULL) {
		const char *vals[5 * 16];
		char id_strs[16][32];
		size_t n = 0;
		for (size_t i = 0; i < 16; i++) {
			if (e->comments[i].active && strcmp(e->comments[i].user_id, params[0]) == 0) {
				snprintf(id_strs[n], sizeof(id_strs[n]), "%lld", e->comments[i].id);
				vals[n * 5 + 0] = id_strs[n];
				vals[n * 5 + 1] = e->comments[i].kind;
				vals[n * 5 + 2] = e->comments[i].target;
				vals[n * 5 + 3] = e->comments[i].body;
				vals[n * 5 + 4] = "2026-12-16T06:00:00Z";
				n++;
			}
		}
		if (n > 0) pg_fill(out, n, 5, vals);
		return 0;
	}

	/* Feedback. */
	if (strstr(sql, "INSERT INTO fracital_feature_requests") != NULL) {
		for (size_t i = 0; i < 16; i++) {
			if (!e->feedbacks[i].active) {
				e->feedbacks[i].active = 1;
				e->feedbacks[i].id = ++e->next_feedback_id;
				snprintf(e->feedbacks[i].user_id, sizeof(e->feedbacks[i].user_id), "%s", params[0]);
				snprintf(e->feedbacks[i].type, sizeof(e->feedbacks[i].type), "%s", params[1]);
				snprintf(e->feedbacks[i].category, sizeof(e->feedbacks[i].category), "%s", params[2]);
				snprintf(e->feedbacks[i].title, sizeof(e->feedbacks[i].title), "%s", params[3]);
				snprintf(e->feedbacks[i].body, sizeof(e->feedbacks[i].body), "%s", params[4]);
				char id_s[32];
				snprintf(id_s, sizeof(id_s), "%lld", e->feedbacks[i].id);
				const char *v[1] = { id_s };
				pg_fill(out, 1, 1, v);
				return 0;
			}
		}
		return -1;
	}
	if (strstr(sql, "FROM fracital_feature_requests") != NULL) {
		const char *v[7] = { "1", "feature", "Music", "Lossless mode", "Add FLAC", "planned", "2026-12-16T00:00:00Z" };
		pg_fill(out, 1, 7, v);
		return 0;
	}

	/* Billing & Discord role sync queries. */
	if (strstr(sql, "SELECT user_id FROM fracital_billing WHERE customer_id = $1") != NULL) {
		if (strcmp(params[0], e->customer_id) == 0) {
			const char *v[1] = { e->user_id };
			pg_fill(out, 1, 1, v);
		}
		return 0;
	}
	if (strstr(sql, "INSERT INTO fracital_billing") != NULL) {
		snprintf(e->customer_id, sizeof(e->customer_id), "%s", params[1]);
		if (params[2][0]) snprintf(e->subscription_id, sizeof(e->subscription_id), "%s", params[2]);
		if (params[3][0]) snprintf(e->billing_status, sizeof(e->billing_status), "%s", params[3]);
		if (params[4][0]) snprintf(e->billing_plan, sizeof(e->billing_plan), "%s", params[4]);
		return 0;
	}
	if (strstr(sql, "FROM fracital_billing WHERE user_id = $1") != NULL) {
		if (e->billing_status[0]) {
			const char *v[4] = { e->billing_status, e->billing_plan, "2027-12-16T00:00:00Z", "" };
			pg_fill(out, 1, 4, v);
		}
		return 0;
	}
	if (strstr(sql, "INSERT INTO fracital_user_meta (user_id, had_premium)") != NULL) {
		e->had_premium = 1;
		return 0;
	}
	if (strstr(sql, "SELECT \"accountId\" FROM \"account\"") != NULL) {
		if (e->user_discord_id[0]) {
			const char *v[1] = { e->user_discord_id };
			pg_fill(out, 1, 1, v);
		}
		return 0;
	}
	/* Role sync entitlement query (from discord_sync.c). */
	if (strstr(sql, "LEFT JOIN fracital_billing b ON b.user_id = u.id") != NULL) {
		const char *paid = (strcmp(e->billing_status, "active") == 0) ? "t" : "f";
		const char *plan = e->billing_plan[0] ? e->billing_plan : "";
		const char *v[4] = { "f", "f", paid, plan };
		pg_fill(out, 1, 4, v);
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
		if (e->redis[i].active && strcmp(e->redis[i].key, key) == 0) {
			size_t cp = len < sizeof(e->redis[i].val) - 1 ? len : sizeof(e->redis[i].val) - 1;
			memcpy(e->redis[i].val, val, cp);
			e->redis[i].val[cp] = '\0';
			return 0;
		}
	}
	for (size_t i = 0; i < 16; i++) {
		if (!e->redis[i].active) {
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

static int mock_discord_rest(void *ud, const char *method, const char *path,
                             const char *json_body, char *resp_buf, size_t resp_cap) {
	mock_env *e = (mock_env *)ud;
	(void)json_body;
	if (e->rest_call_count < 32) {
		snprintf(e->rest_calls[e->rest_call_count].method,
		         sizeof(e->rest_calls[e->rest_call_count].method), "%s", method);
		snprintf(e->rest_calls[e->rest_call_count].path,
		         sizeof(e->rest_calls[e->rest_call_count].path), "%s", path);
		e->rest_call_count++;
	}
	if (strcmp(method, "GET") == 0 && strstr(path, "/members/") != NULL) {
		snprintf(resp_buf, resp_cap, "{\"user\":{\"username\":\"vida\"},\"roles\":[\"100\"]}");
		return 0;
	}
	if (resp_buf && resp_cap > 0) resp_buf[0] = '\0';
	return 0;
}

/* ---- Helpers ---- */

static void free_resp(hw_app_http_resp *r) {
	if (r->body && r->body != r->inline_body) free(r->body);
	memset(r, 0, sizeof(*r));
}

static void sign_stripe_header(const char *secret, int64_t ts, const char *payload,
                               char *out, size_t out_cap) {
	static const char hex[] = "0123456789abcdef";
	char msg[4096];
	int mlen = snprintf(msg, sizeof(msg), "%lld.%s", (long long)ts, payload);
	assert(mlen > 0 && (size_t)mlen < sizeof(msg));

	unsigned char mac[EVP_MAX_MD_SIZE];
	unsigned int mac_len = 0;
	assert(HMAC(EVP_sha256(), secret, (int)strlen(secret),
	            (const unsigned char *)msg, (size_t)mlen, mac, &mac_len) != NULL);
	assert(mac_len == 32);

	char sig_hex[65];
	for (size_t i = 0; i < 32; i++) {
		sig_hex[i * 2] = hex[mac[i] >> 4];
		sig_hex[i * 2 + 1] = hex[mac[i] & 0x0F];
	}
	sig_hex[64] = '\0';
	snprintf(out, out_cap, "t=%lld,v1=%s", (long long)ts, sig_hex);
}

static int do_http(const fb_feature_module *mod, void *st, const char *method,
                   const char *path, const char *query, const char *body,
                   const hw_app_header *hdrs, size_t hdr_count, hw_app_http_resp *resp) {
	memset(resp, 0, sizeof(*resp));
	hw_app_http_req req;
	memset(&req, 0, sizeof(req));
	req.method = method;
	req.path = path;
	req.query = query ? query : "";
	req.host = "fracit.al";
	req.client_ip = "203.0.113.10";
	req.headers = hdrs;
	req.header_count = hdr_count;
	req.body = (const uint8_t *)body;
	req.body_len = body ? strlen(body) : 0;
	return mod->on_http(st, &req, resp);
}

/* ---- Main test runner ---- */

int main(void) {
	setenv("BETTER_AUTH_SECRET", "test-auth-secret-123", 1);
	setenv("STRIPE_SECRET_KEY", "sk_test_123", 1);
	setenv("STRIPE_WEBHOOK_SECRET", "whsec_test_secret_456", 1);
	setenv("DISCORD_GUILD_ID", "900000000000000001", 1);
	setenv("DISCORD_LINKED_ROLE_ID", "100", 1);
	setenv("DISCORD_PREMIUM_ROLE_ID", "200", 1);
	setenv("DISCORD_PREMIUM_MONTHLY_ROLE_ID", "201", 1);
	setenv("DISCORD_PREMIUM_ANNUAL_ROLE_ID", "202", 1);

	mock_env env;
	memset(&env, 0, sizeof(env));
	env.now_ms = 1000000ULL;
	env.wall_sec = 1765865000LL;
	snprintf(env.user_id, sizeof(env.user_id), "user-1");
	snprintf(env.user_name, sizeof(env.user_name), "Vida");
	snprintf(env.user_email, sizeof(env.user_email), "vida@fracit.al");
	snprintf(env.user_username, sizeof(env.user_username), "vida");
	snprintf(env.user_discord_id, sizeof(env.user_discord_id), "123456789012345678");
	snprintf(env.session_token, sizeof(env.session_token), "tok_valid_session_abc123");
	snprintf(env.bio, sizeof(env.bio), "Proxy dev");
	snprintf(env.banner_color, sizeof(env.banner_color), "#fb74fe");
	snprintf(env.hidden, sizeof(env.hidden), "[]");
	snprintf(env.interests, sizeof(env.interests), "[]");
	snprintf(env.links, sizeof(env.links), "[]");
	env.history_enabled = 1;
	env.history_count = 12;
	snprintf(env.customer_id, sizeof(env.customer_id), "cus_test_1");

	hw_app_pg_ops pg_ops = { .exec_params = mock_pg_exec };
	hw_app_pg_pool pg = { .impl = &env, .ops = &pg_ops };
	hw_app_redis_ops redis_ops = { .get = mock_redis_get, .set = mock_redis_set };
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
	host.discord_rest = mock_discord_rest;

	const fb_feature_module *mod = fracital_bot_feature_v1();
	assert(mod != NULL);
	char err[128] = { 0 };
	void *st = mod->init(&host, NULL, err, sizeof(err));
	assert(st != NULL);

	/* Signed session cookie header for authenticated requests. */
	char signed_cookie[256];
	assert(fb_cookie_sign(env.session_token, "test-auth-secret-123",
	                      signed_cookie, sizeof(signed_cookie)) == 0);
	char cookie_hdr_val[320];
	snprintf(cookie_hdr_val, sizeof(cookie_hdr_val), "%s=%s", FB_COOKIE_SESSION, signed_cookie);
	hw_app_header auth_hdr[1] = { { "Cookie", cookie_hdr_val } };

	hw_app_http_resp resp;

	/* 1. Public endpoints: announcements (DB + Redis cache hit). */
	assert(do_http(mod, st, "GET", "/api/announcements", NULL, NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "Fracital C11 Launch") != NULL);
	assert(env.announcements_db_hits == 1);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/announcements", NULL, NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(env.announcements_db_hits == 1); /* Served from Redis cache! */
	free_resp(&resp);

	/* 2. Public endpoints: blog list + slug + 404. */
	assert(do_http(mod, st, "GET", "/api/blog", "kind=devlog&limit=5", NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"slug\":\"hello-c11\"") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/blog/hello-c11", NULL, NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"bodyMd\":\"# Hello\\nPure C11.\"") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/blog/missing-post", NULL, NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 404);
	free_resp(&resp);

	/* 3. Public endpoints: store catalog + single item by id/slug + 404. */
	assert(do_http(mod, st, "GET", "/api/store", "kind=theme&sort=popular", NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"slug\":\"midnight-neon\"") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/store/item-1", NULL, NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"name\":\"Midnight Neon\"") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/store/nonexistent", NULL, NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 404);
	free_resp(&resp);

	/* 4. Public profile endpoint. */
	assert(do_http(mod, st, "GET", "/api/profiles/vida", NULL, NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"bio\":\"Proxy dev\"") != NULL);
	assert(strstr((const char *)resp.body, "\"followers\":7") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/profiles/nobody", NULL, NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 404);
	free_resp(&resp);

	/* 5. Unauthenticated requests must return 401. */
	const char *protected_paths[] = {
		"/api/me/profile", "/api/me/playlists", "/api/me/streaks",
		"/api/me/activity", "/api/me/export", "/api/me/billing/status"
	};
	for (size_t i = 0; i < sizeof(protected_paths) / sizeof(protected_paths[0]); i++) {
		assert(do_http(mod, st, "GET", protected_paths[i], NULL, NULL, NULL, 0, &resp) == 1);
		assert(resp.status == 401);
		free_resp(&resp);
	}
	assert(do_http(mod, st, "POST", "/api/comments", NULL, "{\"kind\":\"song\",\"name\":\"A\",\"artist\":\"B\",\"body\":\"hi\"}", NULL, 0, &resp) == 1);
	assert(resp.status == 401);
	free_resp(&resp);
	assert(do_http(mod, st, "POST", "/api/feedback", NULL, "{\"type\":\"bug\",\"title\":\"Bug\",\"body\":\"Details here\"}", NULL, 0, &resp) == 1);
	assert(resp.status == 401);
	free_resp(&resp);

	/* 6. Authenticated /api/me/profile GET & PATCH. */
	assert(do_http(mod, st, "GET", "/api/me/profile", NULL, NULL, auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"bio\":\"Proxy dev\"") != NULL);
	assert(strstr((const char *)resp.body, "\"hidden\":[]") != NULL);
	assert(strstr((const char *)resp.body, "\"interests\":[]") != NULL);
	assert(strstr((const char *)resp.body, "\"links\":[]") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "PATCH", "/api/me/profile", NULL,
	               "{\"bio\":\"Updated bio\",\"bannerColor\":\"#112233\",\"private\":true}",
	               auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(strcmp(env.bio, "Updated bio") == 0);
	assert(strcmp(env.banner_color, "#112233") == 0);
	assert(env.profile_private == 1);
	free_resp(&resp);

	/* Private profile hides bio from unauthenticated visitors. */
	assert(do_http(mod, st, "GET", "/api/profiles/vida", NULL, NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"private\":true") != NULL);
	assert(strstr((const char *)resp.body, "Updated bio") == NULL);
	free_resp(&resp);

	/* 7. Authenticated /api/me/playlists POST / PATCH / tracks / GET / DELETE. */
	assert(do_http(mod, st, "POST", "/api/me/playlists", NULL,
	               "{\"name\":\"Late Night Synth\"}", auth_hdr, 1, &resp) == 1);
	assert(resp.status == 201);
	char *pl_obj = NULL;
	size_t pl_obj_len = 0;
	assert(fb_json_get_raw_alloc((const char *)resp.body, "playlist", &pl_obj, &pl_obj_len, 1024) == 1);
	char pid[64] = { 0 };
	assert(fb_json_get_string(pl_obj, "id", pid, sizeof(pid)) == 1);
	free(pl_obj);
	assert(pid[0] != '\0');
	free_resp(&resp);

	{
		char tr_path[160], tr_del_path[160];
		snprintf(tr_path, sizeof(tr_path), "/api/me/playlists/%s", pid);
		assert(do_http(mod, st, "PATCH", tr_path, NULL, "{\"name\":\"Renamed Synth\"}", auth_hdr, 1, &resp) == 1);
		assert(resp.status == 200);
		free_resp(&resp);

		snprintf(tr_path, sizeof(tr_path), "/api/me/playlists/%s/tracks", pid);
		assert(do_http(mod, st, "PUT", tr_path, NULL,
		               "{\"data\":{\"id\":\"tr-99\",\"title\":\"Resonance\",\"artist\":\"HOME\"}}",
		               auth_hdr, 1, &resp) == 1);
		assert(resp.status == 200);
		assert(strstr((const char *)resp.body, "\"added\":true") != NULL);
		free_resp(&resp);

		snprintf(tr_del_path, sizeof(tr_del_path), "/api/me/playlists/%s/tracks/tr-99", pid);
		assert(do_http(mod, st, "DELETE", tr_del_path, NULL, NULL, auth_hdr, 1, &resp) == 1);
		assert(resp.status == 200);
		free_resp(&resp);
	}

	assert(do_http(mod, st, "GET", "/api/me/playlists", NULL, NULL, auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "Renamed Synth") != NULL);
	free_resp(&resp);

	char pl_path[128];
	snprintf(pl_path, sizeof(pl_path), "/api/me/playlists/%s", pid);
	assert(do_http(mod, st, "DELETE", pl_path, NULL, NULL, auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	free_resp(&resp);

	assert(do_http(mod, st, "DELETE", pl_path, NULL, NULL, auth_hdr, 1, &resp) == 1);
	assert(resp.status == 404);
	free_resp(&resp);

	/* 8. Authenticated /api/me/streaks & /api/me/activity. */
	assert(do_http(mod, st, "POST", "/api/me/streaks", NULL, NULL, auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"current\":1") != NULL);
	assert(env.activity_count == 1);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/me/streaks", NULL, NULL, auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"todaySeconds\":60") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/me/activity", NULL, NULL, auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "2026-12-16T06:00:00Z") != NULL);
	free_resp(&resp);

	/* 9. Comments GET/POST + HTML escaping. */
	assert(do_http(mod, st, "POST", "/api/comments", NULL,
	               "{\"kind\":\"song\",\"name\":\"Track (Remix)\",\"artist\":\"Artist A feat. B\",\"body\":\"<b>Fire!</b>\"}",
	               auth_hdr, 1, &resp) == 1);
	assert(resp.status == 201);
	assert(strstr((const char *)resp.body, "&lt;b&gt;Fire!&lt;/b&gt;") != NULL);
	assert(strstr((const char *)resp.body, "\"target\":\"artista|track\"") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/comments", "kind=song&name=Track&artist=Artist+A", NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "&lt;b&gt;Fire!&lt;/b&gt;") != NULL);
	assert(strstr((const char *)resp.body, "\"more\":false") != NULL);
	assert(strstr((const char *)resp.body, "\"viewer\":{\"signedIn\":false,\"isAdmin\":false}") != NULL);
	assert(strstr((const char *)resp.body, "\"mine\":false") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/comments", "kind=song&name=Track&artist=Artist+A", NULL, auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"viewer\":{\"signedIn\":true,\"isAdmin\":false}") != NULL);
	assert(strstr((const char *)resp.body, "\"mine\":true") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/feedback", NULL, NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"viewer\":{\"signedIn\":false,\"isAdmin\":false}") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/feedback", NULL, NULL, auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"viewer\":{\"signedIn\":true,\"isAdmin\":false}") != NULL);
	free_resp(&resp);

	/* 10. Feedback POST + rate limiting (4 per min allowed, 5th returns 429). */
	for (int i = 0; i < 4; i++) {
		assert(do_http(mod, st, "POST", "/api/feedback", NULL,
		               "{\"type\":\"feature\",\"category\":\"Music\",\"title\":\"Add EQ\",\"body\":\"Parametric EQ please\"}",
		               auth_hdr, 1, &resp) == 1);
		assert(resp.status == 201);
		free_resp(&resp);
	}
	assert(do_http(mod, st, "POST", "/api/feedback", NULL,
	               "{\"type\":\"feature\",\"category\":\"Music\",\"title\":\"Add EQ\",\"body\":\"Parametric EQ please\"}",
	               auth_hdr, 1, &resp) == 1);
	assert(resp.status == 429);
	free_resp(&resp);

	/* 11. Authenticated /api/me/export. */
	assert(do_http(mod, st, "GET", "/api/me/export", NULL, NULL, auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"email\":\"vida@fracit.al\"") != NULL);
	assert(strstr((const char *)resp.body, "\"streak\":{\"current\":1") != NULL);
	assert(strstr((const char *)resp.body, "\"comments\":[") != NULL);
	free_resp(&resp);

	/* 12. Stripe webhook HMAC-SHA256 verification: tampered, expired, and valid. */
	const char *webhook_body =
		"{\"id\":\"evt_1\",\"type\":\"customer.subscription.updated\","
		"\"data\":{\"object\":{\"id\":\"sub_123\",\"customer\":\"cus_test_1\","
		"\"status\":\"active\",\"plan\":\"annual\"}}}";

	/* 12a. Tampered payload rejected. */
	char valid_sig[160];
	sign_stripe_header("whsec_test_secret_456", env.wall_sec, webhook_body, valid_sig, sizeof(valid_sig));
	const char *tampered_body =
		"{\"id\":\"evt_1\",\"type\":\"customer.subscription.updated\","
		"\"data\":{\"object\":{\"id\":\"sub_123\",\"customer\":\"cus_test_1\","
		"\"status\":\"active\",\"plan\":\"monthly\"}}}";
	hw_app_header sig_hdr[1] = { { "Stripe-Signature", valid_sig } };
	assert(do_http(mod, st, "POST", "/api/billing/webhook", NULL, tampered_body, sig_hdr, 1, &resp) == 1);
	assert(resp.status == 400);
	assert(env.billing_status[0] == '\0');
	free_resp(&resp);

	/* 12b. Expired timestamp (>300s old) rejected. */
	char expired_sig[160];
	sign_stripe_header("whsec_test_secret_456", env.wall_sec - 600, webhook_body, expired_sig, sizeof(expired_sig));
	hw_app_header exp_hdr[1] = { { "Stripe-Signature", expired_sig } };
	assert(do_http(mod, st, "POST", "/api/billing/webhook", NULL, webhook_body, exp_hdr, 1, &resp) == 1);
	assert(resp.status == 400);
	assert(env.billing_status[0] == '\0');
	free_resp(&resp);

	/* 12c. Valid signature accepted -> updates fracital_billing + triggers fb_discord_sync_user_roles! */
	assert(do_http(mod, st, "POST", "/api/billing/webhook", NULL, webhook_body, sig_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"received\":true") != NULL);
	assert(strstr((const char *)resp.body, "\"synced\":true") != NULL);
	assert(strcmp(env.billing_status, "active") == 0);
	assert(strcmp(env.billing_plan, "annual") == 0);
	assert(env.had_premium == 1);
	free_resp(&resp);

	/* Verify Discord REST PUT calls granted premium (200) and annual (202) roles. */
	int granted_premium = 0, granted_annual = 0;
	for (size_t i = 0; i < env.rest_call_count; i++) {
		if (strcmp(env.rest_calls[i].method, "PUT") == 0) {
			if (strstr(env.rest_calls[i].path, "/roles/200") != NULL) granted_premium = 1;
			if (strstr(env.rest_calls[i].path, "/roles/202") != NULL) granted_annual = 1;
		}
	}
	assert(granted_premium == 1);
	assert(granted_annual == 1);

	/* 13. Authenticated /api/me/billing/status reflects the updated subscription. */
	assert(do_http(mod, st, "GET", "/api/me/billing/status", NULL, NULL, auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"premium\":true") != NULL);
	assert(strstr((const char *)resp.body, "\"plan\":\"annual\"") != NULL);
	free_resp(&resp);

	/* 14. Public /api/me/options returns JSON capabilities and unknown /api routes return JSON 404. */
	setenv("DISCORD_CLIENT_ID", "cid", 1);
	setenv("DISCORD_CLIENT_SECRET", "csec", 1);
	setenv("BETTER_AUTH_URL", "https://fracit.al", 1);
	const hw_app_header host_hdr[] = { { "Host", "fracit.al" } };
	assert(do_http(mod, st, "GET", "/api/me/options", NULL, NULL, host_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"social\":[\"discord\"]") != NULL);
	assert(strstr((const char *)resp.body, "\"passkeys\":false") != NULL);
	assert(strstr((const char *)resp.body, "\"redirectOk\":true") != NULL);
	assert(strstr((const char *)resp.body, "\"hub\":null") != NULL);
	assert(strstr((const char *)resp.body, "\"authHost\":null") != NULL);
	free_resp(&resp);
	unsetenv("DISCORD_CLIENT_ID");
	unsetenv("DISCORD_CLIENT_SECRET");
	assert(do_http(mod, st, "GET", "/api/me/options", NULL, NULL, host_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"social\":[]") != NULL);
	free_resp(&resp);

	/* Authenticated GET /api/me with Fracital session cookie returns full SPA Me shape. */
	assert(do_http(mod, st, "GET", "/api/me", NULL, NULL, auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"username\":\"vida\"") != NULL);
	assert(strstr((const char *)resp.body, "\"hasPassword\":") != NULL);
	free_resp(&resp);

	/* GET /api/auth/get-session returns null signed out and user+session signed in. */
	assert(do_http(mod, st, "GET", "/api/auth/get-session", NULL, NULL, host_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(strcmp((const char *)resp.body, "null") == 0);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/auth/get-session", NULL, NULL, auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"session\":{") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/does-not-exist", NULL, NULL, host_hdr, 1, &resp) == 1);
	assert(resp.status == 404);
	assert(strstr((const char *)resp.body, "\"error\":\"Not found\"") != NULL);
	free_resp(&resp);

	/* Holt-owned /api routes pass through unhandled (rc == 0). */
	assert(do_http(mod, st, "GET", "/api/session", NULL, NULL, host_hdr, 1, &resp) == 0);
	assert(do_http(mod, st, "GET", "/api/me", NULL, NULL, host_hdr, 1, &resp) == 0);

	/* 15. Binary media (/api/artist-media, /api/profile-media) and account data endpoints. */
	assert(do_http(mod, st, "GET", "/api/artist-media/av1", NULL, NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strcmp(resp.content_type, "image/png") == 0);
	assert(resp.body_len == 4 && resp.body[0] == 0x89 && resp.body[1] == 0x50);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/profile-media/bn1", NULL, NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strcmp(resp.content_type, "image/webp") == 0);
	assert(resp.body_len == 4 && resp.body[0] == 0x52 && resp.body[1] == 0x49);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/artist-media/missing", NULL, NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 404);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/me/streak", NULL, NULL, auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"goalMinutes\":10") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/me/settings", NULL, NULL, auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"value\":\"{\\\"theme\\\":\\\"dark\\\"}\"") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/me/history-backup", "meta=1", NULL, auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"enabled\":true") != NULL);
	assert(strstr((const char *)resp.body, "\"count\":12") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/me/saved", NULL, NULL, auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/me/artists", NULL, NULL, auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/me/game-saves", NULL, NULL, auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/me/promos", NULL, NULL, auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	free_resp(&resp);

	/* 16. Upgraded JSON parser: nested JSON-in-JSON strings and unicode escapes must not collide with top-level keys. */
	{
		const char *nested = "{\"data\":\"{\\\"v\\\":1,\\\"title\\\":\\\"Nested\\\",\\\"nestedBool\\\":false}\","
		                     "\"title\":\"Real\\\\nTitle \\u2605\",\"bool\":true,\"num\":42,\"nul\":null}";
		char out_title[128] = { 0 };
		assert(fb_json_get_string(nested, "title", out_title, sizeof(out_title)) == 1);
		assert(strstr(out_title, "Real") != NULL);
		assert(strstr(out_title, "Nested") == NULL);
		assert(fb_json_get_bool(nested, "nestedBool", -1) == -1);
		assert(fb_json_get_bool(nested, "bool", 0) == 1);
		int64_t num = 0;
		assert(fb_json_get_int64(nested, "num", &num) == 1 && num == 42);
		assert(fb_json_is_null(nested, "nul") == 1);
	}

	/* 17. Media HEAD support and no duplicate X-Content-Type-Options header. */
	assert(do_http(mod, st, "HEAD", "/api/artist-media/av1", NULL, NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strcmp(resp.content_type, "image/png") == 0);
	assert(resp.body_len == 0);
	for (size_t i = 0; i < resp.extra_header_count; i++) {
		assert(strncasecmp(resp.extra_headers[i], "X-Content-Type-Options", 22) != 0);
	}
	free_resp(&resp);

	/* 18. Game saves PUT / GET / DELETE and validation. */
	assert(do_http(mod, st, "PUT", "/api/me/game-saves/factory-balls", NULL,
	               "{\"title\":\"Factory Balls\",\"hash\":\"h2-abc\",\"data\":\"{\\\"v\\\":1,\\\"ls\\\":{\\\"level\\\":\\\"3\\\"}}\"}",
	               auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"ok\":true") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/me/game-saves/factory-balls", NULL, NULL, auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"title\":\"Factory Balls\"") != NULL);
	assert(strstr((const char *)resp.body, "level") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "PUT", "/api/me/game-saves/factory-balls", NULL,
	               "{\"title\":\"Factory Balls\",\"hash\":\"h2-abc\",\"data\":\"{\\\"bad\\\":1}\"}",
	               auth_hdr, 1, &resp) == 1);
	assert(resp.status == 400);
	free_resp(&resp);

	assert(do_http(mod, st, "DELETE", "/api/me/game-saves/factory-balls", NULL, NULL, auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/me/game-saves/factory-balls", NULL, NULL, auth_hdr, 1, &resp) == 1);
	assert(resp.status == 404);
	free_resp(&resp);

	/* 19. History backup enable/disable & PUT merge. */
	assert(do_http(mod, st, "PUT", "/api/me/history-backup/enabled", NULL,
	               "{\"enabled\":false}", auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"enabled\":false") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "PUT", "/api/me/history-backup", NULL,
	               "{\"visits\":[],\"tombstones\":{\"ids\":[],\"ranges\":[],\"clearedBefore\":0}}",
	               auth_hdr, 1, &resp) == 1);
	assert(resp.status == 403);
	free_resp(&resp);

	assert(do_http(mod, st, "PUT", "/api/me/history-backup/enabled", NULL,
	               "{\"enabled\":true}", auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	free_resp(&resp);

	assert(do_http(mod, st, "PUT", "/api/me/history-backup", NULL,
	               "{\"visits\":[{\"id\":\"v1\",\"url\":\"https://example.com\",\"title\":\"Example\",\"at\":100}],\"tombstones\":{\"ids\":[],\"ranges\":[],\"clearedBefore\":0}}",
	               auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"enabled\":true") != NULL);
	free_resp(&resp);

	/* 20. Profile name/username/image + public-profile hidden/interests/links + avatar & banner uploads. */
	assert(do_http(mod, st, "PUT", "/api/me/profile", NULL,
	               "{\"name\":\"Vida Updated\",\"username\":\"vida.new\",\"image\":null}",
	               auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(strcmp(env.user_name, "Vida Updated") == 0);
	assert(strcmp(env.user_username, "vida.new") == 0);
	free_resp(&resp);

	assert(do_http(mod, st, "PUT", "/api/me/profile", NULL,
	               "{\"username\":\"takenname\"}", auth_hdr, 1, &resp) == 1);
	assert(resp.status == 409);
	free_resp(&resp);

	assert(do_http(mod, st, "PUT", "/api/me/public-profile", NULL,
	               "{\"bio\":\"Hello!\",\"hidden\":[\"stats\"],\"interests\":[{\"kind\":\"music\",\"name\":\"Daft Punk\"}],\"links\":[\"github.com/vida\"]}",
	               auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"hidden\":[\"stats\"]") != NULL);
	assert(strstr((const char *)resp.body, "Daft Punk") != NULL);
	assert(strstr((const char *)resp.body, "https://github.com/vida") != NULL);
	free_resp(&resp);

	{
		hw_app_http_req breq;
		static const uint8_t png_bytes[8] = { 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A };
		static const uint8_t bad_bytes[6] = { 0x01, 0x02, 0x03, 0x04, 0x05, 0x06 };

		memset(&breq, 0, sizeof(breq));
		breq.method = "POST";
		breq.path = "/api/me/avatar";
		breq.host = "fracit.al";
		breq.headers = auth_hdr;
		breq.header_count = 1;
		breq.body = png_bytes;
		breq.body_len = sizeof(png_bytes);
		memset(&resp, 0, sizeof(resp));
		assert(mod->on_http(st, &breq, &resp) == 1);
		assert(resp.status == 200);
		assert(strstr((const char *)resp.body, "\"url\":\"/api/artist-media/") != NULL);
		free_resp(&resp);

		breq.body = bad_bytes;
		breq.body_len = sizeof(bad_bytes);
		memset(&resp, 0, sizeof(resp));
		assert(mod->on_http(st, &breq, &resp) == 1);
		assert(resp.status == 415);
		free_resp(&resp);

		breq.path = "/api/me/public-profile/banner";
		breq.body = png_bytes;
		breq.body_len = sizeof(png_bytes);
		memset(&resp, 0, sizeof(resp));
		assert(mod->on_http(st, &breq, &resp) == 1);
		assert(resp.status == 200);
		assert(strstr((const char *)resp.body, "/api/profile-media/") != NULL);
		free_resp(&resp);

		assert(do_http(mod, st, "DELETE", "/api/me/public-profile/banner", NULL, NULL, auth_hdr, 1, &resp) == 1);
		assert(resp.status == 200);
		assert(strstr((const char *)resp.body, "\"banner\":null") != NULL);
		free_resp(&resp);
	}

	/* 21. Saved items, saved artists, music feedback vs POST feature requests, follows, /api/me/chat, /api/promo. */
	assert(do_http(mod, st, "PUT", "/api/me/saved/track/tr-1", NULL,
	               "{\"data\":{\"id\":\"tr-1\",\"title\":\"Song\",\"artist\":\"Art\"}}",
	               auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(strcmp(env.saved_item_id, "tr-1") == 0);
	free_resp(&resp);

	assert(do_http(mod, st, "PUT", "/api/me/artists/art-1", NULL,
	               "{\"name\":\"Art\",\"picture\":\"\"}", auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(strcmp(env.saved_artist_id, "art-1") == 0);
	free_resp(&resp);

	assert(do_http(mod, st, "PUT", "/api/me/feedback", NULL,
	               "{\"key\":\"art|song\",\"score\":1,\"data\":{\"id\":\"t1\",\"title\":\"Song\",\"artist\":\"Art\"}}",
	               auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/me/feedback", NULL, NULL, auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"liked\":[") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "POST", "/api/me/follows/usr-other", NULL, NULL, auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(env.followed_count == 1);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/me/chat", NULL, NULL, auth_hdr, 1, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"email_verified\":true") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/promo", NULL, NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"promo\":null") != NULL);
	free_resp(&resp);

	/* 22. x-frx-crypto: v1 sealing cross-language vector & HTTP middleware test. */
	{
		/* Exact frame produced by src/libs/api-crypto-codec.ts for seed[i]=(i*7+3)&0xff. */
		uint8_t ts_seed[32];
		for (int i = 0; i < 32; i++) ts_seed[i] = (uint8_t)((i * 7 + 3) & 0xff);
		static const char ts_frame_hex[] =
			"b286824a95c78744f8f4451e55a577fd95a5360fe286d5213f2fb2d7251cece7"
			"fce6d0077f4f1cbc083b18684a6406977b9d526e89c06908b8a9f7142be2a46d1fe7cd";
		uint8_t ts_frame[sizeof(ts_frame_hex) / 2];
		size_t ts_frame_len = strlen(ts_frame_hex) / 2;
		for (size_t i = 0; i < ts_frame_len; i++) {
			unsigned int b = 0;
			assert(sscanf(ts_frame_hex + i * 2, "%2x", &b) == 1);
			ts_frame[i] = (uint8_t)b;
		}
		uint8_t *opened = NULL;
		size_t opened_len = 0;
		assert(fb_api_crypto_open_json(ts_seed, ts_frame, ts_frame_len, &opened, &opened_len) == 0);
		assert(opened != NULL && strcmp((const char *)opened, "{\"ok\":true,\"hello\":\"world\"}") == 0);
		free(opened);

		/* Tampered frame must fail authentication. */
		ts_frame[ts_frame_len - 1] ^= 0x01;
		assert(fb_api_crypto_open_json(ts_seed, ts_frame, ts_frame_len, &opened, &opened_len) != 0);

		/* HTTP /api/me/options with x-frx-crypto: v1 + wcs cookie returns sealed body with hub. */
		setenv("SIGNIN_HUB_URL", "https://hub.fracit.al", 1);
		const hw_app_header seal_hdrs[] = {
			{ "Host", "fracit.al" },
			{ "x-frx-crypto", "v1" },
			{ "Cookie", "wcs=AwoRGB8mLTQ7QklQV15lbHN6gYiPlp2kq7K5wMfO1dw" },
		};
		assert(do_http(mod, st, "GET", "/api/me/options", NULL, NULL, seal_hdrs, 3, &resp) == 1);
		assert(resp.status == 200);
		assert(strcmp(resp.content_type, "application/frx-sealed") == 0);
		assert(fb_api_crypto_open_json(ts_seed, resp.body, resp.body_len, &opened, &opened_len) == 0);
		assert(strstr((const char *)opened, "\"hub\":\"https://hub.fracit.al\"") != NULL);
		free(opened);
		free_resp(&resp);
		unsetenv("SIGNIN_HUB_URL");

		/* CSPRNG fb_random_hex produces distinct 32-char hex tokens. */
		char r1[33] = { 0 }, r2[33] = { 0 };
		fb_random_hex((fb_mod_state *)st, r1, 16);
		fb_random_hex((fb_mod_state *)st, r2, 16);
		assert(strlen(r1) == 32 && strlen(r2) == 32 && strcmp(r1, r2) != 0);
	}

	/* 23. Stateless mode (pg == NULL): accounts endpoints return 503 accounts_unavailable;
	 * non-DB routes (/tos, /privacy, /terms, /blog, /api/me/options, /api/announcements) succeed. */
	{
		hw_app_host_ctx hw_nopg;
		memset(&hw_nopg, 0, sizeof(hw_nopg));
		hw_nopg.abi_version = HW_APP_ABI_VERSION;
		hw_nopg.pg = NULL;
		hw_nopg.redis = NULL;
		hw_nopg.now_ms = mock_now_ms;
		hw_nopg.wall_sec = mock_wall_sec;
		hw_nopg.clock_ud = &env;

		fb_host_api host_nopg;
		memset(&host_nopg, 0, sizeof(host_nopg));
		host_nopg.abi_version = FRACITAL_BOT_ABI_VERSION;
		host_nopg.hw = &hw_nopg;

		char nerr[128] = { 0 };
		void *st_nopg = mod->init(&host_nopg, NULL, nerr, sizeof(nerr));
		assert(st_nopg != NULL);

		static const struct { const char *m; const char *p; const char *b; } db_routes[] = {
			{ "GET", "/api/auth/me", NULL },
			{ "GET", "/api/auth/get-session", NULL },
			{ "POST", "/api/auth/login", "{}" },
			{ "POST", "/api/auth/register", "{}" },
			{ "GET", "/api/me", NULL },
			{ "GET", "/api/me/profile", NULL },
			{ "POST", "/api/me/store", "{}" },
		};
		for (size_t i = 0; i < sizeof(db_routes) / sizeof(db_routes[0]); i++) {
			assert(do_http(mod, st_nopg, db_routes[i].m, db_routes[i].p, NULL, db_routes[i].b, host_hdr, 1, &resp) == 1);
			assert(resp.status == 503);
			assert(strstr((const char *)resp.body, "\"code\":\"accounts_unavailable\"") != NULL);
			free_resp(&resp);
		}

		/* Non-DB routes work cleanly without pg. */
		assert(do_http(mod, st_nopg, "GET", "/tos", NULL, NULL, host_hdr, 1, &resp) == 1 && resp.status == 200);
		assert(strstr((const char *)resp.body, "rel=\"canonical\" href=\"https://fracit.al/tos\"") != NULL);
		assert(strstr((const char *)resp.body, "content=\"index, follow\"") != NULL);
		assert(strstr((const char *)resp.body, "application/ld+json") != NULL);
		free_resp(&resp);
		assert(do_http(mod, st_nopg, "GET", "/privacy", NULL, NULL, host_hdr, 1, &resp) == 1 && resp.status == 200);
		assert(strstr((const char *)resp.body, "rel=\"canonical\" href=\"https://fracit.al/privacy\"") != NULL);
		free_resp(&resp);
		assert(do_http(mod, st_nopg, "GET", "/terms", NULL, NULL, host_hdr, 1, &resp) == 1 && resp.status == 301);
		free_resp(&resp);
		assert(do_http(mod, st_nopg, "GET", "/blog", NULL, NULL, host_hdr, 1, &resp) == 1 && resp.status == 200);
		assert(strstr((const char *)resp.body, "rel=\"canonical\" href=\"https://fracit.al/blog\"") != NULL);
		assert(strstr((const char *)resp.body, "og:title") != NULL);
		free_resp(&resp);
		assert(do_http(mod, st_nopg, "GET", "/blog/history-backup", NULL, NULL, host_hdr, 1, &resp) == 1 && resp.status == 200);
		assert(strstr((const char *)resp.body, "BlogPosting") != NULL);
		free_resp(&resp);
		assert(do_http(mod, st_nopg, "GET", "/sitemap.xml", NULL, NULL, host_hdr, 1, &resp) == 1 && resp.status == 200);
		assert(strstr(resp.content_type, "application/xml") != NULL);
		assert(strstr((const char *)resp.body, "<loc>https://fracit.al/</loc>") != NULL);
		assert(strstr((const char *)resp.body, "<loc>https://fracit.al/blog</loc>") != NULL);
		assert(strstr((const char *)resp.body, "<loc>https://fracit.al/blog/history-backup</loc>") != NULL);
		assert(strstr((const char *)resp.body, "<loc>https://fracit.al/tos</loc>") != NULL);
		assert(strstr((const char *)resp.body, "<loc>https://fracit.al/privacy</loc>") != NULL);
		free_resp(&resp);
		/* Decoy and byod hosts must never expose sitemap.xml. */
		hw_app_header byod_hdr[1] = { { "x-forwarded-host", "byod.fracit.al" } };
		assert(do_http(mod, st_nopg, "GET", "/sitemap.xml", NULL, NULL, byod_hdr, 1, &resp) == 0);
		free_resp(&resp);
		hw_app_header decoy_hdr[1] = { { "x-forwarded-host", "catamounthealth.org" } };
		assert(do_http(mod, st_nopg, "GET", "/sitemap.xml", NULL, NULL, decoy_hdr, 1, &resp) == 0);
		free_resp(&resp);
		assert(do_http(mod, st_nopg, "GET", "/api/me/options", NULL, NULL, host_hdr, 1, &resp) == 1 && resp.status == 200);
		free_resp(&resp);
		assert(do_http(mod, st_nopg, "GET", "/api/announcements", NULL, NULL, host_hdr, 1, &resp) == 1 && resp.status == 200);
		free_resp(&resp);

		mod->destroy(st_nopg);
	}

	mod->destroy(st);
	printf("test_fracital_api: ALL PASSED\n");
	return 0;
}

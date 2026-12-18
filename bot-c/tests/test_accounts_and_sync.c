/*
 * test_accounts_and_sync.c - Unit & integration tests for Fracital's C11
 * account system, better-auth scrypt hashing, session cookies, HMR-safe OAuth2
 * state nonces, entitlement-to-Discord role sync, and Redis-cached presence.
 */
#define _POSIX_C_SOURCE 200809L

#include "fracital_accounts.h"
#include "fracital_bot_abi.h"
#include "module_internal.h"

#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

extern const fb_feature_module *fracital_bot_feature_v1(void);

/* ---- Fake clock, Postgres, Redis, and Discord REST ---- */

typedef struct fake_user_row {
	int active;
	char id[64];
	char name[128];
	char email[256];
	int email_verified;
	char pw_hash[FB_PASSWORD_HASH_MAX];
	char discord_id[64];
	char role[32];
	int banned;
	int premium;
	char plan[32];
	int show_activity;
} fake_user_row;

typedef struct fake_sess_row {
	int active;
	char id[64];
	char token[FB_SESSION_TOKEN_MAX];
	char user_id[64];
	int64_t expires_at;
} fake_sess_row;

typedef struct fake_account_row {
	int active;
	char id[64];
	char provider_id[32];
	char account_id[128];
	char user_id[64];
	char access_token[256];
} fake_account_row;

typedef struct fake_redis_entry {
	int active;
	char key[256];
	char val[4096];
} fake_redis_entry;

typedef struct fake_rest_call {
	char method[16];
	char path[256];
} fake_rest_call;

typedef struct fake_env {
	uint64_t now_ms;
	int64_t wall_sec;

	fake_user_row users[16];
	fake_sess_row sessions[16];
	fake_account_row accounts[32];
	fake_redis_entry redis[32];

	char member_roles[8][64];
	size_t member_role_count;
	char member_username[64];
	char member_avatar[64];

	fake_rest_call rest_calls[32];
	size_t rest_call_count;
} fake_env;

static uint64_t fake_now_ms(void *ud) {
	return ((fake_env *)ud)->now_ms;
}

static int64_t fake_wall_sec(void *ud) {
	return ((fake_env *)ud)->wall_sec;
}

static void pg_make_result(hw_app_pg_result *out, size_t nrows, size_t ncols, const char *const *vals) {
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

static fake_user_row *find_user_by_id(fake_env *e, const char *id) {
	for (size_t i = 0; i < 16; i++) {
		if (e->users[i].active && strcmp(e->users[i].id, id) == 0) return &e->users[i];
	}
	return NULL;
}

static fake_user_row *find_user_by_email(fake_env *e, const char *email) {
	for (size_t i = 0; i < 16; i++) {
		if (e->users[i].active && strcasecmp(e->users[i].email, email) == 0) return &e->users[i];
	}
	return NULL;
}

static fake_user_row *find_user_by_discord(fake_env *e, const char *did) {
	for (size_t i = 0; i < 16; i++) {
		if (e->users[i].active && e->users[i].discord_id[0] &&
		    strcmp(e->users[i].discord_id, did) == 0) {
			return &e->users[i];
		}
	}
	return NULL;
}

static int fake_pg_exec(void *impl, const char *sql, int nparams,
                        const char *const *params, hw_app_pg_result *out) {
	fake_env *e = (fake_env *)impl;
	memset(out, 0, sizeof(*out));

	if (strstr(sql, "SELECT id FROM \"user\" WHERE lower(email)") != NULL) {
		assert(nparams == 1);
		fake_user_row *u = find_user_by_email(e, params[0]);
		if (u) {
			const char *v[1] = { u->id };
			pg_make_result(out, 1, 1, v);
		}
		return 0;
	}

	if (strstr(sql, "INSERT INTO \"user\"") != NULL) {
		assert(nparams >= 3);
		for (size_t i = 0; i < 16; i++) {
			if (!e->users[i].active) {
				e->users[i].active = 1;
				snprintf(e->users[i].id, sizeof(e->users[i].id), "%s", params[0]);
				snprintf(e->users[i].name, sizeof(e->users[i].name), "%s", params[1]);
				snprintf(e->users[i].email, sizeof(e->users[i].email), "%s", params[2]);
				e->users[i].email_verified = (nparams >= 4 && params[3] && strcmp(params[3], "true") == 0) ? 1 : 0;
				snprintf(e->users[i].role, sizeof(e->users[i].role), "user");
				snprintf(e->users[i].plan, sizeof(e->users[i].plan), "free");
				e->users[i].show_activity = 1;
				return 0;
			}
		}
		return -1;
	}

	if (strstr(sql, "SELECT \"userId\" FROM \"account\" WHERE \"providerId\" = $1 AND \"accountId\" = $2") != NULL) {
		assert(nparams == 2);
		for (size_t i = 0; i < 32; i++) {
			if (e->accounts[i].active &&
			    strcmp(e->accounts[i].provider_id, params[0]) == 0 &&
			    strcmp(e->accounts[i].account_id, params[1]) == 0) {
				const char *v[1] = { e->accounts[i].user_id };
				pg_make_result(out, 1, 1, v);
				return 0;
			}
		}
		return 0;
	}

	if (strstr(sql, "SELECT id FROM \"account\" WHERE \"userId\" = $1 AND \"providerId\" = $2") != NULL) {
		assert(nparams == 2);
		for (size_t i = 0; i < 32; i++) {
			if (e->accounts[i].active &&
			    strcmp(e->accounts[i].user_id, params[0]) == 0 &&
			    strcmp(e->accounts[i].provider_id, params[1]) == 0) {
				const char *v[1] = { e->accounts[i].id };
				pg_make_result(out, 1, 1, v);
				return 0;
			}
		}
		return 0;
	}

	if (strstr(sql, "INSERT INTO \"account\"") != NULL && strstr(sql, "'credential'") != NULL) {
		assert(nparams == 4);
		fake_user_row *u = find_user_by_id(e, params[2]);
		if (!u) return -1;
		snprintf(u->pw_hash, sizeof(u->pw_hash), "%s", params[3]);
		for (size_t i = 0; i < 32; i++) {
			if (!e->accounts[i].active) {
				e->accounts[i].active = 1;
				snprintf(e->accounts[i].id, sizeof(e->accounts[i].id), "%s", params[0]);
				snprintf(e->accounts[i].provider_id, sizeof(e->accounts[i].provider_id), "credential");
				snprintf(e->accounts[i].account_id, sizeof(e->accounts[i].account_id), "%s", params[1]);
				snprintf(e->accounts[i].user_id, sizeof(e->accounts[i].user_id), "%s", params[2]);
				break;
			}
		}
		return 0;
	}

	if (strstr(sql, "INSERT INTO \"account\"") != NULL && strstr(sql, "'discord'") != NULL) {
		assert(nparams == 6);
		fake_user_row *u = find_user_by_id(e, params[2]);
		if (!u) return -1;
		snprintf(u->discord_id, sizeof(u->discord_id), "%s", params[1]);
		return 0;
	}

	if (strstr(sql, "INSERT INTO \"account\"") != NULL && nparams == 7) {
		fake_user_row *u = find_user_by_id(e, params[3]);
		if (!u) return -1;
		if (strcmp(params[2], "discord") == 0) {
			snprintf(u->discord_id, sizeof(u->discord_id), "%s", params[1]);
		}
		for (size_t i = 0; i < 32; i++) {
			if (!e->accounts[i].active) {
				e->accounts[i].active = 1;
				snprintf(e->accounts[i].id, sizeof(e->accounts[i].id), "%s", params[0]);
				snprintf(e->accounts[i].account_id, sizeof(e->accounts[i].account_id), "%s", params[1]);
				snprintf(e->accounts[i].provider_id, sizeof(e->accounts[i].provider_id), "%s", params[2]);
				snprintf(e->accounts[i].user_id, sizeof(e->accounts[i].user_id), "%s", params[3]);
				snprintf(e->accounts[i].access_token, sizeof(e->accounts[i].access_token), "%s", params[4] ? params[4] : "");
				return 0;
			}
		}
		return -1;
	}

	if (strstr(sql, "UPDATE \"account\" SET \"accountId\"") != NULL) {
		assert(nparams == 5);
		for (size_t i = 0; i < 32; i++) {
			if (e->accounts[i].active && strcmp(e->accounts[i].id, params[4]) == 0) {
				snprintf(e->accounts[i].account_id, sizeof(e->accounts[i].account_id), "%s", params[0]);
				snprintf(e->accounts[i].access_token, sizeof(e->accounts[i].access_token), "%s", params[1] ? params[1] : "");
				return 0;
			}
		}
		fake_user_row *u = find_user_by_id(e, params[4]);
		if (u) snprintf(u->discord_id, sizeof(u->discord_id), "%s", params[0]);
		return 0;
	}

	if (strstr(sql, "DELETE FROM \"account\"") != NULL && strstr(sql, "AND \"providerId\" = 'lastfm' AND \"accountId\" <> $2") != NULL) {
		assert(nparams == 2);
		for (size_t i = 0; i < 32; i++) {
			if (e->accounts[i].active &&
			    strcmp(e->accounts[i].user_id, params[0]) == 0 &&
			    strcmp(e->accounts[i].provider_id, "lastfm") == 0 &&
			    strcmp(e->accounts[i].account_id, params[1]) != 0) {
				e->accounts[i].active = 0;
			}
		}
		return 0;
	}

	if (strstr(sql, "DELETE FROM \"account\"") != NULL && strstr(sql, "'discord'") != NULL) {
		assert(nparams == 1);
		fake_user_row *u = find_user_by_id(e, params[0]);
		if (u) u->discord_id[0] = '\0';
		return 0;
	}

	if (strstr(sql, "DELETE FROM \"account\" WHERE \"userId\" = $1 AND \"providerId\" = $2") != NULL) {
		assert(nparams == 2);
		for (size_t i = 0; i < 32; i++) {
			if (e->accounts[i].active &&
			    strcmp(e->accounts[i].user_id, params[0]) == 0 &&
			    strcmp(e->accounts[i].provider_id, params[1]) == 0) {
				e->accounts[i].active = 0;
			}
		}
		return 0;
	}

	if (strstr(sql, "SELECT COUNT(*) FROM \"account\" WHERE \"userId\" = $1 AND \"providerId\" <> $2") != NULL) {
		assert(nparams == 2);
		int cnt = 0;
		for (size_t i = 0; i < 32; i++) {
			if (e->accounts[i].active &&
			    strcmp(e->accounts[i].user_id, params[0]) == 0 &&
			    strcmp(e->accounts[i].provider_id, params[1]) != 0) {
				cnt++;
			}
		}
		char cbuf[16];
		snprintf(cbuf, sizeof(cbuf), "%d", cnt);
		const char *v[1] = { cbuf };
		pg_make_result(out, 1, 1, v);
		return 0;
	}

	if (strstr(sql, "SELECT DISTINCT \"providerId\" FROM \"account\" WHERE \"userId\" = $1") != NULL) {
		assert(nparams == 1);
		const char *vals[32];
		size_t n = 0;
		for (size_t i = 0; i < 32 && n < 32; i++) {
			if (e->accounts[i].active && strcmp(e->accounts[i].user_id, params[0]) == 0) {
				vals[n++] = e->accounts[i].provider_id;
			}
		}
		if (n > 0) pg_make_result(out, n, 1, vals);
		return 0;
	}

	if (strstr(sql, "SELECT \"accountId\", COALESCE(\"accessToken\", '') FROM \"account\"") != NULL) {
		assert(nparams == 1);
		for (size_t i = 0; i < 32; i++) {
			if (e->accounts[i].active &&
			    strcmp(e->accounts[i].user_id, params[0]) == 0 &&
			    strcmp(e->accounts[i].provider_id, "lastfm") == 0) {
				const char *v[2] = { e->accounts[i].account_id, e->accounts[i].access_token };
				pg_make_result(out, 1, 2, v);
				return 0;
			}
		}
		return 0;
	}

	if (strstr(sql, "SELECT password FROM \"account\"") != NULL) {
		assert(nparams == 1);
		fake_user_row *u = find_user_by_id(e, params[0]);
		if (u && u->pw_hash[0]) {
			const char *v[1] = { u->pw_hash };
			pg_make_result(out, 1, 1, v);
		}
		return 0;
	}

	if (strstr(sql, "UPDATE \"account\" SET password =") != NULL) {
		assert(nparams == 2);
		fake_user_row *u = find_user_by_id(e, params[0]);
		if (u) snprintf(u->pw_hash, sizeof(u->pw_hash), "%s", params[1]);
		return 0;
	}

	if (strstr(sql, "SELECT 1 FROM \"account\"") != NULL) {
		assert(nparams == 1);
		fake_user_row *u = find_user_by_id(e, params[0]);
		if (u && u->pw_hash[0]) {
			const char *v[1] = { "1" };
			pg_make_result(out, 1, 1, v);
		}
		return 0;
	}

	if (strstr(sql, "SELECT COUNT(*) FROM \"account\"") != NULL) {
		assert(nparams == 1);
		fake_user_row *u = find_user_by_id(e, params[0]);
		const char *cnt = (u && u->pw_hash[0]) ? "1" : "0";
		pg_make_result(out, 1, 1, &cnt);
		return 0;
	}

	if (strstr(sql, "SELECT \"accountId\" FROM \"account\"") != NULL) {
		assert(nparams == 1);
		fake_user_row *u = find_user_by_id(e, params[0]);
		if (u && u->discord_id[0]) {
			const char *v[1] = { u->discord_id };
			pg_make_result(out, 1, 1, v);
		}
		return 0;
	}

	if (strstr(sql, "SELECT id FROM \"account\" WHERE \"userId\"") != NULL) {
		assert(nparams == 1);
		fake_user_row *u = find_user_by_id(e, params[0]);
		if (u && u->discord_id[0]) {
			const char *v[1] = { u->id };
			pg_make_result(out, 1, 1, v);
		}
		return 0;
	}

	if (strstr(sql, "SELECT \"userId\" FROM \"account\" WHERE \"providerId\" = 'discord'") != NULL) {
		assert(nparams == 1);
		fake_user_row *u = find_user_by_discord(e, params[0]);
		if (u) {
			const char *v[1] = { u->id };
			pg_make_result(out, 1, 1, v);
		}
		return 0;
	}

	if (strstr(sql, "INSERT INTO \"session\"") != NULL) {
		assert(nparams == 6);
		for (size_t i = 0; i < 16; i++) {
			if (!e->sessions[i].active) {
				e->sessions[i].active = 1;
				snprintf(e->sessions[i].id, sizeof(e->sessions[i].id), "%s", params[0]);
				snprintf(e->sessions[i].token, sizeof(e->sessions[i].token), "%s", params[2]);
				snprintf(e->sessions[i].user_id, sizeof(e->sessions[i].user_id), "%s", params[5]);
				e->sessions[i].expires_at = e->wall_sec + FB_SESSION_TTL_SEC;
				return 0;
			}
		}
		return -1;
	}

	if (strstr(sql, "DELETE FROM \"session\" WHERE token = $1") != NULL) {
		assert(nparams == 1);
		for (size_t i = 0; i < 16; i++) {
			if (e->sessions[i].active && strcmp(e->sessions[i].token, params[0]) == 0) {
				e->sessions[i].active = 0;
			}
		}
		return 0;
	}

	if (strstr(sql, "DELETE FROM \"session\" WHERE \"userId\" = $1") != NULL) {
		return 0;
	}

	if (strstr(sql, "FROM \"session\" s") != NULL) {
		assert(nparams == 1);
		for (size_t i = 0; i < 16; i++) {
			if (e->sessions[i].active && strcmp(e->sessions[i].token, params[0]) == 0) {
				fake_user_row *u = find_user_by_id(e, e->sessions[i].user_id);
				if (!u) return 0;
				char exp_str[32];
				snprintf(exp_str, sizeof(exp_str), "%lld", (long long)e->sessions[i].expires_at);
				const char *v[8] = {
					e->sessions[i].id, e->sessions[i].token, exp_str,
					u->id, u->name, u->email, u->email_verified ? "t" : "f", ""
				};
				pg_make_result(out, 1, 8, v);
				return 0;
			}
		}
		return 0;
	}

	if (strstr(sql, "JOIN \"account\" a ON a.\"userId\" = u.id") != NULL) {
		assert(nparams == 1);
		fake_user_row *u = find_user_by_email(e, params[0]);
		if (u && u->pw_hash[0]) {
			const char *v[6] = { u->id, u->name, u->email, u->email_verified ? "t" : "f", "", u->pw_hash };
			pg_make_result(out, 1, 6, v);
		}
		return 0;
	}

	if (strstr(sql, "LEFT JOIN fracital_user_meta") != NULL) {
		assert(nparams == 1);
		fake_user_row *u = find_user_by_id(e, params[0]);
		if (!u) return 0;
		if (strstr(sql, "COALESCE(m.role") != NULL) {
			int paid = (u->premium && (strcmp(u->plan, "monthly") == 0 || strcmp(u->plan, "annual") == 0));
			const char *v[8] = {
				u->role[0] ? u->role : "user",
				u->banned ? "t" : "f",
				u->name,
				(u->premium && !paid) ? "t" : "f",
				"f",
				paid ? "t" : "f",
				u->plan,
				u->premium ? "t" : "f"
			};
			pg_make_result(out, 1, 8, v);
		} else {
			int paid = (u->premium && (strcmp(u->plan, "monthly") == 0 || strcmp(u->plan, "annual") == 0));
			const char *v[4] = {
				(u->premium && !paid) ? "t" : "f",
				"f",
				paid ? "t" : "f",
				u->plan
			};
			pg_make_result(out, 1, 4, v);
		}
		return 0;
	}

	if (strstr(sql, "SELECT show_activity FROM fracital_discord_presence") != NULL) {
		assert(nparams == 1);
		fake_user_row *u = find_user_by_id(e, params[0]);
		if (u) {
			const char *v[1] = { u->show_activity ? "t" : "f" };
			pg_make_result(out, 1, 1, v);
		}
		return 0;
	}

	return 0;
}

static int fake_redis_get(void *impl, const char *key, char **val_out, size_t *len_out) {
	fake_env *e = (fake_env *)impl;
	*val_out = NULL;
	*len_out = 0;
	for (size_t i = 0; i < 32; i++) {
		if (e->redis[i].active && strcmp(e->redis[i].key, key) == 0) {
			*val_out = strdup(e->redis[i].val);
			*len_out = strlen(e->redis[i].val);
			return 0;
		}
	}
	return -1;
}

static int fake_redis_set(void *impl, const char *key, const void *val, size_t len, uint64_t ttl_ms) {
	(void)ttl_ms;
	fake_env *e = (fake_env *)impl;
	size_t slot = 32;
	for (size_t i = 0; i < 32; i++) {
		if (e->redis[i].active && strcmp(e->redis[i].key, key) == 0) {
			slot = i;
			break;
		}
		if (!e->redis[i].active && slot == 32) slot = i;
	}
	if (slot == 32) return -1;
	e->redis[slot].active = 1;
	snprintf(e->redis[slot].key, sizeof(e->redis[slot].key), "%s", key);
	size_t clen = len < sizeof(e->redis[slot].val) - 1 ? len : sizeof(e->redis[slot].val) - 1;
	memcpy(e->redis[slot].val, val, clen);
	e->redis[slot].val[clen] = '\0';
	return 0;
}

static int fake_discord_rest(void *host_ud, const char *method, const char *path,
                             const char *json_body, char *resp_buf, size_t resp_cap) {
	(void)json_body;
	fake_env *e = (fake_env *)host_ud;
	if (e->rest_call_count < 32) {
		snprintf(e->rest_calls[e->rest_call_count].method, sizeof(e->rest_calls[0].method), "%s", method);
		snprintf(e->rest_calls[e->rest_call_count].path, sizeof(e->rest_calls[0].path), "%s", path);
		e->rest_call_count++;
	}

	if (strcmp(method, "POST") == 0 && strcmp(path, "/oauth2/token") == 0) {
		snprintf(resp_buf, resp_cap,
		         "{\"access_token\":\"tok_123\",\"refresh_token\":\"ref_456\",\"scope\":\"identify email\"}");
		return 0;
	}
	if (strcmp(method, "GET") == 0 && strcmp(path, "/users/@me") == 0) {
		snprintf(resp_buf, resp_cap,
		         "{\"id\":\"123456789012345678\",\"username\":\"vida\",\"email\":\"vida@fracit.al\"}");
		return 0;
	}
	if (strcmp(method, "GET") == 0 && strstr(path, "/members/") != NULL) {
		size_t pos = (size_t)snprintf(resp_buf, resp_cap,
		                              "{\"user\":{\"id\":\"123456789012345678\",\"username\":\"%s\",\"avatar\":\"%s\"},\"roles\":[",
		                              e->member_username[0] ? e->member_username : "vida",
		                              e->member_avatar[0] ? e->member_avatar : "abc123hash");
		for (size_t i = 0; i < e->member_role_count; i++) {
			pos += (size_t)snprintf(resp_buf + pos, resp_cap - pos, "%s\"%s\"",
			                        i ? "," : "", e->member_roles[i]);
		}
		snprintf(resp_buf + pos, resp_cap - pos, "]}");
		return 0;
	}
	if (resp_buf && resp_cap > 0) resp_buf[0] = '\0';
	return 0;
}

static void resp_cleanup(hw_app_http_resp *resp) {
	if (resp->body && resp->body != resp->inline_body) {
		free(resp->body);
	}
	memset(resp, 0, sizeof(*resp));
}

static int resp_has_header_substr(const hw_app_http_resp *resp, const char *needle) {
	for (size_t i = 0; i < resp->extra_header_count; i++) {
		if (strstr(resp->extra_headers[i], needle) != NULL) return 1;
	}
	return 0;
}

static void extract_set_cookie_pair(const hw_app_http_resp *resp, char *out, size_t cap) {
	out[0] = '\0';
	for (size_t i = 0; i < resp->extra_header_count; i++) {
		if (strncasecmp(resp->extra_headers[i], "Set-Cookie:", 11) == 0) {
			const char *p = resp->extra_headers[i] + 11;
			while (*p == ' ') p++;
			const char *semi = strchr(p, ';');
			size_t len = semi ? (size_t)(semi - p) : strlen(p);
			if (len >= cap) len = cap - 1;
			memcpy(out, p, len);
			out[len] = '\0';
			return;
		}
	}
}

/* ---- Test 1: Password hashing & constant-time verification ---- */

static void test_password_hashing(void) {
	char h1[FB_PASSWORD_HASH_MAX], h2[FB_PASSWORD_HASH_MAX];
	assert(fb_password_hash("CorrectHorseBatteryStaple!", h1, sizeof(h1)) == 0);
	assert(fb_password_hash("CorrectHorseBatteryStaple!", h2, sizeof(h2)) == 0);

	/* Format is <32-hex-salt>:<128-hex-dk> = 161 chars. */
	assert(strlen(h1) == 32 + 1 + 128);
	assert(h1[32] == ':');
	/* Random salts must produce different hashes. */
	assert(strcmp(h1, h2) != 0);

	assert(fb_password_verify("CorrectHorseBatteryStaple!", h1) == 1);
	assert(fb_password_verify("CorrectHorseBatteryStaple!", h2) == 1);
	assert(fb_password_verify("WrongPassword!", h1) == 0);

	/* Flip a single character in the derived key -> must reject. */
	char tampered[FB_PASSWORD_HASH_MAX];
	snprintf(tampered, sizeof(tampered), "%s", h1);
	tampered[100] = (tampered[100] == 'a') ? 'b' : 'a';
	assert(fb_password_verify("CorrectHorseBatteryStaple!", tampered) == 0);

	/* Malformed hashes -> -1. */
	assert(fb_password_verify("abc", "nocolon") == -1);
	assert(fb_password_verify("abc", ":deadbeef") == -1);
	assert(fb_password_verify("abc", "salt:short") == -1);
}

/* ---- Test 2: Session tokens, signed cookies & extraction ---- */

static void test_sessions_and_cookies(void) {
	char tok[FB_SESSION_TOKEN_MAX];
	assert(fb_session_generate_token(tok, sizeof(tok)) == 0);
	assert(strlen(tok) == 64);

	const char *secret = "test-better-auth-secret-key-2026";
	char signed_val[256], verified[128];
	assert(fb_cookie_sign(tok, secret, signed_val, sizeof(signed_val)) == 0);
	assert(strchr(signed_val, '.') != NULL);
	assert(fb_cookie_verify(signed_val, secret, verified, sizeof(verified)) == 1);
	assert(strcmp(verified, tok) == 0);

	/* Tampered signature or wrong secret must fail. */
	assert(fb_cookie_verify(signed_val, "wrong-secret", verified, sizeof(verified)) == 0);
	char bad_sig[256];
	snprintf(bad_sig, sizeof(bad_sig), "%s", signed_val);
	bad_sig[strlen(bad_sig) - 2] = (bad_sig[strlen(bad_sig) - 2] == 'A') ? 'B' : 'A';
	assert(fb_cookie_verify(bad_sig, secret, verified, sizeof(verified)) == 0);

	/* Extract from Cookie header. */
	char cookie_hdr[512];
	snprintf(cookie_hdr, sizeof(cookie_hdr), "foo=bar; %s=%s; theme=dark", FB_COOKIE_SESSION, signed_val);
	hw_app_header hdrs[1] = { { "Cookie", cookie_hdr } };
	hw_app_http_req req;
	memset(&req, 0, sizeof(req));
	req.headers = hdrs;
	req.header_count = 1;

	char extracted[128];
	assert(fb_session_token_from_req(&req, secret, extracted, sizeof(extracted)) == 1);
	assert(strcmp(extracted, tok) == 0);
}

/* ---- Test 3: OAuth state nonces, single-use replay rejection, and HMR handoff ---- */

static void test_oauth_state_and_hmr(void) {
	fake_env env;
	memset(&env, 0, sizeof(env));
	env.now_ms = 50000;
	env.wall_sec = 1765000000;

	hw_app_host_ctx hw;
	memset(&hw, 0, sizeof(hw));
	hw.abi_version = HW_APP_ABI_VERSION;
	hw.now_ms = fake_now_ms;
	hw.wall_sec = fake_wall_sec;
	hw.clock_ud = &env;

	fb_host_api host;
	memset(&host, 0, sizeof(host));
	host.abi_version = FRACITAL_BOT_ABI_VERSION;
	host.hw = &hw;

	const fb_feature_module *mod = fracital_bot_feature_v1();
	char err[128] = { 0 };
	void *st1 = mod->init(&host, NULL, err, sizeof(err));
	assert(st1 != NULL);

	char nonce1[FB_OAUTH_STATE_MAX], nonce2[FB_OAUTH_STATE_MAX];
	assert(fb_oauth_state_create((fb_mod_state *)st1, FB_OAUTH_MODE_LINK, "usr_42", "/account",
	                             nonce1, sizeof(nonce1)) == 0);
	assert(fb_oauth_state_create((fb_mod_state *)st1, FB_OAUTH_MODE_SIGNIN, "", "/",
	                             nonce2, sizeof(nonce2)) == 0);
	assert(strlen(nonce1) == 48);
	assert(strcmp(nonce1, nonce2) != 0);

	/* Export state from st1 and restore into st2 (simulating live HMR reload). */
	char state_json[16384];
	int elen = mod->export_state(st1, state_json, sizeof(state_json));
	assert(elen > 20);
	assert(strstr(state_json, nonce1) != NULL);

	void *st2 = mod->init(&host, state_json, err, sizeof(err));
	assert(st2 != NULL);
	mod->destroy(st1);

	/* Consume nonce1 on reloaded module -> succeeds once, then replay is rejected. */
	int mode = -1;
	char uid[64] = { 0 }, redir[128] = { 0 };
	assert(fb_oauth_state_consume((fb_mod_state *)st2, nonce1, &mode, uid, sizeof(uid),
	                              redir, sizeof(redir)) == 1);
	assert(mode == FB_OAUTH_MODE_LINK);
	assert(strcmp(uid, "usr_42") == 0);
	assert(strcmp(redir, "/account") == 0);

	/* Replay must be rejected! */
	assert(fb_oauth_state_consume((fb_mod_state *)st2, nonce1, &mode, uid, sizeof(uid),
	                              redir, sizeof(redir)) == 0);

	/* Advance clock past 10-minute TTL -> nonce2 must be rejected as expired. */
	env.now_ms += FB_OAUTH_STATE_TTL_MS + 1000;
	assert(fb_oauth_state_consume((fb_mod_state *)st2, nonce2, &mode, uid, sizeof(uid),
	                              redir, sizeof(redir)) == 0);

	mod->destroy(st2);
}

/* ---- Test 4: Role/entitlement sync diffing & Discord REST calls ---- */

static void test_role_sync_diff_and_rest(void) {
	fb_role_sync_cfg cfg;
	memset(&cfg, 0, sizeof(cfg));
	snprintf(cfg.guild_id, sizeof(cfg.guild_id), "999000111222333444");
	snprintf(cfg.linked_role_id, sizeof(cfg.linked_role_id), "100000000000000001");
	snprintf(cfg.premium_role_id, sizeof(cfg.premium_role_id), "100000000000000002");
	snprintf(cfg.monthly_role_id, sizeof(cfg.monthly_role_id), "100000000000000003");
	snprintf(cfg.annual_role_id, sizeof(cfg.annual_role_id), "100000000000000004");

	/* Pure diff: user upgraded from monthly to annual (holds linked + monthly, missing premium + annual). */
	const char *cur1[] = { "100000000000000001", "100000000000000003", "777777777777777777" };
	fb_role_sync_diff diff;
	assert(fb_discord_compute_role_diff(&cfg, 1, 1, "annual", cur1, 3, &diff) == 0);
	assert(diff.grant_count == 2);
	assert(strcmp(diff.to_grant[0], "100000000000000002") == 0);
	assert(strcmp(diff.to_grant[1], "100000000000000004") == 0);
	assert(diff.revoke_count == 1);
	assert(strcmp(diff.to_revoke[0], "100000000000000003") == 0);

	/* Pure diff: unlinked user holding linked + premium -> both revoked, unrelated 777... untouched. */
	const char *cur2[] = { "100000000000000001", "100000000000000002", "777777777777777777" };
	assert(fb_discord_compute_role_diff(&cfg, 0, 0, "free", cur2, 3, &diff) == 0);
	assert(diff.grant_count == 0);
	assert(diff.revoke_count == 2);

	/* End-to-end sync against fake PG + fake Discord REST. */
	fake_env env;
	memset(&env, 0, sizeof(env));
	env.now_ms = 1000;
	env.wall_sec = 1765000000;
	env.users[0].active = 1;
	snprintf(env.users[0].id, sizeof(env.users[0].id), "u_annual");
	snprintf(env.users[0].name, sizeof(env.users[0].name), "vida");
	snprintf(env.users[0].email, sizeof(env.users[0].email), "vida@fracit.al");
	snprintf(env.users[0].discord_id, sizeof(env.users[0].discord_id), "123456789012345678");
	env.users[0].premium = 1;
	snprintf(env.users[0].plan, sizeof(env.users[0].plan), "annual");
	snprintf(env.member_roles[0], sizeof(env.member_roles[0]), "100000000000000001");
	snprintf(env.member_roles[1], sizeof(env.member_roles[1]), "100000000000000003");
	env.member_role_count = 2;

	hw_app_pg_ops pg_ops = { .exec_params = fake_pg_exec };
	hw_app_pg_pool pg_pool = { .impl = &env, .ops = &pg_ops };
	hw_app_host_ctx hw = {
		.abi_version = HW_APP_ABI_VERSION,
		.pg = &pg_pool,
		.now_ms = fake_now_ms,
		.wall_sec = fake_wall_sec,
		.clock_ud = &env
	};
	fb_host_api host = {
		.abi_version = FRACITAL_BOT_ABI_VERSION,
		.hw = &hw,
		.host_ud = &env,
		.discord_rest = fake_discord_rest
	};

	assert(fb_discord_sync_user_roles(&host, &cfg, "u_annual", NULL, &diff) == 0);
	assert(diff.grant_count == 2);
	assert(diff.revoke_count == 1);
	/* 1 GET member + 2 PUT role grants + 1 DELETE role revoke = 4 calls. */
	assert(env.rest_call_count == 4);
	assert(strcmp(env.rest_calls[0].method, "GET") == 0);
	assert(strcmp(env.rest_calls[1].method, "PUT") == 0);
	assert(strstr(env.rest_calls[1].path, "/roles/100000000000000002") != NULL);
	assert(strcmp(env.rest_calls[2].method, "PUT") == 0);
	assert(strstr(env.rest_calls[2].path, "/roles/100000000000000004") != NULL);
	assert(strcmp(env.rest_calls[3].method, "DELETE") == 0);
	assert(strstr(env.rest_calls[3].path, "/roles/100000000000000003") != NULL);
}

/* ---- Test 5: Presence caching, artwork allowlist, HTTP /api/auth & /api/discord ---- */

static void test_http_accounts_and_presence(void) {
	setenv("BETTER_AUTH_SECRET", "unit-test-secret-99", 1);
	setenv("DISCORD_CLIENT_ID", "111222333444555666", 1);
	setenv("DISCORD_GUILD_ID", "999000111222333444", 1);
	setenv("DISCORD_LINKED_ROLE_ID", "100000000000000001", 1);
	setenv("DISCORD_PREMIUM_ROLE_ID", "100000000000000002", 1);

	/* Artwork CDN allowlist check. */
	assert(fb_discord_artwork_url_allowed("https://e-cdns-images.dzcdn.net/images/cover/abc/500x500.jpg") == 1);
	assert(fb_discord_artwork_url_allowed("https://i.scdn.co/image/ab67616d0000b273") == 1);
	assert(fb_discord_artwork_url_allowed("http://i.scdn.co/image/insecure") == 0);
	assert(fb_discord_artwork_url_allowed("https://fracit.al/api/artist-media/123") == 0);

	fake_env env;
	memset(&env, 0, sizeof(env));
	env.now_ms = 10000;
	env.wall_sec = 1765000000;

	hw_app_pg_ops pg_ops = { .exec_params = fake_pg_exec };
	hw_app_pg_pool pg_pool = { .impl = &env, .ops = &pg_ops };
	hw_app_redis_ops redis_ops = { .get = fake_redis_get, .set = fake_redis_set };
	hw_app_redis redis = { .impl = &env, .ops = &redis_ops };

	hw_app_host_ctx hw = {
		.abi_version = HW_APP_ABI_VERSION,
		.redis = &redis,
		.pg = &pg_pool,
		.now_ms = fake_now_ms,
		.wall_sec = fake_wall_sec,
		.clock_ud = &env
	};
	fb_host_api host = {
		.abi_version = FRACITAL_BOT_ABI_VERSION,
		.hw = &hw,
		.host_ud = &env,
		.discord_rest = fake_discord_rest
	};

	const fb_feature_module *mod = fracital_bot_feature_v1();
	char err[128] = { 0 };
	void *st = mod->init(&host, NULL, err, sizeof(err));
	assert(st != NULL);

	/* 1. POST /api/auth/register */
	const char *reg_body = "{\"email\":\"Vida@Fracit.al\",\"password\":\"supersecret123\",\"name\":\"vida\"}";
	hw_app_http_req req;
	hw_app_http_resp resp;
	memset(&req, 0, sizeof(req));
	memset(&resp, 0, sizeof(resp));
	req.method = "POST";
	req.path = "/api/auth/register";
	req.body = (const uint8_t *)reg_body;
	req.body_len = strlen(reg_body);
	req.client_ip = "203.0.113.10";

	assert(mod->on_http(st, &req, &resp) == 1);
	assert(resp.status == 201);
	assert(strstr((const char *)resp.body, "\"email\":\"vida@fracit.al\"") != NULL);
	char session_cookie[256];
	extract_set_cookie_pair(&resp, session_cookie, sizeof(session_cookie));
	assert(strstr(session_cookie, FB_COOKIE_SESSION "=") == session_cookie);
	resp_cleanup(&resp);

	/* 2. GET /api/auth/me with session cookie */
	hw_app_header cookie_hdrs[1] = { { "Cookie", session_cookie } };
	memset(&req, 0, sizeof(req));
	req.method = "GET";
	req.path = "/api/auth/me";
	req.headers = cookie_hdrs;
	req.header_count = 1;
	assert(mod->on_http(st, &req, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"email\":\"vida@fracit.al\"") != NULL);
	resp_cleanup(&resp);

	/* 3. GET /api/auth/oauth/discord/start?mode=link&format=json */
	memset(&req, 0, sizeof(req));
	req.method = "GET";
	req.path = "/api/auth/oauth/discord/start";
	req.query = "mode=link&format=json";
	req.headers = cookie_hdrs;
	req.header_count = 1;
	assert(mod->on_http(st, &req, &resp) == 1);
	assert(resp.status == 200);
	char oauth_state[FB_OAUTH_STATE_MAX] = { 0 };
	assert(fb_json_get_string((const char *)resp.body, "state", oauth_state, sizeof(oauth_state)) == 1);
	assert(strlen(oauth_state) == 48);
	resp_cleanup(&resp);

	/* 4. GET /api/auth/oauth/discord/callback?code=abc&state=<oauth_state> */
	char cb_qs[256];
	snprintf(cb_qs, sizeof(cb_qs), "code=discord_code_99&state=%s", oauth_state);
	memset(&req, 0, sizeof(req));
	req.method = "GET";
	req.path = "/api/auth/oauth/discord/callback";
	req.query = cb_qs;
	assert(mod->on_http(st, &req, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"discordId\":\"123456789012345678\"") != NULL);
	resp_cleanup(&resp);

	/* Replay of same callback state must fail with 400. */
	assert(mod->on_http(st, &req, &resp) == 1);
	assert(resp.status == 400);
	resp_cleanup(&resp);

	/* 5. GET /api/discord/presence -> first MISS, second HIT from Redis cache! */
	memset(&req, 0, sizeof(req));
	req.method = "GET";
	req.path = "/api/discord/presence";
	req.headers = cookie_hdrs;
	req.header_count = 1;
	assert(mod->on_http(st, &req, &resp) == 1);
	assert(resp.status == 200);
	assert(resp_has_header_substr(&resp, "X-Cache: MISS") == 1);
	assert(strstr((const char *)resp.body, "\"discordId\":\"123456789012345678\"") != NULL);
	resp_cleanup(&resp);

	assert(mod->on_http(st, &req, &resp) == 1);
	assert(resp.status == 200);
	assert(resp_has_header_substr(&resp, "X-Cache: HIT") == 1);
	resp_cleanup(&resp);

	/* 6. /account sync slash command via on_interaction */
	fb_interaction ix;
	memset(&ix, 0, sizeof(ix));
	ix.kind = FB_INTERACTION_COMMAND;
	ix.command_name = "account";
	ix.subcommand = "sync";
	ix.guild_id = "999000111222333444";
	ix.user_id = "123456789012345678";
	fb_reply reply;
	memset(&reply, 0, sizeof(reply));
	assert(mod->on_interaction(st, &ix, &reply) == 1);
	assert(reply.ephemeral == 1);
	assert(strstr(reply.content, "Roles synced") != NULL);

	/* 7. POST /api/auth/oauth/discord/unlink */
	memset(&req, 0, sizeof(req));
	req.method = "POST";
	req.path = "/api/auth/oauth/discord/unlink";
	req.headers = cookie_hdrs;
	req.header_count = 1;
	assert(mod->on_http(st, &req, &resp) == 1);
	assert(resp.status == 200);
	resp_cleanup(&resp);

	/* 8. Session expiry -> GET /api/auth/me returns 401 */
	env.wall_sec += FB_SESSION_TTL_SEC + 10;
	memset(&req, 0, sizeof(req));
	req.method = "GET";
	req.path = "/api/auth/me";
	req.headers = cookie_hdrs;
	req.header_count = 1;
	assert(mod->on_http(st, &req, &resp) == 1);
	assert(resp.status == 401);
	resp_cleanup(&resp);

	/* 9. POST /api/auth/login with valid credentials -> 200, wrong password -> 401 */
	const char *login_ok = "{\"email\":\"vida@fracit.al\",\"password\":\"supersecret123\"}";
	memset(&req, 0, sizeof(req));
	req.method = "POST";
	req.path = "/api/auth/login";
	req.body = (const uint8_t *)login_ok;
	req.body_len = strlen(login_ok);
	assert(mod->on_http(st, &req, &resp) == 1);
	assert(resp.status == 200);
	extract_set_cookie_pair(&resp, session_cookie, sizeof(session_cookie));
	resp_cleanup(&resp);

	const char *login_bad = "{\"email\":\"vida@fracit.al\",\"password\":\"wrongpass\"}";
	req.body = (const uint8_t *)login_bad;
	req.body_len = strlen(login_bad);
	assert(mod->on_http(st, &req, &resp) == 1);
	assert(resp.status == 401);
	resp_cleanup(&resp);

	/* 9b. POST /api/auth/change-password & POST /api/me/password */
	const char *chg_body = "{\"currentPassword\":\"supersecret123\",\"newPassword\":\"newsecret456\",\"revokeOtherSessions\":true}";
	memset(&req, 0, sizeof(req));
	req.method = "POST";
	req.path = "/api/auth/change-password";
	req.headers = cookie_hdrs;
	req.header_count = 1;
	req.body = (const uint8_t *)chg_body;
	req.body_len = strlen(chg_body);
	assert(mod->on_http(st, &req, &resp) == 1);
	assert(resp.status == 200);
	resp_cleanup(&resp);

	/* Already has password -> POST /api/me/password returns 400. */
	const char *set_pw_body = "{\"newPassword\":\"anotherpass123\"}";
	req.path = "/api/me/password";
	req.body = (const uint8_t *)set_pw_body;
	req.body_len = strlen(set_pw_body);
	assert(mod->on_http(st, &req, &resp) == 1);
	assert(resp.status == 400);
	resp_cleanup(&resp);

	/* Login with new password succeeds. */
	const char *login_new = "{\"email\":\"vida@fracit.al\",\"password\":\"newsecret456\"}";
	memset(&req, 0, sizeof(req));
	req.method = "POST";
	req.path = "/api/auth/login";
	req.body = (const uint8_t *)login_new;
	req.body_len = strlen(login_new);
	assert(mod->on_http(st, &req, &resp) == 1);
	assert(resp.status == 200);
	extract_set_cookie_pair(&resp, session_cookie, sizeof(session_cookie));
	resp_cleanup(&resp);

	/* 10. POST /api/auth/logout -> clears session, subsequent /me returns 401 */
	memset(&req, 0, sizeof(req));
	req.method = "POST";
	req.path = "/api/auth/logout";
	req.headers = cookie_hdrs;
	req.header_count = 1;
	assert(mod->on_http(st, &req, &resp) == 1);
	assert(resp.status == 200);
	assert(resp_has_header_substr(&resp, "Max-Age=0") == 1);
	resp_cleanup(&resp);

	req.method = "GET";
	req.path = "/api/auth/me";
	assert(mod->on_http(st, &req, &resp) == 1);
	assert(resp.status == 401);
	resp_cleanup(&resp);

	mod->destroy(st);
	unsetenv("BETTER_AUTH_SECRET");
	unsetenv("DISCORD_CLIENT_ID");
	unsetenv("DISCORD_GUILD_ID");
	unsetenv("DISCORD_LINKED_ROLE_ID");
	unsetenv("DISCORD_PREMIUM_ROLE_ID");
}

static int extract_named_set_cookie_pair(const hw_app_http_resp *resp, const char *cookie_name,
                                         char *out, size_t cap) {
	size_t nlen = strlen(cookie_name);
	for (size_t i = 0; i < resp->extra_header_count; i++) {
		const char *h = resp->extra_headers[i];
		if (strncasecmp(h, "Set-Cookie:", 11) == 0) {
			const char *v = h + 11;
			while (*v == ' ') v++;
			if (strncmp(v, cookie_name, nlen) == 0 && v[nlen] == '=') {
				const char *semi = strchr(v, ';');
				size_t len = semi ? (size_t)(semi - v) : strlen(v);
				if (len < cap) {
					memcpy(out, v, len);
					out[len] = '\0';
					return 1;
				}
			}
		}
	}
	out[0] = '\0';
	return 0;
}

static const char *resp_location(const hw_app_http_resp *resp) {
	for (size_t i = 0; i < resp->extra_header_count; i++) {
		const char *h = resp->extra_headers[i];
		if (strncasecmp(h, "Location:", 9) == 0) {
			const char *v = h + 9;
			while (*v == ' ') v++;
			return v;
		}
	}
	return NULL;
}

static int fake_oauth_http(const char *method, const char *url,
                           const char *const *headers, size_t header_count,
                           const char *body, size_t body_len,
                           int *status_out, char *resp_buf, size_t resp_cap) {
	(void)headers;
	(void)header_count;
	(void)body_len;
	if (strcasecmp(method, "POST") == 0 && strcmp(url, "https://oauth2.googleapis.com/token") == 0) {
		*status_out = 200;
		snprintf(resp_buf, resp_cap,
		         "{\"access_token\":\"gat-123\",\"refresh_token\":\"grt-1\",\"scope\":\"openid email profile\"}");
		return 0;
	}
	if (strcasecmp(method, "GET") == 0 && strcmp(url, "https://openidconnect.googleapis.com/v1/userinfo") == 0) {
		*status_out = 200;
		snprintf(resp_buf, resp_cap,
		         "{\"sub\":\"goog-sub-999\",\"email\":\"guser@gmail.com\",\"email_verified\":true,\"name\":\"Google User\",\"picture\":\"https://lh3.googleusercontent.com/a/1\"}");
		return 0;
	}
	if (strcasecmp(method, "POST") == 0 && strcmp(url, "https://github.com/login/oauth/access_token") == 0) {
		*status_out = 200;
		snprintf(resp_buf, resp_cap, "{\"access_token\":\"ghat-456\",\"scope\":\"read:user user:email\"}");
		return 0;
	}
	if (strcasecmp(method, "GET") == 0 && strcmp(url, "https://api.github.com/user") == 0) {
		*status_out = 200;
		snprintf(resp_buf, resp_cap, "{\"id\":884422,\"login\":\"octokemi\",\"name\":\"Kemi\"}");
		return 0;
	}
	if (strcasecmp(method, "GET") == 0 && strcmp(url, "https://api.github.com/user/emails") == 0) {
		*status_out = 200;
		snprintf(resp_buf, resp_cap,
		         "[{\"email\":\"secondary@example.com\",\"primary\":false,\"verified\":true},"
		         "{\"email\":\"octokemi@github.local\",\"primary\":true,\"verified\":true}]");
		return 0;
	}
	if (strcasecmp(method, "GET") == 0 && strstr(url, "ws.audioscrobbler.com/2.0/?method=auth.getSession") != NULL) {
		assert(strstr(url, "api_sig=") != NULL);
		*status_out = 200;
		snprintf(resp_buf, resp_cap, "{\"session\":{\"name\":\"snoot_lf\",\"key\":\"lf-sk-777\"}}");
		return 0;
	}
	if (strcasecmp(method, "GET") == 0 && strstr(url, "ws.audioscrobbler.com/2.0/?method=user.getInfo") != NULL) {
		*status_out = 200;
		snprintf(resp_buf, resp_cap,
		         "{\"user\":{\"name\":\"snoot_lf\",\"realname\":\"Snoot LF\",\"playcount\":\"4200\","
		         "\"image\":[{\"#text\":\"https://lastfm.freetls.fastly.net/i/u/300x300/av.jpg\",\"size\":\"extralarge\"}]}}");
		return 0;
	}
	if (strcasecmp(method, "POST") == 0 && strcmp(url, "https://auth.terbiumon.top/api/auth/sign-in/email") == 0) {
		if (body && strstr(body, "\"wrong\"") != NULL) {
			*status_out = 401;
			snprintf(resp_buf, resp_cap, "{\"message\":\"Invalid credentials\"}");
			return 0;
		}
		if (body && strstr(body, "\"guser@gmail.com\"") != NULL) {
			*status_out = 200;
			snprintf(resp_buf, resp_cap,
			         "{\"user\":{\"id\":\"tb-conflict-1\",\"email\":\"guser@gmail.com\",\"name\":\"Conflict\",\"emailVerified\":true}}");
			return 0;
		}
		*status_out = 200;
		snprintf(resp_buf, resp_cap,
		         "{\"user\":{\"id\":\"tb-user-1\",\"email\":\"terb@terbiumon.top\",\"name\":\"Terbium Kid\",\"emailVerified\":true}}");
		return 0;
	}
	*status_out = 404;
	snprintf(resp_buf, resp_cap, "{}");
	return 0;
}

static void test_third_party_oauth_lastfm_and_terbium(void) {
	setenv("BETTER_AUTH_SECRET", "oauth-test-secret", 1);
	setenv("BETTER_AUTH_URL", "https://fracit.al", 1);
	setenv("GOOGLE_CLIENT_ID", "g-cid", 1);
	setenv("GOOGLE_CLIENT_SECRET", "g-csec", 1);
	setenv("GITHUB_CLIENT_ID", "gh-cid", 1);
	setenv("GITHUB_CLIENT_SECRET", "gh-csec", 1);
	setenv("LASTFM_API_KEY", "lf-key", 1);
	setenv("LASTFM_API_SECRET", "lf-secret", 1);
	setenv("TERBIUM_AUTH_URL", "https://auth.terbiumon.top", 1);

	fake_env env;
	memset(&env, 0, sizeof(env));
	env.now_ms = 5000000ULL;
	env.wall_sec = 1797400000LL;

	hw_app_pg_ops pg_ops = { .exec_params = fake_pg_exec };
	hw_app_pg_pool pg = { .impl = &env, .ops = &pg_ops };
	hw_app_redis_ops rd_ops = { .set = fake_redis_set, .get = fake_redis_get };
	hw_app_redis rd = { .impl = &env, .ops = &rd_ops };
	hw_app_host_ctx hw = {
		.abi_version = HW_APP_ABI_VERSION,
		.redis = &rd,
		.pg = &pg,
		.now_ms = fake_now_ms,
		.wall_sec = fake_wall_sec,
		.clock_ud = &env,
	};
	fb_host_api host = {
		.abi_version = FRACITAL_BOT_ABI_VERSION,
		.hw = &hw,
		.host_ud = &env,
	};

	const fb_feature_module *mod = fracital_bot_feature_v1();
	char err[128] = { 0 };
	void *st = mod->init(&host, NULL, err, sizeof(err));
	assert(st != NULL);
	fb_oauth_set_http_client(fake_oauth_http);

	hw_app_http_req req;
	hw_app_http_resp resp;
	memset(&resp, 0, sizeof(resp));

	/* 1. Google social sign-in start -> callback (CSRF check then valid flow). */
	const char *g_start = "{\"provider\":\"google\",\"callbackURL\":\"/api/me/oauth/done?status=ok\"}";
	memset(&req, 0, sizeof(req));
	req.method = "POST";
	req.path = "/api/auth/sign-in/social";
	req.host = "fracit.al";
	req.body = (const uint8_t *)g_start;
	req.body_len = strlen(g_start);
	assert(mod->on_http(st, &req, &resp) == 1);
	assert(resp.status == 200);
	char g_url[3072] = { 0 };
	assert(fb_json_get_string((const char *)resp.body, "url", g_url, sizeof(g_url)) == 1);
	assert(strstr(g_url, "accounts.google.com/o/oauth2/v2/auth") != NULL);
	char *st_pos = strstr(g_url, "state=");
	assert(st_pos != NULL);
	char g_state[2048];
	snprintf(g_state, sizeof(g_state), "%s", st_pos + 6);
	char *amp = strchr(g_state, '&');
	if (amp) *amp = '\0';
	char oauth_ck[256] = { 0 };
	assert(extract_named_set_cookie_pair(&resp, "fracital_oauth_state", oauth_ck, sizeof(oauth_ck)) == 1);
	resp_cleanup(&resp);

	/* Callback without CSRF cookie fails and redirects with state_mismatch. */
	char g_cb_q[2304];
	snprintf(g_cb_q, sizeof(g_cb_q), "code=gcode1&state=%s", g_state);
	memset(&req, 0, sizeof(req));
	req.method = "GET";
	req.path = "/api/auth/callback/google";
	req.query = g_cb_q;
	req.host = "fracit.al";
	assert(mod->on_http(st, &req, &resp) == 1);
	assert(resp.status == 302);
	assert(strstr(resp_location(&resp), "state_mismatch") != NULL);
	resp_cleanup(&resp);

	/* Callback with CSRF cookie creates Google user & session cookie. */
	hw_app_header g_ck_hdr[1] = { { "Cookie", oauth_ck } };
	req.headers = g_ck_hdr;
	req.header_count = 1;
	assert(mod->on_http(st, &req, &resp) == 1);
	assert(resp.status == 302);
	assert(strcmp(resp_location(&resp), "/api/me/oauth/done?status=ok") == 0);
	char sess_ck[512] = { 0 };
	assert(extract_named_set_cookie_pair(&resp, "better-auth.session_token", sess_ck, sizeof(sess_ck)) == 1);
	resp_cleanup(&resp);

	/* 2. Link GitHub onto the signed-in Google user (verifies /user/emails fallback + /api/me providers). */
	const char *gh_link = "{\"provider\":\"github\",\"callbackURL\":\"/api/me/oauth/done?status=ok\"}";
	hw_app_header sess_hdr[1] = { { "Cookie", sess_ck } };
	memset(&req, 0, sizeof(req));
	req.method = "POST";
	req.path = "/api/auth/link-social";
	req.host = "fracit.al";
	req.headers = sess_hdr;
	req.header_count = 1;
	req.body = (const uint8_t *)gh_link;
	req.body_len = strlen(gh_link);
	assert(mod->on_http(st, &req, &resp) == 1);
	assert(resp.status == 200);
	char gh_url[3072] = { 0 };
	assert(fb_json_get_string((const char *)resp.body, "url", gh_url, sizeof(gh_url)) == 1);
	st_pos = strstr(gh_url, "state=");
	assert(st_pos != NULL);
	char gh_state[2048];
	snprintf(gh_state, sizeof(gh_state), "%s", st_pos + 6);
	amp = strchr(gh_state, '&');
	if (amp) *amp = '\0';
	assert(extract_named_set_cookie_pair(&resp, "fracital_oauth_state", oauth_ck, sizeof(oauth_ck)) == 1);
	resp_cleanup(&resp);

	char both_ck[1024];
	snprintf(both_ck, sizeof(both_ck), "%s; %s", sess_ck, oauth_ck);
	hw_app_header both_hdr[1] = { { "Cookie", both_ck } };
	char gh_cb_q[2304];
	snprintf(gh_cb_q, sizeof(gh_cb_q), "code=ghcode&state=%s", gh_state);
	memset(&req, 0, sizeof(req));
	req.method = "GET";
	req.path = "/api/auth/callback/github";
	req.query = gh_cb_q;
	req.host = "fracit.al";
	req.headers = both_hdr;
	req.header_count = 1;
	assert(mod->on_http(st, &req, &resp) == 1);
	assert(resp.status == 302);
	assert(strcmp(resp_location(&resp), "/api/me/oauth/done?status=ok") == 0);
	resp_cleanup(&resp);

	memset(&req, 0, sizeof(req));
	req.method = "GET";
	req.path = "/api/me";
	req.headers = sess_hdr;
	req.header_count = 1;
	assert(mod->on_http(st, &req, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"google\"") != NULL);
	assert(strstr((const char *)resp.body, "\"github\"") != NULL);
	assert(strstr((const char *)resp.body, "\"lastfmAvailable\":true") != NULL);
	resp_cleanup(&resp);

	/* 3. Last.fm URL -> callback/<nonce> creates @lastfm.invalid user & populates GET /api/me lastfm object. */
	memset(&req, 0, sizeof(req));
	req.method = "GET";
	req.path = "/api/auth/lastfm/url";
	req.query = "mode=signin";
	req.host = "fracit.al";
	assert(mod->on_http(st, &req, &resp) == 1);
	assert(resp.status == 200);
	char lf_cb[512] = { 0 }, lf_ck[256] = { 0 };
	assert(fb_json_get_string((const char *)resp.body, "callback", lf_cb, sizeof(lf_cb)) == 1);
	char *nonce_pos = strstr(lf_cb, "/api/auth/lastfm/callback/");
	assert(nonce_pos != NULL);
	const char *lf_nonce = nonce_pos + strlen("/api/auth/lastfm/callback/");
	assert(extract_named_set_cookie_pair(&resp, "fracital_lastfm_state", lf_ck, sizeof(lf_ck)) == 1);
	char lf_cb_path[128];
	snprintf(lf_cb_path, sizeof(lf_cb_path), "/api/auth/lastfm/callback/%s", lf_nonce);
	resp_cleanup(&resp);

	hw_app_header lf_hdr[1] = { { "Cookie", lf_ck } };
	memset(&req, 0, sizeof(req));
	req.method = "GET";
	req.path = lf_cb_path;
	req.query = "token=lf_tok_1";
	req.headers = lf_hdr;
	req.header_count = 1;
	assert(mod->on_http(st, &req, &resp) == 1);
	assert(resp.status == 302);
	assert(strcmp(resp_location(&resp), "/api/me/lastfm/done?status=ok") == 0);
	char lf_sess_ck[512] = { 0 };
	assert(extract_named_set_cookie_pair(&resp, "better-auth.session_token", lf_sess_ck, sizeof(lf_sess_ck)) == 1);
	resp_cleanup(&resp);

	hw_app_header lf_sess_hdr[1] = { { "Cookie", lf_sess_ck } };
	memset(&req, 0, sizeof(req));
	req.method = "GET";
	req.path = "/api/me";
	req.headers = lf_sess_hdr;
	req.header_count = 1;
	assert(mod->on_http(st, &req, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"email\":null") != NULL);
	assert(strstr((const char *)resp.body, "\"username\":\"snoot_lf\"") != NULL);
	resp_cleanup(&resp);

	req.method = "POST";
	req.path = "/api/me/lastfm/refresh";
	assert(mod->on_http(st, &req, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"playcount\":4200") != NULL);
	resp_cleanup(&resp);

	/* 4. Terbium sign-in (401 wrong pw, 409 email conflict, 200 new user). */
	const char *tb_bad = "{\"email\":\"x@terbiumon.top\",\"password\":\"wrong\",\"mode\":\"signin\"}";
	memset(&req, 0, sizeof(req));
	req.method = "POST";
	req.path = "/api/auth/terbium/sign-in";
	req.body = (const uint8_t *)tb_bad;
	req.body_len = strlen(tb_bad);
	assert(mod->on_http(st, &req, &resp) == 1);
	assert(resp.status == 401);
	resp_cleanup(&resp);

	const char *tb_conflict = "{\"email\":\"guser@gmail.com\",\"password\":\"goodpass\",\"mode\":\"signin\"}";
	req.body = (const uint8_t *)tb_conflict;
	req.body_len = strlen(tb_conflict);
	assert(mod->on_http(st, &req, &resp) == 1);
	assert(resp.status == 409);
	resp_cleanup(&resp);

	const char *tb_ok = "{\"email\":\"terb@terbiumon.top\",\"password\":\"goodpass\",\"mode\":\"signin\"}";
	req.body = (const uint8_t *)tb_ok;
	req.body_len = strlen(tb_ok);
	assert(mod->on_http(st, &req, &resp) == 1);
	assert(resp.status == 200);
	char tb_sess_ck[512] = { 0 };
	assert(extract_named_set_cookie_pair(&resp, "better-auth.session_token", tb_sess_ck, sizeof(tb_sess_ck)) == 1);
	resp_cleanup(&resp);

	/* 5. Done popup pages sanitize query parameters. */
	memset(&req, 0, sizeof(req));
	req.method = "GET";
	req.path = "/api/me/oauth/done";
	req.query = "status=error&message=%3Cscript%3Ex%3C%2Fscript%3E";
	assert(mod->on_http(st, &req, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "<script>x</script>") == NULL);
	assert(strstr((const char *)resp.body, "\\u003cscript\\u003e") != NULL);
	resp_cleanup(&resp);

	fb_oauth_set_http_client(NULL);
	mod->destroy(st);
	unsetenv("BETTER_AUTH_SECRET");
	unsetenv("BETTER_AUTH_URL");
	unsetenv("GOOGLE_CLIENT_ID");
	unsetenv("GOOGLE_CLIENT_SECRET");
	unsetenv("GITHUB_CLIENT_ID");
	unsetenv("GITHUB_CLIENT_SECRET");
	unsetenv("LASTFM_API_KEY");
	unsetenv("LASTFM_API_SECRET");
	unsetenv("TERBIUM_AUTH_URL");
}

int main(void) {
	test_password_hashing();
	test_sessions_and_cookies();
	test_oauth_state_and_hmr();
	test_role_sync_diff_and_rest();
	test_http_accounts_and_presence();
	test_third_party_oauth_lastfm_and_terbium();
	printf("test_accounts_and_sync: ALL PASSED\n");
	return 0;
}

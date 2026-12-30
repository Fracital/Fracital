/*
 * discord_sync.c - Account-to-Discord linking, plan/entitlement Discord role
 * sync, guild membership/profile lookup, Redis-cached Discord presence HTTP
 * endpoints (/api/discord), and /account slash subcommands.
 */
#define _POSIX_C_SOURCE 200809L

#include "module_internal.h"

#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

#include <openssl/rand.h>

static void gen_hex_id(char *out, size_t out_cap) {
	static const char hex[] = "0123456789abcdef";
	uint8_t buf[16];
	if (RAND_bytes(buf, (int)sizeof(buf)) != 1) {
		memset(buf, 0x42, sizeof(buf));
	}
	size_t max_bytes = (out_cap > 1) ? (out_cap - 1) / 2 : 0;
	if (max_bytes > sizeof(buf)) max_bytes = sizeof(buf);
	for (size_t i = 0; i < max_bytes; i++) {
		out[i * 2] = hex[buf[i] >> 4];
		out[i * 2 + 1] = hex[buf[i] & 0x0F];
	}
	out[max_bytes * 2] = '\0';
}

static int parse_pg_bool(const char *val) {
	if (!val || !val[0]) return 0;
	return (val[0] == 't' || val[0] == 'T' || strcmp(val, "1") == 0 || strcasecmp(val, "true") == 0) ? 1 : 0;
}

/* ---- Account-to-Discord linking & unlinking ---- */

int fb_discord_find_linked_id(const fb_host_api *host, const char *user_id,
                              char *discord_id_out, size_t out_cap) {
	if (discord_id_out && out_cap > 0) discord_id_out[0] = '\0';
	if (!host || !user_id || !user_id[0]) return 0;

	const char *p[1] = { user_id };
	hw_app_pg_result res;
	if (fb_pg_exec(host,
	               "SELECT \"accountId\" FROM \"account\" "
	               "WHERE \"userId\" = $1 AND \"providerId\" = 'discord' LIMIT 1",
	               1, p, &res) != 0) {
		fb_pg_result_free(&res);
		return 0;
	}
	int found = 0;
	if (res.row_count > 0 && res.rows[0].col_count > 0 && res.rows[0].cols[0] && res.rows[0].cols[0][0]) {
		if (discord_id_out && out_cap > 0) {
			snprintf(discord_id_out, out_cap, "%s", res.rows[0].cols[0]);
		}
		found = 1;
	}
	fb_pg_result_free(&res);
	return found;
}

int fb_discord_link_account(const fb_host_api *host, const char *user_id,
                            const char *discord_user_id, const char *access_token,
                            const char *refresh_token, const char *scope) {
	if (!host || !user_id || !user_id[0] || !discord_user_id || !fb_is_snowflake(discord_user_id)) {
		return -1;
	}

	/* Check if user already has a linked Discord account row. */
	const char *chk_p[1] = { user_id };
	hw_app_pg_result chk;
	int has_existing = 0;
	char existing_id[FB_ID_MAX] = { 0 };
	if (fb_pg_exec(host,
	               "SELECT id FROM \"account\" WHERE \"userId\" = $1 AND \"providerId\" = 'discord' LIMIT 1",
	               1, chk_p, &chk) == 0 && chk.row_count > 0 && chk.rows[0].cols[0]) {
		snprintf(existing_id, sizeof(existing_id), "%s", chk.rows[0].cols[0]);
		has_existing = 1;
	}
	fb_pg_result_free(&chk);

	const char *at = access_token ? access_token : "";
	const char *rt = refresh_token ? refresh_token : "";
	const char *sc = scope ? scope : "";

	if (has_existing) {
		const char *up[5] = { discord_user_id, at, rt, sc, existing_id };
		hw_app_pg_result res;
		int rc = fb_pg_exec(host,
		                    "UPDATE \"account\" SET \"accountId\" = $1, \"accessToken\" = $2, "
		                    "\"refreshToken\" = $3, scope = $4, \"updatedAt\" = NOW() WHERE id = $5",
		                    5, up, &res);
		fb_pg_result_free(&res);
		return rc;
	}

	char row_id[FB_ID_MAX];
	gen_hex_id(row_id, sizeof(row_id));
	const char *ins[6] = { row_id, discord_user_id, user_id, at, rt, sc };
	hw_app_pg_result res;
	int rc = fb_pg_exec(host,
	                    "INSERT INTO \"account\" (id, \"accountId\", \"providerId\", \"userId\", "
	                    "\"accessToken\", \"refreshToken\", scope, \"createdAt\", \"updatedAt\") "
	                    "VALUES ($1, $2, 'discord', $3, $4, $5, $6, NOW(), NOW())",
	                    6, ins, &res);
	fb_pg_result_free(&res);
	return rc;
}

int fb_discord_unlink_account(const fb_host_api *host, const char *user_id) {
	if (!host || !user_id || !user_id[0]) return -1;
	const char *p[1] = { user_id };
	hw_app_pg_result res;
	int rc = fb_pg_exec(host,
	                    "DELETE FROM \"account\" WHERE \"userId\" = $1 AND \"providerId\" = 'discord'",
	                    1, p, &res);
	fb_pg_result_free(&res);
	return rc;
}

/* ---- Role sync configuration & pure diff computation ---- */

static void copy_env_or(const char *env_name, const char *fallback, char *out, size_t cap) {
	const char *v = getenv(env_name);
	if (v && v[0]) {
		snprintf(out, cap, "%s", v);
	} else if (fallback && fallback[0]) {
		snprintf(out, cap, "%s", fallback);
	} else if (cap > 0) {
		out[0] = '\0';
	}
}

void fb_role_sync_cfg_from_env(const fb_host_api *host, fb_role_sync_cfg *cfg) {
	if (!cfg) return;
	memset(cfg, 0, sizeof(*cfg));
	const fb_brand_cfg *fb_brand = fb_find_brand_by_key(host, "fracital");
	const char *fallback_guild = "";
	if (fb_brand && fb_brand->guild_id && fb_brand->guild_id[0]) {
		fallback_guild = fb_brand->guild_id;
	} else if (host && host->brands && host->brand_count > 0 && host->brands[0].guild_id) {
		fallback_guild = host->brands[0].guild_id;
	}
	copy_env_or("DISCORD_GUILD_ID", fallback_guild, cfg->guild_id, sizeof(cfg->guild_id));
	copy_env_or("DISCORD_LINKED_ROLE_ID", "", cfg->linked_role_id, sizeof(cfg->linked_role_id));
	copy_env_or("DISCORD_PREMIUM_ROLE_ID", "", cfg->premium_role_id, sizeof(cfg->premium_role_id));
	copy_env_or("DISCORD_PREMIUM_MONTHLY_ROLE_ID", "", cfg->monthly_role_id, sizeof(cfg->monthly_role_id));
	copy_env_or("DISCORD_PREMIUM_ANNUAL_ROLE_ID", "", cfg->annual_role_id, sizeof(cfg->annual_role_id));
}

static int role_list_contains(const char *const *roles, size_t count, const char *role_id) {
	if (!roles || !role_id || !role_id[0]) return 0;
	for (size_t i = 0; i < count; i++) {
		if (roles[i] && strcmp(roles[i], role_id) == 0) return 1;
	}
	return 0;
}

static int role_array_contains(const char arr[][FB_ID_MAX], size_t count, const char *role_id) {
	if (!role_id || !role_id[0]) return 0;
	for (size_t i = 0; i < count; i++) {
		if (strcmp(arr[i], role_id) == 0) return 1;
	}
	return 0;
}

static void role_array_add_unique(char arr[][FB_ID_MAX], size_t *count, size_t cap, const char *role_id) {
	if (!role_id || !role_id[0] || !count || *count >= cap) return;
	if (role_array_contains(arr, *count, role_id)) return;
	snprintf(arr[*count], FB_ID_MAX, "%.*s", (int)(FB_ID_MAX - 1), role_id);
	(*count)++;
}

int fb_discord_compute_role_diff(const fb_role_sync_cfg *cfg, int is_linked, int is_premium,
                                 const char *plan, const char *const *current_roles,
                                 size_t current_role_count, fb_role_sync_diff *out) {
	if (!cfg || !out) return -1;
	memset(out, 0, sizeof(*out));

	/* Collect all managed role IDs. */
	char managed[FB_MAX_SYNC_ROLES][FB_ID_MAX];
	size_t managed_count = 0;
	role_array_add_unique(managed, &managed_count, FB_MAX_SYNC_ROLES, cfg->linked_role_id);
	role_array_add_unique(managed, &managed_count, FB_MAX_SYNC_ROLES, cfg->premium_role_id);
	role_array_add_unique(managed, &managed_count, FB_MAX_SYNC_ROLES, cfg->monthly_role_id);
	role_array_add_unique(managed, &managed_count, FB_MAX_SYNC_ROLES, cfg->annual_role_id);

	/* Compute desired role IDs for this account's link + entitlement state. */
	char desired[FB_MAX_SYNC_ROLES][FB_ID_MAX];
	size_t desired_count = 0;
	if (is_linked) {
		role_array_add_unique(desired, &desired_count, FB_MAX_SYNC_ROLES, cfg->linked_role_id);
		if (is_premium) {
			role_array_add_unique(desired, &desired_count, FB_MAX_SYNC_ROLES, cfg->premium_role_id);
			if (plan && strcasecmp(plan, "monthly") == 0) {
				role_array_add_unique(desired, &desired_count, FB_MAX_SYNC_ROLES, cfg->monthly_role_id);
			} else if (plan && strcasecmp(plan, "annual") == 0) {
				role_array_add_unique(desired, &desired_count, FB_MAX_SYNC_ROLES, cfg->annual_role_id);
			}
		}
	}

	/* Roles to grant: desired but not currently held. */
	for (size_t i = 0; i < desired_count; i++) {
		if (!role_list_contains(current_roles, current_role_count, desired[i])) {
			role_array_add_unique(out->to_grant, &out->grant_count, FB_MAX_SYNC_ROLES, desired[i]);
		}
	}

	/* Roles to revoke: managed and currently held, but not desired. */
	for (size_t i = 0; i < managed_count; i++) {
		if (role_list_contains(current_roles, current_role_count, managed[i]) &&
		    !role_array_contains(desired, desired_count, managed[i])) {
			role_array_add_unique(out->to_revoke, &out->revoke_count, FB_MAX_SYNC_ROLES, managed[i]);
		}
	}

	return 0;
}

/* ---- Guild member lookup & role sync via host->discord_rest ---- */

static size_t parse_roles_json_array(const char *json, char roles_out[][FB_ID_MAX], size_t max_roles) {
	if (!json || !roles_out || max_roles == 0) return 0;
	const char *p = strstr(json, "\"roles\"");
	if (!p) return 0;
	p = strchr(p, '[');
	if (!p) return 0;
	p++;

	size_t count = 0;
	while (*p && *p != ']' && count < max_roles) {
		const char *q = strchr(p, '"');
		const char *rb = strchr(p, ']');
		if (!q || (rb && rb < q)) break;
		q++;
		const char *end = strchr(q, '"');
		if (!end) break;
		size_t len = (size_t)(end - q);
		if (len > 0 && len < FB_ID_MAX) {
			memcpy(roles_out[count], q, len);
			roles_out[count][len] = '\0';
			count++;
		}
		p = end + 1;
	}
	return count;
}

int fb_discord_check_guild_member(const fb_host_api *host, const char *guild_id,
                                  const char *discord_user_id,
                                  char *username_out, size_t username_cap,
                                  char *avatar_url_out, size_t avatar_cap,
                                  char roles_out[][FB_ID_MAX], size_t max_roles,
                                  size_t *role_count_out) {
	if (username_out && username_cap > 0) username_out[0] = '\0';
	if (avatar_url_out && avatar_cap > 0) avatar_url_out[0] = '\0';
	if (role_count_out) *role_count_out = 0;

	if (!host || !host->discord_rest || !guild_id || !guild_id[0] ||
	    !discord_user_id || !fb_is_snowflake(discord_user_id)) {
		return -1;
	}

	char path[160], resp[4096] = { 0 };
	snprintf(path, sizeof(path), "/guilds/%s/members/%s", guild_id, discord_user_id);
	if (host->discord_rest(host->host_ud, "GET", path, "", resp, sizeof(resp)) != 0) {
		return 0;
	}
	if (!resp[0] || strstr(resp, "\"code\":10007") != NULL) {
		return 0; /* Unknown Member */
	}

	if (username_out && username_cap > 0) {
		fb_json_get_string(resp, "username", username_out, username_cap);
	}
	if (avatar_url_out && avatar_cap > 0) {
		char avatar_hash[128] = { 0 };
		if (fb_json_get_string(resp, "avatar", avatar_hash, sizeof(avatar_hash)) && avatar_hash[0]) {
			const char *ext = (strncmp(avatar_hash, "a_", 2) == 0) ? "gif" : "png";
			snprintf(avatar_url_out, avatar_cap,
			         "https://cdn.discordapp.com/avatars/%s/%s.%s",
			         discord_user_id, avatar_hash, ext);
		}
	}
	if (roles_out && max_roles > 0) {
		size_t n = parse_roles_json_array(resp, roles_out, max_roles);
		if (role_count_out) *role_count_out = n;
	}
	return 1;
}

int fb_discord_sync_user_roles(const fb_host_api *host, const fb_role_sync_cfg *cfg,
                               const char *user_id, const char *discord_id_override,
                               fb_role_sync_diff *diff_out) {
	if (!host || !host->discord_rest || !cfg || !cfg->guild_id[0] || !user_id || !user_id[0]) {
		return -1;
	}

	char discord_id[FB_ID_MAX] = { 0 };
	int is_linked = fb_discord_find_linked_id(host, user_id, discord_id, sizeof(discord_id));
	if (!is_linked) {
		if (!discord_id_override || !fb_is_snowflake(discord_id_override)) {
			if (diff_out) memset(diff_out, 0, sizeof(*diff_out));
			return 0;
		}
		snprintf(discord_id, sizeof(discord_id), "%s", discord_id_override);
	}

	/* Query entitlement status (admin premium, promo premium_until, or paid Stripe subscription). */
	int is_premium = 0;
	char plan[32] = "free";
	if (is_linked) {
		const char *p[1] = { user_id };
		hw_app_pg_result res;
		if (fb_pg_exec(host,
		               "SELECT COALESCE(m.premium, false), "
		               "       CASE WHEN m.premium_until > NOW() THEN 't' ELSE 'f' END, "
		               "       COALESCE(b.status IN ('active', 'trialing', 'past_due'), false), "
		               "       COALESCE(b.plan, '') "
		               "FROM (SELECT $1::text AS id) u "
		               "LEFT JOIN fracital_user_meta m ON m.user_id = u.id "
		               "LEFT JOIN fracital_billing b ON b.user_id = u.id",
		               1, p, &res) == 0 && res.row_count > 0 && res.rows[0].col_count >= 4) {
			int admin_p = parse_pg_bool(res.rows[0].cols[0]);
			int promo_p = parse_pg_bool(res.rows[0].cols[1]);
			int paid_p = parse_pg_bool(res.rows[0].cols[2]);
			const char *bplan = res.rows[0].cols[3] ? res.rows[0].cols[3] : "";
			is_premium = (admin_p || promo_p || paid_p) ? 1 : 0;
			if (paid_p && bplan[0]) {
				snprintf(plan, sizeof(plan), "%s", bplan);
			} else if (admin_p) {
				snprintf(plan, sizeof(plan), "admin");
			} else if (promo_p) {
				snprintf(plan, sizeof(plan), "promo");
			}
		}
		fb_pg_result_free(&res);
	}

	char cur_roles[FB_MAX_ROLES][FB_ID_MAX];
	size_t cur_count = 0;
	int member_rc = fb_discord_check_guild_member(host, cfg->guild_id, discord_id,
	                                              NULL, 0, NULL, 0,
	                                              cur_roles, FB_MAX_ROLES, &cur_count);
	if (member_rc <= 0) {
		if (diff_out) memset(diff_out, 0, sizeof(*diff_out));
		return member_rc == 0 ? 0 : -1;
	}

	const char *cur_ptrs[FB_MAX_ROLES];
	for (size_t i = 0; i < cur_count; i++) cur_ptrs[i] = cur_roles[i];

	fb_role_sync_diff diff;
	if (fb_discord_compute_role_diff(cfg, is_linked, is_premium, plan,
	                                 cur_ptrs, cur_count, &diff) != 0) {
		return -1;
	}

	int had_err = 0;
	for (size_t i = 0; i < diff.grant_count; i++) {
		char path[256], resp[256] = { 0 };
		snprintf(path, sizeof(path), "/guilds/%s/members/%s/roles/%s",
		         cfg->guild_id, discord_id, diff.to_grant[i]);
		if (host->discord_rest(host->host_ud, "PUT", path, "", resp, sizeof(resp)) != 0) {
			had_err = 1;
		}
	}
	for (size_t i = 0; i < diff.revoke_count; i++) {
		char path[256], resp[256] = { 0 };
		snprintf(path, sizeof(path), "/guilds/%s/members/%s/roles/%s",
		         cfg->guild_id, discord_id, diff.to_revoke[i]);
		if (host->discord_rest(host->host_ud, "DELETE", path, "", resp, sizeof(resp)) != 0) {
			had_err = 1;
		}
	}

	if (diff_out) *diff_out = diff;
	return had_err ? -1 : 0;
}

/* ---- Discord Presence artwork allowlist & Redis caching ---- */

static const char *const k_artwork_hosts[] = {
	"dzcdn.net",
	"mzstatic.com",
	"ytimg.com",
	"ggpht.com",
	"googleusercontent.com",
	"scdn.co",
	"fastly.net",
	"coverartarchive.org",
	"archive.org",
	"sndcdn.com"
};

int fb_discord_artwork_url_allowed(const char *raw_url) {
	if (!raw_url || strncmp(raw_url, "https://", 8) != 0) return 0;
	size_t len = strlen(raw_url);
	if (len > 300) return 0;

	const char *host_start = raw_url + 8;
	const char *host_end = host_start;
	while (*host_end && *host_end != '/' && *host_end != ':' && *host_end != '?' && *host_end != '#') {
		host_end++;
	}
	size_t hlen = (size_t)(host_end - host_start);
	if (hlen == 0 || hlen >= 256) return 0;

	char host[256];
	for (size_t i = 0; i < hlen; i++) {
		host[i] = (char)tolower((unsigned char)host_start[i]);
	}
	host[hlen] = '\0';

	for (size_t i = 0; i < sizeof(k_artwork_hosts) / sizeof(k_artwork_hosts[0]); i++) {
		const char *allowed = k_artwork_hosts[i];
		size_t alen = strlen(allowed);
		if (strcmp(host, allowed) == 0) return 1;
		if (hlen > alen + 1 && host[hlen - alen - 1] == '.' &&
		    strcmp(host + hlen - alen, allowed) == 0) {
			return 1;
		}
	}
	return 0;
}

static void presence_redis_key(const char *discord_user_id, char *out, size_t out_cap) {
	snprintf(out, out_cap, "fracital:discord:presence:%s", discord_user_id ? discord_user_id : "");
}

int fb_discord_presence_set_cache(const fb_host_api *host, const char *discord_user_id,
                                  const char *presence_json, uint64_t ttl_ms) {
	if (!host || !host->hw || !host->hw->redis || !host->hw->redis->ops ||
	    !host->hw->redis->ops->set || !discord_user_id || !discord_user_id[0] || !presence_json) {
		return -1;
	}
	char key[128];
	presence_redis_key(discord_user_id, key, sizeof(key));
	if (ttl_ms == 0) ttl_ms = FB_PRESENCE_TTL_MS;
	return host->hw->redis->ops->set(host->hw->redis->impl, key, presence_json, strlen(presence_json), ttl_ms);
}

int fb_discord_presence_get_cache(const fb_host_api *host, const char *discord_user_id,
                                  char *out, size_t out_cap) {
	if (out && out_cap > 0) out[0] = '\0';
	if (!host || !host->hw || !host->hw->redis || !host->hw->redis->ops ||
	    !host->hw->redis->ops->get || !discord_user_id || !discord_user_id[0] || !out || out_cap < 2) {
		return 0;
	}
	char key[128];
	presence_redis_key(discord_user_id, key, sizeof(key));
	char *val = NULL;
	size_t val_len = 0;
	if (host->hw->redis->ops->get(host->hw->redis->impl, key, &val, &val_len) != 0 || !val) {
		return 0;
	}
	size_t copy_len = val_len < out_cap - 1 ? val_len : out_cap - 1;
	memcpy(out, val, copy_len);
	out[copy_len] = '\0';
	free(val);
	return (copy_len > 0) ? 1 : 0;
}

/* ---- HTTP Handlers for /api/discord ---- */

static int handle_get_presence(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	char discord_id[FB_ID_MAX] = { 0 };
	char user_id[FB_ID_MAX] = { 0 };
	if (req->query) {
		fb_query_param(req->query, "discord_id", discord_id, sizeof(discord_id));
	}

	if (!discord_id[0]) {
		fb_account_user u;
		int auth_rc = fb_accounts_authenticate_req(st->host, req, &u, NULL);
		if (auth_rc != 1) {
			(void)fb_http_set_json(resp, 401, "{\"available\":true,\"connected\":false,\"error\":\"Not signed in\"}");
			return 1;
		}
		snprintf(user_id, sizeof(user_id), "%s", u.id);
		if (!fb_discord_find_linked_id(st->host, u.id, discord_id, sizeof(discord_id))) {
			(void)fb_http_set_json(resp, 200, "{\"available\":true,\"connected\":false,\"presence\":null}");
			return 1;
		}
	} else if (!fb_is_snowflake(discord_id)) {
		(void)fb_http_set_json(resp, 400, "{\"error\":\"Invalid discord_id\"}");
		return 1;
	}

	/* Check user opt-out in fracital_discord_presence if user_id is known. */
	if (user_id[0]) {
		const char *p[1] = { user_id };
		hw_app_pg_result pres;
		if (fb_pg_exec(st->host,
		               "SELECT show_activity FROM fracital_discord_presence WHERE user_id = $1 LIMIT 1",
		               1, p, &pres) == 0 && pres.row_count > 0 && pres.rows[0].cols[0]) {
			if (!parse_pg_bool(pres.rows[0].cols[0])) {
				fb_pg_result_free(&pres);
				(void)fb_http_set_json(resp, 200, "{\"available\":true,\"connected\":true,\"disabled\":true}");
				return 1;
			}
		}
		fb_pg_result_free(&pres);
	}

	/* 1. Fast path: live Gateway bot state when Fracital#7490 is ready. */
	if (fb_discord_bot_has_token() && strcmp(fb_discord_bot_state_str(), "ready") == 0) {
		char *pjson = malloc(16384);
		if (pjson) {
			int ok = fb_discord_bot_format_presence_json(discord_id, 1, pjson, 16384);
			if (ok) {
				size_t jcap = strlen(pjson) + 256;
				char *out = malloc(jcap);
				if (out) {
					snprintf(out, jcap,
					         "{\"available\":true,\"connected\":true,\"discordId\":\"%s\","
					         "\"inGuild\":true,\"presence\":%s}",
					         discord_id, pjson);
					(void)fb_http_add_header(resp, "X-Presence-Source: gateway");
					(void)fb_http_set_json(resp, 200, out);
					free(out);
					free(pjson);
					return 1;
				}
			}
			free(pjson);
		}
	}

	/* 2. Redis presence cache fallback. */
	char cached[4096];
	if (fb_discord_presence_get_cache(st->host, discord_id, cached, sizeof(cached))) {
		(void)fb_http_add_header(resp, "X-Cache: HIT");
		(void)fb_http_set_json(resp, 200, cached);
		return 1;
	}

	/* 3. Cache miss: check guild membership/profile via Discord REST and cache result. */
	fb_role_sync_cfg rcfg;
	fb_role_sync_cfg_from_env(st->host, &rcfg);
	char username[128] = { 0 }, avatar_url[256] = { 0 };
	int in_guild = 0;
	if (rcfg.guild_id[0] && st->host->discord_rest) {
		int mrc = fb_discord_check_guild_member(st->host, rcfg.guild_id, discord_id,
		                                        username, sizeof(username),
		                                        avatar_url, sizeof(avatar_url),
		                                        NULL, 0, NULL);
		in_guild = (mrc == 1) ? 1 : 0;
	}

	char esc_user[256], esc_avatar[512];
	fb_json_escape(username, esc_user, sizeof(esc_user));
	fb_json_escape(avatar_url, esc_avatar, sizeof(esc_avatar));

	char json[2048];
	snprintf(json, sizeof(json),
	         "{\"available\":true,\"connected\":true,\"discordId\":\"%s\",\"inGuild\":%s,"
	         "\"profile\":{\"username\":\"%s\",\"avatar\":%s%s%s},"
	         "\"presence\":{\"status\":\"offline\",\"activities\":[],\"voice\":null}}",
	         discord_id, in_guild ? "true" : "false",
	         esc_user,
	         esc_avatar[0] ? "\"" : "null", esc_avatar[0] ? esc_avatar : "", esc_avatar[0] ? "\"" : "");

	(void)fb_discord_presence_set_cache(st->host, discord_id, json, FB_PRESENCE_TTL_MS);
	(void)fb_http_add_header(resp, "X-Cache: MISS");
	(void)fb_http_set_json(resp, 200, json);
	return 1;
}

static int handle_post_presence(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user u;
	int auth_rc = fb_accounts_authenticate_req(st->host, req, &u, NULL);
	if (auth_rc != 1) {
		(void)fb_http_set_json(resp, 401, "{\"error\":\"Not signed in\"}");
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

	char discord_id[FB_ID_MAX] = { 0 };
	if (!fb_discord_find_linked_id(st->host, u.id, discord_id, sizeof(discord_id))) {
		free(body);
		(void)fb_http_set_json(resp, 409, "{\"ok\":false,\"connected\":false}");
		return 1;
	}

	char status[32] = { 0 }, title[160] = { 0 }, artist[160] = { 0 }, artwork[384] = { 0 };
	fb_json_get_string(body, "status", status, sizeof(status));
	fb_json_get_string(body, "title", title, sizeof(title));
	fb_json_get_string(body, "artist", artist, sizeof(artist));
	fb_json_get_string(body, "artwork", artwork, sizeof(artwork));
	free(body);

	if (!status[0]) snprintf(status, sizeof(status), "online");
	if (artwork[0] && !fb_discord_artwork_url_allowed(artwork)) {
		artwork[0] = '\0';
	}

	char esc_status[64], esc_title[320], esc_artist[320], esc_art[768];
	fb_json_escape(status, esc_status, sizeof(esc_status));
	fb_json_escape(title, esc_title, sizeof(esc_title));
	fb_json_escape(artist, esc_artist, sizeof(esc_artist));
	fb_json_escape(artwork, esc_art, sizeof(esc_art));

	char cached_json[2048];
	if (title[0]) {
		snprintf(cached_json, sizeof(cached_json),
		         "{\"available\":true,\"connected\":true,\"discordId\":\"%s\","
		         "\"presence\":{\"status\":\"%s\",\"activities\":[{\"type\":2,\"name\":\"Fracital\","
		         "\"details\":\"%s\",\"state\":\"%s\",\"image\":%s%s%s}],\"voice\":null}}",
		         discord_id, esc_status, esc_title, esc_artist,
		         esc_art[0] ? "\"" : "null", esc_art[0] ? esc_art : "", esc_art[0] ? "\"" : "");
	} else {
		snprintf(cached_json, sizeof(cached_json),
		         "{\"available\":true,\"connected\":true,\"discordId\":\"%s\","
		         "\"presence\":{\"status\":\"%s\",\"activities\":[],\"voice\":null}}",
		         discord_id, esc_status);
	}

	(void)fb_discord_presence_set_cache(st->host, discord_id, cached_json, FB_PRESENCE_TTL_MS);
	(void)fb_http_set_json(resp, 200, "{\"ok\":true}");
	return 1;
}

static int handle_sync_roles(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	fb_account_user u;
	int auth_rc = fb_accounts_authenticate_req(st->host, req, &u, NULL);
	if (auth_rc != 1) {
		(void)fb_http_set_json(resp, 401, "{\"error\":\"Not signed in\"}");
		return 1;
	}

	fb_role_sync_cfg rcfg;
	fb_role_sync_cfg_from_env(st->host, &rcfg);
	if (!rcfg.guild_id[0]) {
		(void)fb_http_set_json(resp, 503, "{\"error\":\"Discord guild is not configured\"}");
		return 1;
	}

	fb_role_sync_diff diff;
	memset(&diff, 0, sizeof(diff));
	if (fb_discord_sync_user_roles(st->host, &rcfg, u.id, NULL, &diff) != 0) {
		(void)fb_http_set_json(resp, 502, "{\"error\":\"Role sync failed\"}");
		return 1;
	}

	char out[256];
	snprintf(out, sizeof(out), "{\"ok\":true,\"granted\":%zu,\"revoked\":%zu}",
	         diff.grant_count, diff.revoke_count);
	(void)fb_http_set_json(resp, 200, out);
	return 1;
}

int fb_discord_on_http(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	if (!st || !req || !req->path || !resp) return 0;
	if (strncmp(req->path, "/api/discord/", 13) != 0 && strcmp(req->path, "/api/discord") != 0) {
		return 0;
	}

	const char *method = req->method ? req->method : "GET";
	const char *path = req->path;

	if (strcasecmp(method, "GET") == 0 && strcmp(path, "/api/discord/presence") == 0) {
		return handle_get_presence(st, req, resp);
	}
	if (strcasecmp(method, "POST") == 0 && strcmp(path, "/api/discord/presence") == 0) {
		return handle_post_presence(st, req, resp);
	}
	if (strcasecmp(method, "POST") == 0 && strcmp(path, "/api/discord/sync-roles") == 0) {
		return handle_sync_roles(st, req, resp);
	}

	(void)fb_http_set_json(resp, 404, "{\"error\":\"Unknown Discord endpoint\"}");
	return 1;
}

/* ---- /account slash command (link, sync, status) ---- */

int fb_account_on_command(fb_mod_state *st, const fb_interaction *ix, fb_reply *reply) {
	if (!st || !ix || !reply) return -1;
	const char *sub = ix->subcommand ? ix->subcommand : "status";

	if (strcmp(sub, "link") == 0) {
		const char *base = getenv("BETTER_AUTH_URL");
		if (!base || !base[0]) base = "https://fracit.al";
		reply->ephemeral = 1;
		snprintf(reply->content, sizeof(reply->content),
		         "Link your Fracital account here: %s/api/auth/oauth/discord/start?mode=link", base);
		return 1;
	}

	if (!ix->user_id || !fb_is_snowflake(ix->user_id)) {
		fb_reply_ephemeral(reply, "Could not identify your Discord user ID.");
		return 1;
	}

	/* Find Fracital user linked to this Discord ID. */
	const char *p[1] = { ix->user_id };
	hw_app_pg_result res;
	char user_id[FB_ID_MAX] = { 0 };
	if (fb_pg_exec(st->host,
	               "SELECT \"userId\" FROM \"account\" WHERE \"providerId\" = 'discord' AND \"accountId\" = $1 LIMIT 1",
	               1, p, &res) == 0 && res.row_count > 0 && res.rows[0].cols[0]) {
		snprintf(user_id, sizeof(user_id), "%s", res.rows[0].cols[0]);
	}
	fb_pg_result_free(&res);

	if (!user_id[0]) {
		fb_reply_ephemeral(reply, "No Fracital account is linked to your Discord yet. Run /account link first.");
		return 1;
	}

	if (strcmp(sub, "status") == 0) {
		reply->ephemeral = 1;
		snprintf(reply->content, sizeof(reply->content),
		         "Your Discord account is linked to Fracital account `%s`.", user_id);
		return 1;
	}

	if (strcmp(sub, "sync") == 0) {
		fb_role_sync_cfg rcfg;
		fb_role_sync_cfg_from_env(st->host, &rcfg);
		if (ix->guild_id && ix->guild_id[0] && !rcfg.guild_id[0]) {
			snprintf(rcfg.guild_id, sizeof(rcfg.guild_id), "%s", ix->guild_id);
		}
		if (!rcfg.guild_id[0]) {
			fb_reply_ephemeral(reply, "Role sync is not configured for this server.");
			return 1;
		}
		fb_role_sync_diff diff;
		memset(&diff, 0, sizeof(diff));
		if (fb_discord_sync_user_roles(st->host, &rcfg, user_id, ix->user_id, &diff) != 0) {
			fb_reply_ephemeral(reply, "Role sync encountered an error talking to Discord.");
			return 1;
		}
		reply->ephemeral = 1;
		snprintf(reply->content, sizeof(reply->content),
		         "Roles synced for your linked Fracital account: granted %zu, revoked %zu.",
		         diff.grant_count, diff.revoke_count);
		return 1;
	}

	fb_reply_ephemeral(reply, "Unknown /account subcommand.");
	return 1;
}

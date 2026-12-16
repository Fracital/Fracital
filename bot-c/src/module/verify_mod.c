/*
 * verify_mod.c - /verify, /manverify, /panel, /mod (kick, ban, timeout, purge,
 * audit), HTTP /discord/verify OAuth2 + Turnstile callback, and in-process
 * allow_domain TLS approval sharing Postgres & Redis directly with holyWisp.
 */
#define _POSIX_C_SOURCE 200809L

#include "module_internal.h"

#include <arpa/inet.h>
#include <ctype.h>
#include <netdb.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <time.h>

#define FB_COLOR_BRAND 0x5865F2

static int pg_exec(const fb_host_api *host, const char *sql, int nparams,
                   const char *const *params, hw_app_pg_result *out) {
	return fb_pg_exec(host, sql, nparams, params, out);
}

/* ---- Verification Postgres helpers ---- */

static int verify_check_ip(const fb_host_api *host, const char *ip, char *existing_user_out, size_t out_cap) {
	if (existing_user_out && out_cap > 0) existing_user_out[0] = '\0';
	if (!ip || !ip[0]) return 0;
	const char *p[1] = { ip };
	hw_app_pg_result res;
	int rc = pg_exec(host,
	                 "SELECT discord_id FROM discord_verification WHERE ip = $1 LIMIT 1",
	                 1, p, &res);
	if (rc != 0) {
		fb_pg_result_free(&res);
		return 0;
	}
	int found = 0;
	if (res.row_count > 0 && res.rows[0].col_count > 0 && res.rows[0].cols[0]) {
		if (existing_user_out && out_cap > 0) {
			snprintf(existing_user_out, out_cap, "%s", res.rows[0].cols[0]);
		}
		found = 1;
	}
	fb_pg_result_free(&res);
	return found;
}

static int verify_save_record(const fb_host_api *host, const char *user_id, const char *ip) {
	if (!user_id || !user_id[0] || !ip || !ip[0]) return -1;
	const char *p[2] = { user_id, ip };
	hw_app_pg_result res;
	int rc = pg_exec(host,
	                 "INSERT INTO discord_verification (discord_id, ip, verified_at) "
	                 "VALUES ($1, $2, NOW()) "
	                 "ON CONFLICT (discord_id) DO UPDATE SET ip = EXCLUDED.ip, verified_at = NOW()",
	                 2, p, &res);
	fb_pg_result_free(&res);
	return rc;
}

static int grant_verified_role(const fb_host_api *host, const fb_brand_cfg *brand, const char *user_id) {
	if (!host || !host->discord_rest || !brand || !brand->guild_id || !brand->verified_role_id ||
	    !brand->verified_role_id[0] || !user_id || !user_id[0]) {
		return -1;
	}
	char path[256], resp_buf[256];
	snprintf(path, sizeof(path), "/guilds/%s/members/%s/roles/%s",
	         brand->guild_id, user_id, brand->verified_role_id);
	return host->discord_rest(host->host_ud, "PUT", path, "", resp_buf, sizeof(resp_buf));
}

static void build_verify_url(const char *state, char *out, size_t out_cap) {
	const char *base = getenv("FRACITAL_VERIFY_BASE_URL");
	if (!base || !base[0]) base = "https://fracit.al/discord/verify";
	snprintf(out, out_cap, "%s?state=%s", base, state ? state : "");
}

/* ---- /verify, /manverify, /panel ---- */

int fb_verify_on_command(fb_mod_state *st, const fb_interaction *ix, fb_reply *reply) {
	const fb_brand_cfg *brand = fb_find_brand_by_guild(st->host, ix->guild_id);
	if (!brand) {
		fb_reply_ephemeral(reply, "Verification is not set up for this server.");
		return 1;
	}
	if (!ix->is_staff) {
		fb_reply_ephemeral(reply, "Staff permissions are required to run /verify.");
		return 1;
	}
	const char *target_user = fb_opt_str(ix, "user");
	if (!target_user || !fb_is_snowflake(target_user)) {
		fb_reply_ephemeral(reply, "Pick a valid member to verify.");
		return 1;
	}

	char state_tok[36];
	fb_random_hex(st, state_tok, 16);
	uint64_t now = fb_now_ms(st->host);

	pthread_mutex_lock(&st->mu);
	size_t slot = 0;
	for (size_t i = 0; i < FB_MAX_VERIFY_STATES; i++) {
		if (!st->verifies[i].active || now - st->verifies[i].created_ms > FB_VERIFY_TTL_MS) {
			slot = i;
			break;
		}
		if (st->verifies[i].created_ms < st->verifies[slot].created_ms) slot = i;
	}
	st->verifies[slot].active = 1;
	snprintf(st->verifies[slot].state, sizeof(st->verifies[slot].state), "%s", state_tok);
	snprintf(st->verifies[slot].guild_id, sizeof(st->verifies[slot].guild_id), "%s", brand->guild_id);
	snprintf(st->verifies[slot].target_user_id, sizeof(st->verifies[slot].target_user_id), "%s", target_user);
	snprintf(st->verifies[slot].staff_user_id, sizeof(st->verifies[slot].staff_user_id), "%s",
	         ix->user_id ? ix->user_id : "");
	snprintf(st->verifies[slot].brand_key, sizeof(st->verifies[slot].brand_key), "%s", brand->key);
	st->verifies[slot].created_ms = now;
	pthread_mutex_unlock(&st->mu);

	char url[256], desc[256], esc_desc[512], esc_url[512];
	build_verify_url(state_tok, url, sizeof(url));
	snprintf(desc, sizeof(desc),
	         "Send the following link to <@%s> - it captures their IP for the anti-alt check.",
	         target_user);
	fb_json_escape(desc, esc_desc, sizeof(esc_desc));
	fb_json_escape(url, esc_url, sizeof(esc_url));

	reply->ephemeral = 0;
	snprintf(reply->embeds_json, sizeof(reply->embeds_json),
	         "[{\"title\":\"Manual Verification\",\"description\":\"%s\",\"color\":%d}]",
	         esc_desc, FB_COLOR_BRAND);
	snprintf(reply->components_json, sizeof(reply->components_json),
	         "[{\"type\":1,\"components\":[{\"type\":2,\"style\":5,\"label\":\"Verify now!\",\"url\":\"%s\"}]}]",
	         esc_url);
	return 1;
}

int fb_manverify_on_command(fb_mod_state *st, const fb_interaction *ix, fb_reply *reply) {
	const fb_brand_cfg *brand = fb_find_brand_by_guild(st->host, ix->guild_id);
	if (!brand) {
		fb_reply_ephemeral(reply, "Verification is not set up for this server.");
		return 1;
	}
	if (!ix->is_staff) {
		fb_reply_ephemeral(reply, "Staff permissions are required to run /manverify.");
		return 1;
	}
	const char *target_user = fb_opt_str(ix, "user");
	const char *ip = fb_opt_str(ix, "ip");
	if (!target_user || !fb_is_snowflake(target_user) || !ip || !ip[0]) {
		fb_reply_ephemeral(reply, "Provide both a valid user and IP address.");
		return 1;
	}
	struct in_addr v4;
	struct in6_addr v6;
	if (inet_pton(AF_INET, ip, &v4) != 1 && inet_pton(AF_INET6, ip, &v6) != 1) {
		fb_reply_ephemeral(reply, "That is not a valid IPv4 or IPv6 address.");
		return 1;
	}

	char existing[FB_ID_MAX] = { 0 };
	if (verify_check_ip(st->host, ip, existing, sizeof(existing)) && strcmp(existing, target_user) != 0) {
		reply->ephemeral = 1;
		snprintf(reply->content, sizeof(reply->content),
		         "<@%s>'s IP is already verified as <@%s>.", target_user, existing);
		return 1;
	}

	if (verify_save_record(st->host, target_user, ip) != 0) {
		fb_reply_ephemeral(reply, "Database error saving verification record.");
		return 1;
	}
	(void)grant_verified_role(st->host, brand, target_user);
	fb_send_webhook_fmt(st->host, brand,
	                    "<@!%s> was manually verified by <@!%s> in %s.",
	                    target_user, ix->user_id ? ix->user_id : "", brand->name);

	char desc[256], esc_desc[512];
	snprintf(desc, sizeof(desc), "<@%s> has been verified and granted the verified role.", target_user);
	fb_json_escape(desc, esc_desc, sizeof(esc_desc));
	reply->ephemeral = 0;
	snprintf(reply->embeds_json, sizeof(reply->embeds_json),
	         "[{\"title\":\"Manually verified.\",\"description\":\"%s\",\"color\":%d}]",
	         esc_desc, FB_COLOR_BRAND);
	return 1;
}

int fb_panel_on_command(fb_mod_state *st, const fb_interaction *ix, fb_reply *reply) {
	const fb_brand_cfg *brand = fb_find_brand_by_guild(st->host, ix->guild_id);
	if (!brand) {
		fb_reply_ephemeral(reply, "Verification is not set up for this server.");
		return 1;
	}
	if (!ix->is_staff) {
		fb_reply_ephemeral(reply, "Manage Server permission is required to post a verification panel.");
		return 1;
	}

	char state[96], url[256], esc_url[512];
	snprintf(state, sizeof(state), "panel:%s", brand->guild_id);
	build_verify_url(state, url, sizeof(url));
	fb_json_escape(url, esc_url, sizeof(esc_url));

	reply->ephemeral = 0;
	snprintf(reply->embeds_json, sizeof(reply->embeds_json),
	         "[{\"title\":\"Verify with this server\","
	         "\"description\":\"In order to gain access to this server, we require verification in order to prevent alting.\","
	         "\"color\":%d}]",
	         FB_COLOR_BRAND);
	snprintf(reply->components_json, sizeof(reply->components_json),
	         "[{\"type\":1,\"components\":[{\"type\":2,\"style\":5,\"label\":\"Verify now!\",\"url\":\"%s\"}]}]",
	         esc_url);
	return 1;
}

/* ---- /mod (kick, ban, timeout, purge, audit) via host->discord_rest ---- */

int fb_mod_on_command(fb_mod_state *st, const fb_interaction *ix, fb_reply *reply) {
	const fb_brand_cfg *brand = fb_find_brand_by_guild(st->host, ix->guild_id);
	if (!ix->is_staff) {
		fb_reply_ephemeral(reply, "Staff permissions are required for /mod commands.");
		return 1;
	}
	if (!st->host->discord_rest || !ix->guild_id || !ix->guild_id[0]) {
		fb_reply_ephemeral(reply, "Discord REST client is unavailable.");
		return 1;
	}

	const char *sub = ix->subcommand ? ix->subcommand : "";
	const char *target = fb_opt_str(ix, "user");
	const char *reason = fb_opt_str(ix, "reason");
	if (!reason || !reason[0]) reason = "No reason provided";

	if (strcmp(sub, "kick") == 0) {
		if (!target || !fb_is_snowflake(target)) {
			fb_reply_ephemeral(reply, "Pick a valid member to kick.");
			return 1;
		}
		char path[160], resp[512];
		snprintf(path, sizeof(path), "/guilds/%s/members/%s", ix->guild_id, target);
		if (st->host->discord_rest(st->host->host_ud, "DELETE", path, "", resp, sizeof(resp)) != 0) {
			fb_reply_ephemeral(reply, "Failed to kick member (check role hierarchy and permissions).");
			return 1;
		}
		fb_send_webhook_fmt(st->host, brand, "Moderation: <@%s> kicked <@%s>: %s",
		                    ix->user_id, target, reason);
		reply->ephemeral = 1;
		snprintf(reply->content, sizeof(reply->content), "Kicked <@%s>. Reason: %s", target, reason);
		return 1;
	}

	if (strcmp(sub, "ban") == 0) {
		if (!target || !fb_is_snowflake(target)) {
			fb_reply_ephemeral(reply, "Pick a valid member to ban.");
			return 1;
		}
		int64_t del_secs = fb_opt_int(ix, "delete_seconds", 0);
		if (del_secs < 0) del_secs = 0;
		if (del_secs > 604800) del_secs = 604800;
		char path[160], body[256], resp[512];
		snprintf(path, sizeof(path), "/guilds/%s/bans/%s", ix->guild_id, target);
		snprintf(body, sizeof(body), "{\"delete_message_seconds\":%lld}", (long long)del_secs);
		if (st->host->discord_rest(st->host->host_ud, "PUT", path, body, resp, sizeof(resp)) != 0) {
			fb_reply_ephemeral(reply, "Failed to ban member (check role hierarchy and permissions).");
			return 1;
		}
		fb_send_webhook_fmt(st->host, brand, "Moderation: <@%s> banned <@%s>: %s",
		                    ix->user_id, target, reason);
		reply->ephemeral = 1;
		snprintf(reply->content, sizeof(reply->content), "Banned <@%s>. Reason: %s", target, reason);
		return 1;
	}

	if (strcmp(sub, "timeout") == 0) {
		if (!target || !fb_is_snowflake(target)) {
			fb_reply_ephemeral(reply, "Pick a valid member to timeout.");
			return 1;
		}
		int64_t minutes = fb_opt_int(ix, "minutes", 10);
		if (minutes < 0) minutes = 0;
		if (minutes > 40320) minutes = 40320; /* 28 days max */

		char path[160], body[256], resp[512];
		snprintf(path, sizeof(path), "/guilds/%s/members/%s", ix->guild_id, target);
		if (minutes == 0) {
			snprintf(body, sizeof(body), "{\"communication_disabled_until\":null}");
		} else {
			time_t until = (time_t)(fb_wall_sec(st->host) + minutes * 60LL);
			struct tm gmt;
			gmtime_r(&until, &gmt);
			char iso[40];
			strftime(iso, sizeof(iso), "%Y-%m-%dT%H:%M:%SZ", &gmt);
			snprintf(body, sizeof(body), "{\"communication_disabled_until\":\"%s\"}", iso);
		}
		if (st->host->discord_rest(st->host->host_ud, "PATCH", path, body, resp, sizeof(resp)) != 0) {
			fb_reply_ephemeral(reply, "Failed to update member timeout.");
			return 1;
		}
		fb_send_webhook_fmt(st->host, brand, "Moderation: <@%s> set timeout on <@%s> (%lld min): %s",
		                    ix->user_id, target, (long long)minutes, reason);
		reply->ephemeral = 1;
		if (minutes == 0) {
			snprintf(reply->content, sizeof(reply->content), "Cleared timeout for <@%s>.", target);
		} else {
			snprintf(reply->content, sizeof(reply->content),
			         "Timed out <@%s> for %lld minute(s). Reason: %s",
			         target, (long long)minutes, reason);
		}
		return 1;
	}

	if (strcmp(sub, "purge") == 0) {
		int64_t count = fb_opt_int(ix, "count", 10);
		if (count < 2) count = 2;
		if (count > 100) count = 100;
		if (!ix->channel_id || !ix->channel_id[0]) {
			fb_reply_ephemeral(reply, "Channel ID unavailable.");
			return 1;
		}
		char path[160];
		snprintf(path, sizeof(path), "/channels/%s/messages?limit=%lld", ix->channel_id, (long long)count);
		char *msgs = calloc(1, 65536);
		if (!msgs) {
			fb_reply_ephemeral(reply, "Out of memory.");
			return 1;
		}
		if (st->host->discord_rest(st->host->host_ud, "GET", path, "", msgs, 65536) != 0) {
			free(msgs);
			fb_reply_ephemeral(reply, "Failed to fetch channel messages for purge.");
			return 1;
		}

		/* Extract message IDs ("id":"<snowflake>") for bulk-delete. */
		char *body = calloc(1, 4096);
		if (!body) {
			free(msgs);
			fb_reply_ephemeral(reply, "Out of memory.");
			return 1;
		}
		size_t bpos = (size_t)snprintf(body, 4096, "{\"messages\":[");
		size_t id_cnt = 0;
		const char *p = msgs;
		while ((p = strstr(p, "\"id\":\"")) != NULL && id_cnt < (size_t)count) {
			p += 6;
			const char *end = strchr(p, '"');
			if (!end) break;
			size_t len = (size_t)(end - p);
			if (len >= 17 && len <= 20) {
				char id[24];
				memcpy(id, p, len);
				id[len] = '\0';
				if (fb_is_snowflake(id) && bpos + 32 < 4096) {
					bpos += (size_t)snprintf(body + bpos, 4096 - bpos, "%s\"%s\"", id_cnt ? "," : "", id);
					id_cnt++;
				}
			}
			p = end + 1;
		}
		snprintf(body + bpos, 4096 - bpos, "]}");
		free(msgs);

		if (id_cnt < 2) {
			free(body);
			fb_reply_ephemeral(reply, "Found fewer than 2 messages to bulk-delete.");
			return 1;
		}
		char del_path[160], resp[512];
		snprintf(del_path, sizeof(del_path), "/channels/%s/messages/bulk-delete", ix->channel_id);
		int rc = st->host->discord_rest(st->host->host_ud, "POST", del_path, body, resp, sizeof(resp));
		free(body);
		if (rc != 0) {
			fb_reply_ephemeral(reply, "Bulk-delete failed (messages older than 14 days cannot be bulk-deleted).");
			return 1;
		}
		fb_send_webhook_fmt(st->host, brand, "Moderation: <@%s> purged %zu messages in <#%s>.",
		                    ix->user_id, id_cnt, ix->channel_id);
		reply->ephemeral = 1;
		snprintf(reply->content, sizeof(reply->content), "Purged %zu messages.", id_cnt);
		return 1;
	}

	if (strcmp(sub, "audit") == 0) {
		int64_t limit = fb_opt_int(ix, "limit", 10);
		if (limit < 1) limit = 1;
		if (limit > 25) limit = 25;
		char path[160], resp[4096];
		snprintf(path, sizeof(path), "/guilds/%s/audit-logs?limit=%lld", ix->guild_id, (long long)limit);
		if (st->host->discord_rest(st->host->host_ud, "GET", path, "", resp, sizeof(resp)) != 0) {
			fb_reply_ephemeral(reply, "Failed to fetch guild audit logs.");
			return 1;
		}
		reply->ephemeral = 1;
		snprintf(reply->content, sizeof(reply->content),
		         "Fetched latest %lld audit log entries (%zu bytes from Discord).",
		         (long long)limit, strlen(resp));
		return 1;
	}

	fb_reply_ephemeral(reply, "Unknown /mod subcommand.");
	return 1;
}

/* ---- HTTP /discord/verify OAuth2 + Turnstile callback ---- */

static int query_param(const char *qs, const char *key, char *out, size_t out_cap) {
	if (!qs || !key || !out || out_cap == 0) return 0;
	out[0] = '\0';
	size_t klen = strlen(key);
	const char *p = qs;
	while (*p) {
		if (strncmp(p, key, klen) == 0 && p[klen] == '=') {
			p += klen + 1;
			size_t n = 0;
			while (*p && *p != '&' && n + 1 < out_cap) {
				if (*p == '%' && isxdigit((unsigned char)p[1]) && isxdigit((unsigned char)p[2])) {
					char hex[3] = { p[1], p[2], '\0' };
					out[n++] = (char)strtol(hex, NULL, 16);
					p += 3;
				} else if (*p == '+') {
					out[n++] = ' ';
					p++;
				} else {
					out[n++] = *p++;
				}
			}
			out[n] = '\0';
			return 1;
		}
		const char *amp = strchr(p, '&');
		if (!amp) break;
		p = amp + 1;
	}
	return 0;
}

int fb_verify_on_http(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	if (!req || !req->path) return 0;
	if (strcmp(req->path, "/discord/verify") != 0 &&
	    strncmp(req->path, "/discord/verify/", 16) != 0) {
		return 0;
	}

	char state[128] = { 0 };
	char code[128] = { 0 };
	char turnstile[512] = { 0 };
	char error_param[64] = { 0 };

	if (req->query && req->query[0]) {
		query_param(req->query, "state", state, sizeof(state));
		query_param(req->query, "code", code, sizeof(code));
		query_param(req->query, "error", error_param, sizeof(error_param));
		query_param(req->query, "cf-turnstile-response", turnstile, sizeof(turnstile));
	}
	if (req->body && req->body_len > 0) {
		char *body_str = malloc(req->body_len + 1);
		if (body_str) {
			memcpy(body_str, req->body, req->body_len);
			body_str[req->body_len] = '\0';
			if (!state[0]) query_param(body_str, "state", state, sizeof(state));
			if (!code[0]) query_param(body_str, "code", code, sizeof(code));
			if (!turnstile[0]) query_param(body_str, "cf-turnstile-response", turnstile, sizeof(turnstile));
			free(body_str);
		}
	}

	if (error_param[0]) {
		(void)fb_http_set_html(resp, 400,
		                       "<!doctype html><html><body><h2>Verification cancelled</h2>"
		                       "<p>Discord OAuth2 was cancelled or returned an error. Close this tab and try again.</p>"
		                       "</body></html>");
		return 1;
	}

	if (!state[0]) {
		(void)fb_http_set_json(resp, 400, "{\"ok\":false,\"error\":\"missing_state\"}\n");
		return 1;
	}

	const char *client_ip = (req->client_ip && req->client_ip[0]) ? req->client_ip : "0.0.0.0";

	/* If GET without Turnstile token and without OAuth code, serve Turnstile challenge form. */
	if (req->method && strcasecmp(req->method, "GET") == 0 && !code[0] && !turnstile[0]) {
		const char *site_key = getenv("TURNSTILE_SITE_KEY");
		if (!site_key) site_key = "";
		char esc_state[256];
		fb_json_escape(state, esc_state, sizeof(esc_state));
		char html[2048];
		snprintf(html, sizeof(html),
		         "<!doctype html><html><head><meta charset=\"utf-8\"><title>Server Verification</title>"
		         "<script src=\"https://challenges.cloudflare.com/turnstile/v0/api.js\" async defer></script></head>"
		         "<body style=\"font-family:sans-serif;max-width:480px;margin:48px auto;padding:16px;\">"
		         "<h2>Complete Verification</h2>"
		         "<form method=\"POST\" action=\"/discord/verify\">"
		         "<input type=\"hidden\" name=\"state\" value=\"%s\"/>"
		         "<div class=\"cf-turnstile\" data-sitekey=\"%s\"></div>"
		         "<button type=\"submit\" style=\"margin-top:16px;padding:10px 20px;\">Verify</button>"
		         "</form></body></html>",
		         esc_state, site_key);
		(void)fb_http_set_html(resp, 200, html);
		return 1;
	}

	/* Match state against panel:<guild_id> or pending /verify token. */
	const fb_brand_cfg *brand = NULL;
	char target_user[FB_ID_MAX] = { 0 };
	int matched_pending = 0;

	if (strncmp(state, "panel:", 6) == 0) {
		brand = fb_find_brand_by_guild(st->host, state + 6);
	} else {
		uint64_t now = fb_now_ms(st->host);
		pthread_mutex_lock(&st->mu);
		for (size_t i = 0; i < FB_MAX_VERIFY_STATES; i++) {
			if (st->verifies[i].active && strcmp(st->verifies[i].state, state) == 0) {
				if (now - st->verifies[i].created_ms <= FB_VERIFY_TTL_MS) {
					brand = fb_find_brand_by_guild(st->host, st->verifies[i].guild_id);
					snprintf(target_user, sizeof(target_user), "%s", st->verifies[i].target_user_id);
					matched_pending = 1;
				}
				st->verifies[i].active = 0;
				break;
			}
		}
		pthread_mutex_unlock(&st->mu);
	}

	if (!brand) {
		(void)fb_http_set_html(resp, 400,
		                       "<!doctype html><html><body><h2>Verification expired</h2>"
		                       "<p>This verification link is invalid or has expired. Run /verify or click the panel again.</p>"
		                       "</body></html>");
		return 1;
	}

	/* Anti-alt IP check and role grant when user ID is known. */
	char existing_id[FB_ID_MAX] = { 0 };
	if (verify_check_ip(st->host, client_ip, existing_id, sizeof(existing_id))) {
		if (target_user[0] && strcmp(existing_id, target_user) != 0) {
			fb_send_webhook_fmt(st->host, brand,
			                    "Verification blocked (%s): <@%s> matched already-verified IP of <@%s>.",
			                    brand->name, target_user, existing_id);
			(void)fb_http_set_html(resp, 403,
			                       "<!doctype html><html><body><h2>Verification blocked</h2>"
			                       "<p>Your network is already associated with another verified account.</p>"
			                       "</body></html>");
			return 1;
		}
	}

	if (matched_pending && target_user[0]) {
		(void)verify_save_record(st->host, target_user, client_ip);
		(void)grant_verified_role(st->host, brand, target_user);
		fb_send_webhook_fmt(st->host, brand,
		                    "Verification (%s): <@%s> completed verification.", brand->name, target_user);
	}

	(void)fb_http_set_html(resp, 200,
	                       "<!doctype html><html><body style=\"font-family:sans-serif;max-width:480px;margin:48px auto;\">"
	                       "<h2>Verified</h2><p>Your verification is complete. You can close this tab and return to Discord.</p>"
	                       "</body></html>");
	return 1;
}

/* ---- In-process allow_domain TLS approval (shares holyWisp Redis + Postgres) ---- */

static int allow_cache_get(fb_mod_state *st, const char *domain, int *decision_out) {
	uint64_t now = fb_now_ms(st->host);
	int hit = 0;
	pthread_mutex_lock(&st->mu);
	for (size_t i = 0; i < FB_ALLOW_CACHE_SLOTS; i++) {
		if (st->allow_cache[i].active && strcmp(st->allow_cache[i].domain, domain) == 0) {
			if (now < st->allow_cache[i].expires_ms) {
				*decision_out = st->allow_cache[i].decision;
				hit = 1;
			} else {
				st->allow_cache[i].active = 0;
			}
			break;
		}
	}
	pthread_mutex_unlock(&st->mu);
	return hit;
}

static void allow_cache_put(fb_mod_state *st, const char *domain, int decision) {
	uint64_t now = fb_now_ms(st->host);
	uint64_t ttl = decision ? FB_ALLOW_POS_TTL_MS : FB_ALLOW_NEG_TTL_MS;
	pthread_mutex_lock(&st->mu);
	size_t slot = 0;
	for (size_t i = 0; i < FB_ALLOW_CACHE_SLOTS; i++) {
		if (st->allow_cache[i].active && strcmp(st->allow_cache[i].domain, domain) == 0) {
			slot = i;
			break;
		}
		if (!st->allow_cache[i].active || now >= st->allow_cache[i].expires_ms) {
			slot = i;
			break;
		}
		if (st->allow_cache[i].expires_ms < st->allow_cache[slot].expires_ms) slot = i;
	}
	st->allow_cache[slot].active = 1;
	snprintf(st->allow_cache[slot].domain, sizeof(st->allow_cache[slot].domain), "%s", domain);
	st->allow_cache[slot].decision = decision ? 1 : 0;
	st->allow_cache[slot].expires_ms = now + ttl;
	pthread_mutex_unlock(&st->mu);
}

static int check_edge_dns(const fb_host_api *host, const char *domain) {
	if (!host || !host->edge_ips || host->edge_ip_count == 0) return 0;
	struct addrinfo hints;
	memset(&hints, 0, sizeof(hints));
	hints.ai_family = AF_UNSPEC;
	hints.ai_socktype = SOCK_STREAM;
	struct addrinfo *res = NULL;
	if (getaddrinfo(domain, NULL, &hints, &res) != 0 || !res) return 0;
	int matched = 0;
	for (struct addrinfo *p = res; p && !matched; p = p->ai_next) {
		char ipbuf[INET6_ADDRSTRLEN];
		const void *addr = NULL;
		if (p->ai_family == AF_INET) addr = &((struct sockaddr_in *)p->ai_addr)->sin_addr;
		else if (p->ai_family == AF_INET6) addr = &((struct sockaddr_in6 *)p->ai_addr)->sin6_addr;
		if (!addr || !inet_ntop(p->ai_family, addr, ipbuf, sizeof(ipbuf))) continue;
		for (size_t i = 0; i < host->edge_ip_count; i++) {
			if (host->edge_ips[i] && strcmp(host->edge_ips[i], ipbuf) == 0) {
				matched = 1;
				break;
			}
		}
	}
	freeaddrinfo(res);
	return matched;
}

int fb_verify_allow_domain(fb_mod_state *st, const char *domain) {
	if (!st || !st->host || !domain || !domain[0]) return 0;

	char norm[FB_DOMAIN_MAX];
	if (fb_normalize_domain(domain, norm, sizeof(norm)) != 0) return 0;

	int cached = 0;
	if (allow_cache_get(st, norm, &cached)) return cached;

	/* 1. Fast path: shared holyWisp Redis linkroute:v1 HMGET across domain suffixes. */
	if (st->host->hw && st->host->hw->redis && st->host->hw->redis->ops &&
	    st->host->hw->redis->ops->hmget) {
		char sufs[FB_DOMAIN_MAX_LABELS][FB_DOMAIN_MAX];
		size_t ns = fb_domain_suffixes(norm, sufs, FB_DOMAIN_MAX_LABELS);
		const char *fields[FB_DOMAIN_MAX_LABELS];
		char *vals[FB_DOMAIN_MAX_LABELS];
		size_t lens[FB_DOMAIN_MAX_LABELS];
		memset(vals, 0, sizeof(vals));
		memset(lens, 0, sizeof(lens));
		for (size_t i = 0; i < ns; i++) fields[i] = sufs[i];

		if (st->host->hw->redis->ops->hmget(st->host->hw->redis->impl, FB_ROUTE_KEY,
		                                    fields, ns, vals, lens) == 0) {
			int found = 0;
			for (size_t i = 0; i < ns; i++) {
				if (vals[i]) {
					if (!found && fb_parse_site_alias(vals[i]) != FB_SITE_NONE) found = 1;
					free(vals[i]);
				}
			}
			if (found) {
				allow_cache_put(st, norm, 1);
				return 1;
			}
		}
	}

	/* 2. Authoritative path: shared holyWisp Postgres link_route table. */
	fb_link_route route;
	int pg_found = fb_match_route(st->host, norm, &route);
	if (pg_found > 0) {
		allow_cache_put(st, norm, 1);
		return 1;
	}

	/* 3. Edge DNS check for directly pointed BYOD hosts. */
	if (check_edge_dns(st->host, norm)) {
		allow_cache_put(st, norm, 1);
		return 1;
	}

	allow_cache_put(st, norm, 0);
	return 0;
}

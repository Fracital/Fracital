/*
 * test_discord_bot.c - Unit and integration tests for Fracital's Discord
 * Gateway v10 bot state machine, presence/activity/voice formatting,
 * /api/me/discord/activity(+/settings), /api/profiles/<handle> discord field,
 * /api/discord/presence, and brand-aware role sync selection.
 */
#define _POSIX_C_SOURCE 200809L

#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "fracital_accounts.h"
#include "fracital_bot_abi.h"
#include "module_internal.h"

const fb_feature_module *fracital_bot_feature_v1(void);

typedef struct mock_dc_env {
	uint64_t now_ms;
	int64_t wall_sec;

	char user_id[64];
	char user_name[64];
	char user_email[128];
	char user_username[64];
	char session_token[96];

	char linked_discord_id[64];
	int has_presence_row;
	int show_activity;
	char hidden_json[128];
} mock_dc_env;

static uint64_t mock_now_ms(void *ud) {
	return ((mock_dc_env *)ud)->now_ms;
}

static int64_t mock_wall_sec(void *ud) {
	return ((mock_dc_env *)ud)->wall_sec;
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
	mock_dc_env *e = (mock_dc_env *)impl;
	memset(out, 0, sizeof(*out));
	(void)nparams;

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

	if (strstr(sql, "COALESCE(m.role, 'user')") != NULL) {
		const char *v[8] = { "user", "f", e->user_username, "f", "f", "f", "", "f" };
		pg_fill(out, 1, 8, v);
		return 0;
	}

	if (strstr(sql, "SELECT \"accountId\" FROM \"account\"") != NULL) {
		if (e->linked_discord_id[0]) {
			const char *v[1] = { e->linked_discord_id };
			pg_fill(out, 1, 1, v);
		}
		return 0;
	}

	if (strstr(sql, "SELECT show_activity FROM fracital_discord_presence") != NULL) {
		if (e->has_presence_row) {
			const char *v[1] = { e->show_activity ? "t" : "f" };
			pg_fill(out, 1, 1, v);
		}
		return 0;
	}

	if (strstr(sql, "INSERT INTO fracital_discord_presence") != NULL) {
		e->has_presence_row = 1;
		e->show_activity = (params[1] && strcmp(params[1], "true") == 0) ? 1 : 0;
		return 0;
	}

	/* Public profile lookup (fracital_api.c handle_profile_public_get) */
	if (strstr(sql, "FROM \"user\" u") != NULL && strstr(sql, "LEFT JOIN fracital_profiles p") != NULL) {
		if (params[0] && (strcmp(params[0], e->user_username) == 0 || strcmp(params[0], e->user_id) == 0)) {
			const char *v[14] = {
				e->user_id, e->user_name, "", "2026-01-01T00:00:00Z",
				e->user_username, "f",
				"Testing Discord profile", "", "",
				"f", e->hidden_json, "[]", "[]", "null"
			};
			pg_fill(out, 1, 14, v);
		}
		return 0;
	}

	if (strstr(sql, "FROM fracital_user_follows") != NULL) {
		const char *v[3] = { "0", "0", "f" };
		pg_fill(out, 1, 3, v);
		return 0;
	}

	return 0;
}

static void free_resp(hw_app_http_resp *resp) {
	if (resp->body && resp->body != resp->inline_body) free(resp->body);
	resp->body = NULL;
	resp->body_len = 0;
	resp->body_cap = 0;
}

static int do_http(const fb_feature_module *mod, void *st, const char *method,
                   const char *path, const char *query, const char *body,
                   const char *cookie_tok, hw_app_http_resp *resp) {
	hw_app_http_req req;
	memset(&req, 0, sizeof(req));
	req.method = method;
	req.path = path;
	req.query = query;
	req.host = "fracit.al";
	req.body = (const uint8_t *)body;
	req.body_len = body ? strlen(body) : 0;

	char signed_cookie[256];
	char cookie_hdr[320];
	hw_app_header hdrs[1];
	if (cookie_tok && cookie_tok[0]) {
		assert(fb_cookie_sign(cookie_tok, "test-discord-bot-secret",
		                      signed_cookie, sizeof(signed_cookie)) == 0);
		snprintf(cookie_hdr, sizeof(cookie_hdr), FB_COOKIE_SESSION "=%s", signed_cookie);
		hdrs[0].name = "Cookie";
		hdrs[0].value = cookie_hdr;
		req.headers = hdrs;
		req.header_count = 1;
	}

	memset(resp, 0, sizeof(*resp));
	resp->body = resp->inline_body;
	resp->body_cap = HW_APP_INLINE_BODY - 1;
	return mod->on_http(st, &req, resp);
}

static void test_gateway_dispatch_and_formatting(void) {
	printf("Running test_gateway_dispatch_and_formatting...\n");
	fb_discord_bot_reset_for_test();

	const char *ready_json =
		"{\"session_id\":\"sess_abc\",\"resume_gateway_url\":\"wss://gateway.discord.gg\","
		"\"user\":{\"id\":\"1568593426486796380\",\"username\":\"Fracital\"},"
		"\"guilds\":[{\"id\":\"1568402496848666636\"}]}";
	assert(fb_discord_bot_dispatch_json("READY", ready_json) == 0);
	assert(strcmp(fb_discord_bot_state_str(), "ready") == 0);

	/* Unknown user returns 0 */
	char buf[16384];
	assert(fb_discord_bot_format_presence_json("999999999999999999", 1, buf, sizeof(buf)) == 0);

	/* GUILD_CREATE with channels, threads, members, rich activities (Spotify + Custom + Game + Stream), and voice */
	const char *gc1 =
		"{\"id\":\"1568402496848666636\",\"name\":\"Fracital Services\",\"large\":false,\"member_count\":2,"
		"\"channels\":[{\"id\":\"555001\",\"name\":\"Lounge VC\"}],"
		"\"threads\":[{\"id\":\"555002\",\"name\":\"dev-thread\"}],"
		"\"members\":[{\"user\":{\"id\":\"111222333444555666\"}},{\"user\":{\"id\":\"222333444555666777\"}}],"
		"\"presences\":["
		"  {\"user\":{\"id\":\"111222333444555666\"},\"status\":\"dnd\",\"activities\":["
		"    {\"type\":4,\"name\":\"Custom Status\",\"state\":\"Grinding code\",\"emoji\":{\"id\":\"888777\",\"name\":\"fire\",\"animated\":true}},"
		"    {\"type\":2,\"name\":\"Spotify\",\"details\":\"Harder, Better, Faster, Stronger\",\"state\":\"Daft Punk\",\"timestamps\":{\"start\":1700000000000},\"assets\":{\"large_image\":\"spotify:ab67616d0000\",\"large_text\":\"Discovery\"}},"
		"    {\"type\":0,\"name\":\"Minecraft\",\"application_id\":\"123456\",\"details\":\"In Survival\",\"assets\":{\"large_image\":\"99887766\"}},"
		"    {\"type\":1,\"name\":\"Twitch\",\"url\":\"https://twitch.tv/fracital\",\"assets\":{\"large_image\":\"mp:attachments/1/2/thumb.png\"}},"
		"    {\"type\":3,\"name\":\"YouTube\",\"assets\":{\"large_image\":\"youtube:dQw4w9WgXcQ\"}}"
		"  ]}"
		"],"
		"\"voice_states\":["
		"  {\"user_id\":\"111222333444555666\",\"channel_id\":\"555001\",\"self_video\":true,\"self_stream\":false,\"self_mute\":true,\"self_deaf\":false}"
		"]}";
	assert(fb_discord_bot_dispatch_json("GUILD_CREATE", gc1) == 0);

	/* Format with voice */
	assert(fb_discord_bot_format_presence_json("111222333444555666", 1, buf, sizeof(buf)) == 1);
	assert(strstr(buf, "\"status\":\"dnd\"") != NULL);
	assert(strstr(buf, "\"emoji\":\"https://cdn.discordapp.com/emojis/888777.gif\"") != NULL);
	assert(strstr(buf, "\"image\":\"https://i.scdn.co/image/ab67616d0000\"") != NULL);
	assert(strstr(buf, "\"imageText\":\"Discovery\"") != NULL);
	assert(strstr(buf, "\"image\":\"https://cdn.discordapp.com/app-assets/123456/99887766.png\"") != NULL);
	assert(strstr(buf, "\"image\":\"https://media.discordapp.net/attachments/1/2/thumb.png\"") != NULL);
	assert(strstr(buf, "\"url\":\"https://twitch.tv/fracital\"") != NULL);
	assert(strstr(buf, "\"image\":\"https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg\"") != NULL);
	assert(strstr(buf, "\"voice\":{\"guild\":\"Fracital Services\",\"channel\":\"Lounge VC\",\"video\":true,\"stream\":false,\"muted\":true,\"deafened\":false}") != NULL);

	/* Format without voice (profile mode) */
	assert(fb_discord_bot_format_presence_json("111222333444555666", 0, buf, sizeof(buf)) == 1);
	assert(strstr(buf, "\"voice\"") == NULL);
	assert(strstr(buf, "\"status\":\"dnd\"") != NULL);

	/* Member in guild with no presence shows offline */
	assert(fb_discord_bot_format_presence_json("222333444555666777", 1, buf, sizeof(buf)) == 1);
	assert(strstr(buf, "\"status\":\"offline\",\"activities\":[],\"voice\":null") != NULL);

	/* CHANNEL_UPDATE renames VC dynamically */
	assert(fb_discord_bot_dispatch_json("CHANNEL_UPDATE", "{\"id\":\"555001\",\"name\":\"Chill VC\"}") == 0);
	assert(fb_discord_bot_format_presence_json("111222333444555666", 1, buf, sizeof(buf)) == 1);
	assert(strstr(buf, "\"channel\":\"Chill VC\"") != NULL);

	/* Second guild added for multi-guild removal semantics */
	assert(fb_discord_bot_dispatch_json("GUILD_CREATE",
	       "{\"id\":\"999888777\",\"name\":\"Second Guild\",\"members\":[{\"user\":{\"id\":\"111222333444555666\"}}]}") == 0);

	/* Removing user from Fracital Services drops voice in that guild, keeps membership/presence from Second Guild */
	assert(fb_discord_bot_dispatch_json("GUILD_MEMBER_REMOVE",
	       "{\"guild_id\":\"1568402496848666636\",\"user\":{\"id\":\"111222333444555666\"}}") == 0);
	assert(fb_discord_bot_format_presence_json("111222333444555666", 1, buf, sizeof(buf)) == 1);
	assert(strstr(buf, "\"status\":\"dnd\"") != NULL);
	assert(strstr(buf, "\"voice\":null") != NULL);

	/* Offline PRESENCE_UPDATE suppresses activities */
	assert(fb_discord_bot_dispatch_json("PRESENCE_UPDATE",
	       "{\"guild_id\":\"999888777\",\"user\":{\"id\":\"111222333444555666\"},\"status\":\"offline\",\"activities\":[{\"type\":0,\"name\":\"Ghost\"}]}") == 0);
	assert(fb_discord_bot_format_presence_json("111222333444555666", 1, buf, sizeof(buf)) == 1);
	assert(strstr(buf, "\"status\":\"offline\",\"activities\":[]") != NULL);

	/* Removing from last guild forgets the user completely */
	assert(fb_discord_bot_dispatch_json("GUILD_MEMBER_REMOVE",
	       "{\"guild_id\":\"999888777\",\"user\":{\"id\":\"111222333444555666\"}}") == 0);
	assert(fb_discord_bot_format_presence_json("111222333444555666", 1, buf, sizeof(buf)) == 0);

	/* VOICE_STATE_UPDATE join & leave */
	assert(fb_discord_bot_dispatch_json("VOICE_STATE_UPDATE",
	       "{\"guild_id\":\"1568402496848666636\",\"user_id\":\"222333444555666777\",\"channel_id\":\"555001\",\"self_stream\":true}") == 0);
	assert(fb_discord_bot_format_presence_json("222333444555666777", 1, buf, sizeof(buf)) == 1);
	assert(strstr(buf, "\"stream\":true") != NULL);
	assert(fb_discord_bot_dispatch_json("VOICE_STATE_UPDATE",
	       "{\"guild_id\":\"1568402496848666636\",\"user_id\":\"222333444555666777\",\"channel_id\":null}") == 0);
	assert(fb_discord_bot_format_presence_json("222333444555666777", 1, buf, sizeof(buf)) == 1);
	assert(strstr(buf, "\"voice\":null") != NULL);

	fb_discord_bot_reset_for_test();
}

static void test_http_endpoints_and_brand_sync(void) {
	printf("Running test_http_endpoints_and_brand_sync...\n");
	setenv("BETTER_AUTH_SECRET", "test-discord-bot-secret", 1);
	setenv("FRACITAL_DISCORD_BOT_OFFLINE", "1", 1);
	unsetenv("DISCORD_BOT_TOKEN");
	unsetenv("DISCORD_GUILD_ID");

	mock_dc_env env;
	memset(&env, 0, sizeof(env));
	env.now_ms = 100000ULL;
	env.wall_sec = 1766000000LL;
	snprintf(env.user_id, sizeof(env.user_id), "u_dc_1");
	snprintf(env.user_name, sizeof(env.user_name), "SNOOT");
	snprintf(env.user_email, sizeof(env.user_email), "snoot@fracit.al");
	snprintf(env.user_username, sizeof(env.user_username), "snoot");
	snprintf(env.session_token, sizeof(env.session_token), "tok_dc_1");
	snprintf(env.hidden_json, sizeof(env.hidden_json), "[]");

	hw_app_pg_ops pg_ops = { .exec_params = mock_pg_exec };
	hw_app_pg_pool pg = { .impl = &env, .ops = &pg_ops };
	hw_app_host_ctx hw;
	memset(&hw, 0, sizeof(hw));
	hw.abi_version = HW_APP_ABI_VERSION;
	hw.pg = &pg;
	hw.now_ms = mock_now_ms;
	hw.wall_sec = mock_wall_sec;
	hw.clock_ud = &env;

	fb_brand_cfg brands[2] = {
		{ .key = "abstract", .name = "Abstract", .guild_id = "1548417587291881574" },
		{ .key = "fracital", .name = "Fracital", .guild_id = "1568402496848666636" },
	};
	fb_host_api host;
	memset(&host, 0, sizeof(host));
	host.abi_version = FRACITAL_BOT_ABI_VERSION;
	host.hw = &hw;
	host.brands = brands;
	host.brand_count = 2;

	/* Brand selection for role sync must prefer "fracital" over brands[0] ("abstract") */
	fb_role_sync_cfg rcfg;
	fb_role_sync_cfg_from_env(&host, &rcfg);
	assert(strcmp(rcfg.guild_id, "1568402496848666636") == 0);

	const fb_feature_module *mod = fracital_bot_feature_v1();
	char err[128] = { 0 };
	void *st = mod->init(&host, NULL, err, sizeof(err));
	assert(st != NULL);

	hw_app_http_resp resp;

	/* 1. Unauthenticated /api/me/discord/activity -> 401 */
	assert(do_http(mod, st, "GET", "/api/me/discord/activity", NULL, NULL, NULL, &resp) == 1);
	assert(resp.status == 401);
	free_resp(&resp);

	/* 2. Authenticated without DISCORD_BOT_TOKEN -> available:false */
	assert(do_http(mod, st, "GET", "/api/me/discord/activity", NULL, NULL, env.session_token, &resp) == 1);
	assert(resp.status == 200);
	assert(strcmp((const char *)resp.body, "{\"available\":false}") == 0);
	free_resp(&resp);

	/* 3. With DISCORD_BOT_TOKEN but not linked -> available:true, connected:false */
	setenv("DISCORD_BOT_TOKEN", "fake-token-for-unit-test", 1);
	assert(do_http(mod, st, "GET", "/api/me/discord/activity", NULL, NULL, env.session_token, &resp) == 1);
	assert(resp.status == 200);
	assert(strcmp((const char *)resp.body, "{\"available\":true,\"connected\":false}") == 0);
	free_resp(&resp);

	/* 4. Linked Discord, bot connecting */
	snprintf(env.linked_discord_id, sizeof(env.linked_discord_id), "777888999000111222");
	fb_discord_bot_set_state_for_test("connecting");
	assert(do_http(mod, st, "GET", "/api/me/discord/activity", NULL, NULL, env.session_token, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"bot\":\"connecting\"") != NULL);
	free_resp(&resp);

	/* 5. Bot ready, user not in guild -> presence:null */
	fb_discord_bot_set_state_for_test("ready");
	assert(do_http(mod, st, "GET", "/api/me/discord/activity", NULL, NULL, env.session_token, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"presence\":null") != NULL);
	free_resp(&resp);

	/* 6. Seed live presence + voice -> returns full presence object */
	assert(fb_discord_bot_dispatch_json("GUILD_CREATE",
	       "{\"id\":\"1568402496848666636\",\"name\":\"Fracital Services\","
	       "\"channels\":[{\"id\":\"9001\",\"name\":\"General VC\"}],"
	       "\"presences\":[{\"user\":{\"id\":\"777888999000111222\"},\"status\":\"online\","
	       "\"activities\":[{\"type\":0,\"name\":\"Terraria\",\"details\":\"Fighting Moon Lord\"}]}],"
	       "\"voice_states\":[{\"user_id\":\"777888999000111222\",\"channel_id\":\"9001\",\"self_video\":false,\"self_stream\":true}]}") == 0);

	assert(do_http(mod, st, "GET", "/api/me/discord/activity", NULL, NULL, env.session_token, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"status\":\"online\"") != NULL);
	assert(strstr((const char *)resp.body, "\"name\":\"Terraria\"") != NULL);
	assert(strstr((const char *)resp.body, "\"channel\":\"General VC\"") != NULL);
	free_resp(&resp);

	/* 7. GET /api/discord/presence uses live gateway source too */
	assert(do_http(mod, st, "GET", "/api/discord/presence", NULL, NULL, env.session_token, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"name\":\"Terraria\"") != NULL);
	free_resp(&resp);

	/* 8. GET /api/profiles/snoot includes discord without voice */
	assert(do_http(mod, st, "GET", "/api/profiles/snoot", NULL, NULL, NULL, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"discord\":{\"status\":\"online\"") != NULL);
	assert(strstr((const char *)resp.body, "\"name\":\"Terraria\"") != NULL);
	assert(strstr((const char *)resp.body, "\"voice\"") == NULL);
	free_resp(&resp);

	/* 9. PUT /api/me/discord/activity/settings validation & toggle off */
	assert(do_http(mod, st, "PUT", "/api/me/discord/activity/settings", NULL,
	               "{\"enabled\":\"nope\"}", env.session_token, &resp) == 1);
	assert(resp.status == 400);
	free_resp(&resp);

	assert(do_http(mod, st, "PUT", "/api/me/discord/activity/settings", NULL,
	               "{\"enabled\":false}", env.session_token, &resp) == 1);
	assert(resp.status == 200);
	assert(strcmp((const char *)resp.body, "{\"ok\":true,\"enabled\":false}") == 0);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/me/discord/activity", NULL, NULL, env.session_token, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"disabled\":true") != NULL);
	free_resp(&resp);

	/* Public profile respects show_activity = false -> discord:null */
	assert(do_http(mod, st, "GET", "/api/profiles/snoot", NULL, NULL, NULL, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"discord\":null") != NULL);
	free_resp(&resp);

	/* Toggle back on and test hidden=["discord"] omits field for public viewer */
	assert(do_http(mod, st, "PUT", "/api/me/discord/activity/settings", NULL,
	               "{\"enabled\":true}", env.session_token, &resp) == 1);
	assert(resp.status == 200);
	free_resp(&resp);

	snprintf(env.hidden_json, sizeof(env.hidden_json), "[\"discord\"]");
	assert(do_http(mod, st, "GET", "/api/profiles/snoot", NULL, NULL, NULL, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"discord\"") == NULL);
	free_resp(&resp);

	mod->destroy(st);
}

int main(void) {
	test_gateway_dispatch_and_formatting();
	test_http_endpoints_and_brand_sync();
	printf("ALL test_discord_bot PASSED\n");
	return 0;
}

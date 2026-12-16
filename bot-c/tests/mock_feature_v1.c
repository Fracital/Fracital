/*
 * mock_feature_v1.c - Minimal hot-reloadable feature module (v1) for live
 * dlopen/inotify HMR integration testing.
 */
#define _POSIX_C_SOURCE 200809L

#include "fracital_bot_abi.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct mock_v1_state {
	const fb_host_api *host;
	int calls;
	char prev_state[512];
} mock_v1_state;

static const char k_manifest_v1[] =
	"[{\"name\":\"ping\",\"description\":\"Ping v1\"},"
	"{\"name\":\"domain\",\"description\":\"Manage domains\"}]";

static void *v1_init(const fb_host_api *host, const char *prev_state_json,
                     char *err, size_t err_cap) {
	(void)err;
	(void)err_cap;
	mock_v1_state *st = calloc(1, sizeof(*st));
	if (!st) {
		return NULL;
	}
	st->host = host;
	if (prev_state_json && prev_state_json[0]) {
		snprintf(st->prev_state, sizeof(st->prev_state), "%s", prev_state_json);
	}
	return st;
}

static const char *v1_manifest(void *state) {
	(void)state;
	return k_manifest_v1;
}

static int v1_on_interaction(void *state, const fb_interaction *ix, fb_reply *out_reply) {
	mock_v1_state *st = (mock_v1_state *)state;
	if (!st || !ix || !out_reply) {
		return -1;
	}
	st->calls++;
	memset(out_reply, 0, sizeof(*out_reply));
	out_reply->ephemeral = 1;
	snprintf(out_reply->content, sizeof(out_reply->content),
	         "v1:ok:%s:calls=%d",
	         ix->command_name ? ix->command_name : "none",
	         st->calls);
	return 0;
}

static int v1_on_http(void *state, const hw_app_http_req *req, hw_app_http_resp *resp) {
	(void)state;
	(void)req;
	(void)resp;
	return 0;
}

static int v1_allow_domain(void *state, const char *domain) {
	(void)state;
	return (domain && strcmp(domain, "v1.example.org") == 0) ? 1 : 0;
}

static int v1_export_state(void *state, char *buf, size_t cap) {
	mock_v1_state *st = (mock_v1_state *)state;
	if (!st || !buf || cap == 0) {
		return -1;
	}
	return snprintf(buf, cap, "{\"from\":\"v1\",\"calls\":%d,\"token\":\"hmr_tok_42\"}", st->calls);
}

static void v1_destroy(void *state) {
	free(state);
}

static const fb_feature_module k_mock_v1 = {
	.abi_version = FRACITAL_BOT_ABI_VERSION,
	.name = "mock_feature_v1",
	.version = "1.0.0",
	.init = v1_init,
	.commands_manifest_json = v1_manifest,
	.on_interaction = v1_on_interaction,
	.on_http = v1_on_http,
	.allow_domain = v1_allow_domain,
	.export_state = v1_export_state,
	.destroy = v1_destroy,
};

const fb_feature_module *fracital_bot_feature_v1(void) {
	return &k_mock_v1;
}

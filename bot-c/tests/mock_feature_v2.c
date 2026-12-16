/*
 * mock_feature_v2.c - Minimal hot-reloadable feature module (v2) for live
 * dlopen/inotify HMR integration testing.
 *
 * By default returns the same semantic command manifest as v1 (with extra
 * whitespace to also verify canonical SHA-256 hashing). When
 * FB_MOCK_MANIFEST_VARIANT=changed is set, returns an expanded manifest to
 * exercise command-sync cooldown and re-registration.
 */
#define _POSIX_C_SOURCE 200809L

#include "fracital_bot_abi.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct mock_v2_state {
	const fb_host_api *host;
	int calls;
	int changed_manifest;
	char prev_state[512];
} mock_v2_state;

/* Semantically identical to v1 manifest, formatted with extra whitespace. */
static const char k_manifest_v2_same[] =
	"[\n  { \"name\" : \"ping\" , \"description\" : \"Ping v1\" } ,\n"
	"  { \"name\" : \"domain\" , \"description\" : \"Manage domains\" }\n]\n";

static const char k_manifest_v2_changed[] =
	"[{\"name\":\"ping\",\"description\":\"Ping v2\"},"
	"{\"name\":\"domain\",\"description\":\"Manage domains\"},"
	"{\"name\":\"stats\",\"description\":\"Bot stats\"}]";

static void *v2_init(const fb_host_api *host, const char *prev_state_json,
                     char *err, size_t err_cap) {
	(void)err;
	(void)err_cap;
	mock_v2_state *st = calloc(1, sizeof(*st));
	if (!st) {
		return NULL;
	}
	st->host = host;
	if (prev_state_json && prev_state_json[0]) {
		snprintf(st->prev_state, sizeof(st->prev_state), "%s", prev_state_json);
	}
	const char *variant = getenv("FB_MOCK_MANIFEST_VARIANT");
	if (variant && strcmp(variant, "changed") == 0) {
		st->changed_manifest = 1;
	}
	return st;
}

static const char *v2_manifest(void *state) {
	mock_v2_state *st = (mock_v2_state *)state;
	if (st && st->changed_manifest) {
		return k_manifest_v2_changed;
	}
	return k_manifest_v2_same;
}

static int v2_on_interaction(void *state, const fb_interaction *ix, fb_reply *out_reply) {
	mock_v2_state *st = (mock_v2_state *)state;
	if (!st || !ix || !out_reply) {
		return -1;
	}
	st->calls++;
	memset(out_reply, 0, sizeof(*out_reply));
	out_reply->ephemeral = 1;
	snprintf(out_reply->content, sizeof(out_reply->content),
	         "v2:ok:%s:calls=%d:prev=%s",
	         ix->command_name ? ix->command_name : "none",
	         st->calls,
	         st->prev_state[0] ? st->prev_state : "none");
	return 0;
}

static int v2_on_http(void *state, const hw_app_http_req *req, hw_app_http_resp *resp) {
	(void)state;
	(void)req;
	(void)resp;
	return 0;
}

static int v2_allow_domain(void *state, const char *domain) {
	(void)state;
	return (domain && strcmp(domain, "v2.example.org") == 0) ? 1 : 0;
}

static int v2_export_state(void *state, char *buf, size_t cap) {
	mock_v2_state *st = (mock_v2_state *)state;
	if (!st || !buf || cap == 0) {
		return -1;
	}
	return snprintf(buf, cap, "{\"from\":\"v2\",\"calls\":%d}", st->calls);
}

static void v2_destroy(void *state) {
	free(state);
}

static const fb_feature_module k_mock_v2 = {
	.abi_version = FRACITAL_BOT_ABI_VERSION,
	.name = "mock_feature_v2",
	.version = "2.0.0",
	.init = v2_init,
	.commands_manifest_json = v2_manifest,
	.on_interaction = v2_on_interaction,
	.on_http = v2_on_http,
	.allow_domain = v2_allow_domain,
	.export_state = v2_export_state,
	.destroy = v2_destroy,
};

const fb_feature_module *fracital_bot_feature_v1(void) {
	return &k_mock_v2;
}

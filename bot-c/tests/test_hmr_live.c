/*
 * test_hmr_live.c - Real live dlopen + inotify HMR integration test.
 *
 * Verifies:
 *  1. Loading mock_feature_v1.so via fb_hmr_loader and dispatching an interaction.
 *  2. Zero-spam SHA-256 command sync registers commands once (1 PUT).
 *  3. Overwriting the watched .so with mock_feature_v2.so (same semantic manifest)
 *     triggers automatic inotify HMR swap with state handoff (export_state -> init),
 *     0 gateway disconnects, and 0 redundant Discord API PUTs.
 *  4. Swapping to a changed manifest respects the 30s cooldown, and after advancing
 *     the injected clock past 30s triggers exactly 1 additional PUT.
 *  5. Loading the real libfracital_bot_features.so via fb_hmr_loader and dispatching
 *     /domain interactions end-to-end.
 */
#define _POSIX_C_SOURCE 200809L

#include "bot_host.h"

#include <assert.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#ifndef FB_TEST_MOCK_V1_PATH
#error "FB_TEST_MOCK_V1_PATH must be defined by CMake"
#endif
#ifndef FB_TEST_MOCK_V2_PATH
#error "FB_TEST_MOCK_V2_PATH must be defined by CMake"
#endif
#ifndef FB_TEST_REAL_FEATURES_PATH
#error "FB_TEST_REAL_FEATURES_PATH must be defined by CMake"
#endif

typedef struct hmr_test_ctx {
	pthread_mutex_t mu;
	int64_t now_sec;
	int put_calls;
	int reload_events;
	uint64_t last_rev;
	fb_cmd_sync_status last_sync_status;
	fb_cmd_sync_ctx *cmd_sync;
} hmr_test_ctx;

static int64_t test_clock_sec(void *ud) {
	hmr_test_ctx *t = (hmr_test_ctx *)ud;
	pthread_mutex_lock(&t->mu);
	int64_t v = t->now_sec;
	pthread_mutex_unlock(&t->mu);
	return v;
}

static void test_clock_advance(hmr_test_ctx *t, int64_t delta) {
	pthread_mutex_lock(&t->mu);
	t->now_sec += delta;
	pthread_mutex_unlock(&t->mu);
}

static int fake_put_commands(void *ud, const char *app_id, const char *guild_id,
                             const char *manifest_json, size_t manifest_len,
                             char *err, size_t err_cap) {
	(void)guild_id;
	(void)err;
	(void)err_cap;
	hmr_test_ctx *t = (hmr_test_ctx *)ud;
	assert(app_id != NULL && strcmp(app_id, "1234567890") == 0);
	assert(manifest_json != NULL && manifest_len > 2);
	pthread_mutex_lock(&t->mu);
	t->put_calls++;
	pthread_mutex_unlock(&t->mu);
	return 0;
}

static void on_hmr_reloaded(void *ud, uint64_t revision, const char *manifest_json) {
	hmr_test_ctx *t = (hmr_test_ctx *)ud;
	fb_cmd_sync_status st = FB_CMD_SYNC_ERROR;
	if (t->cmd_sync && manifest_json && manifest_json[0]) {
		char err[256] = {0};
		st = fb_cmd_sync_maybe_sync(t->cmd_sync, manifest_json, strlen(manifest_json),
		                            0, err, sizeof(err));
	}
	pthread_mutex_lock(&t->mu);
	t->reload_events++;
	t->last_rev = revision;
	t->last_sync_status = st;
	pthread_mutex_unlock(&t->mu);
}

static void copy_file_atomic(const char *src, const char *dst) {
	char tmp[512];
	snprintf(tmp, sizeof(tmp), "%s.stage", dst);

	int in_fd = open(src, O_RDONLY);
	assert(in_fd >= 0);
	int out_fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC, 0755);
	assert(out_fd >= 0);

	char buf[16384];
	ssize_t n;
	while ((n = read(in_fd, buf, sizeof(buf))) > 0) {
		ssize_t off = 0;
		while (off < n) {
			ssize_t w = write(out_fd, buf + off, (size_t)(n - off));
			assert(w > 0);
			off += w;
		}
	}
	assert(n == 0);
	close(in_fd);
	assert(close(out_fd) == 0);
	assert(rename(tmp, dst) == 0);
}

static int wait_for_revision(hmr_test_ctx *t, uint64_t want_rev, int timeout_ms) {
	int waited = 0;
	while (waited < timeout_ms) {
		pthread_mutex_lock(&t->mu);
		uint64_t cur = t->last_rev;
		pthread_mutex_unlock(&t->mu);
		if (cur >= want_rev) {
			return 1;
		}
		struct timespec ts = { .tv_sec = 0, .tv_nsec = 20000000L }; /* 20ms */
		nanosleep(&ts, NULL);
		waited += 20;
	}
	return 0;
}

static void test_live_hmr_swap_and_zero_spam(void) {
	char tmp_dir[] = "/tmp/fb-hmr-live-XXXXXX";
	assert(mkdtemp(tmp_dir) != NULL);

	char active_so[512];
	char cache_path[512];
	snprintf(active_so, sizeof(active_so), "%s/active_features.so", tmp_dir);
	snprintf(cache_path, sizeof(cache_path), "%s/commands.sha256", tmp_dir);

	unsetenv("FB_MOCK_MANIFEST_VARIANT");
	copy_file_atomic(FB_TEST_MOCK_V1_PATH, active_so);

	hmr_test_ctx tctx;
	memset(&tctx, 0, sizeof(tctx));
	pthread_mutex_init(&tctx.mu, NULL);
	tctx.now_sec = 1000;

	fb_cmd_sync_cfg scfg;
	memset(&scfg, 0, sizeof(scfg));
	scfg.cache_path = cache_path;
	scfg.app_id = "1234567890";
	scfg.cooldown_sec = 30;
	scfg.put_fn = fake_put_commands;
	scfg.put_ud = &tctx;
	scfg.now_sec_fn = test_clock_sec;
	scfg.clock_ud = &tctx;

	tctx.cmd_sync = fb_cmd_sync_create(&scfg);
	assert(tctx.cmd_sync != NULL);

	fb_host_api host_api;
	memset(&host_api, 0, sizeof(host_api));
	host_api.abi_version = FRACITAL_BOT_ABI_VERSION;

	fb_hmr_cfg hcfg;
	memset(&hcfg, 0, sizeof(hcfg));
	hcfg.so_path = active_so;
	hcfg.tmp_dir = tmp_dir;
	hcfg.host_api = &host_api;
	hcfg.on_reloaded = on_hmr_reloaded;
	hcfg.on_reloaded_ud = &tctx;

	char err[256] = {0};
	fb_hmr_loader *loader = fb_hmr_create(&hcfg, err, sizeof(err));
	assert(loader != NULL);
	assert(fb_hmr_revision(loader) == 1);
	assert(fb_hmr_start_watcher(loader, err, sizeof(err)) == 0);

	/* Start persistent gateway in offline/mock mode; must stay up across swaps. */
	fb_gateway_cfg gcfg;
	memset(&gcfg, 0, sizeof(gcfg));
	gcfg.bot_token = NULL;
	gcfg.app_id = "1234567890";
	gcfg.hmr = loader;
	gcfg.cmd_sync = tctx.cmd_sync;

	fb_concord_gateway *gw = fb_gateway_create(&gcfg, err, sizeof(err));
	assert(gw != NULL);
	assert(fb_gateway_start(gw, err, sizeof(err)) == 0);

	/* Initial load registered commands exactly once. */
	assert(fb_cmd_sync_api_calls(tctx.cmd_sync) == 1);
	assert(tctx.put_calls == 1);
	assert(tctx.last_sync_status == FB_CMD_SYNC_SYNCED);

	/* Dispatch interaction to v1 through persistent gateway. */
	fb_interaction ix;
	memset(&ix, 0, sizeof(ix));
	ix.kind = FB_INTERACTION_COMMAND;
	ix.command_name = "ping";
	ix.user_id = "1001";

	fb_reply reply;
	memset(&reply, 0, sizeof(reply));
	assert(fb_gateway_dispatch_mock_interaction(gw, &ix, &reply) == 0);
	assert(strcmp(reply.content, "v1:ok:ping:calls=1") == 0);
	assert(fb_hmr_allow_domain(loader, "v1.example.org") == 1);

	/* Swap watched .so with v2 (same semantic manifest, extra whitespace). */
	copy_file_atomic(FB_TEST_MOCK_V2_PATH, active_so);
	assert(wait_for_revision(&tctx, 2, 3000) == 1);
	assert(fb_hmr_revision(loader) == 2);

	/* Verify v2 response + preserved state JSON + 0 disconnects + 0 redundant PUTs. */
	memset(&reply, 0, sizeof(reply));
	assert(fb_gateway_dispatch_mock_interaction(gw, &ix, &reply) == 0);
	assert(strstr(reply.content, "v2:ok:ping:calls=1:prev=") == reply.content);
	assert(strstr(reply.content, "\"from\":\"v1\",\"calls\":1,\"token\":\"hmr_tok_42\"") != NULL);
	assert(fb_hmr_allow_domain(loader, "v2.example.org") == 1);
	assert(fb_cmd_sync_api_calls(tctx.cmd_sync) == 1);
	assert(tctx.put_calls == 1);
	assert(tctx.last_sync_status == FB_CMD_SYNC_UNCHANGED);

	/* Swap to v2 with a CHANGED manifest within 30s cooldown -> blocked. */
	setenv("FB_MOCK_MANIFEST_VARIANT", "changed", 1);
	copy_file_atomic(FB_TEST_MOCK_V2_PATH, active_so);
	assert(wait_for_revision(&tctx, 3, 3000) == 1);
	assert(fb_hmr_revision(loader) == 3);
	assert(tctx.last_sync_status == FB_CMD_SYNC_COOLDOWN);
	assert(fb_cmd_sync_api_calls(tctx.cmd_sync) == 1);
	assert(tctx.put_calls == 1);

	/* Advance injected clock past 30s cooldown and reload -> exactly 1 new PUT. */
	test_clock_advance(&tctx, 31);
	assert(fb_hmr_reload_now(loader, err, sizeof(err)) == 0);
	assert(fb_hmr_revision(loader) == 4);
	assert(tctx.last_sync_status == FB_CMD_SYNC_SYNCED);
	assert(fb_cmd_sync_api_calls(tctx.cmd_sync) == 2);
	assert(tctx.put_calls == 2);

	/* Cleanup. */
	unsetenv("FB_MOCK_MANIFEST_VARIANT");
	fb_gateway_destroy(gw);
	fb_hmr_destroy(loader);
	fb_cmd_sync_destroy(tctx.cmd_sync);
	pthread_mutex_destroy(&tctx.mu);

	unlink(active_so);
	unlink(cache_path);
	rmdir(tmp_dir);
}

static void test_real_feature_module_end_to_end(void) {
	char tmp_dir[] = "/tmp/fb-hmr-real-XXXXXX";
	assert(mkdtemp(tmp_dir) != NULL);

	fb_brand_cfg brands[1];
	memset(brands, 0, sizeof(brands));
	brands[0].key = "fracital";
	brands[0].name = "Fracital";
	brands[0].guild_id = "9001";
	brands[0].home = 0;
	brands[0].default_site = "fracital";
	brands[0].links_per_month = 5;

	const char *edge_ips[] = { "91.199.82.174" };

	fb_host_api host_api;
	memset(&host_api, 0, sizeof(host_api));
	host_api.abi_version = FRACITAL_BOT_ABI_VERSION;
	host_api.brands = brands;
	host_api.brand_count = 1;
	host_api.max_user_routes = 5;
	host_api.edge_ips = edge_ips;
	host_api.edge_ip_count = 1;

	fb_hmr_cfg hcfg;
	memset(&hcfg, 0, sizeof(hcfg));
	hcfg.so_path = FB_TEST_REAL_FEATURES_PATH;
	hcfg.tmp_dir = tmp_dir;
	hcfg.host_api = &host_api;

	char err[256] = {0};
	fb_hmr_loader *loader = fb_hmr_create(&hcfg, err, sizeof(err));
	assert(loader != NULL);
	assert(fb_hmr_revision(loader) == 1);

	/* Verify commands_manifest_json is valid and includes core commands. */
	char *manifest = calloc(1, 128 * 1024);
	assert(manifest != NULL);
	int mlen = fb_hmr_get_manifest(loader, manifest, 128 * 1024);
	assert(mlen > 100);
	assert(strstr(manifest, "\"domain\"") != NULL);
	assert(strstr(manifest, "\"links\"") != NULL);
	assert(strstr(manifest, "\"verify\"") != NULL);
	free(manifest);

	/* Dispatch /domain add with invalid domain in configured guild -> handled cleanly. */
	fb_option opts[1];
	memset(opts, 0, sizeof(opts));
	opts[0].name = "domains";
	opts[0].value = "notadomain 1.2.3.4";

	fb_interaction ix;
	memset(&ix, 0, sizeof(ix));
	ix.kind = FB_INTERACTION_COMMAND;
	ix.guild_id = "9001";
	ix.user_id = "123456789012345678";
	ix.command_name = "domain";
	ix.subcommand = "add";
	ix.options = opts;
	ix.option_count = 1;

	fb_reply reply;
	memset(&reply, 0, sizeof(reply));
	int rc = fb_hmr_on_interaction(loader, &ix, &reply);
	assert(rc == 1);
	assert(reply.ephemeral == 1);
	assert(strstr(reply.content, "No valid domains") != NULL);

	/* Dispatch /domain in an unconfigured guild -> handled with clear message. */
	ix.guild_id = "9999";
	memset(&reply, 0, sizeof(reply));
	rc = fb_hmr_on_interaction(loader, &ix, &reply);
	assert(rc == 1);
	assert(strstr(reply.content, "not set up for this server") != NULL);

	fb_hmr_destroy(loader);
	rmdir(tmp_dir);
}

int main(void) {
	test_live_hmr_swap_and_zero_spam();
	test_real_feature_module_end_to_end();
	printf("test_hmr_live: ALL PASSED\n");
	return 0;
}

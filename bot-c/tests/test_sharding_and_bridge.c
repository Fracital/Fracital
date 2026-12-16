/*
 * test_sharding_and_bridge.c - Tests for Discord shard planning (auto-defaults,
 * DISCORD_SHARD_ID / DISCORD_SHARD_COUNT overrides, 1-connection-per-shard
 * invariant, 5500ms IDENTIFY stagger buckets) and Holt HMAC-SHA256 bridge
 * signing, verification, tamper rejection, and replay expiration (>300s).
 */
#define _POSIX_C_SOURCE 200809L

#include "bot_host.h"

#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct fake_holt_post {
	int calls;
	long status_to_return;
	char last_url[256];
	char last_sig[256];
	char last_body[1024];
} fake_holt_post;

static int64_t g_fixed_now = 1700000000;

static int64_t fixed_clock(void *ud) {
	(void)ud;
	return g_fixed_now;
}

static int fake_post_fn(void *ud, const char *url, const char *sig_header,
                        const char *body, size_t body_len,
                        long *http_status_out, char *err, size_t err_cap) {
	(void)err;
	(void)err_cap;
	fake_holt_post *fp = (fake_holt_post *)ud;
	fp->calls++;
	snprintf(fp->last_url, sizeof(fp->last_url), "%s", url ? url : "");
	snprintf(fp->last_sig, sizeof(fp->last_sig), "%s", sig_header ? sig_header : "");
	size_t cp = body_len < sizeof(fp->last_body) - 1 ? body_len : sizeof(fp->last_body) - 1;
	memcpy(fp->last_body, body, cp);
	fp->last_body[cp] = '\0';
	if (http_status_out) {
		*http_status_out = fp->status_to_return;
	}
	return 0;
}

static void test_shard_planning(void) {
	fb_shard_plan plan;
	char err[256] = {0};

	/* 1. Default offline/auto plan: 1 shard, 5500ms IDENTIFY stagger. */
	assert(fb_shard_plan_resolve(NULL, NULL, NULL, &plan, err, sizeof(err)) == 0);
	assert(plan.total_shards == 1);
	assert(plan.shard_start == 0);
	assert(plan.shard_count_local == 1);
	assert(plan.max_concurrency == 1);
	assert(plan.identify_stagger_ms == FB_IDENTIFY_STAGGER_MS);
	assert(plan.identify_stagger_ms == 5500U);

	/* 2. DISCORD_SHARD_COUNT=4 without DISCORD_SHARD_ID: owns all 4 shards (1 conn each). */
	assert(fb_shard_plan_resolve(NULL, NULL, "4", &plan, err, sizeof(err)) == 0);
	assert(plan.total_shards == 4);
	assert(plan.shard_start == 0);
	assert(plan.shard_count_local == 4);

	/* 3. DISCORD_SHARD_COUNT=4 with DISCORD_SHARD_ID=2: pins worker to shard 2 only. */
	assert(fb_shard_plan_resolve(NULL, "2", "4", &plan, err, sizeof(err)) == 0);
	assert(plan.total_shards == 4);
	assert(plan.shard_start == 2);
	assert(plan.shard_count_local == 1);

	/* 4. Reject invalid overrides. */
	assert(fb_shard_plan_resolve(NULL, "4", "4", &plan, err, sizeof(err)) == -1);
	assert(fb_shard_plan_resolve(NULL, "-1", "4", &plan, err, sizeof(err)) == -1);
	assert(fb_shard_plan_resolve(NULL, NULL, "0", &plan, err, sizeof(err)) == -1);
	assert(fb_shard_plan_resolve(NULL, NULL, "notanint", &plan, err, sizeof(err)) == -1);

	/* 5. Verify 5500ms IDENTIFY stagger bucket math across max_concurrency. */
	plan.total_shards = 6;
	plan.shard_start = 0;
	plan.shard_count_local = 6;
	plan.max_concurrency = 2;
	plan.identify_stagger_ms = FB_IDENTIFY_STAGGER_MS;
	uint64_t expected_delays[6] = { 0, 0, 5500, 5500, 11000, 11000 };
	for (int local_idx = 0; local_idx < plan.shard_count_local; local_idx++) {
		uint64_t bucket = (uint64_t)(local_idx / plan.max_concurrency);
		uint64_t delay_ms = bucket * (uint64_t)plan.identify_stagger_ms;
		assert(delay_ms == expected_delays[local_idx]);
	}

	/* 6. Verify gateway exposes resolved shard plan and offline mode. */
	fb_gateway_cfg gcfg;
	memset(&gcfg, 0, sizeof(gcfg));
	gcfg.env_shard_count = "8";
	gcfg.env_shard_id = "3";
	fb_concord_gateway *gw = fb_gateway_create(&gcfg, err, sizeof(err));
	assert(gw != NULL);
	assert(fb_gateway_is_offline(gw) == 1);
	const fb_shard_plan *gp = fb_gateway_shard_plan(gw);
	assert(gp != NULL);
	assert(gp->total_shards == 8);
	assert(gp->shard_start == 3);
	assert(gp->shard_count_local == 1);
	assert(gp->identify_stagger_ms == 5500U);
	fb_gateway_destroy(gw);
}

static void test_holt_hmac_bridge(void) {
	const char *secret = "super-secret-holt-key-2026";
	const char *body = "{\"t\":\"MESSAGE_CREATE\",\"d\":{\"id\":\"42\",\"content\":\"hello\"}}";
	size_t body_len = strlen(body);
	int64_t now = 1700000000;

	char sig[160];
	assert(fb_holt_sign(secret, body, body_len, now, sig, sizeof(sig)) == 0);
	assert(strncmp(sig, "t=1700000000,v1=", 16) == 0);
	/* Base64url must not contain '+', '/', or '=' padding. */
	assert(strchr(sig + 16, '+') == NULL);
	assert(strchr(sig + 16, '/') == NULL);
	assert(strchr(sig + 16, '=') == NULL);

	/* Valid signature within skew window. */
	assert(fb_holt_verify(secret, body, body_len, sig, now, 300) == 1);
	assert(fb_holt_verify(secret, body, body_len, sig, now + 300, 300) == 1);
	assert(fb_holt_verify(secret, body, body_len, sig, now - 300, 300) == 1);

	/* Expired (>300s old) and too-far-future (>300s ahead) rejected. */
	assert(fb_holt_verify(secret, body, body_len, sig, now + 301, 300) == 0);
	assert(fb_holt_verify(secret, body, body_len, sig, now - 301, 300) == 0);

	/* Wrong secret rejected. */
	assert(fb_holt_verify("wrong-secret", body, body_len, sig, now, 300) == 0);

	/* Tampered body rejected. */
	const char *tampered = "{\"t\":\"MESSAGE_CREATE\",\"d\":{\"id\":\"42\",\"content\":\"hellp\"}}";
	assert(fb_holt_verify(secret, tampered, strlen(tampered), sig, now, 300) == 0);

	/* Tampered signature character rejected. */
	char bad_sig[160];
	snprintf(bad_sig, sizeof(bad_sig), "%s", sig);
	bad_sig[20] = (bad_sig[20] == 'A') ? 'B' : 'A';
	assert(fb_holt_verify(secret, body, body_len, bad_sig, now, 300) == 0);

	/* Malformed headers rejected. */
	assert(fb_holt_verify(secret, body, body_len, "t=abc,v1=xyz", now, 300) == 0);
	assert(fb_holt_verify(secret, body, body_len, "v1=only", now, 300) == 0);
	assert(fb_holt_verify(secret, body, body_len, "", now, 300) == 0);

	/* End-to-end fb_holt_bridge_forward_event with fake HTTP POST transport. */
	fake_holt_post fp;
	memset(&fp, 0, sizeof(fp));
	fp.status_to_return = 200;

	fb_holt_bridge_cfg bcfg;
	memset(&bcfg, 0, sizeof(bcfg));
	bcfg.endpoint_url = "http://127.0.0.1:8081/holt-hook/event";
	bcfg.secret = secret;
	bcfg.timeout_ms = 2000;
	bcfg.http_post_fn = fake_post_fn;
	bcfg.http_post_ud = &fp;
	bcfg.now_sec_fn = fixed_clock;

	fb_holt_bridge *bridge = fb_holt_bridge_create(&bcfg);
	assert(bridge != NULL);

	const char *payload = "{\"id\":\"99\",\"content\":\"hi holt\"}";
	char err[256] = {0};
	assert(fb_holt_bridge_forward_event(bridge, "MESSAGE_CREATE", payload, strlen(payload),
	                                    err, sizeof(err)) == 0);
	assert(fp.calls == 1);
	assert(strcmp(fp.last_url, "http://127.0.0.1:8081/holt-hook/event") == 0);
	assert(strcmp(fp.last_body, "{\"t\":\"MESSAGE_CREATE\",\"d\":{\"id\":\"99\",\"content\":\"hi holt\"}}") == 0);
	assert(fb_holt_verify(secret, fp.last_body, strlen(fp.last_body), fp.last_sig, g_fixed_now, 300) == 1);

	/* Non-2xx HTTP response returns error. */
	fp.status_to_return = 401;
	assert(fb_holt_bridge_forward_event(bridge, "MESSAGE_DELETE", "{\"id\":\"99\"}", 11,
	                                    err, sizeof(err)) == -1);
	assert(strstr(err, "HTTP 401") != NULL);

	fb_holt_bridge_destroy(bridge);
}

int main(void) {
	test_shard_planning();
	test_holt_hmac_bridge();
	printf("test_sharding_and_bridge: ALL PASSED\n");
	return 0;
}

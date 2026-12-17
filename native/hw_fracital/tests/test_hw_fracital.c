#define _POSIX_C_SOURCE 200809L
#define _DEFAULT_SOURCE

#include "hw_fracital.h"

#include <assert.h>
#include <dlfcn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

static int g_pass = 0;
static int g_fail = 0;

#define CHECK(cond, msg) do { \
	if (!(cond)) { \
		fprintf(stderr, "FAIL: %s (line %d)\n", (msg), __LINE__); \
		g_fail++; \
	} else { \
		g_pass++; \
	} \
} while (0)

static int64_t g_fake_now = 1800000000LL;
static int64_t fake_wall_sec(void *ud) {
	(void)ud;
	return g_fake_now;
}

static void resp_reset(hw_app_http_resp *r) {
	free(r->body);
	memset(r, 0, sizeof(*r));
}

static int resp_has_header(const hw_app_http_resp *r, const char *substr) {
	for (size_t i = 0; i < r->extra_header_count; i++) {
		if (strstr(r->extra_headers[i], substr)) return 1;
	}
	return 0;
}

static const char *resp_find_header(const hw_app_http_resp *r, const char *prefix) {
	size_t plen = strlen(prefix);
	for (size_t i = 0; i < r->extra_header_count; i++) {
		if (strncmp(r->extra_headers[i], prefix, plen) == 0) {
			return r->extra_headers[i] + plen;
		}
	}
	return NULL;
}

static void write_text_file(const char *path, const char *content) {
	FILE *fp = fopen(path, "wb");
	assert(fp != NULL);
	fwrite(content, 1, strlen(content), fp);
	fclose(fp);
}

static void test_ad_hostname_and_redteam(void) {
	char out[256];
	CHECK(fracital_ad_hostname("www.Coopsa.Org:443.", out, sizeof(out)) == 0 &&
	      strcmp(out, "coopsa.org") == 0, "normalize www + port + trailing dot");
	CHECK(fracital_ad_hostname("fracit.al, proxy.internal", out, sizeof(out)) == 0 &&
	      strcmp(out, "fracit.al") == 0, "comma-chained host takes first");
	/* Red-team hostile Host headers */
	CHECK(fracital_ad_hostname("127.0.0.1", out, sizeof(out)) != 0, "reject IPv4");
	CHECK(fracital_ad_hostname("localhost", out, sizeof(out)) != 0, "reject single-label localhost");
	CHECK(fracital_ad_hostname("evil.com\"><script>alert(1)</script>", out, sizeof(out)) != 0, "reject XSS Host");
	CHECK(fracital_ad_hostname("evil.com\r\nX-Injected: 1", out, sizeof(out)) != 0, "reject CRLF Host");
	CHECK(fracital_ad_hostname("-bad.com", out, sizeof(out)) != 0, "reject leading hyphen");
	CHECK(fracital_ad_hostname("a..b.com", out, sizeof(out)) != 0, "reject empty label");
}

static void test_cloak_paths_and_ad_injection(void) {
	char l[128], a[128], e[128];
	CHECK(fracital_cloak_paths("carewell.org", l, sizeof(l), a, sizeof(a), e, sizeof(e)) == 0,
	      "health theme cloak paths");
	CHECK(strncmp(l, "/analytics/t", 12) == 0, "health host gets /analytics/ prefix");
	CHECK(strncmp(a, "/assets/a", 9) == 0, "app path under /assets/a");
	CHECK(strncmp(e, "/assets/e", 9) == 0, "embed path under /assets/e");

	CHECK(fracital_cloak_paths("studyhub.org", l, sizeof(l), NULL, 0, NULL, 0) == 0 &&
	      strncmp(l, "/insights/t", 11) == 0, "study host gets /insights/ prefix");
	CHECK(fracital_cloak_paths("coopsa.org", l, sizeof(l), NULL, 0, NULL, 0) == 0 &&
	      strncmp(l, "/metrics/t", 10) == 0, "generic host gets /metrics/ prefix");

	const char *base_html = "<!doctype html><html><head><title>T</title></head><body>Hi</body></html>";
	size_t len1 = 0;
	char *inj1 = fracital_inject_ad_tag(base_html, strlen(base_html), "coopsa.org", &len1);
	CHECK(inj1 && strstr(inj1, "data-ad-setup") && strstr(inj1, "//js.rev.iq/coopsa.org"),
	      "inject AD_SETUP + rev.iq tag");

	/* Re-injecting on already-tagged HTML must replace, never double AD_SETUP. */
	size_t len2 = 0;
	char *inj2 = fracital_inject_ad_tag(inj1, len1, "fracit.al", &len2);
	CHECK(inj2 && strstr(inj2, "//js.rev.iq/fracit.al") && !strstr(inj2, "//js.rev.iq/coopsa.org"),
	      "rewrite existing rev.iq tag to new host");
	const char *first_setup = strstr(inj2, "data-ad-setup");
	CHECK(first_setup && !strstr(first_setup + 13, "data-ad-setup"),
	      "AD_SETUP is never doubled on rewrite");

	/* Hostile Host header leaves HTML untouched. */
	size_t len3 = 0;
	char *inj3 = fracital_inject_ad_tag(base_html, strlen(base_html), "127.0.0.1", &len3);
	CHECK(inj3 && len3 == strlen(base_html) && strcmp(inj3, base_html) == 0,
	      "IP host does not inject ad tag");

	free(inj1);
	free(inj2);
	free(inj3);
}

static void test_firewall_pow_and_cookie_redteam(void) {
	CHECK(fracital_should_gate_request("GET", "/") == 1, "gate root HTML");
	CHECK(fracital_should_gate_request("GET", "/games") == 1, "gate SPA route");
	CHECK(fracital_should_gate_request("GET", "/health") == 0, "skip /health");
	CHECK(fracital_should_gate_request("GET", "/api/ping") == 0, "skip /api/*");
	CHECK(fracital_should_gate_request("GET", "/_/v") == 0, "skip /_/v");
	CHECK(fracital_should_gate_request("GET", "/pipe/abc123/") == 0, "skip /pipe/*");
	CHECK(fracital_should_gate_request("GET", "/assets/a12345678.html") == 0, "skip /assets/*");
	CHECK(fracital_should_gate_request("GET", "/abcdef012345/_holt/api/rt") == 0, "skip keyed /_holt/");
	CHECK(fracital_should_gate_request("POST", "/") == 0, "skip POST");

	const char *secret = "test_super_secret_key_0123456789abcdef";
	const char *ua_good = "Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0.0.0";
	const char *ua_other = "Mozilla/5.0 (Macintosh; Intel Mac OS X) Safari/605.1.15";
	char cval[224], hdr[280];
	CHECK(fracital_sign_clearance(secret, "0123456789abcdef", g_fake_now + 3600, ua_good,
	                              cval, sizeof(cval)) == 0, "sign clearance cookie");
	snprintf(hdr, sizeof(hdr), "foo=bar; __estrogen_fw=%s; baz=1", cval);
	CHECK(fracital_verify_clearance(secret, hdr, ua_good, g_fake_now) == 1, "valid clearance verifies");
	CHECK(fracital_verify_clearance(secret, hdr, ua_other, g_fake_now) == 0, "UA mismatch rejected");
	CHECK(fracital_verify_clearance(secret, hdr, ua_good, g_fake_now + 7200) == 0, "expired cookie rejected");

	/* Tamper 1 hex char in MAC */
	hdr[strlen(hdr) - 8] = (hdr[strlen(hdr) - 8] == 'a') ? 'b' : 'a';
	CHECK(fracital_verify_clearance(secret, hdr, ua_good, g_fake_now) == 0, "tampered MAC rejected");
}

static void test_full_module_and_dlopen(const char *so_path) {
	/* Create isolated temp fixture for dist/ + cloaks/ + outside secret file for traversal test. */
	char tmp_template[] = "/tmp/hw_fracital_test_XXXXXX";
	char *tmp = mkdtemp(tmp_template);
	assert(tmp != NULL);

	char dist_dir[512], libs_dir[512], cloaks_dir[512], decoy_dir[512], decoy_dist[512];
	char outside_secret[512], symlink_escape[600], p[600];
	snprintf(dist_dir, sizeof(dist_dir), "%s/dist", tmp);
	snprintf(libs_dir, sizeof(libs_dir), "%s/dist/libs", tmp);
	snprintf(cloaks_dir, sizeof(cloaks_dir), "%s/cloaks", tmp);
	snprintf(decoy_dir, sizeof(decoy_dir), "%s/cloaks/coopsa.org", tmp);
	snprintf(decoy_dist, sizeof(decoy_dist), "%s/cloaks/coopsa.org/dist", tmp);
	snprintf(outside_secret, sizeof(outside_secret), "%s/secret.txt", tmp);
	snprintf(symlink_escape, sizeof(symlink_escape), "%s/leak.txt", decoy_dist);

	mkdir(dist_dir, 0755);
	mkdir(libs_dir, 0755);
	mkdir(cloaks_dir, 0755);
	mkdir(decoy_dir, 0755);
	mkdir(decoy_dist, 0755);

	snprintf(p, sizeof(p), "%s/index.html", dist_dir);
	write_text_file(p, "<!doctype html><html><head><title>App</title></head><body><div id=\"root\">APP_SHELL</div></body></html>");
	snprintf(p, sizeof(p), "%s/ld.js", libs_dir);
	write_text_file(p, "console.log('loader');");
	snprintf(p, sizeof(p), "%s/index.html", decoy_dist);
	write_text_file(p, "<!doctype html><html><head><title>Coopsa</title></head><body>DECOY_PAGE</body></html>");
	write_text_file(outside_secret, "TOP_SECRET_DATA");
	assert(symlink(outside_secret, symlink_escape) == 0);

	/* Load real shared object via dlopen + dlsym("hw_app_module_v1") */
	void *dl = dlopen(so_path, RTLD_NOW | RTLD_LOCAL);
	CHECK(dl != NULL, "dlopen libhw_fracital.so");
	hw_app_module_entry_fn entry = NULL;
	*(void **)(&entry) = dlsym(dl, "hw_app_module_v1");
	CHECK(entry != NULL, "dlsym hw_app_module_v1");
	const hw_app_module *mod = entry();
	CHECK(mod && mod->abi_version == HW_APP_ABI_VERSION && strcmp(mod->name, "fracital") == 0,
	      "ABI v1 descriptor matches");

	setenv("CLOAKS_DIR", cloaks_dir, 1);
	setenv("ESTROGEN_FIREWALL_SECRET", "prod_test_secret_0123456789abcdef", 1);
	setenv("NODE_ENV", "production", 1);
	setenv("ESTROGEN_FIREWALL_DEV_GATE", "1", 1);

	hw_app_host_ctx host = {
		.abi_version = HW_APP_ABI_VERSION,
		.wall_sec = fake_wall_sec,
		.arg = dist_dir,
	};
	char err[256] = {0};
	void *st = mod->init(&host, err, sizeof(err));
	CHECK(st != NULL, "mod->init succeeds");

	hw_app_http_resp resp;
	memset(&resp, 0, sizeof(resp));

	/* 1. /health (un-gated even for curl) */
	hw_app_header bot_hdrs[] = { { "User-Agent", "curl/8.5.0" } };
	hw_app_http_req req = { .method = "GET", .path = "/health", .host = "fracit.al",
	                        .headers = bot_hdrs, .header_count = 1 };
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 200 &&
	      strcmp((char *)resp.body, "{\"ok\":true}") == 0 &&
	      resp_has_header(&resp, "Cache-Control: no-store"), "/health 200 ok no-store");
	resp_reset(&resp);

	/* 2. /api/ping OPTIONS + GET */
	req.method = "OPTIONS";
	req.path = "/api/ping";
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 204 &&
	      resp_has_header(&resp, "Access-Control-Allow-Origin: *"), "/api/ping OPTIONS 204 CORS *");
	resp_reset(&resp);

	/* 3. /_/v ad frame + XSS query red-team */
	req.method = "GET";
	req.path = "/_/v";
	req.query = "slot=banner-1&mw=99999&t=bad\"><script>alert(1)</script>";
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 200 &&
	      strstr((char *)resp.body, "data-ad=\"banner-1\"") &&
	      strstr((char *)resp.body, "maxW:1200") &&
	      !strstr((char *)resp.body, "alert(1)"), "/_/v clamps mw and strips XSS tag");
	resp_reset(&resp);

	/* 4. NODE_ENV=production strictly ignores ESTROGEN_FIREWALL_DEV_GATE=1 */
	const char *dev_body = "{\"confirmed\":true}";
	req.method = "POST";
	req.path = "/__estrogen_fw/dev-confirm";
	req.body = (const uint8_t *)dev_body;
	req.body_len = strlen(dev_body);
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 403,
	      "production rejects /__estrogen_fw/dev-confirm even with ESTROGEN_FIREWALL_DEV_GATE=1");
	resp_reset(&resp);

	/* 5. Bot UA on / gets 403 Access denied + X-Ray-ID */
	req.method = "GET";
	req.path = "/";
	req.body = NULL;
	req.body_len = 0;
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 403 &&
	      strstr((char *)resp.body, "Access denied") &&
	      resp_has_header(&resp, "X-Ray-ID: "), "curl blocked with 403 Access denied");
	resp_reset(&resp);

	/* 6. Real browser gets challenge, solves SHA-256 PoW, verifies, and gets __estrogen_fw cookie */
	const char *browser_ua = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0";
	hw_app_header br_hdrs[] = { { "User-Agent", browser_ua } };
	req.headers = br_hdrs;
	req.header_count = 1;
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 403 &&
	      strstr((char *)resp.body, "Just a moment..."), "browser gets challenge interstitial");

	/* Extract challenge attributes from interstitial HTML */
	char ray[32] = {0}, nonce[64] = {0}, sig[80] = {0};
	unsigned int diff = 0;
	long long iat = 0, exp = 0;
	const char *b = (const char *)resp.body;
	assert(sscanf(strstr(b, "data-ray=\""),
	              "data-ray=\"%31[^\"]\" data-nonce=\"%63[^\"]\" data-diff=\"%u\" "
	              "data-iat=\"%lld\" data-exp=\"%lld\" data-sig=\"%79[^\"]\"",
	              ray, nonce, &diff, &iat, &exp, sig) == 6);
	resp_reset(&resp);

	uint64_t counter = 0;
	while (!fracital_sha256_pow_valid(ray, nonce, counter, diff)) counter++;

	char verify_json[512];
	snprintf(verify_json, sizeof(verify_json),
	         "{\"rayId\":\"%s\",\"nonce\":\"%s\",\"difficulty\":%u,"
	         "\"issuedAt\":%lld,\"expiresAt\":%lld,\"signature\":\"%s\",\"counter\":%llu}",
	         ray, nonce, diff, iat, exp, sig, (unsigned long long)counter);
	req.method = "POST";
	req.path = "/__estrogen_fw/verify";
	req.body = (const uint8_t *)verify_json;
	req.body_len = strlen(verify_json);
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 200 &&
	      resp_has_header(&resp, "Set-Cookie: __estrogen_fw="),
	      "valid PoW submission issues __estrogen_fw cookie");

	const char *sc = resp_find_header(&resp, "Set-Cookie: ");
	assert(sc != NULL);
	char cookie_hdr[256] = {0};
	const char *semi = strchr(sc, ';');
	size_t clen = semi ? (size_t)(semi - sc) : strlen(sc);
	assert(clen < sizeof(cookie_hdr));
	memcpy(cookie_hdr, sc, clen);
	cookie_hdr[clen] = '\0';
	resp_reset(&resp);

	/* 7. With clearance cookie on decoy host coopsa.org: plain / returns DECOY_PAGE, never APP_SHELL! */
	hw_app_header cleared_hdrs[] = {
		{ "User-Agent", browser_ua },
		{ "Cookie", cookie_hdr },
	};
	req.method = "GET";
	req.path = "/";
	req.host = "coopsa.org";
	req.headers = cleared_hdrs;
	req.header_count = 2;
	req.body = NULL;
	req.body_len = 0;
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 200 &&
	      strstr((char *)resp.body, "DECOY_PAGE") &&
	      !strstr((char *)resp.body, "APP_SHELL") &&
	      strstr((char *)resp.body, "//js.rev.iq/coopsa.org") &&
	      strstr((char *)resp.body, "/metrics/t"),
	      "decoy plain load serves DECOY_PAGE with ad tag + loader, zero APP_SHELL leak");
	resp_reset(&resp);

	/* 8. Decoy loader + app shell + embed path */
	char loader_p[128], app_p[128], embed_p[128];
	assert(fracital_cloak_paths("coopsa.org", loader_p, sizeof(loader_p),
	                            app_p, sizeof(app_p), embed_p, sizeof(embed_p)) == 0);
	req.path = loader_p;
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 200 &&
	      strstr((char *)resp.body, "var __a0=") && strstr((char *)resp.body, app_p),
	      "decoy loader prepends var __a0=<appPath>");
	resp_reset(&resp);

	req.path = app_p;
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 200 &&
	      strstr((char *)resp.body, "APP_SHELL") && strstr((char *)resp.body, "//js.rev.iq/coopsa.org"),
	      "decoy appPath serves APP_SHELL with decoy ad tag");
	resp_reset(&resp);

	/* 9. Red-team path traversal & symlink escape on decoy host */
	req.path = "/../../secret.txt";
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 400, "dot-dot traversal blocked 400");
	resp_reset(&resp);

	req.path = "/%2e%2e/secret.txt";
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 400, "encoded traversal blocked 400");
	resp_reset(&resp);

	req.path = "/leak.txt";
	CHECK(mod->on_http(st, &req, &resp) == 0, "symlink escape outside decoy root denied");
	resp_reset(&resp);

	/* 10. Direct host fracit.al serves APP_SHELL directly */
	req.host = "fracit.al";
	req.path = "/";
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 200 &&
	      strstr((char *)resp.body, "APP_SHELL") && strstr((char *)resp.body, "//js.rev.iq/fracit.al"),
	      "direct host serves APP_SHELL with fracit.al ad tag");
	resp_reset(&resp);

	/* 11. SIGHUP reload */
	CHECK(mod->on_reload(st, err, sizeof(err)) == 0, "on_reload succeeds cleanly");

	/* 12. Perf microbenchmark: 5,000 clearance verifications + 5,000 /health dispatches */
	struct timespec t0, t1;
	clock_gettime(CLOCK_MONOTONIC, &t0);
	for (int i = 0; i < 5000; i++) {
		req.path = "/health";
		assert(mod->on_http(st, &req, &resp) == 1);
		resp_reset(&resp);
	}
	clock_gettime(CLOCK_MONOTONIC, &t1);
	double health_ms = (double)(t1.tv_sec - t0.tv_sec) * 1000.0 +
	                   (double)(t1.tv_nsec - t0.tv_nsec) / 1e6;

	clock_gettime(CLOCK_MONOTONIC, &t0);
	for (int i = 0; i < 5000; i++) {
		assert(fracital_verify_clearance("prod_test_secret_0123456789abcdef",
		                                 cookie_hdr, browser_ua, g_fake_now) == 1);
	}
	clock_gettime(CLOCK_MONOTONIC, &t1);
	double verify_ms = (double)(t1.tv_sec - t0.tv_sec) * 1000.0 +
	                   (double)(t1.tv_nsec - t0.tv_nsec) / 1e6;
	printf("PERF: /health 5000 reqs in %.2f ms (%.0f req/s) | verify_clearance 5000 in %.2f ms (%.0f ops/s)\n",
	       health_ms, 5000.0 / (health_ms / 1000.0),
	       verify_ms, 5000.0 / (verify_ms / 1000.0));

	mod->destroy(st);
	dlclose(dl);
}

int main(int argc, char **argv) {
	assert(argc >= 2);
	test_ad_hostname_and_redteam();
	test_cloak_paths_and_ad_injection();
	test_firewall_pow_and_cookie_redteam();
	test_full_module_and_dlopen(argv[1]);

	printf("hw_fracital CTest summary: %d passed, %d failed\n", g_pass, g_fail);
	return g_fail == 0 ? 0 : 1;
}

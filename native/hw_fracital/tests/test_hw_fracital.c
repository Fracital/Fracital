#define _POSIX_C_SOURCE 200809L
#define _DEFAULT_SOURCE

#include "hw_fracital.h"

#include <assert.h>
#include <dlfcn.h>
#include <pthread.h>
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

static void resp_init_like_holywisp(hw_app_http_resp *r) {
	memset(r, 0, sizeof(*r));
	r->body = r->inline_body;
	r->body_cap = HW_APP_INLINE_BODY;
	r->file_fd = -1;
}

static void resp_reset(hw_app_http_resp *r) {
	if (r->body && r->body != r->inline_body) {
		free(r->body);
	}
	resp_init_like_holywisp(r);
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
	CHECK(fracital_ad_hostname("127.0.0.1", out, sizeof(out)) != 0, "reject IPv4");
	CHECK(fracital_ad_hostname("localhost", out, sizeof(out)) != 0, "reject single-label localhost");
	CHECK(fracital_ad_hostname("evil.com\"><script>alert(1)</script>", out, sizeof(out)) != 0, "reject XSS Host");
	CHECK(fracital_ad_hostname("evil.com\r\nX-Injected: 1", out, sizeof(out)) != 0, "reject CRLF Host");
	CHECK(fracital_ad_hostname("-bad.com", out, sizeof(out)) != 0, "reject leading hyphen");
	CHECK(fracital_ad_hostname("a..b.com", out, sizeof(out)) != 0, "reject empty label");
}

static void test_cloak_paths_and_injections(void) {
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

	/* Minified HTML without </head> and with unquoted src=//js.rev.iq/fracit.al */
	const char *min_html =
		"<!doctype html><html style=\"background: #1a1a1a;\" lang=en><head>"
		"<meta name=theme-color content=#1a1a1a>"
		"<script data-ad-setup>x=1;</script><script src=//js.rev.iq/fracit.al defer></script>"
		"<body><div id=root class=\"h-full\"></div>";

	size_t len_cfg = 0;
	char *with_cfg = fracital_inject_client_config(min_html, strlen(min_html),
	                                               "/pipe/secret123/", "/abcdef012345/", &len_cfg);
	CHECK(with_cfg && strstr(with_cfg, "window.__FRX_CFG__={\"relay\":\"/pipe/secret123/\",\"talk\":\"/abcdef012345/\"}"),
	      "injectClientConfig injects relay + talk before first <script> when </head> omitted");

	size_t len_ssr = 0;
	char *with_ssr = fracital_inject_ssr_boot(with_cfg, len_cfg,
	                                          "fr_ui=tv=1.cp=0.tp=l.br=l.bg=112233.sf=445566.ac=ff00aa",
	                                          &len_ssr);
	CHECK(with_ssr && strstr(with_ssr, "data-server-shell=\"true\"") &&
	      strstr(with_ssr, "id=\"ssr-boot-vars\"") &&
	      strstr(with_ssr, "--primary:#112233") &&
	      strstr(with_ssr, "--accent:#ff00aa") &&
	      strstr(with_ssr, "background: #112233") &&
	      strstr(with_ssr, "content=#112233"),
	      "injectSsrBoot populates unquoted id=root and injects fr_ui theme vars");

	size_t len_ad = 0;
	char *with_ad = fracital_inject_ad_tag(with_ssr, len_ssr, "coopsa.org", &len_ad);
	CHECK(with_ad && strstr(with_ad, "//js.rev.iq/coopsa.org") &&
	      !strstr(with_ad, "//js.rev.iq/fracit.al"),
	      "injectAdTag rewrites unquoted rev.iq tag on minified HTML");
	const char *first_setup = strstr(with_ad, "data-ad-setup");
	CHECK(first_setup && !strstr(first_setup + 13, "data-ad-setup"),
	      "AD_SETUP is never doubled on minified HTML rewrite");

	free(with_cfg);
	free(with_ssr);
	free(with_ad);
}

static void test_client_real_ip_and_frame_origin(void) {
	char ip[64];
	CHECK(fracital_client_real_ip("203.0.113.42", "198.51.100.7", NULL, NULL, NULL, ip, sizeof(ip)) == 0 &&
	      strcmp(ip, "203.0.113.42") == 0, "x-real-ip wins when public");
	CHECK(fracital_client_real_ip(NULL, "198.51.100.7, 10.0.0.1", NULL, NULL, NULL, ip, sizeof(ip)) == 0 &&
	      strcmp(ip, "198.51.100.7") == 0, "xff skips private right-to-left");
	CHECK(fracital_client_real_ip("::ffff:203.0.113.9", NULL, NULL, NULL, NULL, ip, sizeof(ip)) == 0 &&
	      strcmp(ip, "203.0.113.9") == 0, "unmap ipv4-mapped ipv6");
	CHECK(fracital_client_real_ip("104.16.10.5", NULL, "203.0.113.77", NULL, NULL, ip, sizeof(ip)) == 0 &&
	      strcmp(ip, "203.0.113.77") == 0, "unwrap CF-Connecting-IP when via Cloudflare");
	CHECK(fracital_client_real_ip("172.64.1.2", "1.1.1.1, 203.0.113.88, 172.64.1.2", NULL, NULL, NULL, ip, sizeof(ip)) == 0 &&
	      strcmp(ip, "203.0.113.88") == 0, "xff skips CF edge right-to-left");
	CHECK(fracital_client_real_ip("104.16.10.5", NULL, NULL, NULL, NULL, ip, sizeof(ip)) != 0,
	      "Cloudflare IP alone never returned");
	CHECK(fracital_client_real_ip("127.0.0.1", NULL, NULL, NULL, "::1", ip, sizeof(ip)) != 0,
	      "loopback never returned");

	char fo[256];
	CHECK(fracital_resolve_ad_frame_origin("https://v.fracit.al", "fracital.xyz", "https", fo, sizeof(fo)) == 0 &&
	      strcmp(fo, "https://v.fracit.al") == 0, "explicit AD_FRAME_ORIGIN");
	CHECK(fracital_resolve_ad_frame_origin("https://fracit.al", "fracit.al", "https", fo, sizeof(fo)) != 0,
	      "same-origin AD_FRAME_ORIGIN rejected");
	CHECK(fracital_resolve_ad_frame_origin("v.", "www.coopsa.org:443", "https", fo, sizeof(fo)) == 0 &&
	      strcmp(fo, "https://v.coopsa.org") == 0, "subdomain prefix AD_FRAME_ORIGIN");
	CHECK(fracital_resolve_ad_frame_origin("v", "v.coopsa.org", "https", fo, sizeof(fo)) != 0,
	      "already-prefixed subdomain rejected");
}

static void test_api_crypto_seal_roundtrip(void) {
	uint8_t seed[32];
	CHECK(fracital_decode_wcs_seed("foo=1; wcs=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8; bar=2", seed) == 0,
	      "decode wcs base64url seed");
	for (int i = 0; i < 32; i++) assert(seed[i] == (uint8_t)i);

	const char *pt = "{\"ok\":true,\"cards\":[1,2,3]}";
	uint8_t *frame = NULL, *opened = NULL;
	size_t flen = 0, olen = 0;
	CHECK(fracital_api_seal(seed, (const uint8_t *)pt, strlen(pt), &frame, &flen) == 0 &&
	      flen == 24 + strlen(pt) + 16, "seal produces 24B nonce + ct + 16B tag");
	CHECK(fracital_api_open(seed, frame, flen, &opened, &olen) == 0 &&
	      olen == strlen(pt) && memcmp(opened, pt, olen) == 0,
	      "open recovers exact plaintext");

	/* Flip 1 bit in tag -> must fail auth */
	frame[flen - 1] ^= 0x01;
	uint8_t *bad = NULL;
	size_t blen = 0;
	CHECK(fracital_api_open(seed, frame, flen, &bad, &blen) != 0 && bad == NULL,
	      "tampered Poly1305 tag rejected");

	free(frame);
	free(opened);
}

static void test_firewall_pow_and_cookie_redteam(void) {
	CHECK(fracital_should_gate_request("GET", "/") == 1, "gate root HTML");
	CHECK(fracital_should_gate_request("GET", "/games") == 1, "gate SPA route");
	CHECK(fracital_should_gate_request("GET", "/health") == 0, "skip /health");
	CHECK(fracital_should_gate_request("GET", "/robots.txt") == 0, "skip /robots.txt");
	CHECK(fracital_should_gate_request("GET", "/sitemap.xml") == 0, "skip /sitemap.xml");
	CHECK(fracital_should_gate_request("GET", "/tos") == 0, "skip /tos");
	CHECK(fracital_should_gate_request("GET", "/privacy") == 0, "skip /privacy");
	CHECK(fracital_should_gate_request("GET", "/terms") == 0, "skip /terms");
	CHECK(fracital_should_gate_request("GET", "/blog") == 0, "skip /blog");
	CHECK(fracital_should_gate_request("GET", "/blog/history-backup") == 0, "skip /blog/:slug");
	CHECK(fracital_should_gate_request("GET", "/api/ping") == 0, "skip /api/*");
	CHECK(fracital_should_gate_request("GET", "/_/v") == 0, "skip /_/v");
	CHECK(fracital_should_gate_request("GET", "/pipe/abc123/") == 0, "skip /pipe/*");
	CHECK(fracital_should_gate_request("GET", "/assets/a12345678.html") == 0, "skip /assets/*");
	CHECK(fracital_should_gate_request("GET", "/abcdef012345/_holt/api/rt") == 0, "skip keyed /_holt/");
	CHECK(fracital_should_gate_request("POST", "/") == 0, "skip POST");
	CHECK(fracital_is_bot_ua("Playwright/1.40") == 1, "block Playwright UA");
	CHECK(fracital_is_bot_ua("sqlmap/1.7") == 1, "block sqlmap UA");
	CHECK(fracital_is_bot_ua("Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0.0.0") == 0, "allow browser UA");

	const char *secret = "test_super_secret_key_0123456789abcdef";
	const char *ua_good = "Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0.0.0";
	const char *ua_other = "Mozilla/5.0 (Macintosh; Intel Mac OS X) Safari/605.1.15";
	char cval[224], hdr[280];
	/* Test both seconds and ms timestamps */
	CHECK(fracital_sign_clearance(secret, "0123456789abcdef", (g_fake_now + 3600) * 1000LL, ua_good,
	                              cval, sizeof(cval)) == 0, "sign ms clearance cookie");
	snprintf(hdr, sizeof(hdr), "foo=bar; __estrogen_fw=%s; baz=1", cval);
	CHECK(fracital_verify_clearance(secret, hdr, ua_good, g_fake_now) == 1, "valid ms clearance verifies");
	CHECK(fracital_verify_clearance(secret, hdr, ua_other, g_fake_now) == 0, "UA mismatch rejected");
	CHECK(fracital_verify_clearance(secret, hdr, ua_good, g_fake_now + 7200) == 0, "expired ms cookie rejected");

	hdr[strlen(hdr) - 8] = (hdr[strlen(hdr) - 8] == 'a') ? 'b' : 'a';
	CHECK(fracital_verify_clearance(secret, hdr, ua_good, g_fake_now) == 0, "tampered MAC rejected");
}

typedef struct stress_ctx {
	const hw_app_module *mod;
	void *st;
	const char *cookie_hdr;
	const char *ua;
} stress_ctx;

static void *stress_worker(void *arg) {
	stress_ctx *ctx = (stress_ctx *)arg;
	hw_app_header hdrs[] = {
		{ "User-Agent", ctx->ua },
		{ "Cookie", ctx->cookie_hdr },
	};
	hw_app_http_req req = {
		.method = "GET",
		.path = "/",
		.host = "coopsa.org",
		.headers = hdrs,
		.header_count = 2,
	};
	hw_app_http_resp resp;
	resp_init_like_holywisp(&resp);
	for (int i = 0; i < 200; i++) {
		int rc = ctx->mod->on_http(ctx->st, &req, &resp);
		assert(rc == 1 && resp.status == 200);
		resp_reset(&resp);
	}
	return NULL;
}

static void test_full_module_and_dlopen(const char *so_path) {
	char tmp_template[] = "/tmp/hw_fracital_test_XXXXXX";
	char *tmp = mkdtemp(tmp_template);
	assert(tmp != NULL);

	char dist_dir[512], libs_dir[512], assets_dir[512], vendor_dir[512], vendor_rt[512];
	char cloaks_dir[512], decoy_dir[512], decoy_dist[512];
	char outside_secret[512], symlink_escape[600], p[600];
	snprintf(dist_dir, sizeof(dist_dir), "%s/dist", tmp);
	snprintf(libs_dir, sizeof(libs_dir), "%s/dist/libs", tmp);
	snprintf(assets_dir, sizeof(assets_dir), "%s/dist/assets", tmp);
	snprintf(vendor_dir, sizeof(vendor_dir), "%s/dist/vendor", tmp);
	snprintf(vendor_rt, sizeof(vendor_rt), "%s/dist/vendor/rt", tmp);
	snprintf(cloaks_dir, sizeof(cloaks_dir), "%s/cloaks", tmp);
	snprintf(decoy_dir, sizeof(decoy_dir), "%s/cloaks/coopsa.org", tmp);
	snprintf(decoy_dist, sizeof(decoy_dist), "%s/cloaks/coopsa.org/dist", tmp);
	snprintf(outside_secret, sizeof(outside_secret), "%s/secret.txt", tmp);
	snprintf(symlink_escape, sizeof(symlink_escape), "%s/leak.txt", decoy_dist);

	mkdir(dist_dir, 0755);
	mkdir(libs_dir, 0755);
	mkdir(assets_dir, 0755);
	mkdir(vendor_dir, 0755);
	mkdir(vendor_rt, 0755);
	mkdir(cloaks_dir, 0755);
	mkdir(decoy_dir, 0755);
	mkdir(decoy_dist, 0755);

	snprintf(p, sizeof(p), "%s/index.html", dist_dir);
	write_text_file(p, "<!doctype html><html style=\"background: #1a1a1a;\"><head><meta name=\"robots\" content=\"noindex, nofollow\" /><meta name=theme-color content=#1a1a1a><title>Workspace</title></head><body><div id=root></div></body></html>");
	snprintf(p, sizeof(p), "%s/ld.js", libs_dir);
	write_text_file(p, "console.log('loader');");
	snprintf(p, sizeof(p), "%s/FNXFyU_y.js", assets_dir);
	write_text_file(p, "export default 1;");
	snprintf(p, sizeof(p), "%s/sw.deadbeef.js", vendor_rt);
	write_text_file(p, "self.onfetch=null;");
	snprintf(p, sizeof(p), "%s/sw.js", dist_dir);
	write_text_file(p, "self.oninstall=null;");
	snprintf(p, sizeof(p), "%s/index.html", decoy_dist);
	write_text_file(p, "<!doctype html><html><head><title>Coopsa</title></head><body>DECOY_PAGE</body></html>");
	snprintf(p, sizeof(p), "%s/favicon.svg", decoy_dist);
	write_text_file(p, "<svg></svg>");
	write_text_file(outside_secret, "TOP_SECRET_DATA");
	assert(symlink(outside_secret, symlink_escape) == 0);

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
	setenv("WISP_GATE_KEY", "gatekey99", 1);
	setenv("REWARDED_AD_UNIT", "/123/REWARD", 1);
	setenv("AD_FRAME_ORIGIN", "v.", 1);
	setenv("SPONSOR_CARDS_JSON",
	       "[{\"id\":\"sp1\",\"title\":\"Fast\",\"body\":\"Desc\",\"cta\":\"Go\",\"url\":\"https://example.com\",\"image\":\"https://cdn.example.com/a.png\",\"accent\":\"#7c5cff\",\"placement\":\"inpage\"}]", 1);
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
	resp_init_like_holywisp(&resp);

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

	/* 3. /_/v ad frame + headers + XSS query red-team */
	hw_app_header v_hdrs[] = { { "Origin", "https://fracit.al" } };
	req.method = "GET";
	req.path = "/_/v";
	req.query = "slot=video&mw=99999&t=bad\"><script>alert(1)</script>";
	req.headers = v_hdrs;
	req.header_count = 1;
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 200 &&
	      resp_has_header(&resp, "Origin-Agent-Cluster: ?1") &&
	      resp_has_header(&resp, "X-V-Frame: 1") &&
	      resp_has_header(&resp, "Access-Control-Allow-Origin: https://fracit.al") &&
	      strstr((char *)resp.body, "data-ad=\"video\"") &&
	      strstr((char *)resp.body, "data-ad-size=\"400x225\"") &&
	      strstr((char *)resp.body, "MAX_W=1200") &&
	      strstr((char *)resp.body, "/123/REWARD") &&
	      !strstr((char *)resp.body, "alert(1)"), "/_/v headers, video slot, mw clamp, XSS stripped");
	resp_reset(&resp);

	/* 4. /api/v/cfg plaintext + /api/v/cards sealed with x-frx-crypto: v1 */
	hw_app_header cfg_hdrs[] = { { "X-Real-IP", "203.0.113.55" } };
	req.method = "GET";
	req.path = "/api/v/cfg";
	req.query = NULL;
	req.host = "coopsa.org";
	req.headers = cfg_hdrs;
	req.header_count = 1;
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 200 &&
	      strstr((char *)resp.body, "\"ip\":\"203.0.113.55\"") &&
	      strstr((char *)resp.body, "\"adHost\":\"fracit.al\"") &&
	      strstr((char *)resp.body, "\"frameOrigin\":\"https://v.coopsa.org\"") &&
	      resp_has_header(&resp, "Set-Cookie: wcs="), "/api/v/cfg parity + wcs mint");
	resp_reset(&resp);

	const char *test_seed_b64 = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
	uint8_t test_seed[32];
	for (int i = 0; i < 32; i++) test_seed[i] = (uint8_t)i;
	char wcs_cookie[128];
	snprintf(wcs_cookie, sizeof(wcs_cookie), "wcs=%s", test_seed_b64);
	hw_app_header seal_hdrs[] = {
		{ "Cookie", wcs_cookie },
		{ "x-frx-crypto", "v1" },
	};
	req.path = "/api/v/cards";
	req.headers = seal_hdrs;
	req.header_count = 2;
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 200 &&
	      strcmp(resp.content_type, "application/frx-sealed") == 0 &&
	      resp_has_header(&resp, "x-frx-crypto: v1") &&
	      resp_has_header(&resp, "Vary: x-frx-crypto") &&
	      resp_has_header(&resp, "Cache-Control: private, no-store"),
	      "/api/v/cards sealed with x-frx-crypto: v1");
	uint8_t *opened_cards = NULL;
	size_t opened_len = 0;
	CHECK(fracital_api_open(test_seed, resp.body, resp.body_len, &opened_cards, &opened_len) == 0 &&
	      strstr((char *)opened_cards, "\"id\":\"sp1\"") &&
	      strstr((char *)opened_cards, "\"image\":\"/api/v/img/sp1\""),
	      "sealed /api/v/cards decrypts to expected sponsor cards JSON");
	free(opened_cards);
	resp_reset(&resp);

	req.path = "/api/extensions/filters/doesnotexist";
	req.headers = NULL;
	req.header_count = 0;
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 404, "unknown filter list returns 404");
	resp_reset(&resp);

	/* 5. NODE_ENV=production strictly ignores ESTROGEN_FIREWALL_DEV_GATE=1 */
	const char *dev_body = "{\"confirmed\":true}";
	req.method = "POST";
	req.path = "/__estrogen_fw/dev-confirm";
	req.body = (const uint8_t *)dev_body;
	req.body_len = strlen(dev_body);
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 403,
	      "production rejects /__estrogen_fw/dev-confirm");
	resp_reset(&resp);

	/* 6. Bot UA on / gets 403 Access denied + X-Ray-ID */
	req.method = "GET";
	req.path = "/";
	req.host = "fracit.al";
	req.headers = bot_hdrs;
	req.header_count = 1;
	req.body = NULL;
	req.body_len = 0;
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 403 &&
	      strstr((char *)resp.body, "Access denied") &&
	      resp_has_header(&resp, "X-Ray-ID: "), "curl blocked with 403 Access denied");
	resp_reset(&resp);

	/* 6b. Localhost curl health bypass (127.0.0.1:8080 without X-Forwarded-Host) */
	req.host = "127.0.0.1:8080";
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 200 &&
	      strstr((char *)resp.body, "window.__FRX_CFG__"), "localhost curl bypasses firewall");
	resp_reset(&resp);

	/* 7. Real browser on decoy gets challenge with decoy favicon (/favicon.svg), solves PoW, verifies */
	const char *browser_ua = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0";
	hw_app_header br_hdrs[] = {
		{ "User-Agent", browser_ua },
		{ "Accept", "text/html" },
	};
	req.host = "coopsa.org";
	req.headers = br_hdrs;
	req.header_count = 2;
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 403 &&
	      strstr((char *)resp.body, "Just a moment...") &&
	      strstr((char *)resp.body, "href=\"/favicon.svg\"") &&
	      strstr((char *)resp.body, "class=\"efw-page ") &&
	      strstr((char *)resp.body, "class=\"efw-box ") &&
	      strstr((char *)resp.body, "class=\"efw-spinner-i\"") &&
	      strstr((char *)resp.body, "class=\"efw-checkbox\"") &&
	      strstr((char *)resp.body, "class=\"efw-success-i\"") &&
	      strstr((char *)resp.body, "class=\"efw-fail-i\"") &&
	      strstr((char *)resp.body, "class=\"efw-brand-icon\"") &&
	      strstr((char *)resp.body, "/__estrogen_fw/verify"),
	      "decoy browser challenge includes /favicon.svg + full estrogen widget + inline PoW solver");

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
	         "\"issuedAt\":%lld,\"expiresAt\":%lld,\"signature\":\"%s\",\"counter\":%llu,\"verdict\":\"human\",\"score\":0,\"trusted\":true}",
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

	/* 7b. Replay of same nonce must be rejected 403 */
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 403 &&
	      strstr((char *)resp.body, "replay"), "PoW nonce replay rejected 403");
	resp_reset(&resp);

	/* 8. With clearance cookie on decoy host coopsa.org */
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
	      !strstr((char *)resp.body, "__FRX_CFG__") &&
	      strstr((char *)resp.body, "//js.rev.iq/coopsa.org") &&
	      strstr((char *)resp.body, "/metrics/t") &&
	      resp_has_header(&resp, "Cache-Control: no-cache"),
	      "decoy plain load serves DECOY_PAGE with ad tag + loader, zero app leak");
	resp_reset(&resp);

	char loader_p[128], app_p[128], embed_p[128];
	assert(fracital_cloak_paths("coopsa.org", loader_p, sizeof(loader_p),
	                            app_p, sizeof(app_p), embed_p, sizeof(embed_p)) == 0);
	req.path = loader_p;
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 200 &&
	      strstr((char *)resp.body, "var __a0=") && strstr((char *)resp.body, app_p) &&
	      resp_has_header(&resp, "CDN-Cache-Control: no-store"),
	      "decoy loader prepends var __a0=<appPath> with CDN-Cache-Control: no-store");
	resp_reset(&resp);

	req.path = app_p;
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 200 &&
	      strstr((char *)resp.body, "window.__FRX_CFG__") &&
	      strstr((char *)resp.body, "/pipe/gatekey99/") &&
	      strstr((char *)resp.body, "//js.rev.iq/coopsa.org") &&
	      resp_has_header(&resp, "Set-Cookie: wcs="),
	      "decoy appPath serves app shell with __FRX_CFG__ + wcs + decoy ad tag");
	resp_reset(&resp);

	req.path = embed_p;
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 200 &&
	      strstr((char *)resp.body, "<base href=\"/\">") &&
	      strstr((char *)resp.body, "DECOY_PAGE") &&
	      resp_has_header(&resp, "Cache-Control: no-cache"),
	      "decoy embedPath injects <base href=\"/\">");
	resp_reset(&resp);

	/* 9. Red-team path traversal & symlink escape on decoy host */
	req.path = "/../../secret.txt";
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 400, "dot-dot traversal blocked 400");
	resp_reset(&resp);

	req.path = "/%2e%2e/secret.txt";
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 400, "encoded traversal blocked 400");
	resp_reset(&resp);

	req.path = "/leak.txt";
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 404 &&
	      resp_has_header(&resp, "Cache-Control: no-store") &&
	      !strstr((char *)resp.body, "TOP_SECRET_DATA"),
	      "symlink escape outside decoy root denied with 404 no-store");
	resp_reset(&resp);

	/* 9b. Decoy hosts must return 404 no-store for /tos, /privacy, /blog, and unknown paths (never leak SPA) */
	req.path = "/tos";
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 404 &&
	      resp_has_header(&resp, "Cache-Control: no-store"),
	      "decoy /tos returns 404 no-store (never falls through to SPA)");
	resp_reset(&resp);

	req.path = "/nonexistent-page";
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 404 &&
	      resp_has_header(&resp, "Cache-Control: no-store"),
	      "decoy unknown path returns 404 no-store");
	resp_reset(&resp);

	req.path = "/api/me";
	CHECK(mod->on_http(st, &req, &resp) == 0,
	      "decoy /api/me still falls through to libhw_fracital_bot.so");
	resp_reset(&resp);

	/* 10. Direct host fracit.al `/` and `/index.html` */
	req.host = "fracit.al";
	req.path = "/index.html";
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 200 &&
	      strstr((char *)resp.body, "window.__FRX_CFG__") &&
	      strstr((char *)resp.body, "data-server-shell=\"true\"") &&
	      strstr((char *)resp.body, "//js.rev.iq/fracit.al") &&
	      resp_has_header(&resp, "Cache-Control: no-store") &&
	      resp_has_header(&resp, "Vary: Cookie") &&
	      resp_has_header(&resp, "Set-Cookie: wcs="),
	      "direct host /index.html serves SSR shell + __FRX_CFG__ + ad tag + Vary: Cookie + wcs");
	resp_reset(&resp);

	/* 11. Static asset caching headers */
	req.path = "/vendor/rt/sw.deadbeef.js";
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 200 &&
	      resp_has_header(&resp, "Origin-Agent-Cluster: ?1") &&
	      resp_has_header(&resp, "Cache-Control: public, max-age=31536000, immutable"),
	      "/vendor/rt/ stamped asset gets Origin-Agent-Cluster: ?1 + 1y immutable");
	resp_reset(&resp);

	req.path = "/assets/FNXFyU_y.js";
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 200 &&
	      resp_has_header(&resp, "Cache-Control: public, max-age=31536000, immutable"),
	      "stamped /assets/ chunk gets 1y immutable");
	resp_reset(&resp);

	req.path = "/assets/OLD12345.js";
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 404 &&
	      resp_has_header(&resp, "Cache-Control: no-store"),
	      "missing /assets/ chunk returns 404 with no-store");
	resp_reset(&resp);

	req.path = "/sw.js";
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 200 &&
	      resp_has_header(&resp, "Cache-Control: public, max-age=300, must-revalidate"),
	      "/sw.js gets max-age=300, must-revalidate");
	resp_reset(&resp);

	/* 12. Fallthrough to libhw_fracital_bot.so for /api/me, /api/music/health, /tos, /blog, /sitemap.xml */
	req.path = "/api/me";
	CHECK(mod->on_http(st, &req, &resp) == 0, "/api/me falls through to bot module");
	req.path = "/api/music/health";
	CHECK(mod->on_http(st, &req, &resp) == 0, "/api/music/health falls through to bot module");
	req.path = "/tos";
	CHECK(mod->on_http(st, &req, &resp) == 0, "/tos falls through to bot module");
	req.path = "/blog";
	CHECK(mod->on_http(st, &req, &resp) == 0, "/blog falls through to bot module");
	req.path = "/sitemap.xml";
	CHECK(mod->on_http(st, &req, &resp) == 0, "/sitemap.xml falls through to bot module");

	/* 12b. SEO: /robots.txt, crawler SSR landing page, cleared head injection, byod noindex, decoy isolation */
	req.host = "fracit.al";
	req.path = "/robots.txt";
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 200 &&
	      strstr((char *)resp.body, "Allow: /") &&
	      strstr((char *)resp.body, "Disallow: /pipe/") &&
	      strstr((char *)resp.body, "Sitemap: https://fracit.al/sitemap.xml"),
	      "fracit.al /robots.txt allows crawl and advertises sitemap");
	resp_reset(&resp);

	req.host = "byod.fracit.al";
	req.path = "/robots.txt";
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 200 &&
	      strstr((char *)resp.body, "Disallow: /") &&
	      resp_has_header(&resp, "X-Robots-Tag: noindex, nofollow"),
	      "byod.fracit.al /robots.txt stays disallowed");
	resp_reset(&resp);

	req.host = "fracit.al";
	req.path = "/index.html";
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 200 &&
	      strstr((char *)resp.body, "content=\"index, follow") &&
	      strstr((char *)resp.body, "rel=\"canonical\" href=\"https://fracit.al/\"") &&
	      strstr((char *)resp.body, "og:title") &&
	      strstr((char *)resp.body, "application/ld+json") &&
	      !strstr((char *)resp.body, "noindex"),
	      "cleared direct host /index.html injects index/follow, canonical, OG, and JSON-LD");
	resp_reset(&resp);

	req.host = "byod.fracit.al";
	req.path = "/index.html";
	CHECK(mod->on_http(st, &req, &resp) == 1 && resp.status == 200 &&
	      strstr((char *)resp.body, "noindex") &&
	      resp_has_header(&resp, "X-Robots-Tag: noindex, nofollow"),
	      "byod.fracit.al /index.html keeps noindex");
	resp_reset(&resp);

	hw_app_header gbot_hdrs[] = {
		{ "user-agent", "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" }
	};
	hw_app_http_req gbot_req = {
		.method = "GET",
		.host = "fracit.al",
		.path = "/",
		.headers = gbot_hdrs,
		.header_count = 1,
	};
	CHECK(mod->on_http(st, &gbot_req, &resp) == 1 && resp.status == 200 &&
	      strstr((char *)resp.body, "<title>Fracital - Browser Workspace") &&
	      strstr((char *)resp.body, "rel=\"canonical\" href=\"https://fracit.al/\"") &&
	      strstr((char *)resp.body, "application/ld+json") &&
	      !strstr((char *)resp.body, "/pipe/") &&
	      !strstr((char *)resp.body, "__FRX_CFG__") &&
	      !resp_has_header(&resp, "Set-Cookie: wcs="),
	      "Googlebot on fracit.al gets SSR SEO page with no WISP_GATE_KEY or wcs");
	resp_reset(&resp);

	gbot_req.host = "catamounthealth.org";
	CHECK(mod->on_http(st, &gbot_req, &resp) == 1 && resp.status == 403 &&
	      !strstr((char *)resp.body, "Fracital"),
	      "Googlebot on decoy host stays gated with zero Fracital leak");
	resp_reset(&resp);

	gbot_req.host = "fracit.al";
	hw_app_header curl_hdrs[] = { { "user-agent", "curl/8.5.0" } };
	gbot_req.headers = curl_hdrs;
	CHECK(mod->on_http(st, &gbot_req, &resp) == 1 && resp.status == 403 &&
	      strstr((char *)resp.body, "Access denied"),
	      "curl/ UA on fracit.al stays 403 Access denied");
	resp_reset(&resp);

	CHECK(fracital_is_search_crawler_ua("Discordbot/2.0; +https://discordapp.com") == 1,
	      "Discordbot recognized as crawler");
	CHECK(fracital_is_search_crawler_ua("curl/8.5.0") == 0,
	      "curl not recognized as crawler");
	CHECK(fracital_is_search_crawler_ua("HeadlessChrome/120.0") == 0,
	      "HeadlessChrome not recognized as crawler");

	/* 13. Multi-threaded read + SIGHUP reload stress test */
	stress_ctx sctx = { .mod = mod, .st = st, .cookie_hdr = cookie_hdr, .ua = browser_ua };
	pthread_t tids[4];
	for (int i = 0; i < 4; i++) assert(pthread_create(&tids[i], NULL, stress_worker, &sctx) == 0);
	for (int i = 0; i < 10; i++) {
		CHECK(mod->on_reload(st, err, sizeof(err)) == 0, "concurrent on_reload succeeds");
	}
	for (int i = 0; i < 4; i++) assert(pthread_join(tids[i], NULL) == 0);

	/* 14. Perf microbenchmark */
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
	test_cloak_paths_and_injections();
	test_client_real_ip_and_frame_origin();
	test_api_crypto_seal_roundtrip();
	test_firewall_pow_and_cookie_redteam();
	test_full_module_and_dlopen(argv[1]);

	printf("hw_fracital CTest summary: %d passed, %d failed\n", g_pass, g_fail);
	return g_fail == 0 ? 0 : 1;
}

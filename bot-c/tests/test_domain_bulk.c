/*
 * test_domain_bulk.c - Unit and fake-DB/Redis integration tests for
 * domain_core.c (normalization, bulk parsing, reserved/protected zones,
 * ownership/anti-squatting, privacy-safe refusals, and bulk DB/Redis helpers).
 */
#define _POSIX_C_SOURCE 200809L

#include "domain_core.h"

#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* ---- Minimal in-memory fake Postgres + Redis backend ---- */

#define FAKE_MAX_ROWS  128
#define FAKE_MAX_REDIS 128

typedef struct fake_row {
	int used;
	char domain[FB_DOMAIN_MAX];
	char site[32];
	char brand[FB_BRAND_MAX];
	char owner_id[FB_ID_MAX]; /* "" means NULL */
	char added_by[FB_ID_MAX];
	int64_t added_at;
	int64_t updated_at;
} fake_row;

typedef struct fake_redis_kv {
	int used;
	char key[64];
	char field[FB_DOMAIN_MAX];
	char val[64];
} fake_redis_kv;

typedef struct fake_backend {
	fake_row rows[FAKE_MAX_ROWS];
	fake_redis_kv redis[FAKE_MAX_REDIS];
	int redis_set_calls;
	int redis_del_calls;
	int64_t clock_sec;
} fake_backend;

static char *dup_str(const char *s) {
	if (!s) return NULL;
	size_t n = strlen(s);
	char *p = malloc(n + 1);
	assert(p != NULL);
	memcpy(p, s, n + 1);
	return p;
}

static void pg_append_row(hw_app_pg_result *out, const char *const *cols, size_t ncols) {
	hw_app_pg_row *nr = realloc(out->rows, (out->row_count + 1) * sizeof(*nr));
	assert(nr != NULL);
	out->rows = nr;
	hw_app_pg_row *r = &out->rows[out->row_count];
	r->cols = calloc(ncols, sizeof(char *));
	assert(r->cols != NULL);
	r->col_count = ncols;
	for (size_t i = 0; i < ncols; i++) {
		r->cols[i] = cols[i] ? dup_str(cols[i]) : NULL;
	}
	out->row_count++;
	out->col_count = ncols;
}

static void pg_append_route(hw_app_pg_result *out, const fake_row *fr) {
	char t1[32], t2[32];
	snprintf(t1, sizeof(t1), "%lld", (long long)fr->added_at);
	snprintf(t2, sizeof(t2), "%lld", (long long)fr->updated_at);
	const char *cols[7] = {
		fr->domain,
		fr->site,
		fr->brand,
		fr->owner_id[0] ? fr->owner_id : NULL,
		fr->added_by[0] ? fr->added_by : NULL,
		t1,
		t2
	};
	pg_append_row(out, cols, 7);
}

/* Parse PostgreSQL text[] literal {"a","b"} into items[]. */
static size_t parse_pg_array(const char *lit, char items[][FB_DOMAIN_MAX], size_t max_items) {
	if (!lit || lit[0] != '{') return 0;
	size_t count = 0;
	const char *p = lit + 1;
	while (*p && *p != '}' && count < max_items) {
		while (*p == ',' || *p == ' ') p++;
		if (*p == '}' || !*p) break;
		size_t n = 0;
		if (*p == '"') {
			p++;
			while (*p && *p != '"') {
				if (*p == '\\' && p[1]) p++;
				if (n + 1 < FB_DOMAIN_MAX) items[count][n++] = *p;
				p++;
			}
			if (*p == '"') p++;
		} else {
			while (*p && *p != ',' && *p != '}') {
				if (n + 1 < FB_DOMAIN_MAX) items[count][n++] = *p;
				p++;
			}
		}
		items[count][n] = '\0';
		count++;
	}
	return count;
}

static int in_list(const char *s, char items[][FB_DOMAIN_MAX], size_t count) {
	for (size_t i = 0; i < count; i++) {
		if (strcmp(s, items[i]) == 0) return 1;
	}
	return 0;
}

/* Match SQL LIKE pattern "%.<escaped_domain>". */
static int match_suffix_like(const char *domain, const char *pattern) {
	if (!domain || !pattern || pattern[0] != '%') return 0;
	char unesc[FB_DOMAIN_MAX];
	size_t n = 0;
	for (const char *p = pattern + 1; *p && n + 1 < sizeof(unesc); p++) {
		if (*p == '\\' && p[1]) p++;
		unesc[n++] = *p;
	}
	unesc[n] = '\0';
	size_t dlen = strlen(domain);
	if (dlen <= n) return 0;
	return strcmp(domain + (dlen - n), unesc) == 0;
}

static int fake_pg_exec(void *impl, const char *sql, int nparams,
                        const char *const *params, hw_app_pg_result *out) {
	fake_backend *fb = (fake_backend *)impl;
	memset(out, 0, sizeof(*out));

	if (strstr(sql, "SELECT COUNT(*)::int FROM link_route WHERE owner_id = $1")) {
		assert(nparams == 1);
		int cnt = 0;
		for (int i = 0; i < FAKE_MAX_ROWS; i++) {
			if (fb->rows[i].used && strcmp(fb->rows[i].owner_id, params[0]) == 0) {
				cnt++;
			}
		}
		char buf[32];
		snprintf(buf, sizeof(buf), "%d", cnt);
		const char *cols[1] = { buf };
		pg_append_row(out, cols, 1);
		return 0;
	}

	if (strstr(sql, "SELECT domain FROM link_route WHERE domain LIKE $1 AND owner_id IS DISTINCT FROM $2")) {
		assert(nparams == 2);
		for (int i = 0; i < FAKE_MAX_ROWS; i++) {
			if (!fb->rows[i].used) continue;
			if (!match_suffix_like(fb->rows[i].domain, params[0])) continue;
			int same_owner = (params[1] && fb->rows[i].owner_id[0] &&
			                  strcmp(fb->rows[i].owner_id, params[1]) == 0);
			if (!same_owner) {
				const char *cols[1] = { fb->rows[i].domain };
				pg_append_row(out, cols, 1);
				return 0;
			}
		}
		return 0;
	}

	if (strstr(sql, "INSERT INTO link_route")) {
		assert(nparams == 5);
		for (int i = 0; i < FAKE_MAX_ROWS; i++) {
			if (!fb->rows[i].used) {
				fake_row *r = &fb->rows[i];
				memset(r, 0, sizeof(*r));
				r->used = 1;
				snprintf(r->domain, sizeof(r->domain), "%s", params[0]);
				snprintf(r->site, sizeof(r->site), "%s", params[1]);
				snprintf(r->brand, sizeof(r->brand), "%s", params[2]);
				if (params[3]) snprintf(r->owner_id, sizeof(r->owner_id), "%s", params[3]);
				if (params[4]) snprintf(r->added_by, sizeof(r->added_by), "%s", params[4]);
				r->added_at = fb->clock_sec;
				r->updated_at = fb->clock_sec;
				pg_append_route(out, r);
				return 0;
			}
		}
		snprintf(out->err, sizeof(out->err), "fake table full");
		return -1;
	}

	if (strstr(sql, "UPDATE link_route SET site = $2, owner_id = $3, added_by = $4")) {
		assert(nparams == 4);
		for (int i = 0; i < FAKE_MAX_ROWS; i++) {
			if (fb->rows[i].used && strcmp(fb->rows[i].domain, params[0]) == 0) {
				fake_row *r = &fb->rows[i];
				snprintf(r->site, sizeof(r->site), "%s", params[1]);
				if (params[2]) snprintf(r->owner_id, sizeof(r->owner_id), "%s", params[2]);
				else r->owner_id[0] = '\0';
				if (params[3]) snprintf(r->added_by, sizeof(r->added_by), "%s", params[3]);
				r->updated_at = fb->clock_sec;
				pg_append_route(out, r);
				return 0;
			}
		}
		return 0;
	}

	if (strstr(sql, "UPDATE link_route SET site = $2, added_by = $3, updated_at = NOW() WHERE domain = ANY($1::text[])")) {
		assert(nparams == 3);
		char items[64][FB_DOMAIN_MAX];
		size_t nitems = parse_pg_array(params[0], items, 64);
		for (int i = 0; i < FAKE_MAX_ROWS; i++) {
			if (fb->rows[i].used && in_list(fb->rows[i].domain, items, nitems)) {
				snprintf(fb->rows[i].site, sizeof(fb->rows[i].site), "%s", params[1]);
				snprintf(fb->rows[i].added_by, sizeof(fb->rows[i].added_by), "%s", params[2]);
				fb->rows[i].updated_at = fb->clock_sec;
				pg_append_route(out, &fb->rows[i]);
			}
		}
		return 0;
	}

	if (strstr(sql, "DELETE FROM link_route WHERE domain = ANY($1::text[])")) {
		assert(nparams == 1);
		char items[64][FB_DOMAIN_MAX];
		size_t nitems = parse_pg_array(params[0], items, 64);
		for (int i = 0; i < FAKE_MAX_ROWS; i++) {
			if (fb->rows[i].used && in_list(fb->rows[i].domain, items, nitems)) {
				fb->rows[i].used = 0;
			}
		}
		return 0;
	}

	if (strstr(sql, "FROM link_route WHERE domain = ANY($1::text[])")) {
		assert(nparams == 1);
		char items[64][FB_DOMAIN_MAX];
		size_t nitems = parse_pg_array(params[0], items, 64);
		for (int i = 0; i < FAKE_MAX_ROWS; i++) {
			if (fb->rows[i].used && in_list(fb->rows[i].domain, items, nitems)) {
				pg_append_route(out, &fb->rows[i]);
			}
		}
		return 0;
	}

	if (strstr(sql, "FROM link_route WHERE owner_id = $1 ORDER BY domain")) {
		assert(nparams == 1);
		for (int i = 0; i < FAKE_MAX_ROWS; i++) {
			if (fb->rows[i].used && strcmp(fb->rows[i].owner_id, params[0]) == 0) {
				pg_append_route(out, &fb->rows[i]);
			}
		}
		return 0;
	}

	snprintf(out->err, sizeof(out->err), "unhandled SQL in fake PG: %.120s", sql);
	return -1;
}

static int fake_redis_hset_batch(void *ud, const char *key, const char *const *fields,
                                 const char *const *vals, size_t count) {
	fake_backend *fb = (fake_backend *)ud;
	fb->redis_set_calls++;
	for (size_t i = 0; i < count; i++) {
		int updated = 0;
		for (int j = 0; j < FAKE_MAX_REDIS; j++) {
			if (fb->redis[j].used && strcmp(fb->redis[j].key, key) == 0 &&
			    strcmp(fb->redis[j].field, fields[i]) == 0) {
				snprintf(fb->redis[j].val, sizeof(fb->redis[j].val), "%s", vals[i]);
				updated = 1;
				break;
			}
		}
		if (!updated) {
			for (int j = 0; j < FAKE_MAX_REDIS; j++) {
				if (!fb->redis[j].used) {
					fb->redis[j].used = 1;
					snprintf(fb->redis[j].key, sizeof(fb->redis[j].key), "%s", key);
					snprintf(fb->redis[j].field, sizeof(fb->redis[j].field), "%s", fields[i]);
					snprintf(fb->redis[j].val, sizeof(fb->redis[j].val), "%s", vals[i]);
					break;
				}
			}
		}
	}
	return 0;
}

static int fake_redis_hdel_batch(void *ud, const char *key, const char *const *fields, size_t count) {
	fake_backend *fb = (fake_backend *)ud;
	fb->redis_del_calls++;
	for (size_t i = 0; i < count; i++) {
		for (int j = 0; j < FAKE_MAX_REDIS; j++) {
			if (fb->redis[j].used && strcmp(fb->redis[j].key, key) == 0 &&
			    strcmp(fb->redis[j].field, fields[i]) == 0) {
				fb->redis[j].used = 0;
			}
		}
	}
	return 0;
}

static const char *fake_redis_lookup(const fake_backend *fb, const char *field) {
	for (int j = 0; j < FAKE_MAX_REDIS; j++) {
		if (fb->redis[j].used && strcmp(fb->redis[j].key, FB_ROUTE_KEY) == 0 &&
		    strcmp(fb->redis[j].field, field) == 0) {
			return fb->redis[j].val;
		}
	}
	return NULL;
}

/* ---- Test cases ---- */

static void test_normalize_domain(void) {
	char out[FB_DOMAIN_MAX];

	assert(fb_normalize_domain("  <https://WWW.Example.COM:8443/a/b?x=1#top>  ", out, sizeof(out)) == 0);
	assert(strcmp(out, "example.com") == 0);

	assert(fb_normalize_domain("*.Sub.My-Site.ORG.", out, sizeof(out)) == 0);
	assert(strcmp(out, "sub.my-site.org") == 0);

	/* Keep www.com intact because no second dot follows www. */
	assert(fb_normalize_domain("www.com", out, sizeof(out)) == 0);
	assert(strcmp(out, "www.com") == 0);

	assert(fb_normalize_domain("http://alpha.beta.gamma.net/", out, sizeof(out)) == 0);
	assert(strcmp(out, "alpha.beta.gamma.net") == 0);

	/* Reject invalid inputs. */
	assert(fb_normalize_domain(NULL, out, sizeof(out)) == -1);
	assert(fb_normalize_domain("", out, sizeof(out)) == -1);
	assert(fb_normalize_domain("localhost", out, sizeof(out)) == -1);
	assert(fb_normalize_domain("127.0.0.1", out, sizeof(out)) == -1);
	assert(fb_normalize_domain("https://[::1]/", out, sizeof(out)) == -1);
	assert(fb_normalize_domain("user:pass@example.com", out, sizeof(out)) == -1);
	assert(fb_normalize_domain("ftp://example.com", out, sizeof(out)) == -1);
	assert(fb_normalize_domain("example.com:notaport", out, sizeof(out)) == -1);
	assert(fb_normalize_domain("__ready", out, sizeof(out)) == -1);
	assert(fb_normalize_domain("bad..example.com", out, sizeof(out)) == -1);
	assert(fb_normalize_domain("-bad.example.com", out, sizeof(out)) == -1);
	assert(fb_normalize_domain("example.123", out, sizeof(out)) == -1);
}

static void test_parse_domain_input(void) {
	const char *input =
		"# header comment\n"
		"one.example.org\n"
		"two.example.org stomp # inline comment\n"
		"three.example.org -> holy\n"
		"four.example.org => splash\n"
		"five.example.org, abstract\n"
		"six.example.org; seven.example.org\n"
		"one.example.org abstract\n" /* dedupe: later wins */
		"notadomain\n"
		"1.2.3.4\n";

	fb_parsed_domains parsed;
	assert(fb_parse_domain_input(input, FB_SITE_FRACITAL, &parsed) == 0);
	assert(parsed.entry_count == 7);
	assert(strcmp(parsed.entries[0].domain, "one.example.org") == 0);
	assert(parsed.entries[0].site == FB_SITE_ABSTRACT); /* later wins */
	assert(strcmp(parsed.entries[1].domain, "two.example.org") == 0);
	assert(parsed.entries[1].site == FB_SITE_STOMP);
	assert(strcmp(parsed.entries[2].domain, "three.example.org") == 0);
	assert(parsed.entries[2].site == FB_SITE_HOLY);
	assert(strcmp(parsed.entries[3].domain, "four.example.org") == 0);
	assert(parsed.entries[3].site == FB_SITE_SPLASH);
	assert(strcmp(parsed.entries[4].domain, "five.example.org") == 0);
	assert(parsed.entries[4].site == FB_SITE_ABSTRACT);
	assert(strcmp(parsed.entries[5].domain, "six.example.org") == 0);
	assert(parsed.entries[5].site == FB_SITE_FRACITAL);
	assert(strcmp(parsed.entries[6].domain, "seven.example.org") == 0);
	assert(parsed.entries[6].site == FB_SITE_FRACITAL);

	assert(parsed.invalid_count == 2);
	fb_parsed_domains_free(&parsed);
}

static void test_reserved_domains(void) {
	const char *extra_zones[] = { "cloak-zone.org" };
	char reason[FB_REASON_MAX];

	/* Reserved TLDs blocked for both non-staff and staff. */
	assert(fb_is_reserved_domain("app.local", 0, extra_zones, 1, reason, sizeof(reason)) == 1);
	assert(fb_is_reserved_domain("app.internal", 1, extra_zones, 1, reason, sizeof(reason)) == 1);
	assert(fb_is_reserved_domain("foo.localhost", 0, extra_zones, 1, reason, sizeof(reason)) == 1);
	assert(fb_is_reserved_domain("foo.test", 1, extra_zones, 1, reason, sizeof(reason)) == 1);

	/* Shared dynamic-DNS apex blocked, but subdomain allowed. */
	assert(fb_is_reserved_domain("duckdns.org", 0, extra_zones, 1, reason, sizeof(reason)) == 1);
	assert(fb_is_reserved_domain("mybox.duckdns.org", 0, extra_zones, 1, reason, sizeof(reason)) == 0);
	assert(fb_is_reserved_domain("pages.dev", 1, extra_zones, 1, reason, sizeof(reason)) == 1);
	assert(fb_is_reserved_domain("mysite.pages.dev", 0, extra_zones, 1, reason, sizeof(reason)) == 0);

	/* Core & extra protected zones blocked for non-staff, allowed for staff. */
	assert(fb_is_reserved_domain("fracit.al", 0, extra_zones, 1, reason, sizeof(reason)) == 1);
	assert(fb_is_reserved_domain("sub.fracit.al", 0, extra_zones, 1, reason, sizeof(reason)) == 1);
	assert(fb_is_reserved_domain("fracit.al", 1, extra_zones, 1, reason, sizeof(reason)) == 0);
	assert(fb_is_reserved_domain("sub.cloak-zone.org", 0, extra_zones, 1, reason, sizeof(reason)) == 1);
	assert(fb_is_reserved_domain("sub.cloak-zone.org", 1, extra_zones, 1, reason, sizeof(reason)) == 0);

	/* Normal user domain allowed. */
	assert(fb_is_reserved_domain("study-portal.org", 0, extra_zones, 1, reason, sizeof(reason)) == 0);
}

static void test_ownership_and_privacy(void) {
	fb_route_actor alice = { .user_id = "111111111111111111", .brand_key = "fracital", .is_staff = 0 };
	fb_route_actor bob   = { .user_id = "222222222222222222", .brand_key = "fracital", .is_staff = 0 };
	fb_route_actor staff_f = { .user_id = "333333333333333333", .brand_key = "fracital", .is_staff = 1 };
	fb_route_actor staff_a = { .user_id = "444444444444444444", .brand_key = "abstract", .is_staff = 1 };

	fb_link_route alice_route = {
		.domain = "alice.org",
		.site = FB_SITE_FRACITAL,
		.brand = "fracital",
		.owner_id = "111111111111111111",
		.added_by = "111111111111111111"
	};
	fb_link_route server_route = {
		.domain = "server-owned.org",
		.site = FB_SITE_FRACITAL,
		.brand = "fracital",
		.owner_id = "",
		.added_by = "333333333333333333"
	};

	assert(fb_can_manage_route(&alice, &alice_route) == 1);
	assert(fb_can_manage_route(&bob, &alice_route) == 0);
	assert(fb_can_manage_route(&staff_f, &alice_route) == 1);
	assert(fb_can_manage_route(&staff_a, &alice_route) == 0);
	assert(fb_can_manage_route(&alice, &server_route) == 0);
	assert(fb_can_manage_route(&staff_f, &server_route) == 1);
	assert(fb_can_manage_route(&staff_a, &server_route) == 0);

	/* Decide claim: own exact, subdomain under own, foreign, anti-squatting, staff. */
	fb_claim_decision d;
	d = fb_decide_actor_claim(&alice, "alice.org", &alice_route, 1, 0);
	assert(d.kind == FB_CLAIM_OWN);

	d = fb_decide_actor_claim(&alice, "sub.alice.org", &alice_route, 1, 0);
	assert(d.kind == FB_CLAIM_NEW);

	d = fb_decide_actor_claim(&bob, "alice.org", &alice_route, 1, 0);
	assert(d.kind == FB_CLAIM_FOREIGN);

	d = fb_decide_actor_claim(&bob, "sub.alice.org", &alice_route, 1, 0);
	assert(d.kind == FB_CLAIM_FOREIGN);

	/* Anti-squatting: claiming parent when a foreign child exists. */
	d = fb_decide_actor_claim(&bob, "shared-parent.org", NULL, 0, 1);
	assert(d.kind == FB_CLAIM_FOREIGN_CHILD);

	/* Staff can override anti-squatting and moderate same-brand routes. */
	d = fb_decide_actor_claim(&staff_f, "shared-parent.org", NULL, 0, 1);
	assert(d.kind == FB_CLAIM_NEW);
	d = fb_decide_actor_claim(&staff_f, "alice.org", &alice_route, 1, 0);
	assert(d.kind == FB_CLAIM_OWN);

	/* Privacy check: fb_owned_elsewhere must NEVER leak Discord user IDs. */
	char msg[256];
	fb_owned_elsewhere("alice.org", &alice_route, "Fracital", msg, sizeof(msg));
	assert(strstr(msg, "another user") != NULL);
	assert(strstr(msg, alice_route.owner_id) == NULL);

	fb_owned_elsewhere("sub.alice.org", &alice_route, "Fracital", msg, sizeof(msg));
	assert(strstr(msg, "falls under") != NULL);
	assert(strstr(msg, alice_route.owner_id) == NULL);

	fb_owned_elsewhere("server-owned.org", &server_route, "Fracital", msg, sizeof(msg));
	assert(strstr(msg, "Fracital server") != NULL);
}

static void test_bulk_db_and_redis(void) {
	fake_backend fb;
	memset(&fb, 0, sizeof(fb));
	fb.clock_sec = 1700000000;

	hw_app_pg_ops pg_ops = {
		.exec_params = fake_pg_exec,
		.stats = NULL,
		.destroy = NULL
	};
	hw_app_pg_pool pg_pool = {
		.impl = &fb,
		.ops = &pg_ops,
		.owns_impl = 0
	};
	hw_app_host_ctx hw;
	memset(&hw, 0, sizeof(hw));
	hw.abi_version = HW_APP_ABI_VERSION;
	hw.pg = &pg_pool;

	fb_host_api host;
	memset(&host, 0, sizeof(host));
	host.abi_version = FRACITAL_BOT_ABI_VERSION;
	host.hw = &hw;
	host.max_user_routes = 3;
	host.host_ud = &fb;
	host.redis_hset_batch = fake_redis_hset_batch;
	host.redis_hdel_batch = fake_redis_hdel_batch;

	fb_route_actor alice = { .user_id = "111", .brand_key = "fracital", .is_staff = 0 };
	fb_route_actor bob   = { .user_id = "222", .brand_key = "fracital", .is_staff = 0 };

	/* 1. Alice claims 3 domains (parent + child + reserved + quota overflow). */
	fb_domain_entry alice_entries[] = {
		{ .domain = "sub.school.org", .site = FB_SITE_STOMP },
		{ .domain = "school.org",     .site = FB_SITE_FRACITAL },
		{ .domain = "fracit.al",      .site = FB_SITE_FRACITAL }, /* reserved */
		{ .domain = "extra1.org",     .site = FB_SITE_HOLY },
		{ .domain = "z.extra2.org",   .site = FB_SITE_SPLASH }    /* quota exceeded (max=3) */
	};
	fb_bulk_claim_result cr;
	assert(fb_bulk_claim_routes(&host, &alice, alice_entries, 5, NULL, 0, &cr) == 0);
	assert(cr.added_count == 3);
	assert(cr.reserved_count == 1);
	assert(cr.quota_exceeded_count == 1);
	assert(strcmp(cr.quota_exceeded[0], "z.extra2.org") == 0);
	assert(fb.redis_set_calls == 1);
	assert(strcmp(fake_redis_lookup(&fb, "school.org"), "fracital") == 0);
	assert(strcmp(fake_redis_lookup(&fb, "sub.school.org"), "stomp") == 0);
	assert(strcmp(fake_redis_lookup(&fb, "extra1.org"), "holy") == 0);
	fb_bulk_claim_result_free(&cr);

	/* 2. Bob tries to claim Alice's domain, a subdomain under Alice, and a parent over Alice's child. */
	fb_domain_entry bob_entries[] = {
		{ .domain = "school.org",      .site = FB_SITE_ABSTRACT }, /* foreign exact */
		{ .domain = "x.school.org",    .site = FB_SITE_ABSTRACT }, /* foreign parent */
		{ .domain = "bob-own.org",     .site = FB_SITE_SPLASH }    /* allowed */
	};
	assert(fb_bulk_claim_routes(&host, &bob, bob_entries, 3, NULL, 0, &cr) == 0);
	assert(cr.added_count == 1);
	assert(cr.foreign_count == 2);
	assert(strcmp(fake_redis_lookup(&fb, "bob-own.org"), "splash") == 0);
	fb_bulk_claim_result_free(&cr);

	/* 3. Alice bulk-modifies school.org and bob-own.org (foreign) + missing.org. */
	const char *mod_doms[] = { "school.org", "bob-own.org", "missing.org" };
	fb_bulk_modify_result mr;
	assert(fb_bulk_modify_routes(&host, &alice, mod_doms, 3, 0, FB_SITE_NONE,
	                             FB_SCOPE_MINE, FB_SITE_ABSTRACT, &mr) == 0);
	assert(mr.changed_count == 1);
	assert(strcmp(mr.changed[0].route.domain, "school.org") == 0);
	assert(mr.changed[0].route.site == FB_SITE_ABSTRACT);
	assert(mr.foreign_count == 1);
	assert(mr.not_found_count == 1);
	assert(strcmp(fake_redis_lookup(&fb, "school.org"), "abstract") == 0);
	fb_bulk_modify_result_free(&mr);

	/* 4. Alice bulk-removes extra1.org and verifies Redis HDEL fired. */
	const char *rem_doms[] = { "extra1.org", "bob-own.org" };
	fb_bulk_remove_result rr;
	assert(fb_bulk_remove_routes(&host, &alice, rem_doms, 2, 0, FB_SITE_NONE,
	                             FB_SCOPE_MINE, &rr) == 0);
	assert(rr.removed_count == 1);
	assert(rr.foreign_count == 1);
	assert(fb.redis_del_calls == 1);
	assert(fake_redis_lookup(&fb, "extra1.org") == NULL);
	assert(fb_count_owner_routes(&host, "111") == 2);
	fb_bulk_remove_result_free(&rr);
}

int main(void) {
	test_normalize_domain();
	test_parse_domain_input();
	test_reserved_domains();
	test_ownership_and_privacy();
	test_bulk_db_and_redis();
	printf("test_domain_bulk: ALL PASSED\n");
	return 0;
}

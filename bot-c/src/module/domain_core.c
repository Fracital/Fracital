/*
 * domain_core.c - Pure C11 domain normalization, bulk input parsing, reserved/
 * protected domain checks, ownership rules, and Postgres/Redis link routing.
 */
#define _POSIX_C_SOURCE 200809L

#include "domain_core.h"

#include <arpa/inet.h>
#include <ctype.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

static pthread_mutex_t g_route_mu = PTHREAD_MUTEX_INITIALIZER;

static const char *const k_reserved_tlds[] = {
	"internal", "local", "localhost", "lan", "invalid", "arpa", "example", "test",
};

static const char *const k_shared_public_suffixes[] = {
	"mooo.com",       "chickenkiller.com", "strangled.net", "crabdance.com", "ignorelist.com",
	"jumpingcrab.com","twilightparadox.com","duckdns.org",  "us.kg",         "eu.org",
	"dpdns.org",      "qzz.io",            "is-a.dev",      "pages.dev",     "vercel.app",
	"github.io",      "workers.dev",       "netlify.app",   "onrender.com",  "ddns.net",
	"hopto.org",      "zapto.org",         "sytes.net",     "myftp.org",     "undo.it",
	"uk.to",          "us.to",             "fr.to",         "de.to",         "co.uk",
	"org.uk",         "ac.uk",             "com.au",        "net.au",        "com.br",
	"co.jp",          "co.in",             "co.nz",         "co.za",         "com.co",
};

static const char *const k_core_protected_zones[] = {
	"fracit.al",
	"wisp.baby",
	"abstracteducation.loan",
	"holyunb.locker",
	"splash.best",
	"krunk.io",
	"blockshooter.io",
	"estro.help",
};

static int str_eq_ci(const char *a, const char *b) {
	if (!a || !b) return 0;
	while (*a && *b) {
		if (tolower((unsigned char)*a) != tolower((unsigned char)*b)) return 0;
		a++;
		b++;
	}
	return *a == '\0' && *b == '\0';
}

static char *fb_strdup(const char *s) {
	if (!s) return NULL;
	size_t n = strlen(s);
	char *p = malloc(n + 1);
	if (p) memcpy(p, s, n + 1);
	return p;
}

/* ---- Site helpers ---- */

fb_site fb_parse_site_alias(const char *raw) {
	if (!raw) return FB_SITE_NONE;
	while (*raw && isspace((unsigned char)*raw)) raw++;
	size_t len = strlen(raw);
	while (len > 0 && isspace((unsigned char)raw[len - 1])) len--;
	if (len == 0 || len >= 32) return FB_SITE_NONE;
	char buf[32];
	for (size_t i = 0; i < len; i++) buf[i] = (char)tolower((unsigned char)raw[i]);
	buf[len] = '\0';
	if (strcmp(buf, "fracital") == 0) return FB_SITE_FRACITAL;
	if (strcmp(buf, "stomp") == 0) return FB_SITE_STOMP;
	if (strcmp(buf, "abstract") == 0) return FB_SITE_ABSTRACT;
	if (strcmp(buf, "holy") == 0 || strcmp(buf, "holyunblocker") == 0) return FB_SITE_HOLY;
	if (strcmp(buf, "splash") == 0) return FB_SITE_SPLASH;
	return FB_SITE_NONE;
}

const char *fb_site_key(fb_site site) {
	switch (site) {
	case FB_SITE_FRACITAL: return "fracital";
	case FB_SITE_STOMP:    return "stomp";
	case FB_SITE_ABSTRACT: return "abstract";
	case FB_SITE_HOLY:     return "holy";
	case FB_SITE_SPLASH:   return "splash";
	default:               return NULL;
	}
}

const char *fb_site_name(fb_site site) {
	switch (site) {
	case FB_SITE_FRACITAL: return "Fracital";
	case FB_SITE_STOMP:    return "STomp";
	case FB_SITE_ABSTRACT: return "Abstract";
	case FB_SITE_HOLY:     return "Holy Unblocker";
	case FB_SITE_SPLASH:   return "Splash";
	default:               return "Unknown";
	}
}

fb_site fb_default_site_for_brand(const fb_brand_cfg *brand) {
	if (!brand) return FB_SITE_DEFAULT;
	if (brand->default_site && brand->default_site[0]) {
		fb_site s = fb_parse_site_alias(brand->default_site);
		if (s != FB_SITE_NONE) return s;
	}
	if (brand->key && brand->key[0]) {
		fb_site s = fb_parse_site_alias(brand->key);
		if (s != FB_SITE_NONE) return s;
	}
	return brand->home ? FB_SITE_ABSTRACT : FB_SITE_FRACITAL;
}

const char *fb_edge_target_for_site(fb_site site) {
	return site == FB_SITE_ABSTRACT ? "byod.abstracteducation.loan" : "byod.fracit.al";
}

/* ---- Domain normalization ---- */

static int is_valid_label(const char *s, size_t len) {
	if (len == 0 || len > 63) return 0;
	if (!isalnum((unsigned char)s[0]) || !isalnum((unsigned char)s[len - 1])) return 0;
	for (size_t i = 0; i < len; i++) {
		unsigned char c = (unsigned char)s[i];
		if (!(isalnum(c) || c == '-')) return 0;
	}
	return 1;
}

static int is_all_digits(const char *s, size_t len) {
	if (len == 0) return 0;
	for (size_t i = 0; i < len; i++) {
		if (!isdigit((unsigned char)s[i])) return 0;
	}
	return 1;
}

int fb_normalize_domain(const char *raw, char *out, size_t out_cap) {
	if (!raw || !out || out_cap < 4) return -1;

	/* Trim whitespace and strip '<' and '>'. */
	char cleaned[1024];
	size_t clen = 0;
	for (const char *p = raw; *p; p++) {
		if (*p == '<' || *p == '>') continue;
		if (clen + 1 >= sizeof(cleaned)) return -1;
		cleaned[clen++] = *p;
	}
	cleaned[clen] = '\0';

	const char *start = cleaned;
	while (*start && isspace((unsigned char)*start)) start++;
	size_t slen = strlen(start);
	while (slen > 0 && isspace((unsigned char)start[slen - 1])) slen--;
	if (slen == 0) return -1;

	/* Check optional scheme. */
	const char *scheme_sep = strstr(start, "://");
	const char *host_start = start;
	size_t rem_len = slen;
	if (scheme_sep && (size_t)(scheme_sep - start) < slen) {
		size_t scheme_len = (size_t)(scheme_sep - start);
		int ok_scheme = 0;
		if (scheme_len == 4 && strncasecmp(start, "http", 4) == 0) ok_scheme = 1;
		else if (scheme_len == 5 && strncasecmp(start, "https", 5) == 0) ok_scheme = 1;
		if (!ok_scheme) return -1;
		host_start = scheme_sep + 3;
		rem_len = slen - (size_t)(host_start - start);
	}

	/* End authority at '/', '?', or '#'. */
	size_t auth_len = 0;
	while (auth_len < rem_len && host_start[auth_len] != '/' &&
	       host_start[auth_len] != '?' && host_start[auth_len] != '#') {
		auth_len++;
	}
	if (auth_len == 0) return -1;

	/* Reject credentials (user:pass@) and bracketed IPv6 ([::1]). */
	for (size_t i = 0; i < auth_len; i++) {
		if (host_start[i] == '@' || host_start[i] == '[' || host_start[i] == ']') return -1;
		if (isspace((unsigned char)host_start[i])) return -1;
	}

	/* Strip optional :port (must be digits if present; multiple colons => IPv6 => reject). */
	size_t host_len = auth_len;
	const char *colon = memchr(host_start, ':', auth_len);
	if (colon) {
		size_t idx = (size_t)(colon - host_start);
		size_t port_len = auth_len - idx - 1;
		if (port_len == 0 || !is_all_digits(colon + 1, port_len)) return -1;
		host_len = idx;
	}
	if (host_len == 0 || host_len >= FB_DOMAIN_MAX) return -1;

	char host[FB_DOMAIN_MAX];
	memcpy(host, host_start, host_len);
	host[host_len] = '\0';

	/* Strip trailing dots. */
	while (host_len > 0 && host[host_len - 1] == '.') {
		host[--host_len] = '\0';
	}

	/* Strip leading "*.". */
	const char *hp = host;
	if (host_len >= 2 && hp[0] == '*' && hp[1] == '.') {
		hp += 2;
		host_len -= 2;
	}

	/* Lowercase ASCII and validate printable ASCII. */
	char norm[FB_DOMAIN_MAX];
	if (host_len == 0 || host_len > 253) return -1;
	for (size_t i = 0; i < host_len; i++) {
		unsigned char c = (unsigned char)hp[i];
		if (c < 0x21 || c > 0x7E) return -1;
		norm[i] = (char)tolower(c);
	}
	norm[host_len] = '\0';

	/* Reject __ready and IPv4/IPv6 literals. */
	if (strcmp(norm, FB_READY_FIELD) == 0) return -1;
	struct in_addr v4;
	struct in6_addr v6;
	if (inet_pton(AF_INET, norm, &v4) == 1 || inet_pton(AF_INET6, norm, &v6) == 1) return -1;

	/* Strip leading "www." if another dot follows. */
	const char *final_host = norm;
	size_t final_len = host_len;
	if (final_len > 4 && strncmp(final_host, "www.", 4) == 0 && strchr(final_host + 4, '.') != NULL) {
		final_host += 4;
		final_len -= 4;
	}
	if (final_len == 0 || final_len > 253 || final_len + 1 > out_cap) return -1;

	/* Validate labels: >= 2 labels, each valid, last label not all digits. */
	size_t label_count = 0;
	const char *p = final_host;
	const char *last_label = NULL;
	size_t last_label_len = 0;
	for (;;) {
		const char *dot = strchr(p, '.');
		size_t llen = dot ? (size_t)(dot - p) : strlen(p);
		if (!is_valid_label(p, llen)) return -1;
		label_count++;
		last_label = p;
		last_label_len = llen;
		if (!dot) break;
		p = dot + 1;
	}
	if (label_count < 2) return -1;
	if (is_all_digits(last_label, last_label_len)) return -1;

	memcpy(out, final_host, final_len + 1);
	return 0;
}

size_t fb_domain_suffixes(const char *domain, char out[][FB_DOMAIN_MAX], size_t max_out) {
	if (!domain || !out || max_out == 0) return 0;
	size_t n = 0;
	const char *p = domain;
	while (p && *p && n < max_out) {
		size_t len = strlen(p);
		if (len >= FB_DOMAIN_MAX) break;
		memcpy(out[n], p, len + 1);
		n++;
		const char *dot = strchr(p, '.');
		if (!dot) break;
		p = dot + 1;
	}
	return n;
}

/* ---- Bulk domain input parser ---- */

static int add_or_update_entry(fb_parsed_domains *out, size_t *cap, const char *domain, fb_site site) {
	for (size_t i = 0; i < out->entry_count; i++) {
		if (strcmp(out->entries[i].domain, domain) == 0) {
			out->entries[i].site = site; /* later wins */
			return 0;
		}
	}
	if (out->entry_count == *cap) {
		size_t ncap = (*cap == 0) ? 16 : (*cap * 2);
		fb_domain_entry *ne = realloc(out->entries, ncap * sizeof(*ne));
		if (!ne) return -1;
		out->entries = ne;
		*cap = ncap;
	}
	snprintf(out->entries[out->entry_count].domain, FB_DOMAIN_MAX, "%s", domain);
	out->entries[out->entry_count].site = site;
	out->entry_count++;
	return 0;
}

static int add_invalid_token(fb_parsed_domains *out, size_t *cap, const char *tok, size_t len) {
	if (out->invalid_count == *cap) {
		size_t ncap = (*cap == 0) ? 16 : (*cap * 2);
		char **ni = realloc(out->invalid, ncap * sizeof(*ni));
		if (!ni) return -1;
		out->invalid = ni;
		*cap = ncap;
	}
	char *cp = malloc(len + 1);
	if (!cp) return -1;
	memcpy(cp, tok, len);
	cp[len] = '\0';
	out->invalid[out->invalid_count++] = cp;
	return 0;
}

/*
 * Splits a single trimmed line into pair tokens on '->', '=>', ',', ';',
 * ':' (not '://'), or whitespace. Returns token count (up to 3 to detect >2).
 */
static size_t split_pair_tokens(const char *line, char toks[3][512]) {
	size_t count = 0;
	const char *p = line;
	while (*p) {
		/* Skip delimiters. */
		while (*p) {
			if (isspace((unsigned char)*p) || *p == ',' || *p == ';') {
				p++;
			} else if ((p[0] == '-' || p[0] == '=') && p[1] == '>') {
				p += 2;
			} else if (p[0] == ':' && !(p[1] == '/' && p[2] == '/')) {
				p++;
			} else {
				break;
			}
		}
		if (!*p) break;
		if (count >= 3) return 3;
		const char *start = p;
		while (*p) {
			if (isspace((unsigned char)*p) || *p == ',' || *p == ';') break;
			if ((p[0] == '-' || p[0] == '=') && p[1] == '>') break;
			if (p[0] == ':' && !(p[1] == '/' && p[2] == '/')) break;
			p++;
		}
		size_t tlen = (size_t)(p - start);
		if (tlen >= 512) tlen = 511;
		memcpy(toks[count], start, tlen);
		toks[count][tlen] = '\0';
		count++;
	}
	return count;
}

int fb_parse_domain_input(const char *raw, fb_site default_site, fb_parsed_domains *out) {
	if (!out) return -1;
	memset(out, 0, sizeof(*out));
	if (!raw || !*raw) return 0;

	size_t ecap = 0;
	size_t icap = 0;
	const char *p = raw;

	while (*p) {
		const char *nl = strpbrk(p, "\r\n");
		size_t llen = nl ? (size_t)(nl - p) : strlen(p);

		/* Strip '#' comment. */
		const char *hash = memchr(p, '#', llen);
		if (hash) llen = (size_t)(hash - p);

		/* Trim whitespace. */
		const char *ls = p;
		while (llen > 0 && isspace((unsigned char)*ls)) {
			ls++;
			llen--;
		}
		while (llen > 0 && isspace((unsigned char)ls[llen - 1])) {
			llen--;
		}

		if (llen > 0) {
			char *line = malloc(llen + 1);
			if (!line) {
				fb_parsed_domains_free(out);
				return -1;
			}
			memcpy(line, ls, llen);
			line[llen] = '\0';

			char pair_toks[3][512];
			size_t pt = split_pair_tokens(line, pair_toks);
			int handled_pair = 0;
			if (pt == 2) {
				char dom[FB_DOMAIN_MAX];
				fb_site explicit_site = fb_parse_site_alias(pair_toks[1]);
				if (explicit_site != FB_SITE_NONE && fb_normalize_domain(pair_toks[0], dom, sizeof(dom)) == 0) {
					if (add_or_update_entry(out, &ecap, dom, explicit_site) != 0) {
						free(line);
						fb_parsed_domains_free(out);
						return -1;
					}
					handled_pair = 1;
				}
			}

			if (!handled_pair) {
				const char *q = line;
				while (*q) {
					while (*q && (isspace((unsigned char)*q) || *q == ',' || *q == ';')) q++;
					if (!*q) break;
					const char *ts = q;
					while (*q && !isspace((unsigned char)*q) && *q != ',' && *q != ';') q++;
					size_t tlen = (size_t)(q - ts);
					char tok[512];
					if (tlen >= sizeof(tok)) tlen = sizeof(tok) - 1;
					memcpy(tok, ts, tlen);
					tok[tlen] = '\0';

					char dom[FB_DOMAIN_MAX];
					if (fb_normalize_domain(tok, dom, sizeof(dom)) == 0) {
						if (add_or_update_entry(out, &ecap, dom, default_site) != 0) {
							free(line);
							fb_parsed_domains_free(out);
							return -1;
						}
					} else {
						if (add_invalid_token(out, &icap, tok, tlen) != 0) {
							free(line);
							fb_parsed_domains_free(out);
							return -1;
						}
					}
				}
			}
			free(line);
		}

		if (!nl) break;
		p = nl + 1;
		if (*nl == '\r' && *p == '\n') p++;
	}
	return 0;
}

void fb_parsed_domains_free(fb_parsed_domains *p) {
	if (!p) return;
	free(p->entries);
	for (size_t i = 0; i < p->invalid_count; i++) free(p->invalid[i]);
	free(p->invalid);
	memset(p, 0, sizeof(*p));
}

/* ---- Reserved / protected domain checks ---- */

static int domain_eq_or_sub(const char *domain, const char *zone) {
	size_t dlen = strlen(domain);
	size_t zlen = strlen(zone);
	if (dlen == zlen) return strcmp(domain, zone) == 0;
	if (dlen > zlen + 1 && domain[dlen - zlen - 1] == '.') {
		return strcmp(domain + dlen - zlen, zone) == 0;
	}
	return 0;
}

int fb_is_reserved_domain(const char *domain, int is_staff, const char *const *protected_zones,
                          size_t protected_zone_count, char *reason_out, size_t reason_cap) {
	char norm[FB_DOMAIN_MAX];
	if (fb_normalize_domain(domain, norm, sizeof(norm)) != 0) {
		if (reason_out && reason_cap > 0) snprintf(reason_out, reason_cap, "Not a valid domain name.");
		return 1;
	}

	const char *last_dot = strrchr(norm, '.');
	const char *tld = last_dot ? (last_dot + 1) : norm;
	for (size_t i = 0; i < sizeof(k_reserved_tlds) / sizeof(k_reserved_tlds[0]); i++) {
		if (strcmp(tld, k_reserved_tlds[i]) == 0) {
			if (reason_out && reason_cap > 0) {
				snprintf(reason_out, reason_cap, "`.%s` is a reserved domain suffix and cannot be routed.", tld);
			}
			return 1;
		}
	}

	for (size_t i = 0; i < sizeof(k_shared_public_suffixes) / sizeof(k_shared_public_suffixes[0]); i++) {
		if (strcmp(norm, k_shared_public_suffixes[i]) == 0) {
			if (reason_out && reason_cap > 0) {
				snprintf(reason_out, reason_cap,
				         "`%s` is a shared public host; register one of your own subdomains under it (such as `myname.%s`) instead.",
				         norm, norm);
			}
			return 1;
		}
	}

	if (!is_staff) {
		for (size_t i = 0; i < sizeof(k_core_protected_zones) / sizeof(k_core_protected_zones[0]); i++) {
			if (domain_eq_or_sub(norm, k_core_protected_zones[i])) {
				if (reason_out && reason_cap > 0) {
					snprintf(reason_out, reason_cap,
					         "`%s` is a protected server domain and can only be managed by staff.", norm);
				}
				return 1;
			}
		}
		for (size_t i = 0; i < protected_zone_count; i++) {
			if (!protected_zones || !protected_zones[i]) continue;
			char znorm[FB_DOMAIN_MAX];
			if (fb_normalize_domain(protected_zones[i], znorm, sizeof(znorm)) != 0) continue;
			if (domain_eq_or_sub(norm, znorm)) {
				if (reason_out && reason_cap > 0) {
					snprintf(reason_out, reason_cap,
					         "`%s` is a protected server domain and can only be managed by staff.", norm);
				}
				return 1;
			}
		}
	}

	return 0;
}

/* ---- Ownership & claim decisions ---- */

int fb_can_manage_route(const fb_route_actor *actor, const fb_link_route *route) {
	if (!actor || !route) return 0;
	if (route->owner_id[0] != '\0' && strcmp(route->owner_id, actor->user_id) == 0) return 1;
	if (actor->is_staff && strcmp(route->brand, actor->brand_key) == 0) return 1;
	return 0;
}

const fb_link_route *fb_covering_route(const char *domain, const fb_link_route *covering, size_t covering_count) {
	if (!domain || !covering || covering_count == 0) return NULL;
	char sufs[FB_DOMAIN_MAX_LABELS][FB_DOMAIN_MAX];
	size_t ns = fb_domain_suffixes(domain, sufs, FB_DOMAIN_MAX_LABELS);
	for (size_t s = 0; s < ns; s++) {
		for (size_t i = 0; i < covering_count; i++) {
			if (strcmp(covering[i].domain, sufs[s]) == 0) return &covering[i];
		}
	}
	return NULL;
}

fb_claim_decision fb_decide_actor_claim(const fb_route_actor *actor, const char *domain,
                                        const fb_link_route *covering, size_t covering_count,
                                        int has_foreign_child) {
	fb_claim_decision dec = { FB_CLAIM_NEW, NULL };
	const fb_link_route *route = fb_covering_route(domain, covering, covering_count);
	if (route) {
		if (!fb_can_manage_route(actor, route)) {
			dec.kind = FB_CLAIM_FOREIGN;
			dec.route = route;
			return dec;
		}
		if (strcmp(route->domain, domain) == 0) {
			dec.kind = FB_CLAIM_OWN;
			dec.route = route;
			return dec;
		}
	}
	if (!actor->is_staff && has_foreign_child) {
		dec.kind = FB_CLAIM_FOREIGN_CHILD;
		dec.route = NULL;
		return dec;
	}
	return dec;
}

void fb_owned_elsewhere(const char *domain, const fb_link_route *route, const char *brand_name,
                        char *out, size_t out_cap) {
	if (!out || out_cap == 0) return;
	if (!domain || !route) {
		out[0] = '\0';
		return;
	}
	const char *owner = (brand_name && brand_name[0]) ? brand_name : route->brand;
	if (strcmp(route->domain, domain) == 0) {
		if (route->owner_id[0] != '\0') {
			snprintf(out, out_cap, "`%s` is already owned by another user.", domain);
		} else {
			snprintf(out, out_cap, "`%s` is routed by the %s server, so only its staff can change it.", domain, owner);
		}
	} else {
		if (route->owner_id[0] != '\0') {
			snprintf(out, out_cap, "`%s` falls under `%s`, which is already owned by another user.",
			         domain, route->domain);
		} else {
			snprintf(out, out_cap,
			         "`%s` falls under `%s`, which is routed by the %s server, so only its staff can change it.",
			         domain, route->domain, owner);
		}
	}
}

/* ---- Postgres & Redis helpers ---- */

void fb_pg_result_free(hw_app_pg_result *res) {
	if (!res) return;
	if (res->rows) {
		for (size_t r = 0; r < res->row_count; r++) {
			if (res->rows[r].cols) {
				for (size_t c = 0; c < res->rows[r].col_count; c++) {
					free(res->rows[r].cols[c]);
				}
				free(res->rows[r].cols);
			}
		}
		free(res->rows);
	}
	memset(res, 0, sizeof(*res));
}

static int pg_exec(const fb_host_api *host, const char *sql, int nparams,
                   const char *const *params, hw_app_pg_result *out) {
	const hw_app_pg_pool *pg = (host && host->community_pg)
	                               ? host->community_pg
	                               : ((host && host->hw) ? host->hw->pg : NULL);
	if (!pg || !pg->ops || !pg->ops->exec_params) {
		if (out) {
			memset(out, 0, sizeof(*out));
			snprintf(out->err, sizeof(out->err), "postgres pool unavailable");
		}
		return -1;
	}
	return pg->ops->exec_params(pg->impl, sql, nparams, params, out);
}

#define ROUTE_SELECT_COLS \
	"domain, site, brand, owner_id, added_by, " \
	"COALESCE(EXTRACT(EPOCH FROM added_at)::bigint, 0), " \
	"COALESCE(EXTRACT(EPOCH FROM updated_at)::bigint, 0)"

static void row_to_route(const hw_app_pg_row *row, fb_link_route *out) {
	memset(out, 0, sizeof(*out));
	if (!row || row->col_count < 7) return;
	if (row->cols[0]) snprintf(out->domain, sizeof(out->domain), "%s", row->cols[0]);
	if (row->cols[1]) out->site = fb_parse_site_alias(row->cols[1]);
	if (row->cols[2]) snprintf(out->brand, sizeof(out->brand), "%s", row->cols[2]);
	if (row->cols[3]) snprintf(out->owner_id, sizeof(out->owner_id), "%s", row->cols[3]);
	if (row->cols[4]) snprintf(out->added_by, sizeof(out->added_by), "%s", row->cols[4]);
	if (row->cols[5]) out->added_at = strtoll(row->cols[5], NULL, 10);
	if (row->cols[6]) out->updated_at = strtoll(row->cols[6], NULL, 10);
}

/* Builds a PostgreSQL text[] array literal: {"a","b"}. Caller frees. */
static char *pg_build_text_array(const char *const *items, size_t count) {
	size_t cap = 16 + count * 32;
	char *buf = malloc(cap);
	if (!buf) return NULL;
	size_t len = 0;
	buf[len++] = '{';
	for (size_t i = 0; i < count; i++) {
		const char *s = items[i] ? items[i] : "";
		size_t slen = strlen(s);
		if (len + slen * 2 + 8 >= cap) {
			cap = (len + slen * 2 + 8) * 2;
			char *nb = realloc(buf, cap);
			if (!nb) {
				free(buf);
				return NULL;
			}
			buf = nb;
		}
		if (i > 0) buf[len++] = ',';
		buf[len++] = '"';
		for (size_t j = 0; j < slen; j++) {
			if (s[j] == '"' || s[j] == '\\') buf[len++] = '\\';
			buf[len++] = s[j];
		}
		buf[len++] = '"';
	}
	buf[len++] = '}';
	buf[len] = '\0';
	return buf;
}

static void escape_like(const char *src, char *dst, size_t dst_cap) {
	size_t n = 0;
	for (const char *p = src; p && *p && n + 2 < dst_cap; p++) {
		char c = (char)tolower((unsigned char)*p);
		if (c == '\\' || c == '%' || c == '_') {
			dst[n++] = '\\';
		}
		dst[n++] = c;
	}
	dst[n] = '\0';
}

static void sync_redis_sets(const fb_host_api *host, const char *const *fields,
                            const char *const *vals, size_t count) {
	if (!host || count == 0) return;
	if (host->redis_hset_batch) {
		(void)host->redis_hset_batch(host->host_ud, FB_ROUTE_KEY, fields, vals, count);
	} else if (host->redis_hset) {
		for (size_t i = 0; i < count; i++) {
			(void)host->redis_hset(host->host_ud, FB_ROUTE_KEY, fields[i], vals[i]);
		}
	}
}

static void sync_redis_dels(const fb_host_api *host, const char *const *fields, size_t count) {
	if (!host || count == 0) return;
	if (host->redis_hdel_batch) {
		(void)host->redis_hdel_batch(host->host_ud, FB_ROUTE_KEY, fields, count);
	} else if (host->redis_hdel) {
		for (size_t i = 0; i < count; i++) {
			(void)host->redis_hdel(host->host_ud, FB_ROUTE_KEY, fields[i]);
		}
	}
}

static int fetch_covering_rows(const fb_host_api *host, const char *domain,
                               fb_link_route **out_rows, size_t *out_count) {
	*out_rows = NULL;
	*out_count = 0;
	char sufs[FB_DOMAIN_MAX_LABELS][FB_DOMAIN_MAX];
	size_t ns = fb_domain_suffixes(domain, sufs, FB_DOMAIN_MAX_LABELS);
	const char *ptrs[FB_DOMAIN_MAX_LABELS];
	for (size_t i = 0; i < ns; i++) ptrs[i] = sufs[i];

	char *arr = pg_build_text_array(ptrs, ns);
	if (!arr) return -1;
	const char *params[1] = { arr };
	hw_app_pg_result res;
	int rc = pg_exec(host,
	                 "SELECT " ROUTE_SELECT_COLS " FROM link_route WHERE domain = ANY($1::text[])",
	                 1, params, &res);
	free(arr);
	if (rc != 0) {
		fb_pg_result_free(&res);
		return -1;
	}
	if (res.row_count > 0) {
		fb_link_route *rows = calloc(res.row_count, sizeof(*rows));
		if (!rows) {
			fb_pg_result_free(&res);
			return -1;
		}
		for (size_t i = 0; i < res.row_count; i++) row_to_route(&res.rows[i], &rows[i]);
		*out_rows = rows;
		*out_count = res.row_count;
	}
	fb_pg_result_free(&res);
	return 0;
}

static int check_foreign_child(const fb_host_api *host, const char *domain, const char *user_id) {
	char escaped[FB_DOMAIN_MAX * 2];
	escape_like(domain, escaped, sizeof(escaped));
	char pattern[FB_DOMAIN_MAX * 2 + 4];
	snprintf(pattern, sizeof(pattern), "%%.%s", escaped);
	const char *params[2] = { pattern, user_id };
	hw_app_pg_result res;
	int rc = pg_exec(host,
	                 "SELECT domain FROM link_route WHERE domain LIKE $1 AND owner_id IS DISTINCT FROM $2 LIMIT 1",
	                 2, params, &res);
	int found = (rc == 0 && res.row_count > 0) ? 1 : 0;
	fb_pg_result_free(&res);
	return found;
}

static size_t count_dots(const char *s) {
	size_t n = 0;
	for (; *s; s++) {
		if (*s == '.') n++;
	}
	return n;
}

static int cmp_entries_parent_first(const void *a, const void *b) {
	const fb_domain_entry *ea = a;
	const fb_domain_entry *eb = b;
	size_t da = count_dots(ea->domain);
	size_t db = count_dots(eb->domain);
	if (da < db) return -1;
	if (da > db) return 1;
	return strcmp(ea->domain, eb->domain);
}

/* Dynamic push helpers for bulk results. */
#define FB_PUSH_VEC(arr, cnt, item) do { \
	void *_np = realloc((arr), ((cnt) + 1) * sizeof(*(arr))); \
	if (!_np) goto oom; \
	(arr) = _np; \
	(arr)[(cnt)++] = (item); \
} while (0)

void fb_bulk_claim_result_free(fb_bulk_claim_result *r) {
	if (!r) return;
	free(r->added);
	free(r->changed);
	free(r->unchanged);
	free(r->foreign);
	for (size_t i = 0; i < r->foreign_child_count; i++) free(r->foreign_child[i]);
	free(r->foreign_child);
	free(r->reserved);
	for (size_t i = 0; i < r->quota_exceeded_count; i++) free(r->quota_exceeded[i]);
	free(r->quota_exceeded);
	memset(r, 0, sizeof(*r));
}

void fb_bulk_modify_result_free(fb_bulk_modify_result *r) {
	if (!r) return;
	free(r->changed);
	free(r->unchanged);
	for (size_t i = 0; i < r->not_found_count; i++) free(r->not_found[i]);
	free(r->not_found);
	free(r->foreign);
	memset(r, 0, sizeof(*r));
}

void fb_bulk_remove_result_free(fb_bulk_remove_result *r) {
	if (!r) return;
	free(r->removed);
	for (size_t i = 0; i < r->not_found_count; i++) free(r->not_found[i]);
	free(r->not_found);
	free(r->foreign);
	memset(r, 0, sizeof(*r));
}

void fb_bulk_transfer_result_free(fb_bulk_transfer_result *r) {
	if (!r) return;
	free(r->transferred);
	free(r->unchanged);
	for (size_t i = 0; i < r->not_found_count; i++) free(r->not_found[i]);
	free(r->not_found);
	free(r->foreign);
	for (size_t i = 0; i < r->quota_exceeded_count; i++) free(r->quota_exceeded[i]);
	free(r->quota_exceeded);
	memset(r, 0, sizeof(*r));
}

int fb_count_owner_routes(const fb_host_api *host, const char *owner_id) {
	if (!host || !owner_id || !owner_id[0]) return 0;
	const char *params[1] = { owner_id };
	hw_app_pg_result res;
	int rc = pg_exec(host, "SELECT COUNT(*)::int FROM link_route WHERE owner_id = $1", 1, params, &res);
	int cnt = 0;
	if (rc == 0 && res.row_count > 0 && res.rows[0].col_count > 0 && res.rows[0].cols[0]) {
		cnt = atoi(res.rows[0].cols[0]);
	}
	fb_pg_result_free(&res);
	return cnt;
}

int fb_bulk_claim_routes(const fb_host_api *host, const fb_route_actor *actor,
                         const fb_domain_entry *entries, size_t entry_count,
                         const char *explicit_owner_id, int has_explicit_owner,
                         fb_bulk_claim_result *out) {
	if (!host || !actor || !out) return -1;
	memset(out, 0, sizeof(*out));
	if (!entries || entry_count == 0) return 0;

	/* Deduplicate (later wins) and sort parents before children. */
	fb_domain_entry *ordered = calloc(entry_count, sizeof(*ordered));
	if (!ordered) return -1;
	size_t ordered_count = 0;
	for (size_t i = 0; i < entry_count; i++) {
		char norm[FB_DOMAIN_MAX];
		if (fb_normalize_domain(entries[i].domain, norm, sizeof(norm)) != 0) continue;
		if (entries[i].site == FB_SITE_NONE) continue;
		int found = 0;
		for (size_t j = 0; j < ordered_count; j++) {
			if (strcmp(ordered[j].domain, norm) == 0) {
				ordered[j].site = entries[i].site;
				found = 1;
				break;
			}
		}
		if (!found) {
			snprintf(ordered[ordered_count].domain, FB_DOMAIN_MAX, "%s", norm);
			ordered[ordered_count].site = entries[i].site;
			ordered_count++;
		}
	}
	if (ordered_count == 0) {
		free(ordered);
		return 0;
	}
	qsort(ordered, ordered_count, sizeof(*ordered), cmp_entries_parent_first);

	const char *target_owner = actor->is_staff
		? ((explicit_owner_id && explicit_owner_id[0]) ? explicit_owner_id : NULL)
		: actor->user_id;
	int max_quota = (host->max_user_routes > 0) ? host->max_user_routes : FB_MAX_USER_ROUTES;

	const char **redis_fields = calloc(ordered_count, sizeof(char *));
	const char **redis_vals = calloc(ordered_count, sizeof(char *));
	size_t redis_count = 0;
	if (!redis_fields || !redis_vals) {
		free(ordered);
		free(redis_fields);
		free(redis_vals);
		return -1;
	}

	pthread_mutex_lock(&g_route_mu);

	int owned_count = actor->is_staff ? 0 : fb_count_owner_routes(host, actor->user_id);

	for (size_t i = 0; i < ordered_count; i++) {
		const char *domain = ordered[i].domain;
		fb_site site = ordered[i].site;
		const char *site_str = fb_site_key(site);

		char reason[FB_REASON_MAX];
		if (fb_is_reserved_domain(domain, actor->is_staff, host->protected_zones,
		                          host->protected_zone_count, reason, sizeof(reason))) {
			fb_reserved_refusal rr;
			memset(&rr, 0, sizeof(rr));
			snprintf(rr.domain, sizeof(rr.domain), "%s", domain);
			snprintf(rr.reason, sizeof(rr.reason), "%s", reason);
			FB_PUSH_VEC(out->reserved, out->reserved_count, rr);
			continue;
		}

		fb_link_route *covering = NULL;
		size_t covering_count = 0;
		if (fetch_covering_rows(host, domain, &covering, &covering_count) != 0) {
			free(covering);
			goto db_err;
		}

		int exact_own = 0;
		for (size_t c = 0; c < covering_count; c++) {
			if (strcmp(covering[c].domain, domain) == 0 && fb_can_manage_route(actor, &covering[c])) {
				exact_own = 1;
				break;
			}
		}
		int foreign_child = (!exact_own && !actor->is_staff)
			? check_foreign_child(host, domain, actor->user_id)
			: 0;
		fb_claim_decision dec = fb_decide_actor_claim(actor, domain, covering, covering_count, foreign_child);

		if (dec.kind == FB_CLAIM_FOREIGN && dec.route) {
			fb_foreign_refusal fr;
			memset(&fr, 0, sizeof(fr));
			snprintf(fr.domain, sizeof(fr.domain), "%s", domain);
			fr.route = *dec.route;
			free(covering);
			FB_PUSH_VEC(out->foreign, out->foreign_count, fr);
			continue;
		}
		if (dec.kind == FB_CLAIM_FOREIGN_CHILD) {
			free(covering);
			char *cp = fb_strdup(domain);
			if (!cp) goto oom;
			FB_PUSH_VEC(out->foreign_child, out->foreign_child_count, cp);
			continue;
		}
		if (dec.kind == FB_CLAIM_OWN && dec.route) {
			fb_link_route prev = *dec.route;
			free(covering);
			const char *prev_owner = prev.owner_id[0] ? prev.owner_id : NULL;
			int owner_changed = 0;
			if (has_explicit_owner && actor->is_staff) {
				if ((prev_owner == NULL) != (target_owner == NULL)) owner_changed = 1;
				else if (prev_owner && target_owner && strcmp(prev_owner, target_owner) != 0) owner_changed = 1;
			}
			if (prev.site == site && !owner_changed) {
				FB_PUSH_VEC(out->unchanged, out->unchanged_count, prev);
				continue;
			}
			const char *next_owner = (has_explicit_owner && actor->is_staff) ? target_owner : prev_owner;
			const char *params[4] = { domain, site_str, next_owner, actor->user_id };
			hw_app_pg_result res;
			int rc = pg_exec(host,
			                 "WITH _lock AS (SELECT pg_advisory_xact_lock(hashtext('link-route'))) "
			                 "UPDATE link_route SET site = $2, owner_id = $3, added_by = $4, updated_at = NOW() "
			                 "WHERE domain = $1 RETURNING " ROUTE_SELECT_COLS,
			                 4, params, &res);
			if (rc != 0 || res.row_count == 0) {
				fb_pg_result_free(&res);
				goto db_err;
			}
			fb_link_route updated;
			row_to_route(&res.rows[0], &updated);
			fb_pg_result_free(&res);

			if (prev.site != site) {
				fb_route_change ch = { updated, prev };
				FB_PUSH_VEC(out->changed, out->changed_count, ch);
				redis_fields[redis_count] = ordered[i].domain;
				redis_vals[redis_count] = site_str;
				redis_count++;
			} else {
				FB_PUSH_VEC(out->unchanged, out->unchanged_count, updated);
			}
			continue;
		}

		free(covering);

		if (!actor->is_staff && owned_count >= max_quota) {
			char *cp = fb_strdup(domain);
			if (!cp) goto oom;
			FB_PUSH_VEC(out->quota_exceeded, out->quota_exceeded_count, cp);
			continue;
		}

		const char *params[5] = { domain, site_str, actor->brand_key, target_owner, actor->user_id };
		hw_app_pg_result res;
		int rc = pg_exec(host,
		                 "WITH _lock AS (SELECT pg_advisory_xact_lock(hashtext('link-route'))) "
		                 "INSERT INTO link_route (domain, site, brand, owner_id, added_by) "
		                 "VALUES ($1, $2, $3, $4, $5) RETURNING " ROUTE_SELECT_COLS,
		                 5, params, &res);
		if (rc != 0 || res.row_count == 0) {
			fb_pg_result_free(&res);
			goto db_err;
		}
		fb_link_route created;
		row_to_route(&res.rows[0], &created);
		fb_pg_result_free(&res);

		if (!actor->is_staff) owned_count++;
		FB_PUSH_VEC(out->added, out->added_count, created);
		redis_fields[redis_count] = ordered[i].domain;
		redis_vals[redis_count] = site_str;
		redis_count++;
	}

	pthread_mutex_unlock(&g_route_mu);

	if (redis_count > 0) {
		sync_redis_sets(host, redis_fields, redis_vals, redis_count);
	}
	free(redis_fields);
	free(redis_vals);
	free(ordered);
	return 0;

oom:
db_err:
	pthread_mutex_unlock(&g_route_mu);
	free(redis_fields);
	free(redis_vals);
	free(ordered);
	fb_bulk_claim_result_free(out);
	return -1;
}

int fb_bulk_modify_routes(const fb_host_api *host, const fb_route_actor *actor,
                          const char *const *domains, size_t domain_count,
                          int wildcard_all, fb_site from_site, fb_route_scope scope,
                          fb_site new_site, fb_bulk_modify_result *out) {
	if (!host || !actor || !out || new_site == FB_SITE_NONE) return -1;
	memset(out, 0, sizeof(*out));
	const char *new_site_str = fb_site_key(new_site);

	fb_link_route *candidates = NULL;
	size_t cand_count = 0;

	pthread_mutex_lock(&g_route_mu);

	if (domains && domain_count > 0) {
		char (*req)[FB_DOMAIN_MAX] = calloc(domain_count, sizeof(*req));
		const char **ptrs = calloc(domain_count, sizeof(char *));
		size_t req_count = 0;
		if (!req || !ptrs) {
			free(req);
			free(ptrs);
			goto err;
		}
		for (size_t i = 0; i < domain_count; i++) {
			char norm[FB_DOMAIN_MAX];
			if (fb_normalize_domain(domains[i], norm, sizeof(norm)) != 0) continue;
			int dup = 0;
			for (size_t j = 0; j < req_count; j++) {
				if (strcmp(req[j], norm) == 0) {
					dup = 1;
					break;
				}
			}
			if (!dup) {
				snprintf(req[req_count], FB_DOMAIN_MAX, "%s", norm);
				ptrs[req_count] = req[req_count];
				req_count++;
			}
		}
		if (req_count == 0) {
			free(req);
			free(ptrs);
			pthread_mutex_unlock(&g_route_mu);
			return 0;
		}
		char *arr = pg_build_text_array(ptrs, req_count);
		free(ptrs);
		if (!arr) {
			free(req);
			goto err;
		}
		const char *params[1] = { arr };
		hw_app_pg_result res;
		int rc = pg_exec(host,
		                 "SELECT " ROUTE_SELECT_COLS " FROM link_route WHERE domain = ANY($1::text[])",
		                 1, params, &res);
		free(arr);
		if (rc != 0) {
			fb_pg_result_free(&res);
			free(req);
			goto err;
		}
		for (size_t i = 0; i < req_count; i++) {
			int found = 0;
			fb_link_route row;
			for (size_t r = 0; r < res.row_count; r++) {
				if (res.rows[r].cols[0] && strcmp(res.rows[r].cols[0], req[i]) == 0) {
					row_to_route(&res.rows[r], &row);
					found = 1;
					break;
				}
			}
			if (!found) {
				char *cp = fb_strdup(req[i]);
				if (!cp) {
					fb_pg_result_free(&res);
					free(req);
					goto oom;
				}
				FB_PUSH_VEC(out->not_found, out->not_found_count, cp);
				continue;
			}
			if (!fb_can_manage_route(actor, &row)) {
				fb_foreign_refusal fr;
				memset(&fr, 0, sizeof(fr));
				snprintf(fr.domain, sizeof(fr.domain), "%s", req[i]);
				fr.route = row;
				FB_PUSH_VEC(out->foreign, out->foreign_count, fr);
				continue;
			}
			if (from_site != FB_SITE_NONE && row.site != from_site) continue;
			if (row.site == new_site) {
				FB_PUSH_VEC(out->unchanged, out->unchanged_count, row);
				continue;
			}
			FB_PUSH_VEC(candidates, cand_count, row);
		}
		fb_pg_result_free(&res);
		free(req);
	} else if (wildcard_all || from_site != FB_SITE_NONE) {
		int use_server = (actor->is_staff && scope == FB_SCOPE_SERVER);
		hw_app_pg_result res;
		int rc;
		if (use_server) {
			if (from_site != FB_SITE_NONE) {
				const char *p[2] = { actor->brand_key, fb_site_key(from_site) };
				rc = pg_exec(host,
				             "SELECT " ROUTE_SELECT_COLS " FROM link_route "
				             "WHERE brand = $1 AND owner_id IS NULL AND site = $2 ORDER BY domain",
				             2, p, &res);
			} else {
				const char *p[1] = { actor->brand_key };
				rc = pg_exec(host,
				             "SELECT " ROUTE_SELECT_COLS " FROM link_route "
				             "WHERE brand = $1 AND owner_id IS NULL ORDER BY domain",
				             1, p, &res);
			}
		} else {
			if (from_site != FB_SITE_NONE) {
				const char *p[2] = { actor->user_id, fb_site_key(from_site) };
				rc = pg_exec(host,
				             "SELECT " ROUTE_SELECT_COLS " FROM link_route "
				             "WHERE owner_id = $1 AND site = $2 ORDER BY domain",
				             2, p, &res);
			} else {
				const char *p[1] = { actor->user_id };
				rc = pg_exec(host,
				             "SELECT " ROUTE_SELECT_COLS " FROM link_route "
				             "WHERE owner_id = $1 ORDER BY domain",
				             1, p, &res);
			}
		}
		if (rc != 0) {
			fb_pg_result_free(&res);
			goto err;
		}
		for (size_t r = 0; r < res.row_count; r++) {
			fb_link_route row;
			row_to_route(&res.rows[r], &row);
			if (row.site == new_site) {
				FB_PUSH_VEC(out->unchanged, out->unchanged_count, row);
			} else {
				FB_PUSH_VEC(candidates, cand_count, row);
			}
		}
		fb_pg_result_free(&res);
	}

	if (cand_count > 0) {
		const char **dom_ptrs = calloc(cand_count, sizeof(char *));
		if (!dom_ptrs) goto oom;
		for (size_t i = 0; i < cand_count; i++) dom_ptrs[i] = candidates[i].domain;
		char *arr = pg_build_text_array(dom_ptrs, cand_count);
		free(dom_ptrs);
		if (!arr) goto oom;

		const char *params[3] = { arr, new_site_str, actor->user_id };
		hw_app_pg_result res;
		int rc = pg_exec(host,
		                 "WITH _lock AS (SELECT pg_advisory_xact_lock(hashtext('link-route'))) "
		                 "UPDATE link_route SET site = $2, added_by = $3, updated_at = NOW() "
		                 "WHERE domain = ANY($1::text[]) RETURNING " ROUTE_SELECT_COLS,
		                 3, params, &res);
		free(arr);
		if (rc != 0) {
			fb_pg_result_free(&res);
			goto err;
		}
		for (size_t r = 0; r < res.row_count; r++) {
			fb_link_route updated;
			row_to_route(&res.rows[r], &updated);
			for (size_t c = 0; c < cand_count; c++) {
				if (strcmp(candidates[c].domain, updated.domain) == 0) {
					fb_route_change ch = { updated, candidates[c] };
					FB_PUSH_VEC(out->changed, out->changed_count, ch);
					break;
				}
			}
		}
		fb_pg_result_free(&res);
	}

	pthread_mutex_unlock(&g_route_mu);
	free(candidates);

	if (out->changed_count > 0) {
		const char **rf = calloc(out->changed_count, sizeof(char *));
		const char **rv = calloc(out->changed_count, sizeof(char *));
		if (rf && rv) {
			for (size_t i = 0; i < out->changed_count; i++) {
				rf[i] = out->changed[i].route.domain;
				rv[i] = new_site_str;
			}
			sync_redis_sets(host, rf, rv, out->changed_count);
		}
		free(rf);
		free(rv);
	}
	return 0;

oom:
err:
	pthread_mutex_unlock(&g_route_mu);
	free(candidates);
	fb_bulk_modify_result_free(out);
	return -1;
}

int fb_bulk_remove_routes(const fb_host_api *host, const fb_route_actor *actor,
                          const char *const *domains, size_t domain_count,
                          int wildcard_all, fb_site site_filter, fb_route_scope scope,
                          fb_bulk_remove_result *out) {
	if (!host || !actor || !out) return -1;
	memset(out, 0, sizeof(*out));

	fb_link_route *to_del = NULL;
	size_t del_count = 0;

	pthread_mutex_lock(&g_route_mu);

	if (domains && domain_count > 0) {
		char (*req)[FB_DOMAIN_MAX] = calloc(domain_count, sizeof(*req));
		const char **ptrs = calloc(domain_count, sizeof(char *));
		size_t req_count = 0;
		if (!req || !ptrs) {
			free(req);
			free(ptrs);
			goto err;
		}
		for (size_t i = 0; i < domain_count; i++) {
			char norm[FB_DOMAIN_MAX];
			if (fb_normalize_domain(domains[i], norm, sizeof(norm)) != 0) continue;
			int dup = 0;
			for (size_t j = 0; j < req_count; j++) {
				if (strcmp(req[j], norm) == 0) {
					dup = 1;
					break;
				}
			}
			if (!dup) {
				snprintf(req[req_count], FB_DOMAIN_MAX, "%s", norm);
				ptrs[req_count] = req[req_count];
				req_count++;
			}
		}
		if (req_count == 0) {
			free(req);
			free(ptrs);
			pthread_mutex_unlock(&g_route_mu);
			return 0;
		}
		char *arr = pg_build_text_array(ptrs, req_count);
		free(ptrs);
		if (!arr) {
			free(req);
			goto err;
		}
		const char *params[1] = { arr };
		hw_app_pg_result res;
		int rc = pg_exec(host,
		                 "SELECT " ROUTE_SELECT_COLS " FROM link_route WHERE domain = ANY($1::text[])",
		                 1, params, &res);
		free(arr);
		if (rc != 0) {
			fb_pg_result_free(&res);
			free(req);
			goto err;
		}
		for (size_t i = 0; i < req_count; i++) {
			int found = 0;
			fb_link_route row;
			for (size_t r = 0; r < res.row_count; r++) {
				if (res.rows[r].cols[0] && strcmp(res.rows[r].cols[0], req[i]) == 0) {
					row_to_route(&res.rows[r], &row);
					found = 1;
					break;
				}
			}
			if (!found) {
				char *cp = fb_strdup(req[i]);
				if (!cp) {
					fb_pg_result_free(&res);
					free(req);
					goto oom;
				}
				FB_PUSH_VEC(out->not_found, out->not_found_count, cp);
				continue;
			}
			if (!fb_can_manage_route(actor, &row)) {
				fb_foreign_refusal fr;
				memset(&fr, 0, sizeof(fr));
				snprintf(fr.domain, sizeof(fr.domain), "%s", req[i]);
				fr.route = row;
				FB_PUSH_VEC(out->foreign, out->foreign_count, fr);
				continue;
			}
			if (site_filter != FB_SITE_NONE && row.site != site_filter) continue;
			FB_PUSH_VEC(to_del, del_count, row);
		}
		fb_pg_result_free(&res);
		free(req);
	} else if (wildcard_all || site_filter != FB_SITE_NONE) {
		/* Never wildcard-wipe server-owned routes unless an explicit list is supplied. */
		if (scope == FB_SCOPE_SERVER) {
			pthread_mutex_unlock(&g_route_mu);
			return 0;
		}
		hw_app_pg_result res;
		int rc;
		if (site_filter != FB_SITE_NONE) {
			const char *p[2] = { actor->user_id, fb_site_key(site_filter) };
			rc = pg_exec(host,
			             "SELECT " ROUTE_SELECT_COLS " FROM link_route "
			             "WHERE owner_id = $1 AND site = $2 ORDER BY domain",
			             2, p, &res);
		} else {
			const char *p[1] = { actor->user_id };
			rc = pg_exec(host,
			             "SELECT " ROUTE_SELECT_COLS " FROM link_route "
			             "WHERE owner_id = $1 ORDER BY domain",
			             1, p, &res);
		}
		if (rc != 0) {
			fb_pg_result_free(&res);
			goto err;
		}
		for (size_t r = 0; r < res.row_count; r++) {
			fb_link_route row;
			row_to_route(&res.rows[r], &row);
			FB_PUSH_VEC(to_del, del_count, row);
		}
		fb_pg_result_free(&res);
	}

	if (del_count > 0) {
		const char **dom_ptrs = calloc(del_count, sizeof(char *));
		if (!dom_ptrs) goto oom;
		for (size_t i = 0; i < del_count; i++) dom_ptrs[i] = to_del[i].domain;
		char *arr = pg_build_text_array(dom_ptrs, del_count);
		free(dom_ptrs);
		if (!arr) goto oom;

		const char *params[1] = { arr };
		hw_app_pg_result res;
		int rc = pg_exec(host,
		                 "WITH _lock AS (SELECT pg_advisory_xact_lock(hashtext('link-route'))) "
		                 "DELETE FROM link_route WHERE domain = ANY($1::text[])",
		                 1, params, &res);
		free(arr);
		fb_pg_result_free(&res);
		if (rc != 0) goto err;

		out->removed = to_del;
		out->removed_count = del_count;
		to_del = NULL;
	}

	pthread_mutex_unlock(&g_route_mu);
	free(to_del);

	if (out->removed_count > 0) {
		const char **rf = calloc(out->removed_count, sizeof(char *));
		if (rf) {
			for (size_t i = 0; i < out->removed_count; i++) rf[i] = out->removed[i].domain;
			sync_redis_dels(host, rf, out->removed_count);
		}
		free(rf);
	}
	return 0;

oom:
err:
	pthread_mutex_unlock(&g_route_mu);
	free(to_del);
	fb_bulk_remove_result_free(out);
	return -1;
}

int fb_bulk_transfer_routes(const fb_host_api *host, const fb_route_actor *actor,
                            const char *const *domains, size_t domain_count,
                            int wildcard_all, const char *to_owner_id,
                            fb_bulk_transfer_result *out) {
	if (!host || !actor || !out) return -1;
	memset(out, 0, sizeof(*out));
	const char *dest_owner = (to_owner_id && to_owner_id[0]) ? to_owner_id : NULL;
	if (!actor->is_staff && dest_owner == NULL) return 0;

	int max_quota = (host->max_user_routes > 0) ? host->max_user_routes : FB_MAX_USER_ROUTES;
	fb_link_route *candidates = NULL;
	size_t cand_count = 0;
	fb_link_route *to_update = NULL;
	size_t upd_count = 0;

	pthread_mutex_lock(&g_route_mu);

	if (domains && domain_count > 0) {
		char (*req)[FB_DOMAIN_MAX] = calloc(domain_count, sizeof(*req));
		const char **ptrs = calloc(domain_count, sizeof(char *));
		size_t req_count = 0;
		if (!req || !ptrs) {
			free(req);
			free(ptrs);
			goto err;
		}
		for (size_t i = 0; i < domain_count; i++) {
			char norm[FB_DOMAIN_MAX];
			if (fb_normalize_domain(domains[i], norm, sizeof(norm)) != 0) continue;
			int dup = 0;
			for (size_t j = 0; j < req_count; j++) {
				if (strcmp(req[j], norm) == 0) {
					dup = 1;
					break;
				}
			}
			if (!dup) {
				snprintf(req[req_count], FB_DOMAIN_MAX, "%s", norm);
				ptrs[req_count] = req[req_count];
				req_count++;
			}
		}
		if (req_count == 0) {
			free(req);
			free(ptrs);
			pthread_mutex_unlock(&g_route_mu);
			return 0;
		}
		char *arr = pg_build_text_array(ptrs, req_count);
		free(ptrs);
		if (!arr) {
			free(req);
			goto err;
		}
		const char *params[1] = { arr };
		hw_app_pg_result res;
		int rc = pg_exec(host,
		                 "SELECT " ROUTE_SELECT_COLS " FROM link_route WHERE domain = ANY($1::text[])",
		                 1, params, &res);
		free(arr);
		if (rc != 0) {
			fb_pg_result_free(&res);
			free(req);
			goto err;
		}
		for (size_t i = 0; i < req_count; i++) {
			int found = 0;
			fb_link_route row;
			for (size_t r = 0; r < res.row_count; r++) {
				if (res.rows[r].cols[0] && strcmp(res.rows[r].cols[0], req[i]) == 0) {
					row_to_route(&res.rows[r], &row);
					found = 1;
					break;
				}
			}
			if (!found) {
				char *cp = fb_strdup(req[i]);
				if (!cp) {
					fb_pg_result_free(&res);
					free(req);
					goto oom;
				}
				FB_PUSH_VEC(out->not_found, out->not_found_count, cp);
				continue;
			}
			if (!fb_can_manage_route(actor, &row)) {
				fb_foreign_refusal fr;
				memset(&fr, 0, sizeof(fr));
				snprintf(fr.domain, sizeof(fr.domain), "%s", req[i]);
				fr.route = row;
				FB_PUSH_VEC(out->foreign, out->foreign_count, fr);
				continue;
			}
			const char *cur = row.owner_id[0] ? row.owner_id : NULL;
			int same = ((cur == NULL && dest_owner == NULL) ||
			            (cur != NULL && dest_owner != NULL && strcmp(cur, dest_owner) == 0));
			if (same) {
				FB_PUSH_VEC(out->unchanged, out->unchanged_count, row);
				continue;
			}
			FB_PUSH_VEC(candidates, cand_count, row);
		}
		fb_pg_result_free(&res);
		free(req);
	} else if (wildcard_all) {
		const char *p[1] = { actor->user_id };
		hw_app_pg_result res;
		int rc = pg_exec(host,
		                 "SELECT " ROUTE_SELECT_COLS " FROM link_route WHERE owner_id = $1 ORDER BY domain",
		                 1, p, &res);
		if (rc != 0) {
			fb_pg_result_free(&res);
			goto err;
		}
		for (size_t r = 0; r < res.row_count; r++) {
			fb_link_route row;
			row_to_route(&res.rows[r], &row);
			const char *cur = row.owner_id[0] ? row.owner_id : NULL;
			int same = ((cur == NULL && dest_owner == NULL) ||
			            (cur != NULL && dest_owner != NULL && strcmp(cur, dest_owner) == 0));
			if (same) {
				FB_PUSH_VEC(out->unchanged, out->unchanged_count, row);
			} else {
				FB_PUSH_VEC(candidates, cand_count, row);
			}
		}
		fb_pg_result_free(&res);
	}

	if (cand_count > 0) {
		int recip_count = (dest_owner && !actor->is_staff) ? fb_count_owner_routes(host, dest_owner) : 0;
		for (size_t i = 0; i < cand_count; i++) {
			if (dest_owner && !actor->is_staff && recip_count >= max_quota) {
				char *cp = fb_strdup(candidates[i].domain);
				if (!cp) goto oom;
				FB_PUSH_VEC(out->quota_exceeded, out->quota_exceeded_count, cp);
				continue;
			}
			if (dest_owner && !actor->is_staff) recip_count++;
			FB_PUSH_VEC(to_update, upd_count, candidates[i]);
		}
	}

	if (upd_count > 0) {
		const char **dom_ptrs = calloc(upd_count, sizeof(char *));
		if (!dom_ptrs) goto oom;
		for (size_t i = 0; i < upd_count; i++) dom_ptrs[i] = to_update[i].domain;
		char *arr = pg_build_text_array(dom_ptrs, upd_count);
		free(dom_ptrs);
		if (!arr) goto oom;

		const char *params[3] = { arr, dest_owner, actor->user_id };
		hw_app_pg_result res;
		int rc = pg_exec(host,
		                 "WITH _lock AS (SELECT pg_advisory_xact_lock(hashtext('link-route'))) "
		                 "UPDATE link_route SET owner_id = $2, added_by = $3, updated_at = NOW() "
		                 "WHERE domain = ANY($1::text[]) RETURNING " ROUTE_SELECT_COLS,
		                 3, params, &res);
		free(arr);
		if (rc != 0) {
			fb_pg_result_free(&res);
			goto err;
		}
		for (size_t r = 0; r < res.row_count; r++) {
			fb_link_route updated;
			row_to_route(&res.rows[r], &updated);
			fb_transfer_item item;
			memset(&item, 0, sizeof(item));
			item.route = updated;
			for (size_t u = 0; u < upd_count; u++) {
				if (strcmp(to_update[u].domain, updated.domain) == 0) {
					snprintf(item.previous_owner_id, sizeof(item.previous_owner_id),
					         "%s", to_update[u].owner_id);
					break;
				}
			}
			FB_PUSH_VEC(out->transferred, out->transferred_count, item);
		}
		fb_pg_result_free(&res);
	}

	pthread_mutex_unlock(&g_route_mu);
	free(candidates);
	free(to_update);
	return 0;

oom:
err:
	pthread_mutex_unlock(&g_route_mu);
	free(candidates);
	free(to_update);
	fb_bulk_transfer_result_free(out);
	return -1;
}

int fb_list_actor_routes(const fb_host_api *host, const fb_route_actor *actor,
                         fb_route_scope scope, const char *owner_id, fb_site site_filter,
                         fb_link_route **out_routes, size_t *out_count) {
	if (!host || !actor || !out_routes || !out_count) return -1;
	*out_routes = NULL;
	*out_count = 0;

	fb_route_scope eff = actor->is_staff ? scope : FB_SCOPE_MINE;
	const char *site_str = (site_filter != FB_SITE_NONE) ? fb_site_key(site_filter) : NULL;
	hw_app_pg_result res;
	int rc;

	if (!actor->is_staff || eff == FB_SCOPE_MINE) {
		if (site_str) {
			const char *p[2] = { actor->user_id, site_str };
			rc = pg_exec(host,
			             "SELECT " ROUTE_SELECT_COLS " FROM link_route "
			             "WHERE owner_id = $1 AND site = $2 ORDER BY domain",
			             2, p, &res);
		} else {
			const char *p[1] = { actor->user_id };
			rc = pg_exec(host,
			             "SELECT " ROUTE_SELECT_COLS " FROM link_route "
			             "WHERE owner_id = $1 ORDER BY domain",
			             1, p, &res);
		}
	} else if (owner_id && owner_id[0]) {
		if (site_str) {
			const char *p[3] = { actor->brand_key, owner_id, site_str };
			rc = pg_exec(host,
			             "SELECT " ROUTE_SELECT_COLS " FROM link_route "
			             "WHERE brand = $1 AND owner_id = $2 AND site = $3 ORDER BY domain",
			             3, p, &res);
		} else {
			const char *p[2] = { actor->brand_key, owner_id };
			rc = pg_exec(host,
			             "SELECT " ROUTE_SELECT_COLS " FROM link_route "
			             "WHERE brand = $1 AND owner_id = $2 ORDER BY domain",
			             2, p, &res);
		}
	} else if (eff == FB_SCOPE_SERVER) {
		if (site_str) {
			const char *p[2] = { actor->brand_key, site_str };
			rc = pg_exec(host,
			             "SELECT " ROUTE_SELECT_COLS " FROM link_route "
			             "WHERE brand = $1 AND owner_id IS NULL AND site = $2 ORDER BY domain",
			             2, p, &res);
		} else {
			const char *p[1] = { actor->brand_key };
			rc = pg_exec(host,
			             "SELECT " ROUTE_SELECT_COLS " FROM link_route "
			             "WHERE brand = $1 AND owner_id IS NULL ORDER BY domain",
			             1, p, &res);
		}
	} else if (eff == FB_SCOPE_USERS) {
		if (site_str) {
			const char *p[2] = { actor->brand_key, site_str };
			rc = pg_exec(host,
			             "SELECT " ROUTE_SELECT_COLS " FROM link_route "
			             "WHERE brand = $1 AND owner_id IS NOT NULL AND site = $2 ORDER BY domain",
			             2, p, &res);
		} else {
			const char *p[1] = { actor->brand_key };
			rc = pg_exec(host,
			             "SELECT " ROUTE_SELECT_COLS " FROM link_route "
			             "WHERE brand = $1 AND owner_id IS NOT NULL ORDER BY domain",
			             1, p, &res);
		}
	} else {
		if (site_str) {
			const char *p[2] = { actor->brand_key, site_str };
			rc = pg_exec(host,
			             "SELECT " ROUTE_SELECT_COLS " FROM link_route "
			             "WHERE brand = $1 AND site = $2 ORDER BY domain",
			             2, p, &res);
		} else {
			const char *p[1] = { actor->brand_key };
			rc = pg_exec(host,
			             "SELECT " ROUTE_SELECT_COLS " FROM link_route "
			             "WHERE brand = $1 ORDER BY domain",
			             1, p, &res);
		}
	}

	if (rc != 0) {
		fb_pg_result_free(&res);
		return -1;
	}
	if (res.row_count > 0) {
		fb_link_route *arr = calloc(res.row_count, sizeof(*arr));
		if (!arr) {
			fb_pg_result_free(&res);
			return -1;
		}
		for (size_t i = 0; i < res.row_count; i++) row_to_route(&res.rows[i], &arr[i]);
		*out_routes = arr;
		*out_count = res.row_count;
	}
	fb_pg_result_free(&res);
	return 0;
}

int fb_search_actor_routes(const fb_host_api *host, const fb_route_actor *actor,
                           const char *fragment, size_t limit,
                           char ***out_domains, size_t *out_count) {
	if (!host || !actor || !out_domains || !out_count) return -1;
	*out_domains = NULL;
	*out_count = 0;
	if (limit == 0 || limit > 25) limit = 25;

	char escaped[256];
	escape_like(fragment ? fragment : "", escaped, sizeof(escaped));
	char pattern[264];
	snprintf(pattern, sizeof(pattern), "%%%s%%", escaped);
	char lim_str[16];
	snprintf(lim_str, sizeof(lim_str), "%zu", limit);

	hw_app_pg_result res;
	int rc;
	if (actor->is_staff) {
		const char *p[4] = { actor->brand_key, actor->user_id, pattern, lim_str };
		rc = pg_exec(host,
		             "SELECT domain FROM link_route "
		             "WHERE (brand = $1 OR owner_id = $2) AND domain LIKE $3 ORDER BY domain LIMIT $4::int",
		             4, p, &res);
	} else {
		const char *p[3] = { actor->user_id, pattern, lim_str };
		rc = pg_exec(host,
		             "SELECT domain FROM link_route "
		             "WHERE owner_id = $1 AND domain LIKE $2 ORDER BY domain LIMIT $3::int",
		             3, p, &res);
	}
	if (rc != 0) {
		fb_pg_result_free(&res);
		return -1;
	}
	if (res.row_count > 0) {
		char **list = calloc(res.row_count, sizeof(char *));
		if (!list) {
			fb_pg_result_free(&res);
			return -1;
		}
		size_t n = 0;
		for (size_t i = 0; i < res.row_count; i++) {
			if (res.rows[i].col_count > 0 && res.rows[i].cols[0]) {
				list[n] = fb_strdup(res.rows[i].cols[0]);
				if (list[n]) n++;
			}
		}
		*out_domains = list;
		*out_count = n;
	}
	fb_pg_result_free(&res);
	return 0;
}

int fb_match_route(const fb_host_api *host, const char *domain, fb_link_route *out_route) {
	if (!host || !domain || !out_route) return -1;
	char norm[FB_DOMAIN_MAX];
	if (fb_normalize_domain(domain, norm, sizeof(norm)) != 0) return 0;

	char sufs[FB_DOMAIN_MAX_LABELS][FB_DOMAIN_MAX];
	size_t ns = fb_domain_suffixes(norm, sufs, FB_DOMAIN_MAX_LABELS);
	const char *ptrs[FB_DOMAIN_MAX_LABELS];
	for (size_t i = 0; i < ns; i++) ptrs[i] = sufs[i];

	char *arr = pg_build_text_array(ptrs, ns);
	if (!arr) return -1;
	const char *p[1] = { arr };
	hw_app_pg_result res;
	int rc = pg_exec(host,
	                 "SELECT " ROUTE_SELECT_COLS " FROM link_route "
	                 "WHERE domain = ANY($1::text[]) ORDER BY length(domain) DESC LIMIT 1",
	                 1, p, &res);
	free(arr);
	if (rc != 0) {
		fb_pg_result_free(&res);
		return -1;
	}
	if (res.row_count == 0) {
		fb_pg_result_free(&res);
		return 0;
	}
	row_to_route(&res.rows[0], out_route);
	fb_pg_result_free(&res);
	return 1;
}

int fb_route_link_host(const fb_host_api *host, const fb_brand_cfg *brand, const char *url,
                       const char *added_by, fb_link_route *out_route, int *out_status) {
	if (!host || !brand || !url || !out_status) return -1;
	*out_status = 0;
	if (out_route) memset(out_route, 0, sizeof(*out_route));

	char norm[FB_DOMAIN_MAX];
	if (fb_normalize_domain(url, norm, sizeof(norm)) != 0) {
		*out_status = 0; /* not-a-domain */
		return 0;
	}

	pthread_mutex_lock(&g_route_mu);

	fb_link_route *covering = NULL;
	size_t covering_count = 0;
	if (fetch_covering_rows(host, norm, &covering, &covering_count) != 0) {
		pthread_mutex_unlock(&g_route_mu);
		return -1;
	}

	const fb_link_route *cov = fb_covering_route(norm, covering, covering_count);
	if (cov) {
		if (out_route) *out_route = *cov;
		*out_status = str_eq_ci(cov->brand, brand->key) ? 2 : 3; /* 2=covered, 3=foreign */
		free(covering);
		pthread_mutex_unlock(&g_route_mu);
		return 0;
	}
	free(covering);

	fb_site def_site = fb_default_site_for_brand(brand);
	const char *site_str = fb_site_key(def_site);
	const char *params[4] = { norm, site_str, brand->key, added_by ? added_by : "" };
	hw_app_pg_result res;
	int rc = pg_exec(host,
	                 "WITH _lock AS (SELECT pg_advisory_xact_lock(hashtext('link-route'))) "
	                 "INSERT INTO link_route (domain, site, brand, owner_id, added_by) "
	                 "VALUES ($1, $2, $3, NULL, $4) RETURNING " ROUTE_SELECT_COLS,
	                 4, params, &res);
	if (rc != 0 || res.row_count == 0) {
		fb_pg_result_free(&res);
		pthread_mutex_unlock(&g_route_mu);
		return -1;
	}
	fb_link_route created;
	row_to_route(&res.rows[0], &created);
	fb_pg_result_free(&res);
	pthread_mutex_unlock(&g_route_mu);

	if (out_route) *out_route = created;
	*out_status = 1; /* created */
	const char *rf[1] = { created.domain };
	const char *rv[1] = { site_str };
	sync_redis_sets(host, rf, rv, 1);
	return 0;
}

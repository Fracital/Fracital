/*
 * domain_core.h - Standalone C11 domain normalization, bulk parsing, ownership
 * rules, and Postgres/Redis link-routing helpers for the Fracital Discord bot.
 */
#ifndef FRACITAL_BOT_DOMAIN_CORE_H
#define FRACITAL_BOT_DOMAIN_CORE_H

#include <stddef.h>
#include <stdint.h>

#include "fracital_bot_abi.h"

#ifdef __cplusplus
extern "C" {
#endif

#define FB_ROUTE_KEY          "linkroute:v1"
#define FB_READY_FIELD        "__ready"
#define FB_SEED_PREFIX        "seed:"
#define FB_MAX_USER_ROUTES    200
#define FB_MAX_BULK_USER      100
#define FB_MAX_BULK_STAFF     250
#define FB_DOMAIN_MAX         256
#define FB_DOMAIN_MAX_LABELS  128
#define FB_ID_MAX             64
#define FB_BRAND_MAX          64
#define FB_REASON_MAX         256

typedef enum fb_site {
	FB_SITE_NONE = 0,
	FB_SITE_FRACITAL = 1,
	FB_SITE_STOMP = 2,
	FB_SITE_ABSTRACT = 3,
	FB_SITE_HOLY = 4,
	FB_SITE_SPLASH = 5
} fb_site;

#define FB_SITE_DEFAULT FB_SITE_FRACITAL

typedef enum fb_route_scope {
	FB_SCOPE_MINE = 0,
	FB_SCOPE_SERVER = 1,
	FB_SCOPE_USERS = 2,
	FB_SCOPE_ALL = 3
} fb_route_scope;

typedef enum fb_claim_kind {
	FB_CLAIM_NEW = 0,
	FB_CLAIM_OWN = 1,
	FB_CLAIM_FOREIGN = 2,
	FB_CLAIM_FOREIGN_CHILD = 3
} fb_claim_kind;

typedef struct fb_domain_entry {
	char domain[FB_DOMAIN_MAX];
	fb_site site;
} fb_domain_entry;

typedef struct fb_parsed_domains {
	fb_domain_entry *entries;
	size_t entry_count;
	char **invalid;
	size_t invalid_count;
} fb_parsed_domains;

typedef struct fb_route_actor {
	char user_id[FB_ID_MAX];
	char brand_key[FB_BRAND_MAX];
	int is_staff;
} fb_route_actor;

typedef struct fb_link_route {
	char domain[FB_DOMAIN_MAX];
	fb_site site;
	char brand[FB_BRAND_MAX];
	char owner_id[FB_ID_MAX]; /* empty string means NULL (server/brand-owned) */
	char added_by[FB_ID_MAX];
	int64_t added_at;
	int64_t updated_at;
} fb_link_route;

typedef struct fb_claim_decision {
	fb_claim_kind kind;
	const fb_link_route *route;
} fb_claim_decision;

typedef struct fb_route_change {
	fb_link_route route;
	fb_link_route previous;
} fb_route_change;

typedef struct fb_foreign_refusal {
	char domain[FB_DOMAIN_MAX];
	fb_link_route route;
} fb_foreign_refusal;

typedef struct fb_reserved_refusal {
	char domain[FB_DOMAIN_MAX];
	char reason[FB_REASON_MAX];
} fb_reserved_refusal;

typedef struct fb_bulk_claim_result {
	fb_link_route *added;
	size_t added_count;
	fb_route_change *changed;
	size_t changed_count;
	fb_link_route *unchanged;
	size_t unchanged_count;
	fb_foreign_refusal *foreign;
	size_t foreign_count;
	char **foreign_child;
	size_t foreign_child_count;
	fb_reserved_refusal *reserved;
	size_t reserved_count;
	char **quota_exceeded;
	size_t quota_exceeded_count;
} fb_bulk_claim_result;

typedef struct fb_bulk_modify_result {
	fb_route_change *changed;
	size_t changed_count;
	fb_link_route *unchanged;
	size_t unchanged_count;
	char **not_found;
	size_t not_found_count;
	fb_foreign_refusal *foreign;
	size_t foreign_count;
} fb_bulk_modify_result;

typedef struct fb_bulk_remove_result {
	fb_link_route *removed;
	size_t removed_count;
	char **not_found;
	size_t not_found_count;
	fb_foreign_refusal *foreign;
	size_t foreign_count;
} fb_bulk_remove_result;

typedef struct fb_transfer_item {
	fb_link_route route;
	char previous_owner_id[FB_ID_MAX];
} fb_transfer_item;

typedef struct fb_bulk_transfer_result {
	fb_transfer_item *transferred;
	size_t transferred_count;
	fb_link_route *unchanged;
	size_t unchanged_count;
	char **not_found;
	size_t not_found_count;
	fb_foreign_refusal *foreign;
	size_t foreign_count;
	char **quota_exceeded;
	size_t quota_exceeded_count;
} fb_bulk_transfer_result;

/* ---- Pure site, domain, and ownership helpers (zero I/O) ---- */

fb_site fb_parse_site_alias(const char *raw);
const char *fb_site_key(fb_site site);
const char *fb_site_name(fb_site site);
fb_site fb_default_site_for_brand(const fb_brand_cfg *brand);
const char *fb_edge_target_for_site(fb_site site);

/*
 * Normalizes a domain or URL into lowercase canonical form:
 * strips scheme, path, query, fragment, port, '<>', leading '*.', trailing dots,
 * and leading 'www.' (when another dot follows). Rejects IPs, single labels,
 * bad labels, credentials, and '__ready'. Returns 0 on success, -1 on invalid.
 */
int fb_normalize_domain(const char *raw, char *out, size_t out_cap);

/*
 * Populates `out` with `domain` and all parent suffixes, most specific first.
 * Returns the number of suffixes written.
 */
size_t fb_domain_suffixes(const char *domain, char out[][FB_DOMAIN_MAX], size_t max_out);

/*
 * Parses single or multi-line domain input with '#' comments, 'domain site',
 * 'domain -> site', 'domain, site', and space/comma/semicolon lists.
 * Deduplicates by domain (later wins). Returns 0 on success, -1 on OOM.
 */
int fb_parse_domain_input(const char *raw, fb_site default_site, fb_parsed_domains *out);
void fb_parsed_domains_free(fb_parsed_domains *p);

/*
 * Returns 1 if `domain` is blocked (reserved TLD, shared dynamic-DNS apex, or
 * protected infrastructure zone for non-staff) and writes a human explanation
 * into `reason_out`. Returns 0 when allowed.
 */
int fb_is_reserved_domain(const char *domain, int is_staff, const char *const *protected_zones,
                          size_t protected_zone_count, char *reason_out, size_t reason_cap);

/* Ownership and anti-squatting decisions. */
int fb_can_manage_route(const fb_route_actor *actor, const fb_link_route *route);
const fb_link_route *fb_covering_route(const char *domain, const fb_link_route *covering, size_t covering_count);
fb_claim_decision fb_decide_actor_claim(const fb_route_actor *actor, const char *domain,
                                        const fb_link_route *covering, size_t covering_count,
                                        int has_foreign_child);

/* Privacy-safe refusal string; never leaks another user's Discord ID. */
void fb_owned_elsewhere(const char *domain, const fb_link_route *route, const char *brand_name,
                        char *out, size_t out_cap);

/* ---- Postgres & Redis helpers ---- */

void fb_pg_result_free(hw_app_pg_result *res);

void fb_bulk_claim_result_free(fb_bulk_claim_result *r);
void fb_bulk_modify_result_free(fb_bulk_modify_result *r);
void fb_bulk_remove_result_free(fb_bulk_remove_result *r);
void fb_bulk_transfer_result_free(fb_bulk_transfer_result *r);

int fb_bulk_claim_routes(const fb_host_api *host, const fb_route_actor *actor,
                         const fb_domain_entry *entries, size_t entry_count,
                         const char *explicit_owner_id, int has_explicit_owner,
                         fb_bulk_claim_result *out);

int fb_bulk_modify_routes(const fb_host_api *host, const fb_route_actor *actor,
                          const char *const *domains, size_t domain_count,
                          int wildcard_all, fb_site from_site, fb_route_scope scope,
                          fb_site new_site, fb_bulk_modify_result *out);

int fb_bulk_remove_routes(const fb_host_api *host, const fb_route_actor *actor,
                          const char *const *domains, size_t domain_count,
                          int wildcard_all, fb_site site_filter, fb_route_scope scope,
                          fb_bulk_remove_result *out);

int fb_bulk_transfer_routes(const fb_host_api *host, const fb_route_actor *actor,
                            const char *const *domains, size_t domain_count,
                            int wildcard_all, const char *to_owner_id,
                            fb_bulk_transfer_result *out);

int fb_list_actor_routes(const fb_host_api *host, const fb_route_actor *actor,
                         fb_route_scope scope, const char *owner_id, fb_site site_filter,
                         fb_link_route **out_routes, size_t *out_count);

int fb_search_actor_routes(const fb_host_api *host, const fb_route_actor *actor,
                           const char *fragment, size_t limit,
                           char ***out_domains, size_t *out_count);

int fb_match_route(const fb_host_api *host, const char *domain, fb_link_route *out_route);
int fb_count_owner_routes(const fb_host_api *host, const char *owner_id);

/*
 * Route side of /linkadmin add.
 * out_status: 0 = not-a-domain, 1 = created, 2 = covered, 3 = foreign.
 * Returns 0 on success, -1 on DB error.
 */
int fb_route_link_host(const fb_host_api *host, const fb_brand_cfg *brand, const char *url,
                       const char *added_by, fb_link_route *out_route, int *out_status);

#ifdef __cplusplus
}
#endif

#endif

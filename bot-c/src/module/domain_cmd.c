/*
 * domain_cmd.c - /domain slash command, autocomplete, pagination/confirm
 * component handlers, paste modal handlers, and 2.5s DNS check for /domain info.
 */
#define _POSIX_C_SOURCE 200809L

#include "module_internal.h"

#include <arpa/inet.h>
#include <ctype.h>
#include <netdb.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <time.h>

#define FB_MAX_ATTACHMENT_BYTES 262144U
#define FB_PAGE_CHARS           1800U
#define FB_DNS_TIMEOUT_MS       2500

static const char *k_not_here = "Link routing is not set up for this server.";
static const char *k_blocked = "Your account is currently restricted from managing domains here.";
static const char *k_rate_limited = "You are updating domains too quickly. Wait a minute and try again.";
static const char *k_unrouted = "shows a placeholder page until someone adds it with /domain add";

/* ---- String builder helper ---- */

typedef struct strbuf {
	char *buf;
	size_t len;
	size_t cap;
} strbuf;

static void sb_init(strbuf *sb, char *buf, size_t cap) {
	sb->buf = buf;
	sb->len = 0;
	sb->cap = cap;
	if (cap > 0) buf[0] = '\0';
}

static void sb_appendf(strbuf *sb, const char *fmt, ...) {
	if (!sb || sb->len + 1 >= sb->cap) return;
	va_list ap;
	va_start(ap, fmt);
	int n = vsnprintf(sb->buf + sb->len, sb->cap - sb->len, fmt, ap);
	va_end(ap);
	if (n > 0) {
		size_t add = (size_t)n;
		if (sb->len + add >= sb->cap) sb->len = sb->cap - 1;
		else sb->len += add;
	}
}

static void make_actor(const fb_brand_cfg *brand, const fb_interaction *ix, fb_route_actor *out) {
	memset(out, 0, sizeof(*out));
	if (ix->user_id) snprintf(out->user_id, sizeof(out->user_id), "%s", ix->user_id);
	if (brand && brand->key) snprintf(out->brand_key, sizeof(out->brand_key), "%s", brand->key);
	out->is_staff = ix->is_staff ? 1 : 0;
}

static fb_route_scope parse_scope(const char *raw, int is_staff, int allow_extended) {
	if (!is_staff || !raw) return FB_SCOPE_MINE;
	if (strcmp(raw, "server") == 0) return FB_SCOPE_SERVER;
	if (allow_extended) {
		if (strcmp(raw, "users") == 0) return FB_SCOPE_USERS;
		if (strcmp(raw, "all") == 0) return FB_SCOPE_ALL;
	}
	return FB_SCOPE_MINE;
}

static const char *scope_key(fb_route_scope scope) {
	switch (scope) {
	case FB_SCOPE_SERVER: return "server";
	case FB_SCOPE_USERS:  return "users";
	case FB_SCOPE_ALL:    return "all";
	default:              return "mine";
	}
}

static void format_who(const char *added_by, char *out, size_t cap) {
	if (!added_by || !added_by[0]) {
		snprintf(out, cap, "unknown");
		return;
	}
	if (fb_is_snowflake(added_by)) {
		snprintf(out, cap, "<@%s>", added_by);
	} else if (strncmp(added_by, FB_SEED_PREFIX, strlen(FB_SEED_PREFIX)) == 0) {
		snprintf(out, cap, "the %s seed", added_by + strlen(FB_SEED_PREFIX));
	} else {
		snprintf(out, cap, "%s", added_by);
	}
}

/* ---- Attachment text extraction ---- */

static int has_allowed_text_ext(const char *name) {
	if (!name || !name[0]) return 1;
	const char *dot = strrchr(name, '.');
	if (!dot) return 1;
	return strcasecmp(dot, ".txt") == 0 || strcasecmp(dot, ".csv") == 0 || strcasecmp(dot, ".list") == 0;
}

/* Collects combined text from optional string + attachment. Caller frees *out_text. */
static int collect_raw_text(const char *text_opt, const fb_option *file_opt,
                            char **out_text, char *err_buf, size_t err_cap) {
	*out_text = NULL;
	size_t text_len = (text_opt && text_opt[0]) ? strlen(text_opt) : 0;
	size_t file_len = 0;

	if (file_opt && (file_opt->attachment_bytes_len > 0 || file_opt->attachment_size > 0 ||
	                 (file_opt->attachment_name && file_opt->attachment_name[0]))) {
		size_t fsize = file_opt->attachment_size > 0 ? file_opt->attachment_size : file_opt->attachment_bytes_len;
		if (fsize > FB_MAX_ATTACHMENT_BYTES) {
			snprintf(err_buf, err_cap, "Attachment `%s` is too large (max %u KiB).",
			         file_opt->attachment_name ? file_opt->attachment_name : "file",
			         (unsigned)(FB_MAX_ATTACHMENT_BYTES / 1024U));
			return -1;
		}
		if (!has_allowed_text_ext(file_opt->attachment_name)) {
			snprintf(err_buf, err_cap, "Attachment `%s` must be a plain text (.txt or .csv) file.",
			         file_opt->attachment_name ? file_opt->attachment_name : "file");
			return -1;
		}
		if (!file_opt->attachment_bytes || file_opt->attachment_bytes_len == 0) {
			snprintf(err_buf, err_cap, "Could not read `%s`: attachment payload was empty.",
			         file_opt->attachment_name ? file_opt->attachment_name : "file");
			return -1;
		}
		file_len = file_opt->attachment_bytes_len;
	}

	char *buf = malloc(text_len + file_len + 4);
	if (!buf) {
		snprintf(err_buf, err_cap, "Out of memory reading domain input.");
		return -1;
	}
	size_t pos = 0;
	if (text_len > 0) {
		memcpy(buf + pos, text_opt, text_len);
		pos += text_len;
		if (file_len > 0) buf[pos++] = '\n';
	}
	if (file_len > 0) {
		memcpy(buf + pos, file_opt->attachment_bytes, file_len);
		pos += file_len;
	}
	buf[pos] = '\0';
	*out_text = buf;
	return 0;
}

/* ---- 2.5s timeout DNS check using getaddrinfo ---- */

typedef struct dns_job {
	pthread_mutex_t mu;
	pthread_cond_t cv;
	int done;
	int refcount;
	char domain[FB_DOMAIN_MAX];
	char ips[8][INET6_ADDRSTRLEN];
	size_t ip_count;
} dns_job;

static void dns_job_release(dns_job *job) {
	pthread_mutex_lock(&job->mu);
	int rem = --job->refcount;
	pthread_mutex_unlock(&job->mu);
	if (rem <= 0) {
		pthread_cond_destroy(&job->cv);
		pthread_mutex_destroy(&job->mu);
		free(job);
	}
}

static void *dns_worker_fn(void *arg) {
	dns_job *job = arg;
	struct addrinfo hints;
	memset(&hints, 0, sizeof(hints));
	hints.ai_family = AF_UNSPEC;
	hints.ai_socktype = SOCK_STREAM;

	struct addrinfo *res = NULL;
	if (getaddrinfo(job->domain, NULL, &hints, &res) == 0 && res) {
		pthread_mutex_lock(&job->mu);
		for (struct addrinfo *p = res; p && job->ip_count < 8; p = p->ai_next) {
			char ipbuf[INET6_ADDRSTRLEN];
			const void *addr = NULL;
			if (p->ai_family == AF_INET) addr = &((struct sockaddr_in *)p->ai_addr)->sin_addr;
			else if (p->ai_family == AF_INET6) addr = &((struct sockaddr_in6 *)p->ai_addr)->sin6_addr;
			if (!addr || !inet_ntop(p->ai_family, addr, ipbuf, sizeof(ipbuf))) continue;
			int dup = 0;
			for (size_t i = 0; i < job->ip_count; i++) {
				if (strcmp(job->ips[i], ipbuf) == 0) {
					dup = 1;
					break;
				}
			}
			if (!dup) {
				snprintf(job->ips[job->ip_count], INET6_ADDRSTRLEN, "%s", ipbuf);
				job->ip_count++;
			}
		}
		pthread_mutex_unlock(&job->mu);
		freeaddrinfo(res);
	}

	pthread_mutex_lock(&job->mu);
	job->done = 1;
	pthread_cond_signal(&job->cv);
	pthread_mutex_unlock(&job->mu);

	dns_job_release(job);
	return NULL;
}

static int ip_in_edge_list(const fb_host_api *host, const char *ip) {
	if (!host || !host->edge_ips || !ip) return 0;
	for (size_t i = 0; i < host->edge_ip_count; i++) {
		if (host->edge_ips[i] && strcmp(host->edge_ips[i], ip) == 0) return 1;
	}
	return 0;
}

static void check_dns_status(const fb_host_api *host, const char *domain, fb_site site,
                             char *out, size_t out_cap) {
	const char *target = fb_edge_target_for_site(site != FB_SITE_NONE ? site : FB_SITE_DEFAULT);
	dns_job *job = calloc(1, sizeof(*job));
	if (!job) {
		snprintf(out, out_cap, "DNS: lookup unavailable.");
		return;
	}
	pthread_mutex_init(&job->mu, NULL);
	pthread_cond_init(&job->cv, NULL);
	job->refcount = 2;
	snprintf(job->domain, sizeof(job->domain), "%s", domain);

	pthread_t tid;
	pthread_attr_t attr;
	pthread_attr_init(&attr);
	pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
	if (pthread_create(&tid, &attr, dns_worker_fn, job) != 0) {
		pthread_attr_destroy(&attr);
		job->refcount = 1;
		dns_job_release(job);
		snprintf(out, out_cap, "DNS: lookup unavailable.");
		return;
	}
	pthread_attr_destroy(&attr);

	struct timespec ts;
	clock_gettime(CLOCK_REALTIME, &ts);
	ts.tv_sec += FB_DNS_TIMEOUT_MS / 1000;
	ts.tv_nsec += (FB_DNS_TIMEOUT_MS % 1000) * 1000000L;
	if (ts.tv_nsec >= 1000000000L) {
		ts.tv_sec += 1;
		ts.tv_nsec -= 1000000000L;
	}

	pthread_mutex_lock(&job->mu);
	while (!job->done) {
		if (pthread_cond_timedwait(&job->cv, &job->mu, &ts) != 0) break;
	}
	int timed_out = !job->done;
	size_t ip_count = job->ip_count;
	char ips[8][INET6_ADDRSTRLEN];
	memcpy(ips, job->ips, sizeof(ips));
	pthread_mutex_unlock(&job->mu);
	dns_job_release(job);

	if (timed_out) {
		snprintf(out, out_cap,
		         "DNS: lookup timed out after 2.5s. Point a CNAME to `%s` (or an A record at the apex).",
		         target);
		return;
	}
	if (ip_count == 0) {
		snprintf(out, out_cap,
		         "DNS: no A or AAAA records found yet. Point a CNAME to `%s` (or an A record at the apex).",
		         target);
		return;
	}

	char matched[256] = { 0 };
	size_t mlen = 0;
	for (size_t i = 0; i < ip_count; i++) {
		if (ip_in_edge_list(host, ips[i])) {
			mlen += (size_t)snprintf(matched + mlen, sizeof(matched) - mlen,
			                         "%s%s", mlen ? ", " : "", ips[i]);
		}
	}
	if (mlen > 0) {
		snprintf(out, out_cap, "DNS: resolves to the edge (%s, edge ready).", matched);
		return;
	}

	char sample[256] = { 0 };
	size_t slen = 0;
	for (size_t i = 0; i < ip_count && i < 3; i++) {
		slen += (size_t)snprintf(sample + slen, sizeof(sample) - slen,
		                         "%s%s", slen ? ", " : "", ips[i]);
	}
	if (host && host->edge_ip_count > 0) {
		snprintf(out, out_cap,
		         "DNS: resolves to %s (expected edge IP or CNAME to `%s`); if proxied through Cloudflare, this is fine.",
		         sample, target);
	} else {
		snprintf(out, out_cap,
		         "DNS: resolves to %s; if proxied through Cloudflare, this is fine.", sample);
	}
}

/* ---- Bulk execution formatters ---- */

static void append_domain_sample_routes(strbuf *sb, const fb_link_route *arr, size_t cnt, int show_site) {
	size_t lim = cnt < 12 ? cnt : 12;
	for (size_t i = 0; i < lim; i++) {
		if (show_site) {
			sb_appendf(sb, "%s`%s` -> %s", i ? ", " : "", arr[i].domain, fb_site_name(arr[i].site));
		} else {
			sb_appendf(sb, "%s`%s`", i ? ", " : "", arr[i].domain);
		}
	}
	if (cnt > lim) sb_appendf(sb, " (+%zu more)", cnt - lim);
}

static void append_domain_sample_strs(strbuf *sb, char *const *arr, size_t cnt) {
	size_t lim = cnt < 12 ? cnt : 12;
	for (size_t i = 0; i < lim; i++) {
		sb_appendf(sb, "%s`%s`", i ? ", " : "", arr[i]);
	}
	if (cnt > lim) sb_appendf(sb, " (+%zu more)", cnt - lim);
}

static void run_bulk_add(fb_mod_state *st, const fb_brand_cfg *brand, const fb_route_actor *actor,
                         const char *raw_text, fb_site default_site, int community,
                         const char *explicit_owner_id, int has_explicit_owner, fb_reply *reply) {
	fb_parsed_domains parsed;
	if (fb_parse_domain_input(raw_text, default_site, &parsed) != 0) {
		fb_reply_ephemeral(reply, "Failed to parse domain input.");
		return;
	}
	size_t limit = actor->is_staff ? FB_MAX_BULK_STAFF : FB_MAX_BULK_USER;
	if (parsed.entry_count == 0) {
		strbuf sb;
		sb_init(&sb, reply->content, sizeof(reply->content));
		reply->ephemeral = 1;
		if (parsed.invalid_count > 0) {
			sb_appendf(&sb, "No valid domains found. Invalid tokens: ");
			append_domain_sample_strs(&sb, parsed.invalid, parsed.invalid_count);
		} else {
			sb_appendf(&sb, "No domains provided.");
		}
		fb_parsed_domains_free(&parsed);
		return;
	}
	if (parsed.entry_count > limit) {
		reply->ephemeral = 1;
		snprintf(reply->content, sizeof(reply->content),
		         "Too many domains in one request (%zu, max %zu). Split into smaller batches or upload multiple files.",
		         parsed.entry_count, limit);
		fb_parsed_domains_free(&parsed);
		return;
	}

	fb_bulk_claim_result res;
	if (fb_bulk_claim_routes(st->host, actor, parsed.entries, parsed.entry_count,
	                         explicit_owner_id, has_explicit_owner, &res) != 0) {
		fb_parsed_domains_free(&parsed);
		fb_reply_ephemeral(reply, "Database error while saving domains. Try again.");
		return;
	}

	/* Optional staff community pool add. */
	size_t pool_added = 0, pool_restored = 0, pool_existing = 0;
	int pool_done = 0;
	if (actor->is_staff && community) {
		size_t total_ok = res.added_count + res.changed_count + res.unchanged_count;
		if (total_ok > 0) {
			char **urls = calloc(total_ok, sizeof(char *));
			size_t ucnt = 0;
			if (urls) {
				for (size_t i = 0; i < res.added_count; i++) {
					char u[320];
					snprintf(u, sizeof(u), "https://%s", res.added[i].domain);
					urls[ucnt] = malloc(strlen(u) + 1);
					if (urls[ucnt]) {
						strcpy(urls[ucnt], u);
						ucnt++;
					}
				}
				for (size_t i = 0; i < res.changed_count; i++) {
					char u[320];
					snprintf(u, sizeof(u), "https://%s", res.changed[i].route.domain);
					urls[ucnt] = malloc(strlen(u) + 1);
					if (urls[ucnt]) {
						strcpy(urls[ucnt], u);
						ucnt++;
					}
				}
				for (size_t i = 0; i < res.unchanged_count; i++) {
					char u[320];
					snprintf(u, sizeof(u), "https://%s", res.unchanged[i].domain);
					urls[ucnt] = malloc(strlen(u) + 1);
					if (urls[ucnt]) {
						strcpy(urls[ucnt], u);
						ucnt++;
					}
				}
				if (ucnt > 0 && fb_link_dispenser_add_many(st->host, brand,
				                                           (const char *const *)urls, ucnt,
				                                           actor->user_id, &pool_added,
				                                           &pool_restored, &pool_existing) == 0) {
					pool_done = 1;
				}
				for (size_t i = 0; i < ucnt; i++) free(urls[i]);
				free(urls);
			}
		}
	}

	reply->ephemeral = 1;
	strbuf sb;
	sb_init(&sb, reply->content, sizeof(reply->content));

	if (res.added_count > 0) {
		sb_appendf(&sb, "Added %zu: ", res.added_count);
		append_domain_sample_routes(&sb, res.added, res.added_count, 1);
		sb_appendf(&sb, "\n");
	}
	if (res.changed_count > 0) {
		sb_appendf(&sb, "Updated %zu: ", res.changed_count);
		size_t lim = res.changed_count < 12 ? res.changed_count : 12;
		for (size_t i = 0; i < lim; i++) {
			sb_appendf(&sb, "%s`%s` (%s -> %s)", i ? ", " : "",
			           res.changed[i].route.domain,
			           fb_site_name(res.changed[i].previous.site),
			           fb_site_name(res.changed[i].route.site));
		}
		if (res.changed_count > lim) sb_appendf(&sb, " (+%zu more)", res.changed_count - lim);
		sb_appendf(&sb, "\n");
	}
	if (res.unchanged_count > 0) {
		sb_appendf(&sb, "Already matched (%zu): ", res.unchanged_count);
		append_domain_sample_routes(&sb, res.unchanged, res.unchanged_count, 0);
		sb_appendf(&sb, "\n");
	}
	if (res.foreign_count > 0) {
		char why[384];
		fb_owned_elsewhere(res.foreign[0].domain, &res.foreign[0].route,
		                   fb_brand_name_or_key(st->host, res.foreign[0].route.brand),
		                   why, sizeof(why));
		sb_appendf(&sb, "Refused %zu (owned elsewhere, e.g. %s): ", res.foreign_count, why);
		size_t lim = res.foreign_count < 12 ? res.foreign_count : 12;
		for (size_t i = 0; i < lim; i++) sb_appendf(&sb, "%s`%s`", i ? ", " : "", res.foreign[i].domain);
		if (res.foreign_count > lim) sb_appendf(&sb, " (+%zu more)", res.foreign_count - lim);
		sb_appendf(&sb, "\n");
	}
	if (res.foreign_child_count > 0) {
		sb_appendf(&sb, "Refused %zu (another user already routes a subdomain under them): ",
		           res.foreign_child_count);
		append_domain_sample_strs(&sb, res.foreign_child, res.foreign_child_count);
		sb_appendf(&sb, "\n");
	}
	if (res.reserved_count > 0) {
		sb_appendf(&sb, "Refused %zu reserved/protected (%s): ",
		           res.reserved_count, res.reserved[0].reason);
		size_t lim = res.reserved_count < 12 ? res.reserved_count : 12;
		for (size_t i = 0; i < lim; i++) sb_appendf(&sb, "%s`%s`", i ? ", " : "", res.reserved[i].domain);
		if (res.reserved_count > lim) sb_appendf(&sb, " (+%zu more)", res.reserved_count - lim);
		sb_appendf(&sb, "\n");
	}
	int max_quota = (st->host->max_user_routes > 0) ? st->host->max_user_routes : FB_MAX_USER_ROUTES;
	if (res.quota_exceeded_count > 0) {
		sb_appendf(&sb, "Skipped %zu over your %d-domain personal limit: ",
		           res.quota_exceeded_count, max_quota);
		append_domain_sample_strs(&sb, res.quota_exceeded, res.quota_exceeded_count);
		sb_appendf(&sb, "\n");
	}
	if (parsed.invalid_count > 0) {
		sb_appendf(&sb, "Ignored %zu invalid input(s): ", parsed.invalid_count);
		append_domain_sample_strs(&sb, parsed.invalid, parsed.invalid_count);
		sb_appendf(&sb, "\n");
	}
	if (pool_done && (pool_added || pool_restored || pool_existing)) {
		sb_appendf(&sb, "%s link pool: %zu added, %zu restored, %zu already active.\n",
		           brand->name, pool_added, pool_restored, pool_existing);
	}
	if (!actor->is_staff) {
		int owned = fb_count_owner_routes(st->host, actor->user_id);
		sb_appendf(&sb, "Personal domains used: **%d / %d**.\n", owned, max_quota);
	}
	if (res.added_count > 0 || res.changed_count > 0) {
		int has_abs = 0, has_frac = 0;
		for (size_t i = 0; i < res.added_count; i++) {
			if (res.added[i].site == FB_SITE_ABSTRACT) has_abs = 1;
			else has_frac = 1;
		}
		for (size_t i = 0; i < res.changed_count; i++) {
			if (res.changed[i].route.site == FB_SITE_ABSTRACT) has_abs = 1;
			else has_frac = 1;
		}
		const char *targets = (has_abs && has_frac)
			? "`byod.abstracteducation.loan` or `byod.fracit.al`"
			: (has_abs ? "`byod.abstracteducation.loan`" : "`byod.fracit.al`");
		sb_appendf(&sb, "DNS: point a CNAME to %s (or an A record to its address at the apex). Subdomains inherit the route automatically.",
		           targets);
		fb_send_webhook_fmt(st->host, brand,
		                    "Link routing (%s): +%zu added, %zu updated by <@%s> (%s).",
		                    brand->name, res.added_count, res.changed_count, actor->user_id,
		                    actor->is_staff ? "staff" : "member");
	}

	if (sb.len > 1990) reply->content[1990] = '\0';
	fb_bulk_claim_result_free(&res);
	fb_parsed_domains_free(&parsed);
}

static void run_bulk_modify(fb_mod_state *st, const fb_brand_cfg *brand, const fb_route_actor *actor,
                            const char *const *domains, size_t domain_count, int wildcard_all,
                            fb_site from_site, fb_route_scope scope, fb_site new_site,
                            char *const *invalid, size_t invalid_count, fb_reply *reply) {
	fb_bulk_modify_result res;
	if (fb_bulk_modify_routes(st->host, actor, domains, domain_count, wildcard_all,
	                          from_site, scope, new_site, &res) != 0) {
		fb_reply_ephemeral(reply, "Database error while updating domains. Try again.");
		return;
	}

	reply->ephemeral = 1;
	strbuf sb;
	sb_init(&sb, reply->content, sizeof(reply->content));

	if (res.changed_count > 0) {
		sb_appendf(&sb, "Updated %zu to %s: ", res.changed_count, fb_site_name(new_site));
		size_t lim = res.changed_count < 12 ? res.changed_count : 12;
		for (size_t i = 0; i < lim; i++) {
			sb_appendf(&sb, "%s`%s` (%s -> %s)", i ? ", " : "",
			           res.changed[i].route.domain,
			           fb_site_name(res.changed[i].previous.site),
			           fb_site_name(new_site));
		}
		if (res.changed_count > lim) sb_appendf(&sb, " (+%zu more)", res.changed_count - lim);
		sb_appendf(&sb, "\n");
	}
	if (res.unchanged_count > 0) {
		sb_appendf(&sb, "Already set to %s (%zu): ", fb_site_name(new_site), res.unchanged_count);
		append_domain_sample_routes(&sb, res.unchanged, res.unchanged_count, 0);
		sb_appendf(&sb, "\n");
	}
	if (res.not_found_count > 0) {
		sb_appendf(&sb, "Not found (%zu): ", res.not_found_count);
		append_domain_sample_strs(&sb, res.not_found, res.not_found_count);
		sb_appendf(&sb, "\n");
	}
	if (res.foreign_count > 0) {
		sb_appendf(&sb, "Refused %zu owned elsewhere: ", res.foreign_count);
		size_t lim = res.foreign_count < 12 ? res.foreign_count : 12;
		for (size_t i = 0; i < lim; i++) sb_appendf(&sb, "%s`%s`", i ? ", " : "", res.foreign[i].domain);
		if (res.foreign_count > lim) sb_appendf(&sb, " (+%zu more)", res.foreign_count - lim);
		sb_appendf(&sb, "\n");
	}
	if (invalid_count > 0) {
		sb_appendf(&sb, "Ignored %zu invalid input(s): ", invalid_count);
		append_domain_sample_strs(&sb, invalid, invalid_count);
		sb_appendf(&sb, "\n");
	}
	if (sb.len == 0) {
		sb_appendf(&sb, "No matching domains found to update.");
	}
	if (res.changed_count > 0) {
		fb_send_webhook_fmt(st->host, brand,
		                    "Link routing (%s): %zu route(s) changed to %s by <@%s>.",
		                    brand->name, res.changed_count, fb_site_name(new_site), actor->user_id);
	}
	if (sb.len > 1990) reply->content[1990] = '\0';
	fb_bulk_modify_result_free(&res);
}

static void run_bulk_remove(fb_mod_state *st, const fb_brand_cfg *brand, const fb_route_actor *actor,
                            const char *const *domains, size_t domain_count, int wildcard_all,
                            fb_site site_filter, fb_route_scope scope,
                            char *const *invalid, size_t invalid_count, fb_reply *reply) {
	fb_bulk_remove_result res;
	if (fb_bulk_remove_routes(st->host, actor, domains, domain_count, wildcard_all,
	                          site_filter, scope, &res) != 0) {
		fb_reply_ephemeral(reply, "Database error while removing domains. Try again.");
		return;
	}

	size_t retired_cnt = 0;
	if (actor->is_staff) {
		for (size_t i = 0; i < res.removed_count; i++) {
			if (res.removed[i].owner_id[0] == '\0' && strcmp(res.removed[i].brand, brand->key) == 0) {
				char url[320];
				snprintf(url, sizeof(url), "https://%s", res.removed[i].domain);
				if (fb_link_dispenser_retire_one(st->host, brand, url) == 1) retired_cnt++;
			}
		}
	}

	reply->ephemeral = 1;
	strbuf sb;
	sb_init(&sb, reply->content, sizeof(reply->content));

	if (res.removed_count > 0) {
		sb_appendf(&sb, "Removed %zu: ", res.removed_count);
		size_t lim = res.removed_count < 12 ? res.removed_count : 12;
		for (size_t i = 0; i < lim; i++) {
			sb_appendf(&sb, "%s`%s` (was %s)", i ? ", " : "",
			           res.removed[i].domain, fb_site_name(res.removed[i].site));
		}
		if (res.removed_count > lim) sb_appendf(&sb, " (+%zu more)", res.removed_count - lim);
		sb_appendf(&sb, "\n");
	}
	if (retired_cnt > 0) {
		sb_appendf(&sb, "Retired %zu matching link(s) from the %s link pool.\n", retired_cnt, brand->name);
	}
	if (res.not_found_count > 0) {
		sb_appendf(&sb, "Not found (%zu): ", res.not_found_count);
		append_domain_sample_strs(&sb, res.not_found, res.not_found_count);
		sb_appendf(&sb, "\n");
	}
	if (res.foreign_count > 0) {
		sb_appendf(&sb, "Refused %zu owned elsewhere: ", res.foreign_count);
		size_t lim = res.foreign_count < 12 ? res.foreign_count : 12;
		for (size_t i = 0; i < lim; i++) sb_appendf(&sb, "%s`%s`", i ? ", " : "", res.foreign[i].domain);
		if (res.foreign_count > lim) sb_appendf(&sb, " (+%zu more)", res.foreign_count - lim);
		sb_appendf(&sb, "\n");
	}
	if (invalid_count > 0) {
		sb_appendf(&sb, "Ignored %zu invalid input(s): ", invalid_count);
		append_domain_sample_strs(&sb, invalid, invalid_count);
		sb_appendf(&sb, "\n");
	}
	if (sb.len == 0) {
		sb_appendf(&sb, "No matching domains found to remove.");
	}
	if (res.removed_count > 0) {
		fb_send_webhook_fmt(st->host, brand,
		                    "Link routing (%s): removed %zu route(s) by <@%s>.",
		                    brand->name, res.removed_count, actor->user_id);
	}
	if (sb.len > 1990) reply->content[1990] = '\0';
	fb_bulk_remove_result_free(&res);
}

static void run_bulk_transfer(fb_mod_state *st, const fb_brand_cfg *brand, const fb_route_actor *actor,
                              const char *const *domains, size_t domain_count, int wildcard_all,
                              const char *to_owner_id, char *const *invalid, size_t invalid_count,
                              fb_reply *reply) {
	fb_bulk_transfer_result res;
	if (fb_bulk_transfer_routes(st->host, actor, domains, domain_count, wildcard_all,
	                            to_owner_id, &res) != 0) {
		fb_reply_ephemeral(reply, "Database error while transferring domains. Try again.");
		return;
	}

	char dest_label[128];
	if (to_owner_id && to_owner_id[0]) snprintf(dest_label, sizeof(dest_label), "<@%s>", to_owner_id);
	else snprintf(dest_label, sizeof(dest_label), "%s (server)", brand->name);

	int max_quota = (st->host->max_user_routes > 0) ? st->host->max_user_routes : FB_MAX_USER_ROUTES;
	reply->ephemeral = 1;
	strbuf sb;
	sb_init(&sb, reply->content, sizeof(reply->content));

	if (res.transferred_count > 0) {
		sb_appendf(&sb, "Transferred %zu to %s: ", res.transferred_count, dest_label);
		size_t lim = res.transferred_count < 12 ? res.transferred_count : 12;
		for (size_t i = 0; i < lim; i++) {
			sb_appendf(&sb, "%s`%s`", i ? ", " : "", res.transferred[i].route.domain);
		}
		if (res.transferred_count > lim) sb_appendf(&sb, " (+%zu more)", res.transferred_count - lim);
		sb_appendf(&sb, "\n");
	}
	if (res.unchanged_count > 0) {
		sb_appendf(&sb, "Already owned by %s (%zu): ", dest_label, res.unchanged_count);
		append_domain_sample_routes(&sb, res.unchanged, res.unchanged_count, 0);
		sb_appendf(&sb, "\n");
	}
	if (res.not_found_count > 0) {
		sb_appendf(&sb, "Not found (%zu): ", res.not_found_count);
		append_domain_sample_strs(&sb, res.not_found, res.not_found_count);
		sb_appendf(&sb, "\n");
	}
	if (res.foreign_count > 0) {
		sb_appendf(&sb, "Refused %zu owned elsewhere: ", res.foreign_count);
		size_t lim = res.foreign_count < 12 ? res.foreign_count : 12;
		for (size_t i = 0; i < lim; i++) sb_appendf(&sb, "%s`%s`", i ? ", " : "", res.foreign[i].domain);
		if (res.foreign_count > lim) sb_appendf(&sb, " (+%zu more)", res.foreign_count - lim);
		sb_appendf(&sb, "\n");
	}
	if (res.quota_exceeded_count > 0) {
		sb_appendf(&sb, "Skipped %zu because the recipient reached their %d-domain personal limit: ",
		           res.quota_exceeded_count, max_quota);
		append_domain_sample_strs(&sb, res.quota_exceeded, res.quota_exceeded_count);
		sb_appendf(&sb, "\n");
	}
	if (invalid_count > 0) {
		sb_appendf(&sb, "Ignored %zu invalid input(s): ", invalid_count);
		append_domain_sample_strs(&sb, invalid, invalid_count);
		sb_appendf(&sb, "\n");
	}
	if (sb.len == 0) {
		sb_appendf(&sb, "No matching domains found to transfer.");
	}
	if (res.transferred_count > 0) {
		fb_send_webhook_fmt(st->host, brand,
		                    "Link routing (%s): transferred %zu route(s) from <@%s> to %s.",
		                    brand->name, res.transferred_count, actor->user_id, dest_label);
	}
	if (sb.len > 1990) reply->content[1990] = '\0';
	fb_bulk_transfer_result_free(&res);
}

/* ---- Paginated list builder ---- */

static void build_list_reply(fb_mod_state *st, const fb_brand_cfg *brand, const fb_route_actor *actor,
                             const fb_link_route *routes, size_t count, fb_route_scope scope,
                             fb_site site, const char *owner_id, int page, int as_export,
                             fb_reply *reply) {
	reply->ephemeral = 1;

	if (as_export && count > 0) {
		size_t cap = count * 80 + 64;
		char *exp = malloc(cap);
		if (exp) {
			size_t pos = 0;
			for (size_t i = 0; i < count; i++) {
				const char *sk = fb_site_key(routes[i].site);
				size_t need = strlen(routes[i].domain) + (sk ? strlen(sk) : 8) + 8;
				if (pos + need >= cap) {
					cap = (pos + need) * 2;
					char *ne = realloc(exp, cap);
					if (!ne) {
						free(exp);
						exp = NULL;
						break;
					}
					exp = ne;
				}
				pos += (size_t)snprintf(exp + pos, cap - pos, "%s %s\n",
				                        routes[i].domain, sk ? sk : "fracital");
			}
			if (exp) {
				snprintf(reply->attachment_name, sizeof(reply->attachment_name), "domains.txt");
				reply->attachment_data = (uint8_t *)exp;
				reply->attachment_len = pos;
			}
		}
	}

	if (count == 0) {
		fb_site def_site = brand->home ? FB_SITE_DEFAULT : fb_default_site_for_brand(brand);
		if (scope == FB_SCOPE_MINE) {
			if (site != FB_SITE_NONE) {
				snprintf(reply->content, sizeof(reply->content),
				         "You do not own any routed domains yet for %s. Click below or run `/domain add` to add yours.",
				         fb_site_name(site));
			} else {
				snprintf(reply->content, sizeof(reply->content),
				         "You do not own any routed domains yet. Click below or run `/domain add` to add yours.");
			}
			snprintf(reply->components_json, sizeof(reply->components_json),
			         "[{\"type\":1,\"components\":[{\"type\":2,\"style\":1,\"label\":\"Bulk Add Domains\",\"custom_id\":\"domain:openadd:%s\"}]}]",
			         fb_site_key(def_site));
		} else {
			snprintf(reply->content, sizeof(reply->content), "No matching routes found in %s.", brand->name);
		}
		return;
	}

	int show_owner = actor->is_staff && (scope == FB_SCOPE_USERS || scope == FB_SCOPE_ALL || (owner_id && owner_id[0]));
	size_t seeded = 0;
	for (size_t i = 0; i < count; i++) {
		if (strncmp(routes[i].added_by, FB_SEED_PREFIX, strlen(FB_SEED_PREFIX)) == 0) seeded++;
	}

	/* Compute page boundaries under FB_PAGE_CHARS. */
	size_t *page_starts = calloc(count + 1, sizeof(size_t));
	size_t page_count = 0;
	if (!page_starts) {
		snprintf(reply->content, sizeof(reply->content), "Out of memory building route list.");
		return;
	}
	size_t cur_chars = 0;
	page_starts[page_count++] = 0;
	for (size_t i = 0; i < count; i++) {
		char line[384];
		if (routes[i].owner_id[0]) {
			if (show_owner) {
				snprintf(line, sizeof(line), "- `%s` -> %s (<@%s>)",
				         routes[i].domain, fb_site_name(routes[i].site), routes[i].owner_id);
			} else {
				snprintf(line, sizeof(line), "- `%s` -> %s",
				         routes[i].domain, fb_site_name(routes[i].site));
			}
		} else {
			int is_sd = strncmp(routes[i].added_by, FB_SEED_PREFIX, strlen(FB_SEED_PREFIX)) == 0;
			snprintf(line, sizeof(line), "- `%s` -> %s (%s)",
			         routes[i].domain, fb_site_name(routes[i].site), is_sd ? "seed" : "server");
		}
		size_t llen = strlen(line);
		if (cur_chars > 0 && cur_chars + 1 + llen > FB_PAGE_CHARS) {
			page_starts[page_count++] = i;
			cur_chars = llen;
		} else {
			cur_chars += (cur_chars > 0 ? 1 : 0) + llen;
		}
	}
	page_starts[page_count] = count;

	if (page < 1) page = 1;
	if ((size_t)page > page_count) page = (int)page_count;

	int max_quota = (st->host->max_user_routes > 0) ? st->host->max_user_routes : FB_MAX_USER_ROUTES;
	char scope_label[128];
	if (owner_id && owner_id[0]) snprintf(scope_label, sizeof(scope_label), "owned by <@%s>", owner_id);
	else if (scope == FB_SCOPE_MINE) snprintf(scope_label, sizeof(scope_label), "you own");
	else if (scope == FB_SCOPE_SERVER) snprintf(scope_label, sizeof(scope_label), "%s server routes", brand->name);
	else if (scope == FB_SCOPE_USERS) snprintf(scope_label, sizeof(scope_label), "user routes in %s", brand->name);
	else snprintf(scope_label, sizeof(scope_label), "all routes in %s", brand->name);

	strbuf sb;
	sb_init(&sb, reply->content, sizeof(reply->content));
	sb_appendf(&sb, "%zu domain%s (%s", count, count == 1 ? "" : "s", scope_label);
	if (site != FB_SITE_NONE) sb_appendf(&sb, " -> %s", fb_site_name(site));
	sb_appendf(&sb, ")");
	if (scope == FB_SCOPE_MINE && !actor->is_staff) sb_appendf(&sb, " (limit %zu/%d)", count, max_quota);
	if (seeded > 0) sb_appendf(&sb, ", %zu from seed", seeded);
	sb_appendf(&sb, ". Page %d of %zu.\n", page, page_count);

	size_t p_from = page_starts[page - 1];
	size_t p_to = page_starts[page];
	for (size_t i = p_from; i < p_to; i++) {
		if (routes[i].owner_id[0]) {
			if (show_owner) {
				sb_appendf(&sb, "- `%s` -> %s (<@%s>)\n",
				           routes[i].domain, fb_site_name(routes[i].site), routes[i].owner_id);
			} else {
				sb_appendf(&sb, "- `%s` -> %s\n",
				           routes[i].domain, fb_site_name(routes[i].site));
			}
		} else {
			int is_sd = strncmp(routes[i].added_by, FB_SEED_PREFIX, strlen(FB_SEED_PREFIX)) == 0;
			sb_appendf(&sb, "- `%s` -> %s (%s)\n",
			           routes[i].domain, fb_site_name(routes[i].site), is_sd ? "seed" : "server");
		}
	}
	if (sb.len > 1990) reply->content[1990] = '\0';

	if (page_count > 1) {
		const char *site_tag = (site != FB_SITE_NONE) ? fb_site_key(site) : "any";
		const char *owner_tag = (owner_id && owner_id[0]) ? owner_id : "any";
		int prev_p = page > 1 ? page - 1 : 1;
		int next_p = (size_t)page < page_count ? page + 1 : (int)page_count;
		snprintf(reply->components_json, sizeof(reply->components_json),
		         "[{\"type\":1,\"components\":["
		         "{\"type\":2,\"style\":2,\"label\":\"Previous\",\"custom_id\":\"domain:list:%s:%s:%s:%d\",\"disabled\":%s},"
		         "{\"type\":2,\"style\":2,\"label\":\"Next\",\"custom_id\":\"domain:list:%s:%s:%s:%d\",\"disabled\":%s}"
		         "]}]",
		         scope_key(scope), site_tag, owner_tag, prev_p, page <= 1 ? "true" : "false",
		         scope_key(scope), site_tag, owner_tag, next_p, (size_t)page >= page_count ? "true" : "false");
	}
	free(page_starts);
}

static void set_modal_reply(fb_reply *reply, const char *custom_id, const char *title,
                            const char *label, const char *placeholder) {
	reply->is_modal = 1;
	snprintf(reply->modal_custom_id, sizeof(reply->modal_custom_id), "%s", custom_id);
	snprintf(reply->modal_title, sizeof(reply->modal_title), "%s", title);
	snprintf(reply->modal_label, sizeof(reply->modal_label), "%s", label);
	snprintf(reply->modal_placeholder, sizeof(reply->modal_placeholder), "%s", placeholder);
}

/* ---- Slash command handler ---- */

int fb_domain_on_command(fb_mod_state *st, const fb_interaction *ix, fb_reply *reply) {
	const fb_brand_cfg *brand = fb_find_brand_by_guild(st->host, ix->guild_id);
	if (!brand) {
		fb_reply_ephemeral(reply, k_not_here);
		return 1;
	}
	if (fb_is_blocked_member(brand, ix)) {
		fb_reply_ephemeral(reply, k_blocked);
		return 1;
	}
	fb_route_actor actor;
	make_actor(brand, ix, &actor);
	const char *sub = ix->subcommand ? ix->subcommand : "";
	fb_site fallback_site = brand->home ? FB_SITE_DEFAULT : fb_default_site_for_brand(brand);

	char rl_key[96];
	snprintf(rl_key, sizeof(rl_key), "domain-mut:%s", actor.user_id);

	if (strcmp(sub, "add") == 0) {
		const char *domains_opt = fb_opt_str(ix, "domains");
		const fb_option *file_opt = fb_find_opt(ix, "file");
		fb_site site = fb_parse_site_alias(fb_opt_str(ix, "site"));
		if (site == FB_SITE_NONE) site = fallback_site;
		int community = actor.is_staff ? fb_opt_bool(ix, "community", 0) : 0;
		const char *owner_opt = actor.is_staff ? fb_opt_str(ix, "owner") : NULL;
		const char *owner_tag = actor.is_staff ? ((owner_opt && owner_opt[0]) ? owner_opt : "server") : actor.user_id;

		if ((!domains_opt || !domains_opt[0]) && !file_opt) {
			char cid[128], title[128];
			snprintf(cid, sizeof(cid), "domain:modal:add:%s:%d:%s", fb_site_key(site), community ? 1 : 0, owner_tag);
			snprintf(title, sizeof(title), "Bulk Add Domains (%s)", fb_site_name(site));
			set_modal_reply(reply, cid, title,
			                "Domains (one per line, or \"domain site\")",
			                "example.com\nsub.other.org stomp\nmy.site.net -> holy");
			return 1;
		}
		if (!actor.is_staff && !fb_check_rate_limit(st, rl_key, FB_MUTATIONS_PER_MIN)) {
			fb_reply_ephemeral(reply, k_rate_limited);
			return 1;
		}
		char *raw = NULL;
		char err[256];
		if (collect_raw_text(domains_opt, file_opt, &raw, err, sizeof(err)) != 0) {
			fb_reply_ephemeral(reply, err);
			return 1;
		}
		int has_explicit_owner = actor.is_staff ? 1 : 0;
		const char *explicit_owner = actor.is_staff ? ((owner_opt && owner_opt[0]) ? owner_opt : NULL) : actor.user_id;
		run_bulk_add(st, brand, &actor, raw, site, community, explicit_owner, has_explicit_owner, reply);
		free(raw);
		return 1;
	}

	if (strcmp(sub, "modify") == 0) {
		fb_site site = fb_parse_site_alias(fb_opt_str(ix, "site"));
		if (site == FB_SITE_NONE) {
			fb_reply_ephemeral(reply, "Pick a valid destination site.");
			return 1;
		}
		const char *domains_opt = fb_opt_str(ix, "domains");
		fb_site from_site = fb_parse_site_alias(fb_opt_str(ix, "from_site"));
		const fb_option *file_opt = fb_find_opt(ix, "file");
		fb_route_scope scope = parse_scope(fb_opt_str(ix, "scope"), actor.is_staff, 0);

		if ((!domains_opt || !domains_opt[0]) && from_site == FB_SITE_NONE && !file_opt) {
			char cid[128], title[128];
			snprintf(cid, sizeof(cid), "domain:modal:modify:%s:%s", fb_site_key(site), scope_key(scope));
			snprintf(title, sizeof(title), "Bulk Modify Domains -> %s", fb_site_name(site));
			set_modal_reply(reply, cid, title, "Domains to update (or type \"all\")",
			                "example.com\nother.org\nall");
			return 1;
		}
		if (!actor.is_staff && !fb_check_rate_limit(st, rl_key, FB_MUTATIONS_PER_MIN)) {
			fb_reply_ephemeral(reply, k_rate_limited);
			return 1;
		}
		int is_all = (domains_opt && strcasecmp(domains_opt, "all") == 0 && !file_opt);
		if (is_all || ((!domains_opt || !domains_opt[0]) && !file_opt && from_site != FB_SITE_NONE)) {
			run_bulk_modify(st, brand, &actor, NULL, 0, is_all, from_site, scope, site, NULL, 0, reply);
			return 1;
		}
		char *raw = NULL;
		char err[256];
		if (collect_raw_text(domains_opt, file_opt, &raw, err, sizeof(err)) != 0) {
			fb_reply_ephemeral(reply, err);
			return 1;
		}
		fb_parsed_domains parsed;
		if (fb_parse_domain_input(raw, site, &parsed) != 0) {
			free(raw);
			fb_reply_ephemeral(reply, "Failed to parse domain input.");
			return 1;
		}
		free(raw);
		size_t limit = actor.is_staff ? FB_MAX_BULK_STAFF : FB_MAX_BULK_USER;
		if (parsed.entry_count == 0) {
			fb_reply_ephemeral(reply, parsed.invalid_count ? "No valid domains found." : "No domains provided.");
			fb_parsed_domains_free(&parsed);
			return 1;
		}
		if (parsed.entry_count > limit) {
			reply->ephemeral = 1;
			snprintf(reply->content, sizeof(reply->content),
			         "Too many domains in one request (%zu, max %zu).", parsed.entry_count, limit);
			fb_parsed_domains_free(&parsed);
			return 1;
		}
		const char **doms = calloc(parsed.entry_count, sizeof(char *));
		if (doms) {
			for (size_t i = 0; i < parsed.entry_count; i++) doms[i] = parsed.entries[i].domain;
			run_bulk_modify(st, brand, &actor, doms, parsed.entry_count, 0, from_site, scope, site,
			                parsed.invalid, parsed.invalid_count, reply);
			free(doms);
		}
		fb_parsed_domains_free(&parsed);
		return 1;
	}

	if (strcmp(sub, "remove") == 0) {
		const char *domains_opt = fb_opt_str(ix, "domains");
		fb_site site_filter = fb_parse_site_alias(fb_opt_str(ix, "site"));
		const fb_option *file_opt = fb_find_opt(ix, "file");
		fb_route_scope scope = parse_scope(fb_opt_str(ix, "scope"), actor.is_staff, 0);

		if ((!domains_opt || !domains_opt[0]) && site_filter == FB_SITE_NONE && !file_opt) {
			char cid[128];
			snprintf(cid, sizeof(cid), "domain:modal:remove:%s", scope_key(scope));
			set_modal_reply(reply, cid, "Bulk Remove Domains",
			                "Domains to remove (one per line, spaces/commas)",
			                "example.com\nsub.other.org");
			return 1;
		}

		int is_all = (domains_opt && strcasecmp(domains_opt, "all") == 0 && !file_opt);
		if (is_all || ((!domains_opt || !domains_opt[0]) && !file_opt && site_filter != FB_SITE_NONE)) {
			if (scope == FB_SCOPE_SERVER) {
				fb_reply_ephemeral(reply, "Bulk removing server routes requires an explicit list of domains.");
				return 1;
			}
			fb_link_route *matches = NULL;
			size_t match_count = 0;
			if (fb_list_actor_routes(st->host, &actor, FB_SCOPE_MINE, NULL, site_filter,
			                         &matches, &match_count) != 0) {
				fb_reply_ephemeral(reply, "Database error while checking domains.");
				return 1;
			}
			if (match_count == 0) {
				reply->ephemeral = 1;
				if (site_filter != FB_SITE_NONE) {
					snprintf(reply->content, sizeof(reply->content),
					         "You do not own any domains pointing to %s to remove.", fb_site_name(site_filter));
				} else {
					snprintf(reply->content, sizeof(reply->content), "You do not own any domains to remove.");
				}
				free(matches);
				return 1;
			}
			char token[32];
			fb_create_confirm_token(st, actor.user_id, brand->guild_id, brand->key, site_filter,
			                        token, sizeof(token));
			reply->ephemeral = 1;
			strbuf sb;
			sb_init(&sb, reply->content, sizeof(reply->content));
			sb_appendf(&sb, "Confirm removing **%zu** of your personal domain%s",
			           match_count, match_count == 1 ? "" : "s");
			if (site_filter != FB_SITE_NONE) sb_appendf(&sb, " on %s", fb_site_name(site_filter));
			sb_appendf(&sb, ": ");
			size_t lim = match_count < 10 ? match_count : 10;
			for (size_t i = 0; i < lim; i++) sb_appendf(&sb, "%s`%s`", i ? ", " : "", matches[i].domain);
			if (match_count > lim) sb_appendf(&sb, " (+%zu more)", match_count - lim);
			sb_appendf(&sb, "\nThey will immediately show the placeholder page.");

			snprintf(reply->components_json, sizeof(reply->components_json),
			         "[{\"type\":1,\"components\":["
			         "{\"type\":2,\"style\":4,\"label\":\"Remove %zu\",\"custom_id\":\"domain:confirm:%s\"},"
			         "{\"type\":2,\"style\":2,\"label\":\"Cancel\",\"custom_id\":\"domain:cancel:%s\"}"
			         "]}]",
			         match_count, token, token);
			free(matches);
			return 1;
		}

		if (!actor.is_staff && !fb_check_rate_limit(st, rl_key, FB_MUTATIONS_PER_MIN)) {
			fb_reply_ephemeral(reply, k_rate_limited);
			return 1;
		}
		char *raw = NULL;
		char err[256];
		if (collect_raw_text(domains_opt, file_opt, &raw, err, sizeof(err)) != 0) {
			fb_reply_ephemeral(reply, err);
			return 1;
		}
		fb_parsed_domains parsed;
		if (fb_parse_domain_input(raw, fallback_site, &parsed) != 0) {
			free(raw);
			fb_reply_ephemeral(reply, "Failed to parse domain input.");
			return 1;
		}
		free(raw);
		size_t limit = actor.is_staff ? FB_MAX_BULK_STAFF : FB_MAX_BULK_USER;
		if (parsed.entry_count == 0) {
			fb_reply_ephemeral(reply, parsed.invalid_count ? "No valid domains found." : "No domains provided.");
			fb_parsed_domains_free(&parsed);
			return 1;
		}
		if (parsed.entry_count > limit) {
			reply->ephemeral = 1;
			snprintf(reply->content, sizeof(reply->content),
			         "Too many domains in one request (%zu, max %zu).", parsed.entry_count, limit);
			fb_parsed_domains_free(&parsed);
			return 1;
		}
		const char **doms = calloc(parsed.entry_count, sizeof(char *));
		if (doms) {
			for (size_t i = 0; i < parsed.entry_count; i++) doms[i] = parsed.entries[i].domain;
			run_bulk_remove(st, brand, &actor, doms, parsed.entry_count, 0, site_filter, scope,
			                parsed.invalid, parsed.invalid_count, reply);
			free(doms);
		}
		fb_parsed_domains_free(&parsed);
		return 1;
	}

	if (strcmp(sub, "list") == 0) {
		fb_site site = fb_parse_site_alias(fb_opt_str(ix, "site"));
		fb_route_scope scope = parse_scope(fb_opt_str(ix, "scope"), actor.is_staff, 1);
		const char *owner_opt = actor.is_staff ? fb_opt_str(ix, "owner") : NULL;
		int page = (int)fb_opt_int(ix, "page", 1);
		int as_export = fb_opt_bool(ix, "export", 0);

		fb_link_route *routes = NULL;
		size_t count = 0;
		fb_route_scope query_scope = (owner_opt && owner_opt[0]) ? FB_SCOPE_ALL : scope;
		if (fb_list_actor_routes(st->host, &actor, query_scope, owner_opt, site, &routes, &count) != 0) {
			fb_reply_ephemeral(reply, "Database error while listing domains.");
			return 1;
		}
		build_list_reply(st, brand, &actor, routes, count, scope, site, owner_opt, page, as_export, reply);
		free(routes);
		return 1;
	}

	if (strcmp(sub, "info") == 0) {
		const char *raw_dom = fb_opt_str(ix, "domain");
		char norm[FB_DOMAIN_MAX];
		if (!raw_dom || fb_normalize_domain(raw_dom, norm, sizeof(norm)) != 0) {
			fb_reply_ephemeral(reply, "That isn't a valid domain name.");
			return 1;
		}
		fb_link_route route;
		int found = fb_match_route(st->host, norm, &route);
		if (found < 0) {
			fb_reply_ephemeral(reply, "Database error while looking up domain.");
			return 1;
		}
		char dns_status[512];
		check_dns_status(st->host, norm, found > 0 ? route.site : FB_SITE_NONE,
		                 dns_status, sizeof(dns_status));
		reply->ephemeral = 1;
		if (found == 0) {
			snprintf(reply->content, sizeof(reply->content),
			         "`%s` isn't routed: neither it nor a parent has an entry, so it %s.\n%s",
			         norm, k_unrouted, dns_status);
			return 1;
		}
		char through[320];
		if (strcmp(route.domain, norm) == 0) snprintf(through, sizeof(through), "its own entry");
		else snprintf(through, sizeof(through), "the entry for `%s`", route.domain);

		if (route.owner_id[0] && strcmp(route.owner_id, actor.user_id) != 0 &&
		    !(actor.is_staff && strcmp(route.brand, brand->key) == 0)) {
			snprintf(reply->content, sizeof(reply->content),
			         "`%s` goes to %s through %s, owned by another user.\n%s",
			         norm, fb_site_name(route.site), through, dns_status);
			return 1;
		}
		if (!route.owner_id[0] && strcmp(route.brand, brand->key) != 0) {
			snprintf(reply->content, sizeof(reply->content),
			         "`%s` goes to %s through %s, owned by the %s server.\n%s",
			         norm, fb_site_name(route.site), through,
			         fb_brand_name_or_key(st->host, route.brand), dns_status);
			return 1;
		}

		char owner_lbl[128];
		if (route.owner_id[0] && strcmp(route.owner_id, actor.user_id) == 0) {
			snprintf(owner_lbl, sizeof(owner_lbl), "you");
		} else if (route.owner_id[0]) {
			snprintf(owner_lbl, sizeof(owner_lbl), "<@%s>", route.owner_id);
		} else {
			snprintf(owner_lbl, sizeof(owner_lbl), "the %s server",
			         fb_brand_name_or_key(st->host, route.brand));
		}
		char changed_str[64] = { 0 };
		if (route.updated_at - route.added_at > 1) {
			snprintf(changed_str, sizeof(changed_str), ", updated <t:%lld:f>", (long long)route.updated_at);
		}
		char who_str[96];
		format_who(route.added_by, who_str, sizeof(who_str));
		if (actor.is_staff && strcmp(route.brand, brand->key) == 0) {
			snprintf(reply->content, sizeof(reply->content),
			         "`%s` goes to %s through %s, owned by %s. Set by %s, added <t:%lld:f>%s.\n%s",
			         norm, fb_site_name(route.site), through, owner_lbl, who_str,
			         (long long)route.added_at, changed_str, dns_status);
		} else {
			snprintf(reply->content, sizeof(reply->content),
			         "`%s` goes to %s through %s, owned by %s. Added <t:%lld:f>%s.\n%s",
			         norm, fb_site_name(route.site), through, owner_lbl,
			         (long long)route.added_at, changed_str, dns_status);
		}
		return 1;
	}

	if (strcmp(sub, "transfer") == 0) {
		const char *to_opt = fb_opt_str(ix, "to");
		if (!actor.is_staff && (!to_opt || !to_opt[0])) {
			fb_reply_ephemeral(reply, "Pick a member in `to` to receive ownership.");
			return 1;
		}
		const char *to_owner = (to_opt && to_opt[0]) ? to_opt : NULL;
		const char *domains_opt = fb_opt_str(ix, "domains");
		const fb_option *file_opt = fb_find_opt(ix, "file");

		if ((!domains_opt || !domains_opt[0]) && !file_opt) {
			char cid[128];
			snprintf(cid, sizeof(cid), "domain:modal:transfer:%s", to_owner ? to_owner : "server");
			set_modal_reply(reply, cid, "Transfer Domains",
			                "Domains to transfer (or type \"all\")",
			                "example.com\nother.org\nall");
			return 1;
		}
		if (!actor.is_staff && !fb_check_rate_limit(st, rl_key, FB_MUTATIONS_PER_MIN)) {
			fb_reply_ephemeral(reply, k_rate_limited);
			return 1;
		}
		if (domains_opt && strcasecmp(domains_opt, "all") == 0 && !file_opt) {
			run_bulk_transfer(st, brand, &actor, NULL, 0, 1, to_owner, NULL, 0, reply);
			return 1;
		}
		char *raw = NULL;
		char err[256];
		if (collect_raw_text(domains_opt, file_opt, &raw, err, sizeof(err)) != 0) {
			fb_reply_ephemeral(reply, err);
			return 1;
		}
		fb_parsed_domains parsed;
		if (fb_parse_domain_input(raw, fallback_site, &parsed) != 0) {
			free(raw);
			fb_reply_ephemeral(reply, "Failed to parse domain input.");
			return 1;
		}
		free(raw);
		size_t limit = actor.is_staff ? FB_MAX_BULK_STAFF : FB_MAX_BULK_USER;
		if (parsed.entry_count == 0) {
			fb_reply_ephemeral(reply, parsed.invalid_count ? "No valid domains found." : "No domains provided.");
			fb_parsed_domains_free(&parsed);
			return 1;
		}
		if (parsed.entry_count > limit) {
			reply->ephemeral = 1;
			snprintf(reply->content, sizeof(reply->content),
			         "Too many domains in one request (%zu, max %zu).", parsed.entry_count, limit);
			fb_parsed_domains_free(&parsed);
			return 1;
		}
		const char **doms = calloc(parsed.entry_count, sizeof(char *));
		if (doms) {
			for (size_t i = 0; i < parsed.entry_count; i++) doms[i] = parsed.entries[i].domain;
			run_bulk_transfer(st, brand, &actor, doms, parsed.entry_count, 0, to_owner,
			                  parsed.invalid, parsed.invalid_count, reply);
			free(doms);
		}
		fb_parsed_domains_free(&parsed);
		return 1;
	}

	fb_reply_ephemeral(reply, "Unknown /domain subcommand.");
	return 1;
}

/* ---- Autocomplete handler ---- */

int fb_domain_on_autocomplete(fb_mod_state *st, const fb_interaction *ix, fb_reply *reply) {
	reply->is_autocomplete = 1;
	const fb_brand_cfg *brand = fb_find_brand_by_guild(st->host, ix->guild_id);
	if (!brand || fb_is_blocked_member(brand, ix)) {
		snprintf(reply->choices_json, sizeof(reply->choices_json), "[]");
		return 1;
	}
	fb_route_actor actor;
	make_actor(brand, ix, &actor);

	const char *raw = ix->focused_value ? ix->focused_value : "";
	size_t rlen = strlen(raw);
	size_t split_pos = 0;
	for (size_t i = 0; i < rlen; i++) {
		if (isspace((unsigned char)raw[i]) || raw[i] == ',' || raw[i] == ';') split_pos = i + 1;
	}
	char prefix[128] = { 0 };
	size_t plen = split_pos < sizeof(prefix) - 1 ? split_pos : sizeof(prefix) - 1;
	memcpy(prefix, raw, plen);
	prefix[plen] = '\0';

	char frag[128] = { 0 };
	snprintf(frag, sizeof(frag), "%s", raw + split_pos);

	char **names = NULL;
	size_t count = 0;
	if (fb_search_actor_routes(st->host, &actor, frag, 25, &names, &count) != 0) {
		snprintf(reply->choices_json, sizeof(reply->choices_json), "[]");
		return 1;
	}

	strbuf sb;
	sb_init(&sb, reply->choices_json, sizeof(reply->choices_json));
	sb_appendf(&sb, "[");
	for (size_t i = 0; i < count; i++) {
		char val[256];
		if (plen + strlen(names[i]) <= 100) snprintf(val, sizeof(val), "%s%s", prefix, names[i]);
		else snprintf(val, sizeof(val), "%.100s", names[i]);
		char esc[512];
		fb_json_escape(val, esc, sizeof(esc));
		sb_appendf(&sb, "%s{\"name\":\"%s\",\"value\":\"%s\"}", i ? "," : "", esc, esc);
		free(names[i]);
	}
	free(names);
	sb_appendf(&sb, "]");
	return 1;
}

/* ---- Component handler (pagination, confirm/cancel, openadd) ---- */

static size_t split_colon(const char *s, char parts[8][96]) {
	size_t n = 0;
	const char *p = s ? s : "";
	while (n < 8) {
		const char *c = strchr(p, ':');
		size_t len = c ? (size_t)(c - p) : strlen(p);
		if (len >= 96) len = 95;
		memcpy(parts[n], p, len);
		parts[n][len] = '\0';
		n++;
		if (!c) break;
		p = c + 1;
	}
	return n;
}

int fb_domain_on_component(fb_mod_state *st, const fb_interaction *ix, fb_reply *reply) {
	const fb_brand_cfg *brand = fb_find_brand_by_guild(st->host, ix->guild_id);
	if (!brand) {
		fb_reply_ephemeral(reply, k_not_here);
		return 1;
	}
	if (fb_is_blocked_member(brand, ix)) {
		fb_reply_ephemeral(reply, k_blocked);
		return 1;
	}
	fb_route_actor actor;
	make_actor(brand, ix, &actor);

	char parts[8][96];
	size_t n = split_colon(ix->custom_id, parts);
	if (n < 2) return 0;
	const char *action = parts[1];

	if (strcmp(action, "openadd") == 0) {
		fb_site site = (n >= 3) ? fb_parse_site_alias(parts[2]) : FB_SITE_NONE;
		if (site == FB_SITE_NONE) site = brand->home ? FB_SITE_DEFAULT : fb_default_site_for_brand(brand);
		char cid[128], title[128];
		snprintf(cid, sizeof(cid), "domain:modal:add:%s:0:%s",
		         fb_site_key(site), actor.is_staff ? "server" : actor.user_id);
		snprintf(title, sizeof(title), "Bulk Add Domains (%s)", fb_site_name(site));
		set_modal_reply(reply, cid, title, "Domains (one per line, or \"domain site\")",
		                "example.com\nsub.other.org stomp");
		return 1;
	}

	if (strcmp(action, "list") == 0 && n >= 6) {
		fb_route_scope scope = parse_scope(parts[2], actor.is_staff, 1);
		fb_site site = (strcmp(parts[3], "any") == 0) ? FB_SITE_NONE : fb_parse_site_alias(parts[3]);
		const char *owner_id = (actor.is_staff && strcmp(parts[4], "any") != 0 && fb_is_snowflake(parts[4]))
			? parts[4] : NULL;
		int page = atoi(parts[5]);
		if (page < 1) page = 1;

		fb_link_route *routes = NULL;
		size_t count = 0;
		fb_route_scope qscope = owner_id ? FB_SCOPE_ALL : scope;
		if (fb_list_actor_routes(st->host, &actor, qscope, owner_id, site, &routes, &count) != 0) {
			fb_reply_ephemeral(reply, "Database error while loading page.");
			return 1;
		}
		reply->is_update = 1;
		build_list_reply(st, brand, &actor, routes, count, scope, site, owner_id, page, 0, reply);
		free(routes);
		return 1;
	}

	if (strcmp(action, "cancel") == 0 && n >= 3) {
		fb_site ignored = FB_SITE_NONE;
		if (!fb_take_confirm_token(st, parts[2], actor.user_id, brand->guild_id, 1, &ignored)) {
			fb_reply_ephemeral(reply, "That confirmation prompt is not yours or has expired.");
			return 1;
		}
		reply->is_update = 1;
		reply->ephemeral = 1;
		snprintf(reply->content, sizeof(reply->content), "Cancelled. No domains were removed.");
		snprintf(reply->components_json, sizeof(reply->components_json), "[]");
		return 1;
	}

	if (strcmp(action, "confirm") == 0 && n >= 3) {
		fb_site site_filter = FB_SITE_NONE;
		if (!fb_take_confirm_token(st, parts[2], actor.user_id, brand->guild_id, 1, &site_filter)) {
			fb_reply_ephemeral(reply, "That confirmation prompt is invalid or has expired.");
			return 1;
		}
		char rl_key[96];
		snprintf(rl_key, sizeof(rl_key), "domain-mut:%s", actor.user_id);
		if (!actor.is_staff && !fb_check_rate_limit(st, rl_key, FB_MUTATIONS_PER_MIN)) {
			fb_reply_ephemeral(reply, k_rate_limited);
			return 1;
		}
		reply->is_update = 1;
		snprintf(reply->components_json, sizeof(reply->components_json), "[]");
		run_bulk_remove(st, brand, &actor, NULL, 0, 1, site_filter, FB_SCOPE_MINE, NULL, 0, reply);
		return 1;
	}

	return 0;
}

/* ---- Modal submit handler ---- */

int fb_domain_on_modal(fb_mod_state *st, const fb_interaction *ix, fb_reply *reply) {
	const fb_brand_cfg *brand = fb_find_brand_by_guild(st->host, ix->guild_id);
	if (!brand) {
		fb_reply_ephemeral(reply, k_not_here);
		return 1;
	}
	if (fb_is_blocked_member(brand, ix)) {
		fb_reply_ephemeral(reply, k_blocked);
		return 1;
	}
	fb_route_actor actor;
	make_actor(brand, ix, &actor);

	char rl_key[96];
	snprintf(rl_key, sizeof(rl_key), "domain-mut:%s", actor.user_id);
	if (!actor.is_staff && !fb_check_rate_limit(st, rl_key, FB_MUTATIONS_PER_MIN)) {
		fb_reply_ephemeral(reply, k_rate_limited);
		return 1;
	}

	const char *raw_text = fb_opt_str(ix, "domains");
	if (!raw_text && ix->option_count > 0 && ix->options[0].value) raw_text = ix->options[0].value;
	if (!raw_text) raw_text = "";

	char parts[8][96];
	size_t n = split_colon(ix->custom_id, parts);
	if (n < 3) return 0;
	const char *action = parts[2];
	fb_site fallback_site = brand->home ? FB_SITE_DEFAULT : fb_default_site_for_brand(brand);

	if (strcmp(action, "add") == 0) {
		fb_site site = (n >= 4) ? fb_parse_site_alias(parts[3]) : FB_SITE_NONE;
		if (site == FB_SITE_NONE) site = fallback_site;
		int community = (actor.is_staff && n >= 5 && strcmp(parts[4], "1") == 0);
		const char *owner_part = (n >= 6) ? parts[5] : "";
		const char *explicit_owner = NULL;
		if (actor.is_staff) {
			if (strcmp(owner_part, "server") != 0 && fb_is_snowflake(owner_part)) explicit_owner = owner_part;
		} else {
			explicit_owner = actor.user_id;
		}
		run_bulk_add(st, brand, &actor, raw_text, site, community, explicit_owner, actor.is_staff ? 1 : 0, reply);
		return 1;
	}

	if (strcmp(action, "modify") == 0) {
		fb_site site = (n >= 4) ? fb_parse_site_alias(parts[3]) : FB_SITE_NONE;
		if (site == FB_SITE_NONE) site = fallback_site;
		fb_route_scope scope = (n >= 5) ? parse_scope(parts[4], actor.is_staff, 0) : FB_SCOPE_MINE;
		if (strcasecmp(raw_text, "all") == 0) {
			run_bulk_modify(st, brand, &actor, NULL, 0, 1, FB_SITE_NONE, scope, site, NULL, 0, reply);
			return 1;
		}
		fb_parsed_domains parsed;
		if (fb_parse_domain_input(raw_text, site, &parsed) != 0) {
			fb_reply_ephemeral(reply, "Failed to parse domain input.");
			return 1;
		}
		size_t limit = actor.is_staff ? FB_MAX_BULK_STAFF : FB_MAX_BULK_USER;
		if (parsed.entry_count == 0) {
			fb_reply_ephemeral(reply, parsed.invalid_count ? "No valid domains found." : "No domains provided.");
			fb_parsed_domains_free(&parsed);
			return 1;
		}
		if (parsed.entry_count > limit) {
			reply->ephemeral = 1;
			snprintf(reply->content, sizeof(reply->content),
			         "Too many domains in one request (%zu, max %zu).", parsed.entry_count, limit);
			fb_parsed_domains_free(&parsed);
			return 1;
		}
		const char **doms = calloc(parsed.entry_count, sizeof(char *));
		if (doms) {
			for (size_t i = 0; i < parsed.entry_count; i++) doms[i] = parsed.entries[i].domain;
			run_bulk_modify(st, brand, &actor, doms, parsed.entry_count, 0, FB_SITE_NONE, scope, site,
			                parsed.invalid, parsed.invalid_count, reply);
			free(doms);
		}
		fb_parsed_domains_free(&parsed);
		return 1;
	}

	if (strcmp(action, "remove") == 0) {
		fb_route_scope scope = (n >= 4) ? parse_scope(parts[3], actor.is_staff, 0) : FB_SCOPE_MINE;
		fb_parsed_domains parsed;
		if (fb_parse_domain_input(raw_text, fallback_site, &parsed) != 0) {
			fb_reply_ephemeral(reply, "Failed to parse domain input.");
			return 1;
		}
		size_t limit = actor.is_staff ? FB_MAX_BULK_STAFF : FB_MAX_BULK_USER;
		if (parsed.entry_count == 0) {
			fb_reply_ephemeral(reply, parsed.invalid_count ? "No valid domains found." : "No domains provided.");
			fb_parsed_domains_free(&parsed);
			return 1;
		}
		if (parsed.entry_count > limit) {
			reply->ephemeral = 1;
			snprintf(reply->content, sizeof(reply->content),
			         "Too many domains in one request (%zu, max %zu).", parsed.entry_count, limit);
			fb_parsed_domains_free(&parsed);
			return 1;
		}
		const char **doms = calloc(parsed.entry_count, sizeof(char *));
		if (doms) {
			for (size_t i = 0; i < parsed.entry_count; i++) doms[i] = parsed.entries[i].domain;
			run_bulk_remove(st, brand, &actor, doms, parsed.entry_count, 0, FB_SITE_NONE, scope,
			                parsed.invalid, parsed.invalid_count, reply);
			free(doms);
		}
		fb_parsed_domains_free(&parsed);
		return 1;
	}

	if (strcmp(action, "transfer") == 0) {
		const char *dest = (n >= 4) ? parts[3] : "";
		const char *to_owner = (strcmp(dest, "server") == 0) ? NULL : (fb_is_snowflake(dest) ? dest : NULL);
		if (!actor.is_staff && !to_owner) {
			fb_reply_ephemeral(reply, "Invalid recipient for domain transfer.");
			return 1;
		}
		if (strcasecmp(raw_text, "all") == 0) {
			run_bulk_transfer(st, brand, &actor, NULL, 0, 1, to_owner, NULL, 0, reply);
			return 1;
		}
		fb_parsed_domains parsed;
		if (fb_parse_domain_input(raw_text, fallback_site, &parsed) != 0) {
			fb_reply_ephemeral(reply, "Failed to parse domain input.");
			return 1;
		}
		size_t limit = actor.is_staff ? FB_MAX_BULK_STAFF : FB_MAX_BULK_USER;
		if (parsed.entry_count == 0) {
			fb_reply_ephemeral(reply, parsed.invalid_count ? "No valid domains found." : "No domains provided.");
			fb_parsed_domains_free(&parsed);
			return 1;
		}
		if (parsed.entry_count > limit) {
			reply->ephemeral = 1;
			snprintf(reply->content, sizeof(reply->content),
			         "Too many domains in one request (%zu, max %zu).", parsed.entry_count, limit);
			fb_parsed_domains_free(&parsed);
			return 1;
		}
		const char **doms = calloc(parsed.entry_count, sizeof(char *));
		if (doms) {
			for (size_t i = 0; i < parsed.entry_count; i++) doms[i] = parsed.entries[i].domain;
			run_bulk_transfer(st, brand, &actor, doms, parsed.entry_count, 0, to_owner,
			                  parsed.invalid, parsed.invalid_count, reply);
			free(doms);
		}
		fb_parsed_domains_free(&parsed);
		return 1;
	}

	return 0;
}

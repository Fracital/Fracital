/*
 * links_cmd.c - /links (get, mine, plans, report buttons/selects) and
 * /linkadmin (panel, add, bulk retire, list, credit, reset) backed by
 * Postgres link_dispenser_* tables via host->hw->pg.
 */
#define _POSIX_C_SOURCE 200809L

#include "module_internal.h"

#include <ctype.h>
#include <curl/curl.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <time.h>

typedef struct links_curl_buf {
	char *data;
	size_t len;
	size_t cap;
} links_curl_buf;

static size_t links_curl_write_cb(void *ptr, size_t size, size_t nmemb, void *userdata) {
	size_t total = size * nmemb;
	links_curl_buf *buf = userdata;
	if (!buf || total == 0) return total;
	if (buf->len + total + 1 > 65536) return 0;
	if (buf->len + total + 1 > buf->cap) {
		size_t next = buf->cap ? buf->cap * 2 : 4096;
		while (next < buf->len + total + 1) next *= 2;
		char *tmp = realloc(buf->data, next);
		if (!tmp) return 0;
		buf->data = tmp;
		buf->cap = next;
	}
	memcpy(buf->data + buf->len, ptr, total);
	buf->len += total;
	buf->data[buf->len] = '\0';
	return total;
}

static int urls_equal_ignoring_trailing_slash(const char *a, const char *b) {
	if (!a || !b) return 0;
	size_t la = strlen(a);
	size_t lb = strlen(b);
	while (la > 0 && a[la - 1] == '/') la--;
	while (lb > 0 && b[lb - 1] == '/') lb--;
	if (la != lb) return 0;
	return strncmp(a, b, la) == 0;
}

static int sanitize_filter_vendor(const char *raw, char *out, size_t cap) {
	if (!raw || !raw[0] || !out || cap < 2) return 0;
	size_t pos = 0;
	for (const char *p = raw; *p && pos + 1 < cap; p++) {
		unsigned char c = (unsigned char)*p;
		if (c == ' ' || c == '\t' || c == '\r' || c == '\n') continue;
		if (isalnum(c) || c == '_' || c == '-') {
			out[pos++] = (char)tolower(c);
		} else {
			return 0;
		}
	}
	if (pos == 0 || pos > 31) return 0;
	out[pos] = '\0';
	return 1;
}

static int json_extract_int_field(const char *json, const char *key, int *out) {
	if (!json || !key || !out) return 0;
	char needle[64];
	snprintf(needle, sizeof(needle), "\"%s\"", key);
	const char *p = strstr(json, needle);
	if (!p) return 0;
	p += strlen(needle);
	while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') p++;
	if (*p != ':') return 0;
	p++;
	while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') p++;
	if (!isdigit((unsigned char)*p) && *p != '-') return 0;
	*out = atoi(p);
	return 1;
}

static int json_extract_string_field(const char *json, const char *key, char *out, size_t cap) {
	if (!json || !key || !out || cap < 2) return 0;
	char needle[64];
	snprintf(needle, sizeof(needle), "\"%s\"", key);
	const char *p = strstr(json, needle);
	if (!p) return 0;
	p += strlen(needle);
	while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') p++;
	if (*p != ':') return 0;
	p++;
	while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') p++;
	if (*p != '"') return 0;
	p++;
	size_t pos = 0;
	while (*p && *p != '"' && pos + 1 < cap) {
		if (*p == '\\' && p[1]) {
			p++;
			if (*p == 'n') out[pos++] = '\n';
			else if (*p == 'r') out[pos++] = '\r';
			else if (*p == 't') out[pos++] = '\t';
			else out[pos++] = *p;
		} else {
			out[pos++] = *p;
		}
		p++;
	}
	out[pos] = '\0';
	return 1;
}

static int post_holt_unblocked(const char *vendor, const char *const *urls, size_t url_count,
                               char *best_url_out, size_t best_cap, int *unblocked_count_out) {
	if (best_url_out && best_cap > 0) best_url_out[0] = '\0';
	if (unblocked_count_out) *unblocked_count_out = 0;
	if (!vendor || !vendor[0] || !urls || url_count == 0) return -1;

	const char *env_base = getenv("HOLT_FILTER_API_URL");
	int use_loopback = (!env_base || !env_base[0]);
	char api_url[512];
	const char *path = "/_holt/api/filter/unblocked";
	if (use_loopback) {
		snprintf(api_url, sizeof(api_url), "https://fracit.al%s", path);
	} else {
		const char *prefix = strstr(env_base, "/_holt/");
		if (prefix) {
			size_t plen = (size_t)(prefix - env_base);
			if (plen >= sizeof(api_url) - strlen(path) - 1) return -1;
			memcpy(api_url, env_base, plen);
			snprintf(api_url + plen, sizeof(api_url) - plen, "%s", path);
		} else {
			snprintf(api_url, sizeof(api_url), "%s%s", env_base, path);
		}
	}

	char esc_vendor[64];
	fb_json_escape(vendor, esc_vendor, sizeof(esc_vendor));
	char body[16384];
	size_t bpos = (size_t)snprintf(body, sizeof(body), "{\"vendors\":[\"%s\"],\"urls\":[", esc_vendor);
	for (size_t i = 0; i < url_count && bpos + 600 < sizeof(body); i++) {
		if (!urls[i] || !urls[i][0]) continue;
		char esc_u[560];
		fb_json_escape(urls[i], esc_u, sizeof(esc_u));
		bpos += (size_t)snprintf(body + bpos, sizeof(body) - bpos, "%s\"%s\"", i ? "," : "", esc_u);
	}
	if (bpos + 32 >= sizeof(body)) return -1;
	bpos += (size_t)snprintf(body + bpos, sizeof(body) - bpos, "],\"maxResults\":10}");

	CURL *curl = curl_easy_init();
	if (!curl) return -1;

	links_curl_buf buf = { 0 };
	struct curl_slist *hdrs = NULL;
	struct curl_slist *resolve_list = NULL;
	hdrs = curl_slist_append(hdrs, "Content-Type: application/json");
	hdrs = curl_slist_append(hdrs, "Accept: application/json");
	curl_easy_setopt(curl, CURLOPT_URL, api_url);
	if (use_loopback) {
		resolve_list = curl_slist_append(resolve_list, "fracit.al:443:127.0.0.1");
		curl_easy_setopt(curl, CURLOPT_RESOLVE, resolve_list);
		curl_easy_setopt(curl, CURLOPT_SSL_VERIFYPEER, 0L);
	}
	curl_easy_setopt(curl, CURLOPT_POST, 1L);
	curl_easy_setopt(curl, CURLOPT_POSTFIELDS, body);
	curl_easy_setopt(curl, CURLOPT_POSTFIELDSIZE, (long)bpos);
	curl_easy_setopt(curl, CURLOPT_HTTPHEADER, hdrs);
	curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, links_curl_write_cb);
	curl_easy_setopt(curl, CURLOPT_WRITEDATA, &buf);
	curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT, 2L);
	curl_easy_setopt(curl, CURLOPT_TIMEOUT_MS, 3000L);
	curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);

	CURLcode res = curl_easy_perform(curl);
	long status = 0;
	curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &status);
	curl_slist_free_all(hdrs);
	if (resolve_list) curl_slist_free_all(resolve_list);
	curl_easy_cleanup(curl);

	if (res != CURLE_OK || status != 200 || !buf.data || buf.len == 0) {
		free(buf.data);
		return -1;
	}

	int unblocked_count = 0;
	int got_count = json_extract_int_field(buf.data, "unblockedCount", &unblocked_count);
	if (unblocked_count_out) *unblocked_count_out = unblocked_count;
	if (best_url_out && best_cap > 0) {
		(void)json_extract_string_field(buf.data, "bestUrl", best_url_out, best_cap);
	}
	free(buf.data);
	return got_count ? 0 : -1;
}

#define FB_REPORTS_TO_RETIRE 3
#define FB_MAX_CREDIT        20
#define FB_COLOR_BRAND       0x5865F2
#define FB_COLOR_GOLD        0xF1C40F

static const char *k_not_here = "The link dispenser is not set up for this server.";

static int pg_exec(const fb_host_api *host, const char *sql, int nparams,
                   const char *const *params, hw_app_pg_result *out) {
	const hw_app_pg_pool *pg = (host && host->community_pg)
	                               ? host->community_pg
	                               : ((host && host->hw) ? host->hw->pg : NULL);
	if (!pg || !pg->ops || !pg->ops->exec_params) {
		if (out) memset(out, 0, sizeof(*out));
		return -1;
	}
	return pg->ops->exec_params(pg->impl, sql, nparams, params, out);
}

/* Computes UTC month start ISO string and next-month reset unix timestamp. */
static void utc_month_window(const fb_host_api *host, char *month_start_iso, size_t iso_cap,
                             int64_t *reset_unix_out) {
	time_t now = (time_t)fb_wall_sec(host);
	struct tm gmt;
	gmtime_r(&now, &gmt);
	snprintf(month_start_iso, iso_cap, "%04d-%02d-01T00:00:00Z", gmt.tm_year + 1900, gmt.tm_mon + 1);

	struct tm next = { 0 };
	next.tm_year = gmt.tm_year;
	next.tm_mon = gmt.tm_mon + 1;
	next.tm_mday = 1;
	if (next.tm_mon >= 12) {
		next.tm_mon = 0;
		next.tm_year++;
	}
	/* Compute UTC epoch for next month 1st 00:00:00 without mutating TZ. */
	int y = next.tm_year + 1900;
	int m = next.tm_mon + 1;
	int64_t days = 0;
	for (int yr = 1970; yr < y; yr++) {
		int leap = (yr % 4 == 0 && (yr % 100 != 0 || yr % 400 == 0));
		days += leap ? 366 : 365;
	}
	static const int mdays[12] = { 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31 };
	int leap_cur = (y % 4 == 0 && (y % 100 != 0 || y % 400 == 0));
	for (int mo = 1; mo < m; mo++) {
		days += mdays[mo - 1] + (mo == 2 && leap_cur ? 1 : 0);
	}
	if (reset_unix_out) *reset_unix_out = days * 86400LL;
}

static int has_unlimited_links(const fb_brand_cfg *brand, const fb_interaction *ix) {
	if (!brand || !brand->unlimited_role_id || !brand->unlimited_role_id[0]) return 0;
	return fb_member_has_role(ix, brand->unlimited_role_id);
}

static int gate_check(const fb_brand_cfg *brand, const fb_interaction *ix, fb_reply *reply) {
	if (!brand) {
		fb_reply_ephemeral(reply, k_not_here);
		return 0;
	}
	if (has_unlimited_links(brand, ix)) return 1;
	if (!brand->verified_role_id || !brand->verified_role_id[0]) return 1;
	if (fb_member_has_role(ix, brand->verified_role_id)) return 1;
	fb_reply_ephemeral(reply, "Verify in this server first, then come back for your link.");
	return 0;
}

static int query_quota(const fb_host_api *host, const fb_brand_cfg *brand, const char *discord_id,
                       const char *month_start, int *used_out, int *credit_out, int *limit_out, int *left_out) {
	const char *p[3] = { brand->key, discord_id, month_start };
	hw_app_pg_result res;
	int rc = pg_exec(host,
	                 "SELECT "
	                 "(SELECT COUNT(*)::int FROM link_dispenser_grant WHERE brand = $1 AND discord_id = $2 AND granted_at >= $3::timestamptz), "
	                 "(SELECT COALESCE(SUM(amount), 0)::int FROM link_dispenser_credit WHERE brand = $1 AND discord_id = $2 AND month_start = $3::timestamptz)",
	                 3, p, &res);
	if (rc != 0 || res.row_count == 0 || res.rows[0].col_count < 2) {
		fb_pg_result_free(&res);
		return -1;
	}
	int used = res.rows[0].cols[0] ? atoi(res.rows[0].cols[0]) : 0;
	int credit = res.rows[0].cols[1] ? atoi(res.rows[0].cols[1]) : 0;
	fb_pg_result_free(&res);

	int base = brand->links_per_month > 0 ? brand->links_per_month : 3;
	int limit = base + credit;
	int left = limit - used;
	if (left < 0) left = 0;

	if (used_out) *used_out = used;
	if (credit_out) *credit_out = credit;
	if (limit_out) *limit_out = limit;
	if (left_out) *left_out = left;
	return 0;
}

/* ---- Reusable pool helpers (also called from domain_cmd.c) ---- */

int fb_link_dispenser_add_many(const fb_host_api *host, const fb_brand_cfg *brand,
                               const char *const *urls, size_t url_count, const char *added_by,
                               size_t *added_out, size_t *restored_out, size_t *existing_out) {
	if (added_out) *added_out = 0;
	if (restored_out) *restored_out = 0;
	if (existing_out) *existing_out = 0;
	if (!host || !brand || !urls || url_count == 0) return 0;

	for (size_t i = 0; i < url_count; i++) {
		const char *p[3] = { brand->key, urls[i], added_by ? added_by : "" };
		hw_app_pg_result res;
		int rc = pg_exec(host,
		                 "WITH prev AS (SELECT retired_at FROM link_dispenser_link WHERE brand = $1 AND url = $2) "
		                 "INSERT INTO link_dispenser_link (brand, url, added_by) VALUES ($1, $2, $3) "
		                 "ON CONFLICT (brand, url) DO UPDATE SET retired_at = NULL "
		                 "RETURNING id, (xmax = 0)::int AS inserted, "
		                 "COALESCE((SELECT (retired_at IS NOT NULL)::int FROM prev), 0) AS was_retired",
		                 3, p, &res);
		if (rc != 0) {
			fb_pg_result_free(&res);
			return -1;
		}
		if (res.row_count > 0 && res.rows[0].col_count >= 3) {
			const char *id_str = res.rows[0].cols[0];
			int inserted = res.rows[0].cols[1] ? atoi(res.rows[0].cols[1]) : 0;
			int was_retired = res.rows[0].cols[2] ? atoi(res.rows[0].cols[2]) : 0;
			if (inserted) {
				if (added_out) (*added_out)++;
			} else if (was_retired) {
				if (id_str) {
					const char *dp[1] = { id_str };
					hw_app_pg_result dres;
					(void)pg_exec(host, "DELETE FROM link_dispenser_report WHERE link_id = $1::int", 1, dp, &dres);
					fb_pg_result_free(&dres);
				}
				if (restored_out) (*restored_out)++;
			} else {
				if (existing_out) (*existing_out)++;
			}
		}
		fb_pg_result_free(&res);
	}
	return 0;
}

int fb_link_dispenser_retire_one(const fb_host_api *host, const fb_brand_cfg *brand, const char *url) {
	if (!host || !brand || !url) return -1;
	const char *p[2] = { brand->key, url };
	hw_app_pg_result res;
	int rc = pg_exec(host,
	                 "UPDATE link_dispenser_link SET retired_at = NOW() "
	                 "WHERE brand = $1 AND url = $2 AND retired_at IS NULL RETURNING id",
	                 2, p, &res);
	if (rc != 0) {
		fb_pg_result_free(&res);
		return -1;
	}
	int retired = (res.row_count > 0) ? 1 : 0;
	fb_pg_result_free(&res);
	return retired;
}

/* ---- /links handlers ---- */

static void handle_links_get(fb_mod_state *st, const fb_brand_cfg *brand,
                             const fb_interaction *ix, fb_reply *reply) {
	if (!gate_check(brand, ix, reply)) return;
	reply->ephemeral = 1;

	char month_start[40];
	int64_t reset_unix = 0;
	utc_month_window(st->host, month_start, sizeof(month_start), &reset_unix);
	int unlimited = has_unlimited_links(brand, ix);

	int used = 0, credit = 0, limit = 0, left = 0;
	if (query_quota(st->host, brand, ix->user_id, month_start, &used, &credit, &limit, &left) != 0) {
		snprintf(reply->content, sizeof(reply->content), "Database error checking your link allowance.");
		return;
	}
	if (!unlimited && left <= 0) {
		char esc_title[256], esc_desc[1024];
		char title[192], desc[512];
		snprintf(title, sizeof(title), "You've used all %d of your %s links this month", limit, brand->name);
		snprintf(desc, sizeof(desc),
		         "New links unlock <t:%lld:D>.\n\n**%s: %d link%s every month.**\nKeep your links to yourself so they last.",
		         (long long)reset_unix, brand->name,
		         brand->links_per_month > 0 ? brand->links_per_month : 3,
		         brand->links_per_month == 1 ? "" : "s");
		fb_json_escape(title, esc_title, sizeof(esc_title));
		fb_json_escape(desc, esc_desc, sizeof(esc_desc));
		snprintf(reply->embeds_json, sizeof(reply->embeds_json),
		         "[{\"title\":\"%s\",\"description\":\"%s\",\"color\":%d}]",
		         esc_title, esc_desc, FB_COLOR_GOLD);
		return;
	}

	char filter_vendor[32] = { 0 };
	const char *raw_filter = fb_opt_str(ix, "filter");
	int has_filter = sanitize_filter_vendor(raw_filter, filter_vendor, sizeof(filter_vendor));
	char filter_note[128] = { 0 };

	char link_id[32] = { 0 };
	char url[512] = { 0 };

	if (has_filter) {
		const char *cp[2] = { brand->key, ix->user_id };
		hw_app_pg_result cres;
		int crc = pg_exec(st->host,
		                  "SELECT l.id, l.url FROM link_dispenser_link l "
		                  "WHERE l.brand = $1 AND l.retired_at IS NULL "
		                  "  AND NOT EXISTS (SELECT 1 FROM link_dispenser_grant g WHERE g.link_id = l.id AND g.brand = $1 AND g.discord_id = $2) "
		                  "ORDER BY (SELECT COUNT(*) FROM link_dispenser_grant r WHERE r.link_id = l.id AND r.granted_at > NOW() - INTERVAL '30 days'), random() "
		                  "LIMIT 30",
		                  2, cp, &cres);
		if (crc != 0) {
			fb_pg_result_free(&cres);
			snprintf(reply->content, sizeof(reply->content), "Database error dispensing link. Try again.");
			return;
		}
		if (cres.row_count == 0) {
			fb_pg_result_free(&cres);
			if (unlimited) {
				snprintf(reply->content, sizeof(reply->content),
				         "No new %s links are available right now, so nothing was taken from your allowance (unlimited access, %d drawn this month). Staff add links regularly. Try again later.",
				         brand->name, used);
			} else {
				snprintf(reply->content, sizeof(reply->content),
				         "No new %s links are available right now, so nothing was taken from your allowance (%d of %d left this month). Staff add links regularly. Try again later.",
				         brand->name, left, limit);
			}
			return;
		}

		const char *cand_urls[30];
		size_t cand_count = 0;
		for (size_t i = 0; i < cres.row_count && cand_count < 30; i++) {
			if (cres.rows[i].col_count >= 2 && cres.rows[i].cols[0] && cres.rows[i].cols[1]) {
				cand_urls[cand_count++] = cres.rows[i].cols[1];
			}
		}

		char best_url[512] = { 0 };
		int unblocked_count = 0;
		int hrc = post_holt_unblocked(filter_vendor, cand_urls, cand_count, best_url, sizeof(best_url), &unblocked_count);
		if (hrc == 0 && unblocked_count == 0) {
			fb_pg_result_free(&cres);
			snprintf(reply->content, sizeof(reply->content),
			         "No active %s links are currently unblocked for **%s**, so nothing was taken from your allowance. Try again later.",
			         brand->name, filter_vendor);
			return;
		}

		size_t picked_idx = 0;
		if (hrc == 0 && best_url[0]) {
			for (size_t i = 0; i < cres.row_count; i++) {
				if (cres.rows[i].col_count >= 2 && cres.rows[i].cols[1] &&
				    urls_equal_ignoring_trailing_slash(cres.rows[i].cols[1], best_url)) {
					picked_idx = i;
					break;
				}
			}
			snprintf(filter_note, sizeof(filter_note), "\nVerified unblocked for **%s**.", filter_vendor);
		} else {
			snprintf(filter_note, sizeof(filter_note), "\nLive check for **%s** was temporarily unavailable; picked normally.", filter_vendor);
		}

		if (cres.rows[picked_idx].col_count < 2 || !cres.rows[picked_idx].cols[0] || !cres.rows[picked_idx].cols[1]) {
			fb_pg_result_free(&cres);
			snprintf(reply->content, sizeof(reply->content), "Database error dispensing link. Try again.");
			return;
		}
		snprintf(link_id, sizeof(link_id), "%s", cres.rows[picked_idx].cols[0]);
		snprintf(url, sizeof(url), "%s", cres.rows[picked_idx].cols[1]);
		fb_pg_result_free(&cres);

		const char *gp[3] = { link_id, brand->key, ix->user_id };
		hw_app_pg_result gres;
		int grc = pg_exec(st->host,
		                  "WITH _lock AS (SELECT pg_advisory_xact_lock(hashtext('link-dispenser:' || $2 || ':d:' || $3))) "
		                  "INSERT INTO link_dispenser_grant (link_id, brand, discord_id, user_id, plan) "
		                  "VALUES ($1::bigint, $2, $3, NULL, 'free') RETURNING link_id",
		                  3, gp, &gres);
		int ok = (grc == 0 && gres.row_count > 0);
		fb_pg_result_free(&gres);
		if (!ok) {
			snprintf(reply->content, sizeof(reply->content), "Database error dispensing link. Try again.");
			return;
		}
	} else {
		/* Atomic advisory lock + pick least-used active link + insert grant. */
		const char *p[2] = { brand->key, ix->user_id };
		hw_app_pg_result res;
		int rc = pg_exec(st->host,
		                 "WITH _lock AS (SELECT pg_advisory_xact_lock(hashtext('link-dispenser:' || $1 || ':d:' || $2))), "
		                 "picked AS ("
		                 "  SELECT l.id, l.url FROM link_dispenser_link l "
		                 "  WHERE l.brand = $1 AND l.retired_at IS NULL "
		                 "    AND NOT EXISTS (SELECT 1 FROM link_dispenser_grant g WHERE g.link_id = l.id AND g.brand = $1 AND g.discord_id = $2) "
		                 "  ORDER BY (SELECT COUNT(*) FROM link_dispenser_grant r WHERE r.link_id = l.id AND r.granted_at > NOW() - INTERVAL '30 days'), random() "
		                 "  LIMIT 1"
		                 "), ins AS ("
		                 "  INSERT INTO link_dispenser_grant (link_id, brand, discord_id, user_id, plan) "
		                 "  SELECT id, $1, $2, NULL, 'free' FROM picked RETURNING link_id"
		                 ") "
		                 "SELECT picked.id, picked.url FROM picked JOIN ins ON ins.link_id = picked.id",
		                 2, p, &res);
		if (rc != 0) {
			fb_pg_result_free(&res);
			snprintf(reply->content, sizeof(reply->content), "Database error dispensing link. Try again.");
			return;
		}
		if (res.row_count == 0 || res.rows[0].col_count < 2 || !res.rows[0].cols[0] || !res.rows[0].cols[1]) {
			fb_pg_result_free(&res);
			if (unlimited) {
				snprintf(reply->content, sizeof(reply->content),
				         "No new %s links are available right now, so nothing was taken from your allowance (unlimited access, %d drawn this month). Staff add links regularly. Try again later.",
				         brand->name, used);
			} else {
				snprintf(reply->content, sizeof(reply->content),
				         "No new %s links are available right now, so nothing was taken from your allowance (%d of %d left this month). Staff add links regularly. Try again later.",
				         brand->name, left, limit);
			}
			return;
		}

		snprintf(link_id, sizeof(link_id), "%s", res.rows[0].cols[0]);
		snprintf(url, sizeof(url), "%s", res.rows[0].cols[1]);
		fb_pg_result_free(&res);
	}

	int new_used = used + 1;
	int new_left = left > 0 ? left - 1 : 0;

	char desc[1280], field_val[256], nudge[256];
	snprintf(desc, sizeof(desc),
	         "**%s**%s\n\nOpen it, then press **Ctrl+E** (**Cmd+E** on a Mac) to get into %s. It remembers you after that.\n"
	         "This link was picked for you and won't be handed to you again. Keep it to yourself so it lasts longer. Blocked where you are? Press **Report blocked**.",
	         url, filter_note, brand->name);
	if (unlimited) {
		snprintf(field_val, sizeof(field_val), "Unlimited access (%d drawn this month).", new_used);
	} else {
		snprintf(field_val, sizeof(field_val), "%d of %d links left. Resets <t:%lld:D>.",
		         new_left, limit, (long long)reset_unix);
	}
	snprintf(nudge, sizeof(nudge),
	         "Your allowance refills <t:%lld:D>. Links you share spread faster and get blocked sooner.",
	         (long long)reset_unix);

	char esc_desc[2048], esc_field[512], esc_nudge[512];
	fb_json_escape(desc, esc_desc, sizeof(esc_desc));
	fb_json_escape(field_val, esc_field, sizeof(esc_field));
	fb_json_escape(nudge, esc_nudge, sizeof(esc_nudge));

	snprintf(reply->embeds_json, sizeof(reply->embeds_json),
	         "[{\"title\":\"Your link\",\"description\":\"%s\",\"color\":%d,"
	         "\"fields\":[{\"name\":\"This month\",\"value\":\"%s\"},{\"name\":\"More links\",\"value\":\"%s\"}]}]",
	         esc_desc, FB_COLOR_BRAND, esc_field, esc_nudge);
	snprintf(reply->components_json, sizeof(reply->components_json),
	         "[{\"type\":1,\"components\":[{\"type\":2,\"style\":4,\"label\":\"Report blocked\",\"custom_id\":\"links:report:%s\"}]}]",
	         link_id);
}

static void handle_links_mine(fb_mod_state *st, const fb_brand_cfg *brand,
                              const fb_interaction *ix, fb_reply *reply) {
	if (!gate_check(brand, ix, reply)) return;
	reply->ephemeral = 1;

	char month_start[40];
	int64_t reset_unix = 0;
	utc_month_window(st->host, month_start, sizeof(month_start), &reset_unix);
	int unlimited = has_unlimited_links(brand, ix);

	int used = 0, credit = 0, limit = 0, left = 0;
	if (query_quota(st->host, brand, ix->user_id, month_start, &used, &credit, &limit, &left) != 0) {
		snprintf(reply->content, sizeof(reply->content), "Database error loading your links.");
		return;
	}

	const char *p[3] = { brand->key, ix->user_id, month_start };
	hw_app_pg_result res;
	int rc = pg_exec(st->host,
	                 "SELECT l.id, l.url, (l.retired_at IS NOT NULL)::int AS retired, "
	                 "EXISTS (SELECT 1 FROM link_dispenser_report p WHERE p.link_id = l.id AND p.discord_id = $2)::int AS reported "
	                 "FROM link_dispenser_grant g JOIN link_dispenser_link l ON l.id = g.link_id "
	                 "WHERE g.brand = $1 AND g.discord_id = $2 AND g.granted_at >= $3::timestamptz "
	                 "ORDER BY g.granted_at DESC LIMIT 50",
	                 3, p, &res);
	if (rc != 0) {
		fb_pg_result_free(&res);
		snprintf(reply->content, sizeof(reply->content), "Database error loading your drawn links.");
		return;
	}

	char desc[2048] = { 0 };
	size_t dpos = 0;
	char select_opts[3072] = { 0 };
	size_t spos = 0;
	size_t reportable_count = 0;

	if (res.row_count == 0) {
		snprintf(desc, sizeof(desc), "You haven't drawn any %s links this month.", brand->name);
	} else {
		for (size_t i = 0; i < res.row_count; i++) {
			if (res.rows[i].col_count < 4 || !res.rows[i].cols[0] || !res.rows[i].cols[1]) continue;
			const char *id_str = res.rows[i].cols[0];
			const char *url = res.rows[i].cols[1];
			int retired = res.rows[i].cols[2] ? atoi(res.rows[i].cols[2]) : 0;
			int reported = res.rows[i].cols[3] ? atoi(res.rows[i].cols[3]) : 0;

			if (retired) {
				dpos += (size_t)snprintf(desc + dpos, sizeof(desc) - dpos, "- ~~%s~~ (retired)\n", url);
			} else if (reported) {
				dpos += (size_t)snprintf(desc + dpos, sizeof(desc) - dpos, "- %s (you reported it)\n", url);
			} else {
				dpos += (size_t)snprintf(desc + dpos, sizeof(desc) - dpos, "- %s\n", url);
				if (reportable_count < 25) {
					const char *lbl = strncmp(url, "https://", 8) == 0 ? url + 8 : url;
					char esc_lbl[256];
					fb_json_escape(lbl, esc_lbl, sizeof(esc_lbl));
					if (strlen(esc_lbl) > 95) esc_lbl[95] = '\0';
					spos += (size_t)snprintf(select_opts + spos, sizeof(select_opts) - spos,
					                         "%s{\"label\":\"%s\",\"value\":\"%s\"}",
					                         reportable_count ? "," : "", esc_lbl, id_str);
					reportable_count++;
				}
			}
		}
	}
	fb_pg_result_free(&res);

	char title[128], allowance[256];
	snprintf(title, sizeof(title), "Your %s links this month", brand->name);
	if (unlimited) snprintf(allowance, sizeof(allowance), "Unlimited access (%d drawn this month).", used);
	else snprintf(allowance, sizeof(allowance), "%d of %d left. Resets <t:%lld:D>.", left, limit, (long long)reset_unix);

	char esc_title[256], esc_desc[3200], esc_allow[512];
	fb_json_escape(title, esc_title, sizeof(esc_title));
	fb_json_escape(desc, esc_desc, sizeof(esc_desc));
	fb_json_escape(allowance, esc_allow, sizeof(esc_allow));

	snprintf(reply->embeds_json, sizeof(reply->embeds_json),
	         "[{\"title\":\"%s\",\"description\":\"%s\",\"color\":%d,"
	         "\"fields\":[{\"name\":\"Allowance\",\"value\":\"%s\"}]}]",
	         esc_title, esc_desc, FB_COLOR_BRAND, esc_allow);

	if (reportable_count > 0) {
		snprintf(reply->components_json, sizeof(reply->components_json),
		         "[{\"type\":1,\"components\":[{\"type\":3,\"custom_id\":\"links:reportpick\","
		         "\"placeholder\":\"Report a blocked link\",\"options\":[%s]}]}]",
		         select_opts);
	}
}

static void handle_links_plans(fb_mod_state *st, const fb_brand_cfg *brand,
                               const fb_interaction *ix, fb_reply *reply) {
	if (!brand) {
		fb_reply_ephemeral(reply, k_not_here);
		return;
	}
	reply->ephemeral = 1;

	char month_start[40];
	int64_t reset_unix = 0;
	utc_month_window(st->host, month_start, sizeof(month_start), &reset_unix);
	int unlimited = has_unlimited_links(brand, ix);

	char title[128], desc[512];
	snprintf(title, sizeof(title), "%s", brand->home ? "Get more links" : brand->name);
	if (unlimited) {
		snprintf(desc, sizeof(desc),
		         "**%s: Unlimited link access.**\n\nKeep your links to yourself so they last.",
		         brand->name);
	} else {
		int per = brand->links_per_month > 0 ? brand->links_per_month : 3;
		snprintf(desc, sizeof(desc),
		         "**%s: %d link%s every month.**\n\nAllowances refill <t:%lld:D>. Keep your links to yourself so they last.",
		         brand->name, per, per == 1 ? "" : "s", (long long)reset_unix);
	}
	char esc_title[256], esc_desc[1024];
	fb_json_escape(title, esc_title, sizeof(esc_title));
	fb_json_escape(desc, esc_desc, sizeof(esc_desc));
	snprintf(reply->embeds_json, sizeof(reply->embeds_json),
	         "[{\"title\":\"%s\",\"description\":\"%s\",\"color\":%d}]",
	         esc_title, esc_desc, brand->home ? FB_COLOR_GOLD : FB_COLOR_BRAND);
}

static void handle_links_report(fb_mod_state *st, const fb_brand_cfg *brand,
                                const fb_interaction *ix, int64_t link_id, fb_reply *reply) {
	if (!gate_check(brand, ix, reply)) return;
	reply->ephemeral = 1;

	char rl_key[96];
	snprintf(rl_key, sizeof(rl_key), "link-report:%s", ix->user_id);
	if (!fb_check_rate_limit(st, rl_key, FB_REPORTS_PER_MIN)) {
		snprintf(reply->content, sizeof(reply->content),
		         "You are reporting too quickly. Wait a minute and try again.");
		return;
	}
	if (link_id <= 0) {
		snprintf(reply->content, sizeof(reply->content),
		         "You can only report links you got from the dispenser here.");
		return;
	}

	char id_str[32];
	snprintf(id_str, sizeof(id_str), "%lld", (long long)link_id);
	const char *p[3] = { brand->key, ix->user_id, id_str };
	hw_app_pg_result res;
	int rc = pg_exec(st->host,
	                 "SELECT l.url, (l.retired_at IS NOT NULL)::int AS retired, "
	                 "EXISTS (SELECT 1 FROM link_dispenser_report r WHERE r.link_id = l.id AND r.discord_id = $2)::int AS reported "
	                 "FROM link_dispenser_link l "
	                 "WHERE l.id = $3::int AND l.brand = $1 "
	                 "  AND EXISTS (SELECT 1 FROM link_dispenser_grant g WHERE g.link_id = l.id AND g.brand = $1 AND g.discord_id = $2)",
	                 3, p, &res);
	if (rc != 0 || res.row_count == 0 || res.rows[0].col_count < 3) {
		fb_pg_result_free(&res);
		snprintf(reply->content, sizeof(reply->content),
		         "You can only report links you got from the dispenser here.");
		return;
	}
	char url[512];
	snprintf(url, sizeof(url), "%s", res.rows[0].cols[0] ? res.rows[0].cols[0] : "");
	int retired = res.rows[0].cols[1] ? atoi(res.rows[0].cols[1]) : 0;
	int reported = res.rows[0].cols[2] ? atoi(res.rows[0].cols[2]) : 0;
	fb_pg_result_free(&res);

	if (retired) {
		snprintf(reply->content, sizeof(reply->content), "%s has already been retired. Thanks anyway.", url);
		return;
	}
	if (reported) {
		snprintf(reply->content, sizeof(reply->content), "You already reported %s. Thanks!", url);
		return;
	}

	const char *ip[2] = { id_str, ix->user_id };
	hw_app_pg_result ires;
	rc = pg_exec(st->host,
	             "INSERT INTO link_dispenser_report (link_id, discord_id, user_id) "
	             "VALUES ($1::int, $2, NULL) ON CONFLICT DO NOTHING RETURNING link_id",
	             2, ip, &ires);
	int inserted = (rc == 0 && ires.row_count > 0);
	fb_pg_result_free(&ires);
	if (!inserted) {
		snprintf(reply->content, sizeof(reply->content), "You already reported %s. Thanks!", url);
		return;
	}

	const char *cp[1] = { id_str };
	hw_app_pg_result cres;
	int reports = 1;
	if (pg_exec(st->host,
	            "SELECT COUNT(DISTINCT COALESCE('u' || user_id::text, 'd' || discord_id))::int "
	            "FROM link_dispenser_report WHERE link_id = $1::int AND reported_at > NOW() - INTERVAL '30 days'",
	            1, cp, &cres) == 0 && cres.row_count > 0 && cres.rows[0].cols[0]) {
		reports = atoi(cres.rows[0].cols[0]);
	}
	fb_pg_result_free(&cres);

	int retired_now = 0;
	if (reports >= FB_REPORTS_TO_RETIRE) {
		hw_app_pg_result ures;
		if (pg_exec(st->host,
		            "UPDATE link_dispenser_link SET retired_at = NOW() "
		            "WHERE id = $1::int AND retired_at IS NULL RETURNING id",
		            1, cp, &ures) == 0 && ures.row_count > 0) {
			retired_now = 1;
		}
		fb_pg_result_free(&ures);
	}

	if (retired_now) {
		fb_send_webhook_fmt(st->host, brand,
		                    "Link dispenser (%s): %s was retired after %d blocked reports (last by <@%s>).",
		                    brand->name, url, reports, ix->user_id);
		snprintf(reply->content, sizeof(reply->content),
		         "Thanks. %s has been pulled from the dispenser.", url);
	} else {
		snprintf(reply->content, sizeof(reply->content),
		         "Thanks. %s is reported as blocked. It's pulled automatically once %d people report it. Reports don't give the link back to your monthly allowance.",
		         url, FB_REPORTS_TO_RETIRE);
	}
}

int fb_links_on_command(fb_mod_state *st, const fb_interaction *ix, fb_reply *reply) {
	const fb_brand_cfg *brand = fb_find_brand_by_guild(st->host, ix->guild_id);
	const char *sub = ix->subcommand ? ix->subcommand : "";
	if (strcmp(sub, "get") == 0) {
		handle_links_get(st, brand, ix, reply);
		return 1;
	}
	if (strcmp(sub, "mine") == 0) {
		handle_links_mine(st, brand, ix, reply);
		return 1;
	}
	if (strcmp(sub, "plans") == 0) {
		handle_links_plans(st, brand, ix, reply);
		return 1;
	}
	fb_reply_ephemeral(reply, "Unknown /links subcommand.");
	return 1;
}

int fb_links_on_component(fb_mod_state *st, const fb_interaction *ix, fb_reply *reply) {
	const fb_brand_cfg *brand = fb_find_brand_by_guild(st->host, ix->guild_id);
	const char *cid = ix->custom_id ? ix->custom_id : "";
	if (strcmp(cid, "links:get") == 0) {
		handle_links_get(st, brand, ix, reply);
		return 1;
	}
	if (strcmp(cid, "links:mine") == 0) {
		handle_links_mine(st, brand, ix, reply);
		return 1;
	}
	if (strcmp(cid, "links:plans") == 0) {
		handle_links_plans(st, brand, ix, reply);
		return 1;
	}
	if (strncmp(cid, "links:report:", 13) == 0) {
		int64_t id = strtoll(cid + 13, NULL, 10);
		handle_links_report(st, brand, ix, id, reply);
		return 1;
	}
	if (strcmp(cid, "links:reportpick") == 0) {
		const char *val = (ix->option_count > 0 && ix->options[0].value) ? ix->options[0].value : ix->focused_value;
		int64_t id = val ? strtoll(val, NULL, 10) : 0;
		handle_links_report(st, brand, ix, id, reply);
		return 1;
	}
	return 0;
}

/* ---- /linkadmin handlers ---- */

static void build_panel_json(const fb_brand_cfg *brand, char *embeds_out, size_t ecap,
                             char *comps_out, size_t ccap) {
	int per = brand->links_per_month > 0 ? brand->links_per_month : 3;
	char title[128], desc[512];
	snprintf(title, sizeof(title), "%s Link Dispenser", brand->name);
	snprintf(desc, sizeof(desc),
	         "Press **Get a link** for a fresh %s link only you can see. You never get the same link twice.\n\n"
	         "**Links per month**\n%s: **%d**\n\nLinks reset on the 1st of each month (UTC).",
	         brand->name, brand->home ? "Free" : "Every verified member", per);
	char esc_title[256], esc_desc[1024];
	fb_json_escape(title, esc_title, sizeof(esc_title));
	fb_json_escape(desc, esc_desc, sizeof(esc_desc));
	snprintf(embeds_out, ecap, "[{\"title\":\"%s\",\"description\":\"%s\",\"color\":%d}]",
	         esc_title, esc_desc, FB_COLOR_BRAND);
	if (brand->home) {
		snprintf(comps_out, ccap,
		         "[{\"type\":1,\"components\":["
		         "{\"type\":2,\"style\":1,\"label\":\"Get a link\",\"custom_id\":\"links:get\"},"
		         "{\"type\":2,\"style\":2,\"label\":\"My links\",\"custom_id\":\"links:mine\"},"
		         "{\"type\":2,\"style\":3,\"label\":\"Get more links\",\"custom_id\":\"links:plans\"}"
		         "]}]");
	} else {
		snprintf(comps_out, ccap,
		         "[{\"type\":1,\"components\":["
		         "{\"type\":2,\"style\":1,\"label\":\"Get a link\",\"custom_id\":\"links:get\"},"
		         "{\"type\":2,\"style\":2,\"label\":\"My links\",\"custom_id\":\"links:mine\"}"
		         "]}]");
	}
}

int fb_linkadmin_on_command(fb_mod_state *st, const fb_interaction *ix, fb_reply *reply) {
	const fb_brand_cfg *brand = fb_find_brand_by_guild(st->host, ix->guild_id);
	if (!brand) {
		fb_reply_ephemeral(reply, k_not_here);
		return 1;
	}
	if (!ix->is_staff) {
		fb_reply_ephemeral(reply, "Manage Server permission is required for /linkadmin.");
		return 1;
	}
	const char *sub = ix->subcommand ? ix->subcommand : "";

	if (strcmp(sub, "panel") == 0) {
		char embeds[2048], comps[1024];
		build_panel_json(brand, embeds, sizeof(embeds), comps, sizeof(comps));
		if (st->host->discord_rest && ix->channel_id && ix->channel_id[0]) {
			char path[128], body[3584], resp_buf[256];
			snprintf(path, sizeof(path), "/channels/%s/messages", ix->channel_id);
			snprintf(body, sizeof(body), "{\"embeds\":%s,\"components\":%s}", embeds, comps);
			if (st->host->discord_rest(st->host->host_ud, "POST", path, body, resp_buf, sizeof(resp_buf)) == 0) {
				fb_reply_ephemeral(reply, "Link dispenser panel posted.");
				return 1;
			}
		}
		/* Fallback: return panel directly as non-ephemeral reply. */
		reply->ephemeral = 0;
		snprintf(reply->embeds_json, sizeof(reply->embeds_json), "%s", embeds);
		snprintf(reply->components_json, sizeof(reply->components_json), "%s", comps);
		return 1;
	}

	if (strcmp(sub, "add") == 0) {
		const char *raw_urls = fb_opt_str(ix, "urls");
		if (!raw_urls || !raw_urls[0]) {
			fb_reply_ephemeral(reply, "Nothing to add.");
			return 1;
		}
		char *accepted[256];
		size_t acc_cnt = 0;
		char routed_summary[1024] = { 0 };
		size_t rpos = 0;
		char refused_summary[1024] = { 0 };
		size_t fpos = 0;
		char invalid_summary[512] = { 0 };
		size_t ipos = 0;

		const char *p = raw_urls;
		while (*p) {
			while (*p && (isspace((unsigned char)*p) || *p == ',' || *p == ';')) p++;
			if (!*p) break;
			const char *ts = p;
			while (*p && !isspace((unsigned char)*p) && *p != ',' && *p != ';') p++;
			size_t tlen = (size_t)(p - ts);
			char tok[512];
			if (tlen >= sizeof(tok)) tlen = sizeof(tok) - 1;
			memcpy(tok, ts, tlen);
			tok[tlen] = '\0';

			char norm_url[512];
			if (fb_normalize_link_url(tok, norm_url, sizeof(norm_url)) != 0) {
				ipos += (size_t)snprintf(invalid_summary + ipos, sizeof(invalid_summary) - ipos,
				                         "%s%s", ipos ? ", " : "", tok);
				continue;
			}
			int dup = 0;
			for (size_t i = 0; i < acc_cnt; i++) {
				if (strcmp(accepted[i], norm_url) == 0) {
					dup = 1;
					break;
				}
			}
			if (dup || acc_cnt >= 256) continue;

			fb_link_route route;
			int rstatus = 0;
			if (fb_route_link_host(st->host, brand, norm_url, ix->user_id, &route, &rstatus) != 0) {
				continue;
			}
			if (rstatus == 3) {
				fpos += (size_t)snprintf(refused_summary + fpos, sizeof(refused_summary) - fpos,
				                         "%s%s (%s)", fpos ? ", " : "", norm_url,
				                         fb_brand_name_or_key(st->host, route.brand));
				continue;
			}
			if (rstatus == 1) {
				rpos += (size_t)snprintf(routed_summary + rpos, sizeof(routed_summary) - rpos,
				                         "%s%s -> %s", rpos ? ", " : "",
				                         route.domain, fb_site_name(route.site));
			}
			accepted[acc_cnt] = malloc(strlen(norm_url) + 1);
			if (accepted[acc_cnt]) {
				strcpy(accepted[acc_cnt], norm_url);
				acc_cnt++;
			}
		}

		size_t added = 0, restored = 0, existing = 0;
		if (acc_cnt > 0) {
			(void)fb_link_dispenser_add_many(st->host, brand, (const char *const *)accepted, acc_cnt,
			                                 ix->user_id, &added, &restored, &existing);
		}
		for (size_t i = 0; i < acc_cnt; i++) free(accepted[i]);

		reply->ephemeral = 1;
		size_t pos = 0;
		if (added > 0) pos += (size_t)snprintf(reply->content + pos, sizeof(reply->content) - pos,
		                                       "Added %zu to the %s pool.\n", added, brand->name);
		if (restored > 0) pos += (size_t)snprintf(reply->content + pos, sizeof(reply->content) - pos,
		                                          "Restored %zu retired link(s).\n", restored);
		if (existing > 0) pos += (size_t)snprintf(reply->content + pos, sizeof(reply->content) - pos,
		                                          "Already in the pool: %zu.\n", existing);
		if (rpos > 0) pos += (size_t)snprintf(reply->content + pos, sizeof(reply->content) - pos,
		                                      "Routed for %s (change with /domain add): %s\n",
		                                      brand->name, routed_summary);
		if (fpos > 0) pos += (size_t)snprintf(reply->content + pos, sizeof(reply->content) - pos,
		                                      "Refused, another server routes the domain: %s\n", refused_summary);
		if (ipos > 0) pos += (size_t)snprintf(reply->content + pos, sizeof(reply->content) - pos,
		                                      "Not a valid link: %s\n", invalid_summary);
		if (pos == 0) snprintf(reply->content, sizeof(reply->content), "Nothing to add.");
		if (strlen(reply->content) > 1990) reply->content[1990] = '\0';
		return 1;
	}

	if (strcmp(sub, "retire") == 0) {
		const char *raw_urls = fb_opt_str(ix, "url");
		if (!raw_urls || !raw_urls[0]) {
			fb_reply_ephemeral(reply, "Nothing to retire.");
			return 1;
		}
		char retired_buf[1024] = { 0 };
		size_t ret_cnt = 0, rpos = 0;
		char missing_buf[1024] = { 0 };
		size_t mis_cnt = 0, mpos = 0;
		char invalid_buf[512] = { 0 };
		size_t ipos = 0;
		char seen[256][256];
		size_t seen_cnt = 0;

		const char *p = raw_urls;
		while (*p) {
			while (*p && (isspace((unsigned char)*p) || *p == ',' || *p == ';')) p++;
			if (!*p) break;
			const char *ts = p;
			while (*p && !isspace((unsigned char)*p) && *p != ',' && *p != ';') p++;
			size_t tlen = (size_t)(p - ts);
			char tok[512];
			if (tlen >= sizeof(tok)) tlen = sizeof(tok) - 1;
			memcpy(tok, ts, tlen);
			tok[tlen] = '\0';

			char norm_url[256];
			if (fb_normalize_link_url(tok, norm_url, sizeof(norm_url)) != 0) {
				ipos += (size_t)snprintf(invalid_buf + ipos, sizeof(invalid_buf) - ipos,
				                         "%s%s", ipos ? ", " : "", tok);
				continue;
			}
			int dup = 0;
			for (size_t i = 0; i < seen_cnt; i++) {
				if (strcmp(seen[i], norm_url) == 0) {
					dup = 1;
					break;
				}
			}
			if (dup || seen_cnt >= 256) continue;
			snprintf(seen[seen_cnt++], sizeof(seen[0]), "%s", norm_url);

			int rc = fb_link_dispenser_retire_one(st->host, brand, norm_url);
			if (rc == 1) {
				ret_cnt++;
				rpos += (size_t)snprintf(retired_buf + rpos, sizeof(retired_buf) - rpos,
				                         "%s%s", rpos ? ", " : "", norm_url);
			} else if (rc == 0) {
				mis_cnt++;
				mpos += (size_t)snprintf(missing_buf + mpos, sizeof(missing_buf) - mpos,
				                         "%s%s", mpos ? ", " : "", norm_url);
			}
		}

		reply->ephemeral = 1;
		size_t pos = 0;
		if (ret_cnt == 1 && mis_cnt == 0 && ipos == 0) {
			snprintf(reply->content, sizeof(reply->content),
			         "Retired %s. It won't be handed out again.", retired_buf);
			return 1;
		}
		if (ret_cnt > 0) pos += (size_t)snprintf(reply->content + pos, sizeof(reply->content) - pos,
		                                         "Retired %zu from the %s pool: %s\n",
		                                         ret_cnt, brand->name, retired_buf);
		if (mis_cnt > 0) pos += (size_t)snprintf(reply->content + pos, sizeof(reply->content) - pos,
		                                         "Not active in pool (%zu): %s\n", mis_cnt, missing_buf);
		if (ipos > 0) pos += (size_t)snprintf(reply->content + pos, sizeof(reply->content) - pos,
		                                      "Not a valid link: %s\n", invalid_buf);
		if (pos == 0) snprintf(reply->content, sizeof(reply->content), "Nothing to retire.");
		if (strlen(reply->content) > 1990) reply->content[1990] = '\0';
		return 1;
	}

	if (strcmp(sub, "list") == 0) {
		char month_start[40];
		utc_month_window(st->host, month_start, sizeof(month_start), NULL);
		const char *p[2] = { brand->key, month_start };
		hw_app_pg_result res;
		int rc = pg_exec(st->host,
		                 "SELECT l.url, (l.retired_at IS NOT NULL)::int AS retired, "
		                 "(SELECT COUNT(*)::int FROM link_dispenser_grant g WHERE g.link_id = l.id AND g.granted_at >= $2::timestamptz) AS month_cnt, "
		                 "(SELECT COUNT(*)::int FROM link_dispenser_grant g WHERE g.link_id = l.id) AS total_cnt, "
		                 "(SELECT COUNT(DISTINCT COALESCE('u' || r.user_id::text, 'd' || r.discord_id))::int FROM link_dispenser_report r WHERE r.link_id = l.id AND r.reported_at > NOW() - INTERVAL '30 days') AS reports "
		                 "FROM link_dispenser_link l WHERE l.brand = $1 ORDER BY l.retired_at NULLS FIRST, month_cnt DESC, l.url",
		                 2, p, &res);
		if (rc != 0) {
			fb_pg_result_free(&res);
			fb_reply_ephemeral(reply, "Database error listing link pool.");
			return 1;
		}
		size_t active_cnt = 0, retired_cnt = 0;
		char body[3200] = { 0 };
		size_t bpos = 0;
		for (size_t i = 0; i < res.row_count; i++) {
			if (res.rows[i].col_count < 5) continue;
			int retired = res.rows[i].cols[1] ? atoi(res.rows[i].cols[1]) : 0;
			if (retired) {
				retired_cnt++;
				continue;
			}
			active_cnt++;
			const char *url = res.rows[i].cols[0] ? res.rows[i].cols[0] : "";
			int mc = res.rows[i].cols[2] ? atoi(res.rows[i].cols[2]) : 0;
			int tc = res.rows[i].cols[3] ? atoi(res.rows[i].cols[3]) : 0;
			int rp = res.rows[i].cols[4] ? atoi(res.rows[i].cols[4]) : 0;
			if (bpos + 256 < sizeof(body)) {
				if (rp > 0) {
					bpos += (size_t)snprintf(body + bpos, sizeof(body) - bpos,
					                         "- %s: %d this month, %d total, %d blocked report%s\n",
					                         url, mc, tc, rp, rp == 1 ? "" : "s");
				} else {
					bpos += (size_t)snprintf(body + bpos, sizeof(body) - bpos,
					                         "- %s: %d this month, %d total\n", url, mc, tc);
				}
			}
		}
		fb_pg_result_free(&res);
		if (active_cnt == 0) {
			snprintf(body, sizeof(body), "The pool is empty. Add links with /linkadmin add.");
		}

		char title[160];
		if (retired_cnt > 0) {
			snprintf(title, sizeof(title), "%s link pool: %zu active, %zu retired",
			         brand->name, active_cnt, retired_cnt);
		} else {
			snprintf(title, sizeof(title), "%s link pool: %zu active", brand->name, active_cnt);
		}
		char esc_title[320], esc_body[3600];
		fb_json_escape(title, esc_title, sizeof(esc_title));
		fb_json_escape(body, esc_body, sizeof(esc_body));
		reply->ephemeral = 1;
		snprintf(reply->embeds_json, sizeof(reply->embeds_json),
		         "[{\"title\":\"%s\",\"description\":\"%s\",\"color\":%d}]",
		         esc_title, esc_body, FB_COLOR_BRAND);
		return 1;
	}

	if (strcmp(sub, "credit") == 0 || strcmp(sub, "reset") == 0) {
		const char *member_id = fb_opt_str(ix, "member");
		if (!member_id || !member_id[0]) {
			fb_reply_ephemeral(reply, "Pick a member.");
			return 1;
		}
		const char *reason = fb_opt_str(ix, "reason");
		int is_reset = (strcmp(sub, "reset") == 0);
		int amount = is_reset ? 0 : (int)fb_opt_int(ix, "amount", 0);
		if (!is_reset && (amount < 1 || amount > FB_MAX_CREDIT)) {
			reply->ephemeral = 1;
			snprintf(reply->content, sizeof(reply->content), "Amount must be between 1 and %d.", FB_MAX_CREDIT);
			return 1;
		}

		char month_start[40];
		int64_t reset_unix = 0;
		utc_month_window(st->host, month_start, sizeof(month_start), &reset_unix);

		int used = 0, credit = 0, limit = 0, left = 0;
		if (query_quota(st->host, brand, member_id, month_start, &used, &credit, &limit, &left) != 0) {
			fb_reply_ephemeral(reply, "Database error checking member allowance.");
			return 1;
		}
		int base = brand->links_per_month > 0 ? brand->links_per_month : 3;
		int to_credit = is_reset ? (base - (limit - used)) : amount;
		if (to_credit < 0) to_credit = 0;

		if (to_credit == 0) {
			reply->ephemeral = 1;
			snprintf(reply->content, sizeof(reply->content),
			         "Nothing to reset: <@%s> has %d of %d %s links left this month (%d drawn).",
			         member_id, left, limit, brand->name, used);
			return 1;
		}

		char amt_str[16];
		snprintf(amt_str, sizeof(amt_str), "%d", to_credit);
		const char *ip[6] = { brand->key, member_id, month_start, amt_str, ix->user_id,
		                      (reason && reason[0]) ? reason : NULL };
		hw_app_pg_result ires;
		int rc = pg_exec(st->host,
		                 "WITH _lock AS (SELECT pg_advisory_xact_lock(hashtext('link-dispenser:' || $1 || ':d:' || $2))) "
		                 "INSERT INTO link_dispenser_credit (brand, discord_id, user_id, month_start, amount, granted_by, reason) "
		                 "VALUES ($1, $2, NULL, $3::timestamptz, $4::int, $5, $6)",
		                 6, ip, &ires);
		fb_pg_result_free(&ires);
		if (rc != 0) {
			fb_reply_ephemeral(reply, "Database error applying link credit.");
			return 1;
		}

		int new_limit = limit + to_credit;
		int new_left = new_limit - used;
		if (new_left < 0) new_left = 0;

		char what[160];
		if (is_reset) snprintf(what, sizeof(what), "Reset <@%s>'s allowance (+%d)", member_id, to_credit);
		else snprintf(what, sizeof(what), "Credited <@%s> %d extra link%s", member_id, to_credit, to_credit == 1 ? "" : "s");

		fb_send_webhook_fmt(st->host, brand,
		                    "Link dispenser (%s): %s for this month, by <@%s>%s%s. %d of %d left.",
		                    brand->name, what, ix->user_id,
		                    (reason && reason[0]) ? ": " : "",
		                    (reason && reason[0]) ? reason : "",
		                    new_left, new_limit);

		reply->ephemeral = 1;
		snprintf(reply->content, sizeof(reply->content),
		         "%s. <@%s> has %d of %d %s links left this month (%d drawn). Credits lapse <t:%lld:D>.",
		         what, member_id, new_left, new_limit, brand->name, used, (long long)reset_unix);
		return 1;
	}

	fb_reply_ephemeral(reply, "Unknown /linkadmin subcommand.");
	return 1;
}

int fb_linkadmin_on_autocomplete(fb_mod_state *st, const fb_interaction *ix, fb_reply *reply) {
	reply->is_autocomplete = 1;
	const fb_brand_cfg *brand = fb_find_brand_by_guild(st->host, ix->guild_id);
	if (!brand || !ix->is_staff) {
		snprintf(reply->choices_json, sizeof(reply->choices_json), "[]");
		return 1;
	}
	const char *focused = ix->focused_value ? ix->focused_value : "";
	char pat[160];
	snprintf(pat, sizeof(pat), "%%%s%%", focused);
	const char *p[2] = { brand->key, pat };
	hw_app_pg_result res;
	if (pg_exec(st->host,
	            "SELECT url FROM link_dispenser_link "
	            "WHERE brand = $1 AND retired_at IS NULL AND url ILIKE $2 ORDER BY url LIMIT 25",
	            2, p, &res) != 0) {
		fb_pg_result_free(&res);
		snprintf(reply->choices_json, sizeof(reply->choices_json), "[]");
		return 1;
	}

	size_t pos = 0;
	pos += (size_t)snprintf(reply->choices_json + pos, sizeof(reply->choices_json) - pos, "[");
	for (size_t i = 0; i < res.row_count; i++) {
		if (!res.rows[i].cols[0]) continue;
		char esc[256];
		fb_json_escape(res.rows[i].cols[0], esc, sizeof(esc));
		if (strlen(esc) > 95) esc[95] = '\0';
		pos += (size_t)snprintf(reply->choices_json + pos, sizeof(reply->choices_json) - pos,
		                        "%s{\"name\":\"%s\",\"value\":\"%s\"}", i ? "," : "", esc, esc);
	}
	snprintf(reply->choices_json + pos, sizeof(reply->choices_json) - pos, "]");
	fb_pg_result_free(&res);
	return 1;
}

int fb_links_on_http(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	if (!st || !req || !resp || !req->path) return 0;
	if (strcmp(req->path, "/api/links/pool") != 0) return 0;
	if (req->method && strcasecmp(req->method, "GET") != 0) {
		fb_http_set_json(resp, 405, "{\"error\":\"Method not allowed\"}");
		return 1;
	}

	hw_app_pg_result res;
	if (pg_exec(st->host,
	            "SELECT url FROM ("
	            "  SELECT url, 0 AS prio, id AS sort_key"
	            "  FROM link_dispenser_link"
	            "  WHERE brand = 'fracital' AND retired_at IS NULL"
	            "  UNION ALL"
	            "  SELECT 'https://' || domain AS url, 1 AS prio, 0 AS sort_key"
	            "  FROM link_route"
	            "  WHERE site = 'fracital' AND (owner_id IS NULL OR owner_id = '')"
	            "    AND domain NOT IN ('fracit.al', 'fracital.xyz')"
	            ") t "
	            "GROUP BY url "
	            "ORDER BY MIN(prio), MAX(sort_key) DESC, url "
	            "LIMIT 50",
	            0, NULL, &res) != 0) {
		fb_pg_result_free(&res);
		fb_http_set_json(resp, 200, "{\"urls\":[]}");
		return 1;
	}

	char json[32768];
	size_t pos = (size_t)snprintf(json, sizeof(json), "{\"urls\":[");
	size_t written = 0;
	for (size_t i = 0; i < res.row_count && pos + 600 < sizeof(json); i++) {
		if (res.rows[i].col_count < 1 || !res.rows[i].cols[0] || !res.rows[i].cols[0][0]) continue;
		char esc[560];
		fb_json_escape(res.rows[i].cols[0], esc, sizeof(esc));
		pos += (size_t)snprintf(json + pos, sizeof(json) - pos, "%s\"%s\"", written ? "," : "", esc);
		written++;
	}
	snprintf(json + pos, sizeof(json) - pos, "]}");
	fb_pg_result_free(&res);
	fb_http_set_json(resp, 200, json);
	return 1;
}

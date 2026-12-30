/*
 * fracital_music_stream.c - C11 implementation of YouTube Innertube search,
 * candidate scoring, VISIONOS audio stream resolution, multi-candidate failover,
 * bounded Range streaming, HMR-safe LRU disk cache, and video/plays routes:
 *   - GET /api/music/health
 *   - GET / HEAD /api/music/playback/<id>
 *   - GET /api/music/plays
 *   - GET /api/music/music-video
 *   - GET /api/music/artist-videos
 */
#define _POSIX_C_SOURCE 200809L

#include "fracital_music_internal.h"

#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define VISIONOS_UA \
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 " \
	"(KHTML, like Gecko) Version/26.0 Safari/605.1.15"
#define VISIONOS_CLIENT_NAME    "VISIONOS"
#define VISIONOS_CLIENT_ID      "101"
#define VISIONOS_CLIENT_VERSION "1.02"

#define CAND_CACHE_SLOTS   256
#define STREAM_CACHE_SLOTS 256
#define FAILED_CACHE_SLOTS 256
#define DISK_MAX_ENTRIES   1024
#define INFO_ST_SLOTS      128

#define STREAM_TTL_SEC     (15LL * 60LL)
#define VISITOR_TTL_SEC    (25LL * 60LL)
#define FAILED_TTL_SEC     (5LL * 60LL)
#define BOT_COOLDOWN_SEC   90LL
#define CAND_TTL_SEC       (60LL * 60LL)
#define STAT_TTL_SEC       (6LL * 60LL * 60LL)
#define STAT_MISS_TTL_SEC  (30LL * 60LL)

#define CHUNK_BYTES        (1024U * 1024U)
#define DISK_RANGE_WINDOW  (2U * 1024U * 1024U)
#define MAX_AUDIO_RESP     (16U * 1024U * 1024U)
#define MAX_DISK_FILE      (35U * 1024U * 1024U)
#define DEFAULT_DISK_MB    512
#define BG_DOWNLOAD_MAX    4
#define YT_DLP_MAX_CONC    4
#define YT_DLP_TIMEOUT_MS  25000
#define YT_DLP_STDOUT_MAX  (8U * 1024U * 1024U)

#define STREAM_SRC_INNERTUBE  0
#define STREAM_SRC_YTDLP      1
#define STREAM_SRC_SOUNDCLOUD 2

/* ---- Shutdown coordination & HMR safety ---- */

static pthread_mutex_t g_bg_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_bg_cond = PTHREAD_COND_INITIALIZER;
static int g_shutting_down = 0;
static int g_bg_active = 0;

int fb_music_is_shutting_down(void) {
	int s;
	pthread_mutex_lock(&g_bg_mu);
	s = g_shutting_down;
	pthread_mutex_unlock(&g_bg_mu);
	return s;
}

/* ---- Caches & diagnostics ---- */

typedef struct yt_cand_slot {
	int active;
	char key[256];
	char ids[5][16];
	size_t count;
	int64_t at_sec;
} yt_cand_slot;

typedef struct yt_stream_slot {
	int active;
	char video_id[16];
	char url[2048];
	char user_agent[256];
	char content_type[64];
	char ext[12];
	int source;
	int64_t content_length;
	int64_t at_sec;
} yt_stream_slot;

typedef struct yt_failed_slot {
	int active;
	char video_id[16];
	int64_t at_sec;
} yt_failed_slot;

typedef struct st_json_slot {
	int active;
	char key[256];
	char *json;
	int64_t at_sec;
	int64_t ttl_sec;
} st_json_slot;

typedef struct disk_entry {
	char key[84];
	char file_path[768];
	char ext[12];
	int64_t size;
	int64_t mtime;
} disk_entry;

static pthread_mutex_t g_st_mu = PTHREAD_MUTEX_INITIALIZER;
static yt_cand_slot g_cand_cache[CAND_CACHE_SLOTS];
static yt_stream_slot g_stream_cache[STREAM_CACHE_SLOTS];
static yt_failed_slot g_failed_cache[FAILED_CACHE_SLOTS];
static st_json_slot g_mv_cache[INFO_ST_SLOTS];
static st_json_slot g_av_cache[INFO_ST_SLOTS];
static st_json_slot g_plays_cache[INFO_ST_SLOTS];

static char g_visitor_data[1024];
static int64_t g_visitor_at = 0;

static int64_t g_cnt_disk_hits = 0;
static int64_t g_cnt_innertube_hits = 0;
static int64_t g_cnt_ytdlp_hits = 0;
static int64_t g_cnt_soundcloud_hits = 0;
static int64_t g_cnt_failovers = 0;
static int64_t g_youtube_blocked_until = 0;
static char g_last_error[168] = { 0 };

static fb_music_ytdlp_fn g_ytdlp_override = NULL;
static pthread_mutex_t g_ytdlp_mu = PTHREAD_MUTEX_INITIALIZER;
static int g_ytdlp_running = 0;

void fb_music_set_ytdlp_runner(fb_music_ytdlp_fn fn) {
	g_ytdlp_override = fn;
}

static void record_music_error(const char *detail) {
	if (!detail || !detail[0]) return;
	pthread_mutex_lock(&g_st_mu);
	snprintf(g_last_error, sizeof(g_last_error), "%.160s", detail);
	pthread_mutex_unlock(&g_st_mu);
}

/* Disk cache state (guarded by g_disk_mu) */
static pthread_mutex_t g_disk_mu = PTHREAD_MUTEX_INITIALIZER;
static int g_disk_ready = 0;
static int g_disk_disabled = 0;
static char g_disk_dir[384];
static int64_t g_disk_max_bytes = (int64_t)DEFAULT_DISK_MB * 1024LL * 1024LL;
static int64_t g_disk_total_bytes = 0;
static disk_entry g_disk_entries[DISK_MAX_ENTRIES];
static size_t g_disk_count = 0;
static char g_inflight_keys[BG_DOWNLOAD_MAX][84];
static size_t g_inflight_count = 0;

static int64_t now_sec(void) {
	return (int64_t)time(NULL);
}

/* ---- YouTube Video model & Innertube Search ---- */

typedef struct yt_video {
	char id[16];
	char title[256];
	char author[128];
	char desc[512];
	char ago[64];
	char thumb[512];
	int seconds;
	int64_t views;
} yt_video;

static int is_valid_video_id(const char *s) {
	if (!s) return 0;
	size_t n = strlen(s);
	if (n != 11) return 0;
	for (size_t i = 0; i < 11; i++) {
		unsigned char c = (unsigned char)s[i];
		if (!isalnum(c) && c != '_' && c != '-') return 0;
	}
	return 1;
}

/* Catalog / Last.fm IDs: all digits OR "lfm-<hex>" (checked BEFORE 11-char YouTube IDs). */
static int is_catalog_id(const char *s) {
	if (!s || !s[0]) return 0;
	if (strncmp(s, "lfm-", 4) == 0 && s[4] != '\0') {
		for (const char *p = s + 4; *p; p++) {
			if (!isxdigit((unsigned char)*p)) return 0;
		}
		return 1;
	}
	if (strncmp(s, "dz-", 3) == 0 && s[3] != '\0') {
		for (const char *p = s + 3; *p; p++) {
			if (!isdigit((unsigned char)*p)) return 0;
		}
		return 1;
	}
	for (const char *p = s; *p; p++) {
		if (!isdigit((unsigned char)*p)) return 0;
	}
	return 1;
}

static int is_playable_audio_ct(const char *ct) {
	if (!ct || !ct[0]) return 1;
	while (*ct == ' ' || *ct == '\t') ct++;
	if (!*ct) return 1;
	if (strncasecmp(ct, "audio/", 6) == 0) return 1;
	if (strncasecmp(ct, "video/mp4", 9) == 0) return 1;
	if (strncasecmp(ct, "video/webm", 10) == 0) return 1;
	if (strncasecmp(ct, "application/octet-stream", 24) == 0) return 1;
	return 0;
}

static void join_runs_text(const mj_val *obj, char *out, size_t cap) {
	if (!out || cap == 0) return;
	out[0] = '\0';
	if (!obj) return;
	const char *simple = mj_str(mj_obj_get(obj, "simpleText"), NULL);
	if (simple && simple[0]) {
		snprintf(out, cap, "%s", simple);
		return;
	}
	const mj_val *runs = mj_obj_get(obj, "runs");
	size_t n = mj_arr_len(runs);
	size_t pos = 0;
	for (size_t i = 0; i < n && pos + 1 < cap; i++) {
		const char *t = mj_str(mj_obj_get(mj_arr_get(runs, i), "text"), "");
		size_t tl = strlen(t);
		if (tl > cap - 1 - pos) tl = cap - 1 - pos;
		if (tl > 0) {
			memcpy(out + pos, t, tl);
			pos += tl;
		}
	}
	out[pos] = '\0';
}

static int parse_duration_text(const char *s) {
	if (!s || !s[0]) return 0;
	int parts[3] = { 0, 0, 0 };
	int np = 0;
	const char *p = s;
	while (*p && np < 3) {
		if (isdigit((unsigned char)*p)) {
			parts[np++] = (int)strtol(p, (char **)&p, 10);
			if (*p == ':') p++;
		} else {
			p++;
		}
	}
	if (np == 2) return parts[0] * 60 + parts[1];
	if (np == 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
	return np == 1 ? parts[0] : 0;
}

static int64_t parse_views_text(const char *s) {
	if (!s || !s[0]) return 0;
	int64_t v = 0;
	int any = 0;
	for (const char *p = s; *p; p++) {
		if (isdigit((unsigned char)*p)) {
			v = v * 10 + (*p - '0');
			any = 1;
		} else if (*p == 'K' || *p == 'k') {
			return any ? v * 1000LL : 0;
		} else if (*p == 'M' || *p == 'm') {
			return any ? v * 1000000LL : 0;
		} else if (any && *p != ',') {
			break;
		}
	}
	return v;
}

static void walk_video_renderers(const mj_val *v, yt_video *out, size_t *count, size_t max_out) {
	if (!v || *count >= max_out) return;
	if (v->kind == MJ_ARR) {
		for (size_t i = 0; i < v->u.arr.len && *count < max_out; i++) {
			walk_video_renderers(v->u.arr.items[i], out, count, max_out);
		}
		return;
	}
	if (v->kind == MJ_OBJ) {
		const mj_val *vr = mj_obj_get(v, "videoRenderer");
		if (vr && vr->kind == MJ_OBJ) {
			const char *vid = mj_str(mj_obj_get(vr, "videoId"), "");
			if (is_valid_video_id(vid)) {
				yt_video *yv = &out[*count];
				memset(yv, 0, sizeof(*yv));
				snprintf(yv->id, sizeof(yv->id), "%s", vid);
				join_runs_text(mj_obj_get(vr, "title"), yv->title, sizeof(yv->title));
				const mj_val *owner = mj_obj_get(vr, "ownerText");
				if (!owner) owner = mj_obj_get(vr, "longBylineText");
				join_runs_text(owner, yv->author, sizeof(yv->author));
				char dur_s[32] = { 0 };
				join_runs_text(mj_obj_get(vr, "lengthText"), dur_s, sizeof(dur_s));
				yv->seconds = parse_duration_text(dur_s);
				char views_s[64] = { 0 };
				join_runs_text(mj_obj_get(vr, "viewCountText"), views_s, sizeof(views_s));
				yv->views = parse_views_text(views_s);
				join_runs_text(mj_obj_get(vr, "publishedTimeText"), yv->ago, sizeof(yv->ago));
				const mj_val *snips = mj_obj_get(vr, "detailedMetadataSnippets");
				if (mj_arr_len(snips) > 0) {
					join_runs_text(mj_obj_get(mj_arr_get(snips, 0), "snippetText"),
					               yv->desc, sizeof(yv->desc));
				}
				const mj_val *thumbs = mj_obj_get(mj_obj_get(vr, "thumbnail"), "thumbnails");
				size_t tn = mj_arr_len(thumbs);
				if (tn > 0) {
					snprintf(yv->thumb, sizeof(yv->thumb), "%s",
					         mj_str(mj_obj_get(mj_arr_get(thumbs, tn - 1), "url"), ""));
				}
				if (!yv->thumb[0]) {
					snprintf(yv->thumb, sizeof(yv->thumb),
					         "https://i.ytimg.com/vi/%s/hqdefault.jpg", vid);
				}
				(*count)++;
			}
			return;
		}
		for (size_t i = 0; i < v->u.obj.len && *count < max_out; i++) {
			walk_video_renderers(v->u.obj.entries[i].val, out, count, max_out);
		}
	}
}

static size_t yt_innertube_search(const char *query, yt_video *out, size_t max_out) {
	if (!query || !query[0] || max_out == 0) return 0;
	m_sb body;
	m_sb_init(&body, 256);
	m_sb_append(&body, "{\"query\":");
	m_sb_append_json_str(&body, query);
	m_sb_append(&body,
	            ",\"context\":{\"client\":{\"clientName\":\"WEB\","
	            "\"clientVersion\":\"2.20250101.00.00\",\"hl\":\"en\",\"gl\":\"US\"}}}");
	if (body.oom) {
		m_sb_free(&body);
		return 0;
	}
	const char *hdrs[2] = { "Content-Type: application/json", "User-Agent: Mozilla/5.0" };
	fb_music_http_resp hr;
	int rc = fb_music_http_request("POST",
	                               "https://www.youtube.com/youtubei/v1/search?prettyPrint=false",
	                               hdrs, 2, body.data, body.len, 2U * 1024U * 1024U, 10, &hr);
	m_sb_free(&body);
	if (rc != 0 || hr.status < 200 || hr.status >= 300 || !hr.body) {
		fb_music_http_resp_free(&hr);
		return 0;
	}
	mj_val *root = mj_parse((const char *)hr.body, hr.body_len);
	fb_music_http_resp_free(&hr);
	if (!root) return 0;

	size_t found = 0;
	walk_video_renderers(root, out, &found, max_out);
	mj_free(root);
	return found;
}

/* ---- Scoring (port of src/server/youtube-match.ts) ---- */

static int has_phrase_list(const char *s, const char *const *list, size_t n) {
	if (!s || !s[0]) return 0;
	for (size_t i = 0; i < n; i++) {
		if (fb_music_contains_word_ci(s, list[i])) return 1;
	}
	return 0;
}

static size_t split_norm_words(const char *s, char out[][48], size_t max_w, int drop_feat) {
	char norm[512];
	fb_music_norm_ascii(s, norm, sizeof(norm), 1);
	size_t n = 0;
	const char *p = norm;
	while (*p && n < max_w) {
		while (*p == ' ') p++;
		if (!*p) break;
		const char *sp = strchr(p, ' ');
		size_t l = sp ? (size_t)(sp - p) : strlen(p);
		if (l > 0) {
			char w[48];
			size_t cp = l < 47 ? l : 47;
			memcpy(w, p, cp);
			w[cp] = '\0';
			if (!(drop_feat && (strcmp(w, "feat") == 0 || strcmp(w, "ft") == 0 ||
			                    strcmp(w, "with") == 0 || strcmp(w, "featuring") == 0))) {
				snprintf(out[n++], 48, "%s", w);
			}
		}
		if (!sp) break;
		p = sp + 1;
	}
	return n;
}

static int word_in_set(const char *w, char set[][48], size_t n) {
	for (size_t i = 0; i < n; i++) {
		if (strcmp(w, set[i]) == 0) return 1;
	}
	return 0;
}

static size_t split_artist_credits(const char *artist, char norm_parts[][128], size_t max_p) {
	if (!artist || !artist[0]) return 0;
	char copy[256];
	snprintf(copy, sizeof(copy), "%s", artist);
	size_t n = 0;
	char *p = copy;
	while (*p && n < max_p) {
		char *best = NULL;
		size_t sep_len = 0;
		const char *seps[7] = { ",", "&", " feat. ", " feat ", " ft. ", " ft ", " x " };
		for (size_t i = 0; i < 7; i++) {
			char *f = (seps[i][0] == ',' || seps[i][0] == '&') ? strstr(p, seps[i]) : NULL;
			if (!f && i >= 2) {
				/* Case-insensitive substring search */
				size_t sl = strlen(seps[i]);
				for (char *q = p; *q; q++) {
					if (strncasecmp(q, seps[i], sl) == 0) {
						f = q;
						break;
					}
				}
			}
			if (f && (!best || f < best)) {
				best = f;
				sep_len = strlen(seps[i]);
			}
		}
		if (best) *best = '\0';
		char nw[128];
		fb_music_norm_ascii(p, nw, sizeof(nw), 1);
		if (strlen(nw) > 1) snprintf(norm_parts[n++], 128, "%s", nw);
		if (!best) break;
		p = best + sep_len;
	}
	return n;
}

static double score_video_match(const yt_video *v, const char *title_in,
                                const char *artist_in, int explicit_flag, int duration_sec) {
	static const char *const k_clean[] = {
		"clean", "radio edit", "radio version", "censored", "edited",
		"kidz bop", "family friendly", "no swearing"
	};
	static const char *const k_off[] = {
		"live", "remix", "sped up", "slowed", "reverb", "nightcore", "8d",
		"instrumental", "acapella", "a cappella", "karaoke", "cover",
		"reaction", "loop", "1 hour", "extended", "mashup", "bass boosted",
		"chopped", "screwed", "snippet", "teaser", "fan made"
	};
	static const char *const k_art_desc[] = { "provided to youtube by", "auto generated by youtube" };
	static const char *const k_vlabel[] = {
		"official video", "official music video", "official hd music video",
		"official 4k music video", "music video", "official mv", "video oficial"
	};
	static const char *const k_vdesc[] = { "official video", "official music video", "music video", "directed by", "director" };
	static const char *const k_notvid[] = { "official audio", "audio", "lyric", "lyrics", "lyric video", "visualizer", "visualiser", "full album", "static" };

	char title[256], author[128], song[256], desc[512];
	fb_music_norm_ascii(v->title, title, sizeof(title), 1);
	fb_music_norm_ascii(v->author, author, sizeof(author), 1);
	fb_music_norm_ascii(title_in, song, sizeof(song), 1);
	fb_music_norm_ascii(v->desc, desc, sizeof(desc), 1);

	char ac[8][128];
	size_t ac_n = split_artist_credits(artist_in, ac, 8);

	char twords[32][48], swords[24][48];
	size_t tn = split_norm_words(v->title, twords, 32, 0);
	size_t sn = split_norm_words(title_in, swords, 24, 1);

	size_t hits = 0;
	for (size_t i = 0; i < sn; i++) {
		if (word_in_set(swords[i], twords, tn)) hits++;
	}
	double hit = (double)hits / (double)(sn > 0 ? sn : 1);
	double s = hit * 40.0;
	if (hit < 0.5) s -= 60.0;

	/* Author / official check */
	char author_c[128];
	fb_music_norm_ascii(author, author_c, sizeof(author_c), 0);
	int official = 0, mentions = 0;
	for (size_t i = 0; i < ac_n; i++) {
		char a_c[128], a_topic[140], a_vevo[140];
		fb_music_norm_ascii(ac[i], a_c, sizeof(a_c), 0);
		snprintf(a_topic, sizeof(a_topic), "%.127s topic", ac[i]);
		snprintf(a_vevo, sizeof(a_vevo), "%.127svevo", a_c);
		if (strcmp(author, ac[i]) == 0 || strcmp(author, a_topic) == 0 || strcmp(author_c, a_vevo) == 0) {
			official = 1;
		}
		if (a_c[0] && strstr(author_c, a_c) != NULL) mentions = 1;
		if (fb_music_contains_word_ci(title, ac[i])) s += 5.0;
	}
	if (official) s += 40.0;
	else if (mentions) s += 12.0;
	else if (strstr(author, "vevo") != NULL) s += 20.0;

	/* Exact song title bonus */
	if (strcmp(title, song) == 0) s += 25.0;

	size_t n_clean = sizeof(k_clean) / sizeof(k_clean[0]);
	size_t n_off = sizeof(k_off) / sizeof(k_off[0]);
	if (has_phrase_list(title, k_clean, n_clean) && !has_phrase_list(song, k_clean, n_clean)) {
		s -= explicit_flag ? 80.0 : 5.0;
	}
	if (explicit_flag && (fb_music_contains_word_ci(title, "explicit") ||
	                      fb_music_contains_word_ci(title, "dirty") ||
	                      fb_music_contains_word_ci(title, "uncensored"))) {
		s += 8.0;
	}
	if (explicit_flag && (fb_music_contains_word_ci(title, "lyric") ||
	                      fb_music_contains_word_ci(title, "lyrics"))) {
		s -= 10.0;
	}
	if (has_phrase_list(title, k_off, n_off) && !has_phrase_list(song, k_off, n_off)) {
		s -= 40.0;
	}

	size_t al = strlen(author);
	int ends_topic = (al >= 6 && strcmp(author + al - 6, " topic") == 0);
	int art_track = ends_topic || has_phrase_list(desc, k_art_desc, sizeof(k_art_desc) / sizeof(k_art_desc[0]));
	if (art_track) s += official ? 15.0 : 5.0;
	if (fb_music_contains_word_ci(title, "official audio") || fb_music_contains_word_ci(title, "audio")) s += 6.0;

	int not_video = art_track ||
	                (has_phrase_list(title, k_notvid, sizeof(k_notvid) / sizeof(k_notvid[0])) &&
	                 !has_phrase_list(song, k_notvid, sizeof(k_notvid) / sizeof(k_notvid[0])));
	int is_mv = !not_video &&
	            (has_phrase_list(title, k_vlabel, sizeof(k_vlabel) / sizeof(k_vlabel[0])) ||
	             has_phrase_list(desc, k_vdesc, sizeof(k_vdesc) / sizeof(k_vdesc[0])));
	if (is_mv) s -= 15.0;

	if (duration_sec > 0 && v->seconds > 0) {
		int off = abs(v->seconds - duration_sec);
		s += (off <= 3) ? 15.0 : (off <= 10 ? 8.0 : (off <= 30 ? 0.0 : (off <= 90 ? -25.0 : -45.0)));
	}
	return s;
}

typedef struct yt_scored {
	yt_video v;
	double s;
} yt_scored;

static int cmp_yt_scored(const void *a, const void *b) {
	const yt_scored *xa = a;
	const yt_scored *xb = b;
	if (xb->s > xa->s) return 1;
	if (xb->s < xa->s) return -1;
	if (xb->v.views > xa->v.views) return 1;
	if (xb->v.views < xa->v.views) return -1;
	return 0;
}

static size_t find_youtube_matches(const char *title, const char *artist,
                                   int explicit_flag, int duration_sec,
                                   char ids_out[5][16]) {
	char key[256];
	snprintf(key, sizeof(key), "%s|%s|%d|%d", artist ? artist : "", title ? title : "",
	         explicit_flag ? 1 : 0, duration_sec);
	for (char *p = key; *p; p++) *p = (char)tolower((unsigned char)*p);

	int64_t now = now_sec();
	pthread_mutex_lock(&g_st_mu);
	for (size_t i = 0; i < CAND_CACHE_SLOTS; i++) {
		if (g_cand_cache[i].active && strcmp(g_cand_cache[i].key, key) == 0 &&
		    now - g_cand_cache[i].at_sec < CAND_TTL_SEC) {
			size_t c = g_cand_cache[i].count;
			for (size_t k = 0; k < c; k++) snprintf(ids_out[k], 16, "%s", g_cand_cache[i].ids[k]);
			pthread_mutex_unlock(&g_st_mu);
			return c;
		}
	}
	pthread_mutex_unlock(&g_st_mu);

	yt_video all[45];
	size_t total = 0;

	m_sb q;
	m_sb_init(&q, 256);
	m_sb_appendf(&q, "%s %s official audio", artist ? artist : "", title ? title : "");
	size_t n1 = yt_innertube_search(q.data, all, 15);
	total += n1;
	m_sb_free(&q);

	m_sb_init(&q, 256);
	m_sb_appendf(&q, "\"%s\" %s \"Provided to YouTube\"", title ? title : "", artist ? artist : "");
	total += yt_innertube_search(q.data, all + total, 15);
	m_sb_free(&q);

	if (explicit_flag) {
		m_sb_init(&q, 256);
		m_sb_appendf(&q, "%s %s explicit", artist ? artist : "", title ? title : "");
		total += yt_innertube_search(q.data, all + total, 15);
		m_sb_free(&q);
	}

	if (total == 0) return 0;

	yt_scored scored[45];
	size_t sn = 0;
	for (size_t i = 0; i < total; i++) {
		int dup = 0;
		for (size_t j = 0; j < sn; j++) {
			if (strcmp(scored[j].v.id, all[i].id) == 0) {
				dup = 1;
				break;
			}
		}
		if (dup) continue;
		scored[sn].v = all[i];
		scored[sn].s = score_video_match(&all[i], title, artist, explicit_flag, duration_sec);
		sn++;
	}
	if (sn > 1) qsort(scored, sn, sizeof(yt_scored), cmp_yt_scored);

	size_t out_n = 0;
	if (sn > 0 && scored[0].s <= -20.0 && n1 > 0) {
		snprintf(ids_out[out_n++], 16, "%s", all[0].id);
	}
	for (size_t i = 0; i < sn && out_n < 5; i++) {
		int dup = 0;
		for (size_t k = 0; k < out_n; k++) {
			if (strcmp(ids_out[k], scored[i].v.id) == 0) {
				dup = 1;
				break;
			}
		}
		if (!dup) snprintf(ids_out[out_n++], 16, "%.15s", scored[i].v.id);
	}

	pthread_mutex_lock(&g_st_mu);
	size_t slot = 0;
	int64_t oldest = INT64_MAX;
	for (size_t i = 0; i < CAND_CACHE_SLOTS; i++) {
		if (!g_cand_cache[i].active || strcmp(g_cand_cache[i].key, key) == 0) {
			slot = i;
			break;
		}
		if (g_cand_cache[i].at_sec < oldest) {
			oldest = g_cand_cache[i].at_sec;
			slot = i;
		}
	}
	g_cand_cache[slot].active = 1;
	snprintf(g_cand_cache[slot].key, sizeof(g_cand_cache[slot].key), "%s", key);
	g_cand_cache[slot].count = out_n;
	for (size_t k = 0; k < out_n; k++) snprintf(g_cand_cache[slot].ids[k], 16, "%s", ids_out[k]);
	g_cand_cache[slot].at_sec = now;
	pthread_mutex_unlock(&g_st_mu);
	return out_n;
}

/* ---- YouTube Innertube VISIONOS player resolver ---- */

static int get_visitor_data(int force_refresh, char *out, size_t cap) {
	int64_t now = now_sec();
	pthread_mutex_lock(&g_st_mu);
	if (!force_refresh && g_visitor_data[0] && now - g_visitor_at < VISITOR_TTL_SEC) {
		snprintf(out, cap, "%s", g_visitor_data);
		pthread_mutex_unlock(&g_st_mu);
		return 1;
	}
	pthread_mutex_unlock(&g_st_mu);

	const char *hdrs[1] = { "User-Agent: " VISIONOS_UA };
	fb_music_http_resp hr;
	if (fb_music_http_request("GET", "https://www.youtube.com/sw.js_data",
	                          hdrs, 1, NULL, 0, 512U * 1024U, 8, &hr) != 0 ||
	    hr.status < 200 || hr.status >= 300 || !hr.body) {
		fb_music_http_resp_free(&hr);
		return 0;
	}
	const char *p = (const char *)hr.body;
	size_t plen = hr.body_len;
	if (plen >= 4 && memcmp(p, ")]}'", 4) == 0) {
		p += 4;
		plen -= 4;
	}
	mj_val *root = mj_parse(p, plen);
	fb_music_http_resp_free(&hr);
	if (!root) return 0;

	/* [0][2][0][0][13] */
	const mj_val *vdv = mj_arr_get(mj_arr_get(mj_arr_get(mj_arr_get(mj_arr_get(root, 0), 2), 0), 0), 13);
	const char *vd = mj_str(vdv, "");
	int ok = (vd[0] && strlen(vd) > 10);
	if (ok) {
		pthread_mutex_lock(&g_st_mu);
		snprintf(g_visitor_data, sizeof(g_visitor_data), "%s", vd);
		g_visitor_at = now_sec();
		snprintf(out, cap, "%s", g_visitor_data);
		pthread_mutex_unlock(&g_st_mu);
	}
	mj_free(root);
	return ok;
}

static int is_video_failed(const char *vid) {
	int64_t now = now_sec();
	int failed = 0;
	pthread_mutex_lock(&g_st_mu);
	for (size_t i = 0; i < FAILED_CACHE_SLOTS; i++) {
		if (g_failed_cache[i].active && strcmp(g_failed_cache[i].video_id, vid) == 0) {
			if (now - g_failed_cache[i].at_sec < FAILED_TTL_SEC) failed = 1;
			else g_failed_cache[i].active = 0;
			break;
		}
	}
	pthread_mutex_unlock(&g_st_mu);
	return failed;
}

static void mark_video_failed(const char *vid) {
	int64_t now = now_sec();
	pthread_mutex_lock(&g_st_mu);
	for (size_t i = 0; i < STREAM_CACHE_SLOTS; i++) {
		if (g_stream_cache[i].active && strcmp(g_stream_cache[i].video_id, vid) == 0) {
			g_stream_cache[i].active = 0;
		}
	}
	size_t slot = 0;
	int64_t oldest = INT64_MAX;
	for (size_t i = 0; i < FAILED_CACHE_SLOTS; i++) {
		if (!g_failed_cache[i].active || strcmp(g_failed_cache[i].video_id, vid) == 0) {
			slot = i;
			break;
		}
		if (g_failed_cache[i].at_sec < oldest) {
			oldest = g_failed_cache[i].at_sec;
			slot = i;
		}
	}
	g_failed_cache[slot].active = 1;
	snprintf(g_failed_cache[slot].video_id, sizeof(g_failed_cache[slot].video_id), "%s", vid);
	g_failed_cache[slot].at_sec = now;
	pthread_mutex_unlock(&g_st_mu);
}

static void ext_from_mime(const char *mime, char *ext_out, size_t cap) {
	if (strncasecmp(mime, "audio/webm", 10) == 0 || strncasecmp(mime, "video/webm", 10) == 0) {
		snprintf(ext_out, cap, "webm");
	} else if (strncasecmp(mime, "audio/mpeg", 10) == 0 || strncasecmp(mime, "audio/mp3", 9) == 0) {
		snprintf(ext_out, cap, "mp3");
	} else if (strncasecmp(mime, "audio/ogg", 9) == 0) {
		snprintf(ext_out, cap, "ogg");
	} else {
		snprintf(ext_out, cap, "m4a");
	}
}

static int resolve_via_innertube(const char *video_id, int retry_visitor, yt_stream_slot *out) {
	char vd[1024] = { 0 };
	(void)get_visitor_data(0, vd, sizeof(vd));

	m_sb body;
	m_sb_init(&body, 768);
	m_sb_append(&body, "{\"videoId\":");
	m_sb_append_json_str(&body, video_id);
	m_sb_append(&body,
	            ",\"context\":{\"client\":{\"clientName\":\"" VISIONOS_CLIENT_NAME "\","
	            "\"clientVersion\":\"" VISIONOS_CLIENT_VERSION "\","
	            "\"deviceMake\":\"Apple\",\"deviceModel\":\"RealityDevice17,1\","
	            "\"osName\":\"visionOS\",\"osVersion\":\"26.5.23O471\",\"hl\":\"en\","
	            "\"userAgent\":\"" VISIONOS_UA "\"");
	if (vd[0]) {
		m_sb_append(&body, ",\"visitorData\":");
		m_sb_append_json_str(&body, vd);
	}
	m_sb_append(&body, "}},\"contentCheckOk\":true,\"racyCheckOk\":true}");
	if (body.oom) {
		m_sb_free(&body);
		return 0;
	}

	char h_vd[1080] = { 0 };
	const char *hdrs[6];
	size_t nh = 0;
	hdrs[nh++] = "Content-Type: application/json";
	hdrs[nh++] = "User-Agent: " VISIONOS_UA;
	hdrs[nh++] = "Origin: https://www.youtube.com";
	hdrs[nh++] = "X-YouTube-Client-Name: " VISIONOS_CLIENT_ID;
	hdrs[nh++] = "X-YouTube-Client-Version: " VISIONOS_CLIENT_VERSION;
	if (vd[0]) {
		snprintf(h_vd, sizeof(h_vd), "X-Goog-Visitor-Id: %s", vd);
		hdrs[nh++] = h_vd;
	}

	fb_music_http_resp hr;
	int rc = fb_music_http_request("POST",
	                               "https://www.youtube.com/youtubei/v1/player?prettyPrint=false",
	                               hdrs, nh, body.data, body.len, 2U * 1024U * 1024U, 10, &hr);
	m_sb_free(&body);
	if (rc != 0 || hr.status < 200 || hr.status >= 300 || !hr.body) {
		fb_music_http_resp_free(&hr);
		return 0;
	}

	mj_val *root = mj_parse((const char *)hr.body, hr.body_len);
	fb_music_http_resp_free(&hr);
	if (!root) return 0;

	const char *status = mj_str(mj_obj_get(mj_obj_get(root, "playabilityStatus"), "status"), "");
	if (strcmp(status, "LOGIN_REQUIRED") == 0 && retry_visitor) {
		mj_free(root);
		(void)get_visitor_data(1, vd, sizeof(vd));
		return resolve_via_innertube(video_id, 0, out);
	}
	if (strcmp(status, "OK") != 0) {
		mj_free(root);
		return 0;
	}

	const mj_val *fmts = mj_obj_get(mj_obj_get(root, "streamingData"), "adaptiveFormats");
	size_t n = mj_arr_len(fmts);
	double best_score = -1.0;
	const mj_val *best = NULL;
	for (size_t i = 0; i < n; i++) {
		const mj_val *f = mj_arr_get(fmts, i);
		const char *u = mj_str(mj_obj_get(f, "url"), "");
		const char *mt = mj_str(mj_obj_get(f, "mimeType"), "");
		if (strncmp(u, "http", 4) != 0) continue;
		if (strncasecmp(mt, "audio/", 6) != 0) continue;
		if (strstr(u, ".m3u8") != NULL) continue;
		if (strlen(u) >= sizeof(out->url)) continue;
		double cscore = strncasecmp(mt, "audio/mp4", 9) == 0 ? 2000000.0
		              : (strncasecmp(mt, "audio/webm", 10) == 0 ? 1000000.0 : 0.0);
		double br = mj_num(mj_obj_get(f, "bitrate"), 0.0);
		if (!best || cscore + br > best_score) {
			best = f;
			best_score = cscore + br;
		}
	}
	if (!best) {
		mj_free(root);
		return 0;
	}

	memset(out, 0, sizeof(*out));
	out->active = 1;
	snprintf(out->video_id, sizeof(out->video_id), "%s", video_id);
	snprintf(out->url, sizeof(out->url), "%s", mj_str(mj_obj_get(best, "url"), ""));
	const char *mt = mj_str(mj_obj_get(best, "mimeType"), "audio/mp4");
	const char *semi = strchr(mt, ';');
	size_t mlen = semi ? (size_t)(semi - mt) : strlen(mt);
	if (mlen >= sizeof(out->content_type)) mlen = sizeof(out->content_type) - 1;
	for (size_t i = 0; i < mlen; i++) out->content_type[i] = (char)tolower((unsigned char)mt[i]);
	out->content_type[mlen] = '\0';
	fb_music_trim(out->content_type);
	if (!out->content_type[0]) snprintf(out->content_type, sizeof(out->content_type), "audio/mp4");
	ext_from_mime(out->content_type, out->ext, sizeof(out->ext));
	out->content_length = mj_i64(mj_obj_get(best, "contentLength"), 0);
	out->at_sec = now_sec();
	snprintf(out->user_agent, sizeof(out->user_agent), "%s", VISIONOS_UA);
	out->source = STREAM_SRC_INNERTUBE;

	mj_free(root);
	pthread_mutex_lock(&g_st_mu);
	g_cnt_innertube_hits++;
	g_youtube_blocked_until = 0;
	pthread_mutex_unlock(&g_st_mu);
	return 1;
}

/* ---- Strict execvp yt-dlp & SoundCloud fallback (zero shell invocation) ---- */

static int is_direct_http_audio_url(const char *url, const char *proto) {
	if (!url || strncmp(url, "http", 4) != 0) return 0;
	if (strstr(url, ".m3u8") != NULL || strstr(url, "/manifest/hls") != NULL) return 0;
	if (proto && proto[0]) {
		if (fb_music_contains_word_ci(proto, "m3u8") ||
		    fb_music_contains_word_ci(proto, "hls") ||
		    fb_music_contains_word_ci(proto, "dash") ||
		    fb_music_contains_word_ci(proto, "mhtml")) {
			return 0;
		}
	}
	return 1;
}

static void content_type_for_ext(const char *ext, char *out, size_t cap) {
	if (ext && (strcasecmp(ext, "webm") == 0)) snprintf(out, cap, "audio/webm");
	else if (ext && (strcasecmp(ext, "mp3") == 0)) snprintf(out, cap, "audio/mpeg");
	else if (ext && (strcasecmp(ext, "ogg") == 0 || strcasecmp(ext, "opus") == 0)) snprintf(out, cap, "audio/ogg");
	else snprintf(out, cap, "audio/mp4");
}

static int is_bot_block_detail(const char *s) {
	if (!s || !s[0]) return 0;
	char low[256];
	size_t n = 0;
	for (const char *p = s; *p && n + 1 < sizeof(low); p++) {
		low[n++] = (char)tolower((unsigned char)*p);
	}
	low[n] = '\0';
	return strstr(low, "sign in to confirm") != NULL ||
	       strstr(low, "not a bot") != NULL ||
	       strstr(low, "login_required") != NULL ||
	       strstr(low, "too many requests") != NULL ||
	       fb_music_contains_word_ci(low, "429");
}

static int is_youtube_cooled_down(void) {
	int64_t until;
	pthread_mutex_lock(&g_st_mu);
	until = g_youtube_blocked_until;
	pthread_mutex_unlock(&g_st_mu);
	return now_sec() < until;
}

static const char *resolve_ytdlp_bin(const char **source_out) {
	const char *envp = getenv("YT_DLP_PATH");
	if (envp && envp[0]) {
		if (source_out) *source_out = "env";
		return envp;
	}
	if (source_out) *source_out = "path";
	return "yt-dlp";
}

/* Executes yt-dlp strictly via fork()+execvp() with an explicit argv array (never a shell). */
static int run_ytdlp_execvp(const char *const *argv, size_t argc,
                            char **stdout_out, size_t *stdout_len,
                            char *stderr_out, size_t stderr_cap,
                            int *exit_code_out) {
	*stdout_out = NULL;
	*stdout_len = 0;
	if (stderr_out && stderr_cap > 0) stderr_out[0] = '\0';
	if (exit_code_out) *exit_code_out = -1;

	if (g_ytdlp_override) {
		return g_ytdlp_override(argv, argc, stdout_out, stdout_len,
		                        stderr_out, stderr_cap, exit_code_out);
	}
	/* In offline mock-HTTP unit tests without a yt-dlp mock, do not spawn real yt-dlp. */
	if (fb_music_has_http_override()) return -1;
	if (fb_music_is_shutting_down()) return -1;

	int out_pipe[2] = { -1, -1 };
	int err_pipe[2] = { -1, -1 };
	if (pipe(out_pipe) != 0) return -1;
	if (pipe(err_pipe) != 0) {
		close(out_pipe[0]);
		close(out_pipe[1]);
		return -1;
	}

	pid_t pid = fork();
	if (pid < 0) {
		close(out_pipe[0]); close(out_pipe[1]);
		close(err_pipe[0]); close(err_pipe[1]);
		return -1;
	}
	if (pid == 0) {
		/* Child process: redirect stdin to /dev/null, stdout/stderr to pipes, execvp directly. */
		int devnull = open("/dev/null", O_RDONLY);
		if (devnull >= 0) {
			dup2(devnull, STDIN_FILENO);
			if (devnull > STDERR_FILENO) close(devnull);
		}
		dup2(out_pipe[1], STDOUT_FILENO);
		dup2(err_pipe[1], STDERR_FILENO);
		close(out_pipe[0]); close(out_pipe[1]);
		close(err_pipe[0]); close(err_pipe[1]);
		execvp(argv[0], (char *const *)argv);
		_exit(127);
	}

	close(out_pipe[1]);
	close(err_pipe[1]);

	int fl0 = fcntl(out_pipe[0], F_GETFL, 0);
	if (fl0 >= 0) fcntl(out_pipe[0], F_SETFL, fl0 | O_NONBLOCK);
	int fl1 = fcntl(err_pipe[0], F_GETFL, 0);
	if (fl1 >= 0) fcntl(err_pipe[0], F_SETFL, fl1 | O_NONBLOCK);

	m_sb out_sb;
	m_sb_init(&out_sb, 16384);
	size_t err_len = 0;

	struct timespec ts_start;
	clock_gettime(CLOCK_MONOTONIC, &ts_start);
	int out_open = 1, err_open = 1;
	int timed_out = 0;

	while (out_open || err_open) {
		if (fb_music_is_shutting_down()) {
			timed_out = 1;
			break;
		}
		struct timespec ts_now;
		clock_gettime(CLOCK_MONOTONIC, &ts_now);
		long elapsed_ms = (ts_now.tv_sec - ts_start.tv_sec) * 1000L +
		                  (ts_now.tv_nsec - ts_start.tv_nsec) / 1000000L;
		if (elapsed_ms >= YT_DLP_TIMEOUT_MS) {
			timed_out = 1;
			break;
		}
		long remain = YT_DLP_TIMEOUT_MS - elapsed_ms;
		int poll_ms = remain > 250 ? 250 : (int)remain;

		struct pollfd pfds[2];
		nfds_t nfds = 0;
		int idx_out = -1, idx_err = -1;
		if (out_open) {
			idx_out = (int)nfds;
			pfds[nfds].fd = out_pipe[0];
			pfds[nfds].events = POLLIN;
			pfds[nfds].revents = 0;
			nfds++;
		}
		if (err_open) {
			idx_err = (int)nfds;
			pfds[nfds].fd = err_pipe[0];
			pfds[nfds].events = POLLIN;
			pfds[nfds].revents = 0;
			nfds++;
		}
		int prc = poll(pfds, nfds, poll_ms);
		if (prc < 0) {
			if (errno == EINTR) continue;
			break;
		}
		if (prc == 0) continue;

		if (idx_out >= 0 && (pfds[idx_out].revents & (POLLIN | POLLHUP | POLLERR))) {
			char buf[4096];
			ssize_t r = read(out_pipe[0], buf, sizeof(buf));
			if (r > 0) {
				if (out_sb.len + (size_t)r <= YT_DLP_STDOUT_MAX) {
					m_sb_append_n(&out_sb, buf, (size_t)r);
				}
			} else if (r == 0 || (r < 0 && errno != EAGAIN && errno != EWOULDBLOCK)) {
				out_open = 0;
			}
		}
		if (idx_err >= 0 && (pfds[idx_err].revents & (POLLIN | POLLHUP | POLLERR))) {
			char buf[1024];
			ssize_t r = read(err_pipe[0], buf, sizeof(buf));
			if (r > 0) {
				if (stderr_out && stderr_cap > 1 && err_len + 1 < stderr_cap) {
					size_t cp = (size_t)r;
					if (err_len + cp >= stderr_cap) cp = stderr_cap - 1 - err_len;
					memcpy(stderr_out + err_len, buf, cp);
					err_len += cp;
					stderr_out[err_len] = '\0';
				}
			} else if (r == 0 || (r < 0 && errno != EAGAIN && errno != EWOULDBLOCK)) {
				err_open = 0;
			}
		}
	}

	close(out_pipe[0]);
	close(err_pipe[0]);

	if (timed_out) {
		kill(pid, SIGKILL);
	}
	int wstatus = 0;
	while (waitpid(pid, &wstatus, 0) < 0 && errno == EINTR) {}

	if (timed_out || out_sb.oom) {
		m_sb_free(&out_sb);
		return -1;
	}
	int code = WIFEXITED(wstatus) ? WEXITSTATUS(wstatus) : -1;
	if (exit_code_out) *exit_code_out = code;
	*stdout_out = out_sb.data;
	*stdout_len = out_sb.len;
	return 0;
}

static int pick_from_ytdlp_json(const mj_val *info, const char *video_id, int source, yt_stream_slot *out) {
	if (!info || info->kind != MJ_OBJ) return 0;
	const char *root_url = mj_str(mj_obj_get(info, "url"), "");
	const char *root_proto = mj_str(mj_obj_get(info, "protocol"), "");
	const mj_val *root_hdrs = mj_obj_get(info, "http_headers");

	if (is_direct_http_audio_url(root_url, root_proto) && strlen(root_url) < sizeof(out->url)) {
		memset(out, 0, sizeof(*out));
		out->active = 1;
		snprintf(out->video_id, sizeof(out->video_id), "%.15s", video_id ? video_id : "");
		snprintf(out->url, sizeof(out->url), "%s", root_url);
		const char *ua = mj_str(mj_obj_get(root_hdrs, "User-Agent"), VISIONOS_UA);
		snprintf(out->user_agent, sizeof(out->user_agent), "%.255s", ua[0] ? ua : VISIONOS_UA);
		const char *ext = mj_str(mj_obj_get(info, "ext"), "m4a");
		content_type_for_ext(ext, out->content_type, sizeof(out->content_type));
		ext_from_mime(out->content_type, out->ext, sizeof(out->ext));
		int64_t fsz = mj_i64(mj_obj_get(info, "filesize"), 0);
		if (fsz <= 0) fsz = mj_i64(mj_obj_get(info, "filesize_approx"), 0);
		out->content_length = fsz > 0 ? fsz : 0;
		out->source = source;
		out->at_sec = now_sec();
		return 1;
	}

	const mj_val *fmts = mj_obj_get(info, "formats");
	size_t n = mj_arr_len(fmts);
	const mj_val *best = NULL;
	double best_score = -1.0;
	for (size_t i = 0; i < n; i++) {
		const mj_val *f = mj_arr_get(fmts, i);
		const char *u = mj_str(mj_obj_get(f, "url"), "");
		const char *proto = mj_str(mj_obj_get(f, "protocol"), "");
		const char *ac = mj_str(mj_obj_get(f, "acodec"), "");
		if (!is_direct_http_audio_url(u, proto) || strlen(u) >= sizeof(out->url)) continue;
		if (!ac[0] || strcmp(ac, "none") == 0) continue;
		const char *vc = mj_str(mj_obj_get(f, "vcodec"), "none");
		const char *ext = mj_str(mj_obj_get(f, "ext"), "m4a");
		double sc = (!vc[0] || strcmp(vc, "none") == 0) ? 10000000.0 : 0.0;
		if (strcasecmp(ext, "m4a") == 0) sc += 2000000.0;
		else if (strcasecmp(ext, "mp3") == 0) sc += 1500000.0;
		else if (strcasecmp(ext, "webm") == 0) sc += 1000000.0;
		double br = mj_num(mj_obj_get(f, "abr"), 0.0);
		if (br <= 0.0) br = mj_num(mj_obj_get(f, "tbr"), 0.0);
		sc += br;
		if (!best || sc > best_score) {
			best = f;
			best_score = sc;
		}
	}
	if (!best) return 0;

	memset(out, 0, sizeof(*out));
	out->active = 1;
	snprintf(out->video_id, sizeof(out->video_id), "%.15s", video_id ? video_id : "");
	snprintf(out->url, sizeof(out->url), "%s", mj_str(mj_obj_get(best, "url"), ""));
	const mj_val *fhdrs = mj_obj_get(best, "http_headers");
	const char *ua = mj_str(mj_obj_get(fhdrs, "User-Agent"), "");
	if (!ua[0]) ua = mj_str(mj_obj_get(root_hdrs, "User-Agent"), VISIONOS_UA);
	snprintf(out->user_agent, sizeof(out->user_agent), "%.255s", ua[0] ? ua : VISIONOS_UA);
	const char *ext = mj_str(mj_obj_get(best, "ext"), "m4a");
	content_type_for_ext(ext, out->content_type, sizeof(out->content_type));
	ext_from_mime(out->content_type, out->ext, sizeof(out->ext));
	int64_t fsz = mj_i64(mj_obj_get(best, "filesize"), 0);
	if (fsz <= 0) fsz = mj_i64(mj_obj_get(best, "filesize_approx"), 0);
	out->content_length = fsz > 0 ? fsz : 0;
	out->source = source;
	out->at_sec = now_sec();
	return 1;
}

static int resolve_via_ytdlp(const char *video_id, yt_stream_slot *out, int *bot_blocked_out, int *busy_out) {
	if (bot_blocked_out) *bot_blocked_out = 0;
	if (busy_out) *busy_out = 0;
	if (!is_valid_video_id(video_id)) return 0;

	pthread_mutex_lock(&g_ytdlp_mu);
	if (g_ytdlp_running >= YT_DLP_MAX_CONC) {
		pthread_mutex_unlock(&g_ytdlp_mu);
		if (busy_out) *busy_out = 1;
		return 0;
	}
	g_ytdlp_running++;
	pthread_mutex_unlock(&g_ytdlp_mu);

	const char *bin = resolve_ytdlp_bin(NULL);
	const char *proxy = getenv("MUSIC_PROXY_URL");
	const char *cookies = getenv("YT_DLP_COOKIES");
	char url[96];
	snprintf(url, sizeof(url), "https://www.youtube.com/watch?v=%s", video_id);

	const char *argv[20];
	size_t argc = 0;
	argv[argc++] = bin;
	argv[argc++] = "-j";
	argv[argc++] = "--no-playlist";
	argv[argc++] = "--no-warnings";
	argv[argc++] = "--force-ipv4";
	argv[argc++] = "--format";
	argv[argc++] = "bestaudio[protocol^=http][ext=m4a]/bestaudio[protocol^=http]/bestaudio/best";
	if (!cookies || !cookies[0]) {
		argv[argc++] = "--extractor-args";
		argv[argc++] = "youtube:player_client=android_vr,default";
	}
	if (proxy && proxy[0]) {
		argv[argc++] = "--proxy";
		argv[argc++] = proxy;
	}
	if (cookies && cookies[0]) {
		argv[argc++] = "--cookies";
		argv[argc++] = cookies;
	}
	argv[argc++] = "--";
	argv[argc++] = url;
	argv[argc] = NULL;

	char *stdout_buf = NULL;
	size_t stdout_len = 0;
	char stderr_buf[512] = { 0 };
	int exit_code = -1;
	int rc = run_ytdlp_execvp(argv, argc, &stdout_buf, &stdout_len,
	                          stderr_buf, sizeof(stderr_buf), &exit_code);

	pthread_mutex_lock(&g_ytdlp_mu);
	if (g_ytdlp_running > 0) g_ytdlp_running--;
	pthread_mutex_unlock(&g_ytdlp_mu);

	int ok = 0;
	if (rc == 0 && exit_code == 0 && stdout_buf && stdout_len > 0) {
		const char *p = stdout_buf;
		while (*p) {
			const char *nl = strchr(p, '\n');
			size_t ll = nl ? (size_t)(nl - p) : strlen(p);
			if (ll > 0 && p[0] == '{') {
				mj_val *info = mj_parse(p, ll);
				if (info) {
					ok = pick_from_ytdlp_json(info, video_id, STREAM_SRC_YTDLP, out);
					mj_free(info);
				}
				break;
			}
			if (!nl) break;
			p = nl + 1;
		}
	}
	free(stdout_buf);

	if (ok) {
		pthread_mutex_lock(&g_st_mu);
		g_cnt_ytdlp_hits++;
		g_youtube_blocked_until = 0;
		pthread_mutex_unlock(&g_st_mu);
		return 1;
	}
	if (stderr_buf[0]) {
		record_music_error(stderr_buf);
		if (is_bot_block_detail(stderr_buf)) {
			if (bot_blocked_out) *bot_blocked_out = 1;
			pthread_mutex_lock(&g_st_mu);
			g_youtube_blocked_until = now_sec() + BOT_COOLDOWN_SEC;
			pthread_mutex_unlock(&g_st_mu);
		}
	}
	return 0;
}

static int resolve_via_soundcloud(const char *title, const char *artist, int duration_sec, yt_stream_slot *out) {
	if (!title || !title[0] || !artist || !artist[0]) return 0;

	pthread_mutex_lock(&g_ytdlp_mu);
	if (g_ytdlp_running >= YT_DLP_MAX_CONC) {
		pthread_mutex_unlock(&g_ytdlp_mu);
		return 0;
	}
	g_ytdlp_running++;
	pthread_mutex_unlock(&g_ytdlp_mu);

	const char *bin = resolve_ytdlp_bin(NULL);
	const char *proxy = getenv("MUSIC_PROXY_URL");
	char query[320];
	snprintf(query, sizeof(query), "scsearch5:%s %s", artist, title);

	const char *argv[16];
	size_t argc = 0;
	argv[argc++] = bin;
	argv[argc++] = "-i";
	argv[argc++] = "-j";
	argv[argc++] = "--no-warnings";
	argv[argc++] = "--force-ipv4";
	argv[argc++] = "--format";
	argv[argc++] = "bestaudio[protocol^=http][ext=mp3]/bestaudio[protocol^=http][ext=m4a]/bestaudio[protocol^=http]";
	if (proxy && proxy[0]) {
		argv[argc++] = "--proxy";
		argv[argc++] = proxy;
	}
	argv[argc++] = "--";
	argv[argc++] = query;
	argv[argc] = NULL;

	char *stdout_buf = NULL;
	size_t stdout_len = 0;
	char stderr_buf[256] = { 0 };
	int exit_code = -1;
	int rc = run_ytdlp_execvp(argv, argc, &stdout_buf, &stdout_len,
	                          stderr_buf, sizeof(stderr_buf), &exit_code);
	(void)exit_code;

	pthread_mutex_lock(&g_ytdlp_mu);
	if (g_ytdlp_running > 0) g_ytdlp_running--;
	pthread_mutex_unlock(&g_ytdlp_mu);

	int ok = 0;
	if (rc == 0 && stdout_buf && stdout_len > 0) {
		yt_stream_slot fallback;
		int have_fallback = 0;
		const char *p = stdout_buf;
		while (*p) {
			const char *nl = strchr(p, '\n');
			size_t ll = nl ? (size_t)(nl - p) : strlen(p);
			if (ll > 0 && p[0] == '{') {
				mj_val *info = mj_parse(p, ll);
				if (info) {
					double dur = mj_num(mj_obj_get(info, "duration"), 0.0);
					int plausible = 1;
					if (dur > 0.0 && dur <= 35.0 && (duration_sec <= 0 || duration_sec > 60)) plausible = 0;
					if (duration_sec > 0 && dur > 0.0) {
						double tol = duration_sec * 0.45;
						if (tol < 45.0) tol = 45.0;
						if (fabs(dur - (double)duration_sec) > tol) plausible = 0;
					}
					yt_stream_slot cand;
					if (pick_from_ytdlp_json(info, "sc", STREAM_SRC_SOUNDCLOUD, &cand)) {
						if (plausible) {
							*out = cand;
							ok = 1;
							mj_free(info);
							break;
						} else if (!have_fallback) {
							fallback = cand;
							have_fallback = 1;
						}
					}
					mj_free(info);
				}
			}
			if (!nl) break;
			p = nl + 1;
		}
		if (!ok && have_fallback) {
			*out = fallback;
			ok = 1;
		}
	}
	free(stdout_buf);

	if (ok) {
		pthread_mutex_lock(&g_st_mu);
		g_cnt_soundcloud_hits++;
		pthread_mutex_unlock(&g_st_mu);
	}
	return ok;
}

static int resolve_stream_for_video(const char *video_id, int fresh, int skip_innertube,
                                    yt_stream_slot *out, int *bot_blocked_out, int *busy_out) {
	if (bot_blocked_out) *bot_blocked_out = 0;
	if (busy_out) *busy_out = 0;
	int64_t now = now_sec();
	if (!fresh && !skip_innertube) {
		pthread_mutex_lock(&g_st_mu);
		for (size_t i = 0; i < STREAM_CACHE_SLOTS; i++) {
			if (g_stream_cache[i].active && strcmp(g_stream_cache[i].video_id, video_id) == 0 &&
			    now - g_stream_cache[i].at_sec < STREAM_TTL_SEC) {
				*out = g_stream_cache[i];
				pthread_mutex_unlock(&g_st_mu);
				return 1;
			}
		}
		pthread_mutex_unlock(&g_st_mu);
	}

	const char *proxy = getenv("MUSIC_PROXY_URL");
	const char *cookies = getenv("YT_DLP_COOKIES");
	int use_innertube = !skip_innertube && (!proxy || !proxy[0]) && (!cookies || !cookies[0]);

	int ok = 0;
	if (use_innertube) {
		ok = resolve_via_innertube(video_id, 1, out);
	}
	if (!ok) {
		ok = resolve_via_ytdlp(video_id, out, bot_blocked_out, busy_out);
	}
	if (!ok) return 0;

	pthread_mutex_lock(&g_st_mu);
	size_t slot = 0;
	int64_t oldest = INT64_MAX;
	for (size_t i = 0; i < STREAM_CACHE_SLOTS; i++) {
		if (!g_stream_cache[i].active || strcmp(g_stream_cache[i].video_id, video_id) == 0) {
			slot = i;
			break;
		}
		if (g_stream_cache[i].at_sec < oldest) {
			oldest = g_stream_cache[i].at_sec;
			slot = i;
		}
	}
	g_stream_cache[slot] = *out;
	pthread_mutex_unlock(&g_st_mu);
	return 1;
}

/* ---- Disk LRU cache ---- */

static void disk_safe_key(const char *raw, char *out, size_t cap) {
	size_t n = 0;
	for (const char *p = raw ? raw : ""; *p && n + 1 < cap && n < 80; p++) {
		unsigned char c = (unsigned char)*p;
		out[n++] = (isalnum(c) || c == '_' || c == '-') ? (char)c : '_';
	}
	out[n] = '\0';
}

static void disk_evict_locked(void);

static void disk_ensure_ready(void) {
	pthread_mutex_lock(&g_disk_mu);
	if (g_disk_ready) {
		pthread_mutex_unlock(&g_disk_mu);
		return;
	}
	g_disk_ready = 1;
	const char *env_dir = getenv("MUSIC_CACHE_DIR");
	const char *tmp = getenv("TMPDIR");
	if (env_dir && env_dir[0]) {
		snprintf(g_disk_dir, sizeof(g_disk_dir), "%s", env_dir);
	} else if (tmp && tmp[0]) {
		snprintf(g_disk_dir, sizeof(g_disk_dir), "%s/fracital-music-cache", tmp);
	} else {
		snprintf(g_disk_dir, sizeof(g_disk_dir), "/tmp/fracital-music-cache");
	}
	const char *env_mb = getenv("MUSIC_CACHE_MAX_MB");
	if (env_mb && env_mb[0]) {
		long mb = strtol(env_mb, NULL, 10);
		if (mb <= 0) {
			g_disk_disabled = 1;
			pthread_mutex_unlock(&g_disk_mu);
			return;
		}
		g_disk_max_bytes = (int64_t)mb * 1024LL * 1024LL;
	}
	mkdir(g_disk_dir, 0755);
	DIR *d = opendir(g_disk_dir);
	if (!d) {
		g_disk_disabled = 1;
		pthread_mutex_unlock(&g_disk_mu);
		return;
	}
	g_disk_count = 0;
	g_disk_total_bytes = 0;
	struct dirent *de;
	while ((de = readdir(d)) != NULL) {
		if (de->d_name[0] == '.') continue;
		size_t nl = strlen(de->d_name);
		char full[768];
		snprintf(full, sizeof(full), "%s/%s", g_disk_dir, de->d_name);
		if (nl > 5 && strcmp(de->d_name + nl - 5, ".part") == 0) {
			unlink(full);
			continue;
		}
		const char *dot = strrchr(de->d_name, '.');
		if (!dot) continue;
		if (strcmp(dot, ".m4a") != 0 && strcmp(dot, ".webm") != 0 &&
		    strcmp(dot, ".mp3") != 0 && strcmp(dot, ".ogg") != 0) {
			continue;
		}
		struct stat st;
		if (stat(full, &st) != 0 || !S_ISREG(st.st_mode) || st.st_size <= 0) continue;
		if (g_disk_count < DISK_MAX_ENTRIES) {
			disk_entry *e = &g_disk_entries[g_disk_count++];
			size_t klen = (size_t)(dot - de->d_name);
			if (klen >= sizeof(e->key)) klen = sizeof(e->key) - 1;
			memcpy(e->key, de->d_name, klen);
			e->key[klen] = '\0';
			snprintf(e->file_path, sizeof(e->file_path), "%s", full);
			snprintf(e->ext, sizeof(e->ext), "%s", dot + 1);
			e->size = (int64_t)st.st_size;
			e->mtime = (int64_t)st.st_mtime;
			g_disk_total_bytes += e->size;
		}
	}
	closedir(d);
	disk_evict_locked();
	pthread_mutex_unlock(&g_disk_mu);
}

static void disk_evict_locked(void) {
	while (g_disk_total_bytes > g_disk_max_bytes && g_disk_count > 0) {
		size_t oldest_i = 0;
		for (size_t i = 1; i < g_disk_count; i++) {
			if (g_disk_entries[i].mtime < g_disk_entries[oldest_i].mtime) oldest_i = i;
		}
		unlink(g_disk_entries[oldest_i].file_path);
		g_disk_total_bytes -= g_disk_entries[oldest_i].size;
		if (g_disk_total_bytes < 0) g_disk_total_bytes = 0;
		g_disk_entries[oldest_i] = g_disk_entries[--g_disk_count];
	}
}

static int disk_get(const char *raw_key, disk_entry *out) {
	disk_ensure_ready();
	char safe[84];
	disk_safe_key(raw_key, safe, sizeof(safe));
	pthread_mutex_lock(&g_disk_mu);
	if (g_disk_disabled) {
		pthread_mutex_unlock(&g_disk_mu);
		return 0;
	}
	for (size_t i = 0; i < g_disk_count; i++) {
		if (strcmp(g_disk_entries[i].key, safe) == 0) {
			struct stat st;
			if (stat(g_disk_entries[i].file_path, &st) != 0 || st.st_size <= 0) {
				g_disk_total_bytes -= g_disk_entries[i].size;
				g_disk_entries[i] = g_disk_entries[--g_disk_count];
				pthread_mutex_unlock(&g_disk_mu);
				return 0;
			}
			g_disk_entries[i].mtime = now_sec();
			g_disk_entries[i].size = (int64_t)st.st_size;
			*out = g_disk_entries[i];
			pthread_mutex_unlock(&g_disk_mu);
			pthread_mutex_lock(&g_st_mu);
			g_cnt_disk_hits++;
			pthread_mutex_unlock(&g_st_mu);
			return 1;
		}
	}
	pthread_mutex_unlock(&g_disk_mu);
	return 0;
}

static void disk_put_bytes(const char *raw_key, const char *ext, const uint8_t *data, size_t len) {
	disk_ensure_ready();
	if (!data || len == 0 || len > MAX_DISK_FILE) return;
	char safe[84];
	disk_safe_key(raw_key, safe, sizeof(safe));
	const char *cext = (ext && ext[0]) ? ext : "m4a";

	pthread_mutex_lock(&g_disk_mu);
	if (g_disk_disabled) {
		pthread_mutex_unlock(&g_disk_mu);
		return;
	}
	char dir_copy[384];
	snprintf(dir_copy, sizeof(dir_copy), "%s", g_disk_dir);
	pthread_mutex_unlock(&g_disk_mu);

	char final_path[768], tmp_path[832];
	snprintf(final_path, sizeof(final_path), "%s/%s.%s", dir_copy, safe, cext);
	snprintf(tmp_path, sizeof(tmp_path), "%s.%d.%lld.part", final_path, (int)getpid(), (long long)now_sec());

	FILE *f = fopen(tmp_path, "wb");
	if (!f) return;
	size_t w = fwrite(data, 1, len, f);
	int err = ferror(f);
	fclose(f);
	if (err || w != len || rename(tmp_path, final_path) != 0) {
		unlink(tmp_path);
		return;
	}

	pthread_mutex_lock(&g_disk_mu);
	int replaced = 0;
	for (size_t i = 0; i < g_disk_count; i++) {
		if (strcmp(g_disk_entries[i].key, safe) == 0) {
			g_disk_total_bytes -= g_disk_entries[i].size;
			snprintf(g_disk_entries[i].file_path, sizeof(g_disk_entries[i].file_path), "%s", final_path);
			snprintf(g_disk_entries[i].ext, sizeof(g_disk_entries[i].ext), "%s", cext);
			g_disk_entries[i].size = (int64_t)len;
			g_disk_entries[i].mtime = now_sec();
			g_disk_total_bytes += (int64_t)len;
			replaced = 1;
			break;
		}
	}
	if (!replaced) {
		if (g_disk_count >= DISK_MAX_ENTRIES && g_disk_count > 0) {
			size_t oldest_i = 0;
			for (size_t i = 1; i < g_disk_count; i++) {
				if (g_disk_entries[i].mtime < g_disk_entries[oldest_i].mtime) oldest_i = i;
			}
			unlink(g_disk_entries[oldest_i].file_path);
			g_disk_total_bytes -= g_disk_entries[oldest_i].size;
			if (g_disk_total_bytes < 0) g_disk_total_bytes = 0;
			g_disk_entries[oldest_i] = g_disk_entries[--g_disk_count];
		}
		disk_entry *e = &g_disk_entries[g_disk_count++];
		snprintf(e->key, sizeof(e->key), "%s", safe);
		snprintf(e->file_path, sizeof(e->file_path), "%s", final_path);
		snprintf(e->ext, sizeof(e->ext), "%s", cext);
		e->size = (int64_t)len;
		e->mtime = now_sec();
		g_disk_total_bytes += (int64_t)len;
	}
	disk_evict_locked();
	pthread_mutex_unlock(&g_disk_mu);
}

typedef struct bg_fill_job {
	char safe_key[84];
	yt_stream_slot stream;
} bg_fill_job;

static int parse_content_range_total(const char *cr, int64_t *total_out) {
	if (!cr || !cr[0]) return 0;
	const char *slash = strchr(cr, '/');
	if (!slash || slash[1] == '*' || !isdigit((unsigned char)slash[1])) return 0;
	int64_t tot = strtoll(slash + 1, NULL, 10);
	if (tot <= 0) return 0;
	*total_out = tot;
	return 1;
}

static void *bg_fill_thread(void *arg) {
	bg_fill_job *job = arg;
	if (!job) goto done;

	char dir_copy[384];
	pthread_mutex_lock(&g_disk_mu);
	snprintf(dir_copy, sizeof(dir_copy), "%s", g_disk_dir);
	pthread_mutex_unlock(&g_disk_mu);

	char final_path[768], tmp_path[832];
	snprintf(final_path, sizeof(final_path), "%s/%s.%s",
	         dir_copy, job->safe_key, job->stream.ext[0] ? job->stream.ext : "m4a");
	snprintf(tmp_path, sizeof(tmp_path), "%s.%d.%lld.part",
	         final_path, (int)getpid(), (long long)now_sec());

	FILE *f = fopen(tmp_path, "wb");
	if (!f) goto done;

	int64_t total_size = job->stream.content_length;
	size_t written = 0;
	int ok = 1;

	while (!fb_music_is_shutting_down()) {
		size_t end = written + CHUNK_BYTES - 1;
		if (total_size > 0 && (int64_t)end >= total_size) end = (size_t)(total_size - 1);
		char r_hdr[96];
		char ua_hdr[300];
		snprintf(r_hdr, sizeof(r_hdr), "Range: bytes=%zu-%zu", written, end);
		snprintf(ua_hdr, sizeof(ua_hdr), "User-Agent: %s",
		         job->stream.user_agent[0] ? job->stream.user_agent : VISIONOS_UA);
		const char *hdrs[2] = { ua_hdr, r_hdr };
		fb_music_http_resp hr;
		if (fb_music_http_request("GET", job->stream.url, hdrs, 2, NULL, 0,
		                          CHUNK_BYTES + 4096U, 20, &hr) != 0 ||
		    hr.status < 200 || hr.status >= 300 || !hr.body || hr.body_len == 0 ||
		    !is_playable_audio_ct(hr.content_type)) {
			fb_music_http_resp_free(&hr);
			ok = 0;
			break;
		}
		int64_t cr_tot = 0;
		if (parse_content_range_total(hr.content_range, &cr_tot)) total_size = cr_tot;
		if (total_size > (int64_t)MAX_DISK_FILE || written + hr.body_len > MAX_DISK_FILE) {
			fb_music_http_resp_free(&hr);
			ok = 0;
			break;
		}
		if (fwrite(hr.body, 1, hr.body_len, f) != hr.body_len) {
			fb_music_http_resp_free(&hr);
			ok = 0;
			break;
		}
		written += hr.body_len;
		int st = hr.status;
		fb_music_http_resp_free(&hr);
		if (st == 200) break;
		if (total_size > 0 && (int64_t)written >= total_size) break;
	}
	fclose(f);

	if (ok && written > 0 && !fb_music_is_shutting_down() &&
	    (total_size <= 0 || (int64_t)written * 100 >= total_size * 98) &&
	    rename(tmp_path, final_path) == 0) {
		pthread_mutex_lock(&g_disk_mu);
		int replaced = 0;
		for (size_t i = 0; i < g_disk_count; i++) {
			if (strcmp(g_disk_entries[i].key, job->safe_key) == 0) {
				g_disk_total_bytes -= g_disk_entries[i].size;
				snprintf(g_disk_entries[i].file_path, sizeof(g_disk_entries[i].file_path), "%s", final_path);
				snprintf(g_disk_entries[i].ext, sizeof(g_disk_entries[i].ext), "%s",
				         job->stream.ext[0] ? job->stream.ext : "m4a");
				g_disk_entries[i].size = (int64_t)written;
				g_disk_entries[i].mtime = now_sec();
				g_disk_total_bytes += (int64_t)written;
				replaced = 1;
				break;
			}
		}
		if (!replaced) {
			if (g_disk_count >= DISK_MAX_ENTRIES && g_disk_count > 0) {
				size_t oldest_i = 0;
				for (size_t i = 1; i < g_disk_count; i++) {
					if (g_disk_entries[i].mtime < g_disk_entries[oldest_i].mtime) oldest_i = i;
				}
				unlink(g_disk_entries[oldest_i].file_path);
				g_disk_total_bytes -= g_disk_entries[oldest_i].size;
				if (g_disk_total_bytes < 0) g_disk_total_bytes = 0;
				g_disk_entries[oldest_i] = g_disk_entries[--g_disk_count];
			}
			disk_entry *e = &g_disk_entries[g_disk_count++];
			snprintf(e->key, sizeof(e->key), "%s", job->safe_key);
			snprintf(e->file_path, sizeof(e->file_path), "%s", final_path);
			snprintf(e->ext, sizeof(e->ext), "%s", job->stream.ext[0] ? job->stream.ext : "m4a");
			e->size = (int64_t)written;
			e->mtime = now_sec();
			g_disk_total_bytes += (int64_t)written;
		}
		disk_evict_locked();
		pthread_mutex_unlock(&g_disk_mu);
	} else {
		unlink(tmp_path);
	}

done:
	if (job) {
		pthread_mutex_lock(&g_disk_mu);
		for (size_t i = 0; i < g_inflight_count; i++) {
			if (strcmp(g_inflight_keys[i], job->safe_key) == 0) {
				if (i + 1 < g_inflight_count) {
					memmove(g_inflight_keys[i], g_inflight_keys[g_inflight_count - 1], 84);
				}
				g_inflight_count--;
				break;
			}
		}
		pthread_mutex_unlock(&g_disk_mu);
		free(job);
	}
	pthread_mutex_lock(&g_bg_mu);
	g_bg_active--;
	pthread_cond_broadcast(&g_bg_cond);
	pthread_mutex_unlock(&g_bg_mu);
	return NULL;
}

static void start_bg_fill(const char *raw_key, const yt_stream_slot *stream) {
	disk_ensure_ready();
	if (fb_music_is_shutting_down()) return;
	char safe[84];
	disk_safe_key(raw_key, safe, sizeof(safe));

	pthread_mutex_lock(&g_disk_mu);
	if (g_disk_disabled || g_inflight_count >= BG_DOWNLOAD_MAX ||
	    (stream->content_length > 0 && stream->content_length > (int64_t)MAX_DISK_FILE)) {
		pthread_mutex_unlock(&g_disk_mu);
		return;
	}
	for (size_t i = 0; i < g_disk_count; i++) {
		if (strcmp(g_disk_entries[i].key, safe) == 0) {
			pthread_mutex_unlock(&g_disk_mu);
			return;
		}
	}
	for (size_t i = 0; i < g_inflight_count; i++) {
		if (strcmp(g_inflight_keys[i], safe) == 0) {
			pthread_mutex_unlock(&g_disk_mu);
			return;
		}
	}
	snprintf(g_inflight_keys[g_inflight_count++], 84, "%s", safe);
	pthread_mutex_unlock(&g_disk_mu);

	bg_fill_job *job = calloc(1, sizeof(*job));
	if (!job) {
		pthread_mutex_lock(&g_disk_mu);
		for (size_t i = 0; i < g_inflight_count; i++) {
			if (strcmp(g_inflight_keys[i], safe) == 0) {
				if (i + 1 < g_inflight_count) {
					memmove(g_inflight_keys[i], g_inflight_keys[g_inflight_count - 1], 84);
				}
				g_inflight_count--;
				break;
			}
		}
		pthread_mutex_unlock(&g_disk_mu);
		return;
	}
	snprintf(job->safe_key, sizeof(job->safe_key), "%s", safe);
	job->stream = *stream;

	pthread_mutex_lock(&g_bg_mu);
	if (g_shutting_down) {
		pthread_mutex_unlock(&g_bg_mu);
		pthread_mutex_lock(&g_disk_mu);
		if (g_inflight_count > 0) g_inflight_count--;
		pthread_mutex_unlock(&g_disk_mu);
		free(job);
		return;
	}
	g_bg_active++;
	pthread_mutex_unlock(&g_bg_mu);

	pthread_t tid;
	if (pthread_create(&tid, NULL, bg_fill_thread, job) == 0) {
		pthread_detach(tid);
	} else {
		pthread_mutex_lock(&g_bg_mu);
		g_bg_active--;
		pthread_cond_broadcast(&g_bg_cond);
		pthread_mutex_unlock(&g_bg_mu);
		pthread_mutex_lock(&g_disk_mu);
		for (size_t i = 0; i < g_inflight_count; i++) {
			if (strcmp(g_inflight_keys[i], safe) == 0) {
				if (i + 1 < g_inflight_count) {
					memmove(g_inflight_keys[i], g_inflight_keys[g_inflight_count - 1], 84);
				}
				g_inflight_count--;
				break;
			}
		}
		pthread_mutex_unlock(&g_disk_mu);
		free(job);
	}
}

/* ---- Byte Range parser ---- */

typedef struct parsed_range {
	int kind; /* 0 = none, 1 = bounded/valid, -1 = unsatisfiable */
	int64_t start;
	int64_t end;
	int open_ended;
} parsed_range;

static parsed_range parse_byte_range(const char *hdr, int64_t total_size) {
	parsed_range r = { 0, 0, -1, 0 };
	if (!hdr || !hdr[0]) return r;
	while (*hdr == ' ' || *hdr == '\t') hdr++;
	if (!*hdr) return r;
	if (strncasecmp(hdr, "bytes=", 6) != 0) return r;
	const char *p = hdr + 6;
	while (*p == ' ') p++;
	const char *comma = strchr(p, ',');
	char seg[64];
	size_t slen = comma ? (size_t)(comma - p) : strlen(p);
	if (slen == 0 || slen >= sizeof(seg)) {
		r.kind = -1;
		return r;
	}
	memcpy(seg, p, slen);
	seg[slen] = '\0';
	fb_music_trim(seg);
	if (!seg[0]) {
		r.kind = -1;
		return r;
	}

	if (seg[0] == '-') {
		char *endp = NULL;
		int64_t suffix = strtoll(seg + 1, &endp, 10);
		if (!endp || *endp != '\0' || suffix <= 0) {
			r.kind = -1;
			return r;
		}
		if (total_size <= 0) {
			r.kind = -1;
			return r;
		}
		r.start = total_size > suffix ? total_size - suffix : 0;
		r.end = total_size - 1;
		r.kind = 1;
		return r;
	}

	const char *dash = strchr(seg, '-');
	if (!dash) {
		r.kind = -1;
		return r;
	}
	char *end1 = NULL;
	int64_t s = strtoll(seg, &end1, 10);
	if (!end1 || end1 != dash || s < 0) {
		r.kind = -1;
		return r;
	}
	if (dash[1] == '\0') {
		if (total_size > 0 && s >= total_size) {
			r.kind = -1;
			return r;
		}
		r.kind = 1;
		r.start = s;
		r.end = total_size > 0 ? total_size - 1 : -1;
		r.open_ended = 1;
		return r;
	}
	char *end2 = NULL;
	int64_t e = strtoll(dash + 1, &end2, 10);
	if (!end2 || *end2 != '\0' || e < s) {
		r.kind = -1;
		return r;
	}
	if (total_size > 0) {
		if (s >= total_size) {
			r.kind = -1;
			return r;
		}
		if (e >= total_size) e = total_size - 1;
	}
	r.kind = 1;
	r.start = s;
	r.end = e;
	return r;
}

static void format_http_date(int64_t epoch_sec, char *out, size_t cap) {
	time_t t = (time_t)epoch_sec;
	struct tm gmt;
	if (!gmtime_r(&t, &gmt)) {
		out[0] = '\0';
		return;
	}
	strftime(out, cap, "%a, %d %b %Y %H:%M:%S GMT", &gmt);
}

/* RFC 9110 §13.1.5 If-Range validator (strong ETag or exact HTTP-date). */
static int if_range_matches(const char *if_range, const char *etag, const char *last_mod) {
	if (!if_range || !if_range[0]) return 1;
	while (*if_range == ' ' || *if_range == '\t') if_range++;
	if (!*if_range) return 1;
	/* Weak ETags never satisfy If-Range. */
	if (strncmp(if_range, "W/", 2) == 0 || strncmp(if_range, "w/", 2) == 0) return 0;
	if (if_range[0] == '"') {
		return etag && etag[0] && strcmp(if_range, etag) == 0;
	}
	return last_mod && last_mod[0] && strcmp(if_range, last_mod) == 0;
}

static int is_suffix_range_hdr(const char *hdr) {
	if (!hdr) return 0;
	while (*hdr == ' ' || *hdr == '\t') hdr++;
	if (strncasecmp(hdr, "bytes=", 6) != 0) return 0;
	const char *p = hdr + 6;
	while (*p == ' ' || *p == '\t') p++;
	return p[0] == '-' && isdigit((unsigned char)p[1]);
}

static int serve_disk_entry(const disk_entry *de, const char *range_hdr, const char *if_range_hdr,
                            int is_head, hw_app_http_resp *resp) {
	const char *ct = "audio/mp4";
	if (strcmp(de->ext, "webm") == 0) ct = "audio/webm";
	else if (strcmp(de->ext, "mp3") == 0) ct = "audio/mpeg";
	else if (strcmp(de->ext, "ogg") == 0) ct = "audio/ogg";

	char etag[64], last_mod[64];
	snprintf(etag, sizeof(etag), "\"%lld-%lld\"", (long long)de->size, (long long)de->mtime);
	format_http_date(de->mtime, last_mod, sizeof(last_mod));

	const char *eff_range = range_hdr;
	if (eff_range && eff_range[0] && !if_range_matches(if_range_hdr, etag, last_mod)) {
		eff_range = NULL;
	}

	parsed_range pr = parse_byte_range(eff_range, de->size);
	if (pr.kind == -1) {
		char cr[96];
		snprintf(cr, sizeof(cr), "Content-Range: bytes */%lld", (long long)de->size);
		fb_http_add_header(resp, cr);
		fb_http_add_header(resp, "Accept-Ranges: bytes");
		return fb_music_send_json_cached(resp, 416, "{\"error\":\"Range not satisfiable\"}", NULL);
	}

	int64_t start = 0;
	int64_t end = de->size - 1;
	int status = 200;
	if (pr.kind == 1) {
		start = pr.start;
		end = pr.end;
		if (end - start + 1 > (int64_t)DISK_RANGE_WINDOW) {
			end = start + (int64_t)DISK_RANGE_WINDOW - 1;
		}
		status = 206;
	} else if (de->size > (int64_t)MAX_AUDIO_RESP) {
		start = 0;
		end = (int64_t)DISK_RANGE_WINDOW - 1;
		status = 206;
	}

	size_t want = (size_t)(end - start + 1);
	size_t got = want;
	uint8_t *buf = NULL;
	if (!is_head) {
		buf = malloc(want > 0 ? want : 1);
		if (!buf) return fb_music_send_json_cached(resp, 500, "{\"error\":\"Out of memory\"}", NULL);

		FILE *f = fopen(de->file_path, "rb");
		if (!f || (start > 0 && fseeko(f, (off_t)start, SEEK_SET) != 0)) {
			if (f) fclose(f);
			free(buf);
			return 0;
		}
		got = fread(buf, 1, want, f);
		fclose(f);
		if (got == 0) {
			free(buf);
			return 0;
		}
	}

	resp->status = status;
	snprintf(resp->content_type, sizeof(resp->content_type), "%s", ct);
	fb_http_add_header(resp, "Accept-Ranges: bytes");
	fb_http_add_header(resp, "Cache-Control: private, max-age=3600");
	char etag_hdr[96];
	snprintf(etag_hdr, sizeof(etag_hdr), "ETag: %s", etag);
	fb_http_add_header(resp, etag_hdr);
	if (last_mod[0]) {
		char lm_hdr[96];
		snprintf(lm_hdr, sizeof(lm_hdr), "Last-Modified: %s", last_mod);
		fb_http_add_header(resp, lm_hdr);
	}
	if (status == 206) {
		char cr[96];
		snprintf(cr, sizeof(cr), "Content-Range: bytes %lld-%lld/%lld",
		         (long long)start, (long long)(start + (int64_t)got - 1), (long long)de->size);
		fb_http_add_header(resp, cr);
	}
	if (is_head) {
		fb_http_set_body(resp, "", 0);
	} else {
		fb_http_set_body(resp, buf, got);
		free(buf);
	}
	return 1;
}

/* ---- Route 1: GET /api/music/health ---- */

static int handle_health(hw_app_http_resp *resp) {
	disk_ensure_ready();
	pthread_mutex_lock(&g_st_mu);
	size_t cand_n = 0, st_n = 0;
	for (size_t i = 0; i < CAND_CACHE_SLOTS; i++) if (g_cand_cache[i].active) cand_n++;
	for (size_t i = 0; i < STREAM_CACHE_SLOTS; i++) if (g_stream_cache[i].active) st_n++;
	int64_t dh = g_cnt_disk_hits, ih = g_cnt_innertube_hits;
	int64_t yh = g_cnt_ytdlp_hits, sh = g_cnt_soundcloud_hits, fo = g_cnt_failovers;
	int yt_blocked = (now_sec() < g_youtube_blocked_until);
	char last_err[168];
	snprintf(last_err, sizeof(last_err), "%s", g_last_error);
	pthread_mutex_unlock(&g_st_mu);

	pthread_mutex_lock(&g_disk_mu);
	int d_en = !g_disk_disabled;
	size_t d_files = g_disk_count;
	int64_t d_bytes = g_disk_total_bytes;
	int64_t d_max = g_disk_max_bytes;
	pthread_mutex_unlock(&g_disk_mu);

	const char *ytdlp_src = "path";
	(void)resolve_ytdlp_bin(&ytdlp_src);
	const char *proxy = getenv("MUSIC_PROXY_URL");
	const char *cookies = getenv("YT_DLP_COOKIES");

	m_sb out;
	m_sb_init(&out, 512);
	m_sb_appendf(&out,
	             "{\"status\":\"ok\",\"lastfm\":%s,\"caches\":{"
	             "\"videos\":%zu,\"streams\":%zu,"
	             "\"disk\":{\"files\":%zu,\"bytes\":%lld,\"maxBytes\":%lld,\"enabled\":%s},"
	             "\"hits\":{\"diskHits\":%lld,\"innertubeHits\":%lld,\"ytDlpHits\":%lld,"
	             "\"soundcloudHits\":%lld,\"failovers\":%lld},"
	             "\"ytDlp\":\"%s\",\"hasProxy\":%s,\"hasCookies\":%s,\"youtubeBlocked\":%s,"
	             "\"lastError\":",
	             fb_music_has_lastfm_key(NULL, 0) ? "true" : "false",
	             cand_n, st_n,
	             d_files, (long long)d_bytes, (long long)d_max, d_en ? "true" : "false",
	             (long long)dh, (long long)ih, (long long)yh, (long long)sh, (long long)fo,
	             ytdlp_src,
	             (proxy && proxy[0]) ? "true" : "false",
	             (cookies && cookies[0]) ? "true" : "false",
	             yt_blocked ? "true" : "false");
	m_sb_append_json_str_or_null(&out, last_err);
	m_sb_append(&out, "}}");
	fb_music_send_json_cached(resp, out.oom ? 500 : 200,
	                          out.oom ? "{\"error\":\"Out of memory\"}" : out.data, NULL);
	m_sb_free(&out);
	return 1;
}

/* ---- Route 2: GET / HEAD /api/music/playback/<id> ---- */

static int64_t extract_clen_from_url(const char *u) {
	const char *p = strstr(u, "clen=");
	if (!p) return 0;
	return strtoll(p + 5, NULL, 10);
}

static int probe_stream_size(const yt_stream_slot *stream, int64_t *size_out) {
	if (stream->content_length > 0) {
		*size_out = stream->content_length;
		return 1;
	}
	int64_t cl = extract_clen_from_url(stream->url);
	if (cl > 0) {
		*size_out = cl;
		return 1;
	}
	char ua_hdr[300];
	snprintf(ua_hdr, sizeof(ua_hdr), "User-Agent: %s",
	         stream->user_agent[0] ? stream->user_agent : VISIONOS_UA);
	const char *hdrs[2] = { ua_hdr, "Range: bytes=0-0" };
	fb_music_http_resp hr;
	if (fb_music_http_request("GET", stream->url, hdrs, 2, NULL, 0, 4096, 8, &hr) == 0 &&
	    parse_content_range_total(hr.content_range, size_out)) {
		fb_music_http_resp_free(&hr);
		return 1;
	}
	fb_music_http_resp_free(&hr);
	return 0;
}

static int serve_upstream_stream(const yt_stream_slot *stream, const char *disk_key,
                                 const char *range_hdr, int is_head, hw_app_http_resp *resp) {
	char ua_hdr[300];
	snprintf(ua_hdr, sizeof(ua_hdr), "User-Agent: %s",
	         stream->user_agent[0] ? stream->user_agent : VISIONOS_UA);

	if (range_hdr && range_hdr[0]) {
		int64_t known_size = stream->content_length > 0 ? stream->content_length
		                                                : extract_clen_from_url(stream->url);
		parsed_range pr = parse_byte_range(range_hdr, known_size);
		int suffix_fallback = 0;
		if (pr.kind == -1 && is_suffix_range_hdr(range_hdr) && known_size <= 0) {
			if (probe_stream_size(stream, &known_size)) {
				pr = parse_byte_range(range_hdr, known_size);
			} else {
				/* Matches stream-range.ts: if stream size cannot be probed, fall back to bytes=0-. */
				suffix_fallback = 1;
				pr.kind = 1;
				pr.start = 0;
				pr.end = -1;
				pr.open_ended = 1;
			}
		}
		if (pr.kind == -1 && !suffix_fallback) {
			char cr[96];
			snprintf(cr, sizeof(cr), "Content-Range: bytes */%lld",
			         (long long)(known_size > 0 ? known_size : 0));
			fb_http_add_header(resp, cr);
			fb_http_add_header(resp, "Accept-Ranges: bytes");
			fb_music_send_json_cached(resp, 416, "{\"error\":\"Range not satisfiable\"}", NULL);
			return 2; /* 416 already sent */
		}
		int64_t req_start = pr.kind == 1 ? pr.start : 0;
		int64_t req_end = pr.kind == 1 ? pr.end : -1;
		if (req_end < 0 || req_end - req_start + 1 > (int64_t)CHUNK_BYTES) {
			req_end = req_start + (int64_t)CHUNK_BYTES - 1;
		}
		if (known_size > 0 && req_end >= known_size) req_end = known_size - 1;

		char r_hdr[96];
		snprintf(r_hdr, sizeof(r_hdr), "Range: bytes=%lld-%lld",
		         (long long)req_start, (long long)req_end);
		const char *hdrs[2] = { ua_hdr, r_hdr };
		fb_music_http_resp hr;
		if (fb_music_http_request("GET", stream->url, hdrs, 2, NULL, 0,
		                          CHUNK_BYTES + 8192U, 15, &hr) != 0 ||
		    hr.status < 200 || hr.status >= 300 || !hr.body ||
		    !is_playable_audio_ct(hr.content_type)) {
			fb_music_http_resp_free(&hr);
			return 0;
		}

		int64_t tot = known_size;
		int64_t cr_tot = 0;
		if (parse_content_range_total(hr.content_range, &cr_tot)) tot = cr_tot;

		start_bg_fill(disk_key, stream);

		int resp_status = (hr.status == 206 || tot > 0) ? 206 : 200;
		resp->status = resp_status;
		snprintf(resp->content_type, sizeof(resp->content_type), "%s", stream->content_type);
		fb_http_add_header(resp, "Accept-Ranges: bytes");
		fb_http_add_header(resp, "Cache-Control: private, max-age=3600");
		if (resp_status == 206) {
			char cr[160];
			if (hr.content_range[0]) {
				snprintf(cr, sizeof(cr), "Content-Range: %s", hr.content_range);
			} else if (tot > 0) {
				snprintf(cr, sizeof(cr), "Content-Range: bytes %lld-%lld/%lld",
				         (long long)req_start,
				         (long long)(req_start + (int64_t)hr.body_len - 1),
				         (long long)tot);
			} else {
				snprintf(cr, sizeof(cr), "Content-Range: bytes %lld-%lld/*",
				         (long long)req_start,
				         (long long)(req_start + (int64_t)hr.body_len - 1));
			}
			fb_http_add_header(resp, cr);
		}
		if (is_head) {
			fb_http_set_body(resp, "", 0);
		} else {
			fb_http_set_body(resp, hr.body, hr.body_len);
		}
		fb_music_http_resp_free(&hr);
		return 1;
	}

	/* Full 200 GET in bounded 1 MiB chunks */
	m_sb full;
	m_sb_init(&full, 256U * 1024U);
	int64_t total_size = stream->content_length > 0 ? stream->content_length
	                                                : extract_clen_from_url(stream->url);
	int ok = 1;
	while (full.len < MAX_AUDIO_RESP) {
		size_t end = full.len + CHUNK_BYTES - 1;
		if (end >= MAX_AUDIO_RESP) end = MAX_AUDIO_RESP - 1;
		if (total_size > 0 && (int64_t)end >= total_size) end = (size_t)(total_size - 1);
		char r_hdr[96];
		snprintf(r_hdr, sizeof(r_hdr), "Range: bytes=%zu-%zu", full.len, end);
		const char *hdrs[2] = { ua_hdr, r_hdr };
		fb_music_http_resp hr;
		if (fb_music_http_request("GET", stream->url, hdrs, 2, NULL, 0,
		                          CHUNK_BYTES + 8192U, 15, &hr) != 0 ||
		    hr.status < 200 || hr.status >= 300 || !hr.body || hr.body_len == 0 ||
		    !is_playable_audio_ct(hr.content_type)) {
			fb_music_http_resp_free(&hr);
			ok = (full.len > 0);
			break;
		}
		int64_t cr_tot = 0;
		if (parse_content_range_total(hr.content_range, &cr_tot)) total_size = cr_tot;
		m_sb_append_n(&full, (const char *)hr.body, hr.body_len);
		int st = hr.status;
		fb_music_http_resp_free(&hr);
		if (full.oom) {
			ok = 0;
			break;
		}
		if (st == 200) break;
		if (total_size > 0 && (int64_t)full.len >= total_size) break;
	}
	if (!ok || full.len == 0) {
		m_sb_free(&full);
		return 0;
	}
	if (total_size <= 0 || (int64_t)full.len * 100 >= total_size * 98) {
		disk_put_bytes(disk_key, stream->ext, (const uint8_t *)full.data, full.len);
	}
	resp->status = 200;
	snprintf(resp->content_type, sizeof(resp->content_type), "%s", stream->content_type);
	fb_http_add_header(resp, "Accept-Ranges: bytes");
	fb_http_add_header(resp, "Cache-Control: private, max-age=3600");
	if (is_head) {
		fb_http_set_body(resp, "", 0);
	} else {
		fb_http_set_body(resp, full.data, full.len);
	}
	m_sb_free(&full);
	return 1;
}

static int handle_playback(const hw_app_http_req *req, const char *raw_id, int is_head, hw_app_http_resp *resp) {
	char id[128];
	fb_music_url_decode(raw_id, id, sizeof(id), 0);
	if (!id[0]) return fb_music_send_json_cached(resp, 400, "{\"error\":\"Missing track ID\"}", NULL);

	char title[256] = { 0 }, artist[256] = { 0 }, exp_s[16] = { 0 }, dur_s[16] = { 0 };
	char warm_s[16] = { 0 }, fresh_s[16] = { 0 };
	(void)fb_query_param(req->query, "title", title, sizeof(title));
	(void)fb_query_param(req->query, "artist", artist, sizeof(artist));
	(void)fb_query_param(req->query, "explicit", exp_s, sizeof(exp_s));
	(void)fb_query_param(req->query, "dur", dur_s, sizeof(dur_s));
	(void)fb_query_param(req->query, "warm", warm_s, sizeof(warm_s));
	(void)fb_query_param(req->query, "fresh", fresh_s, sizeof(fresh_s));
	fb_music_trim(title);
	fb_music_trim(artist);

	int explicit_flag = (strcmp(exp_s, "1") == 0);
	int duration_sec = atoi(dur_s);
	int warm = (strcmp(warm_s, "1") == 0);
	int fresh = (strcmp(fresh_s, "1") == 0);

	/* Check catalog/Last.fm IDs BEFORE 11-char YouTube IDs so 11-digit numeric IDs never collide. */
	int is_cat = is_catalog_id(id);
	int is_vid = !is_cat && is_valid_video_id(id);

	char disk_key[256];
	if (is_vid) {
		snprintf(disk_key, sizeof(disk_key), "%s", id);
	} else if (title[0] && artist[0]) {
		char na[100], nt[100];
		fb_music_norm_ascii(artist, na, sizeof(na), 0);
		fb_music_norm_ascii(title, nt, sizeof(nt), 0);
		snprintf(disk_key, sizeof(disk_key), "%s_%s_%d", na, nt, explicit_flag ? 1 : 0);
	} else {
		snprintf(disk_key, sizeof(disk_key), "%s", id);
	}
	char sc_disk_key[272];
	snprintf(sc_disk_key, sizeof(sc_disk_key), "sc_%.250s", disk_key);

	const char *range_hdr = fb_http_get_header(req, "Range");
	const char *if_range_hdr = fb_http_get_header(req, "If-Range");
	if (!fresh) {
		disk_entry de;
		if (disk_get(disk_key, &de) || disk_get(sc_disk_key, &de)) {
			if (warm) {
				resp->status = 204;
				fb_http_set_body(resp, "", 0);
				return 1;
			}
			if (serve_disk_entry(&de, range_hdr, if_range_hdr, is_head, resp)) {
				return 1;
			}
		}
	}

	/* Build candidate videoId list */
	char cands[5][16];
	size_t cand_n = 0;
	if (is_vid) {
		snprintf(cands[cand_n++], 16, "%.15s", id);
	} else if (is_cat || (title[0] && artist[0])) {
		if (!title[0] || !artist[0]) {
			/* Lookup iTunes track metadata */
			const char *lookup_id = (strncmp(id, "dz-", 3) == 0) ? (id + 3) : id;
			char iurl[192];
			snprintf(iurl, sizeof(iurl), "https://itunes.apple.com/lookup?id=%s&entity=song", lookup_id);
			const char *ih[1] = { "Accept: application/json" };
			fb_music_http_resp ihr;
			if (fb_music_http_request("GET", iurl, ih, 1, NULL, 0, 512U * 1024U, 8, &ihr) == 0 &&
			    ihr.status >= 200 && ihr.status < 300 && ihr.body) {
				mj_val *ir = mj_parse((const char *)ihr.body, ihr.body_len);
				const mj_val *res = mj_obj_get(ir, "results");
				for (size_t i = 0; i < mj_arr_len(res); i++) {
					const mj_val *it = mj_arr_get(res, i);
					if (strcmp(mj_str(mj_obj_get(it, "wrapperType"), ""), "track") == 0) {
						snprintf(title, sizeof(title), "%s", mj_str(mj_obj_get(it, "trackName"), ""));
						snprintf(artist, sizeof(artist), "%s", mj_str(mj_obj_get(it, "artistName"), ""));
						break;
					}
				}
				mj_free(ir);
			}
			fb_music_http_resp_free(&ihr);
		}
		if (title[0] && artist[0]) {
			cand_n = find_youtube_matches(title, artist, explicit_flag, duration_sec, cands);
		}
	}

	if (warm) {
		if (!is_youtube_cooled_down() && cand_n > 0) {
			yt_stream_slot stream;
			int bot_blk = 0, busy = 0;
			if (resolve_stream_for_video(cands[0], 0, 0, &stream, &bot_blk, &busy)) {
				start_bg_fill(disk_key, &stream);
			} else {
				mark_video_failed(cands[0]);
			}
		}
		resp->status = 204;
		fb_http_set_body(resp, "", 0);
		return 1;
	}

	/* Prefer non-failed candidates, falling back to all candidates if every one failed. */
	char try_ids[5][16];
	size_t try_n = 0;
	for (size_t i = 0; i < cand_n; i++) {
		if (!is_video_failed(cands[i])) snprintf(try_ids[try_n++], 16, "%s", cands[i]);
	}
	if (try_n == 0) {
		for (size_t i = 0; i < cand_n; i++) snprintf(try_ids[try_n++], 16, "%s", cands[i]);
	}

	size_t max_tries = try_n > 3 ? 3 : try_n;
	if (!is_youtube_cooled_down()) {
		for (size_t ci = 0; ci < max_tries; ci++) {
			const char *vid = try_ids[ci];
			if (ci > 0) {
				pthread_mutex_lock(&g_st_mu);
				g_cnt_failovers++;
				pthread_mutex_unlock(&g_st_mu);
			}
			yt_stream_slot stream;
			int bot_blk = 0, busy = 0;
			if (!resolve_stream_for_video(vid, fresh && ci == 0, 0, &stream, &bot_blk, &busy)) {
				if (busy) {
					return fb_music_send_json_cached(resp, 503,
					                                 "{\"error\":\"The music server is busy, try again in a moment\"}",
					                                 NULL);
				}
				mark_video_failed(vid);
				if (bot_blk) break;
				continue;
			}

			int served = serve_upstream_stream(&stream, disk_key, range_hdr, is_head, resp);
			if (served > 0) return 1;

			/* If Innertube's CDN URL failed upstream (e.g. 403 on datacenter IP), fall through to yt-dlp. */
			if (stream.source == STREAM_SRC_INNERTUBE) {
				if (resolve_stream_for_video(vid, 1, 1, &stream, &bot_blk, &busy)) {
					served = serve_upstream_stream(&stream, disk_key, range_hdr, is_head, resp);
					if (served > 0) return 1;
				} else if (busy) {
					return fb_music_send_json_cached(resp, 503,
					                                 "{\"error\":\"The music server is busy, try again in a moment\"}",
					                                 NULL);
				}
			}

			mark_video_failed(vid);
			if (bot_blk) break;
		}
	}

	/* Cross-source fallback: SoundCloud progressive HTTP audio via yt-dlp execvp. */
	if (title[0] && artist[0]) {
		pthread_mutex_lock(&g_st_mu);
		g_cnt_failovers++;
		pthread_mutex_unlock(&g_st_mu);
		yt_stream_slot sc_stream;
		if (resolve_via_soundcloud(title, artist, duration_sec, &sc_stream)) {
			int served = serve_upstream_stream(&sc_stream, sc_disk_key, range_hdr, is_head, resp);
			if (served > 0) return 1;
		}
	}

	if (cand_n == 0 && !title[0]) {
		return fb_music_send_json_cached(resp, 404, "{\"error\":\"Could not resolve track\"}", NULL);
	}
	return fb_music_send_json_cached(resp, 502, "{\"error\":\"Audio stream unavailable\"}", NULL);
}

/* ---- Route 3: GET /api/music/plays ---- */

static void core_song_title(const char *s, char *out, size_t cap) {
	char tmp[256];
	size_t n = 0;
	int in_br = 0;
	for (const char *p = s ? s : ""; *p && n + 1 < sizeof(tmp); p++) {
		if (*p == '(' || *p == '[') {
			in_br++;
			continue;
		}
		if ((*p == ')' || *p == ']') && in_br > 0) {
			in_br--;
			continue;
		}
		if (!in_br) tmp[n++] = *p;
	}
	tmp[n] = '\0';
	/* Strip trailing "feat." / "ft." credits. */
	for (char *p = tmp; *p; p++) {
		int left_ok = (p == tmp || !isalnum((unsigned char)p[-1]));
		if (left_ok && (strncasecmp(p, "feat.", 5) == 0 || strncasecmp(p, "feat ", 5) == 0 ||
		                strncasecmp(p, "ft.", 3) == 0 || strncasecmp(p, "ft ", 3) == 0)) {
			*p = '\0';
			break;
		}
	}
	fb_music_norm_ascii(tmp, out, cap, 1);
}

static void channel_key(const char *s, char *out, size_t cap) {
	char tmp[128];
	fb_music_norm_ascii(s, tmp, sizeof(tmp), 0);
	size_t n = strlen(tmp);
	if (n > 8 && strncmp(tmp, "official", 8) == 0) {
		memmove(tmp, tmp + 8, n - 7);
		n -= 8;
	}
	if (n > 5 && strcmp(tmp + n - 5, "topic") == 0) n -= 5;
	else if (n > 4 && strcmp(tmp + n - 4, "vevo") == 0) n -= 4;
	else if (n > 8 && strcmp(tmp + n - 8, "official") == 0) n -= 8;
	else if (n > 5 && strcmp(tmp + n - 5, "music") == 0) n -= 5;
	else if (n > 2 && strcmp(tmp + n - 2, "tv") == 0) n -= 2;
	tmp[n] = '\0';
	snprintf(out, cap, "%s", tmp);
}

static char *st_cache_get(st_json_slot *slots, const char *key) {
	char *res = NULL;
	int64_t now = now_sec();
	pthread_mutex_lock(&g_st_mu);
	for (size_t i = 0; i < INFO_ST_SLOTS; i++) {
		if (slots[i].active && strcmp(slots[i].key, key) == 0 &&
		    now - slots[i].at_sec < slots[i].ttl_sec && slots[i].json) {
			res = fb_music_strdup(slots[i].json);
			break;
		}
	}
	pthread_mutex_unlock(&g_st_mu);
	return res;
}

static void st_cache_put(st_json_slot *slots, const char *key, const char *json, int64_t ttl) {
	int64_t now = now_sec();
	pthread_mutex_lock(&g_st_mu);
	size_t slot = 0;
	int64_t oldest = INT64_MAX;
	for (size_t i = 0; i < INFO_ST_SLOTS; i++) {
		if (!slots[i].active || strcmp(slots[i].key, key) == 0) {
			slot = i;
			break;
		}
		if (slots[i].at_sec < oldest) {
			oldest = slots[i].at_sec;
			slot = i;
		}
	}
	free(slots[slot].json);
	slots[slot].active = 1;
	snprintf(slots[slot].key, sizeof(slots[slot].key), "%s", key);
	slots[slot].json = fb_music_strdup(json);
	slots[slot].at_sec = now;
	slots[slot].ttl_sec = ttl;
	pthread_mutex_unlock(&g_st_mu);
}

static int handle_plays(const hw_app_http_req *req, hw_app_http_resp *resp) {
	char title[256] = { 0 }, artist[256] = { 0 };
	if (!fb_query_param(req->query, "title", title, sizeof(title)) ||
	    !fb_query_param(req->query, "artist", artist, sizeof(artist))) {
		return fb_music_send_json_cached(resp, 400, "{\"error\":\"title and artist are required\"}", NULL);
	}
	fb_music_trim(title);
	fb_music_trim(artist);
	if (!title[0] || !artist[0]) {
		return fb_music_send_json_cached(resp, 400, "{\"error\":\"title and artist are required\"}", NULL);
	}

	char ckey[256];
	snprintf(ckey, sizeof(ckey), "plays:%.110s|%.110s", artist, title);
	for (char *p = ckey; *p; p++) *p = (char)tolower((unsigned char)*p);
	char *cached = st_cache_get(g_plays_cache, ckey);
	if (cached) {
		int is_hit = (strstr(cached, "\"plays\":null") == NULL);
		fb_music_send_json_cached(resp, 200, cached, is_hit ? "public, max-age=3600" : "no-store");
		free(cached);
		return 1;
	}

	char want_core[256];
	core_song_title(title, want_core, sizeof(want_core));
	if (!want_core[0]) {
		return fb_music_send_json_cached(resp, 200,
		                                 "{\"plays\":null,\"uploads\":null,\"official\":null,\"source\":null}",
		                                 "no-store");
	}

	char ac[8][128];
	size_t ac_n = split_artist_credits(artist, ac, 8);
	char artist_keys[8][128];
	size_t ak_n = 0;
	for (size_t i = 0; i < ac_n; i++) {
		channel_key(ac[i], artist_keys[ak_n], 128);
		if (strlen(artist_keys[ak_n]) >= 2) ak_n++;
	}

	yt_video all[30];
	m_sb q;
	m_sb_init(&q, 256);
	m_sb_appendf(&q, "%s %s", artist, title);
	size_t n = yt_innertube_search(q.data, all, 15);
	m_sb_free(&q);
	m_sb_init(&q, 256);
	m_sb_appendf(&q, "%s %s official audio", artist, title);
	n += yt_innertube_search(q.data, all + n, 15);
	m_sb_free(&q);

	static const char *const k_ver_words[] = {
		"live", "remix", "chopped", "screwed", "sped", "slowed", "reverb",
		"nightcore", "8d", "instrumental", "acapella", "a cappella", "karaoke",
		"cover", "reaction", "loop", "hour", "extended", "mashup", "432hz",
		"clean", "edit", "acoustic", "demo", "snippet", "teaser", "trailer",
		"behind the scenes", "bass boosted", "tiktok", "performance", "session",
		"sessions", "concert", "tour", "festival", "unplugged", "rehearsal",
		"tiny desk", "mtv", "ema", "vmas", "bet", "grammys", "awards", "mama", "snl"
	};
	size_t n_ver = sizeof(k_ver_words) / sizeof(k_ver_words[0]);

	char artist_first[64] = { 0 };
	char artist_core[128] = { 0 };
	core_song_title(artist, artist_core, sizeof(artist_core));
	const char *asp = strchr(artist_core, ' ');
	size_t afl = asp ? (size_t)(asp - artist_core) : strlen(artist_core);
	if (afl >= sizeof(artist_first)) afl = sizeof(artist_first) - 1;
	memcpy(artist_first, artist_core, afl);
	artist_first[afl] = '\0';

	int64_t official_sum = 0;
	size_t official_cnt = 0;
	int64_t fan_best = 0;
	for (size_t i = 0; i < n; i++) {
		int dup = 0;
		for (size_t j = 0; j < i; j++) {
			if (strcmp(all[j].id, all[i].id) == 0) {
				dup = 1;
				break;
			}
		}
		if (dup || all[i].seconds > 900 || strstr(all[i].title, " @ ") != NULL) continue;
		char vt[256];
		core_song_title(all[i].title, vt, sizeof(vt));
		if (strstr(vt, want_core) == NULL) continue;

		/* Reject version words (live, remix, slowed, etc.) unless present in the song's own title. */
		int bad_ver = 0;
		for (size_t vi = 0; vi < n_ver; vi++) {
			if (fb_music_contains_word_ci(all[i].title, k_ver_words[vi]) &&
			    !fb_music_contains_word_ci(title, k_ver_words[vi])) {
				bad_ver = 1;
				break;
			}
		}
		if (bad_ver) continue;

		char ch[128];
		channel_key(all[i].author, ch, sizeof(ch));
		int by_artist = 0;
		for (size_t k = 0; k < ak_n; k++) {
			if (strcmp(ch, artist_keys[k]) == 0) {
				by_artist = 1;
				break;
			}
		}
		if (by_artist && all[i].views > 0) {
			official_sum += all[i].views;
			official_cnt++;
		} else if (all[i].views > fan_best &&
		           (by_artist || (artist_first[0] && strstr(vt, artist_first) != NULL))) {
			fan_best = all[i].views;
		}
	}

	char json[256];
	int hit = (official_cnt > 0 || fan_best > 0);
	if (official_cnt > 0) {
		snprintf(json, sizeof(json),
		         "{\"plays\":%lld,\"uploads\":%zu,\"official\":true,\"source\":\"youtube\"}",
		         (long long)official_sum, official_cnt);
	} else if (fan_best > 0) {
		snprintf(json, sizeof(json),
		         "{\"plays\":%lld,\"uploads\":1,\"official\":false,\"source\":\"youtube\"}",
		         (long long)fan_best);
	} else {
		snprintf(json, sizeof(json),
		         "{\"plays\":null,\"uploads\":null,\"official\":null,\"source\":null}");
	}

	st_cache_put(g_plays_cache, ckey, json, hit ? STAT_TTL_SEC : STAT_MISS_TTL_SEC);
	return fb_music_send_json_cached(resp, 200, json, hit ? "public, max-age=3600" : "no-store");
}

/* ---- Route 4 & 5: /api/music/music-video & /api/music/artist-videos ---- */

static double score_mv_song(const yt_video *v, const char *title_in, const char *artist_in) {
	static const char *const k_vlabel[] = {
		"official video", "official music video", "official hd video",
		"official 4k video", "music video", "official mv", "video oficial"
	};
	static const char *const k_notvid[] = { "official audio", "audio", "lyric", "lyrics", "lyric video", "visualizer", "visualiser", "full album", "static" };
	static const char *const k_fan[] = { "unofficial", "un official", "fan made", "fanmade" };
	static const char *const k_off[] = { "live", "remix", "sped up", "slowed", "reverb", "nightcore", "karaoke", "cover" };
	static const char *const k_extra[] = { "behind the scenes", "bts", "making of", "interview", "trailer", "dance practice", "choreography" };

	char title[256], author[128], song[256];
	fb_music_norm_ascii(v->title, title, sizeof(title), 1);
	fb_music_norm_ascii(v->author, author, sizeof(author), 1);
	fb_music_norm_ascii(title_in, song, sizeof(song), 1);

	char twords[32][48], swords[24][48];
	size_t tn = split_norm_words(v->title, twords, 32, 0);
	size_t sn = split_norm_words(title_in, swords, 24, 1);
	size_t hits = 0;
	for (size_t i = 0; i < sn; i++) {
		if (word_in_set(swords[i], twords, tn)) hits++;
	}
	if ((double)hits / (double)(sn > 0 ? sn : 1) < 0.75) return -100.0;

	int labeled = has_phrase_list(title, k_vlabel, sizeof(k_vlabel) / sizeof(k_vlabel[0]));
	size_t al = strlen(author);
	if (al >= 6 && strcmp(author + al - 6, " topic") == 0) return -100.0;
	if (!labeled && has_phrase_list(title, k_notvid, sizeof(k_notvid) / sizeof(k_notvid[0]))) return -100.0;
	if (has_phrase_list(title, k_fan, sizeof(k_fan) / sizeof(k_fan[0]))) return -100.0;

	char ac[8][128];
	size_t ac_n = split_artist_credits(artist_in, ac, 8);
	int official = 0, vevo = (strstr(author, "vevo") != NULL);
	for (size_t i = 0; i < ac_n; i++) {
		char a_c[128], a_off[140], a_vevo[140];
		fb_music_norm_ascii(ac[i], a_c, sizeof(a_c), 0);
		snprintf(a_off, sizeof(a_off), "%.127s official", ac[i]);
		snprintf(a_vevo, sizeof(a_vevo), "%.127svevo", a_c);
		char auth_c[128];
		fb_music_norm_ascii(author, auth_c, sizeof(auth_c), 0);
		if (strcmp(author, ac[i]) == 0 || strcmp(author, a_off) == 0 || strcmp(auth_c, a_vevo) == 0) {
			official = 1;
		}
	}
	if (!labeled && !vevo && !official) return -100.0;

	double s = ((double)hits / (double)(sn > 0 ? sn : 1)) * 40.0;
	if (official) s += 40.0;
	else if (vevo) s += 25.0;
	if (labeled) s += 30.0;
	if (has_phrase_list(title, k_off, sizeof(k_off) / sizeof(k_off[0]))) s -= 50.0;
	if (has_phrase_list(title, k_extra, sizeof(k_extra) / sizeof(k_extra[0]))) s -= 60.0;
	return s;
}

static int handle_music_video(const hw_app_http_req *req, hw_app_http_resp *resp) {
	char title[256] = { 0 }, artist[256] = { 0 };
	if (!fb_query_param(req->query, "title", title, sizeof(title)) ||
	    !fb_query_param(req->query, "artist", artist, sizeof(artist))) {
		return fb_music_send_json_cached(resp, 400, "{\"error\":\"title and artist are required\"}", NULL);
	}
	fb_music_trim(title);
	fb_music_trim(artist);
	if (!title[0] || !artist[0]) {
		return fb_music_send_json_cached(resp, 400, "{\"error\":\"title and artist are required\"}", NULL);
	}

	char ckey[256];
	snprintf(ckey, sizeof(ckey), "mv:%.110s|%.110s", artist, title);
	for (char *p = ckey; *p; p++) *p = (char)tolower((unsigned char)*p);
	char *cached = st_cache_get(g_mv_cache, ckey);
	if (cached) {
		fb_music_send_json_cached(resp, 200, cached, "public, max-age=3600");
		free(cached);
		return 1;
	}

	m_sb q;
	m_sb_init(&q, 256);
	m_sb_appendf(&q, "%s %s official music video", artist, title);
	yt_video list[15];
	size_t n = yt_innertube_search(q.data, list, 15);
	m_sb_free(&q);

	const yt_video *best = NULL;
	double best_s = 69.9;
	for (size_t i = 0; i < n; i++) {
		double s = score_mv_song(&list[i], title, artist);
		if (s > best_s) {
			best_s = s;
			best = &list[i];
		}
	}

	char json[128];
	if (best) {
		if (best->seconds > 0) {
			snprintf(json, sizeof(json), "{\"videoId\":\"%s\",\"seconds\":%d}", best->id, best->seconds);
		} else {
			snprintf(json, sizeof(json), "{\"videoId\":\"%s\",\"seconds\":null}", best->id);
		}
		st_cache_put(g_mv_cache, ckey, json, STAT_TTL_SEC);
	} else {
		snprintf(json, sizeof(json), "{\"videoId\":null,\"seconds\":null}");
		if (n > 0) st_cache_put(g_mv_cache, ckey, json, STAT_TTL_SEC);
	}
	return fb_music_send_json_cached(resp, 200, json, "public, max-age=3600");
}

static double score_artist_mv(const yt_video *v, const char *artist) {
	static const char *const k_vlabel[] = {
		"official video", "official music video", "official hd video",
		"official 4k video", "music video", "official mv", "video oficial"
	};
	static const char *const k_vdesc[] = { "official video", "official music video", "music video", "directed by", "director" };
	static const char *const k_art_desc[] = { "provided to youtube by", "auto generated by youtube" };
	static const char *const k_notvid[] = { "official audio", "audio", "lyric", "lyrics", "lyric video", "visualizer", "visualiser", "full album", "static" };
	static const char *const k_fan[] = { "unofficial", "un official", "fan made", "fanmade" };
	static const char *const k_off[] = { "live", "remix", "sped up", "slowed", "reverb", "nightcore", "karaoke", "cover" };
	static const char *const k_extra[] = { "behind the scenes", "bts", "making of", "interview", "trailer", "dance practice", "choreography", "vertical" };
	static const char *const k_clean[] = { "clean", "radio edit", "radio version", "censored", "edited", "kidz bop", "family friendly", "no swearing" };
	static const char *const k_comp[] = { "greatest hits", "best songs", "full album", "compilation", "playlist", "all songs", "discography", "mixtape", "megamix" };

	if (!v->title[0]) return -100.0;
	char title[256], author[128], desc[512], a[128], ca[128], cauthor[128], ctitle[256];
	fb_music_norm_ascii(v->title, title, sizeof(title), 1);
	fb_music_norm_ascii(v->author, author, sizeof(author), 1);
	fb_music_norm_ascii(v->desc, desc, sizeof(desc), 1);
	fb_music_norm_ascii(artist, a, sizeof(a), 1);
	fb_music_norm_ascii(artist, ca, sizeof(ca), 0);
	fb_music_norm_ascii(v->author, cauthor, sizeof(cauthor), 0);
	fb_music_norm_ascii(v->title, ctitle, sizeof(ctitle), 0);
	if (!a[0]) return -100.0;

	size_t al = strlen(author);
	if ((al >= 6 && strcmp(author + al - 6, " topic") == 0) ||
	    has_phrase_list(desc, k_art_desc, sizeof(k_art_desc) / sizeof(k_art_desc[0]))) return -100.0;
	int labeled = has_phrase_list(title, k_vlabel, sizeof(k_vlabel) / sizeof(k_vlabel[0]));
	int desc_has_vid = has_phrase_list(desc, k_vdesc, sizeof(k_vdesc) / sizeof(k_vdesc[0]));
	if (!labeled && has_phrase_list(title, k_notvid, sizeof(k_notvid) / sizeof(k_notvid[0]))) return -100.0;
	if (has_phrase_list(title, k_fan, sizeof(k_fan) / sizeof(k_fan[0])) ||
	    has_phrase_list(title, k_off, sizeof(k_off) / sizeof(k_off[0])) ||
	    has_phrase_list(title, k_extra, sizeof(k_extra) / sizeof(k_extra[0])) ||
	    has_phrase_list(title, k_comp, sizeof(k_comp) / sizeof(k_comp[0]))) return -100.0;
	if (v->seconds > 0 && (v->seconds < 60 || v->seconds > 900)) return -100.0;

	char a_off[140], a_mus[140], a_vevo[140];
	snprintf(a_off, sizeof(a_off), "%s official", a);
	snprintf(a_mus, sizeof(a_mus), "%s music", a);
	snprintf(a_vevo, sizeof(a_vevo), "%svevo", ca);
	int official = (strcmp(author, a) == 0 || strcmp(author, a_off) == 0 ||
	                strcmp(author, a_mus) == 0 || (strlen(ca) >= 2 && strcmp(cauthor, a_vevo) == 0));
	int vevo = (strstr(author, "vevo") != NULL);
	int title_has_artist = (strstr(title, a) != NULL || (strlen(ca) >= 4 && strstr(ctitle, ca) != NULL));

	double s = 0.0;
	if (official) s += 75.0;
	else if (vevo && title_has_artist) s += 45.0;
	else if (title_has_artist && (labeled || desc_has_vid)) s += 35.0;
	else return -100.0;

	if (labeled) s += 35.0;
	else if (desc_has_vid) s += 25.0;
	else if (official && strchr(v->title, '-') != NULL && title_has_artist) s += 25.0;
	else if (!vevo) return -100.0;

	if (has_phrase_list(title, k_clean, sizeof(k_clean) / sizeof(k_clean[0]))) s -= 15.0;
	if (v->views > 0) {
		double vb = log10((double)v->views) * 2.2;
		s += vb > 20.0 ? 20.0 : vb;
	}
	return s;
}

/* Strips leading "Artist - " prefix and bracketed "(Official Music Video)" tags. */
static void clean_mv_title(const char *raw_title, const char *artist, char *out, size_t cap) {
	static const char *const k_tag_words[] = {
		"official", "music video", "video oficial", "mv", "hd", "4k", "uhd",
		"hq", "explicit", "clean", "censored", "edited", "radio edit",
		"dirty", "uncensored", "remastered", "remaster", "lyric", "visualizer", "visualiser"
	};
	char tmp[256];
	snprintf(tmp, sizeof(tmp), "%s", raw_title ? raw_title : "");
	fb_music_trim(tmp);

	/* Strip leading "Artist - " prefix if left side matches artist. */
	char norm_art[128];
	fb_music_norm_ascii(artist, norm_art, sizeof(norm_art), 1);
	const char *dash = strstr(tmp, " - ");
	if (dash && strlen(norm_art) > 1) {
		char left[128];
		size_t ll = (size_t)(dash - tmp);
		if (ll >= sizeof(left)) ll = sizeof(left) - 1;
		memcpy(left, tmp, ll);
		left[ll] = '\0';
		char norm_left[128];
		fb_music_norm_ascii(left, norm_left, sizeof(norm_left), 1);
		if (strcmp(norm_left, norm_art) == 0 || strstr(norm_left, norm_art) != NULL) {
			memmove(tmp, dash + 3, strlen(dash + 3) + 1);
			fb_music_trim(tmp);
		}
	}

	/* Strip bracketed (...) / [...] segments that contain video/quality tags. */
	char stripped[256];
	size_t sn = 0;
	for (const char *p = tmp; *p && sn + 1 < sizeof(stripped);) {
		if (*p == '(' || *p == '[') {
			char close = (*p == '(') ? ')' : ']';
			const char *end = strchr(p + 1, close);
			if (end) {
				char inner[128];
				size_t il = (size_t)(end - (p + 1));
				if (il >= sizeof(inner)) il = sizeof(inner) - 1;
				memcpy(inner, p + 1, il);
				inner[il] = '\0';
				if (has_phrase_list(inner, k_tag_words, sizeof(k_tag_words) / sizeof(k_tag_words[0]))) {
					p = end + 1;
					continue;
				}
			}
		}
		stripped[sn++] = *p++;
	}
	stripped[sn] = '\0';
	fb_music_trim(stripped);
	snprintf(out, cap, "%s", stripped[0] ? stripped : (raw_title ? raw_title : ""));
}

static int handle_artist_videos(const hw_app_http_req *req, hw_app_http_resp *resp) {
	char name[256] = { 0 }, lim_s[16] = { 0 };
	if (!fb_query_param(req->query, "name", name, sizeof(name))) {
		return fb_music_send_json_cached(resp, 400, "{\"error\":\"name is required\"}", NULL);
	}
	fb_music_trim(name);
	if (!name[0]) return fb_music_send_json_cached(resp, 400, "{\"error\":\"name is required\"}", NULL);
	int limit = 16;
	if (fb_query_param(req->query, "limit", lim_s, sizeof(lim_s))) {
		int v = atoi(lim_s);
		if (v >= 1 && v <= 24) limit = v;
	}

	char ckey[192];
	snprintf(ckey, sizeof(ckey), "av:%.160s|%d", name, limit);
	for (char *p = ckey + 3; *p; p++) *p = (char)tolower((unsigned char)*p);
	char *cached = st_cache_get(g_av_cache, ckey);
	if (cached) {
		fb_music_send_json_cached(resp, 200, cached, "public, max-age=3600");
		free(cached);
		return 1;
	}

	yt_video all[30];
	m_sb q;
	m_sb_init(&q, 256);
	m_sb_appendf(&q, "%s official music video", name);
	size_t n = yt_innertube_search(q.data, all, 15);
	m_sb_free(&q);
	m_sb_init(&q, 256);
	m_sb_appendf(&q, "%s official video", name);
	n += yt_innertube_search(q.data, all + n, 15);
	m_sb_free(&q);

	yt_scored scored[30];
	size_t sn = 0;
	for (size_t i = 0; i < n; i++) {
		int dup = 0;
		for (size_t j = 0; j < sn; j++) {
			if (strcmp(scored[j].v.id, all[i].id) == 0) {
				dup = 1;
				break;
			}
		}
		if (dup) continue;
		double s = score_artist_mv(&all[i], name);
		if (s >= 70.0) {
			scored[sn].v = all[i];
			scored[sn].s = s;
			sn++;
		}
	}
	if (sn > 1) qsort(scored, sn, sizeof(yt_scored), cmp_yt_scored);

	m_sb out;
	m_sb_init(&out, 2048);
	m_sb_append(&out, "{\"videos\":[");
	char seen_titles[24][128];
	size_t emitted = 0;
	for (size_t i = 0; i < sn && (int)emitted < limit; i++) {
		const yt_video *v = &scored[i].v;
		char clean_t[256], tkey[128];
		clean_mv_title(v->title, name, clean_t, sizeof(clean_t));
		fb_music_norm_ascii(clean_t, tkey, sizeof(tkey), 1);
		if (!tkey[0]) continue;
		int tdup = 0;
		for (size_t j = 0; j < emitted; j++) {
			if (strcmp(seen_titles[j], tkey) == 0) { tdup = 1; break; }
		}
		if (tdup) continue;
		if (emitted < 24) snprintf(seen_titles[emitted], sizeof(seen_titles[emitted]), "%s", tkey);
		if (emitted > 0) m_sb_append(&out, ",");
		m_sb_append(&out, "{\"videoId\":");
		m_sb_append_json_str(&out, v->id);
		m_sb_append(&out, ",\"title\":");
		m_sb_append_json_str(&out, clean_t);
		m_sb_append(&out, ",\"rawTitle\":");
		m_sb_append_json_str(&out, v->title);
		m_sb_append(&out, ",\"channel\":");
		m_sb_append_json_str(&out, v->author[0] ? v->author : name);
		m_sb_append(&out, ",\"thumbnail\":");
		m_sb_append_json_str(&out, v->thumb);
		if (v->seconds > 0) m_sb_appendf(&out, ",\"seconds\":%d", v->seconds);
		else m_sb_append(&out, ",\"seconds\":null");
		if (v->views > 0) m_sb_appendf(&out, ",\"views\":%lld", (long long)v->views);
		else m_sb_append(&out, ",\"views\":null");
		m_sb_append(&out, ",\"ago\":");
		m_sb_append_json_str_or_null(&out, v->ago);
		m_sb_append(&out, "}");
		emitted++;
	}
	m_sb_append(&out, "]}");

	if (!out.oom) {
		if (emitted > 0) st_cache_put(g_av_cache, ckey, out.data, STAT_TTL_SEC);
		fb_music_send_json_cached(resp, 200, out.data,
		                          emitted > 0 ? "public, max-age=3600" : "no-store");
	} else {
		fb_music_send_json_cached(resp, 500, "{\"error\":\"Out of memory\"}", NULL);
	}
	m_sb_free(&out);
	return 1;
}

/* ---- Module lifecycle & HTTP dispatchers ---- */

int fb_music_stream_on_http(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	(void)st;
	const char *path = req->path;
	const char *method = req->method;

	if (strcmp(path, "/api/music/health") == 0) {
		if (strcasecmp(method, "GET") != 0) return fb_music_send_json_cached(resp, 405, "{\"error\":\"Method not allowed\"}", NULL);
		return handle_health(resp);
	}
	if (strncmp(path, "/api/music/playback/", 20) == 0 && path[20] != '\0' && strchr(path + 20, '/') == NULL) {
		int is_head = (strcasecmp(method, "HEAD") == 0);
		if (strcasecmp(method, "GET") != 0 && !is_head) {
			return fb_music_send_json_cached(resp, 405, "{\"error\":\"Method not allowed\"}", NULL);
		}
		return handle_playback(req, path + 20, is_head, resp);
	}
	if (strcmp(path, "/api/music/plays") == 0) {
		if (strcasecmp(method, "GET") != 0) return fb_music_send_json_cached(resp, 405, "{\"error\":\"Method not allowed\"}", NULL);
		return handle_plays(req, resp);
	}
	if (strcmp(path, "/api/music/music-video") == 0) {
		if (strcasecmp(method, "GET") != 0) return fb_music_send_json_cached(resp, 405, "{\"error\":\"Method not allowed\"}", NULL);
		return handle_music_video(req, resp);
	}
	if (strcmp(path, "/api/music/artist-videos") == 0) {
		if (strcasecmp(method, "GET") != 0) return fb_music_send_json_cached(resp, 405, "{\"error\":\"Method not allowed\"}", NULL);
		return handle_artist_videos(req, resp);
	}
	return 0;
}

void fb_music_stream_init(void) {
	pthread_mutex_lock(&g_bg_mu);
	g_shutting_down = 0;
	pthread_mutex_unlock(&g_bg_mu);
}

void fb_music_stream_shutdown(void) {
	pthread_mutex_lock(&g_bg_mu);
	g_shutting_down = 1;
	while (g_bg_active > 0) {
		pthread_cond_wait(&g_bg_cond, &g_bg_mu);
	}
	pthread_mutex_unlock(&g_bg_mu);

	pthread_mutex_lock(&g_st_mu);
	for (size_t i = 0; i < CAND_CACHE_SLOTS; i++) g_cand_cache[i].active = 0;
	for (size_t i = 0; i < STREAM_CACHE_SLOTS; i++) g_stream_cache[i].active = 0;
	for (size_t i = 0; i < FAILED_CACHE_SLOTS; i++) g_failed_cache[i].active = 0;
	for (size_t i = 0; i < INFO_ST_SLOTS; i++) {
		free(g_mv_cache[i].json);
		g_mv_cache[i].json = NULL;
		g_mv_cache[i].active = 0;
		free(g_av_cache[i].json);
		g_av_cache[i].json = NULL;
		g_av_cache[i].active = 0;
		free(g_plays_cache[i].json);
		g_plays_cache[i].json = NULL;
		g_plays_cache[i].active = 0;
	}
	g_visitor_data[0] = '\0';
	g_visitor_at = 0;
	g_youtube_blocked_until = 0;
	g_last_error[0] = '\0';
	pthread_mutex_unlock(&g_st_mu);

	pthread_mutex_lock(&g_disk_mu);
	g_disk_ready = 0;
	g_disk_disabled = 0;
	g_disk_count = 0;
	g_disk_total_bytes = 0;
	g_inflight_count = 0;
	pthread_mutex_unlock(&g_disk_mu);
}

void fb_music_init(void) {
	fb_music_stream_init();
}

void fb_music_shutdown(void) {
	fb_music_stream_shutdown();
	fb_music_catalog_shutdown();
}

int fb_music_on_http(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	if (!st || !req || !req->path || !req->method || !resp) return 0;
	if (strncmp(req->path, "/api/music/", 11) != 0) return 0;
	int rc = fb_music_catalog_on_http(st, req, resp);
	if (rc != 0) return rc;
	rc = fb_music_stream_on_http(st, req, resp);
	if (rc != 0) return rc;
	return 0;
}

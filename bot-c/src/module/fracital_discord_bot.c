/*
 * fracital_discord_bot.c - Hot-reloadable Discord Gateway v10 client for Fracital's
 * presence/activity bot ("On Discord" on about:account, public profiles, and
 * /api/discord/presence).
 *
 * Mirrors src/server/discord-bot.ts in pure C11 + POSIX sockets + OpenSSL TLS +
 * RFC 6455 WebSocket so it lives inside libfracital_bot_features.so and survives
 * zero-downtime HMR reloads.
 */
#define _POSIX_C_SOURCE 200809L

#include "module_internal.h"

#include <arpa/inet.h>
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <netdb.h>
#include <poll.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

#include <openssl/err.h>
#include <openssl/rand.h>
#include <openssl/ssl.h>
#include <openssl/x509v3.h>

#define FB_DC_GATEWAY_URL       "wss://gateway.discord.gg/?v=10&encoding=json"
/* GUILDS (1<<0) | GUILD_MEMBERS (1<<1) | GUILD_VOICE_STATES (1<<7) | GUILD_PRESENCES (1<<8) */
#define FB_DC_INTENTS           ((1 << 0) | (1 << 1) | (1 << 7) | (1 << 8))
#define FB_DC_MAX_ACTIVITIES    5
#define FB_DC_MAX_WS_PAYLOAD    (16U * 1024U * 1024U)
#define FB_DC_MAX_OUTBOX        128

/* ---- String builder (local) ---- */

typedef struct dc_sb {
	char *data;
	size_t len;
	size_t cap;
	int oom;
} dc_sb;

static void dc_sb_init(dc_sb *sb, size_t initial_cap) {
	sb->len = 0;
	sb->cap = (initial_cap > 64) ? initial_cap : 256;
	sb->data = malloc(sb->cap);
	sb->oom = (sb->data == NULL);
	if (sb->data) sb->data[0] = '\0';
}

static void dc_sb_free(dc_sb *sb) {
	free(sb->data);
	sb->data = NULL;
	sb->len = 0;
	sb->cap = 0;
}

static int dc_sb_reserve(dc_sb *sb, size_t extra) {
	if (sb->oom) return -1;
	size_t need = sb->len + extra + 1;
	if (need <= sb->cap) return 0;
	size_t ncap = sb->cap * 2;
	while (ncap < need) ncap *= 2;
	char *nd = realloc(sb->data, ncap);
	if (!nd) {
		sb->oom = 1;
		return -1;
	}
	sb->data = nd;
	sb->cap = ncap;
	return 0;
}

static void dc_sb_append_n(dc_sb *sb, const char *s, size_t n) {
	if (!s || n == 0 || sb->oom) return;
	if (dc_sb_reserve(sb, n) != 0) return;
	memcpy(sb->data + sb->len, s, n);
	sb->len += n;
	sb->data[sb->len] = '\0';
}

static void dc_sb_append(dc_sb *sb, const char *s) {
	if (!s) return;
	dc_sb_append_n(sb, s, strlen(s));
}

static void dc_sb_appendf(dc_sb *sb, const char *fmt, ...) {
	if (sb->oom) return;
	va_list ap, ap2;
	va_start(ap, fmt);
	va_copy(ap2, ap);
	int n = vsnprintf(NULL, 0, fmt, ap);
	va_end(ap);
	if (n < 0) {
		va_end(ap2);
		return;
	}
	if (dc_sb_reserve(sb, (size_t)n) != 0) {
		va_end(ap2);
		return;
	}
	vsnprintf(sb->data + sb->len, sb->cap - sb->len, fmt, ap2);
	va_end(ap2);
	sb->len += (size_t)n;
}

static void dc_sb_append_json_str(dc_sb *sb, const char *s) {
	if (!s) {
		dc_sb_append(sb, "null");
		return;
	}
	dc_sb_append_n(sb, "\"", 1);
	for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
		unsigned char c = *p;
		if (c == '"' || c == '\\') {
			char esc[2] = { '\\', (char)c };
			dc_sb_append_n(sb, esc, 2);
		} else if (c == '\b') {
			dc_sb_append_n(sb, "\\b", 2);
		} else if (c == '\f') {
			dc_sb_append_n(sb, "\\f", 2);
		} else if (c == '\n') {
			dc_sb_append_n(sb, "\\n", 2);
		} else if (c == '\r') {
			dc_sb_append_n(sb, "\\r", 2);
		} else if (c == '\t') {
			dc_sb_append_n(sb, "\\t", 2);
		} else if (c < 0x20) {
			dc_sb_appendf(sb, "\\u%04x", (unsigned)c);
		} else {
			char ch = (char)c;
			dc_sb_append_n(sb, &ch, 1);
		}
	}
	dc_sb_append_n(sb, "\"", 1);
}

/* ---- State data structures ---- */

typedef struct dc_activity {
	int type;
	char name[132];
	char details[204];
	char state[204];
	int has_start;
	int64_t start_ms;
	int has_end;
	int64_t end_ms;
	char image[512];
	char image_text[204];
	char emoji[256];
	char url[512];
} dc_activity;

typedef struct dc_presence_entry {
	char user_id[FB_ID_MAX];
	char status[16];
	dc_activity activities[FB_DC_MAX_ACTIVITIES];
	size_t activity_count;
} dc_presence_entry;

typedef struct dc_voice_entry {
	char user_id[FB_ID_MAX];
	char guild_id[FB_ID_MAX];
	char channel_id[FB_ID_MAX];
	int self_video;
	int self_stream;
	int muted;
	int deafened;
} dc_voice_entry;

typedef struct dc_member_entry {
	char user_id[FB_ID_MAX];
	char *guild_ids; /* heap array [guild_count * FB_ID_MAX] */
	size_t guild_count;
	size_t guild_cap;
} dc_member_entry;

typedef struct dc_id_name_entry {
	char id[FB_ID_MAX];
	char name[128];
} dc_id_name_entry;

typedef struct dc_bot_ctx {
	pthread_mutex_t mu;
	const fb_host_api *host;

	char state[16];      /* "off", "connecting", "ready", "failed" */
	char failure[256];
	char session_id[128];
	char resume_url[256];
	int has_seq;
	int64_t seq;
	int retries;

	dc_id_name_entry *guilds;
	size_t guild_count;
	size_t guild_cap;

	dc_id_name_entry *channels;
	size_t channel_count;
	size_t channel_cap;

	dc_member_entry *members;
	size_t member_count;
	size_t member_cap;

	dc_presence_entry *presences;
	size_t presence_count;
	size_t presence_cap;

	dc_voice_entry *voices;
	size_t voice_count;
	size_t voice_cap;

	char outbox[FB_DC_MAX_OUTBOX][256];
	size_t outbox_count;

	int thread_started;
	volatile int stop_requested;
	pthread_t thread;
	int wake_fds[2];
} dc_bot_ctx;

static dc_bot_ctx g_bot = {
	.mu = PTHREAD_MUTEX_INITIALIZER,
	.state = "off",
	.wake_fds = { -1, -1 }
};

/* ---- Helpers ---- */

static void bot_log(const fb_host_api *host, int level, const char *fmt, ...) {
	if (!host || !host->log_msg) return;
	char buf[512];
	va_list ap;
	va_start(ap, fmt);
	vsnprintf(buf, sizeof(buf), fmt, ap);
	va_end(ap);
	host->log_msg(host->host_ud, level, "%s", buf);
}

static void read_trimmed_bot_token(char *out, size_t out_cap) {
	if (!out || out_cap == 0) return;
	out[0] = '\0';
	const char *raw = getenv("DISCORD_BOT_TOKEN");
	if (!raw) return;
	while (*raw && isspace((unsigned char)*raw)) raw++;
	size_t len = strlen(raw);
	while (len > 0 && isspace((unsigned char)raw[len - 1])) len--;
	if (len == 0) return;
	if (len >= out_cap) len = out_cap - 1;
	memcpy(out, raw, len);
	out[len] = '\0';
}

/* Clip UTF-8 string safely to at most max_bytes bytes without splitting multibyte chars. */
static void clip_str(const char *src, char *dst, size_t dst_cap, size_t max_bytes) {
	if (!dst || dst_cap == 0) return;
	dst[0] = '\0';
	if (!src || !src[0]) return;
	size_t lim = (dst_cap - 1 < max_bytes) ? (dst_cap - 1) : max_bytes;
	size_t len = strlen(src);
	if (len > lim) {
		len = lim;
		while (len > 0 && (((unsigned char)src[len] & 0xC0U) == 0x80U)) {
			len--;
		}
	}
	memcpy(dst, src, len);
	dst[len] = '\0';
}

static int is_digits_only(const char *s) {
	if (!s || !s[0]) return 0;
	for (const char *p = s; *p; p++) {
		if (!isdigit((unsigned char)*p)) return 0;
	}
	return 1;
}

static void set_id_name(dc_id_name_entry **arr, size_t *count, size_t *cap,
                        const char *id, const char *name) {
	if (!id || !id[0]) return;
	for (size_t i = 0; i < *count; i++) {
		if (strcmp((*arr)[i].id, id) == 0) {
			clip_str(name ? name : "", (*arr)[i].name, sizeof((*arr)[i].name), 120);
			return;
		}
	}
	if (*count >= *cap) {
		size_t ncap = (*cap == 0) ? 16 : (*cap * 2);
		dc_id_name_entry *na = realloc(*arr, ncap * sizeof(*na));
		if (!na) return;
		*arr = na;
		*cap = ncap;
	}
	dc_id_name_entry *e = &(*arr)[(*count)++];
	memset(e, 0, sizeof(*e));
	snprintf(e->id, sizeof(e->id), "%s", id);
	clip_str(name ? name : "", e->name, sizeof(e->name), 120);
}

static const char *get_id_name(const dc_id_name_entry *arr, size_t count, const char *id) {
	if (!arr || !id || !id[0]) return "";
	for (size_t i = 0; i < count; i++) {
		if (strcmp(arr[i].id, id) == 0) return arr[i].name;
	}
	return "";
}

static void remove_id_name(dc_id_name_entry *arr, size_t *count, const char *id) {
	if (!arr || !count || !id || !id[0]) return;
	for (size_t i = 0; i < *count; i++) {
		if (strcmp(arr[i].id, id) == 0) {
			(*count)--;
			if (i < *count) arr[i] = arr[*count];
			return;
		}
	}
}

static dc_member_entry *find_member_locked(const char *user_id) {
	if (!user_id || !user_id[0]) return NULL;
	for (size_t i = 0; i < g_bot.member_count; i++) {
		if (strcmp(g_bot.members[i].user_id, user_id) == 0) {
			return &g_bot.members[i];
		}
	}
	return NULL;
}

static void add_member_locked(const char *user_id, const char *guild_id) {
	if (!user_id || !user_id[0] || !guild_id || !guild_id[0]) return;
	dc_member_entry *m = find_member_locked(user_id);
	if (!m) {
		if (g_bot.member_count >= g_bot.member_cap) {
			size_t ncap = (g_bot.member_cap == 0) ? 64 : (g_bot.member_cap * 2);
			dc_member_entry *na = realloc(g_bot.members, ncap * sizeof(*na));
			if (!na) return;
			g_bot.members = na;
			g_bot.member_cap = ncap;
		}
		m = &g_bot.members[g_bot.member_count++];
		memset(m, 0, sizeof(*m));
		snprintf(m->user_id, sizeof(m->user_id), "%s", user_id);
	}
	for (size_t i = 0; i < m->guild_count; i++) {
		if (strcmp(m->guild_ids + i * FB_ID_MAX, guild_id) == 0) return;
	}
	if (m->guild_count >= m->guild_cap) {
		size_t ncap = (m->guild_cap == 0) ? 2 : (m->guild_cap * 2);
		char *ng = realloc(m->guild_ids, ncap * FB_ID_MAX);
		if (!ng) return;
		m->guild_ids = ng;
		m->guild_cap = ncap;
	}
	snprintf(m->guild_ids + m->guild_count * FB_ID_MAX, FB_ID_MAX, "%s", guild_id);
	m->guild_count++;
}

static void remove_presence_locked(const char *user_id) {
	for (size_t i = 0; i < g_bot.presence_count; i++) {
		if (strcmp(g_bot.presences[i].user_id, user_id) == 0) {
			g_bot.presence_count--;
			if (i < g_bot.presence_count) g_bot.presences[i] = g_bot.presences[g_bot.presence_count];
			return;
		}
	}
}

static void remove_voice_locked(const char *user_id, const char *only_guild_id) {
	for (size_t i = 0; i < g_bot.voice_count; i++) {
		if (strcmp(g_bot.voices[i].user_id, user_id) == 0) {
			if (only_guild_id && strcmp(g_bot.voices[i].guild_id, only_guild_id) != 0) {
				return;
			}
			g_bot.voice_count--;
			if (i < g_bot.voice_count) g_bot.voices[i] = g_bot.voices[g_bot.voice_count];
			return;
		}
	}
}

static void drop_member_locked(const char *user_id, const char *guild_id) {
	if (!user_id || !user_id[0] || !guild_id || !guild_id[0]) return;
	for (size_t i = 0; i < g_bot.member_count; i++) {
		dc_member_entry *m = &g_bot.members[i];
		if (strcmp(m->user_id, user_id) != 0) continue;
		for (size_t j = 0; j < m->guild_count; j++) {
			if (strcmp(m->guild_ids + j * FB_ID_MAX, guild_id) == 0) {
				m->guild_count--;
				if (j < m->guild_count) {
					memmove(m->guild_ids + j * FB_ID_MAX,
					        m->guild_ids + m->guild_count * FB_ID_MAX,
					        FB_ID_MAX);
				}
				break;
			}
		}
		if (m->guild_count == 0) {
			remove_presence_locked(user_id);
			free(m->guild_ids);
			g_bot.member_count--;
			if (i < g_bot.member_count) g_bot.members[i] = g_bot.members[g_bot.member_count];
		}
		break;
	}
	remove_voice_locked(user_id, guild_id);
}

static void reset_state_locked(void) {
	for (size_t i = 0; i < g_bot.member_count; i++) {
		free(g_bot.members[i].guild_ids);
	}
	free(g_bot.members);
	g_bot.members = NULL;
	g_bot.member_count = 0;
	g_bot.member_cap = 0;

	free(g_bot.presences);
	g_bot.presences = NULL;
	g_bot.presence_count = 0;
	g_bot.presence_cap = 0;

	free(g_bot.voices);
	g_bot.voices = NULL;
	g_bot.voice_count = 0;
	g_bot.voice_cap = 0;

	free(g_bot.guilds);
	g_bot.guilds = NULL;
	g_bot.guild_count = 0;
	g_bot.guild_cap = 0;

	free(g_bot.channels);
	g_bot.channels = NULL;
	g_bot.channel_count = 0;
	g_bot.channel_cap = 0;

	g_bot.outbox_count = 0;
}

static void queue_outbox_locked(const char *json) {
	if (!json || !json[0] || g_bot.outbox_count >= FB_DC_MAX_OUTBOX) return;
	snprintf(g_bot.outbox[g_bot.outbox_count], sizeof(g_bot.outbox[0]), "%s", json);
	g_bot.outbox_count++;
}

/* ---- Depth-aware JSON traversal helpers ---- */

static const char *dc_skip_ws(const char *p) {
	while (p && (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r')) p++;
	return p;
}

static const char *dc_skip_str(const char *p) {
	if (!p || *p != '"') return NULL;
	p++;
	while (*p) {
		if (*p == '\\') {
			if (!p[1]) return NULL;
			p += 2;
		} else if (*p == '"') {
			return p + 1;
		} else {
			p++;
		}
	}
	return NULL;
}

static const char *dc_skip_val(const char *p) {
	p = dc_skip_ws(p);
	if (!p || !*p) return NULL;
	if (*p == '"') return dc_skip_str(p);
	if (*p == '{' || *p == '[') {
		char open = *p;
		char close = (open == '{') ? '}' : ']';
		int depth = 0;
		while (*p) {
			if (*p == '"') {
				p = dc_skip_str(p);
				if (!p) return NULL;
				continue;
			}
			if (*p == open) depth++;
			else if (*p == close) {
				depth--;
				if (depth == 0) return p + 1;
			}
			p++;
		}
		return NULL;
	}
	const char *start = p;
	while (*p && *p != ',' && *p != '}' && *p != ']' &&
	       *p != ' ' && *p != '\t' && *p != '\n' && *p != '\r') {
		p++;
	}
	return (p > start) ? p : NULL;
}

/* Iterate elements in a JSON array [arr_start .. arr_end). Returns element count, calls cb. */
typedef void (*dc_elem_cb)(const char *elem_start, const char *elem_end, void *ud);

static size_t iterate_json_array(const char *arr_start, const char *arr_end, dc_elem_cb cb, void *ud) {
	if (!arr_start || !arr_end || *arr_start != '[') return 0;
	const char *p = dc_skip_ws(arr_start + 1);
	size_t count = 0;
	while (p && p < arr_end) {
		p = dc_skip_ws(p);
		if (!p || p >= arr_end || *p == ']') break;
		const char *vs = p;
		const char *ve = dc_skip_val(vs);
		if (!ve || ve > arr_end) break;
		count++;
		if (cb) cb(vs, ve, ud);
		p = dc_skip_ws(ve);
		if (p && p < arr_end && *p == ',') {
			p++;
			continue;
		}
		break;
	}
	return count;
}

/* Build asset URL matching src/server/discord-bot.ts:assetUrl(). */
static void build_activity_image_url(const char *img, const char *app_id, char *out, size_t out_cap) {
	out[0] = '\0';
	if (!img || !img[0]) return;
	if (strncmp(img, "mp:", 3) == 0 && img[3] != '\0') {
		snprintf(out, out_cap, "https://media.discordapp.net/%s", img + 3);
	} else if (strncmp(img, "spotify:", 8) == 0 && img[8] != '\0') {
		snprintf(out, out_cap, "https://i.scdn.co/image/%s", img + 8);
	} else if (strncmp(img, "youtube:", 8) == 0 && img[8] != '\0') {
		snprintf(out, out_cap, "https://i.ytimg.com/vi/%s/hqdefault.jpg", img + 8);
	} else if (is_digits_only(img) && app_id && app_id[0]) {
		snprintf(out, out_cap, "https://cdn.discordapp.com/app-assets/%s/%s.png", app_id, img);
	}
}

static void parse_one_activity(const char *obj, dc_activity *act) {
	memset(act, 0, sizeof(*act));
	int64_t type_val = 0;
	if (fb_json_get_int64(obj, "type", &type_val)) {
		act->type = (int)type_val;
	}

	char buf[512];
	if (fb_json_get_string(obj, "name", buf, sizeof(buf))) {
		clip_str(buf, act->name, sizeof(act->name), 128);
	}
	if (fb_json_get_string(obj, "details", buf, sizeof(buf)) && buf[0]) {
		clip_str(buf, act->details, sizeof(act->details), 200);
	}
	if (fb_json_get_string(obj, "state", buf, sizeof(buf)) && buf[0]) {
		clip_str(buf, act->state, sizeof(act->state), 200);
	}
	if (act->type == 1 && fb_json_get_string(obj, "url", buf, sizeof(buf)) &&
	    strncmp(buf, "https://", 8) == 0) {
		snprintf(act->url, sizeof(act->url), "%s", buf);
	}

	char app_id[FB_ID_MAX] = { 0 };
	(void)fb_json_get_string(obj, "application_id", app_id, sizeof(app_id));

	const char *ts_s = NULL, *ts_e = NULL;
	if (fb_json_find_field(obj, "timestamps", &ts_s, &ts_e) && ts_s && *ts_s == '{') {
		int64_t sv = 0, ev = 0;
		if (fb_json_get_int64(ts_s, "start", &sv)) {
			act->has_start = 1;
			act->start_ms = sv;
		}
		if (fb_json_get_int64(ts_s, "end", &ev)) {
			act->has_end = 1;
			act->end_ms = ev;
		}
	}

	const char *as_s = NULL, *as_e = NULL;
	if (fb_json_find_field(obj, "assets", &as_s, &as_e) && as_s && *as_s == '{') {
		char large_img[384] = { 0 };
		char large_txt[256] = { 0 };
		if (fb_json_get_string(as_s, "large_image", large_img, sizeof(large_img))) {
			build_activity_image_url(large_img, app_id, act->image, sizeof(act->image));
		}
		if (fb_json_get_string(as_s, "large_text", large_txt, sizeof(large_txt)) && large_txt[0]) {
			clip_str(large_txt, act->image_text, sizeof(act->image_text), 200);
		}
	}

	const char *em_s = NULL, *em_e = NULL;
	if (fb_json_find_field(obj, "emoji", &em_s, &em_e) && em_s && *em_s == '{') {
		char eid[FB_ID_MAX] = { 0 };
		char ename[128] = { 0 };
		(void)fb_json_get_string(em_s, "id", eid, sizeof(eid));
		(void)fb_json_get_string(em_s, "name", ename, sizeof(ename));
		int animated = fb_json_get_bool(em_s, "animated", 0);
		if (eid[0]) {
			snprintf(act->emoji, sizeof(act->emoji),
			         "https://cdn.discordapp.com/emojis/%s.%s",
			         eid, animated ? "gif" : "png");
		} else if (ename[0]) {
			snprintf(act->emoji, sizeof(act->emoji), "%s", ename);
		}
	}
}

static void on_activity_elem(const char *es, const char *ee, void *ud) {
	(void)ee;
	dc_presence_entry *pe = (dc_presence_entry *)ud;
	if (!es || *es != '{' || !pe || pe->activity_count >= FB_DC_MAX_ACTIVITIES) return;
	parse_one_activity(es, &pe->activities[pe->activity_count++]);
}

static void set_presence_from_obj_locked(const char *obj, const char *guild_id) {
	if (!obj || *obj != '{') return;
	const char *us = NULL, *ue = NULL;
	if (!fb_json_find_field(obj, "user", &us, &ue) || !us || *us != '{') return;
	char uid[FB_ID_MAX] = { 0 };
	if (!fb_json_get_string(us, "id", uid, sizeof(uid)) || !uid[0]) return;

	char status[16] = "offline";
	(void)fb_json_get_string(obj, "status", status, sizeof(status));

	dc_presence_entry *pe = NULL;
	for (size_t i = 0; i < g_bot.presence_count; i++) {
		if (strcmp(g_bot.presences[i].user_id, uid) == 0) {
			pe = &g_bot.presences[i];
			break;
		}
	}
	if (!pe) {
		if (g_bot.presence_count >= g_bot.presence_cap) {
			size_t ncap = (g_bot.presence_cap == 0) ? 64 : (g_bot.presence_cap * 2);
			dc_presence_entry *na = realloc(g_bot.presences, ncap * sizeof(*na));
			if (!na) return;
			g_bot.presences = na;
			g_bot.presence_cap = ncap;
		}
		pe = &g_bot.presences[g_bot.presence_count++];
	}
	memset(pe, 0, sizeof(*pe));
	snprintf(pe->user_id, sizeof(pe->user_id), "%s", uid);
	if (strcmp(status, "online") == 0 || strcmp(status, "idle") == 0 || strcmp(status, "dnd") == 0) {
		snprintf(pe->status, sizeof(pe->status), "%s", status);
	} else {
		snprintf(pe->status, sizeof(pe->status), "offline");
	}

	const char *as = NULL, *ae = NULL;
	if (fb_json_find_field(obj, "activities", &as, &ae) && as && *as == '[') {
		iterate_json_array(as, ae, on_activity_elem, pe);
	}

	if (guild_id && guild_id[0]) {
		add_member_locked(uid, guild_id);
	}
}

static void set_voice_from_obj_locked(const char *obj, const char *guild_id) {
	if (!obj || *obj != '{') return;
	char uid[FB_ID_MAX] = { 0 };
	char cid[FB_ID_MAX] = { 0 };
	if (!fb_json_get_string(obj, "user_id", uid, sizeof(uid)) || !uid[0]) return;
	int has_chan = fb_json_get_string(obj, "channel_id", cid, sizeof(cid));
	if (!has_chan || !cid[0]) {
		remove_voice_locked(uid, NULL);
		return;
	}

	dc_voice_entry *ve = NULL;
	for (size_t i = 0; i < g_bot.voice_count; i++) {
		if (strcmp(g_bot.voices[i].user_id, uid) == 0) {
			ve = &g_bot.voices[i];
			break;
		}
	}
	if (!ve) {
		if (g_bot.voice_count >= g_bot.voice_cap) {
			size_t ncap = (g_bot.voice_cap == 0) ? 16 : (g_bot.voice_cap * 2);
			dc_voice_entry *na = realloc(g_bot.voices, ncap * sizeof(*na));
			if (!na) return;
			g_bot.voices = na;
			g_bot.voice_cap = ncap;
		}
		ve = &g_bot.voices[g_bot.voice_count++];
	}
	memset(ve, 0, sizeof(*ve));
	snprintf(ve->user_id, sizeof(ve->user_id), "%s", uid);
	snprintf(ve->guild_id, sizeof(ve->guild_id), "%s", guild_id ? guild_id : "");
	snprintf(ve->channel_id, sizeof(ve->channel_id), "%s", cid);
	ve->self_video = fb_json_get_bool(obj, "self_video", 0);
	ve->self_stream = fb_json_get_bool(obj, "self_stream", 0);
	ve->muted = (fb_json_get_bool(obj, "self_mute", 0) || fb_json_get_bool(obj, "mute", 0)) ? 1 : 0;
	ve->deafened = (fb_json_get_bool(obj, "self_deaf", 0) || fb_json_get_bool(obj, "deaf", 0)) ? 1 : 0;
}

typedef struct dc_guild_iter_ctx {
	const char *guild_id;
	size_t seen_members;
} dc_guild_iter_ctx;

static void on_channel_elem(const char *es, const char *ee, void *ud) {
	(void)ee;
	(void)ud;
	if (!es || *es != '{') return;
	char cid[FB_ID_MAX] = { 0 }, cname[128] = { 0 };
	if (fb_json_get_string(es, "id", cid, sizeof(cid)) && cid[0]) {
		(void)fb_json_get_string(es, "name", cname, sizeof(cname));
		set_id_name(&g_bot.channels, &g_bot.channel_count, &g_bot.channel_cap, cid, cname);
	}
}

static void on_member_elem(const char *es, const char *ee, void *ud) {
	(void)ee;
	dc_guild_iter_ctx *ctx = (dc_guild_iter_ctx *)ud;
	if (!es || *es != '{' || !ctx) return;
	ctx->seen_members++;
	const char *us = NULL, *ue = NULL;
	if (!fb_json_find_field(es, "user", &us, &ue) || !us || *us != '{') return;
	char uid[FB_ID_MAX] = { 0 };
	if (fb_json_get_string(us, "id", uid, sizeof(uid)) && uid[0]) {
		add_member_locked(uid, ctx->guild_id);
	}
}

static void on_presence_elem(const char *es, const char *ee, void *ud) {
	(void)ee;
	const char *guild_id = (const char *)ud;
	if (!es || *es != '{') return;
	set_presence_from_obj_locked(es, guild_id);
}

static void on_voice_elem(const char *es, const char *ee, void *ud) {
	(void)ee;
	const char *guild_id = (const char *)ud;
	if (!es || *es != '{') return;
	set_voice_from_obj_locked(es, guild_id);
}

static size_t count_ready_guilds(const char *data_json) {
	const char *gs = NULL, *ge = NULL;
	if (fb_json_find_field(data_json, "guilds", &gs, &ge) && gs && *gs == '[') {
		return iterate_json_array(gs, ge, NULL, NULL);
	}
	return 0;
}

int fb_discord_bot_dispatch_json(const char *event_type, const char *data_json) {
	if (!event_type || !data_json) return -1;

	pthread_mutex_lock(&g_bot.mu);

	if (strcmp(event_type, "READY") == 0) {
		(void)fb_json_get_string(data_json, "session_id", g_bot.session_id, sizeof(g_bot.session_id));
		(void)fb_json_get_string(data_json, "resume_gateway_url", g_bot.resume_url, sizeof(g_bot.resume_url));
		reset_state_locked();
		snprintf(g_bot.state, sizeof(g_bot.state), "ready");
		g_bot.retries = 0;
		g_bot.failure[0] = '\0';

		char uname[128] = "bot";
		const char *us = NULL, *ue = NULL;
		if (fb_json_find_field(data_json, "user", &us, &ue) && us && *us == '{') {
			(void)fb_json_get_string(us, "username", uname, sizeof(uname));
		}
		size_t gcnt = count_ready_guilds(data_json);
		const fb_host_api *host = g_bot.host;
		pthread_mutex_unlock(&g_bot.mu);
		bot_log(host, 1, "Discord bot connected as %s (%zu server%s)",
		        uname, gcnt, gcnt == 1 ? "" : "s");
		return 0;
	}

	if (strcmp(event_type, "RESUMED") == 0) {
		snprintf(g_bot.state, sizeof(g_bot.state), "ready");
		g_bot.retries = 0;
		pthread_mutex_unlock(&g_bot.mu);
		return 0;
	}

	if (strcmp(event_type, "GUILD_CREATE") == 0 || strcmp(event_type, "GUILD_UPDATE") == 0) {
		char gid[FB_ID_MAX] = { 0 };
		char gname[128] = { 0 };
		if (fb_json_get_string(data_json, "id", gid, sizeof(gid)) && gid[0]) {
			(void)fb_json_get_string(data_json, "name", gname, sizeof(gname));
			set_id_name(&g_bot.guilds, &g_bot.guild_count, &g_bot.guild_cap, gid, gname);

			const char *cs = NULL, *ce = NULL;
			if (fb_json_find_field(data_json, "channels", &cs, &ce) && cs && *cs == '[') {
				iterate_json_array(cs, ce, on_channel_elem, NULL);
			}
			const char *ts = NULL, *te = NULL;
			if (fb_json_find_field(data_json, "threads", &ts, &te) && ts && *ts == '[') {
				iterate_json_array(ts, te, on_channel_elem, NULL);
			}

			dc_guild_iter_ctx mctx = { .guild_id = gid, .seen_members = 0 };
			const char *ms = NULL, *me = NULL;
			if (fb_json_find_field(data_json, "members", &ms, &me) && ms && *ms == '[') {
				iterate_json_array(ms, me, on_member_elem, &mctx);
			}

			const char *ps = NULL, *pe = NULL;
			if (fb_json_find_field(data_json, "presences", &ps, &pe) && ps && *ps == '[') {
				iterate_json_array(ps, pe, on_presence_elem, gid);
			}

			const char *vs = NULL, *ve = NULL;
			if (fb_json_find_field(data_json, "voice_states", &vs, &ve) && vs && *vs == '[') {
				iterate_json_array(vs, ve, on_voice_elem, gid);
			}

			if (strcmp(event_type, "GUILD_CREATE") == 0) {
				int large = fb_json_get_bool(data_json, "large", 0);
				int64_t mc = 0;
				(void)fb_json_get_int64(data_json, "member_count", &mc);
				if (large || mc > (int64_t)mctx.seen_members) {
					char req_members[256];
					snprintf(req_members, sizeof(req_members),
					         "{\"op\":8,\"d\":{\"guild_id\":\"%s\",\"query\":\"\",\"limit\":0}}",
					         gid);
					queue_outbox_locked(req_members);
				}
			}
		}
		pthread_mutex_unlock(&g_bot.mu);
		return 0;
	}

	if (strcmp(event_type, "GUILD_MEMBERS_CHUNK") == 0) {
		char gid[FB_ID_MAX] = { 0 };
		if (fb_json_get_string(data_json, "guild_id", gid, sizeof(gid)) && gid[0]) {
			dc_guild_iter_ctx mctx = { .guild_id = gid, .seen_members = 0 };
			const char *ms = NULL, *me = NULL;
			if (fb_json_find_field(data_json, "members", &ms, &me) && ms && *ms == '[') {
				iterate_json_array(ms, me, on_member_elem, &mctx);
			}
		}
		pthread_mutex_unlock(&g_bot.mu);
		return 0;
	}

	if (strcmp(event_type, "GUILD_MEMBER_ADD") == 0) {
		char gid[FB_ID_MAX] = { 0 };
		const char *us = NULL, *ue = NULL;
		if (fb_json_get_string(data_json, "guild_id", gid, sizeof(gid)) && gid[0] &&
		    fb_json_find_field(data_json, "user", &us, &ue) && us && *us == '{') {
			char uid[FB_ID_MAX] = { 0 };
			if (fb_json_get_string(us, "id", uid, sizeof(uid)) && uid[0]) {
				add_member_locked(uid, gid);
			}
		}
		pthread_mutex_unlock(&g_bot.mu);
		return 0;
	}

	if (strcmp(event_type, "GUILD_MEMBER_REMOVE") == 0) {
		char gid[FB_ID_MAX] = { 0 };
		const char *us = NULL, *ue = NULL;
		if (fb_json_get_string(data_json, "guild_id", gid, sizeof(gid)) && gid[0] &&
		    fb_json_find_field(data_json, "user", &us, &ue) && us && *us == '{') {
			char uid[FB_ID_MAX] = { 0 };
			if (fb_json_get_string(us, "id", uid, sizeof(uid)) && uid[0]) {
				drop_member_locked(uid, gid);
			}
		}
		pthread_mutex_unlock(&g_bot.mu);
		return 0;
	}

	if (strcmp(event_type, "GUILD_DELETE") == 0) {
		char gid[FB_ID_MAX] = { 0 };
		if (fb_json_get_string(data_json, "id", gid, sizeof(gid)) && gid[0]) {
			/* Walk backwards since drop_member_locked may swap-delete from g_bot.members. */
			for (size_t i = g_bot.member_count; i > 0; i--) {
				char uid[FB_ID_MAX];
				snprintf(uid, sizeof(uid), "%s", g_bot.members[i - 1].user_id);
				drop_member_locked(uid, gid);
			}
			for (size_t i = g_bot.voice_count; i > 0; i--) {
				if (strcmp(g_bot.voices[i - 1].guild_id, gid) == 0) {
					g_bot.voice_count--;
					if (i - 1 < g_bot.voice_count) {
						g_bot.voices[i - 1] = g_bot.voices[g_bot.voice_count];
					}
				}
			}
			remove_id_name(g_bot.guilds, &g_bot.guild_count, gid);
		}
		pthread_mutex_unlock(&g_bot.mu);
		return 0;
	}

	if (strcmp(event_type, "CHANNEL_CREATE") == 0 || strcmp(event_type, "CHANNEL_UPDATE") == 0 ||
	    strcmp(event_type, "THREAD_CREATE") == 0 || strcmp(event_type, "THREAD_UPDATE") == 0) {
		char cid[FB_ID_MAX] = { 0 }, cname[128] = { 0 };
		if (fb_json_get_string(data_json, "id", cid, sizeof(cid)) && cid[0]) {
			(void)fb_json_get_string(data_json, "name", cname, sizeof(cname));
			set_id_name(&g_bot.channels, &g_bot.channel_count, &g_bot.channel_cap, cid, cname);
		}
		pthread_mutex_unlock(&g_bot.mu);
		return 0;
	}

	if (strcmp(event_type, "CHANNEL_DELETE") == 0 || strcmp(event_type, "THREAD_DELETE") == 0) {
		char cid[FB_ID_MAX] = { 0 };
		if (fb_json_get_string(data_json, "id", cid, sizeof(cid)) && cid[0]) {
			remove_id_name(g_bot.channels, &g_bot.channel_count, cid);
		}
		pthread_mutex_unlock(&g_bot.mu);
		return 0;
	}

	if (strcmp(event_type, "PRESENCE_UPDATE") == 0) {
		char gid[FB_ID_MAX] = { 0 };
		if (fb_json_get_string(data_json, "guild_id", gid, sizeof(gid)) && gid[0]) {
			set_presence_from_obj_locked(data_json, gid);
		}
		pthread_mutex_unlock(&g_bot.mu);
		return 0;
	}

	if (strcmp(event_type, "VOICE_STATE_UPDATE") == 0) {
		char gid[FB_ID_MAX] = { 0 };
		if (fb_json_get_string(data_json, "guild_id", gid, sizeof(gid)) && gid[0]) {
			set_voice_from_obj_locked(data_json, gid);
		}
		pthread_mutex_unlock(&g_bot.mu);
		return 0;
	}

	pthread_mutex_unlock(&g_bot.mu);
	return 0;
}

/* ---- Public query & test API ---- */

int fb_discord_bot_has_token(void) {
	char tok[256];
	read_trimmed_bot_token(tok, sizeof(tok));
	return tok[0] != '\0' ? 1 : 0;
}

const char *fb_discord_bot_state_str(void) {
	const char *ret = "off";
	pthread_mutex_lock(&g_bot.mu);
	if (strcmp(g_bot.state, "ready") == 0) ret = "ready";
	else if (strcmp(g_bot.state, "connecting") == 0) ret = "connecting";
	else if (strcmp(g_bot.state, "failed") == 0) ret = "failed";
	pthread_mutex_unlock(&g_bot.mu);
	return ret;
}

void fb_discord_bot_reset_for_test(void) {
	pthread_mutex_lock(&g_bot.mu);
	reset_state_locked();
	snprintf(g_bot.state, sizeof(g_bot.state), "off");
	g_bot.failure[0] = '\0';
	g_bot.session_id[0] = '\0';
	g_bot.resume_url[0] = '\0';
	g_bot.has_seq = 0;
	g_bot.seq = 0;
	g_bot.retries = 0;
	pthread_mutex_unlock(&g_bot.mu);
}

void fb_discord_bot_set_state_for_test(const char *state_str) {
	pthread_mutex_lock(&g_bot.mu);
	snprintf(g_bot.state, sizeof(g_bot.state), "%s",
	         (state_str && state_str[0]) ? state_str : "off");
	pthread_mutex_unlock(&g_bot.mu);
}

int fb_discord_bot_format_presence_json(const char *discord_user_id, int include_voice,
                                        char *out, size_t out_cap) {
	if (out && out_cap > 0) out[0] = '\0';
	if (!discord_user_id || !discord_user_id[0] || !out || out_cap < 16) return 0;

	pthread_mutex_lock(&g_bot.mu);

	const dc_presence_entry *pe = NULL;
	for (size_t i = 0; i < g_bot.presence_count; i++) {
		if (strcmp(g_bot.presences[i].user_id, discord_user_id) == 0) {
			pe = &g_bot.presences[i];
			break;
		}
	}
	const dc_voice_entry *ve = NULL;
	for (size_t i = 0; i < g_bot.voice_count; i++) {
		if (strcmp(g_bot.voices[i].user_id, discord_user_id) == 0) {
			ve = &g_bot.voices[i];
			break;
		}
	}
	const dc_member_entry *me = find_member_locked(discord_user_id);

	if (!pe && !ve && !me) {
		pthread_mutex_unlock(&g_bot.mu);
		return 0;
	}

	const char *status = (pe && (strcmp(pe->status, "online") == 0 ||
	                             strcmp(pe->status, "idle") == 0 ||
	                             strcmp(pe->status, "dnd") == 0))
	                         ? pe->status
	                         : "offline";
	int is_offline = (strcmp(status, "offline") == 0);

	dc_sb sb;
	dc_sb_init(&sb, 512);
	dc_sb_append(&sb, "{\"status\":");
	dc_sb_append_json_str(&sb, status);
	dc_sb_append(&sb, ",\"activities\":[");

	if (!is_offline && pe) {
		for (size_t i = 0; i < pe->activity_count; i++) {
			const dc_activity *a = &pe->activities[i];
			if (i > 0) dc_sb_append_n(&sb, ",", 1);
			dc_sb_appendf(&sb, "{\"type\":%d,\"name\":", a->type);
			dc_sb_append_json_str(&sb, a->name);
			if (a->details[0]) {
				dc_sb_append(&sb, ",\"details\":");
				dc_sb_append_json_str(&sb, a->details);
			}
			if (a->state[0]) {
				dc_sb_append(&sb, ",\"state\":");
				dc_sb_append_json_str(&sb, a->state);
			}
			if (a->has_start) {
				dc_sb_appendf(&sb, ",\"start\":%lld", (long long)a->start_ms);
			}
			if (a->has_end) {
				dc_sb_appendf(&sb, ",\"end\":%lld", (long long)a->end_ms);
			}
			if (a->image[0]) {
				dc_sb_append(&sb, ",\"image\":");
				dc_sb_append_json_str(&sb, a->image);
			}
			if (a->image_text[0]) {
				dc_sb_append(&sb, ",\"imageText\":");
				dc_sb_append_json_str(&sb, a->image_text);
			}
			if (a->emoji[0]) {
				dc_sb_append(&sb, ",\"emoji\":");
				dc_sb_append_json_str(&sb, a->emoji);
			}
			if (a->url[0]) {
				dc_sb_append(&sb, ",\"url\":");
				dc_sb_append_json_str(&sb, a->url);
			}
			dc_sb_append_n(&sb, "}", 1);
		}
	}
	dc_sb_append_n(&sb, "]", 1);

	if (include_voice) {
		if (ve && ve->channel_id[0]) {
			const char *gname = get_id_name(g_bot.guilds, g_bot.guild_count, ve->guild_id);
			const char *cname = get_id_name(g_bot.channels, g_bot.channel_count, ve->channel_id);
			dc_sb_append(&sb, ",\"voice\":{\"guild\":");
			dc_sb_append_json_str(&sb, gname);
			dc_sb_append(&sb, ",\"channel\":");
			dc_sb_append_json_str(&sb, cname);
			dc_sb_appendf(&sb, ",\"video\":%s,\"stream\":%s,\"muted\":%s,\"deafened\":%s}",
			              ve->self_video ? "true" : "false",
			              ve->self_stream ? "true" : "false",
			              ve->muted ? "true" : "false",
			              ve->deafened ? "true" : "false");
		} else {
			dc_sb_append(&sb, ",\"voice\":null");
		}
	}

	dc_sb_append_n(&sb, "}", 1);
	pthread_mutex_unlock(&g_bot.mu);

	int ok = 0;
	if (!sb.oom && sb.len < out_cap) {
		memcpy(out, sb.data, sb.len + 1);
		ok = 1;
	}
	dc_sb_free(&sb);
	return ok;
}

/* ---- RFC 6455 WebSocket + OpenSSL TLS Gateway Transport ---- */

static uint64_t monotonic_ms_now(void) {
	struct timespec ts;
	clock_gettime(CLOCK_MONOTONIC, &ts);
	return (uint64_t)ts.tv_sec * 1000ULL + (uint64_t)(ts.tv_nsec / 1000000L);
}

static void interruptible_sleep_ms(uint64_t ms) {
	uint64_t deadline = monotonic_ms_now() + ms;
	while (!g_bot.stop_requested) {
		uint64_t now = monotonic_ms_now();
		if (now >= deadline) break;
		uint64_t rem = deadline - now;
		int wait_ms = (rem > 500ULL) ? 500 : (int)rem;
		if (g_bot.wake_fds[0] >= 0) {
			struct pollfd pfd = { .fd = g_bot.wake_fds[0], .events = POLLIN, .revents = 0 };
			(void)poll(&pfd, 1, wait_ms);
		} else {
			struct timespec ts = { .tv_sec = wait_ms / 1000, .tv_nsec = (long)(wait_ms % 1000) * 1000000L };
			nanosleep(&ts, NULL);
		}
	}
}

static int parse_wss_url(const char *url, char *host_out, size_t host_cap,
                         char *port_out, size_t port_cap,
                         char *path_out, size_t path_cap) {
	if (!url || strncmp(url, "wss://", 6) != 0) return -1;
	const char *p = url + 6;
	const char *slash = strchr(p, '/');
	const char *qmark = strchr(p, '?');
	const char *host_end = p + strlen(p);
	if (slash && slash < host_end) host_end = slash;
	if (qmark && qmark < host_end) host_end = qmark;

	const char *colon = memchr(p, ':', (size_t)(host_end - p));
	size_t hlen = colon ? (size_t)(colon - p) : (size_t)(host_end - p);
	if (hlen == 0 || hlen >= host_cap) return -1;
	memcpy(host_out, p, hlen);
	host_out[hlen] = '\0';

	if (colon && colon + 1 < host_end) {
		size_t plen = (size_t)(host_end - (colon + 1));
		if (plen == 0 || plen >= port_cap) return -1;
		memcpy(port_out, colon + 1, plen);
		port_out[plen] = '\0';
	} else {
		snprintf(port_out, port_cap, "443");
	}

	if (*host_end == '/') {
		snprintf(path_out, path_cap, "%s", host_end);
	} else if (*host_end == '?') {
		snprintf(path_out, path_cap, "/%s", host_end);
	} else {
		snprintf(path_out, path_cap, "/?v=10&encoding=json");
	}
	return 0;
}

static void b64_encode(const uint8_t *in, size_t len, char *out, size_t out_cap) {
	static const char tbl[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	size_t o = 0;
	for (size_t i = 0; i < len && o + 4 < out_cap; i += 3) {
		uint32_t v = ((uint32_t)in[i]) << 16;
		if (i + 1 < len) v |= ((uint32_t)in[i + 1]) << 8;
		if (i + 2 < len) v |= (uint32_t)in[i + 2];
		out[o++] = tbl[(v >> 18) & 0x3F];
		out[o++] = tbl[(v >> 12) & 0x3F];
		out[o++] = (i + 1 < len) ? tbl[(v >> 6) & 0x3F] : '=';
		out[o++] = (i + 2 < len) ? tbl[v & 0x3F] : '=';
	}
	if (o < out_cap) out[o] = '\0';
}

static int connect_tcp_nonblocking(const char *host, const char *port) {
	struct addrinfo hints;
	memset(&hints, 0, sizeof(hints));
	hints.ai_family = AF_UNSPEC;
	hints.ai_socktype = SOCK_STREAM;

	struct addrinfo *res = NULL;
	if (getaddrinfo(host, port, &hints, &res) != 0 || !res) {
		return -1;
	}

	int fd = -1;
	for (struct addrinfo *ai = res; ai && !g_bot.stop_requested; ai = ai->ai_next) {
		int s = socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
		if (s < 0) continue;
		int flags = fcntl(s, F_GETFL, 0);
		if (flags >= 0) (void)fcntl(s, F_SETFL, flags | O_NONBLOCK);

		int rc = connect(s, ai->ai_addr, ai->ai_addrlen);
		if (rc == 0) {
			fd = s;
			break;
		}
		if (errno == EINPROGRESS) {
			uint64_t deadline = monotonic_ms_now() + 10000ULL;
			int connected = 0;
			while (!g_bot.stop_requested) {
				uint64_t now = monotonic_ms_now();
				if (now >= deadline) break;
				struct pollfd pfds[2];
				pfds[0].fd = s;
				pfds[0].events = POLLOUT;
				pfds[0].revents = 0;
				pfds[1].fd = g_bot.wake_fds[0];
				pfds[1].events = POLLIN;
				pfds[1].revents = 0;
				int nfds = (g_bot.wake_fds[0] >= 0) ? 2 : 1;
				int rem = (int)(deadline - now);
				int pr = poll(pfds, (nfds_t)nfds, rem > 500 ? 500 : rem);
				if (pr < 0 && errno == EINTR) continue;
				if (g_bot.stop_requested) break;
				if (pfds[0].revents & (POLLOUT | POLLERR | POLLHUP)) {
					int so_err = 0;
					socklen_t slen = sizeof(so_err);
					if (getsockopt(s, SOL_SOCKET, SO_ERROR, &so_err, &slen) == 0 && so_err == 0) {
						connected = 1;
					}
					break;
				}
			}
			if (connected) {
				fd = s;
				break;
			}
		}
		close(s);
	}
	freeaddrinfo(res);
	return fd;
}

static int tls_wait_io(int fd, int want_write, int timeout_ms) {
	uint64_t deadline = monotonic_ms_now() + (uint64_t)(timeout_ms > 0 ? timeout_ms : 10000);
	while (!g_bot.stop_requested) {
		uint64_t now = monotonic_ms_now();
		if (now >= deadline) return -2;
		struct pollfd pfds[2];
		pfds[0].fd = fd;
		pfds[0].events = want_write ? POLLOUT : POLLIN;
		pfds[0].revents = 0;
		pfds[1].fd = g_bot.wake_fds[0];
		pfds[1].events = POLLIN;
		pfds[1].revents = 0;
		int nfds = (g_bot.wake_fds[0] >= 0) ? 2 : 1;
		int rem = (int)(deadline - now);
		int pr = poll(pfds, (nfds_t)nfds, rem > 500 ? 500 : rem);
		if (pr < 0 && errno == EINTR) continue;
		if (g_bot.stop_requested) return -1;
		if (pfds[0].revents != 0) return 0;
	}
	return -1;
}

static int tls_write_all(SSL *ssl, int fd, const uint8_t *buf, size_t len) {
	size_t off = 0;
	while (off < len && !g_bot.stop_requested) {
		int n = SSL_write(ssl, buf + off, (int)(len - off));
		if (n > 0) {
			off += (size_t)n;
			continue;
		}
		int err = SSL_get_error(ssl, n);
		if (err == SSL_ERROR_WANT_READ || err == SSL_ERROR_WANT_WRITE) {
			if (tls_wait_io(fd, err == SSL_ERROR_WANT_WRITE, 10000) != 0) return -1;
			continue;
		}
		return -1;
	}
	return (off == len) ? 0 : -1;
}

static int ws_send_frame(SSL *ssl, int fd, uint8_t opcode, const uint8_t *payload, size_t len) {
	uint8_t mask[4];
	if (RAND_bytes(mask, 4) != 1) {
		memset(mask, 0x5A, sizeof(mask));
	}

	uint8_t hdr[14];
	size_t hlen = 0;
	hdr[hlen++] = (uint8_t)(0x80U | (opcode & 0x0FU));
	if (len < 126) {
		hdr[hlen++] = (uint8_t)(0x80U | len);
	} else if (len <= 65535U) {
		hdr[hlen++] = (uint8_t)(0x80U | 126U);
		hdr[hlen++] = (uint8_t)((len >> 8) & 0xFFU);
		hdr[hlen++] = (uint8_t)(len & 0xFFU);
	} else {
		hdr[hlen++] = (uint8_t)(0x80U | 127U);
		uint64_t l64 = (uint64_t)len;
		for (int i = 7; i >= 0; i--) {
			hdr[hlen++] = (uint8_t)((l64 >> (i * 8)) & 0xFFU);
		}
	}
	memcpy(hdr + hlen, mask, 4);
	hlen += 4;

	uint8_t *frame = malloc(hlen + len);
	if (!frame) return -1;
	memcpy(frame, hdr, hlen);
	for (size_t i = 0; i < len; i++) {
		frame[hlen + i] = payload[i] ^ mask[i & 3U];
	}
	int rc = tls_write_all(ssl, fd, frame, hlen + len);
	free(frame);
	return rc;
}

static int ws_send_json(SSL *ssl, int fd, const char *json) {
	if (!json) return -1;
	return ws_send_frame(ssl, fd, 0x1, (const uint8_t *)json, strlen(json));
}

typedef struct dc_rx_buf {
	uint8_t *data;
	size_t len;
	size_t cap;
} dc_rx_buf;

static int rx_append(dc_rx_buf *rx, const uint8_t *src, size_t n) {
	if (n == 0) return 0;
	if (rx->len + n > rx->cap) {
		size_t ncap = rx->cap ? rx->cap * 2 : 16384;
		while (ncap < rx->len + n) ncap *= 2;
		if (ncap > FB_DC_MAX_WS_PAYLOAD + 65536U) return -1;
		uint8_t *nd = realloc(rx->data, ncap);
		if (!nd) return -1;
		rx->data = nd;
		rx->cap = ncap;
	}
	memcpy(rx->data + rx->len, src, n);
	rx->len += n;
	return 0;
}

static void rx_consume(dc_rx_buf *rx, size_t n) {
	if (n >= rx->len) {
		rx->len = 0;
		return;
	}
	memmove(rx->data, rx->data + n, rx->len - n);
	rx->len -= n;
}

/* Try extracting one complete RFC 6455 frame from rx. Returns 1=got frame, 0=need more, -1=bad frame. */
static int ws_try_pop_frame(dc_rx_buf *rx, int *fin_out, uint8_t *op_out,
                            uint8_t **payload_out, size_t *plen_out) {
	if (rx->len < 2) return 0;
	uint8_t b0 = rx->data[0];
	uint8_t b1 = rx->data[1];
	int fin = (b0 & 0x80U) != 0;
	uint8_t op = (uint8_t)(b0 & 0x0FU);
	int masked = (b1 & 0x80U) != 0;
	uint64_t plen = (uint64_t)(b1 & 0x7FU);
	size_t hdr_len = 2;

	if (plen == 126) {
		if (rx->len < 4) return 0;
		plen = ((uint64_t)rx->data[2] << 8) | (uint64_t)rx->data[3];
		hdr_len = 4;
	} else if (plen == 127) {
		if (rx->len < 10) return 0;
		plen = 0;
		for (int i = 0; i < 8; i++) {
			plen = (plen << 8) | (uint64_t)rx->data[2 + i];
		}
		hdr_len = 10;
	}
	if (plen > FB_DC_MAX_WS_PAYLOAD) return -1;
	size_t mask_off = hdr_len;
	if (masked) hdr_len += 4;
	if (rx->len < hdr_len + (size_t)plen) return 0;

	uint8_t *pay = malloc((size_t)plen + 1);
	if (!pay) return -1;
	if (plen > 0) {
		memcpy(pay, rx->data + hdr_len, (size_t)plen);
		if (masked) {
			const uint8_t *m = rx->data + mask_off;
			for (size_t i = 0; i < (size_t)plen; i++) pay[i] ^= m[i & 3U];
		}
	}
	pay[plen] = '\0';
	rx_consume(rx, hdr_len + (size_t)plen);

	*fin_out = fin;
	*op_out = op;
	*payload_out = pay;
	*plen_out = (size_t)plen;
	return 1;
}

static int is_fatal_close_code(int code) {
	return code == 4004 || code == 4010 || code == 4011 ||
	       code == 4012 || code == 4013 || code == 4014;
}

static void handle_ws_text_message(SSL *ssl, int fd, const char *msg, const char *token,
                                   uint64_t *hb_interval_ms, uint64_t *next_hb_ms,
                                   int *acked, int *should_close, int *reconnect_delay_ms) {
	int64_t op = -1;
	if (!fb_json_get_int64(msg, "op", &op)) return;

	if (!fb_json_is_null(msg, "s")) {
		int64_t s = 0;
		if (fb_json_get_int64(msg, "s", &s)) {
			pthread_mutex_lock(&g_bot.mu);
			g_bot.has_seq = 1;
			g_bot.seq = s;
			pthread_mutex_unlock(&g_bot.mu);
		}
	}

	const char *ds = NULL, *de = NULL;
	(void)fb_json_find_field(msg, "d", &ds, &de);

	if (op == 10 && ds && *ds == '{') {
		int64_t iv = 41250;
		(void)fb_json_get_int64(ds, "heartbeat_interval", &iv);
		if (iv < 1000) iv = 1000;
		*hb_interval_ms = (uint64_t)iv;
		*acked = 1;

		uint8_t rbyte = 128;
		(void)RAND_bytes(&rbyte, 1);
		uint64_t jitter = (*hb_interval_ms * (uint64_t)rbyte) / 256ULL;
		*next_hb_ms = monotonic_ms_now() + jitter;

		pthread_mutex_lock(&g_bot.mu);
		char sid[128];
		int has_seq = g_bot.has_seq;
		int64_t seq = g_bot.seq;
		snprintf(sid, sizeof(sid), "%s", g_bot.session_id);
		pthread_mutex_unlock(&g_bot.mu);

		char esc_tok[384], esc_sid[256], ident[1024];
		fb_json_escape(token, esc_tok, sizeof(esc_tok));
		if (sid[0]) {
			fb_json_escape(sid, esc_sid, sizeof(esc_sid));
			if (has_seq) {
				snprintf(ident, sizeof(ident),
				         "{\"op\":6,\"d\":{\"token\":\"%s\",\"session_id\":\"%s\",\"seq\":%lld}}",
				         esc_tok, esc_sid, (long long)seq);
			} else {
				snprintf(ident, sizeof(ident),
				         "{\"op\":6,\"d\":{\"token\":\"%s\",\"session_id\":\"%s\",\"seq\":null}}",
				         esc_tok, esc_sid);
			}
		} else {
			snprintf(ident, sizeof(ident),
			         "{\"op\":2,\"d\":{\"token\":\"%s\",\"intents\":%d,\"large_threshold\":250,"
			         "\"properties\":{\"os\":\"linux\",\"browser\":\"fracital\",\"device\":\"fracital\"}}}",
			         esc_tok, FB_DC_INTENTS);
		}
		if (ws_send_json(ssl, fd, ident) != 0) *should_close = 1;
		return;
	}

	if (op == 11) {
		*acked = 1;
		return;
	}

	if (op == 1) {
		char hb[64];
		pthread_mutex_lock(&g_bot.mu);
		if (g_bot.has_seq) snprintf(hb, sizeof(hb), "{\"op\":1,\"d\":%lld}", (long long)g_bot.seq);
		else snprintf(hb, sizeof(hb), "{\"op\":1,\"d\":null}");
		pthread_mutex_unlock(&g_bot.mu);
		if (ws_send_json(ssl, fd, hb) != 0) *should_close = 1;
		return;
	}

	if (op == 7) {
		*should_close = 1;
		return;
	}

	if (op == 9) {
		int resumable = (ds && de && (size_t)(de - ds) == 4 && strncmp(ds, "true", 4) == 0);
		if (!resumable) {
			pthread_mutex_lock(&g_bot.mu);
			g_bot.session_id[0] = '\0';
			reset_state_locked();
			pthread_mutex_unlock(&g_bot.mu);
		}
		uint16_t r = 0;
		(void)RAND_bytes((uint8_t *)&r, sizeof(r));
		*reconnect_delay_ms = 1000 + (int)(r % 4000U);
		*should_close = 1;
		return;
	}

	if (op == 0 && ds && *ds == '{') {
		char ev_type[64] = { 0 };
		if (fb_json_get_string(msg, "t", ev_type, sizeof(ev_type)) && ev_type[0]) {
			fb_discord_bot_dispatch_json(ev_type, ds);
		}

		/* Flush any queued op 8 member requests without blocking mutex during network I/O. */
		for (;;) {
			char out_msg[256] = { 0 };
			pthread_mutex_lock(&g_bot.mu);
			if (g_bot.outbox_count > 0) {
				snprintf(out_msg, sizeof(out_msg), "%s", g_bot.outbox[0]);
				g_bot.outbox_count--;
				if (g_bot.outbox_count > 0) {
					memmove(g_bot.outbox[0], g_bot.outbox[1],
					        g_bot.outbox_count * sizeof(g_bot.outbox[0]));
				}
			}
			pthread_mutex_unlock(&g_bot.mu);
			if (!out_msg[0]) break;
			if (ws_send_json(ssl, fd, out_msg) != 0) {
				*should_close = 1;
				break;
			}
		}
	}
}

static void run_one_gateway_session(SSL_CTX *ctx, const char *token) {
	char url[320];
	pthread_mutex_lock(&g_bot.mu);
	snprintf(g_bot.state, sizeof(g_bot.state), "connecting");
	if (g_bot.session_id[0] && g_bot.resume_url[0]) {
		char rbase[256];
		snprintf(rbase, sizeof(rbase), "%s", g_bot.resume_url);
		size_t rlen = strlen(rbase);
		while (rlen > 0 && rbase[rlen - 1] == '/') rbase[--rlen] = '\0';
		snprintf(url, sizeof(url), "%s/?v=10&encoding=json", rbase);
	} else {
		snprintf(url, sizeof(url), "%s", FB_DC_GATEWAY_URL);
	}
	pthread_mutex_unlock(&g_bot.mu);

	char host[192], port[16], path[192];
	if (parse_wss_url(url, host, sizeof(host), port, sizeof(port), path, sizeof(path)) != 0) {
		return;
	}

	int fd = connect_tcp_nonblocking(host, port);
	if (fd < 0) return;

	SSL *ssl = SSL_new(ctx);
	if (!ssl) {
		close(fd);
		return;
	}
	SSL_set_tlsext_host_name(ssl, host);
	X509_VERIFY_PARAM *vparam = SSL_get0_param(ssl);
	if (vparam) (void)X509_VERIFY_PARAM_set1_host(vparam, host, 0);
	SSL_set_fd(ssl, fd);

	int hs_ok = 0;
	while (!g_bot.stop_requested) {
		int rc = SSL_connect(ssl);
		if (rc == 1) {
			hs_ok = 1;
			break;
		}
		int err = SSL_get_error(ssl, rc);
		if (err == SSL_ERROR_WANT_READ || err == SSL_ERROR_WANT_WRITE) {
			if (tls_wait_io(fd, err == SSL_ERROR_WANT_WRITE, 10000) != 0) break;
			continue;
		}
		break;
	}
	if (!hs_ok || g_bot.stop_requested) {
		SSL_free(ssl);
		close(fd);
		return;
	}

	/* WebSocket HTTP/1.1 Upgrade handshake */
	uint8_t kbytes[16];
	if (RAND_bytes(kbytes, sizeof(kbytes)) != 1) memset(kbytes, 0x2A, sizeof(kbytes));
	char ws_key[40];
	b64_encode(kbytes, sizeof(kbytes), ws_key, sizeof(ws_key));

	char req[768];
	int rlen = snprintf(req, sizeof(req),
	                    "GET %s HTTP/1.1\r\n"
	                    "Host: %s\r\n"
	                    "Upgrade: websocket\r\n"
	                    "Connection: Upgrade\r\n"
	                    "Sec-WebSocket-Key: %s\r\n"
	                    "Sec-WebSocket-Version: 13\r\n"
	                    "User-Agent: DiscordBot (https://fracit.al, 2.0)\r\n\r\n",
	                    path, host, ws_key);
	if (rlen <= 0 || tls_write_all(ssl, fd, (const uint8_t *)req, (size_t)rlen) != 0) {
		SSL_free(ssl);
		close(fd);
		return;
	}

	dc_rx_buf rx = { 0 };
	int upg_ok = 0;
	uint64_t upg_deadline = monotonic_ms_now() + 10000ULL;
	while (!g_bot.stop_requested && monotonic_ms_now() < upg_deadline) {
		uint8_t tmp[4096];
		int n = SSL_read(ssl, tmp, (int)sizeof(tmp));
		if (n > 0) {
			if (rx_append(&rx, tmp, (size_t)n) != 0) break;
			/* Look for end of HTTP headers */
			for (size_t i = 0; i + 4 <= rx.len; i++) {
				if (memcmp(rx.data + i, "\r\n\r\n", 4) == 0) {
					char hdr[2048];
					size_t cp = i < sizeof(hdr) - 1 ? i : sizeof(hdr) - 1;
					memcpy(hdr, rx.data, cp);
					hdr[cp] = '\0';
					if (strncmp(hdr, "HTTP/1.1 101", 12) == 0 ||
					    strncmp(hdr, "HTTP/1.0 101", 12) == 0) {
						upg_ok = 1;
						rx_consume(&rx, i + 4);
					}
					break;
				}
			}
			if (upg_ok) break;
			if (rx.len > 16384) break;
			continue;
		}
		int err = SSL_get_error(ssl, n);
		if (err == SSL_ERROR_WANT_READ || err == SSL_ERROR_WANT_WRITE) {
			if (tls_wait_io(fd, err == SSL_ERROR_WANT_WRITE, 10000) != 0) break;
			continue;
		}
		break;
	}

	if (!upg_ok || g_bot.stop_requested) {
		free(rx.data);
		SSL_free(ssl);
		close(fd);
		return;
	}

	uint64_t hb_interval_ms = 0;
	uint64_t next_hb_ms = 0;
	int acked = 1;
	int should_close = 0;
	int close_code = 0;
	char close_reason[128] = { 0 };
	int reconnect_delay_ms = 0;

	dc_sb frag = { 0 };
	int in_frag = 0;

	while (!g_bot.stop_requested && !should_close) {
		/* Process any already-buffered frames first. */
		for (;;) {
			int fin = 0;
			uint8_t op = 0;
			uint8_t *pay = NULL;
			size_t plen = 0;
			int pr = ws_try_pop_frame(&rx, &fin, &op, &pay, &plen);
			if (pr < 0) {
				free(pay);
				should_close = 1;
				break;
			}
			if (pr == 0) break;

			if (op == 0x8) {
				if (plen >= 2) {
					close_code = ((int)pay[0] << 8) | (int)pay[1];
					size_t rbytes = plen - 2;
					if (rbytes >= sizeof(close_reason)) rbytes = sizeof(close_reason) - 1;
					if (rbytes > 0) memcpy(close_reason, pay + 2, rbytes);
					close_reason[rbytes] = '\0';
				}
				(void)ws_send_frame(ssl, fd, 0x8, pay, plen < 125 ? plen : 2);
				free(pay);
				should_close = 1;
				break;
			}
			if (op == 0x9) {
				if (ws_send_frame(ssl, fd, 0xA, pay, plen) != 0) should_close = 1;
				free(pay);
				continue;
			}
			if (op == 0xA) {
				free(pay);
				continue;
			}

			if (op == 0x1 || op == 0x2) {
				if (!fin) {
					dc_sb_free(&frag);
					dc_sb_init(&frag, plen + 1024);
					dc_sb_append_n(&frag, (const char *)pay, plen);
					in_frag = 1;
				} else {
					handle_ws_text_message(ssl, fd, (const char *)pay, token,
					                       &hb_interval_ms, &next_hb_ms,
					                       &acked, &should_close, &reconnect_delay_ms);
				}
			} else if (op == 0x0 && in_frag) {
				if (frag.len + plen > FB_DC_MAX_WS_PAYLOAD) {
					dc_sb_free(&frag);
					in_frag = 0;
					should_close = 1;
				} else {
					dc_sb_append_n(&frag, (const char *)pay, plen);
					if (fin) {
						in_frag = 0;
						if (!frag.oom && frag.data) {
							handle_ws_text_message(ssl, fd, frag.data, token,
							                       &hb_interval_ms, &next_hb_ms,
							                       &acked, &should_close, &reconnect_delay_ms);
						}
						dc_sb_free(&frag);
					}
				}
			}
			free(pay);
			if (should_close || g_bot.stop_requested) break;
		}
		if (should_close || g_bot.stop_requested) break;

		/* Heartbeat check */
		uint64_t now = monotonic_ms_now();
		if (hb_interval_ms > 0 && now >= next_hb_ms) {
			if (!acked) {
				uint8_t cpay[2] = { (uint8_t)(4000 >> 8), (uint8_t)(4000 & 0xFF) };
				(void)ws_send_frame(ssl, fd, 0x8, cpay, 2);
				should_close = 1;
				break;
			}
			acked = 0;
			next_hb_ms = now + hb_interval_ms;
			char hb[64];
			pthread_mutex_lock(&g_bot.mu);
			if (g_bot.has_seq) snprintf(hb, sizeof(hb), "{\"op\":1,\"d\":%lld}", (long long)g_bot.seq);
			else snprintf(hb, sizeof(hb), "{\"op\":1,\"d\":null}");
			pthread_mutex_unlock(&g_bot.mu);
			if (ws_send_json(ssl, fd, hb) != 0) {
				should_close = 1;
				break;
			}
		}

		/* Drain TLS buffer if pending without blocking on poll() */
		if (SSL_pending(ssl) <= 0) {
			int wait_ms = 500;
			if (hb_interval_ms > 0 && next_hb_ms > now) {
				uint64_t rem = next_hb_ms - now;
				if (rem < (uint64_t)wait_ms) wait_ms = (int)rem;
			}
			struct pollfd pfds[2];
			pfds[0].fd = fd;
			pfds[0].events = POLLIN;
			pfds[0].revents = 0;
			pfds[1].fd = g_bot.wake_fds[0];
			pfds[1].events = POLLIN;
			pfds[1].revents = 0;
			int nfds = (g_bot.wake_fds[0] >= 0) ? 2 : 1;
			int pr = poll(pfds, (nfds_t)nfds, wait_ms);
			if (pr < 0 && errno != EINTR) break;
			if (g_bot.stop_requested) break;
			if (pfds[0].revents & (POLLERR | POLLHUP)) {
				/* Still try reading remaining bytes before exiting */
			} else if (!(pfds[0].revents & POLLIN)) {
				continue;
			}
		}

		uint8_t tmp[16384];
		int n = SSL_read(ssl, tmp, (int)sizeof(tmp));
		if (n > 0) {
			if (rx_append(&rx, tmp, (size_t)n) != 0) break;
		} else {
			int err = SSL_get_error(ssl, n);
			if (err == SSL_ERROR_WANT_READ || err == SSL_ERROR_WANT_WRITE) continue;
			break;
		}
	}

	dc_sb_free(&frag);
	free(rx.data);
	SSL_shutdown(ssl);
	SSL_free(ssl);
	close(fd);

	if (reconnect_delay_ms > 0 && !g_bot.stop_requested) {
		interruptible_sleep_ms((uint64_t)reconnect_delay_ms);
	}

	if (is_fatal_close_code(close_code)) {
		const char *reason_txt =
			(close_code == 4004) ? "DISCORD_BOT_TOKEN was rejected" :
			(close_code == 4014) ? "turn on the Presence and Server Members intents on the bot's page in the Developer Portal" :
			NULL;
		pthread_mutex_lock(&g_bot.mu);
		snprintf(g_bot.state, sizeof(g_bot.state), "failed");
		if (reason_txt) {
			snprintf(g_bot.failure, sizeof(g_bot.failure), "%s", reason_txt);
		} else {
			snprintf(g_bot.failure, sizeof(g_bot.failure),
			         "Discord closed the connection (%d %s)", close_code, close_reason);
		}
		reset_state_locked();
		const fb_host_api *host = g_bot.host;
		char fmsg[256];
		snprintf(fmsg, sizeof(fmsg), "%s", g_bot.failure);
		pthread_mutex_unlock(&g_bot.mu);
		bot_log(host, 3, "Discord bot stopped: %s", fmsg);
	}
}

static void *bot_thread_main(void *arg) {
	(void)arg;
	SSL_CTX *ctx = SSL_CTX_new(TLS_client_method());
	if (!ctx) {
		pthread_mutex_lock(&g_bot.mu);
		snprintf(g_bot.state, sizeof(g_bot.state), "failed");
		snprintf(g_bot.failure, sizeof(g_bot.failure), "SSL_CTX_new failed");
		pthread_mutex_unlock(&g_bot.mu);
		return NULL;
	}
	SSL_CTX_set_default_verify_paths(ctx);
	SSL_CTX_set_verify(ctx, SSL_VERIFY_PEER, NULL);

	while (!g_bot.stop_requested) {
		char token[256];
		read_trimmed_bot_token(token, sizeof(token));
		if (!token[0]) break;

		run_one_gateway_session(ctx, token);
		if (g_bot.stop_requested) break;

		pthread_mutex_lock(&g_bot.mu);
		int failed = (strcmp(g_bot.state, "failed") == 0);
		int shift = (g_bot.retries < 6) ? g_bot.retries : 6;
		if (!failed) {
			g_bot.retries++;
			snprintf(g_bot.state, sizeof(g_bot.state), "connecting");
		}
		pthread_mutex_unlock(&g_bot.mu);

		if (failed) break;

		uint64_t base = 1000ULL << shift;
		if (base > 60000ULL) base = 60000ULL;
		uint16_t j = 0;
		(void)RAND_bytes((uint8_t *)&j, sizeof(j));
		interruptible_sleep_ms(base + (uint64_t)(j % 1000U));
	}

	SSL_CTX_free(ctx);
	return NULL;
}

void fb_discord_bot_init(const fb_host_api *host) {
	pthread_mutex_lock(&g_bot.mu);
	g_bot.host = host;
	g_bot.stop_requested = 0;

	const char *off = getenv("FRACITAL_DISCORD_BOT_OFFLINE");
	int offline_test = (off && strcmp(off, "1") == 0);

	char token[256];
	read_trimmed_bot_token(token, sizeof(token));

	if (offline_test || !token[0]) {
		snprintf(g_bot.state, sizeof(g_bot.state), "off");
		pthread_mutex_unlock(&g_bot.mu);
		return;
	}

	if (g_bot.thread_started) {
		pthread_mutex_unlock(&g_bot.mu);
		return;
	}

	if (pipe(g_bot.wake_fds) == 0) {
		for (int i = 0; i < 2; i++) {
			int fl = fcntl(g_bot.wake_fds[i], F_GETFL, 0);
			if (fl >= 0) (void)fcntl(g_bot.wake_fds[i], F_SETFL, fl | O_NONBLOCK);
		}
	} else {
		g_bot.wake_fds[0] = -1;
		g_bot.wake_fds[1] = -1;
	}

	snprintf(g_bot.state, sizeof(g_bot.state), "connecting");
	g_bot.failure[0] = '\0';
	if (pthread_create(&g_bot.thread, NULL, bot_thread_main, NULL) == 0) {
		g_bot.thread_started = 1;
	} else {
		snprintf(g_bot.state, sizeof(g_bot.state), "failed");
		if (g_bot.wake_fds[0] >= 0) close(g_bot.wake_fds[0]);
		if (g_bot.wake_fds[1] >= 0) close(g_bot.wake_fds[1]);
		g_bot.wake_fds[0] = -1;
		g_bot.wake_fds[1] = -1;
	}
	pthread_mutex_unlock(&g_bot.mu);
}

void fb_discord_bot_shutdown(void) {
	pthread_mutex_lock(&g_bot.mu);
	int joined = g_bot.thread_started;
	g_bot.stop_requested = 1;
	int wfd = g_bot.wake_fds[1];
	pthread_mutex_unlock(&g_bot.mu);

	if (wfd >= 0) {
		char b = 1;
		ssize_t nw = write(wfd, &b, 1);
		(void)nw;
	}
	if (joined) {
		pthread_join(g_bot.thread, NULL);
	}

	pthread_mutex_lock(&g_bot.mu);
	g_bot.thread_started = 0;
	if (g_bot.wake_fds[0] >= 0) close(g_bot.wake_fds[0]);
	if (g_bot.wake_fds[1] >= 0) close(g_bot.wake_fds[1]);
	g_bot.wake_fds[0] = -1;
	g_bot.wake_fds[1] = -1;
	reset_state_locked();
	snprintf(g_bot.state, sizeof(g_bot.state), "off");
	g_bot.session_id[0] = '\0';
	g_bot.resume_url[0] = '\0';
	g_bot.has_seq = 0;
	g_bot.seq = 0;
	g_bot.retries = 0;
	g_bot.host = NULL;
	pthread_mutex_unlock(&g_bot.mu);
}

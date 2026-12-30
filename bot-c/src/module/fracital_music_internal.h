/*
 * fracital_music_internal.h - Internal shared types, JSON DOM parser, string
 * builder, libcurl binary HTTP client, and music subsystem entry points for
 * fracital_music_catalog.c and fracital_music_stream.c.
 */
#ifndef FRACITAL_MUSIC_INTERNAL_H
#define FRACITAL_MUSIC_INTERNAL_H

#include "module_internal.h"

#include <stddef.h>
#include <stdint.h>

/* ---- Dynamic string / byte buffer ---- */

typedef struct m_sb {
	char *data;
	size_t len;
	size_t cap;
	int oom;
} m_sb;

void m_sb_init(m_sb *sb, size_t init_cap);
void m_sb_free(m_sb *sb);
void m_sb_append_n(m_sb *sb, const char *s, size_t n);
void m_sb_append(m_sb *sb, const char *s);
void m_sb_appendf(m_sb *sb, const char *fmt, ...);
void m_sb_append_json_str(m_sb *sb, const char *s);
void m_sb_append_json_str_or_null(m_sb *sb, const char *s);
void m_sb_append_url_enc(m_sb *sb, const char *s);

/* ---- Lightweight C11 JSON DOM parser ---- */

typedef enum mj_kind {
	MJ_NULL = 0,
	MJ_BOOL,
	MJ_NUM,
	MJ_STR,
	MJ_ARR,
	MJ_OBJ
} mj_kind;

typedef struct mj_val mj_val;

typedef struct mj_kv {
	char *key;
	mj_val *val;
} mj_kv;

struct mj_val {
	mj_kind kind;
	union {
		int boolean;
		double num;
		char *str;
		struct {
			mj_val **items;
			size_t len;
			size_t cap;
		} arr;
		struct {
			mj_kv *entries;
			size_t len;
			size_t cap;
		} obj;
	} u;
};

mj_val *mj_parse(const char *json, size_t len);
void mj_free(mj_val *v);
const mj_val *mj_obj_get(const mj_val *obj, const char *key);
const char *mj_str(const mj_val *v, const char *fallback);
double mj_num(const mj_val *v, double fallback);
int64_t mj_i64(const mj_val *v, int64_t fallback);
int mj_bool(const mj_val *v, int fallback);
size_t mj_arr_len(const mj_val *v);
const mj_val *mj_arr_get(const mj_val *v, size_t idx);

/* ---- Binary-capable HTTP client (libcurl IPv4 + test override hook) ---- */

typedef struct fb_music_http_resp {
	int status;
	char content_type[128];
	char content_range[128];
	int64_t content_length;
	uint8_t *body;
	size_t body_len;
} fb_music_http_resp;

typedef int (*fb_music_http_fn)(const char *method, const char *url,
                                const char *const *headers, size_t header_count,
                                const char *body, size_t body_len,
                                fb_music_http_resp *out);

void fb_music_set_http_client(fb_music_http_fn fn);
int fb_music_has_http_override(void);
void fb_music_http_resp_free(fb_music_http_resp *r);
int fb_music_http_request(const char *method, const char *url,
                          const char *const *headers, size_t header_count,
                          const char *body, size_t body_len,
                          size_t max_bytes, int timeout_sec,
                          fb_music_http_resp *out);

typedef int (*fb_music_ytdlp_fn)(const char *const *argv, size_t argc,
                                 char **stdout_out, size_t *stdout_len,
                                 char *stderr_out, size_t stderr_cap,
                                 int *exit_code_out);
void fb_music_set_ytdlp_runner(fb_music_ytdlp_fn fn);

int fb_music_is_shutting_down(void);

/* ---- Shared music formatting, URL, & normalization helpers ---- */

char *fb_music_strdup(const char *s);
void fb_music_trim(char *s);
void fb_music_url_decode(const char *src, char *dst, size_t cap, int plus_as_space);
void fb_music_artwork_hd(const char *raw, char *out, size_t cap);
const char *fb_music_album_type(const char *title);
int fb_music_is_explicit_edition(const char *explicitness);
void fb_music_build_stream_url(m_sb *sb, const char *id, const char *title,
                               const char *artist, int explicit_flag, int duration_sec);
void fb_music_norm_ascii(const char *src, char *out, size_t cap, int keep_spaces);
int fb_music_contains_word_ci(const char *haystack, const char *word);
int fb_music_send_json_cached(hw_app_http_resp *resp, int status, const char *json, const char *cache_ctrl);

/* Last.fm API key helper (from env LASTFM_API_KEY). */
int fb_music_has_lastfm_key(char *out, size_t cap);
mj_val *fb_music_lastfm_call(const char *const *kv_pairs, size_t pair_count);

/* ---- Sub-module dispatchers ---- */

int fb_music_catalog_on_http(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp);
int fb_music_stream_on_http(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp);
void fb_music_catalog_shutdown(void);
void fb_music_stream_init(void);
void fb_music_stream_shutdown(void);

#endif

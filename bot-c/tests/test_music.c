/*
 * test_music.c - Offline unit & integration tests for Fracital C11
 * /api/music endpoints: catalog, search, radio, metadata, Innertube resolution,
 * Range playback, failover, and LRU disk cache.
 */
#define _POSIX_C_SOURCE 200809L

#include "fracital_bot_abi.h"
#include "fracital_music_internal.h"
#include "module_internal.h"

#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <unistd.h>

extern const fb_feature_module *fracital_bot_feature_v1(void);

typedef struct mock_music_env {
	int cdn_fetches;
	int cdn_fail_first;
	uint8_t audio_bytes[64];
} mock_music_env;

static mock_music_env g_m;

static void set_resp_str(fb_music_http_resp *out, int status, const char *ct, const char *s) {
	out->status = status;
	snprintf(out->content_type, sizeof(out->content_type), "%s", ct);
	size_t n = strlen(s);
	out->body = malloc(n + 1);
	assert(out->body != NULL);
	memcpy(out->body, s, n + 1);
	out->body_len = n;
	out->content_length = (int64_t)n;
}

static int mock_music_http(const char *method, const char *url,
                           const char *const *headers, size_t header_count,
                           const char *body, size_t body_len,
                           fb_music_http_resp *out) {
	(void)method;
	(void)body_len;

	if (strstr(url, "rss.marketingtools.apple.com") != NULL) {
		set_resp_str(out, 200, "application/json",
		             "{\"feed\":{\"results\":[{\"id\":\"202\"},{\"id\":\"101\"}]}}");
		return 0;
	}
	if (strstr(url, "itunes.apple.com/lookup?id=202,101") != NULL) {
		set_resp_str(out, 200, "application/json",
		             "{\"results\":["
		             "{\"wrapperType\":\"track\",\"kind\":\"song\",\"trackId\":101,\"trackName\":\"Track A\","
		             "\"artistId\":200,\"artistName\":\"Artist A\",\"collectionId\":100,\"collectionName\":\"Alb A\","
		             "\"trackTimeMillis\":200000,\"artworkUrl100\":\"https://img/100x100bb.jpg\",\"trackExplicitness\":\"notExplicit\"},"
		             "{\"wrapperType\":\"track\",\"kind\":\"song\",\"trackId\":202,\"trackName\":\"Track B\","
		             "\"artistId\":201,\"artistName\":\"Artist B\",\"collectionId\":102,\"collectionName\":\"Alb B\","
		             "\"trackTimeMillis\":210000,\"artworkUrl100\":\"https://img/100x100bb.jpg\",\"trackExplicitness\":\"explicit\"}"
		             "]}");
		return 0;
	}
	if (strstr(url, "itunes.apple.com/search?") != NULL && strstr(url, "entity=song") != NULL) {
		set_resp_str(out, 200, "application/json",
		             "{\"results\":["
		             "{\"wrapperType\":\"track\",\"kind\":\"song\",\"trackId\":12345,\"trackName\":\"One More Time\","
		             "\"artistId\":200,\"artistName\":\"Daft Punk\",\"collectionId\":100,\"collectionName\":\"Discovery\","
		             "\"trackTimeMillis\":321000,\"artworkUrl100\":\"https://img/100x100bb.jpg\",\"trackExplicitness\":\"explicit\"},"
		             "{\"wrapperType\":\"track\",\"kind\":\"song\",\"trackId\":99999,\"trackName\":\"One More Time Karaoke\","
		             "\"artistId\":999,\"artistName\":\"Karaoke Kings\",\"collectionId\":998,\"collectionName\":\"Karaoke Hits\","
		             "\"trackTimeMillis\":320000,\"artworkUrl100\":\"https://img/100x100bb.jpg\"}"
		             "]}");
		return 0;
	}
	if (strstr(url, "itunes.apple.com/search?") != NULL && strstr(url, "entity=album") != NULL) {
		set_resp_str(out, 200, "application/json",
		             "{\"results\":["
		             "{\"wrapperType\":\"collection\",\"collectionId\":100,\"collectionName\":\"Discovery\","
		             "\"artistId\":200,\"artistName\":\"Daft Punk\",\"artworkUrl100\":\"https://img/100x100bb.jpg\","
		             "\"trackCount\":14,\"releaseDate\":\"2001-03-12T08:00:00Z\"}"
		             "]}");
		return 0;
	}
	if (strstr(url, "itunes.apple.com/search?") != NULL && strstr(url, "entity=musicArtist") != NULL) {
		set_resp_str(out, 200, "application/json",
		             "{\"results\":[{\"artistId\":200,\"artistName\":\"Daft Punk\"}]}");
		return 0;
	}
	if (strstr(url, "itunes.apple.com/lookup?id=100&entity=song") != NULL) {
		set_resp_str(out, 200, "application/json",
		             "{\"results\":["
		             "{\"wrapperType\":\"collection\",\"collectionId\":100,\"collectionName\":\"Discovery\","
		             "\"artistId\":200,\"artistName\":\"Daft Punk\",\"artworkUrl100\":\"https://img/100x100bb.jpg\",\"trackCount\":14},"
		             "{\"wrapperType\":\"track\",\"kind\":\"song\",\"trackId\":12345,\"trackName\":\"One More Time\","
		             "\"artistName\":\"Daft Punk\",\"collectionId\":100,\"collectionName\":\"Discovery\","
		             "\"trackTimeMillis\":321000,\"artworkUrl100\":\"https://img/100x100bb.jpg\",\"trackExplicitness\":\"notExplicit\"}"
		             "]}");
		return 0;
	}
	if (strstr(url, "itunes.apple.com/lookup?id=200&entity=song") != NULL) {
		set_resp_str(out, 200, "application/json",
		             "{\"results\":["
		             "{\"wrapperType\":\"track\",\"kind\":\"song\",\"trackId\":12345,\"trackName\":\"One More Time\","
		             "\"artistId\":200,\"artistName\":\"Daft Punk\",\"collectionId\":100,\"collectionName\":\"Discovery\","
		             "\"trackTimeMillis\":321000,\"artworkUrl100\":\"https://img/100x100bb.jpg\"}"
		             "]}");
		return 0;
	}
	if (strstr(url, "itunes.apple.com/lookup?id=200&entity=album") != NULL) {
		set_resp_str(out, 200, "application/json",
		             "{\"results\":["
		             "{\"wrapperType\":\"collection\",\"collectionId\":100,\"collectionName\":\"Discovery\","
		             "\"artistId\":200,\"artistName\":\"Daft Punk\",\"artworkUrl100\":\"https://img/100x100bb.jpg\","
		             "\"trackCount\":14,\"releaseDate\":\"2001-03-12T08:00:00Z\"}"
		             "]}");
		return 0;
	}
	if (strstr(url, "itunes.apple.com/lookup?id=100&country=US") != NULL ||
	    strstr(url, "itunes.apple.com/lookup?id=12345") != NULL) {
		set_resp_str(out, 200, "application/json",
		             "{\"results\":[{\"wrapperType\":\"collection\",\"primaryGenreName\":\"Electronic\","
		             "\"copyright\":\"2001 Daft Life\",\"releaseDate\":\"2001-03-12T08:00:00Z\"}]}");
		return 0;
	}
	if (strstr(url, "api.deezer.com/search/artist") != NULL) {
		set_resp_str(out, 200, "application/json",
		             "{\"data\":[{\"id\":27,\"name\":\"Daft Punk\","
		             "\"picture_medium\":\"https://dz/med.jpg\",\"picture_big\":\"https://dz/big.jpg\","
		             "\"picture_xl\":\"https://dz/xl.jpg\",\"nb_fan\":4500000}]}");
		return 0;
	}
	if (strstr(url, "api.deezer.com/search?") != NULL) {
		set_resp_str(out, 200, "application/json",
		             "{\"data\":[{\"id\":3135556,\"title\":\"One More Time\",\"duration\":321,\"rank\":900000,"
		             "\"artist\":{\"id\":27,\"name\":\"Daft Punk\"},"
		             "\"album\":{\"id\":302127,\"title\":\"Discovery\",\"cover_big\":\"https://dz/alb.jpg\"}}]}");
		return 0;
	}
	if (strstr(url, "api.deezer.com/artist/27/top") != NULL) {
		set_resp_str(out, 200, "application/json",
		             "{\"data\":[{\"id\":3135556,\"title\":\"One More Time\",\"duration\":321,\"rank\":900000,"
		             "\"artist\":{\"id\":27,\"name\":\"Daft Punk\"},\"album\":{\"title\":\"Discovery\",\"cover_big\":\"https://dz/alb.jpg\"}},"
		             "{\"id\":3135557,\"title\":\"Harder Better Faster Stronger\",\"duration\":224,\"rank\":850000,"
		             "\"artist\":{\"id\":27,\"name\":\"Daft Punk\"},\"album\":{\"title\":\"Discovery\",\"cover_big\":\"https://dz/alb.jpg\"}}]}");
		return 0;
	}
	if (strstr(url, "api.deezer.com/artist/27/related") != NULL) {
		set_resp_str(out, 200, "application/json",
		             "{\"data\":[{\"id\":28,\"name\":\"Justice\",\"picture_big\":\"https://dz/j.jpg\",\"nb_fan\":1200000}]}");
		return 0;
	}
	if (strstr(url, "api.deezer.com/artist/28/top") != NULL) {
		set_resp_str(out, 200, "application/json",
		             "{\"data\":[{\"id\":4001,\"title\":\"D.A.N.C.E.\",\"duration\":242,\"rank\":800000,"
		             "\"artist\":{\"id\":28,\"name\":\"Justice\"},\"album\":{\"title\":\"Cross\",\"cover_big\":\"https://dz/c.jpg\"}}]}");
		return 0;
	}
	if (strstr(url, "en.wikipedia.org/api/rest_v1/page/summary/") != NULL) {
		set_resp_str(out, 200, "application/json",
		             "{\"type\":\"standard\",\"description\":\"French electronic music duo\",\"extract\":\"Daft Punk were a French electronic duo.\"}");
		return 0;
	}
	if (strstr(url, "theaudiodb.com") != NULL) {
		set_resp_str(out, 200, "application/json",
		             "{\"artists\":[{\"strArtist\":\"Daft Punk\",\"strMusicBrainzID\":\"056e4f3e-d505-4dad-8ec1-d04f521cbb56\","
		             "\"strArtistThumb\":\"https://adb/thumb.jpg\"}]}");
		return 0;
	}
	if (strstr(url, "musicbrainz.org/ws/2/artist/") != NULL) {
		set_resp_str(out, 200, "application/json",
		             "{\"id\":\"056e4f3e-d505-4dad-8ec1-d04f521cbb56\","
		             "\"relations\":[{\"type\":\"youtube\",\"url\":{\"resource\":\"https://www.youtube.com/daftpunk\"}}]}");
		return 0;
	}
	if (strstr(url, "musicbrainz.org/ws/2/recording?") != NULL) {
		set_resp_str(out, 200, "application/json",
		             "{\"recordings\":[{\"id\":\"rec-1\",\"title\":\"One More Time\",\"score\":100,\"video\":false}]}");
		return 0;
	}
	if (strstr(url, "musicbrainz.org/ws/2/recording/rec-1") != NULL) {
		set_resp_str(out, 200, "application/json",
		             "{\"id\":\"rec-1\",\"artist-credit\":[{\"name\":\"Daft Punk\"}],"
		             "\"relations\":[{\"type\":\"producer\",\"target-type\":\"artist\",\"artist\":{\"name\":\"Thomas Bangalter\"}}]}");
		return 0;
	}
	if (strstr(url, "musicbrainz.org/ws/2/release?") != NULL) {
		set_resp_str(out, 200, "application/json",
		             "{\"releases\":[{\"id\":\"rel-1\",\"title\":\"Discovery\",\"score\":100}]}");
		return 0;
	}
	if (strstr(url, "musicbrainz.org/ws/2/release/rel-1") != NULL) {
		set_resp_str(out, 200, "application/json",
		             "{\"id\":\"rel-1\",\"label-info\":[{\"label\":{\"name\":\"Virgin\"}}],\"relations\":[]}");
		return 0;
	}
	if (strstr(url, "ws.audioscrobbler.com") != NULL) {
		set_resp_str(out, 200, "application/json",
		             "{\"track\":{\"listeners\":\"1200000\",\"playcount\":\"15000000\",\"url\":\"https://last.fm/tr\"},"
		             "\"artist\":{\"stats\":{\"listeners\":\"4000000\",\"playcount\":\"200000000\"}},"
		             "\"album\":{\"listeners\":\"900000\",\"playcount\":\"12000000\",\"url\":\"https://last.fm/al\"}}");
		return 0;
	}
	if (strstr(url, "youtube.com/sw.js_data") != NULL) {
		set_resp_str(out, 200, "application/json",
		             ")]}'[[null,null,[[[\"0\",null,null,null,null,null,null,null,null,null,null,null,null,\"VISITOR_DATA_TOKEN_123456\"]]]]]");
		return 0;
	}
	if (strstr(url, "youtube.com/youtubei/v1/search") != NULL) {
		if (body && strstr(body, "official music video") != NULL) {
			set_resp_str(out, 200, "application/json",
			             "{\"contents\":{\"a\":{\"videoRenderer\":{\"videoId\":\"FGBhQbmPwH8\","
			             "\"title\":{\"runs\":[{\"text\":\"Daft Punk - One More Time (Official Video)\"}]},"
			             "\"ownerText\":{\"runs\":[{\"text\":\"Daft Punk\"}]},"
			             "\"lengthText\":{\"simpleText\":\"5:22\"},"
			             "\"viewCountText\":{\"simpleText\":\"629,000,000 views\"}}}}}");
		} else {
			set_resp_str(out, 200, "application/json",
			             "{\"contents\":{\"list\":["
			             "{\"videoRenderer\":{\"videoId\":\"FAILVIDEO11\",\"title\":{\"runs\":[{\"text\":\"One More Time\"}]},"
			             "\"ownerText\":{\"runs\":[{\"text\":\"Daft Punk - Topic\"}]},\"lengthText\":{\"simpleText\":\"5:21\"},"
			             "\"viewCountText\":{\"simpleText\":\"99,000,000 views\"},"
			             "\"detailedMetadataSnippets\":[{\"snippetText\":{\"runs\":[{\"text\":\"Provided to YouTube by Virgin\"}]}}]}},"
			             "{\"videoRenderer\":{\"videoId\":\"A2VpR8HahKc\",\"title\":{\"runs\":[{\"text\":\"Daft Punk - One More Time (Official Audio)\"}]},"
			             "\"ownerText\":{\"runs\":[{\"text\":\"Daft Punk\"}]},\"lengthText\":{\"simpleText\":\"5:21\"},"
			             "\"viewCountText\":{\"simpleText\":\"39,000,000 views\"}}}"
			             "]}}");
		}
		return 0;
	}
	if (strstr(url, "youtube.com/youtubei/v1/player") != NULL) {
		if (body && strstr(body, "FAILVIDEO11") != NULL && g_m.cdn_fail_first) {
			set_resp_str(out, 200, "application/json",
			             "{\"playabilityStatus\":{\"status\":\"UNPLAYABLE\",\"reason\":\"Blocked\"}}");
			return 0;
		}
		set_resp_str(out, 200, "application/json",
		             "{\"playabilityStatus\":{\"status\":\"OK\"},"
		             "\"streamingData\":{\"adaptiveFormats\":["
		             "{\"url\":\"https://cdn.example/audio?clen=64\",\"mimeType\":\"audio/mp4; codecs=\\\"mp4a.40.2\\\"\",\"bitrate\":128000,\"contentLength\":\"64\"}"
		             "]}}");
		return 0;
	}
	if (strstr(url, "cdn.example/audio") != NULL) {
		g_m.cdn_fetches++;
		size_t total = sizeof(g_m.audio_bytes);
		long long start = 0, end = (long long)total - 1;
		int is_range = 0;
		for (size_t i = 0; i < header_count; i++) {
			if (headers[i] && strncasecmp(headers[i], "Range: bytes=", 13) == 0) {
				is_range = 1;
				sscanf(headers[i] + 13, "%lld-%lld", &start, &end);
			}
		}
		if (start < 0) start = 0;
		if (end >= (long long)total || end < start) end = (long long)total - 1;
		size_t n = (size_t)(end - start + 1);
		out->status = is_range ? 206 : 200;
		snprintf(out->content_type, sizeof(out->content_type), "audio/mp4");
		if (is_range) {
			snprintf(out->content_range, sizeof(out->content_range),
			         "bytes %lld-%lld/%zu", (long long)start, (long long)end, total);
		}
		out->content_length = (int64_t)n;
		out->body = malloc(n);
		assert(out->body != NULL);
		memcpy(out->body, g_m.audio_bytes + start, n);
		out->body_len = n;
		return 0;
	}
	set_resp_str(out, 404, "application/json", "{}");
	return 0;
}

static void free_resp(hw_app_http_resp *r) {
	if (r->body && r->body != r->inline_body) free(r->body);
	memset(r, 0, sizeof(*r));
}

static int do_http(const fb_feature_module *mod, void *st, const char *method,
                   const char *path, const char *query, const hw_app_header *hdrs,
                   size_t hdr_count, hw_app_http_resp *resp) {
	memset(resp, 0, sizeof(*resp));
	hw_app_http_req req;
	memset(&req, 0, sizeof(req));
	req.method = method;
	req.path = path;
	req.query = query ? query : "";
	req.host = "fracit.al";
	req.client_ip = "203.0.113.10";
	req.headers = hdrs;
	req.header_count = hdr_count;
	return mod->on_http(st, &req, resp);
}

static int resp_has_hdr_prefix(const hw_app_http_resp *r, const char *prefix) {
	size_t n = strlen(prefix);
	for (size_t i = 0; i < r->extra_header_count; i++) {
		if (strncasecmp(r->extra_headers[i], prefix, n) == 0) return 1;
	}
	return 0;
}

static const char *resp_get_hdr_val(const hw_app_http_resp *r, const char *prefix) {
	size_t n = strlen(prefix);
	for (size_t i = 0; i < r->extra_header_count; i++) {
		if (strncasecmp(r->extra_headers[i], prefix, n) == 0) {
			const char *v = r->extra_headers[i] + n;
			while (*v == ' ' || *v == '\t') v++;
			return v;
		}
	}
	return NULL;
}

static int g_ytdlp_calls = 0;
static int g_ytdlp_saw_force_ipv4 = 0;
static int g_ytdlp_saw_dashdash = 0;
static int g_ytdlp_saw_scsearch = 0;

static int mock_ytdlp_runner(const char *const *argv, size_t argc,
                             char **stdout_out, size_t *stdout_len,
                             char *stderr_out, size_t stderr_cap,
                             int *exit_code_out) {
	(void)stderr_out;
	(void)stderr_cap;
	g_ytdlp_calls++;
	int has_ipv4 = 0, has_dd = 0, is_sc = 0;
	for (size_t i = 0; i < argc; i++) {
		if (strcmp(argv[i], "--force-ipv4") == 0) has_ipv4 = 1;
		if (strcmp(argv[i], "--") == 0) has_dd = 1;
		if (strncmp(argv[i], "scsearch5:", 10) == 0) is_sc = 1;
	}
	if (has_ipv4) g_ytdlp_saw_force_ipv4 = 1;
	if (has_dd) g_ytdlp_saw_dashdash = 1;
	if (is_sc) g_ytdlp_saw_scsearch = 1;

	const char *json =
		"{\"url\":\"https://cdn.example/audio?clen=64\",\"ext\":\"m4a\","
		"\"protocol\":\"https\",\"duration\":200,\"filesize\":64,"
		"\"http_headers\":{\"User-Agent\":\"yt-dlp-test/1.0\"}}\n";
	size_t n = strlen(json);
	*stdout_out = malloc(n + 1);
	assert(*stdout_out != NULL);
	memcpy(*stdout_out, json, n + 1);
	*stdout_len = n;
	if (exit_code_out) *exit_code_out = 0;
	return 0;
}

int main(void) {
	char tmpdir[128];
	snprintf(tmpdir, sizeof(tmpdir), "/tmp/fracital-music-test-%d", (int)getpid());
	setenv("MUSIC_CACHE_DIR", tmpdir, 1);
	setenv("LASTFM_API_KEY", "test_lfm_key", 1);

	memset(&g_m, 0, sizeof(g_m));
	g_m.cdn_fail_first = 1;
	for (size_t i = 0; i < sizeof(g_m.audio_bytes); i++) {
		g_m.audio_bytes[i] = (uint8_t)('A' + (i % 26));
	}
	fb_music_set_http_client(mock_music_http);

	hw_app_host_ctx hw;
	memset(&hw, 0, sizeof(hw));
	hw.abi_version = HW_APP_ABI_VERSION;
	fb_host_api host;
	memset(&host, 0, sizeof(host));
	host.abi_version = FRACITAL_BOT_ABI_VERSION;
	host.hw = &hw;

	const fb_feature_module *mod = fracital_bot_feature_v1();
	assert(mod != NULL);
	char err[128] = { 0 };
	void *st = mod->init(&host, NULL, err, sizeof(err));
	assert(st != NULL);

	hw_app_http_resp resp;

	/* 1. Health (exact music-stream.ts schema) */
	assert(do_http(mod, st, "GET", "/api/music/health", NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"status\":\"ok\"") != NULL);
	assert(strstr((const char *)resp.body, "\"lastfm\":true") != NULL);
	assert(strstr((const char *)resp.body, "\"videos\":") != NULL);
	assert(strstr((const char *)resp.body, "\"maxBytes\":") != NULL);
	assert(strstr((const char *)resp.body, "\"hits\":{\"diskHits\":") != NULL);
	assert(strstr((const char *)resp.body, "\"ytDlp\":") != NULL);
	assert(strstr((const char *)resp.body, "\"youtubeBlocked\":false") != NULL);
	free_resp(&resp);

	/* 2. Charts preserve Apple RSS order (202 before 101) & 600x600bb artwork */
	assert(do_http(mod, st, "GET", "/api/music/charts", "limit=5", NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	const char *p202 = strstr((const char *)resp.body, "\"id\":\"202\"");
	const char *p101 = strstr((const char *)resp.body, "\"id\":\"101\"");
	assert(p202 != NULL && p101 != NULL && p202 < p101);
	assert(strstr((const char *)resp.body, "600x600bb") != NULL);
	free_resp(&resp);

	/* 3. Search + brief=1 artist PFP + karaoke filtering */
	assert(do_http(mod, st, "GET", "/api/music/search", "q=daft+punk&brief=1", NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "One More Time") != NULL);
	assert(strstr((const char *)resp.body, "Karaoke Kings") == NULL);
	assert(strstr((const char *)resp.body, "https://dz/med.jpg") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/music/search", "q=daft+punk", NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"albums\":[{") != NULL);
	assert(strstr((const char *)resp.body, "https://dz/big.jpg") != NULL);
	free_resp(&resp);

	/* 4. Album, Artist, Artist Top, Radio */
	assert(do_http(mod, st, "GET", "/api/music/album/100", NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"title\":\"Discovery\"") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/music/artist/200", NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"name\":\"Daft Punk\"") != NULL);
	assert(strstr((const char *)resp.body, "\"listeners\":4000000") != NULL);
	assert(strstr((const char *)resp.body, "\"similar\":[{\"name\":\"Justice\"") != NULL);
	assert(strstr((const char *)resp.body, "\"fans\":1200000,\"listeners\":4000000") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/music/artist/200/top", "limit=5", NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "Harder Better Faster Stronger") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/music/radio", "artist=Daft%20Punk&title=One%20More%20Time&limit=5", NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"seed\":{\"artist\":\"Daft Punk\"") != NULL);
	assert(strstr((const char *)resp.body, "Justice") != NULL);
	free_resp(&resp);

	/* 5. Playback: warm, Range 206 (with failover), suffix range, HEAD, full GET + disk cache hit, 416 */
	assert(do_http(mod, st, "GET", "/api/music/playback/12345",
	               "title=One%20More%20Time&artist=Daft%20Punk&explicit=1&dur=321&warm=1",
	               NULL, 0, &resp) == 1);
	assert(resp.status == 204);
	free_resp(&resp);

	/* Give background warm thread a brief moment to settle before deterministic Range test */
	struct timespec ts = { 0, 50000000L };
	nanosleep(&ts, NULL);

	hw_app_header r_hdr[1] = { { "Range", "bytes=0-15" } };
	assert(do_http(mod, st, "GET", "/api/music/playback/98765",
	               "title=One%20More%20Time&artist=Daft%20Punk&explicit=1&dur=321",
	               r_hdr, 1, &resp) == 1);
	assert(resp.status == 206);
	assert(strcmp(resp.content_type, "audio/mp4") == 0);
	assert(resp_has_hdr_prefix(&resp, "Accept-Ranges: bytes"));
	assert(resp_has_hdr_prefix(&resp, "Content-Range: bytes 0-15/64"));
	assert(resp.body_len == 16 && memcmp(resp.body, g_m.audio_bytes, 16) == 0);
	free_resp(&resp);

	hw_app_header s_hdr[1] = { { "Range", "  BYTES=-16" } };
	assert(do_http(mod, st, "GET", "/api/music/playback/98765",
	               "title=One%20More%20Time&artist=Daft%20Punk&explicit=1&dur=321",
	               s_hdr, 1, &resp) == 1);
	assert(resp.status == 206);
	assert(resp_has_hdr_prefix(&resp, "Content-Range: bytes 48-63/64"));
	assert(resp.body_len == 16 && memcmp(resp.body, g_m.audio_bytes + 48, 16) == 0);
	free_resp(&resp);

	assert(do_http(mod, st, "HEAD", "/api/music/playback/98765",
	               "title=One%20More%20Time&artist=Daft%20Punk&explicit=1&dur=321",
	               r_hdr, 1, &resp) == 1);
	assert(resp.status == 206);
	assert(resp.body_len == 0);
	free_resp(&resp);

	/* 11-digit numeric catalog ID must NOT collide with 11-char YouTube video ID */
	assert(do_http(mod, st, "GET", "/api/music/playback/12345678901",
	               "title=One%20More%20Time&artist=Daft%20Punk&explicit=1&dur=321",
	               r_hdr, 1, &resp) == 1);
	assert(resp.status == 206);
	assert(resp.body_len == 16);
	free_resp(&resp);

	/* Force a full 200 GET on a distinct key to guarantee synchronous disk_put_bytes, then verify disk hit + If-Range + 416 */
	assert(do_http(mod, st, "GET", "/api/music/playback/A2VpR8HahKc", NULL, NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(resp.body_len == 64);
	free_resp(&resp);

	int fetches_before = g_m.cdn_fetches;
	assert(do_http(mod, st, "GET", "/api/music/playback/A2VpR8HahKc", NULL, r_hdr, 1, &resp) == 1);
	assert(resp.status == 206);
	assert(g_m.cdn_fetches == fetches_before); /* Served straight from disk! */
	assert(resp.body_len == 16);
	const char *etag_val = resp_get_hdr_val(&resp, "ETag:");
	assert(etag_val != NULL && etag_val[0] == '"');
	char etag_copy[64];
	snprintf(etag_copy, sizeof(etag_copy), "%s", etag_val);
	free_resp(&resp);

	/* Safari If-Range matching strong ETag -> 206 */
	hw_app_header ifr_ok[2] = { { "Range", "bytes=0-15" }, { "If-Range", etag_copy } };
	assert(do_http(mod, st, "GET", "/api/music/playback/A2VpR8HahKc", NULL, ifr_ok, 2, &resp) == 1);
	assert(resp.status == 206);
	assert(resp.body_len == 16);
	free_resp(&resp);

	/* Safari If-Range mismatched ETag -> 200 full representation */
	hw_app_header ifr_bad[2] = { { "Range", "bytes=0-15" }, { "If-Range", "\"stale-etag\"" } };
	assert(do_http(mod, st, "GET", "/api/music/playback/A2VpR8HahKc", NULL, ifr_bad, 2, &resp) == 1);
	assert(resp.status == 200);
	assert(resp.body_len == 64);
	free_resp(&resp);

	/* Safari If-Range weak ETag -> never matches per RFC 9110 §13.1.5 -> 200 full representation */
	char weak_etag[72];
	snprintf(weak_etag, sizeof(weak_etag), "W/%s", etag_copy);
	hw_app_header ifr_weak[2] = { { "Range", "bytes=0-15" }, { "If-Range", weak_etag } };
	assert(do_http(mod, st, "GET", "/api/music/playback/A2VpR8HahKc", NULL, ifr_weak, 2, &resp) == 1);
	assert(resp.status == 200);
	assert(resp.body_len == 64);
	free_resp(&resp);

	hw_app_header bad_hdr[1] = { { "Range", "bytes=999-1000" } };
	assert(do_http(mod, st, "GET", "/api/music/playback/A2VpR8HahKc", NULL, bad_hdr, 1, &resp) == 1);
	assert(resp.status == 416);
	assert(resp_has_hdr_prefix(&resp, "Accept-Ranges: bytes"));
	assert(resp_has_hdr_prefix(&resp, "Content-Range: bytes */64"));
	free_resp(&resp);

	/* yt-dlp execvp Tier 2 fallback (strict argv array, --force-ipv4, -- separator) */
	fb_music_set_ytdlp_runner(mock_ytdlp_runner);
	assert(do_http(mod, st, "GET", "/api/music/playback/FAILVIDEO11", NULL, r_hdr, 1, &resp) == 1);
	assert(resp.status == 206);
	assert(resp.body_len == 16);
	assert(g_ytdlp_calls >= 1);
	assert(g_ytdlp_saw_force_ipv4 == 1);
	assert(g_ytdlp_saw_dashdash == 1);
	free_resp(&resp);
	fb_music_set_ytdlp_runner(NULL);

	/* 6. Plays, Music Video, Artist Videos, Extras, Info, Credits */
	assert(do_http(mod, st, "GET", "/api/music/plays", "title=One%20More%20Time&artist=Daft%20Punk", NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"plays\":138000000") != NULL);
	assert(strstr((const char *)resp.body, "\"official\":true") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/music/music-video", "title=One%20More%20Time&artist=Daft%20Punk", NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"videoId\":\"FGBhQbmPwH8\"") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/music/artist-videos", "name=Daft%20Punk", NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"videoId\":\"FGBhQbmPwH8\"") != NULL);
	assert(strstr((const char *)resp.body, "\"title\":\"One More Time\"") != NULL);
	assert(strstr((const char *)resp.body, "\"rawTitle\":\"Daft Punk - One More Time (Official Video)\"") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/music/artist-extras", "name=Daft%20Punk", NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"kind\":\"youtube\"") != NULL);
	assert(strstr((const char *)resp.body, "https://adb/thumb.jpg") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/music/song-info", "title=One%20More%20Time&artist=Daft%20Punk&albumId=100", NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"releaseDate\":\"2001-03-12T08:00:00Z\"") != NULL);
	assert(strstr((const char *)resp.body, "\"listeners\":1200000") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/music/album-info", "title=Discovery&artist=Daft%20Punk&id=100", NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "\"genre\":\"Electronic\"") != NULL);
	assert(strstr((const char *)resp.body, "\"label\":\"Virgin\"") != NULL);
	free_resp(&resp);

	assert(do_http(mod, st, "GET", "/api/music/song-credits", "title=One%20More%20Time&artist=Daft%20Punk", NULL, 0, &resp) == 1);
	assert(resp.status == 200);
	assert(strstr((const char *)resp.body, "Thomas Bangalter") != NULL);
	free_resp(&resp);

	mod->destroy(st);

	/* Clean up temp disk cache */
	char cmd[256];
	snprintf(cmd, sizeof(cmd), "rm -rf %s", tmpdir);
	(void)system(cmd);

	printf("test_music: ALL PASSED\n");
	return 0;
}

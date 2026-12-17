/*
 * fracital_api.h - Non-sensitive Fracital backend HTTP APIs ported to C11.
 *
 * Covers public and authenticated endpoints for announcements, blog, store,
 * profiles, playlists, streaks, activity, comments, feedback, user data export,
 * and Stripe billing status + HMAC-SHA256 webhook verification.
 */
#ifndef FRACITAL_API_H
#define FRACITAL_API_H

#include <stddef.h>
#include <stdint.h>

#include "fracital_bot_abi.h"

#ifdef __cplusplus
extern "C" {
#endif

#define FB_STRIPE_WEBHOOK_TOLERANCE_SEC 300LL
#define FB_ANNOUNCEMENTS_CACHE_KEY      "fracital:announcements:live"
#define FB_ANNOUNCEMENTS_CACHE_TTL_MS   15000ULL

struct fb_mod_state;

/*
 * Verifies a Stripe `Stripe-Signature` header ("t=<unix>,v1=<hex_hmac>...")
 * against the raw request payload using OpenSSL HMAC-SHA256 and constant-time
 * CRYPTO_memcmp, enforcing a replay window of `tolerance_sec` around `now_sec`.
 *
 * Returns 1 if valid, 0 if invalid/tampered/expired, -1 on error.
 */
int fb_stripe_verify_signature(const char *sig_header, const char *payload, size_t payload_len,
                               const char *secret, int64_t now_sec, int64_t tolerance_sec);

/*
 * Normalizes a song or album comment target ("artist|name", lowercase,
 * bracketed suffixes stripped, non-alphanumeric chars removed) matching
 * Fracital's comments.ts targetKey().
 */
size_t fb_comment_target_key(const char *name, const char *artist, char *out, size_t out_cap);

/*
 * Escapes HTML special characters (<, >, &, ", ') and strips control chars
 * for safe storage/rendering of user-supplied comments and feedback text.
 */
size_t fb_html_escape(const char *src, char *dst, size_t dst_cap);

/*
 * Dispatches HTTP requests for:
 *   - /api/announcements
 *   - /api/blog, /api/blog/<slug>
 *   - /api/store, /api/store/<id>
 *   - /api/profiles/<handle>
 *   - /api/me/profile, /api/me/public-profile
 *   - /api/me/playlists, /api/me/playlists/<id>
 *   - /api/me/streaks, /api/me/activity
 *   - /api/me/export
 *   - /api/me/billing/status
 *   - /api/comments, /api/me/comments
 *   - /api/feedback, /api/me/feedback
 *   - /api/billing/webhook
 *
 * Returns 1 if handled, 0 to pass through, -1 on internal error.
 */
int fb_api_on_http(struct fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp);

#ifdef __cplusplus
}
#endif

#endif

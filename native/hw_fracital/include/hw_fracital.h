#ifndef HW_FRACITAL_H
#define HW_FRACITAL_H

#include <stddef.h>
#include <stdint.h>
#include <holywisp/app.h>

#ifdef __cplusplus
extern "C" {
#endif

#if defined(__GNUC__) || defined(__clang__)
#define FRACITAL_EXPORT __attribute__((visibility("default")))
#else
#define FRACITAL_EXPORT
#endif

/* Dynamic holyWisp app module entry point (HW_APP_ABI_VERSION 1). */
FRACITAL_EXPORT const hw_app_module *hw_app_module_v1(void);

/* Exposed helpers for unit, red-team, and benchmark tests. */
int fracital_ad_hostname(const char *raw_host, char *out, size_t out_cap);
int fracital_cloak_paths(const char *hostname,
                         char *loader_out, size_t loader_cap,
                         char *app_out, size_t app_cap,
                         char *embed_out, size_t embed_cap);
char *fracital_inject_ad_tag(const char *html, size_t html_len,
                             const char *raw_host, size_t *out_len);
char *fracital_inject_uncloak_script(const char *html, size_t html_len,
                                     const char *hostname, size_t *out_len);
int fracital_should_gate_request(const char *method, const char *path);
int fracital_is_bot_ua(const char *ua);
int fracital_sha256_pow_valid(const char *ray_id, const char *nonce,
                              uint64_t counter, unsigned int difficulty);
int fracital_sign_clearance(const char *secret, const char *ray_id,
                            int64_t exp_sec, const char *ua,
                            char *cookie_val_out, size_t out_cap);
int fracital_verify_clearance(const char *secret, const char *cookie_header,
                              const char *ua, int64_t now_sec);

#ifdef __cplusplus
}
#endif

#endif

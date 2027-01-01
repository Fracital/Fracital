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
char *fracital_inject_client_config(const char *html, size_t html_len,
                                    const char *relay_path, const char *talk_path,
                                    size_t *out_len);
char *fracital_inject_ssr_boot(const char *html, size_t html_len,
                               const char *cookie_header, size_t *out_len);
int fracital_should_gate_request(const char *method, const char *path);
int fracital_is_bot_ua(const char *ua);
int fracital_is_search_crawler_ua(const char *ua);
int fracital_canonical_seo_host(const char *raw_host, char *out, size_t out_cap);
char *fracital_inject_seo_head(const char *html, size_t html_len,
                               const char *canonical_host, size_t *out_len);
int fracital_sha256_pow_valid(const char *ray_id, const char *nonce,
                              uint64_t counter, unsigned int difficulty);
int fracital_sign_clearance(const char *secret, const char *ray_id,
                            int64_t exp_sec, const char *ua,
                            char *cookie_val_out, size_t out_cap);
int fracital_verify_clearance(const char *secret, const char *cookie_header,
                              const char *ua, int64_t now_sec);
int fracital_client_real_ip(const char *x_real_ip, const char *xff,
                            const char *cf_ip, const char *true_client_ip,
                            const char *sock_ip, char *out, size_t out_cap);
int fracital_resolve_ad_frame_origin(const char *env_value, const char *raw_host,
                                     const char *proto, char *out, size_t out_cap);
int fracital_decode_wcs_seed(const char *cookie_header, uint8_t seed_out[32]);
int fracital_api_seal(const uint8_t seed[32], const uint8_t *plaintext, size_t pt_len,
                      uint8_t **out_buf, size_t *out_len);
int fracital_api_open(const uint8_t seed[32], const uint8_t *frame, size_t frame_len,
                      uint8_t **out_buf, size_t *out_len);

#ifdef __cplusplus
}
#endif

#endif

# Hosting Fracital on holyWisp

Fracital runs natively behind holyWisp as a single-origin edge reverse proxy, static asset host, and Wisp gateway (replacing OpenResty/Nginx).

## Site and prebake specs

- `estrogen.toml` (repo root, mirrored from `scripts/estrogen.toml`): configures Estrogen literal-pool obfuscation (`vm = false`, `header = false`, ES module globs `assets/*.js` and `assets/lib/*.js`, `[proxy]` disabled because `scripts/obfuscate-build.mjs` runs the single shared proxy rename pass first).
- `holywisp-site.toml` (repo root): declares the Vite SPA output (`dist/`), prebake steps (`npm run build`, LightningCSS + Estrogen + canary gate), upstream backend (`http://127.0.0.1:6969`), Wisp relay mount, caching rules, and response headers.

### Prebake ordering

1. `vite build` writes `dist/` with build-stamped chunk names (`assets/<hash>.js`, `assets/lib/<hash>.js`, `vendor/rt/*.<stamp>.*`, `vendor/s3/*.<stamp>.*`, `vendor/pv/*.<stamp>.*`).
2. `scripts/prune-dist.mjs` deletes any `.map` and `.d.ts` files.
3. `scripts/obfuscate-build.mjs --leave-app-chunks dist` renames proxy engine identifiers across `vendor/`, `sw.js`, wasm modules, and persistent store names.
4. Estrogen (`estrogen.toml`) applies literal-pool string encryption, identifier mangling, LightningCSS/CSS minification, HTML minification, and SVG optimization (`vm = false`).
5. `scripts/check-plaintext-leaks.mjs`, `scripts/check-dist-refs.mjs`, `scripts/check-vm.mjs`, and `scripts/check-asset-names.mjs` hard-fail on any canary leak, broken reference, accidental VM entry, or un-stamped modified asset.

Do not re-hash or rename files in `dist/` after `npm run protect`; `backend.ts` and the vendored engines expect the build-stamped filenames written by Vite.

## Routes holyWisp mounts

| Path / pattern                                                                        | Target                  | Protocol                                                       | Caching                                                             | Notes                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------- | ----------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/pipe/${WISP_GATE_KEY}/`                                                             | holyWisp native gateway | WebSocket + WebTransport (UDP 443) + `0xE5` transparent HTTP/S | `no-store`                                                          | Env-expanded from `WISP_GATE_KEY` (never hardcoded in git). Any other path under `/pipe/` returns `403`. Set `HOLYWISP_EXTERNAL=1` on `backend.ts` so Node does not spawn a second child holyWisp. |
| `^/assets/(lib/)?[A-Za-z0-9_-]{6,12}\.[a-z0-9]+$`                                     | Static `dist/`          | HTTP                                                           | `public, max-age=31536000, immutable` on `200`; `no-store` on `404` | Hashed Vite JS/CSS/media bundles (POSIX ERE).                                                                                                                                                      |
| `^/assets/[ae][0-9a-f]{8}\.html$`                                                     | Proxy `127.0.0.1:6969`  | HTTP                                                           | `no-store`                                                          | Per-domain cloak app shell (`appPath`) and SVG decoy embed (`embedPath`).                                                                                                                          |
| `^/vendor/((rt\|s3\|pv)/)?[^/]+\.[0-9a-f]{8}\.[a-z0-9]+$`                             | Static `dist/`          | HTTP                                                           | `public, max-age=31536000, immutable` on `200`; `no-store` on `404` | Build-stamped STomp, Scramjet, UV, and Epoxy WASM files (POSIX ERE). Add `Origin-Agent-Cluster: ?1` on `/vendor/rt/`.                                                                              |
| `/sw.js`, `/vendor/ctl.sw.js`, `/libs/*`, `/icon.svg`, `/favicon.svg`, `/favicon.ico` | Static `dist/`          | HTTP                                                           | `public, max-age=300, must-revalidate`                              | Fixed names that change across deploys.                                                                                                                                                            |
| `/health`, `/api/ping`                                                                | Proxy `127.0.0.1:6969`  | HTTP `GET`/`HEAD`                                              | `no-store`                                                          | Upstream active health check (`/health` -> `200 {"ok":true}`) and CORS mirror probe (`/api/ping`).                                                                                                 |
| `/api/music/*`                                                                        | Proxy `127.0.0.1:6969`  | HTTP (`proxy_buffering off`)                                   | `no-store`                                                          | Preserves `Range` / `If-Range` headers for Safari `206 Partial Content` audio seeking.                                                                                                             |
| `/`, `/index.html`                                                                    | Proxy `127.0.0.1:6969`  | HTTP                                                           | `no-store`, `Vary: Cookie`                                          | Estrogen firewall gate, cloak routing (`CLOAKS_DIR`), SSR boot theme, per-host `injectAdTag`, and `injectClientConfig`.                                                                            |
| `/api/*`                                                                              | Proxy `127.0.0.1:6969`  | HTTP                                                           | Route-controlled (`no-store` on `/api/ping` and sealed APIs)        | Includes Better Auth (`/api/auth/*`), accounts (`/api/me/*`), sealed JSON APIs (`X-FRX-Seal`), music streaming (Range requests), store, and `/api/ping` (CORS `*`).                                |
| `/_/v`, `/_/v/*`                                                                      | Proxy `127.0.0.1:6969`  | HTTP                                                           | `no-store`                                                          | Process-isolated ad frame shell.                                                                                                                                                                   |
| `/__estrogen_fw/verify`, `/__estrogen_fw/dev-confirm`                                 | Proxy `127.0.0.1:6969`  | HTTP `POST`                                                    | `no-store`                                                          | Estrogen firewall verification endpoints.                                                                                                                                                          |
| `/(analytics\|insights\|metrics)/t<8hex>.js`                                          | Proxy `127.0.0.1:6969`  | HTTP                                                           | `no-store`                                                          | Per-domain decoy uncloak loader (`dist/libs/ld.js` with injected `__a0`).                                                                                                                          |
| `/<12hex>/*` (`chatPath()`)                                                           | Proxy `127.0.0.1:6969`  | HTTP + WebSocket                                               | `no-store`                                                          | Keyed community chat relay to `holt` (`HOLT_ORIGIN=http://127.0.0.1:8830`), including `/_holt/api/rt` WebSocket upgrade.                                                                           |
| `/tos`, `/privacy`, `/terms`, `/blog`, `/blog/:slug`                                  | Proxy `127.0.0.1:6969`  | HTTP                                                           | `public, max-age=300`                                               | Direct hosts only (404 on decoy hosts).                                                                                                                                                            |
| `**/*.map`, `**/*.d.ts`, `**/.env*`                                                   | Denied                  | HTTP                                                           | `no-store`                                                          | Hard `404` / `403` backstop.                                                                                                                                                                       |

## Required headers

### Request headers (holyWisp -> `backend.ts`)

- **Strip client-supplied IP headers** (`X-Real-IP`, `X-Forwarded-For`, `Forwarded`, `True-Client-IP`, `CF-Connecting-IP`, `X-Client-IP`) before forwarding upstream.
- **Stamp verified `X-Real-IP: <clientIp>`** on every proxied HTTP request, WebSocket upgrade, and `0xE5` transparent HTTP/S request. `backend.ts`, `src/server/ad-tag.ts` (`clientRealIp`), `src/server/accounts.ts` (Better Auth `ipAddressHeaders`), `src/server/store.ts`, and `src/server/chat-relay.ts` all read `X-Real-IP` first.
- **Preserve `Host`** (or set `X-Forwarded-Host`) and `X-Forwarded-Proto: https` so cloak routing, per-host RevIQ ad tags, Better Auth cookies, and passkey RP checks resolve the visitor's real hostname.
- **Keepalive & timeouts:** `backend.ts` sets `keepAliveTimeout = 75s` and `headersTimeout = 76s`; keep holyWisp's upstream idle keepalive at or below `60s` so the proxy always closes idle connections first.

### Response headers & COOP/COEP policy

- **`Origin-Agent-Cluster: ?1` on `/vendor/rt/*`:** Required so STomp's `sitePool` ad frames isolate into their own OS renderer process (`backend.ts` sets this too).
- **Do NOT set `Cross-Origin-Opener-Policy: same-origin` or `Cross-Origin-Embedder-Policy: require-corp` on the main app shell or decoy pages:**
  - `COEP: require-corp` blocks RevIQ / Google Publisher Tag ad creatives, third-party game assets, and proxied external media that do not send `Cross-Origin-Resource-Policy: cross-origin`.
  - `COOP: same-origin` severs `window.opener` for cross-site OAuth sign-in popups (`src/server/cross-site.ts` and proxied OAuth flows).
  - Fracital does not require `SharedArrayBuffer` on the top-level shell.
- **Baseline security headers:** `X-Content-Type-Options: nosniff` and `Referrer-Policy: strict-origin-when-cross-origin`. Strip `Server` and `X-Powered-By` headers (`hide_server_header = true`, `hide_powered_by = true`), and keep `Cache-Control: no-store` on all `404` responses. Do not set `X-Frame-Options: DENY` or `frame-ancestors 'none'`, because the SVG loader (`svg/grid.svg`) intentionally embeds decoy `embedPath` frames cross-origin.

## Wisp endpoints and `HOLYWISP_EXTERNAL=1`

- Client config injected by `src/server/relay-gate.ts` points browsers to `wss://<host>/pipe/<WISP_GATE_KEY>/` (and `https://<host>/pipe/<WISP_GATE_KEY>/` for WebTransport).
- When holyWisp terminates `/pipe/<WISP_GATE_KEY>/` natively on the edge (with WebSocket + WebTransport UDP 443 + `0xE5` transparent HTTP/S), set `HOLYWISP_EXTERNAL=1` in `/opt/fracital/repo/.env` so `backend.ts` skips spawning its own child `holyWisp` process.
- In local dev (`HOLYWISP_EXTERNAL` unset), `backend.ts` continues running the embedded `holyWisp` child process on the same port.

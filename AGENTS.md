# AGENTS.md — Fracital

Guidance for AI coding agents working in this repository. Read this fully
before making changes. When a section conflicts with a habit, follow the
section.

## What this project is

Fracital is a web proxy and games/app site for home use, served by one Node
server (`tsx backend.ts`) that hosts a React + Vite SPA, wisp, scramjet, and
the music/library APIs.

It ships in two forms:

- The real app on direct hosts (`fracital.xyz` etc.), behind the study-guide
  cover (`CloakGate`, Ctrl+E to enter).
- A cloak fleet: decoy organization sites (from the sibling
  `~/src/cloaks-fracital` checkout) served on their own domains. On those hosts
  the decoy page is all a plain page load returns; Ctrl+E loads the app into a
  closed shadow root on top. See "Cloak system" below.

## Hard rules (read first)

### Git commits and pushes

- **Never run `git commit` or `git push`** (or stage files for committing)
  unless the user explicitly asks for it **in the current turn of the current
  session**.
- Authorization is **per-turn, never assumed**. A commit or push request in one
  turn does **not** carry over to any later turn, even within the same session.
- When in doubt, **do not commit**. State what is uncommitted and stop.
- Never rewrite or force-push `main`. If the live checkout on terp has commits
  that are not on GitHub, merge them forward; do not rebase them away.

### Deployments and servers

- **The AI does not deploy, period.** Deployment happens via CI/CD
  (`.github/workflows/deploy.yml`) after a push to `main` — the user pushes,
  or explicitly asks for a push this turn.
- Do not run deploy scripts (`deploy/*.sh`), trigger CI/CD manually, or
  otherwise push to production.
- **Only touch servers the way the user explicitly tells you to.** Interactive
  SSH work for diagnosis or a specifically authorized change is different from
  deployment — but never treat "look at a server" as license to mutate
  production. When in doubt, ask before changing anything on a live host.

### Config parity

CI ships code, never `.env`. The live copy on terp
(`/opt/fracital/repo/.env`) is the source of truth for secrets and runtime
flags; `.env.example` in the repo is structure only.

A change that adds, renames, repurposes, or re-values an env key leaves terp
**out of parity** until someone edits its `.env` by hand.

**When you cause drift, say so.** End your hand-off with a `Config parity owed`
list. For each host, give the exact keys and values to set, with secrets
elided. List anything that only takes effect once CI deploys the matching code.
Also update `.env.example` (structure only).

**Applying parity to a server needs explicit authorization in the current
turn.** Any clear instruction counts ("set it on terp", "add CLOAKS_DIR and
restart"). Once you have it, do the work; don't re-ask. Without it, give the
parity list and the one line the user needs to say.

**How to apply.**

1. Back up first: `cp -p .env .env.bak-<topic>-$(date +%Y%m%d%H%M%S)`.
2. Edit only the affected keys in place. Never rewrite the whole file.
3. Restart only the services that read the changed keys (`pm2 restart fracital
   --update-env`).
4. Verify the live behavior through the real endpoint.

### Secrets

- Never print, log, or commit plaintext secrets. `.env` is gitignored and must
  stay that way.
- GitHub Actions secrets (`TERP_DEPLOY_KEY`, `CLOUDFLARE_API_TOKEN`, and
  `TERP_CLOAKS_KEY` on `y9x/cloaks-fracital`) are set with `gh secret set` and
  never echoed. `CLOUDFLARE_API_TOKEN` powers the post-deploy cache purge
  (`scripts/cloudflare-purge.mjs`, runs in the deploy job).

## Cloak system (do not regress)

The decoy domains must never reveal Fracital on a plain page load. Any change
that leaks app identity, app JS, or the unlock mechanism into a decoy page is a
regression, even if the site still works.

- Decoy discovery: one folder per domain in `CLOAKS_DIR` (default
  `~/src/cloaks-fracital`), each with a `dist/` build. `src/server/
  cloak-routing.ts` serves those files for matching `Host` headers, in both
  the vite plugin (dev/preview) and the production `cloakMiddleware`.
- Loader and app URLs are **per-domain** and derived from the hostname
  (`src/server/cloak-endpoints.ts`). Never reintroduce a single shared literal
  path, and never name anything `uncloak`, `cloak`, `fracital`, or `proxy` in
  what the decoy page requests.
- The client (`src/server/uncloak-client.js`) mounts the app into a closed
  shadow root and keeps the decoy's title/favicon while open. Keep it
  dependency-free and framework-free. The build compiles it with estrogen into
  `dist/libs/ld.js` (`scripts/run-estrogen.mjs`), which is what decoy pages
  get; the raw source is served only under `vite dev`. The server puts
  `var __a0="<per-domain app path>";` in front of it, so the file never
  carries a per-domain value.
- After adding a new decoy domain to `CLOAKS_DIR`, Fracital must be restarted
  (the host list is read once at startup). Content-only updates need no
  restart.
- `CLOAK_DIRECT_HOSTS` always serves the real app; never put a decoy domain in
  it.
- The ad partner's tag is written server-side per request hostname
  (`src/server/ad-tag.ts`): `//js.rev.iq/<hostname>` in the app shell on every
  host and in every decoy page, keyed by that page's own hostname (no `www.`).
  The static tag in `index.html` is only the fallback for a request with no
  usable hostname. A decoy page must never request another site's tag, and
  the decoy loader skips a script the page already loaded, so opening the app
  does not load the tag twice. Right before the tag, the same writer puts
  `AD_SETUP` (an inline script; `index.html` carries an identical copy,
  checked by `ad-tag.test.ts`). The partner's rewarded ads stay, but only
  open when someone chooses to watch one: AD_SETUP turns off the partner's
  "watch an ad to continue" page lock, holds each ready rewarded ad so the
  partner's library can't open it by itself, and drops the partner's
  click-swallowing listener on links and buttons. The app offers the held ad
  (the side ad panel's button, music ad breaks, the music player's menu) and
  watching earns an hour without ads (`src/libs/rewarded-ad.ts`).

## Verification before you hand work off

- `npm run build` must succeed — this includes the full protection pipeline
  (prune → obfuscate-build → estrogen → canary scan → dist-refs check → VM
  check), which hard-fails on any leak. A build that skips `npm run protect`
  is not shippable.
- `npx tsc -p tsconfig.json --noEmit` should not add errors beyond the current
  baseline.
- If you touched the Estrogen firewall gate (`src/server/firewall.ts`): run
  `npm test` (which covers `src/server/firewall.test.ts`). Fracital and
  `@sysce/estrogen` are both first-party products owned by the developer, so
  agents are authorized by the developer to test the firewall gate end to end
  on local and live Fracital/cloak hosts. For local and agentic development,
  set `ESTROGEN_FIREWALL_DEV_GATE=1` (strictly ignored when
  `NODE_ENV=production`) to enable the upstream `@sysce/estrogen` dev-only
  fallback screen (`POST /__estrogen_fw/dev-confirm`): it has zero
  proof-of-work and zero bot detection, is NOT a CAPTCHA, and clears into the
  site with the normal `__estrogen_fw` HMAC cookie by clicking `.cb-container`
  and then any `.option[data-traitor]` card (or POSTing `{ confirmed: true }`
  to `/__estrogen_fw/dev-confirm` in integration tests).
- If you touched the cloak system: run the backend on a spare port with
  `CLOAKS_DIR` set, then check with curl that a decoy `Host` returns the decoy
  page with the loader injected, that the loader and app shell return 200, and
  that a direct host still returns the real app.
- If you touched the client bundle shape: run `node scripts/boot-check.mjs
  http://localhost:<port>/` against a production build served by the backend.
  It must render (rootBytes > 2000) with zero VM or page errors.
- If you touched how the vendored engine files are named, served or cached,
  or an engine's version: run
  `node scripts/deploy-check.mjs` (it builds twice and replaces `dist/`). It
  serves one build after the other to one browser profile and fails when a
  visit after the swap loads a file of the build before or when an engine
  does not start.

## Keeping STomp current (`.github/workflows/stomp-update.yml`)

powerMouse publishes its `master` branch to npm as `@sysce/stomp@nightly`
at 07:17 UTC and on a manual run, and only publishes a commit whose CI
passed. `stomp-update.yml` moves Fracital to each new nightly by itself:

- Triggers. powerMouse's nightly workflow can send this repository a
  `repository_dispatch` of type `stomp-nightly` with the version it
  published in `client_payload.version`, so the update starts within
  minutes of the publish. The schedule checks every 5 minutes (GitHub's
  shortest), the fallback for a lost dispatch and while powerMouse has no
  dispatch token. "Run workflow" tries now, optionally with a specific
  `version` and with `dry_run`, which runs every check (on the pin itself
  when it is current) and pushes nothing.
- The probe job reads the pin on `main` and npm, and stops in seconds when
  the pin is current. A dispatched version can take minutes to reach the
  registry, so the probe waits for it, up to 20 minutes. The pin only moves
  to a version published after the pinned one, and never to one older than
  `4.2.0-nightly.202611190245.g6a59a1d` (`FLOOR`); a manual run may test an
  older version only as a dry run.
- `HOLD` lists versions (space-separated) the updater never moves to by
  itself: while npm's newest nightly is one of them, the probe stops and
  `main` keeps its pin; the next nightly after it is tested as usual. A
  manual run that names a held version still tests it. It is empty
  today; take a version out once a newer nightly is pinned.
- The check job holds no write token. It bumps `package.json` and
  `package-lock.json`: the pin, and `@mercuryworkshop/epoxy-transport` set
  to exactly the spec the new version pins in its `devDependencies` (STomp
  is built and tested with that transport but does not depend on it, so a
  bump alone would never move it). A version that names no
  epoxy-transport there, or names one that is neither a git url with a
  full commit nor an exact version, fails the update. The commit says when
  epoxy moved. `pnpm-lock.yaml` is not the updater's. The check fails when
  anything else changed, or anything in `package.json` but those two, so
  the updater never touches Fracital's own settings: those in
  `src/libs/stompEngine.ts`, `webTransport` among them, stay as `main`
  has them. Then it runs the checks an engine bump
  needs: `npm test`, no tsc errors beyond the pinned version's, two full
  builds with the protection pipeline (prune, obfuscate, estrogen, canary
  scan, dist-refs check, VM check),
  `scripts/deploy-check.mjs` on those two builds, `scripts/boot-check.mjs`
  and `scripts/stomp-check.mjs`. Installs get four tries (a tarball can 404
  for a while after publish) and deploy-check two (it loads example.com
  through the relay).
- stomp-check runs up to three times. `scripts/stomp-check-gate.mjs` then
  wants every check `stomp-check.mjs` names to have passed in one of the
  runs, except the known failures in its `KNOWN` list, which also fail on
  the pinned version (today only "address bar: the page's own url reloads
  it"). When a known failure passes again, the gate says so; take it out of
  `KNOWN`. Wikimedia answers a cookieless first visit from the relay's
  shared exits with 429 (Too Many Requests), and that answer sets the
  cookies the next visit gets the article with, so stomp-check makes one
  warm-up visit to the Wikipedia article in its one browser context and
  ignores its result before the Wikipedia checks. As a safety net,
  stomp-check marks a check that failed while the site answered a page in
  the engine with 429 (`rateLimited`) and goes on to the checks after it. A
  check that failed that way in every run was not tested: the gate tries
  once more, then lists it as a warning in the run and passes. The
  Wikipedia checks (title, heading, favicon, and the rewrite workers, which
  only Wikipedia's scripts exercise) are then untested by the updater; run
  stomp-check from a network Wikipedia serves to cover them. Any other
  failure fails the update.
- If all of that passes, `github-actions[bot]` commits the two files to
  `main`. A push made with `GITHUB_TOKEN` starts no workflow, so the publish
  job starts `deploy.yml` with `gh workflow run`, finds that run and waits
  for it to pass (following a newer deploy that cancelled it, as long as
  that one contains the update).
- If `main` moved during the check, nothing is pushed: the publish job
  starts the workflow again, which bumps and tests on top of the new
  `main`, up to three times in a row. Runs wait for each other (one
  concurrency group), so two updates never race.
- If a check fails, `main` keeps its pin and the workflow opens an issue
  titled "STomp update needs attention", or comments on the one already
  open, with the error lines, the failed step and how to reproduce it. If
  the deploy fails, the issue says so. The schedule retests a version that
  failed every 6 hours; a new nightly, a dispatch or a manual run tests at
  once. The next update that passes closes the issue, as does a scheduled
  probe that finds `main` current and its last deploy passed.

The workflow needs no secrets beyond `GITHUB_TOKEN`. The dispatch is sent
from powerMouse with a token of its own; without it the 5-minute schedule
still picks up every nightly within minutes. `stomp-lastfm-check.mjs` is
left out, because it needs a database and a Last.fm key. A release that
changes which files the engine needs (see `STOMP_FILES` in vite.config.ts
and `STOMP_ASSETS` in `src/libs/stompEngine.ts`) fails here until someone
updates the integration by hand, as does an epoxy-transport whose files
changed shape (vite.config.ts vendors its `dist/index.mjs` with the
`epoxy.wasm` it loads, and stomp-h3 from `dist/h3/`).

## Obfuscation and security (mandatory for all changes)

The client is protected on purpose. Every change must preserve this. A change
that adds a plaintext path is a regression, even if it works.

Limits to keep in mind: obfuscation raises the cost of reading the code and
text. It does not make anything secret from a user with devtools, and TLS is
the only transport protection. Do not describe the DOM or the bundle as secret
in any user-facing copy.

**Builds stay in compile mode, and the guardrail is always on.**

- estrogen (`@sysce/estrogen`, pinned exactly; config `scripts/estrogen.toml`)
  compiles every served script to its bytecode VM after the build: the Vite
  chunks, the vendored engines, `sw.js`, `libs/` and the decoy loader. The main
  exception is STomp's runtime, the classic scripts in `dist/vendor/rt/`
  (`no_vm_globs` in the config), which takes estrogen's literal pool and name passes: a proxied
  page's code runs through its document inject's hooks on nearly every
  property access, and in the VM a Google search (its `/sorry/` reCAPTCHA
  page) held the host tab for 30.7 s in Brave (2026-11-30). Its rewriter
  library (`rl.<stamp>.js`) is protected a statement at a time and joined one
  statement per line (`scripts/rewriter-library.mjs`), because the runtime
  cuts the file's text by line and hands frames each function's text. Filer
  (`libs/filer.min.js`, the in-browser filesystem) takes the same passes for
  the same reason: a public library with none of the app's strings, whose work
  in the VM froze Firefox for about 4.4 s on each load (0.5 s outside it,
  2026-12-01). Both checks hold it, like STomp's runtime, to a literal-pool
  file outside the VM. Before
  it, `scripts/obfuscate-build.mjs --leave-app-chunks` does the proxy
  transform of `vendor/`, `sw.js` and their wasm (one name map for scripts,
  wasm and stores) and the HTML/SVG shells; it leaves `assets/` to estrogen,
  since encrypting the app's strings in both passes breaks hydration. The old
  shield VM (`src/server/shield/`) is no longer in the build.
- The leak gate is always on, with no flag to disable any part:
  `scripts/run-estrogen.mjs` runs estrogen with `--max-function-source 4`
  (the known 4 functions that keep their source text, only in the files it
  lists) and reads its `--report`; this run is the only one that knows how
  each file was protected. Any other script not compiled to the
  VM, a literal-pool fallback included, fails, as does a script inside it that
  is not a literal-pool file, and a rewriter library whose statements do not
  read back the way the runtime reads them. (estrogen's own `--require-vm`
  counts the `no_vm_globs` files as failures, so the script makes that check.)
  `scripts/check-plaintext-leaks.mjs` scans every file in
  `dist/` (any type, wasm and JSON included) for every canary in plain,
  URL-encoded, escaped and base64 form (exit 2 on any hit; `--self-test`
  plants each form); `scripts/check-dist-refs.mjs` checks references;
  `scripts/check-vm.mjs` runs `estrogen --check` over the finished `dist/`
  (it must exit 0) and checks every served script for estrogen's header and
  VM entry (STomp's runtime: the header and no VM entry, and the rewriter
  library read back as above), so a script added or changed after the
  estrogen step fails too.
  Inline `<script>` bodies in HTML get estrogen's literal pool, not the VM
  (`--inline-vm` would cost about 7 KB gzip per page load; not adopted). The
  canary list is
  `scripts/canary-list.json`; add any newly sensitive literal to it (estrogen
  also gets it, to keep its random output free of canaries). It lives in
  `scripts/` so it is never itself emitted into the bundle.
- Chunk and asset names are content hashes only (`assets/[hash]`). Never add a
  fixed or module-derived bundle name; `check-dist-refs.mjs` hard-fails on one.
  `protect` rewrites the chunks and stylesheets after Vite hashed them, and
  estrogen's output differs on every run, so their hashes also take the
  build's stamp (`src/server/asset-names.ts`): a new name in every build.
  Images, fonts and swf keep a plain content hash. terp marks `/assets/`
  immutable and the edges keep it for 30 days by name, so
  `scripts/check-asset-names.mjs` (last in `protect`) fails when a file
  without the stamp no longer has the bytes Vite wrote.
- The vendored proxy runtimes ship only as renamed files under `dist/vendor/`:
  Scramjet's five files, and the stomp engine's files under `dist/vendor/rt/`
  (see vite.config.ts; `src/libs/stompEngine.ts` tells stomp those names
  through its `assets` option). Both engine names are in the proxy
  transform's rename list and the canary list; stomp's error page
  (`src/stomp/error.html`) reads a global minted per build, never the
  engine's default name, and the adapter imports the controller as the
  module's default export. The transform maps wasm only inside import/export
  names, data segments and custom sections (`wasmNameRanges` in
  `scripts/obfuscate-build.mjs`), never code: a name list entry can match
  bytes in any vendored wasm (Ruffle's data spells `stomP`), and
  `WebAssembly.validate` depends on the build host's CPU (terp has no SSE4.1,
  so V8 rejects Ruffle's SIMD build there). Embedded wasm is read and
  written back in its literal's own base64 alphabet (stomp's codec module
  is URL-safe). A regular expression literal that names an engine is
  renamed with the strings it matches (`mapProxyRegex`), and a name it
  spells across an escape, a class or a group name fails the build. A
  vendored engine page (stomp's controller frame) gets the same renaming in
  its markup (`mapProxyMarkup`). Never reintroduce a `/scramjet/`, `/stomp/`,
  `/controller/`, or similar fingerprint path, and never ship `.map`/`.d.ts`
  artifacts (`scripts/prune-dist.mjs` removes them; if it removed something,
  find out what shipped them).
- Every vendored file the transform rewrites carries the build's stamp in its
  name (`ctl.<stamp>.js`, `rt/sw.<stamp>.js`; `buildStamp` in vite.config.ts,
  `__BUILD_STAMP__` in the app) and is served immutable. The files of two
  builds do not work together, so never load one under a fixed name; the one
  exception is `vendor/ctl.sw.js`, which `/sw.js` imports and which shares no
  renamed name with the rest.
- The engines' persistent stores (the IndexedDB databases and caches that
  hold a proxied site's cookies and storage) keep one name in every build:
  `STORE_NAMES` and `STORE_TOKENS` in `scripts/obfuscate-build.mjs` give them a
  fixed substitution instead of the per-build one. A store renamed per build
  opens empty after every deploy. Changing a letter or a name there empties
  that store in every browser once, and the build fails when an engine opens
  a database under a proxy name that is not listed.
- Do not hand-edit anything under `dist/`; it is generated.

**Every new user-visible string is wrapped.** Follow
`src/components/common/HOLYTEXT.md`.

- Static text: `<HolyText text="…">` (`ellipsis` for truncated labels). Mixed
  static/dynamic: `<HolyRich>` with `<HolyDynamic>`. Legal/selectable prose:
  `<HolyProse>`.
- Attributes (`aria-label`, `title`, `placeholder`, `alt`): `useHolyAttr` from
  `src/libs/holy-attr.ts`. Never write a plain static attribute.
- A new identifying string (brand, product, community) also goes in
  `src/server/obfuscation-strings.ts` so the registry covers it.
- A string left plain needs a reason next to it. Valid reasons: it is a data
  value, a form value the user must read, or a sole accessible name where
  obfuscation would break assistive tech. "It was easier" is not a reason.

**Every new network path is gated or sealed.**

- The relay is plain wisp over TLS behind the `WISP_GATE_KEY` path gate
  (`/pipe/<key>/`, see `src/server/relay-gate.ts`). Never add a relay path or
  socket that skips the gate, and never name `wisp` in a URL.
- `/api/*` JSON responses are sealed for negotiating clients by the
  `sealApiResponses()` middleware and `cryptoFetch` (`src/libs/api-crypto-fetch.ts`).
  New API call sites use `cryptoFetch`, not bare `fetch`. New server endpoints
  under `/api/*` are sealed automatically; do not bypass the middleware.
- A new JS asset that bypasses the obfuscation pipeline needs a documented,
  specific reason in the pipeline itself.

**Anti-tamper policy.** Wipe-on-detect is only for high-confidence checks: the
bytecode integrity hash and the `toString` guard (both were the shield VM's
and are not in the estrogen build). Timing and environment checks
(`isLikelyBot`, timing, mutation) only flag. Never make them wipe or block a
user.

## Discord verification and link dispenser (lives in abulxt)

Fracital's Discord server is served by the abulxt community bot
(`~/src/abulxt/main/src/server/community-service.ts`, relayed by holt), not by
anything in this repo. It is the `fracital` **brand** in abulxt's
`config.js` `discord.brands[]` (`~/src/abulxt/main/src/server/discord-brands.ts`):
its own verified/alt/muted roles, its own link pool and monthly allowance, kept
apart from Abstract's. Staff seed the pool in the Fracital server with
`/linkadmin add <urls>` (the cloak domains from `~/src/cloaks-fracital` and the
direct hosts), post the panel with `/linkadmin panel`, and members draw with
`/links get`. Every draw tells the member to press Ctrl+E on the page, which is
how `CloakGate` and the decoy loader open the app. Nothing here needs to change
to add or rotate links; see "Discord brands" in `~/src/abulxt/AGENTS.md`.

## Repository layout

| Path                               | What it is                                                                                                                                                                                                                                                                                             |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `backend.ts`                       | The whole server: Hono app, wisp, scramjet, music/library APIs, static serving, cloak middleware.                                                                                                                                                                                                      |
| `src/`                             | React app (client) + `src/server/` server-side TypeScript.                                                                                                                                                                                                                                             |
| `src/server/cloak-routing.ts`      | Decoy host discovery + serving (vite plugin and production middleware).                                                                                                                                                                                                                                |
| `src/server/cloak-endpoints.ts`    | Per-domain loader/app URL derivation and HTML injection.                                                                                                                                                                                                                                               |
| `src/server/uncloak-client.js`     | Client that opens the app on decoy domains (built into `dist/libs/ld.js`).                                                                                                                                                                                                                             |
| `deploy/terp-deploy-gate.sh`       | Source of `/usr/local/sbin/fracital-deploy-gate` on terp (installs by hand; CI never updates it). Runs as the unprivileged `deploy` user.                                                                                                                                                              |
| `deploy/terp-deploy-root.sh`       | Source of `/usr/local/sbin/fracital-deploy-root`: the root steps `deploy` may sudo (re-own, pm2 restart, logs).                                                                                                                                                                                        |
| `.github/workflows/deploy.yml`     | Build + deploy to terp on push to `main`.                                                                                                                                                                                                                                                              |
| `.github/workflows/deploy-dev.yml` | Build + deploy the `dev` branch to dev.fracit.al (pm2 `fracital-dev`, :8090, `/opt/fracital/dev`, shares the prod database; owner-only cookie lock in OpenResty `conf.d/20-fracital-dev.conf`). Reached directly from Cloudflare on terp :8443 (ufw: Cloudflare ranges only), not via the abulxt edge. |

Related checkouts (siblings, separate repos): `~/src/cloaks-fracital` (the
decoy sites) and `~/src/cloaks-abulxt` (abulxt's decoys — do not serve those
here).

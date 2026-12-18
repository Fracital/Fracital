import "dotenv/config";
import { defineConfig } from "vite";
import { viteStaticCopy } from "vite-plugin-static-copy";
import react from "@vitejs/plugin-react-swc";
import tailwindcss from "@tailwindcss/vite";
import { scramjetPath } from "@mercuryworkshop/scramjet/path";
import { stompPath } from "@sysce/stomp/path";
import { maskAdblockSnapshot } from "@sysce/stomp/snapshot";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { holyWispVite } from "holywisp/vite";
import { isWebOS } from "./src/types.ts";
import { cloakRouting } from "./src/server/cloak-routing.ts";
import { parseSponsorCards, toClientSponsorCards } from "./src/server/ad-cards.ts";
import { AD_FRAME_PATH, renderAdFrameHtml, resolveAdFrameOrigin } from "./src/server/ad-tag.ts";
import { acceptedRelayPath, RELAY_OPTIONS } from "./src/server/relay-gate.ts";
import { musicApi } from "./src/server/music-api.ts";
import { buildObfuscatorPlugin } from "./src/server/build-obfuscator-plugin.ts";
import { emojiData } from "./src/server/emoji-data.ts";
import { assetNames } from "./src/server/asset-names.ts";

// The second proxy engine (stomp) ships under this neutral directory, which is
// also its service worker's scope. The file names are told to the engine at
// boot (`assets`), so no served URL carries the package name. Keep this map in
// step with STOMP_DIRECTORY / STOMP_ASSETS in src/libs/stompEngine.ts.
const STOMP_DIR = "vendor/rt";
// Scramjet v3 ships in its own neutral directory and service worker scope so it
// runs cleanly alongside Scramjet v2 without colliding on paths or workers.
const SJ3_DIR = "vendor/s3";
const SJ3_SRC = "vendor/scramjet3";
// Every file of the engine carries this build's stamp in its name (sw.js is
// served as sw.<stamp>.js), and the app is told the stamp (__BUILD_STAMP__).
// The files of two builds do not work together: the proxy transform gives
// each build its own message names (scripts/obfuscate-build.mjs), and the
// error page reads a global minted per build. Under fixed names a browser or
// an edge cache that still held one file of the last build, within its
// max-age, ran it against the new service worker, and the engine did not
// start until the entry expired. A stamped name is a new URL with every
// build, so what the app loads is of its own build whatever a cache holds,
// and the files can be cached for good (backend.ts).
//
// Scramjet's page files are stamped the same way (core.js, core.wasm, ctl.js,
// ctl.frame.js): the transform renames the classes they share per build, and
// the app shell, which is never cached, names them. So is the transport's
// wasm (net.wasm), which the transform also rewrites per build. Scramjet's
// worker file keeps a fixed name: /sw.js imports it, and it shares no renamed
// name with the rest.
const buildStamp = randomBytes(4).toString("hex");
const stamped = (name: string) => name.replace(/\.(?=[^.]+$)/, `.${buildStamp}.`);
// The chunks and stylesheets under assets/ are named with the stamp too (see
// src/server/asset-names.ts): `npm run protect` rewrites them after Vite has
// hashed them, so a plain content hash kept a name whose bytes changed.
const assetNaming = assetNames(buildStamp);
// Every file the engine serves (its Assets, node_modules/@sysce/stomp/dist/
// types/config.d.ts) plus the controller module the app imports. Since the
// rewriter is wasm only, the core module and the light rewriter library are
// needed to proxy anything; the blocker, WebRTC, site pool and controller
// frame files are loaded only when a page or an option asks for them.
const STOMP_FILES: [string, string][] = [
	["serviceWorker.js", stamped("sw.js")],
	["injectDocument.js", stamped("doc.js")],
	["injectWorker.js", stamped("wk.js")],
	["injectDocumentFull.js", stamped("df.js")],
	["injectWorkerFull.js", stamped("wf.js")],
	["transportWorker.js", stamped("tw.js")],
	["rewriteWorker.js", stamped("rw.js")],
	["rewriterLib.js", stamped("rl.js")],
	["core.wasm", stamped("rx.wasm")],
	["blocker.wasm", stamped("bk.wasm")],
	["adblock-resources.json", stamped("bk.json")],
	["rtcWorker.js", stamped("cw.js")],
	["rtcStack.js", stamped("cs.js")],
	["rtc.wasm", stamped("cn.wasm")],
	["siteFrame.js", stamped("sf.js")],
	["controllerFrame.js", stamped("fr.js")],
	["controllerFrame.html", stamped("fr.html")],
	["controller.mjs", stamped("api.mjs")],
	["direct.mjs", stamped("dr.mjs")],
	["vdomWorker.js", stamped("vd.js")],
	["js2wasm.wasm", stamped("jw.wasm")],
	["lowerer.wasm", stamped("lw.wasm")],
	["scopedCss.wasm", stamped("sc.wasm")],
	["extensionsRuntime.js", stamped("xr.js")],
	["omnibox.js", stamped("ob.js")],
];
// Source maps are pruned from dist; drop the pointer so nothing references a
// file that is not there. Also rewrite the VDOM worker's 3 pure-Rust WASM
// filenames to their stamped neutral names so they resolve under /vendor/rt/
// and never collide across deploys under immutable caching.
const rewriteStompScript = (content: string | Buffer) =>
	content
		.toString()
		.replace(/\n\/\/# sourceMappingURL=\S+\s*$/, "\n")
		.split('"js2wasm.wasm"')
		.join(JSON.stringify(stamped("jw.wasm")))
		.split('"lowerer.wasm"')
		.join(JSON.stringify(stamped("lw.wasm")))
		.split('"scopedCss.wasm"')
		.join(JSON.stringify(stamped("sc.wasm")))
		.split('"assets/js2wasm.wasm"')
		.join(JSON.stringify(stamped("jw.wasm")))
		.split('"assets/scopedCss.wasm"')
		.join(JSON.stringify(stamped("sc.wasm")));
const stripSourceMap = (content: string | Buffer) => content.toString().replace(/\n\/\/# sourceMappingURL=\S+\s*$/, "\n");

// UV: the bundle, its service worker, and the client and handler a proxied
// page loads, under neutral stamped names (pages load them, so two builds'
// files must never meet). UV ships its own scoped service worker under
// vendor/pv/ so it boots lazily only when selected (src/libs/uvEngine.ts).
const UV_DIR = "node_modules/@titaniumnetwork-dev/ultraviolet/dist";
const UV_SW_DIR = "vendor/pv";
const UV_PREFIX = "/vendor/pv/p/";
const UV_FILES: [string, string][] = [
	["uv.bundle.js", stamped("pk.js")],
	["uv.sw.js", stamped("pw.js")],
	["uv.client.js", stamped("pc.js")],
	["uv.handler.js", stamped("ph.js")],
];
const UV_CONFIG = stamped("pf.js");
const vendorPath = (name: string) => `/vendor/${name}`;
const uvConfig = `self.__uv$config = ${JSON.stringify({ prefix: UV_PREFIX, handler: vendorPath(UV_FILES[3][1]), client: vendorPath(UV_FILES[2][1]), bundle: vendorPath(UV_FILES[0][1]), config: vendorPath(UV_CONFIG), sw: vendorPath(UV_FILES[1][1]) }).replace(/}$/, ",encodeUrl:Ultraviolet.codec.xor.encode,decodeUrl:Ultraviolet.codec.xor.decode}")};\n`;

// The five helper globals stomp's rewriter, inject bundles and error page
// rendezvous on, minted once per build (and per dev server start) so a
// deployment never carries the package defaults. Each is an identifier no
// plain window has.
const mintHelperName = () => {
	const letters = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
	const bytes = randomBytes(6);
	return `$${Array.from(bytes, b => letters[b % letters.length]).join("")}`;
};
const mintHelperNames = () => {
	const names = new Set<string>();
	while (names.size < 5) names.add(mintHelperName());
	const [access, client, globalProxy, globalName, error] = names;
	return { access, client, globalProxy, globalName, error };
};
const stompNames = mintHelperNames();

// https://vite.dev/config/
export default defineConfig({
	define: {
		__STOMP_NAMES__: JSON.stringify(stompNames),
		__BUILD_STAMP__: JSON.stringify(buildStamp),
	},
	optimizeDeps: {
		include: ["music-metadata"],
		exclude: ["@ruffle-rs/ruffle"],
	},
	build: {
		rollupOptions: {
			output: {
				// Hash-only bundle names: no module names in shipped file names.
				// Pure public third-party UI/crypto runtime chunks (v-core, v-icons) live in
				// assets/lib/ so estrogen applies literal-pool + name passes outside the VM
				// (React fiber walks and AES/ChaCha20 crypto run in native V8 JIT on Chromebooks).
				entryFileNames: "assets/[hash].js",
				chunkFileNames(chunkInfo) {
					return chunkInfo.name === "v-core" || chunkInfo.name === "v-icons" ? "assets/lib/[hash].js" : "assets/[hash].js";
				},
				assetFileNames: assetNaming.assetFileNames,
				postBanner: assetNaming.postBanner,
				manualChunks(id: string) {
					// Bundler helpers (commonjs interop, preload) stay in a tiny shared chunk.
					if (id.startsWith("\0")) return "rt";
					if (!id.includes("node_modules")) return undefined;
					// Pure public third-party core runtime: zero app or proxy strings.
					if (/node_modules\/(react|react-dom|scheduler|zustand|@noble\/ciphers|@noble\/hashes|@paralleldrive\/cuid2|clsx|tailwind-merge)\//.test(id)) {
						return "v-core";
					}
					// Pure public icon libraries.
					if (/node_modules\/(@heroicons|@fortawesome)\//.test(id)) return "v-icons";
					// music-metadata's per-format parser chunks stay together in one lazy chunk.
					if (/music-metadata|strtok3|token-types|file-type|uint8array-extras|@tokenizer|content-type|media-typer/.test(id)) return "mmeta";
					return undefined;
				},
			},
		},
	},
	server: {
		fs: {
			allow: [".."],
		},
	},
	plugins: [
		react(),
		tailwindcss(),
		cloakRouting(),
		// The comment box's emoji, built from emojibase-data (see the plugin).
		emojiData(),
		// No VM plugin here: estrogen compiles every JS file of the finished
		// dist to its bytecode VM after the build (`npm run protect`,
		// scripts/estrogen.toml).
		// Injects the per-build AES string registry (__FRX_STRINGS__ + #eckey) that
		// the HolyText family reveals into shadow DOM at runtime. Runs during
		// generateBundle.
		buildObfuscatorPlugin(),
		assetNaming.plugin,
		!isWebOS
			? viteStaticCopy({
					targets: [
						// Vendored proxy runtime ships under neutral paths; the packages'
						// real names must never appear in a URL. The controller's config
						// strings are rewritten to the renamed paths at copy time.
						{
							src: `${scramjetPath}/scramjet.js`.replace(/\\/g, "/"),
							dest: "vendor",
							rename: { stripBase: true, name: stamped("core.js") },
							overwrite: true,
							// On pages with content outside <html> (Google sign-in etc.) the engine prepends its
							// scripts ahead of <!doctype>, which drops the page into quirks mode and breaks layout.
							// Insert them after any leading doctype instead. Also copy barews.protocol/extensions
							// onto the shimmed WebSocket state on open so binary subprotocol clients (e.g. Flying
							// Gorilla fg.v2) see the negotiated protocol instead of "".
							transform: (content: string | Buffer) => {
								let text = content.toString();
								const quirky = /(\w+)\.warn\(`detected quirky document structure parsing @ \$\{\w+\.origin\.href\}!`\),(\w+)\.root\.children\.unshift\(\.\.\.(\w+)\)/;
								if (!quirky.test(text)) throw new Error("vendor doctype patch target missing (engine package changed shape)");
								text = text.replace(quirky, (_, _log, doc, scripts) => `${doc}.root.children.splice(${doc}.root.children.findIndex(n=>n.type==="directive")+1,0,...${scripts})`);
								const wsProto = /((\w+)=\{protocol:"",extensions:"",url:\w+,binaryType:"blob",barews:(\w+),[^}]+\};function (\w+)\([^)]+\)\{[\s\S]{1,180}?\}\3\.addEventListener\("open",\(\)=>\{)(\4\(new Event\("open"\)\)\}\))/;
								if (!wsProto.test(text)) throw new Error("vendor websocket protocol patch target missing (engine package changed shape)");
								return text.replace(wsProto, (_, prefix, state, barews, _dispatch, tail) => `${prefix}${state}.protocol=${barews}.protocol||"";${state}.extensions=${barews}.extensions||"";${tail}`);
							},
						},
						{
							src: `${scramjetPath}/scramjet.wasm`.replace(/\\/g, "/"),
							dest: "vendor",
							rename: { stripBase: true, name: stamped("core.wasm") },
							overwrite: true,
						},
						{
							src: "node_modules/@mercuryworkshop/scramjet-controller/dist/controller.api.js",
							dest: "vendor",
							rename: { stripBase: true, name: stamped("ctl.js") },
							overwrite: true,
							transform: (content: string | Buffer) => {
								const text = content.toString();
								const pairs: [string, string][] = [
									["/scramjet/scramjet.js", stamped("/vendor/core.js")],
									["/scramjet/scramjet.wasm", stamped("/vendor/core.wasm")],
									["/controller/controller.inject.js", stamped("/vendor/ctl.frame.js")],
								];
								let out = text;
								for (const [from, to] of pairs) {
									if (!out.includes(from)) throw new Error(`vendor config string missing: ${from} (controller package changed shape)`);
									out = out.split(from).join(to);
								}
								return out;
							},
						},
						{
							src: "node_modules/@mercuryworkshop/scramjet-controller/dist/controller.sw.js",
							dest: "vendor",
							rename: { stripBase: true, name: "ctl.sw.js" },
							overwrite: true,
						},
						{
							src: "node_modules/@mercuryworkshop/scramjet-controller/dist/controller.inject.js",
							dest: "vendor",
							rename: { stripBase: true, name: stamped("ctl.frame.js") },
							overwrite: true,
						},
						// Scramjet v3: vendored under its own neutral directory and SW scope
						// (src/libs/scramjet3Engine.ts), booted lazily when the user picks it.
						{
							src: `${SJ3_SRC}/scramjet.js`,
							dest: SJ3_DIR,
							rename: { stripBase: true, name: stamped("core.js") },
							overwrite: true,
							transform: stripSourceMap,
						},
						{
							src: `${SJ3_SRC}/scramjet.wasm`,
							dest: SJ3_DIR,
							rename: { stripBase: true, name: stamped("core.wasm") },
							overwrite: true,
						},
						{
							src: `${SJ3_SRC}/controller.api.js`,
							dest: SJ3_DIR,
							rename: { stripBase: true, name: stamped("ctl.js") },
							overwrite: true,
							transform: (content: string | Buffer) => {
								let out = stripSourceMap(content);
								const pairs: [string, string][] = [
									["/~/sj/", "/vendor/s3/p/"],
									["/scramjet/scramjet.js", stamped("/vendor/s3/core.js")],
									["/scramjet/scramjet.wasm", stamped("/vendor/s3/core.wasm")],
									["/controller/controller.inject.js", stamped("/vendor/s3/ctl.frame.js")],
								];
								for (const [from, to] of pairs) {
									if (!out.includes(from)) throw new Error(`sj3 vendor config string missing: ${from} (controller package changed shape)`);
									out = out.split(from).join(to);
								}
								return out;
							},
						},
						{
							src: `${SJ3_SRC}/controller.sw.js`,
							dest: SJ3_DIR,
							rename: { stripBase: true, name: stamped("ctl.sw.js") },
							overwrite: true,
							transform: stripSourceMap,
						},
						{
							src: `${SJ3_SRC}/controller.inject.js`,
							dest: SJ3_DIR,
							rename: { stripBase: true, name: stamped("ctl.frame.js") },
							overwrite: true,
							transform: stripSourceMap,
						},
						{
							src: "src/sj3/sw.js",
							dest: SJ3_DIR,
							rename: { stripBase: true, name: stamped("sw.js") },
							overwrite: true,
							transform: (content: string | Buffer) => {
								const text = content.toString();
								if (!text.includes('"__SJ3_CTL_SW__"')) throw new Error("sj3 sw placeholder missing (src/sj3/sw.js changed shape)");
								return text.split('"__SJ3_CTL_SW__"').join(JSON.stringify(stamped("/vendor/s3/ctl.sw.js")));
							},
						},
						// The stomp engine: every file it serves and the controller module,
						// under neutral names (STOMP_FILES).
						// Only scripts carry a source map pointer; the wasm and json files are
						// copied as they are (a function transform reads the file as text).
						...STOMP_FILES.map(([from, to]) => ({
							src: `${stompPath}/${from}`.replace(/\\/g, "/"),
							dest: STOMP_DIR,
							rename: { stripBase: true as const, name: to },
							overwrite: true,
							...(/\.m?js$/.test(from) ? { transform: rewriteStompScript } : {}),
							// The controller frame falls back to its script's package name
							// when the URL names none (?script=); it is told fr.js.
							...(from === "controllerFrame.html"
								? {
										transform: (content: string | Buffer) => {
											const text = content.toString();
											if (!text.includes("'controllerFrame.js'")) throw new Error("controllerFrame.html no longer falls back to 'controllerFrame.js' (stomp build changed shape)");
											return text.split("'controllerFrame.js'").join(JSON.stringify(stamped("fr.js")));
										},
									}
								: {}),
						})),
						// Prebuilt uBlock Origin engine snapshot (EasyList, EasyPrivacy, uBO filters
						// including YouTube video ad scriptlets), masked so zero canary strings appear
						// in dist/ while cold boots block YouTube video ads in ~5 ms instead of waiting
						// for 6 MB of filter lists to download over Wisp.
						{
							src: `${stompPath}/adblock-snapshot.dat.gz`.replace(/\\/g, "/"),
							dest: STOMP_DIR,
							rename: { stripBase: true, name: stamped("bs.bin") },
							overwrite: true,
							transform: {
								encoding: "buffer" as const,
								handler: async (content: Buffer) => Buffer.from(await maskAdblockSnapshot(content)),
							},
						},
						// The engine's error page, given the name of the global the service
						// worker sets on it (names.error); see src/stomp/error.html.
						{
							src: "src/stomp/error.html",
							dest: STOMP_DIR,
							rename: { stripBase: true, name: stamped("err.html") },
							overwrite: true,
							transform: (content: string | Buffer) => {
								const text = content.toString();
								if (!text.includes("__STOMP_ERROR_NAME__")) throw new Error("error page placeholder missing (src/stomp/error.html changed shape)");
								return text.split("__STOMP_ERROR_NAME__").join(stompNames.error);
							},
						},
						// Built-in holyWisp transport (@sysce/stomp/holywisp) with lazy pure-Rust
						// WASM E2E TLS 1.3/1.2 (non-SIMD baseline + SIMD128, zero SAB/COOP/COEP)
						// and 0xE5 transparent HTTP/S fast-path.
						{
							src: `${stompPath}/holywisp.mjs`.replace(/\\/g, "/"),
							dest: STOMP_DIR,
							rename: { stripBase: true, name: stamped("hw.mjs") },
							overwrite: true,
							transform: (content: string | Buffer) => {
								let text = stripSourceMap(content);
								if (!text.includes("holywisp_tls.wasm")) throw new Error("stomp holywisp.mjs no longer names holywisp_tls.wasm (stomp build changed shape)");
								text = text.split('"./holywisp_tls.wasm"').join(JSON.stringify(`./${stamped("hw.wasm")}`));
								text = text.split('"holywisp_tls.wasm"').join(JSON.stringify(stamped("hw.wasm")));
								if (text.includes("holywisp_tls.simd.wasm")) {
									text = text.split('"./holywisp_tls.simd.wasm"').join(JSON.stringify(`./${stamped("hw-s.wasm")}`));
									text = text.split('"holywisp_tls.simd.wasm"').join(JSON.stringify(stamped("hw-s.wasm")));
								}
								return text;
							},
						},
						{
							src: `${stompPath}/holywisp_tls.wasm`.replace(/\\/g, "/"),
							dest: STOMP_DIR,
							rename: { stripBase: true, name: stamped("hw.wasm") },
							overwrite: true,
						},
						{
							src: `${stompPath}/holywisp_tls.simd.wasm`.replace(/\\/g, "/"),
							dest: STOMP_DIR,
							rename: { stripBase: true, name: stamped("hw-s.wasm") },
							overwrite: true,
						},
						// The transport module stomp's transport worker imports: epoxy over
						// the relay, the Fracital build. It loads its wasm next to itself
						// (new URL("epoxy.wasm", import.meta.url)), so that name is
						// rewritten to the wasm's neutral one, as for stomp-h3.
						{
							src: "node_modules/@mercuryworkshop/epoxy-transport/dist/index.mjs",
							dest: STOMP_DIR,
							rename: { stripBase: true, name: stamped("link.mjs") },
							overwrite: true,
							transform: (content: string | Buffer) => {
								let text = content.toString();
								if (!text.includes('"epoxy.wasm"')) throw new Error("epoxy-transport no longer names epoxy.wasm (epoxy build changed shape)");
								text = text.split('"epoxy.wasm"').join(JSON.stringify(stamped("link.wasm")));
								if (text.includes('"epoxy-simd.wasm"')) {
									text = text.split('"epoxy-simd.wasm"').join(JSON.stringify(stamped("link-s.wasm")));
								}
								return text;
							},
						},
						{
							src: "node_modules/@mercuryworkshop/epoxy-transport/dist/epoxy.wasm",
							dest: STOMP_DIR,
							rename: { stripBase: true, name: stamped("link.wasm") },
							overwrite: true,
						},
						...(existsSync("node_modules/@mercuryworkshop/epoxy-transport/dist/epoxy-simd.wasm")
							? [
									{
										src: "node_modules/@mercuryworkshop/epoxy-transport/dist/epoxy-simd.wasm",
										dest: STOMP_DIR,
										rename: { stripBase: true as const, name: stamped("link-s.wasm") },
										overwrite: true,
									},
								]
							: []),
						// UV's files, its config, and its dedicated scoped service worker
						// (registered lazily by src/libs/uvEngine.ts when UV is selected).
						...UV_FILES.map(([from, to]) => ({
							src: `${UV_DIR}/${from}`,
							dest: "vendor",
							rename: { stripBase: true as const, name: to },
							overwrite: true,
							transform: stripSourceMap,
						})),
						{
							src: `${UV_DIR}/uv.config.js`,
							dest: "vendor",
							rename: { stripBase: true, name: UV_CONFIG },
							overwrite: true,
							transform: () => uvConfig,
						},
						{
							src: `${UV_DIR}/sw.js`,
							dest: UV_SW_DIR,
							rename: { stripBase: true, name: stamped("sw.js") },
							overwrite: true,
							transform: () =>
								[
									`importScripts(${[UV_FILES[0][1], UV_CONFIG, UV_FILES[1][1]].map(n => JSON.stringify(vendorPath(n))).join(", ")});`,
									"const uv = new UVServiceWorker();",
									'self.addEventListener("install", () => self.skipWaiting());',
									'self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));',
									'self.addEventListener("fetch", e => {',
									"	if (uv.route(e)) e.respondWith(uv.fetch(e));",
									"});",
									"",
								].join("\n"),
						},
						// bare-mux's shared worker: UV pages and the service worker reach
						// the app page's relay transport through it (uvEngine.ts).
						{
							src: "node_modules/@mercuryworkshop/bare-mux/dist/worker.js",
							dest: "vendor",
							rename: { stripBase: true, name: stamped("mx.js") },
							overwrite: true,
							transform: stripSourceMap,
						},
						// HTTP/3 for origins that offer it (stomp docs/http3.md): stomp-h3,
						// which the transport worker imports only once an origin advertises
						// h3. Neutral names; the module names its wasm, so that name is
						// rewritten to match.
						{
							src: "node_modules/@mercuryworkshop/epoxy-transport/dist/h3/stomp_h3.js",
							dest: STOMP_DIR,
							rename: { stripBase: true, name: stamped("q3.mjs") },
							overwrite: true,
							transform: (content: string | Buffer) => {
								const text = content.toString();
								if (!text.includes("stomp_h3_bg.wasm")) throw new Error("stomp-h3 no longer names stomp_h3_bg.wasm (epoxy build changed shape)");
								return text.split("stomp_h3_bg.wasm").join(stamped("q3.wasm"));
							},
						},
						{
							src: "node_modules/@mercuryworkshop/epoxy-transport/dist/h3/stomp_h3_bg.wasm",
							dest: STOMP_DIR,
							rename: { stripBase: true, name: stamped("q3.wasm") },
							overwrite: true,
						},
						// Transport engine wasm, self-hosted (never a CDN: filters
						// block jsdelivr and the relay dies with it).
						{
							src: "node_modules/libcurl.js/libcurl.wasm",
							dest: "vendor",
							rename: { stripBase: true, name: stamped("net.wasm") },
							overwrite: true,
						},
						// Flash emulator, self-hosted for the same reason. Companion
						// chunks/wasm keep their content-hashed names; only the entry is
						// renamed. ruffle.js resolves its siblings relative to its own URL.
						{
							src: "node_modules/@ruffle-rs/ruffle/*.js",
							dest: "vendor/flash",
							rename: (name: string, ext: string) => (name === "ruffle" ? { stripBase: true as const, name: "player.js" } : { stripBase: true as const, name: `${name}.${ext}` }),
							overwrite: true,
						},
						{
							src: "node_modules/@ruffle-rs/ruffle/*.wasm",
							dest: "vendor/flash",
							rename: { stripBase: true },
							overwrite: true,
						},
						// Code editor, self-hosted (monaco's default loader pulls from
						// jsdelivr at runtime). The min/vs tree is self-contained: its
						// loader fetches chunks, css and fonts relative to itself.
						{
							src: "node_modules/monaco-editor/min/vs/**/*",
							dest: "vendor/editor/vs",
							rename: { stripBase: 4 },
							overwrite: true,
						},
					],
				})
			: null,
		// The relay for dev and preview: the legacy path the app falls back to, and
		// the gated path decoy pages are given when WISP_GATE_KEY is set.
		holyWispVite({
			path: req => req.url?.startsWith("/wisp") || req.url === acceptedRelayPath(),
			config: RELAY_OPTIONS,
		}),
		// Serve /_/v and /api/v/cfg in vite dev/preview so ad-swap iframes never fall through to SPA index.html
		// (which would recursively boot full copies of Fracital inside proxied pages like YouTube).
		(() => {
			const adMiddleware = (req: { url?: string; method?: string; headers: Record<string, string | string[] | undefined> }, res: { statusCode: number; setHeader: (k: string, v: string) => void; end: (b?: string) => void }, next: () => void) => {
				const rawUrl = req.url || "";
				const qIdx = rawUrl.indexOf("?");
				const pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
				if (pathname.startsWith("/vendor/rt/")) {
					res.setHeader("Origin-Agent-Cluster", "?1");
					next();
					return;
				}
				if (pathname === AD_FRAME_PATH) {
					res.statusCode = 200;
					res.setHeader("Content-Type", "text/html; charset=utf-8");
					res.setHeader("Cache-Control", "no-store");
					res.setHeader("Origin-Agent-Cluster", "?1");
					res.setHeader("X-V-Frame", "1");
					const reqOrigin = String(req.headers.origin || "");
					if (reqOrigin && /^https?:\/\/[^/\s]+$/i.test(reqOrigin)) {
						res.setHeader("Access-Control-Allow-Origin", reqOrigin);
						res.setHeader("Access-Control-Expose-Headers", "X-V-Frame");
						res.setHeader("Vary", "Origin");
					}
					if (req.method === "HEAD") {
						res.end();
						return;
					}
					const params = new URLSearchParams(qIdx === -1 ? "" : rawUrl.slice(qIdx + 1));
					const host = String(req.headers["x-forwarded-host"] || req.headers.host || "");
					const html = renderAdFrameHtml(host, {
						rewardedUnit: process.env.REWARDED_AD_UNIT?.trim() || null,
						slot: params.get("slot"),
						slots: params.get("slots")?.split(",").filter(Boolean) || null,
						maxWidth: Number(params.get("mw")) || null,
						frameTag: params.get("t"),
					});
					res.end(html);
					return;
				}
				if (pathname === "/api/v/cfg" || pathname === "/api/ads/config") {
					res.statusCode = 200;
					res.setHeader("Content-Type", "application/json; charset=utf-8");
					res.setHeader("Cache-Control", "no-store");
					const rawHost = String(req.headers["x-forwarded-host"] || req.headers.host || "");
					let frameOrigin = resolveAdFrameOrigin(process.env.AD_FRAME_ORIGIN, rawHost, "http");
					if (!frameOrigin) {
						const m = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.exec(rawHost.trim());
						if (m) frameOrigin = `http://${m[1].toLowerCase() === "localhost" ? "127.0.0.1" : "localhost"}${m[2] || ""}`;
					}
					const proxyFallback = process.env.AD_PROXY_FALLBACK !== "0";
					res.end(JSON.stringify({ rewarded: process.env.REWARDED_AD_UNIT?.trim() || null, ip: null, adHost: "fracit.al", frameOrigin, proxyFallback }));
					return;
				}
				if (pathname === "/api/v/cards") {
					res.statusCode = 200;
					res.setHeader("Content-Type", "application/json; charset=utf-8");
					res.setHeader("Cache-Control", "no-store");
					const cards = toClientSponsorCards(parseSponsorCards(process.env.SPONSOR_CARDS_JSON));
					res.end(JSON.stringify({ cards }));
					return;
				}
				next();
			};
			return {
				name: "fracital-dev-ad-routes",
				configureServer(server: { middlewares: { use: (fn: typeof adMiddleware) => void } }) {
					server.middlewares.use(adMiddleware);
				},
				configurePreviewServer(server: { middlewares: { use: (fn: typeof adMiddleware) => void } }) {
					server.middlewares.use(adMiddleware);
				},
			};
		})(),
		musicApi(),
	],
});

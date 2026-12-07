import "dotenv/config";
import { defineConfig } from "vite";
import { viteStaticCopy } from "vite-plugin-static-copy";
import react from "@vitejs/plugin-react-swc";
import tailwindcss from "@tailwindcss/vite";
import { scramjetPath } from "@mercuryworkshop/scramjet/path";
import { stompPath } from "@sysce/stomp/path";
import { randomBytes } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { holyWispVite } from "holywisp/vite";
import { isWebOS } from "./src/types.ts";
import { cloakRouting } from "./src/server/cloak-routing.ts";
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
	["extensionsRuntime.js", stamped("xr.js")],
	["omnibox.js", stamped("ob.js")],
];
// Source maps are pruned from dist; drop the pointer so nothing references a
// file that is not there.
const stripSourceMap = (content: string | Buffer) => content.toString().replace(/\n\/\/# sourceMappingURL=\S+\s*$/, "\n");
// Mask STomp's prebuilt uBlock Origin engine snapshot (`masked0\0` + XOR 0xa5,
// re-gzipped) so coincidental filter-list strings never trip the canary scan;
// STomp's blocker.ts gunzipped() unmasks this exact format in ~5 ms at boot.
const maskAdblockSnapshot = (content: Buffer): Buffer => {
	const raw = gunzipSync(content);
	const mark = Buffer.from("masked0\0", "ascii");
	const masked = Buffer.allocUnsafe(mark.length + raw.length);
	mark.copy(masked, 0);
	for (let i = 0; i < raw.length; i++) masked[mark.length + i] = raw[i] ^ 0xa5;
	return gzipSync(masked);
};

// UV: the bundle, its service worker, and the client and handler a proxied
// page loads, under neutral stamped names (pages load them, so two builds'
// files must never meet). UV_PREFIX and the shared worker's name are also in
// src/libs/uvEngine.ts.
const UV_DIR = "node_modules/@titaniumnetwork-dev/ultraviolet/dist";
const UV_PREFIX = "/~/v/";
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
					if (/node_modules\/(react|react-dom|scheduler|react-router|react-router-dom|zustand|@noble\/ciphers|@noble\/hashes|@paralleldrive\/cuid2|clsx|tailwind-merge)\//.test(id)) {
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
						// The stomp engine: every file it serves and the controller module,
						// under neutral names (STOMP_FILES).
						// Only scripts carry a source map pointer; the wasm and json files are
						// copied as they are (a function transform reads the file as text).
						...STOMP_FILES.map(([from, to]) => ({
							src: `${stompPath}/${from}`.replace(/\\/g, "/"),
							dest: STOMP_DIR,
							rename: { stripBase: true as const, name: to },
							overwrite: true,
							...(/\.m?js$/.test(from) ? { transform: stripSourceMap } : {}),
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
							transform: { encoding: "buffer" as const, handler: maskAdblockSnapshot },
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
						{
							src: "node_modules/@mercuryworkshop/epoxy-transport/dist/epoxy-simd.wasm",
							dest: STOMP_DIR,
							rename: { stripBase: true, name: stamped("link-s.wasm") },
							overwrite: true,
						},
						// UV's files, its config, and the loader the service worker imports
						// (fixed name, as sw.js names it; it changes with every build, which
						// is what updates the worker).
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
							dest: "vendor",
							rename: { stripBase: true, name: "pl.js" },
							overwrite: true,
							transform: () => `importScripts(${[UV_FILES[0][1], UV_CONFIG, UV_FILES[1][1]].map(n => JSON.stringify(vendorPath(n))).join(", ")});\n`,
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
		musicApi(),
	],
});

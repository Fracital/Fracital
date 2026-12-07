/**
 * The stomp proxy engine (the second engine beside Scramjet), booted lazily:
 * nothing here runs until a tab is shown with stomp selected. One controller
 * per browser tab drives every Fracital tab's frame; its id lives in
 * sessionStorage so a reload passes the same id back and the frames' history
 * entries, which carry the id in their URL, keep resolving.
 *
 * The bundle is vendored under STOMP_DIRECTORY by vite.config.ts under neutral
 * names; `assets` tells stomp what the files are called, so no served URL
 * carries the package name. The controller module itself is imported from
 * there at boot, like Scramjet's controller script, so it stays out of the
 * app bundle and in the vendor set of the obfuscation pipeline.
 */

import { createId } from "@paralleldrive/cuid2";
import type { Assets, Frame, HelperNames, NavigateInfo, RequestEvent, RequestRule, StaleInfo, StompController } from "@sysce/stomp";
import { create } from "zustand";
import { adblock } from "../extensions/adblock";
import { extensionSettings } from "../extensions/state";
import { useSettingsStore, useTabsStore } from "../store";
import { wispURL } from "../types";
import { buildStompAdRules, collapseAllStompAdSlots, handleStompAdSlot } from "./stompAdReplace";

// Minted per build in vite.config.ts (define); `error` is also written into err.html there.
declare const __STOMP_NAMES__: HelperNames;
// This build's stamp, part of every engine file's name (vite.config.ts buildStamp).
declare const __BUILD_STAMP__: string;

declare global {
	interface Window {
		/** the booted engine, for the console and scripts/stomp-check.mjs (like scramjetController) */
		stompController?: StompController;
		/** the last requests the engine reported (newest last), for the console and the checks */
		stompRequestLog?: RequestEvent[];
	}
}

/** Where the bundle is served from and the service worker's scope (vite.config.ts STOMP_DIR). */
export const STOMP_DIRECTORY = "/vendor/rt/";
/**
 * A vendored file's name: the build's stamp before the extension, as vite
 * copies it (vite.config.ts `stamped`). The app shell is never cached, so the
 * names it asks for are always its own build's, and no cache can hand it a
 * file of the build before.
 */
const stamped = (name: string) => name.replace(/\.(?=[^.]+$)/, `.${__BUILD_STAMP__}.`);
/**
 * The vendored file names (vite.config.ts STOMP_FILES). Required: a file the
 * engine gains in a release fails the type check here until it is vendored,
 * instead of being asked for under its package name.
 */
export const STOMP_ASSETS: Required<Assets> = {
	serviceWorker: stamped("sw.js"),
	injectDocument: stamped("doc.js"),
	injectWorker: stamped("wk.js"),
	injectDocumentFull: stamped("df.js"),
	injectWorkerFull: stamped("wf.js"),
	controllerFrame: stamped("fr.html"),
	controllerFrameScript: stamped("fr.js"),
	siteFrameScript: stamped("sf.js"),
	transportWorker: stamped("tw.js"),
	rtcWorker: stamped("cw.js"),
	rtc: stamped("cn.wasm"),
	rtcStack: stamped("cs.js"),
	rewriteWorker: stamped("rw.js"),
	core: stamped("rx.wasm"),
	blocker: stamped("bk.wasm"),
	adblockResources: stamped("bk.json"),
	rewriterLib: stamped("rl.js"),
	extensionsRuntime: stamped("xr.js"),
	// vendored masked (`masked0\0` + XOR 0xa5 + gzip in vite.config.ts) so cold
	// boots load the full uBlock Origin engine (including YouTube video ad rules
	// and scriptlets) in ~5 ms with zero canary hits
	adblockSnapshot: stamped("bs.bin"),
	// no file behind it: the service worker answers it, and only for a
	// controller that dials (ControllerInit.dialing), which this one does not
	callPage: stamped("cp.html"),
	omnibox: stamped("ob.js"),
};
export const CONTROLLER_MODULE = `${STOMP_DIRECTORY}${stamped("api.mjs")}`;
/** The epoxy transport module (Fracital build), imported by stomp's transport worker, never by a page. */
export const TRANSPORT_MODULE = `${STOMP_DIRECTORY}${stamped("link.mjs")}`;
/** stomp-h3 (HTTP/3 over the relay's UDP streams), loaded by the transport worker once an origin offers h3; copied by vite under a neutral name. */
export const H3_MODULE = `${STOMP_DIRECTORY}${stamped("q3.mjs")}`;
/** Shown by the service worker for a document it failed to produce (src/stomp/error.html, copied by vite). */
const ERROR_PAGE = `${STOMP_DIRECTORY}${stamped("err.html")}`;
/** The controller id for this browser tab; one per tab, kept across reloads. */
const ID_KEY = "fracital:st-controller";

type StompModule = typeof import("@sysce/stomp");

export type StompStatus = "idle" | "booting" | "ready" | "failed";

/** The origin presented to the Last.fm hosts below as the first party. */
const FIRST_PARTY_ORIGIN = "https://fracital.xyz";
const firstParty = { Origin: FIRST_PARTY_ORIGIN, Referer: `${FIRST_PARTY_ORIGIN}/` };
/** Where Last.fm sends the browser back with its token (src/server/accounts.ts beginLastfmAuth: the origin the user is on). */
const LASTFM_CALLBACK_PATH = "/api/auth/lastfm/callback";
/**
 * Request rules applied in the service worker to the real URL, first match
 * wins; `onRequest` reports the index applied as `rule`. Narrow on purpose:
 * Last.fm's auth page (/api/auth and its continuation) and the API host get
 * Fracital's first-party Origin and Referer, as a popup from fracital.xyz
 * would send; the login form (POST /login) and every other Last.fm page keep
 * the Origin the page itself implies, which their CSRF checks expect.
 *
 * The last rule blocks our own Last.fm callback: the engine proxies a URL of
 * its own origin like any other site's (it refused them before powerMouse 5616d7cd),
 * and the callback must never go out through the relay. The blocked request
 * is still reported with its real URL, which is what lastfmProxy.ts waits
 * for before it calls the callback first-party.
 */
export const STOMP_RULES: RequestRule[] = [
	// Only GET navigations to /api/auth carry Fracital's Referer (never Origin, which browsers omit on GET
	// and Last.fm's WAF flags with 406). POST /api/auth ("Yes, allow access") must keep Last.fm's own
	// same-origin Origin/Referer so Django's CSRF check succeeds.
	{ match: { url: "https://www.last.fm/api/auth*", method: ["GET"] }, action: { requestHeaders: { Referer: `${FIRST_PARTY_ORIGIN}/` } } },
	{ match: { url: "https://ws.audioscrobbler.com/*" }, action: { requestHeaders: firstParty } },
	// The callback carries the sign-in's nonce after the path (/callback/<nonce>?token=…).
	{ match: { url: `${location.origin}${LASTFM_CALLBACK_PATH}*` }, action: "block" },
];

const REQUEST_LOG_SIZE = 200;
const requestLog: RequestEvent[] = [];
const logRequest = (info: RequestEvent) => {
	requestLog.push(info);
	if (requestLog.length > REQUEST_LOG_SIZE) requestLog.splice(0, requestLog.length - REQUEST_LOG_SIZE);
};

interface StompState {
	status: StompStatus;
	/** stomp is the engine the tabs run on (selected and allowed by the experimental setting) */
	active: boolean;
	controller: StompController | null;
	/** the controller bundle's build (version plus commit), once booted */
	build: string | null;
	/** set while an older service worker is still in charge after a deploy */
	stale: StaleInfo | null;
	error: string | null;
}

export const useStompStore = create<StompState>()(() => ({
	status: "idle",
	active: false,
	controller: null,
	build: null,
	stale: null,
	error: null,
}));

/** The id this browser tab's controller uses, minted once and kept in sessionStorage. */
const controllerId = (): string | undefined => {
	try {
		const saved = sessionStorage.getItem(ID_KEY);
		if (saved && /^[A-Za-z0-9_-]{1,32}$/.test(saved)) return saved;
		const id = createId().slice(0, 16);
		sessionStorage.setItem(ID_KEY, id);
		return id;
	} catch {
		// no sessionStorage: stomp mints one; history entries then last for the page's life only
		return undefined;
	}
};

/** A page asked for a new tab (window.open, target=_blank, a modifier click): it becomes a Fracital tab. */
const openTab = (url: string) => {
	useTabsStore.getState().newTab({ id: createId(), url, displayUrl: url, title: hostOf(url), icon: null, current: true });
};

export const hostOf = (url: string): string => {
	try {
		return new URL(url).hostname || url;
	} catch {
		return url;
	}
};

let bootPromise: Promise<StompController> | undefined;

/** How long the first visit after a deploy waits for this build's worker to activate. */
const NEW_WORKER_WAIT_MS = 15000;
/** Hard cap on the controller-to-SW handshake so a stale worker can never hang boot forever. */
const HANDSHAKE_WAIT_MS = 15000;

const isThisBuildsSw = (worker: ServiceWorker | null | undefined): boolean => Boolean(worker?.scriptURL && worker.scriptURL.endsWith(`/${STOMP_ASSETS.serviceWorker}`));

/**
 * On the first visit after a deploy, register() can resolve while this build's
 * worker is still installing/activating and the previous build's worker is still
 * active. Calling unregister() while the new worker is already installing aborts
 * the install and resurrects the old registration in Chromium; instead, wait for
 * this build's worker (watching installing, waiting, and updatefound) to reach
 * `activated` so the controller never shakes hands with an incompatible dialect.
 */
export const thisBuildsWorker = (registration: ServiceWorkerRegistration) => {
	if (isThisBuildsSw(registration.active)) return Promise.resolve();
	return new Promise<void>(resolve => {
		let settled = false;
		const watched = new Set<ServiceWorker>();
		const finish = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			registration.removeEventListener("updatefound", attach);
			for (const w of watched) w.removeEventListener("statechange", check);
			watched.clear();
			resolve();
		};
		const check = () => {
			if (isThisBuildsSw(registration.active)) {
				finish();
				return;
			}
			const incoming = registration.installing ?? registration.waiting;
			if (incoming && isThisBuildsSw(incoming) && (incoming.state === "activated" || incoming.state === "redundant")) {
				finish();
			}
		};
		const attach = () => {
			for (const w of [registration.installing, registration.waiting]) {
				if (w && !watched.has(w)) {
					watched.add(w);
					w.addEventListener("statechange", check);
				}
			}
			check();
		};
		const timer = setTimeout(finish, NEW_WORKER_WAIT_MS);
		registration.addEventListener("updatefound", attach);
		attach();
	});
};

const IS_LOW_SPEC = typeof navigator !== "undefined" && ((navigator.hardwareConcurrency || 8) <= 4 || ((navigator as Navigator & { deviceMemory?: number }).deviceMemory || 8) <= 4);
const IS_FIREFOX = typeof navigator !== "undefined" && /firefox/i.test(navigator.userAgent);
const REPLACE_MAX_SLOTS = IS_LOW_SPEC || IS_FIREFOX ? 2 : 4;

let registrationPromise: Promise<{ StompController: StompModule["default"]; registration: ServiceWorkerRegistration }> | undefined;

/**
 * Shared module import + SW registration + build-match check for both browsing STomp
 * and the ad-fallback STomp controller so neither duplicates the handshake.
 */
export const ensureStompRegistration = () => {
	registrationPromise ??= (async () => {
		if (!("serviceWorker" in navigator)) throw new Error("Service workers are not supported in this browser");
		// The default export is the controller class. The named export carries
		// the engine's name, which the build's proxy transform renames in
		// vendor files (scripts/obfuscate-build.mjs); the default has no name.
		const { default: StompController } = (await import(/* @vite-ignore */ CONTROLLER_MODULE)) as StompModule;
		// Scope: the directory; resolves once the worker is activated (30 s cap).
		let registration = await StompController.register(STOMP_DIRECTORY, { assets: STOMP_ASSETS });
		await thisBuildsWorker(registration);
		// Only re-register if neither active, waiting, nor installing is this build's worker.
		// Never unregister while this build's SW is already installing/waiting, because Chromium
		// cancels the install and resurrects the old active registration on immediate re-register.
		if (!isThisBuildsSw(registration.active) && !isThisBuildsSw(registration.installing) && !isThisBuildsSw(registration.waiting)) {
			await registration.update().catch(() => undefined);
			await thisBuildsWorker(registration);
			if (!isThisBuildsSw(registration.active)) {
				await registration.unregister().catch(() => undefined);
				registration = await StompController.register(STOMP_DIRECTORY, { assets: STOMP_ASSETS });
				await thisBuildsWorker(registration);
			}
		}
		return { StompController, registration };
	})().catch(error => {
		registrationPromise = undefined;
		throw error;
	});
	return registrationPromise;
};

/** Resets cached SW registration so a failed or timed-out handshake can re-register cleanly. */
export const resetStompRegistration = () => {
	registrationPromise = undefined;
};

/** Races controller.wait() against HANDSHAKE_WAIT_MS so a stale SW can never deadlock boot. */
export const waitForController = async (controller: StompController): Promise<void> => {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			controller.wait(),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error("STomp handshake timed out (stale service worker)")), HANDSHAKE_WAIT_MS);
			}),
		]);
	} catch (error) {
		try {
			controller.close();
		} catch {
			// ignore
		}
		resetStompRegistration();
		throw error;
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
};

const isAdblockEnabled = () => {
	try {
		return extensionSettings(adblock).enabled === true;
	} catch {
		return false;
	}
};

/**
 * Boot the engine once (idempotent; a failed boot can be retried by the next
 * call). Resolves with the controller once the service worker has a server
 * for it; the store tracks the state for the UI.
 */
export const bootStomp = (): Promise<StompController> => {
	bootPromise ??= (async () => {
		useStompStore.setState({ status: "booting", error: null });
		try {
			if (!wispURL) throw new Error("No relay URL");
			const adblockOn = isAdblockEnabled();
			const createController = async () => {
				const { StompController, registration } = await ensureStompRegistration();
				const c = new StompController({
					serviceworker: registration,
					// Cap rewrite workers on Firefox (avoids multiplying 4 GiB SpiderMonkey WASM guard regions)
					// and 2-4 core / <=4 GB Chromebooks so rx.wasm isn't duplicated across workers.
					...(IS_LOW_SPEC || IS_FIREFOX ? { rewriteWorkers: 1 } : {}),
					// Omit `adblock` at boot so STomp sets `byDefault: true` and loads the
					// masked `bs.<stamp>.bin` uBlock Origin snapshot in ~5 ms (blocking
					// YouTube video ads and trackers from request #1 on cold starts).
					// Right after handshake we switch to `replace` mode when Fracital's
					// Ad Blocker extension is off, keeping the live snapshot engine active.
					onAdSlot: handleStompAdSlot,
					// A descriptor: the controller imports and constructs the transport
					// in its own worker, off this thread, which is what lets a proxied
					// page's synchronous XHR complete.
					transport: {
						module: TRANSPORT_MODULE,
						options: [{ wisp: wispURL }],
						http3: { module: H3_MODULE },
						// Wisp over the relay's WebTransport session (QUIC, UDP) to
						// https://<host>/pipe/<key>/, the same host and gated path as the
						// WebSocket, and the WebSocket otherwise. A relay the engine has not
						// met is used over the WebSocket while a session is tried beside it;
						// what worked is remembered in stomp-wisp-carrier for the next start.
						// It was off while holyWisp's session was slow (fixed with BBR) and a
						// first visit to GitHub over it stalled (holyWisp's PMTU handling,
						// fixed). `false` builds no carrier and always takes the WebSocket.
						webTransport: true,
					},
					directory: STOMP_DIRECTORY,
					assets: STOMP_ASSETS,
					id: controllerId(),
					codec: "xor",
					cache: true,
					errorPage: ERROR_PAGE,
					names: __STOMP_NAMES__,
					// Keep STOMP_RULES first (indices 0-2) so Last.fm rule indices stay unchanged.
					rules: [...STOMP_RULES, ...buildStompAdRules(adblockOn)],
					onOpen: openTab,
					// One report per proxied request; also dispatched as the controller's
					// `request` event, which the Last.fm flow listens to.
					onRequest: logRequest,
				});
				await waitForController(c);
				// Switch from the 5 ms snapshot boot into native `replace` mode when
				// Fracital's Ad Blocker extension is off: Blocker.reconfigure() sets
				// `mode: "replace"` immediately while keeping the loaded snapshot engine
				// serving YouTube video ad blocking and refreshing lists in the background.
				if (!adblockOn) {
					void c.setAdblock({ mode: "replace", maxSlots: REPLACE_MAX_SLOTS }).catch(() => undefined);
				}
				return c;
			};
			let controller: StompController;
			try {
				controller = await createController();
			} catch {
				// One automatic retry after resetStompRegistration() in case the previous
				// build's SW finished yielding to this build's SW during the first attempt.
				controller = await createController();
			}
			let lastAdblock = adblockOn;
			useSettingsStore.subscribe(() => {
				const next = isAdblockEnabled();
				if (next === lastAdblock) return;
				lastAdblock = next;
				if (next) collapseAllStompAdSlots();
				void controller.setAdblock(next ? { mode: "block" } : { mode: "replace", maxSlots: REPLACE_MAX_SLOTS }).catch(() => undefined);
				void controller.setRules([...STOMP_RULES, ...buildStompAdRules(next)]).catch(() => undefined);
			});
			const syncStale = () => useStompStore.setState({ stale: controller.stale });
			controller.addEventListener("stale", syncStale);
			controller.addEventListener("rebind", syncStale);
			useStompStore.setState({ status: "ready", controller, build: controller.build, stale: controller.stale });
			window.stompController = controller;
			window.stompRequestLog = requestLog;
			return controller;
		} catch (error) {
			bootPromise = undefined;
			useStompStore.setState({ status: "failed", error: error instanceof Error ? error.message : String(error) });
			console.error("stomp engine failed to start:", error);
			throw error;
		}
	})();
	return bootPromise;
};

export type { Frame as StompFrame, NavigateInfo as StompNavigateInfo, RequestEvent as StompRequestInfo };

/**
 * Dedicated STomp controller for loading RevIQ ads through the proxy relay.
 *
 * Runs side-by-side with the browsing controller on the same service worker
 * directory under its own controller id, with the built-in adblocker turned
 * off so ad network requests are never filtered, and with a catch-all request
 * rule that attaches `X-Real-IP` to every outgoing ad network request for
 * transparent proxying.
 */

import { createId } from "@paralleldrive/cuid2";
import type { HelperNames, RequestEvent, RequestRule, StompController } from "@sysce/stomp";
import { create } from "zustand";
import { useTabsStore } from "../store";
import { wispURL } from "../types";
import { AD_TRANSPARENT_DOMAINS } from "./ad-domains";
import { IS_LOW_SPEC } from "./device";
import { extractAdDestination } from "./adSwapMatch";
import { cryptoFetch } from "./api-crypto-fetch";
import { ensureStompRegistration, H3_MODULE, hostOf, STOMP_ASSETS, STOMP_DIRECTORY, TRANSPORT_MODULE, waitForController } from "./stompEngine";

declare const __STOMP_NAMES__: HelperNames;

/** Neutral path served by backend.ts for the proxied corner ad frame. */
export const AD_FRAME_PATH = "/_/v";

/**
 * Runs inside the ad frame before STomp virtualizes `window.parent` / `window.top`,
 * capturing the real host window so `/_/v` can report lifecycle events (`ready`,
 * `playing`, `granted`, `closed`, `open`) back to Fracital, both when `/_/v` is
 * a top-level AdBanner/CornerAd frame and when it is mounted inside a proxied tab
 * via `slot.mount()` (where `ctx.isTop` is false).
 */
const AD_BRIDGE_PRE_HOOK = `
var ctx = arguments[0];
if (!ctx || ctx.kind !== "document") return;
var u = String(ctx.url || "");
if (!ctx.isTop && u.indexOf("/_/v") === -1) return;
var host = (this.top && this.top !== this) ? this.top : this.parent;
var send = host && typeof host.postMessage === "function" ? host.postMessage.bind(host) : null;
if (!send) return;
var fid = ctx.frameId || "";
this.__frAdBridge = function (detail) {
	try {
		var payload = { __frAd: true, frameId: fid };
		if (detail && typeof detail === "object") {
			for (var k in detail) payload[k] = detail[k];
		}
		send(payload, "*");
	} catch (_) {}
};
`;

interface AdConfig {
	rewarded: string | null;
	ip: string | null;
	adHost: string | null;
}

let adConfigPromise: Promise<AdConfig> | null = null;
export function fetchAdConfig(): Promise<AdConfig> {
	adConfigPromise ??= cryptoFetch("/api/v/cfg")
		.then(res => {
			if (!res.ok) throw new Error(`ad config ${res.status}`);
			return res.json();
		})
		.then((data: { rewarded?: unknown; ip?: unknown; adHost?: unknown } | null) => ({
			rewarded: typeof data?.rewarded === "string" && data.rewarded ? data.rewarded : null,
			ip: typeof data?.ip === "string" && data.ip ? data.ip : null,
			adHost: typeof data?.adHost === "string" && data.adHost ? data.adHost : null,
		}))
		.catch(() => {
			adConfigPromise = null;
			return { rewarded: null, ip: null, adHost: null };
		});
	return adConfigPromise;
}

/** Canonical domain every ad placement runs under so RevIQ/GPT always sees fracit.al. */
export const CANONICAL_AD_HOST = "fracit.al";

/** Public DNS hostname for the current site, falling back to fracit.al on localhost/IPs. */
export function resolveAdHost(): string {
	if (typeof window === "undefined") return CANONICAL_AD_HOST;
	const raw = window.location.hostname.toLowerCase().replace(/\.$/, "");
	const host = raw.startsWith("www.") ? raw.slice(4) : raw;
	if (!host || host.length > 253) return CANONICAL_AD_HOST;
	const labels = host.split(".");
	if (labels.length < 2) return CANONICAL_AD_HOST;
	if (!labels.every(l => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) return CANONICAL_AD_HOST;
	if (/^\d+$/.test(labels[labels.length - 1])) return CANONICAL_AD_HOST;
	return host;
}

/** True only when the browser is actually on fracit.al (or www.fracit.al). */
export function isOnCanonicalAdHost(): boolean {
	if (typeof window === "undefined") return false;
	const raw = window.location.hostname.toLowerCase().replace(/\.$/, "");
	const host = raw.startsWith("www.") ? raw.slice(4) : raw;
	return host === CANONICAL_AD_HOST;
}

export interface AdFrameUrlOptions {
	slot?: string;
	slots?: readonly string[];
	maxWidth?: number;
	tag?: string;
}

/** Target URL the STomp ad frame navigates to (always canonical fracit.al). */
export function buildAdFrameUrl(options?: AdFrameUrlOptions | string): string {
	const host = useAdStompStore.getState().adHost || CANONICAL_AD_HOST;
	const opts: AdFrameUrlOptions = typeof options === "string" ? { slot: options } : (options ?? {});
	const params = new URLSearchParams();
	if (opts.slots?.length) params.set("slots", opts.slots.join(","));
	else if (opts.slot) params.set("slot", opts.slot);
	if (opts.maxWidth) params.set("mw", String(opts.maxWidth));
	if (opts.tag) params.set("t", opts.tag);
	const qs = params.toString();
	return `https://${host}${AD_FRAME_PATH}${qs ? `?${qs}` : ""}`;
}

/** Request rules applied to every outgoing request of the ad controller. */
export function buildAdRequestRules(clientIp: string | null): RequestRule[] {
	if (!clientIp) return [];
	return [{ match: {}, action: { requestHeaders: { "X-Real-IP": clientIp } } }];
}

export type AdStompStatus = "idle" | "booting" | "ready" | "failed";
export type AdTransportMode = "direct" | "stomp";

interface AdStompState {
	mode: AdTransportMode;
	status: AdStompStatus;
	controller: StompController | null;
	frameId: string | null;
	clientIp: string | null;
	adHost: string | null;
	error: string | null;
}

export const useAdStompStore = create<AdStompState>()(() => ({
	// On fracit.al itself, direct mode already runs on fracit.al (with STomp fallback if blocked).
	// On any other domain (cloak domains, alt hosts), start directly in STomp mode so every ad
	// placement runs inside https://fracit.al/_/v instead of the current hostname.
	mode: isOnCanonicalAdHost() ? "direct" : "stomp",
	status: "idle",
	controller: null,
	frameId: null,
	clientIp: null,
	adHost: CANONICAL_AD_HOST,
	error: null,
}));

const canReachDirectly = async (target: string): Promise<boolean> => {
	try {
		await fetch(target, { mode: "no-cors", redirect: "manual", signal: AbortSignal.timeout(900) });
		return true;
	} catch {
		return false;
	}
};

/**
 * Opens a clicked ad landing URL in the full browser/proxy experience:
 * 1. Probes the click URL directly with `no-cors` (ignores CORS, only fails on DNS/filter/adblock).
 *    If reachable, opens in a real browser tab/window (full attribution + landing page).
 * 2. If blocked (e.g. uBlock blocking `googleadservices.com` / `doubleclick.net`), unwraps any
 *    embedded advertiser destination (`adurl=` etc.) and probes that directly.
 * 3. Only falls back to a Fracital proxy tab (using the unwrapped destination, never a blocked
 *    click tracker that would hit holyWisp ServerStreamBlockedAddress) when direct access or
 *    `window.open` is blocked.
 */
export async function openAdUrl(url: string): Promise<void> {
	if (!/^https?:\/\//i.test(url)) return;
	const openInProxy = (target: string) => {
		useTabsStore.getState().newTab({ id: createId(), url: target, displayUrl: target, title: hostOf(target), icon: null, current: true });
	};
	const tryOpenWindow = (target: string): boolean => {
		try {
			return Boolean(window.open(target, "_blank", "noopener,noreferrer"));
		} catch {
			return false;
		}
	};

	if (await canReachDirectly(url)) {
		if (!tryOpenWindow(url)) openInProxy(extractAdDestination(url) || url);
		return;
	}

	const dest = extractAdDestination(url);
	if (dest && (await canReachDirectly(dest))) {
		if (!tryOpenWindow(dest)) openInProxy(dest);
		return;
	}

	openInProxy(dest || url);
}

/** Switch all ad placements to STomp fallback and boot the dedicated ad controller. */
export function switchAdsToStomp(): void {
	if (useAdStompStore.getState().mode !== "stomp") {
		useAdStompStore.setState({ mode: "stomp" });
	}
	void bootAdStomp().catch(() => undefined);
}

let probeStarted = false;
// Give 2-4 core Chromebooks extra headroom for direct js.rev.iq to boot before falling back to STomp
// so a slow residential Chromebook does not falsely boot a second STomp controller with obfuscateDom.
// Blocked networks still fail over immediately (0 ms) via the script error / __frRevFailed listener.
const DIRECT_PROBE_MS = IS_LOW_SPEC ? 5000 : 2000;

/**
 * Direct-first on fracit.al, STomp-canonical on all other domains:
 * - On fracit.al itself, lets unblocked clients load RevIQ directly on fracit.al
 *   and switches to the STomp + obfuscateDom fallback only when blocked.
 * - On any other domain (cloak domains, alt hosts), boots the STomp ad controller
 *   immediately so every ad runs under https://fracit.al/_/v.
 */
export function startAdTransportProbe(): void {
	if (probeStarted || typeof window === "undefined") return;
	probeStarted = true;

	// Warm /api/v/cfg immediately so client IP is ready with zero extra round-trip.
	void fetchAdConfig();

	if (!isOnCanonicalAdHost()) {
		switchAdsToStomp();
		return;
	}

	const directLoaded = () => {
		const w = window as Window & { pbjs?: { installedModules?: unknown[] }; googletag?: { pubadsReady?: boolean } };
		return Boolean(w.pbjs?.installedModules?.length || w.googletag?.pubadsReady);
	};

	const fallbackToStomp = () => {
		if (!directLoaded()) switchAdsToStomp();
	};

	const revTag = document.querySelector<HTMLScriptElement>('script[src*="js.rev.iq/"]');
	const earlyFailed = Boolean((window as Window & { __frRevFailed?: boolean }).__frRevFailed);
	if (!revTag || earlyFailed) {
		fallbackToStomp();
		return;
	}
	revTag.addEventListener("error", fallbackToStomp, { once: true });

	// Start the probe timer right away (do not wait for window.load, which stalls on slow subresources).
	window.setTimeout(fallbackToStomp, DIRECT_PROBE_MS);
}

const AD_LOG_SIZE = 100;
const adRequestLog: RequestEvent[] = [];
const logAdRequest = (info: RequestEvent) => {
	adRequestLog.push(info);
	if (adRequestLog.length > AD_LOG_SIZE) adRequestLog.splice(0, adRequestLog.length - AD_LOG_SIZE);
};

let adBootPromise: Promise<StompController> | undefined;

/**
 * Boots the dedicated STomp controller for ads once (idempotent).
 * Shares the same service worker and Wisp carrier with the browsing engine,
 * but keeps adblock off and injects `X-Real-IP` on all ad network traffic.
 */
export function bootAdStomp(): Promise<StompController> {
	adBootPromise ??= (async () => {
		useAdStompStore.setState({ status: "booting", error: null });
		try {
			if (!("serviceWorker" in navigator)) throw new Error("Service workers are not supported");
			if (!wispURL) throw new Error("No relay URL");

			const [{ StompController, registration }, config] = await Promise.all([ensureStompRegistration(), fetchAdConfig()]);

			const id = `v-${createId().slice(0, 12)}`;
			const rules = buildAdRequestRules(config.ip);

			const controller = new StompController({
				serviceworker: registration,
				// Always keep 1 rewrite worker on the ad controller: it shares the same Service Worker
				// with browsing tabs, so rewriteWorkers: 0 dumps megabytes of Prebid/GPT/RevIQ JS rewriting
				// and obfuscateCSS() onto the SW's single main thread and stalls every browsing tab.
				rewriteWorkers: 1,
				serviceWorkers: false,
				membrane: false,
				transport: {
					module: TRANSPORT_MODULE,
					options: [{ wisp: wispURL }],
					http3: { module: H3_MODULE },
					webTransport: true,
					transparentDomains: AD_TRANSPARENT_DOMAINS,
				},
				directory: STOMP_DIRECTORY,
				assets: STOMP_ASSETS,
				id,
				codec: "xor",
				cache: true,
				adblock: false,
				obfuscateDom: true,
				names: __STOMP_NAMES__,
				rules,
				hooks: {
					init: {
						pre: { source: AD_BRIDGE_PRE_HOOK },
					},
				},
				onOpen: url => {
					void openAdUrl(url);
				},
			});

			await waitForController(controller);
			useAdStompStore.setState({ status: "ready", controller, frameId: id, clientIp: config.ip, adHost: config.adHost || CANONICAL_AD_HOST });
			return controller;
		} catch (error) {
			adBootPromise = undefined;
			const message = error instanceof Error ? error.message : String(error);
			useAdStompStore.setState({ status: "failed", error: message });
			throw error;
		}
	})();
	return adBootPromise;
}

export function getAdRequestLog(): readonly RequestEvent[] {
	return adRequestLog;
}

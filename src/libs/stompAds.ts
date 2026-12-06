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

/** Public DNS hostname for the current site, falling back to fracit.al on localhost/IPs. */
export function resolveAdHost(): string {
	if (typeof window === "undefined") return "fracit.al";
	const raw = window.location.hostname.toLowerCase().replace(/\.$/, "");
	const host = raw.startsWith("www.") ? raw.slice(4) : raw;
	if (!host || host.length > 253) return "fracit.al";
	const labels = host.split(".");
	if (labels.length < 2) return "fracit.al";
	if (!labels.every(l => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) return "fracit.al";
	if (/^\d+$/.test(labels[labels.length - 1])) return "fracit.al";
	return host;
}

export interface AdFrameUrlOptions {
	slot?: string;
	slots?: readonly string[];
	maxWidth?: number;
	tag?: string;
}

/** Target URL the STomp ad frame navigates to. */
export function buildAdFrameUrl(options?: AdFrameUrlOptions | string): string {
	const host = useAdStompStore.getState().adHost || resolveAdHost();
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
	mode: "direct",
	status: "idle",
	controller: null,
	frameId: null,
	clientIp: null,
	adHost: null,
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
// Give 2-4 core Chromebooks extra headroom for direct js.rev.iq to boot before falling back to STomp.
// Blocked networks still fail over immediately (0 ms) via the script error / __frRevFailed listener.
const IS_LOW_SPEC = typeof navigator !== "undefined" && ((navigator.hardwareConcurrency || 8) <= 4 || ((navigator as Navigator & { deviceMemory?: number }).deviceMemory || 8) <= 4);
const IS_FIREFOX = typeof navigator !== "undefined" && /firefox/i.test(navigator.userAgent);
const DIRECT_PROBE_MS = IS_LOW_SPEC ? 3500 : 1500;

/**
 * Direct-first ad transport probe: lets residential/unblocked clients load
 * RevIQ directly (no datacenter/WARP egress), including un-onboarded cloak
 * domains after unlock (via /api/v/cfg adHost), and automatically switches to
 * the STomp + obfuscateDom fallback only when direct js.rev.iq is blocked.
 */
export function startAdTransportProbe(): void {
	if (probeStarted || typeof window === "undefined") return;
	probeStarted = true;

	// Warm /api/v/cfg immediately so adHost + IP are ready with zero extra round-trip if fallback triggers.
	const configPromise = fetchAdConfig();

	const directLoaded = () => {
		const w = window as Window & { pbjs?: { installedModules?: unknown[] }; googletag?: { pubadsReady?: boolean } };
		return Boolean(w.pbjs?.installedModules?.length || w.googletag?.pubadsReady);
	};

	let fallbackTried = false;
	const tryDirectAdHostOrStomp = () => {
		if (directLoaded()) return;
		if (fallbackTried) {
			switchAdsToStomp();
			return;
		}
		fallbackTried = true;
		// On fracit.al itself, adHost is already canonical: start STomp immediately so
		// import(CONTROLLER_MODULE) and /api/v/cfg run in parallel instead of serially.
		const currentHost = resolveAdHost();
		if (currentHost === "fracit.al") {
			switchAdsToStomp();
			return;
		}
		void configPromise.then(config => {
			if (directLoaded()) return;
			const altHost = config.adHost;
			// On un-onboarded cloak domains (e.g. coopsa.org where js.rev.iq/coopsa.org 404s),
			// try loading the onboarded adHost (fracit.al) directly after unlock before falling back to STomp.
			if (altHost && altHost !== currentHost) {
				const s = document.createElement("script");
				s.src = `https://js.rev.iq/${altHost}`;
				s.async = true;
				s.addEventListener("error", () => switchAdsToStomp(), { once: true });
				document.head.appendChild(s);
				window.setTimeout(() => {
					if (!directLoaded()) switchAdsToStomp();
				}, DIRECT_PROBE_MS);
				return;
			}
			switchAdsToStomp();
		});
	};

	const revTag = document.querySelector<HTMLScriptElement>('script[src*="js.rev.iq/"]');
	const earlyFailed = Boolean((window as Window & { __frRevFailed?: boolean }).__frRevFailed);
	if (!revTag || earlyFailed) {
		tryDirectAdHostOrStomp();
		return;
	}
	revTag.addEventListener("error", () => tryDirectAdHostOrStomp(), { once: true });

	// If /api/v/cfg already knows this cloak host isn't onboarded on RevIQ, don't sit idle waiting for the timeout.
	void configPromise.then(config => {
		if (!directLoaded() && config.adHost && config.adHost !== resolveAdHost()) {
			tryDirectAdHostOrStomp();
		}
	});

	// Start the probe timer right away (do not wait for window.load, which stalls on slow subresources).
	window.setTimeout(() => {
		if (!directLoaded()) tryDirectAdHostOrStomp();
	}, DIRECT_PROBE_MS);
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
				// Offload JS rewriting of js.rev.iq / pubads_impl / Prebid to 1 worker on capable Chromium devices;
				// keep 0 on Firefox (avoids extra 4 GiB SpiderMonkey WASM guard regions) and low-spec machines.
				rewriteWorkers: IS_LOW_SPEC || IS_FIREFOX ? 0 : 1,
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
			useAdStompStore.setState({ status: "ready", controller, frameId: id, clientIp: config.ip, adHost: config.adHost });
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

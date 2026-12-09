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
import type { ProxyTransport } from "@mercuryworkshop/proxy-transports";
import type { HelperNames, RequestEvent, RequestRule, StompController } from "@sysce/stomp";
import type { DirectErrorEvent, DirectFrame, DirectFrameInitContext, DirectLoader, DirectRequestInfo } from "@sysce/stomp/direct";
import { create } from "zustand";
import { useTabsStore } from "../store";
import { wispURL } from "../types";
import { extractAdDestination } from "./adSwapMatch";
import { cryptoFetch } from "./api-crypto-fetch";
import { IS_FIREFOX, IS_LOW_SPEC } from "./device";
import { CORE_WASM_URL, DIRECT_MODULE, ensureStompRegistration, H3_MODULE, hostOf, resetStompRegistration, STOMP_ASSETS, STOMP_DIRECTORY, TRANSPORT_MODULE, useStompStore } from "./stompEngine";

declare const __STOMP_NAMES__: HelperNames;

/** Neutral path served by backend.ts for the proxied corner ad frame. */
export const AD_FRAME_PATH = "/_/v";

interface AdConfig {
	rewarded: string | null;
	ip: string | null;
	adHost: string | null;
	frameOrigin: string | null;
	proxyFallback: boolean;
}

let adConfigPromise: Promise<AdConfig> | null = null;
export function fetchAdConfig(): Promise<AdConfig> {
	adConfigPromise ??= cryptoFetch("/api/v/cfg")
		.then(res => {
			if (!res.ok) throw new Error(`ad config ${res.status}`);
			return res.json();
		})
		.then((data: { rewarded?: unknown; ip?: unknown; adHost?: unknown; frameOrigin?: unknown; proxyFallback?: unknown } | null) => ({
			rewarded: typeof data?.rewarded === "string" && data.rewarded ? data.rewarded : null,
			ip: typeof data?.ip === "string" && data.ip ? data.ip : null,
			adHost: typeof data?.adHost === "string" && data.adHost ? data.adHost : null,
			frameOrigin: typeof data?.frameOrigin === "string" && /^https?:\/\/[^/\s]+$/i.test(data.frameOrigin) ? data.frameOrigin : null,
			proxyFallback: data?.proxyFallback !== false,
		}))
		.catch(() => {
			adConfigPromise = null;
			return { rewarded: null, ip: null, adHost: null, frameOrigin: null, proxyFallback: true };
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
export type AdTransportMode = "direct" | "blocked" | "stomp";
export type AdFrameOriginState = "pending" | "ready" | "none";

interface AdStompState {
	mode: AdTransportMode;
	status: AdStompStatus;
	directLoader: DirectLoader | null;
	controller: StompController | null;
	frameId: string | null;
	clientIp: string | null;
	adHost: string | null;
	/** Verified cross-origin OOPIF origin for isolated direct display ad frames (never equal to window.location.origin). */
	frameOrigin: string | null;
	frameOriginState: AdFrameOriginState;
	error: string | null;
}

export const useAdStompStore = create<AdStompState>()(() => ({
	// On fracit.al itself, direct mode already runs on fracit.al (with DirectLoader fallback if blocked).
	// On any other domain (cloak domains, alt hosts), start directly in proxied mode so every ad
	// placement runs inside https://fracit.al/_/v instead of the current hostname.
	mode: isOnCanonicalAdHost() ? "direct" : "stomp",
	status: "idle",
	directLoader: null,
	controller: null,
	frameId: null,
	clientIp: null,
	adHost: CANONICAL_AD_HOST,
	frameOrigin: null,
	frameOriginState: "pending",
	error: null,
}));

let lastOpenedAd: { url: string; at: number } | null = null;

/**
 * Opens a clicked ad landing URL in a new Fracital tab (unwrapping any
 * embedded click-tracker destination like `adurl=` so the browsing tab loads
 * the advertiser page directly instead of hitting a blocked tracker).
 */
export async function openAdUrl(url: string): Promise<void> {
	const controller = useAdStompStore.getState().controller;
	const unrouted = ((controller?.unroute ? await controller.unroute(url).catch(() => null) : null) || url).trim();
	if (!/^https?:\/\//i.test(unrouted)) return;
	try {
		if (new URL(unrouted).pathname === AD_FRAME_PATH) return;
	} catch {
		return;
	}
	const target = extractAdDestination(unrouted) || unrouted;
	const now = Date.now();
	if (lastOpenedAd && lastOpenedAd.url === target && now - lastOpenedAd.at < 1500) return;
	lastOpenedAd = { url: target, at: now };
	useTabsStore.getState().newTab({ id: createId(), url: target, displayUrl: target, title: hostOf(target), icon: null, current: true });
}

if (typeof window !== "undefined") {
	window.addEventListener("message", event => {
		const data = event.data as { __frAd?: boolean; frameId?: string; state?: string; url?: string } | null;
		if (!data || data.__frAd !== true || data.state !== "open" || typeof data.url !== "string") return;
		const { frameId, frameOrigin } = useAdStompStore.getState();
		if (frameId && data.frameId && data.frameId !== frameId) return;
		if (!data.frameId && event.origin !== window.location.origin && (!frameOrigin || event.origin !== frameOrigin)) return;
		void openAdUrl(data.url);
	});
}

/**
 * Handles external adblocker / network filter detection:
 * - Default (`AD_PROXY_FALLBACK !== "0"`): switches to `"stomp"` and boots the dedicated
 *   X-Real-IP / 0xE5 STomp ad controller (isolated in `sitePool` OOPIF Process B when `frameOrigin`
 *   is available!), falling back to zero-RAM first-party cards only if STomp ad boot fails.
 * - Opt-out (`AD_PROXY_FALLBACK=0`): skips STomp deep-proxying and shows first-party cards immediately.
 */
export function switchAdsToStomp(): void {
	const current = useAdStompStore.getState().mode;
	if (current === "blocked") return;
	if (current !== "stomp") useAdStompStore.setState({ mode: "stomp" });
	void fetchAdConfig().then(config => {
		if (!config.proxyFallback) {
			useAdStompStore.setState({ mode: "blocked" });
			return;
		}
		// Prefer the zero-SW DirectLoader (@sysce/stomp/direct); fall back to SW StompController only if it fails.
		void bootDirectAds()
			.catch(() => bootAdStomp())
			.catch(() => {
				useAdStompStore.setState({ mode: "blocked" });
			});
	});
}

let probeStarted = false;
let probeScheduled = false;
let frameOriginPromise: Promise<string | null> | null = null;
// Give direct js.rev.iq + gpt.js enough headroom on cold loads before falling back to STomp so unblocked
// browsers don't falsely spin up a second STomp controller + double-proxied ad frames.
// Blocked networks/ETP/uBlock still fail over in 0 ms via isShimmedGpt() / error listeners.
const DIRECT_PROBE_MS = IS_LOW_SPEC ? 6000 : 5000;

/**
 * Schedules startAdTransportProbe() once initial app boot (React + Filer + settings)
 * has settled so ad transport / STomp ad boot never freezes first-second interactivity.
 */
export function scheduleAdTransportProbe(): void {
	if (probeStarted || probeScheduled || typeof window === "undefined") return;
	probeScheduled = true;
	const waitBoot = window.appReady ? Promise.race([window.appReady.catch(() => undefined), new Promise<void>(resolve => window.setTimeout(resolve, 2500))]) : Promise.resolve();
	void waitBoot.then(() => {
		const delay = IS_FIREFOX || IS_LOW_SPEC ? 1400 : 700;
		window.setTimeout(() => {
			const win = window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number };
			if (typeof win.requestIdleCallback === "function" && !IS_FIREFOX) {
				win.requestIdleCallback(() => startAdTransportProbe(), { timeout: 1500 });
			} else {
				startAdTransportProbe();
			}
		}, delay);
	});
}

/** Resolves to the verified cross-origin OOPIF ad-frame origin (never same-origin), or null if unavailable. */
export function waitForAdFrameOrigin(): Promise<string | null> {
	startAdTransportProbe();
	return frameOriginPromise ?? Promise.resolve(useAdStompStore.getState().frameOrigin);
}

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

	// Warm /api/v/cfg immediately so adHost + IP are ready with zero extra round-trip if fallback triggers,
	// and verify any configured cross-origin OOPIF host (`frameOrigin`) so display ads run in a separate OS process.
	const configPromise = fetchAdConfig();
	frameOriginPromise = configPromise.then(async config => {
		const candidate = config.frameOrigin;
		if (!candidate || candidate === window.location.origin) {
			useAdStompStore.setState({ frameOrigin: null, frameOriginState: "none" });
			return null;
		}
		const ac = new AbortController();
		const timer = window.setTimeout(() => ac.abort(), 1500);
		try {
			const res = await fetch(`${candidate}${AD_FRAME_PATH}`, { method: "HEAD", mode: "cors", cache: "no-store", signal: ac.signal });
			if (res.ok && res.headers.get("x-v-frame") === "1") {
				useAdStompStore.setState({ frameOrigin: candidate, frameOriginState: "ready" });
				return candidate;
			}
		} catch {
			// Alternate origin unreachable (e.g. wildcard DNS not configured yet or loopback bound to single interface).
		} finally {
			window.clearTimeout(timer);
		}
		useAdStompStore.setState({ frameOrigin: null, frameOriginState: "none" });
		return null;
	});

	if (!isOnCanonicalAdHost()) {
		// Wait past first paint and idle before booting the second STomp ad controller so
		// React + Filer + estrogen VM stay responsive on initial open (especially on
		// Firefox where the SW shares the Isolated Web Content process).
		window.setTimeout(
			() => {
				const win = window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number };
				if (typeof win.requestIdleCallback === "function" && !IS_FIREFOX) {
					win.requestIdleCallback(() => switchAdsToStomp(), { timeout: 1500 });
				} else {
					switchAdsToStomp();
				}
			},
			IS_FIREFOX || IS_LOW_SPEC ? 1200 : 400,
		);
		return;
	}

	// Detects browser/adblock GPT surrogates (Firefox SmartBlock `google-publisher-tags.js` shim
	// from Betterfox / Strict ETP, uBlock Origin's `googletagservices_gpt.js`, etc.) which set
	// `pubadsReady = true` with no-op `noopthisfn` stubs and an empty `getVersion()`, tricking a
	// naive `pubadsReady` check into staying in direct mode with zero ads ever rendering.
	const isShimmedGpt = (): boolean => {
		const gt = (
			window as unknown as {
				googletag?: {
					pubadsReady?: boolean;
					getVersion?: () => string;
					pubads?: () => Record<string, unknown> | null;
					enableServices?: () => void;
				};
			}
		).googletag;
		if (!gt) return false;
		try {
			const pubads = typeof gt.pubads === "function" ? gt.pubads() : null;
			for (const fn of [pubads?.clearCategoryExclusions, pubads?.setTargeting, gt.enableServices]) {
				if (typeof fn !== "function") continue;
				if (/^noop/i.test(fn.name)) return true;
				const src = Function.prototype.toString.call(fn).replace(/\s+/g, "");
				if (/^function[^{]*\{(?:returnthis;?)?\}$/.test(src) || /^\([^)]*\)=>(?:\{\}|this)$/.test(src)) return true;
			}
			if (gt.pubadsReady && (typeof gt.getVersion !== "function" || !String(gt.getVersion() || "").trim())) return true;
		} catch {
			return false;
		}
		return false;
	};

	// Require real GPT (`pubadsReady` + non-empty `getVersion()` + not a no-op SmartBlock/uBO shim).
	const directLoaded = () => {
		const gt = (window as unknown as { googletag?: { pubadsReady?: boolean; getVersion?: () => string } }).googletag;
		if (!gt?.pubadsReady || isShimmedGpt()) return false;
		return typeof gt.getVersion === "function" && String(gt.getVersion() || "").trim().length > 0;
	};

	// Check as soon as GPT runs its command queue: Firefox's SmartBlock shim drains `googletag.cmd`
	// immediately with `noopthisfn` stubs, letting us switch to STomp in 0 ms without waiting for timeout.
	const gtQueue = (window as Window & { googletag?: { cmd?: Array<() => void> } }).googletag;
	gtQueue?.cmd?.push(() => {
		if (isShimmedGpt()) switchAdsToStomp();
	});
	if (isShimmedGpt()) {
		switchAdsToStomp();
		return;
	}

	// If GPT itself fails to load (e.g. Firefox Enhanced Tracking Protection blocking doubleclick.net),
	// switch directly to STomp fallback immediately.
	const onScriptError = (e: Event) => {
		const target = e.target as HTMLScriptElement | null;
		if (target?.tagName === "SCRIPT" && target.src && /doubleclick\.net\/tag\/js\/gpt\.js/i.test(target.src)) {
			if (!directLoaded()) switchAdsToStomp();
		}
	};
	window.addEventListener("error", onScriptError, true);

	const fallbackToStomp = () => {
		if (!directLoaded()) switchAdsToStomp();
	};

	const revTag = document.querySelector<HTMLScriptElement>('script[src*="js.rev.iq/"]');
	const earlyGptFailed = Boolean((window as Window & { __frGptFailed?: boolean }).__frGptFailed);
	if (earlyGptFailed && !directLoaded()) {
		switchAdsToStomp();
		return;
	}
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

const directRequestLog: DirectRequestInfo[] = [];
const directErrorLog: DirectErrorEvent[] = [];
let activeRewardedDirectFrame: DirectFrame | null = null;

/** Sends a rewarded-ad lifecycle command directly to the mounted DirectFrame, if active. */
export function sendRewardedFrameCommand(cmd: "show-rewarded" | "refresh-rewarded"): boolean {
	if (!activeRewardedDirectFrame) return false;
	try {
		activeRewardedDirectFrame.postMessage({ __frAdCmd: cmd });
		return true;
	} catch {
		return false;
	}
}

/** Shared SDK URLs pre-warmed into DirectLoader's rewritten-JS cache on boot. */
const DIRECT_AD_PREFETCH_URLS = ["https://js.rev.iq/fracit.al", "https://securepubads.g.doubleclick.net/tag/js/gpt.js"];

function installDirectAdFrameHooks(win: Window, ctx: DirectFrameInitContext): void {
	const w = win as unknown as {
		__frAdBridge?: (detail: Record<string, unknown>) => void;
		__frDirectClickBound?: boolean;
		googletag?: {
			cmd?: Array<() => void>;
			pubads?: () => {
				addEventListener?: (type: string, fn: (e: Record<string, unknown>) => void) => unknown;
				refresh?: (slots?: unknown[]) => void;
			} | null;
			destroySlots?: (slots?: unknown[]) => unknown;
		};
	};

	if (!w.__frDirectClickBound) {
		w.__frDirectClickBound = true;
		win.addEventListener(
			"click",
			e => {
				if (!e || !e.isTrusted) return;
				const target = e.target as Element | null;
				const el = target && typeof target.closest === "function" ? target.closest("a[href]") : null;
				if (!el) return;
				const raw = el.getAttribute("href") || "";
				if (!raw || raw.startsWith("#") || /^javascript:/i.test(raw)) return;
				const href = (el as HTMLAnchorElement).href || raw;
				if (!/^https?:/i.test(href)) return;
				e.preventDefault();
				e.stopImmediatePropagation();
				void openAdUrl(href);
			},
			true,
		);
	}

	if (!ctx.isTop || !/[?&]t=rewarded(?:&|$)/.test(ctx.url)) return;

	let anchorTries = 0;
	const ensureAnchor = () => {
		try {
			const doc = win.document;
			if (!doc?.body) {
				if (++anchorTries < 60) win.setTimeout(ensureAnchor, 50);
				return;
			}
			if (doc.querySelector("[data-av-rewarded='true']")) return;
			const btn = doc.createElement("button");
			btn.setAttribute("data-av-rewarded", "true");
			btn.setAttribute("aria-hidden", "true");
			btn.tabIndex = -1;
			btn.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none";
			doc.body.appendChild(btn);
		} catch {
			// ignore
		}
	};
	ensureAnchor();
	win.document?.addEventListener("DOMContentLoaded", ensureAnchor, { once: true });
	win.addEventListener("load", ensureAnchor, { once: true });

	const g = (w.googletag = w.googletag || {});
	g.cmd = g.cmd || [];
	g.cmd.push(() => {
		ensureAnchor();
		const gt = w.googletag;
		const p = gt && typeof gt.pubads === "function" ? gt.pubads() : null;
		if (!p || !gt) return;
		const origOn = p.addEventListener;
		const origDestroy = gt.destroySlots;
		let heldSlot: unknown = null;
		let heldEntry: { show: () => boolean; adOnScreen: () => boolean; refresh: () => void } | null = null;
		let activeSlot: unknown = null;
		let visTimer = 0;
		let shownAt = 0;
		let earned = 0;
		const notifyHost = (detail: Record<string, unknown>) => {
			if (typeof w.__frAdBridge !== "function") return;
			w.__frAdBridge({ tag: "rewarded", ...detail });
		};
		const stopVisPoll = () => {
			if (visTimer) {
				win.clearInterval(visTimer);
				visTimer = 0;
			}
		};
		const startVisPoll = (entry: { adOnScreen: () => boolean }) => {
			stopVisPoll();
			visTimer = win.setInterval(() => {
				if (!activeSlot) {
					stopVisPoll();
					return;
				}
				notifyHost({ state: "rewarded-visible", visible: entry.adOnScreen() });
			}, 450);
		};
		win.addEventListener("message", ev => {
			const cmd = (ev?.data as { __frAdCmd?: string } | null)?.__frAdCmd;
			if (!cmd || !heldEntry) return;
			if (cmd === "show-rewarded") {
				try {
					const opened = heldEntry.show();
					if (opened === false) notifyHost({ state: "rewarded-closed", seconds: 0 });
					else startVisPoll(heldEntry);
				} catch {
					notifyHost({ state: "rewarded-closed", seconds: 0 });
				}
			} else if (cmd === "refresh-rewarded") {
				heldEntry.refresh();
			}
		});
		const hold = (e: Record<string, unknown>) => {
			if (!e || e.__frHeld || typeof e.makeRewardedVisible !== "function") return;
			e.__frHeld = true;
			const rawShow = e.makeRewardedVisible as () => unknown;
			e.makeRewardedVisible = () => true;
			heldSlot = e.slot;
			heldEntry = {
				show: () => {
					activeSlot = e.slot;
					shownAt = Date.now();
					earned = 0;
					return rawShow.call(e) !== false;
				},
				adOnScreen: () => {
					try {
						const doc = win.document;
						if (!doc) return false;
						const frames = doc.querySelectorAll("iframe");
						for (let i = 0; i < frames.length; i++) {
							const r = frames[i].getBoundingClientRect();
							if (r.width >= 200 && r.height >= 200) return true;
						}
					} catch {
						// ignore
					}
					return false;
				},
				refresh: () => {
					try {
						p.refresh?.([e.slot]);
					} catch {
						// ignore
					}
				},
			};
			notifyHost({ state: "rewarded-ready" });
		};
		if (typeof origDestroy === "function") {
			gt.destroySlots = (slots?: unknown[]) => {
				if (heldSlot && (!slots || slots.includes(heldSlot))) {
					heldSlot = null;
					heldEntry = null;
					activeSlot = null;
					stopVisPoll();
					notifyHost({ state: "rewarded-cleared" });
				}
				return origDestroy.call(gt, slots);
			};
		}
		if (typeof origOn === "function") {
			p.addEventListener = (type: string, fn: (e: Record<string, unknown>) => void) => {
				if (type === "rewardedSlotReady" && typeof fn === "function") {
					return origOn.call(p, type, ev => {
						hold(ev);
						return fn(ev);
					});
				}
				return origOn.call(p, type, fn);
			};
			origOn.call(p, "rewardedSlotReady", hold);
			origOn.call(p, "rewardedSlotGranted", ev => {
				if (activeSlot && ev?.slot === activeSlot) {
					earned = Math.max(1, Math.round((Date.now() - shownAt) / 1000));
					notifyHost({ state: "rewarded-granted", seconds: earned });
				}
			});
			origOn.call(p, "rewardedSlotClosed", ev => {
				if (activeSlot && ev?.slot === activeSlot) {
					stopVisPoll();
					activeSlot = null;
					notifyHost({ state: "rewarded-closed", seconds: earned });
				}
			});
		}
	});
}

type DirectModule = typeof import("@sysce/stomp/direct");
type TransportCtor = new (opts: Record<string, unknown>) => ProxyTransport;

let directBootPromise: Promise<DirectLoader> | undefined;

/**
 * Boots the zero-SW DirectLoader (`@sysce/stomp/direct`) for ad slots once (idempotent).
 * Reuses a booted browsing StompController's compiled `core.wasm` when available,
 * otherwise compiles `/vendor/rt/rx.<stamp>.wasm` directly, and pre-warms RevIQ + GPT
 * into the shared rewritten-JS cache.
 */
export function bootDirectAds(): Promise<DirectLoader> {
	directBootPromise ??= (async () => {
		useAdStompStore.setState({ status: "booting", error: null });
		try {
			if (!wispURL) throw new Error("No relay URL");

			const browsingCtrl = useStompStore.getState().controller as (StompController & { getWasmModule?: () => Promise<WebAssembly.Module | undefined> }) | null;
			const [{ createDirectLoader }, transportMod, config, sharedWasm] = await Promise.all([
				import(/* @vite-ignore */ DIRECT_MODULE) as Promise<DirectModule>,
				import(/* @vite-ignore */ TRANSPORT_MODULE) as Promise<{ default: TransportCtor }>,
				fetchAdConfig(),
				browsingCtrl && typeof browsingCtrl.getWasmModule === "function" ? browsingCtrl.getWasmModule().catch(() => undefined) : Promise.resolve(undefined),
			]);

			const EpoxyTransport = transportMod.default;
			const transport = new EpoxyTransport({ wisp: wispURL });
			const id = `d-${createId().slice(0, 12)}`;

			const loader = await createDirectLoader({
				transport,
				wasm: sharedWasm ?? CORE_WASM_URL,
				obfuscateDom: true,
				apiName: __STOMP_NAMES__.access,
				frameBridge: "__frAdBridge",
				defaultHeaders: config.ip ? { "X-Real-IP": config.ip } : undefined,
				onFrameMessage: (data, frame) => {
					if (!data || typeof data !== "object") return;
					const msg = data as Record<string, unknown>;
					if (msg.tag === "rewarded" && msg.state === "rewarded-ready") {
						activeRewardedDirectFrame = frame;
					} else if (msg.tag === "rewarded" && msg.state === "rewarded-cleared" && activeRewardedDirectFrame === frame) {
						activeRewardedDirectFrame = null;
					}
					window.postMessage({ ...msg, __frAd: true, frameId: id }, "*");
				},
				onOpen: url => {
					void openAdUrl(url);
				},
				onNavigate: url => {
					try {
						if (new URL(url).pathname === AD_FRAME_PATH) return true;
					} catch {
						return false;
					}
					void openAdUrl(url);
					return false;
				},
				onFrameInit: installDirectAdFrameHooks,
				onRequest: info => {
					directRequestLog.push(info);
					if (directRequestLog.length > AD_LOG_SIZE) directRequestLog.splice(0, directRequestLog.length - AD_LOG_SIZE);
				},
				onError: err => {
					directErrorLog.push(err);
					if (directErrorLog.length > 50) directErrorLog.splice(0, directErrorLog.length - 50);
				},
			});

			void loader.prefetch(DIRECT_AD_PREFETCH_URLS, "script").catch(() => undefined);

			useAdStompStore.setState({
				status: "ready",
				directLoader: loader,
				frameId: id,
				clientIp: config.ip,
				adHost: config.adHost || CANONICAL_AD_HOST,
			});
			return loader;
		} catch (error) {
			directBootPromise = undefined;
			const message = error instanceof Error ? error.message : String(error);
			useAdStompStore.setState({ status: "failed", error: message });
			throw error;
		}
	})();
	return directBootPromise;
}

/**
 * Mounts a canonical `https://fracit.al/_/v?...` ad URL into `iframe` via DirectLoader,
 * passing first-party `/_/v` HTML from the current origin so the initial Wisp HTML
 * round-trip is skipped completely.
 */
export async function mountDirectAdFrame(loader: DirectLoader, iframe: HTMLIFrameElement, targetUrl: string): Promise<DirectFrame> {
	let html: string | undefined;
	try {
		const parsed = new URL(targetUrl);
		if (parsed.pathname === AD_FRAME_PATH) {
			const res = await fetch(`${window.location.origin}${parsed.pathname}${parsed.search}`, {
				credentials: "same-origin",
				cache: "no-store",
			});
			if (res.ok) {
				const text = await res.text();
				if (text && text.includes("<html")) html = text;
			}
		}
	} catch {
		// Fall back to DirectLoader fetching the HTML over Wisp.
	}
	return loader.mount(iframe, targetUrl, html ? { html, preload: true } : { preload: true });
}

export function getDirectAdRequestLog(): readonly DirectRequestInfo[] {
	return directRequestLog;
}

export function getDirectAdErrorLog(): readonly DirectErrorEvent[] {
	return directErrorLog;
}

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

			const [{ StompController, registration }, config, { AD_BRIDGE_PRE_HOOK, buildAdBridgePostHook }, { AD_TRANSPARENT_DOMAINS }] = await Promise.all([ensureStompRegistration(), fetchAdConfig(), import("./stompAdHooks"), import("./ad-domains")]);

			const id = `v-${createId().slice(0, 12)}`;
			const rules = buildAdRequestRules(config.ip);
			// Keep sitePool off for the STomp ad controller: @sysce/stomp's sitePool agentOptions()
			// builder omits `obfuscateDom`, which leaves `data-ad`, `data-google-*`, `gpt_unit_*`,
			// and `google_ads_iframe_*` in plaintext in the real DOM where external adblockers
			// immediately hide them with cosmetic CSS filters. Direct (unblocked) ads still use the
			// cross-origin OOPIF (`frameOrigin`) in AdBanner and nativeAdSlots.
			const sitePool = false;

			const adFrameHome = new WeakMap<object, string>();
			const controller = new StompController({
				serviceworker: registration,
				// Always keep 1 rewrite worker on the ad controller: it shares the same Service Worker
				// with browsing tabs, so rewriteWorkers: 0 dumps megabytes of Prebid/GPT/RevIQ JS rewriting
				// and obfuscateCSS() onto the SW's single main thread and stalls every browsing tab.
				rewriteWorkers: 1,
				// Ad frames report via AD_BRIDGE_PRE_HOOK / onNavigate; disable STomp's 500ms frame poll loop.
				...({ pollInterval: 0 } as Record<string, unknown>),
				serviceWorkers: false,
				membrane: false,
				// Isolate proxied X-Real-IP / 0xE5 ad frames into a separate OS renderer process (OOPIF)
				// so Prebid + GPT + obfuscateDom never contend with Fracital + YouTube's main JS thread.
				sitePool,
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
				frameBridge: "__frAdBridge",
				onFrameMessage: data => {
					if (!data || typeof data !== "object") return;
					window.postMessage({ ...(data as Record<string, unknown>), __frAd: true, frameId: id }, "*");
				},
				names: __STOMP_NAMES__,
				rules,
				hooks: {
					init: {
						pre: { source: AD_BRIDGE_PRE_HOOK },
						post: { source: buildAdBridgePostHook(__STOMP_NAMES__.client) },
					},
				},
				onOpen: url => {
					void openAdUrl(url);
				},
				onRequest: logAdRequest,
				onNavigate: (info, frame) => {
					const rawUrl = info?.url || "";
					if (!/^https?:\/\//i.test(rawUrl)) return;
					try {
						if (new URL(rawUrl).pathname === AD_FRAME_PATH) {
							adFrameHome.set(frame, rawUrl);
							return;
						}
					} catch {
						return;
					}
					// If an ad click navigated the ad frame itself (e.g. target="_top" or top.location),
					// open the destination in a new Fracital tab and restore the ad frame.
					void openAdUrl(rawUrl);
					const home = adFrameHome.get(frame);
					if (home) void frame.go(home).catch(() => undefined);
					else void frame.back().catch(() => undefined);
				},
			});

			try {
				await controller.wait(15000);
			} catch (error) {
				resetStompRegistration();
				throw error;
			}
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

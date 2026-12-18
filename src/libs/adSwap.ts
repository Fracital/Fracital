import { isKnownPremium } from "../components/AdBanner";
import { adblock } from "../extensions/adblock";
import { extensionSettings } from "../extensions/state";
import { useSettingsStore } from "../store";
import { AD_SLOT_SELECTOR, classifySlotSize, hasAdToken, isAdIframeSrc, isHeavySpaHost, isNativePlacementHost, matchesIabSize, pickRevSlotName, type RevSlotKind } from "./adSwapMatch";
import { IS_LOW_SPEC } from "./device";
import { adFreeNow } from "./rewarded-ad";
import { AD_FRAME_PATH, bootDirectAds, buildAdFrameUrl, type DirectAdMount, mountDirectAdShadow, openAdUrl, useAdStompStore, waitForAdFrameOrigin } from "./stompAds";

/**
 * Automatic, stealth ad-slot replacement for proxied pages (Scramjet, STomp, UV).
 *
 * How it stays invisible to the proxied page:
 * - Never deletes, hides, or mutates the site's ad slot containers, so anti-adblock
 *   and viewability scripts still see intact DOM nodes with real dimensions.
 * - Mounts a single neutral overlay host with a *closed* ShadowRoot on <html> so the
 *   page cannot query or inspect our RevIQ iframes (`document.querySelectorAll("iframe")`
 *   never sees them).
 * - Syncs each overlay to the target slot's exact document coordinates (zero scroll lag),
 *   staying `opacity: 0` until our RevIQ creative actually renders (`playing`).
 * - Works in both direct mode (first-party `/_/v`) and adblocked STomp `0xE5` mode.
 */

const MAX_SWAPS_PER_PAGE = IS_LOW_SPEC ? 1 : 2;
const SCAN_DEBOUNCE_MS = 500;
const MAX_SCANS = 12;
const MAX_PASS3_CHECKS = 500;

/** Semantic content containers we never mistake for an ad slot. */
const SKIP_TAGS = new Set(["HTML", "BODY", "HEAD", "HEADER", "NAV", "MAIN", "ARTICLE", "FORM", "TABLE", "UL", "OL", "SCRIPT", "STYLE", "NOSCRIPT"]);

const attachedWindows = new WeakSet<Window>();

function isAdblockActiveForPage(pageUrl: string): boolean {
	try {
		const settings = extensionSettings(adblock);
		if (!settings.enabled) return false;
		if (settings.allow.length) {
			const host = new URL(pageUrl).hostname.toLowerCase();
			if (settings.allow.some(site => host === site || host.endsWith(`.${site}`))) return false;
		}
		return true;
	} catch {
		return false;
	}
}

function isAdFreeNow(pageUrl: string): boolean {
	if (isKnownPremium()) return true;
	if (isAdblockActiveForPage(pageUrl)) return true;
	if (adFreeNow()) return true;
	if (isNativePlacementHost(pageUrl)) return true;
	return false;
}

function isFixedOrSticky(win: Window, el: HTMLElement): boolean {
	let cur: HTMLElement | null = el;
	let depth = 0;
	while (cur && depth++ < 8) {
		try {
			const pos = win.getComputedStyle(cur).position;
			if (pos === "fixed" || pos === "sticky") return true;
		} catch {
			break;
		}
		cur = cur.parentElement;
	}
	return false;
}

function muteOriginalMedia(root: Element): void {
	try {
		const media = root.querySelectorAll<HTMLMediaElement>("video, audio");
		for (const m of media) {
			m.muted = true;
			m.volume = 0;
			m.pause();
		}
	} catch {
		// ignore cross-origin or detached errors
	}
}

interface SwappedSlot {
	target: HTMLElement;
	wrapper: HTMLDivElement;
	iframe: HTMLIFrameElement | null;
	directFrame: DirectAdMount | null;
	tag: string;
	filled: boolean;
	fixed: boolean;
	/** Declared width/height from `data-rs="WxH"` when the target was hidden by uBlock cosmetic rules. */
	declaredSize: readonly [number, number] | null;
	/** True when we overrode display/min-size on `target` upon RevIQ `"playing"`. */
	unhidTarget: boolean;
}

/**
 * Attaches the stealth ad-slot replacer to a proxied top-level tab window.
 * Idempotent per `Window` instance. Returns a cleanup function.
 */
export function attachAdSwap(win: Window | null | undefined, pageUrl: string, trustedTop = false): () => void {
	if (!win || typeof window === "undefined") return () => undefined;
	if (attachedWindows.has(win)) return () => undefined;
	if (isAdFreeNow(pageUrl)) return () => undefined;

	// Only attach to top-level proxied tab documents (not nested sub-iframes or our own app).
	// STomp virtualizes `win.parent` to `win`, so callers holding the tab's own iframe pass `trustedTop = true`.
	try {
		if (win === window || (!trustedTop && win.parent !== window)) return () => undefined;
	} catch {
		return () => undefined;
	}
	if (!pageUrl || !/^https?:\/\//i.test(pageUrl)) return () => undefined;
	try {
		const host = new URL(pageUrl).hostname.toLowerCase();
		const selfHost = window.location.hostname.toLowerCase();
		if (host === selfHost || host === "fracit.al" || host.endsWith(".fracit.al")) return () => undefined;
	} catch {
		return () => undefined;
	}

	attachedWindows.add(win);

	let destroyed = false;
	let hostEl: HTMLDivElement | null = null;
	let shadow: ShadowRoot | null = null;
	const swaps = new Map<HTMLElement, SwappedSlot>();
	const counts: Record<RevSlotKind, number> = { leaderboard: 0, skyscraper: 0, box: 0 };
	const checkedPass3 = new WeakSet<HTMLElement>();
	let scanTimer = 0;
	let loadTimer = 0;
	let idleHandle = 0;
	let scanCount = 0;
	let rafSync = 0;

	const ensureOverlay = (doc: Document): ShadowRoot | null => {
		if (shadow && hostEl?.isConnected) return shadow;
		const root = doc.documentElement;
		if (!root) return null;
		hostEl = doc.createElement("div");
		// Neutral, zero-size anchor at (0,0) with a closed ShadowRoot so the page cannot inspect its children.
		hostEl.style.cssText = "position:absolute;top:0;left:0;width:0;height:0;overflow:visible;pointer-events:none;z-index:2147483646;contain:layout style;";
		shadow = hostEl.attachShadow({ mode: "closed" });
		root.appendChild(hostEl);
		return shadow;
	};

	const syncPositions = (refreshFixed = false) => {
		rafSync = 0;
		if (destroyed || !swaps.size || document.hidden) return;
		const sx = win.scrollX || 0;
		const sy = win.scrollY || 0;

		// Read phase: gather all rects before mutating any wrapper styles to prevent layout thrashing.
		const updates: Array<{ target: HTMLElement; entry: SwappedSlot; rect: DOMRect | null }> = [];
		for (const [target, entry] of swaps) {
			if (!target.isConnected) {
				updates.push({ target, entry, rect: null });
				continue;
			}
			if (refreshFixed) entry.fixed = isFixedOrSticky(win, target);
			updates.push({ target, entry, rect: target.getBoundingClientRect() });
		}

		// Write phase: apply styles without triggering synchronous reflows.
		for (const { target, entry, rect } of updates) {
			if (!rect) {
				entry.wrapper.remove();
				swaps.delete(target);
				continue;
			}
			if (rect.width < 100 || rect.height < 40) {
				// While waiting for RevIQ fill on a uBlock-hidden slot, keep the invisible overlay iframe
				// at its declared size so GPT/Prebid can bid without reserving any blank space in page layout.
				if (!entry.filled && entry.declaredSize) {
					entry.wrapper.style.display = "block";
					entry.wrapper.style.position = "fixed";
					entry.wrapper.style.left = "0px";
					entry.wrapper.style.top = "0px";
					entry.wrapper.style.width = `${entry.declaredSize[0]}px`;
					entry.wrapper.style.height = `${entry.declaredSize[1]}px`;
				} else {
					entry.wrapper.style.display = "none";
				}
				continue;
			}
			const fixed = entry.fixed;
			entry.wrapper.style.display = "block";
			entry.wrapper.style.position = fixed ? "fixed" : "absolute";
			entry.wrapper.style.left = `${Math.round(fixed ? rect.left : rect.left + sx)}px`;
			entry.wrapper.style.top = `${Math.round(fixed ? rect.top : rect.top + sy)}px`;
			entry.wrapper.style.width = `${Math.round(rect.width)}px`;
			entry.wrapper.style.height = `${Math.round(rect.height)}px`;
		}
	};

	let pendingRefreshFixed = false;
	const scheduleSync = () => {
		if (destroyed || rafSync) return;
		rafSync = win.requestAnimationFrame(() => {
			const refresh = pendingRefreshFixed;
			pendingRefreshFixed = false;
			syncPositions(refresh);
		});
	};
	const scheduleResizeSync = () => {
		pendingRefreshFixed = true;
		scheduleSync();
	};

	const isAlreadyCovered = (el: HTMLElement): boolean => {
		for (const existing of swaps.keys()) {
			if (existing === el || existing.contains(el) || el.contains(existing)) return true;
		}
		return false;
	};

	const parseDeclaredSize = (el: HTMLElement): readonly [number, number] | null => {
		const raw = el.getAttribute("data-rs");
		if (!raw) return null;
		const m = /^(\d+)x(\d+)$/.exec(raw);
		if (!m) return null;
		const w = Number(m[1]);
		const h = Number(m[2]);
		return w >= 100 && h >= 40 ? [w, h] : null;
	};

	const revealTarget = (entry: SwappedSlot) => {
		if (!entry.declaredSize || entry.unhidTarget) return;
		const [dw, dh] = entry.declaredSize;
		try {
			const cs = win.getComputedStyle(entry.target);
			if (cs.display === "none") entry.target.style.setProperty("display", "block", "important");
			entry.target.style.setProperty("visibility", "visible", "important");
			const r = entry.target.getBoundingClientRect();
			if (r.width < 100) entry.target.style.setProperty("min-width", `${dw}px`, "important");
			if (r.height < 40) entry.target.style.setProperty("min-height", `${dh}px`, "important");
			entry.unhidTarget = true;
		} catch {
			// ignore
		}
	};

	const restoreTarget = (entry: SwappedSlot) => {
		if (!entry.unhidTarget) return;
		entry.unhidTarget = false;
		try {
			entry.target.style.removeProperty("display");
			entry.target.style.removeProperty("visibility");
			entry.target.style.removeProperty("min-width");
			entry.target.style.removeProperty("min-height");
		} catch {
			// ignore
		}
	};

	const pageMaxSwaps = isHeavySpaHost(pageUrl) ? 1 : MAX_SWAPS_PER_PAGE;
	const mountSwap = (doc: Document, target: HTMLElement, kind: RevSlotKind, width: number, declaredSize: readonly [number, number] | null) => {
		if (swaps.size >= pageMaxSwaps || isAlreadyCovered(target)) return;
		const sh = ensureOverlay(doc);
		if (!sh) return;

		const revSlot = pickRevSlotName(kind, counts[kind]++);
		const tag = `sw-${Math.random().toString(36).slice(2, 10)}`;
		const wrapper = doc.createElement("div");
		wrapper.style.cssText = "position:absolute;overflow:hidden;opacity:0;pointer-events:none;transition:opacity 180ms ease;background:#141418;";
		sh.appendChild(wrapper);

		const mw = Math.round(width);
		const adState = useAdStompStore.getState();
		if (adState.mode === "blocked") {
			wrapper.remove();
			return;
		}

		if (adState.mode === "stomp") {
			const shadowHost = doc.createElement("div");
			shadowHost.style.cssText = "width:100%;height:100%;display:block;overflow:hidden;color-scheme:dark;background:transparent;";
			wrapper.appendChild(shadowHost);
			const entry: SwappedSlot = { target, wrapper, iframe: null, directFrame: null, tag, filled: false, fixed: isFixedOrSticky(win, target), declaredSize, unhidTarget: false };
			swaps.set(target, entry);
			scheduleSync();

			const adUrl = buildAdFrameUrl({ slot: revSlot, maxWidth: mw, tag });
			const loaderPromise = adState.directLoader ? Promise.resolve(adState.directLoader) : bootDirectAds();
			void loaderPromise
				.then(loader => {
					if (destroyed || !wrapper.isConnected) return null;
					return mountDirectAdShadow(loader, shadowHost as unknown as Parameters<typeof mountDirectAdShadow>[1], adUrl);
				})
				.then(df => {
					if (!df) return;
					if (destroyed || !wrapper.isConnected) {
						df.destroy();
						return;
					}
					entry.directFrame = df;
				})
				.catch(() => {
					wrapper.remove();
					swaps.delete(target);
				});
			return;
		}

		const iframe = window.document.createElement("iframe");
		iframe.style.cssText = "width:100%;height:100%;border:0;display:block;color-scheme:dark;background:transparent;";
		iframe.setAttribute("scrolling", "no");
		wrapper.appendChild(iframe);

		// Appending into `doc` adopts `iframe` into Scramjet's shimmed realm; pin `src` and
		// `setAttribute` to Fracital's native host descriptors so neither direct /_/v nor
		// STomp's /vendor/rt/v-* gets rewritten through /~/sj/.
		const nativeSrc = Object.getOwnPropertyDescriptor(window.HTMLIFrameElement.prototype, "src");
		if (nativeSrc) Object.defineProperty(iframe, "src", { ...nativeSrc, configurable: true });
		const nativeSetAttr = window.Element.prototype.setAttribute;
		Object.defineProperty(iframe, "setAttribute", {
			value: (name: string, val: string) => nativeSetAttr.call(iframe, name, val),
			configurable: true,
		});

		const params = new URLSearchParams({ slot: revSlot, mw: String(mw), t: tag });
		void waitForAdFrameOrigin().then(frameOrigin => {
			const state = useAdStompStore.getState();
			if (destroyed || !wrapper.isConnected || state.mode !== "direct" || !frameOrigin || frameOrigin === window.location.origin) {
				wrapper.remove();
				swaps.delete(target);
				return;
			}
			iframe.src = `${frameOrigin}${AD_FRAME_PATH}?${params.toString()}`;
		});

		swaps.set(target, { target, wrapper, iframe, directFrame: null, tag, filled: false, fixed: isFixedOrSticky(win, target), declaredSize, unhidTarget: false });
		scheduleSync();
	};

	const scan = (fromShim = false) => {
		scanTimer = 0;
		idleHandle = 0;
		if (destroyed || swaps.size >= MAX_SWAPS_PER_PAGE || isAdFreeNow(pageUrl)) {
			mo?.disconnect();
			return;
		}
		if (document.hidden) return;
		if (!fromShim) {
			if (scanCount >= MAX_SCANS) {
				mo?.disconnect();
				return;
			}
			scanCount++;
		}
		let doc: Document;
		try {
			doc = win.document;
			if (!doc?.body) return;
		} catch {
			return;
		}

		// Pass 1: high-confidence ad framework slots.
		const candidates: HTMLElement[] = [];
		try {
			for (const el of doc.querySelectorAll<HTMLElement>(AD_SLOT_SELECTOR)) {
				candidates.push(el);
			}
		} catch {
			// ignore selector errors
		}

		// Pass 2: iframes pointing at known ad networks.
		for (const frame of doc.querySelectorAll<HTMLIFrameElement>("iframe[src]")) {
			const src = frame.getAttribute("src") || "";
			if (isAdIframeSrc(src)) {
				const parent = frame.parentElement;
				candidates.push(parent && !SKIP_TAGS.has(parent.tagName) ? parent : frame);
			}
		}

		// Pass 3: exact IAB-sized elements carrying an ad token in id/class.
		// Track non-matching nodes in checkedPass3 and cap per-scan work so complex SPAs never freeze.
		if (candidates.length < MAX_SWAPS_PER_PAGE) {
			let inspected = 0;
			for (const el of doc.querySelectorAll<HTMLElement>("div[id], div[class], aside[id], aside[class], section[id], section[class]")) {
				if (checkedPass3.has(el)) continue;
				if (++inspected > MAX_PASS3_CHECKS) break;
				if (SKIP_TAGS.has(el.tagName)) {
					checkedPass3.add(el);
					continue;
				}
				const id = el.id || "";
				const cls = typeof el.className === "string" ? el.className : "";
				if (!hasAdToken(id, cls)) {
					checkedPass3.add(el);
					continue;
				}
				const r = el.getBoundingClientRect();
				if (matchesIabSize(r.width, r.height)) candidates.push(el);
			}
		}

		for (const el of candidates) {
			if (swaps.size >= MAX_SWAPS_PER_PAGE) break;
			if (!el.isConnected || SKIP_TAGS.has(el.tagName) || isAlreadyCovered(el)) continue;
			const declared = parseDeclaredSize(el);
			const rect = el.getBoundingClientRect();
			const w = rect.width >= 100 ? rect.width : (declared?.[0] ?? 0);
			const h = rect.height >= 40 ? rect.height : (declared?.[1] ?? 0);
			const kind = classifySlotSize(w, h);
			if (!kind) continue;
			if (!declared) {
				try {
					const cs = win.getComputedStyle(el);
					if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) continue;
				} catch {
					continue;
				}
			}
			mountSwap(doc, el, kind, w, declared);
		}
		if (swaps.size) scheduleSync();
	};

	const scheduleScan = () => {
		if (destroyed || scanTimer || idleHandle || swaps.size >= MAX_SWAPS_PER_PAGE) return;
		scanTimer = window.setTimeout(() => {
			scanTimer = 0;
			if (destroyed) return;
			const ric = (window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback;
			if (ric) idleHandle = ric(() => scan(false), { timeout: 1000 });
			else scan(false);
		}, SCAN_DEBOUNCE_MS);
	};
	const scheduleShimScan = () => {
		if (destroyed || swaps.size >= MAX_SWAPS_PER_PAGE) return;
		window.clearTimeout(scanTimer);
		window.clearTimeout(loadTimer);
		loadTimer = 0;
		if (idleHandle) {
			(window as Window & { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback?.(idleHandle);
			idleHandle = 0;
		}
		scanTimer = window.setTimeout(() => scan(true), 120);
	};

	// Listen for our RevIQ frames announcing "playing" or "open" (both direct postMessage and STomp __frAdBridge).
	const onMessage = (event: MessageEvent) => {
		const data = event.data as { __frAd?: boolean; tag?: string; state?: string; url?: string } | null;
		if (!data || data.__frAd !== true || !data.tag) return;
		for (const entry of swaps.values()) {
			if (entry.tag !== data.tag) continue;
			if (data.state === "open" && typeof data.url === "string") {
				void openAdUrl(data.url);
			} else if (data.state === "playing") {
				entry.filled = true;
				revealTarget(entry);
				entry.wrapper.style.opacity = "1";
				entry.wrapper.style.pointerEvents = "auto";
				muteOriginalMedia(entry.target);
				scheduleSync();
			} else if (data.state === "empty" || data.state === "error") {
				entry.filled = false;
				restoreTarget(entry);
				entry.wrapper.style.opacity = "0";
				entry.wrapper.style.pointerEvents = "none";
			}
			break;
		}
	};

	window.addEventListener("message", onMessage);
	try {
		win.addEventListener("message", onMessage);
		win.addEventListener("__rs", scheduleShimScan);
		win.addEventListener("scroll", scheduleSync, { passive: true });
		win.addEventListener("resize", scheduleResizeSync, { passive: true });
	} catch {
		// ignore
	}

	let mo: MutationObserver | null = null;
	const startObserving = () => {
		if (destroyed) return;
		try {
			const doc = win.document;
			if (!doc?.body) return;
			scan();
			mo = new MutationObserver(scheduleScan);
			mo.observe(doc.body, { childList: true, subtree: true });
		} catch {
			// ignore
		}
	};

	try {
		if (win.document.readyState === "loading") {
			win.addEventListener("DOMContentLoaded", startObserving, { once: true });
		} else {
			startObserving();
		}
		// One delayed rescan for lazy-loaded ad slots that inject after load.
		win.addEventListener(
			"load",
			() => {
				if (destroyed) return;
				loadTimer = window.setTimeout(() => {
					loadTimer = 0;
					scan(false);
				}, 1200);
			},
			{ once: true },
		);
	} catch {
		// ignore
	}

	let unsubSettings: (() => void) | null = null;
	const cleanup = () => {
		if (destroyed) return;
		destroyed = true;
		unsubSettings?.();
		unsubSettings = null;
		window.clearTimeout(scanTimer);
		window.clearTimeout(loadTimer);
		loadTimer = 0;
		if (idleHandle) {
			(window as Window & { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback?.(idleHandle);
			idleHandle = 0;
		}
		try {
			if (rafSync) win.cancelAnimationFrame(rafSync);
			mo?.disconnect();
			win.removeEventListener("message", onMessage);
			win.removeEventListener("__rs", scheduleShimScan);
			win.removeEventListener("scroll", scheduleSync);
			win.removeEventListener("resize", scheduleResizeSync);
		} catch {
			// ignore
		}
		window.removeEventListener("message", onMessage);
		for (const entry of swaps.values()) {
			entry.directFrame?.destroy();
			entry.directFrame = null;
			restoreTarget(entry);
		}
		hostEl?.remove();
		swaps.clear();
	};

	// If the user switches on Fracital's Ad Blocker extension while this tab is open, tear down overlays immediately.
	unsubSettings = useSettingsStore.subscribe(() => {
		if (isAdFreeNow(pageUrl)) cleanup();
	});

	try {
		win.addEventListener("pagehide", cleanup, { once: true });
	} catch {
		// ignore
	}
	return cleanup;
}

import { isKnownPremium } from "../components/AdBanner";
import { adblock } from "../extensions/adblock";
import { extensionSettings } from "../extensions/state";
import { useSettingsStore } from "../store";
import { isNativePlacementHost, matchNativePlacement, type NativePlacementSpec } from "./adSwapMatch";
import { IS_LOW_SPEC } from "./device";
import { type FallbackCard, loadFallbackCards, openFallbackCardUrl, pickFallbackCard } from "./fallbackCards";
import { adFreeNow } from "./rewarded-ad";
import { AD_FRAME_PATH, bootDirectAds, buildAdFrameUrl, type DirectAdMount, mountDirectAdShadow, openAdUrl, switchAdsToStomp, useAdStompStore, waitForAdFrameOrigin } from "./stompAds";

export { isNativePlacementHost, matchNativePlacement, type NativePlacementSpec };

function isAdFreeNow(pageUrl: string): boolean {
	if (isKnownPremium() || adFreeNow()) return true;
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

function isDarkTheme(doc: Document): boolean {
	try {
		if (doc.documentElement?.hasAttribute("dark")) return true;
		// YouTube's canonical light/dark toggle is `html[dark]`: when ytd-app is present without it,
		// the page is in light mode even if body's computed background is transparent `rgba(0, 0, 0, 0)`.
		if (doc.querySelector("ytd-app")) return false;
		const view = doc.defaultView;
		if (view) {
			for (const el of [doc.body, doc.documentElement]) {
				if (!el) continue;
				const bg = view.getComputedStyle(el).backgroundColor || "";
				const m = /rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/.exec(bg);
				if (!m) continue;
				const alpha = m[4] !== undefined ? Number(m[4]) : 1;
				if (alpha <= 0.05) continue;
				const lum = 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3]);
				return lum < 128;
			}
		}
	} catch {
		// fall through to light default
	}
	return false;
}

function findAnchor(doc: Document, spec: NativePlacementSpec): HTMLElement | null {
	const minW = Math.max(spec.width, spec.minContainerWidth ?? spec.width);
	const view = doc.defaultView;
	for (const sel of spec.selectors) {
		try {
			const nodes = doc.querySelectorAll<HTMLElement>(sel);
			for (const el of nodes) {
				if (!el || !el.isConnected) continue;
				const rect = el.getBoundingClientRect();
				if (rect.width < minW) continue;
				if (rect.width === 0 && rect.height === 0) continue;
				if (view) {
					const cs = view.getComputedStyle(el);
					if (cs.display === "none" || cs.visibility === "hidden") continue;
				}
				return el;
			}
		} catch {
			// ignore selector error
		}
	}
	return null;
}

function insertRelative(anchor: HTMLElement, hostEl: HTMLElement, mode: NativePlacementSpec["insertMode"]): void {
	if (mode === "before" && anchor.parentElement) {
		anchor.parentElement.insertBefore(hostEl, anchor);
	} else if (mode === "before-or-prepend") {
		if (anchor.id === "related" && anchor.parentElement) {
			anchor.parentElement.insertBefore(hostEl, anchor);
		} else {
			anchor.prepend(hostEl);
		}
	} else {
		anchor.prepend(hostEl);
	}
}

function buildFallbackBody(doc: Document, card: FallbackCard, horizontal: boolean): HTMLDivElement {
	const wrap = doc.createElement("div");
	wrap.className = horizontal ? "fb-row" : "fb-col";

	if (card.image) {
		const img = doc.createElement("img");
		img.className = horizontal ? "fb-thumb-sm" : "fb-thumb";
		img.src = `${window.location.origin}${card.image}`;
		img.alt = "";
		img.loading = "lazy";
		wrap.appendChild(img);
	}

	const copy = doc.createElement("div");
	copy.className = "fb-copy";
	const title = doc.createElement("div");
	title.className = "fb-title";
	title.textContent = card.title;
	const body = doc.createElement("div");
	body.className = "fb-body";
	body.textContent = card.body;
	copy.append(title, body);

	const cta = doc.createElement("button");
	cta.type = "button";
	cta.className = "fb-cta";
	if (card.accent) cta.style.background = card.accent;
	cta.textContent = card.cta;
	cta.addEventListener("click", e => {
		e.preventDefault();
		e.stopPropagation();
		openFallbackCardUrl(card.url);
	});

	wrap.append(copy, cta);
	return wrap;
}

interface NativeSlotState {
	key: string | null;
	pageUrl: string;
	tag: string | null;
	hostEl: HTMLDivElement | null;
	slotWrapEl: HTMLDivElement | null;
	badgeEl: HTMLSpanElement | null;
	directFrame: DirectAdMount | null;
	filled: boolean;
	fallbackShown: boolean;
	mounting: boolean;
	dismissedKeys: Set<string>;
	settleTimer: number;
	pollTimer: number;
	fillTimer: number;
	expectedOrigin: string | null;
	unsubSettings: (() => void) | null;
	unsubAdStore: (() => void) | null;
	onMessage: ((e: MessageEvent) => void) | null;
	onVisibility: (() => void) | null;
}

const stateByDoc = new WeakMap<Document, NativeSlotState>();

function destroyCard(state: NativeSlotState): void {
	window.clearTimeout(state.settleTimer);
	window.clearTimeout(state.fillTimer);
	window.clearInterval(state.pollTimer);
	state.settleTimer = 0;
	state.fillTimer = 0;
	state.pollTimer = 0;
	if (state.onMessage) {
		window.removeEventListener("message", state.onMessage);
		state.onMessage = null;
	}
	if (state.onVisibility) {
		document.removeEventListener("visibilitychange", state.onVisibility);
		state.onVisibility = null;
	}
	if (state.unsubSettings) {
		state.unsubSettings();
		state.unsubSettings = null;
	}
	if (state.unsubAdStore) {
		state.unsubAdStore();
		state.unsubAdStore = null;
	}
	if (state.directFrame) {
		state.directFrame.destroy();
		state.directFrame = null;
	}
	try {
		state.hostEl?.remove();
	} catch {
		// ignore
	}
	state.hostEl = null;
	state.slotWrapEl = null;
	state.badgeEl = null;
	state.tag = null;
	state.key = null;
	state.filled = false;
	state.fallbackShown = false;
	state.mounting = false;
	state.expectedOrigin = null;
}

/** Immediately removes any native OOPIF / fallback ad card mounted inside `doc` (e.g. when tab goes to background). */
export function clearNativeAdSlot(doc: Document | null | undefined): void {
	if (!doc) return;
	const state = stateByDoc.get(doc);
	if (state) destroyCard(state);
}

/**
 * Synchronizes a natural, site-native ad card inside `doc` for `pageUrl`:
 * - Unblocked browsers with verified OOPIF origin: mounts RevIQ inside a cross-origin OOPIF (Process B).
 * - External adblocker / Betterfox / no-fill fallback: renders a ~0.5 MB first-party native HTML card
 *   inside the closed ShadowRoot (100% unblockable, zero deep-proxying, zero IVT risk).
 * - In-house Fracital Ad Blocker ON, Premium, or ad-free hour: hides everything completely.
 */
export function syncNativeAdSlot(doc: Document | null | undefined, pageUrl: string | null | undefined, active: boolean): void {
	if (typeof window === "undefined" || !doc) return;
	let state = stateByDoc.get(doc);
	if (!active || !pageUrl || isAdFreeNow(pageUrl)) {
		if (state) destroyCard(state);
		return;
	}
	const spec = matchNativePlacement(pageUrl);
	if (!spec) {
		if (state) destroyCard(state);
		return;
	}
	if (!state) {
		state = {
			key: null,
			pageUrl,
			tag: null,
			hostEl: null,
			slotWrapEl: null,
			badgeEl: null,
			directFrame: null,
			filled: false,
			fallbackShown: false,
			mounting: false,
			dismissedKeys: new Set(),
			settleTimer: 0,
			pollTimer: 0,
			fillTimer: 0,
			expectedOrigin: null,
			unsubSettings: null,
			unsubAdStore: null,
			onMessage: null,
			onVisibility: null,
		};
		stateByDoc.set(doc, state);
	}
	state.pageUrl = pageUrl;
	if (state.dismissedKeys.has(spec.key)) {
		destroyCard(state);
		return;
	}
	// Already mounted (and visibly laid out), settling, or polling for this placement
	// (e.g. YouTube title/icon/load events or switching between two watch videos): keep the
	// live or in-flight card without cancelling it. If Polymer hid or collapsed our host's
	// ancestor after an SPA round-trip, fall through and remount into the active container.
	const liveVisibleHost =
		Boolean(state.hostEl?.isConnected) &&
		(() => {
			try {
				return (state.hostEl?.getBoundingClientRect().width ?? 0) >= spec.width;
			} catch {
				return true;
			}
		})();
	if (state.key === spec.key && (liveVisibleHost || state.settleTimer || state.pollTimer || state.mounting)) return;

	destroyCard(state);
	state.key = spec.key;
	const horizontal = spec.width > spec.height * 2;

	const revealHost = (targetState: NativeSlotState) => {
		if (!targetState.hostEl) return;
		targetState.hostEl.style.height = "auto";
		targetState.hostEl.style.overflow = "hidden";
		targetState.hostEl.style.margin = spec.key === "yt-home" ? "0 auto 16px" : "0 0 16px";
		targetState.hostEl.style.opacity = "1";
		targetState.hostEl.style.pointerEvents = "auto";
	};

	const showFallbackInCard = (targetState: NativeSlotState) => {
		if (!targetState.slotWrapEl || targetState.fallbackShown || targetState.filled || isAdFreeNow(targetState.pageUrl)) return;
		targetState.fallbackShown = true;
		if (targetState.onMessage) {
			window.removeEventListener("message", targetState.onMessage);
			targetState.onMessage = null;
		}
		void loadFallbackCards().then(cards => {
			if (!targetState.slotWrapEl || !targetState.hostEl?.isConnected || isAdFreeNow(targetState.pageUrl)) return;
			const picked = pickFallbackCard("inpage", cards);
			if (targetState.badgeEl) targetState.badgeEl.textContent = picked.badge || "Sponsored";
			// Never assign innerHTML on YouTube's document: Trusted Types CSP rejects raw string innerHTML.
			targetState.slotWrapEl.replaceChildren();
			targetState.slotWrapEl.style.minHeight = "0";
			targetState.slotWrapEl.style.padding = "2px 10px 10px";
			targetState.slotWrapEl.appendChild(buildFallbackBody(doc, picked, horizontal));
			revealHost(targetState);
		});
	};

	const mountInAnchor = (anchor: HTMLElement, frameOrigin: string | null) => {
		if (!state || state.key !== spec.key || !anchor.isConnected || isAdFreeNow(state.pageUrl)) return;
		const adState = useAdStompStore.getState();
		const directOrigin = frameOrigin && frameOrigin !== window.location.origin ? frameOrigin : window.location.origin;
		const useDirectAd = adState.mode === "direct";
		const useStompAd = adState.mode === "stomp" && !IS_LOW_SPEC;
		const useAdFrame = useDirectAd || useStompAd;

		const tag = `nv-${Math.random().toString(36).slice(2, 10)}`;
		const dark = isDarkTheme(doc);
		const anchorWidth = anchor.getBoundingClientRect().width;
		// Keep full horizontal room so a 300x250 or 728x90 iframe is never squeezed to 298px
		// (which causes RevIQ/GAM size-mapping to drop 300x250 and return no-fill).
		const tightWidth = anchorWidth < spec.width + 12;
		const slotPadX = tightWidth ? 0 : 8;
		const cardSideBorder = anchorWidth < spec.width + 2 ? "0" : `1px solid ${dark ? "rgba(255, 255, 255, 0.12)" : "rgba(0, 0, 0, 0.1)"}`;
		const hostEl = doc.createElement("div");
		// Mount visible (opacity: 1) so Chromium's IntersectionObserver v2 & Google Active View
		// always see isVisible=true and paint creatives cleanly; swap to fallback if unfilled.
		const marginCss = spec.key === "yt-home" ? "0 auto 16px" : "0 0 16px";
		hostEl.style.cssText = `all:initial;display:block;width:100%;max-width:${spec.maxCardWidth}px;margin:${marginCss};height:auto;overflow:hidden;opacity:1;pointer-events:auto;box-sizing:border-box;`;

		const shadow = hostEl.attachShadow({ mode: "closed" });
		const style = doc.createElement("style");
		style.textContent = `
			:host { display: block; box-sizing: border-box; }
			.card {
				width: 100%;
				border-radius: 12px;
				overflow: hidden;
				box-sizing: border-box;
				font-family: Roboto, system-ui, -apple-system, sans-serif;
				background: ${dark ? "rgba(255, 255, 255, 0.04)" : "rgba(0, 0, 0, 0.03)"};
				border-top: 1px solid ${dark ? "rgba(255, 255, 255, 0.12)" : "rgba(0, 0, 0, 0.1)"};
				border-bottom: 1px solid ${dark ? "rgba(255, 255, 255, 0.12)" : "rgba(0, 0, 0, 0.1)"};
				border-left: ${cardSideBorder};
				border-right: ${cardSideBorder};
				color: ${dark ? "#f1f1f1" : "#0f0f0f"};
			}
			.hdr {
				display: flex;
				align-items: center;
				justify-content: space-between;
				padding: 6px 10px 4px;
				font-size: 11px;
				line-height: 1;
				letter-spacing: 0.01em;
				color: ${dark ? "rgba(255, 255, 255, 0.62)" : "rgba(0, 0, 0, 0.6)"};
			}
			.x {
				all: unset;
				cursor: pointer;
				width: 20px;
				height: 20px;
				display: inline-flex;
				align-items: center;
				justify-content: center;
				border-radius: 9999px;
				font-size: 14px;
				line-height: 1;
				color: inherit;
				transition: background 140ms ease, color 140ms ease;
			}
			.x:hover {
				background: ${dark ? "rgba(255, 255, 255, 0.12)" : "rgba(0, 0, 0, 0.08)"};
				color: ${dark ? "#ffffff" : "#0f0f0f"};
			}
			.slot {
				display: flex;
				align-items: center;
				justify-content: center;
				padding: 2px ${slotPadX}px 8px;
				min-height: ${useAdFrame ? `${spec.height}px` : "0"};
			}
			iframe {
				inline-size: ${spec.width}px;
				min-inline-size: ${spec.width}px;
				max-inline-size: 100%;
				block-size: ${spec.height}px;
				border: 0;
				display: block;
				overflow: hidden;
				border-radius: 8px;
				background: transparent;
				color-scheme: ${dark ? "dark" : "light"};
			}
			.fb-col {
				width: 100%;
				display: flex;
				flex-direction: column;
				gap: 8px;
			}
			.fb-row {
				width: 100%;
				display: flex;
				align-items: center;
				justify-content: space-between;
				gap: 14px;
			}
			.fb-thumb {
				width: 100%;
				aspect-ratio: 16 / 9;
				object-fit: cover;
				border-radius: 8px;
				display: block;
			}
			.fb-thumb-sm {
				width: 72px;
				height: 48px;
				object-fit: cover;
				border-radius: 8px;
				flex-shrink: 0;
				display: block;
			}
			.fb-copy {
				min-width: 0;
				flex: 1;
				display: flex;
				flex-direction: column;
				gap: 3px;
			}
			.fb-title {
				font-size: 14px;
				font-weight: 600;
				line-height: 1.3;
				color: ${dark ? "#f1f1f1" : "#0f0f0f"};
			}
			.fb-body {
				font-size: 12px;
				line-height: 1.4;
				color: ${dark ? "rgba(255, 255, 255, 0.7)" : "rgba(0, 0, 0, 0.68)"};
			}
			.fb-cta {
				all: unset;
				cursor: pointer;
				box-sizing: border-box;
				display: inline-flex;
				align-items: center;
				justify-content: center;
				align-self: ${horizontal ? "center" : "flex-start"};
				flex-shrink: 0;
				padding: 7px 14px;
				border-radius: 9999px;
				font-size: 12px;
				font-weight: 600;
				line-height: 1;
				color: #ffffff;
				background: #3ea6ff;
				transition: filter 140ms ease, transform 140ms ease;
			}
			.fb-cta:hover { filter: brightness(1.1); }
			.fb-cta:active { transform: scale(0.98); }
		`;
		const card = doc.createElement("div");
		card.className = "card";

		const hdr = doc.createElement("div");
		hdr.className = "hdr";
		const label = doc.createElement("span");
		label.textContent = "Sponsored";
		const closeBtn = doc.createElement("button");
		closeBtn.type = "button";
		closeBtn.className = "x";
		closeBtn.setAttribute("aria-label", "Dismiss");
		closeBtn.textContent = "×";
		closeBtn.addEventListener("click", () => {
			if (!state) return;
			state.dismissedKeys.add(spec.key);
			destroyCard(state);
		});
		hdr.append(label, closeBtn);

		const slotWrap = doc.createElement("div");
		slotWrap.className = "slot";
		card.append(hdr, slotWrap);
		shadow.append(style, card);

		insertRelative(anchor, hostEl, spec.insertMode);

		state.hostEl = hostEl;
		state.slotWrapEl = slotWrap;
		state.badgeEl = label;
		state.tag = tag;
		state.expectedOrigin = directOrigin;

		state.unsubSettings = useSettingsStore.subscribe(() => {
			if (state && isAdFreeNow(state.pageUrl)) destroyCard(state);
		});

		if (!useAdFrame) {
			showFallbackInCard(state);
			return;
		}

		const armFillTimer = (ms: number) => {
			if (!state) return;
			window.clearTimeout(state.fillTimer);
			state.fillTimer = window.setTimeout(() => {
				if (state && !state.filled && !state.fallbackShown) showFallbackInCard(state);
			}, ms);
		};

		let stompStarted = false;
		const startStompFrame = () => {
			if (stompStarted || !state || state.filled || state.fallbackShown || !hostEl.isConnected) return;
			const cur = useAdStompStore.getState();
			if (!cur.directLoader) return;
			stompStarted = true;
			const shadowHost = doc.createElement("div");
			shadowHost.style.cssText = `display:block;width:${spec.width}px;height:${spec.height}px;overflow:hidden;background:transparent;color-scheme:dark;`;
			slotWrap.replaceChildren(shadowHost);
			armFillTimer(28000);
			const adUrl = buildAdFrameUrl({ slot: spec.revSlot, maxWidth: spec.width, tag });
			void mountDirectAdShadow(cur.directLoader, shadowHost as unknown as Parameters<typeof mountDirectAdShadow>[1], adUrl)
				.then(df => {
					if (!state || state.key !== spec.key || !hostEl.isConnected) {
						df.destroy();
						return;
					}
					state.directFrame = df;
				})
				.catch(() => {
					if (state) showFallbackInCard(state);
				});
		};

		const onMessage = (event: MessageEvent) => {
			if (!state) return;
			const data = event.data as { __frAd?: boolean; frameId?: string; tag?: string; state?: string; reason?: string; url?: string } | null;
			if (!data || data.__frAd !== true || data.tag !== tag) return;
			const curState = useAdStompStore.getState();
			const curFrameId = curState.frameId;
			const trustedDirect = !!state.expectedOrigin && event.origin === state.expectedOrigin;
			const trustedStomp = !!curFrameId && data.frameId === curFrameId;
			if (!trustedDirect && !trustedStomp) return;
			if (data.state === "open" && typeof data.url === "string") {
				void openAdUrl(data.url);
			} else if (data.state === "playing") {
				state.filled = true;
				window.clearTimeout(state.fillTimer);
				state.fillTimer = 0;
				revealHost(state);
			} else if (data.state === "empty" || data.state === "error") {
				// Direct RevIQ blocked by external adblocker before the top-level probe settled:
				// trigger STomp failover immediately instead of killing the slot with a fallback card.
				if (data.reason === "rev-error" && !stompStarted && curState.mode === "direct") {
					switchAdsToStomp();
					return;
				}
				if (curState.mode === "stomp" && !stompStarted) return;
				showFallbackInCard(state);
			}
		};
		state.onMessage = onMessage;
		window.addEventListener("message", onMessage);

		state.unsubAdStore = useAdStompStore.subscribe(next => {
			if (!state || state.filled || state.fallbackShown) return;
			if (next.mode === "blocked") {
				showFallbackInCard(state);
			} else if (next.mode === "stomp") {
				if (IS_LOW_SPEC) showFallbackInCard(state);
				else if (next.directLoader) startStompFrame();
			}
		});

		if (useStompAd) {
			if (adState.directLoader) {
				startStompFrame();
			} else {
				armFillTimer(32000);
				void bootDirectAds()
					.then(() => startStompFrame())
					.catch(() => {
						if (state) showFallbackInCard(state);
					});
			}
		} else {
			const iframe = window.document.createElement("iframe");
			const nativeSrc = Object.getOwnPropertyDescriptor(window.HTMLIFrameElement.prototype, "src");
			if (nativeSrc) Object.defineProperty(iframe, "src", { ...nativeSrc, configurable: true });
			const nativeSetAttr = window.Element.prototype.setAttribute;
			Object.defineProperty(iframe, "setAttribute", {
				value: (name: string, val: string) => nativeSetAttr.call(iframe, name, val),
				configurable: true,
			});
			slotWrap.appendChild(iframe);
			const params = new URLSearchParams({ slot: spec.revSlot, mw: String(spec.width), t: tag });
			iframe.src = `${directOrigin}${AD_FRAME_PATH}?${params.toString()}`;
			armFillTimer(18000);
		}
	};

	const beginMount = () => {
		if (!state || state.key !== spec.key) return;
		if (document.hidden) {
			if (!state.onVisibility) {
				const onVis = () => {
					if (document.hidden || !state) return;
					document.removeEventListener("visibilitychange", onVis);
					state.onVisibility = null;
					beginMount();
				};
				state.onVisibility = onVis;
				document.addEventListener("visibilitychange", onVis);
			}
			return;
		}
		state.mounting = true;
		void waitForAdFrameOrigin().then(frameOrigin => {
			if (!state || state.key !== spec.key) return;
			const immediate = findAnchor(doc, spec);
			if (immediate) {
				state.mounting = false;
				mountInAnchor(immediate, frameOrigin);
				return;
			}
			let tries = 0;
			state.pollTimer = window.setInterval(() => {
				if (!state || state.key !== spec.key) {
					if (state) {
						window.clearInterval(state.pollTimer);
						state.pollTimer = 0;
						state.mounting = false;
					}
					return;
				}
				const anchor = findAnchor(doc, spec);
				if (anchor) {
					window.clearInterval(state.pollTimer);
					state.pollTimer = 0;
					state.mounting = false;
					mountInAnchor(anchor, frameOrigin);
				} else if (++tries >= 90) {
					window.clearInterval(state.pollTimer);
					state.pollTimer = 0;
					state.mounting = false;
				}
			}, 500);
		});
	};

	state.settleTimer = window.setTimeout(() => {
		if (!state || state.key !== spec.key) return;
		state.settleTimer = 0;
		beginMount();
	}, spec.settleMs);
}

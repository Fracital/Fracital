import type { DirectFrame } from "@sysce/stomp/direct";
import { useEffect, useId, useRef, useState } from "react";
import { getMe } from "../libs/auth";
import { IS_FIREFOX, IS_LOW_SPEC } from "../libs/device";
import { type FallbackCard, loadFallbackCards, openFallbackCardUrl, pickFallbackCard } from "../libs/fallbackCards";
import { useAdFreeNow } from "../libs/rewarded-ad";
import { AD_FRAME_PATH, buildAdFrameUrl, mountDirectAdFrame, scheduleAdTransportProbe, switchAdsToStomp, useAdStompStore } from "../libs/stompAds";
import type { StompFrame } from "../libs/stompEngine";
import { HolyText } from "./common/HolyText";

/**
 * Direct-first, STomp-fallback RevIQ display ads (`data-ad="..."`):
 * - On unblocked residential networks, RevIQ loads directly from the user's
 *   real IP with zero proxy/WARP detection.
 * - When js.rev.iq or GPT is blocked by a school filter or adblocker,
 *   startAdTransportProbe() flips mode to "stomp" and every slot loads via
 *   the dedicated STomp ad controller (adblock: false, obfuscateDom: true,
 *   0xE5 transparent HTTP/S).
 * - Hidden for premium accounts and during an earned ad-free hour.
 */

const PREMIUM_KEY = "fr:premium";
export const isKnownPremium = () => {
	try {
		return localStorage.getItem(PREMIUM_KEY) === "1";
	} catch {
		return false;
	}
};

/** Whether ads should show: false for premium accounts (re-checked on account changes) and during an earned ad-free hour. */
export function useShowAds(): boolean | undefined {
	const adFree = useAdFreeNow();
	const [show, setShow] = useState<boolean | undefined>(() => !isKnownPremium());
	useEffect(() => {
		const check = () =>
			void getMe().then(me => {
				try {
					if (me?.premium) localStorage.setItem(PREMIUM_KEY, "1");
					else localStorage.removeItem(PREMIUM_KEY);
				} catch {
					// Storage blocked: the account check still decides.
				}
				setShow(!me?.premium);
			});
		check();
		window.addEventListener("account-upd", check);
		return () => window.removeEventListener("account-upd", check);
	}, []);
	return show && !adFree;
}

const slotDimensions = (name: string, maxWidth?: number, height?: number) => {
	if (name.startsWith("leaderboard")) return { width: Math.min(maxWidth ?? 728, 728), height: height ?? 90 };
	if (name === "mobile-unit-bottom") return { width: Math.min(maxWidth ?? 320, 320), height: height ?? 50 };
	if (name.endsWith("-2")) return { width: Math.min(maxWidth ?? 300, 300), height: height ?? 600 };
	if (name === "video") return { width: maxWidth ?? 360, height: height ?? 210 };
	return { width: maxWidth ? Math.min(maxWidth, 300) : 300, height: height ?? 250 };
};

// Stagger STomp ad iframe navigations so multiple RevSlot instances never boot
// df.js + js.rev.iq + Prebid + GPT + obfuscateCSS() on the main thread at once
// (prevents multi-second UI freezes on Firefox's single content process).
let stompSlotQueueIndex = 0;
const STOMP_SLOT_FIRST_DELAY_MS = IS_FIREFOX || IS_LOW_SPEC ? 1200 : 500;
const STOMP_SLOT_STEP_MS = IS_FIREFOX || IS_LOW_SPEC ? 2000 : 1100;

/**
 * Zero-RAM, 100% first-party fallback card rendered inside SideAd when an external adblocker
 * (uBlock, Brave, Betterfox, school DNS) blocks RevIQ and heavy STomp deep-proxying is off.
 */
const FallbackSidebarCard = ({ maxWidth = 300, className = "" }: { maxWidth?: number; className?: string }) => {
	const [card, setCard] = useState<FallbackCard>(() => pickFallbackCard("sidebar"));
	useEffect(() => {
		let cancelled = false;
		void loadFallbackCards().then(cards => {
			if (!cancelled) setCard(pickFallbackCard("sidebar", cards));
		});
		return () => {
			cancelled = true;
		};
	}, []);
	return (
		<div className={`flex flex-col gap-2.5 w-full rounded-xl p-3 bg-(--tertiary) border border-[#ffffff14] text-left ${className}`} style={{ maxWidth }}>
			<div className="text-[11px] font-medium uppercase tracking-wide text-(--text-secondary)">
				<HolyText text={card.badge || "Sponsored"} />
			</div>
			{card.image && <img src={card.image} alt="" loading="lazy" className="w-full aspect-video object-cover rounded-lg" />}
			<div className="text-sm font-semibold leading-snug text-(--text-primary)">
				<HolyText text={card.title} />
			</div>
			<div className="text-xs leading-relaxed text-(--text-secondary)">
				<HolyText text={card.body} />
			</div>
			<button
				type="button"
				onClick={() => openFallbackCardUrl(card.url)}
				className="mt-1 inline-flex items-center justify-center w-full px-3 py-1.5 rounded-lg text-xs font-semibold text-white hover:brightness-110 active:scale-[0.98] duration-150 cursor-pointer"
				style={{ background: card.accent || "var(--accent)" }}
			>
				<HolyText text={card.cta} />
			</button>
		</div>
	);
};

export const RevSlot = ({ name, fallbackSlot, className = "", maxWidth, height, canShrink, showFallback, onFilled, onEmpty }: { name: string; fallbackSlot?: string; className?: string; maxWidth?: number; height?: number; canShrink?: boolean; showFallback?: boolean; onFilled?: () => void; onEmpty?: () => void }) => {
	const show = useShowAds();
	const mode = useAdStompStore(state => state.mode);
	const directLoader = useAdStompStore(state => state.directLoader);
	const controller = useAdStompStore(state => state.controller);
	const frameId = useAdStompStore(state => state.frameId);
	const frameOrigin = useAdStompStore(state => state.frameOrigin);
	const frameOriginState = useAdStompStore(state => state.frameOriginState);
	const directRef = useRef<HTMLDivElement>(null);
	const iframeRef = useRef<HTMLIFrameElement>(null);
	const stFrameRef = useRef<StompFrame | null>(null);
	const directFrameRef = useRef<DirectFrame | null>(null);
	const [activeName, setActiveName] = useState(name);
	const [stompFilled, setStompFilled] = useState(false);
	const [stompDead, setStompDead] = useState(false);
	const [oopifFilled, setOopifFilled] = useState(false);
	const [oopifDead, setOopifDead] = useState(false);
	const [dropped, setDropped] = useState(false);
	const rawId = useId();
	const tag = `s-${rawId.replace(/[^a-z0-9]/gi, "")}-${activeName.replace(/[^a-z0-9]/gi, "")}`.slice(0, 32);
	const useOopif = mode === "direct" && frameOriginState === "ready" && !!frameOrigin;

	useEffect(() => {
		setActiveName(name);
		setStompFilled(false);
		setStompDead(false);
		setOopifFilled(false);
		setOopifDead(false);
	}, [name]);

	useEffect(() => {
		if (show) scheduleAdTransportProbe();
	}, [show]);

	// Direct OOPIF mode: keep iframe at opacity-100 (transparent background, never flashes white)
	// so Chromium's IntersectionObserver v2 reports isVisible=true and RevIQ/GPT fires bids immediately.
	useEffect(() => {
		if (!show || !useOopif || oopifDead) return;
		setOopifFilled(false);
		const onMessage = (event: MessageEvent) => {
			if (event.origin !== frameOrigin) return;
			const data = event.data as { __frAd?: boolean; tag?: string; state?: string; reason?: string } | null;
			if (!data || data.__frAd !== true || data.tag !== tag) return;
			if (data.state === "playing") {
				setOopifFilled(true);
				onFilled?.();
			} else if (data.state === "empty" || data.state === "error") {
				if (data.reason === "rev-error") {
					switchAdsToStomp();
					return;
				}
				setOopifFilled(false);
				if (fallbackSlot && activeName !== fallbackSlot) {
					setActiveName(fallbackSlot);
				} else {
					setOopifDead(true);
					onEmpty?.();
				}
			}
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [show, useOopif, frameOrigin, tag, oopifDead, onFilled, onEmpty, fallbackSlot, activeName]);

	// Safety net: if a STomp or OOPIF slot with fallback never reports fill within timeout
	// (e.g. unfilled GAM auction), step down to fallbackSlot or swap cleanly to the first-party fallback card.
	useEffect(() => {
		if (!show || !showFallback) return;
		const onTimeout = (kind: "stomp" | "oopif") => {
			if (fallbackSlot && activeName !== fallbackSlot) {
				setActiveName(fallbackSlot);
			} else if (kind === "stomp") {
				setStompDead(true);
				onEmpty?.();
			} else {
				setOopifDead(true);
				onEmpty?.();
			}
		};
		if (mode === "stomp" && !stompFilled && !stompDead && controller) {
			const t = window.setTimeout(() => onTimeout("stomp"), 26000);
			return () => window.clearTimeout(t);
		}
		if (useOopif && !oopifFilled && !oopifDead) {
			const t = window.setTimeout(() => onTimeout("oopif"), 24000);
			return () => window.clearTimeout(t);
		}
	}, [show, showFallback, mode, controller, stompFilled, stompDead, useOopif, oopifFilled, oopifDead, fallbackSlot, activeName, onEmpty]);

	// Direct same-origin fallback (only when no cross-origin OOPIF host is configured/reachable):
	// let the single top-level RevIQ instance fill the div directly, never booting a duplicate same-origin iframe.
	useEffect(() => {
		if (mode !== "direct" || frameOriginState !== "none") return;
		const el = directRef.current;
		if (!el || !show || dropped) return;
		const frames = () => [...el.querySelectorAll("iframe, video")].filter(frame => (frame as HTMLElement).offsetWidth > 0 && (frame as HTMLElement).offsetHeight > 0);
		const tooWide = () => !!maxWidth && frames().some(frame => (frame as HTMLElement).offsetWidth > maxWidth);
		const gt = window.googletag;
		let gptSlot: Parameters<NonNullable<typeof gt>["destroySlots"]>[0][number] | null = null;
		const destroySlot = () => {
			gt?.cmd.push(() => {
				const slots = gptSlot
					? [gptSlot]
					: gt
							.pubads()
							.getSlots()
							.filter(slot => {
								const target = document.getElementById(slot.getSlotElementId());
								return !!target && (target === el || el.contains(target));
							});
				if (slots.length) gt.destroySlots(slots);
			});
		};
		const dropOversized = () => {
			destroySlot();
			setDropped(true);
		};
		const onRender = (e: { slot: Parameters<NonNullable<typeof gt>["destroySlots"]>[0][number] & { getSlotElementId: () => string }; isEmpty?: boolean; size?: number[] | string | null }) => {
			const target = document.getElementById(e.slot.getSlotElementId());
			if (!target || (target !== el && !el.contains(target))) return;
			gptSlot = e.slot;
			const width = Array.isArray(e.size) ? e.size[0] : 0;
			if (!e.isEmpty && maxWidth && width > maxWidth) dropOversized();
			else if (!e.isEmpty) onFilled?.();
		};
		gt?.cmd.push(() => gt.pubads().addEventListener("slotRenderEnded", onRender));
		let raf = 0;
		const checkSlot = () => {
			raf = 0;
			if (tooWide()) dropOversized();
			else if (frames().length) onFilled?.();
		};
		const watch = new MutationObserver(() => {
			if (!raf) raf = window.requestAnimationFrame(checkSlot);
		});
		watch.observe(el, { childList: true, subtree: true, attributes: true, attributeFilter: ["width", "style"] });
		return () => {
			if (raf) window.cancelAnimationFrame(raf);
			watch.disconnect();
			gt?.cmd.push(() => gt.pubads().removeEventListener("slotRenderEnded", onRender));
			destroySlot();
		};
	}, [show, mode, frameOriginState, dropped, maxWidth, onFilled]);

	// STomp fallback mode: keep the iframe at full slot size (never 0x0) so RevIQ/GPT
	// IntersectionObserver triggers bids, while keeping opacity-0 until a creative renders
	// so Chromium never flashes a white box during iframe navigation. Stagger each slot
	// so multiple STomp ad frames never freeze the main thread on initial open.
	const staggerIndexRef = useRef<number | null>(null);
	useEffect(() => {
		if (!show || mode !== "stomp" || (!directLoader && !controller) || stompDead) return;
		const iframe = iframeRef.current;
		if (!iframe) return;
		setStompFilled(false);
		const target = buildAdFrameUrl({ slot: activeName, maxWidth, tag });
		if (directLoader) {
			let cancelled = false;
			void mountDirectAdFrame(directLoader, iframe, target)
				.then(frame => {
					if (cancelled) {
						frame.destroy();
						return;
					}
					directFrameRef.current = frame;
				})
				.catch(() => {
					if (!cancelled) setStompDead(true);
				});
			return () => {
				cancelled = true;
				directFrameRef.current?.destroy();
				directFrameRef.current = null;
			};
		}
		if (!controller) return;
		if (stFrameRef.current?.element !== iframe) {
			stFrameRef.current = controller.createFrame(iframe);
		}
		if (staggerIndexRef.current === null) {
			staggerIndexRef.current = stompSlotQueueIndex++;
		}
		const delay = STOMP_SLOT_FIRST_DELAY_MS + Math.min(staggerIndexRef.current, 4) * STOMP_SLOT_STEP_MS;
		let idleId = 0;
		const win = window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void };
		const timer = window.setTimeout(() => {
			const go = () => {
				void stFrameRef.current?.go(target).catch(() => setStompDead(true));
			};
			if (typeof win.requestIdleCallback === "function" && !IS_FIREFOX) {
				idleId = win.requestIdleCallback(go, { timeout: 1200 });
			} else {
				go();
			}
		}, delay);
		return () => {
			window.clearTimeout(timer);
			if (idleId) win.cancelIdleCallback?.(idleId);
		};
	}, [show, mode, directLoader, controller, activeName, maxWidth, tag, stompDead]);

	useEffect(() => {
		if (!frameId || mode !== "stomp") return;
		const onMessage = (event: MessageEvent) => {
			const data = event.data as { __frAd?: boolean; frameId?: string; tag?: string; state?: string } | null;
			if (!data || data.__frAd !== true || data.frameId !== frameId || data.tag !== tag) return;
			if (data.state === "playing") {
				setStompFilled(true);
				onFilled?.();
			} else if (data.state === "empty" || data.state === "error") {
				setStompFilled(false);
				if (fallbackSlot && activeName !== fallbackSlot) {
					setActiveName(fallbackSlot);
				} else {
					setStompDead(true);
					onEmpty?.();
				}
			}
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [onFilled, onEmpty, frameId, tag, mode, fallbackSlot, activeName]);

	if (!show || (mode === "direct" && dropped)) return null;
	if (mode === "blocked") {
		return showFallback ? <FallbackSidebarCard maxWidth={maxWidth} className={className} /> : null;
	}
	if (mode === "stomp") {
		if (stompDead) return showFallback ? <FallbackSidebarCard maxWidth={maxWidth} className={className} /> : null;
		const dims = slotDimensions(activeName, maxWidth, height);
		return (
			<div key="stomp" className={`relative flex justify-center overflow-hidden ${className}`} style={{ inlineSize: dims.width, maxInlineSize: "100%", blockSize: dims.height }}>
				<iframe ref={iframeRef} className="border-0 block bg-transparent overflow-hidden" style={{ inlineSize: dims.width, blockSize: dims.height, colorScheme: "dark", background: "transparent" }} />
			</div>
		);
	}
	if (frameOriginState === "pending") return null;
	if (useOopif && frameOrigin) {
		if (oopifDead) return showFallback ? <FallbackSidebarCard maxWidth={maxWidth} className={className} /> : null;
		const dims = slotDimensions(activeName, maxWidth, height);
		const params = new URLSearchParams({ slot: activeName, t: tag });
		if (maxWidth) params.set("mw", String(Math.round(maxWidth)));
		const src = `${frameOrigin}${AD_FRAME_PATH}?${params.toString()}`;
		return (
			<div key={`oopif-${activeName}`} className={`relative flex justify-center overflow-hidden ${className}`} style={{ inlineSize: dims.width, maxInlineSize: "100%", blockSize: dims.height }}>
				<iframe src={src} className="border-0 block bg-transparent overflow-hidden" style={{ inlineSize: dims.width, blockSize: dims.height, colorScheme: "dark", background: "transparent" }} />
			</div>
		);
	}
	return <div key="rev" ref={directRef} data-ad={name} data-ad-can-shrink={canShrink ? "" : undefined} className={`relative ${className}`} />;
};

/**
 * Batched STomp sidebar stack: loads js.rev.iq + GPT + Prebid ONCE inside a single
 * STomp iframe for all sidebar slots (4x faster than spawning one iframe per slot),
 * staying opacity-0 until a creative renders so there is never a white flash.
 */
export const RevSlotStack = ({ slots, maxWidth = 300, className = "" }: { slots: readonly string[]; maxWidth?: number; className?: string }) => {
	const show = useShowAds();
	const mode = useAdStompStore(state => state.mode);
	const directLoader = useAdStompStore(state => state.directLoader);
	const controller = useAdStompStore(state => state.controller);
	const frameId = useAdStompStore(state => state.frameId);
	const iframeRef = useRef<HTMLIFrameElement>(null);
	const stFrameRef = useRef<StompFrame | null>(null);
	const directFrameRef = useRef<DirectFrame | null>(null);
	const [filled, setFilled] = useState(false);
	const [dead, setDead] = useState(false);
	const rawId = useId();
	const tag = `st-${rawId.replace(/[^a-z0-9]/gi, "")}`;
	const slotKey = slots.join(",");

	useEffect(() => {
		if (show) scheduleAdTransportProbe();
	}, [show]);

	useEffect(() => {
		if (!show || mode !== "stomp" || (!directLoader && !controller) || dead || !slotKey) return;
		const iframe = iframeRef.current;
		if (!iframe) return;
		setFilled(false);
		const target = buildAdFrameUrl({ slots: slotKey.split(","), maxWidth, tag });
		if (directLoader) {
			let cancelled = false;
			void mountDirectAdFrame(directLoader, iframe, target)
				.then(frame => {
					if (cancelled) {
						frame.destroy();
						return;
					}
					directFrameRef.current = frame;
				})
				.catch(() => {
					if (!cancelled) setDead(true);
				});
			return () => {
				cancelled = true;
				directFrameRef.current?.destroy();
				directFrameRef.current = null;
			};
		}
		if (!controller) return;
		if (stFrameRef.current?.element !== iframe) {
			stFrameRef.current = controller.createFrame(iframe);
		}
		void stFrameRef.current.go(target).catch(() => setDead(true));
	}, [show, mode, directLoader, controller, slotKey, maxWidth, tag, dead]);

	useEffect(() => {
		if (!frameId || mode !== "stomp") return;
		const onMessage = (event: MessageEvent) => {
			const data = event.data as { __frAd?: boolean; frameId?: string; tag?: string; state?: string } | null;
			if (!data || data.__frAd !== true || data.frameId !== frameId || data.tag !== tag) return;
			if (data.state === "playing") setFilled(true);
			else if (data.state === "empty" || data.state === "error") {
				setFilled(false);
				setDead(true);
			}
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [frameId, tag, mode]);

	if (!show || mode !== "stomp" || dead) return null;
	return (
		<div className={`relative flex-1 w-full min-h-[600px] overflow-hidden ${className}`} style={{ width: maxWidth }}>
			<iframe ref={iframeRef} className={`w-full h-full border-0 block bg-transparent transition-opacity duration-200 ${filled ? "opacity-100" : "opacity-0 pointer-events-none"}`} style={{ colorScheme: "dark", background: "transparent" }} />
		</div>
	);
};

/**
 * One box ad at the bottom of the tab list, shown only while the tabs leave room for it: as tabs fill the
 * list it goes away, so it never pushes a tab out of view. Scaled down to the list's width. Uses RevIQ's
 * mobile unit (300×250); RevIQ's tag adds and removes its slot as the box comes and goes.
 */
const MAX_TABS_AD_SCALE = 0.8;
const TABS_AD_WIDTH = 300;
const TABS_AD_HEIGHT = 250;

export const TabsAd = ({ enabled }: { enabled: boolean }) => {
	const ref = useRef<HTMLDivElement>(null);
	const show = useShowAds();
	// In STomp fallback mode, SideAd + RewardedAdOverlay already host proxied RevIQ frames; skip spawning
	// a third concurrent proxied Prebid+GPT iframe inside the tab list.
	const mode = useAdStompStore(state => state.mode);
	const [scale, setScale] = useState<number | null>(null);

	useEffect(() => {
		const el = ref.current;
		const list = el?.parentElement;
		if (!el || !list || !enabled || !show || mode !== "direct") {
			setScale(null);
			return;
		}
		let raf = 0;
		const measure = () => {
			raf = 0;
			const fit = Math.min(MAX_TABS_AD_SCALE, (list.clientWidth - 16) / TABS_AD_WIDTH);
			// Where the tabs end; the list is the offset parent, so scrolling doesn't move this.
			let tabsEnd = 0;
			for (const child of list.children) {
				if (child !== el) tabsEnd = Math.max(tabsEnd, (child as HTMLElement).offsetTop + (child as HTMLElement).offsetHeight);
			}
			const room = list.clientHeight - tabsEnd - 16;
			setScale(fit >= 0.65 && room >= TABS_AD_HEIGHT * fit ? fit : null);
		};
		const schedule = () => {
			if (!raf) raf = window.requestAnimationFrame(measure);
		};
		measure();
		const resize = new ResizeObserver(schedule);
		resize.observe(list);
		// Watch direct tab children only (not subtree mutations inside tabs or the ad iframe).
		const mutation = new MutationObserver(schedule);
		mutation.observe(list, { childList: true });
		return () => {
			if (raf) window.cancelAnimationFrame(raf);
			resize.disconnect();
			mutation.disconnect();
		};
	}, [enabled, show, mode]);

	return (
		<div ref={ref} className={scale ? "flex justify-center shrink-0 mt-auto" : "hidden"}>
			{scale && (
				<div className="overflow-hidden rounded-lg" style={{ width: TABS_AD_WIDTH * scale, height: TABS_AD_HEIGHT * scale }}>
					<div style={{ transform: `scale(${scale})`, transformOrigin: "top left", width: TABS_AD_WIDTH, height: TABS_AD_HEIGHT }}>
						<RevSlot name="mobile-unit-tabs" maxWidth={TABS_AD_WIDTH} />
					</div>
				</div>
			)}
		</div>
	);
};

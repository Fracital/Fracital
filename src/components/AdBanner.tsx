import { useEffect, useId, useRef, useState } from "react";
import { getMe } from "../libs/auth";
import { IS_FIREFOX, IS_LOW_SPEC } from "../libs/device";
import { useAdFreeNow } from "../libs/rewarded-ad";
import { buildAdFrameUrl, startAdTransportProbe, useAdStompStore } from "../libs/stompAds";
import type { StompFrame } from "../libs/stompEngine";

/**
 * Direct-first, STomp-fallback RevIQ display ads:
 * - On unblocked residential networks, RevIQ loads directly from the user's
 *   real IP with zero proxy/WARP detection.
 * - When js.rev.iq or GPT is blocked by a school filter or adblocker,
 *   startAdTransportProbe() flips mode to "stomp" and every slot loads via
 *   the dedicated STomp ad controller (adblock: false, obfuscateDom: true,
 *   0xE5 transparent HTTP/S).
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

const slotDimensions = (name: string, maxWidth?: number) => {
	if (name.endsWith("-2")) return { width: Math.min(maxWidth ?? 300, 300), height: 600 };
	if (name === "video") return { width: maxWidth ?? 360, height: 210 };
	return { width: maxWidth ? Math.min(maxWidth, 300) : 300, height: 250 };
};

// Stagger STomp ad iframe navigations so multiple RevSlot instances never boot
// df.js + js.rev.iq + Prebid + GPT + obfuscateCSS() on the main thread at once
// (prevents multi-second UI freezes on Firefox's single content process).
let stompSlotQueueIndex = 0;
const STOMP_SLOT_FIRST_DELAY_MS = IS_FIREFOX || IS_LOW_SPEC ? 600 : 150;
const STOMP_SLOT_STEP_MS = IS_FIREFOX || IS_LOW_SPEC ? 1800 : 900;

export const RevSlot = ({ name, className = "", maxWidth, onFilled }: { name: string; className?: string; maxWidth?: number; onFilled?: () => void }) => {
	const show = useShowAds();
	const mode = useAdStompStore(state => state.mode);
	const controller = useAdStompStore(state => state.controller);
	const frameId = useAdStompStore(state => state.frameId);
	const directRef = useRef<HTMLDivElement>(null);
	const iframeRef = useRef<HTMLIFrameElement>(null);
	const stFrameRef = useRef<StompFrame | null>(null);
	const [stompFilled, setStompFilled] = useState(false);
	const [stompDead, setStompDead] = useState(false);
	const rawId = useId();
	const tag = `s-${rawId.replace(/[^a-z0-9]/gi, "")}`;

	useEffect(() => {
		if (show) startAdTransportProbe();
	}, [show]);

	// Direct mode: let RevIQ fill the div directly, destroying any oversized slot.
	useEffect(() => {
		if (mode !== "direct") return;
		const el = directRef.current;
		if (!el || !show) return;
		const frames = () => [...el.querySelectorAll("iframe, video")].filter(frame => (frame as HTMLElement).offsetWidth > 0 && (frame as HTMLElement).offsetHeight > 0);
		const tooWide = () => !!maxWidth && frames().some(frame => (frame as HTMLElement).offsetWidth > maxWidth);
		const gt = window.googletag;
		let gptSlot: Parameters<NonNullable<typeof gt>["destroySlots"]>[0][number] | null = null;
		const dropOversized = () => {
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
		const onRender = (e: { slot: Parameters<NonNullable<typeof gt>["destroySlots"]>[0][number] & { getSlotElementId: () => string }; isEmpty?: boolean; size?: number[] | string | null }) => {
			const target = document.getElementById(e.slot.getSlotElementId());
			if (!target || (target !== el && !el.contains(target))) return;
			gptSlot = e.slot;
			const width = Array.isArray(e.size) ? e.size[0] : 0;
			if (!e.isEmpty && maxWidth && width > maxWidth) dropOversized();
			else if (!e.isEmpty) onFilled?.();
		};
		gt?.cmd.push(() => gt.pubads().addEventListener("slotRenderEnded", onRender));
		let watchRaf = 0;
		const watch = new MutationObserver(() => {
			if (watchRaf) return;
			watchRaf = window.requestAnimationFrame(() => {
				watchRaf = 0;
				if (tooWide()) dropOversized();
				else if (frames().length) onFilled?.();
			});
		});
		watch.observe(el, { childList: true, subtree: true, attributes: true, attributeFilter: ["width", "style"] });
		return () => {
			if (watchRaf) window.cancelAnimationFrame(watchRaf);
			watch.disconnect();
			gt?.cmd.push(() => gt.pubads().removeEventListener("slotRenderEnded", onRender));
			dropOversized();
		};
	}, [show, mode, maxWidth, onFilled]);

	// STomp fallback mode: keep the iframe at full slot size (never 0x0) so RevIQ/GPT
	// IntersectionObserver triggers bids, while keeping opacity-0 until a creative renders
	// so Chromium never flashes a white box during iframe navigation. Stagger each slot
	// so multiple STomp ad frames never freeze the main thread on initial open.
	const staggerIndexRef = useRef<number | null>(null);
	useEffect(() => {
		if (!show || mode !== "stomp" || !controller || stompDead) return;
		const iframe = iframeRef.current;
		if (!iframe) return;
		if (stFrameRef.current?.element !== iframe) {
			stFrameRef.current = controller.createFrame(iframe);
		}
		if (staggerIndexRef.current === null) {
			staggerIndexRef.current = stompSlotQueueIndex++;
		}
		setStompFilled(false);
		const target = buildAdFrameUrl({ slot: name, maxWidth, tag });
		const delay = STOMP_SLOT_FIRST_DELAY_MS + Math.min(staggerIndexRef.current, 4) * STOMP_SLOT_STEP_MS;
		const timer = window.setTimeout(() => {
			void stFrameRef.current?.go(target).catch(() => setStompDead(true));
		}, delay);
		return () => window.clearTimeout(timer);
	}, [show, mode, controller, name, maxWidth, tag, stompDead]);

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
				setStompDead(true);
			}
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [onFilled, frameId, tag, mode]);

	if (!show) return null;
	if (mode === "stomp") {
		if (stompDead) return null;
		const dims = slotDimensions(name, maxWidth);
		return (
			<div key="stomp" className={`relative flex justify-center overflow-hidden ${className}`} style={{ width: dims.width, height: dims.height }}>
				<iframe ref={iframeRef} className={`border-0 block bg-transparent transition-opacity duration-200 ${stompFilled ? "opacity-100" : "opacity-0 pointer-events-none"}`} style={{ width: dims.width, height: dims.height, colorScheme: "dark", background: "transparent" }} />
			</div>
		);
	}
	return <div key="rev" ref={directRef} data-ad={name} className={className} />;
};

/**
 * Batched STomp sidebar stack: loads js.rev.iq + GPT + Prebid ONCE inside a single
 * STomp iframe for all sidebar slots (4x faster than spawning one iframe per slot),
 * staying opacity-0 until a creative renders so there is never a white flash.
 */
export const RevSlotStack = ({ slots, maxWidth = 300, className = "" }: { slots: readonly string[]; maxWidth?: number; className?: string }) => {
	const show = useShowAds();
	const mode = useAdStompStore(state => state.mode);
	const controller = useAdStompStore(state => state.controller);
	const frameId = useAdStompStore(state => state.frameId);
	const iframeRef = useRef<HTMLIFrameElement>(null);
	const stFrameRef = useRef<StompFrame | null>(null);
	const [filled, setFilled] = useState(false);
	const [dead, setDead] = useState(false);
	const rawId = useId();
	const tag = `st-${rawId.replace(/[^a-z0-9]/gi, "")}`;
	const slotKey = slots.join(",");

	useEffect(() => {
		if (show) startAdTransportProbe();
	}, [show]);

	useEffect(() => {
		if (!show || mode !== "stomp" || !controller || dead || !slotKey) return;
		const iframe = iframeRef.current;
		if (!iframe) return;
		if (stFrameRef.current?.element !== iframe) {
			stFrameRef.current = controller.createFrame(iframe);
		}
		setFilled(false);
		const target = buildAdFrameUrl({ slots: slotKey.split(","), maxWidth, tag });
		void stFrameRef.current.go(target).catch(() => setDead(true));
	}, [show, mode, controller, slotKey, maxWidth, tag, dead]);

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
 * list it goes away, so it never pushes a tab out of view. Scaled down to the list's width.
 */
const MAX_TABS_AD_SCALE = 0.8;
const TABS_AD_WIDTH = 300;
const TABS_AD_HEIGHT = 250;

export const TabsAd = ({ enabled }: { enabled: boolean }) => {
	const ref = useRef<HTMLDivElement>(null);
	const show = useShowAds();
	const [scale, setScale] = useState<number | null>(null);

	useEffect(() => {
		const el = ref.current;
		const list = el?.parentElement;
		if (!el || !list || !enabled || !show) {
			setScale(null);
			return;
		}
		let raf = 0;
		const measure = () => {
			raf = 0;
			const fit = Math.min(MAX_TABS_AD_SCALE, (list.clientWidth - 16) / TABS_AD_WIDTH);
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
	}, [enabled, show]);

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

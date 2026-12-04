import { useEffect, useId, useRef, useState } from "react";
import { getMe } from "../libs/auth";
import { useAdFreeNow } from "../libs/rewarded-ad";
import { buildAdFrameUrl, startAdTransportProbe, switchAdsToStomp, useAdStompStore } from "../libs/stompAds";
import type { StompFrame } from "../libs/stompEngine";

/**
 * Direct-first, STomp-fallback display ads:
 * - On unblocked residential networks, RevIQ (and Adsterra fallback) load
 *   directly from the user's real IP with zero proxy/WARP detection.
 * - When js.rev.iq or GPT is blocked by a school filter or adblocker,
 *   startAdTransportProbe() flips mode to "stomp" and every slot loads via
 *   the dedicated STomp ad controller (adblock: false, obfuscateDom: true).
 */

declare global {
	interface Window {
		atOptions?: { key: string; format: string; height: number; width: number; params: Record<string, unknown> };
	}
}

export const AD_UNITS = {
	/** The box at the bottom of the tab list (TabsAd). */
	box: { key: "6c1a75f91a19fdf2a7d7e1a89f1c01f7", width: 300, height: 250 },
	/** Left side panel skyscraper. */
	side: { key: "fe947f7abf51a66ed8afa76cb5589d69", width: 160, height: 600 },
} as const;

type Unit = (typeof AD_UNITS)[keyof typeof AD_UNITS];

const START_DELAY_MS = 3000;
const REV_FILL_MS = 8000;

let queue: Promise<void> = new Promise<void>(resolve => {
	const start = () =>
		window.setTimeout(async () => {
			await window.appReady?.catch(() => undefined);
			if (window.requestIdleCallback) window.requestIdleCallback(() => resolve(), { timeout: 3000 });
			else resolve();
		}, START_DELAY_MS);
	if (document.readyState === "complete") start();
	else window.addEventListener("load", start, { once: true });
});

function loadDirectAd(container: HTMLElement, unit: Unit): Promise<void> {
	queue = queue.then(
		() =>
			new Promise<void>(resolve => {
				if (!container.isConnected) return resolve();
				container.replaceChildren();
				window.atOptions = { key: unit.key, format: "iframe", height: unit.height, width: unit.width, params: {} };
				const script = document.createElement("script");
				script.src = `https://www.highrevenueformat.com/${unit.key}/invoke.js`;
				const done = () => resolve();
				script.onload = done;
				script.onerror = () => {
					switchAdsToStomp();
					done();
				};
				window.setTimeout(done, 8000);
				container.appendChild(script);
			}),
	);
	return queue;
}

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

interface AdBannerProps {
	unit?: Unit;
	className?: string;
	/** Reload the ad every random [min, max] minutes. */
	refreshMinutes?: [number, number];
}

export const AdBanner = ({ unit = AD_UNITS.box, className = "", refreshMinutes }: AdBannerProps) => {
	const containerRef = useRef<HTMLDivElement>(null);
	const iframeRef = useRef<HTMLIFrameElement>(null);
	const stFrameRef = useRef<StompFrame | null>(null);
	const show = useShowAds();
	const mode = useAdStompStore(state => state.mode);
	const controller = useAdStompStore(state => state.controller);
	const [cycle, setCycle] = useState(0);

	useEffect(() => {
		if (show) startAdTransportProbe();
	}, [show]);

	useEffect(() => {
		if (!show || mode !== "direct") return;
		const container = containerRef.current;
		if (!container) return;
		let timer = 0;
		let alive = true;
		const run = () => {
			void loadDirectAd(container, unit);
			if (refreshMinutes) {
				const [min, max] = refreshMinutes;
				const ms = (min + Math.random() * (max - min)) * 60_000;
				timer = window.setTimeout(() => alive && run(), ms);
			}
		};
		run();
		return () => {
			alive = false;
			window.clearTimeout(timer);
			container.replaceChildren();
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [show, mode, unit.key]);

	useEffect(() => {
		if (!show || mode !== "stomp" || !controller) return;
		const iframe = iframeRef.current;
		if (!iframe) return;
		if (stFrameRef.current?.element !== iframe) {
			stFrameRef.current = controller.createFrame(iframe);
		}
		void stFrameRef.current.go(buildAdFrameUrl({ fallback: unit })).catch(() => undefined);

		if (!refreshMinutes) return;
		const [min, max] = refreshMinutes;
		const ms = (min + Math.random() * (max - min)) * 60_000;
		const timer = window.setTimeout(() => setCycle(c => c + 1), ms);
		return () => window.clearTimeout(timer);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [show, mode, controller, unit.key, cycle]);

	if (!show) return null;
	if (mode === "stomp") {
		return (
			<div className={`flex items-center justify-center shrink-0 overflow-hidden ${className}`} style={{ width: unit.width, height: unit.height }}>
				<iframe ref={iframeRef} className="w-full h-full border-0 block bg-transparent" style={{ colorScheme: "dark", background: "transparent" }} />
			</div>
		);
	}
	return <div ref={containerRef} className={`flex items-center justify-center shrink-0 overflow-hidden ${className}`} style={{ width: unit.width, height: unit.height }} />;
};

const slotDimensions = (name: string, fallback?: Unit, maxWidth?: number) => {
	if (name.endsWith("-2")) return { width: Math.min(maxWidth ?? 300, 300), height: 600 };
	if (name === "video") return { width: maxWidth ?? 360, height: 210 };
	const w = fallback?.width ?? 300;
	const h = fallback?.height ?? 250;
	return { width: maxWidth ? Math.min(maxWidth, w) : w, height: h };
};

export const RevSlot = ({ name, className = "", fallback, maxWidth, onFilled }: { name: string; className?: string; fallback?: Unit; maxWidth?: number; onFilled?: () => void }) => {
	const show = useShowAds();
	const mode = useAdStompStore(state => state.mode);
	const controller = useAdStompStore(state => state.controller);
	const frameId = useAdStompStore(state => state.frameId);
	const directRef = useRef<HTMLDivElement>(null);
	const iframeRef = useRef<HTMLIFrameElement>(null);
	const stFrameRef = useRef<StompFrame | null>(null);
	const [failed, setFailed] = useState(false);
	const [stompFilled, setStompFilled] = useState(false);
	const [stompDead, setStompDead] = useState(false);
	const rawId = useId();
	const tag = `s-${rawId.replace(/[^a-z0-9]/gi, "")}`;

	useEffect(() => {
		if (show) startAdTransportProbe();
	}, [show]);

	// Direct mode: let RevIQ fill the div directly, falling back to Adsterra if empty or too wide.
	useEffect(() => {
		if (mode !== "direct") return;
		const el = directRef.current;
		if (!el || !show || failed) return;
		const frames = () => [...el.querySelectorAll("iframe, video")].filter(frame => (frame as HTMLElement).offsetWidth > 0 && (frame as HTMLElement).offsetHeight > 0);
		const tooWide = () => !!maxWidth && frames().some(frame => (frame as HTMLElement).offsetWidth > maxWidth);
		const gt = window.googletag;
		let gptSlot: Parameters<NonNullable<typeof gt>["destroySlots"]>[0][number] | null = null;
		const fail = () => {
			if (!fallback) return;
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
			setFailed(true);
		};
		const onRender = (e: { slot: Parameters<NonNullable<typeof gt>["destroySlots"]>[0][number] & { getSlotElementId: () => string }; isEmpty?: boolean; size?: number[] | string | null }) => {
			const target = document.getElementById(e.slot.getSlotElementId());
			if (!target || (target !== el && !el.contains(target))) return;
			gptSlot = e.slot;
			const width = Array.isArray(e.size) ? e.size[0] : 0;
			if (e.isEmpty || (maxWidth && width > maxWidth)) fail();
			else onFilled?.();
		};
		gt?.cmd.push(() => gt.pubads().addEventListener("slotRenderEnded", onRender));
		const timer = fallback
			? window.setTimeout(() => {
					if (!frames().length || tooWide()) fail();
				}, REV_FILL_MS)
			: 0;
		const watch = new MutationObserver(() => {
			if (tooWide()) fail();
			else if (frames().length) onFilled?.();
		});
		watch.observe(el, { childList: true, subtree: true, attributes: true, attributeFilter: ["width", "style"] });
		return () => {
			window.clearTimeout(timer);
			watch.disconnect();
			gt?.cmd.push(() => gt.pubads().removeEventListener("slotRenderEnded", onRender));
		};
	}, [show, mode, fallback, failed, maxWidth, onFilled]);

	// STomp fallback mode: load the slot inside the proxied STomp frame, staying hidden until filled so unfilled/errored slots never show white boxes.
	useEffect(() => {
		if (!show || mode !== "stomp" || !controller || stompDead) return;
		const iframe = iframeRef.current;
		if (!iframe) return;
		if (stFrameRef.current?.element !== iframe) {
			stFrameRef.current = controller.createFrame(iframe);
		}
		setStompFilled(false);
		const target = buildAdFrameUrl({ slot: name, fallback, maxWidth, tag });
		void stFrameRef.current.go(target).catch(() => setStompDead(true));
		const giveUp = window.setTimeout(() => {
			setStompFilled(prev => {
				if (!prev) setStompDead(true);
				return prev;
			});
		}, 15_000);
		return () => window.clearTimeout(giveUp);
	}, [show, mode, controller, name, fallback, maxWidth, tag, stompDead]);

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
		const dims = slotDimensions(name, fallback, maxWidth);
		return (
			<div
				key="stomp"
				className={`relative flex justify-center overflow-hidden ${stompFilled ? className : "h-0 w-0 opacity-0 pointer-events-none"}`}
				style={stompFilled ? { width: dims.width, height: dims.height } : undefined}
			>
				<iframe
					ref={iframeRef}
					className="border-0 block bg-transparent"
					style={{ width: dims.width, height: dims.height, colorScheme: "dark", background: "transparent" }}
				/>
			</div>
		);
	}
	if (failed && fallback) {
		return (
			<div key="fallback" className={`flex justify-center ${className}`}>
				<AdBanner unit={fallback} refreshMinutes={[5, 10]} className="rounded-lg" />
			</div>
		);
	}
	return <div key="rev" ref={directRef} data-ad={name} className={className} />;
};

/**
 * One box ad at the bottom of the tab list, shown only while the tabs leave room for it: as tabs fill the
 * list it goes away, so it never pushes a tab out of view. Scaled down to the list's width.
 */
const MAX_TABS_AD_SCALE = 0.8;

export const TabsAd = ({ enabled }: { enabled: boolean }) => {
	const unit = AD_UNITS.box;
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
		const measure = () => {
			const fit = Math.min(MAX_TABS_AD_SCALE, (list.clientWidth - 16) / unit.width);
			let tabsEnd = 0;
			for (const child of list.children) {
				if (child !== el) tabsEnd = Math.max(tabsEnd, (child as HTMLElement).offsetTop + (child as HTMLElement).offsetHeight);
			}
			const room = list.clientHeight - tabsEnd - 16;
			setScale(fit >= 0.65 && room >= unit.height * fit ? fit : null);
		};
		measure();
		const resize = new ResizeObserver(measure);
		resize.observe(list);
		const mutation = new MutationObserver(measure);
		mutation.observe(list, { childList: true, subtree: true });
		return () => {
			resize.disconnect();
			mutation.disconnect();
		};
	}, [enabled, show, unit]);

	return (
		<div ref={ref} className={scale ? "flex justify-center shrink-0 mt-auto" : "hidden"}>
			{scale && (
				<div className="overflow-hidden rounded-lg" style={{ width: unit.width * scale, height: unit.height * scale }}>
					<div style={{ transform: `scale(${scale})`, transformOrigin: "top left", width: unit.width, height: unit.height }}>
						<RevSlot name="mobile-unit-tabs" fallback={unit} maxWidth={unit.width} />
					</div>
				</div>
			)}
		</div>
	);
};

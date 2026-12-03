import { useEffect, useId, useRef, useState } from "react";
import { getMe } from "../libs/auth";
import { useAdFreeNow } from "../libs/rewarded-ad";
import { bootAdStomp, buildAdFrameUrl, useAdStompStore } from "../libs/stompAds";
import type { StompFrame } from "../libs/stompEngine";

/**
 * All display ads (RevIQ slots and Adsterra fallbacks) load inside proxied
 * STomp frames via the dedicated ad controller (src/libs/stompAds.ts), so
 * every ad network request travels through STomp with X-Real-IP and never
 * hits blocked ad domains directly from the outer page.
 */

export const AD_UNITS = {
	/** The box at the bottom of the tab list (TabsAd). */
	box: { key: "6c1a75f91a19fdf2a7d7e1a89f1c01f7", width: 300, height: 250 },
	/** Left side panel skyscraper. */
	side: { key: "fe947f7abf51a66ed8afa76cb5589d69", width: 160, height: 600 },
} as const;

type Unit = (typeof AD_UNITS)[keyof typeof AD_UNITS];

/** Delay after page load before booting the STomp ad controller so it never slows app startup. */
const START_DELAY_MS = 2500;

let bootStarted = false;
function scheduleAdStompBoot() {
	if (bootStarted || typeof window === "undefined") return;
	bootStarted = true;
	const start = () =>
		window.setTimeout(async () => {
			await window.appReady?.catch(() => undefined);
			const run = () => void bootAdStomp().catch(() => undefined);
			if (window.requestIdleCallback) window.requestIdleCallback(run, { timeout: 3000 });
			else run();
		}, START_DELAY_MS);
	if (document.readyState === "complete") start();
	else window.addEventListener("load", start, { once: true });
}

// Last known premium state in this browser, so ads start loading with the app instead of after the
// account request (which waits for the app to boot); premium accounts are hidden from the first frame.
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

/** Standalone Adsterra unit loaded through STomp. */
export const AdBanner = ({ unit = AD_UNITS.box, className = "", refreshMinutes }: AdBannerProps) => {
	const iframeRef = useRef<HTMLIFrameElement>(null);
	const stFrameRef = useRef<StompFrame | null>(null);
	const show = useShowAds();
	const controller = useAdStompStore(state => state.controller);
	const [cycle, setCycle] = useState(0);

	useEffect(() => {
		if (show) scheduleAdStompBoot();
	}, [show]);

	useEffect(() => {
		if (!show || !controller) return;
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
	}, [show, controller, unit.key, cycle]);

	if (!show) return null;
	return (
		<div className={`flex items-center justify-center shrink-0 overflow-hidden ${className}`} style={{ width: unit.width, height: unit.height }}>
			<iframe ref={iframeRef} className="w-full h-full border-0 block" />
		</div>
	);
};

const slotDimensions = (name: string, fallback?: Unit, maxWidth?: number) => {
	if (name.endsWith("-2")) return { width: Math.min(maxWidth ?? 300, 300), height: 600 };
	if (name === "video") return { width: maxWidth ?? 360, height: 210 };
	const w = fallback?.width ?? 300;
	const h = fallback?.height ?? 250;
	return { width: maxWidth ? Math.min(maxWidth, w) : w, height: h };
};

/**
 * A RevIQ slot loaded through STomp (/_/v?slot=<name>). When a `fallback`
 * unit is given, the proxied frame itself falls back to Adsterra inside STomp
 * if RevIQ returns empty, times out after 8 s, or sends a creative wider than
 * `maxWidth`. Hidden for premium accounts and during an earned ad-free hour.
 */
export const RevSlot = ({
	name,
	className = "",
	fallback,
	maxWidth,
	onFilled,
}: {
	name: string;
	className?: string;
	fallback?: Unit;
	maxWidth?: number;
	onFilled?: () => void;
}) => {
	const show = useShowAds();
	const controller = useAdStompStore(state => state.controller);
	const frameId = useAdStompStore(state => state.frameId);
	const iframeRef = useRef<HTMLIFrameElement>(null);
	const stFrameRef = useRef<StompFrame | null>(null);
	const rawId = useId();
	const tag = `s-${rawId.replace(/[^a-z0-9]/gi, "")}`;

	useEffect(() => {
		if (show) scheduleAdStompBoot();
	}, [show]);

	useEffect(() => {
		if (!show || !controller) return;
		const iframe = iframeRef.current;
		if (!iframe) return;
		if (stFrameRef.current?.element !== iframe) {
			stFrameRef.current = controller.createFrame(iframe);
		}
		const target = buildAdFrameUrl({ slot: name, fallback, maxWidth, tag });
		void stFrameRef.current.go(target).catch(() => undefined);
	}, [show, controller, name, fallback, maxWidth, tag]);

	useEffect(() => {
		if (!onFilled || !frameId) return;
		const onMessage = (event: MessageEvent) => {
			const data = event.data as { __frAd?: boolean; frameId?: string; tag?: string; state?: string } | null;
			if (!data || data.__frAd !== true || data.frameId !== frameId || data.tag !== tag) return;
			if (data.state === "playing") onFilled();
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [onFilled, frameId, tag]);

	if (!show) return null;
	const dims = slotDimensions(name, fallback, maxWidth);
	return (
		<div className={`flex justify-center overflow-hidden ${className}`} style={{ width: dims.width, height: dims.height }}>
			<iframe ref={iframeRef} className="w-full h-full border-0 block" />
		</div>
	);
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
			// Where the tabs end; the list is the offset parent, so scrolling doesn't move this.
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
		// Tabs and groups opening, closing and collapsing.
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

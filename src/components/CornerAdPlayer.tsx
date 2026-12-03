import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { XMarkIcon } from "@heroicons/react/24/solid";
import { portalTarget } from "../libs/cloak";
import { useHolyAttr } from "../libs/holy-attr";
import { useMusicAds } from "../libs/music-ads";
import { grantAdFreeHour } from "../libs/rewarded-ad";
import { bootAdStomp, buildAdFrameUrl, useAdStompStore } from "../libs/stompAds";
import type { StompFrame } from "../libs/stompEngine";
import { useShowAds } from "./AdBanner";
import { HolyText } from "./common/HolyText";

/** Delay after app boot before starting the proxied corner video ad so it never slows opening the proxy. */
const BOOT_DELAY_MS = 2500;
/** How long the corner player stays dismissed after the user closes it. */
const DISMISS_COOLDOWN_MS = 10 * 60_000;
/** Quiet pause before loading the next corner ad after one finishes without earning the ad-free hour. */
const RELOAD_COOLDOWN_MS = 3 * 60_000;

interface AdBridgeMessage {
	__frAd?: boolean;
	frameId?: string;
	tag?: string;
	state?: "ready" | "playing" | "granted" | "closed" | "error";
	kind?: string;
	seconds?: number;
}

/**
 * Non-blocking corner video/rewarded ad player loaded through the dedicated
 * STomp ad controller (with X-Real-IP on all ad traffic).
 *
 * Stays invisible until an ad is actually playing so there is no empty box or
 * friction between opening the site and using the proxy.
 */
export function CornerAdPlayer() {
	const showAds = useShowAds();
	const musicBreakActive = useMusicAds(state => state.breakUntil > 0);
	const controller = useAdStompStore(state => state.controller);
	const frameId = useAdStompStore(state => state.frameId);

	const iframeRef = useRef<HTMLIFrameElement>(null);
	const stFrameRef = useRef<StompFrame | null>(null);
	const [playing, setPlaying] = useState(false);
	const [dismissed, setDismissed] = useState(false);
	const [cycle, setCycle] = useState(0);

	const { ref: closeRef, placeholder: closeAttrs } = useHolyAttr({ title: "Close ad", "aria-label": "Close ad" });

	// Boot the dedicated STomp ad controller lazily after app startup.
	useEffect(() => {
		if (!showAds || dismissed) return;
		let alive = true;
		let timer = 0;
		const start = () => {
			timer = window.setTimeout(async () => {
				await window.appReady?.catch(() => undefined);
				if (!alive) return;
				const run = () => {
					if (!alive) return;
					void bootAdStomp().catch(() => undefined);
				};
				if (window.requestIdleCallback) window.requestIdleCallback(run, { timeout: 3000 });
				else run();
			}, BOOT_DELAY_MS);
		};
		if (document.readyState === "complete") start();
		else window.addEventListener("load", start, { once: true });
		return () => {
			alive = false;
			window.clearTimeout(timer);
		};
	}, [showAds, dismissed]);

	// Re-arm after user dismiss.
	useEffect(() => {
		if (!dismissed) return;
		const t = window.setTimeout(() => {
			setDismissed(false);
			setCycle(c => c + 1);
		}, DISMISS_COOLDOWN_MS);
		return () => window.clearTimeout(t);
	}, [dismissed]);

	// Navigate the STomp frame to the lightweight RevIQ corner ad page.
	useEffect(() => {
		if (!showAds || dismissed || !controller) return;
		const iframe = iframeRef.current;
		if (!iframe) return;
		if (stFrameRef.current?.element !== iframe) {
			stFrameRef.current = controller.createFrame(iframe);
		}
		setPlaying(false);
		const target = buildAdFrameUrl({ tag: "corner" });
		void stFrameRef.current.go(target).catch(() => undefined);
	}, [showAds, dismissed, controller, cycle]);

	// Listen for lifecycle messages from the STomp pre-hook bridge inside the ad frame.
	useEffect(() => {
		if (!frameId) return;
		let retryTimer = 0;
		const onMessage = (event: MessageEvent) => {
			const data = event.data as AdBridgeMessage | null;
			if (!data || data.__frAd !== true || data.frameId !== frameId || data.tag !== "corner") return;
			if (data.state === "playing") {
				setPlaying(true);
			} else if (data.state === "granted") {
				grantAdFreeHour();
				setPlaying(false);
			} else if (data.state === "closed") {
				setPlaying(false);
				window.clearTimeout(retryTimer);
				retryTimer = window.setTimeout(() => setCycle(c => c + 1), RELOAD_COOLDOWN_MS);
			}
		};
		window.addEventListener("message", onMessage);
		return () => {
			window.removeEventListener("message", onMessage);
			window.clearTimeout(retryTimer);
		};
	}, [frameId]);

	if (!showAds || dismissed) return null;

	const visible = playing && !musicBreakActive;

	return createPortal(
		<div
			className={`fixed bottom-4 right-4 z-40 w-[320px] rounded-2xl bg-(--secondary) text-(--text-primary) shadow-[0_8px_32px_#00000080] overflow-hidden border border-[#ffffff14] transition-opacity duration-300 ${
				visible ? "opacity-100 pointer-events-auto" : "opacity-0 pointer-events-none"
			}`}
		>
			<div className="flex items-center justify-between px-3 py-1.5 bg-[#00000030] border-b border-[#ffffff0f]">
				<HolyText className="text-[11px] font-medium text-(--text-secondary)" text="Sponsored" />
				<button
					ref={closeRef}
					type="button"
					{...closeAttrs}
					className="flex items-center justify-center size-5 rounded-md text-(--text-secondary) hover:text-(--text-primary) hover:bg-[#ffffff18] duration-150"
					onClick={() => {
						setPlaying(false);
						setDismissed(true);
					}}
				>
					<XMarkIcon className="size-3.5" />
				</button>
			</div>
			<div className="relative w-[320px] h-[196px] bg-[#141418]">
				<iframe ref={iframeRef} className="w-full h-full border-0 block" />
			</div>
		</div>,
		portalTarget(),
	);
}

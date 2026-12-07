import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { XMarkIcon } from "@heroicons/react/24/solid";
import { portalTarget } from "../libs/cloak";
import { IS_FIREFOX, IS_LOW_SPEC } from "../libs/device";
import { useHolyAttr } from "../libs/holy-attr";
import { useMusicAds } from "../libs/music-ads";
import { grantAdFreeHour } from "../libs/rewarded-ad";
import { buildAdFrameUrl, startAdTransportProbe, useAdStompStore } from "../libs/stompAds";
import type { StompFrame } from "../libs/stompEngine";
import { useShowAds } from "./AdBanner";
import { HolyText } from "./common/HolyText";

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
 * Non-blocking corner video/rewarded ad player.
 *
 * Direct-first: renders a compact corner video slot directly on residential
 * networks so no proxy/WARP detection fires, and switches to the STomp +
 * obfuscateDom frame (/_/v?t=corner) automatically when js.rev.iq is blocked.
 * Stays invisible until an ad is actually playing so there is zero friction
 * between opening the site and using the proxy.
 */
export function CornerAdPlayer() {
	const showAds = useShowAds();
	const musicBreakActive = useMusicAds(state => state.breakUntil > 0);
	const mode = useAdStompStore(state => state.mode);
	const controller = useAdStompStore(state => state.controller);
	const frameId = useAdStompStore(state => state.frameId);

	const directSlotRef = useRef<HTMLDivElement>(null);
	const iframeRef = useRef<HTMLIFrameElement>(null);
	const stFrameRef = useRef<StompFrame | null>(null);
	const [playing, setPlaying] = useState(false);
	const [dismissed, setDismissed] = useState(false);
	const [cycle, setCycle] = useState(0);

	const { ref: closeRef, placeholder: closeAttrs } = useHolyAttr({ title: "Close ad", "aria-label": "Close ad" });

	useEffect(() => {
		if (showAds && !dismissed) startAdTransportProbe();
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

	// Direct mode: watch the corner video slot and fade in only when an ad renders inside it.
	useEffect(() => {
		if (!showAds || dismissed || mode !== "direct") return;
		const el = directSlotRef.current;
		if (!el) return;
		let timer = 0;
		let mo: MutationObserver | null = null;
		const check = () => {
			timer = 0;
			const media = el.querySelector<HTMLElement>("video, iframe");
			if (media && media.offsetWidth > 40 && media.offsetHeight > 40) {
				if (media instanceof HTMLVideoElement) media.muted = true;
				setPlaying(true);
				mo?.disconnect();
			}
		};
		check();
		mo = new MutationObserver(() => {
			if (!timer) timer = window.setTimeout(check, 200);
		});
		mo.observe(el, { childList: true, subtree: true, attributes: true, attributeFilter: ["width", "height", "style"] });
		return () => {
			if (timer) window.clearTimeout(timer);
			mo?.disconnect();
		};
	}, [showAds, dismissed, mode, cycle]);

	// STomp fallback mode: navigate the STomp frame to /_/v?t=corner.
	// Stagger the first boot briefly so visible sidebar slots win CPU and Wisp lanes first.
	useEffect(() => {
		if (!showAds || dismissed || mode !== "stomp" || !controller) return;
		const iframe = iframeRef.current;
		if (!iframe) return;
		if (stFrameRef.current?.element !== iframe) {
			stFrameRef.current = controller.createFrame(iframe);
		}
		setPlaying(false);
		const target = buildAdFrameUrl({ tag: "corner" });
		const delay = cycle === 0 ? (IS_FIREFOX || IS_LOW_SPEC ? 4500 : 2200) : 0;
		const timer = window.setTimeout(() => {
			void stFrameRef.current?.go(target).catch(() => undefined);
		}, delay);
		return () => window.clearTimeout(timer);
	}, [showAds, dismissed, mode, controller, cycle]);

	// Listen for lifecycle messages from the STomp pre-hook bridge inside the ad frame.
	useEffect(() => {
		if (!frameId || mode !== "stomp") return;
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
	}, [frameId, mode]);

	if (!showAds || dismissed) return null;

	const visible = playing && !musicBreakActive;

	return createPortal(
		<div className={`fixed bottom-4 right-4 z-40 w-[320px] rounded-2xl bg-(--secondary) text-(--text-primary) shadow-[0_8px_32px_#00000080] overflow-hidden border border-[#ffffff14] transition-opacity duration-300 ${visible ? "opacity-100 pointer-events-auto" : "opacity-0 pointer-events-none"}`}>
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
			<div className="relative w-[320px] h-[196px] bg-[#141418] flex items-center justify-center overflow-hidden">
				{mode === "stomp" ? (
					<iframe ref={iframeRef} className="w-full h-full border-0 block" />
				) : (
					<div ref={directSlotRef} className="w-full h-full flex items-center justify-center overflow-hidden">
						<div data-ad="video" />
					</div>
				)}
			</div>
		</div>,
		portalTarget(),
	);
}

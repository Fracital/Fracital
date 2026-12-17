import { memo, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { XMarkIcon } from "@heroicons/react/24/solid";
import { portalTarget } from "../libs/cloak";
import { useHolyAttr } from "../libs/holy-attr";
import { useMusicAds } from "../libs/music-ads";
import { scheduleAdTransportProbe, useAdStompStore } from "../libs/stompAds";
import { useShowAds } from "./AdBanner";
import { HolyText } from "./common/HolyText";

/** How long the corner player stays dismissed after the user closes it. */
const DISMISS_COOLDOWN_MS = 10 * 60_000;

/**
 * Non-blocking corner video ad player (direct mode only).
 *
 * In direct mode this shares the page's single RevIQ/GPT instance with zero
 * extra frame cost. In STomp fallback mode it renders nothing so we don't spawn
 * an extra concurrent RevIQ/Prebid/GPT proxied frame on top of SideAd and
 * RewardedAdOverlay.
 */
export const CornerAdPlayer = memo(function CornerAdPlayer() {
	const showAds = useShowAds();
	const musicBreakActive = useMusicAds(state => state.breakUntil > 0);
	const mode = useAdStompStore(state => state.mode);

	const directSlotRef = useRef<HTMLDivElement>(null);
	const [playing, setPlaying] = useState(false);
	const [dismissed, setDismissed] = useState(false);

	const { ref: closeRef, placeholder: closeAttrs } = useHolyAttr({ title: "Close ad", "aria-label": "Close ad" });

	useEffect(() => {
		if (showAds && !dismissed) scheduleAdTransportProbe();
	}, [showAds, dismissed]);

	// Re-arm after user dismiss.
	useEffect(() => {
		if (!dismissed) return;
		const t = window.setTimeout(() => setDismissed(false), DISMISS_COOLDOWN_MS);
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
				// Once active, disconnect so video player progress/style mutations stop forcing layout reflows.
				mo?.disconnect();
				mo = null;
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
	}, [showAds, dismissed, mode]);

	if (!showAds || dismissed || mode !== "direct") return null;

	const visible = playing && !musicBreakActive;

	return createPortal(
		<div
			aria-hidden={!visible}
			inert={!visible}
			className={`fixed bottom-4 right-4 z-40 w-[320px] rounded-2xl bg-(--secondary) text-(--text-primary) shadow-[0_8px_32px_#00000080] overflow-hidden border border-[#ffffff14] transition-opacity duration-300 ${visible ? "opacity-100 pointer-events-auto" : "opacity-0 pointer-events-none"}`}
		>
			<div className="flex items-center justify-between px-3 py-1.5 bg-[#00000030] border-b border-[#ffffff0f]">
				<HolyText className="text-[11px] font-medium text-(--text-secondary)" text="Sponsored" />
				<button
					ref={closeRef}
					type="button"
					{...closeAttrs}
					className="flex items-center justify-center size-5 rounded-md text-(--text-secondary) hover:text-(--text-primary) hover:bg-(--text-primary)/12 cursor-pointer duration-150"
					onClick={() => {
						setPlaying(false);
						setDismissed(true);
					}}
				>
					<XMarkIcon className="size-3.5" />
				</button>
			</div>
			<div className="relative w-[320px] h-[196px] bg-[#141418] flex items-center justify-center overflow-hidden">
				<div ref={directSlotRef} className="w-full h-full flex items-center justify-center overflow-hidden">
					<div data-ad="video" />
				</div>
			</div>
		</div>,
		portalTarget(),
	);
});

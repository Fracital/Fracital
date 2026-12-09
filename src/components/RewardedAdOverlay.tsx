import type { DirectFrame } from "@sysce/stomp/direct";
import { memo, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { portalTarget } from "../libs/cloak";
import { useRewardedAd } from "../libs/rewarded-ad";
import { buildAdFrameUrl, mountDirectAdFrame, useAdStompStore } from "../libs/stompAds";
import { useShowAds } from "./AdBanner";

/**
 * Full-viewport rewarded ad host for proxied fallback mode (e.g. Firefox Strict ETP /
 * SmartBlock GPT shim, uBlock Origin, school filters):
 * - Stays invisible and click-through while loading `js.rev.iq` + real GPT inside the
 *   proxied ad frame so `AD_BRIDGE_PRE_HOOK` can capture `rewardedSlotReady` and expose
 *   it via `useRewardedAd` ("1 hour without ads" in SideAd, MusicAdBreak, and QuickPlayer).
 * - Transitions to a full-screen overlay only while the user is actively watching a
 *   rewarded ad (`showingFrame === true`).
 * - Renders nothing in direct mode (where the top-level page handles rewarded ads directly).
 */
export const RewardedAdOverlay = memo(function RewardedAdOverlay() {
	const showAds = useShowAds();
	const mode = useAdStompStore(state => state.mode);
	const directLoader = useAdStompStore(state => state.directLoader);
	const showingFrame = useRewardedAd(state => state.showingFrame);
	const frameReloads = useRewardedAd(state => state.frameReloads);
	const iframeRef = useRef<HTMLIFrameElement>(null);
	const directFrameRef = useRef<DirectFrame | null>(null);

	const ensureAnchor = (): boolean => {
		try {
			const doc = iframeRef.current?.contentDocument;
			if (!doc?.body || doc.location?.href === "about:blank") return false;
			if (doc.querySelector("[data-av-rewarded='true']")) return true;
			const btn = doc.createElement("button");
			btn.setAttribute("data-av-rewarded", "true");
			btn.setAttribute("aria-hidden", "true");
			btn.tabIndex = -1;
			btn.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none";
			doc.body.appendChild(btn);
			return true;
		} catch {
			return false;
		}
	};

	useEffect(() => {
		if (!showAds || mode !== "stomp" || !directLoader) return;
		const iframe = iframeRef.current;
		if (!iframe) return;
		const target = buildAdFrameUrl({ slot: "rewarded", tag: "rewarded" });
		let cancelled = false;
		const timer = window.setTimeout(
			() => {
				void mountDirectAdFrame(directLoader, iframe, target)
					.then(frame => {
						if (cancelled) {
							frame.destroy();
							return;
						}
						directFrameRef.current = frame;
					})
					.catch(() => undefined);
			},
			frameReloads === 0 ? 1500 : 200,
		);
		return () => {
			cancelled = true;
			window.clearTimeout(timer);
			directFrameRef.current?.destroy();
			directFrameRef.current = null;
		};
	}, [showAds, mode, directLoader, frameReloads]);

	// Clear any frame-held rewarded offer if the host unmounts (e.g. ad-free hour earned).
	useEffect(() => {
		return () => {
			if (window.__heldRewarded?.fromFrame) {
				window.__heldRewarded = null;
				window.dispatchEvent(new Event("rewarded-held"));
			}
		};
	}, [showAds, mode]);

	if (!showAds || mode !== "stomp") return null;

	return createPortal(
		<div aria-hidden={!showingFrame} className={`fixed inset-0 w-screen h-screen transition-opacity duration-200 ${showingFrame ? "z-[100] opacity-100 pointer-events-auto bg-black/75" : "z-0 opacity-0 pointer-events-none"}`}>
			<iframe ref={iframeRef} onLoad={() => void ensureAnchor()} tabIndex={showingFrame ? 0 : -1} className="w-full h-full border-0 block bg-transparent" style={{ colorScheme: "dark", background: "transparent" }} />
		</div>,
		portalTarget(),
	);
});

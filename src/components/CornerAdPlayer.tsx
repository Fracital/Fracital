import { memo, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { XMarkIcon } from "@heroicons/react/24/solid";
import { portalTarget } from "../libs/cloak";
import { useHolyAttr } from "../libs/holy-attr";
import { useMusicAds } from "../libs/music-ads";
import { buildAdFrameUrl, type DirectAdMount, mountDirectAdShadow, scheduleAdTransportProbe, useAdStompStore } from "../libs/stompAds";
import { useShowAds } from "./AdBanner";
import { HolyText } from "./common/HolyText";

/** How long the corner player stays dismissed after the user closes it. */
const DISMISS_COOLDOWN_MS = 10 * 60_000;

/**
 * Non-blocking corner video ad player backed by STomp's isolated VDOM Web Worker
 * (`mountDirectAdShadow`). Stays invisible and click-through until a creative
 * reports `"playing"` so there is never an empty box or main-thread jank.
 */
export const CornerAdPlayer = memo(function CornerAdPlayer() {
	const showAds = useShowAds();
	const musicBreakActive = useMusicAds(state => state.breakUntil > 0);
	const mode = useAdStompStore(state => state.mode);
	const directLoader = useAdStompStore(state => state.directLoader);
	const frameId = useAdStompStore(state => state.frameId);

	const directSlotRef = useRef<HTMLDivElement>(null);
	const shadowHostRef = useRef<HTMLDivElement>(null);
	const directFrameRef = useRef<DirectAdMount | null>(null);
	const [playing, setPlaying] = useState(false);
	const [dismissed, setDismissed] = useState(false);
	const [dead, setDead] = useState(false);
	const rawId = useId();
	const tag = `cr-${rawId.replace(/[^a-z0-9]/gi, "")}`.slice(0, 32);

	const { ref: closeRef, placeholder: closeAttrs } = useHolyAttr({ title: "Close ad", "aria-label": "Close ad" });

	useEffect(() => {
		if (showAds && !dismissed) scheduleAdTransportProbe();
	}, [showAds, dismissed]);

	// Re-arm after user dismiss.
	useEffect(() => {
		if (!dismissed) return;
		const t = window.setTimeout(() => {
			setDead(false);
			setDismissed(false);
		}, DISMISS_COOLDOWN_MS);
		return () => window.clearTimeout(t);
	}, [dismissed]);

	// Worker mode: mount the corner video slot inside an isolated VDOM worker ShadowRoot.
	useEffect(() => {
		if (!showAds || dismissed || dead || mode !== "stomp" || !directLoader) return;
		const host = shadowHostRef.current;
		if (!host) return;
		setPlaying(false);
		const target = buildAdFrameUrl({ slot: "video", maxWidth: 400, tag });
		let cancelled = false;
		const timer = window.setTimeout(() => {
			void mountDirectAdShadow(directLoader, host as unknown as Parameters<typeof mountDirectAdShadow>[1], target)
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
		}, 1800);
		return () => {
			cancelled = true;
			window.clearTimeout(timer);
			directFrameRef.current?.destroy();
			directFrameRef.current = null;
		};
	}, [showAds, dismissed, dead, mode, directLoader, tag]);

	useEffect(() => {
		if (!frameId || mode !== "stomp") return;
		const onMessage = (event: MessageEvent) => {
			const data = event.data as { __frAd?: boolean; frameId?: string; tag?: string; state?: string } | null;
			if (!data || data.__frAd !== true || data.frameId !== frameId || data.tag !== tag) return;
			if (data.state === "playing") {
				setPlaying(true);
			} else if (data.state === "empty" || data.state === "error") {
				setPlaying(false);
				setDead(true);
			}
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [frameId, mode, tag]);

	// Direct mode fallback: watch the corner video slot and fade in only when an ad renders inside it.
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

	if (!showAds || dismissed || mode === "blocked" || (mode === "stomp" && dead)) return null;

	const visible = playing && !musicBreakActive;

	return createPortal(
		<div
			aria-hidden={!visible}
			inert={!visible}
			className={`fixed bottom-4 right-4 z-40 w-[400px] max-w-[calc(100vw-2rem)] rounded-2xl bg-(--secondary) text-(--text-primary) shadow-[0_8px_32px_#00000080] overflow-hidden border border-[#ffffff14] transition-opacity duration-300 ${visible ? "opacity-100 pointer-events-auto" : "opacity-0 pointer-events-none"}`}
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
			<div className="relative w-full aspect-video bg-[#141418] flex items-center justify-center overflow-hidden">
				{mode === "stomp" ? (
					<div ref={shadowHostRef} className="w-full h-full block bg-transparent overflow-hidden" style={{ colorScheme: "dark", background: "transparent" }} />
				) : (
					<div ref={directSlotRef} className="w-full h-full flex items-center justify-center overflow-hidden">
						<div data-ad="video" data-ad-size="400x225" />
					</div>
				)}
			</div>
		</div>,
		portalTarget(),
	);
});

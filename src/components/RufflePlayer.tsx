import { useEffect, useRef, useState } from "react";
import { useSettingsStore } from "../store";
import { HolyText } from "./common/HolyText";

interface RufflePlayerProps {
	src?: string;
	data?: ArrayBuffer;
	className?: string;
	width?: string | number;
	height?: string | number;
	autoplay?: boolean;
	backgroundColor?: string;
	letterbox?: "on" | "off" | "fullscreen";
	unmuteOverlay?: "visible" | "hidden";
	quality?: "low" | "medium" | "high" | "best";
	scale?: "showAll" | "exactFit" | "noBorder" | "noScale";
	allowScriptAccess?: boolean;
	allowNetworking?: "all" | "internal" | "nione";
	volume?: number;
	crispPixels?: boolean;
	title?: string;
	artwork?: string;
	/** Stable virtual SWF filename passed to Ruffle so each game gets isolated SharedObject keys. */
	swfFileName?: string;
	onPlayerReady?: (player: any) => void;
}

/** The Flash player (Ruffle, self-hosted under vendor/flash): loaded the first time a game needs it, not with the page. */
let flashPlayer: Promise<void> | null = null;
const loadFlashPlayer = () =>
	(flashPlayer ??= new Promise<void>((resolve, reject) => {
		const script = document.createElement("script");
		script.src = "/vendor/flash/player.js";
		script.onload = () => resolve();
		script.onerror = () => {
			flashPlayer = null;
			reject(new Error("The Flash player failed to load"));
		};
		document.head.appendChild(script);
	}));

export const RufflePlayer = ({
	src,
	data,
	className = "",
	width = "100%",
	height = "100%",
	autoplay = true,
	backgroundColor = "#000000",
	letterbox = "on",
	unmuteOverlay = "visible",
	quality = "high",
	scale = "showAll",
	allowScriptAccess = false,
	allowNetworking = "all",
	volume = 1,
	crispPixels = false,
	title,
	artwork,
	swfFileName,
	onPlayerReady,
}: RufflePlayerProps) => {
	const containerRef = useRef<HTMLDivElement>(null);
	const playerRef = useRef<any>(null);
	const [error, setError] = useState<string | null>(null);
	const [loading, setLoading] = useState(true);
	const [retryCount, setRetryCount] = useState(0);
	const settings = useSettingsStore(state => state.settings);

	useEffect(() => {
		if (!containerRef.current || (!src && !data)) return;

		const container = containerRef.current;
		let cancelled = false;
		let cleanup: (() => void) | undefined;

		const loadRuffle = async () => {
			try {
				await loadFlashPlayer();
			} catch {
				if (!cancelled) {
					setLoading(false);
					setError("Couldn't load the Flash player");
				}
				return;
			}
			// @ts-expect-error - window.RufflePlayer rah
			for (let tries = 0; !window.RufflePlayer && !cancelled && tries < 150; tries++) {
				await new Promise(resolve => setTimeout(resolve, 100));
			}
			// @ts-expect-error - window.RufflePlayer
			if (cancelled || !window.RufflePlayer) {
				if (!cancelled) {
					setLoading(false);
					setError("The Flash player did not initialize");
				}
				return;
			}

			while (container.firstChild) {
				container.removeChild(container.firstChild);
			}

			try {
				// @ts-expect-error - window.RufflePlayer
				const ruffle = window.RufflePlayer.newest();
				const rufflePlayer = ruffle.createPlayer();
				container.appendChild(rufflePlayer);

				const config: any = {
					autoplay,
					backgroundColor,
					letterbox,
					unmuteOverlay,
					quality,
					scale,
					allowScriptAccess,
					allowNetworking,
					logLevel: "warn",
					showSwfDownload: false,
					contextMenu: "on",
					preloader: true,
				};

				let loadOptions;
				if (data) {
					const uint8Array = data instanceof Uint8Array ? data : new Uint8Array(data);
					loadOptions = {
						data: uint8Array,
						...(swfFileName ? { swfFileName } : {}),
						...config,
					};
				} else {
					loadOptions = {
						url: src,
						...config,
					};
				}

				cleanup = () => {
					if (rufflePlayer && rufflePlayer.remove) {
						rufflePlayer.remove();
					}
				};

				rufflePlayer
					.load(loadOptions)
					.then(() => {
						if (cancelled) return;
						setLoading(false);
						setError(null);
						playerRef.current = rufflePlayer;
						if (rufflePlayer.volume !== undefined) {
							rufflePlayer.volume = volume;
						}
						if (onPlayerReady) {
							rufflePlayer.style.height = "100%";
							rufflePlayer.style.width = "100%";
							onPlayerReady(rufflePlayer);
						}
					})
					.catch((err: Error) => {
						if (cancelled) return;
						console.error("Failed to load SWF:", err);
						setError(`Failed to load game: ${err.message}`);
						setLoading(false);
					});
			} catch (err) {
				if (cancelled) return;
				console.error("Error creating Ruffle player:", err);
				setError("Error creating Ruffle player");
				setLoading(false);
			}
		};

		void loadRuffle();

		return () => {
			cancelled = true;
			if (cleanup) cleanup();
		};
	}, [src, data, swfFileName, autoplay, backgroundColor, letterbox, unmuteOverlay, quality, scale, allowScriptAccess, allowNetworking, retryCount]);

	// Update volume when it changes
	useEffect(() => {
		if (playerRef.current && playerRef.current.volume !== undefined) {
			playerRef.current.volume = volume;
		}
	}, [volume]);

	return (
		<div className={`relative flex items-center justify-center ${className}`} style={{ width, height }}>
			<div
				ref={containerRef}
				className={`w-full h-full ${crispPixels ? "[image-rendering:pixelated]" : ""}`}
				style={{
					width: "100%",
					height: "100%",
					display: "flex",
					alignItems: "center",
					justifyContent: "center",
				}}
			/>
			{loading && (
				<div className="absolute inset-0 flex items-center justify-center bg-(--primary) overflow-hidden">
					{artwork && <img src={artwork} alt="" aria-hidden="true" className="absolute inset-0 size-full object-cover scale-110 blur-2xl opacity-30 pointer-events-none select-none" />}
					<div className="relative z-10 flex flex-col items-center gap-3 px-6 text-center">
						{artwork ? <img src={artwork} alt="" className="size-16 rounded-2xl object-cover shadow-xl ring-1 ring-white/20" /> : <div className="size-12 border-4 border-(--accent) border-t-transparent rounded-full animate-spin" />}
						<div className="flex flex-col items-center gap-1">
							{title && <span className="text-base font-bold text-(--text-primary)">{title}</span>}
							<span className="text-xs font-medium text-(--text-secondary)">
								<HolyText text="Loading Flash game…" />
							</span>
						</div>
						<div className="w-44 h-1.5 rounded-full bg-(--text-primary)/15 overflow-hidden">
							<div className="h-full w-1/2 rounded-full bg-(--accent) animate-pulse" />
						</div>
					</div>
				</div>
			)}
			{error && (
				<div className="absolute inset-0 flex items-center justify-center bg-(--primary) p-4">
					<div className={`flex flex-col items-center gap-3 p-6 rounded-2xl max-w-md text-center ${settings.brightness === "dark" ? "bg-[#ffffff10]" : "bg-[#00000018]"}`}>
						<span className="text-lg font-bold text-(--text-primary)">
							<HolyText text="Could not load game" />
						</span>
						<span className="text-sm text-(--text-secondary)">{error}</span>
						<button type="button" onClick={() => setRetryCount(c => c + 1)} className="mt-1 px-4 py-1.5 rounded-lg bg-(--accent-opaque) text-white text-xs font-semibold hover:brightness-110 cursor-pointer duration-150">
							<HolyText text="Try again" />
						</button>
					</div>
				</div>
			)}
		</div>
	);
};

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { QueueListIcon, MusicalNoteIcon, PlusIcon, MinusIcon, ArrowUturnLeftIcon, BackwardIcon, ForwardIcon, RectangleGroupIcon, ArrowPathRoundedSquareIcon, SpeakerWaveIcon, SpeakerXMarkIcon, AdjustmentsHorizontalIcon, ArrowsUpDownIcon, CheckIcon } from "@heroicons/react/24/solid";
import { PlayIcon, PauseIcon, EllipsisHorizontalIcon } from "@heroicons/react/24/solid";
import { ArrowsPointingOutIcon, ChatBubbleBottomCenterTextIcon, FilmIcon } from "@heroicons/react/24/solid";
import { MusicComments } from "../components/MusicComments";
import { useMusicStore, usePlaybackStore, useSettingsStore } from "../store";
import { ContextMenu, type MenuItem } from "../components/ContextMenu";
import { AudvisVisualizer } from "../components/AudvisVisualizer";
import { portalTarget } from "../libs/cloak";
import { bumpPlaybackEpoch, formatTime as formatPlaybackTime, getPlaybackEpoch, isAudioBlocked, openMusicPlayer, previous, registerAudio, seek, togglePlay, usePlaybackBlock } from "../libs/playback";
import { adBreakDue, watchForAdFree } from "../libs/music-ads";
import { adFreeNow, useRewardedAd } from "../libs/rewarded-ad";
import { isLinkable, openTrackAlbum, openTrackArtist, trackArtists } from "../libs/trackLinks";
import { getSongInfo } from "../libs/music-service";
import { lyricsTrackKey, prefetchLyrics, useTrackLyrics } from "../libs/lyrics";
import { PlayCount } from "../components/PlayCount";
import { SongFeedback } from "../components/SongFeedback";
import { QueueList } from "../components/QueueList";
import { usePlaylistMenu } from "../components/PlaylistMenu";
import { trackFromPlayer } from "../libs/playlists";
import { BarsArrowUpIcon, GiftIcon, RadioIcon, UserIcon } from "@heroicons/react/24/solid";
import { HolyText } from "../components/common/HolyText";
import { Slider } from "../components/common/Slider";
import { useHolyAttr } from "../libs/holy-attr";
import { QUEUE_CLEARED_EVENT, startRadio } from "../libs/radio";
import { reducedMotion } from "../libs/motion";
import { patchSettingsFile } from "../libs/settingsFile";
import { QUICK_PLAYER_POSITION_SETTING, quickPlayerPosition, type QuickPlayerDock, type QuickPlayerPosition, type Track } from "../types";

const releaseDateCache = new Map<string, string | null>();

const formatReleaseYear = (raw: string | Date | number | null | undefined): string | null => {
	if (raw == null) return null;
	const value = raw instanceof Date ? String(raw.getFullYear()) : String(raw).trim();
	if (!value || /^(unknown|false|null)$/i.test(value)) return null;
	return /^\d{4}/.test(value) ? value.slice(0, 4) : null;
};

/** Looks up and caches the song's release year for the quick player. */
const useTrackReleaseYear = (track: Track | null) => {
	const artist = track ? (Array.isArray(track.artists) ? track.artists.join(", ") : track.artists) : "";
	const key = track ? `${track.title}|${artist}|${track.albumId ?? ""}` : "";
	const local = formatReleaseYear(track?.year);
	const [fetched, setFetched] = useState<{ key: string; date: string | null } | null>(null);

	useEffect(() => {
		if (!track || local || !isLinkable(track)) return;
		if (releaseDateCache.has(key)) {
			setFetched({ key, date: releaseDateCache.get(key) ?? null });
			return;
		}
		let alive = true;
		getSongInfo(track.title, trackArtists(track)[0], track.albumId)
			.then(info => {
				const formatted = formatReleaseYear(info.releaseDate);
				releaseDateCache.set(key, formatted);
				if (alive) setFetched({ key, date: formatted });
			})
			.catch(() => {});
		return () => {
			alive = false;
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [key, local]);

	return local ?? (fetched?.key === key ? fetched.date : releaseDateCache.get(key) ?? null);
};

/** A round control on the collapsed player's rail; it acts in place instead of opening the panels. */
const RailButton = ({ onClick, dark, strong, children }: { onClick: () => void; dark: boolean; strong?: boolean; children: React.ReactNode }) => (
	<button
		data-rail-control
		className={`flex size-8 shrink-0 items-center justify-center rounded-full cursor-pointer duration-150 ${strong ? `${dark ? "bg-[#ffffff1f] hover:bg-[#ffffff30]" : "bg-[#00000014] hover:bg-[#00000024]"} text-(--text-primary)` : `text-(--text-secondary) hover:text-(--text-primary) ${dark ? "hover:bg-[#ffffff14]" : "hover:bg-[#00000010]"}`}`}
		onClick={e => {
			e.stopPropagation();
			onClick();
		}}
	>
		{children}
	</button>
);

/** Volume button that reveals a Fracital-styled seekbar on hover (inline horizontal in bars, inline vertical inside the compact rail, or portaled popover in side panels). */
const VolumeHoverControl = ({
	volume,
	muted,
	dark,
	variant,
	railControl = false,
	buttonClassName,
	iconClassName,
	onToggleMute,
	onChangeVolume,
	onButtonMouseDown,
	onOpenChange,
}: {
	volume: number;
	muted: boolean;
	dark: boolean;
	variant: "inline" | "inline-vertical" | "popover";
	railControl?: boolean;
	buttonClassName: string;
	iconClassName: string;
	onToggleMute: () => void;
	onChangeVolume: (next: number) => void;
	onButtonMouseDown?: (e: React.MouseEvent) => void;
	onOpenChange?: (open: boolean) => void;
}) => {
	const [hovered, setHovered] = useState(false);
	const [dragging, setDragging] = useState(false);
	const [mounted, setMounted] = useState(false);
	const [shown, setShown] = useState(false);
	const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null);
	const btnRef = useRef<HTMLButtonElement>(null);
	const wrapRef = useRef<HTMLDivElement>(null);
	const popoverRef = useRef<HTMLDivElement>(null);
	const draggingRef = useRef(false);
	const hideTimer = useRef(0);
	const { ref: trackAttrRef, placeholder: trackAttrs } = useHolyAttr({ "aria-label": "Volume" });

	const isPortaled = variant === "popover";
	const open = hovered || dragging;
	const shownPercent = Math.round((muted ? 0 : volume) * 100);

	useLayoutEffect(() => {
		onOpenChange?.(open);
	}, [open, onOpenChange]);

	useEffect(() => () => onOpenChange?.(false), [onOpenChange]);

	useEffect(() => {
		if (!isPortaled) return;
		if (open) {
			setMounted(true);
			let inner = 0;
			const outer = requestAnimationFrame(() => {
				inner = requestAnimationFrame(() => setShown(true));
			});
			return () => {
				cancelAnimationFrame(outer);
				cancelAnimationFrame(inner);
			};
		}
		setShown(false);
		const timer = window.setTimeout(() => setMounted(false), reducedMotion() ? 0 : 220);
		return () => window.clearTimeout(timer);
	}, [open, isPortaled]);

	const enter = () => {
		window.clearTimeout(hideTimer.current);
		if (isPortaled && btnRef.current) {
			const r = btnRef.current.getBoundingClientRect();
			const x = Math.min(Math.max(r.left + r.width / 2, 24), window.innerWidth - 24);
			setAnchor({ x, y: r.top });
		}
		setHovered(true);
	};

	const leave = () => {
		window.clearTimeout(hideTimer.current);
		hideTimer.current = window.setTimeout(() => setHovered(false), 120);
	};

	const isPointerInside = (e?: React.PointerEvent) => {
		const hit = (el: HTMLElement | null) => {
			if (!el) return false;
			if (e && (e.clientX !== 0 || e.clientY !== 0)) {
				const r = el.getBoundingClientRect();
				return e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
			}
			return el.matches(":hover");
		};
		return hit(wrapRef.current) || hit(popoverRef.current);
	};

	const finishDrag = (e?: React.PointerEvent) => {
		if (!draggingRef.current) return;
		draggingRef.current = false;
		setDragging(false);
		if (!isPointerInside(e)) {
			window.clearTimeout(hideTimer.current);
			setHovered(false);
		}
	};

	const handlePointerLeave = (e: React.PointerEvent) => {
		if (e.pointerType !== "touch") leave();
	};

	useEffect(() => () => window.clearTimeout(hideTimer.current), []);

	const seekHorizontal = (el: HTMLElement, clientX: number) => {
		const rect = el.getBoundingClientRect();
		if (rect.width <= 0) return;
		onChangeVolume(Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)));
	};

	const seekVertical = (el: HTMLElement, clientY: number) => {
		const rect = el.getBoundingClientRect();
		if (rect.height <= 0) return;
		onChangeVolume(Math.min(1, Math.max(0, (rect.bottom - clientY) / rect.height)));
	};

	const currentShown = () => (muted ? 0 : volume);

	const handleKeyDown = (e: React.KeyboardEvent) => {
		const steps: Record<string, number> = { ArrowUp: 0.05, ArrowRight: 0.05, ArrowDown: -0.05, ArrowLeft: -0.05, PageUp: 0.1, PageDown: -0.1 };
		if (e.key in steps) onChangeVolume(Math.min(1, Math.max(0, currentShown() + steps[e.key])));
		else if (e.key === "Home") onChangeVolume(0);
		else if (e.key === "End") onChangeVolume(1);
		else return;
		e.preventDefault();
	};

	const button = (
		<button
			type="button"
			ref={btnRef}
			data-rail-control={railControl ? "" : undefined}
			title="Volume"
			className={buttonClassName}
			onMouseDown={onButtonMouseDown}
			onClick={e => {
				if (railControl) e.stopPropagation();
				onToggleMute();
			}}
		>
			{muted || volume === 0 ? <SpeakerXMarkIcon className={iconClassName} /> : <SpeakerWaveIcon className={iconClassName} />}
		</button>
	);

	const horizontalTrack = (
		<span
			ref={trackAttrRef}
			{...trackAttrs}
			role="slider"
			aria-valuemin={0}
			aria-valuemax={100}
			aria-valuenow={shownPercent}
			tabIndex={0}
			className={`w-24 shrink-0 bg-(--text-tertiary) rounded-full overflow-hidden cursor-pointer transition-[height] duration-150 ease-out touch-none flex items-center ${dragging ? "h-2.5" : "h-2 hover:h-2.5"}`}
			onPointerDown={e => {
				if (e.button !== 0) return;
				e.preventDefault();
				e.stopPropagation();
				e.currentTarget.setPointerCapture(e.pointerId);
				draggingRef.current = true;
				setDragging(true);
				seekHorizontal(e.currentTarget, e.clientX);
			}}
			onPointerMove={e => {
				if (draggingRef.current) seekHorizontal(e.currentTarget, e.clientX);
			}}
			onPointerUp={e => {
				if (!draggingRef.current) return;
				e.stopPropagation();
				if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
				finishDrag(e);
			}}
			onPointerCancel={e => finishDrag(e)}
			onLostPointerCapture={e => finishDrag(e)}
			onWheel={e => onChangeVolume(Math.min(1, Math.max(0, currentShown() - Math.sign(e.deltaY) * 0.05)))}
			onKeyDown={handleKeyDown}
			onClick={e => e.stopPropagation()}
		>
			<span style={{ width: `${shownPercent}%` }} className={`flex h-full rounded-full pointer-events-none ${dark ? "bg-white" : "bg-black"} ${dragging ? "" : "transition-[width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]"}`} />
		</span>
	);

	if (variant === "inline") {
		return (
			<div ref={wrapRef} className="flex items-center" onMouseEnter={enter} onMouseLeave={leave} onPointerLeave={handlePointerLeave}>
				{button}
				<div className={`flex items-center overflow-hidden transition-[width,opacity,margin] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] ${open ? "w-24 ml-1.5 mr-1 opacity-100" : "w-0 ml-0 mr-0 opacity-0 pointer-events-none"}`}>
					{horizontalTrack}
				</div>
			</div>
		);
	}

	if (variant === "inline-vertical") {
		return (
			<div ref={wrapRef} data-rail-control={railControl ? "" : undefined} className="flex flex-col items-center shrink-0" onMouseEnter={enter} onMouseLeave={leave} onPointerLeave={handlePointerLeave}>
				<div className={`flex items-end justify-center overflow-hidden transition-[height,margin] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${open ? "h-24 my-1" : "h-0 my-0 pointer-events-none"}`}>
					<div
						ref={trackAttrRef}
						{...trackAttrs}
						role="slider"
						tabIndex={0}
						aria-orientation="vertical"
						aria-valuemin={0}
						aria-valuemax={100}
						aria-valuenow={shownPercent}
						className={`relative h-24 shrink-0 rounded-full overflow-hidden cursor-pointer touch-none outline-none focus-visible:ring-2 focus-visible:ring-(--accent) transition-[width,opacity,translate] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] bg-(--text-tertiary) ${dragging ? "w-2.5" : "w-2 hover:w-2.5"} ${open ? "opacity-100 translate-y-0" : "opacity-0 translate-y-2"}`}
						onPointerDown={e => {
							if (e.button !== 0) return;
							e.preventDefault();
							e.stopPropagation();
							e.currentTarget.setPointerCapture(e.pointerId);
							draggingRef.current = true;
							setDragging(true);
							seekVertical(e.currentTarget, e.clientY);
						}}
						onPointerMove={e => {
							if (draggingRef.current) seekVertical(e.currentTarget, e.clientY);
						}}
						onPointerUp={e => {
							if (!draggingRef.current) return;
							e.stopPropagation();
							if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
							finishDrag(e);
						}}
						onPointerCancel={e => finishDrag(e)}
						onLostPointerCapture={e => finishDrag(e)}
						onWheel={e => onChangeVolume(Math.min(1, Math.max(0, currentShown() - Math.sign(e.deltaY) * 0.05)))}
						onKeyDown={handleKeyDown}
						onClick={e => e.stopPropagation()}
					>
						<div style={{ height: `${shownPercent}%` }} className={`absolute inset-x-0 bottom-0 rounded-full pointer-events-none ${dark ? "bg-white" : "bg-black"} ${dragging ? "" : "transition-[height] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]"}`} />
					</div>
				</div>
				{button}
			</div>
		);
	}

	return (
		<div ref={wrapRef} className="inline-flex items-center" onMouseEnter={enter} onMouseLeave={leave} onPointerLeave={handlePointerLeave}>
			{button}
			{mounted &&
				anchor &&
				createPortal(
					<div
						ref={popoverRef}
						data-volume-popover
						className={`fixed z-50 -translate-x-1/2 -translate-y-full pb-2 ${shown ? "" : "pointer-events-none"}`}
						style={{ left: anchor.x, top: anchor.y }}
						onMouseEnter={enter}
						onMouseLeave={leave}
						onPointerLeave={handlePointerLeave}
						onClick={e => e.stopPropagation()}
					>
						<div className={`p-1.5 rounded-full backdrop-blur-md shadow-[0_6px_24px_#00000050] origin-bottom transition-[opacity,translate,scale,background-color] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] ${dark ? "hover:bg-[#ffffff20] bg-[#ffffff12]" : "bg-[#00000020]"} ${shown ? "translate-y-0 scale-100 opacity-100" : "translate-y-2 scale-95 opacity-0"}`}>
							<div
								ref={trackAttrRef}
								{...trackAttrs}
								role="slider"
								tabIndex={0}
								aria-orientation="vertical"
								aria-valuemin={0}
								aria-valuemax={100}
								aria-valuenow={shownPercent}
								className={`relative h-32 rounded-full overflow-hidden cursor-pointer touch-none outline-none focus-visible:ring-2 focus-visible:ring-(--accent) transition-[width] duration-150 ease-out ${dragging ? "w-3.5" : "w-3 hover:w-3.5"} ${dark ? "bg-[#ffffff24]" : "bg-[#0000001c]"}`}
								onPointerDown={e => {
									if (e.button !== 0) return;
									e.preventDefault();
									e.stopPropagation();
									e.currentTarget.setPointerCapture(e.pointerId);
									draggingRef.current = true;
									setDragging(true);
									seekVertical(e.currentTarget, e.clientY);
								}}
								onPointerMove={e => {
									if (draggingRef.current) seekVertical(e.currentTarget, e.clientY);
								}}
								onPointerUp={e => {
									if (!draggingRef.current) return;
									e.stopPropagation();
									if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
									finishDrag(e);
								}}
								onPointerCancel={e => finishDrag(e)}
								onLostPointerCapture={e => finishDrag(e)}
								onWheel={e => onChangeVolume(Math.min(1, Math.max(0, currentShown() - Math.sign(e.deltaY) * 0.05)))}
								onKeyDown={handleKeyDown}
							>
								<div style={{ height: `${shownPercent}%` }} className={`absolute inset-x-0 bottom-0 rounded-full ${dark ? "bg-white" : "bg-black"} ${dragging ? "" : "transition-[height] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]"}`} />
							</div>
						</div>
					</div>,
					portalTarget(),
				)}
		</div>
	);
};

/** How much of the queue shows under the big player: its handle, heading and the top of the first song. */
const QUEUE_SLIVER = "5.5rem";

interface QuickPlayerProps {
	panelsOpen: boolean;
	className?: string;
	/** Opens the side panels; runs alongside whatever item was clicked while they were collapsed. */
	onOpenPanels?: () => void;
	/** Active dock orientation: vertical in the side panel, or horizontal bar at the bottom/top. */
	dock?: QuickPlayerDock;
	/** Portal host so moving between side/bottom/top never unmounts the <audio> element. */
	portalHost?: HTMLElement | null;
	/** False while the fullscreen player is open and the miniplayer is animated away. */
	visible?: boolean;
	/** Rendered side of the sidebar (kept in sync with App's side-switch transition). */
	tabsLeft?: boolean;
	/** Called when the compact rail's inline vertical volume seekbar expands or collapses. */
	onRailVolumeOpenChange?: (open: boolean) => void;
}

/** Saves the chosen Quick Player position immediately in memory and to settings.json. */
const savePlayerPosition = async (next: QuickPlayerPosition) => {
	useSettingsStore.getState().setSettings(QUICK_PLAYER_POSITION_SETTING, next);
	try {
		await patchSettingsFile({ [QUICK_PLAYER_POSITION_SETTING]: next });
	} catch {
		// Keep the in-memory preference if virtual FS isn't ready.
	}
};

/** The playing position, on its own: floored to whole seconds so it re-renders 1×/sec instead of on every raw timeupdate float. */
const PlaybackClock = () => <>{formatPlaybackTime(usePlaybackStore(state => Math.floor(state.currentTime)))}</>;

export const QuickPlayer = ({ panelsOpen, className, onOpenPanels, dock = "side", portalHost, visible = true, tabsLeft, onRailVolumeOpenChange }: QuickPlayerProps) => {
	const settings = useSettingsStore(state => state.settings);
	const positionSetting = quickPlayerPosition(settings);
	const [barQueueOpen, setBarQueueOpen] = useState(false);
	const [barQueueMounted, setBarQueueMounted] = useState(false);
	const [barQueueShown, setBarQueueShown] = useState(false);
	const [barQueuePos, setBarQueuePos] = useState<{ right: number; top?: number; bottom?: number } | null>(null);
	const barQueueRef = useRef<HTMLDivElement>(null);
	const currentTrack = useMusicStore(state => state.currentTrack);
	const queue = useMusicStore(state => state.queue);
	const playlistMenu = usePlaylistMenu();
	const { ref: moreRef, placeholder: moreAttrs } = useHolyAttr({ title: "More options", "aria-label": "More options" });
	const { ref: moveRef, placeholder: moveAttrs } = useHolyAttr({ title: "Move Quick Player", "aria-label": "Move Quick Player" });
	const { ref: queueToggleRef, placeholder: queueToggleAttrs } = useHolyAttr({ title: "Toggle queue", "aria-label": "Toggle queue" });
	const lyrics = useTrackLyrics(currentTrack);
	const lyricsTitle = lyrics.lyrics ? "Lyrics" : lyrics.loading ? "Looking for lyrics…" : "No lyrics for this song";
	const { ref: lyricsRef, placeholder: lyricsAttrs } = useHolyAttr({ title: lyricsTitle, "aria-label": lyricsTitle });
	const nextQueuedTrack = queue[0] ?? null;
	const nextQueuedKey = nextQueuedTrack ? lyricsTrackKey(nextQueuedTrack) : "";
	useEffect(() => {
		if (!currentTrack || !nextQueuedTrack) return;
		const timer = window.setTimeout(() => prefetchLyrics(nextQueuedTrack), 800);
		return () => window.clearTimeout(timer);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [currentTrack?.id, nextQueuedKey]);

	const positionItems = (): MenuItem[] => {
		const active = quickPlayerPosition(useSettingsStore.getState().settings);
		const mark = (id: QuickPlayerPosition) => (active === id ? <CheckIcon className="size-4 text-(--accent)" /> : <span className="size-4" />);
		return [
			{ title: <HolyText text="Auto (side / bottom)" />, icon: mark("auto"), onClick: () => void savePlayerPosition("auto") },
			{ title: <HolyText text="Side panel" />, icon: mark("side"), onClick: () => void savePlayerPosition("side") },
			{ title: <HolyText text="Bottom bar" />, icon: mark("bottom"), onClick: () => void savePlayerPosition("bottom") },
			{ title: <HolyText text="Top bar" />, icon: mark("top"), onClick: () => void savePlayerPosition("top") },
		];
	};

	const openPositionMenu = (e: React.MouseEvent<HTMLElement>) => {
		e.preventDefault();
		e.stopPropagation();
		const rect = e.currentTarget.getBoundingClientRect();
		setContextMenu({ x: rect.right, y: dock === "bottom" ? rect.top - 6 : rect.bottom + 6, visible: true, items: positionItems(), align: "end" });
	};

	/** The big player's "⋯" menu: everything its button row doesn't already show (save, like, volume, repeat, lyrics, full player). */
	const moreOptions = (track: Track): MenuItem[] => {
		const music = useMusicStore.getState();
		const items: MenuItem[] = [
			...(dock === "side" ? [{ title: <HolyText text="Show queue" />, icon: <QueueListIcon className="size-5" />, onClick: () => changeView("tracks") }] : [{ title: <HolyText text={track.videoId ? "Watch in fullscreen player" : "Open full player"} />, icon: track.videoId ? <FilmIcon className="size-5" /> : <ArrowsPointingOutIcon className="size-5" />, onClick: () => openMusicPlayer(track.videoId ? "video" : "cover") }]),
			{ title: <HolyText text="Player position" />, icon: <ArrowsUpDownIcon className="size-5" />, onClick: () => {}, children: positionItems() },
			{ title: <HolyText text="Play next" />, icon: <BarsArrowUpIcon className="size-5" />, onClick: () => music.queueNext([track]) },
			{ title: <HolyText text="Add to queue" />, icon: <PlusIcon className="size-5" />, onClick: () => music.addTrack(track) },
			{ title: <HolyText text="Restart song" />, icon: <ArrowUturnLeftIcon className="size-5" />, onClick: () => seek(0) },
		];
		const { ready } = useRewardedAd.getState();
		if (ready && !adFreeNow()) {
			items.push({ title: <HolyText text="Watch an ad for 1 hour without ads" />, icon: <GiftIcon className="size-5" />, onClick: () => void watchForAdFree() });
		}
		if (music.queue.some(t => t.id === track.id)) items.push({ title: <HolyText text="Remove copies from queue" />, icon: <MinusIcon className="size-5" />, onClick: () => removeTrack(track.id) });
		items.push(playlistMenu(trackFromPlayer(track)));
		if (isLinkable(track)) {
			items.push(
				{ title: <HolyText text="Start radio" />, icon: <RadioIcon className="size-5" />, onClick: () => void startRadio(trackArtists(track)[0], track.title, track) },
				{ title: <HolyText text="Go to album" />, icon: <MusicalNoteIcon className="size-5" />, onClick: () => openTrackAlbum(track) },
				{ title: <HolyText text="Go to artist" />, icon: <UserIcon className="size-5" />, onClick: () => openTrackArtist(track, trackArtists(track)[0]) },
			);
		}
		return items;
	};
	const removeTrack = useMusicStore(state => state.removeTrack);
	const playNext = useMusicStore(state => state.playNext);
	const playerView = useMusicStore(state => state.playerView);
	const changeView = useMusicStore(state => state.changeView);
	const queueUp = playerView === "tracks";
	const bigPlayerRef = useRef<HTMLDivElement>(null);
	const bigPlayerScrollRef = useRef<HTMLDivElement>(null);
	const queueScrollRef = useRef<HTMLDivElement>(null);
	const wheelLockUntil = useRef(0);
	const wheelAccum = useRef({ dir: 0, total: 0, at: 0 });
	/** Slides the queue list in when scrolling down past the bottom of the mini player (or on its sliver),
	 *  and back down when scrolling up from the top of the queue list. */
	const handleSideWheel = (e: React.WheelEvent<HTMLElement>, overSliver = false) => {
		if (!currentTrack || rail || queueDrag !== null) return;
		if (Math.abs(e.deltaY) <= Math.abs(e.deltaX) || e.deltaY === 0) return;
		if ((e.target as Element).closest?.("[data-volume-popover]")) return;
		const now = Date.now();
		if (now < wheelLockUntil.current) return;

		const dir = e.deltaY > 0 ? 1 : -1;
		if (!queueUp && dir > 0) {
			const el = bigPlayerScrollRef.current;
			const atBottom = overSliver || !el || el.scrollTop + el.clientHeight >= el.scrollHeight - 2;
			if (!atBottom) {
				wheelAccum.current = { dir: 0, total: 0, at: now };
				return;
			}
			const nextTotal = wheelAccum.current.dir === 1 && now - wheelAccum.current.at < 240 ? wheelAccum.current.total + e.deltaY : e.deltaY;
			wheelAccum.current = { dir: 1, total: nextTotal, at: now };
			if (overSliver || nextTotal >= 24) {
				wheelLockUntil.current = now + 550;
				wheelAccum.current = { dir: 0, total: 0, at: now };
				changeView("tracks");
			}
		} else if (queueUp && dir < 0) {
			const el = queueScrollRef.current;
			const atTop = !el || el.scrollTop <= 1;
			if (!atTop) {
				wheelAccum.current = { dir: 0, total: 0, at: now };
				return;
			}
			const nextTotal = wheelAccum.current.dir === -1 && now - wheelAccum.current.at < 240 ? wheelAccum.current.total + Math.abs(e.deltaY) : Math.abs(e.deltaY);
			wheelAccum.current = { dir: -1, total: nextTotal, at: now };
			if (nextTotal >= 40) {
				wheelLockUntil.current = now + 550;
				wheelAccum.current = { dir: 0, total: 0, at: now };
				changeView("bigplayer");
			}
		} else {
			wheelAccum.current = { dir: 0, total: 0, at: now };
		}
	};
	/** The stack's offset in px while the queue is being dragged, else null (it rests where queueUp puts it). */
	const [queueDrag, setQueueDrag] = useState<number | null>(null);
	const queueDragStart = useRef<{ y: number; from: number; travel: number; moved: boolean } | null>(null);
	const startQueueDrag = (e: React.PointerEvent<HTMLElement>) => {
		if (e.button !== 0) return;
		// The stack travels the big player's height: from the sliver showing to the queue filling the panel.
		const travel = bigPlayerRef.current?.offsetHeight ?? 0;
		e.currentTarget.setPointerCapture(e.pointerId);
		queueDragStart.current = { y: e.clientY, from: queueUp ? -travel : 0, travel, moved: false };
	};
	const moveQueueDrag = (e: React.PointerEvent<HTMLElement>) => {
		const drag = queueDragStart.current;
		if (!drag) return;
		const dy = e.clientY - drag.y;
		if (!drag.moved && Math.abs(dy) < 4) return;
		drag.moved = true;
		setQueueDrag(Math.min(0, Math.max(-drag.travel, drag.from + dy)));
	};
	const endQueueDrag = (e: React.PointerEvent<HTMLElement>) => {
		const drag = queueDragStart.current;
		queueDragStart.current = null;
		if (!drag) return;
		const dy = e.clientY - drag.y;
		// A tap toggles; a drag settles on the side it was pulled past a quarter of the way.
		const open = !drag.moved ? !queueUp : queueUp ? dy < drag.travel / 4 : -dy > drag.travel / 4;
		setQueueDrag(null);
		changeView(open ? "tracks" : "bigplayer");
	};

	const [platform, setPlatform] = useState<string>("");
	const [brightness, setBrightness] = useState<"dark" | "light">(settings.brightness === "light" ? "light" : "dark");

	const isPlaying = usePlaybackStore(state => state.isPlaying);
	const setIsPlaying = usePlaybackStore(state => state.setIsPlaying);
	const buffering = usePlaybackStore(state => state.buffering);
	const setBuffering = usePlaybackStore(state => state.setBuffering);
	/** Playback was asked for but no sound yet (the full song is still being fetched). */
	const loadingSong = isPlaying && buffering;
	const rail = !panelsOpen && settings["compact-tabs"] === true;
	const peek = !panelsOpen && settings["compact-tabs"] !== true;
	const setCurrentTime = usePlaybackStore(state => state.setCurrentTime);
	const duration = usePlaybackStore(state => state.duration);
	const [isDragging, setIsDragging] = useState(false);
	const loop = usePlaybackStore(state => state.loop);
	const setLoop = usePlaybackStore(state => state.setLoop);

	const musicRef = useRef<HTMLDivElement>(null);
	const audioRef = useRef<HTMLAudioElement>(null);
	/** The seek bar last pressed (the big player and the queue each show one). */
	const seekbarRef = useRef<HTMLElement | null>(null);
	const playRef = useRef<HTMLButtonElement>(null);

	const volume = usePlaybackStore(state => state.volume);
	const setVolume = usePlaybackStore(state => state.setVolume);
	const [isVolumeDragging, setIsVolumeDragging] = useState<boolean>(false);
	const [showVolumeSlider, setShowVolumeSlider] = useState<boolean>(false);
	const [volumeSlide, setVolumeSlide] = useState<boolean>(false);
	const muted = usePlaybackStore(state => state.muted);
	const setMuted = usePlaybackStore(state => state.setMuted);
	const analyser = usePlaybackStore(state => state.analyser);
	const setAnalyser = usePlaybackStore(state => state.setAnalyser);
	const volumeStartRef = useRef<{ x: number; vol: number } | null>(null);
	const [volumeSliderPos, setVolumeSliderPos] = useState<{ x: number; y: number } | null>(null);
	const prevVolRef = useRef<number>(1);

	const [contextMenu, setContextMenu] = useState<{
		x: number;
		y: number;
		visible: boolean;
		items: MenuItem[];
		align?: "start" | "end";
	} | null>(null);
	const volumeDragTriggeredRef = useRef<boolean>(false);

	const [isHoveringCover, setIsHoveringCover] = useState(false);
	const [showVisualizer] = useState(true);
	const [visualizerScale] = useState(1);
	const [visualizerOpacity] = useState(1);

	// Audio EQ state
	const [showEQ, setShowEQ] = useState(false);
	const eqBass = usePlaybackStore(state => state.eqBass);
	const eqMid = usePlaybackStore(state => state.eqMid);
	const eqTreble = usePlaybackStore(state => state.eqTreble);
	const setEqBass = usePlaybackStore(state => state.setEqBass);
	const setEqMid = usePlaybackStore(state => state.setEqMid);
	const setEqTreble = usePlaybackStore(state => state.setEqTreble);
	const controlsRef = useRef<HTMLDivElement>(null);
	const audioContextRef = useRef<AudioContext | null>(null);
	const sourceNodeRef = useRef<MediaElementAudioSourceNode | null>(null);
	const bassFilterRef = useRef<BiquadFilterNode | null>(null);
	const midFilterRef = useRef<BiquadFilterNode | null>(null);
	const trebleFilterRef = useRef<BiquadFilterNode | null>(null);
	const audioInitializedRef = useRef<boolean>(false);

	useEffect(() => {
		if (settings.brightness) {
			setBrightness(settings.brightness);
		}
	}, [settings.brightness]);

	useEffect(() => {
		registerAudio(audioRef.current);
		return () => registerAudio(null, null);
	}, []);

	const retryStateRef = useRef<{ trackId: string; count: number }>({ trackId: "", count: 0 });
	const retryTimerRef = useRef<number>(0);
	const errorSkipTimerRef = useRef<number>(0);
	const warmedSrcRef = useRef<string | null>(null);
	const failedTrackId = usePlaybackStore(state => state.failedTrackId);
	const failed = !!currentTrack && failedTrackId === currentTrack.id;
	const playbackBlocked = usePlaybackBlock(state => state.reasons.length > 0);

	// Pre-warm the very next queued track on the server (resolves + caches to disk) once the current track settles.
	const nextQueuedSrc = queue[0]?.src;
	useEffect(() => {
		if (!currentTrack || !nextQueuedSrc || !nextQueuedSrc.includes("/playback/")) return;
		if (warmedSrcRef.current === nextQueuedSrc) return;
		const timer = window.setTimeout(() => {
			warmedSrcRef.current = nextQueuedSrc;
			fetch(`${nextQueuedSrc}${nextQueuedSrc.includes("?") ? "&" : "?"}warm=1`, {
				cache: "no-store",
				mode: "no-cors",
			}).catch(() => {});
		}, 1500);
		return () => window.clearTimeout(timer);
	}, [currentTrack?.id, nextQueuedSrc]);

	// Whenever a playback block activates (e.g. a music video modal opens), immediately pause and cancel pending retries/skips.
	useEffect(() => {
		if (!playbackBlocked) return;
		window.clearTimeout(retryTimerRef.current);
		retryTimerRef.current = 0;
		window.clearTimeout(errorSkipTimerRef.current);
		errorSkipTimerRef.current = 0;
		audioRef.current?.pause();
		setIsPlaying(false);
		setBuffering(false);
	}, [playbackBlocked]);

	useEffect(() => {
		const onCleared = () => {
			window.clearTimeout(retryTimerRef.current);
			retryTimerRef.current = 0;
			window.clearTimeout(errorSkipTimerRef.current);
			errorSkipTimerRef.current = 0;
			retryStateRef.current = { trackId: "", count: 0 };
			setBarQueueOpen(false);
			setBarQueueShown(false);
			setBarQueueMounted(false);
			setContextMenu(null);
			setShowEQ(false);
			if (audioRef.current) {
				audioRef.current.pause();
				audioRef.current.removeAttribute("src");
				audioRef.current.load();
			}
			setIsPlaying(false);
			setBuffering(false);
		};
		window.addEventListener(QUEUE_CLEARED_EVENT, onCleared);
		return () => {
			window.removeEventListener(QUEUE_CLEARED_EVENT, onCleared);
			window.clearTimeout(retryTimerRef.current);
			window.clearTimeout(errorSkipTimerRef.current);
		};
	}, []);

	/** The song's audio didn't load: retry up to twice with `fresh=1` (triggers server failover/refresh), then say so and move on. */
	const handleAudioError = () => {
		const track = useMusicStore.getState().currentTrack;
		const audio = audioRef.current;
		if (!track?.src || !audio || !audio.getAttribute("src")) return;
		// A load cancelled by switching songs (or leaving the page) isn't a failure.
		if (audio.error?.code === MediaError.MEDIA_ERR_ABORTED) return;
		if (isAudioBlocked()) {
			setIsPlaying(false);
			setBuffering(false);
			return;
		}
		const epoch = getPlaybackEpoch();
		const src = track.src;
		const attempt = retryStateRef.current.trackId === track.id ? retryStateRef.current.count + 1 : 1;
		if (attempt <= 2) {
			retryStateRef.current = { trackId: track.id, count: attempt };
			window.clearTimeout(retryTimerRef.current);
			const delay = attempt === 1 ? 350 : 1400;
			retryTimerRef.current = window.setTimeout(() => {
				const liveAudio = audioRef.current;
				if (!liveAudio || isAudioBlocked() || getPlaybackEpoch() !== epoch || useMusicStore.getState().currentTrack?.id !== track.id) return;
				const sep = src.includes("?") ? "&" : "?";
				liveAudio.src = `${src}${sep}fresh=1&retry=${Date.now()}`;
				void liveAudio
					.play()
					.then(() => {
						if (isAudioBlocked() || getPlaybackEpoch() !== epoch || useMusicStore.getState().currentTrack?.id !== track.id) {
							liveAudio.pause();
							setIsPlaying(false);
						}
					})
					.catch(() => {
						if (getPlaybackEpoch() === epoch && useMusicStore.getState().currentTrack?.id === track.id) setIsPlaying(false);
					});
			}, delay);
			return;
		}
		usePlaybackStore.setState({ failedTrackId: track.id, isPlaying: false });
		window.clearTimeout(errorSkipTimerRef.current);
		errorSkipTimerRef.current = window.setTimeout(() => {
			if (isAudioBlocked() || getPlaybackEpoch() !== epoch) return;
			const { currentTrack: now, queue: upcoming } = useMusicStore.getState();
			if (now?.id === track.id && upcoming.length > 0) playNext();
		}, 2000);
	};

	/** The song restored from last visit (store.ts): it loads paused and waits for Play. Kept until another song loads, as StrictMode runs the effect twice. */
	const restoredRef = useRef(currentTrack);

	useEffect(() => {
		const epoch = bumpPlaybackEpoch();
		window.clearTimeout(retryTimerRef.current);
		retryTimerRef.current = 0;
		window.clearTimeout(errorSkipTimerRef.current);
		errorSkipTimerRef.current = 0;
		retryStateRef.current = { trackId: currentTrack?.id || "", count: 0 };
		// The last song's length and position don't carry over: lyrics are matched by length as it loads.
		usePlaybackStore.setState({ failedTrackId: null, duration: 0, durationTrackId: null, currentTime: 0 });
		if (!currentTrack) {
			retryStateRef.current = { trackId: "", count: 0 };
			setBarQueueOpen(false);
			setBarQueueShown(false);
			setBarQueueMounted(false);
			setContextMenu(null);
			setShowEQ(false);
			if (audioRef.current) {
				audioRef.current.pause();
				audioRef.current.removeAttribute("src");
				audioRef.current.load();
			}
			setIsPlaying(false);
			setBuffering(false);
			return;
		}
		// A track with nothing to stream can't play at all.
		if (!currentTrack.src) usePlaybackStore.setState({ failedTrackId: currentTrack.id, isPlaying: false });
		if (currentTrack.src && audioRef.current) {
			audioRef.current.src = currentTrack.src;
			if (currentTrack === restoredRef.current) return;
			restoredRef.current = null;
			// Playback is currently prevented (e.g. a music video or ad break is open): stay paused.
			if (isAudioBlocked() || adBreakDue()) return;
			const trackId = currentTrack.id;
			const startPlay = () => {
				const audio = audioRef.current;
				if (!audio || isAudioBlocked() || getPlaybackEpoch() !== epoch || useMusicStore.getState().currentTrack?.id !== trackId) return;
				const playPromise = audio.play();
				if (playPromise && typeof (playPromise as Promise<void>).then === "function") {
					(playPromise as Promise<void>)
						.then(() => {
							if (isAudioBlocked() || getPlaybackEpoch() !== epoch || useMusicStore.getState().currentTrack?.id !== trackId) {
								audio.pause();
								setIsPlaying(false);
							}
						})
						.catch(() => {
							if (getPlaybackEpoch() === epoch) setIsPlaying(false);
						});
				} else {
					setIsPlaying(!audio.paused);
				}
			};
			if (audioContextRef.current?.state === "suspended") {
				audioContextRef.current.resume().then(startPlay, () => setIsPlaying(false));
			} else {
				startPlay();
			}
		}
	}, [currentTrack]);

	useEffect(() => {
		let detectedPlatform = "";
		if ("userAgentData" in navigator && navigator.userAgentData) {
			// @ts-expect-error: userAgentData is not yet in TypeScript's Navigator type
			detectedPlatform = navigator.userAgentData.platform || "";
		} else if ("platform" in navigator) {
			detectedPlatform = navigator.platform || "";
		} else {
			const ua = (navigator as Navigator).userAgent;
			if (/Windows/i.test(ua)) detectedPlatform = "Windows";
			else if (/Macintosh|Mac OS X/i.test(ua)) detectedPlatform = "Mac";
			else if (/Linux/i.test(ua)) detectedPlatform = "Linux";
			else if (/Android/i.test(ua)) detectedPlatform = "Android";
			else if (/iPhone|iPad|iPod/i.test(ua)) detectedPlatform = "iOS";
			else detectedPlatform = "Unknown";
		}
		setPlatform(detectedPlatform);
	}, []);

	const formatTime = (time: number): string => {
		if (isNaN(time) || time === Infinity) return "0:00";

		const hours = Math.floor(time / 3600);
		const minutes = Math.floor((time % 3600) / 60);
		const seconds = Math.floor(time % 60);

		const paddedSeconds = seconds.toString().padStart(2, "0");
		const paddedMinutes = minutes.toString().padStart(2, "0");

		if (hours > 0) {
			return `${hours}:${paddedMinutes}:${paddedSeconds}`;
		} else {
			return `${minutes}:${paddedSeconds}`;
		}
	};

	// The seek bars' fill follows the position straight from the store, so the player doesn't render several times a
	// second while a song plays (it holds the queue, comments and the rest).
	useEffect(() => {
		const paint = ({ currentTime, duration }: { currentTime: number; duration: number }) => musicRef.current?.style.setProperty("--current", `${duration ? (currentTime / duration) * 100 : 0}%`);
		paint(usePlaybackStore.getState());
		return usePlaybackStore.subscribe(paint);
	}, [dock, portalHost]);

	useEffect(() => {
		setBarQueueOpen(false);
		setBarQueueShown(false);
		setBarQueueMounted(false);
	}, [dock]);

	useEffect(() => {
		if (visible) return;
		setBarQueueOpen(false);
		setContextMenu(null);
	}, [visible]);

	useLayoutEffect(() => {
		if (barQueueOpen) {
			const rect = (portalHost ?? musicRef.current)?.getBoundingClientRect();
			if (rect && (rect.width > 0 || rect.height > 0)) {
				const right = Math.max(12, window.innerWidth - rect.right);
				if (dock === "bottom") setBarQueuePos({ right, bottom: window.innerHeight - rect.top + 10 });
				else setBarQueuePos({ right, top: rect.bottom + 10 });
			}
			setBarQueueMounted(true);
			let inner = 0;
			const outer = requestAnimationFrame(() => {
				inner = requestAnimationFrame(() => setBarQueueShown(true));
			});
			return () => {
				cancelAnimationFrame(outer);
				cancelAnimationFrame(inner);
			};
		}
		setBarQueueShown(false);
		if (!barQueueMounted) return;
		const timer = window.setTimeout(() => setBarQueueMounted(false), reducedMotion() ? 0 : 150);
		return () => window.clearTimeout(timer);
	}, [barQueueOpen, dock, portalHost]);

	useEffect(() => {
		if (!barQueueOpen) return;
		const measure = () => {
			const rect = (portalHost ?? musicRef.current)?.getBoundingClientRect();
			if (!rect || (rect.width === 0 && rect.height === 0)) return;
			const right = Math.max(12, window.innerWidth - rect.right);
			if (dock === "bottom") setBarQueuePos({ right, bottom: window.innerHeight - rect.top + 10 });
			else setBarQueuePos({ right, top: rect.bottom + 10 });
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") setBarQueueOpen(false);
		};
		const onDown = (e: PointerEvent) => {
			const path = e.composedPath();
			if (barQueueRef.current && path.includes(barQueueRef.current)) return;
			if (musicRef.current && path.includes(musicRef.current)) return;
			if (path.some(n => n instanceof Element && (n.hasAttribute("data-volume-popover") || n.hasAttribute("data-context-menu")))) return;
			setBarQueueOpen(false);
		};
		window.addEventListener("resize", measure);
		window.addEventListener("keydown", onKey);
		document.addEventListener("pointerdown", onDown, true);
		return () => {
			window.removeEventListener("resize", measure);
			window.removeEventListener("keydown", onKey);
			document.removeEventListener("pointerdown", onDown, true);
		};
	}, [barQueueOpen, dock, portalHost]);

	useEffect(() => {
		if (audioRef.current) {
			audioRef.current.volume = volume;
		}
	}, [volume]);

	useEffect(() => {
		if (audioRef.current) {
			audioRef.current.muted = muted;
		}
	}, [muted]);

	useEffect(() => {
		if (!audioRef.current || audioInitializedRef.current) return;

		try {
			const audioContext = new (window.AudioContext || (window as any).webkitAudioContext)();
			const source = audioContext.createMediaElementSource(audioRef.current);

			const bassFilter = audioContext.createBiquadFilter();
			bassFilter.type = "lowshelf";
			bassFilter.frequency.value = 200;
			bassFilter.gain.value = eqBass;

			const midFilter = audioContext.createBiquadFilter();
			midFilter.type = "peaking";
			midFilter.frequency.value = 1000;
			midFilter.Q.value = 1;
			midFilter.gain.value = eqMid;

			const trebleFilter = audioContext.createBiquadFilter();
			trebleFilter.type = "highshelf";
			trebleFilter.frequency.value = 3000;
			trebleFilter.gain.value = eqTreble;

			// Create analyser for visualizer
			const analyser = audioContext.createAnalyser();
			analyser.fftSize = 2048;
			analyser.smoothingTimeConstant = 0.8;

			// Connect the audio graph
			source.connect(bassFilter);
			bassFilter.connect(midFilter);
			midFilter.connect(trebleFilter);
			trebleFilter.connect(analyser);
			analyser.connect(audioContext.destination);

			audioContextRef.current = audioContext;
			sourceNodeRef.current = source;
			bassFilterRef.current = bassFilter;
			midFilterRef.current = midFilter;
			trebleFilterRef.current = trebleFilter;
			setAnalyser(analyser);
			registerAudio(audioRef.current, audioContext);
			audioInitializedRef.current = true;
		} catch (error) {
			console.error("Failed to initialize audio context:", error);
		}
	}, [currentTrack]);

	useEffect(() => {
		if (bassFilterRef.current) {
			bassFilterRef.current.gain.value = eqBass;
		}
	}, [eqBass]);

	useEffect(() => {
		if (midFilterRef.current) {
			midFilterRef.current.gain.value = eqMid;
		}
	}, [eqMid]);

	useEffect(() => {
		if (trebleFilterRef.current) {
			trebleFilterRef.current.gain.value = eqTreble;
		}
	}, [eqTreble]);

	const handleSeek = (clientX: number) => {
		if (!audioRef.current || !duration) return;

		const rect = seekbarRef.current?.getBoundingClientRect();
		if (!rect) return;

		const clickX = clientX - rect.left;
		const percent = Math.min(Math.max(clickX / rect.width, 0), 1);
		const newTime = percent * duration;

		seek(newTime);
	};

	const handleMouseDown = (e: React.MouseEvent<HTMLElement>) => {
		seekbarRef.current = e.currentTarget;
		setIsDragging(true);
		handleSeek(e.clientX);
	};

	const handleMouseMove = (e: MouseEvent) => {
		if (!isDragging) return;
		handleSeek(e.clientX);
	};

	const handleMouseUp = () => {
		if (isDragging) setIsDragging(false);
	};

	const handleVolumeMouseDown = (e: React.MouseEvent) => {
		if (!audioRef.current) return;
		e.preventDefault();
		e.stopPropagation();
		setIsVolumeDragging(true);
		const curr = audioRef.current.volume;
		volumeStartRef.current = { x: e.clientX, vol: isNaN(curr) ? volume : curr };
		setShowVolumeSlider(false);
	};

	const handleVolumeMouseMove = (e: MouseEvent) => {
		if (!isVolumeDragging || !volumeStartRef.current) return;
		setVolumeSlide(true);
		const sensitivity = 0.0035;
		const deltaPx = e.clientX - volumeStartRef.current.x;

		if (!showVolumeSlider && Math.abs(deltaPx) >= 2) {
			setShowVolumeSlider(true);
			setVolumeSliderPos({ x: e.clientX, y: (volumeSliderPos?.y ?? e.clientY) - 40 });
			volumeDragTriggeredRef.current = true;
			if (muted) setMuted(false);
		}
		let next = volumeStartRef.current.vol + deltaPx * sensitivity;
		next = Math.max(0, Math.min(1, next));
		if (audioRef.current) audioRef.current.volume = next;
		setVolume(next);
		setVolumeSliderPos(pos => (pos ? { x: e.clientX, y: pos.y } : { x: e.clientX, y: e.clientY - 40 }));
	};

	const handleVolumeMouseUp = () => {
		if (isVolumeDragging) setIsVolumeDragging(false);
		setVolumeSlide(false);
		volumeStartRef.current = null;
		setVolumeSliderPos(null);
		setShowVolumeSlider(false);
	};

	const toggleMute = () => {
		if (!audioRef.current) return;
		if (volumeDragTriggeredRef.current) {
			volumeDragTriggeredRef.current = false;
			return;
		}
		if (!muted) {
			const curr = audioRef.current.volume;
			if (curr > 0) prevVolRef.current = curr;
			setMuted(true);
		} else {
			setMuted(false);
			const restore = prevVolRef.current > 0 ? prevVolRef.current : volume > 0 ? volume : 0.5;
			if (audioRef.current) audioRef.current.volume = restore;
			setVolume(restore);
		}
	};

	useEffect(() => {
		if (isDragging) {
			window.addEventListener("mousemove", handleMouseMove);
			window.addEventListener("mouseup", handleMouseUp);
		} else {
			window.removeEventListener("mousemove", handleMouseMove);
			window.removeEventListener("mouseup", handleMouseUp);
		}

		return () => {
			window.removeEventListener("mousemove", handleMouseMove);
			window.removeEventListener("mouseup", handleMouseUp);
		};
	}, [isDragging]);

	useEffect(() => {
		if (isVolumeDragging) {
			window.addEventListener("mousemove", handleVolumeMouseMove);
			window.addEventListener("mouseup", handleVolumeMouseUp);
		} else {
			window.removeEventListener("mousemove", handleVolumeMouseMove);
			window.removeEventListener("mouseup", handleVolumeMouseUp);
		}

		return () => {
			window.removeEventListener("mousemove", handleVolumeMouseMove);
			window.removeEventListener("mouseup", handleVolumeMouseUp);
		};
	}, [isVolumeDragging]);

	/** The queue with its seek bar and button row: the whole player when nothing plays, else what slides up under the big player. */
	const queueView = (
		<>
			<div ref={queueScrollRef} className={"relative flex w-full flex-1 min-h-0 overflow-auto gap-2 p-2 px-3 flex-col duration-200"}>
				{failed && currentTrack && queueUp && <span className="ml-1.5 mt-1 text-xs font-semibold text-[#ff6b6b]">Couldn't play this song{queue.length ? " — skipping" : ""}</span>}
				<div className="flex flex-col items-start w-full mt-1.5">
					<QueueList dark={brightness === "dark"} variant="compact" />
				</div>
			</div>
			<div>
				{/* It only draws while music plays: paused or stopped it would be a blank band over the queue, so it folds away. */}
				{currentTrack && analyser && showVisualizer && settings["tracks-visualizer"] === true && settings["disable-visualizers"] !== true && (
					<div className={`flex justify-center items-center px-4 overflow-hidden transition-[height] duration-300 ${isPlaying && !loadingSong ? "h-12" : "h-0"}`}>
						<AudvisVisualizer analyser={analyser} isPlaying={isPlaying} width={250} height={20} color={brightness === "dark" ? "#FFFFFF" : "#000000"} opacity={0.6} scale={1} />
					</div>
				)}
				<div className="relative flex justify-center items-center h-9">
					<div ref={controlsRef} className={`absolute flex p-2.5 gap-2 w-full items-center transition-[bottom,opacity,visibility] duration-200 ${currentTrack ? "" : "-bottom-22 opacity-0 invisible pointer-events-none"}`}>
						<span className="font-medium">
							<PlaybackClock />
						</span>
						<span className={`w-full bg-(--text-tertiary) rounded-full overflow-hidden cursor-pointer transition-[height] duration-150 ease-out ${isDragging ? "h-2.5" : "h-2 hover:h-2.5"}`} onMouseDown={handleMouseDown} onClick={e => handleSeek(e.clientX)}>
							<span style={{ width: `var(--current, 0%)` }} className={`flex h-full rounded-full ${brightness === "dark" ? "bg-white" : "bg-black"} ${isDragging ? "" : "transition-[width] duration-200 ease-out"}`}></span>
						</span>
						<span className="font-medium">{formatTime(duration)}</span>
					</div>
				</div>
				{/* Audio Equalizer Panel */}
				{showEQ && (
					<div className="flex flex-col gap-3 p-4 bg-(--tertiary) rounded-lg mx-2 mt-2 mb-2">
						<h3 className="text-sm font-semibold text-(--text-primary)">Equalizer</h3>
						<div className="flex flex-col gap-4">
							{/* Bass Control */}
							<div className="flex flex-col gap-1.5">
								<div className="flex justify-between items-center">
									<label className="text-xs text-(--text-secondary)">Bass</label>
									<span className="text-xs font-mono tabular-nums text-(--text-secondary)">
										{eqBass > 0 ? "+" : ""}
										{eqBass.toFixed(1)} dB
									</span>
								</div>
								<Slider
									origin="center"
									min={-12}
									max={12}
									step={0.5}
									value={eqBass}
									ticks={13}
									onChange={setEqBass}
									onDoubleClick={() => setEqBass(0)}
								/>
							</div>

							{/* Mid Control */}
							<div className="flex flex-col gap-1.5">
								<div className="flex justify-between items-center">
									<label className="text-xs text-(--text-secondary)">Mid</label>
									<span className="text-xs font-mono tabular-nums text-(--text-secondary)">
										{eqMid > 0 ? "+" : ""}
										{eqMid.toFixed(1)} dB
									</span>
								</div>
								<Slider
									origin="center"
									min={-12}
									max={12}
									step={0.5}
									value={eqMid}
									ticks={13}
									onChange={setEqMid}
									onDoubleClick={() => setEqMid(0)}
								/>
							</div>

							{/* Treble Control */}
							<div className="flex flex-col gap-1.5">
								<div className="flex justify-between items-center">
									<label className="text-xs text-(--text-secondary)">Treble</label>
									<span className="text-xs font-mono tabular-nums text-(--text-secondary)">
										{eqTreble > 0 ? "+" : ""}
										{eqTreble.toFixed(1)} dB
									</span>
								</div>
								<Slider
									origin="center"
									min={-12}
									max={12}
									step={0.5}
									value={eqTreble}
									ticks={13}
									onChange={setEqTreble}
									onDoubleClick={() => setEqTreble(0)}
								/>
							</div>

							{/* Reset Button */}
							<button
								onClick={() => {
									setEqBass(0);
									setEqMid(0);
									setEqTreble(0);
								}}
								className="text-xs text-(--text-secondary) hover:text-(--text-primary) bg-(--secondary) hover:bg-(--text-primary)/10 cursor-pointer px-3 py-1.5 rounded-md duration-150"
							>
								Reset EQ
							</button>
						</div>
					</div>
				)}
				<div className={`flex min-max-1 w-(calc(100%-1rem)) m-2 p-1 rounded-xl overflow-x-auto overflow-y-hidden [scrollbar-width:none] items-start justify-between gap-0.5 ${brightness === "dark" ? "bg-[#ffffff10]" : "bg-[#00000025]"}`}>
					<div className={`flex gap-0.5 duration-150`}>
						<div className="flex gap-1">
							<button ref={playRef} title={platform.includes("Mac") ? "Play ⌃ + P" : "Play: Alt + S"} className="flex items-center justify-center p-2 hover:bg-(--text-primary)/10 text-(--text-secondary) hover:text-(--text-primary) rounded-lg cursor-pointer duration-150" onClick={() => void togglePlay()}>
								{isPlaying === false ? (
									<PlayIcon className="size-5 text-current stroke-current stroke-0.5 pointer-events-none" />
								) : loadingSong ? (
									<span aria-hidden className="block size-5 p-0.5 pointer-events-none">
										<span className="block size-full rounded-full border-2 border-current border-t-transparent animate-spin" />
									</span>
								) : (
									<PauseIcon className="size-5 text-current stroke-current stroke-0.5 pointer-events-none" />
								)}
							</button>
							<button title={platform.includes("Mac") ? "Previous Track ⌃ + ," : "Previous Track: Alt + ,"} className="flex items-center justify-center p-2 hover:bg-(--text-primary)/10 text-(--text-secondary) hover:text-(--text-primary) rounded-lg cursor-pointer duration-150" onClick={previous}>
								<BackwardIcon className="size-5 text-current pointer-events-none" />
							</button>
							<button
								title={platform.includes("Mac") ? "Next Track ⌃ + ." : "Next Track: Alt + ."}
								className="flex items-center justify-center p-2 hover:bg-(--text-primary)/10 text-(--text-secondary) hover:text-(--text-primary) rounded-lg cursor-pointer duration-150"
								onClick={() => {
									playNext();
								}}
							>
								<ForwardIcon className="size-5 text-current pointer-events-none" />
							</button>
						</div>
						<button
							title={platform.includes("Mac") ? "Loop ⌃ + L" : "Loop: Alt + L"}
							className={`flex items-center justify-center p-2 hover:bg-(--text-primary)/10 text-(--text-secondary) hover:text-(--text-primary) rounded-lg cursor-pointer duration-150 ${loop ? "text-(--text-primary)" : ""}`}
							onClick={() => {
								if (audioRef.current) {
									audioRef.current.loop = !loop;
								}
								setLoop(!loop);
							}}
						>
							<ArrowPathRoundedSquareIcon className="size-5 stroke-0.5 stroke-current text-current pointer-events-none" />
						</button>
						<SongFeedback track={currentTrack} buttonClassName="flex items-center justify-center p-2 hover:bg-(--text-primary)/10 text-(--text-secondary) hover:text-(--text-primary) rounded-lg cursor-pointer duration-150" iconClassName="size-5 pointer-events-none" />
						<VolumeHoverControl
							volume={volume}
							muted={muted}
							dark={brightness === "dark"}
							variant="popover"
							buttonClassName="flex items-center justify-center p-2 hover:bg-(--text-primary)/10 text-(--text-secondary) hover:text-(--text-primary) rounded-lg cursor-pointer duration-150"
							iconClassName="size-5 text-current pointer-events-none"
							onToggleMute={toggleMute}
							onButtonMouseDown={handleVolumeMouseDown}
							onChangeVolume={next => {
								if (muted && next > 0) setMuted(false);
								if (next > 0) prevVolRef.current = next;
								setVolume(next);
							}}
						/>
						<button title="Audio Equalizer" className={`flex items-center justify-center p-2 hover:bg-(--text-primary)/10 text-(--text-secondary) hover:text-(--text-primary) rounded-lg cursor-pointer duration-150 ${showEQ ? "text-(--text-primary)" : ""}`} onClick={() => setShowEQ(!showEQ)}>
							<AdjustmentsHorizontalIcon className="size-5 text-current pointer-events-none" />
						</button>
					</div>
					<div className="flex gap-0.5">
						<div
							title={platform.includes("Mac") ? "Toggle Big Player" : "Toggle Big Player"}
							className="flex items-center justify-center p-2 hover:bg-(--text-primary)/10 text-(--text-secondary) hover:text-(--text-primary) rounded-lg cursor-pointer duration-150"
							onClick={() => {
								if (playerView === "tracks") {
									changeView("bigplayer");
								} else {
									changeView("tracks");
								}
							}}
						>
							<RectangleGroupIcon className="size-5 text-current pointer-events-none" />
						</div>
						{dock === "side" && (
							<button type="button" ref={moveRef} {...moveAttrs} className="flex items-center justify-center p-2 hover:bg-(--text-primary)/10 text-(--text-secondary) hover:text-(--text-primary) rounded-lg cursor-pointer duration-150" onClick={openPositionMenu}>
								<ArrowsUpDownIcon className="size-5 text-current pointer-events-none" />
							</button>
						)}
						<button
							type="button"
							ref={lyricsRef}
							{...lyricsAttrs}
							disabled={!lyrics.lyrics}
							className={`flex items-center justify-center p-2 text-(--text-secondary) rounded-lg duration-150 cursor-pointer enabled:hover:bg-(--text-primary)/10 enabled:hover:text-(--text-primary) disabled:opacity-35 disabled:cursor-default ${currentTrack ? "" : "hidden"}`}
							onClick={() => openMusicPlayer("lyrics")}
						>
							<ChatBubbleBottomCenterTextIcon className="size-5 text-current pointer-events-none" />
						</button>
						<button title={currentTrack?.videoId ? "Watch in Full Player" : "Open Full Player"} className={`flex items-center justify-center p-2 hover:bg-(--text-primary)/10 text-(--text-secondary) hover:text-(--text-primary) rounded-lg cursor-pointer duration-150 ${currentTrack ? "" : "hidden"}`} onClick={() => openMusicPlayer(currentTrack?.videoId ? "video" : "cover")}>
							<ArrowsPointingOutIcon className="size-5 text-current pointer-events-none stroke-0.5 stroke-(--text-secondary) hover:stroke-(--text-primary)" />
						</button>
					</div>
				</div>
			</div>
		</>
	);

	const barProgress = (
		<div className="flex items-center gap-2 w-full px-4 pt-3.5 pb-0.5">
			<span className="text-xs font-medium text-(--text-secondary) tabular-nums shrink-0">
				<PlaybackClock />
			</span>
			<span className="w-full h-2 bg-(--text-tertiary) rounded-full overflow-hidden hover:h-2.5 cursor-pointer duration-150" onMouseDown={handleMouseDown} onClick={e => handleSeek(e.clientX)}>
				<span style={{ width: `var(--current, 0%)` }} className={`flex h-full pointer-events-none ${brightness === "dark" ? "bg-white" : "bg-black"}`} />
			</span>
			<span className="text-xs font-medium text-(--text-secondary) tabular-nums shrink-0">{formatTime(duration)}</span>
		</div>
	);

	const barBtnHover = brightness === "dark" ? "hover:bg-[#ffffff10]" : "hover:bg-[#00000010]";
	const releaseYear = useTrackReleaseYear(currentTrack);

	const barUI = (
		<div className="relative w-full">
			<div key={dock} ref={musicRef} className={`relative flex flex-col w-full rounded-2xl bg-(--secondary) text-(--text-primary) inset-shadow-(--inset-shadow-primary) overflow-hidden ${dock === "bottom" ? "qp-box-up" : "qp-box-down"}`}>
				<div className={`flex flex-col w-full ${dock === "bottom" ? "qp-inner-up" : "qp-inner-down"}`}>
					{barProgress}
					<div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2.5 px-2.5 py-2 min-w-0">
					<div className="flex items-center gap-2.5 min-w-0">
						<button type="button" className="relative shrink-0 size-10 rounded-lg overflow-hidden bg-(--primary) flex items-center justify-center cursor-pointer" onClick={() => (currentTrack ? openMusicPlayer(currentTrack.videoId ? "video" : "cover") : setBarQueueOpen(v => !v))}>
							{currentTrack?.cover ? <img src={currentTrack.cover} alt={currentTrack.title} className="size-full object-cover" /> : <MusicalNoteIcon className="size-5 text-(--text-secondary)" />}
							{currentTrack?.videoId && (
								<span className="absolute bottom-0.5 right-0.5 flex items-center justify-center size-4 rounded bg-black/75 text-white">
									<FilmIcon className="size-2.5 text-(--accent)" />
								</span>
							)}
						</button>
						<div className="flex flex-col items-start min-w-0 flex-1">
							{currentTrack ? (
								<>
									<span className={`max-w-full text-sm font-bold leading-tight truncate ${isLinkable(currentTrack) ? "cursor-pointer hover:underline" : ""}`} onClick={isLinkable(currentTrack) ? () => openTrackAlbum(currentTrack) : undefined}>
										{currentTrack.title}
									</span>
									{failed ? (
										<span className="max-w-full text-xs font-semibold text-[#ff6b6b] truncate">Couldn't play this song{queue.length ? " — skipping" : ""}</span>
									) : (
										<div className="flex items-center gap-2.5 max-w-full min-w-0 text-xs leading-tight">
											<span className="min-w-0 truncate font-medium text-(--text-secondary)">
												{(Array.isArray(currentTrack.artists) ? currentTrack.artists : currentTrack.artists ? [currentTrack.artists] : []).map((artist, i, all) => (
													<span key={`${artist}-${i}`}>
														<span className={isLinkable(currentTrack) ? "cursor-pointer hover:underline" : ""} onClick={isLinkable(currentTrack) ? () => openTrackArtist(currentTrack, artist) : undefined}>
															{artist}
														</span>
														{i < all.length - 1 && ", "}
													</span>
												))}
											</span>
											<span className="hidden sm:inline-flex items-center gap-2.5 shrink-0 font-medium text-(--text-tertiary) whitespace-nowrap">
												{releaseYear && <span>{releaseYear}</span>}
												<PlayCount title={currentTrack.title} artist={currentTrack.artists} skeleton={false} className="empty:hidden" />
											</span>
										</div>
									)}
								</>
							) : (
								<HolyText className="max-w-full text-sm font-semibold text-(--text-secondary) truncate" text="Nothing playing" />
							)}
						</div>
					</div>
					<div className="flex items-center justify-center gap-1 shrink-0">
						<button type="button" title={platform.includes("Mac") ? "Previous Track ⌃ + ," : "Previous Track: Alt + ,"} className={`flex items-center justify-center p-1.5 rounded-lg text-(--text-secondary) hover:text-(--text-primary) ${barBtnHover} cursor-pointer duration-150`} onClick={previous}>
							<BackwardIcon className="size-5 pointer-events-none" />
						</button>
						<button
							type="button"
							ref={playRef}
							title={platform.includes("Mac") ? "Play ⌃ + P" : "Play: Alt + S"}
							className={`flex size-9 items-center justify-center rounded-full cursor-pointer duration-150 ${brightness === "dark" ? "bg-[#ffffff1c] hover:bg-[#ffffff2c]" : "bg-[#00000014] hover:bg-[#00000024]"} text-(--text-primary)`}
							onClick={() => void togglePlay()}
						>
							{isPlaying === false ? (
								<PlayIcon className="size-5 translate-x-px pointer-events-none" />
							) : loadingSong ? (
								<span aria-hidden className="block size-4 rounded-full border-2 border-current border-t-transparent animate-spin pointer-events-none" />
							) : (
								<PauseIcon className="size-5 pointer-events-none" />
							)}
						</button>
						<button type="button" title={platform.includes("Mac") ? "Next Track ⌃ + ." : "Next Track: Alt + ."} className={`flex items-center justify-center p-1.5 rounded-lg text-(--text-secondary) hover:text-(--text-primary) ${barBtnHover} cursor-pointer duration-150`} onClick={() => playNext()}>
							<ForwardIcon className="size-5 pointer-events-none" />
						</button>
					</div>
					<div className="flex items-center justify-end gap-0.5 min-w-0">
						<div className="hidden sm:flex items-center gap-0.5">
							<button
								type="button"
								title={platform.includes("Mac") ? "Loop ⌃ + L" : "Loop: Alt + L"}
								className={`flex items-center justify-center p-1.5 rounded-lg ${barBtnHover} cursor-pointer duration-150 ${loop ? "text-(--text-primary)" : "text-(--text-secondary) hover:text-(--text-primary)"}`}
								onClick={() => {
									if (audioRef.current) audioRef.current.loop = !loop;
									setLoop(!loop);
								}}
							>
								<ArrowPathRoundedSquareIcon className="size-4.5 pointer-events-none" />
							</button>
							<SongFeedback track={currentTrack} buttonClassName={`flex items-center justify-center p-1.5 ${barBtnHover} text-(--text-secondary) hover:text-(--text-primary) rounded-lg cursor-pointer duration-150`} iconClassName="size-4.5 pointer-events-none" showPlaylist playlistMenuAlign="end" />
							<VolumeHoverControl
								volume={volume}
								muted={muted}
								dark={brightness === "dark"}
								variant="inline"
								buttonClassName={`flex items-center justify-center p-1.5 rounded-lg text-(--text-secondary) hover:text-(--text-primary) ${barBtnHover} cursor-pointer duration-150`}
								iconClassName="size-4.5 pointer-events-none"
								onToggleMute={toggleMute}
								onButtonMouseDown={handleVolumeMouseDown}
								onChangeVolume={next => {
									if (muted && next > 0) setMuted(false);
									if (next > 0) prevVolRef.current = next;
									setVolume(next);
								}}
							/>
							{currentTrack && (
								<>
									<button
										type="button"
										ref={lyricsRef}
										{...lyricsAttrs}
										disabled={!lyrics.lyrics}
										className={`flex items-center justify-center p-1.5 rounded-lg text-(--text-secondary) duration-150 ${lyrics.lyrics ? `hover:text-(--text-primary) ${barBtnHover} cursor-pointer` : "opacity-35 cursor-default"}`}
										onClick={() => openMusicPlayer("lyrics")}
									>
										<ChatBubbleBottomCenterTextIcon className="size-4.5 pointer-events-none" />
									</button>
									<button type="button" title={currentTrack?.videoId ? "Watch in Full Player" : "Open Full Player"} className={`flex items-center justify-center p-1.5 rounded-lg text-(--text-secondary) hover:text-(--text-primary) ${barBtnHover} cursor-pointer duration-150`} onClick={() => openMusicPlayer(currentTrack?.videoId ? "video" : "cover")}>
										<ArrowsPointingOutIcon className="size-4.5 pointer-events-none" />
									</button>
								</>
							)}
						</div>
						<button
							type="button"
							ref={queueToggleRef}
							{...queueToggleAttrs}
							className={`flex items-center justify-center p-1.5 rounded-lg ${barBtnHover} cursor-pointer duration-150 ${barQueueOpen ? "text-(--accent)" : "text-(--text-secondary) hover:text-(--text-primary)"}`}
							onClick={() => setBarQueueOpen(v => !v)}
						>
							<QueueListIcon className="size-4.5 pointer-events-none" />
						</button>
						<button type="button" ref={moveRef} {...moveAttrs} data-position={positionSetting} className={`flex items-center justify-center p-1.5 rounded-lg text-(--text-secondary) hover:text-(--text-primary) ${barBtnHover} cursor-pointer duration-150`} onClick={openPositionMenu}>
							<ArrowsUpDownIcon className="size-4.5 pointer-events-none" />
						</button>
						{currentTrack && (
							<button
								type="button"
								ref={moreRef}
								{...moreAttrs}
								aria-haspopup="menu"
								className={`flex items-center justify-center p-1.5 rounded-lg text-(--text-secondary) hover:text-(--text-primary) ${barBtnHover} cursor-pointer duration-150`}
								onClick={e => {
									e.preventDefault();
									e.stopPropagation();
									const rect = e.currentTarget.getBoundingClientRect();
									setContextMenu({ x: rect.right, y: dock === "bottom" ? rect.top - 6 : rect.bottom + 6, visible: true, items: moreOptions(currentTrack), align: "end" });
								}}
							>
								<EllipsisHorizontalIcon className="size-5 pointer-events-none" />
							</button>
						)}
					</div>
				</div>
				</div>
			</div>
			{barQueueMounted &&
				createPortal(
					<div
						ref={barQueueRef}
						style={barQueuePos ?? undefined}
						className={`fixed z-50 flex flex-col w-[min(340px,calc(100vw-24px))] max-h-[min(420px,calc(100dvh-180px))] rounded-2xl bg-(--secondary) text-(--text-primary) inset-shadow-(--inset-shadow-primary) overflow-hidden duration-150 ${
							brightness === "dark" ? "shadow-[0_12px_36px_#00000080]" : "shadow-[0_12px_32px_#00000024]"
						} ${barQueuePos ? "" : dock === "bottom" ? "right-3 bottom-28" : "right-3 top-42"} ${
							barQueueShown ? "translate-y-0 opacity-100" : dock === "bottom" ? "translate-y-2 opacity-0 pointer-events-none" : "-translate-y-2 opacity-0 pointer-events-none"
						}`}
					>
						<div className={`relative flex w-full flex-1 min-h-0 overflow-y-auto overscroll-contain gap-2 p-3 flex-col duration-500 ${barQueueShown ? "translate-y-0 opacity-100" : dock === "bottom" ? "translate-y-4 opacity-0" : "-translate-y-4 opacity-0"}`}>
							<QueueList dark={brightness === "dark"} variant="compact" />
						</div>
					</div>,
					portalTarget(),
				)}
		</div>
	);

	const sideUI = (
		<div className={(className ? `${className} ` : "") + "relative flex flex-col w-full h-full min-h-0"}>
			<div className={`flex flex-col justify-center h-full min-h-0 transition-[width] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${peek ? `w-88 ${(tabsLeft ?? settings["tabs-position"] === "left") ? "self-end" : ""}` : "w-full"}`}>
				<div
					ref={musicRef}
					// Default panels collapse to a rail tile that hugs its controls.
					className={`relative flex flex-col w-full h-full min-h-0 bg-(--secondary) inset-shadow-(--inset-shadow-primary) overflow-hidden transition-[border-radius] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${rail ? "[&>*:not([data-rail])]:hidden rounded-3xl" : "rounded-2xl"}`}
					// Rail controls act in place; anything else on the collapsed player opens the panels.
					onClickCapture={e => {
						if ((e.target as Element).closest?.("[data-rail-control]")) return;
						onOpenPanels?.();
					}}
				>
					{rail && (
						<div data-rail className="flex flex-col items-center justify-end h-full gap-1 py-1.5">
							{currentTrack?.cover ? (
								<img src={currentTrack.cover} alt="" className="size-8 shrink-0 rounded-full object-cover shadow-[0_2px_8px_#00000060]" />
							) : (
								<span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-(--primary)">
									<MusicalNoteIcon className="size-4 text-(--text-secondary)" />
								</span>
							)}
							<RailButton onClick={previous} dark={brightness === "dark"}>
								<BackwardIcon className="size-4" />
							</RailButton>
							<RailButton onClick={() => void togglePlay()} dark={brightness === "dark"} strong>
								{loadingSong ? <span className="block size-4 rounded-full border-2 border-current border-t-transparent animate-spin" /> : isPlaying ? <PauseIcon className="size-4" /> : <PlayIcon className="size-4 translate-x-px" />}
							</RailButton>
							<RailButton onClick={() => playNext()} dark={brightness === "dark"}>
								<ForwardIcon className="size-4" />
							</RailButton>
							<VolumeHoverControl
								volume={volume}
								muted={muted}
								dark={brightness === "dark"}
								variant="inline-vertical"
								railControl
								onOpenChange={onRailVolumeOpenChange}
								buttonClassName={`flex size-8 shrink-0 items-center justify-center rounded-full cursor-pointer duration-150 text-(--text-secondary) hover:text-(--text-primary) ${brightness === "dark" ? "hover:bg-[#ffffff14]" : "hover:bg-[#00000010]"}`}
								iconClassName="size-4"
								onToggleMute={toggleMute}
								onChangeVolume={next => {
									if (muted && next > 0) setMuted(false);
									if (next > 0) prevVolRef.current = next;
									setVolume(next);
								}}
							/>
						</div>
					)}
					{currentTrack ? (
						<div className="relative flex-1 min-h-0 overflow-hidden">
							{/* The big player sits over the queue, whose top shows below it. Opening the queue slides both up
							    until the player is out of view; the sliver (or the handle once open) can be dragged too. */}
							<div className={`absolute inset-0 ${queueDrag === null ? "transition-transform duration-500 ease-[cubic-bezier(0.32,0.72,0,1)]" : ""}`} style={{ transform: queueDrag === null ? (queueUp ? `translateY(calc(-100% + ${QUEUE_SLIVER}))` : "none") : `translateY(${queueDrag}px)` }}>
								<div ref={bigPlayerRef} inert={queueUp} className="absolute inset-x-0 top-0" style={{ height: `calc(100% - ${QUEUE_SLIVER})` }} onWheel={e => handleSideWheel(e, false)}>
									<div ref={bigPlayerScrollRef} className="relative flex flex-col w-full items-center h-full min-h-0 overflow-auto p-2.5 duration-200">
										{/* The player at the top, its song's and album's comments filling the space below (scrolling with it). */}
										<div className="flex flex-col items-center gap-4 w-full">
											<div className="group relative flex items-center justify-center w-full cursor-pointer" onMouseEnter={() => setIsHoveringCover(true)} onMouseLeave={() => setIsHoveringCover(false)} onClick={() => void togglePlay()}>
												{currentTrack?.cover ? (
													<img src={currentTrack.cover} alt={currentTrack.title} className="w-full aspect-square object-cover rounded-xl shadow-[0_0_20px_0px_#00000080]" />
												) : (
													<div className="w-full aspect-square rounded-2xl flex justify-center items-center bg-(--primary) text-(--text-secondary) inset-shadow-(--inset-shadow-primary) shadow-[0_0_20px_0px_#00000080]">
														<MusicalNoteIcon className="size-24 opacity-90" />
													</div>
												)}
												{settings["big-player-visualizer"] === true && settings["disable-visualizers"] !== true && showVisualizer && (
													<div className={`absolute rounded-xl overflow-hidden duration-300 drop-shadow-xl ${isHoveringCover === false ? "opacity-100 scale-100" : "opacity-0 scale-95"}`}>
														<AudvisVisualizer analyser={analyser} isPlaying={isPlaying} width={140} height={30} color={brightness === "dark" ? "#FFFFFF" : "#000000"} opacity={visualizerOpacity} scale={visualizerScale} />
													</div>
												)}
												{loadingSong && <div aria-hidden className="absolute size-12 rounded-full border-4 border-white border-t-transparent animate-spin drop-shadow-[0_0_10px_#000] pointer-events-none group-hover:opacity-0 duration-150" />}
												<div className="absolute group flex gap-3 opacity-0 group-hover:opacity-100 duration-150 z-10">
													<button
														className="opacity-80 hover:opacity-100 cursor-pointer duration-150"
														style={{ filter: "drop-shadow(0px 0px 10px #000)" }}
														onClick={e => {
															e.stopPropagation();
															previous();
														}}
													>
														<BackwardIcon className="size-12" />
													</button>
													{isPlaying === false ? (
														<PlayIcon style={{ filter: "drop-shadow(0px 0px 10px #000)" }} className="size-12 text-current stroke-current stroke-0.5 pointer-events-none" />
													) : (
														<PauseIcon style={{ filter: "drop-shadow(0px 0px 10px #000)" }} className="size-12 text-current stroke-current stroke-1 pointer-events-none" />
													)}
													<button
														className="opacity-80 hover:opacity-100 cursor-pointer duration-150"
														style={{ filter: "drop-shadow(0px 0px 10px #000)" }}
														onClick={e => {
															e.stopPropagation();
															playNext();
														}}
													>
														<ForwardIcon className="size-12" />
													</button>
												</div>
												<div className={`absolute flex flex-col items-center w-4/5 gap-3 z-10 text-white duration-150 pointer-events-none ${volumeSlide ? "" : "opacity-0 pointer-events-none"}`}>
													<span className="font-semibold text-2xl">{Math.round(volume * 100)}%</span>
													<span className={"flex w-full h-2 bg-[#ffffff40] rounded-full overflow-hidden"}>
														<span style={{ width: `${Math.round(volume * 100)}%` }} className="h-full bg-white rounded-full transition-[width] duration-100 ease-out"></span>
													</span>
												</div>
											</div>
											<div className="flex flex-col items-center justify-center w-full gap-2">
												<div className="flex flex-col items-center gap-1.5">
													<h1 className={`font-bold text-2xl leading-tight text-center ${isLinkable(currentTrack) ? "cursor-pointer hover:underline" : ""}`} onClick={isLinkable(currentTrack) ? () => openTrackAlbum(currentTrack!) : undefined}>
														{currentTrack?.title}
													</h1>
													<h2 className="font-semibold text-lg text-center leading-none mt-0.5">
														{(Array.isArray(currentTrack?.artists) ? currentTrack.artists : currentTrack?.artists ? [currentTrack.artists] : []).map((artist, i, all) => (
															<span key={`${artist}-${i}`}>
																<span className={isLinkable(currentTrack) ? "cursor-pointer hover:underline" : ""} onClick={isLinkable(currentTrack) ? () => openTrackArtist(currentTrack!, artist) : undefined}>
																	{artist}
																</span>
																{i < all.length - 1 && ", "}
															</span>
														))}
													</h2>
													{currentTrack &&
														(failed ? (
															<span className="text-xs font-semibold text-[#ff6b6b]">Couldn't play this song{queue.length ? " — skipping" : ""}</span>
														) : (
															<span className="flex items-center justify-center gap-2.5 text-xs font-medium opacity-60">
																<PlayCount title={currentTrack.title} artist={currentTrack.artists} skeleton={false} className="empty:hidden" />
																{releaseYear && <span>{releaseYear}</span>}
															</span>
														))}
												</div>
												<div className="flex w-full">
													<div className="relative flex justify-center items-center w-full h-9">
														<div className={"flex p-2.5 gap-2 w-full items-center"}>
															<span className="font-medium">
																<PlaybackClock />
															</span>
															<span className="w-full h-2 bg-(--text-tertiary) rounded-full overflow-hidden hover:h-2.5 cursor-pointer duration-150" onMouseDown={handleMouseDown} onClick={e => handleSeek(e.clientX)}>
																<span style={{ width: `var(--current, 0%)` }} className={`flex h-full ${brightness === "dark" ? "bg-white" : "bg-black"}`}></span>
															</span>
															<span className="font-medium">{formatTime(duration)}</span>
														</div>
													</div>
												</div>
												<div className="relative flex w-full flex-wrap gap-x-1.5 gap-y-1 items-center px-1">
													<SongFeedback track={currentTrack} buttonClassName="cursor-pointer opacity-50 hover:opacity-100 duration-150" iconClassName="size-6" showPlaylist />
													<VolumeHoverControl
														volume={volume}
														muted={muted}
														dark={brightness === "dark"}
														variant="popover"
														buttonClassName="cursor-pointer opacity-50 hover:opacity-100 duration-150"
														iconClassName="size-8 stroke-0.5 stroke-current"
														onToggleMute={toggleMute}
														onButtonMouseDown={handleVolumeMouseDown}
														onChangeVolume={next => {
															if (muted && next > 0) setMuted(false);
															if (next > 0) prevVolRef.current = next;
															setVolume(next);
														}}
													/>
													<button
														title="Repeat"
														className={`cursor-pointer duration-150 ${loop ? "opacity-100 hover:opacity-50" : "opacity-50 hover:opacity-100"}`}
														onClick={() => {
															setLoop(prev => !prev);
														}}
													>
														<ArrowPathRoundedSquareIcon className="size-8 stroke-0.5 stroke-current" />
													</button>
													<button
														type="button"
														ref={lyricsRef}
														{...lyricsAttrs}
														disabled={!lyrics.lyrics}
														className="cursor-pointer opacity-50 enabled:hover:opacity-100 disabled:opacity-20 disabled:cursor-default duration-150"
														onClick={() => openMusicPlayer("lyrics")}
													>
														<ChatBubbleBottomCenterTextIcon className="size-7 stroke-0.5 stroke-current" />
													</button>
													<button title={currentTrack?.videoId ? "Watch in Full Player" : "Open Full Player"} className="cursor-pointer opacity-50 hover:opacity-100 duration-150" onClick={() => openMusicPlayer(currentTrack?.videoId ? "video" : "cover")}>
														<ArrowsPointingOutIcon className="size-7 stroke-0.5 stroke-current" />
													</button>
													<button
														ref={moreRef}
														{...moreAttrs}
														aria-haspopup="menu"
														className="ml-auto cursor-pointer opacity-50 hover:opacity-100 duration-150"
														onClick={e => {
															e.preventDefault();
															e.stopPropagation();
															if (!currentTrack) return;
															const rect = e.currentTarget.getBoundingClientRect();
															setContextMenu({ x: rect.right, y: rect.bottom + 6, visible: true, items: moreOptions(currentTrack), align: "end" });
														}}
													>
														<EllipsisHorizontalIcon className="size-8 stroke-0.5 stroke-current" />
													</button>
												</div>
											</div>
										</div>
										<div className="w-full mt-5 px-1 pb-2">
											<MusicComments track={currentTrack} dark={brightness === "dark"} />
										</div>
									</div>
								</div>
								<div className="absolute inset-x-0 flex flex-col h-full" style={{ top: `calc(100% - ${QUEUE_SLIVER})` }} onWheel={e => handleSideWheel(e, !queueUp)}>
									<div className="mb-1 flex shrink-0 justify-center pt-2 pb-0.5 cursor-grab active:cursor-grabbing touch-none" onPointerDown={startQueueDrag} onPointerMove={moveQueueDrag} onPointerUp={endQueueDrag} onPointerCancel={endQueueDrag}>
										<span className="h-1 w-9 rounded-full bg-(--text-tertiary)" />
									</div>
									<div inert={!queueUp} className="flex flex-col flex-1 min-h-0">
										{queueView}
									</div>
									{/* Closed, the whole sliver opens the queue (tap, drag up, or scroll down). Outside the inert queue, which takes no pointer events. */}
									{!queueUp && <div className="absolute inset-0 cursor-grab touch-none" onPointerDown={startQueueDrag} onPointerMove={moveQueueDrag} onPointerUp={endQueueDrag} onPointerCancel={endQueueDrag} />}
								</div>
							</div>
						</div>
					) : (
						queueView
					)}
				</div>
			</div>
		</div>
	);

	const ui = dock === "side" ? sideUI : barUI;

	return (
		<>
			{/* Owned directly by QuickPlayer (outside the portal) so moving between side, bottom, and top never interrupts playback.
			    src is managed imperatively in useEffect / stopPlayback so React re-renders never re-apply a cleared or retried URL. */}
			<audio
				ref={audioRef}
				loop={loop}
				autoPlay={false}
				className="hidden pointer-events-none"
				onTimeUpdate={() => {
					if (!useMusicStore.getState().currentTrack) return;
					const next = audioRef.current?.currentTime || 0;
					const prev = usePlaybackStore.getState().currentTime;
					if (Math.abs(next - prev) >= 0.12 || next === 0) setCurrentTime(next);
				}}
				onLoadedMetadata={() => {
					const track = useMusicStore.getState().currentTrack;
					if (!track) return;
					usePlaybackStore.setState({ duration: audioRef.current?.duration || 0, durationTrackId: track.id });
				}}
				onLoadStart={() => setBuffering(!!useMusicStore.getState().currentTrack && !!audioRef.current?.getAttribute("src"))}
				onWaiting={() => {
					if (useMusicStore.getState().currentTrack) setBuffering(true);
				}}
				onPlaying={() => {
					if (isAudioBlocked() || !useMusicStore.getState().currentTrack) {
						audioRef.current?.pause();
						setIsPlaying(false);
						setBuffering(false);
						return;
					}
					setBuffering(false);
				}}
				onCanPlay={() => audioRef.current?.paused && setBuffering(false)}
				onEmptied={() => setBuffering(false)}
				onPlay={() => {
					if (isAudioBlocked() || !useMusicStore.getState().currentTrack) {
						audioRef.current?.pause();
						setIsPlaying(false);
						setBuffering(false);
						return;
					}
					setIsPlaying(true);
				}}
				onError={() => {
					setBuffering(false);
					handleAudioError();
				}}
				onPause={() => {
					setIsPlaying(false);
					setBuffering(false);
				}}
				onEnded={() => {
					setBuffering(false);
					setIsPlaying(false);
					if (isAudioBlocked()) return;
					// The one place a finished song moves on. It plays the next song in the list, which keeps the radio mix.
					const { currentTrack: now, queue: upcoming } = useMusicStore.getState();
					if (now && audioRef.current?.getAttribute("src") && !loop && upcoming.length > 0) useMusicStore.getState().playFromQueue(upcoming[0].id);
				}}
			/>
			{portalHost ? createPortal(ui, portalHost) : ui}
			{isVolumeDragging && showVolumeSlider && volumeSliderPos && (
				<div className="fixed z-50 select-none pointer-events-none media-toast-in" style={{ left: volumeSliderPos.x - 80, top: volumeSliderPos.y - 48 }}>
					<div className="px-3 py-2 rounded-lg shadow-[0_6px_24px_#00000050] bg-(--secondary) inset-shadow-(--inset-shadow-primary)">
						<div className="w-40 h-2 rounded-full bg-(--text-tertiary) overflow-hidden">
							<div style={{ width: `${Math.round(volume * 100)}%` }} className="h-full bg-white rounded-full transition-[width] duration-100 ease-out"></div>
						</div>
						<div className="mt-1 text-xs text-(--text-secondary) text-center font-medium tabular-nums">{Math.round(volume * 100)}%</div>
					</div>
				</div>
			)}
			{contextMenu?.visible && <ContextMenu items={contextMenu.items} position={{ x: contextMenu.x, y: contextMenu.y }} align={contextMenu.align} onClose={() => setContextMenu(null)} />}
		</>
	);
};

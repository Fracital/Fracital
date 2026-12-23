import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import {
	AdjustmentsHorizontalIcon,
	ArrowPathRoundedSquareIcon,
	ArrowsPointingInIcon,
	ArrowsPointingOutIcon,
	BackwardIcon,
	ChatBubbleBottomCenterTextIcon,
	ChevronUpIcon,
	FilmIcon,
	ForwardIcon,
	InformationCircleIcon,
	ChatBubbleOvalLeftIcon,
	MusicalNoteIcon,
	PauseIcon,
	PhotoIcon,
	PlayIcon,
	QueueListIcon,
	SpeakerWaveIcon,
	SpeakerXMarkIcon,
} from "@heroicons/react/24/solid";
import { useMusicStore, usePlaybackStore, useSettingsStore, useTabsStore } from "../../store";
import type { Track } from "../../types";
import { NowPlayingTabIcon } from "../../components/NowPlayingTabIcon";
import { AudvisVisualizer } from "../../components/AudvisVisualizer";
import { formatTime, getAudio, getCurrentPlaybackTime, isPlaybackBlocked, isPlayerUrl, next, nowPlayingTitle, parsePlayerMode, play, playerUrl, previous, seek, setPlaybackOwner, setVolume, toggleLoop, toggleMute, togglePlay, type PlaybackOwner, type PlayerMode } from "../../libs/playback";
import { LYRICS_SOURCE_LABELS, useTrackLyrics, type Lyrics } from "../../libs/lyrics";
import { activeLineIndex, groupLyricWords, wordProgress, type LyricLine } from "../../libs/lrc";
import { PlayCount } from "../../components/PlayCount";
import { AddToPlaylistButton } from "../../components/PlaylistMenu";
import { SongFeedback } from "../../components/SongFeedback";
import { QueueList } from "../../components/QueueList";
import { trackFromPlayer } from "../../libs/playlists";
import { cleanAlbumTitle, getAlbumInfo, getMusicVideo, getSongCredits, getSongInfo, type AlbumInfo, type SongCredits, type SongInfo } from "../../libs/music-service";
import { isLinkable, openArtistByName, openTrackAlbum, openTrackArtist, trackArtists } from "../../libs/trackLinks";
import { HolyLink } from "../../components/common/HolyLink";
import { HolyText } from "../../components/common/HolyText";
import { Slider } from "../../components/common/Slider";
import { SlidingPillGroup } from "../../components/common/SlidingPillGroup";
import { useHolyAttr } from "../../libs/holy-attr";
import { reducedMotion } from "../../libs/motion";
import { QUEUE_CLEARED_EVENT } from "../../libs/radio";
import { MusicComments } from "../../components/MusicComments";

interface MusicPlayerProps {
	query?: string;
	className?: string;
	/** Embedded in about:music: shared navigation & search controls rendered inside the player's top bar. */
	header?: ReactNode;
	/** Embedded in about:music: closing returns to browsing instead of closing the tab. */
	onClose?: () => void;
}

const artistText = (track: Track | null) => (track ? (Array.isArray(track.artists) ? track.artists.join(", ") : track.artists) : "");

const Cover = ({ track, className }: { track: Track | null; className?: string }) =>
	track?.cover ? (
		<img src={track.cover} alt={track.title} className={`aspect-square object-cover ${className ?? ""}`} />
	) : (
		<div className={`aspect-square flex justify-center items-center bg-(--primary) text-(--text-secondary) inset-shadow-(--inset-shadow-primary) ${className ?? ""}`}>
			<MusicalNoteIcon className="size-1/3 opacity-90" />
		</div>
	);

const SeekBar = ({ dark }: { dark: boolean }) => {
	const currentTime = usePlaybackStore(state => state.currentTime);
	const duration = usePlaybackStore(state => state.duration);
	const barRef = useRef<HTMLDivElement>(null);
	const [dragTime, setDragTime] = useState<number | null>(null);

	const timeAt = (clientX: number) => {
		const rect = barRef.current?.getBoundingClientRect();
		if (!rect || !duration) return 0;
		return Math.min(Math.max((clientX - rect.left) / rect.width, 0), 1) * duration;
	};

	const shown = dragTime ?? currentTime;
	const percent = duration ? (shown / duration) * 100 : 0;

	return (
		<div className="flex w-full flex-col gap-1.5 @lg:flex-row @lg:items-center @lg:gap-3 select-none">
			<span className="hidden @lg:inline-block w-13 shrink-0 text-right text-lg font-semibold tabular-nums text-(--text-primary)">{formatTime(shown)}</span>
			<div
				ref={barRef}
				className={`relative w-full @lg:flex-1 h-2 hover:h-2.5 @lg:h-2.5 @lg:hover:h-3 rounded-full overflow-hidden cursor-pointer touch-none duration-150 ${dragTime !== null ? "h-2.5 @lg:h-3" : ""} ${dark ? "bg-[#ffffff4d]" : "bg-[#00000024]"}`}
				onPointerDown={e => {
					if (!duration) return;
					e.currentTarget.setPointerCapture(e.pointerId);
					setDragTime(timeAt(e.clientX));
				}}
				onPointerMove={e => {
					if (dragTime !== null) setDragTime(timeAt(e.clientX));
				}}
				onPointerUp={e => {
					if (dragTime === null) return;
					seek(timeAt(e.clientX));
					setDragTime(null);
				}}
				onPointerCancel={() => setDragTime(null)}
			>
				<div style={{ width: `${percent}%` }} className={`h-full rounded-full bg-(--accent) ${dragTime !== null ? "" : "transition-[width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]"}`} />
			</div>
			<span className="hidden @lg:inline-block w-13 shrink-0 text-lg font-semibold tabular-nums text-(--text-primary)">{formatTime(duration)}</span>
			<div className="flex @lg:hidden w-full items-center justify-between text-xs font-semibold tabular-nums text-(--text-secondary)">
				<span>{formatTime(shown)}</span>
				<span>{formatTime(duration)}</span>
			</div>
		</div>
	);
};

const VolumeControl = ({ dark, buttonClassName, iconClassName = "size-7" }: { dark: boolean; buttonClassName: string; iconClassName?: string }) => {
	const volume = usePlaybackStore(state => state.volume);
	const muted = usePlaybackStore(state => state.muted);
	const [dragging, setDragging] = useState(false);
	const draggingRef = useRef(false);
	const trackRef = useRef<HTMLDivElement>(null);
	const shown = muted ? 0 : volume;

	const currentVolume = () => {
		const state = usePlaybackStore.getState();
		return state.muted ? 0 : state.volume;
	};

	const setFromPointer = (clientY: number) => {
		const rect = trackRef.current?.getBoundingClientRect();
		if (rect) setVolume((rect.bottom - clientY) / rect.height);
	};

	const endDrag = () => {
		draggingRef.current = false;
		setDragging(false);
	};

	const open = dragging
		? "opacity-100 pointer-events-auto translate-y-0 scale-100"
		: "opacity-0 pointer-events-none translate-y-2 scale-95 group-hover/volume:opacity-100 group-hover/volume:pointer-events-auto group-hover/volume:translate-y-0 group-hover/volume:scale-100 group-has-[:focus-visible]/volume:opacity-100 group-has-[:focus-visible]/volume:pointer-events-auto group-has-[:focus-visible]/volume:translate-y-0 group-has-[:focus-visible]/volume:scale-100";

	return (
		<div className="group/volume relative flex">
			<div className={`absolute bottom-full left-1/2 -translate-x-1/2 pb-2 z-10 origin-bottom transition-[opacity,translate,scale] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] ${open}`}>
				<div className={`p-1.5 rounded-full backdrop-blur-md shadow-[0_6px_24px_#00000050] transition-colors duration-150 ${dark ? "hover:bg-[#ffffff20] bg-[#ffffff12]" : "bg-[#00000020]"}`}>
					<div
						ref={trackRef}
						role="slider"
						tabIndex={0}
						aria-label="Volume"
						aria-orientation="vertical"
						aria-valuemin={0}
						aria-valuemax={100}
						aria-valuenow={Math.round(shown * 100)}
						title={`Volume ${Math.round(shown * 100)}%`}
						className={`relative h-32 rounded-full overflow-hidden cursor-pointer touch-none outline-none focus-visible:ring-2 focus-visible:ring-(--accent) transition-[width] duration-150 ease-out ${dragging ? "w-3.5" : "w-3 hover:w-3.5"} ${dark ? "bg-[#ffffff24]" : "bg-[#0000001c]"}`}
						onPointerDown={e => {
							if (e.button !== 0) return;
							e.preventDefault();
							e.currentTarget.setPointerCapture(e.pointerId);
							draggingRef.current = true;
							setDragging(true);
							setFromPointer(e.clientY);
						}}
						onPointerMove={e => {
							if (draggingRef.current) setFromPointer(e.clientY);
						}}
						onPointerUp={e => {
							if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
							endDrag();
						}}
						onPointerCancel={endDrag}
						onLostPointerCapture={endDrag}
						onWheel={e => setVolume(currentVolume() - Math.sign(e.deltaY) * 0.05)}
						onKeyDown={e => {
							const steps: Record<string, number> = { ArrowUp: 0.05, ArrowRight: 0.05, ArrowDown: -0.05, ArrowLeft: -0.05, PageUp: 0.1, PageDown: -0.1 };
							if (e.key in steps) setVolume(currentVolume() + steps[e.key]);
							else if (e.key === "Home") setVolume(0);
							else if (e.key === "End") setVolume(1);
							else return;
							e.preventDefault();
						}}
					>
						<div style={{ height: `${shown * 100}%` }} className={`absolute inset-x-0 bottom-0 rounded-full ${dark ? "bg-white" : "bg-black"} ${dragging ? "" : "transition-[height] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]"}`} />
					</div>
				</div>
			</div>
			<button title={muted ? "Unmute" : "Mute"} className={buttonClassName} onMouseDown={e => e.preventDefault()} onClick={toggleMute}>
				{muted || volume === 0 ? <SpeakerXMarkIcon className={iconClassName} /> : <SpeakerWaveIcon className={iconClassName} />}
			</button>
		</div>
	);
};

const EQ_BANDS = [
	{ key: "eqBass", set: "setEqBass", label: "Bass" },
	{ key: "eqMid", set: "setEqMid", label: "Mid" },
	{ key: "eqTreble", set: "setEqTreble", label: "Treble" },
] as const;

/** Bass/mid/treble popover; shares its gains with the side panel player's equalizer. */
const EqControl = ({ dark, buttonClassName }: { dark: boolean; buttonClassName: string }) => {
	const [open, setOpen] = useState(false);
	const ref = useRef<HTMLDivElement>(null);
	const eq = usePlaybackStore(useShallow(state => ({ eqBass: state.eqBass, eqMid: state.eqMid, eqTreble: state.eqTreble })));
	const adjusted = eq.eqBass !== 0 || eq.eqMid !== 0 || eq.eqTreble !== 0;

	useEffect(() => {
		if (!open) return;
		const onPointer = (e: PointerEvent) => {
			if (!ref.current?.contains(e.target as Node)) setOpen(false);
		};
		const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
		document.addEventListener("pointerdown", onPointer);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("pointerdown", onPointer);
			document.removeEventListener("keydown", onKey);
		};
	}, [open]);

	const trackTone = dark ? "bg-[#ffffff30]" : "bg-[#00000020]";
	return (
		<div ref={ref} className="relative flex">
			<button title="Equalizer" aria-haspopup="dialog" aria-expanded={open} className={`${buttonClassName} ${open || adjusted ? "text-(--accent)!" : ""}`} onClick={() => setOpen(o => !o)}>
				<AdjustmentsHorizontalIcon className="size-5" />
			</button>
			{open && (
				<div
					role="dialog"
					aria-label="Equalizer"
					className={`absolute top-full right-0 z-30 mt-2 flex w-64 max-w-[calc(100cqw-1.5rem)] flex-col gap-4 rounded-2xl p-4 backdrop-blur-xl shadow-[0_10px_40px_#00000060] ${dark ? "bg-[#1a1a1ad0] border border-[#ffffff26]" : "bg-[#ffffffd8] border border-[#00000014]"}`}
				>
					<h3 className="text-sm font-semibold text-(--text-primary)">Equalizer</h3>
					{EQ_BANDS.map(band => {
						const value = eq[band.key];
						return (
							<label key={band.key} className="flex flex-col gap-1.5">
								<span className="flex justify-between text-xs text-(--text-secondary)">
									{band.label}
									<span className="font-mono tabular-nums">
										{value > 0 ? "+" : ""}
										{value.toFixed(1)} dB
									</span>
								</span>
								{/* The fill grows out from 0 dB in the middle. */}
								<Slider origin="center" min={-12} max={12} step={0.5} value={value} trackClassName={trackTone} onChange={next => usePlaybackStore.getState()[band.set](next)} onDoubleClick={() => usePlaybackStore.getState()[band.set](0)} />
							</label>
						);
					})}
					<button
						disabled={!adjusted}
						className={`self-end px-3 py-1 rounded-full text-xs font-semibold duration-150 enabled:cursor-pointer disabled:opacity-40 ${dark ? "bg-[#ffffff1f] enabled:hover:bg-[#ffffff33]" : "bg-[#00000012] enabled:hover:bg-[#00000022]"}`}
						onClick={() => {
							const { setEqBass, setEqMid, setEqTreble } = usePlaybackStore.getState();
							setEqBass(0);
							setEqMid(0);
							setEqTreble(0);
						}}
					>
						Reset
					</button>
				</div>
			)}
		</div>
	);
};

/** Imperatively drives word-by-word karaoke fill via CSS `--p` at 60fps without React re-renders per frame. */
const WordSyncedLine = ({
	line,
	nextLineTime,
	litColor,
	dimColor,
	onWordClick,
}: {
	line: LyricLine;
	nextLineTime: number | null;
	litColor: string;
	dimColor: string;
	onWordClick?: (time: number) => void;
}) => {
	const words = line.words!;
	const spanRefs = useRef<(HTMLSpanElement | null)[]>([]);
	const isPlaying = usePlaybackStore(state => state.isPlaying);
	const groups = useMemo(() => {
		const grouped = groupLyricWords(words);
		let idx = 0;
		return grouped.map(cluster => cluster.map(word => ({ word, idx: idx++ })));
	}, [words]);

	useEffect(() => {
		const lineFallbackEnd = line.end !== undefined && line.end > (line.time ?? 0) ? line.end : (nextLineTime ?? (line.time ?? 0) + 4);
		const snap = reducedMotion();

		const paint = (t: number) => {
			for (let i = 0; i < words.length; i++) {
				const el = spanRefs.current[i];
				if (!el) continue;
				const nextWordTime = i + 1 < words.length ? words[i + 1].time : lineFallbackEnd;
				const p = wordProgress(words[i], nextWordTime, t);
				const pct = snap ? (p > 0 ? 100 : 0) : Math.round(p * 1000) / 10;
				el.style.setProperty("--p", `${pct}%`);
			}
		};

		paint(getCurrentPlaybackTime());
		const unsubscribe = usePlaybackStore.subscribe((state, prev) => {
			if (state.currentTime !== prev.currentTime) paint(getCurrentPlaybackTime());
		});

		if (!isPlaying) return unsubscribe;

		let raf = 0;
		const tick = () => {
			if (!document.hidden) paint(getCurrentPlaybackTime());
			raf = requestAnimationFrame(tick);
		};
		raf = requestAnimationFrame(tick);
		return () => {
			cancelAnimationFrame(raf);
			unsubscribe();
		};
	}, [line, words, nextLineTime, isPlaying]);

	return (
		<span
			style={
				{
					"--word-lit": litColor,
					"--word-dim": dimColor,
				} as React.CSSProperties
			}
		>
			{groups.map((cluster, gi) => (
				<span key={gi}>
					{gi > 0 && " "}
					<span className="inline-block whitespace-nowrap">
						{cluster.map(({ word, idx }) => (
							<span
								key={idx}
								ref={el => {
									spanRefs.current[idx] = el;
								}}
								data-w={idx}
								className={word.background ? "text-[0.82em] opacity-80" : undefined}
								style={{
									backgroundImage: "linear-gradient(90deg, var(--word-lit) 0%, var(--word-lit) var(--p, 0%), var(--word-dim) var(--p, 0%), var(--word-dim) 100%)",
									WebkitBackgroundClip: "text",
									backgroundClip: "text",
									color: "transparent",
								}}
								onClick={
									onWordClick
										? e => {
												e.stopPropagation();
												onWordClick(word.time);
											}
										: undefined
								}
							>
								{word.text.replace(/ +$/, "")}
							</span>
						))}
					</span>
				</span>
			))}
		</span>
	);
};

/** Tracks the active lyric line tightly using rAF for word-synced lyrics and store ticks otherwise. */
const useActiveLyricIndex = (lyrics: Lyrics | null | undefined): number => {
	const [active, setActive] = useState(-1);
	const isPlaying = usePlaybackStore(state => state.isPlaying);

	useEffect(() => {
		if (!lyrics?.synced) {
			setActive(-1);
			return;
		}
		const lead = lyrics.wordSynced ? 0.06 : 0.15;
		const compute = (t: number) => activeLineIndex(lyrics.lines, t + lead);
		setActive(compute(getCurrentPlaybackTime()));
		const unsubscribe = usePlaybackStore.subscribe((state, prev) => {
			if (state.currentTime === prev.currentTime) return;
			const nextIdx = compute(getCurrentPlaybackTime());
			setActive(cur => (cur === nextIdx ? cur : nextIdx));
		});
		if (!lyrics.wordSynced || !isPlaying) return unsubscribe;

		let raf = 0;
		const tick = () => {
			if (!document.hidden) {
				const nextIdx = compute(getCurrentPlaybackTime());
				setActive(cur => (cur === nextIdx ? cur : nextIdx));
			}
			raf = requestAnimationFrame(tick);
		};
		raf = requestAnimationFrame(tick);
		return () => {
			cancelAnimationFrame(raf);
			unsubscribe();
		};
	}, [lyrics, isPlaying]);

	return active;
};

const LyricsPanel = ({ lyrics, compact = false }: { lyrics: Lyrics | null | undefined; compact?: boolean }) => {
	const active = useActiveLyricIndex(lyrics);
	const containerRef = useRef<HTMLDivElement>(null);
	const lineRefs = useRef<(HTMLButtonElement | null)[]>([]);
	const userScrollUntil = useRef(0);

	// Reset manual-scroll hold when switching tracks/lyrics.
	useEffect(() => {
		userScrollUntil.current = 0;
	}, [lyrics]);

	useEffect(() => {
		const container = containerRef.current;
		const line = lineRefs.current[Math.max(active, 0)];
		if (!container || !line || Date.now() < userScrollUntil.current) return;
		container.scrollTo({ top: line.offsetTop - container.clientHeight / 2 + line.offsetHeight / 2, behavior: document.hidden || reducedMotion() ? "instant" : "smooth" });
	}, [active, lyrics]);

	useEffect(() => {
		const container = containerRef.current;
		if (!container) return;
		// Fade an edge only when there are more lyrics past it; the fade grows with the hidden distance.
		// The top fade waits until the first line has scrolled out so it never dims the first line at rest.
		// Set as CSS variables so scrolling doesn't re-render every line.
		const updateFade = () => {
			const maxFade = container.clientHeight * 0.15;
			const firstLine = container.firstElementChild?.firstElementChild as HTMLElement | null | undefined;
			const firstLineBottom = firstLine ? firstLine.offsetTop + firstLine.offsetHeight : 0;
			const above = container.scrollTop - firstLineBottom;
			const below = container.scrollHeight - container.clientHeight - container.scrollTop;
			container.style.setProperty("--fade-top", `${Math.min(Math.max(above, 0), maxFade)}px`);
			container.style.setProperty("--fade-bottom", `${Math.min(Math.max(below, 0), maxFade)}px`);
		};
		updateFade();
		container.addEventListener("scroll", updateFade, { passive: true });
		const observer = new ResizeObserver(updateFade);
		observer.observe(container);
		if (container.firstElementChild) observer.observe(container.firstElementChild);
		return () => {
			container.removeEventListener("scroll", updateFade);
			observer.disconnect();
		};
	}, [lyrics]);

	if (lyrics === undefined) {
		return <div className="flex h-full items-center justify-center text-(--text-secondary) animate-pulse">Looking for lyrics…</div>;
	}

	if (lyrics === null) {
		return (
			<div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-(--text-secondary)">
				<ChatBubbleBottomCenterTextIcon className="size-10 opacity-60" />
				<span className="text-lg font-semibold text-(--text-primary)">No lyrics found</span>
				<span className="text-sm max-w-72">
					Use <span className="font-semibold">Add Lyrics</span> in the library&apos;s track menu to add an LRC, SRT or TXT file.
				</span>
			</div>
		);
	}

	return (
		<div
			ref={containerRef}
			className={`relative h-full overflow-y-auto ${compact ? "p-5" : "p-6"}`}
			style={{ maskImage: "linear-gradient(to bottom, transparent, black var(--fade-top, 0px), black calc(100% - var(--fade-bottom, 0px)), transparent)" }}
			onWheel={() => (userScrollUntil.current = Date.now() + 3000)}
			onTouchMove={() => (userScrollUntil.current = Date.now() + 3000)}
		>
			<div className={`flex flex-col ${compact ? "gap-2.5" : "gap-3"}`}>
				{lyrics.lines.map((line, i) =>
					lyrics.synced ? (
						<button
							key={i}
							ref={el => {
								lineRefs.current[i] = el;
							}}
							className={`text-left font-bold leading-snug origin-left cursor-pointer duration-300 ${compact ? "text-lg @lg:text-xl @4xl:text-2xl" : "text-xl @lg:text-2xl @4xl:text-3xl"} ${line.breakBefore ? "mt-6" : ""} ${
								i === active ? "text-(--text-primary) scale-100" : i < active ? "text-(--text-tertiary) opacity-70 hover:opacity-100 scale-95" : "text-(--text-secondary) opacity-60 hover:opacity-100 scale-95"
							}`}
							onClick={() => {
								userScrollUntil.current = 0;
								seek(line.time ?? 0);
								void play();
							}}
						>
							{i === active && line.words?.length ? (
								<WordSyncedLine
									line={line}
									nextLineTime={lyrics.lines[i + 1]?.time ?? null}
									litColor="var(--text-primary)"
									dimColor="color-mix(in srgb, var(--text-primary) 38%, transparent)"
									onWordClick={wordTime => {
										userScrollUntil.current = 0;
										seek(wordTime);
										void play();
									}}
								/>
							) : (
								line.text || "♪"
							)}
						</button>
					) : (
						<p key={i} className={`${compact ? "text-base @lg:text-lg" : "text-xl"} font-semibold leading-snug text-(--text-primary) ${line.breakBefore ? "mt-5" : ""}`}>
							{line.text}
						</p>
					),
				)}
			</div>
			<p className="mt-8 text-xs text-(--text-tertiary)">{LYRICS_SOURCE_LABELS[lyrics.source]}</p>
		</div>
	);
};

const songKey = (track: Track) => `${track.title}|${artistText(track)}|${track.albumId ?? ""}`;

/** The release year: from the file's tags for uploads, otherwise looked up from the album or single. */
const useReleaseYear = (track: Track | null) => {
	const raw = track?.year instanceof Date ? String(track.year.getFullYear()) : String(track?.year ?? "");
	const local = /^\d{4}/.test(raw) ? raw.slice(0, 4) : null;
	const key = track ? songKey(track) : "";
	const [fetched, setFetched] = useState<{ key: string; year: string | null } | null>(null);
	useEffect(() => {
		if (!track || local || !isLinkable(track)) return;
		let alive = true;
		getSongInfo(track.title, trackArtists(track)[0], track.albumId)
			.then(r => alive && setFetched({ key, year: r.releaseDate ? r.releaseDate.slice(0, 4) : null }))
			.catch(error => console.warn("Song release date lookup failed:", error));
		return () => {
			alive = false;
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [key, local]);
	return local ?? (fetched?.key === key ? fetched.year : null);
};

const compactCount = (count: number) => new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(count);

// A data value (the song's length), formatted like "3 minutes 6 seconds".
const spokenDuration = (seconds: number) => {
	const total = Math.round(seconds);
	const parts: [number, string][] = [
		[Math.floor(total / 3600), "hour"],
		[Math.floor((total % 3600) / 60), "minute"],
		[total % 60, "second"],
	];
	return parts
		.filter(([n]) => n > 0)
		.map(([n, unit]) => `${n} ${unit}${n === 1 ? "" : "s"}`)
		.join(" ");
};

const releaseDateLabel = (date: string | null, track: Track) => {
	const value = date || (track.year instanceof Date ? String(track.year.getFullYear()) : String(track.year || ""));
	if (!value || /^(unknown|false|null)$/i.test(value)) return null;
	if (/^\d{4}-\d{2}-\d{2}/.test(value)) {
		const parsed = new Date(value);
		if (!Number.isNaN(parsed.getTime())) return parsed.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
	}
	return value.slice(0, 4);
};

/** Song bio and release details; album-level Last.fm details fill any missing track data. */
const InfoPanel = ({ track }: { track: Track }) => {
	const duration = usePlaybackStore(state => state.duration);
	const key = `${songKey(track)}|${track.album}`;
	const artist = trackArtists(track)[0] ?? "";
	const albumTitle = track.album && !/^unknown/i.test(track.album) ? cleanAlbumTitle(track.album) : track.title;
	const [trackResult, setTrackResult] = useState<{ key: string; data: SongInfo | null } | null>(null);
	const [albumResult, setAlbumResult] = useState<{ key: string; data: AlbumInfo | null } | null>(null);
	const [detailsOpen, setDetailsOpen] = useState(true);
	const { ref: detailsTitleRef, placeholder: detailsTitle } = useHolyAttr({ title: detailsOpen ? "Collapse release details" : "Expand release details" });
	const trackData = trackResult?.key === key ? trackResult.data : null;
	const albumData = albumResult?.key === key ? albumResult.data : null;
	const bio = trackData?.bio ?? albumData?.bio ?? null;
	const sourceUrl = bio ? (trackData?.bio ? (trackData.sourceUrl ?? trackData.bio.url) : albumData?.bio?.url) : trackData?.sourceUrl;

	useEffect(() => {
		let alive = true;
		if (!artist) return;

		getSongInfo(track.title, artist, track.albumId)
			.then(data => alive && setTrackResult({ key, data }))
			.catch(error => {
				console.warn("Song info lookup failed:", error);
				if (alive) setTrackResult({ key, data: null });
			});
		getAlbumInfo({ id: track.albumId ?? "", title: albumTitle, artist, artwork: track.cover })
			.then(data => alive && setAlbumResult({ key, data }))
			.catch(error => {
				console.warn("Album info lookup failed:", error);
				if (alive) setAlbumResult({ key, data: null });
			});

		return () => {
			alive = false;
		};
	}, [key, artist, albumTitle, track.albumId, track.cover, track.title]);

	const listeners = trackData?.listeners || albumData?.listeners || 0;
	const plays = trackData?.playcount || albumData?.playcount || 0;
	const statsUrl = trackData?.sourceUrl ?? albumData?.bio?.url ?? null;
	const genre = (track.genre && !/^unknown/i.test(track.genre) ? track.genre : albumData?.genre || albumData?.tags.join(", ")) || null;
	const released = releaseDateLabel(trackData?.releaseDate ?? albumData?.releaseDate ?? null, track);
	const rows: { label: string; value: ReactNode }[] = [];
	if (released) rows.push({ label: "Released:", value: released });
	if (duration > 0) rows.push({ label: "Length:", value: spokenDuration(duration) });
	if (genre) rows.push({ label: "Genre:", value: genre });
	if (listeners || plays)
		rows.push({
			label: "Listeners:",
			value: (
				<>
					{listeners > 0 && (
						<>
							{compactCount(listeners)}
							{statsUrl && (
								<>
									{" "}
									<HolyText text="on" /> <HolyLink href={statsUrl} target="_blank" text="Last.fm" className="underline underline-offset-2 hover:text-(--text-primary)" />
								</>
							)}
						</>
					)}
					{listeners > 0 && plays > 0 && " · "}
					{plays > 0 && (
						<>
							{compactCount(plays)} <HolyText text="plays" />
						</>
					)}
				</>
			),
		});
	const loading = !!artist && (trackResult?.key !== key || albumResult?.key !== key);

	return (
		<div className="flex h-full flex-col gap-4 overflow-y-auto p-4 @lg:p-5">
			<section>
				<h2 className="mb-1 text-lg @lg:text-xl font-bold text-(--text-primary)">
					<HolyText text="Bio" />
				</h2>
				{bio ? (
					<p className="whitespace-pre-line text-base @lg:text-lg font-semibold leading-snug text-(--text-secondary)">
						{bio.summary || bio.full}
						{sourceUrl && (
							<>
								{" "}
								<HolyLink href={sourceUrl} target="_blank" text="Last.fm" className="underline underline-offset-2 hover:text-(--text-primary)" />
							</>
						)}
					</p>
				) : loading ? (
					<div className="h-14 max-w-2xl rounded-xl bg-[color-mix(in_srgb,var(--text-primary)_12%,transparent)] animate-pulse" />
				) : (
					<p className="text-base @lg:text-lg font-semibold leading-snug text-(--text-secondary)">
						<HolyText text="No biography is available for this song or album." />
					</p>
				)}
				{!bio && sourceUrl && (
					<p className="mt-2 text-sm text-(--text-tertiary)">
						<HolyText text="Source:" /> <HolyLink href={sourceUrl} target="_blank" text="Last.fm" className="underline underline-offset-2 hover:text-(--text-primary)" />
					</p>
				)}
			</section>

			<section className="w-full max-w-xl overflow-hidden rounded-3xl border-2 border-[color-mix(in_srgb,var(--text-primary)_30%,transparent)] bg-[color-mix(in_srgb,var(--text-primary)_5%,transparent)]">
				<h3>
					<button
						ref={detailsTitleRef}
						{...detailsTitle}
						aria-expanded={detailsOpen}
						className={`group/details flex w-full items-center justify-between gap-3 bg-[color-mix(in_srgb,var(--text-primary)_12%,transparent)] px-4 py-2.5 text-left text-lg @lg:text-xl font-bold text-(--text-primary) cursor-pointer duration-150 hover:bg-[color-mix(in_srgb,var(--text-primary)_16%,transparent)] ${detailsOpen ? "border-b border-[color-mix(in_srgb,var(--text-primary)_10%,transparent)]" : ""}`}
						onClick={() => setDetailsOpen(open => !open)}
					>
						<HolyText text="Release details" />
						<span className="flex shrink-0 items-center justify-center rounded-full bg-[color-mix(in_srgb,var(--text-primary)_18%,transparent)] px-4 py-1.5 duration-150 group-hover/details:bg-[color-mix(in_srgb,var(--text-primary)_26%,transparent)]">
							<ChevronUpIcon strokeWidth={1.5} className={`size-4 overflow-visible stroke-current [stroke-linejoin:round] [&_path]:[vector-effect:non-scaling-stroke] duration-200 ${detailsOpen ? "" : "rotate-180"}`} />
						</span>
					</button>
				</h3>
				{detailsOpen && (
					<div className="grid grid-cols-[auto_1fr] gap-x-6 @lg:gap-x-8 gap-y-0.5 px-4 py-3 text-sm @lg:text-base font-bold leading-snug text-(--text-secondary)">
						{rows.map(row => (
							<div key={row.label} className="contents">
								<span className="text-(--text-primary) opacity-90">
									<HolyText text={row.label} />
								</span>
								<span>{row.value}</span>
							</div>
						))}
						{rows.length === 0 && <p className="col-span-2 text-sm text-(--text-secondary)">{loading ? <HolyText text="Loading release details…" /> : <HolyText text="No release details are available." />}</p>}
					</div>
				)}
			</section>

			<CreditsSection track={track} />

			{albumData?.copyright && <p className="text-xs font-medium text-(--text-tertiary)">{albumData.copyright}</p>}
		</div>
	);
};

/** Who wrote, produced, engineered and played on the song (MusicBrainz), shown inside Song Info. */
const CreditsSection = ({ track }: { track: Track }) => {
	const key = songKey(track);
	const [result, setResult] = useState<{ key: string; data: SongCredits | null } | null>(null);
	const [open, setOpen] = useState(true);
	const { ref: titleRef, placeholder: titleAttrs } = useHolyAttr({ title: open ? "Collapse credits" : "Expand credits" });
	useEffect(() => {
		let alive = true;
		getSongCredits(track.title, trackArtists(track)[0])
			.then(data => alive && setResult({ key, data }))
			.catch(() => alive && setResult({ key, data: null }));
		return () => {
			alive = false;
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [key]);

	const loading = result?.key !== key;
	const data = loading ? null : result.data;
	const found = !!data?.sections.length;
	// Without catalogued credits, still show who performs it.
	const sections = found ? data!.sections : [{ title: "Performed by", credits: trackArtists(track).map(name => ({ name, roles: [] as string[] })) }];
	const linkable = isLinkable(track);

	return (
		<section className="w-full max-w-xl overflow-hidden rounded-3xl border-2 border-[color-mix(in_srgb,var(--text-primary)_30%,transparent)] bg-[color-mix(in_srgb,var(--text-primary)_5%,transparent)]">
			<h3>
				<button
					ref={titleRef}
					{...titleAttrs}
					aria-expanded={open}
					className={`group/credits flex w-full items-center justify-between gap-3 bg-[color-mix(in_srgb,var(--text-primary)_12%,transparent)] px-4 py-2.5 text-left text-lg @lg:text-xl font-bold text-(--text-primary) cursor-pointer duration-150 hover:bg-[color-mix(in_srgb,var(--text-primary)_16%,transparent)] ${open ? "border-b border-[color-mix(in_srgb,var(--text-primary)_10%,transparent)]" : ""}`}
					onClick={() => setOpen(v => !v)}
				>
					<HolyText text="Credits" />
					<span className="flex shrink-0 items-center justify-center rounded-full bg-[color-mix(in_srgb,var(--text-primary)_18%,transparent)] px-4 py-1.5 duration-150 group-hover/credits:bg-[color-mix(in_srgb,var(--text-primary)_26%,transparent)]">
						<ChevronUpIcon strokeWidth={1.5} className={`size-4 overflow-visible stroke-current [stroke-linejoin:round] [&_path]:[vector-effect:non-scaling-stroke] duration-200 ${open ? "" : "rotate-180"}`} />
					</span>
				</button>
			</h3>
			{open && (
				<div className="flex flex-col gap-4 px-4 py-3 text-sm @lg:text-base font-semibold leading-snug">
					{loading ? (
						<div className="flex flex-col gap-4">
							{[0, 1, 2].map(i => (
								<div key={i} className="flex flex-col gap-2">
									<div className="h-4 w-28 rounded bg-[color-mix(in_srgb,var(--text-primary)_15%,transparent)] animate-pulse" />
									<div className="h-4 w-64 max-w-full rounded bg-[color-mix(in_srgb,var(--text-primary)_11%,transparent)] animate-pulse" />
									<div className="h-4 w-48 max-w-full rounded bg-[color-mix(in_srgb,var(--text-primary)_8%,transparent)] animate-pulse" />
								</div>
							))}
						</div>
					) : (
						<>
							{sections.map(section => (
								<div key={section.title} className="flex flex-col">
									<h4 className="font-bold text-(--text-primary)">
										{section.title} <span className="text-(--text-secondary)">({section.credits.length})</span>
									</h4>
									{section.credits.map(c => (
										<p key={c.name} className="text-(--text-secondary)">
											{linkable ? (
												<button className="text-left hover:underline hover:text-(--text-primary) cursor-pointer" title={`Go to ${c.name}`} onClick={() => (section.title === "Performed by" && trackArtists(track).includes(c.name) ? openTrackArtist(track, c.name) : openArtistByName(c.name))}>
													{c.name}
												</button>
											) : (
												<span>{c.name}</span>
											)}
											{c.roles.length > 0 && <span className="text-(--text-tertiary)"> · {c.roles.join(", ")}</span>}
										</p>
									))}
								</div>
							))}
							{!found && (
								<p className="text-sm text-(--text-tertiary)">
									<HolyText text="No detailed credits for this song yet." />
								</p>
							)}
							{data?.url && (
								<button className="w-max text-xs text-(--text-tertiary) hover:text-(--text-secondary) hover:underline cursor-pointer" onClick={() => useTabsStore.getState().newTab({ id: crypto.randomUUID(), url: data.url!, displayUrl: data.url!, title: "MusicBrainz", icon: null, current: true })}>
									<HolyText text="Source: MusicBrainz" />
								</button>
							)}
						</>
					)}
				</div>
			)}
		</section>
	);
};

const QueuePanel = () => {
	const dark = useSettingsStore(state => state.settings.brightness !== "light");
	return (
		<div className="flex h-full flex-col overflow-y-auto p-4">
			<QueueList dark={dark} variant="panel" />
		</div>
	);
};

const YT_ORIGIN = "https://www.youtube-nocookie.com";
/** Music videos that wouldn't play here (embedding disabled, removed): their songs fall back to the cover. */
const unplayableVideos = new Set<string>();

/** The song's music video, once looked up. `videoId` is null when it has none, or it can't play here. */
const useMusicVideo = (track: Track | null) => {
	const directVideoId = track?.videoId ?? null;
	const directSeconds = track?.videoSeconds ?? null;
	const key = track ? `${songKey(track)}|${directVideoId ?? ""}` : "";
	const [found, setFound] = useState<{ key: string; videoId: string | null; seconds: number | null } | null>(null);
	const [, setUnplayableCount] = useState(0);
	useEffect(() => {
		if (!track || directVideoId) return;
		let alive = true;
		getMusicVideo(track.title, trackArtists(track)[0]).then(r => alive && setFound({ key, ...r }));
		return () => {
			alive = false;
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [key, directVideoId]);
	const result = directVideoId ? { key, videoId: directVideoId, seconds: directSeconds } : found?.key === key ? found : null;
	return {
		loading: !!track && !result,
		videoId: result?.videoId && !unplayableVideos.has(result.videoId) ? result.videoId : null,
		seconds: result?.seconds ?? null,
		markUnplayable: (videoId: string) => {
			unplayableVideos.add(videoId);
			setUnplayableCount(n => n + 1);
		},
	};
};

type YouTubeInfo = { currentTime?: number; duration?: number; playerState?: number };

/**
 * The song's music video: a YouTube embed driven over its postMessage API. A cut the same length as the
 * song plays muted, in step with it. A different cut (intro, skit, outro) plays its own audio and takes
 * over the transport; when Video mode closes, the song carries on from the matching point.
 */
const MusicVideo = ({ track, videoId, seconds, onUnplayable, className }: { track: Track; videoId: string; seconds: number | null; onUnplayable: () => void; className?: string }) => {
	const frameRef = useRef<HTMLIFrameElement>(null);
	const [started, setStarted] = useState(false);
	const onUnplayableRef = useRef(onUnplayable);
	const trackId = track.id;

	useEffect(() => {
		onUnplayableRef.current = onUnplayable;
	});

	useEffect(() => {
		const frame = frameRef.current;
		if (!frame) return;
		const audio = getAudio();
		const store = usePlaybackStore;
		const send = (func: string, ...args: unknown[]) => frame.contentWindow?.postMessage(JSON.stringify({ event: "command", func, args, id: 1, channel: "widget" }), YT_ORIGIN);
		const songLength = () => (audio && Number.isFinite(audio.duration) ? audio.duration : 0);
		const isOn = (state: number) => state === 1 || state === 3; // playing or buffering

		let role: "follow" | "own" | null = null;
		let ready = false;
		let state = -1;
		let time = 0;
		let timeAt = 0;
		let length = seconds ?? 0;
		let lastSeek = -Infinity;
		let lastToggle = -Infinity;
		let seekedAt = 0;
		// How far ahead to seek so the video lands in step once it has buffered (learned from each seek).
		let lead = 1;
		let rate = 1;

		const setRate = (next: number) => {
			if (next === rate) return;
			rate = next;
			send("setPlaybackRate", next);
		};

		// Same cut as the song: keep to its position and play state. Small drift is evened out by
		// speeding the (muted) video up or down; seeking makes it buffer, so that's left for big jumps.
		const follow = (jumped = false) => {
			if (role !== "follow" || !audio) return;
			const now = performance.now();
			const playing = state === 1;
			const at = playing ? time + ((now - timeAt) / 1000) * rate : time;
			const drift = at - audio.currentTime;
			if (jumped || (Math.abs(drift) > 3 && now - lastSeek > 4000)) {
				lastSeek = seekedAt = now;
				time = Math.max(0, audio.currentTime + (audio.paused ? 0 : lead));
				timeAt = now;
				setRate(1);
				send("seekTo", time, true);
			} else if (playing && !audio.paused) setRate(drift < -0.25 ? 1.25 : drift > 0.25 ? 0.75 : 1);
			// Re-sent until the video reports the change, in case a state message went missing.
			const wantOn = !audio.paused;
			if (wantOn !== isOn(state) && now - lastToggle > 1500) {
				lastToggle = now;
				send(wantOn ? "playVideo" : "pauseVideo");
			}
		};

		const applyVolume = () => {
			const { volume, muted } = store.getState();
			if (muted) return send("mute");
			send("unMute");
			send("setVolume", Math.round(volume * 100));
		};

		const owner: PlaybackOwner = {
			play: () => send("playVideo"),
			pause: () => send("pauseVideo"),
			seek: to => {
				time = length ? Math.min(to, length) : to;
				send("seekTo", time, true);
				store.getState().setCurrentTime(time);
			},
			time: () => (state === 1 ? time + (performance.now() - timeAt) / 1000 : time),
			paused: () => !isOn(state),
		};

		// A different cut (or audio stream fallback): its own audio plays the video from here.
		const takeOver = () => {
			const failed = store.getState().failedTrackId === trackId;
			const wasPlaying = ((!!audio && !audio.paused) || failed) && !isPlaybackBlocked();
			time = !failed && audio && songLength() ? (audio.currentTime / songLength()) * length : 0;
			audio?.pause();
			setPlaybackOwner(owner);
			applyVolume();
			send("seekTo", time, true);
			store.setState({ duration: length, currentTime: time, ...(failed ? { failedTrackId: null } : {}) });
			if (wasPlaying) send("playVideo");
		};

		const decide = () => {
			if (role || !ready || !length) return;
			const failed = store.getState().failedTrackId === trackId;
			if (!songLength() && !failed) return;
			role = !failed && Math.abs(length - songLength()) <= 3 ? "follow" : "own";
			if (role === "own") takeOver();
			else follow(true);
		};

		const onState = (value: number) => {
			if (value === state) return;
			if (value === 1 && seekedAt) {
				lead = Math.min(3, Math.max(0.3, (performance.now() - seekedAt) / 1000));
				seekedAt = 0;
			}
			state = value;
			lastToggle = -Infinity;
			if (isOn(value)) setStarted(true);
			if (role !== "own") return;
			if (value === 0) {
				if (isPlaybackBlocked()) return;
				if (!store.getState().loop) return next();
				owner.seek(0);
				owner.play();
			} else if (value === 1 || value === 2) store.getState().setIsPlaying(value === 1);
		};

		const onMessage = (e: MessageEvent) => {
			if (e.source !== frame.contentWindow || e.origin !== YT_ORIGIN) return;
			let data: { event?: string; info?: unknown };
			try {
				data = typeof e.data === "string" ? JSON.parse(e.data) : e.data;
			} catch {
				return;
			}
			if (!ready) {
				ready = true;
				window.clearInterval(greeting);
				// Like YouTube's own API: state changes and errors are only reported once asked for.
				send("addEventListener", "onStateChange");
				send("addEventListener", "onError");
			}
			if (data.event === "onError") return onUnplayableRef.current();
			if (data.event === "onStateChange" && typeof data.info === "number") onState(data.info);
			if ((data.event === "infoDelivery" || data.event === "initialDelivery") && data.info && typeof data.info === "object") {
				const info = data.info as YouTubeInfo;
				if (typeof info.duration === "number" && info.duration > 0) {
					length = info.duration;
					if (role === "own" && store.getState().duration !== length) store.getState().setDuration(length);
				}
				if (typeof info.currentTime === "number") {
					time = info.currentTime;
					timeAt = performance.now();
					if (role === "own") store.getState().setCurrentTime(time);
				}
				if (typeof info.playerState === "number") onState(info.playerState);
			}
			decide();
			follow();
		};

		let greeting = 0;
		const greet = () => frame.contentWindow?.postMessage(JSON.stringify({ event: "listening", id: 1, channel: "widget" }), YT_ORIGIN);
		const onLoad = () => {
			window.clearInterval(greeting);
			greet();
			greeting = window.setInterval(greet, 250);
		};

		const onSongPlay = () => {
			if (role !== "own") return follow();
			audio?.pause();
			if (!isPlaybackBlocked()) owner.play();
		};
		const onSongSeeked = () => follow(true);
		const onSongPause = () => follow();
		const watch = window.setInterval(follow, 500);
		frame.addEventListener("load", onLoad);
		window.addEventListener("message", onMessage);
		audio?.addEventListener("play", onSongPlay);
		audio?.addEventListener("pause", onSongPause);
		audio?.addEventListener("seeked", onSongSeeked);
		audio?.addEventListener("loadedmetadata", decide);
		const unsubscribe = store.subscribe((now, before) => {
			if (!role && now.failedTrackId === trackId) decide();
			if (role === "own" && (now.volume !== before.volume || now.muted !== before.muted)) applyVolume();
		});

		return () => {
			window.clearInterval(greeting);
			window.clearInterval(watch);
			frame.removeEventListener("load", onLoad);
			window.removeEventListener("message", onMessage);
			audio?.removeEventListener("play", onSongPlay);
			audio?.removeEventListener("pause", onSongPause);
			audio?.removeEventListener("seeked", onSongSeeked);
			audio?.removeEventListener("loadedmetadata", decide);
			unsubscribe();
			if (role !== "own") return;
			setPlaybackOwner(null);
			if (!audio || useMusicStore.getState().currentTrack?.id !== trackId) return;
			const total = songLength();
			if (total && length) audio.currentTime = Math.max(0, Math.min((time / length) * total, total - 1));
			store.setState({ duration: total || store.getState().duration, currentTime: audio.currentTime });
			if (isOn(state)) void play();
		};
	}, [trackId, videoId, seconds]);

	const params = new URLSearchParams({ enablejsapi: "1", origin: location.origin, controls: "0", disablekb: "1", fs: "0", iv_load_policy: "3", playsinline: "1", rel: "0", mute: "1" });
	return (
		<div className={`relative overflow-hidden bg-black ${className ?? ""}`}>
			<iframe ref={frameRef} src={`${YT_ORIGIN}/embed/${videoId}?${params}`} title={`${track.title} music video`} allow="autoplay; encrypted-media; picture-in-picture" referrerPolicy="strict-origin-when-cross-origin" tabIndex={-1} className="absolute inset-0 size-full pointer-events-none" />
			<VideoPoster track={track} className={`duration-700 ${started ? "opacity-0" : "opacity-100"}`} />
		</div>
	);
};

/** Floating synced lyric caption overlay for native fullscreen music videos; glides above the HUD when controls show. */
const FullscreenLyricsCaption = ({ lyrics, hudVisible }: { lyrics: Lyrics; hudVisible: boolean }) => {
	const active = useActiveLyricIndex(lyrics);

	if (!lyrics.synced || active < 0) return null;
	const activeLine = lyrics.lines[active];
	const current = activeLine?.text?.trim();
	if (!current) return null;
	const upcoming = lyrics.lines[active + 1]?.text?.trim();

	return (
		<div aria-live="polite" className={`pointer-events-none absolute inset-x-0 z-15 flex justify-center px-8 transition-[bottom] duration-300 ease-out ${hudVisible ? "bottom-34" : "bottom-10"}`}>
			<div className="flex max-w-4xl flex-col items-center gap-1 rounded-2xl bg-black/58 px-6 py-2.5 text-center backdrop-blur-md ring-1 ring-white/12 shadow-[0_12px_36px_rgba(0,0,0,0.65)]">
				<span className="text-xl @md:text-2xl @3xl:text-3xl font-extrabold tracking-tight leading-snug text-white drop-shadow-[0_2px_10px_rgba(0,0,0,0.85)]">
					{activeLine.words?.length ? (
						<WordSyncedLine
							line={activeLine}
							nextLineTime={lyrics.lines[active + 1]?.time ?? null}
							litColor="#ffffff"
							dimColor="rgba(255, 255, 255, 0.42)"
						/>
					) : (
						current
					)}
				</span>
				{upcoming && <span className="text-xs @md:text-sm font-semibold leading-snug text-white/60 line-clamp-1">{upcoming}</span>}
			</div>
		</div>
	);
};

/**
 * Wraps the music video player with persistent native fullscreen (survives Next/Prev track changes!)
 * and an auto-hiding cinema HUD overlay (title, SeekBar, Play/Pause/Prev/Next, Repeat, Like/Dislike, Volume, Captions).
 */
const VideoFullscreenStage = ({
	track,
	videoId,
	seconds,
	showVideo,
	lyrics,
	captionsOn,
	onToggleCaptions,
	onUnplayable,
}: {
	track: Track;
	videoId: string | null;
	seconds: number | null;
	showVideo: boolean;
	lyrics: Lyrics | null | undefined;
	captionsOn: boolean;
	onToggleCaptions: () => void;
	onUnplayable: () => void;
}) => {
	const stageRef = useRef<HTMLDivElement>(null);
	const hideTimerRef = useRef<number>(0);
	const [isFullscreen, setIsFullscreen] = useState(false);
	const [hudActive, setHudActive] = useState(true);
	const [controlsHovered, setControlsHovered] = useState(false);

	const isPlaying = usePlaybackStore(state => state.isPlaying);
	const buffering = usePlaybackStore(state => state.buffering);
	const loop = usePlaybackStore(state => state.loop);
	const hasSyncedLyrics = !!lyrics?.synced;

	const { ref: fsEnterRef, placeholder: fsEnterAttrs } = useHolyAttr({
		title: "Fullscreen video",
		"aria-label": "Fullscreen video",
	});
	const { ref: fsTopExitRef, placeholder: fsTopExitAttrs } = useHolyAttr({
		title: "Exit fullscreen",
		"aria-label": "Exit fullscreen",
	});
	const { ref: fsLyricsRef, placeholder: fsLyricsAttrs } = useHolyAttr({
		title: hasSyncedLyrics ? (captionsOn ? "Hide synced lyrics (C)" : "Show synced lyrics (C)") : "Synced lyrics unavailable",
		"aria-label": hasSyncedLyrics ? (captionsOn ? "Hide synced lyrics" : "Show synced lyrics") : "Synced lyrics unavailable",
	});

	const scheduleHide = () => {
		window.clearTimeout(hideTimerRef.current);
		hideTimerRef.current = window.setTimeout(() => {
			if (stageRef.current?.querySelector("[data-context-menu]")) {
				scheduleHide();
				return;
			}
			setHudActive(false);
		}, 2800);
	};

	const pokeHud = () => {
		setHudActive(true);
		scheduleHide();
	};

	useEffect(() => {
		const onFsChange = () => {
			const active = document.fullscreenElement === stageRef.current;
			setIsFullscreen(active);
			if (active) {
				setHudActive(true);
				scheduleHide();
			} else {
				window.clearTimeout(hideTimerRef.current);
				setControlsHovered(false);
			}
		};
		document.addEventListener("fullscreenchange", onFsChange);
		return () => {
			document.removeEventListener("fullscreenchange", onFsChange);
			window.clearTimeout(hideTimerRef.current);
		};
	}, []);

	// Exit fullscreen cleanly if the player leaves Video mode (e.g. next song has no music video).
	useEffect(() => {
		if (!showVideo && document.fullscreenElement === stageRef.current) {
			void document.exitFullscreen().catch(() => {});
		}
	}, [showVideo]);

	// Reveal HUD briefly whenever the track changes in fullscreen so the new title is shown.
	useEffect(() => {
		if (isFullscreen) pokeHud();
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [track.id]);

	// Keyboard shortcuts while watching in native fullscreen.
	useEffect(() => {
		if (!isFullscreen) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
			if (e.key === " " || e.key.toLowerCase() === "k") {
				e.preventDefault();
				pokeHud();
				void togglePlay();
			} else if (e.key === "ArrowRight") {
				e.preventDefault();
				pokeHud();
				if (e.shiftKey) next();
				else seek(usePlaybackStore.getState().currentTime + 5);
			} else if (e.key === "ArrowLeft") {
				e.preventDefault();
				pokeHud();
				if (e.shiftKey) previous();
				else seek(Math.max(0, usePlaybackStore.getState().currentTime - 5));
			} else if (e.key.toLowerCase() === "m") {
				e.preventDefault();
				pokeHud();
				toggleMute();
			} else if (e.key.toLowerCase() === "c" && hasSyncedLyrics) {
				e.preventDefault();
				pokeHud();
				onToggleCaptions();
			} else if (e.key.toLowerCase() === "f") {
				e.preventDefault();
				void document.exitFullscreen().catch(() => {});
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [isFullscreen, hasSyncedLyrics]);

	const toggleVideoFullscreen = (e?: React.MouseEvent) => {
		e?.stopPropagation();
		const el = stageRef.current;
		if (!el) return;
		if (document.fullscreenElement === el) void document.exitFullscreen().catch(() => {});
		else void el.requestFullscreen?.().catch(() => {});
	};

	const hudVisible = isFullscreen && (hudActive || !isPlaying || controlsHovered);
	const fsIconBtn = "flex items-center justify-center p-2 rounded-full text-white/85 hover:text-white hover:bg-white/15 cursor-pointer duration-150";
	const fsTransportBtn = "flex items-center justify-center text-white/85 hover:text-white hover:scale-110 active:scale-95 transition-[scale,color] duration-150 cursor-pointer";

	return (
		<div
			ref={stageRef}
			onClick={() => {
				if (isFullscreen) pokeHud();
				void togglePlay();
			}}
			onDoubleClick={toggleVideoFullscreen}
			onPointerMove={isFullscreen ? pokeHud : undefined}
			style={
				isFullscreen
					? ({
							"--text-primary": "#ffffff",
							"--text-secondary": "rgba(255,255,255,0.8)",
							"--text-tertiary": "rgba(255,255,255,0.6)",
						} as React.CSSProperties)
					: undefined
			}
			className={`group/vid @container relative overflow-hidden bg-black ${
				isFullscreen ? `size-full rounded-none flex items-center justify-center ${hudVisible ? "cursor-pointer" : "cursor-none"}` : "aspect-video w-[min(100cqw,calc(100cqh*16/9))] rounded-3xl shadow-[0_16px_56px_0px_#00000095] ring-1 ring-white/15 cursor-pointer"
			}`}
		>
			{showVideo && videoId ? (
				<MusicVideo key={`${track.id}:${videoId}`} track={track} videoId={videoId} seconds={seconds} onUnplayable={onUnplayable} className={isFullscreen ? "aspect-video w-[min(100vw,calc(100vh*16/9))] max-w-full max-h-full" : "size-full"} />
			) : (
				<div className="relative size-full bg-black">
					<VideoPoster track={track} />
				</div>
			)}

			{/* Subtle corner enter-fullscreen button while embedded in-page */}
			{!isFullscreen && (
				<button
					ref={fsEnterRef}
					{...fsEnterAttrs}
					type="button"
					onClick={toggleVideoFullscreen}
					className="absolute right-3 bottom-3 z-10 flex items-center justify-center size-9 rounded-full bg-black/60 hover:bg-black/80 text-white backdrop-blur-md opacity-0 group-hover/vid:opacity-100 focus-visible:opacity-100 transition-opacity duration-200 cursor-pointer"
				>
					<ArrowsPointingOutIcon className="size-4.5" />
				</button>
			)}

			{/* Synced floating lyric captions in native fullscreen */}
			{isFullscreen && captionsOn && lyrics?.synced && <FullscreenLyricsCaption lyrics={lyrics} hudVisible={hudVisible} />}

			{/* Auto-hiding cinema HUD overlay while in native fullscreen */}
			{isFullscreen && (
				<div className={`pointer-events-none absolute inset-0 z-20 flex flex-col justify-between transition-opacity duration-300 ${hudVisible ? "opacity-100" : "opacity-0"}`}>
					{/* Top gradient & track identity */}
					<div
						onClick={e => e.stopPropagation()}
						onMouseEnter={() => setControlsHovered(true)}
						onMouseLeave={() => setControlsHovered(false)}
						className={`${hudVisible ? "pointer-events-auto" : "pointer-events-none"} flex items-start justify-between gap-4 px-8 pt-6 pb-14 bg-linear-to-b from-black/75 via-black/35 to-transparent`}
					>
						<div className="flex items-center gap-3.5 min-w-0">
							<Cover track={track} className="size-12 shrink-0 rounded-xl shadow-lg ring-1 ring-white/15" />
							<div className="flex flex-col min-w-0 leading-tight">
								<span className="truncate text-xl font-extrabold tracking-tight text-white drop-shadow-sm">{track.title}</span>
								<div className="flex items-center gap-2 text-sm font-semibold text-white/80 truncate">
									<span className="truncate">{artistText(track)}</span>
									{track.videoId && (
										<>
											<span className="text-white/45">·</span>
											<span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-white/15 text-white backdrop-blur-sm">
												<FilmIcon className="size-2.5 text-(--accent)" />
												<HolyText text="Music Video" />
											</span>
										</>
									)}
								</div>
							</div>
						</div>
						<button ref={fsTopExitRef} {...fsTopExitAttrs} type="button" onClick={toggleVideoFullscreen} className="flex items-center justify-center size-10 shrink-0 rounded-full bg-white/14 hover:bg-white/24 text-white backdrop-blur-md cursor-pointer duration-150">
							<ArrowsPointingInIcon className="size-5" />
						</button>
					</div>

					{/* Bottom gradient & full open Fracital controls */}
					<div
						onClick={e => e.stopPropagation()}
						onDoubleClick={e => e.stopPropagation()}
						onMouseEnter={() => setControlsHovered(true)}
						onMouseLeave={() => setControlsHovered(false)}
						className={`${hudVisible ? "pointer-events-auto" : "pointer-events-none"} flex flex-col gap-3.5 px-10 pb-8 pt-16 bg-linear-to-t from-black/85 via-black/45 to-transparent`}
					>
						<div className="mx-auto flex w-full max-w-5xl flex-col gap-3.5">
							<SeekBar dark />
							<div className="grid w-full grid-cols-[1fr_auto_1fr] items-center gap-4">
								<div className="flex items-center justify-start gap-1">
									<SongFeedback track={track} buttonClassName={fsIconBtn} iconClassName="size-6" />
								</div>
								<div className="flex shrink-0 items-center justify-center gap-4">
									<button type="button" title={loop ? "Repeat: on" : "Repeat: off"} aria-pressed={loop} className={`${fsIconBtn} ${loop ? "text-(--accent)! bg-white/15" : ""}`} onClick={toggleLoop}>
										<ArrowPathRoundedSquareIcon className="size-6" />
									</button>
									<button type="button" title="Previous" className={fsTransportBtn} onClick={previous}>
										<BackwardIcon className="size-8" />
									</button>
									<button
										type="button"
										title={isPlaying ? "Pause" : "Play"}
										className="flex items-center justify-center size-13 rounded-full bg-white text-black shadow-[0_8px_24px_rgba(0,0,0,0.45)] cursor-pointer hover:scale-105 active:scale-95 transition-[scale,filter] duration-150 hover:brightness-95"
										onClick={() => void togglePlay()}
									>
										{isPlaying && buffering ? (
											<span aria-hidden className="block size-7 p-1">
												<span className="block size-full rounded-full border-3 border-current border-t-transparent animate-spin" />
											</span>
										) : isPlaying ? (
											<PauseIcon className="size-7" />
										) : (
											<PlayIcon className="size-7 translate-x-0.5" />
										)}
									</button>
									<button type="button" title="Next" className={fsTransportBtn} onClick={next}>
										<ForwardIcon className="size-8" />
									</button>
								</div>
								<div className="flex items-center justify-end gap-1.5">
									<button
										ref={fsLyricsRef}
										{...fsLyricsAttrs}
										type="button"
										disabled={!hasSyncedLyrics}
										aria-pressed={hasSyncedLyrics && captionsOn}
										className={`${fsIconBtn} disabled:opacity-35 disabled:cursor-default ${hasSyncedLyrics && captionsOn ? "text-(--accent)! bg-white/15" : ""}`}
										onClick={onToggleCaptions}
									>
										<ChatBubbleBottomCenterTextIcon className="size-6" />
									</button>
									<VolumeControl dark buttonClassName={fsIconBtn} iconClassName="size-6" />
									<AddToPlaylistButton track={trackFromPlayer(track)} buttonClassName={fsIconBtn} iconClassName="size-6" align="end" />
								</div>
							</div>
						</div>
					</div>
				</div>
			)}
		</div>
	);
};

const VideoPoster = ({ track, className }: { track: Track; className?: string }) => (
	<div className={`absolute inset-0 flex items-center justify-center pointer-events-none ${className ?? ""}`}>
		{track.cover && <img src={track.cover} alt="" className="absolute inset-0 size-full object-cover scale-110 blur-2xl opacity-80" />}
		<div className="relative size-9 rounded-full border-3 border-[#ffffff40] border-t-white animate-spin" />
	</div>
);

const MODE_LABELS: Record<PlayerMode, string> = {
	cover: "Now Playing",
	queue: "Up Next",
	lyrics: "Lyrics",
	comments: "Comments",
	info: "Song Info",
	video: "Music Video",
};

const MODE_SHORT_LABELS: Record<PlayerMode, string> = {
	cover: "Cover",
	queue: "Queue",
	lyrics: "Lyrics",
	comments: "Comments",
	info: "Info",
	video: "Video",
};

const PlayerModePill = ({
	shown,
	videoLyrics = false,
	dark,
	glass,
	video,
	lyrics,
	onChangeMode,
	dock = false,
	className = "",
}: {
	shown: PlayerMode;
	videoLyrics?: boolean;
	dark: boolean;
	glass: string;
	video: { videoId: string | null; loading: boolean };
	lyrics: { lyrics: Lyrics | null | undefined; loading: boolean };
	onChangeMode: (nextMode: PlayerMode) => void;
	dock?: boolean;
	className?: string;
}) => {
	const { ref: infoRef, placeholder: infoAttrs } = useHolyAttr({ title: "Song information" });
	const { ref: commentsRef, placeholder: commentsAttrs } = useHolyAttr({ title: "Comments" });
	const lyricsAlongside = shown === "video" && videoLyrics;
	const { ref: lyricsRef, placeholder: lyricsAttrs } = useHolyAttr({
		title: lyrics.lyrics ? (shown === "video" ? (videoLyrics ? "Hide lyrics alongside video" : "Show lyrics alongside video") : "Lyrics") : lyrics.loading ? "Looking for lyrics…" : "No lyrics for this song",
	});
	const segment = (on: boolean) =>
		dock
			? `relative z-10 flex flex-1 h-8.5 items-center justify-center rounded-full cursor-pointer transition-colors duration-200 disabled:opacity-35 disabled:cursor-default ${on ? "text-(--text-primary)" : "text-(--text-secondary) enabled:hover:text-(--text-primary)"}`
			: `relative z-10 flex h-8.5 items-center justify-center gap-1.5 rounded-full cursor-pointer whitespace-nowrap transition-colors duration-200 disabled:opacity-32 disabled:cursor-default ${
					on ? "px-3.5 text-(--text-primary) font-semibold text-xs" : "px-2.5 text-(--text-secondary) enabled:hover:text-(--text-primary)"
				}`;

	return (
		<SlidingPillGroup
			value={shown}
			watchKey={`${shown}-${lyricsAlongside ? "1" : "0"}`}
			role="group"
			aria-label="Player view"
			className={`items-center gap-0.5 p-1 rounded-full border ${dark ? "border-[#ffffff1c]" : "border-[#00000014]"} ${glass} ${dock ? "w-full max-w-sm mx-auto" : "shadow-sm"} ${className}`}
			thumbClassName={`rounded-full ${dark ? "bg-[#ffffff2b] shadow-[inset_0_0_0_1px_#ffffff45,0_2px_10px_#00000030]" : "bg-[#ffffffd9] shadow-[inset_0_0_0_1px_#00000012,0_2px_8px_#00000014]"}`}
		>
			<button data-pill-value="video" title={video.videoId ? "Music video" : video.loading ? "Looking for a music video…" : "No music video for this song"} aria-pressed={shown === "video"} disabled={!video.videoId && shown !== "video"} className={segment(shown === "video")} onClick={() => onChangeMode("video")}>
				<FilmIcon className="size-4.5 shrink-0" />
				{!dock && shown === "video" && <HolyText text={MODE_SHORT_LABELS.video} />}
			</button>
			<button data-pill-value="cover" title="Cover only" aria-pressed={shown === "cover"} className={segment(shown === "cover")} onClick={() => onChangeMode("cover")}>
				<PhotoIcon className="size-4.5 shrink-0" />
				{!dock && shown === "cover" && <HolyText text={MODE_SHORT_LABELS.cover} />}
			</button>
			<button data-pill-value="queue" title="Queue" aria-pressed={shown === "queue"} className={segment(shown === "queue")} onClick={() => onChangeMode("queue")}>
				<QueueListIcon className="size-4.5 shrink-0" />
				{!dock && shown === "queue" && <HolyText text={MODE_SHORT_LABELS.queue} />}
			</button>
			<button
				data-pill-value="lyrics"
				ref={lyricsRef}
				{...lyricsAttrs}
				aria-pressed={shown === "lyrics" || lyricsAlongside}
				disabled={!lyrics.lyrics && shown !== "lyrics" && !lyricsAlongside}
				className={`${segment(shown === "lyrics" || lyricsAlongside)} ${lyricsAlongside ? (dark ? "bg-(--accent)/25 ring-1 ring-(--accent)/50" : "bg-(--accent)/18 ring-1 ring-(--accent)/40") : ""}`}
				onClick={() => onChangeMode("lyrics")}
			>
				<ChatBubbleBottomCenterTextIcon className={`size-4.5 shrink-0 ${lyricsAlongside ? "text-(--accent)" : ""}`} />
				{!dock && (shown === "lyrics" || lyricsAlongside) && <HolyText text={MODE_SHORT_LABELS.lyrics} />}
			</button>
			<button data-pill-value="comments" ref={commentsRef} {...commentsAttrs} aria-pressed={shown === "comments"} className={segment(shown === "comments")} onClick={() => onChangeMode("comments")}>
				<ChatBubbleOvalLeftIcon className="size-4.5 shrink-0" />
				{!dock && shown === "comments" && <HolyText text={MODE_SHORT_LABELS.comments} />}
			</button>
			<button data-pill-value="info" ref={infoRef} {...infoAttrs} aria-pressed={shown === "info"} className={segment(shown === "info")} onClick={() => onChangeMode("info")}>
				<InformationCircleIcon className="size-4.5 shrink-0" />
				{!dock && shown === "info" && <HolyText text={MODE_SHORT_LABELS.info} />}
			</button>
		</SlidingPillGroup>
	);
};

export const MusicPlayer = ({ query, className, header, onClose }: MusicPlayerProps) => {
	const settings = useSettingsStore(state => state.settings);
	const currentTrack = useMusicStore(state => state.currentTrack);
	const isPlaying = usePlaybackStore(state => state.isPlaying);
	const buffering = usePlaybackStore(state => state.buffering);
	const loop = usePlaybackStore(state => state.loop);
	const analyser = usePlaybackStore(state => state.analyser);
	const dark = settings.brightness !== "light";
	const releaseYear = useReleaseYear(currentTrack);
	const failed = usePlaybackStore(state => !!currentTrack && state.failedTrackId === currentTrack.id);
	const video = useMusicVideo(currentTrack);
	const lyrics = useTrackLyrics(currentTrack);

	const rootRef = useRef<HTMLDivElement>(null);
	const [mode, setMode] = useState<PlayerMode>(parsePlayerMode(query));
	const [videoLyrics, setVideoLyrics] = useState(false);
	const [lastQuery, setLastQuery] = useState(query);
	if (query !== lastQuery) {
		setLastQuery(query);
		setMode(parsePlayerMode(query));
	}

	const ownTab = () => {
		const { tabs } = useTabsStore.getState();
		const ownId = rootRef.current?.closest("[data-tab-frame]")?.getAttribute("data-tab-frame");
		return (ownId ? tabs.find(t => t.id === ownId) : undefined) ?? tabs.find(t => t.current);
	};

	const changeMode = (nextMode: PlayerMode) => {
		// While already watching a music video, clicking Lyrics in the mode pill toggles lyrics right beside the video.
		if (shown === "video" && nextMode === "lyrics") {
			if (lyrics.lyrics || lyrics.loading) setVideoLyrics(v => !v);
			return;
		}
		if (shown === "video" && nextMode === "video" && videoLyrics) {
			setVideoLyrics(false);
			return;
		}
		setVideoLyrics(false);
		const target = nextMode === mode ? "cover" : nextMode;
		setMode(target);
		const tab = ownTab();
		if (tab) useTabsStore.getState().updateTab(tab.id, { url: playerUrl(target), displayUrl: playerUrl(target) });
	};

	useEffect(() => {
		const { tabs, updateTab } = useTabsStore.getState();
		const icon = currentTrack?.cover ? <NowPlayingTabIcon cover={currentTrack.cover} /> : <MusicalNoteIcon className="size-5" />;
		for (const tab of tabs) if (isPlayerUrl(tab.url)) updateTab(tab.id, { title: nowPlayingTitle(), icon });
	}, [currentTrack?.title, currentTrack?.cover]);

	// Automatically show Video mode when a queued music video becomes the active track (from Cover or Queue).
	useEffect(() => {
		if (!currentTrack?.videoId || unplayableVideos.has(currentTrack.videoId)) return;
		setMode(prev => {
			if (prev !== "cover" && prev !== "queue") return prev;
			const tab = ownTab();
			if (tab && isPlayerUrl(tab.url)) useTabsStore.getState().updateTab(tab.id, { url: playerUrl("video"), displayUrl: playerUrl("video") });
			return "video";
		});
	}, [currentTrack?.id, currentTrack?.videoId]);

	const closePlayer = () => {
		if (onClose) return onClose();
		const tab = ownTab();
		if (tab) useTabsStore.getState().closeTab(tab.id);
	};

	const closePlayerRef = useRef(closePlayer);
	closePlayerRef.current = closePlayer;
	useEffect(() => {
		const onCleared = () => {
			if (onClose) return closePlayerRef.current();
			const { tabs, closeTab } = useTabsStore.getState();
			for (const tab of tabs) if (isPlayerUrl(tab.url)) closeTab(tab.id);
		};
		window.addEventListener(QUEUE_CLEARED_EVENT, onCleared);
		return () => window.removeEventListener(QUEUE_CLEARED_EVENT, onCleared);
	}, [onClose]);

	const showVisualizer = settings["fullscreen-player-visualizer"] !== false && settings["disable-visualizers"] !== true;
	const shown: PlayerMode = mode === "video" && !video.videoId && !video.loading ? "cover" : mode === "lyrics" && !lyrics.lyrics && !lyrics.loading ? "cover" : mode;
	const panelOpen = shown !== "cover";
	const cinemaVideo = shown === "video";
	const showVideoLyrics = cinemaVideo && videoLyrics && (!!lyrics.lyrics || lyrics.loading);
	const sidePanelOpen = panelOpen && !cinemaVideo;
	const [panel, setPanel] = useState<Exclude<PlayerMode, "cover">>(shown === "cover" ? "queue" : shown);
	if (shown !== "cover" && shown !== panel) setPanel(shown);
	const glass = dark ? "bg-[#ffffff14] backdrop-blur-xl" : "bg-[#ffffff80] backdrop-blur-xl";
	const iconButton = `flex items-center justify-center p-2 rounded-full text-(--text-primary) opacity-80 hover:opacity-100 cursor-pointer duration-150 ${dark ? "hover:bg-[#ffffff18]" : "hover:bg-[#00000010]"}`;
	const compactIconButton = `flex items-center justify-center p-1.5 rounded-full text-(--text-primary) opacity-85 hover:opacity-100 cursor-pointer duration-150 ${dark ? "hover:bg-[#ffffff15]" : "hover:bg-[#00000010]"}`;
	const transportButton = `flex items-center justify-center cursor-pointer hover:scale-110 active:scale-95 transition-[scale,color,opacity] duration-150 ${dark ? "text-[#ffffffd4] hover:text-[#ffffff] drop-shadow-[0_2px_10px_#00000040]" : "text-[#26262c] hover:text-[#000000] drop-shadow-[0_2px_10px_#ffffff80]"}`;
	const roundButton = `flex items-center justify-center size-9.5 rounded-full border ${dark ? "border-[#ffffff1c]" : "border-[#00000014]"} text-(--text-secondary) hover:text-(--text-primary) cursor-pointer duration-150 ${glass}`;
	const linkable = isLinkable(currentTrack);
	const openLibrary = () => (onClose ? onClose() : void import("../../libs/aboutPages").then(m => m.openLibraryPage("")));
	const { ref: backCoverRef, placeholder: backCoverAttrs } = useHolyAttr({ title: "Back to cover" });
	const { ref: captionLyricsRef, placeholder: captionLyricsAttrs } = useHolyAttr({
		title: lyrics.lyrics ? (showVideoLyrics ? "Hide lyrics" : "Show lyrics alongside video") : lyrics.loading ? "Looking for lyrics…" : "No lyrics for this song",
	});

	const trackInfo = (track: Track, align: "center" | "left") => {
		const album = track.album && !/^unknown/i.test(track.album) ? cleanAlbumTitle(track.album) : null;
		return (
			<div className={`flex w-fit max-w-full min-w-0 flex-col ${align === "center" ? "mx-auto items-center text-center" : "items-start text-left"}`}>
				<h1
					className={`max-w-full font-extrabold tracking-tight leading-[1.1] line-clamp-2 ${align === "left" ? "text-xl @md:text-2xl @3xl:text-[1.7rem]" : "text-3xl @lg:text-4xl"} ${linkable ? "cursor-pointer hover:underline" : ""}`}
					title={linkable ? `Go to ${track.album || "album"}` : track.title}
					onClick={linkable ? () => openTrackAlbum(track) : undefined}
				>
					{track.title}
				</h1>
				<h2 className={`max-w-full truncate font-semibold leading-snug text-(--text-secondary) mt-0.5 ${align === "left" ? "text-sm @md:text-base" : "text-lg @lg:text-xl"}`}>
					{trackArtists(track).map((name, i, all) => (
						<span key={`${name}-${i}`}>
							<span className={linkable ? "cursor-pointer hover:underline hover:text-(--text-primary)" : ""} onClick={linkable ? () => openTrackArtist(track, name) : undefined}>
								{name}
							</span>
							{i < all.length - 1 && ", "}
						</span>
					))}
				</h2>
				{(album || releaseYear) && (
					<span className={`flex max-w-full items-center gap-2 font-medium leading-snug text-(--text-tertiary) mt-0.5 ${align === "left" ? "text-xs @md:text-sm" : "gap-2.5 text-sm @lg:text-base"}`}>
						{album && (
							<span className={`min-w-0 truncate ${linkable ? "cursor-pointer hover:underline hover:text-(--text-secondary)" : ""}`} onClick={linkable ? () => openTrackAlbum(track) : undefined}>
								{album}
							</span>
						)}
						{album && releaseYear && <span aria-hidden="true">·</span>}
						{releaseYear && <span className="shrink-0">{releaseYear}</span>}
					</span>
				)}
				<div className="mt-1.5 flex flex-wrap items-center gap-2">
					{track.videoId && (
						<span className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold border ${dark ? "bg-white/12 border-white/15 text-white/90" : "bg-black/8 border-black/10 text-black/80"}`}>
							<FilmIcon className="size-3 text-(--accent)" />
							<HolyText text="Music Video" />
						</span>
					)}
					{failed ? (
						<span className={`font-semibold text-[#ff6b6b] ${align === "left" ? "text-xs @md:text-sm" : "text-sm @lg:text-base"}`}>
							<HolyText text="Couldn't play this song" />
						</span>
					) : (
						<PlayCount title={track.title} artist={track.artists} skeleton={false} className={`font-semibold text-(--text-secondary) ${align === "left" ? "text-xs @md:text-sm" : "text-sm"}`} />
					)}
				</div>
			</div>
		);
	};

	const miniAlbum = currentTrack?.album && !/^unknown/i.test(currentTrack.album) ? cleanAlbumTitle(currentTrack.album) : null;

	return (
		<div ref={rootRef} className={`${className ?? ""} @container overflow-hidden`}>
			{/* Multi-layer slow-drifting ambient artwork glow + cinema vignette scrim */}
			{currentTrack?.cover && (
				<div className="pointer-events-none select-none absolute inset-0 overflow-hidden" aria-hidden="true">
					<img src={currentTrack.cover} alt="" className={`absolute inset-0 size-full object-cover scale-125 blur-3xl saturate-150 ${dark ? "opacity-45" : "opacity-32"}`} />
					<img src={currentTrack.cover} alt="" className={`player-ambient-a absolute -left-1/4 -top-1/4 w-[85%] h-[85%] rounded-full object-cover blur-[96px] saturate-180 ${dark ? "opacity-45" : "opacity-30"}`} />
					<img src={currentTrack.cover} alt="" className={`player-ambient-b absolute -right-1/4 -bottom-1/4 w-[80%] h-[80%] rounded-full object-cover blur-[108px] saturate-165 ${dark ? "opacity-40" : "opacity-26"}`} />
				</div>
			)}
			<div
				className="absolute inset-0 pointer-events-none transition-opacity duration-500"
				style={{
					background: cinemaVideo
						? dark
							? "radial-gradient(ellipse 78% 66% at 50% 46%, rgba(8,8,12,0.16) 0%, rgba(8,8,12,0.78) 100%), linear-gradient(180deg, rgba(8,8,12,0.54) 0%, rgba(8,8,12,0.28) 48%, rgba(8,8,12,0.82) 100%)"
							: "radial-gradient(ellipse 78% 66% at 50% 46%, rgba(246,246,250,0.22) 0%, rgba(238,238,246,0.84) 100%), linear-gradient(180deg, rgba(246,246,250,0.6) 0%, rgba(246,246,250,0.34) 48%, rgba(246,246,250,0.86) 100%)"
						: dark
							? "radial-gradient(ellipse 85% 68% at 50% 42%, rgba(8,8,12,0.16) 0%, rgba(8,8,12,0.72) 100%), linear-gradient(180deg, rgba(8,8,12,0.42) 0%, rgba(8,8,12,0.32) 45%, rgba(8,8,12,0.74) 100%)"
							: "radial-gradient(ellipse 85% 68% at 50% 42%, rgba(248,248,252,0.24) 0%, rgba(240,240,248,0.74) 100%), linear-gradient(180deg, rgba(248,248,252,0.5) 0%, rgba(248,248,252,0.42) 45%, rgba(248,248,252,0.76) 100%)",
				}}
			/>

			<div className="relative flex h-full w-full flex-col">
				{/* Top Bar: nav + search stay on one unbroken line on @3xl+; song view pill wraps cleanly below nav if they meet */}
				<div className="relative z-20 flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5 px-4 @3xl:px-7 pt-3.5 @3xl:pt-4 pb-2 shrink-0">
					{header ? (
						<div className="flex flex-1 flex-wrap @3xl:flex-nowrap items-center gap-2.5 min-w-0 @3xl:min-w-auto">{header}</div>
					) : (
						<span className="@3xl:hidden text-[11px] font-bold uppercase tracking-wider text-(--text-secondary) select-none">
							<HolyText text={MODE_LABELS[shown]} />
						</span>
					)}
					<div className="flex shrink-0 items-center gap-2">
						<PlayerModePill shown={shown} videoLyrics={showVideoLyrics} dark={dark} glass={glass} video={video} lyrics={lyrics} onChangeMode={changeMode} className="hidden @3xl:flex" />
						<EqControl dark={dark} buttonClassName={roundButton} />
						<button title={onClose ? "Back to browsing (side panel player)" : "Close player (back to side panel)"} className={roundButton} onClick={closePlayer}>
							<ArrowsPointingInIcon className="size-4.5" />
						</button>
					</div>
				</div>

				{!currentTrack ? (
					<div className="flex flex-1 flex-col items-center justify-center gap-4 text-(--text-secondary)">
						<MusicalNoteIcon className="size-16 opacity-60" />
						<span className="text-2xl font-bold text-(--text-primary)">Nothing playing</span>
						<button className="flex items-center gap-2 px-4 py-2 rounded-md bg-(--tertiary) text-(--text-primary) hover:bg-(--accent) duration-150" onClick={openLibrary}>
							Browse music
							<MusicalNoteIcon className="size-4" />
						</button>
					</div>
				) : (
					<>
						{/* Stage: Cover hero centered; Side panels split cover left + elevated glass panel right; Video mode goes full Cinema center stage on @3xl+ (no duplicate static cover!). */}
						<div className={`flex flex-1 min-h-0 flex-col @3xl:flex-row items-stretch @3xl:items-center @3xl:justify-center px-4 @lg:px-8 @3xl:px-12 pt-1.5 @3xl:pt-3 pb-1 transition-[gap] duration-300 ease-out ${sidePanelOpen ? "gap-3 @3xl:gap-10" : cinemaVideo ? "gap-3 @3xl:gap-0" : "gap-0"}`}>
							{/* Small-screen compact track header when any panel/video is open */}
							{panelOpen && (
								<div className={`flex @3xl:hidden shrink-0 items-center gap-2.5 px-2.5 py-2 rounded-2xl border ${dark ? "border-[#ffffff1f] bg-[#ffffff12]" : "border-[#00000018] bg-[#ffffff50]"} backdrop-blur-md`}>
									<button type="button" ref={backCoverRef} {...backCoverAttrs} onClick={() => changeMode("cover")} className="flex min-w-0 flex-1 items-center gap-2.5 text-left cursor-pointer group">
										<Cover track={currentTrack} className="size-11 shrink-0 rounded-xl shadow-md group-hover:scale-105 duration-150" />
										<div className="flex min-w-0 flex-1 flex-col leading-tight">
											<span className="truncate text-sm font-bold text-(--text-primary)">{currentTrack.title}</span>
											<span className="truncate text-xs font-medium text-(--text-secondary)">
												{artistText(currentTrack)}
												{miniAlbum ? ` · ${miniAlbum}` : ""}
											</span>
										</div>
									</button>
									<div className="flex shrink-0 items-center gap-0.5">
										<SongFeedback track={currentTrack} buttonClassName={compactIconButton} iconClassName="size-5" showPlaylist playlistMenuAlign="end" />
									</div>
								</div>
							)}

							{/* Cover Hero Column (hidden on @3xl+ in Cinema Video mode so the 16:9 video owns center stage) */}
							<div className={`${cinemaVideo ? "hidden" : sidePanelOpen ? "hidden @3xl:flex @3xl:flex-[0.9] @3xl:max-w-[27rem]" : "flex @3xl:max-w-[36rem]"} min-w-0 basis-0 grow h-full flex-col items-center justify-center-safe gap-4 @lg:gap-5 min-h-0`}>
								{/* The cover shrinks with the free space so the info below always fits. */}
								<div className={`@container-size relative flex w-full flex-1 min-h-24 items-center justify-center ${sidePanelOpen ? "max-h-[23rem]" : "max-h-[26rem] @3xl:max-h-[29rem]"}`}>
									<div
										className={`relative size-[min(82cqw,100cqh)] @3xl:size-[min(88cqw,100cqh)] rounded-[28px] overflow-hidden shadow-[0_24px_64px_-12px_rgba(0,0,0,0.72)] ring-1 ${
											dark ? "ring-white/14" : "ring-black/10"
										} transition-[scale] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${isPlaying ? "scale-100" : "scale-95"}`}
									>
										<Cover track={currentTrack} className="size-full" />
										{showVisualizer && (
											<div className={`absolute bottom-3.5 left-1/2 -translate-x-1/2 pointer-events-none px-3 py-1 rounded-full bg-black/35 backdrop-blur-md ring-1 ring-white/12 shadow-lg transition-opacity duration-300 ${isPlaying ? "opacity-100" : "opacity-0"}`}>
												<AudvisVisualizer analyser={analyser} isPlaying={isPlaying} width={180} height={30} color="#FFFFFF" opacity={0.92} />
											</div>
										)}
									</div>
								</div>
								<div className="flex @3xl:hidden w-full max-w-md items-center justify-between gap-2.5">
									<div className="min-w-0 flex-1">{trackInfo(currentTrack, "left")}</div>
									<div className="flex shrink-0 items-center gap-0.5">
										<SongFeedback track={currentTrack} buttonClassName={compactIconButton} iconClassName="size-5.5" showPlaylist playlistMenuAlign="end" />
									</div>
								</div>
								<div className={`hidden @3xl:block w-full ${sidePanelOpen ? "max-w-[23rem]" : "max-w-2xl"}`}>{trackInfo(currentTrack, sidePanelOpen ? "left" : "center")}</div>
							</div>

							{/* Right Side Panel (Queue / Lyrics / Comments / Info) OR Full Cinema Video Stage (with optional side-by-side Lyrics) */}
							<div
								inert={!panelOpen}
								aria-hidden={!panelOpen}
								style={{ flexGrow: panelOpen ? (cinemaVideo ? 1 : 1.45) : 0 }}
								className={`@container-size relative min-w-0 basis-0 overflow-hidden transition-[flex-grow,opacity,translate] duration-300 ease-out ${
									panelOpen
										? cinemaVideo
											? showVideoLyrics
												? "min-h-0 h-full w-full @3xl:max-w-[82rem] opacity-100 translate-x-0"
												: "min-h-0 h-full w-full @3xl:max-w-[66rem] opacity-100 translate-x-0"
											: "min-h-0 h-full @3xl:max-w-[44rem] @3xl:max-h-[40rem] opacity-100 translate-x-0"
										: "h-0 min-h-0 @3xl:h-auto opacity-0 @3xl:translate-x-8"
								}`}
							>
								{panel === "video" ? (
									<div className={`flex size-full flex-col @3xl:flex-row items-stretch @3xl:items-center justify-center transition-[gap] duration-300 ease-out ${showVideoLyrics ? "gap-3 @3xl:gap-6" : "gap-0"}`}>
										<div className={`flex min-w-0 min-h-0 flex-col items-center justify-center gap-3 ${showVideoLyrics ? "shrink-0 @3xl:flex-[1.55] @3xl:h-full" : "flex-1 h-full"}`}>
											<div className={`@container-size flex w-full items-center justify-center ${showVideoLyrics ? "aspect-video max-h-[34vh] @3xl:aspect-auto @3xl:max-h-none @3xl:flex-1 @3xl:min-h-0" : "flex-1 min-h-0"}`}>
												<VideoFullscreenStage
													track={currentTrack}
													videoId={video.videoId}
													seconds={video.seconds}
													showVideo={shown === "video"}
													lyrics={lyrics.lyrics}
													captionsOn={videoLyrics}
													onToggleCaptions={() => setVideoLyrics(v => !v)}
													onUnplayable={() => video.videoId && video.markUnplayable(video.videoId)}
												/>
											</div>

											{/* Compact desktop cinema caption bar directly under the 16:9 video */}
											<div className="hidden @3xl:flex w-full max-w-[60rem] items-center justify-between gap-4 px-1 shrink-0">
												<div className="flex items-center gap-3 min-w-0">
													<Cover track={currentTrack} className="size-11 shrink-0 rounded-xl shadow-md ring-1 ring-white/15" />
													<div className="flex flex-col min-w-0 leading-tight">
														<span className={`truncate text-lg font-extrabold tracking-tight text-(--text-primary) ${linkable ? "cursor-pointer hover:underline" : ""}`} onClick={linkable ? () => openTrackAlbum(currentTrack) : undefined}>
															{currentTrack.title}
														</span>
														<div className="flex items-center gap-2 text-xs font-semibold text-(--text-secondary) truncate">
															<span className="truncate">
																{trackArtists(currentTrack).map((name, i, all) => (
																	<span key={`${name}-${i}`}>
																		<span className={linkable ? "cursor-pointer hover:underline hover:text-(--text-primary)" : ""} onClick={linkable ? () => openTrackArtist(currentTrack, name) : undefined}>
																			{name}
																		</span>
																		{i < all.length - 1 && ", "}
																	</span>
																))}
															</span>
															{currentTrack.videoId && (
																<>
																	<span className="text-(--text-tertiary)">·</span>
																	<span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold ${dark ? "bg-white/12 text-white/90" : "bg-black/8 text-black/80"}`}>
																		<FilmIcon className="size-2.5 text-(--accent)" />
																		<HolyText text="Music Video" />
																	</span>
																</>
															)}
															<PlayCount title={currentTrack.title} artist={currentTrack.artists} skeleton={false} prefix="· " className="text-(--text-tertiary)" />
														</div>
													</div>
												</div>
												<div className="flex shrink-0 items-center gap-2">
													<button
														ref={captionLyricsRef}
														{...captionLyricsAttrs}
														type="button"
														aria-pressed={showVideoLyrics}
														disabled={!lyrics.lyrics && !showVideoLyrics}
														onClick={() => changeMode("lyrics")}
														className={`shrink-0 inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-xs font-semibold border cursor-pointer disabled:opacity-40 disabled:cursor-default duration-150 ${
															showVideoLyrics
																? dark
																	? "bg-(--accent)/22 border-(--accent)/50 text-white hover:bg-(--accent)/30"
																	: "bg-(--accent)/16 border-(--accent)/40 text-(--text-primary) hover:bg-(--accent)/24"
																: dark
																	? "bg-white/10 hover:bg-white/18 border-white/14 text-white/85"
																	: "bg-black/6 hover:bg-black/12 border-black/10 text-black/80"
														}`}
													>
														<ChatBubbleBottomCenterTextIcon className={`size-3.5 ${showVideoLyrics ? "text-(--accent)" : ""}`} />
														<HolyText text="Lyrics" />
													</button>
													<button
														type="button"
														onClick={() => changeMode("queue")}
														className={`shrink-0 inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-xs font-semibold border cursor-pointer duration-150 ${
															dark ? "bg-white/10 hover:bg-white/18 border-white/14 text-white/85" : "bg-black/6 hover:bg-black/12 border-black/10 text-black/80"
														}`}
													>
														<QueueListIcon className="size-3.5" />
														<HolyText text="Up Next" />
													</button>
												</div>
											</div>
										</div>

										{/* Side-by-side scrollable synced Lyrics panel alongside the music video */}
										{showVideoLyrics && (
											<div
												className={`flex-1 min-h-0 min-w-0 @3xl:max-w-[28rem] @3xl:h-full @3xl:max-h-[38rem] rounded-2xl @3xl:rounded-[28px] border shadow-[0_24px_60px_-18px_rgba(0,0,0,0.45)] ${
													dark ? "border-[#ffffff22] bg-[#ffffff0e]" : "border-[#00000018] bg-[#ffffff66]"
												} backdrop-blur-2xl overflow-hidden`}
											>
												<LyricsPanel lyrics={lyrics.lyrics} compact />
											</div>
										)}
									</div>
								) : (
									<div className={`size-full rounded-2xl @3xl:rounded-[28px] border shadow-[0_24px_60px_-18px_rgba(0,0,0,0.45)] ${dark ? "border-[#ffffff22] bg-[#ffffff0e]" : "border-[#00000018] bg-[#ffffff66]"} backdrop-blur-2xl overflow-hidden`}>
										{panel === "lyrics" ? (
											<LyricsPanel lyrics={lyrics.lyrics} />
										) : panel === "info" ? (
											<InfoPanel track={currentTrack} />
										) : panel === "comments" ? (
											<div className="size-full overflow-y-auto p-4 @lg:p-6">
												<MusicComments track={currentTrack} dark={dark} />
											</div>
										) : (
											<QueuePanel />
										)}
									</div>
								)}
							</div>
						</div>

						{/* Open Bottom Controls (transparent — no background container; keeps exact Fracital SeekBar & VolumeControl) */}
						<div className={`flex shrink-0 flex-col gap-2.5 @3xl:gap-3.5 px-4 @lg:px-8 @3xl:px-12 pt-3 @3xl:pt-4 ${onClose ? "pb-3.5 @3xl:pb-5" : "pb-4 @3xl:pb-7"}`}>
							<div className={`mx-auto flex w-full flex-col gap-2.5 @3xl:gap-3.5 ${showVideoLyrics ? "max-w-[82rem]" : panelOpen ? "max-w-[66rem]" : "max-w-md @3xl:max-w-4xl"}`}>
								<SeekBar dark={dark} />

								{/* Compact Dock small-screen transport (<@3xl): 5 evenly spaced controls + bottom mode switcher dock */}
								<div className="flex @3xl:hidden w-full items-center justify-between px-1">
									<button title={loop ? "Repeat: on" : "Repeat: off"} aria-pressed={loop} className={`${iconButton} ${loop ? `text-(--accent)! opacity-100 ${dark ? "bg-[#ffffff1a]" : "bg-[#00000012]"}` : ""}`} onClick={toggleLoop}>
										<ArrowPathRoundedSquareIcon className="size-6" />
									</button>
									<button title="Previous" className={transportButton} onClick={previous}>
										<BackwardIcon className="size-8" />
									</button>
									<button title={isPlaying ? "Pause" : "Play"} className={`${transportButton} size-13 rounded-full ${dark ? "bg-[#ffffff1f] hover:bg-[#ffffff2b]" : "bg-[#00000012] hover:bg-[#0000001c]"}`} onClick={() => void togglePlay()}>
										{isPlaying && buffering ? (
											<span aria-hidden className="block size-8 p-1">
												<span className="block size-full rounded-full border-3 border-current border-t-transparent animate-spin" />
											</span>
										) : isPlaying ? (
											<PauseIcon className="size-8 overflow-visible stroke-current stroke-3 [stroke-linejoin:round] [&_path]:[vector-effect:non-scaling-stroke] duration-150" />
										) : (
											<PlayIcon className="size-8 translate-x-0.5" />
										)}
									</button>
									<button title="Next" className={transportButton} onClick={next}>
										<ForwardIcon className="size-8" />
									</button>
									<VolumeControl dark={dark} buttonClassName={iconButton} iconClassName="size-6" />
								</div>
								<PlayerModePill shown={shown} videoLyrics={showVideoLyrics} dark={dark} glass={glass} video={video} lyrics={lyrics} onChangeMode={changeMode} dock className="flex @3xl:hidden" />

								{/* Wide desktop transport (@3xl+): open 3-zone bar, zero background box */}
								<div className="hidden @3xl:grid w-full grid-cols-[1fr_auto_1fr] items-center gap-4">
									<div className="flex items-center justify-start gap-1">
										<SongFeedback track={currentTrack} buttonClassName={iconButton} iconClassName="size-6.5" />
									</div>
									<div className="flex shrink-0 items-center justify-center gap-4">
										<button title={loop ? "Repeat: on" : "Repeat: off"} aria-pressed={loop} className={`${iconButton} ${loop ? `text-(--accent)! opacity-100 ${dark ? "bg-[#ffffff1a]" : "bg-[#00000012]"}` : ""}`} onClick={toggleLoop}>
											<ArrowPathRoundedSquareIcon className="size-6" />
										</button>
										<button title="Previous" className={transportButton} onClick={previous}>
											<BackwardIcon className="size-8" />
										</button>
										<button
											title={isPlaying ? "Pause" : "Play"}
											className={`flex items-center justify-center size-13 rounded-full shadow-[0_8px_24px_rgba(0,0,0,0.3)] cursor-pointer hover:scale-105 active:scale-95 transition-[scale,filter] duration-150 ${
												dark ? "bg-white text-black hover:brightness-95" : "bg-black text-white hover:brightness-110"
											}`}
											onClick={() => void togglePlay()}
										>
											{isPlaying && buffering ? (
												<span aria-hidden className="block size-7 p-1">
													<span className="block size-full rounded-full border-3 border-current border-t-transparent animate-spin" />
												</span>
											) : isPlaying ? (
												<PauseIcon className="size-7" />
											) : (
												<PlayIcon className="size-7 translate-x-0.5" />
											)}
										</button>
										<button title="Next" className={transportButton} onClick={next}>
											<ForwardIcon className="size-8" />
										</button>
									</div>
									<div className="flex items-center justify-end gap-1">
										<VolumeControl dark={dark} buttonClassName={iconButton} iconClassName="size-6.5" />
										{currentTrack.title && artistText(currentTrack) && <AddToPlaylistButton track={trackFromPlayer(currentTrack)} buttonClassName={iconButton} iconClassName="size-6.5" align="end" />}
									</div>
								</div>
							</div>
						</div>
					</>
				)}
			</div>
		</div>
	);
};

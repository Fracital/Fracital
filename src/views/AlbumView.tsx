import { useEffect, useMemo, useState } from "react";
import {
	BarsArrowUpIcon,
	CheckIcon,
	ClockIcon,
	EllipsisHorizontalIcon,
	HeartIcon,
	MusicalNoteIcon,
	PauseIcon,
	PlayIcon,
	PlusIcon,
	QueueListIcon,
	RadioIcon,
} from "@heroicons/react/24/solid";
import { ArrowRightIcon, HeartIcon as HeartOutlineIcon, MagnifyingGlassPlusIcon } from "@heroicons/react/24/outline";
import { ArtistLinks } from "../components/ArtistLinks";
import { type MenuItem } from "../components/ContextMenu";
import { MusicComments } from "../components/MusicComments";
import { PlayCount } from "../components/PlayCount";
import { AddToPlaylistButton } from "../components/PlaylistMenu";
import { Shelf } from "../components/Shelf";
import { HolyDynamic, HolyRich } from "../components/common/HolyRich";
import { HolyText } from "../components/common/HolyText";
import { SlidingPillGroup } from "../components/common/SlidingPillGroup";
import { TEXT_STACK } from "../libs/artistPanel";
import { useHolyAttr } from "../libs/holy-attr";
import {
	artworkHighRes,
	cleanAlbumTitle,
	formatCount,
	formatDuration,
	getArtist,
	searchTracks,
	splitArtistCredit,
	trackToFracital,
	type AlbumDetail,
	type AlbumInfo,
	type MusicAlbum,
	type MusicTrack,
} from "../libs/music-service";
import { togglePlay } from "../libs/playback";
import { isLiked, toggleLike, usePlaylistStore } from "../libs/playlists";
import { startRadio } from "../libs/radio";
import { useMusicStore, usePlaybackStore } from "../store";
import type { Track } from "../types";
import { SearchAlbumCard } from "./MusicSearch";

const ShuffleIcon = ({ className = "size-4" }: { className?: string }) => (
	<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
		<path d="M16 3h5v5" />
		<path d="M4 20L21 3" />
		<path d="M21 16v5h-5" />
		<path d="M15 15l6 6" />
		<path d="M4 4l5 5" />
	</svg>
);

const normText = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

function isTrackActive(current: Track | null, track: MusicTrack): boolean {
	if (!current) return false;
	if (current.libraryId && current.libraryId === track.id) return true;
	if (current.id === `ms-${track.id}`) return true;
	const curArtist = Array.isArray(current.artists) ? (current.artists[0] ?? "") : current.artists || "";
	const trkArtist = splitArtistCredit(track.artist)[0] || track.artist;
	return normText(current.title) === normText(track.title) && normText(curArtist) === normText(trkArtist);
}

/** Deduplicates clean/explicit duplicates on iTunes discographies, keeping explicit. */
function dedupeReleases(list: MusicAlbum[]): MusicAlbum[] {
	const byTitle = new Map<string, MusicAlbum>();
	for (const a of list) {
		const key = cleanAlbumTitle(a.title).toLowerCase().trim();
		const seen = byTitle.get(key);
		if (!seen || (a.explicit && !seen.explicit)) byTitle.set(key, a);
	}
	return list.filter(a => byTitle.get(cleanAlbumTitle(a.title).toLowerCase().trim()) === a);
}

type AlbumTab = "about" | "credits" | "comments";

export interface AlbumViewProps {
	detail: AlbumDetail;
	/** undefined = still loading, null = failed/empty */
	info: AlbumInfo | null | undefined;
	dark: boolean;
	headerHeight: number;
	savedAlbums: MusicAlbum[];
	onPlayTrack: (track: MusicTrack, list: MusicTrack[]) => void;
	onPlayAll: (tracks: MusicTrack[]) => void;
	onShuffle: (tracks: MusicTrack[]) => void;
	onPlayNext: (tracks: MusicTrack | MusicTrack[]) => void;
	onQueue: (tracks: MusicTrack | MusicTrack[]) => void;
	onToggleSaveAlbum: (album: MusicAlbum) => void;
	onOpenAlbum: (id: string) => void;
	onPlayAlbumDirect: (album: MusicAlbum) => void;
	onOpenArtist: (id: string) => void;
	onOpenArtistByName: (name: string) => void;
	onOpenTab: (url: string, title: string) => void;
	onSongMenu: (e: React.MouseEvent, track: MusicTrack) => void;
	onOpenCustomMenu: (menu: { items: MenuItem[]; position: { x: number; y: number } }) => void;
	onZoomArt: () => void;
}

export function AlbumView({
	detail,
	info,
	dark,
	headerHeight,
	savedAlbums,
	onPlayTrack,
	onPlayAll,
	onShuffle,
	onPlayNext,
	onQueue,
	onToggleSaveAlbum,
	onOpenAlbum,
	onPlayAlbumDirect,
	onOpenArtist,
	onOpenArtistByName,
	onOpenTab,
	onSongMenu,
	onOpenCustomMenu,
	onZoomArt,
}: AlbumViewProps) {
	const { album } = detail;
	const albumTracks = detail.tracks || [];
	const primaryArtist = splitArtistCredit(album.artist)[0] || album.artist;
	const kind = album.type === "single" ? "Single" : album.type === "ep" ? "EP" : "Album";
	const albumSaved = savedAlbums.some(a => a.id === album.id);
	const savedAlbumIds = useMemo(() => new Set(savedAlbums.map(a => a.id)), [savedAlbums]);

	const currentTrack = useMusicStore(s => s.currentTrack);
	const isPlaying = usePlaybackStore(s => s.isPlaying);
	// Subscribe to liked songs so inline hearts update immediately.
	const playlistState = usePlaylistStore();

	const [activeTab, setActiveTab] = useState<AlbumTab>("about");
	const [bioOpen, setBioOpen] = useState(false);
	const [openCreditSections, setOpenCreditSections] = useState<string[]>([]);
	const [artistAvatar, setArtistAvatar] = useState<string | null>(null);
	const [resolvedArtistId, setResolvedArtistId] = useState<string | null>(album.artistId ?? null);
	const [moreByArtist, setMoreByArtist] = useState<MusicAlbum[]>([]);

	// Reset per-album UI state on album switch.
	useEffect(() => {
		setActiveTab("about");
		setBioOpen(false);
		setOpenCreditSections([]);
		setArtistAvatar(null);
		setResolvedArtistId(album.artistId ?? null);
		setMoreByArtist([]);
	}, [album.id, album.artistId]);

	// Load primary artist avatar and "More by [Artist]" discography shelf.
	useEffect(() => {
		let alive = true;
		const loadArtistDiscography = async () => {
			try {
				let targetId = album.artistId || null;
				if (!targetId && primaryArtist) {
					const res = await searchTracks(primaryArtist, 5);
					if (!alive) return;
					const hit = res.artists?.find(a => a.name.toLowerCase() === primaryArtist.toLowerCase()) ?? res.artists?.[0];
					targetId = hit?.id ?? null;
				}
				if (!targetId || !alive) return;
				setResolvedArtistId(targetId);
				const artistData = await getArtist(targetId);
				if (!alive) return;
				setArtistAvatar(artistData.artist.picture || artistData.artist.banner || null);
				const currentTitleNorm = cleanAlbumTitle(album.title).toLowerCase().trim();
				const others = dedupeReleases(artistData.albums || [])
					.filter(a => a.id !== album.id && cleanAlbumTitle(a.title).toLowerCase().trim() !== currentTitleNorm)
					.slice(0, 14);
				setMoreByArtist(others);
			} catch {
				// Non-critical enhancement; keep hero & shelf clean on error.
			}
		};
		void loadArtistDiscography();
		return () => {
			alive = false;
		};
	}, [album.id, album.artistId, album.title, primaryArtist]);

	const activeAlbumTrack = useMemo(() => albumTracks.find(t => isTrackActive(currentTrack, t)) ?? null, [albumTracks, currentTrack]);
	const albumCurrentlyPlaying = !!activeAlbumTrack && isPlaying;

	const released = info?.releaseDate ?? album.releaseDate;
	const releaseYear = released ? new Date(released).getFullYear() : null;
	const validReleaseYear = releaseYear && !Number.isNaN(releaseYear) ? releaseYear : null;
	const songCount = albumTracks.length || album.trackCount || 0;
	const totalSecs = albumTracks.reduce((n, t) => n + (t.duration || 0), 0);
	const length = totalSecs >= 3600 ? `${Math.floor(totalSecs / 3600)} hr ${Math.round((totalSecs % 3600) / 60)} min` : `${Math.max(1, Math.round(totalSecs / 60))} min`;
	const highResArt = artworkHighRes(album.artwork);
	const bio = info?.bio;
	const totalCredits = info?.credits?.reduce((n, s) => n + s.credits.length, 0) ?? 0;

	const { ref: zoomArtRef, placeholder: zoomArtAttrs } = useHolyAttr({
		title: "View artwork full size",
		"aria-label": "View artwork full size",
	});
	const { ref: shuffleBtnRef, placeholder: shuffleBtnAttrs } = useHolyAttr({
		title: `Shuffle this ${kind.toLowerCase()}`,
		"aria-label": `Shuffle this ${kind.toLowerCase()}`,
	});
	const { ref: playNextBtnRef, placeholder: playNextBtnAttrs } = useHolyAttr({
		title: `Play this ${kind.toLowerCase()} after the current song`,
	});
	const { ref: queueBtnRef, placeholder: queueBtnAttrs } = useHolyAttr({
		title: `Add this ${kind.toLowerCase()} to the queue`,
	});
	const { ref: saveBtnRef, placeholder: saveBtnAttrs } = useHolyAttr({
		title: albumSaved ? "Remove from Your Library" : `Add this ${kind.toLowerCase()} to Your Library`,
	});
	const { ref: radioBtnRef, placeholder: radioBtnAttrs } = useHolyAttr({
		title: `Start a station from this ${kind.toLowerCase()}`,
	});
	const { ref: moreBtnRef, placeholder: moreBtnAttrs } = useHolyAttr({
		title: "More actions",
		"aria-label": "More actions",
	});

	const surface = dark ? "bg-[#ffffff07] border-[#ffffff10]" : "bg-[#00000005] border-[#00000010]";
	const softButton = dark
		? "bg-[#ffffff16] hover:bg-[#ffffff26] text-(--text-primary) border border-[#ffffff12]"
		: "bg-[#0000000d] hover:bg-[#00000018] text-(--text-primary) border border-[#0000000e]";
	const bone = `animate-pulse rounded-md ${dark ? "bg-[#ffffff14]" : "bg-[#00000010]"}`;

	const tabOptions = useMemo(
		() => [
			{ value: "about" as const, label: <HolyText text="About & Details" /> },
			{
				value: "credits" as const,
				label: (
					<span className="inline-flex items-center gap-1.5">
						<HolyText text="Credits" />
						{totalCredits > 0 && <span className={`text-[11px] px-1.5 py-px rounded-full font-semibold ${dark ? "bg-white/12 text-white/75" : "bg-black/8 text-black/65"}`}>{totalCredits}</span>}
					</span>
				),
			},
			{ value: "comments" as const, label: <HolyText text="Comments" /> },
		],
		[totalCredits, dark],
	);

	const handleHeroPlay = () => {
		if (activeAlbumTrack) {
			void togglePlay();
		} else {
			onPlayAll(albumTracks);
		}
	};

	const openPrimaryArtist = () => {
		if (resolvedArtistId) onOpenArtist(resolvedArtistId);
		else onOpenArtistByName(primaryArtist);
	};

	return (
		<div className="flex flex-col gap-5 pb-4">
			{/* Full-bleed atmospheric blurred album-art hero flowing cleanly under the floating header */}
			<div className="@container relative -mx-4 px-5 pb-7" style={{ paddingTop: headerHeight + 28 }}>
				<div className="pointer-events-none select-none absolute inset-0 overflow-hidden">
					{highResArt && (
						<img
							src={highResArt}
							alt=""
							className={`size-full object-cover scale-125 blur-[56px] saturate-150 ${dark ? "opacity-60" : "opacity-50"}`}
						/>
					)}
					<div
						className="absolute inset-0"
						style={{
							background: dark
								? "linear-gradient(180deg, rgba(10,10,14,0.46) 0%, rgba(12,12,16,0.34) 38%, rgba(14,14,18,0.62) 72%, var(--secondary) 100%)"
								: "linear-gradient(180deg, rgba(12,12,16,0.56) 0%, rgba(16,16,20,0.44) 38%, rgba(18,18,24,0.58) 72%, var(--secondary) 100%)",
						}}
					/>
					<div className="absolute inset-0 bg-linear-to-r from-black/35 via-transparent to-black/15" />
				</div>

				<div className="relative flex flex-col @tab-sm/tab:flex-row items-start @tab-sm/tab:items-end gap-5 @tab-md/tab:gap-6">
					{/* Large square cover with subtle zoom cue */}
					<button
						ref={zoomArtRef}
						{...zoomArtAttrs}
						type="button"
						onClick={onZoomArt}
						className="group relative size-44 @tab-md/tab:size-52 shrink-0 rounded-2xl overflow-hidden bg-(--tertiary) shadow-2xl ring-1 ring-white/15 cursor-zoom-in"
					>
						{highResArt ? (
							<img src={highResArt} alt="" className="size-full object-cover transition-transform duration-300 ease-out group-hover:scale-[1.03]" />
						) : (
							<div className="size-full flex items-center justify-center text-white/40">
								<MusicalNoteIcon className="size-16" />
							</div>
						)}
						<div className="absolute inset-0 bg-black/0 group-hover:bg-black/25 transition-colors duration-200 flex items-end justify-end p-2.5">
							<span className="size-8 rounded-full bg-black/65 backdrop-blur-md text-white flex items-center justify-center opacity-0 translate-y-1 group-hover:opacity-100 group-hover:translate-y-0 transition-[opacity,translate] duration-200">
								<MagnifyingGlassPlusIcon className="size-4" />
							</span>
						</div>
					</button>

					{/* Title, artist byline, metadata & tags */}
					<div className="flex flex-col gap-2 min-w-0 flex-1">
						<div className="flex items-center gap-2">
							<span className="text-[11px] font-bold uppercase tracking-[0.12em] text-white/80">
								<HolyText text={kind} />
							</span>
							{album.explicit && (
								<span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-white/18 text-white text-[10px] font-bold uppercase tracking-wide backdrop-blur-sm">
									<span>E</span>
									<span className="hidden @sm:inline font-semibold opacity-90">
										<HolyText text="Explicit" />
									</span>
								</span>
							)}
						</div>

						<h1 className="text-3xl @tab-sm/tab:text-4xl @tab-md/tab:text-5xl font-extrabold tracking-tight leading-[1.08] text-white drop-shadow-sm line-clamp-2">
							{cleanAlbumTitle(album.title)}
						</h1>

						<div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-white/85 pt-0.5">
							<button
								type="button"
								onClick={openPrimaryArtist}
								className="inline-flex items-center gap-2 group cursor-pointer"
							>
								{artistAvatar ? (
									<img src={artistAvatar} alt="" className="size-6 rounded-full object-cover ring-1 ring-white/25 bg-white/10 shrink-0" />
								) : (
									<span className="size-6 rounded-full bg-white/18 text-white text-xs font-bold flex items-center justify-center shrink-0">
										{primaryArtist.charAt(0).toUpperCase()}
									</span>
								)}
							</button>

							<span className="font-bold text-white">
								{splitArtistCredit(album.artist).map((name, i, all) => (
									<span key={`${name}-${i}`}>
										<button
											type="button"
											className="cursor-pointer hover:underline"
											onClick={() => (i === 0 && resolvedArtistId && all.length === 1 ? onOpenArtist(resolvedArtistId) : onOpenArtistByName(name))}
										>
											{name}
										</button>
										{i < all.length - 1 && <span className="text-white/65">, </span>}
									</span>
								))}
							</span>

							{validReleaseYear && (
								<>
									<span className="text-white/45">·</span>
									<span className="text-white/80 font-medium">{validReleaseYear}</span>
								</>
							)}
							{songCount > 0 && (
								<>
									<span className="text-white/45">·</span>
									<HolyRich as="span" className="text-white/80 font-medium">
										<HolyDynamic>{songCount}</HolyDynamic> {songCount === 1 ? "song" : "songs"}
									</HolyRich>
								</>
							)}
							{totalSecs > 0 && (
								<>
									<span className="text-white/45">·</span>
									<span className="text-white/75">{length}</span>
								</>
							)}
							{info?.genre && (
								<>
									<span className="text-white/45 hidden @sm:inline">·</span>
									<span className="text-white/75 hidden @sm:inline">{info.genre}</span>
								</>
							)}
						</div>

						{!!info?.tags.length && (
							<div className="flex flex-wrap gap-1.5 pt-1">
								{info.tags.slice(0, 6).map(t => (
									<span
										key={t}
										className="px-2.5 py-0.5 rounded-full text-[11px] font-medium capitalize text-white/85 bg-white/12 border border-white/12 backdrop-blur-sm"
									>
										{t}
									</span>
								))}
							</div>
						)}
					</div>
				</div>
			</div>

			{/* Action Bar */}
			{albumTracks.length > 0 && (
				<div className="@container flex items-center justify-between gap-3 -mt-1">
					<div className="flex items-center gap-2 min-w-0">
						<button
							type="button"
							onClick={handleHeroPlay}
							className="flex items-center gap-2 whitespace-nowrap shrink-0 h-10 px-5 rounded-xl bg-(--accent) text-white font-bold text-sm shadow-lg hover:brightness-110 active:scale-[0.98] transition-[filter,scale] duration-150 cursor-pointer"
						>
							{albumCurrentlyPlaying ? <PauseIcon className="size-4.5" /> : <PlayIcon className="size-4.5 translate-x-px" />}
							<HolyText text={albumCurrentlyPlaying ? "Pause" : activeAlbumTrack ? "Resume" : "Play"} />
						</button>

						<button
							ref={shuffleBtnRef}
							{...shuffleBtnAttrs}
							type="button"
							onClick={() => onShuffle(albumTracks)}
							className={`flex items-center gap-2 whitespace-nowrap shrink-0 h-10 px-4 rounded-xl font-semibold text-sm cursor-pointer transition-colors duration-150 ${softButton}`}
						>
							<ShuffleIcon className="size-4" />
							<HolyText text="Shuffle" />
						</button>

						<button
							ref={saveBtnRef}
							{...saveBtnAttrs}
							type="button"
							onClick={() => onToggleSaveAlbum(album)}
							className={`hidden @md:flex items-center gap-1.5 whitespace-nowrap shrink-0 h-10 px-4 rounded-xl font-semibold text-sm cursor-pointer transition-[background-color,filter] duration-150 ${
								albumSaved ? "bg-[#3d91ff] text-white hover:brightness-110 shadow-sm" : softButton
							}`}
						>
							{albumSaved ? <CheckIcon className="size-4" /> : <PlusIcon className="size-4" />}
							<HolyText text={albumSaved ? "In Library" : "Save"} />
						</button>

						<button
							ref={radioBtnRef}
							{...radioBtnAttrs}
							type="button"
							onClick={() => void startRadio(primaryArtist, albumTracks[0]?.title)}
							className={`hidden @xl:flex items-center gap-1.5 whitespace-nowrap shrink-0 h-10 px-3.5 rounded-xl font-semibold text-sm cursor-pointer transition-colors duration-150 ${softButton}`}
						>
							<RadioIcon className="size-4" />
							<HolyText text="Radio" />
						</button>

						<button
							ref={playNextBtnRef}
							{...playNextBtnAttrs}
							type="button"
							onClick={() => onPlayNext(albumTracks)}
							className={`hidden @2xl:flex items-center gap-1.5 whitespace-nowrap shrink-0 h-10 px-3.5 rounded-xl font-semibold text-sm cursor-pointer transition-colors duration-150 ${softButton}`}
						>
							<BarsArrowUpIcon className="size-4" />
							<HolyText text="Play next" />
						</button>

						<button
							ref={queueBtnRef}
							{...queueBtnAttrs}
							type="button"
							onClick={() => onQueue(albumTracks)}
							className={`hidden @3xl:flex items-center gap-1.5 whitespace-nowrap shrink-0 h-10 px-3.5 rounded-xl font-semibold text-sm cursor-pointer transition-colors duration-150 ${softButton}`}
						>
							<QueueListIcon className="size-4" />
							<HolyText text="Queue" />
						</button>

						{/* Overflow menu for narrower widths */}
						<button
							ref={moreBtnRef}
							{...moreBtnAttrs}
							type="button"
							className={`@3xl:hidden flex items-center justify-center size-10 shrink-0 rounded-xl cursor-pointer transition-colors duration-150 ${softButton}`}
							onClick={e => {
								const r = e.currentTarget.getBoundingClientRect();
								onOpenCustomMenu({
									position: { x: r.left, y: r.bottom + 6 },
									items: [
										{
											title: <HolyText text={albumSaved ? "Remove from Your Library" : "Add to Library"} />,
											icon: albumSaved ? <CheckIcon className="size-5 text-[#3d91ff]" /> : <PlusIcon className="size-5" />,
											onClick: () => onToggleSaveAlbum(album),
										},
										{
											title: <HolyText text="Start radio" />,
											icon: <RadioIcon className="size-5" />,
											onClick: () => void startRadio(primaryArtist, albumTracks[0]?.title),
										},
										{
											title: <HolyText text="Play next" />,
											icon: <BarsArrowUpIcon className="size-5" />,
											onClick: () => onPlayNext(albumTracks),
										},
										{
											title: <HolyText text="Add to queue" />,
											icon: <QueueListIcon className="size-5" />,
											onClick: () => onQueue(albumTracks),
										},
									],
								});
							}}
						>
							<EllipsisHorizontalIcon className="size-5" />
						</button>
					</div>

					{!!info?.listeners && (
						<div className="hidden @2xl:flex items-center gap-1.5 text-xs font-medium text-(--text-tertiary) shrink-0">
							<HolyRich as="span">
								<HolyDynamic>{formatCount(info.listeners)}</HolyDynamic> listeners
							</HolyRich>
						</div>
					)}
				</div>
			)}

			{/* Clean Album Tracklist (no repeated album cover or album column) */}
			{albumTracks.length > 0 && (
				<section className={`@container rounded-2xl border overflow-hidden ${surface}`}>
					{/* Column header */}
					<div
						className={`flex items-center gap-3 px-3.5 py-2.5 text-[11px] font-semibold uppercase tracking-wider text-(--text-tertiary) border-b ${
							dark ? "border-[#ffffff0e]" : "border-[#0000000e]"
						}`}
					>
						<span className="w-7 text-center shrink-0">#</span>
						<span className="flex-1 min-w-0">
							<HolyText text="Title" />
						</span>
						<span className="w-20 text-right shrink-0 hidden @tab-sm/tab:block">
							<HolyText text="Plays" />
						</span>
						<span className="w-7 shrink-0" aria-hidden="true" />
						<span className="w-11 flex justify-end shrink-0" aria-hidden="true">
							<ClockIcon className="size-3.5" />
						</span>
						<span className="w-7 @lg:w-36 shrink-0" aria-hidden="true" />
					</div>

					<div className={`divide-y ${dark ? "divide-[#ffffff08]" : "divide-[#00000008]"}`}>
						{albumTracks.map((track, i) => {
							const active = isTrackActive(currentTrack, track);
							const liked = isLiked(playlistState, track.title, track.artist);
							return (
								<AlbumTrackRow
									key={track.id}
									track={track}
									index={i}
									dark={dark}
									active={active}
									playing={active && isPlaying}
									liked={liked}
									onRowClick={() => {
										if (active) void togglePlay();
										else onPlayTrack(track, albumTracks);
									}}
									onOpenArtist={(name, idx, count) => {
										if (idx === 0 && count === 1 && track.artistId) onOpenArtist(track.artistId);
										else onOpenArtistByName(name);
									}}
									onPlayNext={() => onPlayNext(track)}
									onQueue={() => onQueue(track)}
									onSongMenu={e => onSongMenu(e, track)}
								/>
							);
						})}
					</div>
				</section>
			)}

			{/* Tabbed About & Details / Credits / Comments */}
			<section className="flex flex-col gap-3">
				<div className="flex items-center justify-between gap-2">
					<SlidingPillGroup
						value={activeTab}
						watchKey={totalCredits}
						role="tablist"
						className={`inline-flex items-center gap-0.5 p-1 rounded-xl border ${dark ? "bg-[#ffffff08] border-[#ffffff10]" : "bg-[#00000006] border-[#0000000f]"}`}
						thumbClassName={`rounded-lg shadow-sm ${dark ? "bg-[#ffffff1f]" : "bg-white"}`}
					>
						{tabOptions.map(opt => {
							const active = activeTab === opt.value;
							return (
								<button
									key={opt.value}
									type="button"
									role="tab"
									aria-selected={active}
									data-pill-value={opt.value}
									onClick={() => setActiveTab(opt.value)}
									className={`relative z-10 px-3.5 py-1.5 text-xs font-semibold rounded-lg cursor-pointer transition-colors duration-150 ${
										active ? "text-(--text-primary)" : "text-(--text-secondary) hover:text-(--text-primary)"
									}`}
								>
									{opt.label}
								</button>
							);
						})}
					</SlidingPillGroup>
				</div>

				{activeTab === "about" && (
					<div>
						{info === undefined ? (
							<div className="grid gap-3 @tab-md/tab:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
								<div className={`flex flex-col gap-3 p-5 rounded-2xl border ${surface}`}>
									<div className={`${bone} h-4 w-24`} />
									<div className={`${bone} h-3 w-full`} />
									<div className={`${bone} h-3 w-11/12`} />
									<div className={`${bone} h-3 w-2/3`} />
								</div>
								<div className={`flex flex-col gap-3 p-5 rounded-2xl border ${surface}`}>
									<div className={`${bone} h-4 w-28`} />
									<div className={`${bone} h-3 w-4/5`} />
									<div className={`${bone} h-3 w-3/5`} />
									<div className={`${bone} h-3 w-2/3`} />
								</div>
							</div>
						) : (
							<div className={`grid gap-3 items-start ${bio ? "@tab-md/tab:grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)]" : ""}`}>
								{bio && (
									<div className={`flex flex-col gap-3 p-5 rounded-2xl border ${surface}`}>
										<h2 className="text-sm font-bold uppercase tracking-wider text-(--text-tertiary)">
											<HolyText text="About this release" />
										</h2>
										<p
											className={`text-sm leading-relaxed text-(--text-secondary) whitespace-pre-line ${bioOpen ? "" : "line-clamp-5"}`}
											style={{ fontFamily: TEXT_STACK }}
										>
											{bioOpen ? bio.full : bio.summary}
										</p>
										<div className="flex items-center gap-3 text-xs pt-0.5">
											{(bio.full.length > bio.summary.length + 20 || bio.summary.length > 280) && (
												<button type="button" className="font-semibold text-(--accent) hover:underline cursor-pointer" onClick={() => setBioOpen(o => !o)}>
													<HolyText text={bioOpen ? "Show less" : "Read more"} />
												</button>
											)}
											{bio.url && (
												<button type="button" className="text-(--text-tertiary) hover:underline cursor-pointer" onClick={() => onOpenTab(bio.url!, "Last.fm")}>
													<HolyText text="Source: Last.fm" />
												</button>
											)}
										</div>
									</div>
								)}

								<div className={`flex flex-col gap-3.5 p-5 rounded-2xl border ${surface}`}>
									<h2 className="text-sm font-bold uppercase tracking-wider text-(--text-tertiary)">
										<HolyText text="Release details" />
									</h2>
									<dl className="grid grid-cols-[minmax(5.5rem,auto)_1fr] gap-x-4 gap-y-2 text-sm">
										{released && (
											<>
												<dt className="text-(--text-tertiary)">
													<HolyText text="Released" />
												</dt>
												<dd className="font-medium text-(--text-primary)">
													{new Date(released).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" })}
												</dd>
											</>
										)}
										<dt className="text-(--text-tertiary)">
											<HolyText text="Type" />
										</dt>
										<dd className="font-medium text-(--text-primary)">
											<HolyText text={kind} />
										</dd>
										<dt className="text-(--text-tertiary)">
											<HolyText text="Tracks" />
										</dt>
										<dd className="font-medium text-(--text-primary)">
											{songCount}
											{totalSecs ? ` · ${length}` : ""}
										</dd>
										{info?.genre && (
											<>
												<dt className="text-(--text-tertiary)">
													<HolyText text="Genre" />
												</dt>
												<dd className="font-medium text-(--text-primary)">{info.genre}</dd>
											</>
										)}
										{info?.label && (
											<>
												<dt className="text-(--text-tertiary)">
													<HolyText text="Label" />
												</dt>
												<dd className="font-medium text-(--text-primary)">{info.label}</dd>
											</>
										)}
										{!!info?.listeners && (
											<>
												<dt className="text-(--text-tertiary)">
													<HolyText text="Last.fm" />
												</dt>
												<dd className="font-medium text-(--text-primary)">
													<HolyRich as="span">
														<HolyDynamic>{formatCount(info.listeners)}</HolyDynamic> listeners
														{info.playcount ? (
															<>
																{" · "}
																<HolyDynamic>{formatCount(info.playcount)}</HolyDynamic> plays
															</>
														) : null}
													</HolyRich>
												</dd>
											</>
										)}
									</dl>
									{info?.copyright && <p className="text-[11px] text-(--text-tertiary) leading-snug pt-2 border-t border-(--text-primary)/8">{info.copyright}</p>}
								</div>
							</div>
						)}
					</div>
				)}

				{activeTab === "credits" && (
					<div className={`flex flex-col gap-5 p-5 rounded-2xl border ${surface}`}>
						{info === undefined ? (
							<div className="flex flex-col gap-3">
								<div className={`${bone} h-4 w-28`} />
								<div className="flex flex-wrap gap-2">
									{[140, 120, 160, 110, 150, 130].map((w, i) => (
										<div key={i} className={`${bone} h-9 rounded-xl`} style={{ width: w }} />
									))}
								</div>
							</div>
						) : info?.credits.length ? (
							<>
								{info.credits.map(section => {
									const open = openCreditSections.includes(section.title);
									return (
										<div key={section.title} className="flex flex-col gap-2.5">
											<h3 className="text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary)">
												{section.title} <span className="font-medium normal-case tracking-normal">({section.credits.length})</span>
											</h3>
											<div className="flex flex-wrap gap-2">
												{section.credits.slice(0, open ? undefined : 12).map(c => (
													<button
														key={c.name}
														type="button"
														title={c.roles.join(", ")}
														onClick={() => onOpenArtistByName(c.name)}
														className={`inline-flex items-baseline gap-1.5 px-3 py-1.5 rounded-xl border text-left transition-colors duration-150 cursor-pointer ${
															dark ? "bg-[#ffffff09] border-[#ffffff10] hover:bg-[#ffffff16]" : "bg-[#00000005] border-[#0000000e] hover:bg-[#0000000e]"
														}`}
													>
														<span className="text-sm font-semibold text-(--text-primary)">{c.name}</span>
														{c.roles.length > 0 && (
															<span className="text-xs text-(--text-tertiary)">
																{c.roles.slice(0, 2).join(", ")}
																{c.roles.length > 2 ? "…" : ""}
															</span>
														)}
													</button>
												))}
												{section.credits.length > 12 && (
													<button
														type="button"
														className="px-3 py-1.5 rounded-xl text-xs font-semibold text-(--accent) hover:underline cursor-pointer"
														onClick={() => setOpenCreditSections(o => (open ? o.filter(t => t !== section.title) : [...o, section.title]))}
													>
														{open ? (
															<HolyText text="Show less" />
														) : (
															<HolyRich as="span">
																+<HolyDynamic>{section.credits.length - 12}</HolyDynamic> more
															</HolyRich>
														)}
													</button>
												)}
											</div>
										</div>
									);
								})}
								{info.creditsUrl && (
									<button type="button" className="w-max text-xs text-(--text-tertiary) hover:underline cursor-pointer" onClick={() => onOpenTab(info.creditsUrl!, "MusicBrainz")}>
										<HolyText text="Source: MusicBrainz" />
									</button>
								)}
							</>
						) : (
							<p className="text-sm text-(--text-tertiary)">
								<HolyText text="No credits available for this release." />
							</p>
						)}
					</div>
				)}

				{activeTab === "comments" && (
					<div className={`p-5 rounded-2xl border ${surface}`}>
						<MusicComments album={{ title: album.title, artist: album.artist }} dark={dark} />
					</div>
				)}
			</section>

			{/* More by Artist horizontal shelf */}
			{moreByArtist.length > 0 && (
				<section className="flex flex-col gap-2 pt-1">
					<Shelf
						dark={dark}
						gridMin={164}
						title={
							<HolyRich as="span" className="text-base font-bold">
								More by <HolyDynamic>{primaryArtist}</HolyDynamic>
							</HolyRich>
						}
						action={
							<button
								type="button"
								onClick={openPrimaryArtist}
								className="inline-flex items-center gap-1 text-xs font-semibold text-(--text-secondary) hover:text-(--text-primary) cursor-pointer transition-colors duration-150 mr-1"
							>
								<HolyText text="View discography" />
								<ArrowRightIcon className="size-3.5" />
							</button>
						}
					>
						{moreByArtist.map(rel => (
							<SearchAlbumCard
								key={rel.id}
								album={rel}
								saved={savedAlbumIds.has(rel.id)}
								dark={dark}
								className="w-40 @tab-sm/tab:w-44 shrink-0"
								onOpenAlbum={a => onOpenAlbum(a.id)}
								onOpenArtist={onOpenArtist}
								onOpenArtistByName={onOpenArtistByName}
								onPlayAlbum={onPlayAlbumDirect}
							/>
						))}
					</Shelf>
				</section>
			)}
		</div>
	);
}

// ============================================================
// Clean Album Track Row (no repeated cover art or album name)
// ============================================================

function AlbumTrackRow({
	track,
	index,
	dark,
	active,
	playing,
	liked,
	onRowClick,
	onOpenArtist,
	onPlayNext,
	onQueue,
	onSongMenu,
}: {
	track: MusicTrack;
	index: number;
	dark: boolean;
	active: boolean;
	playing: boolean;
	liked: boolean;
	onRowClick: () => void;
	onOpenArtist: (name: string, idx: number, count: number) => void;
	onPlayNext: () => void;
	onQueue: () => void;
	onSongMenu: (e: React.MouseEvent) => void;
}) {
	const { ref: likeRef, placeholder: likeAttrs } = useHolyAttr({
		title: liked ? "Remove from Liked Songs" : "Add to Liked Songs",
		"aria-label": liked ? "Remove from Liked Songs" : "Add to Liked Songs",
	});
	const { ref: radioRef, placeholder: radioAttrs } = useHolyAttr({
		title: "Start radio from this song",
		"aria-label": "Start radio from this song",
	});
	const { ref: nextRef, placeholder: nextAttrs } = useHolyAttr({
		title: "Play next",
		"aria-label": "Play next",
	});
	const { ref: queueRef, placeholder: queueAttrs } = useHolyAttr({
		title: "Add to queue",
		"aria-label": "Add to queue",
	});
	const { ref: moreRef, placeholder: moreAttrs } = useHolyAttr({
		title: "More",
		"aria-label": "More",
	});

	const rowHover = dark ? "hover:bg-[#ffffff0c]" : "hover:bg-[#00000008]";
	const rowActive = dark ? "bg-(--accent)/12 hover:bg-(--accent)/16" : "bg-(--accent)/10 hover:bg-(--accent)/14";
	const actionBtn = `p-1.5 rounded-full cursor-pointer transition-[opacity,background-color] duration-150 ${dark ? "hover:bg-white/14" : "hover:bg-black/10"}`;

	return (
		<div
			role="button"
			tabIndex={0}
			onClick={onRowClick}
			onKeyDown={e => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					onRowClick();
				}
			}}
			onContextMenu={e => {
				e.preventDefault();
				onSongMenu(e);
			}}
			className={`group flex items-center gap-3 px-3.5 py-2.5 cursor-pointer transition-colors duration-150 ${active ? rowActive : rowHover}`}
		>
			{/* Track number / animated equalizer / hover play-pause */}
			<div className="w-7 flex items-center justify-center shrink-0">
				{active ? (
					<>
						<span className="listening-eq group-hover:hidden" data-idle={!playing ? "true" : undefined} aria-hidden="true">
							<span className="bg-(--accent)" />
							<span className="bg-(--accent)" />
							<span className="bg-(--accent)" />
							<span className="bg-(--accent)" />
						</span>
						{playing ? (
							<PauseIcon className="size-4 text-(--accent) hidden group-hover:block" />
						) : (
							<PlayIcon className="size-4 text-(--accent) hidden group-hover:block translate-x-px" />
						)}
					</>
				) : (
					<>
						<span className="text-xs font-medium text-(--text-tertiary) tabular-nums group-hover:hidden">{index + 1}</span>
						<PlayIcon className="size-4 text-(--text-primary) hidden group-hover:block translate-x-px" />
					</>
				)}
			</div>

			{/* Track title + artist credit */}
			<div className="flex flex-col min-w-0 flex-1 gap-0.5">
				<span className={`text-sm font-semibold truncate flex items-center gap-1.5 ${active ? "text-(--accent)" : "text-(--text-primary)"}`}>
					<span className="truncate">{track.title}</span>
					{track.explicit && (
						<span className="shrink-0 text-[9px] px-1 py-0.5 rounded-[3px] bg-(--text-tertiary)/75 text-(--secondary) font-bold leading-none">
							E
						</span>
					)}
				</span>
				<ArtistLinks
					credit={track.artist}
					onOpen={onOpenArtist}
					className="text-xs text-(--text-tertiary) truncate max-w-full"
				/>
			</div>

			{/* Play count */}
			<PlayCount
				title={track.title}
				artist={track.artist}
				className="text-xs font-medium text-(--text-secondary) w-20 text-right shrink-0 hidden @tab-sm/tab:block tabular-nums"
			/>

			{/* Inline Like heart */}
			<button
				ref={likeRef}
				{...likeAttrs}
				type="button"
				aria-pressed={liked}
				onClick={e => {
					e.stopPropagation();
					toggleLike(track);
				}}
				className={`w-7 h-7 flex items-center justify-center rounded-full shrink-0 cursor-pointer transition-[opacity,scale,background-color] duration-150 active:scale-90 ${
					dark ? "hover:bg-white/14" : "hover:bg-black/10"
				} ${liked ? "opacity-100 text-[#ff3b5c]" : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100 text-(--text-secondary)"}`}
			>
				{liked ? <HeartIcon className="size-4" /> : <HeartOutlineIcon className="size-4" />}
			</button>

			{/* Track duration */}
			<span className="text-xs text-(--text-tertiary) w-11 shrink-0 text-right tabular-nums">{formatDuration(track.duration)}</span>

			{/* Hover quick actions + always-visible overflow menu */}
			<div className="flex items-center justify-end gap-0.5 w-7 @lg:w-36 shrink-0">
				<AddToPlaylistButton
					track={track}
					buttonClassName={`opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hidden @lg:flex items-center justify-center ${actionBtn}`}
					iconClassName="size-4 text-(--text-secondary)"
				/>
				<button
					ref={radioRef}
					{...radioAttrs}
					type="button"
					className={`opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hidden @lg:flex items-center justify-center ${actionBtn}`}
					onClick={e => {
						e.stopPropagation();
						void startRadio(track.artist, track.title, trackToFracital(track));
					}}
				>
					<RadioIcon className="size-4 text-(--text-secondary)" />
				</button>
				<button
					ref={nextRef}
					{...nextAttrs}
					type="button"
					className={`opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hidden @lg:flex items-center justify-center ${actionBtn}`}
					onClick={e => {
						e.stopPropagation();
						onPlayNext();
					}}
				>
					<BarsArrowUpIcon className="size-4 text-(--text-secondary)" />
				</button>
				<button
					ref={queueRef}
					{...queueAttrs}
					type="button"
					className={`opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hidden @lg:flex items-center justify-center ${actionBtn}`}
					onClick={e => {
						e.stopPropagation();
						onQueue();
					}}
				>
					<QueueListIcon className="size-4 text-(--text-secondary)" />
				</button>
				<button
					ref={moreRef}
					{...moreAttrs}
					type="button"
					className={`flex items-center justify-center ${actionBtn}`}
					onClick={onSongMenu}
				>
					<EllipsisHorizontalIcon className="size-5 text-(--text-secondary)" />
				</button>
			</div>
		</div>
	);
}

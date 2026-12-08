import { HeartIcon as HeartOutlineIcon } from "@heroicons/react/24/outline";
import { BookmarkIcon, CheckIcon, EllipsisHorizontalIcon, HeartIcon, MagnifyingGlassIcon, MusicalNoteIcon, PlayIcon, RadioIcon, XMarkIcon } from "@heroicons/react/24/solid";
import { type ReactNode, type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArtistLinks } from "../components/ArtistLinks";
import { HolyDynamic, HolyRich } from "../components/common/HolyRich";
import { HolyText } from "../components/common/HolyText";
import { SlidingPillGroup } from "../components/common/SlidingPillGroup";
import { getArtistProfile } from "../libs/artistPanel";
import { useHolyAttr } from "../libs/holy-attr";
import {
	artworkHighRes,
	cleanAlbumTitle,
	formatCount,
	formatDuration,
	getAlbum,
	getArtist,
	type MusicAlbum,
	type MusicArtist,
	type MusicTrack,
	type PlaylistSummary,
	searchTracksBrief,
	splitArtistCredit,
	trackToFracital,
} from "../libs/music-service";
import { isLiked, toggleLike, usePlaylistStore } from "../libs/playlists";
import { startRadio } from "../libs/radio";
import { type SavedArtist, useSavedStore } from "../libs/savedLibrary";

const RECENTS_KEY = "fracital:music-search-recents";
const MAX_RECENTS = 8;

export interface MusicSearchRecent {
	q: string;
	label: string;
	sub?: string;
	artwork?: string;
	kind: "query" | "artist" | "album" | "track";
	id?: string;
	round?: boolean;
}

export function loadMusicSearchRecents(): MusicSearchRecent[] {
	try {
		const raw = localStorage.getItem(RECENTS_KEY);
		if (!raw) return [];
		const parsed = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return parsed
			.filter((x): x is MusicSearchRecent => !!x && typeof x.q === "string" && typeof x.label === "string")
			.slice(0, MAX_RECENTS);
	} catch {
		return [];
	}
}

export function saveMusicSearchRecents(items: MusicSearchRecent[]): void {
	try {
		localStorage.setItem(RECENTS_KEY, JSON.stringify(items.slice(0, MAX_RECENTS)));
	} catch {
		// Storage unavailable.
	}
}

export function pushMusicSearchRecent(entry: MusicSearchRecent): MusicSearchRecent[] {
	const q = entry.q.trim();
	if (!q) return loadMusicSearchRecents();
	const key = `${entry.kind}:${(entry.id || q).toLowerCase()}`;
	const prev = loadMusicSearchRecents().filter(x => `${x.kind}:${(x.id || x.q).toLowerCase()}` !== key && x.q.toLowerCase() !== q.toLowerCase());
	const next = [{ ...entry, q }, ...prev].slice(0, MAX_RECENTS);
	saveMusicSearchRecents(next);
	return next;
}

function matchScore(text: string | undefined, query: string): number {
	if (!text) return 0;
	const a = text.toLowerCase().trim();
	const b = query.toLowerCase().trim();
	if (!a || !b) return 0;
	if (a === b) return 100;
	if (a.startsWith(b)) return 85;
	if (a.includes(b)) return 65;
	const words = b.split(/\s+/).filter(Boolean);
	if (!words.length) return 0;
	const hits = words.filter(w => a.includes(w)).length;
	return hits === words.length ? 55 : hits > 0 ? 25 : 0;
}

export type TopResult =
	| { kind: "artist"; artist: MusicArtist }
	| { kind: "track"; track: MusicTrack }
	| { kind: "album"; album: MusicAlbum };

function pickTopResult(query: string, artists: MusicArtist[], tracks: MusicTrack[], albums: MusicAlbum[]): TopResult | null {
	const q = query.trim();
	if (!q) return null;
	const topArtist = artists[0];
	const topTrack = tracks[0];
	const topAlbum = albums[0];

	const candidates: Array<{ score: number; result: TopResult }> = [];
	if (topArtist) {
		const s = matchScore(topArtist.name, q);
		candidates.push({ score: s + (s >= 85 ? 10 : 4), result: { kind: "artist", artist: topArtist } });
	}
	if (topTrack) {
		const titleScore = matchScore(topTrack.title, q);
		const combinedScore = Math.max(titleScore, matchScore(`${topTrack.title} ${topTrack.artist}`, q) * 0.9);
		candidates.push({ score: combinedScore + (titleScore >= 85 ? 8 : 3), result: { kind: "track", track: topTrack } });
	}
	if (topAlbum) {
		const titleScore = matchScore(cleanAlbumTitle(topAlbum.title), q);
		candidates.push({ score: titleScore + (titleScore >= 85 ? 6 : 1), result: { kind: "album", album: topAlbum } });
	}
	candidates.sort((a, b) => b.score - a.score);
	return candidates[0]?.result ?? null;
}

interface LocalLibraryMatch {
	key: string;
	kind: "Liked Song" | "Playlist" | "Saved Album" | "Followed Artist";
	title: string;
	sub: string;
	artwork?: string;
	round?: boolean;
	track?: MusicTrack;
	album?: MusicAlbum;
	playlist?: PlaylistSummary;
	artist?: SavedArtist;
}

function useLocalLibraryMatches(query: string): LocalLibraryMatch[] {
	const likedSongs = usePlaylistStore(s => s.liked);
	const playlists = usePlaylistStore(s => s.playlists);
	const savedAlbums = useSavedStore(s => s.albums);
	const savedArtists = useSavedStore(s => s.artists);

	return useMemo(() => {
		const q = query.trim();
		if (!q) return [];
		const out: Array<{ score: number; item: LocalLibraryMatch }> = [];

		for (const pl of playlists) {
			const s = matchScore(pl.name, q);
			if (s > 0) {
				out.push({
					score: s + 8,
					item: {
						key: `pl:${pl.id}`,
						kind: "Playlist",
						title: pl.name,
						sub: `${pl.count} ${pl.count === 1 ? "song" : "songs"}`,
						artwork: pl.artwork[0],
						playlist: pl,
					},
				});
			}
		}
		for (const ar of savedArtists) {
			const s = matchScore(ar.name, q);
			if (s > 0) {
				out.push({
					score: s + 6,
					item: {
						key: `ar:${ar.id}`,
						kind: "Followed Artist",
						title: ar.name,
						sub: "Artist",
						artwork: ar.picture,
						round: true,
						artist: ar,
					},
				});
			}
		}
		for (const al of savedAlbums) {
			const s = Math.max(matchScore(cleanAlbumTitle(al.title), q), matchScore(al.artist, q) * 0.8);
			if (s > 0) {
				const year = al.releaseDate ? new Date(al.releaseDate).getFullYear() : null;
				out.push({
					score: s + 4,
					item: {
						key: `al:${al.id}`,
						kind: "Saved Album",
						title: cleanAlbumTitle(al.title),
						sub: [al.artist, year].filter(Boolean).join(" · "),
						artwork: al.artwork,
						album: al,
					},
				});
			}
		}
		for (const tr of likedSongs) {
			const s = Math.max(matchScore(tr.title, q), matchScore(tr.artist, q) * 0.82, matchScore(tr.album, q) * 0.72);
			if (s > 0) {
				out.push({
					score: s,
					item: {
						key: `tr:${tr.id}`,
						kind: "Liked Song",
						title: tr.title,
						sub: tr.artist,
						artwork: tr.artwork,
						track: tr,
					},
				});
			}
		}
		out.sort((a, b) => b.score - a.score);
		return out.map(x => x.item);
	}, [query, likedSongs, playlists, savedAlbums, savedArtists]);
}

const EXPLORE_MOODS = [
	{ name: "Synthwave & Night", query: "The Weeknd", from: "#be123c", to: "#581c87" },
	{ name: "Alt R&B", query: "Frank Ocean", from: "#15803d", to: "#0f766e" },
	{ name: "Electronic", query: "Daft Punk", from: "#b45309", to: "#1e3a8a" },
	{ name: "Hip-Hop", query: "Metro Boomin", from: "#991b1b", to: "#18181b" },
	{ name: "Pop & Hits", query: "SZA", from: "#7c3aed", to: "#db2777" },
	{ name: "Indie & Chill", query: "Tame Impala", from: "#0369a1", to: "#1e293b" },
] as const;

function SearchTrackMenuButton({
	dark,
	onClick,
	className = "",
}: {
	dark: boolean;
	onClick: (e: React.MouseEvent<HTMLButtonElement>) => void;
	className?: string;
}) {
	const { ref, placeholder } = useHolyAttr({ title: "More options", "aria-label": "More options" });
	return (
		<button
			ref={ref}
			{...placeholder}
			type="button"
			aria-haspopup="menu"
			onClick={e => {
				e.stopPropagation();
				onClick(e);
			}}
			className={`p-1.5 rounded-full shrink-0 text-(--text-secondary) hover:text-(--text-primary) cursor-pointer duration-150 ${
				dark ? "hover:bg-[#ffffff1c]" : "hover:bg-[#00000014]"
			} ${className}`}
		>
			<EllipsisHorizontalIcon className="size-4.5 pointer-events-none" />
		</button>
	);
}

// ============================================================
// Instant Typeahead Search Bar (replaces header <input>)
// ============================================================

export interface MusicSearchBarProps {
	searchRef: RefObject<HTMLInputElement | null>;
	value: string;
	dark: boolean;
	overHeroArt: boolean;
	fullBleedShown: boolean;
	recents: MusicSearchRecent[];
	onInput: (value: string) => void;
	onCommit: (query: string) => void;
	onClear: () => void;
	onRemoveRecent: (index: number) => void;
	onClearRecents: () => void;
	onPlayTrack: (track: MusicTrack) => void;
	onSongMenu?: (e: React.MouseEvent, track: MusicTrack, onNavigate?: () => void) => void;
	onOpenArtist: (id: string) => void;
	onOpenArtistByName: (name: string) => void;
	onOpenAlbum: (id: string) => void;
	onOpenPlaylist: (id: string) => void;
}

export function MusicSearchBar({
	searchRef,
	value,
	dark,
	overHeroArt,
	fullBleedShown,
	recents,
	onInput,
	onCommit,
	onClear,
	onRemoveRecent,
	onClearRecents,
	onPlayTrack,
	onSongMenu,
	onOpenArtist,
	onOpenArtistByName,
	onOpenAlbum,
	onOpenPlaylist,
}: MusicSearchBarProps) {
	const wrapRef = useRef<HTMLDivElement>(null);
	const [dropdownOpen, setDropdownOpen] = useState(false);
	const [briefLoading, setBriefLoading] = useState(false);
	const [briefTracks, setBriefTracks] = useState<MusicTrack[]>([]);
	const [briefArtists, setBriefArtists] = useState<MusicArtist[]>([]);
	const briefAbortRef = useRef<AbortController | null>(null);
	const localMatches = useLocalLibraryMatches(value);

	const { ref: inputAttrRef, placeholder: inputAttrs } = useHolyAttr({
		placeholder: "Search songs, artists, albums, or your library…",
		"aria-label": "Search music library",
	});
	const { ref: searchSubmitRef, placeholder: searchSubmitAttrs } = useHolyAttr({
		title: "Search",
		"aria-label": "Search",
	});
	const { ref: clearAttrRef, placeholder: clearAttrs } = useHolyAttr({
		title: "Clear search",
		"aria-label": "Clear search",
	});

	// Fast brief typeahead while the dropdown is open and the user is typing.
	useEffect(() => {
		const q = value.trim();
		if (!dropdownOpen || q.length < 2) {
			briefAbortRef.current?.abort();
			setBriefTracks([]);
			setBriefArtists([]);
			setBriefLoading(false);
			return;
		}
		setBriefLoading(true);
		const timer = window.setTimeout(() => {
			briefAbortRef.current?.abort();
			const ctrl = new AbortController();
			briefAbortRef.current = ctrl;
			searchTracksBrief(q, 5, ctrl.signal)
				.then(res => {
					if (ctrl.signal.aborted) return;
					setBriefTracks(res.tracks || []);
					setBriefArtists(res.artists || []);
				})
				.catch(() => {})
				.finally(() => {
					if (!ctrl.signal.aborted) setBriefLoading(false);
				});
		}, 170);
		return () => {
			window.clearTimeout(timer);
		};
	}, [value, dropdownOpen]);

	// Close dropdown on outside click (keep open when interacting with a portaled track menu or playlist modal).
	useEffect(() => {
		if (!dropdownOpen) return;
		const onDown = (e: PointerEvent) => {
			const path = e.composedPath();
			if (wrapRef.current && path.includes(wrapRef.current)) return;
			if (path.some(n => n instanceof Element && (n.hasAttribute("data-context-menu") || n.getAttribute("role") === "dialog"))) return;
			setDropdownOpen(false);
		};
		document.addEventListener("pointerdown", onDown, true);
		return () => document.removeEventListener("pointerdown", onDown, true);
	}, [dropdownOpen]);

	// `/` shortcut focuses the music search bar when not typing in another field.
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
			const target = e.target as HTMLElement | null;
			if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
			e.preventDefault();
			searchRef.current?.focus();
			setDropdownOpen(true);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [searchRef]);

	const setCombinedRef = (el: HTMLInputElement | null) => {
		(searchRef as { current: HTMLInputElement | null }).current = el;
		if (typeof inputAttrRef === "function") inputAttrRef(el);
		else if (inputAttrRef && "current" in inputAttrRef) (inputAttrRef as { current: HTMLInputElement | null }).current = el;
	};

	const q = value.trim();
	const hasSuggestions = briefArtists.length > 0 || briefTracks.length > 0 || localMatches.length > 0;
	const showDropdown = dropdownOpen;

	// On narrow screens or compact headers (like Now Playing), expand the popover beyond the narrow input
	// up to 380px while staying clamped inside the enclosing tab frame.
	const [popoverBox, setPopoverBox] = useState<{ left: number; width: number } | null>(null);
	useLayoutEffect(() => {
		if (!showDropdown) return;
		const wrap = wrapRef.current;
		if (!wrap) return;
		const frame = wrap.closest<HTMLElement>("[data-tab-frame]");
		const update = () => {
			const wr = wrap.getBoundingClientRect();
			const fr = frame ? frame.getBoundingClientRect() : { left: 0, right: window.innerWidth, width: window.innerWidth };
			const margin = 12;
			const maxW = Math.max(180, fr.width - margin * 2);
			const width = Math.min(maxW, Math.max(wr.width, 360));
			// Prefer right-aligning when the input sits in the right half of the frame, otherwise left-align; clamp inside frame.
			const preferRight = wr.left + wr.width / 2 > fr.left + fr.width / 2;
			const desiredLeft = preferRight ? wr.right - width : wr.left;
			const clampedLeft = Math.max(fr.left + margin, Math.min(desiredLeft, fr.right - margin - width));
			const left = Math.round(clampedLeft - wr.left);
			const roundedW = Math.round(width);
			setPopoverBox(prev => (prev && prev.left === left && prev.width === roundedW ? prev : { left, width: roundedW }));
		};
		update();
		const ro = new ResizeObserver(update);
		ro.observe(wrap);
		if (frame) ro.observe(frame);
		window.addEventListener("resize", update);
		return () => {
			ro.disconnect();
			window.removeEventListener("resize", update);
		};
	}, [showDropdown]);

	return (
		<div ref={wrapRef} className={fullBleedShown ? "relative flex-1 min-w-36 max-w-56" : "relative flex-1 min-w-44 max-w-lg"}>
			<div
				className={`flex items-center gap-2 px-3 py-2 rounded-xl border duration-150 ${
					overHeroArt
						? "bg-white/15 focus-within:bg-white/22 border-white/15 focus-within:border-white/35 backdrop-blur-md"
						: fullBleedShown
							? dark
								? "bg-[#ffffff1f] focus-within:bg-[#ffffff2b] border-[#ffffff16] focus-within:border-(--accent)/60 backdrop-blur-xl"
								: "bg-[#0000000f] focus-within:bg-[#00000018] border-[#00000014] focus-within:border-(--accent)/60 backdrop-blur-xl"
							: dark
								? "bg-[#ffffff12] focus-within:bg-[#ffffff18] border-[#ffffff10] focus-within:border-(--accent)/60"
								: "bg-[#00000008] focus-within:bg-[#00000012] border-[#00000012] focus-within:border-(--accent)/60"
				}`}
			>
				<button
					ref={searchSubmitRef}
					{...searchSubmitAttrs}
					type="button"
					onClick={() => {
						if (value.trim()) {
							setDropdownOpen(false);
							onCommit(value);
						} else {
							searchRef.current?.focus();
							setDropdownOpen(true);
						}
					}}
					className={`p-0.5 -ml-0.5 rounded-md shrink-0 cursor-pointer duration-150 ${
						value.trim() ? "text-(--text-secondary) hover:text-(--text-primary)" : "text-(--text-tertiary) hover:text-(--text-secondary)"
					}`}
				>
					<MagnifyingGlassIcon className="size-4" />
				</button>
				<input
					ref={setCombinedRef}
					{...inputAttrs}
					type="text"
					className="flex-1 min-w-0 bg-transparent outline-none text-sm text-(--text-primary) placeholder:text-(--text-tertiary)"
					value={value}
					onFocus={() => {
						setDropdownOpen(true);
					}}
					onChange={e => {
						onInput(e.target.value);
						setDropdownOpen(true);
					}}
					onKeyDown={e => {
						if (e.key === "Enter") {
							if (!value.trim()) return;
							setDropdownOpen(false);
							onCommit(value);
						} else if (e.key === "Escape") {
							if (dropdownOpen) {
								setDropdownOpen(false);
							} else if (value) {
								onClear();
							} else {
								searchRef.current?.blur();
							}
						}
					}}
				/>
				{!value && (
					<kbd
						aria-hidden="true"
						className={`hidden @tab-sm/tab:inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-mono leading-none ${
							overHeroArt ? "bg-white/15 text-white/80" : dark ? "bg-[#ffffff12] text-(--text-tertiary)" : "bg-[#00000010] text-(--text-tertiary)"
						}`}
					>
						/
					</kbd>
				)}
				{value && (
					<button
						ref={clearAttrRef}
						{...clearAttrs}
						type="button"
						className="p-0.5 rounded-full text-(--text-tertiary) hover:text-(--text-primary) cursor-pointer duration-150"
						onClick={() => {
							onClear();
							setDropdownOpen(true);
							searchRef.current?.focus();
						}}
					>
						<XMarkIcon className="size-4" />
					</button>
				)}
			</div>

			{/* Instant Typeahead / Recent Searches Popover */}
			{showDropdown && (
				<div
					role="listbox"
					style={popoverBox ? { left: popoverBox.left, width: popoverBox.width } : undefined}
					className={`absolute top-full mt-2 z-50 rounded-2xl border shadow-2xl overflow-hidden backdrop-blur-xl ${popoverBox ? "" : "left-0 right-0"} ${
						dark ? "bg-(--secondary)/96 border-[#ffffff18]" : "bg-(--secondary)/98 border-[#00000018]"
					}`}
				>
					{!q ? (
						<div className="p-2.5 flex flex-col gap-2 max-h-[min(26rem,calc(100vh-8rem))] overflow-y-auto">
							{recents.length > 0 && (
								<div className="flex flex-col gap-0.5">
									<div className="flex items-center justify-between px-2.5 py-1 text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary)">
										<HolyText text="Recent Searches" />
										<button
											type="button"
											onClick={e => {
												e.stopPropagation();
												onClearRecents();
											}}
											className="normal-case font-semibold text-(--text-secondary) hover:text-(--text-primary) cursor-pointer"
										>
											<HolyText text="Clear" />
										</button>
									</div>
									{recents.slice(0, 5).map((r, idx) => (
										<div
											key={`${r.kind}-${r.id || r.q}-${idx}`}
											onClick={() => {
												setDropdownOpen(false);
												if (r.kind === "artist" && r.id) onOpenArtist(r.id);
												else if (r.kind === "album" && r.id) onOpenAlbum(r.id);
												else onCommit(r.q);
											}}
											className={`group flex items-center gap-2.5 px-2.5 py-1.5 rounded-xl cursor-pointer duration-150 ${
												dark ? "hover:bg-[#ffffff10]" : "hover:bg-[#0000000a]"
											}`}
										>
											{r.artwork ? (
												<img src={r.artwork} alt="" className={`size-8 object-cover shrink-0 bg-(--tertiary) ${r.round ? "rounded-full" : "rounded-lg"}`} />
											) : (
												<div className={`size-8 flex items-center justify-center shrink-0 ${r.round ? "rounded-full" : "rounded-lg"} ${dark ? "bg-[#ffffff10]" : "bg-[#0000000c]"}`}>
													<MagnifyingGlassIcon className="size-3.5 text-(--text-tertiary)" />
												</div>
											)}
											<div className="flex-1 min-w-0">
												<div className="text-sm font-medium text-(--text-primary) truncate">{r.label}</div>
												{r.sub && <div className="text-[11px] text-(--text-tertiary) truncate">{r.sub}</div>}
											</div>
											<button
												type="button"
												onClick={e => {
													e.stopPropagation();
													onRemoveRecent(idx);
												}}
												className="p-1 rounded-full text-(--text-tertiary) opacity-0 group-hover:opacity-100 hover:text-(--text-primary) cursor-pointer duration-150"
											>
												<XMarkIcon className="size-3.5" />
											</button>
										</div>
									))}
								</div>
							)}
							<div className={`flex flex-col gap-1.5 px-2 pb-0.5 ${recents.length > 0 ? `pt-2 border-t ${dark ? "border-[#ffffff12]" : "border-[#00000010]"}` : "pt-0.5"}`}>
								<HolyText as="div" text="Explore Moods" className="px-0.5 text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary)" />
								<div className="flex flex-wrap gap-1.5">
									{EXPLORE_MOODS.map(mood => (
										<button
											key={mood.name}
											type="button"
											onClick={() => {
												setDropdownOpen(false);
												onCommit(mood.query);
											}}
											className={`px-2.5 py-1 rounded-full text-xs font-semibold cursor-pointer duration-150 ${
												dark ? "bg-[#ffffff10] hover:bg-[#ffffff1e] text-(--text-primary)" : "bg-[#0000000a] hover:bg-[#00000016] text-(--text-primary)"
											}`}
										>
											<HolyText text={mood.name} />
										</button>
									))}
								</div>
							</div>
						</div>
					) : (
						<div className="p-2.5 flex flex-col gap-0.5 max-h-[380px] overflow-y-auto">
							{localMatches.length > 0 && (
								<>
									<div className="px-2.5 py-1 text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary)">
										<HolyText text="In Your Library" />
									</div>
									{localMatches.slice(0, 3).map(m => {
										const openLocal = () => {
											setDropdownOpen(false);
											if (m.track) onPlayTrack(m.track);
											else if (m.album) onOpenAlbum(m.album.id);
											else if (m.playlist) onOpenPlaylist(m.playlist.id);
											else if (m.artist) onOpenArtist(m.artist.id);
										};
										return (
											<div
												key={m.key}
												role="option"
												tabIndex={0}
												onClick={openLocal}
												onKeyDown={e => {
													if (e.key === "Enter" || e.key === " ") {
														e.preventDefault();
														openLocal();
													}
												}}
												onContextMenu={
													m.track && onSongMenu
														? e => {
																e.preventDefault();
																onSongMenu(e, m.track!, () => setDropdownOpen(false));
															}
														: undefined
												}
												className={`group w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-xl text-left cursor-pointer duration-150 ${
													dark ? "hover:bg-[#ffffff10]" : "hover:bg-[#0000000a]"
												}`}
											>
												<div className="relative size-8 shrink-0">
													{m.artwork ? (
														<img src={m.artwork} alt="" className={`size-8 object-cover bg-(--tertiary) ${m.round ? "rounded-full" : "rounded-lg"}`} />
													) : (
														<div className={`size-8 flex items-center justify-center bg-(--tertiary) ${m.round ? "rounded-full" : "rounded-lg"}`}>
															<MusicalNoteIcon className="size-4 text-(--text-tertiary)" />
														</div>
													)}
													{m.track && (
														<div className="pointer-events-none absolute inset-0 rounded-lg bg-black/50 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity duration-150">
															<PlayIcon className="size-3.5 text-white translate-x-px" />
														</div>
													)}
												</div>
												<div className="flex-1 min-w-0">
													<div className="text-sm font-semibold text-(--text-primary) truncate">{m.title}</div>
													<div className="text-[11px] text-(--text-tertiary) truncate">{m.sub}</div>
												</div>
												<span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-(--accent)/18 text-(--accent) shrink-0">
													<HolyText text={m.kind} />
												</span>
												{m.track && onSongMenu && (
													<SearchTrackMenuButton
														dark={dark}
														className="opacity-70 group-hover:opacity-100"
														onClick={e => onSongMenu(e, m.track!, () => setDropdownOpen(false))}
													/>
												)}
											</div>
										);
									})}
								</>
							)}

							{(briefArtists.length > 0 || briefTracks.length > 0) && (
								<>
									<div className="px-2.5 py-1 text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary)">
										<HolyText text="Instant Suggestions" />
									</div>
									{briefArtists.slice(0, 2).map(a => (
										<button
											key={`ba-${a.id || a.name}`}
											type="button"
											onClick={() => {
												setDropdownOpen(false);
												if (a.id) onOpenArtist(a.id);
												else onOpenArtistByName(a.name);
											}}
											className={`w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-xl text-left cursor-pointer duration-150 ${
												dark ? "hover:bg-[#ffffff10]" : "hover:bg-[#0000000a]"
											}`}
										>
											{a.picture ? (
												<img src={a.picture} alt="" className="size-8 rounded-full object-cover shrink-0 bg-(--tertiary)" />
											) : (
												<div className={`size-8 rounded-full flex items-center justify-center shrink-0 font-bold text-xs ${dark ? "bg-[#ffffff14] text-(--text-secondary)" : "bg-[#00000010] text-(--text-secondary)"}`}>
													{a.name.charAt(0).toUpperCase()}
												</div>
											)}
											<div className="flex-1 min-w-0">
												<div className="text-sm font-semibold text-(--text-primary) truncate">{a.name}</div>
											</div>
											<span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold shrink-0 ${dark ? "bg-[#ffffff12] text-(--text-secondary)" : "bg-[#0000000d] text-(--text-secondary)"}`}>
												<HolyText text="Artist" />
											</span>
										</button>
									))}
									{briefTracks.slice(0, 5).map(t => (
										<div
											key={`bt-${t.id}`}
											role="option"
											tabIndex={0}
											onClick={() => {
												setDropdownOpen(false);
												onPlayTrack(t);
											}}
											onKeyDown={e => {
												if (e.key === "Enter" || e.key === " ") {
													e.preventDefault();
													setDropdownOpen(false);
													onPlayTrack(t);
												}
											}}
											onContextMenu={
												onSongMenu
													? e => {
															e.preventDefault();
															onSongMenu(e, t, () => setDropdownOpen(false));
														}
													: undefined
											}
											className={`group w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-xl text-left cursor-pointer duration-150 ${
												dark ? "hover:bg-[#ffffff10]" : "hover:bg-[#0000000a]"
											}`}
										>
											<div className="relative size-8 shrink-0">
												{t.artwork ? (
													<img src={t.artwork} alt="" className="size-8 rounded-lg object-cover bg-(--tertiary)" />
												) : (
													<div className="size-8 rounded-lg bg-(--tertiary) flex items-center justify-center">
														<MusicalNoteIcon className="size-4 text-(--text-tertiary)" />
													</div>
												)}
												<div className="pointer-events-none absolute inset-0 rounded-lg bg-black/50 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity duration-150">
													<PlayIcon className="size-3.5 text-white translate-x-px" />
												</div>
											</div>
											<div className="flex-1 min-w-0">
												<div className="text-sm font-semibold text-(--text-primary) truncate">{t.title}</div>
												<div className="text-[11px] text-(--text-tertiary) truncate">
													{t.artist}
													{t.duration ? ` · ${formatDuration(t.duration)}` : ""}
												</div>
											</div>
											<span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold shrink-0 ${dark ? "bg-[#ffffff12] text-(--text-secondary)" : "bg-[#0000000d] text-(--text-secondary)"}`}>
												<HolyText text="Song" />
											</span>
											{onSongMenu && (
												<SearchTrackMenuButton
													dark={dark}
													className="opacity-70 group-hover:opacity-100"
													onClick={e => onSongMenu(e, t, () => setDropdownOpen(false))}
												/>
											)}
										</div>
									))}
								</>
							)}

							{briefLoading && !hasSuggestions && (
								<div className="px-3 py-3 text-xs text-(--text-tertiary) text-center">
									<HolyText text="Searching catalog…" />
								</div>
							)}

							<button
								type="button"
								onClick={() => {
									setDropdownOpen(false);
									onCommit(value);
								}}
								className="w-full mt-1 px-3 py-2 rounded-xl text-xs font-bold flex items-center justify-between bg-(--accent)/16 hover:bg-(--accent)/24 text-(--accent) cursor-pointer duration-150"
							>
								<HolyRich as="span" className="truncate">
									See all results for "<HolyDynamic>{q}</HolyDynamic>"
								</HolyRich>
								<span className="shrink-0 font-mono text-[11px] opacity-80">↵</span>
							</button>
						</div>
					)}
				</div>
			)}
		</div>
	);
}

// ============================================================
// Banner-Backed Artist Card (Artists shelf & Artists tab)
// ============================================================

function SearchArtistCard({
	artist,
	dark,
	onOpen,
	onPlayArtist,
}: {
	artist: MusicArtist;
	dark: boolean;
	onOpen: (artist: MusicArtist) => void;
	onPlayArtist: (artist: MusicArtist) => void;
}) {
	const [customBanner, setCustomBanner] = useState<string | null>(null);

	useEffect(() => {
		let alive = true;
		getArtistProfile(artist.id)
			.then(p => {
				if (alive && p?.banner) setCustomBanner(p.banner);
			})
			.catch(() => {});
		return () => {
			alive = false;
		};
	}, [artist.id]);

	const bannerSrc = customBanner || artist.banner || artist.picture;
	const { ref: playBtnRef, placeholder: playBtnAttrs } = useHolyAttr({
		title: `Play ${artist.name}`,
		"aria-label": `Play ${artist.name}`,
	});

	return (
		<div
			role="button"
			tabIndex={0}
			onClick={() => onOpen(artist)}
			onKeyDown={e => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					onOpen(artist);
				}
			}}
			className={`group relative overflow-hidden rounded-2xl aspect-[16/10] cursor-pointer border duration-200 ${
				dark ? "bg-(--secondary) border-[#ffffff14] hover:border-[#ffffff28]" : "bg-(--secondary) border-[#00000014] hover:border-[#00000028]"
			}`}
		>
			{bannerSrc ? (
				<img
					src={bannerSrc}
					alt={artist.name}
					loading="lazy"
					className="absolute inset-0 size-full object-cover object-[center_22%] transition-transform duration-300 ease-out group-hover:scale-105"
				/>
			) : (
				<div
					className="absolute inset-0 flex items-center justify-center text-4xl font-extrabold text-white/30"
					style={{ background: "linear-gradient(135deg, color-mix(in srgb, var(--accent) 45%, #111), #16161c)" }}
				>
					{artist.name.charAt(0).toUpperCase()}
				</div>
			)}

			{/* Atmospheric bottom gradient scrim so artist name is always legible over the banner */}
			<div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/85 via-black/30 to-black/10" />

			<div className="relative z-10 h-full flex flex-col justify-between p-3">
				<div className="flex items-start justify-between">
					<span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-black/45 text-white/90 backdrop-blur-sm">
						<HolyText text="Artist" />
					</span>
				</div>

				<div className="flex items-end justify-between gap-2 min-w-0">
					<div className="min-w-0">
						<div className="text-sm font-bold text-white truncate drop-shadow-xs">{artist.name}</div>
						{artist.fans ? (
							<div className="text-[11px] text-white/75 truncate">
								<HolyRich as="span">
									<HolyDynamic>{formatCount(artist.fans)}</HolyDynamic> fans
								</HolyRich>
							</div>
						) : null}
					</div>
					<button
						ref={playBtnRef}
						{...playBtnAttrs}
						type="button"
						onClick={e => {
							e.stopPropagation();
							onPlayArtist(artist);
						}}
						className="size-9 shrink-0 rounded-full bg-(--accent) text-white shadow-xl flex items-center justify-center opacity-0 translate-y-2 scale-90 pointer-events-none group-hover:opacity-100 group-hover:translate-y-0 group-hover:scale-100 group-hover:pointer-events-auto focus-visible:opacity-100 focus-visible:translate-y-0 focus-visible:scale-100 focus-visible:pointer-events-auto transition-[opacity,translate,scale,filter] duration-220 ease-[cubic-bezier(0.22,1,0.36,1)] hover:brightness-110 active:scale-95 cursor-pointer"
					>
						<PlayIcon className="size-4 translate-x-px" />
					</button>
				</div>
			</div>
		</div>
	);
}

// ============================================================
// Album Card with Hover Play & Saved Badge
// ============================================================

export function SearchAlbumCard({
	album,
	saved,
	dark,
	className = "",
	onOpenAlbum,
	onOpenArtist,
	onOpenArtistByName,
	onPlayAlbum,
}: {
	album: MusicAlbum;
	saved: boolean;
	dark: boolean;
	className?: string;
	onOpenAlbum: (album: MusicAlbum) => void;
	onOpenArtist: (id: string) => void;
	onOpenArtistByName: (name: string) => void;
	onPlayAlbum: (album: MusicAlbum) => void;
}) {
	const year = album.releaseDate ? new Date(album.releaseDate).getFullYear() : null;
	const kind = album.type === "single" ? "Single" : album.type === "ep" ? "EP" : "Album";
	const { ref: playBtnRef, placeholder: playBtnAttrs } = useHolyAttr({
		title: `Play ${cleanAlbumTitle(album.title)}`,
		"aria-label": `Play ${cleanAlbumTitle(album.title)}`,
	});

	return (
		<div
			role="button"
			tabIndex={0}
			onClick={() => onOpenAlbum(album)}
			onKeyDown={e => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					onOpenAlbum(album);
				}
			}}
			className={`group flex flex-col gap-2 p-2.5 rounded-2xl border cursor-pointer duration-150 ${
				dark ? "bg-[#ffffff07] border-[#ffffff10] hover:bg-[#ffffff11] hover:border-[#ffffff20]" : "bg-[#00000005] border-[#00000010] hover:bg-[#0000000c] hover:border-[#00000020]"
			} ${className}`}
		>
			<div className="relative w-full aspect-square rounded-xl overflow-hidden bg-(--tertiary) shadow-sm">
				{album.artwork ? (
					<img src={artworkHighRes(album.artwork)} alt="" loading="lazy" className="size-full object-cover transition-transform duration-300 ease-out group-hover:scale-105" />
				) : (
					<div className="size-full flex items-center justify-center text-(--text-tertiary)">
						<MusicalNoteIcon className="size-8 opacity-40" />
					</div>
				)}
				{saved && (
					<span className="absolute left-2 top-2 px-2 py-0.5 rounded-full text-[10px] font-bold bg-black/65 text-white backdrop-blur-sm">
						<HolyText text="Saved" />
					</span>
				)}
				<button
					ref={playBtnRef}
					{...playBtnAttrs}
					type="button"
					onClick={e => {
						e.stopPropagation();
						onPlayAlbum(album);
					}}
					className="absolute right-2 bottom-2 size-9 rounded-full bg-(--accent) text-white shadow-xl flex items-center justify-center opacity-0 translate-y-2 scale-90 pointer-events-none group-hover:opacity-100 group-hover:translate-y-0 group-hover:scale-100 group-hover:pointer-events-auto focus-visible:opacity-100 focus-visible:translate-y-0 focus-visible:scale-100 focus-visible:pointer-events-auto transition-[opacity,translate,scale,filter] duration-220 ease-[cubic-bezier(0.22,1,0.36,1)] hover:brightness-110 active:scale-95 cursor-pointer"
				>
					<PlayIcon className="size-4 translate-x-px" />
				</button>
			</div>
			<div className="flex flex-col min-w-0 px-0.5">
				<span title={cleanAlbumTitle(album.title)} className="text-sm font-semibold text-(--text-primary) truncate">
					{cleanAlbumTitle(album.title)}
				</span>
				<span className="text-xs text-(--text-tertiary) truncate">
					{year ? `${year} · ` : ""}
					<HolyText as="span" text={kind} />
					{" · "}
					<ArtistLinks
						credit={album.artist}
						onOpen={(name, i, count) => (i === 0 && count === 1 && album.artistId ? onOpenArtist(album.artistId) : onOpenArtistByName(name))}
						className="inline"
					/>
				</span>
			</div>
		</div>
	);
}

// ============================================================
// Top Result Hero Card (Artist Banner / Song / Album)
// ============================================================

function TopResultCard({
	top,
	dark,
	savedAlbums,
	onPlayTrack,
	onPlayArtist,
	onPlayAlbum,
	onOpenArtist,
	onOpenAlbum,
	onToggleSaveAlbum,
	onSongMenu,
}: {
	top: TopResult;
	dark: boolean;
	savedAlbums: MusicAlbum[];
	onPlayTrack: (track: MusicTrack) => void;
	onPlayArtist: (artist: MusicArtist) => void;
	onPlayAlbum: (album: MusicAlbum) => void;
	onOpenArtist: (artist: MusicArtist) => void;
	onOpenAlbum: (album: MusicAlbum) => void;
	onToggleSaveAlbum: (album: MusicAlbum) => void;
	onSongMenu?: (e: React.MouseEvent, track: MusicTrack) => void;
}) {
	const [customBanner, setCustomBanner] = useState<string | null>(null);
	const playlistState = usePlaylistStore();

	const topArtistId = top.kind === "artist" ? top.artist.id : null;
	useEffect(() => {
		if (!topArtistId) {
			setCustomBanner(null);
			return;
		}
		let alive = true;
		setCustomBanner(null);
		getArtistProfile(topArtistId)
			.then(p => {
				if (alive && p?.banner) setCustomBanner(p.banner);
			})
			.catch(() => {});
		return () => {
			alive = false;
		};
	}, [topArtistId]);

	if (top.kind === "artist") {
		const { artist } = top;
		const banner = customBanner || artist.banner || artist.picture;
		return (
			<div
				role="button"
				tabIndex={0}
				onClick={() => onOpenArtist(artist)}
				onKeyDown={e => {
					if (e.key === "Enter" || e.key === " ") {
						e.preventDefault();
						onOpenArtist(artist);
					}
				}}
				className={`group relative rounded-2xl overflow-hidden border min-h-[252px] flex flex-col justify-between p-5 cursor-pointer duration-200 ${
					dark ? "bg-(--secondary) border-[#ffffff16] hover:border-[#ffffff2c]" : "bg-(--secondary) border-[#00000016] hover:border-[#0000002c]"
				}`}
			>
				{/* Full-bleed artist banner image */}
				{banner ? (
					<img
						src={banner}
						alt=""
						className="pointer-events-none absolute inset-0 size-full object-cover object-[center_22%] transition-transform duration-500 ease-out group-hover:scale-105"
					/>
				) : (
					<div
						className="pointer-events-none absolute inset-0"
						style={{ background: "linear-gradient(135deg, color-mix(in srgb, var(--accent) 45%, #111), #121218)" }}
					/>
				)}
				<div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/90 via-black/50 to-black/20" />

				<div className="relative z-10 flex items-start justify-between gap-3">
					{artist.picture ? (
						<img src={artist.picture} alt={artist.name} className="size-16 rounded-full object-cover ring-2 ring-white/25 shadow-xl bg-(--tertiary)" />
					) : (
						<div className="size-16 rounded-full bg-white/15 backdrop-blur-md flex items-center justify-center text-2xl font-extrabold text-white ring-2 ring-white/20">
							{artist.name.charAt(0).toUpperCase()}
						</div>
					)}
					<span className="px-2.5 py-1 rounded-full text-[11px] font-bold uppercase tracking-wider bg-black/50 text-white backdrop-blur-md border border-white/15">
						<HolyText text="Artist" />
					</span>
				</div>

				<div className="relative z-10 flex flex-col gap-3.5 mt-6">
					<div className="min-w-0">
						<h3 className="text-2xl font-extrabold text-white tracking-tight truncate drop-shadow-xs">{artist.name}</h3>
						{artist.fans ? (
							<div className="text-xs text-white/80 mt-0.5">
								<HolyRich as="span">
									<HolyDynamic>{formatCount(artist.fans)}</HolyDynamic> fans
								</HolyRich>
							</div>
						) : null}
					</div>
					<div className="flex flex-wrap items-center gap-2">
						<button
							type="button"
							onClick={e => {
								e.stopPropagation();
								onPlayArtist(artist);
							}}
							className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-xs font-bold bg-(--accent) text-white shadow-lg hover:brightness-110 active:scale-95 cursor-pointer duration-150"
						>
							<PlayIcon className="size-4" />
							<HolyText text="Play" />
						</button>
						<button
							type="button"
							onClick={e => {
								e.stopPropagation();
								void startRadio(artist.name);
							}}
							className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full text-xs font-semibold bg-white/16 hover:bg-white/25 text-white backdrop-blur-md cursor-pointer duration-150"
						>
							<RadioIcon className="size-3.5" />
							<HolyText text="Start Radio" />
						</button>
						<span className="ml-auto text-xs font-semibold text-white/80 group-hover:text-white group-hover:underline">
							<HolyText text="View artist →" />
						</span>
					</div>
				</div>
			</div>
		);
	}

	if (top.kind === "track") {
		const { track } = top;
		const liked = isLiked(playlistState, track.title, track.artist);
		return (
			<div
				role="button"
				tabIndex={0}
				onClick={() => onPlayTrack(track)}
				onKeyDown={e => {
					if (e.key === "Enter" || e.key === " ") {
						e.preventDefault();
						onPlayTrack(track);
					}
				}}
				onContextMenu={
					onSongMenu
						? e => {
								e.preventDefault();
								onSongMenu(e, track);
							}
						: undefined
				}
				className={`group relative rounded-2xl overflow-hidden border min-h-[252px] flex flex-col justify-between p-5 cursor-pointer duration-200 ${
					dark ? "bg-[#ffffff08] border-[#ffffff14] hover:bg-[#ffffff0e] hover:border-[#ffffff24]" : "bg-[#00000005] border-[#00000012] hover:bg-[#0000000b] hover:border-[#00000022]"
				}`}
			>
				{track.artwork && (
					<img
						src={artworkHighRes(track.artwork)}
						alt=""
						aria-hidden="true"
						className="pointer-events-none absolute -top-10 -right-10 size-64 rounded-full object-cover blur-3xl opacity-25 transition-opacity duration-300 group-hover:opacity-35"
					/>
				)}
				<div className="relative z-10 flex items-start justify-between gap-3">
					{track.artwork ? (
						<img src={artworkHighRes(track.artwork)} alt="" className="size-24 rounded-xl object-cover shadow-xl bg-(--tertiary)" />
					) : (
						<div className="size-24 rounded-xl bg-(--tertiary) flex items-center justify-center">
							<MusicalNoteIcon className="size-9 text-(--text-tertiary)" />
						</div>
					)}
					<span className="px-2.5 py-1 rounded-full text-[11px] font-bold uppercase tracking-wider bg-(--accent)/18 text-(--accent)">
						<HolyText text="Song" />
					</span>
				</div>

				<div className="relative z-10 flex flex-col gap-3.5 mt-4">
					<div className="min-w-0">
						<div className="flex items-center gap-2 min-w-0">
							<h3 className="text-2xl font-extrabold text-(--text-primary) tracking-tight truncate">{track.title}</h3>
							{track.explicit && (
								<span className="px-1.5 py-0.5 rounded text-[10px] font-bold leading-none bg-(--text-tertiary)/25 text-(--text-secondary) shrink-0">E</span>
							)}
						</div>
						<div className="text-xs text-(--text-secondary) truncate mt-0.5">
							{track.artist}
							{track.album ? ` · ${track.album}` : ""}
							{track.duration ? ` · ${formatDuration(track.duration)}` : ""}
						</div>
					</div>
					<div className="flex flex-wrap items-center gap-2">
						<button
							type="button"
							onClick={e => {
								e.stopPropagation();
								onPlayTrack(track);
							}}
							className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-xs font-bold bg-(--accent) text-white shadow-lg hover:brightness-110 active:scale-95 cursor-pointer duration-150"
						>
							<PlayIcon className="size-4" />
							<HolyText text="Play" />
						</button>
						<button
							type="button"
							onClick={e => {
								e.stopPropagation();
								void startRadio(track.artist, track.title, trackToFracital(track));
							}}
							className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full text-xs font-semibold cursor-pointer duration-150 ${
								dark ? "bg-[#ffffff14] hover:bg-[#ffffff22] text-(--text-primary)" : "bg-[#00000010] hover:bg-[#0000001a] text-(--text-primary)"
							}`}
						>
							<RadioIcon className="size-3.5" />
							<HolyText text="Start Radio" />
						</button>
						<button
							type="button"
							onClick={e => {
								e.stopPropagation();
								void toggleLike(track);
							}}
							className={`p-2 rounded-full cursor-pointer duration-150 ${
								liked
									? "bg-(--accent)/18 text-(--accent)"
									: dark
										? "bg-[#ffffff12] hover:bg-[#ffffff20] text-(--text-secondary)"
										: "bg-[#0000000e] hover:bg-[#00000018] text-(--text-secondary)"
							}`}
						>
							{liked ? <HeartIcon className="size-4" /> : <HeartOutlineIcon className="size-4" />}
						</button>
						{onSongMenu && (
							<SearchTrackMenuButton
								dark={dark}
								className={dark ? "bg-[#ffffff12] hover:bg-[#ffffff20]" : "bg-[#0000000e] hover:bg-[#00000018]"}
								onClick={e => onSongMenu(e, track)}
							/>
						)}
					</div>
				</div>
			</div>
		);
	}

	// Album top result
	const { album } = top;
	const kind = album.type === "single" ? "Single" : album.type === "ep" ? "EP" : "Album";
	const year = album.releaseDate ? new Date(album.releaseDate).getFullYear() : null;
	const saved = savedAlbums.some(a => a.id === album.id);
	return (
		<div
			role="button"
			tabIndex={0}
			onClick={() => onOpenAlbum(album)}
			onKeyDown={e => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					onOpenAlbum(album);
				}
			}}
			className={`group relative rounded-2xl overflow-hidden border min-h-[252px] flex flex-col justify-between p-5 cursor-pointer duration-200 ${
				dark ? "bg-[#ffffff08] border-[#ffffff14] hover:bg-[#ffffff0e] hover:border-[#ffffff24]" : "bg-[#00000005] border-[#00000012] hover:bg-[#0000000b] hover:border-[#00000022]"
			}`}
		>
			{album.artwork && (
				<img
					src={artworkHighRes(album.artwork)}
					alt=""
					aria-hidden="true"
					className="pointer-events-none absolute -top-10 -right-10 size-64 rounded-full object-cover blur-3xl opacity-25 transition-opacity duration-300 group-hover:opacity-35"
				/>
			)}
			<div className="relative z-10 flex items-start justify-between gap-3">
				{album.artwork ? (
					<img src={artworkHighRes(album.artwork)} alt="" className="size-24 rounded-xl object-cover shadow-xl bg-(--tertiary)" />
				) : (
					<div className="size-24 rounded-xl bg-(--tertiary) flex items-center justify-center">
						<MusicalNoteIcon className="size-9 text-(--text-tertiary)" />
					</div>
				)}
				<span className="px-2.5 py-1 rounded-full text-[11px] font-bold uppercase tracking-wider bg-(--accent)/18 text-(--accent)">
					<HolyText text={kind} />
				</span>
			</div>

			<div className="relative z-10 flex flex-col gap-3.5 mt-4">
				<div className="min-w-0">
					<h3 className="text-2xl font-extrabold text-(--text-primary) tracking-tight truncate">{cleanAlbumTitle(album.title)}</h3>
					<div className="text-xs text-(--text-secondary) truncate mt-0.5">
						{[album.artist, year, album.trackCount ? `${album.trackCount} songs` : null].filter(Boolean).join(" · ")}
					</div>
				</div>
				<div className="flex flex-wrap items-center gap-2">
					<button
						type="button"
						onClick={e => {
							e.stopPropagation();
							onPlayAlbum(album);
						}}
						className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-xs font-bold bg-(--accent) text-white shadow-lg hover:brightness-110 active:scale-95 cursor-pointer duration-150"
					>
						<PlayIcon className="size-4" />
						<HolyText text="Play" />
					</button>
					<button
						type="button"
						onClick={e => {
							e.stopPropagation();
							onToggleSaveAlbum(album);
						}}
						className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full text-xs font-semibold cursor-pointer duration-150 ${
							saved
								? "bg-(--accent)/18 text-(--accent)"
								: dark
									? "bg-[#ffffff14] hover:bg-[#ffffff22] text-(--text-primary)"
									: "bg-[#00000010] hover:bg-[#0000001a] text-(--text-primary)"
						}`}
					>
						{saved ? <CheckIcon className="size-3.5" /> : <BookmarkIcon className="size-3.5" />}
						<HolyText text={saved ? "Saved" : "Save"} />
					</button>
					<span className="ml-auto text-xs font-semibold text-(--text-secondary) group-hover:text-(--text-primary) group-hover:underline">
						<HolyText text="View album →" />
					</span>
				</div>
			</div>
		</div>
	);
}

// ============================================================
// Main Music Search View
// ============================================================

type SearchTab = "all" | "songs" | "artists" | "albums" | "library";
type AlbumSubFilter = "all" | "albums" | "singles";

export interface MusicSearchViewProps {
	query: string;
	loading: boolean;
	error: string | null;
	tracks: MusicTrack[];
	albums: MusicAlbum[];
	artists: MusicArtist[];
	dark: boolean;
	recents: MusicSearchRecent[];
	savedAlbums: MusicAlbum[];
	renderTrackRow: (track: MusicTrack, index: number, list?: MusicTrack[], compact?: boolean) => ReactNode;
	onRunQuery: (q: string) => void;
	onRemoveRecent: (index: number) => void;
	onClearRecents: () => void;
	onPlayTrack: (track: MusicTrack) => void;
	onPlayAll: (list: MusicTrack[]) => void;
	onOpenArtist: (id: string) => void;
	onOpenArtistByName: (name: string) => void;
	onOpenAlbum: (id: string) => void;
	onOpenPlaylist: (id: string) => void;
	onToggleSaveAlbum: (album: MusicAlbum) => void;
	onRecordRecent: (entry: MusicSearchRecent) => void;
	onSongMenu?: (e: React.MouseEvent, track: MusicTrack) => void;
}

export function MusicSearchView({
	query,
	loading,
	error,
	tracks,
	albums,
	artists,
	dark,
	recents,
	savedAlbums,
	renderTrackRow,
	onRunQuery,
	onRemoveRecent,
	onClearRecents,
	onPlayTrack,
	onPlayAll,
	onOpenArtist,
	onOpenArtistByName,
	onOpenAlbum,
	onOpenPlaylist,
	onToggleSaveAlbum,
	onRecordRecent,
	onSongMenu,
}: MusicSearchViewProps) {
	const [tab, setTab] = useState<SearchTab>("all");
	const [albumFilter, setAlbumFilter] = useState<AlbumSubFilter>("all");
	const localMatches = useLocalLibraryMatches(query);
	const playlists = usePlaylistStore(s => s.playlists);

	// Reset active category tab whenever the user runs a brand-new query.
	useEffect(() => {
		setTab("all");
		setAlbumFilter("all");
	}, [query]);

	// Deduplicate artists by normalized name so iTunes regional/Unicode duplicates never render twice.
	const uniqueArtists = useMemo(() => {
		const seen = new Set<string>();
		return artists.filter(a => {
			const k = a.name
				.normalize("NFKC")
				.toLowerCase()
				.replace(/[^\p{L}\p{N}]+/gu, "");
			if (!k || seen.has(k)) return false;
			seen.add(k);
			return true;
		});
	}, [artists]);

	const topResult = useMemo(() => pickTopResult(query, uniqueArtists, tracks, albums), [query, uniqueArtists, tracks, albums]);

	const handleOpenArtist = (artist: MusicArtist) => {
		onRecordRecent({ q: artist.name, label: artist.name, sub: "Artist", artwork: artist.banner || artist.picture, kind: "artist", id: artist.id, round: true });
		onOpenArtist(artist.id);
	};

	const handleOpenAlbum = (album: MusicAlbum) => {
		const year = album.releaseDate ? new Date(album.releaseDate).getFullYear() : null;
		onRecordRecent({
			q: cleanAlbumTitle(album.title),
			label: cleanAlbumTitle(album.title),
			sub: [album.artist, year].filter(Boolean).join(" · "),
			artwork: album.artwork,
			kind: "album",
			id: album.id,
		});
		onOpenAlbum(album.id);
	};

	const handlePlayArtist = (artist: MusicArtist) => {
		onRecordRecent({ q: artist.name, label: artist.name, sub: "Artist", artwork: artist.banner || artist.picture, kind: "artist", id: artist.id, round: true });
		// Prefer immediate matching tracks from this search, otherwise fetch artist's top tracks.
		const matching = tracks.filter(t => splitArtistCredit(t.artist).some(n => n.toLowerCase() === artist.name.toLowerCase()));
		if (matching.length > 0) {
			onPlayAll(matching);
			return;
		}
		void getArtist(artist.id)
			.then(detail => {
				if (detail.tracks?.length) onPlayAll(detail.tracks);
				else onOpenArtist(artist.id);
			})
			.catch(() => onOpenArtist(artist.id));
	};

	const handlePlayAlbum = (album: MusicAlbum) => {
		onRecordRecent({ q: cleanAlbumTitle(album.title), label: cleanAlbumTitle(album.title), sub: album.artist, artwork: album.artwork, kind: "album", id: album.id });
		void getAlbum(album.id)
			.then(detail => {
				if (detail.tracks?.length) onPlayAll(detail.tracks);
				else onOpenAlbum(album.id);
			})
			.catch(() => onOpenAlbum(album.id));
	};

	const q = query.trim();

	// Empty / Pre-Search Discovery State
	if (!q) {
		return (
			<div className="flex flex-col gap-7 pt-2">
				{recents.length > 0 && (
					<div className="flex flex-col gap-3">
						<div className="flex items-center justify-between px-0.5">
							<HolyText as="h2" text="Recent Searches" className="text-base font-extrabold tracking-tight" />
							<button
								type="button"
								onClick={onClearRecents}
								className="text-xs font-semibold text-(--text-secondary) hover:text-(--text-primary) hover:underline cursor-pointer"
							>
								<HolyText text="Clear history" />
							</button>
						</div>
						<div className="grid grid-cols-1 @tab-sm/tab:grid-cols-2 @tab-lg/tab:grid-cols-4 gap-2.5">
							{recents.map((r, idx) => (
								<div
									key={`${r.kind}-${r.id || r.q}-${idx}`}
									role="button"
									tabIndex={0}
									onClick={() => {
										if (r.kind === "artist" && r.id) onOpenArtist(r.id);
										else if (r.kind === "album" && r.id) onOpenAlbum(r.id);
										else onRunQuery(r.q);
									}}
									onKeyDown={e => {
										if (e.key === "Enter" || e.key === " ") {
											e.preventDefault();
											onRunQuery(r.q);
										}
									}}
									className={`group flex items-center gap-3 p-2.5 rounded-xl border cursor-pointer duration-150 ${
										dark ? "bg-[#ffffff07] border-[#ffffff10] hover:bg-[#ffffff12]" : "bg-[#00000006] border-[#00000010] hover:bg-[#0000000e]"
									}`}
								>
									{r.artwork ? (
										<img src={r.artwork} alt="" className={`size-11 object-cover shrink-0 bg-(--tertiary) ${r.round ? "rounded-full" : "rounded-lg"}`} />
									) : (
										<div className={`size-11 flex items-center justify-center shrink-0 ${r.round ? "rounded-full" : "rounded-lg"} ${dark ? "bg-[#ffffff10]" : "bg-[#0000000c]"}`}>
											<MagnifyingGlassIcon className="size-4 text-(--text-tertiary)" />
										</div>
									)}
									<div className="flex-1 min-w-0">
										<div className="text-sm font-bold text-(--text-primary) truncate">{r.label}</div>
										{r.sub && <div className="text-xs text-(--text-tertiary) truncate">{r.sub}</div>}
									</div>
									<button
										type="button"
										onClick={e => {
											e.stopPropagation();
											onRemoveRecent(idx);
										}}
										className="p-1 rounded-full text-(--text-tertiary) opacity-0 group-hover:opacity-100 hover:text-(--text-primary) cursor-pointer duration-150"
									>
										<XMarkIcon className="size-4" />
									</button>
								</div>
							))}
						</div>
					</div>
				)}

				<div className="flex flex-col gap-3">
					<HolyText as="h2" text="Explore Moods & Genres" className="text-base font-extrabold tracking-tight px-0.5" />
					<div className="grid grid-cols-2 @tab-sm/tab:grid-cols-3 @tab-lg/tab:grid-cols-6 gap-3">
						{EXPLORE_MOODS.map(mood => (
							<button
								key={mood.name}
								type="button"
								onClick={() => onRunQuery(mood.query)}
								style={{ background: `linear-gradient(135deg, ${mood.from}, ${mood.to})` }}
								className="relative h-24 rounded-2xl p-3.5 text-left overflow-hidden cursor-pointer transition-transform duration-150 hover:scale-[1.02] active:scale-[0.98]"
							>
								<HolyText as="div" text={mood.name} className="text-sm font-extrabold text-white leading-snug relative z-10" />
								<div aria-hidden="true" className="absolute -right-3 -bottom-4 size-16 rounded-full bg-white/15" />
							</button>
						))}
					</div>
				</div>

				{playlists.length > 0 && (
					<div className="flex flex-col gap-3">
						<HolyText as="h2" text="Jump Back Into Your Library" className="text-base font-extrabold tracking-tight px-0.5" />
						<div className="grid grid-cols-1 @tab-sm/tab:grid-cols-2 @tab-lg/tab:grid-cols-3 gap-2.5">
							{playlists.slice(0, 6).map(pl => (
								<button
									key={pl.id}
									type="button"
									onClick={() => onOpenPlaylist(pl.id)}
									className={`flex items-center gap-3 p-2.5 rounded-xl border text-left cursor-pointer duration-150 ${
										dark ? "bg-[#ffffff07] border-[#ffffff10] hover:bg-[#ffffff12]" : "bg-[#00000006] border-[#00000010] hover:bg-[#0000000e]"
									}`}
								>
									{pl.artwork[0] ? (
										<img src={pl.artwork[0]} alt="" className="size-12 rounded-lg object-cover shrink-0 bg-(--tertiary)" />
									) : (
										<div className="size-12 rounded-lg bg-(--tertiary) flex items-center justify-center shrink-0">
											<MusicalNoteIcon className="size-5 text-(--text-tertiary)" />
										</div>
									)}
									<div className="min-w-0">
										<div className="text-sm font-bold text-(--text-primary) truncate">{pl.name}</div>
										<div className="text-xs text-(--text-tertiary)">
											<HolyRich as="span">
												Playlist · <HolyDynamic>{pl.count}</HolyDynamic> {pl.count === 1 ? "song" : "songs"}
											</HolyRich>
										</div>
									</div>
								</button>
							))}
						</div>
					</div>
				)}
			</div>
		);
	}

	// Loading Skeleton matching the 2-column Top Result + Songs hero + banner Artist cards
	if (loading) {
		const pulse = dark ? "bg-[#ffffff12]" : "bg-[#00000010]";
		return (
			<div className="flex flex-col gap-6 pt-2 animate-pulse">
				<div className="flex gap-2">
					{[56, 72, 72, 76, 112].map((w, i) => (
						<div key={i} className={`h-8 rounded-full ${pulse}`} style={{ width: w }} />
					))}
				</div>
				<div className="grid grid-cols-1 @tab-lg/tab:grid-cols-12 gap-5">
					<div className={`@tab-lg/tab:col-span-5 h-64 rounded-2xl ${pulse}`} />
					<div className="@tab-lg/tab:col-span-7 flex flex-col gap-2">
						{Array.from({ length: 4 }).map((_, i) => (
							<div key={i} className={`h-14 rounded-xl ${pulse}`} />
						))}
					</div>
				</div>
				<div className="grid grid-cols-2 @tab-sm/tab:grid-cols-3 @tab-lg/tab:grid-cols-4 gap-3">
					{Array.from({ length: 4 }).map((_, i) => (
						<div key={i} className={`aspect-[16/10] rounded-2xl ${pulse}`} />
					))}
				</div>
			</div>
		);
	}

	if (error) {
		return (
			<div className="py-16 flex flex-col items-center text-center gap-2 text-(--text-tertiary)">
				<MusicalNoteIcon className="size-10 opacity-30" />
				<p className="text-sm font-medium text-(--text-secondary)">{error}</p>
			</div>
		);
	}

	const totalCatalog = tracks.length + albums.length + uniqueArtists.length;
	if (totalCatalog === 0 && localMatches.length === 0) {
		return (
			<div className="py-16 flex flex-col items-center text-center gap-3">
				<div className={`size-14 rounded-2xl flex items-center justify-center ${dark ? "bg-[#ffffff0c]" : "bg-[#0000000a]"}`}>
					<MagnifyingGlassIcon className="size-7 text-(--text-tertiary)" />
				</div>
				<HolyRich as="div" className="text-base font-bold text-(--text-primary)">
					No matches for "<HolyDynamic>{q}</HolyDynamic>"
				</HolyRich>
				<HolyText as="p" text="Check your spelling, or try searching by artist name, album title, or one of your saved playlists." className="text-xs text-(--text-secondary) max-w-sm" />
			</div>
		);
	}

	const filteredAlbums = albums.filter(a => (albumFilter === "all" ? true : albumFilter === "albums" ? a.type !== "single" && a.type !== "ep" : a.type === "single" || a.type === "ep"));

	const tabDefs: Array<{ id: SearchTab; label: string; count?: number }> = [
		{ id: "all", label: "All" },
		{ id: "songs", label: "Songs", count: tracks.length },
		{ id: "artists", label: "Artists", count: uniqueArtists.length },
		{ id: "albums", label: "Albums", count: albums.length },
		{ id: "library", label: "In Your Library", count: localMatches.length },
	];

	return (
		<div className="flex flex-col gap-6 pt-1">
			{/* Animated Sliding Filter Pills */}
			<div className="flex flex-wrap items-center justify-between gap-3">
				<SlidingPillGroup
					value={tab}
					watchKey={`${tracks.length}-${uniqueArtists.length}-${albums.length}-${localMatches.length}`}
					className={`inline-flex items-center gap-0.5 p-1 rounded-full border max-w-full overflow-x-auto [scrollbar-width:none] ${
						dark ? "bg-[#ffffff0a] border-[#ffffff14]" : "bg-[#00000008] border-[#00000012]"
					}`}
					thumbClassName="rounded-full bg-(--accent)"
				>
					{tabDefs.map(t => {
						const active = tab === t.id;
						return (
							<button
								key={t.id}
								type="button"
								data-pill-value={t.id}
								onClick={() => setTab(t.id)}
								className={`relative z-10 inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-xs font-bold whitespace-nowrap cursor-pointer duration-150 ${
									active ? "text-white" : "text-(--text-secondary) hover:text-(--text-primary)"
								}`}
							>
								<HolyText text={t.label} />
								{t.count !== undefined && t.count > 0 && (
									<span className={`text-[11px] font-mono tabular-nums ${active ? "text-white/85" : "text-(--text-tertiary)"}`}>{t.count}</span>
								)}
							</button>
						);
					})}
				</SlidingPillGroup>

				<span className="text-xs text-(--text-tertiary) hidden @tab-sm/tab:inline">
					<HolyRich as="span">
						<HolyDynamic>{tracks.length}</HolyDynamic> songs · <HolyDynamic>{uniqueArtists.length}</HolyDynamic> artists · <HolyDynamic>{albums.length}</HolyDynamic> albums
					</HolyRich>
				</span>
			</div>

			{/* ALL TAB */}
			{tab === "all" && (
				<div className="flex flex-col gap-7">
					{/* 2-Column Hero: Top Result + Top Songs */}
					{(topResult || tracks.length > 0) && (
						<div className="grid grid-cols-1 @tab-lg/tab:grid-cols-12 gap-5 items-stretch">
							{topResult && (
								<div className="@tab-lg/tab:col-span-5 flex flex-col gap-2.5">
									<HolyText as="h2" text="Top Result" className="text-base font-extrabold tracking-tight px-0.5" />
									<TopResultCard
										top={topResult}
										dark={dark}
										savedAlbums={savedAlbums}
										onPlayTrack={onPlayTrack}
										onPlayArtist={handlePlayArtist}
										onPlayAlbum={handlePlayAlbum}
										onOpenArtist={handleOpenArtist}
										onOpenAlbum={handleOpenAlbum}
										onToggleSaveAlbum={onToggleSaveAlbum}
										onSongMenu={onSongMenu}
									/>
								</div>
							)}

							<div className={`${topResult ? "@tab-lg/tab:col-span-7" : "@tab-lg/tab:col-span-12"} flex flex-col gap-2.5`}>
								<div className="flex items-center justify-between px-0.5">
									<HolyText as="h2" text="Songs" className="text-base font-extrabold tracking-tight" />
									<div className="flex items-center gap-2">
										{tracks.length > 0 && (
											<button
												type="button"
												onClick={() => onPlayAll(tracks)}
												className={`text-xs font-semibold px-3 py-1 rounded-full cursor-pointer duration-150 ${
													dark ? "bg-[#ffffff14] hover:bg-[#ffffff22] text-(--text-primary)" : "bg-[#0000000e] hover:bg-[#00000018] text-(--text-primary)"
												}`}
											>
												<HolyText text="Play all" />
											</button>
										)}
										{tracks.length > 4 && (
											<button
												type="button"
												onClick={() => setTab("songs")}
												className="text-xs font-semibold text-(--accent) hover:underline cursor-pointer"
											>
												<HolyRich as="span">
													See all (<HolyDynamic>{tracks.length}</HolyDynamic>)
												</HolyRich>
											</button>
										)}
									</div>
								</div>
								<div
									className={`flex-1 rounded-2xl p-1.5 border flex flex-col justify-center ${
										dark ? "bg-[#ffffff06] border-[#ffffff10]" : "bg-[#00000004] border-[#00000010]"
									}`}
								>
									{tracks.length > 0 ? (
										tracks.slice(0, 4).map((track, i) => renderTrackRow(track, i, undefined, true))
									) : (
										<div className="py-8 text-center text-xs text-(--text-tertiary)">
											<HolyText text="No matching songs" />
										</div>
									)}
								</div>
							</div>
						</div>
					)}

					{/* In Your Library Strip */}
					{localMatches.length > 0 && (
						<div className="flex flex-col gap-2.5">
							<div className="flex items-center justify-between px-0.5">
								<div className="flex items-center gap-2">
									<HolyText as="h2" text="In Your Library" className="text-base font-extrabold tracking-tight" />
									<span className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-(--accent)/18 text-(--accent) font-mono">{localMatches.length}</span>
								</div>
								{localMatches.length > 3 && (
									<button type="button" onClick={() => setTab("library")} className="text-xs font-semibold text-(--accent) hover:underline cursor-pointer">
										<HolyText text="See all" />
									</button>
								)}
							</div>
							<div className="grid grid-cols-1 @tab-sm/tab:grid-cols-2 @tab-lg/tab:grid-cols-3 gap-2.5">
								{localMatches.slice(0, 3).map(m => {
									const openLocal = () => {
										if (m.track) onPlayTrack(m.track);
										else if (m.album) onOpenAlbum(m.album.id);
										else if (m.playlist) onOpenPlaylist(m.playlist.id);
										else if (m.artist) onOpenArtist(m.artist.id);
									};
									return (
										<div
											key={m.key}
											role="button"
											tabIndex={0}
											onClick={openLocal}
											onKeyDown={e => {
												if (e.key === "Enter" || e.key === " ") {
													e.preventDefault();
													openLocal();
												}
											}}
											onContextMenu={
												m.track && onSongMenu
													? e => {
															e.preventDefault();
															onSongMenu(e, m.track!);
														}
													: undefined
											}
											className={`group flex items-center gap-3 p-2.5 rounded-xl border text-left cursor-pointer duration-150 ${
												dark ? "bg-[#ffffff07] border-[#ffffff10] hover:bg-[#ffffff12]" : "bg-[#00000005] border-[#00000010] hover:bg-[#0000000c]"
											}`}
										>
											{m.artwork ? (
												<img src={m.artwork} alt="" className={`size-11 object-cover shrink-0 bg-(--tertiary) ${m.round ? "rounded-full" : "rounded-lg"}`} />
											) : (
												<div className={`size-11 flex items-center justify-center shrink-0 bg-(--tertiary) ${m.round ? "rounded-full" : "rounded-lg"}`}>
													<MusicalNoteIcon className="size-5 text-(--text-tertiary)" />
												</div>
											)}
											<div className="flex-1 min-w-0">
												<div className="text-sm font-bold text-(--text-primary) truncate">{m.title}</div>
												<div className="text-xs text-(--text-tertiary) truncate">{m.sub}</div>
											</div>
											<span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-(--accent)/18 text-(--accent) shrink-0">
												<HolyText text={m.kind} />
											</span>
											{m.track && onSongMenu && (
												<SearchTrackMenuButton dark={dark} className="opacity-70 group-hover:opacity-100" onClick={e => onSongMenu(e, m.track!)} />
											)}
										</div>
									);
								})}
							</div>
						</div>
					)}

					{/* Banner-Backed Artists Shelf (skip when only 1 artist exists and it's already the Top Result banner card) */}
					{uniqueArtists.length > 0 && !(topResult?.kind === "artist" && uniqueArtists.length === 1) && (
						<div className="flex flex-col gap-2.5">
							<div className="flex items-center justify-between px-0.5">
								<HolyText as="h2" text="Artists" className="text-base font-extrabold tracking-tight" />
								{uniqueArtists.length > 4 && (
									<button type="button" onClick={() => setTab("artists")} className="text-xs font-semibold text-(--accent) hover:underline cursor-pointer">
										<HolyRich as="span">
											See all (<HolyDynamic>{uniqueArtists.length}</HolyDynamic>)
										</HolyRich>
									</button>
								)}
							</div>
							<div className="grid grid-cols-1 @tab-sm/tab:grid-cols-2 @tab-md/tab:grid-cols-3 @tab-lg/tab:grid-cols-4 gap-3">
								{uniqueArtists.slice(0, 4).map(artist => (
									<SearchArtistCard key={artist.id} artist={artist} dark={dark} onOpen={handleOpenArtist} onPlayArtist={handlePlayArtist} />
								))}
							</div>
						</div>
					)}

					{/* Albums & Singles Shelf */}
					{albums.length > 0 && (
						<div className="flex flex-col gap-2.5">
							<div className="flex items-center justify-between px-0.5">
								<HolyText as="h2" text="Albums & Singles" className="text-base font-extrabold tracking-tight" />
								{albums.length > 6 && (
									<button type="button" onClick={() => setTab("albums")} className="text-xs font-semibold text-(--accent) hover:underline cursor-pointer">
										<HolyRich as="span">
											See all (<HolyDynamic>{albums.length}</HolyDynamic>)
										</HolyRich>
									</button>
								)}
							</div>
							<div className="grid grid-cols-[repeat(auto-fill,minmax(155px,1fr))] gap-3">
								{albums.slice(0, 6).map(album => (
									<SearchAlbumCard
										key={album.id}
										album={album}
										saved={savedAlbums.some(a => a.id === album.id)}
										dark={dark}
										onOpenAlbum={handleOpenAlbum}
										onOpenArtist={onOpenArtist}
										onOpenArtistByName={onOpenArtistByName}
										onPlayAlbum={handlePlayAlbum}
									/>
								))}
							</div>
						</div>
					)}
				</div>
			)}

			{/* SONGS TAB */}
			{tab === "songs" && (
				<div className="flex flex-col gap-3">
					<div className="flex items-center justify-between px-0.5">
						<HolyRich as="h2" className="text-base font-extrabold tracking-tight">
							Songs (<HolyDynamic>{tracks.length}</HolyDynamic>)
						</HolyRich>
						{tracks.length > 0 && (
							<button
								type="button"
								onClick={() => onPlayAll(tracks)}
								className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-xs font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer duration-150"
							>
								<PlayIcon className="size-3.5" />
								<HolyText text="Play all" />
							</button>
						)}
					</div>
					{tracks.length > 0 ? (
						<div className={`rounded-2xl p-1.5 border ${dark ? "bg-[#ffffff06] border-[#ffffff10]" : "bg-[#00000004] border-[#00000010]"}`}>
							{tracks.map((track, i) => renderTrackRow(track, i))}
						</div>
					) : (
						<div className="py-12 text-center text-xs text-(--text-tertiary)">
							<HolyText text="No matching songs" />
						</div>
					)}
				</div>
			)}

			{/* ARTISTS TAB */}
			{tab === "artists" && (
				<div className="flex flex-col gap-3">
					<HolyRich as="h2" className="text-base font-extrabold tracking-tight px-0.5">
						Artists (<HolyDynamic>{uniqueArtists.length}</HolyDynamic>)
					</HolyRich>
					{uniqueArtists.length > 0 ? (
						<div className="grid grid-cols-1 @tab-sm/tab:grid-cols-2 @tab-md/tab:grid-cols-3 @tab-lg/tab:grid-cols-4 gap-3">
							{uniqueArtists.map(artist => (
								<SearchArtistCard key={artist.id} artist={artist} dark={dark} onOpen={handleOpenArtist} onPlayArtist={handlePlayArtist} />
							))}
						</div>
					) : (
						<div className="py-12 text-center text-xs text-(--text-tertiary)">
							<HolyText text="No matching artists" />
						</div>
					)}
				</div>
			)}

			{/* ALBUMS TAB */}
			{tab === "albums" && (
				<div className="flex flex-col gap-3">
					<div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
						<HolyRich as="h2" className="text-base font-extrabold tracking-tight">
							Albums & Singles (<HolyDynamic>{filteredAlbums.length}</HolyDynamic>)
						</HolyRich>
						<SlidingPillGroup
							value={albumFilter}
							className={`inline-flex items-center gap-0.5 p-0.5 rounded-lg border ${
								dark ? "bg-[#ffffff0a] border-[#ffffff14]" : "bg-[#00000008] border-[#00000012]"
							}`}
							thumbClassName="rounded-md bg-(--accent)"
						>
							{(
								[
									["all", "All"],
									["albums", "Albums"],
									["singles", "Singles & EPs"],
								] as const
							).map(([k, lbl]) => (
								<button
									key={k}
									type="button"
									data-pill-value={k}
									onClick={() => setAlbumFilter(k)}
									className={`relative z-10 px-2.5 py-1 rounded-md text-xs font-semibold cursor-pointer duration-150 ${
										albumFilter === k ? "text-white" : "text-(--text-secondary) hover:text-(--text-primary)"
									}`}
								>
									<HolyText text={lbl} />
								</button>
							))}
						</SlidingPillGroup>
					</div>
					{filteredAlbums.length > 0 ? (
						<div className="grid grid-cols-[repeat(auto-fill,minmax(155px,1fr))] gap-3">
							{filteredAlbums.map(album => (
								<SearchAlbumCard
									key={album.id}
									album={album}
									saved={savedAlbums.some(a => a.id === album.id)}
									dark={dark}
									onOpenAlbum={handleOpenAlbum}
									onOpenArtist={onOpenArtist}
									onOpenArtistByName={onOpenArtistByName}
									onPlayAlbum={handlePlayAlbum}
								/>
							))}
						</div>
					) : (
						<div className="py-12 text-center text-xs text-(--text-tertiary)">
							<HolyText text="No matching releases" />
						</div>
					)}
				</div>
			)}

			{/* IN YOUR LIBRARY TAB */}
			{tab === "library" && (
				<div className="flex flex-col gap-3">
					<HolyRich as="h2" className="text-base font-extrabold tracking-tight px-0.5">
						In Your Library (<HolyDynamic>{localMatches.length}</HolyDynamic>)
					</HolyRich>
					{localMatches.length > 0 ? (
						<div className="grid grid-cols-1 @tab-sm/tab:grid-cols-2 @tab-lg/tab:grid-cols-3 gap-2.5">
							{localMatches.map(m => {
								const openLocal = () => {
									if (m.track) onPlayTrack(m.track);
									else if (m.album) onOpenAlbum(m.album.id);
									else if (m.playlist) onOpenPlaylist(m.playlist.id);
									else if (m.artist) onOpenArtist(m.artist.id);
								};
								return (
									<div
										key={m.key}
										role="button"
										tabIndex={0}
										onClick={openLocal}
										onKeyDown={e => {
											if (e.key === "Enter" || e.key === " ") {
												e.preventDefault();
												openLocal();
											}
										}}
										onContextMenu={
											m.track && onSongMenu
												? e => {
														e.preventDefault();
														onSongMenu(e, m.track!);
													}
												: undefined
										}
										className={`group flex items-center gap-3 p-3 rounded-xl border text-left cursor-pointer duration-150 ${
											dark ? "bg-[#ffffff07] border-[#ffffff10] hover:bg-[#ffffff12]" : "bg-[#00000005] border-[#00000010] hover:bg-[#0000000c]"
										}`}
									>
										{m.artwork ? (
											<img src={m.artwork} alt="" className={`size-12 object-cover shrink-0 bg-(--tertiary) ${m.round ? "rounded-full" : "rounded-lg"}`} />
										) : (
											<div className={`size-12 flex items-center justify-center shrink-0 bg-(--tertiary) ${m.round ? "rounded-full" : "rounded-lg"}`}>
												<MusicalNoteIcon className="size-5 text-(--text-tertiary)" />
											</div>
										)}
										<div className="flex-1 min-w-0">
											<div className="text-sm font-bold text-(--text-primary) truncate">{m.title}</div>
											<div className="text-xs text-(--text-tertiary) truncate">{m.sub}</div>
										</div>
										<span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-(--accent)/18 text-(--accent) shrink-0">
											<HolyText text={m.kind} />
										</span>
										{m.track && onSongMenu && (
											<SearchTrackMenuButton dark={dark} className="opacity-70 group-hover:opacity-100" onClick={e => onSongMenu(e, m.track!)} />
										)}
									</div>
								);
							})}
						</div>
					) : (
						<div className={`py-12 rounded-2xl border text-center text-xs text-(--text-tertiary) ${dark ? "bg-[#ffffff05] border-[#ffffff10]" : "bg-[#00000004] border-[#00000010]"}`}>
							<HolyText text="No matches in your Liked Songs, Playlists, Saved Albums, or Followed Artists." />
						</div>
					)}
				</div>
			)}
		</div>
	);
}

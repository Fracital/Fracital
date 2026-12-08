import { faLastfm } from "@fortawesome/free-brands-svg-icons";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import {
	ArrowUpTrayIcon,
	ChartBarIcon,
	EllipsisHorizontalIcon,
	HeartIcon,
	ListBulletIcon,
	MagnifyingGlassIcon,
	MusicalNoteIcon,
	PlayIcon,
	PlusIcon,
	UserCircleIcon,
	XMarkIcon,
} from "@heroicons/react/24/solid";
import { createId } from "@paralleldrive/cuid2";
import { useEffect, useMemo, useState } from "react";
import { ArtistLinks, TitleLink } from "../components/ArtistLinks";
import { HolyText } from "../components/common/HolyText";
import { SlidingPillGroup } from "../components/common/SlidingPillGroup";
import { useModal } from "../components/Modal/ModalContext";
import { PlayCount } from "../components/PlayCount";
import { PlaylistNameDialog } from "../components/PlaylistMenu";
import { Shelf } from "../components/Shelf";
import { connectLastfm, getMe, type Me } from "../libs/auth";
import { loadBrowseFeed, pickSeeds, type BrowseFeed } from "../libs/browseFeed";
import { useHolyAttr } from "../libs/holy-attr";
import { songKey, useLastfmStore } from "../libs/lastfmState";
import { cleanAlbumTitle, formatCount, library, type LastfmPeriod, type LibraryAlbum, type LibraryArtist, type LibraryTrack } from "../libs/music-service";
import { ensurePlaylistsLoaded, requireSignIn, usePlaylistStore } from "../libs/playlists";
import { ensureSavedLoaded, useSavedStore } from "../libs/savedLibrary";
import { useTabsStore } from "../store";
import type { Track } from "../types";

const PERIODS: { id: LastfmPeriod; label: string }[] = [
	{ id: "1month", label: "4 weeks" },
	{ id: "6month", label: "6 months" },
	{ id: "12month", label: "12 months" },
	{ id: "overall", label: "All time" },
];

type HubTab = "overview" | "playlists" | "songs" | "albums" | "artists" | "uploads" | "stats";

export interface MyMusicUploads {
	tracks: Track[];
	formats?: Record<string, string>;
	currentTrackId?: string;
	onPlay: (song: Track) => void;
	onPlayAll: () => void;
	onMenu: (e: React.MouseEvent, song: Track) => void;
	onGoToUpload: () => void;
}

interface Props {
	/** "browse": the personal Browse feed. "library": the user's own music (My Music). */
	mode: "browse" | "library";
	dark: boolean;
	/** Plays `list[index]` and queues the rest of the list after it. */
	onPlayList: (list: LibraryTrack[], index: number) => void;
	onOpenArtist: (name: string) => void;
	onOpenAlbum: (title: string, artist: string) => void;
	onOpenAlbumId: (id: string) => void;
	/** A song's title opens its album. */
	onOpenSongAlbum?: (track: LibraryTrack) => void;
	onOpenPlaylist: (id: string) => void;
	onSongMenu: (e: React.MouseEvent, track: LibraryTrack) => void;
	/** Local uploaded tracks rendered seamlessly inside the My Music Library Hub. */
	uploads?: MyMusicUploads;
}

const timeAgo = (ms: number) => {
	const s = Math.max(1, Math.round((Date.now() - ms) / 1000));
	if (s < 60) return "just now";
	const m = Math.round(s / 60);
	if (m < 60) return `${m}m ago`;
	const h = Math.round(m / 60);
	if (h < 24) return `${h}h ago`;
	return `${Math.round(h / 24)}d ago`;
};

const formatArtistsText = (artists: string | string[]) => (Array.isArray(artists) ? artists.join(", ") : artists);

interface Data {
	loved?: { total: number; tracks: LibraryTrack[] };
	recent?: LibraryTrack[];
	topTracks?: LibraryTrack[];
	topArtists?: LibraryArtist[];
	topAlbums?: LibraryAlbum[];
	recs?: { artists: LibraryArtist[]; tracks: LibraryTrack[] };
}

/** The user's music (My Music) or their personal Browse feed, from Last.fm listening and saved music. */
export const YourLibrary = ({ mode, dark, onPlayList, onOpenArtist, onOpenAlbum, onOpenAlbumId, onOpenPlaylist, onSongMenu, onOpenSongAlbum, uploads }: Props) => {
	const username = useLastfmStore(s => s.username);
	const service = useLastfmStore(s => s.service);
	const loved = useLastfmStore(s => s.loved);
	const markLoved = useLastfmStore(s => s.markLoved);
	const [me, setMe] = useState<Me | null | undefined>(undefined);
	const [period, setPeriod] = useState<LastfmPeriod>(() => (localStorage.getItem("fracital:lastfm-period") as LastfmPeriod) || "6month");
	const [data, setData] = useState<Data>({});
	const [connecting, setConnecting] = useState(false);
	const [error, setError] = useState("");
	const newTab = useTabsStore(s => s.newTab);
	const savedTracks = useSavedStore(s => s.tracks);
	const savedAlbums = useSavedStore(s => s.albums);
	const followed = useSavedStore(s => s.artists);
	const playlists = usePlaylistStore(s => s.playlists);
	const likedCount = usePlaylistStore(s => s.liked.length);
	const { openModal } = useModal();
	const [feed, setFeed] = useState<BrowseFeed | null>(null);
	const browse = mode === "browse";

	// Library Hub state (used in mode="library")
	const [hubTab, setHubTab] = useState<HubTab>("overview");
	const [filterQuery, setFilterQuery] = useState("");
	const { ref: filterInputRef, placeholder: filterInputAttrs } = useHolyAttr({ placeholder: "Filter library..." });
	const { ref: clearFilterRef, placeholder: clearFilterAttrs } = useHolyAttr({ "aria-label": "Clear filter" });
	const { ref: uploadOptionsRef, placeholder: uploadOptionsAttrs } = useHolyAttr({ "aria-label": "Track options", title: "Track options" });

	useEffect(() => {
		void useLastfmStore.getState().refresh();
		const load = () => void getMe().then(setMe);
		load();
		window.addEventListener("account-upd", load);
		ensureSavedLoaded();
		ensurePlaylistsLoaded();
		return () => window.removeEventListener("account-upd", load);
	}, []);

	// Sections that don't depend on the period.
	useEffect(() => {
		if (!username) return;
		let alive = true;
		const put = (patch: Data) => alive && setData(d => ({ ...d, ...patch }));
		if (browse)
			library
				.recent()
				.then(r => put({ recent: r.tracks }))
				.catch(() => {});
		library
			.loved()
			.then(r => {
				put({ loved: r });
				markLoved(r.tracks.map(t => songKey(t.title, t.artist)));
			})
			.catch(() => {});
		if (browse)
			library
				.recommendations()
				.then(r => put({ recs: r }))
				.catch(() => {});
		return () => {
			alive = false;
		};
	}, [username, markLoved, browse]);

	useEffect(() => {
		if (!username) return;
		let alive = true;
		const put = (patch: Data) => alive && setData(d => ({ ...d, ...patch }));
		// Browse seeds its feed from what the user listens to lately; My Music shows the chosen period.
		library
			.topArtists(browse ? "1month" : period)
			.then(r => put({ topArtists: r.artists }))
			.catch(() => {});
		if (!browse) {
			library
				.topTracks(period)
				.then(r => put({ topTracks: r.tracks }))
				.catch(() => {});
			library
				.topAlbums(period)
				.then(r => put({ topAlbums: r.albums }))
				.catch(() => {});
		}
		return () => {
			alive = false;
		};
	}, [username, period, browse]);

	// Browse feed seeds: followed artists first, then recent listening, then artists of saved music.
	const seeds = browse ? pickSeeds([followed.map(a => ({ name: a.name, id: a.id })), (data.topArtists ?? []).slice(0, 6).map(a => ({ name: a.name })), savedAlbums.map(a => ({ name: a.artist, id: a.artistId })), savedTracks.map(t => ({ name: t.artist, id: t.artistId }))]) : [];
	const seedKey = seeds.map(s => s.name.toLowerCase()).join("|");
	useEffect(() => {
		if (!browse || !seedKey) return;
		let alive = true;
		void loadBrowseFeed(seeds).then(f => alive && setFeed(f));
		return () => {
			alive = false;
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [browse, seedKey]);

	const q = filterQuery.trim().toLowerCase();
	const matches = (text: string) => !q || text.toLowerCase().includes(q);

	const filteredPlaylists = useMemo(() => playlists.filter(p => matches(p.name)), [playlists, q]);
	const filteredSavedTracks = useMemo(() => savedTracks.filter(t => matches(`${t.title} ${t.artist} ${t.album || ""}`)), [savedTracks, q]);
	const filteredSavedAlbums = useMemo(() => savedAlbums.filter(a => matches(`${a.title} ${a.artist}`)), [savedAlbums, q]);
	const filteredFollowed = useMemo(() => followed.filter(a => matches(a.name)), [followed, q]);
	const uploadTracks = uploads?.tracks ?? [];
	const filteredUploads = useMemo(
		() => uploadTracks.filter(u => matches(`${u.title} ${formatArtistsText(u.artists)} ${u.album || ""}`)),
		[uploadTracks, q]
	);
	const topTracks = data.topTracks ?? [];
	const filteredTopTracks = useMemo(() => topTracks.filter(t => matches(`${t.title} ${t.artist}`)), [topTracks, q]);
	const topArtists = data.topArtists ?? [];
	const filteredTopArtists = useMemo(() => topArtists.filter(a => matches(a.name)), [topArtists, q]);
	const topAlbums = data.topAlbums ?? [];
	const filteredTopAlbums = useMemo(() => topAlbums.filter(a => matches(`${a.title} ${a.artist}`)), [topAlbums, q]);
	const lovedTracks = data.loved?.tracks ?? [];
	const filteredLovedTracks = useMemo(() => lovedTracks.filter(t => matches(`${t.title} ${t.artist}`)), [lovedTracks, q]);

	const hover = dark ? "hover:bg-[#ffffff10]" : "hover:bg-[#00000008]";

	if (username === undefined || me === undefined) return null;

	// Not connected: invite the user to sign in / connect.
	let connectCard: React.ReactNode = null;
	if (!username) {
		const openAccount = () => newTab({ id: createId(), url: "about:account", displayUrl: "about:account", title: "Fracital Account", icon: null, current: true });
		const connect = async () => {
			setError("");
			if (!me) {
				openAccount();
				return;
			}
			setConnecting(true);
			try {
				await connectLastfm("link");
			} catch (err) {
				setError(err instanceof Error ? err.message : "Couldn't connect Last.fm");
			} finally {
				setConnecting(false);
			}
		};
		connectCard = (
			<div className={`flex flex-wrap @tab-sm/tab:flex-nowrap items-center gap-4 p-4 rounded-xl border ${dark ? "bg-[#ffffff08] border-[#ffffff18]" : "bg-[#00000008] border-[#00000018]"}`}>
				<div className="flex items-center justify-center size-11 shrink-0 rounded-lg text-white bg-[#d51007]">
					<FontAwesomeIcon icon={faLastfm} className="size-5" />
				</div>
				<div className="flex flex-col flex-1 min-w-0">
					<HolyText as="span" className="text-sm font-bold text-(--text-primary)" text="Build your library from Last.fm" />
					<span className="text-xs text-(--text-secondary) mt-0.5">{error || <HolyText text="Your liked songs, top artists, recent plays and picks made for you, plus scrobbling as you listen." />}</span>
				</div>
				<div className="flex flex-col items-end gap-1 shrink-0">
					<button className="px-4 py-2 rounded-lg font-bold text-xs text-white bg-[#d51007] hover:brightness-110 disabled:opacity-60 cursor-pointer duration-150" disabled={connecting} onClick={connect}>
						<HolyText text={connecting ? "Waiting…" : me ? "Connect Last.fm" : "Sign in"} />
					</button>
					{/* ListenBrainz connects with a pasted token, on the account page. */}
					{me && (
						<button className="text-[11px] text-(--text-tertiary) hover:text-(--text-primary) hover:underline cursor-pointer" onClick={openAccount}>
							<HolyText text="or use ListenBrainz" />
						</button>
					)}
				</div>
			</div>
		);
	}

	// ==================== BROWSE MODE (unchanged personal feed) ====================
	if (browse) {
		const TrackTile = ({ track, list, index, meta }: { track: LibraryTrack; list: LibraryTrack[]; index: number; meta?: React.ReactNode }) => (
			<div
				className={`group flex flex-col gap-1.5 w-32 shrink-0 p-1.5 rounded-lg cursor-pointer duration-150 ${hover}`}
				onClick={() => onPlayList(list, index)}
				onContextMenu={e => {
					e.preventDefault();
					onSongMenu(e, track);
				}}
			>
				<div className="relative">
					{track.artwork ? <img src={track.artwork} alt="" className="w-full aspect-square rounded-md object-cover bg-(--tertiary)" loading="lazy" /> : <div className="w-full aspect-square rounded-md bg-(--tertiary)" />}
					<div className="absolute inset-0 hidden group-hover:flex items-center justify-center rounded-md bg-black/40">
						<PlayIcon className="size-7 text-white" />
					</div>
					{loved[songKey(track.title, track.artist)] && <HeartIcon className="absolute top-1.5 right-1.5 size-4 text-[#ff3b5c] drop-shadow" />}
				</div>
				<div className="flex flex-col min-w-0 leading-tight">
					{onOpenSongAlbum ? (
						<TitleLink title={track.title} onOpen={() => onOpenSongAlbum(track)} className="text-xs font-semibold truncate" />
					) : (
						<span title={track.title} className="text-xs font-semibold truncate">
							{track.title}
						</span>
					)}
					<ArtistLinks credit={track.artist} onOpen={onOpenArtist} className="text-[11px] text-(--text-tertiary) truncate" />
					<span className="text-[10px] text-(--text-tertiary) truncate">
						{meta}
						<PlayCount title={track.title} artist={track.artist} skeleton={false} prefix={meta ? " · " : ""} />
					</span>
				</div>
			</div>
		);

		const ArtistTile = ({ artist, meta }: { artist: LibraryArtist; meta?: React.ReactNode }) => (
			<div className={`flex flex-col items-center gap-1.5 w-28 shrink-0 p-2 rounded-xl cursor-pointer duration-150 ${hover}`} onClick={() => onOpenArtist(artist.name)}>
				{artist.picture ? (
					<img src={artist.picture} alt={artist.name} title={artist.name} className="size-24 rounded-full object-cover bg-(--tertiary)" loading="lazy" />
				) : (
					<div className="flex items-center justify-center size-24 rounded-full bg-(--tertiary)">
						<UserCircleIcon className="size-12 text-(--text-tertiary)" />
					</div>
				)}
				<div className="flex flex-col items-center w-full leading-tight">
					<span title={artist.name} className="text-xs font-semibold text-center truncate w-full">
						{artist.name}
					</span>
					{meta && <span className="text-[10px] text-(--text-tertiary) truncate w-full text-center">{meta}</span>}
				</div>
			</div>
		);

		const albumCard = (a: { id: string; title: string; artist: string; artwork: string; releaseDate?: string }) => (
			<div key={a.id} className={`flex flex-col gap-1.5 w-32 shrink-0 p-1.5 rounded-lg cursor-pointer duration-150 ${hover}`} onClick={() => onOpenAlbumId(a.id)}>
				{a.artwork ? <img src={a.artwork} alt="" className="w-full aspect-square rounded-md object-cover bg-(--tertiary)" loading="lazy" /> : <div className="w-full aspect-square rounded-md bg-(--tertiary)" />}
				<div className="flex flex-col min-w-0 leading-tight">
					<span title={cleanAlbumTitle(a.title)} className="text-xs font-semibold line-clamp-2">
						{cleanAlbumTitle(a.title)}
					</span>
					<ArtistLinks credit={a.artist} onOpen={onOpenArtist} className="text-[11px] text-(--text-tertiary) truncate" />
					{a.releaseDate && <span className="text-[10px] text-(--text-tertiary)">{new Date(a.releaseDate).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}</span>}
				</div>
			</div>
		);

		const forYou = data.recs?.artists?.length ? data.recs.artists : (feed?.similar ?? []);
		const personal = !!(data.recent?.length || feed?.newReleases.length || feed?.picks.length || data.recs?.tracks.length || forYou.length);
		return (
			<div className="flex flex-col gap-4">
				{connectCard}
				{personal && <h2 className="text-xl font-bold px-1">For You</h2>}
				<Shelf title="Jump Back In" dark={dark}>
					{(data.recent ?? []).map((t, i, list) => (
						<TrackTile key={`${t.id}-${i}`} track={t} list={list} index={i} meta={t.nowPlaying ? <span className="text-[#ff3b5c] font-semibold">{service === "listenbrainz" ? "● Playing now" : "● Scrobbling now"}</span> : t.playedAt ? timeAgo(t.playedAt) : undefined} />
					))}
				</Shelf>
				<Shelf title="New Releases For You" dark={dark}>
					{(feed?.newReleases ?? []).map(albumCard)}
				</Shelf>
				<Shelf title="Made For You" dark={dark}>
					{(feed?.picks ?? []).map((t, i, list) => (
						<TrackTile key={`${t.id}-${i}`} track={t} list={list} index={i} />
					))}
				</Shelf>
				<Shelf title="Songs You Might Like" dark={dark}>
					{(data.recs?.tracks ?? []).map((t, i, list) => (
						<TrackTile key={`${t.id}-${i}`} track={t} list={list} index={i} />
					))}
				</Shelf>
				<Shelf title="Artists For You" dark={dark} gridMin={112}>
					{forYou.map(a => (
						<ArtistTile key={a.name} artist={a} meta={a.because ? `Because you like ${a.because}` : undefined} />
					))}
				</Shelf>
				{me && !personal && seeds.length === 0 && <p className="px-1 text-sm text-(--text-tertiary)">Follow artists and save songs or albums to fill Browse with music picked for you.</p>}
			</div>
		);
	}

	// ==================== LIBRARY HUB MODE (Option 1: Tabs + Pins) ====================
	const cardBorder = dark
		? "bg-[#ffffff08] hover:bg-[#ffffff10] border-[#ffffff1a] hover:border-[#ffffff32]"
		: "bg-[#00000008] hover:bg-[#00000010] border-[#0000001a] hover:border-[#00000032]";
	const staticCard = dark ? "bg-[#ffffff07] border-[#ffffff18]" : "bg-[#00000007] border-[#00000018]";
	const rowHover = dark ? "hover:bg-[#ffffff0d]" : "hover:bg-[#0000000a]";
	const rowDivider = dark ? "divide-[#ffffff10]" : "divide-[#00000012]";
	const secondaryBtn = `inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer duration-150 border ${
		dark
			? "bg-[#ffffff0c] hover:bg-[#ffffff16] border-[#ffffff18] text-(--text-primary)"
			: "bg-[#0000000c] hover:bg-[#00000016] border-[#00000018] text-(--text-primary)"
	}`;
	const countBadge = (active: boolean) =>
		`px-1.5 py-0.5 rounded-md text-[11px] leading-none tabular-nums ${
			active ? "bg-white/20 text-white" : dark ? "bg-[#ffffff12] text-(--text-tertiary)" : "bg-[#00000012] text-(--text-tertiary)"
		}`;
	const songCountLabel = (n: number) => <HolyText text={`${n} ${n === 1 ? "song" : "songs"}`} />;
	const periodLabel = PERIODS.find(p => p.id === period)?.label ?? "6 months";

	const openNewPlaylist = () => {
		if (requireSignIn()) openModal(<PlaylistNameDialog onDone={onOpenPlaylist} />);
	};

	const renderPlaylistArt = (artworks: string[], sizeIcon = "size-8") => {
		if (artworks.length >= 4) {
			return (
				<div className="grid grid-cols-2 size-full">
					{artworks.slice(0, 4).map(src => (
						<img key={src} src={src} alt="" className="size-full object-cover" loading="lazy" />
					))}
				</div>
			);
		}
		if (artworks[0]) {
			return <img src={artworks[0]} alt="" className="size-full object-cover" loading="lazy" />;
		}
		return (
			<div className="flex items-center justify-center size-full bg-(--tertiary)">
				<ListBulletIcon className={`${sizeIcon} text-(--text-tertiary)`} />
			</div>
		);
	};

	const renderTrackTableRow = (track: LibraryTrack, index: number, list: LibraryTrack[], opts?: { showRank?: boolean; showYouPlays?: boolean }) => {
		const isLoved = Boolean(loved[songKey(track.title, track.artist)]);
		return (
			<div
				key={`${track.id}-${index}`}
				onClick={() => onPlayList(list, index)}
				onContextMenu={e => {
					e.preventDefault();
					onSongMenu(e, track);
				}}
				className={`group flex items-center gap-3 px-3 py-2 cursor-pointer duration-150 ${rowHover}`}
			>
				{opts?.showRank && <span className="w-5 text-right text-xs font-bold text-(--text-tertiary) tabular-nums shrink-0">{index + 1}</span>}
				<div className={`relative size-10 rounded-lg overflow-hidden shrink-0 bg-(--tertiary) border ${dark ? "border-[#ffffff14]" : "border-[#00000014]"}`}>
					{track.artwork ? (
						<img src={track.artwork} alt="" className="size-full object-cover" loading="lazy" />
					) : (
						<div className="flex items-center justify-center size-full">
							<MusicalNoteIcon className="size-4 text-(--text-tertiary)" />
						</div>
					)}
					<div className="absolute inset-0 bg-black/50 opacity-0 group-hover:opacity-100 flex items-center justify-center duration-150">
						<PlayIcon className="size-4 text-white" />
					</div>
				</div>
				<div className="flex flex-col flex-1 min-w-0 leading-tight">
					{onOpenSongAlbum ? (
						<TitleLink title={track.title} onOpen={() => onOpenSongAlbum(track)} className="text-sm font-semibold truncate text-(--text-primary)" />
					) : (
						<span title={track.title} className="text-sm font-semibold truncate text-(--text-primary)">
							{track.title}
						</span>
					)}
					<ArtistLinks credit={track.artist} onOpen={onOpenArtist} className="text-xs text-(--text-tertiary) truncate" />
				</div>
				{isLoved && <HeartIcon className="size-3.5 text-[#ff3b5c] shrink-0" />}
				<div className="flex flex-col items-end leading-tight shrink-0">
					<PlayCount title={track.title} artist={track.artist} skeleton={false} className="text-xs font-semibold text-(--text-secondary)" />
					{opts?.showYouPlays && !!track.userPlays && (
						<span className="text-[11px] text-(--text-tertiary) tabular-nums">
							<HolyText text="You:" /> {formatCount(track.userPlays)}
						</span>
					)}
				</div>
			</div>
		);
	};

	const renderUploadRow = (song: Track, index: number) => {
		const playing = uploads?.currentTrackId === song.id;
		const artistsText = formatArtistsText(song.artists);
		const fmt = uploads?.formats?.[song.id];
		return (
			<div
				key={song.id || index}
				onClick={() => uploads?.onPlay(song)}
				onContextMenu={e => {
					e.preventDefault();
					uploads?.onMenu(e, song);
				}}
				className={`group flex items-center gap-3 px-3 py-2 cursor-pointer duration-150 ${playing ? "bg-(--accent)/12" : rowHover}`}
			>
				<div className={`relative size-10 rounded-lg overflow-hidden shrink-0 bg-(--tertiary) border ${dark ? "border-[#ffffff14]" : "border-[#00000014]"}`}>
					{song.cover ? (
						<img src={song.cover} alt="" className="size-full object-cover" loading="lazy" />
					) : (
						<div className="flex items-center justify-center size-full">
							<MusicalNoteIcon className="size-4 text-(--text-tertiary)" />
						</div>
					)}
					<div className="absolute inset-0 bg-black/50 opacity-0 group-hover:opacity-100 flex items-center justify-center duration-150">
						<PlayIcon className="size-4 text-white" />
					</div>
				</div>
				<div className="flex flex-col flex-1 min-w-0 leading-tight">
					{/* Upload title & metadata: user data values. */}
					<span className={`text-sm font-semibold truncate ${playing ? "text-(--accent)" : "text-(--text-primary)"}`}>{song.title}</span>
					<span className="text-xs text-(--text-tertiary) truncate">
						{artistsText}
						{song.album && !/^unknown album$/i.test(song.album) ? ` · ${song.album}` : ""}
					</span>
				</div>
				{fmt && (
					<span className={`hidden @tab-sm/tab:inline-block px-1.5 py-0.5 rounded-md text-[10px] font-bold uppercase shrink-0 ${dark ? "bg-[#ffffff12] text-(--text-secondary)" : "bg-[#00000012] text-(--text-secondary)"}`}>
						{fmt}
					</span>
				)}
				<PlayCount title={song.title} artist={song.artists} skeleton={false} className="text-xs text-(--text-tertiary) shrink-0" />
				<button
					ref={index === 0 ? uploadOptionsRef : undefined}
					{...(index === 0 ? uploadOptionsAttrs : {})}
					type="button"
					onClick={e => {
						e.stopPropagation();
						uploads?.onMenu(e, song);
					}}
					className={`flex items-center justify-center size-7 rounded-lg text-(--text-tertiary) hover:text-(--text-primary) cursor-pointer duration-150 shrink-0 ${dark ? "hover:bg-[#ffffff16]" : "hover:bg-[#00000014]"}`}
				>
					<EllipsisHorizontalIcon className="size-4" />
				</button>
			</div>
		);
	};

	const renderAlbumCard = (a: { title: string; artist: string; artwork: string; userPlays?: number }, key: string) => (
		<div
			key={key}
			onClick={() => onOpenAlbum(a.title, a.artist)}
			className={`group flex flex-col rounded-xl overflow-hidden cursor-pointer duration-150 border ${cardBorder}`}
		>
			<div className="relative aspect-square bg-(--tertiary) overflow-hidden">
				{a.artwork ? (
					<img src={a.artwork} alt="" className="size-full object-cover group-hover:scale-[1.03] duration-200" loading="lazy" />
				) : (
					<div className="flex items-center justify-center size-full">
						<MusicalNoteIcon className="size-10 text-(--text-tertiary)" />
					</div>
				)}
				<div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 flex items-center justify-center duration-150">
					<span className="flex items-center justify-center size-9 rounded-lg bg-(--accent) text-white shadow-lg">
						<PlayIcon className="size-4" />
					</span>
				</div>
			</div>
			<div className="p-2.5 flex flex-col gap-0.5 min-w-0 leading-tight">
				<span title={a.title} className="text-xs font-bold text-(--text-primary) truncate">
					{a.title}
				</span>
				<ArtistLinks credit={a.artist} onOpen={onOpenArtist} className="text-[11px] text-(--text-tertiary) truncate" />
				{!!a.userPlays && (
					<span className="text-[10px] text-(--text-tertiary) tabular-nums">
						{formatCount(a.userPlays)} <HolyText text="plays" />
					</span>
				)}
			</div>
		</div>
	);

	const renderArtistCard = (artist: LibraryArtist, key: string, meta?: React.ReactNode) => (
		<div
			key={key}
			onClick={() => onOpenArtist(artist.name)}
			className={`group flex flex-col items-center gap-2 p-3 rounded-xl cursor-pointer duration-150 border text-center ${cardBorder}`}
		>
			{artist.picture ? (
				<img src={artist.picture} alt={artist.name} title={artist.name} className={`size-20 rounded-full object-cover bg-(--tertiary) border ${dark ? "border-[#ffffff18]" : "border-[#00000018]"}`} loading="lazy" />
			) : (
				<div className={`flex items-center justify-center size-20 rounded-full bg-(--tertiary) border ${dark ? "border-[#ffffff18]" : "border-[#00000018]"}`}>
					<UserCircleIcon className="size-11 text-(--text-tertiary)" />
				</div>
			)}
			<div className="flex flex-col items-center w-full leading-tight min-w-0">
				<span title={artist.name} className="text-xs font-bold text-(--text-primary) truncate w-full">
					{artist.name}
				</span>
				{meta && <span className="text-[11px] text-(--text-tertiary) truncate w-full mt-0.5">{meta}</span>}
			</div>
		</div>
	);

	const renderPlaylistCard = (key: string, art: React.ReactNode, title: React.ReactNode, meta: React.ReactNode, onClick: () => void) => (
		<div key={key} onClick={onClick} className={`group flex flex-col rounded-xl overflow-hidden cursor-pointer duration-150 border ${cardBorder}`}>
			<div className="relative aspect-square bg-(--tertiary) overflow-hidden">
				{art}
				<div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 flex items-center justify-center duration-150">
					<span className="flex items-center justify-center size-9 rounded-lg bg-(--accent) text-white shadow-lg">
						<PlayIcon className="size-4" />
					</span>
				</div>
			</div>
			<div className="p-2.5 flex flex-col gap-0.5 min-w-0 leading-tight">
				<span className="text-xs font-bold text-(--text-primary) truncate">{title}</span>
				<span className="text-[11px] text-(--text-tertiary) truncate">{meta}</span>
			</div>
		</div>
	);

	// Category tabs list
	const tabs: { id: HubTab; label: string; count: number | null }[] = [
		{ id: "overview", label: "Overview", count: null },
		...(me ? [{ id: "playlists" as const, label: "Playlists", count: playlists.length + 1 }] : []),
		...(me ? [{ id: "songs" as const, label: "Saved Songs", count: savedTracks.length }] : []),
		...(me ? [{ id: "albums" as const, label: "Albums", count: savedAlbums.length }] : []),
		...(me ? [{ id: "artists" as const, label: "Following", count: followed.length }] : []),
		...(uploads ? [{ id: "uploads" as const, label: "Uploads", count: uploadTracks.length }] : []),
		...(username ? [{ id: "stats" as const, label: "Listening Stats", count: null }] : []),
	];

	const activeTab: HubTab = tabs.some(t => t.id === hubTab) ? hubTab : "overview";

	const periodControl = username ? (
		<SlidingPillGroup
			value={period}
			className={`inline-flex p-1 rounded-lg gap-0.5 ${dark ? "bg-[#ffffff0e]" : "bg-[#00000012]"}`}
			thumbClassName="rounded-md bg-(--accent)"
		>
			{PERIODS.map(p => (
				<button
					key={p.id}
					type="button"
					data-pill-value={p.id}
					onClick={() => {
						setPeriod(p.id);
						localStorage.setItem("fracital:lastfm-period", p.id);
					}}
					className={`relative z-10 px-2.5 py-1 rounded-md text-xs font-semibold cursor-pointer duration-150 whitespace-nowrap ${
						period === p.id ? "text-white" : "text-(--text-secondary) hover:text-(--text-primary)"
					}`}
				>
					<HolyText text={p.label} />
				</button>
			))}
		</SlidingPillGroup>
	) : null;

	const showEmptyFilter = (what: string) => (
		<div className={`flex flex-col items-center justify-center py-12 px-6 rounded-xl border text-center gap-2 ${staticCard}`}>
			<MagnifyingGlassIcon className="size-8 text-(--text-tertiary)" />
			<HolyText as="p" className="text-sm font-semibold text-(--text-primary)" text={`No matching ${what}`} />
			<button type="button" onClick={() => setFilterQuery("")} className="mt-1 px-3 py-1.5 rounded-lg text-xs font-bold bg-(--accent) text-white cursor-pointer">
				<HolyText text="Clear Filter" />
			</button>
		</div>
	);

	return (
		<div className="max-w-6xl mx-auto pb-16 flex flex-col gap-5">
			{/* Top Header: Title + Last.fm/ListenBrainz Pill + Filter + Period */}
			<div className="flex flex-wrap items-center justify-between gap-3">
				<div className="flex flex-wrap items-center gap-2.5">
					<HolyText as="h1" className="text-2xl @tab-sm/tab:text-3xl font-bold text-(--text-primary)" text="My Music" />
					{username && (
						<span
							className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-bold border ${
								service === "listenbrainz"
									? "bg-[#eb743b]/15 border-[#eb743b]/30 text-[#f59767]"
									: "bg-[#d51007]/15 border-[#d51007]/30 text-[#ff6b63]"
							}`}
						>
							{service === "listenbrainz" ? <MusicalNoteIcon className="size-3.5" /> : <FontAwesomeIcon icon={faLastfm} className="size-3.5" />}
							<span>{service === "listenbrainz" ? username : `@${username}`}</span>
						</span>
					)}
				</div>

				<div className="flex flex-wrap items-center gap-2">
					<div
						className={`flex items-center gap-2 w-52 @tab-sm/tab:w-56 px-3 py-2 rounded-lg duration-150 ${
							dark ? "bg-[#ffffff0e] focus-within:inset-shadow-[0_0_0_1.5px_var(--accent)]" : "bg-[#00000010] focus-within:inset-shadow-[0_0_0_1.5px_var(--accent)]"
						}`}
					>
						<MagnifyingGlassIcon className="size-4 shrink-0 text-(--text-tertiary)" />
						{/* User's filter query: a form value. */}
						<input
							ref={filterInputRef}
							{...filterInputAttrs}
							type="text"
							value={filterQuery}
							onChange={e => setFilterQuery(e.target.value)}
							onKeyDown={e => {
								if (e.key === "Escape" && filterQuery) setFilterQuery("");
							}}
							className="min-w-0 flex-1 bg-transparent text-xs font-medium text-(--text-primary) outline-none"
						/>
						{filterQuery && (
							<button ref={clearFilterRef} {...clearFilterAttrs} type="button" onClick={() => setFilterQuery("")} className="shrink-0 rounded-full p-0.5 text-(--text-tertiary) hover:text-(--text-primary) cursor-pointer">
								<XMarkIcon className="size-3.5" />
							</button>
						)}
					</div>
					{periodControl}
				</div>
			</div>

			{/* Category Tabs */}
			<div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none]">
				{tabs.map(t => {
					const active = activeTab === t.id;
					return (
						<button
							key={t.id}
							type="button"
							onClick={() => setHubTab(t.id)}
							className={`shrink-0 flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold cursor-pointer duration-150 border ${
								active
									? "bg-(--accent) text-white border-(--accent)"
									: dark
										? "bg-[#ffffff0a] hover:bg-[#ffffff14] border-[#ffffff14] text-(--text-secondary) hover:text-(--text-primary)"
										: "bg-[#0000000a] hover:bg-[#00000014] border-[#00000014] text-(--text-secondary) hover:text-(--text-primary)"
							}`}
						>
							<HolyText text={t.label} />
							{t.count !== null && <span className={countBadge(active)}>{t.count}</span>}
						</button>
					);
				})}
			</div>

			{connectCard}

			{/* ==================== OVERVIEW TAB ==================== */}
			{activeTab === "overview" && (
				<div className="flex flex-col gap-6">
					{/* Quick Access Pin Grid */}
					<section className="flex flex-col gap-2.5">
						<div className="flex flex-wrap items-center justify-between gap-2">
							<HolyText as="h2" className="text-xs font-semibold uppercase tracking-wider text-(--text-tertiary)" text="Quick Access" />
							<div className="flex items-center gap-2">
								{me && (
									<button type="button" onClick={openNewPlaylist} className={secondaryBtn}>
										<PlusIcon className="size-3.5 stroke-current stroke-1" />
										<HolyText text="New Playlist" />
									</button>
								)}
								{uploads && (
									<button
										type="button"
										onClick={uploads.onGoToUpload}
										className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer duration-150"
									>
										<ArrowUpTrayIcon className="size-3.5" />
										<HolyText text="Upload Music" />
									</button>
								)}
							</div>
						</div>

						<div className="grid grid-cols-1 @tab-sm/tab:grid-cols-2 @tab-lg/tab:grid-cols-3 gap-2.5">
							{me && (
								<div onClick={() => onOpenPlaylist("liked")} className={`group flex items-center gap-3 p-2 rounded-xl border cursor-pointer duration-150 ${cardBorder}`}>
									<div className="relative size-12 rounded-lg overflow-hidden shrink-0 bg-linear-to-br from-[#ff3b5c] to-[#7b2ff7] flex items-center justify-center">
										<HeartIcon className="size-5 text-white" />
										<div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 flex items-center justify-center duration-150">
											<PlayIcon className="size-5 text-white" />
										</div>
									</div>
									<div className="min-w-0 flex-1">
										<HolyText as="div" className="text-sm font-bold text-(--text-primary) truncate" text="Liked Songs" />
										<div className="text-xs text-(--text-tertiary) truncate">{songCountLabel(likedCount)}</div>
									</div>
								</div>
							)}

							{me &&
								filteredPlaylists.slice(0, 3).map(p => (
									<div key={p.id} onClick={() => onOpenPlaylist(p.id)} className={`group flex items-center gap-3 p-2 rounded-xl border cursor-pointer duration-150 ${cardBorder}`}>
										<div className="relative size-12 rounded-lg overflow-hidden shrink-0">
											{renderPlaylistArt(p.artwork, "size-5")}
											<div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 flex items-center justify-center duration-150">
												<PlayIcon className="size-5 text-white" />
											</div>
										</div>
										<div className="min-w-0 flex-1">
											{/* Playlist name: user's own text. */}
											<div className="text-sm font-bold text-(--text-primary) truncate">{p.name}</div>
											<div className="text-xs text-(--text-tertiary) truncate">{songCountLabel(p.count)}</div>
										</div>
									</div>
								))}

							{uploads && (
								<div onClick={() => setHubTab("uploads")} className={`group flex items-center gap-3 p-2 rounded-xl border cursor-pointer duration-150 ${cardBorder}`}>
									<div className="flex items-center justify-center size-12 rounded-lg shrink-0 bg-linear-to-br from-[#f43f5e] to-[#fb923c] text-white">
										<ArrowUpTrayIcon className="size-5" />
									</div>
									<div className="min-w-0 flex-1">
										<HolyText as="div" className="text-sm font-bold text-(--text-primary) truncate" text="Your Uploads" />
										<div className="text-xs text-(--text-tertiary) truncate">
											{uploadTracks.length} <HolyText text={uploadTracks.length === 1 ? "local track" : "local tracks"} />
										</div>
									</div>
								</div>
							)}

							{username && (
								<div onClick={() => setHubTab("stats")} className={`group flex items-center gap-3 p-2 rounded-xl border cursor-pointer duration-150 ${cardBorder}`}>
									<div className="flex items-center justify-center size-12 rounded-lg shrink-0 bg-linear-to-br from-[#d51007] to-[#7f1d1d] text-white">
										<ChartBarIcon className="size-5" />
									</div>
									<div className="min-w-0 flex-1">
										<div className="text-sm font-bold text-(--text-primary) truncate">
											<HolyText text="Top Songs" /> ({periodLabel})
										</div>
										<div className="text-xs text-(--text-tertiary) truncate">
											{service === "listenbrainz" ? `ListenBrainz · ${username}` : `Last.fm · @${username}`}
										</div>
									</div>
								</div>
							)}
						</div>
					</section>

					{/* Side-by-side Top Songs + Your Uploads */}
					{(filteredTopTracks.length > 0 || (uploads && (filteredUploads.length > 0 || !q))) && (
						<div className={`grid gap-5 ${filteredTopTracks.length > 0 && uploads ? "grid-cols-1 @tab-lg/tab:grid-cols-2" : "grid-cols-1"}`}>
							{filteredTopTracks.length > 0 && (
								<section className="flex flex-col gap-2.5 min-w-0">
									<div className="flex items-center justify-between gap-2">
										<div className="flex items-center gap-2">
											<HolyText as="h2" className="text-base font-bold text-(--text-primary)" text="Your Top Songs" />
											<span className={countBadge(false)}>{periodLabel}</span>
										</div>
										<button type="button" onClick={() => onPlayList(filteredTopTracks, 0)} className={secondaryBtn}>
											<PlayIcon className="size-3.5" />
											<HolyText text="Play All" />
										</button>
									</div>
									<div className={`rounded-xl border overflow-hidden divide-y ${staticCard} ${rowDivider}`}>
										{filteredTopTracks.slice(0, 6).map((t, i, list) => renderTrackTableRow(t, i, list, { showRank: true, showYouPlays: true }))}
									</div>
								</section>
							)}

							{uploads && (
								<section className="flex flex-col gap-2.5 min-w-0">
									<div className="flex items-center justify-between gap-2">
										<div className="flex items-center gap-2">
											<HolyText as="h2" className="text-base font-bold text-(--text-primary)" text="Your Uploads" />
											<span className={countBadge(false)}>{uploadTracks.length}</span>
										</div>
										<div className="flex items-center gap-1.5">
											{filteredUploads.length > 0 && (
												<button type="button" onClick={uploads.onPlayAll} className={secondaryBtn}>
													<PlayIcon className="size-3.5" />
													<HolyText text="Play All" />
												</button>
											)}
											{filteredUploads.length > 6 && (
												<button type="button" onClick={() => setHubTab("uploads")} className="px-2 py-1 text-xs font-semibold text-(--accent) hover:underline cursor-pointer">
													<HolyText text="See all" />
												</button>
											)}
										</div>
									</div>

									{filteredUploads.length > 0 ? (
										<div className={`rounded-xl border overflow-hidden divide-y ${staticCard} ${rowDivider}`}>
											{filteredUploads.slice(0, 6).map((song, i) => renderUploadRow(song, i))}
										</div>
									) : q ? (
										showEmptyFilter("uploads")
									) : (
										<div className={`flex flex-col items-center justify-center py-10 px-5 rounded-xl border text-center gap-2.5 ${staticCard}`}>
											<MusicalNoteIcon className="size-8 text-(--text-tertiary)" />
											<HolyText as="p" className="text-xs text-(--text-secondary)" text="No local tracks uploaded yet." />
											<button
												type="button"
												onClick={uploads.onGoToUpload}
												className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer duration-150"
											>
												<ArrowUpTrayIcon className="size-3.5" />
												<HolyText text="Upload Music" />
											</button>
										</div>
									)}
								</section>
							)}
						</div>
					)}

					{/* Saved Songs preview */}
					{me && filteredSavedTracks.length > 0 && (
						<section className="flex flex-col gap-2.5">
							<div className="flex items-center justify-between gap-2">
								<div className="flex items-center gap-2">
									<HolyText as="h2" className="text-base font-bold text-(--text-primary)" text="Saved Songs" />
									<span className={countBadge(false)}>{filteredSavedTracks.length}</span>
								</div>
								<div className="flex items-center gap-2">
									<button type="button" onClick={() => onPlayList(filteredSavedTracks, 0)} className={secondaryBtn}>
										<PlayIcon className="size-3.5" />
										<HolyText text="Play All" />
									</button>
									{filteredSavedTracks.length > 6 && (
										<button type="button" onClick={() => setHubTab("songs")} className="px-2 py-1 text-xs font-semibold text-(--accent) hover:underline cursor-pointer">
											<HolyText text="See all" />
										</button>
									)}
								</div>
							</div>
							<div className={`rounded-xl border overflow-hidden divide-y ${staticCard} ${rowDivider}`}>
								{filteredSavedTracks.slice(0, 6).map((t, i, list) => renderTrackTableRow(t, i, list))}
							</div>
						</section>
					)}

					{/* Saved Albums & Singles preview */}
					{me && filteredSavedAlbums.length > 0 && (
						<section className="flex flex-col gap-2.5">
							<div className="flex items-center justify-between gap-2">
								<div className="flex items-center gap-2">
									<HolyText as="h2" className="text-base font-bold text-(--text-primary)" text="Saved Albums & Singles" />
									<span className={countBadge(false)}>{filteredSavedAlbums.length}</span>
								</div>
								{filteredSavedAlbums.length > 6 && (
									<button type="button" onClick={() => setHubTab("albums")} className="px-2 py-1 text-xs font-semibold text-(--accent) hover:underline cursor-pointer">
										<HolyText text="See all" />
									</button>
								)}
							</div>
							<div className="grid grid-cols-2 @tab-sm/tab:grid-cols-3 @tab-md/tab:grid-cols-4 @tab-lg/tab:grid-cols-6 gap-3">
								{filteredSavedAlbums.slice(0, 6).map(a =>
									renderAlbumCard({ title: a.title.replace(/\s*-\s*(Single|EP)\s*$/i, ""), artist: a.artist, artwork: a.artwork }, a.id)
								)}
							</div>
						</section>
					)}

					{/* Following preview */}
					{me && filteredFollowed.length > 0 && (
						<section className="flex flex-col gap-2.5">
							<div className="flex items-center justify-between gap-2">
								<div className="flex items-center gap-2">
									<HolyText as="h2" className="text-base font-bold text-(--text-primary)" text="Following" />
									<span className={countBadge(false)}>{filteredFollowed.length}</span>
								</div>
								{filteredFollowed.length > 6 && (
									<button type="button" onClick={() => setHubTab("artists")} className="px-2 py-1 text-xs font-semibold text-(--accent) hover:underline cursor-pointer">
										<HolyText text="See all" />
									</button>
								)}
							</div>
							<div className="grid grid-cols-2 @tab-sm/tab:grid-cols-3 @tab-md/tab:grid-cols-4 @tab-lg/tab:grid-cols-6 gap-3">
								{filteredFollowed.slice(0, 6).map(a => renderArtistCard({ name: a.name, picture: a.picture }, a.id))}
							</div>
						</section>
					)}
				</div>
			)}

			{/* ==================== PLAYLISTS TAB ==================== */}
			{activeTab === "playlists" && me && (
				<div className="grid grid-cols-2 @tab-sm/tab:grid-cols-3 @tab-md/tab:grid-cols-4 @tab-lg/tab:grid-cols-5 gap-3.5">
					{matches("liked songs") &&
						renderPlaylistCard(
							"liked",
							<div className="flex items-center justify-center size-full bg-linear-to-br from-[#ff3b5c] to-[#7b2ff7]">
								<HeartIcon className="size-12 text-white" />
							</div>,
							<HolyText text="Liked Songs" />,
							songCountLabel(likedCount),
							() => onOpenPlaylist("liked")
						)}
					{filteredPlaylists.map(p =>
						renderPlaylistCard(p.id, renderPlaylistArt(p.artwork, "size-10"), p.name, songCountLabel(p.count), () => onOpenPlaylist(p.id))
					)}
					<button
						type="button"
						onClick={openNewPlaylist}
						className={`flex flex-col items-center justify-center gap-2 p-6 rounded-xl border-2 border-dashed cursor-pointer duration-150 min-h-48 ${
							dark
								? "border-[#ffffff24] hover:border-(--accent) bg-[#ffffff04] hover:bg-(--accent)/10 text-(--text-secondary) hover:text-(--text-primary)"
								: "border-[#00000024] hover:border-(--accent) bg-[#00000004] hover:bg-(--accent)/10 text-(--text-secondary) hover:text-(--text-primary)"
						}`}
					>
						<PlusIcon className="size-8 text-(--text-tertiary)" />
						<HolyText as="span" className="text-sm font-bold" text="New Playlist" />
						<HolyText as="span" className="text-xs text-(--text-tertiary)" text="Make a playlist" />
					</button>
				</div>
			)}

			{/* ==================== SAVED SONGS TAB ==================== */}
			{activeTab === "songs" && me && (
				<section className="flex flex-col gap-3">
					<div className="flex items-center justify-between gap-2">
						<div className="flex items-center gap-2">
							<HolyText as="h2" className="text-base font-bold text-(--text-primary)" text="Saved Songs" />
							<span className={countBadge(false)}>{filteredSavedTracks.length}</span>
						</div>
						{filteredSavedTracks.length > 0 && (
							<button
								type="button"
								onClick={() => onPlayList(filteredSavedTracks, 0)}
								className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer duration-150"
							>
								<PlayIcon className="size-3.5" />
								<HolyText text="Play All" />
							</button>
						)}
					</div>
					{filteredSavedTracks.length > 0 ? (
						<div className={`rounded-xl border overflow-hidden divide-y ${staticCard} ${rowDivider}`}>
							{filteredSavedTracks.map((t, i, list) => renderTrackTableRow(t, i, list, { showRank: true }))}
						</div>
					) : q ? (
						showEmptyFilter("saved songs")
					) : (
						<div className={`flex flex-col items-center justify-center py-14 px-6 rounded-xl border text-center gap-2 ${staticCard}`}>
							<MusicalNoteIcon className="size-9 text-(--text-tertiary)" />
							<HolyText as="h3" className="text-sm font-bold text-(--text-primary)" text="No saved songs yet" />
							<HolyText as="p" className="text-xs text-(--text-secondary)" text="Save songs while browsing to keep them here." />
						</div>
					)}
				</section>
			)}

			{/* ==================== ALBUMS TAB ==================== */}
			{activeTab === "albums" && me && (
				<section className="flex flex-col gap-3">
					{filteredSavedAlbums.length > 0 ? (
						<div className="grid grid-cols-2 @tab-sm/tab:grid-cols-3 @tab-md/tab:grid-cols-4 @tab-lg/tab:grid-cols-5 gap-3.5">
							{filteredSavedAlbums.map(a =>
								renderAlbumCard({ title: a.title.replace(/\s*-\s*(Single|EP)\s*$/i, ""), artist: a.artist, artwork: a.artwork }, a.id)
							)}
						</div>
					) : q ? (
						showEmptyFilter("albums")
					) : (
						<div className={`flex flex-col items-center justify-center py-14 px-6 rounded-xl border text-center gap-2 ${staticCard}`}>
							<MusicalNoteIcon className="size-9 text-(--text-tertiary)" />
							<HolyText as="h3" className="text-sm font-bold text-(--text-primary)" text="No saved albums yet" />
							<HolyText as="p" className="text-xs text-(--text-secondary)" text="Albums and singles you save will appear here." />
						</div>
					)}
				</section>
			)}

			{/* ==================== FOLLOWING TAB ==================== */}
			{activeTab === "artists" && me && (
				<section className="flex flex-col gap-3">
					{filteredFollowed.length > 0 ? (
						<div className="grid grid-cols-2 @tab-sm/tab:grid-cols-3 @tab-md/tab:grid-cols-4 @tab-lg/tab:grid-cols-6 gap-3.5">
							{filteredFollowed.map(a => renderArtistCard({ name: a.name, picture: a.picture }, a.id))}
						</div>
					) : q ? (
						showEmptyFilter("artists")
					) : (
						<div className={`flex flex-col items-center justify-center py-14 px-6 rounded-xl border text-center gap-2 ${staticCard}`}>
							<UserCircleIcon className="size-9 text-(--text-tertiary)" />
							<HolyText as="h3" className="text-sm font-bold text-(--text-primary)" text="Not following any artists yet" />
							<HolyText as="p" className="text-xs text-(--text-secondary)" text="Follow artists to keep track of them and personalize Browse." />
						</div>
					)}
				</section>
			)}

			{/* ==================== UPLOADS TAB ==================== */}
			{activeTab === "uploads" && uploads && (
				<section className="flex flex-col gap-3">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<div className="flex items-center gap-2">
							<HolyText as="h2" className="text-base font-bold text-(--text-primary)" text="Your Uploads" />
							<span className={countBadge(false)}>{filteredUploads.length}</span>
						</div>
						<div className="flex items-center gap-2">
							{filteredUploads.length > 0 && (
								<button type="button" onClick={uploads.onPlayAll} className={secondaryBtn}>
									<PlayIcon className="size-3.5" />
									<HolyText text="Play All" />
								</button>
							)}
							<button
								type="button"
								onClick={uploads.onGoToUpload}
								className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer duration-150"
							>
								<ArrowUpTrayIcon className="size-3.5" />
								<HolyText text="Upload Music" />
							</button>
						</div>
					</div>
					{filteredUploads.length > 0 ? (
						<div className={`rounded-xl border overflow-hidden divide-y ${staticCard} ${rowDivider}`}>
							{filteredUploads.map((song, i) => renderUploadRow(song, i))}
						</div>
					) : q ? (
						showEmptyFilter("uploads")
					) : (
						<div className={`flex flex-col items-center justify-center py-14 px-6 rounded-xl border text-center gap-3 ${staticCard}`}>
							<ArrowUpTrayIcon className="size-9 text-(--text-tertiary)" />
							<div className="flex flex-col gap-1">
								<HolyText as="h3" className="text-sm font-bold text-(--text-primary)" text="No uploads yet" />
								<HolyText as="p" className="text-xs text-(--text-secondary)" text="Import MP3, FLAC, WAV, OGG, or M4A tracks into your personal library." />
							</div>
							<button
								type="button"
								onClick={uploads.onGoToUpload}
								className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer duration-150"
							>
								<ArrowUpTrayIcon className="size-3.5" />
								<HolyText text="Upload Music" />
							</button>
						</div>
					)}
				</section>
			)}

			{/* ==================== LISTENING STATS TAB ==================== */}
			{activeTab === "stats" && username && (
				<div className="flex flex-col gap-6">
					{/* Summary Stat Cards */}
					<div className="grid grid-cols-2 @tab-lg/tab:grid-cols-4 gap-3">
						<div className={`p-3.5 rounded-xl border ${staticCard}`}>
							<HolyText as="div" className="text-[11px] font-semibold uppercase tracking-wider text-(--text-tertiary)" text="Loved Tracks" />
							<div className="mt-1 text-xl font-bold text-(--text-primary) tabular-nums">{data.loved ? formatCount(data.loved.total) : "—"}</div>
						</div>
						<div className={`p-3.5 rounded-xl border ${staticCard}`}>
							<HolyText as="div" className="text-[11px] font-semibold uppercase tracking-wider text-(--text-tertiary)" text="Top Songs" />
							<div className="mt-1 text-xl font-bold text-(--text-primary) tabular-nums">{topTracks.length}</div>
						</div>
						<div className={`p-3.5 rounded-xl border ${staticCard}`}>
							<HolyText as="div" className="text-[11px] font-semibold uppercase tracking-wider text-(--text-tertiary)" text="Top Artists" />
							<div className="mt-1 text-xl font-bold text-(--text-primary) tabular-nums">{topArtists.length}</div>
						</div>
						<div className={`p-3.5 rounded-xl border ${staticCard}`}>
							<HolyText as="div" className="text-[11px] font-semibold uppercase tracking-wider text-(--text-tertiary)" text="Top Albums" />
							<div className="mt-1 text-xl font-bold text-(--text-primary) tabular-nums">{topAlbums.length}</div>
						</div>
					</div>

					{/* Top Songs */}
					{filteredTopTracks.length > 0 && (
						<section className="flex flex-col gap-2.5">
							<div className="flex items-center justify-between gap-2">
								<div className="flex items-center gap-2">
									<HolyText as="h2" className="text-base font-bold text-(--text-primary)" text="Your Top Songs" />
									<span className={countBadge(false)}>{periodLabel}</span>
								</div>
								<button type="button" onClick={() => onPlayList(filteredTopTracks, 0)} className={secondaryBtn}>
									<PlayIcon className="size-3.5" />
									<HolyText text="Play All" />
								</button>
							</div>
							<div className={`rounded-xl border overflow-hidden divide-y ${staticCard} ${rowDivider}`}>
								{filteredTopTracks.slice(0, 15).map((t, i, list) => renderTrackTableRow(t, i, list, { showRank: true, showYouPlays: true }))}
							</div>
						</section>
					)}

					{/* Top Artists */}
					{filteredTopArtists.length > 0 && (
						<section className="flex flex-col gap-2.5">
							<div className="flex items-center gap-2">
								<HolyText as="h2" className="text-base font-bold text-(--text-primary)" text="Your Top Artists" />
								<span className={countBadge(false)}>{periodLabel}</span>
							</div>
							<div className="grid grid-cols-2 @tab-sm/tab:grid-cols-3 @tab-md/tab:grid-cols-4 @tab-lg/tab:grid-cols-6 gap-3">
								{filteredTopArtists.map(a =>
									renderArtistCard(
										a,
										a.name,
										a.userPlays ? (
											<span className="tabular-nums">
												{formatCount(a.userPlays)} <HolyText text="plays" />
											</span>
										) : undefined
									)
								)}
							</div>
						</section>
					)}

					{/* Top Albums */}
					{filteredTopAlbums.length > 0 && (
						<section className="flex flex-col gap-2.5">
							<div className="flex items-center gap-2">
								<HolyText as="h2" className="text-base font-bold text-(--text-primary)" text="Your Top Albums" />
								<span className={countBadge(false)}>{periodLabel}</span>
							</div>
							<div className="grid grid-cols-2 @tab-sm/tab:grid-cols-3 @tab-md/tab:grid-cols-4 @tab-lg/tab:grid-cols-6 gap-3">
								{filteredTopAlbums.map(a => renderAlbumCard(a, `${a.artist}|${a.title}`))}
							</div>
						</section>
					)}

					{/* Loved on Last.fm / ListenBrainz */}
					{filteredLovedTracks.length > 0 && (
						<section className="flex flex-col gap-2.5">
							<div className="flex items-center justify-between gap-2">
								<div className="flex items-center gap-2">
									<HolyText as="h2" className="text-base font-bold text-(--text-primary)" text={service === "listenbrainz" ? "Loved on ListenBrainz" : "Loved on Last.fm"} />
									{data.loved && <span className={countBadge(false)}>{formatCount(data.loved.total)}</span>}
								</div>
								<button type="button" onClick={() => onPlayList(filteredLovedTracks, 0)} className={secondaryBtn}>
									<PlayIcon className="size-3.5" />
									<HolyText text="Play All" />
								</button>
							</div>
							<div className={`rounded-xl border overflow-hidden divide-y ${staticCard} ${rowDivider}`}>
								{filteredLovedTracks.slice(0, 12).map((t, i, list) => renderTrackTableRow(t, i, list))}
							</div>
						</section>
					)}
				</div>
			)}
		</div>
	);
};

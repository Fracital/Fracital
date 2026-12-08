import { useEffect, useLayoutEffect, useState, useRef } from "react";
import { Slider } from "../components/common/Slider";
import { SlidingPillGroup } from "../components/common/SlidingPillGroup";
import { ArtistLinks, TitleLink } from "../components/ArtistLinks";
import { createPortal } from "react-dom";
import { ChevronLeftIcon, ChevronRightIcon, XMarkIcon } from "@heroicons/react/24/solid";
import { useMusicStore, useSettingsStore, useTabsStore } from "../store";
import { getPageFromUrl, updatePageTab } from "../libs/aboutPages";
import { ArrowTopRightOnSquareIcon, BarsArrowUpIcon, FilmIcon, PlayIcon, PlusIcon, QueueListIcon, MusicalNoteIcon, ChartBarIcon, RadioIcon, AdjustmentsHorizontalIcon, EllipsisHorizontalIcon, UserIcon } from "@heroicons/react/24/solid";
import {
	ArrowDownTrayIcon,
	FireIcon,
	HandThumbDownIcon as HandThumbDownOutlineIcon,
	HandThumbUpIcon as HandThumbUpOutlineIcon,
	HeartIcon as HeartOutlineIcon,
	LinkIcon as LinkChainIcon,
	MagnifyingGlassMinusIcon,
	MagnifyingGlassPlusIcon,
	Squares2X2Icon,
} from "@heroicons/react/24/outline";
import { createId } from "@paralleldrive/cuid2";
import {
	searchTracks,
	getAlbum,
	getArtist,
	getCharts,
	warmStream,
	warmVideoStream,
	formatDuration,
	trackToFracital,
	musicVideoToFracital,
	artworkHighRes,
	cleanAlbumTitle,
	splitArtistCredit,
	getMusicApiConfig,
	getArtistExtras,
	getArtistMusicVideos,
	getAlbumInfo,
	type AlbumInfo,
	type ArtistMusicVideo,
	library,
	formatCount,
	type ArtistExtras,
	type ArtistLinkKind,
	type MusicTrack,
	type MusicAlbum,
	type MusicArtist,
	type AlbumDetail,
	type ArtistDetail,
} from "../libs/music-service";
import { ContextMenu, type MenuItem } from "../components/ContextMenu";
import { ArtistMusicVideosShelf } from "../components/ArtistMusicVideos";
import { Shelf } from "../components/Shelf";
import { PlayCount } from "../components/PlayCount";
import { startRadio, useRadioStore } from "../libs/radio";
import { isPlayerUrl, openMusicPlayer } from "../libs/playback";
import { FONT_STACK, TEXT_STACK, getArtistProfile, loadArtistFont, loadTextFont, panel, type ArtistPick, type ArtistProfile } from "../libs/artistPanel";
import { getMe } from "../libs/auth";
import { AlbumView } from "./AlbumView";
import { YourLibrary, type MyMusicUploads } from "./YourLibrary";
import { loadMusicSearchRecents, MusicSearchBar, type MusicSearchRecent, MusicSearchView, pushMusicSearchRecent, saveMusicSearchRecents, SearchAlbumCard } from "./MusicSearch";
import { ensureSavedLoaded, useSavedStore } from "../libs/savedLibrary";
import { songKey, useLastfmStore } from "../libs/lastfmState";
import { CheckBadgeIcon, CheckIcon, GlobeAltIcon, HandThumbDownIcon, HandThumbUpIcon, HeartIcon, ListBulletIcon } from "@heroicons/react/24/solid";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { portalTarget } from "../libs/cloak";
import { AddToPlaylistButton, PlaylistNameDialog, usePlaylistMenu } from "../components/PlaylistMenu";
import { useModal } from "../components/Modal/ModalContext";
import { HolyDynamic, HolyRich } from "../components/common/HolyRich";
import { HolyText } from "../components/common/HolyText";
import { deletePlaylist, ensurePlaylistsLoaded, isDisliked, isLiked, removeFromPlaylist, toggleDislike, toggleLike, usePlaylistStore } from "../libs/playlists";
import { faApple, faBandcamp, faDeezer, faFacebook, faInstagram, faSoundcloud, faSpotify, faTidal, faTiktok, faXTwitter, faYoutube, type IconDefinition } from "@fortawesome/free-brands-svg-icons";

type Page = "home" | "search" | "album" | "artist" | "playlist";

const LINK_ICONS: Partial<Record<ArtistLinkKind, IconDefinition>> = {
	instagram: faInstagram,
	spotify: faSpotify,
	youtube: faYoutube,
	tidal: faTidal,
	apple: faApple,
	soundcloud: faSoundcloud,
	x: faXTwitter,
	tiktok: faTiktok,
	facebook: faFacebook,
	bandcamp: faBandcamp,
	deezer: faDeezer,
};

const LINK_LABELS: Record<ArtistLinkKind, string> = {
	instagram: "Instagram",
	spotify: "Spotify",
	youtube: "YouTube",
	tidal: "TIDAL",
	apple: "Apple Music",
	soundcloud: "SoundCloud",
	x: "X",
	tiktok: "TikTok",
	facebook: "Facebook",
	bandcamp: "Bandcamp",
	deezer: "Deezer",
	website: "Website",
};

const LinkIcon = ({ kind, small }: { kind: ArtistLinkKind; small?: boolean }) => {
	const icon = LINK_ICONS[kind];
	const size = small ? "size-4" : "size-5";
	return icon ? <FontAwesomeIcon icon={icon} className={size} /> : <GlobeAltIcon className={size} />;
};

const ShuffleIcon = ({ className = "size-4" }: { className?: string }) => (
	<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
		<path d="M16 3h5v5" />
		<path d="M4 20L21 3" />
		<path d="M21 16v5h-5" />
		<path d="M15 15l6 6" />
		<path d="M4 4l5 5" />
	</svg>
);

const URL_SPLIT_RE = /(https?:\/\/[^\s<>()]+[^\s<>().,!?;:'"])/gi;

/** Renders artist announcement/bio text with clickable underlined links that open in a new tab. */
const LinkifiedText = ({ text, onOpenUrl }: { text: string; onOpenUrl: (url: string) => void }) => {
	const parts = text.split(URL_SPLIT_RE);
	return (
		<>
			{parts.map((part, i) =>
				i % 2 === 1 ? (
					<button
						key={i}
						type="button"
						className="inline text-sky-400 underline decoration-sky-400/70 underline-offset-2 hover:text-sky-300 cursor-pointer break-all text-left"
						onClick={e => {
							e.stopPropagation();
							onOpenUrl(part);
						}}
					>
						{part}
					</button>
				) : (
					<span key={i}>{part}</span>
				),
			)}
		</>
	);
};

/**
 * A one-line heading that shrinks its font size (max → min px) to fit its container, so wide
 * custom fonts and long names show in full; only truncates if it still overflows at min.
 */
/**
 * Whether a one-line heading's text is wider than its box. Fractional: scrollWidth and clientWidth round to whole
 * pixels, so text a fraction of a pixel too wide counted as fitting while the ellipsis already cut it.
 */
const overflows = (el: HTMLElement) => {
	const range = document.createRange();
	range.selectNodeContents(el);
	const text = range.getBoundingClientRect().width;
	const box = el.getBoundingClientRect().width;
	const css = getComputedStyle(el);
	const inner = box - (Number.parseFloat(css.paddingLeft) || 0) - (Number.parseFloat(css.paddingRight) || 0) - (Number.parseFloat(css.borderLeftWidth) || 0) - (Number.parseFloat(css.borderRightWidth) || 0);
	return text > inner + 0.01;
};

const FitTitle = ({ children, className = "", style, max, min }: { children: React.ReactNode; className?: string; style?: React.CSSProperties; max: number; min: number }) => {
	const ref = useRef<HTMLHeadingElement>(null);
	const [size, setSize] = useState(max);
	// Before paint, so the name never shows a frame at the wrong size.
	useLayoutEffect(() => {
		const el = ref.current;
		const row = el?.parentElement;
		if (!el || !row) return;
		/**
		 * Measured against the row, never against the heading's own current size: sizing it changes its height and
		 * its truncation, and fitting to that flipped between too big (cut off) and fitted on some widths.
		 */
		let lastWidth = -1;
		const fit = (force = false) => {
			const width = row.clientWidth;
			if (!width || (!force && width === lastWidth)) return; // hidden tab, or only the height changed
			lastWidth = width;
			const rowStyle = getComputedStyle(row);
			const gap = Number.parseFloat(rowStyle.columnGap) || 0;
			const others = [...row.children].filter(c => c !== el).reduce((sum, c) => sum + (c as HTMLElement).offsetWidth + gap, 0);
			const room = width - (Number.parseFloat(rowStyle.paddingLeft) || 0) - (Number.parseFloat(rowStyle.paddingRight) || 0) - others;
			// The name's full width at the largest size (text width grows in step with the font size).
			const prev = { fontSize: el.style.fontSize, width: el.style.width, flex: el.style.flex };
			el.style.fontSize = `${max}px`;
			el.style.width = "max-content";
			el.style.flex = "none";
			const natural = el.scrollWidth;
			el.style.fontSize = prev.fontSize;
			el.style.width = prev.width;
			el.style.flex = prev.flex;
			let next = natural <= room ? max : Math.max(min, Math.floor((max * room) / natural));
			// The estimate can be a pixel or two off (text doesn't scale exactly with the size): check the name as it
			// really lays out in the row, and step down while it's still cut off.
			el.style.fontSize = `${next}px`;
			while (next > min && overflows(el)) {
				next -= 1;
				el.style.fontSize = `${next}px`;
			}
			el.style.fontSize = prev.fontSize;
			setSize(current => (current === next ? current : next));
		};
		fit(true);
		const ro = new ResizeObserver(() => fit());
		ro.observe(row);
		// The logo and badge beside it take their width when they load or appear: the room changes with them.
		const besides = new ResizeObserver(() => fit(true));
		for (const other of row.children) if (other !== el) besides.observe(other);
		const added = new MutationObserver(() => {
			besides.disconnect();
			for (const other of row.children) if (other !== el) besides.observe(other);
			fit(true);
		});
		added.observe(row, { childList: true });
		// A font that finishes loading changes the name's width: measure again.
		const refit = () => fit(true);
		if (style?.fontFamily) void document.fonts.load(`${max}px ${style.fontFamily}`, String(children)).then(refit, () => {});
		void document.fonts.ready.then(refit);
		document.fonts.addEventListener?.("loadingdone", refit);
		return () => {
			ro.disconnect();
			besides.disconnect();
			added.disconnect();
			document.fonts.removeEventListener?.("loadingdone", refit);
		};
	}, [children, max, min, style?.fontFamily]);
	return (
		// The clip box (truncate) gets room around the line, so descenders, accents and the last letter's overhang aren't
		// cut off by a 1em line height; the negative margin keeps the row as tall as before.
		<h1 ref={ref} className={`min-w-0 truncate ${className}`} style={{ ...style, fontSize: size, paddingBlock: "0.14em", marginBlock: "-0.14em", paddingInlineEnd: "0.06em" }}>
			{children}
		</h1>
	);
};

/** Full-size album art over the page using the unified atmospheric lightbox; click backdrop or press Esc to close. */
const ArtworkLightbox = ({ src, title, onClose }: { src: string; title: string; onClose: () => void }) => (
	<MediaModal title={title} photos={[]} covers={[{ src, label: title }]} index={0} onIndex={() => onClose()} onClose={onClose} single />
);

type MediaItem = { src: string; label: string };
type MediaFilter = "all" | "photo" | "release";

/**
 * Full-screen atmospheric gallery & lightbox for artist photos and release covers.
 * Lightbox supports artwork-tinted backdrop, click/key zoom + drag pan, copy/download,
 * ←/→ navigation, Esc to go back/close, and a clean borderless thumbnail filmstrip.
 */
const MediaModal = ({
	title,
	titleFont,
	photos,
	covers,
	index,
	onIndex,
	onClose,
	single = false,
}: {
	title: string;
	titleFont?: string;
	photos: MediaItem[];
	covers: MediaItem[];
	index: number | null;
	onIndex: (i: number | null) => void;
	onClose: () => void;
	single?: boolean;
}) => {
	const all = [...photos, ...covers];
	const current = index !== null ? all[index] : null;
	const currentKind: "photo" | "release" = index !== null && index < photos.length ? "photo" : "release";
	const ambientSrc = current?.src || photos[0]?.src || covers[0]?.src;

	const [entered, setEntered] = useState(false);
	const [closing, setClosing] = useState(false);
	const closingRef = useRef(false);
	const closeTimer = useRef<number>(0);
	const [slideDir, setSlideDir] = useState<-1 | 0 | 1>(0);
	const [zoomed, setZoomed] = useState(false);
	const [pan, setPan] = useState({ x: 0, y: 0 });
	const [dragging, setDragging] = useState(false);
	const dragState = useRef<{ active: boolean; moved: boolean; startX: number; startY: number; origX: number; origY: number }>({
		active: false,
		moved: false,
		startX: 0,
		startY: 0,
		origX: 0,
		origY: 0,
	});
	const [filter, setFilter] = useState<MediaFilter>("all");
	const [toast, setToast] = useState<string | null>(null);
	const toastTimer = useRef<number>(0);
	const stripRefs = useRef<(HTMLButtonElement | null)[]>([]);

	// Animate in on the frame after mount so CSS transitions run instead of snapping.
	useEffect(() => {
		let raf2 = 0;
		const raf1 = requestAnimationFrame(() => {
			raf2 = requestAnimationFrame(() => setEntered(true));
		});
		return () => {
			cancelAnimationFrame(raf1);
			cancelAnimationFrame(raf2);
		};
	}, []);

	const requestClose = () => {
		if (closingRef.current) return;
		closingRef.current = true;
		setClosing(true);
		window.clearTimeout(closeTimer.current);
		closeTimer.current = window.setTimeout(() => onClose(), 210);
	};

	const stepTo = (next: number | null, dir: -1 | 0 | 1 = 0) => {
		setSlideDir(dir);
		onIndex(next);
	};

	const notify = (msg: string) => {
		setToast(msg);
		window.clearTimeout(toastTimer.current);
		toastTimer.current = window.setTimeout(() => setToast(null), 1500);
	};

	useEffect(
		() => () => {
			window.clearTimeout(toastTimer.current);
			window.clearTimeout(closeTimer.current);
		},
		[],
	);

	// Reset zoom & pan whenever the active item or mode changes, and keep the active thumb centered.
	useEffect(() => {
		setZoomed(false);
		setPan({ x: 0, y: 0 });
		if (index !== null && !single) {
			stripRefs.current[index]?.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
		}
	}, [index, single]);

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				e.stopPropagation();
				if (zoomed) {
					setZoomed(false);
					setPan({ x: 0, y: 0 });
				} else if (index !== null && !single) {
					stepTo(null, 0);
				} else {
					requestClose();
				}
			} else if (index !== null && !single && all.length > 1 && e.key === "ArrowRight") {
				stepTo((index + 1) % all.length, 1);
			} else if (index !== null && !single && all.length > 1 && e.key === "ArrowLeft") {
				stepTo((index - 1 + all.length) % all.length, -1);
			} else if (index !== null && (e.key === "z" || e.key === "Z")) {
				setZoomed(z => {
					if (z) setPan({ x: 0, y: 0 });
					return !z;
				});
			}
		};
		window.addEventListener("keydown", onKey, true);
		return () => window.removeEventListener("keydown", onKey, true);
	}, [index, all.length, onIndex, onClose, single, zoomed]);

	const toggleZoom = () => {
		setZoomed(z => {
			if (z) setPan({ x: 0, y: 0 });
			return !z;
		});
	};

	const copyImageUrl = async () => {
		if (!current) return;
		try {
			await navigator.clipboard.writeText(current.src);
			notify("Link copied");
		} catch {
			notify("Could not copy link");
		}
	};

	const downloadImage = async () => {
		if (!current) return;
		const slug = (current.label || title || "image").replace(/[^a-z0-9-_]+/gi, "-").replace(/^-|-$/g, "").toLowerCase() || "image";
		try {
			const res = await fetch(current.src);
			if (!res.ok) throw new Error("fetch failed");
			const blob = await res.blob();
			const ext = blob.type.includes("png") ? "png" : blob.type.includes("webp") ? "webp" : "jpg";
			const url = URL.createObjectURL(blob);
			const a = document.createElement("a");
			a.href = url;
			a.download = `${slug}.${ext}`;
			a.click();
			setTimeout(() => URL.revokeObjectURL(url), 1000);
			notify("Download started");
		} catch {
			window.open(current.src, "_blank", "noopener,noreferrer");
		}
	};

	const onStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
		if (!zoomed) return;
		e.currentTarget.setPointerCapture(e.pointerId);
		dragState.current = { active: true, moved: false, startX: e.clientX, startY: e.clientY, origX: pan.x, origY: pan.y };
		setDragging(true);
	};

	const onStagePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
		if (!dragState.current.active) return;
		const dx = e.clientX - dragState.current.startX;
		const dy = e.clientY - dragState.current.startY;
		if (Math.abs(dx) > 4 || Math.abs(dy) > 4) dragState.current.moved = true;
		setPan({ x: dragState.current.origX + dx, y: dragState.current.origY + dy });
	};

	const onStagePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
		if (!dragState.current.active) return;
		if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
		dragState.current.active = false;
		setDragging(false);
	};

	const onStageClick = (e: React.MouseEvent) => {
		e.stopPropagation();
		if (dragState.current.moved) {
			dragState.current.moved = false;
			return;
		}
		toggleZoom();
	};

	const hasBoth = photos.length > 0 && covers.length > 0;
	const showPhotos = photos.length > 0 && (filter === "all" || filter === "photo");
	const showReleases = covers.length > 0 && (filter === "all" || filter === "release");

	// Alternating portrait/landscape editorial spans for the Photos masonry grid.
	const photoSpan = (i: number) => {
		const mod = i % 6;
		return mod === 0 || mod === 3 || mod === 4 ? "row-span-2" : "row-span-1";
	};

	const visible = entered && !closing;
	const slideAnim = slideDir === 1 ? "media-slide-next" : slideDir === -1 ? "media-slide-prev" : "media-slide-in";

	return createPortal(
		<div
			className={`fixed inset-0 z-[1000] flex flex-col bg-[#0d0d11]/95 text-white select-none overflow-hidden transition-opacity duration-200 ease-out ${visible ? "opacity-100" : "opacity-0 pointer-events-none"}`}
			onMouseDown={e => e.target === e.currentTarget && (index !== null && !single ? stepTo(null, 0) : requestClose())}
		>
			{/* Dynamic artwork-tinted atmospheric backdrop */}
			<div className={`pointer-events-none select-none absolute inset-0 overflow-hidden transition-opacity duration-300 ${visible ? "opacity-100" : "opacity-0"}`}>
				{ambientSrc && <img key={ambientSrc} src={ambientSrc} alt="" aria-hidden="true" className="size-full object-cover scale-110 blur-3xl saturate-150 opacity-38 media-slide-in" />}
				<div
					className="absolute inset-0"
					style={{
						background: "radial-gradient(circle at 50% 42%, rgba(12,12,16,0.36) 0%, rgba(10,10,14,0.88) 100%)",
					}}
				/>
			</div>

			{current ? (
				<div className="relative z-10 flex flex-col h-full">
					{/* Floating frosted top bar */}
					<div
						className={`flex items-center justify-between gap-3 px-4 sm:px-6 py-4 shrink-0 transition-all duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${
							visible ? "opacity-100 translate-y-0" : "opacity-0 -translate-y-3"
						}`}
					>
						<div className="flex items-center gap-3 min-w-0">
							{!single && (
								<button
									type="button"
									className="flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold bg-white/12 hover:bg-white/22 backdrop-blur-md border border-white/10 cursor-pointer duration-150 shrink-0"
									onClick={() => stepTo(null, 0)}
								>
									<Squares2X2Icon className="size-3.5" />
									<HolyText text="All Media" />
								</button>
							)}
							<div className="flex flex-col min-w-0">
								<div className="flex items-center gap-2 min-w-0">
									<span className="text-lg sm:text-xl font-extrabold leading-tight truncate" style={{ fontFamily: titleFont }}>
										{title}
									</span>
									<span className="px-2 py-0.5 rounded-full text-xs font-semibold bg-white/14 text-white/85 shrink-0">
										<HolyText text={currentKind === "photo" ? "Photo" : "Release"} />
									</span>
								</div>
								<span className="text-xs text-white/60 truncate">
									{single ? (
										current.label
									) : (
										<HolyRich as="span">
											<HolyDynamic>{index! + 1}</HolyDynamic> of <HolyDynamic>{all.length}</HolyDynamic>
											{current.label ? (
												<>
													{" · "}
													<HolyDynamic>{current.label}</HolyDynamic>
												</>
											) : null}
										</HolyRich>
									)}
								</span>
							</div>
						</div>

						{/* Frosted action pill toolbar */}
						<div className="flex items-center gap-1 p-1 rounded-full bg-white/10 backdrop-blur-md border border-white/10 shrink-0">
							{/* Plain title: accessible shortcut hint for zoom toggle. */}
							<button
								type="button"
								title={zoomed ? "Reset zoom (Z)" : "Zoom in (Z)"}
								className="flex items-center gap-1 px-2.5 py-1.5 rounded-full text-xs font-semibold hover:bg-white/15 cursor-pointer duration-150"
								onClick={toggleZoom}
							>
								{zoomed ? <MagnifyingGlassMinusIcon className="size-3.5" /> : <MagnifyingGlassPlusIcon className="size-3.5" />}
								<span>{zoomed ? "2x" : "1x"}</span>
							</button>
							{/* Plain title: the icon button's only accessible name. */}
							<button type="button" title="Copy image link" className="p-1.5 rounded-full hover:bg-white/15 cursor-pointer duration-150" onClick={() => void copyImageUrl()}>
								<LinkChainIcon className="size-4" />
							</button>
							{/* Plain title: the icon button's only accessible name. */}
							<button type="button" title="Download image" className="p-1.5 rounded-full hover:bg-white/15 cursor-pointer duration-150" onClick={() => void downloadImage()}>
								<ArrowDownTrayIcon className="size-4" />
							</button>
							<span className="w-px h-4 bg-white/15 mx-0.5" />
							{/* Plain title: the icon button's only accessible name. */}
							<button type="button" title="Close (Esc)" className="p-1.5 rounded-full hover:bg-white/20 cursor-pointer duration-150" onClick={requestClose}>
								<XMarkIcon className="size-4" />
							</button>
						</div>
					</div>

					{/* Main image stage */}
					<div
						className="relative flex-1 min-h-0 flex items-center justify-center px-14 sm:px-20 pb-3 overflow-hidden"
						onMouseDown={e => e.target === e.currentTarget && (single ? requestClose() : stepTo(null, 0))}
					>
						{!single && all.length > 1 && (
							<>
								{/* Plain title: the icon button's only accessible name. */}
								<button
									type="button"
									className={`absolute left-3 sm:left-6 top-1/2 -translate-y-1/2 z-20 flex items-center justify-center size-10 rounded-full bg-white/12 hover:bg-white/24 backdrop-blur-md border border-white/15 shadow-lg cursor-pointer transition-all duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${
										visible ? "opacity-100 translate-x-0" : "opacity-0 -translate-x-3"
									}`}
									title="Previous (←)"
									onClick={() => stepTo((index! - 1 + all.length) % all.length, -1)}
								>
									<ChevronLeftIcon className="size-5" />
								</button>
								{/* Plain title: the icon button's only accessible name. */}
								<button
									type="button"
									className={`absolute right-3 sm:right-6 top-1/2 -translate-y-1/2 z-20 flex items-center justify-center size-10 rounded-full bg-white/12 hover:bg-white/24 backdrop-blur-md border border-white/15 shadow-lg cursor-pointer transition-all duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${
										visible ? "opacity-100 translate-x-0" : "opacity-0 translate-x-3"
									}`}
									title="Next (→)"
									onClick={() => stepTo((index! + 1) % all.length, 1)}
								>
									<ChevronRightIcon className="size-5" />
								</button>
							</>
						)}

						<div
							className={`relative flex items-center justify-center max-w-full max-h-full transition-all duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${
								visible ? "opacity-100 scale-100 translate-y-0" : "opacity-0 scale-[0.93] translate-y-3"
							} ${zoomed ? (dragging ? "cursor-grabbing" : "cursor-grab") : "cursor-zoom-in"}`}
							onPointerDown={onStagePointerDown}
							onPointerMove={onStagePointerMove}
							onPointerUp={onStagePointerUp}
							onPointerCancel={onStagePointerUp}
							onClick={onStageClick}
						>
							<div key={current.src} className={`flex items-center justify-center max-w-full max-h-full ${slideAnim}`}>
								<img
									src={current.src}
									alt={current.label}
									draggable={false}
									className="max-w-full max-h-[calc(100dvh-190px)] rounded-2xl object-contain shadow-2xl ring-1 ring-white/15"
									style={{
										transform: zoomed ? `translate3d(${pan.x}px, ${pan.y}px, 0) scale(1.85)` : "translate3d(0, 0, 0) scale(1)",
										transition: dragging ? "none" : "transform 240ms cubic-bezier(0.22, 1, 0.36, 1)",
									}}
								/>
							</div>
						</div>

						{toast && (
							<div className="media-toast-in pointer-events-none absolute bottom-4 left-1/2 -translate-x-1/2 px-3.5 py-1.5 rounded-full text-xs font-semibold bg-black/75 border border-white/15 backdrop-blur-md shadow-lg">
								<HolyText text={toast} />
							</div>
						)}
					</div>

					{/* Bottom filmstrip selector (clean floating thumbnails — no background or border) */}
					{!single && all.length > 1 && (
						<div
							className={`shrink-0 flex justify-center px-4 pb-5 transition-all duration-300 delay-75 ease-[cubic-bezier(0.22,1,0.36,1)] ${
								visible ? "opacity-100 translate-y-0" : "opacity-0 translate-y-4"
							}`}
						>
							<div className="flex items-center gap-2 max-w-full overflow-x-auto px-2 py-1 [scrollbar-width:none]">
								{all.map((item, i) => {
									const active = i === index;
									return (
										<div key={`${item.src}-${i}`} className="flex items-center gap-2 shrink-0">
											{hasBoth && i === photos.length && <span className="w-px h-7 bg-white/20 shrink-0 mx-0.5" />}
											<button
												ref={el => {
													stripRefs.current[i] = el;
												}}
												type="button"
												title={item.label || undefined}
												onClick={() => stepTo(i, index !== null ? (i > index ? 1 : i < index ? -1 : 0) : 0)}
												className={`relative shrink-0 size-11 sm:size-12 rounded-lg overflow-hidden cursor-pointer duration-150 ${
													active ? "ring-2 ring-white scale-105 opacity-100 shadow-lg" : "opacity-50 hover:opacity-90 hover:scale-[1.03]"
												}`}
											>
												<img src={item.src} alt="" loading="lazy" className="size-full object-cover" />
											</button>
										</div>
									);
								})}
							</div>
						</div>
					)}
				</div>
			) : (
				<div className="relative z-10 flex flex-col h-full">
					{/* Sticky frosted gallery header with filter pills */}
					<div
						className={`flex flex-wrap items-center justify-between gap-3 px-5 sm:px-6 py-4 border-b border-white/10 bg-black/25 backdrop-blur-xl shrink-0 transition-all duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${
							visible ? "opacity-100 translate-y-0" : "opacity-0 -translate-y-3"
						}`}
					>
						<div className="flex flex-wrap items-center gap-3 min-w-0">
							<div className="flex flex-col min-w-0">
								<span className="text-xl sm:text-2xl font-extrabold leading-tight truncate" style={{ fontFamily: titleFont }}>
									{title}
								</span>
								{!hasBoth && (
									<span className="text-xs text-white/60">
										<HolyRich as="span">
											<HolyDynamic>{all.length}</HolyDynamic> {photos.length ? (all.length === 1 ? "photo" : "photos") : all.length === 1 ? "release" : "releases"}
										</HolyRich>
									</span>
								)}
							</div>

							{hasBoth && (
								<SlidingPillGroup
									value={filter}
									watchKey={`${all.length}-${photos.length}-${covers.length}`}
									className="flex items-center gap-1 p-1 rounded-full bg-white/10 border border-white/10"
									thumbClassName="rounded-full bg-white"
								>
									{(
										[
											{ id: "all", label: "All", count: all.length },
											{ id: "photo", label: "Photos", count: photos.length },
											{ id: "release", label: "Releases", count: covers.length },
										] as const
									).map(tab => {
										const active = filter === tab.id;
										return (
											<button
												key={tab.id}
												type="button"
												data-pill-value={tab.id}
												onClick={() => setFilter(tab.id)}
												className={`relative z-10 px-3 py-1 rounded-full text-xs font-semibold cursor-pointer duration-150 ${
													active ? "text-black" : "text-white/75 hover:text-white"
												}`}
											>
												<HolyRich as="span">
													{tab.label} · <HolyDynamic>{tab.count}</HolyDynamic>
												</HolyRich>
											</button>
										);
									})}
								</SlidingPillGroup>
							)}
						</div>

						{/* Plain title: the icon button's only accessible name. */}
						<button type="button" className="p-2 rounded-full bg-white/10 hover:bg-white/20 border border-white/10 cursor-pointer duration-150" title="Close (Esc)" onClick={requestClose}>
							<XMarkIcon className="size-5" />
						</button>
					</div>

					{/* Gallery content */}
					<div
						className={`flex-1 min-h-0 overflow-y-auto px-5 sm:px-6 py-6 transition-all duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${
							visible ? "opacity-100 translate-y-0 scale-100" : "opacity-0 translate-y-3 scale-[0.985]"
						}`}
					>
						<div key={filter} className="flex flex-col gap-7 max-w-6xl mx-auto">
							{showPhotos && (
								<section className="flex flex-col gap-3">
									<div className="flex items-center justify-between">
										<h3 className="text-sm font-bold text-white/90">
											<HolyText text="Photos" />
										</h3>
										<span className="text-xs text-white/50">{photos.length}</span>
									</div>
									<div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3 auto-rows-[135px]">
										{photos.map((p, i) => (
											<button
												key={p.src}
												type="button"
												style={{ animationDelay: `${Math.min(i * 22, 220)}ms` }}
												className={`media-tile-in group relative ${photoSpan(i)} overflow-hidden rounded-2xl bg-white/10 ring-1 ring-white/10 cursor-zoom-in text-left`}
												onClick={() => stepTo(i, 0)}
												title={p.label || undefined}
											>
												<img src={p.src} alt={p.label} loading="lazy" className="size-full object-cover duration-300 group-hover:scale-105" />
												{p.label && (
													<span className="absolute inset-x-0 bottom-0 p-2.5 pt-8 text-xs font-semibold text-white truncate bg-linear-to-t from-black/80 via-black/35 to-transparent opacity-0 group-hover:opacity-100 duration-150">
														{p.label}
													</span>
												)}
											</button>
										))}
									</div>
								</section>
							)}
							{showReleases && (
								<section className="flex flex-col gap-3">
									<div className="flex items-center justify-between">
										<h3 className="text-sm font-bold text-white/90">
											<HolyText text="Releases" />
										</h3>
										<span className="text-xs text-white/50">{covers.length}</span>
									</div>
									<div className="grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-3">
										{covers.map((c, i) => (
											<button
												key={c.src}
												type="button"
												style={{ animationDelay: `${Math.min((showPhotos ? photos.length + i : i) * 20, 260)}ms` }}
												className="media-tile-in group relative aspect-square overflow-hidden rounded-2xl bg-white/10 ring-1 ring-white/10 cursor-zoom-in text-left"
												onClick={() => stepTo(photos.length + i, 0)}
												title={c.label || undefined}
											>
												<img src={c.src} alt={c.label} loading="lazy" className="size-full object-cover duration-300 group-hover:scale-105" />
												{c.label && (
													<span className="absolute inset-x-0 bottom-0 p-2.5 pt-8 text-xs font-bold text-white truncate bg-linear-to-t from-black/85 via-black/40 to-transparent">
														{c.label}
													</span>
												)}
											</button>
										))}
									</div>
								</section>
							)}
						</div>
					</div>
				</div>
			)}
		</div>,
		portalTarget(),
	);
};

interface TopSongCardProps {
	track: MusicTrack;
	list?: MusicTrack[];
	dark: boolean;
	mine?: number;
	onPlay: (track: MusicTrack, list?: MusicTrack[]) => void;
	onMenu: (e: React.MouseEvent, track: MusicTrack) => void;
	onOpenAlbum: (track: MusicTrack) => void;
	onOpenArtist: (track: MusicTrack, name: string, index: number, count: number) => void;
}

/** A top song as an album-art-tinted full-width card: cover, title/artist, play count, album name, and radio/like/dislike/more actions. */
const TopSongCard = ({ track, list, dark, mine, onPlay, onMenu, onOpenAlbum, onOpenArtist }: TopSongCardProps) => {
	const songLiked = usePlaylistStore(s => isLiked(s, track.title, track.artist));
	const songDisliked = usePlaylistStore(s => isDisliked(s, track.title, track.artist));
	const albumLabel = track.album ? cleanAlbumTitle(track.album) : "";
	const iconBtn = `flex items-center justify-center size-8 rounded-full cursor-pointer duration-150 ${dark ? "text-white/75 hover:text-white hover:bg-[#ffffff1a]" : "text-(--text-secondary) hover:text-(--text-primary) hover:bg-[#00000012]"}`;

	return (
		<div
			className={`group @container relative overflow-hidden rounded-2xl px-4 py-2.5 cursor-pointer duration-150 ${dark ? "bg-[#ffffff11] hover:bg-[#ffffff1a]" : "bg-[#00000009] hover:bg-[#00000012]"}`}
			onClick={() => onPlay(track, list)}
			onContextMenu={e => {
				e.preventDefault();
				onMenu(e, track);
			}}
		>
			{/* Soft ambient gradient tinted by this track's own album artwork (GPU-composited, zero CORS issues). */}
			{track.artwork && (
				<img
					src={track.artwork}
					alt=""
					aria-hidden="true"
					loading="lazy"
					className={`pointer-events-none select-none absolute -left-8 top-1/2 -translate-y-1/2 w-[58%] h-[320%] object-cover blur-3xl saturate-150 ${dark ? "opacity-45" : "opacity-22"}`}
					style={{
						maskImage: "linear-gradient(to right, black 0%, black 30%, transparent 100%)",
						WebkitMaskImage: "linear-gradient(to right, black 0%, black 30%, transparent 100%)",
					}}
				/>
			)}

			<div className="relative grid items-center gap-3 grid-cols-[minmax(0,1fr)_auto] @xl:grid-cols-[minmax(0,1.7fr)_minmax(5.5rem,0.55fr)_auto] @3xl:grid-cols-[minmax(0,1.65fr)_minmax(6rem,0.55fr)_minmax(0,1.15fr)_auto]">
				{/* Cover + Title + Artist */}
				<div className="flex items-center gap-3.5 min-w-0">
					<div className="relative shrink-0">
						<img src={track.artwork} alt="" className="size-12 rounded-lg object-cover bg-(--tertiary) shadow-md" loading="lazy" />
						<div className="absolute inset-0 hidden group-hover:flex items-center justify-center rounded-xl bg-black/45">
							<PlayIcon className="size-5 text-white" />
						</div>
					</div>
					<div className="flex flex-col items-start min-w-0 gap-0.5">
						<span className="flex items-center gap-1.5 max-w-full text-sm font-bold leading-snug">
							<TitleLink title={track.title} onOpen={() => onOpenAlbum(track)} className="truncate" />
							{track.explicit && <span className="shrink-0 text-[9px] px-1 py-0.5 rounded-[3px] bg-(--text-tertiary)/80 text-(--secondary) font-bold leading-none">E</span>}
						</span>
						<ArtistLinks credit={track.artist} onOpen={(name, i, count) => onOpenArtist(track, name, i, count)} className="max-w-full text-xs font-medium text-(--text-secondary) leading-tight truncate" />
					</div>
				</div>

				{/* Play count */}
				<span className="hidden @xl:block text-sm font-semibold text-(--text-secondary) whitespace-nowrap">
					<PlayCount title={track.title} artist={track.artist} />
					{!!mine && (
						<HolyRich as="span" className="block text-[11px] font-medium text-(--text-tertiary)">
							You: <HolyDynamic>{formatCount(mine)}</HolyDynamic>
						</HolyRich>
					)}
				</span>

				{/* Album title */}
				<div className="hidden @3xl:block min-w-0">
					{albumLabel && (
						<button
							type="button"
							title={albumLabel}
							className="max-w-full text-sm font-semibold text-(--text-primary)/90 hover:underline truncate cursor-pointer text-left"
							onClick={e => {
								e.stopPropagation();
								onOpenAlbum(track);
							}}
						>
							{albumLabel}
						</button>
					)}
				</div>

				{/* Always-visible row actions: Radio, Thumbs Up, Thumbs Down, More */}
				<div className="flex items-center justify-end gap-0.5">
					{/* Plain title: the icon button's only accessible name. */}
					<button
						type="button"
						className={iconBtn}
						title="Start song radio"
						onClick={e => {
							e.stopPropagation();
							void startRadio(track.artist, track.title, trackToFracital(track));
						}}
					>
						<RadioIcon className="size-4.5" />
					</button>
					{/* Plain title: the icon button's only accessible name. */}
					<button
						type="button"
						aria-pressed={songLiked}
						className={`${iconBtn} ${songLiked ? "text-(--accent)!" : ""}`}
						title={songLiked ? "Remove from Liked Songs" : "Like song"}
						onClick={e => {
							e.stopPropagation();
							toggleLike(track);
						}}
					>
						{songLiked ? <HandThumbUpIcon className="size-4.5" /> : <HandThumbUpOutlineIcon className="size-4.5" />}
					</button>
					{/* Plain title: the icon button's only accessible name. */}
					<button
						type="button"
						aria-pressed={songDisliked}
						className={`${iconBtn} ${songDisliked ? "text-red-400!" : ""}`}
						title={songDisliked ? "Undo dislike" : "Dislike — don't recommend"}
						onClick={e => {
							e.stopPropagation();
							toggleDislike(track);
						}}
					>
						{songDisliked ? <HandThumbDownIcon className="size-4.5" /> : <HandThumbDownOutlineIcon className="size-4.5" />}
					</button>
					{/* Plain title: the icon button's only accessible name. */}
					<button type="button" className={iconBtn} title="More" onClick={e => onMenu(e, track)}>
						<EllipsisHorizontalIcon className="size-5.5" />
					</button>
				</div>
			</div>
		</div>
	);
};

/** A release tile for artist shelves: crisp artwork, bold title, then an "E" badge and release year. */
const ReleaseTile = ({ album, dark, onOpen }: { album: MusicAlbum; dark: boolean; onOpen: (id: string) => void }) => {
	const year = album.releaseDate ? new Date(album.releaseDate).getFullYear() : null;
	return (
		<div className={`group flex flex-col gap-2 w-36 @tab-sm/tab:w-40 shrink-0 p-1.5 rounded-xl cursor-pointer duration-150 ${dark ? "hover:bg-[#ffffff10]" : "hover:bg-[#00000008]"}`} onClick={() => onOpen(album.id)}>
			<div className="relative w-full aspect-square rounded-xl overflow-hidden bg-(--tertiary) shadow-md">
				<img src={artworkHighRes(album.artwork)} alt="" className="size-full object-cover group-hover:scale-[1.03] duration-200" loading="lazy" />
				<div className="absolute right-2 bottom-2 flex items-center justify-center size-8 rounded-full bg-black/65 text-white opacity-0 translate-y-1 group-hover:opacity-100 group-hover:translate-y-0 duration-150 backdrop-blur-sm">
					<PlayIcon className="size-4 translate-x-px" />
				</div>
			</div>
			<div className="flex flex-col min-w-0 gap-0.5 px-0.5">
				<span title={cleanAlbumTitle(album.title)} className="text-sm font-bold leading-snug line-clamp-2">
					{cleanAlbumTitle(album.title)}
				</span>
				<span className="flex items-center gap-1.5 text-xs font-medium text-(--text-tertiary) leading-none">
					{album.explicit && <span className="px-1 py-0.5 rounded-[3px] bg-(--text-tertiary)/70 text-(--secondary) text-[10px] font-extrabold leading-none">E</span>}
					{year}
				</span>
			</div>
		</div>
	);
};

const BIO_COLLAPSED_PX = 40;
const BIO_MAX_EXPANDED_PX = 280;

/**
 * Artist hero bio/announcement that smoothly grows and shrinks the banner on toggle,
 * and only turns scrollable when the expanded bio is genuinely tall (> BIO_MAX_EXPANDED_PX).
 */
const ArtistBio = ({
	collapsedText,
	expandedText,
	expanded,
	onToggle,
	onOpenUrl,
}: {
	collapsedText: string;
	expandedText: string;
	expanded: boolean;
	onToggle: () => void;
	onOpenUrl: (url: string) => void;
}) => {
	const pRef = useRef<HTMLParagraphElement>(null);
	const [metrics, setMetrics] = useState({ height: BIO_COLLAPSED_PX, overflows: false });
	const activeText = expanded ? expandedText : collapsedText;
	const differs = expandedText.trim() !== collapsedText.trim();

	useLayoutEffect(() => {
		const el = pRef.current;
		if (!el) return;
		const measure = () => {
			const sh = Math.ceil(el.scrollHeight);
			const overflows = differs || sh > BIO_COLLAPSED_PX + 3;
			setMetrics(prev => (prev.height === sh && prev.overflows === overflows ? prev : { height: sh, overflows }));
		};
		measure();
		const ro = new ResizeObserver(measure);
		ro.observe(el);
		return () => ro.disconnect();
	}, [activeText, expanded, differs]);

	const needsScroll = expanded && metrics.height > BIO_MAX_EXPANDED_PX;
	const targetHeight = expanded ? Math.min(metrics.height || BIO_MAX_EXPANDED_PX, BIO_MAX_EXPANDED_PX) : Math.min(metrics.height || BIO_COLLAPSED_PX, BIO_COLLAPSED_PX);

	return (
		<div className="mt-0.5 flex flex-col gap-1">
			<div
				className={`transition-[max-height] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${needsScroll ? "overflow-y-auto pr-1.5 [scrollbar-width:thin]" : "overflow-hidden"}`}
				style={{ maxHeight: targetHeight }}
			>
				<p
					ref={pRef}
					className={`text-sm font-semibold text-white/85 leading-snug whitespace-pre-line ${expanded ? "" : "line-clamp-2"}`}
					style={{ fontFamily: TEXT_STACK }}
				>
					<LinkifiedText text={activeText} onOpenUrl={onOpenUrl} />
				</p>
			</div>
			{(metrics.overflows || expanded) && (
				<button type="button" className="self-start text-xs font-bold text-white/75 hover:text-white cursor-pointer duration-150" onClick={onToggle}>
					<HolyText text={expanded ? "Show less" : "Read more"} />
				</button>
			)}
		</div>
	);
};

interface DigitalLibraryProps {
	query: string | undefined;
	/** The about: page hosting this view and the query key in front of its own params
	 * (about:music uses `digilib`, giving about:music?digilib&artist=…). */
	urlPage?: string;
	urlPrefix?: string;
	/** Embedded in about:music: section pills shown in place of the title. */
	nav?: React.ReactNode;
	/** Another section's content, shown under the shared header instead of the library (kept mounted). */
	override?: React.ReactNode;
	showOverride?: boolean;
	/** Full-bleed section (e.g. Now Playing): fills the whole view edge-to-edge and hosts the shared header controls inside itself. */
	fullBleed?: (header: React.ReactNode) => React.ReactNode;
	/** Called when the user starts searching, so the host can switch back to this section. */
	onBrowse?: () => void;
	/** My Music: the user's library, with local uploads integrated into the Library Hub. */
	myMusic?: React.ReactNode;
	myMusicUploads?: MyMusicUploads;
	showMyMusic?: boolean;
	/** Incremented when the host's Browse button is clicked while already in Browse, to return to Popular/Home. */
	homeResetKey?: number;
}

/** What a link opens on: its page's skeleton shows from the first frame, before the page starts loading it. */
const startingView = (query: string | undefined): { opening: "album" | "artist" | "playlist" | null; search: boolean } => {
	const params = new URLSearchParams(query || "");
	if (params.get("artist") || params.get("artistName")) return { opening: "artist", search: false };
	if (params.get("playlist") && params.get("playlist") !== "liked") return { opening: "playlist", search: false };
	if (params.get("album") || params.get("track")) return { opening: "album", search: false };
	return { opening: null, search: !!params.get("q")?.trim() };
};

export const DigitalLibrary = ({ query, urlPage = "library", urlPrefix, nav, override, showOverride = false, fullBleed, onBrowse, myMusic, myMusicUploads, showMyMusic = false, homeResetKey = 0 }: DigitalLibraryProps) => {
	const fullBleedShown = !!fullBleed;
	const overrideShown = !fullBleedShown && !!override && showOverride;
	const settings = useSettingsStore(state => state.settings);
	const brightness = settings.brightness as string;
	const playTrack = useMusicStore(state => state.playTrack);
	const playList = useMusicStore(state => state.playList);
	const addTracks = useMusicStore(state => state.addTracks);
	const queueNext = useMusicStore(state => state.queueNext);
	const configured = !!getMusicApiConfig()?.baseUrl;

	// A link straight to a page (a refresh, a quick player link) starts on that page's skeleton, not the home page's.
	const [page, setPage] = useState<Page>(() => (startingView(query).search ? "search" : "home"));
	const [searchQuery, setSearchQuery] = useState("");
	const [committedQuery, setCommittedQuery] = useState("");
	const [searchRecents, setSearchRecents] = useState<MusicSearchRecent[]>(() => loadMusicSearchRecents());
	const [tracks, setTracks] = useState<MusicTrack[]>([]);
	const [albums, setAlbums] = useState<MusicAlbum[]>([]);
	const [artists, setArtists] = useState<MusicArtist[]>([]);
	const [chartTracks, setChartTracks] = useState<MusicTrack[]>([]);
	const [chartAlbums, setChartAlbums] = useState<MusicAlbum[]>([]);
	const [chartsLoaded, setChartsLoaded] = useState(false);
	/** What's being opened, so its page shows a skeleton until it arrives. */
	const [opening, setOpening] = useState<"album" | "artist" | "playlist" | null>(() => startingView(query).opening);
	const [loading, setLoading] = useState(() => startingView(query).search);
	const [error, setError] = useState<string | null>(null);
	const [albumDetail, setAlbumDetail] = useState<AlbumDetail | null>(null);
	/** Release details, bio and credits for the open album (keyed by album id; loads after the tracks). */
	const [albumInfo, setAlbumInfo] = useState<{ id: string; data: AlbumInfo | null } | null>(null);
	const [artZoom, setArtZoom] = useState(false);
	useEffect(() => {
		if (!albumDetail) return;
		const album = albumDetail.album;
		let alive = true;
		setArtZoom(false);
		getAlbumInfo(album)
			.then(data => alive && setAlbumInfo({ id: album.id, data }))
			.catch(() => alive && setAlbumInfo({ id: album.id, data: null }));
		return () => {
			alive = false;
		};
	}, [albumDetail]);
	const [artistDetail, setArtistDetail] = useState<ArtistDetail | null>(null);
	// Artist page UI state lives here (not in ArtistPage) so it survives re-renders.
	const [bioExpanded, setBioExpanded] = useState(false);
	const [topSongsExpanded, setTopSongsExpanded] = useState(false);
	const songMenuSeq = useRef(0);
	const [songMenu, setSongMenu] = useState<{ id: number; items: MenuItem[]; position: { x: number; y: number }; align?: "start" | "end" } | null>(null);
	const openCustomMenu = (menu: { items: MenuItem[]; position: { x: number; y: number }; align?: "start" | "end" }) => setSongMenu({ ...menu, id: ++songMenuSeq.current });
	// The open playlist ("liked" for Liked Songs, whose songs come live from the playlist store).
	const [playlistView, setPlaylistView] = useState<{ id: string; name: string; tracks: MusicTrack[] } | null>(null);
	const [confirmDelete, setConfirmDelete] = useState(false);
	const likedSongs = usePlaylistStore(s => s.liked);
	const playlistSummaries = usePlaylistStore(s => s.playlists);
	const playlistMenu = usePlaylistMenu();
	const { openModal } = useModal();
	const [extras, setExtras] = useState<ArtistExtras | null>(null);
	const [artistVideos, setArtistVideos] = useState<ArtistMusicVideo[]>([]);
	/** The artist's own customizations from Fracital for Artists (null when unclaimed). */
	const [artistProfile, setArtistProfile] = useState<ArtistProfile | null>(null);
	const [canManage, setCanManage] = useState(false);
	// Saved albums / followed artists (Fracital account; liking a song adds it to saved tracks).
	const savedAlbums = useSavedStore(s => s.albums);
	const savedArtists = useSavedStore(s => s.artists);
	const { toggleAlbum, toggleArtist } = useSavedStore.getState();
	const [showMoreLinks, setShowMoreLinks] = useState(false);
	/** Artist media modal: open/closed, and which item is enlarged (null = grid). */
	const [mediaOpen, setMediaOpen] = useState(false);
	const [mediaIndex, setMediaIndex] = useState<number | null>(null);

	// The user's Last.fm (personal play counts) — empty when not connected.
	const lastfmUser = useLastfmStore(s => s.username);
	const myPlays = useLastfmStore(s => s.userPlays);
	useEffect(() => {
		void useLastfmStore.getState().refresh();
	}, []);
	useEffect(() => {
		if (!artistDetail || !lastfmUser) return;
		void useLastfmStore.getState().loadStats(artistDetail.tracks.slice(0, 20));
		const name = artistDetail.artist.name;
		library
			.artistStats(name)
			.then(r => r.userPlays && useLastfmStore.setState(s => ({ userPlays: { ...s.userPlays, [`artist:${name.toLowerCase()}`]: r.userPlays! } })))
			.catch(() => {});
	}, [artistDetail, lastfmUser]);

	// Artist customizations, and whether the signed-in user manages this page.
	useEffect(() => {
		if (!artistDetail) return;
		let alive = true;
		const id = artistDetail.artist.id;
		loadTextFont();
		getArtistProfile(id, true).then(p => {
			if (!alive) return;
			setArtistProfile(p);
			loadArtistFont(p?.font);
		});
		getMe()
			.then(me => (me ? panel.page(id) : Promise.reject(new Error("signed out"))))
			.then(() => alive && setCanManage(true))
			.catch(() => alive && setCanManage(false));
		return () => {
			alive = false;
		};
	}, [artistDetail]);

	// Social links + gallery photos + official music videos for the artist page.
	useEffect(() => {
		if (!artistDetail) return;
		let alive = true;
		const name = artistDetail.artist.name;
		getArtistExtras(name).then(x => alive && setExtras(x));
		getArtistMusicVideos(name).then(v => alive && setArtistVideos(v));
		return () => {
			alive = false;
		};
	}, [artistDetail]);

	useEffect(() => {
		ensureSavedLoaded();
	}, []);

	// Radio (shared with the player — re-tunes on every song change while on).
	const radioVariety = useRadioStore(s => s.variety);
	const radioLength = useRadioStore(s => s.length);
	const radioLoading = useRadioStore(s => s.loading);
	const [showRadioSettings, setShowRadioSettings] = useState(false);
	const radioMenuRef = useRef<HTMLDivElement>(null);
	const moreLinksRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		if (!showRadioSettings && !showMoreLinks) return;
		const onDown = (e: MouseEvent) => {
			const target = e.target as Node;
			if (showRadioSettings && radioMenuRef.current && !radioMenuRef.current.contains(target)) setShowRadioSettings(false);
			if (showMoreLinks && moreLinksRef.current && !moreLinksRef.current.contains(target)) setShowMoreLinks(false);
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				setShowRadioSettings(false);
				setShowMoreLinks(false);
			}
		};
		document.addEventListener("mousedown", onDown);
		window.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("mousedown", onDown);
			window.removeEventListener("keydown", onKey);
		};
	}, [showRadioSettings, showMoreLinks]);

	const searchRef = useRef<HTMLInputElement>(null);
	const headerRef = useRef<HTMLDivElement>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	const [headerHeight, setHeaderHeight] = useState(64);
	const [headerScrolled, setHeaderScrolled] = useState(false);
	const searchAbort = useRef<AbortController | null>(null);
	/** The latest page opened (search, album, artist, playlist): a slower answer for an earlier one is dropped, not shown over it. */
	const navSeq = useRef(0);

	useEffect(() => {
		const el = headerRef.current;
		if (!el) return;
		const measure = () => {
			// offsetHeight is unscaled layout height (getBoundingClientRect shrinks when TabView scales the tab).
			const h = Math.round(el.offsetHeight);
			if (h > 0) setHeaderHeight(h);
		};
		measure();
		const ro = new ResizeObserver(measure);
		ro.observe(el);
		return () => ro.disconnect();
	}, [fullBleedShown]);

	useEffect(() => {
		setHeaderScrolled(false);
		if (contentRef.current) contentRef.current.scrollTop = 0;
	}, [page, opening, artistDetail?.artist.id, albumDetail?.album.id, showMyMusic, overrideShown, fullBleedShown]);

	const saveRadioPrefs = (variety: number, length: number) => {
		useRadioStore.getState().setVariety(variety);
		useRadioStore.getState().setLength(length);
	};

	// Load charts on mount
	useEffect(() => {
		if (!configured) return;
		getCharts(30)
			.then(res => {
				setChartTracks(res.tracks || []);
				setChartAlbums(res.albums || []);
			})
			.catch(() => {})
			.finally(() => setChartsLoaded(true));
	}, [configured]);

	/** Query string of the view this component itself last pushed, so tab-history
	 * navigation (back/forward) can be told apart from our own URL updates. */
	const lastSyncedQuery = useRef<string | undefined>(undefined);

	/** True while DigitalLibrary is hidden behind another Music section (Now Playing, My Music, Upload), so late async fetches never clobber that section's URL. */
	const hiddenBehindSectionRef = useRef(false);
	hiddenBehindSectionRef.current = Boolean(fullBleed || showMyMusic || showOverride);

	/** Reflects the current view in the tab URL so refreshes and back/forward restore it. */
	const syncUrl = (params?: string, title?: string) => {
		if (hiddenBehindSectionRef.current) return;
		const tab = useTabsStore.getState().tabs.find(t => t.current && getPageFromUrl(t.url) === urlPage);
		if (!tab || isPlayerUrl(tab.url)) return;
		lastSyncedQuery.current = params;
		const full = urlPrefix ? [urlPrefix, params].filter(Boolean).join("&") : params;
		updatePageTab(tab.id, urlPage, full ? { query: full, title: (params && title) || "Digital Library" } : undefined);
	};

	const recordSearchRecent = (entry: MusicSearchRecent) => {
		setSearchRecents(pushMusicSearchRecent(entry));
	};

	const removeSearchRecent = (index: number) => {
		setSearchRecents(prev => {
			const next = prev.filter((_, i) => i !== index);
			saveMusicSearchRecents(next);
			return next;
		});
	};

	const clearSearchRecents = () => {
		setSearchRecents([]);
		saveMusicSearchRecents([]);
	};

	const doSearch = async (q: string, sync = true, recordRecent = false) => {
		const trimmed = q.trim();
		if (!trimmed) {
			navSeq.current++;
			setCommittedQuery("");
			setTracks([]);
			setAlbums([]);
			setArtists([]);
			setPage("home");
			return;
		}
		searchAbort.current?.abort();
		const ctrl = new AbortController();
		searchAbort.current = ctrl;
		const seq = ++navSeq.current;
		setCommittedQuery(trimmed);
		setLoading(true);
		setError(null);
		setPage("search");
		try {
			const res = await searchTracks(trimmed, 30, ctrl.signal);
			if (seq !== navSeq.current) return;
			const nextTracks = res.tracks || [];
			const nextAlbums = res.albums || [];
			const nextArtists = res.artists || [];
			setTracks(nextTracks);
			setAlbums(nextAlbums);
			setArtists(nextArtists);
			if (recordRecent && trimmed.length >= 2) {
				const topArtist = nextArtists[0];
				const topTrack = nextTracks[0];
				const exactArtist = topArtist && topArtist.name.toLowerCase() === trimmed.toLowerCase();
				recordSearchRecent(
					exactArtist
						? { q: topArtist.name, label: topArtist.name, sub: "Artist", artwork: topArtist.banner || topArtist.picture, kind: "artist", id: topArtist.id, round: true }
						: { q: trimmed, label: trimmed, sub: topTrack ? `${topTrack.title} · ${topTrack.artist}` : undefined, artwork: topTrack?.artwork, kind: "query" },
				);
			}
			if (sync) syncUrl(`q=${encodeURIComponent(trimmed)}`, `${trimmed} — Library`);
		} catch (err: any) {
			if (err?.name !== "AbortError") {
				console.error("Search error:", err);
				if (seq === navSeq.current) setError("Search failed — is the music server running?");
			}
		} finally {
			if (seq === navSeq.current) setLoading(false);
		}
	};

	const runSearchQuery = (q: string) => {
		const trimmed = q.trim();
		if (!trimmed) return;
		onBrowse?.();
		setSearchQuery(trimmed);
		void doSearch(trimmed, true, true);
	};

	// Clicking the host's Browse pill while already in Browse resets back to the Popular home page.
	const prevResetKey = useRef(homeResetKey);
	useEffect(() => {
		if (homeResetKey === prevResetKey.current) return;
		prevResetKey.current = homeResetKey;
		searchAbort.current?.abort();
		navSeq.current++;
		setSearchQuery("");
		setCommittedQuery("");
		setTracks([]);
		setAlbums([]);
		setArtists([]);
		setAlbumDetail(null);
		setArtistDetail(null);
		setPlaylistView(null);
		setOpening(null);
		setLoading(false);
		setPage("home");
		syncUrl();
	}, [homeResetKey]);

	const handleSearchInput = (value: string) => {
		setSearchQuery(value);
	};

	const openAlbum = async (id: string, sync = true) => {
		const seq = ++navSeq.current;
		setLoading(true);
		setOpening("album");
		try {
			const detail = await getAlbum(id);
			if (seq !== navSeq.current) return;
			setAlbumDetail(detail);
			setPage("album");
			if (sync) syncUrl(`album=${encodeURIComponent(id)}`, cleanAlbumTitle(detail.album.title));
		} catch (err) {
			console.error("Failed to load album:", err);
		} finally {
			if (seq === navSeq.current) {
				setLoading(false);
				setOpening(null);
			}
		}
	};

	const openArtist = async (id: string, sync = true) => {
		const seq = ++navSeq.current;
		setLoading(true);
		setOpening("artist");
		try {
			const detail = await getArtist(id);
			if (seq !== navSeq.current) return;
			setExtras(null);
			setArtistVideos([]);
			setArtistProfile(null);
			setCanManage(false);
			setShowMoreLinks(false);
			setMediaOpen(false);
			setMediaIndex(null);
			setArtistDetail(detail);
			setBioExpanded(false);
			setTopSongsExpanded(false);
			setPage("artist");
			if (sync) syncUrl(`artist=${encodeURIComponent(id)}`, detail.artist.name);
		} catch (err) {
			console.error("Failed to load artist:", err);
		} finally {
			if (seq === navSeq.current) {
				setLoading(false);
				setOpening(null);
			}
		}
	};

	const openPlaylist = async (id: string, sync = true) => {
		ensurePlaylistsLoaded();
		setConfirmDelete(false);
		if (id === "liked") {
			navSeq.current++;
			setPlaylistView({ id, name: "Liked Songs", tracks: [] });
			setPage("playlist");
			if (sync) syncUrl("playlist=liked", "Liked Songs");
			return;
		}
		const seq = ++navSeq.current;
		setLoading(true);
		setOpening("playlist");
		try {
			const playlist = await library.playlist(id);
			if (seq !== navSeq.current) return;
			setPlaylistView(playlist);
			setPage("playlist");
			if (sync) syncUrl(`playlist=${encodeURIComponent(id)}`, playlist.name);
		} catch (err) {
			console.error("Failed to load playlist:", err);
		} finally {
			if (seq === navSeq.current) {
				setLoading(false);
				setOpening(null);
			}
		}
	};

	/** Opens an artist page from a bare name (for collab credits without an id) by resolving it through search. */
	const openArtistByName = async (name: string) => {
		const seq = ++navSeq.current;
		setLoading(true);
		setOpening("artist");
		try {
			const res = await searchTracks(name, 5);
			if (seq !== navSeq.current) return;
			const hit = res.artists?.find(a => a.name.toLowerCase() === name.toLowerCase()) ?? res.artists?.[0];
			if (hit) await openArtist(hit.id);
		} catch (err) {
			console.error("Failed to resolve artist:", err);
		} finally {
			if (seq === navSeq.current) {
				setLoading(false);
				setOpening(null);
			}
		}
	};

	/** Opens the album/single a song belongs to when only its title and artist are known. */
	const openAlbumForTrack = async (title: string, artist: string) => {
		const seq = ++navSeq.current;
		setLoading(true);
		setOpening("album");
		try {
			const res = await searchTracks(`${title} ${artist}`, 10);
			if (seq !== navSeq.current) return;
			const norm = (s: string) => s.toLowerCase().trim();
			const candidates = (res.tracks || []).filter(t => t.albumId);
			const hit = candidates.find(t => norm(t.title) === norm(title) && norm(t.artist).includes(norm(artist))) ?? candidates.find(t => norm(t.title) === norm(title)) ?? candidates[0];
			if (hit?.albumId) await openAlbum(hit.albumId);
		} catch (err) {
			console.error("Failed to resolve album:", err);
		} finally {
			if (seq === navSeq.current) {
				setLoading(false);
				setOpening(null);
			}
		}
	};

	/** Opens an album known only by title + artist (Last.fm top albums). */
	const openAlbumByName = async (title: string, artist: string) => {
		const seq = ++navSeq.current;
		setLoading(true);
		setOpening("album");
		try {
			const res = await searchTracks(`${title} ${artist}`, 5);
			if (seq !== navSeq.current) return;
			const norm = (s: string) => cleanAlbumTitle(s).toLowerCase().trim();
			const hit = (res.albums || []).find(a => norm(a.title) === norm(title)) ?? res.albums?.[0];
			if (hit) await openAlbum(hit.id);
			else await openAlbumForTrack(title, artist);
		} catch (err) {
			console.error("Failed to resolve album:", err);
		} finally {
			if (seq === navSeq.current) {
				setLoading(false);
				setOpening(null);
			}
		}
	};

	// Follow the tab URL: restores the view after refreshes AND reacts to tab
	// history navigation (back/forward), without re-pushing our own updates.
	useEffect(() => {
		if (!configured) return;
		if (query === lastSyncedQuery.current) return; // our own syncUrl push
		lastSyncedQuery.current = query;
		const params = new URLSearchParams(query || "");
		const artist = params.get("artist");
		const album = params.get("album");
		const q = params.get("q");
		const artistName = params.get("artistName");
		const trackTitle = params.get("track");
		const playlist = params.get("playlist");
		if (artist) openArtist(artist, false);
		else if (playlist) openPlaylist(playlist, false);
		else if (album) openAlbum(album, false);
		// Name-based links (e.g. from the quick player) resolve to an id, then rewrite the URL.
		else if (artistName) openArtistByName(artistName);
		else if (trackTitle) openAlbumForTrack(trackTitle, params.get("by") || "");
		else if (q) {
			setSearchQuery(q);
			doSearch(q, false);
		} else {
			setPage("home");
			setAlbumDetail(null);
			setArtistDetail(null);
			setPlaylistView(null);
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [query, configured]);

	/** Plays a song and replaces the queue: with the rest of `list` after it when given, otherwise empty. */
	const handlePlay = (track: MusicTrack, list?: MusicTrack[]) => {
		const playable = (list ?? [track]).filter(t => t === track || t.streamUrl);
		const index = Math.max(0, playable.indexOf(track));
		if (playable.length > 1)
			playList(
				playable.map(t => ({ ...trackToFracital(t), id: createId() })),
				index,
			);
		else playTrack({ ...trackToFracital(track), id: createId() });
		// Warm the next track so it starts instantly.
		const next = playable[index + 1];
		if (next) warmStream(next);
	};

	/** Adds songs to the queue, after anything the user already queued. */
	const handleQueue = (tracks: MusicTrack | MusicTrack[]) => addTracks((Array.isArray(tracks) ? tracks : [tracks]).map(trackToFracital));
	/** Queues songs to play right after the current one. */
	const handlePlayNext = (tracks: MusicTrack | MusicTrack[]) => queueNext((Array.isArray(tracks) ? tracks : [tracks]).map(trackToFracital));

	/** Plays a whole list from the top, replacing the queue. */
	const handlePlayAll = (trackList: MusicTrack[]) => {
		const playable = trackList.filter(t => t.streamUrl);
		if (playable.length) handlePlay(playable[0], playable);
	};

	const handleShuffle = (trackList: MusicTrack[]) => {
		const playable = [...trackList.filter(t => t.streamUrl)];
		if (!playable.length) return;
		for (let i = playable.length - 1; i > 0; i--) {
			const j = Math.floor(Math.random() * (i + 1));
			[playable[i], playable[j]] = [playable[j], playable[i]];
		}
		handlePlay(playable[0], playable);
	};

	// --- Shared components ---

	// Loading placeholders shaped like what's on the way: track rows, cards and a page header.
	const bone = `animate-pulse rounded-md ${brightness === "dark" ? "bg-[#ffffff12]" : "bg-[#0000000f]"}`;
	/** A bone with its own rounding (a cover, a circle, a card): `bone`'s rounded-md would win over the one given. */
	const shape = `animate-pulse ${brightness === "dark" ? "bg-[#ffffff12]" : "bg-[#0000000f]"}`;

	const SkeletonHeading = () => <div className={`${bone} h-5 w-40 mx-1`} />;

	const SkeletonTracks = ({ count = 8 }: { count?: number }) => (
		<div className="flex flex-col" aria-hidden="true">
			{Array.from({ length: count }, (_, i) => (
				<div key={i} className="flex items-center gap-3 p-2 px-3">
					<div className={`${bone} w-6 h-3 shrink-0`} />
					<div className={`${bone} size-10 shrink-0`} />
					<div className="flex flex-col gap-1.5 flex-1 min-w-0">
						<div className={`${bone} h-3.5`} style={{ width: `${40 + ((i * 37) % 35)}%` }} />
						<div className={`${bone} h-3 w-1/4`} />
					</div>
					<div className={`${bone} h-3 w-10 shrink-0`} />
				</div>
			))}
		</div>
	);

	const SkeletonCards = ({ count = 8, round = false, min = 140 }: { count?: number; round?: boolean; min?: number }) => (
		// One row at any width: the cards past it get zero-height rows and are clipped.
		<div className="grid gap-x-1 overflow-hidden" style={{ gridTemplateColumns: `repeat(auto-fill,minmax(${min}px,1fr))`, gridTemplateRows: "auto", gridAutoRows: 0 }} aria-hidden="true">
			{Array.from({ length: count }, (_, i) => (
				<div key={i} className={`flex flex-col gap-2 p-2 ${round ? "items-center" : ""}`}>
					<div className={`${shape} ${round ? "rounded-full w-4/5" : "w-full"} aspect-square`} />
					<div className={`${bone} h-3.5 ${round ? "w-3/5" : "w-4/5"}`} />
					{!round && <div className={`${bone} h-3 w-1/2`} />}
				</div>
			))}
		</div>
	);

	/** A rounded panel like the album page's About and details cards, with a heading and a few lines. */
	const SkeletonPanel = ({ lines = 2 }: { lines?: number }) => (
		<div className={`flex flex-col gap-3 p-4 rounded-2xl ${brightness === "dark" ? "bg-[#ffffff0a]" : "bg-[#00000006]"}`}>
			<div className={`${bone} h-4 w-24`} />
			{Array.from({ length: lines }, (_, i) => (
				<div key={i} className={`${bone} h-3`} style={{ width: `${90 - i * 25}%` }} />
			))}
		</div>
	);

	/** A shelf of release tiles, like the artist page's Albums and Singles. */
	const SkeletonShelf = ({ round = false }: { round?: boolean }) => (
		<div className="flex flex-col gap-2">
			<SkeletonHeading />
			<div className="flex gap-1 overflow-hidden">
				{Array.from({ length: 8 }, (_, i) => (
					<div key={i} className={`flex flex-col gap-1.5 shrink-0 p-1.5 ${round ? "w-28 items-center" : "w-32"}`}>
						<div className={`${shape} ${round ? "size-24 rounded-full" : "w-full aspect-square"}`} />
						<div className={`${bone} h-3 ${round ? "w-3/5" : "w-4/5"}`} />
						{!round && <div className={`${bone} h-2.5 w-1/3`} />}
					</div>
				))}
			</div>
		</div>
	);

	/** An album page on its way: full-bleed blurred hero, action bar, clean tracklist card, then details tabs. */
	const SkeletonAlbum = () => {
		const dark = brightness === "dark";
		return (
			<div className="flex flex-col gap-5" aria-hidden="true">
				<div className={`@container -mx-4 px-5 pb-7 ${dark ? "bg-[#ffffff06]" : "bg-[#00000005]"}`} style={{ paddingTop: headerHeight + 28 }}>
					<div className="flex flex-col @tab-sm/tab:flex-row items-start @tab-sm/tab:items-end gap-5 @tab-md/tab:gap-6">
						<div className={`${shape} size-44 @tab-md/tab:size-52 shrink-0 rounded-2xl`} />
						<div className="flex flex-col gap-2.5 flex-1 min-w-0">
							<div className={`${bone} h-3 w-16`} />
							<div className={`${bone} h-10 w-3/5 max-w-md`} />
							<div className={`${bone} h-4 w-56`} />
							<div className="flex gap-1.5 pt-1">
								<div className={`${shape} h-5 w-16 rounded-full`} />
								<div className={`${shape} h-5 w-20 rounded-full`} />
								<div className={`${shape} h-5 w-14 rounded-full`} />
							</div>
						</div>
					</div>
				</div>
				<div className="flex items-center gap-2">
					{[104, 108, 100, 92, 104].map((w, i) => (
						<div key={i} className={`${shape} h-10 rounded-xl`} style={{ width: `${w}px` }} />
					))}
				</div>
				<div className={`rounded-2xl border overflow-hidden ${dark ? "bg-[#ffffff07] border-[#ffffff10]" : "bg-[#00000005] border-[#00000010]"}`}>
					{Array.from({ length: 10 }, (_, i) => (
						<div key={i} className="flex items-center gap-3 px-3.5 py-3">
							<div className={`${bone} w-6 h-3 shrink-0`} />
							<div className="flex flex-col gap-1.5 flex-1 min-w-0">
								<div className={`${bone} h-3.5`} style={{ width: `${32 + ((i * 37) % 36)}%` }} />
								<div className={`${bone} h-2.5 w-28`} />
							</div>
							<div className={`${bone} h-3 w-14 shrink-0 hidden @tab-sm/tab:block`} />
							<div className={`${bone} h-3 w-10 shrink-0`} />
						</div>
					))}
				</div>
				<div className="grid gap-3 @tab-md/tab:grid-cols-2 items-start">
					<SkeletonPanel lines={4} />
					<SkeletonPanel lines={3} />
				</div>
			</div>
		);
	};

	/** An artist page on its way: full-bleed hero with avatar, bio & photo collage, top songs, then release shelves. */
	const SkeletonArtist = () => {
		const dark = brightness === "dark";
		return (
			<div className="flex flex-col gap-5" aria-hidden="true">
				<div className={`@container -mx-4 px-5 pb-8 ${dark ? "bg-[#ffffff06]" : "bg-[#00000005]"}`} style={{ paddingTop: headerHeight + 28 }}>
					<div className="flex items-center justify-between gap-6">
						<div className="flex flex-col gap-4 flex-1 min-w-0 max-w-2xl">
							<div className="flex items-center gap-4">
								<div className={`${shape} size-24 rounded-full shrink-0`} />
								<div className="flex flex-col gap-2 flex-1 min-w-0">
									<div className={`${bone} h-10 w-56 max-w-full`} />
									<div className={`${bone} h-4 w-40`} />
									<div className={`${bone} h-3.5 w-11/12`} />
									<div className={`${bone} h-3.5 w-2/3`} />
								</div>
							</div>
							<div className="flex items-center gap-2.5">
								<div className={`${shape} h-9 w-26 rounded-xl`} />
								<div className={`${shape} h-9 w-24 rounded-xl`} />
								<div className={`${shape} h-9 w-26 rounded-xl`} />
							</div>
						</div>
						<div className="hidden @3xl:flex items-stretch gap-2.5 h-50 shrink-0 -mr-5">
							<div className={`${shape} w-36 rounded-2xl`} />
							<div className="flex flex-col gap-2.5 w-36">
								<div className={`${shape} flex-1 rounded-[24px]`} />
								<div className={`${shape} flex-1 rounded-[24px]`} />
							</div>
							<div className={`${shape} w-24 rounded-l-2xl`} />
						</div>
					</div>
				</div>
				<div className="flex flex-col gap-2.5">
					{Array.from({ length: 4 }, (_, i) => (
						<div key={i} className={`flex items-center gap-3 h-17 px-4 rounded-2xl ${dark ? "bg-[#ffffff10]" : "bg-[#00000008]"}`}>
							<div className={`${bone} size-12 rounded-lg shrink-0`} />
							<div className="flex flex-col gap-1.5 flex-1 min-w-0">
								<div className={`${bone} h-3.5`} style={{ width: `${30 + ((i * 37) % 30)}%` }} />
								<div className={`${bone} h-3 w-24`} />
							</div>
							<div className={`${bone} h-3.5 w-20 shrink-0 hidden @tab-sm/tab:block`} />
							<div className={`${bone} h-3.5 w-32 shrink-0 hidden @tab-md/tab:block`} />
						</div>
					))}
				</div>
				<div className="flex flex-col gap-5 mt-1">
					<SkeletonShelf />
					<SkeletonShelf />
					<SkeletonShelf round />
				</div>
			</div>
		);
	};

	/** A playlist on its way: its cover and name, the play buttons, then its songs. */
	const SkeletonPlaylist = () => (
		<div className="flex flex-col gap-4" aria-hidden="true">
			<div className="flex flex-wrap items-end gap-5 px-1">
				<div className={`${shape} size-36 shrink-0 rounded-xl`} />
				<div className="flex flex-col gap-2 flex-1 min-w-0">
					<div className={`${bone} h-3 w-16`} />
					<div className={`${bone} h-8 w-1/2`} />
					<div className={`${bone} h-3 w-28`} />
				</div>
			</div>
			<div className="flex items-center gap-2 px-1">
				<div className={`${shape} h-8 w-24 rounded-full`} />
				<div className={`${shape} h-8 w-28 rounded-full`} />
			</div>
			<SkeletonTracks count={10} />
		</div>
	);

	const EmptyState = ({ message }: { message: string }) => (
		<div className="flex flex-col items-center justify-center py-12 text-(--text-tertiary)">
			<MusicalNoteIcon className="size-12 opacity-30 mb-2" />
			<span>{message}</span>
		</div>
	);

	/** `list` is what clicking the row plays from (the album, playlist, chart…); `radio` starts a station from the clicked song instead. */
	const TrackRow = ({ track, index, list, radio, compact = false }: { track: MusicTrack; index?: number; list?: MusicTrack[]; radio?: boolean; compact?: boolean }) => (
		<div
			className={`group @container flex items-center gap-3 p-2 px-3 rounded-lg cursor-pointer duration-150 ${brightness === "dark" ? "hover:bg-[#ffffff12]" : "hover:bg-[#00000008]"}`}
			onClick={() => (radio ? void startRadio(track.artist, track.title, trackToFracital(track)) : handlePlay(track, list))}
			onContextMenu={e => {
				e.preventDefault();
				openSongMenu(e, track);
			}}
		>
			{index !== undefined && <span className="w-5 shrink-0 text-right text-sm text-(--text-tertiary) group-hover:hidden">{index + 1}</span>}
			{index !== undefined && <PlayIcon className="hidden shrink-0 group-hover:block size-4 w-5 text-(--text-primary)" />}
			<img src={track.artwork} alt="" className="size-10 shrink-0 rounded object-cover bg-(--tertiary)" loading="lazy" />
			<div className="flex flex-col items-start flex-1 min-w-0">
				<span title={track.title} className={`w-full text-sm font-medium ${track.explicit ? "flex items-center gap-1 min-w-0" : "truncate"}`}>
					{track.explicit ? <span className="truncate">{track.title}</span> : track.title}
					{track.explicit && <span className="shrink-0 text-[10px] px-1 py-0.5 rounded bg-(--text-tertiary) text-(--secondary) font-bold leading-none">E</span>}
				</span>
				<span className="w-full text-xs text-(--text-tertiary) truncate">
					{splitArtistCredit(track.artist).map((name, i, all) => (
						<span key={`${name}-${i}`}>
							<span
								title={name}
								className="cursor-pointer hover:underline hover:text-(--text-secondary)"
								onClick={e => {
									e.stopPropagation();
									// The primary credit can use the known id; collaborators resolve by name.
									if (i === 0 && track.artistId && all.length === 1) openArtist(track.artistId);
									else openArtistByName(name);
								}}
							>
								{name}
							</span>
							{i < all.length - 1 && <span>, </span>}
						</span>
					))}
				</span>
			</div>
			{!compact && track.album && (
				<span
					title={track.album}
					className="text-xs text-(--text-tertiary) hover:text-(--text-secondary) truncate max-w-32 cursor-pointer hover:underline hidden @tab-sm/tab:block"
					onClick={e => {
						e.stopPropagation();
						openSongAlbum(track);
					}}
				>
					{track.album}
				</span>
			)}
			{!compact && <PlayCount title={track.title} artist={track.artist} className="text-xs font-medium text-(--text-secondary) w-20 text-right shrink-0 hidden @tab-sm/tab:block" />}
			<span className="text-xs text-(--text-tertiary) w-10 shrink-0 text-right tabular-nums">{formatDuration(track.duration)}</span>
			<AddToPlaylistButton
				track={track}
				buttonClassName="opacity-0 group-hover:opacity-100 hidden @lg:block p-1 rounded-full hover:bg-(--text-primary)/14 cursor-pointer duration-150"
				iconClassName="size-4 text-(--text-secondary)"
			/>
			<button
				className="opacity-0 group-hover:opacity-100 hidden @lg:block p-1 rounded-full hover:bg-(--text-primary)/14 duration-150"
				title="Start radio from this song"
				onClick={e => {
					e.stopPropagation();
					startRadio(track.artist, track.title, trackToFracital(track));
				}}
			>
				<RadioIcon className="size-4 text-(--text-secondary)" />
			</button>
			<button
				className="opacity-0 group-hover:opacity-100 hidden @lg:block p-1 rounded-full hover:bg-(--text-primary)/14 duration-150"
				title="Play next"
				onClick={e => {
					e.stopPropagation();
					handlePlayNext(track);
				}}
			>
				<BarsArrowUpIcon className="size-4 text-(--text-secondary)" />
			</button>
			<button
				className="opacity-0 group-hover:opacity-100 hidden @lg:block p-1 rounded-full hover:bg-(--text-primary)/14 duration-150"
				title="Add to queue"
				onClick={e => {
					e.stopPropagation();
					handleQueue(track);
				}}
			>
				<QueueListIcon className="size-4 text-(--text-secondary)" />
			</button>
			{/* Plain title: the icon button's only accessible name. */}
			<button className={`p-1 rounded-full cursor-pointer duration-150 ${brightness === "dark" ? "hover:bg-[#ffffff20]" : "hover:bg-[#00000012]"}`} title="More" onClick={e => openSongMenu(e, track)}>
				<EllipsisHorizontalIcon className="size-5 text-(--text-secondary)" />
			</button>
		</div>
	);

	/** A song's title or album text opens its album (resolving by album name or track when albumId is absent). */
	const openSongAlbum = (track: MusicTrack) => void (track.albumId ? openAlbum(track.albumId) : track.album ? openAlbumByName(track.album, splitArtistCredit(track.artist)[0] || track.artist) : openAlbumForTrack(track.title, track.artist));
	/** A song's artist: by id for a solo credit, by name for each collaborator. */
	const openSongArtist = (track: MusicTrack, name: string, index: number, count: number) => void (index === 0 && count === 1 && track.artistId ? openArtist(track.artistId) : openArtistByName(name));

	/** Opens the "⋯" menu for a song card. */
	const openSongMenu = (e: React.MouseEvent, track: MusicTrack, opts?: { onNavigate?: () => void }) => {
		e.stopPropagation();
		const liked = isLiked(usePlaylistStore.getState(), track.title, track.artist);
		const isButton = e.type === "click" && e.currentTarget instanceof HTMLButtonElement;
		const rect = isButton ? e.currentTarget.getBoundingClientRect() : null;
		const position = rect ? { x: rect.right, y: rect.bottom + 6 } : { x: e.clientX, y: e.clientY };
		const align: "start" | "end" = rect ? "end" : "start";
		const go = (fn: () => void) => () => {
			opts?.onNavigate?.();
			onBrowse?.();
			fn();
		};
		const items: MenuItem[] = [
			{ title: <HolyText text="Play" />, onClick: () => handlePlay(track), icon: <PlayIcon className="size-5" /> },
			{ title: <HolyText text="Play next" />, onClick: () => handlePlayNext(track), icon: <BarsArrowUpIcon className="size-5" /> },
			{ title: <HolyText text="Add to queue" />, onClick: () => handleQueue(track), icon: <QueueListIcon className="size-5" /> },
			{ title: <HolyText text={liked ? "Remove from Liked Songs" : "Add to Liked Songs"} />, onClick: () => toggleLike(track), icon: liked ? <HeartIcon className="size-5 text-[#ff3b5c]" /> : <HeartOutlineIcon className="size-5" /> },
			playlistMenu(track),
			{ title: <HolyText text="Start radio" />, onClick: () => startRadio(track.artist, track.title, trackToFracital(track)), icon: <RadioIcon className="size-5" /> },
			{
				title: <HolyText text="Go to album" />,
				onClick: go(() => openSongAlbum(track)),
				icon: <MusicalNoteIcon className="size-5" />,
			},
			{ title: <HolyText text="Go to artist" />, onClick: go(() => openArtistByName(splitArtistCredit(track.artist)[0] || track.artist)), icon: <UserIcon className="size-5" /> },
		];
		setSongMenu({ id: ++songMenuSeq.current, items, position, align });
	};

	/** Plays a list from `index`, queueing the rest after it (Your Library shelves). */
	const playListFrom = (list: MusicTrack[], index: number) => {
		if (list[index]) handlePlay(list[index], list);
	};

	// --- Not configured state ---

	if (!configured) {
		return (
			<div className="flex flex-col items-center justify-center h-full gap-4 text-(--text-tertiary)">
				<MusicalNoteIcon className="size-16 opacity-20" />
				<h2 className="text-lg font-semibold text-(--text-primary)">Digital Library</h2>
				<p className="text-sm text-center max-w-sm">Music server not configured. Set the API URL in settings to enable search and streaming.</p>
			</div>
		);
	}

	// --- Pages ---

	const playAlbumDirect = (album: MusicAlbum) => {
		void getAlbum(album.id)
			.then(detail => {
				if (detail.tracks?.length) handlePlayAll(detail.tracks);
				else void openAlbum(album.id);
			})
			.catch(() => void openAlbum(album.id));
	};

	const HomePage = () => {
		const dark = brightness === "dark";
		return (
			<div className="flex flex-col gap-6">
				<YourLibrary mode="browse" dark={dark} onPlayList={playListFrom} onOpenArtist={openArtistByName} onOpenAlbum={openAlbumByName} onOpenAlbumId={openAlbum} onOpenPlaylist={openPlaylist} onSongMenu={openSongMenu} onOpenSongAlbum={openSongAlbum} />
				{!chartsLoaded && (
					<>
						<div className="flex flex-col gap-2">
							<SkeletonHeading />
							<SkeletonCards count={8} />
						</div>
						<div className="flex flex-col gap-2">
							<SkeletonHeading />
							<SkeletonTracks count={10} />
						</div>
					</>
				)}
				{chartAlbums.length > 0 && (
					<Shelf title={<HolyText text="Popular Right Now" />} dark={dark} gridMin={164}>
						{chartAlbums.map(album => (
							<SearchAlbumCard
								key={album.id}
								album={album}
								saved={savedAlbums.some(a => a.id === album.id)}
								dark={dark}
								className="w-40 shrink-0"
								onOpenAlbum={a => void openAlbum(a.id)}
								onOpenArtist={id => void openArtist(id)}
								onOpenArtistByName={name => void openArtistByName(name)}
								onPlayAlbum={playAlbumDirect}
							/>
						))}
					</Shelf>
				)}
				{chartTracks.length > 0 && (
					<div className="flex flex-col gap-2.5">
						<div className="flex items-center justify-between px-1">
							<div className="flex items-center gap-2">
								<FireIcon className="size-5 text-(--accent)" />
								<HolyText as="h2" text="Trending Now" className="text-base font-extrabold tracking-tight" />
							</div>
							<button
								type="button"
								className="inline-flex items-center gap-1.5 text-xs font-bold px-3.5 py-1.5 rounded-full bg-(--accent) text-white hover:brightness-110 cursor-pointer duration-150"
								onClick={() => handlePlayAll(chartTracks)}
							>
								<PlayIcon className="size-3.5" />
								<HolyText text="Play all" />
							</button>
						</div>
						<div className={`flex flex-col rounded-2xl p-1.5 border ${dark ? "bg-[#ffffff06] border-[#ffffff10]" : "bg-[#00000004] border-[#00000010]"}`}>
							{chartTracks.slice(0, 25).map((track, i) => (
								<TrackRow key={track.id} track={track} index={i} list={chartTracks} />
							))}
						</div>
					</div>
				)}
			</div>
		);
	};

	// My Music opens albums/artists in Browse, so the host switches sections first.
	const viaBrowse =
		<A extends unknown[]>(open: (...args: A) => unknown) =>
		(...args: A) => {
			onBrowse?.();
			void open(...args);
		};
	const MyMusicPage = () => (
		<div className="flex flex-col gap-6 pt-2">
			<YourLibrary
				mode="library"
				dark={brightness === "dark"}
				onPlayList={playListFrom}
				onOpenArtist={viaBrowse(openArtistByName)}
				onOpenAlbum={viaBrowse(openAlbumByName)}
				onOpenAlbumId={viaBrowse(openAlbum)}
				onOpenPlaylist={viaBrowse(openPlaylist)}
				onSongMenu={openSongMenu}
				onOpenSongAlbum={viaBrowse(openSongAlbum)}
				uploads={myMusicUploads}
			/>
			{!myMusicUploads && myMusic}
		</div>
	);

	const PlaylistPage = () => {
		if (!playlistView) return null;
		const liked = playlistView.id === "liked";
		const list = liked ? likedSongs : playlistView.tracks;
		// Live name, so a rename shows right away.
		const name = liked ? "Liked Songs" : (playlistSummaries.find(p => p.id === playlistView.id)?.name ?? playlistView.name);
		const covers = [...new Set(list.map(t => t.artwork).filter(Boolean))].slice(0, 4);
		const pill = `flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-sm font-semibold cursor-pointer duration-150 ${brightness === "dark" ? "bg-[#ffffff15] hover:bg-[#ffffff25]" : "bg-[#00000010] hover:bg-[#00000020]"}`;
		const remove = (track: MusicTrack) => {
			if (liked) return toggleLike(track);
			setPlaylistView(v => v && { ...v, tracks: v.tracks.filter(t => t.id !== track.id) });
			removeFromPlaylist(playlistView.id, track.id).catch(() => void openPlaylist(playlistView.id, false));
		};
		return (
			<div className="flex flex-col gap-4">
				<div className="flex flex-wrap items-end gap-5 px-1">
					<div className="size-36 shrink-0 rounded-xl overflow-hidden shadow-lg bg-(--tertiary)">
						{liked ? (
							<div className="flex items-center justify-center size-full bg-linear-to-br from-[#ff3b5c] to-[#7b2ff7]">
								<HeartIcon className="size-16 text-white" />
							</div>
						) : covers.length >= 4 ? (
							<div className="grid grid-cols-2 size-full">
								{covers.map(src => (
									<img key={src} src={src} alt="" className="size-full object-cover" />
								))}
							</div>
						) : covers[0] ? (
							<img src={covers[0]} alt="" className="size-full object-cover" />
						) : (
							<div className="flex items-center justify-center size-full">
								<ListBulletIcon className="size-14 text-(--text-tertiary)" />
							</div>
						)}
					</div>
					<div className="flex flex-col gap-1.5 min-w-0">
						<span className="text-xs font-semibold uppercase tracking-wide text-(--text-tertiary)">
							<HolyText text="Playlist" />
						</span>
						{/* Playlist names are the user's own text. */}
						<h1 className="text-3xl font-bold truncate">{liked ? <HolyText text="Liked Songs" /> : name}</h1>
						<span className="text-sm text-(--text-tertiary)">
							<HolyText text={`${list.length} ${list.length === 1 ? "song" : "songs"}`} />
						</span>
						<div className="flex flex-wrap gap-2 pt-1">
							<button className={`${pill} text-white! bg-(--accent)! hover:brightness-110`} disabled={!list.length} onClick={() => handlePlayAll(list)}>
								<PlayIcon className="size-4" /> <HolyText text="Play" />
							</button>
							{!liked && (
								<button className={pill} onClick={() => openModal(<PlaylistNameDialog playlist={{ id: playlistView.id, name }} />)}>
									<HolyText text="Rename" />
								</button>
							)}
							{!liked && (
								<button
									className={`${pill} ${confirmDelete ? "text-white! bg-[#c4302b]!" : ""}`}
									onClick={() => {
										if (!confirmDelete) return setConfirmDelete(true);
										void deletePlaylist(playlistView.id).then(() => {
											setPlaylistView(null);
											setPage("home");
											syncUrl();
										});
									}}
								>
									<HolyText text={confirmDelete ? "Delete for good?" : "Delete"} />
								</button>
							)}
						</div>
					</div>
				</div>
				{list.length === 0 ? (
					<EmptyState message={liked ? "Songs you like show up here." : "Add songs from any song's menu (⋯ → Add to playlist)."} />
				) : (
					<div className="flex flex-col">
						{list.map((track, i) => (
							<div key={`${track.id}-${i}`} className="group/row flex items-center gap-1">
								<div className="flex-1 min-w-0">
									<TrackRow track={track} index={i} list={list} />
								</div>
								{/* Plain title: the icon button's only accessible name. */}
								<button title={liked ? "Remove from Liked Songs" : "Remove from playlist"} className="shrink-0 p-1.5 rounded-full opacity-0 group-hover/row:opacity-100 text-(--text-secondary) hover:text-(--text-primary) hover:bg-(--text-primary)/14 cursor-pointer duration-150" onClick={() => remove(track)}>
									<XMarkIcon className="size-4" />
								</button>
							</div>
						))}
					</div>
				)}
			</div>
		);
	};

	const renderSearchPage = () => (
		<MusicSearchView
			query={committedQuery}
			loading={loading}
			error={error}
			tracks={tracks}
			albums={albums}
			artists={artists}
			dark={brightness === "dark"}
			recents={searchRecents}
			savedAlbums={savedAlbums}
			renderTrackRow={(track, i, list, compact) => <TrackRow key={track.id} track={track} index={i} list={list} radio={!list} compact={compact} />}
			onRunQuery={runSearchQuery}
			onRemoveRecent={removeSearchRecent}
			onClearRecents={clearSearchRecents}
			onPlayTrack={track => {
				recordSearchRecent({ q: track.title, label: track.title, sub: track.artist, artwork: track.artwork, kind: "track", id: track.id });
				handlePlay(track);
			}}
			onPlayAll={handlePlayAll}
			onOpenArtist={id => void openArtist(id)}
			onOpenArtistByName={name => void openArtistByName(name)}
			onOpenAlbum={id => void openAlbum(id)}
			onOpenPlaylist={id => void openPlaylist(id)}
			onToggleSaveAlbum={toggleAlbum}
			onRecordRecent={recordSearchRecent}
			onSongMenu={openSongMenu}
		/>
	);

	const renderAlbumPage = () => {
		if (!albumDetail) return null;
		const { album } = albumDetail;
		const info = albumInfo?.id === album.id ? albumInfo.data : undefined;
		const zoomSrc = (album.artwork || "").replace(/\d+x\d+bb/, "1500x1500bb");
		return (
			<>
				<AlbumView
					detail={albumDetail}
					info={info}
					dark={brightness === "dark"}
					headerHeight={headerHeight}
					savedAlbums={savedAlbums}
					onPlayTrack={(track, list) => handlePlay(track, list)}
					onPlayAll={handlePlayAll}
					onShuffle={handleShuffle}
					onPlayNext={handlePlayNext}
					onQueue={handleQueue}
					onToggleSaveAlbum={toggleAlbum}
					onOpenAlbum={id => void openAlbum(id)}
					onPlayAlbumDirect={playAlbumDirect}
					onOpenArtist={id => void openArtist(id)}
					onOpenArtistByName={name => void openArtistByName(name)}
					onOpenTab={openTab}
					onSongMenu={openSongMenu}
					onOpenCustomMenu={openCustomMenu}
					onZoomArt={() => setArtZoom(true)}
				/>
				{artZoom && zoomSrc && <ArtworkLightbox src={zoomSrc} title={cleanAlbumTitle(album.title)} onClose={() => setArtZoom(false)} />}
			</>
		);
	};

	const openTab = (url: string, title: string) => useTabsStore.getState().newTab({ id: createId(), url, displayUrl: url, title, icon: null, current: true });

	/** Plays the Artist Pick: from the loaded top songs if it's there, else via search. */
	const playPick = async (pick: ArtistPick) => {
		const norm = (x: string) => x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
		const local = artistDetail?.tracks.find(t => (pick.trackId && t.id === pick.trackId) || norm(t.title) === norm(pick.title));
		if (local) return handlePlay(local);
		const res = await searchTracks(`${pick.artist} ${pick.title}`, 5).catch(() => null);
		const hit = res?.tracks.find(t => norm(t.title) === norm(pick.title)) ?? res?.tracks[0];
		if (hit) handlePlay(hit);
	};

	/** Plays the studio audio track for a music video: from the loaded top songs if present, else via search. */
	const playVideoSong = async (video: ArtistMusicVideo) => {
		if (!artistDetail) return;
		const norm = (x: string) => x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
		const target = norm(video.title);
		const local = artistDetail.tracks.find(t => norm(t.title) === target || norm(t.title).includes(target) || target.includes(norm(t.title)));
		if (local) return handlePlay(local);
		const res = await searchTracks(`${artistDetail.artist.name} ${video.title}`, 5).catch(() => null);
		const hit = res?.tracks.find(t => norm(t.title) === target) ?? res?.tracks[0];
		if (hit) handlePlay(hit);
	};

	/** Plays an artist's music video in the fullscreen player, queueing the rest of their videos after it. */
	const playArtistVideo = (index: number) => {
		if (!artistDetail || !artistVideos.length) return;
		const artistMeta = { id: artistDetail.artist.id, name: artistDetail.artist.name };
		const videoTracks = artistVideos.map(v => musicVideoToFracital(v, artistMeta));
		playList(videoTracks, index);
		warmVideoStream(artistVideos[index + 1]?.videoId);
		openMusicPlayer("video");
	};

	const queueArtistVideoNext = (video: ArtistMusicVideo) => {
		if (!artistDetail) return;
		const track = musicVideoToFracital(video, { id: artistDetail.artist.id, name: artistDetail.artist.name });
		queueNext([track]);
		warmVideoStream(video.videoId);
	};

	const queueArtistVideo = (video: ArtistMusicVideo) => {
		if (!artistDetail) return;
		const track = musicVideoToFracital(video, { id: artistDetail.artist.id, name: artistDetail.artist.name });
		addTracks([track]);
		warmVideoStream(video.videoId);
	};

	const queueAllArtistVideos = () => {
		if (!artistDetail || !artistVideos.length) return;
		const artistMeta = { id: artistDetail.artist.id, name: artistDetail.artist.name };
		addTracks(artistVideos.map(v => musicVideoToFracital(v, artistMeta)));
		warmVideoStream(artistVideos[0]?.videoId);
	};

	const openVideoMenu = (e: React.MouseEvent, video: ArtistMusicVideo, index: number) => {
		e.stopPropagation();
		if (!artistDetail) return;
		const artistName = artistDetail.artist.name;
		const watchUrl = `https://www.youtube.com/watch?v=${video.videoId}`;
		openCustomMenu({
			position: { x: e.clientX, y: e.clientY },
			items: [
				{ title: <HolyText text="Watch in fullscreen player" />, icon: <FilmIcon className="size-5" />, onClick: () => playArtistVideo(index) },
				{ title: <HolyText text="Play next" />, icon: <BarsArrowUpIcon className="size-5" />, onClick: () => queueArtistVideoNext(video) },
				{ title: <HolyText text="Add to queue" />, icon: <QueueListIcon className="size-5" />, onClick: () => queueArtistVideo(video) },
				{ title: <HolyText text="Play studio song" />, icon: <MusicalNoteIcon className="size-5" />, onClick: () => void playVideoSong(video) },
				{ title: <HolyText text="Open on YouTube" />, icon: <ArrowTopRightOnSquareIcon className="size-5" />, onClick: () => openTab(watchUrl, `${artistName} — ${video.title}`) },
			],
		});
	};

	const ArtistPage = () => {
		if (!artistDetail) return null;
		const { albums: artistAlbums, tracks: artistTracks, similar } = artistDetail;
		const custom = artistProfile;
		const artist = { ...artistDetail.artist, bio: custom?.bio || artistDetail.artist.bio };
		const dark = brightness === "dark";
		const banner = custom?.banner || artist.banner || artist.picture;
		const avatar = artist.picture || custom?.photos?.[0] || banner;
		const artistFont = FONT_STACK(custom?.font);
		const links = custom?.links?.length ? custom.links : (extras?.links ?? []);
		const chip = `text-xs font-semibold px-3 py-1.5 rounded-full cursor-pointer duration-150 ${dark ? "bg-[#ffffff1a] hover:bg-[#ffffff2c]" : "bg-[#00000010] hover:bg-[#0000001c]"}`;
		const TOP_SONGS_MIN = 4;
		const TOP_SONGS_MAX = 20;
		const rankedSongs = artistTracks.slice(0, TOP_SONGS_MAX);
		const topSongs = topSongsExpanded ? rankedSongs : rankedSongs.slice(0, TOP_SONGS_MIN);
		// iTunes lists clean and explicit editions separately; keep one per title, preferring explicit.
		const dedupe = (list: MusicAlbum[]) => {
			const byTitle = new Map<string, MusicAlbum>();
			for (const a of list) {
				const key = cleanAlbumTitle(a.title).toLowerCase().trim();
				const seen = byTitle.get(key);
				if (!seen || (a.explicit && !seen.explicit)) byTitle.set(key, a);
			}
			return list.filter(a => byTitle.get(cleanAlbumTitle(a.title).toLowerCase().trim()) === a);
		};
		const albumsAndEps = dedupe(artistAlbums.filter(a => (a.type ?? "album") === "album" || a.type === "ep"));
		const singles = dedupe(artistAlbums.filter(a => a.type === "single"));
		const heroBlurb = custom?.announcement || artist.bio || "";
		const myArtistPlays = myPlays[`artist:${artist.name.toLowerCase()}`];

		// Everything for the "all photos" modal: artist photos first, then release covers.
		const mediaPhotos = [...new Set([...(custom?.photos ?? []), banner, ...(extras?.images ?? [])].filter((u): u is string => !!u && !u.includes("/images/artist//")))].map(src => ({ src, label: "" }));
		const mediaCovers = [...albumsAndEps, ...singles]
			.filter(a => a.artwork)
			.map(a => ({ src: artworkHighRes(a.artwork), label: cleanAlbumTitle(a.title) }))
			.filter((m, i, all) => all.findIndex(x => x.src === m.src) === i && !mediaPhotos.some(p => p.src === m.src));
		const media = [...mediaPhotos, ...mediaCovers];
		const gallery = [...new Set([...(custom?.photos ?? []), ...(extras?.images ?? []).filter(u => u !== banner), ...albumsAndEps.map(a => artworkHighRes(a.artwork)), ...singles.map(a => artworkHighRes(a.artwork))])].slice(0, 4);

		const following = savedArtists.some(a => a.id === artist.id);
		const openLink = (url: string, title: string) => useTabsStore.getState().newTab({ id: createId(), url, displayUrl: url, title, icon: null, current: true });
		const openMediaAt = (src?: string) => {
			if (!media.length) return;
			const idx = src ? media.findIndex(m => m.src === src) : -1;
			setMediaIndex(idx >= 0 ? idx : null);
			setMediaOpen(true);
		};

		const glassBtn = "flex items-center gap-2.5 whitespace-nowrap shrink-0 h-9 px-4 rounded-xl font-semibold text-sm text-white bg-white/22 hover:bg-white/32 backdrop-blur-md shadow-sm cursor-pointer duration-150 disabled:opacity-55";

		return (
			<div className="flex flex-col gap-4">
				{/* Full-bleed atmospheric hero fading smoothly into the page surface; top padding reserves space for the floating menu */}
				<div className="@container relative -mx-4 px-5 pb-8" style={{ paddingTop: headerHeight + 28 }}>
					{/* Full-bleed background banner + soft fade into page background */}
					<div className="pointer-events-none select-none absolute inset-0 overflow-hidden">
						{banner && <img src={banner} alt="" className="size-full object-cover object-[center_22%] scale-[1.02]" />}
						<div
							className="absolute inset-0"
							style={{
								background: dark
									? "linear-gradient(180deg, rgba(12,12,16,0.58) 0%, rgba(16,16,20,0.40) 30%, rgba(16,16,20,0.58) 64%, var(--secondary) 100%)"
									: "linear-gradient(180deg, rgba(12,12,16,0.62) 0%, rgba(16,16,20,0.44) 30%, rgba(16,16,20,0.54) 66%, var(--secondary) 100%)",
							}}
						/>
						<div className="absolute inset-0 bg-linear-to-r from-black/45 via-transparent to-black/20" />
					</div>

					<div className="relative flex items-start justify-between gap-6">
						{/* Left: Avatar + Identity + Bio/Announcement + Action Buttons */}
						<div className="flex flex-col gap-3.5 min-w-0 flex-1 max-w-2xl">
							<div className="flex items-start gap-4 min-w-0">
								{avatar ? (
									<button type="button" onClick={() => openMediaAt(avatar)} className="relative mt-1 size-22 @tab-sm/tab:size-26 rounded-full overflow-hidden shrink-0 bg-(--tertiary) shadow-2xl ring-2 ring-white/20 cursor-pointer group">
										<img src={avatar} alt={artist.name} className="size-full object-cover group-hover:scale-105 duration-200" />
									</button>
								) : (
									<div className="flex items-center justify-center mt-1 size-22 @tab-sm/tab:size-26 rounded-full shrink-0 bg-white/15 text-3xl font-extrabold text-white shadow-xl">
										{artist.name.charAt(0).toUpperCase()}
									</div>
								)}

								<div className="flex flex-col min-w-0 gap-0.5">
									<div className="flex items-center gap-2 min-w-0">
										{custom?.logo && <img src={custom.logo} alt="" className="h-10 @3xl:h-12 w-auto max-w-32 shrink-0 object-contain drop-shadow" />}
										<FitTitle className={`tracking-tight leading-none text-white drop-shadow-sm ${custom?.font ? "font-normal" : "font-extrabold"}`} style={{ fontFamily: artistFont }} max={48} min={24}>
											{artist.name}
										</FitTitle>
										{custom?.verified && (
											<span title="Verified artist" className="shrink-0">
												<CheckBadgeIcon className="size-7 text-[#3d91ff] drop-shadow" />
											</span>
										)}
									</div>

									{/* Listeners / Fans stat */}
									{artist.listeners ? (
										<span className="text-base @tab-sm/tab:text-lg font-bold text-white/80 leading-tight drop-shadow-xs" title="Last.fm listeners">
											<HolyRich as="span">
												<HolyDynamic>{formatCount(artist.listeners)}</HolyDynamic> Monthly listeners
											</HolyRich>
											{!!myArtistPlays && (
												<HolyRich as="span" className="text-sm font-semibold text-white/65">
													{" "}
													· you: <HolyDynamic>{formatCount(myArtistPlays)}</HolyDynamic>
												</HolyRich>
											)}
										</span>
									) : (
										!!artist.fans && (
											<span className="text-base @tab-sm/tab:text-lg font-bold text-white/80 leading-tight">
												<HolyRich as="span">
													<HolyDynamic>{formatCount(artist.fans)}</HolyDynamic> fans
												</HolyRich>
											</span>
										)
									)}

									{/* Announcement / Bio with clickable links — grows banner smoothly, scrolls only when very tall */}
									{heroBlurb && (
										<ArtistBio
											collapsedText={heroBlurb}
											expandedText={artist.bio || heroBlurb}
											expanded={bioExpanded}
											onToggle={() => setBioExpanded(b => !b)}
											onOpenUrl={url => openLink(url, artist.name)}
										/>
									)}
								</div>
							</div>

							{/* Action Buttons Row: Shuffle, Radio (+ settings), Follow, and official links */}
							<div className="relative flex flex-wrap items-center gap-2.5">
								{rankedSongs.length > 0 && (
									<button type="button" className={glassBtn} onClick={() => handleShuffle(rankedSongs)}>
										<HolyText text="Shuffle" />
										<ShuffleIcon className="size-4" />
									</button>
								)}

								<div ref={radioMenuRef} className="relative flex items-stretch h-9">
									<button
										type="button"
										className={`${glassBtn} h-full rounded-r-none pr-3`}
										disabled={radioLoading}
										onClick={() => startRadio(artist.name)}
										title="Start a station seeded by this artist"
									>
										<HolyText text={radioLoading ? "Tuning…" : "Radio"} />
										<RadioIcon className="size-4" />
									</button>
									<button
										type="button"
										aria-expanded={showRadioSettings}
										className={`flex items-center justify-center h-full px-2.5 rounded-r-xl border-l border-white/15 text-white backdrop-blur-md shadow-sm cursor-pointer duration-150 ${showRadioSettings ? "bg-white/34" : "bg-white/22 hover:bg-white/32"}`}
										title="Radio settings"
										onClick={() => setShowRadioSettings(s => !s)}
									>
										<AdjustmentsHorizontalIcon className="size-4" />
									</button>
									{showRadioSettings && (
										<div className="qp-box-down absolute left-0 top-11 z-30 flex flex-col gap-3.5 w-72 p-4 rounded-2xl bg-(--secondary) text-(--text-primary) inset-shadow-(--inset-shadow-primary) shadow-[0_12px_32px_-8px_#000000b0]">
											<div className="flex flex-col gap-2">
												<div className="flex items-center justify-between gap-2 text-xs">
													<HolyText text="Variety" className="font-semibold text-(--text-primary)" />
													<span className="px-2 py-0.5 rounded-full bg-(--tertiary) text-[11px] font-semibold text-(--text-secondary)">
														<HolyText text={radioVariety < 25 ? "This artist" : radioVariety < 60 ? "Balanced mix" : "Discover similar"} />
													</span>
												</div>
												<Slider
													min={0}
													max={100}
													value={radioVariety}
													onChange={next => saveRadioPrefs(next, radioLength)}
												/>
												<div className="flex justify-between text-[11px] text-(--text-tertiary)">
													<HolyRich as="span" className="truncate max-w-[55%]">
														Only <HolyDynamic>{artist.name}</HolyDynamic>
													</HolyRich>
													<HolyText text="Similar artists" className="shrink-0" />
												</div>
											</div>
											<div className="border-t border-(--tertiary)" />
											<div className="flex flex-col gap-2">
												<div className="flex items-center justify-between gap-2 text-xs">
													<HolyText text="Station length" className="font-semibold text-(--text-primary)" />
													<span className="px-2 py-0.5 rounded-full bg-(--tertiary) text-[11px] font-semibold tabular-nums text-(--text-secondary)">
														<HolyRich as="span">
															<HolyDynamic>{radioLength}</HolyDynamic> tracks
														</HolyRich>
													</span>
												</div>
												<Slider
													min={10}
													max={50}
													step={5}
													value={radioLength}
													onChange={next => saveRadioPrefs(radioVariety, next)}
												/>
											</div>
										</div>
									)}
								</div>

								<button
									type="button"
									className={
										following
											? "flex items-center gap-2 whitespace-nowrap shrink-0 h-9 px-4 rounded-xl font-semibold text-sm bg-(--accent) text-white hover:brightness-110 shadow-sm cursor-pointer duration-150"
											: glassBtn
									}
									onClick={() => toggleArtist({ id: artist.id, name: artist.name, picture: artist.picture })}
									title={following ? "Unfollow — remove from Your Library" : "Follow — add to Your Library"}
								>
									<HolyText text={following ? "Following" : "Follow"} />
									{following ? <CheckIcon className="size-4" /> : <PlusIcon className="size-4 stroke-current stroke-1" />}
								</button>

								{links.length > 0 && (
									<div ref={moreLinksRef} className="relative flex items-center gap-2 ml-1">
										{links.slice(0, 4).map(l => (
											<button
												key={l.kind}
												type="button"
												className="flex items-center justify-center size-8 rounded-full text-white/80 hover:text-white hover:bg-white/15 cursor-pointer duration-150"
												title={LINK_LABELS[l.kind]}
												onClick={() => openLink(l.url, LINK_LABELS[l.kind])}
											>
												<LinkIcon kind={l.kind} small />
											</button>
										))}
										{links.length > 4 && (
											<button
												type="button"
												aria-expanded={showMoreLinks}
												className={`flex items-center justify-center size-8 rounded-full text-white/80 hover:text-white cursor-pointer duration-150 ${showMoreLinks ? "bg-white/22 text-white" : "hover:bg-white/15"}`}
												title="More links"
												onClick={() => setShowMoreLinks(s => !s)}
											>
												<PlusIcon className="size-4" />
											</button>
										)}
										{showMoreLinks && (
											<div className="qp-box-down absolute left-0 top-10 z-30 flex flex-col p-1.5 min-w-44 rounded-2xl bg-(--secondary) text-(--text-primary) inset-shadow-(--inset-shadow-primary) shadow-[0_12px_32px_-8px_#000000b0]">
												{links.slice(4).map(l => (
													<button
														key={l.kind}
														type="button"
														className="flex items-center gap-2.5 px-2.5 py-2 rounded-xl text-sm font-medium text-left hover:bg-(--tertiary) cursor-pointer duration-150"
														onClick={() => {
															setShowMoreLinks(false);
															openLink(l.url, LINK_LABELS[l.kind]);
														}}
													>
														<LinkIcon kind={l.kind} small />
														{LINK_LABELS[l.kind]}
													</button>
												))}
											</div>
										)}
									</div>
								)}
							</div>
						</div>

						{/* Right: Horizontal masonry photo collage (portrait + 2 stacked pill cards + peeking portrait) */}
						{gallery.length > 0 && (
							<div className="hidden @3xl:flex items-stretch gap-2.5 h-50 shrink-0 -mr-5">
								{/* Tile 1: Tall portrait */}
								<button
									type="button"
									onClick={() => openMediaAt(gallery[0])}
									className="relative w-36 h-full rounded-2xl overflow-hidden bg-(--tertiary) shadow-xl cursor-pointer group"
								>
									{gallery[0] && <img src={gallery[0]} alt="" className="size-full object-cover group-hover:scale-105 duration-300" loading="lazy" />}
								</button>

								{/* Tile 2 & 3: Two stacked pill-rounded landscape cards */}
								{(gallery[1] || gallery[2]) && (
									<div className="flex flex-col justify-between gap-2.5 w-36 h-full">
										<button
											type="button"
											onClick={() => openMediaAt(gallery[1])}
											className="relative flex-1 min-h-0 rounded-[24px] overflow-hidden bg-(--tertiary) shadow-xl cursor-pointer group"
										>
											{gallery[1] && <img src={gallery[1]} alt="" className="size-full object-cover group-hover:scale-105 duration-300" loading="lazy" />}
										</button>
										<button
											type="button"
											onClick={() => openMediaAt(gallery[2])}
											className="relative flex-1 min-h-0 rounded-[24px] overflow-hidden bg-(--tertiary) shadow-xl cursor-pointer group"
										>
											{gallery[2] && <img src={gallery[2]} alt="" className="size-full object-cover group-hover:scale-105 duration-300" loading="lazy" />}
										</button>
									</div>
								)}

								{/* Tile 4: Peeking right portrait + "+N" all-media button */}
								{gallery[3] && (
									<button
										type="button"
										onClick={() => openMediaAt()}
										title={`See all photos & media (${media.length})`}
										className="relative w-24 h-full rounded-l-2xl overflow-hidden bg-(--tertiary) shadow-xl cursor-pointer group"
									>
										<img src={gallery[3]} alt="" className="size-full object-cover group-hover:scale-105 duration-300" loading="lazy" />
										{media.length > 4 && (
											<span className="absolute right-2.5 bottom-2.5 px-2 py-0.5 rounded-full text-[11px] font-bold bg-black/65 text-white backdrop-blur-md">
												+{media.length - 4}
											</span>
										)}
									</button>
								)}
							</div>
						)}
					</div>
				</div>

				{/* Optional Artist Pick */}
				{custom?.pick && (
					<button
						type="button"
						className={`group flex items-center gap-4 p-3 rounded-2xl text-left cursor-pointer duration-150 ${dark ? "bg-[#3d91ff14] hover:bg-[#3d91ff22] ring-1 ring-[#3d91ff33]" : "bg-[#3d91ff10] hover:bg-[#3d91ff1c]"}`}
						onClick={() => playPick(custom.pick!)}
					>
						<div className="relative shrink-0">
							{custom.pick.artwork ? <img src={custom.pick.artwork} alt="" className="size-15 rounded-xl object-cover" /> : <div className="size-15 rounded-xl bg-(--tertiary)" />}
							<div className="absolute inset-0 hidden group-hover:flex items-center justify-center rounded-xl bg-black/45">
								<PlayIcon className="size-6 text-white" />
							</div>
						</div>
						<div className="flex flex-col min-w-0">
							<span className="flex items-center gap-1 text-[10px] font-bold uppercase tracking-wider text-[#6aaaff]">
								<CheckBadgeIcon className="size-3.5" />
								<HolyText text="Artist Pick" />
							</span>
							<span className="font-bold truncate">{custom.pick.title}</span>
							{custom.pick.note && (
								<span className="text-sm text-(--text-secondary) line-clamp-1" style={{ fontFamily: TEXT_STACK }}>
									{custom.pick.note}
								</span>
							)}
						</div>
					</button>
				)}

				{/* Album-art-tinted Top Songs */}
				{rankedSongs.length > 0 && (
					<div className="flex flex-col gap-2.5">
						{topSongs.map(t => (
							<TopSongCard
								key={t.id}
								track={t}
								list={rankedSongs}
								dark={dark}
								mine={myPlays[songKey(t.title, t.artist)]}
								onPlay={handlePlay}
								onMenu={openSongMenu}
								onOpenAlbum={openSongAlbum}
								onOpenArtist={openSongArtist}
							/>
						))}
						{rankedSongs.length > TOP_SONGS_MIN && (
							<div className="flex items-center justify-center gap-2 pt-0.5">
								<button type="button" className={chip} onClick={() => setTopSongsExpanded(e => !e)}>
									{topSongsExpanded ? (
										<HolyText text="Show Less" />
									) : (
										<HolyRich as="span">
											Show All <HolyDynamic>{rankedSongs.length}</HolyDynamic>
										</HolyRich>
									)}
								</button>
							</div>
						)}
					</div>
				)}

				{/* Discography, Videos & Related Artists */}
				<div className="flex flex-col gap-5 mt-1">
					<Shelf title="Albums" count={albumsAndEps.length} dark={dark} gridMin={152}>
						{albumsAndEps.map(a => (
							<ReleaseTile key={a.id} album={a} dark={dark} onOpen={openAlbum} />
						))}
					</Shelf>
					<Shelf title="Singles" count={singles.length >= 10 ? "10+" : singles.length} dark={dark} gridMin={152}>
						{singles.map(a => (
							<ReleaseTile key={a.id} album={a} dark={dark} onOpen={openAlbum} />
						))}
					</Shelf>
					<ArtistMusicVideosShelf
						videos={artistVideos}
						dark={dark}
						onPlay={playArtistVideo}
						onPlayNext={queueArtistVideoNext}
						onAddToQueue={queueArtistVideo}
						onQueueAll={queueAllArtistVideos}
						onMenu={openVideoMenu}
					/>
					<Shelf title="Fans might also like" dark={dark} gridMin={120}>
						{(similar ?? []).map(s => (
							<div
								key={s.name}
								className={`group flex flex-col items-center gap-2 w-28 @tab-sm/tab:w-30 shrink-0 p-2 rounded-xl cursor-pointer duration-150 ${dark ? "hover:bg-[#ffffff10]" : "hover:bg-[#00000008]"}`}
								onClick={() => openArtistByName(s.name)}
							>
								{s.picture ? (
									<img src={s.picture} alt={s.name} title={s.name} className="size-24 rounded-full object-cover bg-(--tertiary) shadow-md group-hover:scale-[1.03] duration-200" loading="lazy" />
								) : (
									<div title={s.name} className={`flex items-center justify-center size-24 rounded-full text-2xl font-bold shadow-md ${dark ? "bg-[#ffffff15]" : "bg-[#00000012]"} text-(--text-secondary)`}>
										{s.name.charAt(0).toUpperCase()}
									</div>
								)}
								<div className="flex flex-col items-center w-full leading-tight gap-0.5">
									<span title={s.name} className="text-xs font-bold text-center truncate w-full">
										{s.name}
									</span>
									{s.listeners ? (
										<HolyRich as="span" className="text-[11px] font-medium text-(--text-tertiary)">
											<HolyDynamic>{formatCount(s.listeners)}</HolyDynamic> monthly
										</HolyRich>
									) : (
										!!s.fans && (
											<HolyRich as="span" className="text-[11px] font-medium text-(--text-tertiary)">
												<HolyDynamic>{formatCount(s.fans)}</HolyDynamic> fans
											</HolyRich>
										)
									)}
								</div>
							</div>
						))}
					</Shelf>
				</div>

				<div className="flex items-center justify-center gap-2 py-2 text-xs text-(--text-tertiary)">
					{canManage ? (
						<button type="button" className={chip} onClick={() => openTab(`about:artists?page=${encodeURIComponent(artist.id)}`, artist.name)}>
							<HolyText text="Manage this page" />
						</button>
					) : (
						!custom?.verified && (
							<>
								<HolyText text="Is this you?" />
								<button type="button" className={chip} onClick={() => openTab(`about:artists?claim=${encodeURIComponent(artist.id)}&name=${encodeURIComponent(artist.name)}`, "Claim your page")}>
									<HolyText text="Claim this page" />
								</button>
							</>
						)
					)}
				</div>

				{mediaOpen && (
					<MediaModal
						title={artist.name}
						titleFont={artistFont}
						photos={mediaPhotos}
						covers={mediaCovers}
						index={mediaIndex}
						onIndex={setMediaIndex}
						onClose={() => {
							setMediaOpen(false);
							setMediaIndex(null);
						}}
					/>
				)}
			</div>
		);
	};

	const artistBannerOverlay =
		!fullBleedShown &&
		!overrideShown &&
		!showMyMusic &&
		(opening === "artist" || opening === "album" || (!opening && ((page === "artist" && !!artistDetail) || (page === "album" && !!albumDetail))));
	const overHeroArt = artistBannerOverlay && !opening && !headerScrolled;

	const headerControls = (
		<>
			<div className={`flex items-center gap-2 ${fullBleedShown ? "min-w-0 @3xl:shrink-0 @3xl:min-w-auto" : "min-w-0"}`}>
				{page !== "home" && !overrideShown && !fullBleedShown && !showMyMusic && (
					<button
						className={`p-1.5 rounded-lg duration-150 ${overHeroArt ? "hover:bg-white/15" : brightness === "dark" ? "hover:bg-[#ffffff15]" : "hover:bg-[#00000010]"}`}
						onClick={() => {
							setPage("home");
							setAlbumDetail(null);
							setArtistDetail(null);
							syncUrl();
						}}
					>
						<ChartBarIcon className="size-5 text-(--text-secondary)" />
					</button>
				)}
				{nav ?? <h1 className="text-xl font-bold">Digital Library</h1>}
			</div>
			<MusicSearchBar
				searchRef={searchRef}
				value={searchQuery}
				dark={brightness === "dark"}
				overHeroArt={overHeroArt}
				fullBleedShown={fullBleedShown}
				recents={searchRecents}
				onInput={handleSearchInput}
				onCommit={q => runSearchQuery(q)}
				onClear={() => {
					setSearchQuery("");
				}}
				onRemoveRecent={removeSearchRecent}
				onClearRecents={clearSearchRecents}
				onPlayTrack={track => {
					recordSearchRecent({ q: track.title, label: track.title, sub: track.artist, artwork: track.artwork, kind: "track", id: track.id });
					handlePlay(track);
				}}
				onSongMenu={(e, track, onNavigate) => openSongMenu(e, track, { onNavigate })}
				onOpenArtist={id => {
					onBrowse?.();
					void openArtist(id);
				}}
				onOpenArtistByName={name => {
					onBrowse?.();
					void openArtistByName(name);
				}}
				onOpenAlbum={id => {
					onBrowse?.();
					void openAlbum(id);
				}}
				onOpenPlaylist={id => {
					onBrowse?.();
					void openPlaylist(id);
				}}
			/>
		</>
	);

	return (
		<div className="relative flex flex-col h-full w-full overflow-hidden">
			{/* Header: floats over the artist hero banner and gains a frosted backdrop once scrolled; fullBleed hosts it inside itself */}
			{!fullBleedShown && (
				<div
					ref={headerRef}
					style={
						overHeroArt
							? ({
									"--text-primary": "#ffffff",
									"--text-secondary": "rgba(255,255,255,0.82)",
									"--text-tertiary": "rgba(255,255,255,0.65)",
								} as React.CSSProperties)
							: undefined
					}
					className={`flex flex-wrap items-center gap-3 p-4 pb-2 duration-200 ${
						artistBannerOverlay
							? `absolute inset-x-0 top-0 z-20 ${headerScrolled ? "bg-(--secondary)/85 backdrop-blur-xl pb-3 shadow-sm" : "bg-transparent"}`
							: "relative z-20"
					}`}
				>
					{headerControls}
				</div>
			)}

			{/* Content */}
			<div
				ref={contentRef}
				onScroll={e => {
					if (!artistBannerOverlay) return;
					const scrolled = e.currentTarget.scrollTop > 16;
					if (scrolled !== headerScrolled) setHeaderScrolled(scrolled);
				}}
				className={`flex-1 overflow-auto px-4 pb-4 ${overrideShown || fullBleedShown ? "hidden" : ""}`}
			>
				{/* Called (not <HomePage />) so Your Library keeps its state across re-renders. */}
				{showMyMusic && MyMusicPage()}
				{!showMyMusic && opening === "album" && <SkeletonAlbum />}
				{!showMyMusic && opening === "artist" && <SkeletonArtist />}
				{!showMyMusic && opening === "playlist" && <SkeletonPlaylist />}
				{!showMyMusic && !opening && page === "home" && HomePage()}
				{!showMyMusic && !opening && page === "search" && renderSearchPage()}
				{!showMyMusic && !opening && page === "album" && renderAlbumPage()}
				{/* Called, not mounted as <ArtistPage />: a fresh component identity each render would remount it as play counts stream in. */}
				{!showMyMusic && !opening && page === "artist" && ArtistPage()}
				{!showMyMusic && !opening && page === "playlist" && PlaylistPage()}
			</div>
			{override && <div className={`flex-1 min-h-0 px-4 pb-4 ${overrideShown ? "" : "hidden"}`}>{override}</div>}
			{fullBleedShown && <div className="flex-1 min-h-0 size-full">{fullBleed(headerControls)}</div>}
			{songMenu && <ContextMenu key={songMenu.id} items={songMenu.items} position={songMenu.position} align={songMenu.align} onClose={() => setSongMenu(prev => (prev?.id === songMenu.id ? null : prev))} />}
		</div>
	);
};

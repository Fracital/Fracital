import {
	ArrowPathIcon,
	ArrowTopRightOnSquareIcon,
	ChatBubbleLeftRightIcon,
	ChatBubbleOvalLeftIcon,
	CheckIcon,
	ClockIcon,
	EnvelopeIcon,
	FaceSmileIcon,
	HeartIcon,
	MagnifyingGlassIcon,
	MusicalNoteIcon,
	PaperAirplaneIcon,
	PencilIcon,
	PlayIcon,
	PlusIcon,
	SparklesIcon,
	TrashIcon,
	UserCircleIcon,
	UserIcon,
	UserMinusIcon,
	UserPlusIcon,
	UsersIcon,
	XMarkIcon,
} from "@heroicons/react/24/solid";
import { createId } from "@paralleldrive/cuid2";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { HolyDynamic, HolyRich } from "../components/common/HolyRich";
import { HolyText } from "../components/common/HolyText";
import { SlidingPillGroup } from "../components/common/SlidingPillGroup";
import { EmojiPicker } from "../components/EmojiTextarea";
import { openProfilePage } from "../components/ProfileCard";
import { NameStreak } from "../components/StreakBadge";
import { openLibraryPage } from "../libs/aboutPages";
import { getMe, type Me } from "../libs/auth";
import { portalTarget } from "../libs/cloak";
import { comments as commentsApi } from "../libs/comments";
import { rememberEmoji } from "../libs/emoji";
import { useHolyAttr } from "../libs/holy-attr";
import { pageShown } from "../libs/pageShown";
import { openProfileCard } from "../libs/profiles";
import {
	artistsOfTrack,
	type DmRetentionDays,
	type Listening,
	SOCIAL_POST_TAG_LABELS,
	SOCIAL_POST_TAGS,
	type SocialDmMessage,
	type SocialDmThread,
	type SocialMessage,
	type SocialPerson,
	type SocialPost,
	type SocialPostReply,
	type SocialPostTag,
	type SocialReaction,
	type SocialSong,
	type SocialUser,
	social,
	trackToSocialSong,
} from "../libs/social";
import { useMusicStore, usePlaybackStore, useSettingsStore, useTabsStore } from "../store";

type SocialSection = "feed" | "lounge" | "dms" | "people";
type FeedFilter = "all" | "following";

const MESSAGES_POLL_MS = 4000;
const LISTENING_POLL_MS = 15_000;
const QUICK_EMOJIS = ["🔥", "❤️", "😂", "👍", "🎧", "✨", "👀", "💯", "🙌", "😭", "🎉", "👏", "😎", "💀", "🫶", "🚀"];

type EmojiAnchor = { top: number; bottom: number; left: number; right: number; el?: HTMLElement | null };

const anchorOf = (el: HTMLElement): EmojiAnchor => {
	const r = el.getBoundingClientRect();
	return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, el };
};

const toggleReactionOptimistic = (list: SocialReaction[] | undefined, emoji: string): SocialReaction[] => {
	const cur = list ?? [];
	const idx = cur.findIndex(r => r.emoji === emoji);
	if (idx === -1) return [...cur, { emoji, count: 1, reacted: true }];
	const target = cur[idx];
	if (target.reacted) {
		if (target.count <= 1) return cur.filter((_, i) => i !== idx);
		return cur.map((r, i) => (i === idx ? { ...r, count: r.count - 1, reacted: false } : r));
	}
	return cur.map((r, i) => (i === idx ? { ...r, count: r.count + 1, reacted: true } : r));
};

// Simple quick emojiboard with a one-click jump to the full searchable emoji picker.
const EmojiBoard = ({ anchor, dark, onPick, onClose }: { anchor: EmojiAnchor; dark: boolean; onPick: (emoji: string) => void; onClose: () => void }) => {
	const [expanded, setExpanded] = useState(false);
	const panelRef = useRef<HTMLDivElement>(null);
	const toggleRef = useRef<HTMLElement | null>(anchor.el ?? null);
	toggleRef.current = anchor.el ?? null;

	useEffect(() => {
		if (expanded) return;
		const outside = (e: MouseEvent) => {
			const path = e.composedPath();
			if (panelRef.current && !path.includes(panelRef.current) && !(toggleRef.current && path.includes(toggleRef.current))) onClose();
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") onClose();
		};
		document.addEventListener("mousedown", outside);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("mousedown", outside);
			document.removeEventListener("keydown", onKey);
		};
	}, [expanded, onClose]);

	const pick = (emoji: string) => {
		rememberEmoji(emoji);
		onPick(emoji);
		onClose();
	};

	if (expanded) {
		return <EmojiPicker anchor={anchor} toggle={toggleRef} onPick={emoji => { rememberEmoji(emoji); onPick(emoji); }} onClose={onClose} />;
	}

	const width = 276;
	const approxHeight = 148;
	const left = Math.max(8, Math.min(anchor.right - width, window.innerWidth - width - 8));
	const placement = anchor.top > approxHeight + 12 ? { bottom: window.innerHeight - anchor.top + 6 } : { top: anchor.bottom + 6 };

	return createPortal(
		<div
			ref={panelRef}
			role="dialog"
			className={`fixed z-50 flex flex-col gap-2 p-2.5 rounded-xl border shadow-xl text-(--text-primary) bg-(--secondary) ${dark ? "border-[#ffffff24]" : "border-[#00000020]"}`}
			style={{ left, width, ...placement }}
		>
			<div className="grid grid-cols-8 gap-0.5">
				{QUICK_EMOJIS.map(emoji => (
					<button
						key={emoji}
						type="button"
						onClick={() => pick(emoji)}
						className={`flex aspect-square items-center justify-center rounded-lg text-lg leading-none cursor-pointer duration-100 ${dark ? "hover:bg-[#ffffff18]" : "hover:bg-[#00000012]"}`}
					>
						{emoji}
					</button>
				))}
			</div>
			<div className={`flex items-center justify-between pt-1.5 border-t ${dark ? "border-[#ffffff14]" : "border-[#00000012]"}`}>
				<HolyText className="text-[11px] text-(--text-tertiary)" text="Quick emojis" />
				<button
					type="button"
					onClick={() => setExpanded(true)}
					className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] font-semibold cursor-pointer duration-150 ${dark ? "bg-[#ffffff0e] border-[#ffffff1c] text-(--text-secondary) hover:text-white" : "bg-[#00000006] border-[#00000018] text-(--text-secondary) hover:text-black"}`}
				>
					<PlusIcon className="size-3" />
					<HolyText text="More emojis" />
				</button>
			</div>
		</div>,
		portalTarget(),
	);
};

const ReactionBar = ({
	reactions,
	dark,
	align = "left",
	onToggle,
}: {
	reactions?: SocialReaction[];
	dark: boolean;
	align?: "left" | "right";
	onToggle: (emoji: string) => void;
}) => {
	if (!reactions?.length) return null;
	return (
		<div className={`flex flex-wrap items-center gap-1 mt-1.5 ${align === "right" ? "justify-end" : ""}`}>
			{reactions.map(r => (
				<button
					key={r.emoji}
					type="button"
					onClick={() => onToggle(r.emoji)}
					className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-lg border text-xs cursor-pointer duration-100 ${
						r.reacted
							? "bg-(--accent)/18 border-(--accent)/55 text-(--accent) font-bold"
							: dark
								? "bg-[#ffffff0b] border-[#ffffff18] text-(--text-secondary) hover:border-[#ffffff34]"
								: "bg-[#00000006] border-[#00000018] text-(--text-secondary) hover:border-[#00000034]"
					}`}
				>
					<span className="leading-none">{r.emoji}</span>
					<span className="text-[11px] tabular-nums">{r.count}</span>
				</button>
			))}
		</div>
	);
};

const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

const ago = (iso: string) => {
	const s = (Date.now() - new Date(iso).getTime()) / 1000;
	if (s < 60) return "just now";
	if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m ago`;
	if (s < 86400) return `${Math.round(s / 3600)}h ago`;
	return `${Math.round(s / 86400)}d ago`;
};

const expiresIn = (iso: string) => {
	const ms = new Date(iso).getTime() - Date.now();
	if (ms <= 0) return "expiring";
	const h = Math.ceil(ms / 3_600_000);
	if (h < 24) return `${h}h left`;
	return `${Math.ceil(ms / 86_400_000)}d left`;
};

const openPremiumPage = () =>
	useTabsStore.getState().newTab({
		id: createId(),
		url: "about:subscriptions",
		displayUrl: "about:subscriptions",
		title: "Premium",
		icon: null,
		current: true,
	});

const openTrackInMusic = (song: SocialSong) =>
	openLibraryPage(new URLSearchParams({ track: song.title, by: song.artist }).toString(), song.title);

const openArtistInMusic = (artist: string) =>
	openLibraryPage(new URLSearchParams({ artistName: artist.split(", ")[0] }).toString(), artist);

// Morphing equalizer / chart bar icon for Listening Now indicators.
const ListeningBars = ({ active = true, bars = 4, className = "" }: { active?: boolean; bars?: 3 | 4; className?: string }) => (
	<span className={`listening-eq ${className}`} data-idle={active ? undefined : "true"} aria-hidden>
		<span className="bg-emerald-400" />
		<span className="bg-emerald-400" />
		<span className="bg-emerald-400" />
		{bars === 4 && <span className="bg-emerald-400" />}
	</span>
);

// Clickable member avatar opening their interactive profile card (which also links to their full profile page).
const Avatar = ({ user, size = "size-9", online = false }: { user: SocialUser; size?: string; online?: boolean }) => (
	<button type="button" className="relative h-fit shrink-0 rounded-full cursor-pointer hover:brightness-110 duration-150" onClick={e => openProfileCard(user, e.currentTarget)}>
		{user.image ? (
			<img src={user.image} alt="" className={`${size} rounded-full object-cover bg-(--tertiary)`} />
		) : (
			<span className={`${size} inline-flex items-center justify-center rounded-full bg-(--tertiary) text-(--text-secondary) overflow-hidden`}>
				<UserIcon className="size-[58%]" />
			</span>
		)}
		{online && <span className="absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full bg-emerald-400 ring-2 ring-(--secondary)" />}
	</button>
);

// Clickable member name & handle opening their profile card.
const Name = ({ user }: { user: SocialUser }) => (
	<span className="flex items-baseline gap-1.5 min-w-0">
		<button type="button" className="font-bold text-sm truncate hover:underline cursor-pointer" onClick={e => openProfileCard(user, e.currentTarget)}>
			{user.name}
		</button>
		<NameStreak streak={user.streak} />
		{user.username && (
			<button type="button" className="text-xs text-(--text-tertiary) hover:text-(--text-secondary) truncate cursor-pointer" onClick={e => openProfileCard(user, e.currentTarget)}>
				@{user.username}
			</button>
		)}
	</span>
);

const TrackEmbed = ({ song, dark }: { song: SocialSong; dark: boolean }) => {
	const playTitle = useHolyAttr({ title: "Open in Fracital Music" });
	return (
		<div className={`mt-2 flex items-center gap-2.5 p-2 pr-2.5 rounded-xl border max-w-sm ${dark ? "bg-[#00000028] border-[#ffffff18] hover:border-[#ffffff2c]" : "bg-[#00000005] border-[#00000018] hover:border-[#0000002c]"} duration-150`}>
			{song.artwork ? (
				<img src={song.artwork} alt="" className="size-10 shrink-0 rounded-lg object-cover bg-(--tertiary)" onError={e => (e.currentTarget.style.visibility = "hidden")} />
			) : (
				<div className="size-10 shrink-0 rounded-lg bg-(--accent)/20 text-(--accent) flex items-center justify-center">
					<MusicalNoteIcon className="size-5" />
				</div>
			)}
			<div className="flex-1 min-w-0 flex flex-col">
				<button type="button" className="text-left text-xs font-bold truncate hover:underline cursor-pointer" onClick={() => openTrackInMusic(song)}>
					{song.title}
				</button>
				<button type="button" className="text-left text-[11px] text-(--text-tertiary) truncate hover:underline cursor-pointer" onClick={() => openArtistInMusic(song.artist)}>
					{song.artist}
				</button>
			</div>
			<button
				type="button"
				ref={playTitle.ref}
				{...playTitle.placeholder}
				onClick={() => openTrackInMusic(song)}
				className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-(--accent) text-white hover:brightness-110 cursor-pointer duration-150"
			>
				<PlayIcon className="size-3.5" />
			</button>
		</div>
	);
};

const tagBadgeCls = (tag: SocialPostTag, dark: boolean) => {
	switch (tag) {
		case "music":
			return dark ? "bg-(--accent)/18 text-(--accent)" : "bg-(--accent)/14 text-(--accent)";
		case "game":
			return dark ? "bg-sky-500/18 text-sky-300" : "bg-sky-500/14 text-sky-700";
		case "theme":
			return dark ? "bg-purple-500/18 text-purple-300" : "bg-purple-500/14 text-purple-700";
		default:
			return dark ? "bg-[#ffffff12] text-(--text-secondary)" : "bg-[#0000000c] text-(--text-secondary)";
	}
};

const Social = ({ className }: { className?: string }) => {
	const [me, setMe] = useState<Me | null | undefined>(undefined);
	useEffect(() => {
		const load = () => void getMe().then(setMe);
		load();
		window.addEventListener("account-upd", load);
		return () => window.removeEventListener("account-upd", load);
	}, []);

	return <div className={`size-full overflow-hidden ${className ?? ""}`}>{me === undefined ? null : me ? <SocialHub me={me} /> : <SignedOut />}</div>;
};

const SignedOut = () => {
	const newTab = useTabsStore(state => state.newTab);
	return (
		<div className="flex flex-col items-center justify-center gap-3 size-full p-6 text-center">
			<div className="flex size-14 items-center justify-center rounded-2xl border border-(--accent)/30 bg-(--accent)/15 text-(--accent)">
				<UsersIcon className="size-7" />
			</div>
			<HolyText as="h1" className="text-2xl font-extrabold" text="Fracital Social" />
			<HolyText as="p" className="text-sm text-(--text-secondary) max-w-sm" text="Share updates and music drops, chat in the Live Lounge, follow friends, and see what everyone is listening to." />
			<button
				type="button"
				className="px-4 py-2 rounded-lg bg-(--accent) text-white text-sm font-bold cursor-pointer hover:brightness-110 duration-150"
				onClick={() => newTab({ id: createId(), url: "about:account", displayUrl: "about:account", title: "Fracital Account", icon: null, current: true })}
			>
				<HolyText text="Sign in to join" />
			</button>
		</div>
	);
};

// --- Main Option 2 Social Hub ---

const SocialHub = ({ me }: { me: Me }) => {
	const dark = useSettingsStore(s => s.settings.brightness) !== "light";
	const currentTrack = useMusicStore(s => s.currentTrack);
	const isPlaying = usePlaybackStore(s => s.isPlaying);
	const liveSong = trackToSocialSong(currentTrack);

	const [section, setSection] = useState<SocialSection>("feed");
	const [activePeer, setActivePeer] = useState<SocialUser | null>(null);
	const [dmUnread, setDmUnread] = useState(0);
	const [listening, setListening] = useState<Listening[]>([]);
	const [share, setShare] = useState<boolean | null>(null);
	const rootRef = useRef<HTMLDivElement>(null);

	const refreshDmUnread = useCallback(() => {
		void social
			.dmThreads()
			.then(r => setDmUnread(r.threads.reduce((sum, t) => sum + t.unread, 0)))
			.catch(() => {});
	}, []);

	useEffect(() => {
		void social
			.listening()
			.then(setListening)
			.catch(() => {});
		void social
			.share()
			.then(setShare)
			.catch(() => setShare(false));
		refreshDmUnread();

		const listeningTimer = window.setInterval(() => {
			if (pageShown(rootRef.current)) {
				void social
					.listening()
					.then(setListening)
					.catch(() => {});
				refreshDmUnread();
			}
		}, LISTENING_POLL_MS);
		return () => window.clearInterval(listeningTimer);
	}, [refreshDmUnread]);

	const openDmWith = (peer: SocialUser) => {
		if (peer.id === me.user.id) return;
		setActivePeer(peer);
		setSection("dms");
	};

	const toggleShare = async () => {
		const next = !share;
		setShare(next);
		await social.setShare(next).catch(() => setShare(!next));
	};

	const openOwnProfile = () => {
		openProfilePage({ id: me.user.id, username: me.username ?? null, name: me.user.name });
	};

	const panelCls = `rounded-xl border ${dark ? "bg-[#ffffff09] border-[#ffffff1c]" : "bg-[#00000005] border-[#0000001a]"}`;
	const navBtnCls = (active: boolean) =>
		`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg border text-sm font-semibold cursor-pointer duration-150 text-left ${
			active
				? dark
					? "bg-[#ffffff14] border-[#ffffff2a] text-white"
					: "bg-white border-[#00000022] text-black shadow-xs"
				: dark
					? "border-transparent text-(--text-secondary) hover:bg-[#ffffff0d] hover:text-white"
					: "border-transparent text-(--text-secondary) hover:bg-[#0000000a] hover:text-black"
		}`;

	return (
		<div ref={rootRef} className="size-full overflow-hidden">
			<div className="size-full max-w-[1340px] mx-auto grid @tab-lg/tab:grid-cols-[228px_minmax(0,1fr)_304px] gap-4 p-4">
				{/* Left Navigation Rail */}
				<aside className="flex @tab-lg/tab:flex-col gap-3 min-h-0">
					<div className={`${panelCls} p-2.5 flex @tab-lg/tab:flex-col gap-1 flex-1 @tab-lg/tab:flex-none overflow-x-auto`}>
						<div className="hidden @tab-lg/tab:flex items-center justify-between px-2 pt-1 pb-2">
							<HolyText as="h1" className="text-base font-extrabold tracking-tight" text="Social" />
							<span className={`px-1.5 py-0.5 rounded-md text-[10px] font-bold ${dark ? "bg-emerald-500/15 text-emerald-300" : "bg-emerald-500/12 text-emerald-700"}`}>
								{listening.length} <HolyText text="live" />
							</span>
						</div>
						<button type="button" className={navBtnCls(section === "feed")} onClick={() => setSection("feed")}>
							<SparklesIcon className="size-4 shrink-0 text-(--accent)" />
							<HolyText text="Community Feed" className="flex-1" />
							<span className={`hidden @tab-lg/tab:inline-flex items-center px-1.5 py-0.5 rounded-md text-[10px] font-bold ${dark ? "bg-[#ffffff10] text-(--text-tertiary)" : "bg-[#0000000c] text-(--text-tertiary)"}`}>24h</span>
						</button>
						<button type="button" className={navBtnCls(section === "lounge")} onClick={() => setSection("lounge")}>
							<ChatBubbleLeftRightIcon className="size-4 shrink-0 text-sky-400" />
							<HolyText text="Live Lounge" className="flex-1" />
							<span className={`hidden @tab-lg/tab:inline-flex items-center px-1.5 py-0.5 rounded-md text-[10px] font-bold ${dark ? "bg-sky-500/15 text-sky-300" : "bg-sky-500/12 text-sky-700"}`}>24h</span>
						</button>
						<button type="button" className={navBtnCls(section === "dms")} onClick={() => setSection("dms")}>
							<EnvelopeIcon className="size-4 shrink-0 text-amber-400" />
							<HolyText text="Direct Messages" className="flex-1" />
							{dmUnread > 0 ? (
								<span className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-md text-[10px] font-bold bg-(--accent) text-white tabular-nums">{dmUnread}</span>
							) : (
								<span className={`hidden @tab-lg/tab:inline-flex items-center px-1.5 py-0.5 rounded-md text-[10px] font-bold ${me.premium ? "bg-amber-500/18 text-amber-300" : dark ? "bg-[#ffffff10] text-(--text-tertiary)" : "bg-[#0000000c] text-(--text-tertiary)"}`}>
									{me.premium ? "30d" : "7d"}
								</span>
							)}
						</button>
						<button type="button" className={navBtnCls(section === "people")} onClick={() => setSection("people")}>
							<UsersIcon className="size-4 shrink-0 text-purple-400" />
							<HolyText text="People & Streaks" />
						</button>
						<button type="button" className={navBtnCls(false)} onClick={openOwnProfile}>
							<UserCircleIcon className="size-4 shrink-0 text-(--text-tertiary)" />
							<HolyText text="My Profile" className="flex-1" />
							<ArrowTopRightOnSquareIcon className="hidden @tab-lg/tab:block size-3.5 text-(--text-tertiary)" />
						</button>
					</div>

					{/* Bottom Your Listening Status Card */}
					<div className={`hidden @tab-lg/tab:flex flex-col gap-2.5 p-3 mt-auto ${panelCls}`}>
						<div className="flex items-center justify-between gap-2">
							<HolyText className="text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary)" text="Your Status" />
							<label className="inline-flex items-center cursor-pointer select-none">
								<input type="checkbox" className="sr-only peer" checked={!!share} disabled={share === null} onChange={() => void toggleShare()} />
								<span className={`relative inline-block w-9 h-5 rounded-full duration-200 ${share ? "bg-(--accent)" : dark ? "bg-[#ffffff1c]" : "bg-[#0000001c]"}`}>
									<span className={`absolute left-0.5 top-0.5 size-4 rounded-full bg-white duration-200 ${share ? "translate-x-4" : ""}`} />
								</span>
							</label>
						</div>
						<div className="flex items-center gap-2.5 min-w-0">
							{currentTrack?.cover ? (
								<img src={currentTrack.cover} alt="" className="size-9 shrink-0 rounded-lg object-cover bg-(--tertiary)" />
							) : (
								<div className="size-9 shrink-0 rounded-lg bg-(--accent)/15 text-(--accent) flex items-center justify-center">
									<MusicalNoteIcon className="size-4" />
								</div>
							)}
							<div className="flex flex-col min-w-0 flex-1">
								<span className="text-xs font-bold truncate">{currentTrack?.title || <HolyText text="Nothing playing" />}</span>
								<span className="text-[11px] text-(--text-tertiary) truncate">
									{currentTrack && isPlaying ? (
										share ? (
											<HolyText text="Sharing live on Social" />
										) : (
											<HolyText text="Sharing paused" />
										)
									) : currentTrack ? (
										artistsOfTrack(currentTrack)
									) : (
										<HolyText text="Share what I'm listening to" />
									)}
								</span>
							</div>
						</div>
					</div>
				</aside>

				{/* Center Workspace */}
				<main className="flex flex-col min-h-0 min-w-0 overflow-hidden">
					{section === "feed" && <FeedView dark={dark} me={me} liveSong={liveSong} onStartDm={openDmWith} />}
					{section === "lounge" && <LoungeView dark={dark} me={me} liveSong={liveSong} activeCount={listening.length} />}
					{section === "dms" && <DmsView dark={dark} me={me} liveSong={liveSong} initialPeer={activePeer} onSelectPeer={setActivePeer} onUnreadChange={setDmUnread} />}
					{section === "people" && <PeopleView dark={dark} me={me} onStartDm={openDmWith} />}
				</main>

				{/* Right Rail: Listening Now */}
				<aside className={`hidden @tab-lg/tab:flex flex-col gap-3 p-3.5 min-h-0 overflow-hidden ${panelCls}`}>
					<div className="flex items-center justify-between gap-2">
						<div className="flex items-center gap-2">
							<ListeningBars active={listening.length > 0} bars={4} />
							<HolyText as="h2" className="text-sm font-bold" text="Listening Now" />
						</div>
						<span className={`px-1.5 py-0.5 rounded-md text-[10px] font-bold tabular-nums ${dark ? "bg-emerald-500/15 text-emerald-300" : "bg-emerald-500/12 text-emerald-700"}`}>{listening.length}</span>
					</div>

					<div className="flex flex-col gap-2 overflow-y-auto min-h-0 pr-0.5">
						{listening.length === 0 ? (
							<div className={`p-3 rounded-xl border text-xs text-(--text-tertiary) leading-relaxed ${dark ? "bg-[#00000020] border-[#ffffff10]" : "bg-[#00000004] border-[#00000010]"}`}>
								<HolyText text="Nobody is sharing what they're listening to right now. Toggle Your Status on the left to be the first!" />
							</div>
						) : (
							listening.map(l => (
								<div key={l.user.id} className={`flex items-center gap-2.5 p-2 rounded-xl border duration-150 ${dark ? "bg-[#00000024] border-[#ffffff12] hover:border-[#ffffff28]" : "bg-[#00000004] border-[#00000012] hover:border-[#00000028]"}`}>
									{l.song.artwork ? (
										<img src={l.song.artwork} alt="" className="size-10 shrink-0 rounded-lg object-cover bg-(--tertiary)" onError={e => (e.currentTarget.style.visibility = "hidden")} />
									) : (
										<Avatar user={l.user} size="size-10" online />
									)}
									<div className="flex flex-col min-w-0 flex-1">
										<button type="button" className="flex items-center gap-1 text-left cursor-pointer group" onClick={e => openProfileCard(l.user, e.currentTarget)}>
											<span className="text-xs font-bold truncate group-hover:underline">{l.user.name}</span>
											<NameStreak streak={l.user.streak} />
										</button>
										<button type="button" className="text-left text-xs font-medium text-(--text-secondary) truncate hover:underline cursor-pointer" onClick={() => openTrackInMusic(l.song)}>
											{l.song.title}
										</button>
										<button type="button" className="text-left text-[11px] text-(--text-tertiary) truncate hover:underline cursor-pointer" onClick={() => openArtistInMusic(l.song.artist)}>
											{l.song.artist}
										</button>
									</div>
									<button
										type="button"
										onClick={() => openTrackInMusic(l.song)}
										className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-(--accent) text-white hover:brightness-110 cursor-pointer duration-150"
									>
										<PlayIcon className="size-3" />
									</button>
								</div>
							))
						)}
					</div>
				</aside>
			</div>
		</div>
	);
};

// --- Community Feed View ---

const FeedView = ({ dark, me, liveSong, onStartDm }: { dark: boolean; me: Me; liveSong: SocialSong | null; onStartDm: (u: SocialUser) => void }) => {
	const [filter, setFilter] = useState<FeedFilter>("all");
	const [posts, setPosts] = useState<SocialPost[] | null>(null);
	const [more, setMore] = useState(false);
	const [loadingMore, setLoadingMore] = useState(false);
	const [error, setError] = useState("");

	// Composer state
	const [body, setBody] = useState("");
	const [tag, setTag] = useState<SocialPostTag>("update");
	const [attachSong, setAttachSong] = useState(false);
	const [posting, setPosting] = useState(false);
	const [postError, setPostError] = useState("");
	const [emojiAnchor, setEmojiAnchor] = useState<EmojiAnchor | null>(null);

	// Expanded reply threads
	const [openReplies, setOpenReplies] = useState<Record<number, SocialPostReply[] | "loading">>({});
	const [replyDrafts, setReplyDrafts] = useState<Record<number, string>>({});
	const [replyBusy, setReplyBusy] = useState<number | null>(null);

	const composerAttr = useHolyAttr({ placeholder: "What's on your mind? Share a thought, music drop, game moment, or theme…" });
	const replyAttr = useHolyAttr({ placeholder: "Write a reply…" });
	const profileBtnAttr = useHolyAttr({ title: "Open full profile page" });
	const emojiBtnAttr = useHolyAttr({ title: "Insert emoji", "aria-label": "Insert emoji" });

	const load = useCallback(async (f: FeedFilter) => {
		setError("");
		try {
			const res = await social.posts(f, 0);
			setPosts(res.posts);
			setMore(res.more);
		} catch (e) {
			setPosts([]);
			setError(e instanceof Error ? e.message : "Could not load feed");
		}
	}, []);

	useEffect(() => {
		setPosts(null);
		void load(filter);
	}, [filter, load]);

	const loadMore = async () => {
		if (!posts || loadingMore || !more) return;
		setLoadingMore(true);
		try {
			const res = await social.posts(filter, posts.length);
			setPosts(prev => (prev ? [...prev, ...res.posts.filter(p => !prev.some(x => x.id === p.id))] : res.posts));
			setMore(res.more);
		} finally {
			setLoadingMore(false);
		}
	};

	const submitPost = async (e: React.FormEvent) => {
		e.preventDefault();
		const text = body.trim();
		const attached = attachSong ? liveSong : null;
		if ((!text && !attached) || posting) return;
		setPosting(true);
		setPostError("");
		try {
			const created = await social.createPost(text, attached && tag === "update" ? "music" : tag, attached);
			setPosts(prev => (prev ? [created, ...prev] : [created]));
			setBody("");
			setAttachSong(false);
		} catch (err) {
			setPostError(err instanceof Error ? err.message : "Couldn't publish post");
		} finally {
			setPosting(false);
		}
	};

	const toggleLike = async (post: SocialPost) => {
		const next = !post.liked;
		setPosts(prev => (prev ? prev.map(p => (p.id === post.id ? { ...p, liked: next, likes: Math.max(0, p.likes + (next ? 1 : -1)) } : p)) : prev));
		try {
			const res = await social.likePost(post.id, next);
			setPosts(prev => (prev ? prev.map(p => (p.id === post.id ? { ...p, liked: res.liked, likes: res.likes } : p)) : prev));
		} catch {
			setPosts(prev => (prev ? prev.map(p => (p.id === post.id ? { ...p, liked: post.liked, likes: post.likes } : p)) : prev));
		}
	};

	const toggleFollow = async (userId: string, currentlyFollowed: boolean) => {
		const next = !currentlyFollowed;
		setPosts(prev => (prev ? prev.map(p => (p.user.id === userId ? { ...p, followed: next } : p)) : prev));
		try {
			await commentsApi.follow(userId, next);
		} catch {
			setPosts(prev => (prev ? prev.map(p => (p.user.id === userId ? { ...p, followed: currentlyFollowed } : p)) : prev));
		}
	};

	const deletePost = async (id: number) => {
		if (!window.confirm("Delete this post?")) return;
		await social.deletePost(id).catch(() => {});
		setPosts(prev => (prev ? prev.filter(p => p.id !== id) : prev));
	};

	const toggleReplies = async (postId: number) => {
		if (openReplies[postId]) {
			setOpenReplies(prev => {
				const next = { ...prev };
				delete next[postId];
				return next;
			});
			return;
		}
		setOpenReplies(prev => ({ ...prev, [postId]: "loading" }));
		try {
			const list = await social.replies(postId);
			setOpenReplies(prev => ({ ...prev, [postId]: list }));
		} catch {
			setOpenReplies(prev => ({ ...prev, [postId]: [] }));
		}
	};

	const sendReply = async (postId: number) => {
		const txt = (replyDrafts[postId] ?? "").trim();
		if (!txt || replyBusy === postId) return;
		setReplyBusy(postId);
		try {
			const created = await social.reply(postId, txt);
			setOpenReplies(prev => ({
				...prev,
				[postId]: Array.isArray(prev[postId]) ? [...(prev[postId] as SocialPostReply[]), created] : [created],
			}));
			setReplyDrafts(prev => ({ ...prev, [postId]: "" }));
			setPosts(prev => (prev ? prev.map(p => (p.id === postId ? { ...p, repliesCount: p.repliesCount + 1 } : p)) : prev));
		} finally {
			setReplyBusy(null);
		}
	};

	const deleteReply = async (postId: number, replyId: number) => {
		await social.deleteReply(postId, replyId).catch(() => {});
		setOpenReplies(prev => ({
			...prev,
			[postId]: Array.isArray(prev[postId]) ? (prev[postId] as SocialPostReply[]).filter(r => r.id !== replyId) : [],
		}));
		setPosts(prev => (prev ? prev.map(p => (p.id === postId ? { ...p, repliesCount: Math.max(0, p.repliesCount - 1) } : p)) : prev));
	};

	const panelCls = `rounded-xl border ${dark ? "bg-[#ffffff09] border-[#ffffff1c]" : "bg-[#00000005] border-[#0000001a]"}`;

	return (
		<div className="flex flex-col gap-3 flex-1 min-h-0 overflow-y-auto pr-1">
			{/* Top Feed Switcher */}
			<div className="flex flex-wrap items-center justify-between gap-2">
				<SlidingPillGroup
					value={filter}
					className={`inline-flex items-center gap-0.5 p-0.5 rounded-lg border ${dark ? "bg-[#ffffff09] border-[#ffffff1c]" : "bg-[#00000008] border-[#0000001a]"}`}
					thumbClassName={dark ? "rounded-md bg-white" : "rounded-md bg-black"}
				>
					{(
						[
							["all", "For You"],
							["following", "Following"],
						] as const
					).map(([k, label]) => (
						<button
							key={k}
							type="button"
							data-pill-value={k}
							onClick={() => setFilter(k)}
							className={`relative z-10 px-3 py-1.5 rounded-md text-xs font-semibold cursor-pointer duration-150 ${
								filter === k ? (dark ? "text-black" : "text-white") : dark ? "text-(--text-secondary) hover:text-white" : "text-(--text-secondary) hover:text-black"
							}`}
						>
							<HolyText text={label} />
						</button>
					))}
				</SlidingPillGroup>
				<button
					type="button"
					onClick={() => void load(filter)}
					className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-semibold cursor-pointer duration-150 ${dark ? "bg-[#ffffff0c] border-[#ffffff1c] hover:bg-[#ffffff16]" : "bg-[#00000006] border-[#0000001a] hover:bg-[#00000010]"}`}
				>
					<ArrowPathIcon className="size-3.5" />
					<HolyText text="Refresh" />
				</button>
			</div>

			{/* Daily Retention Notice */}
			<div className={`flex items-center justify-between gap-2 px-3 py-2 rounded-xl border text-xs text-(--text-secondary) ${dark ? "bg-[#ffffff06] border-[#ffffff14]" : "bg-[#00000004] border-[#00000014]"}`}>
				<span className="flex items-center gap-2 min-w-0">
					<ClockIcon className="size-3.5 shrink-0 text-(--text-tertiary)" />
					<HolyText text="Daily feed: posts & music drops clear automatically after 24 hours to save storage." />
				</span>
				<span className={`shrink-0 px-1.5 py-0.5 rounded-md text-[10px] font-bold ${dark ? "bg-[#ffffff12] text-(--text-tertiary)" : "bg-[#0000000c] text-(--text-tertiary)"}`}>24h</span>
			</div>

			{/* Composer Card */}
			<form onSubmit={submitPost} className={`${panelCls} p-3.5 flex flex-col gap-2.5`}>
				<div className="flex items-start gap-2.5">
					<Avatar user={{ id: me.user.id, name: me.user.name, image: me.user.image, username: me.username ?? null }} size="size-9" />
					<textarea
						ref={composerAttr.ref}
						{...composerAttr.placeholder}
						value={body}
						maxLength={600}
						rows={2}
						onChange={e => setBody(e.target.value)}
						className={`flex-1 min-w-0 rounded-lg border px-3 py-2 text-sm outline-none resize-none leading-relaxed ${dark ? "bg-[#ffffff08] border-[#ffffff18] focus:border-[#ffffff34]" : "bg-[#00000005] border-[#00000018] focus:border-[#00000034]"}`}
					/>
				</div>

				{attachSong && liveSong && (
					<div className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg border border-(--accent)/40 bg-(--accent)/12 text-xs">
						<span className="flex items-center gap-2 min-w-0">
							<MusicalNoteIcon className="size-4 text-(--accent) shrink-0" />
							<span className="truncate font-semibold">
								{liveSong.title} — {liveSong.artist}
							</span>
						</span>
						<button type="button" onClick={() => setAttachSong(false)} className="p-0.5 rounded hover:bg-(--text-primary)/14 cursor-pointer">
							<XMarkIcon className="size-4" />
						</button>
					</div>
				)}

				<div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
					<div className="flex flex-wrap items-center gap-1.5">
						{SOCIAL_POST_TAGS.map(t => {
							const active = tag === t;
							return (
								<button
									key={t}
									type="button"
									onClick={() => setTag(t)}
									className={`px-2 py-1 rounded-lg border text-[11px] font-semibold cursor-pointer duration-150 ${
										active
											? "bg-(--accent)/15 border-(--accent) text-(--accent)"
											: dark
												? "bg-[#ffffff08] border-[#ffffff16] text-(--text-secondary) hover:text-white"
												: "bg-[#00000005] border-[#00000016] text-(--text-secondary) hover:text-black"
									}`}
								>
									<HolyText text={SOCIAL_POST_TAG_LABELS[t]} />
								</button>
							);
						})}
						{liveSong && (
							<button
								type="button"
								onClick={() => setAttachSong(a => !a)}
								className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] font-semibold cursor-pointer duration-150 ${
									attachSong
										? "bg-(--accent) border-(--accent) text-white"
										: dark
											? "bg-[#ffffff0c] border-[#ffffff1c] text-(--text-secondary) hover:text-white"
											: "bg-[#00000006] border-[#0000001a] text-(--text-secondary) hover:text-black"
								}`}
							>
								<MusicalNoteIcon className="size-3" />
								<HolyText text={attachSong ? "Song attached" : "Attach Now Playing"} />
							</button>
						)}
					</div>
					<div className="flex items-center gap-1.5">
						<button
							type="button"
							ref={emojiBtnAttr.ref}
							{...emojiBtnAttr.placeholder}
							onClick={e => {
								const anchor = anchorOf(e.currentTarget);
								setEmojiAnchor(cur => (cur ? null : anchor));
							}}
							className={`inline-flex items-center justify-center size-8 rounded-lg border cursor-pointer duration-150 ${dark ? "bg-[#ffffff0c] border-[#ffffff1c] text-(--text-secondary) hover:text-white" : "bg-[#00000006] border-[#0000001a] text-(--text-secondary) hover:text-black"}`}
						>
							<FaceSmileIcon className="size-4" />
						</button>
						<button
							type="submit"
							disabled={posting || (!body.trim() && !(attachSong && liveSong))}
							className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-(--accent) text-white text-xs font-bold cursor-pointer hover:brightness-110 disabled:opacity-45 disabled:cursor-not-allowed duration-150"
						>
							<PaperAirplaneIcon className="size-3.5" />
							<HolyText text={posting ? "Posting…" : "Post"} />
						</button>
					</div>
				</div>
				{postError && <span className="text-xs text-red-400">{postError}</span>}
			</form>
			{emojiAnchor && <EmojiBoard anchor={emojiAnchor} dark={dark} onPick={e => setBody(cur => `${cur}${e}`)} onClose={() => setEmojiAnchor(null)} />}

			{error && <div className="p-3 rounded-xl bg-red-500/15 border border-red-500/35 text-xs text-red-300">{error}</div>}

			{posts === null ? (
				<div className={`${panelCls} p-5 text-sm text-(--text-tertiary)`}>
					<HolyText text="Loading community feed…" />
				</div>
			) : posts.length === 0 ? (
				<div className={`${panelCls} p-8 text-center flex flex-col items-center gap-1.5`}>
					<SparklesIcon className="size-8 text-(--text-tertiary) opacity-50" />
					<HolyText className="text-sm font-bold" text={filter === "following" ? "No posts from people you follow yet." : "No posts yet — start the conversation!"} />
					<HolyText className="text-xs text-(--text-tertiary)" text={filter === "following" ? "Visit People & Streaks to follow members and fill your feed." : "Share what you're listening to, playing, or building."} />
				</div>
			) : (
				<>
					{posts.map(post => {
						const replies = openReplies[post.id];
						return (
							<article key={post.id} className={`${panelCls} p-4 flex gap-3`}>
								<Avatar user={post.user} size="size-10" />
								<div className="flex-1 min-w-0 flex flex-col gap-1.5">
									<div className="flex flex-wrap items-center gap-1.5">
										<Name user={post.user} />
										<span className="text-xs text-(--text-tertiary)">· {ago(post.at)}</span>
										<span className={`ml-auto px-2 py-0.5 rounded-md text-[10px] font-bold uppercase ${tagBadgeCls(post.tag, dark)}`}>
											<HolyText text={SOCIAL_POST_TAG_LABELS[post.tag]} />
										</span>
									</div>

									{post.body && <p className="text-sm text-(--text-primary) whitespace-pre-wrap break-words leading-relaxed">{post.body}</p>}
									{post.song && <TrackEmbed song={post.song} dark={dark} />}

									{/* Action Bar */}
									<div className="flex flex-wrap items-center gap-1.5 pt-1.5">
										<button
											type="button"
											onClick={() => void toggleLike(post)}
											className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-xs font-semibold cursor-pointer duration-150 ${
												post.liked
													? "bg-(--accent)/15 border-(--accent) text-(--accent)"
													: dark
														? "bg-[#ffffff08] border-[#ffffff16] text-(--text-secondary) hover:text-white"
														: "bg-[#00000005] border-[#00000016] text-(--text-secondary) hover:text-black"
											}`}
										>
											<HeartIcon className="size-3.5" />
											<span className="tabular-nums">{post.likes}</span>
										</button>

										<button
											type="button"
											onClick={() => void toggleReplies(post.id)}
											className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-xs font-semibold cursor-pointer duration-150 ${
												replies
													? dark
														? "bg-[#ffffff16] border-[#ffffff2e] text-white"
														: "bg-[#00000010] border-[#00000028] text-black"
													: dark
														? "bg-[#ffffff08] border-[#ffffff16] text-(--text-secondary) hover:text-white"
														: "bg-[#00000005] border-[#00000016] text-(--text-secondary) hover:text-black"
											}`}
										>
											<ChatBubbleOvalLeftIcon className="size-3.5" />
											<span className="tabular-nums">{post.repliesCount}</span>
										</button>

										{!post.mine && (
											<button
												type="button"
												onClick={() => void toggleFollow(post.user.id, post.followed)}
												className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-xs font-semibold cursor-pointer duration-150 ${
													post.followed
														? dark
															? "bg-[#ffffff12] border-[#ffffff24] text-(--text-secondary) hover:text-white"
															: "bg-[#0000000c] border-[#00000020] text-(--text-secondary) hover:text-black"
														: "bg-(--accent)/15 border-(--accent)/40 text-(--accent) hover:bg-(--accent)/25"
												}`}
											>
												{post.followed ? <UserMinusIcon className="size-3" /> : <UserPlusIcon className="size-3" />}
												<HolyText text={post.followed ? "Following" : "Follow"} />
											</button>
										)}

										<button
											type="button"
											ref={profileBtnAttr.ref}
											{...profileBtnAttr.placeholder}
											onClick={() => openProfilePage(post.user)}
											className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-xs font-semibold cursor-pointer duration-150 ${dark ? "bg-[#ffffff08] border-[#ffffff16] text-(--text-tertiary) hover:text-white" : "bg-[#00000005] border-[#00000016] text-(--text-tertiary) hover:text-black"}`}
										>
											<UserCircleIcon className="size-3.5" />
											<HolyText text="Profile" />
										</button>

										{!post.mine && (
											<button
												type="button"
												onClick={() => onStartDm(post.user)}
												className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-xs font-semibold cursor-pointer duration-150 ${dark ? "bg-[#ffffff08] border-[#ffffff16] text-(--text-tertiary) hover:text-white" : "bg-[#00000005] border-[#00000016] text-(--text-tertiary) hover:text-black"}`}
											>
												<EnvelopeIcon className="size-3.5" />
												<HolyText text="Message" />
											</button>
										)}

										{post.canDelete && (
											<button
												type="button"
												onClick={() => void deletePost(post.id)}
												className="ml-auto inline-flex items-center gap-1 px-2 py-1 rounded-lg text-xs font-semibold text-(--text-tertiary) hover:text-red-400 hover:bg-red-500/12 cursor-pointer duration-150"
											>
												<TrashIcon className="size-3.5" />
												<HolyText text="Delete" />
											</button>
										)}
									</div>

									{/* Expandable Replies Thread */}
									{replies && (
										<div className={`mt-2 pt-2.5 border-t flex flex-col gap-2 ${dark ? "border-[#ffffff14]" : "border-[#00000014]"}`}>
											{replies === "loading" ? (
												<HolyText className="text-xs text-(--text-tertiary)" text="Loading replies…" />
											) : replies.length === 0 ? (
												<HolyText className="text-xs text-(--text-tertiary)" text="No replies yet. Be the first to respond!" />
											) : (
												replies.map(r => (
													<div key={r.id} className="group flex items-start gap-2">
														<Avatar user={r.user} size="size-7" />
														<div className="flex-1 min-w-0 flex flex-col">
															<div className="flex items-baseline gap-1.5">
																<Name user={r.user} />
																<span className="text-[11px] text-(--text-tertiary)">{ago(r.at)}</span>
																{r.canDelete && (
																	<button type="button" onClick={() => void deleteReply(post.id, r.id)} className="ml-auto text-[11px] text-(--text-tertiary) hover:text-red-400 opacity-0 group-hover:opacity-100 cursor-pointer duration-150">
																		<HolyText text="Delete" />
																	</button>
																)}
															</div>
															<p className="text-xs text-(--text-secondary) whitespace-pre-wrap break-words">{r.body}</p>
														</div>
													</div>
												))
											)}
											<form
												className="flex items-center gap-2 pt-1"
												onSubmit={e => {
													e.preventDefault();
													void sendReply(post.id);
												}}
											>
												<input
													ref={replyAttr.ref}
													{...replyAttr.placeholder}
													value={replyDrafts[post.id] ?? ""}
													maxLength={400}
													onChange={e => setReplyDrafts(prev => ({ ...prev, [post.id]: e.target.value }))}
													className={`flex-1 min-w-0 rounded-lg border px-2.5 py-1.5 text-xs outline-none ${dark ? "bg-[#ffffff0a] border-[#ffffff1a] focus:border-[#ffffff34]" : "bg-[#00000005] border-[#0000001a] focus:border-[#00000034]"}`}
												/>
												<button
													type="submit"
													disabled={replyBusy === post.id || !(replyDrafts[post.id] ?? "").trim()}
													className="px-2.5 py-1.5 rounded-lg bg-(--accent) text-white text-xs font-bold cursor-pointer hover:brightness-110 disabled:opacity-45 duration-150"
												>
													<HolyText text="Reply" />
												</button>
											</form>
										</div>
									)}
								</div>
							</article>
						);
					})}

					{more && (
						<button
							type="button"
							disabled={loadingMore}
							onClick={() => void loadMore()}
							className={`self-center px-4 py-2 rounded-lg border text-xs font-semibold cursor-pointer duration-150 ${dark ? "bg-[#ffffff0c] border-[#ffffff1c] hover:bg-[#ffffff16]" : "bg-[#00000006] border-[#0000001a] hover:bg-[#00000010]"}`}
						>
							<HolyText text={loadingMore ? "Loading…" : "Load more posts"} />
						</button>
					)}
				</>
			)}
		</div>
	);
};

// --- Live Lounge Chat View ---

const LoungeView = ({ dark, me, liveSong, activeCount }: { dark: boolean; me: Me; liveSong: SocialSong | null; activeCount: number }) => {
	const [messages, setMessages] = useState<SocialMessage[]>([]);
	const [text, setText] = useState("");
	const [attachSong, setAttachSong] = useState(false);
	const [error, setError] = useState("");
	const [sending, setSending] = useState(false);
	const [editingId, setEditingId] = useState<number | null>(null);
	const [editDraft, setEditDraft] = useState("");
	const [savingEdit, setSavingEdit] = useState(false);
	const [board, setBoard] = useState<{ target: "composer" | number; anchor: EmojiAnchor } | null>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const lastId = useRef(0);
	const { ref: inputRef, placeholder: inputAttrs } = useHolyAttr({ placeholder: "Say something in Live Lounge…", "aria-label": "Message" });
	const editInputAttr = useHolyAttr({ placeholder: "Edit your message…", "aria-label": "Edit message" });
	const reactBtnAttr = useHolyAttr({ title: "React with emoji", "aria-label": "React with emoji" });
	const editBtnAttr = useHolyAttr({ title: "Edit message", "aria-label": "Edit message" });
	const emojiComposerAttr = useHolyAttr({ title: "Open emoji board", "aria-label": "Open emoji board" });

	const add = (incoming: SocialMessage[]) => {
		if (!incoming.length) return;
		lastId.current = Math.max(lastId.current, ...incoming.map(m => m.id));
		setMessages(prev => {
			const seen = new Set(prev.map(m => m.id));
			return [...prev, ...incoming.filter(m => !seen.has(m.id))].slice(-200);
		});
	};

	useEffect(() => {
		void social
			.messages()
			.then(add)
			.catch(() => {});
		const timer = window.setInterval(() => {
			if (pageShown(listRef.current)) {
				void social
					.messages(lastId.current || undefined)
					.then(add)
					.catch(() => {});
			}
		}, MESSAGES_POLL_MS);
		return () => window.clearInterval(timer);
	}, []);

	const atBottom = useRef(true);
	useLayoutEffect(() => {
		const list = listRef.current;
		if (list && atBottom.current) list.scrollTop = list.scrollHeight;
	}, [messages]);

	const send = async () => {
		const body = text.trim();
		const song = attachSong ? liveSong : null;
		if ((!body && !song) || sending) return;
		setSending(true);
		setError("");
		try {
			add([await social.send(body, song)]);
			setText("");
			setAttachSong(false);
			atBottom.current = true;
		} catch (err) {
			setError(err instanceof Error ? err.message : "Couldn't send that");
		} finally {
			setSending(false);
		}
	};

	const startEdit = (m: SocialMessage) => {
		setEditingId(m.id);
		setEditDraft(m.body);
		setError("");
	};

	const saveEdit = async (id: number) => {
		const body = editDraft.trim();
		if (!body || savingEdit) return;
		setSavingEdit(true);
		setError("");
		try {
			const updated = await social.editMessage(id, body);
			setMessages(prev => prev.map(m => (m.id === id ? updated : m)));
			setEditingId(null);
			setEditDraft("");
		} catch (err) {
			setError(err instanceof Error ? err.message : "Couldn't edit message");
		} finally {
			setSavingEdit(false);
		}
	};

	const react = async (id: number, emoji: string) => {
		const before = messages.find(m => m.id === id)?.reactions;
		setMessages(prev => prev.map(m => (m.id === id ? { ...m, reactions: toggleReactionOptimistic(m.reactions, emoji) } : m)));
		try {
			const next = await social.reactMessage(id, emoji);
			setMessages(prev => prev.map(m => (m.id === id ? { ...m, reactions: next } : m)));
		} catch {
			setMessages(prev => prev.map(m => (m.id === id ? { ...m, reactions: before } : m)));
		}
	};

	const remove = async (id: number) => {
		await social.remove(id).catch(() => {});
		setMessages(prev => prev.filter(m => m.id !== id));
		if (editingId === id) setEditingId(null);
	};

	const openBoard = (target: "composer" | number, el: HTMLElement) => {
		const anchor = anchorOf(el);
		setBoard(cur => (cur?.target === target ? null : { target, anchor }));
	};

	return (
		<section className={`flex flex-col flex-1 min-h-0 rounded-xl border overflow-hidden ${dark ? "bg-[#ffffff09] border-[#ffffff1c]" : "bg-[#00000005] border-[#0000001a]"}`}>
			<div className={`flex items-center justify-between gap-2 px-4 py-3 border-b ${dark ? "border-[#ffffff14]" : "border-[#00000012]"}`}>
				<div className="flex flex-col">
					<HolyText as="h2" className="text-sm font-extrabold" text="Live Lounge" />
					<HolyText className="text-xs text-(--text-tertiary)" text="Real-time community chat — click any member to view their profile" />
				</div>
				<span className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-lg text-[11px] font-bold ${dark ? "bg-emerald-500/15 text-emerald-300" : "bg-emerald-500/12 text-emerald-700"}`}>
					<ListeningBars active={activeCount > 0} bars={3} className="!h-2.5" />
					<HolyRich>
						<HolyDynamic>{activeCount}</HolyDynamic> listening
					</HolyRich>
				</span>
			</div>

			{/* Daily Clear Storage Banner */}
			<div className={`flex items-center justify-between gap-2 px-4 py-2 border-b text-xs text-(--text-secondary) ${dark ? "bg-[#00000020] border-[#ffffff12]" : "bg-[#00000004] border-[#00000010]"}`}>
				<span className="flex items-center gap-2 min-w-0">
					<ClockIcon className="size-3.5 shrink-0 text-sky-400" />
					<HolyText text="Live Lounge messages auto-clear every 24 hours to save storage. Use Direct Messages to keep chats for 7–30 days." />
				</span>
			</div>

			<div
				ref={listRef}
				className="flex flex-col gap-2.5 flex-1 min-h-0 overflow-y-auto px-4 py-3"
				onScroll={e => {
					const el = e.currentTarget;
					atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
				}}
			>
				{messages.length === 0 && <HolyText as="p" className="m-auto text-sm text-(--text-tertiary)" text="No messages yet. Say hi!" />}
				{messages.map(m => {
					const isMine = m.user.id === me.user.id;
					const isEditing = editingId === m.id;
					return (
						<div key={m.id} className={`group flex gap-2.5 p-2 rounded-xl duration-100 ${dark ? "hover:bg-[#ffffff08]" : "hover:bg-[#00000005]"}`}>
							<Avatar user={m.user} />
							<div className="flex flex-col min-w-0 flex-1">
								<div className="flex items-center gap-2 min-w-0">
									<Name user={m.user} />
									<span className="text-xs text-(--text-tertiary) shrink-0">{time(m.at)}</span>
									{m.editedAt && (
										<span className="text-[11px] text-(--text-tertiary) shrink-0">
											(<HolyText text="edited" />)
										</span>
									)}
									<div className="ml-auto flex items-center gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 duration-150 shrink-0">
										<button
											type="button"
											ref={reactBtnAttr.ref}
											{...reactBtnAttr.placeholder}
											onClick={e => openBoard(m.id, e.currentTarget)}
											className={`inline-flex items-center justify-center size-6 rounded-md cursor-pointer duration-100 ${dark ? "text-(--text-tertiary) hover:text-white hover:bg-[#ffffff14]" : "text-(--text-tertiary) hover:text-black hover:bg-[#00000010]"}`}
										>
											<FaceSmileIcon className="size-3.5" />
										</button>
										{isMine && !isEditing && (
											<button
												type="button"
												ref={editBtnAttr.ref}
												{...editBtnAttr.placeholder}
												onClick={() => startEdit(m)}
												className={`inline-flex items-center justify-center size-6 rounded-md cursor-pointer duration-100 ${dark ? "text-(--text-tertiary) hover:text-white hover:bg-[#ffffff14]" : "text-(--text-tertiary) hover:text-black hover:bg-[#00000010]"}`}
											>
												<PencilIcon className="size-3.5" />
											</button>
										)}
										{(isMine || me.isAdmin) && (
											<button
												type="button"
												className="px-1.5 py-0.5 rounded-md text-xs text-(--text-tertiary) hover:text-red-400 hover:bg-red-500/12 cursor-pointer duration-100"
												onClick={() => void remove(m.id)}
											>
												<HolyText text="Delete" />
											</button>
										)}
									</div>
								</div>

								{isEditing ? (
									<form
										className="mt-1.5 flex flex-col gap-1.5"
										onSubmit={e => {
											e.preventDefault();
											void saveEdit(m.id);
										}}
									>
										<input
											ref={editInputAttr.ref}
											{...editInputAttr.placeholder}
											// biome-ignore lint/a11y/noAutofocus: opened explicitly to edit this message.
											autoFocus
											value={editDraft}
											maxLength={500}
											onChange={e => setEditDraft(e.target.value)}
											onKeyDown={e => {
												if (e.key === "Escape") {
													setEditingId(null);
													setEditDraft("");
												}
											}}
											className={`w-full rounded-lg border px-2.5 py-1.5 text-sm outline-none ${dark ? "bg-[#00000038] border-(--accent)/60" : "bg-white border-(--accent)/60"}`}
										/>
										<div className="flex items-center gap-1.5">
											<button
												type="submit"
												disabled={!editDraft.trim() || savingEdit}
												className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-(--accent) text-white text-xs font-bold cursor-pointer hover:brightness-110 disabled:opacity-45 duration-150"
											>
												<CheckIcon className="size-3" />
												<HolyText text={savingEdit ? "Saving…" : "Save"} />
											</button>
											<button
												type="button"
												onClick={() => {
													setEditingId(null);
													setEditDraft("");
												}}
												className={`px-2.5 py-1 rounded-lg border text-xs font-semibold cursor-pointer duration-150 ${dark ? "bg-[#ffffff0a] border-[#ffffff1c] text-(--text-secondary) hover:text-white" : "bg-[#00000006] border-[#00000018] text-(--text-secondary) hover:text-black"}`}
											>
												<HolyText text="Cancel" />
											</button>
										</div>
									</form>
								) : (
									m.body && <p className="whitespace-pre-wrap break-words text-sm text-(--text-primary) leading-relaxed">{m.body}</p>
								)}

								{m.song && <TrackEmbed song={m.song} dark={dark} />}
								<ReactionBar reactions={m.reactions} dark={dark} onToggle={e => void react(m.id, e)} />
							</div>
						</div>
					);
				})}
			</div>

			<form
				className={`flex flex-col gap-2 p-3 border-t ${dark ? "border-[#ffffff14]" : "border-[#00000012]"}`}
				onSubmit={e => {
					e.preventDefault();
					void send();
				}}
			>
				{attachSong && liveSong && (
					<div className="flex items-center justify-between gap-2 px-3 py-1.5 rounded-lg border border-(--accent)/40 bg-(--accent)/12 text-xs">
						<span className="truncate font-semibold">
							♫ {liveSong.title} — {liveSong.artist}
						</span>
						<button type="button" onClick={() => setAttachSong(false)} className="cursor-pointer">
							<XMarkIcon className="size-3.5" />
						</button>
					</div>
				)}
				<div className={`flex items-center gap-2 px-2.5 py-1.5 rounded-xl border ${dark ? "bg-[#00000028] border-[#ffffff1c] focus-within:border-[#ffffff38]" : "bg-white border-[#0000001a] focus-within:border-[#00000038]"}`}>
					{liveSong && (
						<button
							type="button"
							onClick={() => setAttachSong(a => !a)}
							className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-xs font-semibold cursor-pointer duration-150 shrink-0 ${
								attachSong ? "bg-(--accent) border-(--accent) text-white" : dark ? "bg-[#ffffff10] border-[#ffffff1c] text-(--text-secondary) hover:text-white" : "bg-[#00000006] border-[#00000018] text-(--text-secondary) hover:text-black"
							}`}
						>
							<MusicalNoteIcon className="size-3.5" />
							<HolyText text="Song" />
						</button>
					)}
					<input ref={inputRef} {...inputAttrs} value={text} maxLength={500} onChange={e => setText(e.target.value)} className="flex-1 min-w-0 py-1 bg-transparent outline-none text-sm" />
					<button
						type="button"
						ref={emojiComposerAttr.ref}
						{...emojiComposerAttr.placeholder}
						onClick={e => openBoard("composer", e.currentTarget)}
						className={`inline-flex items-center justify-center size-7 rounded-lg cursor-pointer duration-150 shrink-0 ${dark ? "text-(--text-secondary) hover:text-white hover:bg-[#ffffff14]" : "text-(--text-secondary) hover:text-black hover:bg-[#00000010]"}`}
					>
						<FaceSmileIcon className="size-4" />
					</button>
					<button
						type="submit"
						disabled={(!text.trim() && !(attachSong && liveSong)) || sending}
						className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-(--accent) text-white text-xs font-bold disabled:opacity-40 cursor-pointer hover:brightness-110 duration-150 shrink-0"
					>
						<PaperAirplaneIcon className="size-3.5" />
						<HolyText text="Send" />
					</button>
				</div>
				{error && <span className="px-1 text-xs text-red-400">{error}</span>}
			</form>
			{board && (
				<EmojiBoard
					anchor={board.anchor}
					dark={dark}
					onPick={emoji => {
						if (board.target === "composer") {
							setText(cur => `${cur}${emoji}`);
						} else {
							void react(board.target, emoji);
						}
					}}
					onClose={() => setBoard(null)}
				/>
			)}
		</section>
	);
};

// --- Direct Messages View (7d free, up to 30d Premium) ---

const DmsView = ({
	dark,
	me,
	liveSong,
	initialPeer,
	onSelectPeer,
	onUnreadChange,
}: {
	dark: boolean;
	me: Me;
	liveSong: SocialSong | null;
	initialPeer: SocialUser | null;
	onSelectPeer: (u: SocialUser | null) => void;
	onUnreadChange: (n: number) => void;
}) => {
	const [threads, setThreads] = useState<SocialDmThread[] | null>(null);
	const [peer, setPeer] = useState<SocialUser | null>(initialPeer);
	const [messages, setMessages] = useState<SocialDmMessage[]>([]);
	const [loadingThread, setLoadingThread] = useState(false);
	const [premium, setPremium] = useState(!!me.premium);
	const [myRetention, setMyRetention] = useState<DmRetentionDays>(me.premium ? 30 : 7);
	const [threadRetention, setThreadRetention] = useState<number>(me.premium ? 30 : 7);
	const [text, setText] = useState("");
	const [attachSong, setAttachSong] = useState(false);
	const [sending, setSending] = useState(false);
	const [error, setError] = useState("");
	const [editingId, setEditingId] = useState<number | null>(null);
	const [editDraft, setEditDraft] = useState("");
	const [savingEdit, setSavingEdit] = useState(false);
	const [board, setBoard] = useState<{ target: "composer" | number; anchor: EmojiAnchor } | null>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const lastId = useRef(0);

	const { ref: inputRef, placeholder: inputAttrs } = useHolyAttr({ placeholder: "Write a direct message…", "aria-label": "Direct message" });
	const editInputAttr = useHolyAttr({ placeholder: "Edit your message…", "aria-label": "Edit direct message" });
	const reactBtnAttr = useHolyAttr({ title: "React with emoji", "aria-label": "React with emoji" });
	const editBtnAttr = useHolyAttr({ title: "Edit message", "aria-label": "Edit message" });
	const emojiComposerAttr = useHolyAttr({ title: "Open emoji board", "aria-label": "Open emoji board" });

	useEffect(() => {
		if (initialPeer) setPeer(initialPeer);
	}, [initialPeer]);

	const loadInbox = useCallback(async () => {
		try {
			const res = await social.dmThreads();
			setThreads(res.threads);
			setPremium(res.premium);
			setMyRetention(res.retentionDays);
			onUnreadChange(res.threads.reduce((sum, t) => sum + t.unread, 0));
			setPeer(cur => cur ?? res.threads[0]?.peer ?? null);
		} catch (e) {
			setThreads([]);
			setError(e instanceof Error ? e.message : "Could not load direct messages");
		}
	}, [onUnreadChange]);

	useEffect(() => {
		void loadInbox();
	}, [loadInbox]);

	const appendDms = (incoming: SocialDmMessage[]) => {
		if (!incoming.length) return;
		lastId.current = Math.max(lastId.current, ...incoming.map(m => m.id));
		setMessages(prev => {
			const seen = new Set(prev.map(m => m.id));
			return [...prev, ...incoming.filter(m => !seen.has(m.id))].slice(-200);
		});
	};

	useEffect(() => {
		setEditingId(null);
		setEditDraft("");
		setBoard(null);
		if (!peer) {
			setMessages([]);
			lastId.current = 0;
			return;
		}
		let cancelled = false;
		setLoadingThread(true);
		setError("");
		lastId.current = 0;
		void social
			.dmThread(peer.id)
			.then(res => {
				if (cancelled) return;
				setMessages(res.messages);
				lastId.current = res.messages.length ? Math.max(...res.messages.map(m => m.id)) : 0;
				setThreadRetention(res.retentionDays);
				setMyRetention(res.myRetentionDays);
				setPremium(res.premium);
				void loadInbox();
			})
			.catch(e => {
				if (!cancelled) setError(e instanceof Error ? e.message : "Could not load conversation");
			})
			.finally(() => {
				if (!cancelled) setLoadingThread(false);
			});

		const timer = window.setInterval(() => {
			if (!pageShown(listRef.current)) return;
			void social
				.dmThread(peer.id, lastId.current || undefined)
				.then(res => {
					if (!cancelled && res.messages.length) {
						appendDms(res.messages);
						void loadInbox();
					}
				})
				.catch(() => {});
		}, MESSAGES_POLL_MS);

		return () => {
			cancelled = true;
			window.clearInterval(timer);
		};
	}, [peer?.id, loadInbox]);

	const atBottom = useRef(true);
	useLayoutEffect(() => {
		const el = listRef.current;
		if (el && atBottom.current) el.scrollTop = el.scrollHeight;
	}, [messages]);

	const send = async () => {
		if (!peer || sending) return;
		const body = text.trim();
		const song = attachSong ? liveSong : null;
		if (!body && !song) return;
		setSending(true);
		setError("");
		try {
			const res = await social.sendDm(peer.id, body, song);
			appendDms([res.message]);
			setThreadRetention(res.retentionDays);
			setText("");
			setAttachSong(false);
			atBottom.current = true;
			void loadInbox();
		} catch (err) {
			setError(err instanceof Error ? err.message : "Couldn't send message");
		} finally {
			setSending(false);
		}
	};

	const startEditDm = (m: SocialDmMessage) => {
		setEditingId(m.id);
		setEditDraft(m.body);
		setError("");
	};

	const saveEditDm = async (id: number) => {
		const body = editDraft.trim();
		if (!body || savingEdit) return;
		setSavingEdit(true);
		setError("");
		try {
			const updated = await social.editDm(id, body);
			setMessages(prev => prev.map(m => (m.id === id ? updated : m)));
			setEditingId(null);
			setEditDraft("");
			void loadInbox();
		} catch (err) {
			setError(err instanceof Error ? err.message : "Couldn't edit message");
		} finally {
			setSavingEdit(false);
		}
	};

	const reactDm = async (id: number, emoji: string) => {
		const before = messages.find(m => m.id === id)?.reactions;
		setMessages(prev => prev.map(m => (m.id === id ? { ...m, reactions: toggleReactionOptimistic(m.reactions, emoji) } : m)));
		try {
			const next = await social.reactDm(id, emoji);
			setMessages(prev => prev.map(m => (m.id === id ? { ...m, reactions: next } : m)));
		} catch {
			setMessages(prev => prev.map(m => (m.id === id ? { ...m, reactions: before } : m)));
		}
	};

	const removeDm = async (id: number) => {
		await social.deleteDm(id).catch(() => {});
		setMessages(prev => prev.filter(m => m.id !== id));
		if (editingId === id) setEditingId(null);
		void loadInbox();
	};

	const openBoard = (target: "composer" | number, el: HTMLElement) => {
		const anchor = anchorOf(el);
		setBoard(cur => (cur?.target === target ? null : { target, anchor }));
	};

	const changeRetention = async (days: DmRetentionDays) => {
		setError("");
		try {
			const res = await social.setDmRetention(days);
			setMyRetention(res.retentionDays);
			setThreadRetention(prev => Math.max(prev, res.retentionDays));
		} catch (err) {
			setError(err instanceof Error ? err.message : "Could not update retention");
		}
	};

	return (
		<section className={`flex flex-1 min-h-0 rounded-xl border overflow-hidden ${dark ? "bg-[#ffffff09] border-[#ffffff1c]" : "bg-[#00000005] border-[#0000001a]"}`}>
			<div className="grid grid-cols-1 @tab-md/tab:grid-cols-[235px_minmax(0,1fr)] flex-1 min-h-0">
				{/* Threads List */}
				<div className={`flex flex-col min-h-0 border-b @tab-md/tab:border-b-0 @tab-md/tab:border-r max-h-48 @tab-md/tab:max-h-none ${dark ? "border-[#ffffff14]" : "border-[#00000012]"}`}>
					<div className={`flex items-center justify-between gap-2 px-3 py-2.5 border-b ${dark ? "border-[#ffffff14]" : "border-[#00000012]"}`}>
						<HolyText as="h2" className="text-sm font-extrabold" text="Direct Messages" />
						<span className={`px-1.5 py-0.5 rounded-md text-[10px] font-bold ${premium ? "bg-amber-500/18 text-amber-300" : dark ? "bg-[#ffffff12] text-(--text-tertiary)" : "bg-[#0000000c] text-(--text-tertiary)"}`}>
							{myRetention}d
						</span>
					</div>
					<div className="flex flex-col overflow-y-auto flex-1 min-h-0">
						{threads === null ? (
							<div className="p-3 text-xs text-(--text-tertiary)">
								<HolyText text="Loading…" />
							</div>
						) : threads.length === 0 && !peer ? (
							<div className="p-3.5 text-xs text-(--text-tertiary) leading-relaxed">
								<HolyText text="No direct messages yet. Click Message on any member in Feed or People & Streaks to start chatting." />
							</div>
						) : (
							<>
								{peer && !threads.some(t => t.peer.id === peer.id) && (
									<button
										type="button"
										onClick={() => onSelectPeer(peer)}
										className={`w-full flex items-center gap-2.5 px-3 py-2.5 border-b text-left cursor-pointer ${dark ? "bg-[#ffffff12] border-[#ffffff12]" : "bg-[#0000000a] border-[#00000010]"}`}
									>
										<Avatar user={peer} size="size-8" />
										<div className="flex-1 min-w-0">
											<div className="text-xs font-bold truncate">{peer.name}</div>
											<HolyText className="text-[11px] text-(--text-tertiary)" text="New conversation" />
										</div>
									</button>
								)}
								{threads.map(t => {
									const active = peer?.id === t.peer.id;
									return (
										<button
											key={t.peer.id}
											type="button"
											onClick={() => {
												setPeer(t.peer);
												onSelectPeer(t.peer);
											}}
											className={`w-full flex items-center gap-2.5 px-3 py-2.5 border-b text-left cursor-pointer duration-100 ${
												active
													? dark
														? "bg-[#ffffff14] border-[#ffffff12] shadow-[inset_3px_0_0_var(--accent)]"
														: "bg-[#0000000a] border-[#00000010] shadow-[inset_3px_0_0_var(--accent)]"
													: dark
														? "border-[#ffffff10] hover:bg-[#ffffff08]"
														: "border-[#0000000d] hover:bg-[#00000005]"
											}`}
										>
											<Avatar user={t.peer} size="size-8" />
											<div className="flex-1 min-w-0">
												<div className="flex items-center justify-between gap-1">
													<span className="text-xs font-bold truncate">{t.peer.name}</span>
													<span className="text-[10px] text-(--text-tertiary) shrink-0">{ago(t.lastAt)}</span>
												</div>
												<div className="flex items-center justify-between gap-1 mt-0.5">
													<span className="text-[11px] text-(--text-tertiary) truncate">
														{t.lastMine ? "You: " : ""}
														{t.lastBody || (t.lastHasSong ? "♫ Shared a song" : "")}
													</span>
													{t.unread > 0 && <span className="px-1.5 py-px rounded-md bg-(--accent) text-white text-[10px] font-bold tabular-nums">{t.unread}</span>}
												</div>
											</div>
										</button>
									);
								})}
							</>
						)}
					</div>
				</div>

				{/* Active Conversation */}
				<div className="flex flex-col min-h-0 min-w-0">
					{!peer ? (
						<div className="flex flex-col items-center justify-center flex-1 gap-2 p-6 text-center">
							<EnvelopeIcon className="size-10 text-(--text-tertiary) opacity-45" />
							<HolyText className="text-sm font-bold" text="Select a conversation" />
							<HolyText className="text-xs text-(--text-tertiary) max-w-xs" text="DMs are kept for 7 days by default, or up to 30 days with Premium." />
						</div>
					) : (
						<>
							<div className={`flex items-center justify-between gap-2 px-4 py-2.5 border-b ${dark ? "border-[#ffffff14]" : "border-[#00000012]"}`}>
								<div className="flex items-center gap-2.5 min-w-0">
									<Avatar user={peer} size="size-8" />
									<div className="min-w-0">
										<Name user={peer} />
									</div>
								</div>
								<button
									type="button"
									onClick={() => openProfilePage(peer)}
									className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs font-semibold cursor-pointer duration-150 shrink-0 ${dark ? "bg-[#ffffff10] border-[#ffffff1e] hover:bg-[#ffffff1c]" : "bg-[#00000008] border-[#0000001c] hover:bg-[#00000012]"}`}
								>
									<UserCircleIcon className="size-3.5" />
									<HolyText text="View Profile" />
								</button>
							</div>

							{/* Retention Strip (7d free vs up to 30d Premium) */}
							<div className={`flex flex-wrap items-center justify-between gap-2 px-4 py-2 border-b text-xs ${premium ? "bg-amber-500/8 border-amber-500/25" : dark ? "bg-[#00000020] border-[#ffffff12]" : "bg-[#00000004] border-[#00000010]"}`}>
								<span className="flex items-center gap-1.5 text-(--text-secondary)">
									<ClockIcon className={`size-3.5 shrink-0 ${premium ? "text-amber-400" : "text-(--text-tertiary)"}`} />
									{premium ? (
										<HolyRich>
											Premium DM retention: messages kept <strong className="text-amber-300"><HolyDynamic>{threadRetention}</HolyDynamic> days</strong> before auto-clearing.
										</HolyRich>
									) : (
										<HolyRich>
											Kept for <strong><HolyDynamic>{threadRetention}</HolyDynamic> days</strong> to save storage. Premium keeps DMs up to 30 days.
										</HolyRich>
									)}
								</span>
								{premium ? (
									<div className="flex items-center gap-1">
										{([7, 14, 30] as const).map(d => (
											<button
												key={d}
												type="button"
												onClick={() => void changeRetention(d)}
												className={`px-2 py-0.5 rounded-md border text-[11px] font-bold cursor-pointer duration-150 ${
													myRetention === d
														? "bg-amber-500/20 border-amber-400/50 text-amber-300"
														: dark
															? "bg-[#ffffff0a] border-[#ffffff18] text-(--text-tertiary) hover:text-white"
															: "bg-[#00000006] border-[#00000018] text-(--text-tertiary) hover:text-black"
												}`}
											>
												{d}d
											</button>
										))}
									</div>
								) : (
									<button
										type="button"
										onClick={openPremiumPage}
										className="px-2.5 py-1 rounded-md border border-amber-500/35 bg-amber-500/15 text-amber-300 text-[11px] font-bold cursor-pointer hover:bg-amber-500/25 duration-150"
									>
										<HolyText text="Upgrade for 30d" />
									</button>
								)}
							</div>

							<div
								ref={listRef}
								className="flex flex-col gap-2.5 flex-1 min-h-0 overflow-y-auto px-4 py-3"
								onScroll={e => {
									const el = e.currentTarget;
									atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
								}}
							>
								{loadingThread ? (
									<HolyText as="p" className="m-auto text-xs text-(--text-tertiary)" text="Loading conversation…" />
								) : messages.length === 0 ? (
									<HolyText as="p" className="m-auto text-xs text-(--text-tertiary)" text="Say hello! Messages here stay private between you two." />
								) : (
									messages.map(m => {
										const isEditing = editingId === m.id;
										return (
											<div key={m.id} className={`group flex flex-col ${m.mine ? "items-end" : "items-start"}`}>
												<div className={`flex items-end gap-2 max-w-full ${m.mine ? "flex-row-reverse" : ""}`}>
													<div
														className={`${isEditing ? "w-full max-w-md" : "max-w-[76%]"} px-3 py-2 rounded-xl border text-sm leading-relaxed ${
															m.mine
																? "bg-(--accent)/16 border-(--accent)/35 text-(--text-primary)"
																: dark
																	? "bg-[#00000028] border-[#ffffff16] text-(--text-primary)"
																	: "bg-white border-[#00000016] text-(--text-primary)"
														}`}
													>
														{isEditing ? (
															<form
																className="flex flex-col gap-1.5"
																onSubmit={e => {
																	e.preventDefault();
																	void saveEditDm(m.id);
																}}
															>
																<input
																	ref={editInputAttr.ref}
																	{...editInputAttr.placeholder}
																	// biome-ignore lint/a11y/noAutofocus: opened explicitly to edit this direct message.
																	autoFocus
																	value={editDraft}
																	maxLength={1000}
																	onChange={e => setEditDraft(e.target.value)}
																	onKeyDown={e => {
																		if (e.key === "Escape") {
																			setEditingId(null);
																			setEditDraft("");
																		}
																	}}
																	className={`w-full rounded-lg border px-2.5 py-1.5 text-sm outline-none ${dark ? "bg-[#00000040] border-(--accent)/60" : "bg-white border-(--accent)/60"}`}
																/>
																<div className="flex items-center justify-end gap-1.5">
																	<button
																		type="button"
																		onClick={() => {
																			setEditingId(null);
																			setEditDraft("");
																		}}
																		className={`px-2 py-1 rounded-lg border text-xs font-semibold cursor-pointer duration-150 ${dark ? "bg-[#ffffff0a] border-[#ffffff1c] text-(--text-secondary) hover:text-white" : "bg-[#00000006] border-[#00000018] text-(--text-secondary) hover:text-black"}`}
																	>
																		<HolyText text="Cancel" />
																	</button>
																	<button
																		type="submit"
																		disabled={!editDraft.trim() || savingEdit}
																		className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-(--accent) text-white text-xs font-bold cursor-pointer hover:brightness-110 disabled:opacity-45 duration-150"
																	>
																		<CheckIcon className="size-3" />
																		<HolyText text={savingEdit ? "Saving…" : "Save"} />
																	</button>
																</div>
															</form>
														) : (
															<>
																{m.body && <p className="whitespace-pre-wrap break-words">{m.body}</p>}
																{m.song && <TrackEmbed song={m.song} dark={dark} />}
															</>
														)}
													</div>
													<span className="text-[10px] text-(--text-tertiary) whitespace-nowrap shrink-0 pb-1">
														{time(m.at)}
														{m.editedAt && (
															<>
																{" · "}
																<HolyText text="edited" />
															</>
														)}
													</span>
												</div>

												<ReactionBar reactions={m.reactions} dark={dark} align={m.mine ? "right" : "left"} onToggle={e => void reactDm(m.id, e)} />

												<div className="flex items-center gap-2 mt-1 text-[10px] text-(--text-tertiary) opacity-0 group-hover:opacity-100 focus-within:opacity-100 duration-150">
													<span>{expiresIn(m.expiresAt)}</span>
													<button
														type="button"
														ref={reactBtnAttr.ref}
														{...reactBtnAttr.placeholder}
														onClick={e => openBoard(m.id, e.currentTarget)}
														className="inline-flex items-center gap-0.5 hover:text-(--text-primary) cursor-pointer duration-150"
													>
														<FaceSmileIcon className="size-3" />
														<HolyText text="React" />
													</button>
													{m.mine && !isEditing && (
														<button
															type="button"
															ref={editBtnAttr.ref}
															{...editBtnAttr.placeholder}
															onClick={() => startEditDm(m)}
															className="inline-flex items-center gap-0.5 hover:text-(--text-primary) cursor-pointer duration-150"
														>
															<PencilIcon className="size-3" />
															<HolyText text="Edit" />
														</button>
													)}
													{(m.mine || me.isAdmin) && (
														<button type="button" onClick={() => void removeDm(m.id)} className="hover:text-red-400 cursor-pointer duration-150">
															<HolyText text="Delete" />
														</button>
													)}
												</div>
											</div>
										);
									})
								)}
							</div>

							<form
								className={`flex flex-col gap-2 p-3 border-t ${dark ? "border-[#ffffff14]" : "border-[#00000012]"}`}
								onSubmit={e => {
									e.preventDefault();
									void send();
								}}
							>
								{attachSong && liveSong && (
									<div className="flex items-center justify-between gap-2 px-3 py-1.5 rounded-lg border border-(--accent)/40 bg-(--accent)/12 text-xs">
										<span className="truncate font-semibold">
											♫ {liveSong.title} — {liveSong.artist}
										</span>
										<button type="button" onClick={() => setAttachSong(false)} className="cursor-pointer">
											<XMarkIcon className="size-3.5" />
										</button>
									</div>
								)}
								<div className={`flex items-center gap-2 px-2.5 py-1.5 rounded-xl border ${dark ? "bg-[#00000028] border-[#ffffff1c] focus-within:border-[#ffffff38]" : "bg-white border-[#0000001a] focus-within:border-[#00000038]"}`}>
									{liveSong && (
										<button
											type="button"
											onClick={() => setAttachSong(a => !a)}
											className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-xs font-semibold cursor-pointer duration-150 shrink-0 ${
												attachSong ? "bg-(--accent) border-(--accent) text-white" : dark ? "bg-[#ffffff10] border-[#ffffff1c] text-(--text-secondary) hover:text-white" : "bg-[#00000006] border-[#00000018] text-(--text-secondary) hover:text-black"
											}`}
										>
											<MusicalNoteIcon className="size-3.5" />
											<HolyText text="Song" />
										</button>
									)}
									<input ref={inputRef} {...inputAttrs} value={text} maxLength={1000} onChange={e => setText(e.target.value)} className="flex-1 min-w-0 py-1 bg-transparent outline-none text-sm" />
									<button
										type="button"
										ref={emojiComposerAttr.ref}
										{...emojiComposerAttr.placeholder}
										onClick={e => openBoard("composer", e.currentTarget)}
										className={`inline-flex items-center justify-center size-7 rounded-lg cursor-pointer duration-150 shrink-0 ${dark ? "text-(--text-secondary) hover:text-white hover:bg-[#ffffff14]" : "text-(--text-secondary) hover:text-black hover:bg-[#00000010]"}`}
									>
										<FaceSmileIcon className="size-4" />
									</button>
									<button
										type="submit"
										disabled={(!text.trim() && !(attachSong && liveSong)) || sending}
										className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-(--accent) text-white text-xs font-bold disabled:opacity-40 cursor-pointer hover:brightness-110 duration-150 shrink-0"
									>
										<PaperAirplaneIcon className="size-3.5" />
										<HolyText text="Send" />
									</button>
								</div>
								{error && <span className="px-1 text-xs text-red-400">{error}</span>}
							</form>
							{board && (
								<EmojiBoard
									anchor={board.anchor}
									dark={dark}
									onPick={emoji => {
										if (board.target === "composer") {
											setText(cur => `${cur}${emoji}`);
										} else {
											void reactDm(board.target, emoji);
										}
									}}
									onClose={() => setBoard(null)}
								/>
							)}
						</>
					)}
				</div>
			</div>
		</section>
	);
};

// --- People & Streaks Directory View ---

const PeopleView = ({ dark, me, onStartDm }: { dark: boolean; me: Me; onStartDm: (u: SocialUser) => void }) => {
	const [q, setQ] = useState("");
	const [people, setPeople] = useState<SocialPerson[] | null>(null);
	const [error, setError] = useState("");
	const searchAttr = useHolyAttr({ placeholder: "Search members by name or @handle…" });

	const load = useCallback((query: string) => {
		setError("");
		void social
			.people(query)
			.then(setPeople)
			.catch(e => {
				setPeople([]);
				setError(e instanceof Error ? e.message : "Could not load members");
			});
	}, []);

	useEffect(() => {
		const t = window.setTimeout(() => load(q), 220);
		return () => window.clearTimeout(t);
	}, [q, load]);

	const toggleFollow = async (person: SocialPerson) => {
		const next = !person.followed;
		setPeople(prev =>
			prev ? prev.map(p => (p.user.id === person.user.id ? { ...p, followed: next, followers: Math.max(0, p.followers + (next ? 1 : -1)) } : p)) : prev,
		);
		try {
			await commentsApi.follow(person.user.id, next);
		} catch {
			setPeople(prev =>
				prev ? prev.map(p => (p.user.id === person.user.id ? { ...p, followed: person.followed, followers: person.followers } : p)) : prev,
			);
		}
	};

	const panelCls = `rounded-xl border ${dark ? "bg-[#ffffff09] border-[#ffffff1c]" : "bg-[#00000005] border-[#0000001a]"}`;

	return (
		<div className="flex flex-col gap-3 flex-1 min-h-0 overflow-y-auto pr-1">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className={`flex items-center gap-2 flex-1 min-w-52 px-3 py-2 rounded-xl border ${dark ? "bg-[#ffffff0a] border-[#ffffff1c] focus-within:border-[#ffffff38]" : "bg-[#00000006] border-[#0000001a] focus-within:border-[#00000036]"}`}>
					<MagnifyingGlassIcon className="size-4 opacity-60 shrink-0" />
					<input ref={searchAttr.ref} {...searchAttr.placeholder} value={q} onChange={e => setQ(e.target.value)} className="flex-1 bg-transparent outline-none text-sm" />
				</div>
				{people && (
					<HolyRich className="text-xs text-(--text-tertiary) tabular-nums">
						<HolyDynamic>{people.length}</HolyDynamic> member<HolyDynamic>{people.length === 1 ? "" : "s"}</HolyDynamic>
					</HolyRich>
				)}
			</div>

			{error && <div className="p-3 rounded-xl bg-red-500/15 border border-red-500/35 text-xs text-red-300">{error}</div>}

			{people === null ? (
				<div className={`${panelCls} p-5 text-sm text-(--text-tertiary)`}>
					<HolyText text="Loading members…" />
				</div>
			) : people.length === 0 ? (
				<div className={`${panelCls} p-6 text-center text-sm text-(--text-tertiary)`}>
					<HolyText text="No members found matching that search." />
				</div>
			) : (
				<div className="flex flex-col gap-2.5">
					{people.map(person => {
						const isMe = person.user.id === me.user.id;
						return (
							<div key={person.user.id} className={`${panelCls} p-3.5 flex flex-wrap items-center gap-3`}>
								<Avatar user={person.user} size="size-11" online={!!person.listening} />
								<div className="flex-1 min-w-44 flex flex-col gap-0.5">
									<div className="flex items-center gap-1.5 flex-wrap">
										<Name user={person.user} />
										<HolyRich className="text-[11px] text-(--text-tertiary)">
											· <HolyDynamic>{person.followers}</HolyDynamic> follower<HolyDynamic>{person.followers === 1 ? "" : "s"}</HolyDynamic>
										</HolyRich>
									</div>
									{person.bio && <p className="text-xs text-(--text-secondary) line-clamp-2">{person.bio}</p>}
									{person.listening && (
										<button
											type="button"
											onClick={() => openTrackInMusic(person.listening!)}
											className="mt-0.5 inline-flex items-center gap-1.5 text-xs text-emerald-400 hover:underline w-fit cursor-pointer"
										>
											<MusicalNoteIcon className="size-3.5 shrink-0" />
											<span className="truncate">
												{person.listening.title} · {person.listening.artist}
											</span>
										</button>
									)}
								</div>
								<div className="flex items-center gap-2 shrink-0">
									<button
										type="button"
										onClick={() => openProfilePage(person.user)}
										className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-semibold cursor-pointer duration-150 ${dark ? "bg-[#ffffff10] border-[#ffffff1e] hover:bg-[#ffffff1c]" : "bg-[#00000008] border-[#0000001c] hover:bg-[#00000012]"}`}
									>
										<UserCircleIcon className="size-3.5" />
										<HolyText text="View Profile" />
									</button>
									{!isMe && (
										<>
											<button
												type="button"
												onClick={() => onStartDm(person.user)}
												className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-semibold cursor-pointer duration-150 ${dark ? "bg-[#ffffff10] border-[#ffffff1e] hover:bg-[#ffffff1c]" : "bg-[#00000008] border-[#0000001c] hover:bg-[#00000012]"}`}
											>
												<EnvelopeIcon className="size-3.5" />
												<HolyText text="Message" />
											</button>
											<button
												type="button"
												onClick={() => void toggleFollow(person)}
												className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-semibold cursor-pointer duration-150 ${
													person.followed
														? dark
															? "bg-[#ffffff10] border-[#ffffff1e] text-(--text-secondary) hover:text-white"
															: "bg-[#00000008] border-[#0000001c] text-(--text-secondary) hover:text-black"
														: "bg-(--accent) border-(--accent) text-white hover:brightness-110"
												}`}
											>
												{person.followed ? <UserMinusIcon className="size-3.5" /> : <UserPlusIcon className="size-3.5" />}
												<HolyText text={person.followed ? "Following" : "Follow"} />
											</button>
										</>
									)}
								</div>
							</div>
						);
					})}
				</div>
			)}
		</div>
	);
};

export default Social;

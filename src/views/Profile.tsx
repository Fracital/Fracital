import { faDiscord } from "@fortawesome/free-brands-svg-icons";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { ArrowDownTrayIcon, ChatBubbleOvalLeftIcon, CheckBadgeIcon, ChevronDownIcon, EyeIcon, EyeSlashIcon, FireIcon, HeartIcon, LockClosedIcon, MusicalNoteIcon, PencilIcon, PencilSquareIcon, PlayIcon, PuzzlePieceIcon, QueueListIcon, ShoppingBagIcon, SignalIcon, SparklesIcon, StarIcon, SwatchIcon } from "@heroicons/react/24/solid";
import { createId } from "@paralleldrive/cuid2";
import { useCallback, useEffect, useRef, useState } from "react";
import { HolyDynamic, HolyRich } from "../components/common/HolyRich";
import { HolyText } from "../components/common/HolyText";
import { FollowButton, FollowCounts, InterestChip, PROFILE_CHIP, ProfileAvatar, ProfileBanner, SocialLink, useFollow } from "../components/ProfileCard";
import { NameStreak } from "../components/StreakBadge";
import { ThemeCreator, type ThemeCreatorDraft } from "../components/ThemeCreator";
import { initUserExtensions, installStoreExtension, useUserExtensionsStore } from "../extensions/userExtensions";
import { openLibraryPage } from "../libs/aboutPages";
import { commentAge } from "../libs/comments";
import { ensureInstalledGames, type InstalledGame, useInstalledGames } from "../libs/installedGames";
import { trackToFracital } from "../libs/music-service";
import { pageShown } from "../libs/pageShown";
import { type ProfileComment, type Profile as ProfileData, type ProfileSection, type ProfileStoreItem, profiles } from "../libs/profiles";
import { recordStoreInstall } from "../libs/storeApi";
import { buildThemeCss, DEFAULT_DARK_PALETTE, installStoreTheme, listThemes, loadTheme, previewThemeCss, type ThemeRecord } from "../libs/theme";
import { useMusicStore, useSettingsStore, useTabsStore } from "../store";

const DISCORD_STATUS = {
	online: { label: "Online", color: "#23a55a" },
	idle: { label: "Idle", color: "#f0b232" },
	dnd: { label: "Do Not Disturb", color: "#f23f43" },
	offline: { label: "Offline", color: "#80848e" },
} as const;
const ACTIVITY_VERBS: Record<number, string> = { 0: "Playing", 1: "Streaming", 2: "Listening to", 3: "Watching", 5: "Competing in" };

const card = "flex flex-col gap-3 p-4 rounded-2xl bg-(--tertiary)";

/** A section's heading; on the owner's own profile, hidden sections say so. */
const Heading = ({ icon, title, profile, section, children }: { icon: React.ReactNode; title: string; profile: ProfileData; section: ProfileSection; children?: React.ReactNode }) => (
	<div className="flex items-center gap-2">
		<span className="text-(--text-secondary)">{icon}</span>
		<HolyText as="h2" className="flex-1 font-bold" text={title} />
		{profile.own && (profile.private || profile.hidden?.includes(section)) && (
			<span className="flex items-center gap-1 text-xs font-semibold text-(--text-tertiary)">
				<EyeSlashIcon className="size-3.5" />
				<HolyText text="Only you see this" />
			</span>
		)}
		{children}
	</div>
);

/** Someone's profile: about:user?<username or account id>. */
const Profile = ({ query }: { query?: string }) => {
	const handle = decodeURIComponent(query ?? "").trim();
	const rootRef = useRef<HTMLDivElement | null>(null);
	const [profile, setProfile] = useState<ProfileData | null>(null);
	const [error, setError] = useState<string | null>(null);
	const follow = useFollow(profile);

	// The profile being shown: an answer for one opened before it (slower to arrive) is dropped.
	const shownHandle = useRef(handle);
	shownHandle.current = handle;
	const load = useCallback(() => {
		if (!handle) return setError("No profile to show.");
		setError(null);
		profiles.get(handle).then(
			p => shownHandle.current === handle && setProfile(p),
			(e: Error) => shownHandle.current === handle && setError(e.message),
		);
	}, [handle]);

	useEffect(() => {
		setProfile(null);
		load();
		window.addEventListener("account-upd", load);
		return () => window.removeEventListener("account-upd", load);
	}, [load]);

	// Listening, playing and Discord change while the page is on screen (skip when tab or browser is hidden).
	const hasLiveSections = Boolean(profile && ("listening" in profile || "playing" in profile || "discord" in profile));
	useEffect(() => {
		if (!hasLiveSections) return;
		const timer = window.setInterval(
			() =>
				pageShown(rootRef.current) &&
				profiles.get(handle).then(
					p => shownHandle.current === handle && setProfile(p),
					() => undefined,
				),
			30_000,
		);
		return () => window.clearInterval(timer);
	}, [hasLiveSections, handle]);

	if (error)
		return (
			<div className="flex h-full w-full items-center justify-center p-6">
				{/* The server's message: a data value. */}
				<p className="text-(--text-tertiary)">{error}</p>
			</div>
		);

	if (!profile)
		return (
			<div className="mx-auto flex w-full max-w-5xl flex-col gap-4 p-4" aria-hidden="true">
				<div className="h-96 rounded-2xl bg-(--tertiary) animate-pulse" />
				<div className="h-24 w-1/2 rounded-2xl bg-(--tertiary) animate-pulse" />
			</div>
		);

	const { user } = profile;
	const closed = profile.private && !profile.own;
	const editProfile = () => useTabsStore.getState().newTab({ id: createId(), url: "about:account", displayUrl: "about:account", title: "Fracital Account", icon: null, current: true });

	return (
		<div ref={rootRef} className="profile-page h-full w-full overflow-y-auto @container">
			<div className="mx-auto flex w-full max-w-5xl flex-col gap-4 p-4">
				{/* The banner fills the whole header, which keeps the banner's 2.5:1 shape (growing only when the details need more room), and fades into the card under the details. */}
				<header className="relative isolate flex aspect-[5/2] flex-col justify-end overflow-hidden rounded-2xl bg-(--tertiary)">
					<ProfileBanner profile={profile} className="absolute inset-0 -z-10 size-full" />
					<div className="absolute inset-0 -z-10" style={{ background: "linear-gradient(to bottom, transparent 30%, color-mix(in srgb, var(--tertiary) 60%, transparent) 62%, var(--tertiary) 84%)" }} />
					<div className="absolute right-4 top-4">
						{profile.own ? (
							<button type="button" className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-sm font-semibold bg-black/40 text-white backdrop-blur-md hover:bg-black/55 cursor-pointer duration-150" onClick={editProfile}>
								<PencilIcon className="size-4" />
								<HolyText text="Edit profile" />
							</button>
						) : (
							<FollowButton follow={follow} />
						)}
					</div>
					<div className="flex flex-col gap-3 px-5 pb-5 pt-16 @2xl:px-7">
						<div className={`flex flex-col gap-4 @xl:flex-row @xl:items-center @2xl:gap-5 ${profile.banner ? "[text-shadow:0_1px_10px_rgb(0_0_0/0.35)]" : ""}`}>
							{/* No fill and a filter shadow: a transparent picture keeps its shape and still stands off any banner. */}
							<ProfileAvatar user={user} className="size-28 @2xl:size-40 drop-shadow-xl" />
							<div className="flex min-w-0 flex-col gap-0.5">
								{/* Their name and handle: data values. */}
								<span className="flex min-w-0 items-center gap-2.5">
									<h1 className="truncate text-3xl @2xl:text-5xl font-extrabold leading-[1.12]">{user.name}</h1>
									<NameStreak streak={profile.stats?.streak} />
								</span>
								{user.username && <span className="truncate text-lg @2xl:text-2xl font-semibold opacity-85">@{user.username}</span>}
								{/* Their bio: their own words (a data value). */}
								{profile.bio && <p className="mt-1.5 max-w-3xl whitespace-pre-wrap break-words text-sm @2xl:text-base font-medium leading-relaxed text-(--text-secondary)">{profile.bio}</p>}
								{!!profile.artistPages?.length && (
									<div className="mt-2.5 flex flex-wrap gap-2 [text-shadow:none]">
										{profile.artistPages.map(page => (
											<button key={page.artistId} type="button" className={`${PROFILE_CHIP} cursor-pointer hover:bg-(--accent)/30 duration-150`} onClick={() => openLibraryPage(`artistName=${encodeURIComponent(page.name)}`, page.name)}>
												<CheckBadgeIcon className="size-5" />
												<HolyText text="Artist" />
												{/* The artist's name: a data value. */}
												<span>- {page.name}</span>
											</button>
										))}
									</div>
								)}
							</div>
						</div>
						{!!profile.interests?.length && (
							<div className="flex min-w-0 flex-wrap gap-2">
								{profile.interests.map(interest => (
									<InterestChip key={`${interest.kind}-${interest.name}`} interest={interest} />
								))}
							</div>
						)}
						{/* The bottom row: who follows them on the left, where else to find them on the right. */}
						<div className="mt-3 @2xl:mt-6 flex flex-wrap items-center justify-between gap-3">
							<div className="flex flex-wrap items-center gap-x-5 gap-y-1">
								<FollowCounts followers={follow.followers} following={profile.following} className="text-base" />
								<span className="text-base text-(--text-tertiary)">
									<HolyText text="Joined" /> {new Date(user.joinedAt).toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" })}
								</span>
							</div>
							{(() => {
								const customLinks = profile.links ?? [];
								const hasLastfmLink = customLinks.some(u => {
									try {
										const host = new URL(u).hostname.toLowerCase();
										return host === "last.fm" || host.endsWith(".last.fm");
									} catch {
										return false;
									}
								});
								const showLastfm = !!profile.lastfm && !hasLastfmLink;
								if (!customLinks.length && !showLastfm) return null;
								return (
									<div className="flex items-center gap-3">
										{customLinks.map(url => (
											<SocialLink key={url} url={url} className="size-7 @2xl:size-8" />
										))}
										{showLastfm && <SocialLink url={profile.lastfm!.url} className="size-7 @2xl:size-8" />}
									</div>
								);
							})()}
						</div>
					</div>
				</header>

				{closed ? (
					<div className={`${card} items-center py-10 text-center`}>
						<LockClosedIcon className="size-8 text-(--text-tertiary)" />
						<HolyText as="p" className="text-(--text-secondary)" text="This profile is private." />
					</div>
				) : (
					<div className="grid gap-4 @3xl:grid-cols-[minmax(0,1fr)_320px]">
						<div className="flex min-w-0 flex-col gap-4">
							{profile.playing !== undefined && <Playing profile={profile} />}
							{profile.listening !== undefined && <Listening profile={profile} />}
							{profile.discord !== undefined && <Discord profile={profile} />}
							{profile.store && (profile.store.length > 0 || profile.own) && <StoreCreations profile={profile} />}
							{profile.comments && <Comments profile={profile} handle={handle} />}
						</div>
						<div className="flex min-w-0 flex-col gap-4">
							{profile.stats && <Stats profile={profile} />}
							{profile.artists && <Artists profile={profile} />}
							{profile.playlists && <Playlists profile={profile} handle={handle} />}
						</div>
					</div>
				)}
			</div>
		</div>
	);
};

/** Formats how long a live game session has been running ("14m", "1h 20m"), or null under a minute. */
const formatElapsed = (startedAt: string, nowMs: number) => {
	const mins = Math.floor(Math.max(0, nowMs - Date.parse(startedAt)) / 60_000);
	if (mins < 1) return null;
	if (mins < 60) return `${mins}m`;
	const h = Math.floor(mins / 60);
	const m = mins % 60;
	return m ? `${h}h ${m}m` : `${h}h`;
};

const Playing = ({ profile }: { profile: ProfileData }) => {
	const now = profile.playing;
	const recent = profile.recentGames ?? [];
	const installed = useInstalledGames(s => s.games);
	const [tick, setTick] = useState(() => Date.now());

	useEffect(() => {
		ensureInstalledGames();
	}, []);

	useEffect(() => {
		if (!now) return;
		setTick(Date.now());
		const id = window.setInterval(() => {
			if (document.visibilityState === "visible") setTick(Date.now());
		}, 30_000);
		return () => window.clearInterval(id);
	}, [now?.startedAt]);

	const matchGame = (key: string, title: string): InstalledGame | undefined => {
		const k = key.toLowerCase();
		const t = title.toLowerCase();
		return installed.find(g => g.id.toLowerCase() === k || g.folderName.toLowerCase() === k || g.title.toLowerCase() === t);
	};

	const openGame = (game: InstalledGame) => {
		const url = `about:games?g=${encodeURIComponent(game.id)}`;
		useTabsStore.getState().newTab({ id: createId(), url, displayUrl: url, title: game.title, icon: null, current: true });
	};

	const liveMatch = now ? matchGame(now.game.id, now.game.title) : undefined;
	const liveThumb = now?.game.thumbnail || liveMatch?.thumbnail;
	const elapsed = now ? formatElapsed(now.startedAt, tick) : null;
	const gameTypeLabel = now?.game.type === "html5" ? "HTML5" : now?.game.type === "flash" ? "Flash" : null;

	const liveBody = now && (
		<>
			{liveThumb ? <img src={liveThumb} alt="" className="size-14 shrink-0 rounded-lg object-cover" /> : <PuzzlePieceIcon className="size-14 shrink-0 rounded-lg bg-[#8882] p-3 text-(--text-tertiary)" />}
			<span className="flex min-w-0 flex-1 flex-col gap-0.5">
				{/* The game's title and author: data values. */}
				<span className="truncate font-semibold">{now.game.title}</span>
				{(now.game.author || gameTypeLabel) && (
					<span className="flex items-center gap-1.5 truncate text-sm text-(--text-secondary)">
						{now.game.author && <span className="truncate">{now.game.author}</span>}
						{now.game.author && gameTypeLabel && <span className="text-(--text-tertiary)">·</span>}
						{gameTypeLabel && <HolyText className="shrink-0 text-xs text-(--text-tertiary)" text={gameTypeLabel} />}
					</span>
				)}
				{elapsed ? (
					<HolyRich className="truncate text-xs text-(--text-tertiary)">
						Playing for <HolyDynamic>{elapsed}</HolyDynamic>
					</HolyRich>
				) : (
					<HolyText className="truncate text-xs text-(--text-tertiary)" text="Just started" />
				)}
			</span>
			{liveMatch && (
				<span className="flex shrink-0 items-center gap-1 rounded-full bg-(--accent)/15 px-3 py-1 text-xs font-semibold text-(--accent)">
					<PlayIcon className="size-3.5" />
					<HolyText text="Play" />
				</span>
			)}
		</>
	);

	return (
		<section className={card}>
			<Heading icon={<PuzzlePieceIcon className="size-5" />} title="Playing now" profile={profile} section="playing">
				{now && (
					<span className="flex items-center gap-1.5 text-xs font-semibold text-emerald-400">
						<span className="relative flex size-2">
							<span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-400 opacity-75" />
							<span className="relative inline-flex size-2 rounded-full bg-emerald-500" />
						</span>
						<HolyText text="In game" />
					</span>
				)}
			</Heading>
			{now ? (
				liveMatch ? (
					<button type="button" className="flex items-center gap-3 rounded-xl text-left cursor-pointer hover:bg-[#8881] -m-1.5 p-1.5 duration-150" onClick={() => openGame(liveMatch)}>
						{liveBody}
					</button>
				) : (
					<div className="flex items-center gap-3">{liveBody}</div>
				)
			) : (
				<HolyText as="p" className="text-sm text-(--text-tertiary)" text="Not playing anything right now." />
			)}
			{!!recent.length && (
				<div className="flex flex-col gap-1">
					<HolyText as="h3" className="text-xs font-semibold text-(--text-tertiary)" text="Recently played" />
					<ol className="flex flex-col">
						{recent.map(g => {
							const match = matchGame(g.key, g.title);
							const row = (
								<>
									{match?.thumbnail ? <img src={match.thumbnail} alt="" className="size-7 shrink-0 rounded object-cover" /> : <PuzzlePieceIcon className="size-7 shrink-0 rounded bg-[#8882] p-1.5 text-(--text-tertiary)" />}
									{/* The game's title, play count and last played time: data values. */}
									<span className="min-w-0 flex-1 truncate font-semibold">{g.title}</span>
									<span className="shrink-0 text-xs tabular-nums text-(--text-tertiary)">
										{g.plays.toLocaleString()}× · {commentAge(g.last)}
									</span>
								</>
							);
							return (
								<li key={g.key}>
									{match ? (
										<button type="button" className="flex w-full items-center gap-2.5 rounded-lg px-1.5 py-1 text-left text-sm cursor-pointer hover:bg-[#8881] duration-150" onClick={() => openGame(match)}>
											{row}
										</button>
									) : (
										<div className="flex w-full items-center gap-2.5 rounded-lg px-1.5 py-1 text-sm">{row}</div>
									)}
								</li>
							);
						})}
					</ol>
				</div>
			)}
		</section>
	);
};

const Listening = ({ profile }: { profile: ProfileData }) => {
	const now = profile.listening;
	const recent = profile.recentPlays ?? [];
	const openSong = (title: string, artist: string) => openLibraryPage(`track=${encodeURIComponent(title)}&by=${encodeURIComponent(artist)}`, title);
	return (
		<section className={card}>
			<Heading icon={<SignalIcon className="size-5" />} title="Listening now" profile={profile} section="listening" />
			{now ? (
				<button type="button" className="flex items-center gap-3 rounded-xl text-left cursor-pointer hover:bg-[#8881] -m-1.5 p-1.5 duration-150" onClick={() => openSong(now.song.title, now.song.artist)}>
					{now.song.artwork ? <img src={now.song.artwork} alt="" className="size-14 shrink-0 rounded-lg object-cover" /> : <MusicalNoteIcon className="size-14 shrink-0 rounded-lg bg-[#8882] p-3 text-(--text-tertiary)" />}
					{/* The song: data values. */}
					<span className="flex min-w-0 flex-col gap-0.5">
						<span className="truncate font-semibold">{now.song.title}</span>
						<span className="truncate text-sm text-(--text-secondary)">{now.song.artist}</span>
						{now.plays > 0 && (
							<HolyRich className="truncate text-xs text-(--text-tertiary)">
								<HolyDynamic>{now.plays.toLocaleString()}</HolyDynamic> {now.plays === 1 ? "stream" : "streams"} this week
							</HolyRich>
						)}
					</span>
				</button>
			) : (
				<HolyText as="p" className="text-sm text-(--text-tertiary)" text="Not listening to anything right now." />
			)}
			{!!recent.length && (
				<div className="flex flex-col gap-1">
					<HolyText as="h3" className="text-xs font-semibold text-(--text-tertiary)" text="Played this week" />
					<ol className="flex flex-col">
						{recent.map(t => (
							<li key={`${t.artist}\n${t.title}`}>
								<button type="button" className="flex w-full items-center gap-2.5 rounded-lg px-1.5 py-1.5 text-left text-sm cursor-pointer hover:bg-[#8881] duration-150" onClick={() => openSong(t.title, t.artist)}>
									{/* The song, its stream count and when it last played: data values. */}
									<span className="flex min-w-0 flex-1 flex-col gap-0.5">
										<span className="truncate font-semibold">{t.title}</span>
										<span className="truncate text-xs text-(--text-secondary)">{t.artist}</span>
									</span>
									<span className="shrink-0 text-xs tabular-nums text-(--text-tertiary)">
										{t.plays.toLocaleString()}× · {commentAge(t.last)}
									</span>
								</button>
							</li>
						))}
					</ol>
				</div>
			)}
		</section>
	);
};

const Discord = ({ profile }: { profile: ProfileData }) => {
	const presence = profile.discord;
	const status = presence ? DISCORD_STATUS[presence.status] : null;
	return (
		<section className={card}>
			<Heading icon={<FontAwesomeIcon icon={faDiscord} className="size-5 text-[#5865f2]" />} title="On Discord" profile={profile} section="discord">
				{status && (
					<span className="flex items-center gap-1.5 text-xs text-(--text-secondary)">
						<span className="size-2.5 rounded-full" style={{ backgroundColor: status.color }} />
						<HolyText text={status.label} />
					</span>
				)}
			</Heading>
			{presence?.activities.length ? (
				<div className="flex flex-col gap-2.5">
					{presence.activities.map(a => (
						<div key={`${a.type}-${a.name}-${a.details ?? ""}`} className="flex min-w-0 items-center gap-3">
							{a.image ? <img src={a.image} alt="" className="size-12 shrink-0 rounded-lg object-cover bg-[#8882]" /> : a.type !== 4 && <div className="size-12 shrink-0 rounded-lg bg-[#8882]" />}
							{/* Activity text is the person's own data, shown as-is. */}
							<div className="flex min-w-0 flex-col gap-0.5 text-sm leading-snug">
								{a.type === 4 ? (
									<span className="flex min-w-0 items-center gap-1.5">
										{a.emoji && (a.emoji.startsWith("https://") ? <img src={a.emoji} alt="" className="size-4" /> : <span>{a.emoji}</span>)}
										<span className="truncate">{a.state}</span>
									</span>
								) : (
									<>
										<span className="truncate">
											<HolyText className="text-(--text-tertiary)" text={ACTIVITY_VERBS[a.type] ?? "Playing"} /> <span className="font-semibold">{a.name}</span>
										</span>
										{a.details && <span className="truncate text-(--text-secondary)">{a.details}</span>}
										{a.state && <span className="truncate text-(--text-tertiary)">{a.state}</span>}
									</>
								)}
							</div>
						</div>
					))}
				</div>
			) : (
				<HolyText as="p" className="text-sm text-(--text-tertiary)" text={presence ? "Nothing going on right now." : "Not on Discord right now."} />
			)}
		</section>
	);
};

const Comments = ({ profile, handle }: { profile: ProfileData; handle: string }) => {
	const [list, setList] = useState<ProfileComment[] | null>(null);
	const [more, setMore] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		setList(null);
		profiles.comments(handle).then(
			page => {
				setList(page.comments);
				setMore(page.more);
			},
			(e: Error) => setError(e.message),
		);
	}, [handle]);

	const loadMore = () =>
		profiles.comments(handle, list?.length ?? 0).then(
			page => {
				setList(prev => [...(prev ?? []), ...page.comments.filter(c => !prev?.some(p => p.id === c.id))]);
				setMore(page.more);
			},
			(e: Error) => setError(e.message),
		);

	const open = (c: ProfileComment) => (c.on.kind === "song" ? openLibraryPage(`track=${encodeURIComponent(c.on.name)}&by=${encodeURIComponent(c.on.artist)}`, c.on.name) : openLibraryPage(`q=${encodeURIComponent(`${c.on.name} ${c.on.artist}`)}`));

	return (
		<section className={card}>
			<Heading icon={<ChatBubbleOvalLeftIcon className="size-5" />} title="Comments" profile={profile} section="comments" />
			{/* The server's message: a data value. */}
			{error && <p className="text-sm text-red-400">{error}</p>}
			{!list && !error && (
				<div className="flex flex-col gap-3" aria-hidden="true">
					{[0, 1, 2].map(i => (
						<span key={i} className="h-14 rounded-xl bg-[#8881] animate-pulse" />
					))}
				</div>
			)}
			{list?.length === 0 && <HolyText as="p" className="text-sm text-(--text-tertiary)" text="No comments yet." />}
			{!!list?.length && (
				<ul className="flex flex-col gap-1">
					{list.map(c => (
						<li key={c.id} className="flex flex-col gap-1 rounded-xl p-2.5 -mx-1 hover:bg-[#8881] duration-150">
							<button type="button" className="flex min-w-0 items-center gap-1.5 text-left text-xs text-(--text-tertiary) cursor-pointer hover:text-(--text-primary)" onClick={() => open(c)}>
								{c.on.kind === "song" ? <MusicalNoteIcon className="size-3.5 shrink-0" /> : <QueueListIcon className="size-3.5 shrink-0" />}
								{/* What it's on, and when: data values. */}
								<span className="truncate font-semibold">{c.on.name}</span>
								<span className="truncate">· {c.on.artist}</span>
								<span className="ml-auto shrink-0">{commentAge(c.at)}</span>
							</button>
							{/* The comment: their own words. */}
							<p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-(--text-secondary)">{c.body}</p>
							{c.likes > 0 && (
								<span className="flex items-center gap-1 text-xs font-semibold text-(--text-tertiary)">
									<HeartIcon className="size-3.5" />
									{c.likes.toLocaleString()}
								</span>
							)}
						</li>
					))}
				</ul>
			)}
			{more && (
				<button type="button" className="self-center px-3 py-1 rounded-full text-xs font-semibold text-(--text-secondary) hover:text-(--text-primary) cursor-pointer" onClick={() => void loadMore()}>
					<HolyText text="Show more" />
				</button>
			)}
		</section>
	);
};

const Stats = ({ profile }: { profile: ProfileData }) => {
	const s = profile.stats;
	if (!s) return null;
	const tiles: { label: string; value: number; icon: React.ReactNode }[] = [
		{ label: "Day streak", value: s.streak, icon: <FireIcon className="size-4 text-[#ff8a3d]" /> },
		{ label: "Best streak", value: s.best, icon: <SparklesIcon className="size-4 text-amber-400" /> },
		{ label: "Plays", value: s.plays, icon: <PlayIcon className="size-4 text-(--accent)" /> },
		{ label: "Comments", value: s.comments, icon: <ChatBubbleOvalLeftIcon className="size-4 text-sky-400" /> },
		{ label: "Likes received", value: s.likesReceived, icon: <HeartIcon className="size-4 text-pink-400" /> },
	];
	return (
		<section className={card}>
			<Heading icon={<SparklesIcon className="size-5" />} title="Stats" profile={profile} section="stats" />
			<div className="grid grid-cols-2 gap-2">
				{tiles.map(t => (
					<div key={t.label} className="flex flex-col gap-1 rounded-xl bg-[#8881] p-3">
						<span className="flex items-center gap-1.5 text-xs font-semibold text-(--text-tertiary)">
							{t.icon}
							<HolyText text={t.label} />
						</span>
						{/* The number: a data value. */}
						<span className="text-xl font-bold tabular-nums">{t.value.toLocaleString()}</span>
					</div>
				))}
			</div>
		</section>
	);
};

const Artists = ({ profile }: { profile: ProfileData }) => {
	const a = profile.artists;
	if (!a) return null;
	return (
		<section className={card}>
			<Heading icon={<HeartIcon className="size-5" />} title="Favorite artists" profile={profile} section="artists" />
			{!a.saved.length && !a.top.length && <HolyText as="p" className="text-sm text-(--text-tertiary)" text="No favorite artists yet." />}
			{!!a.saved.length && (
				<div className="grid grid-cols-4 gap-2">
					{a.saved.slice(0, 12).map(artist => (
						<button key={artist.id} type="button" className="flex min-w-0 flex-col items-center gap-1 rounded-xl p-1 cursor-pointer hover:bg-[#8881] duration-150" onClick={() => openLibraryPage(`artist=${encodeURIComponent(artist.id)}`, artist.name)}>
							{artist.picture ? <img src={artist.picture} alt="" className="aspect-square w-full rounded-full object-cover" /> : <span className="aspect-square w-full rounded-full bg-[#8882]" />}
							{/* The artist's name: a data value. */}
							<span className="w-full truncate text-center text-xs font-semibold">{artist.name}</span>
						</button>
					))}
				</div>
			)}
			{!!a.top.length && (
				<div className="flex flex-col gap-1">
					<HolyText as="h3" className="text-xs font-semibold text-(--text-tertiary)" text="Most played this month" />
					<ol className="flex flex-col">
						{a.top.map((artist, i) => (
							<li key={artist.name}>
								<button type="button" className="flex w-full items-center gap-2.5 rounded-lg px-1.5 py-1 text-left text-sm cursor-pointer hover:bg-[#8881] duration-150" onClick={() => openLibraryPage(`artistName=${encodeURIComponent(artist.name)}`, artist.name)}>
									{/* Rank, name and plays: data values. */}
									<span className="w-4 shrink-0 text-right text-xs font-bold text-(--text-tertiary)">{i + 1}</span>
									<span className="flex-1 truncate font-semibold">{artist.name}</span>
									<span className="shrink-0 text-xs text-(--text-tertiary)">{artist.plays.toLocaleString()}</span>
								</button>
							</li>
						))}
					</ol>
				</div>
			)}
		</section>
	);
};

const Playlists = ({ profile, handle }: { profile: ProfileData; handle: string }) => {
	const lists = profile.playlists ?? [];
	const [open, setOpen] = useState<{ id: string; tracks: Awaited<ReturnType<typeof profiles.playlist>>["tracks"] | null } | null>(null);
	const playList = useMusicStore(s => s.playList);

	const toggle = (id: string) => {
		if (open?.id === id) return setOpen(null);
		setOpen({ id, tracks: null });
		profiles.playlist(handle, id).then(
			p => setOpen(o => (o?.id === id ? { id, tracks: p.tracks } : o)),
			() => setOpen(null),
		);
	};
	const play = (tracks: NonNullable<NonNullable<typeof open>["tracks"]>, index: number) => {
		const playable = tracks.filter(t => t.streamUrl);
		if (!playable.length) return;
		playList(
			playable.map(t => ({ ...trackToFracital(t), id: createId() })),
			Math.max(0, playable.indexOf(tracks[index])),
		);
	};

	return (
		<section className={card}>
			<Heading icon={<QueueListIcon className="size-5" />} title="Playlists" profile={profile} section="playlists" />
			{!lists.length && <HolyText as="p" className="text-sm text-(--text-tertiary)" text="No playlists yet." />}
			<ul className="flex flex-col gap-1">
				{lists.map(list => (
					<li key={list.id} className="flex flex-col">
						<button type="button" aria-expanded={open?.id === list.id} className="flex items-center gap-3 rounded-xl p-1.5 text-left cursor-pointer hover:bg-[#8881] duration-150" onClick={() => toggle(list.id)}>
							<span className="grid size-12 shrink-0 grid-cols-2 overflow-hidden rounded-lg bg-[#8882]">
								{list.artwork.length >= 4 ? list.artwork.slice(0, 4).map(src => <img key={src} src={src} alt="" className="size-full object-cover" />) : list.artwork[0] ? <img src={list.artwork[0]} alt="" className="col-span-2 row-span-2 size-full object-cover" /> : null}
							</span>
							{/* Its name and size: data values. */}
							<span className="flex min-w-0 flex-1 flex-col gap-0.5">
								<span className="truncate text-sm font-semibold">{list.name}</span>
								<span className="text-xs text-(--text-tertiary)">
									{list.count.toLocaleString()} <HolyText text={list.count === 1 ? "song" : "songs"} />
								</span>
							</span>
							<ChevronDownIcon className={`size-4 shrink-0 text-(--text-tertiary) duration-150 ${open?.id === list.id ? "rotate-180" : ""}`} />
						</button>
						{open?.id === list.id && (
							<div className="flex flex-col gap-0.5 py-1 pl-2">
								{!open.tracks && <span className="h-8 rounded-lg bg-[#8881] animate-pulse" aria-hidden="true" />}
								{open.tracks && (
									<button type="button" className="mb-1 flex w-fit items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-(--accent) text-white cursor-pointer hover:brightness-110" onClick={() => open.tracks && play(open.tracks, 0)}>
										<PlayIcon className="size-3.5" />
										<HolyText text="Play" />
									</button>
								)}
								{open.tracks?.map((t, i) => (
									<button key={t.id} type="button" className="flex items-center gap-2 rounded-lg px-1.5 py-1 text-left cursor-pointer hover:bg-[#8881] disabled:opacity-50 disabled:cursor-default" disabled={!t.streamUrl} onClick={() => open.tracks && play(open.tracks, i)}>
										{t.artwork ? <img src={t.artwork} alt="" className="size-8 shrink-0 rounded object-cover" /> : <span className="size-8 shrink-0 rounded bg-[#8882]" />}
										{/* The song: data values. */}
										<span className="flex min-w-0 flex-col gap-0.5">
											<span className="truncate text-sm">{t.title}</span>
											<span className="truncate text-xs text-(--text-tertiary)">{t.artist}</span>
										</span>
									</button>
								))}
							</div>
						)}
					</li>
				))}
			</ul>
		</section>
	);
};

const StoreCreations = ({ profile }: { profile: ProfileData }) => {
	const items = profile.store ?? [];
	const activeTheme = useSettingsStore(s => s.settings.theme);
	const localExtensions = useUserExtensionsStore(s => s.extensions);
	const [installedByStoreId, setInstalledByStoreId] = useState<Record<string, ThemeRecord>>({});
	const [previewId, setPreviewId] = useState<string | null>(null);
	const [installingId, setInstallingId] = useState<string | null>(null);
	const [installBumps, setInstallBumps] = useState<Record<string, number>>({});
	const [itemOverrides, setItemOverrides] = useState<Record<string, Partial<ProfileStoreItem>>>({});
	const [editDraft, setEditDraft] = useState<ThemeCreatorDraft | null>(null);
	const previewIdRef = useRef<string | null>(null);
	previewIdRef.current = previewId;

	const refreshInstalled = useCallback(async () => {
		const list = await listThemes().catch(() => [] as ThemeRecord[]);
		const map: Record<string, ThemeRecord> = {};
		for (const t of list) {
			if (!t.bundled && t.storeId) map[t.storeId] = t;
		}
		setInstalledByStoreId(map);
	}, []);

	useEffect(() => {
		refreshInstalled();
		void initUserExtensions();
		const onThemesUpd = () => void refreshInstalled();
		window.addEventListener("themes-upd", onThemesUpd);
		return () => window.removeEventListener("themes-upd", onThemesUpd);
	}, [refreshInstalled]);

	// Restore the user's real theme if they navigate away while previewing a creator's theme.
	useEffect(() => {
		return () => {
			if (previewIdRef.current !== null) {
				previewThemeCss(null, undefined, { animate: true });
			}
		};
	}, [profile.user.id]);

	const creatorHandle = profile.user.username || profile.user.id;
	const openStore = (byCreator: boolean, extKind?: "theme" | "extension") => {
		const params = new URLSearchParams();
		if (extKind) params.set("kind", extKind);
		if (byCreator) params.set("by", creatorHandle);
		const qs = params.toString();
		const url = qs ? `about:store?${qs}` : "about:store";
		useTabsStore.getState().newTab({ id: createId(), url, displayUrl: url, title: "Web Store", icon: null, current: true });
	};

	const paletteOf = (item: ProfileStoreItem) => ({
		...DEFAULT_DARK_PALETTE,
		...(item.payload?.palette ?? {}),
		brightness: item.brightness ?? item.payload?.palette?.brightness ?? "dark",
	});

	const togglePreview = (item: ProfileStoreItem) => {
		if (previewId === item.id) {
			setPreviewId(null);
			previewThemeCss(null, undefined, { animate: true });
			return;
		}
		const palette = paletteOf(item);
		setPreviewId(item.id);
		previewThemeCss(buildThemeCss(palette, item.payload?.extraCss), palette.brightness, { animate: true });
	};

	const handleEditOwnTheme = (item: ProfileStoreItem) => {
		if (previewId !== null) {
			setPreviewId(null);
			previewThemeCss(null);
		}
		const installed = installedByStoreId[item.id];
		const palette = paletteOf(item);
		setEditDraft({
			editId: installed?.id,
			storeId: item.id,
			storeSlug: item.slug,
			version: item.version,
			storeEdit: {
				id: item.id,
				slug: item.slug,
				version: item.version,
				tags: item.tags,
				storeOnly: true,
			},
			name: item.name,
			description: item.description,
			author: profile.user.username ? `@${profile.user.username}` : profile.user.name,
			palette,
			extraCss: item.payload?.extraCss,
		});
	};

	const handleInstallOrApply = async (item: ProfileStoreItem) => {
		const existing = installedByStoreId[item.id];
		const hasUpdate = Boolean(existing && existing.version !== item.version);
		if (existing && !hasUpdate) {
			if (previewId !== null) {
				setPreviewId(null);
				previewThemeCss(null, undefined, { animate: true });
			}
			if (activeTheme !== existing.id) {
				await loadTheme(existing.id);
			}
			return;
		}
		setInstallingId(item.id);
		try {
			if (previewId !== null) {
				setPreviewId(null);
				previewThemeCss(null, undefined, { animate: true });
			}
			const palette = paletteOf(item);
			const saved = await installStoreTheme({
				storeId: item.id,
				storeSlug: item.slug,
				name: item.name,
				description: item.description,
				author: profile.user.username ? `@${profile.user.username}` : profile.user.name,
				version: item.version,
				palette,
				extraCss: item.payload?.extraCss,
			});
			setInstalledByStoreId(prev => ({ ...prev, [item.id]: saved }));
			if (!existing) {
				setInstallBumps(prev => ({ ...prev, [item.id]: (prev[item.id] ?? 0) + 1 }));
				recordStoreInstall(item.slug).catch(() => undefined);
			}
			window.dispatchEvent(new CustomEvent("themes-upd"));
		} finally {
			setInstallingId(null);
		}
	};

	const handleInstallExtension = async (item: ProfileStoreItem) => {
		setInstallingId(item.id);
		try {
			const p = item.payload ?? {};
			await installStoreExtension({
				storeId: item.id,
				storeSlug: item.slug,
				name: item.name,
				description: item.description,
				author: profile.user.username ? `@${profile.user.username}` : profile.user.name,
				version: item.version,
				matches: p.matches?.length ? p.matches : ["*"],
				css: p.css,
				js: p.js,
				blockRules: p.blockRules,
				runAt: p.runAt,
				accentColor: p.accentColor,
			});
			setInstallBumps(prev => ({ ...prev, [item.id]: (prev[item.id] ?? 0) + 1 }));
			recordStoreInstall(item.slug).catch(() => undefined);
		} finally {
			setInstallingId(null);
		}
	};

	return (
		<section className={card}>
			<Heading icon={<ShoppingBagIcon className="size-5" />} title="Themes & Extensions" profile={profile} section="store">
				{items.length > 0 && (
					<button type="button" onClick={() => openStore(true)} className="text-xs font-semibold text-(--accent) hover:underline cursor-pointer">
						<HolyText text="View in Store" />
					</button>
				)}
			</Heading>

			{items.length === 0 ? (
				<div className="flex flex-wrap items-center justify-between gap-3">
					<HolyText as="p" className="text-sm text-(--text-tertiary)" text="Nothing published yet. Share a custom theme or extension to show it here." />
					<button type="button" onClick={() => openStore(false)} className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold bg-(--accent) text-white cursor-pointer hover:brightness-110 duration-150">
						<ShoppingBagIcon className="size-3.5" />
						<HolyText text="Open Web Store" />
					</button>
				</div>
			) : (
				<div className="grid grid-cols-1 gap-3 @tab-sm/tab:grid-cols-2">
					{items.map(rawItem => {
						const item: ProfileStoreItem = itemOverrides[rawItem.id] ? { ...rawItem, ...itemOverrides[rawItem.id] } : rawItem;
						const installed = installedByStoreId[item.id];
						const hasUpdate = Boolean(installed && installed.version !== item.version);
						const isActive = !!installed && activeTheme === installed.id;
						const isPreviewing = previewId === item.id;
						const isInstalling = installingId === item.id;
						const installs = item.installs + (installBumps[item.id] ?? 0);

						if (item.kind === "theme") {
							const palette = paletteOf(item);
							const isLight = palette.brightness === "light";
							const ring = isLight ? "rgba(0,0,0,0.12)" : "rgba(255,255,255,0.12)";
							return (
								<div key={item.id} className={`flex flex-col overflow-hidden rounded-xl bg-(--secondary) ring-1 transition-all ${isPreviewing ? "ring-(--accent)" : "ring-(--text-quaternary)/25"}`}>
									{/* Miniature theme preview */}
									<div className="relative flex h-20 w-full flex-col gap-1.5 overflow-hidden p-2 select-none" style={{ backgroundColor: palette.primary }}>
										<div className="flex h-4 items-center gap-1 rounded-md px-1.5 shrink-0" style={{ backgroundColor: palette.secondary, boxShadow: `inset 0 0 0 1px ${ring}` }}>
											<span className="size-2 rounded-full shrink-0" style={{ background: `linear-gradient(135deg, ${palette.logoPrimary}, ${palette.logoSecondary})` }} />
											<span className="h-1.5 flex-1 rounded-full opacity-30" style={{ backgroundColor: palette.textPrimary }} />
										</div>
										<div className="flex min-h-0 flex-1 gap-1.5">
											<div className="flex flex-1 flex-col justify-between rounded-md p-1.5" style={{ backgroundColor: palette.secondary, boxShadow: `inset 0 0 0 1px ${ring}` }}>
												<span className="h-1.5 w-12 rounded-full opacity-80" style={{ backgroundColor: palette.textPrimary }} />
												<div className="flex items-center gap-1">
													{[palette.primary, palette.secondary, palette.tertiary, palette.accent].map((hex, i) => (
														<span key={i} className="size-2.5 rounded-full" style={{ backgroundColor: hex, boxShadow: `inset 0 0 0 1px ${ring}` }} />
													))}
												</div>
											</div>
											{/* Right-side tabs strip */}
											<div className="flex w-10 flex-col gap-1 rounded-md p-1 shrink-0" style={{ backgroundColor: palette.secondary, boxShadow: `inset 0 0 0 1px ${ring}` }}>
												<span className="h-2 w-full rounded-sm" style={{ backgroundColor: `${palette.accent}a5` }} />
												<span className="h-2 w-full rounded-sm opacity-45" style={{ backgroundColor: palette.tertiary }} />
											</div>
										</div>
										{item.featured && (
											<span className="absolute right-2 top-2 flex items-center gap-0.5 rounded-full bg-amber-400/90 px-1.5 py-0.5 text-[10px] font-bold text-black shadow-sm">
												<StarIcon className="size-2.5" />
												<HolyText text="Featured" />
											</span>
										)}
									</div>

									{/* Card details & actions */}
									<div className="flex flex-1 flex-col gap-2 p-3">
										<div className="flex items-start justify-between gap-2">
											{/* Theme name: a data value. */}
											<span className="truncate text-sm font-bold">{item.name}</span>
											<span className="flex shrink-0 items-center gap-1 rounded-full bg-[#8882] px-2 py-0.5 text-[10px] font-semibold text-(--text-secondary)">
												<SwatchIcon className="size-3" />
												<HolyText text="Theme" />
											</span>
										</div>
										{item.description && (
											/* Theme description: a data value. */
											<p className="line-clamp-2 text-xs leading-relaxed text-(--text-secondary)">{item.description}</p>
										)}
										<div className="mt-auto flex items-center justify-between gap-2 pt-1.5">
											<div className="flex items-center gap-2.5 text-xs text-(--text-tertiary)">
												<span className="flex items-center gap-1">
													<ArrowDownTrayIcon className="size-3.5" />
													{installs.toLocaleString()}
												</span>
												<span className="flex items-center gap-1">
													<HeartIcon className="size-3.5" />
													{item.likes.toLocaleString()}
												</span>
											</div>
											<div className="flex items-center gap-1.5">
												{profile.own && (
													<button
														type="button"
														onClick={() => handleEditOwnTheme(item)}
														className="flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-semibold cursor-pointer duration-150 bg-[#8882] text-(--text-secondary) hover:text-(--text-primary)"
													>
														<PencilSquareIcon className="size-3.5" />
														<HolyText text="Edit" />
													</button>
												)}
												<button
													type="button"
													onClick={() => togglePreview(item)}
													className={`flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-semibold cursor-pointer duration-150 ${isPreviewing ? "bg-(--accent) text-white" : "bg-[#8882] text-(--text-secondary) hover:text-(--text-primary)"}`}
												>
													<EyeIcon className="size-3.5" />
													<HolyText text={isPreviewing ? "Stop" : "Preview"} />
												</button>
												<button
													type="button"
													disabled={isInstalling || (isActive && !hasUpdate)}
													onClick={() => handleInstallOrApply(item)}
													className={`flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-bold duration-150 ${isActive && !hasUpdate ? "bg-[#8882] text-(--text-primary) cursor-default" : "bg-(--accent) text-white hover:brightness-110 cursor-pointer disabled:opacity-50"}`}
												>
													{!installed && <ArrowDownTrayIcon className="size-3.5" />}
													<HolyText text={isInstalling ? "Installing..." : hasUpdate ? "Update" : isActive ? "Active" : installed ? "Apply" : "Install"} />
												</button>
											</div>
										</div>
									</div>
								</div>
							);
						}

						// Extension item.
						const installedExt = localExtensions.find(e => e.storeId === item.id);
						const hasExtUpdate = Boolean(installedExt && installedExt.version !== item.version);
						const extAccent = item.payload?.accentColor || "#fb74fe";
						return (
							<div key={item.id} className="flex flex-col overflow-hidden rounded-xl bg-(--secondary) ring-1 ring-(--text-quaternary)/25">
								<div className="relative flex h-20 items-center justify-between px-3" style={{ background: `linear-gradient(135deg, ${extAccent}35 0%, ${extAccent}12 65%, var(--primary) 100%)` }}>
									<div className="flex items-center gap-2.5">
										<span className="flex size-10 items-center justify-center rounded-lg text-white shadow-sm" style={{ backgroundColor: extAccent }}>
											<PuzzlePieceIcon className="size-5" />
										</span>
										<span className="rounded-md bg-[#8882] px-1.5 py-0.5 text-[11px] font-mono text-(--text-secondary)">v{item.version}</span>
									</div>
									{item.featured && (
										<span className="flex items-center gap-0.5 rounded-full bg-amber-400/90 px-1.5 py-0.5 text-[10px] font-bold text-black">
											<StarIcon className="size-2.5" />
											<HolyText text="Featured" />
										</span>
									)}
								</div>
								<div className="flex flex-1 flex-col gap-2 p-3">
									<div className="flex items-start justify-between gap-2">
										<span className="truncate text-sm font-bold">{item.name}</span>
										<span className="flex shrink-0 items-center gap-1 rounded-full bg-[#8882] px-2 py-0.5 text-[10px] font-semibold text-(--text-secondary)">
											<PuzzlePieceIcon className="size-3" />
											<HolyText text="Extension" />
										</span>
									</div>
									{item.description && <p className="line-clamp-2 text-xs leading-relaxed text-(--text-secondary)">{item.description}</p>}
									<div className="mt-auto flex items-center justify-between gap-2 pt-1.5">
										<div className="flex items-center gap-2.5 text-xs text-(--text-tertiary)">
											<span className="flex items-center gap-1">
												<ArrowDownTrayIcon className="size-3.5" />
												{installs.toLocaleString()}
											</span>
											<span className="flex items-center gap-1">
												<HeartIcon className="size-3.5" />
												{item.likes.toLocaleString()}
											</span>
										</div>
										<div className="flex items-center gap-1.5">
											<button type="button" onClick={() => openStore(true, "extension")} className="rounded-lg bg-[#8882] px-2 py-1 text-xs font-semibold text-(--text-secondary) hover:text-(--text-primary) cursor-pointer duration-150">
												<HolyText text="Inspect" />
											</button>
											<button
												type="button"
												disabled={isInstalling || (Boolean(installedExt) && !hasExtUpdate)}
												onClick={() => void handleInstallExtension(item)}
												className={`flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-bold duration-150 ${installedExt && !hasExtUpdate ? "bg-[#8882] text-(--text-primary) cursor-default" : "bg-(--accent) text-white hover:brightness-110 cursor-pointer disabled:opacity-50"}`}
											>
												{!installedExt && <ArrowDownTrayIcon className="size-3.5" />}
												<HolyText text={isInstalling ? "Installing..." : hasExtUpdate ? "Update" : installedExt ? "Installed" : "Install"} />
											</button>
										</div>
									</div>
								</div>
							</div>
						);
					})}
				</div>
			)}
			{editDraft && (
				<ThemeCreator
					initial={editDraft}
					onClose={() => setEditDraft(null)}
					onSaved={saved => {
						if (saved.storeId) {
							setInstalledByStoreId(prev => ({ ...prev, [saved.storeId!]: saved }));
						}
					}}
					onStoreUpdated={updated => {
						setItemOverrides(prev => ({
							...prev,
							[updated.id]: {
								name: updated.name,
								description: updated.description,
								version: updated.version,
								brightness: updated.brightness,
								tags: updated.tags,
								payload: updated.payload,
							},
						}));
						void refreshInstalled();
					}}
				/>
			)}
		</section>
	);
};

export default Profile;

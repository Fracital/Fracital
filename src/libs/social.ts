/**
 * The Social page's API (src/server/social.ts): Community Feed (posts, likes, replies), Live Lounge chat,
 * People & Streaks directory, and live listening status.
 */
import { useMusicStore, usePlaybackStore } from "../store";
import type { Track } from "../types";
import { meFetch } from "./auth";

export const SOCIAL_POST_TAGS = ["update", "music", "game", "theme"] as const;
export type SocialPostTag = (typeof SOCIAL_POST_TAGS)[number];

export const SOCIAL_POST_TAG_LABELS: Record<SocialPostTag, string> = {
	update: "Update",
	music: "Music Drop",
	game: "Game Moment",
	theme: "Theme",
};

export interface SocialUser {
	id: string;
	name: string;
	image: string | null;
	username: string | null;
	/** Their active streak in days; 0 when they have none. */
	streak?: number;
}

export interface SocialSong {
	title: string;
	artist: string;
	album?: string;
	artwork?: string;
}

export interface SocialReaction {
	emoji: string;
	count: number;
	reacted: boolean;
}

export interface SocialMessage {
	id: number;
	body: string;
	song?: SocialSong | null;
	at: string;
	editedAt?: string | null;
	reactions?: SocialReaction[];
	user: SocialUser;
}

export interface SocialPost {
	id: number;
	tag: SocialPostTag;
	body: string;
	song: SocialSong | null;
	at: string;
	likes: number;
	liked: boolean;
	repliesCount: number;
	followed: boolean;
	mine: boolean;
	canDelete: boolean;
	user: SocialUser;
}

export interface SocialPostReply {
	id: number;
	postId: number;
	body: string;
	at: string;
	mine: boolean;
	canDelete: boolean;
	user: SocialUser;
}

export interface SocialPerson {
	user: SocialUser;
	bio: string;
	followers: number;
	followed: boolean;
	listening: SocialSong | null;
}

export type DmRetentionDays = 7 | 14 | 30;

export interface SocialDmThread {
	peer: SocialUser;
	lastBody: string;
	lastHasSong: boolean;
	lastAt: string;
	lastMine: boolean;
	unread: number;
}

export interface SocialDmMessage {
	id: number;
	senderId: string;
	recipientId: string;
	mine: boolean;
	body: string;
	song: SocialSong | null;
	at: string;
	editedAt?: string | null;
	expiresAt: string;
	readAt: string | null;
	reactions?: SocialReaction[];
}

export interface Listening {
	user: SocialUser;
	song: SocialSong;
	at: string;
}

/** null until asked: whether this account shares what it plays. */
let sharing: boolean | null = null;

export const social = {
	// Feed posts
	posts: (filter: "all" | "following" = "all", offset = 0) =>
		meFetch<{ posts?: SocialPost[]; more?: boolean }>(`/api/me/social/posts?filter=${filter}${offset ? `&offset=${offset}` : ""}`).then(r => ({
			posts: Array.isArray(r?.posts) ? r.posts : [],
			more: !!r?.more,
		})),
	createPost: (body: string, tag: SocialPostTag, song?: SocialSong | null) =>
		meFetch<{ post: SocialPost }>("/api/me/social/posts", { method: "POST", body: JSON.stringify({ body, tag, song: song ?? null }) }).then(r => r.post),
	deletePost: (id: number) => meFetch(`/api/me/social/posts/${id}`, { method: "DELETE" }),
	likePost: (id: number, liked: boolean) => meFetch<{ ok: true; likes: number; liked: boolean }>(`/api/me/social/posts/${id}/like`, { method: liked ? "POST" : "DELETE" }),
	replies: (postId: number) =>
		meFetch<{ replies?: SocialPostReply[] }>(`/api/me/social/posts/${postId}/replies`).then(r => (Array.isArray(r?.replies) ? r.replies : [])),
	reply: (postId: number, body: string) => meFetch<{ reply: SocialPostReply }>(`/api/me/social/posts/${postId}/replies`, { method: "POST", body: JSON.stringify({ body }) }).then(r => r.reply),
	deleteReply: (postId: number, replyId: number) => meFetch(`/api/me/social/posts/${postId}/replies/${replyId}`, { method: "DELETE" }),

	// People & Streaks
	people: (q = "") =>
		meFetch<{ people?: SocialPerson[] }>(`/api/me/social/people${q ? `?q=${encodeURIComponent(q)}` : ""}`).then(r => (Array.isArray(r?.people) ? r.people : [])),

	// Direct Messages (7d free, up to 30d Premium)
	dmThreads: () =>
		meFetch<{ threads?: SocialDmThread[]; retentionDays?: DmRetentionDays; maxRetentionDays?: number; premium?: boolean }>("/api/me/social/dms").then(r => ({
			threads: Array.isArray(r?.threads) ? r.threads : [],
			retentionDays: (r?.retentionDays ?? 7) as DmRetentionDays,
			maxRetentionDays: r?.maxRetentionDays ?? 7,
			premium: !!r?.premium,
		})),
	dmThread: (peerId: string, after?: number) =>
		meFetch<{ peer: SocialUser; messages?: SocialDmMessage[]; retentionDays?: number; myRetentionDays?: DmRetentionDays; maxRetentionDays?: number; premium?: boolean }>(
			`/api/me/social/dms/${encodeURIComponent(peerId)}${after ? `?after=${after}` : ""}`,
		).then(r => ({
			peer: r.peer,
			messages: Array.isArray(r?.messages) ? r.messages : [],
			retentionDays: r?.retentionDays ?? 7,
			myRetentionDays: (r?.myRetentionDays ?? 7) as DmRetentionDays,
			maxRetentionDays: r?.maxRetentionDays ?? 7,
			premium: !!r?.premium,
		})),
	sendDm: (peerId: string, body: string, song?: SocialSong | null) =>
		meFetch<{ message: SocialDmMessage; retentionDays: number }>(`/api/me/social/dms/${encodeURIComponent(peerId)}`, {
			method: "POST",
			body: JSON.stringify({ body, song: song ?? null }),
		}),
	editDm: (id: number, body: string) =>
		meFetch<{ message: SocialDmMessage }>(`/api/me/social/dms/${id}`, { method: "PATCH", body: JSON.stringify({ body }) }).then(r => r.message),
	reactDm: (id: number, emoji: string) =>
		meFetch<{ reactions: SocialReaction[] }>(`/api/me/social/dms/${id}/reactions`, { method: "POST", body: JSON.stringify({ emoji }) }).then(r => r.reactions),
	deleteDm: (id: number) => meFetch(`/api/me/social/dms/${id}`, { method: "DELETE" }),
	setDmRetention: (days: DmRetentionDays) =>
		meFetch<{ ok: true; retentionDays: DmRetentionDays; maxRetentionDays: number; premium: boolean }>("/api/me/social/dms/retention", {
			method: "PUT",
			body: JSON.stringify({ days }),
		}),

	// Live Lounge chat
	messages: (after?: number) =>
		meFetch<{ messages?: SocialMessage[] }>(`/api/me/social/messages${after ? `?after=${after}` : ""}`).then(r => (Array.isArray(r?.messages) ? r.messages : [])),
	send: (body: string, song?: SocialSong | null) =>
		meFetch<{ message: SocialMessage }>("/api/me/social/messages", { method: "POST", body: JSON.stringify({ body, song: song ?? null }) }).then(r => r.message),
	editMessage: (id: number, body: string) =>
		meFetch<{ message: SocialMessage }>(`/api/me/social/messages/${id}`, { method: "PATCH", body: JSON.stringify({ body }) }).then(r => r.message),
	reactMessage: (id: number, emoji: string) =>
		meFetch<{ reactions: SocialReaction[] }>(`/api/me/social/messages/${id}/reactions`, { method: "POST", body: JSON.stringify({ emoji }) }).then(r => r.reactions),
	remove: (id: number) => meFetch(`/api/me/social/messages/${id}`, { method: "DELETE" }),

	// Listening Now
	listening: () => meFetch<{ listening?: Listening[] }>("/api/me/social/listening").then(r => (Array.isArray(r?.listening) ? r.listening : [])),
	share: async () => (sharing = await meFetch<{ share: boolean }>("/api/me/social/share").then(r => !!r?.share)),
	setShare: async (share: boolean) => {
		await meFetch("/api/me/social/share", { method: "PUT", body: JSON.stringify({ share }) });
		sharing = share;
		lastKey = "";
		if (share) void sendStatus();
	},
};

const HEARTBEAT_MS = 60_000;
const SETTLE_MS = 1500;
let started = false;
/** The track last sent as playing; empty when the status is clear. */
let lastKey = "";
let timer: number | undefined;

export const artistsOfTrack = (t: Track) => (Array.isArray(t.artists) ? t.artists.join(", ") : t.artists) || "";

export const trackToSocialSong = (track: Track | null | undefined): SocialSong | null => {
	if (!track || !track.title || !artistsOfTrack(track)) return null;
	return {
		title: track.title,
		artist: artistsOfTrack(track),
		album: track.album || undefined,
		artwork: /^https:\/\//.test(track.cover) ? track.cover : undefined,
	};
};

async function sendStatus() {
	if (sharing === null) await social.share().catch(() => (sharing = false));
	if (!sharing) return;
	const track = useMusicStore.getState().currentTrack;
	const playing = !!track && usePlaybackStore.getState().isPlaying && !!track.title && !!artistsOfTrack(track);
	if (!playing && !lastKey) return;
	lastKey = playing ? track!.id : "";
	const song = playing ? trackToSocialSong(track) : null;
	await meFetch("/api/me/social/status", { method: "POST", body: JSON.stringify({ song }), keepalive: !song }).catch(() => null);
}

const schedule = () => {
	window.clearTimeout(timer);
	timer = window.setTimeout(() => void sendStatus(), SETTLE_MS);
};

export function startSocialStatus() {
	if (started) return;
	started = true;
	useMusicStore.subscribe((music, prev) => {
		if (music.currentTrack?.id !== prev.currentTrack?.id) schedule();
	});
	usePlaybackStore.subscribe((playback, prev) => {
		if (playback.isPlaying !== prev.isPlaying) schedule();
	});
	window.setInterval(() => {
		if (lastKey) void sendStatus();
	}, HEARTBEAT_MS);
	// Signing in or out: ask again.
	window.addEventListener("account-upd", () => {
		sharing = null;
		lastKey = "";
	});
	window.addEventListener("pagehide", () => {
		if (!lastKey || !sharing) return;
		lastKey = "";
		void meFetch("/api/me/social/status", { method: "POST", body: JSON.stringify({ song: null }), keepalive: true }).catch(() => null);
	});
}

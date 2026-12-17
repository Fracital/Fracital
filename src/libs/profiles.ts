/**
 * User profiles (src/server/profiles.ts): about:user?<username> and the card a name or avatar opens. Anyone can look;
 * owners pick what shows in their account settings.
 */
import { create } from "zustand";
import type { DiscordActivity } from "./auth";
import { meFetch } from "./auth";
import type { MusicComment } from "./comments";
import type { BannerCrop } from "./banner-limits";
import type { MusicTrack } from "./music-service";
import type { StoreItemPayload, StoreKind } from "./storeApi";

export const PROFILE_SECTIONS = ["comments", "artists", "stats", "playlists", "listening", "playing", "discord", "lastfm", "store"] as const;
export type ProfileSection = (typeof PROFILE_SECTIONS)[number];

export interface ProfileStoreItem {
	id: string;
	slug: string;
	kind: StoreKind;
	name: string;
	description: string;
	version: string;
	brightness: "dark" | "light" | null;
	tags: string[];
	payload: StoreItemPayload;
	featured: boolean;
	installs: number;
	likes: number;
	createdAt: string;
}

/** Enough to show someone before their profile loads (a comment's or message's author). */
export interface ProfileUser {
	id: string;
	name: string;
	image: string | null;
	username: string | null;
}

export interface ProfilePlaying {
	game: { id: string; title: string; type?: "flash" | "html5"; author?: string; thumbnail?: string };
	startedAt: string;
	at: string;
}

export interface ProfileRecentGame {
	key: string;
	title: string;
	plays: number;
	last: string;
}

export interface Profile {
	user: ProfileUser & { joinedAt: string };
	/** It's the viewer's own (they see every section, hidden ones too). */
	own: boolean;
	private: boolean;
	/** The owner's hidden sections (only sent to the owner). */
	hidden?: ProfileSection[];
	followers: number;
	following: number;
	followed: boolean;
	// The rest is missing on a private profile (unless it's the viewer's own).
	bio?: string;
	banner?: string | null;
	bannerColor?: string | null;
	/** A GIF banner's window (fractions of the image); null when the image is shown whole (stills are pre-cropped). */
	bannerCrop?: BannerCrop | null;
	interests?: ProfileInterest[];
	/** Their accounts elsewhere (https URLs). */
	links?: string[];
	/** Verified artist pages they're a member of. */
	artistPages?: { artistId: string; name: string }[];
	/** Their comments are shown (loaded separately, a page at a time). */
	comments?: boolean;
	stats?: { streak: number; best: number; comments: number; likesReceived: number; plays: number };
	artists?: { saved: { id: string; name: string; picture: string | null }[]; top: { name: string; plays: number }[] };
	playlists?: { id: string; name: string; count: number; artwork: string[] }[];
	/** null: not listening right now (or not sharing it). `plays`: their streams of this song in the last week. */
	listening?: { song: { title: string; artist: string; album?: string; artwork?: string }; at: string; plays: number } | null;
	/** Songs they've streamed in the last week, latest first, with how many times; empty unless they share their listening. */
	recentPlays?: { title: string; artist: string; plays: number; last: string }[];
	/** null: not playing a game right now. */
	playing?: ProfilePlaying | null;
	/** Games they've played in the last month, latest first, with play counts. */
	recentGames?: ProfileRecentGame[];
	/** null: nothing to show from Discord right now. */
	discord?: { status: "online" | "idle" | "dnd" | "offline"; activities: DiscordActivity[] } | null;
	/** Their Last.fm profile, when one is connected and shown (its link sits with their other links). */
	lastfm?: { username: string; url: string };
	/** Themes and extensions they've published to the Web Store. */
	store?: ProfileStoreItem[];
}

/** A chip under their name: a game they play or an artist they like (their own words). */
export interface ProfileInterest {
	kind: "game" | "music";
	name: string;
}

export type ProfileComment = MusicComment & { on: { kind: "song" | "album"; name: string; artist: string } };

export interface ProfileSettings {
	bio: string;
	banner: string | null;
	bannerColor: string | null;
	bannerCrop: BannerCrop | null;
	private: boolean;
	hidden: ProfileSection[];
	interests: ProfileInterest[];
	links: string[];
}

const handle = (h: string) => encodeURIComponent(h);

/** Normalizes any partial `/api/me/public-profile` response so missing arrays never crash ProfileSettings. */
export function normalizeProfileSettings(raw: Partial<ProfileSettings> | null | undefined): ProfileSettings {
	return {
		bio: typeof raw?.bio === "string" ? raw.bio : "",
		banner: typeof raw?.banner === "string" && raw.banner ? raw.banner : null,
		bannerColor: typeof raw?.bannerColor === "string" && raw.bannerColor ? raw.bannerColor : null,
		bannerCrop: raw?.bannerCrop && typeof raw.bannerCrop === "object" ? raw.bannerCrop : null,
		private: Boolean(raw?.private),
		hidden: Array.isArray(raw?.hidden) ? raw.hidden : [],
		interests: Array.isArray(raw?.interests) ? raw.interests : [],
		links: Array.isArray(raw?.links) ? raw.links : [],
	};
}

export const profiles = {
	get: (h: string) => meFetch<Profile>(`/api/profiles/${handle(h)}`),
	comments: (h: string, offset = 0) => meFetch<{ comments: ProfileComment[]; more: boolean }>(`/api/profiles/${handle(h)}/comments${offset ? `?offset=${offset}` : ""}`),
	playlist: (h: string, id: string) => meFetch<{ name: string; tracks: MusicTrack[] }>(`/api/profiles/${handle(h)}/playlists/${encodeURIComponent(id)}`),
	settings: () => meFetch<Partial<ProfileSettings>>("/api/me/public-profile").then(normalizeProfileSettings),
	save: (changes: Partial<Omit<ProfileSettings, "banner" | "bannerCrop">>) => meFetch<Partial<ProfileSettings>>("/api/me/public-profile", { method: "PUT", body: JSON.stringify(changes) }).then(normalizeProfileSettings),
	/** Prepared by the crop dialog: a still already rendered to the banner size, or a GIF as-is with its crop window. */
	uploadBanner: (file: Blob, crop?: BannerCrop) => meFetch<Partial<ProfileSettings>>("/api/me/public-profile/banner", { method: "POST", body: file, headers: { "Content-Type": file.type || "application/octet-stream", ...(crop ? { "X-Banner-Crop": JSON.stringify(crop) } : {}) } }).then(normalizeProfileSettings),
	removeBanner: () => meFetch<Partial<ProfileSettings>>("/api/me/public-profile/banner", { method: "DELETE" }).then(normalizeProfileSettings),
};

/** The URL of someone's profile page: by username when they have one (shareable), else by account id. */
export const profileUrl = (user: Pick<ProfileUser, "id" | "username">) => `about:user?${encodeURIComponent(user.username ?? user.id)}`;

/** The profile card that's open, and where (the name or avatar it opened from). One at a time, app-wide. */
interface ProfileCardState {
	open: { user: ProfileUser; anchor: { top: number; bottom: number; left: number; right: number } } | null;
	/** Extra actions the place it opened from offers (e.g. "show only their comments" in a comment list). */
	actions: { label: string; onClick: () => void }[];
}

export const useProfileCard = create<ProfileCardState>(() => ({ open: null, actions: [] }));

/** Opens someone's profile card next to the element that was clicked. */
export const openProfileCard = (user: ProfileUser, from: Element, actions: ProfileCardState["actions"] = []) => {
	const r = from.getBoundingClientRect();
	useProfileCard.setState({ open: { user, anchor: { top: r.top, bottom: r.bottom, left: r.left, right: r.right } }, actions });
};

export const closeProfileCard = () => useProfileCard.setState({ open: null, actions: [] });

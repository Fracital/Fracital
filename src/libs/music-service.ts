/**
 * Music service client.
 *
 * Talks to the Fracital music backend which uses iTunes for catalog metadata
 * and yt-dlp for full-length audio streaming. The backend handles all
 * YouTube resolution + stream extraction so the browser only sees clean
 * audio URLs.
 *
 * Configure the base URL via `configureMusicApi()` in init.ts.
 */

import { fileExists, type Track } from "../types";
import { cryptoFetch } from "./api-crypto-fetch";
import { rememberArtistNames, splitArtistCredit } from "./artistCredit";
import { IS_LOW_SPEC } from "./device";

// ============================================================
// Configuration
// ============================================================

const CONFIG_PATH = "/music_service.json";

export interface MusicApiConfig {
	/** Base URL of the music API, e.g. "https://api.yoursite.com/api/music" */
	baseUrl: string;
}

let _config: MusicApiConfig | null = null;

export function configureMusicApi(config: MusicApiConfig) {
	_config = config;
}

export function getMusicApiConfig(): MusicApiConfig | null {
	return _config;
}

function apiBase(): string {
	if (!_config?.baseUrl) throw new Error("Music API not configured. Call configureMusicApi() first.");
	return _config.baseUrl.replace(/\/+$/, "");
}

// ============================================================
// Types
// ============================================================

export interface MusicTrack {
	id: string;
	title: string;
	artist: string;
	artistId?: string;
	album?: string;
	albumId?: string;
	duration: number;
	artwork: string;
	streamUrl: string;
	previewUrl?: string;
	explicit?: boolean;
}

export interface MusicAlbum {
	id: string;
	title: string;
	artist: string;
	artistId?: string;
	artwork: string;
	releaseDate?: string;
	trackCount?: number;
	/** Release kind, derived from iTunes's " - Single" / " - EP" title suffixes. */
	type?: "album" | "single" | "ep";
	explicit?: boolean;
}

/** Album title without iTunes's " - Single" / " - EP" suffix. */
export function cleanAlbumTitle(title: string): string {
	return title.replace(/\s*-\s*(Single|EP)\s*$/i, "");
}

export interface MusicArtist {
	id: string;
	name: string;
	picture: string;
	/** Full-size image for the artist page hero banner. */
	banner?: string;
	/** Short Wikipedia bio shown on the artist page hero. */
	bio?: string;
	/** Deezer fan count. */
	fans?: number;
	/** Last.fm unique listeners (only when the server has a Last.fm key). */
	listeners?: number;
	/** Last.fm total scrobbles. */
	scrobbles?: number;
}

/** A related artist from Deezer's graph — has no catalog id, so it's opened by name. */
export interface SimilarArtist {
	name: string;
	picture: string;
	fans?: number;
	listeners?: number;
}

export interface TrackPlays {
	/** Total YouTube streams across the song's official uploads. */
	plays: number;
	source: "youtube";
	/** How many uploads were summed. */
	uploads: number;
	/** False when only fan uploads exist (then it's the single most-played one). */
	official: boolean;
}

export interface SearchResults {
	tracks: MusicTrack[];
	albums: MusicAlbum[];
	artists?: MusicArtist[];
}

export interface AlbumDetail {
	album: MusicAlbum;
	tracks: MusicTrack[];
}

export interface ArtistDetail {
	artist: MusicArtist;
	albums: MusicAlbum[];
	tracks: MusicTrack[];
	similar?: SimilarArtist[];
}

// ============================================================
// API client
// ============================================================

/** Resolve a relative path like /api/music/playback/... against the server origin. */
function resolveUrl(url: string): string {
	if (!url) return "";
	if (/^https?:\/\//i.test(url)) return url;
	// Extract origin from the configured base URL
	const base = apiBase();
	try {
		const origin = new URL(base).origin;
		return `${origin}${url}`;
	} catch {
		return url;
	}
}

function resolveTrackUrls(track: MusicTrack): MusicTrack {
	return { ...track, streamUrl: resolveUrl(track.streamUrl), previewUrl: track.previewUrl || "" };
}

async function apiFetch<T>(path: string, signal?: AbortSignal): Promise<T> {
	const res = await cryptoFetch(`${apiBase()}${path}`, { signal });
	if (!res.ok) {
		const text = await res.text().catch(() => "");
		throw new Error(`Music API error ${res.status}: ${text}`);
	}
	const data = await res.json();
	// Resolve relative stream URLs in track responses
	if (data.tracks && Array.isArray(data.tracks)) {
		data.tracks = data.tracks.map(resolveTrackUrls);
	}
	return data;
}

// --- Search ---

/**
 * iTunes lists a song's clean and explicit editions as separate tracks, and the clean one
 * can come first. Keep one per song (in the first one's position), preferring explicit.
 */
export function preferExplicit<T extends { title: string; artist: string; explicit?: boolean }>(tracks: T[]): T[] {
	const key = (t: T) =>
		`${t.title
			.toLowerCase()
			.replace(/\(clean( version)?\)/g, "")
			.replace(/[^\p{L}\p{N}]+/gu, "")}|${t.artist.toLowerCase()}`;
	const best = new Map<string, T>();
	for (const t of tracks) {
		const seen = best.get(key(t));
		if (!seen || (t.explicit && !seen.explicit)) best.set(key(t), t);
	}
	const used = new Set<string>();
	return tracks.flatMap(t => (used.has(key(t)) ? [] : (used.add(key(t)), [best.get(key(t))!])));
}

export async function searchTracks(query: string, limit = 24, signal?: AbortSignal): Promise<SearchResults> {
	const res = await apiFetch<SearchResults>(`/search?q=${encodeURIComponent(query)}&limit=${limit}`, signal);
	rememberArtistNames((res.artists ?? []).map(a => a.name));
	return { ...res, tracks: preferExplicit(res.tracks ?? []) };
}

/** The omnibox's typeahead: a few songs and their artists, no albums or pictures, so it answers quickly. */
export async function searchTracksBrief(query: string, limit = 6, signal?: AbortSignal): Promise<SearchResults> {
	const res = await apiFetch<SearchResults>(`/search?q=${encodeURIComponent(query)}&limit=${limit}&brief=1`, signal);
	return { ...res, tracks: preferExplicit(res.tracks ?? []) };
}

// --- Albums ---

export async function getAlbum(id: string): Promise<AlbumDetail> {
	return apiFetch(`/album/${encodeURIComponent(id)}`);
}

// --- Artists ---

export async function getArtist(id: string): Promise<ArtistDetail> {
	const res = await apiFetch<ArtistDetail>(`/artist/${encodeURIComponent(id)}`);
	rememberArtistNames([res.artist?.name, ...(res.similar ?? []).map(s => s.name)]);
	return { ...res, tracks: preferExplicit(res.tracks ?? []) };
}

const PLAYS_CACHE_MAX = IS_LOW_SPEC ? 500 : 1500;
const ARTIST_VIDEOS_CACHE_MAX = IS_LOW_SPEC ? 60 : 200;
const MUSIC_VIDEO_CACHE_MAX = IS_LOW_SPEC ? 100 : 300;

const capMap = <K, V>(map: Map<K, V>, max: number) => {
	while (map.size > max) {
		const oldest = map.keys().next().value;
		if (oldest === undefined) break;
		map.delete(oldest);
	}
};

const playsCache = new Map<string, Promise<TrackPlays | null>>();
/** Settled results, readable synchronously so re-mounted rows don't flash a placeholder. */
const playsResolved = new Map<string, TrackPlays | null>();

const playsKey = (title: string, artist: string) => `${artist}|${title}`.toLowerCase();

// Known counts persist across reloads, so lists show them instantly and refresh quietly.
const PLAYS_STORE = "fr-plays-v1";
const PLAYS_FRESH_MS = 6 * 60 * 60_000;
const PLAYS_KEEP_MS = 7 * 24 * 60 * 60_000;
const PLAYS_MAX = 3000;
const playsStored: Record<string, [plays: number, uploads: number, official: 0 | 1, at: number]> = (() => {
	try {
		const raw = JSON.parse(localStorage.getItem(PLAYS_STORE) || "{}") as typeof playsStored;
		const cutoff = Date.now() - PLAYS_KEEP_MS;
		for (const [key, [plays, uploads, official, at]] of Object.entries(raw)) {
			if (at < cutoff) delete raw[key];
			else playsResolved.set(key, { plays, uploads, official: !!official, source: "youtube" });
		}
		return raw;
	} catch {
		return {};
	}
})();
let playsSaveTimer: ReturnType<typeof setTimeout> | undefined;
function storePlays(key: string, value: TrackPlays | null) {
	if (!value) return;
	playsStored[key] = [value.plays, value.uploads, value.official ? 1 : 0, Date.now()];
	clearTimeout(playsSaveTimer);
	playsSaveTimer = setTimeout(() => {
		const entries = Object.entries(playsStored);
		if (entries.length > PLAYS_MAX) for (const [k] of entries.sort((a, b) => a[1][3] - b[1][3]).slice(0, entries.length - PLAYS_MAX)) delete playsStored[k];
		try {
			localStorage.setItem(PLAYS_STORE, JSON.stringify(playsStored));
		} catch {
			// Storage full: counts just won't persist.
		}
	}, 1000);
}

/** The cached play count if already loaded: TrackPlays, null (unknown), or undefined (not loaded yet). */
export function peekTrackPlays(title: string, artist: string): TrackPlays | null | undefined {
	return playsResolved.get(playsKey(title, artist));
}

/** A song's total YouTube streams across its official uploads; null when unknown. */
export function getTrackPlays(title: string, artist: string): Promise<TrackPlays | null> {
	const key = playsKey(title, artist);
	let pending = playsCache.get(key);
	const stored = playsStored[key];
	if (!pending && stored && Date.now() - stored[3] < PLAYS_FRESH_MS) {
		pending = Promise.resolve(playsResolved.get(key) ?? null);
		playsCache.set(key, pending);
		capMap(playsCache, PLAYS_CACHE_MAX);
	}
	if (!pending) {
		// v=3 skips browser-cached responses from when plays were Last.fm scrobbles.
		pending = apiFetch<{ plays: number | null; uploads: number | null; official: boolean | null; source: TrackPlays["source"] | null }>(`/plays?title=${encodeURIComponent(title)}&artist=${encodeURIComponent(artist)}&v=3`)
			.then(r => {
				const value = r.plays && r.source ? { plays: r.plays, source: r.source, uploads: r.uploads ?? 1, official: r.official ?? true } : (playsResolved.get(key) ?? null);
				playsResolved.set(key, value);
				capMap(playsResolved, PLAYS_CACHE_MAX);
				storePlays(key, value);
				return value;
			})
			.catch(() => {
				playsCache.delete(key);
				return playsResolved.get(key) ?? null;
			});
		playsCache.set(key, pending);
		capMap(playsCache, PLAYS_CACHE_MAX);
	}
	return pending;
}

// --- Artist page extras (social links + gallery photos) ---

export type ArtistLinkKind = "instagram" | "spotify" | "youtube" | "tidal" | "apple" | "soundcloud" | "x" | "tiktok" | "facebook" | "bandcamp" | "deezer" | "website";

export interface ArtistExtras {
	links: { kind: ArtistLinkKind; url: string }[];
	images: string[];
}

export function getArtistExtras(name: string): Promise<ArtistExtras> {
	return apiFetch<ArtistExtras>(`/artist-extras?name=${encodeURIComponent(name)}`).catch(() => ({ links: [], images: [] }));
}

export interface ArtistMusicVideo {
	videoId: string;
	title: string;
	rawTitle: string;
	channel: string;
	thumbnail: string;
	seconds: number | null;
	views: number | null;
	ago: string | null;
}

const artistVideosCache = new Map<string, Promise<ArtistMusicVideo[]>>();

/** Official music videos for an artist profile, cached per artist in this session. */
export function getArtistMusicVideos(name: string, limit = 16): Promise<ArtistMusicVideo[]> {
	const key = `${name.toLowerCase().trim()}|${limit}`;
	let found = artistVideosCache.get(key);
	if (!found) {
		found = apiFetch<{ videos?: ArtistMusicVideo[] }>(`/artist-videos?name=${encodeURIComponent(name)}&limit=${limit}`)
			.then(r => {
				const list = r.videos ?? [];
				if (!list.length) artistVideosCache.delete(key);
				return list;
			})
			.catch(() => {
				artistVideosCache.delete(key);
				return [];
			});
		if (artistVideosCache.size >= ARTIST_VIDEOS_CACHE_MAX) {
			const oldest = artistVideosCache.keys().next().value;
			if (oldest !== undefined) artistVideosCache.delete(oldest);
		}
		artistVideosCache.set(key, found);
	}
	return found;
}

// --- Your Library (Fracital Account + Last.fm; same-origin /api/me) ---

export type LibraryTrack = MusicTrack & { userPlays?: number; lovedAt?: number; playedAt?: number; nowPlaying?: boolean };
export interface LibraryArtist {
	name: string;
	picture: string;
	fans?: number;
	userPlays?: number;
	because?: string;
}
export interface LibraryAlbum {
	title: string;
	artist: string;
	artwork: string;
	userPlays?: number;
}
export type LastfmPeriod = "7day" | "1month" | "3month" | "6month" | "12month" | "overall";

async function meJson<T>(path: string, init: RequestInit = {}): Promise<T> {
	const res = await cryptoFetch(path, { ...init, credentials: "include", headers: init.body ? { "Content-Type": "application/json" } : undefined });
	const data = await res.json().catch(() => ({}));
	if (!res.ok) throw Object.assign(new Error((data as { error?: string }).error || `Request failed (${res.status})`), { status: res.status, data });
	return data as T;
}

const resolveLibrary = <T extends { tracks?: MusicTrack[] }>(data: T): T => ({ ...data, tracks: data.tracks?.map(resolveTrackUrls) });

export const library = {
	loved: () => meJson<{ total: number; tracks: LibraryTrack[] }>("/api/me/library/loved?limit=50").then(resolveLibrary),
	recent: () => meJson<{ tracks: LibraryTrack[] }>("/api/me/library/recent?limit=30").then(resolveLibrary),
	topTracks: (period: LastfmPeriod) => meJson<{ tracks: LibraryTrack[] }>(`/api/me/library/top-tracks?period=${period}&limit=30`).then(resolveLibrary),
	topArtists: (period: LastfmPeriod) => meJson<{ artists: LibraryArtist[] }>(`/api/me/library/top-artists?period=${period}&limit=30`),
	topAlbums: (period: LastfmPeriod) => meJson<{ albums: LibraryAlbum[] }>(`/api/me/library/top-albums?period=${period}&limit=30`),
	recommendations: () => meJson<{ artists: LibraryArtist[]; tracks: LibraryTrack[] }>("/api/me/recommendations").then(resolveLibrary),
	savedArtists: () => meJson<{ artists: { id: string; name: string; picture: string }[] }>("/api/me/artists"),
	saveArtist: (id: string, name: string, picture: string, saved: boolean) => meJson<{ saved: boolean }>(`/api/me/artists/${encodeURIComponent(id)}`, saved ? { method: "PUT", body: JSON.stringify({ name, picture }) } : { method: "DELETE" }),
	saved: () => meJson<{ tracks: MusicTrack[]; albums: MusicAlbum[] }>("/api/me/saved").then(r => ({ ...r, tracks: r.tracks.map(resolveTrackUrls) })),
	saveItem: (kind: "track" | "album", item: MusicTrack | MusicAlbum, saved: boolean) => meJson<{ saved: boolean }>(`/api/me/saved/${kind}/${encodeURIComponent(item.id)}`, saved ? { method: "PUT", body: JSON.stringify({ data: item }) } : { method: "DELETE" }),
	/** The user's own plays + loved state per song, keyed by the caller's keys. */
	trackStats: (tracks: { key: string; title: string; artist: string }[]) => meJson<Record<string, { userPlays: number; loved: boolean }>>("/api/me/stats/tracks", { method: "POST", body: JSON.stringify({ tracks }) }),
	artistStats: (name: string) => meJson<{ userPlays: number | null }>(`/api/me/stats/artist?name=${encodeURIComponent(name)}`),
	love: (title: string, artist: string, loved: boolean) => meJson<{ loved: boolean }>("/api/me/love", { method: "POST", body: JSON.stringify({ title, artist, loved }) }),
	playlists: () => meJson<{ playlists: PlaylistSummary[] }>("/api/me/playlists"),
	playlist: (id: string) => meJson<{ id: string; name: string; tracks: MusicTrack[] }>(`/api/me/playlists/${encodeURIComponent(id)}`).then(r => ({ ...r, tracks: r.tracks.map(resolveTrackUrls) })),
	createPlaylist: (name: string) => meJson<{ playlist: PlaylistSummary }>("/api/me/playlists", { method: "POST", body: JSON.stringify({ name }) }),
	renamePlaylist: (id: string, name: string) => meJson(`/api/me/playlists/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ name }) }),
	deletePlaylist: (id: string) => meJson(`/api/me/playlists/${encodeURIComponent(id)}`, { method: "DELETE" }),
	addToPlaylist: (id: string, track: MusicTrack) => meJson<{ added: boolean }>(`/api/me/playlists/${encodeURIComponent(id)}/tracks`, { method: "PUT", body: JSON.stringify({ data: track }) }),
	removeFromPlaylist: (id: string, trackId: string) => meJson(`/api/me/playlists/${encodeURIComponent(id)}/tracks/${encodeURIComponent(trackId)}`, { method: "DELETE" }),
	feedback: () => meJson<{ liked: MusicTrack[]; disliked: string[] }>("/api/me/feedback").then(r => ({ ...r, liked: r.liked.map(resolveTrackUrls) })),
	/** 1 likes, -1 dislikes, 0 clears. */
	setFeedback: (key: string, score: 1 | -1 | 0, track: MusicTrack) => meJson("/api/me/feedback", { method: "PUT", body: JSON.stringify({ key, score, data: track }) }),
};

export interface PlaylistSummary {
	id: string;
	name: string;
	count: number;
	/** Up to four covers for the playlist's mosaic. */
	artwork: string[];
}

/** Compact count like Spotify's: 271M, 2.75M, 84.8K. */
export function formatCount(n: number): string {
	return new Intl.NumberFormat("en", { notation: "compact", maximumSignificantDigits: 3 }).format(n);
}

// --- Now Playing details ---

export interface SongCredits {
	sections: { title: string; credits: { name: string; roles: string[] }[] }[];
	url: string | null;
}

const songParams = (title: string, artist: string) => `title=${encodeURIComponent(title)}&artist=${encodeURIComponent(artist)}`;

/** Release date of the song's album or single. */
export interface SongInfo {
	releaseDate: string | null;
	bio: { summary: string; full: string; url: string | null } | null;
	sourceUrl: string | null;
	listeners: number | null;
	playcount: number | null;
}

export function getSongInfo(title: string, artist: string, albumId?: string): Promise<SongInfo> {
	return apiFetch(`/song-info?${songParams(title, artist)}${albumId ? `&albumId=${encodeURIComponent(albumId)}` : ""}`);
}

export interface AlbumInfo {
	releaseDate: string | null;
	genre: string | null;
	copyright: string | null;
	label: string | null;
	bio: { summary: string; full: string; url: string | null } | null;
	listeners: number | null;
	playcount: number | null;
	tags: string[];
	credits: SongCredits["sections"];
	creditsUrl: string | null;
}

/** Release details, bio and credits for an album, EP or single. */
export function getAlbumInfo(album: MusicAlbum): Promise<AlbumInfo> {
	return apiFetch(`/album-info?${songParams(album.title, album.artist)}&id=${encodeURIComponent(album.id)}${album.trackCount ? `&tracks=${album.trackCount}` : ""}`);
}

export interface MusicVideoMatch {
	videoId: string | null;
	/** The video's length, which tells whether it plays in step with the song. */
	seconds: number | null;
}

const musicVideoCache = new Map<string, Promise<MusicVideoMatch>>();

/** The song's official music video on YouTube (Now Playing's Video mode); `videoId` is null when it has none. */
export function getMusicVideo(title: string, artist: string): Promise<MusicVideoMatch> {
	const key = `${artist}|${title}`.toLowerCase();
	let found = musicVideoCache.get(key);
	if (!found) {
		found = apiFetch<MusicVideoMatch>(`/music-video?${songParams(title, artist)}`).catch(() => {
			musicVideoCache.delete(key);
			return { videoId: null, seconds: null };
		});
		if (musicVideoCache.size >= MUSIC_VIDEO_CACHE_MAX) {
			const oldest = musicVideoCache.keys().next().value;
			if (oldest !== undefined) musicVideoCache.delete(oldest);
		}
		musicVideoCache.set(key, found);
	}
	return found;
}

/** Writers, producers, engineers and musicians (MusicBrainz). */
export function getSongCredits(title: string, artist: string): Promise<SongCredits> {
	return apiFetch(`/song-credits?${songParams(title, artist)}`);
}

export async function getArtistTop(id: string, limit = 20): Promise<{ tracks: MusicTrack[] }> {
	const res = await apiFetch<{ tracks: MusicTrack[] }>(`/artist/${encodeURIComponent(id)}/top?limit=${limit}`);
	return { ...res, tracks: preferExplicit(res.tracks ?? []) };
}

// --- Charts ---

export async function getCharts(limit = 25): Promise<{ tracks: MusicTrack[]; albums: MusicAlbum[] }> {
	const res = await apiFetch<{ tracks: MusicTrack[]; albums: MusicAlbum[] }>(`/charts?limit=${limit}`);
	return { ...res, tracks: preferExplicit(res.tracks ?? []) };
}

// --- Radio ---

export interface RadioOptions {
	/** Seed artist name. */
	artist: string;
	/** Optional seed track title — the station leads with it. */
	title?: string;
	/** 0..100: 0 = only the seed artist, 100 = mostly related artists. */
	variety?: number;
	limit?: number;
}

export async function getRadio({ artist, title, variety = 40, limit = 25 }: RadioOptions): Promise<{ seed: { artist: string; banner: string }; tracks: MusicTrack[] }> {
	const params = new URLSearchParams({ artist, variety: String(variety), limit: String(limit) });
	if (title) params.set("title", title);
	return apiFetch(`/radio?${params}`);
}

// --- Stream URL ---

/**
 * Get a playable stream URL for a track.
 * The server resolves the YouTube audio URL and proxies it. The 30s store
 * preview is never used: a song that can't resolve is reported as unplayable.
 */
export function getStreamUrl(track: MusicTrack): string {
	return track.streamUrl || "";
}

/**
 * Warm the server cache for a track's stream URL (call for the next track
 * in queue so playback starts instantly).
 */
export function warmStream(track: MusicTrack | undefined): void {
	if (!track?.streamUrl || !track.streamUrl.includes("/playback/")) return;
	fetch(`${track.streamUrl}${track.streamUrl.includes("?") ? "&" : "?"}warm=1`, {
		cache: "no-store",
		mode: "no-cors",
	}).catch(() => {});
}

/** Warm the server cache for a music video's audio stream URL by YouTube videoId. */
export function warmVideoStream(videoId: string | undefined): void {
	if (!videoId || !_config?.baseUrl) return;
	const base = _config.baseUrl.replace(/\/+$/, "");
	fetch(`${base}/playback/${encodeURIComponent(videoId)}?warm=1`, {
		cache: "no-store",
		mode: "no-cors",
	}).catch(() => {});
}

// ============================================================
// Helpers
// ============================================================

export function formatDuration(seconds: number): string {
	if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
	const m = Math.floor(seconds / 60);
	const s = Math.floor(seconds % 60);
	return `${m}:${s.toString().padStart(2, "0")}`;
}

export { splitArtistCredit };

export function trackToFracital(track: MusicTrack): Track {
	const artists = splitArtistCredit(track.artist);
	return {
		source: "digital-library",
		artistId: track.artistId,
		albumId: track.albumId,
		libraryId: track.id,
		id: `ms-${track.id}`,
		title: track.title,
		// An array lets the player render collab credits individually.
		artists: artists.length > 1 ? artists : track.artist,
		album: track.album || "",
		genre: "",
		year: "",
		cover: track.artwork,
		explicit: track.explicit || false,
		src: getStreamUrl(track),
	};
}

/** Converts an artist music video into a playable queue Track backed by its YouTube audio + videoId. */
export function musicVideoToFracital(video: ArtistMusicVideo, artist: { id?: string; name: string }): Track {
	const base = _config?.baseUrl.replace(/\/+$/, "") || "";
	const artists = splitArtistCredit(artist.name);
	return {
		source: "digital-library",
		artistId: artist.id,
		libraryId: `yt-${video.videoId}`,
		id: `yt-${video.videoId}-${Math.random().toString(36).slice(2, 8)}`,
		title: video.title,
		artists: artists.length > 1 ? artists : artist.name,
		album: "",
		genre: "",
		year: "",
		cover: video.thumbnail,
		explicit: false,
		src: base ? `${base}/playback/${encodeURIComponent(video.videoId)}` : "",
		videoId: video.videoId,
		videoSeconds: video.seconds,
	};
}

export function artworkHighRes(url: string): string {
	if (!url) return "";
	// iTunes artwork: swap size to 600x600
	return url.replace(/\d+x\d+bb/, "600x600bb");
}

// ============================================================
// Persistence (saved config)
// ============================================================

export async function saveConfig(config: MusicApiConfig): Promise<void> {
	await window.fr.fs.promises.writeFile(CONFIG_PATH, JSON.stringify(config), "utf8");
}

export async function loadSavedConfig(): Promise<MusicApiConfig | null> {
	if (!(await fileExists(CONFIG_PATH))) return null;
	try {
		return JSON.parse(await window.fr.fs.promises.readFile(CONFIG_PATH, "utf8"));
	} catch {
		return null;
	}
}

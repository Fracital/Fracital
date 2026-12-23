import { parseBlob } from "music-metadata";
import { useEffect, useState } from "react";
import { usePlaybackStore } from "../store";
import { MusicPath, type Track } from "../types";
import { LYRIC_FORMATS, lyricFormatOf, parseLrc, parseLyrics, toLrc, type LyricFormat, type LyricLine, type LyricWord, type ParsedLyrics } from "./lrc";
import { artistSimilarity, artistsMatch, titleSimilarity, titlesMatch } from "./lyricMatch";

export type LyricsSource = "file" | "embedded" | "lyricsplus" | "lrclib";

export interface Lyrics extends ParsedLyrics {
	source: LyricsSource;
}

export const LYRICS_PROVIDER_NAMES: Partial<Record<LyricsSource, string>> = {
	lyricsplus: "LyricsPlus",
	lrclib: "LRCLIB",
};

export const LYRICS_SOURCE_LABELS: Record<LyricsSource, string> = {
	file: "Lyrics from music folder",
	embedded: "Lyrics from file tags",
	lyricsplus: "Lyrics from LyricsPlus",
	lrclib: "Lyrics from LRCLIB",
};

interface LrclibResult {
	trackName?: string;
	artistName?: string;
	albumName?: string;
	duration?: number;
	instrumental?: boolean;
	plainLyrics?: string | null;
	syncedLyrics?: string | null;
}

interface LyricsPlusSyllable {
	time?: number;
	duration?: number;
	text?: string;
	isBackground?: boolean;
}

interface LyricsPlusLine {
	time?: number;
	duration?: number;
	text?: string;
	syllabus?: LyricsPlusSyllable[];
	element?: {
		key?: string;
		singer?: string;
		songPartIndex?: number;
		isBackground?: boolean;
	};
}

interface LyricsPlusResponse {
	type?: string;
	metadata?: {
		source?: string;
		title?: string;
		artist?: string;
		album?: string;
	};
	lyrics?: LyricsPlusLine[];
}

// Synced formats are checked before plain text.
const LYRIC_FILES = LYRIC_FORMATS.map(format => ({ name: `lyrics.${format}`, format }));
export const LYRICS_ACCEPT = LYRIC_FORMATS.map(format => `.${format}`).join(",");
export const LYRICS_CHANGED_EVENT = "fracital:lyrics-changed";
const UNKNOWN_ARTIST = /^unknown( artist)?$/i;
// ID3 SYLT timestamps in milliseconds.
const TIMESTAMP_MS = 2;

interface CachedLyrics {
	lyrics: Lyrics | null;
	expiresAt: number;
}

const MISS_TTL_MS = 10 * 60_000;
const ERROR_TTL_MS = 30_000;

const pendingCache = new Map<string, Promise<Lyrics | null>>();
const resolvedCache = new Map<string, CachedLyrics>();

const setResolved = (key: string, entry: CachedLyrics) => {
	if (resolvedCache.size >= 150 && !resolvedCache.has(key)) {
		const oldest = resolvedCache.keys().next().value;
		if (oldest !== undefined) resolvedCache.delete(oldest);
	}
	resolvedCache.set(key, entry);
};

const artistOf = (track: Track) => {
	const artists = Array.isArray(track.artists) ? track.artists.join(", ") : track.artists;
	return artists && !UNKNOWN_ARTIST.test(artists.trim()) ? artists.trim() : "";
};

export const lyricsTrackKey = (track: Track) => track.folderName || track.src || `${track.title}|${artistOf(track)}`;

/** Streamed tracks carry their official catalog length in `?dur=<seconds>`, available before audio loads. */
export const hintDurationOf = (track: Track): number | undefined => {
	if (typeof track.videoSeconds === "number" && Number.isFinite(track.videoSeconds) && track.videoSeconds > 0) {
		return track.videoSeconds;
	}
	if (!track.src) return undefined;
	const q = track.src.indexOf("?");
	if (q < 0) return undefined;
	const dur = Number(new URLSearchParams(track.src.slice(q + 1)).get("dur"));
	return Number.isFinite(dur) && dur > 0 ? dur : undefined;
};

/** Synchronously checks whether lyrics (or a confirmed miss) are already cached for `track`. */
export const getCachedLyrics = (track: Track): { hit: true; lyrics: Lyrics | null } | { hit: false } => {
	const key = lyricsTrackKey(track);
	const entry = resolvedCache.get(key);
	if (!entry) return { hit: false };
	if (Date.now() > entry.expiresAt) {
		resolvedCache.delete(key);
		return { hit: false };
	}
	return { hit: true, lyrics: entry.lyrics };
};

const hasLines = (lyrics: ParsedLyrics | null): lyrics is ParsedLyrics => !!lyrics && lyrics.lines.some(line => line.text);

const fromFolder = async (track: Track): Promise<Lyrics | null> => {
	if (!track.folderName) return null;
	for (const { name, format } of LYRIC_FILES) {
		try {
			const raw = await window.fr.fs.promises.readFile(`${MusicPath}/${track.folderName}/${name}`, "utf8");
			const parsed = parseLyrics(String(raw), format);
			if (hasLines(parsed)) return { ...parsed, source: "file" };
		} catch {
			// File doesn't exist; try the next source.
		}
	}
	return null;
};

/** Reads lyrics embedded in the audio file's tags, plus the file's duration for matching online results. */
const fromEmbeddedTags = async (track: Track): Promise<{ lyrics: Lyrics | null; duration?: number }> => {
	if (!track.src) return { lyrics: null };
	// Streamed tracks (Digital Library / remote URLs) have no embedded lyrics worth the
	// full-file download it would take to check; go straight to the online providers.
	if (track.src.includes("/api/music/playback/") || /^https?:\/\//i.test(track.src)) return { lyrics: null };
	try {
		const blob = await (await fetch(track.src)).blob();
		const { common, format } = await parseBlob(blob, { skipCovers: true });
		const duration = format.duration;
		for (const tag of common.lyrics ?? []) {
			const timed = tag.syncText?.filter(line => typeof line.timestamp === "number");
			if (timed?.length && tag.timeStampFormat === TIMESTAMP_MS) {
				return {
					duration,
					lyrics: {
						synced: true,
						source: "embedded",
						lines: timed.map(line => ({ time: (line.timestamp as number) / 1000, text: line.text.trim() })).sort((a, b) => a.time - b.time),
					},
				};
			}
			const text = tag.text ?? tag.syncText?.map(line => line.text).join("\n");
			const parsed = text ? parseLrc(text) : null;
			if (hasLines(parsed)) return { duration, lyrics: { ...parsed, source: "embedded" } };
		}
		return { lyrics: null, duration };
	} catch (error) {
		console.warn("Failed to read embedded lyrics:", error);
		return { lyrics: null };
	}
};

// Providers sometimes return a different cut of the song; skip matches whose length is off by more than this.
const MAX_DURATION_DIFF = 15;

const durationOff = (duration: number | undefined, candidate: number | undefined) => (duration && candidate ? Math.abs(candidate - duration) : 0);

export interface SongQuery {
	title: string;
	/** Comma-separated artists, or empty when unknown. */
	artist: string;
	/** Album name, used for exact signature matching. */
	album?: string;
	/** Seconds, used to pick the right version of a song. */
	duration?: number;
}

const lrclibResultToLyrics = (result: LrclibResult, useSynced: boolean): Lyrics | null => {
	const parsed = parseLrc((useSynced ? result.syncedLyrics : result.plainLyrics) || "");
	return hasLines(parsed) ? { ...parsed, source: "lrclib" } : null;
};

/**
 * LRCLIB's exact-signature endpoint: matches the precise recording by
 * title + artist + album + duration (±2s server-side). No fuzziness at all.
 */
const lrclibGet = async ({ title, artist, album, duration }: SongQuery): Promise<Lyrics | null> => {
	if (!artist || !album || !duration) return null;
	const params = new URLSearchParams({ track_name: title, artist_name: artist, album_name: album, duration: String(Math.round(duration)) });
	const response = await fetch(`https://lrclib.net/api/get?${params}`, { signal: AbortSignal.timeout(8000) });
	if (!response.ok) return null; // 404 = no exact record
	const result = (await response.json()) as LrclibResult;
	if (result.instrumental) return null;
	return lrclibResultToLyrics(result, !!result.syncedLyrics) ?? lrclibResultToLyrics(result, false);
};

/** LRCLIB's fuzzy search, with every candidate verified and ranked before use. */
const lrclibSearch = async ({ title, artist, album, duration }: SongQuery): Promise<Lyrics | null> => {
	const params = new URLSearchParams({ track_name: title });
	if (artist) params.set("artist_name", artist);
	if (album) params.set("album_name", album);

	const response = await fetch(`https://lrclib.net/api/search?${params}`, { signal: AbortSignal.timeout(8000) });
	if (!response.ok) throw new Error(`LRCLIB returned ${response.status}`);
	let raw = (await response.json()) as LrclibResult[];
	// The album filter can be too narrow (deluxe editions, singles); retry without it.
	if ((!Array.isArray(raw) || raw.length === 0) && album) {
		params.delete("album_name");
		const retry = await fetch(`https://lrclib.net/api/search?${params}`, { signal: AbortSignal.timeout(8000) });
		if (retry.ok) raw = (await retry.json()) as LrclibResult[];
	}
	if (!Array.isArray(raw) || raw.length === 0) return null;

	// The search is fuzzy — gate every candidate on real title/artist similarity.
	const results = raw.filter(r => !r.instrumental && titlesMatch(title, r.trackName ?? "") && artistsMatch(artist, r.artistName ? [r.artistName] : []));
	if (results.length === 0) return null;

	// Synced lyrics from a different-length cut would drift, so only use them when the length matches; plain lyrics are fine either way.
	const syncedFits = (r: LrclibResult) => !!r.syncedLyrics && durationOff(duration, r.duration) <= MAX_DURATION_DIFF;
	// Rank by similarity: title and artist dominate, then album agreement,
	// then how close the duration is; synced availability breaks ties up front.
	const score = (r: LrclibResult) => {
		let s = titleSimilarity(title, r.trackName ?? "") * 4 + artistSimilarity(artist, r.artistName ? [r.artistName] : []) * 3;
		if (album && r.albumName) s += titleSimilarity(album, r.albumName);
		if (duration && r.duration) s += Math.max(0, 1 - durationOff(duration, r.duration) / MAX_DURATION_DIFF);
		if (syncedFits(r)) s += 2;
		return s;
	};
	const best = results.filter(r => syncedFits(r) || r.plainLyrics).sort((a, b) => score(b) - score(a))[0];
	if (!best) return null;
	return lrclibResultToLyrics(best, syncedFits(best));
};

const fromLrclib = async (query: SongQuery): Promise<{ lyrics: Lyrics | null; failed?: boolean }> => {
	try {
		// LRCLIB sends CORS headers, so fetch it directly — the proxy transport is far slower.
		// The exact-signature lookup comes first; fuzzy search is the fallback.
		return { lyrics: (await lrclibGet(query)) ?? (await lrclibSearch(query)) };
	} catch (error) {
		console.warn("Failed to fetch lyrics from LRCLIB:", error);
		return { lyrics: null, failed: true };
	}
};

const LYRICSPLUS_API = "https://lyricsplus.binimum.org/v2/lyrics/get";

const parseLyricsPlus = (payload: LyricsPlusResponse | null | undefined, query: SongQuery): Lyrics | null => {
	if (!payload || !Array.isArray(payload.lyrics) || payload.lyrics.length === 0) return null;
	if (payload.metadata?.title && !titlesMatch(query.title, payload.metadata.title)) return null;
	if (query.artist && payload.metadata?.artist && !artistsMatch(query.artist, [payload.metadata.artist])) return null;

	const isWordType = payload.type === "Word";
	const lines: LyricLine[] = [];
	let prevPart: number | undefined;
	let hasWords = false;

	for (const entry of payload.lyrics) {
		if (typeof entry.time !== "number" || !Number.isFinite(entry.time)) continue;
		const time = Math.max(0, entry.time / 1000);
		const end = typeof entry.duration === "number" && entry.duration > 0 ? (entry.time + entry.duration) / 1000 : undefined;
		const text = typeof entry.text === "string" ? entry.text.replace(/\s+/g, " ").trim() : "";
		if (!text) continue;

		const partIndex = entry.element?.songPartIndex;
		const breakBefore = prevPart !== undefined && partIndex !== undefined && partIndex !== prevPart;
		if (partIndex !== undefined) prevPart = partIndex;

		let words: LyricWord[] | undefined;
		if (isWordType && Array.isArray(entry.syllabus) && entry.syllabus.length > 0) {
			const parsedWords: LyricWord[] = [];
			for (const s of entry.syllabus) {
				if (typeof s.time !== "number" || !Number.isFinite(s.time) || typeof s.text !== "string" || !s.text) continue;
				const wordTime = Math.max(0, s.time / 1000);
				const wordEnd = typeof s.duration === "number" && s.duration > 0 ? (s.time + s.duration) / 1000 : undefined;
				const word: LyricWord = { time: wordTime, text: s.text };
				if (wordEnd !== undefined) word.end = wordEnd;
				if (s.isBackground || entry.element?.isBackground) word.background = true;
				parsedWords.push(word);
			}
			if (parsedWords.length > 0) {
				words = parsedWords;
				hasWords = true;
			}
		}

		const line: LyricLine = { time, text };
		if (end !== undefined) line.end = end;
		if (breakBefore) line.breakBefore = true;
		if (words) line.words = words;
		lines.push(line);
	}

	if (lines.length === 0) return null;
	if (lines[0].breakBefore) delete lines[0].breakBefore;
	return hasWords ? { synced: true, wordSynced: true, lines, source: "lyricsplus" } : { synced: true, lines, source: "lyricsplus" };
};

const fromLyricsPlus = async (query: SongQuery): Promise<{ lyrics: Lyrics | null; failed?: boolean }> => {
	try {
		const params = new URLSearchParams({
			title: query.title,
			source: "apple,lyricsplus,musixmatch-word,spotify",
		});
		if (query.artist) params.set("artist", query.artist);
		if (query.album) params.set("album", query.album);
		if (query.duration && Number.isFinite(query.duration) && query.duration > 0) params.set("duration", String(Math.round(query.duration)));

		const response = await fetch(`${LYRICSPLUS_API}?${params}`, { signal: AbortSignal.timeout(6000) });
		if (response.status === 404) return { lyrics: null };
		if (!response.ok) return { lyrics: null, failed: true };
		const payload = (await response.json()) as LyricsPlusResponse;
		return { lyrics: parseLyricsPlus(payload, query) };
	} catch (error) {
		console.warn("Failed to fetch lyrics from LyricsPlus:", error);
		return { lyrics: null, failed: true };
	}
};

const pickBestOnlineLyrics = (lyricsplus: Lyrics | null, lrclib: Lyrics | null): Lyrics | null => {
	if (lyricsplus?.wordSynced) return lyricsplus;
	if (lrclib?.wordSynced) return lrclib;
	if (lrclib?.synced) return lrclib;
	if (lyricsplus?.synced) return lyricsplus;
	return lrclib ?? lyricsplus;
};

const fromOnlineProviders = async (query: SongQuery): Promise<{ lyrics: Lyrics | null; failed?: boolean }> => {
	const [lp, lrc] = await Promise.all([fromLyricsPlus(query), fromLrclib(query)]);
	const lyrics = pickBestOnlineLyrics(lp.lyrics, lrc.lyrics);
	return lyrics ? { lyrics } : { lyrics: null, failed: !!lp.failed && !!lrc.failed };
};

/** Queries LyricsPlus (word-synced) and LRCLIB in parallel; every result is verified against the track's title and artist. */
export const findOnlineLyrics = async (query: SongQuery): Promise<Lyrics | null> => {
	const title = query.title.trim();
	if (!title) return null;
	return (await fromOnlineProviders({ ...query, title, artist: UNKNOWN_ARTIST.test(query.artist.trim()) ? "" : query.artist.trim() })).lyrics;
};

/**
 * Looks for lyrics in order: `lyrics.lrc`/`lyrics.srt`/`lyrics.txt` in the song's music folder,
 * lyrics embedded in the audio file's tags, then online (LyricsPlus for word-synced, LRCLIB fallback).
 */
export const loadLyrics = (track: Track, duration?: number): Promise<Lyrics | null> => {
	const key = lyricsTrackKey(track);
	const cached = getCachedLyrics(track);
	if (cached.hit) return Promise.resolve(cached.lyrics);
	const inFlight = pendingCache.get(key);
	if (inFlight) return inFlight;

	const resolve = async (): Promise<CachedLyrics> => {
		const file = await fromFolder(track);
		if (file) return { lyrics: file, expiresAt: Infinity };
		const embedded = await fromEmbeddedTags(track);
		if (embedded.lyrics) return { lyrics: embedded.lyrics, expiresAt: Infinity };
		const title = (track.title ?? "").trim();
		const online = title
			? await fromOnlineProviders({
					title,
					artist: artistOf(track),
					album: track.album || undefined,
					// The file's own duration is most reliable, then the player/catalog hint.
					duration: embedded.duration ?? duration ?? hintDurationOf(track),
				})
			: { lyrics: null };
		return {
			lyrics: online.lyrics,
			expiresAt: online.lyrics ? Infinity : Date.now() + (online.failed ? ERROR_TTL_MS : MISS_TTL_MS),
		};
	};

	const pending: Promise<Lyrics | null> = resolve()
		.then(entry => {
			if (pendingCache.get(key) === pending) setResolved(key, entry);
			return entry.lyrics;
		})
		.finally(() => {
			if (pendingCache.get(key) === pending) pendingCache.delete(key);
		});

	pendingCache.set(key, pending);
	return pending;
};

/** Pre-fetches lyrics for an upcoming track when its duration or local folder is already known. */
export const prefetchLyrics = (track: Track | null | undefined): void => {
	if (!track) return;
	if (getCachedLyrics(track).hit) return;
	const hint = hintDurationOf(track);
	if (!track.folderName && hint === undefined) return;
	// For local queued tracks, check only for a companion lyrics file so we don't parse full audio blobs in the background.
	if (track.folderName) {
		const key = lyricsTrackKey(track);
		void fromFolder(track).then(file => {
			if (file) setResolved(key, { lyrics: file, expiresAt: Infinity });
		});
		return;
	}
	void loadLyrics(track, hint);
};

export interface TrackLyricsState {
	/** Resolved lyrics, `null` when none are available, or `undefined` while loading. */
	lyrics: Lyrics | null | undefined;
	/** True while lyrics are being fetched for the track. */
	loading: boolean;
}

/** Pre-fetches and caches lyrics for `track`, updating reactively when lyrics load or are saved. */
export const useTrackLyrics = (track: Track | null): TrackLyricsState => {
	const duration = usePlaybackStore(state => (track && state.durationTrackId === track.id ? state.duration : 0));
	const failed = usePlaybackStore(state => !!track && state.failedTrackId === track.id);
	const key = track ? lyricsTrackKey(track) : "";
	const [reloadKey, setReloadKey] = useState(0);
	const [result, setResult] = useState<{ key: string; reloadKey: number; lyrics: Lyrics | null } | null>(() => {
		if (!track) return null;
		const hit = getCachedLyrics(track);
		return hit.hit ? { key, reloadKey: 0, lyrics: hit.lyrics } : null;
	});

	useEffect(() => {
		if (!track?.folderName) return;
		const onChange = (e: Event) => {
			if ((e as CustomEvent<{ folderName: string }>).detail?.folderName === track.folderName) setReloadKey(k => k + 1);
		};
		window.addEventListener(LYRICS_CHANGED_EVENT, onChange);
		return () => window.removeEventListener(LYRICS_CHANGED_EVENT, onChange);
	}, [track?.folderName]);

	const hintDuration = track ? hintDurationOf(track) : undefined;
	const knownLength = Number.isFinite(duration) && duration > 0;
	const effectiveDuration = hintDuration ?? (knownLength ? duration : undefined);
	const cached = track ? getCachedLyrics(track) : { hit: false as const };
	const ready = !!track && (cached.hit || !!track.folderName || effectiveDuration !== undefined || failed);

	useEffect(() => {
		if (!track || !ready) return;
		let cancelled = false;
		loadLyrics(track, effectiveDuration).then(lyrics => {
			if (!cancelled) setResult({ key, reloadKey, lyrics });
		});
		return () => {
			cancelled = true;
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [key, reloadKey, ready]);

	if (!track) return { lyrics: null, loading: false };
	if (cached.hit) return { lyrics: cached.lyrics, loading: false };
	if (result && result.key === key && result.reloadKey === reloadKey) return { lyrics: result.lyrics, loading: false };
	return { lyrics: undefined, loading: true };
};

/**
 * Saves an LRC, SRT or TXT file as the lyrics for a song folder, replacing any existing lyric file.
 * Throws if the file type is unsupported or it contains no lyrics.
 */
export const saveLyrics = async (folderName: string, file: File): Promise<void> => {
	const format = lyricFormatOf(file.name);
	if (!format) throw new Error("Unsupported lyrics file. Please choose an LRC, SRT or TXT file.");

	const raw = await file.text();
	if (!hasLines(parseLyrics(raw, format))) throw new Error("That file doesn't contain any lyrics.");
	await writeLyrics(folderName, raw, format);
};

/** Saves already-parsed lyrics (e.g. found online) as `lyrics.lrc` when synced, otherwise `lyrics.txt`. */
export const saveParsedLyrics = (folderName: string, lyrics: ParsedLyrics): Promise<void> => writeLyrics(folderName, toLrc(lyrics), lyrics.synced ? "lrc" : "txt");

/** Lyrics stored with the song (lyrics file or file tags), plus the audio's duration when it was read. */
export const readLocalLyrics = async (track: Track): Promise<{ lyrics: Lyrics | null; duration?: number }> => {
	const file = await fromFolder(track);
	const embedded = await fromEmbeddedTags(track);
	return { lyrics: file ?? embedded.lyrics, duration: embedded.duration };
};

const writeLyrics = async (folderName: string, raw: string, format: LyricFormat): Promise<void> => {
	const folderPath = `${MusicPath}/${folderName}`;
	for (const { name } of LYRIC_FILES) {
		try {
			await window.fr.fs.promises.unlink(`${folderPath}/${name}`);
		} catch {
			// Nothing to remove.
		}
	}
	await window.fr.fs.promises.writeFile(`${folderPath}/lyrics.${format}`, raw);

	pendingCache.delete(folderName);
	resolvedCache.delete(folderName);
	window.dispatchEvent(new CustomEvent(LYRICS_CHANGED_EVENT, { detail: { folderName } }));
};

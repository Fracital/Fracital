/**
 * Resilient, low-latency music audio streaming engine shared by the production server
 * (`backend.ts`) and Vite dev/preview (`src/server/music-api.ts`).
 *
 * Resolution waterfall:
 *   1. Local LRU disk cache hit (<5 ms, rock-solid 206 Partial Content seeking).
 *   2. Direct YouTube Innertube (`VISIONOS` client + cached `visitorData`) in pure Node
 *      (~150 ms, zero Python spawns, returns direct 128k+ M4A/Opus HTTPS URLs).
 *   3. `yt-dlp` fallback (`visionos` client, then default client + optional cookies/proxy)
 *      with strict direct-HTTP audio format filtering (never HLS `.m3u8`) and exact upstream
 *      `http_headers` forwarding.
 *   4. Multi-candidate YouTube failover: tries up to 3 ranked matches when the top upload is
 *      age-gated, region-blocked, or returns 403/unavailable, evicting bad IDs from cache.
 *   5. SoundCloud progressive-HTTP fallback when every YouTube candidate fails.
 *
 * On a cache miss, the browser's Range request streams through immediately while a deduplicated
 * background fill writes the complete track to the LRU disk cache so seeks, loops, replays,
 * and pre-warmed queue tracks play seamlessly from disk with zero CDN drops.
 */
import { execFile } from "node:child_process";
import dns from "node:dns";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { upstreamRange } from "./stream-range.ts";
import { findYoutubeMatches } from "./youtube-match.ts";

/**
 * Resolves the `yt-dlp` binary path: explicit option > `YT_DLP_PATH` env >
 * `youtube-dl-exec`'s bundled binary (`node_modules/youtube-dl-exec/bin/yt-dlp`) > `yt-dlp` on PATH.
 */
export function resolveYtDlpPath(explicit?: string): string {
	if (explicit?.trim()) return explicit.trim();
	const envPath = process.env.YT_DLP_PATH?.trim();
	if (envPath) return envPath;
	try {
		const req = createRequire(import.meta.url);
		const pkgDir = path.dirname(req.resolve("youtube-dl-exec/package.json"));
		const bundled = path.join(pkgDir, "bin", process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp");
		if (fs.existsSync(bundled)) return bundled;
	} catch {
		// Fall back to system PATH if youtube-dl-exec is absent.
	}
	return "yt-dlp";
}

const execFileAsync = promisify(execFile);

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const CATALOG_ID_RE = /^(\d+|lfm-[a-f0-9]+)$/;
const SAFE_KEY_RE = /[^A-Za-z0-9_-]/g;

const VISIONOS_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";
const VISIONOS_CLIENT_NAME = "VISIONOS";
const VISIONOS_CLIENT_ID = "101";
const VISIONOS_CLIENT_VERSION = "1.02";

const STREAM_URL_TTL = 15 * 60_000;
const VISITOR_DATA_TTL = 25 * 60_000;
const FAILED_VIDEO_TTL = 5 * 60_000;
const YOUTUBE_BOT_COOLDOWN_MS = 90_000;
const MAX_CACHED_KEYS = 5000;
const MAX_DISK_ENTRY_BYTES = 35 * 1024 * 1024;
const DEFAULT_DISK_CACHE_MB = 512;

const BOT_BLOCK_RE = /sign in to confirm|not a bot|login_required|too many requests|\b429\b/i;

export function isBotBlockError(detail: string | undefined): boolean {
	return Boolean(detail && BOT_BLOCK_RE.test(detail));
}

/**
 * Converts yt-dlp's `available_at` (Unix seconds timestamp for YouTube server-side ad gates
 * like `epbp=1`) to epoch milliseconds with a small clock-skew buffer.
 */
export function parseAvailableAtMs(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 1_000_000_000) return undefined;
	return Math.round(value * 1000) + 400;
}

/** Waits until a stream's YouTube `available_at` timestamp has elapsed (capped so requests never hang). */
export async function waitForStreamAvailability(availableAt: number | undefined, maxWaitMs = 20_000): Promise<void> {
	if (!availableAt) return;
	const delay = Math.min(availableAt - Date.now(), maxWaitMs);
	if (delay > 0) await new Promise<void>(resolve => setTimeout(resolve, delay));
}

export type StreamSource = "disk" | "innertube" | "yt-dlp" | "soundcloud";

export interface ResolvedStream {
	url: string;
	headers: Record<string, string>;
	contentType: string;
	contentLength?: number;
	ext: string;
	source: Exclude<StreamSource, "disk">;
	at: number;
	/** Epoch ms when the CDN URL unlocks (YouTube `available_at` pre-roll gate). */
	availableAt?: number;
}

export interface InnertubeFormat {
	itag?: number;
	url?: string;
	mimeType?: string;
	bitrate?: number;
	contentLength?: string | number;
	audioQuality?: string;
}

export interface PlaybackRequest {
	id: string;
	title?: string;
	artist?: string;
	explicit?: boolean;
	duration?: number;
	range?: string;
	warm?: boolean;
	fresh?: boolean;
}

export type PlaybackResult =
	| {
			kind: "file";
			filePath: string;
			status: 200 | 206;
			start: number;
			end: number;
			totalSize: number;
			headers: Record<string, string>;
	  }
	| {
			kind: "stream";
			status: number;
			body: ReadableStream<Uint8Array>;
			headers: Record<string, string>;
	  }
	| { kind: "warmed" }
	| { kind: "error"; status: number; message: string; headers?: Record<string, string> };

export interface StreamerOptions {
	ytDlpPath?: string;
	cacheDir?: string;
	/** Max bytes for local disk audio cache; 0 disables disk caching. */
	cacheMaxBytes?: number;
	proxyUrl?: string;
	cookiesFile?: string;
}

export interface ByteRange {
	start: number;
	end: number;
}

/**
 * Parses an HTTP `Range` header against a known file size.
 * Returns `null` when no Range header is present (serve full 200),
 * `"unsatisfiable"` when the range is invalid/out-of-bounds (serve 416),
 * or `{ start, end }` inclusive byte bounds (serve 206).
 */
export function parseByteRange(rangeHeader: string | undefined, totalSize: number): ByteRange | "unsatisfiable" | null {
	if (!rangeHeader || !rangeHeader.trim()) return null;
	if (totalSize <= 0) return "unsatisfiable";
	const raw = rangeHeader.trim();
	if (!raw.startsWith("bytes=")) return null;
	const first = raw.slice(6).split(",")[0]?.trim();
	if (!first) return "unsatisfiable";

	const suffix = /^-(\d+)$/.exec(first);
	if (suffix) {
		const count = Number(suffix[1]);
		if (!Number.isFinite(count) || count <= 0) return "unsatisfiable";
		const start = Math.max(0, totalSize - count);
		return { start, end: totalSize - 1 };
	}

	const range = /^(\d+)-(\d*)$/.exec(first);
	if (!range) return "unsatisfiable";
	const start = Number(range[1]);
	const end = range[2] ? Math.min(Number(range[2]), totalSize - 1) : totalSize - 1;
	if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize || end < start) {
		return "unsatisfiable";
	}
	return { start, end };
}

/**
 * Picks the best direct-HTTP audio format from Innertube `adaptiveFormats`.
 * Prefers `audio/mp4` (AAC/M4A — universally supported across Chrome, Firefox, and Safari)
 * over `audio/webm` (Opus), selecting the highest bitrate within the preferred container.
 */
export function selectInnertubeAudio(formats: InnertubeFormat[]): {
	url: string;
	contentType: string;
	ext: string;
	contentLength?: number;
} | null {
	const candidates = formats.filter(f => {
		if (!f.url || !f.url.startsWith("http")) return false;
		if (!f.mimeType || !f.mimeType.toLowerCase().startsWith("audio/")) return false;
		if (f.url.includes(".m3u8")) return false;
		return true;
	});
	if (!candidates.length) return null;

	const rank = (f: InnertubeFormat): number => {
		const mime = (f.mimeType || "").toLowerCase();
		// Prefer MP4/AAC (Safari + Chrome + Firefox), then WebM/Opus, then any other direct audio.
		const containerScore = mime.startsWith("audio/mp4") ? 2_000_000 : mime.startsWith("audio/webm") ? 1_000_000 : 0;
		const bitrate = Number(f.bitrate) || 0;
		return containerScore + bitrate;
	};

	candidates.sort((a, b) => rank(b) - rank(a));
	const best = candidates[0];
	const baseMime = (best.mimeType || "audio/mp4").split(";")[0].trim().toLowerCase();
	const ext = extForContentType(baseMime);
	const rawLen = Number(best.contentLength);
	return {
		url: best.url!,
		contentType: baseMime,
		ext,
		contentLength: Number.isFinite(rawLen) && rawLen > 0 ? rawLen : undefined,
	};
}

export function extForContentType(contentType: string): string {
	const ct = contentType.split(";")[0].trim().toLowerCase();
	if (ct === "audio/mp4" || ct === "audio/m4a" || ct === "video/mp4") return "m4a";
	if (ct === "audio/webm" || ct === "video/webm") return "webm";
	if (ct === "audio/mpeg" || ct === "audio/mp3") return "mp3";
	if (ct === "audio/ogg") return "ogg";
	return "m4a";
}

export function contentTypeForExt(ext: string): string {
	switch (ext.replace(/^\./, "").toLowerCase()) {
		case "m4a":
		case "mp4":
			return "audio/mp4";
		case "webm":
			return "audio/webm";
		case "mp3":
			return "audio/mpeg";
		case "ogg":
		case "opus":
			return "audio/ogg";
		default:
			return "audio/mp4";
	}
}

function isPlayableAudioResponse(res: Response): boolean {
	if (!res.ok || !res.body) return false;
	const ct = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
	if (!ct) return true;
	if (ct.startsWith("audio/") || ct === "video/mp4" || ct === "video/webm" || ct === "application/octet-stream") return true;
	return false;
}

function isDirectHttpUrl(url: string | undefined, protocol?: string): boolean {
	if (!url || !url.startsWith("http")) return false;
	if (url.includes(".m3u8") || url.includes("/manifest/hls")) return false;
	if (protocol && /m3u8|hls|dash|mhtml/i.test(protocol)) return false;
	return true;
}

function cacheSetLru<K, V>(map: Map<K, V>, key: K, value: V, max = MAX_CACHED_KEYS): void {
	map.delete(key);
	map.set(key, value);
	while (map.size > max) {
		const oldest = map.keys().next().value;
		if (oldest === undefined) break;
		map.delete(oldest);
	}
}

interface DiskEntry {
	filePath: string;
	ext: string;
	size: number;
	mtimeMs: number;
}

/**
 * Capped LRU disk cache for completed audio tracks.
 * Writes atomically via `.part` temp files so half-downloaded files are never served.
 */
export class AudioDiskCache {
	readonly dir: string;
	readonly maxBytes: number;
	private entries = new Map<string, DiskEntry>();
	private totalBytes = 0;
	private inFlight = new Set<string>();
	private activeDownloads = 0;
	private readyPromise: Promise<void> | null = null;
	private disabled = false;

	constructor(dir: string, maxBytes: number) {
		this.dir = dir;
		this.maxBytes = Math.max(0, maxBytes);
		if (this.maxBytes <= 0) this.disabled = true;
	}

	private async ensureReady(): Promise<boolean> {
		if (this.disabled) return false;
		if (!this.readyPromise) {
			this.readyPromise = this.scan().catch(() => {
				this.disabled = true;
			});
		}
		await this.readyPromise;
		return !this.disabled;
	}

	private async scan(): Promise<void> {
		await fsp.mkdir(this.dir, { recursive: true });
		const names = await fsp.readdir(this.dir);
		const found: Array<{ key: string; entry: DiskEntry }> = [];
		for (const name of names) {
			const full = path.join(this.dir, name);
			if (name.endsWith(".part")) {
				await fsp.unlink(full).catch(() => undefined);
				continue;
			}
			const m = /^([A-Za-z0-9_-]+)\.(m4a|webm|mp3|ogg)$/.exec(name);
			if (!m) continue;
			const st = await fsp.stat(full).catch(() => null);
			if (!st || !st.isFile() || st.size <= 0) continue;
			found.push({
				key: m[1],
				entry: { filePath: full, ext: m[2], size: st.size, mtimeMs: st.mtimeMs },
			});
		}
		found.sort((a, b) => a.entry.mtimeMs - b.entry.mtimeMs);
		this.entries.clear();
		this.totalBytes = 0;
		for (const { key, entry } of found) {
			this.entries.set(key, entry);
			this.totalBytes += entry.size;
		}
		await this.evictIfNeeded();
	}

	private safeKey(key: string): string {
		return key.replace(SAFE_KEY_RE, "_").slice(0, 80);
	}

	async get(rawKey: string): Promise<DiskEntry | null> {
		if (!(await this.ensureReady())) return null;
		const key = this.safeKey(rawKey);
		const entry = this.entries.get(key);
		if (!entry) return null;
		const st = await fsp.stat(entry.filePath).catch(() => null);
		if (!st || !st.isFile() || st.size <= 0) {
			this.entries.delete(key);
			this.totalBytes = Math.max(0, this.totalBytes - entry.size);
			return null;
		}
		// Refresh LRU position + mtime.
		const now = Date.now();
		entry.mtimeMs = now;
		entry.size = st.size;
		this.entries.delete(key);
		this.entries.set(key, entry);
		void fsp.utimes(entry.filePath, now / 1000, now / 1000).catch(() => undefined);
		return entry;
	}

	/** Starts a deduplicated background download of `stream` into the disk cache. */
	fillInBackground(rawKey: string, stream: ResolvedStream): void {
		if (this.disabled || this.activeDownloads >= 4) return;
		if (stream.contentLength && stream.contentLength > MAX_DISK_ENTRY_BYTES) return;
		const key = this.safeKey(rawKey);
		if (this.entries.has(key) || this.inFlight.has(key)) return;
		this.inFlight.add(key);
		this.activeDownloads++;
		void this.downloadToDisk(key, stream).finally(() => {
			this.inFlight.delete(key);
			this.activeDownloads = Math.max(0, this.activeDownloads - 1);
		});
	}

	async putBuffer(rawKey: string, ext: string, data: Uint8Array): Promise<DiskEntry | null> {
		if (!(await this.ensureReady())) return null;
		if (data.byteLength <= 0 || data.byteLength > MAX_DISK_ENTRY_BYTES) return null;
		const key = this.safeKey(rawKey);
		const cleanExt = ext.replace(/[^a-z0-9]/gi, "").toLowerCase() || "m4a";
		const finalPath = path.join(this.dir, `${key}.${cleanExt}`);
		const tmpPath = `${finalPath}.${process.pid}.${Date.now()}.part`;
		try {
			await fsp.writeFile(tmpPath, data);
			await fsp.rename(tmpPath, finalPath);
			const prev = this.entries.get(key);
			if (prev) this.totalBytes = Math.max(0, this.totalBytes - prev.size);
			const entry: DiskEntry = { filePath: finalPath, ext: cleanExt, size: data.byteLength, mtimeMs: Date.now() };
			this.entries.delete(key);
			this.entries.set(key, entry);
			this.totalBytes += entry.size;
			await this.evictIfNeeded();
			return entry;
		} catch {
			await fsp.unlink(tmpPath).catch(() => undefined);
			return null;
		}
	}

	private async downloadToDisk(key: string, stream: ResolvedStream): Promise<void> {
		if (!(await this.ensureReady())) return;
		if (this.entries.has(key)) return;
		const ext = extForContentType(stream.contentType);
		const finalPath = path.join(this.dir, `${key}.${ext}`);
		const tmpPath = `${finalPath}.${process.pid}.${Date.now()}.part`;
		const CHUNK_BYTES = 1024 * 1024; // 1 MiB Range chunks bypass googlevideo's un-ranged throttle (~300 ms per full song).
		let ws: fs.WriteStream | null = null;
		const writeChunk = async (buf: Uint8Array) => {
			if (!ws!.write(buf)) {
				await new Promise<void>((resolve, reject) => {
					ws!.once("drain", resolve);
					ws!.once("error", reject);
				});
			}
		};
		try {
			await waitForStreamAvailability(stream.availableAt);
			// Probe/fetch the first 1 MiB chunk; discovers total size from Content-Range (or falls back to full 200 stream).
			const firstEnd = stream.contentLength && stream.contentLength > 0 ? Math.min(stream.contentLength - 1, CHUNK_BYTES - 1) : CHUNK_BYTES - 1;
			let firstRes = await fetch(stream.url, {
				headers: { ...stream.headers, Range: `bytes=0-${firstEnd}` },
				signal: AbortSignal.timeout(20_000),
			});
			if (firstRes.status === 403 && stream.availableAt && Date.now() - stream.availableAt < 5_000) {
				void firstRes.body?.cancel();
				await new Promise<void>(resolve => setTimeout(resolve, 1_500));
				firstRes = await fetch(stream.url, {
					headers: { ...stream.headers, Range: `bytes=0-${firstEnd}` },
					signal: AbortSignal.timeout(20_000),
				});
			}
			if (!isPlayableAudioResponse(firstRes) || !firstRes.body) {
				void firstRes.body?.cancel();
				return;
			}
			const crMatch = /bytes\s+\d+-\d+\/(\d+)/i.exec(firstRes.headers.get("content-range") || "");
			const totalSize = crMatch ? Number(crMatch[1]) : stream.contentLength || Number(firstRes.headers.get("content-length")) || 0;
			if (totalSize > MAX_DISK_ENTRY_BYTES) {
				void firstRes.body.cancel();
				return;
			}
			ws = fs.createWriteStream(tmpPath);
			let written = 0;

			if (firstRes.status === 206 && totalSize > 0) {
				const firstBuf = new Uint8Array(await firstRes.arrayBuffer());
				written += firstBuf.byteLength;
				if (firstBuf.byteLength > 0) await writeChunk(firstBuf);
				for (let start = written; start < totalSize; start += CHUNK_BYTES) {
					const end = Math.min(totalSize - 1, start + CHUNK_BYTES - 1);
					const res = await fetch(stream.url, {
						headers: { ...stream.headers, Range: `bytes=${start}-${end}` },
						signal: AbortSignal.timeout(20_000),
					});
					if (!isPlayableAudioResponse(res)) {
						void res.body?.cancel();
						throw new Error(`Chunk ${start}-${end} failed (${res.status})`);
					}
					const buf = new Uint8Array(await res.arrayBuffer());
					if (buf.byteLength === 0) break;
					written += buf.byteLength;
					if (written > MAX_DISK_ENTRY_BYTES) throw new Error("Audio exceeds cache entry limit");
					await writeChunk(buf);
				}
			} else {
				const reader = firstRes.body.getReader();
				while (true) {
					const { done, value } = await reader.read();
					if (done) break;
					written += value.byteLength;
					if (written > MAX_DISK_ENTRY_BYTES) {
						await reader.cancel().catch(() => undefined);
						throw new Error("Audio exceeds cache entry limit");
					}
					await writeChunk(value);
				}
			}

			await new Promise<void>((resolve, reject) => {
				ws!.end(() => resolve());
				ws!.once("error", reject);
			});
			ws = null;
			if (written <= 0 || (totalSize > 0 && written < totalSize * 0.98)) {
				await fsp.unlink(tmpPath).catch(() => undefined);
				return;
			}
			await fsp.rename(tmpPath, finalPath);
			const prev = this.entries.get(key);
			if (prev) this.totalBytes = Math.max(0, this.totalBytes - prev.size);
			this.entries.set(key, { filePath: finalPath, ext, size: written, mtimeMs: Date.now() });
			this.totalBytes += written;
			await this.evictIfNeeded();
		} catch {
			if (ws) ws.destroy();
			await fsp.unlink(tmpPath).catch(() => undefined);
		}
	}

	private async evictIfNeeded(): Promise<void> {
		while (this.totalBytes > this.maxBytes && this.entries.size > 0) {
			const oldestKey = this.entries.keys().next().value;
			if (!oldestKey) break;
			const entry = this.entries.get(oldestKey)!;
			this.entries.delete(oldestKey);
			this.totalBytes = Math.max(0, this.totalBytes - entry.size);
			await fsp.unlink(entry.filePath).catch(() => undefined);
		}
	}

	stats(): { files: number; bytes: number; maxBytes: number; enabled: boolean } {
		return { files: this.entries.size, bytes: this.totalBytes, maxBytes: this.maxBytes, enabled: !this.disabled };
	}
}

interface YtDlpJson {
	url?: string;
	ext?: string;
	protocol?: string;
	acodec?: string;
	duration?: number;
	filesize?: number;
	filesize_approx?: number;
	available_at?: number;
	http_headers?: Record<string, string>;
	formats?: Array<{
		url?: string;
		ext?: string;
		protocol?: string;
		acodec?: string;
		vcodec?: string;
		abr?: number;
		tbr?: number;
		filesize?: number;
		filesize_approx?: number;
		available_at?: number;
		http_headers?: Record<string, string>;
	}>;
}

function pickFromYtDlpJson(info: YtDlpJson): { url: string; headers: Record<string, string>; contentType: string; ext: string; contentLength?: number; availableAt?: number } | null {
	// If yt-dlp selected a direct HTTP audio URL directly on the root object, prefer it.
	if (isDirectHttpUrl(info.url, info.protocol)) {
		const ext = (info.ext || "m4a").toLowerCase();
		const len = Number(info.filesize || info.filesize_approx);
		return {
			url: info.url!,
			headers: { ...(info.http_headers || {}) },
			contentType: contentTypeForExt(ext),
			ext: extForContentType(contentTypeForExt(ext)),
			contentLength: Number.isFinite(len) && len > 0 ? len : undefined,
			availableAt: parseAvailableAtMs(info.available_at),
		};
	}
	// Otherwise scan `formats` for the best direct-HTTP audio-only format.
	const formats = (info.formats || []).filter(f => isDirectHttpUrl(f.url, f.protocol) && f.acodec && f.acodec !== "none");
	if (!formats.length) return null;
	formats.sort((a, b) => {
		const score = (f: (typeof formats)[number]) => {
			const audioOnly = !f.vcodec || f.vcodec === "none" ? 10_000_000 : 0;
			const extPref = f.ext === "m4a" ? 2_000_000 : f.ext === "mp3" ? 1_500_000 : f.ext === "webm" ? 1_000_000 : 0;
			return audioOnly + extPref + (Number(f.abr || f.tbr) || 0);
		};
		return score(b) - score(a);
	});
	const best = formats[0];
	const ext = (best.ext || "m4a").toLowerCase();
	const len = Number(best.filesize || best.filesize_approx);
	return {
		url: best.url!,
		headers: { ...(best.http_headers || info.http_headers || {}) },
		contentType: contentTypeForExt(ext),
		ext: extForContentType(contentTypeForExt(ext)),
		contentLength: Number.isFinite(len) && len > 0 ? len : undefined,
		availableAt: parseAvailableAtMs(best.available_at ?? info.available_at),
	};
}

async function lookupItunesTrack(id: string): Promise<{ title: string; artist: string } | null> {
	try {
		const res = await fetch(`https://itunes.apple.com/lookup?id=${encodeURIComponent(id)}&entity=song`, {
			headers: { Accept: "application/json" },
			signal: AbortSignal.timeout(8_000),
		});
		if (!res.ok) return null;
		const data = (await res.json()) as { results?: Array<{ wrapperType?: string; trackName?: string; artistName?: string }> };
		const track = data.results?.find(r => r.wrapperType === "track");
		if (!track?.trackName || !track?.artistName) return null;
		return { title: track.trackName, artist: track.artistName };
	} catch {
		return null;
	}
}

export function createMusicStreamer(options: StreamerOptions = {}) {
	dns.setDefaultResultOrder("ipv4first");

	const ytDlpPath = resolveYtDlpPath(options.ytDlpPath);
	const proxyUrl = (options.proxyUrl ?? process.env.MUSIC_PROXY_URL ?? "").trim() || undefined;
	const cookiesFile = (options.cookiesFile ?? process.env.YT_DLP_COOKIES ?? "").trim() || undefined;
	const envCacheMb = process.env.MUSIC_CACHE_MAX_MB !== undefined ? Number(process.env.MUSIC_CACHE_MAX_MB) : DEFAULT_DISK_CACHE_MB;
	const cacheMaxBytes = options.cacheMaxBytes ?? (Number.isFinite(envCacheMb) && envCacheMb >= 0 ? Math.round(envCacheMb * 1024 * 1024) : DEFAULT_DISK_CACHE_MB * 1024 * 1024);
	const cacheDir = options.cacheDir || process.env.MUSIC_CACHE_DIR || path.join(os.tmpdir(), "fracital-music-cache");
	const diskCache = new AudioDiskCache(cacheDir, cacheMaxBytes);

	// In-memory LRU caches
	const trackCandidatesCache = new Map<string, string[]>();
	const trackWorkingVideoCache = new Map<string, string>();
	const streamUrlCache = new Map<string, ResolvedStream>();
	const failedVideoCache = new Map<string, number>();

	// Request deduplication maps
	const resolvingCandidates = new Map<string, Promise<string[]>>();
	const resolvingStreams = new Map<string, Promise<ResolvedStream>>();

	// Cached YouTube visitorData for direct Innertube VISIONOS requests
	let visitorDataCache: { value: string; at: number } | null = null;
	let visitorDataPromise: Promise<string | null> | null = null;

	// Counters and health diagnostics for /api/music/health observability
	const counters = { diskHits: 0, innertubeHits: 0, ytDlpHits: 0, soundcloudHits: 0, failovers: 0 };
	const ytDlpSource = options.ytDlpPath ? "option" : process.env.YT_DLP_PATH?.trim() ? "env" : ytDlpPath.includes("youtube-dl-exec") ? "bundled" : "path";
	let youtubeBlockedUntil = 0;
	let lastError: string | null = null;
	const recordError = (detail: string) => {
		lastError = detail.replace(/https?:\/\/\S+/g, "<url>").slice(0, 160);
	};
	const isYoutubeCooledDown = () => Date.now() < youtubeBlockedUntil;

	// Concurrency limiter for yt-dlp Python subprocesses (fallback tier only)
	const YT_DLP_MAX = 4;
	const YT_DLP_WAITING_MAX = 64;
	let ytDlpRunning = 0;
	const ytDlpWaiting: Array<() => void> = [];
	const ytDlpSlot = async <T>(run: () => Promise<T>): Promise<T> => {
		if (ytDlpRunning < YT_DLP_MAX) ytDlpRunning++;
		else if (ytDlpWaiting.length >= YT_DLP_WAITING_MAX) throw Object.assign(new Error("The music server is busy, try again in a moment"), { busy: true });
		else await new Promise<void>(resolve => ytDlpWaiting.push(resolve));
		try {
			return await run();
		} finally {
			const next = ytDlpWaiting.shift();
			if (next) next();
			else ytDlpRunning--;
		}
	};

	const isRecentlyFailed = (videoId: string): boolean => {
		const at = failedVideoCache.get(videoId);
		if (!at) return false;
		if (Date.now() - at < FAILED_VIDEO_TTL) return true;
		failedVideoCache.delete(videoId);
		return false;
	};

	const markFailed = (videoId: string) => {
		cacheSetLru(failedVideoCache, videoId, Date.now(), 2000);
		streamUrlCache.delete(videoId);
	};

	const getVisitorData = async (forceRefresh = false): Promise<string | null> => {
		if (!forceRefresh && visitorDataCache && Date.now() - visitorDataCache.at < VISITOR_DATA_TTL) {
			return visitorDataCache.value;
		}
		if (visitorDataPromise) return visitorDataPromise;
		visitorDataPromise = (async () => {
			try {
				const res = await fetch("https://www.youtube.com/sw.js_data", {
					headers: { "User-Agent": VISIONOS_UA },
					signal: AbortSignal.timeout(8_000),
				});
				if (!res.ok) return null;
				const text = (await res.text()).replace(/^\)\]\}'/, "");
				const parsed = JSON.parse(text) as unknown;
				const vd = (parsed as Array<Array<Array<Array<string>>>>)?.[0]?.[2]?.[0]?.[0]?.[13];
				if (typeof vd === "string" && vd.length > 10) {
					visitorDataCache = { value: vd, at: Date.now() };
					return vd;
				}
				return null;
			} catch {
				return null;
			}
		})().finally(() => {
			visitorDataPromise = null;
		});
		return visitorDataPromise;
	};

	/** Tier 1: Direct Node Innertube VISIONOS player request (~150 ms, zero subprocesses). */
	const resolveViaInnertube = async (videoId: string, retryVisitor = true): Promise<ResolvedStream | null> => {
		const visitorData = await getVisitorData(false);
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			"User-Agent": VISIONOS_UA,
			Origin: "https://www.youtube.com",
			"X-YouTube-Client-Name": VISIONOS_CLIENT_ID,
			"X-YouTube-Client-Version": VISIONOS_CLIENT_VERSION,
			...(visitorData ? { "X-Goog-Visitor-Id": visitorData } : {}),
		};
		const body = JSON.stringify({
			videoId,
			context: {
				client: {
					clientName: VISIONOS_CLIENT_NAME,
					clientVersion: VISIONOS_CLIENT_VERSION,
					deviceMake: "Apple",
					deviceModel: "RealityDevice17,1",
					osName: "visionOS",
					osVersion: "26.5.23O471",
					hl: "en",
					userAgent: VISIONOS_UA,
					...(visitorData ? { visitorData } : {}),
				},
			},
			contentCheckOk: true,
			racyCheckOk: true,
		});

		try {
			const res = await fetch("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
				method: "POST",
				headers,
				body,
				signal: AbortSignal.timeout(10_000),
			});
			if (!res.ok) return null;
			const data = (await res.json()) as {
				playabilityStatus?: { status?: string; reason?: string };
				streamingData?: { adaptiveFormats?: InnertubeFormat[] };
			};
			const status = data?.playabilityStatus?.status;
			if (status === "LOGIN_REQUIRED" && retryVisitor) {
				// Refresh visitorData once in case the cached session token expired.
				visitorDataCache = null;
				await getVisitorData(true);
				return resolveViaInnertube(videoId, false);
			}
			if (status !== "OK") {
				const reason = data?.playabilityStatus?.reason ? ` (${data.playabilityStatus.reason.slice(0, 120)})` : "";
				const detail = `innertube ${status || "no-status"}${reason}`;
				recordError(detail);
				console.warn(`[music-stream] innertube ${videoId}: ${status || "no-status"}${reason}`);
				return null;
			}
			const picked = selectInnertubeAudio(data?.streamingData?.adaptiveFormats || []);
			if (!picked) return null;
			counters.innertubeHits++;
			return {
				url: picked.url,
				headers: { "User-Agent": VISIONOS_UA },
				contentType: picked.contentType,
				contentLength: picked.contentLength,
				ext: picked.ext,
				source: "innertube",
				at: Date.now(),
			};
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			recordError(`innertube: ${msg}`);
			console.warn(`[music-stream] innertube ${videoId} error:`, msg);
			return null;
		}
	};

	/** Tier 2: yt-dlp fallback using Node's own binary for EJS JS-challenge solving (plus android_vr, cookies, and proxy). */
	const resolveViaYtDlp = async (videoId: string): Promise<{ stream: ResolvedStream | null; botBlocked: boolean }> => {
		const url = `https://www.youtube.com/watch?v=${videoId}`;
		const args = [
			"-j",
			"--no-playlist",
			"--no-warnings",
			"--force-ipv4",
			"--js-runtimes",
			`node:${process.execPath}`,
			"--format",
			"bestaudio[protocol^=http][ext=m4a]/bestaudio[protocol^=http]/bestaudio/best",
			...(cookiesFile ? [] : ["--extractor-args", "youtube:player_client=android_vr,default"]),
			...(proxyUrl ? ["--proxy", proxyUrl] : []),
			...(cookiesFile ? ["--cookies", cookiesFile] : []),
			url,
		];

		try {
			const stdout = await ytDlpSlot(async () => {
				const { stdout: out } = await execFileAsync(ytDlpPath, args, { timeout: 25_000, maxBuffer: 8 * 1024 * 1024 });
				return out;
			});
			const jsonLine = stdout
				.trim()
				.split("\n")
				.find(l => l.startsWith("{"));
			if (!jsonLine) return { stream: null, botBlocked: false };
			const info = JSON.parse(jsonLine) as YtDlpJson;
			const picked = pickFromYtDlpJson(info);
			if (!picked) return { stream: null, botBlocked: false };
			counters.ytDlpHits++;
			youtubeBlockedUntil = 0;
			return {
				stream: {
					...picked,
					source: "yt-dlp",
					at: Date.now(),
				},
				botBlocked: false,
			};
		} catch (err) {
			if ((err as { busy?: boolean })?.busy) throw err;
			const detail = ((err as { stderr?: string })?.stderr || (err instanceof Error ? err.message : String(err)))
				.trim()
				.split("\n")
				.filter(Boolean)
				.pop()
				?.slice(0, 180) || "yt-dlp failed";
			recordError(`yt-dlp: ${detail}`);
			console.warn(`[music-stream] yt-dlp (${ytDlpSource}) failed for ${videoId}: ${detail}`);
			return { stream: null, botBlocked: isBotBlockError(detail) };
		}
	};

	/** Tier 4: SoundCloud progressive-HTTP fallback when YouTube fails or is rate-limited. */
	const resolveViaSoundCloud = async (title: string, artist: string, duration?: number): Promise<ResolvedStream | null> => {
		const query = `${artist} ${title}`.trim();
		if (!query) return null;
		const args = [
			"-i",
			"-j",
			"--no-warnings",
			"--force-ipv4",
			"--format",
			"bestaudio[protocol^=http][ext=mp3]/bestaudio[protocol^=http][ext=m4a]/bestaudio[protocol^=http]",
			...(proxyUrl ? ["--proxy", proxyUrl] : []),
			`scsearch5:${query}`,
		];
		let stdout = "";
		try {
			stdout = await ytDlpSlot(async () => {
				const { stdout: out } = await execFileAsync(ytDlpPath, args, { timeout: 25_000, maxBuffer: 8 * 1024 * 1024 });
				return out;
			});
		} catch (err) {
			if ((err as { busy?: boolean })?.busy) return null;
			// With -i (--ignore-errors), yt-dlp still exits 1 when one search hit is DRM-protected
			// even though stdout carries JSON lines for the playable hits.
			stdout = String((err as { stdout?: string })?.stdout || "");
			if (!stdout.includes("{")) return null;
		}
		try {
			const entries = stdout
				.trim()
				.split("\n")
				.filter(l => l.startsWith("{"))
				.map(line => {
					try {
						return JSON.parse(line) as YtDlpJson;
					} catch {
						return null;
					}
				})
				.filter((x): x is YtDlpJson => !!x);

			// Filter out 30-second previews (Go+ previews on SoundCloud) and wildly off-length mixes.
			const plausible = entries.filter(e => {
				if (e.duration && e.duration <= 35 && (!duration || duration > 60)) return false;
				if (duration && e.duration && Math.abs(e.duration - duration) > Math.max(45, duration * 0.45)) return false;
				return true;
			});
			for (const entry of plausible.length ? plausible : entries) {
				const picked = pickFromYtDlpJson(entry);
				if (!picked) continue;
				counters.soundcloudHits++;
				return {
					...picked,
					source: "soundcloud",
					at: Date.now(),
				};
			}
			return null;
		} catch {
			return null;
		}
	};

	const resolveStreamForVideo = (videoId: string, fresh = false, skipInnertube = false): Promise<ResolvedStream> => {
		const cached = fresh || skipInnertube ? undefined : streamUrlCache.get(videoId);
		if (cached && Date.now() - cached.at < STREAM_URL_TTL) return Promise.resolve(cached);
		if (!fresh && !skipInnertube) {
			const pending = resolvingStreams.get(videoId);
			if (pending) return pending;
		}
		const run = (async () => {
			// Skip unauthenticated Innertube when a custom proxy or cookies file is configured
			// (yt-dlp honors both MUSIC_PROXY_URL and YT_DLP_COOKIES), or when a caller already
			// saw Innertube's CDN URL fail upstream (e.g. 403 on datacenter IP).
			const fromInnertube = proxyUrl || cookiesFile || skipInnertube ? null : await resolveViaInnertube(videoId);
			if (fromInnertube) {
				youtubeBlockedUntil = 0;
				cacheSetLru(streamUrlCache, videoId, fromInnertube);
				return fromInnertube;
			}
			const { stream: fromYtDlp, botBlocked } = await resolveViaYtDlp(videoId);
			if (fromYtDlp) {
				cacheSetLru(streamUrlCache, videoId, fromYtDlp);
				return fromYtDlp;
			}
			if (botBlocked) {
				youtubeBlockedUntil = Date.now() + YOUTUBE_BOT_COOLDOWN_MS;
				throw Object.assign(new Error("YouTube is temporarily rate-limiting this server"), { botBlocked: true });
			}
			throw new Error(`Unable to resolve audio stream for ${videoId}`);
		})().finally(() => {
			if (resolvingStreams.get(videoId) === run) resolvingStreams.delete(videoId);
		});
		resolvingStreams.set(videoId, run);
		return run;
	};

	const resolveTrackCandidates = async (req: PlaybackRequest): Promise<{ cacheKey: string; candidates: string[]; title: string; artist: string }> => {
		const id = req.id;
		let title = (req.title || "").trim();
		let artist = (req.artist || "").trim();

		// Check catalog/Last.fm IDs BEFORE 11-char YouTube IDs so 11-digit numeric track IDs never collide.
		if (CATALOG_ID_RE.test(id)) {
			const cacheKey = title && artist ? `${id}|${artist}|${title}`.toLowerCase() : id;
			const cachedList = trackCandidatesCache.get(cacheKey);
			let candidates = cachedList ? [...cachedList] : null;
			if (!candidates) {
				let pending = resolvingCandidates.get(cacheKey);
				if (!pending) {
					pending = (async () => {
						if (!title || !artist) {
							const info = await lookupItunesTrack(id);
							if (info) {
								title = title || info.title;
								artist = artist || info.artist;
							}
						}
						if (!title || !artist) return [];
						const matches = await findYoutubeMatches({ title, artist, explicit: req.explicit, duration: req.duration }, 5);
						if (matches.length) cacheSetLru(trackCandidatesCache, cacheKey, matches);
						return matches;
					})().finally(() => resolvingCandidates.delete(cacheKey));
					resolvingCandidates.set(cacheKey, pending);
				}
				candidates = [...(await pending)];
			}
			// Put the last-known working videoId first if we have one.
			const working = trackWorkingVideoCache.get(cacheKey);
			if (working && !isRecentlyFailed(working)) {
				candidates = [working, ...candidates.filter(v => v !== working)];
			}
			return { cacheKey, candidates, title, artist };
		}

		if (VIDEO_ID_RE.test(id)) {
			return { cacheKey: id, candidates: [id], title, artist };
		}

		return { cacheKey: id, candidates: [], title, artist };
	};

	const serveDiskEntry = (entry: DiskEntry, rangeHeader: string | undefined): PlaybackResult => {
		const parsed = parseByteRange(rangeHeader, entry.size);
		if (parsed === "unsatisfiable") {
			return {
				kind: "error",
				status: 416,
				message: "Range not satisfiable",
				headers: { "Content-Range": `bytes */${entry.size}`, "Accept-Ranges": "bytes" },
			};
		}
		counters.diskHits++;
		const contentType = contentTypeForExt(entry.ext);
		if (parsed) {
			const length = parsed.end - parsed.start + 1;
			return {
				kind: "file",
				filePath: entry.filePath,
				status: 206,
				start: parsed.start,
				end: parsed.end,
				totalSize: entry.size,
				headers: {
					"Content-Type": contentType,
					"Content-Length": String(length),
					"Content-Range": `bytes ${parsed.start}-${parsed.end}/${entry.size}`,
					"Accept-Ranges": "bytes",
					"Cache-Control": "private, max-age=3600",
				},
			};
		}
		return {
			kind: "file",
			filePath: entry.filePath,
			status: 200,
			start: 0,
			end: entry.size - 1,
			totalSize: entry.size,
			headers: {
				"Content-Type": contentType,
				"Content-Length": String(entry.size),
				"Accept-Ranges": "bytes",
				"Cache-Control": "private, max-age=3600",
			},
		};
	};

	const fetchUpstream = async (stream: ResolvedStream, rangeHeader: string | undefined): Promise<Response | null> => {
		try {
			await waitForStreamAvailability(stream.availableAt);
			const range = await upstreamRange(rangeHeader, stream.url, stream.headers, stream.contentLength);
			const reqHeaders = range ? { ...stream.headers, Range: range } : stream.headers;
			let upstream = await fetch(stream.url, { headers: reqHeaders, signal: AbortSignal.timeout(20_000) });
			if (upstream.status === 403 && stream.availableAt && Date.now() - stream.availableAt < 5_000) {
				void upstream.body?.cancel();
				await new Promise<void>(resolve => setTimeout(resolve, 1_500));
				upstream = await fetch(stream.url, { headers: reqHeaders, signal: AbortSignal.timeout(20_000) });
			}
			if (!isPlayableAudioResponse(upstream)) {
				recordError(`upstream ${upstream.status} (${upstream.headers.get("content-type") || "no-ct"})`);
				void upstream.body?.cancel();
				return null;
			}
			return upstream;
		} catch (err) {
			recordError(`upstream: ${err instanceof Error ? err.message : String(err)}`);
			return null;
		}
	};

	const buildStreamResponse = (upstream: Response, fallbackContentType: string): PlaybackResult => {
		const headers: Record<string, string> = {};
		for (const name of ["content-type", "content-length", "content-range", "accept-ranges"]) {
			const v = upstream.headers.get(name);
			if (v) headers[name] = v;
		}
		if (!headers["content-type"]) headers["content-type"] = fallbackContentType;
		if (!headers["accept-ranges"]) headers["accept-ranges"] = "bytes";
		headers["cache-control"] = "private, max-age=3600";
		return {
			kind: "stream",
			status: upstream.status,
			body: upstream.body!,
			headers,
		};
	};

	const handlePlayback = async (req: PlaybackRequest): Promise<PlaybackResult> => {
		const { cacheKey, candidates, title, artist } = await resolveTrackCandidates(req);

		// 1. Instant local disk cache hit (unless caller explicitly asked for a fresh bypass).
		if (!req.fresh) {
			for (const vid of candidates.slice(0, 2)) {
				const hit = await diskCache.get(vid);
				if (hit) {
					if (req.warm) return { kind: "warmed" };
					cacheSetLru(trackWorkingVideoCache, cacheKey, vid);
					return serveDiskEntry(hit, req.range);
				}
			}
			const scKey = `sc_${cacheKey}`;
			const scHit = await diskCache.get(scKey);
			if (scHit) {
				if (req.warm) return { kind: "warmed" };
				return serveDiskEntry(scHit, req.range);
			}
		}

		// Filter out recently failed videoIds first, but keep them as a last resort if everything failed.
		const freshCandidates = candidates.filter(v => !isRecentlyFailed(v));
		const tryList = (freshCandidates.length ? freshCandidates : candidates).slice(0, 2);

		if (req.warm) {
			if (isYoutubeCooledDown()) return { kind: "warmed" };
			for (const vid of tryList.slice(0, 1)) {
				try {
					const resolved = await resolveStreamForVideo(vid, false);
					cacheSetLru(trackWorkingVideoCache, cacheKey, vid);
					diskCache.fillInBackground(vid, resolved);
					return { kind: "warmed" };
				} catch {
					markFailed(vid);
				}
			}
			return { kind: "warmed" };
		}

		// 2. Try ranked YouTube candidates (up to 2) unless YouTube is currently in bot-block cooldown.
		let lastErr: unknown = null;
		if (!isYoutubeCooledDown()) {
			for (let i = 0; i < tryList.length; i++) {
				const vid = tryList[i];
				if (i > 0) counters.failovers++;
				try {
					let resolved = await resolveStreamForVideo(vid, Boolean(req.fresh && i === 0));
					let upstream = await fetchUpstream(resolved, req.range);
					if (!upstream) {
						// If Innertube returned a CDN URL that upstream rejected (e.g. 403 on datacenter IP),
						// fall through directly to yt-dlp rather than retrying Innertube again; otherwise
						// refresh an expired cached URL once before moving to the next candidate.
						const fallbackToYtDlp = resolved.source === "innertube";
						if (fallbackToYtDlp || !req.fresh) {
							streamUrlCache.delete(vid);
							resolved = await resolveStreamForVideo(vid, true, fallbackToYtDlp);
							upstream = await fetchUpstream(resolved, req.range);
						}
					}
					if (!upstream) {
						markFailed(vid);
						if (trackWorkingVideoCache.get(cacheKey) === vid) trackWorkingVideoCache.delete(cacheKey);
						continue;
					}
					cacheSetLru(trackWorkingVideoCache, cacheKey, vid);
					// Fill disk cache in background so subsequent seeks/replays/listeners hit local disk.
					diskCache.fillInBackground(vid, resolved);
					return buildStreamResponse(upstream, resolved.contentType);
				} catch (err) {
					lastErr = err;
					if ((err as { busy?: boolean })?.busy) {
						return { kind: "error", status: 503, message: "The music server is busy, try again in a moment" };
					}
					markFailed(vid);
					if (trackWorkingVideoCache.get(cacheKey) === vid) trackWorkingVideoCache.delete(cacheKey);
					if ((err as { botBlocked?: boolean })?.botBlocked) break;
				}
			}
		} else {
			lastErr = new Error("YouTube is temporarily rate-limiting this server");
		}

		// 3. Cross-source fallback: SoundCloud progressive HTTP audio.
		if (title && artist) {
			counters.failovers++;
			const sc = await resolveViaSoundCloud(title, artist, req.duration);
			if (sc) {
				const upstream = await fetchUpstream(sc, req.range);
				if (upstream) {
					diskCache.fillInBackground(`sc_${cacheKey}`, sc);
					return buildStreamResponse(upstream, sc.contentType);
				}
			}
		}

		if (!candidates.length && !title) {
			return { kind: "error", status: 404, message: "Could not resolve track" };
		}
		const msg = lastErr instanceof Error ? lastErr.message : "Could not load audio stream";
		return { kind: "error", status: 502, message: msg };
	};

	return {
		handlePlayback,
		stats: () => ({
			videos: trackCandidatesCache.size,
			streams: streamUrlCache.size,
			disk: diskCache.stats(),
			hits: { ...counters },
			ytDlp: ytDlpSource,
			hasProxy: Boolean(proxyUrl),
			hasCookies: Boolean(cookiesFile),
			youtubeBlocked: isYoutubeCooledDown(),
			lastError,
		}),
	};
}

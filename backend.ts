import { createServer, type IncomingMessage } from "node:http";
import dns from "node:dns";
import { type Context, Hono, type Next } from "hono";
import { getRequestListener } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { cors } from "hono/cors";
import config from "dotenv";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { version } from "./package.json";
import { holyWisp } from "holywisp";
import { create as createYoutubeDl } from "youtube-dl-exec";
import { cloakMiddleware, isDecoyHost } from "./src/server/cloak-routing";
import { AD_FRAME_PATH, adHostname, clientRealIp, injectAdTag, renderAdFrameHtml } from "./src/server/ad-tag";
import { getPost, listPosts, renderBlogIndex, renderBlogNotFound, renderBlogPostPage } from "./src/server/blog";
import { type LegalPage, renderLegalPage } from "./src/server/legal";
import { acceptedRelayPath, injectClientConfig, RELAY_OPTIONS, relayPath } from "./src/server/relay-gate";
import { chatPath, chatUpgrade, proxyChat } from "./src/server/chat-relay";
import { ensureSeedCookie, sealApiResponses } from "./src/server/api-crypto";
import { rankAlbums, rankArtists, rankTracks } from "./src/server/music-rank";
import { artistBanner, artistBio, artistTopTracks, buildRadio, findDeezerArtist, relatedArtists, searchDeezerTracks } from "./src/server/music-radio";
import { artistStats, lastfmKey, trackPlays } from "./src/server/music-stats";
import { accountsPool, getAccountsApp, initAccounts } from "./src/server/accounts";
import { startDiscordBot } from "./src/server/discord-bot";
import { artistExtras } from "./src/server/artist-extras";
import { albumInfo, songCredits, songInfo } from "./src/server/song-info";
import { findMusicVideo, findYoutubeMatch, isExplicitEdition, playbackHints } from "./src/server/youtube-match";
import { upstreamRange } from "./src/server/stream-range";
import { FILTER_LISTS, getFilterList, isFilterListId, type FilterListId } from "./src/server/filter-lists";
import { SsrLoader } from "./src/components/SsrLoader";

export function fsrv() {
	config.config();
	// yt-dlp resolves googlevideo URLs IP-locked with forceIpv4; node's fetch must
	// connect from the same family or the CDN resets the stream mid-transfer.
	dns.setDefaultResultOrder("ipv4first");
	const __filename = fileURLToPath(import.meta.url);
	const __dirname = path.dirname(__filename);

	console.log("Starting Fracital...");
	const app = new Hono();

	const port = Number.parseInt(process.env.PORT || "8080", 10);

	app.use(
		"*",
		cors({
			origin: `http://localhost:${port}`,
			allowMethods: ["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE"],
			credentials: true,
		}),
	);

	// ============================================================
	// Fracital Accounts (/api/auth, /api/me)
	// ============================================================
	// Seal JSON API responses for negotiating clients (cryptoFetch) and mint the
	// per-session seed cookie. Mounts ahead of every API route.
	app.use("/api/*", sealApiResponses());
	void initAccounts();
	startDiscordBot();
	app.route("/", getAccountsApp());

	// ============================================================
	// Music API
	// ============================================================
	const ytDlpPath = process.env.YT_DLP_PATH || "yt-dlp";
	const youtubeDl = createYoutubeDl(ytDlpPath);
	const videoIdPattern = /^[A-Za-z0-9_-]{11}$/;
	const trackToVideoCache = new Map<string, string>();
	const streamUrlCache = new Map<string, { url: string; at: number }>();
	const STREAM_URL_TTL = 15 * 60_000;
	/** The caches keep their newest entries: their keys come from requests (any video id, any title/artist hint). */
	const MAX_CACHED = 5000;
	const cacheSet = <K, V>(map: Map<K, V>, key: K, value: V) => {
		map.delete(key);
		map.set(key, value);
		while (map.size > MAX_CACHED) map.delete(map.keys().next().value as K);
	};

	/** Each yt-dlp run is a Python process: this many at once, a short line after them, and "busy" past that. */
	const YT_DLP_MAX = 4;
	const YT_DLP_WAITING_MAX = 64;
	let ytDlpRunning = 0;
	const ytDlpWaiting: (() => void)[] = [];
	const ytDlpSlot = async <T>(run: () => Promise<T>): Promise<T> => {
		if (ytDlpRunning < YT_DLP_MAX) ytDlpRunning++;
		else if (ytDlpWaiting.length >= YT_DLP_WAITING_MAX) throw Object.assign(new Error("The music server is busy, try again in a moment"), { busy: true });
		// A finished run hands its slot straight to the next in line, so the count never goes over.
		else await new Promise<void>(resolve => ytDlpWaiting.push(resolve));
		try {
			return await run();
		} finally {
			const next = ytDlpWaiting.shift();
			if (next) next();
			else ytDlpRunning--;
		}
	};

	/** A video's audio stream URL: cached for a while, and one yt-dlp run per video however many ask at once. */
	const resolvingStreams = new Map<string, Promise<string>>();
	const streamUrlFor = (videoId: string, fresh = false): Promise<string> => {
		const cached = fresh ? undefined : streamUrlCache.get(videoId);
		if (cached && Date.now() - cached.at < STREAM_URL_TTL) return Promise.resolve(cached.url);
		const pending = resolvingStreams.get(videoId);
		if (pending) return pending;
		const run = ytDlpSlot(async () => {
			const result = (await youtubeDl(`https://www.youtube.com/watch?v=${videoId}`, { format: "bestaudio/best", getUrl: true, forceIpv4: true }, { timeout: 20_000 })) as unknown as string;
			const url = String(result).trim().split("\n")[0];
			if (!url.startsWith("http")) throw new Error("yt-dlp failed");
			cacheSet(streamUrlCache, videoId, { url, at: Date.now() });
			return url;
		}).finally(() => resolvingStreams.delete(videoId));
		resolvingStreams.set(videoId, run);
		return run;
	};

	const artworkHd = (url: string | undefined) => (url || "").replace(/\d+x\d+bb/, "600x600bb");
	// iTunes marks singles and EPs with a title suffix.
	const albumType = (title: string | undefined): "album" | "single" | "ep" => (/ - single$/i.test(title || "") ? "single" : / - ep$/i.test(title || "") ? "ep" : "album");

	// Cache whether js.rev.iq/<host> is onboarded (200) so un-onboarded cloak domains
	// load the STomp ad frame under fracit.al instead of hitting 404/ERR_FAILED.
	const revHostCache = new Map<string, { ok: boolean; at: number; ttl: number }>();
	const revHostInFlight = new Map<string, Promise<string>>();
	const REV_HOST_TTL = 10 * 60_000;
	const REV_HOST_ERR_TTL = 30_000;
	const resolveRevHost = async (rawHost: string): Promise<string> => {
		const host = adHostname(rawHost);
		if (!host || host === "fracit.al") return "fracit.al";
		const cached = revHostCache.get(host);
		if (cached && Date.now() - cached.at < cached.ttl) return cached.ok ? host : "fracit.al";
		const existing = revHostInFlight.get(host);
		if (existing) return existing;
		const run = (async () => {
			try {
				const res = await fetch(`https://js.rev.iq/${host}`, { method: "HEAD", signal: AbortSignal.timeout(3000) });
				const ok = res.ok;
				const ttl = res.status >= 500 ? REV_HOST_ERR_TTL : REV_HOST_TTL;
				cacheSet(revHostCache, host, { ok, at: Date.now(), ttl }, 256);
				return ok ? host : "fracit.al";
			} catch {
				cacheSet(revHostCache, host, { ok: false, at: Date.now(), ttl: REV_HOST_ERR_TTL }, 256);
				return "fracit.al";
			}
		})().finally(() => revHostInFlight.delete(host));
		revHostInFlight.set(host, run);
		return run;
	};

	// The GPT rewarded ad unit, the client's real IP, and the active RevIQ host for STomp ad frames.
	// Served under both the neutral /api/v/cfg path (avoids EasyList /ads/ rules) and /api/ads/config.
	const adsConfigHandler = async (c: Context) => {
		c.header("Cache-Control", "no-store");
		const incoming = (c.env as { incoming?: IncomingMessage } | undefined)?.incoming;
		const ip = clientRealIp(c.req.raw.headers, incoming?.socket?.remoteAddress) || null;
		const rawHost = c.req.header("x-forwarded-host") || c.req.header("host") || "";
		const adHost = await resolveRevHost(rawHost);
		return c.json({ rewarded: process.env.REWARDED_AD_UNIT?.trim() || null, ip, adHost });
	};
	app.get("/api/v/cfg", adsConfigHandler);
	app.get("/api/ads/config", adsConfigHandler);

	// Minimal ad frame loaded inside the STomp ad controller (ahead of cloak routing so decoy hosts reach it too).
	app.get(AD_FRAME_PATH, async c => {
		c.header("Cache-Control", "no-store");
		c.header("X-Robots-Tag", "noindex, nofollow");
		const rawHost = c.req.header("x-forwarded-host") || c.req.header("host") || "";
		const host = await resolveRevHost(rawHost);
		return c.html(
			renderAdFrameHtml(host, {
				rewardedUnit: process.env.REWARDED_AD_UNIT?.trim() || null,
				slot: c.req.query("slot") || null,
				fallbackKey: c.req.query("fb") || null,
				fallbackWidth: Number(c.req.query("w")) || null,
				fallbackHeight: Number(c.req.query("h")) || null,
				maxWidth: Number(c.req.query("mw")) || null,
				frameTag: c.req.query("t") || null,
			}),
		);
	});

	// The ad blocker extension's filter lists: their current versions, then each list (sealed like all /api JSON).
	app.get("/api/extensions/filters", async c => {
		const ids = Object.keys(FILTER_LISTS) as FilterListId[];
		const lists = await Promise.all(
			ids.map(async id => ({
				id,
				version: await getFilterList(id).then(
					list => list.version,
					() => null,
				),
			})),
		);
		return c.json({ lists });
	});
	app.get("/api/extensions/filters/:id", async c => {
		const id = c.req.param("id");
		if (!isFilterListId(id)) return c.json({ error: "unknown list" }, 404);
		try {
			const list = await getFilterList(id);
			return c.json({ id, version: list.version, text: list.text });
		} catch {
			return c.json({ error: "list unavailable" }, 502);
		}
	});

	// Social links + gallery photos for the artist page hero (loaded after the page).
	app.get("/api/music/artist-extras", async c => {
		const name = c.req.query("name")?.trim();
		if (!name) return c.json({ error: "name is required" }, 400);
		c.header("Cache-Control", "public, max-age=3600");
		return c.json(await artistExtras(name));
	});

	// Now Playing: release date, and credits (loaded when the Credits panel opens).
	app.get("/api/music/song-info", async c => {
		const title = c.req.query("title")?.trim();
		const artist = c.req.query("artist")?.trim();
		if (!title || !artist) return c.json({ error: "title and artist are required" }, 400);
		c.header("Cache-Control", "public, max-age=3600");
		return c.json(await songInfo(title, artist, c.req.query("albumId")?.trim() || undefined));
	});
	app.get("/api/music/album-info", async c => {
		const title = c.req.query("title")?.trim();
		const artist = c.req.query("artist")?.trim();
		if (!title || !artist) return c.json({ error: "title and artist are required" }, 400);
		const info = await albumInfo(c.req.query("id")?.trim() || undefined, title, artist, Number(c.req.query("tracks")) || undefined);
		c.header("Cache-Control", info.partial ? "no-store" : "public, max-age=3600");
		return c.json(info);
	});
	app.get("/api/music/song-credits", async c => {
		const title = c.req.query("title")?.trim();
		const artist = c.req.query("artist")?.trim();
		if (!title || !artist) return c.json({ error: "title and artist are required" }, 400);
		const credits = await songCredits(title, artist);
		c.header("Cache-Control", credits.partial ? "no-store" : "public, max-age=3600");
		return c.json(credits);
	});

	// Now Playing's Video mode: the song's official music video (a YouTube id to embed), if it has one.
	app.get("/api/music/music-video", async c => {
		const title = c.req.query("title")?.trim();
		const artist = c.req.query("artist")?.trim();
		if (!title || !artist) return c.json({ error: "title and artist are required" }, 400);
		const video = await findMusicVideo({ title, artist });
		c.header("Cache-Control", "public, max-age=3600");
		return c.json({ videoId: video?.videoId ?? null, seconds: video?.seconds ?? null });
	});

	// A song's total YouTube streams across its official uploads.
	app.get("/api/music/plays", async c => {
		const title = c.req.query("title")?.trim();
		const artist = c.req.query("artist")?.trim();
		if (!title || !artist) return c.json({ error: "title and artist are required" }, 400);
		const stats = await trackPlays(title, artist);
		// Only cache hits, so a miss (e.g. before a Last.fm key is added) can be retried.
		c.header("Cache-Control", stats ? "public, max-age=3600" : "no-store");
		return c.json({ plays: stats?.plays ?? null, uploads: stats?.uploads ?? null, official: stats?.official ?? null, source: stats?.source ?? null });
	});

	app.get("/api/music/health", c => c.json({ status: "ok", lastfm: !!lastfmKey(), caches: { videos: trackToVideoCache.size, streams: streamUrlCache.size } }));

	// Radio: a seeded, variety-tunable mix built from Deezer's artist graph.
	app.get("/api/music/radio", async c => {
		const artist = c.req.query("artist")?.trim();
		if (!artist) return c.json({ error: "artist is required" }, 400);
		try {
			const mix = await buildRadio(
				{
					artist,
					title: c.req.query("title")?.trim() || undefined,
					variety: Number(c.req.query("variety")) || 40,
					limit: Math.min(Number(c.req.query("limit")) || 25, 50),
				},
				"/api/music",
			);
			if (!mix) return c.json({ error: "Artist not found" }, 404);
			return c.json(mix);
		} catch (err: any) {
			return c.json({ error: err.message }, 502);
		}
	});

	app.get("/api/music/search", async c => {
		const q = c.req.query("q")?.trim();
		if (!q) return c.json({ tracks: [], albums: [], artists: [] });
		// brief=1 (the omnibox, typing speed): a few songs and their artists, no album query and no artist pictures.
		const brief = c.req.query("brief") === "1";
		const limit = Math.min(Number(c.req.query("limit")) || 24, brief ? 8 : 50);
		try {
			// Query songs, albums and artists in parallel for full search coverage.
			const term = encodeURIComponent(q);
			const skip = Promise.resolve(null);
			const [songRes, albumRes, artistRes, deezerTracks] = await Promise.all([
				fetch(`https://itunes.apple.com/search?term=${term}&entity=song&limit=${limit}&country=US`, { headers: { Accept: "application/json" } }),
				brief ? skip : fetch(`https://itunes.apple.com/search?term=${term}&entity=album&limit=12&country=US`, { headers: { Accept: "application/json" } }),
				brief ? skip : fetch(`https://itunes.apple.com/search?term=${term}&entity=musicArtist&limit=6&country=US`, { headers: { Accept: "application/json" } }),
				// Deezer's catalog too: what iTunes lacks or buries under covers (ranking merges the two).
				searchDeezerTracks(q, "/api/music", brief ? 8 : 25).catch(() => []),
			]);
			if (!songRes.ok) throw new Error(`iTunes ${songRes.status}`);
			const songCatalog = (await songRes.json()) as { results?: any[] };
			const albumCatalog = albumRes?.ok ? ((await albumRes.json()) as { results?: any[] }) : { results: [] };
			const artistCatalog = artistRes?.ok ? ((await artistRes.json()) as { results?: any[] }) : { results: [] };
			const candidates = (songCatalog.results || []).filter((i: any) => i.wrapperType === "track" && i.kind === "song" && i.trackName && i.artistName);
			// YouTube resolution is deferred to playback time so search responds instantly.
			const tracks = candidates.map((item: any) => ({
				id: String(item.trackId),
				title: item.trackName,
				artist: item.artistName,
				artistId: item.artistId ? String(item.artistId) : undefined,
				album: item.collectionName || undefined,
				albumId: item.collectionId ? String(item.collectionId) : undefined,
				duration: Math.round((item.trackTimeMillis || 0) / 1000),
				artwork: artworkHd(item.artworkUrl100),
				// Title/artist hints let playback resolve YouTube without another iTunes lookup.
				streamUrl: `/api/music/playback/${item.trackId}?${playbackHints({ preview: item.previewUrl, title: item.trackName || "", artist: item.artistName || "", explicit: isExplicitEdition(item.trackExplicitness), duration: (item.trackTimeMillis || 0) / 1000 })}`,
				previewUrl: item.previewUrl || "",
				explicit: isExplicitEdition(item.trackExplicitness),
			}));
			const albums = (albumCatalog.results || [])
				.filter((r: any) => r.wrapperType === "collection" && r.collectionName)
				.map((r: any) => ({
					id: String(r.collectionId),
					title: r.collectionName,
					artist: r.artistName || "",
					artistId: r.artistId ? String(r.artistId) : undefined,
					artwork: artworkHd(r.artworkUrl100),
					trackCount: r.trackCount,
					releaseDate: r.releaseDate,
					type: albumType(r.collectionName),
				}));
			// Profile pictures come from Deezer (cached); iTunes has none. Brief: the songs' own artists, no pictures.
			const artists = brief
				? [...new Map(tracks.filter((t: any) => t.artistId).map((t: any) => [t.artistId, { id: t.artistId as string, name: t.artist as string, picture: "" }])).values()].slice(0, 3)
				: await Promise.all(
						(artistCatalog.results || [])
							.filter((r: any) => r.artistId && r.artistName)
							// iTunes lists the same artist more than once (regional and compilation entries under other ids);
							// one per name, the first (its best-ranked) kept.
							.filter((r: any, i: number, all: any[]) => all.findIndex((o: any) => String(o.artistName).trim().toLowerCase() === String(r.artistName).trim().toLowerCase()) === i)
							.slice(0, 6)
							.map(async (r: any) => {
								const dz = await findDeezerArtist(r.artistName).catch(() => null);
								return { id: String(r.artistId), name: r.artistName, picture: dz?.picture_big || dz?.picture_medium || "" };
							}),
					);
			return c.json({ tracks: rankTracks(q, [...tracks, ...deezerTracks]), albums: rankAlbums(q, albums), artists: rankArtists(q, artists) });
		} catch (err: any) {
			return c.json({ error: err.message }, 502);
		}
	});

	app.get("/api/music/album/:id", async c => {
		const id = c.req.param("id");
		try {
			const ir = await fetch(`https://itunes.apple.com/lookup?id=${encodeURIComponent(id)}&entity=song`, { headers: { Accept: "application/json" } });
			if (!ir.ok) throw new Error(`iTunes ${ir.status}`);
			const catalog = (await ir.json()) as { results?: any[] };
			const results = catalog.results || [];
			const col = results.find((r: any) => r.wrapperType === "collection");
			const songs = results.filter((r: any) => r.wrapperType === "track" && r.kind === "song");
			const album = col
				? { id: String(col.collectionId), title: col.collectionName, artist: col.artistName, artistId: col.artistId ? String(col.artistId) : undefined, artwork: artworkHd(col.artworkUrl100), trackCount: col.trackCount, releaseDate: col.releaseDate, type: albumType(col.collectionName) }
				: { id, title: "Album", artist: "", artwork: "" };
			const tracks = songs.map((item: any) => ({
				id: String(item.trackId),
				title: item.trackName || "Unknown",
				artist: item.artistName || "",
				album: item.collectionName || album.title,
				albumId: String(item.collectionId || id),
				duration: Math.round((item.trackTimeMillis || 0) / 1000),
				artwork: artworkHd(item.artworkUrl100) || album.artwork,
				streamUrl: `/api/music/playback/${item.trackId}?${playbackHints({ preview: item.previewUrl, title: item.trackName || "", artist: item.artistName || "", explicit: isExplicitEdition(item.trackExplicitness), duration: (item.trackTimeMillis || 0) / 1000 })}`,
				previewUrl: item.previewUrl || "",
				explicit: isExplicitEdition(item.trackExplicitness),
			}));
			return c.json({ album, tracks });
		} catch (err: any) {
			return c.json({ error: err.message }, 502);
		}
	});

	app.get("/api/music/artist/:id", async c => {
		const id = c.req.param("id");
		try {
			const [sr, ar] = await Promise.all([
				fetch(`https://itunes.apple.com/lookup?id=${id}&entity=song&limit=25`, { headers: { Accept: "application/json" } }),
				// 200 is the lookup API's maximum — the artist's entire discography.
				fetch(`https://itunes.apple.com/lookup?id=${id}&entity=album&limit=200`, { headers: { Accept: "application/json" } }),
			]);
			const sd = (await sr.json()) as { results?: any[] };
			const ad = (await ar.json()) as { results?: any[] };
			const rec = (sd.results || [])[0] || (ad.results || [])[0];
			const artistName = rec?.artistName || "Unknown";
			const known = artistName !== "Unknown";
			const [banner, bio, similar, ranked, dzArtist] = await Promise.all([
				known ? artistBanner(artistName) : Promise.resolve(""),
				known ? artistBio(artistName).catch(() => "") : Promise.resolve(""),
				known ? relatedArtists(artistName).catch(() => []) : Promise.resolve([]),
				// Top tracks ranked by real streaming popularity (Deezer rank); iTunes order is the fallback.
				known ? artistTopTracks(artistName, "/api/music", 20).catch(() => []) : Promise.resolve([]),
				known ? findDeezerArtist(artistName).catch(() => null) : Promise.resolve(null),
			]);
			const artist = { id: String(rec?.artistId || id), name: artistName, picture: banner || artworkHd(rec?.artistId ? rec?.artworkUrl100 : ""), banner, bio, fans: dzArtist?.nb_fan };
			const tracks =
				ranked.length > 0
					? ranked
					: (sd.results || [])
							.filter((r: any) => r.wrapperType === "track" && r.kind === "song")
							.map((item: any) => ({
								id: String(item.trackId),
								title: item.trackName,
								artist: item.artistName,
								album: item.collectionName,
								albumId: item.collectionId ? String(item.collectionId) : undefined,
								duration: Math.round((item.trackTimeMillis || 0) / 1000),
								artwork: artworkHd(item.artworkUrl100),
								streamUrl: `/api/music/playback/${item.trackId}?${playbackHints({ preview: item.previewUrl, title: item.trackName || "", artist: item.artistName || "", explicit: isExplicitEdition(item.trackExplicitness), duration: (item.trackTimeMillis || 0) / 1000 })}`,
								previewUrl: item.previewUrl || "",
								explicit: isExplicitEdition(item.trackExplicitness),
							}));
			const albums = (ad.results || [])
				.filter((r: any) => r.wrapperType === "collection")
				.map((r: any) => ({
					id: String(r.collectionId),
					title: r.collectionName,
					artist: r.artistName,
					artwork: artworkHd(r.artworkUrl100),
					trackCount: r.trackCount,
					releaseDate: r.releaseDate,
					type: albumType(r.collectionName),
					explicit: isExplicitEdition(r.collectionExplicitness),
				}))
				.sort((a: any, b: any) => new Date(b.releaseDate || 0).getTime() - new Date(a.releaseDate || 0).getTime());
			// Last.fm listener counts (no-op without LASTFM_API_KEY).
			const [mainStats, ...similarStats] = await Promise.all([artistStats(artistName), ...similar.map(s => artistStats(s.name))]);
			return c.json({
				artist: { ...artist, listeners: mainStats?.listeners, scrobbles: mainStats?.plays },
				similar: similar.map((s, i) => ({ ...s, listeners: similarStats[i]?.listeners })),
				tracks,
				albums,
			});
		} catch (err: any) {
			return c.json({ error: err.message }, 502);
		}
	});

	// Real Apple Music most-played chart, resolved to full tracks and cached.
	let chartsCache: { at: number; payload: unknown } | null = null;
	const CHARTS_TTL = 30 * 60_000;

	app.get("/api/music/charts", async c => {
		const limit = Math.min(Number(c.req.query("limit")) || 25, 50);
		try {
			if (chartsCache && Date.now() - chartsCache.at < CHARTS_TTL) return c.json(chartsCache.payload as object);

			const feed = (await (await fetch(`https://rss.marketingtools.apple.com/api/v2/us/music/most-played/${limit}/songs.json`, { headers: { Accept: "application/json" } })).json()) as { feed?: { results?: { id: string }[] } };
			const ids = (feed.feed?.results || []).map(r => r.id).filter(Boolean);
			if (ids.length === 0) throw new Error("Empty charts feed");

			const lookup = (await (await fetch(`https://itunes.apple.com/lookup?id=${ids.join(",")}&entity=song`, { headers: { Accept: "application/json" } })).json()) as { results?: any[] };
			const byId = new Map((lookup.results || []).filter((r: any) => r.wrapperType === "track").map((r: any) => [String(r.trackId), r]));

			const albumMap = new Map<string, any>();
			// Keep the feed's chart order, not the lookup's.
			const tracks = ids
				.map(id => byId.get(id))
				.filter((item: any) => item?.trackName && item?.artistName)
				.map((item: any) => {
					if (item.collectionId && !albumMap.has(String(item.collectionId))) albumMap.set(String(item.collectionId), { id: String(item.collectionId), title: item.collectionName, artist: item.artistName, artwork: artworkHd(item.artworkUrl100) });
					return {
						id: String(item.trackId),
						title: item.trackName,
						artist: item.artistName,
						artistId: item.artistId ? String(item.artistId) : undefined,
						album: item.collectionName,
						albumId: item.collectionId ? String(item.collectionId) : undefined,
						duration: Math.round((item.trackTimeMillis || 0) / 1000),
						artwork: artworkHd(item.artworkUrl100),
						streamUrl: `/api/music/playback/${item.trackId}?${playbackHints({ preview: item.previewUrl, title: item.trackName || "", artist: item.artistName || "", explicit: isExplicitEdition(item.trackExplicitness), duration: (item.trackTimeMillis || 0) / 1000 })}`,
						previewUrl: item.previewUrl || "",
						explicit: isExplicitEdition(item.trackExplicitness),
					};
				});

			const payload = { tracks, albums: [...albumMap.values()].slice(0, 12) };
			chartsCache = { at: Date.now(), payload };
			return c.json(payload);
		} catch (err: any) {
			return c.json({ error: err.message }, 502);
		}
	});

	app.get("/api/music/playback/:id", async c => {
		const id = c.req.param("id");
		const titleHint = c.req.query("title") || "";
		const artistHint = c.req.query("artist") || "";
		const explicitHint = c.req.query("explicit") === "1";
		const durationHint = Number(c.req.query("dur")) || undefined;
		const warm = c.req.query("warm") === "1";

		let videoId: string | null = null;
		if (videoIdPattern.test(id)) {
			videoId = id;
		}
		// Numeric catalog ids, or lfm-<hash> for Last.fm songs that resolve via the title/artist hints.
		else if (/^(\d+|lfm-[a-f0-9]+)$/.test(id)) {
			const cacheKey = titleHint && artistHint ? `${id}|${artistHint}|${titleHint}`.toLowerCase() : id;
			videoId = trackToVideoCache.get(cacheKey) || null;
			if (!videoId) {
				let t = titleHint,
					a = artistHint;
				if (!t || !a) {
					try {
						const lr = await fetch(`https://itunes.apple.com/lookup?id=${id}&entity=song`);
						const ld = (await lr.json()) as { results?: any[] };
						const tr = ld.results?.find((r: any) => r.wrapperType === "track");
						if (tr) {
							t = t || tr.trackName;
							a = a || tr.artistName;
						}
					} catch {}
				}
				if (t && a) {
					videoId = await findYoutubeMatch({ title: t, artist: a, explicit: explicitHint, duration: durationHint });
					if (videoId) cacheSet(trackToVideoCache, cacheKey, videoId);
				}
			}
		}

		// Never substitute the 30-second store preview: the player reports the song as unplayable instead.
		if (!videoId) return c.json({ error: "Could not resolve track" }, 404);

		if (warm) {
			await streamUrlFor(videoId).catch(() => undefined);
			return c.body(null, 204);
		}

		try {
			const resolveStream = (fresh: boolean) => streamUrlFor(videoId, fresh);

			const base: Record<string, string> = { "User-Agent": "Mozilla/5.0", Referer: "https://www.youtube.com/" };
			const withRange = async (url: string) => {
				const range = await upstreamRange(c.req.header("range"), url, base);
				return range ? { ...base, Range: range } : base;
			};

			// A cached googlevideo URL can expire or be IP-bound; retry once with a fresh resolution.
			const cachedUrl = await resolveStream(false);
			let upstream = await fetch(cachedUrl, { headers: await withRange(cachedUrl) }).catch(() => null);
			if (!upstream || !upstream.ok || !upstream.body) {
				const freshUrl = await resolveStream(true);
				upstream = await fetch(freshUrl, { headers: await withRange(freshUrl) });
			}
			if (!upstream.ok || !upstream.body) throw new Error(`Upstream ${upstream.status}`);

			// Pass the audio straight through with the real content-type and status —
			// Hono's stream() helper would default everything to text/plain + 200,
			// which browsers reject as an unsupported media source.
			const respHeaders = new Headers();
			for (const name of ["content-type", "content-length", "content-range", "accept-ranges"]) {
				const v = upstream.headers.get(name);
				if (v) respHeaders.set(name, v);
			}
			if (!respHeaders.has("content-type")) respHeaders.set("content-type", "audio/webm");
			respHeaders.set("Cache-Control", "private, max-age=3600");

			return new Response(upstream.body, { status: upstream.status, headers: respHeaders });
		} catch (err: any) {
			return c.json({ error: err.message }, err?.busy ? 503 : 502);
		}
	});

	// ============================================================

	// The community chat (about:chat, chat-relay.ts): holt's chatbox under the keyed chat path, on every
	// host. Ahead of the cloak routing, so a decoy host reaches it too once the app is open there.
	const chatBase = chatPath();
	if (chatBase) app.all(`${chatBase}*`, proxyChat);

	// Cloak routing: hosts with a folder in ../cloaks-fracital get their decoy
	// site with the uncloak script injected. The real app only becomes
	// reachable through /1.html after Ctrl+E — nothing client-side loads on a
	// plain page load. Unknown hosts fall through to the app as normal.
	app.use(
		"*",
		cloakMiddleware({
			distDir: path.join(__dirname, "dist"),
		}),
	);

	// Terms of Service and Privacy Policy (src/server/legal.ts). Never on a decoy host.
	const legal = (page: LegalPage) => (c: Context, next: Next) => {
		if (isDecoyHost(c.req.header("x-forwarded-host") || c.req.header("host") || "")) return next();
		c.header("Cache-Control", "public, max-age=300");
		return c.html(renderLegalPage(page));
	};
	app.get("/tos", legal("tos"));
	app.get("/privacy", legal("privacy"));
	app.get("/terms", (c, next) => (isDecoyHost(c.req.header("x-forwarded-host") || c.req.header("host") || "") ? next() : c.redirect("/tos", 301)));
	// The blog (src/server/blog.ts): files in content/blog plus posts published from the admin dashboard. Never on a decoy host.
	app.get("/blog", async (c, next) => {
		if (isDecoyHost(c.req.header("x-forwarded-host") || c.req.header("host") || "")) return next();
		c.header("Cache-Control", "public, max-age=300");
		return c.html(renderBlogIndex(await listPosts(await accountsPool())));
	});
	app.get("/blog/:slug", async (c, next) => {
		if (isDecoyHost(c.req.header("x-forwarded-host") || c.req.header("host") || "")) return next();
		const post = await getPost(await accountsPool(), c.req.param("slug"));
		c.header("Cache-Control", "public, max-age=300");
		return post ? c.html(renderBlogPostPage(post)) : c.html(renderBlogNotFound(), 404);
	});

	// Direct hosts: serve the app shell with the client config (relay gate
	// path) injected. Read once at startup; dist/index.html is build output.
	const appShellPath = path.join(__dirname, "dist", "index.html");
	let appShell = "";
	try {
		const loaderMarkup = renderToStaticMarkup(createElement(SsrLoader));
		const builtShell = fs.readFileSync(appShellPath, "utf8").replace(/<div id="root"([^>]*)><\/div>/, `<div id="root"$1>${loaderMarkup}</div>`);
		appShell = injectClientConfig(builtShell);
	} catch {
		console.warn("dist/index.html not found at startup; run npm run build");
	}
	app.on("GET", ["/", "/index.html"], c => {
		if (!appShell) return c.text("Not built", 503);
		ensureSeedCookie(c);
		c.header("Cache-Control", "no-store");
		// Direct-first: key the outer RevIQ tag by hostname; clients blocked from js.rev.iq fall back to STomp /_/v.
		return c.html(injectAdTag(appShell, c.req.header("x-forwarded-host") || c.req.header("host") || ""));
	});

	// Static caching policy: the bundles under /assets/, whose names change
	// with their bytes in every build (src/server/asset-names.ts), are
	// immutable forever, and so are the engines' files whose names carry their
	// build's stamp (/vendor/ctl.<stamp>.js, /vendor/rt/sw.<stamp>.js;
	// vite.config.ts buildStamp): a deploy asks for new names, so no cache can
	// pair a file of the last build with the new ones. Everything else (the
	// rest of vendor/, sw.js, libs/, icons — fixed names that change across
	// deploys) revalidates after 5 minutes so a deploy never sits behind a
	// stale edge cache (Cloudflare held a 4h-old ctl.js once).
	app.use("*", async (c, next) => {
		await next();
		if (c.res.headers.has("Cache-Control")) return; // routes that set their own win
		const p = new URL(c.req.url).pathname;
		if (/^\/assets\/[A-Za-z0-9_-]{6,12}\.[a-z0-9]+$/.test(p)) {
			// A name of a build that is gone answers 404, which must not be kept.
			c.header("Cache-Control", c.res.status === 200 ? "public, max-age=31536000, immutable" : "no-store");
		} else if (p.startsWith("/assets/")) {
			c.header("Cache-Control", "no-store");
		} else if (/^\/vendor\/(?:rt\/)?[^/]+\.[0-9a-f]{8}\.[a-z0-9]+$/.test(p)) {
			// Only a file that is there: a name of a build that is gone answers
			// 404, which must not be kept.
			c.header("Cache-Control", c.res.status === 200 ? "public, max-age=31536000, immutable" : "no-store");
		} else if (/^\/(?:vendor|libs)\//.test(p) || p === "/sw.js" || p.endsWith(".svg")) {
			c.header("Cache-Control", "public, max-age=300, must-revalidate");
		}
	});

	app.use(
		"*",
		serveStatic({
			root: path.join(__dirname, "dist"),
		}),
	);
	// The relay runs as a child process (holyWisp). It does not outlive this
	// one: the wrapper kills it on exit and on SIGINT/SIGTERM/SIGHUP, and if
	// this process is SIGKILLed the server sees its stdin pipe close and stops.
	const wisp = new holyWisp(RELAY_OPTIONS);
	const server = createServer(
		getRequestListener(app.fetch, {
			errorHandler: err => {
				console.error(err);
				return new Response("Internal Server Error", { status: 500 });
			},
		}),
	);
	// OpenResty keeps idle upstream connections to this port for 60 s. Node's
	// default keep-alive (5 s) closed them first, and a request OpenResty sent
	// on one just as Node closed it came back as a 502 ("upstream prematurely
	// closed"). Keep idle connections longer than the proxy does, so the proxy
	// always closes first; headersTimeout has to be above keepAliveTimeout.
	server.keepAliveTimeout = 75_000;
	server.headersTimeout = 76_000;

	// Relay upgrades only on the gated path (legacy /wisp/ when no key is set,
	// e.g. local dev), and the chat's socket under the chat path. Anything else
	// is destroyed without a response.
	const relay = acceptedRelayPath();
	if (!relayPath()) console.warn("WISP_GATE_KEY is not set; relay is on the legacy path");
	server.on("upgrade", (req: IncomingMessage, socket: any, head: Buffer) => {
		if (req.url === relay) {
			wisp.route(req, socket, head);
		} else if (chatUpgrade(req, socket, head)) {
			// The chat's realtime socket, passed through to holt.
		} else {
			socket.destroy();
		}
	});

	// Listen only once the relay answers. A relay that will not start fails the
	// process, so a deploy's health check fails and rolls back.
	wisp.start(1).then(
		() =>
			server.listen(port, () => {
				console.log(`\x1b[38;2;251;116;254mFracital v${version} is running on port ${port}\x1b[0m`);
			}),
		err => {
			console.error(err);
			process.exit(1);
		},
	);

	process.on("SIGINT", () => {
		console.log("\x1b[0m");
		process.exit();
	});
}

fsrv();

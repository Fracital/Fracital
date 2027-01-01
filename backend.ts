import { createServer, type IncomingMessage } from "node:http";
import dns from "node:dns";
import { type Context, Hono, type Next } from "hono";
import { getRequestListener } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { cors } from "hono/cors";
import config from "dotenv";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { version } from "./package.json";
import { holyWisp } from "holywisp";
import { cloakMiddleware, isDecoyHost } from "./src/server/cloak-routing";
import { findSponsorCardImage, parseSponsorCards, toClientSponsorCards } from "./src/server/ad-cards";
import { canonicalSeoHost, createSiteFirewall, FIREWALL_DEV_CONFIRM_PATH, FIREWALL_VERIFY_PATH, firewallDevConfirmHandler, firewallMiddleware, firewallVerifyHandler, injectSeoHead } from "./src/server/firewall";
import { AD_FRAME_PATH, clientRealIp, injectAdTag, renderAdFrameHtml, resolveAdFrameOrigin } from "./src/server/ad-tag";
import { getPost, listPosts, renderBlogIndex, renderBlogNotFound, renderBlogPostPage, renderSitemapXml } from "./src/server/blog";
import { type LegalPage, renderLegalPage } from "./src/server/legal";
import { acceptedRelayPath, injectClientConfig, RELAY_OPTIONS, relayPath } from "./src/server/relay-gate";
import { chatPath, chatUpgrade, proxyChat } from "./src/server/chat-relay";
import { ensureSeedCookie, sealApiResponses } from "./src/server/api-crypto";
import { rankAlbums, rankArtists, rankTracks } from "./src/server/music-rank";
import { artistBanner, artistBio, artistTopTracks, buildRadio, findDeezerArtist, relatedArtists, searchDeezerTracks } from "./src/server/music-radio";
import { artistStats, lastfmKey, trackPlays } from "./src/server/music-stats";
import { accountsPool, getAccountsApp, initAccounts } from "./src/server/accounts";
import { handleBrowserAuthPageRequest } from "./src/server/browser-auth";
import { startDiscordBot } from "./src/server/discord-bot";
import { startCommunityServices } from "./src/server/community/index";
import { artistExtras } from "./src/server/artist-extras";
import { albumInfo, songCredits, songInfo } from "./src/server/song-info";
import { findArtistMusicVideos, findMusicVideo, isExplicitEdition, playbackHints } from "./src/server/youtube-match";
import { createMusicStreamer } from "./src/server/music-stream";
import { FILTER_LISTS, getFilterList, isFilterListId, type FilterListId } from "./src/server/filter-lists";
import { SsrLoader } from "./src/components/SsrLoader";
import { parseBootCookie, SSR_BOOT_STYLE_ID, type BootLayout, type ParsedBootCookie } from "./src/libs/bootCache";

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

	// Upstream health probe for holyWisp's active health checker (always 200, un-gated, no-store).
	app.on(["GET", "HEAD"], "/health", c => {
		c.header("Cache-Control", "no-store");
		if (c.req.method === "HEAD") return c.body(null, 200);
		return c.json({ ok: true }, 200);
	});

	// Lightweight CORS health probe for the SVG loader's mirror race.
	// Mounted before the localhost-only cors() middleware so any origin (including
	// file://, data:, and S3/EC2-hosted index.svg) can verify reachability.
	app.on(["GET", "HEAD", "OPTIONS"], "/api/ping", c => {
		c.header("Access-Control-Allow-Origin", "*");
		c.header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
		c.header("Cache-Control", "no-store");
		if (c.req.method === "OPTIONS") return c.body(null, 204);
		if (c.req.method === "HEAD") return c.body(null, 200);
		return c.json({ ok: true }, 200);
	});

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
	void startCommunityServices();
	app.route("/", getAccountsApp());

	// ============================================================
	// Music API
	// ============================================================
	const musicStreamer = createMusicStreamer();
	const MAX_CACHED = 5000;
	const cacheSet = <K, V>(map: Map<K, V>, key: K, value: V, max = MAX_CACHED) => {
		map.delete(key);
		map.set(key, value);
		while (map.size > max) map.delete(map.keys().next().value as K);
	};

	const artworkHd = (url: string | undefined) => (url || "").replace(/\d+x\d+bb/, "600x600bb");
	// iTunes marks singles and EPs with a title suffix.
	const albumType = (title: string | undefined): "album" | "single" | "ep" => (/ - single$/i.test(title || "") ? "single" : / - ep$/i.test(title || "") ? "ep" : "album");

	// Canonical ad host: all Fracital ad placements run as fracit.al regardless of the outer domain.
	const CANONICAL_AD_HOST = "fracit.al";

	// The GPT rewarded ad unit, the client's real IP, the canonical RevIQ host for STomp ad frames,
	// and the optional cross-origin OOPIF origin (`AD_FRAME_ORIGIN`) for process-isolated display ads.
	// Served under both the neutral /api/v/cfg path (avoids EasyList /ads/ rules) and /api/ads/config.
	const sponsorCards = parseSponsorCards(process.env.SPONSOR_CARDS_JSON);
	const sponsorImageCache = new Map<string, { buf: Buffer; ct: string; at: number }>();
	const SPONSOR_IMG_TTL = 10 * 60_000;
	const SPONSOR_IMG_MAX_BYTES = 2 * 1024 * 1024;

	const adsConfigHandler = async (c: Context) => {
		c.header("Cache-Control", "no-store");
		const incoming = (c.env as { incoming?: IncomingMessage } | undefined)?.incoming;
		const ip = clientRealIp(c.req.raw.headers, incoming?.socket?.remoteAddress) || null;
		const rawHost = c.req.header("x-forwarded-host") || c.req.header("host") || "";
		const proto = (c.req.header("x-forwarded-proto") || "").split(",")[0].trim().toLowerCase() || (/^(?:localhost|127\.0\.0\.1)(?::|$)/i.test(rawHost) ? "http" : "https");
		const frameOrigin = resolveAdFrameOrigin(process.env.AD_FRAME_ORIGIN, rawHost, proto);
		const proxyFallback = process.env.AD_PROXY_FALLBACK !== "0";
		return c.json({ rewarded: process.env.REWARDED_AD_UNIT?.trim() || null, ip, adHost: CANONICAL_AD_HOST, frameOrigin, proxyFallback });
	};
	app.get("/api/v/cfg", adsConfigHandler);
	app.get("/api/ads/config", adsConfigHandler);

	// First-party native sponsor cards (direct sponsors / S2S-ready fallback when external adblockers block RevIQ).
	app.get("/api/v/cards", c => {
		c.header("Cache-Control", "public, max-age=300");
		return c.json({ cards: toClientSponsorCards(sponsorCards) });
	});

	// First-party image proxy for configured sponsor cards so thumbnails never hit third-party ad domains.
	app.get("/api/v/img/:id", async c => {
		const id = c.req.param("id");
		const src = findSponsorCardImage(sponsorCards, id);
		if (!src) return c.body(null, 404);
		const cached = sponsorImageCache.get(id);
		if (cached && Date.now() - cached.at < SPONSOR_IMG_TTL) {
			c.header("Content-Type", cached.ct);
			c.header("Cache-Control", "public, max-age=600");
			return c.body(new Uint8Array(cached.buf), 200);
		}
		try {
			const res = await fetch(src, { signal: AbortSignal.timeout(5000) });
			const ct = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
			if (!res.ok || !ct.startsWith("image/") || ct === "image/svg+xml") return c.body(null, 404);
			const ab = await res.arrayBuffer();
			if (ab.byteLength === 0 || ab.byteLength > SPONSOR_IMG_MAX_BYTES) return c.body(null, 404);
			const buf = Buffer.from(ab);
			cacheSet(sponsorImageCache, id, { buf, ct, at: Date.now() }, 32);
			c.header("Content-Type", ct);
			c.header("Cache-Control", "public, max-age=600");
			return c.body(new Uint8Array(buf), 200);
		} catch {
			return c.body(null, 502);
		}
	});

	// Minimal ad frame loaded inside OOPIF shell slots and STomp ad frames (ahead of cloak routing so decoy hosts reach it too).
	app.on(["GET", "HEAD"], AD_FRAME_PATH, c => {
		c.header("Cache-Control", "private, max-age=300");
		c.header("X-Robots-Tag", "noindex, nofollow");
		c.header("Origin-Agent-Cluster", "?1");
		c.header("X-V-Frame", "1");
		const reqOrigin = c.req.header("origin");
		if (reqOrigin && /^https?:\/\/[^/\s]+$/i.test(reqOrigin)) {
			c.header("Access-Control-Allow-Origin", reqOrigin);
			c.header("Access-Control-Expose-Headers", "X-V-Frame");
			c.header("Vary", "Origin");
		}
		if (c.req.method === "HEAD") return c.body(null, 200);
		return c.html(
			renderAdFrameHtml(CANONICAL_AD_HOST, {
				rewardedUnit: process.env.REWARDED_AD_UNIT?.trim() || null,
				slot: c.req.query("slot") || null,
				slots: c.req.query("slots")?.split(",").filter(Boolean) || null,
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

	// Artist profile: official music videos for an artist.
	app.get("/api/music/artist-videos", async c => {
		const name = c.req.query("name")?.trim();
		if (!name) return c.json({ error: "name is required" }, 400);
		const limit = Math.min(Math.max(Number(c.req.query("limit")) || 16, 1), 24);
		const videos = await findArtistMusicVideos(name, limit);
		c.header("Cache-Control", videos.length ? "public, max-age=3600" : "no-store");
		return c.json({ videos });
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

	app.get("/api/music/health", c => c.json({ status: "ok", lastfm: !!lastfmKey(), caches: musicStreamer.stats() }));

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
				brief ? skip : fetch(`https://itunes.apple.com/search?term=${term}&entity=album&limit=24&country=US`, { headers: { Accept: "application/json" } }),
				brief ? skip : fetch(`https://itunes.apple.com/search?term=${term}&entity=musicArtist&limit=12&country=US`, { headers: { Accept: "application/json" } }),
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
			// Profile pictures come from Deezer (cached); iTunes has none.
			const briefRawArtists = brief ? rankArtists(q, [...new Map(tracks.filter((t: any) => t.artistId && t.artist).map((t: any) => [String(t.artist).trim().toLowerCase(), { id: t.artistId as string, name: t.artist as string, picture: "" }])).values()]).slice(0, 3) : [];
			const artists = brief
				? await Promise.all(
						briefRawArtists.map(async a => {
							const dz = await findDeezerArtist(a.name).catch(() => null);
							const picture = dz?.picture_medium || dz?.picture_big || "";
							const banner = dz?.picture_xl || dz?.picture_big || "";
							return { ...a, picture, banner, fans: dz?.nb_fan };
						}),
					)
				: await Promise.all(
						(artistCatalog.results || [])
							.filter((r: any) => r.artistId && r.artistName)
							// iTunes lists the same artist more than once (regional and compilation entries under other ids);
							// one per name, the first (its best-ranked) kept.
							.filter((r: any, i: number, all: any[]) => all.findIndex((o: any) => String(o.artistName).trim().toLowerCase() === String(r.artistName).trim().toLowerCase()) === i)
							.slice(0, 10)
							.map(async (r: any) => {
								const dz = await findDeezerArtist(r.artistName).catch(() => null);
								const picture = dz?.picture_big || dz?.picture_medium || "";
								const banner = dz?.picture_xl || dz?.picture_big || "";
								return { id: String(r.artistId), name: r.artistName, picture, banner, fans: dz?.nb_fan };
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
		const result = await musicStreamer.handlePlayback({
			id: c.req.param("id"),
			title: c.req.query("title") || "",
			artist: c.req.query("artist") || "",
			explicit: c.req.query("explicit") === "1",
			duration: Number(c.req.query("dur")) || undefined,
			range: c.req.header("range"),
			warm: c.req.query("warm") === "1",
			fresh: c.req.query("fresh") === "1",
		});
		if (result.kind === "warmed") return c.body(null, 204);
		if (result.kind === "error") {
			if (result.headers) {
				for (const [k, v] of Object.entries(result.headers)) c.header(k, v);
			}
			return c.json({ error: result.message }, result.status as 404 | 416 | 502 | 503);
		}
		if (result.kind === "file") {
			const rs = fs.createReadStream(result.filePath, { start: result.start, end: result.end });
			rs.on("error", () => {});
			return new Response(Readable.toWeb(rs) as ReadableStream, { status: result.status, headers: result.headers });
		}
		return new Response(result.body, { status: result.status, headers: result.headers });
	});

	// ============================================================

	// The community chat (about:chat, chat-relay.ts): holt's chatbox under the keyed chat path, on every
	// host. Ahead of the cloak routing, so a decoy host reaches it too once the app is open there.
	const chatBase = chatPath();
	if (chatBase) app.all(`${chatBase}*`, proxyChat);

	// ============================================================
	// Estrogen Firewall (human-verification gate on page routes)
	// ============================================================
	const firewall = createSiteFirewall();
	app.post(FIREWALL_VERIFY_PATH, firewallVerifyHandler(firewall));
	app.post(FIREWALL_DEV_CONFIRM_PATH, firewallDevConfirmHandler(firewall));
	app.use("*", firewallMiddleware(firewall));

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

	// Dynamic per-host robots.txt and sitemap.xml (never leak Fracital on decoy hosts).
	app.get("/robots.txt", (c, next) => {
		const host = c.req.header("x-forwarded-host") || c.req.header("host") || "";
		if (isDecoyHost(host)) return next();
		const seoHost = canonicalSeoHost(host);
		if (seoHost) {
			c.header("Cache-Control", "public, max-age=3600");
			return c.text(`User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /pipe/\nDisallow: /wisp/\nDisallow: /_/\nDisallow: /__estrogen_fw/\nDisallow: /browser-auth\n\nSitemap: https://${seoHost}/sitemap.xml\n`);
		}
		c.header("Cache-Control", "no-store");
		c.header("X-Robots-Tag", "noindex, nofollow");
		return c.text("User-agent: *\nDisallow: /\n");
	});
	app.get("/sitemap.xml", async (c, next) => {
		const host = c.req.header("x-forwarded-host") || c.req.header("host") || "";
		if (isDecoyHost(host)) return next();
		const seoHost = canonicalSeoHost(host);
		if (!seoHost) return next();
		c.header("Cache-Control", "public, max-age=3600");
		c.header("Content-Type", "application/xml; charset=utf-8");
		return c.body(renderSitemapXml(await listPosts(await accountsPool()), seoHost), 200);
	});

	// Terms of Service and Privacy Policy (src/server/legal.ts). Never on a decoy host.
	const legal = (page: LegalPage) => (c: Context, next: Next) => {
		const host = c.req.header("x-forwarded-host") || c.req.header("host") || "";
		if (isDecoyHost(host)) return next();
		c.header("Cache-Control", "public, max-age=300");
		return c.html(renderLegalPage(page, canonicalSeoHost(host)));
	};
	app.get("/tos", legal("tos"));
	app.get("/privacy", legal("privacy"));
	app.get("/terms", (c, next) => (isDecoyHost(c.req.header("x-forwarded-host") || c.req.header("host") || "") ? next() : c.redirect("/tos", 301)));
	// Native/custom browser PKCE sign-in & consent page (src/server/browser-auth.ts). Never on a decoy host.
	app.get("/browser-auth", (c, next) => (isDecoyHost(c.req.header("x-forwarded-host") || c.req.header("host") || "") ? next() : handleBrowserAuthPageRequest(c)));
	// The blog (src/server/blog.ts): files in content/blog plus posts published from the admin dashboard. Never on a decoy host.
	app.get("/blog", async (c, next) => {
		const host = c.req.header("x-forwarded-host") || c.req.header("host") || "";
		if (isDecoyHost(host)) return next();
		c.header("Cache-Control", "public, max-age=300");
		return c.html(renderBlogIndex(await listPosts(await accountsPool()), canonicalSeoHost(host)));
	});
	app.get("/blog/:slug", async (c, next) => {
		const host = c.req.header("x-forwarded-host") || c.req.header("host") || "";
		if (isDecoyHost(host)) return next();
		const post = await getPost(await accountsPool(), c.req.param("slug"));
		c.header("Cache-Control", "public, max-age=300");
		return post ? c.html(renderBlogPostPage(post, canonicalSeoHost(host))) : c.html(renderBlogNotFound(), 404);
	});

	// Direct hosts: serve the app shell with the client config (relay gate
	// path) injected. Read once at startup; dist/index.html is build output.
	const appShellPath = path.join(__dirname, "dist", "index.html");
	let rawAppShell = "";
	const ssrShellCache = new Map<string, string>();
	const renderAppShell = (layout: BootLayout | null): string => {
		if (!rawAppShell) return "";
		const key = layout ? `${layout.tabView ? 1 : 0}:${layout.compact ? 1 : 0}:${layout.tabsPos ?? (layout.tabsLeft ? "left" : "right")}` : "default";
		const cached = ssrShellCache.get(key);
		if (cached) return cached;
		const loaderMarkup = renderToStaticMarkup(createElement(SsrLoader, { serverLayout: layout }));
		// Estrogen's HTML5 minifier strips quotes from `id=root`, so match both quoted and unquoted forms.
		const built = rawAppShell.replace(/<div id=(?:"root"|'root'|root)([^>]*)><\/div>/, (_match, attrs) => `<div id="root"${attrs}>${loaderMarkup}</div>`);
		ssrShellCache.set(key, built);
		return built;
	};
	const injectSsrBootTheme = (html: string, boot: ParsedBootCookie): string => {
		const isLight = boot.brightness === "light";
		const bg = boot.primary ?? (isLight ? "#e3e3e3" : "#1a1a1a");
		const vars = [
			`--primary:${bg}`,
			`--secondary:${boot.secondary ?? (isLight ? "#ffffff" : "#232323")}`,
			`--text-primary:${isLight ? "#000000db" : "#ffffffdb"}`,
			`--text-quaternary:${isLight ? "#0000004d" : "#ffffff4d"}`,
			`--inset-shadow-primary:0 0 0 2px ${isLight ? "#00000028" : "#ffffff18"}`,
			`--inset-shadow-secondary:0 0 0 2px ${isLight ? "#0000001c" : "#ffffff10"}`,
		];
		if (boot.accent) vars.push(`--accent:${boot.accent}`);
		const bootStyle = `<style id="${SSR_BOOT_STYLE_ID}">:root{${vars.join(";")}}</style>`;
		let out = html.replace(/(<html\b[^>]*style=["'][^"']*background\s*:\s*)#[0-9a-f]{3,8}/i, `$1${bg}`).replace(/(<meta\s+name=(?:"theme-color"|theme-color)\s+content=)(?:"#[0-9a-f]{3,8}"|#[0-9a-f]{3,8})/i, `$1${bg}`);
		if (/<\/head>/i.test(out)) return out.replace(/<\/head>/i, () => `${bootStyle}</head>`);
		if (/<body\b/i.test(out)) return out.replace(/<body\b/i, m => `${bootStyle}${m}`);
		return `${bootStyle}${out}`;
	};
	try {
		rawAppShell = injectClientConfig(fs.readFileSync(appShellPath, "utf8"));
		renderAppShell(null);
	} catch {
		console.warn("dist/index.html not found at startup; run npm run build");
	}
	app.on("GET", ["/", "/index.html"], c => {
		if (!rawAppShell) return c.text("Not built", 503);
		ensureSeedCookie(c);
		c.header("Cache-Control", "no-store");
		c.header("Vary", "Cookie");
		const boot = parseBootCookie(c.req.header("cookie"));
		let shell = renderAppShell(boot?.layout ?? null);
		if (boot) shell = injectSsrBootTheme(shell, boot);
		// Direct-first: key the outer RevIQ tag by hostname; clients blocked from js.rev.iq fall back to STomp /_/v.
		const hostHeader = c.req.header("x-forwarded-host") || c.req.header("host") || "";
		let page = injectAdTag(shell, hostHeader);
		const seoHost = canonicalSeoHost(hostHeader);
		if (seoHost) page = injectSeoHead(page, seoHost);
		else c.header("X-Robots-Tag", "noindex, nofollow");
		return c.html(page);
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
		const p = new URL(c.req.url).pathname;
		// Required by STomp's `sitePool` so proxied ad frames on the pool origin get their own OS renderer process.
		if (p.startsWith("/vendor/rt/")) c.header("Origin-Agent-Cluster", "?1");
		if (c.res.headers.has("Cache-Control")) return; // routes that set their own win
		if (/^\/assets\/(?:lib\/)?[A-Za-z0-9_-]{6,12}\.[a-z0-9]+$/.test(p)) {
			// A name of a build that is gone answers 404, which must not be kept.
			c.header("Cache-Control", c.res.status === 200 ? "public, max-age=31536000, immutable" : "no-store");
		} else if (p.startsWith("/assets/")) {
			c.header("Cache-Control", "no-store");
		} else if (/^\/vendor\/(?:(?:rt|s3|pv)\/)?[^/]+\.[0-9a-f]{8}\.[a-z0-9]+$/.test(p)) {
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
	app.notFound(c => {
		c.header("Cache-Control", "no-store");
		return c.text("Not Found", 404);
	});

	// When HOLYWISP_EXTERNAL=1, holyWisp itself terminates /pipe/<key>/ at the edge
	// and reverse-proxies HTTP + chat WS here, so no child holyWisp process is spawned.
	const externalWisp = process.env.HOLYWISP_EXTERNAL === "1" || process.env.HOLYWISP_EXTERNAL === "true";
	const wisp = externalWisp ? null : new holyWisp(RELAY_OPTIONS);
	const server = createServer(
		getRequestListener(app.fetch, {
			errorHandler: err => {
				console.error(err);
				return new Response("Internal Server Error", { status: 500 });
			},
		}),
	);
	// Keep idle upstream connections open longer than the reverse proxy's 60 s
	// keepalive timeout (holyWisp or OpenResty) so the proxy always closes first
	// and never sees a 502 from a raced close; headersTimeout stays above keepAliveTimeout.
	server.keepAliveTimeout = 75_000;
	server.headersTimeout = 76_000;

	// Relay upgrades only on the gated path (legacy /wisp/ when no key is set,
	// e.g. local dev), and the chat's socket under the chat path. Anything else
	// is destroyed without a response.
	const relay = acceptedRelayPath();
	if (!relayPath()) console.warn("WISP_GATE_KEY is not set; relay is on the legacy path");
	server.on("upgrade", (req: IncomingMessage, socket: any, head: Buffer) => {
		const isRelay = req.url === relay || Boolean(req.url?.startsWith(`${relay}?`));
		if (isRelay && wisp) {
			wisp.route(req, socket, head);
		} else if (chatUpgrade(req, socket, head)) {
			// The chat's realtime socket, passed through to holt.
		} else {
			socket.destroy();
		}
	});

	const listen = () =>
		server.listen(port, () => {
			console.log(`\x1b[38;2;251;116;254mFracital v${version} is running on port ${port}${externalWisp ? " (external holyWisp)" : ""}\x1b[0m`);
		});

	// Listen only once the embedded relay answers (or immediately when holyWisp is external).
	if (wisp) {
		wisp.start(1).then(listen, err => {
			console.error(err);
			process.exit(1);
		});
	} else {
		listen();
	}

	process.on("SIGINT", () => {
		console.log("\x1b[0m");
		process.exit();
	});
}

fsrv();

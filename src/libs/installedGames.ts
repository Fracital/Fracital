/**
 * The games installed in the virtual file system (GamesPath), shared by about:games, the omnibox and For You.
 * Only metadata is kept here; a Flash game's bytes load when it opens (loadGameData), not for every listing.
 * Favorites live in localStorage ("favoriteGames", a list of folder names) as before.
 */
import { create } from "zustand";
import { GamesPath } from "../types";
import { BUNDLED_BASE_GAME_IDS } from "./updater";

export interface InstalledGame {
	/** The folder name, also the id in about:games?g=. */
	id: string;
	folderName: string;
	folderPath: string;
	title: string;
	type: "flash" | "html5";
	/** A data URI or URL. */
	thumbnail?: string;
	author?: string;
	version?: string;
	description?: string;
	tags?: string[];
	/** HTML5: the entry file; Flash: the .swf. */
	gameFile?: string;
	/** Remote SWF URL for lazy-cached Flash games (downloaded to folderPath/gameFile on first play). */
	swfUrl?: string;
	/** Official Fracital/g catalog id when synced as a base game. */
	baseGameId?: string;
	/** True when the game binary/entry file is already stored locally in Filer. */
	cached?: boolean;
	createdAt?: string;
	modifiedAt?: string;
}

interface InstalledState {
	games: InstalledGame[];
	loading: boolean;
	/** The first read has finished (even if it found nothing). */
	ready: boolean;
}

export const useInstalledGames = create<InstalledState>(() => ({ games: [], loading: false, ready: false }));

const fs = () => (typeof window !== "undefined" ? window.fr?.fs : undefined);

/** A game folder's index.json, as written by the installer and the upload dialog. */
interface GameMetadata {
	title?: string;
	type?: string;
	thumbnail?: string;
	gameFile?: string;
	swfUrl?: string;
	baseGameId?: string;
	author?: string;
	version?: string;
	description?: string;
	tags?: unknown;
	createdAt?: string;
	modifiedAt?: string;
}

const safeSwfFileName = (raw: string | undefined, swfUrl: string | undefined, fallbackId: string): string => {
	const candidate = raw?.trim();
	if (candidate && /^[a-z0-9._-]+\.swf$/i.test(candidate)) return candidate;
	if (swfUrl) {
		try {
			const seg = new URL(swfUrl).pathname.split("/").pop()?.trim();
			if (seg && /^[a-z0-9._-]+\.swf$/i.test(seg)) return seg;
		} catch {
			// Fall back below.
		}
	}
	return `${fallbackId}.swf`;
};

async function readFolder(folderName: string): Promise<InstalledGame | null> {
	const folderPath = `${GamesPath}/${folderName}`;
	const entries: string[] = await window.fr.fs.promises.readdir(folderPath);
	let metadata: GameMetadata = {};
	if (entries.includes("index.json")) {
		try {
			metadata = JSON.parse(await window.fr.fs.promises.readFile(`${folderPath}/index.json`, "utf8"));
		} catch (err) {
			console.warn(`No metadata for ${folderName}:`, err);
		}
	}
	let thumbnail: string | undefined = metadata.thumbnail;
	if (!thumbnail) {
		const name = ["index.png", "icon.png", "thumbnail.png"].find(n => entries.includes(n));
		if (name) {
			try {
				const image = await window.fr.fs.promises.readFile(`${folderPath}/${name}`);
				thumbnail = `data:image/png;base64,${window.fr.buffer.from(image).toString("base64")}`;
			} catch (err) {
				console.warn(`Could not read thumbnail for ${folderName}:`, err);
			}
		}
	}
	const type: "flash" | "html5" = metadata.type === "html5" ? "html5" : "flash";
	const localSwf = type === "flash" ? entries.find(n => n.toLowerCase().endsWith(".swf")) : undefined;
	const swfUrl = type === "flash" && typeof metadata.swfUrl === "string" && /^https?:\/\//i.test(metadata.swfUrl.trim()) ? metadata.swfUrl.trim() : undefined;
	const gameFile = type === "flash" ? (localSwf ?? (swfUrl ? safeSwfFileName(metadata.gameFile, swfUrl, folderName) : undefined)) : metadata.gameFile || "index.html";
	if (!gameFile || (type === "html5" && !entries.includes(gameFile))) return null;
	return {
		id: folderName,
		folderName,
		folderPath,
		title: metadata.title || folderName,
		type,
		thumbnail,
		author: metadata.author,
		version: metadata.version,
		description: metadata.description,
		tags: Array.isArray(metadata.tags) ? metadata.tags.filter((t): t is string => typeof t === "string") : undefined,
		gameFile,
		swfUrl,
		baseGameId: typeof metadata.baseGameId === "string" && metadata.baseGameId.trim() ? metadata.baseGameId.trim() : BUNDLED_BASE_GAME_IDS.has(folderName.toLowerCase()) ? folderName.toLowerCase() : undefined,
		cached: type === "flash" ? Boolean(localSwf) : true,
		createdAt: metadata.createdAt,
		modifiedAt: metadata.modifiedAt,
	};
}

/** Re-reads the games folder. */
export async function refreshInstalledGames(): Promise<void> {
	if (!fs()) {
		useInstalledGames.setState({ games: [], loading: false, ready: true });
		return;
	}
	useInstalledGames.setState({ loading: true });
	try {
		const folders: string[] = await window.fr.fs.promises.readdir(GamesPath);
		const games: InstalledGame[] = [];
		for (const folderName of folders) {
			try {
				const game = await readFolder(folderName);
				if (game) games.push(game);
			} catch (err) {
				console.error(`Error reading game folder ${folderName}:`, err);
			}
		}
		useInstalledGames.setState({ games, loading: false, ready: true });
	} catch (err) {
		console.error("Failed to read games directory:", err);
		useInstalledGames.setState({ loading: false, ready: true });
	}
}

let started = false;
/** Reads the games once and follows changes to the folder. Safe to call from many places. */
export function ensureInstalledGames() {
	if (started || typeof window === "undefined") return;
	started = true;
	void refreshInstalledGames();
	// Without the file system (it failed to start) the list stays empty instead of taking the app down.
	const f = fs();
	if (!f) return;
	// Installing a game writes many files; one re-read a moment after the last one is enough.
	let timer: number | undefined;
	// @ts-expect-error Filer's types don't list watch.
	f.watch(GamesPath, { recursive: true }, () => {
		window.clearTimeout(timer);
		timer = window.setTimeout(() => void refreshInstalledGames(), 300);
	});
}

/**
 * Reads a Flash game's bytes from Filer, or downloads and caches them on first play when the game
 * was synced from Fracital/g as a lightweight metadata entry (`swfUrl`).
 */
export async function loadGameData(game: InstalledGame, onProgress?: (percent: number | null) => void): Promise<ArrayBuffer> {
	const fileName = game.gameFile || safeSwfFileName(undefined, game.swfUrl, game.folderName);
	const filePath = `${game.folderPath}/${fileName}`;
	try {
		const data = await window.fr.fs.promises.readFile(filePath);
		const bytes: Uint8Array = data instanceof Uint8Array ? data : data?.buffer instanceof ArrayBuffer ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
		if (bytes.byteLength > 0) {
			onProgress?.(100);
			return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
		}
	} catch (readErr) {
		if (!game.swfUrl) throw readErr;
	}

	if (!game.swfUrl) throw new Error(`Missing SWF file for ${game.title}`);

	onProgress?.(0);
	const response = await fetch(game.swfUrl);
	if (!response.ok) throw new Error(`Could not download ${game.title} (HTTP ${response.status})`);

	const contentLength = Number.parseInt(response.headers.get("Content-Length") || "0", 10);
	let bytes: Uint8Array;
	const reader = response.body?.getReader();
	if (reader) {
		const chunks: Uint8Array[] = [];
		let received = 0;
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value) {
				chunks.push(value);
				received += value.byteLength;
				onProgress?.(contentLength > 0 ? Math.min(99, Math.round((received / contentLength) * 100)) : null);
			}
		}
		bytes = new Uint8Array(received);
		let offset = 0;
		for (const chunk of chunks) {
			bytes.set(chunk, offset);
			offset += chunk.byteLength;
		}
	} else {
		bytes = new Uint8Array(await response.arrayBuffer());
	}

	if (bytes.byteLength === 0) throw new Error(`Downloaded SWF for ${game.title} was empty`);

	// Cache locally in Filer so future plays are instant and work offline.
	try {
		if (window.fr?.fs && window.fr?.buffer) {
			await window.fr.fs.promises.writeFile(filePath, window.fr.buffer.from(bytes));
			useInstalledGames.setState(state => ({
				games: state.games.map(g => (g.id === game.id ? { ...g, cached: true, gameFile: fileName } : g)),
			}));
		}
	} catch (cacheErr) {
		console.warn(`Could not cache ${game.title} locally (playing from memory):`, cacheErr);
	}

	onProgress?.(100);
	return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

// --- Favorites ---

const FAVORITES_KEY = "favoriteGames";

export const readFavorites = (): string[] => {
	try {
		const saved = JSON.parse(localStorage.getItem(FAVORITES_KEY) || "[]");
		return Array.isArray(saved) ? saved.filter((x): x is string => typeof x === "string") : [];
	} catch {
		return [];
	}
};

export const useFavoriteGames = create<{ favorites: string[] }>(() => ({ favorites: typeof window === "undefined" ? [] : readFavorites() }));

export const toggleFavorite = (folderName: string) => {
	const current = readFavorites();
	const next = current.includes(folderName) ? current.filter(n => n !== folderName) : [...current, folderName];
	try {
		localStorage.setItem(FAVORITES_KEY, JSON.stringify(next));
	} catch {}
	useFavoriteGames.setState({ favorites: next });
};

if (typeof window !== "undefined") {
	window.addEventListener("storage", e => {
		if (e.key === FAVORITES_KEY) useFavoriteGames.setState({ favorites: readFavorites() });
	});
}

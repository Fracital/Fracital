import { dirExists, fileExists, GamesPath, MusicPath } from "../types";
import { configureMusicApi } from "./music-service";
import { readSettingsFile } from "./settingsFile";
import { DEFAULT_QUICK_LINKS, ensureBaseGamesSynced, registerBundledGamesUpdater, runUpdater } from "./updater";

export const quickLinks = DEFAULT_QUICK_LINKS;

let bundledGamesConfig: { flashGames: Record<string, string>; refreshGames: boolean; commitGames: () => Promise<void> } | null = null;
let bundledGamesPromise: Promise<void> | null = null;

/**
 * Copies the bundled Flash games on demand (called when the Games view opens) so cold boot on
 * Chromebooks does not download ~17.7 MB of SWF files into IndexedDB for users who never open Games.
 */
export const ensureBundledGames = async (): Promise<void> => {
	if (bundledGamesPromise) return bundledGamesPromise;
	if (!bundledGamesConfig && window.appReady) {
		await window.appReady.catch(() => undefined);
	}
	if (!bundledGamesConfig) return;
	const { flashGames, refreshGames, commitGames } = bundledGamesConfig;
	const run = copyBundledGames(flashGames, refreshGames, commitGames).then(ok => {
		// Allow a later visit to Games to retry if any bundled asset failed to fetch.
		if (!ok && bundledGamesPromise === run) bundledGamesPromise = null;
	});
	bundledGamesPromise = run;
	window.gamesReady = run;
	return run;
};

export const init = async () => {
	if (typeof window === "undefined" || !window.localStorage) throw Error("Cannot reach LocalStorage");

	// Music streaming API — runs on the same server (Vite dev / production backend). Set first: copying
	// the bundled games below can take a while, and music shouldn't wait on it.
	configureMusicApi({
		baseUrl: "/api/music",
	});

	if (!(await dirExists(MusicPath))) {
		await window.fr.fs.promises.mkdir(MusicPath);
	}
	if (!(await dirExists(GamesPath))) {
		await window.fr.fs.promises.mkdir(GamesPath);
	}

	const flashGames = import.meta.glob("../assets/games/flash/**/*", {
		eager: true,
		query: "?url",
		import: "default",
	}) as Record<string, string>;

	// Settings, themes and quick links are brought up to date here (see updater.ts). Built asset URLs carry
	// content hashes, so this signature changes whenever a bundled game file does.
	const { refreshGames, commitGames } = await runUpdater(Object.entries(flashGames).sort().join("|"));

	// Mirror the persistent-tabs setting into localStorage so the stores can
	// read it synchronously at module load (settings.json loads async).
	try {
		const saved = await readSettingsFile();
		if (saved) window.localStorage.setItem("fracital:persist-tabs", String(saved["persistent-tabs"] === true));
	} catch {
		/* defaults apply */
	}

	// Defer copying the ~17.7 MB bundled Flash assets until Games is opened (ensureBundledGames).
	bundledGamesConfig = { flashGames, refreshGames, commitGames };
	registerBundledGamesUpdater(async () => {
		const ok = await copyBundledGames(flashGames, true, commitGames);
		if (ok) {
			bundledGamesConfig = { flashGames, refreshGames: false, commitGames };
			const { refreshInstalledGames } = await import("./installedGames");
			void refreshInstalledGames();
		}
		return ok;
	});
	window.gamesReady = Promise.resolve();
	// Silently sync curated Flash game metadata from Fracital/g in the background (SWFs download on first play).
	void ensureBaseGamesSynced();
	console.log("%cFracital%c: %cinit%c()", "color: #fb74fe", "color: #ff7b72", "color: #c7a1f2", "color: #79c0ff");
};

/**
 * Copies the bundled Flash games into the virtual drive. Unless the bundle changed since the last full copy
 * (refreshGames), a file that's already there is kept as is: a copy that failed partway never committed the bundle's
 * signature, so the next boot refreshes everything anyway.
 */
const copyBundledGames = async (flashGames: Record<string, string>, refreshGames: boolean, commitGames: () => Promise<void>) => {
	let copyFailed = false;

	for (const [sourcePath, assetUrl] of Object.entries(flashGames)) {
		const marker = "/assets/games/flash/";
		const markerIndex = sourcePath.indexOf(marker);
		if (markerIndex === -1) continue;

		const relativePath = sourcePath.slice(markerIndex + marker.length);
		const destinationPath = `${GamesPath}/${relativePath}`;
		const pathParts = relativePath.split("/");
		let currentPath = GamesPath;

		for (const directory of pathParts.slice(0, -1)) {
			currentPath += `/${directory}`;
			if (!(await dirExists(currentPath))) {
				await window.fr.fs.promises.mkdir(currentPath);
			}
		}

		const textExtensions = ["json", "txt", "html", "htm", "js", "css", "xml", "md", "svg"];
		const extension = relativePath.split(".").pop()?.toLowerCase() ?? "";
		const isText = textExtensions.includes(extension);
		const exists = await fileExists(destinationPath);
		if (exists && !refreshGames) continue;
		// Respect a user removing a downloaded base game .swf to free space: once the game's
		// index.json is already present on a non-refresh boot, leave the .swf offloaded until played.
		if (!exists && !refreshGames && extension === "swf" && pathParts.length >= 2) {
			if (await fileExists(`${GamesPath}/${pathParts[0]}/index.json`)) continue;
		}

		// A game that can't be fetched (or is cut off mid-download) is skipped; it must not stop the rest of init.
		let text = "";
		let bytes: Uint8Array;
		try {
			const response = await fetch(assetUrl);
			const contentType = response.headers.get("content-type") ?? "";
			if (!response.ok || (!isText && contentType.includes("text/html"))) throw new Error(`HTTP ${response.status}`);
			if (isText) text = await response.text();
			bytes = isText ? new Uint8Array() : new Uint8Array(await response.arrayBuffer());
		} catch (error) {
			console.warn(`Could not copy Flash game asset: ${sourcePath}`, error);
			copyFailed = true;
			continue;
		}

		if (isText) {
			if (exists) {
				try {
					const existingText = await window.fr.fs.promises.readFile(destinationPath, "utf8");
					if (existingText === text) continue;
				} catch {
					// fall through and rewrite
				}
			}
			await window.fr.fs.promises.writeFile(destinationPath, text, "utf8");
			continue;
		}

		if (exists) {
			try {
				const stats = await window.fr.fs.promises.stat(destinationPath);
				// Skip only if the previously copied binary is intact
				if (stats.size === bytes.byteLength) continue;
			} catch {
				// fall through and rewrite
			}
		}
		// Filer only treats its own Buffer as binary; anything else is stringified
		await window.fr.fs.promises.writeFile(destinationPath, window.fr.buffer.from(bytes));
	}
	// A failed copy leaves the old signature, so the next boot tries the refresh again.
	if (!copyFailed) await commitGames();
	return !copyFailed;
};

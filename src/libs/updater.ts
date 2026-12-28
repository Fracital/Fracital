/**
 * Keeps each browser's local virtual-FS data (settings.json, built-in themes, quick links, bundled games)
 * up to date with the deployed app without wiping user data.
 *
 * Two tiers:
 * - **Breaking / required updates** (`breaking: true`, missing `settings.json` defaults, zero-theme recovery,
 *   and fresh-browser bootstrap) run automatically on boot so the app never crashes.
 * - **Non-breaking FS updates** (`breaking: false`, base theme folder ID migrations, new/updated built-in
 *   themes, bundled game updates, new default quick links) are detected read-only on boot and surfaced in
 *   the floating UpdateToast. Nothing in the user's FS is mutated until the user clicks "Update Now".
 *
 * Adding future updates:
 * - New settings: add the key and default to `DEFAULT_SETTINGS` (always backfilled safely).
 * - Built-in themes: edit CSS in `public/themes/` and bump `version` in `BUILTIN_THEMES`.
 * - One-time migrations: append to `MIGRATIONS` with `breaking: true` (force on boot) or `breaking: false`
 *   (prompt user first). Never reorder or reuse IDs; steps should be idempotent.
 */
import { create } from "zustand";
import { bootLayoutSettings, readBootLayout, readBootTheme } from "./bootCache";
import { readSettingsFile, updateSettingsFile } from "./settingsFile";
import { dirExists, fileExists, GamesPath, SettingsPath, StaticThemePath, ThemePath } from "../types";

export const OFFICIAL_GAME_STORE_URL = "https://raw.githubusercontent.com/Fracital/g/main/store.json";
export const BUNDLED_BASE_GAME_IDS = new Set(["papasfreeze", "portal2d", "run3"]);

const STATE_PATH = "/.updater.json";

/**
 * Schema version marking browsers that have transitioned to the user-prompted (`UpdateToast`) updater.
 * Existing browsers upgrading from before this release (`updaterVersion < 2`) run one automatic,
 * incremental rollout on boot so they immediately get all new themes, settings, migrations, and quick
 * links; every future non-breaking release after that prompts via `UpdateToast`.
 */
export const PROMPT_UPDATER_VERSION = 2;

export const DEFAULT_QUICK_LINKS = [
	{ title: "Github", icon: "/github.svg", color: "#fff", href: "https://github.com/Fracital/Fracital" },
	{ title: "YouTube", icon: "/youtube.svg", color: "#ff4242", href: "https://www.youtube.com" },
	{ title: "Google", icon: "/google.svg", color: "#ffffff", href: "https://google.com" },
	{ title: "Krunker", icon: "/krunker.png", color: "#ffd95c", href: "https://krunk.io" },
	{ title: "Eaglercraft", icon: "/eaglercraft.png", color: "#111111", href: "https://eaglercraft.com/" },
	{ title: "Flying Gorilla", icon: "/flying-gorilla.png", color: "#1B7F3B", href: "https://pages.eli.gift/fg/" },
	{ title: "Roblox", icon: "/roblox.svg", color: "#12141a", href: "https://roblox.in.net" },
	{ title: "estrogen", icon: "/estrogen.png", color: "#33b5e5", href: "https://estro.help/" },
	{ title: "Fracital Music", icon: "/fm.svg", color: "#FFE1F0", href: "about:music" },
	{ title: "Games", icon: "playicon", color: "#9a5ae7", href: "about:games" },
];

export const DEFAULT_SETTINGS: Record<string, unknown> = {
	theme: "default",
	proxy: "st",
	quicklinks: JSON.stringify(DEFAULT_QUICK_LINKS),
	// Compact mode: the collapsed side panel becomes an icon rail. Off: the floating panel that peeks past the edge.
	"compact-tabs": false,
	// Clicking inside the collapsed side panel opens it: "anywhere", "except-tabs" or "off".
	"panel-click-open": "except-tabs",
	"tabs-position": "right",
	// Reopen the tabs from last time on the next visit.
	"persistent-tabs": false,
	// Tab view: the tabs render in the tab view instead of the side panel.
	"tab-view": false,
	// Closing a group also closes its tabs; off, they stay open, out of any group.
	"close-group-tabs": false,
	// Extensions (about:extensions) by id: all off until the user turns them on.
	extensions: { adblock: { enabled: false, allow: [], lists: ["easylist", "easyprivacy", "ublock"] } },
	// Groups first, then the tabs in no group; off, they mix in the order the user put them.
	"groups-on-top": false,
	// "system" follows the OS reduce-motion preference.
	"reduced-motion": "system",
	"disable-visualizers": false,
	"tracks-visualizer": true,
	"big-player-visualizer": true,
	"fullscreen-player-visualizer": true,
	"big-player-default": true,
	// Where the quick player sits: "auto" (side on desktop, bottom bar on small screens), "side", "bottom", or "top".
	"quick-player-position": "auto",
	// Home page snowfall particles: "auto" (Christmas themes or December), "on", or "off".
	"home-snow": "auto",
	// Maximum number of falling snow particles on the Home page.
	"home-snow-amount": 80,
	// Split tabs tile framing: "islands" (floating rounded cards) or "edge" (edge-to-edge hairline panes).
	"split-tile-style": "islands",
	// Split tabs sidebar display: "merged" (combined split row) or "badges" (slot badges on individual tabs).
	"split-tab-display": "merged",
};

interface ThemeMeta {
	name: string;
	description: string;
	author: string;
	version: string;
	license: string;
	color: string;
	brightness: "dark" | "light";
}

const APACHE = "[Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0.txt)";
const BUILTIN_THEMES: { dir: string; legacyDir?: string; css: string; meta: ThemeMeta }[] = [
	{ dir: "default", css: "default.css", meta: { name: "Default", description: "The default theme for Fracital.", author: "SNOOT", version: "1.0.0", license: APACHE, color: "#fb74fe", brightness: "dark" } },
	{ dir: "light", css: "light.css", meta: { name: "Light", description: "The default light theme for Fracital.", author: "SNOOT", version: "1.0.1", license: APACHE, color: "#fb74fe", brightness: "light" } },
	{ dir: "eb8ndjiefb", legacyDir: "amber", css: "amber.css", meta: { name: "Amber", description: "A amber theme for Fracital.", author: "SNOOT", version: "1.0.0", license: APACHE, color: "#e4b174", brightness: "dark" } },
	{ dir: "k4m9x2p7qw", legacyDir: "greyscale", css: "greyscale.css", meta: { name: "Greyscale", description: "A greyscale theme for Fracital.", author: "SNOOT", version: "1.0.0", license: APACHE, color: "#e4b174", brightness: "dark" } },
	{ dir: "r7v3n8c5tz", legacyDir: "mocha-berry", css: "mocha-berry.css", meta: { name: "Mocha Berry", description: "Soft espresso dark surfaces paired with pastel mauve.", author: "SNOOT", version: "1.0.0", license: APACHE, color: "#cba6f7", brightness: "dark" } },
	{ dir: "p2w6j9h4yb", legacyDir: "solar-flare", css: "solar-flare.css", meta: { name: "Solar Flare", description: "Warm charcoal surfaces lit by coral and golden amber.", author: "SNOOT", version: "1.0.0", license: APACHE, color: "#fb7185", brightness: "dark" } },
	{ dir: "m5q8f3x2dk", legacyDir: "midnight-violet", css: "midnight-violet.css", meta: { name: "Midnight Violet", description: "Deep indigo surfaces with electric lavender accents.", author: "SNOOT", version: "1.0.0", license: APACHE, color: "#a78bfa", brightness: "dark" } },
	{ dir: "n9t4b7v6lc", legacyDir: "arctic-frost", css: "arctic-frost.css", meta: { name: "Arctic Frost", description: "Crisp Nordic slate tones with glacial cyan highlights.", author: "SNOOT", version: "1.0.0", license: APACHE, color: "#88c0d0", brightness: "dark" } },
	{ dir: "c6h2z8r5gp", legacyDir: "matcha-forest", css: "matcha-forest.css", meta: { name: "Matcha Forest", description: "Calm mossy dark green with warm sage highlights.", author: "SNOOT", version: "1.0.0", license: APACHE, color: "#6ee7b7", brightness: "dark" } },
	{ dir: "w3d7k5m9sf", legacyDir: "cloud-sky", css: "cloud-sky.css", meta: { name: "Cloud Sky", description: "Airy daylight panels with vibrant cobalt accents.", author: "SNOOT", version: "1.0.0", license: APACHE, color: "#2563eb", brightness: "light" } },
	{ dir: "y8p4s2n6vx", legacyDir: "sakura-paper", css: "sakura-paper.css", meta: { name: "Sakura Paper", description: "Blush paper surfaces with cherry blossom rose.", author: "SNOOT", version: "1.0.0", license: APACHE, color: "#e11d74", brightness: "light" } },
	{ dir: "v5j9t3q8wm", legacyDir: "hacker", css: "hacker.css", meta: { name: "Hacker", description: "Obsidian terminal surfaces wired with phosphor matrix green.", author: "SNOOT", version: "1.0.0", license: APACHE, color: "#00c853", brightness: "dark" } },
	{ dir: "x7m4p9c2vn", legacyDir: "cozy-pine", css: "cozy-pine.css", meta: { name: "Cozy Pine", description: "Deep evergreen pine surfaces warmed with holly crimson and holiday gold.", author: "SNOOT", version: "1.0.1", license: APACHE, color: "#e63946", brightness: "dark" } },
	{ dir: "f4s8k2w6cr", legacyDir: "frosted-snow", css: "frosted-snow.css", meta: { name: "Frosted Snow", description: "Crisp winter snow surfaces accented with holly crimson and evergreen pine.", author: "SNOOT", version: "1.0.0", license: APACHE, color: "#d62839", brightness: "light" } },
];

const LEGACY_THEME_MAP = new Map<string, string>(BUILTIN_THEMES.filter(t => t.legacyDir).map(t => [t.legacyDir!, t.dir]));

/** Resolves a legacy built-in theme slug (e.g. "amber") to its folder ID (e.g. "eb8ndjiefb"). */
export const resolveBundledThemeId = (id: string): string => LEGACY_THEME_MAP.get(id.toLowerCase()) ?? id;

/** Returns the static CSS filename under `/themes/` for a built-in theme ID (or legacy slug). */
export const getBuiltinThemeCssFile = (id: string): string | null => {
	const resolved = resolveBundledThemeId(id).toLowerCase();
	return BUILTIN_THEMES.find(t => t.dir === resolved)?.css ?? null;
};

export interface PendingUpdateItem {
	id: string;
	title: string;
	summary: string;
	category: "themes" | "games" | "links" | "fs";
}

interface UpdaterStoreState {
	pending: PendingUpdateItem[];
	dismissed: boolean;
	applying: boolean;
	progressText: string;
	lastResult: { ok: boolean; message: string } | null;
	dismiss: () => void;
	reopen: () => void;
	clearResult: () => void;
}

export const useUpdaterStore = create<UpdaterStoreState>(set => ({
	pending: [],
	dismissed: false,
	applying: false,
	progressText: "",
	lastResult: null,
	dismiss: () => set({ dismissed: true }),
	reopen: () => set({ dismissed: false }),
	clearResult: () => set({ lastResult: null }),
}));

interface UpdaterState {
	applied: string[];
	/** Schema version for the updater itself (2 = user-prompted non-breaking updates enabled). */
	updaterVersion?: number;
	/** The default quick links (by href) this browser was already offered. */
	links?: string[];
	/** Built-in theme folder ids the user explicitly deleted, so boot doesn't re-add them. */
	removedThemes?: string[];
	/** Official Fracital/g base game ids the user explicitly deleted, so boot doesn't re-add them. */
	removedGames?: string[];
	/** Hashes of stock built-in theme CSS last written by the updater, so user-edited CSS is never overwritten. */
	themeCssHashes?: Record<string, string>;
	/** Signature of the bundled game files last copied into the virtual drive. */
	games?: string;
}

/** True when an existing browser is upgrading from before the self-accepting updater existed. */
export const shouldAutoRolloutUpdates = (state: Pick<UpdaterState, "updaterVersion">): boolean => typeof state.updaterVersion !== "number" || state.updaterVersion < PROMPT_UPDATER_VERSION;

type QuickLink = { title?: string; icon?: string; color?: string; href?: string };

/** Every quick link has these; a saved link missing one gets its default link's value, or this. */
const QUICK_LINK_FIELDS: Required<Omit<QuickLink, "title" | "href">> = { icon: "default", color: "#ffffff" };

const readQuickLinks = (): QuickLink[] | null => {
	try {
		const saved = JSON.parse(localStorage.getItem("quicklinks") || "null");
		return Array.isArray(saved) ? saved : null;
	} catch {
		return null;
	}
};
const writeQuickLinks = (links: QuickLink[]) => {
	localStorage.setItem("quicklinks", JSON.stringify(links));
	if (typeof window !== "undefined") window.dispatchEvent(new Event("links-upd"));
};

/** Adds default links the user doesn't have yet (by href). Links they delete later stay deleted. */
const addDefaultLinks = (titles: string[]) => {
	const saved = readQuickLinks();
	if (!saved) return;
	const added = DEFAULT_QUICK_LINKS.filter(l => titles.includes(l.title) && !saved.some(s => s.href === l.href));
	if (added.length) writeQuickLinks([...saved, ...added]);
};

/** Read-only check: returns how many new default quick links or missing fields are pending. */
const detectQuickLinksChanges = (state: UpdaterState): { added: number; filled: number } => {
	const saved = readQuickLinks();
	const hrefs = DEFAULT_QUICK_LINKS.map(l => l.href);
	if (!saved) return { added: DEFAULT_QUICK_LINKS.length, filled: 0 };
	const offered = new Set(state.links ?? hrefs);
	const added = DEFAULT_QUICK_LINKS.filter(l => !offered.has(l.href) && !saved.some(s => s.href === l.href)).length;
	let filled = 0;
	for (const link of saved) {
		const def = DEFAULT_QUICK_LINKS.find(d => d.href === link.href);
		const { added: fields } = fillDefaults(link, { ...QUICK_LINK_FIELDS, ...def });
		if (fields.length) filled++;
	}
	return { added, filled };
};

/**
 * Gives a first visit the default links; afterwards adds defaults this browser hasn't been offered yet, and fills
 * fields missing from saved links. Browsers from before `links` was tracked count today's defaults as offered
 * (the migrations below already offered those).
 */
const syncQuickLinks = (state: UpdaterState) => {
	const saved = readQuickLinks();
	const hrefs = DEFAULT_QUICK_LINKS.map(l => l.href);
	if (!saved) {
		writeQuickLinks(DEFAULT_QUICK_LINKS);
		state.links = hrefs;
		return;
	}
	const offered = new Set(state.links ?? hrefs);
	const added = DEFAULT_QUICK_LINKS.filter(l => !offered.has(l.href) && !saved.some(s => s.href === l.href));
	state.links = [...new Set([...offered, ...hrefs])];
	let filled = 0;
	const next = [...saved, ...added].map(link => {
		const def = DEFAULT_QUICK_LINKS.find(d => d.href === link.href);
		const { value, added: fields } = fillDefaults(link, { ...QUICK_LINK_FIELDS, ...def });
		if (fields.length) filled++;
		return value as QuickLink;
	});
	if (!added.length && !filled) return;
	writeQuickLinks(next);
	if (added.length) log(`quick links: added ${added.map(l => l.title).join(", ")}`);
	if (filled) log(`quick links: filled missing fields on ${filled}`);
};

interface MigrationStep {
	id: string;
	/** Forced automatically on boot when true; prompted via UpdateToast when false. */
	breaking: boolean;
	title: string;
	summary: string;
	/** Optional read-only check so no-op non-breaking migrations don't prompt the user. */
	check?: () => boolean | Promise<boolean>;
	run: () => void | Promise<void>;
}

const MIGRATIONS: MigrationStep[] = [
	{
		// STomp is now the default proxy engine and no longer gated behind experimental-proxies.
		id: "default-proxy-stomp",
		breaking: true,
		title: "Default Proxy Engine",
		summary: "Switches deprecated proxy engine config to STomp.",
		run: async () => {
			await updateSettingsFile((settings, status) => {
				if (status !== "ok" || !settings) return null;
				let changed = false;
				if ("experimental-proxies" in settings) {
					delete settings["experimental-proxies"];
					changed = true;
				}
				if (!settings.proxy || settings.proxy === "sj") {
					settings.proxy = "st";
					changed = true;
				}
				return changed ? settings : null;
			});
		},
	},
	{
		// The ad blocker got uBlock's filters (video ads on YouTube and the like): on for settings saved before.
		id: "adblock-ublock-list",
		breaking: false,
		title: "Adblock Filter Update",
		summary: "Adds uBlock filter lists to your adblock settings.",
		check: async () => {
			const settings = await readSettingsFile();
			const lists = (settings?.extensions as { adblock?: { lists?: unknown } } | undefined)?.adblock?.lists;
			return Array.isArray(lists) && !lists.includes("ublock");
		},
		run: async () => {
			await updateSettingsFile((settings, status) => {
				if (status !== "ok" || !settings) return null;
				const extensions = settings.extensions as { adblock?: { lists?: unknown } } | undefined;
				const lists = extensions?.adblock?.lists;
				if (!Array.isArray(lists) || lists.includes("ublock")) return null;
				return {
					...settings,
					extensions: {
						...extensions,
						adblock: { ...extensions?.adblock, lists: [...lists, "ublock"] },
					},
				};
			});
		},
	},
	{
		// Older defaults linked the Fracital site itself; swap it for YouTube.
		id: "quicklinks-replace-fractial",
		breaking: true,
		title: "Replace Deprecated Quick Link",
		summary: "Replaces the deprecated site shortcut with YouTube.",
		run: () => {
			const saved = readQuickLinks();
			const youtube = DEFAULT_QUICK_LINKS.find(l => l.title === "YouTube");
			if (!saved || !youtube) return;
			const migrated = saved.map(l => (l.title === "Fracital" && /fractial\.dev/.test(l.href ?? "") ? youtube : l));
			if (migrated.some((l, i) => l !== saved[i])) writeQuickLinks(migrated);
		},
	},
	{
		id: "quicklinks-v2",
		breaking: false,
		title: "New Default Quick Links",
		summary: "Adds Krunker and estrogen quick links.",
		check: () => !localStorage.getItem("quicklinks-v2") && Boolean(readQuickLinks()),
		run: () => {
			if (!localStorage.getItem("quicklinks-v2")) addDefaultLinks(["Krunker", "estrogen"]);
		},
	},
	{
		id: "quicklinks-fracital-music",
		breaking: false,
		title: "Music Quick Link",
		summary: "Adds the Music shortcut to your home quick links.",
		check: () => {
			const saved = readQuickLinks();
			return Boolean(saved && !saved.some(s => s.href === "about:music"));
		},
		run: () => addDefaultLinks(["Fracital Music"]),
	},
	{
		// Default links used to be all white; give the untouched ones their brand colors.
		id: "quicklinks-default-colors",
		breaking: false,
		title: "Quick Link Icon Colors",
		summary: "Applies brand colors to untouched default quick links.",
		check: () => {
			const saved = readQuickLinks();
			return Boolean(
				saved?.some(l => {
					const def = DEFAULT_QUICK_LINKS.find(d => d.href === l.href);
					return Boolean(def && /^#fff(fff)?$/i.test(l.color ?? "") && def.color !== l.color);
				}),
			);
		},
		run: () => {
			const saved = readQuickLinks();
			if (!saved) return;
			let changed = false;
			const next = saved.map(l => {
				const def = DEFAULT_QUICK_LINKS.find(d => d.href === l.href);
				if (!def || !/^#fff(fff)?$/i.test(l.color ?? "") || def.color === l.color) return l;
				changed = true;
				return { ...l, color: def.color };
			});
			if (changed) writeQuickLinks(next);
		},
	},
	{
		// Fracital Music's default color went from #e25bec to #FFE1F0; links the user recolored keep theirs.
		id: "quicklinks-music-color-ffe1f0",
		breaking: false,
		title: "Music Shortcut Accent",
		summary: "Refreshes the default Music shortcut icon color.",
		check: () => Boolean(readQuickLinks()?.some(l => l.href === "about:music" && l.color?.toLowerCase() === "#e25bec")),
		run: () => {
			const saved = readQuickLinks();
			const music = DEFAULT_QUICK_LINKS.find(l => l.href === "about:music");
			if (!saved || !music) return;
			if (!saved.some(l => l.href === music.href && l.color?.toLowerCase() === "#e25bec")) return;
			writeQuickLinks(saved.map(l => (l.href === music.href && l.color?.toLowerCase() === "#e25bec" ? { ...l, color: music.color } : l)));
		},
	},
	{
		// The estro.help tile was mislabeled "Estro AI Chat"; it is the Estrogen JS obfuscator.
		id: "quicklinks-estro-to-estrogen",
		breaking: false,
		title: "Quick Link Label Fix",
		summary: "Updates the estrogen quick link title and icon.",
		check: () => Boolean(readQuickLinks()?.some(l => l.href === "https://estro.help/" && l.title === "Estro AI Chat")),
		run: () => {
			const saved = readQuickLinks();
			const estro = DEFAULT_QUICK_LINKS.find(l => l.href === "https://estro.help/");
			if (!saved || !estro) return;
			if (!saved.some(l => l.href === estro.href && l.title === "Estro AI Chat")) return;
			writeQuickLinks(saved.map(l => (l.href === estro.href && l.title === "Estro AI Chat" ? { ...l, title: estro.title, icon: estro.icon, color: estro.color } : l)));
		},
	},
	{
		id: "quicklinks-eaglercraft",
		breaking: false,
		title: "Eaglercraft Quick Link",
		summary: "Adds the Eaglercraft shortcut to your home quick links.",
		check: () => {
			const saved = readQuickLinks();
			return Boolean(saved && !saved.some(s => s.href === "https://eaglercraft.com/"));
		},
		run: () => addDefaultLinks(["Eaglercraft"]),
	},
	{
		id: "quicklinks-roblox",
		breaking: false,
		title: "Roblox Quick Link",
		summary: "Adds the Roblox portal shortcut to your home quick links.",
		check: () => {
			const saved = readQuickLinks();
			return Boolean(saved && !saved.some(s => s.href === "https://roblox.in.net" || s.href === "https://roblox.in.net/"));
		},
		run: () => addDefaultLinks(["Roblox"]),
	},
	{
		id: "quicklinks-roblox-in-net",
		breaking: false,
		title: "Roblox Link Update",
		summary: "Moves the Roblox quick link from roblox.fracit.al to roblox.in.net.",
		check: () => {
			const saved = readQuickLinks();
			return Boolean(saved?.some(s => s.href === "https://roblox.fracit.al" || s.href === "https://roblox.fracit.al/"));
		},
		run: () => {
			const saved = readQuickLinks();
			if (!saved) return;
			const hasNew = saved.some(s => s.href === "https://roblox.in.net" || s.href === "https://roblox.in.net/");
			const next = hasNew ? saved.filter(s => s.href !== "https://roblox.fracit.al" && s.href !== "https://roblox.fracit.al/") : saved.map(s => (s.href === "https://roblox.fracit.al" || s.href === "https://roblox.fracit.al/" ? { ...s, href: "https://roblox.in.net" } : s));
			writeQuickLinks(next);
		},
	},
];

const log = (msg: string) => console.log(`%cupdater%c ${msg}`, "color: #c7a1f2", "color: inherit");

async function readState(): Promise<UpdaterState> {
	try {
		const state = JSON.parse(await window.fr.fs.promises.readFile(STATE_PATH, "utf8")) as UpdaterState;
		return {
			applied: Array.isArray(state.applied) ? state.applied : [],
			updaterVersion: typeof state.updaterVersion === "number" ? state.updaterVersion : undefined,
			games: state.games,
			links: Array.isArray(state.links) ? state.links : undefined,
			removedThemes: Array.isArray(state.removedThemes) ? state.removedThemes : [],
			removedGames: Array.isArray(state.removedGames) ? state.removedGames : [],
			themeCssHashes: isRecord(state.themeCssHashes) ? (state.themeCssHashes as Record<string, string>) : {},
		};
	} catch {
		return { applied: [], themeCssHashes: {} };
	}
}

const writeState = (state: UpdaterState) => window.fr.fs.promises.writeFile(STATE_PATH, JSON.stringify(state, null, 2));

/** Records a built-in theme as deleted by the user so future boots don't re-install it. */
export async function markBundledThemeRemoved(id: string): Promise<void> {
	const key = resolveBundledThemeId(id).toLowerCase();
	if (!BUILTIN_THEMES.some(t => t.dir === key)) return;
	try {
		const state = await readState();
		const next = new Set((state.removedThemes ?? []).map(t => resolveBundledThemeId(t).toLowerCase()));
		next.add(key);
		state.removedThemes = [...next];
		await writeState(state);
	} catch (err) {
		console.warn(`updater: couldn't record removed theme ${key}`, err);
	}
}

/** Records a Fracital/g base game as deleted by the user so future boots don't re-add it. */
export async function markBaseGameRemoved(id: string): Promise<void> {
	const key = id.trim().toLowerCase();
	if (!key || !window.fr?.fs) return;
	try {
		const state = await readState();
		const next = new Set((state.removedGames ?? []).map(g => g.toLowerCase()));
		if (next.has(key)) return;
		next.add(key);
		state.removedGames = [...next];
		await writeState(state);
	} catch (err) {
		console.warn(`updater: couldn't record removed game ${key}`, err);
	}
}

/** Clears a game from removedGames (e.g. when the user explicitly re-installs it from the Store). */
export async function unmarkBaseGameRemoved(id: string): Promise<void> {
	const key = id.trim().toLowerCase();
	if (!key || !window.fr?.fs) return;
	try {
		const state = await readState();
		const prev = state.removedGames ?? [];
		const next = prev.filter(g => g.toLowerCase() !== key);
		if (next.length === prev.length) return;
		state.removedGames = next;
		await writeState(state);
	} catch (err) {
		console.warn(`updater: couldn't clear removed game ${key}`, err);
	}
}

export interface RemoteBaseGame {
	id: string;
	title: string;
	description?: string;
	author?: string;
	version?: string;
	type?: string;
	tags?: unknown;
	thumbnail?: string;
	swfUrl?: string;
}

export interface PlannedBaseGame {
	id: string;
	folderName: string;
	gameFile: string;
	metadata: {
		title: string;
		description: string;
		type: "flash";
		author?: string;
		version: string;
		tags: string[];
		thumbnail?: string;
		gameFile: string;
		swfUrl: string;
		baseGameId: string;
		createdAt: string;
		modifiedAt: string;
	};
}

const SAFE_GAME_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

const swfFileNameFromUrl = (swfUrl: string, fallbackId: string): string => {
	try {
		const seg = new URL(swfUrl).pathname.split("/").pop()?.trim();
		if (seg && /^[a-z0-9._-]+\.swf$/i.test(seg)) return seg;
	} catch {
		// Fall back below.
	}
	return `${fallbackId}.swf`;
};

/**
 * Pure planner deciding which Fracital/g base games should be added as lightweight metadata folders
 * under `/games/<id>/index.json`. Skips existing folders and duplicate titles; base game metadata
 * is non-deletable (only downloaded `.swf` binaries are removable).
 */
export function planBaseGamesSync(params: { catalog: readonly RemoteBaseGame[]; existingFolders: readonly string[]; existingTitles: readonly string[]; removedGames?: readonly string[]; nowIso?: string }): PlannedBaseGame[] {
	const folders = new Set(params.existingFolders.map(f => f.trim().toLowerCase()));
	const titles = new Set(params.existingTitles.map(t => t.trim().toLowerCase()).filter(Boolean));
	const removed = new Set((params.removedGames ?? []).map(r => r.trim().toLowerCase()));
	const now = params.nowIso ?? new Date().toISOString();
	const planned: PlannedBaseGame[] = [];

	for (const entry of params.catalog) {
		const id = typeof entry.id === "string" ? entry.id.trim() : "";
		const title = typeof entry.title === "string" ? entry.title.trim() : "";
		const type = (entry.type ?? "flash").toLowerCase();
		const swfUrl = typeof entry.swfUrl === "string" ? entry.swfUrl.trim() : "";
		if (!id || !SAFE_GAME_ID_RE.test(id) || !title || type !== "flash" || !/^https?:\/\//i.test(swfUrl)) continue;

		const idKey = id.toLowerCase();
		const titleKey = title.toLowerCase();
		if (removed.has(idKey) || folders.has(idKey) || titles.has(titleKey)) continue;

		folders.add(idKey);
		titles.add(titleKey);
		const gameFile = swfFileNameFromUrl(swfUrl, id);
		const thumbnail = typeof entry.thumbnail === "string" && /^https?:\/\//i.test(entry.thumbnail.trim()) ? entry.thumbnail.trim() : undefined;
		const tags = Array.isArray(entry.tags) ? entry.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0) : [];

		planned.push({
			id,
			folderName: id,
			gameFile,
			metadata: {
				title,
				description: typeof entry.description === "string" ? entry.description.trim() : "",
				type: "flash",
				...(typeof entry.author === "string" && entry.author.trim() ? { author: entry.author.trim() } : {}),
				version: typeof entry.version === "string" && entry.version.trim() ? entry.version.trim() : "1.0.0",
				tags,
				...(thumbnail ? { thumbnail } : {}),
				gameFile,
				swfUrl,
				baseGameId: id,
				createdAt: now,
				modifiedAt: now,
			},
		});
	}

	return planned;
}

/** Backfills missing baseGameId/swfUrl/gameFile/thumbnail onto an existing base game folder's index.json without clobbering user edits. */
export function backfillBaseGameMeta(existing: Record<string, unknown>, entry: RemoteBaseGame): { next: Record<string, unknown>; changed: boolean } {
	const id = typeof entry.id === "string" ? entry.id.trim() : "";
	const swfUrl = typeof entry.swfUrl === "string" ? entry.swfUrl.trim() : "";
	if (!id || !/^https?:\/\//i.test(swfUrl)) return { next: existing, changed: false };
	const next: Record<string, unknown> = { ...existing };
	let changed = false;
	if (typeof next.baseGameId !== "string" || !next.baseGameId.trim()) {
		next.baseGameId = id;
		changed = true;
	}
	if (typeof next.swfUrl !== "string" || !/^https?:\/\//i.test(next.swfUrl.trim())) {
		next.swfUrl = swfUrl;
		changed = true;
	}
	if (typeof next.gameFile !== "string" || !next.gameFile.trim()) {
		next.gameFile = swfFileNameFromUrl(swfUrl, id);
		changed = true;
	}
	const thumb = typeof entry.thumbnail === "string" && /^https?:\/\//i.test(entry.thumbnail.trim()) ? entry.thumbnail.trim() : "";
	if (thumb && (typeof next.thumbnail !== "string" || !next.thumbnail.trim())) {
		next.thumbnail = thumb;
		changed = true;
	}
	return { next, changed };
}

let baseGamesSyncPromise: Promise<number> | null = null;

/**
 * Silently syncs curated Flash games from `Fracital/g`'s `store.json` into `/games/<id>/index.json`
 * as lightweight metadata stubs (~15 KB total); each game's `.swf` downloads and caches on first play.
 * Respects `removedGames` so deleted games stay deleted, and never blocks app startup.
 */
export function ensureBaseGamesSynced(): Promise<number> {
	if (typeof window === "undefined" || !window.fr?.fs) return Promise.resolve(0);
	if (baseGamesSyncPromise) return baseGamesSyncPromise;

	let run: Promise<number> | null = null;
	run = (async () => {
		const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
		const timer = controller ? window.setTimeout(() => controller.abort(), 12_000) : 0;
		let catalog: RemoteBaseGame[] = [];
		try {
			const res = await fetch(OFFICIAL_GAME_STORE_URL, controller ? { signal: controller.signal } : undefined);
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const parsed = (await res.json()) as { games?: unknown };
			if (!Array.isArray(parsed?.games)) return 0;
			catalog = parsed.games as RemoteBaseGame[];
		} catch (err) {
			console.warn("updater: couldn't reach Fracital/g catalog (will retry later):", err);
			if (baseGamesSyncPromise === run) baseGamesSyncPromise = null;
			return 0;
		} finally {
			if (timer) window.clearTimeout(timer);
		}

		if (!(await dirExists(GamesPath))) {
			await window.fr.fs.promises.mkdir(GamesPath);
		}

		let existingFolders: string[] = [];
		try {
			existingFolders = await window.fr.fs.promises.readdir(GamesPath);
		} catch {
			existingFolders = [];
		}

		const catalogById = new Map<string, RemoteBaseGame>();
		for (const entry of catalog) {
			if (typeof entry.id === "string" && entry.id.trim()) catalogById.set(entry.id.trim().toLowerCase(), entry);
		}

		const existingTitles: string[] = [];
		let backfilled = 0;
		for (const folder of existingFolders) {
			try {
				const metaPath = `${GamesPath}/${folder}/index.json`;
				const raw = await window.fr.fs.promises.readFile(metaPath, "utf8");
				const meta = JSON.parse(raw) as Record<string, unknown>;
				if (typeof meta.title === "string" && meta.title.trim()) existingTitles.push(meta.title);
				const catalogEntry = catalogById.get(folder.trim().toLowerCase());
				if (catalogEntry) {
					const { next, changed } = backfillBaseGameMeta(meta, catalogEntry);
					if (changed) {
						await window.fr.fs.promises.writeFile(metaPath, JSON.stringify(next, null, 2), "utf8");
						backfilled++;
					}
				}
			} catch {
				// Ignore unreadable or non-game folders.
			}
		}

		// Base game metadata is non-deletable (users delete only the downloaded .swf binary),
		// so every Fracital/g game's lightweight index.json is always kept in /games/.
		const toAdd = planBaseGamesSync({
			catalog,
			existingFolders,
			existingTitles,
		});
		if (toAdd.length === 0 && backfilled === 0) return 0;

		let added = 0;
		for (const entry of toAdd) {
			const dir = `${GamesPath}/${entry.folderName}`;
			try {
				if (!(await dirExists(dir))) {
					await window.fr.fs.promises.mkdir(dir);
				}
				await window.fr.fs.promises.writeFile(`${dir}/index.json`, JSON.stringify(entry.metadata, null, 2), "utf8");
				added++;
			} catch (err) {
				console.warn(`updater: couldn't write base game metadata for ${entry.id}`, err);
			}
		}

		if (added > 0 || backfilled > 0) {
			if (added > 0) log(`base games: synced ${added} from Fracital/g`);
			const { refreshInstalledGames } = await import("./installedGames");
			void refreshInstalledGames();
		}
		return added;
	})();

	baseGamesSyncPromise = run;
	return run;
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * `current` with every field of `defaults` it lacks, at any depth inside objects (copied, so a default is never
 * shared). What it has is kept as it is, arrays and values of another type included. `added` lists the dotted
 * paths it filled.
 */
export const fillDefaults = (current: unknown, defaults: unknown, path = ""): { value: unknown; added: string[] } => {
	if (current === undefined) return { value: structuredClone(defaults), added: path ? [path] : [] };
	if (!isRecord(current) || !isRecord(defaults)) return { value: current, added: [] };
	const value: Record<string, unknown> = { ...current };
	const added: string[] = [];
	for (const [key, def] of Object.entries(defaults)) {
		const result = fillDefaults(current[key], def, path ? `${path}.${key}` : key);
		value[key] = result.value;
		added.push(...result.added);
	}
	return { value, added };
};

/**
 * Creates settings.json, or adds any settings (at any depth) it's missing. Returns true if it wrote the file.
 * Serialized with all other settings writers so concurrent edits can never corrupt or reset the file.
 */
export async function applySettingsDefaults(): Promise<boolean> {
	return updateSettingsFile(async (current, status) => {
		if (status === "invalid") {
			// Guard against transient Filer read errors: never wipe an existing file unless a second read also fails.
			await new Promise(resolve => setTimeout(resolve, 25));
			try {
				const retryRaw = await window.fr.fs.promises.readFile(SettingsPath, "utf8");
				const retryParsed = JSON.parse(retryRaw);
				if (isRecord(retryParsed)) {
					const { value, added } = fillDefaults(retryParsed, DEFAULT_SETTINGS);
					if (!added.length) return null;
					log(`settings: added ${added.join(", ")}`);
					return value as Record<string, unknown>;
				}
			} catch {
				// File is genuinely corrupt/empty; rebuild from defaults while preserving cached theme & layout.
			}
		}

		const seed: Record<string, unknown> = current ? { ...current } : {};
		if (!current) {
			const cachedTheme = readBootTheme();
			const cachedLayout = readBootLayout();
			if (cachedLayout) Object.assign(seed, bootLayoutSettings(cachedLayout));
			if (cachedTheme?.name) seed.theme = cachedTheme.name;
		}
		const { value, added } = fillDefaults(seed, DEFAULT_SETTINGS);
		if (current && !added.length) return null;
		log(current ? `settings: added ${added.join(", ")}` : "settings: created settings.json");
		return value as Record<string, unknown>;
	});
}

/** FNV-1a; used to notice when bundled game lists or built-in theme CSS changed. */
export const shortHash = (text: string) => {
	let h = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
	return `${(h >>> 0).toString(16)}:${text.length}`;
};

const newer = (a: string, b: string) => {
	const pa = a.split(".").map(Number);
	const pb = b.split(".").map(Number);
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
		const d = (pa[i] || 0) - (pb[i] || 0);
		if (d) return d > 0;
	}
	return false;
};

const isValidThemeCss = (css: string) => css.includes("{") && !/^\s*(?:<!doctype|<html\b)/i.test(css);

const themeMetaMatches = (installed: Partial<ThemeMeta>, target: ThemeMeta) => installed.name === target.name && installed.description === target.description && installed.author === target.author && installed.color === target.color && installed.brightness === target.brightness;

export interface BuiltinThemeUpdatePlan {
	/** True when this theme should not be touched at all (already up to date or user-customized). */
	skip: boolean;
	/** True when the user modified CSS locally away from the last updater-installed stock hash. */
	userModifiedCss: boolean;
	/** True when index.css needs to be written (missing/corrupt or version bumped on unmodified theme). */
	updateCss: boolean;
	/** True when index.json needs to be written (missing/corrupt or target metadata/version differs). */
	updateMeta: boolean;
}

/**
 * Pure per-file diff planner for a built-in theme folder.
 * Never overwrites user-customized themes (`custom: true` or hand-edited CSS), and separates CSS updates
 * from metadata-only updates so only files that genuinely changed are touched.
 */
export function planBuiltinThemeUpdate(input: { targetMeta: ThemeMeta; installedMeta: (Partial<ThemeMeta> & { custom?: boolean }) | null; existingCss: string | null; recordedCssHash?: string; onlyMissing?: boolean }): BuiltinThemeUpdatePlan {
	const { targetMeta, installedMeta, existingCss, recordedCssHash, onlyMissing } = input;
	if (installedMeta?.custom === true) {
		return { skip: true, userModifiedCss: false, updateCss: false, updateMeta: false };
	}

	const cssValid = typeof existingCss === "string" && isValidThemeCss(existingCss);
	const installedVersion = typeof installedMeta?.version === "string" ? installedMeta.version : null;

	if (onlyMissing) {
		const updateCss = !cssValid;
		const updateMeta = !installedMeta;
		return { skip: !updateCss && !updateMeta, userModifiedCss: false, updateCss, updateMeta };
	}

	const userModifiedCss = Boolean(cssValid && recordedCssHash && shortHash(existingCss!) !== recordedCssHash);
	if (userModifiedCss) {
		// User edited this built-in theme's CSS locally (e.g. in Studio); leave their copy alone.
		return { skip: true, userModifiedCss: true, updateCss: false, updateMeta: false };
	}

	const versionBumped = !installedVersion || newer(targetMeta.version, installedVersion);
	const updateCss = !cssValid || versionBumped;
	const metaDiffers = !installedMeta || versionBumped || !themeMetaMatches(installedMeta, targetMeta) || installedMeta.license !== targetMeta.license;
	return {
		skip: !updateCss && !metaDiffers,
		userModifiedCss: false,
		updateCss,
		updateMeta: metaDiffers,
	};
}

/** Merges built-in metadata onto an existing index.json while preserving any extra user fields. */
export function mergeBuiltinThemeMeta(installedMeta: Record<string, unknown> | null, targetMeta: ThemeMeta): Record<string, unknown> {
	return {
		...(installedMeta ?? {}),
		...targetMeta,
	};
}

async function installOrPatchBuiltinTheme(theme: (typeof BUILTIN_THEMES)[number], state: UpdaterState, opts?: { onlyMissing?: boolean }): Promise<{ changed: boolean; cssChanged: boolean; metaChanged: boolean; hashRecorded: boolean }> {
	const dir = `${ThemePath}${theme.dir}`;
	let existingMetaRaw: string | null = null;
	let installedMeta: (Partial<ThemeMeta> & Record<string, unknown>) | null = null;
	try {
		const raw = await window.fr.fs.promises.readFile(`${dir}/index.json`, "utf8");
		if (typeof raw === "string") {
			existingMetaRaw = raw;
			const parsed = JSON.parse(raw);
			if (isRecord(parsed)) installedMeta = parsed as Partial<ThemeMeta> & Record<string, unknown>;
		}
	} catch {
		installedMeta = null;
	}

	let existingCss: string | null = null;
	try {
		existingCss = await window.fr.fs.promises.readFile(`${dir}/index.css`, "utf8");
	} catch {
		existingCss = null;
	}

	state.themeCssHashes ??= {};
	const recordedCssHash = state.themeCssHashes[theme.dir];
	const plan = planBuiltinThemeUpdate({
		targetMeta: theme.meta,
		installedMeta,
		existingCss,
		recordedCssHash,
		onlyMissing: opts?.onlyMissing,
	});

	if (plan.skip) {
		return { changed: false, cssChanged: false, metaChanged: false, hashRecorded: false };
	}

	let cssChanged = false;
	let metaChanged = false;
	let hashRecorded = false;

	let fetchedCss: string | null = null;
	if (plan.updateCss) {
		const res = await fetch(`${StaticThemePath}/${theme.css}`, { cache: "no-store" });
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const text = await res.text();
		if (!isValidThemeCss(text)) throw new Error("Response was not valid theme CSS");
		fetchedCss = text;
	}

	if (!(await dirExists(dir))) await window.fr.fs.promises.mkdir(dir);

	if (fetchedCss !== null) {
		const nextHash = shortHash(fetchedCss);
		if (state.themeCssHashes[theme.dir] !== nextHash) {
			state.themeCssHashes[theme.dir] = nextHash;
			hashRecorded = true;
		}
		if (existingCss !== fetchedCss) {
			await window.fr.fs.promises.writeFile(`${dir}/index.css`, fetchedCss);
			cssChanged = true;
		}
	}

	if (plan.updateMeta) {
		const merged = mergeBuiltinThemeMeta(installedMeta, theme.meta);
		const nextMetaRaw = JSON.stringify(merged);
		let sameMeta = false;
		if (installedMeta && existingMetaRaw) {
			try {
				sameMeta = JSON.stringify(JSON.parse(existingMetaRaw)) === nextMetaRaw;
			} catch {
				sameMeta = false;
			}
		}
		if (!sameMeta) {
			await window.fr.fs.promises.writeFile(`${dir}/index.json`, nextMetaRaw);
			metaChanged = true;
		}
	}

	if (cssChanged || metaChanged) {
		const installedVer = typeof installedMeta?.version === "string" ? installedMeta.version : null;
		const parts = [cssChanged ? "css" : null, metaChanged ? "meta" : null].filter(Boolean).join("+");
		log(`theme ${theme.dir} (${parts}): ${installedVer ? `${installedVer} -> ` : "installed "}${theme.meta.version}`);
	}

	return { changed: cssChanged || metaChanged, cssChanged, metaChanged, hashRecorded };
}

async function removeThemeDir(dir: string): Promise<void> {
	try {
		const entries = await window.fr.fs.promises.readdir(dir);
		for (const entry of entries) {
			await window.fr.fs.promises.unlink(`${dir}/${entry}`).catch(() => undefined);
		}
		await window.fr.fs.promises.rmdir(dir);
	} catch {
		await window.fr.sh.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
	}
}

/** True when a legacy theme folder looks like a stock built-in (not a user-created custom theme). */
function isManagedLegacyThemeMeta(parsed: Record<string, unknown> | null, theme: (typeof BUILTIN_THEMES)[number]): boolean {
	if (!parsed) return true;
	if (parsed.custom === true) return false;
	if (typeof parsed.author === "string" && parsed.author.trim() && parsed.author !== theme.meta.author && parsed.author !== "Built-in") {
		return false;
	}
	return true;
}

/** Read-only scan of `/themes/` to see which base themes need folder migration, installation, or updating. */
async function inspectThemes(state: UpdaterState): Promise<{
	legacyCount: number;
	newCount: number;
	updateCount: number;
	newNames: string[];
	updateNames: string[];
}> {
	const removed = new Set((state.removedThemes ?? []).map(t => resolveBundledThemeId(t).toLowerCase()));
	let legacyCount = 0;
	const newNames: string[] = [];
	const updateNames: string[] = [];

	if (await dirExists(ThemePath)) {
		for (const theme of BUILTIN_THEMES) {
			const hasNewDir = await dirExists(`${ThemePath}${theme.dir}`);
			let hasLegacyBuiltin = false;
			if (theme.legacyDir && (await dirExists(`${ThemePath}${theme.legacyDir}`))) {
				try {
					const raw = await window.fr.fs.promises.readFile(`${ThemePath}${theme.legacyDir}/index.json`, "utf8").catch(() => "");
					const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
					if (isManagedLegacyThemeMeta(parsed, theme)) {
						hasLegacyBuiltin = true;
						legacyCount++;
					}
				} catch {
					hasLegacyBuiltin = true;
					legacyCount++;
				}
			}

			if (removed.has(theme.dir)) continue;

			if (!hasNewDir && !hasLegacyBuiltin) {
				newNames.push(theme.meta.name);
				continue;
			}

			const activePath = hasNewDir ? `${ThemePath}${theme.dir}` : `${ThemePath}${theme.legacyDir}`;
			let installedMeta: (Partial<ThemeMeta> & { custom?: boolean }) | null = null;
			let existingCss: string | null = null;
			try {
				const parsed = JSON.parse(await window.fr.fs.promises.readFile(`${activePath}/index.json`, "utf8"));
				if (isRecord(parsed)) installedMeta = parsed as Partial<ThemeMeta> & { custom?: boolean };
			} catch {
				installedMeta = null;
			}
			try {
				existingCss = await window.fr.fs.promises.readFile(`${activePath}/index.css`, "utf8");
			} catch {
				existingCss = null;
			}

			const plan = planBuiltinThemeUpdate({
				targetMeta: theme.meta,
				installedMeta,
				existingCss,
				recordedCssHash: state.themeCssHashes?.[theme.dir],
			});
			if (!plan.skip) updateNames.push(theme.meta.name);
		}
	} else {
		for (const theme of BUILTIN_THEMES) {
			if (!removed.has(theme.dir)) newNames.push(theme.meta.name);
		}
	}

	// Also notice if settings.json still references a legacy built-in theme slug.
	if (legacyCount === 0) {
		const settings = await readSettingsFile();
		if (settings && typeof settings.theme === "string" && resolveBundledThemeId(settings.theme) !== settings.theme) {
			legacyCount = 1;
		}
	}

	return { legacyCount, newCount: newNames.length, updateCount: updateNames.length, newNames, updateNames };
}

async function migrateLegacyBuiltinThemeDirs(state: UpdaterState, removed: Set<string>): Promise<{ changed: boolean; activeThemeMigratedTo: string | null }> {
	let changed = false;
	let activeThemeMigratedTo: string | null = null;

	// Normalize any removedThemes entries from legacy slugs to their new IDs.
	if (state.removedThemes?.length) {
		const normalized = [...new Set(state.removedThemes.map(t => resolveBundledThemeId(t).toLowerCase()))];
		if (JSON.stringify(normalized) !== JSON.stringify(state.removedThemes)) {
			state.removedThemes = normalized;
			for (const id of normalized) removed.add(id);
			changed = true;
		}
	}

	// Replace old `/themes/<slug>` built-in folders with `/themes/<id>` (skipping any custom user theme).
	for (const theme of BUILTIN_THEMES) {
		if (!theme.legacyDir) continue;
		const oldDir = `${ThemePath}${theme.legacyDir}`;
		if (!(await dirExists(oldDir))) continue;
		try {
			const metaRaw = await window.fr.fs.promises.readFile(`${oldDir}/index.json`, "utf8").catch(() => "");
			let parsed: Record<string, unknown> | null = null;
			if (metaRaw) {
				try {
					const json = JSON.parse(metaRaw);
					if (isRecord(json)) parsed = json;
				} catch {
					parsed = null;
				}
			}
			if (!isManagedLegacyThemeMeta(parsed, theme)) continue;
			const newDir = `${ThemePath}${theme.dir}`;
			if (!removed.has(theme.dir) && !(await dirExists(newDir))) {
				await window.fr.fs.promises.rename(oldDir, newDir);
				log(`theme ${theme.legacyDir} -> ${theme.dir}`);
			} else {
				await removeThemeDir(oldDir);
			}
			changed = true;
		} catch (err) {
			console.warn(`updater: couldn't migrate theme ${theme.legacyDir}`, err);
		}
	}

	// Update settings.json if the user's active theme was stored under a legacy built-in slug.
	await updateSettingsFile((settings, status) => {
		if (status !== "ok" || !settings || typeof settings.theme !== "string") return null;
		const resolved = resolveBundledThemeId(settings.theme);
		if (resolved === settings.theme) return null;
		settings.theme = resolved;
		activeThemeMigratedTo = resolved;
		log(`settings: theme ${resolved}`);
		changed = true;
		return settings;
	});

	return { changed, activeThemeMigratedTo };
}

async function ensureAtLeastOneTheme(state: UpdaterState): Promise<boolean> {
	if (!(await dirExists(ThemePath))) await window.fr.fs.promises.mkdir(ThemePath);
	try {
		const entries = await window.fr.fs.promises.readdir(ThemePath);
		for (const entry of entries) {
			if ((await fileExists(`${ThemePath}${entry}/index.json`)) && (await fileExists(`${ThemePath}${entry}/index.css`))) {
				return false;
			}
		}
		const fallback = BUILTIN_THEMES[0];
		const res = await installOrPatchBuiltinTheme(fallback, state);
		state.removedThemes = (state.removedThemes ?? []).filter(t => t.toLowerCase() !== fallback.dir);
		return res.changed || res.hashRecorded;
	} catch (err) {
		console.warn("updater: couldn't verify installed themes", err);
		return false;
	}
}

async function syncThemes(state: UpdaterState): Promise<{ changed: boolean; activeThemeMigratedTo: string | null; updatedDirs: string[]; stateDirty: boolean }> {
	if (!(await dirExists(ThemePath))) await window.fr.fs.promises.mkdir(ThemePath);
	const removed = new Set((state.removedThemes ?? []).map(t => resolveBundledThemeId(t).toLowerCase()));
	const mig = await migrateLegacyBuiltinThemeDirs(state, removed);
	let changed = mig.changed;
	let stateDirty = mig.changed;
	const updatedDirs: string[] = [];

	await Promise.allSettled(
		BUILTIN_THEMES.map(async theme => {
			if (removed.has(theme.dir)) return;
			try {
				const res = await installOrPatchBuiltinTheme(theme, state);
				if (res.hashRecorded) stateDirty = true;
				if (res.changed) {
					changed = true;
					updatedDirs.push(theme.dir);
				}
			} catch (err) {
				console.warn(`updater: couldn't update theme ${theme.dir}`, err);
			}
		}),
	);

	if (await ensureAtLeastOneTheme(state)) {
		changed = true;
		stateDirty = true;
	}

	if (changed && typeof window !== "undefined") {
		window.dispatchEvent(new CustomEvent("themes-upd"));
	}
	return { changed, activeThemeMigratedTo: mig.activeThemeMigratedTo, updatedDirs, stateDirty };
}

/** Dispatches a targeted theme-reload only if the currently active theme actually migrated or changed on disk. */
async function notifyIfActiveThemeChanged(activeThemeMigratedTo: string | null, updatedDirs: string[]) {
	if (typeof window === "undefined") return;
	if (activeThemeMigratedTo) {
		window.dispatchEvent(new CustomEvent("theme-reload", { detail: { id: activeThemeMigratedTo, force: true, persist: false } }));
		return;
	}
	if (!updatedDirs.length) return;
	const settings = await readSettingsFile();
	const currentTheme = typeof settings?.theme === "string" ? resolveBundledThemeId(settings.theme).toLowerCase() : null;
	if (currentTheme && updatedDirs.some(dir => dir.toLowerCase() === currentTheme)) {
		window.dispatchEvent(new CustomEvent("theme-reload", { detail: { id: currentTheme, force: true, persist: false } }));
	}
}

let themeSyncInFlight: Promise<boolean> | null = null;

/** Explicitly syncs all built-in themes (replacing legacy folders and updating only changed files). */
export function syncBuiltinThemes(): Promise<boolean> {
	if (!window.fr?.fs) return Promise.resolve(false);
	themeSyncInFlight ??= (async () => {
		const state = await readState();
		const beforeRemoved = JSON.stringify(state.removedThemes ?? []);
		const { changed, activeThemeMigratedTo, updatedDirs, stateDirty } = await syncThemes(state);
		if (stateDirty || JSON.stringify(state.removedThemes ?? []) !== beforeRemoved) {
			await writeState(state);
		}
		await notifyIfActiveThemeChanged(activeThemeMigratedTo, updatedDirs);
		return changed;
	})().finally(() => {
		themeSyncInFlight = null;
	});
	return themeSyncInFlight;
}

/** Installs missing files of a specific built-in theme on demand without overwriting intact files. */
export async function ensureBuiltinTheme(id: string): Promise<boolean> {
	if (!window.fr?.fs) return false;
	const key = resolveBundledThemeId(id).toLowerCase();
	const theme = BUILTIN_THEMES.find(t => t.dir === key);
	if (!theme) return false;
	try {
		if (!(await dirExists(ThemePath))) await window.fr.fs.promises.mkdir(ThemePath);
		const state = await readState();
		const res = await installOrPatchBuiltinTheme(theme, state, { onlyMissing: true });
		if (res.hashRecorded) await writeState(state).catch(() => undefined);
		if (res.changed && typeof window !== "undefined") window.dispatchEvent(new CustomEvent("themes-upd"));
		return true;
	} catch (err) {
		console.warn(`updater: couldn't install theme ${theme.dir}`, err);
		return false;
	}
}

// Runtime context saved by init() so applyPendingUpdates() & checkForFsUpdates() can run on demand.
let latestGamesSignature = "";
let applyBundledGamesHook: (() => Promise<boolean>) | null = null;

export function registerBundledGamesUpdater(fn: () => Promise<boolean>) {
	applyBundledGamesHook = fn;
}

/** Read-only scan of all non-breaking FS updates currently waiting for user approval. */
export async function detectPendingUpdates(stateOverride?: UpdaterState): Promise<PendingUpdateItem[]> {
	if (!window.fr?.fs) return [];
	const state = stateOverride ?? (await readState());
	const items: PendingUpdateItem[] = [];

	// 1. Built-in themes (folder ID migration + new/updated base themes)
	const { legacyCount, newCount, updateCount, newNames, updateNames } = await inspectThemes(state);
	if (legacyCount > 0 || newCount > 0 || updateCount > 0) {
		const parts: string[] = [];
		if (legacyCount > 0) parts.push(`replace ${legacyCount} base theme ${legacyCount === 1 ? "folder" : "folders"} with IDs`);
		if (newCount > 0) {
			const label = newNames.length <= 3 ? newNames.join(", ") : `${newCount} new themes`;
			parts.push(`add ${label}`);
		}
		if (updateCount > 0) {
			const label = updateNames.length <= 3 ? updateNames.join(", ") : `${updateCount} themes`;
			parts.push(`update ${label}`);
		}
		const summary = parts.join(", ");
		items.push({
			id: "builtin-themes",
			title: "Base Themes",
			summary: `${summary.charAt(0).toUpperCase() + summary.slice(1)}.`,
			category: "themes",
		});
	}

	// 2. Bundled Flash games update (only when games were previously copied and signature changed)
	if (latestGamesSignature && state.games && state.games !== latestGamesSignature) {
		items.push({
			id: "bundled-games",
			title: "Bundled Games",
			summary: "Updates bundled Flash game assets in your local files.",
			category: "games",
		});
	}

	// 3. New default quick links
	const ql = detectQuickLinksChanges(state);
	if (ql.added > 0 || ql.filled > 0) {
		const parts: string[] = [];
		if (ql.added > 0) parts.push(`add ${ql.added} new default ${ql.added === 1 ? "shortcut" : "shortcuts"}`);
		if (ql.filled > 0) parts.push(`fill missing fields on ${ql.filled}`);
		const summary = parts.join(" and ");
		items.push({
			id: "quick-links",
			title: "Quick Links",
			summary: `${summary.charAt(0).toUpperCase() + summary.slice(1)}.`,
			category: "links",
		});
	}

	// 4. Non-breaking one-time migrations
	for (const step of MIGRATIONS) {
		if (step.breaking || state.applied.includes(step.id)) continue;
		try {
			const needed = step.check ? await step.check() : true;
			if (needed) {
				items.push({
					id: `mig:${step.id}`,
					title: step.title,
					summary: step.summary,
					category: "fs",
				});
			}
		} catch {
			// Skip unreadable checks.
		}
	}

	return items;
}

/** Re-checks for pending FS updates and surfaces the floating toast if any are found. */
export async function checkForFsUpdates(reopenToast = false): Promise<PendingUpdateItem[]> {
	const pending = await detectPendingUpdates();
	useUpdaterStore.setState(prev => ({
		pending,
		dismissed: reopenToast ? false : pending.length === 0 ? false : prev.dismissed,
	}));
	return pending;
}

/** Applies all pending non-breaking FS updates after the user explicitly accepts. */
export async function applyPendingUpdates(): Promise<boolean> {
	if (!window.fr?.fs) return false;
	const store = useUpdaterStore.getState();
	if (store.applying) return false;

	const pending = await detectPendingUpdates();
	if (pending.length === 0) {
		useUpdaterStore.setState({ pending: [], lastResult: { ok: true, message: "Your local files are already up to date." } });
		return true;
	}

	useUpdaterStore.setState({ applying: true, progressText: "Preparing updates...", lastResult: null });
	const state = await readState();
	let failures = 0;
	let activeThemeMigratedTo: string | null = null;
	const updatedThemeDirs: string[] = [];

	try {
		for (const item of pending) {
			useUpdaterStore.setState({ progressText: `Updating ${item.title}...` });
			try {
				if (item.id === "builtin-themes") {
					const res = await syncThemes(state);
					if (res.activeThemeMigratedTo) activeThemeMigratedTo = res.activeThemeMigratedTo;
					updatedThemeDirs.push(...res.updatedDirs);
				} else if (item.id === "bundled-games") {
					if (applyBundledGamesHook) {
						const ok = await applyBundledGamesHook();
						if (!ok) failures++;
					}
					if (latestGamesSignature) state.games = latestGamesSignature;
				} else if (item.id === "quick-links") {
					syncQuickLinks(state);
				} else if (item.id.startsWith("mig:")) {
					const migId = item.id.slice(4);
					const step = MIGRATIONS.find(m => m.id === migId);
					if (step && !state.applied.includes(step.id)) {
						await step.run();
						state.applied.push(step.id);
						log(`migration ${step.id}`);
					}
				}
			} catch (err) {
				failures++;
				console.warn(`updater: failed applying ${item.id}`, err);
			}
		}

		// Also mark any no-op non-breaking migrations as applied once the user accepts an update pass.
		for (const step of MIGRATIONS) {
			if (step.breaking || state.applied.includes(step.id)) continue;
			const needed = step.check ? await Promise.resolve(step.check()).catch(() => false) : false;
			if (!needed) state.applied.push(step.id);
		}

		state.updaterVersion = Math.max(state.updaterVersion ?? 0, PROMPT_UPDATER_VERSION);
		await writeState(state);
		await notifyIfActiveThemeChanged(activeThemeMigratedTo, updatedThemeDirs);

		const remaining = await detectPendingUpdates(state);
		useUpdaterStore.setState({
			pending: remaining,
			applying: false,
			progressText: "",
			dismissed: false,
			lastResult: failures > 0 ? { ok: false, message: "Some updates could not be applied. Try again later." } : { ok: true, message: "Local files updated successfully." },
		});
		return failures === 0;
	} catch (err) {
		console.error("updater: applyPendingUpdates failed", err);
		useUpdaterStore.setState({
			applying: false,
			progressText: "",
			lastResult: { ok: false, message: "Update failed. Try again later." },
		});
		return false;
	}
}

/**
 * Boot entrypoint called from init():
 * - Fresh browser: bootstraps settings, themes, and quick links immediately and enables prompted future updates.
 * - Existing browser upgrading from before prompted updates (`updaterVersion < PROMPT_UPDATER_VERSION`):
 *   runs one automatic incremental update (settings defaults, built-in themes + legacy ID migration,
 *   migrations, quick links, and bundled games refresh) so all new features land seamlessly, then switches
 *   this browser over to self-accepting updates for future releases.
 * - Existing browser already on `PROMPT_UPDATER_VERSION`: forces ONLY breaking/required updates and missing
 *   settings defaults, then detects non-breaking FS updates read-only and surfaces them in `UpdateToast`.
 */
export async function runUpdater(gamesList: string): Promise<{ refreshGames: boolean; commitGames: () => Promise<void> }> {
	const gamesSignature = shortHash(gamesList);
	latestGamesSignature = gamesSignature;
	const state = await readState();
	const isFreshBrowser = !(await fileExists(SettingsPath));

	// Always ensure required settings keys exist so the app can boot safely.
	await applySettingsDefaults();

	const commitGames = async () => {
		const latest = await readState();
		latest.games = gamesSignature;
		await writeState(latest);
	};

	if (isFreshBrowser) {
		await syncThemes(state);
		for (const step of MIGRATIONS) {
			if (!state.applied.includes(step.id)) {
				if (step.breaking) {
					try {
						await step.run();
					} catch (err) {
						console.warn(`updater: bootstrap migration ${step.id} failed`, err);
					}
				}
				state.applied.push(step.id);
			}
		}
		syncQuickLinks(state);
		state.updaterVersion = PROMPT_UPDATER_VERSION;
		await writeState(state);
		useUpdaterStore.setState({ pending: [], dismissed: false });
		return { refreshGames: true, commitGames };
	}

	if (shouldAutoRolloutUpdates(state)) {
		// One-time automatic rollout for browsers upgrading from before self-accepting updates existed.
		// Runs incrementally so custom themes, user-edited CSS, and existing settings are never wiped.
		const themeRes = await syncThemes(state);
		for (const step of MIGRATIONS) {
			if (state.applied.includes(step.id)) continue;
			try {
				const needed = step.check ? await Promise.resolve(step.check()).catch(() => true) : true;
				if (needed) {
					await step.run();
					log(`rollout migration ${step.id}`);
				}
				state.applied.push(step.id);
			} catch (err) {
				console.warn(`updater: rollout migration ${step.id} failed`, err);
			}
		}
		syncQuickLinks(state);
		state.updaterVersion = PROMPT_UPDATER_VERSION;
		await writeState(state);
		await notifyIfActiveThemeChanged(themeRes.activeThemeMigratedTo, themeRes.updatedDirs);

		// Empty in normal conditions; if a theme fetch failed offline, only that item surfaces for retry.
		// Exclude bundled-games here because `refreshGames` below already refreshes them automatically on Games open.
		const pending = (await detectPendingUpdates(state)).filter(item => item.id !== "bundled-games");
		useUpdaterStore.setState({ pending, dismissed: false, lastResult: null });
		return {
			refreshGames: state.games !== gamesSignature,
			commitGames,
		};
	}

	// Existing browser already on self-accepting updates: run ONLY breaking migrations & zero-theme recovery automatically.
	let stateChanged = false;
	if (await ensureAtLeastOneTheme(state)) stateChanged = true;

	for (const step of MIGRATIONS) {
		if (!step.breaking || state.applied.includes(step.id)) continue;
		try {
			await step.run();
			state.applied.push(step.id);
			stateChanged = true;
			log(`breaking migration ${step.id}`);
		} catch (err) {
			console.warn(`updater: breaking migration ${step.id} failed`, err);
		}
	}

	// Mark already-satisfied non-breaking migrations so they don't keep re-checking.
	for (const step of MIGRATIONS) {
		if (step.breaking || state.applied.includes(step.id)) continue;
		if (step.check) {
			const needed = await Promise.resolve(step.check()).catch(() => true);
			if (!needed) {
				state.applied.push(step.id);
				stateChanged = true;
			}
		}
	}

	if (stateChanged) await writeState(state);

	// Detect non-breaking FS updates read-only — do NOT mutate until user accepts in UpdateToast.
	const pending = await detectPendingUpdates(state);
	useUpdaterStore.setState({ pending, dismissed: false, lastResult: null });

	// Only copy bundled games automatically if this browser never copied them before (`!state.games`).
	// Updates to already-copied bundled games wait for the user to accept the prompt.
	return {
		refreshGames: !state.games,
		commitGames,
	};
}

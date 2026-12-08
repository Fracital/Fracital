import { writeBootAccount } from "./libs/bootCache.ts";
import type { libcurl } from "libcurl.js";

declare global {
	interface Window {
		Filer: FilerType;
		loadLock: boolean;
		/** Server-injected client config (see src/server/relay-gate.ts). */
		__FRX_CFG__?: { relay?: string; talk?: string };
	}
}

// For webOS Builds of Fracital
export const ThemePath = "/themes/";
export const StaticThemePath = "/themes";
export const SettingsPath = "/settings.json";
export const MusicPath = "/music/";
export const GamesPath = "/games/";
export const isWebOS = false;
// Relay path comes from the server-injected config (gated, neutral name);
// the legacy literal is only a fallback for local dev without a gate key.
const relayPath = typeof window !== "undefined" ? window.__FRX_CFG__?.relay || "/wisp/" : "/wisp/";
export const wispURL = typeof window !== "undefined" && window.location && window.location.origin ? `${window.location.origin.replace(/^https?:\/\//, window.location.protocol === "https:" ? "wss://" : "ws://")}${relayPath}` : "";
// The signed-in account lives in /account.json; bootCache keeps a synchronous copy for the first paint.
export const saveLogin = async ({ id, display, handle, avatar }: { id: string; display: string; handle: string; avatar: string | any }) => {
	await window.fr.fs.promises.writeFile("/account.json", JSON.stringify({ id, display, handle, avatar }), "utf8");
	writeBootAccount({ id, display, handle, avatar });
};
export const getLogin = async (): Promise<{ id: string; display: string; handle: string; avatar: string | any } | null> => {
	const login = (await fileExists("/account.json")) ? JSON.parse(await window.fr.fs.promises.readFile("/account.json", "utf8")) : null;
	writeBootAccount(login);
	return login;
};
export const clearLogin = async (): Promise<void> => {
	writeBootAccount(null);
	if (await fileExists("/account.json")) {
		await window.fr.fs.promises.unlink("/account.json");
	}
};

/** The proxy engines a tab can run on: STomp (default), Scramjet, Scramjet v3 ("sj3"), and UV. */
export type ProxyEngine = "st" | "sj" | "sj3" | "uv";
export const PROXY_ENGINES: readonly ProxyEngine[] = ["st", "sj", "sj3", "uv"];
/** Renders the tabs in the tab view instead of the side panel. */
export const TAB_VIEW_SETTING = "tab-view";
/** Which edge the docked tab strip sits on (when Big Screen / tab-view is off). */
export const TABS_POSITION_SETTING = "tabs-position";
export type TabsPosition = "left" | "right" | "top" | "bottom";
export const tabsPosition = (settings: Record<string, unknown>): TabsPosition => {
	const value = settings[TABS_POSITION_SETTING];
	return value === "left" || value === "right" || value === "top" || value === "bottom" ? value : "right";
};
/** Where the Quick Player docks: "auto" puts it in the side panel on wide screens and at the bottom on small screens. */
export const QUICK_PLAYER_POSITION_SETTING = "quick-player-position";
export type QuickPlayerPosition = "auto" | "side" | "bottom" | "top";
export type QuickPlayerDock = "side" | "bottom" | "top";
export const quickPlayerPosition = (settings: Record<string, unknown>): QuickPlayerPosition => {
	const value = settings[QUICK_PLAYER_POSITION_SETTING];
	return value === "side" || value === "bottom" || value === "top" || value === "auto" ? value : "auto";
};
/** Resolves the Quick Player's effective dock, flipping top <-> bottom when docked tabs occupy the same horizontal edge. */
export const resolveQuickPlayerDock = (pref: QuickPlayerPosition, smallScreen: boolean, tabsPos: TabsPosition, tabView: boolean): QuickPlayerDock => {
	const base: QuickPlayerDock = pref === "auto" ? (smallScreen ? "bottom" : "side") : pref;
	if (!tabView) {
		if (tabsPos === "top" && base === "top") return "bottom";
		if (tabsPos === "bottom" && base === "bottom") return "top";
	}
	return base;
};
/** Home page snowfall overlay mode: "auto" shows in December or with a Christmas theme, "on" always shows, "off" hides. */
export const HOME_SNOW_SETTING = "home-snow";
export type HomeSnowMode = "auto" | "on" | "off";
export const homeSnowMode = (settings: Record<string, unknown>): HomeSnowMode => {
	const value = settings[HOME_SNOW_SETTING];
	return value === "on" || value === "off" || value === "auto" ? value : "auto";
};
/** Maximum number of snow particles shown on the Home page. */
export const HOME_SNOW_AMOUNT_SETTING = "home-snow-amount";
export const HOME_SNOW_AMOUNT_DEFAULT = 80;
export const HOME_SNOW_AMOUNT_MIN = 15;
export const HOME_SNOW_AMOUNT_MAX = 200;
export const homeSnowAmount = (settings: Record<string, unknown>): number => {
	const value = settings[HOME_SNOW_AMOUNT_SETTING];
	if (typeof value !== "number" || !Number.isFinite(value)) return HOME_SNOW_AMOUNT_DEFAULT;
	return Math.min(HOME_SNOW_AMOUNT_MAX, Math.max(HOME_SNOW_AMOUNT_MIN, Math.round(value)));
};
/** Closing a group also closes its tabs. Off (the default), they stay open, out of any group. */
export const CLOSE_GROUP_TABS_SETTING = "close-group-tabs";
/** Groups show first and tabs in no group after them, instead of mixed in the order the user put them. */
export const GROUPS_ON_TOP_SETTING = "groups-on-top";
/** How tiled split tabs are framed in the viewport: floating rounded islands (default) or edge-to-edge hairline panes. */
export const SPLIT_TILE_STYLE_SETTING = "split-tile-style";
export type SplitTileStyle = "islands" | "edge";
export const splitTileStyle = (settings: Record<string, unknown>): SplitTileStyle => (settings[SPLIT_TILE_STYLE_SETTING] === "edge" ? "edge" : "islands");
/** How tiled split tabs appear in the tab list: merged split row (default) or individual tabs with slot badges. */
export const SPLIT_TAB_DISPLAY_SETTING = "split-tab-display";
export type SplitTabDisplay = "merged" | "badges";
export const splitTabDisplay = (settings: Record<string, unknown>): SplitTabDisplay => (settings[SPLIT_TAB_DISPLAY_SETTING] === "badges" ? "badges" : "merged");
/** Minutes a web tab can stay in the background before it sleeps (its page unloads until it's opened again); 0 is off. */
export const TAB_SLEEP_SETTING = "tab-sleep-minutes";
export const TAB_SLEEP_DEFAULT_MINUTES = 30;
export const TAB_SLEEP_LOW_SPEC_DEFAULT_MINUTES = 5;
export const TAB_SLEEP_MAX_MINUTES = 24 * 60;
const IS_LOW_SPEC_DEVICE = typeof navigator !== "undefined" && ((navigator.hardwareConcurrency || 8) <= 4 || ((navigator as Navigator & { deviceMemory?: number }).deviceMemory || 8) <= 4);
/** The sleep timer in minutes, 0 when off; adapts to 5 min on low-spec Chromebooks when unset. */
export const tabSleepMinutes = (settings: Record<string, unknown>): number => {
	const value = settings[TAB_SLEEP_SETTING];
	if (typeof value !== "number" || !Number.isFinite(value)) return IS_LOW_SPEC_DEVICE ? TAB_SLEEP_LOW_SPEC_DEFAULT_MINUTES : TAB_SLEEP_DEFAULT_MINUTES;
	return Math.min(TAB_SLEEP_MAX_MINUTES, Math.max(0, Math.round(value)));
};
export const isProxyEngine = (value: unknown): value is ProxyEngine => typeof value === "string" && (PROXY_ENGINES as readonly string[]).includes(value);

export const getProxy = async (): Promise<ProxyEngine> => {
	try {
		if (!window.fr?.fs) return "st";
		const data = JSON.parse(await window.fr.fs.promises.readFile(SettingsPath, "utf8"));
		return isProxyEngine(data.proxy) ? data.proxy : "st";
	} catch {
		return "st";
	}
};

export const changeProxy = async (proxy: ProxyEngine): Promise<void> => {
	try {
		if (!window.fr?.fs) return;
		const { patchSettingsFile } = await import("./libs/settingsFile");
		await patchSettingsFile({ proxy });
	} catch (error) {
		console.error("Failed to save proxy selection:", error);
	}
};

export const dirExists = async (path: string): Promise<boolean> => {
	return new Promise(resolve => {
		if (typeof window.fr === "undefined" || typeof window.fr.fs === "undefined") return resolve(false);
		window.fr.fs.stat(path, (err: any, stats: any) => {
			if (err) {
				if (err.code === "ENOENT") {
					resolve(false);
				} else {
					console.error(err);
					resolve(false);
				}
			} else {
				const exists = stats.type === "DIRECTORY";
				resolve(exists);
			}
		});
	});
};

export const fileExists = async (path: string): Promise<boolean> => {
	return new Promise(resolve => {
		if (typeof window.fr === "undefined" || typeof window.fr.fs === "undefined") return resolve(false);
		window.fr.fs.stat(path, (err: any, stats: any) => {
			if (err) {
				if (err.code === "ENOENT") {
					resolve(false);
				} else {
					console.error(err);
					resolve(false);
				}
			} else {
				const exists = stats.type === "FILE";
				resolve(exists);
			}
		});
	});
};

export interface COM {
	theme: {
		getTheme: () => any;
		setTheme: (name: string) => Promise<boolean>;
	};
	dialog: {
		prompt: (options: { title: string; message: string; defaultValue?: string; onOk: (value: string) => void }) => void;
		alert: (options: { title: string; message: string; onOk?: () => void }) => void;
	};
	fs: FilerFS;
	buffer: any;
	sh: any;
	net: typeof libcurl;
	sync: {
		get: () => Promise<any>;
		set: () => Promise<void>;
		syncing: boolean;
	};
}

export interface SongProps {
	title: string;
	artist: string;
	album: string;
	genre: string;
	year: string;
	cover: string | any;
	src: string;
}

export interface Track {
	id: string;
	folderName?: string;
	title: string;
	artists: string | string[];
	album: string;
	genre: string;
	year: string | Date;
	cover: string;
	explicit: boolean;
	src?: string;
	/** Set for tracks streamed from the Digital Library, which can link back to their artist/album pages. */
	source?: "digital-library";
	artistId?: string;
	albumId?: string;
	/** The Digital Library track id (stable; `id` is re-generated per queue entry). */
	libraryId?: string;
	/** Queued by radio (replaced when the station re-tunes); unset for songs the user queued. */
	radio?: boolean;
	/** Set when this queue item is a music video (YouTube videoId); plays its video in the fullscreen player. */
	videoId?: string;
	/** Known duration in seconds for a queued music video. */
	videoSeconds?: number | null;
}

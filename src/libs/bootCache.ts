/**
 * What the first paint needs before Filer (IndexedDB, async) has been read: the theme, the tab layout settings and
 * who's signed in. Copied to localStorage whenever the real ones change, so the loading skeleton and the app's first
 * render show the user's own theme, layout and account instead of the defaults. Kept dependency-free: the skeleton
 * and main.tsx import it.
 */

export type BootTabsPosition = "left" | "right" | "top" | "bottom";

export interface BootLayout {
	/** Big Screen tabs (the tab view). */
	tabView: boolean;
	/** The compact icon rail. */
	compact: boolean;
	tabsLeft: boolean;
	tabsPos?: BootTabsPosition;
}

const normalizeTabsPos = (value: unknown, fallbackLeft = false): BootTabsPosition => (value === "left" || value === "right" || value === "top" || value === "bottom" ? value : fallbackLeft ? "left" : "right");

export interface BootAccount {
	id: string;
	display: string;
	handle: string;
	avatar: string | null;
}

export interface BootTheme {
	name: string;
	brightness: string;
	css: string;
}

const THEME_KEY = "fracital:boot-theme";
const LAYOUT_KEY = "fracital:boot-layout";
const BOOT_COOKIE = "fr_ui";
const HEX6 = /^[0-9a-f]{6}$/i;
/** A bigger theme isn't copied; it shows once Filer is read. */
const THEME_CSS_MAX = 256 * 1024;
/** The theme's <style>: put in by applyBootTheme, then reused (and replaced) by theme.ts. */
export const BOOT_THEME_ID = "theme-style";
/** Server-injected first-paint vars from `fr_ui`; removed as soon as the real theme style mounts. */
export const SSR_BOOT_STYLE_ID = "ssr-boot-vars";
const ACCOUNT_KEY = "fracital:boot-account";
/** A bigger avatar (a data URL) isn't copied; the top bar shows it once Filer is read. */
const AVATAR_MAX = 64 * 1024;

const read = <T>(key: string): T | null => {
	try {
		return JSON.parse(localStorage.getItem(key) || "null");
	} catch {
		return null;
	}
};

const write = (key: string, value: unknown) => {
	try {
		if (value === null) localStorage.removeItem(key);
		else localStorage.setItem(key, JSON.stringify(value));
	} catch {
		// Private mode or full: the first paint just shows the defaults.
	}
};

export const readBootLayout = (): BootLayout | null => {
	if (typeof window === "undefined") return null;
	const saved = read<BootLayout>(LAYOUT_KEY);
	return saved && typeof saved.tabView === "boolean" ? saved : null;
};

/** A phone-sized window: where Shell's bar row (the window less 32px) is under its TINY_WIDTH. */
export const isPhoneScreen = () => typeof window !== "undefined" && window.innerWidth < 632;

const extractHexVar = (css: string, varName: string): string | null => {
	const m = new RegExp(`${varName}\\s*:\\s*#([0-9a-f]{6})`, "i").exec(css);
	return m ? m[1].toLowerCase() : null;
};

/**
 * Mirrors minimal non-sensitive layout + palette hex hints into a small cookie on direct hosts
 * so the server's first-paint SSR shell matches the user's brightness, colors, and tab layout on byte 1.
 * Never sets a cookie on decoy hosts (which prepend `var __a0 = ...`).
 */
const syncBootCookie = () => {
	if (typeof window === "undefined" || typeof document === "undefined" || "__a0" in window) return;
	try {
		const layout = readBootLayout();
		const theme = readBootTheme();
		const tp = normalizeTabsPos(layout?.tabsPos, layout?.tabsLeft)[0]; // l|r|t|b
		const tv = layout?.tabView ? "1" : "0";
		const cp = layout?.compact ? "1" : "0";
		const br = theme?.brightness === "light" ? "l" : "d";
		const parts = [`tv=${tv}`, `cp=${cp}`, `tp=${tp}`, `br=${br}`];
		if (theme?.css) {
			const bg = extractHexVar(theme.css, "--primary");
			const sf = extractHexVar(theme.css, "--secondary");
			const ac = extractHexVar(theme.css, "--accent");
			if (bg && HEX6.test(bg)) parts.push(`bg=${bg}`);
			if (sf && HEX6.test(sf)) parts.push(`sf=${sf}`);
			if (ac && HEX6.test(ac)) parts.push(`ac=${ac}`);
		}
		const secure = window.location.protocol === "https:" ? "; Secure" : "";
		document.cookie = `${BOOT_COOKIE}=${parts.join(".")}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`;
	} catch {
		// Ignore when cookies are disabled.
	}
};

export interface ParsedBootCookie {
	layout: BootLayout;
	brightness: "dark" | "light";
	primary?: string;
	secondary?: string;
	accent?: string;
}

/** Parses the `fr_ui` cookie on the server (pure, dependency-free, strictly validated). */
export const parseBootCookie = (cookieHeader: string | undefined): ParsedBootCookie | null => {
	if (!cookieHeader) return null;
	const match = /(?:^|;\s*)fr_ui=([^;]+)/.exec(cookieHeader);
	if (!match) return null;
	const map: Record<string, string> = {};
	for (const part of match[1].split(".")) {
		const eq = part.indexOf("=");
		if (eq > 0) map[part.slice(0, eq)] = part.slice(eq + 1);
	}
	const tpMap: Record<string, BootTabsPosition> = { l: "left", r: "right", t: "top", b: "bottom" };
	const tabsPos = tpMap[map.tp] ?? "right";
	const tabView = map.tv === "1";
	const compact = map.cp === "1";
	const brightness: "dark" | "light" = map.br === "l" ? "light" : "dark";
	const hex = (v: string | undefined) => (v && HEX6.test(v) ? `#${v.toLowerCase()}` : undefined);
	return {
		layout: { tabView, compact, tabsLeft: tabsPos === "left", tabsPos },
		brightness,
		primary: hex(map.bg),
		secondary: hex(map.sf),
		accent: hex(map.ac),
	};
};

/** From settings.json's keys. */
export const writeBootLayout = (settings: Record<string, unknown>) => {
	const tabsPos = normalizeTabsPos(settings["tabs-position"]);
	const next: BootLayout = { tabView: settings["tab-view"] === true, compact: settings["compact-tabs"] === true, tabsLeft: tabsPos === "left", tabsPos };
	const saved = readBootLayout();
	if (!saved || saved.tabView !== next.tabView || saved.compact !== next.compact || saved.tabsLeft !== next.tabsLeft || saved.tabsPos !== next.tabsPos) {
		write(LAYOUT_KEY, next);
		syncBootCookie();
	}
};

/** The settings.json keys the copy stands in for. */
export const bootLayoutSettings = (layout: BootLayout) => ({ "tab-view": layout.tabView, "compact-tabs": layout.compact, "tabs-position": normalizeTabsPos(layout.tabsPos, layout.tabsLeft) });

export const readBootAccount = (): BootAccount | null => {
	if (typeof window === "undefined") return null;
	const saved = read<BootAccount>(ACCOUNT_KEY);
	return saved && typeof saved.id === "string" && typeof saved.display === "string" ? saved : null;
};

export const writeBootAccount = (account: { id: string; display: string; handle: string; avatar?: unknown } | null) =>
	write(ACCOUNT_KEY, account && { id: account.id, display: account.display, handle: account.handle, avatar: typeof account.avatar === "string" && account.avatar.length <= AVATAR_MAX ? account.avatar : null });

export const readBootTheme = (): BootTheme | null => {
	if (typeof window === "undefined") return null;
	const saved = read<BootTheme>(THEME_KEY);
	return saved && typeof saved.css === "string" && typeof saved.name === "string" ? saved : null;
};

export const writeBootTheme = (theme: BootTheme) => {
	const saved = readBootTheme();
	if (saved && saved.name === theme.name && saved.brightness === theme.brightness && saved.css === theme.css) return;
	write(THEME_KEY, theme.css.length <= THEME_CSS_MAX ? theme : null);
	syncBootCookie();
};

/** Puts last time's theme in before anything renders (into the cloak's shadow root when there is one, as theme.ts does). */
export const applyBootTheme = (shadow: ShadowRoot | null) => {
	if (!shadow) syncBootCookie();
	const theme = readBootTheme();
	if (!theme || (shadow ?? document).getElementById(BOOT_THEME_ID)) return;
	const style = document.createElement("style");
	style.id = BOOT_THEME_ID;
	style.textContent = shadow ? theme.css.replace(/:root\b/g, ":host") : theme.css;
	(shadow ?? document.head).appendChild(style);
	if (!shadow) document.getElementById(SSR_BOOT_STYLE_ID)?.remove();
};

/** The settings.json keys the copies stand in for, until it's read. */
export const bootSettings = () => {
	const layout = readBootLayout();
	const theme = readBootTheme();
	return { ...(layout ? bootLayoutSettings(layout) : {}), ...(theme ? { theme: theme.name, brightness: theme.brightness } : {}) };
};

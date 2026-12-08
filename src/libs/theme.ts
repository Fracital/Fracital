import { createId } from "@paralleldrive/cuid2";
import { useSettingsStore } from "../store";
import { dirExists, StaticThemePath, ThemePath } from "../types";
import { BOOT_THEME_ID, readBootTheme, SSR_BOOT_STYLE_ID, writeBootTheme } from "./bootCache";
import { getCloakShadowRoot } from "./cloak";
import { reducedMotion } from "./motion";
import { patchSettingsFile, readSettingsFile } from "./settingsFile";
import { ensureBuiltinTheme, getBuiltinThemeCssFile, markBundledThemeRemoved, resolveBundledThemeId } from "./updater";

interface ThemeHmrState {
	appliedThemeId?: string | null;
	appliedThemeCss?: string;
	appliedThemeBrightness?: "dark" | "light";
}

const hmrState = (import.meta.hot?.data as ThemeHmrState | undefined) ?? {};
let styleElement: HTMLStyleElement | null = null;
let appliedThemeId: string | null = typeof hmrState.appliedThemeId === "string" ? hmrState.appliedThemeId : null;
let appliedThemeCss: string = typeof hmrState.appliedThemeCss === "string" ? hmrState.appliedThemeCss : "";
let appliedThemeBrightness: "dark" | "light" = hmrState.appliedThemeBrightness === "light" ? "light" : "dark";

export const BUNDLED_THEMES = [
	"default",
	"light",
	"eb8ndjiefb",
	"k4m9x2p7qw",
	"r7v3n8c5tz",
	"p2w6j9h4yb",
	"m5q8f3x2dk",
	"n9t4b7v6lc",
	"c6h2z8r5gp",
	"w3d7k5m9sf",
	"y8p4s2n6vx",
	"v5j9t3q8wm",
	"x7m4p9c2vn",
	"f4s8k2w6cr",
] as const;

export const CHRISTMAS_THEME_IDS = new Set(["x7m4p9c2vn", "f4s8k2w6cr"]);

/** True when the given theme id (or legacy slug) is one of the bundled Christmas themes. */
export const isChristmasTheme = (themeId: unknown): boolean => {
	if (typeof themeId !== "string" || !themeId.trim()) return false;
	return CHRISTMAS_THEME_IDS.has(resolveBundledThemeId(themeId).toLowerCase());
};

export type ThemeBrightness = "dark" | "light";

export interface ThemePalette {
	primary: string;
	secondary: string;
	tertiary: string;
	quaternary: string;
	accent: string;
	logoPrimary: string;
	logoSecondary: string;
	textPrimary: string;
	brightness: ThemeBrightness;
}

export interface ThemeMeta {
	name: string;
	description: string;
	author: string;
	version: string;
	license: string;
	color: string;
	brightness: ThemeBrightness;
	custom?: boolean;
	palette?: Partial<ThemePalette>;
	extraCss?: string;
	/** Set when installed from or published to the Web Store. */
	storeId?: string;
	storeSlug?: string;
}

export interface ThemeRecord extends ThemeMeta {
	/** Folder name under `/themes/`. */
	id: string;
	bundled: boolean;
	css: string;
	palette: ThemePalette;
}

export const DEFAULT_DARK_PALETTE: ThemePalette = {
	primary: "#1a1a1a",
	secondary: "#232323",
	tertiary: "#2a2a2a",
	quaternary: "#333333",
	accent: "#fb74fe",
	logoPrimary: "#fb74fe",
	logoSecondary: "#ffe866",
	textPrimary: "#ffffff",
	brightness: "dark",
};

export const DEFAULT_LIGHT_PALETTE: ThemePalette = {
	primary: "#e3e3e3",
	secondary: "#ffffff",
	tertiary: "#d2d2d2",
	quaternary: "#bcbcbc",
	accent: "#fb74fe",
	logoPrimary: "#fb74fe",
	logoSecondary: "#ffe866",
	textPrimary: "#111111",
	brightness: "light",
};

export interface ThemePreset {
	id: string;
	name: string;
	description: string;
	palette: ThemePalette;
}

export const THEME_PRESETS: ThemePreset[] = [
	{
		id: "default",
		name: "Default",
		description: "Classic dark charcoal surfaces with vibrant pink accents.",
		palette: { ...DEFAULT_DARK_PALETTE },
	},
	{
		id: "light",
		name: "Light",
		description: "Clean bright panels with crisp dark ink and pink highlights.",
		palette: {
			primary: "#e3e3e3",
			secondary: "#ffffff",
			tertiary: "#b7b7b7",
			quaternary: "#333333",
			accent: "#fb74fe",
			logoPrimary: "#fb74fe",
			logoSecondary: "#ffe866",
			textPrimary: "#000000",
			brightness: "light",
		},
	},
	{
		id: "eb8ndjiefb",
		name: "Amber",
		description: "Warm honeyed amber tones with soft golden highlights.",
		palette: {
			primary: "#9e6e37",
			secondary: "#be8746",
			tertiary: "#cf9959",
			quaternary: "#daa86e",
			accent: "#e4b174",
			logoPrimary: "#e4b174",
			logoSecondary: "#ffd8aa",
			textPrimary: "#ffffff",
			brightness: "dark",
		},
	},
	{
		id: "k4m9x2p7qw",
		name: "Greyscale",
		description: "Neutral monochrome slate panels with electric pink accents.",
		palette: {
			primary: "#929191",
			secondary: "#676767",
			tertiary: "#929191",
			quaternary: "#333333",
			accent: "#fb74fe",
			logoPrimary: "#c0c0c0",
			logoSecondary: "#ffffff",
			textPrimary: "#ffffff",
			brightness: "dark",
		},
	},
	{
		id: "r7v3n8c5tz",
		name: "Mocha Berry",
		description: "Soft espresso dark surfaces paired with pastel mauve.",
		palette: {
			primary: "#181825",
			secondary: "#1e1e2e",
			tertiary: "#313244",
			quaternary: "#45475a",
			accent: "#cba6f7",
			logoPrimary: "#f5c2e7",
			logoSecondary: "#cba6f7",
			textPrimary: "#cdd6f4",
			brightness: "dark",
		},
	},
	{
		id: "p2w6j9h4yb",
		name: "Solar Flare",
		description: "Warm charcoal surfaces lit by coral and golden amber.",
		palette: {
			primary: "#1d1518",
			secondary: "#281d22",
			tertiary: "#37272e",
			quaternary: "#49343d",
			accent: "#fb7185",
			logoPrimary: "#fb7185",
			logoSecondary: "#fbbf24",
			textPrimary: "#fff1f2",
			brightness: "dark",
		},
	},
	{
		id: "m5q8f3x2dk",
		name: "Midnight Violet",
		description: "Deep indigo surfaces with electric lavender accents.",
		palette: {
			primary: "#0f1021",
			secondary: "#171932",
			tertiary: "#212447",
			quaternary: "#2c305e",
			accent: "#a78bfa",
			logoPrimary: "#c084fc",
			logoSecondary: "#60a5fa",
			textPrimary: "#f5f3ff",
			brightness: "dark",
		},
	},
	{
		id: "n9t4b7v6lc",
		name: "Arctic Frost",
		description: "Crisp Nordic slate tones with glacial cyan highlights.",
		palette: {
			primary: "#242933",
			secondary: "#2e3440",
			tertiary: "#3b4252",
			quaternary: "#4c566a",
			accent: "#88c0d0",
			logoPrimary: "#88c0d0",
			logoSecondary: "#81a1c1",
			textPrimary: "#eceff4",
			brightness: "dark",
		},
	},
	{
		id: "c6h2z8r5gp",
		name: "Matcha Forest",
		description: "Calm mossy dark green with warm sage highlights.",
		palette: {
			primary: "#141d17",
			secondary: "#1c2820",
			tertiary: "#26362b",
			quaternary: "#33483a",
			accent: "#6ee7b7",
			logoPrimary: "#34d399",
			logoSecondary: "#bef264",
			textPrimary: "#ecfdf5",
			brightness: "dark",
		},
	},
	{
		id: "w3d7k5m9sf",
		name: "Cloud Sky",
		description: "Airy daylight panels with vibrant cobalt accents.",
		palette: {
			primary: "#e8eef5",
			secondary: "#f8fafc",
			tertiary: "#dbe4f0",
			quaternary: "#c4d3e6",
			accent: "#2563eb",
			logoPrimary: "#3b82f6",
			logoSecondary: "#06b6d4",
			textPrimary: "#0f172a",
			brightness: "light",
		},
	},
	{
		id: "y8p4s2n6vx",
		name: "Sakura Paper",
		description: "Blush paper surfaces with cherry blossom rose.",
		palette: {
			primary: "#f6e7ee",
			secondary: "#fff9fb",
			tertiary: "#ecd4e0",
			quaternary: "#dfb8cc",
			accent: "#e11d74",
			logoPrimary: "#ec4899",
			logoSecondary: "#fb923c",
			textPrimary: "#2b1220",
			brightness: "light",
		},
	},
	{
		id: "v5j9t3q8wm",
		name: "Hacker",
		description: "Obsidian terminal surfaces wired with phosphor matrix green.",
		palette: {
			primary: "#050a06",
			secondary: "#0a140d",
			tertiary: "#112116",
			quaternary: "#193120",
			accent: "#00c853",
			logoPrimary: "#00ff66",
			logoSecondary: "#00e5a0",
			textPrimary: "#d8ffe4",
			brightness: "dark",
		},
	},
	{
		id: "x7m4p9c2vn",
		name: "Cozy Pine",
		description: "Deep evergreen pine surfaces warmed with holly crimson and holiday gold.",
		palette: {
			primary: "#0d1914",
			secondary: "#14251e",
			tertiary: "#1c3329",
			quaternary: "#264538",
			accent: "#e63946",
			logoPrimary: "#ef4444",
			logoSecondary: "#fbbf24",
			textPrimary: "#f4fbf6",
			brightness: "dark",
		},
	},
	{
		id: "f4s8k2w6cr",
		name: "Frosted Snow",
		description: "Crisp winter snow surfaces accented with holly crimson and evergreen pine.",
		palette: {
			primary: "#edf4f7",
			secondary: "#ffffff",
			tertiary: "#dce8ee",
			quaternary: "#c5d9e2",
			accent: "#d62839",
			logoPrimary: "#d62839",
			logoSecondary: "#15803d",
			textPrimary: "#122620",
			brightness: "light",
		},
	},
];

// Older builds fetched /themes//<name>.css and saved the 404 body into Filer as the theme.
const isBrokenTheme = (css: string) => !css.includes("{");

const normalizeThemePath = (id: string) => `${ThemePath.replace(/\/+$/, "")}/${id}`;

/** Normalize any 3/4/6/8-digit hex string to `#rrggbb` (drops alpha). */
export function normalizeHex(input: string, fallback = "#1a1a1a"): string {
	const raw = input.trim();
	const m3 = /^#([0-9a-f]{3})([0-9a-f])?$/i.exec(raw);
	if (m3) {
		const [r, g, b] = m3[1].split("");
		return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
	}
	const m6 = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(raw);
	if (m6) return `#${m6[1]}`.toLowerCase();
	const mRgb = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/i.exec(raw);
	if (mRgb) {
		const clamp = (n: number) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, "0");
		return `#${clamp(Number(mRgb[1]))}${clamp(Number(mRgb[2]))}${clamp(Number(mRgb[3]))}`;
	}
	return fallback;
}

export function hexToRgb(hex: string): [number, number, number] {
	const clean = normalizeHex(hex);
	return [Number.parseInt(clean.slice(1, 3), 16), Number.parseInt(clean.slice(3, 5), 16), Number.parseInt(clean.slice(5, 7), 16)];
}

export function rgbToHex(r: number, g: number, b: number): string {
	const c = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
	return `#${c(r)}${c(g)}${c(b)}`;
}

export function relativeLuminance(hex: string): number {
	const [r, g, b] = hexToRgb(hex).map(v => {
		const s = v / 255;
		return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(fgHex: string, bgHex: string): number {
	const l1 = relativeLuminance(fgHex);
	const l2 = relativeLuminance(bgHex);
	const hi = Math.max(l1, l2);
	const lo = Math.min(l1, l2);
	return (hi + 0.05) / (lo + 0.05);
}

export function computeAutoBrightness(primaryHex: string): ThemeBrightness {
	return relativeLuminance(primaryHex) > 0.35 ? "light" : "dark";
}

function mixHex(a: string, b: string, ratio: number): string {
	const [r1, g1, b1] = hexToRgb(a);
	const [r2, g2, b2] = hexToRgb(b);
	return rgbToHex(r1 + (r2 - r1) * ratio, g1 + (g2 - g1) * ratio, b1 + (b2 - b1) * ratio);
}

/** Computes harmonious stepped surfaces (`secondary`, `tertiary`, `quaternary`) + text from one base background color. */
export function deriveSurfacesFromPrimary(primaryHex: string): Pick<ThemePalette, "primary" | "secondary" | "tertiary" | "quaternary" | "textPrimary" | "brightness"> {
	const primary = normalizeHex(primaryHex);
	const brightness = computeAutoBrightness(primary);
	if (brightness === "dark") {
		return {
			primary,
			secondary: mixHex(primary, "#ffffff", 0.055),
			tertiary: mixHex(primary, "#ffffff", 0.115),
			quaternary: mixHex(primary, "#ffffff", 0.18),
			textPrimary: "#ffffff",
			brightness,
		};
	}
	return {
		primary,
		secondary: mixHex(primary, "#ffffff", 0.65),
		tertiary: mixHex(primary, "#000000", 0.08),
		quaternary: mixHex(primary, "#000000", 0.17),
		textPrimary: "#111111",
		brightness,
	};
}

function hslToHex(h: number, s: number, l: number): string {
	const hue = ((h % 360) + 360) % 360;
	const sat = Math.max(0, Math.min(100, s)) / 100;
	const lig = Math.max(0, Math.min(100, l)) / 100;
	const c = (1 - Math.abs(2 * lig - 1)) * sat;
	const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
	const m = lig - c / 2;
	let r = 0;
	let g = 0;
	let b = 0;
	if (hue < 60) [r, g, b] = [c, x, 0];
	else if (hue < 120) [r, g, b] = [x, c, 0];
	else if (hue < 180) [r, g, b] = [0, c, x];
	else if (hue < 240) [r, g, b] = [0, x, c];
	else if (hue < 300) [r, g, b] = [x, 0, c];
	else [r, g, b] = [c, 0, x];
	return rgbToHex((r + m) * 255, (g + m) * 255, (b + m) * 255);
}

/** Generates a pleasing random dark or light palette with cohesive hue relationships. */
export function generateRandomPalette(brightness?: ThemeBrightness): ThemePalette {
	const mode: ThemeBrightness = brightness ?? (Math.random() < 0.75 ? "dark" : "light");
	const baseHue = Math.floor(Math.random() * 360);
	const accentHue = (baseHue + (Math.random() < 0.5 ? 25 : 145) + Math.floor(Math.random() * 40)) % 360;
	const secondaryLogoHue = (accentHue + 45) % 360;

	if (mode === "dark") {
		const primary = hslToHex(baseHue, 20 + Math.random() * 20, 8 + Math.random() * 6);
		const surfaces = deriveSurfacesFromPrimary(primary);
		const accent = hslToHex(accentHue, 72 + Math.random() * 18, 62 + Math.random() * 10);
		return {
			...surfaces,
			brightness: "dark",
			accent,
			logoPrimary: accent,
			logoSecondary: hslToHex(secondaryLogoHue, 78, 70),
		};
	}
	const primary = hslToHex(baseHue, 18 + Math.random() * 16, 90 + Math.random() * 4);
	const surfaces = deriveSurfacesFromPrimary(primary);
	const accent = hslToHex(accentHue, 68 + Math.random() * 18, 46 + Math.random() * 8);
	return {
		...surfaces,
		brightness: "light",
		accent,
		logoPrimary: accent,
		logoSecondary: hslToHex(secondaryLogoHue, 78, 56),
	};
}

/** Extracts palette values from a `:root { ... }` theme CSS file. */
export function parseThemeCss(css: string, fallbackBrightness: ThemeBrightness = "dark"): ThemePalette {
	const readVar = (name: string): string | null => {
		const re = new RegExp(`--${name}\\s*:\\s*([^;\\n}]+)`, "i");
		const m = re.exec(css);
		return m ? m[1].trim() : null;
	};
	const base = fallbackBrightness === "light" ? DEFAULT_LIGHT_PALETTE : DEFAULT_DARK_PALETTE;
	const primary = normalizeHex(readVar("primary") ?? base.primary, base.primary);
	const brightness: ThemeBrightness = fallbackBrightness || computeAutoBrightness(primary);
	const accent = normalizeHex(readVar("accent") ?? base.accent, base.accent);
	return {
		primary,
		secondary: normalizeHex(readVar("secondary") ?? base.secondary, base.secondary),
		tertiary: normalizeHex(readVar("tertiary") ?? base.tertiary, base.tertiary),
		quaternary: normalizeHex(readVar("quaternary") ?? base.quaternary, base.quaternary),
		accent,
		logoPrimary: normalizeHex(readVar("logo-primary") ?? accent, accent),
		logoSecondary: normalizeHex(readVar("logo-secondary") ?? base.logoSecondary, base.logoSecondary),
		textPrimary: normalizeHex(readVar("text-primary") ?? base.textPrimary, base.textPrimary),
		brightness,
	};
}

/** Builds a full `:root` stylesheet (all 17 variables + optional extra CSS) from a palette. */
export function buildThemeCss(palette: ThemePalette, extraCss?: string): string {
	const primary = normalizeHex(palette.primary, DEFAULT_DARK_PALETTE.primary);
	const secondary = normalizeHex(palette.secondary, DEFAULT_DARK_PALETTE.secondary);
	const tertiary = normalizeHex(palette.tertiary, DEFAULT_DARK_PALETTE.tertiary);
	const quaternary = normalizeHex(palette.quaternary, DEFAULT_DARK_PALETTE.quaternary);
	const accent = normalizeHex(palette.accent, DEFAULT_DARK_PALETTE.accent);
	const logoPrimary = normalizeHex(palette.logoPrimary, accent);
	const logoSecondary = normalizeHex(palette.logoSecondary, DEFAULT_DARK_PALETTE.logoSecondary);
	const textBase = normalizeHex(palette.textPrimary, palette.brightness === "light" ? "#111111" : "#ffffff");
	const ringBase = palette.brightness === "light" ? "#000000" : "#ffffff";
	const ringPrimary = palette.brightness === "light" ? `${ringBase}28` : `${ringBase}18`;
	const ringSecondary = palette.brightness === "light" ? `${ringBase}1c` : `${ringBase}10`;

	const lines = [
		":root {",
		`\t--primary: ${primary};`,
		`\t--secondary: ${secondary};`,
		`\t--tertiary: ${tertiary};`,
		`\t--quaternary: ${quaternary};`,
		`\t--logo-primary: ${logoPrimary};`,
		`\t--logo-secondary: ${logoSecondary};`,
		`\t--accent: ${accent};`,
		`\t--accent-opaque: ${accent}a5;`,
		`\t--text-primary: ${textBase}db;`,
		`\t--text-secondary: ${textBase}a5;`,
		`\t--text-tertiary: ${textBase}80;`,
		`\t--text-quaternary: ${textBase}4d;`,
		`\t--shadow-primary: 0 0 2px 0px #00000040;`,
		`\t--shadow-accent: 0 0 2px 0px ${accent};`,
		`\t--inset-shadow-primary: 0 0 0 2px ${ringPrimary};`,
		`\t--inset-shadow-secondary: 0 0 0 2px ${ringSecondary};`,
		`\t--inset-shadow-accent: 0 0 0 2px ${accent};`,
		"}",
	];
	const trimmedExtra = extraCss?.trim();
	if (trimmedExtra) {
		lines.push("", trimmedExtra);
	}
	return lines.join("\n");
}

const THEME_FADE_MS = 320;
let themeFadeTimer = 0;

/**
 * Briefly enables smooth color transitions on the app root while theme variables swap,
 * then removes the attribute once the fade settles so idle hover/UI interactions stay crisp.
 */
function beginThemeFade() {
	if (typeof window === "undefined" || reducedMotion()) return;
	const el = getCloakShadowRoot()?.getElementById("root") ?? document.documentElement;
	if (!el) return;
	el.setAttribute("data-theme-transitioning", "true");
	window.clearTimeout(themeFadeTimer);
	themeFadeTimer = window.setTimeout(() => {
		themeFadeTimer = 0;
		el.removeAttribute("data-theme-transitioning");
	}, THEME_FADE_MS + 60);
}

function applyStyleText(css: string, animate = false) {
	// On decoy hosts the theme goes straight into the shadow root, where :root never matches
	// and a <head> copy would also restyle the decoy page. main.tsx may have put last time's there already.
	const shadow = getCloakShadowRoot();
	if (styleElement && !styleElement.isConnected) styleElement = null;
	styleElement ??= (shadow ?? document).getElementById(BOOT_THEME_ID) as HTMLStyleElement | null;
	if (!styleElement) {
		styleElement = document.createElement("style");
		styleElement.id = BOOT_THEME_ID;
		(shadow ?? document.head).appendChild(styleElement);
	}
	const next = shadow ? css.replace(/:root\b/g, ":host") : css;
	if (styleElement.textContent === next) return;
	if (animate) beginThemeFade();
	styleElement.textContent = next;
	if (!shadow) document.getElementById(SSR_BOOT_STYLE_ID)?.remove();
}

/**
 * Temporarily applies a draft theme CSS to the live UI (without persisting it).
 * Pass `null` to restore the active saved theme.
 */
export function previewThemeCss(css: string | null, brightness?: ThemeBrightness, opts?: { animate?: boolean }): void {
	const { setSettings } = useSettingsStore.getState();
	const animate = opts?.animate === true;
	if (css === null) {
		if (appliedThemeCss) applyStyleText(appliedThemeCss, animate);
		setSettings("brightness", appliedThemeBrightness);
		return;
	}
	applyStyleText(css, animate);
	if (brightness) setSettings("brightness", brightness);
}

/** Generates a safe directory slug from a human-readable theme name. */
export function slugifyThemeId(name: string): string {
	const slug = name
		.toLowerCase()
		.trim()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40);
	return slug || `theme-${Date.now().toString(36)}`;
}

export const isBundledTheme = (id: string): boolean => (BUNDLED_THEMES as readonly string[]).includes(resolveBundledThemeId(id).toLowerCase());

/** Lists all installed themes (built-in first, then custom alphabetically) with parsed palettes. */
export async function listThemes(): Promise<ThemeRecord[]> {
	if (!window.fr?.fs) return [];
	let dirs: string[] = [];
	try {
		dirs = await window.fr.fs.promises.readdir(ThemePath);
	} catch {
		dirs = [];
	}

	const records: ThemeRecord[] = [];
	for (const dirName of dirs) {
		const dir = normalizeThemePath(dirName);
		try {
			const metaRaw = await window.fr.fs.promises.readFile(`${dir}/index.json`, "utf8");
			const meta = JSON.parse(metaRaw) as Partial<ThemeMeta>;
			let css = "";
			try {
				css = await window.fr.fs.promises.readFile(`${dir}/index.css`, "utf8");
			} catch {
				css = "";
			}
			const brightness: ThemeBrightness = meta.brightness === "light" ? "light" : "dark";
			const parsedPalette = css && !isBrokenTheme(css) ? parseThemeCss(css, brightness) : brightness === "light" ? DEFAULT_LIGHT_PALETTE : DEFAULT_DARK_PALETTE;
			const palette: ThemePalette = {
				...parsedPalette,
				...(meta.palette ?? {}),
				brightness,
			};
			const bundled = isBundledTheme(dirName) && meta.custom !== true;
			records.push({
				id: dirName,
				name: typeof meta.name === "string" && meta.name.trim() ? meta.name.trim() : dirName,
				description: typeof meta.description === "string" ? meta.description : "",
				author: typeof meta.author === "string" && meta.author.trim() ? meta.author.trim() : bundled ? "Built-in" : "You",
				version: typeof meta.version === "string" && meta.version.trim() ? meta.version.trim() : "1.0.0",
				license: typeof meta.license === "string" ? meta.license : "",
				color: typeof meta.color === "string" ? meta.color : palette.accent,
				brightness,
				custom: meta.custom ?? !bundled,
				extraCss: typeof meta.extraCss === "string" ? meta.extraCss : undefined,
				storeId: typeof meta.storeId === "string" ? meta.storeId : undefined,
				storeSlug: typeof meta.storeSlug === "string" ? meta.storeSlug : undefined,
				bundled,
				css,
				palette,
			});
		} catch {
			// Skip incomplete or non-theme entries.
		}
	}

	const bundledOrder = new Map<string, number>(BUNDLED_THEMES.map((t, i) => [t, i]));
	records.sort((a, b) => {
		const ai = a.bundled ? bundledOrder.get(resolveBundledThemeId(a.id).toLowerCase()) : undefined;
		const bi = b.bundled ? bundledOrder.get(resolveBundledThemeId(b.id).toLowerCase()) : undefined;
		if (ai !== undefined && bi !== undefined) return ai - bi;
		if (ai !== undefined) return -1;
		if (bi !== undefined) return 1;
		return a.name.localeCompare(b.name);
	});
	return records;
}

export interface SaveThemeInput {
	/** Existing custom theme directory id when editing in place. */
	id?: string;
	name: string;
	description: string;
	author: string;
	palette: ThemePalette;
	extraCss?: string;
	version?: string;
	storeId?: string;
	storeSlug?: string;
}

/** Creates or updates a custom theme in `/themes/<id>/` and returns the saved record. */
export async function saveCustomTheme(input: SaveThemeInput): Promise<ThemeRecord> {
	if (!window.fr?.fs) throw new Error("Filesystem not ready");
	if (!(await dirExists(ThemePath))) await window.fr.fs.promises.mkdir(ThemePath);

	let id = input.id && !isBundledTheme(input.id) ? input.id : "";
	if (!id) {
		let candidate = createId().slice(0, 10);
		while (isBundledTheme(candidate) || (await dirExists(normalizeThemePath(candidate)))) {
			candidate = createId().slice(0, 10);
		}
		id = candidate;
	}

	const dir = normalizeThemePath(id);
	if (!(await dirExists(dir))) await window.fr.fs.promises.mkdir(dir);

	const cleanPalette: ThemePalette = {
		primary: normalizeHex(input.palette.primary, DEFAULT_DARK_PALETTE.primary),
		secondary: normalizeHex(input.palette.secondary, DEFAULT_DARK_PALETTE.secondary),
		tertiary: normalizeHex(input.palette.tertiary, DEFAULT_DARK_PALETTE.tertiary),
		quaternary: normalizeHex(input.palette.quaternary, DEFAULT_DARK_PALETTE.quaternary),
		accent: normalizeHex(input.palette.accent, DEFAULT_DARK_PALETTE.accent),
		logoPrimary: normalizeHex(input.palette.logoPrimary, input.palette.accent),
		logoSecondary: normalizeHex(input.palette.logoSecondary, DEFAULT_DARK_PALETTE.logoSecondary),
		textPrimary: normalizeHex(input.palette.textPrimary, input.palette.brightness === "light" ? "#111111" : "#ffffff"),
		brightness: input.palette.brightness === "light" ? "light" : "dark",
	};

	const extraCss = input.extraCss?.trim() || undefined;
	const css = buildThemeCss(cleanPalette, extraCss);
	const meta: ThemeMeta = {
		name: input.name.trim() || "Untitled Theme",
		description: input.description.trim() || "Custom user theme.",
		author: input.author.trim() || "You",
		version: input.version?.trim() || "1.0.0",
		license: "",
		color: cleanPalette.accent,
		brightness: cleanPalette.brightness,
		custom: true,
		palette: cleanPalette,
		...(extraCss ? { extraCss } : {}),
		...(input.storeId ? { storeId: input.storeId } : {}),
		...(input.storeSlug ? { storeSlug: input.storeSlug } : {}),
	};

	await window.fr.fs.promises.writeFile(`${dir}/index.css`, css, "utf8");
	await window.fr.fs.promises.writeFile(`${dir}/index.json`, JSON.stringify(meta, null, 2), "utf8");
	// Invalidate cached active ID if the user edited the currently active theme in place.
	if (appliedThemeId && appliedThemeId.toLowerCase() === id.toLowerCase()) {
		appliedThemeId = null;
	}

	return {
		...meta,
		id,
		bundled: false,
		css,
		palette: cleanPalette,
	};
}

/** Installs (or updates in place) a theme from the Web Store and activates it immediately. */
export async function installStoreTheme(input: {
	storeId: string;
	storeSlug: string;
	name: string;
	description: string;
	author: string;
	version: string;
	palette: ThemePalette;
	extraCss?: string;
}): Promise<ThemeRecord> {
	const existing = (await listThemes()).find(t => !t.bundled && t.storeId === input.storeId);
	const saved = await saveCustomTheme({
		id: existing?.id,
		name: input.name,
		description: input.description,
		author: input.author,
		version: input.version,
		palette: input.palette,
		extraCss: input.extraCss,
		storeId: input.storeId,
		storeSlug: input.storeSlug,
	});
	await loadTheme(saved.id);
	return saved;
}

export interface DeleteThemeResult {
	deleted: boolean;
	reason?: string;
	fallbackId?: string;
}

/**
 * Deletes any installed theme (including built-in themes), refusing when it is the last remaining theme
 * so the app always has at least one theme available. Switches to another installed theme if active.
 */
export async function deleteTheme(id: string): Promise<DeleteThemeResult> {
	if (!window.fr?.fs) return { deleted: false, reason: "Filesystem not ready." };
	const all = await listThemes();
	const target = all.find(t => t.id.toLowerCase() === id.toLowerCase());
	if (!target) return { deleted: false, reason: "Theme not found." };

	const remaining = all.filter(t => t.id.toLowerCase() !== target.id.toLowerCase());
	if (remaining.length < 1) {
		return {
			deleted: false,
			reason: "You need at least one theme installed. Create or add another theme before deleting the last one.",
		};
	}

	const dir = normalizeThemePath(target.id);
	try {
		const entries = await window.fr.fs.promises.readdir(dir);
		for (const entry of entries) {
			await window.fr.fs.promises.unlink(`${dir}/${entry}`).catch(() => undefined);
		}
		await window.fr.fs.promises.rmdir(dir);
	} catch (error) {
		console.warn(`Failed to remove theme directory ${target.id}:`, error);
		return { deleted: false, reason: "Could not delete theme files." };
	}

	if (isBundledTheme(target.id)) {
		await markBundledThemeRemoved(target.id);
	}

	const currentActive = String(useSettingsStore.getState().settings.theme ?? "").toLowerCase();
	if (currentActive === target.id.toLowerCase()) {
		const fallback = remaining[0];
		await loadTheme(fallback.id);
		return { deleted: true, fallbackId: fallback.id };
	}

	return { deleted: true };
}

/** @deprecated Use `deleteTheme` instead. */
export async function deleteCustomTheme(id: string): Promise<void> {
	await deleteTheme(id);
}

export function exportThemeJson(theme: ThemeRecord): string {
	return JSON.stringify(
		{
			name: theme.name,
			description: theme.description,
			author: theme.author,
			version: theme.version,
			brightness: theme.brightness,
			palette: theme.palette,
			...(theme.extraCss ? { extraCss: theme.extraCss } : {}),
		},
		null,
		2,
	);
}

/** Parses either an exported theme JSON or a raw `:root { ... }` CSS stylesheet into a `SaveThemeInput`. */
export function parseImportedTheme(raw: string, fallbackName = "Imported Theme"): SaveThemeInput {
	const trimmed = raw.trim();
	if (!trimmed) throw new Error("Empty theme content");

	if (trimmed.startsWith("{")) {
		const parsed = JSON.parse(trimmed) as Partial<ThemeMeta> & { css?: string };
		const brightness: ThemeBrightness = parsed.brightness === "light" ? "light" : "dark";
		const base = brightness === "light" ? DEFAULT_LIGHT_PALETTE : DEFAULT_DARK_PALETTE;
		const fromCss = typeof parsed.css === "string" && parsed.css.includes("{") ? parseThemeCss(parsed.css, brightness) : base;
		const palette: ThemePalette = {
			...fromCss,
			...(parsed.palette ?? {}),
			brightness,
		};
		return {
			name: typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim() : fallbackName,
			description: typeof parsed.description === "string" ? parsed.description : "Imported theme.",
			author: typeof parsed.author === "string" && parsed.author.trim() ? parsed.author.trim() : "Community",
			version: typeof parsed.version === "string" && parsed.version.trim() ? parsed.version.trim() : "1.0.0",
			palette,
			extraCss: typeof parsed.extraCss === "string" ? parsed.extraCss : undefined,
		};
	}

	if (!trimmed.includes("{")) throw new Error("Expected theme JSON or CSS");
	const inferred = parseThemeCss(trimmed, "dark");
	const brightness = computeAutoBrightness(inferred.primary);
	const palette = parseThemeCss(trimmed, brightness);
	// Preserve any rules outside the first :root block as extraCss.
	const extraCss = trimmed.replace(/:root\s*\{[^}]*\}/i, "").trim() || undefined;
	return {
		name: fallbackName,
		description: "Imported from CSS.",
		author: "Community",
		palette,
		extraCss,
	};
}

type ThemeReloadDetail = string | { id: string; force?: boolean; persist?: boolean };

let reloadListener: ((ev: Event) => void) | null = null;

if (import.meta.hot) {
	import.meta.hot.dispose(data => {
		(data as ThemeHmrState).appliedThemeId = appliedThemeId;
		(data as ThemeHmrState).appliedThemeCss = appliedThemeCss;
		(data as ThemeHmrState).appliedThemeBrightness = appliedThemeBrightness;
		if (reloadListener && typeof window !== "undefined") {
			window.removeEventListener("theme-reload", reloadListener);
			reloadListener = null;
		}
	});
}

export const initTheme = async (nameOverride?: string) => {
	if (!window.fr?.fs) return;
	if (!reloadListener && typeof window !== "undefined") {
		reloadListener = ev => {
			const detail = (ev as CustomEvent<ThemeReloadDetail>).detail;
			if (typeof detail === "string" && detail) {
				void loadTheme(detail, { force: true, persist: false });
			} else if (detail && typeof detail === "object" && typeof detail.id === "string" && detail.id) {
				void loadTheme(detail.id, { force: detail.force ?? true, persist: detail.persist ?? false, animate: false });
			}
		};
		window.addEventListener("theme-reload", reloadListener);
	}

	let name = nameOverride;
	if (!name) {
		const settings = await readSettingsFile();
		if (typeof settings?.theme === "string" && settings.theme) {
			name = settings.theme;
		} else {
			const fallback = useSettingsStore.getState().settings.theme;
			name = typeof fallback === "string" && fallback ? fallback : (readBootTheme()?.name ?? "default");
		}
	}

	name ??= "default";
	await loadTheme(name, { animate: false, persist: false });
};

export interface LoadThemeOptions {
	animate?: boolean;
	/** Whether to write the chosen theme back to settings.json (default true; false for boot/HMR/fallback). */
	persist?: boolean;
	/** Force re-reading from disk even if this theme id is already applied (used after edits/updates). */
	force?: boolean;
}

export const loadTheme = async (rawName: string, opts?: LoadThemeOptions) => {
	// Keep loading the exact folder on disk if present (e.g. a legacy built-in folder before the user accepts
	// the FS update); otherwise resolve legacy built-in slugs to their new IDs.
	let name = rawName;
	if (!(await dirExists(normalizeThemePath(rawName)))) {
		name = resolveBundledThemeId(rawName);
	}
	const { setSettings } = useSettingsStore.getState();

	// Short-circuit redundant boot/HMR calls when this exact theme is already active and mounted in the DOM.
	const shadow = getCloakShadowRoot();
	const liveEl = (shadow ?? document).getElementById(BOOT_THEME_ID) as HTMLStyleElement | null;
	if (!opts?.force && appliedThemeId && appliedThemeId.toLowerCase() === name.toLowerCase() && appliedThemeCss && liveEl?.isConnected && liveEl.textContent) {
		if (useSettingsStore.getState().settings.theme !== appliedThemeId) setSettings("theme", appliedThemeId);
		if (useSettingsStore.getState().settings.brightness !== appliedThemeBrightness) setSettings("brightness", appliedThemeBrightness);
		if (opts?.persist !== false) {
			await patchSettingsFile({ theme: appliedThemeId }).catch(error => {
				console.warn("Failed to persist selected theme:", error);
			});
		}
		return;
	}

	try {
		let themeBuffer: string;
		let brightness: ThemeBrightness = "dark";
		let usedFallback = false;
		const dir = normalizeThemePath(name);

		try {
			const readInstalled = async () => {
				const css = await window.fr.fs.promises.readFile(`${dir}/index.css`, "utf8");
				const config = await window.fr.fs.promises.readFile(`${dir}/index.json`, "utf8");
				return { css, brightness: (JSON.parse(config).brightness === "light" ? "light" : "dark") as ThemeBrightness };
			};
			let loaded: { css: string; brightness: ThemeBrightness };
			try {
				loaded = await readInstalled();
			} catch (err) {
				// Auto-install missing files of newly shipped built-in themes (e.g. synced from another device).
				if (!isBundledTheme(name) || !(await ensureBuiltinTheme(name))) throw err;
				loaded = await readInstalled();
			}
			themeBuffer = loaded.css;
			brightness = loaded.brightness;
			if (isBrokenTheme(themeBuffer)) {
				const cssFile = getBuiltinThemeCssFile(name);
				if (!cssFile) throw new Error(`Theme ${name} is not valid CSS`);
				const response = await fetch(`${StaticThemePath}/${cssFile}`, { cache: "no-store" });
				if (!response.ok) throw new Error(`Theme repair returned HTTP ${response.status}`);
				const repaired = await response.text();
				if (isBrokenTheme(repaired) || /^\s*(?:<!doctype|<html\b)/i.test(repaired)) throw new Error(`Theme ${name} repair returned invalid CSS`);
				themeBuffer = repaired;
				await window.fr.fs.promises.writeFile(`${dir}/index.css`, themeBuffer);
			}
		} catch {
			// If the requested theme was deleted or transiently unreadable, display an installed fallback
			// WITHOUT overwriting settings.json with the fallback ID.
			usedFallback = true;
			const installed = await listThemes();
			const alternate = installed.find(t => t.id.toLowerCase() !== name.toLowerCase());
			if (alternate) {
				await loadTheme(alternate.id, { ...opts, persist: false });
				return;
			}
			const fallbackName = name === "light" ? "light" : "default";
			const response = await fetch(`${StaticThemePath}/${fallbackName}.css`);
			if (!response.ok) throw new Error(`Theme fallback returned HTTP ${response.status}`);
			themeBuffer = await response.text();
			brightness = fallbackName === "light" ? "light" : "dark";
		}

		const shouldFade = opts?.animate !== false && appliedThemeCss !== "" && appliedThemeCss !== themeBuffer;
		appliedThemeId = usedFallback ? appliedThemeId : name;
		appliedThemeCss = themeBuffer;
		appliedThemeBrightness = brightness;
		applyStyleText(themeBuffer, shouldFade);
		if (!usedFallback) {
			setSettings("theme", name);
			writeBootTheme({ name, brightness, css: themeBuffer });
		}
		setSettings("brightness", brightness);

		if (opts?.persist !== false && !usedFallback) {
			try {
				await patchSettingsFile({ theme: name });
			} catch (error) {
				console.warn("Failed to persist selected theme:", error);
			}
		}

		console.log(`Theme ${name} loaded successfully.`);
	} catch (error) {
		console.error(`Failed to load theme ${name}:`, error);
	}
};

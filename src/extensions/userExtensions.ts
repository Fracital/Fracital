import type { RequestRule } from "@sysce/stomp";
import { create } from "zustand";
import type { ExtensionRunAt } from "../libs/storeApi";
import { dirExists } from "../types";

export const USER_EXTENSIONS_DIR = "/extensions";

export interface UserExtensionRecord {
	/** Filename stem under `/extensions/<id>.json`. */
	id: string;
	name: string;
	description: string;
	author: string;
	version: string;
	enabled: boolean;
	/** Hostnames where this extension is paused (with subdomains). */
	allow: string[];
	/** Site/URL match patterns (e.g. `*`, `youtube.com`, `*.reddit.com`, `https://site.com/path*`). */
	matches: string[];
	css?: string;
	js?: string;
	blockRules?: string[];
	runAt: ExtensionRunAt;
	accentColor: string;
	/** Set when installed from or published to the Web Store. */
	storeId?: string;
	storeSlug?: string;
	createdAt: string;
	updatedAt: string;
}

export interface SaveUserExtensionInput {
	/** Existing id when editing in place. */
	id?: string;
	name: string;
	description: string;
	author: string;
	version?: string;
	enabled?: boolean;
	allow?: string[];
	matches: string[];
	css?: string;
	js?: string;
	blockRules?: string[];
	runAt?: ExtensionRunAt;
	accentColor?: string;
	storeId?: string;
	storeSlug?: string;
}

interface UserExtensionsState {
	extensions: UserExtensionRecord[];
	loaded: boolean;
}

export const useUserExtensionsStore = create<UserExtensionsState>()(() => ({
	extensions: [],
	loaded: false,
}));

const HEX6 = /^#[0-9a-f]{6}$/i;
const cleanAccent = (hex?: string) => (hex && HEX6.test(hex.trim()) ? hex.trim().toLowerCase() : "#fb74fe");

const slugifyExtensionId = (name: string): string => {
	const base = name
		.toLowerCase()
		.trim()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40);
	return base || `ext-${Date.now().toString(36)}`;
};

const normalizePatterns = (list: readonly string[] | undefined, max: number, minLen = 1): string[] => {
	if (!Array.isArray(list)) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of list) {
		const clean = String(raw).trim().slice(0, 160);
		if (clean.length < minLen || /\s/.test(clean)) continue;
		const key = clean.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(clean);
		if (out.length >= max) break;
	}
	return out;
};

const globCache = new Map<string, RegExp>();
const compileGlob = (pattern: string, anchored: boolean): RegExp => {
	const cacheKey = `${anchored ? "A:" : "S:"}${pattern}`;
	const cached = globCache.get(cacheKey);
	if (cached) return cached;
	if (globCache.size > 500) globCache.clear();
	const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
	const re = new RegExp(anchored ? `^${escaped}$` : escaped, "i");
	globCache.set(cacheKey, re);
	return re;
};

/** Checks whether a proxied page URL matches a user extension's site pattern. */
export function matchesSitePattern(pageUrl: string, rawPattern: string): boolean {
	const pattern = rawPattern.trim().toLowerCase();
	if (!pattern) return false;
	let parsed: URL;
	try {
		parsed = new URL(pageUrl);
	} catch {
		return false;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
	if (pattern === "*" || pattern === "<all_urls>" || pattern === "*://*/*") return true;

	// Full URL / path pattern (contains scheme or path slash)
	if (pattern.includes("://") || pattern.includes("/")) {
		const normalized = pattern.includes("://") ? pattern : `*://${pattern}`;
		return compileGlob(normalized, true).test(parsed.href);
	}

	const host = parsed.hostname.toLowerCase();
	if (pattern.startsWith("*.")) {
		const suffix = pattern.slice(2);
		return host === suffix || host.endsWith(`.${suffix}`);
	}
	if (pattern.includes("*")) {
		return compileGlob(pattern, true).test(host);
	}
	return host === pattern || host === `www.${pattern}`;
}

export function matchesAnySite(pageUrl: string, patterns: readonly string[]): boolean {
	if (!patterns.length) return false;
	return patterns.some(p => matchesSitePattern(pageUrl, p));
}

/** Checks whether a subresource/request URL matches a user extension's block rule. */
export function matchesBlockRule(url: string, rawRule: string): boolean {
	const rule = rawRule.trim();
	if (rule.length < 3) return false;
	if (rule.includes("*")) {
		const anchored = /^(https?|\*):\/\//i.test(rule);
		return compileGlob(rule, anchored).test(url);
	}
	return url.toLowerCase().includes(rule.toLowerCase());
}

/** Converts a user block rule into a STomp `RequestRule` URL pattern. */
export function toStompBlockPattern(rawRule: string): string {
	const rule = rawRule.trim();
	if (/^(https?|\*):\/\//i.test(rule)) return rule;
	if (rule.includes("*")) return rule.startsWith("*") ? rule : `*${rule}`;
	return `*${rule}*`;
}

/** Builds STomp service-worker `RequestRule` entries for all currently enabled user extensions. */
export function getStompUserBlockRules(): RequestRule[] {
	const { extensions } = useUserExtensionsStore.getState();
	const out: RequestRule[] = [];
	const seen = new Set<string>();
	for (const ext of extensions) {
		if (!ext.enabled || !ext.blockRules?.length) continue;
		for (const raw of ext.blockRules) {
			const url = toStompBlockPattern(raw);
			const key = url.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			out.push({ match: { url }, action: "block" });
		}
	}
	return out;
}

const filePathFor = (id: string) => `${USER_EXTENSIONS_DIR}/${id}.json`;

const sortExtensions = (list: UserExtensionRecord[]) => [...list].sort((a, b) => a.name.localeCompare(b.name));

/** Reads all user extensions from Filer FS and updates the reactive store. */
export async function listUserExtensions(): Promise<UserExtensionRecord[]> {
	if (!window.fr?.fs) return useUserExtensionsStore.getState().extensions;
	if (!(await dirExists(USER_EXTENSIONS_DIR))) {
		useUserExtensionsStore.setState({ extensions: [], loaded: true });
		return [];
	}

	const entries = await window.fr.fs.promises.readdir(USER_EXTENSIONS_DIR).catch(() => [] as string[]);
	const loaded: UserExtensionRecord[] = [];
	for (const entry of entries) {
		if (!entry.endsWith(".json")) continue;
		try {
			const raw = await window.fr.fs.promises.readFile(`${USER_EXTENSIONS_DIR}/${entry}`, "utf8");
			const parsed = JSON.parse(raw) as Partial<UserExtensionRecord>;
			const id = typeof parsed.id === "string" && parsed.id.trim() ? parsed.id.trim() : entry.slice(0, -5);
			const matches = normalizePatterns(parsed.matches, 20, 1);
			loaded.push({
				id,
				name: typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim() : id,
				description: typeof parsed.description === "string" ? parsed.description : "",
				author: typeof parsed.author === "string" && parsed.author.trim() ? parsed.author.trim() : "You",
				version: typeof parsed.version === "string" && parsed.version.trim() ? parsed.version.trim() : "1.0.0",
				enabled: parsed.enabled !== false,
				allow: Array.isArray(parsed.allow) ? parsed.allow.filter((s): s is string => typeof s === "string") : [],
				matches: matches.length ? matches : ["*"],
				css: typeof parsed.css === "string" && parsed.css.trim() ? parsed.css : undefined,
				js: typeof parsed.js === "string" && parsed.js.trim() ? parsed.js : undefined,
				blockRules: normalizePatterns(parsed.blockRules, 50, 3),
				runAt: parsed.runAt === "document-start" ? "document-start" : "document-end",
				accentColor: cleanAccent(parsed.accentColor),
				storeId: typeof parsed.storeId === "string" ? parsed.storeId : undefined,
				storeSlug: typeof parsed.storeSlug === "string" ? parsed.storeSlug : undefined,
				createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : new Date().toISOString(),
				updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
			});
		} catch {
			// Skip unreadable entries.
		}
	}

	const sorted = sortExtensions(loaded);
	useUserExtensionsStore.setState({ extensions: sorted, loaded: true });
	return sorted;
}

let initPromise: Promise<UserExtensionRecord[]> | null = null;
/** Loads installed user extensions once `window.appReady` finishes (idempotent). */
export function initUserExtensions(): Promise<UserExtensionRecord[]> {
	initPromise ??= (async () => {
		if (window.appReady) await window.appReady.catch(() => undefined);
		return listUserExtensions();
	})().catch(() => {
		initPromise = null;
		return [];
	});
	return initPromise;
}

/** Creates or updates a user extension in `/extensions/<id>.json` and updates the reactive store. */
export async function saveUserExtension(input: SaveUserExtensionInput): Promise<UserExtensionRecord> {
	if (!window.fr?.fs) throw new Error("Filesystem not ready");
	if (!(await dirExists(USER_EXTENSIONS_DIR))) await window.fr.fs.promises.mkdir(USER_EXTENSIONS_DIR);

	const currentList = useUserExtensionsStore.getState().loaded ? useUserExtensionsStore.getState().extensions : await listUserExtensions();
	const existing = input.id ? currentList.find(e => e.id === input.id) : undefined;

	let id = existing?.id ?? "";
	if (!id) {
		const base = slugifyExtensionId(input.name);
		let candidate = base;
		let suffix = 2;
		const used = new Set(currentList.map(e => e.id.toLowerCase()));
		while (used.has(candidate.toLowerCase())) {
			candidate = `${base}-${suffix++}`;
		}
		id = candidate;
	}

	const matches = normalizePatterns(input.matches, 20, 1);
	const blockRules = normalizePatterns(input.blockRules, 50, 3);
	const css = input.css?.trim() || undefined;
	const js = input.js?.trim() || undefined;
	if (!css && !js && blockRules.length === 0) {
		throw new Error("Add custom CSS, a userscript, or at least one URL block rule.");
	}

	const now = new Date().toISOString();
	const record: UserExtensionRecord = {
		id,
		name: input.name.trim() || "Untitled Extension",
		description: input.description.trim(),
		author: input.author.trim() || "You",
		version: input.version?.trim() || existing?.version || "1.0.0",
		enabled: input.enabled ?? existing?.enabled ?? true,
		allow: input.allow ?? existing?.allow ?? [],
		matches: matches.length ? matches : ["*"],
		...(css ? { css } : {}),
		...(js ? { js } : {}),
		...(blockRules.length ? { blockRules } : {}),
		runAt: input.runAt ?? existing?.runAt ?? "document-end",
		accentColor: cleanAccent(input.accentColor ?? existing?.accentColor),
		storeId: input.storeId ?? existing?.storeId,
		storeSlug: input.storeSlug ?? existing?.storeSlug,
		createdAt: existing?.createdAt ?? now,
		updatedAt: now,
	};

	await window.fr.fs.promises.writeFile(filePathFor(id), JSON.stringify(record, null, 2), "utf8");
	const next = sortExtensions([...currentList.filter(e => e.id !== id), record]);
	useUserExtensionsStore.setState({ extensions: next, loaded: true });
	return record;
}

/** Installs (or updates in place) an extension from the Web Store and enables it immediately. */
export async function installStoreExtension(input: {
	storeId: string;
	storeSlug: string;
	name: string;
	description: string;
	author: string;
	version: string;
	matches: string[];
	css?: string;
	js?: string;
	blockRules?: string[];
	runAt?: ExtensionRunAt;
	accentColor?: string;
}): Promise<UserExtensionRecord> {
	const current = await listUserExtensions();
	const existing = current.find(e => e.storeId === input.storeId);
	return saveUserExtension({
		id: existing?.id,
		name: input.name,
		description: input.description,
		author: input.author,
		version: input.version,
		enabled: existing?.enabled ?? true,
		allow: existing?.allow ?? [],
		matches: input.matches,
		css: input.css,
		js: input.js,
		blockRules: input.blockRules,
		runAt: input.runAt ?? "document-end",
		accentColor: input.accentColor ?? "#fb74fe",
		storeId: input.storeId,
		storeSlug: input.storeSlug,
	});
}

/** Toggles enabled state or updates paused sites for a user extension. */
export async function updateUserExtensionSettings(id: string, changes: { enabled?: boolean; allow?: string[] }): Promise<UserExtensionRecord | null> {
	const current = useUserExtensionsStore.getState().extensions;
	const existing = current.find(e => e.id === id);
	if (!existing || !window.fr?.fs) return null;
	const updated: UserExtensionRecord = {
		...existing,
		...(changes.enabled !== undefined ? { enabled: changes.enabled } : {}),
		...(changes.allow !== undefined ? { allow: changes.allow } : {}),
		updatedAt: new Date().toISOString(),
	};
	await window.fr.fs.promises.writeFile(filePathFor(id), JSON.stringify(updated, null, 2), "utf8");
	useUserExtensionsStore.setState({ extensions: sortExtensions(current.map(e => (e.id === id ? updated : e))), loaded: true });
	return updated;
}

/** Removes an installed user extension from disk and the reactive store. */
export async function deleteUserExtension(id: string): Promise<void> {
	if (window.fr?.fs) {
		await window.fr.fs.promises.unlink(filePathFor(id)).catch(() => undefined);
	}
	const current = useUserExtensionsStore.getState().extensions;
	useUserExtensionsStore.setState({ extensions: current.filter(e => e.id !== id), loaded: true });
}

export function exportExtensionJson(ext: UserExtensionRecord): string {
	return JSON.stringify(
		{
			name: ext.name,
			description: ext.description,
			author: ext.author,
			version: ext.version,
			matches: ext.matches,
			runAt: ext.runAt,
			accentColor: ext.accentColor,
			...(ext.css ? { css: ext.css } : {}),
			...(ext.js ? { js: ext.js } : {}),
			...(ext.blockRules?.length ? { blockRules: ext.blockRules } : {}),
		},
		null,
		2,
	);
}

export function parseImportedExtension(raw: string, fallbackName = "Imported Extension"): SaveUserExtensionInput {
	const parsed = JSON.parse(raw.trim()) as Partial<UserExtensionRecord>;
	if (!parsed || typeof parsed !== "object") throw new Error("Expected extension JSON object");
	const matches = normalizePatterns(Array.isArray(parsed.matches) ? parsed.matches : ["*"], 20, 1);
	const blockRules = normalizePatterns(parsed.blockRules, 50, 3);
	const css = typeof parsed.css === "string" ? parsed.css.trim() : "";
	const js = typeof parsed.js === "string" ? parsed.js.trim() : "";
	if (!css && !js && blockRules.length === 0) {
		throw new Error("Extension JSON must include css, js, or blockRules");
	}
	return {
		name: typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim() : fallbackName,
		description: typeof parsed.description === "string" ? parsed.description : "",
		author: typeof parsed.author === "string" && parsed.author.trim() ? parsed.author.trim() : "Community",
		version: typeof parsed.version === "string" && parsed.version.trim() ? parsed.version.trim() : "1.0.0",
		matches: matches.length ? matches : ["*"],
		css: css || undefined,
		js: js || undefined,
		blockRules: blockRules.length ? blockRules : undefined,
		runAt: parsed.runAt === "document-start" ? "document-start" : "document-end",
		accentColor: cleanAccent(parsed.accentColor),
	};
}

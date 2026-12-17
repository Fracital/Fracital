import { cryptoFetch } from "./api-crypto-fetch";
import type { ThemeBrightness, ThemePalette } from "./theme";

export type StoreKind = "theme" | "extension";
export type StoreStatus = "published" | "pending" | "rejected" | "removed";
export type StoreSort = "popular" | "newest" | "liked";
export type ExtensionRunAt = "document-start" | "document-end";

export interface StoreAuthor {
	id: string;
	name: string;
	username: string | null;
	image: string | null;
}

export interface StoreThemePayload {
	palette?: ThemePalette;
	extraCss?: string;
}

export interface StoreExtensionPayload {
	matches?: string[];
	css?: string;
	js?: string;
	blockRules?: string[];
	runAt?: ExtensionRunAt;
	accentColor?: string;
}

export type StoreItemPayload = StoreThemePayload & StoreExtensionPayload;

export interface StoreItem {
	id: string;
	slug: string;
	kind: StoreKind;
	status: StoreStatus;
	name: string;
	description: string;
	version: string;
	brightness: ThemeBrightness | null;
	tags: string[];
	payload: StoreItemPayload;
	featured: boolean;
	installs: number;
	likes: number;
	liked: boolean;
	mine: boolean;
	canManage: boolean;
	moderationNote?: string;
	author: StoreAuthor;
	createdAt: string;
	updatedAt: string;
}

export interface AdminStoreItem extends StoreItem {
	moderationNote: string;
	reports: number;
}

/** Increments a semver patch string (e.g. `1.0.0` -> `1.0.1`), defaulting to `1.0.1` for non-semver input. */
export function nextPatchVersion(current?: string): string {
	const trimmed = (current ?? "").trim();
	const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(trimmed);
	if (!m) return "1.0.1";
	return `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
}

/** Matches a local theme record to one of the signed-in user's published Web Store themes. */
export function findOwnedStoreTheme(local: { name: string; storeId?: string; storeSlug?: string }, owned: Iterable<StoreItem>): StoreItem | undefined {
	const items = Array.from(owned).filter(item => item.kind === "theme" && item.mine);
	if (!items.length) return undefined;
	if (local.storeId) {
		return items.find(item => item.id === local.storeId);
	}
	if (local.storeSlug) {
		const bySlug = items.find(item => item.slug === local.storeSlug);
		if (bySlug) return bySlug;
	}
	const normName = local.name.trim().toLowerCase();
	if (!normName) return undefined;
	return items.find(item => item.name.trim().toLowerCase() === normName);
}

async function readJson<T>(res: Response): Promise<T> {
	const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
	if (!res.ok) {
		throw new Error(data?.error || `Request failed (${res.status})`);
	}
	if (data === null || typeof data !== "object") {
		throw new Error("Store API returned an invalid response");
	}
	return data;
}

export async function listStoreItems(params: { kind?: StoreKind; q?: string; brightness?: ThemeBrightness; sort?: StoreSort; featured?: boolean; mine?: boolean; by?: string; limit?: number; offset?: number } = {}): Promise<{ items: StoreItem[]; total: number; available: boolean }> {
	const sp = new URLSearchParams();
	if (params.kind) sp.set("kind", params.kind);
	if (params.q) sp.set("q", params.q);
	if (params.brightness) sp.set("brightness", params.brightness);
	if (params.sort) sp.set("sort", params.sort);
	if (params.featured) sp.set("featured", "1");
	if (params.mine) sp.set("mine", "1");
	if (params.by) sp.set("by", params.by);
	if (params.limit) sp.set("limit", String(params.limit));
	if (params.offset) sp.set("offset", String(params.offset));
	const qs = sp.toString();
	const res = await cryptoFetch(`/api/store${qs ? `?${qs}` : ""}`, { credentials: "include" });
	if (res.status === 404 || res.status === 503) {
		return { items: [], total: 0, available: false };
	}
	const data = (await res.json().catch(() => null)) as { items?: StoreItem[]; total?: number; available?: boolean; error?: string } | null;
	if (!res.ok) {
		throw new Error(data?.error || `Request failed (${res.status})`);
	}
	if (!data || !Array.isArray(data.items)) {
		return { items: [], total: 0, available: false };
	}
	return {
		items: data.items,
		total: Number(data.total ?? data.items.length),
		available: data.available !== false,
	};
}

export async function getStoreItem(slug: string): Promise<StoreItem> {
	const res = await cryptoFetch(`/api/store/${encodeURIComponent(slug)}`, { credentials: "include" });
	const data = await readJson<{ item: StoreItem }>(res);
	return data.item;
}

export async function recordStoreInstall(slug: string): Promise<{ installs: number }> {
	const res = await cryptoFetch(`/api/store/${encodeURIComponent(slug)}/install`, { method: "POST", credentials: "include" });
	return readJson(res);
}

export async function publishStoreTheme(input: { name: string; description: string; version?: string; tags?: string[]; palette: ThemePalette; extraCss?: string }): Promise<StoreItem> {
	const res = await cryptoFetch("/api/me/store", {
		method: "POST",
		credentials: "include",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			kind: "theme",
			name: input.name,
			description: input.description,
			version: input.version || "1.0.0",
			tags: input.tags,
			palette: input.palette,
			extraCss: input.extraCss || undefined,
		}),
	});
	const data = await readJson<{ item: StoreItem }>(res);
	return data.item;
}

export async function updateStoreTheme(
	id: string,
	input: {
		name?: string;
		description?: string;
		version?: string;
		tags?: string[];
		palette?: ThemePalette;
		extraCss?: string;
	},
): Promise<StoreItem | null> {
	const res = await cryptoFetch(`/api/me/store/${encodeURIComponent(id)}`, {
		method: "PATCH",
		credentials: "include",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(input),
	});
	const data = await readJson<{ ok?: boolean; item?: StoreItem }>(res);
	return data.item ?? null;
}

export async function publishStoreExtension(input: { name: string; description: string; version?: string; tags?: string[]; matches: string[]; css?: string; js?: string; blockRules?: string[]; runAt?: ExtensionRunAt; accentColor?: string }): Promise<StoreItem> {
	const res = await cryptoFetch("/api/me/store", {
		method: "POST",
		credentials: "include",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			kind: "extension",
			name: input.name,
			description: input.description,
			version: input.version || "1.0.0",
			tags: input.tags,
			matches: input.matches,
			css: input.css || undefined,
			js: input.js || undefined,
			blockRules: input.blockRules?.length ? input.blockRules : undefined,
			runAt: input.runAt || "document-end",
			accentColor: input.accentColor || "#fb74fe",
		}),
	});
	const data = await readJson<{ item: StoreItem }>(res);
	return data.item;
}

export async function updateStoreExtension(
	id: string,
	input: {
		name?: string;
		description?: string;
		version?: string;
		tags?: string[];
		matches?: string[];
		css?: string;
		js?: string;
		blockRules?: string[];
		runAt?: ExtensionRunAt;
		accentColor?: string;
	},
): Promise<{ status?: StoreStatus }> {
	const res = await cryptoFetch(`/api/me/store/${encodeURIComponent(id)}`, {
		method: "PATCH",
		credentials: "include",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(input),
	});
	return readJson(res);
}

export async function deleteStoreItem(id: string): Promise<void> {
	const res = await cryptoFetch(`/api/me/store/${encodeURIComponent(id)}`, { method: "DELETE", credentials: "include" });
	await readJson(res);
}

export async function toggleStoreLike(id: string): Promise<{ liked: boolean; likes: number }> {
	const res = await cryptoFetch(`/api/me/store/${encodeURIComponent(id)}/like`, { method: "POST", credentials: "include" });
	return readJson(res);
}

export async function reportStoreItem(id: string, reason: string): Promise<void> {
	const res = await cryptoFetch(`/api/me/store/${encodeURIComponent(id)}/report`, {
		method: "POST",
		credentials: "include",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ reason }),
	});
	await readJson(res);
}

export async function adminListStore(): Promise<AdminStoreItem[]> {
	const res = await cryptoFetch("/api/admin/store", { credentials: "include" });
	const data = await readJson<{ items: AdminStoreItem[] }>(res);
	return data.items;
}

export async function adminUpdateStoreItem(id: string, changes: { status?: StoreStatus; featured?: boolean; moderationNote?: string; clearReports?: boolean }): Promise<void> {
	const res = await cryptoFetch(`/api/admin/store/${encodeURIComponent(id)}`, {
		method: "PATCH",
		credentials: "include",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(changes),
	});
	await readJson(res);
}

export async function adminDeleteStoreItem(id: string): Promise<void> {
	const res = await cryptoFetch(`/api/admin/store/${encodeURIComponent(id)}`, { method: "DELETE", credentials: "include" });
	await readJson(res);
}

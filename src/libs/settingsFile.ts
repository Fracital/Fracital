import { fileExists, SettingsPath } from "../types";

/**
 * Serializes reads/writes to `/settings.json` across modules and Vite HMR reloads so concurrent
 * writers (updater, theme loader, settings UI, account sync, extensions) never interleave or
 * truncate the file.
 */
const LOCK_SYMBOL = Symbol.for("fracital:settings-file-lock");

type GlobalWithLock = typeof globalThis & { [LOCK_SYMBOL]?: Promise<void> };

const withSettingsLock = <T>(fn: () => Promise<T>): Promise<T> => {
	const g = globalThis as GlobalWithLock;
	const prev = g[LOCK_SYMBOL] ?? Promise.resolve();
	let release!: () => void;
	const next = new Promise<void>(resolve => {
		release = resolve;
	});
	g[LOCK_SYMBOL] = prev.then(() => next);
	return prev.then(fn).finally(() => {
		release();
	});
};

const isPlainObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/**
 * Reads and parses `/settings.json` inside the lock.
 * Returns `{ status: "missing" }` when the file does not exist, `{ status: "ok", data }` when valid,
 * or `{ status: "invalid", raw, error }` when the file exists but could not be parsed.
 */
export async function readSettingsFileRaw(): Promise<
	| { status: "ok"; data: Record<string, unknown>; raw: string }
	| { status: "missing" }
	| { status: "invalid"; raw: string | null; error: unknown }
> {
	if (!window.fr?.fs) return { status: "invalid", raw: null, error: new Error("Filesystem not ready") };
	if (!(await fileExists(SettingsPath))) return { status: "missing" };
	let raw: string | null = null;
	try {
		const data = await window.fr.fs.promises.readFile(SettingsPath, "utf8");
		if (typeof data !== "string") return { status: "invalid", raw: null, error: new Error("settings.json did not read as text") };
		raw = data;
		const parsed = JSON.parse(data);
		if (isPlainObject(parsed)) return { status: "ok", data: parsed, raw: data };
		return { status: "invalid", raw: data, error: new Error("settings.json root is not an object") };
	} catch (error) {
		return { status: "invalid", raw, error };
	}
}

/** Reads `/settings.json` cleanly, waiting for any in-flight write to finish first. */
export async function readSettingsFile(): Promise<Record<string, unknown> | null> {
	return withSettingsLock(async () => {
		const res = await readSettingsFileRaw();
		return res.status === "ok" ? res.data : null;
	});
}

/**
 * Atomically reads `/settings.json`, lets `mutator` produce an updated object (or return `null` to skip writing),
 * and writes it back ONLY if the serialized JSON actually changed.
 */
export async function updateSettingsFile(
	mutator: (current: Record<string, unknown> | null, status: "ok" | "missing" | "invalid") => Record<string, unknown> | null | Promise<Record<string, unknown> | null>,
): Promise<boolean> {
	if (!window.fr?.fs) return false;
	return withSettingsLock(async () => {
		const res = await readSettingsFileRaw();
		const current = res.status === "ok" ? res.data : null;
		const next = await mutator(current ? { ...current } : null, res.status);
		if (!next || !isPlainObject(next)) return false;
		const serialized = JSON.stringify(next, null, 4);
		if (res.status === "ok" && res.raw === serialized) return false;
		await window.fr.fs.promises.writeFile(SettingsPath, serialized, "utf8");
		return true;
	});
}

/**
 * Merges only the specified keys into `/settings.json` on disk without clobbering unrelated keys
 * from a stale React snapshot.
 */
export async function patchSettingsFile(changes: Record<string, unknown>): Promise<boolean> {
	return updateSettingsFile((current, status) => {
		if (status === "invalid") return null;
		const base = current ?? {};
		let changed = false;
		const next = { ...base };
		for (const [key, value] of Object.entries(changes)) {
			if (JSON.stringify(base[key]) !== JSON.stringify(value)) {
				next[key] = value;
				changed = true;
			}
		}
		return changed ? next : null;
	});
}

/**
 * Replaces `/settings.json` with a validated JSON string (used by account sync), serialized with all other writers.
 * Rejects invalid/non-object payloads so a corrupt remote blob can never wipe local settings.
 */
export async function writeValidatedSettingsJson(rawJson: string): Promise<boolean> {
	if (!window.fr?.fs) return false;
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawJson);
	} catch {
		return false;
	}
	if (!isPlainObject(parsed)) return false;
	return withSettingsLock(async () => {
		const formatted = JSON.stringify(parsed, null, 4);
		const existing = await readSettingsFileRaw();
		if (existing.status === "ok" && existing.raw === formatted) return false;
		await window.fr.fs.promises.writeFile(SettingsPath, formatted, "utf8");
		return true;
	});
}

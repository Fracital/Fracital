import { cipherFor, makeDashPlaceholder, resolveHoly } from "@sysce/estrogen/cloak";

type Resolved = ReturnType<typeof resolveHoly>;

const MAX_CACHE = 2048;
const resolvedCache = new Map<string, Resolved>();
const dashCache = new Map<string, string>();

/**
 * Memoizes `resolveHoly` (which otherwise re-reads `#eckey` from DOM and runs
 * AES-256-CBC on every call) so each unique UI string decrypts at most once.
 */
export function cachedResolveHoly(content: string, cipher?: string, revealForBots = false): Resolved {
	const key = `${revealForBots ? 1 : 0}\0${cipher ?? ""}\0${content}`;
	const hit = resolvedCache.get(key);
	if (hit) return hit;
	const res = resolveHoly(content, cipher, { revealForBots });
	// Only cache successful reveals or bot-keeps when cipher isn't missing due to pre-key boot.
	if (res.kind === "reveal" || !cipher) {
		if (resolvedCache.size >= MAX_CACHE) resolvedCache.clear();
		resolvedCache.set(key, res);
	}
	return res;
}

export function cachedDashPlaceholder(content: string): string {
	const hit = dashCache.get(content);
	if (hit !== undefined) return hit;
	const dashes = makeDashPlaceholder(content);
	if (dashCache.size >= MAX_CACHE) dashCache.clear();
	dashCache.set(content, dashes);
	return dashes;
}

export { cipherFor };

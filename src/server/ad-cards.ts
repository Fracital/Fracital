export type SponsorCardPlacement = "all" | "inpage" | "sidebar";

export interface SponsorCardRecord {
	id: string;
	title: string;
	body: string;
	cta: string;
	badge: string;
	url: string;
	/** Raw https:// source URL held server-side only; clients receive `/api/v/img/<id>`. */
	sourceImage?: string;
	accent?: string;
	placement: SponsorCardPlacement;
}

export interface ClientSponsorCard {
	id: string;
	title: string;
	body: string;
	cta: string;
	badge: string;
	url: string;
	image?: string;
	accent?: string;
	placement: SponsorCardPlacement;
}

const ID_RE = /^[a-z0-9_-]{1,32}$/i;
const HEX_RE = /^#[0-9a-f]{6}$/i;

function isSafeCardUrl(raw: string): boolean {
	const trimmed = raw.trim();
	if (/^about:[a-z0-9_-]+(?:\?[^\s]*)?$/i.test(trimmed)) return true;
	try {
		const u = new URL(trimmed);
		return u.protocol === "https:";
	} catch {
		return false;
	}
}

function isSafeImageUrl(raw: string): boolean {
	try {
		const u = new URL(raw.trim());
		return u.protocol === "https:";
	} catch {
		return false;
	}
}

/**
 * Parses and sanitizes `SPONSOR_CARDS_JSON` (server-configured direct sponsors, affiliates, or S2S native items).
 * Invalid entries are skipped safely so a bad env edit never breaks ad config.
 */
export function parseSponsorCards(rawJson: string | undefined): SponsorCardRecord[] {
	const text = (rawJson || "").trim();
	if (!text) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return [];
	}
	if (!Array.isArray(parsed)) return [];
	const out: SponsorCardRecord[] = [];
	const seen = new Set<string>();
	for (const item of parsed) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Record<string, unknown>;
		const id = typeof rec.id === "string" ? rec.id.trim() : "";
		const title = typeof rec.title === "string" ? rec.title.trim().slice(0, 80) : "";
		const body = typeof rec.body === "string" ? rec.body.trim().slice(0, 180) : "";
		const cta = typeof rec.cta === "string" ? rec.cta.trim().slice(0, 32) : "";
		const url = typeof rec.url === "string" ? rec.url.trim() : "";
		if (!ID_RE.test(id) || seen.has(id) || !title || !body || !cta || !isSafeCardUrl(url)) continue;
		seen.add(id);
		const badge = typeof rec.badge === "string" && rec.badge.trim() ? rec.badge.trim().slice(0, 24) : "Sponsored";
		const placementRaw = typeof rec.placement === "string" ? rec.placement.trim().toLowerCase() : "all";
		const placement: SponsorCardPlacement = placementRaw === "inpage" || placementRaw === "sidebar" ? placementRaw : "all";
		const accent = typeof rec.accent === "string" && HEX_RE.test(rec.accent.trim()) ? rec.accent.trim() : undefined;
		const sourceImage = typeof rec.image === "string" && isSafeImageUrl(rec.image) ? rec.image.trim() : undefined;
		out.push({ id, title, body, cta, badge, url, sourceImage, accent, placement });
		if (out.length >= 24) break;
	}
	return out;
}

/** Converts server card records to first-party client payloads (rewriting remote images to `/api/v/img/<id>`). */
export function toClientSponsorCards(cards: readonly SponsorCardRecord[]): ClientSponsorCard[] {
	return cards.map(({ sourceImage, ...rest }) => ({
		...rest,
		...(sourceImage ? { image: `/api/v/img/${encodeURIComponent(rest.id)}` } : {}),
	}));
}

export function findSponsorCardImage(cards: readonly SponsorCardRecord[], id: string): string | null {
	if (!ID_RE.test(id)) return null;
	return cards.find(c => c.id === id)?.sourceImage ?? null;
}

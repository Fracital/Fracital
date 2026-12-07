/**
 * Pure ad-slot classification and matching helpers (zero browser/Vite globals so
 * they can be unit-tested directly under Node).
 */

/** Known ad framework selectors (high confidence). */
export const AD_SLOT_SELECTOR = [
	"[data-rs]",
	"ins.adsbygoogle",
	'[id^="div-gpt-ad"]',
	'[id^="google_ads_iframe_"]',
	"[data-google-query-id]",
	"[data-ad-slot]",
	"[data-ad-client]",
	"[data-ad-unit]",
	"[data-adunit]",
	"[data-ad-name]",
	"[data-freestar-ad]",
	"[data-ez-name]",
	"[data-pw-desk]",
	"[data-pw-mobi]",
	"[data-revive-zoneid]",
	".ezoic-ad",
	".adthrive-ad",
	".mediavine-ad",
	".nitro-ad",
	".vm-placement",
].join(",");

/** Major ad-serving iframe hosts. */
const AD_IFRAME_HOST_RE =
	/(?:^|[./%])(doubleclick\.net|googlesyndication\.com|googleadservices\.com|adnxs\.com|amazon-adsystem\.com|pubmatic\.com|rubiconproject\.com|criteo\.com|criteo\.net|taboola\.com|outbrain\.com|mgid\.com|highrevenueformat\.com|adsterra|ezoic\.net|mediavine\.com|freestar\.com|playwire\.com|nitropay\.com|rev\.iq)(?:[/%:?#]|$)/i;

/** Word-boundary ad tokens for IAB-sized container heuristics. */
const AD_TOKEN_RE = /(?:^|[-_\s])(ad|ads|advert|advertisement|banner|sponsor|dfp|gpt|adsense|adslot|adunit|adbox|adcontainer|adwrapper)(?:[-_\s0-9]|$)/i;

/** Standard IAB display ad dimensions [width, height]. */
const IAB_SIZES: ReadonlyArray<readonly [number, number]> = [
	[970, 250],
	[970, 90],
	[728, 90],
	[468, 60],
	[336, 280],
	[320, 100],
	[320, 50],
	[300, 600],
	[300, 250],
	[250, 250],
	[200, 200],
	[160, 600],
	[120, 600],
];

import type { AdSlotKind } from "@sysce/stomp";

export type RevSlotKind = "leaderboard" | "skyscraper" | "box";

/** Maps a STomp IAB AdSlotKind to our configured RevIQ slot family. */
export function mapStompSlotKind(kind: AdSlotKind): RevSlotKind {
	switch (kind) {
		case "leaderboard":
		case "billboard":
		case "mobile-banner":
			return "leaderboard";
		case "half-page":
		case "skyscraper":
			return "skyscraper";
		case "medium-rect":
		case "large-rect":
			return "box";
	}
}

/** True when (width, height) matches a standard IAB ad size within `tol` px. */
export function matchesIabSize(width: number, height: number, tol = 8): boolean {
	for (const [w, h] of IAB_SIZES) {
		if (Math.abs(width - w) <= tol && Math.abs(height - h) <= tol) return true;
	}
	return false;
}

/** Maps a detected ad slot's dimensions to the best matching RevIQ slot family, or null if not a display ad shape. */
export function classifySlotSize(width: number, height: number): RevSlotKind | null {
	if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
	if (width < 110 || height < 45 || width > 1100 || height > 700) return null;
	// Tall skyscraper / half-page (120x600, 160x600, 300x600)
	if (height >= 450 && width <= 340) return "skyscraper";
	// Wide leaderboard / mobile banner (728x90, 970x90, 970x250, 468x60, 320x50, 320x100)
	if ((width >= 440 && height <= 270) || (width >= 290 && height <= 115)) return "leaderboard";
	// Medium rectangle / square box (300x250, 336x280, 250x250, 200x200)
	if (width >= 180 && width <= 380 && height >= 180 && height <= 360) return "box";
	return null;
}

/** Picks a concrete configured RevIQ slot name for `fracit.al` given a slot family and per-page counter. */
export function pickRevSlotName(kind: RevSlotKind, index: number): string {
	if (kind === "skyscraper") return index % 2 === 0 ? "left-rail-2" : "right-rail-2";
	if (kind === "leaderboard") return `leaderboard-swap-${index + 1}`;
	return `mobile-unit-swap-${index + 1}`;
}

export function isAdIframeSrc(src: string): boolean {
	if (!src || src.includes("/_/v")) return false;
	return AD_IFRAME_HOST_RE.test(src);
}

export function hasAdToken(id: string, className: string): boolean {
	return (Boolean(id) && AD_TOKEN_RE.test(id)) || (Boolean(className) && AD_TOKEN_RE.test(className));
}

const DEST_PARAMS = ["adurl", "url", "dest", "destination", "redirect", "u", "r"] as const;

/**
 * Unwraps the final advertiser landing URL from an ad click-tracker URL
 * (e.g. googleadservices.com/pagead/aclk?...&adurl=https%3A%2F%2F...), returning null if none.
 */
export function extractAdDestination(rawUrl: string): string | null {
	try {
		const parsed = new URL(rawUrl);
		for (const key of DEST_PARAMS) {
			const val = parsed.searchParams.get(key);
			if (!val) continue;
			const candidate = /^https?:\/\//i.test(val) ? val : null;
			if (!candidate) continue;
			const target = new URL(candidate);
			if (target.hostname !== parsed.hostname) return target.href;
		}
	} catch {
		// malformed URL
	}
	return null;
}

import { createId } from "@paralleldrive/cuid2";
import type { ClientSponsorCard, SponsorCardPlacement } from "../server/ad-cards";
import { useTabsStore } from "../store";
import { cryptoFetch } from "./api-crypto-fetch";
import { hostOf } from "./stompEngine";

export type FallbackCard = ClientSponsorCard;

/**
 * Zero-RAM, 100% first-party built-in house cards shown only when an external adblocker
 * (uBlock, Brave, Betterfox, school DNS) blocks RevIQ and no custom `SPONSOR_CARDS_JSON`
 * entries are configured. Never shown when the user is Premium, in an ad-free hour, or
 * has the in-house Ad Blocker extension enabled.
 */
const BUILTIN_HOUSE_CARDS: readonly FallbackCard[] = [
	{
		id: "house-premium",
		badge: "Sponsored",
		title: "Go Ad-Free with Premium",
		body: "Remove ads across browsing and music, unlock cloud perks, and keep the servers fast.",
		cta: "Explore Premium",
		url: "about:subscriptions",
		accent: "#7c5cff",
		placement: "all",
	},
	{
		id: "house-support",
		badge: "Sponsored",
		title: "Keep Browsing Fast & Free",
		body: "Allow ads on this site or grab Premium to help cover relay bandwidth and hosting.",
		cta: "Support Us",
		url: "about:subscriptions",
		accent: "#3b82f6",
		placement: "all",
	},
	{
		id: "house-games",
		badge: "Featured",
		title: "Play Instant Web Games",
		body: "Launch classics and community picks straight in a tab with zero downloads.",
		cta: "Browse Games",
		url: "about:games",
		accent: "#10b981",
		placement: "all",
	},
];

let cardsPromise: Promise<readonly FallbackCard[]> | null = null;
let cachedCards: readonly FallbackCard[] = BUILTIN_HOUSE_CARDS;
let pickCounter = 0;

/** Loads server-configured sponsor cards (`/api/v/cards`) once per session, falling back to built-in cards. */
export function loadFallbackCards(): Promise<readonly FallbackCard[]> {
	cardsPromise ??= cryptoFetch("/api/v/cards")
		.then(res => (res.ok ? res.json() : null))
		.then((data: { cards?: unknown } | null) => {
			const remote = Array.isArray(data?.cards) ? (data.cards as FallbackCard[]).filter(c => c && typeof c.id === "string" && typeof c.title === "string" && typeof c.url === "string") : [];
			cachedCards = remote.length > 0 ? remote : BUILTIN_HOUSE_CARDS;
			return cachedCards;
		})
		.catch(() => {
			cachedCards = BUILTIN_HOUSE_CARDS;
			return cachedCards;
		});
	return cardsPromise;
}

/** Picks a first-party fallback card matching `placement` (`"inpage"` or `"sidebar"`). */
export function pickFallbackCard(placement: Exclude<SponsorCardPlacement, "all">, cards: readonly FallbackCard[] = cachedCards): FallbackCard {
	const pool = cards.filter(c => c.placement === "all" || c.placement === placement);
	const list = pool.length > 0 ? pool : BUILTIN_HOUSE_CARDS;
	const idx = pickCounter++ % list.length;
	return list[idx];
}

/** Opens a fallback card destination (`about:*` or `https://*`) in a new Fracital tab. */
export function openFallbackCardUrl(url: string): void {
	const target = (url || "").trim();
	if (!target) return;
	if (/^about:[a-z0-9_-]+(?:\?[^\s]*)?$/i.test(target)) {
		const page = target.replace(/^about:/i, "").split("?")[0];
		const title = page === "subscriptions" ? "Premium" : page === "games" ? "Games" : page;
		useTabsStore.getState().newTab({ id: createId(), url: target, displayUrl: target, title, icon: null, current: true });
		return;
	}
	if (/^https:\/\//i.test(target)) {
		useTabsStore.getState().newTab({ id: createId(), url: target, displayUrl: target, title: hostOf(target), icon: null, current: true });
	}
}

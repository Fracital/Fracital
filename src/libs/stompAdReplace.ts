/**
 * Native STomp `onAdSlot` handler: mounts our RevIQ `/_/v` creative into each
 * replaceable IAB display ad slot inside STomp's closed ShadowRoot, keeping it
 * collapsed until RevIQ confirms fill (`"playing"`).
 */
import type { AdSlotHandle } from "@sysce/stomp";
import { isKnownPremium } from "../components/AdBanner";
import { adblock } from "../extensions/adblock";
import { extensionSettings } from "../extensions/state";
import { pickRevSlotName, type RevSlotKind } from "./adSwapMatch";
import { buildStompAdRules, mapStompSlotKind } from "./stompAdRules";

export { buildStompAdRules, mapStompSlotKind };

function isAdblockActiveForPage(pageUrl: string): boolean {
	try {
		const settings = extensionSettings(adblock);
		if (!settings.enabled) return false;
		if (settings.allow.length) {
			const host = new URL(pageUrl).hostname.toLowerCase();
			if (settings.allow.some(site => host === site || host.endsWith(`.${site}`))) return false;
		}
		return true;
	} catch {
		return false;
	}
}

function isAdFreeNow(pageUrl: string): boolean {
	if (isKnownPremium()) return true;
	if (isAdblockActiveForPage(pageUrl)) return true;
	try {
		const raw = localStorage.getItem("fr:adfree-until");
		if (raw && Number(raw) > Date.now()) return true;
	} catch {
		// ignore storage errors
	}
	try {
		const host = new URL(pageUrl).hostname.toLowerCase();
		const selfHost = window.location.hostname.toLowerCase();
		if (host === selfHost || host === "fracit.al" || host.endsWith(".fracit.al")) return true;
	} catch {
		return true;
	}
	return false;
}

interface ActiveSlot {
	slot: AdSlotHandle;
	createdAt: number;
	revealed: boolean;
}

const activeSlotsByTag = new Map<string, ActiveSlot>();
const pageSlotCounts = new Map<string, Record<RevSlotKind, number>>();
let listenerAttached = false;

const SLOT_TTL_MS = 120_000;
const MAX_TRACKED_SLOTS = 64;

function pruneStaleSlots(): void {
	const now = Date.now();
	for (const [tag, entry] of activeSlotsByTag) {
		if (!entry.revealed && now - entry.createdAt > SLOT_TTL_MS) {
			activeSlotsByTag.delete(tag);
		}
	}
	while (activeSlotsByTag.size > MAX_TRACKED_SLOTS) {
		const oldest = activeSlotsByTag.keys().next().value;
		if (!oldest) break;
		activeSlotsByTag.delete(oldest);
	}
	if (pageSlotCounts.size > 32) {
		const oldest = pageSlotCounts.keys().next().value;
		if (oldest) pageSlotCounts.delete(oldest);
	}
}

function ensureMessageListener(): void {
	if (listenerAttached || typeof window === "undefined") return;
	listenerAttached = true;
	window.addEventListener("message", (event: MessageEvent) => {
		const data = event.data as { __frAd?: boolean; tag?: string; state?: string; url?: string } | null;
		if (!data || data.__frAd !== true || !data.tag) return;
		const entry = activeSlotsByTag.get(data.tag);
		if (!entry) return;
		if (data.state === "open" && typeof data.url === "string") {
			const openUrl = data.url;
			void import("./stompAds").then(m => m.openAdUrl(openUrl)).catch(() => undefined);
		} else if (data.state === "playing") {
			entry.revealed = true;
			entry.slot.reveal();
		} else if (data.state === "empty" || data.state === "error") {
			entry.slot.collapse();
			activeSlotsByTag.delete(data.tag);
		}
	});
}

/** Collapses every mounted replacement slot immediately (e.g. when the user enables Ad Blocker). */
export function collapseAllStompAdSlots(): void {
	for (const entry of activeSlotsByTag.values()) {
		try {
			entry.slot.collapse();
		} catch {
			// ignore
		}
	}
	activeSlotsByTag.clear();
}

export function handleStompAdSlot(slot: AdSlotHandle): void {
	if (typeof window === "undefined") return;
	if (isAdFreeNow(slot.url)) {
		slot.collapse();
		return;
	}
	ensureMessageListener();
	pruneStaleSlots();

	const pageKey = `${slot.frameId}:${slot.url}`;
	let counts = pageSlotCounts.get(pageKey);
	if (!counts) {
		counts = { leaderboard: 0, skyscraper: 0, box: 0 };
		pageSlotCounts.set(pageKey, counts);
	}
	const revKind = mapStompSlotKind(slot.kind);
	const revSlot = pickRevSlotName(revKind, counts[revKind]++);
	const tag = `st-${Math.random().toString(36).slice(2, 10)}`;
	const mw = Math.round(slot.width);

	activeSlotsByTag.set(tag, { slot, createdAt: Date.now(), revealed: false });

	// Delay mount slightly so SSR frameworks (Next.js/React on fox11online.com, ign.com)
	// finish hydrating before STomp inserts the shadow host sibling into the DOM.
	window.setTimeout(() => {
		if (!activeSlotsByTag.has(tag) || isAdFreeNow(slot.url)) {
			activeSlotsByTag.delete(tag);
			slot.collapse();
			return;
		}
		const mountCreative = (url: string) => {
			if (!activeSlotsByTag.has(tag)) return;
			slot.mount(url, { width: slot.width, height: slot.height, waitForReady: true });
			// Collapse if RevIQ never confirms fill so unfilled slots leave no blank hole.
			window.setTimeout(() => {
				const entry = activeSlotsByTag.get(tag);
				if (entry && !entry.revealed) {
					entry.slot.collapse();
					activeSlotsByTag.delete(tag);
				}
			}, 12_000);
		};
		void import("./stompAds")
			.then(({ buildAdFrameUrl, useAdStompStore }) => {
				if (!activeSlotsByTag.has(tag)) return;
				const state = useAdStompStore.getState();
				if (state.mode === "stomp" && state.controller) {
					const adUrl = buildAdFrameUrl({ slot: revSlot, maxWidth: mw, tag });
					return state.controller
						.route(adUrl)
						.then(mountCreative)
						.catch(() => {
							activeSlotsByTag.delete(tag);
							slot.collapse();
						});
				}
				const params = new URLSearchParams({ slot: revSlot, mw: String(mw), t: tag });
				mountCreative(`${window.location.origin}/_/v?${params.toString()}`);
			})
			.catch(() => {
				activeSlotsByTag.delete(tag);
				slot.collapse();
			});
	}, 1500);
}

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
import { IS_FIREFOX, IS_LOW_SPEC } from "./device";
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
// Keep full replacement ad slots for revenue, but stagger each slot mount through
// requestIdleCallback so only one Prebid+GPT boot hits the shared main thread at a time
// (prevents "Page Unresponsive" on Chromebooks and content-process hangs on Firefox).
const MAX_SLOTS_DIRECT = IS_FIREFOX ? 2 : IS_LOW_SPEC ? 3 : 4;
const MAX_SLOTS_STOMP = IS_FIREFOX ? 2 : IS_LOW_SPEC ? 3 : 4;
const STOMP_STAGGER_MS = 3500;
const DIRECT_STAGGER_MS = 2500;
const pageMountedCount = new Map<string, number>();

const runWhenIdle = (fn: () => void) => {
	const ric = (window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback;
	if (typeof ric === "function") ric(fn, { timeout: 1500 });
	else window.setTimeout(fn, 0);
};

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
	if (pageMountedCount.size > 32) {
		const oldest = pageMountedCount.keys().next().value;
		if (oldest) pageMountedCount.delete(oldest);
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
	const slotOrder = pageMountedCount.get(pageKey) ?? 0;
	pageMountedCount.set(pageKey, slotOrder + 1);
	const revKind = mapStompSlotKind(slot.kind);
	const revSlot = pickRevSlotName(revKind, counts[revKind]++);
	const tag = `st-${Math.random().toString(36).slice(2, 10)}`;
	const mw = Math.round(slot.width);

	activeSlotsByTag.set(tag, { slot, createdAt: Date.now(), revealed: false });

	const scheduleMount = (isStompMode: boolean) => {
		const cap = isStompMode ? MAX_SLOTS_STOMP : MAX_SLOTS_DIRECT;
		if (slotOrder >= cap) {
			activeSlotsByTag.delete(tag);
			slot.collapse();
			return;
		}
		// Delay and stagger mounts via requestIdleCallback so SSR frameworks (Next.js/React
		// on fox11online.com, ign.com) finish hydrating and only one Prebid+GPT instance boots
		// on the main thread at a time while still filling every slot for full revenue.
		const delayMs = 1500 + slotOrder * (isStompMode ? STOMP_STAGGER_MS : DIRECT_STAGGER_MS);
		window.setTimeout(
			() =>
				runWhenIdle(() => {
					if (!activeSlotsByTag.has(tag) || isAdFreeNow(slot.url)) {
						activeSlotsByTag.delete(tag);
						slot.collapse();
						return;
					}
					const mountCreative = (url: string) => {
						if (!activeSlotsByTag.has(tag)) return;
						// Do NOT pass waitForReady: true because STomp keeps waitForReady hosts at
						// position:fixed; left:-9999px until reveal(), which prevents RevIQ's
						// IntersectionObserver from ever firing a Prebid/GPT auction. Revealing
						// on iframe load places the host in normal flow so RevIQ fills on view,
						// while explicit "empty"/"error" signals still collapse the slot cleanly.
						slot.mount(url, { width: slot.width, height: slot.height });
					};
					void import("./stompAds")
						.then(({ buildAdFrameUrl, useAdStompStore }) => {
							if (!activeSlotsByTag.has(tag)) return;
							const state = useAdStompStore.getState();
							if (state.mode === "stomp") {
								if (slotOrder >= MAX_SLOTS_STOMP || !state.controller) {
									activeSlotsByTag.delete(tag);
									slot.collapse();
									return;
								}
								const adUrl = buildAdFrameUrl({ slot: revSlot, maxWidth: mw, tag });
								return state.controller
									.route(adUrl)
									.then(mountCreative)
									.catch(() => {
										activeSlotsByTag.delete(tag);
										slot.collapse();
									});
							}
							if (slotOrder >= MAX_SLOTS_DIRECT) {
								activeSlotsByTag.delete(tag);
								slot.collapse();
								return;
							}
							const params = new URLSearchParams({ slot: revSlot, mw: String(mw), t: tag });
							mountCreative(`${window.location.origin}/_/v?${params.toString()}`);
						})
						.catch(() => {
							activeSlotsByTag.delete(tag);
							slot.collapse();
						});
				}),
			delayMs,
		);
	};

	void import("./stompAds").then(({ useAdStompStore }) => scheduleMount(useAdStompStore.getState().mode === "stomp")).catch(() => scheduleMount(false));
}

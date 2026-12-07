/**
 * Native STomp `onAdSlot` handler: mounts our RevIQ `/_/v` creative into each
 * replaceable IAB display ad slot inside STomp's closed ShadowRoot.
 *
 * Chromebook/multi-tab guardrails:
 * - Only mounts replacement slots on the currently active, visible tab (0 in background tabs).
 * - Collapses/pauses mounted slots when a tab goes inactive and resumes them if it returns.
 * - Cleans up all tracked slots (including revealed ones) when a frame navigates or closes so
 *   AdSlotHandle closures and MessagePorts never leak across navigations.
 * - Gates every mount on IntersectionObserver visibility + requestIdleCallback staggering.
 */
import type { AdSlotHandle, Frame as StompFrame } from "@sysce/stomp";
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
	tag: string;
	slot: AdSlotHandle;
	frame: StompFrame | null;
	revSlot: string;
	mw: number;
	slotOrder: number;
	createdAt: number;
	mounted: boolean;
	revealed: boolean;
	dead: boolean;
	timer: number | null;
	io: IntersectionObserver | null;
}

const activeSlotsByTag = new Map<string, ActiveSlot>();
const activeFrames = new Set<StompFrame>();
const pageSlotCounts = new Map<string, Record<RevSlotKind, number>>();
const pageMountedCount = new Map<string, number>();
let listenerAttached = false;

const SLOT_TTL_MS = 120_000;
const REVEALED_TTL_MS = 30 * 60_000;
const MAX_TRACKED_SLOTS = 64;

// Active-tab replacement caps (background tabs always get 0 mounted slots).
// On low-spec Chromebooks and Firefox, keep replacement slots tight (2 direct / 1 STomp)
// so the single shared renderer process never boots 10+ Prebid+GPT trees at once.
const MAX_SLOTS_DIRECT = IS_LOW_SPEC || IS_FIREFOX ? 2 : 4;
const MAX_SLOTS_STOMP = IS_LOW_SPEC || IS_FIREFOX ? 1 : 2;
const STOMP_STAGGER_MS = 3500;
const DIRECT_STAGGER_MS = 2500;

const runWhenIdle = (fn: () => void) => {
	const ric = (window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback;
	if (typeof ric === "function") ric(fn, { timeout: 1500 });
	else window.setTimeout(fn, 0);
};

function cancelPending(entry: ActiveSlot): void {
	if (entry.timer !== null) {
		window.clearTimeout(entry.timer);
		entry.timer = null;
	}
	if (entry.io) {
		entry.io.disconnect();
		entry.io = null;
	}
}

function disposeSlot(entry: ActiveSlot, collapse = true): void {
	cancelPending(entry);
	entry.dead = true;
	entry.mounted = false;
	entry.revealed = false;
	activeSlotsByTag.delete(entry.tag);
	if (collapse) {
		try {
			entry.slot.collapse();
		} catch {
			// ignore
		}
	}
}

function isFrameActive(frame: StompFrame | null): boolean {
	if (typeof document !== "undefined" && document.hidden) return false;
	if (!frame) return true;
	const el = frame.element;
	if (!el || !el.isConnected) return false;
	if (activeFrames.has(frame)) return true;
	return el.dataset.active === "1";
}

function pruneStaleSlots(): void {
	const now = Date.now();
	for (const entry of activeSlotsByTag.values()) {
		const el = entry.frame?.element;
		const disconnected = Boolean(entry.frame && (!el || !el.isConnected));
		const navigatedAway = Boolean(entry.frame?.url && entry.frame.url !== entry.slot.url);
		const expiredUnrevealed = !entry.revealed && !entry.mounted && now - entry.createdAt > SLOT_TTL_MS;
		const expiredRevealed = entry.revealed && now - entry.createdAt > REVEALED_TTL_MS;
		if (disconnected || navigatedAway || expiredUnrevealed || expiredRevealed) {
			disposeSlot(entry, !disconnected);
		}
	}
	while (activeSlotsByTag.size > MAX_TRACKED_SLOTS) {
		const oldest = activeSlotsByTag.values().next().value;
		if (!oldest) break;
		disposeSlot(oldest, true);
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
	document.addEventListener("visibilitychange", () => {
		if (document.hidden) return;
		pruneStaleSlots();
		for (const entry of activeSlotsByTag.values()) {
			if (!entry.dead && !entry.mounted && isFrameActive(entry.frame)) {
				scheduleEntryMount(entry);
			}
		}
	});
	window.addEventListener("message", (event: MessageEvent) => {
		const data = event.data as { __frAd?: boolean; tag?: string; state?: string; url?: string } | null;
		if (!data || data.__frAd !== true || !data.tag) return;
		const entry = activeSlotsByTag.get(data.tag);
		if (!entry || entry.dead) return;
		if (data.state === "open" && typeof data.url === "string") {
			const openUrl = data.url;
			void import("./stompAds").then(m => m.openAdUrl(openUrl)).catch(() => undefined);
		} else if (data.state === "playing") {
			entry.revealed = true;
			entry.slot.reveal();
		} else if (data.state === "empty" || data.state === "error") {
			disposeSlot(entry, true);
		}
	});
}

function scheduleEntryMount(entry: ActiveSlot): void {
	if (entry.dead || entry.mounted || !activeSlotsByTag.has(entry.tag)) return;
	cancelPending(entry);
	if (!isFrameActive(entry.frame)) return;

	void import("./stompAds")
		.then(({ buildAdFrameUrl, useAdStompStore }) => {
			if (entry.dead || entry.mounted || !activeSlotsByTag.has(entry.tag)) return;
			const isStompMode = useAdStompStore.getState().mode === "stomp";
			const cap = isStompMode ? MAX_SLOTS_STOMP : MAX_SLOTS_DIRECT;
			if (entry.slotOrder >= cap) {
				disposeSlot(entry, true);
				return;
			}
			const delayMs = 1500 + entry.slotOrder * (isStompMode ? STOMP_STAGGER_MS : DIRECT_STAGGER_MS);
			entry.timer = window.setTimeout(() => {
				entry.timer = null;
				if (entry.dead || entry.mounted || !activeSlotsByTag.has(entry.tag)) return;
				if (isAdFreeNow(entry.slot.url)) {
					disposeSlot(entry, true);
					return;
				}
				if (!isFrameActive(entry.frame)) return;

				const doMount = () => {
					if (entry.dead || entry.mounted || !activeSlotsByTag.has(entry.tag)) return;
					if (!isFrameActive(entry.frame) || isAdFreeNow(entry.slot.url)) return;
					const mountCreative = (url: string) => {
						if (entry.dead || entry.mounted || !activeSlotsByTag.has(entry.tag)) return;
						if (!isFrameActive(entry.frame)) return;
						entry.mounted = true;
						// Do NOT pass waitForReady: true because STomp keeps waitForReady hosts at
						// position:fixed; left:-9999px until reveal(), which prevents RevIQ's
						// IntersectionObserver from ever firing a Prebid/GPT auction. Revealing
						// on iframe load places the host in normal flow so RevIQ fills on view,
						// while explicit "empty"/"error" signals still collapse the slot cleanly.
						entry.slot.mount(url, { width: entry.slot.width, height: entry.slot.height });
					};
					const state = useAdStompStore.getState();
					if (state.mode === "stomp") {
						if (entry.slotOrder >= MAX_SLOTS_STOMP || !state.controller) {
							disposeSlot(entry, true);
							return;
						}
						const adUrl = buildAdFrameUrl({ slot: entry.revSlot, maxWidth: entry.mw, tag: entry.tag });
						void state.controller
							.route(adUrl)
							.then(mountCreative)
							.catch(() => disposeSlot(entry, true));
						return;
					}
					if (entry.slotOrder >= MAX_SLOTS_DIRECT) {
						disposeSlot(entry, true);
						return;
					}
					const params = new URLSearchParams({ slot: entry.revSlot, mw: String(entry.mw), t: entry.tag });
					mountCreative(`${window.location.origin}/_/v?${params.toString()}`);
				};

				// Gate mounting on IntersectionObserver visibility of the tab iframe before booting Prebid/GPT.
				const targetEl = entry.frame?.element;
				if (targetEl && typeof IntersectionObserver === "function") {
					const io = new IntersectionObserver(
						entries => {
							if (!entries.some(e => e.isIntersecting)) return;
							io.disconnect();
							entry.io = null;
							runWhenIdle(doMount);
						},
						{ threshold: 0.01 },
					);
					entry.io = io;
					io.observe(targetEl);
				} else {
					runWhenIdle(doMount);
				}
			}, delayMs);
		})
		.catch(() => disposeSlot(entry, true));
}

/**
 * Updates a STomp tab's active state: when a tab goes into the background, immediately
 * collapses its mounted replacement slots so inactive tabs never hold live Prebid/GPT
 * trees in memory; when it becomes active again, resumes mounting eligible slots.
 */
export function setStompFrameActive(frame: StompFrame, active: boolean): void {
	if (active) {
		activeFrames.add(frame);
		pruneStaleSlots();
		for (const entry of activeSlotsByTag.values()) {
			if (entry.frame === frame && !entry.dead && !entry.mounted) {
				scheduleEntryMount(entry);
			}
		}
		return;
	}
	activeFrames.delete(frame);
	for (const entry of activeSlotsByTag.values()) {
		if (entry.frame !== frame || entry.dead) continue;
		cancelPending(entry);
		if (entry.mounted) {
			entry.mounted = false;
			entry.revealed = false;
			try {
				entry.slot.collapse();
			} catch {
				// ignore
			}
		}
	}
}

/**
 * Cleans up every tracked replacement slot (including revealed ones) belonging to a STomp
 * frame when it navigates to a new document or unmounts, preventing AdSlotHandle and
 * MessagePort leaks across navigations.
 */
export function clearStompFrameSlots(frame: StompFrame): void {
	for (const entry of [...activeSlotsByTag.values()]) {
		if (entry.frame !== frame) continue;
		const pageKey = `${entry.slot.frameId}:${entry.slot.url}`;
		pageSlotCounts.delete(pageKey);
		pageMountedCount.delete(pageKey);
		disposeSlot(entry, Boolean(frame.element?.isConnected));
	}
	if (!frame.element?.isConnected) {
		activeFrames.delete(frame);
	}
}

/** Collapses every mounted replacement slot immediately (e.g. when the user enables Ad Blocker). */
export function collapseAllStompAdSlots(): void {
	for (const entry of [...activeSlotsByTag.values()]) {
		disposeSlot(entry, true);
	}
	pageSlotCounts.clear();
	pageMountedCount.clear();
}

export function handleStompAdSlot(slot: AdSlotHandle, frame?: StompFrame): void {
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

	const entry: ActiveSlot = {
		tag,
		slot,
		frame: frame ?? null,
		revSlot,
		mw,
		slotOrder,
		createdAt: Date.now(),
		mounted: false,
		revealed: false,
		dead: false,
		timer: null,
		io: null,
	};
	activeSlotsByTag.set(tag, entry);

	// Only mount on the currently active tab; background tabs hold 0 live replacement iframes
	// until the user actually switches to them.
	if (isFrameActive(entry.frame)) {
		scheduleEntryMount(entry);
	}
}

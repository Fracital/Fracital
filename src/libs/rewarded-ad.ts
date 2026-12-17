import { useEffect, useState } from "react";
import { create } from "zustand";
import { fetchAdConfig, sendRewardedFrameCommand, useAdStompStore } from "./stompAds";

/**
 * Rewarded ads (Google Publisher Tag, through the GPT the ad partner's tag loads), opened only when someone chooses to
 * watch one; watching earns an hour without ads.
 *
 * The ads come from the partner's own rewarded slot, which its tag requests by itself, and from a slot of our own
 * when the server names a unit (REWARDED_AD_UNIT). The page's setup script (AD_SETUP in src/server/ad-tag.ts) runs
 * before the tag and holds every rewarded ad that becomes ready, ours included: the partner's library would otherwise
 * open one by itself (on load, and again after one closes). The latest held ad is `window.__heldRewarded`, announced
 * with a `rewarded-held` event; this is the only place that opens it.
 */

interface Slot {
	addService: (service: PubAds) => Slot;
	getSlotElementId: () => string;
}

interface SlotEvent {
	slot: Slot;
	isEmpty?: boolean;
	size?: number[] | string | null;
}

interface PubAds {
	addEventListener: (type: string, listener: (event: SlotEvent) => void) => void;
	removeEventListener: (type: string, listener: (event: SlotEvent) => void) => void;
	isInitialLoadDisabled: () => boolean;
	getSlots: () => Slot[];
	refresh: (slots: Slot[]) => void;
}

interface GoogleTag {
	cmd: { push: (fn: () => void) => void };
	enums: { OutOfPageFormat: { REWARDED: unknown } };
	defineOutOfPageSlot: (path: string, format: unknown) => Slot | null;
	pubads: () => PubAds;
	enableServices: () => void;
	display: (slot: Slot) => void;
	destroySlots: (slots: Slot[]) => boolean;
}

interface HeldRewarded {
	slot: Slot;
	show: () => unknown;
	fromFrame?: boolean;
	isLive?: () => boolean;
	adOnScreen?: () => boolean;
	refresh?: () => void;
}

declare global {
	interface Window {
		googletag?: GoogleTag;
		/** The rewarded ad ready to open, held by the page's setup script (src/server/ad-tag.ts) or the proxied ad frame bridge. */
		__heldRewarded?: HeldRewarded | null;
	}
}

/** `ready`: an ad is loaded and can be offered. `showing`: it's on screen. `showingFrame`: the full-viewport proxied rewarded frame is active. */
export const useRewardedAd = create<{ ready: boolean; showing: boolean; showingFrame: boolean; frameReloads: number }>(() => ({
	ready: false,
	showing: false,
	showingFrame: false,
	frameReloads: 0,
}));

const held = () => (typeof window === "undefined" ? null : (window.__heldRewarded ?? null));
const syncReady = () => useRewardedAd.setState(state => ({ ready: !!held() && !state.showing }));
const requestFrameReload = () => useRewardedAd.setState(state => ({ frameReloads: state.frameReloads + 1 }));
if (typeof window !== "undefined") {
	let frameVisible = false;
	window.addEventListener("rewarded-held", syncReady);
	window.addEventListener("message", event => {
		const data = event.data as { __frAd?: boolean; frameId?: string; tag?: string; state?: string; seconds?: number; visible?: boolean } | null;
		const frameId = useAdStompStore.getState().frameId;
		if (!data || data.__frAd !== true || !frameId || data.frameId !== frameId || data.tag !== "rewarded") return;
		if (data.state === "rewarded-ready" && (sendRewardedFrameCommand || (event.source && typeof (event.source as Window).postMessage === "function"))) {
			const srcWin = event.source && event.source !== window && typeof (event.source as Window).postMessage === "function" ? (event.source as Window) : null;
			frameVisible = false;
			window.__heldRewarded = {
				slot: {} as Slot,
				fromFrame: true,
				isLive: () => true,
				adOnScreen: () => frameVisible,
				refresh: () => {
					if (sendRewardedFrameCommand("refresh-rewarded")) return;
					try {
						srcWin?.postMessage({ __frAdCmd: "refresh-rewarded" }, "*");
					} catch {
						// ignore
					}
				},
				show: () => {
					frameVisible = false;
					if (sendRewardedFrameCommand("show-rewarded")) return true;
					try {
						if (!srcWin) return false;
						srcWin.postMessage({ __frAdCmd: "show-rewarded" }, "*");
						return true;
					} catch {
						return false;
					}
				},
			};
			syncReady();
			return;
		}
		if (data.state === "rewarded-cleared") {
			if (window.__heldRewarded?.fromFrame) {
				window.__heldRewarded = null;
				syncReady();
			}
			return;
		}
		if (data.state === "rewarded-visible") {
			frameVisible = Boolean(data.visible);
			return;
		}
		if (!active || !active.fromFrame) return;
		if (data.state === "rewarded-granted") {
			active.earned = typeof data.seconds === "number" && data.seconds > 0 ? data.seconds : (Date.now() - active.shownAt) / 1000;
		} else if (data.state === "rewarded-closed") {
			frameVisible = false;
			const earned = active.earned > 0 ? active.earned : typeof data.seconds === "number" && data.seconds > 0 ? data.seconds : 0;
			active.done(earned);
		}
	});
	syncReady();
}

// ---- Our own slot, when the server names a unit ----

const rewardedUnit = () => fetchAdConfig().then(cfg => cfg.rewarded);

let ownSlot: Slot | null = null;

/** Requests an ad from our own unit, if there is one, so one is ready to offer (the partner's slot loads by itself). */
export async function prepareRewardedAd() {
	if (useAdStompStore.getState().mode === "stomp") return;
	if (ownSlot) return;
	const path = await rewardedUnit();
	const gt = window.googletag;
	if (!path || !gt || ownSlot) return;
	gt.cmd.push(() => {
		if (ownSlot || useAdStompStore.getState().mode === "stomp") return;
		// Null where GPT can't show the format on this page.
		const next = gt.defineOutOfPageSlot(path, gt.enums.OutOfPageFormat.REWARDED);
		if (!next) return;
		ownSlot = next;
		next.addService(gt.pubads());
		listen(gt);
		gt.enableServices();
		gt.display(next);
		if (gt.pubads().isInitialLoadDisabled()) gt.pubads().refresh([next]);
	});
}

const dropOwnSlot = () => {
	if (ownSlot) window.googletag?.destroySlots([ownSlot]);
	ownSlot = null;
};

// ---- Showing one ----

/** The slot whose ad is on screen, and what to call once it's over. */
let active: { slot: Slot; fromFrame: boolean; shownAt: number; earned: number; done: (seconds: number) => void } | null = null;
let listening = false;

const listen = (gt: GoogleTag) => {
	if (listening) return;
	listening = true;
	const ads = gt.pubads();
	ads.addEventListener("slotRenderEnded", e => {
		if (e.slot === ownSlot && e.isEmpty) dropOwnSlot(); // no ad to give
	});
	ads.addEventListener("rewardedSlotGranted", e => {
		if (active && !active.fromFrame && e.slot === active.slot) active.earned = (Date.now() - active.shownAt) / 1000;
	});
	ads.addEventListener("rewardedSlotClosed", e => {
		if (!active || active.fromFrame || e.slot !== active.slot) return;
		if (e.slot === ownSlot) dropOwnSlot();
		active.done(active.earned);
	});
};

/** Asks the partner's rewarded slot for a fresh ad when a held one expired or failed to open. */
const refreshPartnerRewarded = () => {
	const slots = (window as unknown as { av?: { slots?: Array<{ type?: string; triggerRefresh?: () => void }> } }).av?.slots;
	if (!Array.isArray(slots)) return;
	for (const s of slots) {
		if (s?.type === "rewarded" && typeof s.triggerRefresh === "function") {
			try {
				s.triggerRefresh();
			} catch {
				// Ignore partner library errors.
			}
		}
	}
};

/** Google's rewarded player: a full-viewport <ins> (or iframe) GPT adds to the page while the ad is up. */
const adOnScreen = () => {
	const width = window.innerWidth || 0;
	const height = window.innerHeight || 0;
	return [...document.querySelectorAll("ins[id^='gpt_unit_'], iframe[id^='google_ads_iframe_']")].some(el => {
		const r = el.getBoundingClientRect();
		return r.width >= width * 0.7 && r.height >= height * 0.7;
	});
};

/** Shows the ready ad. Resolves once it's closed, with how long it ran if it was earned, else 0. */
export function showRewardedAd(): Promise<number> {
	const offer = held();
	const gt = window.googletag;
	const fromFrame = Boolean(offer?.fromFrame);
	if (!offer || (!fromFrame && !gt) || useRewardedAd.getState().showing) return Promise.resolve(0);
	window.__heldRewarded = null;
	// If the held slot was already destroyed before the user clicked, request a fresh one instead of silently failing.
	const live = fromFrame ? (typeof offer.isLive === "function" ? offer.isLive() : true) : typeof gt?.pubads === "function" && gt.pubads().getSlots().includes(offer.slot);
	if (!live) {
		syncReady();
		if (fromFrame) {
			offer.refresh?.();
			requestFrameReload();
		} else {
			if (offer.slot === ownSlot) dropOwnSlot();
			refreshPartnerRewarded();
			void prepareRewardedAd();
		}
		return Promise.resolve(0);
	}
	return new Promise(resolve => {
		let seen = false;
		let gone = 0;
		const startedAt = Date.now();
		const checkVisible = () => (fromFrame ? Boolean(offer.adOnScreen?.()) : adOnScreen());
		// GPT reports the close; this is the way out without it (the slot went away, or the ad never opened).
		const watch = window.setInterval(() => {
			if (checkVisible()) {
				seen = true;
				gone = 0;
			} else if (seen ? ++gone >= 4 : Date.now() - startedAt > 10000) active?.done(active.earned);
		}, 500);
		active = {
			slot: offer.slot,
			fromFrame,
			shownAt: Date.now(),
			earned: 0,
			done: seconds => {
				window.clearInterval(watch);
				active = null;
				useRewardedAd.setState({ showing: false, showingFrame: false });
				syncReady();
				// If nothing ever opened on screen (expired creative / no-op show), or a framed ad closed without earning,
				// request a fresh rewarded ad so the button can come back instead of disappearing permanently.
				if (fromFrame) {
					if (seconds <= 0) {
						offer.refresh?.();
						if (!seen) requestFrameReload();
					}
				} else if (!seen && seconds <= 0) {
					if (offer.slot === ownSlot) dropOwnSlot();
					refreshPartnerRewarded();
					void prepareRewardedAd();
				}
				resolve(seconds);
			},
		};
		useRewardedAd.setState({ ready: false, showing: true, showingFrame: fromFrame });
		if (!fromFrame && gt) listen(gt);
		try {
			const opened = offer.show();
			if (opened === false) active.done(0);
		} catch {
			active.done(0);
		}
	});
}

// ---- The reward: an hour without ads ----

/** Named for when the reward only covered music ad breaks: an hour earned then still counts. */
const AD_FREE_KEY = "fr:music-adfree";
const REWARD_MINUTES = 60;

const readNumber = (key: string) => {
	try {
		return Number(localStorage.getItem(key)) || 0;
	} catch {
		return 0;
	}
};

/** `until`: no ads until this time. */
export const useAdFree = create<{ until: number }>(() => ({ until: typeof window === "undefined" ? 0 : readNumber(AD_FREE_KEY) }));

export const adFreeNow = () => useAdFree.getState().until > Date.now();

/** Whether an earned hour without ads is running; renders again when it runs out. */
export function useAdFreeNow(): boolean {
	const until = useAdFree(state => state.until);
	const [, recheck] = useState(0);
	useEffect(() => {
		const left = until - Date.now();
		if (left <= 0) return;
		const timer = window.setTimeout(() => recheck(n => n + 1), left + 50);
		return () => window.clearTimeout(timer);
	}, [until]);
	return until > Date.now();
}

/** Grants an hour without ads (called after a rewarded ad completes). */
export function grantAdFreeHour(): void {
	const until = Date.now() + REWARD_MINUTES * 60_000;
	try {
		localStorage.setItem(AD_FREE_KEY, String(until));
	} catch {
		// Storage blocked: the hour lasts this visit.
	}
	useAdFree.setState({ until });
}

/** Shows one rewarded ad for an hour without ads. Resolves true once earned. */
export async function watchRewardedAd(): Promise<boolean> {
	const seconds = await showRewardedAd();
	if (seconds <= 0) return false;
	grantAdFreeHour();
	return true;
}

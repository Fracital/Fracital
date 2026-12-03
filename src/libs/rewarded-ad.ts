import { useEffect, useState } from "react";
import { create } from "zustand";
import { cryptoFetch } from "./api-crypto-fetch";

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

declare global {
	interface Window {
		googletag?: GoogleTag;
		/** The rewarded ad ready to open, held by the page's setup script (src/server/ad-tag.ts). */
		__heldRewarded?: { slot: Slot; show: () => unknown } | null;
	}
}

/** `ready`: an ad is loaded and can be offered. `showing`: it's on screen. */
export const useRewardedAd = create<{ ready: boolean; showing: boolean }>(() => ({ ready: false, showing: false }));

const held = () => (typeof window === "undefined" ? null : (window.__heldRewarded ?? null));
const syncReady = () => useRewardedAd.setState(state => ({ ready: !!held() && !state.showing }));
if (typeof window !== "undefined") {
	window.addEventListener("rewarded-held", syncReady);
	syncReady();
}

// ---- Our own slot, when the server names a unit ----

let unit: Promise<string | null> | null = null;
const rewardedUnit = () => {
	unit ??= cryptoFetch("/api/v/cfg")
		.then(res => (res.ok ? res.json() : null))
		.then((data: { rewarded?: unknown } | null) => (typeof data?.rewarded === "string" && data.rewarded ? data.rewarded : null))
		.catch(() => {
			unit = null; // try again next time
			return null;
		});
	return unit;
};

let ownSlot: Slot | null = null;

/** Requests an ad from our own unit, if there is one, so one is ready to offer (the partner's slot loads by itself). */
export async function prepareRewardedAd() {
	if (ownSlot) return;
	const path = await rewardedUnit();
	const gt = window.googletag;
	if (!path || !gt || ownSlot) return;
	gt.cmd.push(() => {
		if (ownSlot) return;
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
let active: { slot: Slot; shownAt: number; earned: number; done: (seconds: number) => void } | null = null;
let listening = false;

const listen = (gt: GoogleTag) => {
	if (listening) return;
	listening = true;
	const ads = gt.pubads();
	ads.addEventListener("slotRenderEnded", e => {
		if (e.slot === ownSlot && e.isEmpty) dropOwnSlot(); // no ad to give
	});
	ads.addEventListener("rewardedSlotGranted", e => {
		if (active && e.slot === active.slot) active.earned = (Date.now() - active.shownAt) / 1000;
	});
	ads.addEventListener("rewardedSlotClosed", e => {
		if (!active || e.slot !== active.slot) return;
		if (e.slot === ownSlot) dropOwnSlot();
		active.done(active.earned);
	});
};

/** Google's rewarded player: a full-viewport <ins> GPT adds to the page while the ad is up. */
const adOnScreen = () => {
	const height = window.innerHeight || 0;
	return [...document.querySelectorAll("ins[id^='gpt_unit_']")].some(el => {
		const r = el.getBoundingClientRect();
		return r.width > 0 && r.height >= height * 0.8;
	});
};

/** Shows the ready ad. Resolves once it's closed, with how long it ran if it was earned, else 0. */
export function showRewardedAd(): Promise<number> {
	const offer = held();
	const gt = window.googletag;
	if (!offer || !gt || useRewardedAd.getState().showing) return Promise.resolve(0);
	window.__heldRewarded = null;
	return new Promise(resolve => {
		let seen = false;
		let gone = 0;
		const startedAt = Date.now();
		// GPT reports the close; this is the way out without it (the slot went away, or the ad never opened).
		const watch = window.setInterval(() => {
			if (adOnScreen()) {
				seen = true;
				gone = 0;
			} else if (seen ? ++gone >= 3 : Date.now() - startedAt > 4000) active?.done(active.earned);
		}, 500);
		active = {
			slot: offer.slot,
			shownAt: Date.now(),
			earned: 0,
			done: seconds => {
				window.clearInterval(watch);
				active = null;
				useRewardedAd.setState({ showing: false });
				syncReady();
				resolve(seconds);
			},
		};
		useRewardedAd.setState({ ready: false, showing: true });
		listen(gt);
		try {
			offer.show();
		} catch {
			active.done(0);
		}
	});
}

// ---- The reward: an hour without ads ----

/** Named for when the reward only covered music ad breaks: an hour earned then still counts. */
const AD_FREE_KEY = "fr:music-adfree";
const REWARD_MINUTES = 60;
/** A rewarded ad at least this long earns the hour by itself; a shorter one needs a second. */
const LONG_AD_SECONDS = 30;
const MAX_REWARD_ADS = 2;

const readNumber = (key: string) => {
	try {
		return Number(localStorage.getItem(key)) || 0;
	} catch {
		return 0;
	}
};

/** `until`: no ads until this time. `ads`: short rewarded ads watched toward the next hour. */
export const useAdFree = create<{ until: number; ads: number }>(() => ({ until: typeof window === "undefined" ? 0 : readNumber(AD_FREE_KEY), ads: 0 }));
let rewardSeconds = 0;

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
	rewardSeconds = 0;
	useAdFree.setState({ until, ads: 0 });
}

/** Shows a rewarded ad toward an hour without ads: one long ad or two short ones earn it. Resolves true once earned. */
export async function watchRewardedAd(): Promise<boolean> {
	const seconds = await showRewardedAd();
	if (seconds <= 0) return false;
	const ads = useAdFree.getState().ads + 1;
	rewardSeconds += seconds;
	if (ads < MAX_REWARD_ADS && rewardSeconds < LONG_AD_SECONDS) {
		useAdFree.setState({ ads });
		return false;
	}
	grantAdFreeHour();
	return true;
}

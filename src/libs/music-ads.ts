import { create } from "zustand";
import { isKnownPremium } from "../components/AdBanner";
import { useMusicStore, usePlaybackStore } from "../store";
import { trackArtists } from "./trackLinks";
import type { Track } from "../types";
import { pause, play, setPlayGate } from "./playback";
import { adFreeNow, prepareRewardedAd, useRewardedAd, watchRewardedAd } from "./rewarded-ad";

/**
 * Ad breaks in music, between songs. After every BREAK_EVERY_MINUTES of listening the next song
 * waits up to BREAK_SECONDS while the video slot shows (less if nothing fills it); the rest of the
 * site stays usable. Listeners can choose to watch rewarded ads (one long one, or two short ones)
 * for an hour without ads, breaks included (rewarded-ad.ts). Premium accounts never get breaks.
 */

const BREAK_EVERY_MINUTES = 30;
export const BREAK_SECONDS = 15;
/** A break whose slot is still empty after this long ends at once. */
export const EMPTY_SLOT_SECONDS = 5;

const hash = (s: string) => {
	let h1 = 0xdeadbeef;
	let h2 = 0x41c6ce57;
	for (let i = 0; i < s.length; i++) {
		const ch = s.charCodeAt(i);
		h1 = Math.imul(h1 ^ ch, 2654435761);
		h2 = Math.imul(h2 ^ ch, 1597334677);
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
};

const QUIET_CREDITS = new Set(["1b4b3wc3tba", "fezlmt21f6"]);
const creditNames = (credit: string) =>
	credit
		.toLowerCase()
		.split(/\s*(?:,|&|\+|\/|;|\bfeat\.?|\bft\.?|\bfeaturing\b|\bwith\b|\bx\b|\band\b)\s*/)
		.map(name => name.trim())
		.filter(Boolean);
const isQuietTrack = (track: Track | null | undefined) => !!track && trackArtists(track).some(credit => creditNames(credit).some(name => QUIET_CREDITS.has(hash(name))));

const LISTENED_KEY = "fr:music-listened";

const readNumber = (key: string) => {
	try {
		return Number(localStorage.getItem(key)) || 0;
	} catch {
		return 0;
	}
};
const writeNumber = (key: string, value: number) => {
	try {
		localStorage.setItem(key, String(value));
	} catch {
		// Storage blocked: the count only lasts this visit.
	}
};

interface MusicAdsState {
	/** When the current break ends; 0 when there's none. */
	breakUntil: number;
}

export const useMusicAds = create<MusicAdsState>(() => ({ breakUntil: 0 }));

/** Seconds listened since the last break. */
let listened = readNumber(LISTENED_KEY);
/** Breaks only follow music played this visit, never a song restored on load. */
let playedThisVisit = false;
let breakTimer = 0;

const adFree = () => isKnownPremium() || adFreeNow();
const inBreak = () => useMusicAds.getState().breakUntil > 0;

setPlayGate(() => inBreak() || useRewardedAd.getState().showing);

let listenTimer = 0;
const syncListenTimer = (playing: boolean) => {
	if (playing && !listenTimer) {
		listenTimer = window.setInterval(() => {
			if (!usePlaybackStore.getState().isPlaying || adFree() || isQuietTrack(useMusicStore.getState().currentTrack)) return;
			if (!playedThisVisit) {
				playedThisVisit = true;
				void prepareRewardedAd();
			}
			listened += 1;
			if (listened % 10 === 0) writeNumber(LISTENED_KEY, listened);
		}, 1000);
	} else if (!playing && listenTimer) {
		window.clearInterval(listenTimer);
		listenTimer = 0;
	}
};
usePlaybackStore.subscribe(state => syncListenTimer(state.isPlaying));
syncListenTimer(usePlaybackStore.getState().isPlaying);

/** Called as a new song loads. True means a break is on and the song must wait for it. */
export function adBreakDue(): boolean {
	if (isQuietTrack(useMusicStore.getState().currentTrack)) {
		endAdBreak();
		return false;
	}
	if (inBreak()) return true;
	if (!playedThisVisit || adFree() || listened < BREAK_EVERY_MINUTES * 60) return false;
	listened = 0;
	writeNumber(LISTENED_KEY, 0);
	useMusicAds.setState({ breakUntil: Date.now() + BREAK_SECONDS * 1000 });
	window.clearTimeout(breakTimer);
	breakTimer = window.setTimeout(endAdBreak, BREAK_SECONDS * 1000);
	pause();
	void prepareRewardedAd();
	return true;
}

/** Ends the break and plays the song that was waiting. */
export function endAdBreak() {
	window.clearTimeout(breakTimer);
	if (!inBreak()) return;
	useMusicAds.setState({ breakUntil: 0 });
	if (useMusicStore.getState().currentTrack) void play().catch(() => {});
}

/** Cancels any active break without resuming playback (used when the queue is cleared). */
export function cancelAdBreak() {
	window.clearTimeout(breakTimer);
	if (inBreak()) useMusicAds.setState({ breakUntil: 0 });
}

/** Shows a rewarded ad toward an hour without ads (breaks included). Music waits while it plays. */
export async function watchForAdFree() {
	const breaking = inBreak();
	const wasPlaying = usePlaybackStore.getState().isPlaying;
	window.clearTimeout(breakTimer);
	pause();
	if (await watchRewardedAd()) {
		listened = 0;
		writeNumber(LISTENED_KEY, 0);
	}
	if (!adFree()) void prepareRewardedAd();
	// The break may have been ended while the ad was up (its empty-slot check): the song it held still plays now.
	window.clearTimeout(breakTimer);
	if (inBreak()) useMusicAds.setState({ breakUntil: 0 });
	if ((breaking || wasPlaying) && useMusicStore.getState().currentTrack) void play().catch(() => {});
}

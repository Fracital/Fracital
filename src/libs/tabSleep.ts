import { usePanelsStore, useSettingsStore, useTabAudioStore, useTabLoadingStore, useTabSleepStore, useTabsStore } from "../store";
import { TAB_VIEW_SETTING, tabSleepMinutes } from "../types";
import { IS_LOW_SPEC } from "./device";

/** How often the background tabs are looked at; a tab sleeps within this long of its time running out. */
const CHECK_MS = IS_LOW_SPEC ? 15_000 : 30_000;
/** Hard cap on simultaneous awake background web tabs on 2-4 core / <=4 GB Chromebooks (audible tabs stay awake). */
const MAX_AWAKE_BG_TABS_LOW_SPEC = 1;

const isWebTab = (url: string) => !url.includes("about:");

/**
 * Puts web tabs to sleep after they've been in the background for the minutes set in Settings (tab-sleep-minutes):
 * their page unloads, so it stops using memory and running scripts on the app's thread, and loads again, on the
 * page it was showing, when the tab is opened. A tab playing sound stays awake, and nothing sleeps while the tab
 * view is open (its cards show the live pages). On low-spec Chromebooks, also caps simultaneous awake background
 * web tabs so multiple heavy proxied pages never OOM or lock up the shared renderer thread. Returns a stop function.
 */
export const startTabSleep = () => {
	/** When each background tab last went into the background. */
	const hiddenSince = new Map<string, number>();

	const sleepTab = (tab: ReturnType<typeof useTabsStore.getState>["tabs"][number]) => {
		const store = useTabsStore.getState();
		// Asleep first, so the frame is gone before the url moves (a live frame would navigate to it).
		useTabSleepStore.getState().setAsleep(tab.id, true);
		useTabLoadingStore.getState().setLoading(tab.id, false);
		// It wakes on the page it was showing: `url` is where it was sent, and the page may have moved since.
		const entry = store.getHistory(tab.id)?.[store.getHistoryIndex(tab.id)];
		const latest = [entry?.url, tab.displayUrl].find(u => u && /^https?:/i.test(u));
		if (latest && latest !== tab.url) store.updateTab(tab.id, { url: latest });
	};

	const enforceLowSpecCap = () => {
		if (!IS_LOW_SPEC) return;
		const store = useTabsStore.getState();
		if (store.tabs.length <= MAX_AWAKE_BG_TABS_LOW_SPEC + 1) return;
		const settings = useSettingsStore.getState().settings;
		if (!tabSleepMinutes(settings)) return;
		if (settings[TAB_VIEW_SETTING] === true && usePanelsStore.getState().tabViewOpen) return;
		const { asleep } = useTabSleepStore.getState();
		const { audible } = useTabAudioStore.getState();
		const awakeBg = store.tabs.filter(tab => !tab.current && !asleep[tab.id] && !audible[tab.id] && isWebTab(tab.url)).sort((a, b) => (hiddenSince.get(a.id) ?? 0) - (hiddenSince.get(b.id) ?? 0));
		while (awakeBg.length > MAX_AWAKE_BG_TABS_LOW_SPEC) {
			const oldest = awakeBg.shift();
			if (oldest) sleepTab(oldest);
		}
	};

	let lastFollowSig = "";
	const follow = () => {
		const { tabs } = useTabsStore.getState();
		// Skip full scans when only a tab's title/favicon/history changed (not tab set or active tab).
		let sig = "";
		for (const tab of tabs) sig += `${tab.id}:${tab.current ? 1 : 0},`;
		if (sig === lastFollowSig) return;
		lastFollowSig = sig;
		const sleep = useTabSleepStore.getState();
		const now = Date.now();
		const open = new Set<string>();
		for (const tab of tabs) {
			open.add(tab.id);
			if (tab.current) {
				hiddenSince.delete(tab.id);
				sleep.setAsleep(tab.id, false);
			} else if (!hiddenSince.has(tab.id)) hiddenSince.set(tab.id, now);
		}
		for (const id of hiddenSince.keys()) if (!open.has(id)) hiddenSince.delete(id);
		enforceLowSpecCap();
	};

	const check = () => {
		const minutes = tabSleepMinutes(useSettingsStore.getState().settings);
		if (!minutes) return;
		if (useSettingsStore.getState().settings[TAB_VIEW_SETTING] === true && usePanelsStore.getState().tabViewOpen) return;
		const cutoff = Date.now() - minutes * 60_000;
		const store = useTabsStore.getState();
		const { asleep } = useTabSleepStore.getState();
		const { audible } = useTabAudioStore.getState();
		for (const tab of store.tabs) {
			if (tab.current || asleep[tab.id] || audible[tab.id] || !isWebTab(tab.url)) continue;
			const since = hiddenSince.get(tab.id);
			if (since === undefined || since > cutoff) continue;
			sleepTab(tab);
		}
		enforceLowSpecCap();
	};

	follow();
	const unsubscribe = useTabsStore.subscribe(follow);
	const timer = window.setInterval(check, CHECK_MS);
	return () => {
		unsubscribe();
		window.clearInterval(timer);
	};
};

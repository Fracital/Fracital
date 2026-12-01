import { usePanelsStore, useSettingsStore, useTabAudioStore, useTabLoadingStore, useTabSleepStore, useTabsStore } from "../store";
import { TAB_VIEW_SETTING, tabSleepMinutes } from "../types";

/** How often the background tabs are looked at; a tab sleeps within this long of its time running out. */
const CHECK_MS = 30_000;

const isWebTab = (url: string) => !url.includes("about:");

/**
 * Puts web tabs to sleep after they've been in the background for the minutes set in Settings (tab-sleep-minutes):
 * their page unloads, so it stops using memory and running scripts on the app's thread, and loads again, on the
 * page it was showing, when the tab is opened. A tab playing sound stays awake, and nothing sleeps while the tab
 * view is open (its cards show the live pages). Returns a stop function.
 */
export const startTabSleep = () => {
	/** When each background tab last went into the background. */
	const hiddenSince = new Map<string, number>();

	const follow = () => {
		const { tabs } = useTabsStore.getState();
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
	};

	const check = () => {
		const minutes = tabSleepMinutes(useSettingsStore.getState().settings);
		if (!minutes) return;
		if (useSettingsStore.getState().settings[TAB_VIEW_SETTING] === true && usePanelsStore.getState().tabViewOpen) return;
		const cutoff = Date.now() - minutes * 60_000;
		const store = useTabsStore.getState();
		const { asleep, setAsleep } = useTabSleepStore.getState();
		const { audible } = useTabAudioStore.getState();
		for (const tab of store.tabs) {
			if (tab.current || asleep[tab.id] || audible[tab.id] || !isWebTab(tab.url)) continue;
			const since = hiddenSince.get(tab.id);
			if (since === undefined || since > cutoff) continue;
			// Asleep first, so the frame is gone before the url moves (a live frame would navigate to it).
			setAsleep(tab.id, true);
			useTabLoadingStore.getState().setLoading(tab.id, false);
			// It wakes on the page it was showing: `url` is where it was sent, and the page may have moved since.
			const entry = store.getHistory(tab.id)?.[store.getHistoryIndex(tab.id)];
			const latest = [entry?.url, tab.displayUrl].find(u => u && /^https?:/i.test(u));
			if (latest && latest !== tab.url) store.updateTab(tab.id, { url: latest });
		}
	};

	follow();
	const unsubscribe = useTabsStore.subscribe(follow);
	const timer = window.setInterval(check, CHECK_MS);
	return () => {
		unsubscribe();
		window.clearInterval(timer);
	};
};

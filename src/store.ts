import { createId } from "@paralleldrive/cuid2";
import { create } from "zustand";
import type { TabProps } from "./components/Tab";
import { normalizeAboutUrl } from "./libs/aboutAlias";
import { bootSettings, readBootLayout, writeBootLayout } from "./libs/bootCache";
import { recordVisit } from "./libs/browsingHistory";
import { clampRatio, createEmptySplitSlot, defaultPresetForCount, isEmptySplitSlot, MAX_SPLIT_TILES, normalizePreset, sanitizeSplits, type SplitGroup, type SplitPreset } from "./libs/splitLayout";
import { GROUPS_ON_TOP_SETTING, type Track } from "./types";
import { normalizePath } from "./views/Files/pathUtils";

/** A name for a new group: one past the highest "Group N" there is, so closing one never repeats a name. */
export const nextGroupName = (groups: { name: string }[]) => {
	const highest = Math.max(0, ...groups.map(group => Number(/^Group (\d+)$/.exec(group.name)?.[1] ?? 0)));
	return `Group ${highest + 1}`;
};

const HORIZONTAL_TABS_OPEN_KEY = "fracital:horizontal-tabs-open";
const SIDE_TABS_OPEN_KEY = "fracital:side-tabs-open";
const readHorizontalTabsOpen = (): boolean => {
	try {
		return typeof window === "undefined" ? true : localStorage.getItem(HORIZONTAL_TABS_OPEN_KEY) !== "0";
	} catch {
		return true;
	}
};
const readSideTabsOpen = (): boolean => {
	try {
		return typeof window === "undefined" ? true : localStorage.getItem(SIDE_TABS_OPEN_KEY) !== "0";
	} catch {
		return true;
	}
};

export const usePanelsStore = create<{
	panelsOpen: boolean;
	current: "tabs" | "quickplayer";
	setCurrent: (panel: "tabs" | "quickplayer") => void;
	setPanelsOpen: (open: boolean) => void;
	/** The tab view (opened from the top bar), which holds the tabs while the tab view setting is on. */
	tabViewOpen: boolean;
	setTabViewOpen: (open: boolean) => void;
	/** Whether the top/bottom horizontal tab bar is shown (toggled from the shell bar or shortcut). */
	horizontalTabsOpen: boolean;
	setHorizontalTabsOpen: (open: boolean) => void;
	/** Whether the left/right compact tab rail is shown on smaller screens (toggled from the shell bar). */
	sideTabsOpen: boolean;
	setSideTabsOpen: (open: boolean) => void;
	/** Tab currently being dragged from the sidebar/strip so tiled viewports can show drop overlays over iframes. */
	draggingTabId: string | null;
	setDraggingTabId: (id: string | null) => void;
	/** Empty split slot currently showing the interactive tab picker & live page previews. */
	activeEmptySlotId: string | null;
	setActiveEmptySlotId: (slotId: string | null) => void;
	/** Pending tab dropped onto a split group in the tab list, awaiting user choice of which tile slot to place it in. */
	pendingSplitPlacement: { splitId: string; tabId: string } | null;
	setPendingSplitPlacement: (pending: { splitId: string; tabId: string } | null) => void;
}>()(set => ({
	panelsOpen: false,
	current: "tabs",
	setCurrent: (panel: "tabs" | "quickplayer") => set({ current: panel }),
	setPanelsOpen: (open: boolean) => set({ panelsOpen: open }),
	tabViewOpen: false,
	setTabViewOpen: (open: boolean) => set({ tabViewOpen: open }),
	horizontalTabsOpen: readHorizontalTabsOpen(),
	setHorizontalTabsOpen: (open: boolean) => {
		try {
			localStorage.setItem(HORIZONTAL_TABS_OPEN_KEY, open ? "1" : "0");
		} catch {}
		set({ horizontalTabsOpen: open });
	},
	sideTabsOpen: readSideTabsOpen(),
	setSideTabsOpen: (open: boolean) => {
		try {
			localStorage.setItem(SIDE_TABS_OPEN_KEY, open ? "1" : "0");
		} catch {}
		set({ sideTabsOpen: open });
	},
	draggingTabId: null,
	setDraggingTabId: (id: string | null) => set(state => (state.draggingTabId === id ? state : { draggingTabId: id })),
	activeEmptySlotId: null,
	setActiveEmptySlotId: (slotId: string | null) => set(state => (state.activeEmptySlotId === slotId ? state : { activeEmptySlotId: slotId })),
	pendingSplitPlacement: null,
	setPendingSplitPlacement: pending => set({ pendingSplitPlacement: pending }),
}));

// Kept apart from the tabs store so loading state is never persisted with saved tabs.
export const useTabLoadingStore = create<{
	loading: Record<string, true>;
	setLoading: (id: string, loading: boolean) => void;
}>()(set => ({
	loading: {},
	setLoading: (id, loading) =>
		set(state => {
			if (Boolean(state.loading[id]) === loading) return state;
			const next = { ...state.loading };
			if (loading) next[id] = true;
			else delete next[id];
			return { loading: next };
		}),
}));

const setFlag = (flags: Record<string, true>, id: string, on: boolean) => {
	if (Boolean(flags[id]) === on) return flags;
	const next = { ...flags };
	if (on) next[id] = true;
	else delete next[id];
	return next;
};

/** Web tabs that are asleep: their page is unloaded until the tab is opened again (libs/tabSleep.ts). Never persisted. */
export const useTabSleepStore = create<{
	asleep: Record<string, true>;
	setAsleep: (id: string, asleep: boolean) => void;
}>()(set => ({
	asleep: {},
	setAsleep: (id, asleep) => set(state => (Boolean(state.asleep[id]) === asleep ? state : { asleep: setFlag(state.asleep, id, asleep) })),
}));

/** Web tabs whose page is playing sound, and the ones the user muted from the tab strip. */
export const useTabAudioStore = create<{
	audible: Record<string, true>;
	muted: Record<string, true>;
	setAudible: (id: string, audible: boolean) => void;
	toggleMuted: (id: string) => void;
	clear: (id: string) => void;
}>()(set => ({
	audible: {},
	muted: {},
	setAudible: (id, audible) => set(state => (Boolean(state.audible[id]) === audible ? state : { audible: setFlag(state.audible, id, audible) })),
	toggleMuted: id => set(state => ({ muted: setFlag(state.muted, id, !state.muted[id]) })),
	clear: id => set(state => ({ audible: setFlag(state.audible, id, false), muted: setFlag(state.muted, id, false) })),
}));

const normalizeTabChanges = (rawChanges: Partial<TabProps>): Partial<TabProps> => {
	const changes = { ...rawChanges };
	if ("url" in changes) changes.url = normalizeAboutUrl(changes.url);
	if ("displayUrl" in changes) changes.displayUrl = normalizeAboutUrl(changes.displayUrl);
	return changes;
};

const baseId = createId();

/*
 * The top level of the tab list: groups and tabs in no group, in one order, so a loose tab can sit between groups.
 * `layout` holds their keys ("g:<group id>", "t:<tab id>"). The tabs inside a group keep the `tabs` array's order.
 * The actions below keep it in step; topLevel() repairs whatever they missed (a saved list from before, a tab added
 * some other way), so nothing goes missing from the list.
 */
export type TopItem = { kind: "group"; id: string } | { kind: "tab"; id: string };
export const groupKey = (id: string) => `g:${id}`;
export const tabKey = (id: string) => `t:${id}`;

type LayoutState = { tabs: TabProps[]; groups: { id: string }[]; layout: string[] };

/** The layout with anything stale dropped and anything missing added at the end (groups, then loose tabs in `tabs` order). */
export const fixLayout = ({ tabs, groups, layout }: LayoutState): string[] => {
	const valid = new Set([...groups.map(group => groupKey(group.id)), ...tabs.filter(tab => !tab.groupId || !groups.some(group => group.id === tab.groupId)).map(tab => tabKey(tab.id))]);
	const seen = new Set<string>();
	const kept = layout.filter(key => valid.has(key) && !seen.has(key) && seen.add(key));
	for (const key of valid) if (!seen.has(key)) kept.push(key);
	return kept;
};

/** "Keep groups on top": groups show first, then the loose tabs, each in their own order from the layout. */
const groupsOnTop = () => useSettingsStore.getState().settings[GROUPS_ON_TOP_SETTING] === true;

/** The layout as shown: as it is, or with the groups first when they're kept on top. */
const shownLayout = (state: LayoutState) => {
	const layout = fixLayout(state);
	return groupsOnTop() ? [...layout.filter(key => key.startsWith("g:")), ...layout.filter(key => key.startsWith("t:"))] : layout;
};

/**
 * With groups kept on top, an order taken from the screen (groups first) only says how the groups go among
 * themselves and the loose tabs among themselves: they fill the layout's group places and tab places in that order,
 * so the mixed order comes back unchanged when the option is turned off.
 */
const keepPlaces = (layout: string[], order: string[]) => {
	const groups = order.filter(key => key.startsWith("g:"));
	const loose = order.filter(key => key.startsWith("t:"));
	return layout.map(key => (key.startsWith("g:") ? (groups.shift() ?? key) : (loose.shift() ?? key)));
};

/** The top level in the order shown: each group, and each tab in no group. */
export const topLevel = (state: LayoutState): TopItem[] => shownLayout(state).map(key => ({ kind: key.startsWith("g:") ? "group" : "tab", id: key.slice(2) }));

/** Every tab in the order the list shows them: each group's tabs where the group stands, loose tabs where they stand. */
export const tabsInOrder = (state: LayoutState): TabProps[] => topLevel(state).flatMap(item => (item.kind === "group" ? state.tabs.filter(tab => tab.groupId === item.id) : state.tabs.filter(tab => tab.id === item.id)));

/** `key` moved to `index` (counted without it); appended when the index is past the end. */
const placeKey = (layout: string[], key: string, index: number) => {
	const rest = layout.filter(k => k !== key);
	rest.splice(Math.max(0, Math.min(index, rest.length)), 0, key);
	return rest;
};

/** How many back/forward entries a tab keeps; the oldest go first. */
const MAX_TAB_HISTORY = 50;
/** How many recently closed tabs can be reopened with Ctrl+Shift+T / Alt+Shift+T. */
const MAX_CLOSED_TABS = 25;

export interface ClosedTabEntry {
	title: string;
	url: string;
	displayUrl: string;
	icon?: TabProps["icon"];
	groupId?: string;
	tabIndex: number;
	layoutIndex: number;
	history?: { url: string; title: string; icon?: string; displayUrl?: string }[];
	historyIndex?: number;
}

export const useTabsStore = create<{
	tabs: TabProps[];
	closedTabs: ClosedTabEntry[];
	groups: { id: string; name: string; icon?: string; accent?: string }[];
	setCurrentTab: (id: string | null) => void;
	tabsOpen: boolean;
	newTab: (props: TabProps) => void;
	closeTab: (id: string) => void;
	/** Re-opens the most recently closed tab (with its history and position) and focuses it. */
	reopenTab: () => boolean;
	updateTab: (id: string, changes: Partial<TabProps>) => void;
	navigateTab: (id: string, changes: Partial<TabProps>) => void;
	refreshTab: (id: string) => void;
	getHistory: (id: string) => { url: string; title: string; icon?: string; displayUrl?: string }[] | null;
	setHistory: (id: string, history: { url: string; title: string; icon?: string; displayUrl?: string }[]) => void;
	getHistoryIndex: (id: string) => number;
	setHistoryIndex: (id: string, index: number) => void;
	pushHistory: (id: string, entry: { url: string; title: string; icon?: string; displayUrl?: string }) => void;
	/** Rewrites the current entry in place: the page replaced its URL (history.replaceState) or changed its title. */
	replaceHistory: (id: string, entry: { url: string; title: string; icon?: string; displayUrl?: string }) => void;
	newGroup: (id: string | null, name: string, icon?: string) => void;
	addTabToGroup: (groupId: string, tab: TabProps) => void;
	moveTabRelative: (draggedId: string, targetId: string, placeBefore: boolean) => void;
	closeGroup: (id: string) => void;
	updateGroup: (id: string, changes: Partial<{ id: string; name: string; icon?: string; accent?: string }>) => void;
	/** Whether the user has put the groups in their own order (the tab view then keeps it instead of sorting by size). */
	groupsOrdered: boolean;
	/** Puts the groups in this order (by id; any not listed keep their place at the end) and marks it as the user's. */
	reorderGroups: (ids: string[]) => void;
	/** The top level's order: group and loose tab keys (see `layout` above). */
	layout: string[];
	/** Sets the top level's order as shown: these keys first, in this order, then any not listed in their old order. */
	setTopOrder: (keys: string[]) => void;
	/** Takes a tab out of any group and puts it at `index` of the top level as shown (counted without it; past the end = last). */
	placeLoose: (tabId: string, index: number) => void;
	/** Persistent split groups (each holds 2..4 tab IDs rendered simultaneously when any member is focused). */
	splits: SplitGroup[];
	/** Tiles `tabIdB` with `tabIdA` (joins `tabIdA`'s split if it has room, otherwise creates a new split) and focuses `tabIdB`. */
	splitTabs: (tabIdA: string, tabIdB: string, preset?: SplitPreset) => void;
	/** Opens a split slot alongside the currently focused tab asking the user which tab should fill it. */
	openSplitSlot: (preset?: SplitPreset) => void;
	/** Places an existing open tab into an empty split slot and focuses it. */
	fillSplitSlot: (splitId: string, slotId: string, tabId: string) => void;
	/** Opens a fresh tab (defaults to about:newtab) directly inside an empty split slot. */
	fillSplitSlotWithNewTab: (splitId: string, slotId: string, init?: { title?: string; url?: string; icon?: TabProps["icon"] }) => void;
	/** Dismisses an empty split slot, dissolving the split if fewer than 2 tiles remain. */
	dismissSplitSlot: (splitId: string, slotId: string) => void;
	/** Changes how many tile slots (2, 3, or 4) a split group has, appending empty slots or trimming trailing ones. */
	setSplitTileCount: (splitId: string, count: 2 | 3 | 4) => void;
	/** Drops a dragged tab onto a specific tile slot (fills if empty, swaps if already in the split, or replaces). */
	dropTabOnSplitSlot: (splitId: string, slotIndex: number, draggedTabId: string) => void;
	/** Opens a fresh tab directly into a specific tile slot without exiting split view. */
	replaceSplitSlotWithNewTab: (splitId: string, slotIndex: number, init?: { title?: string; url?: string; icon?: TabProps["icon"] }) => void;
	/** Creates a fresh New Tab and tiles it alongside the currently focused tab (or adds to the current split if < 4 tiles). */
	splitCurrentWithNewTab: (preset?: SplitPreset) => void;
	/** Removes one tab from its split group (dissolving the split if fewer than 2 remain). */
	removeTabFromSplit: (tabId: string) => void;
	/** Dissolves an entire split group without closing its tabs. */
	unsplitGroup: (splitId: string) => void;
	/** Changes a split group's layout preset and resets its divider ratios. */
	setSplitPreset: (splitId: string, preset: SplitPreset) => void;
	/** Updates a split group's draggable divider ratios. */
	setSplitRatios: (splitId: string, ratios: Partial<{ splitX: number; splitY: number; splitX2: number }>) => void;
	/** Swaps two tile slots inside a split group. */
	swapSplitTiles: (splitId: string, fromIdx: number, toIdx: number) => void;
	/** Rotates tile slots forward by one inside a split group. */
	rotateSplitTiles: (splitId: string) => void;
}>()((set, get) => ({
	groups: [],
	closedTabs: [],
	splits: [],
	layout: [tabKey(baseId)],
	groupsOrdered: false,
	tabs: [
		{
			id: baseId,
			title: "New Tab",
			url: "about:newtab",
			current: true,
			displayUrl: "about:newtab",
			index: 0,
			history: [{ url: "about:newtab", title: "New Tab", displayUrl: "about:newtab" }] as any,
			historyIndex: 0,
		},
	],
	setCurrentTab: (id: string | null) =>
		set(state => {
			let changed = false;
			const tabs = state.tabs.map(t => {
				const next = t.id === id;
				if (t.current === next) return t;
				changed = true;
				return { ...t, current: next };
			});
			return changed ? { tabs } : state;
		}),
	tabsOpen: false,
	newTab: (rawProps: TabProps) => {
		const props = { ...rawProps, url: normalizeAboutUrl(rawProps.url), displayUrl: normalizeAboutUrl(rawProps.displayUrl) };
		const id = props.id ?? createId();
		const initialHistory = [
			{
				url: props.url,
				title: props.title,
				icon: typeof props.icon === "string" ? props.icon : undefined,
				displayUrl: props.displayUrl,
			},
		] as any;
		const tabWithId: TabProps = { ...props, id, current: true, history: initialHistory, historyIndex: 0 } as TabProps;
		set(state => ({
			tabs: state.tabs.map(tab => (tab.current ? { ...tab, current: false } : tab)).concat(tabWithId as TabProps & { current: boolean }),
			// A new loose tab goes last; one opened into a group goes there.
			layout: tabWithId.groupId ? state.layout : [...state.layout.filter(key => key !== tabKey(id)), tabKey(id)],
		}));
	},
	closeTab: (id: string) => {
		useTabLoadingStore.getState().setLoading(id, false);
		useTabAudioStore.getState().clear(id);
		useTabSleepStore.getState().setAsleep(id, false);
		set(state => {
			const closingIndex = state.tabs.findIndex(tab => tab.id === id);
			const closing = closingIndex === -1 ? null : state.tabs[closingIndex];
			const filteredTabs = state.tabs.filter(tab => tab.id !== id);
			const closingSplit = state.splits.find(s => s.tabIds.includes(id));
			const nextSplits = state.splits
				.map(s => {
					if (!s.tabIds.includes(id)) return s;
					const remaining = s.tabIds.filter(tid => tid !== id);
					if (remaining.length < 2 || !remaining.some(tid => !isEmptySplitSlot(tid))) return null;
					return { ...s, tabIds: remaining, preset: normalizePreset(remaining.length, s.preset) };
				})
				.filter((s): s is SplitGroup => s !== null);

			const currentTab = state.tabs.find(tab => tab.current);
			const closingCurrent = currentTab && currentTab.id === id;
			let newTabs = filteredTabs;
			if (closingCurrent && filteredTabs.length > 0) {
				const siblingId = closingSplit?.tabIds.find(tid => tid !== id && filteredTabs.some(t => t.id === tid));
				const targetId = siblingId ?? filteredTabs[filteredTabs.length - 1].id;
				newTabs = filteredTabs.map(tab => {
					const next = tab.id === targetId;
					return tab.current === next ? tab : { ...tab, current: next };
				});
			}

			let closedTabs = state.closedTabs;
			if (closing) {
				const history = Array.isArray((closing as any).history) ? ((closing as any).history as { url: string; title: string; icon?: string; displayUrl?: string }[]) : [];
				const isBlankNewTab = closing.url === "about:newtab" && history.length <= 1;
				if (!isBlankNewTab) {
					const layoutIndex = state.layout.indexOf(tabKey(id));
					const entry: ClosedTabEntry = {
						title: closing.title,
						url: closing.url,
						displayUrl: closing.displayUrl,
						icon: typeof closing.icon === "string" ? closing.icon : undefined,
						groupId: closing.groupId,
						tabIndex: closingIndex,
						layoutIndex: layoutIndex === -1 ? state.layout.length : layoutIndex,
						history: history.length ? history : undefined,
						historyIndex: typeof (closing as any).historyIndex === "number" ? (closing as any).historyIndex : undefined,
					};
					closedTabs = [...state.closedTabs, entry].slice(-MAX_CLOSED_TABS);
				}
			}

			return {
				tabs: newTabs,
				closedTabs,
				splits: nextSplits,
				layout: state.layout.filter(key => key !== tabKey(id)),
			};
		});
	},
	reopenTab: () => {
		const { closedTabs } = get();
		if (!closedTabs.length) return false;
		const entry = closedTabs[closedTabs.length - 1];
		const id = createId();
		const url = normalizeAboutUrl(entry.url);
		const displayUrl = normalizeAboutUrl(entry.displayUrl);
		const restoredHistory = entry.history && entry.history.length > 0 ? entry.history : [{ url, title: entry.title, icon: typeof entry.icon === "string" ? entry.icon : undefined, displayUrl }];
		const restoredIndex = typeof entry.historyIndex === "number" && entry.historyIndex >= 0 && entry.historyIndex < restoredHistory.length ? entry.historyIndex : restoredHistory.length - 1;

		set(state => {
			const groupExists = Boolean(entry.groupId && state.groups.some(g => g.id === entry.groupId));
			const groupId = groupExists ? entry.groupId : undefined;
			const restoredTab: TabProps = {
				id,
				title: entry.title,
				url,
				displayUrl,
				icon: entry.icon,
				groupId,
				current: true,
				history: restoredHistory as any,
				historyIndex: restoredIndex,
			} as TabProps;

			const baseTabs = state.tabs.map(tab => (tab.current ? { ...tab, current: false } : tab));
			const insertAt = Math.max(0, Math.min(entry.tabIndex, baseTabs.length));
			baseTabs.splice(insertAt, 0, restoredTab);

			let nextLayout = state.layout;
			if (!groupId) {
				const cleanLayout = state.layout.filter(key => key !== tabKey(id));
				nextLayout = placeKey(cleanLayout, tabKey(id), entry.layoutIndex);
			}

			return {
				tabs: baseTabs,
				closedTabs: state.closedTabs.slice(0, -1),
				layout: nextLayout,
			};
		});
		return true;
	},
	updateTab: (id: string, rawChanges: Partial<TabProps>) => {
		const changes = normalizeTabChanges(rawChanges);
		set(state => {
			const before = state.tabs.find(tab => tab.id === id);
			if (!before) return state;
			let changed = false;
			for (const k of Object.keys(changes) as (keyof TabProps)[]) {
				if (before[k] !== changes[k]) {
					changed = true;
					break;
				}
			}
			if (!changed) return state;
			const tabs = state.tabs.map(tab => (tab.id === id ? { ...tab, ...changes } : tab));
			if (!("groupId" in changes) || before.groupId === changes.groupId) return { tabs };
			const key = tabKey(id);
			// Into a group: it leaves the top level. Out of one: it stands just after the group it left.
			if (changes.groupId) return { tabs, layout: state.layout.filter(k => k !== key) };
			const rest = state.layout.filter(k => k !== key);
			const after = before.groupId ? rest.indexOf(groupKey(before.groupId)) : -1;
			return { tabs, layout: after === -1 ? [...rest, key] : placeKey(rest, key, after + 1) };
		});
	},
	// A navigation the user asked for (address bar, quick link, back/forward):
	// the same writes as updateTab plus a new navNonce, so a proxied tab runs it
	// even when `url` is unchanged (the page moved itself elsewhere since, or
	// this is the same URL again). Page-made navigations use updateTab.
	navigateTab: (id: string, rawChanges: Partial<TabProps>) => {
		const changes = normalizeTabChanges(rawChanges);
		set(state => ({
			tabs: state.tabs.map(tab => (tab.id === id ? { ...tab, ...changes, navNonce: (tab.navNonce ?? 0) + 1 } : tab)),
		}));
	},
	refreshTab: (id: string) =>
		set(state => ({
			tabs: state.tabs.map(tab => (tab.id === id ? { ...tab, refreshKey: (tab.refreshKey ?? 0) + 1 } : tab)),
		})),
	getHistory: (id: string) => {
		const tab = get().tabs.find(t => t.id === id);
		return (tab as any)?.history ?? null;
	},
	setHistory: (id: string, history: { url: string; title: string; icon?: string; displayUrl?: string }[]) => {
		set(state => ({
			tabs: state.tabs.map(tab => (tab.id === id ? ({ ...tab, history } as unknown as TabProps) : tab)),
		}));
	},
	getHistoryIndex: (id: string) => {
		const tab = get().tabs.find(t => t.id === id);
		return (tab as any)?.historyIndex ?? 0;
	},
	setHistoryIndex: (id: string, index: number) => {
		set(state => ({
			tabs: state.tabs.map(tab => (tab.id === id ? ({ ...tab, historyIndex: index } as unknown as TabProps) : tab)),
		}));
	},
	pushHistory: (id: string, entry: { url: string; title: string; icon?: string; displayUrl?: string }) => {
		const tab = get().tabs.find(t => t.id === id);
		if (!tab) return;

		const currentHistory = (tab as any)?.history ?? [];
		const currentIndex = (tab as any)?.historyIndex ?? 0;

		entry = { ...entry, url: normalizeAboutUrl(entry.url), displayUrl: normalizeAboutUrl(entry.displayUrl) };
		recordVisit(id, entry);
		// Capped: a single-page site pushes an entry per view, and every tab change copies (and persistence writes) them all.
		const newHistory = [...currentHistory.slice(0, currentIndex + 1), entry].slice(-MAX_TAB_HISTORY);
		const newIndex = newHistory.length - 1;

		set(state => ({
			tabs: state.tabs.map(t => (t.id === id ? ({ ...t, history: newHistory, historyIndex: newIndex } as unknown as TabProps) : t)),
		}));
	},
	replaceHistory: (id: string, entry: { url: string; title: string; icon?: string; displayUrl?: string }) => {
		const tab = get().tabs.find(t => t.id === id);
		if (!tab) return;
		const currentHistory = (tab as any)?.history ?? [];
		const currentIndex = (tab as any)?.historyIndex ?? 0;
		if (!currentHistory[currentIndex]) return get().pushHistory(id, entry);
		entry = { ...entry, url: normalizeAboutUrl(entry.url), displayUrl: normalizeAboutUrl(entry.displayUrl) };
		recordVisit(id, entry);
		const newHistory = currentHistory.map((e: unknown, i: number) => (i === currentIndex ? entry : e));
		set(state => ({
			tabs: state.tabs.map(t => (t.id === id ? ({ ...t, history: newHistory } as unknown as TabProps) : t)),
		}));
	},
	moveTabRelative: (draggedId: string, targetId: string, placeBefore: boolean) =>
		set(state => {
			const tabs = [...state.tabs];
			const from = tabs.findIndex(t => t.id === draggedId);
			if (from === -1) return state;

			let to = tabs.findIndex(t => t.id === targetId);
			if (to === -1) return state;

			if (from === to) return state;

			const item = tabs.splice(from, 1)[0];

			to = tabs.findIndex(t => t.id === targetId);
			if (!placeBefore) to = to + 1;

			tabs.splice(to, 0, item);
			// Two loose tabs: the top level follows, so the dragged one lands beside the target there too.
			const target = tabs.find(t => t.id === targetId);
			if (item.groupId || target?.groupId) return { tabs };
			const layout = fixLayout({ ...state, tabs }).filter(k => k !== tabKey(draggedId));
			const at = layout.indexOf(tabKey(targetId));
			return { tabs, layout: at === -1 ? state.layout : placeKey(layout, tabKey(draggedId), placeBefore ? at : at + 1) };
		}),
	newGroup: (id: string | null, name: string, icon?: string) =>
		set(state => {
			const groupId = id ?? createId();
			return { groups: [...state.groups, { id: groupId, name, icon }], layout: [...state.layout, groupKey(groupId)] };
		}),
	addTabToGroup: (groupId: string, tab: TabProps) =>
		set(state => {
			const tabId = tab.id ?? createId();

			const tabExists = state.tabs.some(t => t.id === tabId);
			const newTabs = tabExists ? state.tabs : state.tabs.concat({ ...tab, id: tabId });

			const updatedTabs = newTabs.map(t => (t.id === tabId ? { ...t, groupId } : t));

			return {
				tabs: updatedTabs,
				layout: state.layout.filter(key => key !== tabKey(tabId)),
			};
		}),
	closeGroup: (id: string) =>
		set(state => {
			// The tabs it kept stand where the group stood, in their order.
			const freed = state.tabs.filter(tab => tab.groupId === id).map(tab => tabKey(tab.id));
			const layout = fixLayout(state);
			const at = layout.indexOf(groupKey(id));
			const rest = layout.filter(key => key !== groupKey(id) && !freed.includes(key));
			if (at !== -1) rest.splice(Math.min(at, rest.length), 0, ...freed);
			else rest.push(...freed);
			return {
				groups: state.groups.filter(group => group.id !== id),
				tabs: state.tabs.map(tab => (tab.groupId === id ? { ...tab, groupId: undefined } : tab)),
				layout: rest,
			};
		}),
	updateGroup: (id: string, changes: Partial<{ id: string; name: string; icon?: string }>) =>
		set(state => ({
			groups: state.groups.map(group => (group.id === id ? { ...group, ...changes } : group)),
		})),
	reorderGroups: (ids: string[]) =>
		set(state => {
			const listed = ids.map(id => state.groups.find(group => group.id === id)).filter(group => !!group);
			const groups = [...listed, ...state.groups.filter(group => !ids.includes(group.id))];
			// The groups take each other's places on the top level; loose tabs stay put.
			const layout = fixLayout(state);
			const queue = groups.map(group => groupKey(group.id));
			return { groups, groupsOrdered: true, layout: layout.map(key => (key.startsWith("g:") ? (queue.shift() ?? key) : key)) };
		}),
	setTopOrder: (keys: string[]) =>
		set(state => {
			const layout = fixLayout(state);
			const listed = keys.filter(key => layout.includes(key));
			const wanted = [...listed, ...layout.filter(key => !listed.includes(key))];
			const order = groupsOnTop() ? keepPlaces(layout, wanted) : wanted;
			// The groups array follows, so anything that still reads it sees the same order.
			const groups = order.filter(key => key.startsWith("g:")).map(key => state.groups.find(group => groupKey(group.id) === key)!);
			return { layout: order, groups, groupsOrdered: true };
		}),
	placeLoose: (tabId: string, index: number) => {
		const tab = get().tabs.find(t => t.id === tabId);
		if (!tab) return;
		if (tab.groupId) get().updateTab(tabId, { groupId: undefined });
		set(state => {
			const key = tabKey(tabId);
			if (!groupsOnTop()) return { layout: placeKey(fixLayout(state), key, index) };
			// Shown as groups then loose tabs: the index past the groups says which loose tab it goes before.
			const layout = fixLayout(state).filter(k => k !== key);
			const groupCount = layout.filter(k => k.startsWith("g:")).length;
			const loose = layout.filter(k => k.startsWith("t:"));
			const nth = Math.max(0, index - groupCount);
			const before = loose[nth];
			if (!before) return { layout: [...layout, key] };
			return { layout: placeKey(layout, key, layout.indexOf(before)) };
		});
	},
	splitTabs: (tabIdA: string, tabIdB: string, preset?: SplitPreset) => {
		if (!tabIdA || !tabIdB || tabIdA === tabIdB) return;
		set(state => {
			const hasA = state.tabs.some(t => t.id === tabIdA);
			const hasB = state.tabs.some(t => t.id === tabIdB);
			if (!hasA || !hasB) return state;

			// Detach tabIdB from any other split first so no tab belongs to two splits.
			const cleaned = state.splits
				.map(s => {
					if (s.tabIds.includes(tabIdA)) return s;
					if (!s.tabIds.includes(tabIdB)) return s;
					const rem = s.tabIds.filter(tid => tid !== tabIdB);
					return rem.length >= 2 && rem.some(tid => !isEmptySplitSlot(tid)) ? { ...s, tabIds: rem, preset: normalizePreset(rem.length, s.preset) } : null;
				})
				.filter((s): s is SplitGroup => s !== null);

			const existingIdx = cleaned.findIndex(s => s.tabIds.includes(tabIdA));
			let nextSplits: SplitGroup[];
			if (existingIdx !== -1) {
				const existing = cleaned[existingIdx];
				const emptyIdx = existing.tabIds.findIndex(isEmptySplitSlot);
				if (existing.tabIds.includes(tabIdB)) {
					nextSplits = cleaned;
				} else if (emptyIdx !== -1) {
					const nextIds = existing.tabIds.map((tid, idx) => (idx === emptyIdx ? tabIdB : tid));
					const nextPreset = preset ? normalizePreset(nextIds.length, preset) : normalizePreset(nextIds.length, existing.preset);
					nextSplits = cleaned.map((s, idx) => (idx === existingIdx ? { ...s, tabIds: nextIds, preset: nextPreset } : s));
				} else if (existing.tabIds.length >= MAX_SPLIT_TILES) {
					return state;
				} else {
					const nextIds = [...existing.tabIds, tabIdB];
					const nextPreset = preset ? normalizePreset(nextIds.length, preset) : defaultPresetForCount(nextIds.length);
					nextSplits = cleaned.map((s, idx) => (idx === existingIdx ? { ...s, tabIds: nextIds, preset: nextPreset, splitX: 0.5, splitY: 0.5, splitX2: 0.67 } : s));
				}
			} else {
				const nextIds = [tabIdA, tabIdB];
				const nextPreset = preset ? normalizePreset(2, preset) : defaultPresetForCount(2);
				nextSplits = [...cleaned, { id: createId(), tabIds: nextIds, preset: nextPreset, splitX: 0.5, splitY: 0.5, splitX2: 0.67 }];
			}

			// Wake all tiled tabs so they render immediately, and focus tabIdB.
			useTabSleepStore.getState().setAsleep(tabIdA, false);
			useTabSleepStore.getState().setAsleep(tabIdB, false);
			const tabs = state.tabs.map(t => (t.current === (t.id === tabIdB) ? t : { ...t, current: t.id === tabIdB }));
			return { splits: nextSplits, tabs };
		});
	},
	openSplitSlot: (preset?: SplitPreset) => {
		let openedSlotId: string | null = null;
		set(state => {
			const curr = state.tabs.find(t => t.current);
			if (!curr) return state;
			const existingIdx = state.splits.findIndex(s => s.tabIds.includes(curr.id));
			if (existingIdx !== -1) {
				const existing = state.splits[existingIdx];
				const existingEmpty = existing.tabIds.find(isEmptySplitSlot);
				if (existingEmpty) {
					openedSlotId = existingEmpty;
					if (!preset) return state;
					const nextPreset = normalizePreset(existing.tabIds.length, preset);
					return {
						splits: state.splits.map((s, idx) => (idx === existingIdx ? { ...s, preset: nextPreset } : s)),
					};
				}
				if (existing.tabIds.length >= MAX_SPLIT_TILES) return state;
				openedSlotId = createEmptySplitSlot(createId());
				const nextIds = [...existing.tabIds, openedSlotId];
				const nextPreset = preset ? normalizePreset(nextIds.length, preset) : defaultPresetForCount(nextIds.length);
				return {
					splits: state.splits.map((s, idx) => (idx === existingIdx ? { ...s, tabIds: nextIds, preset: nextPreset, splitX: 0.5, splitY: 0.5, splitX2: 0.67 } : s)),
				};
			}
			openedSlotId = createEmptySplitSlot(createId());
			const nextPreset = normalizePreset(2, preset ?? "cols2");
			return {
				splits: [
					...state.splits,
					{
						id: createId(),
						tabIds: [curr.id, openedSlotId],
						preset: nextPreset,
						splitX: 0.5,
						splitY: 0.5,
						splitX2: 0.67,
					},
				],
			};
		});
		if (openedSlotId) usePanelsStore.getState().setActiveEmptySlotId(openedSlotId);
	},
	fillSplitSlot: (splitId: string, slotId: string, tabId: string) => {
		let nextEmptySlot: string | null = null;
		let filled = false;
		set(state => {
			if (!state.tabs.some(t => t.id === tabId)) return state;
			const target = state.splits.find(s => s.id === splitId);
			if (!target || !target.tabIds.includes(slotId)) return state;
			if (target.tabIds.includes(tabId)) return state;

			// Detach tabId from any other split first.
			const cleaned = state.splits
				.map(s => {
					if (s.id === splitId) {
						const nextIds = s.tabIds.map(tid => (tid === slotId ? tabId : tid));
						nextEmptySlot = nextIds.find(isEmptySplitSlot) ?? null;
						return { ...s, tabIds: nextIds };
					}
					if (!s.tabIds.includes(tabId)) return s;
					const rem = s.tabIds.filter(tid => tid !== tabId);
					return rem.length >= 2 && rem.some(tid => !isEmptySplitSlot(tid)) ? { ...s, tabIds: rem, preset: normalizePreset(rem.length, s.preset) } : null;
				})
				.filter((s): s is SplitGroup => s !== null);

			filled = true;
			useTabSleepStore.getState().setAsleep(tabId, false);
			const tabs = state.tabs.map(t => (t.current === (t.id === tabId) ? t : { ...t, current: t.id === tabId }));
			return { splits: cleaned, tabs };
		});
		if (filled) usePanelsStore.getState().setActiveEmptySlotId(nextEmptySlot);
	},
	fillSplitSlotWithNewTab: (splitId: string, slotId: string, init?: { title?: string; url?: string; icon?: TabProps["icon"] }) => {
		const state = get();
		const target = state.splits.find(s => s.id === splitId);
		if (!target || !target.tabIds.includes(slotId)) return;
		const realMembers = target.tabIds
			.filter(id => !isEmptySplitSlot(id))
			.map(id => state.tabs.find(t => t.id === id))
			.filter(Boolean);
		const sharedGroupId = realMembers.length > 0 && realMembers.every(t => t!.groupId && t!.groupId === realMembers[0]!.groupId) ? realMembers[0]!.groupId : undefined;
		const url = init?.url || "about:newtab";
		const title = init?.title || "New Tab";
		const newId = createId();
		state.newTab({ id: newId, title, url, displayUrl: url, icon: init?.icon, current: true });
		if (sharedGroupId) get().updateTab(newId, { groupId: sharedGroupId });
		get().fillSplitSlot(splitId, slotId, newId);
	},
	dismissSplitSlot: (splitId: string, slotId: string) => {
		let nextEmptySlot: string | null = null;
		set(state => ({
			splits: state.splits
				.map(s => {
					if (s.id !== splitId || !s.tabIds.includes(slotId)) return s;
					const rem = s.tabIds.filter(tid => tid !== slotId);
					if (rem.length < 2 || !rem.some(tid => !isEmptySplitSlot(tid))) return null;
					nextEmptySlot = rem.find(isEmptySplitSlot) ?? null;
					return { ...s, tabIds: rem, preset: normalizePreset(rem.length, s.preset) };
				})
				.filter((s): s is SplitGroup => s !== null),
		}));
		const panels = usePanelsStore.getState();
		if (panels.activeEmptySlotId === slotId) panels.setActiveEmptySlotId(nextEmptySlot);
	},
	setSplitTileCount: (splitId: string, rawCount: 2 | 3 | 4) => {
		const targetCount = Math.max(2, Math.min(MAX_SPLIT_TILES, rawCount)) as 2 | 3 | 4;
		let nextActiveEmpty: string | null | undefined;
		set(state => ({
			splits: state.splits.map(s => {
				if (s.id !== splitId) return s;
				if (s.tabIds.length === targetCount) return s;
				if (targetCount > s.tabIds.length) {
					const added: string[] = [];
					for (let i = s.tabIds.length; i < targetCount; i++) added.push(createEmptySplitSlot(createId()));
					const nextIds = [...s.tabIds, ...added];
					const curActive = usePanelsStore.getState().activeEmptySlotId;
					if (!curActive || !nextIds.includes(curActive)) nextActiveEmpty = added[0];
					return { ...s, tabIds: nextIds, preset: defaultPresetForCount(targetCount), splitX: 0.5, splitY: 0.5, splitX2: 0.67 };
				}
				// Shrinking: remove trailing empty slots first, then trailing real tabs (never removing the focused tab if avoidable).
				const currentId = state.tabs.find(t => t.current)?.id;
				const nextIds = [...s.tabIds];
				while (nextIds.length > targetCount) {
					let dropIdx = -1;
					for (let i = nextIds.length - 1; i >= 0; i--) {
						if (isEmptySplitSlot(nextIds[i])) {
							dropIdx = i;
							break;
						}
					}
					if (dropIdx === -1) {
						for (let i = nextIds.length - 1; i >= 0; i--) {
							if (nextIds[i] !== currentId) {
								dropIdx = i;
								break;
							}
						}
					}
					if (dropIdx === -1) dropIdx = nextIds.length - 1;
					nextIds.splice(dropIdx, 1);
				}
				const curActive = usePanelsStore.getState().activeEmptySlotId;
				if (curActive && !nextIds.includes(curActive)) {
					nextActiveEmpty = nextIds.find(isEmptySplitSlot) ?? null;
				}
				return { ...s, tabIds: nextIds, preset: defaultPresetForCount(nextIds.length), splitX: 0.5, splitY: 0.5, splitX2: 0.67 };
			}),
		}));
		if (nextActiveEmpty !== undefined) usePanelsStore.getState().setActiveEmptySlotId(nextActiveEmpty);
	},
	dropTabOnSplitSlot: (splitId: string, slotIndex: number, draggedTabId: string) => {
		const state = get();
		const target = state.splits.find(s => s.id === splitId);
		if (!target || slotIndex < 0 || slotIndex >= target.tabIds.length) return;
		if (!state.tabs.some(t => t.id === draggedTabId)) return;
		const existingSlotId = target.tabIds[slotIndex];
		const draggedIdx = target.tabIds.indexOf(draggedTabId);
		if (draggedIdx !== -1) {
			if (draggedIdx !== slotIndex) state.swapSplitTiles(splitId, draggedIdx, slotIndex);
			state.setCurrentTab(draggedTabId);
			return;
		}
		if (isEmptySplitSlot(existingSlotId)) {
			state.fillSplitSlot(splitId, existingSlotId, draggedTabId);
			return;
		}
		if (existingSlotId === draggedTabId) {
			state.setCurrentTab(draggedTabId);
			return;
		}
		set(s => {
			const cleaned = s.splits
				.map(g => {
					if (g.id === splitId) {
						return { ...g, tabIds: g.tabIds.map((tid, idx) => (idx === slotIndex ? draggedTabId : tid)) };
					}
					if (!g.tabIds.includes(draggedTabId)) return g;
					const rem = g.tabIds.filter(tid => tid !== draggedTabId);
					return rem.length >= 2 && rem.some(tid => !isEmptySplitSlot(tid)) ? { ...g, tabIds: rem, preset: normalizePreset(rem.length, g.preset) } : null;
				})
				.filter((g): g is SplitGroup => g !== null);
			useTabSleepStore.getState().setAsleep(draggedTabId, false);
			const tabs = s.tabs.map(t => (t.current === (t.id === draggedTabId) ? t : { ...t, current: t.id === draggedTabId }));
			return { splits: cleaned, tabs };
		});
		usePanelsStore.getState().setActiveEmptySlotId(null);
	},
	replaceSplitSlotWithNewTab: (splitId: string, slotIndex: number, init?: { title?: string; url?: string; icon?: TabProps["icon"] }) => {
		const state = get();
		const target = state.splits.find(s => s.id === splitId);
		if (!target || slotIndex < 0 || slotIndex >= target.tabIds.length) return;
		const realMembers = target.tabIds
			.filter(id => !isEmptySplitSlot(id))
			.map(id => state.tabs.find(t => t.id === id))
			.filter(Boolean);
		const sharedGroupId = realMembers.length > 0 && realMembers.every(t => t!.groupId && t!.groupId === realMembers[0]!.groupId) ? realMembers[0]!.groupId : undefined;
		const url = init?.url || "about:newtab";
		const title = init?.title || "New Tab";
		const newId = createId();
		state.newTab({ id: newId, title, url, displayUrl: url, icon: init?.icon, current: true });
		if (sharedGroupId) get().updateTab(newId, { groupId: sharedGroupId });
		get().dropTabOnSplitSlot(splitId, slotIndex, newId);
	},
	splitCurrentWithNewTab: (preset?: SplitPreset) => {
		const state = get();
		const curr = state.tabs.find(t => t.current);
		if (!curr) return;
		const existing = state.splits.find(s => s.tabIds.includes(curr.id));
		if (existing && !existing.tabIds.some(isEmptySplitSlot) && existing.tabIds.length >= MAX_SPLIT_TILES) return;
		const newId = createId();
		state.newTab({ id: newId, title: "New Tab", url: "about:newtab", displayUrl: "about:newtab", current: true });
		if (curr.groupId) get().updateTab(newId, { groupId: curr.groupId });
		get().splitTabs(curr.id, newId, preset);
	},
	removeTabFromSplit: (tabId: string) =>
		set(state => {
			const target = state.splits.find(s => s.tabIds.includes(tabId));
			if (!target) return {};
			const removedIdx = target.tabIds.indexOf(tabId);
			const rem = target.tabIds.filter(tid => tid !== tabId);
			const remainingRealTabs = rem.filter(tid => !isEmptySplitSlot(tid) && state.tabs.some(t => t.id === tid));
			const splits = state.splits
				.map(s => {
					if (s.id !== target.id) return s;
					return rem.length >= 2 && remainingRealTabs.length > 0 ? { ...s, tabIds: rem, preset: normalizePreset(rem.length, s.preset) } : null;
				})
				.filter((s): s is SplitGroup => s !== null);
			const wasFocused = state.tabs.some(t => t.id === tabId && t.current);
			if (wasFocused && remainingRealTabs.length > 0) {
				const nextFocusId = remainingRealTabs[Math.min(removedIdx, remainingRealTabs.length - 1)] ?? remainingRealTabs[0];
				return {
					splits,
					tabs: state.tabs.map(t => (t.id === nextFocusId ? { ...t, current: true } : t.current ? { ...t, current: false } : t)),
				};
			}
			return { splits };
		}),
	unsplitGroup: (splitId: string) =>
		set(state => ({
			splits: state.splits.filter(s => s.id !== splitId),
		})),
	setSplitPreset: (splitId: string, preset: SplitPreset) =>
		set(state => ({
			splits: state.splits.map(s => (s.id === splitId ? { ...s, preset: normalizePreset(s.tabIds.length, preset), splitX: 0.5, splitY: 0.5, splitX2: 0.67 } : s)),
		})),
	setSplitRatios: (splitId: string, ratios: Partial<{ splitX: number; splitY: number; splitX2: number }>) =>
		set(state => ({
			splits: state.splits.map(s => {
				if (s.id !== splitId) return s;
				return {
					...s,
					splitX: ratios.splitX !== undefined ? clampRatio(ratios.splitX) : s.splitX,
					splitY: ratios.splitY !== undefined ? clampRatio(ratios.splitY) : s.splitY,
					splitX2: ratios.splitX2 !== undefined ? clampRatio(ratios.splitX2, 0.44, 0.82) : s.splitX2,
				};
			}),
		})),
	swapSplitTiles: (splitId: string, fromIdx: number, toIdx: number) =>
		set(state => ({
			splits: state.splits.map(s => {
				if (s.id !== splitId) return s;
				if (fromIdx < 0 || toIdx < 0 || fromIdx >= s.tabIds.length || toIdx >= s.tabIds.length || fromIdx === toIdx) return s;
				const next = [...s.tabIds];
				[next[fromIdx], next[toIdx]] = [next[toIdx], next[fromIdx]];
				return { ...s, tabIds: next };
			}),
		})),
	rotateSplitTiles: (splitId: string) =>
		set(state => ({
			splits: state.splits.map(s => {
				if (s.id !== splitId || s.tabIds.length < 2) return s;
				const next = [...s.tabIds.slice(1), s.tabIds[0]];
				return { ...s, tabIds: next };
			}),
		})),
}));

/** The tab layout settings as they were last time (bootCache), until settings.json is read. */
const bootLayout = readBootLayout();

export const useSettingsStore = create<{
	settings: Record<string, any>;
	/** settings.json has been read (or failed to, and the defaults are in). */
	loaded: boolean;
	/** The tab layout settings are known: settings.json has been read, or last time's copy stands in for them. */
	layoutReady: boolean;
	setSettings: (key: string, value: any) => void;
	setManySettings: (entries: Record<string, any>) => void;
	replaceSettings: (entries: Record<string, any>) => void;
	getSettings: (key: string) => any;
}>((set, get) => ({
	settings: bootSettings(),
	loaded: false,
	layoutReady: !!bootLayout,
	setSettings: (key, value) =>
		set(state => ({
			settings: {
				...state.settings,
				[key]: value,
			},
		})),
	setManySettings: entries =>
		set(state => ({
			settings: {
				...state.settings,
				...entries,
			},
		})),
	replaceSettings: entries =>
		set(() => ({
			settings: { ...entries },
		})),
	getSettings: key => {
		const settings = get().settings;
		return settings[key] !== undefined ? settings[key] : null;
	},
}));

// Keep the copy current once the real settings are in (not before: the copy itself would be written back).
useSettingsStore.subscribe(state => {
	if (state.loaded) writeBootLayout(state.settings);
});

export const useSetupStore = create<{
	step: number;
	setStep: (step: number) => void;
	isSetupComplete: boolean;
	setSetupComplete: (complete: boolean) => void;
}>(set => ({
	step: 0,
	setStep: step => set({ step }),
	isSetupComplete: false,
	setSetupComplete: complete => set({ isSetupComplete: complete }),
}));

/** Cap played history so long music sessions don't retain unbounded tracks or uploaded audio blob URLs. */
const MAX_PLAYED_HISTORY = 100;
const capPlayedHistory = (playedHistory: Track[], historyStart: number) => {
	if (playedHistory.length <= MAX_PLAYED_HISTORY) return { playedHistory, historyStart };
	const drop = playedHistory.length - MAX_PLAYED_HISTORY;
	return { playedHistory: playedHistory.slice(drop), historyStart: Math.max(0, historyStart - drop) };
};

export const useMusicStore = create<{
	src: string;
	currentTrack: Track | null;
	queue: Track[];
	playerView: "tracks" | "bigplayer";
	playedHistory: Track[];
	/** Where the current list starts in playedHistory: songs played since then stay in the queue list. */
	historyStart: number;

	addTrack: (track: Track) => void;
	/** Queues songs after the ones the user queued (ahead of autoplay radio). Starts them if nothing is playing. */
	addTracks: (tracks: Track[]) => void;
	/** Queues songs to play right after the current one. Starts them if nothing is playing. */
	queueNext: (tracks: Track[]) => void;
	removeTrack: (id: string) => void;
	/** Empties the whole list: the played songs it shows, the playing song and everything up next. */
	clearQueue: () => void;
	setCurrentTrack: (track: Track | null) => void;

	/** Plays a song on its own: the queue is replaced (autoplay radio refills it if on). */
	playTrack: (track: Track) => void;
	/** Plays `tracks[index]` and replaces the queue with the songs after it in that list. */
	playList: (tracks: Track[], index?: number) => void;
	playNext: () => void;
	/**
	 * Plays a song from the queue list: picking an upcoming song moves the
	 * skipped ones to played; picking a played one goes back to it, the ones after it coming up
	 * again. The list itself stays as it is (and radio doesn't re-tune).
	 */
	playFromQueue: (id: string) => void;
	playPrev: () => boolean;

	changeView: (view: "tracks" | "bigplayer") => void;
	reorderQueue: (draggedId: string, targetId: string, placeBefore: boolean) => void;
	/**
	 * Moves a song to `index` in the queue list as shown (played since the list started, the playing
	 * song, then what's next). The playing song keeps playing: whatever ends up above it counts as
	 * played and whatever ends up below it comes next, so moving it or moving songs across it works.
	 */
	moveInList: (id: string, index: number) => void;
}>((set, get) => ({
	src: "",
	currentTrack: null,
	queue: [],
	playerView: "bigplayer",
	playedHistory: [],
	historyStart: 0,

	addTrack: track => get().addTracks([track]),
	addTracks: tracks => {
		// Fresh ids: the same song can sit in the queue more than once.
		const fresh = tracks.map(t => ({ ...t, id: createId(), radio: undefined }));
		if (!fresh.length) return;
		const { currentTrack, queue } = get();
		if (!currentTrack) return get().playList(fresh, 0);
		// After what the user queued themselves, ahead of autoplay radio's picks.
		const firstRadio = queue.findIndex(t => t.radio);
		const at = firstRadio === -1 ? queue.length : firstRadio;
		set({ queue: [...queue.slice(0, at), ...fresh, ...queue.slice(at)] });
	},
	queueNext: tracks => {
		const fresh = tracks.map(t => ({ ...t, id: createId(), radio: undefined }));
		if (!fresh.length) return;
		if (!get().currentTrack) return get().playList(fresh, 0);
		set(state => ({ queue: [...fresh, ...state.queue] }));
	},
	removeTrack: id => {
		set(state => {
			const at = state.playedHistory.findIndex((t, i) => i >= state.historyStart && t.id === id);
			// A played song in the current list: drop it from the history the list shows.
			if (at !== -1) return { playedHistory: state.playedHistory.filter((_, i) => i !== at) };
			return { queue: state.queue.filter(track => track.id !== id) };
		});
	},
	clearQueue: () =>
		set(state => {
			// Everything goes, the playing song too; it's kept in the history (not shown) like any played song.
			const raw = state.currentTrack ? [...state.playedHistory, state.currentTrack] : state.playedHistory;
			const { playedHistory } = capPlayedHistory(raw, raw.length);
			return { queue: [], currentTrack: null, src: "", playedHistory, historyStart: playedHistory.length };
		}),
	setCurrentTrack: track => {
		const { currentTrack, playedHistory, historyStart } = get();
		const capped = capPlayedHistory(currentTrack ? [...playedHistory, currentTrack] : playedHistory, historyStart);
		set({ currentTrack: track ? { ...track, id: createId() } : null, src: track?.src || "", ...capped });
	},
	playTrack: track => get().playList([track], 0),
	playList: (tracks, index = 0) => {
		const track = tracks[index];
		if (!track) return;
		const { currentTrack, playedHistory } = get();
		const raw = currentTrack ? [...playedHistory, currentTrack] : playedHistory;
		const { playedHistory: nextHistory } = capPlayedHistory(raw, raw.length);
		// Fresh ids: the same song can sit in the queue more than once.
		const queue = tracks.slice(index + 1).map(t => ({ ...t, id: createId(), radio: undefined }));
		// A new list: what played before it isn't part of this one.
		set({ currentTrack: track, src: track.src, queue, playedHistory: nextHistory, historyStart: nextHistory.length });
	},
	playNext: () => {
		const { queue, currentTrack, playedHistory, historyStart } = get();
		if (queue.length === 0) return;

		if (currentTrack) {
			const index = queue.findIndex(t => t.id === currentTrack.id);
			if (index !== -1 && index < queue.length - 1) {
				const next = queue[index + 1];
				const updatedQueue = queue.filter((_, i) => i !== index);
				const capped = capPlayedHistory([...playedHistory, currentTrack], historyStart);
				set({ currentTrack: next, queue: updatedQueue, ...capped });
			} else if (index !== -1) {
				const updatedQueue = queue.filter((_, i) => i !== index);
				const capped = capPlayedHistory([...playedHistory, currentTrack], historyStart);
				set({ currentTrack: null, queue: updatedQueue, ...capped });
			} else if (queue.length > 0) {
				const next = queue[0];
				const capped = capPlayedHistory([...playedHistory, currentTrack], historyStart);
				set({ currentTrack: next, queue: queue.slice(1), ...capped });
			}
		} else if (queue.length > 0) {
			const next = queue[0];
			set({ currentTrack: next, queue: queue.slice(1) });
		}
	},
	playFromQueue: id => {
		const { queue, currentTrack, playedHistory, historyStart } = get();
		const ahead = queue.findIndex(t => t.id === id);
		if (ahead !== -1) {
			// Forward: the current song and any skipped ones count as played.
			const capped = capPlayedHistory([...playedHistory, ...(currentTrack ? [currentTrack] : []), ...queue.slice(0, ahead)], historyStart);
			return set({ currentTrack: queue[ahead], src: queue[ahead].src, queue: queue.slice(ahead + 1), ...capped });
		}
		const back = playedHistory.findIndex((t, i) => i >= historyStart && t.id === id);
		if (back === -1) return;
		// Back: everything after it, the current song included, comes up again in order.
		const again = [...playedHistory.slice(back + 1), ...(currentTrack ? [currentTrack] : [])];
		set({ currentTrack: playedHistory[back], src: playedHistory[back].src, queue: [...again, ...queue], playedHistory: playedHistory.slice(0, back) });
	},
	playPrev: () => {
		const { playedHistory, currentTrack, queue, historyStart } = get();
		if (playedHistory.length > 0) {
			const prev = playedHistory[playedHistory.length - 1];
			// The song that was playing comes up next again, so the list keeps every song.
			set({ currentTrack: prev, playedHistory: playedHistory.slice(0, -1), queue: currentTrack ? [currentTrack, ...queue] : queue, historyStart: Math.min(historyStart, playedHistory.length - 1) });
			return true;
		}
		return false;
	},
	changeView: (view: "tracks" | "bigplayer") => set({ playerView: view }),
	reorderQueue: (draggedId: string, targetId: string, placeBefore: boolean) => {
		const { queue } = get();
		const draggedIndex = queue.findIndex(t => t.id === draggedId);
		const targetIndex = queue.findIndex(t => t.id === targetId);

		if (draggedIndex === -1 || targetIndex === -1) return;

		const newQueue = [...queue];
		const [draggedTrack] = newQueue.splice(draggedIndex, 1);

		const adjustedTargetIndex = draggedIndex < targetIndex ? targetIndex - 1 : targetIndex;
		const insertIndex = placeBefore ? adjustedTargetIndex : adjustedTargetIndex + 1;

		newQueue.splice(insertIndex, 0, draggedTrack);
		set({ queue: newQueue });
	},
	moveInList: (id: string, index: number) => {
		const { playedHistory, historyStart, currentTrack, queue } = get();
		const played = playedHistory.slice(historyStart);
		const list = [...played, ...(currentTrack ? [currentTrack] : []), ...queue];
		const from = list.findIndex(t => t.id === id);
		if (from === -1) return;
		const [moved] = list.splice(from, 1);
		list.splice(Math.max(0, Math.min(index, list.length)), 0, moved);
		// Without a playing song, the split between played and next stays where it was.
		const split = currentTrack ? list.findIndex(t => t.id === currentTrack.id) : played.length;
		set({ playedHistory: [...playedHistory.slice(0, historyStart), ...list.slice(0, split)], queue: list.slice(currentTrack ? split + 1 : split) });
	},
}));

/** Setting that picks which view the quick player starts in; unset means the big player, as before. */
export const BIG_PLAYER_DEFAULT_SETTING = "big-player-default";

const defaultPlayerView = (settings: Record<string, unknown>) => (settings[BIG_PLAYER_DEFAULT_SETTING] === false ? "tracks" : "bigplayer");

// Apply the setting when it loads from settings.json or is changed, but leave manual toggles alone otherwise.
useSettingsStore.subscribe((state, prev) => {
	const view = defaultPlayerView(state.settings);
	if (view !== defaultPlayerView(prev.settings)) useMusicStore.getState().changeView(view);
});

type Updater<T> = T | ((prev: T) => T);
const applyUpdater = <T>(value: Updater<T>, prev: T): T => (typeof value === "function" ? (value as (p: T) => T)(prev) : value);

// Shared state of the single <audio> element (owned by QuickPlayer) so other views can render and drive playback.
export const usePlaybackStore = create<{
	isPlaying: boolean;
	currentTime: number;
	duration: number;
	/** Id of the track whose `duration` was reported by the <audio> element, so stale lengths never leak across track changes. */
	durationTrackId: string | null;
	loop: boolean;
	volume: number;
	muted: boolean;
	analyser: AnalyserNode | null;
	/** Equalizer gains in dB (-12 to 12); QuickPlayer applies them to the audio graph. */
	eqBass: number;
	eqMid: number;
	eqTreble: number;
	/** Id of the current track when its audio couldn't load (shown as "Couldn't play this song"). */
	failedTrackId: string | null;
	/** The song is loading or waiting for data, so nothing is audible yet. */
	buffering: boolean;

	setIsPlaying: (value: Updater<boolean>) => void;
	setBuffering: (buffering: boolean) => void;
	setCurrentTime: (value: Updater<number>) => void;
	setDuration: (value: Updater<number>) => void;
	setLoop: (value: Updater<boolean>) => void;
	setVolume: (value: Updater<number>) => void;
	setMuted: (value: Updater<boolean>) => void;
	setAnalyser: (analyser: AnalyserNode | null) => void;
	setEqBass: (value: Updater<number>) => void;
	setEqMid: (value: Updater<number>) => void;
	setEqTreble: (value: Updater<number>) => void;
}>()(set => ({
	isPlaying: false,
	currentTime: 0,
	duration: 0,
	durationTrackId: null,
	loop: false,
	volume: 1,
	muted: false,
	analyser: null,
	eqBass: 0,
	eqMid: 0,
	eqTreble: 0,
	failedTrackId: null,
	buffering: false,

	setIsPlaying: value => set(state => ({ isPlaying: applyUpdater(value, state.isPlaying) })),
	setBuffering: buffering => set(state => (state.buffering === buffering ? state : { buffering })),
	setCurrentTime: value => set(state => ({ currentTime: applyUpdater(value, state.currentTime) })),
	setDuration: value => set(state => ({ duration: applyUpdater(value, state.duration) })),
	setLoop: value => set(state => ({ loop: applyUpdater(value, state.loop) })),
	setVolume: value => set(state => ({ volume: applyUpdater(value, state.volume) })),
	setMuted: value => set(state => ({ muted: applyUpdater(value, state.muted) })),
	setAnalyser: analyser => set({ analyser }),
	setEqBass: value => set(state => ({ eqBass: applyUpdater(value, state.eqBass) })),
	setEqMid: value => set(state => ({ eqMid: applyUpdater(value, state.eqMid) })),
	setEqTreble: value => set(state => ({ eqTreble: applyUpdater(value, state.eqTreble) })),
}));

interface FileEntry {
	name: string;
	path: string;
	isDirectory: boolean;
	children?: FileEntry[];
}

const debounce = <T extends (...args: any[]) => void>(fn: T, delay: number) => {
	let timer: ReturnType<typeof setTimeout>;
	return (...args: Parameters<T>) => {
		clearTimeout(timer);
		timer = setTimeout(() => fn(...args), delay);
	};
};

export const useFilesStore = create<{
	currentDirectory: string;
	fileTree: FileEntry[] | null;
	setCurrentDirectory: (path: string) => void;
	setFileTree: (tree: any) => void;
}>(set => {
	const debouncedReadDir = debounce(async (path: string) => {
		try {
			const dir = await window.fr.fs.promises.readdir(path);
			const entries: FileEntry[] = await Promise.all(
				dir.map(async (name: string) => {
					const fullPath = path.endsWith("/") ? path + name : path + "/" + name;
					const stat = await window.fr.fs.promises.stat(fullPath);
					return {
						name,
						path: fullPath,
						isDirectory: stat.isDirectory(),
					};
				}),
			);

			set({ fileTree: entries });
		} catch (err) {
			console.error("Failed to read directory:", err);
		}
	}, 300);
	return {
		currentDirectory: "/",
		setCurrentDirectory: async path => {
			const normalizedPath = normalizePath(path);
			set({ currentDirectory: normalizedPath });
			debouncedReadDir(normalizedPath);
		},
		fileTree: null,
		setFileTree: tree => set({ fileTree: tree }),
	};
});
// ============================================================
// Optional persistence (Settings → "Persistent Tabs")
// Tabs, groups and the music queue survive page refreshes when
// the flag is on. The flag lives in localStorage so it is
// readable synchronously at module load, and is kept in sync
// with settings.json by init() and the Settings toggle.
// ============================================================

export const PERSIST_FLAG = "fracital:persist-tabs";
export const PERSIST_TABS_KEY = "fracital:saved-tabs";
export const PERSIST_MUSIC_KEY = "fracital:saved-music";

const persistOn = () => {
	try {
		return localStorage.getItem(PERSIST_FLAG) === "true";
	} catch {
		return false;
	}
};

// React icon nodes aren't serializable; drop them (the Tab component re-derives them).
const serialize = (value: unknown) => JSON.stringify(value, (key, v) => (key === "icon" && typeof v !== "string" ? undefined : v));

let flushTabsFn: (() => void) | null = null;
/** Immediately persists current tabs, groups, and split views when Persistent Tabs is enabled. */
export const flushPersistedTabs = () => {
	flushTabsFn?.();
};

if (typeof window !== "undefined") {
	// --- Hydrate ---
	if (persistOn()) {
		try {
			const savedTabs = JSON.parse(localStorage.getItem(PERSIST_TABS_KEY) || "null");
			if (savedTabs?.tabs?.length) {
				const tabs = savedTabs.tabs.map((t: TabProps) => ({ ...t, url: normalizeAboutUrl(t.url), displayUrl: normalizeAboutUrl(t.displayUrl) }));
				const groups = savedTabs.groups ?? [];
				// A snapshot from before the top-level order has none: groups first, then loose tabs, as it showed then.
				const layout = fixLayout({ tabs, groups, layout: Array.isArray(savedTabs.layout) ? savedTabs.layout : [] });
				const closedTabs = Array.isArray(savedTabs.closedTabs) ? savedTabs.closedTabs.slice(-MAX_CLOSED_TABS) : [];
				const splits = sanitizeSplits(
					savedTabs.splits,
					tabs.map((t: TabProps) => t.id),
				);
				useTabsStore.setState({ tabs, closedTabs, groups, groupsOrdered: savedTabs.groupsOrdered === true, layout, splits });
			}
		} catch {
			/* corrupted snapshot — start fresh */
		}
		try {
			const savedMusic = JSON.parse(localStorage.getItem(PERSIST_MUSIC_KEY) || "null");
			if (savedMusic) {
				const alive = (t: Track | null) => !!t?.src && !t.src.startsWith("blob:");
				useMusicStore.setState({
					queue: (savedMusic.queue ?? []).filter(alive),
					currentTrack: alive(savedMusic.currentTrack) ? savedMusic.currentTrack : null,
					src: alive(savedMusic.currentTrack) ? savedMusic.currentTrack.src : "",
					playerView: savedMusic.playerView === "tracks" ? "tracks" : "bigplayer",
				});
			}
		} catch {
			/* corrupted snapshot — start fresh */
		}
	}

	// --- Save on change ---
	// Batched: a busy page changes its tab (title, url, history) several times a second, and each write
	// serialized every tab on the main thread. The page going away writes what's pending.
	let tabsSaveTimer = 0;
	const saveTabs = () => {
		window.clearTimeout(tabsSaveTimer);
		tabsSaveTimer = 0;
		if (!persistOn()) return;
		const state = useTabsStore.getState();
		try {
			localStorage.setItem(PERSIST_TABS_KEY, serialize({ tabs: state.tabs, closedTabs: state.closedTabs, groups: state.groups, groupsOrdered: state.groupsOrdered, layout: state.layout, splits: state.splits }));
		} catch {
			/* storage full/unavailable */
		}
	};
	flushTabsFn = saveTabs;
	useTabsStore.subscribe(() => {
		if (!tabsSaveTimer) tabsSaveTimer = window.setTimeout(saveTabs, 500);
	});
	window.addEventListener("pagehide", () => tabsSaveTimer && saveTabs());

	let musicSaveTimer = 0;
	let lastMusicSnapshot = "";
	const saveMusic = () => {
		window.clearTimeout(musicSaveTimer);
		musicSaveTimer = 0;
		if (!persistOn()) return;
		const state = useMusicStore.getState();
		try {
			// Blob URLs die with the page; only server/remote tracks are restorable.
			const keep = (t: Track | null) => !!t?.src && !t.src.startsWith("blob:");
			const next = serialize({ queue: state.queue.filter(keep), currentTrack: keep(state.currentTrack) ? state.currentTrack : null, playerView: state.playerView });
			if (next === lastMusicSnapshot) return;
			lastMusicSnapshot = next;
			localStorage.setItem(PERSIST_MUSIC_KEY, next);
		} catch {
			/* storage full/unavailable */
		}
	};
	useMusicStore.subscribe((state, prev) => {
		if (!persistOn()) return;
		if (state.queue === prev.queue && state.currentTrack === prev.currentTrack && state.playerView === prev.playerView) return;
		if (!musicSaveTimer) musicSaveTimer = window.setTimeout(saveMusic, 500);
	});
	window.addEventListener("pagehide", () => musicSaveTimer && saveMusic());
}

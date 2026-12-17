import { config as fontAwesomeConfig } from "@fortawesome/fontawesome-svg-core";
import { ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, ChevronUpIcon, Cog6ToothIcon, GiftIcon, MoonIcon, XMarkIcon } from "@heroicons/react/24/solid";
import { createId } from "@paralleldrive/cuid2";
import { lazy, memo, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { Api } from "./Api";
import { RevSlot, TabsAd, useShowAds } from "./components/AdBanner";
import { HolyText } from "./components/common/HolyText";
import { Tab } from "./components/Tab";
import Shell from "./gui/Shell";
import { NewGroupButton, NewTabButton } from "./gui/tabBatch";
import { ProfileSwitcher } from "./gui/TabProfiles";
import { isPhoneScreen } from "./libs/bootCache";
import { appRoot } from "./libs/cloak";
import { usePathname } from "./libs/location";
import { scrollParent } from "./libs/dragFeel";
import type { detailProps } from "./libs/eventBus";

const QuickPlayer = lazy(() => import("./gui/QuickPlayer").then(module => ({ default: module.QuickPlayer })));
const Home = lazy(() => import("./views/Home"));
const ExternalSite = lazy(() => import("./views/ExternalSite"));
const StompSite = lazy(() => import("./views/StompSite"));
const TabView = lazy(() => import("./gui/TabView").then(module => ({ default: module.TabView })));
const CornerAdPlayer = lazy(() => import("./components/CornerAdPlayer").then(module => ({ default: module.CornerAdPlayer })));
const RewardedAdOverlay = lazy(() => import("./components/RewardedAdOverlay").then(module => ({ default: module.RewardedAdOverlay })));
const UpdateToast = lazy(() => import("./components/UpdateToast").then(module => ({ default: module.UpdateToast })));
const MusicAdBreak = lazy(() => import("./components/MusicAdBreak").then(module => ({ default: module.MusicAdBreak })));
const ProfileCardHost = lazy(() => import("./components/ProfileCard").then(module => ({ default: module.ProfileCardHost })));
const StreakWinNotice = lazy(() => import("./components/StreakBadge").then(module => ({ default: module.StreakWinNotice })));
const AnnouncementHost = lazy(() => import("./components/AnnouncementHost").then(module => ({ default: module.AnnouncementHost })));
const InlineAnnouncements = lazy(() => import("./components/AnnouncementHost").then(module => ({ default: module.InlineAnnouncements })));
const TopBarAnnouncements = lazy(() => import("./components/AnnouncementHost").then(module => ({ default: module.TopBarAnnouncements })));
const TabGroup = lazy(() => import("./components/TabGroup"));
const EmptySplitSlot = lazy(() => import("./components/SplitTiles").then(module => ({ default: module.EmptySplitSlot })));
const FilledTileDropOverlay = lazy(() => import("./components/SplitTiles").then(module => ({ default: module.FilledTileDropOverlay })));
const MergedSplitRow = lazy(() => import("./components/SplitTiles").then(module => ({ default: module.MergedSplitRow })));
const NarrowSplitSwitcher = lazy(() => import("./components/SplitTiles").then(module => ({ default: module.NarrowSplitSwitcher })));
const SplitDividers = lazy(() => import("./components/SplitTiles").then(module => ({ default: module.SplitDividers })));
const SplitPlacementOverlay = lazy(() => import("./components/SplitTiles").then(module => ({ default: module.SplitPlacementOverlay })));
const SplitTilePill = lazy(() => import("./components/SplitTiles").then(module => ({ default: module.SplitTilePill })));

import { ModalProvider } from "./components/Modal/ModalContext";
import { ViewSkeleton } from "./components/SsrLoader";
import { View } from "./gui/View";
import { aboutPages, getPageFromUrl, getQueryFromUrl, openLibraryPage } from "./libs/aboutPages";
import { IS_FIREFOX, IS_LOW_SPEC } from "./libs/device";
import { useHolyAttr } from "./libs/holy-attr";
import { applyMotionSetting, MOTION_SETTING, reducedMotion } from "./libs/motion";
import { isPlayerUrl, togglePlay } from "./libs/playback";
import { readSettingsFile } from "./libs/settingsFile";
import { bootStomp, useStompStore } from "./libs/stompEngine";
import { initTheme } from "./libs/theme";
import { detectPlatform, isMacPlatform, matchTabShortcut } from "./libs/tabShortcuts";
import { groupKey, tabKey, tabsInOrder, topLevel, useMusicStore, usePanelsStore, useSettingsStore, useTabSleepStore, useTabsStore } from "./store";
import { isProxyEngine, isWebOS, type ProxyEngine, quickPlayerPosition, resolveQuickPlayerDock, splitTabDisplay, splitTileStyle, TAB_VIEW_SETTING, tabsPosition } from "./types";
import { computeSplitGeometry, isEmptySplitSlot } from "./libs/splitLayout";
import { watchForAdFree } from "./libs/music-ads";
import { prepareRewardedAd, useRewardedAd } from "./libs/rewarded-ad";

declare global {
	interface Window {
		appReady?: Promise<void>;
		/** The bundled games are copied into the virtual drive (init.ts copies them in the background). */
		gamesReady?: Promise<void>;
	}
}

// Font Awesome's styles come from index.css, in the base layer; its own copy (unlayered) would override every
// size utility on its icons. Set before any icon renders: it adds that copy on the first one.
fontAwesomeConfig.autoAddCss = false;

const App = () => {
	const setSettings = useSettingsStore(state => state.setSettings);
	const setManySettings = useSettingsStore(state => state.setManySettings);
	const compactTabs = useSettingsStore(state => state.settings["compact-tabs"] === true);
	const tabView = useSettingsStore(state => state.settings[TAB_VIEW_SETTING] === true);
	const themeSetting = useSettingsStore(state => state.settings.theme);
	const motionSetting = useSettingsStore(state => state.settings[MOTION_SETTING]);
	const isDark = useSettingsStore(state => state.settings.brightness === "dark");
	const quickPlayerPref = useSettingsStore(state => quickPlayerPosition(state.settings));

	const locationPath = usePathname();
	const pathname = locationPath.replace("/", "");

	const setPanelsOpen = usePanelsStore(state => state.setPanelsOpen);

	const tabs = useTabsStore(state => state.tabs);
	const groups = useTabsStore(state => state.groups);
	const layout = useTabsStore(state => state.layout);
	const splits = useTabsStore(state => state.splits);
	const asleep = useTabSleepStore(state => state.asleep);
	const currentTab = tabs.find(tab => tab.current === true);
	const setCurrentTab = useTabsStore(state => state.setCurrentTab);
	const tileStyle = useSettingsStore(state => splitTileStyle(state.settings));
	const tabDisplay = useSettingsStore(state => splitTabDisplay(state.settings));
	const panelsOpen = usePanelsStore(state => state.panelsOpen);
	const horizontalTabsOpen = usePanelsStore(state => state.horizontalTabsOpen);
	const sideTabsOpen = usePanelsStore(state => state.sideTabsOpen);
	const activeEmptySlotId = usePanelsStore(state => state.activeEmptySlotId);
	const setActiveEmptySlotId = usePanelsStore(state => state.setActiveEmptySlotId);
	const draggingTabId = usePanelsStore(state => state.draggingTabId);
	const pendingSplitPlacement = usePanelsStore(state => state.pendingSplitPlacement);
	const setPendingSplitPlacement = usePanelsStore(state => state.setPendingSplitPlacement);
	const tabsPos = useSettingsStore(state => tabsPosition(state.settings));
	const tabsLeft = tabsPos === "left";
	const tabsTop = !tabView && tabsPos === "top";
	const tabsBottom = !tabView && tabsPos === "bottom";
	const tabsInSide = !tabView && !tabsTop && !tabsBottom;
	/** How clicks inside the collapsed side panel open it: "anywhere", "except-tabs" (default) or "off". */
	const panelClickOpen = useSettingsStore(state => (["anywhere", "except-tabs", "off"].includes(state.settings["panel-click-open"]) ? state.settings["panel-click-open"] : "except-tabs")) as "anywhere" | "except-tabs" | "off";
	const rail = !panelsOpen && compactTabs;
	const peek = !panelsOpen && !compactTabs;
	// Horizontal top/bottom bars remember whether they were expanded or collapsed when compact-tabs is toggled off and back on.
	const [horizontalExpanded, setHorizontalExpanded] = useState(() => {
		try {
			return typeof window !== "undefined" && localStorage.getItem("fracital:horizontal-tabs-expanded") === "1";
		} catch {
			return false;
		}
	});
	useEffect(() => {
		try {
			localStorage.setItem("fracital:horizontal-tabs-expanded", horizontalExpanded ? "1" : "0");
		} catch {}
	}, [horizontalExpanded]);
	const horizontalCompact = compactTabs && !horizontalExpanded;
	const { ref: hToggleRef, placeholder: hToggleAttrs } = useHolyAttr({
		title: horizontalCompact ? "Expand tabs" : "Collapse tabs",
		"aria-label": horizontalCompact ? "Expand tabs" : "Collapse tabs",
	});
	/** The tab layout settings are known (read, or last time's copy until they are; see bootCache). */
	const layoutReady = useSettingsStore(state => state.layoutReady);
	// Keep the side tab list mounted while its exit animation runs after switching away from side tabs, then unmount it.
	const [tabsPanelMounted, setTabsPanelMounted] = useState(false);
	useEffect(() => {
		if (!layoutReady) return;
		if (tabsInSide) {
			setTabsPanelMounted(true);
			return;
		}
		const timer = window.setTimeout(() => setTabsPanelMounted(false), reducedMotion() ? 0 : 320);
		return () => window.clearTimeout(timer);
	}, [layoutReady, tabsInSide]);
	const showTabListContent = layoutReady && (tabsInSide || tabsPanelMounted);
	const hadLayoutRef = useRef(false);
	useEffect(() => {
		if (layoutReady) hadLayoutRef.current = true;
	}, [layoutReady]);
	const tabViewOpen = usePanelsStore(state => state.tabViewOpen);
	/** While the tab view is open every tab's page shows, scaled into its card. */
	const previewing = tabView && tabViewOpen;
	const [narrowSplit, setNarrowSplit] = useState(() => (typeof window !== "undefined" ? window.matchMedia("(max-width: 767px)").matches : false));
	useEffect(() => {
		const mq = window.matchMedia("(max-width: 767px)");
		const update = () => setNarrowSplit(mq.matches);
		update();
		mq.addEventListener("change", update);
		return () => mq.removeEventListener("change", update);
	}, []);
	const [resizingSplit, setResizingSplit] = useState(false);
	const viewportRef = useRef<HTMLDivElement>(null);
	const activeSplit = useMemo(() => {
		if (!currentTab) return null;
		const found = splits.find(s => s.tabIds.includes(currentTab.id));
		if (!found) return null;
		const validIds = found.tabIds.filter(id => isEmptySplitSlot(id) || tabs.some(t => t.id === id));
		if (validIds.length < 2 || !validIds.some(id => !isEmptySplitSlot(id))) return null;
		return validIds.length === found.tabIds.length ? found : { ...found, tabIds: validIds };
	}, [splits, currentTab?.id, tabs]);
	const tilingActive = Boolean(activeSplit && !previewing && !narrowSplit);
	const islandsMode = tilingActive && tileStyle === "islands";
	const splitGeom = useMemo(() => {
		if (!tilingActive || !activeSplit) return null;
		return computeSplitGeometry(activeSplit.tabIds.length, activeSplit.preset, activeSplit.splitX, activeSplit.splitY, activeSplit.splitX2);
	}, [tilingActive, activeSplit]);
	const tileById = useMemo(() => {
		const map = new Map<string, { rect: { x: number; y: number; w: number; h: number }; index: number; count: number }>();
		if (!activeSplit || !splitGeom) return map;
		activeSplit.tabIds.forEach((id, index) => {
			const rect = splitGeom.rects[index];
			if (rect) map.set(id, { rect, index, count: activeSplit.tabIds.length });
		});
		return map;
	}, [activeSplit, splitGeom]);
	// Tabs newly entering a split tile snap directly to their tile rect and fade in, instead of sliding from full-screen.
	const prevTileIdsRef = useRef<Set<string>>(new Set());
	const fadeTimersRef = useRef<Map<string, number>>(new Map());
	const [fadingTileIds, setFadingTileIds] = useState<Set<string>>(() => new Set());
	const newlyTiledIds = useMemo(() => {
		const fresh = new Set<string>();
		for (const id of tileById.keys()) {
			if (!isEmptySplitSlot(id) && !prevTileIdsRef.current.has(id)) fresh.add(id);
		}
		return fresh;
	}, [tileById]);
	useEffect(() => {
		const currentIds = new Set<string>();
		for (const id of tileById.keys()) {
			if (!isEmptySplitSlot(id)) currentIds.add(id);
		}
		const prev = prevTileIdsRef.current;
		const entered: string[] = [];
		for (const id of currentIds) {
			if (!prev.has(id)) entered.push(id);
		}
		prevTileIdsRef.current = currentIds;

		// Drop timers/state for any tab that left tiling so re-entering replays the fade cleanly.
		const departed: string[] = [];
		for (const [id, timer] of fadeTimersRef.current) {
			if (!currentIds.has(id)) {
				window.clearTimeout(timer);
				fadeTimersRef.current.delete(id);
				departed.push(id);
			}
		}

		if (entered.length > 0 || departed.length > 0) {
			setFadingTileIds(old => {
				const next = new Set(old);
				for (const id of departed) next.delete(id);
				for (const id of entered) next.add(id);
				return next;
			});
		}

		for (const id of entered) {
			const existing = fadeTimersRef.current.get(id);
			if (existing !== undefined) window.clearTimeout(existing);
			const timer = window.setTimeout(() => {
				fadeTimersRef.current.delete(id);
				setFadingTileIds(old => {
					if (!old.has(id)) return old;
					const next = new Set(old);
					next.delete(id);
					return next;
				});
			}, 260);
			fadeTimersRef.current.set(id, timer);
		}
	}, [tileById]);
	useEffect(() => {
		return () => {
			for (const timer of fadeTimersRef.current.values()) window.clearTimeout(timer);
			fadeTimersRef.current.clear();
		};
	}, []);
	// Track clicks inside proxied iframes in inactive tiles so the Shell address bar follows the clicked tile.
	useEffect(() => {
		if (!tilingActive) return;
		const syncFocusedFrame = () => {
			window.setTimeout(() => {
				const root = appRoot();
				const activeEl = (root && "activeElement" in root ? root.activeElement : null) || document.activeElement;
				if (!(activeEl instanceof HTMLElement)) return;
				const frame = activeEl.closest<HTMLElement>("[data-tab-frame]");
				const frameTabId = frame?.getAttribute("data-tab-frame");
				if (!frameTabId) return;
				const st = useTabsStore.getState();
				const cur = st.tabs.find(t => t.current);
				const inActiveSplit = st.splits.some(s => cur && s.tabIds.includes(cur.id) && s.tabIds.includes(frameTabId));
				if (inActiveSplit) {
					usePanelsStore.getState().setActiveEmptySlotId(null);
					if (cur?.id !== frameTabId) st.setCurrentTab(frameTabId);
				}
			}, 0);
		};
		window.addEventListener("blur", syncFocusedFrame);
		return () => window.removeEventListener("blur", syncFocusedFrame);
	}, [tilingActive]);
	// Open non-tiled tabs that should render live miniature previews inside the active EmptySplitSlot picker.
	const previewCandidateIds = useMemo(() => {
		const set = new Set<string>();
		if (!tilingActive || !activeSplit || !activeEmptySlotId) return set;
		if (!activeSplit.tabIds.includes(activeEmptySlotId) || !isEmptySplitSlot(activeEmptySlotId)) return set;
		for (const t of tabs) {
			if (!activeSplit.tabIds.includes(t.id) && !asleep[t.id]) set.add(t.id);
		}
		return set;
	}, [tilingActive, activeSplit, activeEmptySlotId, tabs, asleep]);
	const hidden = (id: string) => !!currentTab && currentTab.id !== id && !previewing && !tileById.has(id) && !previewCandidateIds.has(id);
	/** The box around a tab's page; hidden tabs skip layout/paint and release compositor tiles via content-visibility. */
	const frameClass = (id: string) => {
		if (tileById.has(id)) {
			const entering = newlyTiledIds.has(id) || fadingTileIds.has(id);
			const motion = entering ? " animate-[split-tile-in_240ms_cubic-bezier(0.22,1,0.36,1)_both]" : resizingSplit ? "" : " transition-[left,top,width,height] duration-150 ease-out";
			return islandsMode ? `absolute rounded-2xl bg-(--secondary) overflow-hidden${motion}` : `absolute overflow-hidden${motion}`;
		}
		if (previewCandidateIds.has(id)) {
			return "absolute inset-0 opacity-0 pointer-events-none";
		}
		return `absolute inset-0 ${hidden(id) ? "invisible pointer-events-none [content-visibility:hidden]" : ""}`;
	};
	const frameStyle = (id: string): React.CSSProperties | undefined => {
		const tile = tileById.get(id);
		if (!tile) return undefined;
		const { x, y, w, h } = tile.rect;
		if (islandsMode) {
			const gap = 10;
			const padL = x > 0.001 ? gap / 2 : 0;
			const padR = x + w < 0.999 ? gap / 2 : 0;
			const padT = y > 0.001 ? gap / 2 : 0;
			const padB = y + h < 0.999 ? gap / 2 : 0;
			return {
				left: `calc(${x * 100}% + ${padL}px)`,
				top: `calc(${y * 100}% + ${padT}px)`,
				width: `calc(${w * 100}% - ${padL + padR}px)`,
				height: `calc(${h * 100}% - ${padT + padB}px)`,
			};
		}
		return {
			left: `${x * 100}%`,
			top: `${y * 100}%`,
			width: `${w * 100}%`,
			height: `${h * 100}%`,
		};
	};
	const renderTileChrome = (item: (typeof tabs)[number]) => {
		const tile = tileById.get(item.id);
		if (!tile || !activeSplit) return null;
		const isFocusedTile = currentTab?.id === item.id;
		return (
			<>
				<Suspense fallback={null}>
					<SplitTilePill
						tab={item}
						splitId={activeSplit.id}
						index={tile.index}
						count={tile.count}
						active={isFocusedTile}
						onFocus={() => {
							setActiveEmptySlotId(null);
							setCurrentTab(item.id);
						}}
					/>
					<FilledTileDropOverlay splitId={activeSplit.id} slotIndex={tile.index} tabId={item.id} islands={islandsMode} isSwap={Boolean(draggingTabId && activeSplit.tabIds.includes(draggingTabId))} />
				</Suspense>
				{islandsMode ? (
					<div aria-hidden="true" className={`pointer-events-none absolute inset-0 z-20 rounded-2xl ${isFocusedTile ? "inset-shadow-(--inset-shadow-accent)" : "inset-shadow-(--inset-shadow-primary)"}`} />
				) : (
					<>
						{tile.rect.x + tile.rect.w < 0.999 && <div aria-hidden="true" className="pointer-events-none absolute inset-y-0 right-0 z-15 w-px bg-(--text-quaternary)/40" />}
						{tile.rect.y + tile.rect.h < 0.999 && <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 z-15 h-px bg-(--text-quaternary)/40" />}
						{isFocusedTile && <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 z-20 h-0.5 bg-(--accent)" />}
					</>
				)}
			</>
		);
	};
	/** Splits whose live member tabs are all loose (not in a group), eligible to render as a single merged row. */
	const looseMergedSplitFor = (tabId: string) => {
		if (tabDisplay !== "merged") return null;
		const s = splits.find(g => g.tabIds.includes(tabId));
		if (!s) return null;
		const realMembers = s.tabIds
			.filter(id => !isEmptySplitSlot(id))
			.map(id => tabs.find(t => t.id === id))
			.filter((t): t is (typeof tabs)[number] => Boolean(t));
		const validCount = realMembers.length + s.tabIds.filter(isEmptySplitSlot).length;
		if (validCount < 2 || realMembers.length === 0) return null;
		return realMembers.every(t => !t.groupId) ? s : null;
	};
	// Rail containers use rounded-3xl, not rounded-full: on the 40px rail 24px is clamped to a full pill, and
	// unlike rounded-full it animates smoothly from the open panel's rounded-2xl.
	const [railVolumeOpen, setRailVolumeOpen] = useState(false);
	const playerView = useMusicStore(state => state.playerView);
	// The side player stays mounted (it owns the <audio> element) but is hidden while any visible full player tab
	// (current tab or an active split tile) is open, and while there's no song and nothing queued.
	const playerTabOpen = isPlayerUrl(currentTab?.url) || (tilingActive && !!activeSplit && activeSplit.tabIds.some(id => !isEmptySplitSlot(id) && isPlayerUrl(tabs.find(t => t.id === id)?.url)));
	const hasMusic = useMusicStore(state => !!state.currentTrack || state.queue.length > 0);
	const [smallScreen, setSmallScreen] = useState(() => (typeof window !== "undefined" ? window.matchMedia("(max-width: 1023px)").matches : false));
	useEffect(() => {
		const mq = window.matchMedia("(max-width: 1023px)");
		const update = () => setSmallScreen(mq.matches);
		update();
		mq.addEventListener("change", update);
		return () => mq.removeEventListener("change", update);
	}, []);
	const sideTabsHidden = tabsInSide && compactTabs && smallScreen && !sideTabsOpen;
	const tabsInSideVisible = tabsInSide && !sideTabsHidden;
	const quickPlayerDock = resolveQuickPlayerDock(quickPlayerPref, smallScreen, tabsPos, tabView);
	const quickPlayerShown = hasMusic && !playerTabOpen;
	const sidePlayerActive = quickPlayerDock === "side" && quickPlayerShown;
	const sideColumnShown = tabsInSideVisible || sidePlayerActive;
	const showAds = useShowAds();
	const anySidePanelShown = sideColumnShown || (showAds && !smallScreen);
	// Remember which panel was alone in the sidebar before the whole column collapsed, so the other panel
	// never flashes in during the horizontal slide-out.
	const [lastSideSolo, setLastSideSolo] = useState<"tabs" | "player">("tabs");
	if (sideColumnShown) {
		const solo = tabsInSideVisible ? "tabs" : "player";
		if (solo !== lastSideSolo) setLastSideSolo(solo);
	}
	const tabsPanelExpanded = tabsInSideVisible || (!sideColumnShown && lastSideSolo === "tabs");
	const sidePlayerExpanded = sidePlayerActive || (!sideColumnShown && lastSideSolo === "player");
	// Choreograph left <-> right sidebar switches: slide out on the old edge, swap sides while collapsed, then slide in.
	const [renderedTabsLeft, setRenderedTabsLeft] = useState(tabsLeft);
	const [sideFlipPhase, setSideFlipPhase] = useState<"idle" | "out" | "reposition">("idle");
	const anySidePanelShownRef = useRef(anySidePanelShown);
	anySidePanelShownRef.current = anySidePanelShown;
	useEffect(() => {
		if (tabsLeft === renderedTabsLeft) {
			setSideFlipPhase(p => (p === "out" ? "idle" : p));
			return;
		}
		if (!hadLayoutRef.current || !anySidePanelShownRef.current || reducedMotion()) {
			setRenderedTabsLeft(tabsLeft);
			setSideFlipPhase("idle");
			return;
		}
		setSideFlipPhase("out");
		const timer = window.setTimeout(() => {
			setRenderedTabsLeft(tabsLeft);
			setSideFlipPhase("reposition");
		}, 210);
		return () => window.clearTimeout(timer);
	}, [tabsLeft, renderedTabsLeft]);
	useEffect(() => {
		if (sideFlipPhase !== "reposition") return;
		let inner = 0;
		const outer = requestAnimationFrame(() => {
			inner = requestAnimationFrame(() => setSideFlipPhase("idle"));
		});
		return () => {
			cancelAnimationFrame(outer);
			cancelAnimationFrame(inner);
		};
	}, [sideFlipPhase]);
	const sideColumnVisible = sideColumnShown && sideFlipPhase === "idle";
	const sideColumnTransition = sideFlipPhase === "reposition" ? "transition-none" : sideFlipPhase === "out" ? "transition-[width,margin,opacity,transform] duration-200 ease-[cubic-bezier(0.4,0,1,1)]" : "transition-[width,margin,opacity,transform] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]";
	const [sidePlayerHost, setSidePlayerHost] = useState<HTMLDivElement | null>(null);
	const [topPlayerHost, setTopPlayerHost] = useState<HTMLDivElement | null>(null);
	const [bottomPlayerHost, setBottomPlayerHost] = useState<HTMLDivElement | null>(null);
	const quickPlayerHost = quickPlayerDock === "side" ? sidePlayerHost : quickPlayerDock === "top" ? topPlayerHost : bottomPlayerHost;

	const newTab = useTabsStore(state => state.newTab);
	const closeTab = useTabsStore(state => state.closeTab);
	const updateTab = useTabsStore(state => state.updateTab);

	const [platform] = useState<string>(detectPlatform);
	const isMac = isMacPlatform(platform);
	const [proxy, setProxy] = useState<ProxyEngine>("st");
	const [proxyResolved, setProxyResolved] = useState(false);
	const settingsLoaded = useSettingsStore(state => state.loaded);
	const proxyUserChangedRef = useRef(false);

	const tabsRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		// Reuse window.appReady across Vite HMR reloads so hot-reloading App.tsx never re-runs full boot/updater.
		window.appReady ??= (async () => {
			await Api();
			// The theme needs only the file system: it loads while init brings settings up to date.
			const theme = initTheme();
			const { init } = await import("./libs/init");
			await init();
			await theme;
			void import("./libs/historyBackup").then(m => m.startHistoryBackup()).catch(() => undefined);
			// After the bundled games are on disk, so their saves can be matched.
			void window.gamesReady?.then(() => import("./libs/gameSaves").then(m => m.startGameSaveSync())).catch(() => undefined);
		})();
		void window.appReady;
	}, []);

	useEffect(() => {
		const music = new URLSearchParams(window.location.search).get("music");
		if (!music || music.length > 600) return;
		const given = new URLSearchParams(music);
		const query = new URLSearchParams();
		for (const key of ["track", "by", "artistName"]) {
			const value = given.get(key)?.trim();
			if (value) query.set(key, value.slice(0, 200));
		}
		if (!query.has("track") && !query.has("artistName")) return;
		window.history.replaceState(null, "", window.location.pathname);
		openLibraryPage(query.toString(), query.get("track") || query.get("artistName") || "Music");
	}, []);

	useEffect(() => {
		const code = new URLSearchParams(window.location.search).get("artist-invite");
		if (!code || !/^[\w-]{6,40}$/.test(code)) return;
		window.history.replaceState(null, "", window.location.pathname);
		const url = `about:artists?invite=${code}`;
		newTab({ id: createId(), url, displayUrl: url, title: "Fracital for Artists", icon: null, current: true });
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	useEffect(() => {
		const params = new URLSearchParams(window.location.search);
		const kind = params.get("account");
		if (kind !== "verified" && kind !== "reset") return;
		window.history.replaceState(null, "", window.location.pathname);
		const token = params.get("token") || "";
		const error = params.get("error") ? "error" : "";
		const query = kind === "reset" ? (token && !error && /^[\w-]{8,200}$/.test(token) ? `reset=${token}` : "reset-error") : error ? "verify-error" : "verified";
		const url = `about:account?${query}`;
		newTab({ id: createId(), url, displayUrl: kind === "reset" ? "about:account" : url, title: "Fracital Account", icon: null, current: true });
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	useEffect(() => {
		const handleProxyChange = (event: Event) => {
			const newProxy = (event as CustomEvent<{ proxy: unknown }>).detail.proxy;
			if (isProxyEngine(newProxy)) {
				proxyUserChangedRef.current = true;
				setProxy(newProxy);
				setProxyResolved(true);
			}
		};
		window.addEventListener("proxy-change", handleProxyChange);
		return () => window.removeEventListener("proxy-change", handleProxyChange);
	}, []);

	// Every proxy engine boots lazily only after settings resolve, and only the
	// engine actually selected is loaded (STomp is the default).
	const effectiveEngine: ProxyEngine | null = !proxyResolved || !settingsLoaded ? null : proxy;
	const stompActive = effectiveEngine === "st";

	const [sjReady, setSjReady] = useState(isWebOS);
	useEffect(() => {
		if (effectiveEngine !== "sj" || sjReady || isWebOS) return;
		void import("./libs/scramjetEngine")
			.then(({ bootScramjet }) => bootScramjet())
			.then(() => setSjReady(true))
			.catch(error => console.error("Scramjet failed to start:", error));
	}, [effectiveEngine, sjReady]);

	const [uvReady, setUvReady] = useState(isWebOS);
	useEffect(() => {
		if (effectiveEngine !== "uv" || uvReady || isWebOS) return;
		void import("./libs/uvEngine")
			.then(({ bootUv }) => bootUv())
			.then(() => setUvReady(true))
			.catch(error => console.error("UV failed to start:", error));
	}, [effectiveEngine, uvReady]);

	const [sj3Ready, setSj3Ready] = useState(isWebOS);
	useEffect(() => {
		if (effectiveEngine !== "sj3" || sj3Ready || isWebOS) return;
		void import("./libs/scramjet3Engine")
			.then(({ bootScramjet3 }) => bootScramjet3())
			.then(() => setSj3Ready(true))
			.catch(error => console.error("Scramjet v3 failed to start:", error));
	}, [effectiveEngine, sj3Ready]);

	const externalReady = effectiveEngine === "sj" ? sjReady : effectiveEngine === "sj3" ? sj3Ready : effectiveEngine === "uv" ? uvReady : false;
	// Cross-site sign-in (libs/crossSite.ts), once per load: a signed-out site signs in from the
	// hub when this browser is linked; a signed-in one links it, unless it was turned off here.
	useEffect(() => {
		void (async () => {
			const { getMe, refreshMe } = await import("./libs/auth");
			const cross = await import("./libs/crossSite");
			if (!(await getMe())) {
				if (!(await cross.crossSiteSignIn())) return;
				await refreshMe();
				await window.fr?.sync.get().catch(() => false);
				return;
			}
			const status = await cross.crossSiteStatus();
			if (status && !status.linked && !status.off) await cross.linkCrossSite("startup");
		})().catch(() => undefined);
	}, []);

	// On low-spec Chromebooks (<=4 cores / <=4 GB RAM), keep STomp strictly lazy until a web tab or
	// Last.fm auth opens so we don't allocate ~100 MB of WASM, filter lists, and workers on Home/Music/Games.
	// On capable machines, wait until settings resolve with STomp active and appReady settles before
	// pre-warming STomp during idle time so startup paint and Filer stay snappy.
	useEffect(() => {
		if (isWebOS || IS_LOW_SPEC || !settingsLoaded || !stompActive) return;
		let cancelled = false;
		let timer = 0;
		let idleId = 0;
		const win = window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void };
		const schedule = () => {
			if (cancelled) return;
			const start = () => {
				if (!cancelled) void bootStomp().catch(() => undefined);
			};
			timer = window.setTimeout(
				() => {
					if (cancelled) return;
					if (typeof win.requestIdleCallback === "function" && !IS_FIREFOX) {
						idleId = win.requestIdleCallback(start, { timeout: 2000 });
					} else {
						start();
					}
				},
				IS_FIREFOX ? 2000 : 900,
			);
		};
		void (window.appReady ? window.appReady.catch(() => undefined) : Promise.resolve()).then(schedule);
		return () => {
			cancelled = true;
			if (timer) window.clearTimeout(timer);
			if (idleId) win.cancelIdleCallback?.(idleId);
		};
	}, [settingsLoaded, stompActive]);

	useEffect(() => {
		useStompStore.setState({ active: stompActive });
	}, [stompActive]);

	useEffect(() => {
		// Use the store value; re-reading settings.json here races with loadTheme's write
		if (window.fr && typeof themeSetting === "string") void initTheme(themeSetting);
	}, [themeSetting]);

	useEffect(() => {
		applyMotionSetting(motionSetting);
	}, [motionSetting]);

	// Background subsystems (extensions, profile site rules, tab sleep): start lazily right after appReady
	// settles so they stay out of the initial synchronous VM boot chunk.
	useEffect(() => {
		let cancelled = false;
		const stops: Array<() => void> = [];
		const start = async () => {
			if (window.appReady) await window.appReady.catch(() => undefined);
			if (cancelled) return;
			const [ext, prof, sleep] = await Promise.all([import("./extensions/runtime"), import("./libs/profileRules"), import("./libs/tabSleep")]);
			if (cancelled) return;
			for (const stop of [ext.startExtensions(), prof.startProfileRules(), sleep.startTabSleep()]) {
				if (typeof stop === "function") stops.push(stop);
			}
		};
		void start().catch(() => undefined);
		return () => {
			cancelled = true;
			for (const stop of stops) stop();
		};
	}, []);

	useEffect(() => {
		const getSettings = async () => {
			if (window.appReady) await window.appReady.catch(() => undefined);
			try {
				if (!window.fr?.fs) throw new Error("Filer API is not initialized");
				const parsedSettings = await readSettingsFile();
				if (!parsedSettings) throw new Error("Could not read settings.json");
				setManySettings(parsedSettings);
				if (!proxyUserChangedRef.current) {
					setProxy(isProxyEngine(parsedSettings.proxy) ? parsedSettings.proxy : "st");
				}
			} catch (error) {
				console.error("Error reading settings.json:", error);
				const existing = useSettingsStore.getState().settings;
				const fallback: Record<string, unknown> = {};
				// Preserve any already-loaded or boot-cached theme rather than resetting to "default".
				if (typeof existing.theme !== "string" || !existing.theme) fallback.theme = "default";
				if (!existing.proxy) fallback.proxy = "st";
				if (!existing.quicklinks) {
					const { quickLinks } = await import("./libs/init").catch(() => ({ quickLinks: [] }));
					fallback.quicklinks = quickLinks;
				}
				if (existing["compact-tabs"] === undefined) fallback["compact-tabs"] = false;
				if (Object.keys(fallback).length) setManySettings(fallback);
				if (!proxyUserChangedRef.current) setProxy("st");
			} finally {
				// Phones always open in Big Screen; not saved, so the setting still holds on bigger screens.
				if (isPhoneScreen()) setSettings(TAB_VIEW_SETTING, true);
				setProxyResolved(true);
				useSettingsStore.setState({ loaded: true, layoutReady: true });
			}
		};
		getSettings();
	}, []);

	useEffect(() => {
		const handler = (e: Event) => {
			const detail = (e as CustomEvent<detailProps>).detail;

			// Every navigate event is one the user asked for: bump the tab's navNonce so a stomp tab runs it even when url is unchanged.
			useTabsStore.getState().navigateTab(detail.id, {
				url: detail.url,
				title: detail.title,
				icon: detail.icon,
				displayUrl: detail.url,
			});

			if (detail.url.includes("about:") && !(detail as any).isHistoryNavigation) {
				const store = useTabsStore.getState();
				const currentEntry = store.getHistory(detail.id)?.[store.getHistoryIndex(detail.id)];
				if (currentEntry?.url !== detail.url) {
					const iconStr = typeof detail.icon === "string" ? detail.icon : undefined;
					store.pushHistory(detail.id, {
						url: detail.url,
						title: detail.title,
						icon: iconStr,
						displayUrl: detail.displayUrl,
					});
				}
			}
		};
		window.addEventListener("navigate", handler);
		return () => window.removeEventListener("navigate", handler);
	}, []);

	useEffect(() => {
		const refreshHandler = (e: Event) => {
			const detail = (e as CustomEvent).detail;
			const tabId = detail?.tab;
			if (tabId) {
				const store = useTabsStore.getState();
				const tab = store.tabs.find(t => t.id === tabId);
				if (tab && tab.url.includes("about:")) {
					store.refreshTab(tabId);
				}
			}
		};
		window.addEventListener("reload-tab", refreshHandler);
		return () => window.removeEventListener("reload-tab", refreshHandler);
	}, []);

	/** The tabs in the order the side panel shows them: each group's tabs where the group stands, loose tabs where they stand. */
	const shownTabs = () => tabsInOrder(useTabsStore.getState());
	/**
	 * Shift+arrows: to the nearest tab on screen in that direction (the tab view lays tabs out in rows and groups side
	 * by side; the side panel is one column). With none that way, the next or previous tab in the order shown, wrapping.
	 */
	const moveTab = (dir: "up" | "down" | "left" | "right") => {
		const spots = [...appRoot().querySelectorAll<HTMLElement>("[data-tab-spot]")].map(el => ({ id: el.dataset.tabSpot ?? "", el, r: el.getBoundingClientRect() })).filter(s => s.r.width > 0 && s.r.height > 0 && s.el.checkVisibility({ visibilityProperty: true, opacityProperty: true }));
		const current = tabs.find(tab => tab.current);
		const here = spots.find(s => s.id === current?.id);
		const forward = dir === "down" || dir === "right";
		// Nothing on screen to go by (the panels are closed, or the tab is in a collapsed group): the order shown.
		const order = here ? spots.map(s => s.id) : shownTabs().map(tab => tab.id);
		const index = order.indexOf(current?.id ?? "");
		if (index === -1 || order.length < 2) return;
		let target = order[(index + (forward ? 1 : -1) + order.length) % order.length];
		if (here) {
			const cx = here.r.left + here.r.width / 2;
			const cy = here.r.top + here.r.height / 2;
			let best = Number.POSITIVE_INFINITY;
			for (const s of spots) {
				if (s.id === here.id) continue;
				const dx = s.r.left + s.r.width / 2 - cx;
				const dy = s.r.top + s.r.height / 2 - cy;
				const ahead = dir === "left" ? -dx : dir === "right" ? dx : dir === "up" ? -dy : dy;
				// Ahead by at least a few px: a tab in the same column (or row) isn't "to the side" of this one.
				if (ahead <= 4) continue;
				const aside = dir === "left" || dir === "right" ? Math.abs(dy) : Math.abs(dx);
				// Straight ahead beats close but off to the side.
				const score = ahead + aside * 2;
				if (score < best) {
					best = score;
					target = s.id;
				}
			}
		}
		setCurrentTab(target);
		// Bring it into view in its own list only. scrollIntoView also scrolls the overflow-hidden layout around it, which
		// slid the whole app sideways when the collapsed side panel's tab was off the edge.
		const spot = spots.find(s => s.id === target)?.el;
		const listY = scrollParent(spot ?? null, "y");
		if (spot && listY) {
			const r = spot.getBoundingClientRect();
			const box = listY.getBoundingClientRect();
			if (r.top < box.top) listY.scrollTop -= box.top - r.top + 8;
			else if (r.bottom > box.bottom) listY.scrollTop += r.bottom - box.bottom + 8;
		}
		const listX = scrollParent(spot ?? null, "x");
		if (spot && listX) {
			const r = spot.getBoundingClientRect();
			const box = listX.getBoundingClientRect();
			if (r.left < box.left) listX.scrollLeft -= box.left - r.left + 8;
			else if (r.right > box.right) listX.scrollLeft += r.right - box.right + 8;
		}
	};

	useEffect(() => {
		if (currentTab && (pathname === "account" || pathname === "login" || pathname === "register")) {
			updateTab(currentTab.id, {
				displayUrl: pathname != "account" ? `about:account?${pathname}` : "about:account",
				title: "Account Management",
				url: pathname != "account" ? `about:account?${pathname}` : "about:account",
			});
		}
	}, [locationPath]);

	// Never overwrite document.title: cloaked decoy hosts must keep their decoy title,
	// and direct hosts keep the neutral title from index.html ("Workspace").

	// Space plays/pauses while a music page is the open tab, unless you're typing. A button that was
	// clicked keeps focus and Space would press it again, so only keyboard-focused controls keep Space.
	useEffect(() => {
		const MUSIC_PAGES = new Set(["music", "player", "library"]);
		const onSpace = (e: KeyboardEvent) => {
			if (e.code !== "Space" || e.repeat || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || e.defaultPrevented) return;
			const tab = useTabsStore.getState().tabs.find(t => t.current);
			if (!tab || !MUSIC_PAGES.has(getPageFromUrl(tab.url) ?? "") || !useMusicStore.getState().currentTrack) return;
			const focused = document.activeElement;
			if (focused instanceof HTMLElement && focused !== document.body) {
				if (focused.isContentEditable || focused.closest("input, textarea, select, [contenteditable], [role=textbox], [role=combobox], [role=slider], iframe")) return;
				if (focused.matches(":focus-visible")) return;
			}
			e.preventDefault();
			void togglePlay();
		};
		window.addEventListener("keydown", onSpace);
		return () => window.removeEventListener("keydown", onSpace);
	}, []);

	const moveTabRef = useRef(moveTab);
	moveTabRef.current = moveTab;

	useEffect(() => {
		const handleKeys = (e: KeyboardEvent) => {
			const action = matchTabShortcut(e, isMac);
			if (action) {
				const { tabs: liveTabs, newTab: openTab, closeTab: dropTab, reopenTab } = useTabsStore.getState();
				const activeTab = liveTabs.find(t => t.current);
				const { panelsOpen: isOpen, setPanelsOpen: setOpen } = usePanelsStore.getState();

				if (action === "open-settings") {
					e.preventDefault();
					openTab({
						id: createId(),
						title: "Settings",
						url: "about:settings",
						icon: <Cog6ToothIcon className="size-5" />,
						displayUrl: "about:settings",
					});
					return;
				}
				if (action === "toggle-panels") {
					e.preventDefault();
					const st = useSettingsStore.getState().settings;
					const pos = tabsPosition(st);
					const inTabView = st[TAB_VIEW_SETTING] === true;
					if (!inTabView && (pos === "top" || pos === "bottom")) {
						const { horizontalTabsOpen: hOpen, setHorizontalTabsOpen: setHOpen } = usePanelsStore.getState();
						setHOpen(!hOpen);
					} else if (!inTabView && st["compact-tabs"] === true && window.matchMedia("(max-width: 1023px)").matches && !usePanelsStore.getState().sideTabsOpen) {
						usePanelsStore.getState().setSideTabsOpen(true);
					} else {
						setOpen(!isOpen);
					}
					return;
				}
				if (action === "new-tab") {
					e.preventDefault();
					openTab({
						id: createId(),
						title: "New Tab",
						url: "about:newtab",
						displayUrl: "about:newtab",
					});
					return;
				}
				if (action === "reopen-tab") {
					e.preventDefault();
					reopenTab();
					return;
				}
				if (action === "close-tab") {
					e.preventDefault();
					if (activeTab?.id) dropTab(activeTab.id);
					return;
				}
				if (action === "close-all-tabs") {
					e.preventDefault();
					liveTabs.forEach(tab => {
						dropTab(tab.id);
					});
					return;
				}
			}
			// Shift+arrows select text while typing; only switch tabs elsewhere.
			const root = appRoot();
			const focused = ("activeElement" in root ? root.activeElement : null) ?? document.activeElement;
			const typing = focused instanceof HTMLElement && (focused.isContentEditable || !!focused.closest("input, textarea, select, [contenteditable], [role=textbox], [role=combobox]"));
			if (typing) return;
			const ARROWS: Record<string, "up" | "down" | "left" | "right"> = { arrowup: "up", arrowdown: "down", arrowleft: "left", arrowright: "right" };
			const dir = ARROWS[e.key.toLowerCase()];
			if (e.shiftKey && dir && !e.ctrlKey && !e.altKey && !e.metaKey) {
				e.preventDefault();
				moveTabRef.current(dir);
			}
		};
		window.addEventListener("keydown", handleKeys);

		return () => {
			window.removeEventListener("keydown", handleKeys);
		};
	}, [isMac]);

	// There is always a tab: closing the last one opens a new one.
	useEffect(() => {
		if (tabs.length > 0) return;
		newTab({
			id: createId(),
			title: "New Tab",
			url: "about:newtab",
			current: true,
			displayUrl: "about:newtab",
		});
	}, [tabs.length]);

	// Turning the tab view setting off closes the view, so it doesn't reopen when it is turned back on.
	useEffect(() => {
		if (!tabView) usePanelsStore.getState().setTabViewOpen(false);
	}, [tabView]);

	const topLevelItems = useMemo(() => topLevel({ tabs, groups, layout }), [tabs, groups, layout]);

	/** The side panel's tab list and its new tab/group buttons. */
	const renderTabList = (listRail: boolean, listPeek: boolean, adEnabled: boolean) => (
		<>
			<div
				className={`relative flex w-full flex-1 min-h-0 overflow-auto flex-col items-stretch duration-200 ${listRail ? "gap-1 p-1.5 [scrollbar-width:none]" : "gap-2 p-2"}`}
				onDragOver={e => e.preventDefault()}
				onDrop={e => {
					e.preventDefault();
					const draggedId = e.dataTransfer.getData("text/tab-id");
					if (!draggedId) return;
					/** Out of any group, at the top-level spot under the pointer: after every item whose middle is above it. */
					const container = e.currentTarget;
					const placeAtPointer = () => {
						const items = [...container.querySelectorAll<HTMLElement>(":scope > [data-top-item]")].filter(item => item.dataset.topItem !== tabKey(draggedId));
						const index = items.filter(item => {
							const r = item.getBoundingClientRect();
							return r.top + r.height / 2 < e.clientY;
						}).length;
						useTabsStore.getState().placeLoose(draggedId, index);
					};

					// The app's root, so this finds the panel inside the cloak's shadow root too.
					const el = appRoot().elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
					if (!el) {
						placeAtPointer();
						return;
					}

					const tabEl = el.closest("[data-url][id]") as HTMLElement | null;
					if (tabEl && tabEl.id) {
						const targetId = tabEl.id;
						if (targetId === draggedId) return;
						const targetTab = tabs.find(t => t.id === targetId);
						const targetGroupId = targetTab?.groupId;
						const rect = tabEl.getBoundingClientRect();
						const y = e.clientY - rect.top;
						const placeBefore = y < rect.height / 2;
						updateTab(draggedId, { groupId: targetGroupId });
						useTabsStore.getState().moveTabRelative(draggedId, targetId, placeBefore);
						return;
					}

					const groupHeader = el.closest("[data-group-id]") as HTMLElement | null;
					const groupWrapper = el.closest("[data-group-wrapper]") as HTMLElement | null;
					const gid = groupHeader?.getAttribute("data-group-id") || groupWrapper?.getAttribute("data-group-wrapper");
					if (gid) {
						updateTab(draggedId, { groupId: gid });
						const groupTabs = useTabsStore.getState().tabs.filter(t => t.groupId === gid && t.id !== draggedId);
						if (groupTabs.length > 0) {
							const lastId = groupTabs[groupTabs.length - 1].id;
							useTabsStore.getState().moveTabRelative(draggedId, lastId, false);
						}
						return;
					}

					placeAtPointer();
				}}
			>
				{/* Groups and loose tabs in one order; each top-level item is marked for the drops and the group drag. */}
				{(() => {
					const renderedSplits = new Set<string>();
					return topLevelItems.map(item => {
						if (item.kind === "group") {
							const group = groups.find(g => g.id === item.id);
							return group ? (
								<Suspense key={groupKey(group.id)} fallback={null}>
									<TabGroup id={group.id} name={group.name} icon={group.icon} />
								</Suspense>
							) : null;
						}
						const tab = tabs.find(t => t.id === item.id);
						if (!tab) return null;
						const mergedSplit = looseMergedSplitFor(tab.id);
						if (mergedSplit) {
							if (renderedSplits.has(mergedSplit.id)) return null;
							renderedSplits.add(mergedSplit.id);
							return (
								<Suspense key={mergedSplit.id} fallback={null}>
									<MergedSplitRow split={mergedSplit} tabs={tabs} currentTabId={currentTab?.id} orientation="vertical" compact={listRail} topKey={tabKey(tab.id)} />
								</Suspense>
							);
						}
						return <Tab title={tab.title} url={tab.url} id={tab.id} icon={tab.icon} displayUrl={tab.url} topKey={tabKey(tab.id)} key={tabKey(tab.id)} />;
					});
				})()}
				{tabs.length === 0 && (
					<span
						className={
							"absolute left-1/2 top-1/2 -translate-1/2 w-max font-semibold text-lg duration-150" +
							" " +
							`
								${tabs.length < 0 ? "opacity-0" : ""}
							`
						}
					>
						No tabs open
					</span>
				)}
				<TabsAd enabled={adEnabled} />
			</div>
			{listRail && (
				<div className="flex justify-center pt-1">
					<ProfileSwitcher rail />
				</div>
			)}
			<div
				className={
					(listRail
						? "flex w-[calc(100%-0.75rem)] m-1.5 p-0 rounded-3xl justify-center [&_button:not(:first-child)]:hidden [&_button]:p-1.5 [&_button]:rounded-3xl"
						: `flex min-max-1 w-[calc(100%-1rem)] m-2 p-1 rounded-xl items-start justify-between gap-1 ${listPeek && renderedTabsLeft ? "flex-row-reverse [&>div]:flex-row-reverse" : ""}`) +
					" " +
					`
	                                    ${isDark ? "bg-[#ffffff10]" : "bg-[#00000025]"}
	                                `
				}
			>
				<div className="flex gap-1">
					<NewTabButton title={isMac ? "New Tab (⌃+T) · Reopen (⌃+⇧+T)" : "New Tab (Alt+T) · Reopen (Alt+Shift+T)"} />
					{/* Hidden in the icon rail, which keeps only the new tab button. */}
					<NewGroupButton title="New Group" className={listRail ? "hidden!" : ""} />
				</div>
				{/* The rail has no room in this bar; its profile switcher sits above it. */}
				<div className="flex min-w-0 gap-0.5 items-center h-full">{!listRail && <ProfileSwitcher />}</div>
			</div>
		</>
	);

	/** The horizontal tab strip for top and bottom tab positions (supports compact round-icon mode). */
	const renderHorizontalTabBar = (edge: "top" | "bottom") => {
		const ToggleChevron = edge === "top" ? (horizontalCompact ? ChevronDownIcon : ChevronUpIcon) : horizontalCompact ? ChevronUpIcon : ChevronDownIcon;
		return (
			<div
				className={`flex w-full items-center bg-(--secondary) inset-shadow-(--inset-shadow-primary) transition-[border-radius,padding] duration-200 ${horizontalCompact ? "gap-1.5 rounded-3xl px-1.5 py-1" : "gap-2 rounded-2xl px-2 py-1.5"}`}
				onClickCapture={e => {
					if (!horizontalCompact || panelClickOpen === "off") return;
					if (!e.currentTarget.contains(e.target as Node)) return;
					if ((e.target as Element).closest?.("[data-profile-switcher], [data-compact-toggle]")) return;
					if (panelClickOpen === "except-tabs" && (e.target as Element).closest?.("[data-url][id], [data-split-tab]")) return;
					setHorizontalExpanded(true);
				}}
			>
				{compactTabs && (
					<button
						ref={hToggleRef}
						{...hToggleAttrs}
						type="button"
						data-compact-toggle
						onClick={() => setHorizontalExpanded(prev => !prev)}
						className={`flex shrink-0 items-center justify-center text-(--text-secondary) hover:text-(--text-primary) cursor-pointer duration-150 ${horizontalCompact ? "size-8 rounded-full" : "size-9 rounded-xl"} ${isDark ? "bg-[#ffffff10] hover:bg-[#ffffff1a]" : "bg-[#00000018] hover:bg-[#00000026]"}`}
					>
						<ToggleChevron className="size-4.5 stroke-current stroke-1" />
					</button>
				)}
				<div
					className={`flex flex-1 min-w-0 items-center overflow-x-auto [scrollbar-width:none] ${horizontalCompact ? "gap-1" : "gap-1.5"}`}
					onWheel={e => {
						const el = e.currentTarget;
						if (el.scrollWidth <= el.clientWidth) return;
						if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
							el.scrollLeft += e.deltaY;
						}
					}}
					onDragOver={e => e.preventDefault()}
					onDrop={e => {
						e.preventDefault();
						const draggedId = e.dataTransfer.getData("text/tab-id");
						if (!draggedId) return;
						const container = e.currentTarget;
						const placeAtPointer = () => {
							const items = [...container.querySelectorAll<HTMLElement>(":scope > [data-top-item]")].filter(item => item.dataset.topItem !== tabKey(draggedId));
							const index = items.filter(item => {
								const r = item.getBoundingClientRect();
								return r.left + r.width / 2 < e.clientX;
							}).length;
							useTabsStore.getState().placeLoose(draggedId, index);
						};

						const el = appRoot().elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
						if (!el) {
							placeAtPointer();
							return;
						}

						const tabEl = el.closest("[data-url][id]") as HTMLElement | null;
						if (tabEl && tabEl.id) {
							const targetId = tabEl.id;
							if (targetId === draggedId) return;
							const targetTab = tabs.find(t => t.id === targetId);
							const targetGroupId = targetTab?.groupId;
							const rect = tabEl.getBoundingClientRect();
							const placeBefore = e.clientX - rect.left < rect.width / 2;
							updateTab(draggedId, { groupId: targetGroupId });
							useTabsStore.getState().moveTabRelative(draggedId, targetId, placeBefore);
							return;
						}

						const groupHeader = el.closest("[data-group-id]") as HTMLElement | null;
						const groupWrapper = el.closest("[data-group-wrapper]") as HTMLElement | null;
						const gid = groupHeader?.getAttribute("data-group-id") || groupWrapper?.getAttribute("data-group-wrapper");
						if (gid) {
							updateTab(draggedId, { groupId: gid });
							const groupTabs = useTabsStore.getState().tabs.filter(t => t.groupId === gid && t.id !== draggedId);
							if (groupTabs.length > 0) {
								const lastId = groupTabs[groupTabs.length - 1].id;
								useTabsStore.getState().moveTabRelative(draggedId, lastId, false);
							}
							return;
						}

						placeAtPointer();
					}}
				>
					{(() => {
						const renderedSplits = new Set<string>();
						return topLevelItems.map(item => {
							if (item.kind === "group") {
								const group = groups.find(g => g.id === item.id);
								return group ? (
									<Suspense key={groupKey(group.id)} fallback={null}>
										<TabGroup id={group.id} name={group.name} icon={group.icon} orientation="horizontal" compact={horizontalCompact} />
									</Suspense>
								) : null;
							}
							const tab = tabs.find(t => t.id === item.id);
							if (!tab) return null;
							const mergedSplit = looseMergedSplitFor(tab.id);
							if (mergedSplit) {
								if (renderedSplits.has(mergedSplit.id)) return null;
								renderedSplits.add(mergedSplit.id);
								return (
									<Suspense key={mergedSplit.id} fallback={null}>
										<MergedSplitRow split={mergedSplit} tabs={tabs} currentTabId={currentTab?.id} orientation="horizontal" compact={horizontalCompact} topKey={tabKey(tab.id)} />
									</Suspense>
								);
							}
							return <Tab title={tab.title} url={tab.url} id={tab.id} icon={tab.icon} displayUrl={tab.url} topKey={tabKey(tab.id)} orientation="horizontal" compact={horizontalCompact} key={tabKey(tab.id)} />;
						});
					})()}
				</div>
				{horizontalCompact ? (
					<div className="flex shrink-0 items-center gap-1">
						<ProfileSwitcher rail />
						<div className={`flex items-center rounded-3xl [&_button:not(:first-child)]:hidden [&_button]:p-1.5 [&_button]:rounded-3xl ${isDark ? "bg-[#ffffff10]" : "bg-[#00000025]"}`}>
							<NewTabButton title={isMac ? "New Tab (⌃+T) · Reopen (⌃+⇧+T)" : "New Tab (Alt+T) · Reopen (Alt+Shift+T)"} />
						</div>
					</div>
				) : (
					<div className={`flex shrink-0 items-center gap-1 p-1 rounded-xl ${isDark ? "bg-[#ffffff10]" : "bg-[#00000025]"}`}>
						<NewTabButton title={isMac ? "New Tab (⌃+T) · Reopen (⌃+⇧+T)" : "New Tab (Alt+T) · Reopen (Alt+Shift+T)"} />
						<NewGroupButton title="New Group" />
						<ProfileSwitcher />
					</div>
				)}
			</div>
		);
	};

	return (
		<ModalProvider>
			{/* clip, not hidden: the collapsed side panel reaches past the window edge, and an overflow-hidden box can still be
			    scrolled (by focus moving into a page, scrollIntoView), which slid the whole app sideways. A clipped box can't.
			    h-dvh, not h-screen: on phones 100vh reaches behind the browser's toolbars, which cut off the bottom. */}
			<div className="relative flex flex-col h-dvh w-full overflow-clip">
				{settingsLoaded && (
					<Suspense fallback={null}>
						<TopBarAnnouncements />
					</Suspense>
				)}
				<div className="relative flex flex-col flex-1 min-h-0 w-full gap-2.5 p-3 overflow-clip">
					<Shell />
					{settingsLoaded && (
						<Suspense fallback={null}>
							<StreakWinNotice />
							<ProfileCardHost />
						</Suspense>
					)}
					<div className="flex flex-col flex-1 min-h-0">
						<div
							aria-hidden={!(quickPlayerDock === "top" && quickPlayerShown)}
							inert={!(quickPlayerDock === "top" && quickPlayerShown)}
							className={`grid shrink-0 w-full transition-[grid-template-rows,padding,opacity] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${quickPlayerDock !== "top" ? "hidden" : quickPlayerShown ? "grid-rows-[1fr] pb-2.5 opacity-100" : "grid-rows-[0fr] pb-0 opacity-0 pointer-events-none"}`}
						>
							<div className="min-h-0 overflow-hidden">
								<div ref={setTopPlayerHost} className={`w-full transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${quickPlayerShown ? "translate-y-0" : "-translate-y-3"}`} />
							</div>
						</div>
						<div
							aria-hidden={!(layoutReady && tabsTop && horizontalTabsOpen)}
							inert={!(layoutReady && tabsTop && horizontalTabsOpen)}
							className={`grid shrink-0 w-full transition-[grid-template-rows,padding,opacity] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${layoutReady && tabsTop && horizontalTabsOpen ? "grid-rows-[1fr] pb-2.5 opacity-100" : "grid-rows-[0fr] pb-0 opacity-0 pointer-events-none"}`}
						>
							<div className="min-h-0 overflow-hidden">
								<div className={`w-full transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${tabsTop && horizontalTabsOpen ? "translate-y-0" : "-translate-y-3"}`}>{layoutReady && tabsTop && renderHorizontalTabBar("top")}</div>
							</div>
						</div>
						<div id="main" className={`relative flex flex-1 min-h-0 gap-2.5 ${renderedTabsLeft ? "flex-row-reverse" : ""}`}>
							{/* Ad panel (hidden for premium accounts and on narrow windows) */}
							<SideAd flipPhase={sideFlipPhase} tabsLeft={renderedTabsLeft} />
							{/* isolate: what's layered inside the page area (the tab view over the pages) stays inside it, under the
						    top bar's dropdowns and anything else stacked over the app. */}
							<div className={`relative isolate flex flex-col flex-1 min-h-0 h-[calc(100%+2px)] ${islandsMode ? "bg-transparent" : "bg-(--secondary) rounded-2xl overflow-hidden"}`}>
								{settingsLoaded && (
									<Suspense fallback={null}>
										<InlineAnnouncements excludeNewtab className={`shrink-0 z-20 ${islandsMode ? "pb-2" : "p-2.5 pb-0"}`} />
									</Suspense>
								)}
								<div ref={viewportRef} className="relative flex-1 min-h-0">
									<Suspense fallback={<ViewSkeleton page={currentTab?.url.startsWith("about:") ? getPageFromUrl(currentTab.url) : undefined} />}>
										{tabs.length > 0 ? (
											tabs.map(item => {
												const onTilePointerDown = tileById.has(item.id)
													? () => {
															if (activeEmptySlotId) setActiveEmptySlotId(null);
															if (currentTab?.id !== item.id) setCurrentTab(item.id);
														}
													: undefined;
												if (item.url.includes("about:")) {
													return (
														<div key={item.id} data-tab-frame={item.id} className={frameClass(item.id)} style={frameStyle(item.id)} onPointerDownCapture={onTilePointerDown}>
															<AboutTabPage id={item.id} url={item.url} refreshKey={item.refreshKey ?? 0} hidden={hidden(item.id)} active={currentTab?.id === item.id || tileById.has(item.id)} hasCurrent={!!currentTab} />
															{renderTileChrome(item)}
														</div>
													);
												}
												if (asleep[item.id]) {
													// The same box as the engine's (same key), so waking swaps only what's inside it and the page loads fresh.
													return (
														<div
															key={stompActive ? `st-${item.id}` : effectiveEngine === "uv" ? `uv-${item.id}` : effectiveEngine === "sj3" ? `sj3-${item.id}` : item.id}
															data-tab-frame={item.id}
															className={frameClass(item.id)}
															style={frameStyle(item.id)}
															onPointerDownCapture={onTilePointerDown}
														>
															<SleepingTab hidden={hidden(item.id)} />
															{renderTileChrome(item)}
														</div>
													);
												}
												if (stompActive) {
													// The engine's view waits for its own controller; no url gate needed.
													return (
														<div key={`st-${item.id}`} data-tab-frame={item.id} className={frameClass(item.id)} style={frameStyle(item.id)} onPointerDownCapture={onTilePointerDown}>
															<StompSite
																id={item.id}
																current={!hidden(item.id)}
																url={item.url}
																navNonce={item.navNonce}
																fromAd={item.fromAd}
																className={
																	"absolute inset-0" +
																	" " +
																	`
													${hidden(item.id) ? "opacity-0 pointer-events-none" : ""}
	                                            `
																}
															/>
															{renderTileChrome(item)}
														</div>
													);
												}
												return (
													<div key={effectiveEngine === "uv" ? `uv-${item.id}` : effectiveEngine === "sj3" ? `sj3-${item.id}` : item.id} data-tab-frame={item.id} className={frameClass(item.id)} style={frameStyle(item.id)} onPointerDownCapture={onTilePointerDown}>
														<ExternalSite
															id={item.id}
															current={!hidden(item.id)}
															engine={effectiveEngine === "uv" ? "uv" : effectiveEngine === "sj3" ? "sj3" : "sj"}
															url={externalReady ? item.url : undefined}
															navNonce={item.navNonce}
															className={
																"absolute inset-0" +
																" " +
																`
													${hidden(item.id) ? "opacity-0 pointer-events-none" : ""}
	                                            `
															}
														/>
														{renderTileChrome(item)}
													</div>
												);
											})
										) : (
											<Home />
										)}
									</Suspense>
									{tilingActive && activeSplit && (
										<Suspense fallback={null}>
											{activeSplit.tabIds.filter(isEmptySplitSlot).map(slotId => {
												const tile = tileById.get(slotId);
												if (!tile) return null;
												return (
													<div key={slotId} className={frameClass(slotId)} style={frameStyle(slotId)}>
														<EmptySplitSlot split={activeSplit} slotId={slotId} index={tile.index} tabs={tabs} asleep={asleep} islands={islandsMode} rect={tile.rect} expanded={activeEmptySlotId === slotId} viewportRef={viewportRef} onActivate={() => setActiveEmptySlotId(slotId)} />
													</div>
												);
											})}
											{splitGeom && <SplitDividers split={activeSplit} dividers={splitGeom.dividers} islands={islandsMode} containerRef={viewportRef} onDraggingChange={setResizingSplit} />}
											{splitGeom &&
												pendingSplitPlacement &&
												pendingSplitPlacement.splitId === activeSplit.id &&
												(() => {
													const pendingTab = tabs.find(t => t.id === pendingSplitPlacement.tabId);
													if (!pendingTab || activeSplit.tabIds.includes(pendingTab.id)) return null;
													return <SplitPlacementOverlay split={activeSplit} tab={pendingTab} tabs={tabs} rects={splitGeom.rects} islands={islandsMode} onClose={() => setPendingSplitPlacement(null)} />;
												})()}
										</Suspense>
									)}
									{narrowSplit && activeSplit && !previewing && (
										<Suspense fallback={null}>
											<NarrowSplitSwitcher split={activeSplit} tabs={tabs} currentTabId={currentTab?.id} />
										</Suspense>
									)}
									{layoutReady && tabView && (
										<Suspense fallback={null}>
											<TabView />
										</Suspense>
									)}
								</div>
								{/* Painted above child views so full-bleed pages (e.g. artist banners) never cover the view's inset border. */}
								{!islandsMode && <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-40 rounded-2xl inset-shadow-(--inset-shadow-primary)" />}
							</div>
							<div
								aria-hidden={!sideColumnVisible}
								inert={!sideColumnVisible}
								className={
									`flex flex-col shrink-0 gap-2.5 ${sideColumnTransition}` +
									" " +
									`
                            ${!sideColumnVisible ? `w-0 ${renderedTabsLeft ? "-mr-2.5 -translate-x-4" : "-ml-2.5 translate-x-4"} opacity-0 pointer-events-none overflow-hidden` : `${panelsOpen ? "w-78" : rail ? "w-11" : "w-10"} opacity-100 translate-x-0`}
                            ${renderedTabsLeft ? "items-end" : ""}
                            ${!layoutReady ? "hidden" : ""}
						`
								}
							>
								<div
									className={
										"flex shrink-0 w-full gap-2 items-center bg-(--secondary) hover:bg-(--tertiary) inset-shadow-(--inset-shadow-primary) *:pointer-events-none cursor-pointer transition-[height,border-radius,background-color] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]" +
										" " +
										`
                                ${rail ? "h-11 justify-center rounded-3xl" : panelsOpen ? "h-10 px-2.5 justify-between rounded-xl" : "h-10 justify-center rounded-xl"}
                            `
									}
									title={panelsOpen ? "Close Panels" : "Open Panels"}
									onMouseDown={() => {
										panelsOpen ? setPanelsOpen(false) : setPanelsOpen(true);
									}}
								>
									{renderedTabsLeft ? (
										<>
											{panelsOpen ? <ChevronLeftIcon className="size-6 stroke-2 stroke-current" /> : <ChevronRightIcon className={`size-6 stroke-2 stroke-current ${rail ? "translate-x-px" : ""}`} />}
											{panelsOpen && <span className="font-semibold">Close Panels</span>}
											{panelsOpen && <span className="size-6" />}
										</>
									) : (
										<>
											<ChevronLeftIcon
												className={
													"size-6 stroke-2 stroke-current" +
													" " +
													`
                                    ${panelsOpen ? "opacity-0" : "opacity-100"}
                                    ${rail ? "-translate-x-px" : ""}
                                `
												}
											/>
											{panelsOpen && (
												<>
													<span className="font-semibold">Close Panels</span>
													<ChevronRightIcon className="size-6 stroke-2 stroke-current" />
												</>
											)}
										</>
									)}
								</div>
								{/* tabs panel (the tab view shows the tabs instead while the tab view setting is on). Neither renders
							    before the layout is known: with no settings yet the tab view reads as off, and the floating list flashed. */}
								{layoutReady && (
									<div
										ref={tabsRef}
										aria-hidden={!tabsPanelExpanded}
										inert={!tabsPanelExpanded}
										className={
											"flex flex-col basis-0 min-h-0 bg-(--secondary) inset-shadow-(--inset-shadow-primary) overflow-hidden transition-[flex-grow,margin,width,border-radius,opacity,transform] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]" +
											" " +
											`
	                                ${peek ? "w-50" : "w-full"}
	                                ${rail ? "rounded-3xl" : "rounded-2xl"}
	                                ${tabsPanelExpanded ? "grow mb-0 opacity-100 translate-y-0 scale-100" : "grow-0 -mb-2.5 opacity-0 -translate-y-3 scale-[0.97] pointer-events-none"}
	                            `
										}
										// Open on click (capture), not mousedown: widening on mousedown moved the button out from
										// under the cursor before mouseup, so collapsed items never got their click.
										onClickCapture={e => {
											if (panelsOpen || panelClickOpen === "off") return;
											// Clicks in a menu opened from the panel arrive here too (React passes portal events up its own
											// tree), but they're not in the panel. The profile switcher opens its own menu.
											if (!e.currentTarget.contains(e.target as Node)) return;
											if ((e.target as Element).closest?.("[data-profile-switcher]")) return;
											if (panelClickOpen === "except-tabs" && (e.target as Element).closest?.("[data-url][id], [data-split-tab]")) return;
											setPanelsOpen(true);
										}}
									>
										{showTabListContent && renderTabList(rail, peek, panelsOpen)}
									</div>
								)}
								<div
									aria-hidden={!sidePlayerActive}
									inert={!sidePlayerActive}
									className={
										quickPlayerDock !== "side"
											? "hidden!"
											: `flex flex-col w-full min-h-0 transition-[flex-grow,flex-basis,margin,opacity,transform] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${
													sidePlayerExpanded
														? rail
															? `${railVolumeOpen ? "basis-[18.25rem]" : "basis-[11.75rem]"} grow-0 mt-0 opacity-100 translate-y-0 scale-100`
															: `${playerView === "bigplayer" ? "grow-[1.3]" : "grow"} basis-0 mt-0 opacity-100 translate-y-0 scale-100`
														: "grow-0 basis-0 -mt-2.5 opacity-0 translate-y-3 scale-[0.97] overflow-hidden pointer-events-none"
												}`
									}
								>
									<div ref={setSidePlayerHost} className="flex-1 min-h-0 w-full h-full" />
								</div>
							</div>
						</div>
						<div
							aria-hidden={!(layoutReady && tabsBottom && horizontalTabsOpen)}
							inert={!(layoutReady && tabsBottom && horizontalTabsOpen)}
							className={`grid shrink-0 w-full transition-[grid-template-rows,padding,opacity] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${layoutReady && tabsBottom && horizontalTabsOpen ? "grid-rows-[1fr] pt-2.5 opacity-100" : "grid-rows-[0fr] pt-0 opacity-0 pointer-events-none"}`}
						>
							<div className="min-h-0 overflow-hidden">
								<div className={`w-full transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${tabsBottom && horizontalTabsOpen ? "translate-y-0" : "translate-y-3"}`}>{layoutReady && tabsBottom && renderHorizontalTabBar("bottom")}</div>
							</div>
						</div>
						<div
							aria-hidden={!(quickPlayerDock === "bottom" && quickPlayerShown)}
							inert={!(quickPlayerDock === "bottom" && quickPlayerShown)}
							className={`grid shrink-0 w-full transition-[grid-template-rows,padding,opacity] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${quickPlayerDock !== "bottom" ? "hidden" : quickPlayerShown ? "grid-rows-[1fr] pt-2.5 opacity-100" : "grid-rows-[0fr] pt-0 opacity-0 pointer-events-none"}`}
						>
							<div className="min-h-0 overflow-hidden">
								<div ref={setBottomPlayerHost} className={`w-full transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${quickPlayerShown ? "translate-y-0" : "translate-y-3"}`} />
							</div>
						</div>
						{hasMusic && (
							<Suspense fallback={null}>
								<QuickPlayer dock={quickPlayerDock} portalHost={quickPlayerHost} panelsOpen={panelsOpen} visible={quickPlayerShown} tabsLeft={renderedTabsLeft} onRailVolumeOpenChange={setRailVolumeOpen} onOpenPanels={() => panelClickOpen !== "off" && setPanelsOpen(true)} />
							</Suspense>
						)}
						{settingsLoaded && (
							<Suspense fallback={null}>
								<MusicAdBreak bottomBar={(quickPlayerDock === "bottom" && quickPlayerShown) || (layoutReady && tabsBottom && horizontalTabsOpen)} />
								<CornerAdPlayer />
								<RewardedAdOverlay />
								<AnnouncementHost />
								<UpdateToast />
							</Suspense>
						)}
					</div>
				</div>
			</div>
		</ModalProvider>
	);
};

export default App;

/** A web tab that's asleep (libs/tabSleep.ts). Seen in the tab view's card; opening the tab loads its page again. */
const SleepingTab = ({ hidden }: { hidden: boolean }) => (
	<div className={`absolute inset-0 flex flex-col items-center justify-center gap-2 p-4 text-center text-(--text-secondary) duration-150 ${hidden ? "opacity-0 invisible" : ""}`}>
		<MoonIcon className="size-8 text-(--text-tertiary)" />
		<HolyText as="p" className="text-sm font-semibold" text="This tab is asleep to save memory." />
		<HolyText as="p" className="text-xs" text="It loads again when you open it." />
	</div>
);

/**
 * An about: tab's page. Memoized on plain values: App renders again on every change to any tab (a title, a
 * history entry, a page's url), and each of those used to render every open page again with it.
 */
const AboutTabPage = memo(({ id, url, refreshKey, hidden, active, hasCurrent }: { id: string; url: string; refreshKey: number; hidden: boolean; active: boolean; hasCurrent: boolean }) => {
	const pageName = getPageFromUrl(url);
	const viewKey = `${id}-${refreshKey}`;
	const pageClass = `absolute inset-0 duration-150 ${hidden ? "opacity-0 translate-y-2 pointer-events-none invisible" : ""}`;

	if (!pageName || !aboutPages[pageName]) {
		return hasCurrent ? (
			<View key={viewKey} id={id} hidden={hidden}>
				<Home key={viewKey} className={pageClass} />
			</View>
		) : null;
	}

	const pageConfig = aboutPages[pageName];
	const PageComponent = pageConfig.component;
	const query = pageConfig.hasQuery ? getQueryFromUrl(url) : undefined;

	if (pageName === "newtab") {
		return hasCurrent ? (
			<View key={viewKey} id={id} hidden={hidden}>
				<PageComponent key={viewKey} className={pageClass} query={query} active={active} />
			</View>
		) : null;
	}

	return (
		<View key={viewKey} id={id} hidden={hidden}>
			{/* Pages load the first time they're opened (aboutPages.tsx): the spinner shows in this tab only. */}
			<Suspense
				fallback={
					<div className={`absolute inset-0 ${hidden ? "hidden" : ""}`}>
						<ViewSkeleton page={pageName} />
					</div>
				}
			>
				<PageComponent key={viewKey} query={query} className={pageClass} {...(pageName === "games" ? { active } : {})} />
			</Suspense>
		</View>
	);
});

/** The widest ad the side panel takes (300×250, 300×600); a wider one is dropped so it never widens the rail. */
const MAX_SIDE_AD_WIDTH = 300;
/**
 * Single responsive sidebar banner: shows the 300x600 skyscraper (`left-rail-2`) when the
 * sidebar has room for it, and automatically swaps to the 300x250 box (`left-rail-1`) on
 * shorter viewports or when the window is resized smaller.
 */
const SKYSCRAPER_MIN_HEIGHT = 600;
type SideSlotName = "left-rail-2" | "left-rail-1";

const SideAd = memo(function SideAd({ flipPhase, tabsLeft }: { flipPhase: "idle" | "out" | "reposition"; tabsLeft: boolean }) {
	const show = useShowAds();
	// An hour without ads, for anyone who chooses to watch a rewarded ad (rewarded-ad.ts); shown while one is ready.
	const rewardReady = useRewardedAd(state => state.ready);
	// An ad of our own, when the server names a unit (the ad partner's rewarded slot loads by itself).
	useEffect(() => {
		if (show) void prepareRewardedAd();
	}, [show]);
	const [closed, setClosed] = useState(false);
	const active = show && !closed;
	const [adMounted, setAdMounted] = useState(active);
	const [adShown, setAdShown] = useState(active);
	const panelRef = useRef<HTMLDivElement>(null);
	const [slot, setSlot] = useState<SideSlotName>(() => (typeof window !== "undefined" && window.innerHeight < 700 ? "left-rail-1" : "left-rail-2"));

	useEffect(() => {
		if (!closed) return;
		const t = window.setTimeout(() => setClosed(false), (5 + Math.random() * 5) * 60_000);
		return () => window.clearTimeout(t);
	}, [closed]);

	useEffect(() => {
		if (active) {
			setAdMounted(true);
			if (reducedMotion()) {
				setAdShown(true);
				return;
			}
			let inner = 0;
			const outer = requestAnimationFrame(() => {
				inner = requestAnimationFrame(() => setAdShown(true));
			});
			return () => {
				cancelAnimationFrame(outer);
				cancelAnimationFrame(inner);
			};
		}
		setAdShown(false);
		if (!adMounted) return;
		const timer = window.setTimeout(() => setAdMounted(false), reducedMotion() ? 0 : 320);
		return () => window.clearTimeout(timer);
	}, [active, adMounted]);

	useEffect(() => {
		const el = panelRef.current;
		if (!el) return;
		let debounce = 0;
		const measure = (immediate: boolean) => {
			const usable = el.clientHeight - 56;
			const next: SideSlotName = usable >= SKYSCRAPER_MIN_HEIGHT ? "left-rail-2" : "left-rail-1";
			if (immediate) {
				setSlot(next);
				return;
			}
			window.clearTimeout(debounce);
			debounce = window.setTimeout(() => setSlot(next), 150);
		};
		measure(true);
		const ro = new ResizeObserver(() => measure(false));
		ro.observe(el);
		return () => {
			window.clearTimeout(debounce);
			ro.disconnect();
		};
	}, [adMounted]);

	if (!adMounted) return null;
	// SideAd always sits opposite the sidebar (left edge when tabs are on the right, right edge when tabs are on the left).
	const adOnRight = tabsLeft;
	const adVisible = adShown && flipPhase === "idle";
	const adTransition = flipPhase === "reposition" ? "transition-none" : flipPhase === "out" ? "transition-[grid-template-columns,margin,opacity,transform] duration-200 ease-[cubic-bezier(0.4,0,1,1)]" : "transition-[grid-template-columns,margin,opacity,transform] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]";

	return (
		// As wide as its ad, up to 300px: single responsive banner, no scrolling stack.
		<div aria-hidden={!adVisible} inert={!adVisible} className={`hidden lg:grid shrink-0 h-full ${adTransition} ${adVisible ? "grid-cols-[1fr] opacity-100 translate-x-0" : `grid-cols-[0fr] ${adOnRight ? "-ml-2.5 translate-x-4" : "-mr-2.5 -translate-x-4"} opacity-0 pointer-events-none`}`}>
			<div className="min-w-0 h-full overflow-hidden">
				<div ref={panelRef} className="flex flex-col h-full min-w-44 max-w-79 rounded-2xl bg-(--secondary) inset-shadow-(--inset-shadow-primary) overflow-hidden">
					<div className="shrink-0 m-2 p-2 pb-1.5 bg-(--secondary)">
						<button className="flex items-center gap-1.5 w-full justify-center px-2 py-1 rounded-lg text-xs font-medium text-(--text-secondary) hover:text-(--text-primary) hover:bg-(--text-primary)/10 cursor-pointer duration-150" title="Close ads" onClick={() => setClosed(true)}>
							<XMarkIcon className="size-3.5" />
							Close
						</button>
						{rewardReady && (
							<button className="mt-1 flex items-center gap-1.5 w-full justify-center px-2 py-1 rounded-lg text-xs font-semibold text-(--text-primary) bg-(--text-primary)/8 hover:bg-(--text-primary)/15 cursor-pointer duration-150" onClick={() => void watchForAdFree()}>
								<GiftIcon className="size-3.5" />
								<HolyText text="1 hour without ads" />
							</button>
						)}
					</div>
					<div className="flex flex-col items-center justify-center px-2 pb-2 flex-1 overflow-hidden">
						<RevSlot key={slot} name={slot} fallbackSlot={slot === "left-rail-2" ? "left-rail-1" : undefined} maxWidth={MAX_SIDE_AD_WIDTH} showFallback className="max-w-full overflow-hidden" />
					</div>
				</div>
			</div>
		</div>
	);
});

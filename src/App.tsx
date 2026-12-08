import { config as fontAwesomeConfig } from "@fortawesome/fontawesome-svg-core";
import { ChevronLeftIcon, ChevronRightIcon, Cog6ToothIcon, GiftIcon, MoonIcon, XMarkIcon } from "@heroicons/react/24/solid";
import { createId } from "@paralleldrive/cuid2";
import { lazy, memo, Suspense, useEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { Api } from "./Api";
import { RevSlot, TabsAd, useShowAds } from "./components/AdBanner";
import { HolyText } from "./components/common/HolyText";
import { CornerAdPlayer } from "./components/CornerAdPlayer";
import { MusicAdBreak } from "./components/MusicAdBreak";
import { ProfileCardHost } from "./components/ProfileCard";
import { StreakWinNotice } from "./components/StreakBadge";
import { Tab } from "./components/Tab";
import Shell from "./gui/Shell";
import { NewGroupButton, NewTabButton } from "./gui/tabBatch";
import { ProfileSwitcher } from "./gui/TabProfiles";
import { isPhoneScreen } from "./libs/bootCache";
import { appRoot } from "./libs/cloak";
import { scrollParent } from "./libs/dragFeel";
import type { detailProps } from "./libs/eventBus";

const QuickPlayer = lazy(() => import("./gui/QuickPlayer").then(module => ({ default: module.QuickPlayer })));
const Home = lazy(() => import("./views/Home"));
const ExternalSite = lazy(() => import("./views/ExternalSite"));
const StompSite = lazy(() => import("./views/StompSite"));
const TabView = lazy(() => import("./gui/TabView").then(module => ({ default: module.TabView })));

import type { Controller } from "@mercuryworkshop/scramjet-controller";
import { ModalProvider } from "./components/Modal/ModalContext";
import { SpinnerLoader } from "./components/SsrLoader";
import TabGroup from "./components/TabGroup";
import { startExtensions } from "./extensions/runtime";
import { View } from "./gui/View";
import { aboutPages, getPageFromUrl, getQueryFromUrl, openLibraryPage } from "./libs/aboutPages";
import { IS_FIREFOX } from "./libs/device";
import { startGameSaveSync } from "./libs/gameSaves";
import { startHistoryBackup } from "./libs/historyBackup";
import { init, quickLinks } from "./libs/init";
import { applyMotionSetting, MOTION_SETTING } from "./libs/motion";
import { startProfileRules } from "./libs/profileRules";
import { isPlayerUrl, togglePlay } from "./libs/playback";
import { bootStomp, useStompStore } from "./libs/stompEngine";
import { initTheme } from "./libs/theme";
import { startTabSleep } from "./libs/tabSleep";
import { groupKey, tabKey, tabsInOrder, topLevel, useMusicStore, usePanelsStore, useSettingsStore, useTabSleepStore, useTabsStore } from "./store";
import { getProxy, isProxyEngine, isWebOS, type ProxyEngine, SettingsPath, TAB_VIEW_SETTING, wispURL } from "./types";
import { watchForAdFree } from "./libs/music-ads";
import { prepareRewardedAd, useRewardedAd } from "./libs/rewarded-ad";

declare global {
	interface Window {
		scramjetController?: Controller;
		scramjetReady?: Promise<void>;
		appReady?: Promise<void>;
		/** The bundled games are copied into the virtual drive (init.ts copies them in the background). */
		gamesReady?: Promise<void>;
	}
}

// Font Awesome's styles come from index.css, in the base layer; its own copy (unlayered) would override every
// size utility on its icons. Set before any icon renders: it adds that copy on the first one.
fontAwesomeConfig.autoAddCss = false;

let serviceWorkerInit: Promise<void> | undefined;

const waitForServiceWorker = async (scope: string, scriptURL: string): Promise<ServiceWorker> => {
	let registration = await navigator.serviceWorker.getRegistration(scope);

	if (!registration) {
		registration = await navigator.serviceWorker.register(scriptURL, { scope });
	}

	registration.update().catch(() => undefined);

	// Prefer the already-active worker. An updated worker can't activate while the old one still has fetch
	// events in flight (e.g. stalled proxy requests), so waiting on it would time out and break the proxy.
	// The update takes over on its own once the old worker goes idle.
	let worker = registration.active ?? registration.waiting ?? registration.installing;

	if (!worker) {
		throw new Error(`No service worker found: ${scope}`);
	}

	if (worker.state !== "activated") {
		await new Promise<void>((resolve, reject) => {
			const timeout = window.setTimeout(() => {
				cleanup();
				reject(new Error(`Service worker activation timed out: ${scope}`));
			}, 15_000);

			const finish = () => {
				if (worker!.state === "activated") {
					cleanup();
					resolve();
				} else if (worker!.state === "redundant") {
					cleanup();
					reject(new Error(`Service worker became redundant: ${scope}`));
				}
			};

			const cleanup = () => {
				window.clearTimeout(timeout);
				worker!.removeEventListener("statechange", finish);
			};

			worker!.addEventListener("statechange", finish);
			finish();
		});
	}

	const expectedScript = new URL(scriptURL, location.href).href;

	const isExpectedController = () => navigator.serviceWorker.controller?.scriptURL === expectedScript;

	// An active worker that doesn't control this page yet (first visit, hard reload) is asked to claim it,
	// which takes a moment instead of a second page load. Reloading stays the fallback.
	if (!isExpectedController()) {
		await new Promise<void>(resolve => {
			const done = () => {
				window.clearTimeout(timeout);
				navigator.serviceWorker.removeEventListener("controllerchange", done);
				resolve();
			};
			const timeout = window.setTimeout(done, 2000);
			navigator.serviceWorker.addEventListener("controllerchange", done);
			(registration.active ?? worker)?.postMessage("claim");
		});
	}

	if (!isExpectedController()) {
		const reloadKey = "fracital-sw-controller-reload";
		const previousReload = sessionStorage.getItem(reloadKey);

		if (previousReload !== expectedScript) {
			sessionStorage.setItem(reloadKey, expectedScript);
			window.location.reload();

			await new Promise<never>(() => undefined);
		}
	}

	await new Promise<void>((resolve, reject) => {
		if (isExpectedController()) {
			sessionStorage.removeItem("fracital-sw-controller-reload");
			resolve();
			return;
		}

		const timeout = window.setTimeout(() => {
			cleanup();
			reject(new Error(`Service worker did not take control: ${scope}`));
		}, 15_000);

		const finish = () => {
			if (!isExpectedController()) return;

			cleanup();
			sessionStorage.removeItem("fracital-sw-controller-reload");
			resolve();
		};

		const cleanup = () => {
			window.clearTimeout(timeout);
			navigator.serviceWorker.removeEventListener("controllerchange", finish);
		};

		navigator.serviceWorker.addEventListener("controllerchange", finish);
		finish();
	});

	// Return the worker that actually controls the page.
	worker = registration.active ?? worker;

	return worker;
};

declare const __BUILD_STAMP__: string;

const classicScriptLoads = new Map<string, Promise<void>>();
const loadClassicScript = (src: string) => {
	const existing = classicScriptLoads.get(src);
	if (existing) return existing;
	const promise = new Promise<void>((resolve, reject) => {
		const script = document.createElement("script");
		script.src = src;
		script.async = false;
		script.onload = () => resolve();
		script.onerror = () => {
			classicScriptLoads.delete(src);
			reject(new Error(`Failed to load ${src}`));
		};
		document.head.appendChild(script);
	});
	classicScriptLoads.set(src, promise);
	return promise;
};

const regSw = async () => {
	if (!("serviceWorker" in navigator)) throw new Error("Service workers are not supported in this browser");
	const coreUrl = import.meta.env.DEV ? "/vendor/core.js" : `/vendor/core.${__BUILD_STAMP__}.js`;
	const ctlUrl = import.meta.env.DEV ? "/vendor/ctl.js" : `/vendor/ctl.${__BUILD_STAMP__}.js`;
	// Wait for ctl.<stamp>.js to finish executing before importing the ESM wrapper,
	// because @mercuryworkshop/scramjet-controller destructures globalThis.$scramjetController at evaluation time.
	const [, , serviceWorker, { ResilientTransport }] = await Promise.all([loadClassicScript(coreUrl), loadClassicScript(ctlUrl), waitForServiceWorker("./", "./sw.js"), import("./libs/resilientTransport")]);
	const { Controller } = await import("@mercuryworkshop/scramjet-controller");
	const scramjet = new Controller({
		serviceworker: serviceWorker,
		transport: new ResilientTransport({
			wisp: wispURL,
		}),
	});
	// A worker of a new build takes the page over a moment after a visit begins (sw.js differs with every build,
	// and the new worker claims its clients). It knows no controller, and the controller would go on talking to
	// the worker it was made with, which is gone: every proxied request after that was let through to the server
	// until a reload. The controller registers with the worker that controls the page now. (public/sw.js holds a
	// request that arrives before it has.)
	navigator.serviceWorker.addEventListener("controllerchange", () => {
		const worker = navigator.serviceWorker.controller;
		if (!worker || worker === scramjet.serviceWorkerController) return;
		scramjet.serviceWorkerController = worker;
		(scramjet as unknown as { setupMessagePort(): void }).setupMessagePort();
	});
	// The SW only routes a frame's requests after the controller handshake finishes.
	await scramjet.wait();
	window.scramjetController = scramjet;
};

const bootScramjet = () => {
	if (isWebOS) return Promise.resolve();
	if (!serviceWorkerInit) {
		serviceWorkerInit = regSw().catch(error => {
			serviceWorkerInit = undefined;
			console.error("Proxy service worker initialization failed:", error);
			throw error;
		});
		window.scramjetReady = serviceWorkerInit;
	}
	return serviceWorkerInit;
};

let bootstrapPromise: Promise<void> | undefined;

const App = () => {
	const settings = useSettingsStore(state => state.settings);
	const setSettings = useSettingsStore(state => state.setSettings);
	const setManySettings = useSettingsStore(state => state.setManySettings);

	const location = useLocation();
	const pathname = location.pathname.replace("/", "");

	const setPanelsOpen = usePanelsStore(state => state.setPanelsOpen);

	const tabs = useTabsStore(state => state.tabs);
	const groups = useTabsStore(state => state.groups);
	const layout = useTabsStore(state => state.layout);
	const currentTab = tabs.find(tab => tab.current === true);
	const setCurrentTab = useTabsStore(state => state.setCurrentTab);
	const panelsOpen = usePanelsStore(state => state.panelsOpen);
	const tabsLeft = useSettingsStore(state => state.settings["tabs-position"] === "left");
	/** How clicks inside the collapsed side panel open it: "anywhere", "except-tabs" (default) or "off". */
	const panelClickOpen = useSettingsStore(state => (["anywhere", "except-tabs", "off"].includes(state.settings["panel-click-open"]) ? state.settings["panel-click-open"] : "except-tabs")) as "anywhere" | "except-tabs" | "off";
	const rail = !panelsOpen && settings["compact-tabs"] === true;
	const peek = !panelsOpen && settings["compact-tabs"] !== true;
	/** The tab view setting: the tabs move from the side panel into the tab view, opened from the top bar. */
	const tabView = settings[TAB_VIEW_SETTING] === true;
	/** The tab layout settings are known (read, or last time's copy until they are; see bootCache). */
	const layoutReady = useSettingsStore(state => state.layoutReady);
	const tabViewOpen = usePanelsStore(state => state.tabViewOpen);
	/** While the tab view is open every tab's page shows, scaled into its card. */
	const previewing = tabView && tabViewOpen;
	const hidden = (id: string) => !!currentTab && currentTab.id !== id && !previewing;
	/** The box around a tab's page; the tab view moves and scales it (see TabView). */
	const frameClass = (id: string) => `absolute inset-0 ${hidden(id) ? "pointer-events-none" : ""}`;
	// Rail containers use rounded-3xl, not rounded-full: on the 40px rail 24px is clamped to a full pill, and
	// unlike rounded-full it animates smoothly from the open panel's rounded-2xl.
	const playerView = useMusicStore(state => state.playerView);
	// The side player stays mounted (it owns the <audio> element) but is hidden while the full player tab is
	// focused, and while there's no song and nothing queued.
	const playerTabOpen = isPlayerUrl(currentTab?.url);
	const hasMusic = useMusicStore(state => !!state.currentTrack || state.queue.length > 0);

	const asleep = useTabSleepStore(state => state.asleep);
	const newTab = useTabsStore(state => state.newTab);
	const closeTab = useTabsStore(state => state.closeTab);
	const updateTab = useTabsStore(state => state.updateTab);

	const [platform, setPlatform] = useState<string>("");
	const [proxy, setProxy] = useState<ProxyEngine>("st");
	const [proxyReady, setProxyReady] = useState(false);
	const proxyUserChangedRef = useRef(false);

	const tabsRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		bootstrapPromise ??= (async () => {
			await Api();
			// The theme needs only the file system: it loads while init brings settings up to date.
			const theme = initTheme();
			await init();
			await theme;
			startHistoryBackup();
			// After the bundled games are on disk, so their saves can be matched.
			void window.gamesReady?.then(startGameSaveSync);
		})();
		window.appReady = bootstrapPromise;
		void bootstrapPromise;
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
		const getProx = async () => {
			if (window.appReady) await window.appReady.catch(() => undefined);
			const savedProxy = await getProxy();
			if (!proxyUserChangedRef.current) setProxy(savedProxy);
		};
		const handleProxyChange = (event: Event) => {
			const newProxy = (event as CustomEvent<{ proxy: unknown }>).detail.proxy;
			if (isProxyEngine(newProxy)) {
				proxyUserChangedRef.current = true;
				setProxy(newProxy);
			}
		};
		getProx();
		window.addEventListener("proxy-change", handleProxyChange);
		return () => window.removeEventListener("proxy-change", handleProxyChange);
	}, []);

	const stompActive = proxy === "st";
	// Scramjet (core.js + ctl.js + sw.js + libcurl-transport) boots lazily only when SJ or UV is selected.
	useEffect(() => {
		if (stompActive || proxyReady) return;
		void bootScramjet()
			.then(() => setProxyReady(true))
			.catch(() => setProxyReady(false));
	}, [stompActive, proxyReady]);
	// UV boots its transport the first time it's chosen; its tabs wait for that.
	const [uvReady, setUvReady] = useState(false);
	useEffect(() => {
		if (proxy !== "uv" || uvReady) return;
		void import("./libs/uvEngine")
			.then(({ bootUv }) => bootUv())
			.then(() => setUvReady(true))
			.catch(error => console.error("UV failed to start:", error));
	}, [proxy, uvReady]);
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

	useEffect(() => {
		useStompStore.setState({ active: stompActive });
		if (!stompActive || isWebOS) return;
		// Defer background STomp pre-boot slightly so React + Filer finish first paint
		// before SW activation, WASM compilation, and uBO snapshot loading hit Firefox's
		// shared content process. (Opening a web tab calls bootStomp() immediately.)
		const timer = window.setTimeout(
			() => {
				void bootStomp().catch(() => undefined);
			},
			IS_FIREFOX ? 500 : 100,
		);
		return () => window.clearTimeout(timer);
	}, [stompActive]);

	useEffect(() => {
		// Use the store value; re-reading settings.json here races with loadTheme's write
		if (window.fr && typeof settings.theme === "string") void initTheme(settings.theme);
	}, [settings.theme]);

	useEffect(() => {
		applyMotionSetting(settings[MOTION_SETTING]);
	}, [settings[MOTION_SETTING]]);

	// Extensions (about:extensions) run in proxied pages; this starts the ones that are on and follows their settings.
	useEffect(() => startExtensions(), []);

	// The active tab profile's site rules and focus mode.
	useEffect(() => startProfileRules(), []);

	// Web tabs left in the background past the Settings timer sleep until they're opened again.
	useEffect(() => startTabSleep(), []);

	useEffect(() => {
		const getSettings = async () => {
			if (window.appReady) await window.appReady.catch(() => undefined);
			try {
				if (!window.fr?.fs) throw new Error("Filer API is not initialized");
				const settingsData = await window.fr.fs.promises.readFile(SettingsPath, "utf-8");
				const parsedSettings = JSON.parse(settingsData);
				if (parsedSettings && typeof parsedSettings === "object") {
					setManySettings(parsedSettings);
				}
			} catch (error) {
				console.error("Error reading settings.json:", error);
				setManySettings({
					theme: "default",
					proxy: "st",
					quicklinks: quickLinks,
					"compact-tabs": false,
				});
			} finally {
				// Phones always open in Big Screen; not saved, so the setting still holds on bigger screens.
				if (isPhoneScreen()) setSettings(TAB_VIEW_SETTING, true);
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
				const iconStr = typeof detail.icon === "string" ? detail.icon : undefined;
				useTabsStore.getState().pushHistory(detail.id, {
					url: detail.url,
					title: detail.title,
					icon: iconStr,
					displayUrl: detail.displayUrl,
				});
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
				const tab = tabs.find(t => t.id === tabId);
				if (tab && tab.url.includes("about:")) {
					useTabsStore.getState().refreshTab(tabId);
				}
			}
		};
		window.addEventListener("reload-tab", refreshHandler);
		return () => window.removeEventListener("reload-tab", refreshHandler);
	}, [tabs]);

	useEffect(() => {
		let detectedPlatform = "";
		if ("userAgentData" in navigator && navigator.userAgentData) {
			// @ts-expect-error: userAgentData is not yet in TypeScript's Navigator type
			detectedPlatform = navigator.userAgentData.platform || "";
		} else if ("platform" in navigator) {
			detectedPlatform = navigator.platform || "";
		} else {
			const ua = (navigator as Navigator).userAgent;
			if (/Windows/i.test(ua)) detectedPlatform = "Windows";
			else if (/Macintosh|Mac OS X/i.test(ua)) detectedPlatform = "Mac";
			else if (/Linux/i.test(ua)) detectedPlatform = "Linux";
			else if (/Android/i.test(ua)) detectedPlatform = "Android";
			else if (/iPhone|iPad|iPod/i.test(ua)) detectedPlatform = "iOS";
			else detectedPlatform = "Unknown";
		}
		setPlatform(detectedPlatform);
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
		const list = scrollParent(spot ?? null);
		if (spot && list) {
			const r = spot.getBoundingClientRect();
			const box = list.getBoundingClientRect();
			if (r.top < box.top) list.scrollTop -= box.top - r.top + 8;
			else if (r.bottom > box.bottom) list.scrollTop += r.bottom - box.bottom + 8;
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
	}, [location.pathname]);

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
			const key = e.key.toLowerCase();
			const { tabs: liveTabs, newTab: openTab, closeTab: dropTab } = useTabsStore.getState();
			const activeTab = liveTabs.find(t => t.current);
			const { panelsOpen: isOpen, setPanelsOpen: setOpen } = usePanelsStore.getState();

			if (platform.includes("Mac")) {
				if (e.shiftKey && e.ctrlKey && key === "s") {
					openTab({
						id: createId(),
						title: "Settings",
						url: "about:settings",
						icon: <Cog6ToothIcon className="size-5" />,
						displayUrl: "about:settings",
					});
				} else if (e.ctrlKey && key === "s") {
					setOpen(!isOpen);
				}
				if (e.ctrlKey && key === "t") {
					openTab({
						id: createId(),
						title: "New Tab",
						url: "about:newtab",
						displayUrl: "about:newtab",
					});
				}
				if (e.ctrlKey && key === "w") {
					if (activeTab?.id) {
						dropTab(activeTab.id);
					}
				}
				if (e.ctrlKey && key === "q") {
					liveTabs.forEach(tab => {
						dropTab(tab.id);
					});
				}
			} else {
				if (e.altKey && key === "s") {
					setOpen(!isOpen);
				}
				if (e.altKey && key === "t") {
					openTab({
						id: createId(),
						title: "New Tab",
						url: "about:newtab",
						displayUrl: "about:newtab",
					});
				}
				if (e.altKey && key === "w") {
					if (activeTab?.id) {
						dropTab(activeTab.id);
					}
				}
				if (e.altKey && key === "q") {
					liveTabs.forEach(tab => {
						dropTab(tab.id);
					});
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
	}, []);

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

	/** The side panel's tab list and its new tab/group buttons. */
	const renderTabList = (listRail: boolean, listPeek: boolean, adEnabled: boolean) => (
		<>
			<div
				className={`relative flex w-full flex-1 min-h-0 overflow-auto flex-col items-stretch duration-200 ${listRail ? "gap-1 p-1 [scrollbar-width:none]" : "gap-2 p-2"}`}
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
				{topLevel({ tabs, groups, layout }).map(item => {
					if (item.kind === "group") {
						const group = groups.find(g => g.id === item.id);
						return group ? <TabGroup key={groupKey(group.id)} id={group.id} name={group.name} icon={group.icon} /> : null;
					}
					const tab = tabs.find(t => t.id === item.id);
					return tab ? <Tab title={tab.title} url={tab.url} id={tab.id} icon={tab.icon} displayUrl={tab.url} topKey={tabKey(tab.id)} key={tabKey(tab.id)} /> : null;
				})}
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
						? "flex w-[calc(100%-0.5rem)] m-1 p-0 rounded-3xl justify-center [&_button:not(:first-child)]:hidden [&_button]:p-1.5 [&_button]:rounded-3xl"
						: `flex min-max-1 w-[calc(100%-1rem)] m-2 p-1 rounded-xl items-start justify-between gap-1 ${listPeek && tabsLeft ? "flex-row-reverse [&>div]:flex-row-reverse" : ""}`) +
					" " +
					`
	                                    ${settings.brightness === "dark" ? "bg-[#ffffff10]" : "bg-[#00000025]"}
	                                `
				}
			>
				<div className="flex gap-1">
					<NewTabButton title={platform.includes("Mac") ? "New Tab ⌃ + T" : "New Tab: Alt + T"} />
					{/* Hidden in the icon rail, which keeps only the new tab button. */}
					<NewGroupButton title={platform.includes("Mac") ? "New Group ⌃ + T" : "New Group: Alt + T"} className={listRail ? "hidden!" : ""} />
				</div>
				{/* The rail has no room in this bar; its profile switcher sits above it. */}
				<div className="flex min-w-0 gap-0.5 items-center h-full">{!listRail && <ProfileSwitcher />}</div>
			</div>
		</>
	);

	return (
		<ModalProvider>
			{/* clip, not hidden: the collapsed side panel reaches past the window edge, and an overflow-hidden box can still be
			    scrolled (by focus moving into a page, scrollIntoView), which slid the whole app sideways. A clipped box can't.
			    h-dvh, not h-screen: on phones 100vh reaches behind the browser's toolbars, which cut off the bottom. */}
			<div className="relative flex flex-col h-dvh w-full gap-2.5 p-3 overflow-clip">
				<Shell />
				<StreakWinNotice />
				<ProfileCardHost />
				<div className="flex flex-col flex-1 min-h-0">
					<div id="main" className={`relative flex flex-1 min-h-0 gap-2.5 ${tabsLeft ? "flex-row-reverse" : ""}`}>
						{/* Ad panel (hidden for premium accounts and on narrow windows) */}
						<SideAd />
						{/* isolate: what's layered inside the page area (the tab view over the pages) stays inside it, under the
						    top bar's dropdowns and anything else stacked over the app. */}
						<div className={"relative isolate flex-1 min-h-0 h-[calc(100%+2px)] bg-(--secondary) inset-shadow-(--inset-shadow-primary) rounded-2xl overflow-hidden"}>
							<Suspense fallback={<SpinnerLoader />}>
								{tabs.length > 0 ? (
									tabs.map(item => {
										if (item.url.includes("about:")) {
											return (
												<div key={item.id} data-tab-frame={item.id} className={frameClass(item.id)}>
													<AboutTabPage id={item.id} url={item.url} refreshKey={item.refreshKey ?? 0} hidden={hidden(item.id)} active={currentTab?.id === item.id} hasCurrent={!!currentTab} />
												</div>
											);
										}
										if (asleep[item.id]) {
											// The same box as the engine's (same key), so waking swaps only what's inside it and the page loads fresh.
											return (
												<div key={stompActive ? `st-${item.id}` : proxy === "uv" ? `uv-${item.id}` : item.id} data-tab-frame={item.id} className={frameClass(item.id)}>
													<SleepingTab hidden={hidden(item.id)} />
												</div>
											);
										}
										if (stompActive) {
											// The engine's view waits for its own controller; no url gate needed.
											return (
												<div key={`st-${item.id}`} data-tab-frame={item.id} className={frameClass(item.id)}>
													<StompSite
														id={item.id}
														current={!hidden(item.id)}
														url={item.url}
														navNonce={item.navNonce}
														className={
															"absolute inset-0" +
															" " +
															`
													${hidden(item.id) ? "opacity-0 pointer-events-none" : ""}
	                                            `
														}
													/>
												</div>
											);
										}
										return (
											<div key={proxy === "uv" ? `uv-${item.id}` : item.id} data-tab-frame={item.id} className={frameClass(item.id)}>
												<ExternalSite
													id={item.id}
													current={!hidden(item.id)}
													engine={proxy === "uv" ? "uv" : "sj"}
													url={proxyReady && (proxy !== "uv" || uvReady) ? item.url : undefined}
													navNonce={item.navNonce}
													className={
														"absolute inset-0" +
														" " +
														`
													${hidden(item.id) ? "opacity-0 pointer-events-none" : ""}
	                                            `
													}
												/>
											</div>
										);
									})
								) : (
									<Home />
								)}
							</Suspense>
							{layoutReady && tabView && (
								<Suspense fallback={null}>
									<TabView />
								</Suspense>
							)}
						</div>
						<div
							className={
								"flex flex-col shrink-0 gap-2.5 duration-150" +
								" " +
								`
                            ${panelsOpen ? "w-78" : "w-10"}
                            ${peek && tabsLeft ? "items-end" : ""}
                            ${!layoutReady || (tabView && (playerTabOpen || !hasMusic)) ? "hidden" : ""}
						`
							}
						>
							<div
								className={
									"flex w-full h-max py-2 gap-2 items-center bg-(--secondary) hover:bg-(--tertiary) inset-shadow-(--inset-shadow-primary) *:pointer-events-none cursor-pointer duration-150" +
									" " +
									`
                                ${panelsOpen ? "px-2.5 justify-between" : "px-2 justify-center"}
                                ${rail ? "rounded-3xl" : "rounded-xl"}
                            `
								}
								title={panelsOpen ? "Close Panels" : "Open Panels"}
								onMouseDown={() => {
									panelsOpen ? setPanelsOpen(false) : setPanelsOpen(true);
								}}
							>
								{tabsLeft ? (
									<>
										{panelsOpen ? <ChevronLeftIcon className="size-6 stroke-2 stroke-current" /> : <ChevronRightIcon className="size-6 stroke-2 stroke-current" />}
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
							{layoutReady && !tabView && (
								<div
									ref={tabsRef}
									className={
										"flex flex-col flex-1 min-h-0 bg-(--secondary) inset-shadow-(--inset-shadow-primary) overflow-hidden duration-150" +
										" " +
										`
	                                ${peek ? "w-50" : "w-full"}
	                                ${rail ? "rounded-3xl" : "rounded-2xl"}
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
										if (panelClickOpen === "except-tabs" && (e.target as Element).closest?.("[data-url][id]")) return;
										setPanelsOpen(true);
									}}
								>
									{renderTabList(rail, peek, panelsOpen)}
								</div>
							)}
							{hasMusic && (
								<Suspense fallback={null}>
									<QuickPlayer
										className={`
                                ${rail ? "flex-none" : playerView === "bigplayer" ? "flex-[1.3]" : "flex-1"} min-h-0
                                ${playerTabOpen ? "hidden!" : ""}
                            `}
										panelsOpen={panelsOpen}
										onOpenPanels={() => panelClickOpen !== "off" && setPanelsOpen(true)}
									/>
								</Suspense>
							)}
							<MusicAdBreak />
							<CornerAdPlayer />
						</div>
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
	const pageClass = `absolute inset-0 duration-150 ${hidden ? "opacity-0 translate-y-2 pointer-events-none" : ""}`;

	if (!pageName || !aboutPages[pageName]) {
		return hasCurrent ? (
			<View key={viewKey} id={id}>
				<Home key={viewKey} className={pageClass} />
			</View>
		) : null;
	}

	const pageConfig = aboutPages[pageName];
	const PageComponent = pageConfig.component;
	const query = pageConfig.hasQuery ? getQueryFromUrl(url) : undefined;

	if (pageName === "newtab") {
		return hasCurrent ? (
			<View key={viewKey} id={id}>
				<PageComponent key={viewKey} className={pageClass} query={query} active={active} />
			</View>
		) : null;
	}

	return (
		<View key={viewKey} id={id}>
			{/* Pages load the first time they're opened (aboutPages.tsx): the spinner shows in this tab only. */}
			<Suspense
				fallback={
					<div className={`absolute inset-0 ${hidden ? "hidden" : ""}`}>
						<SpinnerLoader />
					</div>
				}
			>
				<PageComponent key={viewKey} query={query} className={pageClass} />
			</Suspense>
		</View>
	);
});

/** The widest ad the side panel takes (300×250, 300×600); a wider one gets the panel's own unit instead. */
const MAX_SIDE_AD_WIDTH = 300;

/**
 * Single responsive sidebar banner: shows the 300x600 skyscraper (`left-rail-2`) when the
 * sidebar has room for it, and automatically swaps to the 300x250 box (`left-rail-1`) on
 * shorter viewports or when the window is resized smaller.
 */
const SKYSCRAPER_MIN_HEIGHT = 600;
type SideSlotName = "left-rail-2" | "left-rail-1";

function SideAd() {
	const show = useShowAds();
	// An hour without ads, for anyone who chooses to watch a rewarded ad (rewarded-ad.ts); shown while one is ready.
	const rewardReady = useRewardedAd(state => state.ready);
	// An ad of our own, when the server names a unit (the ad partner's rewarded slot loads by itself).
	useEffect(() => {
		if (show) void prepareRewardedAd();
	}, [show]);
	const [closed, setClosed] = useState(false);
	const panelRef = useRef<HTMLDivElement>(null);
	const [slot, setSlot] = useState<SideSlotName>(() => (typeof window !== "undefined" && window.innerHeight < 700 ? "left-rail-1" : "left-rail-2"));

	useEffect(() => {
		if (!closed) return;
		const t = window.setTimeout(() => setClosed(false), (5 + Math.random() * 5) * 60_000);
		return () => window.clearTimeout(t);
	}, [closed]);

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
	}, [show, closed]);

	if (!show || closed) return null;
	return (
		// As wide as its ad, up to 300px: single responsive banner, no scrolling stack.
		<div ref={panelRef} className="hidden lg:flex flex-col shrink-0 min-w-44 max-w-79 rounded-2xl bg-(--secondary) inset-shadow-(--inset-shadow-primary) overflow-hidden">
			<div className="m-2 p-2 pb-1.5 bg-(--secondary)">
				<button className="flex items-center gap-1.5 w-full justify-center px-2 py-1 rounded-lg text-xs font-medium text-(--text-secondary) hover:text-(--text-primary) hover:bg-[#ffffff14] duration-150" title="Close ads" onClick={() => setClosed(true)}>
					<XMarkIcon className="size-3.5" />
					Close
				</button>
				{rewardReady && (
					<button className="mt-1 flex items-center gap-1.5 w-full justify-center px-2 py-1 rounded-lg text-xs font-semibold text-(--text-primary) bg-[#ffffff10] hover:bg-[#ffffff1c] duration-150" onClick={() => void watchForAdFree()}>
						<GiftIcon className="size-3.5" />
						<HolyText text="1 hour without ads" />
					</button>
				)}
			</div>
			<div className="flex flex-col items-center justify-center px-2 pb-2 flex-1 overflow-hidden">
				<RevSlot key={slot} name={slot} maxWidth={MAX_SIDE_AD_WIDTH} className="max-w-full overflow-hidden" />
			</div>
		</div>
	);
}

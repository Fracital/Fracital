import { memo, useCallback, useEffect, useRef } from "react";
import { applyPageStyles, runPageScripts } from "../extensions/runtime";
import { useUserExtensionsStore } from "../extensions/userExtensions";
import { clearNativeAdSlot, syncNativeAdSlot } from "../libs/nativeAdSlots";
import { clearStompFrameSlots, setStompFrameActive } from "../libs/stompAdReplace";
import { bootStomp, hostOf, type StompFrame, type StompNavigateInfo, useStompStore } from "../libs/stompEngine";
import { useTabsStore } from "../store";

// A tab on the stomp engine: the counterpart of ExternalSite (Scramjet). The
// same props and the same tab-store writes, so the shell drives both alike;
// the difference is where the page's state comes from. Scramjet's view reads
// the frame's document on load; stomp's frame reports URL, title, icon and
// history state itself (the `navigate` event), which is what the address bar
// and the tab follow.
interface StompSiteProps {
	url: string | undefined;
	// Bumped by the store for every navigation the user asks for, so the same url again still runs a go().
	navNonce?: number;
	/** Opened from an ad click: uses a ShadowRoot viewport with sticky 0xE5 transparent HTTP/S until user navigates away. */
	fromAd?: boolean;
	className?: string;
	current?: boolean;
	id: string;
}

// The page's icon as it declared it (resolved by the engine), else the site's /favicon.ico like ExternalSite.
const iconFor = (info: StompNavigateInfo): string | null => {
	if (info.icon) return info.icon;
	try {
		return new URL("/favicon.ico", info.url).href;
	} catch {
		return null;
	}
};

const StompSite = ({ url, navNonce, className, current, id }: StompSiteProps) => {
	const frameRef = useRef<HTMLIFrameElement>(null);
	const stFrameRef = useRef<StompFrame | null>(null);
	// The last navigation request run (nonce and url), not the page's current URL.
	const navigatedRef = useRef<string | undefined>(undefined);
	const lastDocUrlRef = useRef<string | undefined>(undefined);
	const currentPageUrlRef = useRef<string | null>(null);
	const currentRef = useRef(Boolean(current));
	currentRef.current = Boolean(current);
	const updateTab = useTabsStore(state => state.updateTab);
	const controller = useStompStore(state => state.controller);

	// Ensure STomp boots on demand when a web tab opens (e.g. on low-spec Chromebooks where startup boot is skipped).
	useEffect(() => {
		if (!controller) void bootStomp().catch(() => undefined);
	}, [controller]);

	const applyExtensionsToFrame = useCallback((pageUrl: string | null | undefined) => {
		if (!pageUrl || !/^https?:\/\//i.test(pageUrl)) return;
		try {
			const doc = frameRef.current?.contentDocument;
			if (!doc) return;
			runPageScripts(doc, pageUrl);
			applyPageStyles(doc, pageUrl);
			syncNativeAdSlot(doc, pageUrl, currentRef.current);
		} catch {
			// cross-origin frame or document not yet accessible
		}
	}, []);

	const getFrame = useCallback(() => {
		const iframe = frameRef.current;
		if (!iframe || !controller) return null;
		if (stFrameRef.current?.element !== iframe) {
			if (stFrameRef.current) clearStompFrameSlots(stFrameRef.current);
			stFrameRef.current = controller.createFrame(iframe);
			navigatedRef.current = undefined;
			lastDocUrlRef.current = undefined;
		}
		return stFrameRef.current;
	}, [controller]);

	// Keep replacement & native ad slots mounted only on the active tab (0 in background tabs).
	useEffect(() => {
		const frame = getFrame();
		if (frame) setStompFrameActive(frame, Boolean(current));
		const doc = (() => {
			try {
				return frameRef.current?.contentDocument ?? null;
			} catch {
				return null;
			}
		})();
		if (!current) {
			clearNativeAdSlot(doc);
		} else {
			syncNativeAdSlot(doc, frame?.url ?? currentPageUrlRef.current, true);
		}
	}, [current, getFrame]);

	// Release tracked replacement & native slots if this tab unmounts or sleeps.
	useEffect(() => {
		return () => {
			if (stFrameRef.current) {
				setStompFrameActive(stFrameRef.current, false);
				clearStompFrameSlots(stFrameRef.current);
			}
			try {
				clearNativeAdSlot(frameRef.current?.contentDocument);
			} catch {
				// ignore
			}
		};
	}, []);

	// One go() per navigation request. Page-made navigations only update the
	// display (handleNavigate below) and leave url and navNonce alone, so asking
	// for the url the tab was last sent to, or the page's own URL, still goes.
	useEffect(() => {
		if (url === undefined) return;
		const request = `${navNonce ?? 0} ${url}`;
		const frame = getFrame();
		// StrictMode re-runs effects; skip the duplicate go() so the first load isn't aborted.
		if (!frame || navigatedRef.current === request) return;
		navigatedRef.current = request;
		clearStompFrameSlots(frame);
		frame.go(url).catch(error => console.warn("stomp navigation failed:", url, error));
	}, [url, navNonce, getFrame]);

	useEffect(() => {
		const frame = getFrame();
		if (!frame) return;

		// The page reported where it is: on load, pushState, hashchange, a title
		// change or an icon change. The first report comes at document start, so
		// the title may still be empty; the hostname stands in until the page
		// says more.
		const handleNavigate = (e: Event) => {
			const info = (e as CustomEvent<StompNavigateInfo>).detail;
			if (!info?.url) return;
			const store = useTabsStore.getState();
			const tab = store.tabs.find(t => t.id === id);
			// Ignore late iframe events once the tab has already navigated away to an internal about: page.
			if (!tab || tab.url.startsWith("about:")) return;
			const baseUrl = info.url.split("#")[0];
			if (lastDocUrlRef.current && lastDocUrlRef.current !== baseUrl) {
				clearStompFrameSlots(frame);
			}
			lastDocUrlRef.current = baseUrl;
			currentPageUrlRef.current = info.url;
			applyExtensionsToFrame(info.url);
			const title = info.title || hostOf(info.url);
			const icon = iconFor(info);
			updateTab(id, { title, displayUrl: info.url, icon });
			// Reloads, back/forward and title changes land on the current entry; don't push a duplicate.
			const currentEntry = store.getHistory(id)?.[store.getHistoryIndex(id)];
			if (currentEntry?.url !== info.url) store.pushHistory(id, { url: info.url, title, icon: icon ?? undefined });
			window.dispatchEvent(new CustomEvent("updatedTab", { detail: JSON.stringify({ id, title, icon }) }));
		};

		const handleLoad = () => {
			applyExtensionsToFrame(frame.url ?? currentPageUrlRef.current);
		};

		const reloadTab = (e: Event) => {
			const detail = (e as CustomEvent).detail;
			if (detail?.tab === id) void frame.reload();
		};

		const iframe = frameRef.current;
		frame.addEventListener("navigate", handleNavigate);
		iframe?.addEventListener("load", handleLoad);
		window.addEventListener("reload-tab", reloadTab);
		const unsubUserExts = useUserExtensionsStore.subscribe(() => {
			applyExtensionsToFrame(frame.url ?? currentPageUrlRef.current);
		});
		return () => {
			frame.removeEventListener("navigate", handleNavigate);
			iframe?.removeEventListener("load", handleLoad);
			window.removeEventListener("reload-tab", reloadTab);
			unsubUserExts();
		};
	}, [updateTab, id, getFrame, applyExtensionsToFrame]);

	// The sandbox attribute is stomp's to set (createFrame applies its default).
	const tabClass = `size-[calc(100%-4px)] left-0.5 top-0.5 rounded-2xl duration-150 ${className ?? ""}` + " " + (current ? "" : "opacity-0 translate-y-3 pointer-events-none invisible");
	if (url === undefined) return null;
	return <iframe ref={frameRef} data-active={current ? "1" : "0"} className={tabClass} />;
};

// Memoized: its props are plain values, and App renders again on every change to any tab.
export default memo(StompSite);

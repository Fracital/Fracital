import { openLibraryPage } from "../libs/aboutPages";
import { StreakBadge } from "../components/StreakBadge";
import { useStreakStore } from "../libs/streak";
import {
	Cog6ToothIcon,
	ArrowsPointingOutIcon,
	ArrowsPointingInIcon,
	ChevronUpDownIcon,
	ChevronDownIcon,
	UserCircleIcon,
	ArrowLeftStartOnRectangleIcon,
	InformationCircleIcon,
	LifebuoyIcon,
	UserIcon,
	HomeIcon,
	ArrowPathIcon,
	ArrowLeftIcon,
	ArrowRightIcon,
	FolderIcon,
	StarIcon as StarIconSolid,
	WrenchScrewdriverIcon,
	CheckBadgeIcon,
	MusicalNoteIcon,
	PlayIcon,
	Bars3Icon,
	AdjustmentsVerticalIcon,
	EyeSlashIcon,
	LockClosedIcon,
	LockOpenIcon,
	CheckIcon,
	ChatBubbleLeftRightIcon,
	ClockIcon,
	NewspaperIcon,
	ShoppingBagIcon,
	LightBulbIcon,
	Squares2X2Icon,
	ArrowsRightLeftIcon,
	PlusIcon,
	ArrowUturnLeftIcon,
} from "@heroicons/react/24/solid";
import { isEmptySplitSlot, MAX_SPLIT_TILES, SPLIT_PRESETS_BY_COUNT } from "../libs/splitLayout";
import { readBootAccount } from "../libs/bootCache";
import { BarHoldContext, BarOpenHandle, BarSettingsMenu, BarSettingsPanel, useCollapsibleBar, useHoldBar, useHoverReveal, useNoHover } from "../components/CollapsibleBar";
import { useHolyAttr } from "../libs/holy-attr";
import { appRoot, portalTarget } from "../libs/cloak";
import { StarIcon as StarIconOutline } from "@heroicons/react/24/outline";
import { memo, Suspense, useEffect, useState, useRef } from "react";
import { createPortal } from "react-dom";
import { ShellButton } from "../components/ShellButton";
import { useTabsStore, useSettingsStore, useTabLoadingStore, usePanelsStore } from "../store";
import TabCountIcon from "../components/TabCountIcon";
import { createId } from "@paralleldrive/cuid2";
import { Search } from "../components/Search";
import { navigationEvent } from "../libs/eventBus";
import type { linkProps } from "../views/Home";

import { useModal } from "../components/Modal/ModalContext";
import { QuickLinkEditor } from "../components/Modal/QuickLinkEditor";
import { Modal } from "../components/Modal/Modal";
import { changeProxy, TAB_VIEW_SETTING, tabsPosition, getLogin, getProxy, isProxyEngine, type ProxyEngine } from "../types";
import { useStompStore } from "../libs/stompEngine";
import { useScramjetStore } from "../libs/scramjetEngine";
import { useScramjet3Store } from "../libs/scramjet3Engine";
import { getMe, signOut } from "../libs/auth";
import { useEngineVersions } from "../libs/proxyEngines";
import { HolyText } from "../components/common/HolyText";
import { CodeBracketIcon, PuzzlePieceIcon, ShieldCheckIcon, SparklesIcon } from "@heroicons/react/24/solid";
import { openInStudio } from "../libs/studioNav";
import { ContextMenu, type MenuItem } from "../components/ContextMenu";

declare global {
	interface Window {
		$scramjetVersion: any;
		$scramjetLoadController: any;
	}
}

interface UserProps {
	id: string;
	display: string;
	handle: string;
	avatar: string | React.ReactNode;
}

export const UserCard = ({ id, display, handle, avatar }: UserProps) => {
	const [contextOpen, setContextOpen] = useState<boolean>(false);
	// The account dropdown hangs below the top bar: keep the bar up while it's open.
	useHoldBar(contextOpen);

	const isLight = useSettingsStore(state => state.settings.brightness === "light");

	const accountRef = useRef<HTMLDivElement>(null);
	const menuRef = useRef<HTMLDivElement>(null);
	const wrapperRef = useRef<HTMLDivElement>(null);
	const newTab = useTabsStore(state => state.newTab);

	// Closes on a click anywhere else, on a click into a site (its frame takes focus, so the window blurs), or on Escape.
	useEffect(() => {
		if (!contextOpen) return;
		const root = appRoot();
		const close = () => setContextOpen(false);
		const onPointerDown = (e: Event) => {
			// The path, not the target: inside a cloaked page's closed shadow root the target is retargeted.
			if (wrapperRef.current && !e.composedPath().includes(wrapperRef.current)) close();
		};
		const onKey = (e: Event) => {
			if ((e as KeyboardEvent).key === "Escape") close();
		};
		root.addEventListener("pointerdown", onPointerDown, true);
		root.addEventListener("keydown", onKey);
		window.addEventListener("blur", close);
		return () => {
			root.removeEventListener("pointerdown", onPointerDown, true);
			root.removeEventListener("keydown", onKey);
			window.removeEventListener("blur", close);
		};
	}, [contextOpen]);
	const [isAdmin, setIsAdmin] = useState(false);
	const [isPremium, setIsPremium] = useState(false);
	useEffect(() => {
		const load = () =>
			void getMe().then(m => {
				setIsAdmin(!!m?.isAdmin);
				setIsPremium(!!m?.premium);
			});
		load();
		window.addEventListener("account-upd", load);
		return () => window.removeEventListener("account-upd", load);
	}, []);
	const hasStreak = useStreakStore(state => (state.streak?.current ?? 0) > 0);
	const { ref: premiumRef, placeholder: premiumAttrs } = useHolyAttr({ title: "Premium", "aria-label": "Premium" });
	const { ref: adminRef, placeholder: adminAttrs } = useHolyAttr({ title: "Admin", "aria-label": "Admin" });
	const badgeHover = isLight ? "hover:bg-[#ffffff30]" : "hover:bg-[#ffffff18]";
	const openPremium = () => newTab({ id: createId(), url: "about:subscriptions", displayUrl: "about:subscriptions", title: "Premium", icon: null, current: true });
	const menuItemCls = "group flex items-center justify-between gap-5 w-[calc(100%)] p-2 pl-3 pr-2 rounded-md leading-none text-(--text-secondary) hover:text-(--text-primary) duration-100 cursor-pointer " + (isLight ? "hover:bg-[#00000018]" : "hover:bg-[#ffffff10]");

	return (
		<>
			<div
				ref={wrapperRef}
				className="relative flex flex-col gap-2.5 h-7"
				onClick={() => {
					contextOpen === true ? setContextOpen(false) : setContextOpen(true);
				}}
			>
				<div ref={accountRef} className="group flex gap-2.5 items-center cursor-pointer *:pointer-events-none" title={display + "\n@" + handle}>
					<ChevronDownIcon
						className={
							"text-(--text-tertiary) group-hover:text-(--text-primary) size-5 stroke-2 stroke-current group-hover:translate-y-0.5 pointer-events-none duration-200" +
							" " +
							`
                        ${contextOpen ? "-rotate-180" : ""}
                    `
						}
					/>
					<Suspense fallback={<UserCircleIcon className="size-7 text-(--text-secondary) pointer-events-none" />}>{typeof avatar === "string" ? <img src={avatar} alt={`${display}'s avatar`} className="size-7 rounded-full pointer-events-none select-none" /> : avatar}</Suspense>
				</div>
				<div
					ref={menuRef}
					className={
						"absolute flex flex-col items-center gap-1 top-[calc(20px+28px)] -right-3 bg-(--secondary) inset-shadow-(--inset-shadow-primary) rounded-xl z-10 duration-150 overflow-hidden" +
						" " +
						`
                    ${contextOpen ? "" : "-translate-y-2 opacity-0 pointer-events-none"}
                `
					}
				>
					<div
						className={
							"flex flex-col w-full last:rounded-b-md p-1.5 pb-0 overflow-hidden duration-500" +
							" " +
							`
                        ${contextOpen ? "" : "-translate-y-2 opacity-0"}
                    `
						}
					>
						<button
							className={
								"group flex items-center justify-between gap-5 w-[calc(100%)] p-2 pl-3 pr-2 rounded-md leading-none text-(--text-secondary) hover:text-(--text-primary) duration-100 cursor-pointer" +
								" " +
								`
                            ${isLight ? "hover:bg-[#00000018]" : "hover:bg-[#ffffff10]"}
                        `
							}
							onClick={() => {
								newTab({
									id: createId(),
									url: "about:account",
									displayUrl: "about:account",
									title: "Fracital Account",
									icon: null,
									current: true,
								});
							}}
						>
							<span className="text-md font-semibold leading-none w-max">Manage Account</span>
							<UserIcon className="size-5.5 group-active:scale-125 group-hover:scale-110 pointer-events-none duration-150" />
						</button>
						<button className={menuItemCls} onClick={openPremium}>
							<HolyText className="text-md font-semibold leading-none w-max" text="Premium" />
							<SparklesIcon className="size-5.5 group-active:scale-125 group-hover:scale-110 pointer-events-none duration-150" />
						</button>
						<button className={menuItemCls} onClick={() => newTab({ id: createId(), url: "about:artists", displayUrl: "about:artists", title: "Fracital for Artists", icon: null, current: true })}>
							<span className="text-md font-semibold leading-none w-max">For Artists</span>
							<CheckBadgeIcon className="size-5.5 group-active:scale-125 group-hover:scale-110 pointer-events-none duration-150" />
						</button>
						{isAdmin && (
							<button className={menuItemCls} onClick={() => newTab({ id: createId(), url: "about:admin", displayUrl: "about:admin", title: "Admin Dashboard", icon: null, current: true })}>
								<span className="text-md font-semibold leading-none w-max">Admin Dashboard</span>
								<ShieldCheckIcon className="size-5.5 group-active:scale-125 group-hover:scale-110 pointer-events-none duration-150" />
							</button>
						)}
						<button
							className={
								"group flex items-center justify-between gap-5 w-[calc(100%)] p-2 pl-3 pr-2 rounded-md leading-none text-(--text-secondary) hover:text-(--text-primary) duration-100 cursor-pointer" +
								" " +
								`
                            ${isLight ? "hover:bg-[#00000018]" : "hover:bg-[#ffffff10]"}
                        `
							}
							onClick={() => {
								newTab({
									id: createId(),
									// Absolute: on a decoy host a relative path would stay on the decoy, which doesn't serve it.
									url: "https://fracit.al/privacy",
									displayUrl: "https://fracit.al/privacy",
									title: "Privacy Policy",
									icon: null,
									current: true,
								});
							}}
						>
							<span className="text-md font-semibold leading-none w-max">Privacy Policy</span>
							<InformationCircleIcon className="size-5.5 group-active:scale-125 group-hover:scale-110 pointer-events-none duration-150" />
						</button>
						<button
							className={
								"group flex items-center justify-between gap-5 w-[calc(100%)] p-2 pl-3 pr-2 rounded-md leading-none text-(--text-secondary) hover:text-(--text-primary) duration-100 cursor-pointer" +
								" " +
								`
                            ${isLight ? "hover:bg-[#00000018]" : "hover:bg-[#ffffff10]"}
                        `
							}
							onClick={() => {
								newTab({
									id: createId(),
									url: "https://corporate.terbiumon.top/cloud/help",
									displayUrl: "https://corporate.terbiumon.top/cloud/help",
									title: "Account Help",
									icon: null,
									current: true,
								});
							}}
						>
							<span className="text-md font-semibold leading-none w-max">Help</span>
							<LifebuoyIcon className="size-5.5 group-active:scale-125 group-hover:scale-110 pointer-events-none duration-150" />
						</button>
						<button
							className={
								"group flex items-center justify-between gap-5 w-[calc(100%)] p-2 pl-3 pr-2 rounded-md leading-none text-(--text-secondary) hover:text-(--text-primary) duration-100 cursor-pointer" +
								" " +
								`
                            ${isLight ? "hover:bg-[#00000018] hover:text-[#ff5656] hover:text-shadow-[0_0_6px_#00000040]" : "hover:bg-[#ffffff10] hover:text-[#d03b3b]"}
                        `
							}
							onClick={async () => {
								await signOut();
							}}
						>
							<span className="text-md font-semibold leading-none w-max">Logout</span>
							<ArrowLeftStartOnRectangleIcon className="size-5.5 stroke-0.5 stroke-current group-active:scale-125 group-hover:scale-110 pointer-events-none duration-150" />
						</button>
					</div>
					<div className="flex p-1.5 pt-0 w-full">
						<div
							className={
								"flex justify-between items-center gap-6 w-full rounded-lg bg-(--tertiary) overflow-hidden" +
								" " +
								`
                            ${isLight ? "" : ""}
                        `
							}
						>
							<div
								className="group relative flex p-1.5 items-center gap-2.5 cursor-copy"
								onMouseDown={() => {
									navigator.clipboard.writeText(`@${handle}`);
								}}
							>
								<span className="font-bold text-lg text-(--text-tertiary) rounded-lg p-1 translate-y-0 group-hover:-translate-y-1 group-hover:opacity-0 opacity-100 group-hover:text-(--text-primary) leading-none pointer-events-none duration-150">{display}</span>
								<span className="absolute text-(--text-secondary) p-1 translate-y-2 group-hover:translate-y-0 group-hover:opacity-100 opacity-0 font-semibold leading-none pointer-events-none duration-200">@{handle}</span>
							</div>
							<div className="flex items-center pr-1">
								{/* Badges: the active streak, premium (the check) and admin (the wrench). */}
								<StreakBadge className={`p-1 rounded-md ${badgeHover}`} />
								{isPremium && (
									<button type="button" ref={premiumRef} {...premiumAttrs} className={`p-1 rounded-md duration-150 cursor-pointer ${badgeHover}`} onClick={openPremium}>
										<CheckBadgeIcon className={`size-5 stroke-0.5 ${isLight ? "text-[#9fc8ff]" : "text-[#398fff]"}`} />
									</button>
								)}
								{isAdmin && (
									<span ref={adminRef} {...adminAttrs} className={`p-1.5 rounded-md duration-150 ${badgeHover}`}>
										<WrenchScrewdriverIcon className={`size-4 ${isLight ? "text-[#eef370]" : "text-[#dbe050]"}`} />
									</span>
								)}
								{!(hasStreak || isPremium || isAdmin) && <HolyText className="text-xs font-medium whitespace-nowrap text-[#ffffff68] cursor-default pr-1.5" text="No Badges" />}
							</div>
						</div>
					</div>
				</div>
			</div>
		</>
	);
};

/**
 * Below this bar width the right-hand buttons fold into one menu so the URL bar can fill the row (it only
 * caps its width on screens wide enough to show everything); below TINY_WIDTH the home button and the favorite star
 * fold into it too.
 */
const COMPACT_WIDTH = 1180;
const TINY_WIDTH = 600;

/** The logo on the home button. */
const FracitalLogo = ({ className }: { className: string }) => (
	<svg viewBox="0 0 128 128" fill="none" xmlns="http://www.w3.org/2000/svg" className={className}>
		<circle cx="64" cy="64" r="64" className="fill-(--logo-primary)" />
		<path
			fillRule="evenodd"
			clipRule="evenodd"
			d="M64 0C99.3462 0 128 28.6538 128 64C128 99.3462 99.3462 128 64 128C28.6538 128 0 99.3462 0 64C0 28.6538 28.6538 0 64 0ZM64 7C32.5198 7 7 32.5198 7 64C7 95.4802 32.5198 121 64 121C95.4802 121 121 95.4802 121 64C121 32.5198 95.4802 7 64 7Z"
			fill="white"
			fillOpacity="0.5"
		/>
		<path d="M51 87V41H81V51.5H62.1278V59.75H78.9222L76.5 70.25H62.1278V85L51 87Z" className="fill-(--logo-secondary)" />
	</svg>
);

const Shell = () => {
	const newTab = useTabsStore(state => state.newTab);
	const currentTab = useTabsStore(state => state.tabs.find(tab => tab.current === true));
	const tabCount = useTabsStore(state => state.tabs.length);
	const currentTabLoading = useTabLoadingStore(state => (currentTab ? Boolean(state.loading[currentTab.id]) : false));

	const isLight = useSettingsStore(state => state.settings.brightness === "light");

	const [proxy, setProxy] = useState<ProxyEngine>("st");
	const proxyUserChangedRef = useRef(false);

	const navButtonsRef = useRef<HTMLDivElement>(null);

	const [isFullscreen, setIsFullscreen] = useState<boolean>(Boolean(document.fullscreenElement));

	const dark = !isLight;
	const bar = useCollapsibleBar("shellBar");
	const noHover = useNoHover();
	const overlayRef = useRef<HTMLDivElement>(null);
	useHoverReveal({
		enabled: bar.autoHide,
		threshold: bar.threshold,
		target: () => document,
		frames: () => appRoot(),
		edge: () => 0,
		bar: () => overlayRef.current,
		revealed: bar.revealed,
		held: bar.held,
		// While typing in the address bar its suggestions hang below the bar; don't hide it under them. Only a text
		// field counts: a clicked button keeps focus too, and must not keep the bar open.
		hold: () => {
			const active = appRoot().activeElement;
			return !!active && !!overlayRef.current?.contains(active) && active.matches("input, textarea, [contenteditable]");
		},
		setRevealed: bar.setRevealed,
	});
	const { ref: barSettingsRef, placeholder: barSettingsAttrs } = useHolyAttr({ title: "Top bar settings", "aria-label": "Top bar settings" });
	const { ref: pinRef, placeholder: pinAttrs } = useHolyAttr({ title: bar.pinned ? "Auto-hide the top bar" : "Keep the top bar open", "aria-label": bar.pinned ? "Auto-hide the top bar" : "Keep the top bar open" });
	const { ref: closeBarRef, placeholder: closeBarAttrs } = useHolyAttr({ title: "Hide the top bar", "aria-label": "Hide the top bar" });
	const { ref: menuHomeRef, placeholder: menuHomeAttrs } = useHolyAttr({ title: "Home", "aria-label": "Home" });

	const versions = useEngineVersions();
	const { uv: uvVersion, sj: sjVersion, sj3: sj3Version } = versions;
	const engines: ProxyEngine[] = ["st", "sj", "sj3", "uv"];
	const shownProxy: ProxyEngine = engines.includes(proxy) ? proxy : "st";
	const sjStatus = useScramjetStore(state => state.status);
	const sjState = sjStatus === "booting" ? "starting" : sjStatus === "failed" ? "failed" : null;
	const sj3Status = useScramjet3Store(state => state.status);
	const sj3State = sj3Status === "booting" ? "starting" : sj3Status === "failed" ? "failed" : null;
	const stompStatus = useStompStore(state => state.status);
	const stompStale = useStompStore(state => state.stale);
	// The controller's build string (version plus commit), known once it booted.
	const stompBuild = useStompStore(state => state.build) ?? "";
	// What the stomp row says next to its version: starting, failed, or ready on an older service worker.
	const stompState = stompStatus === "booting" ? "starting" : stompStatus === "failed" ? "failed" : stompStale ? "older worker" : null;

	const { openModal } = useModal();
	const [isFavorited, setIsFavorited] = useState<boolean>(false);
	const [contextMenu, setContextMenu] = useState<null | { x: number; y: number; visible: boolean; items: MenuItem[]; align?: "start" | "end" }>(null);
	// The top bar settings card opened from the compact menu, anchored where that menu was (right edge, top).
	const [barPanelAt, setBarPanelAt] = useState<null | { x: number; y: number }>(null);
	const barPanelRef = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (!barPanelAt) return;
		const onDown = (e: PointerEvent) => {
			if (barPanelRef.current && !e.composedPath().includes(barPanelRef.current)) setBarPanelAt(null);
		};
		const onKey = (e: KeyboardEvent) => e.key === "Escape" && setBarPanelAt(null);
		document.addEventListener("pointerdown", onDown);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("pointerdown", onDown);
			document.removeEventListener("keydown", onKey);
		};
	}, [barPanelAt]);
	// The bar's settings open outside the bar: keep an auto-hidden bar up while they're open. (Its menus hold it
	// themselves: every ContextMenu inside the bar does, through BarHoldContext.)
	const { hold: holdBar } = bar;
	useEffect(() => (barPanelAt ? holdBar() : undefined), [barPanelAt, holdBar]);
	// Last time's account (bootCache) until /account.json is read, so the bar doesn't start signed out.
	const [accountinfo, setAccountinfo] = useState<{ id: string; display: string; handle: string; avatar: string | React.ReactNode } | null>(readBootAccount);

	useEffect(() => {
		const fetchAccountInfo = async () => {
			const accountInfo = await getLogin();
			setAccountinfo(accountInfo);
		};
		window.addEventListener("account-upd", fetchAccountInfo);
		fetchAccountInfo();
		return () => {
			window.removeEventListener("account-upd", fetchAccountInfo);
		};
	}, []);

	useEffect(() => {
		const handleFullscreenChange = () => {
			setIsFullscreen(Boolean(document.fullscreenElement));
		};
		window.addEventListener("fullscreenchange", handleFullscreenChange);
		const checkFavorited = () => {
			try {
				const currLinks = JSON.parse(window.localStorage.getItem("quicklinks") || "[]");
				const hrefs = currLinks.map((link: linkProps) => link.href);
				setIsFavorited(currentTab?.url ? hrefs.includes(currentTab.url) : false);
			} catch {
				setIsFavorited(false);
			}
		};

		checkFavorited();

		const handleLinksUpdate = () => {
			setTimeout(checkFavorited, 0);
		};

		window.addEventListener("links-upd", handleLinksUpdate);

		window.addEventListener("storage", checkFavorited);

		return () => {
			window.removeEventListener("links-upd", handleLinksUpdate);
			window.removeEventListener("storage", checkFavorited);
			window.removeEventListener("fullscreenchange", handleFullscreenChange);
		};
	}, [currentTab?.url]);

	const handleProxyChange = async (e: Event) => {
		const customEvent = e as CustomEvent;
		const newProxy = customEvent.detail.proxy;
		if (isProxyEngine(newProxy)) {
			proxyUserChangedRef.current = true;
			setProxy(newProxy);
			await changeProxy(newProxy);
		}
	};

	useEffect(() => {
		const getProx = async () => {
			if (window.appReady) await window.appReady.catch(() => undefined);
			const proxy = await getProxy();
			if (!proxyUserChangedRef.current) setProxy(proxy);
		};
		getProx();
	}, []);

	useEffect(() => {
		window.addEventListener("proxy-change", handleProxyChange);
		return () => {
			window.removeEventListener("proxy-change", handleProxyChange);
		};
	}, []);

	const toggleFavorite = () => {
		let currLinks: linkProps[] = [];
		try {
			currLinks = JSON.parse(window.localStorage.getItem("quicklinks") || "[]");
		} catch {
			currLinks = [];
		}
		if (isFavorited && currentTab?.url) {
			const idx = currLinks.findIndex((l: linkProps) => l.href === currentTab?.url);
			if (idx !== -1) currLinks.splice(idx, 1);
			try {
				window.localStorage.setItem("quicklinks", JSON.stringify(currLinks));
			} catch {}
			window.dispatchEvent(new Event("links-upd"));
			setIsFavorited(false);
		} else {
			openModal(
				<Modal>
					<QuickLinkEditor initial={{ title: currentTab?.title ?? "", href: currentTab?.url || "", icon: typeof currentTab?.icon === "string" ? currentTab.icon : undefined }} />
				</Modal>,
			);
		}
	};

	const toggleFullscreen = () => {
		if (document.fullscreenElement) void document.exitFullscreen();
		else document.body?.requestFullscreen().catch(err => console.error("Error attempting to enable full-screen mode:", err));
	};

	const setEngine = (engine: ProxyEngine) => window.dispatchEvent(new CustomEvent("proxy-change", { detail: { proxy: engine } }));

	/** The current tab back to the new tab page. */
	const goHome = () => {
		if (!currentTab) return;
		navigationEvent({ url: "about:newtab", displayUrl: "about:newtab", title: "New Tab", icon: null, id: currentTab.id });
	};

	const openPage = (url: string, title: string, icon: React.ReactNode = null) => newTab({ id: createId(), url, displayUrl: url, title, icon, current: true });

	const rowRef = useRef<HTMLDivElement>(null);
	const [{ compact, tiny }, setBreakpoint] = useState({ compact: false, tiny: false });
	useEffect(() => {
		const el = rowRef.current;
		if (!el) return;
		const measure = () => {
			const w = el.clientWidth;
			const nextCompact = w < COMPACT_WIDTH;
			const nextTiny = w < TINY_WIDTH;
			setBreakpoint(prev => (prev.compact === nextCompact && prev.tiny === nextTiny ? prev : { compact: nextCompact, tiny: nextTiny }));
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(el);
		// Window resizes too, for browsers that throttle ResizeObserver (background or embedded views).
		window.addEventListener("resize", measure);
		return () => {
			observer.disconnect();
			window.removeEventListener("resize", measure);
		};
	}, [bar.inFlow, bar.autoHide, bar.open]);

	const [isAdmin, setIsAdmin] = useState(false);
	useEffect(() => {
		const load = () => void getMe().then(m => setIsAdmin(!!m?.isAdmin));
		load();
		window.addEventListener("account-upd", load);
		return () => window.removeEventListener("account-upd", load);
	}, []);

	const engineName = (engine: ProxyEngine) => (engine === "st" ? <HolyText text="Stomp" /> : engine === "uv" ? "UV" : engine === "sj3" ? <HolyText text="Scramjet v3" /> : "Scramjet");
	const check = (on: boolean) => (on ? <CheckIcon className="size-4" /> : null);
	// An engine as a menu row: its name and version (a data value).
	const engineItem = (engine: ProxyEngine): MenuItem => ({
		title: (
			<span className="flex items-center gap-2 min-w-0">
				<span className="shrink-0">{engineName(engine)}</span>
				{versions[engine] && (
					<span className="min-w-0 max-w-44 truncate text-xs font-medium text-(--text-tertiary)" title={versions[engine]}>
						{versions[engine]}
					</span>
				)}
			</span>
		),
		icon: check(engine === shownProxy),
		onClick: () => setEngine(engine),
	});

	const goHistory = (step: -1 | 1) => {
		const currTab = currentTab;
		if (!currTab) return;
		const currTabId = currTab.id;
		const history = useTabsStore.getState().getHistory(currTabId);
		if (!history || history.length < 2) return;
		const currentIndex = useTabsStore.getState().getHistoryIndex(currTabId);
		const target = history[currentIndex + step];
		if (!target) return;
		useTabsStore.getState().setHistoryIndex(currTabId, currentIndex + step);
		navigationEvent({
			url: target.url,
			icon: target.icon,
			title: target.title,
			displayUrl: target.displayUrl ?? target.url,
			id: currTabId,
			isHistoryNavigation: true,
		} as any);
	};
	const navButtonClass = `group flex p-2 rounded-full cursor-pointer inset-shadow-[0_0_0_2px_transparent] hover:inset-shadow-[0_0_0_2px_var(--accent)] duration-150 ${isLight ? "text-(--text-tertiary) hover:text-(--text-primary) hover:bg-[#00000018]" : "text-(--text-primary) hover:text-(--text-secondary) hover:bg-[#ffffff10]"}`;
	/** Refresh, back, forward and favorite: in the bar, or in the compact menu on tiny screens with a home button in front. */
	const navPill = (inBar: boolean) => (
		<div ref={inBar ? navButtonsRef : undefined} className="flex items-center justify-center gap-0.5 p-1.5 bg-(--secondary) inset-shadow-(--inset-shadow-primary) rounded-full duration-150">
			{!inBar && (
				<button ref={menuHomeRef} {...menuHomeAttrs} className={navButtonClass} onClick={goHome}>
					<HomeIcon className="size-4.5 text-(--text-tertiary) cursor-pointer group-hover:text-(--text-primary) duration-300" />
				</button>
			)}
			<button className={navButtonClass} title="Refresh Page" onClick={() => window.dispatchEvent(new CustomEvent("reload-tab", { detail: { tab: currentTab?.id ?? null } }))}>
				<ArrowPathIcon className={"size-4.5 stroke-current stroke-1 text-(--text-tertiary) cursor-pointer group-hover:text-(--text-primary) group-hover:rotate-180 duration-300" + (currentTabLoading ? " view-load-spin" : "")} />
			</button>
			<button className={navButtonClass} title="Go back" onClick={() => goHistory(-1)}>
				<ArrowLeftIcon className="size-4.5 stroke-current stroke-1 text-(--text-tertiary) cursor-pointer group-hover:text-(--text-primary) duration-300" />
			</button>
			<button className={navButtonClass} title="Go forward" onClick={() => goHistory(1)}>
				<ArrowRightIcon className="size-4.5 stroke-current stroke-1 text-(--text-tertiary) cursor-pointer group-hover:text-(--text-primary) duration-300" />
			</button>
			<button className={navButtonClass} title={isFavorited ? "Remove from favorites" : "Add to favorites"} onClick={toggleFavorite}>
				{isFavorited ? <StarIconSolid className="size-4.5 text-(--text-tertiary) cursor-pointer group-hover:text-(--text-primary) duration-300" /> : <StarIconOutline className="size-4.5 stroke-current stroke-2 text-(--text-tertiary) cursor-pointer group-hover:text-(--text-primary) duration-300" />}
			</button>
		</div>
	);

	const sep: MenuItem = { isSeparator: true, title: "", icon: null, onClick: () => undefined };
	const compactMenu = (anchor: { x: number; y: number }): MenuItem[] => {
		const items: MenuItem[] = [];
		if (tiny) {
			items.push({ custom: navPill(false), title: "", icon: null, onClick: () => undefined });
		}
		items.push(
			{
				title: (
					<span>
						<HolyText text="Proxy" />: {engineName(shownProxy)}
					</span>
				),
				icon: <ChevronUpDownIcon className="size-5" />,
				onClick: () => undefined,
				children: engines.map(engineItem),
			},
			{
				title: <HolyText text={isFullscreen ? "Exit fullscreen" : "Enter fullscreen"} />,
				icon: isFullscreen ? <ArrowsPointingInIcon className="size-5" /> : <ArrowsPointingOutIcon className="size-5" />,
				onClick: toggleFullscreen,
			},
			{
				title: <HolyText text="Top bar" />,
				icon: <AdjustmentsVerticalIcon className="size-5" />,
				onClick: () => setBarPanelAt(anchor),
			},
		);
		items.push(sep);
		items.push(
			{ title: <HolyText text="Settings" />, icon: <Cog6ToothIcon className="size-5" />, onClick: () => openPage("about:settings", "Settings", <Cog6ToothIcon className="size-5" />) },
			{ title: <HolyText text="File Manager" />, icon: <FolderIcon className="size-5" />, onClick: () => openPage("about:files", "File Manager", <FolderIcon className="size-4.5" />) },
			{ title: <HolyText text="Studio" />, icon: <CodeBracketIcon className="size-5" />, onClick: () => openInStudio() },
			{ title: <HolyText text="Games" />, icon: <PlayIcon className="size-5" />, onClick: () => openPage("about:games", "Games", <PlayIcon className="size-4.5" />) },
			{ title: <HolyText text="History" />, icon: <ClockIcon className="size-5" />, onClick: () => openPage("about:history", "History", <ClockIcon className="size-4.5" />) },
			{ title: <HolyText text="Extensions" />, icon: <PuzzlePieceIcon className="size-5" />, onClick: () => openPage("about:extensions", "Extensions", <PuzzlePieceIcon className="size-4.5" />) },
			{ title: <HolyText text="Web Store" />, icon: <ShoppingBagIcon className="size-5" />, onClick: () => openPage("about:store", "Web Store", <ShoppingBagIcon className="size-4.5" />) },
			{ title: <HolyText text="Music" />, icon: <MusicalNoteIcon className="size-5" />, onClick: () => openLibraryPage("") },
			{ title: <HolyText text="Chat" />, icon: <ChatBubbleLeftRightIcon className="size-5" />, onClick: () => openPage("about:chat", "Chat", <ChatBubbleLeftRightIcon className="size-4.5" />) },
			{ title: <HolyText text="Blog" />, icon: <NewspaperIcon className="size-5" />, onClick: () => openPage("about:blog", "Blog", <NewspaperIcon className="size-4.5" />) },
			{ title: <HolyText text="Feedback" />, icon: <LightBulbIcon className="size-5" />, onClick: () => openPage("about:feedback", "Feedback", <LightBulbIcon className="size-4.5" />) },
		);
		items.push(sep);
		if (accountinfo) {
			items.push(
				{ title: <HolyText text="Manage Account" />, icon: <UserIcon className="size-5" />, onClick: () => openPage("about:account", "Fracital Account") },
				{ title: <HolyText text="Premium" />, icon: <SparklesIcon className="size-5" />, onClick: () => openPage("about:subscriptions", "Premium") },
				{ title: <HolyText text="For Artists" />, icon: <CheckBadgeIcon className="size-5" />, onClick: () => openPage("about:artists", "Fracital for Artists") },
			);
			if (isAdmin) items.push({ title: <HolyText text="Admin Dashboard" />, icon: <ShieldCheckIcon className="size-5" />, onClick: () => openPage("about:admin", "Admin Dashboard") });
			items.push(
				// Absolute: on a decoy host a relative path would stay on the decoy, which doesn't serve it.
				{ title: <HolyText text="Privacy Policy" />, icon: <InformationCircleIcon className="size-5" />, onClick: () => openPage("https://fracit.al/privacy", "Privacy Policy") },
				{ title: <HolyText text="Help" />, icon: <LifebuoyIcon className="size-5" />, onClick: () => openPage("https://corporate.terbiumon.top/cloud/help", "Account Help") },
				{ title: <HolyText text="Logout" />, icon: <ArrowLeftStartOnRectangleIcon className="size-5" />, onClick: () => void signOut() },
			);
		} else {
			items.push(
				// Absolute: on a decoy host a relative path would stay on the decoy, which doesn't serve it.
				{ title: <HolyText text="Privacy Policy" />, icon: <InformationCircleIcon className="size-5" />, onClick: () => openPage("https://fracit.al/privacy", "Privacy Policy") },
				{ title: <HolyText text="Sign in" />, icon: <UserCircleIcon className="size-5" />, onClick: () => openPage("about:account", "Fracital Account") },
			);
		}
		// The account card sits at the bottom, as in the account dropdown.
		if (accountinfo) {
			items.push({
				isHeader: true,
				icon: null,
				onClick: () => undefined,
				title: (
					// The account's own name and handle: data values.
					<div className="flex items-center gap-2.5 -mx-1.5 p-1.5 rounded-lg bg-(--tertiary) leading-none">
						{typeof accountinfo.avatar === "string" && accountinfo.avatar ? <img src={accountinfo.avatar} alt="" className="size-7 rounded-full pointer-events-none select-none" /> : <UserCircleIcon className="size-7 text-(--text-secondary)" />}
						<div className="flex flex-col gap-1">
							<span>{accountinfo.display}</span>
							<span className="text-xs font-medium text-(--text-tertiary)">@{accountinfo.handle}</span>
						</div>
					</div>
				),
			});
		}
		return items;
	};

	/** Pins or hides the bar. Never inside a menu, so it's one click away at every width. */
	const barToggle = (className: string, onContextMenu?: React.MouseEventHandler) =>
		bar.mode === "hover" ? (
			<button ref={pinRef} {...pinAttrs} aria-pressed={bar.pinned} className={className} onClick={() => bar.setPinned(!bar.pinned)} onContextMenu={onContextMenu}>
				{bar.pinned ? <LockClosedIcon className="size-5" /> : <LockOpenIcon className="size-5" />}
			</button>
		) : (
			<button ref={closeBarRef} {...closeBarAttrs} className={className} onClick={() => bar.setOpen(false)} onContextMenu={onContextMenu}>
				<EyeSlashIcon className="size-5" />
			</button>
		);

	const { ref: menuTriggerRef, placeholder: menuTriggerAttrs } = useHolyAttr({ title: "Menu", "aria-label": "Menu" });

	const [smallScreen, setSmallScreen] = useState(() => (typeof window !== "undefined" ? window.matchMedia("(max-width: 1023px)").matches : false));
	useEffect(() => {
		const mq = window.matchMedia("(max-width: 1023px)");
		const update = () => setSmallScreen(mq.matches);
		update();
		mq.addEventListener("change", update);
		return () => mq.removeEventListener("change", update);
	}, []);

	/** Opens the tab view, which holds the tabs while the tab view setting is on. Shows the tab count. */
	const tabView = useSettingsStore(state => state.settings[TAB_VIEW_SETTING] === true);
	const compactTabs = useSettingsStore(state => state.settings["compact-tabs"] === true);
	const tabsPos = useSettingsStore(state => tabsPosition(state.settings));
	const horizontalTabs = !tabView && (tabsPos === "top" || tabsPos === "bottom");
	const sideTabsHideable = !tabView && (tabsPos === "left" || tabsPos === "right") && compactTabs && smallScreen;
	const showTabBarToggle = horizontalTabs || sideTabsHideable;
	const tabViewOpen = usePanelsStore(state => state.tabViewOpen);
	const setTabViewOpen = usePanelsStore(state => state.setTabViewOpen);
	const horizontalTabsOpen = usePanelsStore(state => state.horizontalTabsOpen);
	const setHorizontalTabsOpen = usePanelsStore(state => state.setHorizontalTabsOpen);
	const sideTabsOpen = usePanelsStore(state => state.sideTabsOpen);
	const setSideTabsOpen = usePanelsStore(state => state.setSideTabsOpen);
	const tabBarOpen = horizontalTabs ? horizontalTabsOpen : sideTabsOpen;
	const activeSplit = useTabsStore(state => {
		const cur = state.tabs.find(t => t.current);
		if (!cur) return null;
		const s = state.splits.find(g => g.tabIds.includes(cur.id));
		if (!s) return null;
		const validCount = s.tabIds.filter(id => isEmptySplitSlot(id) || state.tabs.some(t => t.id === id)).length;
		return validCount >= 2 ? s : null;
	});
	const activeSplitCount = activeSplit?.tabIds.length ?? 0;
	const { ref: splitBtnRef, placeholder: splitBtnAttrs } = useHolyAttr({
		title: activeSplit ? `Split view (${activeSplitCount} tiles)` : "Open split view",
		"aria-label": activeSplit ? `Split view (${activeSplitCount} tiles)` : "Open split view",
	});
	const { ref: tabViewRef, placeholder: tabViewAttrs } = useHolyAttr({ title: tabViewOpen ? "Close tabs" : "Show tabs", "aria-label": tabViewOpen ? "Close tabs" : "Show tabs" });
	const tabBarToggleLabel = horizontalTabs ? (horizontalTabsOpen ? "Hide tab bar" : "Show tab bar") : sideTabsOpen ? "Hide tab panel" : "Show tab panel";
	const { ref: horizontalTabsRef, placeholder: horizontalTabsAttrs } = useHolyAttr({ title: tabBarToggleLabel, "aria-label": tabBarToggleLabel });
	const tabBarChevronClass = horizontalTabs ? ((tabsPos === "top" && horizontalTabsOpen) || (tabsPos === "bottom" && !horizontalTabsOpen) ? "rotate-180" : "") : (tabsPos === "left" && sideTabsOpen) || (tabsPos === "right" && !sideTabsOpen) ? "rotate-90" : "-rotate-90";
	const openSplitMenu = (e: React.MouseEvent<HTMLElement>) => {
		const store = useTabsStore.getState();
		const cur = store.tabs.find(t => t.current);
		if (!cur) return;
		const rect = e.currentTarget.getBoundingClientRect();
		const split = store.splits.find(g => g.tabIds.includes(cur.id));
		const items: MenuItem[] = [];
		if (!split) {
			items.push({ title: <HolyText text="Split side by side" />, icon: <Squares2X2Icon className="size-4.5" />, onClick: () => store.openSplitSlot("cols2") }, { title: <HolyText text="Split top & bottom" />, icon: <Squares2X2Icon className="size-4.5" />, onClick: () => store.openSplitSlot("rows2") });
			const others = store.tabs.filter(t => t.id !== cur.id).slice(0, 10);
			if (others.length > 0) {
				items.push({
					title: <HolyText text="Split with open tab" />,
					icon: <PlusIcon className="size-4.5" />,
					onClick: () => undefined,
					children: others.map(t => ({
						title: t.title || t.displayUrl || "Tab",
						icon: null,
						onClick: () => store.splitTabs(cur.id, t.id),
					})),
				});
			}
		} else {
			const count = split.tabIds.length;
			const emptySlotId = split.tabIds.find(isEmptySplitSlot);
			const presets = SPLIT_PRESETS_BY_COUNT[(count >= 4 ? 4 : count === 3 ? 3 : 2) as 2 | 3 | 4];
			for (const p of presets) {
				items.push({
					title: <HolyText text={p.label} />,
					icon: split.preset === p.id ? <CheckIcon className="size-4 text-(--accent)" /> : <Squares2X2Icon className="size-4 opacity-60" />,
					onClick: () => store.setSplitPreset(split.id, p.id),
				});
			}
			if (!emptySlotId && count < MAX_SPLIT_TILES) {
				items.push({
					title: <HolyText text={`Add tile (${count}/${MAX_SPLIT_TILES})`} />,
					icon: <PlusIcon className="size-4.5" />,
					onClick: () => store.openSplitSlot(),
				});
				const available = store.tabs.filter(t => !split.tabIds.includes(t.id)).slice(0, 10);
				if (available.length > 0) {
					items.push({
						title: <HolyText text="Add open tab to split" />,
						icon: <PlusIcon className="size-4.5" />,
						onClick: () => undefined,
						children: available.map(t => ({
							title: t.title || t.displayUrl || "Tab",
							icon: null,
							onClick: () => store.splitTabs(cur.id, t.id),
						})),
					});
				}
			}
			if (emptySlotId) {
				items.push({
					title: <HolyText text="Cancel empty slot" />,
					icon: <ArrowUturnLeftIcon className="size-4.5" />,
					onClick: () => store.dismissSplitSlot(split.id, emptySlotId),
				});
			}
			items.push(
				{ title: <HolyText text="Rotate tiles" />, icon: <ArrowsRightLeftIcon className="size-4.5" />, onClick: () => store.rotateSplitTiles(split.id) },
				{ title: <HolyText text="Reset tile sizes" />, icon: <ArrowPathIcon className="size-4.5" />, onClick: () => store.setSplitRatios(split.id, { splitX: 0.5, splitY: 0.5, splitX2: 0.67 }) },
				{ title: <HolyText text="Un-tile split" />, icon: <ArrowUturnLeftIcon className="size-4.5" />, onClick: () => store.unsplitGroup(split.id) },
			);
		}
		setContextMenu({ x: rect.right, y: rect.bottom + 8, visible: true, items, align: "end" });
	};
	const splitButton = currentTab ? (
		<button
			type="button"
			ref={splitBtnRef}
			{...splitBtnAttrs}
			aria-haspopup={activeSplit ? "menu" : undefined}
			aria-pressed={Boolean(activeSplit)}
			onClick={e => {
				if (!activeSplit) {
					useTabsStore.getState().openSplitSlot("cols2");
					return;
				}
				openSplitMenu(e);
			}}
			onContextMenu={e => {
				e.preventDefault();
				openSplitMenu(e);
			}}
			className={`group flex shrink-0 items-center justify-center gap-1 rounded-full cursor-pointer duration-200 ${activeSplit ? "h-9 px-2.5 bg-(--secondary) text-(--text-primary) inset-shadow-(--inset-shadow-accent)" : "p-0.5 text-(--text-secondary) hover:text-(--text-primary)"}`}
		>
			<Squares2X2Icon className={activeSplit ? "size-4.5 text-(--accent)" : "size-6"} />
			{activeSplit && <span className="text-xs font-bold tabular-nums leading-none">{activeSplitCount}</span>}
		</button>
	) : null;
	const tabViewButton = (
		<div aria-hidden={!tabView} inert={!tabView} className={`grid shrink-0 transition-[grid-template-columns,margin,opacity,transform] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${tabView ? "grid-cols-[1fr] mr-0 opacity-100 scale-100" : "grid-cols-[0fr] -mr-2.5 opacity-0 scale-75 pointer-events-none"}`}>
			<div className="min-w-0 overflow-hidden">
				<ShellButton
					ref={tabViewRef}
					{...tabViewAttrs}
					aria-pressed={tabViewOpen}
					className={compact ? "p-0.5 rounded-full bg-(--secondary) inset-shadow-(--inset-shadow-primary) hover:inset-shadow-(--inset-shadow-accent) aria-pressed:inset-shadow-(--inset-shadow-accent)" : undefined}
					onClick={() => setTabViewOpen(!tabViewOpen)}
				>
					<TabCountIcon count={tabCount} className="size-8" />
				</ShellButton>
			</div>
		</div>
	);
	const horizontalTabsButton = (
		<div
			aria-hidden={!showTabBarToggle}
			inert={!showTabBarToggle}
			className={`grid shrink-0 transition-[grid-template-columns,margin,opacity,transform] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${showTabBarToggle ? "grid-cols-[1fr] mr-0 opacity-100 scale-100" : "grid-cols-[0fr] -mr-2.5 opacity-0 scale-75 pointer-events-none"}`}
		>
			<div className="min-w-0 overflow-hidden">
				<button
					type="button"
					ref={horizontalTabsRef}
					{...horizontalTabsAttrs}
					aria-pressed={tabBarOpen}
					onClick={() => (horizontalTabs ? setHorizontalTabsOpen(!horizontalTabsOpen) : setSideTabsOpen(!sideTabsOpen))}
					className="group flex shrink-0 items-center gap-0.5 h-9 px-2 rounded-full bg-(--secondary) text-(--text-secondary) hover:text-(--text-primary) inset-shadow-(--inset-shadow-primary) hover:inset-shadow-(--inset-shadow-accent) cursor-pointer duration-200"
				>
					<TabCountIcon count={tabCount} className="size-7" />
					<ChevronDownIcon className={`size-3.5 text-(--text-tertiary) group-hover:text-(--text-primary) transition-transform duration-200 ${tabBarChevronClass}`} />
				</button>
			</div>
		</div>
	);
	const openCompactMenu = (e: React.MouseEvent<HTMLElement>) => {
		const rect = e.currentTarget.getBoundingClientRect();
		// The menu keeps itself on screen, so anchoring at the right edge lines it up under the button.
		const anchor = { x: rect.right, y: rect.bottom + 8 };
		setContextMenu({ ...anchor, visible: true, items: compactMenu(anchor), align: "end" });
	};
	const compactTrigger = (
		<button ref={menuTriggerRef} {...menuTriggerAttrs} aria-haspopup="menu" className="group flex shrink-0 items-center gap-1.5 p-1 pl-2 rounded-full bg-(--secondary) inset-shadow-(--inset-shadow-primary) hover:inset-shadow-(--inset-shadow-accent) cursor-pointer duration-200" onClick={openCompactMenu}>
			<Bars3Icon className="size-5.5 stroke-[0.5] stroke-current text-(--text-secondary) group-hover:text-(--text-primary) duration-150" />
			{accountinfo?.avatar ? (
				typeof accountinfo.avatar === "string" ? (
					<img src={accountinfo.avatar} alt="" className="size-7 rounded-full pointer-events-none select-none" />
				) : (
					<span className="flex size-7 items-center justify-center">{accountinfo.avatar}</span>
				)
			) : (
				<UserCircleIcon className="size-7 text-(--text-secondary) group-hover:text-(--text-primary) duration-150" />
			)}
		</button>
	);

	const row = (
		<BarHoldContext.Provider value={bar.hold}>
			<div id="shell" ref={rowRef} className={"flex justify-between gap-2.5 p-1 duration-200"}>
				<div className="flex flex-1 min-w-0 items-center justify-start gap-2.5">
					{/* On tiny screens home and the nav buttons live in the compact menu; hiding the whole group lets the search sit flush left. */}
					<div className={`relative items-center justify-center gap-1 ${tiny ? "hidden" : "flex"}`}>
						<button type="button" className="group relative flex items-center justify-center mr-1 cursor-pointer" title={`Home - Go to the homepage`} onClick={goHome}>
							<FracitalLogo className="size-9 group-hover:-translate-y-1 group-hover:opacity-0 duration-150 pointer-events-none" />
							<HomeIcon
								className={
									"absolute size-7 text-(--text-secondary) opacity-0 translate-y-1 group-hover:text-(--text-primary) group-hover:opacity-100 group-hover:translate-y-0 pointer-events-none duration-150" +
									" " +
									`
                            ${isLight ? "text-(--text-secondary)" : "text-(--text-primary)"}
                        `
								}
							/>
						</button>
						{navPill(true)}
					</div>
					<div className="relative flex flex-1 min-w-0 items-center">
						<Search tab={currentTab} />
					</div>
				</div>
				<div className="flex shrink-0 items-center justify-end gap-2.5">
					{compact ? (
						<>
							{tabViewButton}
							{horizontalTabsButton}
							{splitButton}
							{barToggle("flex shrink-0 items-center justify-center p-2 rounded-full bg-(--secondary) text-(--text-secondary) inset-shadow-(--inset-shadow-primary) hover:inset-shadow-(--inset-shadow-accent) hover:text-(--text-primary) cursor-pointer duration-200")}
							{compactTrigger}
						</>
					) : (
						<>
							{tabViewButton}
							{horizontalTabsButton}
							{splitButton}
							<ShellButton
								title={isFullscreen ? "Exit Fullscreen" : "Enter Fullscreen"}
								onClick={() => {
									if (document.fullscreenElement) {
										document.exitFullscreen();
									} else {
										if (document.body) {
											document.body.requestFullscreen().catch(err => {
												console.error("Error attempting to enable full-screen mode:", err);
											});
										}
									}
								}}
							>
								{isFullscreen ? <ArrowsPointingInIcon className="p-0.5 size-6 text-current stroke-current stroke-1" /> : <ArrowsPointingOutIcon className="p-0.5 size-6 text-current stroke-current stroke-1" />}
							</ShellButton>
							<ShellButton
								title="Settings"
								onClick={() =>
									newTab({
										id: createId(),
										title: "Settings",
										url: "about:settings",
										icon: <Cog6ToothIcon className="size-5" />,
										displayUrl: "about:settings",
									})
								}
							>
								<Cog6ToothIcon className="size-6" />
							</ShellButton>
							<div
								className={
									"group relative flex justify-center items-center min-h-5 p-2 px-3 gap-1 rounded-full bg-(--secondary) cursor-pointer duration-200" +
									" " +
									`
                    inset-shadow-(--inset-shadow-primary)
                    hover:inset-shadow-[0_0_0_2px_var(--accent)]
                `
								}
								aria-haspopup={engines.length > 2 ? "menu" : undefined}
								// Two engines: a click switches to the other. More: a click lists them to pick from.
								onMouseDown={() => {
									if (engines.length > 2) return;
									setEngine(engines[(engines.indexOf(shownProxy) + 1) % engines.length]);
								}}
								onClick={e => {
									if (engines.length <= 2) return;
									const rect = e.currentTarget.getBoundingClientRect();
									setContextMenu({ x: rect.left, y: rect.bottom + 8, visible: true, items: engines.map(engineItem) });
								}}
							>
								<div className="flex items-center overflow-hidden h-5">
									<div
										className={
											"flex flex-col items-start gap-2 h-4.5 duration-150" +
											" " +
											`
                            ${shownProxy === "uv" ? "" : "-translate-y-6.5 pointer-events-none"}
                        `
										}
									>
										<div className={"flex items-center justify-center gap-2 duration-150"}>
											<span className="text-(--text-secondary) group-hover:text-(--text-primary) font-bold text-lg duration-150">UV</span>
											<span className="max-w-16 truncate text-(--text-tertiary) group-hover:text-(--text-primary) font-semibold duration-150" title={uvVersion}>
												{uvVersion}
											</span>
										</div>
										<div
											className={
												"flex items-center justify-center gap-2 duration-150" +
												" " +
												`
                                ${shownProxy === "sj" ? "" : "absolute opacity-0 pointer-events-none"}
                            `
											}
										>
											<span className="text-(--text-secondary) group-hover:text-(--text-primary) font-bold text-lg duration-150">Scramjet</span>
											<span className="max-w-16 truncate text-(--text-tertiary) group-hover:text-(--text-primary) font-semibold duration-150" title={sjVersion}>
												{sjVersion}
											</span>
											{sjState && <HolyText as="span" className="text-(--text-tertiary) group-hover:text-(--text-primary) font-medium text-sm duration-150" text={sjState} />}
										</div>
										<div
											className={
												"flex items-center justify-center gap-2 duration-150" +
												" " +
												`
                                ${shownProxy === "sj3" ? "" : "absolute opacity-0 pointer-events-none"}
                            `
											}
										>
											<HolyText as="span" className="text-(--text-secondary) group-hover:text-(--text-primary) font-bold text-lg duration-150" text="Scramjet v3" />
											<span className="max-w-16 truncate text-(--text-tertiary) group-hover:text-(--text-primary) font-semibold duration-150" title={sj3Version}>
												{sj3Version}
											</span>
											{sj3State && <HolyText as="span" className="text-(--text-tertiary) group-hover:text-(--text-primary) font-medium text-sm duration-150" text={sj3State} />}
										</div>
										<div
											className={
												"flex items-center justify-center gap-2 duration-150" +
												" " +
												`
                                ${shownProxy === "st" ? "" : "absolute opacity-0 pointer-events-none"}
                            `
											}
										>
											<HolyText as="span" className="text-(--text-secondary) group-hover:text-(--text-primary) font-bold text-lg duration-150" text="Stomp" />
											<span className="max-w-16 truncate text-(--text-tertiary) group-hover:text-(--text-primary) font-semibold duration-150" title={stompBuild}>
												{stompBuild}
											</span>
											{stompState && <HolyText as="span" className="text-(--text-tertiary) group-hover:text-(--text-primary) font-medium text-sm duration-150" text={stompState} />}
										</div>
									</div>
								</div>
								<ChevronUpDownIcon className="size-5 text-(--text-tertiary) group-hover:text-(--text-secondary) stroke-current stroke-1 cursor-pointer duration-150" />
							</div>
							<BarSettingsMenu
								bar={bar}
								dark={dark}
								title="Top bar"
								trigger={(toggle, open) => (
									<div className={`flex items-center rounded-full bg-(--secondary) text-(--text-secondary) duration-200 inset-shadow-(--inset-shadow-primary) hover:inset-shadow-(--inset-shadow-accent) ${open ? "inset-shadow-(--inset-shadow-accent)" : ""}`}>
										{barToggle("flex items-center justify-center p-2 pr-1 rounded-l-full hover:text-(--text-primary) cursor-pointer duration-200", e => {
											e.preventDefault();
											toggle();
										})}
										<button ref={barSettingsRef} {...barSettingsAttrs} aria-haspopup="dialog" aria-expanded={open} className="flex items-center justify-center p-2 pl-0.5 rounded-r-full hover:text-(--text-primary) cursor-pointer duration-200" onClick={toggle}>
											<ChevronDownIcon className={`size-4 stroke-current stroke-1 duration-200 ${open ? "rotate-180" : ""}`} />
										</button>
									</div>
								)}
							/>
							<ShellButton
								title="Page selector"
								onClick={(e: React.MouseEvent) => {
									const items: MenuItem[] = [
										{
											title: "File Manager",
											onClick: () => {
												newTab({
													id: createId(),
													title: "File Manager",
													url: "about:files",
													icon: <FolderIcon className="size-4.5" />,
													displayUrl: "about:files",
												});
											},
											icon: <FolderIcon className="size-4.5" />,
										},
										{
											title: <HolyText text="Studio" />,
											onClick: () => openInStudio(),
											icon: <CodeBracketIcon className="size-4.5" />,
										},
										{
											title: "Games",
											onClick: () => {
												newTab({
													id: createId(),
													title: "Games",
													url: "about:games",
													icon: <PlayIcon className="size-4.5" />,
													displayUrl: "about:games",
												});
											},
											icon: <PlayIcon className="size-4.5" />,
										},
										{
											title: "Music",
											onClick: () => openLibraryPage(""),
											icon: <MusicalNoteIcon className="size-4.5" />,
										},
										{
											title: <HolyText text="History" />,
											onClick: () => openPage("about:history", "History", <ClockIcon className="size-4.5" />),
											icon: <ClockIcon className="size-4.5" />,
										},
										{
											title: <HolyText text="Extensions" />,
											onClick: () => openPage("about:extensions", "Extensions", <PuzzlePieceIcon className="size-4.5" />),
											icon: <PuzzlePieceIcon className="size-4.5" />,
										},
										{
											title: <HolyText text="Web Store" />,
											onClick: () => openPage("about:store", "Web Store", <ShoppingBagIcon className="size-4.5" />),
											icon: <ShoppingBagIcon className="size-4.5" />,
										},
										{
											title: <HolyText text="Blog" />,
											onClick: () => openPage("about:blog", "Blog", <NewspaperIcon className="size-4.5" />),
											icon: <NewspaperIcon className="size-4.5" />,
										},
										{
											title: <HolyText text="Feedback" />,
											onClick: () => openPage("about:feedback", "Feedback", <LightBulbIcon className="size-4.5" />),
											icon: <LightBulbIcon className="size-4.5" />,
										},
									];
									if (!accountinfo) {
										// Signed-in users get Privacy Policy in the account dropdown; expose it here for signed-out visitors.
										items.push(sep, {
											title: <HolyText text="Privacy Policy" />,
											onClick: () => openPage("https://fracit.al/privacy", "Privacy Policy"),
											icon: <InformationCircleIcon className="size-4.5" />,
										});
									}

									const rect = e.currentTarget.getBoundingClientRect();
									setContextMenu({ x: rect.right, y: rect.bottom + 8, visible: true, items, align: "end" });
								}}
							>
								<Bars3Icon className="size-5.5 stroke-[0.5] stroke-current" />
							</ShellButton>
							{accountinfo ? (
								<UserCard
									avatar={
										accountinfo.avatar ? (
											typeof accountinfo.avatar === "string" ? (
												<img src={accountinfo.avatar} alt={`${accountinfo.display}'s avatar`} className="size-7 rounded-full pointer-events-none select-none" />
											) : (
												accountinfo.avatar
											)
										) : (
											<UserCircleIcon
												className={
													"size-7" +
													" " +
													`
								${isLight ? "text-(--text-secondary)" : "text-(--text-primary)"}
							`
												}
											/>
										)
									}
									id={accountinfo.id}
									display={accountinfo.display}
									handle={accountinfo.handle}
								/>
							) : (
								<UserCircleIcon
									className={
										"size-8" +
										" " +
										"cursor-pointer" +
										`
                        ${isLight ? "text-(--text-secondary)" : "text-(--text-primary)"}
                    `
									}
									onClick={() => {
										newTab({
											id: createId(),
											url: "about:account",
											displayUrl: "about:account",
											title: "Fracital Account",
											icon: null,
											current: true,
										});
									}}
								/>
							)}
						</>
					)}
				</div>
				{contextMenu?.visible && <ContextMenu items={contextMenu.items} position={{ x: contextMenu.x, y: contextMenu.y }} align={contextMenu.align} onClose={() => setContextMenu(null)} />}
				{barPanelAt &&
					createPortal(
						<div ref={barPanelRef} className="fixed z-50" style={{ top: barPanelAt.y, right: Math.max(8, window.innerWidth - barPanelAt.x) }}>
							<BarSettingsPanel bar={bar} dark={dark} title="Top bar" />
						</div>,
						portalTarget(),
					)}
			</div>
		</BarHoldContext.Provider>
	);

	return (
		<>
			{bar.inFlow && row}
			{/* Auto-hidden, the bar slides over the page so the page never resizes. */}
			{bar.autoHide && (
				<div ref={overlayRef} className={`absolute inset-x-3 top-3 z-40 duration-200 ease-out ${bar.shown ? "translate-y-0 opacity-100" : "-translate-y-[calc(100%+1rem)] opacity-0 pointer-events-none"}`}>
					<div className="rounded-2xl bg-(--primary) p-1.5 shadow-[0_10px_40px_#00000070] inset-shadow-(--inset-shadow-primary)">{row}</div>
				</div>
			)}
			{bar.mode === "button" && !bar.open && <BarOpenHandle dark={dark} onOpen={() => bar.setOpen(true)} />}
			{/* On a touchscreen nothing hovers near the top to bring an auto-hidden bar back: tap this instead. */}
			{bar.autoHide && !bar.shown && noHover && <BarOpenHandle dark={dark} onOpen={() => bar.setRevealed(true)} />}
		</>
	);
};

export default memo(Shell);

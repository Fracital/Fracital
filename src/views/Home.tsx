import { faDiscord } from "@fortawesome/free-brands-svg-icons";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { ChatBubbleLeftRightIcon, MagnifyingGlassIcon } from "@heroicons/react/24/solid";
import { createId } from "@paralleldrive/cuid2";
import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { RevSlot } from "../components/AdBanner";
import { InlineAnnouncements } from "../components/AnnouncementHost";
import { useAdStompStore } from "../libs/stompAds";
import { HolyLink } from "../components/common/HolyLink";
import { HolyText } from "../components/common/HolyText";
import { HomeSnow } from "../components/HomeSnow";
import { QuickLinksGrid } from "../components/LinkCard";
import { useOmniBox } from "../libs/omni/useOmniBox";
import { PolicyNotice } from "../components/PolicyNotice";
import { PromoNotice } from "../components/StreakBadge";
import { navigationEvent } from "../libs/eventBus";
import { useHolyAttr } from "../libs/holy-attr";
import { recordSearch } from "../libs/omni/searchHistory";
import { isSearchQuery, urlFromInput } from "../libs/searchEngines";
import { isChristmasTheme } from "../libs/theme";
import { useSettingsStore, useTabsStore } from "../store";
import { homeSnowAmount, homeSnowMode } from "../types";

// Loaded when someone first switches to it, so the new tab page itself stays small.
const ForYou = lazy(() => import("./ForYou"));

export interface linkProps {
	title: string;
	icon: string;
	color: string;
	href: string;
}

interface HomeProps {
	className?: string;
	/** This new tab is the one on screen (only it shows the video ad). */
	active?: boolean;
	/** The part after "about:newtab?": "fyp" for the For You mode. */
	query?: string;
}

const Home = memo(function Home({ className, active, query }: HomeProps) {
	const brightness = useSettingsStore(state => state.settings.brightness);
	const theme = useSettingsStore(state => state.settings.theme);
	const snowPref = useSettingsStore(state => homeSnowMode(state.settings));
	const snowParticles = useSettingsStore(state => homeSnowAmount(state.settings));
	const adMode = useAdStompStore(state => state.mode);
	const fyp = (query ?? "").split("&").includes("fyp");
	const dark = brightness !== "light";
	const festive = isChristmasTheme(theme);
	const showSnow = snowPref === "on" || (snowPref === "auto" && (festive || new Date().getMonth() === 11));

	const { ref: searchRef, placeholder: searchAttrs } = useHolyAttr({ placeholder: "Search or type a web address", "aria-label": "Search or type a web address" });
	const containerRef = useRef<HTMLDivElement | null>(null);
	const scrollRef = useRef<HTMLDivElement | null>(null);
	const inputRef = useRef<HTMLInputElement | null>(null);
	const mergedInputRef = useCallback(
		(el: HTMLInputElement | null) => {
			inputRef.current = el;
			return searchRef(el);
		},
		[searchRef],
	);
	const formRef = useRef<HTMLFormElement | null>(null);
	const snowPileRef = useRef<HTMLCanvasElement | null>(null);
	const clearSearchSnowRef = useRef<(() => void) | null>(null);
	const modeGroupRef = useRef<HTMLDivElement | null>(null);
	const [modeThumb, setModeThumb] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
	const prevFypRef = useRef(fyp);
	const [viewAnim, setViewAnim] = useState<"" | "media-slide-next" | "media-slide-prev">("");
	const [homeSlot, setHomeSlot] = useState<"leaderboard-newtab" | "mobile-unit-newtab" | null>(null);
	const [q, setQ] = useState("");
	const [focused, setFocused] = useState(false);

	useLayoutEffect(() => {
		const group = modeGroupRef.current;
		if (!group) return;
		const measure = () => {
			const pill = group.querySelector<HTMLElement>(`[data-mode="${fyp ? "fyp" : "newtab"}"]`);
			setModeThumb(pill ? { left: pill.offsetLeft, top: pill.offsetTop, width: pill.offsetWidth, height: pill.offsetHeight } : null);
		};
		measure();
		const ro = new ResizeObserver(measure);
		ro.observe(group);
		return () => ro.disconnect();
	}, [fyp]);

	useEffect(() => {
		if (prevFypRef.current !== fyp) {
			setViewAnim(fyp ? "media-slide-next" : "media-slide-prev");
			prevFypRef.current = fyp;
		}
		if (scrollRef.current) scrollRef.current.scrollTop = 0;
	}, [fyp]);

	useEffect(() => {
		const el = containerRef.current;
		if (!el) return;
		const measure = () => setHomeSlot(el.clientWidth >= 744 ? "leaderboard-newtab" : "mobile-unit-newtab");
		measure();
		const ro = new ResizeObserver(measure);
		ro.observe(el);
		return () => ro.disconnect();
	}, []);
	const currentTabId = () => useTabsStore.getState().tabs.find(t => t.current)?.id;

	/** Opens what was typed in this tab, the way the address bar does. */
	const go = (query: string) => {
		const text = query.trim();
		const id = currentTabId();
		if (!text || !id) return;
		if (isSearchQuery(text)) recordSearch(text);
		navigationEvent({ url: urlFromInput(text), icon: null, title: "New Tab", displayUrl: text, id });
	};
	const acceptHintAttr = useHolyAttr({ title: "Press Tab or Right Arrow to complete" });

	/** Switches this tab between the plain new tab page and For You; the address shows which, so back and forward work. */
	const setMode = (forYou: boolean) => {
		const id = currentTabId();
		if (!id || forYou === fyp) return;
		const url = forYou ? "about:newtab?fyp" : "about:newtab";
		navigationEvent({ url, displayUrl: url, title: "New Tab", icon: null, id });
	};

	// The same suggestions as the address bar, under the box.
	const omni = useOmniBox({
		inputRef,
		anchorRef: formRef,
		query: q,
		enabled: focused,
		onNavigate: target => {
			const id = currentTabId();
			if (id) navigationEvent({ ...target, id });
		},
		onFill: setQ,
		onSubmitPlain: go,
	});

	/** The community chat (about:chat): the open chat tab, or a new one. Offered only when the server runs it. */
	const chatOn = typeof window !== "undefined" && !!window.__FRX_CFG__?.talk;
	const openChat = () => {
		const { tabs, setCurrentTab, newTab } = useTabsStore.getState();
		const existing = tabs.find(t => t.url === "about:chat");
		if (existing) setCurrentTab(existing.id);
		else newTab({ id: createId(), url: "about:chat", displayUrl: "about:chat", title: "Chat", icon: <ChatBubbleLeftRightIcon className="size-4.5" />, current: true });
	};

	return (
		<div ref={containerRef} className={"relative @container size-full overflow-hidden" + (className ? " " + className : "")}>
			<HomeSnow showSnow={showSnow} maxParticles={snowParticles} festive={festive} dark={dark} active={active} sceneRef={containerRef} scrollRef={scrollRef} pileCanvasRef={snowPileRef} clearSearchSnowRef={clearSearchSnowRef} />
			<div className="relative z-10 flex flex-col items-center size-full overflow-hidden px-2 pt-2">
				{/* Vertically centered block with a shared bounded viewport so FRACITAL + search stay centered, never clip, and never jump between views. */}
				<div className="flex flex-1 min-h-0 w-full flex-col items-center justify-center overflow-hidden py-4">
					<div className="flex max-h-full min-h-0 w-full flex-col items-center gap-3.5">
						<div className="flex shrink-0 flex-col w-full items-center gap-3.5">
							<span className="text-5xl @lg:text-6xl @2xl:text-7xl font-black text-center text-accent text-stroke">
								<HolyText text="FRACITAL" className={festive ? (dark ? "candy-cane-text" : "candy-cane-text candy-cane-text-light") : undefined} />
							</span>
							<form
								ref={formRef}
								data-snow-surface="pill"
								className="relative flex w-full max-w-3xl items-center gap-2 px-4 rounded-full bg-(--secondary) inset-shadow-(--inset-shadow-secondary) focus-within:inset-shadow-(--inset-shadow-accent) duration-200"
								onSubmit={e => {
									e.preventDefault();
									go(q);
								}}
							>
								<MagnifyingGlassIcon className="size-5 shrink-0 text-(--text-tertiary)" />
								<div className="relative flex flex-1 min-w-0 items-center overflow-hidden">
									{omni.ghost && (
										<div aria-hidden className="pointer-events-none absolute inset-0 flex items-center overflow-hidden whitespace-pre font-semibold">
											<span className="invisible">{q}</span>
											<span className="text-(--text-tertiary)/70">{omni.ghost.suffix}</span>
										</div>
									)}
									<input
										ref={mergedInputRef}
										{...searchAttrs}
										{...omni.inputProps}
										name="q"
										type="text"
										value={q}
										onChange={e => {
											setQ(e.target.value);
											clearSearchSnowRef.current?.();
										}}
										onFocus={() => setFocused(true)}
										onBlur={() => setFocused(false)}
										onKeyDown={omni.onKeyDown}
										className="relative z-10 w-full min-w-0 py-3 bg-transparent outline-none text-(--text-primary) font-semibold placeholder:text-(--text-tertiary)"
									/>
								</div>
								{omni.ghost && (
									<button
										type="button"
										ref={acceptHintAttr.ref}
										{...acceptHintAttr.placeholder}
										onMouseDown={e => e.preventDefault()}
										onClick={() => omni.acceptGhost()}
										className="shrink-0 px-1.5 py-0.5 rounded-md border border-(--border-primary)/60 bg-(--tertiary)/70 text-[10px] font-semibold text-(--text-tertiary) hover:text-(--text-primary) cursor-pointer duration-150"
									>
										<HolyText text="Tab" />
									</button>
								)}
							</form>
							{omni.dropdown}
							<div ref={modeGroupRef} className="relative flex items-center gap-1 p-1 rounded-full bg-(--secondary) inset-shadow-(--inset-shadow-secondary)">
								{modeThumb && (
									<span
										aria-hidden="true"
										className="pointer-events-none absolute top-0 left-0 rounded-full bg-(--accent) transition-[transform,width] duration-250 ease-[cubic-bezier(0.22,1,0.36,1)]"
										style={{
											width: modeThumb.width,
											height: modeThumb.height,
											transform: `translate3d(${modeThumb.left}px, ${modeThumb.top}px, 0)`,
										}}
									/>
								)}
								{(
									[
										[false, "newtab", "New tab"],
										[true, "fyp", "For you"],
									] as const
								).map(([forYou, key, label]) => (
									<button
										key={key}
										type="button"
										data-mode={key}
										aria-pressed={forYou === fyp}
										onClick={() => setMode(forYou)}
										className={`relative z-10 px-3.5 py-1 rounded-full text-sm font-semibold transition-colors duration-200 cursor-pointer ${forYou === fyp ? "text-white" : "text-(--text-secondary) hover:text-(--text-primary)"}`}
									>
										<HolyText text={label} />
									</button>
								))}
							</div>
							<InlineAnnouncements view="newtab" className="max-w-3xl" />
							<PromoNotice className="max-w-3xl" />
							<PolicyNotice className="max-w-3xl" />
							{chatOn && (
								<button type="button" onClick={openChat} className="flex items-center gap-2 px-4 py-2 rounded-full bg-(--secondary) inset-shadow-(--inset-shadow-secondary) hover:inset-shadow-(--inset-shadow-accent) text-(--text-secondary) hover:text-(--text-primary) font-semibold duration-200">
									<ChatBubbleLeftRightIcon className="size-5 shrink-0 text-accent" />
									<HolyText text="Chat with the community" />
								</button>
							)}
						</div>

						{/* Shared fixed-height bounded viewport for New tab & For you so switching views swaps in-place without moving the centered header. */}
						<div ref={scrollRef} className="w-full max-w-5xl h-[min(26rem,46vh)] min-h-0 overflow-y-auto px-1">
							<div key={fyp ? "fyp" : "newtab"} className={`mx-auto flex w-full flex-col items-center gap-4 pt-3.5 pb-4 ${viewAnim}`}>
								{fyp ? (
									<Suspense fallback={<div className="h-44 w-full max-w-5xl rounded-2xl bg-[#8881] animate-pulse" aria-hidden="true" />}>
										<ForYou />
									</Suspense>
								) : (
									<>
										<QuickLinksGrid className="max-w-3xl" />
										{/* Use the 728×90 leaderboard when wide enough so new tab pulls from a separate creative pool than 300×250 slots.
										    In STomp fallback mode on desktop (>=1024px), SideAd already hosts the proxied RevIQ+GPT instance, so skip a second concurrent heavy ad frame here. */}
										{active && homeSlot && !(adMode === "stomp" && homeSlot === "leaderboard-newtab") && <RevSlot key={homeSlot} name={homeSlot} className="flex justify-center max-w-full overflow-hidden" />}
									</>
								)}
							</div>
						</div>
					</div>
				</div>
				<div className="flex shrink-0 flex-wrap items-center w-full overflow-hidden pb-1">
					<a
						target="_blank"
						rel="noopener noreferrer"
						href="/LICENSE"
						className={
							"flex items-center h-full p-2 rounded-md leading-none text-(--text-quaternary) font-bold text-lg duration-150" +
							" " +
							`
                    ${brightness === "dark" ? "hover:bg-[#ffffff18] hover:text-(--text-secondary)" : "hover:bg-[#00000025] hover:text-(--text-secondary)"}
                `
						}
					>
						<HolyText text="© Fracital 2026" />
					</a>
					<div className="flex gap-1.5 p-1.5">
						<HolyLink href="https://discord.gg/fracital" target="_blank" className="flex items-center gap-1.5 text-(--text-quaternary) hover:text-(--text-tertiary) font-bold text-lg">
							<FontAwesomeIcon icon={faDiscord} className="text-current duration-150" />
							<span className="text-current duration-150">
								<HolyText text="Discord" />
							</span>
						</HolyLink>
					</div>
				</div>
			</div>
			{showSnow && <canvas ref={snowPileRef} aria-hidden="true" className="pointer-events-none absolute inset-0 size-full z-20" />}
		</div>
	);
});

export default Home;

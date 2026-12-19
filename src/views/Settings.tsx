import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createId } from "@paralleldrive/cuid2";
import { ArrowUpTrayIcon, CheckIcon, ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, GlobeAltIcon, MagnifyingGlassIcon, PaintBrushIcon, RectangleGroupIcon, ShoppingBagIcon, XMarkIcon } from "@heroicons/react/24/solid";
import { QuickLinksGrid } from "../components/LinkCard";
import { Slider } from "../components/common/Slider";
import { SlidingPillGroup } from "../components/common/SlidingPillGroup";
import { CreateThemeCard, ThemeCard } from "../components/ThemeCard";
import { ThemeCreator, type ThemeCreatorDraft } from "../components/ThemeCreator";
import { getMe } from "../libs/auth";
import { isPhoneScreen } from "../libs/bootCache";
import { quickLinks } from "../libs/init";
import { findOwnedStoreTheme, getStoreItem, listStoreItems, nextPatchVersion, publishStoreTheme, updateStoreTheme, type StoreItem } from "../libs/storeApi";
import { BIG_PLAYER_DEFAULT_SETTING, flushPersistedTabs, useSettingsStore, useTabsStore } from "../store";
import { DEFAULT_DARK_PALETTE, deleteTheme, listThemes, loadTheme, parseImportedTheme, saveCustomTheme, type ThemeRecord } from "../libs/theme";
import { patchSettingsFile, readSettingsFile } from "../libs/settingsFile";
import { applyPendingUpdates, checkForFsUpdates, useUpdaterStore } from "../libs/updater";
import {
	TAB_VIEW_SETTING,
	tabsPosition,
	type TabsPosition,
	QUICK_PLAYER_POSITION_SETTING,
	quickPlayerPosition,
	HOME_SNOW_SETTING,
	homeSnowMode,
	type HomeSnowMode,
	HOME_SNOW_AMOUNT_SETTING,
	HOME_SNOW_AMOUNT_MIN,
	HOME_SNOW_AMOUNT_MAX,
	homeSnowAmount,
	CLOSE_GROUP_TABS_SETTING,
	GROUPS_ON_TOP_SETTING,
	SPLIT_TILE_STYLE_SETTING,
	splitTileStyle,
	type SplitTileStyle,
	SPLIT_TAB_DISPLAY_SETTING,
	splitTabDisplay,
	type SplitTabDisplay,
	TAB_SLEEP_SETTING,
	TAB_SLEEP_DEFAULT_MINUTES,
	TAB_SLEEP_MAX_MINUTES,
	tabSleepMinutes,
	getProxy,
	isProxyEngine,
	type ProxyEngine,
} from "../types";
import { useHolyAttr } from "../libs/holy-attr";
import { findUnblockedLinks, type HoltUnblockedResponse, useHoltGuardStore } from "../libs/holtGuard";
import { useEngineVersions } from "../libs/proxyEngines";
import { currentSearchEngine, SEARCH_ENGINE_SETTING, SEARCH_ENGINES } from "../libs/searchEngines";

const ENGINE_NAMES: Record<ProxyEngine, string> = { st: "Stomp", sj: "Scramjet", sj3: "Scramjet v3", uv: "UV" };
const ENGINE_ABOUT: Record<ProxyEngine, string> = {
	st: "The default. Works with most sites.",
	sj: "Scramjet v2. Another engine to try when a site doesn't load.",
	sj3: "Next-generation Scramjet rewrite with improved site compatibility.",
	uv: "Another engine to try when a site doesn't load.",
};
const SEARCH_ABOUT: Record<(typeof SEARCH_ENGINES)[number]["id"], string> = {
	duckduckgo: "The default. Doesn't keep a profile of your searches.",
	google: "Google Search.",
	bing: "Microsoft's search engine.",
	brave: "Brave's own independent index.",
	startpage: "Google's results without the tracking.",
};

type SettingsPageKey = "general" | "network" | "app";

interface SettingsNavSection {
	id: string;
	label: string;
	/** Parent SettingsSection id to unfold when jumping here. */
	sectionId: string;
}

interface SettingsNavCategory {
	key: SettingsPageKey;
	name: string;
	sections: SettingsNavSection[];
}

interface SettingsSearchItem {
	id: string;
	label: string;
	summary: string;
	keywords: string;
	category: SettingsPageKey;
	/** Parent SettingsSection id to unfold when jumping here. */
	sectionId: string;
	/** Sidebar jump-link id to mark active when jumping here. */
	navSectionId: string;
}

const SETTINGS_NAV: SettingsNavCategory[] = [
	{
		key: "general",
		name: "General",
		sections: [
			{ id: "general", label: "Behavior", sectionId: "general" },
			{ id: "quick-links", label: "Quick Links", sectionId: "quick-links" },
		],
	},
	{
		key: "network",
		name: "Network",
		sections: [
			{ id: "proxy-engine", label: "Proxy Engine", sectionId: "network" },
			{ id: "search-engine", label: "Search Engine", sectionId: "network" },
			{ id: "unblocked-links", label: "Unblocked Links", sectionId: "network" },
		],
	},
	{
		key: "app",
		name: "Appearance",
		sections: [
			{ id: "tabs-appearance", label: "Tabs Appearance", sectionId: "tabs-appearance" },
			{ id: "theme", label: "Theme", sectionId: "theme" },
			{ id: "quick-player", label: "Quick Player", sectionId: "quick-player" },
		],
	},
];

const SETTINGS_SEARCH_ITEMS: SettingsSearchItem[] = [
	{
		id: "reduce-motion",
		label: "Reduce Motion",
		summary: "Turns off sliding, fading and other animations.",
		keywords: "animations system on off motion transitions",
		category: "general",
		sectionId: "general",
		navSectionId: "general",
	},
	{
		id: "close-group-tabs",
		label: "Close Tabs With Group",
		summary: "Closing a group also closes the tabs in it.",
		keywords: "close tabs group menu",
		category: "general",
		sectionId: "general",
		navSectionId: "general",
	},
	{
		id: "groups-on-top",
		label: "Keep Groups on Top",
		summary: "Groups show first and tabs in no group after them.",
		keywords: "groups top order sort tabs",
		category: "general",
		sectionId: "general",
		navSectionId: "general",
	},
	{
		id: "sleeping-tabs",
		label: "Sleeping Tabs",
		summary: "Unloads background website tabs to save memory.",
		keywords: "sleep unload background minutes memory awake sound",
		category: "general",
		sectionId: "general",
		navSectionId: "general",
	},
	{
		id: "persistent-tabs",
		label: "Persistent Tabs",
		summary: "Keeps your open tabs, pages and music queue across page refreshes.",
		keywords: "persist save restore refresh reload music queue session",
		category: "general",
		sectionId: "general",
		navSectionId: "general",
	},
	{
		id: "local-updates",
		label: "Local File Updates",
		summary: "Check for and apply updates to base themes, bundled games, and local files.",
		keywords: "update updater filesystem fs themes games migration check",
		category: "general",
		sectionId: "general",
		navSectionId: "general",
	},
	{
		id: "quick-links",
		label: "Quick Links",
		summary: "Shown on the new tab page.",
		keywords: "shortcuts bookmarks new tab page pins",
		category: "general",
		sectionId: "quick-links",
		navSectionId: "quick-links",
	},
	{
		id: "proxy-engine",
		label: "Proxy Engine",
		summary: "The engine that loads websites in your tabs.",
		keywords: "stomp scramjet scramjet v3 uv proxy network websites",
		category: "network",
		sectionId: "network",
		navSectionId: "proxy-engine",
	},
	{
		id: "search-engine",
		label: "Search Engine",
		summary: "Where the address bar sends anything that isn't a web address.",
		keywords: "duckduckgo google bing brave startpage address bar search",
		category: "network",
		sectionId: "network",
		navSectionId: "search-engine",
	},
	{
		id: "tabs-list",
		label: "Tabs List",
		summary: "Choose between the floating side panel and Big Screen tab cards.",
		keywords: "floating panel big screen side panel cards previews",
		category: "app",
		sectionId: "tabs-appearance",
		navSectionId: "tabs-appearance",
	},
	{
		id: "compact-tabs",
		label: "Compact When Minimized",
		summary: "Shrink the minimized panel or top/bottom tab bar into a slim strip of round tab icons.",
		keywords: "compact tabs rail minimized icons floating panel top bottom horizontal bar",
		category: "app",
		sectionId: "tabs-appearance",
		navSectionId: "tabs-appearance",
	},
	{
		id: "panel-click-open",
		label: "Open Panels on Click",
		summary: "What clicking inside the collapsed side panel does.",
		keywords: "anywhere except tabs off collapsed side panel click behavior",
		category: "general",
		sectionId: "general",
		navSectionId: "general",
	},
	{
		id: "tabs-position",
		label: "Tabs Position",
		summary: "Which edge of the screen the tab bar sits on.",
		keywords: "left right top bottom side panel bar position",
		category: "app",
		sectionId: "tabs-appearance",
		navSectionId: "tabs-appearance",
	},
	{
		id: "split-tile-style",
		label: "Split Tile Style",
		summary: "How tiled split tabs are framed in the viewport (floating islands or edge-to-edge panes).",
		keywords: "split tile tiling islands edge hairline panes divider hover pill",
		category: "app",
		sectionId: "tabs-appearance",
		navSectionId: "tabs-appearance",
	},
	{
		id: "split-tab-display",
		label: "Split Tabs in Sidebar",
		summary: "Show tiled tabs as one merged split row or individual tabs with slot badges.",
		keywords: "split tile sidebar merged row slot badges tab strip",
		category: "app",
		sectionId: "tabs-appearance",
		navSectionId: "tabs-appearance",
	},
	{
		id: "theme",
		label: "Theme",
		summary: "Pick a theme or build your own custom palette with live preview.",
		keywords: "themes colors dark light custom palette store import create remix christmas cozy pine frosted snow holiday",
		category: "app",
		sectionId: "theme",
		navSectionId: "theme",
	},
	{
		id: "home-snow",
		label: "Home Page Snow",
		summary: "Show gentle snowfall particles on the Home page.",
		keywords: "snow particles winter christmas holiday seasonal auto on off home newtab",
		category: "app",
		sectionId: "theme",
		navSectionId: "theme",
	},
	{
		id: "home-snow-amount",
		label: "Snow Particles",
		summary: "Limit the maximum number of falling snowflakes on the Home page.",
		keywords: "snow particles flakes limit count amount density performance christmas winter",
		category: "app",
		sectionId: "theme",
		navSectionId: "theme",
	},
	{
		id: "quick-player-position",
		label: "Quick Player Position",
		summary: "Where the mini music player sits.",
		keywords: "auto side bottom top quick player music mini bar position",
		category: "app",
		sectionId: "quick-player",
		navSectionId: "quick-player",
	},
	{
		id: "open-in-big-player",
		label: "Open in Big Player",
		summary: "Open the expanded player view by default instead of the track list.",
		keywords: "quick player music track list big player default",
		category: "app",
		sectionId: "quick-player",
		navSectionId: "quick-player",
	},
	{
		id: "all-visualizers",
		label: "All Visualizers",
		summary: "Master switch for animated audio visualizers across the music player.",
		keywords: "disable visualizers audio music",
		category: "app",
		sectionId: "quick-player",
		navSectionId: "quick-player",
	},
	{
		id: "tracks-visualizer",
		label: "Queue Visualizer",
		summary: "Show live audio bars above the queue controls while music plays.",
		keywords: "queue tracks visualizer audio music quick player",
		category: "app",
		sectionId: "quick-player",
		navSectionId: "quick-player",
	},
	{
		id: "big-player-visualizer",
		label: "Miniplayer Visualizer",
		summary: "Animate reactive audio waves over the miniplayer artwork.",
		keywords: "miniplayer mini player big player visualizer audio music quick player",
		category: "app",
		sectionId: "quick-player",
		navSectionId: "quick-player",
	},
	{
		id: "fullscreen-player-visualizer",
		label: "Fullscreen Player Visualizer",
		summary: "Animate reactive audio waves over the fullscreen player artwork.",
		keywords: "fullscreen full screen now playing player visualizer audio music",
		category: "app",
		sectionId: "quick-player",
		navSectionId: "quick-player",
	},
];
import { HolyDynamic, HolyRich } from "../components/common/HolyRich";
import { HolyText } from "../components/common/HolyText";
import { isMotionSetting, MOTION_SETTING } from "../libs/motion";

interface SettingsProps {
	className?: string;
}

interface ChoiceOption<T extends string> {
	value: T;
	label: string;
	about: string;
	/** Optional data badge (e.g. engine version). */
	extra?: React.ReactNode;
}

const SettingsCard = ({ dark, className = "", children }: { dark: boolean; className?: string; children: React.ReactNode }) => (
	<div className={`w-full min-w-0 max-w-4xl rounded-xl inset-shadow-(--inset-shadow-secondary) divide-y ${dark ? "bg-[#ffffff06] divide-[#ffffff10]" : "bg-[#00000008] divide-[#00000012]"} ${className}`}>{children}</div>
);

const ToggleSwitch = ({ checked, dark, disabled = false, label, onChange }: { checked: boolean; dark: boolean; disabled?: boolean; label: string; onChange: (next: boolean) => void }) => {
	const { ref, placeholder } = useHolyAttr({ "aria-label": label });
	return (
		<button
			ref={ref}
			{...placeholder}
			type="button"
			role="switch"
			aria-checked={checked}
			disabled={disabled}
			onClick={() => !disabled && onChange(!checked)}
			className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors duration-200 ${disabled ? "cursor-not-allowed" : "cursor-pointer"} ${checked ? "bg-(--accent)" : dark ? "bg-[#ffffff18] hover:bg-[#ffffff26]" : "bg-[#00000024] hover:bg-[#00000034]"}`}
		>
			<span className={`inline-block size-4.5 rounded-full bg-white shadow transition-transform duration-200 ${checked ? "translate-x-5.5" : "translate-x-1"}`} />
		</button>
	);
};

const SettingRow = ({ id, highlighted, title, description, control, stackOnMobile = false, children }: { id: string; highlighted: boolean; title: string; description: string; control: React.ReactNode; stackOnMobile?: boolean; children?: React.ReactNode }) => (
	<div data-setting-item={id} className={`scroll-mt-4 first:rounded-t-xl last:rounded-b-xl transition-[background-color,box-shadow] duration-500 ${highlighted ? "bg-(--accent)/12 inset-shadow-[0_0_0_1.5px_var(--accent)]" : ""}`}>
		<div className={`flex ${stackOnMobile ? "flex-col @tab-sm/tab:flex-row @tab-sm/tab:items-center" : "items-center"} justify-between gap-3 @tab-sm/tab:gap-5 px-4 py-3.5`}>
			<div className="min-w-0 flex-1">
				<HolyText as="h2" className="text-[15px] font-semibold leading-snug text-(--text-primary)" text={title} />
				<HolyText as="p" className="mt-0.5 text-xs leading-relaxed text-(--text-secondary)" text={description} />
			</div>
			<div className={`${stackOnMobile ? "w-full @tab-sm/tab:w-auto" : ""} shrink-0 max-w-full min-w-0 self-start @tab-sm/tab:self-center`}>{control}</div>
		</div>
		{children}
	</div>
);

/** Compact segmented pill control with a smooth sliding accent thumb. */
const SegmentedControl = <T extends string>({ options, value, dark, onChange }: { options: ChoiceOption<T>[]; value: T; dark: boolean; onChange: (value: T) => void }) => (
	<SlidingPillGroup value={value} watchKey={options.length} role="radiogroup" className={`inline-flex flex-wrap gap-0.5 p-1 rounded-lg ${dark ? "bg-[#ffffff10]" : "bg-[#00000018]"}`} thumbClassName="rounded-md bg-(--accent)">
		{options.map(option => {
			const on = option.value === value;
			return (
				<button
					key={option.value}
					type="button"
					data-pill-value={option.value}
					role="radio"
					aria-checked={on}
					onClick={() => !on && onChange(option.value)}
					className={`relative z-10 flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold cursor-pointer duration-150 ${on ? "text-white" : "text-(--text-secondary) hover:text-(--text-primary)"}`}
				>
					<HolyText text={option.label} />
					{option.extra}
				</button>
			);
		})}
	</SlidingPillGroup>
);

/** Styled dropdown menu safe inside closed shadow roots (uses composedPath). */
const DropdownSelect = <T extends string>({ options, value, dark, onChange }: { options: ChoiceOption<T>[]; value: T; dark: boolean; onChange: (value: T) => void }) => {
	const dropdownRef = useRef<HTMLDivElement>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const [open, setOpen] = useState(false);

	useEffect(() => {
		if (!open) return;
		const onDown = (e: MouseEvent) => {
			if (dropdownRef.current && !e.composedPath().includes(dropdownRef.current)) setOpen(false);
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				setOpen(false);
				triggerRef.current?.focus();
			}
		};
		document.addEventListener("mousedown", onDown);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("mousedown", onDown);
			document.removeEventListener("keydown", onKey);
		};
	}, [open]);

	const selected = options.find(o => o.value === value) ?? options[0];
	if (!selected) return null;

	return (
		<div ref={dropdownRef} className="relative">
			<button
				ref={triggerRef}
				type="button"
				aria-haspopup="listbox"
				aria-expanded={open}
				onClick={() => setOpen(v => !v)}
				onKeyDown={e => {
					if (e.key === "ArrowDown" || e.key === "ArrowUp") {
						e.preventDefault();
						const idx = options.findIndex(o => o.value === value);
						const step = e.key === "ArrowDown" ? 1 : -1;
						const next = options[(idx + step + options.length) % options.length];
						if (next) onChange(next.value);
					}
				}}
				className={`flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs font-semibold cursor-pointer duration-150 ${
					dark ? "bg-[#ffffff10] hover:bg-[#ffffff1c] text-(--text-primary)" : "bg-[#00000012] hover:bg-[#0000001e] text-(--text-primary)"
				} ${open ? "inset-shadow-[0_0_0_1.5px_var(--accent)]" : dark ? "inset-shadow-[0_0_0_1.5px_#ffffff18]" : "inset-shadow-[0_0_0_1.5px_#00000018]"}`}
			>
				<HolyText text={selected.label} />
				{selected.extra}
				<ChevronDownIcon className={`size-3.5 shrink-0 stroke-current stroke-[1.5] text-(--text-tertiary) duration-150 ${open ? "rotate-180" : ""}`} />
			</button>
			{open && (
				<div role="listbox" className="absolute left-0 @tab-sm/tab:left-auto @tab-sm/tab:right-0 top-full mt-1.5 z-30 min-w-52 flex flex-col gap-0.5 p-1.5 rounded-xl bg-(--secondary) inset-shadow-(--inset-shadow-primary) shadow-xl">
					{options.map(option => {
						const on = option.value === value;
						return (
							<button
								key={option.value}
								type="button"
								role="option"
								aria-selected={on}
								onClick={() => {
									if (!on) onChange(option.value);
									setOpen(false);
									triggerRef.current?.focus();
								}}
								className={`flex items-center justify-between gap-3 w-full px-3 py-2 rounded-lg text-xs font-semibold text-left cursor-pointer duration-150 ${on ? "bg-(--accent)/15 text-(--text-primary)" : "text-(--text-secondary) hover:text-(--text-primary) hover:bg-[#8881]"}`}
							>
								<span className="flex items-center gap-1.5 min-w-0">
									<HolyText text={option.label} />
									{option.extra}
								</span>
								{on && <CheckIcon className="size-3.5 shrink-0 text-(--accent)" />}
							</button>
						);
					})}
				</div>
			)}
		</div>
	);
};

interface WireframeOption<T extends string> {
	value: T;
	label: string;
	about?: string;
	preview: React.ReactNode;
}

/** Visual wireframe choice cards for layout-oriented settings. */
const WireframeTileGroup = <T extends string>({ options, value, dark, columnsClass = "grid-cols-1 @tab-sm/tab:grid-cols-3", onChange }: { options: WireframeOption<T>[]; value: T; dark: boolean; columnsClass?: string; onChange: (value: T) => void }) => (
	<div role="radiogroup" className={`grid ${columnsClass} gap-2.5`}>
		{options.map(option => {
			const on = option.value === value;
			return (
				<button
					key={option.value}
					type="button"
					role="radio"
					aria-checked={on}
					onClick={() => !on && onChange(option.value)}
					className={`group flex flex-col gap-2 rounded-xl p-2.5 text-left cursor-pointer duration-150 ${
						on ? "bg-(--accent)/12 inset-shadow-[0_0_0_2px_var(--accent)]" : dark ? "bg-[#ffffff07] hover:bg-[#ffffff0e] inset-shadow-[0_0_0_1.5px_#ffffff14]" : "bg-[#00000008] hover:bg-[#00000010] inset-shadow-[0_0_0_1.5px_#00000014]"
					}`}
				>
					{option.preview}
					<div className="flex flex-col gap-0.5 px-0.5">
						<div className="flex items-center justify-between gap-2">
							<HolyText className={`text-xs font-semibold ${on ? "text-(--text-primary)" : "text-(--text-secondary) group-hover:text-(--text-primary)"}`} text={option.label} />
							{on && <CheckIcon className="size-3.5 shrink-0 text-(--accent)" />}
						</div>
						{option.about && <HolyText as="p" className="text-[11px] leading-snug text-(--text-tertiary)" text={option.about} />}
					</div>
				</button>
			);
		})}
	</div>
);

const SLEEP_PRESETS: { minutes: number; label: string }[] = [
	{ minutes: 15, label: "15m" },
	{ minutes: 30, label: "30m" },
	{ minutes: 60, label: "1h" },
	{ minutes: 120, label: "2h" },
];

/**
 * Sleeping tabs: a switch plus a smoothly expanding bar with quick preset chips and a custom minutes field.
 * Custom minutes save on blur or Enter rather than on every keystroke.
 */
const TabSleepRow = ({ minutes, dark, highlighted, onSave }: { minutes: number; dark: boolean; highlighted: boolean; onSave: (minutes: number) => void }) => {
	const on = minutes > 0;
	const [draft, setDraft] = useState(String(minutes || TAB_SLEEP_DEFAULT_MINUTES));
	useEffect(() => {
		if (minutes > 0) setDraft(String(minutes));
	}, [minutes]);
	const { ref: minutesRef, placeholder: minutesAttrs } = useHolyAttr({ "aria-label": "Minutes before a background tab sleeps" });
	const commit = () => {
		const next = Math.min(TAB_SLEEP_MAX_MINUTES, Math.max(1, Number.parseInt(draft, 10) || TAB_SLEEP_DEFAULT_MINUTES));
		setDraft(String(next));
		if (next !== minutes) onSave(next);
	};
	return (
		<SettingRow
			id="sleeping-tabs"
			highlighted={highlighted}
			title="Sleeping Tabs"
			description="Unload inactive background website tabs to save memory. Opening one reloads its page; tabs playing sound stay awake."
			control={<ToggleSwitch checked={on} dark={dark} label="Sleeping Tabs" onChange={next => onSave(next ? Math.max(1, Number.parseInt(draft, 10) || TAB_SLEEP_DEFAULT_MINUTES) : 0)} />}
		>
			<div className={`grid transition-[grid-template-rows] duration-200 ease-out ${on ? "grid-rows-[1fr]" : "grid-rows-[0fr]"}`}>
				<div className="min-h-0 overflow-hidden">
					<div className={`flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 border-t ${dark ? "border-[#ffffff10] bg-[#00000018]" : "border-[#00000012] bg-[#00000006]"}`}>
						<HolyText className="text-xs font-medium text-(--text-secondary)" text="Sleep background tabs after" />
						<div className="flex flex-wrap items-center gap-1.5">
							{SLEEP_PRESETS.map(preset => {
								const active = minutes === preset.minutes;
								return (
									<button
										key={preset.minutes}
										type="button"
										onClick={() => onSave(preset.minutes)}
										className={`px-2.5 py-1 rounded-lg text-xs font-semibold cursor-pointer duration-150 ${
											active ? "bg-(--accent) text-white" : dark ? "bg-[#ffffff0e] text-(--text-secondary) hover:text-(--text-primary) hover:bg-[#ffffff18]" : "bg-[#00000010] text-(--text-secondary) hover:text-(--text-primary) hover:bg-[#0000001a]"
										}`}
									>
										<HolyText text={preset.label} />
									</button>
								);
							})}
							<div className="flex items-center gap-1.5 pl-1">
								<input
									ref={minutesRef}
									{...minutesAttrs}
									type="number"
									min={1}
									max={TAB_SLEEP_MAX_MINUTES}
									value={draft}
									onChange={e => setDraft(e.target.value)}
									onBlur={commit}
									onKeyDown={e => e.key === "Enter" && commit()}
									className={`w-16 rounded-lg px-2 py-1 text-xs font-semibold text-(--text-primary) outline-none focus:inset-shadow-[0_0_0_1.5px_var(--accent)] ${dark ? "bg-[#ffffff10] inset-shadow-[0_0_0_1.5px_#ffffff18]" : "bg-[#00000010] inset-shadow-[0_0_0_1.5px_#00000018]"}`}
								/>
								<HolyText className="text-xs text-(--text-tertiary)" text="min" />
							</div>
						</div>
					</div>
				</div>
			</div>
		</SettingRow>
	);
};

const CollapsedNavButton = ({ label, active, onClick, children }: { label: string; active: boolean; onClick: () => void; children: React.ReactNode }) => {
	const { ref, placeholder } = useHolyAttr({ title: label, "aria-label": label });
	return (
		<button
			ref={ref}
			{...placeholder}
			type="button"
			aria-current={active ? "page" : undefined}
			onClick={onClick}
			className={`flex shrink-0 items-center justify-center size-10 rounded-lg cursor-pointer duration-150 ${active ? "bg-(--accent)/15 text-(--accent)" : "text-(--text-secondary) hover:text-(--text-primary) hover:bg-[#8881]"}`}
		>
			{children}
		</button>
	);
};

function UnblockedLinksCard({ dark, highlighted }: { dark: boolean; highlighted: boolean }) {
	const vendors = useHoltGuardStore(state => state.vendors);
	const guardStatus = useHoltGuardStore(state => state.status);
	const [loading, setLoading] = useState(false);
	const [result, setResult] = useState<HoltUnblockedResponse | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
	const { ref: copyBtnRef, placeholder: copyBtnAttrs } = useHolyAttr({ "aria-label": "Copy link" });

	const handleFind = async () => {
		setLoading(true);
		setError(null);
		try {
			const res = await findUnblockedLinks({ maxResults: 10 });
			if (!res) {
				setError("Could not reach the link checker right now.");
				return;
			}
			setResult(res);
		} catch {
			setError("Could not reach the link checker right now.");
		} finally {
			setLoading(false);
		}
	};

	const handleCopy = async (url: string) => {
		try {
			await navigator.clipboard.writeText(url);
			setCopiedUrl(url);
			window.setTimeout(() => setCopiedUrl(prev => (prev === url ? null : prev)), 1500);
		} catch {
			// Clipboard API may be unavailable in restricted contexts.
		}
	};

	const unblockedList = (result?.unblocked ?? []).map(item => (typeof item === "string" ? item : item.url)).filter(Boolean);
	const vendorLabel = vendors.length > 0 ? vendors.join(", ") : guardStatus === "checking" ? "Checking..." : "None detected";

	return (
		<div data-settings-section="unblocked-links" data-setting-item="unblocked-links" className={`max-w-4xl rounded-xl scroll-mt-4 transition-[background-color,box-shadow] duration-500 ${highlighted ? "bg-(--accent)/12 inset-shadow-[0_0_0_1.5px_var(--accent)]" : ""}`}>
			<SettingsCard dark={dark} className="p-4 flex flex-col gap-3">
				<div className="flex flex-wrap items-start justify-between gap-3">
					<div>
						<HolyText as="h2" className="text-[15px] font-semibold text-(--text-primary)" text="Unblocked Links" />
						<HolyRich as="p" className="mt-0.5 text-xs text-(--text-secondary)">
							Detected filter: <HolyDynamic>{vendorLabel}</HolyDynamic>
						</HolyRich>
					</div>
					<button type="button" disabled={loading} onClick={() => void handleFind()} className="px-3.5 py-2 rounded-lg text-xs font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer disabled:opacity-60 disabled:cursor-wait duration-150">
						<HolyText text={loading ? "Checking..." : "Find unblocked links"} />
					</button>
				</div>
				{error && <HolyText as="p" className="text-xs text-red-400" text={error} />}
				{result && unblockedList.length === 0 && !error && <HolyText as="p" className="text-xs text-(--text-secondary)" text={result.totalCandidates === 0 ? "No candidate links are in the pool right now." : "No unblocked links were found for your detected filter."} />}
				{unblockedList.length > 0 && (
					<div className="flex flex-col gap-2">
						{result?.bestUrl && (
							<div className={`flex flex-wrap items-center justify-between gap-2 rounded-lg p-2.5 ${dark ? "bg-(--accent)/12 inset-shadow-[0_0_0_1px_var(--accent)]" : "bg-(--accent)/10 inset-shadow-[0_0_0_1px_var(--accent)]"}`}>
								<div className="min-w-0 flex-1">
									<HolyText as="div" className="text-[11px] font-semibold text-(--accent)" text="Best match" />
									<div className="truncate text-xs font-medium text-(--text-primary)">{result.bestUrl}</div>
								</div>
								<div className="flex items-center gap-1.5">
									<button
										ref={copyBtnRef}
										{...copyBtnAttrs}
										type="button"
										onClick={() => void handleCopy(result.bestUrl!)}
										className={`px-2.5 py-1 rounded-md text-xs font-semibold cursor-pointer duration-150 ${dark ? "bg-[#ffffff14] hover:bg-[#ffffff22] text-(--text-primary)" : "bg-[#00000010] hover:bg-[#0000001a] text-(--text-primary)"}`}
									>
										<HolyText text={copiedUrl === result.bestUrl ? "Copied" : "Copy"} />
									</button>
									<a href={result.bestUrl} target="_blank" rel="noopener noreferrer" className="px-2.5 py-1 rounded-md text-xs font-semibold bg-(--accent) text-white hover:brightness-110 duration-150">
										<HolyText text="Open" />
									</a>
								</div>
							</div>
						)}
						<div className="flex flex-col gap-1.5">
							{unblockedList
								.filter(url => url !== result?.bestUrl)
								.map(url => (
									<div key={url} className={`flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 ${dark ? "bg-[#ffffff08]" : "bg-[#00000008]"}`}>
										<span className="min-w-0 truncate text-xs text-(--text-primary)">{url}</span>
										<div className="flex shrink-0 items-center gap-1.5">
											<button
												type="button"
												onClick={() => void handleCopy(url)}
												className={`px-2 py-0.5 rounded text-[11px] font-medium cursor-pointer duration-150 ${dark ? "bg-[#ffffff12] hover:bg-[#ffffff20] text-(--text-secondary)" : "bg-[#00000010] hover:bg-[#0000001a] text-(--text-secondary)"}`}
											>
												<HolyText text={copiedUrl === url ? "Copied" : "Copy"} />
											</button>
											<a href={url} target="_blank" rel="noopener noreferrer" className="px-2 py-0.5 rounded text-[11px] font-medium text-(--accent) hover:underline">
												<HolyText text="Open" />
											</a>
										</div>
									</div>
								))}
						</div>
					</div>
				)}
			</SettingsCard>
		</div>
	);
}

const Settings = ({ className }: SettingsProps) => {
	const setSettings = useSettingsStore(state => state.setSettings);
	const settings = useSettingsStore(state => state.settings);
	const [page, setpage] = useState<SettingsPageKey>("general");
	const [activeSection, setActiveSection] = useState<string>("general");
	const [menuFilter, setMenuFilter] = useState<string>("");
	const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
		try {
			return typeof window !== "undefined" && localStorage.getItem("fracital:settings-sidebar-collapsed") === "1";
		} catch {
			return false;
		}
	});
	useEffect(() => {
		try {
			localStorage.setItem("fracital:settings-sidebar-collapsed", sidebarCollapsed ? "1" : "0");
		} catch {}
	}, [sidebarCollapsed]);
	const [highlightedItem, setHighlightedItem] = useState<string | null>(null);
	const scrollRef = useRef<HTMLDivElement>(null);
	const searchInputElRef = useRef<HTMLInputElement | null>(null);
	const pendingJumpRef = useRef<{ selector: string; align: "top" | "center" } | null>(null);
	const highlightTimerRef = useRef<number | null>(null);
	const followUpScrollTimerRef = useRef<number | null>(null);
	const { ref: filterInputRef, placeholder: filterInputAttrs } = useHolyAttr({ placeholder: "Search settings…", "aria-label": "Search settings" });
	const { ref: clearFilterRef, placeholder: clearFilterAttrs } = useHolyAttr({ title: "Clear search", "aria-label": "Clear search" });
	const { ref: sidebarToggleRef, placeholder: sidebarToggleAttrs } = useHolyAttr({
		title: sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar",
		"aria-label": sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar",
	});
	const { ref: collapsedSearchRef, placeholder: collapsedSearchAttrs } = useHolyAttr({ title: "Search settings", "aria-label": "Search settings" });
	const versions = useEngineVersions();
	const availableEngines: ProxyEngine[] = ["st", "sj", "sj3", "uv"];
	// The engine in use, kept in step with the top bar's selector.
	const [engine, setEngine] = useState<ProxyEngine>("st");
	useEffect(() => {
		void getProxy().then(setEngine);
		const onChange = (e: Event) => {
			const next = (e as CustomEvent<{ proxy: unknown }>).detail.proxy;
			if (isProxyEngine(next)) setEngine(next);
		};
		window.addEventListener("proxy-change", onChange);
		return () => window.removeEventListener("proxy-change", onChange);
	}, []);
	const [themes, setThemes] = useState<ThemeRecord[]>([]);
	const pendingUpdates = useUpdaterStore(s => s.pending);
	const applyingUpdates = useUpdaterStore(s => s.applying);
	const updateProgress = useUpdaterStore(s => s.progressText);
	const [checkingUpdates, setCheckingUpdates] = useState(false);
	const [creatorDraft, setCreatorDraft] = useState<ThemeCreatorDraft | null>(null);
	const [themeImportError, setThemeImportError] = useState<string | null>(null);
	const [themeNotice, setThemeNotice] = useState<string | null>(null);
	const [sharingThemeId, setSharingThemeId] = useState<string | null>(null);
	const [myStoreThemes, setMyStoreThemes] = useState<Map<string, StoreItem>>(() => new Map());
	const importInputRef = useRef<HTMLInputElement>(null);
	const compactTabs = settings["compact-tabs"] === true;
	const tabView = settings[TAB_VIEW_SETTING] === true;
	const closeGroupTabs = settings[CLOSE_GROUP_TABS_SETTING] === true;
	const groupsOnTop = settings[GROUPS_ON_TOP_SETTING] === true;
	const splitTileStyleValue: SplitTileStyle = splitTileStyle(settings);
	const splitTabDisplayValue: SplitTabDisplay = splitTabDisplay(settings);
	/** Saves only the changed keys to settings.json and the store without clobbering concurrent writes. */
	const save = async (changes: Record<string, unknown>) => {
		for (const [key, value] of Object.entries(changes)) setSettings(key, value);
		await patchSettingsFile(changes);
	};

	const refreshThemes = useCallback(async () => {
		if (window.appReady) await window.appReady.catch(() => undefined);
		const list = await listThemes();
		setThemes(list);
	}, []);

	useEffect(() => {
		void refreshThemes();
		const onThemesUpd = () => void refreshThemes();
		window.addEventListener("themes-upd", onThemesUpd);
		return () => window.removeEventListener("themes-upd", onThemesUpd);
	}, [refreshThemes]);

	const hasCustomTheme = themes.some(t => !t.bundled);
	const refreshMyStoreThemes = useCallback(async () => {
		const res = await listStoreItems({ kind: "theme", mine: true, limit: 48 }).catch(() => null);
		if (!res || !res.available) return null;
		const map = new Map<string, StoreItem>();
		for (const item of res.items) {
			if (item.mine) map.set(item.id, item);
		}
		setMyStoreThemes(map);
		return map;
	}, []);

	useEffect(() => {
		if (!hasCustomTheme) return;
		void refreshMyStoreThemes();
		const onSync = () => void refreshMyStoreThemes();
		window.addEventListener("account-upd", onSync);
		window.addEventListener("themes-upd", onSync);
		window.addEventListener("store-themes-upd", onSync);
		return () => {
			window.removeEventListener("account-upd", onSync);
			window.removeEventListener("themes-upd", onSync);
			window.removeEventListener("store-themes-upd", onSync);
		};
	}, [hasCustomTheme, refreshMyStoreThemes]);

	const resolveOwnedStoreTheme = useCallback(
		async (theme: ThemeRecord): Promise<StoreItem | undefined> => {
			let ownedStore = findOwnedStoreTheme(theme, myStoreThemes.values());
			if (!ownedStore && theme.storeId && theme.storeSlug) {
				const fetched = await getStoreItem(theme.storeSlug).catch(() => null);
				if (fetched?.mine && fetched.id === theme.storeId) {
					ownedStore = fetched;
					setMyStoreThemes(prev => {
						const next = new Map(prev);
						next.set(fetched.id, fetched);
						return next;
					});
				}
			}
			if (!ownedStore && myStoreThemes.size === 0) {
				const fresh = await refreshMyStoreThemes();
				if (fresh) ownedStore = findOwnedStoreTheme(theme, fresh.values());
			}
			return ownedStore;
		},
		[myStoreThemes, refreshMyStoreThemes],
	);

	const activeThemeId = typeof settings.theme === "string" ? settings.theme.toLowerCase() : "default";
	const openNewThemeCreator = useCallback(() => {
		const active = themes.find(t => t.id.toLowerCase() === activeThemeId);
		setThemeImportError(null);
		setCreatorDraft({
			name: "",
			description: "",
			author: "You",
			palette: { ...(active?.palette ?? DEFAULT_DARK_PALETTE) },
		});
	}, [themes, activeThemeId]);

	const handleSelectTheme = useCallback((theme: ThemeRecord) => {
		void loadTheme(theme.id);
	}, []);

	const handleEditTheme = useCallback(
		async (theme: ThemeRecord) => {
			setThemeImportError(null);
			const ownedStore = await resolveOwnedStoreTheme(theme);
			setCreatorDraft({
				editId: theme.id,
				storeId: ownedStore?.id ?? theme.storeId,
				storeSlug: ownedStore?.slug ?? theme.storeSlug,
				version: ownedStore?.version ?? theme.version,
				...(ownedStore
					? {
							storeEdit: {
								id: ownedStore.id,
								slug: ownedStore.slug,
								version: ownedStore.version,
								tags: ownedStore.tags,
							},
						}
					: {}),
				name: theme.name,
				description: theme.description,
				author: theme.author,
				palette: { ...theme.palette },
				extraCss: theme.extraCss,
			});
		},
		[resolveOwnedStoreTheme],
	);

	const handleRemixTheme = useCallback((theme: ThemeRecord) => {
		setThemeImportError(null);
		setCreatorDraft({
			name: `${theme.name} Remix`,
			description: theme.description,
			author: "You",
			palette: { ...theme.palette },
			extraCss: theme.extraCss,
		});
	}, []);

	const handleDeleteTheme = useCallback(
		async (theme: ThemeRecord) => {
			const result = await deleteTheme(theme.id);
			if (!result.deleted) {
				setThemeNotice(null);
				setThemeImportError(result.reason ?? "You need at least one theme installed.");
				return;
			}
			setThemeImportError(null);
			await refreshThemes();
		},
		[refreshThemes],
	);

	const handleShareTheme = useCallback(
		async (theme: ThemeRecord) => {
			setThemeImportError(null);
			setThemeNotice(null);
			const me = await getMe().catch(() => null);
			if (!me) {
				useTabsStore.getState().newTab({ id: createId(), url: "about:account", displayUrl: "about:account", title: "Account", icon: null, current: true });
				return;
			}
			setSharingThemeId(theme.id);
			try {
				const ownedStore = await resolveOwnedStoreTheme(theme);
				if (ownedStore) {
					const nextVersion = nextPatchVersion(ownedStore.version);
					const updated = await updateStoreTheme(ownedStore.id, {
						name: theme.name,
						description: theme.description,
						version: nextVersion,
						tags: ownedStore.tags,
						palette: theme.palette,
						extraCss: theme.extraCss ?? "",
					});
					await saveCustomTheme({
						id: theme.id,
						name: theme.name,
						description: theme.description,
						author: theme.author,
						version: nextVersion,
						palette: theme.palette,
						extraCss: theme.extraCss,
						storeId: ownedStore.id,
						storeSlug: updated?.slug ?? ownedStore.slug,
					}).catch(() => undefined);
					if (updated) {
						setMyStoreThemes(prev => {
							const next = new Map(prev);
							next.set(updated.id, updated);
							return next;
						});
					}
					window.dispatchEvent(new CustomEvent("themes-upd"));
					window.dispatchEvent(new CustomEvent("store-themes-upd"));
					await refreshThemes();
					setThemeNotice(`Updated "${theme.name}" (v${nextVersion}) on the Web Store!`);
					window.setTimeout(() => setThemeNotice(null), 4000);
					return;
				}
				const published = await publishStoreTheme({
					name: theme.name,
					description: theme.description,
					version: theme.version || "1.0.0",
					palette: theme.palette,
					extraCss: theme.extraCss,
				});
				await saveCustomTheme({
					id: theme.id,
					name: theme.name,
					description: theme.description,
					author: theme.author,
					version: theme.version || "1.0.0",
					palette: theme.palette,
					extraCss: theme.extraCss,
					storeId: published.id,
					storeSlug: published.slug,
				}).catch(() => undefined);
				setMyStoreThemes(prev => {
					const next = new Map(prev);
					next.set(published.id, published);
					return next;
				});
				window.dispatchEvent(new CustomEvent("themes-upd"));
				window.dispatchEvent(new CustomEvent("store-themes-upd"));
				await refreshThemes();
				setThemeNotice(`Published "${theme.name}" to the Web Store!`);
				window.setTimeout(() => setThemeNotice(null), 4000);
			} catch (err) {
				setThemeImportError(err instanceof Error ? err.message : "Could not publish theme.");
			} finally {
				setSharingThemeId(null);
			}
		},
		[refreshThemes, resolveOwnedStoreTheme],
	);

	const handleImportThemeFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
		const file = e.target.files?.[0];
		e.target.value = "";
		if (!file) return;
		setThemeImportError(null);
		try {
			const text = await file.text();
			const fallbackName = file.name.replace(/\.(theme\.json|json|css)$/i, "") || "Imported Theme";
			const parsed = parseImportedTheme(text, fallbackName);
			setCreatorDraft({
				name: parsed.name,
				description: parsed.description,
				author: parsed.author,
				palette: parsed.palette,
				extraCss: parsed.extraCss,
			});
		} catch (err) {
			setThemeImportError(err instanceof Error ? err.message : "Could not read theme file.");
		}
	};

	useEffect(() => {
		const getSettings = async () => {
			if (window.appReady) await window.appReady.catch(() => undefined);
			try {
				if (!window.fr?.fs) throw new Error("Filer API is not initialized");
				const parsedSettings = await readSettingsFile();
				if (!parsedSettings) throw new Error("Could not read settings.json");
				Object.entries(parsedSettings).forEach(([key, value]) => {
					// Phones open in Big Screen whatever was saved (App.tsx); keep this session's tab layout.
					if (key === TAB_VIEW_SETTING && isPhoneScreen()) return;
					setSettings(key, value);
				});
			} catch (error) {
				console.error("Error reading settings.json:", error);
				const existing = useSettingsStore.getState().settings;
				// Never wipe an already-loaded or boot-cached theme back to "default" on a transient read error.
				if (typeof existing.theme !== "string" || !existing.theme) setSettings("theme", "default");
				if (!existing.proxy) setSettings("proxy", "st");
				if (!existing.quicklinks) setSettings("quicklinks", quickLinks);
				if (existing["compact-tabs"] === undefined) setSettings("compact-tabs", false);
			}
		};
		getSettings();
	}, []);

	const dark = settings.brightness !== "light";
	const wireframeFrame = `rounded-lg border p-1.5 overflow-hidden ${dark ? "bg-(--primary) border-[#ffffff16]" : "bg-(--primary) border-[#00000018]"}`;
	const wireframeSurface = `rounded border ${dark ? "bg-(--tertiary) border-[#ffffff14]" : "bg-(--secondary) border-[#00000014]"}`;
	const wireframeMuted = dark ? "bg-[#ffffff22]" : "bg-[#00000022]";

	const motionValue = isMotionSetting(settings[MOTION_SETTING]) ? settings[MOTION_SETTING] : "system";
	const motionOptions: ChoiceOption<"system" | "on" | "off">[] = [
		{ value: "system", label: "System", about: "Follows your device's reduced-motion setting." },
		{ value: "on", label: "On", about: "Always turns off sliding, fading, and other animations." },
		{ value: "off", label: "Off", about: "Always shows full UI animations." },
	];
	const motionAbout = motionOptions.find(o => o.value === motionValue)?.about ?? motionOptions[0].about;

	const panelClickValue: "anywhere" | "except-tabs" | "off" = ["anywhere", "except-tabs", "off"].includes(settings["panel-click-open"]) ? settings["panel-click-open"] : "except-tabs";
	const panelClickOptions: ChoiceOption<"anywhere" | "except-tabs" | "off">[] = [
		{ value: "anywhere", label: "Anywhere", about: "Any click inside the collapsed side panel opens it." },
		{ value: "except-tabs", label: "Except tabs", about: "Switching tabs keeps the panel collapsed; any other click opens it." },
		{ value: "off", label: "Off", about: "Only the open/close button opens the side panel." },
	];
	const panelClickAbout = panelClickOptions.find(o => o.value === panelClickValue)?.about ?? panelClickOptions[1].about;

	const currentSearchId = currentSearchEngine(settings).id;
	const searchOptions: ChoiceOption<(typeof SEARCH_ENGINES)[number]["id"]>[] = SEARCH_ENGINES.map(choice => ({
		value: choice.id,
		label: choice.name,
		about: SEARCH_ABOUT[choice.id],
	}));
	const currentSearchAbout = SEARCH_ABOUT[currentSearchId] ?? "Where the address bar sends anything that isn't a web address.";

	const tabsListValue: "panel" | "bigscreen" = tabView ? "bigscreen" : "panel";
	const tabsPosValue: TabsPosition = tabsPosition(settings);
	const qpPosValue = quickPlayerPosition(settings);
	const visualizersEnabled = settings["disable-visualizers"] !== true;
	const homeSnowValue = homeSnowMode(settings);
	const homeSnowParticles = homeSnowAmount(settings);
	const { ref: snowSliderRef, placeholder: snowSliderAttrs } = useHolyAttr({ "aria-label": "Snow particle limit" });
	const homeSnowOptions: ChoiceOption<HomeSnowMode>[] = [
		{ value: "auto", label: "Auto", about: "Shows falling snow during December or when a Christmas theme is active." },
		{ value: "on", label: "On", about: "Always shows falling snow particles on the Home page." },
		{ value: "off", label: "Off", about: "Hides snow particles on the Home page." },
	];
	const homeSnowAbout = homeSnowOptions.find(o => o.value === homeSnowValue)?.about ?? homeSnowOptions[0].about;

	const spotlightBlock = (id: string) => `scroll-mt-4 transition-[background-color,box-shadow] duration-500 ${highlightedItem === id ? "bg-(--accent)/12 inset-shadow-[0_0_0_1.5px_var(--accent)]" : ""}`;

	const pages = {
		general: (
			<div className="flex flex-col gap-6">
				<SettingsSection id="general" title="Behavior" titleClassName="text-3xl font-bold" bodyClassName="gap-3">
					<SettingsCard dark={dark}>
						<SettingRow
							id="panel-click-open"
							highlighted={highlightedItem === "panel-click-open"}
							title="Open Panels on Click"
							description={panelClickAbout}
							stackOnMobile
							control={<SegmentedControl options={panelClickOptions} value={panelClickValue} dark={dark} onChange={choice => void save({ "panel-click-open": choice })} />}
						/>
						<SettingRow id="reduce-motion" highlighted={highlightedItem === "reduce-motion"} title="Reduce Motion" description={motionAbout} stackOnMobile control={<SegmentedControl options={motionOptions} value={motionValue} dark={dark} onChange={choice => void save({ [MOTION_SETTING]: choice })} />} />
						<SettingRow
							id="close-group-tabs"
							highlighted={highlightedItem === "close-group-tabs"}
							title="Close Tabs With Group"
							description="Closing a group also closes the tabs in it. Off, they stay open outside any group."
							control={<ToggleSwitch checked={closeGroupTabs} dark={dark} label="Close Tabs With Group" onChange={next => void save({ [CLOSE_GROUP_TABS_SETTING]: next })} />}
						/>
						<SettingRow
							id="groups-on-top"
							highlighted={highlightedItem === "groups-on-top"}
							title="Keep Groups on Top"
							description="Pin tab groups above ungrouped tabs in the tab bar instead of mixing them in order."
							control={<ToggleSwitch checked={groupsOnTop} dark={dark} label="Keep Groups on Top" onChange={next => void save({ [GROUPS_ON_TOP_SETTING]: next })} />}
						/>
						<TabSleepRow minutes={tabSleepMinutes(settings)} dark={dark} highlighted={highlightedItem === "sleeping-tabs"} onSave={minutes => void save({ [TAB_SLEEP_SETTING]: minutes })} />
						<SettingRow
							id="persistent-tabs"
							highlighted={highlightedItem === "persistent-tabs"}
							title="Persistent Tabs"
							description="Restore your open tabs, split views, and music queue across page refreshes."
							control={
								<ToggleSwitch
									checked={settings["persistent-tabs"] === true}
									dark={dark}
									label="Persistent Tabs"
									onChange={next => {
										void save({ "persistent-tabs": next });
										window.localStorage.setItem("fracital:persist-tabs", String(next));
										if (next) {
											flushPersistedTabs();
										} else {
											window.localStorage.removeItem("fracital:saved-tabs");
											window.localStorage.removeItem("fracital:saved-music");
										}
									}}
								/>
							}
						/>
						<SettingRow
							id="local-updates"
							highlighted={highlightedItem === "local-updates"}
							title="Local File Updates"
							description={
								applyingUpdates
									? updateProgress || "Applying local file updates..."
									: pendingUpdates.length > 0
										? `${pendingUpdates.length} ${pendingUpdates.length === 1 ? "update" : "updates"} ready: ${pendingUpdates.map(u => u.title).join(", ")}.`
										: "Base themes, bundled games, and local files are up to date."
							}
							stackOnMobile
							control={
								<div className="flex items-center gap-2">
									{pendingUpdates.length > 0 ? (
										<button type="button" disabled={applyingUpdates} onClick={() => void applyPendingUpdates()} className="px-3.5 py-2 rounded-lg text-xs font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer disabled:opacity-60 disabled:cursor-wait duration-150">
											<HolyText text={applyingUpdates ? "Updating..." : "Update Now"} />
										</button>
									) : (
										<button
											type="button"
											disabled={checkingUpdates || applyingUpdates}
											onClick={() => {
												setCheckingUpdates(true);
												void checkForFsUpdates(true).finally(() => setCheckingUpdates(false));
											}}
											className={`px-3 py-2 rounded-lg text-xs font-semibold cursor-pointer duration-150 disabled:opacity-50 ${dark ? "bg-[#ffffff10] hover:bg-[#ffffff1a] text-(--text-primary)" : "bg-[#00000010] hover:bg-[#0000001a] text-(--text-primary)"}`}
										>
											<HolyText text={checkingUpdates ? "Checking..." : "Check for Updates"} />
										</button>
									)}
								</div>
							}
						/>
					</SettingsCard>
				</SettingsSection>
				<SettingsSection id="quick-links" title="Quick Links" bodyClassName="gap-3">
					<div data-setting-item="quick-links" className={`w-full min-w-0 max-w-4xl rounded-xl ${spotlightBlock("quick-links")}`}>
						<SettingsCard dark={dark} className="p-4 flex flex-col gap-3 divide-y-0">
							<HolyText as="p" className="text-xs leading-relaxed text-(--text-secondary)" text="Shown on the new tab page. Use a link's ⋯ menu (or right-click it) to edit, move or remove it." />
							<QuickLinksGrid />
						</SettingsCard>
					</div>
				</SettingsSection>
			</div>
		),
		network: (
			<div className="flex flex-col gap-6">
				<SettingsSection id="network" title="Network" titleClassName="text-3xl font-bold" bodyClassName="gap-4">
					<div data-settings-section="proxy-engine" data-setting-item="proxy-engine" className={`max-w-4xl rounded-xl ${spotlightBlock("proxy-engine")}`}>
						<SettingsCard dark={dark} className="p-4 flex flex-col gap-3">
							<div>
								<HolyText as="h2" className="text-[15px] font-semibold text-(--text-primary)" text="Proxy Engine" />
								<HolyText as="p" className="mt-0.5 text-xs text-(--text-secondary)" text="The engine that loads websites in your tabs. Synced with the top bar." />
							</div>
							<div role="radiogroup" className="grid grid-cols-1 @tab-sm/tab:grid-cols-2 gap-2.5">
								{availableEngines.map(choice => {
									const on = engine === choice;
									return (
										<button
											key={choice}
											type="button"
											role="radio"
											aria-checked={on}
											onClick={() => !on && window.dispatchEvent(new CustomEvent("proxy-change", { detail: { proxy: choice } }))}
											className={`group flex min-w-0 overflow-hidden flex-col gap-1.5 rounded-xl p-3 text-left cursor-pointer duration-150 ${
												on ? "bg-(--accent)/12 inset-shadow-[0_0_0_2px_var(--accent)]" : dark ? "bg-[#ffffff07] hover:bg-[#ffffff0e] inset-shadow-[0_0_0_1.5px_#ffffff14]" : "bg-[#00000008] hover:bg-[#00000010] inset-shadow-[0_0_0_1.5px_#00000014]"
											}`}
										>
											<div className="flex w-full min-w-0 items-center justify-between gap-2">
												<span className="flex shrink-0 items-center gap-1.5">
													<HolyText className={`text-sm font-semibold ${on ? "text-(--text-primary)" : "text-(--text-secondary) group-hover:text-(--text-primary)"}`} text={ENGINE_NAMES[choice]} />
													{on && <CheckIcon className="size-3.5 shrink-0 text-(--accent)" />}
												</span>
												{versions[choice] && (
													/* Engine version badge: a data value. */
													<span title={versions[choice]} className={`min-w-0 truncate rounded-full px-2 py-0.5 text-[11px] font-medium leading-none ${on ? "bg-(--accent)/20 text-(--accent)" : dark ? "bg-[#ffffff10] text-(--text-tertiary)" : "bg-[#00000012] text-(--text-tertiary)"}`}>
														{versions[choice]}
													</span>
												)}
											</div>
											<HolyText as="p" className="text-xs leading-snug text-(--text-secondary)" text={ENGINE_ABOUT[choice]} />
										</button>
									);
								})}
							</div>
						</SettingsCard>
					</div>
					<div data-settings-section="search-engine" className="scroll-mt-4">
						<SettingsCard dark={dark}>
							<SettingRow
								id="search-engine"
								highlighted={highlightedItem === "search-engine"}
								title="Search Engine"
								description={currentSearchAbout}
								stackOnMobile
								control={<DropdownSelect options={searchOptions} value={currentSearchId} dark={dark} onChange={choice => void save({ [SEARCH_ENGINE_SETTING]: choice })} />}
							/>
						</SettingsCard>
					</div>
					<UnblockedLinksCard dark={dark} highlighted={highlightedItem === "unblocked-links"} />
				</SettingsSection>
			</div>
		),
		app: (
			<div className="flex flex-col gap-6">
				<SettingsSection id="tabs-appearance" title="Tabs Appearance" titleClassName="text-3xl font-bold" bodyClassName="gap-3">
					<SettingsCard dark={dark}>
						<div data-setting-item="tabs-list" className={`first:rounded-t-xl flex flex-col ${spotlightBlock("tabs-list")}`}>
							<div className="p-4 flex flex-col gap-3">
								<div>
									<HolyText as="h2" className="text-[15px] font-semibold text-(--text-primary)" text="Tabs List" />
									<HolyText as="p" className="mt-0.5 text-xs text-(--text-secondary)" text="Choose how your open tabs appear while browsing." />
								</div>
								<WireframeTileGroup
									dark={dark}
									value={tabsListValue}
									columnsClass="grid-cols-1 @tab-sm/tab:grid-cols-2"
									onChange={choice => void save({ [TAB_VIEW_SETTING]: choice === "bigscreen" })}
									options={[
										{
											value: "panel",
											label: "Floating Panel",
											about: "A floating side panel next to the page showing your open tabs.",
											preview: (
												<div aria-hidden="true" className={`h-20 flex gap-1.5 ${wireframeFrame}`}>
													<div className={`flex-1 p-1.5 flex flex-col gap-1 ${wireframeSurface}`}>
														<div className={`h-1.5 w-1/2 rounded ${wireframeMuted}`} />
														<div className={`h-1.5 w-3/4 rounded opacity-60 ${wireframeMuted}`} />
													</div>
													<div className={`w-16 p-1.5 flex flex-col gap-1 shrink-0 shadow-sm ${wireframeSurface}`}>
														<div className="h-3 rounded-md bg-(--accent)/25 border border-(--accent)/70 px-1 flex items-center gap-1">
															<span className="size-1.5 rounded-full bg-(--accent) shrink-0" />
															<span className="h-1 flex-1 rounded bg-(--accent)/80" />
														</div>
														<div className={`h-2.5 rounded-md px-1 flex items-center gap-1 ${dark ? "bg-[#ffffff0c]" : "bg-[#0000000c]"}`}>
															<span className={`size-1.5 rounded-full shrink-0 ${wireframeMuted}`} />
															<span className={`h-1 flex-1 rounded opacity-70 ${wireframeMuted}`} />
														</div>
														<div className={`h-2.5 rounded-md px-1 flex items-center gap-1 ${dark ? "bg-[#ffffff0c]" : "bg-[#0000000c]"}`}>
															<span className={`size-1.5 rounded-full shrink-0 ${wireframeMuted}`} />
															<span className={`h-1 w-2/3 rounded opacity-50 ${wireframeMuted}`} />
														</div>
													</div>
												</div>
											),
										},
										{
											value: "bigscreen",
											label: "Big Screen",
											about: "Full-view tab cards with live previews, opened from the top bar.",
											preview: (
												<div aria-hidden="true" className={`h-20 grid grid-cols-2 gap-1.5 ${wireframeFrame}`}>
													<div className={`p-1 flex flex-col gap-1 rounded border border-(--accent) ${dark ? "bg-(--tertiary)" : "bg-(--secondary)"}`}>
														<div className="h-1.5 w-2/3 rounded bg-(--accent)" />
														<div className={`flex-1 rounded opacity-50 ${wireframeMuted}`} />
													</div>
													<div className={`p-1 flex flex-col gap-1 ${wireframeSurface}`}>
														<div className={`h-1.5 w-1/2 rounded ${wireframeMuted}`} />
														<div className={`flex-1 rounded opacity-40 ${wireframeMuted}`} />
													</div>
													<div className={`p-1 flex flex-col gap-1 ${wireframeSurface}`}>
														<div className={`h-1.5 w-3/4 rounded ${wireframeMuted}`} />
														<div className={`flex-1 rounded opacity-40 ${wireframeMuted}`} />
													</div>
													<div className={`p-1 flex flex-col gap-1 ${wireframeSurface}`}>
														<div className={`h-1.5 w-1/2 rounded ${wireframeMuted}`} />
														<div className={`flex-1 rounded opacity-40 ${wireframeMuted}`} />
													</div>
												</div>
											),
										},
									]}
								/>
							</div>
							<div className={`grid transition-[grid-template-rows] duration-200 ease-out ${!tabView ? "grid-rows-[1fr]" : "grid-rows-[0fr]"}`}>
								<div className="min-h-0 overflow-hidden">
									<div data-setting-item="compact-tabs" className={`flex items-center justify-between gap-4 px-4 py-3.5 border-t ${dark ? "border-[#ffffff10] bg-[#00000018]" : "border-[#00000012] bg-[#00000006]"} ${spotlightBlock("compact-tabs")}`}>
										<div className="min-w-0 flex-1">
											<HolyText as="h3" className="text-[13px] font-semibold text-(--text-primary)" text={tabsPosValue === "top" || tabsPosValue === "bottom" ? "Compact Tab Bar" : "Compact When Minimized"} />
											<HolyText
												as="p"
												className="mt-0.5 text-xs text-(--text-secondary)"
												text={tabsPosValue === "top" || tabsPosValue === "bottom" ? "Shrink the top or bottom tab bar into a slim strip of round tab icons with an expand toggle." : "Shrink the minimized floating panel into a slim strip of round tab icons instead of peeking from the edge."}
											/>
										</div>
										<ToggleSwitch checked={compactTabs} dark={dark} label="Compact When Minimized" onChange={next => void save({ "compact-tabs": next })} />
									</div>
								</div>
							</div>
						</div>
						<div data-setting-item="tabs-position" className={`p-4 flex flex-col gap-3 ${spotlightBlock("tabs-position")}`}>
							<div>
								<HolyText as="h2" className="text-[15px] font-semibold text-(--text-primary)" text="Tabs Position" />
								<HolyText as="p" className="mt-0.5 text-xs text-(--text-secondary)" text="Which edge of the screen the tab bar sits on." />
							</div>
							<WireframeTileGroup
								dark={dark}
								value={tabsPosValue}
								columnsClass="grid-cols-2 @tab-sm/tab:grid-cols-4"
								onChange={choice => void save({ "tabs-position": choice })}
								options={[
									{
										value: "left",
										label: "Left",
										about: "Docked on the left edge.",
										preview: (
											<div aria-hidden="true" className={`h-14 flex gap-1.5 ${wireframeFrame}`}>
												<div className="w-5 rounded bg-(--accent)" />
												<div className={`flex-1 ${wireframeSurface}`} />
											</div>
										),
									},
									{
										value: "right",
										label: "Right",
										about: "Docked on the right edge.",
										preview: (
											<div aria-hidden="true" className={`h-14 flex gap-1.5 ${wireframeFrame}`}>
												<div className={`flex-1 ${wireframeSurface}`} />
												<div className="w-5 rounded bg-(--accent)" />
											</div>
										),
									},
									{
										value: "top",
										label: "Top",
										about: "Horizontal bar along the top.",
										preview: (
											<div aria-hidden="true" className={`h-14 flex flex-col gap-1 ${wireframeFrame}`}>
												<div className="h-3 rounded-sm bg-(--accent)" />
												<div className={`flex-1 ${wireframeSurface}`} />
											</div>
										),
									},
									{
										value: "bottom",
										label: "Bottom",
										about: "Horizontal bar along the bottom.",
										preview: (
											<div aria-hidden="true" className={`h-14 flex flex-col gap-1 ${wireframeFrame}`}>
												<div className={`flex-1 ${wireframeSurface}`} />
												<div className="h-3 rounded-sm bg-(--accent)" />
											</div>
										),
									},
								]}
							/>
						</div>
						<div data-setting-item="split-tile-style" className={`p-4 flex flex-col gap-3 ${spotlightBlock("split-tile-style")}`}>
							<div>
								<HolyText as="h2" className="text-[15px] font-semibold text-(--text-primary)" text="Split Tile Style" />
								<HolyText as="p" className="mt-0.5 text-xs text-(--text-secondary)" text="Choose how tiled tabs are framed (both use the floating hover pill for tile controls)." />
							</div>
							<WireframeTileGroup
								dark={dark}
								value={splitTileStyleValue}
								columnsClass="grid-cols-1 @tab-sm/tab:grid-cols-2"
								onChange={choice => void save({ [SPLIT_TILE_STYLE_SETTING]: choice })}
								options={[
									{
										value: "islands",
										label: "Floating Islands",
										about: "Rounded cards separated by clean gaps with an accent ring on the focused tile.",
										preview: (
											<div aria-hidden="true" className={`h-14 grid grid-cols-2 gap-1.5 ${wireframeFrame}`}>
												<div className={`rounded-lg ${wireframeSurface} ring-2 ring-(--accent)`} />
												<div className={`rounded-lg ${wireframeSurface}`} />
											</div>
										),
									},
									{
										value: "edge",
										label: "Edge-to-Edge Panes",
										about: "One unified viewport divided by slim resizable hairlines for maximum space.",
										preview: (
											<div aria-hidden="true" className={`h-14 flex overflow-hidden p-0! ${wireframeFrame}`}>
												<div className={`flex-1 ${wireframeSurface} rounded-none! border-t-2 border-(--accent)`} />
												<div className={`w-px ${dark ? "bg-[#ffffff26]" : "bg-[#00000024]"}`} />
												<div className={`flex-1 ${wireframeSurface} rounded-none!`} />
											</div>
										),
									},
								]}
							/>
						</div>
						<div data-setting-item="split-tab-display" className={`p-4 flex flex-col gap-3 ${spotlightBlock("split-tab-display")}`}>
							<div>
								<HolyText as="h2" className="text-[15px] font-semibold text-(--text-primary)" text="Split Tabs in Sidebar" />
								<HolyText as="p" className="mt-0.5 text-xs text-(--text-secondary)" text="How tiled tabs appear inside your tab list." />
							</div>
							<WireframeTileGroup
								dark={dark}
								value={splitTabDisplayValue}
								columnsClass="grid-cols-1 @tab-sm/tab:grid-cols-2"
								onChange={choice => void save({ [SPLIT_TAB_DISPLAY_SETTING]: choice })}
								options={[
									{
										value: "merged",
										label: "Merged Row",
										about: "Collapses tiled tabs into one compact multi-slot split card.",
										preview: (
											<div aria-hidden="true" className={`h-14 flex flex-col justify-center gap-1 ${wireframeFrame}`}>
												<div className="grid grid-cols-2 gap-1 p-1 rounded-md bg-(--accent)/20 ring-1 ring-(--accent)">
													<div className={`h-3.5 rounded-sm ${wireframeSurface}`} />
													<div className={`h-3.5 rounded-sm ${wireframeSurface}`} />
												</div>
												<div className={`h-3 w-3/4 rounded-sm ${wireframeSurface}`} />
											</div>
										),
									},
									{
										value: "badges",
										label: "Slot Badges",
										about: "Keeps each tiled tab as its own row with a mini slot badge.",
										preview: (
											<div aria-hidden="true" className={`h-14 flex flex-col justify-center gap-1 ${wireframeFrame}`}>
												<div className={`h-4 px-1.5 rounded-sm flex items-center justify-between ${wireframeSurface} ring-1 ring-(--accent)`}>
													<div className="h-1.5 w-8 rounded-full bg-(--text-tertiary)/50" />
													<div className="size-2 rounded-xs bg-(--accent)" />
												</div>
												<div className={`h-4 px-1.5 rounded-sm flex items-center justify-between ${wireframeSurface}`}>
													<div className="h-1.5 w-10 rounded-full bg-(--text-tertiary)/50" />
													<div className="size-2 rounded-xs bg-(--accent)/60" />
												</div>
											</div>
										),
									},
								]}
							/>
						</div>
					</SettingsCard>
				</SettingsSection>
				<div data-setting-item="theme" className={`rounded-xl -mx-2 px-2 py-1.5 -my-1 ${spotlightBlock("theme")}`}>
					<SettingsSection id="theme" title="Theme" bodyClassName="gap-3">
						<div className="flex flex-wrap items-center justify-between gap-2 max-w-5xl">
							<HolyText as="p" className="text-sm text-(--text-secondary)" text="Pick a theme or build your own custom palette with live preview." />
							<div className="flex items-center gap-2 shrink-0">
								<input ref={importInputRef} type="file" accept=".json,.css,application/json,text/css" onChange={handleImportThemeFile} className="hidden" />
								<button
									type="button"
									onClick={() => useTabsStore.getState().newTab({ id: createId(), url: "about:store", displayUrl: "about:store", title: "Web Store", icon: null, current: true })}
									className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-semibold cursor-pointer duration-150 ${dark ? "bg-[#ffffff10] hover:bg-[#ffffff1c]" : "bg-[#00000014] hover:bg-[#00000022]"}`}
								>
									<ShoppingBagIcon className="size-4 text-(--accent)" />
									<HolyText text="Browse Store" />
								</button>
								<button type="button" onClick={() => importInputRef.current?.click()} className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-semibold cursor-pointer duration-150 ${dark ? "bg-[#ffffff10] hover:bg-[#ffffff1c]" : "bg-[#00000014] hover:bg-[#00000022]"}`}>
									<ArrowUpTrayIcon className="size-4 text-(--text-secondary)" />
									<HolyText text="Import" />
								</button>
							</div>
						</div>
						{themeNotice && <span className="text-xs font-semibold text-emerald-400">{themeNotice}</span>}
						{themeImportError && <span className="text-xs font-semibold text-red-400">{themeImportError}</span>}
						<div className="grid grid-cols-1 @tab-sm/tab:grid-cols-2 @tab-xl/tab:grid-cols-3 gap-3.5 max-w-5xl">
							{themes.map(theme => (
								<ThemeCard
									key={theme.id}
									theme={theme}
									active={activeThemeId === theme.id.toLowerCase()}
									appDark={dark}
									canDelete={themes.length > 1}
									sharing={sharingThemeId === theme.id}
									publishedStore={Boolean(!theme.bundled && findOwnedStoreTheme(theme, myStoreThemes.values()))}
									onSelect={handleSelectTheme}
									onEdit={handleEditTheme}
									onRemix={handleRemixTheme}
									onShare={handleShareTheme}
									onDelete={handleDeleteTheme}
								/>
							))}
							<CreateThemeCard appDark={dark} onClick={openNewThemeCreator} />
						</div>
						<div className="max-w-5xl pt-1">
							<SettingsCard dark={dark}>
								<SettingRow
									id="home-snow"
									highlighted={highlightedItem === "home-snow"}
									title="Home Page Snow"
									description={homeSnowAbout}
									stackOnMobile
									control={<SegmentedControl options={homeSnowOptions} value={homeSnowValue} dark={dark} onChange={choice => void save({ [HOME_SNOW_SETTING]: choice })} />}
								/>
								<SettingRow
									id="home-snow-amount"
									highlighted={highlightedItem === "home-snow-amount"}
									title="Snow Particles"
									description="Limit how many falling snowflakes appear on the Home page at once."
									stackOnMobile
									control={
										<div className={`flex items-center gap-3 w-full @tab-sm/tab:w-60 max-w-full min-w-0 transition-opacity duration-150 ${homeSnowValue === "off" ? "opacity-45 pointer-events-none" : ""}`}>
											<Slider
												inputRef={snowSliderRef}
												inputProps={snowSliderAttrs}
												min={HOME_SNOW_AMOUNT_MIN}
												max={HOME_SNOW_AMOUNT_MAX}
												step={5}
												disabled={homeSnowValue === "off"}
												value={homeSnowParticles}
												onChange={next => void save({ [HOME_SNOW_AMOUNT_SETTING]: next })}
												trackClassName={dark ? "bg-[#ffffff1a]" : "bg-[#00000018]"}
												className="min-w-0 flex-1 w-full"
											/>
											<span className={`shrink-0 min-w-11 text-center px-2 py-1 rounded-lg text-xs font-bold tabular-nums ${dark ? "bg-[#ffffff10] text-(--text-primary)" : "bg-[#00000010] text-(--text-primary)"}`}>{homeSnowParticles}</span>
										</div>
									}
								/>
							</SettingsCard>
						</div>
					</SettingsSection>
				</div>
				<SettingsSection id="quick-player" title="Quick Player" bodyClassName="gap-3">
					<SettingsCard dark={dark}>
						<div data-setting-item="quick-player-position" className={`first:rounded-t-xl p-4 flex flex-col gap-3 ${spotlightBlock("quick-player-position")}`}>
							<div>
								<HolyText as="h2" className="text-[15px] font-semibold text-(--text-primary)" text="Quick Player Position" />
								<HolyText as="p" className="mt-0.5 text-xs text-(--text-secondary)" text="Where the mini music player sits. Moves to the opposite end if tabs share that edge." />
							</div>
							<WireframeTileGroup
								dark={dark}
								value={qpPosValue}
								columnsClass="grid-cols-2 @tab-sm/tab:grid-cols-4"
								onChange={choice => void save({ [QUICK_PLAYER_POSITION_SETTING]: choice })}
								options={[
									{
										value: "auto",
										label: "Auto",
										about: "Side on wide screens, bottom on small.",
										preview: (
											<div aria-hidden="true" className={`h-14 flex gap-1 ${wireframeFrame}`}>
												<div className={`flex-1 ${wireframeSurface}`} />
												<div className={`w-4.5 flex flex-col justify-end p-0.5 ${wireframeSurface}`}>
													<div className="h-3 rounded-sm bg-(--accent)" />
												</div>
											</div>
										),
									},
									{
										value: "side",
										label: "Side",
										about: "Always docked in the side panel.",
										preview: (
											<div aria-hidden="true" className={`h-14 flex gap-1 ${wireframeFrame}`}>
												<div className={`flex-1 ${wireframeSurface}`} />
												<div className="w-5 rounded bg-(--accent)" />
											</div>
										),
									},
									{
										value: "bottom",
										label: "Bottom",
										about: "Horizontal bar along the bottom.",
										preview: (
											<div aria-hidden="true" className={`h-14 flex flex-col gap-1 ${wireframeFrame}`}>
												<div className={`flex-1 ${wireframeSurface}`} />
												<div className="h-3 rounded-sm bg-(--accent)" />
											</div>
										),
									},
									{
										value: "top",
										label: "Top",
										about: "Horizontal bar under the top bar.",
										preview: (
											<div aria-hidden="true" className={`h-14 flex flex-col gap-1 ${wireframeFrame}`}>
												<div className="h-3 rounded-sm bg-(--accent)" />
												<div className={`flex-1 ${wireframeSurface}`} />
											</div>
										),
									},
								]}
							/>
						</div>
						<SettingRow
							id="open-in-big-player"
							highlighted={highlightedItem === "open-in-big-player"}
							title="Open in Big Player"
							description="Open the expanded player view by default instead of the track list."
							control={<ToggleSwitch checked={settings[BIG_PLAYER_DEFAULT_SETTING] ?? true} dark={dark} label="Open in Big Player" onChange={next => void save({ [BIG_PLAYER_DEFAULT_SETTING]: next })} />}
						/>
						<SettingRow
							id="all-visualizers"
							highlighted={highlightedItem === "all-visualizers"}
							title="All Visualizers"
							description="Master switch for animated audio visualizers across the music player."
							control={<ToggleSwitch checked={visualizersEnabled} dark={dark} label="All Visualizers" onChange={next => void save({ "disable-visualizers": !next })} />}
						>
							<div className={`px-4 pb-3.5 transition-opacity duration-200 ${visualizersEnabled ? "" : "opacity-45 pointer-events-none"}`}>
								<div className={`ml-2 pl-3.5 flex flex-col gap-1 border-l-2 ${dark ? "border-[#ffffff16]" : "border-[#00000016]"}`}>
									<div data-setting-item="tracks-visualizer" className={`flex items-center justify-between gap-4 px-2.5 py-2 rounded-lg ${spotlightBlock("tracks-visualizer")}`}>
										<div className="min-w-0 flex-1">
											<HolyText as="h3" className="text-[13px] font-semibold text-(--text-primary)" text="Queue Visualizer" />
											<HolyText as="p" className="mt-0.5 text-xs text-(--text-secondary)" text="Show live audio bars above the queue controls while music plays." />
										</div>
										<ToggleSwitch checked={settings["tracks-visualizer"] ?? true} dark={dark} disabled={!visualizersEnabled} label="Queue Visualizer" onChange={next => void save({ "tracks-visualizer": next })} />
									</div>
									<div data-setting-item="big-player-visualizer" className={`flex items-center justify-between gap-4 px-2.5 py-2 rounded-lg ${spotlightBlock("big-player-visualizer")}`}>
										<div className="min-w-0 flex-1">
											<HolyText as="h3" className="text-[13px] font-semibold text-(--text-primary)" text="Miniplayer Visualizer" />
											<HolyText as="p" className="mt-0.5 text-xs text-(--text-secondary)" text="Animate reactive audio waves over the miniplayer artwork." />
										</div>
										<ToggleSwitch checked={settings["big-player-visualizer"] ?? true} dark={dark} disabled={!visualizersEnabled} label="Miniplayer Visualizer" onChange={next => void save({ "big-player-visualizer": next })} />
									</div>
									<div data-setting-item="fullscreen-player-visualizer" className={`flex items-center justify-between gap-4 px-2.5 py-2 rounded-lg ${spotlightBlock("fullscreen-player-visualizer")}`}>
										<div className="min-w-0 flex-1">
											<HolyText as="h3" className="text-[13px] font-semibold text-(--text-primary)" text="Fullscreen Player Visualizer" />
											<HolyText as="p" className="mt-0.5 text-xs text-(--text-secondary)" text="Animate reactive audio waves over the fullscreen player artwork." />
										</div>
										<ToggleSwitch checked={settings["fullscreen-player-visualizer"] ?? true} dark={dark} disabled={!visualizersEnabled} label="Fullscreen Player Visualizer" onChange={next => void save({ "fullscreen-player-visualizer": next })} />
									</div>
								</div>
							</div>
						</SettingRow>
					</SettingsCard>
				</SettingsSection>
			</div>
		),
	};

	const scrollToTarget = useCallback((selector: string, align: "top" | "center" = "top") => {
		const scroller = scrollRef.current;
		if (!scroller) return;
		const target = scroller.querySelector<HTMLElement>(selector);
		if (!target) return;
		const scrollerRect = scroller.getBoundingClientRect();
		const targetRect = target.getBoundingClientRect();
		const rawTop = targetRect.top - scrollerRect.top + scroller.scrollTop;
		const offset = align === "center" ? Math.max(12, (scroller.clientHeight - targetRect.height) / 3) : 12;
		scroller.scrollTo({ top: Math.max(0, rawTop - offset), behavior: "smooth" });
	}, []);

	const scheduleScroll = useCallback(
		(selector: string, align: "top" | "center") => {
			if (followUpScrollTimerRef.current !== null) {
				window.clearTimeout(followUpScrollTimerRef.current);
				followUpScrollTimerRef.current = null;
			}
			requestAnimationFrame(() => {
				scrollToTarget(selector, align);
				// Re-align once any collapsed section finishes unfolding (300ms grid transition).
				followUpScrollTimerRef.current = window.setTimeout(() => {
					scrollToTarget(selector, align);
					followUpScrollTimerRef.current = null;
				}, 320);
			});
		},
		[scrollToTarget],
	);

	useEffect(() => {
		return () => {
			if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
			if (followUpScrollTimerRef.current !== null) window.clearTimeout(followUpScrollTimerRef.current);
		};
	}, []);

	const selectCategory = useCallback((nextPage: SettingsPageKey) => {
		setpage(nextPage);
		const first = SETTINGS_NAV.find(c => c.key === nextPage)?.sections[0]?.id;
		if (first) setActiveSection(first);
		scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
	}, []);

	const jumpToSection = useCallback(
		(catKey: SettingsPageKey, sec: SettingsNavSection) => {
			const selector = `[data-settings-section="${CSS.escape(sec.id)}"]`;
			window.dispatchEvent(new CustomEvent("settings-open-section", { detail: { id: sec.sectionId } }));
			setActiveSection(sec.id);
			if (page !== catKey) {
				pendingJumpRef.current = { selector, align: "top" };
				setpage(catKey);
			} else {
				scheduleScroll(selector, "top");
			}
		},
		[page, scheduleScroll],
	);

	const jumpToSetting = useCallback(
		(item: SettingsSearchItem) => {
			const targetId = item.id === "compact-tabs" && tabView ? "tabs-list" : item.id;
			const selector = `[data-setting-item="${CSS.escape(targetId)}"]`;
			window.dispatchEvent(new CustomEvent("settings-open-section", { detail: { id: item.sectionId } }));
			setActiveSection(item.navSectionId);
			setHighlightedItem(targetId);
			if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
			highlightTimerRef.current = window.setTimeout(() => {
				setHighlightedItem(null);
				highlightTimerRef.current = null;
			}, 1800);
			if (page !== item.category) {
				pendingJumpRef.current = { selector, align: "center" };
				setpage(item.category);
			} else {
				scheduleScroll(selector, "center");
			}
		},
		[page, scheduleScroll, tabView],
	);

	useEffect(() => {
		const target = pendingJumpRef.current;
		if (!target) return;
		pendingJumpRef.current = null;
		scheduleScroll(target.selector, target.align);
	}, [page, scheduleScroll]);

	const handleScrollSpy = useCallback(() => {
		const scroller = scrollRef.current;
		if (!scroller) return;
		const pane = scroller.querySelector<HTMLElement>(`[data-settings-page="${page}"]`);
		if (!pane) return;
		const navIds = new Set(SETTINGS_NAV.find(c => c.key === page)?.sections.map(s => s.id) ?? []);
		const sections = Array.from(pane.querySelectorAll<HTMLElement>("[data-settings-section]")).filter(el => navIds.has(el.dataset.settingsSection ?? ""));
		if (!sections.length) return;
		const scrollerTop = scroller.getBoundingClientRect().top;
		let current = sections[0].dataset.settingsSection ?? "";
		if (scroller.scrollTop > 0 && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 24) {
			current = sections[sections.length - 1].dataset.settingsSection ?? current;
		} else {
			for (const el of sections) {
				if (el.getBoundingClientRect().top - scrollerTop <= 72) {
					current = el.dataset.settingsSection ?? current;
				}
			}
		}
		if (current) setActiveSection(current);
	}, [page]);

	const categoryIcon = (key: SettingsPageKey, className = "size-4.5 shrink-0") => (key === "general" ? <RectangleGroupIcon className={className} /> : key === "network" ? <GlobeAltIcon className={className} /> : <PaintBrushIcon className={className} />);

	const queryNorm = menuFilter.trim().toLowerCase();
	const queryTokens = queryNorm ? queryNorm.split(/\s+/).filter(Boolean) : [];
	const installedThemeNames = themes.map(t => t.name.toLowerCase()).join(" ");
	const filteredSettings = queryTokens.length
		? SETTINGS_SEARCH_ITEMS.map(item => {
				const cat = SETTINGS_NAV.find(c => c.key === item.category);
				if (!cat) return null;
				const sec = cat.sections.find(s => s.id === item.navSectionId);
				const labelLower = item.label.toLowerCase();
				const extraThemes = item.id === "theme" ? installedThemeNames : "";
				const haystack = `${labelLower} ${item.summary.toLowerCase()} ${item.keywords.toLowerCase()} ${cat.name.toLowerCase()} ${sec?.label.toLowerCase() ?? ""} ${extraThemes}`;
				if (!queryTokens.every(tok => haystack.includes(tok))) return null;
				let rank = 4;
				if (labelLower === queryNorm) rank = 0;
				else if (labelLower.startsWith(queryNorm)) rank = 1;
				else if (labelLower.includes(queryNorm)) rank = 2;
				else if (queryTokens.every(tok => labelLower.includes(tok))) rank = 3;
				return { item, cat, secLabel: sec?.label ?? cat.name, rank };
			})
				.filter((entry): entry is NonNullable<typeof entry> => entry !== null)
				.sort((a, b) => a.rank - b.rank)
		: [];

	return (
		<div className={"size-full p-2 @tab-sm/tab:p-0" + " " + (className ?? "")}>
			<div className="relative size-full flex @tab-sm/tab:flex-row flex-col gap-3 @tab-sm/tab:gap-0 min-h-0">
				{/* Desktop Jump Sidebar (collapsible into a slim icon rail) */}
				<nav
					className={`hidden @tab-sm/tab:flex flex-col shrink-0 gap-2 bg-(--tertiary) border-r overflow-y-auto overflow-x-hidden transition-[width,padding] duration-250 ease-[cubic-bezier(0.22,1,0.36,1)] ${
						sidebarCollapsed ? "w-14 px-2 py-3 items-center [scrollbar-width:none]" : "w-60 p-3 [scrollbar-width:thin]"
					} ${dark ? "border-[#ffffff14]" : "border-[#00000018]"}`}
				>
					{sidebarCollapsed ? (
						<>
							<button
								ref={sidebarToggleRef}
								{...sidebarToggleAttrs}
								type="button"
								aria-expanded={false}
								onClick={() => setSidebarCollapsed(false)}
								className={`flex shrink-0 items-center justify-center size-10 rounded-lg text-(--text-secondary) hover:text-(--text-primary) cursor-pointer duration-150 ${dark ? "bg-[#ffffff0d] hover:bg-[#ffffff18]" : "bg-[#00000010] hover:bg-[#0000001a]"}`}
							>
								<ChevronRightIcon className="size-4.5" />
							</button>
							<button
								ref={collapsedSearchRef}
								{...collapsedSearchAttrs}
								type="button"
								onClick={() => {
									setSidebarCollapsed(false);
									window.setTimeout(() => searchInputElRef.current?.focus(), 60);
								}}
								className="flex shrink-0 items-center justify-center size-10 rounded-lg text-(--text-secondary) hover:text-(--text-primary) hover:bg-[#8881] cursor-pointer duration-150"
							>
								<MagnifyingGlassIcon className="size-4.5" />
							</button>
							<span aria-hidden="true" className={`shrink-0 w-6 h-px my-0.5 ${dark ? "bg-[#ffffff18]" : "bg-[#00000018]"}`} />
							<div className="flex shrink-0 flex-col items-center gap-1">
								{SETTINGS_NAV.map(cat => (
									<CollapsedNavButton key={cat.key} label={cat.name} active={page === cat.key} onClick={() => selectCategory(cat.key)}>
										{categoryIcon(cat.key)}
									</CollapsedNavButton>
								))}
							</div>
						</>
					) : (
						<>
							<div className="flex shrink-0 items-center gap-1.5">
								<div className={`flex flex-1 min-w-0 items-center gap-2 px-3 py-2 rounded-lg text-sm duration-150 ${dark ? "bg-[#ffffff0d] focus-within:inset-shadow-[0_0_0_1.5px_var(--accent)]" : "bg-[#00000010] focus-within:inset-shadow-[0_0_0_1.5px_var(--accent)]"}`}>
									<MagnifyingGlassIcon className="size-4 shrink-0 text-(--text-tertiary)" />
									{/* User's filter query: a form value. */}
									<input
										ref={el => {
											searchInputElRef.current = el;
											filterInputRef(el);
										}}
										{...filterInputAttrs}
										type="text"
										value={menuFilter}
										onChange={e => setMenuFilter(e.target.value)}
										onKeyDown={e => {
											if (e.key === "Enter" && filteredSettings.length > 0) {
												jumpToSetting(filteredSettings[0].item);
												setMenuFilter("");
											} else if (e.key === "Escape" && menuFilter) {
												setMenuFilter("");
											}
										}}
										className="min-w-0 flex-1 bg-transparent text-sm font-medium text-(--text-primary) outline-none"
									/>
									{menuFilter && (
										<button ref={clearFilterRef} {...clearFilterAttrs} type="button" onClick={() => setMenuFilter("")} className="shrink-0 rounded-full p-0.5 text-(--text-tertiary) hover:text-(--text-primary) cursor-pointer">
											<XMarkIcon className="size-4" />
										</button>
									)}
								</div>
								<button
									ref={sidebarToggleRef}
									{...sidebarToggleAttrs}
									type="button"
									aria-expanded={true}
									onClick={() => setSidebarCollapsed(true)}
									className={`flex shrink-0 items-center justify-center size-9 rounded-lg text-(--text-secondary) hover:text-(--text-primary) cursor-pointer duration-150 ${dark ? "bg-[#ffffff0d] hover:bg-[#ffffff18]" : "bg-[#00000010] hover:bg-[#0000001a]"}`}
								>
									<ChevronLeftIcon className="size-4" />
								</button>
							</div>

							{queryNorm ? (
								<div className="flex shrink-0 flex-col gap-1">
									{filteredSettings.length > 0 ? (
										filteredSettings.map(({ item, cat, secLabel }) => (
											<button
												key={item.id}
												type="button"
												onClick={() => {
													jumpToSetting(item);
													setMenuFilter("");
												}}
												className="flex flex-col gap-0.5 px-3 py-2 rounded-lg text-left hover:bg-[#8881] cursor-pointer duration-150"
											>
												<span className="flex items-center gap-2 text-[13px] font-semibold text-(--text-primary)">
													<span className="text-(--accent)">{categoryIcon(cat.key, "size-3.5 shrink-0")}</span>
													<HolyText text={item.label} />
												</span>
												<span className="pl-5.5 flex items-center gap-1 text-[11px] text-(--text-tertiary)">
													<HolyText text={cat.name} />
													{secLabel !== cat.name && (
														<>
															{/* Breadcrumb separator. */}
															<span aria-hidden="true">›</span>
															<HolyText text={secLabel} />
														</>
													)}
												</span>
											</button>
										))
									) : (
										<HolyText as="p" className="px-3 py-3 text-xs text-(--text-tertiary)" text="No matching settings." />
									)}
								</div>
							) : (
								<div className="flex shrink-0 flex-col gap-1">
									{SETTINGS_NAV.map(cat => {
										const on = page === cat.key;
										return (
											<div key={cat.key} className="flex flex-col">
												<button
													type="button"
													aria-current={on ? "page" : undefined}
													onClick={() => selectCategory(cat.key)}
													className={`flex items-center gap-2.5 px-3 py-2 rounded-lg text-sm font-semibold text-left cursor-pointer duration-150 ${on ? "bg-(--accent)/15 text-(--accent)" : "text-(--text-secondary) hover:text-(--text-primary) hover:bg-[#8881]"}`}
												>
													{categoryIcon(cat.key)}
													<HolyText className="flex-1 truncate" text={cat.name} />
													{cat.key === "network" && (
														/* Active proxy engine name: a data value. */
														<span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold leading-none ${on ? "bg-(--accent)/20 text-(--accent)" : dark ? "bg-[#ffffff10] text-(--text-tertiary)" : "bg-[#00000012] text-(--text-tertiary)"}`}>{ENGINE_NAMES[engine]}</span>
													)}
													{cat.key === "app" && <span aria-hidden="true" className="size-2.5 shrink-0 rounded-full bg-(--accent)" />}
												</button>
												<div className={`grid transition-[grid-template-rows] duration-200 ease-out ${on ? "grid-rows-[1fr]" : "grid-rows-[0fr]"}`}>
													<div className="min-h-0 overflow-hidden">
														<div className={`ml-4 pl-2.5 mt-1.5 mb-2 flex flex-col gap-1 border-l-2 ${dark ? "border-[#ffffff16]" : "border-[#00000016]"}`}>
															{cat.sections.map(sec => {
																const secOn = activeSection === sec.id;
																return (
																	<button
																		key={sec.id}
																		type="button"
																		onClick={() => jumpToSection(cat.key, sec)}
																		className={`flex items-center px-3 py-2 rounded-lg text-left text-[13px] cursor-pointer duration-150 ${secOn ? "font-semibold text-(--text-primary) bg-[#8881]" : "text-(--text-tertiary) hover:text-(--text-primary) hover:bg-[#8881]"}`}
																	>
																		<HolyText text={sec.label} />
																	</button>
																);
															})}
														</div>
													</div>
												</div>
											</div>
										);
									})}
								</div>
							)}
						</>
					)}
				</nav>

				<div ref={scrollRef} onScroll={handleScrollSpy} className="relative flex-1 min-w-0 min-h-0 overflow-y-auto overflow-x-hidden h-full">
					{Object.entries(pages).map(([key, pageComponent]) => (
						<div
							key={key}
							data-settings-page={key}
							className={
								"inset-0 flex flex-col min-w-0 gap-2 p-3.5 @tab-sm/tab:px-6 @tab-sm/tab:pt-6 pb-[55vh] rounded-lg duration-150 min-h-full" +
								" " +
								`
                            ${page === key ? "" : "absolute -translate-y-2.5 opacity-0 pointer-events-none overflow-hidden invisible"}
                        `
							}
						>
							{pageComponent}
						</div>
					))}
				</div>

				{/* Mobile Floating Dock */}
				<SettingsFloatingDock page={page} onSelect={selectCategory} categoryIcon={categoryIcon} />

				{creatorDraft && (
					<ThemeCreator
						initial={creatorDraft}
						baseThemes={themes}
						onClose={() => setCreatorDraft(null)}
						onSaved={() => {
							void refreshThemes();
						}}
						onStoreUpdated={updated => {
							setMyStoreThemes(prev => {
								const next = new Map(prev);
								next.set(updated.id, updated);
								return next;
							});
							setThemeNotice(`Updated "${updated.name}" on the Web Store.`);
							window.setTimeout(() => setThemeNotice(null), 4000);
						}}
					/>
				)}
			</div>
		</div>
	);
};
/** Taller than this, a settings section can be folded down to its title. */
const COLLAPSIBLE_PX = 240;
/** The sections folded in this browser, by id. */
const COLLAPSED_KEY = "fracital:settings-collapsed";
const readCollapsed = (): Record<string, true> => {
	try {
		return JSON.parse(localStorage.getItem(COLLAPSED_KEY) || "{}") ?? {};
	} catch {
		return {};
	}
};

/** A titled group of settings; tall ones fold away under their title (remembered per browser). */
const SettingsSection = ({ id, title, titleClassName = "text-2xl font-bold", bodyClassName = "gap-2", children }: { id: string; title: string; titleClassName?: string; bodyClassName?: string; children: React.ReactNode }) => {
	const bodyRef = useRef<HTMLDivElement>(null);
	const [tall, setTall] = useState(false);
	const [collapsed, setCollapsed] = useState(() => !!readCollapsed()[id]);
	/** Clipped while it folds or unfolds, so nothing shows outside the moving edge; visible when open (hover lifts, focus rings). */
	const [moving, setMoving] = useState(false);
	useLayoutEffect(() => {
		const body = bodyRef.current;
		if (!body) return;
		// The body keeps its own height when folded, so this measures the same either way.
		const measure = () => setTall(body.offsetHeight > COLLAPSIBLE_PX);
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(body);
		return () => observer.disconnect();
	}, []);
	const open = !tall || !collapsed;
	useEffect(() => {
		const onOpen = (e: Event) => {
			if ((e as CustomEvent<{ id?: string }>).detail?.id !== id) return;
			setCollapsed(false);
			setMoving(false);
			try {
				const all = readCollapsed();
				if (all[id]) {
					delete all[id];
					localStorage.setItem(COLLAPSED_KEY, JSON.stringify(all));
				}
			} catch {
				// Storage unavailable.
			}
		};
		window.addEventListener("settings-open-section", onOpen);
		return () => window.removeEventListener("settings-open-section", onOpen);
	}, [id]);
	const toggle = () => {
		const next = !collapsed;
		setCollapsed(next);
		setMoving(true);
		try {
			const all = readCollapsed();
			if (next) all[id] = true;
			else delete all[id];
			localStorage.setItem(COLLAPSED_KEY, JSON.stringify(all));
		} catch {
			// Storage unavailable: it stays folded for this visit only.
		}
	};
	return (
		<section data-settings-section={id} className="flex flex-col min-w-0 gap-2 scroll-mt-3">
			{tall ? (
				<button type="button" aria-expanded={open} onClick={toggle} className="group flex items-center gap-2 self-start text-left cursor-pointer">
					<HolyText as="h1" className={titleClassName} text={title} />
					<ChevronDownIcon className={`size-5 shrink-0 stroke-current stroke-1 text-(--text-tertiary) group-hover:text-(--text-primary) duration-200 ${open ? "" : "-rotate-90"}`} />
				</button>
			) : (
				<HolyText as="h1" className={titleClassName} text={title} />
			)}
			<div className={`grid grid-cols-1 min-w-0 transition-[grid-template-rows] duration-300 ease-out ${open ? "grid-rows-[1fr]" : "grid-rows-[0fr]"}`} onTransitionEnd={e => e.target === e.currentTarget && setMoving(false)}>
				<div inert={!open} className={`min-h-0 min-w-0 ${!open || moving ? "overflow-hidden" : ""}`}>
					<div ref={bodyRef} className={`flex flex-col min-w-0 ${bodyClassName}`}>
						{children}
					</div>
				</div>
			</div>
		</section>
	);
};

/** Floating bottom segmented pill dock for narrow/mobile screens with a smooth sliding accent thumb. */
const SettingsFloatingDock = ({ page, onSelect, categoryIcon }: { page: SettingsPageKey; onSelect: (key: SettingsPageKey) => void; categoryIcon: (key: SettingsPageKey, className?: string) => React.ReactNode }) => (
	<div className="@tab-sm/tab:hidden pointer-events-none absolute inset-x-0 bottom-3 z-20 flex justify-center px-3">
		<SlidingPillGroup value={page} role="tablist" className="pointer-events-auto inline-flex items-center gap-1 p-1.5 rounded-full bg-(--secondary)/90 backdrop-blur-md inset-shadow-(--inset-shadow-primary) shadow-xl max-w-full overflow-x-auto" thumbClassName="rounded-full bg-(--accent)">
			{SETTINGS_NAV.map(cat => {
				const on = page === cat.key;
				return (
					<button
						key={cat.key}
						type="button"
						role="tab"
						aria-selected={on}
						data-pill-value={cat.key}
						onClick={() => onSelect(cat.key)}
						className={`relative z-10 flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-xs font-semibold whitespace-nowrap cursor-pointer duration-150 ${on ? "text-white" : "text-(--text-secondary) hover:text-(--text-primary)"}`}
					>
						{categoryIcon(cat.key, "size-4 shrink-0")}
						<HolyText text={cat.name} />
					</button>
				);
			})}
		</SlidingPillGroup>
	</div>
);

export default Settings;

import {
	XMarkIcon,
	GlobeAltIcon,
	MusicalNoteIcon,
	SpeakerWaveIcon,
	SpeakerXMarkIcon,
	ChevronDownIcon,
	PlusIcon,
	ArrowPathIcon,
	DocumentDuplicateIcon,
	LinkIcon,
	RectangleStackIcon,
	ArrowUturnLeftIcon,
	XCircleIcon,
	BarsArrowDownIcon,
	BarsArrowUpIcon,
	ChevronDoubleLeftIcon,
	ChevronDoubleRightIcon,
	Squares2X2Icon,
	ArrowsRightLeftIcon,
} from "@heroicons/react/24/solid";
import { isEmptySplitSlot, MAX_SPLIT_TILES, splitSlotGlyph } from "../libs/splitLayout";
import { createId } from "@paralleldrive/cuid2";
import { ContextMenu, type MenuItem } from "./ContextMenu";
import { fixLayout, groupKey, nextGroupName, tabKey, topLevel, useMusicStore, usePanelsStore, usePlaybackStore, useSettingsStore, useTabAudioStore, useTabsStore } from "../store";
import { memo, useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { handleImg } from "../libs/imgHandler";
import { appRoot } from "../libs/cloak";
import { toggleMute } from "../libs/playback";
import { useHolyAttr } from "../libs/holy-attr";
import { HolyText } from "./common/HolyText";
import { GroupIcon } from "./GroupIcon";

const isMusicTabUrl = (url: string | undefined) => !!url && /^about:(music|player)(\?|$)/.test(url);

export interface TabProps {
	title: string;
	url: string;
	displayUrl: string;
	id: string;
	icon?: string | React.ReactNode | null;
	history?: string[];
	historyIndex?: number;
	index?: number;
	current?: boolean;
	groupId?: string;
	refreshKey?: number;
	/** Bumped by every navigation the user asks for (navigateTab); a proxied tab runs one go() per value. */
	navNonce?: number;
	/** Opened by clicking an ad: keeps 0xE5 transparent HTTP/S sticky across redirects until the user navigates away. */
	fromAd?: boolean;
}

/**
 * A tab's shown title and icon: the playing song on the music tab, otherwise the tab's own (favicons load
 * through handleImg, with a globe when there is none). Shared by the side panel's tabs and the tab view's cards.
 */
export const useTabFace = ({ title, url, id, icon }: Pick<TabProps, "title" | "url" | "id" | "icon">, iconClassName = "") => {
	// Select only face fields (title, url, icon) so history/navNonce/displayUrl changes never re-render TabRow.
	const thisTab = useTabsStore(
		useShallow(state => {
			const tab = state.tabs.find(t => t.id === id);
			return tab ? { title: tab.title, url: tab.url, icon: tab.icon } : null;
		}),
	);
	const isMusicTab = isMusicTabUrl(thisTab?.url ?? url);
	// Only music tabs subscribe to playback track/playing changes so non-music tabs don't re-render on every play/pause.
	const currentTrack = useMusicStore(state => (isMusicTab ? state.currentTrack : null));
	const musicPlaying = usePlaybackStore(state => (isMusicTab ? state.isPlaying : false));

	const songPlaying = musicPlaying && !!currentTrack;
	const currTitle = isMusicTab ? (songPlaying ? currentTrack.title : "Fracital Music") : (thisTab?.title ?? title);
	const currIcon = isMusicTab ? songPlaying && currentTrack.cover ? <img src={currentTrack.cover} alt="" className="size-5 shrink-0 rounded object-cover" /> : <MusicalNoteIcon className="size-5" /> : (thisTab?.icon ?? icon);

	const [loadedIcon, setLoadedIcon] = useState<{ key: string; src?: string; failed: boolean } | null>(null);
	const hasStringIcon = typeof currIcon === "string" && currIcon.trim() !== "";
	const iconUrl = hasStringIcon ? currIcon : null;

	useEffect(() => {
		if (!iconUrl) return;
		let cancelled = false;
		handleImg(iconUrl, result => {
			if (!cancelled) setLoadedIcon({ key: iconUrl, src: result, failed: !result });
		});
		return () => {
			cancelled = true;
		};
	}, [iconUrl]);

	const iconState = loadedIcon && loadedIcon.key === currIcon ? loadedIcon : null;
	const iconSrc = iconState?.src;
	const iconFailed = iconState?.failed ?? false;
	const handleIconError = () => {
		if (typeof currIcon === "string") setLoadedIcon({ key: currIcon, failed: true });
	};

	const iconNode = hasStringIcon ? iconSrc && !iconFailed ? <img src={iconSrc} alt={currTitle} className={`size-5 ${iconClassName}`} onError={handleIconError} /> : <GlobeAltIcon className="size-5" /> : currIcon && typeof currIcon !== "string" ? currIcon : <GlobeAltIcon className="size-5" />;

	return { title: currTitle, icon: iconNode };
};

/**
 * A tab's sound state and its menu (New tab, Reload, Duplicate, groups, close…). Shared by the side panel's tabs
 * ("list": its batch closes read above/below) and the tab view's cards ("grid": left/right).
 */
export const useTabMenu = (id: string, layout: "grid" | "list" | "row" = "list") => {
	const closeTab = useTabsStore(state => state.closeTab);
	// The app's music belongs to one tab: Now Playing if open, otherwise the first music tab.
	const isMusicOwner = useTabsStore(state => (state.tabs.find(t => /^about:(player|music\?player)/.test(t.url)) ?? state.tabs.find(t => isMusicTabUrl(t.url)))?.id === id);
	const currentTrack = useMusicStore(state => (isMusicOwner ? state.currentTrack : null));
	const musicPlaying = usePlaybackStore(state => (isMusicOwner ? state.isPlaying : false));
	const musicMuted = usePlaybackStore(state => (isMusicOwner ? state.muted : false));
	const webAudible = useTabAudioStore(state => Boolean(state.audible[id]));
	const webMuted = useTabAudioStore(state => Boolean(state.muted[id]));
	const songPlaying = musicPlaying && !!currentTrack;

	const playsMusic = songPlaying && isMusicOwner;
	const showSpeaker = playsMusic || webAudible || webMuted;
	const speakerMuted = playsMusic ? musicMuted : webMuted;

	const menuItems = (): MenuItem[] => {
		const store = useTabsStore.getState();
		const self = store.tabs.find(t => t.id === id);
		if (!self) return [];
		/** Opens a tab right after this one, in the same group. */
		const openAfter = (props: Omit<TabProps, "id">) => {
			const newId = createId();
			store.newTab({ ...props, id: newId } as TabProps);
			if (self.groupId) store.updateTab(newId, { groupId: self.groupId });
			store.moveTabRelative(newId, id, false);
		};
		const items: MenuItem[] = [
			{ title: <HolyText text="New tab" />, icon: <PlusIcon className="size-5" />, onClick: () => openAfter({ title: "New Tab", url: "about:newtab", displayUrl: "about:newtab" }) },
			{ title: <HolyText text="Reload" />, icon: <ArrowPathIcon className="size-5" />, onClick: () => window.dispatchEvent(new CustomEvent("reload-tab", { detail: { tab: id } })) },
			{
				title: <HolyText text="Duplicate" />,
				icon: <DocumentDuplicateIcon className="size-5" />,
				onClick: () => openAfter({ title: self.title, url: self.url, displayUrl: self.displayUrl, icon: self.icon }),
			},
			{ title: <HolyText text="Copy link" />, icon: <LinkIcon className="size-5" />, onClick: () => void navigator.clipboard?.writeText(self.displayUrl || self.url).catch(() => undefined) },
		];
		if (showSpeaker)
			items.push({
				title: <HolyText text={speakerMuted ? "Unmute tab" : "Mute tab"} />,
				icon: speakerMuted ? <SpeakerWaveIcon className="size-5" /> : <SpeakerXMarkIcon className="size-5" />,
				onClick: () => (playsMusic ? toggleMute() : useTabAudioStore.getState().toggleMuted(id)),
			});
		const current = store.tabs.find(t => t.current);
		const selfSplit = store.splits.find(s => s.tabIds.includes(id));
		const curSplit = current ? store.splits.find(s => s.tabIds.includes(current.id)) : undefined;
		const curHasEmptySlot = Boolean(curSplit?.tabIds.some(isEmptySplitSlot));
		if (current && current.id !== id && (!selfSplit || selfSplit.id !== curSplit?.id) && (!curSplit || curHasEmptySlot || curSplit.tabIds.length < MAX_SPLIT_TILES)) {
			items.push({
				title: <HolyText text={curHasEmptySlot ? "Place in empty split slot" : curSplit ? `Add to split (${curSplit.tabIds.length}/${MAX_SPLIT_TILES})` : "Split with current tab"} />,
				icon: <Squares2X2Icon className="size-5" />,
				onClick: () => store.splitTabs(current.id, id),
			});
		} else if (current && current.id === id && (!selfSplit || (!selfSplit.tabIds.some(isEmptySplitSlot) && selfSplit.tabIds.length < MAX_SPLIT_TILES))) {
			items.push({
				title: <HolyText text={selfSplit ? `Add split slot (${selfSplit.tabIds.length}/${MAX_SPLIT_TILES})` : "Split view"} />,
				icon: <Squares2X2Icon className="size-5" />,
				onClick: () => store.openSplitSlot(),
			});
		}
		if (selfSplit) {
			if (selfSplit.tabIds.length > 2) {
				items.push({
					title: <HolyText text="Remove from split" />,
					icon: <ArrowUturnLeftIcon className="size-5" />,
					onClick: () => store.removeTabFromSplit(id),
				});
			}
			items.push({
				title: <HolyText text="Un-tile split" />,
				icon: <ArrowsRightLeftIcon className="size-5" />,
				onClick: () => store.unsplitGroup(selfSplit.id),
			});
		}
		items.push({
			title: <HolyText text="Add to group" />,
			icon: <RectangleStackIcon className="size-5" />,
			onClick: () => undefined,
			children: [
				{
					title: <HolyText text="New group" />,
					icon: <PlusIcon className="size-4" />,
					onClick: () => {
						const groupId = createId();
						// The new group stands where the tab stood (or just after the group it was in), not at the end.
						const order = fixLayout(useTabsStore.getState());
						const from = self.groupId ? order.indexOf(groupKey(self.groupId)) : order.indexOf(tabKey(id));
						store.newGroup(groupId, nextGroupName(store.groups));
						store.updateTab(id, { groupId });
						if (from !== -1) {
							// A loose tab's own key leaves the list, so its slot is `from`; after its old group is `from + 1`.
							const rest = order.filter(k => k !== tabKey(id));
							rest.splice(self.groupId ? from + 1 : from, 0, groupKey(groupId));
							useTabsStore.getState().setTopOrder(rest);
						}
					},
				},
				// Group names are the user's own text (data), shown as-is.
				...store.groups.filter(g => g.id !== self.groupId).map(g => ({ title: g.name, icon: <GroupIcon icon={g.icon} className="size-4 opacity-60" />, onClick: () => store.updateTab(id, { groupId: g.id }) })),
			],
		});
		if (self.groupId) items.push({ title: <HolyText text="Remove from group" />, icon: <ArrowUturnLeftIcon className="size-5" />, onClick: () => store.updateTab(id, { groupId: undefined }) });
		const others = store.tabs.filter(t => t.id !== id);
		// Closing all to one side acts on the tabs shown with this one, in order: its group's, or the loose tabs in the
		// top level's order (groups between them are left alone).
		const siblings = self.groupId ? store.tabs.filter(t => t.groupId === self.groupId) : topLevel(store).flatMap(item => (item.kind === "tab" ? store.tabs.filter(t => t.id === item.id) : []));
		const at = siblings.findIndex(t => t.id === id);
		const after = siblings.slice(at + 1);
		const before = siblings.slice(0, at);
		const grid = layout === "grid" || layout === "row";
		items.push({ title: <HolyText text="Close tab" />, icon: <XMarkIcon className="size-5" />, onClick: () => closeTab(id) });
		if (others.length) items.push({ title: <HolyText text="Close other tabs" />, icon: <XCircleIcon className="size-5" />, onClick: () => others.forEach(t => store.closeTab(t.id)) });
		if (after.length) items.push({ title: <HolyText text={grid ? "Close all right" : "Close all below"} />, icon: grid ? <ChevronDoubleRightIcon className="size-5" /> : <BarsArrowDownIcon className="size-5" />, onClick: () => after.forEach(t => store.closeTab(t.id)) });
		if (before.length) items.push({ title: <HolyText text={grid ? "Close all left" : "Close all above"} />, icon: grid ? <ChevronDoubleLeftIcon className="size-5" /> : <BarsArrowUpIcon className="size-5" />, onClick: () => before.forEach(t => store.closeTab(t.id)) });
		return items;
	};

	return { playsMusic, showSpeaker, speakerMuted, menuItems };
};

/** `topKey`: the tab's top-level key, passed only to a loose tab in the side panel or horizontal bar (marks it for drops and group drag). */
const TabRow = ({ title, url, id, icon, topKey, orientation = "vertical", compact = false }: TabProps & { topKey?: string; orientation?: "vertical" | "horizontal"; compact?: boolean }) => {
	// Whether this tab is the open one, not the list: any tab's change rendered every tab again.
	const isCurrent = useTabsStore(state => state.tabs.some(tab => tab.current === true && tab.id === id));
	const splitBadge = useTabsStore(
		useShallow(state => {
			const s = state.splits.find(g => g.tabIds.includes(id));
			if (!s) return null;
			const idx = s.tabIds.indexOf(id);
			const cur = state.tabs.find(t => t.current);
			return { idx, active: Boolean(cur && s.tabIds.includes(cur.id)) };
		}),
	);
	const setCurrentTab = useTabsStore(state => state.setCurrentTab);
	const closeTab = useTabsStore(state => state.closeTab);
	// Narrow settings selectors so unrelated setting changes never re-render every tab row.
	const isDark = useSettingsStore(state => state.settings.brightness === "dark");
	const compactTabs = useSettingsStore(state => state.settings["compact-tabs"] === true);
	const tabsLeft = useSettingsStore(state => state.settings["tabs-position"] === "left");

	const horizontal = orientation === "horizontal";
	const panelsOpen = usePanelsStore(state => state.panelsOpen);
	const collapsed = horizontal ? compact : !panelsOpen && compactTabs;
	const mirrored = !horizontal && tabsLeft && !compactTabs && !panelsOpen;

	const { title: currTitle, icon: iconNode } = useTabFace({ title, url, id, icon }, collapsed ? "rounded-full object-cover" : "");

	const { playsMusic, showSpeaker, speakerMuted, menuItems: tabMenu } = useTabMenu(id, horizontal ? "row" : "list");
	const { ref: speakerRef, placeholder: speakerAttrs } = useHolyAttr({ title: speakerMuted ? "Unmute tab" : "Mute tab", "aria-label": speakerMuted ? "Unmute tab" : "Mute tab" });
	const { ref: menuBtnRef, placeholder: menuBtnAttrs } = useHolyAttr({ title: "Tab options", "aria-label": "Tab options" });
	const { ref: compactCloseRef, placeholder: compactCloseAttrs } = useHolyAttr({ title: "Close tab", "aria-label": "Close tab" });
	const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);

	const closeRef = useRef<SVGSVGElement>(null);

	return (
		<>
			<div
				draggable
				onDragStart={e => {
					e.dataTransfer.setData("text/tab-id", id);
					try {
						e.dataTransfer.effectAllowed = "move";
					} catch {}
					usePanelsStore.getState().setDraggingTabId(id);
				}}
				onDragEnd={() => usePanelsStore.getState().setDraggingTabId(null)}
				onDragOver={e => {
					e.preventDefault();
				}}
				onDrop={e => {
					e.preventDefault();
					e.stopPropagation();
					const draggedId = e.dataTransfer.getData("text/tab-id");
					if (!draggedId || draggedId === id) return;
					const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
					const placeBefore = horizontal ? e.clientX - rect.left < rect.width / 2 : e.clientY - rect.top < rect.height / 2;
					const targetTab = useTabsStore.getState().tabs.find(t => t.id === id);
					const targetGroupId = targetTab?.groupId;
					if (targetGroupId !== undefined) {
						useTabsStore.getState().updateTab(draggedId, { groupId: targetGroupId });
					} else {
						useTabsStore.getState().updateTab(draggedId, { groupId: undefined });
					}
					useTabsStore.getState().moveTabRelative(draggedId, id, placeBefore);
				}}
				data-url={url}
				id={id}
				data-top-item={topKey}
				// Where the Shift+arrow tab switcher finds this tab on screen.
				data-tab-spot={id}
				className={
					(horizontal
						? collapsed
							? "group/tab relative flex size-8 shrink-0 items-center justify-center p-1.5 rounded-full duration-150"
							: "group/tab relative flex h-9 min-w-30 max-w-52 shrink-0 items-center justify-between px-2.5 py-1.5 rounded-xl duration-150"
						: collapsed
							? "group/tab relative flex w-full min-w-0 justify-center p-1.5 rounded-3xl duration-150"
							: "group/tab relative flex w-full min-w-0 justify-between p-3 rounded-xl duration-150") +
					" " +
					`
            ${isCurrent ? "bg-(--accent-opaque)" : splitBadge?.active ? `${isDark ? "bg-(--accent)/18 hover:bg-(--accent)/25" : "bg-(--accent)/20 hover:bg-(--accent)/28"} inset-shadow-(--inset-shadow-accent)` : `${isDark ? "bg-[#ffffff10] hover:bg-[#ffffff18]" : "bg-[#00000025] hover:bg-[#0000001a]"}`}
        `
				}
				onMouseDown={e => {
					if (e.button === 2) return;
					if (e.button === 1) {
						// Suppress the browser's middle-click autoscroll; the close happens in onAuxClick.
						e.preventDefault();
						return;
					}
					if (e.target === closeRef.current) return;

					const latestCurrentTab = useTabsStore.getState().tabs.find(tab => tab.current);
					if (latestCurrentTab?.id !== id) {
						setCurrentTab(id);

						const input = appRoot().querySelector<HTMLInputElement>("#input");
						if (input && latestCurrentTab) {
							input.value = latestCurrentTab.displayUrl || latestCurrentTab.url || "about:newtab";
						}
					}
				}}
				onContextMenu={e => {
					e.preventDefault();
					setMenu({ x: e.clientX, y: e.clientY });
				}}
				onAuxClick={e => {
					if (e.button !== 1) return;
					e.preventDefault();
					closeTab(id);
				}}
			>
				<div className={`flex w-full min-w-0 items-center gap-1.5 duration-150 ${collapsed ? "justify-center" : "justify-between"} ${mirrored ? "flex-row-reverse" : ""}`}>
					<div className={`relative flex min-w-0 items-center gap-1.5 *:pointer-events-none *:shrink-0 ${collapsed ? "flex-none" : "flex-1"} ${mirrored ? "flex-row-reverse" : ""}`} title={currTitle}>
						{iconNode}
						{collapsed && splitBadge && <span className="absolute -top-1 -left-1 flex size-3.5 items-center justify-center rounded-full bg-(--accent) text-[9px] font-bold leading-none text-white">{splitBadge.idx + 1}</span>}
						{collapsed && showSpeaker && (
							<span className={`absolute -bottom-1 ${tabsLeft ? "-right-1.5" : "-left-1.5"} flex size-3.5 items-center justify-center rounded-full bg-(--secondary) text-(--text-primary)`}>{speakerMuted ? <SpeakerXMarkIcon className="size-2.5" /> : <SpeakerWaveIcon className="size-2.5" />}</span>
						)}
						<span
							className={
								(collapsed ? "hidden " : "") +
								"min-w-0 shrink! truncate font-medium select-none" +
								" " +
								`
                        ${isCurrent ? "font-semibold" : "font-medium"}
                    `
							}
						>
							{/* Dynamic titles (proxied pages) pass through; registry strings (brand tabs) decrypt. Either way the text reveals into a closed shadow root. */}
							<HolyText text={currTitle} ellipsis />
						</span>
						{!collapsed && splitBadge && (
							<span className={`inline-flex items-center justify-center px-1.5 py-0.5 rounded-md text-[10px] font-mono leading-none shrink-0 ${isCurrent ? "bg-white/20 text-white" : splitBadge.active ? "bg-(--accent)/25 text-(--accent)" : "bg-(--text-primary)/12 text-(--text-secondary)"}`}>
								{splitSlotGlyph(splitBadge.idx)}
							</span>
						)}
					</div>
					{!collapsed && (
						<button
							ref={menuBtnRef}
							{...menuBtnAttrs}
							aria-haspopup="menu"
							className={`flex shrink-0 items-center justify-center rounded-full text-(--text-secondary) hover:text-(--text-primary) cursor-pointer duration-150 ${menu ? "opacity-100" : "opacity-0 group-hover/tab:opacity-100 focus-visible:opacity-100"}`}
							onMouseDown={e => e.stopPropagation()}
							onClick={e => {
								e.stopPropagation();
								const r = e.currentTarget.getBoundingClientRect();
								setMenu({ x: r.left, y: r.bottom + 6 });
							}}
						>
							<ChevronDownIcon className="size-4 stroke-current stroke-1" />
						</button>
					)}
					{showSpeaker && !collapsed && (
						<button
							ref={speakerRef}
							{...speakerAttrs}
							aria-pressed={speakerMuted}
							className="flex shrink-0 items-center justify-center rounded text-(--text-secondary) hover:text-(--text-primary) cursor-pointer duration-150"
							onMouseDown={e => e.stopPropagation()}
							onClick={e => {
								e.stopPropagation();
								if (playsMusic) toggleMute();
								else useTabAudioStore.getState().toggleMuted(id);
							}}
						>
							{speakerMuted ? <SpeakerXMarkIcon className="size-4" /> : <SpeakerWaveIcon className="size-4" />}
						</button>
					)}
					<XMarkIcon
						ref={closeRef}
						className={`size-5 shrink-0 text-(--text-secondary) hover:text-(--text-primary) stroke-current stroke-2 cursor-pointer duration-150 ${collapsed ? "hidden" : ""}`}
						onClick={e => {
							e.stopPropagation();
							closeTab(id);
						}}
					/>
				</div>
				{collapsed && (
					<button
						type="button"
						ref={compactCloseRef}
						{...compactCloseAttrs}
						onMouseDown={e => e.stopPropagation()}
						onClick={e => {
							e.stopPropagation();
							closeTab(id);
						}}
						className={`absolute top-0.5 right-0.5 z-10 flex size-3.5 items-center justify-center rounded-full shadow-xs cursor-pointer opacity-0 scale-75 pointer-events-none group-hover/tab:opacity-100 group-hover/tab:scale-100 group-hover/tab:pointer-events-auto focus-visible:opacity-100 focus-visible:scale-100 focus-visible:pointer-events-auto transition-[opacity,scale,background-color,color] duration-150 hover:scale-110 ${
							isDark ? "bg-(--secondary) text-(--text-secondary) hover:bg-red-500/90 hover:text-white ring-1 ring-white/20" : "bg-(--secondary) text-(--text-secondary) hover:bg-red-500/90 hover:text-white ring-1 ring-black/15"
						}`}
					>
						<XMarkIcon className="size-2.5 stroke-current stroke-[2.5] pointer-events-none" />
					</button>
				)}
			</div>
			{/* A sibling, not a child: React events from the (portaled) menu would otherwise bubble into the tab's handlers. */}
			{menu && <ContextMenu items={tabMenu()} position={menu} onClose={() => setMenu(null)} />}
		</>
	);
};

/** Memoized on its plain props: the tab list renders again on any tab's change (a title, a page's address), and every row re-rendered with it. */
export const Tab = memo(TabRow);

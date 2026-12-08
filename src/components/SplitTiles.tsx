import { ArrowsRightLeftIcon, CodeBracketIcon, FolderIcon, MoonIcon, MusicalNoteIcon, PlayIcon, PlusIcon, RectangleStackIcon, Squares2X2Icon, XMarkIcon } from "@heroicons/react/24/solid";
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useHolyAttr } from "../libs/holy-attr";
import { clampRatio, isEmptySplitSlot, MAX_SPLIT_TILES, SPLIT_PRESETS_BY_COUNT, type SplitDivider, type SplitGroup, type SplitRect } from "../libs/splitLayout";
import { usePanelsStore, useTabsStore } from "../store";
import { HolyText } from "./common/HolyText";
import { ContextMenu } from "./ContextMenu";
import { type TabProps, useTabFace, useTabMenu } from "./Tab";

const SplitPillTabChoice = memo(function SplitPillTabChoice({ tab, onPick }: { tab: TabProps; onPick: () => void }) {
	const { title, icon: iconNode } = useTabFace({ id: tab.id, title: tab.title, url: tab.url, icon: tab.icon }, "size-3.5 shrink-0");
	const host = (() => {
		const raw = tab.displayUrl || tab.url || "";
		if (!raw || raw === "about:newtab") return "";
		if (raw.startsWith("about:")) return raw;
		try {
			return new URL(raw).hostname.replace(/^www\./, "");
		} catch {
			return raw;
		}
	})();
	return (
		<button
			type="button"
			onClick={e => {
				e.stopPropagation();
				onPick();
			}}
			className="flex items-center gap-2 w-full px-2 py-1.5 rounded-lg text-left hover:bg-(--text-primary)/10 cursor-pointer duration-100"
		>
			<span className="flex items-center justify-center size-4 shrink-0 [&>svg]:size-3.5 [&>img]:size-3.5 [&>img]:rounded-xs">{iconNode}</span>
			<span className="flex flex-col min-w-0 flex-1 leading-tight">
				<span className="truncate text-xs font-semibold text-(--text-primary)">
					<HolyText text={title} ellipsis />
				</span>
				{host && <span className="truncate text-[10px] text-(--text-tertiary)">{host}</span>}
			</span>
		</button>
	);
});

/** Small floating top-center pill that stays unobtrusive until hovered, giving quick switch/swap/un-tile/close controls per tile. */
export const SplitTilePill = memo(function SplitTilePill({
	tab,
	splitId,
	index,
	count,
	active,
	onFocus,
}: {
	tab: TabProps;
	splitId: string;
	index: number;
	count: number;
	active: boolean;
	onFocus: () => void;
}) {
	const [open, setOpen] = useState(false);
	const [dragging, setDragging] = useState(false);
	const [switcherOpen, setSwitcherOpen] = useState(false);
	const [query, setQuery] = useState("");
	const containerRef = useRef<HTMLDivElement>(null);
	const { title, icon: iconNode } = useTabFace({ id: tab.id, title: tab.title, url: tab.url, icon: tab.icon }, "size-3.5 shrink-0");
	const tabs = useTabsStore(s => s.tabs);
	const splitTabIds = useTabsStore(s => s.splits.find(g => g.id === splitId)?.tabIds);
	const swapSplitTiles = useTabsStore(s => s.swapSplitTiles);
	const dropTabOnSplitSlot = useTabsStore(s => s.dropTabOnSplitSlot);
	const replaceSplitSlotWithNewTab = useTabsStore(s => s.replaceSplitSlotWithNewTab);
	const removeTabFromSplit = useTabsStore(s => s.removeTabFromSplit);
	const closeTab = useTabsStore(s => s.closeTab);
	const draggingTabId = usePanelsStore(s => s.draggingTabId);
	const setDraggingTabId = usePanelsStore(s => s.setDraggingTabId);

	const { ref: dragPillRef, placeholder: dragPillAttrs } = useHolyAttr({ title: "Drag to move to another panel" });
	const { ref: switchRef, placeholder: switchAttrs } = useHolyAttr({ title: "Switch tab in this panel", "aria-label": "Switch tab in this panel" });
	const { ref: swapRef, placeholder: swapAttrs } = useHolyAttr({ title: "Swap tile position", "aria-label": "Swap tile position" });
	const { ref: untileRef, placeholder: untileAttrs } = useHolyAttr({ title: count <= 2 ? "Exit split view" : "Remove from split", "aria-label": count <= 2 ? "Exit split view" : "Remove from split" });
	const { ref: closeRef, placeholder: closeAttrs } = useHolyAttr({ title: "Close tab", "aria-label": "Close tab" });
	const { ref: filterRef, placeholder: filterAttrs } = useHolyAttr({ placeholder: "Filter tabs…", "aria-label": "Filter tabs" });

	useEffect(() => {
		if (!draggingTabId && dragging) {
			setDragging(false);
			setOpen(false);
		}
	}, [draggingTabId, dragging]);

	useEffect(() => {
		if (!switcherOpen) return;
		const close = () => {
			setSwitcherOpen(false);
			setOpen(false);
			setQuery("");
		};
		const onPointerDown = (e: PointerEvent) => {
			if (containerRef.current && !e.composedPath().includes(containerRef.current)) close();
		};
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") close();
		};
		document.addEventListener("pointerdown", onPointerDown, true);
		window.addEventListener("keydown", onKeyDown);
		window.addEventListener("blur", close);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown, true);
			window.removeEventListener("keydown", onKeyDown);
			window.removeEventListener("blur", close);
		};
	}, [switcherOpen]);

	const handleDragStart = (e: React.DragEvent) => {
		// Keep action buttons inside the pill purely clickable.
		if ((e.target as HTMLElement | null)?.closest("[data-pill-actions]")) {
			e.preventDefault();
			return;
		}
		e.stopPropagation();
		setSwitcherOpen(false);
		setQuery("");
		e.dataTransfer.setData("text/tab-id", tab.id);
		try {
			e.dataTransfer.effectAllowed = "move";
		} catch {}
		setDragging(true);
		setDraggingTabId(tab.id);
	};
	const handleDragEnd = () => {
		setDragging(false);
		setOpen(false);
		setDraggingTabId(null);
	};

	const candidateTabs = switcherOpen ? tabs.filter(t => !(splitTabIds ?? []).includes(t.id)) : [];
	const trimmedQuery = query.trim().toLowerCase();
	const filteredCandidates = trimmedQuery
		? candidateTabs.filter(t => (t.title || "").toLowerCase().includes(trimmedQuery) || (t.displayUrl || t.url || "").toLowerCase().includes(trimmedQuery))
		: candidateTabs;

	const visible = open || dragging || switcherOpen;

	return (
		<div ref={containerRef} className="absolute top-0 inset-x-0 z-30 flex flex-col items-center pointer-events-none">
			<div
				className="flex flex-col items-center pointer-events-auto"
				onMouseEnter={() => setOpen(true)}
				onMouseLeave={() => {
					if (!dragging && !switcherOpen) setOpen(false);
				}}
			>
				{/* Tiny top-edge grab handle so the webpage's own top header stays clickable */}
				<button
					type="button"
					draggable
					onDragStart={handleDragStart}
					onDragEnd={handleDragEnd}
					onClick={e => {
						e.stopPropagation();
						onFocus();
						setOpen(v => !v);
					}}
					aria-label={title}
					className={`flex items-center justify-center w-14 h-2.5 rounded-b-lg cursor-grab active:cursor-grabbing transition-all duration-150 ${
						visible ? "opacity-0 h-1" : "opacity-65 hover:opacity-100"
					}`}
				>
					<span className={`block w-8 h-1 rounded-full ${active ? "bg-(--accent)" : "bg-(--text-tertiary)/60"}`} />
				</button>

				{/* Floating hover pill (draggable to swap/move this tab into another panel) */}
				<div
					ref={dragPillRef}
					{...dragPillAttrs}
					draggable
					onDragStart={handleDragStart}
					onDragEnd={handleDragEnd}
					onClick={e => {
						e.stopPropagation();
						onFocus();
					}}
					className={`flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-(--secondary)/95 backdrop-blur-md shadow-lg text-xs cursor-grab active:cursor-grabbing transition-all duration-150 ${
						active ? "inset-shadow-(--inset-shadow-accent)" : "inset-shadow-(--inset-shadow-primary)"
					} ${
						visible
							? dragging
								? "opacity-60 translate-y-0.5 scale-95 pointer-events-auto"
								: "opacity-100 translate-y-0.5 pointer-events-auto"
							: "opacity-0 -translate-y-2 pointer-events-none h-0 py-0 overflow-hidden"
					}`}
				>
					<svg aria-hidden="true" viewBox="0 0 8 12" className="size-2.5 shrink-0 text-(--text-tertiary)/80 fill-current">
						<circle cx="2" cy="2.5" r="1" />
						<circle cx="6" cy="2.5" r="1" />
						<circle cx="2" cy="6" r="1" />
						<circle cx="6" cy="6" r="1" />
						<circle cx="2" cy="9.5" r="1" />
						<circle cx="6" cy="9.5" r="1" />
					</svg>
					<span className="flex items-center justify-center size-4 shrink-0 [&>svg]:size-3.5 [&>img]:size-3.5 [&>img]:rounded-xs">{iconNode}</span>
					<span className="max-w-28 truncate font-semibold text-(--text-primary) select-none">
						<HolyText text={title} ellipsis />
					</span>
					<span className="text-[10px] font-mono text-(--text-tertiary) tabular-nums">{index + 1}</span>
					<div data-pill-actions className="flex items-center gap-0.5 pl-0.5 border-l border-(--text-quaternary)/35">
						<button
							type="button"
							ref={switchRef}
							{...switchAttrs}
							aria-expanded={switcherOpen}
							onClick={e => {
								e.stopPropagation();
								onFocus();
								setSwitcherOpen(v => !v);
								setQuery("");
							}}
							className={`flex items-center justify-center size-5 rounded-full cursor-pointer duration-100 ${
								switcherOpen ? "bg-(--accent)/20 text-(--accent)" : "text-(--text-secondary) hover:text-(--text-primary) hover:bg-(--text-primary)/12"
							}`}
						>
							<RectangleStackIcon className="size-3" />
						</button>
						<button
							type="button"
							ref={swapRef}
							{...swapAttrs}
							onClick={e => {
								e.stopPropagation();
								setSwitcherOpen(false);
								swapSplitTiles(splitId, index, (index + 1) % count);
							}}
							className="flex items-center justify-center size-5 rounded-full text-(--text-secondary) hover:text-(--text-primary) hover:bg-(--text-primary)/12 cursor-pointer duration-100"
						>
							<ArrowsRightLeftIcon className="size-3" />
						</button>
						<button
							type="button"
							ref={untileRef}
							{...untileAttrs}
							onClick={e => {
								e.stopPropagation();
								setSwitcherOpen(false);
								removeTabFromSplit(tab.id);
							}}
							className="flex items-center justify-center size-5 rounded-full text-(--text-secondary) hover:text-(--text-primary) hover:bg-(--text-primary)/12 cursor-pointer duration-100"
						>
							<Squares2X2Icon className="size-3" />
						</button>
						<button
							type="button"
							ref={closeRef}
							{...closeAttrs}
							onClick={e => {
								e.stopPropagation();
								setSwitcherOpen(false);
								closeTab(tab.id);
							}}
							className="flex items-center justify-center size-5 rounded-full text-(--text-secondary) hover:text-red-400 hover:bg-red-500/15 cursor-pointer duration-100"
						>
							<XMarkIcon className="size-3.5" />
						</button>
					</div>
				</div>
			</div>

			{switcherOpen && (
				<div
					onClick={e => e.stopPropagation()}
					className="pointer-events-auto mt-1.5 w-64 max-w-[calc(100%-1rem)] rounded-2xl bg-(--secondary)/98 backdrop-blur-md shadow-2xl inset-shadow-(--inset-shadow-primary) p-1.5 flex flex-col gap-1 animate-[split-tile-in_160ms_cubic-bezier(0.22,1,0.36,1)_both]"
				>
					<div className="flex items-center justify-between px-2 py-1">
						<span className="text-[11px] font-bold uppercase tracking-wide text-(--text-tertiary)">
							<HolyText text={`Switch Tile ${index + 1}`} />
						</span>
						<span className="text-[10px] font-mono text-(--text-tertiary) tabular-nums">{candidateTabs.length}</span>
					</div>

					{candidateTabs.length > 4 && (
						<input
							ref={filterRef}
							{...filterAttrs}
							type="text"
							value={query}
							onChange={e => setQuery(e.target.value)}
							className="w-full px-2.5 py-1.5 rounded-lg bg-(--tertiary) text-xs text-(--text-primary) placeholder:text-(--text-tertiary) outline-none inset-shadow-(--inset-shadow-secondary) focus:inset-shadow-(--inset-shadow-accent)"
						/>
					)}

					<div className="flex flex-col gap-0.5 max-h-56 overflow-y-auto">
						{filteredCandidates.length > 0 ? (
							filteredCandidates.map(candidate => (
								<SplitPillTabChoice
									key={candidate.id}
									tab={candidate}
									onPick={() => {
										setSwitcherOpen(false);
										setOpen(false);
										setQuery("");
										dropTabOnSplitSlot(splitId, index, candidate.id);
									}}
								/>
							))
						) : (
							<div className="px-2 py-3 text-center text-xs text-(--text-tertiary)">
								<HolyText text={candidateTabs.length === 0 ? "No other open tabs" : "No matching tabs"} />
							</div>
						)}
					</div>

					<div className="pt-1 border-t border-(--text-quaternary)/25">
						<button
							type="button"
							onClick={e => {
								e.stopPropagation();
								setSwitcherOpen(false);
								setOpen(false);
								setQuery("");
								replaceSplitSlotWithNewTab(splitId, index);
							}}
							className="flex items-center gap-2 w-full px-2 py-1.5 rounded-lg text-xs font-semibold text-(--accent) hover:bg-(--accent)/12 cursor-pointer duration-100"
						>
							<PlusIcon className="size-3.5 shrink-0" />
							<HolyText text="New tab in this panel" />
						</button>
					</div>
				</div>
			)}
		</div>
	);
});

/** Draggable resize handles between tiled panes, with a full-viewport drag shield so iframes never steal pointer events. */
export const SplitDividers = memo(function SplitDividers({
	split,
	dividers,
	islands,
	containerRef,
	onDraggingChange,
}: {
	split: SplitGroup;
	dividers: SplitDivider[];
	islands: boolean;
	containerRef: React.RefObject<HTMLDivElement | null>;
	onDraggingChange: (dragging: boolean) => void;
}) {
	const setSplitRatios = useTabsStore(s => s.setSplitRatios);
	const [dragAxis, setDragAxis] = useState<"v" | "h" | null>(null);

	const startDrag = (e: React.PointerEvent, d: SplitDivider) => {
		e.preventDefault();
		e.stopPropagation();
		const el = containerRef.current;
		if (!el) return;
		const box = el.getBoundingClientRect();
		if (box.width < 1 || box.height < 1) return;

		setDragAxis(d.axis);
		onDraggingChange(true);

		const onMove = (ev: PointerEvent) => {
			if (d.axis === "v") {
				const p = clampRatio((ev.clientX - box.left) / box.width, 0.22, 0.78);
				if (d.key === "splitX") setSplitRatios(split.id, { splitX: p });
				else if (d.key === "splitX2") setSplitRatios(split.id, { splitX2: clampRatio(p, 0.44, 0.82) });
				else if (d.key === "cols3_1") setSplitRatios(split.id, { splitX: clampRatio(p / 0.66, 0.3, 0.72) });
			} else {
				const p = clampRatio((ev.clientY - box.top) / box.height, 0.22, 0.78);
				setSplitRatios(split.id, { splitY: p });
			}
		};
		const onUp = () => {
			setDragAxis(null);
			onDraggingChange(false);
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", onUp);
			window.removeEventListener("pointercancel", onUp);
		};
		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", onUp);
		window.addEventListener("pointercancel", onUp);
	};

	const resetRatios = (e: React.MouseEvent) => {
		e.stopPropagation();
		setSplitRatios(split.id, { splitX: 0.5, splitY: 0.5, splitX2: 0.67 });
	};

	return (
		<>
			{dividers.map(d =>
				d.axis === "v" ? (
					<div
						key={`${d.key}-${d.start}`}
						role="separator"
						aria-orientation="vertical"
						onPointerDown={e => startDrag(e, d)}
						onDoubleClick={resetRatios}
						className="group/div absolute z-35 flex items-center justify-center cursor-col-resize select-none"
						style={{
							left: `calc(${d.pos * 100}% - 5px)`,
							top: `${d.start * 100}%`,
							width: "10px",
							height: `${(d.end - d.start) * 100}%`,
						}}
					>
						{!islands && <span className="absolute inset-y-0 left-1/2 -translate-x-1/2 w-px bg-(--text-quaternary)/45 group-hover/div:bg-(--accent) transition-colors" />}
						<span className="relative block w-1 h-9 rounded-full bg-(--text-quaternary)/55 group-hover/div:bg-(--accent) group-hover/div:h-14 transition-all duration-150" />
					</div>
				) : (
					<div
						key={`${d.key}-${d.start}`}
						role="separator"
						aria-orientation="horizontal"
						onPointerDown={e => startDrag(e, d)}
						onDoubleClick={resetRatios}
						className="group/div absolute z-35 flex items-center justify-center cursor-row-resize select-none"
						style={{
							top: `calc(${d.pos * 100}% - 5px)`,
							left: `${d.start * 100}%`,
							height: "10px",
							width: `${(d.end - d.start) * 100}%`,
						}}
					>
						{!islands && <span className="absolute inset-x-0 top-1/2 -translate-y-1/2 h-px bg-(--text-quaternary)/45 group-hover/div:bg-(--accent) transition-colors" />}
						<span className="relative block h-1 w-9 rounded-full bg-(--text-quaternary)/55 group-hover/div:bg-(--accent) group-hover/div:w-14 transition-all duration-150" />
					</div>
				),
			)}
			{dragAxis && <div className={`fixed inset-0 z-50 ${dragAxis === "v" ? "cursor-col-resize" : "cursor-row-resize"}`} />}
		</>
	);
});

const MergedTileSlot = memo(function MergedTileSlot({
	tab,
	active,
	compact,
	layout,
	onSelect,
	onClose,
}: {
	tab: TabProps;
	active: boolean;
	compact: boolean;
	layout: "list" | "row";
	onSelect: () => void;
	onClose: () => void;
}) {
	const { title, icon: iconNode } = useTabFace({ id: tab.id, title: tab.title, url: tab.url, icon: tab.icon }, compact ? "size-4 shrink-0 rounded-full object-cover" : "size-3.5 shrink-0");
	const { menuItems } = useTabMenu(tab.id, layout);
	const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
	const { ref: closeRef, placeholder: closeAttrs } = useHolyAttr({ title: "Close tab", "aria-label": "Close tab" });

	const handleAuxClick = (e: React.MouseEvent) => {
		if (e.button !== 1) return;
		e.preventDefault();
		e.stopPropagation();
		onClose();
	};
	const handleContextMenu = (e: React.MouseEvent) => {
		e.preventDefault();
		e.stopPropagation();
		setMenu({ x: e.clientX, y: e.clientY });
	};

	if (compact) {
		return (
			<>
				<div
					role="button"
					tabIndex={0}
					title={title}
					aria-label={title}
					data-tab-spot={tab.id}
					data-split-tab
					onMouseDown={e => {
						if (e.button === 1) e.preventDefault();
					}}
					onClick={e => {
						e.stopPropagation();
						onSelect();
					}}
					onKeyDown={e => {
						if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
						e.preventDefault();
						onSelect();
					}}
					onAuxClick={handleAuxClick}
					onContextMenu={handleContextMenu}
					className={`group/tile relative flex items-center justify-center size-7 rounded-full cursor-pointer duration-150 ${
						active ? "bg-(--accent-opaque) text-white" : "hover:bg-(--text-primary)/12 text-(--text-secondary)"
					}`}
				>
					<span className="flex items-center justify-center [&>svg]:size-4 [&>img]:size-4 [&>img]:rounded-full">{iconNode}</span>
					<button
						type="button"
						ref={closeRef}
						{...closeAttrs}
						onMouseDown={e => e.stopPropagation()}
						onClick={e => {
							e.stopPropagation();
							onClose();
						}}
						className="absolute top-0.5 right-0.5 z-10 flex size-3.5 items-center justify-center rounded-full bg-(--secondary) text-(--text-secondary) hover:bg-red-500/90 hover:text-white ring-1 ring-(--text-primary)/15 shadow-xs cursor-pointer opacity-0 scale-75 pointer-events-none group-hover/tile:opacity-100 group-hover/tile:scale-100 group-hover/tile:pointer-events-auto focus-visible:opacity-100 focus-visible:scale-100 focus-visible:pointer-events-auto transition-[opacity,scale,background-color,color] duration-150 hover:scale-110"
					>
						<XMarkIcon className="size-2.5 stroke-current stroke-[2.5] pointer-events-none" />
					</button>
				</div>
				{menu && <ContextMenu items={menuItems()} position={menu} onClose={() => setMenu(null)} />}
			</>
		);
	}

	return (
		<>
			<div
				role="button"
				tabIndex={0}
				draggable
				onDragStart={e => {
					e.dataTransfer.setData("text/tab-id", tab.id);
					try {
						e.dataTransfer.effectAllowed = "move";
					} catch {}
					usePanelsStore.getState().setDraggingTabId(tab.id);
				}}
				onDragEnd={() => usePanelsStore.getState().setDraggingTabId(null)}
				title={title}
				data-tab-spot={tab.id}
				data-split-tab
				onMouseDown={e => {
					if (e.button === 1) e.preventDefault();
				}}
				onClick={e => {
					e.stopPropagation();
					onSelect();
				}}
				onAuxClick={handleAuxClick}
				onContextMenu={handleContextMenu}
				onKeyDown={e => {
					if (e.key === "Enter" || e.key === " ") {
						e.preventDefault();
						onSelect();
					}
				}}
				className={`group/slot flex items-center gap-1.5 min-w-0 px-2 rounded-lg text-xs cursor-pointer duration-150 ${
					layout === "row" ? "h-7" : "py-1"
				} ${
					active ? "bg-(--secondary) text-(--text-primary) inset-shadow-(--inset-shadow-accent)" : "bg-(--secondary)/55 hover:bg-(--secondary) text-(--text-secondary) hover:text-(--text-primary)"
				}`}
			>
				<span className="flex items-center justify-center shrink-0 [&>svg]:size-3.5 [&>img]:size-3.5 [&>img]:rounded-xs">{iconNode}</span>
				<span className="flex-1 min-w-0 truncate font-semibold select-none">
					<HolyText text={title} ellipsis />
				</span>
				<button
					type="button"
					ref={closeRef}
					{...closeAttrs}
					onClick={e => {
						e.stopPropagation();
						onClose();
					}}
					className="opacity-0 group-hover/slot:opacity-100 focus-visible:opacity-100 flex items-center justify-center size-4 rounded text-(--text-tertiary) hover:text-(--text-primary) hover:bg-(--text-primary)/12 cursor-pointer shrink-0 duration-100"
				>
					<XMarkIcon className="size-3" />
				</button>
			</div>
			{menu && <ContextMenu items={menuItems()} position={menu} onClose={() => setMenu(null)} />}
		</>
	);
});

const MergedEmptySlot = memo(function MergedEmptySlot({
	compact,
	active,
	onSelect,
	onDismiss,
}: {
	compact: boolean;
	active: boolean;
	onSelect: () => void;
	onDismiss: () => void;
}) {
	const { ref: emptyRef, placeholder: emptyAttrs } = useHolyAttr({ title: "Choose a tab for this slot", "aria-label": "Choose a tab for this slot" });
	const { ref: closeRef, placeholder: closeAttrs } = useHolyAttr({ title: "Cancel empty slot", "aria-label": "Cancel empty slot" });

	if (compact) {
		return (
			<button
				type="button"
				ref={emptyRef}
				{...emptyAttrs}
				data-split-tab
				onClick={e => {
					e.stopPropagation();
					onSelect();
				}}
				className={`flex items-center justify-center size-7 rounded-full border border-dashed cursor-pointer duration-150 ${
					active ? "border-(--accent) bg-(--accent)/22 text-(--accent)" : "border-(--accent)/70 text-(--accent) hover:bg-(--accent)/15"
				}`}
			>
				<PlusIcon className="size-3.5" />
			</button>
		);
	}

	return (
		<div
			role="button"
			tabIndex={0}
			ref={emptyRef}
			{...emptyAttrs}
			data-split-tab
			onClick={e => {
				e.stopPropagation();
				onSelect();
			}}
			onKeyDown={e => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					onSelect();
				}
			}}
			className={`flex items-center gap-1.5 min-w-0 h-7 px-2 rounded-lg border border-dashed text-xs cursor-pointer duration-150 ${
				active ? "border-(--accent) bg-(--accent)/16 text-(--text-primary)" : "border-(--accent)/55 bg-(--accent)/8 hover:bg-(--accent)/14 text-(--text-secondary)"
			}`}
		>
			<PlusIcon className="size-3.5 shrink-0 text-(--accent)" />
			<span className="flex-1 min-w-0 truncate font-medium select-none">
				<HolyText text="Pick a tab…" ellipsis />
			</span>
			<button
				type="button"
				ref={closeRef}
				{...closeAttrs}
				onClick={e => {
					e.stopPropagation();
					onDismiss();
				}}
				className="flex items-center justify-center size-4 rounded text-(--text-tertiary) hover:text-(--text-primary) hover:bg-(--text-primary)/12 cursor-pointer shrink-0 duration-100"
			>
				<XMarkIcon className="size-3" />
			</button>
		</div>
	);
});

/** Combined split-tabs row for the side panel or horizontal tab strip (default `split-tab-display: "merged"`). */
export const MergedSplitRow = memo(function MergedSplitRow({
	split,
	tabs,
	currentTabId,
	orientation = "vertical",
	compact = false,
	topKey,
}: {
	split: SplitGroup;
	tabs: TabProps[];
	currentTabId: string | undefined;
	orientation?: "vertical" | "horizontal";
	compact?: boolean;
	topKey?: string;
}) {
	const setCurrentTab = useTabsStore(s => s.setCurrentTab);
	const closeTab = useTabsStore(s => s.closeTab);
	const unsplitGroup = useTabsStore(s => s.unsplitGroup);
	const dismissSplitSlot = useTabsStore(s => s.dismissSplitSlot);
	const activeEmptySlotId = usePanelsStore(s => s.activeEmptySlotId);
	const setActiveEmptySlotId = usePanelsStore(s => s.setActiveEmptySlotId);
	const draggingTabId = usePanelsStore(s => s.draggingTabId);
	const setDraggingTabId = usePanelsStore(s => s.setDraggingTabId);
	const setPendingSplitPlacement = usePanelsStore(s => s.setPendingSplitPlacement);
	const [dropOver, setDropOver] = useState(false);
	const { ref: untileRef, placeholder: untileAttrs } = useHolyAttr({ title: "Un-tile split group", "aria-label": "Un-tile split group" });

	const slotEntries = split.tabIds
		.map(id => (isEmptySplitSlot(id) ? ({ kind: "empty", id } as const) : (() => {
			const tab = tabs.find(t => t.id === id);
			return tab ? ({ kind: "tab", tab } as const) : null;
		})()))
		.filter((e): e is { kind: "empty"; id: string } | { kind: "tab"; tab: TabProps } => Boolean(e));
	const firstRealTab = slotEntries.find((e): e is { kind: "tab"; tab: TabProps } => e.kind === "tab")?.tab;
	if (slotEntries.length < 2 || !firstRealTab) return null;
	const isSplitActive = Boolean(currentTabId && split.tabIds.includes(currentTabId));

	const focusSplit = () => {
		setActiveEmptySlotId(null);
		if (!isSplitActive) setCurrentTab(firstRealTab.id);
	};

	const focusEmptySlot = (slotId: string) => {
		if (!isSplitActive) setCurrentTab(firstRealTab.id);
		setActiveEmptySlotId(slotId);
	};

	const canAcceptDrop = (tabId: string | null) => Boolean(tabId && !split.tabIds.includes(tabId));
	const dragHandlers = {
		onDragOver: (e: React.DragEvent) => {
			const incoming = draggingTabId;
			if (incoming && !canAcceptDrop(incoming)) return;
			e.preventDefault();
			e.stopPropagation();
			e.dataTransfer.dropEffect = "move";
			if (!dropOver) setDropOver(true);
		},
		onDragLeave: (e: React.DragEvent) => {
			if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropOver(false);
		},
		onDrop: (e: React.DragEvent) => {
			e.preventDefault();
			e.stopPropagation();
			setDropOver(false);
			const tabId = e.dataTransfer.getData("text/tab-id") || draggingTabId;
			setDraggingTabId(null);
			if (!canAcceptDrop(tabId) || !tabId) return;
			setActiveEmptySlotId(null);
			if (!isSplitActive) setCurrentTab(firstRealTab.id);
			setPendingSplitPlacement({ splitId: split.id, tabId });
		},
	};

	if (compact) {
		return (
			<div
				role="button"
				tabIndex={0}
				data-top-item={topKey}
				data-split-tab
				onClick={focusSplit}
				onKeyDown={e => {
					if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
					e.preventDefault();
					focusSplit();
				}}
				{...dragHandlers}
				className={`flex shrink-0 items-center gap-0.5 p-0.5 rounded-2xl cursor-pointer duration-150 ${orientation === "vertical" ? "flex-col" : "flex-row"} ${
					dropOver
						? "bg-(--accent)/30 inset-shadow-(--inset-shadow-accent) ring-2 ring-(--accent)"
						: isSplitActive
							? "bg-(--accent)/18 inset-shadow-(--inset-shadow-accent)"
							: "bg-(--text-primary)/10 hover:bg-(--text-primary)/14 inset-shadow-(--inset-shadow-secondary)"
				}`}
			>
				{slotEntries.map(entry =>
					entry.kind === "empty" ? (
						<MergedEmptySlot key={entry.id} compact active={activeEmptySlotId === entry.id} onSelect={() => focusEmptySlot(entry.id)} onDismiss={() => dismissSplitSlot(split.id, entry.id)} />
					) : (
						<MergedTileSlot
							key={entry.tab.id}
							tab={entry.tab}
							active={entry.tab.id === currentTabId}
							compact
							layout={orientation === "horizontal" ? "row" : "list"}
							onSelect={() => {
								setActiveEmptySlotId(null);
								setCurrentTab(entry.tab.id);
							}}
							onClose={() => closeTab(entry.tab.id)}
						/>
					),
				)}
			</div>
		);
	}

	if (orientation === "horizontal") {
		return (
			<div
				role="button"
				tabIndex={0}
				data-top-item={topKey}
				data-split-tab
				onClick={focusSplit}
				onKeyDown={e => {
					if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
					e.preventDefault();
					focusSplit();
				}}
				{...dragHandlers}
				className={`flex h-9 shrink-0 items-center gap-1 px-1.5 rounded-xl cursor-pointer duration-150 ${
					dropOver
						? "bg-(--accent)/28 inset-shadow-(--inset-shadow-accent) ring-2 ring-(--accent)"
						: isSplitActive
							? "bg-(--accent)/18 inset-shadow-(--inset-shadow-accent)"
							: "bg-(--text-primary)/10 hover:bg-(--text-primary)/14"
				}`}
			>
				<Squares2X2Icon className={`size-3.5 shrink-0 ${isSplitActive || dropOver ? "text-(--accent)" : "text-(--text-tertiary)"}`} />
				<div className="flex items-center gap-1 max-w-88">
					{slotEntries.map(entry => (
						<div key={entry.kind === "empty" ? entry.id : entry.tab.id} className="w-28 min-w-0">
							{entry.kind === "empty" ? (
								<MergedEmptySlot compact={false} active={activeEmptySlotId === entry.id} onSelect={() => focusEmptySlot(entry.id)} onDismiss={() => dismissSplitSlot(split.id, entry.id)} />
							) : (
								<MergedTileSlot
									tab={entry.tab}
									active={entry.tab.id === currentTabId}
									compact={false}
									layout="row"
									onSelect={() => {
										setActiveEmptySlotId(null);
										setCurrentTab(entry.tab.id);
									}}
									onClose={() => closeTab(entry.tab.id)}
								/>
							)}
						</div>
					))}
				</div>
				<button
					type="button"
					ref={untileRef}
					{...untileAttrs}
					onClick={e => {
						e.stopPropagation();
						unsplitGroup(split.id);
					}}
					className="flex items-center justify-center size-5 rounded-md text-(--text-tertiary) hover:text-(--text-primary) hover:bg-(--text-primary)/12 cursor-pointer shrink-0 duration-100"
				>
					<XMarkIcon className="size-3.5" />
				</button>
			</div>
		);
	}

	return (
		<div
			role="button"
			tabIndex={0}
			data-top-item={topKey}
			data-split-tab
			onClick={focusSplit}
			onKeyDown={e => {
				if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
				e.preventDefault();
				focusSplit();
			}}
			{...dragHandlers}
			className={`flex flex-col gap-1.5 w-full p-1.5 rounded-xl cursor-pointer duration-150 ${
				dropOver
					? "bg-(--accent)/26 inset-shadow-(--inset-shadow-accent) ring-2 ring-(--accent)"
					: isSplitActive
						? "bg-(--accent)/16 inset-shadow-(--inset-shadow-accent)"
						: "bg-(--text-primary)/8 hover:bg-(--text-primary)/12 inset-shadow-(--inset-shadow-secondary)"
			}`}
		>
			<div className="flex items-center justify-between gap-1 px-1">
				<span className="flex items-center gap-1.5 min-w-0 text-[11px] font-bold text-(--text-primary) select-none">
					<Squares2X2Icon className={`size-3.5 shrink-0 ${isSplitActive || dropOver ? "text-(--accent)" : "text-(--text-tertiary)"}`} />
					<HolyText text={dropOver ? "Drop to place in split" : "Split"} />
					{!dropOver && <span className="font-mono text-[10px] text-(--text-tertiary) tabular-nums">{slotEntries.length}</span>}
				</span>
				<button
					type="button"
					ref={untileRef}
					{...untileAttrs}
					onClick={e => {
						e.stopPropagation();
						unsplitGroup(split.id);
					}}
					className="px-1.5 py-0.5 rounded-md text-[10px] font-semibold text-(--text-tertiary) hover:text-(--text-primary) hover:bg-(--text-primary)/12 cursor-pointer duration-100"
				>
					<HolyText text="Un-tile" />
				</button>
			</div>
			<div className="grid grid-cols-2 gap-1">
				{slotEntries.map(entry =>
					entry.kind === "empty" ? (
						<MergedEmptySlot key={entry.id} compact={false} active={activeEmptySlotId === entry.id} onSelect={() => focusEmptySlot(entry.id)} onDismiss={() => dismissSplitSlot(split.id, entry.id)} />
					) : (
						<MergedTileSlot
							key={entry.tab.id}
							tab={entry.tab}
							active={entry.tab.id === currentTabId}
							compact={false}
							layout="list"
							onSelect={() => {
								setActiveEmptySlotId(null);
								setCurrentTab(entry.tab.id);
							}}
							onClose={() => closeTab(entry.tab.id)}
						/>
					),
				)}
			</div>
		</div>
	);
});

const PREVIEW_RADII = [10, 10, 0, 0];

const releasePreviewFrame = (frame: HTMLElement) => {
	for (const prop of ["transition", "transform", "transformOrigin", "clipPath", "zIndex", "pointerEvents", "opacity"] as const) {
		frame.style[prop] = "";
	}
};

const EmptySlotTabChoice = memo(function EmptySlotTabChoice({
	tab,
	asleep,
	onPick,
}: {
	tab: TabProps;
	asleep: boolean;
	onPick: () => void;
}) {
	const { title, icon: iconNode } = useTabFace({ id: tab.id, title: tab.title, url: tab.url, icon: tab.icon }, "size-3.5 shrink-0");
	const subtitle = (() => {
		const raw = tab.displayUrl || tab.url || "";
		if (!raw || raw === "about:newtab") return "";
		if (raw.startsWith("about:")) return raw;
		try {
			return new URL(raw).hostname.replace(/^www\./, "");
		} catch {
			return raw;
		}
	})();

	return (
		<button
			type="button"
			onClick={onPick}
			className="group/pick flex flex-col w-full rounded-xl overflow-hidden text-left bg-(--text-primary)/6 hover:bg-(--accent)/14 inset-shadow-(--inset-shadow-primary) hover:inset-shadow-(--inset-shadow-accent) cursor-pointer duration-150"
		>
			<div
				data-split-preview-slot={asleep ? undefined : tab.id}
				className="relative flex items-center justify-center w-full aspect-[16/10] bg-(--primary)/65 overflow-hidden"
			>
				{asleep ? (
					<div className="flex flex-col items-center gap-1 text-(--text-tertiary)">
						<MoonIcon className="size-5 opacity-70" />
						<span className="text-[10px] font-semibold">
							<HolyText text="Sleeping" />
						</span>
					</div>
				) : (
					<span className="flex items-center justify-center opacity-25 [&>svg]:size-6 [&>img]:size-6">{iconNode}</span>
				)}
			</div>
			<div className="flex items-center gap-2 px-2.5 py-1.5 min-w-0">
				<span className="flex items-center justify-center size-4 shrink-0 [&>svg]:size-3.5 [&>img]:size-3.5 [&>img]:rounded-xs">
					{iconNode}
				</span>
				<span className="flex flex-col min-w-0 flex-1">
					<span className="text-xs font-semibold text-(--text-primary) truncate">
						<HolyText text={title} ellipsis />
					</span>
					{subtitle && <span className="text-[10px] text-(--text-tertiary) truncate">{subtitle}</span>}
				</span>
			</div>
		</button>
	);
});

const QUICK_SPLIT_DESTINATIONS: { label: string; title: string; url: string; icon: React.ReactNode }[] = [
	{ label: "Games", title: "Games", url: "about:games", icon: <PlayIcon className="size-3.5" /> },
	{ label: "Music", title: "Fracital Music", url: "about:music", icon: <MusicalNoteIcon className="size-3.5" /> },
	{ label: "Files", title: "Files", url: "about:files", icon: <FolderIcon className="size-3.5" /> },
	{ label: "Studio", title: "Studio", url: "about:studio", icon: <CodeBracketIcon className="size-3.5" /> },
];

/** Interactive empty tile: when active shows live tab previews + tile-count/layout controls; when inactive stays compact until clicked or dropped onto. */
export const EmptySplitSlot = memo(function EmptySplitSlot({
	split,
	slotId,
	index,
	tabs,
	asleep,
	islands,
	rect,
	expanded,
	viewportRef,
	onActivate,
}: {
	split: SplitGroup;
	slotId: string;
	index: number;
	tabs: TabProps[];
	asleep: Record<string, true>;
	islands: boolean;
	rect: { x: number; y: number; w: number; h: number };
	expanded: boolean;
	viewportRef: React.RefObject<HTMLDivElement | null>;
	onActivate: () => void;
}) {
	const fillSplitSlot = useTabsStore(s => s.fillSplitSlot);
	const fillSplitSlotWithNewTab = useTabsStore(s => s.fillSplitSlotWithNewTab);
	const dropTabOnSplitSlot = useTabsStore(s => s.dropTabOnSplitSlot);
	const dismissSplitSlot = useTabsStore(s => s.dismissSplitSlot);
	const setSplitPreset = useTabsStore(s => s.setSplitPreset);
	const setSplitTileCount = useTabsStore(s => s.setSplitTileCount);
	const draggingTabId = usePanelsStore(s => s.draggingTabId);
	const setDraggingTabId = usePanelsStore(s => s.setDraggingTabId);
	const [query, setQuery] = useState("");
	const [dragOver, setDragOver] = useState(false);
	const rootRef = useRef<HTMLDivElement>(null);
	const scrollRef = useRef<HTMLDivElement>(null);
	const { ref: closeRef, placeholder: closeAttrs } = useHolyAttr({ title: "Remove empty tile", "aria-label": "Remove empty tile" });
	const { ref: filterRef, placeholder: filterAttrs } = useHolyAttr({ placeholder: "Filter open tabs…", "aria-label": "Filter open tabs" });

	const availableTabs = tabs.filter(t => !split.tabIds.includes(t.id));
	const trimmed = query.trim().toLowerCase();
	const filteredTabs = trimmed
		? availableTabs.filter(t => (t.title || "").toLowerCase().includes(trimmed) || (t.displayUrl || t.url || "").toLowerCase().includes(trimmed))
		: availableTabs;

	useEffect(() => {
		if (!expanded) return;
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") dismissSplitSlot(split.id, slotId);
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [expanded, dismissSplitSlot, split.id, slotId]);

	// Position live miniature previews of open candidate tabs over their [data-split-preview-slot] cards (same zero-reload technique as TabView).
	const candidateKey = availableTabs.map(t => `${t.id}:${asleep[t.id] ? 1 : 0}`).join(",");
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-place live previews whenever tile geometry, filter, or candidate list changes.
	useLayoutEffect(() => {
		const content = viewportRef.current;
		const root = rootRef.current;
		const scroller = scrollRef.current;
		if (!expanded || !content || !root || !scroller) return;

		const touched = new Set<HTMLElement>();
		const candidateIds = new Set(availableTabs.filter(t => !asleep[t.id]).map(t => t.id));

		const place = () => {
			const area = content.getBoundingClientRect();
			const view = scroller.getBoundingClientRect();
			if (area.width < 1 || area.height < 1) return;
			const frames = content.querySelectorAll<HTMLElement>(":scope > [data-tab-frame]");
			for (const frame of frames) {
				const fid = frame.dataset.tabFrame ?? "";
				if (!candidateIds.has(fid)) continue;
				touched.add(frame);
				const slot = root.querySelector<HTMLElement>(`[data-split-preview-slot="${CSS.escape(fid)}"]`);
				frame.style.transition = "none";
				frame.style.transformOrigin = "0 0";
				frame.style.zIndex = "22";
				frame.style.pointerEvents = "none";
				const r = slot?.getBoundingClientRect();
				const top = Math.max(r?.top ?? 0, view.top);
				const bottom = Math.min(r?.bottom ?? 0, view.bottom);
				const left = Math.max(r?.left ?? 0, view.left);
				const right = Math.min(r?.right ?? 0, view.right);
				if (!r || !slot || dragOver || bottom <= top || right <= left) {
					frame.style.opacity = "0";
					frame.style.clipPath = "inset(50%)";
					continue;
				}
				const scale = Math.max(r.width / area.width, r.height / area.height);
				const x = r.left + (r.width - area.width * scale) / 2;
				const y = r.top;
				frame.style.opacity = "1";
				frame.style.transform = `translate(${x - area.left}px, ${y - area.top}px) scale(${scale})`;
				const inset = [(top - y) / scale, area.width - (right - x) / scale, area.height - (bottom - y) / scale, (left - x) / scale];
				const radii = PREVIEW_RADII.map(px => `${px / scale}px`).join(" ");
				frame.style.clipPath = `inset(${inset.map(v => `${v}px`).join(" ")} round ${radii})`;
			}
		};

		place();
		let raf = 0;
		const follow = () => {
			cancelAnimationFrame(raf);
			raf = requestAnimationFrame(place);
		};
		scroller.addEventListener("scroll", follow, { passive: true });
		const ro = new ResizeObserver(follow);
		ro.observe(content);
		ro.observe(root);
		ro.observe(scroller);
		return () => {
			cancelAnimationFrame(raf);
			scroller.removeEventListener("scroll", follow);
			ro.disconnect();
			for (const frame of touched) releasePreviewFrame(frame);
		};
	}, [expanded, candidateKey, query, dragOver, rect.x, rect.y, rect.w, rect.h, split.preset, split.tabIds.length]);

	const handleDragOver = (e: React.DragEvent) => {
		e.preventDefault();
		e.dataTransfer.dropEffect = "move";
		if (!dragOver) setDragOver(true);
	};
	const handleDragLeave = (e: React.DragEvent) => {
		if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false);
	};
	const handleDrop = (e: React.DragEvent) => {
		e.preventDefault();
		e.stopPropagation();
		setDragOver(false);
		const tabId = e.dataTransfer.getData("text/tab-id") || draggingTabId;
		setDraggingTabId(null);
		if (tabId) dropTabOnSplitSlot(split.id, index, tabId);
	};
	const isMovingWithinSplit = Boolean(draggingTabId && split.tabIds.includes(draggingTabId));

	const tileCount = (split.tabIds.length >= 4 ? 4 : split.tabIds.length === 3 ? 3 : 2) as 2 | 3 | 4;
	const presets = SPLIT_PRESETS_BY_COUNT[tileCount];

	const borderOverlay = islands ? (
		<div
			aria-hidden="true"
			className={`pointer-events-none absolute inset-0 z-25 rounded-2xl border-2 border-dashed duration-150 ${
				dragOver ? "border-(--accent) bg-(--accent)/10" : expanded ? "border-(--accent)/65" : "border-(--text-quaternary)/45"
			}`}
		/>
	) : (
		<>
			{rect.x + rect.w < 0.999 && <div aria-hidden="true" className="pointer-events-none absolute inset-y-0 right-0 z-15 w-px bg-(--text-quaternary)/40" />}
			{rect.y + rect.h < 0.999 && <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 z-15 h-px bg-(--text-quaternary)/40" />}
			{(expanded || dragOver) && <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 z-25 h-0.5 bg-(--accent)" />}
		</>
	);

	if (!expanded) {
		return (
			<div
				ref={rootRef}
				role="button"
				tabIndex={0}
				onClick={onActivate}
				onKeyDown={e => {
					if (e.key === "Enter" || e.key === " ") {
						e.preventDefault();
						onActivate();
					}
				}}
				onDragOver={handleDragOver}
				onDragLeave={handleDragLeave}
				onDrop={handleDrop}
				className="group/empty relative flex flex-col items-center justify-center w-full h-full p-4 bg-(--secondary) hover:bg-(--accent)/6 cursor-pointer select-none duration-150"
			>
				<button
					type="button"
					ref={closeRef}
					{...closeAttrs}
					onClick={e => {
						e.stopPropagation();
						dismissSplitSlot(split.id, slotId);
					}}
					className="absolute top-3 right-3 z-20 flex items-center justify-center size-7 rounded-full bg-(--text-primary)/8 hover:bg-(--text-primary)/16 text-(--text-secondary) hover:text-(--text-primary) cursor-pointer duration-150"
				>
					<XMarkIcon className="size-4" />
				</button>

				<div className="flex flex-col items-center gap-2 text-center">
					<div
						className={`flex items-center justify-center size-12 rounded-2xl duration-150 ${
							dragOver
								? "bg-(--accent) text-white scale-110"
								: "bg-(--accent)/12 text-(--accent) group-hover/empty:bg-(--accent)/20 group-hover/empty:scale-105 inset-shadow-(--inset-shadow-accent)"
						}`}
					>
						<PlusIcon className="size-6" />
					</div>
					<span className="text-xs font-mono text-(--text-tertiary) tabular-nums">
						<HolyText text={`Tile ${index + 1}`} />
					</span>
					<p className="text-sm font-semibold text-(--text-primary)">
						<HolyText text={dragOver ? (isMovingWithinSplit ? "Move tab to this tile" : "Drop tab to fill this tile") : "Click to choose a tab"} />
					</p>
					{!dragOver && (
						<p className="text-xs text-(--text-tertiary)">
							<HolyText text="or drag a tab or tile pill here" />
						</p>
					)}
				</div>
				{borderOverlay}
			</div>
		);
	}

	return (
		<div
			ref={rootRef}
			onDragOver={handleDragOver}
			onDragLeave={handleDragLeave}
			onDrop={handleDrop}
			className="relative flex flex-col w-full h-full bg-(--secondary) overflow-hidden"
		>
			{/* Compact top bar: tile label, tile count (2/3/4), layout presets, and dismiss */}
			<div className="flex flex-col gap-2 shrink-0 px-4 pt-3.5 pb-2.5 border-b border-(--text-quaternary)/25">
				<div className="flex items-center justify-between gap-2">
					<div className="flex items-center gap-2 min-w-0">
						<span className="flex items-center justify-center size-7 rounded-xl bg-(--accent)/15 text-(--accent) shrink-0">
							<Squares2X2Icon className="size-4" />
						</span>
						<div className="flex flex-col min-w-0">
							<span className="text-sm font-bold text-(--text-primary) truncate">
								<HolyText text="Choose a tab for this tile" />
							</span>
							<span className="text-[11px] text-(--text-tertiary) truncate">
								<HolyText text={`Tile ${index + 1} of ${split.tabIds.length}`} />
							</span>
						</div>
					</div>
					<button
						type="button"
						ref={closeRef}
						{...closeAttrs}
						onClick={() => dismissSplitSlot(split.id, slotId)}
						className="flex items-center justify-center size-7 rounded-full bg-(--text-primary)/8 hover:bg-(--text-primary)/16 text-(--text-secondary) hover:text-(--text-primary) cursor-pointer shrink-0 duration-150"
					>
						<XMarkIcon className="size-4" />
					</button>
				</div>

				{/* Tile count & layout selector right inside the same menu */}
				<div className="flex flex-wrap items-center gap-1.5">
					<div className="flex items-center gap-0.5 p-0.5 rounded-full bg-(--text-primary)/8">
						{([2, 3, 4] as const).map(n => (
							<button
								key={n}
								type="button"
								onClick={() => setSplitTileCount(split.id, n)}
								className={`px-2.5 py-0.5 rounded-full text-xs font-semibold cursor-pointer duration-150 ${
									tileCount === n
										? "bg-(--accent-opaque) text-white"
										: "text-(--text-secondary) hover:text-(--text-primary)"
								}`}
							>
								<HolyText text={`${n} Tiles`} />
							</button>
						))}
					</div>
					<div className="flex flex-wrap items-center gap-1">
						{presets.map(p => (
							<button
								key={p.id}
								type="button"
								onClick={() => setSplitPreset(split.id, p.id)}
								className={`px-2 py-0.5 rounded-full text-[11px] font-semibold cursor-pointer duration-150 ${
									split.preset === p.id
										? "bg-(--accent)/18 text-(--text-primary) inset-shadow-(--inset-shadow-accent)"
										: "bg-(--text-primary)/6 text-(--text-secondary) hover:text-(--text-primary)"
								}`}
							>
								<HolyText text={p.label} />
							</button>
						))}
					</div>
				</div>
			</div>

			{/* Scrollable open tabs grid with live small page previews */}
			<div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto px-4 py-3">
				{availableTabs.length > 0 ? (
					<div className="flex flex-col gap-2.5">
						<div className="flex items-center justify-between gap-2">
							<span className="text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary)">
								<HolyText text="Open tabs" />
							</span>
							{availableTabs.length > 6 && (
								<input
									ref={filterRef}
									{...filterAttrs}
									type="text"
									value={query}
									onChange={e => setQuery(e.target.value)}
									className="w-40 px-2.5 py-1 rounded-lg bg-(--text-primary)/8 text-xs text-(--text-primary) placeholder:text-(--text-tertiary) outline-none focus:inset-shadow-(--inset-shadow-accent)"
								/>
							)}
						</div>
						{filteredTabs.length > 0 ? (
							<div className="grid grid-cols-[repeat(auto-fill,minmax(148px,1fr))] gap-2.5">
								{filteredTabs.map(tab => (
									<EmptySlotTabChoice
										key={tab.id}
										tab={tab}
										asleep={Boolean(asleep[tab.id])}
										onPick={() => fillSplitSlot(split.id, slotId, tab.id)}
									/>
								))}
							</div>
						) : (
							<div className="py-4 text-xs text-center text-(--text-tertiary)">
								<HolyText text="No matching open tabs" />
							</div>
						)}
					</div>
				) : (
					<div className="flex flex-col items-center justify-center py-6 text-center gap-1 text-(--text-tertiary)">
						<span className="text-xs font-semibold text-(--text-secondary)">
							<HolyText text="No other open tabs yet" />
						</span>
						<span className="text-[11px]">
							<HolyText text="Open a new tab below or drag a tab here." />
						</span>
					</div>
				)}
			</div>

			{/* Footer: New Tab + quick pages + drag tip */}
			<div className="flex flex-col gap-2 shrink-0 px-4 py-3 border-t border-(--text-quaternary)/25 bg-(--secondary)">
				<div className="flex flex-wrap items-center gap-1.5">
					<button
						type="button"
						onClick={() => fillSplitSlotWithNewTab(split.id, slotId)}
						className="flex items-center justify-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-(--accent-opaque) text-white text-xs font-semibold hover:brightness-110 cursor-pointer duration-150"
					>
						<PlusIcon className="size-4" />
						<HolyText text="New Tab" />
					</button>
					{QUICK_SPLIT_DESTINATIONS.map(dest => (
						<button
							key={dest.url}
							type="button"
							onClick={() => fillSplitSlotWithNewTab(split.id, slotId, { title: dest.title, url: dest.url, icon: dest.icon })}
							className="flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-xl bg-(--text-primary)/8 hover:bg-(--text-primary)/14 text-xs font-semibold text-(--text-secondary) hover:text-(--text-primary) cursor-pointer duration-150"
						>
							{dest.icon}
							<HolyText text={dest.label} />
						</button>
					))}
				</div>
				<span className="text-[11px] text-(--text-tertiary)">
					<HolyText text="Tip: drag any tab or tile pill into any panel." />
				</span>
			</div>

			{dragOver && (
				<div className="pointer-events-none absolute inset-0 z-35 flex flex-col items-center justify-center gap-2 bg-(--secondary)/85 backdrop-blur-xs">
					<div className="flex items-center justify-center size-12 rounded-2xl bg-(--accent) text-white">
						<PlusIcon className="size-6" />
					</div>
					<span className="text-sm font-bold text-(--text-primary)">
						<HolyText text={isMovingWithinSplit ? `Move to Tile ${index + 1}` : `Drop to fill Tile ${index + 1}`} />
					</span>
				</div>
			)}

			{borderOverlay}
		</div>
	);
});

/** Compact top-center tile switcher shown on narrow screens (<768px) where split panes fall back to single-pane view. */
export const NarrowSplitSwitcher = memo(function NarrowSplitSwitcher({
	split,
	tabs,
	currentTabId,
}: {
	split: SplitGroup;
	tabs: TabProps[];
	currentTabId: string | undefined;
}) {
	const setCurrentTab = useTabsStore(s => s.setCurrentTab);
	const memberTabs = split.tabIds.map(id => tabs.find(t => t.id === id)).filter((t): t is TabProps => Boolean(t));
	if (memberTabs.length < 2) return null;

	return (
		<div className="absolute top-2 left-1/2 -translate-x-1/2 z-30 flex items-center gap-1 p-1 rounded-full bg-(--secondary)/95 backdrop-blur-md shadow-lg inset-shadow-(--inset-shadow-primary)">
			{memberTabs.map((tab, idx) => (
				<NarrowSplitChip key={tab.id} tab={tab} index={idx} active={tab.id === currentTabId} onSelect={() => setCurrentTab(tab.id)} />
			))}
		</div>
	);
});

const NarrowSplitChip = memo(function NarrowSplitChip({
	tab,
	index,
	active,
	onSelect,
}: {
	tab: TabProps;
	index: number;
	active: boolean;
	onSelect: () => void;
}) {
	const { title, icon: iconNode } = useTabFace({ id: tab.id, title: tab.title, url: tab.url, icon: tab.icon }, "size-3.5 shrink-0");
	return (
		<button
			type="button"
			title={title}
			onClick={onSelect}
			className={`flex items-center gap-1 px-2 py-0.5 rounded-full text-xs cursor-pointer duration-150 ${
				active ? "bg-(--accent-opaque) text-white font-semibold" : "text-(--text-secondary) hover:text-(--text-primary) hover:bg-(--text-primary)/10"
			}`}
		>
			<span className="flex items-center justify-center [&>svg]:size-3.5 [&>img]:size-3.5 [&>img]:rounded-xs">{iconNode}</span>
			<span className="max-w-20 truncate">{title || index + 1}</span>
		</button>
	);
});

/** Drop overlay mounted over filled tiles only while a tab drag is active so iframes never swallow drops. */
export const FilledTileDropOverlay = memo(function FilledTileDropOverlay({
	splitId,
	slotIndex,
	tabId,
	islands,
	isSwap,
}: {
	splitId: string;
	slotIndex: number;
	tabId: string;
	islands: boolean;
	isSwap: boolean;
}) {
	const dropTabOnSplitSlot = useTabsStore(s => s.dropTabOnSplitSlot);
	const draggingTabId = usePanelsStore(s => s.draggingTabId);
	const setDraggingTabId = usePanelsStore(s => s.setDraggingTabId);
	const [over, setOver] = useState(false);

	if (!draggingTabId || draggingTabId === tabId) return null;

	return (
		<div
			onDragOver={e => {
				e.preventDefault();
				e.dataTransfer.dropEffect = "move";
				if (!over) setOver(true);
			}}
			onDragLeave={e => {
				if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false);
			}}
			onDrop={e => {
				e.preventDefault();
				e.stopPropagation();
				setOver(false);
				const draggedId = e.dataTransfer.getData("text/tab-id") || draggingTabId;
				setDraggingTabId(null);
				if (draggedId) dropTabOnSplitSlot(splitId, slotIndex, draggedId);
			}}
			className={`absolute inset-0 z-35 flex flex-col items-center justify-center gap-1.5 duration-150 ${
				islands ? "rounded-2xl" : ""
			} ${over ? "bg-(--accent)/22 backdrop-blur-[2px] border-2 border-dashed border-(--accent)" : "bg-(--secondary)/30 border-2 border-dashed border-(--accent)/35"}`}
		>
			<span className={`px-3 py-1.5 rounded-full text-xs font-bold shadow-md duration-150 ${over ? "bg-(--accent-opaque) text-white scale-105" : "bg-(--secondary)/90 text-(--text-primary)"}`}>
				<HolyText text={isSwap ? `Swap with Tile ${slotIndex + 1}` : `Drop to replace Tile ${slotIndex + 1}`} />
			</span>
		</div>
	);
});

/** Interactive overlay over the split viewport when a non-grouped tab is dropped onto a split group, asking where to place it. */
export const SplitPlacementOverlay = memo(function SplitPlacementOverlay({
	split,
	tab,
	tabs,
	rects,
	islands,
	onClose,
}: {
	split: SplitGroup;
	tab: TabProps;
	tabs: TabProps[];
	rects: SplitRect[];
	islands: boolean;
	onClose: () => void;
}) {
	const { title, icon } = useTabFace({ id: tab.id, title: tab.title, url: tab.url, icon: tab.icon }, "size-4 shrink-0");
	const dropTabOnSplitSlot = useTabsStore(s => s.dropTabOnSplitSlot);
	const splitTabs = useTabsStore(s => s.splitTabs);
	const { ref: cancelRef, placeholder: cancelAttrs } = useHolyAttr({ title: "Cancel placement", "aria-label": "Cancel placement" });

	useEffect(() => {
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") onClose();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [onClose]);

	const anchorTabId = split.tabIds.find(id => !isEmptySplitSlot(id));
	const canAddNewTile = split.tabIds.length < MAX_SPLIT_TILES && !split.tabIds.some(isEmptySplitSlot) && Boolean(anchorTabId);

	return (
		<div className="absolute inset-0 z-40 pointer-events-auto">
			{/* Top floating prompt bar */}
			<div className="absolute top-3 left-1/2 -translate-x-1/2 z-20 flex flex-wrap items-center justify-center gap-2 max-w-[calc(100%-2rem)] px-3.5 py-2 rounded-2xl bg-(--secondary)/95 backdrop-blur-md shadow-xl inset-shadow-(--inset-shadow-accent)">
				<span className="flex items-center justify-center size-5 shrink-0 [&>svg]:size-4 [&>img]:size-4 [&>img]:rounded-xs">{icon}</span>
				<span className="text-xs font-semibold text-(--text-primary) max-w-44 truncate">
					<HolyText text={title} ellipsis />
				</span>
				<span className="text-xs text-(--text-secondary)">
					<HolyText text="— pick a tile" />
				</span>
				{canAddNewTile && anchorTabId && (
					<button
						type="button"
						onClick={() => {
							splitTabs(anchorTabId, tab.id);
							onClose();
						}}
						className="flex items-center gap-1 px-2.5 py-1 rounded-full bg-(--accent-opaque) text-white text-xs font-semibold hover:brightness-110 cursor-pointer duration-150"
					>
						<PlusIcon className="size-3.5" />
						<HolyText text={`Add as Tile ${split.tabIds.length + 1}`} />
					</button>
				)}
				<button
					type="button"
					ref={cancelRef}
					{...cancelAttrs}
					onClick={onClose}
					className="flex items-center justify-center size-6 rounded-full bg-(--text-primary)/10 hover:bg-(--text-primary)/20 text-(--text-secondary) hover:text-(--text-primary) cursor-pointer duration-150"
				>
					<XMarkIcon className="size-3.5" />
				</button>
			</div>

			{/* Per-tile placement choices aligned directly over each existing slot */}
			{split.tabIds.map((slotId, idx) => {
				const r = rects[idx];
				if (!r) return null;
				const empty = isEmptySplitSlot(slotId);
				const existingTab = empty ? null : tabs.find(t => t.id === slotId);
				const gap = islands ? 10 : 0;
				const padL = r.x > 0.001 ? gap / 2 : 0;
				const padR = r.x + r.w < 0.999 ? gap / 2 : 0;
				const padT = r.y > 0.001 ? gap / 2 : 0;
				const padB = r.y + r.h < 0.999 ? gap / 2 : 0;
				const style: React.CSSProperties = islands
					? {
							left: `calc(${r.x * 100}% + ${padL}px)`,
							top: `calc(${r.y * 100}% + ${padT}px)`,
							width: `calc(${r.w * 100}% - ${padL + padR}px)`,
							height: `calc(${r.h * 100}% - ${padT + padB}px)`,
						}
					: {
							left: `${r.x * 100}%`,
							top: `${r.y * 100}%`,
							width: `${r.w * 100}%`,
							height: `${r.h * 100}%`,
						};

				return (
					<button
						key={slotId}
						type="button"
						style={style}
						onClick={() => {
							dropTabOnSplitSlot(split.id, idx, tab.id);
							onClose();
						}}
						className={`group/place absolute flex flex-col items-center justify-center gap-1.5 p-4 bg-(--secondary)/55 hover:bg-(--accent)/22 backdrop-blur-[2px] border-2 border-dashed border-(--accent)/55 hover:border-(--accent) cursor-pointer duration-150 ${
							islands ? "rounded-2xl" : ""
						}`}
					>
						<span className="px-3.5 py-1.5 rounded-full bg-(--secondary)/95 group-hover/place:bg-(--accent-opaque) text-(--text-primary) group-hover/place:text-white text-xs font-bold shadow-md duration-150">
							<HolyText text={empty ? `Fill Tile ${idx + 1}` : `Replace Tile ${idx + 1}`} />
						</span>
						{existingTab && (
							<span className="max-w-44 truncate px-2 py-0.5 rounded-full bg-(--secondary)/85 text-[11px] font-medium text-(--text-secondary)">
								<HolyText text={existingTab.title || existingTab.displayUrl || "Tab"} ellipsis />
							</span>
						)}
					</button>
				);
			})}
		</div>
	);
});

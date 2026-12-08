import { ChevronDownIcon, ChevronUpIcon, LockClosedIcon, LockOpenIcon } from "@heroicons/react/24/solid";
import { type ReactNode, type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useHolyAttr } from "../libs/holy-attr";
import { reducedMotion } from "../libs/motion";
import { BarHoldContext, BarOpenHandle, BarSettingsMenu, useCollapsibleBar, useHoldBar, useHoverReveal } from "./CollapsibleBar";

/**
 * A bar icon button whose label is obfuscated (it's also the button's only accessible name). `quiet` drops its
 * hover and active backgrounds (the icon moves instead, styled by the caller through group-hover). `shape` replaces its
 * padding and rounding (the halves of a split button); `expanded` makes it a menu's button.
 */
export const GameBarButton = ({
	label,
	onClick,
	onContextMenu,
	active,
	expanded,
	quiet,
	shape = "p-2 rounded-lg",
	children,
	dark,
	className = "",
}: {
	label: string;
	onClick: () => void;
	onContextMenu?: React.MouseEventHandler;
	active?: boolean;
	expanded?: boolean;
	quiet?: boolean;
	shape?: string;
	children: ReactNode;
	dark: boolean;
	className?: string;
}) => {
	const { ref, placeholder } = useHolyAttr({ title: label, "aria-label": label });
	return (
		<button
			type="button"
			ref={ref}
			{...placeholder}
			aria-pressed={expanded === undefined ? active : undefined}
			aria-haspopup={expanded === undefined ? undefined : "dialog"}
			aria-expanded={expanded}
			onClick={onClick}
			onContextMenu={onContextMenu}
			className={`group flex shrink-0 items-center justify-center ${shape} text-(--text-primary) cursor-pointer duration-150 ${quiet ? "" : `${active ? (dark ? "bg-[#ffffff22]" : "bg-[#00000018]") : ""} ${dark ? "hover:bg-[#ffffff18]" : "hover:bg-[#00000012]"}`} ${className}`}
		>
			{children}
		</button>
	);
};

/** Dropdown popover anchored inside the GameStage bar; holds an auto-hiding floating HUD open while visible. */
export const GameBarPopover = ({
	open,
	onClose,
	trigger,
	align = "right",
	widthClass = "w-56",
	dark,
	children,
}: {
	open: boolean;
	onClose: () => void;
	trigger: ReactNode;
	align?: "left" | "right";
	widthClass?: string;
	dark: boolean;
	children: ReactNode;
}) => {
	const wrapRef = useRef<HTMLDivElement>(null);
	useHoldBar(open);

	useEffect(() => {
		if (!open) return;
		const onDown = (e: PointerEvent) => {
			if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) onClose();
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") onClose();
		};
		window.addEventListener("pointerdown", onDown, true);
		window.addEventListener("keydown", onKey);
		return () => {
			window.removeEventListener("pointerdown", onDown, true);
			window.removeEventListener("keydown", onKey);
		};
	}, [open, onClose]);

	return (
		<div ref={wrapRef} className="relative flex items-center">
			{trigger}
			{open && (
				<div
					role="dialog"
					className={`absolute top-full mt-4 z-40 ${align === "right" ? "right-0" : "left-0"} ${widthClass} p-3 rounded-xl shadow-[0_14px_38px_#00000068] backdrop-blur-md ${
						dark ? "bg-(--secondary)/96 border border-[#ffffff1a]" : "bg-(--secondary)/96 border border-[#00000018]"
					}`}
				>
					{children}
				</div>
			)}
		</div>
	);
};

interface GameStageProps {
	/** The fullscreen target: the bar and the game together. */
	containerRef: RefObject<HTMLDivElement | null>;
	/** Controls shown on the left of the bar (back, title). */
	barStart: ReactNode;
	/** Controls shown on the right of the bar (restart, screenshot, volume, display, fullscreen, details). */
	barEnd: ReactNode;
	/** Optional floating overlays inside the game viewport (save conflict banner, action toasts). */
	overlay?: ReactNode;
	/** Optional blurred artwork rendered behind letterboxed areas when ambient backdrop is enabled. */
	ambientArtwork?: string;
	dark: boolean;
	fullscreen: boolean;
	children: ReactNode;
}

/**
 * The game with its single always-mounted collapsible control bar:
 * - Locked/pinned (`inFlow`): docked full-width on top above the game viewport.
 * - Unlocked (`autoHide`): morphs smoothly into a centered translucent floating HUD pill over the game,
 *   gliding smoothly in on hover and gliding out when the pointer moves away.
 */
export const GameStage = ({ containerRef, barStart, barEnd, overlay, ambientArtwork, dark, fullscreen, children }: GameStageProps) => {
	const bar = useCollapsibleBar("gamesBar");
	const barRef = useRef<HTMLDivElement>(null);
	const [barHeight, setBarHeight] = useState(46);
	const lastWidthRef = useRef<number | null>(null);
	const prevInFlowRef = useRef(bar.inFlow);
	const widthTimerRef = useRef<number>(0);
	const { ref: revealHintRef, placeholder: revealHintAttrs } = useHolyAttr({ title: "Show game controls", "aria-label": "Show game controls" });

	useHoverReveal({
		enabled: bar.autoHide,
		threshold: bar.threshold,
		target: () => containerRef.current,
		frames: () => containerRef.current,
		edge: () => containerRef.current?.getBoundingClientRect().top ?? 0,
		bar: () => barRef.current,
		revealed: bar.revealed,
		held: bar.held,
		setRevealed: bar.setRevealed,
	});

	// Track the bar's rendered height for the docked top spacer, and remember its last width for FLIP morphing on lock/unlock.
	useEffect(() => {
		const el = barRef.current;
		if (!el) return;
		const measure = () => {
			const rect = el.getBoundingClientRect();
			if (rect.height > 0) setBarHeight(Math.round(rect.height));
			if (rect.width > 0 && !el.style.width) lastWidthRef.current = rect.width;
		};
		measure();
		const ro = new ResizeObserver(measure);
		ro.observe(el);
		return () => {
			ro.disconnect();
			window.clearTimeout(widthTimerRef.current);
		};
	}, []);

	// FLIP width animation so toggling between full-width docked bar and centered floating pill morphs smoothly.
	useLayoutEffect(() => {
		const el = barRef.current;
		const changed = prevInFlowRef.current !== bar.inFlow;
		prevInFlowRef.current = bar.inFlow;
		if (!el || !changed || reducedMotion()) return;

		const fromWidth = lastWidthRef.current;
		window.clearTimeout(widthTimerRef.current);
		el.style.transition = "none";
		el.style.width = "";
		const toWidth = el.getBoundingClientRect().width;
		if (!fromWidth || !toWidth || Math.abs(fromWidth - toWidth) < 2) {
			el.style.transition = "";
			lastWidthRef.current = toWidth || fromWidth;
			return;
		}
		el.style.width = `${fromWidth}px`;
		void el.offsetWidth;
		el.style.transition = "";
		el.style.width = `${toWidth}px`;
		lastWidthRef.current = toWidth;
		widthTimerRef.current = window.setTimeout(() => {
			if (barRef.current) barRef.current.style.width = "";
		}, 270);
	}, [bar.inFlow]);

	const floating = !bar.inFlow;
	const barVisible = bar.inFlow || bar.shown;

	const surfaceClass = floating
		? `w-fit max-w-[calc(100%-1rem)] rounded-full px-2.5 py-1.5 backdrop-blur-md shadow-[0_12px_34px_#00000068] ${
				dark ? "bg-(--secondary)/92 border border-[#ffffff1c]" : "bg-(--secondary)/94 border border-[#00000016]"
			}`
		: `w-full rounded-xl px-2 py-1.5 shadow-none ${
				dark ? "bg-[#ffffff10] border border-[#ffffff10]" : "bg-[#0000000d] border border-[#00000010]"
			}`;

	const topPosClass = bar.inFlow ? (fullscreen ? "top-2" : "top-0") : fullscreen ? "top-4.5" : "top-2.5";

	return (
		<div ref={containerRef} className={`relative flex flex-1 flex-col min-h-0 overflow-clip ${fullscreen ? "bg-(--primary) p-2" : ""}`}>
			{/* Smoothly reserves top space while the bar is locked in flow, collapsing cleanly when unlocked to float. */}
			<div
				aria-hidden="true"
				className="shrink-0 transition-[height,margin] duration-250 ease-[cubic-bezier(0.22,1,0.36,1)]"
				style={{ height: bar.inFlow ? barHeight : 0, marginBottom: bar.inFlow ? 8 : 0 }}
			/>

			{/* Single always-mounted bar: morphs smoothly between docked top bar and floating HUD pill, and slides smoothly in/out. */}
			<BarHoldContext.Provider value={bar.hold}>
				<div
					aria-hidden={!barVisible}
					inert={!barVisible}
					className={`pointer-events-none absolute ${fullscreen ? "inset-x-2" : "inset-x-0"} ${topPosClass} z-30 flex justify-center will-change-[translate,scale,opacity] transition-[top,transform,translate,scale,opacity] duration-250 ease-[cubic-bezier(0.22,1,0.36,1)] ${
						barVisible ? "translate-y-0 scale-100 opacity-100" : "-translate-y-[calc(100%+1.5rem)] scale-[0.95] opacity-0"
					}`}
				>
					<div
						ref={barRef}
						className={`flex items-center justify-between gap-2 transition-[width,border-radius,padding,background-color,box-shadow,border-color] duration-250 ease-[cubic-bezier(0.22,1,0.36,1)] ${
							barVisible ? "pointer-events-auto" : "pointer-events-none"
						} ${surfaceClass}`}
					>
						<div className="flex min-w-0 items-center gap-2">{barStart}</div>
						<div className="flex shrink-0 items-center gap-1">
							{barEnd}
							<span className={`mx-1 h-5 w-px ${dark ? "bg-[#ffffff22]" : "bg-[#00000022]"}`} />
							<BarSettingsMenu
								bar={bar}
								dark={dark}
								title="Game bar"
								trigger={(toggle, open) => {
									const openMenu = (e: React.MouseEvent) => {
										e.preventDefault();
										toggle();
									};
									return (
										<div className={`flex items-center ${floating ? "rounded-full" : "rounded-lg"} duration-150 ${open ? (dark ? "bg-[#ffffff18]" : "bg-[#00000012]") : ""}`}>
											{bar.mode === "hover" ? (
												<GameBarButton
													label={bar.pinned ? "Unlock bar (float on hover)" : "Lock bar on top"}
													active={bar.pinned}
													shape={floating ? "p-1.5 rounded-full" : "p-2 rounded-lg"}
													onClick={() => {
														if (bar.pinned) {
															bar.setRevealed(true);
															bar.setPinned(false);
														} else {
															bar.setPinned(true);
														}
													}}
													onContextMenu={openMenu}
													dark={dark}
												>
													{bar.pinned ? <LockClosedIcon className="size-4.5" /> : <LockOpenIcon className="size-4.5" />}
												</GameBarButton>
											) : (
												<GameBarButton
													label="Hide the bar"
													shape={floating ? "p-1.5 rounded-full" : "p-2 rounded-lg"}
													onClick={() => bar.setOpen(false)}
													onContextMenu={openMenu}
													dark={dark}
												>
													<ChevronUpIcon className="size-4.5" />
												</GameBarButton>
											)}
											<GameBarButton
												label="Bar settings"
												expanded={open}
												quiet
												shape={floating ? "self-stretch pl-0.5 pr-1.5 rounded-r-full" : "self-stretch pl-0.5 pr-1.5 rounded-r-lg"}
												onClick={toggle}
												dark={dark}
											>
												<ChevronDownIcon className={`size-3.5 duration-200 ${open ? "rotate-180" : "group-hover:translate-y-0.5"}`} />
											</GameBarButton>
										</div>
									);
								}}
							/>
						</div>
					</div>
				</div>
			</BarHoldContext.Provider>

			<div className="relative flex-1 min-h-0 rounded-xl overflow-hidden bg-black">
				{ambientArtwork && (
					<img
						src={ambientArtwork}
						alt=""
						aria-hidden="true"
						className="pointer-events-none select-none absolute inset-0 size-full object-cover scale-125 blur-3xl opacity-28"
					/>
				)}
				<div className="relative z-10 flex items-center justify-center size-full">{children}</div>
				{/* Unlocked: subtle top-center grab nub that fades out smoothly as the floating HUD glides down. */}
				{bar.autoHide && (
					<button
						type="button"
						ref={revealHintRef}
						{...revealHintAttrs}
						aria-hidden={bar.shown}
						tabIndex={bar.shown ? -1 : 0}
						onClick={() => bar.setRevealed(true)}
						onMouseEnter={() => bar.setRevealed(true)}
						className={`absolute top-0 left-1/2 -translate-x-1/2 z-20 flex items-center justify-center w-16 h-3 rounded-b-lg cursor-pointer transition-[transform,translate,opacity] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] ${
							bar.shown ? "-translate-y-2 opacity-0 pointer-events-none" : "translate-y-0 opacity-60 hover:opacity-100"
						}`}
					>
						<span className="block w-9 h-1 rounded-full bg-white/75 shadow" />
					</button>
				)}
				{bar.mode === "button" && !bar.open && <BarOpenHandle dark={dark} onOpen={() => bar.setOpen(true)} />}
				{overlay}
			</div>
		</div>
	);
};

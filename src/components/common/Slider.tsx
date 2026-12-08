import { type InputHTMLAttributes, type Ref, useRef, useState } from "react";

export interface SliderProps {
	value: number;
	min: number;
	max: number;
	step?: number;
	disabled?: boolean;
	/** "start" fills from min to value; "center" fills outward from the midpoint (e.g. EQ -12..+12 dB). */
	origin?: "start" | "center";
	/** "default" (10px->12px seekbar) or "compact" (8px->10px seekbar). */
	size?: "default" | "compact";
	/** Show a precision thumb on hover/drag/focus (default true for value sliders; set false for audio/video seekbars). */
	thumbOnHover?: boolean;
	/** Track background utility class when unfilled. */
	trackClassName?: string;
	/** Outer wrapper layout classes (e.g. "w-full", "flex-1"). */
	className?: string;
	/** Optional tick count drawn behind the track. */
	ticks?: number;
	/** Highlighted tick index (defaults to the center tick when ticks is odd). */
	accentTick?: number;
	/** Forwarded ref onto the underlying <input type="range"> (e.g. for useHolyAttr). */
	inputRef?: Ref<HTMLInputElement>;
	/** Extra attributes spread onto the underlying <input type="range"> (e.g. useHolyAttr placeholder). */
	inputProps?: Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "value" | "min" | "max" | "step" | "disabled" | "onChange" | "onDoubleClick" | "className">;
	onChange: (value: number) => void;
	onDoubleClick?: () => void;
}

/**
 * Music-seekbar-style animated slider backed by a native `<input type="range">` for
 * full keyboard, screen-reader, stepping, and pointer semantics:
 * - At rest, renders as a clean pill seekbar with no thumb knob.
 * - For non-seekbar value sliders (`thumbOnHover = true`, default), hovering, dragging,
 *   or keyboard-focusing smoothly reveals a crisp precision thumb for fine adjustment.
 * - Track clicks, keyboard steps, and resets glide the accent fill and thumb smoothly
 *   (`200ms cubic-bezier(0.22, 1, 0.36, 1)`); continuous dragging tracks immediately (`75ms ease-out`).
 * - Automatically honors `[data-motion="reduce"]`.
 */
export function Slider({
	value,
	min,
	max,
	step = 1,
	disabled = false,
	origin = "start",
	size = "default",
	thumbOnHover = true,
	trackClassName = "bg-[color-mix(in_srgb,var(--text-primary)_22%,transparent)]",
	className = "w-full",
	ticks,
	accentTick,
	inputRef,
	inputProps,
	onChange,
	onDoubleClick,
}: SliderProps) {
	const [pressed, setPressed] = useState(false);
	const [dragging, setDragging] = useState(false);
	const [focused, setFocused] = useState(false);
	const downXRef = useRef<number | null>(null);

	const span = max - min;
	const rawPct = span > 0 ? ((value - min) / span) * 100 : 0;
	const pct = Math.min(100, Math.max(0, Number.isFinite(rawPct) ? rawPct : 0));

	const fillLeft = origin === "center" ? Math.min(50, pct) : 0;
	const fillWidth = origin === "center" ? Math.abs(pct - 50) : pct;

	const compact = size === "compact";
	const thumbPx = compact ? 14 : 16;
	const thumbLeft = `calc(${pct}% + ${(0.5 - pct / 100) * thumbPx}px)`;

	const motionClass = dragging
		? "duration-75 ease-out"
		: "duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]";

	const trackHeight = compact
		? pressed
			? "h-2.5"
			: "h-2 group-hover/slider:h-2.5"
		: pressed
			? "h-3"
			: "h-2.5 group-hover/slider:h-3";

	const highlightedTick = accentTick ?? (ticks && ticks % 2 === 1 ? Math.floor(ticks / 2) : -1);

	const finishDrag = () => {
		downXRef.current = null;
		setPressed(false);
		setDragging(false);
	};

	return (
		<div
			className={`group/slider relative flex items-center select-none touch-none ${compact ? "h-5" : "h-6"} ${disabled ? "opacity-50 pointer-events-none" : "cursor-pointer"} ${className}`}
		>
			{ticks && ticks > 1 && (
				<div aria-hidden="true" className="absolute inset-x-0 flex justify-between items-center pointer-events-none px-1.5 z-0">
					{Array.from({ length: ticks }).map((_, i) => (
						<div key={i} className={`w-0.5 h-2 rounded-full transition-opacity duration-150 ${i === highlightedTick ? "bg-(--accent) opacity-70" : "bg-(--text-tertiary) opacity-30"}`} />
					))}
				</div>
			)}

			{/* Seekbar pill track + animated accent fill */}
			<div
				className={`relative w-full rounded-full overflow-hidden transition-[height,box-shadow] duration-150 ease-out z-10 pointer-events-none ${trackHeight} ${trackClassName} ${
					focused && !thumbOnHover ? "ring-2 ring-(--accent)/70 ring-offset-2 ring-offset-(--secondary)" : ""
				}`}
			>
				{origin === "center" && (
					<div
						aria-hidden="true"
						className="absolute left-1/2 top-0 bottom-0 w-0.5 -translate-x-1/2 bg-[color-mix(in_srgb,var(--text-primary)_42%,transparent)]"
					/>
				)}
				<div
					style={{ left: `${fillLeft}%`, width: `${fillWidth}%` }}
					className={`absolute inset-y-0 rounded-full bg-(--accent) transition-[left,width] ${motionClass}`}
				/>
			</div>

			{/* Hover/drag/focus precision thumb for non-seekbar sliders */}
			{thumbOnHover && (
				<div
					aria-hidden="true"
					style={{ left: thumbLeft, width: thumbPx, height: thumbPx }}
					className={`absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white ring-1 ring-black/15 z-20 pointer-events-none transition-[left,opacity,scale,box-shadow] ${motionClass} ${
						pressed
							? "opacity-100 scale-115 shadow-[0_0_0_5px_color-mix(in_srgb,var(--accent)_32%,transparent),0_2px_10px_rgba(0,0,0,0.4)]"
							: focused
								? "opacity-100 scale-100 shadow-[0_0_0_4px_color-mix(in_srgb,var(--accent)_35%,transparent),0_2px_8px_rgba(0,0,0,0.35)]"
								: "opacity-0 scale-50 group-hover/slider:opacity-100 group-hover/slider:scale-100 shadow-[0_2px_8px_rgba(0,0,0,0.35)]"
					}`}
				/>
			)}

			{/* Native range input for full accessibility, keyboard, stepping & pointer events */}
			<input
				ref={inputRef}
				{...inputProps}
				type="range"
				min={min}
				max={max}
				step={step}
				value={value}
				disabled={disabled}
				onChange={e => onChange(Number(e.target.value))}
				onDoubleClick={onDoubleClick}
				onPointerDown={e => {
					downXRef.current = e.clientX;
					setPressed(true);
				}}
				onPointerMove={e => {
					if (downXRef.current !== null && Math.abs(e.clientX - downXRef.current) >= 3) {
						setDragging(true);
					}
				}}
				onPointerUp={finishDrag}
				onPointerCancel={finishDrag}
				onFocus={e => {
					if (e.currentTarget.matches(":focus-visible")) setFocused(true);
				}}
				onBlur={() => {
					setFocused(false);
					finishDrag();
				}}
				className="seek-range-input absolute inset-0 w-full h-full opacity-0 m-0 z-30 cursor-pointer disabled:cursor-not-allowed"
			/>
		</div>
	);
}

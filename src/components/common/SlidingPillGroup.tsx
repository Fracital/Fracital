import { type AriaRole, type ReactNode, useLayoutEffect, useRef, useState } from "react";

interface ThumbRect {
	left: number;
	top: number;
	width: number;
	height: number;
}

interface SlidingPillGroupProps {
	/** Active option value matching a child with `data-pill-value={value}`. When omitted, tracks the child with `data-pill-active="true"`. */
	value?: string | number;
	/** Optional hint to re-measure when the set of options changes (e.g. options.length). */
	watchKey?: string | number;
	/** Outer pill track classes (background, padding, border, rounding, flex/grid, gap). */
	className?: string;
	/** Sliding indicator pill classes (rounding, fill color, optional shadow). */
	thumbClassName?: string;
	role?: AriaRole;
	"aria-label"?: string;
	children: ReactNode;
}

const sameRect = (a: ThumbRect | null, b: ThumbRect | null) =>
	a === b || (!!a && !!b && a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height);

/**
 * Animated segmented option slider: measures the active child option and glides a
 * GPU-accelerated pill (`translate3d` + `width`/`height`) cleanly underneath it.
 * - Places the pill immediately on first layout (no fly-in from `(0, 0)`).
 * - Re-measures on resize (e.g. badge count changes or responsive layout shifts).
 * - Automatically honors `[data-motion="reduce"]` via global CSS.
 */
export function SlidingPillGroup({
	value,
	watchKey,
	className = "",
	thumbClassName = "rounded-md bg-(--accent)",
	role,
	"aria-label": ariaLabel,
	children,
}: SlidingPillGroupProps) {
	const groupRef = useRef<HTMLDivElement>(null);
	const [thumb, setThumb] = useState<ThumbRect | null>(null);
	const [ready, setReady] = useState(false);

	const measure = () => {
		const group = groupRef.current;
		if (!group) return;
		const selector =
			value !== undefined
				? `[data-pill-value="${CSS.escape(String(value))}"]`
				: `[data-pill-active="true"]`;
		const pill = group.querySelector<HTMLElement>(selector);
		const next: ThumbRect | null = pill
			? { left: pill.offsetLeft, top: pill.offsetTop, width: pill.offsetWidth, height: pill.offsetHeight }
			: null;
		setThumb(prev => (sameRect(prev, next) ? prev : next));
	};

	// When `value` is omitted, re-check after child updates (e.g. AdminDashboard's SegGroup/SegBtn).
	useLayoutEffect(() => {
		measure();
	});

	// biome-ignore lint/correctness/useExhaustiveDependencies: re-measure when value, watchKey, or container size changes.
	useLayoutEffect(() => {
		const group = groupRef.current;
		if (!group) return;
		measure();
		const ro = new ResizeObserver(measure);
		const observeBorderBox = (el: HTMLElement) => {
			try {
				ro.observe(el, { box: "border-box" });
			} catch {
				ro.observe(el);
			}
		};
		observeBorderBox(group);
		const selector =
			value !== undefined
				? `[data-pill-value="${CSS.escape(String(value))}"]`
				: `[data-pill-active="true"]`;
		const activeEl = group.querySelector<HTMLElement>(selector);
		if (activeEl) observeBorderBox(activeEl);
		group.addEventListener("transitionend", measure);
		let raf = 0;
		if (!ready) {
			raf = window.requestAnimationFrame(() => setReady(true));
		}
		return () => {
			if (raf) window.cancelAnimationFrame(raf);
			group.removeEventListener("transitionend", measure);
			ro.disconnect();
		};
	}, [value, watchKey]);

	return (
		<div ref={groupRef} role={role} aria-label={ariaLabel} className={`relative ${className}`}>
			{thumb && (
				<span
					aria-hidden="true"
					className={`absolute left-0 top-0 pointer-events-none z-0 ${
						ready ? "transition-[transform,width,height] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]" : "transition-none"
					} ${thumbClassName}`}
					style={{
						width: thumb.width,
						height: thumb.height,
						transform: `translate3d(${thumb.left}px, ${thumb.top}px, 0)`,
					}}
				/>
			)}
			{children}
		</div>
	);
}

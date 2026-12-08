import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { reducedMotion } from "../../libs/motion";

const UNMOUNT_DELAY_MS = 320;
const LG_PX = 1024;
const LG_MEDIA = `(min-width: ${LG_PX}px)`;

/**
 * Two-phase mount/show hook so panels animate smoothly from closed -> open on
 * mount and stay mounted until their close transition finishes.
 */
export function useSlidePresence(open: boolean) {
	const [mounted, setMounted] = useState(open);
	const [shown, setShown] = useState(open);

	useEffect(() => {
		if (open) {
			setMounted(true);
			if (reducedMotion()) {
				setShown(true);
				return;
			}
			let inner = 0;
			const outer = window.requestAnimationFrame(() => {
				inner = window.requestAnimationFrame(() => setShown(true));
			});
			return () => {
				window.cancelAnimationFrame(outer);
				window.cancelAnimationFrame(inner);
			};
		}
		setShown(false);
		if (!mounted) return;
		const timer = window.setTimeout(() => setMounted(false), reducedMotion() ? 0 : UNMOUNT_DELAY_MS);
		return () => window.clearTimeout(timer);
	}, [open, mounted]);

	return { mounted, shown };
}

function useIsLg(enabled: boolean, anchorRef: React.RefObject<HTMLElement | null>) {
	const [isLg, setIsLg] = useState(() => (enabled && typeof window !== "undefined" ? window.matchMedia(LG_MEDIA).matches : true));

	useEffect(() => {
		if (!enabled) return;
		const frame = anchorRef.current?.closest<HTMLElement>("[data-tab-frame]");
		if (frame) {
			const measure = () => {
				const w = frame.clientWidth;
				if (w > 0) setIsLg(w >= LG_PX);
			};
			measure();
			const ro = new ResizeObserver(measure);
			ro.observe(frame);
			return () => ro.disconnect();
		}
		const mq = window.matchMedia(LG_MEDIA);
		setIsLg(mq.matches);
		const onChange = (e: MediaQueryListEvent) => setIsLg(e.matches);
		mq.addEventListener("change", onChange);
		return () => mq.removeEventListener("change", onChange);
	}, [enabled, anchorRef]);

	return isLg;
}

interface SlidePanelProps {
	open: boolean;
	/** Which edge the panel slides in from ("left" slides rightward from the left edge; "right" slides leftward from the right edge). */
	side: "left" | "right";
	/** When true (default), unmounts children after the close transition finishes. Set false to keep DOM/state alive while closed. */
	unmountOnClose?: boolean;
	/** Extra wrapper classes (e.g. responsive visibility like "hidden lg:flex"). */
	className?: string;
	/** Extra classes applied while collapsed (e.g. "lg:-ml-4" to also collapse a flex parent's gap). */
	collapsedClassName?: string;
	/** When true, slides horizontally at `lg+` and collapses vertically below `lg` (for stacked mobile layouts). */
	stackBelowLg?: boolean;
	children: ReactNode;
}

/**
 * Rigid full-size edge-slide panel:
 * - Measures the full-width child (`innerRef`) and animates the outer wrapper's actual layout
 *   `width` (`0px` <-> `fullWidth`px) instead of `grid-cols-[0fr]`. (CSS Grid `0fr` still reports
 *   the child's intrinsic width inside a flex row, which pre-allocates a dark gap and makes the
 *   panel wipe from the center outward instead of sliding in from the edge.)
 * - The child keeps its full fixed width (`shrink-0`) the entire time:
 *   - For `side="right"`, `justify-start` glues the leading left edge of the full-size panel to
 *     the growing right-edge slot so the whole panel glides smoothly leftward from the right edge.
 *   - For `side="left"`, `justify-end` glues the leading right edge of the full-size panel to
 *     the growing left-edge slot so the whole panel glides smoothly rightward from the left edge.
 */
export function SlidePanel({
	open,
	side,
	unmountOnClose = true,
	className = "flex",
	collapsedClassName = "",
	stackBelowLg = false,
	children,
}: SlidePanelProps) {
	const presence = useSlidePresence(open);
	const visible = unmountOnClose ? presence.shown : open;
	const outerRef = useRef<HTMLDivElement>(null);
	const isLg = useIsLg(stackBelowLg, outerRef);
	const horizontal = !stackBelowLg || isLg;
	const innerRef = useRef<HTMLDivElement>(null);
	const [width, setWidth] = useState(0);
	const [ready, setReady] = useState(!open);

	useLayoutEffect(() => {
		if (!horizontal) return;
		const el = innerRef.current;
		if (!el) return;
		const measure = () => {
			const next = el.offsetWidth;
			if (next > 0) setWidth(prev => (prev === next ? prev : next));
		};
		measure();
		const ro = new ResizeObserver(measure);
		ro.observe(el);
		return () => ro.disconnect();
	}, [horizontal, presence.mounted, children]);

	useEffect(() => {
		if (ready) return;
		const raf = window.requestAnimationFrame(() => setReady(true));
		return () => window.cancelAnimationFrame(raf);
	}, [ready]);

	if (unmountOnClose && !presence.mounted) return null;

	if (!horizontal) {
		return (
			<div
				ref={outerRef}
				aria-hidden={!visible}
				inert={!visible}
				className={`grid shrink-0 min-h-0 transition-[grid-template-rows,margin] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${
					visible ? "grid-rows-[1fr]" : `grid-rows-[0fr] pointer-events-none ${collapsedClassName}`
				}`}
			>
				<div className="min-w-0 min-h-0 overflow-hidden">{children}</div>
			</div>
		);
	}

	return (
		<div
			ref={outerRef}
			aria-hidden={!visible}
			inert={!visible}
			style={{ width: visible ? (width || undefined) : 0 }}
			className={`${className} shrink-0 h-full min-h-0 overflow-hidden ${
				ready ? "transition-[width,margin] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]" : "transition-none"
			} ${side === "left" ? "justify-end" : "justify-start"} ${visible ? "" : `pointer-events-none ${collapsedClassName}`}`}
		>
			<div ref={innerRef} className="shrink-0 h-full min-h-0 flex">
				{children}
			</div>
		</div>
	);
}

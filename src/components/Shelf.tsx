import { ChevronLeftIcon, ChevronRightIcon } from "@heroicons/react/24/solid";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { useHolyAttr } from "../libs/holy-attr";
import { scrollBehavior } from "../libs/motion";
import { HolyText } from "./common/HolyText";

/**
 * A titled, horizontally scrollable shelf with chevron paging and a "Show All" grid toggle.
 * Lives at module scope so its expanded state and scroll position survive parent re-renders.
 * Hides "Show All" and scroll chevrons whenever all items already fit without horizontal overflow.
 */
export const Shelf = ({ title, count, dark, gridMin = 128, action, children }: { title: ReactNode; count?: number | string; dark: boolean; gridMin?: number; action?: ReactNode; children: ReactNode[] }) => {
	const [expanded, setExpanded] = useState(false);
	const [scrollState, setScrollState] = useState({ overflowing: false, canLeft: false, canRight: false });
	const scrollRef = useRef<HTMLDivElement>(null);
	const { ref: leftRef, placeholder: leftAttrs } = useHolyAttr({ title: "Scroll left", "aria-label": "Scroll left" });
	const { ref: rightRef, placeholder: rightAttrs } = useHolyAttr({ title: "Scroll right", "aria-label": "Scroll right" });

	useLayoutEffect(() => {
		if (expanded) return;
		const el = scrollRef.current;
		if (!el) return;
		const measure = () => {
			const overflowing = el.scrollWidth > el.clientWidth + 2;
			const canLeft = overflowing && el.scrollLeft > 1;
			const canRight = overflowing && el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
			setScrollState(prev => (prev.overflowing === overflowing && prev.canLeft === canLeft && prev.canRight === canRight ? prev : { overflowing, canLeft, canRight }));
		};
		measure();
		el.addEventListener("scroll", measure, { passive: true });
		const ro = new ResizeObserver(measure);
		ro.observe(el);
		for (const child of Array.from(el.children)) ro.observe(child);
		return () => {
			el.removeEventListener("scroll", measure);
			ro.disconnect();
		};
	}, [children.length, expanded]);

	if (children.length === 0) return null;
	const chip = dark ? "bg-[#ffffff1f] hover:bg-[#ffffff33]" : "bg-[#00000012] hover:bg-[#00000022]";
	const arrowBtn = `flex items-center justify-center size-6 rounded-full cursor-pointer duration-150 disabled:opacity-30 disabled:cursor-default disabled:pointer-events-none ${chip}`;
	const scrollBy = (dir: number) => {
		const el = scrollRef.current;
		if (el) el.scrollBy({ left: dir * el.clientWidth * 0.8, behavior: scrollBehavior() });
	};
	const { overflowing, canLeft, canRight } = scrollState;
	const showControls = expanded || overflowing;
	return (
		<section className="flex flex-col gap-2">
			<div className="flex items-center justify-between px-1">
				<div className="flex items-baseline gap-1.5">
					<h2 className="text-base font-bold">{title}</h2>
					{count !== undefined && <span className="text-xs text-(--text-tertiary)">{count}</span>}
				</div>
				{(action || showControls) && (
					<div className="flex items-center gap-1.5">
						{action}
						{showControls && (
							<button type="button" className={`text-[11px] font-semibold px-2.5 py-1 rounded-full cursor-pointer duration-150 ${chip}`} onClick={() => setExpanded(e => !e)}>
								<HolyText text={expanded ? "Show Less" : "Show All"} />
							</button>
						)}
						{!expanded && overflowing && (
							<>
								<button ref={leftRef} {...leftAttrs} type="button" disabled={!canLeft} className={arrowBtn} onClick={() => scrollBy(-1)}>
									<ChevronLeftIcon className="size-3.5 stroke-[1.5] stroke-current" />
								</button>
								<button ref={rightRef} {...rightAttrs} type="button" disabled={!canRight} className={arrowBtn} onClick={() => scrollBy(1)}>
									<ChevronRightIcon className="size-3.5 stroke-[1.5] stroke-current" />
								</button>
							</>
						)}
					</div>
				)}
			</div>
			{expanded ? (
				<div className="grid gap-1" style={{ gridTemplateColumns: `repeat(auto-fill, minmax(${gridMin}px, 1fr))` }}>
					{children}
				</div>
			) : (
				<div ref={scrollRef} className="flex gap-1 overflow-x-auto pb-1 -mx-1 px-1 [scrollbar-width:none]">
					{children}
				</div>
			)}
		</section>
	);
};

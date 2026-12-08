import { type ReactNode, useEffect, useState } from "react";
import { SlidePanel, useSlidePresence } from "./common/SlidePanel";

interface GameInspectorShellProps<T> {
	item: T | null;
	desktopOpen: boolean;
	onDesktopClose: () => void;
	mobileOpen: boolean;
	onMobileClose: () => void;
	dark: boolean;
	renderBody: (item: T, onClose: () => void) => ReactNode;
}

/**
 * Sliding Game Details inspector for the Games main view (both Library and Download tabs):
 * - Desktop (`lg+`): rigid right-edge split panel that slides smoothly in/out from the right edge.
 * - Mobile (`< lg`): backdrop fade + right-edge slide-over drawer.
 */
export function GameInspectorShell<T>({ item, desktopOpen, onDesktopClose, mobileOpen, onMobileClose, dark, renderBody }: GameInspectorShellProps<T>) {
	const [cachedItem, setCachedItem] = useState<T | null>(item);
	const desktopActive = desktopOpen && Boolean(item);
	const mobile = useSlidePresence(mobileOpen && Boolean(item));

	useEffect(() => {
		if (item) setCachedItem(item);
	}, [item]);

	useEffect(() => {
		if (!desktopActive && !mobile.mounted && !item) setCachedItem(null);
	}, [desktopActive, mobile.mounted, item]);

	useEffect(() => {
		if (!mobileOpen) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") onMobileClose();
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [mobileOpen, onMobileClose]);

	const activeItem = item ?? cachedItem;
	const borderTone = dark ? "border-[#ffffff14]" : "border-[#00000018]";

	return (
		<>
			{/* Desktop Flush Split-Detail Inspector (rigid full-size slide from right edge) */}
			<SlidePanel open={desktopActive} side="right" className="hidden @tab-lg/tab:flex">
				{activeItem && (
					<aside className={`flex flex-col w-80 @tab-xl/tab:w-96 shrink-0 h-full min-h-0 bg-(--tertiary) border-l ${borderTone}`}>
						{renderBody(activeItem, onDesktopClose)}
					</aside>
				)}
			</SlidePanel>

			{/* Mobile / Narrow Slide-Over Inspector Drawer */}
			{mobile.mounted && activeItem && (
				<div
					aria-hidden={!mobile.shown}
					inert={!mobile.shown}
					className={`@tab-lg/tab:hidden absolute inset-0 z-40 flex justify-end bg-black/50 backdrop-blur-xs transition-opacity duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${
						mobile.shown ? "opacity-100" : "opacity-0 pointer-events-none"
					}`}
					onClick={onMobileClose}
				>
					<aside
						className={`w-full max-w-sm h-full bg-(--secondary) border-l shadow-2xl transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${borderTone} ${
							mobile.shown ? "translate-x-0" : "translate-x-full"
						}`}
						onClick={e => e.stopPropagation()}
					>
						{renderBody(activeItem, onMobileClose)}
					</aside>
				</div>
			)}
		</>
	);
}

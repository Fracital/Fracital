import {
	ArrowTopRightOnSquareIcon,
	CheckCircleIcon,
	ExclamationCircleIcon,
	ExclamationTriangleIcon,
	InformationCircleIcon,
	MegaphoneIcon,
	XMarkIcon,
} from "@heroicons/react/24/solid";
import { createId } from "@paralleldrive/cuid2";
import { memo, useCallback, useEffect, useMemo, useRef } from "react";
import { create } from "zustand";
import {
	ANNOUNCEMENT_TONE_META,
	ANNOUNCEMENTS_CHANGED_EVENT,
	type AnnouncementTargetView,
	type AnnouncementTone,
	fetchLiveAnnouncements,
	isSafeAnnouncementActionUrl,
	matchesAnnouncementView,
	type PublicAnnouncement,
	resolveAnnouncementView,
} from "../libs/announcements";
import { readBootAccount } from "../libs/bootCache";
import { useHolyAttr } from "../libs/holy-attr";
import { useSettingsStore, useTabsStore } from "../store";

const DISMISSED_KEY = "fracital_dismissed_announcements_v1";
const POLL_MS = 20_000;
const FOCUS_MIN_GAP_MS = 5_000;

function readDismissed(): Set<string> {
	try {
		const raw = localStorage.getItem(DISMISSED_KEY);
		const parsed = raw ? (JSON.parse(raw) as unknown) : [];
		return new Set(Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : []);
	} catch {
		return new Set();
	}
}

function writeDismissed(keys: Set<string>) {
	try {
		const trimmed = Array.from(keys).slice(-100);
		localStorage.setItem(DISMISSED_KEY, JSON.stringify(trimmed));
	} catch {
		// ignore storage quota errors
	}
}

interface LiveAnnouncementsState {
	items: PublicAnnouncement[];
	dismissed: Set<string>;
	signedIn: boolean;
	setItems: (items: PublicAnnouncement[]) => void;
	setSignedIn: (signedIn: boolean) => void;
	dismiss: (pushKey: string) => void;
}

const useLiveAnnouncementsStore = create<LiveAnnouncementsState>()(set => ({
	items: [],
	dismissed: typeof window !== "undefined" ? readDismissed() : new Set(),
	signedIn: typeof window !== "undefined" ? Boolean(readBootAccount()) : false,
	setItems: items => set({ items }),
	setSignedIn: signedIn => set(state => (state.signedIn === signedIn ? state : { signedIn })),
	dismiss: pushKey =>
		set(state => {
			if (state.dismissed.has(pushKey)) return state;
			const next = new Set(state.dismissed);
			next.add(pushKey);
			writeDismissed(next);
			return { dismissed: next };
		}),
}));

function toneColor(tone: AnnouncementTone, customAccent: string | null): string {
	if (tone === "accent" && customAccent) return customAccent;
	return ANNOUNCEMENT_TONE_META[tone]?.color || "#fb74fe";
}

function ToneIcon({ tone, className }: { tone: AnnouncementTone; className?: string }) {
	switch (tone) {
		case "info":
			return <InformationCircleIcon className={className} />;
		case "success":
			return <CheckCircleIcon className={className} />;
		case "warning":
			return <ExclamationTriangleIcon className={className} />;
		case "danger":
			return <ExclamationCircleIcon className={className} />;
		default:
			return <MegaphoneIcon className={className} />;
	}
}

function openAnnouncementUrl(url: string, label: string) {
	if (!isSafeAnnouncementActionUrl(url)) return;
	useTabsStore.getState().newTab({
		id: createId(),
		url,
		displayUrl: url,
		title: label || url,
		icon: null,
		current: true,
	});
}

function filterAnnouncements(items: PublicAnnouncement[], dismissed: Set<string>, signedIn: boolean, url: string | undefined): PublicAnnouncement[] {
	return items.filter(item => {
		if (dismissed.has(item.pushKey)) return false;
		if (item.audience === "signed_in" && !signedIn) return false;
		if (item.audience === "signed_out" && signedIn) return false;
		if (!matchesAnnouncementView(item.targetViews, url)) return false;
		return true;
	});
}

/**
 * Shared visual renderer for floating corner toasts (and Admin live preview).
 */
export const AnnouncementToastCard = ({
	item,
	dark,
	onDismiss,
	onAction,
	preview = false,
	inline = false,
}: {
	item: Pick<PublicAnnouncement, "title" | "message" | "tone" | "accent" | "actionLabel" | "actionUrl" | "dismissible" | "autoHideSeconds">;
	dark: boolean;
	onDismiss?: () => void;
	onAction?: () => void;
	preview?: boolean;
	inline?: boolean;
}) => {
	const color = toneColor(item.tone, item.accent);
	const { ref: closeRef, placeholder: closeAttrs } = useHolyAttr({ "aria-label": "Dismiss announcement" });

	return (
		<div
			role={preview ? undefined : "status"}
			aria-live={preview ? undefined : "polite"}
			className={`relative overflow-hidden rounded-xl border transition-all duration-200 ${
				preview || inline ? "w-full" : "media-toast-in w-[calc(100vw-2rem)] max-w-sm pointer-events-auto shadow-2xl backdrop-blur-md"
			} ${dark ? "bg-(--secondary)/95 border-[#ffffff20]" : "bg-(--secondary)/95 border-[#0000001e]"}`}
		>
			{/* Left tone strip */}
			<span aria-hidden="true" className="absolute inset-y-0 left-0 w-1" style={{ background: color }} />

			<div className="p-3.5 pl-4 flex items-start gap-2.5">
				<div className="flex items-center justify-center size-8 rounded-lg border shrink-0 mt-0.5" style={{ backgroundColor: `${color}1f`, borderColor: `${color}48`, color }}>
					<ToneIcon tone={item.tone} className="size-4.5" />
				</div>
				<div className="flex-1 min-w-0">
					<div className="flex items-start justify-between gap-2">
						<h3 className="text-sm font-bold text-(--text-primary) leading-snug break-words">{item.title}</h3>
						{item.dismissible && (
							<button
								ref={closeRef}
								{...closeAttrs}
								type="button"
								onClick={onDismiss}
								className={`p-1 -mr-1 -mt-0.5 rounded-lg text-(--text-tertiary) hover:text-(--text-primary) cursor-pointer shrink-0 ${dark ? "hover:bg-[#ffffff14]" : "hover:bg-[#00000012]"}`}
							>
								<XMarkIcon className="size-4" />
							</button>
						)}
					</div>
					{item.message && <p className="mt-1 text-xs text-(--text-secondary) leading-relaxed whitespace-pre-wrap break-words">{item.message}</p>}
					{item.actionLabel && item.actionUrl && isSafeAnnouncementActionUrl(item.actionUrl) && (
						<div className="mt-2.5 flex items-center gap-2">
							<button
								type="button"
								onClick={onAction}
								className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-bold cursor-pointer duration-150 hover:brightness-110"
								style={{ backgroundColor: color, color: "#0b0b0e" }}
							>
								<span>{item.actionLabel}</span>
								<ArrowTopRightOnSquareIcon className="size-3.5" />
							</button>
						</div>
					)}
				</div>
			</div>
		</div>
	);
};

/**
 * Floating pill banner (top center) or inline horizontal banner card.
 */
export const AnnouncementBannerBar = ({
	item,
	dark,
	onDismiss,
	onAction,
	preview = false,
	inline = false,
}: {
	item: Pick<PublicAnnouncement, "title" | "message" | "tone" | "accent" | "actionLabel" | "actionUrl" | "dismissible">;
	dark: boolean;
	onDismiss?: () => void;
	onAction?: () => void;
	preview?: boolean;
	inline?: boolean;
}) => {
	const color = toneColor(item.tone, item.accent);
	const { ref: closeRef, placeholder: closeAttrs } = useHolyAttr({ "aria-label": "Dismiss announcement" });

	return (
		<div
			role={preview ? undefined : "status"}
			aria-live={preview ? undefined : "polite"}
			className={`relative overflow-hidden rounded-xl border px-3.5 py-2.5 flex items-center gap-3 ${
				preview || inline ? "w-full" : "media-toast-in w-[calc(100vw-2rem)] max-w-2xl pointer-events-auto shadow-2xl backdrop-blur-md"
			} ${dark ? "bg-(--secondary)/95 border-[#ffffff22]" : "bg-(--secondary)/95 border-[#0000001f]"}`}
			style={inline ? { boxShadow: `inset 0 0 0 1px ${color}33` } : { boxShadow: `0 12px 32px rgba(0,0,0,0.35), inset 0 0 0 1px ${color}2e` }}
		>
			<div className="flex items-center justify-center size-7 rounded-lg border shrink-0" style={{ backgroundColor: `${color}1f`, borderColor: `${color}48`, color }}>
				<ToneIcon tone={item.tone} className="size-4" />
			</div>
			<div className="flex-1 min-w-0 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
				<span className="text-xs font-extrabold text-(--text-primary) leading-snug">{item.title}</span>
				{item.message && <span className="text-xs text-(--text-secondary) leading-snug break-words">{item.message}</span>}
			</div>
			{item.actionLabel && item.actionUrl && isSafeAnnouncementActionUrl(item.actionUrl) && (
				<button
					type="button"
					onClick={onAction}
					className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-bold cursor-pointer shrink-0 duration-150 hover:brightness-110"
					style={{ backgroundColor: color, color: "#0b0b0e" }}
				>
					<span>{item.actionLabel}</span>
					<ArrowTopRightOnSquareIcon className="size-3" />
				</button>
			)}
			{item.dismissible && (
				<button
					ref={closeRef}
					{...closeAttrs}
					type="button"
					onClick={onDismiss}
					className={`p-1 rounded-lg text-(--text-tertiary) hover:text-(--text-primary) cursor-pointer shrink-0 ${dark ? "hover:bg-[#ffffff14]" : "hover:bg-[#00000012]"}`}
				>
					<XMarkIcon className="size-4" />
				</button>
			)}
		</div>
	);
};

/**
 * Full-width bar pinned at the very upmost top of the app window (above Shell).
 */
export const AnnouncementTopRibbon = ({
	item,
	dark,
	onDismiss,
	onAction,
	preview = false,
}: {
	item: Pick<PublicAnnouncement, "title" | "message" | "tone" | "accent" | "actionLabel" | "actionUrl" | "dismissible">;
	dark: boolean;
	onDismiss?: () => void;
	onAction?: () => void;
	preview?: boolean;
}) => {
	const color = toneColor(item.tone, item.accent);
	const { ref: closeRef, placeholder: closeAttrs } = useHolyAttr({ "aria-label": "Dismiss announcement" });

	return (
		<div
			role={preview ? undefined : "status"}
			aria-live={preview ? undefined : "polite"}
			className={`relative w-full overflow-hidden border-b px-3.5 py-2 flex items-center justify-center gap-2.5 ${preview ? "rounded-xl border" : ""} ${
				dark ? "bg-(--secondary) border-[#ffffff18]" : "bg-(--secondary) border-[#00000018]"
			}`}
			style={{
				backgroundImage: `linear-gradient(90deg, ${color}${dark ? "22" : "1c"} 0%, ${color}${dark ? "10" : "0c"} 50%, ${color}${dark ? "22" : "1c"} 100%)`,
			}}
		>
			<div className="flex items-center justify-center size-6 rounded-md border shrink-0" style={{ backgroundColor: `${color}22`, borderColor: `${color}55`, color }}>
				<ToneIcon tone={item.tone} className="size-3.5" />
			</div>
			<div className="flex flex-wrap items-baseline justify-center gap-x-2 gap-y-0.5 min-w-0 text-center">
				<span className="text-xs font-extrabold text-(--text-primary) leading-snug">{item.title}</span>
				{item.message && <span className="text-xs text-(--text-secondary) leading-snug break-words">{item.message}</span>}
			</div>
			{item.actionLabel && item.actionUrl && isSafeAnnouncementActionUrl(item.actionUrl) && (
				<button
					type="button"
					onClick={onAction}
					className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md text-[11px] font-bold cursor-pointer shrink-0 duration-150 hover:brightness-110"
					style={{ backgroundColor: color, color: "#0b0b0e" }}
				>
					<span>{item.actionLabel}</span>
					<ArrowTopRightOnSquareIcon className="size-3" />
				</button>
			)}
			{item.dismissible && (
				<button
					ref={closeRef}
					{...closeAttrs}
					type="button"
					onClick={onDismiss}
					className={`p-1 rounded-md text-(--text-tertiary) hover:text-(--text-primary) cursor-pointer shrink-0 ${dark ? "hover:bg-[#ffffff14]" : "hover:bg-[#00000012]"}`}
				>
					<XMarkIcon className="size-3.5" />
				</button>
			)}
		</div>
	);
};

/**
 * Upmost top full-width announcement strip mounted above Shell in App.tsx.
 */
export const TopBarAnnouncements = memo(function TopBarAnnouncements() {
	const dark = useSettingsStore(s => s.settings.brightness) !== "light";
	const items = useLiveAnnouncementsStore(s => s.items);
	const dismissed = useLiveAnnouncementsStore(s => s.dismissed);
	const signedIn = useLiveAnnouncementsStore(s => s.signedIn);
	const dismiss = useLiveAnnouncementsStore(s => s.dismiss);
	const currentUrl = useTabsStore(s => s.tabs.find(t => t.current)?.url);

	const topBars = useMemo(
		() => filterAnnouncements(items, dismissed, signedIn, currentUrl).filter(i => i.placement === "top_bar"),
		[items, dismissed, signedIn, currentUrl],
	);

	if (!topBars.length) return null;

	return (
		<div className="flex flex-col shrink-0 w-full z-50">
			{topBars.map(item => (
				<AnnouncementTopRibbon
					key={item.pushKey}
					item={item}
					dark={dark}
					onDismiss={() => dismiss(item.pushKey)}
					onAction={() => {
						if (item.actionUrl) openAnnouncementUrl(item.actionUrl, item.actionLabel || item.title);
						if (item.dismissible) dismiss(item.pushKey);
					}}
				/>
			))}
		</div>
	);
});

/**
 * Inline announcements embedded directly inside a view (e.g. Home/New Tab or top of any targeted view).
 * Pass `view="newtab"` inside Home.tsx, or `excludeNewtab` inside App.tsx's page viewport for all other views.
 */
export const InlineAnnouncements = memo(function InlineAnnouncements({
	view,
	excludeNewtab = false,
	className = "",
}: {
	view?: AnnouncementTargetView;
	excludeNewtab?: boolean;
	className?: string;
}) {
	const dark = useSettingsStore(s => s.settings.brightness) !== "light";
	const items = useLiveAnnouncementsStore(s => s.items);
	const dismissed = useLiveAnnouncementsStore(s => s.dismissed);
	const signedIn = useLiveAnnouncementsStore(s => s.signedIn);
	const dismiss = useLiveAnnouncementsStore(s => s.dismiss);
	const currentUrl = useTabsStore(s => s.tabs.find(t => t.current)?.url);

	const inlineItems = useMemo(() => {
		if (excludeNewtab && resolveAnnouncementView(currentUrl) === "newtab") return [];
		const effectiveUrl = view ? `about:${view}` : currentUrl;
		return filterAnnouncements(items, dismissed, signedIn, effectiveUrl).filter(i => i.placement === "inline");
	}, [items, dismissed, signedIn, currentUrl, view, excludeNewtab]);

	if (!inlineItems.length) return null;

	return (
		<div className={`flex flex-col gap-2 w-full ${className}`}>
			{inlineItems.map(item =>
				item.kind === "toast" ? (
					<AnnouncementToastCard
						key={item.pushKey}
						item={item}
						dark={dark}
						inline
						onDismiss={() => dismiss(item.pushKey)}
						onAction={() => {
							if (item.actionUrl) openAnnouncementUrl(item.actionUrl, item.actionLabel || item.title);
							if (item.dismissible) dismiss(item.pushKey);
						}}
					/>
				) : (
					<AnnouncementBannerBar
						key={item.pushKey}
						item={item}
						dark={dark}
						inline
						onDismiss={() => dismiss(item.pushKey)}
						onAction={() => {
							if (item.actionUrl) openAnnouncementUrl(item.actionUrl, item.actionLabel || item.title);
							if (item.dismissible) dismiss(item.pushKey);
						}}
					/>
				),
			)}
		</div>
	);
});

/**
 * Global live host mounted in App.tsx. Owns the single /api/announcements polling loop and auto-hide timers,
 * and renders all floating screen placements (`top_float`, `top_right`, `bottom_right`, `bottom_left`).
 */
export const AnnouncementHost = () => {
	const dark = useSettingsStore(s => s.settings.brightness) !== "light";
	const items = useLiveAnnouncementsStore(s => s.items);
	const dismissed = useLiveAnnouncementsStore(s => s.dismissed);
	const signedIn = useLiveAnnouncementsStore(s => s.signedIn);
	const setItems = useLiveAnnouncementsStore(s => s.setItems);
	const setSignedIn = useLiveAnnouncementsStore(s => s.setSignedIn);
	const dismiss = useLiveAnnouncementsStore(s => s.dismiss);
	const currentUrl = useTabsStore(s => s.tabs.find(t => t.current)?.url);

	const autoHideTimers = useRef<Map<string, number>>(new Map());
	const lastFetchAt = useRef(0);

	const refresh = useCallback(
		async (force = false) => {
			const now = Date.now();
			if (!force && now - lastFetchAt.current < FOCUS_MIN_GAP_MS) return;
			lastFetchAt.current = now;
			try {
				setSignedIn(Boolean(readBootAccount()));
				const res = await fetchLiveAnnouncements();
				setItems(res.announcements);
			} catch {
				// Silent network failures — next poll will retry.
			}
		},
		[setItems, setSignedIn],
	);

	useEffect(() => {
		void refresh(true);
		const interval = window.setInterval(() => {
			if (document.visibilityState === "visible") void refresh(true);
		}, POLL_MS);
		const onVisible = () => {
			if (document.visibilityState === "visible") void refresh();
		};
		const onFocus = () => void refresh();
		const onChanged = () => void refresh(true);
		const onAccount = () => setSignedIn(Boolean(readBootAccount()));
		document.addEventListener("visibilitychange", onVisible);
		window.addEventListener("focus", onFocus);
		window.addEventListener(ANNOUNCEMENTS_CHANGED_EVENT, onChanged);
		window.addEventListener("account-upd", onAccount);
		return () => {
			window.clearInterval(interval);
			document.removeEventListener("visibilitychange", onVisible);
			window.removeEventListener("focus", onFocus);
			window.removeEventListener(ANNOUNCEMENTS_CHANGED_EVENT, onChanged);
			window.removeEventListener("account-upd", onAccount);
		};
	}, [refresh, setSignedIn]);

	const visible = useMemo(() => filterAnnouncements(items, dismissed, signedIn, currentUrl), [items, dismissed, signedIn, currentUrl]);

	// Schedule auto-hide timers for visible announcements that specify autoHideSeconds > 0.
	useEffect(() => {
		const activeKeys = new Set(visible.map(i => i.pushKey));
		for (const [key, timer] of autoHideTimers.current) {
			if (!activeKeys.has(key)) {
				window.clearTimeout(timer);
				autoHideTimers.current.delete(key);
			}
		}
		for (const item of visible) {
			if (item.autoHideSeconds > 0 && !autoHideTimers.current.has(item.pushKey)) {
				const timer = window.setTimeout(() => {
					autoHideTimers.current.delete(item.pushKey);
					dismiss(item.pushKey);
				}, item.autoHideSeconds * 1000);
				autoHideTimers.current.set(item.pushKey, timer);
			}
		}
	}, [visible, dismiss]);

	useEffect(() => {
		const timers = autoHideTimers.current;
		return () => {
			for (const t of timers.values()) window.clearTimeout(t);
			timers.clear();
		};
	}, []);

	const topFloat = visible.filter(i => i.placement === "top_float");
	const topRight = visible.filter(i => i.placement === "top_right");
	const bottomRight = visible.filter(i => i.placement === "bottom_right");
	const bottomLeft = visible.filter(i => i.placement === "bottom_left");

	if (!topFloat.length && !topRight.length && !bottomRight.length && !bottomLeft.length) return null;

	const renderCard = (item: PublicAnnouncement) =>
		item.kind === "banner" ? (
			<AnnouncementBannerBar
				key={item.pushKey}
				item={item}
				dark={dark}
				onDismiss={() => dismiss(item.pushKey)}
				onAction={() => {
					if (item.actionUrl) openAnnouncementUrl(item.actionUrl, item.actionLabel || item.title);
					if (item.dismissible) dismiss(item.pushKey);
				}}
			/>
		) : (
			<AnnouncementToastCard
				key={item.pushKey}
				item={item}
				dark={dark}
				onDismiss={() => dismiss(item.pushKey)}
				onAction={() => {
					if (item.actionUrl) openAnnouncementUrl(item.actionUrl, item.actionLabel || item.title);
					if (item.dismissible) dismiss(item.pushKey);
				}}
			/>
		);

	return (
		<>
			{topFloat.length > 0 && <div className="fixed top-3 left-1/2 -translate-x-1/2 z-[65] flex flex-col items-center gap-2 pointer-events-none">{topFloat.map(renderCard)}</div>}
			{topRight.length > 0 && <div className="fixed top-4 right-4 z-[64] flex flex-col items-end gap-2.5 pointer-events-none">{topRight.map(renderCard)}</div>}
			{bottomRight.length > 0 && <div className="fixed bottom-4 right-4 z-[64] flex flex-col items-end gap-2.5 pointer-events-none">{bottomRight.map(renderCard)}</div>}
			{bottomLeft.length > 0 && <div className="fixed bottom-4 left-4 z-[64] flex flex-col items-start gap-2.5 pointer-events-none">{bottomLeft.map(renderCard)}</div>}
		</>
	);
};

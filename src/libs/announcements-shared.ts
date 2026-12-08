/** Pure types, presets, and URL safety helpers for Live Push Toasts & Announcements (shared by client and server). */

export const ANNOUNCEMENT_KINDS = ["toast", "banner"] as const;
export type AnnouncementKind = (typeof ANNOUNCEMENT_KINDS)[number];

export const ANNOUNCEMENT_TONES = ["accent", "info", "success", "warning", "danger"] as const;
export type AnnouncementTone = (typeof ANNOUNCEMENT_TONES)[number];

export const ANNOUNCEMENT_AUDIENCES = ["all", "signed_in", "signed_out"] as const;
export type AnnouncementAudience = (typeof ANNOUNCEMENT_AUDIENCES)[number];

export const ANNOUNCEMENT_STATUSES = ["live", "draft", "ended"] as const;
export type AnnouncementStatus = (typeof ANNOUNCEMENT_STATUSES)[number];

export const ANNOUNCEMENT_PLACEMENTS = ["top_bar", "top_float", "top_right", "bottom_right", "bottom_left", "inline"] as const;
export type AnnouncementPlacement = (typeof ANNOUNCEMENT_PLACEMENTS)[number];

export const ANNOUNCEMENT_PLACEMENT_META: Record<AnnouncementPlacement, { label: string; short: string; description: string }> = {
	top_bar: { label: "Upmost Top", short: "Upmost top", description: "Full-width bar pinned at the very top above the toolbar." },
	top_float: { label: "Top Floating", short: "Top center", description: "Floating pill banner near the top center of the screen." },
	top_right: { label: "Top Right", short: "Top right", description: "Floating corner card in the top-right." },
	bottom_right: { label: "Bottom Right", short: "Bottom right", description: "Floating corner card in the bottom-right." },
	bottom_left: { label: "Bottom Left", short: "Bottom left", description: "Floating corner card in the bottom-left." },
	inline: { label: "Inside View", short: "Inside view", description: "Embedded inside the page (e.g. inside New Tab or the top of the targeted view)." },
};

export const ANNOUNCEMENT_TARGET_VIEWS = ["newtab", "games", "music", "store", "social", "account", "settings", "extensions", "web"] as const;
export type AnnouncementTargetView = (typeof ANNOUNCEMENT_TARGET_VIEWS)[number];

export const ANNOUNCEMENT_TARGET_VIEW_META: Record<AnnouncementTargetView, { label: string }> = {
	newtab: { label: "New Tab" },
	games: { label: "Games" },
	music: { label: "Music" },
	store: { label: "Store" },
	social: { label: "Social" },
	account: { label: "Account" },
	settings: { label: "Settings" },
	extensions: { label: "Extensions" },
	web: { label: "Websites" },
};

export const isAnnouncementPlacement = (value: unknown): value is AnnouncementPlacement =>
	typeof value === "string" && (ANNOUNCEMENT_PLACEMENTS as readonly string[]).includes(value);

export const isAnnouncementTargetView = (value: unknown): value is AnnouncementTargetView =>
	typeof value === "string" && (ANNOUNCEMENT_TARGET_VIEWS as readonly string[]).includes(value);

export const defaultPlacementForKind = (kind: AnnouncementKind): AnnouncementPlacement => (kind === "banner" ? "top_bar" : "bottom_right");

/** Maps a tab URL (`about:*` or `https://...`) to its announcement target view bucket. */
export function resolveAnnouncementView(url: string | undefined | null): AnnouncementTargetView | null {
	if (!url) return "newtab";
	const raw = url.trim().toLowerCase();
	if (!raw) return "newtab";
	if (raw.startsWith("about:")) {
		const page = raw.slice(6).split(/[?#]/)[0];
		if (!page || page === "newtab" || page === "home") return "newtab";
		if (page === "games") return "games";
		if (page === "music" || page === "player" || page === "library") return "music";
		if (page === "store") return "store";
		if (page === "social") return "social";
		if (page === "account" || page === "profile") return "account";
		if (page === "settings") return "settings";
		if (page === "extensions") return "extensions";
		return null;
	}
	if (/^https?:\/\//i.test(raw)) return "web";
	return null;
}

/** Empty `targetViews` shows everywhere; otherwise matches only the listed views. */
export function matchesAnnouncementView(targetViews: readonly AnnouncementTargetView[] | undefined, url: string | undefined | null): boolean {
	if (!targetViews || targetViews.length === 0) return true;
	const current = resolveAnnouncementView(url);
	return current !== null && targetViews.includes(current);
}

export const ANNOUNCEMENT_ACCENTS = ["#fb74fe", "#38bdf8", "#34d399", "#fbbf24", "#f97316", "#f43f5e", "#a78bfa"] as const;

export const ANNOUNCEMENT_TONE_META: Record<AnnouncementTone, { label: string; color: string }> = {
	accent: { label: "Brand Accent", color: "#fb74fe" },
	info: { label: "Info", color: "#38bdf8" },
	success: { label: "Good News", color: "#34d399" },
	warning: { label: "Heads Up", color: "#fbbf24" },
	danger: { label: "Urgent", color: "#f43f5e" },
};

export const ANNOUNCEMENT_AUTO_HIDE_PRESETS = [
	{ seconds: 0, label: "Stay until closed / taken down" },
	{ seconds: 8, label: "Auto-hide after 8s" },
	{ seconds: 15, label: "Auto-hide after 15s" },
	{ seconds: 30, label: "Auto-hide after 30s" },
	{ seconds: 60, label: "Auto-hide after 60s" },
] as const;

export interface PublicAnnouncement {
	id: string;
	/** Changes every time the announcement is pushed live, so re-pushing shows again to users who dismissed an earlier run. */
	pushKey: string;
	title: string;
	message: string;
	kind: AnnouncementKind;
	tone: AnnouncementTone;
	accent: string | null;
	actionLabel: string | null;
	actionUrl: string | null;
	dismissible: boolean;
	autoHideSeconds: number;
	audience: AnnouncementAudience;
	placement: AnnouncementPlacement;
	targetViews: AnnouncementTargetView[];
	publishedAt: string;
	expiresAt: string | null;
}

export interface AdminAnnouncement {
	id: string;
	title: string;
	message: string;
	kind: AnnouncementKind;
	tone: AnnouncementTone;
	accent: string | null;
	actionLabel: string | null;
	actionUrl: string | null;
	dismissible: boolean;
	autoHideSeconds: number;
	audience: AnnouncementAudience;
	placement: AnnouncementPlacement;
	targetViews: AnnouncementTargetView[];
	status: AnnouncementStatus;
	publishedAt: string | null;
	expiresAt: string | null;
	takenDownAt: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface AdminAnnouncementInput {
	title: string;
	message: string;
	kind: AnnouncementKind;
	tone: AnnouncementTone;
	accent: string | null;
	actionLabel: string | null;
	actionUrl: string | null;
	dismissible: boolean;
	autoHideSeconds: number;
	audience: AnnouncementAudience;
	placement: AnnouncementPlacement;
	targetViews: AnnouncementTargetView[];
	status?: AnnouncementStatus;
	expiresAt: string | null;
}

/**
 * Only allows internal Fracital `about:*` pages or `https://` / `http://` links for announcement CTA buttons
 * (rejects `javascript:`, `data:`, and other executable schemes).
 */
export function isSafeAnnouncementActionUrl(raw: string): boolean {
	const value = raw.trim();
	if (!value) return true;
	if (/^about:[a-z0-9][a-z0-9._/?=&%-]*$/i.test(value)) return true;
	try {
		const u = new URL(value);
		return u.protocol === "https:" || u.protocol === "http:";
	} catch {
		return false;
	}
}

export interface AnnouncementPreset {
	name: string;
	description: string;
	draft: Omit<AdminAnnouncementInput, "status">;
}

export const ANNOUNCEMENT_PRESETS: AnnouncementPreset[] = [
	{
		name: "Feature Drop Toast",
		description: "Corner toast announcing a new feature with a button to open it.",
		draft: {
			title: "New update just landed",
			message: "Check out the newest additions in the Web Store and let us know what you think.",
			kind: "toast",
			tone: "accent",
			accent: "#fb74fe",
			actionLabel: "Open Store",
			actionUrl: "about:store",
			dismissible: true,
			autoHideSeconds: 0,
			audience: "all",
			placement: "bottom_right",
			targetViews: [],
			expiresAt: null,
		},
	},
	{
		name: "Maintenance Heads-Up",
		description: "Full-width bar at the very top warning everyone before a quick restart.",
		draft: {
			title: "Quick server restart in 5 minutes",
			message: "Save your game progress — everything will be right back up in under a minute.",
			kind: "banner",
			tone: "warning",
			accent: null,
			actionLabel: null,
			actionUrl: null,
			dismissible: true,
			autoHideSeconds: 0,
			audience: "all",
			placement: "top_bar",
			targetViews: [],
			expiresAt: null,
		},
	},
	{
		name: "New Tab Spotlight",
		description: "Inline notice embedded right inside the New Tab page.",
		draft: {
			title: "Fresh themes & games just arrived",
			message: "Check out what's new in the Store or jump into a featured game.",
			kind: "banner",
			tone: "accent",
			accent: "#fb74fe",
			actionLabel: "Open Store",
			actionUrl: "about:store",
			dismissible: true,
			autoHideSeconds: 0,
			audience: "all",
			placement: "inline",
			targetViews: ["newtab"],
			expiresAt: null,
		},
	},
	{
		name: "Urgent Alert Banner",
		description: "Pinned urgent banner at the upmost top that stays visible until you take it down.",
		draft: {
			title: "Service notice",
			message: "We are investigating an upstream issue right now. Hang tight — updates coming shortly.",
			kind: "banner",
			tone: "danger",
			accent: null,
			actionLabel: null,
			actionUrl: null,
			dismissible: false,
			autoHideSeconds: 0,
			audience: "all",
			placement: "top_bar",
			targetViews: [],
			expiresAt: null,
		},
	},
	{
		name: "Live Event / Promo Push",
		description: "Flash toast nudging signed-in members to join a live event.",
		draft: {
			title: "Live giveaway is open now!",
			message: "Hop in and check your progress before spots fill up.",
			kind: "toast",
			tone: "success",
			accent: null,
			actionLabel: "View Account",
			actionUrl: "about:account",
			dismissible: true,
			autoHideSeconds: 15,
			audience: "all",
			placement: "bottom_right",
			targetViews: [],
			expiresAt: null,
		},
	},
];

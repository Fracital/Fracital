import {
	ChatBubbleLeftRightIcon,
	CheckBadgeIcon,
	ClockIcon,
	CodeBracketIcon,
	Cog6ToothIcon,
	DocumentIcon,
	FolderIcon,
	GlobeAltIcon,
	LightBulbIcon,
	MusicalNoteIcon,
	NewspaperIcon,
	NoSymbolIcon,
	PlayCircleIcon,
	PlayIcon,
	PuzzlePieceIcon,
	ShieldCheckIcon,
	ShoppingBagIcon,
	SignalIcon,
	UserCircleIcon,
} from "@heroicons/react/24/solid";
import { createId } from "@paralleldrive/cuid2";
import { lazy, type ReactNode } from "react";
import { NowPlayingTabIcon } from "../components/NowPlayingTabIcon";
import { useMusicStore, useTabsStore } from "../store";
import Home from "../views/Home";
import { nowPlayingTitle } from "./playback";

// Every page but the new tab page loads the first time it's opened, not with the app (App.tsx gives each its own
// Suspense). Pages that export by name are picked out of their module.
const Account = lazy(() => import("../views/Account").then(m => ({ default: m.Account })));
const AdminDashboard = lazy(() => import("../views/AdminDashboard").then(m => ({ default: m.AdminDashboard })));
const ArtistPanel = lazy(() => import("../views/ArtistPanel").then(m => ({ default: m.ArtistPanel })));
const Blocked = lazy(() => import("../views/Blocked"));
const Blog = lazy(() => import("../views/Blog"));
const Chat = lazy(() => import("../views/Chat"));
const DigitalLibrary = lazy(() => import("../views/DigitalLibrary").then(m => ({ default: m.DigitalLibrary })));
const Extensions = lazy(() => import("../views/Extensions"));
const Feedback = lazy(() => import("../views/Feedback"));
const Files = lazy(() => import("../views/Files/Files"));
const Games = lazy(() => import("../views/Games"));
const History = lazy(() => import("../views/History"));
const MusicLibrary = lazy(() => import("../views/Music/MusicLibrary").then(m => ({ default: m.MusicLibrary })));
const MusicPlayer = lazy(() => import("../views/Music/MusicPlayer").then(m => ({ default: m.MusicPlayer })));
const Profile = lazy(() => import("../views/Profile"));
const Settings = lazy(() => import("../views/Settings"));
const Social = lazy(() => import("../views/Social"));
const Store = lazy(() => import("../views/Store"));
const Subscriptions = lazy(() => import("../views/Subscriptions"));
const TextEditor = lazy(() => import("../views/TextEditor").then(m => ({ default: m.TextEditor })));

export interface AboutPage {
	name: string;
	component: React.ComponentType<any>;
	icon?: ReactNode;
	title?: string;
	/** Tab title for a given query, when it depends on the section shown. */
	titleFor?: (query: string | undefined) => string;
	/** Tab icon for a given query, when it depends on the section shown. */
	iconFor?: (query: string | undefined) => ReactNode | undefined;
	queryFields?: string[];
	hasQuery?: boolean;
}

/**
 * Central registry for all about: pages.
 *
 * To add a new page:
 * 1. Import your component at the top of this file
 * 2. Add an entry to this object with your page name as the key
 * 3. That's it! The page will automatically be rendered when navigating to about:yourpage
 *
 * Example:
 * ```ts
 * import MyNewPage from "../views/MyNewPage";
 *
 * mypage: {
 *   name: "mypage",
 *   component: MyNewPage,
 *   icon: <SomeIcon className="size-5" />,
 *   title: "My Page Title",
 *   hasQuery: true  // if your page uses URL query params
 * }
 * ```
 */
export const aboutPages: Record<string, AboutPage> = {
	newtab: {
		name: "newtab",
		component: Home,
		icon: <GlobeAltIcon className="size-5" />,
		title: "New Tab",
		// about:newtab?fyp is the For You mode.
		hasQuery: true,
	},
	settings: {
		name: "settings",
		component: Settings,
		icon: <Cog6ToothIcon className="size-5" />,
		title: "Settings",
	},
	music: {
		name: "music",
		component: MusicLibrary,
		icon: <MusicalNoteIcon className="size-5" />,
		title: "Music",
		// The Digital Library is the default section (about:music, about:music?digilib&…).
		titleFor: query => {
			const section = (query ?? "").split("&")[0];
			return section === "player" ? nowPlayingTitle() : section === "library" ? "My Music" : section === "upload" ? "Upload Music" : "Music";
		},
		// Now Playing shows the song's cover.
		iconFor: query => {
			const cover = (query ?? "").split("&")[0] === "player" ? useMusicStore.getState().currentTrack?.cover : undefined;
			return cover ? <NowPlayingTabIcon cover={cover} /> : undefined;
		},
		hasQuery: true,
	},
	player: {
		name: "player",
		component: MusicPlayer,
		icon: <PlayCircleIcon className="size-5" />,
		title: "Music Player",
		hasQuery: true,
	},
	files: {
		name: "files",
		component: Files,
		icon: <FolderIcon className="size-5" />,
		title: "Files",
		hasQuery: true,
	},
	games: {
		name: "games",
		component: Games,
		icon: <PlayIcon className="size-5" />,
		title: "Games",
		hasQuery: true,
	},
	chat: {
		name: "chat",
		component: Chat,
		icon: <ChatBubbleLeftRightIcon className="size-5" />,
		title: "Chat",
	},
	// Where a tab goes when the active tab profile blocks a site (profileRules.ts).
	blocked: {
		name: "blocked",
		component: Blocked,
		icon: <NoSymbolIcon className="size-5" />,
		title: "Blocked",
		hasQuery: true,
	},
	history: {
		name: "history",
		component: History,
		icon: <ClockIcon className="size-5" />,
		title: "History",
	},
	blog: {
		name: "blog",
		component: Blog,
		icon: <NewspaperIcon className="size-5" />,
		title: "Blog",
		hasQuery: true,
	},
	feedback: {
		name: "feedback",
		component: Feedback,
		icon: <LightBulbIcon className="size-5" />,
		title: "Feedback",
	},
	subscriptions: {
		name: "subscriptions",
		component: Subscriptions,
		icon: <CheckBadgeIcon className="size-5" />,
		title: "Premium",
	},
	extensions: {
		name: "extensions",
		component: Extensions,
		icon: <PuzzlePieceIcon className="size-5" />,
		title: "Extensions",
	},
	store: {
		name: "store",
		component: Store,
		icon: <ShoppingBagIcon className="size-5" />,
		title: "Web Store",
		hasQuery: true,
	},
	social: {
		name: "social",
		component: Social,
		icon: <ChatBubbleLeftRightIcon className="size-5" />,
		title: "Social",
	},
	// Someone's profile: about:user?<username or account id>.
	user: {
		name: "user",
		component: Profile,
		icon: <UserCircleIcon className="size-5" />,
		title: "Profile",
		titleFor: query => {
			const handle = decodeURIComponent(query ?? "").trim();
			return handle && !/^[A-Za-z0-9]{20,}$/.test(handle) ? `@${handle.replace(/^@/, "")}` : "Profile";
		},
		hasQuery: true,
	},
	account: {
		name: "account",
		component: Account,
		icon: <UserCircleIcon className="size-5" />,
		title: "Fracital Account",
		hasQuery: true,
	},
	code: {
		name: "code",
		component: TextEditor,
		icon: <CodeBracketIcon className="size-5" />,
		title: "Studio",
		titleFor: query => {
			if (!query) return "Studio";
			const params = new URLSearchParams(query);
			const path = params.get("path");
			if (path) {
				const base = decodeURIComponent(path).split("/").filter(Boolean).pop();
				if (base) return `${base} — Studio`;
			}
			const ext = params.get("ext");
			if (ext) return `${decodeURIComponent(ext)} — Studio`;
			if (params.get("new-ext") === "1") return "New Extension — Studio";
			return "Studio";
		},
		hasQuery: true,
	},
	text: {
		name: "text",
		component: TextEditor,
		icon: <DocumentIcon className="size-5" />,
		title: "Studio",
		queryFields: ["path"],
		hasQuery: true,
	},
	artists: {
		name: "artists",
		component: ArtistPanel,
		icon: <CheckBadgeIcon className="size-5" />,
		title: "Fracital for Artists",
		hasQuery: true,
	},
	admin: {
		name: "admin",
		component: AdminDashboard,
		icon: <ShieldCheckIcon className="size-5" />,
		title: "Admin Dashboard",
		hasQuery: true,
	},
	// Legacy: about:library URLs are rewritten to about:music?digilib (see aboutAlias.ts).
	library: {
		name: "library",
		component: DigitalLibrary,
		icon: <SignalIcon className="size-5" />,
		title: "Digital Library",
		hasQuery: true,
	},
};

/** Focuses the existing Music tab on its Digital Library section (navigating it to `query`) or opens a new one. */
export const openLibraryPage = (query: string, title?: string) => {
	const { tabs, setCurrentTab, newTab } = useTabsStore.getState();
	const full = query ? `digilib&${query}` : "digilib";
	title = query ? title : undefined;
	const existing = tabs.find(t => t.current && getPageFromUrl(t.url) === "music") ?? tabs.find(t => getPageFromUrl(t.url) === "music");
	if (existing) {
		setCurrentTab(existing.id);
		updatePageTab(existing.id, "music", { query: full, title: title || "Music" });
		return;
	}
	const url = `about:music?${full}`;
	newTab({ id: createId(), title: title || "Music", icon: aboutPages.music.icon, url, displayUrl: url });
};

export const getPageFromUrl = (url: string): string | null => {
	if (!url.includes("about:")) return null;
	return url.replace("about:", "").split("?")[0];
};

export const getQueryFromUrl = (url: string): string | undefined => {
	if (!url.includes("?")) return undefined;
	return url.split("?")[1];
};

/**
 * Updates a tab's title and URL based on the current page state.
 * This should be called by pages when their content changes (e.g., selecting a specific item).
 *
 * @param tabId - The ID of the tab to update
 * @param pageName - The name of the about page (e.g., "games", "music")
 * @param options - Optional parameters for custom title/URL
 */
export const updatePageTab = (
	tabId: string,
	pageName: string,
	options?: {
		title?: string;
		query?: string;
	},
) => {
	const pageConfig = aboutPages[pageName];
	if (!pageConfig) return;

	const baseUrl = `about:${pageName}`;
	const url = options?.query ? `${baseUrl}?${options.query}` : baseUrl;
	const title = options?.title || pageConfig.title || pageName;

	// Skip redundant dispatches when the tab already matches (prevents query <-> state sync loops).
	const current = useTabsStore.getState().tabs.find(t => t.id === tabId);
	if (current && current.url === url && current.title === title) return;

	// Dispatch navigation event
	const event = new CustomEvent("navigate", {
		detail: {
			url,
			title,
			icon: pageConfig.icon,
			displayUrl: url,
			id: tabId,
		},
	});
	window.dispatchEvent(event);
};

import { createId } from "@paralleldrive/cuid2";
import { useTabsStore } from "../store";
import { aboutPages, getPageFromUrl } from "./aboutPages";

export const STUDIO_OPEN_EVENT = "fracital:studio-open";

export interface OpenStudioOptions {
	/** VFS file path to open in an editor tab (e.g. `/settings.json`). */
	path?: string;
	/** Installed user extension ID to open as a multi-file project. */
	extId?: string;
	/** Start a brand new extension project in Studio. */
	newExt?: boolean;
	/** Optional tab title override. */
	title?: string;
}

const buildStudioUrl = ({ path, extId, newExt }: OpenStudioOptions): string => {
	const params = new URLSearchParams();
	if (path) params.set("path", path);
	else if (extId) params.set("ext", extId);
	else if (newExt) params.set("new-ext", "1");
	const q = params.toString();
	return q ? `about:code?${q}` : "about:code";
};

const defaultTitleFor = ({ path, extId, newExt, title }: OpenStudioOptions): string => {
	if (title) return title;
	if (path) {
		const base = path.split("/").filter(Boolean).pop();
		return base ? `${base} — Studio` : "Studio";
	}
	if (extId) return `${extId} — Studio`;
	if (newExt) return "New Extension — Studio";
	return "Studio";
};

/**
 * Opens a VFS file or Extension project inside Fracital Studio (`about:code`).
 * Reuses an already-open Studio tab (opening a new inner editor tab) instead of spawning duplicate browser tabs.
 */
export const openInStudio = (options: OpenStudioOptions = {}): void => {
	const { tabs, setCurrentTab, updateTab, newTab } = useTabsStore.getState();
	const url = buildStudioUrl(options);
	const title = defaultTitleFor(options);

	const isStudio = (u: string) => {
		const page = getPageFromUrl(u);
		return page === "code" || page === "text";
	};

	const existing = tabs.find(t => t.current && isStudio(t.url)) ?? tabs.find(t => isStudio(t.url));
	if (existing) {
		updateTab(existing.id, { url, displayUrl: url, title, icon: aboutPages.code.icon });
		setCurrentTab(existing.id);
		window.dispatchEvent(new CustomEvent<OpenStudioOptions>(STUDIO_OPEN_EVENT, { detail: options }));
		return;
	}

	newTab({
		id: createId(),
		title,
		icon: aboutPages.code.icon,
		url,
		displayUrl: url,
		current: true,
	});
};

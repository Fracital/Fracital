import { useEffect, useRef } from "react";
import type { TabProps } from "../components/Tab";
import { usePanelsStore, useSettingsStore, useTabsStore } from "../store";
import { TAB_VIEW_SETTING } from "../types";
import { aboutPages, getPageFromUrl, getQueryFromUrl } from "../libs/aboutPages";

interface ViewProps {
	children: React.ReactNode;
	id?: string;
}

export const View = ({ children, id }: ViewProps) => {
	// This tab and which tab is open, not the list: any tab's change rendered every page's view again.
	const tab = useTabsStore(state => (id ? state.tabs.find(t => t.id === id) : undefined));
	const currentId = useTabsStore(state => state.tabs.find(t => t.current === true)?.id);
	const updateTab = useTabsStore(state => state.updateTab);
	const lastUrlRef = useRef<string>("");
	// The open tab view shows every tab's page in its card.
	const tabView = useSettingsStore(state => state.settings[TAB_VIEW_SETTING] === true);
	const tabViewOpen = usePanelsStore(state => state.tabViewOpen);
	const previewing = tabView && tabViewOpen;

	useEffect(() => {
		if (!id || !tab || !tab.url.includes("about:")) return;

		if (lastUrlRef.current === tab.url) return;
		lastUrlRef.current = tab.url;

		const pageName = getPageFromUrl(tab.url);
		if (!pageName || !aboutPages[pageName]) return;

		const pageConfig = aboutPages[pageName];
		const query = getQueryFromUrl(tab.url);
		const title = pageConfig.titleFor?.(query) ?? pageConfig.title ?? pageName;

		if (tab.title !== title || !tab.icon) {
			updateTab(id, {
				title,
				icon: pageConfig.iconFor?.(query) ?? pageConfig.icon,
			});
		}
	}, [id, tab]);

	return (
		<div
			className={
				"absolute inset-0 duration-150" +
				" " +
				// invisible once faded (visibility changes at the end of the transition): a hidden page is no longer painted.
				`
            ${currentId && currentId !== id && !previewing ? "opacity-0 translate-y-2 pointer-events-none invisible inset-shadow-(--inset-shadow-primary)" : ""}
        `
			}
		>
			{children}
		</div>
	);
};

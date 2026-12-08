import { useEffect, useRef } from "react";
import { ErrorBoundary } from "../components/common/ErrorBoundary";
import type { TabProps } from "../components/Tab";
import { usePanelsStore, useSettingsStore, useTabsStore } from "../store";
import { TAB_VIEW_SETTING } from "../types";
import { aboutPages, getPageFromUrl, getQueryFromUrl, updatePageTab } from "../libs/aboutPages";

interface ViewProps {
	children: React.ReactNode;
	id?: string;
	/** Explicit visibility override from App (covers active tab, split tiles, TabView, and split-picker live previews). */
	hidden?: boolean;
}

export const View = ({ children, id, hidden: hiddenProp }: ViewProps) => {
	// Select only the specific fields View needs so history/displayUrl/other-tab updates never re-render this page wrapper.
	const tabUrl = useTabsStore(state => (id ? state.tabs.find(t => t.id === id)?.url : undefined));
	const tabTitle = useTabsStore(state => (id ? state.tabs.find(t => t.id === id)?.title : undefined));
	const tabHasIcon = useTabsStore(state => (id ? Boolean(state.tabs.find(t => t.id === id)?.icon) : false));
	const isHidden = useTabsStore(state => {
		if (hiddenProp !== undefined) return hiddenProp;
		const currentId = state.tabs.find(t => t.current === true)?.id;
		if (!currentId || currentId === id) return false;
		if (id && state.splits.some(s => s.tabIds.includes(currentId) && s.tabIds.includes(id))) return false;
		return true;
	});
	const updateTab = useTabsStore(state => state.updateTab);
	const lastUrlRef = useRef<string>("");
	// The open tab view shows every tab's page in its card.
	const tabView = useSettingsStore(state => state.settings[TAB_VIEW_SETTING] === true);
	const tabViewOpen = usePanelsStore(state => state.tabViewOpen);
	const previewing = tabView && tabViewOpen;

	useEffect(() => {
		if (!id || !tabUrl || !tabUrl.includes("about:")) return;

		if (lastUrlRef.current === tabUrl) return;
		lastUrlRef.current = tabUrl;

		const pageName = getPageFromUrl(tabUrl);
		if (!pageName || !aboutPages[pageName]) return;

		const pageConfig = aboutPages[pageName];
		const query = getQueryFromUrl(tabUrl);
		const title = pageConfig.titleFor?.(query) ?? pageConfig.title ?? pageName;

		if (tabTitle !== title || !tabHasIcon) {
			updateTab(id, {
				title,
				icon: pageConfig.iconFor?.(query) ?? pageConfig.icon,
			});
		}
	}, [id, tabUrl, tabTitle, tabHasIcon, updateTab]);

	const tabHidden = hiddenProp !== undefined ? hiddenProp : isHidden && !previewing;

	return (
		<div
			data-tab-hidden={tabHidden ? "true" : undefined}
			className={
				"@container/tab absolute inset-0 duration-150" +
				" " +
				// invisible once faded (visibility changes at the end of the transition): a hidden page is no longer painted.
				`
            ${tabHidden ? "opacity-0 translate-y-2 pointer-events-none invisible inset-shadow-(--inset-shadow-primary)" : ""}
        `
			}
		>
			<ErrorBoundary scope="view" resetKey={tabUrl ?? ""} context={tabUrl} onGoHome={id ? () => updatePageTab(id, "home") : undefined}>
				{children}
			</ErrorBoundary>
		</div>
	);
};

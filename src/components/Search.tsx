import { MagnifyingGlassIcon } from "@heroicons/react/24/solid";
import { createId } from "@paralleldrive/cuid2";
import { type ChangeEvent, memo, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { aboutPages, getPageFromUrl, getQueryFromUrl } from "../libs/aboutPages";
import { appRoot } from "../libs/cloak";
import { navigationEvent } from "../libs/eventBus";
import { useHolyAttr } from "../libs/holy-attr";
import { recordSearch } from "../libs/omni/searchHistory";
import { isSearchQuery, searchUrl, urlFromInput } from "../libs/searchEngines";
import XOR from "../libs/XOR";
import { useTabsStore } from "../store";
import { HolyText } from "./common/HolyText";
import { type OmniTarget, useOmniBox } from "../libs/omni/useOmniBox";
import type { TabProps } from "./Tab";

/**
 * Large screens: the bar fits its URL, between 22rem and half the screen, leaving room for the rest of the
 * top bar. Smaller screens: it fills the space it has.
 */
const URL_WIDTH = "xl:flex-none xl:w-[clamp(22rem,var(--url-w),50vw)]";

/** An about: page's tab title and icon, from the registry (the new tab page keeps no icon). */
const pageInfo = (url: string): { title: string; icon: ReactNode | null } => {
	const page = aboutPages[getPageFromUrl(url) ?? ""];
	if (!page || page.name === "newtab") return { title: "New Tab", icon: null };
	const q = getQueryFromUrl(url);
	return { title: page.titleFor?.(q) ?? page.title ?? "New Tab", icon: page.iconFor?.(q) ?? page.icon ?? null };
};

interface SearchProps {
	tab?: TabProps;
}

export const Search = memo(function Search({ tab }: SearchProps) {
	// The open tab, not the whole list: every copy of the bar (one per tab) re-rendered on any tab's change.
	const currentTab = useTabsStore(state => state.tabs.find(tab => tab.current === true));
	const newTab = useTabsStore(state => state.newTab);

	const searchRef = useRef<HTMLDivElement>(null);
	const inputRef = useRef<HTMLInputElement>(null);

	const [searchFocused, setSearchFocused] = useState(false);
	const [hasQuery, setHasQuery] = useState(XOR.decode(tab?.displayUrl ?? "") || false);

	/** Opens a page in this tab (or a first tab), as a browser does, and gives the page the focus. */
	const openUrl = ({ url, displayUrl, title, icon }: OmniTarget) => {
		if (useTabsStore.getState().tabs.length < 1) newTab({ title, id: createId(), url, current: true, displayUrl, icon });
		else navigationEvent({ url, icon, title, displayUrl, id: tab?.id ?? currentTab?.id ?? "" });
		setHasQuery(true);
		// Done typing, as in a browser. An auto-hidden top bar stays up while the address bar has focus (Shell).
		inputRef.current?.blur();
	};

	/** What was typed, as an address or a search. */
	const searchHandler = (query: string) => {
		const q = query.trim();
		if (!q) return;
		if (isSearchQuery(q)) recordSearch(q);
		const url = isSearchQuery(q) ? searchUrl(q) : urlFromInput(q);
		const info = url.includes("about:") ? pageInfo(url) : { title: "New Tab", icon: null };
		openUrl({ url, displayUrl: q, title: info.title, icon: info.icon });
	};

	const acceptHintAttr = useHolyAttr({ title: "Press Tab or Right Arrow to complete" });

	// On large screens the bar is sized to its text (see URL_WIDTH below), so track what it shows.
	const [text, setText] = useState("");
	/** What the user has typed since focusing: the suggestions are for this, not for the address already shown. */
	const [typed, setTyped] = useState("");
	const measureRef = useRef<HTMLSpanElement>(null);
	const [textWidth, setTextWidth] = useState(0);

	// The bar shows the open tab's address when the tab or its address changes, not on every change to the tab (a
	// title, the page's history), and never over what's being typed into it for that same tab — unless the user
	// explicitly triggered a navigation (Home button, back/forward, quick link, etc.), which bumps `navNonce`.
	const shownTabId = useRef<string | undefined>(undefined);
	const shownNavNonce = useRef<number | undefined>(undefined);
	const currentId = currentTab?.id;
	const currentAddress = currentTab?.displayUrl ?? currentTab?.url;
	const currentNavNonce = currentTab?.navNonce;
	// biome-ignore lint/correctness/useExhaustiveDependencies: searchFocused is read, not followed: blurring must not put the address back over the typing.
	useEffect(() => {
		if (!inputRef.current || currentId === undefined || currentAddress === undefined) return;
		const sameTab = shownTabId.current === currentId;
		const userNavigated = sameTab && shownNavNonce.current !== currentNavNonce;
		shownTabId.current = currentId;
		shownNavNonce.current = currentNavNonce;
		if (sameTab && searchFocused && !userNavigated) return;
		inputRef.current.value = currentAddress;
		setHasQuery(!!currentAddress);
		setText(currentAddress);
		setTyped("");
		if (userNavigated && searchFocused) inputRef.current.blur();
	}, [currentId, currentAddress, currentNavNonce]);

	// Only the bar of the tab on screen can have focus, so the hidden copies never open a dropdown.
	const isCurrent = !tab || tab.current === true;
	const omni = useOmniBox({
		inputRef,
		anchorRef: searchRef,
		query: typed,
		enabled: searchFocused && isCurrent,
		onNavigate: openUrl,
		onFill: value => {
			if (inputRef.current) inputRef.current.value = value;
			setText(value);
			setTyped(value);
			setHasQuery(!!value);
		},
		onSubmitPlain: searchHandler,
	});

	useLayoutEffect(() => {
		if (measureRef.current) setTextWidth(measureRef.current.scrollWidth);
	}, [text, omni.ghost?.suffix]);

	return (
		<div
			className={
				"flex w-full min-w-0 items-center gap-1.5 duration-250" +
				" " +
				`
					${tab && tab.current !== true ? "absolute inset-x-0 translate-y-8 opacity-0 pointer-events-none" : ""}
				`
			}
		>
			<div
				ref={searchRef}
				// The text plus the side padding and search button.
				style={{ "--url-w": `${textWidth + 88}px` } as React.CSSProperties}
				className={
					`flex flex-1 min-w-0 ${URL_WIDTH} items-center bg-(--secondary) h-12 gap-1 rounded-2xl cursor-text duration-150` +
					" " +
					`
                ${searchFocused ? "inset-shadow-(--inset-shadow-accent)" : "inset-shadow-(--inset-shadow-primary)"}
            `
				}
				onMouseDown={() => {
					if (appRoot().activeElement !== inputRef.current) {
						setSearchFocused(true);
						if (inputRef.current) {
							inputRef.current.focus();
						}
					}
				}}
			>
				<div className={"relative flex flex-1 min-w-0 items-center justify-start h-full z-10 overflow-hidden duration-150"}>
					{/* Invisible copy of the text (plus any inline completion), only used to measure its width. */}
					<span ref={measureRef} aria-hidden className="invisible absolute left-0 top-0 whitespace-pre font-medium pointer-events-none">
						{text ? `${text}${omni.ghost?.suffix ?? ""}` : <HolyText text="Search or enter a URL" />}
					</span>
					<span
						className={
							"absolute left-4 right-0 truncate font-semibold ease-in-out pointer-events-none" +
							" " +
							`
                        ${hasQuery ? "opacity-0 -translate-x-1 duration-100" : "duration-150"}
                        ${searchFocused ? "text-(--text-primary)" : "text-(--text-secondary)"}
                    `
						}
					>
						<HolyText text="Search or enter a URL" />
					</span>
					{/* Inline ghost completion ("rest of sentence") aligned pixel-for-pixel with the typed text. */}
					{omni.ghost && (
						<div aria-hidden className="pointer-events-none absolute inset-0 flex items-center pl-4 overflow-hidden whitespace-pre font-medium">
							<span className="invisible">{typed}</span>
							<span className="text-(--text-tertiary)/70">{omni.ghost.suffix}</span>
						</div>
					)}
					<input
						id="input"
						ref={inputRef}
						type="text"
						{...omni.inputProps}
						className="size-full min-w-0 pl-4 bg-transparent text-(--text-secondary) font-medium focus:outline-none focus:ring-0 z-10"
						onFocus={() => {
							setSearchFocused(true);
						}}
						onBlur={() => {
							setSearchFocused(false);
						}}
						onChange={(e: ChangeEvent) => {
							const value = (e.target as HTMLInputElement).value;
							setText(value);
							setTyped(value);
							setHasQuery(value !== "");
						}}
						onKeyDown={omni.onKeyDown}
					/>
				</div>
				{omni.ghost && (
					<button
						type="button"
						ref={acceptHintAttr.ref}
						{...acceptHintAttr.placeholder}
						onMouseDown={e => e.preventDefault()}
						onClick={() => omni.acceptGhost()}
						className="shrink-0 px-1.5 py-0.5 rounded-md border border-(--border-primary)/60 bg-(--tertiary)/70 text-[10px] font-semibold text-(--text-tertiary) hover:text-(--text-primary) cursor-pointer duration-150 z-20"
					>
						<HolyText text="Tab" />
					</button>
				)}
				<div className={"p-1.5 pl-0"}>
					<button
						type="button"
						className={"group flex items-center justify-center pl-1 p-2 cursor-pointer z-20"}
						onClick={() => {
							if (inputRef.current?.value === "") {
								inputRef.current?.focus();
								return;
							}
							if (typeof inputRef.current?.value === "string") searchHandler(inputRef.current.value);
						}}
					>
						<MagnifyingGlassIcon className="size-5 text-(--text-tertiary) group-hover:text-(--text-primary) stroke-current stroke-1 duration-150 pointer-events-none" />
					</button>
				</div>
			</div>
			{omni.dropdown}
		</div>
	);
});

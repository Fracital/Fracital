/**
 * Hook driving the omnibox dropdown, inline ghost completion, and keyboard navigation for
 * the address bar (Search.tsx) and the new tab page (Home.tsx). Kept in a pure `.ts` module
 * separate from the OmniDropdown component so Vite/SWC React Fast Refresh stays intact.
 */
import { createElement, type KeyboardEvent, type ReactNode, type RefObject, useCallback, useEffect, useId, useLayoutEffect, useMemo, useState } from "react";
import { useHoldBar } from "../../components/CollapsibleBar";
import { OmniDropdown } from "../../components/OmniBox";
import { inlineGhostCompletion, type Suggestion } from "./rank";
import { recordSearch } from "./searchHistory";
import { useOmniSuggestions } from "./useOmniSuggestions";
import { isSearchQuery } from "../searchEngines";

export interface OmniTarget {
	url: string;
	displayUrl: string;
	title: string;
	icon: string | ReactNode | null;
}

export interface UseOmniBoxOptions {
	inputRef: RefObject<HTMLInputElement | null>;
	/** The box the dropdown hangs under. */
	anchorRef: RefObject<HTMLElement | null>;
	query: string;
	/** The box has focus (and, in the top bar, belongs to the tab on screen). */
	enabled: boolean;
	onNavigate: (target: OmniTarget) => void;
	/** Tab / Right-Arrow pressed: put suggested text in the box. */
	onFill: (text: string) => void;
	/** Enter with no row highlighted: what the box did before it had suggestions. */
	onSubmitPlain: (text: string) => void;
}

const MIN_WIDTH = 360;

export function useOmniBox({ inputRef, anchorRef, query, enabled, onNavigate, onFill, onSubmitPlain }: UseOmniBoxOptions) {
	const listId = useId();
	const { ranked, loading } = useOmniSuggestions(query, enabled);
	const rows = ranked.rows;
	const [index, setIndex] = useState(-1);
	const [closed, setClosed] = useState(false);
	const [caretAtEnd, setCaretAtEnd] = useState(true);
	const open = enabled && !closed && rows.length > 0;
	useHoldBar(open);

	const syncCaret = useCallback(() => {
		const el = inputRef.current;
		if (!el) {
			setCaretAtEnd(false);
			return;
		}
		setCaretAtEnd(el.selectionStart === el.value.length && el.selectionEnd === el.value.length && el.scrollLeft === 0);
	}, [inputRef]);

	// New text or a new focus: nothing highlighted, list showing again, re-check caret.
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs on each change of the query or the focus on purpose
	useEffect(() => {
		setIndex(-1);
		setClosed(false);
		syncCaret();
	}, [query, enabled]);
	useEffect(() => {
		if (index >= rows.length) setIndex(-1);
	}, [rows.length, index]);

	// Inline ghost completion ("rest of sentence") shown directly inside the search input.
	const ghost = useMemo(() => {
		if (!enabled || closed || !caretAtEnd || !query.trim()) return null;
		return inlineGhostCompletion(query, rows, index);
	}, [enabled, closed, caretAtEnd, query, rows, index]);

	const acceptGhost = useCallback(() => {
		if (!ghost) return false;
		onFill(ghost.full);
		requestAnimationFrame(() => {
			const el = inputRef.current;
			if (el) {
				el.focus();
				el.setSelectionRange(ghost.full.length, ghost.full.length);
				setCaretAtEnd(true);
			}
		});
		return true;
	}, [ghost, onFill, inputRef]);

	const [rect, setRect] = useState<{ top: number; left: number; width: number } | null>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-measured when the row count changes the box's height
	useLayoutEffect(() => {
		if (!open) return;
		const place = () => {
			const r = anchorRef.current?.getBoundingClientRect();
			if (!r) return;
			const width = Math.min(Math.max(r.width, MIN_WIDTH), window.innerWidth - 16);
			setRect({ top: r.bottom + 6, left: Math.max(8, Math.min(r.left, window.innerWidth - width - 8)), width });
		};
		place();
		window.addEventListener("resize", place);
		return () => window.removeEventListener("resize", place);
	}, [open, rows.length, anchorRef]);

	const pick = useCallback(
		(row: Suggestion) => {
			setClosed(true);
			if (row.kind === "completion" || (row.kind === "search" && isSearchQuery(row.title))) {
				recordSearch(row.title);
			}
			if (row.run) row.run();
			else if (row.url) onNavigate({ url: row.url, displayUrl: row.displayUrl ?? row.url, title: row.title, icon: row.icon ?? null });
			inputRef.current?.blur();
		},
		[onNavigate, inputRef],
	);

	const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
		if (e.key === "Enter") {
			e.preventDefault();
			if (open && index >= 0 && rows[index]) {
				pick(rows[index]);
			} else {
				const trimmed = query.trim();
				if (trimmed && isSearchQuery(trimmed)) recordSearch(trimmed);
				onSubmitPlain(query);
			}
			return;
		}
		if (e.key === "ArrowRight" && ghost && caretAtEnd) {
			const el = inputRef.current;
			if (!el || (el.selectionStart === el.value.length && el.selectionEnd === el.value.length)) {
				e.preventDefault();
				acceptGhost();
				return;
			}
		}
		if (e.key === "Tab" && !e.shiftKey) {
			if (open && index >= 0 && rows[index]) {
				e.preventDefault();
				onFill(rows[index].fill ?? rows[index].url ?? rows[index].title);
				return;
			}
			if (ghost) {
				e.preventDefault();
				acceptGhost();
				return;
			}
		}
		if (!open) return;
		const move = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
		if (move) {
			e.preventDefault();
			// -1 is "nothing": down from it goes to the first row, up to the last.
			setIndex(i => (i + move < -1 ? rows.length - 1 : i + move >= rows.length ? -1 : i + move));
			return;
		}
		if (e.key === "Escape") {
			e.preventDefault();
			e.stopPropagation();
			setClosed(true);
		}
	};

	const inputProps = {
		role: "combobox",
		"aria-autocomplete": "both" as const,
		"aria-expanded": open,
		"aria-controls": listId,
		"aria-activedescendant": open && index >= 0 && rows[index] ? `${listId}-${rows[index].id}` : undefined,
		autoComplete: "off",
		spellCheck: false,
		onSelect: syncCaret,
		onScroll: syncCaret,
		onKeyUp: syncCaret,
	};

	const dropdown =
		open && rect
			? createElement(OmniDropdown, {
					listId,
					loading,
					rect,
					groups: ranked.groups,
					rows,
					index,
					query,
					onHover: setIndex,
					onPick: pick,
				})
			: null;

	return { inputProps, onKeyDown, dropdown, open, ghost, acceptGhost };
}

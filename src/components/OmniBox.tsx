/**
 * The omnibox dropdown portal rendered under an address or search box (driven by `useOmniBox`).
 * Exports only React components so Vite/SWC React Fast Refresh remains compatible.
 */
import { ArrowTrendingUpIcon, ClockIcon, GlobeAltIcon, MagnifyingGlassIcon, MusicalNoteIcon, PuzzlePieceIcon, Squares2X2Icon, UserCircleIcon, XMarkIcon } from "@heroicons/react/24/solid";
import { createPortal } from "react-dom";
import { portalTarget } from "../libs/cloak";
import { useHolyAttr } from "../libs/holy-attr";
import type { GroupKey, Suggestion, SuggestionGroup } from "../libs/omni/rank";
import { engineName } from "../libs/omni/sources";
import { HolyDynamic, HolyRich } from "./common/HolyRich";
import { HolyText } from "./common/HolyText";

const HEADERS: Partial<Record<GroupKey, string>> = {
	tab: "Open tabs",
	url: "Sites",
	page: "Pages",
	game: "Games",
	song: "Songs",
	artist: "Artists",
	completion: "Top searched & suggestions",
	topSearches: "Top searched",
	jump: "Jump back in",
	top: "Top sites",
};

const HINTS: Record<Suggestion["kind"], string> = {
	tab: "Switch to tab",
	url: "Open",
	page: "Open",
	game: "Play",
	song: "Play",
	artist: "Open",
	search: "Search",
	completion: "Search",
};

const KindIcon = ({ row }: { row: Suggestion }) => {
	const cls = "size-5 shrink-0 text-(--text-tertiary)";
	if (row.icon && typeof row.icon !== "string") return <span className="flex size-5 shrink-0 items-center justify-center [&>svg]:size-5">{row.icon}</span>;
	if (typeof row.icon === "string" && row.icon) return <img src={row.icon} alt="" aria-hidden className={`size-5 shrink-0 rounded ${row.kind === "song" || row.kind === "game" || row.kind === "artist" ? "object-cover" : ""}`} onError={e => (e.currentTarget.style.visibility = "hidden")} />;
	if (row.kind === "completion" && row.badge === "history") return <ClockIcon className={cls} />;
	if (row.kind === "completion" && row.badge === "trending") return <ArrowTrendingUpIcon className="size-5 shrink-0 text-(--accent)" />;
	switch (row.kind) {
		case "game":
			return <PuzzlePieceIcon className={cls} />;
		case "song":
			return <MusicalNoteIcon className={cls} />;
		case "artist":
			return <UserCircleIcon className={cls} />;
		case "tab":
			return <Squares2X2Icon className={cls} />;
		case "search":
		case "completion":
			return <MagnifyingGlassIcon className={cls} />;
		default:
			return <GlobeAltIcon className={cls} />;
	}
};

/** Renders a search completion with the matched prefix muted and the suggested rest-of-sentence emphasized. */
const HighlightedSuggestion = ({ title, query }: { title: string; query: string }) => {
	const trimmed = query.replace(/^\s+/, "");
	if (trimmed && title.toLowerCase().startsWith(trimmed.toLowerCase()) && title.length > trimmed.length) {
		const head = title.slice(0, trimmed.length);
		const tail = title.slice(trimmed.length);
		return (
			<span className="truncate">
				<span className="font-normal text-(--text-secondary)">{head}</span>
				<span className="font-bold text-(--text-primary)">{tail}</span>
			</span>
		);
	}
	return <span className="truncate font-medium">{title}</span>;
};

const RemoveSearchButton = ({ onRemove }: { onRemove: () => void }) => {
	const attr = useHolyAttr({ title: "Remove from top searches" });
	return (
		<button
			type="button"
			ref={attr.ref}
			{...attr.placeholder}
			onMouseDown={e => e.preventDefault()}
			onClick={e => {
				e.stopPropagation();
				onRemove();
			}}
			className="opacity-0 group-hover/row:opacity-100 p-1 rounded-md text-(--text-tertiary) hover:text-(--text-primary) hover:bg-[#8882] cursor-pointer duration-100"
		>
			<XMarkIcon className="size-3.5" />
		</button>
	);
};

interface OmniDropdownProps {
	listId: string;
	loading: boolean;
	rect: { top: number; left: number; width: number };
	groups: SuggestionGroup[];
	rows: Suggestion[];
	index: number;
	query: string;
	onHover: (index: number) => void;
	onPick: (row: Suggestion) => void;
}

export function OmniDropdown({ listId, loading, rect, groups, rows, index, query, onHover, onPick }: OmniDropdownProps) {
	return createPortal(
		// The input is the combobox: it keeps focus and names the highlighted option (aria-activedescendant), so the
		// options themselves take no focus and no keys.
		<div
			id={listId}
			role="listbox"
			aria-busy={loading}
			style={{ top: rect.top, left: rect.left, width: rect.width }}
			className="fixed z-50 flex max-h-[min(70vh,34rem)] flex-col gap-0.5 overflow-y-auto p-1.5 rounded-2xl text-(--text-primary) bg-(--secondary) inset-shadow-(--inset-shadow-primary) shadow-xl"
		>
			{groups.map(group => (
				// biome-ignore lint/a11y/useSemanticElements: a listbox's groups are plain containers, not fieldsets
				<div key={group.key} role="group" className="flex flex-col gap-0.5">
					{HEADERS[group.key] && <HolyText as="div" className="px-2.5 pt-1.5 pb-0.5 text-[11px] font-semibold uppercase tracking-wide text-(--text-tertiary)" text={HEADERS[group.key] as string} />}
					{group.rows.map(row => {
						const i = rows.indexOf(row);
						const active = i === index;
						return (
							// biome-ignore lint/a11y/useKeyWithClickEvents: the combobox input handles the keys for every option
							<div
								key={row.id}
								id={`${listId}-${row.id}`}
								role="option"
								tabIndex={-1}
								aria-selected={active}
								className={`group/row flex items-center gap-2.5 px-2.5 py-1.5 rounded-xl text-sm cursor-pointer ${active ? "bg-(--accent)/20" : "hover:bg-[#8881]"}`}
								onMouseDown={e => e.preventDefault()}
								onMouseEnter={() => onHover(i)}
								onClick={() => onPick(row)}
							>
								<KindIcon row={row} />
								<span className="flex min-w-0 flex-1 items-baseline gap-2">
									{row.kind === "search" && row.id === "default" ? (
										<HolyRich className="truncate font-medium">
											Search <HolyDynamic>{engineName()}</HolyDynamic> for “<HolyDynamic>{row.title}</HolyDynamic>”
										</HolyRich>
									) : row.kind === "url" && row.id === "default" ? (
										<HolyRich className="truncate font-medium">
											Go to <HolyDynamic>{row.title}</HolyDynamic>
										</HolyRich>
									) : row.kind === "completion" ? (
										<HighlightedSuggestion title={row.title} query={query} />
									) : (
										<>
											{/* The site's, song's or game's name: a data value. */}
											<span className="truncate font-medium">{row.title}</span>
											{/* The host or artist: a data value. */}
											{row.subtitle && <span className="truncate text-xs text-(--text-tertiary)">{row.subtitle}</span>}
										</>
									)}
								</span>
								{row.onRemove && <RemoveSearchButton onRemove={row.onRemove} />}
								<HolyText
									className={`shrink-0 text-[11px] ${active ? "text-(--text-secondary)" : "text-(--text-tertiary)"}`}
									text={row.badge === "trending" ? "Trending" : row.badge === "history" ? "Top search" : HINTS[row.kind]}
								/>
							</div>
						);
					})}
				</div>
			))}
		</div>,
		portalTarget(),
	);
}

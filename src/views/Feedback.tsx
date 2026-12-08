import {
	BugAntIcon,
	CheckCircleIcon,
	ChevronUpIcon,
	LightBulbIcon,
	LockClosedIcon,
	MagnifyingGlassIcon,
	MusicalNoteIcon,
	SparklesIcon,
	TrashIcon,
	UserCircleIcon,
	WrenchScrewdriverIcon,
} from "@heroicons/react/24/solid";
import { createId } from "@paralleldrive/cuid2";
import { type ComponentType, useCallback, useEffect, useMemo, useState } from "react";
import { HolyDynamic, HolyRich } from "../components/common/HolyRich";
import { HolyText } from "../components/common/HolyText";
import { SlidingPillGroup } from "../components/common/SlidingPillGroup";
import {
	feedbackApi,
	type FeatureRequest,
	REQUEST_CATEGORIES,
	REQUEST_STATUS_LABELS,
	REQUEST_TYPE_META,
	REQUEST_TYPES,
	type RequestCategory,
	type RequestStatus,
	type RequestType,
} from "../libs/feedback";
import { useHolyAttr } from "../libs/holy-attr";
import { useSettingsStore, useTabsStore } from "../store";

type BoardTab = "all" | "planned" | "shipped" | "mine";
type BoardSort = "votes" | "newest";

const TYPE_ICONS: Record<RequestType, ComponentType<{ className?: string }>> = {
	feature: SparklesIcon,
	improvement: WrenchScrewdriverIcon,
	content: MusicalNoteIcon,
	bug: BugAntIcon,
};

const typeBadgeCls = (type: RequestType, dark: boolean) => {
	switch (type) {
		case "feature":
			return dark ? "bg-purple-500/18 text-purple-300" : "bg-purple-500/14 text-purple-700";
		case "improvement":
			return dark ? "bg-sky-500/18 text-sky-300" : "bg-sky-500/14 text-sky-700";
		case "content":
			return dark ? "bg-(--accent)/18 text-(--accent)" : "bg-(--accent)/14 text-(--accent)";
		case "bug":
			return dark ? "bg-rose-500/18 text-rose-300" : "bg-rose-500/14 text-rose-700";
	}
};

const statusBadgeCls = (status: RequestStatus, dark: boolean) => {
	switch (status) {
		case "new":
			return dark ? "bg-amber-500/18 text-amber-300" : "bg-amber-500/15 text-amber-700";
		case "reviewing":
			return dark ? "bg-sky-500/18 text-sky-300" : "bg-sky-500/15 text-sky-700";
		case "planned":
			return dark ? "bg-purple-500/18 text-purple-300" : "bg-purple-500/15 text-purple-700";
		case "shipped":
			return dark ? "bg-emerald-500/18 text-emerald-300" : "bg-emerald-500/15 text-emerald-700";
		case "declined":
			return dark ? "bg-red-500/18 text-red-300" : "bg-red-500/15 text-red-700";
	}
};

const ago = (iso: string) => {
	const s = (Date.now() - new Date(iso).getTime()) / 1000;
	if (s < 60) return "just now";
	if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m ago`;
	if (s < 86400) return `${Math.round(s / 3600)}h ago`;
	return `${Math.round(s / 86400)}d ago`;
};

const openAccount = () =>
	useTabsStore.getState().newTab({
		id: createId(),
		url: "about:account",
		displayUrl: "about:account",
		title: "Fracital Account",
		icon: null,
		current: true,
	});

/** about:feedback — In-house feature request form + public upvote board. */
export default function Feedback() {
	const settings = useSettingsStore(s => s.settings);
	const dark = settings.brightness !== "light";

	const [requests, setRequests] = useState<FeatureRequest[] | null>(null);
	const [viewer, setViewer] = useState<{ signedIn: boolean; isAdmin: boolean }>({ signedIn: false, isAdmin: false });
	const [loadError, setLoadError] = useState("");

	// Board filters
	const [boardTab, setBoardTab] = useState<BoardTab>("all");
	const [sort, setSort] = useState<BoardSort>("votes");
	const [typeFilter, setTypeFilter] = useState<RequestType | "all">("all");
	const [query, setQuery] = useState("");

	// Submission form state
	const [reqType, setReqType] = useState<RequestType>("feature");
	const [category, setCategory] = useState<RequestCategory>("Browser / Proxy");
	const [title, setTitle] = useState("");
	const [body, setBody] = useState("");
	const [includeMeta, setIncludeMeta] = useState(true);
	const [submitting, setSubmitting] = useState(false);
	const [submitError, setSubmitError] = useState("");
	const [justSubmitted, setJustSubmitted] = useState(false);
	const [votingId, setVotingId] = useState<number | null>(null);

	const titleAttr = useHolyAttr({ placeholder: "Short, clear summary of your request…" });
	const bodyAttr = useHolyAttr({ placeholder: "Describe the workflow, problem, or idea in a few sentences…" });
	const searchAttr = useHolyAttr({ placeholder: "Search existing requests before submitting…" });
	const deleteTitleAttr = useHolyAttr({ title: "Delete your request" });

	const load = useCallback(async () => {
		setLoadError("");
		try {
			const res = await feedbackApi.list();
			setRequests(Array.isArray(res?.requests) ? res.requests : []);
			setViewer(res?.viewer ?? { signedIn: false, isAdmin: false });
		} catch (e) {
			setRequests([]);
			setLoadError(e instanceof Error ? e.message : "Could not load feedback board");
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault();
		if (!viewer.signedIn) {
			openAccount();
			return;
		}
		if (title.trim().length < 3 || body.trim().length < 5) {
			setSubmitError("Please enter a title (3+ chars) and a short description (5+ chars).");
			return;
		}
		setSubmitting(true);
		setSubmitError("");
		setJustSubmitted(false);
		try {
			const env = includeMeta ? `Theme: ${settings.theme || "default"} (${settings.brightness || "dark"}) · ${navigator.platform || "Web"}` : null;
			const { request } = await feedbackApi.create({
				type: reqType,
				category,
				title: title.trim(),
				body: body.trim(),
				env,
			});
			setRequests(prev => (prev ? [request, ...prev] : [request]));
			setTitle("");
			setBody("");
			setJustSubmitted(true);
		} catch (err) {
			setSubmitError(err instanceof Error ? err.message : "Submission failed");
		} finally {
			setSubmitting(false);
		}
	};

	const toggleVote = async (req: FeatureRequest) => {
		if (!viewer.signedIn) {
			openAccount();
			return;
		}
		if (votingId === req.id) return;
		setVotingId(req.id);
		const next = !req.voted;
		// Optimistic update
		setRequests(prev => (prev ? prev.map(r => (r.id === req.id ? { ...r, voted: next, votes: Math.max(0, r.votes + (next ? 1 : -1)) } : r)) : prev));
		try {
			const res = await feedbackApi.vote(req.id, next);
			setRequests(prev => (prev ? prev.map(r => (r.id === req.id ? { ...r, voted: res.voted, votes: res.votes } : r)) : prev));
		} catch {
			// Revert on error
			setRequests(prev => (prev ? prev.map(r => (r.id === req.id ? { ...r, voted: req.voted, votes: req.votes } : r)) : prev));
		} finally {
			setVotingId(null);
		}
	};

	const deleteOwn = async (req: FeatureRequest) => {
		if (!window.confirm(`Delete "${req.title}"?`)) return;
		try {
			await feedbackApi.removeOwn(req.id);
			setRequests(prev => (prev ? prev.filter(r => r.id !== req.id) : prev));
		} catch (err) {
			setLoadError(err instanceof Error ? err.message : "Could not delete request");
		}
	};

	const visible = useMemo(() => {
		if (!requests) return [];
		const q = query.trim().toLowerCase();
		const list = requests.filter(r => {
			if (boardTab === "mine") {
				if (!r.mine) return false;
			} else if (boardTab === "planned") {
				if (r.status !== "planned" && r.status !== "reviewing") return false;
			} else if (boardTab === "shipped") {
				if (r.status !== "shipped") return false;
			}
			if (typeFilter !== "all" && r.type !== typeFilter) return false;
			if (q && !(r.title.toLowerCase().includes(q) || r.body.toLowerCase().includes(q) || r.category.toLowerCase().includes(q))) return false;
			return true;
		});
		if (sort === "newest") {
			return [...list].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
		}
		return [...list].sort((a, b) => b.votes - a.votes || new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
	}, [requests, boardTab, typeFilter, query, sort]);

	const tabCounts = useMemo(() => {
		const list = requests ?? [];
		return {
			all: list.length,
			planned: list.filter(r => r.status === "planned" || r.status === "reviewing").length,
			shipped: list.filter(r => r.status === "shipped").length,
			mine: list.filter(r => r.mine).length,
		};
	}, [requests]);
	const hasActiveFilters = typeFilter !== "all" || query.trim().length > 0;
	const clearFilters = () => {
		setTypeFilter("all");
		setQuery("");
	};

	const tabMeta: Record<BoardTab, { title: string; subtitle: string }> = {
		all: { title: "Public Board", subtitle: "Community ideas, improvements, and bug reports open for voting." },
		planned: { title: "Planned Roadmap", subtitle: "Requests currently under review or scheduled to be built next." },
		shipped: { title: "Shipped Updates", subtitle: "Community requests and fixes that have already rolled out." },
		mine: { title: "My Requests", subtitle: "Submissions tied to your account, including private items and team replies." },
	};

	const panelCls = `rounded-xl border ${dark ? "bg-[#ffffff09] border-[#ffffff1c]" : "bg-[#00000005] border-[#0000001a]"}`;
	const inputCls = `w-full rounded-lg border px-3 py-2 text-sm outline-none duration-150 ${dark ? "bg-[#ffffff0a] border-[#ffffff1c] focus:border-[#ffffff38]" : "bg-[#00000006] border-[#0000001a] focus:border-[#00000036]"}`;

	return (
		<div className="size-full overflow-auto p-6">
			<div className="flex flex-col gap-5 max-w-[1200px] mx-auto">
				{/* Page Header */}
				<div className="flex flex-wrap items-center justify-between gap-3">
					<div className="flex items-center gap-3">
						<div className={`flex size-10 shrink-0 items-center justify-center rounded-xl border ${dark ? "bg-(--accent)/15 border-(--accent)/35 text-(--accent)" : "bg-(--accent)/12 border-(--accent)/30 text-(--accent)"}`}>
							<LightBulbIcon className="size-5" />
						</div>
						<div className="flex flex-col">
							<HolyText as="h1" className="text-2xl font-extrabold tracking-tight leading-tight" text="Feedback & Feature Requests" />
							<HolyText className="text-xs text-(--text-tertiary)" text="Suggest new features, report bugs, upvote ideas, and track what ships next" />
						</div>
					</div>

					<SlidingPillGroup
						value={boardTab}
						watchKey={`${tabCounts.all}-${tabCounts.planned}-${tabCounts.shipped}-${tabCounts.mine}`}
						className={`inline-flex items-center gap-0.5 p-0.5 rounded-lg border ${dark ? "bg-[#ffffff09] border-[#ffffff1c]" : "bg-[#00000008] border-[#0000001a]"}`}
						thumbClassName={dark ? "rounded-md bg-white" : "rounded-md bg-black"}
					>
						{(
							[
								["all", "Public Board"],
								["planned", "Planned"],
								["shipped", "Shipped"],
								["mine", "My Requests"],
							] as const
						).map(([key, label]) => {
							const active = boardTab === key;
							const count = tabCounts[key];
							return (
								<button
									key={key}
									type="button"
									data-pill-value={key}
									onClick={() => setBoardTab(key)}
									className={`relative z-10 inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-semibold cursor-pointer duration-150 ${
										active ? (dark ? "text-black" : "text-white") : dark ? "text-(--text-secondary) hover:text-white" : "text-(--text-secondary) hover:text-black"
									}`}
								>
									<HolyText text={label} />
									{key !== "all" && count > 0 && (
										<span className={`px-1.5 py-px rounded text-[10px] font-bold tabular-nums ${active ? (dark ? "bg-black/15" : "bg-white/20") : dark ? "bg-[#ffffff14]" : "bg-[#00000010]"}`}>{count}</span>
									)}
								</button>
							);
						})}
					</SlidingPillGroup>
				</div>

				{/* Main 2-Column Hub */}
				<div className="grid gap-5 @tab-lg/tab:grid-cols-[390px_1fr] items-start">
					{/* Left: Submit Form */}
					<form onSubmit={handleSubmit} className={`${panelCls} p-4 flex flex-col gap-3.5`}>
						<div className="flex flex-col gap-0.5">
							<HolyText as="h2" className="text-base font-extrabold" text="Submit a Request" />
							<HolyText className="text-xs text-(--text-tertiary)" text="Sent straight to the admin dashboard. Upvote matching ideas on the board first." />
						</div>

						{!viewer.signedIn && requests !== null && (
							<div className={`flex items-center justify-between gap-2 p-2.5 rounded-lg border text-xs ${dark ? "bg-(--accent)/10 border-(--accent)/30" : "bg-(--accent)/8 border-(--accent)/25"}`}>
								<span className="flex items-center gap-1.5 font-medium">
									<UserCircleIcon className="size-4 text-(--accent) shrink-0" />
									<HolyText text="Sign in to submit or upvote requests" />
								</span>
								<button
									type="button"
									onClick={openAccount}
									className="px-2.5 py-1 rounded-md text-xs font-semibold bg-(--accent) text-white cursor-pointer hover:brightness-110 duration-150 shrink-0"
								>
									<HolyText text="Sign in" />
								</button>
							</div>
						)}

						{/* 4 Request Types (2×2 Grid) */}
						<div className="flex flex-col gap-1.5">
							<HolyText className="text-xs font-semibold text-(--text-secondary)" text="Request type" />
							<div className="grid grid-cols-2 gap-2">
								{REQUEST_TYPES.map(t => {
									const meta = REQUEST_TYPE_META[t];
									const Icon = TYPE_ICONS[t];
									const active = reqType === t;
									return (
										<button
											key={t}
											type="button"
											onClick={() => setReqType(t)}
											className={`flex flex-col gap-0.5 p-2.5 rounded-lg border text-left cursor-pointer duration-150 ${
												active
													? "bg-(--accent)/15 border-(--accent) text-(--text-primary)"
													: dark
														? "bg-[#ffffff07] border-[#ffffff18] hover:border-[#ffffff2e] text-(--text-secondary)"
														: "bg-[#00000004] border-[#00000018] hover:border-[#0000002e] text-(--text-secondary)"
											}`}
										>
											<span className="flex items-center gap-1.5 text-xs font-bold text-(--text-primary)">
												<Icon className={`size-3.5 shrink-0 ${active ? "text-(--accent)" : "opacity-75"}`} />
												<HolyText text={meta.label} />
											</span>
											<HolyText className="text-[11px] text-(--text-tertiary) leading-snug" text={meta.desc} />
										</button>
									);
								})}
							</div>
						</div>

						{/* Area / Category Chips */}
						<div className="flex flex-col gap-1.5">
							<HolyText className="text-xs font-semibold text-(--text-secondary)" text="Area" />
							<div className="flex flex-wrap gap-1.5">
								{REQUEST_CATEGORIES.map(c => {
									const active = category === c;
									return (
										<button
											key={c}
											type="button"
											onClick={() => setCategory(c)}
											className={`px-2.5 py-1 rounded-lg border text-xs font-semibold cursor-pointer duration-150 ${
												active
													? "bg-(--accent)/15 border-(--accent) text-(--accent)"
													: dark
														? "bg-[#ffffff08] border-[#ffffff18] text-(--text-secondary) hover:text-white hover:border-[#ffffff30]"
														: "bg-[#00000005] border-[#00000018] text-(--text-secondary) hover:text-black hover:border-[#00000030]"
											}`}
										>
											<HolyText text={c} />
										</button>
									);
								})}
							</div>
						</div>

						{/* Title */}
						<label className="flex flex-col gap-1">
							<HolyText className="text-xs font-semibold text-(--text-secondary)" text="Title" />
							<input ref={titleAttr.ref} {...titleAttr.placeholder} maxLength={140} value={title} onChange={e => setTitle(e.target.value)} className={inputCls} />
						</label>

						{/* Details */}
						<label className="flex flex-col gap-1">
							<HolyText className="text-xs font-semibold text-(--text-secondary)" text="Details" />
							<textarea ref={bodyAttr.ref} {...bodyAttr.placeholder} maxLength={2000} rows={4} value={body} onChange={e => setBody(e.target.value)} className={`${inputCls} resize-y leading-relaxed`} />
						</label>

						{/* Environment Snapshot Opt-in */}
						<label className="flex items-center gap-2 text-xs text-(--text-secondary) cursor-pointer select-none">
							<input type="checkbox" checked={includeMeta} onChange={e => setIncludeMeta(e.target.checked)} className="accent-(--accent) rounded cursor-pointer" />
							<HolyText text="Include current theme & browser info to help triage" />
						</label>

						{submitError && <div className="p-2.5 rounded-lg bg-red-500/15 border border-red-500/35 text-xs text-red-300">{submitError}</div>}
						{justSubmitted && (
							<div className="flex items-center gap-2 p-2.5 rounded-lg bg-emerald-500/15 border border-emerald-500/35 text-xs text-emerald-300">
								<CheckCircleIcon className="size-4 shrink-0" />
								<HolyText text="Submitted! Admins can see it now, and you can track replies under My Requests." />
							</div>
						)}

						<button
							type="submit"
							disabled={submitting || (viewer.signedIn && (title.trim().length < 3 || body.trim().length < 5))}
							className="w-full py-2.5 px-4 rounded-lg bg-(--accent) text-white text-sm font-bold cursor-pointer hover:brightness-110 disabled:opacity-45 disabled:cursor-not-allowed duration-150"
						>
							<HolyText text={submitting ? "Submitting…" : viewer.signedIn ? "Submit Request" : "Sign in to Submit"} />
						</button>
					</form>

					{/* Right: Board & Tracker */}
					<div className="flex flex-col gap-3 min-w-0">
						{/* Active Tab Header */}
						<div className="flex flex-wrap items-baseline justify-between gap-2 px-0.5">
							<div className="flex flex-col gap-0.5 min-w-0">
								<HolyText as="h2" className="text-base font-extrabold tracking-tight" text={tabMeta[boardTab].title} />
								<HolyText className="text-xs text-(--text-tertiary)" text={tabMeta[boardTab].subtitle} />
							</div>
							<HolyRich className="text-xs text-(--text-tertiary) tabular-nums shrink-0">
								<HolyDynamic>{visible.length}</HolyDynamic> request<HolyDynamic>{visible.length === 1 ? "" : "s"}</HolyDynamic>
							</HolyRich>
						</div>

						{/* Search + Sort Bar */}
						<div className="flex flex-wrap items-center gap-2">
							<div className={`flex items-center gap-2 flex-1 min-w-52 px-3 py-2 rounded-lg border ${dark ? "bg-[#ffffff0a] border-[#ffffff1c] focus-within:border-[#ffffff38]" : "bg-[#00000006] border-[#0000001a] focus-within:border-[#00000036]"}`}>
								<MagnifyingGlassIcon className="size-4 opacity-60 shrink-0" />
								<input ref={searchAttr.ref} {...searchAttr.placeholder} value={query} onChange={e => setQuery(e.target.value)} className="flex-1 bg-transparent outline-none text-sm" />
							</div>
							<SlidingPillGroup
								value={sort}
								className={`inline-flex items-center gap-0.5 p-0.5 rounded-lg border ${dark ? "bg-[#ffffff09] border-[#ffffff1c]" : "bg-[#00000008] border-[#0000001a]"}`}
								thumbClassName={dark ? "rounded-md bg-white" : "rounded-md bg-black"}
							>
								{(
									[
										["votes", "Top Voted"],
										["newest", "Newest"],
									] as const
								).map(([k, label]) => (
									<button
										key={k}
										type="button"
										data-pill-value={k}
										onClick={() => setSort(k)}
										className={`relative z-10 px-2.5 py-1.5 rounded-md text-xs font-semibold cursor-pointer duration-150 ${
											sort === k ? (dark ? "text-black" : "text-white") : dark ? "text-(--text-secondary) hover:text-white" : "text-(--text-secondary) hover:text-black"
										}`}
									>
										<HolyText text={label} />
									</button>
								))}
							</SlidingPillGroup>
						</div>

						{/* Type Filter Chips */}
						<div className="flex flex-wrap items-center justify-between gap-2">
							<div className="flex flex-wrap items-center gap-1.5">
								<button
									type="button"
									onClick={() => setTypeFilter("all")}
									className={`px-2.5 py-1 rounded-lg border text-xs font-semibold cursor-pointer duration-150 ${
										typeFilter === "all"
											? dark
												? "bg-white text-black border-transparent"
												: "bg-black text-white border-transparent"
											: dark
												? "bg-[#ffffff08] border-[#ffffff18] text-(--text-secondary) hover:text-white"
												: "bg-[#00000005] border-[#00000018] text-(--text-secondary) hover:text-black"
									}`}
								>
									<HolyText text="All Types" />
								</button>
								{REQUEST_TYPES.map(t => {
									const Icon = TYPE_ICONS[t];
									const active = typeFilter === t;
									return (
										<button
											key={t}
											type="button"
											onClick={() => setTypeFilter(t)}
											className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs font-semibold cursor-pointer duration-150 ${
												active
													? "bg-(--accent)/15 border-(--accent) text-(--accent)"
													: dark
														? "bg-[#ffffff08] border-[#ffffff18] text-(--text-secondary) hover:text-white"
														: "bg-[#00000005] border-[#00000018] text-(--text-secondary) hover:text-black"
											}`}
										>
											<Icon className="size-3" />
											<HolyText text={REQUEST_TYPE_META[t].label} />
										</button>
									);
								})}
							</div>
							{hasActiveFilters && (
								<button type="button" onClick={clearFilters} className="text-xs font-semibold text-(--accent) hover:underline cursor-pointer">
									<HolyText text="Clear filters" />
								</button>
							)}
						</div>

						{loadError && (
							<div className="flex items-center justify-between gap-3 p-3 rounded-xl bg-red-500/15 border border-red-500/35 text-sm text-red-300">
								<span className="min-w-0 break-words">{loadError}</span>
								<button type="button" onClick={() => void load()} className="px-2.5 py-1 rounded-md text-xs font-semibold bg-red-500/25 hover:bg-red-500/35 text-red-100 cursor-pointer shrink-0 duration-150">
									<HolyText text="Retry" />
								</button>
							</div>
						)}

						{requests === null ? (
							<div className={`${panelCls} p-5 text-sm text-(--text-tertiary)`}>
								<HolyText text="Loading feedback board…" />
							</div>
						) : visible.length === 0 ? (
							(() => {
								const emptyState =
									boardTab === "mine" && !viewer.signedIn
										? {
												Icon: UserCircleIcon,
												badge: dark ? "bg-(--accent)/15 text-(--accent)" : "bg-(--accent)/12 text-(--accent)",
												heading: "Sign in to view your requests",
												detail: "Sign in to track status updates, private submissions, and team replies on everything you submit.",
												action: { label: "Sign in", onClick: openAccount, accent: true },
											}
										: boardTab === "mine"
											? {
													Icon: LightBulbIcon,
													badge: dark ? "bg-[#ffffff10] text-(--text-secondary)" : "bg-[#0000000d] text-(--text-secondary)",
													heading: hasActiveFilters ? "No matching personal requests" : "You haven't submitted any requests yet",
													detail: hasActiveFilters
														? "Try clearing your search or type filter to see all of your submissions."
														: "Use the form to share a feature idea, improvement, or bug report — your requests and replies will show up here.",
													action: hasActiveFilters ? { label: "Clear filters", onClick: clearFilters, accent: false } : null,
												}
											: boardTab === "planned"
												? {
														Icon: SparklesIcon,
														badge: dark ? "bg-purple-500/18 text-purple-300" : "bg-purple-500/14 text-purple-700",
														heading: hasActiveFilters ? "No planned items match these filters" : "Nothing on the planned roadmap yet",
														detail: hasActiveFilters
															? "Try clearing your search or switching type filters to see all planned items."
															: "Ideas the team is reviewing or planning to build next will appear here.",
														action: hasActiveFilters
															? { label: "Clear filters", onClick: clearFilters, accent: false }
															: tabCounts.all > 0
																? { label: "Browse Public Board", onClick: () => setBoardTab("all"), accent: false }
																: null,
													}
												: boardTab === "shipped"
													? {
															Icon: CheckCircleIcon,
															badge: dark ? "bg-emerald-500/18 text-emerald-300" : "bg-emerald-500/14 text-emerald-700",
															heading: hasActiveFilters ? "No shipped items match these filters" : "No shipped requests yet",
															detail: hasActiveFilters
																? "Try clearing your search or switching type filters to see all shipped updates."
																: "Completed community requests and fixes will show up here once they roll out.",
															action: hasActiveFilters
																? { label: "Clear filters", onClick: clearFilters, accent: false }
																: tabCounts.all > 0
																	? { label: "Browse Public Board", onClick: () => setBoardTab("all"), accent: false }
																	: null,
														}
													: {
															Icon: LightBulbIcon,
															badge: dark ? "bg-amber-500/18 text-amber-300" : "bg-amber-500/14 text-amber-700",
															heading: hasActiveFilters ? "No requests match these filters" : "No public requests yet",
															detail: hasActiveFilters
																? "Try adjusting your search query or clearing the selected type filter."
																: "Be the first to suggest a feature, improvement, or bug fix using the submission form.",
															action: hasActiveFilters ? { label: "Clear filters", onClick: clearFilters, accent: false } : null,
														};
								const EmptyIcon = emptyState.Icon;
								return (
									<div key={boardTab} className={`${panelCls} px-6 py-10 text-center flex flex-col items-center gap-2.5`}>
										<div className={`flex size-12 items-center justify-center rounded-2xl ${emptyState.badge}`}>
											<EmptyIcon className="size-6" />
										</div>
										<div className="flex flex-col items-center gap-1 max-w-sm">
											<HolyText as="div" className="text-sm font-bold text-(--text-primary)" text={emptyState.heading} />
											<HolyText as="p" className="text-xs text-(--text-tertiary) leading-relaxed" text={emptyState.detail} />
										</div>
										{emptyState.action && (
											<button
												type="button"
												onClick={emptyState.action.onClick}
												className={`mt-1 px-3.5 py-1.5 rounded-lg text-xs font-semibold cursor-pointer duration-150 ${
													emptyState.action.accent
														? "bg-(--accent) text-white hover:brightness-110"
														: dark
															? "bg-[#ffffff12] hover:bg-[#ffffff1e] text-(--text-primary)"
															: "bg-[#0000000e] hover:bg-[#00000018] text-(--text-primary)"
												}`}
											>
												<HolyText text={emptyState.action.label} />
											</button>
										)}
									</div>
								);
							})()
						) : (
							<div className="flex flex-col gap-3">
								{visible.map(req => {
									const TypeIcon = TYPE_ICONS[req.type];
									return (
										<div key={req.id} className={`${panelCls} p-4 flex items-start gap-3.5`}>
											{/* Upvote Button */}
											<button
												type="button"
												onClick={() => void toggleVote(req)}
												disabled={votingId === req.id}
												className={`w-12 py-2 px-1 rounded-lg border flex flex-col items-center justify-center gap-0.5 shrink-0 cursor-pointer duration-150 ${
													req.voted
														? "bg-(--accent)/15 border-(--accent) text-(--accent)"
														: dark
															? "bg-[#ffffff08] border-[#ffffff1a] text-(--text-secondary) hover:border-[#ffffff36] hover:text-white"
															: "bg-[#00000005] border-[#0000001a] text-(--text-secondary) hover:border-[#00000036] hover:text-black"
												}`}
											>
												<ChevronUpIcon className="size-4 stroke-current stroke-[1.5]" />
												<span className="text-xs font-extrabold tabular-nums">{req.votes}</span>
											</button>

											{/* Content */}
											<div className="flex-1 min-w-0 flex flex-col gap-1.5">
												<div className="flex flex-wrap items-center gap-1.5">
													<h3 className="font-bold text-sm leading-snug mr-1">{req.title}</h3>
													<span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] font-bold uppercase ${typeBadgeCls(req.type, dark)}`}>
														<TypeIcon className="size-2.5" />
														<HolyText text={REQUEST_TYPE_META[req.type].short} />
													</span>
													<span className={`px-1.5 py-0.5 rounded-md text-[10px] font-bold uppercase ${dark ? "bg-[#ffffff12] text-(--text-secondary)" : "bg-[#0000000c] text-(--text-secondary)"}`}>
														{req.category}
													</span>
													<span className={`px-1.5 py-0.5 rounded-md text-[10px] font-bold uppercase ${statusBadgeCls(req.status, dark)}`}>
														<HolyText text={REQUEST_STATUS_LABELS[req.status]} />
													</span>
													{!req.isPublic && (
														<span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] font-bold uppercase ${dark ? "bg-[#ffffff12] text-(--text-tertiary)" : "bg-[#0000000c] text-(--text-tertiary)"}`}>
															<LockClosedIcon className="size-2.5" />
															<HolyText text="Private" />
														</span>
													)}
												</div>

												<p className="text-sm text-(--text-secondary) whitespace-pre-wrap break-words leading-relaxed">{req.body}</p>

												<div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-xs text-(--text-tertiary)">
													<span>
														{req.author.username ? `@${req.author.username}` : req.author.name} · {ago(req.createdAt)}
													</span>
													{req.mine && (
														<button
															type="button"
															ref={deleteTitleAttr.ref}
															{...deleteTitleAttr.placeholder}
															onClick={() => void deleteOwn(req)}
															className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-semibold text-red-400 hover:bg-red-500/15 cursor-pointer duration-150"
														>
															<TrashIcon className="size-3" />
															<HolyText text="Delete" />
														</button>
													)}
												</div>

												{req.adminReply && (
													<div className={`mt-1 p-2.5 rounded-lg border text-xs leading-relaxed ${dark ? "bg-[#00000028] border-[#ffffff14]" : "bg-[#00000005] border-[#00000014]"}`}>
														<HolyText className="font-bold text-(--accent) mr-1.5" text="Team reply:" />
														<span className="text-(--text-secondary) whitespace-pre-wrap">{req.adminReply}</span>
													</div>
												)}
											</div>
										</div>
									);
								})}
							</div>
						)}
					</div>
				</div>
			</div>
		</div>
	);
}

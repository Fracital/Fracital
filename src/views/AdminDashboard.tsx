import {
	ArrowPathIcon,
	ArrowRightIcon,
	BugAntIcon,
	ChatBubbleLeftEllipsisIcon,
	CheckBadgeIcon,
	CheckIcon,
	ChevronUpIcon,
	CodeBracketIcon,
	DocumentTextIcon,
	FlagIcon,
	GlobeAltIcon,
	LightBulbIcon,
	LockClosedIcon,
	MagnifyingGlassIcon,
	MegaphoneIcon,
	MusicalNoteIcon,
	NoSymbolIcon,
	PencilIcon,
	PlusIcon,
	PuzzlePieceIcon,
	ShieldCheckIcon,
	SparklesIcon,
	Squares2X2Icon,
	StarIcon,
	TrashIcon,
	UsersIcon,
	WrenchScrewdriverIcon,
	XMarkIcon,
} from "@heroicons/react/24/solid";
import { createId } from "@paralleldrive/cuid2";
import { type ComponentType, type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { HolyDynamic, HolyRich } from "../components/common/HolyRich";
import { HolyText } from "../components/common/HolyText";
import { SlidingPillGroup } from "../components/common/SlidingPillGroup";
import { type ActivityHour, admin, type AdminBlogPost, type AdminClaim, type AdminUser } from "../libs/artistPanel";
import { getMe, type Me } from "../libs/auth";
import { KIND_LABELS, POST_KINDS, type PostKind, postDate, renderMarkdownSafe } from "../libs/blog";
import { commentAge, comments as commentsApi, type ReportedComment } from "../libs/comments";
import {
	feedbackApi,
	type FeatureRequest,
	REQUEST_STATUS_LABELS,
	REQUEST_STATUSES,
	REQUEST_TYPE_META,
	REQUEST_TYPES,
	type RequestStatus,
	type RequestType,
} from "../libs/feedback";
import { useHolyAttr } from "../libs/holy-attr";
import { formatCount, searchTracks, type MusicArtist } from "../libs/music-service";
import { adminPromos } from "../libs/promos";
import { adminAnnouncements } from "../libs/announcements";
import { adminDeleteStoreItem, adminListStore, adminUpdateStoreItem, type AdminStoreItem } from "../libs/storeApi";
import { useSettingsStore, useTabsStore } from "../store";
import { ActivityPanel, PlaysPanel } from "./AdminActivity";
import { AdminAnnouncements } from "./AdminAnnouncements";
import { AdminPromos } from "./AdminPromos";

type Tab = "overview" | "claims" | "artists" | "users" | "promo" | "broadcasts" | "comments" | "blog" | "store" | "requests";
type QueueCounts = { claims: number | null; promo: number | null; broadcasts: number | null; comments: number | null; store: number | null; requests: number | null };

const TABS: { id: Tab; label: string; icon: ComponentType<{ className?: string }>; badgeKey?: keyof QueueCounts; badgeTone?: "amber" | "red" | "emerald" }[] = [
	{ id: "overview", label: "Overview", icon: Squares2X2Icon },
	{ id: "claims", label: "Claims", icon: CheckBadgeIcon, badgeKey: "claims", badgeTone: "amber" },
	{ id: "artists", label: "Artists", icon: MusicalNoteIcon },
	{ id: "users", label: "Users", icon: UsersIcon },
	{ id: "promo", label: "Promos", icon: SparklesIcon, badgeKey: "promo", badgeTone: "amber" },
	{ id: "broadcasts", label: "Broadcasts", icon: MegaphoneIcon, badgeKey: "broadcasts", badgeTone: "emerald" },
	{ id: "comments", label: "Comments", icon: ChatBubbleLeftEllipsisIcon, badgeKey: "comments", badgeTone: "red" },
	{ id: "blog", label: "Blog", icon: DocumentTextIcon },
	{ id: "store", label: "Store", icon: PuzzlePieceIcon, badgeKey: "store", badgeTone: "amber" },
	{ id: "requests", label: "Requests", icon: LightBulbIcon, badgeKey: "requests", badgeTone: "amber" },
];

const openTab = (url: string, title: string) => useTabsStore.getState().newTab({ id: createId(), url, displayUrl: url, title, icon: null, current: true });
const ago = (d: string | null) => {
	if (!d) return "never";
	const s = (Date.now() - new Date(d).getTime()) / 1000;
	if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m ago`;
	if (s < 86400) return `${Math.round(s / 3600)}h ago`;
	return `${Math.round(s / 86400)}d ago`;
};

/** about:admin — claims review, verified artists, users and overview stats. Admins only. */
export const AdminDashboard = ({ query }: { query?: string }) => {
	const dark = useSettingsStore(s => s.settings.brightness) !== "light";
	const initial = (new URLSearchParams(query || "").get("tab") as Tab) || "overview";
	const [tab, setTab] = useState<Tab>(TABS.some(t => t.id === initial) ? initial : "overview");
	const [me, setMe] = useState<Me | null | undefined>(undefined);
	const [refreshKey, setRefreshKey] = useState(0);
	const [refreshing, setRefreshing] = useState(false);
	const [queues, setQueues] = useState<QueueCounts>({ claims: null, promo: null, broadcasts: null, comments: null, store: null, requests: null });

	const loadQueues = useCallback(async () => {
		const [ov, pr, bc, rep, st, reqs] = await Promise.allSettled([admin.overview(), adminPromos.list(), adminAnnouncements.list(), commentsApi.reports(), adminListStore(), feedbackApi.adminList()]);
		setQueues({
			claims: ov.status === "fulfilled" ? ov.value.pending_claims : null,
			promo: pr.status === "fulfilled" ? pr.value.winners.filter(w => !w.fulfilled).length : null,
			broadcasts: bc.status === "fulfilled" ? bc.value.announcements.filter(a => a.status === "live").length : null,
			comments: rep.status === "fulfilled" ? rep.value.reports.length : null,
			store: st.status === "fulfilled" ? st.value.filter(i => i.status === "pending" || i.reports > 0).length : null,
			requests: reqs.status === "fulfilled" ? reqs.value.requests.filter(r => r.status === "new").length : null,
		});
	}, []);

	useEffect(() => {
		void getMe().then(m => {
			setMe(m);
			if (m?.isAdmin) void loadQueues();
		});
	}, [loadQueues]);

	const triggerRefresh = () => {
		setRefreshing(true);
		setRefreshKey(k => k + 1);
		void loadQueues().finally(() => {
			window.setTimeout(() => setRefreshing(false), 320);
		});
	};

	if (me === undefined) {
		return (
			<div className="flex items-center justify-center size-full text-(--text-tertiary)">
				<HolyText text="Loading…" />
			</div>
		);
	}
	if (!me?.isAdmin) {
		return (
			<div className="flex flex-col items-center justify-center size-full gap-2 text-center p-6">
				<ShieldCheckIcon className="size-12 opacity-40" />
				<HolyText as="h1" className="text-xl font-bold" text="Admins only" />
				<HolyText as="p" className="text-sm text-(--text-tertiary)" text="Sign in with an admin account to use the dashboard." />
			</div>
		);
	}

	const adminHandle = me.username ? `@${me.username}` : me.user.name;

	return (
		<div className="size-full overflow-auto p-6">
			<div className="flex flex-col gap-4 max-w-[1240px] mx-auto">
				{/* Command Header */}
				<div className="flex flex-wrap items-center justify-between gap-3">
					<div className="flex items-center gap-3">
						<div className={`flex size-10 shrink-0 items-center justify-center rounded-xl border ${dark ? "bg-(--accent)/15 border-(--accent)/35 text-(--accent)" : "bg-(--accent)/12 border-(--accent)/30 text-(--accent)"}`}>
							<ShieldCheckIcon className="size-5" />
						</div>
						<div className="flex flex-col">
							<HolyText as="h1" className="text-2xl font-extrabold tracking-tight leading-tight" text="Admin Dashboard" />
							<HolyRich className="text-xs text-(--text-tertiary)">
								Signed in as <HolyDynamic>{adminHandle}</HolyDynamic> · US Eastern metrics
							</HolyRich>
						</div>
					</div>
					<div className="flex items-center gap-2">
						<span className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-semibold ${dark ? "bg-emerald-500/12 border-emerald-500/30 text-emerald-300" : "bg-emerald-500/10 border-emerald-600/25 text-emerald-700"}`}>
							<span className="size-1.5 rounded-full bg-emerald-400" />
							<HolyText text="Live" />
						</span>
						<Btn dark={dark} onClick={triggerRefresh}>
							<ArrowPathIcon className={`size-3.5 ${refreshing ? "animate-spin" : ""}`} />
							<HolyText text="Refresh" />
						</Btn>
					</div>
				</div>

				{/* Command Bar Navigation */}
				<div className={`flex items-center justify-between gap-2 p-1.5 rounded-xl border ${dark ? "bg-[#ffffff07] border-[#ffffff1c]" : "bg-[#00000005] border-[#0000001a]"}`}>
					<div className="flex items-center gap-1 flex-wrap">
						{TABS.map(t => {
							const Icon = t.icon;
							const active = tab === t.id;
							const count = t.badgeKey ? queues[t.badgeKey] : null;
							return (
								<button
									key={t.id}
									type="button"
									onClick={() => setTab(t.id)}
									className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-semibold cursor-pointer duration-150 ${
										active
											? dark
												? "bg-[#ffffff18] border-[#ffffff33] text-white"
												: "bg-white border-[#00000026] text-black shadow-xs"
											: dark
												? "border-transparent text-(--text-secondary) hover:bg-[#ffffff10] hover:text-white"
												: "border-transparent text-(--text-secondary) hover:bg-[#0000000b] hover:text-black"
									}`}
								>
									<Icon className="size-3.5 shrink-0 opacity-80" />
									<HolyText text={t.label} />
									{count !== null && count > 0 && (
										<span
											className={`inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-md text-[10px] font-bold tabular-nums ${
												t.badgeTone === "red"
													? dark
														? "bg-red-500/20 text-red-300"
														: "bg-red-500/15 text-red-700"
													: t.badgeTone === "emerald"
														? dark
															? "bg-emerald-500/20 text-emerald-300"
															: "bg-emerald-500/15 text-emerald-700"
														: dark
															? "bg-amber-500/20 text-amber-300"
															: "bg-amber-500/15 text-amber-700"
											}`}
										>
											{count}
										</span>
									)}
								</button>
							);
						})}
					</div>
				</div>

				{tab === "overview" && <Overview dark={dark} goTo={setTab} queues={queues} refreshKey={refreshKey} onSyncQueues={loadQueues} />}
				{tab === "claims" && <Claims dark={dark} refreshKey={refreshKey} onMutate={loadQueues} />}
				{tab === "artists" && <Artists dark={dark} refreshKey={refreshKey} />}
				{tab === "users" && <Users dark={dark} refreshKey={refreshKey} />}
				{tab === "promo" && <AdminPromos dark={dark} refreshKey={refreshKey} onMutate={loadQueues} />}
				{tab === "broadcasts" && <AdminAnnouncements dark={dark} refreshKey={refreshKey} onMutate={loadQueues} />}
				{tab === "comments" && <ReportedComments dark={dark} refreshKey={refreshKey} onMutate={loadQueues} />}
				{tab === "blog" && <BlogAdmin dark={dark} refreshKey={refreshKey} />}
				{tab === "store" && <StoreAdmin dark={dark} refreshKey={refreshKey} onMutate={loadQueues} />}
				{tab === "requests" && <RequestsAdmin dark={dark} refreshKey={refreshKey} onMutate={loadQueues} />}
			</div>
		</div>
	);
};

// --- Shared Primitives ---

const Panel = ({ dark, children, className = "", flush = false }: { dark: boolean; children: ReactNode; className?: string; flush?: boolean }) => (
	<div className={`rounded-xl border ${flush ? "overflow-hidden" : "p-4"} ${dark ? "bg-[#ffffff09] border-[#ffffff1c]" : "bg-[#00000005] border-[#0000001a]"} ${className}`}>{children}</div>
);

const Btn = ({
	dark,
	children,
	onClick,
	kind = "secondary",
	disabled,
	title,
	className = "",
}: {
	dark: boolean;
	children: ReactNode;
	onClick: () => void;
	kind?: "primary" | "secondary" | "danger" | "good";
	disabled?: boolean;
	title?: string;
	className?: string;
}) => {
	const cls =
		kind === "primary"
			? dark
				? "bg-white text-black border-transparent hover:bg-white/90"
				: "bg-black text-white border-transparent hover:bg-black/85"
			: kind === "danger"
				? dark
					? "bg-red-500/15 border-red-500/30 text-red-300 hover:bg-red-500/25"
					: "bg-red-500/12 border-red-600/25 text-red-700 hover:bg-red-500/20"
				: kind === "good"
					? dark
						? "bg-emerald-500/15 border-emerald-500/30 text-emerald-300 hover:bg-emerald-500/25"
						: "bg-emerald-500/12 border-emerald-600/25 text-emerald-700 hover:bg-emerald-500/20"
					: dark
						? "bg-[#ffffff10] border-[#ffffff1e] text-(--text-primary) hover:bg-[#ffffff1c] hover:border-[#ffffff30]"
						: "bg-[#00000008] border-[#0000001c] text-(--text-primary) hover:bg-[#00000012] hover:border-[#0000002e]";
	return (
		<button type="button" title={title} disabled={disabled} onClick={onClick} className={`inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-semibold disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer duration-150 whitespace-nowrap ${cls} ${className}`}>
			{children}
		</button>
	);
};

const SegGroup = ({ dark, children, className = "" }: { dark: boolean; children: ReactNode; className?: string }) => (
	<SlidingPillGroup
		className={`inline-flex items-center gap-0.5 p-0.5 rounded-lg border ${dark ? "bg-[#ffffff09] border-[#ffffff1c]" : "bg-[#00000008] border-[#0000001a]"} ${className}`}
		thumbClassName={dark ? "rounded-md bg-white" : "rounded-md bg-black"}
	>
		{children}
	</SlidingPillGroup>
);

const SegBtn = ({ dark, active, onClick, children }: { dark: boolean; active: boolean; onClick: () => void; children: ReactNode }) => (
	<button
		type="button"
		data-pill-active={active ? "true" : undefined}
		onClick={onClick}
		className={`relative z-10 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold cursor-pointer duration-150 whitespace-nowrap ${
			active ? (dark ? "text-black" : "text-white") : dark ? "text-(--text-secondary) hover:text-white" : "text-(--text-secondary) hover:text-black"
		}`}
	>
		{children}
	</button>
);

const Err = ({ e }: { e: string }) => (e ? <div className="p-3 rounded-xl bg-red-500/15 border border-red-500/35 text-sm text-red-300">{e}</div> : null);

// --- Overview ---

type ChartFocus = "activity" | "plays" | "both";

const Overview = ({ dark, goTo, queues, refreshKey, onSyncQueues }: { dark: boolean; goTo: (t: Tab) => void; queues: QueueCounts; refreshKey: number; onSyncQueues: () => Promise<void> }) => {
	const [data, setData] = useState<Awaited<ReturnType<typeof admin.overview>> | null>(null);
	const [error, setError] = useState("");
	// The hourly series feeds both chart panels; fetched once, and its failure leaves the rest of the overview up.
	const [hours, setHours] = useState<ActivityHour[] | null>(null);
	const [hoursError, setHoursError] = useState("");
	const [chartFocus, setChartFocus] = useState<ChartFocus>("activity");

	useEffect(() => {
		setError("");
		setHoursError("");
		admin
			.overview()
			.then(setData)
			.catch(e => setError(e.message));
		admin
			.activity()
			.then(r => setHours(r.hours))
			.catch(e => setHoursError(e.message));
		if (refreshKey > 0) void onSyncQueues();
	}, [refreshKey, onSyncQueues]);

	if (error) return <Err e={error} />;
	if (!data) {
		return (
			<span className="text-sm text-(--text-tertiary)">
				<HolyText text="Loading…" />
			</span>
		);
	}

	const pendingClaims = queues.claims ?? data.pending_claims;
	const reportedComments = queues.comments ?? 0;
	const storeQueue = queues.store ?? 0;
	const newRequests = queues.requests ?? 0;
	const topMax = Math.max(1, data.topArtists[0]?.plays ?? 1);

	const triageCardCls = (active: boolean, tone: "amber" | "red" | "blue" | "purple") => {
		if (!active) return dark ? "bg-[#ffffff07] border-[#ffffff18] hover:border-[#ffffff2c] hover:bg-[#ffffff0e]" : "bg-[#00000004] border-[#00000018] hover:border-[#0000002c] hover:bg-[#00000009]";
		if (tone === "amber") return dark ? "bg-amber-500/10 border-amber-500/30 hover:bg-amber-500/15" : "bg-amber-500/8 border-amber-600/30 hover:bg-amber-500/14";
		if (tone === "red") return dark ? "bg-red-500/10 border-red-500/30 hover:bg-red-500/15" : "bg-red-500/8 border-red-600/30 hover:bg-red-500/14";
		if (tone === "purple") return dark ? "bg-purple-500/10 border-purple-500/30 hover:bg-purple-500/15" : "bg-purple-500/8 border-purple-600/30 hover:bg-purple-500/14";
		return dark ? "bg-sky-500/10 border-sky-500/30 hover:bg-sky-500/15" : "bg-sky-500/8 border-sky-600/30 hover:bg-sky-500/14";
	};

	const kpiCls = (clickable: boolean) =>
		`rounded-xl border p-3.5 flex flex-col gap-1.5 text-left duration-150 ${
			dark ? "bg-[#ffffff09] border-[#ffffff1c]" : "bg-[#00000005] border-[#0000001a]"
		} ${clickable ? (dark ? "cursor-pointer hover:bg-[#ffffff10] hover:border-[#ffffff30]" : "cursor-pointer hover:bg-[#0000000a] hover:border-[#0000002e]") : ""}`;

	return (
		<div className="flex flex-col gap-4">
			{/* 4-Card Needs Attention Triage Strip */}
			<div className="grid grid-cols-1 @tab-sm/tab:grid-cols-2 @tab-lg/tab:grid-cols-4 gap-3">
				<button type="button" onClick={() => goTo("claims")} className={`flex items-center gap-3 p-3 rounded-xl border text-left cursor-pointer duration-150 ${triageCardCls(pendingClaims > 0, "amber")}`}>
					<div className={`flex size-9 shrink-0 items-center justify-center rounded-lg ${pendingClaims > 0 ? "bg-amber-500/20 text-amber-400" : "bg-emerald-500/15 text-emerald-400"}`}>
						<CheckBadgeIcon className="size-4" />
					</div>
					<div className="flex-1 min-w-0">
						<HolyRich className="text-sm font-bold leading-tight">
							<HolyDynamic>{pendingClaims}</HolyDynamic> Artist Claim<HolyDynamic>{pendingClaims === 1 ? "" : "s"}</HolyDynamic>
						</HolyRich>
						<HolyText className="text-xs text-(--text-tertiary) block mt-0.5 truncate" text={pendingClaims > 0 ? "Waiting for verification review" : "No pending claims"} />
					</div>
					<ArrowRightIcon className="size-4 text-(--text-tertiary) shrink-0" />
				</button>

				<button type="button" onClick={() => goTo("comments")} className={`flex items-center gap-3 p-3 rounded-xl border text-left cursor-pointer duration-150 ${triageCardCls(reportedComments > 0, "red")}`}>
					<div className={`flex size-9 shrink-0 items-center justify-center rounded-lg ${reportedComments > 0 ? "bg-red-500/20 text-red-400" : "bg-emerald-500/15 text-emerald-400"}`}>
						<FlagIcon className="size-4" />
					</div>
					<div className="flex-1 min-w-0">
						<HolyRich className="text-sm font-bold leading-tight">
							<HolyDynamic>{queues.comments === null ? "—" : reportedComments}</HolyDynamic> Reported Comment<HolyDynamic>{reportedComments === 1 ? "" : "s"}</HolyDynamic>
						</HolyRich>
						<HolyText className="text-xs text-(--text-tertiary) block mt-0.5 truncate" text={reportedComments > 0 ? "Flagged across songs & albums" : "All comments clear"} />
					</div>
					<ArrowRightIcon className="size-4 text-(--text-tertiary) shrink-0" />
				</button>

				<button type="button" onClick={() => goTo("store")} className={`flex items-center gap-3 p-3 rounded-xl border text-left cursor-pointer duration-150 ${triageCardCls(storeQueue > 0, "blue")}`}>
					<div className={`flex size-9 shrink-0 items-center justify-center rounded-lg ${storeQueue > 0 ? "bg-sky-500/20 text-sky-400" : "bg-emerald-500/15 text-emerald-400"}`}>
						<PuzzlePieceIcon className="size-4" />
					</div>
					<div className="flex-1 min-w-0">
						<HolyRich className="text-sm font-bold leading-tight">
							<HolyDynamic>{queues.store === null ? "—" : storeQueue}</HolyDynamic> Store Review<HolyDynamic>{storeQueue === 1 ? "" : "s"}</HolyDynamic>
						</HolyRich>
						<HolyText className="text-xs text-(--text-tertiary) block mt-0.5 truncate" text={storeQueue > 0 ? "Pending approvals & reports" : "Store queue clear"} />
					</div>
					<ArrowRightIcon className="size-4 text-(--text-tertiary) shrink-0" />
				</button>

				<button type="button" onClick={() => goTo("requests")} className={`flex items-center gap-3 p-3 rounded-xl border text-left cursor-pointer duration-150 ${triageCardCls(newRequests > 0, "purple")}`}>
					<div className={`flex size-9 shrink-0 items-center justify-center rounded-lg ${newRequests > 0 ? "bg-purple-500/20 text-purple-400" : "bg-emerald-500/15 text-emerald-400"}`}>
						<LightBulbIcon className="size-4" />
					</div>
					<div className="flex-1 min-w-0">
						<HolyRich className="text-sm font-bold leading-tight">
							<HolyDynamic>{queues.requests === null ? "—" : newRequests}</HolyDynamic> Feature Request<HolyDynamic>{newRequests === 1 ? "" : "s"}</HolyDynamic>
						</HolyRich>
						<HolyText className="text-xs text-(--text-tertiary) block mt-0.5 truncate" text={newRequests > 0 ? "New submissions to triage" : "All requests triaged"} />
					</div>
					<ArrowRightIcon className="size-4 text-(--text-tertiary) shrink-0" />
				</button>
			</div>

			{/* 4 KPI Cards */}
			<div className="grid grid-cols-2 @tab-lg/tab:grid-cols-4 gap-3">
				<button type="button" onClick={() => goTo("users")} className={kpiCls(true)}>
					<div className="flex items-center justify-between gap-2 w-full">
						<HolyText className="text-xs font-semibold text-(--text-tertiary)" text="Users" />
						<span className="px-1.5 py-0.5 rounded-md text-[10px] font-bold bg-emerald-500/15 text-emerald-400 tabular-nums">
							+{formatCount(data.new_users7)} / 7d
						</span>
					</div>
					<span className="text-2xl font-extrabold tracking-tight tabular-nums">{formatCount(data.users)}</span>
					<HolyRich className="text-xs text-(--text-tertiary)">
						<HolyDynamic>{formatCount(data.banned)}</HolyDynamic> banned accounts
					</HolyRich>
				</button>

				<button type="button" onClick={() => goTo("artists")} className={kpiCls(true)}>
					<div className="flex items-center justify-between gap-2 w-full">
						<HolyText className="text-xs font-semibold text-(--text-tertiary)" text="Verified artists" />
						<span className={`px-1.5 py-0.5 rounded-md text-[10px] font-bold tabular-nums ${pendingClaims > 0 ? "bg-amber-500/15 text-amber-300" : "bg-emerald-500/15 text-emerald-400"}`}>
							{pendingClaims} <HolyText text="pending" />
						</span>
					</div>
					<span className="text-2xl font-extrabold tracking-tight tabular-nums">{formatCount(data.verified_artists)}</span>
					<HolyText className="text-xs text-(--text-tertiary)" text="Artist pages & managers" />
				</button>

				<div className={kpiCls(false)}>
					<div className="flex items-center justify-between gap-2 w-full">
						<HolyText className="text-xs font-semibold text-(--text-tertiary)" text="Plays · 7 days" />
						<span className="px-1.5 py-0.5 rounded-md text-[10px] font-bold bg-sky-500/15 text-sky-400 tabular-nums">
							{formatCount(data.plays1)} <HolyText text="today" />
						</span>
					</div>
					<span className="text-2xl font-extrabold tracking-tight tabular-nums">{formatCount(data.plays7)}</span>
					<HolyRich className="text-xs text-(--text-tertiary)">
						<HolyDynamic>{formatCount(data.plays28)}</HolyDynamic> in 28 days
					</HolyRich>
				</div>

				<button type="button" onClick={() => goTo("promo")} className={kpiCls(true)}>
					<div className="flex items-center justify-between gap-2 w-full">
						<HolyText className="text-xs font-semibold text-(--text-tertiary)" text="Listeners · 7 days" />
						<HolyText className="px-1.5 py-0.5 rounded-md text-[10px] font-bold bg-(--accent)/15 text-(--accent)" text="Promos" />
					</div>
					<span className="text-2xl font-extrabold tracking-tight tabular-nums">{formatCount(data.listeners7)}</span>
					<HolyText className="text-xs text-(--text-tertiary)" text="Unique active music listeners" />
				</button>
			</div>

			{/* 2-Column Analytical Split: Switchable Charts + Top Artists */}
			<div className="grid gap-4 @tab-xl/tab:grid-cols-[1.55fr_1fr] items-start">
				<div className="flex flex-col gap-3 min-w-0">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<SegGroup dark={dark}>
							<SegBtn dark={dark} active={chartFocus === "activity"} onClick={() => setChartFocus("activity")}>
								<HolyText text="User Activity" />
							</SegBtn>
							<SegBtn dark={dark} active={chartFocus === "plays"} onClick={() => setChartFocus("plays")}>
								<HolyText text="Plays per Hour" />
							</SegBtn>
							<SegBtn dark={dark} active={chartFocus === "both"} onClick={() => setChartFocus("both")}>
								<HolyText text="Both Stacked" />
							</SegBtn>
						</SegGroup>
						<HolyText className="text-xs text-(--text-tertiary)" text="Hover or use arrow keys on bars for details" />
					</div>

					{hoursError ? (
						<Err e={hoursError} />
					) : (
						<>
							{(chartFocus === "activity" || chartFocus === "both") && (
								<Panel dark={dark}>
									<ActivityPanel hours={hours} dark={dark} />
								</Panel>
							)}
							{(chartFocus === "plays" || chartFocus === "both") && (
								<Panel dark={dark}>
									<PlaysPanel hours={hours} dark={dark} />
								</Panel>
							)}
						</>
					)}
				</div>

				{/* Top Artists — artist name left, plays right-aligned on the exact same line */}
				<Panel dark={dark} className="flex flex-col gap-3 min-w-0">
					<div className="flex items-center justify-between gap-2">
						<div className="flex flex-col">
							<HolyText as="h2" className="text-sm font-bold" text="Top artists · 7 days" />
							<HolyText className="text-xs text-(--text-tertiary)" text="Ranked by total plays across listeners" />
						</div>
						<Btn dark={dark} onClick={() => goTo("artists")}>
							<HolyText text="Manage" />
							<ArrowRightIcon className="size-3" />
						</Btn>
					</div>
					{data.topArtists.length === 0 ? (
						<HolyText className="text-sm text-(--text-tertiary)" text="No plays yet." />
					) : (
						<div className="flex flex-col gap-1">
							{data.topArtists.map((a, i) => {
								const pct = Math.max(4, Math.round((a.plays / topMax) * 100));
								return (
									<div key={a.artist} className="relative flex items-center gap-2.5 px-2.5 py-2 rounded-lg overflow-hidden">
										<div
											className={`pointer-events-none absolute inset-y-0.5 left-0 rounded-md ${dark ? "bg-(--accent)/14" : "bg-(--accent)/12"}`}
											style={{ width: `${pct}%` }}
										/>
										<span className="relative z-10 w-5 shrink-0 text-right text-xs font-bold tabular-nums text-(--text-tertiary)">{i + 1}</span>
										<span className="relative z-10 flex-1 min-w-0 truncate text-sm font-semibold">{a.artist}</span>
										<span className="relative z-10 shrink-0 text-xs font-medium tabular-nums text-(--text-secondary) whitespace-nowrap">
											{formatCount(a.plays)} <HolyText text="plays" />
										</span>
									</div>
								);
							})}
						</div>
					)}
				</Panel>
			</div>
		</div>
	);
};

// --- Claims ---

const Claims = ({ dark, refreshKey, onMutate }: { dark: boolean; refreshKey: number; onMutate: () => Promise<void> }) => {
	const [status, setStatus] = useState<"pending" | "approved" | "rejected">("pending");
	const [claims, setClaims] = useState<AdminClaim[] | null>(null);
	const [notes, setNotes] = useState<Record<number, string>>({});
	const [error, setError] = useState("");
	const notePlaceholder = useHolyAttr({ placeholder: "Note to the claimant (optional)" });

	const load = useCallback(
		() =>
			admin
				.claims(status)
				.then(r => setClaims(r.claims))
				.catch(e => setError(e.message)),
		[status],
	);

	useEffect(() => {
		setClaims(null);
		setError("");
		void load();
	}, [load, refreshKey]);

	const review = (c: AdminClaim, action: "approve" | "reject") =>
		admin
			.review(c.id, action, notes[c.id] ?? "")
			.then(() => Promise.all([load(), onMutate()]))
			.catch(e => setError(e.message));

	return (
		<div className="flex flex-col gap-3">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<SegGroup dark={dark}>
					{(["pending", "approved", "rejected"] as const).map(s => (
						<SegBtn
							key={s}
							dark={dark}
							active={status === s}
							onClick={() => {
								if (s === status) return;
								setStatus(s);
							}}
						>
							<HolyText text={s === "pending" ? "Pending" : s === "approved" ? "Approved" : "Rejected"} />
						</SegBtn>
					))}
				</SegGroup>
				<HolyText className="text-xs text-(--text-tertiary)" text="Verify official links and domain ownership before approving" />
			</div>
			<Err e={error} />
			{!claims ? (
				<span className="text-sm text-(--text-tertiary)">
					<HolyText text="Loading…" />
				</span>
			) : claims.length === 0 ? (
				<Panel dark={dark} className="text-sm text-(--text-tertiary)">
					<HolyRich>
						No <HolyDynamic>{status}</HolyDynamic> claims.
					</HolyRich>
				</Panel>
			) : (
				claims.map(c => (
					<Panel key={c.id} dark={dark} className="flex flex-col gap-3">
						<div className="flex flex-wrap items-start justify-between gap-3">
							<div className="flex flex-col gap-0.5">
								<div className="flex items-center gap-2 flex-wrap">
									<button type="button" className="text-base font-extrabold text-left hover:underline cursor-pointer" onClick={() => openTab(`about:library?artist=${encodeURIComponent(c.artistId)}`, c.artistName)}>
										{c.artistName}
									</button>
									<span
										className={`px-1.5 py-0.5 rounded-md text-[10px] font-bold uppercase ${
											c.status === "pending" ? "bg-amber-500/15 text-amber-300" : c.status === "approved" ? "bg-emerald-500/15 text-emerald-400" : "bg-red-500/15 text-red-400"
										}`}
									>
										{c.status}
									</span>
								</div>
								<span className="text-xs text-(--text-tertiary)">
									<HolyText text="Claimed as" /> <b>{c.roleTitle}</b> · {ago(c.createdAt)}
									{c.existingMembers > 0 && ` · page already has ${c.existingMembers} manager${c.existingMembers === 1 ? "" : "s"}`}
								</span>
							</div>
							<div className="flex items-center gap-2 text-sm">
								{c.user.image ? <img src={c.user.image} alt="" className="size-8 rounded-full object-cover" /> : <div className="size-8 rounded-full bg-(--tertiary) flex items-center justify-center text-xs font-bold">{c.user.name.charAt(0)}</div>}
								<div className="flex flex-col leading-tight">
									<span className="font-semibold">{c.user.name}</span>
									<span className="text-xs text-(--text-tertiary)">
										{c.user.email} · <HolyText text="joined" /> {ago(c.user.createdAt)}
									</span>
								</div>
							</div>
						</div>
						<div className={`grid @tab-md/tab:grid-cols-2 gap-3 p-3 rounded-xl border text-sm ${dark ? "bg-[#00000026] border-[#ffffff12]" : "bg-[#00000005] border-[#00000012]"}`}>
							<div className="flex flex-col gap-1">
								<HolyText className="text-[11px] font-semibold uppercase tracking-wide text-(--text-tertiary)" text="Contact" />
								<a className="hover:underline w-max" href={`mailto:${c.contactEmail}`}>
									{c.contactEmail}
								</a>
								<HolyText className="text-[11px] font-semibold uppercase tracking-wide text-(--text-tertiary) mt-1.5" text="Official links" />
								{c.proofLinks.map(l => (
									<button key={l} type="button" className="text-left text-[#6aaaff] hover:underline truncate cursor-pointer" onClick={() => openTab(l, "Claim proof")}>
										{l}
									</button>
								))}
							</div>
							<div className="flex flex-col gap-1">
								<HolyText className="text-[11px] font-semibold uppercase tracking-wide text-(--text-tertiary)" text="Message" />
								<p className="whitespace-pre-wrap text-(--text-secondary)">{c.message || <span className="text-(--text-tertiary)">—</span>}</p>
								{c.adminNote && (
									<p className="text-xs text-(--text-tertiary) mt-1">
										<HolyText text="Admin note:" /> {c.adminNote}
									</p>
								)}
							</div>
						</div>
						{c.status === "pending" && (
							<div className="flex flex-wrap items-center gap-2">
								<input
									ref={notePlaceholder.ref}
									{...notePlaceholder.placeholder}
									className={`flex-1 min-w-48 px-3 py-1.5 rounded-lg border text-sm outline-none duration-150 ${dark ? "bg-[#ffffff0b] border-[#ffffff1c] focus:border-[#ffffff38]" : "bg-[#00000006] border-[#0000001a] focus:border-[#00000036]"}`}
									value={notes[c.id] ?? ""}
									onChange={e => setNotes(n => ({ ...n, [c.id]: e.target.value }))}
								/>
								<Btn dark={dark} kind="good" onClick={() => void review(c, "approve")}>
									<CheckIcon className="size-3.5" />
									<HolyText text="Approve" />
								</Btn>
								<Btn dark={dark} kind="danger" onClick={() => void review(c, "reject")}>
									<XMarkIcon className="size-3.5" />
									<HolyText text="Reject" />
								</Btn>
							</div>
						)}
					</Panel>
				))
			)}
		</div>
	);
};

// --- Artists ---

const Artists = ({ dark, refreshKey }: { dark: boolean; refreshKey: number }) => {
	const [list, setList] = useState<Awaited<ReturnType<typeof admin.artists>>["artists"] | null>(null);
	const [error, setError] = useState("");
	const [q, setQ] = useState("");
	const [results, setResults] = useState<MusicArtist[]>([]);
	const searchPlaceholder = useHolyAttr({ placeholder: "Search catalog artists and press Enter…" });
	const removeTitle = useHolyAttr({ title: "Remove from page" });

	const load = useCallback(
		() =>
			admin
				.artists()
				.then(r => setList(r.artists))
				.catch(e => setError(e.message)),
		[],
	);

	useEffect(() => {
		void load();
	}, [load, refreshKey]);

	const run = (fn: () => Promise<unknown>) => fn().then(load, e => setError(e.message));

	return (
		<div className="flex flex-col gap-3">
			<Err e={error} />
			<Panel dark={dark} className="flex flex-col gap-2.5">
				<div className="flex flex-col gap-0.5">
					<HolyText as="h2" className="text-sm font-bold" text="Find any artist" />
					<HolyText className="text-xs text-(--text-tertiary)" text="Edit any page directly, or verify it without a claim." />
				</div>
				<div className={`flex items-center gap-2 px-3 py-2 rounded-lg border ${dark ? "bg-[#ffffff0a] border-[#ffffff1c] focus-within:border-[#ffffff38]" : "bg-[#00000006] border-[#0000001a] focus-within:border-[#00000036]"}`}>
					<MagnifyingGlassIcon className="size-4 opacity-60 shrink-0" />
					<input
						ref={searchPlaceholder.ref}
						{...searchPlaceholder.placeholder}
						className="flex-1 bg-transparent outline-none text-sm"
						value={q}
						onChange={e => setQ(e.target.value)}
						onKeyDown={e => {
							if (e.key === "Enter" && q.trim()) {
								searchTracks(q, 5)
									.then(r => setResults(r.artists ?? []))
									.catch(() => setResults([]));
							}
						}}
					/>
				</div>
				{results.length > 0 && (
					<div className={`flex flex-col divide-y rounded-lg border overflow-hidden ${dark ? "divide-[#ffffff12] border-[#ffffff14]" : "divide-[#00000010] border-[#00000014]"}`}>
						{results.map(a => (
							<div key={a.id} className="flex items-center gap-3 px-3 py-2">
								{a.picture ? <img src={a.picture} alt="" className="size-8 rounded-full object-cover" /> : <div className="size-8 rounded-full bg-(--tertiary)" />}
								<span className="flex-1 font-semibold text-sm truncate">{a.name}</span>
								<Btn dark={dark} onClick={() => openTab(`about:artists?page=${encodeURIComponent(a.id)}`, a.name)}>
									<HolyText text="Edit page" />
								</Btn>
								<Btn dark={dark} kind="good" onClick={() => void run(() => admin.verify(a.id, a.name))}>
									<CheckBadgeIcon className="size-3.5" />
									<HolyText text="Verify" />
								</Btn>
							</div>
						))}
					</div>
				)}
			</Panel>
			{!list ? (
				<span className="text-sm text-(--text-tertiary)">
					<HolyText text="Loading…" />
				</span>
			) : list.length === 0 ? (
				<Panel dark={dark} className="text-sm text-(--text-tertiary)">
					<HolyText text="No claimed or customized artist pages yet." />
				</Panel>
			) : (
				<Panel dark={dark} flush className={`flex flex-col divide-y ${dark ? "divide-[#ffffff12]" : "divide-[#00000012]"}`}>
					{list.map(a => (
						<div key={a.artistId} className={`flex flex-wrap items-center gap-3 px-4 py-3 duration-100 ${dark ? "hover:bg-[#ffffff07]" : "hover:bg-[#00000005]"}`}>
							{a.image ? <img src={a.image} alt="" className="size-9 rounded-full object-cover" /> : <div className="size-9 rounded-full bg-(--tertiary) flex items-center justify-center text-xs font-bold">{a.name.charAt(0)}</div>}
							<div className="flex flex-col flex-1 min-w-44">
								<span className="font-bold text-sm flex items-center gap-1.5">
									{a.name}
									{a.verified ? (
										<span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] font-bold bg-[#3d91ff]/20 text-[#6aaaff]">
											<CheckBadgeIcon className="size-3" />
											<HolyText text="Verified" />
										</span>
									) : (
										<HolyText className="px-1.5 py-0.5 rounded-md text-[10px] font-bold bg-[#8882] text-(--text-tertiary)" text="Unverified" />
									)}
								</span>
								<span className="text-xs text-(--text-tertiary)">
									{a.verified ? `Verified ${ago(a.verifiedAt)}` : "Not verified"} · edited {ago(a.updatedAt)}
								</span>
							</div>
							<div className="flex flex-wrap gap-1.5">
								{a.members.map(m => (
									<span key={m.userId} className={`inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-md border text-[11px] font-semibold ${dark ? "bg-[#ffffff0e] border-[#ffffff18]" : "bg-[#00000008] border-[#00000014]"}`}>
										{m.name} · {m.role}
										<button
											type="button"
											ref={removeTitle.ref}
											{...removeTitle.placeholder}
											className="p-0.5 rounded hover:bg-(--text-primary)/14 cursor-pointer"
											onClick={() => void run(() => admin.removeMember(a.artistId, m.userId))}
										>
											<XMarkIcon className="size-3" />
										</button>
									</span>
								))}
							</div>
							<div className="flex items-center gap-1.5">
								<Btn dark={dark} onClick={() => openTab(`about:artists?page=${encodeURIComponent(a.artistId)}`, a.name)}>
									<HolyText text="Edit page" />
								</Btn>
								{a.verified ? (
									<Btn dark={dark} kind="danger" onClick={() => confirm(`Revoke ${a.name}? This removes the badge and every manager.`) && void run(() => admin.revoke(a.artistId))}>
										<TrashIcon className="size-3.5" />
										<HolyText text="Revoke" />
									</Btn>
								) : (
									<Btn dark={dark} kind="good" onClick={() => void run(() => admin.verify(a.artistId, a.name))}>
										<CheckBadgeIcon className="size-3.5" />
										<HolyText text="Verify" />
									</Btn>
								)}
							</div>
						</div>
					))}
				</Panel>
			)}
		</div>
	);
};

// --- Users ---

type UserFilter = "all" | "admin" | "premium" | "banned";

const Users = ({ dark, refreshKey }: { dark: boolean; refreshKey: number }) => {
	const [q, setQ] = useState("");
	const [filter, setFilter] = useState<UserFilter>("all");
	const [users, setUsers] = useState<AdminUser[] | null>(null);
	const [error, setError] = useState("");
	const searchPlaceholder = useHolyAttr({ placeholder: "Search by name, @handle, or email…" });
	const premiumTitle = useHolyAttr({ title: "Premium accounts see no ads" });

	const load = useCallback(
		(query = q) =>
			admin
				.users(query)
				.then(r => setUsers(r.users))
				.catch(e => setError(e.message)),
		[q],
	);

	useEffect(() => {
		const t = window.setTimeout(() => void load(q), 250);
		return () => window.clearTimeout(t);
	}, [q, load, refreshKey]);

	const update = (u: AdminUser, change: Parameters<typeof admin.updateUser>[1]) =>
		admin
			.updateUser(u.id, change)
			.then(() => load())
			.catch(e => setError(e.message));

	/** The last account deleted here: its data's download link, to pass on when it couldn't be emailed. */
	const [deleted, setDeleted] = useState<{ name: string; download: string; expires: string; emailed: boolean } | null>(null);
	const remove = (u: AdminUser) => {
		if (!confirm(`Delete ${u.name}'s account and all of its data?\n\nThey can download a copy for 30 days (we email them the link when the account has an email); then it's erased for good. This can't be undone.`)) return;
		setError("");
		admin
			.deleteUser(u.id)
			.then(res => (setDeleted({ name: u.name, ...res }), load()))
			.catch(e => setError(e.message));
	};

	const visible = useMemo(() => {
		if (!users) return null;
		return users.filter(u => {
			if (filter === "admin") return u.role === "admin";
			if (filter === "premium") return u.premium || !!u.premiumUntil || !!u.paidPlan;
			if (filter === "banned") return u.banned;
			return true;
		});
	}, [users, filter]);

	return (
		<div className="flex flex-col gap-3">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className={`flex items-center gap-2 flex-1 min-w-56 px-3 py-2 rounded-lg border ${dark ? "bg-[#ffffff0a] border-[#ffffff1c] focus-within:border-[#ffffff38]" : "bg-[#00000006] border-[#0000001a] focus-within:border-[#00000036]"}`}>
					<MagnifyingGlassIcon className="size-4 opacity-60 shrink-0" />
					<input ref={searchPlaceholder.ref} {...searchPlaceholder.placeholder} className="flex-1 bg-transparent outline-none text-sm" value={q} onChange={e => setQ(e.target.value)} />
				</div>
				<SegGroup dark={dark}>
					{(
						[
							["all", "All"],
							["admin", "Admins"],
							["premium", "Premium"],
							["banned", "Banned"],
						] as const
					).map(([k, label]) => (
						<SegBtn key={k} dark={dark} active={filter === k} onClick={() => setFilter(k)}>
							<HolyText text={label} />
						</SegBtn>
					))}
				</SegGroup>
			</div>
			<Err e={error} />
			{deleted && (
				<div className="flex flex-col gap-2 p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-sm">
					<span>
						Deleted {deleted.name}'s account. {deleted.emailed ? "We emailed them a link to download their data." : "We couldn't email them (no email address on the account, or email isn't set up), so send them this link to download their data."} It works until{" "}
						{new Date(deleted.expires).toLocaleDateString()}.
					</span>
					<div className="flex gap-2">
						<input readOnly value={deleted.download} onFocus={e => e.currentTarget.select()} className="flex-1 min-w-0 px-2.5 py-1 rounded-lg text-xs bg-[#ffffff10] border border-[#ffffff1c] outline-none" />
						<Btn dark={dark} onClick={() => void navigator.clipboard?.writeText(deleted.download)}>
							<HolyText text="Copy link" />
						</Btn>
						<Btn dark={dark} onClick={() => setDeleted(null)}>
							<XMarkIcon className="size-3.5" />
						</Btn>
					</div>
				</div>
			)}
			{!visible ? (
				<span className="text-sm text-(--text-tertiary)">
					<HolyText text="Loading…" />
				</span>
			) : (
				<Panel dark={dark} flush className={`flex flex-col divide-y ${dark ? "divide-[#ffffff12]" : "divide-[#00000012]"}`}>
					{visible.length === 0 && (
						<div className="p-4 text-sm text-(--text-tertiary)">
							<HolyText text="No users found." />
						</div>
					)}
					{visible.map(u => (
						<div key={u.id} className={`flex flex-wrap items-center gap-3 px-4 py-3 duration-100 ${u.banned ? "opacity-65" : ""} ${dark ? "hover:bg-[#ffffff07]" : "hover:bg-[#00000005]"}`}>
							{u.image ? <img src={u.image} alt="" className="size-9 rounded-full object-cover" /> : <div className="size-9 rounded-full bg-(--tertiary) flex items-center justify-center text-xs font-bold">{u.name.charAt(0)}</div>}
							<div className="flex flex-col flex-1 min-w-52">
								<span className="font-semibold text-sm flex items-center gap-1.5 flex-wrap">
									{u.name}
									{u.role === "admin" && <HolyText className="px-1.5 py-0.5 rounded-md text-[10px] font-bold bg-[#3d91ff]/20 text-[#6aaaff]" text="ADMIN" />}
									{u.premium && <HolyText className="px-1.5 py-0.5 rounded-md text-[10px] font-bold bg-amber-500/20 text-amber-300" text="PREMIUM" />}
									{u.paidPlan && <HolyText className="px-1.5 py-0.5 rounded-md text-[10px] font-bold bg-emerald-500/20 text-emerald-300" text={u.paidPlan === "annual" ? "PAID ANNUAL" : "PAID MONTHLY"} />}
									{/* Not on the launch offer's new-member price. */}
									{u.hadPremium && !u.premium && !u.premiumUntil && !u.paidPlan && <HolyText className="px-1.5 py-0.5 rounded-md text-[10px] font-bold bg-[#8882] text-(--text-tertiary)" text="HAD PREMIUM" />}
									{u.premiumUntil && (
										<HolyRich className="px-1.5 py-0.5 rounded-md text-[10px] font-bold bg-orange-500/20 text-orange-300">
											PROMO UNTIL <HolyDynamic>{new Date(u.premiumUntil).toLocaleDateString()}</HolyDynamic>
										</HolyRich>
									)}
									{u.banned && <HolyText className="px-1.5 py-0.5 rounded-md text-[10px] font-bold bg-red-500/20 text-red-400" text="BANNED" />}
								</span>
								<span className="text-xs text-(--text-tertiary)">
									{u.username ? `@${u.username} · ` : ""}
									{u.email} · joined {ago(u.createdAt)} · seen {ago(u.lastSeen)}
									{u.pages ? ` · manages ${u.pages} page${u.pages === 1 ? "" : "s"}` : ""}
									{u.banReason ? ` · banned: ${u.banReason}` : ""}
								</span>
							</div>
							<div className="flex flex-wrap items-center gap-1.5">
								<button
									type="button"
									ref={premiumTitle.ref}
									{...premiumTitle.placeholder}
									onClick={() => void update(u, { premium: !u.premium })}
									className={`inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-semibold cursor-pointer duration-150 ${
										dark ? "bg-[#ffffff10] border-[#ffffff1e] hover:bg-[#ffffff1c]" : "bg-[#00000008] border-[#0000001c] hover:bg-[#00000012]"
									}`}
								>
									<HolyText text={u.premium ? "Remove premium" : "Give premium"} />
								</button>
								{u.role === "admin" ? (
									<Btn dark={dark} disabled={u.adminByEnv} title={u.adminByEnv ? "Admin via ADMIN_EMAILS on the server" : undefined} onClick={() => void update(u, { role: "user" })}>
										<HolyText text="Remove admin" />
									</Btn>
								) : (
									<Btn dark={dark} onClick={() => confirm(`Make ${u.name} an admin?`) && void update(u, { role: "admin" })}>
										<ShieldCheckIcon className="size-3.5" />
										<HolyText text="Make admin" />
									</Btn>
								)}
								{u.banned ? (
									<Btn dark={dark} kind="good" onClick={() => void update(u, { banned: false })}>
										<HolyText text="Unban" />
									</Btn>
								) : (
									<Btn
										dark={dark}
										kind="danger"
										onClick={() => {
											const reason = prompt(`Ban ${u.name}? Optional reason:`);
											if (reason !== null) void update(u, { banned: true, reason });
										}}
									>
										<NoSymbolIcon className="size-3.5" />
										<HolyText text="Ban" />
									</Btn>
								)}
								<Btn dark={dark} kind="danger" disabled={u.role === "admin"} title={u.role === "admin" ? "Remove their admin role first" : "Delete the account and all of its data"} onClick={() => remove(u)}>
									<TrashIcon className="size-3.5" />
									<HolyText text="Delete" />
								</Btn>
							</div>
						</div>
					))}
				</Panel>
			)}
		</div>
	);
};

// --- Reported Comments ---

/** Reported song and album comments, most reported first: delete the comment, or dismiss its reports. */
const ReportedComments = ({ dark, refreshKey, onMutate }: { dark: boolean; refreshKey: number; onMutate: () => Promise<void> }) => {
	const [reports, setReports] = useState<ReportedComment[] | null>(null);
	const [error, setError] = useState("");
	const load = useCallback(
		() =>
			commentsApi
				.reports()
				.then(r => setReports(r.reports))
				.catch(e => setError(e.message)),
		[],
	);
	useEffect(() => {
		void load();
	}, [load, refreshKey]);
	const act = (run: Promise<unknown>) => run.then(() => Promise.all([load(), onMutate()])).catch(e => setError(e.message));

	return (
		<div className="flex flex-col gap-3">
			<Err e={error} />
			{reports === null ? (
				<HolyText as="p" className="text-sm text-(--text-tertiary)" text="Loading…" />
			) : reports.length === 0 ? (
				<Panel dark={dark}>
					<HolyText as="p" className="text-sm text-(--text-tertiary)" text="No reported comments." />
				</Panel>
			) : (
				reports.map(r => (
					<Panel key={r.id} dark={dark} className="flex flex-col gap-2.5">
						<div className="flex flex-wrap items-center gap-2 text-xs text-(--text-tertiary)">
							{/* The author, what it's on and when: data values. */}
							<span className="font-bold text-sm text-(--text-primary)">{r.user.username ? `@${r.user.username}` : r.user.name}</span>
							<span className={`px-1.5 py-0.5 rounded-md text-[10px] font-bold uppercase ${dark ? "bg-[#ffffff14]" : "bg-[#0000000d]"}`}>{r.kind}</span>
							<span>{r.target.replace("|", " – ")}</span>
							<span>· {commentAge(r.at)}</span>
							<span className="ml-auto rounded-md bg-red-500/15 border border-red-500/30 px-2 py-0.5 font-bold text-red-400 tabular-nums">
								{r.reports} <HolyText text={r.reports === 1 ? "report" : "reports"} />
							</span>
						</div>
						{/* The comment and the reasons given: user content. */}
						<p className={`whitespace-pre-wrap break-words text-sm p-3 rounded-lg border ${dark ? "bg-[#00000028] border-[#ffffff12]" : "bg-[#00000005] border-[#00000012]"}`}>{r.body}</p>
						<div className="flex flex-wrap items-center justify-between gap-2">
							<span className="text-xs text-(--text-tertiary)">{r.reasons.length > 0 ? r.reasons.join(" · ") : ""}</span>
							<div className="flex gap-2">
								<Btn dark={dark} kind="danger" onClick={() => void act(commentsApi.remove(r.id))}>
									<TrashIcon className="size-3.5" />
									<HolyText text="Delete comment" />
								</Btn>
								<Btn dark={dark} onClick={() => void act(commentsApi.dismiss(r.id))}>
									<CheckIcon className="size-3.5" />
									<HolyText text="Dismiss reports" />
								</Btn>
							</div>
						</div>
					</Panel>
				))
			)}
		</div>
	);
};

// --- Blog ---

type BlogDraft = { slug: string; title: string; kind: PostKind; summary: string; bodyMd: string; published: boolean; source: "file" | "db" | "new" };

/** The blog: posts shipped as files (saving one makes a row that replaces it) and posts written here, as drafts or published. */
const BlogAdmin = ({ dark, refreshKey }: { dark: boolean; refreshKey: number }) => {
	const [posts, setPosts] = useState<AdminBlogPost[] | null>(null);
	const [draft, setDraft] = useState<BlogDraft | null>(null);
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const load = useCallback(
		() =>
			admin
				.blog()
				.then(setPosts)
				.catch(e => setError(String((e as Error).message))),
		[],
	);
	useEffect(() => {
		void load();
	}, [load, refreshKey]);
	const preview = useMemo(() => (draft ? renderMarkdownSafe(draft.bodyMd) : ""), [draft?.bodyMd]);

	const field = `w-full rounded-lg border px-3 py-2 text-sm outline-none duration-150 ${dark ? "bg-[#ffffff0a] border-[#ffffff1c] focus:border-[#ffffff38]" : "bg-[#00000006] border-[#0000001a] focus:border-[#00000036]"}`;
	const edit = (p: AdminBlogPost) => setDraft({ slug: p.slug, title: p.title, kind: p.kind, summary: p.summary, bodyMd: p.bodyMd, published: p.published, source: p.source });
	const save = async (published: boolean) => {
		if (!draft) return;
		setBusy(true);
		setError("");
		try {
			await admin.saveBlog(draft.slug, { title: draft.title, kind: draft.kind, summary: draft.summary, bodyMd: draft.bodyMd, published });
			await load();
			setDraft(null);
		} catch (e) {
			setError(String((e as Error).message));
		} finally {
			setBusy(false);
		}
	};
	const remove = async () => {
		if (!draft || !window.confirm(`Delete "${draft.title}"?`)) return;
		setBusy(true);
		try {
			await admin.deleteBlog(draft.slug);
			await load();
			setDraft(null);
		} catch (e) {
			setError(String((e as Error).message));
		} finally {
			setBusy(false);
		}
	};
	const slugOk = /^[a-z0-9-]{1,80}$/.test(draft?.slug ?? "");
	const file = draft?.source === "file";

	return (
		<div className="flex flex-col gap-4">
			<Err e={error} />
			<div className="grid gap-4 @tab-lg/tab:grid-cols-[320px_1fr] items-start">
				<Panel dark={dark} className="flex flex-col gap-2">
					<div className="flex items-center justify-between gap-2 pb-1">
						<HolyRich className="text-sm font-bold">
							Posts {posts ? <span className="text-(--text-tertiary) font-semibold">(<HolyDynamic>{posts.length}</HolyDynamic>)</span> : null}
						</HolyRich>
						<Btn dark={dark} kind="primary" onClick={() => setDraft({ slug: "", title: "", kind: "devlog", summary: "", bodyMd: "", published: false, source: "new" })}>
							<PlusIcon className="size-3.5" />
							<HolyText text="New post" />
						</Btn>
					</div>
					{!posts && <HolyText className="text-sm text-(--text-tertiary)" text="Loading…" />}
					{posts?.map(p => (
						<button
							key={p.slug}
							type="button"
							className={`flex flex-col gap-1 rounded-lg border px-3 py-2 text-left cursor-pointer duration-150 ${
								draft?.slug === p.slug
									? dark
										? "bg-[#ffffff14] border-[#ffffff2a]"
										: "bg-[#0000000c] border-[#00000024]"
									: dark
										? "border-transparent hover:bg-[#ffffff0b]"
										: "border-transparent hover:bg-[#00000006]"
							}`}
							onClick={() => edit(p)}
						>
							{/* The post's title, slug and date: data values. */}
							<span className="font-semibold text-sm leading-tight">{p.title}</span>
							<span className="flex flex-wrap items-center gap-1.5 text-[11px] text-(--text-tertiary)">
								<HolyText className={`rounded-md px-1.5 py-0.5 font-bold ${dark ? "bg-[#ffffff14]" : "bg-[#00000010]"}`} text={KIND_LABELS[p.kind]} />
								<HolyText
									className={`rounded-md px-1.5 py-0.5 font-bold ${p.source === "file" ? "bg-[#3987e5]/20 text-[#7eb3f5]" : p.published ? "bg-emerald-500/15 text-emerald-400" : "bg-amber-500/15 text-amber-300"}`}
									text={p.source === "file" ? "File" : p.published ? "Published" : "Draft"}
								/>
								<span>{postDate(p.date)}</span>
								<span className="font-mono">/{p.slug}</span>
							</span>
						</button>
					))}
				</Panel>
				<Panel dark={dark} className="flex flex-col gap-3">
					{!draft ? (
						<HolyText className="text-sm text-(--text-tertiary)" text="Pick a post to edit it, or start a new one. Posts are written in Markdown; raw HTML is shown as text." />
					) : (
						<>
							<div className="flex flex-wrap items-center justify-between gap-2">
								<HolyText as="h2" className="text-sm font-bold" text={draft.source === "new" ? "New post" : file ? "Shipped with the code" : draft.published ? "Published post" : "Draft"} />
								{file && <HolyText className="text-xs text-(--text-tertiary)" text="Saving makes a copy that replaces the file until it's deleted." />}
							</div>
							<label className="flex flex-col gap-1 text-xs font-semibold text-(--text-tertiary)">
								<HolyText text="Slug (the address: /blog/slug)" />
								<input className={`${field} font-mono`} value={draft.slug} disabled={draft.source !== "new"} onChange={e => setDraft({ ...draft, slug: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, "-") })} />
							</label>
							<label className="flex flex-col gap-1 text-xs font-semibold text-(--text-tertiary)">
								<HolyText text="Title" />
								<input className={field} value={draft.title} onChange={e => setDraft({ ...draft, title: e.target.value })} />
							</label>
							<div className="grid gap-3 @tab-sm/tab:grid-cols-[auto_1fr]">
								<label className="flex flex-col gap-1 text-xs font-semibold text-(--text-tertiary)">
									<HolyText text="Kind" />
									{/* The options are form values the user must read. */}
									<select className={field} value={draft.kind} onChange={e => setDraft({ ...draft, kind: e.target.value as PostKind })}>
										{POST_KINDS.map(k => (
											<option key={k} value={k}>
												{KIND_LABELS[k]}
											</option>
										))}
									</select>
								</label>
								<label className="flex flex-col gap-1 text-xs font-semibold text-(--text-tertiary)">
									<HolyText text="Summary (shown in the list and the home page notice)" />
									<input className={field} value={draft.summary} onChange={e => setDraft({ ...draft, summary: e.target.value })} />
								</label>
							</div>
							<div className="grid gap-3 @tab-lg/tab:grid-cols-2">
								<label className="flex flex-col gap-1 text-xs font-semibold text-(--text-tertiary)">
									<HolyText text="Markdown" />
									<textarea className={`${field} min-h-80 resize-y font-mono text-xs leading-relaxed`} value={draft.bodyMd} onChange={e => setDraft({ ...draft, bodyMd: e.target.value })} />
								</label>
								<div className="flex flex-col gap-1 text-xs font-semibold text-(--text-tertiary)">
									<HolyText text="Preview" />
									{/* The admin's own post, rendered and sanitized. */}
									<div className={`blog-post min-h-80 rounded-lg border p-3 text-sm font-normal text-(--text-primary) ${dark ? "bg-[#00000024] border-[#ffffff14]" : "bg-[#00000005] border-[#00000014]"}`} dangerouslySetInnerHTML={{ __html: preview }} />
								</div>
							</div>
							<div className="flex flex-wrap items-center gap-2 pt-1">
								<Btn dark={dark} kind="primary" disabled={busy || !slugOk || !draft.title.trim()} onClick={() => void save(true)}>
									<CheckIcon className="size-3.5" />
									<HolyText text={draft.published ? "Save and keep published" : "Publish"} />
								</Btn>
								<Btn dark={dark} disabled={busy || !slugOk || !draft.title.trim()} onClick={() => void save(false)}>
									<PencilIcon className="size-3.5" />
									<HolyText text={draft.published ? "Unpublish (keep as draft)" : "Save draft"} />
								</Btn>
								{draft.source === "db" && (
									<Btn dark={dark} kind="danger" disabled={busy} onClick={() => void remove()}>
										<TrashIcon className="size-3.5" />
										<HolyText text="Delete" />
									</Btn>
								)}
								<Btn dark={dark} disabled={busy} onClick={() => setDraft(null)}>
									<HolyText text="Cancel" />
								</Btn>
							</div>
						</>
					)}
				</Panel>
			</div>
		</div>
	);
};

// --- Store Moderation ---

type StoreFilter = "all" | "pending" | "reported" | "featured";

const StoreAdmin = ({ dark, refreshKey, onMutate }: { dark: boolean; refreshKey: number; onMutate: () => Promise<void> }) => {
	const [items, setItems] = useState<AdminStoreItem[] | null>(null);
	const [filter, setFilter] = useState<StoreFilter>("all");
	const [error, setError] = useState("");
	const [busyId, setBusyId] = useState<string | null>(null);
	const [inspectedId, setInspectedId] = useState<string | null>(null);

	const load = useCallback(
		() =>
			adminListStore()
				.then(setItems)
				.catch(e => setError(e instanceof Error ? e.message : "Could not load store items")),
		[],
	);

	useEffect(() => {
		void load();
	}, [load, refreshKey]);

	const update = async (id: string, changes: Parameters<typeof adminUpdateStoreItem>[1]) => {
		setBusyId(id);
		setError("");
		try {
			await adminUpdateStoreItem(id, changes);
			await Promise.all([load(), onMutate()]);
		} catch (e) {
			setError(e instanceof Error ? e.message : "Update failed");
		} finally {
			setBusyId(null);
		}
	};

	const remove = async (id: string) => {
		setBusyId(id);
		setError("");
		try {
			await adminDeleteStoreItem(id);
			setItems(prev => (prev ? prev.filter(i => i.id !== id) : prev));
			await onMutate();
		} catch (e) {
			setError(e instanceof Error ? e.message : "Delete failed");
		} finally {
			setBusyId(null);
		}
	};

	const visible = useMemo(() => {
		if (!items) return null;
		return items.filter(item => {
			if (filter === "pending") return item.status === "pending";
			if (filter === "reported") return item.reports > 0;
			if (filter === "featured") return item.featured;
			return true;
		});
	}, [items, filter]);

	if (error) return <Err e={error} />;
	if (!visible) {
		return (
			<span className="text-sm text-(--text-tertiary)">
				<HolyText text="Loading…" />
			</span>
		);
	}

	return (
		<div className="flex flex-col gap-3">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<SegGroup dark={dark}>
					{(
						[
							["all", "All"],
							["pending", "Pending"],
							["reported", "Reported"],
							["featured", "Featured"],
						] as const
					).map(([k, label]) => (
						<SegBtn key={k} dark={dark} active={filter === k} onClick={() => setFilter(k)}>
							<HolyText text={label} />
						</SegBtn>
					))}
				</SegGroup>
				<HolyRich className="text-xs text-(--text-tertiary)">
					<HolyDynamic>{visible.length}</HolyDynamic> community item<HolyDynamic>{visible.length === 1 ? "" : "s"}</HolyDynamic>
				</HolyRich>
			</div>

			{visible.length === 0 ? (
				<Panel dark={dark}>
					<HolyText as="p" text={filter === "all" ? "No community store items published yet." : "No store items match this filter."} className="text-sm text-(--text-tertiary)" />
				</Panel>
			) : (
				visible.map(item => {
					const palette = item.payload?.palette;
					const busy = busyId === item.id;
					const isExt = item.kind === "extension";
					const inspecting = inspectedId === item.id;
					return (
						<Panel key={item.id} dark={dark} className="flex flex-col gap-3">
							<div className="flex flex-wrap items-center justify-between gap-3">
								<div className="flex items-center gap-3 min-w-0 flex-1">
									{isExt ? (
										<span className="flex size-9 shrink-0 items-center justify-center rounded-lg text-white" style={{ backgroundColor: item.payload?.accentColor || "#fb74fe" }}>
											<PuzzlePieceIcon className="size-4" />
										</span>
									) : (
										palette && (
											<div className="flex -space-x-1.5 shrink-0">
												{[palette.primary, palette.secondary, palette.accent].map((hex, i) => (
													<span key={`${hex}-${i}`} className="size-6 rounded-full ring-2 ring-(--secondary)" style={{ backgroundColor: hex }} />
												))}
											</div>
										)
									)}
									<div className="min-w-0">
										<div className="flex items-center gap-1.5 flex-wrap">
											<span className="font-bold text-sm truncate">{item.name}</span>
											<span className="text-[11px] font-mono text-(--text-tertiary)">v{item.version}</span>
											<span className={`px-1.5 py-0.5 rounded-md text-[10px] font-bold uppercase ${dark ? "bg-[#ffffff14]" : "bg-[#0000000d]"}`}>{item.kind}</span>
											<span
												className={`px-1.5 py-0.5 rounded-md text-[10px] font-bold uppercase ${
													item.status === "published" ? "bg-emerald-500/15 text-emerald-400" : item.status === "pending" ? "bg-amber-500/15 text-amber-300" : "bg-red-500/15 text-red-400"
												}`}
											>
												{item.status}
											</span>
											{item.featured && (
												<span className="px-1.5 py-0.5 rounded-md text-[10px] font-bold uppercase bg-amber-400 text-black">
													<HolyText text="Featured" />
												</span>
											)}
											{item.reports > 0 && (
												<span className="px-1.5 py-0.5 rounded-md text-[10px] font-bold bg-red-500/20 text-red-300">
													{item.reports} report{item.reports === 1 ? "" : "s"}
												</span>
											)}
										</div>
										<div className="text-xs text-(--text-tertiary) mt-0.5">
											{item.author.username ? `@${item.author.username}` : item.author.name} · {item.installs} installs · {item.likes} likes · {ago(item.createdAt)}
											{item.moderationNote ? ` · note: ${item.moderationNote}` : ""}
										</div>
									</div>
								</div>

								<div className="flex flex-wrap items-center gap-1.5 shrink-0">
									{isExt && (
										<Btn dark={dark} onClick={() => setInspectedId(inspecting ? null : item.id)}>
											<CodeBracketIcon className="size-3.5" />
											<HolyText text={inspecting ? "Hide Code" : "Inspect Code"} />
										</Btn>
									)}
									<Btn dark={dark} disabled={busy} onClick={() => void update(item.id, { featured: !item.featured })}>
										<StarIcon className="size-3.5" />
										<HolyText text={item.featured ? "Unfeature" : "Feature"} />
									</Btn>
									{item.status !== "published" ? (
										<Btn dark={dark} kind="good" disabled={busy} onClick={() => void update(item.id, { status: "published", moderationNote: "", clearReports: true })}>
											<CheckIcon className="size-3.5" />
											<HolyText text="Approve" />
										</Btn>
									) : (
										<Btn dark={dark} disabled={busy} onClick={() => void update(item.id, { status: "removed" })}>
											<NoSymbolIcon className="size-3.5" />
											<HolyText text="Hide" />
										</Btn>
									)}
									{item.status === "pending" && (
										<Btn
											dark={dark}
											kind="danger"
											disabled={busy}
											onClick={() => {
												const note = window.prompt(`Reject "${item.name}"? Optional note for the author:`);
												if (note !== null) void update(item.id, { status: "rejected", moderationNote: note.trim() });
											}}
										>
											<XMarkIcon className="size-3.5" />
											<HolyText text="Reject" />
										</Btn>
									)}
									{item.reports > 0 && (
										<Btn dark={dark} disabled={busy} onClick={() => void update(item.id, { clearReports: true })}>
											<HolyText text="Dismiss Reports" />
										</Btn>
									)}
									<Btn dark={dark} kind="danger" disabled={busy} onClick={() => void remove(item.id)}>
										<TrashIcon className="size-3.5" />
										<HolyText text="Delete" />
									</Btn>
								</div>
							</div>

							{isExt && inspecting && (
								<div className={`flex flex-col gap-2.5 p-3 rounded-xl border text-xs ${dark ? "bg-[#00000040] border-[#ffffff14]" : "bg-[#0000000a] border-[#00000014]"}`}>
									<div className="flex flex-wrap items-center gap-2">
										<HolyText text="Target sites:" className="font-bold text-(--text-tertiary)" />
										{(item.payload?.matches ?? ["*"]).map(m => (
											<span key={m} className={`px-1.5 py-0.5 rounded font-mono ${dark ? "bg-[#ffffff12]" : "bg-[#0000000e]"}`}>
												{m}
											</span>
										))}
										{item.payload?.runAt && <span className="ml-auto font-mono text-(--accent)">runAt: {item.payload.runAt}</span>}
									</div>
									{item.payload?.css && (
										<div className="flex flex-col gap-1">
											<HolyText text="CSS" className="font-bold text-sky-400" />
											<pre className="max-h-48 overflow-auto p-2.5 rounded-lg bg-black/35 text-neutral-100 font-mono whitespace-pre-wrap break-all">{item.payload.css}</pre>
										</div>
									)}
									{item.payload?.js && (
										<div className="flex flex-col gap-1">
											<HolyText text="JavaScript" className="font-bold text-amber-400" />
											<pre className="max-h-56 overflow-auto p-2.5 rounded-lg bg-black/35 text-neutral-100 font-mono whitespace-pre-wrap break-all">{item.payload.js}</pre>
										</div>
									)}
									{!!item.payload?.blockRules?.length && (
										<div className="flex flex-col gap-1">
											<HolyText text="Block Rules" className="font-bold text-rose-400" />
											<pre className="max-h-36 overflow-auto p-2.5 rounded-lg bg-black/35 text-neutral-100 font-mono whitespace-pre-wrap break-all">{item.payload.blockRules.join("\n")}</pre>
										</div>
									)}
								</div>
							)}
						</Panel>
					);
				})
			)}
		</div>
	);
};

// --- Feature Requests Moderation ---

const REQ_TYPE_ICONS: Record<RequestType, ComponentType<{ className?: string }>> = {
	feature: SparklesIcon,
	improvement: WrenchScrewdriverIcon,
	content: MusicalNoteIcon,
	bug: BugAntIcon,
};

const reqTypeCls = (type: RequestType, dark: boolean) => {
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

const reqStatusCls = (status: RequestStatus, dark: boolean) => {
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

const RequestsAdmin = ({ dark, refreshKey, onMutate }: { dark: boolean; refreshKey: number; onMutate: () => Promise<void> }) => {
	const [items, setItems] = useState<FeatureRequest[] | null>(null);
	const [statusFilter, setStatusFilter] = useState<RequestStatus | "all">("all");
	const [typeFilter, setTypeFilter] = useState<RequestType | "all">("all");
	const [sort, setSort] = useState<"newest" | "votes">("newest");
	const [q, setQ] = useState("");
	const [replies, setReplies] = useState<Record<number, string>>({});
	const [busyId, setBusyId] = useState<number | null>(null);
	const [error, setError] = useState("");

	const searchAttr = useHolyAttr({ placeholder: "Search requests by title, category, or author…" });
	const replyAttr = useHolyAttr({ placeholder: "Public / submitter reply note…" });

	const load = useCallback(
		() =>
			feedbackApi
				.adminList()
				.then(r => {
					setItems(r.requests);
					setReplies(prev => {
						const next = { ...prev };
						for (const req of r.requests) {
							if (next[req.id] === undefined) next[req.id] = req.adminReply;
						}
						return next;
					});
				})
				.catch(e => setError(e instanceof Error ? e.message : "Could not load feature requests")),
		[],
	);

	useEffect(() => {
		setError("");
		void load();
	}, [load, refreshKey]);

	const patch = async (id: number, changes: Parameters<typeof feedbackApi.adminUpdate>[1]) => {
		setBusyId(id);
		setError("");
		try {
			const { request } = await feedbackApi.adminUpdate(id, changes);
			setItems(prev => (prev ? prev.map(r => (r.id === id ? request : r)) : prev));
			setReplies(prev => ({ ...prev, [id]: request.adminReply }));
			await onMutate();
		} catch (e) {
			setError(e instanceof Error ? e.message : "Update failed");
		} finally {
			setBusyId(null);
		}
	};

	const remove = async (req: FeatureRequest) => {
		if (!window.confirm(`Delete feature request "${req.title}"?`)) return;
		setBusyId(req.id);
		setError("");
		try {
			await feedbackApi.adminDelete(req.id);
			setItems(prev => (prev ? prev.filter(r => r.id !== req.id) : prev));
			await onMutate();
		} catch (e) {
			setError(e instanceof Error ? e.message : "Delete failed");
		} finally {
			setBusyId(null);
		}
	};

	const visible = useMemo(() => {
		if (!items) return null;
		const needle = q.trim().toLowerCase();
		const filtered = items.filter(r => {
			if (statusFilter !== "all" && r.status !== statusFilter) return false;
			if (typeFilter !== "all" && r.type !== typeFilter) return false;
			if (needle) {
				const hay = `${r.title} ${r.body} ${r.category} ${r.author.name} ${r.author.username ?? ""} ${r.author.email ?? ""}`.toLowerCase();
				if (!hay.includes(needle)) return false;
			}
			return true;
		});
		if (sort === "votes") {
			return [...filtered].sort((a, b) => b.votes - a.votes || new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
		}
		return [...filtered].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
	}, [items, statusFilter, typeFilter, q, sort]);

	return (
		<div className="flex flex-col gap-3">
			{/* Top Filter + Sort Row */}
			<div className="flex flex-wrap items-center justify-between gap-2">
				<SegGroup dark={dark}>
					{(["all", ...REQUEST_STATUSES] as const).map(s => {
						const count = items ? (s === "all" ? items.length : items.filter(r => r.status === s).length) : 0;
						return (
							<SegBtn key={s} dark={dark} active={statusFilter === s} onClick={() => setStatusFilter(s)}>
								<HolyText text={s === "all" ? "All" : REQUEST_STATUS_LABELS[s]} />
								{items && <span className="text-[10px] opacity-65 tabular-nums">{count}</span>}
							</SegBtn>
						);
					})}
				</SegGroup>
				<div className="flex items-center gap-2">
					<SegGroup dark={dark}>
						<SegBtn dark={dark} active={sort === "newest"} onClick={() => setSort("newest")}>
							<HolyText text="Newest" />
						</SegBtn>
						<SegBtn dark={dark} active={sort === "votes"} onClick={() => setSort("votes")}>
							<HolyText text="Most Upvoted" />
						</SegBtn>
					</SegGroup>
					<Btn dark={dark} onClick={() => openTab("about:feedback", "Feedback")}>
						<LightBulbIcon className="size-3.5" />
						<HolyText text="Open Board" />
					</Btn>
				</div>
			</div>

			{/* Search + Type Filter Row */}
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className={`flex items-center gap-2 flex-1 min-w-56 px-3 py-2 rounded-lg border ${dark ? "bg-[#ffffff0a] border-[#ffffff1c] focus-within:border-[#ffffff38]" : "bg-[#00000006] border-[#0000001a] focus-within:border-[#00000036]"}`}>
					<MagnifyingGlassIcon className="size-4 opacity-60 shrink-0" />
					<input ref={searchAttr.ref} {...searchAttr.placeholder} className="flex-1 bg-transparent outline-none text-sm" value={q} onChange={e => setQ(e.target.value)} />
				</div>
				<SegGroup dark={dark}>
					<SegBtn dark={dark} active={typeFilter === "all"} onClick={() => setTypeFilter("all")}>
						<HolyText text="All Types" />
					</SegBtn>
					{REQUEST_TYPES.map(t => (
						<SegBtn key={t} dark={dark} active={typeFilter === t} onClick={() => setTypeFilter(t)}>
							<HolyText text={REQUEST_TYPE_META[t].short} />
						</SegBtn>
					))}
				</SegGroup>
			</div>

			<Err e={error} />

			{!visible ? (
				<span className="text-sm text-(--text-tertiary)">
					<HolyText text="Loading…" />
				</span>
			) : visible.length === 0 ? (
				<Panel dark={dark}>
					<HolyText as="p" className="text-sm text-(--text-tertiary)" text={items && items.length > 0 ? "No feature requests match these filters." : "No feature requests submitted yet."} />
				</Panel>
			) : (
				visible.map(req => {
					const busy = busyId === req.id;
					const TypeIcon = REQ_TYPE_ICONS[req.type];
					const draftReply = replies[req.id] ?? req.adminReply;
					const replyDirty = draftReply.trim() !== req.adminReply.trim();
					return (
						<Panel key={req.id} dark={dark} className="flex items-start gap-3.5">
							<div className={`w-12 py-2 px-1 rounded-lg border flex flex-col items-center justify-center gap-0.5 shrink-0 ${dark ? "bg-[#ffffff07] border-[#ffffff18]" : "bg-[#00000005] border-[#00000016]"}`}>
								<ChevronUpIcon className="size-3.5 text-(--text-tertiary)" />
								<span className="text-xs font-extrabold tabular-nums">{req.votes}</span>
							</div>

							<div className="flex-1 min-w-0 flex flex-col gap-2.5">
								<div className="flex flex-wrap items-start justify-between gap-2">
									<div className="flex flex-wrap items-center gap-1.5 min-w-0">
										<span className="font-bold text-sm">{req.title}</span>
										<span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] font-bold uppercase ${reqTypeCls(req.type, dark)}`}>
											<TypeIcon className="size-2.5" />
											<HolyText text={REQUEST_TYPE_META[req.type].short} />
										</span>
										<span className={`px-1.5 py-0.5 rounded-md text-[10px] font-bold uppercase ${dark ? "bg-[#ffffff12] text-(--text-secondary)" : "bg-[#0000000c] text-(--text-secondary)"}`}>
											{req.category}
										</span>
										<span className={`px-1.5 py-0.5 rounded-md text-[10px] font-bold uppercase ${reqStatusCls(req.status, dark)}`}>
											<HolyText text={REQUEST_STATUS_LABELS[req.status]} />
										</span>
										<span
											className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] font-bold uppercase ${
												req.isPublic ? "bg-emerald-500/15 text-emerald-400" : dark ? "bg-[#ffffff10] text-(--text-tertiary)" : "bg-[#0000000c] text-(--text-tertiary)"
											}`}
										>
											{req.isPublic ? <GlobeAltIcon className="size-2.5" /> : <LockClosedIcon className="size-2.5" />}
											<HolyText text={req.isPublic ? "Public" : "Private"} />
										</span>
									</div>
									<span className="text-xs text-(--text-tertiary) shrink-0">
										{req.author.username ? `@${req.author.username}` : req.author.name}
										{req.author.email ? ` (${req.author.email})` : ""} · {ago(req.createdAt)}
									</span>
								</div>

								<p className={`text-sm whitespace-pre-wrap break-words p-3 rounded-lg border leading-relaxed ${dark ? "bg-[#00000024] border-[#ffffff12] text-(--text-secondary)" : "bg-[#00000004] border-[#00000012] text-(--text-secondary)"}`}>
									{req.body}
								</p>

								{req.env && <div className="text-[11px] font-mono text-(--text-tertiary)">{req.env}</div>}

								<div className="flex flex-wrap items-center gap-2">
									{/* Status options are form values the admin must read. */}
									<select
										disabled={busy}
										value={req.status}
										onChange={e => void patch(req.id, { status: e.target.value as RequestStatus })}
										className={`px-2.5 py-1.5 rounded-lg border text-xs font-semibold outline-none cursor-pointer ${dark ? "bg-[#1e1924] border-[#ffffff22] text-white" : "bg-white border-[#00000022] text-black"}`}
									>
										{REQUEST_STATUSES.map(s => (
											<option key={s} value={s}>
												{REQUEST_STATUS_LABELS[s]}
											</option>
										))}
									</select>

									<Btn dark={dark} kind={req.isPublic ? "secondary" : "good"} disabled={busy} onClick={() => void patch(req.id, { isPublic: !req.isPublic })}>
										{req.isPublic ? <LockClosedIcon className="size-3.5" /> : <GlobeAltIcon className="size-3.5" />}
										<HolyText text={req.isPublic ? "Make Private" : "Publish to Board"} />
									</Btn>

									<input
										ref={replyAttr.ref}
										{...replyAttr.placeholder}
										value={draftReply}
										onChange={e => setReplies(prev => ({ ...prev, [req.id]: e.target.value }))}
										className={`flex-1 min-w-48 px-3 py-1.5 rounded-lg border text-xs outline-none duration-150 ${dark ? "bg-[#ffffff0b] border-[#ffffff1c] focus:border-[#ffffff38]" : "bg-[#00000006] border-[#0000001a] focus:border-[#00000036]"}`}
									/>

									<Btn dark={dark} kind="primary" disabled={busy || !replyDirty} onClick={() => void patch(req.id, { adminReply: draftReply.trim() })}>
										<CheckIcon className="size-3.5" />
										<HolyText text="Save Reply" />
									</Btn>

									<Btn dark={dark} kind="danger" disabled={busy} onClick={() => void remove(req)}>
										<TrashIcon className="size-3.5" />
										<HolyText text="Delete" />
									</Btn>
								</div>
							</div>
						</Panel>
					);
				})
			)}
		</div>
	);
};

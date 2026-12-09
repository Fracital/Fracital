import { BoltIcon, CalendarDaysIcon, CheckIcon, ClockIcon, FireIcon, GiftIcon, PencilIcon, PlayIcon, PlusIcon, SparklesIcon, StopIcon, TagIcon, TicketIcon, TrashIcon, TrophyIcon, UsersIcon, XMarkIcon } from "@heroicons/react/24/solid";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { HolyDynamic, HolyRich } from "../components/common/HolyRich";
import { HolyText } from "../components/common/HolyText";
import { SlidingPillGroup } from "../components/common/SlidingPillGroup";
import { useHolyAttr } from "../libs/holy-attr";
import {
	type AdminPromoCampaign,
	type AdminPromoCampaignInput,
	type AdminPromoEntry,
	type AdminPromoEntryWinner,
	adminPromos,
	describeReward,
	describeRuleList,
	PROMO_ACCENTS,
	PROMO_ACTION_LABELS,
	PROMO_PRESETS,
	type PromoActionKind,
	type PromoDropMode,
	type PromoMode,
	type PromoRewardType,
	type PromoStatus,
	type PromoTrigger,
} from "../libs/promos";

type DrawerMode = { kind: "edit"; id: string | null } | { kind: "winners"; id: string; tab?: "winners" | "entries" } | null;
type FulfillFilter = "all" | "pending" | "fulfilled";

const toLocalDatetime = (iso: string | null) => {
	if (!iso) return "";
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return "";
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const fromLocalDatetime = (val: string) => {
	if (!val.trim()) return null;
	const d = new Date(val);
	return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

const ago = (d: string | null) => {
	if (!d) return "never";
	const s = (Date.now() - new Date(d).getTime()) / 1000;
	if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m ago`;
	if (s < 86400) return `${Math.round(s / 3600)}h ago`;
	return `${Math.round(s / 86400)}d ago`;
};

const emptyDraft = (): AdminPromoCampaignInput => ({
	title: "New Weekend Promo",
	subtitle: "Complete the goal to unlock your reward!",
	accent: "#fb74fe",
	mode: "instant",
	status: "draft",
	startsAt: null,
	endsAt: null,
	slots: 20,
	unlimitedSlots: false,
	matchLogic: "all",
	triggers: [{ type: "action", action: "songs_played", target: 25 }],
	rewardType: "custom",
	rewardDays: 30,
	badgeTitle: null,
	badgeColor: "#fb74fe",
	customTitle: "1,000 Robux Gift Code",
	customInstructions: "Enter your Discord tag or Roblox username when you win.",
	showOnHome: true,
});

const campaignToDraft = (p: AdminPromoCampaign): AdminPromoCampaignInput => ({
	title: p.title,
	subtitle: p.subtitle,
	accent: p.accent,
	mode: p.mode,
	status: p.status,
	startsAt: p.startsAt,
	endsAt: p.endsAt,
	slots: p.slots,
	unlimitedSlots: p.mode === "raffle" ? false : p.unlimitedSlots,
	matchLogic: p.matchLogic,
	triggers: p.triggers.map(t => ({ ...t })),
	rewardType: p.rewardType,
	rewardDays: p.rewardDays,
	badgeTitle: p.badgeTitle,
	badgeColor: p.badgeColor,
	customTitle: p.customTitle,
	customInstructions: p.customInstructions,
	showOnHome: p.showOnHome,
});

const Panel = ({ dark, children, className = "", flush = false }: { dark: boolean; children: ReactNode; className?: string; flush?: boolean }) => (
	<div className={`rounded-xl border ${flush ? "overflow-hidden" : "p-4"} ${dark ? "bg-[#ffffff09] border-[#ffffff1c]" : "bg-[#00000005] border-[#0000001a]"} ${className}`}>{children}</div>
);

const Btn = ({ dark, children, onClick, kind = "secondary", disabled, title, className = "" }: { dark: boolean; children: ReactNode; onClick: () => void; kind?: "primary" | "secondary" | "danger" | "good"; disabled?: boolean; title?: string; className?: string }) => {
	const { ref, placeholder } = useHolyAttr(title ? { title, "aria-label": title } : {});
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
		<button
			ref={ref}
			{...placeholder}
			type="button"
			disabled={disabled}
			onClick={onClick}
			className={`inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-semibold disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer duration-150 whitespace-nowrap ${cls} ${className}`}
		>
			{children}
		</button>
	);
};

const statusPillCls = (status: PromoStatus, dark: boolean) => {
	if (status === "running") return dark ? "bg-emerald-500/15 text-emerald-300" : "bg-emerald-500/12 text-emerald-700";
	if (status === "scheduled") return dark ? "bg-sky-500/15 text-sky-300" : "bg-sky-500/12 text-sky-700";
	if (status === "ended") return dark ? "bg-red-500/15 text-red-300" : "bg-red-500/12 text-red-700";
	return "bg-[#8882] text-(--text-tertiary)";
};

const statusLabel = (status: PromoStatus) => (status === "running" ? "Running" : status === "scheduled" ? "Scheduled" : status === "ended" ? "Ended" : "Draft");

const rewardIcon = (type: PromoRewardType) => {
	if (type === "premium") return <SparklesIcon className="size-3.5 shrink-0" />;
	if (type === "badge") return <TagIcon className="size-3.5 shrink-0" />;
	return <GiftIcon className="size-3.5 shrink-0" />;
};

const triggerIcon = (type: PromoTrigger["type"]) => {
	if (type === "streak") return <FireIcon className="size-3.5 text-[#ff8a3d] shrink-0" />;
	if (type === "time") return <ClockIcon className="size-3.5 text-sky-400 shrink-0" />;
	if (type === "action") return <BoltIcon className="size-3.5 text-amber-400 shrink-0" />;
	return <CalendarDaysIcon className="size-3.5 text-emerald-400 shrink-0" />;
};

const FulfillmentNoteInput = ({ value, onChange, className }: { value: string; onChange: (v: string) => void; className: string }) => {
	const { ref, placeholder } = useHolyAttr({ placeholder: "Delivery note (e.g. Sent Robux code via DM)" });
	return <input ref={ref} {...placeholder} type="text" value={value} onChange={e => onChange(e.target.value)} className={className} />;
};

/** Option C: Command Table + Slide-Over 4-Step Promo Wizard & Prize Fulfillment Drawer. */
export const AdminPromos = ({ dark, refreshKey, onMutate }: { dark: boolean; refreshKey: number; onMutate?: () => Promise<void> }) => {
	const [promos, setPromos] = useState<AdminPromoCampaign[] | null>(null);
	const [winners, setWinners] = useState<AdminPromoEntryWinner[]>([]);
	const [entries, setEntries] = useState<AdminPromoEntry[]>([]);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const [busy, setBusy] = useState(false);

	const [drawer, setDrawer] = useState<DrawerMode>(null);
	const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
	const [draft, setDraft] = useState<AdminPromoCampaignInput>(emptyDraft);
	const [fulfillFilter, setFulfillFilter] = useState<FulfillFilter>("all");
	const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});

	const load = useCallback(async () => {
		try {
			const res = await adminPromos.list();
			setPromos(res.promos);
			setWinners(res.winners);
			setEntries(res.entries ?? []);
			setError("");
		} catch (e) {
			setError(String((e as Error).message));
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load, refreshKey]);

	const inputCls = `rounded-lg border px-2.5 py-1.5 text-xs outline-none focus:border-(--accent) ${dark ? "bg-[#ffffff0b] border-[#ffffff1f] text-(--text-primary)" : "bg-white border-[#0000001e] text-black"}`;
	const titleAttr = useHolyAttr({ placeholder: "e.g. Holiday 1,000 Robux Sprint" });
	const subAttr = useHolyAttr({ placeholder: "Short tagline shown on the Home page banner" });
	const badgeAttr = useHolyAttr({ placeholder: "e.g. Midnight OG" });
	const customTitleAttr = useHolyAttr({ placeholder: "e.g. 1,000 Robux Gift Code" });
	const customInstrAttr = useHolyAttr({ placeholder: "e.g. Ask winner for Discord tag or Roblox username" });

	const stats = useMemo(() => {
		const list = promos ?? [];
		return {
			running: list.filter(p => p.status === "running").length,
			scheduled: list.filter(p => p.status === "scheduled").length,
			totalWinners: winners.length,
			pendingDelivery: winners.filter(w => !w.fulfilled).length,
		};
	}, [promos, winners]);

	const openCreate = (preset?: AdminPromoCampaignInput) => {
		setDraft(preset ? { ...preset, mode: preset.mode ?? "instant", triggers: preset.triggers.map(t => ({ ...t })) } : emptyDraft());
		setStep(1);
		setDrawer({ kind: "edit", id: null });
		setError("");
		setNotice("");
	};

	const openEdit = (p: AdminPromoCampaign) => {
		setDraft(campaignToDraft(p));
		setStep(1);
		setDrawer({ kind: "edit", id: p.id });
		setError("");
		setNotice("");
	};

	const openWinners = (promoId: string, filter: FulfillFilter = "all", tab: "winners" | "entries" = "winners") => {
		setFulfillFilter(filter);
		setDrawer({ kind: "winners", id: promoId, tab });
		setError("");
		setNotice("");
	};

	const jumpToPendingDelivery = () => {
		const target = promos?.find(p => p.pendingFulfillment > 0);
		if (target) openWinners(target.id, "pending");
	};

	const savePromo = async (statusOverride?: PromoStatus) => {
		if (!draft.title.trim()) return setError("Give this promo a title first.");
		if (!draft.triggers.length) return setError("Add at least one trigger condition.");
		if (draft.rewardType === "badge" && !draft.badgeTitle?.trim()) return setError("Enter a badge title.");
		if (draft.rewardType === "custom" && !draft.customTitle?.trim()) return setError("Enter a custom prize name.");
		setBusy(true);
		setError("");
		try {
			const mode: PromoMode = draft.mode === "raffle" ? "raffle" : "instant";
			const payload: AdminPromoCampaignInput = {
				...draft,
				mode,
				unlimitedSlots: mode === "raffle" ? false : draft.unlimitedSlots,
				title: draft.title.trim(),
				subtitle: draft.subtitle.trim(),
				status: statusOverride ?? draft.status,
				slots: Math.max(1, Number(draft.slots) || 1),
				rewardDays: Math.max(1, Number(draft.rewardDays) || 1),
			};
			if (drawer?.kind === "edit" && drawer.id) {
				await adminPromos.update(drawer.id, payload);
			} else {
				const res = await adminPromos.create(payload);
				setDrawer({ kind: "edit", id: res.promo.id });
			}
			await load();
			await onMutate?.();
		} catch (e) {
			setError(String((e as Error).message));
		} finally {
			setBusy(false);
		}
	};

	const runAction = async (work: Promise<unknown>, successMessage?: string) => {
		setBusy(true);
		setError("");
		setNotice("");
		try {
			await work;
			await load();
			await onMutate?.();
			if (successMessage) setNotice(successMessage);
		} catch (e) {
			setError(String((e as Error).message));
		} finally {
			setBusy(false);
		}
	};

	const drawRaffleWinners = async (promo: AdminPromoCampaign, count?: number) => {
		const eligible = entries.filter(e => e.promoId === promo.id && !e.won).length;
		const remaining = Math.max(0, promo.slots - promo.winnerCount);
		const target = Math.min(count ?? remaining, remaining, eligible);
		if (target <= 0) return;
		const willClose = promo.winnerCount + target >= promo.slots;
		if (!confirm(`Draw ${target} random ${target === 1 ? "winner" : "winners"} from ${eligible} eligible ${eligible === 1 ? "entrant" : "entrants"} for "${promo.title}"?${willClose ? " This will close the giveaway." : ""}`)) return;
		setBusy(true);
		setError("");
		setNotice("");
		try {
			const res = await adminPromos.drawWinners(promo.id, { count: target });
			await load();
			await onMutate?.();
			setDrawer({ kind: "winners", id: promo.id, tab: "winners" });
			setNotice(`Drew ${res.drawn} random ${res.drawn === 1 ? "winner" : "winners"}!`);
		} catch (e) {
			setError(String((e as Error).message));
		} finally {
			setBusy(false);
		}
	};

	const addTrigger = (type: PromoTrigger["type"]) => {
		const next: PromoTrigger = type === "streak" ? { type: "streak", days: 5 } : type === "time" ? { type: "time", minutes: 60 } : type === "action" ? { type: "action", action: "songs_played", target: 25 } : { type: "drop", claimMode: "checkin" };
		setDraft(d => ({ ...d, triggers: [...d.triggers, next].slice(0, 8) }));
	};

	const updateTrigger = (idx: number, next: PromoTrigger) => {
		setDraft(d => ({ ...d, triggers: d.triggers.map((t, i) => (i === idx ? next : t)) }));
	};

	const removeTrigger = (idx: number) => {
		setDraft(d => ({ ...d, triggers: d.triggers.filter((_, i) => i !== idx) }));
	};

	if (!promos) {
		return <Panel dark={dark}>{error ? <span className="text-sm text-red-400">{error}</span> : <HolyText className="text-sm text-(--text-tertiary)" text="Loading promos…" />}</Panel>;
	}

	const drawerPromo = drawer?.id ? (promos.find(p => p.id === drawer.id) ?? null) : null;
	const drawerTab = drawer?.kind === "winners" ? (drawer.tab ?? "winners") : "winners";
	const drawerEntries = drawer?.kind === "winners" ? entries.filter(e => e.promoId === drawer.id) : [];
	const drawerEligibleCount = drawerEntries.filter(e => !e.won).length;
	const drawerWinners =
		drawer?.kind === "winners"
			? winners.filter(w => {
					if (w.promoId !== drawer.id) return false;
					if (fulfillFilter === "pending") return !w.fulfilled;
					if (fulfillFilter === "fulfilled") return w.fulfilled;
					return true;
				})
			: [];

	return (
		<div className="flex flex-col gap-4">
			{/* Top KPI Strip */}
			<div className="grid grid-cols-2 @tab-lg/tab:grid-cols-4 gap-3">
				<Panel dark={dark} className="flex flex-col gap-0.5">
					<HolyText className="text-xs font-semibold text-(--text-tertiary)" text="Running promos" />
					<span className="text-2xl font-black tabular-nums">{stats.running}</span>
				</Panel>
				<Panel dark={dark} className="flex flex-col gap-0.5">
					<HolyText className="text-xs font-semibold text-(--text-tertiary)" text="Scheduled drops" />
					<span className="text-2xl font-black tabular-nums">{stats.scheduled}</span>
				</Panel>
				<Panel dark={dark} className="flex flex-col gap-0.5">
					<HolyText className="text-xs font-semibold text-(--text-tertiary)" text="Total winners" />
					<span className="text-2xl font-black tabular-nums">{stats.totalWinners}</span>
				</Panel>
				<button
					type="button"
					onClick={jumpToPendingDelivery}
					disabled={stats.pendingDelivery === 0}
					className={`rounded-xl border p-4 text-left flex flex-col gap-0.5 duration-150 ${
						stats.pendingDelivery > 0
							? dark
								? "bg-amber-500/10 border-amber-500/35 hover:bg-amber-500/16 cursor-pointer"
								: "bg-amber-500/8 border-amber-600/30 hover:bg-amber-500/14 cursor-pointer"
							: dark
								? "bg-[#ffffff09] border-[#ffffff1c] cursor-default"
								: "bg-[#00000005] border-[#0000001a] cursor-default"
					}`}
				>
					<HolyText className={`text-xs font-semibold ${stats.pendingDelivery > 0 ? (dark ? "text-amber-300" : "text-amber-700") : "text-(--text-tertiary)"}`} text="Pending prize delivery" />
					<span className="text-2xl font-black tabular-nums">{stats.pendingDelivery}</span>
				</button>
			</div>

			{error && <div className={`px-3.5 py-2.5 rounded-xl border text-xs font-semibold ${dark ? "bg-red-500/12 border-red-500/30 text-red-300" : "bg-red-500/10 border-red-600/25 text-red-700"}`}>{error}</div>}
			{notice && <div className={`px-3.5 py-2.5 rounded-xl border text-xs font-semibold ${dark ? "bg-emerald-500/12 border-emerald-500/30 text-emerald-300" : "bg-emerald-500/10 border-emerald-600/25 text-emerald-700"}`}>{notice}</div>}

			{/* Command Table + Slide-Over Drawer */}
			<div className={`grid grid-cols-1 gap-4 items-start ${drawer ? "@tab-xl/tab:grid-cols-[1.15fr_0.85fr]" : ""}`}>
				{/* Campaign Command Table */}
				<Panel dark={dark} flush>
					<div className={`flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b ${dark ? "border-[#ffffff14]" : "border-[#00000014]"}`}>
						<div className="flex items-center gap-2 flex-wrap">
							<HolyText as="h2" className="text-xs font-extrabold uppercase tracking-wider text-(--text-tertiary)" text="All promos" />
							<div className="hidden @tab-sm/tab:flex items-center gap-1">
								{PROMO_PRESETS.map(pre => (
									<button
										key={pre.id}
										type="button"
										onClick={() => openCreate(pre.data)}
										className={`px-2 py-1 rounded-md text-[11px] font-semibold cursor-pointer duration-150 ${dark ? "bg-[#ffffff0c] text-(--text-secondary) hover:bg-[#ffffff18] hover:text-white" : "bg-[#00000007] text-(--text-secondary) hover:bg-[#00000012] hover:text-black"}`}
									>
										+ <HolyText text={pre.label} />
									</button>
								))}
							</div>
						</div>
						<Btn dark={dark} kind="primary" onClick={() => openCreate()}>
							<PlusIcon className="size-3.5" />
							<HolyText text="Create promo" />
						</Btn>
					</div>

					<div className={`divide-y ${dark ? "divide-[#ffffff12]" : "divide-[#00000012]"}`}>
						{promos.length === 0 ? (
							<div className="p-6 text-center flex flex-col items-center gap-2">
								<SparklesIcon className="size-8 opacity-30" />
								<HolyText className="text-sm font-semibold" text="No promos yet" />
								<HolyText className="text-xs text-(--text-tertiary)" text="Create a streak challenge, listening sprint, timed badge drop, or custom prize giveaway." />
							</div>
						) : (
							promos.map(p => {
								const selected = drawer?.id === p.id;
								const isRaffle = p.mode === "raffle";
								const pct = p.unlimitedSlots ? 100 : Math.min(100, Math.round((p.winnerCount / Math.max(1, p.slots)) * 100));
								const ruleText = describeRuleList(p.triggers, p.matchLogic, p.mode);
								const rewardText = describeReward(p);
								return (
									<div key={p.id} className={`flex flex-wrap items-center justify-between gap-3 px-4 py-3.5 duration-150 ${selected ? (dark ? "bg-[#ffffff0d]" : "bg-[#00000008]") : dark ? "hover:bg-[#ffffff06]" : "hover:bg-[#00000004]"}`}>
										<div className="min-w-[210px] flex-1">
											<div className="flex items-center gap-2 flex-wrap">
												<span className="size-2.5 rounded-full shrink-0" style={{ background: p.accent }} />
												<span className="font-extrabold text-sm">{p.title}</span>
												{isRaffle && (
													<span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold uppercase ${dark ? "bg-purple-500/20 text-purple-300" : "bg-purple-500/12 text-purple-700"}`}>
														<TicketIcon className="size-3" />
														<HolyText text="Giveaway" />
													</span>
												)}
												<span className={`px-2 py-0.5 rounded-md text-[10px] font-bold uppercase ${statusPillCls(p.status, dark)}`}>
													<HolyText text={statusLabel(p.status)} />
												</span>
												{p.pendingFulfillment > 0 && (
													<button type="button" onClick={() => openWinners(p.id, "pending", "winners")} className={`px-1.5 py-0.5 rounded-md text-[10px] font-bold cursor-pointer ${dark ? "bg-amber-500/20 text-amber-300" : "bg-amber-500/15 text-amber-700"}`}>
														<HolyRich>
															<HolyDynamic>{p.pendingFulfillment}</HolyDynamic> to deliver
														</HolyRich>
													</button>
												)}
											</div>
											<div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-(--text-secondary)">
												<span>{ruleText}</span>
												<span className="text-(--text-tertiary)">→</span>
												<span className="inline-flex items-center gap-1 font-bold" style={{ color: p.accent }}>
													{rewardIcon(p.rewardType)}
													<span>{rewardText}</span>
												</span>
											</div>
											{(p.startsAt || p.endsAt) && (
												<div className="mt-1 text-[11px] text-(--text-tertiary)">
													{p.startsAt ? `Starts ${new Date(p.startsAt).toLocaleString()}` : "Immediate"}
													{p.endsAt ? ` · Ends ${new Date(p.endsAt).toLocaleString()}` : ""}
												</div>
											)}
										</div>

										<div className="w-32 shrink-0">
											<div className="flex justify-between text-[11px] text-(--text-tertiary) tabular-nums mb-1">
												<HolyText text={isRaffle ? "Drawn" : "Slots"} />
												<span>{isRaffle ? `${p.winnerCount}/${p.slots} · ${p.entryCount} in` : p.unlimitedSlots ? `${p.winnerCount} won` : `${p.winnerCount}/${p.slots}`}</span>
											</div>
											<div className={`h-1.5 rounded-full overflow-hidden ${dark ? "bg-[#ffffff14]" : "bg-[#00000012]"}`}>
												<div className="h-full rounded-full duration-300" style={{ width: `${pct}%`, background: p.accent }} />
											</div>
										</div>

										<div className="flex items-center gap-1.5 shrink-0 flex-wrap">
											{isRaffle && (
												<Btn dark={dark} onClick={() => openWinners(p.id, "all", "entries")}>
													<UsersIcon className="size-3.5 opacity-80" />
													<HolyRich>
														Entries (<HolyDynamic>{p.entryCount}</HolyDynamic>)
													</HolyRich>
												</Btn>
											)}
											<Btn dark={dark} onClick={() => openWinners(p.id, "all", "winners")}>
												<TrophyIcon className="size-3.5 opacity-80" />
												<HolyRich>
													Winners (<HolyDynamic>{p.winnerCount}</HolyDynamic>)
												</HolyRich>
											</Btn>
											<Btn dark={dark} onClick={() => openEdit(p)}>
												<PencilIcon className="size-3.5 opacity-80" />
												<HolyText text="Edit" />
											</Btn>
											{p.status === "running" ? (
												<Btn dark={dark} kind="danger" disabled={busy} onClick={() => void runAction(adminPromos.setStatus(p.id, "ended"))}>
													<StopIcon className="size-3.5" />
													<HolyText text="Stop" />
												</Btn>
											) : (
												<Btn dark={dark} kind="good" disabled={busy} onClick={() => void runAction(adminPromos.setStatus(p.id, "running"))}>
													<PlayIcon className="size-3.5" />
													<HolyText text="Start" />
												</Btn>
											)}
											<Btn
												dark={dark}
												kind="danger"
												title="Delete promo"
												disabled={busy}
												onClick={() => {
													if (!confirm(`Delete "${p.title}" and its winner history?`)) return;
													if (drawer?.id === p.id) setDrawer(null);
													void runAction(adminPromos.remove(p.id));
												}}
											>
												<TrashIcon className="size-3.5" />
											</Btn>
										</div>
									</div>
								);
							})
						)}
					</div>
				</Panel>

				{/* Slide-Over 4-Step Wizard Drawer */}
				{drawer?.kind === "edit" && (
					<Panel dark={dark} className="flex flex-col gap-4 border-(--accent)/35 shadow-xl">
						<div className={`flex items-center justify-between gap-2 pb-3 border-b ${dark ? "border-[#ffffff14]" : "border-[#00000014]"}`}>
							<div className="min-w-0">
								<div className="text-sm font-extrabold truncate">
									<HolyText text={drawer.id ? "Edit promo" : "Create promo"} />
									{draft.title.trim() ? <span className="text-(--text-tertiary) font-semibold"> · {draft.title}</span> : null}
								</div>
								<HolyRich className="text-xs text-(--text-tertiary)">
									Step <HolyDynamic>{step}</HolyDynamic> of 4
								</HolyRich>
							</div>
							<Btn dark={dark} onClick={() => setDrawer(null)}>
								<XMarkIcon className="size-3.5" />
								<HolyText text="Close" />
							</Btn>
						</div>

						{/* 4-Step Segmented Tabs */}
						<SlidingPillGroup value={step} className={`grid grid-cols-4 gap-1 p-1 rounded-xl border text-xs ${dark ? "bg-[#ffffff07] border-[#ffffff16]" : "bg-[#00000007] border-[#00000014]"}`} thumbClassName={dark ? "rounded-lg bg-white" : "rounded-lg bg-black"}>
							{(
								[
									[1, "1. Basics"],
									[2, "2. Rules"],
									[3, "3. Reward"],
									[4, "4. Preview"],
								] as const
							).map(([num, label]) => (
								<button key={num} type="button" data-pill-value={num} onClick={() => setStep(num)} className={`relative z-10 py-1.5 rounded-lg font-bold cursor-pointer duration-150 ${step === num ? (dark ? "text-black" : "text-white") : "text-(--text-secondary) hover:text-(--text-primary)"}`}>
									<HolyText text={label} />
								</button>
							))}
						</SlidingPillGroup>

						{/* Step 1: Basics & Schedule */}
						{step === 1 && (
							<div className="flex flex-col gap-3">
								<div className="flex flex-col gap-1.5">
									<HolyText className="text-xs font-semibold text-(--text-secondary)" text="Promo mode" />
									<div className="grid grid-cols-1 @tab-sm/tab:grid-cols-2 gap-2">
										{(
											[
												["instant", "Instant Win", "First users to qualify win right away"],
												["raffle", "Giveaway / Raffle", "Users enter; you draw random winner(s)"],
											] as const
										).map(([m, label, desc]) => {
											const activeMode = (draft.mode ?? "instant") === m;
											return (
												<button
													key={m}
													type="button"
													onClick={() =>
														setDraft(d => ({
															...d,
															mode: m,
															unlimitedSlots: m === "raffle" ? false : d.unlimitedSlots,
															triggers: m === "raffle" && !drawer.id && d.triggers.length === 1 && d.triggers[0].type === "action" && d.triggers[0].action === "songs_played" && d.triggers[0].target === 25 ? [{ type: "drop", claimMode: "checkin" }] : d.triggers,
															slots: m === "raffle" && !drawer.id && d.slots === 20 ? 1 : d.slots,
														}))
													}
													className={`text-left p-2.5 rounded-xl border cursor-pointer duration-150 ${activeMode ? "bg-(--accent)/15 border-(--accent)" : dark ? "bg-[#ffffff07] border-[#ffffff16] hover:bg-[#ffffff10]" : "bg-[#00000004] border-[#00000014] hover:bg-[#0000000a]"}`}
												>
													<div className="flex items-center gap-1.5 text-xs font-extrabold">
														{m === "raffle" ? <TicketIcon className="size-3.5 shrink-0" /> : <TrophyIcon className="size-3.5 shrink-0" />}
														<HolyText text={label} />
													</div>
													<HolyText className="text-[11px] text-(--text-tertiary) mt-0.5 block" text={desc} />
												</button>
											);
										})}
									</div>
								</div>

								<label className="flex flex-col gap-1 text-xs">
									<HolyText className="font-semibold text-(--text-secondary)" text="Promo title" />
									<input ref={titleAttr.ref} {...titleAttr.placeholder} type="text" value={draft.title} onChange={e => setDraft(d => ({ ...d, title: e.target.value }))} className={`${inputCls} font-semibold`} />
								</label>
								<label className="flex flex-col gap-1 text-xs">
									<HolyText className="font-semibold text-(--text-secondary)" text="Banner subtitle" />
									<input ref={subAttr.ref} {...subAttr.placeholder} type="text" value={draft.subtitle} onChange={e => setDraft(d => ({ ...d, subtitle: e.target.value }))} className={inputCls} />
								</label>

								<div className="flex items-center justify-between gap-2 text-xs">
									<HolyText className="font-semibold text-(--text-secondary)" text="Accent color" />
									<div className="flex items-center gap-1.5">
										{PROMO_ACCENTS.map(c => (
											<button
												key={c}
												type="button"
												onClick={() => setDraft(d => ({ ...d, accent: c }))}
												className="size-5 rounded-full cursor-pointer duration-150"
												style={{
													background: c,
													boxShadow: draft.accent === c ? `0 0 0 2px ${dark ? "#141218" : "#fff"}, 0 0 0 4px ${c}` : undefined,
												}}
											/>
										))}
									</div>
								</div>

								<div className="grid grid-cols-1 @tab-sm/tab:grid-cols-2 gap-2.5">
									<label className="flex flex-col gap-1 text-xs">
										<HolyText className="font-semibold text-(--text-secondary)" text="Starts at (optional)" />
										<input type="datetime-local" value={toLocalDatetime(draft.startsAt)} onChange={e => setDraft(d => ({ ...d, startsAt: fromLocalDatetime(e.target.value) }))} className={inputCls} />
									</label>
									<label className="flex flex-col gap-1 text-xs">
										<HolyText className="font-semibold text-(--text-secondary)" text="Ends at (optional)" />
										<input type="datetime-local" value={toLocalDatetime(draft.endsAt)} onChange={e => setDraft(d => ({ ...d, endsAt: fromLocalDatetime(e.target.value) }))} className={inputCls} />
									</label>
								</div>

								<div className="flex flex-wrap items-center justify-between gap-3 pt-1 text-xs">
									<div className="flex items-center gap-2">
										<HolyText className="font-semibold text-(--text-secondary)" text={draft.mode === "raffle" ? "Winners to draw" : "Winner slots"} />
										<input
											type="number"
											min={1}
											max={100000}
											disabled={draft.mode !== "raffle" && draft.unlimitedSlots}
											value={draft.slots}
											onChange={e => setDraft(d => ({ ...d, slots: Math.max(1, Number(e.target.value) || 1) }))}
											className={`${inputCls} w-20 font-bold tabular-nums disabled:opacity-40`}
										/>
										{draft.mode !== "raffle" && (
											<label className="inline-flex items-center gap-1.5 cursor-pointer text-(--text-secondary)">
												<input type="checkbox" checked={draft.unlimitedSlots} onChange={e => setDraft(d => ({ ...d, unlimitedSlots: e.target.checked }))} />
												<HolyText text="Unlimited" />
											</label>
										)}
									</div>
									<label className="inline-flex items-center gap-1.5 cursor-pointer text-(--text-secondary)">
										<input type="checkbox" checked={draft.showOnHome} onChange={e => setDraft(d => ({ ...d, showOnHome: e.target.checked }))} />
										<HolyText text="Show banner on Home" />
									</label>
								</div>
							</div>
						)}

						{/* Step 2: Rules & Triggers */}
						{step === 2 && (
							<div className="flex flex-col gap-3">
								{draft.mode === "raffle" && <HolyText className="text-[11px] text-(--text-tertiary)" text="Anyone who meets these rules can enter the drawing. Keep Timed Drop (check-in) for 1-click entry, or add streak/activity goals." />}
								<div className="flex items-center justify-between gap-2 text-xs">
									<HolyText className="font-semibold text-(--text-secondary)" text={draft.mode === "raffle" ? "Entry requirements" : "Trigger conditions"} />
									<div className="flex items-center gap-1">
										<HolyText className="text-(--text-tertiary) mr-1" text="Match:" />
										{(["all", "any"] as const).map(logic => (
											<button
												key={logic}
												type="button"
												onClick={() => setDraft(d => ({ ...d, matchLogic: logic }))}
												className={`px-2 py-0.5 rounded-md font-bold cursor-pointer ${draft.matchLogic === logic ? (dark ? "bg-white text-black" : "bg-black text-white") : dark ? "bg-[#ffffff10] text-(--text-secondary)" : "bg-[#0000000a] text-(--text-secondary)"}`}
											>
												<HolyText text={logic === "all" ? "ALL (AND)" : "ANY (OR)"} />
											</button>
										))}
									</div>
								</div>

								<div className="flex flex-col gap-2">
									{draft.triggers.map((t, idx) => (
										<div key={`${t.type}-${idx}`} className={`rounded-xl border p-3 flex flex-col gap-2 ${dark ? "bg-[#ffffff07] border-[#ffffff16]" : "bg-[#00000004] border-[#00000014]"}`}>
											<div className="flex items-center justify-between gap-2">
												<span className="inline-flex items-center gap-1.5 text-xs font-bold">
													{triggerIcon(t.type)}
													<HolyText text={t.type === "streak" ? "Streak milestone" : t.type === "time" ? "Active time" : t.type === "action" ? "User action" : "Timed drop"} />
												</span>
												<button type="button" onClick={() => removeTrigger(idx)} className="text-[11px] font-semibold text-red-400 hover:underline cursor-pointer">
													<HolyText text="Remove" />
												</button>
											</div>

											{t.type === "streak" && (
												<label className="flex items-center gap-2 text-xs">
													<HolyText className="text-(--text-secondary)" text="Target days" />
													<input type="number" min={1} max={365} value={t.days} onChange={e => updateTrigger(idx, { type: "streak", days: Math.max(1, Number(e.target.value) || 1) })} className={`${inputCls} w-20 font-bold tabular-nums`} />
													<HolyText className="text-(--text-tertiary)" text="school days in a row" />
												</label>
											)}

											{t.type === "time" && (
												<label className="flex items-center gap-2 text-xs">
													<HolyText className="text-(--text-secondary)" text="Active duration" />
													<input type="number" min={1} max={100000} value={t.minutes} onChange={e => updateTrigger(idx, { type: "time", minutes: Math.max(1, Number(e.target.value) || 1) })} className={`${inputCls} w-24 font-bold tabular-nums`} />
													<HolyText className="text-(--text-tertiary)" text="minutes while app is visible" />
												</label>
											)}

											{t.type === "action" && (
												<div className="flex flex-wrap items-center gap-2 text-xs">
													<select value={t.action} onChange={e => updateTrigger(idx, { type: "action", action: e.target.value as PromoActionKind, target: t.target })} className={`${inputCls} font-semibold`}>
														{(Object.entries(PROMO_ACTION_LABELS) as [PromoActionKind, string][]).map(([k, label]) => (
															<option key={k} value={k}>
																{label}
															</option>
														))}
													</select>
													<span className="text-(--text-tertiary)">≥</span>
													<input type="number" min={1} max={100000} value={t.target} onChange={e => updateTrigger(idx, { type: "action", action: t.action, target: Math.max(1, Number(e.target.value) || 1) })} className={`${inputCls} w-20 font-bold tabular-nums`} />
												</div>
											)}

											{t.type === "drop" && (
												<div className="flex flex-wrap items-center gap-2 text-xs">
													<HolyText className="text-(--text-secondary)" text="Qualification:" />
													<select value={t.claimMode} onChange={e => updateTrigger(idx, { type: "drop", claimMode: e.target.value as PromoDropMode })} className={`${inputCls} font-semibold`}>
														<option value="checkin">{draft.mode === "raffle" ? 'Click "Enter giveaway" while open' : 'Click "Claim" while window is open'}</option>
														<option value="signup">New accounts signed up during window</option>
													</select>
												</div>
											)}
										</div>
									))}
								</div>

								<div className="flex flex-wrap gap-1.5 pt-1">
									<Btn dark={dark} onClick={() => addTrigger("streak")}>
										<FireIcon className="size-3.5 text-[#ff8a3d]" />
										<HolyText text="+ Streak" />
									</Btn>
									<Btn dark={dark} onClick={() => addTrigger("time")}>
										<ClockIcon className="size-3.5 text-sky-400" />
										<HolyText text="+ Active Time" />
									</Btn>
									<Btn dark={dark} onClick={() => addTrigger("action")}>
										<BoltIcon className="size-3.5 text-amber-400" />
										<HolyText text="+ User Action" />
									</Btn>
									<Btn dark={dark} onClick={() => addTrigger("drop")}>
										<CalendarDaysIcon className="size-3.5 text-emerald-400" />
										<HolyText text="+ Timed Drop" />
									</Btn>
								</div>
							</div>
						)}

						{/* Step 3: Reward & Fulfillment */}
						{step === 3 && (
							<div className="flex flex-col gap-3">
								<div className="grid grid-cols-1 @tab-sm/tab:grid-cols-3 gap-2">
									{(
										[
											["premium", "Premium Days", "Auto-grants time-limited Premium"],
											["badge", "Profile Badge", "Auto-unlocks custom badge"],
											["custom", "Custom Prize", "Robux, Nitro, gift cards (manual)"],
										] as const
									).map(([type, label, desc]) => {
										const on = draft.rewardType === type;
										return (
											<button
												key={type}
												type="button"
												onClick={() => setDraft(d => ({ ...d, rewardType: type }))}
												className={`text-left p-2.5 rounded-xl border cursor-pointer duration-150 ${on ? "bg-(--accent)/15 border-(--accent)" : dark ? "bg-[#ffffff07] border-[#ffffff16] hover:bg-[#ffffff10]" : "bg-[#00000004] border-[#00000014] hover:bg-[#0000000a]"}`}
											>
												<div className="flex items-center gap-1.5 text-xs font-extrabold">
													{rewardIcon(type)}
													<HolyText text={label} />
												</div>
												<HolyText className="text-[11px] text-(--text-tertiary) mt-0.5 block" text={desc} />
											</button>
										);
									})}
								</div>

								{draft.rewardType === "premium" && (
									<label className="flex items-center gap-2 text-xs pt-1">
										<HolyText className="font-semibold text-(--text-secondary)" text="Premium duration" />
										<input type="number" min={1} max={3650} value={draft.rewardDays} onChange={e => setDraft(d => ({ ...d, rewardDays: Math.max(1, Number(e.target.value) || 1) }))} className={`${inputCls} w-20 font-bold tabular-nums`} />
										<HolyText className="text-(--text-tertiary)" text="days (extends existing expiry)" />
									</label>
								)}

								{draft.rewardType === "badge" && (
									<div className="grid grid-cols-1 @tab-sm/tab:grid-cols-2 gap-2.5 pt-1">
										<label className="flex flex-col gap-1 text-xs">
											<HolyText className="font-semibold text-(--text-secondary)" text="Badge title" />
											<input ref={badgeAttr.ref} {...badgeAttr.placeholder} type="text" value={draft.badgeTitle ?? ""} onChange={e => setDraft(d => ({ ...d, badgeTitle: e.target.value }))} className={`${inputCls} font-semibold`} />
										</label>
										<div className="flex flex-col gap-1 text-xs">
											<HolyText className="font-semibold text-(--text-secondary)" text="Badge preview" />
											<div className="flex items-center gap-2">
												<input type="color" value={draft.badgeColor || draft.accent} onChange={e => setDraft(d => ({ ...d, badgeColor: e.target.value }))} className="h-8 w-10 rounded bg-transparent border-0 cursor-pointer" />
												<span
													className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-bold border"
													style={{
														color: draft.badgeColor || draft.accent,
														borderColor: `${draft.badgeColor || draft.accent}66`,
														background: `${draft.badgeColor || draft.accent}22`,
													}}
												>
													<TagIcon className="size-3" />
													{draft.badgeTitle?.trim() || "Badge"}
												</span>
											</div>
										</div>
									</div>
								)}

								{draft.rewardType === "custom" && (
									<div className="flex flex-col gap-2.5 pt-1">
										<label className="flex flex-col gap-1 text-xs">
											<HolyText className="font-semibold text-(--text-secondary)" text="Custom prize label" />
											<input ref={customTitleAttr.ref} {...customTitleAttr.placeholder} type="text" value={draft.customTitle ?? ""} onChange={e => setDraft(d => ({ ...d, customTitle: e.target.value }))} className={`${inputCls} font-semibold`} />
										</label>
										<label className="flex flex-col gap-1 text-xs">
											<HolyText className="font-semibold text-(--text-secondary)" text="Claim prompt / delivery instructions" />
											<input ref={customInstrAttr.ref} {...customInstrAttr.placeholder} type="text" value={draft.customInstructions ?? ""} onChange={e => setDraft(d => ({ ...d, customInstructions: e.target.value }))} className={inputCls} />
										</label>
									</div>
								)}
							</div>
						)}

						{/* Step 4: Live User Preview */}
						{step === 4 && (
							<div className="flex flex-col gap-3">
								<div>
									<HolyText className="text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary) mb-1.5 block" text="Home Page Notice Preview" />
									<div
										className="rounded-xl p-3.5 border flex items-start justify-between gap-3"
										style={{
											background: `linear-gradient(135deg, ${draft.accent}22, ${dark ? "#ffffff08" : "#00000005"})`,
											borderColor: `${draft.accent}55`,
										}}
									>
										<div className="min-w-0">
											<div className="flex items-center gap-1.5 flex-wrap">
												<span style={{ color: draft.accent }}>{draft.mode === "raffle" ? <TicketIcon className="size-3.5 shrink-0" /> : rewardIcon(draft.rewardType)}</span>
												<span className="font-extrabold text-sm">{draft.title.trim() || "Untitled Promo"}</span>
												<span className="px-1.5 py-0.5 rounded text-[10px] font-bold" style={{ background: `${draft.accent}28`, color: draft.accent }}>
													{draft.mode === "raffle" ? `Giveaway · ${draft.slots} ${draft.slots === 1 ? "winner" : "winners"}` : draft.unlimitedSlots ? "Unlimited spots" : `${draft.slots} spots`}
												</span>
											</div>
											<p className="text-xs text-(--text-secondary) mt-1">{draft.subtitle.trim() || `${describeRuleList(draft.triggers, draft.matchLogic, draft.mode ?? "instant")} to win ${describeReward(draft)}.`}</p>
											<div className="flex flex-wrap items-center gap-1.5 mt-2 text-[11px]">
												<span className={`px-2 py-0.5 rounded-md font-semibold ${dark ? "bg-[#ffffff10]" : "bg-[#0000000a]"}`}>{describeRuleList(draft.triggers, draft.matchLogic, draft.mode ?? "instant")}</span>
												<span className="text-(--text-tertiary)">→</span>
												<span className="px-2 py-0.5 rounded-md font-bold" style={{ background: `${draft.accent}24`, color: draft.accent }}>
													{describeReward(draft)}
												</span>
											</div>
										</div>
										<span className="px-2.5 py-1.5 rounded-lg text-xs font-extrabold shrink-0" style={{ background: draft.accent, color: "#120f17" }}>
											<HolyText text={draft.mode === "raffle" ? (draft.triggers.some(t => t.type === "drop" && t.claimMode === "checkin") ? "Enter giveaway" : "How to enter") : draft.triggers.some(t => t.type === "drop") ? "Claim" : "Progress"} />
										</span>
									</div>
								</div>

								<div>
									<HolyText className="text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary) mb-1.5 block" text="Account Progress Card Preview" />
									<div className={`rounded-xl p-3.5 border flex flex-col gap-2 ${dark ? "bg-[#ffffff07] border-[#ffffff16]" : "bg-[#00000004] border-[#00000014]"}`}>
										<div className="flex items-center justify-between text-xs">
											<span className="font-bold">{draft.title.trim() || "Untitled Promo"}</span>
											<span className="font-bold tabular-nums" style={{ color: draft.accent }}>
												{draft.mode === "raffle" ? `${draft.slots} ${draft.slots === 1 ? "winner" : "winners"}` : "65%"}
											</span>
										</div>
										{draft.mode !== "raffle" && (
											<div className={`h-2 rounded-full overflow-hidden ${dark ? "bg-[#ffffff14]" : "bg-[#00000012]"}`}>
												<div className="h-full rounded-full" style={{ width: "65%", background: draft.accent }} />
											</div>
										)}
										<div className="flex items-center justify-between text-[11px] text-(--text-secondary)">
											<span>{describeRuleList(draft.triggers, draft.matchLogic, draft.mode ?? "instant")}</span>
											<span className="font-semibold text-(--text-primary)">{describeReward(draft)}</span>
										</div>
									</div>
								</div>
							</div>
						)}

						{/* Drawer Footer */}
						<div className={`flex flex-wrap items-center justify-between gap-2 pt-3 border-t ${dark ? "border-[#ffffff14]" : "border-[#00000014]"}`}>
							<Btn dark={dark} disabled={step === 1} onClick={() => setStep(s => (s > 1 ? ((s - 1) as 1 | 2 | 3 | 4) : 1))}>
								<HolyText text="Back" />
							</Btn>
							<div className="flex items-center gap-2">
								{step < 4 ? (
									<Btn dark={dark} kind="primary" onClick={() => setStep(s => (s < 4 ? ((s + 1) as 1 | 2 | 3 | 4) : 4))}>
										<HolyText text="Next" />
									</Btn>
								) : (
									<>
										<Btn dark={dark} disabled={busy} onClick={() => void savePromo(drawer.id ? draft.status : "draft")}>
											<HolyText text={drawer.id ? "Save changes" : "Save draft"} />
										</Btn>
										<Btn dark={dark} kind="good" disabled={busy} onClick={() => void savePromo("running")}>
											<PlayIcon className="size-3.5" />
											<HolyText text="Save & Launch" />
										</Btn>
									</>
								)}
							</div>
						</div>
					</Panel>
				)}

				{/* Slide-Over Winners, Entries & Prize Fulfillment Drawer */}
				{drawer?.kind === "winners" && drawerPromo && (
					<Panel dark={dark} flush className="border-(--accent)/35 shadow-xl">
						<div className={`flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b ${dark ? "border-[#ffffff14]" : "border-[#00000014]"}`}>
							<div className="min-w-0">
								<div className="text-sm font-extrabold truncate">
									<HolyText text={drawerPromo.mode === "raffle" ? "Giveaway" : "Winners"} /> · {drawerPromo.title}
								</div>
								<div className="text-xs text-(--text-tertiary)">{describeReward(drawerPromo)}</div>
							</div>
							<Btn dark={dark} onClick={() => setDrawer(null)}>
								<XMarkIcon className="size-3.5" />
								<HolyText text="Close" />
							</Btn>
						</div>

						{drawerPromo.mode === "raffle" && (
							<div className={`flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 border-b text-xs ${dark ? "border-[#ffffff14] bg-purple-500/8" : "border-[#00000012] bg-purple-500/6"}`}>
								<div className="flex flex-col">
									<HolyRich className="font-bold">
										<HolyDynamic>{drawerEntries.length}</HolyDynamic> total entries · <HolyDynamic>{drawerEligibleCount}</HolyDynamic> eligible
									</HolyRich>
									<HolyRich className="text-[11px] text-(--text-tertiary)">
										<HolyDynamic>{drawerPromo.winnerCount}</HolyDynamic> of <HolyDynamic>{drawerPromo.slots}</HolyDynamic> winners drawn
									</HolyRich>
								</div>
								<div className="flex items-center gap-1.5">
									{drawerPromo.winnerCount < drawerPromo.slots ? (
										<>
											{drawerPromo.slots - drawerPromo.winnerCount > 1 && drawerEligibleCount > 0 && (
												<Btn dark={dark} kind="secondary" disabled={busy || drawerEligibleCount === 0} onClick={() => void drawRaffleWinners(drawerPromo, 1)}>
													<TicketIcon className="size-3.5" />
													<HolyText text="Draw 1" />
												</Btn>
											)}
											<Btn dark={dark} kind="primary" disabled={busy || drawerEligibleCount === 0} onClick={() => void drawRaffleWinners(drawerPromo)}>
												<TicketIcon className="size-3.5" />
												<HolyRich>
													Draw <HolyDynamic>{Math.min(drawerPromo.slots - drawerPromo.winnerCount, Math.max(1, drawerEligibleCount))}</HolyDynamic> random
												</HolyRich>
											</Btn>
										</>
									) : (
										<span className={`px-2 py-1 rounded-md text-[11px] font-bold ${dark ? "bg-emerald-500/15 text-emerald-300" : "bg-emerald-500/12 text-emerald-700"}`}>
											<HolyText text="All winners drawn" />
										</span>
									)}
								</div>
							</div>
						)}

						{drawerPromo.mode === "raffle" && (
							<div className={`flex items-center gap-1 px-4 py-2 border-b text-xs ${dark ? "border-[#ffffff12] bg-[#ffffff06]" : "border-[#00000010] bg-[#00000004]"}`}>
								{(
									[
										["winners", `Winners (${drawerPromo.winnerCount})`],
										["entries", `Entries (${drawerEntries.length})`],
									] as const
								).map(([t, label]) => (
									<button
										key={t}
										type="button"
										onClick={() => setDrawer({ kind: "winners", id: drawerPromo.id, tab: t })}
										className={`px-2.5 py-1 rounded-md font-bold cursor-pointer duration-150 ${drawerTab === t ? (dark ? "bg-white text-black" : "bg-black text-white") : "text-(--text-secondary) hover:text-(--text-primary)"}`}
									>
										{label}
									</button>
								))}
							</div>
						)}

						{drawerTab === "winners" && (
							<div className={`flex items-center gap-1 px-4 py-2 border-b text-xs ${dark ? "border-[#ffffff12] bg-[#ffffff05]" : "border-[#00000010] bg-[#00000003]"}`}>
								{(
									[
										["all", "All"],
										["pending", "Needs delivery"],
										["fulfilled", "Fulfilled"],
									] as const
								).map(([f, label]) => (
									<button key={f} type="button" onClick={() => setFulfillFilter(f)} className={`px-2.5 py-1 rounded-md font-bold cursor-pointer duration-150 ${fulfillFilter === f ? (dark ? "bg-white text-black" : "bg-black text-white") : "text-(--text-secondary) hover:text-(--text-primary)"}`}>
										<HolyText text={label} />
									</button>
								))}
							</div>
						)}

						<div className={`divide-y max-h-[540px] overflow-auto ${dark ? "divide-[#ffffff12]" : "divide-[#00000012]"}`}>
							{drawerTab === "entries" ? (
								drawerEntries.length === 0 ? (
									<div className="p-6 text-center">
										<HolyText className="text-xs text-(--text-tertiary)" text="No entries yet." />
									</div>
								) : (
									drawerEntries.map(e => (
										<div key={`${e.promoId}:${e.userId}`} className="px-4 py-3 flex flex-wrap items-center justify-between gap-2">
											<div className="min-w-0">
												<div className="flex items-center gap-1.5 flex-wrap">
													<span className="font-bold text-xs">{e.name}</span>
													{e.username && <span className="text-xs text-(--text-tertiary)">@{e.username}</span>}
													{e.won && (
														<span className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${dark ? "bg-emerald-500/15 text-emerald-300" : "bg-emerald-500/12 text-emerald-700"}`}>
															<HolyText text="Winner" />
														</span>
													)}
												</div>
												<div className="text-[11px] text-(--text-tertiary)">
													{e.email} · Entered {ago(e.enteredAt)}
													{e.progressSummary ? ` · ${e.progressSummary}` : ""}
												</div>
											</div>
											{!e.won && (
												<Btn
													dark={dark}
													kind="danger"
													disabled={busy}
													onClick={() => {
														if (!confirm(`Remove ${e.name}'s entry from "${drawerPromo.title}"?`)) return;
														void runAction(adminPromos.removeEntry(e.promoId, e.userId), "Entry removed.");
													}}
												>
													<HolyText text="Remove" />
												</Btn>
											)}
										</div>
									))
								)
							) : drawerWinners.length === 0 ? (
								<div className="p-6 text-center">
									<HolyText className="text-xs text-(--text-tertiary)" text={drawerPromo.mode === "raffle" ? "No winners drawn yet. Click Draw random above when ready." : "No winners match this filter yet."} />
								</div>
							) : (
								drawerWinners.map(w => {
									const noteKey = `${w.promoId}:${w.userId}`;
									const noteVal = noteDrafts[noteKey] ?? w.fulfillmentNote ?? "";
									return (
										<div key={noteKey} className="px-4 py-3 flex flex-col gap-2">
											<div className="flex flex-wrap items-start justify-between gap-2">
												<div className="flex items-start gap-2.5 min-w-0">
													<span className="w-6 text-center font-extrabold text-xs text-(--text-tertiary) tabular-nums pt-0.5">#{w.rank}</span>
													<div className="min-w-0">
														<div className="flex items-center gap-1.5 flex-wrap">
															<span className="font-bold text-xs">{w.name}</span>
															{w.username && <span className="text-xs text-(--text-tertiary)">@{w.username}</span>}
															<span className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${w.fulfilled ? (dark ? "bg-emerald-500/15 text-emerald-300" : "bg-emerald-500/12 text-emerald-700") : dark ? "bg-amber-500/20 text-amber-300" : "bg-amber-500/15 text-amber-700"}`}>
																<HolyText text={w.fulfilled ? "Fulfilled" : "Needs delivery"} />
															</span>
														</div>
														<div className="text-[11px] text-(--text-tertiary)">
															{w.email} · Won {ago(w.wonAt)}
															{w.progressSummary ? ` · ${w.progressSummary}` : ""}
														</div>
														{w.claimContact && (
															<div className="text-xs text-(--text-secondary) mt-1">
																<HolyText className="font-semibold text-(--text-tertiary)" text="Claim info: " />
																<span className="font-semibold">{w.claimContact}</span>
															</div>
														)}
													</div>
												</div>
												<div className="flex items-center gap-1.5 shrink-0">
													<Btn dark={dark} kind={w.fulfilled ? "secondary" : "good"} disabled={busy} onClick={() => void runAction(adminPromos.setWinnerFulfilled(w.promoId, w.userId, !w.fulfilled, noteVal.trim() || undefined))}>
														<CheckIcon className="size-3.5" />
														<HolyText text={w.fulfilled ? "Undo" : "Mark fulfilled"} />
													</Btn>
													<Btn
														dark={dark}
														kind="danger"
														disabled={busy}
														onClick={() => {
															if (!confirm(`Revoke ${w.name}'s slot from "${drawerPromo.title}"?`)) return;
															void runAction(adminPromos.revokeWinner(w.promoId, w.userId));
														}}
													>
														<HolyText text="Revoke" />
													</Btn>
												</div>
											</div>

											{drawerPromo.rewardType === "custom" && (
												<div className="pl-8 flex items-center gap-1.5">
													<FulfillmentNoteInput value={noteVal} onChange={v => setNoteDrafts(m => ({ ...m, [noteKey]: v }))} className={`${inputCls} flex-1 py-1 text-[11px]`} />
												</div>
											)}
										</div>
									);
								})
							)}
						</div>
					</Panel>
				)}
			</div>
		</div>
	);
};

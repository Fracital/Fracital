import {
	ArrowPathIcon,
	BellAlertIcon,
	CheckIcon,
	ClockIcon,
	DocumentDuplicateIcon,
	MegaphoneIcon,
	PencilIcon,
	PlayIcon,
	PlusIcon,
	StopIcon,
	TrashIcon,
	XMarkIcon,
} from "@heroicons/react/24/solid";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { AnnouncementBannerBar, AnnouncementToastCard, AnnouncementTopRibbon } from "../components/AnnouncementHost";
import { HolyDynamic, HolyRich } from "../components/common/HolyRich";
import { HolyText } from "../components/common/HolyText";
import {
	type AdminAnnouncement,
	type AdminAnnouncementInput,
	adminAnnouncements,
	ANNOUNCEMENT_ACCENTS,
	ANNOUNCEMENT_AUDIENCES,
	ANNOUNCEMENT_AUTO_HIDE_PRESETS,
	ANNOUNCEMENT_PLACEMENT_META,
	ANNOUNCEMENT_PLACEMENTS,
	ANNOUNCEMENT_PRESETS,
	ANNOUNCEMENT_TARGET_VIEW_META,
	ANNOUNCEMENT_TARGET_VIEWS,
	ANNOUNCEMENT_TONE_META,
	ANNOUNCEMENT_TONES,
	type AnnouncementAudience,
	type AnnouncementStatus,
	type AnnouncementTargetView,
	type AnnouncementTone,
	defaultPlacementForKind,
	isSafeAnnouncementActionUrl,
} from "../libs/announcements";
import { useHolyAttr } from "../libs/holy-attr";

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
	if (s < 60) return "just now";
	if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m ago`;
	if (s < 86400) return `${Math.round(s / 3600)}h ago`;
	return `${Math.round(s / 86400)}d ago`;
};

const audienceLabel = (a: AnnouncementAudience) => (a === "signed_in" ? "Signed-in users" : a === "signed_out" ? "Guests only" : "Everyone");

const targetViewsLabel = (views: readonly AnnouncementTargetView[]) =>
	views.length === 0 ? "Everywhere" : views.map(v => ANNOUNCEMENT_TARGET_VIEW_META[v]?.label || v).join(", ");

const emptyDraft = (): AdminAnnouncementInput => ({
	title: "",
	message: "",
	kind: "toast",
	tone: "accent",
	accent: "#fb74fe",
	actionLabel: null,
	actionUrl: null,
	dismissible: true,
	autoHideSeconds: 0,
	audience: "all",
	placement: "bottom_right",
	targetViews: [],
	expiresAt: null,
});

const itemToDraft = (a: AdminAnnouncement): AdminAnnouncementInput => ({
	title: a.title,
	message: a.message,
	kind: a.kind,
	tone: a.tone,
	accent: a.accent,
	actionLabel: a.actionLabel,
	actionUrl: a.actionUrl,
	dismissible: a.dismissible,
	autoHideSeconds: a.autoHideSeconds,
	audience: a.audience,
	placement: a.placement,
	targetViews: [...a.targetViews],
	status: a.status,
	expiresAt: a.expiresAt,
});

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
						? "bg-emerald-500/15 border-emerald-500/35 text-emerald-300 hover:bg-emerald-500/25"
						: "bg-emerald-500/12 border-emerald-600/30 text-emerald-700 hover:bg-emerald-500/20"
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

const statusBadgeCls = (status: AnnouncementStatus, dark: boolean) => {
	if (status === "live") return dark ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/30" : "bg-emerald-500/12 text-emerald-700 border-emerald-600/25";
	if (status === "draft") return dark ? "bg-sky-500/15 text-sky-300 border-sky-500/30" : "bg-sky-500/12 text-sky-700 border-sky-600/25";
	return dark ? "bg-[#ffffff10] text-(--text-tertiary) border-[#ffffff1a]" : "bg-[#0000000a] text-(--text-tertiary) border-[#00000018]";
};

const statusLabel = (status: AnnouncementStatus) => (status === "live" ? "Live" : status === "draft" ? "Draft" : "Taken down");

const HolyInput = ({
	dark,
	value,
	onChange,
	placeholderText,
	maxLength,
	type = "text",
}: {
	dark: boolean;
	value: string;
	onChange: (v: string) => void;
	placeholderText?: string;
	maxLength?: number;
	type?: string;
}) => {
	const { ref, placeholder } = useHolyAttr(placeholderText ? { placeholder: placeholderText } : {});
	return (
		<input
			ref={ref}
			{...placeholder}
			type={type}
			value={value}
			maxLength={maxLength}
			onChange={e => onChange(e.target.value)}
			className={`w-full rounded-lg border px-3 py-2 text-xs outline-none focus:border-(--accent) ${
				dark ? "bg-[#00000033] border-[#ffffff1f] text-(--text-primary)" : "bg-white border-[#00000020] text-(--text-primary)"
			}`}
		/>
	);
};

const HolyTextarea = ({
	dark,
	value,
	onChange,
	placeholderText,
	maxLength,
	rows = 3,
}: {
	dark: boolean;
	value: string;
	onChange: (v: string) => void;
	placeholderText?: string;
	maxLength?: number;
	rows?: number;
}) => {
	const { ref, placeholder } = useHolyAttr(placeholderText ? { placeholder: placeholderText } : {});
	return (
		<textarea
			ref={ref}
			{...placeholder}
			value={value}
			maxLength={maxLength}
			rows={rows}
			onChange={e => onChange(e.target.value)}
			className={`w-full rounded-lg border px-3 py-2 text-xs outline-none focus:border-(--accent) resize-y ${
				dark ? "bg-[#00000033] border-[#ffffff1f] text-(--text-primary)" : "bg-white border-[#00000020] text-(--text-primary)"
			}`}
		/>
	);
};

export const AdminAnnouncements = ({ dark, refreshKey, onMutate }: { dark: boolean; refreshKey: number; onMutate?: () => void }) => {
	const [items, setItems] = useState<AdminAnnouncement[] | null>(null);
	const [error, setError] = useState("");
	const [busyId, setBusyId] = useState<string | null>(null);
	const [composerOpen, setComposerOpen] = useState(false);
	const [editingId, setEditingId] = useState<string | null>(null);
	const [draft, setDraft] = useState<AdminAnnouncementInput>(emptyDraft);
	const [saving, setSaving] = useState(false);
	const [historyFilter, setHistoryFilter] = useState<"all" | "draft" | "ended">("all");
	const [notice, setNotice] = useState<string | null>(null);

	const load = useCallback(async () => {
		try {
			const res = await adminAnnouncements.list();
			setItems(res.announcements);
			setError("");
		} catch (e) {
			setError(e instanceof Error ? e.message : "Could not load broadcasts");
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load, refreshKey]);

	const flash = (msg: string) => {
		setNotice(msg);
		window.setTimeout(() => setNotice(cur => (cur === msg ? null : cur)), 3200);
	};

	const liveItems = useMemo(() => (items ?? []).filter(i => i.status === "live"), [items]);
	const draftItems = useMemo(() => (items ?? []).filter(i => i.status === "draft"), [items]);
	const endedItems = useMemo(() => (items ?? []).filter(i => i.status === "ended"), [items]);
	const libraryItems = useMemo(() => {
		const nonLive = (items ?? []).filter(i => i.status !== "live");
		if (historyFilter === "draft") return nonLive.filter(i => i.status === "draft");
		if (historyFilter === "ended") return nonLive.filter(i => i.status === "ended");
		return nonLive;
	}, [items, historyFilter]);

	const openNew = (preset?: Omit<AdminAnnouncementInput, "status">) => {
		setEditingId(null);
		setDraft(preset ? { ...preset, targetViews: [...preset.targetViews] } : emptyDraft());
		setComposerOpen(true);
		setError("");
	};

	const openEdit = (item: AdminAnnouncement) => {
		setEditingId(item.id);
		setDraft(itemToDraft(item));
		setComposerOpen(true);
		setError("");
	};

	const openDuplicate = (item: AdminAnnouncement) => {
		setEditingId(null);
		setDraft({ ...itemToDraft(item), status: undefined, expiresAt: null });
		setComposerOpen(true);
		setError("");
	};

	const urlInvalid = Boolean(draft.actionUrl?.trim()) && !isSafeAnnouncementActionUrl(draft.actionUrl!.trim());
	const canSubmit = Boolean(draft.title.trim()) && !urlInvalid && !saving;

	const save = async (targetStatus: AnnouncementStatus) => {
		if (!canSubmit) return;
		setSaving(true);
		setError("");
		try {
			const payload: AdminAnnouncementInput = {
				...draft,
				title: draft.title.trim(),
				message: draft.message.trim(),
				actionLabel: draft.actionLabel?.trim() || null,
				actionUrl: draft.actionUrl?.trim() || null,
				accent: draft.tone === "accent" ? draft.accent || "#fb74fe" : null,
				status: targetStatus,
			};
			if (editingId) {
				await adminAnnouncements.update(editingId, payload);
				flash(targetStatus === "live" ? "Updated & pushed live" : "Changes saved");
			} else {
				await adminAnnouncements.create(payload);
				flash(targetStatus === "live" ? "Broadcast pushed live" : "Saved to drafts");
			}
			setComposerOpen(false);
			setEditingId(null);
			await load();
			onMutate?.();
		} catch (e) {
			setError(e instanceof Error ? e.message : "Could not save broadcast");
		} finally {
			setSaving(false);
		}
	};

	const pushLive = async (item: AdminAnnouncement) => {
		setBusyId(item.id);
		setError("");
		try {
			await adminAnnouncements.pushLive(item.id);
			flash(`Pushed "${item.title}" live`);
			await load();
			onMutate?.();
		} catch (e) {
			setError(e instanceof Error ? e.message : "Could not push broadcast live");
		} finally {
			setBusyId(null);
		}
	};

	const takeDown = async (item: AdminAnnouncement) => {
		setBusyId(item.id);
		setError("");
		try {
			await adminAnnouncements.takeDown(item.id);
			flash(`Took down "${item.title}"`);
			await load();
			onMutate?.();
		} catch (e) {
			setError(e instanceof Error ? e.message : "Could not take down broadcast");
		} finally {
			setBusyId(null);
		}
	};

	const takeDownAll = async () => {
		setBusyId("__all__");
		setError("");
		try {
			const res = await adminAnnouncements.takeDownAll();
			flash(`Took down ${res.count} live broadcast${res.count === 1 ? "" : "s"}`);
			await load();
			onMutate?.();
		} catch (e) {
			setError(e instanceof Error ? e.message : "Could not take down live broadcasts");
		} finally {
			setBusyId(null);
		}
	};

	const remove = async (item: AdminAnnouncement) => {
		setBusyId(item.id);
		setError("");
		try {
			await adminAnnouncements.remove(item.id);
			flash(`Deleted "${item.title}"`);
			await load();
			onMutate?.();
		} catch (e) {
			setError(e instanceof Error ? e.message : "Could not delete broadcast");
		} finally {
			setBusyId(null);
		}
	};

	const previewItem = {
		title: draft.title.trim() || "Announcement title",
		message: draft.message.trim() || "Your live message preview appears right here as users will see it.",
		tone: draft.tone,
		accent: draft.tone === "accent" ? draft.accent || "#fb74fe" : null,
		actionLabel: draft.actionLabel?.trim() || null,
		actionUrl: draft.actionUrl?.trim() || null,
		dismissible: draft.dismissible,
		autoHideSeconds: draft.autoHideSeconds,
	};

	return (
		<div className="flex flex-col gap-4">
			{/* KPI + Action Header */}
			<div className="grid grid-cols-1 @tab-md/tab:grid-cols-4 gap-3">
				<Panel dark={dark} className="flex items-center justify-between gap-3">
					<div className="flex flex-col gap-0.5">
						<HolyText className="text-[11px] font-semibold uppercase tracking-wider text-(--text-tertiary)" text="Live now" />
						<div className="flex items-center gap-2">
							<span className={`size-2 rounded-full ${liveItems.length > 0 ? "bg-emerald-400 animate-pulse" : "bg-(--text-tertiary)/40"}`} />
							<span className="text-2xl font-extrabold tabular-nums">{liveItems.length}</span>
						</div>
					</div>
					<BellAlertIcon className={`size-7 ${liveItems.length > 0 ? "text-emerald-400" : "text-(--text-tertiary)/35"}`} />
				</Panel>

				<Panel dark={dark} className="flex items-center justify-between gap-3">
					<div className="flex flex-col gap-0.5">
						<HolyText className="text-[11px] font-semibold uppercase tracking-wider text-(--text-tertiary)" text="Drafts" />
						<span className="text-2xl font-extrabold tabular-nums">{draftItems.length}</span>
					</div>
					<PencilIcon className="size-6 text-sky-400/70" />
				</Panel>

				<Panel dark={dark} className="flex items-center justify-between gap-3">
					<div className="flex flex-col gap-0.5">
						<HolyText className="text-[11px] font-semibold uppercase tracking-wider text-(--text-tertiary)" text="Past / Taken down" />
						<span className="text-2xl font-extrabold tabular-nums">{endedItems.length}</span>
					</div>
					<ClockIcon className="size-6 text-(--text-tertiary)/60" />
				</Panel>

				<Panel dark={dark} className="flex flex-col justify-center gap-2">
					<Btn dark={dark} kind="primary" onClick={() => openNew()} className="w-full py-2">
						<PlusIcon className="size-3.5" />
						<HolyText text="Push New Toast / Banner" />
					</Btn>
					{liveItems.length > 0 && (
						<Btn dark={dark} kind="danger" disabled={busyId === "__all__"} onClick={() => void takeDownAll()} className="w-full">
							<StopIcon className="size-3.5" />
							<HolyText text={liveItems.length > 1 ? "Take Down All Live" : "Take Down Live"} />
						</Btn>
					)}
				</Panel>
			</div>

			{error && (
				<div className="rounded-xl border border-red-500/35 bg-red-500/12 px-3.5 py-2.5 text-xs font-semibold text-red-400 flex items-center justify-between gap-2">
					<span>{error}</span>
					<button type="button" onClick={() => setError("")} className="cursor-pointer opacity-80 hover:opacity-100">
						<XMarkIcon className="size-4" />
					</button>
				</div>
			)}

			{notice && (
				<div className="rounded-xl border border-emerald-500/35 bg-emerald-500/12 px-3.5 py-2.5 text-xs font-semibold text-emerald-300 flex items-center gap-2">
					<CheckIcon className="size-4 shrink-0" />
					<span>{notice}</span>
				</div>
			)}

			{/* Quick Templates */}
			{!composerOpen && (
				<div className="flex flex-wrap items-center gap-2">
					<HolyText className="text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary) mr-1" text="Quick templates:" />
					{ANNOUNCEMENT_PRESETS.map(p => (
						<Btn key={p.name} dark={dark} onClick={() => openNew(p.draft)} title={p.description}>
							<MegaphoneIcon className="size-3 opacity-75" />
							<HolyText text={p.name} />
						</Btn>
					))}
				</div>
			)}

			{/* Composer + Live Preview */}
			{composerOpen && (
				<Panel dark={dark} className="flex flex-col gap-4">
					<div className="flex items-center justify-between gap-2">
						<div className="flex items-center gap-2">
							<MegaphoneIcon className="size-4.5 text-(--accent)" />
							<HolyText as="h2" className="text-sm font-extrabold" text={editingId ? "Edit Broadcast" : "Compose Live Toast / Announcement"} />
						</div>
						<Btn
							dark={dark}
							onClick={() => {
								setComposerOpen(false);
								setEditingId(null);
							}}
						>
							<XMarkIcon className="size-3.5" />
							<HolyText text="Cancel" />
						</Btn>
					</div>

					<div className="grid grid-cols-1 @tab-lg/tab:grid-cols-5 gap-5">
						{/* Form fields */}
						<div className="@tab-lg/tab:col-span-3 flex flex-col gap-3">
							<div className="grid grid-cols-1 @tab-sm/tab:grid-cols-2 gap-3">
								<div className="flex flex-col gap-1">
									<HolyText as="span" className="text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary)" text="Display style" />
									<div className="grid grid-cols-2 gap-1.5">
										{(
											[
												{ id: "toast", label: "Floating Toast" },
												{ id: "banner", label: "Top Banner" },
											] as const
										).map(opt => (
											<button
												key={opt.id}
												type="button"
												onClick={() =>
													setDraft(d => ({
														...d,
														kind: opt.id,
														placement: d.placement === defaultPlacementForKind(d.kind) ? defaultPlacementForKind(opt.id) : d.placement,
													}))
												}
												className={`px-3 py-2 rounded-lg border text-xs font-semibold cursor-pointer duration-150 ${
													draft.kind === opt.id
														? "bg-(--accent)/18 border-(--accent)/55 text-(--text-primary)"
														: dark
															? "bg-[#ffffff08] border-[#ffffff1a] text-(--text-secondary) hover:bg-[#ffffff12]"
															: "bg-[#00000006] border-[#00000018] text-(--text-secondary) hover:bg-[#0000000f]"
												}`}
											>
												<HolyText text={opt.label} />
											</button>
										))}
									</div>
								</div>

								<div className="flex flex-col gap-1">
									<HolyText as="span" className="text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary)" text="Audience" />
									<select
										value={draft.audience}
										onChange={e => setDraft(d => ({ ...d, audience: e.target.value as AnnouncementAudience }))}
										className={`w-full rounded-lg border px-3 py-2 text-xs font-semibold outline-none focus:border-(--accent) ${
											dark ? "bg-[#00000033] border-[#ffffff1f] text-(--text-primary)" : "bg-white border-[#00000020] text-(--text-primary)"
										}`}
									>
										{ANNOUNCEMENT_AUDIENCES.map(a => (
											<option key={a} value={a}>
												{audienceLabel(a)}
											</option>
										))}
									</select>
								</div>
							</div>

							{/* Placement picker */}
							<div className="flex flex-col gap-1.5">
								<HolyText as="span" className="text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary)" text="Position" />
								<div className="grid grid-cols-2 @tab-sm/tab:grid-cols-3 gap-1.5">
									{ANNOUNCEMENT_PLACEMENTS.map(pos => {
										const meta = ANNOUNCEMENT_PLACEMENT_META[pos];
										const active = draft.placement === pos;
										return (
											<button
												key={pos}
												type="button"
												onClick={() => setDraft(d => ({ ...d, placement: pos }))}
												className={`px-2.5 py-1.5 rounded-lg border text-xs font-semibold cursor-pointer duration-150 ${
													active
														? "bg-(--accent)/18 border-(--accent)/55 text-(--text-primary)"
														: dark
															? "bg-[#ffffff08] border-[#ffffff1a] text-(--text-secondary) hover:bg-[#ffffff12]"
															: "bg-[#00000006] border-[#00000018] text-(--text-secondary) hover:bg-[#0000000f]"
												}`}
											>
												<HolyText text={meta.label} />
											</button>
										);
									})}
								</div>
								<HolyText as="p" className="text-[11px] text-(--text-tertiary)" text={ANNOUNCEMENT_PLACEMENT_META[draft.placement].description} />
							</div>

							{/* Target views multi-select */}
							<div className="flex flex-col gap-1.5">
								<HolyText as="span" className="text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary)" text="Show in views" />
								<div className="flex flex-wrap items-center gap-1.5">
									<button
										type="button"
										onClick={() => setDraft(d => ({ ...d, targetViews: [] }))}
										className={`px-2.5 py-1 rounded-lg border text-xs font-semibold cursor-pointer duration-150 ${
											draft.targetViews.length === 0
												? "bg-(--accent)/18 border-(--accent)/55 text-(--text-primary)"
												: dark
													? "bg-[#ffffff08] border-[#ffffff1a] text-(--text-secondary) hover:bg-[#ffffff12]"
													: "bg-[#00000006] border-[#00000018] text-(--text-secondary) hover:bg-[#0000000f]"
										}`}
									>
										<HolyText text="Everywhere" />
									</button>
									{ANNOUNCEMENT_TARGET_VIEWS.map(view => {
										const active = draft.targetViews.includes(view);
										return (
											<button
												key={view}
												type="button"
												onClick={() =>
													setDraft(d => ({
														...d,
														targetViews: d.targetViews.includes(view) ? d.targetViews.filter(v => v !== view) : [...d.targetViews, view],
													}))
												}
												className={`px-2.5 py-1 rounded-lg border text-xs font-semibold cursor-pointer duration-150 ${
													active
														? "bg-(--accent)/18 border-(--accent)/55 text-(--text-primary)"
														: dark
															? "bg-[#ffffff08] border-[#ffffff1a] text-(--text-secondary) hover:bg-[#ffffff12]"
															: "bg-[#00000006] border-[#00000018] text-(--text-secondary) hover:bg-[#0000000f]"
												}`}
											>
												<HolyText text={ANNOUNCEMENT_TARGET_VIEW_META[view].label} />
											</button>
										);
									})}
								</div>
							</div>

							<div className="flex flex-col gap-1">
								<HolyText as="span" className="text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary)" text="Title" />
								<HolyInput dark={dark} value={draft.title} maxLength={120} placeholderText="e.g. New themes just landed in the Web Store" onChange={v => setDraft(d => ({ ...d, title: v }))} />
							</div>

							<div className="flex flex-col gap-1">
								<HolyText as="span" className="text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary)" text="Message (optional)" />
								<HolyTextarea dark={dark} value={draft.message} maxLength={500} rows={3} placeholderText="Short details shown under the title..." onChange={v => setDraft(d => ({ ...d, message: v }))} />
							</div>

							{/* Tone + accent color */}
							<div className="flex flex-col gap-1.5">
								<HolyText as="span" className="text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary)" text="Tone" />
								<div className="flex flex-wrap items-center gap-1.5">
									{ANNOUNCEMENT_TONES.map(tone => {
										const meta = ANNOUNCEMENT_TONE_META[tone];
										const active = draft.tone === tone;
										return (
											<button
												key={tone}
												type="button"
												onClick={() => setDraft(d => ({ ...d, tone }))}
												className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-semibold cursor-pointer duration-150 ${
													active
														? dark
															? "bg-[#ffffff18] border-[#ffffff44] text-white"
															: "bg-black/10 border-black/35 text-black"
														: dark
															? "bg-[#ffffff08] border-[#ffffff18] text-(--text-secondary) hover:bg-[#ffffff12]"
															: "bg-[#00000006] border-[#00000018] text-(--text-secondary) hover:bg-[#0000000f]"
												}`}
											>
												<span className="size-2.5 rounded-full shrink-0" style={{ background: tone === "accent" ? draft.accent || meta.color : meta.color }} />
												<HolyText text={meta.label} />
											</button>
										);
									})}
								</div>
								{draft.tone === "accent" && (
									<div className="flex items-center gap-1.5 pt-1">
										<HolyText className="text-[11px] text-(--text-tertiary) mr-1" text="Accent:" />
										{ANNOUNCEMENT_ACCENTS.map(hex => (
											<button
												key={hex}
												type="button"
												onClick={() => setDraft(d => ({ ...d, accent: hex }))}
												className={`size-5 rounded-full cursor-pointer duration-150 ${(draft.accent || "#fb74fe").toLowerCase() === hex ? "ring-2 ring-white scale-110" : "opacity-75 hover:opacity-100"}`}
												style={{ background: hex }}
											/>
										))}
									</div>
								)}
							</div>

							{/* Optional CTA Button */}
							<div className="grid grid-cols-1 @tab-sm/tab:grid-cols-2 gap-3">
								<div className="flex flex-col gap-1">
									<HolyText as="span" className="text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary)" text="Action button label (optional)" />
									<HolyInput dark={dark} value={draft.actionLabel ?? ""} maxLength={40} placeholderText="e.g. Open Store" onChange={v => setDraft(d => ({ ...d, actionLabel: v || null }))} />
								</div>
								<div className="flex flex-col gap-1">
									<HolyText as="span" className="text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary)" text="Action link (about: or https://)" />
									<HolyInput dark={dark} value={draft.actionUrl ?? ""} maxLength={300} placeholderText="e.g. about:store or https://..." onChange={v => setDraft(d => ({ ...d, actionUrl: v || null }))} />
									{urlInvalid && <HolyText className="text-[11px] text-red-400" text="Must be an about: page or https:// URL" />}
								</div>
							</div>

							{/* Behavior & Auto-expiry */}
							<div className="grid grid-cols-1 @tab-sm/tab:grid-cols-3 gap-3 items-end">
								<div className="flex flex-col gap-1">
									<HolyText as="span" className="text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary)" text="Auto-hide timer" />
									<select
										value={draft.autoHideSeconds}
										onChange={e => setDraft(d => ({ ...d, autoHideSeconds: Number(e.target.value) || 0 }))}
										className={`w-full rounded-lg border px-2.5 py-2 text-xs font-semibold outline-none focus:border-(--accent) ${
											dark ? "bg-[#00000033] border-[#ffffff1f] text-(--text-primary)" : "bg-white border-[#00000020] text-(--text-primary)"
										}`}
									>
										{ANNOUNCEMENT_AUTO_HIDE_PRESETS.map(p => (
											<option key={p.seconds} value={p.seconds}>
												{p.label}
											</option>
										))}
									</select>
								</div>

								<div className="flex flex-col gap-1">
									<HolyText as="span" className="text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary)" text="Auto takedown at (optional)" />
									<input
										type="datetime-local"
										value={toLocalDatetime(draft.expiresAt)}
										onChange={e => setDraft(d => ({ ...d, expiresAt: fromLocalDatetime(e.target.value) }))}
										className={`w-full rounded-lg border px-2.5 py-2 text-xs outline-none focus:border-(--accent) ${
											dark ? "bg-[#00000033] border-[#ffffff1f] text-(--text-primary)" : "bg-white border-[#00000020] text-(--text-primary)"
										}`}
									/>
								</div>

								<label className="flex items-center gap-2 text-xs font-semibold text-(--text-secondary) cursor-pointer py-2 select-none">
									<input
										type="checkbox"
										checked={draft.dismissible}
										onChange={e => setDraft(d => ({ ...d, dismissible: e.target.checked }))}
										className="accent-(--accent) size-3.5 cursor-pointer"
									/>
									<HolyText text="Users can dismiss" />
								</label>
							</div>
						</div>

						{/* Live Preview Column */}
						<div className="@tab-lg/tab:col-span-2 flex flex-col gap-3">
							<HolyText className="text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary)" text="Live preview" />
							<div
								className={`flex-1 min-h-[200px] rounded-xl border p-4 flex flex-col justify-center items-center gap-3 ${
									dark ? "bg-[#09090c] border-[#ffffff1a]" : "bg-[#e8e8ee] border-[#00000018]"
								}`}
							>
								{draft.placement === "top_bar" ? (
									<AnnouncementTopRibbon item={previewItem} dark={dark} preview />
								) : draft.kind === "banner" ? (
									<AnnouncementBannerBar item={previewItem} dark={dark} preview inline={draft.placement === "inline"} />
								) : (
									<AnnouncementToastCard item={previewItem} dark={dark} preview inline={draft.placement === "inline"} />
								)}
								<HolyRich className="text-[11px] text-(--text-tertiary) text-center">
									<HolyDynamic>{ANNOUNCEMENT_PLACEMENT_META[draft.placement].label}</HolyDynamic> · <HolyDynamic>{targetViewsLabel(draft.targetViews)}</HolyDynamic>
								</HolyRich>
							</div>

							<div className="flex items-center justify-end gap-2 pt-1">
								<Btn dark={dark} disabled={!canSubmit} onClick={() => void save("draft")}>
									<HolyText text={editingId ? "Save as Draft" : "Save Draft"} />
								</Btn>
								<Btn dark={dark} kind="good" disabled={!canSubmit} onClick={() => void save("live")}>
									<PlayIcon className="size-3.5" />
									<HolyText text={saving ? "Pushing…" : editingId ? "Save & Push Live" : "Push Live Now"} />
								</Btn>
							</div>
						</div>
					</div>
				</Panel>
			)}

			{/* Live Now Section */}
			<Panel dark={dark} flush className={liveItems.length > 0 ? (dark ? "border-emerald-500/35" : "border-emerald-600/30") : ""}>
				<div className={`px-4 py-3 border-b flex items-center justify-between gap-2 ${dark ? "border-[#ffffff14] bg-emerald-500/8" : "border-[#00000012] bg-emerald-500/6"}`}>
					<div className="flex items-center gap-2">
						<span className={`size-2 rounded-full ${liveItems.length > 0 ? "bg-emerald-400 animate-pulse" : "bg-(--text-tertiary)/40"}`} />
						<HolyText as="h2" className="text-xs font-extrabold uppercase tracking-wider" text="Live Right Now" />
					</div>
					<HolyRich className="text-[11px] text-(--text-tertiary)">
						Active users see updates within seconds · <HolyDynamic>{liveItems.length}</HolyDynamic> live
					</HolyRich>
				</div>

				{items === null ? (
					<div className="p-6 text-center text-xs text-(--text-tertiary)">
						<HolyText text="Loading broadcasts…" />
					</div>
				) : liveItems.length === 0 ? (
					<div className="p-6 text-center flex flex-col items-center gap-2">
						<MegaphoneIcon className="size-7 text-(--text-tertiary)/35" />
						<HolyText className="text-xs font-semibold text-(--text-secondary)" text="No live toasts or announcements right now." />
						<HolyText className="text-[11px] text-(--text-tertiary)" text="Push a custom toast or banner anytime and take it down with one click." />
					</div>
				) : (
					<div className="divide-y divide-[#ffffff12]">
						{liveItems.map(item => (
							<BroadcastRow
								key={item.id}
								item={item}
								dark={dark}
								busy={busyId === item.id}
								onEdit={() => openEdit(item)}
								onDuplicate={() => openDuplicate(item)}
								onPush={() => void pushLive(item)}
								onTakeDown={() => void takeDown(item)}
								onDelete={() => void remove(item)}
							/>
						))}
					</div>
				)}
			</Panel>

			{/* Drafts & History Section */}
			<Panel dark={dark} flush>
				<div className={`px-4 py-3 border-b flex flex-wrap items-center justify-between gap-2 ${dark ? "border-[#ffffff14]" : "border-[#00000012]"}`}>
					<HolyText as="h2" className="text-xs font-extrabold uppercase tracking-wider text-(--text-secondary)" text="Drafts & History" />
					<div className="flex items-center gap-1">
						{(
							[
								{ id: "all", label: "All", count: draftItems.length + endedItems.length },
								{ id: "draft", label: "Drafts", count: draftItems.length },
								{ id: "ended", label: "Taken down", count: endedItems.length },
							] as const
						).map(f => (
							<button
								key={f.id}
								type="button"
								onClick={() => setHistoryFilter(f.id)}
								className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold cursor-pointer duration-150 ${
									historyFilter === f.id
										? dark
											? "bg-[#ffffff18] text-white"
											: "bg-black/10 text-black"
										: "text-(--text-tertiary) hover:text-(--text-primary)"
								}`}
							>
								<HolyRich>
									{f.label} (<HolyDynamic>{f.count}</HolyDynamic>)
								</HolyRich>
							</button>
						))}
					</div>
				</div>

				{libraryItems.length === 0 ? (
					<div className="p-6 text-center text-xs text-(--text-tertiary)">
						<HolyText text="No drafts or past broadcasts yet." />
					</div>
				) : (
					<div className="divide-y divide-[#ffffff10]">
						{libraryItems.map(item => (
							<BroadcastRow
								key={item.id}
								item={item}
								dark={dark}
								busy={busyId === item.id}
								onEdit={() => openEdit(item)}
								onDuplicate={() => openDuplicate(item)}
								onPush={() => void pushLive(item)}
								onTakeDown={() => void takeDown(item)}
								onDelete={() => void remove(item)}
							/>
						))}
					</div>
				)}
			</Panel>
		</div>
	);
};

const BroadcastRow = ({
	item,
	dark,
	busy,
	onEdit,
	onDuplicate,
	onPush,
	onTakeDown,
	onDelete,
}: {
	item: AdminAnnouncement;
	dark: boolean;
	busy: boolean;
	onEdit: () => void;
	onDuplicate: () => void;
	onPush: () => void;
	onTakeDown: () => void;
	onDelete: () => void;
}) => {
	const color = item.tone === "accent" && item.accent ? item.accent : ANNOUNCEMENT_TONE_META[item.tone as AnnouncementTone]?.color || "#fb74fe";
	return (
		<div className="px-4 py-3 flex flex-col @tab-sm/tab:flex-row @tab-sm/tab:items-center justify-between gap-3">
			<div className="flex items-start gap-3 min-w-0">
				<span className="mt-1.5 size-2.5 rounded-full shrink-0" style={{ background: color }} />
				<div className="min-w-0 flex flex-col gap-1">
					<div className="flex flex-wrap items-center gap-1.5">
						<span className="text-sm font-bold text-(--text-primary) break-words">{item.title}</span>
						<span className={`px-1.5 py-0.5 rounded-md border text-[10px] font-bold uppercase tracking-wide ${statusBadgeCls(item.status, dark)}`}>
							<HolyText text={statusLabel(item.status)} />
						</span>
						<span className={`px-1.5 py-0.5 rounded-md text-[10px] font-semibold ${dark ? "bg-[#ffffff10] text-(--text-secondary)" : "bg-[#0000000a] text-(--text-secondary)"}`}>
							<HolyText text={ANNOUNCEMENT_PLACEMENT_META[item.placement]?.label || (item.kind === "banner" ? "Top Banner" : "Toast")} />
						</span>
						<span className={`px-1.5 py-0.5 rounded-md text-[10px] font-semibold ${dark ? "bg-[#ffffff0c] text-(--text-tertiary)" : "bg-[#00000008] text-(--text-tertiary)"}`}>
							<HolyText text={targetViewsLabel(item.targetViews)} />
						</span>
						<span className={`px-1.5 py-0.5 rounded-md text-[10px] font-semibold ${dark ? "bg-[#ffffff0c] text-(--text-tertiary)" : "bg-[#00000008] text-(--text-tertiary)"}`}>
							<HolyText text={audienceLabel(item.audience)} />
						</span>
						{!item.dismissible && (
							<span className="px-1.5 py-0.5 rounded-md text-[10px] font-bold bg-amber-500/15 text-amber-300">
								<HolyText text="Pinned" />
							</span>
						)}
					</div>
					{item.message && <p className="text-xs text-(--text-secondary) line-clamp-2 break-words">{item.message}</p>}
					<div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-(--text-tertiary)">
						{item.status === "live" && item.publishedAt && (
							<HolyRich>
								Pushed <HolyDynamic>{ago(item.publishedAt)}</HolyDynamic>
							</HolyRich>
						)}
						{item.status === "ended" && item.takenDownAt && (
							<HolyRich>
								Taken down <HolyDynamic>{ago(item.takenDownAt)}</HolyDynamic>
							</HolyRich>
						)}
						{item.status === "draft" && (
							<HolyRich>
								Saved <HolyDynamic>{ago(item.updatedAt)}</HolyDynamic>
							</HolyRich>
						)}
						{item.autoHideSeconds > 0 && (
							<HolyRich>
								Auto-hides after <HolyDynamic>{item.autoHideSeconds}</HolyDynamic>s
							</HolyRich>
						)}
						{item.expiresAt && (
							<HolyRich>
								Expires <HolyDynamic>{new Date(item.expiresAt).toLocaleString()}</HolyDynamic>
							</HolyRich>
						)}
						{item.actionLabel && item.actionUrl && (
							<span className="truncate max-w-[220px]">
								CTA: {item.actionLabel} → {item.actionUrl}
							</span>
						)}
					</div>
				</div>
			</div>

			<div className="flex items-center gap-1.5 shrink-0 flex-wrap">
				{item.status === "live" ? (
					<>
						<Btn dark={dark} disabled={busy} onClick={onPush} title="Re-push to show again to users who dismissed it">
							<ArrowPathIcon className="size-3.5" />
							<HolyText text="Re-push" />
						</Btn>
						<Btn dark={dark} disabled={busy} onClick={onEdit} title="Edit live broadcast">
							<PencilIcon className="size-3.5" />
							<HolyText text="Edit" />
						</Btn>
						<Btn dark={dark} kind="danger" disabled={busy} onClick={onTakeDown}>
							<StopIcon className="size-3.5" />
							<HolyText text="Take Down" />
						</Btn>
					</>
				) : (
					<>
						<Btn dark={dark} kind="good" disabled={busy} onClick={onPush}>
							<PlayIcon className="size-3.5" />
							<HolyText text={item.status === "ended" ? "Re-push Live" : "Push Live"} />
						</Btn>
						<Btn dark={dark} disabled={busy} onClick={onEdit} title="Edit broadcast">
							<PencilIcon className="size-3.5" />
						</Btn>
						<Btn dark={dark} disabled={busy} onClick={onDuplicate} title="Duplicate broadcast">
							<DocumentDuplicateIcon className="size-3.5" />
						</Btn>
						<Btn dark={dark} kind="danger" disabled={busy} onClick={onDelete} title="Delete permanently">
							<TrashIcon className="size-3.5" />
						</Btn>
					</>
				)}
			</div>
		</div>
	);
};

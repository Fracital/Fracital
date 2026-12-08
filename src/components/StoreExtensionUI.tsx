import { memo, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { createId } from "@paralleldrive/cuid2";
import {
	ArrowDownTrayIcon,
	CheckCircleIcon,
	CloudArrowUpIcon,
	CodeBracketIcon,
	DocumentDuplicateIcon,
	FlagIcon,
	GlobeAltIcon,
	HeartIcon as HeartSolidIcon,
	PaintBrushIcon,
	PuzzlePieceIcon,
	ShieldExclamationIcon,
	StarIcon,
	TrashIcon,
	UserCircleIcon,
	XMarkIcon,
} from "@heroicons/react/24/solid";
import { HeartIcon as HeartOutlineIcon } from "@heroicons/react/24/outline";
import { saveUserExtension, type UserExtensionRecord } from "../extensions/userExtensions";
import type { Me } from "../libs/auth";
import { portalTarget } from "../libs/cloak";
import { useHolyAttr } from "../libs/holy-attr";
import { deleteStoreItem, publishStoreExtension, reportStoreItem, type StoreItem } from "../libs/storeApi";
import { useTabsStore } from "../store";
import { HolyInput } from "./common/HolyAttr";
import { HolyDynamic, HolyRich } from "./common/HolyRich";
import { HolyText } from "./common/HolyText";
import { SlidingPillGroup } from "./common/SlidingPillGroup";

const openAboutTab = (url: string, title: string) => {
	useTabsStore.getState().newTab({ id: createId(), url, displayUrl: url, title, icon: null, current: true });
};

const formatSites = (matches: readonly string[] | undefined) => {
	const list = matches?.length ? matches : ["*"];
	if (list.includes("*")) return "All sites";
	if (list.length <= 2) return list.join(", ");
	return `${list.slice(0, 2).join(", ")} +${list.length - 2}`;
};

export const StoreExtensionCard = memo(
	({
		item,
		appDark,
		installed,
		installing,
		onOpenDetail,
		onInstall,
		onLike,
	}: {
		item: StoreItem;
		appDark: boolean;
		installed?: UserExtensionRecord;
		installing: boolean;
		onOpenDetail: (item: StoreItem) => void;
		onInstall: (item: StoreItem) => void;
		onLike: (item: StoreItem) => void;
	}) => {
		const p = item.payload ?? {};
		const accent = p.accentColor || "#fb74fe";
		const hasUpdate = Boolean(installed && installed.version !== item.version);
		const authorHandle = item.author.username ? `@${item.author.username}` : item.author.name;
		const { ref: likeRef, placeholder: likeAttrs } = useHolyAttr({ title: item.liked ? "Unlike" : "Like", "aria-label": item.liked ? "Unlike extension" : "Like extension" });
		const { ref: inspectRef, placeholder: inspectAttrs } = useHolyAttr({ title: "Inspect code & details", "aria-label": "Inspect code and details" });

		return (
			<div
				role="button"
				tabIndex={0}
				onClick={() => onOpenDetail(item)}
				onKeyDown={e => {
					if (e.key === "Enter" || e.key === " ") {
						e.preventDefault();
						onOpenDetail(item);
					}
				}}
				className={`group relative flex flex-col w-full rounded-xl overflow-hidden text-left cursor-pointer transition-all duration-200 hover:-translate-y-0.5 ${
					appDark ? "ring-1 ring-[#ffffff14] hover:ring-[#ffffff30] bg-[#ffffff0a]" : "ring-1 ring-[#00000018] hover:ring-[#00000038] bg-[#0000000e]"
				}`}
			>
				{/* Accent banner */}
				<div
					className="relative flex h-24 w-full items-center justify-between px-4 overflow-hidden select-none"
					style={{ background: `linear-gradient(135deg, ${accent}38 0%, ${accent}14 60%, transparent 100%)` }}
				>
					<div className="flex items-center gap-3 min-w-0">
						<span className="flex size-12 shrink-0 items-center justify-center rounded-lg text-white shadow-md" style={{ backgroundColor: accent }}>
							<PuzzlePieceIcon className="size-6" />
						</span>
						<div className="flex flex-col gap-1 min-w-0">
							<div className="flex items-center gap-1.5 flex-wrap">
								<span className={`px-1.5 py-0.5 rounded-md text-[10px] font-mono font-bold ${appDark ? "bg-black/35 text-white/90" : "bg-white/75 text-black/80"}`}>
									v{item.version}
								</span>
								{p.css && (
									<span className="flex items-center gap-0.5 px-1.5 py-0.5 rounded-md text-[10px] font-bold bg-sky-500/20 text-sky-300">
										<PaintBrushIcon className="size-2.5" />
										<HolyText text="CSS" />
									</span>
								)}
								{p.js && (
									<span className="flex items-center gap-0.5 px-1.5 py-0.5 rounded-md text-[10px] font-bold bg-amber-500/20 text-amber-300">
										<CodeBracketIcon className="size-2.5" />
										<HolyText text="JS" />
									</span>
								)}
								{!!p.blockRules?.length && (
									<span className="flex items-center gap-0.5 px-1.5 py-0.5 rounded-md text-[10px] font-bold bg-rose-500/20 text-rose-300">
										<ShieldExclamationIcon className="size-2.5" />
										<span>{p.blockRules.length}</span>
									</span>
								)}
							</div>
							<span className="flex items-center gap-1 text-[11px] font-mono text-(--text-secondary) truncate">
								<GlobeAltIcon className="size-3 shrink-0 opacity-75" />
								<span className="truncate">{formatSites(p.matches)}</span>
							</span>
						</div>
					</div>

					<div className="absolute top-2 right-2 flex items-center gap-1">
						{item.status === "pending" && (
							<span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-amber-400/90 text-black shadow-sm">
								<HolyText text="Pending Review" />
							</span>
						)}
						{item.status === "rejected" && (
							<span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-red-500 text-white shadow-sm">
								<HolyText text="Rejected" />
							</span>
						)}
						{item.featured && (
							<span className="flex items-center gap-0.5 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-400 text-black shadow-md">
								<StarIcon className="size-3" />
								<HolyText text="Featured" />
							</span>
						)}
					</div>
				</div>

				{/* Card Body */}
				<div className="flex flex-col gap-2 p-3 flex-1">
					<div className="min-w-0">
						{/* Extension name and description: user data values. */}
						<div className="text-base font-bold text-(--text-primary) truncate">{item.name}</div>
						{item.description && <p className="text-xs text-(--text-secondary) line-clamp-2 mt-0.5">{item.description}</p>}
						{item.status === "rejected" && item.moderationNote && (
							<p className="text-[11px] text-red-400 mt-1 line-clamp-1">{item.moderationNote}</p>
						)}
					</div>

					{/* Author + tags */}
					<div className="flex items-center justify-between gap-2 text-xs text-(--text-tertiary)">
						<button
							type="button"
							onClick={e => {
								e.stopPropagation();
								const handle = item.author.username || item.author.id;
								openAboutTab(`about:user?${encodeURIComponent(handle)}`, authorHandle);
							}}
							className="flex items-center gap-1.5 min-w-0 hover:text-(--text-primary) cursor-pointer duration-150"
						>
							{item.author.image ? (
								<img src={item.author.image} alt="" className="size-4 rounded-full object-cover shrink-0" />
							) : (
								<UserCircleIcon className="size-4 shrink-0 opacity-70" />
							)}
							<span className="truncate">{authorHandle}</span>
						</button>
						{item.tags.length > 0 && (
							<div className="flex items-center gap-1 shrink-0">
								{item.tags.slice(0, 2).map(tag => (
									<span
										key={tag}
										className={`px-1.5 py-0.5 rounded-md text-[10px] font-semibold ${appDark ? "bg-[#ffffff10] text-(--text-secondary)" : "bg-[#00000010] text-(--text-secondary)"}`}
									>
										#{tag}
									</span>
								))}
							</div>
						)}
					</div>

					{/* Footer */}
					<div className="flex items-center justify-between gap-2 pt-2 mt-auto border-t border-(--text-quaternary)/25">
						<div className="flex items-center gap-2.5 text-xs font-semibold text-(--text-tertiary)">
							<button
								ref={likeRef}
								{...likeAttrs}
								type="button"
								onClick={e => {
									e.stopPropagation();
									onLike(item);
								}}
								className={`flex items-center gap-1 cursor-pointer duration-150 ${item.liked ? "text-pink-400" : "hover:text-(--text-primary)"}`}
							>
								{item.liked ? <HeartSolidIcon className="size-4" /> : <HeartOutlineIcon className="size-4" />}
								<span>{item.likes}</span>
							</button>
							<span className="flex items-center gap-1">
								<ArrowDownTrayIcon className="size-3.5 opacity-80" />
								<span>{item.installs}</span>
							</span>
						</div>

						<div className="flex items-center gap-1.5">
							<button
								ref={inspectRef}
								{...inspectAttrs}
								type="button"
								onClick={e => {
									e.stopPropagation();
									onOpenDetail(item);
								}}
								className={`flex items-center justify-center size-7 rounded-lg cursor-pointer duration-150 ${
									appDark ? "bg-[#ffffff10] text-(--text-secondary) hover:bg-[#ffffff20] hover:text-(--text-primary)" : "bg-[#00000012] text-(--text-secondary) hover:bg-[#00000020] hover:text-(--text-primary)"
								}`}
							>
								<CodeBracketIcon className="size-4" />
							</button>
							<button
								type="button"
								disabled={installing || (Boolean(installed) && !hasUpdate)}
								onClick={e => {
									e.stopPropagation();
									onInstall(item);
								}}
								className={`flex items-center gap-1 px-3 py-1 rounded-lg text-xs font-bold duration-150 disabled:opacity-70 ${
									installed && !hasUpdate
										? appDark
											? "bg-[#ffffff16] text-(--text-primary) cursor-default"
											: "bg-[#00000016] text-(--text-primary) cursor-default"
										: "bg-(--accent) text-white hover:brightness-110 cursor-pointer"
								}`}
							>
								{installed && !hasUpdate && <CheckCircleIcon className="size-3.5 text-emerald-400" />}
								<HolyText text={installing ? "Installing…" : hasUpdate ? "Update" : installed ? "Installed" : "Install"} />
							</button>
						</div>
					</div>
				</div>
			</div>
		);
	},
);

StoreExtensionCard.displayName = "StoreExtensionCard";

export const StoreExtensionDetailModal = ({
	item,
	appDark,
	me,
	installed,
	installing,
	onClose,
	onInstall,
	onUninstall,
	onLike,
	onRemix,
	onDeleted,
}: {
	item: StoreItem;
	appDark: boolean;
	me: Me | null;
	installed?: UserExtensionRecord;
	installing: boolean;
	onClose: () => void;
	onInstall: (item: StoreItem) => void;
	onUninstall: (ext: UserExtensionRecord) => void;
	onLike: (item: StoreItem) => void;
	onRemix: (item: StoreItem) => void;
	onDeleted: (id: string) => void;
}) => {
	const p = item.payload ?? {};
	const accent = p.accentColor || "#fb74fe";
	const hasUpdate = Boolean(installed && installed.version !== item.version);
	const [codeTab, setCodeTab] = useState<"css" | "js" | "block">(() => (p.js ? "js" : p.css ? "css" : "block"));
	const [reporting, setReporting] = useState(false);
	const [reportReason, setReportReason] = useState("");
	const [reportSent, setReportSent] = useState(false);
	const [deleting, setDeleting] = useState(false);
	const [actionErr, setActionErr] = useState<string | null>(null);

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") onClose();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [onClose]);

	const authorHandle = item.author.username ? `@${item.author.username}` : item.author.name;
	const { ref: closeRef, placeholder: closeAttrs } = useHolyAttr({ title: "Close", "aria-label": "Close extension details" });

	const handleReport = async (e: React.FormEvent) => {
		e.preventDefault();
		if (reportReason.trim().length < 3) return;
		setActionErr(null);
		try {
			await reportStoreItem(item.id, reportReason.trim());
			setReportSent(true);
			setReporting(false);
		} catch (err) {
			setActionErr(err instanceof Error ? err.message : "Could not submit report.");
		}
	};

	const handleDelete = async () => {
		setDeleting(true);
		setActionErr(null);
		try {
			await deleteStoreItem(item.id);
			onDeleted(item.id);
			onClose();
		} catch (err) {
			setActionErr(err instanceof Error ? err.message : "Could not delete item.");
			setDeleting(false);
		}
	};

	return createPortal(
		<div
			role="dialog"
			aria-modal="true"
			onMouseDown={e => {
				if (e.target === e.currentTarget) onClose();
			}}
			className="fixed inset-0 z-[9999] flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm"
		>
			<div className="flex flex-col w-full max-w-2xl max-h-[88vh] rounded-xl bg-(--secondary) text-(--text-primary) inset-shadow-(--inset-shadow-primary) shadow-2xl overflow-hidden">
				<div className="flex items-center justify-between gap-3 px-5 py-4 border-b border-(--text-quaternary)/25 shrink-0">
					<div className="flex items-center gap-3 min-w-0">
						<span className="flex size-10 shrink-0 items-center justify-center rounded-lg text-white" style={{ backgroundColor: accent }}>
							<PuzzlePieceIcon className="size-5" />
						</span>
						<div className="min-w-0">
							<div className="flex items-center gap-2 flex-wrap">
								<h2 className="text-lg font-bold truncate">{item.name}</h2>
								<span className="text-xs font-mono text-(--text-tertiary)">v{item.version}</span>
								{item.status !== "published" && (
									<span className={`px-1.5 py-0.5 rounded-md text-[10px] font-bold uppercase ${item.status === "pending" ? "bg-amber-400/20 text-amber-300" : "bg-red-500/20 text-red-300"}`}>
										{item.status}
									</span>
								)}
							</div>
							<button
								type="button"
								onClick={() => {
									const handle = item.author.username || item.author.id;
									openAboutTab(`about:user?${encodeURIComponent(handle)}`, authorHandle);
									onClose();
								}}
								className="text-xs text-(--text-secondary) hover:text-(--accent) cursor-pointer"
							>
								<HolyRich as="span">
									by <HolyDynamic>{authorHandle}</HolyDynamic>
								</HolyRich>
							</button>
						</div>
					</div>
					<button
						ref={closeRef}
						{...closeAttrs}
						type="button"
						onClick={onClose}
						className="flex items-center justify-center size-8 rounded-lg text-(--text-secondary) hover:text-(--text-primary) hover:bg-(--text-primary)/10 cursor-pointer"
					>
						<XMarkIcon className="size-5" />
					</button>
				</div>

				<div className="flex-1 overflow-y-auto p-5 flex flex-col gap-4">
					{item.description && <p className="text-sm text-(--text-secondary)">{item.description}</p>}

					{item.moderationNote && (
						<div className="px-3.5 py-2.5 rounded-lg bg-amber-500/15 border border-amber-500/30 text-xs text-amber-200">
							<HolyText text="Moderator note: " className="font-bold" />
							{item.moderationNote}
						</div>
					)}

					{/* Target sites & timing */}
					<div className="flex flex-wrap items-center gap-2 text-xs">
						<HolyText as="span" text="Runs on:" className="font-bold text-(--text-tertiary)" />
						{(p.matches?.length ? p.matches : ["*"]).map(site => (
							<span key={site} className={`px-2 py-0.5 rounded-md font-mono font-semibold ${appDark ? "bg-[#ffffff10]" : "bg-[#00000010]"}`}>
								{site === "*" ? "All sites (*)" : site}
							</span>
						))}
						{p.js && (
							<span className="ml-auto px-2 py-0.5 rounded-md font-mono text-[11px] bg-(--accent)/15 text-(--accent)">
								{p.runAt === "document-start" ? "document-start" : "document-end"}
							</span>
						)}
					</div>

					{/* Source code inspector */}
					<div className="flex flex-col gap-2">
						<div className="flex flex-wrap items-center justify-between gap-2">
							<HolyText as="span" text="Inspect Source Code" className="text-xs font-bold uppercase tracking-wider text-(--text-tertiary)" />
							<SlidingPillGroup
								value={codeTab}
								watchKey={`${Boolean(p.css)}-${Boolean(p.js)}-${p.blockRules?.length ?? 0}`}
								className={`flex p-0.5 rounded-lg gap-0.5 ${appDark ? "bg-[#ffffff10]" : "bg-[#00000010]"}`}
								thumbClassName="rounded-md bg-(--accent)"
							>
								{p.css && (
									<button
										type="button"
										data-pill-value="css"
										onClick={() => setCodeTab("css")}
										className={`relative z-10 px-2.5 py-1 rounded-md text-xs font-bold cursor-pointer duration-150 ${codeTab === "css" ? "text-white" : "text-(--text-secondary) hover:text-(--text-primary)"}`}
									>
										<HolyText text="CSS" />
									</button>
								)}
								{p.js && (
									<button
										type="button"
										data-pill-value="js"
										onClick={() => setCodeTab("js")}
										className={`relative z-10 px-2.5 py-1 rounded-md text-xs font-bold cursor-pointer duration-150 ${codeTab === "js" ? "text-white" : "text-(--text-secondary) hover:text-(--text-primary)"}`}
									>
										<HolyText text="JavaScript" />
									</button>
								)}
								{!!p.blockRules?.length && (
									<button
										type="button"
										data-pill-value="block"
										onClick={() => setCodeTab("block")}
										className={`relative z-10 px-2.5 py-1 rounded-md text-xs font-bold cursor-pointer duration-150 ${codeTab === "block" ? "text-white" : "text-(--text-secondary) hover:text-(--text-primary)"}`}
									>
										<HolyText text="Block Rules" /> ({p.blockRules.length})
									</button>
								)}
							</SlidingPillGroup>
						</div>
						<pre className={`max-h-60 overflow-auto p-3 rounded-lg font-mono text-xs leading-relaxed whitespace-pre-wrap break-all ${appDark ? "bg-[#00000048]" : "bg-[#0000000e]"}`}>
							{codeTab === "css" && p.css
								? p.css
								: codeTab === "js" && p.js
									? p.js
									: p.blockRules?.join("\n") || p.css || p.js || ""}
						</pre>
					</div>

					{/* Stats + Tags */}
					<div className="flex flex-wrap items-center justify-between gap-2 text-xs text-(--text-tertiary)">
						<div className="flex items-center gap-4">
							<span className="flex items-center gap-1">
								<ArrowDownTrayIcon className="size-3.5" />
								<HolyRich as="span">
									<HolyDynamic className="font-bold text-(--text-primary)">{item.installs}</HolyDynamic> installs
								</HolyRich>
							</span>
							<span className="flex items-center gap-1">
								<HeartSolidIcon className="size-3.5 text-pink-400" />
								<HolyRich as="span">
									<HolyDynamic className="font-bold text-(--text-primary)">{item.likes}</HolyDynamic> likes
								</HolyRich>
							</span>
						</div>
						{item.tags.length > 0 && (
							<div className="flex flex-wrap gap-1">
								{item.tags.map(tag => (
									<span key={tag} className={`px-2 py-0.5 rounded-md font-semibold ${appDark ? "bg-[#ffffff10]" : "bg-[#00000010]"}`}>
										#{tag}
									</span>
								))}
							</div>
						)}
					</div>

					{reporting && (
						<form onSubmit={handleReport} className="flex flex-col gap-2 p-3 rounded-lg bg-red-500/10 border border-red-500/25">
							<HolyText as="span" text="Report this extension" className="text-xs font-bold text-red-300" />
							<HolyInput
								placeholder="Briefly describe the issue (e.g. broken script, suspicious behavior)"
								aria-label="Report reason"
								value={reportReason}
								maxLength={300}
								onChange={e => setReportReason(e.target.value)}
								className={`w-full px-3 py-1.5 rounded-lg text-xs outline-none ${appDark ? "bg-[#00000040]" : "bg-white/70"}`}
							/>
							<div className="flex justify-end gap-2">
								<button type="button" onClick={() => setReporting(false)} className="px-2.5 py-1 rounded-lg text-xs text-(--text-secondary) cursor-pointer">
									<HolyText text="Cancel" />
								</button>
								<button type="submit" disabled={reportReason.trim().length < 3} className="px-3 py-1 rounded-lg text-xs font-bold bg-red-500 text-white disabled:opacity-50 cursor-pointer">
									<HolyText text="Submit Report" />
								</button>
							</div>
						</form>
					)}
					{reportSent && <HolyText as="p" text="Report submitted for moderator review. Thank you." className="text-xs text-emerald-400" />}
					{actionErr && <p className="text-xs text-red-400">{actionErr}</p>}
				</div>

				<div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5 border-t border-(--text-quaternary)/25 shrink-0">
					<div className="flex items-center gap-1.5">
						<button
							type="button"
							onClick={() => onLike(item)}
							className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer duration-150 ${
								item.liked ? "bg-pink-500/20 text-pink-400" : appDark ? "bg-[#ffffff10] hover:bg-[#ffffff1e]" : "bg-[#00000010] hover:bg-[#0000001e]"
							}`}
						>
							{item.liked ? <HeartSolidIcon className="size-4" /> : <HeartOutlineIcon className="size-4" />}
							<span>{item.likes}</span>
						</button>
						<button
							type="button"
							onClick={() => {
								onClose();
								onRemix(item);
							}}
							className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer duration-150 ${
								appDark ? "bg-[#ffffff10] hover:bg-[#ffffff1e]" : "bg-[#00000010] hover:bg-[#0000001e]"
							}`}
						>
							<DocumentDuplicateIcon className="size-4" />
							<HolyText text="Remix" />
						</button>
						{me && !item.mine && !reportSent && (
							<button
								type="button"
								onClick={() => setReporting(v => !v)}
								className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-(--text-tertiary) hover:text-red-400 cursor-pointer duration-150"
							>
								<FlagIcon className="size-3.5" />
								<HolyText text="Report" />
							</button>
						)}
						{item.mine && (
							<button
								type="button"
								disabled={deleting}
								onClick={handleDelete}
								className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-red-400 hover:bg-red-500/15 cursor-pointer duration-150"
							>
								<TrashIcon className="size-3.5" />
								<HolyText text={deleting ? "Deleting…" : "Unpublish"} />
							</button>
						)}
					</div>

					<div className="flex items-center gap-2">
						{installed && (
							<button
								type="button"
								onClick={() => onUninstall(installed)}
								className="px-3 py-2 rounded-lg text-xs font-bold text-red-400 bg-red-500/15 hover:bg-red-500/25 cursor-pointer duration-150"
							>
								<HolyText text="Uninstall" />
							</button>
						)}
						<button
							type="button"
							disabled={installing || (Boolean(installed) && !hasUpdate)}
							onClick={() => onInstall(item)}
							className="px-4 py-2 rounded-lg text-xs font-bold bg-(--accent) text-white hover:brightness-110 disabled:opacity-60 cursor-pointer duration-150"
						>
							<HolyText text={installing ? "Installing…" : hasUpdate ? "Update Extension" : installed ? "Installed" : "Install Extension"} />
						</button>
					</div>
				</div>
			</div>
		</div>,
		portalTarget(),
	);
};

export const SubmitExtensionModal = ({
	localExtensions,
	appDark,
	onClose,
	onSubmitted,
	onOpenCreator,
}: {
	localExtensions: UserExtensionRecord[];
	appDark: boolean;
	onClose: () => void;
	onSubmitted: (item: StoreItem) => void;
	onOpenCreator: () => void;
}) => {
	const publishable = localExtensions.filter(e => !e.storeId);
	const [selectedId, setSelectedId] = useState<string>(publishable[0]?.id ?? "");
	const [tagsInput, setTagsInput] = useState("");
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") onClose();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [onClose]);

	const selected = publishable.find(e => e.id === selectedId) ?? null;
	const { ref: closeRef, placeholder: closeAttrs } = useHolyAttr({ title: "Close", "aria-label": "Close submit extension dialog" });

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault();
		if (!selected || submitting) return;
		setSubmitting(true);
		setError(null);
		try {
			const tags = tagsInput
				.split(/[,\s]+/)
				.map(t => t.replace(/^#/, "").trim())
				.filter(Boolean);
			const created = await publishStoreExtension({
				name: selected.name,
				description: selected.description,
				version: selected.version,
				tags,
				matches: selected.matches,
				css: selected.css,
				js: selected.js,
				blockRules: selected.blockRules,
				runAt: selected.runAt,
				accentColor: selected.accentColor,
			});
			await saveUserExtension({
				...selected,
				id: selected.id,
				storeId: created.id,
				storeSlug: created.slug,
			});
			onSubmitted(created);
			onClose();
		} catch (err) {
			setError(err instanceof Error ? err.message : "Could not submit extension.");
			setSubmitting(false);
		}
	};

	return createPortal(
		<div
			role="dialog"
			aria-modal="true"
			onMouseDown={e => {
				if (e.target === e.currentTarget) onClose();
			}}
			className="fixed inset-0 z-[9999] flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm"
		>
			<form
				onSubmit={handleSubmit}
				className="flex flex-col w-full max-w-lg max-h-[85vh] rounded-xl bg-(--secondary) text-(--text-primary) inset-shadow-(--inset-shadow-primary) shadow-2xl overflow-hidden"
			>
				<div className="flex items-center justify-between gap-3 px-5 py-4 border-b border-(--text-quaternary)/25 shrink-0">
					<div className="flex items-center gap-2.5">
						<div className="flex items-center justify-center size-9 rounded-lg bg-(--accent)/20 text-(--accent)">
							<CloudArrowUpIcon className="size-5" />
						</div>
						<div>
							<HolyText as="h2" text="Submit an Extension" className="text-base font-bold" />
							<HolyText as="p" text="Reviewed by moderators before going live in the store." className="text-xs text-(--text-secondary)" />
						</div>
					</div>
					<button
						ref={closeRef}
						{...closeAttrs}
						type="button"
						onClick={onClose}
						className="flex items-center justify-center size-8 rounded-lg text-(--text-secondary) hover:text-(--text-primary) hover:bg-(--text-primary)/10 cursor-pointer"
					>
						<XMarkIcon className="size-5" />
					</button>
				</div>

				<div className="flex-1 overflow-y-auto p-5 flex flex-col gap-4">
					{publishable.length === 0 ? (
						<div className="flex flex-col items-center gap-3 py-6 text-center">
							<PuzzlePieceIcon className="size-10 text-(--accent) opacity-80" />
							<HolyText as="p" text="Create a custom extension first, then submit it here for review." className="text-sm text-(--text-secondary) max-w-xs" />
							<button
								type="button"
								onClick={() => {
									onClose();
									onOpenCreator();
								}}
								className="px-4 py-2 rounded-lg text-xs font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer"
							>
								<HolyText text="Open Extension Creator" />
							</button>
						</div>
					) : (
						<>
							<div className="flex flex-col gap-2">
								<HolyText as="span" text="Choose a local extension" className="text-xs font-bold uppercase tracking-wider text-(--text-tertiary)" />
								<div className="flex flex-col gap-1.5 max-h-56 overflow-y-auto">
									{publishable.map(ext => {
										const active = ext.id === selectedId;
										return (
											<button
												key={ext.id}
												type="button"
												onClick={() => setSelectedId(ext.id)}
												className={`flex items-center justify-between gap-3 p-2.5 rounded-lg text-left cursor-pointer duration-150 ${
													active
														? "ring-2 ring-(--accent) bg-(--accent)/15"
														: appDark
															? "bg-[#ffffff0b] hover:bg-[#ffffff14]"
															: "bg-[#0000000b] hover:bg-[#00000014]"
												}`}
											>
												<div className="flex items-center gap-2.5 min-w-0">
													<span className="flex size-8 shrink-0 items-center justify-center rounded-lg text-white" style={{ backgroundColor: ext.accentColor }}>
														<PuzzlePieceIcon className="size-4" />
													</span>
													<div className="min-w-0">
														<div className="text-sm font-bold truncate">{ext.name}</div>
														<div className="text-xs text-(--text-tertiary) truncate">{formatSites(ext.matches)}</div>
													</div>
												</div>
												<span className="text-[11px] font-mono text-(--text-tertiary) shrink-0">v{ext.version}</span>
											</button>
										);
									})}
								</div>
							</div>

							<label className="flex flex-col gap-1.5">
								<HolyText as="span" text="Tags (optional, up to 4)" className="text-xs font-bold uppercase tracking-wider text-(--text-tertiary)" />
								<HolyInput
									placeholder="youtube, focus, privacy, dark"
									aria-label="Extension tags"
									value={tagsInput}
									onChange={e => setTagsInput(e.target.value)}
									className={`w-full px-3 py-2 rounded-lg text-sm font-semibold outline-none focus:ring-2 focus:ring-(--accent) ${appDark ? "bg-[#ffffff10]" : "bg-[#00000010]"}`}
								/>
							</label>

							{error && <div className="px-3 py-2 rounded-lg bg-red-500/15 border border-red-500/30 text-xs font-semibold text-red-300">{error}</div>}
						</>
					)}
				</div>

				{publishable.length > 0 && (
					<div className="flex items-center justify-end gap-2 px-5 py-3.5 border-t border-(--text-quaternary)/25 shrink-0">
						<button type="button" onClick={onClose} className="px-3.5 py-2 rounded-lg text-xs font-semibold text-(--text-secondary) cursor-pointer">
							<HolyText text="Cancel" />
						</button>
						<button
							type="submit"
							disabled={submitting || !selected}
							className="flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-bold bg-(--accent) text-white hover:brightness-110 disabled:opacity-50 cursor-pointer"
						>
							<CloudArrowUpIcon className="size-4" />
							<HolyText text={submitting ? "Submitting…" : "Submit for Review"} />
						</button>
					</div>
				)}
			</form>
		</div>,
		portalTarget(),
	);
};

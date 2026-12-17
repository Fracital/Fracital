import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { createId } from "@paralleldrive/cuid2";
import {
	ArrowDownTrayIcon,
	CheckCircleIcon,
	CloudArrowUpIcon,
	Cog6ToothIcon,
	DocumentDuplicateIcon,
	EyeIcon,
	FlagIcon,
	HeartIcon as HeartSolidIcon,
	MagnifyingGlassIcon,
	MoonIcon,
	PencilSquareIcon,
	PuzzlePieceIcon,
	ShoppingBagIcon,
	SparklesIcon,
	StarIcon,
	SunIcon,
	SwatchIcon,
	TrashIcon,
	UserCircleIcon,
	XMarkIcon,
} from "@heroicons/react/24/solid";
import { HeartIcon as HeartOutlineIcon } from "@heroicons/react/24/outline";
import { HolyInput } from "../components/common/HolyAttr";
import { HolyDynamic, HolyRich } from "../components/common/HolyRich";
import { HolyText } from "../components/common/HolyText";
import { SlidingPillGroup } from "../components/common/SlidingPillGroup";
import { ExtensionCreator, type ExtensionCreatorDraft } from "../components/ExtensionCreator";
import { StoreExtensionCard, StoreExtensionDetailModal, SubmitExtensionModal } from "../components/StoreExtensionUI";
import { ThemeCreator, type ThemeCreatorDraft } from "../components/ThemeCreator";
import { deleteUserExtension, initUserExtensions, installStoreExtension, useUserExtensionsStore, type UserExtensionRecord } from "../extensions/userExtensions";
import { getMe, type Me } from "../libs/auth";
import { portalTarget } from "../libs/cloak";
import { useHolyAttr } from "../libs/holy-attr";
import { deleteStoreItem, findOwnedStoreTheme, listStoreItems, nextPatchVersion, publishStoreTheme, recordStoreInstall, reportStoreItem, toggleStoreLike, updateStoreTheme, type StoreItem, type StoreKind, type StoreSort } from "../libs/storeApi";
import { buildThemeCss, DEFAULT_DARK_PALETTE, installStoreTheme, listThemes, loadTheme, previewThemeCss, saveCustomTheme, type ThemePalette, type ThemeRecord } from "../libs/theme";
import { useSettingsStore, useTabsStore } from "../store";

type FilterMode = "all" | "featured" | "dark" | "light" | "mine";

const openAboutTab = (url: string, title: string) => {
	useTabsStore.getState().newTab({ id: createId(), url, displayUrl: url, title, icon: null, current: true });
};

/** Miniature Fracital UI preview shared by store theme cards and detail modal. */
const MiniThemePreview = ({ palette, tall = false }: { palette: ThemePalette; tall?: boolean }) => {
	const isLight = palette.brightness === "light";
	const ring = isLight ? "rgba(0,0,0,0.12)" : "rgba(255,255,255,0.10)";
	const textSoft = isLight ? "rgba(0,0,0,0.52)" : "rgba(255,255,255,0.52)";
	const textFaint = isLight ? "rgba(0,0,0,0.22)" : "rgba(255,255,255,0.20)";

	return (
		<div className={`relative w-full p-2.5 flex flex-col gap-2 select-none overflow-hidden ${tall ? "h-40 rounded-lg" : "h-28"}`} style={{ backgroundColor: palette.primary }}>
			{/* Mini top bar */}
			<div className="flex items-center gap-1.5 h-6 px-2 rounded-lg shrink-0" style={{ backgroundColor: palette.secondary, boxShadow: `inset 0 0 0 1px ${ring}` }}>
				<span className="size-3 rounded-full shrink-0" style={{ background: `linear-gradient(135deg, ${palette.logoPrimary}, ${palette.logoSecondary})` }} />
				<div className="flex-1 h-3 rounded-full px-1.5 flex items-center" style={{ backgroundColor: palette.tertiary }}>
					<span className="h-1 w-12 rounded-full" style={{ backgroundColor: textSoft }} />
				</div>
				<span className="size-1.5 rounded-full" style={{ backgroundColor: textFaint }} />
				<span className="size-1.5 rounded-full" style={{ backgroundColor: textFaint }} />
			</div>

			{/* Mini workspace + right tabs strip */}
			<div className="flex-1 flex gap-2 min-h-0">
				<div className="flex-1 rounded-lg p-2 flex flex-col justify-between min-w-0" style={{ backgroundColor: palette.secondary, boxShadow: `inset 0 0 0 1px ${ring}` }}>
					<div className="flex flex-col gap-1">
						<span className="h-1.5 w-16 rounded-full" style={{ backgroundColor: palette.textPrimary, opacity: 0.85 }} />
						<span className="h-1 w-24 rounded-full" style={{ backgroundColor: textSoft }} />
					</div>
					<div className="flex items-center gap-1.5">
						<span className="h-3.5 w-11 rounded-md" style={{ backgroundColor: palette.accent }} />
						<span className="h-3.5 w-8 rounded-md" style={{ backgroundColor: palette.tertiary }} />
					</div>
				</div>

				{/* Right tabs strip */}
				<div className="w-15 rounded-lg p-1.5 flex flex-col gap-1 shrink-0" style={{ backgroundColor: palette.secondary, boxShadow: `inset 0 0 0 1px ${ring}` }}>
					<div className="h-3.5 rounded-md flex items-center gap-1 px-1" style={{ backgroundColor: `${palette.accent}a5` }}>
						<span className="size-1.5 rounded-full shrink-0 bg-white/85" />
						<span className="h-1 flex-1 rounded-full bg-white/85" />
					</div>
					<div className="h-3 rounded-md flex items-center gap-1 px-1" style={{ backgroundColor: isLight ? "rgba(0,0,0,0.12)" : "rgba(255,255,255,0.08)" }}>
						<span className="size-1.5 rounded-full shrink-0" style={{ backgroundColor: textFaint }} />
						<span className="h-1 w-5 rounded-full" style={{ backgroundColor: textFaint }} />
					</div>
					<div className="mt-auto h-1.5 w-full rounded-full overflow-hidden" style={{ backgroundColor: palette.tertiary }}>
						<div className="h-full w-2/3 rounded-full" style={{ backgroundColor: palette.accent }} />
					</div>
				</div>
			</div>
		</div>
	);
};

interface StoreThemeCardProps {
	item: StoreItem;
	appDark: boolean;
	installedTheme: ThemeRecord | undefined;
	isActive: boolean;
	isPreviewing: boolean;
	installing: boolean;
	onOpenDetail: (item: StoreItem) => void;
	onPreview: (item: StoreItem) => void;
	onInstall: (item: StoreItem) => void;
	onLike: (item: StoreItem) => void;
	onEdit?: (item: StoreItem) => void;
}

const StoreThemeCard = memo(({ item, appDark, installedTheme, isActive, isPreviewing, installing, onOpenDetail, onPreview, onInstall, onLike, onEdit }: StoreThemeCardProps) => {
	const palette = item.payload?.palette ?? DEFAULT_DARK_PALETTE;
	const isLight = palette.brightness === "light";
	const hasUpdate = Boolean(installedTheme && installedTheme.version !== item.version);
	const swatches = [palette.primary, palette.secondary, palette.tertiary, palette.accent, palette.logoSecondary];
	const authorHandle = item.author.username ? `@${item.author.username}` : item.author.name;

	const { ref: previewBtnRef, placeholder: previewBtnAttrs } = useHolyAttr({
		title: isPreviewing ? "Stop live preview" : "Preview live on app",
		"aria-label": isPreviewing ? "Stop live preview" : "Preview live on app",
	});
	const { ref: editBtnRef, placeholder: editBtnAttrs } = useHolyAttr({
		title: "Edit theme",
		"aria-label": "Edit theme",
	});
	const { ref: likeBtnRef, placeholder: likeBtnAttrs } = useHolyAttr({
		title: item.liked ? "Unlike theme" : "Like theme",
		"aria-label": item.liked ? "Unlike theme" : "Like theme",
	});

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
			className={`group relative flex flex-col rounded-xl overflow-hidden text-left cursor-pointer transition-all duration-200 hover:-translate-y-0.5 ${
				isPreviewing || isActive ? "ring-2 ring-(--accent) shadow-lg" : appDark ? "ring-1 ring-[#ffffff14] hover:ring-[#ffffff30]" : "ring-1 ring-[#00000018] hover:ring-[#00000038]"
			} ${appDark ? "bg-[#ffffff0b]" : "bg-[#0000000f]"}`}
		>
			{/* Preview Banner */}
			<div className="relative">
				<MiniThemePreview palette={palette} />

				{item.featured && (
					<span className="absolute top-2 left-2 flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-400 text-black shadow-md">
						<StarIcon className="size-3" />
						<HolyText text="Featured" />
					</span>
				)}

				{isActive ? (
					<span className="absolute top-2 right-2 flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold text-white shadow-md" style={{ backgroundColor: palette.accent }}>
						<CheckCircleIcon className="size-3.5" />
						<HolyText text="Active" />
					</span>
				) : isPreviewing ? (
					<span className="absolute top-2 right-2 flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-(--accent) text-white shadow-md">
						<EyeIcon className="size-3.5" />
						<HolyText text="Previewing" />
					</span>
				) : (
					<span
						className="absolute top-2 right-2 flex items-center justify-center size-6 rounded-full backdrop-blur-sm opacity-85"
						style={{
							backgroundColor: isLight ? "rgba(255,255,255,0.75)" : "rgba(0,0,0,0.45)",
							color: isLight ? "#111111" : "#ffffff",
						}}
					>
						{isLight ? <SunIcon className="size-3.5" /> : <MoonIcon className="size-3.5" />}
					</span>
				)}
			</div>

			{/* Body */}
			<div className="flex flex-col gap-2.5 p-3.5 flex-1">
				<div className="flex items-start justify-between gap-2">
					<div className="min-w-0 flex-1">
						<span className="block text-base font-bold text-(--text-primary) truncate">{item.name}</span>
						{item.description && <p className="text-xs text-(--text-secondary) line-clamp-1 mt-0.5">{item.description}</p>}
					</div>
					<div className="flex items-center -space-x-1 shrink-0 pt-0.5">
						{swatches.map((hex, i) => (
							<span key={`${hex}-${i}`} className="size-3.5 rounded-full ring-1 ring-black/30" style={{ backgroundColor: hex }} />
						))}
					</div>
				</div>

				{/* Author + tags */}
				<div className="flex items-center justify-between gap-2 min-w-0">
					<button
						type="button"
						onClick={e => {
							e.stopPropagation();
							const handle = item.author.username || item.author.id;
							openAboutTab(`about:user?${encodeURIComponent(handle)}`, authorHandle);
						}}
						className="flex items-center gap-1.5 text-xs font-medium text-(--text-tertiary) hover:text-(--text-primary) truncate cursor-pointer duration-150"
					>
						{item.author.image ? <img src={item.author.image} alt="" className="size-4 rounded-full object-cover shrink-0" /> : <UserCircleIcon className="size-4 shrink-0 opacity-70" />}
						<span className="truncate">{authorHandle}</span>
					</button>
					{item.tags.length > 0 && (
						<div className="flex items-center gap-1 shrink-0">
							{item.tags.slice(0, 2).map(tag => (
								<span key={tag} className={`px-1.5 py-0.5 rounded-md text-[10px] font-semibold ${appDark ? "bg-[#ffffff10] text-(--text-secondary)" : "bg-[#00000010] text-(--text-secondary)"}`}>
									#{tag}
								</span>
							))}
						</div>
					)}
				</div>

				{/* Footer actions */}
				<div className="flex items-center justify-between gap-2 pt-2 mt-auto border-t border-(--text-quaternary)/25">
					<div className="flex items-center gap-2.5 text-xs font-semibold text-(--text-tertiary)">
						<button
							ref={likeBtnRef}
							{...likeBtnAttrs}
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
						{item.mine && onEdit && (
							<button
								ref={editBtnRef}
								{...editBtnAttrs}
								type="button"
								onClick={e => {
									e.stopPropagation();
									onEdit(item);
								}}
								className={`flex items-center justify-center size-7 rounded-lg cursor-pointer duration-150 ${appDark ? "bg-[#ffffff10] text-(--text-secondary) hover:bg-[#ffffff20] hover:text-(--text-primary)" : "bg-[#00000012] text-(--text-secondary) hover:bg-[#00000020] hover:text-(--text-primary)"}`}
							>
								<PencilSquareIcon className="size-4" />
							</button>
						)}
						<button
							ref={previewBtnRef}
							{...previewBtnAttrs}
							type="button"
							onClick={e => {
								e.stopPropagation();
								onPreview(item);
							}}
							className={`flex items-center justify-center size-7 rounded-lg cursor-pointer duration-150 ${
								isPreviewing ? "bg-(--accent) text-white" : appDark ? "bg-[#ffffff10] text-(--text-secondary) hover:bg-[#ffffff20] hover:text-(--text-primary)" : "bg-[#00000012] text-(--text-secondary) hover:bg-[#00000020] hover:text-(--text-primary)"
							}`}
						>
							<EyeIcon className="size-4" />
						</button>
						<button
							type="button"
							disabled={installing}
							onClick={e => {
								e.stopPropagation();
								onInstall(item);
							}}
							className={`px-3 py-1 rounded-lg text-xs font-bold cursor-pointer duration-150 disabled:opacity-50 ${isActive && !hasUpdate ? (appDark ? "bg-[#ffffff16] text-(--text-primary)" : "bg-[#00000016] text-(--text-primary)") : "bg-(--accent) text-white hover:brightness-110"}`}
						>
							<HolyText text={installing ? "Installing…" : hasUpdate ? "Update" : isActive ? "Active" : installedTheme ? "Apply" : "Install"} />
						</button>
					</div>
				</div>
			</div>
		</div>
	);
});

StoreThemeCard.displayName = "StoreThemeCard";

const VERSION_RE = /^\d+\.\d+\.\d+$/;

/** Modal to publish a local custom theme to the Web Store, or push updates to an existing published listing. */
const PublishThemeModal = ({
	localThemes,
	appDark,
	onClose,
	onPublished,
	onUpdated,
	onOpenCreator,
}: {
	localThemes: ThemeRecord[];
	appDark: boolean;
	onClose: () => void;
	onPublished: (item: StoreItem) => void;
	onUpdated: (item: StoreItem) => void;
	onOpenCreator: () => void;
}) => {
	const customThemes = useMemo(() => localThemes.filter(t => !t.bundled), [localThemes]);
	const [myThemes, setMyThemes] = useState<StoreItem[]>([]);
	const [selectedId, setSelectedId] = useState<string>(() => customThemes[0]?.id ?? "");
	const selected = useMemo(() => customThemes.find(t => t.id === selectedId) ?? customThemes[0] ?? null, [customThemes, selectedId]);
	const [publishMode, setPublishMode] = useState<"new" | "update">("new");
	const [targetStoreId, setTargetStoreId] = useState<string>("");
	const [name, setName] = useState(selected?.name ?? "");
	const [description, setDescription] = useState(selected?.description ?? "");
	const [version, setVersion] = useState(selected?.version || "1.0.0");
	const [tagsInput, setTagsInput] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		let cancelled = false;
		void listStoreItems({ kind: "theme", mine: true, limit: 48 })
			.then(res => {
				if (cancelled || !res.available) return;
				setMyThemes(res.items.filter(i => i.mine));
			})
			.catch(() => undefined);
		return () => {
			cancelled = true;
		};
	}, []);

	const matchedStore = useMemo(() => (selected ? findOwnedStoreTheme(selected, myThemes) : undefined), [selected, myThemes]);
	const targetStore = useMemo(() => myThemes.find(t => t.id === targetStoreId) ?? matchedStore ?? myThemes[0] ?? null, [myThemes, targetStoreId, matchedStore]);

	useEffect(() => {
		if (!selected) return;
		setName(selected.name);
		setDescription(selected.description);
		if (matchedStore) {
			setPublishMode("update");
			setTargetStoreId(matchedStore.id);
			setVersion(nextPatchVersion(matchedStore.version));
			setTagsInput(matchedStore.tags.join(", "));
		} else {
			setPublishMode("new");
			setVersion(selected.version || "1.0.0");
			setTagsInput("");
		}
	}, [selected, matchedStore]);

	useEffect(() => {
		if (publishMode !== "update" || !targetStore) return;
		setVersion(nextPatchVersion(targetStore.version));
		setTagsInput(targetStore.tags.join(", "));
	}, [publishMode, targetStore]);

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") onClose();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [onClose]);

	const { ref: closeRef, placeholder: closeAttrs } = useHolyAttr({ title: "Close", "aria-label": "Close publish dialog" });
	const fieldCls = `w-full min-w-0 px-3 py-2 rounded-lg text-sm font-semibold text-(--text-primary) outline-none placeholder:text-(--text-tertiary) focus:ring-2 focus:ring-(--accent) duration-150 ${appDark ? "bg-[#ffffff10]" : "bg-[#00000010]"}`;

	const isUpdating = publishMode === "update" && Boolean(targetStore);

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault();
		if (!selected || !name.trim() || busy) return;
		const trimmedName = name.trim();
		const trimmedVersion = version.trim() || (isUpdating ? nextPatchVersion(targetStore?.version) : "1.0.0");
		if (trimmedName.length < 2) {
			setError("Theme name must be at least 2 characters.");
			return;
		}
		if (!VERSION_RE.test(trimmedVersion)) {
			setError("Version must look like 1.0.1");
			return;
		}
		setBusy(true);
		setError(null);
		try {
			const tags = tagsInput
				.split(/[,\s]+/)
				.map(s => s.replace(/^#/, "").trim())
				.filter(Boolean)
				.slice(0, 4);

			if (isUpdating && targetStore) {
				const updated = await updateStoreTheme(targetStore.id, {
					name: trimmedName,
					description: description.trim(),
					version: trimmedVersion,
					tags,
					palette: selected.palette,
					extraCss: selected.extraCss ?? "",
				});
				await saveCustomTheme({
					id: selected.id,
					name: trimmedName,
					description: description.trim(),
					author: selected.author,
					version: trimmedVersion,
					palette: selected.palette,
					extraCss: selected.extraCss,
					storeId: targetStore.id,
					storeSlug: updated?.slug ?? targetStore.slug,
				}).catch(() => undefined);
				window.dispatchEvent(new CustomEvent("themes-upd"));
				if (updated) onUpdated(updated);
				onClose();
				return;
			}

			const created = await publishStoreTheme({
				name: trimmedName,
				description: description.trim(),
				version: trimmedVersion,
				tags,
				palette: selected.palette,
				extraCss: selected.extraCss,
			});
			// Link the local custom theme to its published store record.
			await saveCustomTheme({
				id: selected.id,
				name: trimmedName,
				description: description.trim(),
				author: selected.author,
				version: trimmedVersion,
				palette: selected.palette,
				extraCss: selected.extraCss,
				storeId: created.id,
				storeSlug: created.slug,
			}).catch(() => undefined);
			window.dispatchEvent(new CustomEvent("themes-upd"));
			onPublished(created);
			onClose();
		} catch (err) {
			setError(err instanceof Error ? err.message : isUpdating ? "Could not update theme." : "Could not publish theme.");
			setBusy(false);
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
			<form onSubmit={handleSubmit} className="flex flex-col w-full max-w-lg max-h-[90vh] rounded-xl bg-(--secondary) text-(--text-primary) inset-shadow-(--inset-shadow-primary) shadow-2xl overflow-hidden">
				<div className="flex items-center justify-between px-5 py-4 border-b border-(--text-quaternary)/25">
					<div className="flex items-center gap-2.5">
						<CloudArrowUpIcon className="size-6 text-(--accent)" />
						<HolyText as="h2" text={isUpdating ? "Update Published Theme" : "Publish Theme to Store"} className="text-lg font-bold" />
					</div>
					<button ref={closeRef} {...closeAttrs} type="button" onClick={onClose} className="flex items-center justify-center size-8 rounded-lg text-(--text-secondary) hover:text-(--text-primary) hover:bg-(--text-primary)/10 cursor-pointer">
						<XMarkIcon className="size-5" />
					</button>
				</div>

				<div className="flex-1 overflow-y-auto p-5 flex flex-col gap-4">
					{customThemes.length === 0 ? (
						<div className="flex flex-col items-center gap-3 py-6 text-center">
							<SwatchIcon className="size-10 text-(--accent) opacity-80" />
							<HolyText as="p" text="You don't have any custom themes yet." className="text-base font-bold" />
							<HolyText as="p" text="Design a custom theme first, then publish it here for everyone to preview and install." className="text-xs text-(--text-secondary) max-w-sm" />
							<button
								type="button"
								onClick={() => {
									onClose();
									onOpenCreator();
								}}
								className="px-4 py-2 rounded-lg text-sm font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer duration-150"
							>
								<HolyText text="Open Theme Creator" />
							</button>
						</div>
					) : (
						<>
							<div className="flex flex-col gap-1.5">
								<HolyText as="span" text="Choose a local custom theme" className="text-xs font-bold uppercase tracking-wider text-(--text-tertiary)" />
								<div className="flex flex-wrap gap-1.5">
									{customThemes.map(t => {
										const picked = t.id === selected?.id;
										const owned = Boolean(findOwnedStoreTheme(t, myThemes));
										return (
											<button
												key={t.id}
												type="button"
												onClick={() => setSelectedId(t.id)}
												className={`flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer duration-150 ${picked ? "bg-(--accent) text-white" : appDark ? "bg-[#ffffff10] hover:bg-[#ffffff1c]" : "bg-[#00000010] hover:bg-[#0000001c]"}`}
											>
												<span className="size-3 rounded-full ring-1 ring-black/25" style={{ background: `linear-gradient(135deg, ${t.palette.primary} 50%, ${t.palette.accent} 50%)` }} />
												<span>{t.name}</span>
												{owned && (
													<span className={`px-1.5 py-0.2 rounded text-[10px] font-bold uppercase ${picked ? "bg-white/20 text-white" : "bg-(--accent)/20 text-(--accent)"}`}>
														<HolyText text="Published" />
													</span>
												)}
											</button>
										);
									})}
								</div>
							</div>

							{myThemes.length > 0 && (
								<div className="flex flex-col gap-2">
									<SlidingPillGroup value={publishMode} className={`grid grid-cols-2 gap-1 p-1 rounded-xl ${appDark ? "bg-[#ffffff0e]" : "bg-[#0000000e]"}`} thumbClassName="rounded-lg bg-(--accent)">
										<button
											type="button"
											data-pill-value="update"
											onClick={() => {
												setPublishMode("update");
												if (!targetStoreId && (matchedStore?.id || myThemes[0]?.id)) {
													setTargetStoreId(matchedStore?.id ?? myThemes[0].id);
												}
											}}
											className={`relative z-10 py-1.5 rounded-lg text-xs font-bold cursor-pointer duration-150 ${publishMode === "update" ? "text-white" : "text-(--text-secondary) hover:text-(--text-primary)"}`}
										>
											<HolyText text="Update Existing Listing" />
										</button>
										<button
											type="button"
											data-pill-value="new"
											onClick={() => {
												setPublishMode("new");
												setVersion(selected?.version || "1.0.0");
											}}
											className={`relative z-10 py-1.5 rounded-lg text-xs font-bold cursor-pointer duration-150 ${publishMode === "new" ? "text-white" : "text-(--text-secondary) hover:text-(--text-primary)"}`}
										>
											<HolyText text="Publish as New" />
										</button>
									</SlidingPillGroup>

									{isUpdating && targetStore && (
										<label className="flex flex-col gap-1.5">
											<HolyText as="span" text="Store Listing to Update" className="text-xs font-bold uppercase tracking-wider text-(--text-tertiary)" />
											<select value={targetStore.id} onChange={e => setTargetStoreId(e.target.value)} className={fieldCls}>
												{myThemes.map(item => (
													<option key={item.id} value={item.id}>
														{item.name} (v{item.version})
													</option>
												))}
											</select>
										</label>
									)}
								</div>
							)}

							{selected && <MiniThemePreview palette={selected.palette} tall />}

							<div className="grid grid-cols-1 sm:grid-cols-[1fr_110px] gap-3">
								<label className="flex flex-col gap-1.5">
									<HolyText as="span" text="Store Title" className="text-xs font-bold uppercase tracking-wider text-(--text-tertiary)" />
									<HolyInput placeholder="Theme name" aria-label="Store title" value={name} maxLength={40} required onChange={e => setName(e.target.value)} className={fieldCls} />
								</label>
								<label className="flex flex-col gap-1.5">
									<HolyText as="span" text="Version" className="text-xs font-bold uppercase tracking-wider text-(--text-tertiary)" />
									<HolyInput placeholder="1.0.1" aria-label="Theme version" value={version} maxLength={16} required onChange={e => setVersion(e.target.value)} className={`${fieldCls} font-mono`} />
								</label>
							</div>

							<label className="flex flex-col gap-1.5">
								<HolyText as="span" text="Description" className="text-xs font-bold uppercase tracking-wider text-(--text-tertiary)" />
								<HolyInput placeholder="What makes this palette special?" aria-label="Description" value={description} maxLength={160} onChange={e => setDescription(e.target.value)} className={fieldCls} />
							</label>

							<label className="flex flex-col gap-1.5">
								<HolyText as="span" text="Tags (up to 4, comma-separated)" className="text-xs font-bold uppercase tracking-wider text-(--text-tertiary)" />
								<HolyInput placeholder="neon, cozy, pastel, minimal" aria-label="Tags" value={tagsInput} maxLength={80} onChange={e => setTagsInput(e.target.value)} className={fieldCls} />
							</label>

							{error && <span className="text-xs font-semibold text-red-400">{error}</span>}
						</>
					)}
				</div>

				{customThemes.length > 0 && (
					<div className="flex items-center justify-between gap-2 px-5 py-3.5 border-t border-(--text-quaternary)/25">
						<HolyText as="span" text={isUpdating ? "Updates your live listing and bumps its version." : "Themes publish live immediately."} className="text-xs text-(--text-tertiary)" />
						<div className="flex items-center gap-2">
							<button type="button" onClick={onClose} className="px-4 py-2 rounded-lg text-sm font-semibold text-(--text-secondary) hover:text-(--text-primary) hover:bg-(--text-primary)/10 cursor-pointer">
								<HolyText text="Cancel" />
							</button>
							<button type="submit" disabled={!selected || !name.trim() || busy} className="px-4 py-2 rounded-lg text-sm font-bold bg-(--accent) text-white hover:brightness-110 disabled:opacity-40 cursor-pointer">
								<HolyText text={busy ? (isUpdating ? "Updating…" : "Publishing…") : isUpdating ? "Update Live" : "Publish Live"} />
							</button>
						</div>
					</div>
				)}
			</form>
		</div>,
		portalTarget(),
	);
};

/** Full detail modal for a store theme. */
const StoreThemeDetailModal = ({
	item,
	appDark,
	me,
	installedTheme,
	isActive,
	isPreviewing,
	installing,
	onClose,
	onPreview,
	onInstall,
	onLike,
	onRemix,
	onEdit,
	onDeleted,
}: {
	item: StoreItem;
	appDark: boolean;
	me: Me | null;
	installedTheme: ThemeRecord | undefined;
	isActive: boolean;
	isPreviewing: boolean;
	installing: boolean;
	onClose: () => void;
	onPreview: (item: StoreItem) => void;
	onInstall: (item: StoreItem) => void;
	onLike: (item: StoreItem) => void;
	onRemix: (item: StoreItem) => void;
	onEdit?: (item: StoreItem) => void;
	onDeleted: (id: string) => void;
}) => {
	const palette = item.payload?.palette ?? DEFAULT_DARK_PALETTE;
	const hasUpdate = Boolean(installedTheme && installedTheme.version !== item.version);
	const [copiedHex, setCopiedHex] = useState<string | null>(null);
	const [reporting, setReporting] = useState(false);
	const [reportReason, setReportReason] = useState("");
	const [reportSent, setReportSent] = useState(false);
	const [confirmDelete, setConfirmDelete] = useState(false);
	const [actionErr, setActionErr] = useState<string | null>(null);

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") onClose();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [onClose]);

	const { ref: closeRef, placeholder: closeAttrs } = useHolyAttr({ title: "Close", "aria-label": "Close theme details" });
	const authorHandle = item.author.username ? `@${item.author.username}` : item.author.name;

	const swatches: { label: string; hex: string }[] = [
		{ label: "Background", hex: palette.primary },
		{ label: "Panels", hex: palette.secondary },
		{ label: "Cards", hex: palette.tertiary },
		{ label: "Elevated", hex: palette.quaternary },
		{ label: "Accent", hex: palette.accent },
		{ label: "Logo 1", hex: palette.logoPrimary },
		{ label: "Logo 2", hex: palette.logoSecondary },
		{ label: "Text", hex: palette.textPrimary },
	];

	const copyHex = async (hex: string) => {
		try {
			await navigator.clipboard.writeText(hex);
			setCopiedHex(hex);
			window.setTimeout(() => setCopiedHex(prev => (prev === hex ? null : prev)), 1400);
		} catch {}
	};

	const submitReport = async () => {
		if (!reportReason.trim()) return;
		setActionErr(null);
		try {
			await reportStoreItem(item.id, reportReason.trim());
			setReportSent(true);
			setReporting(false);
			setReportReason("");
		} catch (err) {
			setActionErr(err instanceof Error ? err.message : "Could not submit report.");
		}
	};

	const handleDelete = async () => {
		setActionErr(null);
		try {
			await deleteStoreItem(item.id);
			onDeleted(item.id);
			onClose();
		} catch (err) {
			setActionErr(err instanceof Error ? err.message : "Could not remove theme.");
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
			<div className="flex flex-col w-full max-w-2xl max-h-[90vh] rounded-xl bg-(--secondary) text-(--text-primary) inset-shadow-(--inset-shadow-primary) shadow-2xl overflow-hidden">
				<div className="flex items-start justify-between gap-3 px-5 py-4 border-b border-(--text-quaternary)/25">
					<div className="min-w-0">
						<div className="flex items-center gap-2 flex-wrap">
							<h2 className="text-xl font-bold truncate">{item.name}</h2>
							<span className="text-xs font-semibold text-(--text-tertiary)">v{item.version}</span>
							{item.featured && (
								<span className="flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-400 text-black">
									<StarIcon className="size-3" />
									<HolyText text="Featured" />
								</span>
							)}
						</div>
						<button
							type="button"
							onClick={() => {
								const handle = item.author.username || item.author.id;
								openAboutTab(`about:user?${encodeURIComponent(handle)}`, authorHandle);
							}}
							className="flex items-center gap-1.5 mt-1 text-xs font-medium text-(--text-secondary) hover:text-(--text-primary) cursor-pointer"
						>
							{item.author.image ? <img src={item.author.image} alt="" className="size-4 rounded-full object-cover" /> : <UserCircleIcon className="size-4 opacity-70" />}
							<span>{authorHandle}</span>
						</button>
					</div>
					<button ref={closeRef} {...closeAttrs} type="button" onClick={onClose} className="flex items-center justify-center size-8 rounded-lg text-(--text-secondary) hover:text-(--text-primary) hover:bg-(--text-primary)/10 cursor-pointer shrink-0">
						<XMarkIcon className="size-5" />
					</button>
				</div>

				<div className="flex-1 overflow-y-auto p-5 flex flex-col gap-4">
					<MiniThemePreview palette={palette} tall />

					{item.description && <p className="text-sm text-(--text-secondary)">{item.description}</p>}

					{item.tags.length > 0 && (
						<div className="flex flex-wrap gap-1.5">
							{item.tags.map(tag => (
								<span key={tag} className={`px-2 py-0.5 rounded-lg text-xs font-semibold ${appDark ? "bg-[#ffffff10] text-(--text-secondary)" : "bg-[#00000010] text-(--text-secondary)"}`}>
									#{tag}
								</span>
							))}
						</div>
					)}

					<div className="flex flex-col gap-2">
						<HolyText as="span" text="Palette (click any swatch to copy hex)" className="text-xs font-bold uppercase tracking-wider text-(--text-tertiary)" />
						<div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
							{swatches.map(s => (
								<button key={s.label} type="button" onClick={() => void copyHex(s.hex)} className={`flex items-center gap-2 p-2 rounded-lg text-left cursor-pointer duration-150 ${appDark ? "bg-[#ffffff0b] hover:bg-[#ffffff16]" : "bg-[#0000000d] hover:bg-[#00000018]"}`}>
									<span className="size-6 rounded-lg ring-1 ring-black/25 shrink-0" style={{ backgroundColor: s.hex }} />
									<div className="min-w-0">
										<HolyText as="span" text={s.label} className="block text-[11px] font-semibold text-(--text-secondary) truncate" />
										<span className="block text-[11px] font-mono font-bold text-(--text-primary)">{copiedHex === s.hex ? "Copied!" : s.hex}</span>
									</div>
								</button>
							))}
						</div>
					</div>

					{reporting && (
						<div className="flex flex-col gap-2 p-3 rounded-lg bg-red-500/10 border border-red-500/25">
							<HolyText as="span" text="Report this theme" className="text-xs font-bold text-red-300" />
							<HolyInput
								placeholder="Briefly describe the issue…"
								aria-label="Report reason"
								value={reportReason}
								maxLength={300}
								onChange={e => setReportReason(e.target.value)}
								className={`w-full px-3 py-2 rounded-lg text-xs font-medium text-(--text-primary) outline-none ${appDark ? "bg-[#00000038]" : "bg-white/80"}`}
							/>
							<div className="flex justify-end gap-2">
								<button type="button" onClick={() => setReporting(false)} className="px-3 py-1 rounded-lg text-xs font-semibold text-(--text-secondary) cursor-pointer">
									<HolyText text="Cancel" />
								</button>
								<button type="button" onClick={() => void submitReport()} className="px-3 py-1 rounded-lg text-xs font-bold bg-red-500 text-white cursor-pointer">
									<HolyText text="Submit Report" />
								</button>
							</div>
						</div>
					)}
					{reportSent && <HolyText as="span" text="Thanks — your report was sent to moderators." className="text-xs font-semibold text-emerald-400" />}
					{actionErr && <span className="text-xs font-semibold text-red-400">{actionErr}</span>}
				</div>

				<div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5 border-t border-(--text-quaternary)/25">
					<div className="flex items-center gap-2">
						<button type="button" onClick={() => onLike(item)} className={`flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-bold cursor-pointer duration-150 ${item.liked ? "bg-pink-500/20 text-pink-400" : appDark ? "bg-[#ffffff10] hover:bg-[#ffffff1c]" : "bg-[#00000010] hover:bg-[#0000001c]"}`}>
							{item.liked ? <HeartSolidIcon className="size-4" /> : <HeartOutlineIcon className="size-4" />}
							<span>{item.likes}</span>
						</button>
						<button
							type="button"
							onClick={() => {
								onClose();
								onRemix(item);
							}}
							className={`flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold cursor-pointer duration-150 ${appDark ? "bg-[#ffffff10] hover:bg-[#ffffff1c]" : "bg-[#00000010] hover:bg-[#0000001c]"}`}
						>
							<DocumentDuplicateIcon className="size-4" />
							<HolyText text="Remix" />
						</button>
						{me && !item.mine && !reportSent && (
							<button type="button" onClick={() => setReporting(v => !v)} className="flex items-center gap-1 px-2.5 py-2 rounded-lg text-xs font-semibold text-(--text-tertiary) hover:text-red-400 hover:bg-red-500/10 cursor-pointer duration-150">
								<FlagIcon className="size-3.5" />
								<HolyText text="Report" />
							</button>
						)}
						{item.mine && onEdit && (
							<button
								type="button"
								onClick={() => {
									onClose();
									onEdit(item);
								}}
								className={`flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold cursor-pointer duration-150 ${appDark ? "bg-[#ffffff10] hover:bg-[#ffffff1c]" : "bg-[#00000010] hover:bg-[#0000001c]"}`}
							>
								<PencilSquareIcon className="size-4" />
								<HolyText text="Edit" />
							</button>
						)}
						{item.mine &&
							(confirmDelete ? (
								<button type="button" onClick={() => void handleDelete()} className="px-3 py-2 rounded-lg text-xs font-bold bg-red-500 text-white cursor-pointer">
									<HolyText text="Confirm Unpublish" />
								</button>
							) : (
								<button type="button" onClick={() => setConfirmDelete(true)} className="flex items-center gap-1 px-2.5 py-2 rounded-lg text-xs font-semibold text-red-400 hover:bg-red-500/15 cursor-pointer duration-150">
									<TrashIcon className="size-3.5" />
									<HolyText text="Unpublish" />
								</button>
							))}
					</div>

					<div className="flex items-center gap-2">
						<button
							type="button"
							onClick={() => onPreview(item)}
							className={`flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-bold cursor-pointer duration-150 ${isPreviewing ? "bg-(--accent)/20 text-(--accent)" : appDark ? "bg-[#ffffff12] hover:bg-[#ffffff20]" : "bg-[#00000012] hover:bg-[#00000020]"}`}
						>
							<EyeIcon className="size-4" />
							<HolyText text={isPreviewing ? "Stop Preview" : "Preview Live"} />
						</button>
						<button type="button" disabled={installing} onClick={() => onInstall(item)} className="px-4 py-2 rounded-lg text-xs font-bold bg-(--accent) text-white hover:brightness-110 disabled:opacity-50 cursor-pointer duration-150">
							<HolyText text={installing ? "Installing…" : hasUpdate ? "Update Theme" : isActive ? "Active" : installedTheme ? "Apply Theme" : "Install & Apply"} />
						</button>
					</div>
				</div>
			</div>
		</div>,
		portalTarget(),
	);
};

/** about:store — Community Web Store for themes and site extensions. */
const Store = ({ className = "", query: pageQuery }: { className?: string; query?: string }) => {
	const dark = useSettingsStore(s => s.settings.brightness !== "light");
	const activeThemeId = useSettingsStore(s => (typeof s.settings.theme === "string" ? s.settings.theme.toLowerCase() : "default"));
	const localExtensions = useUserExtensionsStore(s => s.extensions);

	const [creatorFilter, setCreatorFilter] = useState<string>(() => new URLSearchParams(pageQuery || "").get("by")?.trim() || "");
	const [kind, setKind] = useState<StoreKind>(() => (new URLSearchParams(pageQuery || "").get("kind") === "extension" ? "extension" : "theme"));
	useEffect(() => {
		const sp = new URLSearchParams(pageQuery || "");
		const by = sp.get("by")?.trim() || "";
		if (by) setCreatorFilter(by);
		const k = sp.get("kind");
		if (k === "extension" || k === "theme") setKind(k);
	}, [pageQuery]);

	const [query, setQuery] = useState("");
	const [debouncedQuery, setDebouncedQuery] = useState("");
	const [filter, setFilter] = useState<FilterMode>("all");
	const [sort, setSort] = useState<StoreSort>("popular");

	const [me, setMe] = useState<Me | null>(null);
	const [items, setItems] = useState<StoreItem[]>([]);
	const [total, setTotal] = useState(0);
	const [available, setAvailable] = useState(true);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);

	const [localThemes, setLocalThemes] = useState<ThemeRecord[]>([]);
	const [previewItem, setPreviewItem] = useState<StoreItem | null>(null);
	const [detailItem, setDetailItem] = useState<StoreItem | null>(null);
	const [showPublish, setShowPublish] = useState(false);
	const [showSubmitExt, setShowSubmitExt] = useState(false);
	const [creatorDraft, setCreatorDraft] = useState<ThemeCreatorDraft | null>(null);
	const [extCreatorDraft, setExtCreatorDraft] = useState<ExtensionCreatorDraft | null>(null);
	const [installingId, setInstallingId] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);

	const showNotice = useCallback((msg: string) => {
		setNotice(msg);
		window.setTimeout(() => setNotice(prev => (prev === msg ? null : prev)), 3500);
	}, []);

	useEffect(() => {
		const timer = window.setTimeout(() => setDebouncedQuery(query.trim()), 250);
		return () => window.clearTimeout(timer);
	}, [query]);

	const refreshLocalThemes = useCallback(async () => {
		if (window.appReady) await window.appReady.catch(() => undefined);
		setLocalThemes(await listThemes());
	}, []);

	useEffect(() => {
		void getMe()
			.then(setMe)
			.catch(() => setMe(null));
		void refreshLocalThemes();
		void initUserExtensions();
		const onThemesUpd = () => void refreshLocalThemes();
		window.addEventListener("themes-upd", onThemesUpd);
		return () => window.removeEventListener("themes-upd", onThemesUpd);
	}, [refreshLocalThemes]);

	const switchKind = (next: StoreKind) => {
		if (next === kind) return;
		if (next === "extension" && (filter === "dark" || filter === "light")) setFilter("all");
		if (next === "extension" && previewItem) {
			setPreviewItem(null);
			previewThemeCss(null, undefined, { animate: true });
		}
		setKind(next);
	};

	const fetchItems = useCallback(async () => {
		setLoading(true);
		setError(null);
		try {
			const res = await listStoreItems({
				kind,
				q: debouncedQuery || undefined,
				brightness: kind === "theme" && (filter === "dark" || filter === "light") ? filter : undefined,
				featured: filter === "featured" ? true : undefined,
				mine: filter === "mine" ? true : undefined,
				by: creatorFilter || undefined,
				sort,
				limit: 36,
			});
			setItems(res.items);
			setTotal(res.total);
			setAvailable(res.available);
		} catch (err) {
			setError(err instanceof Error ? err.message : "Could not load store.");
		} finally {
			setLoading(false);
		}
	}, [kind, debouncedQuery, filter, creatorFilter, sort]);

	useEffect(() => {
		void fetchItems();
	}, [fetchItems]);

	useEffect(() => {
		const onAccountUpd = () => {
			void getMe()
				.then(setMe)
				.catch(() => setMe(null));
			void fetchItems();
		};
		const onStoreThemesUpd = () => void fetchItems();
		window.addEventListener("account-upd", onAccountUpd);
		window.addEventListener("store-themes-upd", onStoreThemesUpd);
		return () => {
			window.removeEventListener("account-upd", onAccountUpd);
			window.removeEventListener("store-themes-upd", onStoreThemesUpd);
		};
	}, [fetchItems]);

	// Restore saved theme if user leaves about:store while previewing.
	useEffect(() => {
		return () => {
			previewThemeCss(null, undefined, { animate: true });
		};
	}, []);

	const installedByStoreId = useMemo(() => {
		const map = new Map<string, ThemeRecord>();
		for (const t of localThemes) {
			if (t.storeId) map.set(t.storeId, t);
		}
		return map;
	}, [localThemes]);

	const installedExtByStoreId = useMemo(() => {
		const map = new Map<string, UserExtensionRecord>();
		for (const e of localExtensions) {
			if (e.storeId) map.set(e.storeId, e);
		}
		return map;
	}, [localExtensions]);

	const handlePreview = useCallback(
		(item: StoreItem) => {
			if (previewItem?.id === item.id) {
				setPreviewItem(null);
				previewThemeCss(null, undefined, { animate: true });
				return;
			}
			const palette = item.payload?.palette;
			if (!palette) return;
			const css = buildThemeCss(palette, item.payload.extraCss);
			previewThemeCss(css, palette.brightness, { animate: true });
			setPreviewItem(item);
		},
		[previewItem],
	);

	const stopPreview = useCallback(() => {
		setPreviewItem(null);
		previewThemeCss(null);
	}, []);

	const handleInstall = useCallback(
		async (item: StoreItem) => {
			const existing = installedByStoreId.get(item.id);
			const hasUpdate = Boolean(existing && existing.version !== item.version);
			if (existing && !hasUpdate && activeThemeId === existing.id.toLowerCase()) return;
			setInstallingId(item.id);
			try {
				if (existing && !hasUpdate) {
					setPreviewItem(null);
					await loadTheme(existing.id);
					showNotice(`Switched to ${item.name}`);
					return;
				}
				const palette = item.payload?.palette;
				if (!palette) throw new Error("Theme has no palette");
				setPreviewItem(null);
				await installStoreTheme({
					storeId: item.id,
					storeSlug: item.slug,
					name: item.name,
					description: item.description,
					author: item.author.username ? `@${item.author.username}` : item.author.name,
					version: item.version,
					palette,
					extraCss: item.payload.extraCss,
				});
				if (!existing) {
					const updated = await recordStoreInstall(item.slug).catch(() => null);
					if (updated) {
						setItems(prev => prev.map(x => (x.id === item.id ? { ...x, installs: updated.installs } : x)));
						setDetailItem(prev => (prev?.id === item.id ? { ...prev, installs: updated.installs } : prev));
					}
				}
				window.dispatchEvent(new CustomEvent("themes-upd"));
				await refreshLocalThemes();
				showNotice(existing ? `Updated ${item.name}` : `Installed ${item.name}`);
			} catch (err) {
				showNotice(err instanceof Error ? err.message : "Install failed");
			} finally {
				setInstallingId(null);
			}
		},
		[installedByStoreId, activeThemeId, refreshLocalThemes, showNotice],
	);

	const handleLike = useCallback(
		async (item: StoreItem) => {
			if (!me) {
				showNotice("Sign in to like themes.");
				return;
			}
			// Optimistic update
			const nextLiked = !item.liked;
			const nextLikes = Math.max(0, item.likes + (nextLiked ? 1 : -1));
			setItems(prev => prev.map(x => (x.id === item.id ? { ...x, liked: nextLiked, likes: nextLikes } : x)));
			setDetailItem(prev => (prev?.id === item.id ? { ...prev, liked: nextLiked, likes: nextLikes } : prev));
			try {
				const res = await toggleStoreLike(item.id);
				setItems(prev => prev.map(x => (x.id === item.id ? { ...x, liked: res.liked, likes: res.likes } : x)));
				setDetailItem(prev => (prev?.id === item.id ? { ...prev, liked: res.liked, likes: res.likes } : prev));
			} catch {
				// Revert on failure
				setItems(prev => prev.map(x => (x.id === item.id ? { ...x, liked: item.liked, likes: item.likes } : x)));
				setDetailItem(prev => (prev?.id === item.id ? { ...prev, liked: item.liked, likes: item.likes } : prev));
			}
		},
		[me, showNotice],
	);

	const handleRemix = useCallback((item: StoreItem) => {
		setPreviewItem(null);
		previewThemeCss(null);
		setCreatorDraft({
			name: `${item.name} Remix`,
			description: item.description,
			author: "You",
			palette: { ...(item.payload?.palette ?? DEFAULT_DARK_PALETTE) },
			extraCss: item.payload?.extraCss,
		});
	}, []);

	const handleEditTheme = useCallback(
		(item: StoreItem) => {
			setPreviewItem(null);
			previewThemeCss(null);
			const installed = installedByStoreId.get(item.id);
			setCreatorDraft({
				editId: installed?.id,
				storeId: item.id,
				storeSlug: item.slug,
				version: item.version,
				storeEdit: {
					id: item.id,
					slug: item.slug,
					version: item.version,
					tags: item.tags,
					storeOnly: true,
				},
				name: item.name,
				description: item.description,
				author: item.author.username ? `@${item.author.username}` : item.author.name,
				palette: { ...(item.payload?.palette ?? DEFAULT_DARK_PALETTE) },
				extraCss: item.payload?.extraCss,
			});
		},
		[installedByStoreId],
	);

	const handleInstallExtension = useCallback(
		async (item: StoreItem) => {
			setInstallingId(item.id);
			try {
				const p = item.payload ?? {};
				await installStoreExtension({
					storeId: item.id,
					storeSlug: item.slug,
					name: item.name,
					description: item.description,
					author: item.author.username ? `@${item.author.username}` : item.author.name,
					version: item.version,
					matches: p.matches?.length ? p.matches : ["*"],
					css: p.css,
					js: p.js,
					blockRules: p.blockRules,
					runAt: p.runAt,
					accentColor: p.accentColor,
				});
				const updated = await recordStoreInstall(item.slug).catch(() => null);
				if (updated) {
					setItems(prev => prev.map(x => (x.id === item.id ? { ...x, installs: updated.installs } : x)));
					setDetailItem(prev => (prev?.id === item.id ? { ...prev, installs: updated.installs } : prev));
				}
				showNotice(`Installed "${item.name}".`);
			} catch (err) {
				showNotice(err instanceof Error ? err.message : "Install failed");
			} finally {
				setInstallingId(null);
			}
		},
		[showNotice],
	);

	const handleUninstallExtension = useCallback(
		async (ext: UserExtensionRecord) => {
			await deleteUserExtension(ext.id);
			showNotice(`Removed "${ext.name}".`);
		},
		[showNotice],
	);

	const handleRemixExtension = useCallback((item: StoreItem) => {
		const p = item.payload ?? {};
		setExtCreatorDraft({
			name: `${item.name} Remix`,
			description: item.description,
			author: "You",
			version: "1.0.0",
			matches: p.matches?.length ? [...p.matches] : ["*"],
			css: p.css,
			js: p.js,
			blockRules: p.blockRules ? [...p.blockRules] : [],
			runAt: p.runAt ?? "document-end",
			accentColor: p.accentColor ?? "#fb74fe",
		});
	}, []);

	const handleOpenPublish = () => {
		if (!me) {
			openAboutTab("about:account", "Account");
			return;
		}
		if (kind === "extension") {
			setShowSubmitExt(true);
		} else {
			setShowPublish(true);
		}
	};

	const pillCls = (on: boolean) => `relative z-10 px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer duration-150 ${on ? "text-white" : "text-(--text-secondary) hover:text-(--text-primary)"}`;

	return (
		<div className={`size-full overflow-y-auto p-5 @tab-sm/tab:p-6 ${className}`}>
			<div className="flex flex-col gap-5 max-w-6xl mx-auto">
				{/* Header */}
				<div className="flex flex-wrap items-center justify-between gap-4">
					<div className="flex items-center gap-3.5 min-w-0">
						<div className="flex items-center justify-center size-12 rounded-lg bg-(--accent)/20 text-(--accent) shrink-0">
							<ShoppingBagIcon className="size-6" />
						</div>
						<div className="min-w-0">
							<HolyText as="h1" text="Web Store" className="text-3xl font-bold text-(--text-primary)" />
							<HolyText as="p" text="Browse, live-preview, and share community themes and extensions." className="text-sm text-(--text-secondary)" />
						</div>
					</div>

					<div className="flex items-center gap-2 shrink-0">
						<button
							type="button"
							onClick={() => openAboutTab(kind === "extension" ? "about:extensions" : "about:settings", kind === "extension" ? "Extensions" : "Settings")}
							className={`flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm font-semibold cursor-pointer duration-150 ${dark ? "bg-[#ffffff10] hover:bg-[#ffffff1c]" : "bg-[#00000012] hover:bg-[#0000001e]"}`}
						>
							<Cog6ToothIcon className="size-4 text-(--text-secondary)" />
							<HolyText text={kind === "extension" ? "Manage Extensions" : "Local Themes"} />
						</button>
						<button type="button" onClick={handleOpenPublish} className="flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer duration-150">
							<CloudArrowUpIcon className="size-4" />
							<HolyText text={!me ? "Sign in to Publish" : kind === "extension" ? "Submit Extension" : "Publish Theme"} />
						</button>
					</div>
				</div>

				{/* Kind Tabs: Themes / Extensions */}
				<div className="flex flex-wrap items-center gap-2 border-b border-(--text-quaternary)/25 pb-3">
					<SlidingPillGroup value={kind} watchKey={`${available}-${total}`} className={`inline-flex items-center gap-1 p-1 rounded-xl ${dark ? "bg-[#ffffff0e]" : "bg-[#0000000e]"}`} thumbClassName="rounded-lg bg-(--accent)">
						<button type="button" data-pill-value="theme" onClick={() => switchKind("theme")} className={`relative z-10 flex items-center gap-2 px-4 py-1.5 rounded-lg text-sm font-bold cursor-pointer duration-150 ${kind === "theme" ? "text-white" : "text-(--text-secondary) hover:text-(--text-primary)"}`}>
							<SwatchIcon className="size-4" />
							<HolyText text="Themes" />
							{kind === "theme" && available && total > 0 && <span className="px-1.5 py-0.5 rounded-md text-[11px] font-bold bg-white/20 text-white">{total}</span>}
						</button>
						<button
							type="button"
							data-pill-value="extension"
							onClick={() => switchKind("extension")}
							className={`relative z-10 flex items-center gap-2 px-4 py-1.5 rounded-lg text-sm font-bold cursor-pointer duration-150 ${kind === "extension" ? "text-white" : "text-(--text-secondary) hover:text-(--text-primary)"}`}
						>
							<PuzzlePieceIcon className="size-4" />
							<HolyText text="Extensions" />
							{kind === "extension" && available && total > 0 && <span className="px-1.5 py-0.5 rounded-md text-[11px] font-bold bg-white/20 text-white">{total}</span>}
						</button>
					</SlidingPillGroup>
				</div>

				{/* Search + Filter + Sort Toolbar */}
				<div className="flex flex-wrap items-center justify-between gap-3">
					<div className="relative flex-1 min-w-56 max-w-sm">
						<MagnifyingGlassIcon className="size-4 absolute left-3 top-1/2 -translate-y-1/2 text-(--text-tertiary) pointer-events-none" />
						<HolyInput
							placeholder={kind === "extension" ? "Search extensions, tags, or creators…" : "Search themes, tags, or creators…"}
							aria-label={kind === "extension" ? "Search store extensions" : "Search store themes"}
							value={query}
							onChange={e => setQuery(e.target.value)}
							className={`w-full pl-9 pr-3 py-2 rounded-lg text-sm font-medium text-(--text-primary) outline-none placeholder:text-(--text-tertiary) focus:ring-2 focus:ring-(--accent) duration-150 ${dark ? "bg-[#ffffff10]" : "bg-[#00000010]"}`}
						/>
					</div>

					<SlidingPillGroup value={filter} watchKey={`${kind}-${Boolean(me)}`} className={`inline-flex flex-wrap items-center gap-0.5 p-1 rounded-xl ${dark ? "bg-[#ffffff0e]" : "bg-[#0000000e]"}`} thumbClassName="rounded-lg bg-(--accent)">
						<button type="button" data-pill-value="all" className={pillCls(filter === "all")} onClick={() => setFilter("all")}>
							<HolyText text="All" />
						</button>
						<button type="button" data-pill-value="featured" className={pillCls(filter === "featured")} onClick={() => setFilter("featured")}>
							<HolyText text="Featured" />
						</button>
						{kind === "theme" && (
							<>
								<button type="button" data-pill-value="dark" className={pillCls(filter === "dark")} onClick={() => setFilter("dark")}>
									<HolyText text="Dark" />
								</button>
								<button type="button" data-pill-value="light" className={pillCls(filter === "light")} onClick={() => setFilter("light")}>
									<HolyText text="Light" />
								</button>
							</>
						)}
						{me && (
							<button type="button" data-pill-value="mine" className={pillCls(filter === "mine")} onClick={() => setFilter("mine")}>
								<HolyText text={kind === "extension" ? "My Extensions" : "My Themes"} />
							</button>
						)}
					</SlidingPillGroup>

					<div className="flex items-center gap-1.5">
						<HolyText as="span" text="Sort:" className="text-xs font-semibold text-(--text-tertiary)" />
						<SlidingPillGroup value={sort} className={`inline-flex items-center gap-0.5 p-1 rounded-xl ${dark ? "bg-[#ffffff0e]" : "bg-[#0000000e]"}`} thumbClassName="rounded-lg bg-(--accent)">
							{(
								[
									["popular", "Popular"],
									["liked", "Most Liked"],
									["newest", "Newest"],
								] as const
							).map(([val, label]) => (
								<button key={val} type="button" data-pill-value={val} className={pillCls(sort === val)} onClick={() => setSort(val)}>
									<HolyText text={label} />
								</button>
							))}
						</SlidingPillGroup>
					</div>
				</div>

				{creatorFilter && (
					<div className="flex items-center gap-2 self-start px-3 py-1.5 rounded-lg text-xs font-semibold bg-(--accent)/15 text-(--text-primary)">
						<HolyRich as="span">
							Showing creations by <HolyDynamic className="font-bold">@{creatorFilter.replace(/^@/, "")}</HolyDynamic>
						</HolyRich>
						<button type="button" onClick={() => setCreatorFilter("")} className="text-(--accent) hover:underline font-bold cursor-pointer">
							<HolyText text="Show all" />
						</button>
					</div>
				)}

				{notice && <div className="px-3.5 py-2 rounded-lg text-xs font-semibold bg-(--accent)/20 text-(--text-primary) self-start">{notice}</div>}

				{/* Content States */}
				{loading ? (
					<div className="grid grid-cols-1 @tab-sm/tab:grid-cols-2 @tab-lg/tab:grid-cols-3 gap-4">
						{Array.from({ length: 6 }).map((_, i) => (
							<div key={i} className={`h-56 rounded-xl animate-pulse ${dark ? "bg-[#ffffff0b]" : "bg-[#0000000e]"}`} />
						))}
					</div>
				) : !available ? (
					<div className={`flex flex-col items-center gap-3 p-10 rounded-xl text-center ${dark ? "bg-[#ffffff08] ring-1 ring-[#ffffff12]" : "bg-[#00000008] ring-1 ring-[#00000012]"}`}>
						<SparklesIcon className="size-10 text-(--accent)" />
						<HolyText as="h2" text="Community Store is Offline" className="text-lg font-bold" />
						<HolyText
							as="p"
							text={kind === "extension" ? "The online catalog isn't connected on this server yet. You can still build, import, and export custom extensions locally." : "The online catalog isn't connected on this server yet. You can still design, import, and export custom themes locally."}
							className="text-sm text-(--text-secondary) max-w-md"
						/>
						<button
							type="button"
							onClick={() => (kind === "extension" ? setExtCreatorDraft({ name: "", description: "", author: "You", version: "1.0.0", matches: ["*"], runAt: "document-end", accentColor: "#fb74fe" }) : setCreatorDraft({ name: "", description: "", author: "You", palette: { ...DEFAULT_DARK_PALETTE } }))}
							className="px-4 py-2 rounded-lg text-sm font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer duration-150"
						>
							<HolyText text={kind === "extension" ? "Open Extension Creator" : "Open Theme Creator"} />
						</button>
					</div>
				) : error ? (
					<div className="p-4 rounded-xl bg-red-500/15 border border-red-500/30 text-sm text-red-300">{error}</div>
				) : items.length === 0 ? (
					<div className={`flex flex-col items-center gap-3 p-10 rounded-xl text-center ${dark ? "bg-[#ffffff08] ring-1 ring-[#ffffff12]" : "bg-[#00000008] ring-1 ring-[#00000012]"}`}>
						{kind === "extension" ? <PuzzlePieceIcon className="size-10 text-(--accent) opacity-80" /> : <SwatchIcon className="size-10 text-(--accent) opacity-80" />}
						<HolyText as="h2" text={debouncedQuery || filter !== "all" ? (kind === "extension" ? "No matching extensions" : "No matching themes") : kind === "extension" ? "Be the first to submit an extension" : "Be the first to publish a theme"} className="text-lg font-bold" />
						<HolyText
							as="p"
							text={debouncedQuery || filter !== "all" ? "Try clearing your search or switching filters." : kind === "extension" ? "Create a site style, userscript, or block rule pack and submit it for moderator review." : "Build a palette in the Theme Creator and share it with everyone."}
							className="text-sm text-(--text-secondary) max-w-md"
						/>
						<div className="flex items-center gap-2 pt-1">
							{(debouncedQuery || filter !== "all") && (
								<button
									type="button"
									onClick={() => {
										setQuery("");
										setFilter("all");
									}}
									className={`px-3.5 py-2 rounded-lg text-sm font-semibold cursor-pointer ${dark ? "bg-[#ffffff12] hover:bg-[#ffffff20]" : "bg-[#00000012] hover:bg-[#00000020]"}`}
								>
									<HolyText text="Reset Filters" />
								</button>
							)}
							<button type="button" onClick={handleOpenPublish} className="px-4 py-2 rounded-lg text-sm font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer duration-150">
								<HolyText text={!me ? "Sign in to Publish" : kind === "extension" ? "Submit an Extension" : "Publish a Theme"} />
							</button>
						</div>
					</div>
				) : (
					<div className="grid grid-cols-1 @tab-sm/tab:grid-cols-2 @tab-lg/tab:grid-cols-3 gap-4">
						{items.map(item =>
							item.kind === "extension" ? (
								<StoreExtensionCard key={item.id} item={item} appDark={dark} installed={installedExtByStoreId.get(item.id)} installing={installingId === item.id} onOpenDetail={setDetailItem} onInstall={handleInstallExtension} onLike={handleLike} />
							) : (
								<StoreThemeCard
									key={item.id}
									item={item}
									appDark={dark}
									installedTheme={installedByStoreId.get(item.id)}
									isActive={Boolean(installedByStoreId.get(item.id) && activeThemeId === installedByStoreId.get(item.id)!.id.toLowerCase())}
									isPreviewing={previewItem?.id === item.id}
									installing={installingId === item.id}
									onOpenDetail={setDetailItem}
									onPreview={handlePreview}
									onInstall={handleInstall}
									onLike={handleLike}
									onEdit={handleEditTheme}
								/>
							),
						)}
					</div>
				)}
			</div>

			{/* Floating Live Preview Bar */}
			{previewItem &&
				createPortal(
					<div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-[9998] flex items-center gap-3 px-4 py-2.5 rounded-xl bg-(--secondary) text-(--text-primary) inset-shadow-(--inset-shadow-accent) shadow-2xl">
						<EyeIcon className="size-4 text-(--accent) shrink-0" />
						<HolyRich as="span" className="text-xs sm:text-sm font-semibold">
							Previewing <HolyDynamic className="font-bold">{previewItem.name}</HolyDynamic>
						</HolyRich>
						<button type="button" onClick={() => void handleInstall(previewItem)} className="px-3 py-1 rounded-lg text-xs font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer duration-150">
							<HolyText text="Install" />
						</button>
						<button type="button" onClick={stopPreview} className="px-2.5 py-1 rounded-lg text-xs font-semibold text-(--text-secondary) hover:text-(--text-primary) hover:bg-(--text-primary)/10 cursor-pointer duration-150">
							<HolyText text="Stop" />
						</button>
					</div>,
					portalTarget(),
				)}

			{detailItem && detailItem.kind === "theme" && (
				<StoreThemeDetailModal
					item={detailItem}
					appDark={dark}
					me={me}
					installedTheme={installedByStoreId.get(detailItem.id)}
					isActive={Boolean(installedByStoreId.get(detailItem.id) && activeThemeId === installedByStoreId.get(detailItem.id)!.id.toLowerCase())}
					isPreviewing={previewItem?.id === detailItem.id}
					installing={installingId === detailItem.id}
					onClose={() => setDetailItem(null)}
					onPreview={handlePreview}
					onInstall={handleInstall}
					onLike={handleLike}
					onRemix={handleRemix}
					onEdit={handleEditTheme}
					onDeleted={id => {
						setItems(prev => prev.filter(x => x.id !== id));
						setTotal(prev => Math.max(0, prev - 1));
						const linked = installedByStoreId.get(id);
						if (linked) {
							void saveCustomTheme({
								id: linked.id,
								name: linked.name,
								description: linked.description,
								author: linked.author,
								version: linked.version,
								palette: linked.palette,
								extraCss: linked.extraCss,
							})
								.then(() => {
									window.dispatchEvent(new CustomEvent("themes-upd"));
									return refreshLocalThemes();
								})
								.catch(() => undefined);
						}
						showNotice("Theme unpublished.");
					}}
				/>
			)}

			{detailItem && detailItem.kind === "extension" && (
				<StoreExtensionDetailModal
					item={detailItem}
					appDark={dark}
					me={me}
					installed={installedExtByStoreId.get(detailItem.id)}
					installing={installingId === detailItem.id}
					onClose={() => setDetailItem(null)}
					onInstall={handleInstallExtension}
					onUninstall={handleUninstallExtension}
					onLike={handleLike}
					onRemix={handleRemixExtension}
					onDeleted={id => {
						setItems(prev => prev.filter(x => x.id !== id));
						setTotal(prev => Math.max(0, prev - 1));
						showNotice("Extension unpublished.");
					}}
				/>
			)}

			{showPublish && (
				<PublishThemeModal
					localThemes={localThemes}
					appDark={dark}
					onClose={() => setShowPublish(false)}
					onPublished={created => {
						setItems(prev => [created, ...prev.filter(x => x.id !== created.id)]);
						setTotal(prev => prev + 1);
						void refreshLocalThemes();
						showNotice(`Published "${created.name}" to the store!`);
					}}
					onUpdated={updated => {
						setItems(prev => prev.map(x => (x.id === updated.id ? updated : x)));
						setDetailItem(prev => (prev?.id === updated.id ? updated : prev));
						void refreshLocalThemes();
						showNotice(`Updated "${updated.name}" (v${updated.version}) on the store!`);
					}}
					onOpenCreator={() =>
						setCreatorDraft({
							name: "",
							description: "",
							author: me?.user.name || "You",
							palette: { ...DEFAULT_DARK_PALETTE },
						})
					}
				/>
			)}

			{showSubmitExt && (
				<SubmitExtensionModal
					localExtensions={localExtensions}
					appDark={dark}
					onClose={() => setShowSubmitExt(false)}
					onSubmitted={created => {
						if (created.status === "published" || filter === "mine") {
							setItems(prev => [created, ...prev.filter(x => x.id !== created.id)]);
							setTotal(prev => prev + 1);
						}
						showNotice(created.status === "published" ? `Published "${created.name}" to the store!` : `Submitted "${created.name}" for moderator review.`);
					}}
					onOpenCreator={() =>
						setExtCreatorDraft({
							name: "",
							description: "",
							author: me?.user.name || "You",
							version: "1.0.0",
							matches: ["*"],
							runAt: "document-end",
							accentColor: "#fb74fe",
						})
					}
				/>
			)}

			{creatorDraft && (
				<ThemeCreator
					initial={creatorDraft}
					onClose={() => setCreatorDraft(null)}
					onSaved={() => {
						void refreshLocalThemes();
					}}
					onStoreUpdated={updated => {
						setItems(prev => prev.map(x => (x.id === updated.id ? updated : x)));
						setDetailItem(prev => (prev?.id === updated.id ? updated : prev));
						void refreshLocalThemes();
						showNotice(`Updated "${updated.name}" on the store!`);
					}}
				/>
			)}

			{extCreatorDraft && (
				<ExtensionCreator
					initial={extCreatorDraft}
					onClose={() => setExtCreatorDraft(null)}
					onSaved={saved => {
						showNotice(`Saved "${saved.name}". Open Submit Extension to share it.`);
					}}
				/>
			)}
		</div>
	);
};

export default Store;

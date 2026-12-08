import { memo, useEffect, useState } from "react";
import { ArrowDownTrayIcon, CheckCircleIcon, CloudArrowUpIcon, DocumentDuplicateIcon, MoonIcon, PencilSquareIcon, PlusIcon, ScaleIcon, SunIcon, SwatchIcon, TrashIcon } from "@heroicons/react/24/solid";
import { useHolyAttr } from "../libs/holy-attr";
import { exportThemeJson, type ThemeRecord } from "../libs/theme";
import { HolyDynamic, HolyRich } from "./common/HolyRich";
import { HolyText } from "./common/HolyText";
import { ThemeLicenseModal } from "./ThemeLicenseModal";

interface ThemeCardProps {
	theme: ThemeRecord;
	active: boolean;
	appDark: boolean;
	canDelete?: boolean;
	sharing?: boolean;
	onSelect: (theme: ThemeRecord) => void;
	onEdit: (theme: ThemeRecord) => void;
	onRemix: (theme: ThemeRecord) => void;
	onShare?: (theme: ThemeRecord) => void;
	onDelete: (theme: ThemeRecord) => void;
}

const ActionIconButton = ({
	label,
	onClick,
	appDark,
	danger = false,
	muted = false,
	children,
}: {
	label: string;
	onClick: (e: React.MouseEvent) => void;
	appDark: boolean;
	danger?: boolean;
	muted?: boolean;
	children: React.ReactNode;
}) => {
	const { ref, placeholder } = useHolyAttr({ title: label, "aria-label": label });
	return (
		<button
			ref={ref}
			{...placeholder}
			type="button"
			onClick={e => {
				e.stopPropagation();
				onClick(e);
			}}
			className={`inline-flex items-center justify-center size-7 rounded-lg duration-150 ${
				muted
					? "text-(--text-tertiary) opacity-45 cursor-not-allowed"
					: danger
						? "text-(--text-tertiary) hover:text-red-400 hover:bg-red-500/15 cursor-pointer"
						: `text-(--text-tertiary) hover:text-(--text-primary) cursor-pointer ${appDark ? "hover:bg-[#ffffff14]" : "hover:bg-[#00000012]"}`
			}`}
		>
			{children}
		</button>
	);
};

export const ThemeCard = memo(({ theme, active, appDark, canDelete = true, sharing = false, onSelect, onEdit, onRemix, onShare, onDelete }: ThemeCardProps) => {
	const [confirmDelete, setConfirmDelete] = useState(false);
	const [showLicense, setShowLicense] = useState(false);

	useEffect(() => {
		if (!canDelete) setConfirmDelete(false);
	}, [canDelete]);

	useEffect(() => {
		if (!confirmDelete) return;
		const timer = window.setTimeout(() => setConfirmDelete(false), 3500);
		return () => window.clearTimeout(timer);
	}, [confirmDelete]);

	const { palette } = theme;
	const isLightCard = palette.brightness === "light";
	const previewRing = isLightCard ? "rgba(0,0,0,0.12)" : "rgba(255,255,255,0.10)";
	const textSoft = isLightCard ? "rgba(0,0,0,0.52)" : "rgba(255,255,255,0.52)";
	const textFaint = isLightCard ? "rgba(0,0,0,0.22)" : "rgba(255,255,255,0.20)";

	const licenseRaw = typeof theme.license === "string" ? theme.license.trim() : "";
	const licenseMatch = licenseRaw.match(/\[([^\]]+)\]\(([^)]+)\)/);
	const licenseUrl = licenseMatch ? licenseMatch[2] : /^https?:\/\//i.test(licenseRaw) ? licenseRaw : "";
	const licenseTitle = licenseMatch ? licenseMatch[1] : licenseRaw && !licenseUrl ? licenseRaw : "License";

	const handleExport = () => {
		const json = exportThemeJson(theme);
		const blob = new Blob([json], { type: "application/json" });
		const url = URL.createObjectURL(blob);
		const a = document.createElement("a");
		a.href = url;
		a.download = `${theme.id}.theme.json`;
		document.body.appendChild(a);
		a.click();
		a.remove();
		window.setTimeout(() => URL.revokeObjectURL(url), 1000);
	};

	const swatches = [palette.primary, palette.secondary, palette.tertiary, palette.accent, palette.logoSecondary];

	return (
		<div
			role="button"
			tabIndex={0}
			aria-pressed={active}
			onClick={() => onSelect(theme)}
			onKeyDown={e => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					onSelect(theme);
				}
			}}
			className={`group relative flex flex-col w-full rounded-xl overflow-hidden text-left cursor-pointer transition-all duration-200 hover:-translate-y-0.5 ${
				active
					? "ring-2 ring-(--accent) shadow-lg"
					: appDark
						? "ring-1 ring-[#ffffff14] hover:ring-[#ffffff30]"
						: "ring-1 ring-[#00000018] hover:ring-[#00000038]"
			} ${appDark ? "bg-[#ffffff0c]" : "bg-[#00000012]"}`}
		>
			{/* Live miniature UI preview rendered directly with this theme's palette */}
			<div className="relative h-28 w-full p-2.5 flex flex-col gap-2 select-none overflow-hidden" style={{ backgroundColor: palette.primary }}>
				{/* Mini top bar */}
				<div
					className="flex items-center gap-1.5 h-6 px-2 rounded-lg shrink-0"
					style={{ backgroundColor: palette.secondary, boxShadow: `inset 0 0 0 1px ${previewRing}` }}
				>
					<span
						className="size-3 rounded-full shrink-0"
						style={{ background: `linear-gradient(135deg, ${palette.logoPrimary}, ${palette.logoSecondary})` }}
					/>
					<div className="flex-1 h-3 rounded-full px-1.5 flex items-center" style={{ backgroundColor: palette.tertiary }}>
						<span className="h-1 w-10 rounded-full" style={{ backgroundColor: textSoft }} />
					</div>
					<span className="size-1.5 rounded-full" style={{ backgroundColor: textFaint }} />
					<span className="size-1.5 rounded-full" style={{ backgroundColor: textFaint }} />
				</div>

				{/* Mini workspace + side tab rail */}
				<div className="flex-1 flex gap-2 min-h-0">
					{/* Main canvas */}
					<div
						className="flex-1 rounded-lg p-2 flex flex-col justify-between min-w-0"
						style={{ backgroundColor: palette.secondary, boxShadow: `inset 0 0 0 1px ${previewRing}` }}
					>
						<div className="flex flex-col gap-1">
							<span className="h-1.5 w-14 rounded-full" style={{ backgroundColor: palette.textPrimary, opacity: 0.85 }} />
							<span className="h-1 w-20 rounded-full" style={{ backgroundColor: textSoft }} />
						</div>
						<div className="flex items-center gap-1.5">
							<span className="h-3.5 w-11 rounded-md" style={{ backgroundColor: palette.accent }} />
							<span className="h-3.5 w-8 rounded-md" style={{ backgroundColor: palette.tertiary }} />
						</div>
					</div>

					{/* Mini right tabs strip (matches active --accent-opaque tab + muted inactive tab) */}
					<div
						className="w-14 rounded-lg p-1.5 flex flex-col gap-1 shrink-0"
						style={{ backgroundColor: palette.secondary, boxShadow: `inset 0 0 0 1px ${previewRing}` }}
					>
						<div className="h-3.5 rounded-md flex items-center gap-1 px-1" style={{ backgroundColor: `${palette.accent}a5` }}>
							<span className="size-1.5 rounded-full shrink-0 bg-white/85" />
							<span className="h-1 flex-1 rounded-full bg-white/85" />
						</div>
						<div
							className="h-3 rounded-md flex items-center gap-1 px-1"
							style={{ backgroundColor: isLightCard ? "rgba(0,0,0,0.12)" : "rgba(255,255,255,0.08)" }}
						>
							<span className="size-1.5 rounded-full shrink-0" style={{ backgroundColor: textFaint }} />
							<span className="h-1 w-5 rounded-full" style={{ backgroundColor: textFaint }} />
						</div>
						<div className="mt-auto h-1.5 w-full rounded-full overflow-hidden" style={{ backgroundColor: palette.tertiary }}>
							<div className="h-full w-2/3 rounded-full" style={{ backgroundColor: palette.accent }} />
						</div>
					</div>
				</div>

				{/* Active pill or brightness pill */}
				{active ? (
					<span
						className="absolute top-2 right-2 flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold text-white shadow-md"
						style={{ backgroundColor: palette.accent }}
					>
						<CheckCircleIcon className="size-3.5" />
						<HolyText text="Active" />
					</span>
				) : (
					<span
						className="absolute top-2 right-2 flex items-center justify-center size-6 rounded-full backdrop-blur-sm opacity-85"
						style={{
							backgroundColor: isLightCard ? "rgba(255,255,255,0.75)" : "rgba(0,0,0,0.45)",
							color: isLightCard ? "#111111" : "#ffffff",
						}}
					>
						{isLightCard ? <SunIcon className="size-3.5" /> : <MoonIcon className="size-3.5" />}
					</span>
				)}
			</div>

			{/* Card details & actions */}
			<div className="flex flex-col gap-2 px-3 pt-3 pb-2 flex-1">
				<div className="flex flex-col gap-1 min-w-0">
					<div className="flex items-center justify-between gap-2 min-w-0">
						<div className="flex items-center gap-1.5 min-w-0 flex-1">
							{/* User/theme name is a data value */}
							<h3 className="text-base font-bold leading-snug text-(--text-primary) truncate">{theme.name}</h3>
							{!theme.bundled && (
								<HolyText
									as="span"
									text="Custom"
									className="shrink-0 px-1.5 py-0.5 rounded-md text-[10px] font-bold uppercase tracking-wide bg-(--accent)/20 text-(--accent)"
								/>
							)}
						</div>

						{/* Palette swatch dots */}
						<div className="flex items-center -space-x-1 shrink-0">
							{swatches.map((hex, i) => (
								<span
									key={`${hex}-${i}`}
									className="size-3.5 rounded-full ring-1 ring-black/30"
									style={{ backgroundColor: hex }}
								/>
							))}
						</div>
					</div>
					{theme.description && <p className="text-xs leading-snug text-(--text-secondary) line-clamp-1">{theme.description}</p>}
				</div>

				{/* Footer row: author + actions */}
				<div className="flex items-center justify-between gap-2 pt-2 mt-auto border-t border-(--text-quaternary)/25">
					<div className="flex items-center min-w-0 h-7">
						<HolyRich as="p" className="text-[11px] font-medium leading-snug text-(--text-tertiary) truncate">
							by <HolyDynamic>{theme.author}</HolyDynamic>
						</HolyRich>
					</div>

					<div className="flex items-center gap-0.5 shrink-0 h-7">
						{confirmDelete ? (
							<button
								type="button"
								onClick={e => {
									e.stopPropagation();
									setConfirmDelete(false);
									onDelete(theme);
								}}
								className="px-2 py-1 rounded-lg text-[11px] font-bold bg-red-500 text-white hover:bg-red-600 cursor-pointer duration-150"
							>
								<HolyText text="Delete?" />
							</button>
						) : (
							<>
								{!theme.bundled && onShare && !theme.storeId && (
									<ActionIconButton appDark={appDark} label={sharing ? "Sharing…" : "Share to Web Store"} onClick={() => !sharing && onShare(theme)}>
										<CloudArrowUpIcon className={`size-4 ${sharing ? "animate-pulse text-(--accent)" : ""}`} />
									</ActionIconButton>
								)}
								{!theme.bundled && (
									<ActionIconButton appDark={appDark} label="Edit theme" onClick={() => onEdit(theme)}>
										<PencilSquareIcon className="size-4" />
									</ActionIconButton>
								)}
								<ActionIconButton appDark={appDark} label="Duplicate and customize" onClick={() => onRemix(theme)}>
									<DocumentDuplicateIcon className="size-4" />
								</ActionIconButton>
								<ActionIconButton appDark={appDark} label="Export theme JSON" onClick={handleExport}>
									<ArrowDownTrayIcon className="size-4" />
								</ActionIconButton>
								{licenseRaw && (
									<ActionIconButton appDark={appDark} label={licenseTitle} onClick={() => setShowLicense(true)}>
										<ScaleIcon className="size-4" />
									</ActionIconButton>
								)}
								<ActionIconButton
									appDark={appDark}
									label={canDelete ? "Delete theme" : "At least one theme is required"}
									danger={canDelete}
									muted={!canDelete}
									onClick={() => (canDelete ? setConfirmDelete(true) : onDelete(theme))}
								>
									<TrashIcon className="size-4" />
								</ActionIconButton>
							</>
						)}
					</div>
				</div>
			</div>
			{showLicense && (
				<ThemeLicenseModal
					theme={theme}
					licenseTitle={licenseTitle}
					licenseRaw={licenseRaw}
					licenseUrl={licenseUrl}
					appDark={appDark}
					onClose={() => setShowLicense(false)}
				/>
			)}
		</div>
	);
});

ThemeCard.displayName = "ThemeCard";

/** Matching grid tile that opens the Theme Creator directly from the theme gallery. */
export const CreateThemeCard = memo(({ appDark, onClick }: { appDark: boolean; onClick: () => void }) => {
	return (
		<button
			type="button"
			onClick={onClick}
			className={`group flex flex-col items-center justify-center gap-2.5 min-h-[212px] w-full rounded-xl border-2 border-dashed cursor-pointer transition-all duration-200 hover:-translate-y-0.5 ${
				appDark
					? "border-[#ffffff24] bg-[#ffffff06] hover:border-(--accent) hover:bg-[#ffffff10]"
					: "border-[#00000024] bg-[#00000008] hover:border-(--accent) hover:bg-[#00000012]"
			}`}
		>
			<div className="relative flex items-center justify-center size-12 rounded-lg bg-(--accent)/15 text-(--accent) group-hover:scale-105 group-hover:bg-(--accent) group-hover:text-white duration-200">
				<SwatchIcon className="size-6" />
				<PlusIcon className="size-3.5 absolute -top-1 -right-1 rounded-full bg-(--secondary) text-(--accent) p-0.5 ring-1 ring-(--accent)/40" />
			</div>
			<div className="flex flex-col items-center gap-0.5 px-4 text-center">
				<HolyText as="span" text="Create Theme" className="text-base font-bold text-(--text-primary)" />
				<HolyText as="span" text="Pick your own colors & preview live" className="text-xs text-(--text-tertiary)" />
			</div>
		</button>
	);
});

CreateThemeCard.displayName = "CreateThemeCard";

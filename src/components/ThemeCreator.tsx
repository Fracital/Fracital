import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CheckIcon, ChevronDownIcon, ClipboardDocumentIcon, CloudArrowUpIcon, CodeBracketIcon, EyeIcon, MoonIcon, SparklesIcon, SunIcon, SwatchIcon, XMarkIcon } from "@heroicons/react/24/solid";
import { portalTarget } from "../libs/cloak";
import { useHolyAttr } from "../libs/holy-attr";
import { updateStoreTheme, type StoreItem } from "../libs/storeApi";
import { buildThemeCss, contrastRatio, DEFAULT_DARK_PALETTE, deriveSurfacesFromPrimary, generateRandomPalette, listThemes, loadTheme, normalizeHex, previewThemeCss, saveCustomTheme, type ThemeBrightness, type ThemePalette, type ThemeRecord } from "../libs/theme";
import { useSettingsStore } from "../store";
import { HolyInput } from "./common/HolyAttr";
import { HolyDynamic, HolyRich } from "./common/HolyRich";
import { HolyText } from "./common/HolyText";
import { SlidingPillGroup } from "./common/SlidingPillGroup";

const VERSION_RE = /^\d+\.\d+\.\d+$/;

function nextPatchVersion(current?: string): string {
	const trimmed = (current ?? "").trim();
	const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(trimmed);
	if (!m) return "1.0.1";
	return `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
}

export interface ThemeCreatorDraft {
	/** Present only when editing an existing local custom theme in place. */
	editId?: string;
	/** Preserved link metadata for themes installed from or published to the Web Store. */
	storeId?: string;
	storeSlug?: string;
	version?: string;
	/** Present when editing a published Web Store theme owned by the signed-in user. */
	storeEdit?: {
		id: string;
		slug?: string;
		version?: string;
		tags?: string[];
		/** True when opened directly from the Web Store / Profile rather than Settings. */
		storeOnly?: boolean;
	};
	name: string;
	description: string;
	author: string;
	palette: ThemePalette;
	extraCss?: string;
}

interface ThemeCreatorProps {
	initial?: ThemeCreatorDraft | null;
	/** Currently installed themes available as starting bases (falls back to reading from FS). */
	baseThemes?: ThemeRecord[];
	onClose: () => void;
	onSaved?: (saved: ThemeRecord) => void;
	onStoreUpdated?: (updated: StoreItem) => void;
}

const ColorField = ({ label, value, onChange, dark }: { label: string; value: string; onChange: (nextHex: string) => void; dark: boolean }) => {
	const [draft, setDraft] = useState(value);
	useEffect(() => {
		setDraft(value);
	}, [value]);

	const { ref: pickerRef, placeholder: pickerAttrs } = useHolyAttr({ title: `Pick ${label}`, "aria-label": `Pick ${label}` });
	const { ref: inputRef, placeholder: inputAttrs } = useHolyAttr({ "aria-label": `${label} hex color` });

	const commitDraft = (raw: string) => {
		const trimmed = raw.trim();
		if (/^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.test(trimmed)) {
			const withHash = trimmed.startsWith("#") ? trimmed : `#${trimmed}`;
			onChange(normalizeHex(withHash, value));
		}
	};

	return (
		<div className={`flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg ${dark ? "bg-[#ffffff0b]" : "bg-[#0000000d]"}`}>
			<div className="flex items-center gap-2.5 min-w-0">
				<label ref={pickerRef} {...pickerAttrs} className="relative size-7 rounded-lg shrink-0 cursor-pointer ring-1 ring-black/25 shadow-sm overflow-hidden" style={{ backgroundColor: value }}>
					<input type="color" value={normalizeHex(value)} onChange={e => onChange(normalizeHex(e.target.value, value))} className="absolute inset-0 opacity-0 cursor-pointer" />
				</label>
				<HolyText as="span" text={label} ellipsis className="text-sm font-medium text-(--text-primary)" />
			</div>
			<input
				ref={inputRef}
				{...inputAttrs}
				type="text"
				value={draft}
				maxLength={9}
				spellCheck={false}
				onChange={e => {
					setDraft(e.target.value);
					commitDraft(e.target.value);
				}}
				onBlur={() => setDraft(value)}
				className={`w-22 px-2 py-1 rounded-lg text-xs font-mono font-semibold text-(--text-primary) outline-none focus:ring-1 focus:ring-(--accent) ${dark ? "bg-[#00000038]" : "bg-[#ffffffa8]"}`}
			/>
		</div>
	);
};

export const ThemeCreator = ({ initial, baseThemes, onClose, onSaved, onStoreUpdated }: ThemeCreatorProps) => {
	const storeEdit = initial?.storeEdit ?? null;
	const isStoreOnly = Boolean(storeEdit?.storeOnly);
	const editing = Boolean(initial?.editId || storeEdit);
	const activeThemeId = String(useSettingsStore(s => s.settings.theme) ?? "default").toLowerCase();
	const [installedThemes, setInstalledThemes] = useState<ThemeRecord[]>(baseThemes ?? []);
	const [selectedBaseId, setSelectedBaseId] = useState<string | null>(null);
	const [name, setName] = useState(initial?.name ?? "");
	const [description, setDescription] = useState(initial?.description ?? "");
	const [author, setAuthor] = useState(initial?.author ?? "You");
	const [syncToStore, setSyncToStore] = useState(Boolean(storeEdit));
	const [version, setVersion] = useState(() => (storeEdit ? nextPatchVersion(storeEdit.version ?? initial?.version) : (initial?.version ?? "1.0.0")));
	const [tagsInput, setTagsInput] = useState(() => (storeEdit?.tags ?? []).join(", "));
	const [palette, setPalette] = useState<ThemePalette>(() => ({
		...(initial?.palette ?? DEFAULT_DARK_PALETTE),
	}));
	const [extraCss, setExtraCss] = useState(initial?.extraCss ?? "");
	const [livePreview, setLivePreview] = useState(true);
	const [showAdvanced, setShowAdvanced] = useState(Boolean(initial?.extraCss));
	const [copiedCss, setCopiedCss] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const savedRef = useRef(false);
	const updatingStore = Boolean(storeEdit && (isStoreOnly || syncToStore));

	useEffect(() => {
		if (baseThemes) {
			setInstalledThemes(baseThemes);
			return;
		}
		let cancelled = false;
		void listThemes()
			.then(list => {
				if (cancelled) return;
				setInstalledThemes(list);
			})
			.catch(() => undefined);
		return () => {
			cancelled = true;
		};
	}, [baseThemes]);

	const orderedBaseThemes = useMemo(() => {
		if (installedThemes.length <= 1) return installedThemes;
		return [...installedThemes].sort((a, b) => {
			const aActive = a.id.toLowerCase() === activeThemeId ? 0 : 1;
			const bActive = b.id.toLowerCase() === activeThemeId ? 0 : 1;
			return aActive - bActive;
		});
	}, [installedThemes, activeThemeId]);

	const generatedCss = useMemo(() => buildThemeCss(palette, extraCss), [palette, extraCss]);
	const contrast = useMemo(() => contrastRatio(palette.textPrimary, palette.secondary), [palette.textPrimary, palette.secondary]);

	// Apply live draft preview to the app while open, and restore saved theme on cancel/unmount.
	useEffect(() => {
		if (livePreview) {
			previewThemeCss(generatedCss, palette.brightness);
		} else {
			previewThemeCss(null);
		}
	}, [livePreview, generatedCss, palette.brightness]);

	useEffect(() => {
		return () => {
			if (!savedRef.current) previewThemeCss(null);
		};
	}, []);

	// Close on Escape.
	useEffect(() => {
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") onClose();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [onClose]);

	const setColor = <K extends keyof ThemePalette>(key: K, val: ThemePalette[K]) => {
		setPalette(prev => ({ ...prev, [key]: val }));
	};

	const setBrightness = (next: ThemeBrightness) => {
		setPalette(prev => {
			const isDefaultText = prev.textPrimary.toLowerCase() === "#ffffff" || prev.textPrimary.toLowerCase() === "#111111" || prev.textPrimary.toLowerCase() === "#000000";
			return {
				...prev,
				brightness: next,
				textPrimary: isDefaultText ? (next === "light" ? "#111111" : "#ffffff") : prev.textPrimary,
			};
		});
	};

	const handleAutoSurfaces = () => {
		const derived = deriveSurfacesFromPrimary(palette.primary);
		setPalette(prev => ({
			...prev,
			...derived,
		}));
	};

	const handleRandomize = () => {
		setPalette(generateRandomPalette());
		setSelectedBaseId(null);
	};

	const handleCopyCss = async () => {
		try {
			await navigator.clipboard.writeText(generatedCss);
			setCopiedCss(true);
			window.setTimeout(() => setCopiedCss(false), 1800);
		} catch {
			// Clipboard unavailable.
		}
	};

	const handleSave = async (e: React.FormEvent) => {
		e.preventDefault();
		const trimmedName = name.trim();
		if (!trimmedName || saving) return;
		const trimmedVersion = version.trim() || "1.0.0";
		if (updatingStore) {
			if (trimmedName.length < 2) {
				setError("Theme name must be at least 2 characters.");
				return;
			}
			if (!VERSION_RE.test(trimmedVersion)) {
				setError("Version must look like 1.0.1");
				return;
			}
		}
		setSaving(true);
		setError(null);
		try {
			const cleanPalette: ThemePalette = {
				primary: normalizeHex(palette.primary, DEFAULT_DARK_PALETTE.primary),
				secondary: normalizeHex(palette.secondary, DEFAULT_DARK_PALETTE.secondary),
				tertiary: normalizeHex(palette.tertiary, DEFAULT_DARK_PALETTE.tertiary),
				quaternary: normalizeHex(palette.quaternary, DEFAULT_DARK_PALETTE.quaternary),
				accent: normalizeHex(palette.accent, DEFAULT_DARK_PALETTE.accent),
				logoPrimary: normalizeHex(palette.logoPrimary, palette.accent),
				logoSecondary: normalizeHex(palette.logoSecondary, DEFAULT_DARK_PALETTE.logoSecondary),
				textPrimary: normalizeHex(palette.textPrimary, palette.brightness === "light" ? "#111111" : "#ffffff"),
				brightness: palette.brightness === "light" ? "light" : "dark",
			};

			if (updatingStore && storeEdit) {
				const tags = tagsInput
					.split(/[,\s]+/)
					.map(s => s.replace(/^#/, "").trim())
					.filter(Boolean);
				const updatedItem = await updateStoreTheme(storeEdit.id, {
					name: trimmedName,
					description: description.trim(),
					version: trimmedVersion,
					tags,
					palette: cleanPalette,
					extraCss: extraCss.trim(),
				});
				if (initial?.editId) {
					const saved = await saveCustomTheme({
						id: initial.editId,
						name: trimmedName,
						description: description.trim(),
						author: author.trim() || "You",
						version: trimmedVersion,
						palette: cleanPalette,
						extraCss,
						storeId: storeEdit.id,
						storeSlug: storeEdit.slug ?? initial.storeSlug,
					});
					const shouldApply = !isStoreOnly || activeThemeId === saved.id.toLowerCase();
					if (shouldApply) {
						savedRef.current = true;
						await loadTheme(saved.id);
					} else {
						previewThemeCss(null);
					}
					window.dispatchEvent(new CustomEvent("themes-upd"));
					onSaved?.(saved);
				} else {
					previewThemeCss(null);
				}
				if (updatedItem) onStoreUpdated?.(updatedItem);
				onClose();
				return;
			}

			const saved = await saveCustomTheme({
				id: initial?.editId,
				name: trimmedName,
				description: description.trim(),
				author: author.trim() || "You",
				version: initial?.version || "1.0.0",
				palette: cleanPalette,
				extraCss,
				storeId: initial?.storeId,
				storeSlug: initial?.storeSlug,
			});
			savedRef.current = true;
			await loadTheme(saved.id);
			window.dispatchEvent(new CustomEvent("themes-upd"));
			onSaved?.(saved);
			onClose();
		} catch (err) {
			setError(err instanceof Error ? err.message : "Could not save theme.");
			setSaving(false);
		}
	};

	const { ref: closeRef, placeholder: closeAttrs } = useHolyAttr({ title: "Close", "aria-label": "Close theme creator" });
	const { ref: randomRef, placeholder: randomAttrs } = useHolyAttr({ title: "Generate random cohesive palette", "aria-label": "Randomize colors" });
	const { ref: autoRef, placeholder: autoAttrs } = useHolyAttr({
		title: "Compute matching panel, card, and text shades from the Background color",
		"aria-label": "Auto-balance surfaces from background",
	});
	const { ref: extraCssRef, placeholder: extraCssAttrs } = useHolyAttr({
		placeholder: "Optional extra CSS rules (e.g. custom scrollbar or font tweaks)",
		"aria-label": "Extra CSS",
	});

	const appDark = palette.brightness !== "light";
	const previewIsLight = palette.brightness === "light";
	const previewRing = previewIsLight ? "rgba(0,0,0,0.12)" : "rgba(255,255,255,0.11)";
	const previewTextSecondary = `${palette.textPrimary}a5`;
	const previewTextTertiary = `${palette.textPrimary}75`;
	const fieldClass = `w-full min-w-0 px-3 py-2 rounded-lg text-sm font-semibold text-(--text-primary) outline-none placeholder:text-(--text-tertiary) focus:ring-2 focus:ring-(--accent) duration-150 ${appDark ? "bg-[#ffffff10]" : "bg-[#00000010]"}`;

	const contrastLabel = contrast >= 7 ? "AAA" : contrast >= 4.5 ? "AA" : "Low";
	const contrastTone = contrast >= 7 ? "bg-emerald-500/20 text-emerald-400" : contrast >= 4.5 ? "bg-sky-500/20 text-sky-400" : "bg-amber-500/20 text-amber-400";

	return createPortal(
		<div
			role="dialog"
			aria-modal="true"
			onMouseDown={e => {
				if (e.target === e.currentTarget) onClose();
			}}
			className="fixed inset-0 z-[9999] flex items-center justify-center p-3 sm:p-5 bg-black/60 backdrop-blur-sm"
		>
			<form onSubmit={handleSave} className="flex flex-col w-full max-w-4xl max-h-[90vh] rounded-xl bg-(--secondary) text-(--text-primary) inset-shadow-(--inset-shadow-primary) shadow-2xl overflow-hidden">
				{/* Header */}
				<div className="flex items-center justify-between gap-3 px-5 py-4 border-b border-(--text-quaternary)/25 shrink-0">
					<div className="flex items-center gap-3 min-w-0">
						<div className="flex items-center justify-center size-10 rounded-lg bg-(--accent)/20 text-(--accent) shrink-0">
							<SwatchIcon className="size-5" />
						</div>
						<div className="min-w-0">
							<div className="flex items-center gap-2">
								<HolyText as="h2" text={isStoreOnly ? "Edit Published Theme" : editing ? "Edit Theme" : "Theme Creator"} className="text-lg font-bold text-(--text-primary)" />
								{updatingStore && (
									<span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wide bg-(--accent)/20 text-(--accent)">
										<CloudArrowUpIcon className="size-3" />
										<HolyText text="Web Store" />
									</span>
								)}
							</div>
							<HolyText as="p" text="Design custom surfaces, accents, and text with live preview." className="text-xs text-(--text-secondary)" />
						</div>
					</div>
					<div className="flex items-center gap-2 shrink-0">
						<button ref={randomRef} {...randomAttrs} type="button" onClick={handleRandomize} className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer duration-150 ${appDark ? "bg-[#ffffff12] hover:bg-[#ffffff20]" : "bg-[#00000012] hover:bg-[#00000020]"}`}>
							<SparklesIcon className="size-4 text-(--accent)" />
							<HolyText text="Randomize" />
						</button>
						<button ref={closeRef} {...closeAttrs} type="button" onClick={onClose} className="flex items-center justify-center size-8 rounded-lg text-(--text-secondary) hover:text-(--text-primary) hover:bg-(--text-primary)/10 cursor-pointer duration-150">
							<XMarkIcon className="size-5" />
						</button>
					</div>
				</div>

				{/* Body */}
				<div className="flex-1 overflow-y-auto p-5">
					<div className="grid grid-cols-1 lg:grid-cols-[1.15fr_0.85fr] gap-6 items-start">
						{/* Left Column: Controls */}
						<div className="flex flex-col gap-5 min-w-0">
							{/* Start from a Base */}
							{orderedBaseThemes.length > 0 && (
								<div className="flex flex-col gap-2">
									<HolyText as="span" text="Start from a Base" className="text-xs font-bold uppercase tracking-wider text-(--text-tertiary)" />
									<div className="flex flex-wrap gap-1.5">
										{orderedBaseThemes.map(theme => {
											const isSelected = selectedBaseId === theme.id;
											const isActiveTheme = theme.id.toLowerCase() === activeThemeId;
											return (
												<button
													key={theme.id}
													type="button"
													onClick={() => {
														setPalette({ ...theme.palette });
														setExtraCss(theme.extraCss ?? "");
														if (theme.extraCss) setShowAdvanced(true);
														setSelectedBaseId(theme.id);
													}}
													className={`flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs font-semibold cursor-pointer duration-150 ${
														isSelected ? "ring-1 ring-(--accent) bg-(--accent)/18 text-(--text-primary)" : appDark ? "bg-[#ffffff0e] hover:bg-[#ffffff1c]" : "bg-[#0000000e] hover:bg-[#0000001a]"
													}`}
												>
													<span className="size-3.5 rounded-full ring-1 ring-black/25 shrink-0" style={{ background: `linear-gradient(135deg, ${theme.palette.primary} 50%, ${theme.palette.accent} 50%)` }} />
													{/* Installed theme name is a data value. */}
													<span className="max-w-36 truncate">{theme.name}</span>
													{isActiveTheme && <HolyText as="span" text="Active" className="px-1.5 py-0.2 rounded-md text-[10px] font-bold bg-(--accent)/20 text-(--accent)" />}
												</button>
											);
										})}
									</div>
								</div>
							)}

							{/* Metadata */}
							<div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
								<label className="flex flex-col gap-1.5">
									<HolyText as="span" text="Theme Name" className="text-xs font-bold uppercase tracking-wider text-(--text-tertiary)" />
									<HolyInput placeholder="Midnight Neon" aria-label="Theme name" value={name} maxLength={40} required onChange={e => setName(e.target.value)} className={fieldClass} />
								</label>
								{isStoreOnly ? (
									<label className="flex flex-col gap-1.5">
										<HolyText as="span" text="Version" className="text-xs font-bold uppercase tracking-wider text-(--text-tertiary)" />
										<HolyInput placeholder="1.0.1" aria-label="Theme version" value={version} maxLength={16} required onChange={e => setVersion(e.target.value)} className={`${fieldClass} font-mono`} />
									</label>
								) : (
									<label className="flex flex-col gap-1.5">
										<HolyText as="span" text="Author" className="text-xs font-bold uppercase tracking-wider text-(--text-tertiary)" />
										<HolyInput placeholder="Your name" aria-label="Author" value={author} maxLength={32} onChange={e => setAuthor(e.target.value)} className={fieldClass} />
									</label>
								)}
								<label className="flex flex-col gap-1.5 sm:col-span-2">
									<HolyText as="span" text="Description" className="text-xs font-bold uppercase tracking-wider text-(--text-tertiary)" />
									<HolyInput placeholder="A short note about your theme" aria-label="Description" value={description} maxLength={160} onChange={e => setDescription(e.target.value)} className={fieldClass} />
								</label>
								{storeEdit && !isStoreOnly && (
									<label className={`flex items-center justify-between gap-3 px-3 py-2.5 rounded-lg sm:col-span-2 cursor-pointer select-none ${appDark ? "bg-[#ffffff0b]" : "bg-[#0000000d]"}`}>
										<div className="flex items-center gap-2 min-w-0">
											<CloudArrowUpIcon className="size-4 text-(--accent) shrink-0" />
											<div className="min-w-0">
												<HolyText as="span" text="Update Web Store listing" className="block text-xs font-bold text-(--text-primary)" />
												<HolyText as="span" text="Publish these edits to your live theme in the store too." className="block text-[11px] text-(--text-tertiary)" />
											</div>
										</div>
										<input type="checkbox" checked={syncToStore} onChange={e => setSyncToStore(e.target.checked)} className="sr-only" />
										<span className={`relative inline-block w-9 h-5 rounded-full shrink-0 transition-colors duration-200 ${syncToStore ? "bg-(--accent)" : appDark ? "bg-[#ffffff18]" : "bg-[#00000022]"}`}>
											<span className={`absolute left-0.5 top-0.5 size-4 rounded-full bg-white shadow transition-transform duration-200 ${syncToStore ? "translate-x-4" : ""}`} />
										</span>
									</label>
								)}
								{updatingStore && !isStoreOnly && (
									<label className="flex flex-col gap-1.5">
										<HolyText as="span" text="Version" className="text-xs font-bold uppercase tracking-wider text-(--text-tertiary)" />
										<HolyInput placeholder="1.0.1" aria-label="Theme version" value={version} maxLength={16} required onChange={e => setVersion(e.target.value)} className={`${fieldClass} font-mono`} />
									</label>
								)}
								{updatingStore && (
									<label className={`flex flex-col gap-1.5 ${isStoreOnly ? "sm:col-span-2" : ""}`}>
										<HolyText as="span" text="Store Tags (up to 4)" className="text-xs font-bold uppercase tracking-wider text-(--text-tertiary)" />
										<HolyInput placeholder="neon, cozy, pastel, minimal" aria-label="Store tags" value={tagsInput} maxLength={80} onChange={e => setTagsInput(e.target.value)} className={fieldClass} />
									</label>
								)}
							</div>

							{/* Brightness + Auto-balance */}
							<div className="flex flex-wrap items-center justify-between gap-2">
								<div className="flex items-center gap-2">
									<HolyText as="span" text="Mode" className="text-xs font-bold uppercase tracking-wider text-(--text-tertiary)" />
									<SlidingPillGroup value={palette.brightness} className={`flex p-1 rounded-lg gap-1 ${appDark ? "bg-[#ffffff10]" : "bg-[#00000012]"}`} thumbClassName="rounded-lg bg-(--accent)">
										<button
											type="button"
											data-pill-value="dark"
											onClick={() => setBrightness("dark")}
											className={`relative z-10 flex items-center gap-1.5 px-3 py-1 rounded-lg text-xs font-bold cursor-pointer duration-150 ${palette.brightness === "dark" ? "text-white" : "text-(--text-secondary) hover:text-(--text-primary)"}`}
										>
											<MoonIcon className="size-3.5" />
											<HolyText text="Dark" />
										</button>
										<button
											type="button"
											data-pill-value="light"
											onClick={() => setBrightness("light")}
											className={`relative z-10 flex items-center gap-1.5 px-3 py-1 rounded-lg text-xs font-bold cursor-pointer duration-150 ${palette.brightness === "light" ? "text-white" : "text-(--text-secondary) hover:text-(--text-primary)"}`}
										>
											<SunIcon className="size-3.5" />
											<HolyText text="Light" />
										</button>
									</SlidingPillGroup>
								</div>

								<button ref={autoRef} {...autoAttrs} type="button" onClick={handleAutoSurfaces} className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-(--accent) bg-(--accent)/12 hover:bg-(--accent)/22 cursor-pointer duration-150">
									<SparklesIcon className="size-3.5" />
									<HolyText text="Auto-balance surfaces" />
								</button>
							</div>

							{/* Surface Colors */}
							<div className="flex flex-col gap-2">
								<HolyText as="span" text="Surfaces" className="text-xs font-bold uppercase tracking-wider text-(--text-tertiary)" />
								<div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
									<ColorField label="Background" value={palette.primary} onChange={v => setColor("primary", v)} dark={appDark} />
									<ColorField label="Panels" value={palette.secondary} onChange={v => setColor("secondary", v)} dark={appDark} />
									<ColorField label="Cards & Inputs" value={palette.tertiary} onChange={v => setColor("tertiary", v)} dark={appDark} />
									<ColorField label="Elevated" value={palette.quaternary} onChange={v => setColor("quaternary", v)} dark={appDark} />
								</div>
							</div>

							{/* Accent & Brand */}
							<div className="flex flex-col gap-2">
								<HolyText as="span" text="Accent & Logo" className="text-xs font-bold uppercase tracking-wider text-(--text-tertiary)" />
								<div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
									<ColorField label="Accent" value={palette.accent} onChange={v => setColor("accent", v)} dark={appDark} />
									<ColorField label="Logo Start" value={palette.logoPrimary} onChange={v => setColor("logoPrimary", v)} dark={appDark} />
									<ColorField label="Logo End" value={palette.logoSecondary} onChange={v => setColor("logoSecondary", v)} dark={appDark} />
									<ColorField label="Text" value={palette.textPrimary} onChange={v => setColor("textPrimary", v)} dark={appDark} />
								</div>
								<div className="flex items-center justify-between text-xs px-1">
									<HolyText as="span" text="Text vs. Panel contrast" className="text-(--text-tertiary)" />
									<span className={`px-2 py-0.5 rounded-md font-bold ${contrastTone}`}>
										{/* Numeric ratio + WCAG level data value */}
										{contrast.toFixed(1)}:1 · {contrastLabel}
									</span>
								</div>
							</div>

							{/* Advanced CSS */}
							<div className="flex flex-col gap-2">
								<div className="flex items-center justify-between">
									<button type="button" onClick={() => setShowAdvanced(v => !v)} className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-(--text-tertiary) hover:text-(--text-primary) cursor-pointer duration-150">
										<CodeBracketIcon className="size-4" />
										<HolyText text="Advanced CSS" />
										<ChevronDownIcon className={`size-3.5 duration-200 ${showAdvanced ? "rotate-180" : ""}`} />
									</button>
									<button type="button" onClick={handleCopyCss} className="flex items-center gap-1 text-xs font-semibold text-(--text-secondary) hover:text-(--text-primary) cursor-pointer duration-150">
										{copiedCss ? <CheckIcon className="size-3.5 text-emerald-400" /> : <ClipboardDocumentIcon className="size-3.5" />}
										<HolyText text={copiedCss ? "Copied CSS" : "Copy CSS"} />
									</button>
								</div>
								{showAdvanced && <textarea ref={extraCssRef} {...extraCssAttrs} rows={4} spellCheck={false} value={extraCss} onChange={e => setExtraCss(e.target.value)} className={`${fieldClass} font-mono text-xs resize-y`} />}
							</div>
						</div>

						{/* Right Column: Live Interactive Preview */}
						<div className="flex flex-col gap-3 lg:sticky lg:top-0">
							<div className="flex items-center justify-between">
								<HolyText as="span" text="Live Preview" className="text-xs font-bold uppercase tracking-wider text-(--text-tertiary)" />
								<label className="flex items-center gap-2 cursor-pointer select-none">
									<EyeIcon className="size-3.5 text-(--accent)" />
									<HolyText as="span" text="Preview on app" className="text-xs font-semibold text-(--text-secondary)" />
									<input type="checkbox" checked={livePreview} onChange={() => setLivePreview(v => !v)} className="sr-only" />
									<span className={`relative inline-block w-9 h-5 rounded-full transition-colors duration-200 ${livePreview ? "bg-(--accent)" : appDark ? "bg-[#ffffff18]" : "bg-[#00000022]"}`}>
										<span className={`absolute left-0.5 top-0.5 size-4 rounded-full bg-white shadow transition-transform duration-200 ${livePreview ? "translate-x-4" : ""}`} />
									</span>
								</label>
							</div>

							{/* Full interactive mockup using draft palette colors directly */}
							<div className="rounded-xl p-3 flex flex-col gap-2.5 shadow-xl select-none" style={{ backgroundColor: palette.primary, boxShadow: `inset 0 0 0 1px ${previewRing}` }}>
								{/* Mock Topbar */}
								<div className="flex items-center gap-2 px-2.5 py-2 rounded-lg" style={{ backgroundColor: palette.secondary, boxShadow: `inset 0 0 0 1px ${previewRing}` }}>
									<span className="size-5 rounded-full shrink-0 flex items-center justify-center text-[10px] font-black text-white shadow-sm" style={{ background: `linear-gradient(135deg, ${palette.logoPrimary}, ${palette.logoSecondary})` }}>
										F
									</span>
									<div
										className="flex-1 flex items-center px-2.5 py-1 rounded-lg text-[11px] font-medium truncate"
										style={{
											backgroundColor: palette.tertiary,
											color: previewTextSecondary,
											boxShadow: `inset 0 0 0 1.5px ${palette.accent}`,
										}}
									>
										about:newtab
									</div>
									<span className="size-4 rounded-full shrink-0" style={{ backgroundColor: palette.quaternary }} />
								</div>

								{/* Mock Body + Sidebar */}
								<div className="grid grid-cols-[1fr_92px] gap-2.5">
									{/* Main Content Area */}
									<div className="rounded-lg p-3 flex flex-col gap-3" style={{ backgroundColor: palette.secondary, boxShadow: `inset 0 0 0 1px ${previewRing}` }}>
										<div className="flex flex-col gap-1">
											<span className="text-sm font-bold truncate" style={{ color: palette.textPrimary }}>
												{name.trim() || "Untitled Theme"}
											</span>
											<span className="text-[11px] leading-snug line-clamp-2" style={{ color: previewTextSecondary }}>
												{description.trim() || "Preview how cards, buttons, and tabs feel in your palette."}
											</span>
										</div>

										{/* Mini tiles */}
										<div className="grid grid-cols-3 gap-1.5">
											{[palette.accent, palette.logoPrimary, palette.logoSecondary].map((c, idx) => (
												<div key={idx} className="h-10 rounded-lg p-1.5 flex items-end" style={{ backgroundColor: palette.tertiary }}>
													<span className="size-3.5 rounded-md" style={{ backgroundColor: c }} />
												</div>
											))}
										</div>

										{/* Controls row */}
										<div className="flex items-center justify-between gap-2 pt-1">
											<div className="flex items-center gap-1.5">
												<span className="px-2.5 py-1 rounded-lg text-[11px] font-bold text-white" style={{ backgroundColor: palette.accent }}>
													<HolyText text="Apply" />
												</span>
												<span className="px-2.5 py-1 rounded-lg text-[11px] font-semibold" style={{ backgroundColor: palette.tertiary, color: palette.textPrimary }}>
													<HolyText text="Cancel" />
												</span>
											</div>
											{/* Mini switch */}
											<span className="relative inline-block w-8 h-4 rounded-full" style={{ backgroundColor: palette.accent }}>
												<span className="absolute right-0.5 top-0.5 size-3 rounded-full bg-white" />
											</span>
										</div>
									</div>

									{/* Mock Right Tabs Panel (matches Fracital's real tab pills: --accent-opaque active, muted inactive) */}
									<div className="rounded-lg p-2 flex flex-col gap-1.5" style={{ backgroundColor: palette.secondary, boxShadow: `inset 0 0 0 1px ${previewRing}` }}>
										{/* Active tab */}
										<div className="flex items-center gap-1.5 px-2 py-1.5 rounded-lg" style={{ backgroundColor: `${palette.accent}a5`, color: palette.textPrimary }}>
											<span className="size-2 rounded-full shrink-0 bg-white/85" />
											<span className="h-1.5 flex-1 rounded-full bg-white/85" />
										</div>
										{/* Inactive tab 1 */}
										<div className="flex items-center gap-1.5 px-2 py-1.5 rounded-lg" style={{ backgroundColor: previewIsLight ? "rgba(0,0,0,0.12)" : "rgba(255,255,255,0.08)" }}>
											<span className="size-2 rounded-full shrink-0" style={{ backgroundColor: previewTextTertiary }} />
											<span className="h-1.5 w-8 rounded-full" style={{ backgroundColor: previewTextTertiary }} />
										</div>
										{/* Inactive tab 2 */}
										<div className="flex items-center gap-1.5 px-2 py-1.5 rounded-lg" style={{ backgroundColor: previewIsLight ? "rgba(0,0,0,0.12)" : "rgba(255,255,255,0.08)" }}>
											<span className="size-2 rounded-full shrink-0" style={{ backgroundColor: previewTextTertiary }} />
											<span className="h-1.5 w-6 rounded-full" style={{ backgroundColor: previewTextTertiary }} />
										</div>

										{/* Mini Player bar */}
										<div className="mt-auto rounded-lg p-1.5 flex flex-col gap-1" style={{ backgroundColor: palette.quaternary }}>
											<span className="h-1.5 w-10 rounded-full" style={{ backgroundColor: palette.textPrimary, opacity: 0.8 }} />
											<div className="h-1 w-full rounded-full overflow-hidden" style={{ backgroundColor: palette.primary }}>
												<div className="h-full w-3/5 rounded-full" style={{ backgroundColor: palette.accent }} />
											</div>
										</div>
									</div>
								</div>
							</div>

							{/* Full Palette Strip */}
							<div className="flex flex-col gap-1.5">
								<HolyRich as="span" className="text-[11px] text-(--text-tertiary)">
									Palette swatches (<HolyDynamic>{palette.brightness}</HolyDynamic>)
								</HolyRich>
								<div className="grid grid-cols-8 gap-1.5">
									{[palette.primary, palette.secondary, palette.tertiary, palette.quaternary, palette.accent, palette.logoPrimary, palette.logoSecondary, palette.textPrimary].map((hex, i) => (
										<div key={`${hex}-${i}`} className="h-6 rounded-lg ring-1 ring-black/25" style={{ backgroundColor: hex }} />
									))}
								</div>
							</div>
						</div>
					</div>
				</div>

				{/* Footer */}
				<div className="flex items-center justify-between gap-3 px-5 py-3.5 border-t border-(--text-quaternary)/25 shrink-0">
					<div className="min-w-0">
						{error ? (
							<span className="text-xs font-semibold text-red-400">{error}</span>
						) : (
							<HolyText as="span" text={updatingStore ? (initial?.editId ? "Updates both your local theme and Web Store listing." : "Updates your published Web Store theme live.") : "Saved locally in your /themes folder."} className="text-xs text-(--text-tertiary)" />
						)}
					</div>
					<div className="flex items-center gap-2 shrink-0">
						<button type="button" onClick={onClose} className="px-4 py-2 rounded-lg text-sm font-semibold text-(--text-secondary) hover:text-(--text-primary) hover:bg-(--text-primary)/10 cursor-pointer duration-150">
							<HolyText text="Cancel" />
						</button>
						<button type="submit" disabled={!name.trim() || saving} className="px-4 py-2 rounded-lg text-sm font-bold bg-(--accent) text-white hover:brightness-110 disabled:opacity-40 cursor-pointer disabled:cursor-default duration-150">
							<HolyText text={saving ? "Saving..." : updatingStore ? "Update Store Theme" : editing ? "Save Changes" : "Save & Apply"} />
						</button>
					</div>
				</div>
			</form>
		</div>,
		portalTarget(),
	);
};

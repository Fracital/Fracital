import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
	CheckIcon,
	CodeBracketIcon,
	GlobeAltIcon,
	PaintBrushIcon,
	PlusIcon,
	PuzzlePieceIcon,
	ShieldExclamationIcon,
	SparklesIcon,
	XMarkIcon,
} from "@heroicons/react/24/solid";
import { saveUserExtension, type UserExtensionRecord } from "../extensions/userExtensions";
import { portalTarget } from "../libs/cloak";
import { useHolyAttr } from "../libs/holy-attr";
import { openInStudio } from "../libs/studioNav";
import type { ExtensionRunAt } from "../libs/storeApi";
import { useSettingsStore } from "../store";
import { HolyInput } from "./common/HolyAttr";
import { HolyDynamic, HolyRich } from "./common/HolyRich";
import { HolyText } from "./common/HolyText";
import { SlidingPillGroup } from "./common/SlidingPillGroup";

export interface ExtensionCreatorDraft {
	/** Present only when editing an existing local extension in place. */
	editId?: string;
	name: string;
	description: string;
	author: string;
	version: string;
	matches: string[];
	css?: string;
	js?: string;
	blockRules?: string[];
	runAt?: ExtensionRunAt;
	accentColor?: string;
}

interface ExtensionCreatorProps {
	initial?: ExtensionCreatorDraft | null;
	onClose: () => void;
	onSaved: (saved: UserExtensionRecord) => void;
}

const ACCENT_SWATCHES = ["#fb74fe", "#a78bfa", "#38bdf8", "#34d399", "#fbbf24", "#fb7185", "#f97316", "#60a5fa"] as const;
const QUICK_SITES = ["*", "youtube.com", "*.reddit.com", "github.com", "wikipedia.org"] as const;

const CSS_SNIPPET = `/* Smooth scrolling and subtle custom focus ring */\nhtml {\n\tscroll-behavior: smooth;\n}\n`;
const JS_SNIPPET = `// Runs inside matching proxied pages\nconsole.log("Extension active on", location.hostname);\n`;
const BLOCK_SNIPPET = `*://*.doubleclick.net/*\n*://*.google-analytics.com/*`;

export const ExtensionCreator = ({ initial, onClose, onSaved }: ExtensionCreatorProps) => {
	const dark = useSettingsStore(s => s.settings.brightness !== "light");
	const editing = Boolean(initial?.editId);

	const [name, setName] = useState(initial?.name ?? "");
	const [description, setDescription] = useState(initial?.description ?? "");
	const [author, setAuthor] = useState(initial?.author ?? "You");
	const [version, setVersion] = useState(initial?.version ?? "1.0.0");
	const [accentColor, setAccentColor] = useState(initial?.accentColor ?? "#fb74fe");
	const [matches, setMatches] = useState<string[]>(initial?.matches?.length ? initial.matches : ["*"]);
	const [siteInput, setSiteInput] = useState("");
	const [css, setCss] = useState(initial?.css ?? "");
	const [js, setJs] = useState(initial?.js ?? "");
	const [blockText, setBlockText] = useState((initial?.blockRules ?? []).join("\n"));
	const [runAt, setRunAt] = useState<ExtensionRunAt>(initial?.runAt ?? "document-end");
	const [tab, setTab] = useState<"css" | "js" | "block">(() => (initial?.js && !initial?.css ? "js" : initial?.blockRules?.length && !initial?.css ? "block" : "css"));
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") onClose();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [onClose]);

	const blockRules = blockText
		.split(/\r?\n/)
		.map(s => s.trim())
		.filter(s => s.length >= 3 && !s.startsWith("#"));

	const addMatch = (raw: string) => {
		const clean = raw.trim().replace(/\s+/g, "");
		if (!clean) return;
		if (matches.some(m => m.toLowerCase() === clean.toLowerCase())) {
			setSiteInput("");
			return;
		}
		if (clean === "*") {
			setMatches(["*"]);
		} else {
			setMatches(prev => [...prev.filter(m => m !== "*"), clean].slice(0, 20));
		}
		setSiteInput("");
	};

	const removeMatch = (target: string) => {
		const next = matches.filter(m => m !== target);
		setMatches(next.length ? next : ["*"]);
	};

	const handleSave = async (e: React.FormEvent) => {
		e.preventDefault();
		if (saving) return;
		const trimmedName = name.trim();
		if (trimmedName.length < 2) {
			setError("Name must be at least 2 characters.");
			return;
		}
		if (!/^\d+\.\d+\.\d+$/.test(version.trim())) {
			setError("Version must follow X.Y.Z format (for example 1.0.0).");
			return;
		}
		if (!css.trim() && !js.trim() && blockRules.length === 0) {
			setError("Add custom CSS, a userscript, or at least one URL block rule.");
			return;
		}

		setSaving(true);
		setError(null);
		try {
			const saved = await saveUserExtension({
				id: initial?.editId,
				name: trimmedName,
				description: description.trim(),
				author: author.trim() || "You",
				version: version.trim(),
				matches,
				css: css.trim() || undefined,
				js: js.trim() || undefined,
				blockRules,
				runAt,
				accentColor,
			});
			onSaved(saved);
			onClose();
		} catch (err) {
			setError(err instanceof Error ? err.message : "Could not save extension.");
			setSaving(false);
		}
	};

	const { ref: closeRef, placeholder: closeAttrs } = useHolyAttr({ title: "Close", "aria-label": "Close extension creator" });
	const { ref: cssRef, placeholder: cssAttrs } = useHolyAttr({
		placeholder: "/* CSS injected into matching proxied pages */\nbody { ... }",
		"aria-label": "Custom CSS",
	});
	const { ref: jsRef, placeholder: jsAttrs } = useHolyAttr({
		placeholder: "// JavaScript executed inside matching proxied pages\n",
		"aria-label": "Userscript JavaScript",
	});
	const { ref: blockRef, placeholder: blockAttrs } = useHolyAttr({
		placeholder: "One URL pattern per line, e.g.\n*://*.doubleclick.net/*\nanalytics.example.com",
		"aria-label": "URL block rules",
	});
	const { ref: colorRef, placeholder: colorAttrs } = useHolyAttr({ title: "Pick custom icon color", "aria-label": "Pick custom icon color" });

	const fieldClass = `w-full min-w-0 px-3 py-2 rounded-lg text-sm font-semibold text-(--text-primary) outline-none placeholder:text-(--text-tertiary) focus:ring-2 focus:ring-(--accent) duration-150 ${
		dark ? "bg-[#ffffff10]" : "bg-[#00000010]"
	}`;
	const codeAreaClass = `w-full min-h-48 px-3 py-2.5 rounded-lg font-mono text-xs leading-relaxed text-(--text-primary) outline-none placeholder:text-(--text-tertiary) focus:ring-2 focus:ring-(--accent) resize-y ${
		dark ? "bg-[#00000040]" : "bg-[#0000000e]"
	}`;

	return createPortal(
		<div
			role="dialog"
			aria-modal="true"
			onMouseDown={e => {
				if (e.target === e.currentTarget) onClose();
			}}
			className="fixed inset-0 z-[9999] flex items-center justify-center p-3 sm:p-5 bg-black/60 backdrop-blur-sm"
		>
			<form
				onSubmit={handleSave}
				className="flex flex-col w-full max-w-3xl max-h-[90vh] rounded-xl bg-(--secondary) text-(--text-primary) inset-shadow-(--inset-shadow-primary) shadow-2xl overflow-hidden"
			>
				{/* Header */}
				<div className="flex items-center justify-between gap-3 px-5 py-4 border-b border-(--text-quaternary)/25 shrink-0">
					<div className="flex items-center gap-3 min-w-0">
						<div className="flex items-center justify-center size-10 rounded-lg text-white shrink-0 shadow-sm" style={{ backgroundColor: accentColor }}>
							<PuzzlePieceIcon className="size-5" />
						</div>
						<div className="min-w-0">
							<HolyText as="h2" text={editing ? "Edit Extension" : "Extension Creator"} className="text-lg font-bold text-(--text-primary)" />
							<HolyText as="p" text="Add custom site styles, userscripts, or URL block rules for proxied pages." className="text-xs text-(--text-secondary)" />
						</div>
					</div>
					<button
						ref={closeRef}
						{...closeAttrs}
						type="button"
						onClick={onClose}
						className="flex items-center justify-center size-8 rounded-lg text-(--text-secondary) hover:text-(--text-primary) hover:bg-(--text-primary)/10 cursor-pointer duration-150 shrink-0"
					>
						<XMarkIcon className="size-5" />
					</button>
				</div>

				{/* Body */}
				<div className="flex-1 overflow-y-auto p-5 flex flex-col gap-5">
					{/* Metadata */}
					<div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
						<label className="flex flex-col gap-1.5 sm:col-span-2">
							<HolyText as="span" text="Extension Name" className="text-xs font-bold uppercase tracking-wider text-(--text-tertiary)" />
							<HolyInput
								placeholder="Focus Mode for YouTube"
								aria-label="Extension name"
								value={name}
								maxLength={40}
								required
								onChange={e => setName(e.target.value)}
								className={fieldClass}
							/>
						</label>
						<label className="flex flex-col gap-1.5">
							<HolyText as="span" text="Version" className="text-xs font-bold uppercase tracking-wider text-(--text-tertiary)" />
							<HolyInput
								placeholder="1.0.0"
								aria-label="Version"
								value={version}
								maxLength={16}
								onChange={e => setVersion(e.target.value)}
								className={`${fieldClass} font-mono`}
							/>
						</label>
						<label className="flex flex-col gap-1.5">
							<HolyText as="span" text="Author" className="text-xs font-bold uppercase tracking-wider text-(--text-tertiary)" />
							<HolyInput
								placeholder="Your name"
								aria-label="Author"
								value={author}
								maxLength={32}
								onChange={e => setAuthor(e.target.value)}
								className={fieldClass}
							/>
						</label>
						<label className="flex flex-col gap-1.5 sm:col-span-2">
							<HolyText as="span" text="Description" className="text-xs font-bold uppercase tracking-wider text-(--text-tertiary)" />
							<HolyInput
								placeholder="What does this extension do on matching sites?"
								aria-label="Description"
								value={description}
								maxLength={160}
								onChange={e => setDescription(e.target.value)}
								className={fieldClass}
							/>
						</label>
					</div>

					{/* Accent Color */}
					<div className="flex flex-wrap items-center gap-2">
						<HolyText as="span" text="Badge Color" className="text-xs font-bold uppercase tracking-wider text-(--text-tertiary) mr-1" />
						{ACCENT_SWATCHES.map(hex => (
							<button
								key={hex}
								type="button"
								onClick={() => setAccentColor(hex)}
								className={`size-6 rounded-full cursor-pointer duration-150 ${accentColor.toLowerCase() === hex ? "ring-2 ring-white scale-110" : "ring-1 ring-black/25 opacity-85 hover:opacity-100"}`}
								style={{ backgroundColor: hex }}
							/>
						))}
						<label
							ref={colorRef}
							{...colorAttrs}
							className="relative size-6 rounded-full cursor-pointer ring-1 ring-white/30 overflow-hidden"
							style={{ background: "conic-gradient(#fb74fe, #38bdf8, #34d399, #fbbf24, #fb7185, #fb74fe)" }}
						>
							<input type="color" value={accentColor} onChange={e => setAccentColor(e.target.value)} className="absolute inset-0 opacity-0 cursor-pointer" />
						</label>
					</div>

					{/* Target Sites */}
					<div className="flex flex-col gap-2">
						<div className="flex items-center gap-1.5">
							<GlobeAltIcon className="size-4 text-(--text-tertiary)" />
							<HolyText as="span" text="Target Sites" className="text-xs font-bold uppercase tracking-wider text-(--text-tertiary)" />
						</div>
						<div className="flex flex-wrap gap-1.5">
							{matches.map(site => (
								<span key={site} className={`flex items-center gap-1.5 pl-2.5 pr-1.5 py-1 rounded-full text-xs font-mono font-semibold ${dark ? "bg-[#ffffff14]" : "bg-[#00000012]"}`}>
									{site === "*" ? <HolyText text="All sites (*)" /> : site}
									<button
										type="button"
										onClick={() => removeMatch(site)}
										className="p-0.5 rounded-full text-(--text-tertiary) hover:text-(--text-primary) cursor-pointer"
									>
										<XMarkIcon className="size-3" />
									</button>
								</span>
							))}
						</div>
						<div className="flex flex-wrap items-center gap-2">
							<div className="flex items-center gap-1.5 flex-1 min-w-52">
								<HolyInput
									placeholder="youtube.com, *.reddit.com, or *"
									aria-label="Add target site"
									value={siteInput}
									onChange={e => setSiteInput(e.target.value)}
									onKeyDown={e => {
										if (e.key === "Enter") {
											e.preventDefault();
											addMatch(siteInput);
										}
									}}
									className={`${fieldClass} font-mono text-xs`}
								/>
								<button
									type="button"
									onClick={() => addMatch(siteInput)}
									disabled={!siteInput.trim()}
									className="flex items-center gap-1 px-3 py-2 rounded-lg text-xs font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer disabled:opacity-40 shrink-0"
								>
									<PlusIcon className="size-3.5" />
									<HolyText text="Add" />
								</button>
							</div>
							<div className="flex flex-wrap items-center gap-1">
								{QUICK_SITES.map(site => (
									<button
										key={site}
										type="button"
										onClick={() => addMatch(site)}
										className={`px-2 py-1 rounded-lg text-[11px] font-mono font-semibold cursor-pointer duration-150 ${
											dark ? "bg-[#ffffff0d] hover:bg-[#ffffff1a] text-(--text-secondary)" : "bg-[#0000000d] hover:bg-[#00000018] text-(--text-secondary)"
										}`}
									>
										{site === "*" ? "*" : site}
									</button>
								))}
							</div>
						</div>
					</div>

					{/* Capabilities Tabs */}
					<div className="flex flex-col gap-2.5">
						<div className="flex flex-wrap items-center justify-between gap-2">
							<SlidingPillGroup
								value={tab}
								watchKey={`${css.trim().length > 0}-${js.trim().length > 0}-${blockRules.length}`}
								className={`flex p-1 rounded-lg gap-1 ${dark ? "bg-[#ffffff10]" : "bg-[#00000010]"}`}
								thumbClassName="rounded-lg bg-(--accent)"
							>
								<button
									type="button"
									data-pill-value="css"
									onClick={() => setTab("css")}
									className={`relative z-10 flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer duration-150 ${
										tab === "css" ? "text-white" : "text-(--text-secondary) hover:text-(--text-primary)"
									}`}
								>
									<PaintBrushIcon className="size-3.5" />
									<HolyText text="Site CSS" />
									{css.trim() && <span className={`size-1.5 rounded-full ${tab === "css" ? "bg-white" : "bg-(--accent)"}`} />}
								</button>
								<button
									type="button"
									data-pill-value="js"
									onClick={() => setTab("js")}
									className={`relative z-10 flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer duration-150 ${
										tab === "js" ? "text-white" : "text-(--text-secondary) hover:text-(--text-primary)"
									}`}
								>
									<CodeBracketIcon className="size-3.5" />
									<HolyText text="Userscript (JS)" />
									{js.trim() && <span className={`size-1.5 rounded-full ${tab === "js" ? "bg-white" : "bg-(--accent)"}`} />}
								</button>
								<button
									type="button"
									data-pill-value="block"
									onClick={() => setTab("block")}
									className={`relative z-10 flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer duration-150 ${
										tab === "block" ? "text-white" : "text-(--text-secondary) hover:text-(--text-primary)"
									}`}
								>
									<ShieldExclamationIcon className="size-3.5" />
									<HolyText text="Block Rules" />
									{blockRules.length > 0 && (
										<span className={`px-1.5 rounded-md text-[10px] font-bold ${tab === "block" ? "bg-white/25 text-white" : "bg-(--accent)/20 text-(--accent)"}`}>
											{blockRules.length}
										</span>
									)}
								</button>
							</SlidingPillGroup>

							<button
								type="button"
								onClick={() => {
									if (tab === "css") setCss(prev => (prev.trim() ? prev : CSS_SNIPPET));
									else if (tab === "js") setJs(prev => (prev.trim() ? prev : JS_SNIPPET));
									else setBlockText(prev => (prev.trim() ? prev : BLOCK_SNIPPET));
								}}
								className="flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold text-(--accent) bg-(--accent)/12 hover:bg-(--accent)/22 cursor-pointer duration-150"
							>
								<SparklesIcon className="size-3.5" />
								<HolyText text="Insert Example" />
							</button>
						</div>

						{tab === "css" && (
							<div className="flex flex-col gap-1.5">
								<textarea ref={cssRef} {...cssAttrs} value={css} onChange={e => setCss(e.target.value)} maxLength={16000} spellCheck={false} className={codeAreaClass} />
								<div className="flex items-center justify-between text-[11px] text-(--text-tertiary)">
									<HolyText text="Injected into matching proxied pages only. @import and script tags are disallowed." />
									<span className="font-mono">{css.length.toLocaleString()} / 16,000</span>
								</div>
							</div>
						)}

						{tab === "js" && (
							<div className="flex flex-col gap-2">
								<div className="flex flex-wrap items-center justify-between gap-2">
									<HolyText text="Runs inside the proxied page's document, wrapped in an isolated try/catch." className="text-xs text-(--text-secondary)" />
									<div className="flex items-center gap-1.5">
										<HolyText as="span" text="Run at:" className="text-xs font-semibold text-(--text-tertiary)" />
										<SlidingPillGroup
											value={runAt}
											className={`flex p-0.5 rounded-lg gap-0.5 ${dark ? "bg-[#ffffff10]" : "bg-[#00000010]"}`}
											thumbClassName="rounded-md bg-(--accent)"
										>
											{(
												[
													["document-end", "Document End"],
													["document-start", "Document Start"],
												] as const
											).map(([val, label]) => (
												<button
													key={val}
													type="button"
													data-pill-value={val}
													onClick={() => setRunAt(val)}
													className={`relative z-10 px-2 py-0.5 rounded-md text-[11px] font-bold cursor-pointer duration-150 ${
														runAt === val ? "text-white" : "text-(--text-secondary) hover:text-(--text-primary)"
													}`}
												>
													<HolyText text={label} />
												</button>
											))}
										</SlidingPillGroup>
									</div>
								</div>
								<textarea ref={jsRef} {...jsAttrs} value={js} onChange={e => setJs(e.target.value)} maxLength={24000} spellCheck={false} className={codeAreaClass} />
								<div className="flex items-center justify-end text-[11px] text-(--text-tertiary) font-mono">{js.length.toLocaleString()} / 24,000</div>
							</div>
						)}

						{tab === "block" && (
							<div className="flex flex-col gap-1.5">
								<textarea ref={blockRef} {...blockAttrs} value={blockText} onChange={e => setBlockText(e.target.value)} spellCheck={false} className={codeAreaClass} />
								<div className="flex items-center justify-between text-[11px] text-(--text-tertiary)">
									<HolyText text="Blocks matching requests in proxied tabs. Lines starting with # are comments." />
									<HolyRich as="span" className="font-mono">
										<HolyDynamic>{blockRules.length}</HolyDynamic> / 50 rules
									</HolyRich>
								</div>
							</div>
						)}
					</div>

					{error && <div className="px-3.5 py-2.5 rounded-lg bg-red-500/15 border border-red-500/30 text-xs font-semibold text-red-300">{error}</div>}
				</div>

				{/* Footer */}
				<div className="flex items-center justify-between gap-2 px-5 py-3.5 border-t border-(--text-quaternary)/25 shrink-0">
					<button
						type="button"
						onClick={() => {
							onClose();
							openInStudio(initial?.editId ? { extId: initial.editId } : { newExt: true });
						}}
						className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-bold text-(--accent) bg-(--accent)/12 hover:bg-(--accent)/22 cursor-pointer duration-150"
					>
						<CodeBracketIcon className="size-4" />
						<HolyText text="Open in Studio" />
					</button>
					<div className="flex items-center gap-2">
						<button
							type="button"
							onClick={onClose}
							className={`px-4 py-2 rounded-lg text-sm font-semibold cursor-pointer duration-150 ${
								dark ? "bg-[#ffffff10] hover:bg-[#ffffff1c] text-(--text-secondary)" : "bg-[#00000010] hover:bg-[#0000001c] text-(--text-secondary)"
							}`}
						>
							<HolyText text="Cancel" />
						</button>
						<button
							type="submit"
							disabled={saving || name.trim().length < 2}
							className="flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer duration-150 disabled:opacity-50"
						>
							<CheckIcon className="size-4" />
							<HolyText text={saving ? "Saving…" : editing ? "Save Changes" : "Save Extension"} />
						</button>
					</div>
				</div>
			</form>
		</div>,
		portalTarget(),
	);
};

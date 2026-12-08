import {
	ArrowDownTrayIcon,
	ArrowUturnLeftIcon,
	CheckCircleIcon,
	CloudArrowUpIcon,
	ClipboardDocumentIcon,
	ExclamationTriangleIcon,
	FolderOpenIcon,
	GlobeAltIcon,
	PlusIcon,
	PuzzlePieceIcon,
	XMarkIcon,
} from "@heroicons/react/24/solid";
import { useState } from "react";
import { HolyDynamic, HolyRich } from "../../components/common/HolyRich";
import { HolyText } from "../../components/common/HolyText";
import { SlidingPillGroup } from "../../components/common/SlidingPillGroup";
import { matchesAnySite, matchesBlockRule } from "../../extensions/userExtensions";
import { useHolyAttr } from "../../libs/holy-attr";
import {
	EXT_ACCENT_SWATCHES,
	EXT_QUICK_SITES,
	formatFileSize,
	parseBlockRulesText,
	type StudioExtensionDraft,
	type StudioTab,
} from "./types";

interface StudioInspectorProps {
	dark: boolean;
	activeTab: StudioTab | null;
	activeExtDraft: StudioExtensionDraft | null;
	saving: boolean;
	sharing: boolean;
	onUpdateExtDraft: (patch: Partial<StudioExtensionDraft>) => void;
	onSaveExt: () => void;
	onExportExt: () => void;
	onShareExt: () => void;
	onOpenFileAsExt?: (extId: string) => void;
	onRevealInFiles: (path: string) => void;
	onRevertFile: (tabId: string) => void;
	onDownloadFile: (tab: Extract<StudioTab, { kind: "file" }>) => void;
}

export const StudioInspector = ({
	dark,
	activeTab,
	activeExtDraft,
	saving,
	sharing,
	onUpdateExtDraft,
	onSaveExt,
	onExportExt,
	onShareExt,
	onOpenFileAsExt,
	onRevealInFiles,
	onRevertFile,
	onDownloadFile,
}: StudioInspectorProps) => {
	const [siteInput, setSiteInput] = useState("");
	const [testUrl, setTestUrl] = useState("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
	const [copiedPath, setCopiedPath] = useState(false);

	const { ref: siteInputRef, placeholder: siteInputAttrs } = useHolyAttr({ placeholder: "youtube.com or *", "aria-label": "Add target site" });
	const { ref: testUrlRef, placeholder: testUrlAttrs } = useHolyAttr({ placeholder: "https://example.com/page", "aria-label": "Test URL against site patterns" });
	const { ref: nameRef, placeholder: nameAttrs } = useHolyAttr({ placeholder: "Extension name", "aria-label": "Extension name" });
	const { ref: descRef, placeholder: descAttrs } = useHolyAttr({ placeholder: "Short description…", "aria-label": "Description" });
	const { ref: authorRef, placeholder: authorAttrs } = useHolyAttr({ placeholder: "Author", "aria-label": "Author" });
	const { ref: verRef, placeholder: verAttrs } = useHolyAttr({ placeholder: "1.0.0", "aria-label": "Version" });

	const border = dark ? "border-[#ffffff12]" : "border-[#00000014]";
	const card = dark ? "bg-[#ffffff07] border-[#ffffff10]" : "bg-[#00000006] border-[#00000012]";
	const inputCls = `w-full min-w-0 px-2.5 py-1.5 rounded-lg text-xs font-medium text-(--text-primary) outline-none focus:ring-1 focus:ring-(--accent) ${
		dark ? "bg-[#ffffff0d]" : "bg-[#0000000d]"
	}`;
	const ghostBtn = `w-full flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold cursor-pointer duration-150 ${
		dark ? "bg-[#ffffff10] hover:bg-[#ffffff1c] text-(--text-primary)" : "bg-[#00000010] hover:bg-[#0000001c] text-(--text-primary)"
	}`;

	if (!activeTab) {
		return (
			<aside className={`flex flex-col w-64 shrink-0 h-full min-h-0 border-l ${border} bg-(--secondary) p-3.5`}>
				<HolyText as="div" text="Inspector" className="text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary) mb-3" />
				<HolyText as="p" text="Open a file or extension project to inspect metadata, test URL patterns, and hot-reload changes." className="text-xs text-(--text-tertiary) leading-relaxed" />
			</aside>
		);
	}

	if (activeTab.kind === "ext" && activeExtDraft) {
		const blockRules = parseBlockRulesText(activeExtDraft.blockText);
		const normalizedTestUrl = testUrl.trim() ? (testUrl.includes("://") ? testUrl.trim() : `https://${testUrl.trim()}`) : "";
		const siteMatched = normalizedTestUrl ? matchesAnySite(normalizedTestUrl, activeExtDraft.matches) : false;
		const matchedBlockCount = normalizedTestUrl ? blockRules.filter(r => matchesBlockRule(normalizedTestUrl, r)).length : 0;

		const issues: string[] = [];
		if (activeExtDraft.name.trim().length < 2) issues.push("Name must be at least 2 characters.");
		if (!/^\d+\.\d+\.\d+$/.test(activeExtDraft.version.trim())) issues.push("Version must use X.Y.Z format.");
		if (!activeExtDraft.css.trim() && !activeExtDraft.js.trim() && blockRules.length === 0) issues.push("Add CSS, JS, or a block rule.");
		if (/@import\b|<\/?script\b/i.test(activeExtDraft.css)) issues.push("CSS cannot contain @import or <script>.");
		if (activeExtDraft.css.length > 16000) issues.push("CSS exceeds 16,000 char limit.");
		if (activeExtDraft.js.length > 24000) issues.push("JS exceeds 24,000 char limit.");
		if (blockRules.length > 50) issues.push("Maximum 50 block rules allowed.");

		const addMatch = (raw: string) => {
			const clean = raw.trim().replace(/\s+/g, "");
			if (!clean) return;
			if (activeExtDraft.matches.some(m => m.toLowerCase() === clean.toLowerCase())) {
				setSiteInput("");
				return;
			}
			const next = clean === "*" ? ["*"] : [...activeExtDraft.matches.filter(m => m !== "*"), clean].slice(0, 20);
			onUpdateExtDraft({ matches: next, manifestRaw: undefined, dirty: true });
			setSiteInput("");
		};

		const removeMatch = (target: string) => {
			const next = activeExtDraft.matches.filter(m => m !== target);
			onUpdateExtDraft({ matches: next.length ? next : ["*"], manifestRaw: undefined, dirty: true });
		};

		return (
			<aside className={`flex flex-col w-68 shrink-0 h-full min-h-0 border-l ${border} bg-(--secondary)`}>
				<div className={`flex items-center justify-between gap-2 px-3.5 py-2.5 border-b ${border} shrink-0`}>
					<HolyText as="span" text="Extension Inspector" className="text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary)" />
					<button
						type="button"
						onClick={() => onUpdateExtDraft({ enabled: !activeExtDraft.enabled, manifestRaw: undefined, dirty: true })}
						className={`px-2 py-0.5 rounded-full text-[10px] font-bold cursor-pointer ${
							activeExtDraft.enabled ? "bg-emerald-500/20 text-emerald-400" : "bg-(--tertiary) text-(--text-tertiary)"
						}`}
					>
						<HolyText text={activeExtDraft.enabled ? "Enabled" : "Disabled"} />
					</button>
				</div>

				<div className="flex-1 min-h-0 overflow-y-auto p-3.5 space-y-4 [scrollbar-width:thin]">
					{/* Identity */}
					<div className="space-y-2">
						<input ref={nameRef} {...nameAttrs} type="text" value={activeExtDraft.name} maxLength={40} onChange={e => onUpdateExtDraft({ name: e.target.value, manifestRaw: undefined, dirty: true })} className={`${inputCls} font-bold`} />
						<div className="grid grid-cols-2 gap-1.5">
							<input ref={authorRef} {...authorAttrs} type="text" value={activeExtDraft.author} maxLength={32} onChange={e => onUpdateExtDraft({ author: e.target.value, manifestRaw: undefined, dirty: true })} className={inputCls} />
							<input ref={verRef} {...verAttrs} type="text" value={activeExtDraft.version} maxLength={16} onChange={e => onUpdateExtDraft({ version: e.target.value, manifestRaw: undefined, dirty: true })} className={`${inputCls} font-mono`} />
						</div>
						<input ref={descRef} {...descAttrs} type="text" value={activeExtDraft.description} maxLength={160} onChange={e => onUpdateExtDraft({ description: e.target.value, manifestRaw: undefined, dirty: true })} className={inputCls} />
						<div className="flex flex-wrap items-center gap-1.5 pt-0.5">
							{EXT_ACCENT_SWATCHES.map(hex => (
								<button
									key={hex}
									type="button"
									onClick={() => onUpdateExtDraft({ accentColor: hex, manifestRaw: undefined, dirty: true })}
									className={`size-5 rounded-full cursor-pointer duration-100 ${activeExtDraft.accentColor.toLowerCase() === hex ? "ring-2 ring-white scale-110" : "opacity-80 hover:opacity-100"}`}
									style={{ backgroundColor: hex }}
								/>
							))}
						</div>
					</div>

					{/* Run At */}
					<div className="space-y-1.5">
						<HolyText as="div" text="Run Timing" className="text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary)" />
						<SlidingPillGroup
							value={activeExtDraft.runAt}
							className={`grid grid-cols-2 gap-1 p-1 rounded-lg ${dark ? "bg-[#ffffff0c]" : "bg-[#0000000c]"}`}
							thumbClassName="rounded-md bg-(--accent)"
						>
							{(
								[
									["document-end", "Doc End"],
									["document-start", "Doc Start"],
								] as const
							).map(([val, label]) => (
								<button
									key={val}
									type="button"
									data-pill-value={val}
									onClick={() => onUpdateExtDraft({ runAt: val, manifestRaw: undefined, dirty: true })}
									className={`relative z-10 py-1 rounded-md text-[11px] font-bold cursor-pointer duration-150 ${
										activeExtDraft.runAt === val ? "text-white" : "text-(--text-secondary) hover:text-(--text-primary)"
									}`}
								>
									<HolyText text={label} />
								</button>
							))}
						</SlidingPillGroup>
					</div>

					{/* Target Sites */}
					<div className="space-y-2">
						<div className="flex items-center gap-1 text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary)">
							<GlobeAltIcon className="size-3.5" />
							<HolyText text="Target Sites" />
						</div>
						<div className="flex flex-wrap gap-1">
							{activeExtDraft.matches.map(m => (
								<span key={m} className={`inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-full text-[11px] font-mono ${dark ? "bg-[#ffffff14]" : "bg-[#00000012]"}`}>
									{m}
									<button type="button" onClick={() => removeMatch(m)} className="text-(--text-tertiary) hover:text-(--text-primary) cursor-pointer">
										<XMarkIcon className="size-3" />
									</button>
								</span>
							))}
						</div>
						<div className="flex items-center gap-1">
							<input
								ref={siteInputRef}
								{...siteInputAttrs}
								type="text"
								value={siteInput}
								onChange={e => setSiteInput(e.target.value)}
								onKeyDown={e => {
									if (e.key === "Enter") {
										e.preventDefault();
										addMatch(siteInput);
									}
								}}
								className={`${inputCls} font-mono`}
							/>
							<button type="button" onClick={() => addMatch(siteInput)} disabled={!siteInput.trim()} className="p-1.5 rounded-lg bg-(--accent) text-white cursor-pointer disabled:opacity-40 shrink-0">
								<PlusIcon className="size-3.5" />
							</button>
						</div>
						<div className="flex flex-wrap gap-1">
							{EXT_QUICK_SITES.map(s => (
								<button
									key={s}
									type="button"
									onClick={() => addMatch(s)}
									className={`px-1.5 py-0.5 rounded text-[10px] font-mono cursor-pointer ${dark ? "bg-[#ffffff0b] hover:bg-[#ffffff16] text-(--text-secondary)" : "bg-[#0000000b] hover:bg-[#00000016] text-(--text-secondary)"}`}
								>
									{s}
								</button>
							))}
						</div>
					</div>

					{/* Live URL Tester */}
					<div className={`p-2.5 rounded-xl border ${card} space-y-2`}>
						<HolyText as="div" text="Live URL Tester" className="text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary)" />
						<input ref={testUrlRef} {...testUrlAttrs} type="text" value={testUrl} onChange={e => setTestUrl(e.target.value)} className={`${inputCls} font-mono`} />
						{normalizedTestUrl && (
							<div className="space-y-1 text-[11px]">
								<div className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md font-semibold ${siteMatched ? "bg-emerald-500/15 text-emerald-400" : "bg-rose-500/15 text-rose-400"}`}>
									<span className={`size-1.5 rounded-full ${siteMatched ? "bg-emerald-400" : "bg-rose-400"}`} />
									<HolyText text={siteMatched ? "Site pattern matches" : "Does not match site"} />
								</div>
								{blockRules.length > 0 && (
									<div className="text-(--text-tertiary) font-mono">
										<HolyRich as="span">
											Block rules matched: <HolyDynamic className="text-(--text-primary) font-bold">{matchedBlockCount}</HolyDynamic>
										</HolyRich>
									</div>
								)}
							</div>
						)}
					</div>

					{/* Validation */}
					<div className={`p-2.5 rounded-xl border ${card} space-y-1.5 text-[11px]`}>
						<HolyText as="div" text="Checks" className="font-bold uppercase tracking-wider text-(--text-tertiary)" />
						{issues.length === 0 ? (
							<div className="flex items-center gap-1.5 text-emerald-400 font-semibold">
								<CheckCircleIcon className="size-3.5 shrink-0" />
								<HolyText text="Ready to save & hot-reload" />
							</div>
						) : (
							issues.map(msg => (
								<div key={msg} className="flex items-start gap-1.5 text-amber-400">
									<ExclamationTriangleIcon className="size-3.5 shrink-0 mt-0.5" />
									<span>{msg}</span>
								</div>
							))
						)}
					</div>
				</div>

				{/* Actions Footer */}
				<div className={`p-3 border-t ${border} space-y-1.5 shrink-0`}>
					<button
						type="button"
						disabled={saving || issues.length > 0}
						onClick={onSaveExt}
						className="w-full py-2 rounded-lg text-xs font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer disabled:opacity-40 duration-150"
					>
						<HolyText text={saving ? "Saving…" : "Save & Hot-Reload"} />
					</button>
					<div className="grid grid-cols-2 gap-1.5">
						<button type="button" onClick={onExportExt} disabled={!activeExtDraft.savedId} className={`${ghostBtn} disabled:opacity-40`}>
							<ArrowDownTrayIcon className="size-3.5" />
							<HolyText text="Export" />
						</button>
						<button type="button" onClick={onShareExt} disabled={!activeExtDraft.savedId || sharing || !!activeExtDraft.storeId} className={`${ghostBtn} disabled:opacity-40`}>
							<CloudArrowUpIcon className="size-3.5" />
							<HolyText text={sharing ? "Sending…" : activeExtDraft.storeId ? "In Store" : "Publish"} />
						</button>
					</div>
				</div>
			</aside>
		);
	}

	// Regular VFS file inspector
	const fileTab = activeTab.kind === "file" ? activeTab : null;
	if (!fileTab) return null;
	const lines = fileTab.content.split(/\r?\n/).length;
	const isDirty = fileTab.content !== fileTab.savedContent;
	const extMatch = /^\/extensions\/([^/]+)\.json$/i.exec(fileTab.path);

	return (
		<aside className={`flex flex-col w-64 shrink-0 h-full min-h-0 border-l ${border} bg-(--secondary)`}>
			<div className={`px-3.5 py-2.5 border-b ${border} shrink-0`}>
				<HolyText as="span" text="File Inspector" className="text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary)" />
			</div>
			<div className="flex-1 min-h-0 overflow-y-auto p-3.5 space-y-3 [scrollbar-width:thin]">
				<div className={`p-3 rounded-xl border ${card} space-y-1.5 text-xs`}>
					<div className="font-mono font-bold text-(--text-primary) truncate">{fileTab.name}</div>
					<div className="font-mono text-[11px] text-(--text-tertiary) break-all">{fileTab.path}</div>
					<div className="flex flex-wrap gap-x-3 gap-y-1 pt-1 text-[11px] text-(--text-secondary) font-mono">
						<span>{fileTab.language.toUpperCase()}</span>
						<span>{lines.toLocaleString()} lines</span>
						<span>{formatFileSize(new Blob([fileTab.content]).size)}</span>
					</div>
				</div>

				{extMatch && onOpenFileAsExt && (
					<button
						type="button"
						onClick={() => onOpenFileAsExt(extMatch[1])}
						className="w-full flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer"
					>
						<PuzzlePieceIcon className="size-3.5" />
						<HolyText text="Open as Extension Project" />
					</button>
				)}

				<div className="space-y-1.5">
					<button type="button" onClick={() => onRevealInFiles(fileTab.path)} className={ghostBtn}>
						<FolderOpenIcon className="size-3.5" />
						<HolyText text="Open Folder in Files" />
					</button>
					<button
						type="button"
						onClick={() => {
							void navigator.clipboard?.writeText(fileTab.path);
							setCopiedPath(true);
							window.setTimeout(() => setCopiedPath(false), 1500);
						}}
						className={ghostBtn}
					>
						<ClipboardDocumentIcon className="size-3.5" />
						<HolyText text={copiedPath ? "Copied Path" : "Copy Path"} />
					</button>
					<button type="button" onClick={() => onDownloadFile(fileTab)} className={ghostBtn}>
						<ArrowDownTrayIcon className="size-3.5" />
						<HolyText text="Download File" />
					</button>
					{isDirty && (
						<button type="button" onClick={() => onRevertFile(fileTab.id)} className={ghostBtn}>
							<ArrowUturnLeftIcon className="size-3.5" />
							<HolyText text="Revert Changes" />
						</button>
					)}
				</div>

				<div className={`p-3 rounded-xl border ${card} space-y-1 text-[11px] text-(--text-tertiary)`}>
					<HolyText as="div" text="Hot-Reload Rules" className="font-bold text-(--text-secondary)" />
					<HolyText as="p" text="Saving /themes/*.css reloads your active theme. Saving /extensions/*.json refreshes live extensions." />
				</div>
			</div>
		</aside>
	);
};

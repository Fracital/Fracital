import {
	ArrowPathIcon,
	ChevronDownIcon,
	ChevronRightIcon,
	CodeBracketIcon,
	DocumentIcon,
	DocumentPlusIcon,
	FolderIcon,
	FolderPlusIcon,
	MagnifyingGlassIcon,
	PaintBrushIcon,
	PlusIcon,
	PuzzlePieceIcon,
	ShieldExclamationIcon,
	SparklesIcon,
	XMarkIcon,
} from "@heroicons/react/24/solid";
import { useCallback, useEffect, useState } from "react";
import { HolyText } from "../../components/common/HolyText";
import type { UserExtensionRecord } from "../../extensions/userExtensions";
import { useHolyAttr } from "../../libs/holy-attr";
import { joinPath, normalizePath } from "../Files/pathUtils";
import { EXTENSION_TEMPLATES, type ExtensionTemplate } from "./monacoTheme";
import { EXT_VIRTUAL_FILES, type ExtVirtualFile, type StudioActivity, type StudioExtensionDraft, type StudioVfsNode } from "./types";

const QUICK_ROOTS = [
	{ label: "Root", path: "/" },
	{ label: "Extensions", path: "/extensions" },
	{ label: "Themes", path: "/themes" },
	{ label: "Music", path: "/music" },
	{ label: "Games", path: "/games" },
] as const;

const BINARY_EXTS = new Set(["mp3", "flac", "wav", "ogg", "m4a", "png", "jpg", "jpeg", "webp", "gif", "ico", "swf", "wasm", "zip", "pdf"]);

interface SearchHit {
	path: string;
	name: string;
	line: number;
	preview: string;
}

interface StudioSidebarProps {
	dark: boolean;
	activity: StudioActivity;
	activeFilePath?: string;
	activeExtKey?: string;
	activeExtFile?: ExtVirtualFile;
	extensions: UserExtensionRecord[];
	extDrafts: Record<string, StudioExtensionDraft>;
	dirtyFilePaths: Set<string>;
	onOpenFile: (path: string, jumpLine?: number) => void;
	onOpenExtFile: (extKey: string, file: ExtVirtualFile) => void;
	onCreateExtension: (template?: ExtensionTemplate) => void;
	onApplyTemplateToActive?: (template: ExtensionTemplate) => void;
	canApplyTemplateToActive: boolean;
	onFileCreated: (path: string) => void;
}

const isTextPath = (name: string) => {
	const ext = name.includes(".") ? name.split(".").pop()?.toLowerCase() ?? "" : "";
	return !BINARY_EXTS.has(ext);
};

const readDirNodes = async (dirPath: string): Promise<StudioVfsNode[]> => {
	if (!window.fr?.fs) return [];
	const norm = normalizePath(dirPath);
	const names: string[] = await window.fr.fs.promises.readdir(norm).catch(() => []);
	const nodes: StudioVfsNode[] = [];
	for (const name of names) {
		if (!name || name === "." || name === "..") continue;
		const full = joinPath(norm, name);
		try {
			const stat = await window.fr.fs.promises.stat(full);
			nodes.push({
				name,
				path: full,
				isDirectory: typeof stat?.isDirectory === "function" ? stat.isDirectory() : stat?.type === "DIRECTORY",
				size: typeof stat?.size === "number" ? stat.size : 0,
			});
		} catch {
			nodes.push({ name, path: full, isDirectory: false, size: 0 });
		}
	}
	return nodes.sort((a, b) => (a.isDirectory === b.isDirectory ? a.name.localeCompare(b.name) : a.isDirectory ? -1 : 1));
};

export const StudioSidebar = ({
	dark,
	activity,
	activeFilePath,
	activeExtKey,
	activeExtFile,
	extensions,
	extDrafts,
	dirtyFilePaths,
	onOpenFile,
	onOpenExtFile,
	onCreateExtension,
	onApplyTemplateToActive,
	canApplyTemplateToActive,
	onFileCreated,
}: StudioSidebarProps) => {
	const [rootDir, setRootDir] = useState("/");
	const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set(["/", "/extensions", "/themes"]));
	const [treeCache, setTreeCache] = useState<Record<string, StudioVfsNode[]>>({});
	const [treeLoading, setTreeLoading] = useState(false);
	const [filterText, setFilterText] = useState("");
	const [creating, setCreating] = useState<{ kind: "file" | "folder"; parent: string; name: string } | null>(null);
	const [createError, setCreateError] = useState<string | null>(null);

	// Search state
	const [searchTerm, setSearchTerm] = useState("");
	const [searching, setSearching] = useState(false);
	const [searchHits, setSearchHits] = useState<SearchHit[]>([]);

	// Expanded extension projects in Extensions tab
	const [expandedExts, setExpandedExts] = useState<Set<string>>(() => new Set(activeExtKey ? [activeExtKey] : []));

	useEffect(() => {
		if (!activeExtKey) return;
		setExpandedExts(prev => (prev.has(activeExtKey) ? prev : new Set([...prev, activeExtKey])));
	}, [activeExtKey]);

	const loadDir = useCallback(async (dir: string) => {
		const norm = normalizePath(dir);
		const nodes = await readDirNodes(norm);
		setTreeCache(prev => ({ ...prev, [norm]: nodes }));
	}, []);

	const refreshTree = useCallback(async () => {
		setTreeLoading(true);
		try {
			const toLoad = new Set<string>([rootDir, ...expandedDirs]);
			const entries = await Promise.all([...toLoad].map(async d => [normalizePath(d), await readDirNodes(d)] as const));
			setTreeCache(prev => {
				const next = { ...prev };
				for (const [k, v] of entries) next[k] = v;
				return next;
			});
		} finally {
			setTreeLoading(false);
		}
	}, [expandedDirs, rootDir]);

	useEffect(() => {
		if (activity !== "explorer") return;
		void refreshTree();
	}, [activity, rootDir, refreshTree]);

	const toggleDir = (dirPath: string) => {
		const norm = normalizePath(dirPath);
		setExpandedDirs(prev => {
			const next = new Set(prev);
			if (next.has(norm)) next.delete(norm);
			else {
				next.add(norm);
				void loadDir(norm);
			}
			return next;
		});
	};

	const submitCreate = async (e: React.FormEvent) => {
		e.preventDefault();
		if (!creating || !window.fr?.fs) return;
		const clean = creating.name.trim().replace(/^\/+|\/+$/g, "");
		if (!clean || clean.includes("..")) {
			setCreateError("Enter a valid name.");
			return;
		}
		const target = joinPath(creating.parent, clean);
		try {
			if (creating.kind === "folder") {
				await window.fr.fs.promises.mkdir(target);
				setExpandedDirs(prev => new Set([...prev, creating.parent, target]));
				await loadDir(creating.parent);
				await loadDir(target);
			} else {
				await window.fr.fs.promises.writeFile(target, "", "utf8");
				await loadDir(creating.parent);
				onFileCreated(target);
			}
			setCreating(null);
			setCreateError(null);
		} catch (err) {
			setCreateError(err instanceof Error ? err.message : "Could not create item.");
		}
	};

	const runSearch = async (e?: React.FormEvent) => {
		e?.preventDefault();
		const q = searchTerm.trim().toLowerCase();
		if (!q || !window.fr?.fs) {
			setSearchHits([]);
			return;
		}
		setSearching(true);
		const hits: SearchHit[] = [];
		const walk = async (dir: string, depth: number) => {
			if (depth > 4 || hits.length >= 80) return;
			const nodes = await readDirNodes(dir);
			for (const node of nodes) {
				if (hits.length >= 80) break;
				if (node.isDirectory) {
					if (node.name === "music" || node.name === "games") continue;
					await walk(node.path, depth + 1);
				} else if (isTextPath(node.name) && node.size < 256_000) {
					try {
						const raw = String(await window.fr.fs.promises.readFile(node.path, "utf8"));
						const lines = raw.split(/\r?\n/);
						for (let i = 0; i < lines.length; i++) {
							if (lines[i].toLowerCase().includes(q)) {
								hits.push({ path: node.path, name: node.name, line: i + 1, preview: lines[i].trim().slice(0, 90) });
								if (hits.length >= 80) break;
							}
						}
					} catch {
						// Ignore unreadable files.
					}
				}
			}
		};
		try {
			await walk(rootDir, 0);
			setSearchHits(hits);
		} finally {
			setSearching(false);
		}
	};

	const { ref: filterRef, placeholder: filterAttrs } = useHolyAttr({ placeholder: "Filter files…", "aria-label": "Filter files" });
	const { ref: searchRef, placeholder: searchAttrs } = useHolyAttr({ placeholder: "Search in text files…", "aria-label": "Search in files" });
	const { ref: newFileRef, placeholder: newFileAttrs } = useHolyAttr({ title: "New file", "aria-label": "New file" });
	const { ref: newFolderRef, placeholder: newFolderAttrs } = useHolyAttr({ title: "New folder", "aria-label": "New folder" });
	const { ref: refreshRef, placeholder: refreshAttrs } = useHolyAttr({ title: "Refresh tree", "aria-label": "Refresh file tree" });
	const { ref: createInputRef, placeholder: createInputAttrs } = useHolyAttr({ placeholder: "name.js or folder", "aria-label": "New file or folder name" });

	const border = dark ? "border-[#ffffff12]" : "border-[#00000014]";
	const hoverRow = dark ? "hover:bg-[#ffffff0d]" : "hover:bg-[#0000000c]";
	const inputCls = `w-full min-w-0 px-2.5 py-1.5 rounded-lg text-xs font-medium text-(--text-primary) outline-none focus:ring-1 focus:ring-(--accent) ${
		dark ? "bg-[#ffffff0c]" : "bg-[#0000000c]"
	}`;

	const renderTreeNodes = (dirPath: string, depth: number): React.ReactNode => {
		const norm = normalizePath(dirPath);
		const nodes = treeCache[norm] ?? [];
		const q = filterText.trim().toLowerCase();
		const filtered = q ? nodes.filter(n => n.isDirectory || n.name.toLowerCase().includes(q)) : nodes;
		if (depth === 0 && !treeLoading && filtered.length === 0) {
			return <HolyText as="p" text="Empty folder." className="px-2 py-3 text-xs text-(--text-tertiary)" />;
		}
		return filtered.map(node => {
			if (node.isDirectory) {
				const open = expandedDirs.has(node.path);
				return (
					<div key={node.path}>
						<button
							type="button"
							onClick={() => toggleDir(node.path)}
							style={{ paddingLeft: `${8 + depth * 12}px` }}
							className={`w-full flex items-center gap-1.5 pr-2 py-1 rounded-lg text-left text-xs font-semibold text-(--text-secondary) hover:text-(--text-primary) cursor-pointer duration-100 ${hoverRow}`}
						>
							{open ? <ChevronDownIcon className="size-3 shrink-0 opacity-70" /> : <ChevronRightIcon className="size-3 shrink-0 opacity-70" />}
							<FolderIcon className="size-3.5 shrink-0 text-(--accent) opacity-85" />
							<span className="truncate">{node.name}</span>
						</button>
						{open && <div className="space-y-0.5">{renderTreeNodes(node.path, depth + 1)}</div>}
					</div>
				);
			}
			const active = activeFilePath === node.path;
			const dirty = dirtyFilePaths.has(node.path);
			const binary = !isTextPath(node.name);
			return (
				<button
					key={node.path}
					type="button"
					disabled={binary}
					onClick={() => !binary && onOpenFile(node.path)}
					style={{ paddingLeft: `${20 + depth * 12}px` }}
					className={`w-full flex items-center justify-between gap-1.5 pr-2 py-1 rounded-lg text-left text-xs font-mono duration-100 ${
						binary
							? "opacity-40 cursor-default"
							: active
								? "bg-(--accent)/18 text-(--accent) font-bold cursor-pointer"
								: `text-(--text-secondary) hover:text-(--text-primary) cursor-pointer ${hoverRow}`
					}`}
				>
					<span className="flex items-center gap-1.5 min-w-0 truncate">
						<DocumentIcon className="size-3.5 shrink-0 opacity-70" />
						<span className="truncate">{node.name}</span>
					</span>
					{dirty && <span className="size-1.5 rounded-full bg-(--accent) shrink-0" />}
				</button>
			);
		});
	};

	// Merge unsaved draft projects + persisted user extensions for Extensions sidebar
	const allExtEntries: { key: string; name: string; version: string; accent: string; enabled: boolean; dirty: boolean; saved: boolean }[] = [];
	const seenKeys = new Set<string>();
	for (const draft of Object.values(extDrafts)) {
		if (!draft.savedId) {
			seenKeys.add(draft.key);
			allExtEntries.push({
				key: draft.key,
				name: draft.name.trim() || "Untitled Extension",
				version: draft.version,
				accent: draft.accentColor,
				enabled: draft.enabled,
				dirty: draft.dirty,
				saved: false,
			});
		}
	}
	for (const ext of extensions) {
		seenKeys.add(ext.id);
		const draft = extDrafts[ext.id];
		allExtEntries.push({
			key: ext.id,
			name: draft?.name.trim() || ext.name,
			version: draft?.version || ext.version,
			accent: draft?.accentColor || ext.accentColor,
			enabled: draft?.enabled ?? ext.enabled,
			dirty: !!draft?.dirty,
			saved: true,
		});
	}

	const extFileIcon = (file: ExtVirtualFile) => {
		if (file === "styles.css") return <PaintBrushIcon className="size-3 text-sky-400 shrink-0" />;
		if (file === "script.js") return <CodeBracketIcon className="size-3 text-amber-400 shrink-0" />;
		if (file === "blocks.rules") return <ShieldExclamationIcon className="size-3 text-rose-400 shrink-0" />;
		return <DocumentIcon className="size-3 text-(--text-tertiary) shrink-0" />;
	};

	return (
		<aside className={`flex flex-col w-60 shrink-0 h-full min-h-0 border-r ${border} bg-(--secondary)`}>
			{activity === "explorer" && (
				<>
					<div className={`flex items-center justify-between gap-1 px-3 py-2.5 border-b ${border} shrink-0`}>
						<HolyText as="span" text="Explorer" className="text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary)" />
						<div className="flex items-center gap-0.5">
							<button
								ref={newFileRef}
								{...newFileAttrs}
								type="button"
								onClick={() => {
									setCreateError(null);
									setCreating({ kind: "file", parent: rootDir, name: "" });
								}}
								className={`p-1 rounded-md text-(--text-secondary) hover:text-(--text-primary) cursor-pointer ${hoverRow}`}
							>
								<DocumentPlusIcon className="size-3.5" />
							</button>
							<button
								ref={newFolderRef}
								{...newFolderAttrs}
								type="button"
								onClick={() => {
									setCreateError(null);
									setCreating({ kind: "folder", parent: rootDir, name: "" });
								}}
								className={`p-1 rounded-md text-(--text-secondary) hover:text-(--text-primary) cursor-pointer ${hoverRow}`}
							>
								<FolderPlusIcon className="size-3.5" />
							</button>
							<button
								ref={refreshRef}
								{...refreshAttrs}
								type="button"
								onClick={() => void refreshTree()}
								className={`p-1 rounded-md text-(--text-secondary) hover:text-(--text-primary) cursor-pointer ${hoverRow}`}
							>
								<ArrowPathIcon className={`size-3.5 ${treeLoading ? "animate-spin" : ""}`} />
							</button>
						</div>
					</div>

					{/* Quick Folder Chips */}
					<div className={`flex flex-wrap gap-1 px-2.5 py-2 border-b ${border} shrink-0`}>
						{QUICK_ROOTS.map(r => (
							<button
								key={r.path}
								type="button"
								onClick={() => {
									setRootDir(r.path);
									setExpandedDirs(prev => new Set([...prev, r.path]));
								}}
								className={`px-2 py-0.5 rounded-md text-[11px] font-semibold cursor-pointer duration-150 ${
									rootDir === r.path ? "bg-(--accent) text-white" : `text-(--text-secondary) hover:text-(--text-primary) ${dark ? "bg-[#ffffff0c]" : "bg-[#0000000c]"}`
								}`}
							>
								<HolyText text={r.label} />
							</button>
						))}
					</div>

					<div className="px-2.5 pt-2 shrink-0">
						<input ref={filterRef} {...filterAttrs} type="text" value={filterText} onChange={e => setFilterText(e.target.value)} className={inputCls} />
					</div>

					{creating && (
						<form onSubmit={submitCreate} className={`mx-2.5 mt-2 p-2 rounded-lg border ${border} space-y-1.5 shrink-0`}>
							<div className="flex items-center justify-between text-[11px] font-semibold text-(--text-secondary)">
								<HolyText text={creating.kind === "file" ? "New file" : "New folder"} />
								<button type="button" onClick={() => setCreating(null)} className="text-(--text-tertiary) hover:text-(--text-primary) cursor-pointer">
									<XMarkIcon className="size-3.5" />
								</button>
							</div>
							<input
								ref={createInputRef}
								{...createInputAttrs}
								autoFocus
								type="text"
								value={creating.name}
								onChange={e => setCreating({ ...creating, name: e.target.value })}
								className={`${inputCls} font-mono`}
							/>
							{createError && <p className="text-[11px] text-red-400">{createError}</p>}
							<button type="submit" className="w-full py-1 rounded-md text-[11px] font-bold bg-(--accent) text-white cursor-pointer">
								<HolyText text="Create" />
							</button>
						</form>
					)}

					<div className="flex-1 min-h-0 overflow-y-auto p-2 space-y-0.5 [scrollbar-width:thin]">{renderTreeNodes(rootDir, 0)}</div>
				</>
			)}

			{activity === "extensions" && (
				<>
					<div className={`flex items-center justify-between gap-2 px-3 py-2.5 border-b ${border} shrink-0`}>
						<HolyText as="span" text="Extensions Studio" className="text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary)" />
						<button
							type="button"
							onClick={() => onCreateExtension()}
							className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer"
						>
							<PlusIcon className="size-3" />
							<HolyText text="New" />
						</button>
					</div>

					<div className="flex-1 min-h-0 overflow-y-auto p-2 space-y-1.5 [scrollbar-width:thin]">
						{allExtEntries.length === 0 ? (
							<div className={`p-3 rounded-xl border border-dashed ${border} space-y-2 text-center`}>
								<PuzzlePieceIcon className="size-6 mx-auto text-(--accent) opacity-75" />
								<HolyText as="p" text="No custom extensions yet." className="text-xs font-semibold text-(--text-secondary)" />
								<button
									type="button"
									onClick={() => onCreateExtension()}
									className="px-3 py-1.5 rounded-lg text-xs font-bold bg-(--accent) text-white cursor-pointer"
								>
									<HolyText text="Create First Extension" />
								</button>
							</div>
						) : (
							allExtEntries.map(item => {
								const expanded = expandedExts.has(item.key);
								const isCurrentExt = activeExtKey === item.key;
								return (
									<div key={item.key} className={`rounded-xl overflow-hidden border ${isCurrentExt ? "border-(--accent)/50" : border} ${dark ? "bg-[#ffffff05]" : "bg-[#00000005]"}`}>
										<button
											type="button"
											onClick={() => {
												setExpandedExts(prev => {
													const next = new Set(prev);
													if (next.has(item.key)) next.delete(item.key);
													else next.add(item.key);
													return next;
												});
												if (!isCurrentExt) onOpenExtFile(item.key, "script.js");
											}}
											className={`w-full flex items-center gap-2 px-2.5 py-2 text-left cursor-pointer ${hoverRow}`}
										>
											<span className="flex size-6 shrink-0 items-center justify-center rounded-md text-white text-xs shadow-sm" style={{ backgroundColor: item.accent, opacity: item.enabled ? 1 : 0.45 }}>
												<PuzzlePieceIcon className="size-3.5" />
											</span>
											<div className="min-w-0 flex-1">
												<div className="flex items-center gap-1.5">
													<span className="text-xs font-bold truncate text-(--text-primary)">{item.name}</span>
													{item.dirty && <span className="size-1.5 rounded-full bg-(--accent) shrink-0" />}
												</div>
												<div className="text-[10px] font-mono text-(--text-tertiary)">
													v{item.version} {!item.saved ? "· draft" : item.enabled ? "· on" : "· off"}
												</div>
											</div>
											{expanded ? <ChevronDownIcon className="size-3.5 text-(--text-tertiary) shrink-0" /> : <ChevronRightIcon className="size-3.5 text-(--text-tertiary) shrink-0" />}
										</button>
										{expanded && (
											<div className={`px-1.5 pb-1.5 pt-0.5 space-y-0.5 border-t ${border}`}>
												{EXT_VIRTUAL_FILES.map(vf => {
													const selected = isCurrentExt && activeExtFile === vf.file;
													return (
														<button
															key={vf.file}
															type="button"
															onClick={() => onOpenExtFile(item.key, vf.file)}
															className={`w-full flex items-center gap-2 px-2 py-1 rounded-lg text-xs font-mono cursor-pointer duration-100 ${
																selected ? "bg-(--accent)/18 text-(--accent) font-bold" : `text-(--text-secondary) hover:text-(--text-primary) ${hoverRow}`
															}`}
														>
															{extFileIcon(vf.file)}
															<span>{vf.label}</span>
														</button>
													);
												})}
											</div>
										)}
									</div>
								);
							})
						)}
					</div>
				</>
			)}

			{activity === "search" && (
				<>
					<div className={`px-3 py-2.5 border-b ${border} shrink-0`}>
						<HolyText as="span" text="Search Files" className="text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary)" />
					</div>
					<form onSubmit={runSearch} className="p-2.5 space-y-2 shrink-0">
						<div className="flex items-center gap-1.5">
							<input ref={searchRef} {...searchAttrs} type="text" value={searchTerm} onChange={e => setSearchTerm(e.target.value)} className={inputCls} />
							<button type="submit" disabled={searching || !searchTerm.trim()} className="p-1.5 rounded-lg bg-(--accent) text-white cursor-pointer disabled:opacity-40 shrink-0">
								<MagnifyingGlassIcon className="size-3.5" />
							</button>
						</div>
						<div className="text-[10px] font-mono text-(--text-tertiary)">
							<HolyText text="Scope:" /> {rootDir}
						</div>
					</form>
					<div className="flex-1 min-h-0 overflow-y-auto px-2 pb-2 space-y-1 [scrollbar-width:thin]">
						{searching ? (
							<HolyText as="p" text="Searching…" className="px-2 py-2 text-xs text-(--text-tertiary) animate-pulse" />
						) : searchHits.length === 0 ? (
							<HolyText as="p" text={searchTerm.trim() ? "No matching lines." : "Search across text, theme, config, and extension files."} className="px-2 py-2 text-xs text-(--text-tertiary)" />
						) : (
							searchHits.map((hit, i) => (
								<button
									key={`${hit.path}:${hit.line}:${i}`}
									type="button"
									onClick={() => onOpenFile(hit.path, hit.line)}
									className={`w-full flex flex-col gap-0.5 px-2 py-1.5 rounded-lg text-left cursor-pointer ${hoverRow}`}
								>
									<div className="flex items-center justify-between gap-1 text-[11px] font-mono">
										<span className="font-bold text-(--text-primary) truncate">{hit.name}</span>
										<span className="text-(--accent) shrink-0">:{hit.line}</span>
									</div>
									<div className="text-[11px] font-mono text-(--text-tertiary) truncate">{hit.preview}</div>
								</button>
							))
						)}
					</div>
				</>
			)}

			{activity === "templates" && (
				<>
					<div className={`px-3 py-2.5 border-b ${border} shrink-0`}>
						<HolyText as="span" text="Starter Templates" className="text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary)" />
					</div>
					<div className="flex-1 min-h-0 overflow-y-auto p-2.5 space-y-2 [scrollbar-width:thin]">
						<HolyText as="p" text="Start a new extension from a ready-made blueprint, or apply one to your current project." className="text-[11px] text-(--text-tertiary) px-0.5" />
						{EXTENSION_TEMPLATES.map(tpl => (
							<div key={tpl.id} className={`p-2.5 rounded-xl border ${border} space-y-2 ${dark ? "bg-[#ffffff06]" : "bg-[#00000006]"}`}>
								<div className="flex items-center gap-2">
									<span className="flex size-6 shrink-0 items-center justify-center rounded-md text-white" style={{ backgroundColor: tpl.accentColor }}>
										<SparklesIcon className="size-3.5" />
									</span>
									<HolyText as="div" text={tpl.name} className="text-xs font-bold text-(--text-primary) truncate" />
								</div>
								<HolyText as="p" text={tpl.tagline} className="text-[11px] text-(--text-secondary) leading-relaxed" />
								<div className="flex items-center gap-1.5">
									<button
										type="button"
										onClick={() => onCreateExtension(tpl)}
										className="flex-1 py-1 rounded-lg text-[11px] font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer"
									>
										<HolyText text="New Project" />
									</button>
									{canApplyTemplateToActive && onApplyTemplateToActive && (
										<button
											type="button"
											onClick={() => onApplyTemplateToActive(tpl)}
											className={`px-2 py-1 rounded-lg text-[11px] font-semibold cursor-pointer ${dark ? "bg-[#ffffff12] hover:bg-[#ffffff20]" : "bg-[#00000012] hover:bg-[#00000020]"}`}
										>
											<HolyText text="Insert" />
										</button>
									)}
								</div>
							</div>
						))}
					</div>
				</>
			)}
		</aside>
	);
};

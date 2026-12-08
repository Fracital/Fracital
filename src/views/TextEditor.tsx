import {
	Bars3BottomLeftIcon,
	CheckIcon,
	CodeBracketIcon,
	DocumentIcon,
	FolderIcon,
	MagnifyingGlassIcon,
	MinusIcon,
	PaintBrushIcon,
	PlusIcon,
	PuzzlePieceIcon,
	ShieldExclamationIcon,
	SparklesIcon,
	ViewColumnsIcon,
	XMarkIcon,
} from "@heroicons/react/24/solid";
import { createId } from "@paralleldrive/cuid2";
import type * as MonacoEditor from "monaco-editor";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { HolyText } from "../components/common/HolyText";
import {
	exportExtensionJson,
	initUserExtensions,
	listUserExtensions,
	saveUserExtension,
	useUserExtensionsStore,
	type UserExtensionRecord,
} from "../extensions/userExtensions";
import { getMe } from "../libs/auth";
import { useHolyAttr } from "../libs/holy-attr";
import { publishStoreExtension } from "../libs/storeApi";
import { STUDIO_OPEN_EVENT, type OpenStudioOptions } from "../libs/studioNav";
import { loadTheme } from "../libs/theme";
import { resolveBundledThemeId } from "../libs/updater";
import { useSettingsStore, useTabsStore } from "../store";
import { SettingsPath } from "../types";
import { normalizePath } from "./Files/pathUtils";
import { EXTENSION_TEMPLATES, type ExtensionTemplate } from "./studio/monacoTheme";
import { disposeStudioModel, StudioMonacoEditor } from "./studio/StudioMonacoEditor";
import { StudioInspector } from "./studio/StudioInspector";
import { SlidePanel } from "../components/common/SlidePanel";
import { StudioSidebar } from "./studio/StudioSidebar";
import {
	applyExtFileEdit,
	EXT_VIRTUAL_FILES,
	extDraftFromRecord,
	getExtFileContent,
	parseBlockRulesText,
	type ExtVirtualFile,
	type StudioActivity,
	type StudioExtensionDraft,
	type StudioTab,
} from "./studio/types";
import { getLanguageFromPath, parseStudioQuery } from "./textEditorUtils";

interface TextEditorProps {
	path?: string;
	query?: string;
}

const langForExtFile = (file: ExtVirtualFile) => EXT_VIRTUAL_FILES.find(f => f.file === file)?.language ?? "plaintext";

export const TextEditor = ({ path, query }: TextEditorProps) => {
	const settings = useSettingsStore(s => s.settings);
	const dark = settings.brightness !== "light";
	const activeThemeName = settings.theme;
	const userExtensions = useUserExtensionsStore(s => s.extensions);

	const [activity, setActivity] = useState<StudioActivity>("explorer");
	const [sidebarOpen, setSidebarOpen] = useState(true);
	const [inspectorOpen, setInspectorOpen] = useState(false);

	const [tabs, setTabs] = useState<StudioTab[]>([]);
	const [activeTabId, setActiveTabId] = useState<string | null>(null);
	const [extDrafts, setExtDrafts] = useState<Record<string, StudioExtensionDraft>>({});

	const [saving, setSaving] = useState(false);
	const [sharing, setSharing] = useState(false);
	const [toast, setToast] = useState<{ text: string; kind: "ok" | "err" } | null>(null);
	const toastTimer = useRef(0);

	// Editor view preferences
	const [wordWrap, setWordWrap] = useState(true);
	const [minimap, setMinimap] = useState(false);
	const [fontSize, setFontSize] = useState(13.5);
	const [cursorPos, setCursorPos] = useState({ line: 1, col: 1 });
	const [jumpTarget, setJumpTarget] = useState<{ token: number; line: number } | null>(null);

	const editorRef = useRef<MonacoEditor.editor.IStandaloneCodeEditor | null>(null);

	const showToast = useCallback((text: string, kind: "ok" | "err" = "ok") => {
		window.clearTimeout(toastTimer.current);
		setToast({ text, kind });
		toastTimer.current = window.setTimeout(() => setToast(null), 2600);
	}, []);

	useEffect(() => {
		void initUserExtensions();
		return () => window.clearTimeout(toastTimer.current);
	}, []);

	const openVfsFile = useCallback(async (rawPath: string, jumpLine?: number) => {
		const norm = normalizePath(rawPath);
		const tabId = `file:${norm}`;
		const name = norm.split("/").filter(Boolean).pop() || norm;
		const language = getLanguageFromPath(norm);

		if (jumpLine) setJumpTarget({ token: Date.now(), line: jumpLine });

		let alreadyOpen = false;
		setTabs(prev => {
			if (prev.some(t => t.id === tabId)) {
				alreadyOpen = true;
				return prev;
			}
			return [...prev, { kind: "file", id: tabId, path: norm, name, language, content: "", savedContent: "", size: 0, loading: true }];
		});
		setActiveTabId(tabId);
		if (alreadyOpen) return;

		try {
			const data = await window.fr.fs.promises.readFile(norm, "utf8");
			const text = typeof data === "string" ? data : "";
			setTabs(prev => prev.map(t => (t.id === tabId && t.kind === "file" ? { ...t, content: text, savedContent: text, size: text.length, loading: false, error: undefined } : t)));
		} catch (err) {
			const msg = err instanceof Error ? err.message : "Unable to read file";
			setTabs(prev => prev.map(t => (t.id === tabId && t.kind === "file" ? { ...t, loading: false, error: msg } : t)));
		}
	}, []);

	const ensureExtDraft = useCallback(
		(extKey: string, list: UserExtensionRecord[]): StudioExtensionDraft | null => {
			let found: StudioExtensionDraft | null = null;
			setExtDrafts(prev => {
				if (prev[extKey]) {
					found = prev[extKey];
					return prev;
				}
				const record = list.find(e => e.id === extKey);
				if (!record) return prev;
				const nextDraft = extDraftFromRecord(record);
				found = nextDraft;
				return { ...prev, [extKey]: nextDraft };
			});
			return found;
		},
		[],
	);

	const openExtFile = useCallback(
		async (extKey: string, file: ExtVirtualFile = "script.js") => {
			let list = useUserExtensionsStore.getState().extensions;
			if (!useUserExtensionsStore.getState().loaded) list = await initUserExtensions();

			setExtDrafts(prev => {
				if (prev[extKey]) return prev;
				const rec = list.find(e => e.id === extKey);
				if (!rec) return prev;
				return { ...prev, [extKey]: extDraftFromRecord(rec) };
			});

			const tabId = `ext:${extKey}:${file}`;
			setTabs(prev => {
				if (prev.some(t => t.id === tabId)) return prev;
				return [...prev, { kind: "ext", id: tabId, extKey, file, language: langForExtFile(file) }];
			});
			setActiveTabId(tabId);
			setActivity("extensions");
		},
		[],
	);

	const createNewExtension = useCallback((template?: ExtensionTemplate) => {
		const key = `new-${createId().slice(0, 8)}`;
		const draft: StudioExtensionDraft = {
			key,
			name: template?.name ?? "My Extension",
			description: template?.tagline ?? "",
			author: "You",
			version: "1.0.0",
			enabled: true,
			allow: [],
			matches: template?.matches ? [...template.matches] : ["*"],
			runAt: template?.runAt ?? "document-end",
			accentColor: template?.accentColor ?? "#fb74fe",
			css: template?.css ?? `/* Custom CSS for matching proxied pages */\n`,
			js: template?.js ?? `// Userscript executed inside matching proxied pages\nconsole.log("Extension active on", location.hostname);\n`,
			blockText: (template?.blockRules ?? []).join("\n"),
			dirty: true,
		};
		setExtDrafts(prev => ({ ...prev, [key]: draft }));
		const defaultFile: ExtVirtualFile = template?.js ? "script.js" : template?.css ? "styles.css" : template?.blockRules?.length ? "blocks.rules" : "script.js";
		const tabId = `ext:${key}:${defaultFile}`;
		setTabs(prev => [...prev, { kind: "ext", id: tabId, extKey: key, file: defaultFile, language: langForExtFile(defaultFile) }]);
		setActiveTabId(tabId);
		setActivity("extensions");
	}, []);

	// Handle initial query/path on mount or query change.
	const lastHandledQueryRef = useRef<string | null>(null);
	useEffect(() => {
		const sig = `${path ?? ""}|${query ?? ""}`;
		if (lastHandledQueryRef.current === sig) return;
		lastHandledQueryRef.current = sig;
		const target = parseStudioQuery(query, path);
		if (target.path) {
			void openVfsFile(target.path);
		} else if (target.extId) {
			void openExtFile(target.extId, "script.js");
		} else if (target.newExt) {
			createNewExtension();
		}
	}, [path, query, openVfsFile, openExtFile, createNewExtension]);

	// Listen for `openInStudio(...)` calls targeting an already-open Studio tab.
	useEffect(() => {
		const onOpen = (e: Event) => {
			const detail = (e as CustomEvent<OpenStudioOptions>).detail;
			if (!detail) return;
			if (detail.path) void openVfsFile(detail.path);
			else if (detail.extId) void openExtFile(detail.extId, "script.js");
			else if (detail.newExt) createNewExtension();
		};
		window.addEventListener(STUDIO_OPEN_EVENT, onOpen);
		return () => window.removeEventListener(STUDIO_OPEN_EVENT, onOpen);
	}, [openVfsFile, openExtFile, createNewExtension]);

	const activeTab = useMemo(() => tabs.find(t => t.id === activeTabId) ?? null, [tabs, activeTabId]);
	const activeExtDraft = activeTab?.kind === "ext" ? (extDrafts[activeTab.extKey] ?? null) : null;

	// Sync external draft if an existing extension record loads after tab open.
	useEffect(() => {
		if (activeTab?.kind === "ext" && !extDrafts[activeTab.extKey] && userExtensions.length > 0) {
			ensureExtDraft(activeTab.extKey, userExtensions);
		}
	}, [activeTab, extDrafts, userExtensions, ensureExtDraft]);

	const activeValue = useMemo(() => {
		if (!activeTab) return "";
		if (activeTab.kind === "file") return activeTab.content;
		return activeExtDraft ? getExtFileContent(activeExtDraft, activeTab.file) : "";
	}, [activeTab, activeExtDraft]);

	const dirtyFilePaths = useMemo(() => {
		const set = new Set<string>();
		for (const t of tabs) {
			if (t.kind === "file" && t.content !== t.savedContent) set.add(t.path);
		}
		return set;
	}, [tabs]);

	const closeTab = (tabId: string) => {
		disposeStudioModel(tabId);
		setTabs(prev => {
			const idx = prev.findIndex(t => t.id === tabId);
			const next = prev.filter(t => t.id !== tabId);
			if (activeTabId === tabId) {
				const fallback = next[Math.min(idx, next.length - 1)] ?? null;
				setActiveTabId(fallback?.id ?? null);
			}
			return next;
		});
	};

	const saveFileTab = useCallback(
		async (tab: Extract<StudioTab, { kind: "file" }>) => {
			if (!window.fr?.fs) return;
			setSaving(true);
			try {
				await window.fr.fs.promises.writeFile(tab.path, tab.content, "utf8");
				setTabs(prev => prev.map(t => (t.id === tab.id && t.kind === "file" ? { ...t, savedContent: tab.content, size: tab.content.length, error: undefined } : t)));

				// Smart hot-reload: only reload what was actually edited.
				const themeFileMatch = /^\/themes\/([^/]+)\/index\.(css|json)$/i.exec(tab.path);
				if (themeFileMatch) {
					const editedDir = themeFileMatch[1];
					const activeRaw = String(useSettingsStore.getState().settings.theme ?? "");
					const isActiveTheme =
						activeRaw.toLowerCase() === editedDir.toLowerCase() ||
						resolveBundledThemeId(activeRaw).toLowerCase() === resolveBundledThemeId(editedDir).toLowerCase();
					window.dispatchEvent(new CustomEvent("themes-upd"));
					if (isActiveTheme) {
						await loadTheme(editedDir, { animate: false, persist: false, force: true }).catch(() => undefined);
						showToast(`Saved ${tab.name} & reloaded active theme`);
					} else {
						showToast(`Saved ${tab.name}`);
					}
				} else if (tab.path.startsWith("/extensions/") && tab.path.endsWith(".json")) {
					await listUserExtensions().catch(() => undefined);
					showToast(`Saved ${tab.name} & refreshed extensions`);
				} else if (tab.path === SettingsPath) {
					try {
						const parsed = JSON.parse(tab.content);
						if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
							const current = useSettingsStore.getState().settings;
							for (const [k, v] of Object.entries(parsed)) {
								if (JSON.stringify(current[k]) !== JSON.stringify(v)) {
									useSettingsStore.getState().setSettings(k, v);
								}
							}
						}
					} catch {
						// File saved even if user is mid-edit.
					}
					showToast(`Saved ${tab.name}`);
				} else {
					showToast(`Saved ${tab.name}`);
				}
			} catch (err) {
				showToast(err instanceof Error ? err.message : "Could not save file", "err");
			} finally {
				setSaving(false);
			}
		},
		[showToast],
	);

	const saveExtensionDraft = useCallback(
		async (draft: StudioExtensionDraft) => {
			const blockRules = parseBlockRulesText(draft.blockText);
			if (draft.name.trim().length < 2) {
				showToast("Extension name must be at least 2 characters.", "err");
				return;
			}
			if (!/^\d+\.\d+\.\d+$/.test(draft.version.trim())) {
				showToast("Version must follow X.Y.Z format.", "err");
				return;
			}
			if (!draft.css.trim() && !draft.js.trim() && blockRules.length === 0) {
				showToast("Add CSS, JS, or at least one block rule.", "err");
				return;
			}
			if (/@import\b|<\/?script\b/i.test(draft.css)) {
				showToast("CSS cannot contain @import or <script> tags.", "err");
				return;
			}

			setSaving(true);
			try {
				const saved = await saveUserExtension({
					id: draft.savedId,
					name: draft.name.trim(),
					description: draft.description.trim(),
					author: draft.author.trim() || "You",
					version: draft.version.trim(),
					enabled: draft.enabled,
					allow: draft.allow,
					matches: draft.matches,
					css: draft.css.trim() || undefined,
					js: draft.js.trim() || undefined,
					blockRules,
					runAt: draft.runAt,
					accentColor: draft.accentColor,
					storeId: draft.storeId,
					storeSlug: draft.storeSlug,
				});
				const oldKey = draft.key;
				const newKey = saved.id;
				const nextDraft = extDraftFromRecord(saved);

				setExtDrafts(prev => {
					const copy = { ...prev };
					if (oldKey !== newKey) delete copy[oldKey];
					copy[newKey] = nextDraft;
					return copy;
				});

				if (oldKey !== newKey) {
					setTabs(prev =>
						prev.map(t => {
							if (t.kind === "ext" && t.extKey === oldKey) {
								disposeStudioModel(t.id);
								return { ...t, id: `ext:${newKey}:${t.file}`, extKey: newKey };
							}
							return t;
						}),
					);
					setActiveTabId(prev => (prev?.startsWith(`ext:${oldKey}:`) ? prev.replace(`ext:${oldKey}:`, `ext:${newKey}:`) : prev));
				}

				showToast(`Saved & hot-reloaded "${saved.name}"`);
			} catch (err) {
				showToast(err instanceof Error ? err.message : "Could not save extension.", "err");
			} finally {
				setSaving(false);
			}
		},
		[showToast],
	);

	const handleSaveActive = useCallback(() => {
		if (!activeTab) return;
		if (activeTab.kind === "file") {
			void saveFileTab(activeTab);
		} else if (activeExtDraft) {
			void saveExtensionDraft(activeExtDraft);
		}
	}, [activeTab, activeExtDraft, saveFileTab, saveExtensionDraft]);

	// Global keyboard shortcuts inside Studio
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
				e.preventDefault();
				handleSaveActive();
			} else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b") {
				e.preventDefault();
				setSidebarOpen(v => !v);
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [handleSaveActive]);

	const handleEditorChange = (val: string | undefined) => {
		const next = val ?? "";
		if (!activeTab) return;
		if (activeTab.kind === "file") {
			setTabs(prev => prev.map(t => (t.id === activeTab.id && t.kind === "file" ? { ...t, content: next } : t)));
		} else {
			setExtDrafts(prev => {
				const cur = prev[activeTab.extKey];
				if (!cur) return prev;
				return { ...prev, [activeTab.extKey]: applyExtFileEdit(cur, activeTab.file, next) };
			});
		}
	};

	const handleUpdateExtDraft = (patch: Partial<StudioExtensionDraft>) => {
		if (activeTab?.kind !== "ext") return;
		setExtDrafts(prev => {
			const cur = prev[activeTab.extKey];
			if (!cur) return prev;
			return { ...prev, [activeTab.extKey]: { ...cur, ...patch } };
		});
	};

	const handleExportActiveExt = () => {
		if (!activeExtDraft?.savedId) return;
		const rec = userExtensions.find(e => e.id === activeExtDraft.savedId);
		if (!rec) return;
		const blob = new Blob([exportExtensionJson(rec)], { type: "application/json" });
		const url = URL.createObjectURL(blob);
		const a = document.createElement("a");
		a.href = url;
		a.download = `${rec.id}.extension.json`;
		document.body.appendChild(a);
		a.click();
		a.remove();
		window.setTimeout(() => URL.revokeObjectURL(url), 1000);
		showToast(`Exported ${rec.id}.extension.json`);
	};

	const handleShareActiveExt = async () => {
		if (!activeExtDraft?.savedId) return;
		const rec = userExtensions.find(e => e.id === activeExtDraft.savedId);
		if (!rec) return;
		const me = await getMe().catch(() => null);
		if (!me) {
			useTabsStore.getState().newTab({ id: createId(), url: "about:account", displayUrl: "about:account", title: "Account", icon: null, current: true });
			return;
		}
		setSharing(true);
		try {
			const created = await publishStoreExtension({
				name: rec.name,
				description: rec.description,
				version: rec.version,
				matches: rec.matches,
				css: rec.css,
				js: rec.js,
				blockRules: rec.blockRules,
				runAt: rec.runAt,
				accentColor: rec.accentColor,
			});
			const updated = await saveUserExtension({ ...rec, id: rec.id, storeId: created.id, storeSlug: created.slug });
			setExtDrafts(prev => ({ ...prev, [updated.id]: extDraftFromRecord(updated) }));
			showToast(created.status === "published" ? `Published "${created.name}" to Store!` : `Submitted "${created.name}" for review.`);
		} catch (err) {
			showToast(err instanceof Error ? err.message : "Could not submit extension.", "err");
		} finally {
			setSharing(false);
		}
	};

	const handleRevealInFiles = (filePath: string) => {
		const parts = normalizePath(filePath).split("/").filter(Boolean);
		parts.pop();
		const dir = "/" + parts.join("/");
		const url = `about:files?path=${encodeURIComponent(dir)}`;
		useTabsStore.getState().newTab({ id: createId(), title: "Files", icon: <FolderIcon className="size-5" />, url, displayUrl: url, current: true });
	};

	const handleDownloadFile = (tab: Extract<StudioTab, { kind: "file" }>) => {
		const blob = new Blob([tab.content], { type: "text/plain;charset=utf-8" });
		const url = URL.createObjectURL(blob);
		const a = document.createElement("a");
		a.href = url;
		a.download = tab.name;
		document.body.appendChild(a);
		a.click();
		a.remove();
		window.setTimeout(() => URL.revokeObjectURL(url), 1000);
	};

	const handleApplyTemplate = (tpl: ExtensionTemplate) => {
		if (!activeExtDraft) return;
		handleUpdateExtDraft({
			css: tpl.css ? (activeExtDraft.css.trim() ? `${activeExtDraft.css.trimEnd()}\n\n${tpl.css}` : tpl.css) : activeExtDraft.css,
			js: tpl.js ? (activeExtDraft.js.trim() ? `${activeExtDraft.js.trimEnd()}\n\n${tpl.js}` : tpl.js) : activeExtDraft.js,
			blockText: tpl.blockRules?.length
				? activeExtDraft.blockText.trim()
					? `${activeExtDraft.blockText.trimEnd()}\n${tpl.blockRules.join("\n")}`
					: tpl.blockRules.join("\n")
				: activeExtDraft.blockText,
			dirty: true,
		});
		showToast(`Inserted "${tpl.name}" template`);
	};

	const { ref: explorerBtnRef, placeholder: explorerBtnAttrs } = useHolyAttr({ title: "Explorer", "aria-label": "VFS Explorer" });
	const { ref: extBtnRef, placeholder: extBtnAttrs } = useHolyAttr({ title: "Extensions Studio", "aria-label": "Extensions Studio" });
	const { ref: searchBtnRef, placeholder: searchBtnAttrs } = useHolyAttr({ title: "Search Files", "aria-label": "Search Files" });
	const { ref: tplBtnRef, placeholder: tplBtnAttrs } = useHolyAttr({ title: "Starter Templates", "aria-label": "Starter Templates" });
	const { ref: toggleSideRef, placeholder: toggleSideAttrs } = useHolyAttr({ title: "Toggle sidebar (Ctrl+B)", "aria-label": "Toggle sidebar" });
	const { ref: toggleInspRef, placeholder: toggleInspAttrs } = useHolyAttr({ title: "Toggle inspector", "aria-label": "Toggle inspector" });
	const { ref: formatBtnRef, placeholder: formatBtnAttrs } = useHolyAttr({ title: "Format document", "aria-label": "Format document" });

	const border = dark ? "border-[#ffffff12]" : "border-[#00000014]";
	const railBtn = (on: boolean) =>
		`flex items-center justify-center size-9 rounded-xl cursor-pointer duration-150 ${
			on ? "bg-(--accent)/20 text-(--accent)" : `text-(--text-tertiary) hover:text-(--text-primary) ${dark ? "hover:bg-[#ffffff10]" : "hover:bg-[#00000010]"}`
		}`;

	const tabIcon = (tab: StudioTab) => {
		if (tab.kind === "file") return <DocumentIcon className="size-3.5 shrink-0 opacity-75" />;
		if (tab.file === "styles.css") return <PaintBrushIcon className="size-3.5 text-sky-400 shrink-0" />;
		if (tab.file === "script.js") return <CodeBracketIcon className="size-3.5 text-amber-400 shrink-0" />;
		if (tab.file === "blocks.rules") return <ShieldExclamationIcon className="size-3.5 text-rose-400 shrink-0" />;
		return <PuzzlePieceIcon className="size-3.5 text-(--accent) shrink-0" />;
	};

	const isTabDirty = (tab: StudioTab) => (tab.kind === "file" ? tab.content !== tab.savedContent : !!extDrafts[tab.extKey]?.dirty);

	const activeDirty = activeTab ? isTabDirty(activeTab) : false;

	return (
		<div className="flex size-full min-h-0 overflow-hidden bg-(--primary) text-(--text-primary)">
			{/* Activity Rail */}
			<div className={`flex flex-col items-center justify-between py-2.5 px-1.5 border-r ${border} bg-(--secondary) shrink-0`}>
				<div className="flex flex-col items-center gap-1.5">
					<button
						ref={explorerBtnRef}
						{...explorerBtnAttrs}
						type="button"
						onClick={() => {
							if (activity === "explorer" && sidebarOpen) setSidebarOpen(false);
							else {
								setActivity("explorer");
								setSidebarOpen(true);
							}
						}}
						className={railBtn(sidebarOpen && activity === "explorer")}
					>
						<FolderIcon className="size-4.5" />
					</button>
					<button
						ref={extBtnRef}
						{...extBtnAttrs}
						type="button"
						onClick={() => {
							if (activity === "extensions" && sidebarOpen) setSidebarOpen(false);
							else {
								setActivity("extensions");
								setSidebarOpen(true);
							}
						}}
						className={railBtn(sidebarOpen && activity === "extensions")}
					>
						<PuzzlePieceIcon className="size-4.5" />
					</button>
					<button
						ref={searchBtnRef}
						{...searchBtnAttrs}
						type="button"
						onClick={() => {
							if (activity === "search" && sidebarOpen) setSidebarOpen(false);
							else {
								setActivity("search");
								setSidebarOpen(true);
							}
						}}
						className={railBtn(sidebarOpen && activity === "search")}
					>
						<MagnifyingGlassIcon className="size-4.5" />
					</button>
					<button
						ref={tplBtnRef}
						{...tplBtnAttrs}
						type="button"
						onClick={() => {
							if (activity === "templates" && sidebarOpen) setSidebarOpen(false);
							else {
								setActivity("templates");
								setSidebarOpen(true);
							}
						}}
						className={railBtn(sidebarOpen && activity === "templates")}
					>
						<SparklesIcon className="size-4.5" />
					</button>
				</div>

				<button
					ref={toggleInspRef}
					{...toggleInspAttrs}
					type="button"
					onClick={() => setInspectorOpen(v => !v)}
					className={railBtn(inspectorOpen)}
				>
					<ViewColumnsIcon className="size-4.5" />
				</button>
			</div>

			{/* Left Sidebar (rigid slide from left edge) */}
			<SlidePanel open={sidebarOpen} side="left" unmountOnClose={false}>
				<StudioSidebar
					dark={dark}
					activity={activity}
					activeFilePath={activeTab?.kind === "file" ? activeTab.path : undefined}
					activeExtKey={activeTab?.kind === "ext" ? activeTab.extKey : undefined}
					activeExtFile={activeTab?.kind === "ext" ? activeTab.file : undefined}
					extensions={userExtensions}
					extDrafts={extDrafts}
					dirtyFilePaths={dirtyFilePaths}
					onOpenFile={(p, ln) => void openVfsFile(p, ln)}
					onOpenExtFile={(k, f) => void openExtFile(k, f)}
					onCreateExtension={createNewExtension}
					onApplyTemplateToActive={handleApplyTemplate}
					canApplyTemplateToActive={!!activeExtDraft}
					onFileCreated={p => void openVfsFile(p)}
				/>
			</SlidePanel>

			{/* Center Workbench */}
			<div className="flex flex-1 flex-col min-w-0 min-h-0">
				{/* Editor Tabs + Top Actions */}
				<div className={`flex items-center justify-between gap-2 px-2 py-1.5 border-b ${border} bg-(--secondary) shrink-0`}>
					<div className="flex items-center gap-1 min-w-0 flex-1 overflow-x-auto [scrollbar-width:none]">
						<button
							ref={toggleSideRef}
							{...toggleSideAttrs}
							type="button"
							onClick={() => setSidebarOpen(v => !v)}
							className={`p-1.5 rounded-lg text-(--text-secondary) hover:text-(--text-primary) cursor-pointer shrink-0 ${dark ? "hover:bg-[#ffffff10]" : "hover:bg-[#00000010]"}`}
						>
							<Bars3BottomLeftIcon className="size-4" />
						</button>
						{tabs.map(tab => {
							const selected = tab.id === activeTabId;
							const dirty = isTabDirty(tab);
							const label = tab.kind === "file" ? tab.name : `${extDrafts[tab.extKey]?.name || tab.extKey} / ${tab.file}`;
							return (
								<div
									key={tab.id}
									onClick={() => setActiveTabId(tab.id)}
									onMouseDown={e => {
										if (e.button === 1) {
											e.preventDefault();
											closeTab(tab.id);
										}
									}}
									className={`group flex items-center gap-1.5 pl-2.5 pr-1.5 py-1 rounded-lg text-xs font-mono cursor-pointer shrink-0 max-w-56 duration-100 ${
										selected
											? "bg-(--primary) text-(--text-primary) font-bold inset-shadow-(--inset-shadow-secondary)"
											: `text-(--text-secondary) hover:text-(--text-primary) ${dark ? "hover:bg-[#ffffff0c]" : "hover:bg-[#0000000c]"}`
									}`}
								>
									{tabIcon(tab)}
									<span className="truncate">{label}</span>
									{dirty && <span className="size-1.5 rounded-full bg-(--accent) shrink-0" />}
									<button
										type="button"
										onClick={e => {
											e.stopPropagation();
											closeTab(tab.id);
										}}
										className="p-0.5 rounded text-(--text-tertiary) hover:text-(--text-primary) opacity-60 group-hover:opacity-100 cursor-pointer shrink-0"
									>
										<XMarkIcon className="size-3" />
									</button>
								</div>
							);
						})}
					</div>

					<div className="flex items-center gap-1.5 shrink-0">
						{toast && (
							<span className={`px-2.5 py-1 rounded-full text-[11px] font-semibold ${toast.kind === "err" ? "bg-red-500/20 text-red-300" : "bg-(--accent)/18 text-(--accent)"}`}>
								{toast.text}
							</span>
						)}
						{activeTab && (
							<>
								<button
									ref={formatBtnRef}
									{...formatBtnAttrs}
									type="button"
									onClick={() => void editorRef.current?.getAction("editor.action.formatDocument")?.run()}
									className={`px-2.5 py-1 rounded-lg text-xs font-semibold cursor-pointer duration-150 ${
										dark ? "bg-[#ffffff10] hover:bg-[#ffffff1c] text-(--text-secondary) hover:text-(--text-primary)" : "bg-[#00000010] hover:bg-[#0000001c] text-(--text-secondary) hover:text-(--text-primary)"
									}`}
								>
									<HolyText text="Format" />
								</button>
								<button
									type="button"
									disabled={saving || !activeDirty}
									onClick={handleSaveActive}
									className="inline-flex items-center gap-1 px-3 py-1 rounded-lg text-xs font-bold bg-(--accent) text-white hover:brightness-110 cursor-pointer disabled:opacity-40 duration-150"
								>
									<CheckIcon className="size-3.5" />
									<HolyText text={saving ? "Saving…" : "Save"} />
								</button>
							</>
						)}
					</div>
				</div>

				{/* Extension quick-file switcher bar when editing an extension */}
				{activeTab?.kind === "ext" && activeExtDraft && (
					<div className={`flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 border-b ${border} bg-(--primary) shrink-0`}>
						<div className="flex items-center gap-1.5 overflow-x-auto [scrollbar-width:none]">
							<span className="size-2.5 rounded-full shrink-0" style={{ backgroundColor: activeExtDraft.accentColor }} />
							<span className="text-xs font-bold text-(--text-primary) mr-1">{activeExtDraft.name || "Untitled Extension"}</span>
							{EXT_VIRTUAL_FILES.map(vf => {
								const on = activeTab.file === vf.file;
								return (
									<button
										key={vf.file}
										type="button"
										onClick={() => void openExtFile(activeExtDraft.key, vf.file)}
										className={`px-2 py-0.5 rounded-md text-[11px] font-mono font-semibold cursor-pointer duration-100 ${
											on ? "bg-(--accent)/20 text-(--accent)" : `text-(--text-secondary) hover:text-(--text-primary) ${dark ? "hover:bg-[#ffffff0c]" : "hover:bg-[#0000000c]"}`
										}`}
									>
										{vf.label}
									</button>
								);
							})}
						</div>
						<span className="text-[11px] font-mono text-(--text-tertiary) hidden @tab-sm/tab:inline">
							{activeExtDraft.savedId ? `/extensions/${activeExtDraft.savedId}.json` : "Unsaved draft"}
						</span>
					</div>
				)}

				{/* Main Editor Canvas or Welcome Screen */}
				<div className="flex-1 min-h-0 relative overflow-hidden">
					{!activeTab ? (
						<div className="flex flex-col items-center justify-center h-full p-6 text-center overflow-y-auto">
							<div className="max-w-lg w-full space-y-5">
								<div className="flex flex-col items-center gap-2">
									<span className="flex size-14 items-center justify-center rounded-2xl bg-(--accent)/18 text-(--accent)">
										<CodeBracketIcon className="size-8" />
									</span>
									<HolyText as="h1" text="Fracital Studio" className="text-2xl font-bold" />
									<HolyText as="p" text="Edit any file in your virtual filesystem or build & hot-reload Fracital extensions right inside the app." className="text-sm text-(--text-secondary)" />
								</div>

								<div className="grid grid-cols-1 @tab-sm/tab:grid-cols-2 gap-2.5 text-left">
									<button
										type="button"
										onClick={() => createNewExtension()}
										className={`p-3.5 rounded-xl border ${border} bg-(--secondary) hover:border-(--accent) cursor-pointer duration-150 space-y-1`}
									>
										<div className="flex items-center gap-2 text-sm font-bold text-(--text-primary)">
											<PlusIcon className="size-4 text-(--accent)" />
											<HolyText text="New Extension" />
										</div>
										<HolyText as="p" text="Write custom site CSS, userscripts, and block rules with live URL testing." className="text-xs text-(--text-secondary)" />
									</button>

									<button
										type="button"
										onClick={() => void openVfsFile(SettingsPath)}
										className={`p-3.5 rounded-xl border ${border} bg-(--secondary) hover:border-(--accent) cursor-pointer duration-150 space-y-1`}
									>
										<div className="flex items-center gap-2 text-sm font-bold text-(--text-primary)">
											<DocumentIcon className="size-4 text-(--accent)" />
											<HolyText text="Open settings.json" />
										</div>
										<HolyText as="p" text="Inspect or tweak your Fracital configuration directly with JSON validation." className="text-xs text-(--text-secondary)" />
									</button>
								</div>

								<div className="space-y-2 text-left">
									<HolyText as="div" text="Quick Extension Templates" className="text-[11px] font-bold uppercase tracking-wider text-(--text-tertiary)" />
									<div className="grid grid-cols-1 @tab-sm/tab:grid-cols-2 gap-2">
										{EXTENSION_TEMPLATES.map(tpl => (
											<button
												key={tpl.id}
												type="button"
												onClick={() => createNewExtension(tpl)}
												className={`flex items-center gap-2.5 p-2.5 rounded-xl border ${border} bg-(--secondary) hover:border-(--accent) text-left cursor-pointer duration-150`}
											>
												<span className="flex size-7 shrink-0 items-center justify-center rounded-lg text-white" style={{ backgroundColor: tpl.accentColor }}>
													<SparklesIcon className="size-4" />
												</span>
												<div className="min-w-0">
													<HolyText as="div" text={tpl.name} className="text-xs font-bold truncate" />
													<HolyText as="div" text={tpl.tagline} className="text-[11px] text-(--text-tertiary) truncate" />
												</div>
											</button>
										))}
									</div>
								</div>
							</div>
						</div>
					) : activeTab.kind === "file" && activeTab.loading ? (
						<div className="flex h-full items-center justify-center text-sm text-(--text-secondary) animate-pulse">
							<HolyText text="Loading file…" />
						</div>
					) : activeTab.kind === "file" && activeTab.error ? (
						<div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
							<HolyText as="div" text="Could not open file" className="text-base font-bold text-red-400" />
							<p className="text-xs font-mono text-(--text-secondary)">{activeTab.error}</p>
						</div>
					) : (
						<StudioMonacoEditor
							modelPath={activeTab.id}
							language={activeTab.language}
							value={activeValue}
							dark={dark}
							themeKey={activeThemeName}
							fontSize={fontSize}
							wordWrap={wordWrap}
							minimap={minimap}
							jumpTarget={jumpTarget}
							onChange={handleEditorChange}
							onCursorChange={setCursorPos}
							onEditorReady={ed => {
								editorRef.current = ed;
							}}
						/>
					)}
				</div>

				{/* Status Bar */}
				<div className={`flex flex-wrap items-center justify-between gap-2 px-3 py-1 border-t ${border} bg-(--secondary) text-[11px] font-mono text-(--text-tertiary) shrink-0`}>
					<div className="flex items-center gap-3 min-w-0 truncate">
						<span className="font-semibold text-(--accent)">
							<HolyText text="Studio" />
						</span>
						{activeTab && (
							<span className="truncate text-(--text-secondary)">
								{activeTab.kind === "file" ? activeTab.path : `${activeExtDraft?.name || activeTab.extKey} → ${activeTab.file}`}
							</span>
						)}
					</div>
					<div className="flex items-center gap-3 shrink-0">
						{activeTab && (
							<>
								<span>
									Ln {cursorPos.line}, Col {cursorPos.col}
								</span>
								<span className="uppercase">{activeTab.language === "fracital-rules" ? "RULES" : activeTab.language}</span>
							</>
						)}
						<button type="button" onClick={() => setWordWrap(v => !v)} className={`cursor-pointer hover:text-(--text-primary) ${wordWrap ? "text-(--accent)" : ""}`}>
							Wrap:{wordWrap ? "On" : "Off"}
						</button>
						<button type="button" onClick={() => setMinimap(v => !v)} className={`hidden @tab-sm/tab:inline cursor-pointer hover:text-(--text-primary) ${minimap ? "text-(--accent)" : ""}`}>
							Map:{minimap ? "On" : "Off"}
						</button>
						<span className="hidden @tab-sm/tab:inline-flex items-center gap-1">
							<button type="button" onClick={() => setFontSize(s => Math.max(11, s - 1))} className="hover:text-(--text-primary) cursor-pointer">
								<MinusIcon className="size-3" />
							</button>
							<span>{Math.round(fontSize)}px</span>
							<button type="button" onClick={() => setFontSize(s => Math.min(22, s + 1))} className="hover:text-(--text-primary) cursor-pointer">
								<PlusIcon className="size-3" />
							</button>
						</span>
					</div>
				</div>
			</div>

			{/* Right Inspector (rigid slide from right edge) */}
			<SlidePanel open={inspectorOpen} side="right" unmountOnClose={false}>
				<StudioInspector
					dark={dark}
					activeTab={activeTab}
					activeExtDraft={activeExtDraft}
					saving={saving}
					sharing={sharing}
					onUpdateExtDraft={handleUpdateExtDraft}
					onSaveExt={() => activeExtDraft && void saveExtensionDraft(activeExtDraft)}
					onExportExt={handleExportActiveExt}
					onShareExt={() => void handleShareActiveExt()}
					onOpenFileAsExt={extId => void openExtFile(extId, "script.js")}
					onRevealInFiles={handleRevealInFiles}
					onRevertFile={tabId => {
						setTabs(prev => prev.map(t => (t.id === tabId && t.kind === "file" ? { ...t, content: t.savedContent } : t)));
						showToast("Reverted unsaved changes");
					}}
					onDownloadFile={handleDownloadFile}
				/>
			</SlidePanel>
		</div>
	);
};

export const FracitalStudio = TextEditor;
